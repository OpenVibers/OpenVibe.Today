'use strict';
// The home's reminder card (UI note #650, Codex at 1280 px, 12-12): it offered Remind me for an ended stream, whose page has
// nothing to remind of. It shows the first event that has not started; with none, it says so.
const assert = require('assert');
const views = require('../server/views');
const now = Date.parse('2026-12-12T20:00:00Z');
const ev = (title, at, status = 'scheduled') => ({ id: title, title, starts_at: at, tz: 'UTC', status, channel: 'alex' });
const card = (upcoming) => { const html = String(views.home({ upcoming, now })); const i = html.indexOf('td-demo-remind'); return html.slice(i, html.indexOf('</div></div>', i)); };
let c = card([ev('Unboxing a Product', '2026-12-12T18:00:00Z', 'ended'), ev('Late show', '2026-12-12T22:00:00Z')]);
assert.ok(c.includes('Late show') && !c.includes('Unboxing a Product'), 'the coming one, not the ended one');
c = card([ev('On now', '2026-12-12T19:30:00Z', 'live'), ev('Started', '2026-12-12T19:00:00Z')]);
assert.ok(c.includes('No event to remind you of yet'), 'nothing to remind of when all have started');
console.log('home-reminder: the card reminds only of what has not started');
