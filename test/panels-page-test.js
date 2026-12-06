'use strict';
// /panels page: route and tile-filter helpers (pure), tab/master-detail markup, source guards. More markup checks follow with the tile/picker batch.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { esc } = require('../lib/web/adminShell');
const { panelsPage } = require('../lib/web/panelsPage');
const { ACTIONS_BY_CAP } = require('../lib/panels/store');
const i18n = require('../lib/core/i18n');

const web = (f) => path.join(__dirname, '../lib/web', f);

(async () => {
  const M = await import(pathToFileURL(web('admin-static/panels-model.mjs')).href);

  // parseRoute / routeHash
  assert.deepStrictEqual(M.parseRoute(''), { tab: 'pages', page: null, anchor: null });
  assert.deepStrictEqual(M.parseRoute('#tab=people'), { tab: 'people', page: null, anchor: null });
  assert.deepStrictEqual(M.parseRoute('#tab=pages&page=ab-12_x'), { tab: 'pages', page: 'ab-12_x', anchor: null });
  assert.deepStrictEqual(M.parseRoute('#panels-starter'), { tab: 'pages', page: null, anchor: 'panels-starter' });
  for (const junk of ['#tab=evil', '#tab=pages&page=a b', '#tab=pages&page=<script>', '#tab=people&page=x', '#"><img>', '#1abc', '#a'.padEnd(80, 'a'), undefined, null, 42]) {
    const r = M.parseRoute(junk);
    assert.ok(['pages', 'people'].includes(r.tab), String(junk));
    assert.ok(r.page === null || /^[\w-]+$/.test(r.page), String(junk));
    assert.ok(r.anchor === null || /^[A-Za-z][\w:.-]*$/.test(r.anchor), String(junk));
  }
  assert.strictEqual(M.parseRoute('#tab=people&page=x').page, null, 'page only on the pages tab');
  for (const r of [{ tab: 'pages', page: null }, { tab: 'pages', page: 'p-1' }, { tab: 'people', page: null }]) assert.deepStrictEqual({ ...M.parseRoute(M.routeHash(r)), anchor: undefined }, { ...r, anchor: undefined });
  assert.strictEqual(M.routeHash({ tab: 'pages', page: 'bad id' }), '#tab=pages');
  assert.strictEqual(M.routeHash({ tab: 'people', page: 'p' }), '#tab=people');
  assert.strictEqual(M.routeHash(), '#tab=pages');

  // tileKind / filterTiles
  const ents = new Map([
    ['s', { id: 's', capability: 'shutter', room: 'Küche', name: 'Rollo' }],
    ['l', { id: 'l', capability: 'dimmer', room: 'Bad', name: 'Spiegel' }],
    ['k', { id: 'k', capability: 'lock', room: 'Flur', name: 'Haustür' }],
  ]);
  const ent = (id, label) => ({ label, sub: '', link: { type: 'entity', entityId: id, action: 'toggle' } });
  const list = [ent('s', 'Rollo'), { label: 'Abend', link: { type: 'scene', ruleId: 'r' } }, ent('gone', 'Weg'), ent('l', 'Licht'), { label: 'Temp', link: { type: 'variable', varId: 'v' } }, ent('k', 'Tür')];
  assert.deepStrictEqual(list.map((t) => M.tileKind(t, ents.get(t.link.entityId))), ['shutter', 'scene', 'value', 'light', 'value', 'lock']);
  assert.strictEqual(M.tileKind({ link: { type: 'automation' } }), 'scene');
  const maps = { entities: ents };
  assert.deepStrictEqual(M.filterTiles(list, maps, {}).map((x) => x.i), [0, 1, 2, 3, 4, 5], 'no filter keeps everything');
  assert.deepStrictEqual(M.filterTiles(list, maps, { room: 'Bad' }).map((x) => x.i), [3], 'original index kept');
  assert.deepStrictEqual(M.filterTiles(list, maps, { kind: 'value' }).map((x) => x.i), [2, 4], 'missing entity does not throw');
  assert.deepStrictEqual(M.filterTiles(list, maps, { q: 'HAUS' }).map((x) => x.i), [5], 'search sees the entity name');
  assert.deepStrictEqual(M.filterTiles(list, maps, { kind: 'scene', room: 'Bad' }), [], 'scenes have no room');
  assert.deepStrictEqual(M.filterTiles(list, { entities: new Map() }, { q: 'weg' }).map((x) => x.i), [2]);
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  for (const k of M.TILE_KINDS) for (const l of ['de', 'en']) assert.ok(cats[l]['panels.kind.' + k], `${l} panels.kind.${k}`);
  for (const k of M.TILE_KINDS.slice(0, 5)) assert.ok(M.POOL_KINDS.includes(k));

  // new catalogue keys: DE != EN, same placeholders
  for (const k of ['panels.view.aria', 'panels.nTiles.one', 'panels.nTiles.other', 'panels.badge.dirty', 'panels.moreActions', 'panels.pageEarlier', 'panels.pageLater', 'panels.deletePage', 'panels.kind.scene', 'panels.kind.value']) {
    assert.ok(cats.de[k] && cats.en[k] && cats.de[k] !== cats.en[k], k);
    assert.deepStrictEqual(cats.de[k].match(/\{\w+\}/g), cats.en[k].match(/\{\w+\}/g), `${k} placeholders`);
  }

  // markup (batches 2-3), both languages
  const base = { entities: [{ id: 'e1', name: 'Lamp', room: '<b>Flur</b>', capability: 'switch' }], rules: [], variables: [], actions: ACTIONS_BY_CAP, userPort: 1 };
  for (const lang of ['de', 'en']) {
    const h = panelsPage({ ...base, lang, counts: { published: 0, draft: 0 }, starter: [{ name: 'Küche', counts: { lights: 1, shutters: 0, heating: 0, values: 0 } }] }, esc);
    assert.ok(!/role="tablist"|id="ptablist"|role="tab"|data-tab=/.test(h), `${lang} no tab strip on /panels`);
    assert.ok(/<div hidden role="tabpanel" id="panel-people"/.test(h) && /<div role="tabpanel" id="panel-pages"/.test(h), `${lang} /panels: pages shown, people hidden`);
    const hp = panelsPage({ ...base, lang, view: 'people', counts: { published: 0, draft: 0 }, starter: [] }, esc);
    assert.ok(/<div role="tabpanel" id="panel-people"/.test(hp) && hp.includes('id="users-card"') && /<div hidden role="tabpanel" id="panel-pages"/.test(hp) && !/role="tablist"|id="ptablist"/.test(hp), `${lang} /people: people shown, pages hidden`);
    const pages = h.slice(h.indexOf('id="panel-pages"'), h.indexOf('id="panel-people"'));
    const people = h.slice(h.indexOf('id="panel-people"'));
    for (const id of ['panels-starter', 'panels-card', 'editor', 'ptabs', 'newpanel', 'publishall', 'pname', 'pstate', 'pmenu', 'tvis', 'evis']) assert.ok(pages.includes(`id="${id}"`), `${lang} pages has ${id}`);
    for (const id of ['users-card', 'adduser']) assert.ok(people.includes(`id="${id}"`) && !pages.includes(`id="${id}"`), `${lang} people has ${id}`);
    for (const id of ['tvis', 'evis', 'pname', 'ptabs', 'pmenu', 'userapp']) assert.strictEqual(h.split(`id="${id}"`).length, 2, `${lang} exactly one #${id}`);
    for (const gone of ['id="close"', 'id="panels"', '<table id="panels"']) assert.ok(!h.includes(gone), `${lang} removed ${gone}`);
    // master/detail: chips live in the pages card, toolbar comes first, the card does not end in an .actions row
    const card = pages.slice(pages.indexOf('id="panels-card"'), pages.indexOf('id="editor"'));
    assert.ok(card.indexOf('id="newpanel"') < card.indexOf('id="panels-empty"') && card.indexOf('id="panels-empty"') < card.indexOf('id="ptabs"'), `${lang} toolbar on top`);
    assert.ok(/id="ptabs"[^>]*><\/div><\/section>\s*<section class="card" $/.test(card), `${lang} chips are the last child`);
    for (const id of ['pearlier', 'plater', 'pdelete']) assert.ok(pages.includes(`id="${id}"`), `${lang} menu ${id}`);
    assert.ok(/<header class="ac-head ac-head-row">[\s\S]*id="userapp"[\s\S]*<\/header>/.test(h), `${lang} open-app link in the header`);
    assert.ok(h.includes('&lt;b&gt;Flur&lt;/b&gt;') && !h.includes('<b>Flur</b>'), `${lang} room names escaped`);
    assert.ok(!/<script\b(?![^>]*(src=|type="application\/json"))/.test(h), `${lang} no inline script`);
    // batch 4: filter bar, picker drawer, sticky save bar, howto fold
    assert.ok(!h.includes('id="troom"'), `${lang} #troom removed`);
    const pk = h.slice(h.indexOf('id="picker"'), h.indexOf('id="errors"'));
    assert.ok(/<div id="picker"[^>]*\shidden/.test(h) && pk.includes('id="pool"') && pk.includes('id="pool-sec"') && pk.includes('id="addtile"'), `${lang} #picker hidden with pool and add form`);
    assert.strictEqual((h.match(/<div class="fsec pcard"/g) || []).length, 2, `${lang} two picker cards`);
    assert.ok(pk.indexOf('id="pool-sec"') < pk.indexOf('id="pool"') && pk.indexOf('id="pool"') < pk.lastIndexOf('<div class="fsec pcard"') && pk.lastIndexOf('<div class="fsec pcard"') < pk.indexOf('id="addtile"'), `${lang} picker card order`);
    assert.ok(!pk.includes(' style="'), `${lang} no style attr in picker`);
    assert.ok(/id="pickopen" aria-controls="picker" aria-expanded="false"/.test(h), `${lang} #pickopen`);
    for (const id of ['tfq', 'tfroom', 'tfkind', 'tcount', 'ttool']) assert.ok(h.includes(`id="${id}"`), `${lang} #${id}`);
    assert.ok(/<div id="ttool"[^>]*\shidden/.test(h), `${lang} #ttool hidden`);
    assert.ok(/<\/label><input id="tfq"/.test(h), `${lang} no space between label and input`);
    assert.ok(/<button type="button" id="publish" class="primary">/.test(h), `${lang} #publish primary`);
    assert.ok(!/<fieldset(?:(?!<\/fieldset>)[\s\S])*id="publish"/.test(h), `${lang} #publish not in a fieldset`);
    assert.ok(/class="actions savebar"/.test(h), `${lang} save bar`);
    assert.ok(h.indexOf('class="ac-adv"') < h.indexOf('id="tvis"') && h.indexOf('id="ppreview"') < h.lastIndexOf('class="ac-adv"'), `${lang} howto fold after the preview`);
    assert.ok(!h.includes(i18n.t(lang, 'panels.dndHint').slice(0, 20)) || h.indexOf(i18n.t(lang, 'panels.dndHint').slice(0, 20)) > h.indexOf('id="ppreview"'), `${lang} dnd hint inside the fold`);
    const room = panelsPage({ ...base, entities: [{ id: 'e1', name: 'Lamp', room: '<img src=x>', capability: 'switch' }], lang, counts: { published: 0, draft: 0 }, starter: [] }, esc);
    assert.ok(!room.includes('<img src=x>') && /<select id="tfroom">[^]*&lt;img src=x&gt;/.test(room), `${lang} #tfroom escaped`);
    assert.ok(/class: 'row-actions'/.test(fs.readFileSync(web('admin-static/panels.mjs'), 'utf8')) && h.includes('data-help="panels.people"'), `${lang} people tab`);
  }
  // /people view: same page, no tablist, pages panel hidden, own nav item
  {
    const v = {};
    for (const lang of ['de', 'en']) {
      const h = panelsPage({ ...base, lang, view: 'people', counts: { published: 0, draft: 0 }, starter: [] }, esc);
      v[lang] = h;
      assert.ok(!h.includes('role="tablist"'), `${lang} people: no tablist`);
      assert.ok(/<div hidden role="tabpanel" id="panel-pages"/.test(h), `${lang} people: pages panel hidden`);
      assert.strictEqual(h.split('id="users-card"').length, 2, `${lang} people: users-card exactly once`);
      assert.ok(/aria-current="page"[^>]*href="\/people"|href="\/people"[^>]*aria-current="page"/.test(h), `${lang} people: nav current`);
      assert.ok(h.includes('/static/panels.mjs') && h.includes('id="userapp"'), `${lang} people: script and app link`);
      assert.ok(h.includes(i18n.t(lang, 'people.lede')), `${lang} people: lede`);
    }
    assert.notStrictEqual(i18n.t('de', 'people.title'), i18n.t('en', 'people.title'));
    assert.notStrictEqual(v.de, v.en);
  }
  {
    const cats2 = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
    for (const k of ['panels.filter.q', 'panels.filter.room', 'panels.filter.kind', 'panels.filter.count', 'panels.filter.none', 'panels.filter.noMove', 'panels.picker.open', 'panels.picker.close', 'panels.howto', 'panels.publishHint', 'panels.publishHintNew', 'help.panels.people.title', 'help.panels.people.short', 'help.panels.people.long']) {
      assert.ok(cats2.de[k] && cats2.en[k] && cats2.de[k] !== cats2.en[k], k);
      assert.deepStrictEqual(cats2.de[k].match(/\{\w+\}/g), cats2.en[k].match(/\{\w+\}/g), `${k} placeholders`);
    }
    for (const l of ['de', 'en']) assert.ok(!('panels.saveHint' in cats2[l]) && !('panels.close' in cats2[l]), `${l} unused keys removed`);
  }
  assert.ok(panelsPage({ ...base, counts: { published: 0, draft: 0 }, starter: [] }, esc).includes('Personen'));

  {
    const css = fs.readFileSync(web('admin-static/admin.css'), 'utf8');
    const m = css.match(/\.ac-main \.tlist\.pool \{[^}]*\}/);
    assert.ok(m, 'pool css rule');
    for (const s of ['max-height', 'overflow-y:auto', 'border:1px solid var(--line2)', 'border-radius', 'padding']) assert.ok(m[0].includes(s), 'pool css ' + s);
    assert.ok(css.includes('#picker .pcard {') && css.includes('.tlist.pool .padd {'), 'picker card and add button css');
    const src = fs.readFileSync(web('admin-static/panels.mjs'), 'utf8');
    const rp = src.slice(src.indexOf('function renderPool('));
    const fn = rp.slice(0, rp.indexOf('\n}\n'));
    for (const s of ["t('panels.addRow'", "t('panels.addLabel'", "class: 'padd'", 'addEntity(', "querySelector('.padd')"]) assert.ok(fn.includes(s), 'renderPool ' + s);
    assert.ok(fn.includes('.focus()') && !fn.includes('buildTile('), 'renderPool focus, no buildTile');
    const cs = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
    assert.ok(cs.de['panels.addRow'] && cs.en['panels.addRow'] && cs.de['panels.addRow'] !== cs.en['panels.addRow'], 'panels.addRow DE != EN');
  }

  // source guards
  const code = fs.readFileSync(web('admin-static/panels.mjs'), 'utf8');
  assert.ok(!/\.innerHTML|outerHTML|eval\(/.test(code), 'no innerHTML');
  assert.strictEqual((code.match(/'\/publish'/g) || []).length, 1, 'one publish call site');
  const pubAt = code.indexOf("$('#publish').addEventListener('click'");
  assert.ok(pubAt > -1 && code.indexOf("'/publish'") > pubAt && code.indexOf("'/publish'") < code.indexOf("$('#unpublish').addEventListener"), 'publish only in the #publish handler');
  assert.strictEqual((code.match(/\/panels\/publish-all/g) || []).length, 1, 'one publish-all call site');
  assert.ok(code.indexOf('/panels/publish-all') > code.indexOf("$('#publishall')"), 'publish-all only in the #publishall handler');
  assert.strictEqual((code.match(/\/api\/v1\/locks\/passkey/g) || []).length, 1);
  assert.ok(code.indexOf('/api/v1/locks/passkey') > code.indexOf("$('#epasskeyon').addEventListener('change'"), 'passkey only in the #epasskeyon handler');
  for (const m of code.matchAll(/querySelector(All)?\(([^)]*)\)/g)) assert.ok(!/hash/.test(m[2]), 'selector built from the hash: ' + m[0]);
  assert.ok(/getElementById\(r\.anchor\)/.test(code));
  // switching pages (edit/applyRoute/showTab) never publishes
  for (const fn of ['function edit(', 'function applyRoute(', 'function showTab(', 'function deselect(']) {
    const at = code.indexOf(fn);
    assert.ok(at > -1 && !/api\(|\/publish/.test(code.slice(at, code.indexOf('\n}\n', at))), fn + ' must not publish');
  }

  console.log('panels-page: ok');
})().catch((e) => { console.error(e); process.exit(1); });
