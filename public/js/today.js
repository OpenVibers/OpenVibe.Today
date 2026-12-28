/* OpenVibe.Today: small things the pages are complete without.
 *   - an event's time in the reader's own zone beside the event's own (when they differ);
 *   - the schedule form starts in the device's time zone;
 *   - copy buttons; a confirm before cancelling or replacing the feed link;
 *   - the day's ring's hand follows the clock. */
(function () {
    'use strict';
    var zone = (function () { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { return 'UTC'; } })();
    function fmt(d, opts) { try { return new Intl.DateTimeFormat(undefined, opts).format(d); } catch (e) { return d.toISOString(); } }
    // The ring's hand: one timer for the page, which moves whichever ring is shown. A page swapped in place (boost) gets
    // no second timer, and the timer holds no ring, so the old page is let go. Each visit to the home used to start one
    // more timer that kept the ring it was made for (the release check's navigation test, 2026-11-02).
    var ringTimer = 0;
    function ringDeg(d) { return ((d.getHours() + d.getMinutes() / 60) / 24 * 360).toFixed(1) + 'deg'; }
    function ringTick() {
        var rings = document.querySelectorAll('[data-ring]');
        if (!rings.length) { if (ringTimer) { clearInterval(ringTimer); ringTimer = 0; } return; }
        var now = ringDeg(new Date());
        rings.forEach(function (ring) { ring.style.setProperty('--now', now); });
    }

    // Your week (plan L48 R3) is drawn by the server in your zone: keep it in a cookie, and if this week page was drawn
    // in another one, ask again once in yours.
    try {
        if (!/(?:^|; )td_tz=/.test(document.cookie) || decodeURIComponent((document.cookie.match(/(?:^|; )td_tz=([^;]*)/) || [])[1] || '') !== zone) {
            document.cookie = 'td_tz=' + encodeURIComponent(zone) + '; path=/; max-age=31536000; samesite=lax' + (location.protocol === 'https:' ? '; secure' : '');
            // The week, and a "Remind me" that came from another site: both say a time in the reader's zone.
            var wk = document.getElementById('td-week') || document.getElementById('td-remind');
            var once = 'td-tz-' + (wk ? wk.id : '');
            if (wk && wk.getAttribute('data-tz') !== zone && !/[?&]tz=/.test(location.search) && !sessionStorage.getItem(once)) {
                sessionStorage.setItem(once, '1');
                location.replace(location.pathname + location.search + (location.search ? '&' : '?') + 'tz=' + encodeURIComponent(zone));
            }
        }
    } catch (e) { /* no cookies: the week is drawn in the zone of the newest reminder */ }

    function run() {
        document.querySelectorAll('input[data-tz]').forEach(function (el) { el.value = zone; });
        // "Your time" on an event page.
        document.querySelectorAll('[data-local="range"]').forEach(function (el) {
            var a = new Date(el.getAttribute('data-start')), b = new Date(el.getAttribute('data-end'));
            if (isNaN(a)) return;
            var mine = fmt(a, { weekday: 'short', month: 'short', day: 'numeric' }) + ' · ' + fmt(a, { hour: 'numeric', minute: '2-digit' }) + ' – ' + fmt(b, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
            var page = document.querySelector('.td-when');
            if (page && page.textContent.indexOf(mine.split(' · ')[1]) !== -1) return;
            el.textContent = 'Your time: ' + mine;
            el.hidden = false;
        });
        // List times in the reader's zone.
        document.querySelectorAll('time[data-local="time"]').forEach(function (el) {
            var d = new Date(el.getAttribute('datetime'));
            if (!isNaN(d)) { el.title = el.textContent; el.textContent = fmt(d, { hour: 'numeric', minute: '2-digit' }); }
        });
        document.querySelectorAll('time[data-local="ago"]').forEach(function (el) {
            var d = new Date(el.getAttribute('datetime'));
            if (!isNaN(d)) el.textContent = fmt(d, { dateStyle: 'medium', timeStyle: 'short' });
        });
        // The schedule form starts in this device's zone.
        document.querySelectorAll('select[data-tz]').forEach(function (sel) {
            if (sel.value !== 'UTC' || sel.dataset.picked) return;
            if (![].some.call(sel.options, function (o) { return o.value === zone; })) {
                var o = document.createElement('option'); o.value = zone; o.textContent = zone.replace(/_/g, ' ');
                sel.insertBefore(o, sel.firstChild);
            }
            sel.value = zone;
            sel.dataset.picked = '1';
        });
        // Copy.
        document.querySelectorAll('[data-copy]').forEach(function (btn) {
            var src = document.querySelector(btn.getAttribute('data-copy'));
            if (!src || !navigator.clipboard) return;
            btn.hidden = false;
            btn.addEventListener('click', function () {
                navigator.clipboard.writeText(src.value || src.textContent || '').then(function () {
                    var was = btn.textContent; btn.textContent = 'Copied'; setTimeout(function () { btn.textContent = was; }, 1400);
                }, function () { src.select && src.select(); });
            });
        });
        // Confirm before something that cannot be undone.
        document.querySelectorAll('form[data-confirm]').forEach(function (f) {
            f.addEventListener('submit', function (e) { if (!window.confirm(f.getAttribute('data-confirm'))) e.preventDefault(); });
        });
        // The ring on the reader's own clock: each dot at its local hour, the hand at the local time now.
        document.querySelectorAll('[data-ring] [data-at]').forEach(function (dot) { var d = new Date(dot.getAttribute('data-at')); if (!isNaN(d)) dot.style.setProperty('--a', ringDeg(d)); });
        ringTick();
        if (!ringTimer && document.querySelector('[data-ring]')) ringTimer = setInterval(ringTick, 60000);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run); else run();
    // Remind me: the form's time zone is the device's, and the words are read back as they are typed. Only the hidden
    // fields: the schedule form's menu is the person's choice, and run() fills it only while it still says UTC.
    function remindForm() {
        document.querySelectorAll('input[data-tz]').forEach(function (el) { el.value = zone; });
        var form = document.querySelector('[data-remind-preview]');
        if (!form || form.getAttribute('data-ready')) return;
        form.setAttribute('data-ready', '1');
        var input = form.querySelector('input[name="text"]'), out = form.querySelector('[data-remind-out]');
        var hint = out ? out.textContent : '', timer = 0, seq = 0;
        input.addEventListener('input', function () {
            clearTimeout(timer);
            var text = input.value.trim();
            if (!text) { out.textContent = hint; out.classList.remove('is-bad', 'is-ok'); return; }
            timer = setTimeout(function () {
                var mine = ++seq;
                fetch(form.getAttribute('data-remind-preview'), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: text, tz: zone }) })
                    .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
                    .then(function (x) {
                        if (mine !== seq) return;
                        if (!x.ok) { out.textContent = x.d.error || 'Say what, and when.'; out.classList.add('is-bad'); out.classList.remove('is-ok'); return; }
                        out.textContent = '“' + x.d.title + '”: ' + x.d.summary + ' · first ' + fmt(new Date(x.d.next_at), { weekday: 'short', hour: 'numeric', minute: '2-digit' });
                        out.classList.add('is-ok'); out.classList.remove('is-bad');
                    }).catch(function () { /* the form still works */ });
            }, 300);
        });
        document.querySelectorAll('time[data-local="when"]').forEach(function (el) {
            var d = new Date(el.getAttribute('datetime'));
            if (!isNaN(d)) el.textContent = fmt(d, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
        });
    }
    document.addEventListener('ov:boost:load', remindForm);
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', remindForm); else remindForm();
    document.addEventListener('ov:boost:load', run);
})();

