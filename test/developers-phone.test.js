'use strict';
// The developer page fits a phone (11-28, a phone sweep of every site): the calendar feeds' long addresses made it 387 px
// wide at 360 px. The endpoint list's one column gives (minmax(0, 1fr)) and an address in a description may break.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'today.css'), 'utf8');
assert.ok(css.includes('.td-eps { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin: 0; }'), 'the list\'s column gives');
assert.ok(css.includes('.td-eps dd code { overflow-wrap: anywhere; }'), 'a long address breaks');
console.log('developers-phone: the endpoint list fits a 360 px phone');
