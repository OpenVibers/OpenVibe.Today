'use strict';
// Today's public feed source (plan 10c, feed coverage v2): GET /api/v1/feed/public through openvibe-shared/feed-source.
// Public upcoming events only (no followers-only, cancelled, past, private or internal data), newest first by
// created_at/at, cleaned/bounded text, limit bounds, CORS/cache/ETag/304, empty store, malformed rows skipped, and
// a database failure answered as 503 feed.unavailable.
const assert = require('assert');
const { normaliseItem } = require('openvibe-shared/feed-source');
const { boot, check, done } = require('./helpers/boot');

const NOW = Date.parse('2026-12-20T12:00:00Z');
const H = 60 * 60_000;
const D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();
const TITLE_PREFIX = 'Coming up: ';

const IDS = {
    pubOld: 'tev_FEEDPUB0000000001',
    pubNoDesc: 'tev_FEEDPUB0000000002',
    pubHostile: 'tev_FEEDPUB0000000003',
    pubLiveFuture: 'tev_FEEDPUB0000000004',
    followers: 'tev_FEEDPRIV0000000001',
    cancelled: 'tev_FEEDCANC0000000001',
    past: 'tev_FEEDPAST0000000001',
    pastLive: 'tev_FEEDPASTLIVE000001',
    far: 'tev_FEEDFAR00000000001',
    badId: 'bad id/with/slash',
    blankTitle: 'tev_FEEDBLANK000000001',
};

