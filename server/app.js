'use strict';

/**
 * OpenVibe.Today — Express app factory; server/index.js listens, tests build their own instance with a temp
 * database and a mock Network.
 *
 *   /, /@:username, /e/:id, /me, /brief, /schedule, /developers   the pages (http/pages.js)
 *   /ics/*                                                        RFC 5545 calendars (http/pages.js, ics.js)
 *   /api/v1/*                                                     the API (http/api.js)
 *   /auth/*                                                       Network SSO with PKCE (auth/sso.js)
 *   /api/health, /api/ready, /release.json, /metrics              (loopback only)
 *
 * The jobs (outbox publisher, import refresh, reminders, daily brief) are made here but started by server/index.js
 * (and never under TODAY_DRILL); tests drive them explicitly.
 */
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const contracts = require('openvibe-contracts');
const cache = require('openvibe-shared/cache-policy');

const configLib = require('./config');
const { openStore } = require('./db');
const { createKeyStore } = require('./auth/keys');
const { createSso } = require('./auth/sso');
const { createPrincipal } = require('./http/principal');
const { createApi } = require('./http/api');
const { createPageRoutes } = require('./http/pages');
const { createServiceReadiness } = require('./observability');
const { assetVersion, send } = require('./render/layout');
const { raw } = require('./render/html');

const accountDataLib = require('./identity/account-data');
const { createEventsStore } = require('./events/store');
const { createEventsConsumer } = require('./events/consumer');
const { createPublisher } = require('./events/publisher');
const { createFeeds } = require('./feeds');
const { createTodayFeed, FEED_PATH } = require('./feed-source');
const { createFollows } = require('./identity/follows');
const { createAgenda } = require('./agenda');
const { createAgents } = require('./agents');
const { createBrief } = require('./brief');
const { createImports } = require('./imports');
const { createNotifier } = require('./notifications');
const { createReminders } = require('./reminders');
const { createNetworkSender } = require('openvibe-sdk/account-data');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const VERSION = require('../package.json').version;
const { createHttpTelemetry } = require('openvibe-sdk/service');
const { createPgTelemetrySink } = require('openvibe-sdk/telemetry');

/**
 * opts: config, store, now (clock), fetchImpl (Network), log, valkey, accountSend (a stand-in for Network's internal
 * routes; tests only), telemetrySink.
 */
