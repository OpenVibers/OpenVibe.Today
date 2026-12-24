'use strict';

/**
 * Due reminders: every 60 s, one Network notification each. The row is claimed with an atomic
 * `UPDATE … SET sent_at = now() WHERE … AND sent_at IS NULL RETURNING`, so two processes never send twice. A send
 * failure puts the claim back for the next tick; a cancelled or done event's reminder never sends. Each notice is keyed
 * per person and event, so a retry after a lost answer is the same notice, and a cancellation withdraws it.
 */
function createReminders({ config, s, events, mine = null, notifier, log = console, intervalMs = 60_000 }) {
    let timer = null;
    const stats = { sent: 0, failed: 0, skipped: 0, retracted: 0, last_error: null, last_run: null };

    async function runOnce({ now = s.now() } = {}) {
        const due = await events.dueReminders(now);
        let sent = 0;
        let failed = 0;
        let skipped = 0;
        for (const row of due) {
            const claimed = await events.claimReminder(row.subject, row.event_id, now);
            if (!claimed) { skipped++; continue; }
            try {
                const out = await notifier.sendReminder({ subject: row.subject, event: claimed.event, now });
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
