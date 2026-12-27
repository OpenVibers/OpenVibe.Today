'use strict';
/**
 * The schedule form keeps the time zone the person chose. The real /schedule page (opened with ?tz=, or sent back
 * with a problem) is read into a small stub browser and the real today.js runs on it, on the first load and on a
 * move without a load: a zone the person chose stays, UTC included, and only a form still on UTC that nobody chose
 * starts in the device's zone. The hidden zone fields of the other forms still take the device's zone.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { boot, check, done } = require('./helpers/boot');

const PAGE_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'today.js'), 'utf8');

/** The zone menu of a page, as a stub <select> that behaves like a browser's: a value with no option selects nothing. */
function zoneMenu(html) {
    const m = html.match(/<select name="tz" data-tz([^>]*)>([\s\S]*?)<\/select>/);
    assert.ok(m, 'the page has the zone menu');
    const options = [...m[2].matchAll(/<option value="([^"]*)"( selected)?>/g)].map((o) => ({ value: o[1], selected: !!o[2], textContent: o[1] }));
    let index = Math.max(0, options.findIndex((o) => o.selected));
    const sel = {
        options,
        dataset: /data-picked="1"/.test(m[1]) ? { picked: '1' } : {},
        get value() { return index >= 0 && options[index] ? options[index].value : ''; },
        set value(v) { index = options.findIndex((o) => o.value === v); },
        get firstChild() { return options[0]; },
        insertBefore(o) { options.unshift(o); if (index >= 0) index++; },
    };
    return sel;
}

/** Run the real today.js on one page with the device in `zone`; returns the menu, a hidden zone field and the boost. */
function load(html, zone) {
    const select = zoneMenu(html);
    const hidden = { value: 'UTC' };
    const boost = [];
    const all = (s) => {
        if (s === 'select[data-tz]') return [select];
        if (s === 'input[data-tz]') return [hidden];
        if (s === '[data-tz]') return [hidden, select];
        return [];
    };
    const document = {
        readyState: 'complete', cookie: '', getElementById: () => null, querySelector: () => null, querySelectorAll: all,
        createElement: () => ({ value: '', textContent: '' }),
        addEventListener: (type, fn) => { if (type === 'ov:boost:load') boost.push(fn); },
    };
    const Intl = { DateTimeFormat: function () { return { resolvedOptions: () => ({ timeZone: zone }), format: (d) => d.toISOString() }; } };
    vm.runInNewContext(PAGE_JS, {
        window: { addEventListener() {}, confirm: () => true }, document, navigator: {}, Intl,
        location: { pathname: '/schedule', search: '', protocol: 'https:' }, sessionStorage: { getItem: () => null, setItem() {} },
        setTimeout, clearTimeout, setInterval, clearInterval, URL,
    });
    return { select, hidden, moveIn: () => boost.forEach((fn) => fn()) };
}

(async () => {
    const t = await boot();
    const ana = t.network.addUser('ana');
    const local = '2027-01-15T20:00';
    try {
        await check('a zone opened with ?tz= stays chosen on a device in another zone', async () => {
            const page = await t.get('/schedule?tz=Asia/Tokyo', { as: ana });
            assert.strictEqual(page.status, 200);
            const b = load(page.text, 'Europe/Paris');
            assert.strictEqual(b.select.value, 'Asia/Tokyo');
            b.moveIn();
            assert.strictEqual(b.select.value, 'Asia/Tokyo', 'and after a move without a load');
            assert.strictEqual(b.hidden.value, 'Europe/Paris', 'a hidden zone field still takes the device\'s zone');
        });

        await check('a form sent back with a problem keeps the zone the person picked', async () => {
            const back = await t.get('/schedule', { as: ana, form: { kind: 'event', title: '', starts_at: local, tz: 'Asia/Tokyo', length: '60' } });
            assert.strictEqual(back.status, 400);
            const b = load(back.text, 'Europe/Paris');
            assert.strictEqual(b.select.value, 'Asia/Tokyo');
            b.moveIn();
            assert.strictEqual(b.select.value, 'Asia/Tokyo');
        });

        await check('UTC picked by the person stays UTC', async () => {
            const back = await t.get('/schedule', { as: ana, form: { kind: 'event', title: '', starts_at: local, tz: 'UTC', length: '60' } });
            const b = load(back.text, 'Europe/Paris');
            b.moveIn();
            assert.strictEqual(b.select.value, 'UTC');
            const opened = load((await t.get('/schedule?tz=UTC', { as: ana })).text, 'Europe/Paris');
            assert.strictEqual(opened.select.value, 'UTC');
        });

        await check('a new form starts in the device\'s zone, also one that is not in the list', async () => {
            const page = (await t.get('/schedule', { as: ana })).text;
            assert.ok(!/data-picked/.test(page), 'nobody chose a zone yet');
            const paris = load(page, 'Europe/Paris');
            assert.strictEqual(paris.select.value, 'Europe/Paris');
            paris.moveIn();
            assert.strictEqual(paris.select.value, 'Europe/Paris');
            const bogota = load(page, 'America/Bogota');
            assert.strictEqual(bogota.select.value, 'America/Bogota', 'the device\'s zone is added to the menu and chosen');
            bogota.moveIn();
            assert.strictEqual(bogota.select.value, 'America/Bogota');
        });

        await check('the chosen zone is the one the event is saved in', async () => {
            const r = await t.get('/schedule', { as: ana, form: { kind: 'event', title: 'Tokyo night', starts_at: local, tz: 'Asia/Tokyo', length: '60' } });
            assert.strictEqual(r.status, 303);
            const ev = (await t.get(`/api/v1/events/${r.headers.get('location').split('/').pop()}`)).json();
            assert.strictEqual(ev.tz, 'Asia/Tokyo');
            assert.strictEqual(ev.starts_at, '2027-01-15T11:00:00.000Z', 'eight in the evening in Tokyo');
        });
    } finally {
        await done(t);
    }
})();
