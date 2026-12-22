'use strict';
/**
 * Explicit Today feed withdrawals/restorations (Today#379 FIX): events that become followers-only, cancelled or
 * deleted are withdrawn at every position (oldest/newest/last item/empty/beyond the page limit and across 304),
 * events that merely age out after starting stay public history and are never withdrawn, withdrawal wins over
 * items/restored before serialization/ETag, and republished events restore at their original timestamp/position
 * both inside and outside the page window (after a scheduled or cancelled event was withdrawn earlier).
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const { createTodayFeed } = require('../server/feed-source');

const H = 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();

(async () => {
    let clock = Date.parse('2026-12-20T12:00:00Z');
    const t = await boot({ now: () => clock });
    try {
        const db = t.ctx.s.db;
        const owner = t.network.addUser('alice').subject;
        async function seed({ id, title, description = null, visibility = 'public', status = 'scheduled', startsAt, createdAt, ownerSubject = owner }) {
            await db.exec(
                `INSERT INTO today_events
                   (id, owner_subject, kind, channel, title, description, starts_at, ends_at, tz, status, visibility, url, seq, created_at, updated_at)
                 VALUES ($1, $2, 'event', NULL, $3, $4, $5::timestamptz, NULL, 'UTC', $6, $7, NULL, 0, $8::timestamptz, $8::timestamptz)`,
                [id, ownerSubject, title, description, iso(startsAt), status, visibility, iso(createdAt)],
            );
        }
        async function feed(limit = 50, headers = {}) {
            return await t.get(`/api/v1/feed/public?limit=${limit}`, { headers });
        }
        async function reset() {
            await db.exec('DELETE FROM today_feed_publications');
            await db.exec('DELETE FROM today_events');
        }

        await check('withdrawals for followers-only, cancelled and deleted events across positions and 304; aging keeps history', async () => {
            await reset();
            clock = Date.parse('2026-12-20T12:00:00Z');
            await seed({ id: 'tev_FEEDWOLD000000001', title: 'Old event', startsAt: clock + 2 * H, createdAt: clock - 4 * H });
            await seed({ id: 'tev_FEEDWNEW000000001', title: 'New event', startsAt: clock + 10 * H, createdAt: clock - 1 * H });

            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWNEW000000001', 'tev_FEEDWOLD000000001']);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);
            const before = r.headers.get('etag');

            // Oldest event made followers-only: explicit withdrawal, title/text gone, old ETag invalidated.
            await db.exec("UPDATE today_events SET visibility = 'followers' WHERE id = $1", ['tev_FEEDWOLD000000001']);
            r = await feed(50, { 'If-None-Match': before });
            assert.strictEqual(r.status, 200, 'visibility withdrawal invalidates the old ETag');
            assert.notStrictEqual(r.headers.get('etag'), before);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWNEW000000001']);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: 'tev_FEEDWOLD000000001', type: 'event' }]);
            assert.ok(!r.text.includes('Old event'), 'withdrawn title is absent from the cached response');
            const afterHide = r.headers.get('etag');
            assert.strictEqual((await feed(50, { 'If-None-Match': afterHide })).status, 304);
            assert.deepStrictEqual((await feed(50)).json().withdrawn, [{ id: 'tev_FEEDWOLD000000001', type: 'event' }], 'withdrawal stays stable while non-public');

            // Republishing inside the page restores the original position/timestamp and clears the withdrawal.
            await db.exec("UPDATE today_events SET visibility = 'public' WHERE id = $1", ['tev_FEEDWOLD000000001']);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWNEW000000001', 'tev_FEEDWOLD000000001']);
            assert.strictEqual(r.json().items[1].at, iso(clock - 4 * H));
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);

            // Cancel the newest event, then the last remaining one: the feed empties and still names withdrawals.
            await db.exec("UPDATE today_events SET status = 'cancelled' WHERE id = $1", ['tev_FEEDWNEW000000001']);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWOLD000000001']);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: 'tev_FEEDWNEW000000001', type: 'event' }]);
            await db.exec("UPDATE today_events SET status = 'cancelled' WHERE id = $1", ['tev_FEEDWOLD000000001']);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items, []);
            assert.deepStrictEqual(r.json().withdrawn, [
                { id: 'tev_FEEDWNEW000000001', type: 'event' }, { id: 'tev_FEEDWOLD000000001', type: 'event' },
            ]);
            const emptyEtag = r.headers.get('etag');
            assert.strictEqual((await feed(50, { 'If-None-Match': emptyEtag })).status, 304);
            assert.deepStrictEqual((await feed(50)).json().withdrawn, [
                { id: 'tev_FEEDWNEW000000001', type: 'event' }, { id: 'tev_FEEDWOLD000000001', type: 'event' },
            ]);

            // Deleted event also withdraws (last item / missing row).
            await db.exec('DELETE FROM today_events WHERE id = $1', ['tev_FEEDWNEW000000001']);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn, [
                { id: 'tev_FEEDWNEW000000001', type: 'event' }, { id: 'tev_FEEDWOLD000000001', type: 'event' },
            ]);

            // Aging: make both events public again, then let the old one start. Starting a still-public event is
            // history, not a withdrawal, and the empty feed after all start also withdraws nothing.
            await db.exec("UPDATE today_events SET visibility = 'public', status = 'scheduled' WHERE id = $1", ['tev_FEEDWOLD000000001']);
            await seed({ id: 'tev_FEEDWNEW000000001', title: 'New event', startsAt: clock + 10 * H, createdAt: clock - 1 * H });
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWNEW000000001', 'tev_FEEDWOLD000000001']);
            assert.deepStrictEqual(r.json().withdrawn, []);
            clock = Date.parse('2026-12-20T15:00:00Z'); // old event started; new one still upcoming
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWNEW000000001']);
            assert.deepStrictEqual(r.json().withdrawn, [], 'a started public event ages out without withdrawal');
            clock = Date.parse('2026-12-21T12:00:00Z'); // all started: empty upcoming feed
            r = await feed(50);
            assert.deepStrictEqual(r.json().items, []);
            assert.deepStrictEqual(r.json().withdrawn, [], 'empty feed after aging withdraws no public history');
            assert.strictEqual((await feed(50, { 'If-None-Match': r.headers.get('etag') })).status, 304);
        });

        await check('republishing outside the page window restores at original timestamp with stable ETag and active history', async () => {
            await reset();
            clock = Date.parse('2026-12-20T12:00:00Z');
            await seed({ id: 'tev_FEEDWA00000000001', title: 'Older festival', startsAt: clock + 20 * H, createdAt: clock - 5 * H });
            await seed({ id: 'tev_FEEDWB00000000001', title: 'Newer festival', startsAt: clock + 30 * H, createdAt: clock - 1 * H });

            let r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWB00000000001', 'tev_FEEDWA00000000001']);
            assert.deepStrictEqual(r.json().withdrawn, []);

            await db.exec("UPDATE today_events SET status = 'cancelled' WHERE id = $1", ['tev_FEEDWA00000000001']);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: 'tev_FEEDWA00000000001', type: 'event' }]);
            const cancelledEtag = r.headers.get('etag');
            assert.strictEqual((await feed(50, { 'If-None-Match': cancelledEtag })).status, 304);

            // Republish while the page limit hides it: restored carries the full item with the original timestamp.
            await db.exec("UPDATE today_events SET status = 'scheduled' WHERE id = $1", ['tev_FEEDWA00000000001']);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWB00000000001']);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), ['tev_FEEDWA00000000001']);
            assert.strictEqual(r.json().restored[0].at, iso(clock - 5 * H), 'restored event keeps its original timestamp');
            assert.strictEqual(r.json().restored[0].title, 'Coming up: Older festival');
            const restoredEtag = r.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': restoredEtag })).status, 304, 'restored response is stable outside the page');

            // Widening the page serves both inside items at the original order/timestamp and clears restored.
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWB00000000001', 'tev_FEEDWA00000000001']);
            assert.deepStrictEqual(r.json().items.map((i) => i.at), [iso(clock - H), iso(clock - 5 * H)]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);
            // Narrowing again preserves the still-public older event; because its withdrawn flag is never cleared
            // by another reader's wider GET, it still arrives in restored so Network's 50-item poll can see it.
            r = await feed(1);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWB00000000001']);
            assert.deepStrictEqual(r.json().withdrawn, [], 'still-upcoming public history outside the page is preserved');
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), ['tev_FEEDWA00000000001']);
            assert.strictEqual(r.json().restored[0].at, iso(clock - 5 * H));
            assert.strictEqual(r.json().restored[0].starts_at, iso(clock + 20 * H));
            const narrowEtag = r.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': narrowEtag })).status, 304, 'narrow restored response stays 304-stable');
        });

        await check('a wider GET does not clear a restoration before the narrower Network poll; reschedule updates starts_at and text', async () => {
            await reset();
            clock = Date.parse('2026-12-20T12:00:00Z');
            await seed({ id: 'tev_FEEDWC00000000001', title: 'Oldest restore', startsAt: clock + 20 * H, createdAt: clock - 5 * H });
            await seed({ id: 'tev_FEEDWD00000000001', title: 'Middle restore', startsAt: clock + 30 * H, createdAt: clock - 3 * H });
            await seed({ id: 'tev_FEEDWE00000000001', title: 'Newest restore', startsAt: clock + 40 * H, createdAt: clock - 1 * H });
            let r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWE00000000001', 'tev_FEEDWD00000000001', 'tev_FEEDWC00000000001']);
            // Withdraw the oldest, republish, then let a 3-item reader see all three before a 1-item Network poll.
            await db.exec("UPDATE today_events SET status = 'cancelled' WHERE id = $1", ['tev_FEEDWC00000000001']);
            r = await feed(50);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: 'tev_FEEDWC00000000001', type: 'event' }]);
            await db.exec("UPDATE today_events SET status = 'scheduled' WHERE id = $1", ['tev_FEEDWC00000000001']);
            r = await feed(3);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWE00000000001', 'tev_FEEDWD00000000001', 'tev_FEEDWC00000000001']);
            assert.deepStrictEqual(r.json().restored, []);
            r = await feed(1);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), ['tev_FEEDWE00000000001']);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), ['tev_FEEDWC00000000001'], 'wider GET did not consume the restoration');
            assert.strictEqual(r.json().restored[0].at, iso(clock - 5 * H));
            const etag = r.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': etag })).status, 304);
            // Rescheduling changes both the card text label and the structured starts_at in the same response.
            await db.exec('UPDATE today_events SET starts_at = $2::timestamptz WHERE id = $1', ['tev_FEEDWE00000000001', iso(clock + 50 * H)]);
            r = await feed(50);
            const rescheduled = r.json().items.find((i) => i.id === 'tev_FEEDWE00000000001');
            assert.strictEqual(rescheduled.starts_at, iso(clock + 50 * H));
            assert.ok(rescheduled.text.startsWith('Starts 2026-12-22 14:00 UTC'), rescheduled.text);
            assert.strictEqual(rescheduled.at, iso(clock - H), 'reschedule keeps the original publication time');
            assert.deepStrictEqual(r.json().restored, [], 'served inside the page, so not duplicated in restored');
            r = await feed(1);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), ['tev_FEEDWC00000000001']);
            assert.strictEqual(r.json().restored[0].starts_at, iso(clock + 20 * H));
        });

        await check('legacy /api/v1/events reads are tracked for withdrawals while aging stays history', async () => {
            await reset();
            clock = Date.parse('2026-12-20T12:00:00Z');
            await seed({ id: 'tev_FEEDWL00000000001', title: 'Legacy read event', startsAt: clock + 5 * H, createdAt: clock - 2 * H });
            const legacy = await t.get(`/api/v1/events?from=${encodeURIComponent(iso(clock))}&to=${encodeURIComponent(iso(clock + 60 * 24 * H))}&limit=100`);
            assert.strictEqual(legacy.status, 200, legacy.text);
            assert.ok(legacy.text.includes('Legacy read event'));
            const tracked = await db.prepare('SELECT withdrawn FROM today_feed_publications WHERE source_id = ?').get('tev_FEEDWL00000000001');
            assert.ok(tracked, 'the legacy events reader records its served event in the same receipt');
            assert.strictEqual(Number(tracked.withdrawn), 0);
            // It becomes followers-only before the new feed ever served it: explicit withdrawal still happens.
            await db.exec("UPDATE today_events SET visibility = 'followers' WHERE id = $1", ['tev_FEEDWL00000000001']);
            let r = await feed(50);
            assert.deepStrictEqual(r.json().items, []);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: 'tev_FEEDWL00000000001', type: 'event' }]);

            // A legacy-served public event that merely starts is aging history, never a withdrawal.
            await reset();
            await seed({ id: 'tev_FEEDWL00000000002', title: 'Aging legacy event', startsAt: clock + 2 * H, createdAt: clock - H });
            const legacyAging = await t.get(`/api/v1/events?from=${encodeURIComponent(iso(clock))}&to=${encodeURIComponent(iso(clock + 60 * 24 * H))}&limit=100`);
            assert.strictEqual(legacyAging.status, 200, legacyAging.text);
            clock = clock + 3 * H;
            r = await feed(50);
            assert.deepStrictEqual(r.json().items, []);
            assert.deepStrictEqual(r.json().withdrawn, [], 'legacy-served public event that started is not withdrawn');
            const row = await db.prepare('SELECT withdrawn FROM today_feed_publications WHERE source_id = ?').get('tev_FEEDWL00000000002');
            assert.strictEqual(Number(row.withdrawn), 0);
        });

        await check('a never-served candidate withdrawn before the authoritative snapshot has no receipt', async () => {
            await reset();
            const id = 'tev_FEEDWR00000000001';
            await seed({ id, title: 'Candidate fixture', startsAt: clock + 5 * H, createdAt: clock - H });
            const orig = db.maybe;
            let fired = false;
            db.maybe = async function (sql, params) {
                if (!fired && sql.includes('WITH upcoming AS')) {
                    fired = true;
                    await db.exec("UPDATE today_events SET visibility = 'followers' WHERE id = $1", [id]);
                }
                return await orig.call(db, sql, params);
            };
            try {
                const r = await feed(50);
                assert.strictEqual(fired, true);
                assert.strictEqual(r.status, 200);
                assert.deepStrictEqual([r.json().items, r.json().withdrawn, r.json().restored], [[], [], []]);
                assert.ok(!r.text.includes(id));
                assert.strictEqual(await db.maybe('SELECT source_id FROM today_feed_publications WHERE source_id = $1', [id]), null);
            } finally { db.maybe = orig; }
        });

        await check('withdrawal wins over items and restored before serialization and ETag', async () => {
            const row = {
                id: 'tev_RACE0000000000001', owner_subject: owner, title: 'Race event', description: 'Race secret description',
                starts_at: iso(clock + 5 * H), created_at: iso(clock - H), updated_at: iso(clock - H),
            };
            const fakeDb = {
                tx: async (fn) => await fn(),
                query: async () => ({ rowCount: 0 }),
                maybe: async () => ({ items: [row], withdrawn: [row.id], restored: [row] }),
            };
            const todayFeed = createTodayFeed({ s: { db: fakeDb, now: () => clock }, now: () => clock, log: { warn() {} } });
            const out = await todayFeed.serve({ limit: 50 });
            assert.deepStrictEqual(out.items, [], 'same-key item is removed by withdrawal');
            assert.deepStrictEqual(out.withdrawn, [{ id: row.id, type: 'event' }]);
            assert.deepStrictEqual(out.restored, [], 'same-key restored row is removed by withdrawal');
            const fakeRes = {
                headers: {},
                set(obj) { Object.assign(this.headers, obj); return this; },
                status(code) { this.statusCode = code; return this; },
                send(body) { this.body = body; return this; },
                end() { this.ended = true; return this; },
            };
            await todayFeed.handler({ query: { limit: '50' }, get: () => null }, fakeRes);
            assert.strictEqual(fakeRes.statusCode, 200);
            const body = JSON.parse(fakeRes.body);
            assert.deepStrictEqual(body.items, []);
            assert.deepStrictEqual(body.withdrawn, [{ id: row.id, type: 'event' }]);
            assert.deepStrictEqual(body.restored, []);
            assert.ok(!fakeRes.body.includes('Race event'), 'withdrawn title never reaches the serialized cached response');
            assert.ok(!fakeRes.body.includes('Race secret description'), 'withdrawn text never reaches the serialized cached response');
        });

        await check('the first upgrade poll keeps unproven history out, then tracks the actual last public card across empty and 304', async () => {
            await reset();
            clock = Date.parse('2026-12-20T12:00:00Z');
            const preFollow = 'tev_FEEDPRE0000000001';
            const preCancel = 'tev_FEEDPRE0000000002';
            const preAging = 'tev_FEEDPRE0000000003';
            const upcomingNew = 'tev_FEEDPRE0000000004';
            await seed({ id: preFollow, title: 'Unproven hidden fixture', startsAt: clock + 5 * H, createdAt: clock - 4 * H, visibility: 'followers' });
            await seed({ id: preCancel, title: 'Unproven cancelled fixture', startsAt: clock + 6 * H, createdAt: clock - 3 * H, status: 'cancelled' });
            await seed({ id: preAging, title: 'Public aging history', startsAt: clock - H, createdAt: clock - 2 * H });
            await seed({ id: upcomingNew, title: 'Upcoming new', startsAt: clock + 10 * H, createdAt: clock - H });
            // Replay the original upgrade bootstrap on this inert fixture. It intentionally
            // grants no proof under the additive migration, even for eligible rows.
            const sql = require('node:fs').readFileSync(require('node:path').join(__dirname, '../migrations/0007_feed_publications_backfill.sql'), 'utf8');
            await db.exec(sql);
            const candidates = await db.many('SELECT publicly_served FROM today_feed_publications ORDER BY source_id');
            assert.deepStrictEqual(candidates, Array.from({length:4}, () => ({publicly_served:false})));
            let r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [upcomingNew]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.ok(!r.text.includes(preFollow) && !r.text.includes(preCancel) && !r.text.includes(preAging));
            assert.strictEqual((await feed(1, { 'If-None-Match': r.headers.get('etag') })).status, 304);
            const receipts = await db.prepare('SELECT source_id, publicly_served FROM today_feed_publications ORDER BY source_id').all();
            assert.deepStrictEqual(receipts.filter((r) => r.publicly_served), [{ source_id: upcomingNew, publicly_served: true }]);

            await db.exec("UPDATE today_events SET visibility = 'followers' WHERE id = $1", [upcomingNew]);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items, []);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: upcomingNew, type: 'event' }]);
            assert.strictEqual((await feed(1, { 'If-None-Match': r.headers.get('etag') })).status, 304);
        });

        await check('a public reschedule beyond 60 days retires the stale card and returning in-window restores the original position', async () => {
            await reset();
            clock = Date.parse('2026-12-20T12:00:00Z');
            const rescheduled = 'tev_FEEDRES0000000001';
            const newer = 'tev_FEEDRES0000000002';
            await seed({ id: rescheduled, title: 'Moved festival', startsAt: clock + 5 * H, createdAt: clock - 5 * H });
            await seed({ id: newer, title: 'Another festival', startsAt: clock + 6 * H, createdAt: clock - H });
            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newer, rescheduled]);
            const oldItem = r.json().items.find((i) => i.id === rescheduled);
            assert.ok(oldItem.text.startsWith('Starts 2026-12-20 17:00 UTC'));
            assert.strictEqual(oldItem.starts_at, iso(clock + 5 * H));
            const oldEtag = r.headers.get('etag');

            // Public reschedule past the 60-day window: the old upcoming date/starts_at card is retired, not left stale.
            await db.exec('UPDATE today_events SET starts_at = $2::timestamptz WHERE id = $1', [rescheduled, iso(clock + 90 * 24 * H)]);
            r = await feed(50, { 'If-None-Match': oldEtag });
            assert.strictEqual(r.status, 200, 'retiring a beyond-window reschedule invalidates the old ETag');
            assert.notStrictEqual(r.headers.get('etag'), oldEtag);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newer]);
            assert.deepStrictEqual(r.json().withdrawn, [{ id: rescheduled, type: 'event' }]);
            assert.ok(!r.text.includes('Moved festival') && !r.text.includes('2026-12-20 17:00 UTC'), 'stale date/title leave the cached response');
            assert.deepStrictEqual(r.json().restored, []);
            const withdrawnEtag = r.headers.get('etag');
            assert.strictEqual((await feed(50, { 'If-None-Match': withdrawnEtag })).status, 304);
            assert.deepStrictEqual((await feed(50)).json().withdrawn, [{ id: rescheduled, type: 'event' }], 'retirement stays durable');

            // Reschedule back inside the window: inside a narrow page it arrives in restored with fresh text and
            // starts_at at the original publication timestamp; a wider page serves it in items at the original order.
            await db.exec('UPDATE today_events SET starts_at = $2::timestamptz WHERE id = $1', [rescheduled, iso(clock + 20 * H)]);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newer]);
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored.map((i) => i.id), [rescheduled]);
            assert.strictEqual(r.json().restored[0].at, iso(clock - 5 * H), 'original publication position kept');
            assert.strictEqual(r.json().restored[0].starts_at, iso(clock + 20 * H), 'structured start is the new date');
            assert.ok(r.json().restored[0].text.startsWith('Starts 2026-12-21 08:00 UTC'), r.json().restored[0].text);
            const restoredEtag = r.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': restoredEtag })).status, 304);
            r = await feed(50);
            assert.deepStrictEqual(r.json().items.map((i) => i.id), [newer, rescheduled]);
            assert.strictEqual(r.json().items.find((i) => i.id === rescheduled).starts_at, iso(clock + 20 * H));
            assert.ok(r.json().items.find((i) => i.id === rescheduled).text.startsWith('Starts 2026-12-21 08:00 UTC'));
            assert.deepStrictEqual(r.json().withdrawn, []);
            assert.deepStrictEqual(r.json().restored, []);
        });
    } finally {
        await t.close();
    }
    done();
})();
