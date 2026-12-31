'use strict';
/**
 * A reminder set as a follower on a followers-only event sends nothing after the person unfollows, even when this
 * process never read their follows since (a restart, or the unfollow was made on Live): Network's signed
 * network.follow.deleted is kept in today_follow_states and the reminder job reads it right before the send and again
 * after it. A public event later made followers-only goes the same way. A follow again (higher revision) sends again; an
 * older or replayed event changes nothing; an event about someone else is ignored; a failed read is not "follows".
 * The follow topics are subscribed only with TODAY_FOLLOW_EVENTS=1.
 */
const assert = require('assert');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/boot');
const { topicsFor } = require('../server/events/consumer');

const SECRET = `fixture_${'unfollow'.repeat(6)}`;
let n = 0;
const nextId = () => `evt_01M61F7R3WXM5T5ET9CRG${String(++n).padStart(5, '0')}`;

(async () => {
    const t = await boot({ env: { TODAY_EVENTS_SECRET: SECRET, TODAY_FOLLOWS_CACHE_MS: '0' } });
    try {
        const db = t.ctx.s.db;
        const alice = t.network.addUser('alice');
        const bob = t.network.addUser('bob');
        const deliver = async (type, payload, extra = {}) => {
            const event = { event_id: nextId(), event_type: type, source: 'network', subject: { type: 'user', id: payload.follower }, actor: { type: 'user', id: payload.follower }, payload, ...extra };
            const body = JSON.stringify({ event, seq: 1 });
            const r = await t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET) } });
            assert.strictEqual(r.status, 200, r.text);
            return { event, body, out: r.json() };
        };
        const follow = (revision, active) => deliver(active ? 'network.follow.created' : 'network.follow.deleted',
            { follower: bob.subject, target_type: 'channel', target_id: alice.subject, revision, at: new Date().toISOString() });
        const make = async (title, visibility) => {
            const r = await t.get('/api/v1/events', { as: alice, json: { kind: 'stream', title, starts_at: new Date(Date.now() + 3 * 3600_000).toISOString(), tz: 'UTC', visibility } });
            assert.strictEqual(r.status, 201, r.text);
            return r.json().id;
        };
        const due = (id) => db.exec("UPDATE today_reminders SET remind_at = now() - interval '1 minute', sent_at = NULL WHERE event_id = $1 AND subject = $2", [id, bob.subject]);
        const noticesFor = (id) => t.network.notifications.filter((x) => x.url === `https://openvibe.today/e/${id}`).length;

        t.network.setFollow(bob, alice.subject);
        const id = await make('Followers stream', 'followers');
        assert.strictEqual((await t.get(`/api/v1/events/${id}/remind`, { as: bob, json: { minutes_before: 5 } })).status, 200);
        const wasPublic = await make('Was public', 'public');
        assert.strictEqual((await t.get(`/api/v1/events/${wasPublic}/remind`, { as: bob, json: { minutes_before: 5 } })).status, 200);
        assert.strictEqual((await t.get(`/api/v1/events/${wasPublic}`, { as: alice, method: 'PATCH', json: { visibility: 'followers' } })).status, 200);

        await check('the follow topics are subscribed only when TODAY_FOLLOW_EVENTS is on', async () => {
            assert.ok(!t.ctx.consumer.topics.includes('network.follow.deleted'), 'off by default');
            assert.ok(!topicsFor(t.ctx.config).includes('network.follow.deleted'));
            const on = topicsFor({ ...t.ctx.config, follows: { ...t.ctx.config.follows, events: true } });
            assert.ok(on.includes('network.follow.created') && on.includes('network.follow.deleted') && on.includes('live.stream.started'));
        });

        await check('after an unfollow this process never read, neither reminder sends', async () => {
            t.network.setFollow(bob, alice.subject, false);
            assert.strictEqual((await follow(2, false)).out.outcome, 'unfollowed');
            t.ctx.follows.clear();   // a restart: no follows read with Bob's token since
            await due(id);
            await due(wasPublic);
            const r = await t.ctx.reminders.runOnce();
            assert.strictEqual(r.sent, 0, JSON.stringify(r));
            assert.strictEqual(noticesFor(id) + noticesFor(wasPublic), 0, 'no notice');
        });

        await check('an older or replayed event changes nothing; one about somebody else is ignored', async () => {
            const older = await follow(1, true);
            assert.strictEqual(older.out.outcome, 'ignored:obsolete');
            const replay = await t.get('/internal/events', { method: 'POST', body: older.body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(older.body, SECRET) } });
            assert.strictEqual(replay.json().duplicate, true);
            const other = await deliver('network.follow.created', { follower: bob.subject, target_type: 'channel', target_id: alice.subject, revision: 9 }, { subject: { type: 'user', id: alice.subject } });
            assert.strictEqual(other.out.outcome, 'ignored:identity');
            const row = await db.one('SELECT revision, active FROM today_follow_states WHERE follower = $1 AND target_id = $2', [bob.subject, alice.subject]);
            assert.deepStrictEqual([Number(row.revision), row.active], [2, false]);
        });

        await check('a failed read of the follow state is not "follows": nothing is sent and the claim goes back', async () => {
            await follow(3, true);
            await due(id);
            const maybe = db.maybe;
            db.maybe = async (sql, ...rest) => { if (/today_follow_states/.test(sql)) throw new Error('db down'); return maybe.call(db, sql, ...rest); };
            let r;
            try { r = await t.ctx.reminders.runOnce(); } finally { db.maybe = maybe; }
            assert.strictEqual(r.sent, 0, JSON.stringify(r));
            assert.ok(r.failed >= 1, JSON.stringify(r));
            assert.strictEqual(noticesFor(id), 0);
            const row = await db.one('SELECT sent_at FROM today_reminders WHERE event_id = $1 AND subject = $2', [id, bob.subject]);
            assert.strictEqual(row.sent_at, null, 'the claim was put back');
        });

        await check('followed again, it sends again without naming the event', async () => {
            t.network.setFollow(bob, alice.subject);
            const r = await t.ctx.reminders.runOnce();
            assert.ok(r.sent >= 1, JSON.stringify(r));
            const notice = t.network.notifications.find((x) => x.url === `https://openvibe.today/e/${id}`);
            assert.ok(notice && !JSON.stringify(notice).includes('Followers stream'), JSON.stringify(notice));
        });

        await check('an unfollow that lands while the notice is on its way has that notice withdrawn', async () => {
            await db.exec('DELETE FROM today_reminder_retractions');
            await due(id);
            const send = t.ctx.notifier.sendReminder;
            t.ctx.notifier.sendReminder = async (args) => { const out = await send(args); await follow(4, false); return out; };
            try { await t.ctx.reminders.runOnce(); } finally { t.ctx.notifier.sendReminder = send; }
            const queued = await db.maybe('SELECT 1 AS ok FROM today_reminder_retractions WHERE subject = $1 AND event_id = $2', [bob.subject, id]);
            assert.ok(queued, 'the notice is queued to be withdrawn');
        });
    } finally {
        await t.close();
    }
    done();
})();
