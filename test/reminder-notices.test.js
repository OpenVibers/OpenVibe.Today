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

    await t.close();
    done();
})();
