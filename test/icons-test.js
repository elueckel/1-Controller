'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { ICONS } = require('../lib/panels/store');
const { icon } = require('../lib/web/adminShell');

const files = ['lib/web/app/icons.mjs', 'lib/web/admin-static/ui.mjs'].map((f) => path.join(__dirname, '..', f));
const src = fs.readFileSync(files[0], 'utf8').trim();
const set = JSON.parse(src.replace(/^export default /, '').replace(/;$/, ''));

for (const [k, d] of Object.entries(set)) assert.ok(/^[MmLlHhVvCcSsQqTtAaZz0-9 .,-]+$/.test(d), `bad path chars: ${k}`);
for (const n of ICONS) assert.ok(set[n], `panel icon missing: ${n}`);
const required = 'home devices automation heat sun energy people system help lock washer plus rules spark chart database cloud station bell shield globe backup download upload trash restore check warn error info search menu close external gear play light blind scene power value chat moon'.split(' ');
for (const n of required) assert.ok(set[n], `missing: ${n}`);

// byte-identical to the former local set in views.mjs
const old = {
  light: 'M9 18h6M10 21h4M12 3a6 6 0 0 0-4 10.5c.7.7 1 1.5 1 2.5h6c0-1 .3-1.8 1-2.5A6 6 0 0 0 12 3z',
  blind: 'M4 4h16M5 8h14M5 12h14M5 16h14M12 16v4',
  heat: 'M12 3c1 4 5 6 5 11a5 5 0 0 1-10 0c0-2 1-3 2-4 0 2 1 3 2 3 0-4-1-6 1-10z',
  scene: 'M8 5l11 7-11 7z',
  power: 'M12 3v8M6.3 6.8a8 8 0 1 0 11.4 0',
  lock: 'M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 0 1 7 0v3',
  value: 'M4 18l5-6 4 3 7-9',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
  chat: 'M4 5h16v11H9l-5 4V5z',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z',
};
for (const [k, d] of Object.entries(old)) assert.strictEqual(set[k], d, `changed: ${k}`);

assert.ok(!/<img|http/.test(src), 'icons.mjs: no img/http');
const ui = fs.readFileSync(files[1], 'utf8');
assert.ok(!ui.includes('<img') && !ui.includes('innerHTML'), 'ui.mjs: no img/innerHTML');
assert.ok(!ui.includes('http'), 'ui.mjs: no http');

const s = icon('home');
assert.ok(/^<svg [^>]*aria-hidden="true"/.test(s) && s.includes(set.home));
assert.strictEqual(icon('nope'), '');
// original project icons: present, plain path strings, selectable in the panel editor
for (const n of ['garage', 'gate', 'door', 'car', 'yard', 'doorbell', 'key']) {
  assert.ok(typeof set[n] === 'string' && set[n].length > 10 && /^M/.test(set[n]), `own icon: ${n}`);
  assert.ok(!/[<>"'=]|script|on\w+=/i.test(set[n]), `own icon is only path data: ${n}`);
  assert.ok(ICONS.includes(n), `selectable in the picker: ${n}`);
  assert.ok(icon(n).includes(set[n]), `rendered by the admin icon(): ${n}`);
}
// window and awning: selectable, own paths, labelled in both languages
{
  const cats = { de: require('../lib/core/i18n').readModuleJson('i18n-de.mjs'), en: require('../lib/core/i18n').readModuleJson('i18n-en.mjs') };
  for (const n of ICONS) for (const l of ['de', 'en']) assert.ok(String(cats[l][`panels.icon.${n}`] || '').trim(), `label ${l}: ${n}`);
  const want = { window: ['Fenster', 'Window'], awning: ['Markise', 'Awning'] };
  for (const [n, [de, en]] of Object.entries(want)) {
    assert.ok(/^M/.test(set[n]) && ICONS.includes(n) && icon(n).includes(set[n]), `icon: ${n}`);
    assert.strictEqual(cats.de[`panels.icon.${n}`], de);
    assert.strictEqual(cats.en[`panels.icon.${n}`], en);
  }
  for (const o of ['awnOut', 'awnIn', 'blind']) assert.notStrictEqual(set.awning, set[o], `awning differs from ${o}`);
}
console.log('icons-test: ok');
