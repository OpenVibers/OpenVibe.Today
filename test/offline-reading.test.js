'use strict';
/**
 * Offline reading (plan 215): the switch is off by default; while it is on the worker keeps only public agenda pages
 * (home with the week's holidays, a channel, an event or holiday), answers with the saved copy only when the network
 * fails, says so with a way back, and drops what the site withdraws or turns off.
 * The worker runs in a vm with a small Cache Storage and the real test server behind fetch; today.js runs in a vm
 * with a stub browser.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');

const SW = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'today-offline-sw.js'), 'utf8');
const PAGE_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'today.js'), 'utf8');
const PAGES = 'today-offline-pages-v1';
const FILES = 'today-offline-files-v1';

function fakeCaches() {
    const stores = new Map();
    const key = (k) => (typeof k === 'string' ? k : k.url);
    const open = async (name) => {
        if (!stores.has(name)) {
            const m = new Map();
            stores.set(name, {
                m,
                async match(k) { const r = m.get(key(k)); return r ? r.clone() : undefined; },
                async put(k, res) { m.set(key(k), res.clone()); },
                async delete(k) { return m.delete(key(k)); },
                async keys() { return [...m.keys()].map((url) => ({ url })); },
            });
        }
        return stores.get(name);
    };
    return { stores, open, async delete(name) { return stores.delete(name); }, async keys() { return [...stores.keys()]; } };
}

/** A made-up answer that the worker sees as the site's own (a constructed Response is not "basic"). */
const basic = (body, init) => Object.defineProperty(new Response(body, init), 'type', { value: 'basic' });

/**
 * Load the worker against the server at base. net.online = false makes every fetch fail like a dropped connection;
 * net.answer(url) may answer instead of the server; net.hold(url) keeps a fetch waiting until net.release().
 */
function worker(base, caches = fakeCaches()) {
    const handlers = {};
    const waits = [];
    const held = [];
    const net = { online: true, cookie: '', answer: null, hold: null, held, release() { held.splice(0).forEach((go) => go()); } };
    const fetchImpl = async (input, init) => {
        if (!net.online) throw new TypeError('Failed to fetch');
        const url = typeof input === 'string' ? input : input.url;
        if (net.hold && net.hold(url)) await new Promise((go) => held.push(go));
        const made = net.answer && net.answer(url);
        if (made) return made;
        const headers = new Headers(init && init.headers);
        if (net.cookie) headers.set('cookie', net.cookie);
        const res = await fetch(new URL(url, base).href, { headers, redirect: 'manual' });
        return Object.defineProperty(res, 'type', { value: 'basic' });
    };
    const reg = { unregistered: 0, async unregister() { this.unregistered++; return true; } };
    const self = {
        location: new URL('/today-offline-sw.js', base),
        registration: reg,
        addEventListener: (type, fn) => { handlers[type] = fn; },
        skipWaiting() {}, clients: { claim: async () => {} },
    };
    vm.runInNewContext(SW, { self, caches, fetch: fetchImpl, Headers, Response, URL, console });
    async function request(p, o = {}) {
        let answered = null;
        const event = {
            request: { url: new URL(p, base).href, method: o.method || 'GET', mode: o.mode || 'navigate', headers: new Headers(o.headers || {}) },
            respondWith(pr) { answered = Promise.resolve(pr); },
            waitUntil(pr) { waits.push(Promise.resolve(pr).catch(() => {})); },
        };
        handlers.fetch(event);
        return answered;
    }
    function message(data) { handlers.message({ data, waitUntil(pr) { waits.push(Promise.resolve(pr).catch(() => {})); } }); }
    /** Wait for the work a request left running (saving a page and its files). */
    async function idle() { while (waits.length) await waits.shift(); }
    return { request, message, idle, caches, net, reg };
}

const pages = (w) => (w.caches.stores.get(PAGES) || { m: new Map() }).m;
const files = (w) => [...(w.caches.stores.get(FILES) || { m: new Map() }).m.keys()];