(async () => {
    const t = await boot({ now: () => NOW });
    const ownerSubject = t.network.addUser('alice').subject;
    const feedToken = 'feedtoken_fixture_readonly';
    try {
        await check('empty store returns an empty Today feed, without sign-in', async () => {
            const r = await t.get('/api/v1/feed/public');
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            assert.strictEqual(body.site, 'today');
            assert.strictEqual(body.site_name, 'Today');
            assert.deepStrictEqual(body.items, []);
            assert.strictEqual(Date.parse(body.generated_at), NOW);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
        });

        const seed = async ({ id, title, description = null, visibility = 'public', status = 'scheduled',
            startsAt, createdAt, updatedAt = createdAt, kind = 'event' }) => {
            await t.ctx.s.db.exec(
                `INSERT INTO today_events
                   (id, owner_subject, kind, channel, title, description, starts_at, ends_at, tz, status, visibility, url, seq, created_at, updated_at)
                 VALUES ($1, $2, $3, NULL, $4, $5, $6::timestamptz, NULL, 'UTC', $7, $8, NULL, 0, $9::timestamptz, $10::timestamptz)`,
                [id, ownerSubject, kind, title, description, iso(startsAt), status, visibility, iso(createdAt), iso(updatedAt)],
            );
        };

        const hostileTitle = '  <b>Night</b> <script>alert(1)</script> party\t\u0007  ';
        const hostileDescription = '<i>Join</i> <script>alert(2)</script>\n\tus\u0007 <b>now</b> ' + 'z'.repeat(300);
        const hostileStarts = NOW + 2 * H;
        // Eligible public upcoming events; created_at order differs from starts_at order on purpose.
        await seed({ id: IDS.pubOld, title: 'Community meetup', description: 'Bring questions', startsAt: NOW + 1 * H, createdAt: NOW - 3 * H });
        await seed({ id: IDS.pubNoDesc, title: 'Open office hours', startsAt: NOW + 3 * H, createdAt: NOW - 2 * H });
        await seed({ id: IDS.pubHostile, title: hostileTitle, description: hostileDescription, startsAt: hostileStarts, createdAt: NOW - 1 * H });
        await seed({ id: IDS.pubLiveFuture, title: 'Live planning room', description: 'Status live is still upcoming', status: 'live', startsAt: NOW + 5 * H, createdAt: NOW - 15 * 60_000 });
        // Everything below stays out of the feed.
        await seed({ id: IDS.followers, title: 'Followers Secret', visibility: 'followers', startsAt: NOW + 4 * H, createdAt: NOW - 5 * 60_000 });
        await seed({ id: IDS.cancelled, title: 'Cancelled Secret', status: 'cancelled', startsAt: NOW + 4 * H, createdAt: NOW - 4 * 60_000 });
        await seed({ id: IDS.past, title: 'Past Event', startsAt: NOW - 1 * H, createdAt: NOW - 2 * H });
        await seed({ id: IDS.pastLive, title: 'Past Live', status: 'live', startsAt: NOW - 2 * H, createdAt: NOW - 2 * H });
        await seed({ id: IDS.far, title: 'Far Future Event', startsAt: NOW + 61 * D, createdAt: NOW - 4 * H });
        await seed({ id: IDS.badId, title: 'Invalid Id Event', startsAt: NOW + 2 * H, createdAt: NOW - 5 * H });
        await seed({ id: IDS.blankTitle, title: ' <b> </b> ', startsAt: NOW + 2 * H, createdAt: NOW - 6 * H });
        await t.ctx.s.db.exec(
            `INSERT INTO today_reminders (subject, event_id, remind_at, created_at)
             VALUES ($1, $2, $3::timestamptz, $3::timestamptz)`,
            [ownerSubject, IDS.pubOld, iso(NOW)],
        );
        await t.ctx.s.db.exec(
            `INSERT INTO today_feeds (subject, token, created_at) VALUES ($1, $2, $3::timestamptz)`,
            [ownerSubject, feedToken, iso(NOW)],
        );

        await check('only public non-cancelled upcoming events, newest first by at (created_at), with canonical URLs', async () => {
            const r = await t.get('/api/v1/feed/public');
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            assert.deepStrictEqual(body.items.map((it) => it.id), [IDS.pubLiveFuture, IDS.pubHostile, IDS.pubNoDesc, IDS.pubOld]);
            assert.deepStrictEqual(body.items.map((it) => Date.parse(it.at)), [NOW - 15 * 60_000, NOW - 1 * H, NOW - 2 * H, NOW - 3 * H]);
            for (const it of body.items) {
                assert.strictEqual(it.type, 'event');
                assert.strictEqual(it.kind, 'event');
                assert.ok(it.title.startsWith(TITLE_PREFIX), it.title);
                assert.strictEqual(it.url, `https://openvibe.today/e/${encodeURIComponent(it.id)}`);
                assert.ok(it.text.startsWith('Starts '), it.text);
                assert.ok(it.text.endsWith(' UTC') || it.text.includes(' UTC · '), it.text);
                const standard = { ...it };
                delete standard.starts_at;
                assert.deepStrictEqual(normaliseItem(standard, { origin: 'https://openvibe.today' }), standard);
                assert.ok(Number.isFinite(Date.parse(it.starts_at)), 'structured starts_at is present');
                const label = /^Starts (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) UTC/.exec(it.text);
                assert.ok(label, it.text);
                assert.strictEqual(Date.parse(it.starts_at), Date.parse(`${label[1]}T${label[2]}:00Z`), 'starts_at matches the card label');
            }
            const [live, hostile, noDesc, old] = body.items;
            assert.strictEqual(live.title, 'Coming up: Live planning room');
            assert.strictEqual(live.text, 'Starts 2026-12-20 17:00 UTC · Status live is still upcoming');
            assert.strictEqual(noDesc.title, 'Coming up: Open office hours');
            assert.strictEqual(noDesc.text, 'Starts 2026-12-20 15:00 UTC');
            assert.strictEqual(old.title, 'Coming up: Community meetup');
            assert.strictEqual(old.text, 'Starts 2026-12-20 13:00 UTC · Bring questions');
            assert.strictEqual(old.url, `https://openvibe.today/e/${IDS.pubOld}`);

            assert.strictEqual(hostile.title, 'Coming up: Night party');
            const label = 'Starts 2026-12-20 14:00 UTC';
            assert.ok(hostile.text.startsWith(`${label} · Join us now zzz`), hostile.text.slice(0, 80));
            const descPart = hostile.text.slice(label.length + 3);
            assert.strictEqual(descPart.length, 220, 'description is bounded to 220 characters');
            assert.ok(!/[<>]/.test(hostile.title) && !/[<>]/.test(hostile.text), 'no HTML markup in title/text');
            assert.ok(!/[\u0000-\u001f\u007f]/.test(hostile.title) && !/[\u0000-\u001f\u007f]/.test(hostile.text), 'no control characters');
            assert.ok(!/alert|script/i.test(hostile.title + ' ' + hostile.text), 'script markup never reaches the card');

            assert.deepStrictEqual(body.withdrawn, [IDS.cancelled, IDS.far, IDS.followers].sort()
                .map((id) => ({ id, type: 'event', ...(id === IDS.cancelled ? { permanent: true } : {}) })),
            'pre-upgrade non-public, cancelled and beyond-window cards are explicitly withdrawn; aging history is not');
            for (const gone of [
                'Followers Secret', 'Cancelled Secret', 'Past Event', 'Past Live', 'Far Future Event', 'Invalid Id Event',
                IDS.past, IDS.pastLive, IDS.badId, IDS.blankTitle,
            ]) {
                assert.ok(!r.text.includes(gone), `${gone} stays out of the feed`);
            }
        });

        await check('items expose only public event attribution (actor subject) and no reminder, ICS, feed-token or internal fields', async () => {
            const r = await t.get('/api/v1/feed/public');
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json();
            assert.deepStrictEqual(Object.keys(body).sort(), ['generated_at', 'items', 'restored', 'site', 'site_name', 'withdrawn']);
            assert.deepStrictEqual(body.withdrawn, [IDS.cancelled, IDS.far, IDS.followers].sort()
                .map((id) => ({ id, type: 'event', ...(id === IDS.cancelled ? { permanent: true } : {}) })));
            assert.deepStrictEqual(body.restored, []);
            for (const it of body.items) {
                assert.deepStrictEqual(Object.keys(it).sort(), ['actor', 'at', 'id', 'kind', 'starts_at', 'text', 'title', 'type', 'url']);
                assert.deepStrictEqual(it.actor, { subject: ownerSubject });
                assert.strictEqual(it.counts, undefined);
                assert.strictEqual(it.visibility, undefined);
                assert.strictEqual(it.status, undefined);
                assert.strictEqual(it.owner_subject, undefined);
            }
            for (const hidden of [feedToken, 'owner_subject', 'today_reminders', 'today_feeds']) {
                assert.ok(!r.text.includes(hidden), `${hidden} is not exposed`);
            }
        });

        await check('limit is respected and clamped to 1..100', async () => {
            const two = await t.get('/api/v1/feed/public?limit=2');
            assert.strictEqual(two.status, 200, two.text);
            assert.deepStrictEqual(two.json().items.map((it) => it.id), [IDS.pubLiveFuture, IDS.pubHostile]);
            for (const [query, count] of [['limit=0', 1], ['limit=-5', 1], ['limit=1000', 4], ['limit=nope', 4]]) {
                const r = await t.get(`/api/v1/feed/public?${query}`);
                assert.strictEqual(r.status, 200, `${query}: ${r.text}`);
                const items = r.json().items;
                assert.strictEqual(items.length, count, `${query} returns ${count}`);
                assert.ok(items.length >= 1 && items.length <= 100, `${query} stays within 1..100`);
            }
        });

        await check('CORS *, 60 s cache, ETag and If-None-Match 304', async () => {
            const r = await t.get('/api/v1/feed/public');
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(r.headers.get('cache-control'), 'public, max-age=60');
            const etag = r.headers.get('etag');
            assert.ok(etag, 'ETag header');
            const notModified = await t.get('/api/v1/feed/public', { headers: { 'If-None-Match': etag } });
            assert.strictEqual(notModified.status, 304);
            assert.strictEqual(notModified.text, '');
            const weak = await t.get('/api/v1/feed/public', { headers: { 'If-None-Match': `W/${etag}` } });
            assert.strictEqual(weak.status, 304);
            const stale = await t.get('/api/v1/feed/public', { headers: { 'If-None-Match': '"stale"' } });
            assert.strictEqual(stale.status, 200);
        });

        await check('malformed rows are skipped and updated_at can supply at', async () => {
            const db = t.ctx.s.db;
            const many = db.many;
            const goodStarts = iso(NOW + 6 * H);
            const fallbackAt = iso(NOW - 30 * 60_000);
            db.many = async () => ([
                { id: 'bad id with spaces', title: 'Bad id', description: null, starts_at: goodStarts, created_at: iso(NOW), updated_at: iso(NOW) },
                { id: 'tev_FEEDBADSTART00001', title: 'Bad start', description: null, starts_at: 'not-a-date', created_at: iso(NOW), updated_at: iso(NOW) },
                { id: 'tev_FEEDNOAT000000001', title: 'No at', description: null, starts_at: goodStarts, created_at: 'nope', updated_at: 'also nope' },
                { id: 'tev_FEEDBLANK000000002', title: ' <b> </b> ', description: null, starts_at: goodStarts, created_at: iso(NOW), updated_at: iso(NOW) },
                { id: 'tev_FEEDPRIVATE000001', title: 'Private', description: null, starts_at: goodStarts, created_at: iso(NOW), updated_at: iso(NOW), visibility: 'followers' },
                { id: 'tev_FEEDCANCELLED0001', title: 'Cancelled', description: null, starts_at: goodStarts, created_at: iso(NOW), updated_at: iso(NOW), status: 'cancelled' },
                { id: 'tev_FEEDFALLBACKAT01', title: 'Fallback time', description: null, starts_at: goodStarts, created_at: 'not-a-time', updated_at: fallbackAt },
                null, 'not a row',
            ]);
            try {
                const r = await t.get('/api/v1/feed/public');
                assert.strictEqual(r.status, 200, r.text);
                const items = r.json().items;
                assert.deepStrictEqual(items.map((it) => it.id), ['tev_FEEDFALLBACKAT01']);
                assert.strictEqual(items[0].at, fallbackAt);
            } finally {
                db.many = many;
            }
        });

        await check('database failure answers 503 feed.unavailable rather than crashing', async () => {
            const db = t.ctx.s.db;
            const many = db.many;
            db.many = async () => { throw new Error('database down'); };
            try {
                const r = await t.get('/api/v1/feed/public');
                assert.strictEqual(r.status, 503, r.text);
                assert.strictEqual(r.headers.get('cache-control'), 'no-store');
                const body = r.json();
                assert.strictEqual(body.code, 'feed.unavailable');
                assert.ok(body.error);
                assert.ok(!r.text.includes('database down'), 'the internal error message is not served');
            } finally {
                db.many = many;
            }
            const restored = await t.get('/api/v1/feed/public');
            assert.strictEqual(restored.status, 200, restored.text);
            assert.strictEqual(restored.json().items.length, 4);
        });
    } finally {
        await t.close();
    }
    done();
})();
