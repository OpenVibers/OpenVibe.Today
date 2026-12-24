/* OpenVibe.Today: read the public agenda with no connection (plan 215, low-bandwidth mode).
 *
 * Served at /today-offline-sw.js (scope "/") only while TODAY_OFFLINE is on; today.js registers it, and unregisters it
 * and drops its caches when the switch is off. The rules (the same care as openvibe-shared/openvibe-sw.js):
 *
 *   - Only public agenda pages are kept: the home (what is coming up and the week's holidays), a channel's schedule
 *     (/@name) and one event or holiday (/e/<id>). Never /me, /me/week, the brief, sign-in, the API or a calendar file.
 *   - Only a public copy is kept: Cache-Control public, not private or no-store, not redirected. A page drawn for a
 *     signed-in person is private, so nothing personal is ever written to this device.
 *   - A page is kept only when it still says the switch is on: once the site turns it off, this worker drops its copies
 *     and unregisters itself, even before today.js has run.
 *   - The network always goes first and is never cut short, and never waits for a copy to be saved. The saved copy
 *     answers only when the network fails or the site answers 5xx, with a line that says so and a Try again link.
 *   - A page the site says is gone (404, 410) is dropped, so a cancelled-and-hidden or private event is not shown offline.
 *   - Signing out of OpenVibe.Today drops every copy, and a copy still being saved then is not written.
 */
'use strict';

