'use strict';
const assert=require('assert'); const fs=require('fs');
const css=fs.readFileSync(__dirname+'/../public/css/today.css','utf8');
assert.match(css, /main \.ovk-card-link:focus-visible[^}]*outline: 2px solid/s);
console.log('home-focus-css: ok');
