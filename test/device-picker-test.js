'use strict';
// Shared device picker: pickList onlyAvailable (pure) and source guards for device-picker.mjs / rules-picker.mjs / rulesPage / admin.css.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const stat = path.join(root, 'lib/web/admin-static');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');

(async () => {
  const m = await import(pathToFileURL(path.join(stat, 'rules-model.mjs')).href);
  const ents = [
    { id: 'a', name: 'Flur', room: 'Flur', capability: 'switch' },
    { id: 'b', name: 'Keller', room: 'Keller', capability: 'switch', state: { available: false } },
    { id: 'c', name: 'Bad', room: 'Bad', capability: 'dimmer', state: { available: true } },
  ];
  const ids = (o) => m.pickList(ents, o).groups.flatMap((g) => g.items.map((i) => i.id)).sort().join();
  assert.strictEqual(ids({}), 'a,b,c', 'default lists unavailable entities too');
  assert.strictEqual(ids({ onlyAvailable: true }), 'a,c', 'onlyAvailable drops unreachable');
  assert.strictEqual(ids({ onlyAvailable: true, caps: ['dimmer'] }), 'c');
  assert.strictEqual(m.pickList(ents, { onlyAvailable: true, extra: [{ id: 'g1', label: 'Gruppe', room: 'Flur', capability: 'switch' }] }).total, 3, 'extra rows stay');


  // warnings (climate alarm entities) are their own display category; no category when none is configured
  const warn = { id: 'w', name: 'Sturmwarnung', room: 'No room', capability: 'alarm', connector: 'climate', field: 'warning.storm' };
  const dev = { id: 'd', name: 'Rauchmelder', room: 'Flur', capability: 'alarm', connector: 'hm' };
  assert.deepStrictEqual(m.pickList([...ents, warn, dev], { by: 'type' }).groups.map((g) => g.name), ['alarm', 'dimmer', 'switch', 'warning']);
  assert.strictEqual(m.pickList([warn], { by: 'type' }).groups[0].items[0].cat, 'warning');
  assert.ok(!m.pickList([...ents, dev], { by: 'type' }).groups.some((g) => g.name === 'warning'), 'no warning entity -> no category');
  assert.deepStrictEqual(m.pickList([warn, dev], { by: 'type', q: 'zzz' }).groups, []);
  assert.strictEqual(m.pickList([{ ...warn, name: 'Sturm' }], { q: 'warn' }).total, 1, 'search finds the category word');
  assert.strictEqual(m.pickList([warn, dev], { by: 'room' }).groups.find((g) => g.name === 'No room').items[0].id, 'w', 'room grouping unchanged');

  const src = read('lib/web/admin-static/device-picker.mjs');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|eval\(/.test(src), 'no HTML from strings');
  assert.ok(src.includes("id: 'ac-picker'") && src.includes("class: 'ac-pk'") && !src.includes('id="picker"'), 'dialog id ac-picker');
  assert.ok(/export function openPicker/.test(src) && /export function pickField/.test(src));
  assert.ok(src.includes("document.querySelector('.ac')"), 'dialog appended inside the .ac root');
  assert.ok(src.includes('aria-pressed'), 'multi mode toggles');
  // multi mode: the result is only ever set by the Übernehmen button, so closing otherwise resolves null
  assert.strictEqual(src.split('picked = [...sel]').length, 2, 'array result set once');
  assert.ok(/pk-done'\), 'click', \(\) => \{ picked = \[\.\.\.sel\]/.test(src), 'only the done button sets it');
  assert.ok(/pk-cancel'\), 'click', \(\) => dlg\.close\(\)/.test(src), 'cancel closes without a result');
  for (const k of ['rules.ui.pk.done', 'rules.ui.pk.cancel', 'rules.ui.pk.onlyAvailable', 'rules.ui.pk.selected', 'rules.ui.pk.max']) assert.ok(src.includes(`'${k}'`), k);

  const rp = read('lib/web/admin-static/rules-picker.mjs');
  assert.ok(/export \{[^}]*openPicker[^}]*\} from '\.\/device-picker\.mjs'/.test(rp) && rp.includes('ponytail:') && rp.split('\n').filter(Boolean).length <= 3, 'rules-picker is a re-export');
  assert.ok(!read('lib/web/rulesPage.js').includes('id="picker"'), 'rulesPage has no picker dialog any more');
  assert.ok(!read('lib/web/rulesPage.js').includes('#picker'), 'picker CSS moved out of rulesPage');
  const css = read('lib/web/admin-static/admin.css');
  assert.ok(css.includes('/* device picker') && css.includes('.ac-pk .pickitem'), 'admin.css has the .ac-pk block');

  const cat = { de: fs.readFileSync(path.join(root, 'lib/web/app/i18n-de.mjs'), 'utf8'), en: fs.readFileSync(path.join(root, 'lib/web/app/i18n-en.mjs'), 'utf8') };
  const val = (l, k) => (cat[l].match(new RegExp(`"${k.replace(/\./g, '\\.')}": "([^"]*)"`)) || [])[1];
  for (const k of ['done', 'cancel', 'onlyAvailable', 'selected', 'max']) {
    const d = val('de', `rules.ui.pk.${k}`);
    const e = val('en', `rules.ui.pk.${k}`);
    assert.ok(d && e && d !== e, `${k} differs`);
    assert.deepStrictEqual(d.match(/\{\w+\}/g), e.match(/\{\w+\}/g), `${k} placeholders`);
  }
  console.log('device-picker: ok');
})().catch((e) => { console.error(e); process.exit(1); });