const PAGES = 'today-offline-pages-v1';
const FILES = 'today-offline-files-v1';
const MAX_PAGES = 60;
const MAX_FILES = 200;
const READABLE = /^\/(?:$|@[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$|e\/[A-Za-z0-9_-]{1,80}$)/;
const HASHED_REF = /(?:href|src)="(\/[^"?#]+\?v=[0-9a-f]{8,64})"/g;
const SWITCH_ON = /<meta name="today-offline" content="on">/;

const self_ = typeof self !== 'undefined' ? self : globalThis;

function readable(url) { return url.origin === self_.location.origin && READABLE.test(url.pathname); }
function hashed(url) { return url.origin === self_.location.origin && /^[0-9a-f]{8,64}$/.test(url.searchParams.get('v') || ''); }
/** One copy per page: the routes read no query, so /?ref=x is the same page as /. */
function keyOf(url) { return url.origin + url.pathname; }

/** A copy may be kept only when it is a whole, public HTML page. */
function keepable(res) {
    if (!res || !res.ok || res.redirected || res.type !== 'basic') return false;
    const cc = String(res.headers.get('cache-control') || '');
    if (!/\bpublic\b/i.test(cc) || /\b(?:private|no-store)\b/i.test(cc)) return false;
    return /^text\/html\b/i.test(String(res.headers.get('content-type') || ''));
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", '#x27': "'" };
/** The page's own <title>, as words: entities read back (esc() writes them again), the site's name left off. */
function titleOf(html) {
    const raw = (/<title>([^<]*)<\/title>/i.exec(html) || [])[1] || '';
    return raw.replace(/&(amp|lt|gt|quot|#39|#x27);/g, (_, e) => ENTITIES[e]).replace(/\s*·\s*OpenVibe\.Today\s*$/, '').trim();
}
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function trim(cache, max) {
    const keys = await cache.keys();
    for (let i = 0; i < keys.length - max; i++) await cache.delete(keys[i]);
}

// Each drop starts a new round: a save that began before it (a page still being read) writes nothing after it.
let round = 0;
async function dropAll() { round++; await caches.delete(PAGES); await caches.delete(FILES); }

/** The site turned the switch off: keep nothing more, and go. */
async function retire() {
    await dropAll();
    try { if (self_.registration) await self_.registration.unregister(); } catch { /* today.js unregisters on the next page */ }
}

/** Keep the page and the hashed files it needs. One failed file never stops the page from being kept. */
async function save(key, res) {
    const mine = round;
    const html = await res.text();
    if (!SWITCH_ON.test(html)) return retire();
    const title = new URL(key).pathname === '/' ? 'Home' : (titleOf(html) || new URL(key).pathname);
    const headers = new Headers(res.headers);
    headers.delete('vary');
    headers.set('x-today-saved-at', String(Date.now()));
    headers.set('x-today-title', encodeURIComponent(title));
    const pages = await caches.open(PAGES);
    await pages.delete(key);
    if (mine !== round) return;                       // signed out or switched off while the page was read
    await pages.put(key, new Response(html, { status: 200, headers }));
    await trim(pages, MAX_PAGES);
    const files = await caches.open(FILES);
    for (const m of html.matchAll(HASHED_REF)) {
        const ref = new URL(m[1], self_.location.origin).href;
        try { if (!(await files.match(ref))) { const f = await fetch(ref); if (f.ok && mine === round) await files.put(ref, f); } } catch { /* read online next time */ }
    }
    await trim(files, MAX_FILES);
}

/** Put a short status line at the top of <main>, or replace what <main> holds. */
function intoMain(html, inner, replace) {
    const open = html.search(/<main\b/i);
    const start = open < 0 ? -1 : html.indexOf('>', open) + 1;
    const end = html.search(/<\/main>/i);
    if (start <= 0 || end < start) return null;
    return html.slice(0, start) + inner + html.slice(replace ? end : start);
}

function when(ms) {
    try { return new Date(Number(ms)).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); } catch { return 'earlier'; }
}

/** The saved copy, with a line that says why it answers: offline, or the site's status (5xx). */
async function savedCopy(url, status) {
    const pages = await caches.open(PAGES);
    const hit = await pages.match(keyOf(url), { ignoreVary: true });
    if (!hit) return null;
    const html = await hit.text();
    const why = status ? `OpenVibe.Today did not answer (${Number(status)}).` : 'You are offline.';
    const line = `<p class="td-offline" role="status"><span>${why} This is the copy saved ${esc(when(hit.headers.get('x-today-saved-at')))}. Times may have changed.</span> <a href="${esc(url.pathname + url.search)}">Try again</a></p>`;
    const headers = new Headers(hit.headers);
    headers.set('cache-control', 'no-store');
    headers.delete('refresh');
    return new Response(intoMain(html, line, false) || html, { status: 200, headers });
}

async function forget(url) { await (await caches.open(PAGES)).delete(keyOf(url)); }

/** Not saved: the newest saved page's frame with a short list of what can be read. */
async function notSaved(url) {
    const pages = await caches.open(PAGES);
    const keys = await pages.keys();
    const items = [];
    for (const k of keys.slice().reverse().slice(0, 20)) {
        const r = await pages.match(k);
        const t = r ? decodeURIComponent(r.headers.get('x-today-title') || '') : '';
        const u = new URL(k.url);
        items.push(`<li><a href="${esc(u.pathname)}">${esc(t || u.pathname)}</a></li>`);
    }
    const inner = `<div class="td-wrap td-page-pad td-narrow td-offline-page"><h1>You are offline</h1>
<p>This page is not saved on this device.${items.length ? ' You can read these:' : ''}</p>
${items.length ? `<ul class="td-offline-list">${items.join('')}</ul>` : ''}
<p><a class="td-offline-again" href="${esc(url.pathname + url.search)}">Try again</a></p></div>`;
    const frame = keys.length ? await (await pages.match(keys[keys.length - 1])).text() : '';
    const html = (frame && intoMain(frame, inner, true)) || `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>You are offline</title><main id="main">${inner}</main></html>`;
    return new Response(html.replace(/<title>[^<]*<\/title>/i, '<title>You are offline · OpenVibe.Today</title>'), { status: 503, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function page(event, req, url) {
    let res;
    try { res = await fetch(req); } catch (err) {
        const copy = await savedCopy(url);
        if (copy) return copy;
        if (req.mode === 'navigate') return notSaved(url);
        throw err;                                    // a boosted move falls back to a normal page load
    }
    if (res.status >= 500) {                          // the site is down or restarting: the copy beats an error page
        const copy = await savedCopy(url, res.status).catch(() => null);
        return copy || res;
    }
    // Saving reads the whole page and fetches its files: the page is answered first and is never held by that.
    if (keepable(res)) event.waitUntil(save(keyOf(url), res.clone()).catch(() => { /* full or gone */ }));
    else if (res.status === 404 || res.status === 410) event.waitUntil(forget(url).catch(() => {}));
    return res;
}

async function file(req) {
    const hit = await (await caches.open(FILES)).match(req, { ignoreVary: true });
    return hit || fetch(req);
}

self_.addEventListener('install', () => self_.skipWaiting());
self_.addEventListener('activate', (event) => event.waitUntil(self_.clients.claim()));

self_.addEventListener('fetch', (event) => {
    const req = event.request;
    let url;
    try { url = new URL(req.url); } catch { return; }
    // Before the GET-only rule: a sign-out reached from another site is the confirm form's POST.
    if (url.origin === self_.location.origin && url.pathname === '/auth/logout') return event.waitUntil(dropAll().catch(() => {}));
    if (req.method !== 'GET' || req.headers.get('range')) return;
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return;
    const asPage = req.mode === 'navigate' || req.headers.get('x-ov-boost') === '1';
    if (asPage && readable(url)) return event.respondWith(page(event, req, url));
    if (!asPage && hashed(url)) return event.respondWith(file(req));
});

self_.addEventListener('message', (event) => {
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    // The page that turned the worker on was read before the worker ran: keep it too (the browser's cache serves it).
    if (data.type === 'keep' && typeof data.url === 'string') {
        event.waitUntil((async () => {
            let url;
            try { url = new URL(data.url, self_.location.origin); } catch { return; }
            if (!readable(url)) return;
            try { const res = await fetch(url.href, { credentials: 'same-origin' }); if (keepable(res)) await save(keyOf(url), res); } catch { /* offline now */ }
        })());
    }
});
