'use strict';
// Admin quick search: model (pure) against the real help index and catalogues, plus shell markup and static guards.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const i18n = require('../lib/core/i18n');
const { shell, NAV } = require('../lib/web/adminShell');

(async () => {
  const dir = path.join(__dirname, '..', 'lib', 'web', 'admin-static');
  const { buildEntries, find } = await import(pathToFileURL(path.join(dir, 'search-model.mjs')).href);
  const INDEX = i18n.readModuleJson('help-index.mjs');
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  const navHrefs = new Set(NAV.flatMap((g) => g.items.map((i) => i[0])));
  const E = {};
  for (const lang of ['de', 'en']) {
    const t = (k) => cats[lang][k] || '';
    const pages = NAV.flatMap((g) => g.items.map((i) => ({ href: i[0], label: i18n.t(lang, i[1]), group: i18n.t(lang, `nav.${g.group}`) })));
    const entries = E[lang] = buildEntries({ pages, index: INDEX, t, helpLabel: t('shell.help') });
    for (const p of pages) {
      assert.strictEqual(entries.filter((e) => e.kind === 'page' && e.href === p.href).length, 1, `${lang} page ${p.href}`);
      assert.ok(find(entries, p.label, 100).some((e) => e.kind === 'page' && e.href === p.href), `${lang} find ${p.label}`);
    }
    for (const e of entries) {
      const [pathPart, hash] = e.href.split('#');
      assert.ok(navHrefs.has(pathPart) || pathPart === '/help', `${lang} ${e.href}`);
      if (pathPart === '/help') assert.ok(!hash || INDEX[hash], `${lang} ${e.href}`);
      else if (e.kind === 'setting' && hash) assert.ok(Object.values(INDEX).some((x) => x.page === pathPart && x.anchor === hash), `${lang} anchor ${e.href}`);
    }
    assert.deepStrictEqual(find(entries, ''), []);
    assert.deepStrictEqual(find(entries, '  '), []);
    assert.ok(find(entries, 'e').length <= 8);
  }
  const hrefsOf = (lang, q) => find(E[lang], q).map((e) => e.href);
  const firstSetting = (lang, q) => find(E[lang], q).find((e) => e.kind === 'setting').href;
  assert.strictEqual(firstSetting('de', 'Ladestand Batterie'), '/recording#energy-screen');
  assert.strictEqual(firstSetting('de', 'Auto'), '/tariffs#c-car');
  assert.ok(hrefsOf('de', 'Tarif').includes('/tariffs#c-tariffs') && hrefsOf('de', 'Tarif').includes('/tariffs'));
  assert.ok(hrefsOf('de', 'Einspeisung').includes('/tariffs#c-tariffs'));
  assert.ok(hrefsOf('de', 'Wallbox').includes('/sigenergy') && hrefsOf('de', 'Wallbox').includes('/tariffs#c-car'));
  assert.ok(hrefsOf('de', 'Abrechnung').includes('/tariffs#c-billing'));
  assert.ok(hrefsOf('de', 'Import alte Daten').includes('/tariffs#c-import'));
  assert.ok(hrefsOf('en', 'battery charge').includes('/recording#energy-screen'));
  assert.ok(hrefsOf('en', 'car').includes('/tariffs#c-car'));
  assert.ok(hrefsOf('en', 'feed-in').includes('/tariffs#c-tariffs'));
  assert.deepStrictEqual(hrefsOf('de', 'ZAHLER'), hrefsOf('de', 'zähler'));
  assert.ok(find(E.de, 'Auto').length <= 8);
  for (const lang of ['de', 'en']) for (const k of Object.keys(cats[lang]).filter((k) => /^help\..+\.keywords$/.test(k))) assert.ok(INDEX[k.slice(5, -9)], `${lang} ${k}`);
  for (const k of ['search', 'searchPlaceholder', 'searchResults', 'searchPages', 'searchSettings', 'searchNone']) assert.notStrictEqual(cats.de[`shell.${k}`], cats.en[`shell.${k}`], k);

  const html = shell({ title: 'X', active: '/rules' });
  for (const s of ['id="ac-search"', 'role="combobox"', 'aria-controls="ac-search-list"', 'aria-expanded="false"', 'role="listbox"']) assert.ok(html.includes(s), s);
  assert.ok(!shell({ title: 'X', nav: false }).includes('id="ac-search"'));
  for (const f of ['search.mjs', 'search-model.mjs']) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const bad of ['fetch(', '/api/', 'innerHTML']) assert.ok(!src.includes(bad), `${f} ${bad}`);
  }
  assert.ok(fs.readFileSync(path.join(dir, 'shell.mjs'), 'utf8').includes("import './search.mjs'"));
  console.log('admin-search: ok');
})();
