'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { rulesPage } = require('../lib/web/rulesPage');
const { esc } = require('../lib/web/adminShell');
const i18n = require('../lib/core/i18n');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const store = new RuleStore({ db, bus });
  const variables = new Variables({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  store.save({ name: '<script>alert(1)</script>', enabled: true, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [] }] });
  variables.save({ id: 'v1', name: '<b>Var</b>', type: 'string', value: '"x"' });
  const server = createAdminServer({ registry, bus, getStatus: () => ({ entities: 0 }), arbiter, auth: createAuth({ db }), captureFile: null, routes: [], ruleStore: store, variables });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: p }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
  const page = await get('/rules');
  assert.strictEqual(page.status, 200);
  assert.ok(page.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'rule name escaped');
  assert.ok(!page.body.includes('<script>alert(1)'), 'no raw rule name');
  assert.ok(page.body.includes('&lt;b&gt;Var&lt;/b&gt;'), 'variable name escaped');
  assert.ok(page.body.includes('role="switch"') && page.body.includes('aria-pressed="true"'));
  assert.ok((await get('/')).body.includes('href="/rules"'), 'link from the device page');
  // shell: tabs, module script, no inline script or handlers
  for (const x of ['role="tablist"', 'role="tab"', 'role="tabpanel"', 'aria-selected="true"', 'id="json"', 'id="form"', 'id="sim"', 'id="errors" role="alert"', 'id="viewtabs"', 'aria-controls="view-sim"', 'id="view-log"', 'data-port="0"']) assert.ok(page.body.includes(x), x);
  // the two pinned English literals ('Select a rule or create a new one', 'Back to editor') are catalogue lookups now: the page is German by default
  for (const k of ['rules.ui.pickOrNew', 'rules.ui.backEditor', 'rules.ui.tab.list', 'rules.ui.tab.editor', 'rules.ui.tab.sim', 'rules.ui.tab.log', 'rules.ui.newRule', 'rules.ui.save', 'rules.ui.runNow', 'rules.ui.simulate', 'rules.ui.delete', 'rules.ui.dup']) assert.ok(page.body.includes(esc(i18n.t('de', k))), `de ${k}`);
  assert.ok(['Regeln', 'Editor', 'Simulator', 'Protokoll', 'Neue Regel', 'Speichern', 'Löschen', 'Duplizieren', 'Jetzt ausführen', 'Simulieren', 'Alte Regeln importieren'].every((w) => page.body.includes(w)), 'plain German in the default render');
  assert.ok(!page.body.includes('Select a rule') && !page.body.includes('Save rule'), 'no English left in the German page');
  assert.ok(/href="\/panels\?addRule=[^"]+"/.test(page.body) && page.body.includes(esc(i18n.t('de', 'rules.ui.toApp'))), 'row link: put the rule into the app');
  assert.ok(page.body.includes('<script type="module" src="/static/rules-editor.mjs"></script>'));
  assert.ok(!/<script(?![^>]*\ssrc=)/.test(page.body), 'no inline script');
  assert.ok(!/\son[a-z]+\s*=/i.test(page.body), 'no inline handlers');
  const mod = await get('/static/rules-editor.mjs');
  assert.ok(mod.status === 200 && mod.body.includes("from './rules-model.mjs'") && !/innerHTML/.test(mod.body), 'the editor never uses innerHTML');
  // English render of the same page, and every card points at a help topic that exists
  const index = i18n.readModuleJson('help-index.mjs');
  const rules = store.list();
  const vars = variables.list();
  const de = rulesPage({ rules, variables: vars, lang: 'de' }, esc);
  const en = rulesPage({ rules, variables: vars, lang: 'en' }, esc);
  for (const k of ['rules.ui.pickOrNew', 'rules.ui.backEditor', 'rules.ui.tab.editor', 'rules.ui.tab.sim', 'rules.ui.importLegacy', 'rules.ui.runNow']) { assert.ok(en.includes(esc(i18n.t('en', k))), `en ${k}`); assert.notStrictEqual(i18n.t('de', k), i18n.t('en', k), k); }
  assert.ok(en.includes('Select a rule or create a new one') && en.includes('Back to editor') && !en.includes('Neue Regel') && !en.includes('Speichern'), 'English render');
  for (const [lang, html] of [['de', de], ['en', en]]) {
    const cards = html.split(/<section [^>]*class="card[ "]/).slice(1);
    assert.ok(cards.length >= 6, `${lang}: cards found`);
    for (const c of cards) { const m = /data-help="([^"]+)"/.exec(c.split('</section>')[0]); assert.ok(m && index[m[1]], `${lang}: card without a resolvable data-help: ${c.slice(0, 60)}`); }
  }
  // empty list: an example and a button
  const empty = rulesPage({ rules: [], variables: [], lang: 'de' }, esc);
  assert.ok(empty.includes('id="empty-new"') && empty.includes('Beispiel'), 'empty state has an example and a button');
  // the old-rules import hides under a fold but keeps its ids
  assert.ok(/<details class="ac-adv"><summary>Mehr<\/summary><button type="button" id="import-legacy">Alte Regeln importieren<\/button><input type="file" id="import-legacy-file"/.test(de), 'legacy import under a fold');
  // readable sizes: nothing in the page CSS below 13px
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../lib/web/rulesPage.js'), 'utf8');
  const sizes = [...src.matchAll(/font-size:\s*([\d.]+)px/g)].map((x) => parseFloat(x[1]));
  assert.ok(sizes.length > 10 && sizes.every((n) => n >= 13), `font sizes below 13px: ${sizes.filter((n) => n < 13)}`);
  if (rules.length > 1) {
    assert.ok(de.includes('id="rd-sort"') && de.includes('id="rd-dir"'), 'sort control');
    for (const k of ['position', 'name', 'lastFired', 'enabled', 'category']) assert.ok(de.includes(`<option value="${k}">`), `sort option ${k}`);
    assert.ok(/<tr data-id="[^"]*" data-name="[^"]*" data-cat="[^"]*" data-enabled="[01]" data-pos="\d*" data-fired="\d*">/.test(de), 'row data attributes');
    assert.ok(de.includes('>Sortieren nach</label><select id="rd-sort">') && en.includes('>Sort by</label><select id="rd-sort">'), 'sort label per language');
  }
  // category filter: only when some rule has a category; tag is styled by rd-cat
  {
    const mk = (cat) => [0, 1, 2].map((i) => ({ ...rules[0], id: `r${i}`, category: cat(i) }));
    const withCat = (lang) => rulesPage({ rules: mk((i) => (i === 0 ? 'Zeta <b>' : i === 1 ? 'Alpha' : '')), variables: vars, lang }, esc);
    const none = rulesPage({ rules: mk(() => ''), variables: vars, lang: 'de' }, esc);
    assert.ok(!none.includes('id="rd-cat"'), 'no category filter without categories');
    {
      const d = withCat('de'), e = withCat('en');
      assert.ok(d.includes('>Kategorie</label><select id="rd-cat"><option value="">Alle Kategorien</option><option value="Alpha">Alpha</option><option value="Zeta &lt;b&gt;">'), 'DE options sorted and escaped');
      assert.ok(d.includes('<option value="__none__">Ohne Kategorie</option>'), 'none option');
      assert.ok(e.includes('>Category</label><select id="rd-cat"><option value="">All categories</option>') && e.includes('>No category</option>'), 'EN labels');
      assert.ok(d.includes('<span class="rd-tag rd-cat">Alpha</span>'), 'rd-cat tag');
    }
    const all = rulesPage({ rules: [{ ...rules[0], category: 'Eins' }], variables: vars, lang: 'de' }, esc);
    assert.ok(all.includes('id="rd-cat"') && !all.includes('__none__'), 'no none option when every rule has a category');
  }
  // batch B: header actions, count, issue chip, fallback
  {
    const head = (h) => /<header class="ac-head ac-head-row">[\s\S]*?<\/header>/.exec(h)[0];
    assert.ok(head(de).includes('id="new"') && head(de).includes('id="import"') && !head(de).includes('class="lede"'), 'actions in the header, no lede');
    assert.ok(/id="rd-count"[^>]*>1 von 1</.test(de) && /id="rd-count"[^>]*>1 of 1</.test(en), 'count chip DE and EN');
    const one = (issues, lang) => rulesPage({ rules: [{ ...rules[0], issues }], variables: vars, lang }, esc);
    const d11 = one({ count: 11, code: 'open' }, 'de');
    assert.ok(d11.includes('11 offen') && d11.includes('statusdot broken'), 'open issues chip and broken dot');
    assert.ok(one({ count: 1, code: 'device' }, 'de').includes('Gerät fehlt') && one({ count: 1, code: 'device' }, 'en').includes('Device missing'), 'device chip');
    const full = { ...rules[0], branches: [{ actions: [{ type: 'notify', text: 'x' }] }], issues: { count: 0, code: '' } };
    assert.ok(!rulesPage({ rules: [full], variables: vars, lang: 'de' }, esc).includes('class="rd-inc'), 'no chip without issues');
    const noAct = rulesPage({ rules: [{ ...rules[0], branches: [{ actions: [] }] }], variables: vars, lang: 'de' }, esc);
    assert.ok(noAct.includes('Unvollständig: keine Aktion') && noAct.includes('statusdot broken'), 'fallback without issues data');
  }
  { // batch C: editor header with the one name input, overflow menu, no sticky bottom bar
    const { MAX } = require('../lib/rules/schema');
    const html = rulesPage({ rules: [], variables: vars, lang: 'de' }, esc);
    assert.strictEqual(html.split('id="f-name"').length - 1, 1, '#f-name appears exactly once');
    assert.ok(html.includes(`id="f-name" data-key="name" class="rd-hname" type="text" maxlength="${MAX.name}"`), 'name input carries the schema limit');
    assert.ok(!html.includes('rd-bar'), 'no .rd-bar markup or css');
    const menu = html.slice(html.indexOf('<details class="rd-menu"'), html.indexOf('</details>', html.indexOf('<details class="rd-menu"')));
    for (const id of ['run', 'dup', 'export', 'delete']) assert.ok(menu.includes(`id="${id}"`), `#${id} sits in the overflow menu`);
    assert.ok(html.includes('id="errors" role="alert"'), 'errors region kept');
    assert.ok(html.includes('id="rd-pchip"') && html.includes('id="rd-wchip"') && html.includes('class="rd-ibar"'), 'problem and note chips, issues bar');
    assert.ok(!html.includes('id="rd-warnings"') && html.includes('class="rd-sumfold"') && html.includes('class="rd-vars"'), 'folds replace the warnings list');
  }
  {
    const de = rulesPage({ rules: [], variables: [{ name: 'Anwesenheit', value: true }], lang: 'de' }, esc);
    const en = rulesPage({ rules: [], variables: [{ name: 'Anwesenheit', value: true }], lang: 'en' }, esc);
    for (const [lang, html] of [['de', de], ['en', en]]) {
      assert.ok(html.includes(esc(i18n.t(lang, 'rules.ui.varHelp'))), `${lang} variable help`);
      assert.ok(html.includes(`class="varchip" title="${esc(i18n.t(lang, 'rules.ui.varChipTip', { name: 'Anwesenheit', value: true }))}"`), `${lang} chip tooltip`);
    }
    assert.ok(i18n.t('de', 'rules.ui.varHelp').includes(i18n.t('de', 'rules.type.conditions.variable')) && i18n.t('en', 'rules.ui.varHelp').includes(i18n.t('en', 'rules.type.conditions.variable')), 'help names the real condition');
    assert.ok(i18n.t('de', 'rules.ui.varHelp').includes(i18n.t('de', 'rules.type.actions.variable')) && i18n.t('en', 'rules.ui.varHelp').includes(i18n.t('en', 'rules.type.actions.variable')), 'help names the real action');
  }
  server.close();
  console.log('rules-page-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
