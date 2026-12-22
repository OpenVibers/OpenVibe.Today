'use strict';
// RSS/Atom/JSON feeds for upcoming public events (seo.feedXml), ETag and 304, head links, llms Feeds line.
// Public events only; a long description never hides the start time/zone; events after their known end
// leave the feed (filtered before LIMIT), ongoing/future events stay, and empty/capped feeds keep stable validators.
// The Live lifecycle (signed live.stream.started/ended): a stream Live ended leaves at once, before LIMIT, even when it
// finished early or has no end time; a stream still live stays past its scheduled end until Live reports it ended.
const assert = require('assert');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, check, done } = require('./helpers/boot');

const SECRET = `fixture_${'feedlive'.repeat(6)}`;

const assertAtomRfc4287 = (xml, name, url) => {
    assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom"/, 'Atom root');
    assert.ok(xml.includes(`<author><name>${name}</name><uri>${url}</uri></author>`), 'feed-level author');
    assert.match(xml, /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/updated>/, 'feed updated');
    const entries = xml.match(/<entry>[\s\S]*?<\/entry>/g) || [];
    assert.ok(entries.length > 0, 'Atom entries');
    for (const e of entries) {
        assert.match(e, /<id>[^<]+<\/id>/, 'entry id');
        assert.match(e, /<title>[^<]+<\/title>/, 'entry title');
        assert.match(e, /<link href="https?:\/\/[^"]+"\/>/, 'entry link');
        assert.match(e, /<updated>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z<\/updated>/, 'entry updated');
    }
};

