'use strict';

/**
 * Crawl artifacts for openvibe.today: robots.txt, sitemap.xml, llms.txt and llms-full.txt. The public pages are for
 * search engines and AI crawlers; sign-in, the API, a person's agenda, brief and schedule form are not.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const { asyncRouter } = require('./router');

const SITE_NAME = 'OpenVibe.Today';
// The one home summary: JSON-LD, the llms summary, the served home route and
// the layout fallback (identical literal there, pinned by test) all serve this.
const DESCRIPTION = "OpenVibe.Today keeps the network's shared calendar: streams and events in one schedule, reminders before they start, a private ICS feed and a daily brief.";
const DISALLOW = ['/auth/', '/api/', '/me', '/brief', '/schedule', '/internal'];

function dayOf(ts) {
    const m = String(ts == null ? '' : ts).match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : null;
}
function siteUpdated() {
    try { return dayOf(JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'STATUS.json'), 'utf8')).updated); } catch { return null; }
}

function homeJsonLd(config) {
    const site = String(config.baseUrl).replace(/\/+$/, '');
    return [
        seo.jsonLd.website({ name: SITE_NAME, url: site, description: DESCRIPTION }),
        seo.jsonLd.softwareApp({ name: SITE_NAME, url: site, description: DESCRIPTION, category: 'ProductivityApplication', keywords: 'openvibe schedule, stream calendar, ics, reminders, events' }),
        seo.jsonLd.webPage({ name: SITE_NAME, url: `${site}/`, description: DESCRIPTION, siteUrl: site }),
    ];
}

/**
 * The public page catalogue: /sitemap.xml lists the entries marked for the sitemap and
 * /llms-full.txt describes every entry, so the two artifacts cannot drift apart. Dynamic pages are
 * described by their route pattern: no person's schedule, token or brief is ever listed.
 */
function publicPages() {
    return [
        { path: '/', sitemap: true, changefreq: 'daily', priority: 1.0, title: 'OpenVibe.Today home', text: 'The public schedule: every stream and event on OpenVibe, soonest first, with its time, channel and where to watch; reminders are sent through OpenVibe.Network.' },
        { path: '/developers', sitemap: true, changefreq: 'weekly', priority: 0.6, title: 'OpenVibe.Today API', text: 'The JSON API for public events, the ICS feeds per channel and per person, and the Events topics Today publishes and consumes.' },
        { path: '/@:username', changefreq: 'daily', priority: 0.5, title: 'One channel\'s public page', text: 'A channel\'s public schedule and its events, plus its public ICS feed at /ics/@<username>.ics. A person\'s own agenda and brief are never public.' },
        { path: '/e/:id', changefreq: 'daily', priority: 0.5, title: 'One event', text: 'One public stream or event: its time, channel, description and JSON-LD, with an .ics download at /e/<id>.ics and a link to watch it on OpenVibe.Live.' },
        { path: '/e/:id.ics', changefreq: 'daily', priority: 0.3, title: 'One event as a calendar file', text: 'The same public event as iCalendar for a calendar app.' },
        { path: '/ics/:file', changefreq: 'daily', priority: 0.3, title: 'A calendar feed', text: 'A public channel\'s ICS feed at /ics/@<username>.ics. A person\'s private feed is at /ics/<token>.ics and is theirs alone; tokens are never listed.' },
    ];
}

/** The legal pages every OpenVibe site serves, named from the shared kit rather than retyped here. */
function legalPages() {
    const labels = { '/terms': 'Terms of use', '/privacy': 'Privacy policy', '/dmca': 'DMCA and takedown policy' };
    return require('openvibe-shared/legal').PATHS.map((path) => ({ path, title: labels[path] || path.slice(1), text: `The ${(labels[path] || path.slice(1)).toLowerCase()} for OpenVibe.Today, served by the site itself.` }));
}

