'use strict';
// Source checks for batches 6 and 8: household formatters in admin modules, phone-app button/sheet classes.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const rd = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
for (const f of ['ai', 'push', 'tls', 'migrate', 'calendar']) {
  const s = rd(`lib/web/admin-static/${f}.mjs`);
  assert.ok(!/toLocale(Date|Time)?String|toFixed\(1\)/.test(s), `${f}.mjs uses a browser-locale formatter`);
}
for (const f of ['ai', 'push', 'tls']) assert.ok(/fmtDateTime\(/.test(rd(`lib/web/admin-static/${f}.mjs`)), f);
const sys = rd('lib/web/systemRoutes.js');
assert.ok(!/toFixed/.test(sys) && /fmtNumber\(lang/.test(sys));
const views = rd('lib/web/app/views.mjs');
const css = rd('lib/web/app/app.css');
assert.ok(/class: 'card ai-box sheet-form'/.test(views) && !/chip fill/.test(views));
assert.ok((views.match(/type: 'submit', class: 'chip primary'/g) || []).length >= 4);
assert.ok(/sheet-foot' \}, btn\(\{ class: 'chip', 'data-act': 'logout'/.test(views));
assert.ok(/\.chip\.fill, \.key\.go/.test(css) && /\.sheet-form label \{/.test(css) && !/url\(/.test(css.match(/\.sheet-foot[^\n]*|\.ai-box[^\n]*/g).join()));
console.log('uniformity-b6-b8: ok');
