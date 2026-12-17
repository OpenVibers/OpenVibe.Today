'use strict';
/**
 * The public crawl artifacts: /robots.txt, /sitemap.xml, /llms.txt, /llms-full.txt and the home page's JSON-LD.
 * Each is served with the right status and content type, lists public pages only, and takes lastmod from STATUS.json.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/boot');

const STATUS_UPDATED = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'STATUS.json'), 'utf8')).updated;
const PRIVATE = ['/auth/', '/api/', '/me', '/brief', '/schedule', '/internal'];

(async () => {
    const t = await boot();
    try {
        await check('robots.txt: text/plain, private paths disallowed, public pages crawlable, sitemap named', async () => {
            const r = await t.get('/robots.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            for (const d of ['/auth/', '/api/', '/me', '/brief', '/schedule', '/internal']) assert.ok(r.text.includes(`Disallow: ${d}`), `missing Disallow: ${d}`);
            for (const d of ['/developers']) assert.ok(!r.text.includes(`Disallow: ${d}`), `${d} must stay crawlable`);
            assert.ok(r.text.includes('Sitemap: https://openvibe.today/sitemap.xml'), 'sitemap not named');
            assert.ok(/^User-agent: \*$/m.test(r.text));
        });

        await check('sitemap.xml: application/xml, real entries, lastmod from STATUS.json, nothing private', async () => {
            const r = await t.get('/sitemap.xml');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^application\/xml/);
            assert.match(r.headers.get('cache-control') || '', /public, max-age=\d+/);
            for (const p of ['/', '/developers']) assert.ok(r.text.includes(`<loc>https://openvibe.today${p}</loc>`), `no ${p} entry`);
            for (const p of ['/@', '/e/']) assert.ok(!r.text.includes(`<loc>https://openvibe.today${p}`), `${p} is a route pattern, not a sitemap URL`);
            const lastmods = [...r.text.matchAll(/<lastmod>([^<]+)<\/lastmod>/g)].map((m) => m[1]);
            assert.ok(lastmods.length > 0);
            assert.ok(lastmods.every((d) => d === STATUS_UPDATED), `lastmod must come from STATUS.json (${STATUS_UPDATED}), got ${[...new Set(lastmods)].join(', ')}`);
            for (const p of PRIVATE) assert.ok(!r.text.includes(`https://openvibe.today${p}`), `private path in sitemap: ${p}`);
        });

        await check('llms.txt: text/plain, real links, nothing private', async () => {
            const r = await t.get('/llms.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.ok(r.text.startsWith('# OpenVibe.Today'));
            assert.ok(r.text.includes('(https://openvibe.today/developers.md)'), 'the API page at its twin');
            assert.ok(r.text.includes('https://openvibe.today/sitemap.xml'));
            assert.ok(r.text.includes('(https://openvibe.today/llms-full.txt)'));
            for (const p of ['/auth/', '/me', '/brief']) assert.ok(!r.text.includes(`https://openvibe.today${p}`), `private path in llms.txt: ${p}`);
            // AGT-5: the home at /index.md, each page at its twin, Optional last.
            assert.ok(r.text.includes('[OpenVibe.Today](https://openvibe.today/index.md)'), 'the home is /index.md');
            assert.ok(r.text.includes('(https://openvibe.today/api/v1/events)'), 'an API URL keeps its URL');
            assert.ok(/\n## Optional\n/.test(r.text), 'no Optional section');
            assert.ok(/\n## Optional\n\n[\s\S]*\[Sitemap\]\(https:\/\/openvibe\.today\/sitemap\.xml\)/.test(r.text));
            assert.strictEqual(r.text.lastIndexOf('\n## '), r.text.indexOf('\n## Optional'), 'Optional is the last section');
            const own = [...r.text.matchAll(/\]\((https:\/\/openvibe\.today[^)\s]*)\)( \(HTML\))?/g)];
            assert.ok(own.length > 4, String(own.length));
            for (const [, url, html] of own) {
                const p = new URL(url).pathname;
                assert.ok(p.endsWith('.md') || /\.[a-z0-9]+$/.test(p) || p.startsWith('/api/') || html, `${url} is a twin, a file or marked (HTML)`);
            }
        });

        await check('llms-full.txt: every page the sitemap lists', async () => {
            const r = await t.get('/llms-full.txt');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /^text\/plain/);
            assert.ok(r.text.startsWith('# OpenVibe.Today'));
            const sitemap = await t.get('/sitemap.xml');
            const locs = [...sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
            for (const loc of locs) assert.ok(r.text.includes(loc), `llms-full.txt is missing ${loc}`);
            assert.ok(r.text.length >= 500, `real content, not a stub (${r.text.length} characters)`);
            for (const p of ['/@:username', '/e/:id', '/ics/:file', '/terms', '/privacy', '/dmca']) assert.ok(r.text.includes(`https://openvibe.today${p}`), `llms-full.txt names ${p}`);
            // The public API URLs are named in the Command line recipes; no private path appears outside them.
            const withoutRecipes = r.text.replace(/## Command line[\s\S]*?(?=\n## )/, '');
            for (const p of PRIVATE) assert.ok(!withoutRecipes.includes(`https://openvibe.today${p}`));
        });

        await check('home page: WebSite, WebApplication and WebPage JSON-LD', async () => {
            const r = await t.get('/');
            // One JSON-LD script per page: every node lives in the page's @graph.
            const scripts = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map((m) => JSON.parse(m[1]));
            assert.strictEqual(scripts.length, 1, 'the page carries exactly one JSON-LD script');
            const blocks = scripts.flatMap((x) => (Array.isArray(x['@graph']) ? x['@graph'] : [x]));
            const types = blocks.map((b) => b['@type']);
            assert.ok(types.includes('WebSite'), types.join(','));
            assert.ok(types.includes('WebApplication'), types.join(','));
            assert.ok(types.includes('WebPage'), types.join(','));
            assert.strictEqual(blocks.find((b) => b['@type'] === 'WebSite').url, 'https://openvibe.today');
            assert.strictEqual(blocks.find((b) => b['@type'] === 'WebPage').url, 'https://openvibe.today/');
        });
    } finally {
        await t.close();
    }
    done();
})();