/** Run the real today.js in a stub browser: the meta switch, the registrations there are, and Cache Storage. */
async function pageScript({ on, regs = [] }) {
    const seen = { registered: [], posted: [], deleted: [] };
    const loads = [];
    const active = { scriptURL: 'https://openvibe.today/today-offline-sw.js', postMessage: (m) => seen.posted.push(m) };
    const meta = on ? { getAttribute: () => 'on' } : null;
    const document = {
        readyState: 'loading', cookie: '', getElementById: () => null, querySelectorAll: () => [], addEventListener() {},
        querySelector: (s) => (s === 'meta[name="today-offline"]' ? meta : null),
    };
    const caches = { delete: async (n) => { seen.deleted.push(n); return true; } };
    const navigator = {
        serviceWorker: {
            controller: null,
            register: async (url, opts) => { seen.registered.push([url, opts.scope]); return { active }; },
            ready: Promise.resolve({ active }),
            getRegistrations: async () => regs,
        },
    };
    const window = { isSecureContext: true, caches, addEventListener: (type, fn) => { if (type === 'load') loads.push(fn); }, confirm: () => true };
    vm.runInNewContext(PAGE_JS, { window, document, navigator, caches, location: { pathname: '/', search: '', protocol: 'https:' }, sessionStorage: { getItem: () => null, setItem() {} }, Intl, setTimeout, clearTimeout, setInterval, clearInterval, URL });
    loads.forEach((fn) => fn());
    await new Promise((ok) => setImmediate(ok));
    return seen;
}

