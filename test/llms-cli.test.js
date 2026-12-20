'use strict';
// Task BC: Today MCP discovery, command-line recipes executed on fixtures, and llms agent links.
const assert = require('assert');
const { execFileSync } = require('child_process');
const { boot, check, done } = require('./helpers/boot');

const jq = (selector, body) => JSON.parse(execFileSync('jq', ['-c', selector], { input: body, encoding: 'utf8' }).trim());

(async () => {
    const t = await boot();
    try {
        const alice = t.network.addUser('alice');
        const startsAt = new Date(Date.now() + 60 * 60_000).toISOString();
        const created = await t.get('/api/v1/events', { as: alice, json: { kind: 'event', title: 'CLI event fixture', starts_at: startsAt, tz: 'UTC' } });
        assert.strictEqual(created.status, 201, created.text);
        const createdPrivate = await t.get('/api/v1/events', { as: alice, json: { kind: 'event', title: 'Followers CLI fixture', starts_at: startsAt, tz: 'UTC', visibility: 'followers' } });
        assert.strictEqual(createdPrivate.status, 201, createdPrivate.text);

        await check('MCP card and agent descriptor advertise the network MCP server', async () => {
            const agent = await t.get('/.well-known/agent.json');
            assert.strictEqual(agent.status, 200);
            const manifest = agent.json();
            assert.strictEqual(manifest.id, 'today');
            assert.deepStrictEqual(manifest.mcp, { transport: 'streamable-http', url: 'https://openvibe.services/mcp' });

            for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
                const mcp = await t.get(path);
                assert.strictEqual(mcp.status, 200, path);
                assert.match(mcp.headers.get('content-type') || '', /^application\/json/);
                assert.strictEqual(mcp.headers.get('cache-control'), 'public, max-age=3600');
                const card = mcp.json();
                assert.strictEqual(card.site, 'openvibe.today');
                assert.ok(card.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'), path);
                assert.strictEqual(card.agentCard, 'https://openvibe.today/.well-known/agent.json');
                assert.strictEqual(card.llms, 'https://openvibe.today/llms.txt');
                assert.strictEqual(card.network_map, 'https://openvibe.network/llms.txt');
            }
        });

        await check('documented CLI recipes run on public events fixtures and home Markdown', async () => {
            const eventsRes = await t.get('/api/v1/events?limit=5');
            assert.strictEqual(eventsRes.status, 200);
            const body = eventsRes.json();
            const eventsOut = jq('.events | map({title, starts_at, status})', eventsRes.text);
            assert.deepStrictEqual(eventsOut, body.events.map(({ title, starts_at, status }) => ({ title, starts_at, status })), 'events selector matches fixture');
            assert.ok(eventsOut.some((e) => e.title === 'CLI event fixture' && e.status === 'scheduled'));
            assert.ok(!eventsOut.some((e) => e.title === 'Followers CLI fixture'), 'followers-only event stays out');
            const countOut = jq('.count', eventsRes.text);
            assert.strictEqual(countOut, body.count, 'count selector matches fixture');
            assert.strictEqual(countOut, body.events.length);

            const md = await t.get('/', { headers: { accept: 'text/markdown' } });
            assert.strictEqual(md.status, 200);
            assert.match(md.headers.get('content-type') || '', /^text\/markdown/);
            assert.ok(md.text.includes('canonical: "https://openvibe.today/"'), 'home Markdown twin names its canonical');
            assert.ok(md.text.includes('# Streams, events and reminders · OpenVibe.Today'), 'home Markdown twin answers with the public page');
            assert.strictEqual((await t.get('/')).headers.get('content-type')?.split(';')[0], 'text/html', 'browser still gets HTML');
        });

        await check('Accept-negotiated HTML and Markdown vary on Accept and Cookie; an HTML-first cache round trip stays separate', async () => {
            // A shared cache that follows the response's Vary header: HTML first, then Markdown at the same URL.
            const cache = new Map();
            const throughCache = async (path, accept) => {
                const hit = cache.get(path);
                if (hit && hit.accept === accept && hit.cookie === '') return hit.res;
                const res = await t.get(path, { headers: { accept } });
                const vary = String(res.headers.get('vary') || '').split(',').map((s) => s.trim().toLowerCase());
                assert.ok(vary.includes('accept'), `${path} (${accept}): Vary names Accept (${res.headers.get('vary')})`);
                assert.ok(vary.includes('cookie'), `${path} (${accept}): Vary keeps Cookie (${res.headers.get('vary')})`);
                cache.set(path, { accept, cookie: '', res });
                return res;
            };
            for (const path of ['/', '/developers', `/e/${created.json().id}`]) {
                const html = await throughCache(path, 'text/html');
                assert.strictEqual(html.status, 200, `${path} HTML status`);
                assert.match(html.headers.get('content-type') || '', /^text\/html/, `${path} HTML type`);
                assert.strictEqual(html.headers.get('vary'), 'Cookie, Accept', `${path} HTML Vary`);
                const md = await throughCache(path, 'text/markdown');
                assert.strictEqual(md.status, 200, `${path} Markdown status`);
                assert.match(md.headers.get('content-type') || '', /^text\/markdown/, `${path} Markdown type`);
                assert.strictEqual(md.headers.get('vary'), 'Cookie, Accept', `${path} Markdown Vary`);
                assert.notStrictEqual(md.text, html.text, `${path}: cached HTML is not returned to a Markdown client`);
            }
            const homeMd = (await throughCache('/', 'text/markdown')).text;
            assert.ok(homeMd.includes('canonical: "https://openvibe.today/"'), 'round-trip Markdown is the home twin');
        });

        await check('llms.txt has one Command line block, agent links and Optional last; llms-full keeps recipes first', async () => {
            const r = await t.get('/llms.txt');
            assert.strictEqual(r.status, 200);
            const text = r.text;
            assert.strictEqual((text.match(/## Command line/g) || []).length, 1, 'one Command line section');
            assert.ok(text.includes('curl -fsS "https://openvibe.today/api/v1/events?limit=5" | jq \'.events | map({title, starts_at, status})\''), 'events recipe');
            assert.ok(text.includes('curl -fsS "https://openvibe.today/api/v1/events?limit=5" | jq \'.count\''), 'count recipe');
            assert.ok(text.includes('curl -fsS -H "Accept: text/markdown" "https://openvibe.today/" | head -20'), 'Markdown recipe');
            assert.ok(text.includes('https://openvibe.today/.well-known/agent.json'), 'agent descriptor linked');
            assert.ok(text.includes('https://openvibe.today/.well-known/mcp.json'), 'MCP card linked');
            assert.ok(text.includes('https://openvibe.today/openapi.json'), 'OpenAPI linked');
            assert.ok(text.includes('https://openvibe.network/agents'), 'network front door linked');
            assert.ok(text.includes('```\n\n## Optional\n'), 'Command line ends before Optional');
            assert.ok(text.includes('\n## Optional\n') && text.lastIndexOf('\n## ') === text.indexOf('\n## Optional\n'), 'Optional remains last');
            for (const p of ['https://openvibe.today/auth/', 'https://openvibe.today/me', 'https://openvibe.today/brief', 'https://openvibe.today/internal']) {
                assert.ok(!text.includes(p), `private path absent: ${p}`);
            }

            const full = await t.get('/llms-full.txt');
            assert.strictEqual(full.status, 200);
            assert.ok(Buffer.byteLength(full.text, 'utf8') <= 256 * 1024, 'within maxBytes');
            assert.strictEqual((full.text.match(/## Command line/g) || []).length, 1, 'one Command line section in full text');
            assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('## Pages'), 'recipes come before page content');
            assert.ok(full.text.includes('curl -fsS "https://openvibe.today/api/v1/events?limit=5" | jq \'.events | map({title, starts_at, status})\''), 'full text carries recipes');
            assert.ok(full.text.includes('https://openvibe.today/developers'), 'public API page remains in full text');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