/**
 * Offline reading (plan 215). The server says <meta name="today-offline" content="on"> only while TODAY_OFFLINE is on:
 * then the worker is registered after the load and keeps this page too (the first one, read before it ran). Otherwise a
 * worker left from before is unregistered and its saved pages are dropped, so turning the switch off takes it away.
 */
(function () {
    'use strict';
    var SW = '/today-offline-sw.js';
    var CACHES = ['today-offline-pages-v1', 'today-offline-files-v1'];
    if (!('serviceWorker' in navigator) || window.isSecureContext === false) return;
    var meta = document.querySelector('meta[name="today-offline"]');
    var on = !!meta && meta.getAttribute('content') === 'on';
    var wasControlled = !!navigator.serviceWorker.controller;   // a page the worker already saw needs no second fetch
    function ours(reg) {
        var w = reg && (reg.active || reg.waiting || reg.installing);
        try { return !!w && new URL(w.scriptURL).pathname === SW; } catch (e) { return false; }
    }
    function start() {
        if (on) {
            navigator.serviceWorker.register(SW, { scope: '/' }).then(function () { return navigator.serviceWorker.ready; }).then(function (reg) {
                if (!wasControlled && ours(reg) && reg.active) reg.active.postMessage({ type: 'keep', url: location.pathname });
            }).catch(function () { /* no worker: the pages still work online */ });
            return;
        }
        navigator.serviceWorker.getRegistrations().then(function (regs) {
            regs.forEach(function (reg) { if (ours(reg)) reg.unregister(); });
        }).catch(function () { /* nothing to undo */ });
        // Always, not only when a worker was found: a copy a leaving worker was still writing goes too.
        if (window.caches) CACHES.forEach(function (n) { caches.delete(n).catch(function () {}); });
    }
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });
}());
