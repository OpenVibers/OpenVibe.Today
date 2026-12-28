'use strict';
/**
 * A reminder reaches a person's Network notifications once and leaves them when the event is cancelled: the notice is
 * keyed per person and event, so a retry after a lost answer updates the same notice instead of making a second one;
 * cancelling (or the owner erasing their account) records the sent notices, and the job withdraws them, retrying a
 * failed call and never bringing one back after a restart. The Network stand-in keeps keyed rows as Network does.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createReminders } = require('../server/reminders');
const { createNotifier } = require('../server/notifications');
const { extraErase } = require('../server/identity/account-data');

(async () => {
    const t = await boot();
    const db = t.ctx.s.db;
    const alice = t.network.addUser('alice');
    const bob = t.network.addUser('bob');
    const at = new Date(Date.now() + 10 * 60_000).toISOString();
    const later = (min) => Date.now() + min * 60_000;
    const notice = (user, eventId) => t.network.keyed.get(`${user.id}|today|reminder:${eventId.toLowerCase()}`);
    const browser = (title) => t.network.notifications.filter((n) => String(n.title).startsWith(title)).length;
    const pending = (id) => db.value('SELECT COUNT(*)::int AS n FROM today_reminder_retractions WHERE event_id = $1', [id]);

    async function remindedEvent(title) {
        const e = await t.get('/api/v1/events', { as: alice, json: { kind: 'stream', title, starts_at: at, tz: 'Europe/Berlin' } });
        assert.strictEqual(e.status, 201, e.text);
        assert.strictEqual((await t.get(`/api/v1/events/${e.json().id}/remind`, { as: bob, json: { minutes_before: 10 } })).status, 200);
        await db.exec("UPDATE today_reminders SET remind_at = now() - interval '1 minute' WHERE event_id = $1", [e.json().id]);
        return e.json();
    }
    const cancel = async (e) => assert.strictEqual((await t.get(`/api/v1/events/${e.id}`, { as: alice, method: 'DELETE' })).status < 300, true);

    await check('a retry after a lost answer is the same notice, not a second one', async () => {
        const e = await remindedEvent('Lost reply');
        t.network.loseReplies(1);
        const first = await t.ctx.reminders.runOnce();
        assert.strictEqual(first.failed, 1, 'the lost answer counts as a failure and the claim is released');
        const retry = await t.ctx.reminders.runOnce();
        assert.strictEqual(retry.sent, 1);
        // The stand-in loses a plain push's reply the same way, so without keyed notices this is two notifications.
        assert.strictEqual(browser('Lost reply'), 1, 'one notification, pushed once');
        assert.strictEqual(notice(bob, e.id).count, 2, 'the retry updated the same row');
        assert.strictEqual(notice(bob, e.id).type, 'TODAY_REMINDER');
        assert.strictEqual(notice(bob, e.id).url, `https://openvibe.today/e/${e.id}`);
    });

    await check('cancelling withdraws the sent notice, once, and a restart does not bring it back', async () => {
        const e = await remindedEvent('Cancelled later');
        assert.strictEqual((await t.ctx.reminders.runOnce()).sent, 1);
        assert.strictEqual(notice(bob, e.id).state, 'active');
        await cancel(e);
        assert.strictEqual(await pending(e.id), 1, 'recorded with the cancellation');
        assert.strictEqual((await t.ctx.reminders.runOnce()).retracted, 0, 'waits for a send still in flight to land');
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(2) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
        assert.strictEqual(notice(bob, e.id).is_read, 1);
        assert.ok(Math.abs(Date.parse(notice(bob, e.id).expires_at) - later(2)) < 5_000, 'it expires now');
        assert.strictEqual(await pending(e.id), 0);
        const restarted = createReminders({ config: t.config, s: t.ctx.s, events: t.ctx.events, mine: t.ctx.mine, notifier: t.ctx.notifier, log: { warn() {} } });
        const again = await restarted.runOnce({ now: later(5) });
        assert.deepStrictEqual({ sent: again.sent, retracted: again.retracted }, { sent: 0, retracted: 0 });
        assert.strictEqual(notice(bob, e.id).state, 'resolved', 'not revived');
        assert.strictEqual(browser('Cancelled later'), 1);
    });

    await check('a reminder that was never sent leaves nothing to withdraw', async () => {
        const e = await remindedEvent('Never sent');
        await cancel(e);
        assert.strictEqual(await pending(e.id), 0);
        assert.strictEqual(notice(bob, e.id), undefined);
    });

    await check('Network down: the withdrawal stays and is retried', async () => {
        const e = await remindedEvent('Network down');
        await t.ctx.reminders.runOnce();
        await cancel(e);
        t.network.state.down = true;
        const r = await t.ctx.reminders.runOnce({ now: later(2) });
        t.network.state.down = false;
        assert.strictEqual(r.retracted, 0);
        assert.ok(r.failed >= 1, 'counted as a failure, not as done');
        assert.strictEqual(await pending(e.id), 1);
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(3) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
    });

    await check('a notice sent before keys (Network has no such row) is done; a bare 404 is not', async () => {
        const e = await remindedEvent('Old push');
        await db.exec('UPDATE today_reminders SET sent_at = now() WHERE event_id = $1', [e.id]);
        await cancel(e);
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(2) })).retracted, 1);
        assert.strictEqual(await pending(e.id), 0);
        const missingRoute = createNotifier({
            config: t.config, s: t.ctx.s, log: { warn() {} },
            fetchImpl: (url, o) => (String(url).endsWith('/notifications/resolve') ? Promise.resolve(new Response('Not Found', { status: 404 })) : fetch(url, o)),
        });
        await assert.rejects(missingRoute.retractReminder({ subject: bob.subject, eventId: e.id }), /resolve 404/);
    });

    await check('the owner erasing their account withdraws the notices their events left', async () => {
        const e = await remindedEvent('Erased owner');
        await t.ctx.reminders.runOnce();
        await t.ctx.s.tx(async () => {
            await db.exec('DELETE FROM today_events WHERE id = $1', [e.id]);
            await extraErase(db);
        });
        assert.strictEqual(await db.value('SELECT COUNT(*)::int AS n FROM today_reminders WHERE event_id = $1', [e.id]), 0);
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(2) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
    });

    await check('an imported plan that is retired (cancelled) withdraws its notices too', async () => {
        const plan = { slug: 'notice-picnic', title: 'Notice picnic', starts_at: at, visibility: 'public', timezone: 'Europe/Berlin' };
        const funFetch = (plans) => async (url) => {
            const u = new URL(url);
            const body = u.pathname === '/api/v1/plans' ? { plans } : u.pathname === '/api/v1/quests' ? { quests: [] } : null;
            return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
        };
        await t.ctx.imports.runOnce({ sources: ['fun'], fetchImpl: funFetch([plan]), force: true });
        const id = await db.value("SELECT id FROM today_events WHERE source = 'fun' AND source_id = 'plan:notice-picnic'");
        assert.ok(id, 'imported');
        assert.strictEqual((await t.get(`/api/v1/events/${id}/remind`, { as: bob, json: { minutes_before: 10 } })).status, 200);
        await db.exec("UPDATE today_reminders SET remind_at = now() - interval '1 minute' WHERE event_id = $1", [id]);
        assert.strictEqual((await t.ctx.reminders.runOnce()).sent, 1);
        await t.ctx.imports.runOnce({ sources: ['fun'], fetchImpl: funFetch([]), force: true });
        assert.strictEqual(await db.value('SELECT status FROM today_events WHERE id = $1', [id]), 'cancelled');
        assert.strictEqual(await pending(id), 1);
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(2) })).retracted, 1);
        assert.strictEqual(notice(bob, id).state, 'resolved');
    });

    await check('a person\'s own reminder: a retry after a lost answer is one notice per time', async () => {
        const r = (await t.get('/api/v1/reminders', { as: alice, json: { text: 'drink water every 30 minutes', tz: 'UTC' } })).json();
        await db.exec("UPDATE today_my_reminders SET next_at = now() - interval '1 minute' WHERE id = $1", [r.id]);
        t.network.loseReplies(1);
        assert.strictEqual((await t.ctx.reminders.runOnce()).failed, 1);
        assert.strictEqual((await t.ctx.reminders.runOnce()).sent, 1);
        assert.strictEqual(browser('Drink water'), 1);
        const rows = [...t.network.keyed.entries()].filter(([k]) => k.startsWith(`${alice.id}|today|mine:${r.id.toLowerCase()}:`));
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0][1].count, 2);
    });

    await check('a lost answer, then a cancellation before the retry: the notice Network saved is still withdrawn', async () => {
        const e = await remindedEvent('Lost then cancelled');
        t.network.loseReplies(1);
        assert.strictEqual((await t.ctx.reminders.runOnce()).failed, 1);
        assert.strictEqual(notice(bob, e.id).state, 'active', 'Network saved it; only the answer was lost');
        await cancel(e);
        assert.strictEqual(await pending(e.id), 1, 'recorded although the claim was released');
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(2) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
    });

    await check('a reminder set again after it was sent, then cancelled: the first notice is withdrawn', async () => {
        const e = await remindedEvent('Reminded again');
        assert.strictEqual((await t.ctx.reminders.runOnce()).sent, 1);
        assert.strictEqual((await t.get(`/api/v1/events/${e.id}/remind`, { as: bob, json: { minutes_before: 5 } })).status, 200);
        await cancel(e);
        assert.strictEqual(await pending(e.id), 1);
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(2) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
    });

    await check('a slow send that lands after the withdrawal is withdrawn again', async () => {
        const e = await remindedEvent('Slow send');
        let held = false;
        const slow = createNotifier({
            config: t.config, s: t.ctx.s, log: { warn() {} },
            fetchImpl: async (url, o) => {
                if (!held && String(url).endsWith('/notifications/upsert')) {
                    held = true;
                    // While the send waits: the owner cancels and the job (two minutes on) finds nothing to withdraw.
                    await cancel(e);
                    assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(2) })).retracted, 1);
                    assert.strictEqual(notice(bob, e.id), undefined);
                }
                return fetch(url, o);
            },
        });
        const sender = createReminders({ config: t.config, s: t.ctx.s, events: t.ctx.events, notifier: slow, log: { warn() {} } });
        assert.strictEqual((await sender.runOnce()).sent, 1);
        assert.strictEqual(notice(bob, e.id).state, 'active', 'landed after the cancellation');
        assert.strictEqual(await pending(e.id), 1, 'asked for again');
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(4) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
    });

    await check('a send landing while the job withdraws: the row asked for again is not forgotten', async () => {
        const e = await remindedEvent('Lands during withdrawal');
        let reached;
        const atUpsert = new Promise((r) => { reached = r; });
        let open;
        const gate = new Promise((r) => { open = r; });
        const slow = createNotifier({
            config: t.config, s: t.ctx.s, log: { warn() {} },
            fetchImpl: async (url, o) => {
                if (String(url).endsWith('/notifications/upsert')) { reached(); await gate; }
                return fetch(url, o);
            },
        });
        const sender = createReminders({ config: t.config, s: t.ctx.s, events: t.ctx.events, notifier: slow, log: { warn() {} } });
        const sending = sender.runOnce();
        await atUpsert;
        await cancel(e);
        assert.strictEqual(await pending(e.id), 1);
        let withdrawing = false;
        const racing = createNotifier({
            config: t.config, s: t.ctx.s, log: { warn() {} },
            fetchImpl: async (url, o) => {
                if (withdrawing || !String(url).endsWith('/notifications/resolve')) return fetch(url, o);
                withdrawing = true;
                const res = await fetch(url, o);  // not_found: the send has not landed yet
                open();
                await sending;                    // it lands now and asks for the withdrawal again
                return res;
            },
        });
        const job = createReminders({ config: t.config, s: t.ctx.s, events: t.ctx.events, notifier: racing, log: { warn() {} } });
        await job.runOnce({ now: later(2) });
        assert.strictEqual(notice(bob, e.id).state, 'active');
        assert.strictEqual(await pending(e.id), 1, 'kept for the next tick');
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(4) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
        assert.strictEqual(await pending(e.id), 0);
    });

    await check('an answer that is not Network\'s (a 200 without ok) is an error, not done', async () => {
        const html = (path) => createNotifier({
            config: t.config, s: t.ctx.s, log: { warn() {} },
            fetchImpl: (url, o) => (String(url).endsWith(path) ? Promise.resolve(new Response('<html>ok</html>', { status: 200 })) : fetch(url, o)),
        });
        await assert.rejects(html('/notifications/resolve').retractReminder({ subject: bob.subject, eventId: 'tev_01JZZZZZZZZZZZZZZZZZZZZZZZ' }), /not a Network answer/);
        const e = await remindedEvent('Odd answer');
        await assert.rejects(html('/notifications/upsert').sendReminder({ subject: bob.subject, event: e }), /not a Network answer/);
    });

    await check('an identity lookup that is not Network\'s answer keeps the withdrawal and never calls resolve', async () => {
        const e = await remindedEvent('Odd lookup');
        await t.ctx.reminders.runOnce();   // also sends the reminder the test before left due
        assert.strictEqual(notice(bob, e.id).state, 'active');
        await cancel(e);
        assert.strictEqual(await pending(e.id), 1);
        const answers = [
            () => new Response('<html>maintenance</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
            () => Response.json({}),
            () => Response.json({ results: {} }),
            () => Response.json({ results: { [bob.subject]: { subject: { type: 'user', id: bob.subject } } } }),
        ];
        for (const answer of answers) {
            let resolves = 0;
            const odd = createNotifier({
                config: t.config, s: t.ctx.s, log: { warn() {} },   // a new notifier: an empty identity cache
                fetchImpl: (url, o) => {
                    if (String(url).endsWith('/identity/resolve-batch')) return Promise.resolve(answer());
                    if (String(url).endsWith('/notifications/resolve')) resolves++;
                    return fetch(url, o);
                },
            });
            const job = createReminders({ config: t.config, s: t.ctx.s, events: t.ctx.events, notifier: odd, log: { warn() {} } });
            const r = await job.runOnce({ now: later(2) });
            assert.deepStrictEqual({ retracted: r.retracted, failed: r.failed, resolves }, { retracted: 0, failed: 1, resolves: 0 });
            assert.strictEqual(await pending(e.id), 1, 'the withdrawal is kept');
            assert.strictEqual(notice(bob, e.id).state, 'active');
            // Not cached as "no such person": the same notifier asks again next time.
            await assert.rejects(odd.retractReminder({ subject: bob.subject, eventId: e.id }), /resolve-batch/);
        }
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(3) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
        // Network's own null still means nobody: that withdrawal is done without a call.
        const gone = createNotifier({
            config: t.config, s: t.ctx.s, log: { warn() {} },
            fetchImpl: (url, o) => (String(url).endsWith('/identity/resolve-batch')
                ? Promise.resolve(Response.json({ results: { [bob.subject]: null } })) : fetch(url, o)),
        });
        assert.deepStrictEqual(await gone.retractReminder({ subject: bob.subject, eventId: e.id }), { ok: true, reason: 'no_user' });
    });

    await check('an identity lookup that is not Network\'s answer releases a due reminder for the next tick', async () => {
        const e = await remindedEvent('Odd lookup send');
        const odd = createNotifier({
            config: t.config, s: t.ctx.s, log: { warn() {} },
            fetchImpl: (url, o) => (String(url).endsWith('/identity/resolve-batch')
                ? Promise.resolve(new Response('<html></html>', { status: 200 })) : fetch(url, o)),
        });
        const job = createReminders({ config: t.config, s: t.ctx.s, events: t.ctx.events, notifier: odd, log: { warn() {} } });
        assert.strictEqual((await job.runOnce()).failed, 1, 'an error, not "no such person"');
        assert.strictEqual(await db.value('SELECT sent_at FROM today_reminders WHERE event_id = $1', [e.id]), null, 'released');
        assert.strictEqual((await t.ctx.reminders.runOnce()).sent, 1);
        assert.strictEqual(notice(bob, e.id).state, 'active');
    });

    const unremind = async (e) => assert.strictEqual((await t.get(`/api/v1/events/${e.id}/remind`, { as: bob, method: 'DELETE' })).status, 200);

    await check('removing a reminder after it was sent withdraws its notice, also when the event is cancelled later', async () => {
        const e = await remindedEvent('Removed after send');
        assert.strictEqual((await t.ctx.reminders.runOnce()).sent, 1);
        await unremind(e);
        assert.strictEqual(await db.value('SELECT COUNT(*)::int AS n FROM today_reminders WHERE event_id = $1', [e.id]), 0);
        assert.strictEqual(await pending(e.id), 1, 'recorded with the removal');
        await cancel(e);
        assert.strictEqual(await pending(e.id), 1);
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(2) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
        assert.strictEqual(await pending(e.id), 0);
    });

    await check('a reminder removed and set again is sent and stays; removed once more it is withdrawn', async () => {
        const e = await remindedEvent('Removed and set again');
        assert.strictEqual((await t.ctx.reminders.runOnce()).sent, 1);
        await unremind(e);
        assert.strictEqual((await t.get(`/api/v1/events/${e.id}/remind`, { as: bob, json: { minutes_before: 10 } })).status, 200);
        assert.strictEqual(await pending(e.id), 0, 'the reminder took the record back');
        await unremind(e);
        assert.strictEqual(await pending(e.id), 1, 'so removing it again still withdraws the first notice');
        assert.strictEqual((await t.get(`/api/v1/events/${e.id}/remind`, { as: bob, json: { minutes_before: 10 } })).status, 200);
        await db.exec("UPDATE today_reminders SET remind_at = now() - interval '1 minute' WHERE event_id = $1", [e.id]);
        const r = await t.ctx.reminders.runOnce({ now: later(2) });
        assert.deepStrictEqual({ sent: r.sent, retracted: r.retracted }, { sent: 1, retracted: 0 });
        assert.strictEqual(notice(bob, e.id).state, 'active', 'the new notice is not withdrawn by the old removal');
        await cancel(e);
        assert.strictEqual((await t.ctx.reminders.runOnce({ now: later(4) })).retracted, 1);
        assert.strictEqual(notice(bob, e.id).state, 'resolved');
    });

    await check('removing a reminder that was never sent leaves nothing to withdraw', async () => {
        const e = await remindedEvent('Removed unsent');
        await unremind(e);
        assert.strictEqual(await pending(e.id), 0);
    });

    await t.close();
    done();
})();
