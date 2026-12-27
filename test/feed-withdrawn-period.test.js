'use strict';
/**
 * The public feed names each withdrawal for 30 days from the first body that names it, then leaves it out: the
 * receipt stays for reconciliation. Serving the event publicly again starts a later withdrawal's 30 days afresh,
 * and receipts from before withdrawn_at existed stay listed until a body names them.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

const H = 60 * 60_000;
const D = 24 * H;
const iso = (ms) => new Date(ms).toISOString();

(async () => {
    let clock = Date.parse('2026-12-20T12:00:00Z');
    const t = await boot({ now: () => clock });
    try {
        const db = t.ctx.s.db;
        const owner = t.network.addUser('alice').subject;
        async function seed(id, startsAt, createdAt) {
            await db.exec(
                `INSERT INTO today_events
                   (id, owner_subject, kind, channel, title, description, starts_at, ends_at, tz, status, visibility, url, seq, created_at, updated_at)
                 VALUES ($1, $2, 'event', NULL, $3, NULL, $4::timestamptz, NULL, 'UTC', 'scheduled', 'public', NULL, 0, $5::timestamptz, $5::timestamptz)`,
                [id, owner, `Event ${id}`, iso(startsAt), iso(createdAt)],
            );
        }
        const feed = async (headers = {}) => t.get('/api/v1/feed/public?limit=50', { headers });
        const withdrawnIds = async () => {
            const r = await feed();
            assert.strictEqual(r.status, 200, r.text);
            return r.json().withdrawn.map((w) => w.id);
        };
        const receipt = async (id) => db.maybe('SELECT * FROM today_feed_publications WHERE source_id = $1', [id]);

        await check('a withdrawal is named for 30 days from the first body that names it, then left out', async () => {
            const start = clock;
            await seed('tev_PERIODA0000000001', start + 2 * D, start - H);
            await seed('tev_PERIODB0000000001', start + 3 * D, start - 2 * H);
            assert.strictEqual((await feed()).status, 200);
            await db.exec("UPDATE today_events SET status = 'cancelled' WHERE id = $1", ['tev_PERIODA0000000001']);
            await db.exec('DELETE FROM today_events WHERE id = $1', ['tev_PERIODB0000000001']);
            assert.deepStrictEqual(await withdrawnIds(), ['tev_PERIODA0000000001', 'tev_PERIODB0000000001']);
            assert.strictEqual(new Date((await receipt('tev_PERIODA0000000001')).withdrawn_at).getTime(), start);

            clock = start + 29 * D;
            assert.deepStrictEqual(await withdrawnIds(), ['tev_PERIODA0000000001', 'tev_PERIODB0000000001'], 'still named on day 29');
            assert.strictEqual(new Date((await receipt('tev_PERIODA0000000001')).withdrawn_at).getTime(), start, 'later bodies keep the first time');

            clock = start + 31 * D;
            const r = await feed();
            assert.deepStrictEqual(r.json().withdrawn, [], 'left out after 30 days');
            const etag = r.headers.get('etag');
            assert.strictEqual((await feed({ 'If-None-Match': etag })).status, 304);
            const kept = await receipt('tev_PERIODB0000000001');
            assert.ok(kept && kept.publicly_served && kept.withdrawn, 'the receipt stays for reconciliation');
        });

        await check('an event served publicly again is named for a full 30 days when it is withdrawn later', async () => {
            const start = clock;
            await seed('tev_PERIODC0000000001', start + 50 * D, start - H);
            assert.ok((await feed()).json().items.some((i) => i.id === 'tev_PERIODC0000000001'));
            await db.exec("UPDATE today_events SET visibility = 'followers' WHERE id = $1", ['tev_PERIODC0000000001']);
            assert.deepStrictEqual(await withdrawnIds(), ['tev_PERIODC0000000001']);

            clock = start + 40 * D;
            assert.deepStrictEqual(await withdrawnIds(), []);
            await db.exec("UPDATE today_events SET visibility = 'public' WHERE id = $1", ['tev_PERIODC0000000001']);
            assert.ok((await feed()).json().items.some((i) => i.id === 'tev_PERIODC0000000001'), 'public again');
            assert.strictEqual((await receipt('tev_PERIODC0000000001')).withdrawn_at, null);

            clock = start + 41 * D;
            await db.exec("UPDATE today_events SET visibility = 'followers' WHERE id = $1", ['tev_PERIODC0000000001']);
            assert.deepStrictEqual(await withdrawnIds(), ['tev_PERIODC0000000001'], 'the second withdrawal is named');
            clock = start + 70 * D;
            assert.deepStrictEqual(await withdrawnIds(), ['tev_PERIODC0000000001'], 'for its own 30 days');
            clock = start + 72 * D;
            assert.deepStrictEqual(await withdrawnIds(), []);
        });

        await check('the older public events list also starts a later withdrawal afresh', async () => {
            const start = clock;
            await seed('tev_PERIODE0000000001', start + 5 * D, start - H);
            assert.strictEqual((await feed()).status, 200);
            await db.exec("UPDATE today_events SET visibility = 'followers' WHERE id = $1", ['tev_PERIODE0000000001']);
            assert.deepStrictEqual(await withdrawnIds(), ['tev_PERIODE0000000001']);
            clock = start + 31 * D;
            await db.exec("UPDATE today_events SET visibility = 'public', starts_at = $2::timestamptz WHERE id = $1",
                ['tev_PERIODE0000000001', iso(clock + D)]);
            const list = await t.get(`/api/v1/events?from=${encodeURIComponent(iso(clock))}&to=${encodeURIComponent(iso(clock + 10 * D))}`);
            assert.strictEqual(list.status, 200, list.text);
            assert.ok(JSON.stringify(list.json()).includes('tev_PERIODE0000000001'), list.text);
            assert.strictEqual((await receipt('tev_PERIODE0000000001')).withdrawn_at, null);
            await db.exec("UPDATE today_events SET visibility = 'followers' WHERE id = $1", ['tev_PERIODE0000000001']);
            assert.deepStrictEqual(await withdrawnIds(), ['tev_PERIODE0000000001']);
        });

        await check('a receipt withdrawn before the time was kept is named until a body names it, then for 30 days', async () => {
            const start = clock;
            await db.exec(`INSERT INTO today_feed_publications (source_id, withdrawn, publicly_served, withdrawn_at)
                VALUES ('tev_PERIODD0000000001', true, true, NULL)`);
            assert.ok((await withdrawnIds()).includes('tev_PERIODD0000000001'));
            assert.strictEqual(new Date((await receipt('tev_PERIODD0000000001')).withdrawn_at).getTime(), start);
            clock = start + 31 * D;
            assert.ok(!(await withdrawnIds()).includes('tev_PERIODD0000000001'));
        });
    } finally {
        await t.close();
    }
    done();
})();
