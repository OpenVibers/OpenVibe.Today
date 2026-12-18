'use strict';
const assert=require('assert'); const fs=require('fs');
const css=fs.readFileSync(__dirname+'/../public/css/today.css','utf8');
assert.match(css, /main \.td-ev-link:focus-visible[^}]*outline: 2px solid/s);
assert.match(css, /main \.td-agent-link:focus-visible[^}]*outline: 2px solid/s);
assert.ok(!/ovk-card-link|sc-card:focus-visible|sc-btn:focus-visible/.test(css), 'no copied selectors that do not exist on Today');
console.log('home-focus-css: ok');
