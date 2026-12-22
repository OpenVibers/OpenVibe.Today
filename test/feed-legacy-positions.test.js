'use strict';
/**
 * Pre-upgrade cards (Today#379 review, point 2). Network's older Today reader showed public events before Today
 * recorded publication proof, so those cards have none. Migration 0009 records, at upgrade, the position such a
 * card has (created_at) for every event that was public at some point; Network's service-only status read
 * presents the card's position (legacy_at) and Today confirms hide/restore, terminal removal (cancellation,
 * erasure) only for that exact position, then promotes it to proof so the public feed withdraws and restores it
 * too. A never-public ID, a wrong or missing position and an unknown ID all answer the same 404; an outage is a
 * 500 and changes nothing. Both reader orders: the public feed before and after the status read, and the legacy
 * list proving a row on its own.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { serviceAuth } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/boot');

const H = 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();

(async () => {
    const start = Date.parse('2026-12-20T12:00:00Z');
    let clock = start;
    const t = await boot({ now: () => clock });
    try {
        const db = t.ctx.s.db;
        const alice = t.network.addUser('legacy-owner');
        const secs = Math.floor(Date.now() / 1000);
        const bearer = serviceAuth.signServiceToken({
            iss: t.network.issuer(), sub: 'svc:network', actor_type: 'service', aud: ['openvibe.today'],
            cap: ['today.feed.reconcile'], iat: secs, exp: secs + 300, jti: 'tok_today_legacy_positions',
        }, t.network.privatePem);
        const route = (id) => `/api/v1/events/${id}`;
        const status = (id, at, options = { bearer }) =>
            t.get(`${route(id)}?feed_status=1${at ? `&legacy_at=${encodeURIComponent(at)}` : ''}`, options);
        const feed = (limit = 50) => t.get(`/api/v1/feed/public?limit=${limit}`);
        const receipt = (id) => db.maybe('SELECT publicly_served, withdrawn FROM today_feed_publications WHERE source_id = $1', [id]);
        const create = async (title, visibility, startsIn) => {
            clock += 1000; // distinct created_at per event, as in life
            const r = await t.get('/api/v1/events', { as: alice, json: { kind: 'event', title, starts_at: iso(start + startsIn), tz: 'UTC', visibility } });
            assert.strictEqual(r.status, 201, r.text);
            return r.json();
        };
        const erase = async (id) => {
            // What account erasure does to an event: the row and its outbox history go.
            await db.exec('DELETE FROM today_events WHERE id = $1', [id]);
            await db.exec("DELETE FROM today_outbox WHERE payload->>'event_id' = $1", [id]);
        };

        // ── Before the upgrade: the older reader showed these public cards, with no proof recorded anywhere. ──
        const hideRestore = await create('Legacy hide and restore', 'public', 5 * H);
        const cancelAfter = await create('Legacy cancelled after', 'public', 6 * H);
        const erasedAfter = await create('Legacy erased after', 'public', 7 * H);
        const cancelledBefore = await create('Legacy cancelled before', 'public', 8 * H);
        const stillPublic = await create('Legacy still public', 'public', 9 * H);
        const neverPublic = await create('Never public, cancelled', 'followers', 10 * H);
        const neverPublicErased = await create('Never public, erased', 'followers', 11 * H);
        const neverPublicHidden = await create('Never public, hidden', 'followers', 12 * H);
        assert.strictEqual((await t.get(route(cancelledBefore.id), { as: alice, method: 'DELETE' })).status, 200);
        clock += 1000;
        const imported = 'tev_LEGACYIMPORT000001';
        await db.exec(`INSERT INTO today_events (id, owner_subject, kind, title, tz, visibility, status, starts_at, source, source_id, created_at, updated_at)
            VALUES ($1, 'sys:import', 'event', 'Imported holiday', 'UTC', 'public', 'cancelled', $2, 'ics', 'holiday-1', $3, $3)`,
        [imported, iso(start + 13 * H), iso(clock)]);
        const importedAt = iso(clock);
        // The ledger as 0006..0008 leave it at upgrade: 0007's unverified seed rows, no proof.
        await db.exec('DELETE FROM today_feed_publications');
        await db.exec(fs.readFileSync(path.join(__dirname, '../migrations/0007_feed_publications_backfill.sql'), 'utf8'));
        // 0009 already added legacy_at when this test database migrated; replay only its seed INSERT because the
        // native PostgreSQL test role is DML-only (no ALTER TABLE).
        await db.exec(fs.readFileSync(path.join(__dirname, '../migrations/0009_feed_legacy_positions.sql'), 'utf8')
            .replace(/^ALTER TABLE[^;]*;\s*/m, ''));
        assert.deepStrictEqual(await db.many('SELECT source_id FROM today_feed_publications WHERE publicly_served'), []);
        assert.deepStrictEqual(
            (await db.many('SELECT source_id FROM today_feed_publications WHERE legacy_at IS NOT NULL ORDER BY source_id')).map((r) => r.source_id),
            [hideRestore.id, cancelAfter.id, erasedAfter.id, cancelledBefore.id, stillPublic.id, imported].sort(),
            'a position only for events with evidence of having been public');

        // ── After the upgrade. ──
        clock = start + 30 * 60_000;
        assert.strictEqual((await t.get(route(hideRestore.id), { as: alice, method: 'PATCH', json: { visibility: 'followers' } })).status, 200);
        assert.strictEqual((await t.get(route(cancelAfter.id), { as: alice, method: 'DELETE' })).status, 200);
        await erase(erasedAfter.id);
        assert.strictEqual((await t.get(route(neverPublic.id), { as: alice, method: 'DELETE' })).status, 200);
        await erase(neverPublicErased.id);
        const unknownText = (await t.get(route('tev_LEGACYUNKNOWN00001'))).text;
        const legacyIds = [hideRestore.id, cancelAfter.id, erasedAfter.id, cancelledBefore.id, imported];
        const neverIds = [neverPublic.id, neverPublicErased.id, neverPublicHidden.id];

        await check('feed first: an unconfirmed legacy card is neither withdrawn nor exposed by the public feed', async () => {
            const r = await feed();
            assert.strictEqual(r.status, 200);
            for (const id of [...legacyIds, ...neverIds]) assert.ok(!r.text.includes(id), `${id} is not in the anonymous feed`);
        });

        await check('unknown: a missing or wrong position, another caller, or a never-public ID answers the plain 404', async () => {
            const wrong = iso(Date.parse(hideRestore.created_at) + 1);
            for (const reply of [await status(hideRestore.id), await status(hideRestore.id, wrong),
                await status(hideRestore.id, 'not-a-time'), await status(hideRestore.id, hideRestore.created_at, {}),
                await status('tev_LEGACYUNKNOWN00001', hideRestore.created_at)]) {
                assert.strictEqual(reply.status, 404);
                assert.strictEqual(reply.text, unknownText);
            }
            for (const row of [neverPublic, neverPublicErased, neverPublicHidden]) {
                const reply = await status(row.id, row.created_at);
                assert.strictEqual(reply.status, 404, `${row.title}: never public, even with its exact position`);
                assert.strictEqual(reply.text, unknownText);
                const kept = await receipt(row.id);
                assert.ok(!kept || kept.publicly_served === false, `${row.title} gets no proof`);
            }
            assert.deepStrictEqual(await receipt(hideRestore.id), { publicly_served: false, withdrawn: false });
        });

        await check('outage: a storage failure is a 500 and confirms nothing', async () => {
            const maybe = db.maybe;
            db.maybe = async function (sql, params) {
                if (String(sql).includes('feed_publication_proof')) throw new Error('synthetic outage');
                return maybe.call(db, sql, params);
            };
            try {
                const r = await status(cancelAfter.id, cancelAfter.created_at);
                assert.strictEqual(r.status, 500);
                assert.ok(!r.text.includes('removed') && !r.text.includes('hidden'));
            } finally { db.maybe = maybe; }
            assert.deepStrictEqual(await receipt(cancelAfter.id), { publicly_served: false, withdrawn: false });
        });

        await check('hide then restore: the verified position answers hidden, then the public event at its original place', async () => {
            const hidden = await status(hideRestore.id, hideRestore.created_at);
            assert.strictEqual(hidden.status, 200, hidden.text);
            assert.deepStrictEqual(hidden.json(), { id: hideRestore.id, status: 'hidden', at: iso(clock) });
            assert.deepStrictEqual(await receipt(hideRestore.id), { publicly_served: true, withdrawn: false });
            // Feed after the status read: the confirmed card is now withdrawn publicly too.
            let r = await feed();
            assert.ok(r.json().withdrawn.some((w) => w.id === hideRestore.id));
            assert.ok(!r.text.includes('Legacy hide and restore'));
            // Proof now answers without the position.
            assert.strictEqual((await status(hideRestore.id)).json().status, 'hidden');
            clock += 60_000;
            assert.strictEqual((await t.get(route(hideRestore.id), { as: alice, method: 'PATCH', json: { visibility: 'public' } })).status, 200);
            const back = await status(hideRestore.id, hideRestore.created_at);
            assert.strictEqual(back.json().id, hideRestore.id);
            assert.strictEqual(back.json().visibility, 'public');
            assert.strictEqual(back.json().created_at, hideRestore.created_at);
            r = await feed(1);
            const restored = [...r.json().items, ...r.json().restored].find((e) => e.id === hideRestore.id);
            assert.ok(restored, 'restored by the public feed');
            assert.strictEqual(restored.at, hideRestore.created_at, 'at the legacy card\'s original position');
        });

        await check('terminal removal: cancellation (after or before the upgrade), an import retired and erasure answer removed', async () => {
            const expect = [[cancelAfter, cancelAfter.created_at], [cancelledBefore, cancelledBefore.created_at],
                [{ id: imported }, importedAt], [erasedAfter, erasedAfter.created_at]];
            for (const [row, at] of expect) {
                const r = await status(row.id, at);
                assert.strictEqual(r.status, 200, `${row.id}: ${r.text}`);
                assert.strictEqual(r.json().id, row.id);
                assert.strictEqual(r.json().status, 'removed');
                assert.deepStrictEqual(Object.keys(r.json()).sort(), ['at', 'id', 'status']);
                assert.strictEqual((await receipt(row.id)).publicly_served, true);
            }
            const r = await feed();
            for (const id of [cancelAfter.id, cancelledBefore.id, imported, erasedAfter.id]) {
                assert.ok(r.json().withdrawn.some((w) => w.id === id), `${id} withdrawn by the feed after confirmation`);
            }
            for (const id of neverIds) assert.ok(!r.text.includes(id));
            assert.ok(r.json().withdrawn.every((w) => Object.keys(w).length === 2), 'the public feed never says why');
        });

        await check('still public: the event is returned and its position becomes proof for a later hide', async () => {
            const r = await status(stillPublic.id, stillPublic.created_at);
            assert.strictEqual(r.json().id, stillPublic.id);
            assert.strictEqual(r.json().status, 'scheduled');
            assert.strictEqual((await receipt(stillPublic.id)).publicly_served, true);
            assert.strictEqual((await t.get(route(stillPublic.id), { as: alice, method: 'PATCH', json: { visibility: 'followers' } })).status, 200);
            assert.strictEqual((await status(stillPublic.id)).json().status, 'hidden');
            assert.ok((await feed(1)).json().withdrawn.some((w) => w.id === stillPublic.id));
        });

        await check('legacy list first: a row the list returned is proven on its own, whatever position is presented', async () => {
            const listed = await create('Listed after upgrade', 'public', 14 * H);
            const list = await t.get(`/api/v1/events?from=${encodeURIComponent(iso(start + 13.5 * H))}&to=${encodeURIComponent(iso(start + 14.5 * H))}`);
            assert.deepStrictEqual(list.json().events.map((e) => e.id), [listed.id]);
            assert.strictEqual(await db.value('SELECT legacy_at FROM today_feed_publications WHERE source_id = $1', [listed.id]), null);
            assert.strictEqual((await t.get(route(listed.id), { as: alice, method: 'DELETE' })).status, 200);
            const r = await status(listed.id, iso(0));
            assert.strictEqual(r.json().status, 'removed');
            assert.ok((await feed()).json().withdrawn.some((w) => w.id === listed.id));
        });
    } finally { await t.close(); }
    done();
})();
