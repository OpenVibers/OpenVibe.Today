'use strict';

/**
 * Due reminders: every 60 s, one Network notification each. The row is claimed with an atomic
 * `UPDATE … SET sent_at = now() WHERE … AND sent_at IS NULL RETURNING`, so two processes never send twice. A send
 * failure puts the claim back for the next tick; a cancelled or done event's reminder never sends. Each notice is keyed
 * per person and event, so a retry after a lost answer is the same notice, and a cancellation withdraws it.
 *
 * A followers-only event of someone else was reminded as a follower. The job holds no token of the person's, so it
 * cannot ask Network whether they still follow: when the last answer read with their own token no longer lists the
 * owner, or Network's last follow event for the pair was an unfollow (today_follow_states), nothing is sent, and
 * otherwise the notice names nothing of the event (its link, /e/:id, asks Network again). The unfollow is read again
 * after the send: one that arrived while the notice was on its way has that notice withdrawn.
 */
const followStates = require('./identity/follow-states');

function createReminders({ config, s, events, mine = null, notifier, follows = null, log = console, intervalMs = 60_000 }) {
    let timer = null;

    /**
     * 'named' for a public or own event; for a followers-only one of someone else 'unnamed', or 'none' after an
     * unfollow. A failed read of the recorded follow state throws: it is never taken as "still follows".
     */
    async function audience(subject, event) {
        if (!event || event.visibility === 'public' || event.owner_subject === subject) return 'named';
        if (event.visibility !== 'followers') return 'none';
        if (follows && follows.lastGood && follows.lastGood.has(subject) && !follows.peek(subject).includes(event.owner_subject)) return 'none';
        if (await followStates.unfollowed(s.db, subject, event.owner_subject)) return 'none';
        return 'unnamed';
    }
    const stats = { sent: 0, failed: 0, skipped: 0, retracted: 0, last_error: null, last_run: null };

    async function runOnce({ now = s.now() } = {}) {
        const due = await events.dueReminders(now);
        let sent = 0;
        let failed = 0;
        let skipped = 0;
        for (const row of due) {
            const claimed = await events.claimReminder(row.subject, row.event_id, now);
            if (!claimed) { skipped++; continue; }
            let shown;
            try {
                shown = await audience(row.subject, claimed.event);
                if (shown === 'none') { skipped++; stats.skipped++; continue; }
                const out = await notifier.sendReminder({ subject: row.subject, event: claimed.event, now, unnamed: shown === 'unnamed' });
                if (out && out.ok) { sent++; stats.sent++; } else { skipped++; stats.skipped++; }
            } catch (err) {
                failed++;
                stats.failed++;
                stats.last_error = String((err && err.message) || err).slice(0, 300);
                log.warn(`[OpenVibe.Today] reminder ${row.event_id} not sent: ${stats.last_error}`);
                await events.releaseReminder(row.subject, row.event_id).catch(() => {});
            }
            // Cancelled or erased while the send was in flight: the notice may have landed after the withdrawal, so
            // ask for it again (a failed ask is logged; the cancellation's own row still stands).
            if (events.settleReminder) {
                await events.settleReminder(row.subject, row.event_id, now)
                    .catch((err) => log.warn(`[OpenVibe.Today] reminder ${row.event_id} not settled: ${err.message}`));
            }
            // Unfollowed while the send was in flight: withdraw the notice that may have landed after it.
            if (shown === 'unnamed' && events.withdrawNotice) {
                await followStates.unfollowed(s.db, row.subject, claimed.event.owner_subject)
                    .then((gone) => gone && events.withdrawNotice(row.subject, row.event_id, now))
                    .catch((err) => log.warn(`[OpenVibe.Today] reminder ${row.event_id} not checked after the send: ${err.message}`));
            }
        }
        // A person's own reminders (plan L48): claimed by moving next_at on, so a repeat is never sent twice.
        let mineDue = 0;
        if (mine) {
            const rows = await mine.due(now);
            mineDue = rows.length;
            for (const row of rows) {
                const claimed = await mine.claim(row, now);
                if (!claimed) { skipped++; continue; }
                try {
                    const out = await notifier.sendMine({ subject: row.subject, reminder: mine.wire(claimed, { now }), occurrence: new Date(row.next_at).toISOString() });
                    if (out && out.ok) { sent++; stats.sent++; } else { skipped++; stats.skipped++; }
                } catch (err) {
                    failed++;
                    stats.failed++;
                    stats.last_error = String((err && err.message) || err).slice(0, 300);
                    log.warn(`[OpenVibe.Today] reminder ${row.id} not sent: ${stats.last_error}`);
                    await mine.release(row).catch(() => {});
                }
            }
        }
        // Notices of reminders whose event was cancelled or erased: withdrawn at Network, then forgotten. A failed
        // call keeps the row, so the next tick (or the next process after a restart) tries again.
        let retracted = 0;
        if (events.dueRetractions && notifier.retractReminder) {
            for (const row of await events.dueRetractions(now)) {
                try {
                    await notifier.retractReminder({ subject: row.subject, eventId: row.event_id, now });
                    await events.retracted(row.subject, row.event_id, row.gen);
                    retracted++;
                    stats.retracted++;
                } catch (err) {
                    failed++;
                    stats.failed++;
                    stats.last_error = String((err && err.message) || err).slice(0, 300);
                    log.warn(`[OpenVibe.Today] reminder notice ${row.event_id} not withdrawn: ${stats.last_error}`);
                }
            }
        }
        stats.last_run = new Date(now).toISOString();
        return { due: due.length + mineDue, sent, failed, skipped, retracted };
    }

    function start() {
        if (timer || config.drill) return false;
        timer = setInterval(() => { runOnce().catch((err) => log.warn('[OpenVibe.Today] reminder tick failed:', err.message)); }, intervalMs);
        if (timer.unref) timer.unref();
        return true;
    }

    function stop() {
        if (timer) clearInterval(timer);
        timer = null;
    }

    return { runOnce, start, stop, stats: () => ({ ...stats }) };
}

module.exports = { createReminders };