function createDiscoveryRoutes(ctx) {
    const { config } = ctx;
    const r = asyncRouter();
    const site = String(config.baseUrl).replace(/\/+$/, '');
    const abs = (p) => `${site}${p}`;
    const TEXT = cache.htmlHeaders({ maxAge: 3600 });
    const pages = publicPages();
    const commandLine = () => `## Command line

Public events, counts and Markdown with curl and jq:

\`\`\`sh
curl -fsS "${abs('/api/v1/events?limit=5')}" | jq '.events | map({title, starts_at, status})'
curl -fsS "${abs('/api/v1/events?limit=5')}" | jq '.count'
curl -fsS -H "Accept: text/markdown" "${abs('/')}" | head -20
\`\`\``;

    r.get('/robots.txt', (_req, res) => {
        res.type('text/plain').set('Cache-Control', TEXT).send(
            '# openvibe.today: the public pages are for search and AI crawlers; sign-in, the API, a person\'s agenda and brief are not.\n'
            + `# Agent manifest: ${abs('/.well-known/agent.json')}\n`
            + seo.robotsTxt({ sitemaps: [abs('/sitemap.xml')], disallow: DISALLOW }));
    });

    r.get('/llms.txt', (_req, res) => {
        const llms = seo.llmsTxt({
            name: SITE_NAME,
            // Each of this site's own pages is linked at its Markdown twin (AGT-5; openvibe-shared 4.108.0 leaves
            // files, /api/, /ics/ and /.well-known/ paths and other sites' links as they are).
            markdown: true,
            base: site,
            summary: DESCRIPTION,
            details: 'GET /api/v1/events lists public events (soonest first). GET /api/v1/events/:id is one event with JSON-LD on its page. A signed-in person schedules a stream or an event, changes it, cancels it and sets a reminder. GET /ics/@<username>.ics is a channel\'s public calendar; a person\'s private feed is at GET /ics/<token>.ics. Events are published as today.event.scheduled|updated|cancelled and live.stream.started|ended is consumed to move an event live and then done.',
            sections: [
                { title: 'Start here', links: [
                    { title: 'OpenVibe.Today', url: abs('/'), note: 'the public schedule' },
                    { title: 'The API', url: abs('/developers') },
                    { title: 'Public events (JSON)', url: abs('/api/v1/events') },
                ] },
                { title: 'API and agents', links: [
                    { title: 'OpenAPI 3.1 document', url: abs('/openapi.json'), note: 'the public Today API' },
                    { title: 'Agent descriptor', url: abs('/.well-known/agent.json'), note: 'API, OpenAPI, docs and policy' },
                    { title: 'MCP servers', url: abs('/.well-known/mcp.json'), note: 'the OpenVibe network MCP server' },
                    { title: 'The OpenVibe network for agents', url: 'https://openvibe.network/agents', note: 'every site and tool, MCP tools and CLI recipes' },
                ] },
            ],
            // llmstxt.org's "## Optional": what an agent may skip when it needs a shorter context.
            optional: [
                { title: 'Sitemap', url: abs('/sitemap.xml') },
                { title: 'Feeds', url: abs('/feed.xml'), note: `RSS, Atom (${abs('/feed.atom')}) and JSON Feed (${abs('/feed.json')}) for upcoming public events` },
                { title: 'Full text for language models', url: abs('/llms-full.txt') },
                { title: 'Release metadata (JSON)', url: abs('/release.json') },
                { title: 'OpenVibe.Network', url: 'https://openvibe.network', note: 'accounts, follows and notifications' },
                { title: 'OpenVibe.Live', url: 'https://openvibe.live', note: 'where a stream happens' },
                { title: 'OpenVibe.Events', url: 'https://openvibe.events', note: 'the durable event backbone' },
                { title: 'OpenVibe.Services', url: 'https://openvibe.services', note: 'apps, keys and capability grants' },
            ],
        });
        const body = llms.includes('\n## Optional\n')
            ? llms.replace('\n## Optional\n', `\n${commandLine()}\n\n## Optional\n`)
            : `${llms}\n${commandLine()}`;
        res.type('text/plain').set('Cache-Control', TEXT).send(body);
    });

    r.get('/llms-full.txt', (_req, res) => {
        const entries = [...pages, ...legalPages()].map((p) => ({ url: p.path, title: p.title, text: p.text }));
        res.type('text/plain').set('Cache-Control', TEXT).send(seo.llmsFull({
            site: SITE_NAME,
            summary: 'Every public page of OpenVibe.Today: the schedule, its events and channels, and the API.',
            base: site,
            maxBytes: 256 * 1024,
            sections: [
                // Recipes first so the 256 KiB truncation drops pages, never the command line.
                { title: 'Command line', pages: [{ title: 'curl and jq recipes', url: abs('/llms.txt'), text: commandLine().replace(/^## Command line\n\n/, '') }] },
                { title: 'Pages', pages: entries },
            ],
        }));
    });

    r.get('/sitemap.xml', (_req, res) => {
        const lastmod = siteUpdated();
        const urls = pages.filter((p) => p.sitemap).map((e) => ({ loc: abs(e.path), ...(lastmod ? { lastmod } : {}), changefreq: e.changefreq, priority: e.priority }));
        res.type('application/xml').set('Cache-Control', TEXT).send(seo.sitemapXml(urls));
    });

    // Upcoming public events as RSS and Atom through openvibe-shared/seo.feedXml. Followers-only,
    // private and cancelled events never appear (the same public query the home and API use).
    async function feedItems() {
        const now = ctx.s.now();
        const rows = await ctx.events.listPublic({
            from: new Date(now - 2 * 60 * 60_000).toISOString(),
            to: new Date(now + 60 * 86400_000).toISOString(),
            limit: 50,
            endingAfter: new Date(now).toISOString(),
        });
        return rows.map((e) => {
            const url = abs(`/e/${encodeURIComponent(e.id)}`);
            const when = e.starts_at ? `Starts ${e.starts_at}${e.tz ? ` (${e.tz})` : ''}.` : '';
            const head = [e.kind, String(e.description || '').replace(/\s+/g, ' ').trim()].filter(Boolean).join(' · ');
            const tail = when ? (head ? ` · ${when}` : when) : '';
            const room = Math.max(0, 500 - tail.length);
            const excerpt = head.length > room ? `${head.slice(0, Math.max(0, room - 1)).trim()}…` : head;
            const desc = `${excerpt}${tail}`;
            return {
                title: String(e.title || 'Event').slice(0, 160),
                link: url,
                guid: `urn:openvibe.today:event:${e.id}`,
                description: desc,
                ...(e.created_at || e.starts_at ? { published: e.created_at || e.starts_at } : {}),
                ...(e.updated_at || e.starts_at ? { updated: e.updated_at || e.starts_at } : {}),
            };
        });
    }
    const feedUpdatedOf = (items) => items.reduce((max, it) => { const d = it.updated || it.published; const t = d ? Date.parse(d) : NaN; return Number.isFinite(t) && (!max || t > Date.parse(max)) ? new Date(t).toISOString() : max; }, null) || '1970-01-01T00:00:00.000Z';
    const sendFeed = async (req, res, format) => {
        const items = await feedItems();
        const xml = seo.feedXml({
            title: 'OpenVibe.Today: upcoming public events',
            link: abs('/'),
            description: 'Public streams and events on the OpenVibe network calendar, with reminders before they start.',
            language: 'en',
            selfUrl: abs(format === 'rss' ? '/feed.xml' : format === 'atom' ? '/feed.atom' : '/feed.json'),
            publisher: { name: SITE_NAME, url: abs('/') },
            updated: feedUpdatedOf(items),
            items,
        }, { format });
        const etag = `"${crypto.createHash('sha256').update(xml).digest('hex').slice(0, 32)}"`;
        res.type(format === 'rss' ? 'application/rss+xml' : format === 'atom' ? 'application/atom+xml' : 'application/feed+json').set('Cache-Control', 'public, max-age=300').set('ETag', etag);
        const inm = req.headers && req.headers['if-none-match'];
        if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === `W/${etag}`)) return res.status(304).end();
        return res.send(xml);
    };
    r.get('/feed.xml', async (req, res) => { await sendFeed(req, res, 'rss'); });
    r.get('/feed.atom', async (req, res) => { await sendFeed(req, res, 'atom'); });
    r.get('/feed.json', async (req, res) => { await sendFeed(req, res, 'json'); });

    return r;
}

module.exports = { createDiscoveryRoutes, homeJsonLd, publicPages, DESCRIPTION, SITE_NAME };
