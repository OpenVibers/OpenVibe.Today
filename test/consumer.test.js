'use strict';
/**
 * POST /internal/events: a signed live.stream.started turns the channel's scheduled event (start within 2 h of now)
 * live, live.stream.ended makes a live one done, a replayed delivery changes nothing, and a bad signature is refused.
 */
const assert = require('assert');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/boot');

const SECRET = `fixture_${'consumer'.repeat(6)}`;
const bodyOf = (event) => JSON.stringify({ event, seq: 1 });
const started = (owner) => ({ actor: { type: 'user', id: owner }, subject: { type: 'stream', id: '7', revision: 1 }, event_id: 'evt_01M61F7R3WXM5T5ET9CRGNHEP1', event_type: 'live.stream.started', source: 'live', payload: { stream_id: 7, channel: { username: 'alice' }, title: 'Hello', started_at: new Date().toISOString() } });
const ended = (owner) => ({ actor: { type: 'user', id: owner }, subject: { type: 'stream', id: '7', revision: 2 }, event_id: 'evt_01M61F7R3WXM5T5ET9CRGNHEP2', event_type: 'live.stream.ended', source: 'live', payload: { stream_id: 7, channel: { username: 'alice' }, title: 'Hello', started_at: new Date().toISOString(), ended_at: new Date().toISOString(), duration_seconds: 60 } });

