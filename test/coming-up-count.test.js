'use strict';
// The hero counts what is live and what is still to come apart (12-16, Codex's UI note #1274: one live entry read
// "1 live now" and "1 coming up").
const assert = require('assert');
const views = require('../server/views');
const now = Date.parse('2026-12-16T12:00:00Z');
const ev = (id, status, h) => ({ id, slug: id, title: `Stream ${id}`, status, starts_at: new Date(now + h * 3600e3).toISOString(), channel: { username: 'alex' }, source: 'live' });
const text = (html) => String(html).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const one = text(views.home({ upcoming: [ev('a', 'live', -1)], now }));
assert.match(one, /1 live now/, one.slice(0, 400));
assert.doesNotMatch(one, /\d+ coming up/, 'nothing still to come, so no count');
const two = text(views.home({ upcoming: [ev('a', 'live', -1), ev('b', 'scheduled', 3), ev('c', 'scheduled', 5)], now }));
assert.match(two, /1 live now/);
assert.match(two, /2 coming up/);
// A finished stream is neither (12-16, UI note #1491: two Ended streams were listed and counted as coming up).
const ended = views.home({ upcoming: [ev('a', 'live', -1), ev('d1', 'done', -3), ev('d2', 'done', -2)], now });
const endedText = text(ended);
assert.match(endedText, /1 live now/);
assert.doesNotMatch(endedText, /\d+ coming up/, 'ended streams are not coming up');
assert.doesNotMatch(String(ended), /td-pill is-done/, 'and are not listed');
// Live's "live" outranks the planned end (PR #387 review): a stream that overran its slot is still live now.
const overrun = text(views.home({ upcoming: [{ ...ev('o', 'live', -2), ends_at: new Date(now - 30 * 60e3).toISOString() }], now }));
assert.match(overrun, /1 live now/, 'a live stream past its planned end is still live now');
assert.strictEqual(views.stillOn({ ...ev('o', 'live', -2), ends_at: new Date(now - 30 * 60e3).toISOString() }, now), true);
// No end time: over an hour after it starts, as its ICS DTEND and JSON-LD endDate say.
assert.strictEqual(views.stillOn(ev('n1', 'scheduled', -1.5), now), false, 'no end, started 1.5 h ago: over');
assert.strictEqual(views.stillOn(ev('n2', 'scheduled', -0.5), now), true, 'no end, started 30 min ago: still on');
console.log('coming-up-count: live and still to come are counted apart');