(async () => {
    const off = await boot();
    try {
        await check('off by default: no worker route and no switch in the page; no other worker claims the root', async () => {
            assert.strictEqual(off.config.offline, false);
            assert.strictEqual((await off.get('/today-offline-sw.js')).status, 404);
            assert.strictEqual((await off.get('/openvibe-sw.js')).status, 404, 'a second worker at scope "/" would replace this one');
            assert.ok(!(await off.get('/')).text.includes('name="today-offline"'));
        });
    } finally { await off.close(); }

    const t = await boot({ env: { TODAY_OFFLINE: 'on' } });
    const offAgain = await boot();
    try {
        const alice = t.network.addUser('alice');
        const at = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
        const ev = (await t.get('/api/v1/events', { as: alice, json: { kind: 'stream', title: 'Morning radio', starts_at: at, tz: 'UTC' } })).json();
        const day = new Date(Date.now() + 24 * 60 * 60_000).toISOString().slice(0, 10);
        const holidayId = 'tev_01JZOFFLINEHOLIDAY00000001';
        await t.ctx.s.db.exec(`INSERT INTO today_events (id, owner_subject, kind, title, description, starts_at, tz, status, visibility, source, source_id, seq, created_at, updated_at)
            VALUES ($1, 'sys:holidays', 'holiday', 'Founders Day', 'A public holiday in France', $2::timestamptz, 'UTC', 'scheduled', 'public', 'holidays', $3, 0, now(), now())`,
        [holidayId, `${day}T00:00:00.000Z`, `holiday:FR:${day}:x`]);

        await check('on: the worker is served at the root, never cached by the browser, and the page says so', async () => {
            const r = await t.get('/today-offline-sw.js');
            assert.strictEqual(r.status, 200);
            assert.match(r.headers.get('content-type'), /javascript/);
            assert.strictEqual(r.headers.get('cache-control'), 'no-cache');
            assert.ok((await t.get('/')).text.includes('<meta name="today-offline" content="on">'));
        });

        const w = worker(t.base);
        await check('online: the home, a channel, an event and a holiday come from the network and are kept with their files', async () => {
            const res = await w.request('/?ref=menu');
            assert.strictEqual(res.status, 200);
            assert.ok(!(await res.text()).includes('You are offline'));
            for (const p of ['/@alice', `/e/${ev.id}`, `/e/${holidayId}`]) assert.strictEqual((await w.request(p)).status, 200);
            await w.idle();
            assert.deepStrictEqual([...pages(w).keys()].sort(), [`${t.base}/`, `${t.base}/@alice`, `${t.base}/e/${ev.id}`, `${t.base}/e/${holidayId}`].sort(), 'one copy per page, without the query');
            assert.ok(files(w).some((u) => /\/css\/today\.css\?v=[0-9a-f]+$/.test(u)), 'the page style is kept');
            assert.ok(files(w).some((u) => /\/shared\/kit\.css\?v=[0-9a-f]+$/.test(u)), 'the shared style is kept');
        });

        await check('a page drawn for a signed-in person is never kept, and the asking page is kept only when public', async () => {
            w.net.cookie = t.signIn(t.network.addUser('reader'));
            assert.strictEqual((await w.request('/@reader')).status, 200);
            w.message({ type: 'keep', url: '/@reader2' });
            await w.idle();
            assert.ok(!pages(w).has(`${t.base}/@reader`));
            assert.ok(!pages(w).has(`${t.base}/@reader2`));
            w.net.cookie = '';
            w.message({ type: 'keep', url: '/@carol' });
            w.message({ type: 'keep', url: '/developers' });
            await w.idle();
            assert.ok(pages(w).has(`${t.base}/@carol`), 'the first page, read before the worker ran');
            assert.ok(!pages(w).has(`${t.base}/developers`), 'not an agenda page');
        });

        await check('your agenda, your week, the brief, calendar files, sign-in, the API and writes are left to the browser', async () => {
            for (const p of ['/me', '/me/week', '/brief', '/schedule', `/e/${ev.id}.ics`, `/e/${ev.id}.md`, '/auth/login', '/developers']) {
                assert.strictEqual(await w.request(p), null, p);
            }
            assert.strictEqual(await w.request('/api/v1/events', { mode: 'cors' }), null);
            assert.strictEqual(await w.request('/', { method: 'POST' }), null);
        });

        await check('offline: the saved copy answers, says when it was saved, and links back to the live page', async () => {
            w.net.online = false;
            const res = await w.request(`/e/${holidayId}`);
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers.get('cache-control'), 'no-store');
            const html = await res.text();
            assert.match(html, new RegExp(`<main[^>]*>\\s*<p class="td-offline" role="status"><span>You are offline\\. This is the copy saved [^<]+\\. Times may have changed\\.</span> <a href="/e/${holidayId}">Try again</a></p>`));
            assert.ok(html.includes('Founders Day'), 'the holiday itself is still there');
            const home = await (await w.request('/?from=offline')).text();
            assert.ok(home.includes('Morning radio') && home.includes('Founders Day'), 'the home keeps what is coming up and the week\'s holidays');
            assert.ok(home.includes('<a href="/?from=offline">Try again</a>'));
            const css = files(w).find((u) => u.includes('/css/today.css?v='));
            assert.strictEqual((await w.request(css.slice(t.base.length), { mode: 'no-cors' })).status, 200, 'the style comes from the device');
        });

        await check('offline and not saved: a short page lists what can be read, and a boosted move falls back', async () => {
            const res = await w.request('/@nobody');
            assert.strictEqual(res.status, 503);
            const html = await res.text();
            assert.ok(html.includes('<title>You are offline · OpenVibe.Today</title>'));
            assert.ok(html.includes('This page is not saved on this device. You can read these:'));
            assert.ok(html.includes('<li><a href="/@alice">@alice\'s schedule</a></li>'), 'the title as words, without the site name');
            assert.ok(html.includes('<li><a href="/">Home</a></li>'));
            assert.ok(html.includes('<a class="td-offline-again" href="/@nobody">Try again</a>'));
            await assert.rejects(w.request('/@nobody', { mode: 'cors', headers: { 'X-OV-Boost': '1' } }));
            w.net.online = true;
        });

        await check('the site answers 5xx: the saved copy says so instead of an error page', async () => {
            w.net.answer = (u) => (u.endsWith('/@alice') ? basic('down', { status: 502, headers: { 'content-type': 'text/plain' } }) : null);
            const html = await (await w.request('/@alice')).text();
            w.net.answer = null;
            assert.ok(html.includes('OpenVibe.Today did not answer (502). This is the copy saved'));
        });

        await check('a slow file never holds the page: the page answers first and its files are kept afterwards', async () => {
            w.caches.stores.delete(FILES);
            w.net.hold = (u) => /\?v=[0-9a-f]+$/.test(u);
            const seen = new Promise((ok) => { const was = w.net.held.push.bind(w.net.held); w.net.held.push = (go) => { const n = was(go); ok(); return n; }; });
            try {
                const res = await Promise.race([w.request('/@alice'), seen.then(() => new Promise((ok) => setImmediate(() => ok('held'))))]);
                assert.notStrictEqual(res, 'held', 'the page waited for a file it does not need to show');
                assert.strictEqual(res.status, 200);
            } finally {
                w.net.hold = null;
                delete w.net.held.push;
                w.net.release();
            }
            await w.idle();
            assert.ok(files(w).some((u) => /\/css\/today\.css\?v=[0-9a-f]+$/.test(u)), 'the style is still kept, after the page');
        });

        await check('an event made followers-only: the 404 drops the saved copy, so it is neither shown nor listed offline', async () => {
            const patched = await t.get(`/api/v1/events/${ev.id}`, { as: alice, method: 'PATCH', json: { visibility: 'followers' } });
            assert.strictEqual(patched.status, 200, patched.text);
            assert.strictEqual((await w.request(`/e/${ev.id}`)).status, 404);
            await w.idle();
            assert.ok(!pages(w).has(`${t.base}/e/${ev.id}`));
            w.net.online = false;
            const res = await w.request(`/e/${ev.id}`);
            assert.strictEqual(res.status, 503);
            assert.ok(!(await res.text()).includes(`href="/e/${ev.id}"><`), 'not in the list either');
            w.net.online = true;
        });

        await check('signing out drops every copy', async () => {
            assert.ok(pages(w).size > 0);
            assert.strictEqual(await w.request('/auth/logout?next=%2F'), null, 'the sign-out itself goes to the site');
            await w.idle();
            assert.strictEqual(w.caches.stores.has(PAGES), false);
            assert.strictEqual(w.caches.stores.has(FILES), false);
        });

        await check('signing out with the confirm form (POST, as a sign-out link from another site ends) drops every copy too', async () => {
            w.net.online = true;
            assert.strictEqual((await w.request('/@alice')).status, 200);
            await w.idle();
            assert.ok(pages(w).has(`${t.base}/@alice`), 'a copy to drop');
            const form = (await t.get('/auth/logout?next=%2F', { headers: { 'sec-fetch-site': 'cross-site' } })).text;
            assert.match(form, /<form method="post" action="\/auth\/logout/, 'the sign-out reached from another site is a POST');
            assert.strictEqual(await w.request('/auth/logout?next=%2F', { method: 'POST' }), null, 'the sign-out itself goes to the site');
            await w.idle();
            assert.strictEqual(w.caches.stores.has(PAGES), false, 'the copies outlived the sign-out');
            assert.strictEqual(w.caches.stores.has(FILES), false);
        });

        await check('a page still being read when the person signs out is not written afterwards', async () => {
            let push;
            const body = new ReadableStream({ start(c) { push = c; } });
            w.net.answer = (u) => (u.endsWith('/@late') ? basic(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' } }) : null);
            assert.strictEqual((await w.request('/@late')).status, 200);
            w.net.answer = null;
            await w.request('/auth/logout');
            push.enqueue(new TextEncoder().encode('<!doctype html><title>Late</title><meta name="today-offline" content="on"><main id="main">late</main>'));
            push.close();
            await w.idle();
            assert.ok(!pages(w).has(`${t.base}/@late`), 'the copy outlived the sign-out');
        });

        await check('the switch turned off while a worker still runs: it keeps nothing more, drops its copies and leaves', async () => {
            const caches = fakeCaches();
            const before = worker(t.base, caches);
            await before.request('/');
            await before.idle();
            assert.ok(pages(before).has(`${t.base}/`));
            const after = worker(offAgain.base, caches);      // the same device, now answered by a site with the switch off
            assert.strictEqual((await after.request('/')).status, 200);
            await after.idle();
            assert.strictEqual(caches.stores.has(PAGES), false, 'the old copies are gone');
            assert.strictEqual(after.reg.unregistered, 1, 'the worker unregistered itself');
        });

        await check('today.js: on, it registers the worker at the root and asks it to keep this first page', async () => {
            const seen = await pageScript({ on: true });
            assert.deepStrictEqual(seen.registered, [['/today-offline-sw.js', '/']]);
            assert.strictEqual(JSON.stringify(seen.posted), JSON.stringify([{ type: 'keep', url: '/' }]));
            assert.deepStrictEqual(seen.deleted, []);
        });

        await check('today.js: off, it unregisters only this worker and always drops its caches', async () => {
            const mk = (p) => { const r = { gone: 0, active: { scriptURL: `https://openvibe.today${p}` }, unregister() { r.gone++; } }; return r; };
            const ours = mk('/today-offline-sw.js');
            const other = mk('/openvibe-sw.js');
            const seen = await pageScript({ on: false, regs: [ours, other] });
            assert.deepStrictEqual(seen.registered, []);
            assert.strictEqual(ours.gone, 1);
            assert.strictEqual(other.gone, 0, 'another worker is not ours to remove');
            assert.deepStrictEqual(seen.deleted.sort(), [FILES, PAGES]);
            const none = await pageScript({ on: false, regs: [] });
            assert.deepStrictEqual(none.deleted.sort(), [FILES, PAGES], 'a copy written by a worker already gone is dropped too');
        });
    } finally { await t.close(); await offAgain.close(); }
    done();
})();