(async () => {
    const t = await boot({ env: { TODAY_EVENTS_SECRET: SECRET } });
    const alice = t.network.addUser('alice');
    const bob = t.network.addUser('bob');
    const starts = new Date(Date.now() + 30 * 60_000).toISOString();
    const created = await t.get('/api/v1/events', { as: alice, json: { kind: 'stream', title: 'Hello', starts_at: starts, tz: 'UTC' } });
    assert.strictEqual(created.status, 201);
    const id = created.json().id;

    const post = (b, extra = {}) => t.get('/internal/events', { method: 'POST', body: b, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(b, SECRET), ...extra } });

    const streamEvent = (owner, stream, phase, key) => {
        const change = phase === 1 ? started(owner) : ended(owner);
        return { ...change, event_id: 'evt_01M61F7R3WXM5T5ET9CRGNHEP' + key,
            subject: { type: 'stream', id: String(stream), revision: phase },
            payload: { ...change.payload, stream_id: stream, channel: { username: 'alice', subject: { type: 'user', id: owner } } } };
    };
    await check('a signed delivery still needs a coherent stream id and creator subject', async () => {
        const unlabeled = streamEvent(alice.subject, 7, 1, '3');
        delete unlabeled.actor;
        delete unlabeled.payload.channel.subject;
        const mixed = streamEvent(bob.subject, 7, 1, '4');
        mixed.actor.id = alice.subject;
        const mismatched = streamEvent(alice.subject, 7, 1, '5');
        mismatched.payload.stream_id = 8;
        const wrongService = { ...streamEvent(alice.subject, 7, 1, '6'), source: 'other' };
        for (const e of [unlabeled, mixed, mismatched, wrongService]) {
            assert.strictEqual((await post(bodyOf(e))).json().outcome, 'ignored:identity');
        }
        assert.strictEqual((await t.get(`/api/v1/events/${id}`)).json().status, 'scheduled');
    });

    await check('a signed start matches the subject, never somebody else with the same channel label', async () => {
        await t.ctx.s.db.exec(
            `INSERT INTO today_events (id, owner_subject, kind, channel, title, starts_at, tz, status, visibility, source, source_id, source_kind)
             VALUES ('tev_01JZ0000000000000000001', 'sys:live', 'stream', 'alice', 'Imported now', now(), 'UTC', 'live', 'public', 'live', 'stream:7', 'on_now'),
                    ('tev_01JZ0000000000000000002', 'sys:live', 'stream', 'alice', 'Other stream', now(), 'UTC', 'live', 'public', 'live', 'stream:8', 'on_now')`,
        );
        // Bob has inherited this spelling; there is no Bob schedule. Alice's
        // original schedule bears her former name, not her current channel.
        assert.strictEqual((await post(bodyOf(streamEvent(bob.subject, 8, 1, '7')))).json().outcome, 'ignored:no_event');
        assert.strictEqual((await t.get(`/api/v1/events/${id}`)).json().status, 'scheduled');
        const event = started(alice.subject);
        event.payload.channel.username = 'newalice';
        const r = await post(bodyOf(event));
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().outcome, 'live');
        const e = await t.get(`/api/v1/events/${id}`);
        assert.strictEqual(e.json().status, 'live');
        assert.strictEqual(e.json().seq, 1);
        const rows = await t.ctx.s.db.many("SELECT owner_subject FROM today_events WHERE source = 'live' ORDER BY source_id");
        assert.deepStrictEqual(rows.map(r => r.owner_subject), [alice.subject, bob.subject]);
        assert.strictEqual(await t.ctx.s.db.value('SELECT COUNT(*)::int AS n FROM today_processed WHERE event_id = $1', [event.event_id]), 1);
    });

    await check('an end for another stream or owner cannot close a renamed schedule', async () => {
        assert.strictEqual((await post(bodyOf(streamEvent(bob.subject, 7, 2, '8')))).json().outcome, 'ignored:owner');
        assert.strictEqual((await post(bodyOf(streamEvent(alice.subject, 9, 2, '9')))).json().outcome, 'ignored:no_event');
        assert.strictEqual((await post(bodyOf(streamEvent(alice.subject, 9, 1, 'A')))).json().outcome, 'ignored:obsolete');
        assert.strictEqual((await t.get(`/api/v1/events/${id}`)).json().status, 'live');
    });

    await check('a replayed delivery changes nothing', async () => {
        const b = bodyOf(started(alice.subject));
        const r = await post(b);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.json().duplicate, true);
        const e = await t.get(`/api/v1/events/${id}`);
        assert.strictEqual(e.json().status, 'live');
        assert.strictEqual(e.json().seq, 1, 'no second bump');
        assert.strictEqual(await t.ctx.s.db.value('SELECT COUNT(*)::int AS n FROM today_processed WHERE event_id = $1', [started(alice.subject).event_id]), 1);
    });

    await check('a signed live.stream.ended makes the live event done', async () => {
        const r = await post(bodyOf(ended(alice.subject)));
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json().outcome, 'done');
        const e = await t.get(`/api/v1/events/${id}`);
        assert.strictEqual(e.json().status, 'done');
        assert.strictEqual(e.json().seq, 2);
        const rows = await t.ctx.s.db.many("SELECT status FROM today_events WHERE source = 'live' ORDER BY source_id");
        assert.deepStrictEqual(rows.map(r => r.status), ['done', 'live']);
        assert.strictEqual((await post(bodyOf(streamEvent(alice.subject, 7, 1, 'B')))).json().outcome, 'ignored:obsolete');
    });

    await check('a bad signature is refused (401) and a forwarded request (403)', async () => {
        const b = bodyOf(started(alice.subject));
        const bad = await t.get('/internal/events', { method: 'POST', body: b, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(b, `${'wrong'.repeat(8)}`) } });
        assert.strictEqual(bad.status, 401);
        const forwarded = await t.get('/internal/events', { method: 'POST', body: b, headers: { 'content-type': 'application/json', 'X-Forwarded-For': '203.0.113.9', ...signDeliveryHeaders(b, SECRET) } });
        assert.strictEqual(forwarded.status, 403);
        const missing = await t.get('/internal/events', { method: 'POST', body: b, headers: { 'content-type': 'application/json' } });
        assert.strictEqual(missing.status, 401);
    });

    await check('with no secret configured the route answers 503', async () => {
        const t2 = await boot();
        const r = await t2.get('/internal/events', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
        assert.strictEqual(r.status, 503);
        await t2.close();
    });

    await t.close();
    done();
})();
