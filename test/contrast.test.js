'use strict';
// WCAG 2.1 AA: the done pill was muted text on a 14% muted wash (4.4:1 on dark). The text now uses the theme's
// secondary colour on the same wash.
//   node test/contrast.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'today.css'), 'utf8');
assert.ok(
    css.includes('.td-pill.is-done { background: color-mix(in srgb, var(--text-muted, #7386a3) 14%, transparent); color: color-mix(in srgb, var(--text-secondary, #9aa7bd) 65%, var(--text-primary, #e6edf7)); }'),
    'the done pill takes the secondary text colour, leaning toward the text colour (11-15), on its muted wash'
);
assert.ok(!css.includes('.td-pill.is-done { background: color-mix(in srgb, var(--text-muted, #7386a3) 14%, transparent); color: var(--text-muted, #7386a3); }'), 'the muted done text is gone');
// The agent cards are the theme's card (12-13, UI note #935, Bright: Your agents this week was rgb(10,10,10) words on a
// fixed #121722 card, 1.10:1). --ov-surface and --ov-border are set by no theme, so their dark fallbacks always showed.
assert.ok(!/var\(--ov-(surface|border)\b/.test(css), 'no rule reads --ov-surface or --ov-border, which no theme sets');
for (const sel of ['.td-agent-link {', '.td-agent-digest {']) {
    const rule = css.slice(css.indexOf(sel), css.indexOf('}', css.indexOf(sel)));
    assert.ok(rule.includes('background: var(--bg-card, #121722)'), `${sel} the theme's card`);
    assert.ok(rule.includes('border: 1px solid var(--border, #2a3140)'), `${sel} the theme's border`);
}
console.log('contrast: the done pill reads on dark; the agent cards wear the theme card and border');