(async () => {
    let clock = Date.parse('2026-12-21T10:00:00.000Z');
    const t = await boot({ now: () => clock, env: { TODAY_EVENTS_SECRET: SECRET } });
    const alice = t.network.addUser('alice');
    const bob = t.network.addUser('bob');
    const carol = t.network.addUser('carol');
    const at = new Date(clock + 2 * 60 * 60_000).toISOString();
    const end = new Date(clock + 3 * 60 * 60_000).toISOString();
    const make = async (body, as = alice) => {
        const r = await t.get('/api/v1/events', { as, json: { kind: 'stream', starts_at: at, ends_at: end, tz: 'UTC', ...body } });
        assert.strictEqual(r.status, 201, r.text);
        return r.json();
    };
    // A signed Live delivery, as OpenVibe.Events posts it: phase 1 started, phase 2 ended; `key` keeps event ids unique.
    const liveSays = async (owner, stream, phase, key, startedAt) => {
        const event = {
            actor: { type: 'user', id: owner.subject },
            subject: { type: 'stream', id: String(stream), revision: phase },
            event_id: `evt_01M61F7R3WXM5T5ET9CRGNHF${key}`,
            event_type: phase === 1 ? 'live.stream.started' : 'live.stream.ended',
            source: 'live',
            payload: {
                stream_id: stream, channel: { username: owner.username || 'someone', subject: { type: 'user', id: owner.subject } }, title: 'Live', started_at: startedAt,
                ...(phase === 2 ? { ended_at: new Date(clock).toISOString(), duration_seconds: 60 } : {}),
            },
        };
        const body = JSON.stringify({ event, seq: 1 });
        const r = await t.get('/internal/events', { method: 'POST', body, headers: { 'content-type': 'application/json', ...signDeliveryHeaders(body, SECRET, { now: clock }) } });
        assert.strictEqual(r.status, 200, r.text);
        return r.json().outcome;
    };
    const clearEvents = async () => { await t.ctx.s.db.exec('DELETE FROM today_events'); };
    const pub = await make({ title: 'Public Stream Night', description: 'A public event' });
    const longEvent = await make({
        title: 'Long Description Event', description: `${'y'.repeat(900)} tail`,
        starts_at: new Date(clock + 4 * 60 * 60_000).toISOString(), ends_at: new Date(clock + 5 * 60 * 60_000).toISOString(), tz: 'America/New_York',
    });
    const followers = await make({ title: 'Followers Only Secret', visibility: 'followers' });
    const cancelled = await make({ title: 'Cancelled Event Gone' });
    await t.get(`/api/v1/events/${cancelled.id}`, { as: alice, method: 'DELETE' });
    try {
        await check('feed.xml/feed.atom/feed.json: public events only, long description keeps start/timezone, public cache and ETag/304', async () => {
            const rss = await t.get('/feed.xml');
            assert.strictEqual(rss.status, 200, rss.text);
            assert.match(rss.headers.get('content-type'), /^application\/rss\+xml/);
            assert.strictEqual(rss.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(rss.headers.get('etag'), 'ETag');
            assert.ok(rss.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
            assert.ok(rss.text.includes('<rss version="2.0"'));
            assert.ok(rss.text.includes('Public Stream Night'));
            assert.ok(rss.text.includes(`https://openvibe.today/e/${pub.id}`));
            assert.ok(rss.text.includes(`Starts ${longEvent.starts_at} (America/New_York).`), 'long description keeps the start time and zone in RSS');
            for (const gone of ['Followers Only Secret', 'Cancelled Event Gone', followers.id, cancelled.id]) {
                assert.ok(!rss.text.includes(gone), `${gone} stays out of RSS`);
            }
            const rss304 = await t.get('/feed.xml', { headers: { 'If-None-Match': rss.headers.get('etag') } });
            assert.strictEqual(rss304.status, 304);

            const atom = await t.get('/feed.atom');
            assert.strictEqual(atom.status, 200, atom.text);
            assert.match(atom.headers.get('content-type'), /^application\/atom\+xml/);
            assert.ok(atom.text.includes('<feed xmlns="http://www.w3.org/2005/Atom"'));
            assert.ok(atom.text.includes('href="https://openvibe.today/feed.atom"'));
            assert.ok(atom.text.includes('Public Stream Night'));
            assert.ok(atom.text.includes(`Starts ${longEvent.starts_at} (America/New_York).`), 'long description keeps the start time and zone in Atom');
            assert.ok(!atom.text.includes('Followers Only Secret') && !atom.text.includes('Cancelled Event Gone'));
            const atom304 = await t.get('/feed.atom', { headers: { 'If-None-Match': atom.headers.get('etag') } });
            assert.strictEqual(atom304.status, 304);
            assert.strictEqual((await t.get('/feed.atom', { headers: { 'If-None-Match': '"stale"' } })).status, 200);

            const json = await t.get('/feed.json');
            const jsonAgain = await t.get('/feed.json');
            assert.strictEqual(json.status, 200, json.text);
            assert.match(json.headers.get('content-type'), /^application\/feed\+json/);
            assert.strictEqual(json.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(json.headers.get('etag'), 'JSON Feed ETag');
            assert.strictEqual(json.text, jsonAgain.text, 'JSON Feed is byte-identical between calls');
            const feed = JSON.parse(json.text);
            assert.strictEqual(feed.version, 'https://jsonfeed.org/version/1.1');
            assert.strictEqual(feed.title, 'OpenVibe.Today: upcoming public events');
            assert.strictEqual(feed.home_page_url, 'https://openvibe.today/');
            assert.strictEqual(feed.feed_url, 'https://openvibe.today/feed.json');
            assert.strictEqual(feed.description, 'Public streams and events on the OpenVibe network calendar, with reminders before they start.');
            assert.deepStrictEqual(feed.authors, [{ name: 'OpenVibe.Today', url: 'https://openvibe.today/' }]);
            assert.strictEqual(feed.items.length, 2, 'only the two public events are listed');
            const itemPub = feed.items.find((it) => it.id === `urn:openvibe.today:event:${pub.id}`);
            const itemLong = feed.items.find((it) => it.id === `urn:openvibe.today:event:${longEvent.id}`);
            assert.ok(itemPub && itemLong);
            assert.strictEqual(itemPub.url, `https://openvibe.today/e/${pub.id}`);
            assert.strictEqual(itemPub.title, 'Public Stream Night');
            assert.ok(itemPub.content_text.includes('stream'));
            assert.ok(itemPub.content_text.includes('A public event'));
            assert.ok(itemPub.content_text.includes(`Starts ${at} (UTC).`));
            assert.ok(itemPub.date_published && itemPub.date_modified);
            assert.ok(itemLong.content_text.endsWith(`Starts ${longEvent.starts_at} (America/New_York).`), 'JSON Feed keeps start and timezone after a long description');
            assert.ok(itemLong.content_text.length <= 500, 'the excerpt remains bounded');
            assert.ok(itemLong.content_text.includes('…'), 'the long prose is clipped, not the start time');
            for (const gone of ['Followers Only Secret', 'Cancelled Event Gone', followers.id, cancelled.id]) assert.ok(!json.text.includes(gone), `${gone} stays out of the JSON Feed`);
            assert.strictEqual((await t.get('/feed.json', { headers: { 'If-None-Match': json.headers.get('etag') } })).status, 304);
            assert.strictEqual((await t.get('/feed.json', { headers: { 'If-None-Match': '"stale"' } })).status, 200);
        });

        await check('events leave after their known end, ongoing/future stay, and conditional refresh returns 200 then 304', async () => {
            await clearEvents();
            const base = clock;
            const ongoing = await make({
                title: 'Ongoing Event', starts_at: new Date(base + 60_000).toISOString(), ends_at: new Date(base + 60 * 60_000).toISOString(),
            });
            const future = await make({
                title: 'Future Event', starts_at: new Date(base + 2 * 60 * 60_000).toISOString(), ends_at: new Date(base + 3 * 60 * 60_000).toISOString(),
            });
            const finishing = await make({
                title: 'Finishing Event', starts_at: new Date(base + 60_000).toISOString(), ends_at: new Date(base + 120_000).toISOString(),
            });
            const idsOf = async (headers = {}) => {
                const r = await t.get('/feed.json', { headers });
                return { status: r.status, etag: r.headers.get('etag'), ids: (JSON.parse(r.text || '{}').items || []).map((it) => it.id) };
            };

            clock = base + 60_000; // before end: the finishing event is still in the feed
            const before = await idsOf();
            assert.strictEqual(before.ids.length, 3);
            assert.ok(before.ids.includes(`urn:openvibe.today:event:${finishing.id}`));
            assert.strictEqual((await idsOf({ 'If-None-Match': before.etag })).status, 304);

            clock = base + 120_000; // at its known end: finished, excluded; ongoing (ends later) and future stay
            const atEnd = await idsOf({ 'If-None-Match': before.etag });
            assert.strictEqual(atEnd.status, 200, 'the old validator no longer matches after the event ends');
            assert.deepStrictEqual(atEnd.ids.sort(), [`urn:openvibe.today:event:${ongoing.id}`, `urn:openvibe.today:event:${future.id}`].sort());
            assert.notStrictEqual(atEnd.etag, before.etag);
            assert.strictEqual((await idsOf({ 'If-None-Match': atEnd.etag })).status, 304, 'the new validator answers 304');

            clock = base + 180_000; // after the known end: still excluded, ETag stable, conditional 304
            const after = await idsOf({ 'If-None-Match': atEnd.etag });
            assert.strictEqual(after.status, 304);
            assert.strictEqual(after.etag, atEnd.etag);
            const afterPlain = await idsOf();
            assert.deepStrictEqual(afterPlain.ids.sort(), atEnd.ids.sort());
        });

        await check('completed events do not fill the 50-item cap, and an all-completed feed is empty with stable validators', async () => {
            await clearEvents();
            clock = Date.parse('2026-12-21T10:00:00.000Z');
            const base = clock;
            for (let i = 0; i < 50; i++) {
                await make({
                    title: `Completed Event ${i}`, starts_at: new Date(base + 60_000 + i * 1000).toISOString(),
                    ends_at: new Date(base + 120_000 + i * 1000).toISOString(),
                });
            }
            const future = await make({
                title: 'Future After Fifty', starts_at: new Date(base + 2 * 60 * 60_000).toISOString(), ends_at: new Date(base + 3 * 60 * 60_000).toISOString(),
            });
            clock = base + 180_000; // all 50 completed, their starts are still inside the query window
            const visible = await t.get('/feed.json');
            assert.strictEqual(visible.status, 200, visible.text);
            const shown = JSON.parse(visible.text).items;
            assert.strictEqual(shown.length, 1, 'only the future event remains');
            assert.deepStrictEqual(shown.map((it) => it.id), [`urn:openvibe.today:event:${future.id}`]);
            assert.ok(!visible.text.includes('Completed Event'));

            clock = base + 4 * 60 * 60_000; // after the future event ends too: empty feed with a stable ETag
            const empty = await t.get('/feed.json');
            assert.strictEqual(empty.status, 200, empty.text);
            assert.deepStrictEqual(JSON.parse(empty.text).items, []);
            assert.strictEqual(empty.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(empty.headers.get('etag'));
            const emptyAgain = await t.get('/feed.json', { headers: { 'If-None-Match': empty.headers.get('etag') } });
            assert.strictEqual(emptyAgain.status, 304, 'an unchanged empty feed revalidates with 304');
            assert.strictEqual(emptyAgain.text, '');
        });

        await check('a stream Live ended leaves at once, early or without an end time, and ended rows do not fill the 50-item cap', async () => {
            await clearEvents();
            clock = Date.parse('2026-12-21T12:00:00.000Z');
            const base = clock;
            const startedAt = new Date(base + 60_000).toISOString();
            // Scheduled to run three hours; Live ends it after ten minutes.
            const early = await make({ title: 'Early Finish Stream', starts_at: startedAt, ends_at: new Date(base + 3 * 60 * 60_000).toISOString() });
            // No end time at all.
            const open = await make({ title: 'Open Ended Stream', starts_at: startedAt, ends_at: undefined }, bob);
            const next = await make({ title: 'Next Event', starts_at: new Date(base + 4 * 60 * 60_000).toISOString(), ends_at: new Date(base + 5 * 60 * 60_000).toISOString() });
            const urn = (e) => `urn:openvibe.today:event:${e.id}`;
            const feedIds = async (headers = {}) => {
                const r = await t.get('/feed.json', { headers });
                return { status: r.status, etag: r.headers.get('etag'), text: r.text, ids: (JSON.parse(r.text || '{}').items || []).map((it) => it.id) };
            };

            clock = base + 60_000;
            assert.strictEqual(await liveSays(alice, 101, 1, 'A1', startedAt), 'live');
            assert.strictEqual(await liveSays(bob, 102, 1, 'A2', startedAt), 'live');
            const during = await feedIds();
            assert.deepStrictEqual(during.ids.sort(), [urn(early), urn(open), urn(next)].sort(), 'both live streams are listed');

            clock = base + 10 * 60_000; // Live reports both ended, long before the scheduled end
            assert.strictEqual(await liveSays(alice, 101, 2, 'A3', startedAt), 'done');
            assert.strictEqual(await liveSays(bob, 102, 2, 'A4', startedAt), 'done');
            assert.strictEqual((await t.get(`/api/v1/events/${early.id}`)).json().ends_at, new Date(base + 3 * 60 * 60_000).toISOString(), 'the scheduled end is kept');
            const refreshed = await feedIds({ 'If-None-Match': during.etag });
            assert.strictEqual(refreshed.status, 200, 'the old validator no longer matches once Live ended the streams');
            assert.deepStrictEqual(refreshed.ids, [urn(next)], 'an early finish and an open-ended finish both leave the feed');
            for (const path of ['/feed.xml', '/feed.atom']) {
                const r = await t.get(path);
                assert.ok(!r.text.includes('Early Finish Stream') && !r.text.includes('Open Ended Stream'), `${path}: ended streams are gone`);
                assert.ok(r.text.includes('Next Event'), `${path}: the next event is listed`);
            }

            // Fill the rest of the cap with ended streams that start before the next event: it must still be listed.
            for (let i = 0; i < 48; i++) {
                await make({ title: `Ended Stream ${i}`, starts_at: new Date(base + 11 * 60_000 + i * 1000).toISOString(), ends_at: new Date(base + 3 * 60 * 60_000).toISOString() });
            }
            await t.ctx.s.db.exec("UPDATE today_events SET status = 'done' WHERE title LIKE 'Ended Stream %'");
            clock = base + 20 * 60_000;
            const capped = await feedIds();
            assert.strictEqual(capped.status, 200, capped.text);
            assert.strictEqual(await t.ctx.s.db.value("SELECT COUNT(*)::int AS n FROM today_events WHERE status = 'done'"), 50);
            assert.deepStrictEqual(capped.ids, [urn(next)], 'fifty ended streams do not hide the next event');
            assert.ok(!capped.text.includes('Ended Stream'));
        });

        await check('a stream still live stays in RSS, Atom and JSON past its scheduled end, and leaves when Live ends it', async () => {
            await clearEvents();
            clock = Date.parse('2026-12-21T18:00:00.000Z');
            const base = clock;
            const startedAt = new Date(base + 60_000).toISOString();
            const overrun = await make({ title: 'Overrunning Stream', starts_at: startedAt, ends_at: new Date(base + 30 * 60_000).toISOString() }, carol);
            clock = base + 60_000;
            assert.strictEqual(await liveSays(carol, 201, 1, 'B1', startedAt), 'live');
            const listedIn = async (path) => (await t.get(path)).text.includes(`/e/${overrun.id}`);

            let lastEtag = null;
            for (const at of [base + 30 * 60_000, base + 90 * 60_000, base + 4 * 60 * 60_000]) {
                clock = at; // at the scheduled end, after it, and after the start has left the two-hour window
                for (const path of ['/feed.xml', '/feed.atom', '/feed.json']) {
                    assert.ok(await listedIn(path), `${path}: still listed at +${(at - base) / 60_000} min while live`);
                }
                lastEtag = (await t.get('/feed.json')).headers.get('etag');
            }

            assert.strictEqual(await liveSays(carol, 201, 2, 'B2', startedAt), 'done');
            for (const path of ['/feed.xml', '/feed.atom', '/feed.json']) {
                assert.ok(!(await listedIn(path)), `${path}: gone once Live reports the stream ended`);
            }
            const after = await t.get('/feed.json', { headers: { 'If-None-Match': lastEtag } });
            assert.strictEqual(after.status, 200, 'a refresh with the old validator gets the new feed');
            assert.deepStrictEqual(JSON.parse(after.text).items, []);
        });

        await check('head links on the public pages and llms.txt Feeds line', async () => {
            for (const path of ['/', '/developers']) {
                const page = await t.get(path);
                assert.strictEqual(page.status, 200, path);
                assert.ok(page.text.includes('type="application/rss+xml"') && page.text.includes('href="/feed.xml"'), `${path}: RSS link`);
                assert.ok(page.text.includes('type="application/atom+xml"') && page.text.includes('href="/feed.atom"'), `${path}: Atom link`);
                assert.ok(page.text.includes('type="application/feed+json"') && page.text.includes('href="/feed.json"'), `${path}: JSON Feed link`);
            }
            const llms = await t.get('/llms.txt');
            assert.ok(llms.text.includes('https://openvibe.today/feed.xml'));
            assert.ok(llms.text.includes('https://openvibe.today/feed.atom'));
            assert.ok(llms.text.includes('https://openvibe.today/feed.json'));
            assert.ok(/Feeds/.test(llms.text));
        });
        await check('Atom output is valid RFC 4287 with a feed-level author and entry updates', async () => {
            await clearEvents();
            clock = Date.parse('2026-12-21T10:00:00.000Z');
            await make({ title: 'Atom Event', starts_at: new Date(clock + 60 * 60_000).toISOString(), ends_at: new Date(clock + 2 * 60 * 60_000).toISOString() });
            const r = await t.get('/feed.atom');
            assert.strictEqual(r.status, 200, r.text);
            assertAtomRfc4287(r.text, 'OpenVibe.Today', 'https://openvibe.today/');
            const again = await t.get('/feed.atom');
            assert.strictEqual(r.text, again.text, 'Atom is stable between calls');
        });
    } finally { await t.close(); }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
