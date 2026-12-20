'use strict';
/**
 * M6-1: one shared home summary (≤160) serves the served home HTML/OG/X, the
 * JSON-LD and the llms.txt summary; the default title leads with the searched
 * words and fits 60 with the brand suffix (the old colon default ran 70).
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { boot, check, done } = require('./helpers/boot');
const equal = (a, b) => assert.strictEqual(a, b);
const { renderPage } = require('../server/render/layout');
const { DESCRIPTION, homeJsonLd } = require('../server/http/discovery');

const SHARED = "OpenVibe.Today keeps the network's shared calendar: streams and events in one schedule, reminders before they start, a private ICS feed and a daily brief.";
const config = { baseUrl: 'https://openvibe.today' };
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

(async () => {
    const t = await boot();
    try {
        await check('the served home serves the shared summary and the suffixed searched title', async () => {
            const res = await t.get('/');
            equal(res.status, 200);
            assert.strictEqual(titleOf(res.text), 'Streams, events and reminders · OpenVibe.Today');
            assert(titleOf(res.text).length <= 60, 'home title fits 60');
            assert.strictEqual(metaOf(res.text, 'og:title'), titleOf(res.text));
            assert.strictEqual(metaOf(res.text, 'twitter:title'), titleOf(res.text));
            equal(metaOf(res.text, 'description'), SHARED);
            equal(metaOf(res.text, 'og:description'), SHARED);
            equal(metaOf(res.text, 'twitter:description'), SHARED);
            assert(SHARED.length <= 160, `shared summary too long (${SHARED.length})`);
            assert(res.text.includes(SHARED), 'JSON-LD carries the shared summary');
            equal(DESCRIPTION, SHARED);
            assert(JSON.stringify(homeJsonLd(config)).includes(SHARED), 'homeJsonLd carries the shared summary');
        });

        await check('served llms.txt summary is the shared summary', async () => {
            const llms = await t.get('/llms.txt');
            equal(llms.status, 200);
            assert(llms.text.includes(`> ${SHARED}`), 'llms.txt summary is the shared summary');
        });

        await check('layout defaults match the served home head', async () => {
            const html = String(renderPage({ config, index: true, viewer: { kind: 'anonymous' }, path: '/', body: '<p>x</p>' }));
            assert.strictEqual(titleOf(html), 'Streams, events and reminders · OpenVibe.Today');
            equal(metaOf(html, 'description'), SHARED);
        });
    } finally {
        await t.close?.();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