async function createApp(opts = {}) {
    const config = opts.config || configLib.load();
    const log = opts.log || console;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const s = opts.store || await openStore(config, { now: opts.now, log });

    const keys = createKeyStore({ config, fetchImpl, log });
    const sso = createSso({ config, keys, fetchImpl, now: s.now, log });
    const principal = createPrincipal({ config, keys });

    const events = createEventsStore({ s, log });
    const feeds = createFeeds({ s });
    const follows = createFollows({ config, fetchImpl, now: s.now, log });
    const agenda = createAgenda({ s, follows });
    const agents = createAgents({ config, follows, fetchImpl, now: s.now, log });
    const brief = createBrief({ config, s, agenda, follows, fetchImpl, log });
    const notifier = createNotifier({ config, s, fetchImpl, log });
    const mine = require('./my-reminders').createMyReminders({ s });
    const calendarImports = require('./calendar-imports').createCalendarImports({ s, log, fetchImpl: opts.calendarFetch });
    const reminders = createReminders({ config, s, events, mine, notifier, follows, log });
    const publisher = createPublisher({ config, s, fetchImpl, log });
    const imports = createImports({ config, s, fetchImpl, log, now: s.now });

    // Account export and deletion (ADR-033). The sender posts to Network's internal export/deletion routes with
    // this service's own client-credentials token; a test injects a stand-in through opts.accountSend.
    const accountData = accountDataLib.create({ db: s.db, log });
    const accountSend = opts.accountSend || (config.oauth.clientSecret
        ? createNetworkSender({ networkInternalUrl: config.networkInternalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, fetch: fetchImpl })
        : async () => { throw new Error('OV_OAUTH_CLIENT_SECRET is not set: Today cannot answer account events'); });
    const consumer = createEventsConsumer({ config, s, accountData, accountSend, now: s.now, log });

    const ctx = {
        config, s, keys, sso, principal, events, feeds, follows, agenda, agents, brief, notifier, reminders, mine, publisher,
        imports, calendarImports, accountData, accountSend, consumer, log,
    };

    const app = express();
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('today');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy);
    const release = require('openvibe-shared/release').createRelease({ service: 'today', root: path.join(__dirname, '..') });
    require('./render/layout').setRelease(release.release);
    const metrics = require('openvibe-shared/metrics').instrument(app, { service: 'today', release: release.release });
    app.locals.metrics = metrics.registry;
    ctx.telemetry = createHttpTelemetry({ service: 'today', sink: opts.telemetrySink || createPgTelemetrySink({ db: s.db, log }), skipPrefixes: ['/shared'], intervalMs: 60_000 });
    app.use(ctx.telemetry.middleware());
    app.locals.ctx = ctx;

    const valkey = opts.valkey !== undefined ? opts.valkey : (config.valkey.url ? require('openvibe-sdk/valkey').createValkey({ url: config.valkey.url, prefix: config.valkey.prefix, log }) : null);
    ctx.valkey = valkey;

    app.use(contracts.http.middleware());
    app.use(helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                scriptSrc: ["'self'", "'unsafe-inline'", 'https://openvibe.network', 'https://static.cloudflareinsights.com'],
                styleSrc: ["'self'", "'unsafe-inline'", 'https://openvibe.network', 'https://fonts.googleapis.com', 'https://cdnjs.cloudflare.com'],
                fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com', 'https://cdnjs.cloudflare.com'],
                imgSrc: ["'self'", 'data:', 'https://openvibe.network', 'https://openvibe.media'],
                // The feed's preview videos (ov-home.js watchPreview, the menu's Feed): without media-src, default-src 'self' refused them (2026-11-20).
                mediaSrc: ["'self'", 'blob:', 'https:'],
                connectSrc: ["'self'", 'https://openvibe.network', 'https://openvibe.media', 'https://openvibe.quest', 'https://openvibe.chat', 'https://cloudflareinsights.com', 'https://openvibe.events'],
                frameSrc: ["'self'", 'https://openvibe.network', 'https://openvibe.chat'],
                frameAncestors: ["'none'"],
                objectSrc: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'", 'https://openvibe.network'],
            },
        },
        frameguard: { action: 'deny' },
        crossOriginEmbedderPolicy: false,
        crossOriginResourcePolicy: { policy: 'same-site' },
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    }));
    app.use(cookieParser());

    // ── Machine endpoints ───────────────────────────────────
    app.get('/api/health', (_req, res) => res.json({ status: 'ok', service: 'openvibe-today', name: 'OpenVibe.Today', version: VERSION }));
    release.mount(app, { registry: metrics.registry });
    const readiness = createServiceReadiness({ s, config, release: release.release, valkey, sso });
    app.get('/api/ready', readiness.handler);

    // ── Who is asking (verified offline; refreshed when expired) ──
    app.use(sso.middleware());

    // ── Sign-in (OAuth2 + PKCE client of OpenVibe.Network) ──
    app.use('/auth/', rateLimit({ windowMs: 15 * 60_000, limit: 60, skip: (req) => req.path === '/me' || req.path === '/navbar-token', standardHeaders: true, legacyHeaders: false }));
    app.use('/auth', sso.routes());
    { const legal = require('openvibe-shared/legal'); app.get(legal.PATHS, legal.handler({ id: 'today', service: 'today', host: 'openvibe.today', name: 'OpenVibe.Today', profile: 'ugc' })); }

    // ── OpenVibe.Events → this service (loopback only) ──────
    // live.stream.started|ended and the account topics; the consumer reads the raw body itself, so it is mounted
    // before any body parser. nginx answers 404 for /internal/.
    app.use('/internal/events', consumer.router);

    // ── The offline reading worker (plan 215): only while TODAY_OFFLINE is on; scope "/" needs it at the root ──
    if (config.offline) {
        app.get('/today-offline-sw.js', (_req, res) => res.set('Cache-Control', 'no-cache').type('application/javascript')
            .sendFile(path.join(PUBLIC_DIR, 'js', 'today-offline-sw.js')));
    }

    // ── Static assets (content-hashed ?v= → immutable) ──────
    app.use('/shared', require('openvibe-shared/serve').handler());
    app.use(express.static(PUBLIC_DIR, {
        index: false, redirect: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: !!v && v === assetVersion(rel) }));
        },
    }));

    // The menu's network card (frame.menu-cards@1): the next public events within seven days. Only what the public
    // schedule already shows (events.listPublic) is read, so private and followers-only events never reach it; the
    // loader reads the window and the card keeps the upcoming events, in start order.
    {
        const { createMenuCard, upcomingRows } = require('./menu-card');
        const menuCard = createMenuCard({
            load: (at) => upcomingRows(events, at),
        });
        app.get('/.well-known/openvibe-menu.json', menuCard.handler);
    }

    // The public feed source (plan 10c feed coverage v2): Today's newest upcoming public events for
    // OpenVibe.Network's shared site-feeds poller, through openvibe-shared/feed-source. Public, CORS *, cached
    // 60 s, ETag/304; mounted before the API rate limiter and createApi so it needs no session.
    app.get(FEED_PATH, createTodayFeed({ s, log }).handler);

    // ── API ─────────────────────────────────────────────────
    app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: Number(process.env.TODAY_API_RATE_LIMIT_PER_MIN) || 240, standardHeaders: true, legacyHeaders: false, handler: (req, res) => contracts.http.sendProblem(res, 429, 'rate_limited', { detail: 'too many requests from this address; retry shortly', ctx: req.ov }) }));
    app.use('/api/v1', createApi(ctx));
    app.use('/api', (req, res) => contracts.http.sendProblem(res, 404, 'route.not_found', { detail: 'No such API route', ctx: req.ov }));

    // ── Pages ───────────────────────────────────────────────
    app.use(rateLimit({ windowMs: 60_000, limit: Number(process.env.TODAY_RATE_LIMIT_PER_MIN) || 300, standardHeaders: true, legacyHeaders: false }));
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json and mcp.json, and each public page's
    // Markdown twin. Gated to the manifest, MCP card and twin requests so an ordinary HTML page (including a
    // signed-in person's /me or /brief) keeps its own page route and cache policy.
    {
        const agentRouter = express.Router();
        require('openvibe-shared/agent-layer').mount(agentRouter, {
            descriptor: require('./agent-descriptor'),
            render: require('./agent-pages').createAgentPages(ctx).renderPublicPage,
        });
        app.use((req, res, next) => {
            if (['/.well-known/agent.json', '/.well-known/mcp.json', '/.well-known/mcp'].includes(req.path)) return agentRouter(req, res, next);
            if (String(req.path || '').endsWith('.md') || (req.query && req.query.format === 'markdown')
                || (req.headers.accept && req.accepts(['html', 'text/markdown']) === 'text/markdown')) {
                // The agent layer appends Accept to an existing Vary; keep the page routes' Cookie dimension too.
                if (!res.getHeader('Vary')) res.setHeader('Vary', 'Cookie');
                return agentRouter(req, res, next);
            }
            return next();
        });
    }
    app.use(createPageRoutes(ctx));
    app.use((req, res) => send(res, 404, {
        viewer: req.viewer, config, path: req.originalUrl, title: 'Not found',
        body: raw(require('./views').notFound()),
    }));

    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, _next) => {
        log.error('[OpenVibe.Today]', err && err.message ? err.message.slice(0, 300) : err);
        if (res.headersSent) return;
        res.set('Cache-Control', cache.htmlHeaders({ private: true }));
        if (err && err.type === 'entity.parse.failed') return contracts.http.sendProblem(res, 400, 'request.malformed_json', { ctx: req.ov });
        if (err && err.type === 'entity.too.large') return req.path.startsWith('/api/') ? contracts.http.sendProblem(res, 413, 'request.too_large', { ctx: req.ov }) : res.status(413).type('text/plain').send('That request was too large.');
        if (req.path.startsWith('/api/')) return contracts.http.sendProblem(res, 500, 'internal.error', { detail: 'Internal error', ctx: req.ov });
        res.status(500).type('text/plain').send('Something went wrong on our side. Try again in a moment.');
    });

    return { app, ctx };
}

module.exports = { createApp };
