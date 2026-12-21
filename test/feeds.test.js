'use strict';
// RSS/Atom/JSON feeds for upcoming public events (seo.feedXml), ETag and 304, head links, llms Feeds line.
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');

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
    const t = await boot();
    const alice = t.network.addUser('alice');
    const at = new Date(Date.now() + 2 * 60 * 60_000).toISOString();
    const end = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    const make = async (body) => {
        const r = await t.get('/api/v1/events', { as: alice, json: { kind: 'stream', starts_at: at, ends_at: end, tz: 'UTC', ...body } });
        assert.strictEqual(r.status, 201, r.text);
        return r.json();
    };
    const pub = await make({ title: 'Public Stream Night', description: 'A public event' });
    const followers = await make({ title: 'Followers Only Secret', visibility: 'followers' });
    const cancelled = await make({ title: 'Cancelled Event Gone' });
    await t.get(`/api/v1/events/${cancelled.id}`, { as: alice, method: 'DELETE' });
    try {
        await check('feed.xml/feed.atom: public events only, public cache and ETag/304', async () => {
            const rss = await t.get('/feed.xml');
            assert.strictEqual(rss.status, 200, rss.text);
            assert.match(rss.headers.get('content-type'), /^application\/rss\+xml/);
            assert.strictEqual(rss.headers.get('cache-control'), 'public, max-age=300');
            assert.ok(rss.headers.get('etag'), 'ETag');
            assert.ok(rss.text.startsWith('<?xml version="1.0" encoding="UTF-8"?>'));
            assert.ok(rss.text.includes('<rss version="2.0"'));
            assert.ok(rss.text.includes('Public Stream Night'));
            assert.ok(rss.text.includes(`https://openvibe.today/e/${pub.id}`));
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
            assert.strictEqual(feed.items.length, 1, 'only the public event is listed');
            assert.strictEqual(feed.items[0].id, `urn:openvibe.today:event:${pub.id}`);
            assert.strictEqual(feed.items[0].url, `https://openvibe.today/e/${pub.id}`);
            assert.strictEqual(feed.items[0].title, 'Public Stream Night');
            assert.ok(feed.items[0].content_text.includes('stream'));
            assert.ok(feed.items[0].content_text.includes('A public event'));
            assert.ok(feed.items[0].content_text.includes(`Starts ${at} (UTC).`));
            assert.ok(feed.items[0].date_published && feed.items[0].date_modified);
            for (const gone of ['Followers Only Secret', 'Cancelled Event Gone', followers.id, cancelled.id]) assert.ok(!json.text.includes(gone), `${gone} stays out of the JSON Feed`);
            assert.strictEqual((await t.get('/feed.json', { headers: { 'If-None-Match': json.headers.get('etag') } })).status, 304);
            assert.strictEqual((await t.get('/feed.json', { headers: { 'If-None-Match': '"stale"' } })).status, 200);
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
            const r = await t.get('/feed.atom');
            assert.strictEqual(r.status, 200, r.text);
            assertAtomRfc4287(r.text, 'OpenVibe.Today', 'https://openvibe.today/');
            const again = await t.get('/feed.atom');
            assert.strictEqual(r.text, again.text, 'Atom is stable between calls');
        });
    } finally { await t.close(); }
    done();
})();
