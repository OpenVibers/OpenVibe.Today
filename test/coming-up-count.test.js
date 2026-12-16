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
console.log('coming-up-count: live and still to come are counted apart');
