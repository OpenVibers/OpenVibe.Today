'use strict';
/**
 * Publication proof needs an actual public 200 body (Today#379 review, point 1). HEAD hands out the same ETag with
 * no body, so a later GET carrying that validator and answered 304 proves nothing: neither the site feed
 * (/api/v1/feed/public) nor the legacy list (/api/v1/events) may record proof for it. Covered for both feeds:
 * HEAD, strong, weak, listed and wildcard validators answered 304, a changed ETag answered 200, a bounded page
 * (only the rows in the body) and an empty page.
 */
const assert = require('node:assert/strict');
const http = require('node:http');
const { boot, check, done } = require('./helpers/boot');

const H = 60 * 60_000;
const iso = (ms) => new Date(ms).toISOString();

(async () => {
    const now = Date.parse('2026-12-20T12:00:00Z');
    const t = await boot({ now: () => now });
    try {
        const db = t.ctx.s.db;
        const owner = t.network.addUser('proof-owner').subject;
        const seed = (id, startsAt, createdAt, visibility = 'public') => db.exec(
            `INSERT INTO today_events (id, owner_subject, kind, title, tz, visibility, status, starts_at, created_at, updated_at)
             VALUES ($1, $2, 'event', 'Body proof fixture', 'UTC', $3, 'scheduled', $4, $5, $5)`,
            [id, owner, visibility, iso(startsAt), iso(createdAt)]);
        const reset = async () => {
            await db.exec('DELETE FROM today_feed_publications');
            await db.exec('DELETE FROM today_events');
        };
        const proven = async () => (await db.many(
            'SELECT source_id FROM today_feed_publications WHERE publicly_served ORDER BY source_id')).map((r) => r.source_id);
        // A plain HTTP client: fetch adds Cache-Control: no-cache to a manual validator, which a real conditional
        // poller does not send.
        const raw = (path, { method = 'GET', headers = {} } = {}) => new Promise((resolve, reject) => {
            const req = http.request(t.base + path, { method, headers }, (res) => {
                const parts = [];
                res.on('data', (c) => parts.push(c));
                res.on('end', () => resolve({ status: res.statusCode, etag: res.headers.etag, text: Buffer.concat(parts).toString() }));
                res.on('error', reject);
            });
            req.on('error', reject);
            req.end();
        });
        const feeds = {
            site: (limit) => `/api/v1/feed/public?limit=${limit}`,
            legacy: (limit) => `/api/v1/events?from=${encodeURIComponent(iso(now))}&to=${encodeURIComponent(iso(now + 60 * 24 * H))}&limit=${limit}`,
        };
        const idsOf = (name, text) => (name === 'site' ? JSON.parse(text).items : JSON.parse(text).events).map((e) => e.id);

        for (const name of ['site', 'legacy']) {
            const url = feeds[name];

            await check(`${name}: a validator fetched by HEAD answered 304 (strong, weak, listed, wildcard) records nothing`, async () => {
                await reset();
                await seed('tev_BODYPROOF000000001', now + 5 * H, now - H);
                await seed('tev_BODYPROOF000000002', now + 6 * H, now - 2 * H);
                const head = await raw(url(50), { method: 'HEAD' });
                assert.strictEqual(head.status, 200);
                assert.strictEqual(head.text, '');
                assert.ok(head.etag, 'HEAD hands out the validator');
                assert.deepStrictEqual(await proven(), []);
                const opaque = head.etag.replace(/^W\//, '');
                for (const validator of [head.etag, opaque, `W/${opaque}`, `"other", ${head.etag}`, '*']) {
                    const r = await raw(url(50), { headers: { 'If-None-Match': validator } });
                    assert.strictEqual(r.status, 304, `${validator} → ${r.status}`);
                    assert.strictEqual(r.text, '');
                    assert.deepStrictEqual(await proven(), [], `${validator}: a bodyless 304 is not publication`);
                }
            });

            await check(`${name}: a changed ETag answers 200 and proves exactly the bounded body`, async () => {
                await reset();
                await seed('tev_BODYPROOF000000003', now + 5 * H, now - H);
                await seed('tev_BODYPROOF000000004', now + 6 * H, now - 2 * H);
                const r = await raw(url(1), { headers: { 'If-None-Match': '"changed-since"' } });
                assert.strictEqual(r.status, 200, r.text);
                const shown = idsOf(name, r.text);
                assert.strictEqual(shown.length, 1);
                assert.deepStrictEqual(await proven(), shown, 'only the row inside the bounded body');
                // The same body revalidated is a 304 and adds nothing.
                assert.strictEqual((await raw(url(1), { headers: { 'If-None-Match': r.etag } })).status, 304);
                assert.deepStrictEqual(await proven(), shown);
                // A real body for the wider page proves the rest.
                const wide = await raw(url(50));
                assert.strictEqual(wide.status, 200);
                assert.deepStrictEqual(await proven(), ['tev_BODYPROOF000000003', 'tev_BODYPROOF000000004']);
            });

            await check(`${name}: an empty body proves nothing, and a followers-only row is never proven`, async () => {
                await reset();
                await seed('tev_BODYPROOF000000005', now + 5 * H, now - H, 'followers');
                const r = await raw(url(50));
                assert.strictEqual(r.status, 200);
                assert.deepStrictEqual(idsOf(name, r.text), []);
                assert.deepStrictEqual(await proven(), []);
            });
        }

        await check('legacy: a request that refuses a cached answer gets the body, and that body is proven', async () => {
            await reset();
            await seed('tev_BODYPROOF000000006', now + 5 * H, now - H);
            const head = await raw(feeds.legacy(50), { method: 'HEAD' });
            const r = await raw(feeds.legacy(50), { headers: { 'If-None-Match': head.etag, 'Cache-Control': 'no-cache' } });
            assert.strictEqual(r.status, 200);
            assert.strictEqual(r.etag, head.etag, 'HEAD and GET describe the same representation');
            assert.deepStrictEqual(await proven(), ['tev_BODYPROOF000000006']);
        });
    } finally { await t.close(); }
    done();
})();
