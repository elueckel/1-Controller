'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const model = require('../lib/panels/model');
const { validatePanel, ACTIONS_BY_CAP } = require('../lib/panels/store');
const { starterPanels } = require('../lib/panels/starter');

const file = path.join(__dirname, '../lib/web/admin-static/panels-model.mjs');
const imp = (p) => import(pathToFileURL(p).href);

(async () => {
  const M = await imp(file);
  const vm = await imp(path.join(__dirname, '../lib/web/app/vm.mjs'));
  const registry = new Registry({ db: openDb(':memory:'), bus: new EventEmitter() });
  const it = (d, f, capability, name) => ({ deviceId: d, channelIndex: 1, field: f, capability, name, room: 'Room', value: false });
  const caps = ['switch', 'dimmer', 'colour', 'shutter', 'setpoint', 'temperature', 'humidity', 'appliance'];
  registry.sync('hm', [...caps.map((c, i) => it('D' + i, 'f' + i, c, 'N-' + c)), it('K1', 'lock', 'lock', 'Door'), it('C1', 'c', 'contact', 'Win')]);
  const ent = (cap) => registry.list().find((e) => e.capability === cap);

  // 1 kindOf parity
  const links = [{ type: 'scene' }, { type: 'fixed' }, { type: 'variable' }, { type: 'automation' }, { type: 'entity', action: 'toggle' }, { type: 'entity', action: 'level' }, { type: 'entity', action: 'setpoint' }, { type: 'entity', action: 'none' }, { type: 'entity' }, { type: 'spacer' }];
  for (const l of links) assert.strictEqual(M.kindOf(l), model.kindOf(l), JSON.stringify(l));

  // 2 canSee parity
  for (const r of ['guest', 'user', 'admin', 'nobody']) for (const v of ['everyone', 'household', 'admins', 'bogus']) assert.strictEqual(M.canSee(r, v), model.canSee(r, v), r + v);

  // 3 spanFor parity (vm.mjs is importable in node)
  for (let n = 1; n <= 5; n++) for (let i = 0; i < n; i++) for (const c of [2, 3]) assert.strictEqual(M.spanFor(i, n, c), vm.spanFor(i, n, c));

  // 4 defaultsFor vs starterPanels
  const starter = starterPanels(registry, {})[0];
  for (const cap of caps) {
    const e = ent(cap);
    const t = [...starter.values, ...starter.tiles].find((x) => x.link.entityId === e.id);
    const d = M.defaultsFor({ type: 'entity', capability: cap, name: e.name }, ACTIONS_BY_CAP);
    assert.deepStrictEqual([d.place, d.icon, d.action, d.visibleTo], [starter.tiles.includes(t) ? 'tiles' : 'values', t.icon, t.link.action, t.visibleTo], cap);
  }
  const lk = M.defaultsFor({ type: 'entity', capability: 'lock', name: 'Door' }, ACTIONS_BY_CAP);
  assert.deepStrictEqual([lk.icon, lk.action, lk.visibleTo, lk.place], ['lock', 'none', 'household', 'tiles']);
  const ct = M.defaultsFor({ type: 'entity', capability: 'contact', name: 'Win' }, ACTIONS_BY_CAP);
  assert.deepStrictEqual([ct.place, ct.icon, ct.action], ['values', 'value', 'none']);
  const sc = M.defaultsFor({ type: 'scene', name: 'S' }, ACTIONS_BY_CAP);
  assert.deepStrictEqual([sc.place, sc.icon], ['tiles', 'scene']);
  assert.strictEqual(M.defaultsFor({ type: 'variable', name: 'V' }).place, 'values');
  assert.strictEqual(M.defaultsFor({ type: 'entity', capability: 'power', name: 'P' }, {}).icon, 'power');

  // 5 deny parity with the server
  const rules = new Map([
    ['rUnlock', { name: 'Open', unlocks: true, branches: [{ actions: [{ type: 'lock', targetLockState: 'UNLOCKED' }] }] }],
    ['rPlain', { name: 'Plain', unlocks: false, branches: [{ actions: [{ type: 'switch' }] }] }],
  ]);
  const deps = { registry, ruleStore: { get: (id) => rules.get(id) }, variables: { get: () => ({}) } };
  const errs = (link) => validatePanel({ name: 'P', rooms: [], values: [], tiles: [{ label: 'x', icon: 'value', visibleTo: 'everyone', link }] }, deps, { strict: true }).errors.map((e) => e.code);
  const lock = ent('lock');
  const sw = ent('switch');
  const cases = [
    [{ type: 'entity', entityId: lock.id, action: 'toggle' }, lock, undefined, 'lockVisibility'],
    [{ type: 'fixed', entityId: lock.id, value: 'LOCKED' }, lock, undefined, 'lockVisibility'],
    [{ type: 'scene', ruleId: 'rUnlock' }, undefined, rules.get('rUnlock'), 'sceneUnlockVisibility'],
    [{ type: 'automation', ruleId: 'rPlain' }, undefined, rules.get('rPlain'), 'automationVisibility'],
  ];
  for (const [link, e, r, code] of cases) { assert.strictEqual(M.guestBlocked(link, e, r), true, code); assert.ok(errs(link).includes(code), code); }
  for (const [link, e, r] of [[{ type: 'entity', entityId: sw.id, action: 'toggle' }, sw, undefined], [{ type: 'scene', ruleId: 'rPlain' }, undefined, rules.get('rPlain')]]) {
    assert.strictEqual(M.guestBlocked(link, e, r), false);
    assert.ok(!errs(link).some((c) => /Visibility/.test(c)), JSON.stringify(errs(link)));
  }

  // 6 previewVM
  const maps = { entities: new Map([[lock.id, lock], [sw.id, sw], [ent('temperature').id, ent('temperature')], [ent('humidity').id, ent('humidity')]]), rules, variables: new Map([['vid', { name: 'Var' }]]) };
  const T = (label, visibleTo, link, icon = 'value') => ({ label, icon, visibleTo, link });
  const draft = {
    name: 'Page',
    values: [T('V1', 'everyone', { type: 'variable', varId: 'vid' }), T('V2', 'household', { type: 'entity', entityId: ent('temperature').id, action: 'none' }), T('VAdm', 'admins', { type: 'entity', entityId: ent('humidity').id, action: 'none' })],
    tiles: [T('Lamp', 'household', { type: 'entity', entityId: sw.id, action: 'toggle' }, 'light'), T('Door', 'everyone', { type: 'entity', entityId: lock.id, action: 'toggle' }, 'lock'),
      T('Open', 'everyone', { type: 'scene', ruleId: 'rUnlock' }, 'scene'), T('Auto', 'everyone', { type: 'automation', ruleId: 'rPlain' }, 'scene'),
      T('Plain', 'everyone', { type: 'scene', ruleId: 'rPlain' }, 'scene'), T('AdmOnly', 'admins', { type: 'entity', entityId: sw.id, action: 'toggle' }, 'light')],
  };
  const t = (k) => k;
  const g = M.previewVM(draft, maps, 'guest', t);
  assert.deepStrictEqual(g.tiles.map((x) => x.label), ['Plain']);
  assert.deepStrictEqual([g.hero.label, g.pills.length], ['V1', 0]);
  const u = M.previewVM(draft, maps, 'user', t);
  assert.deepStrictEqual(u.tiles.map((x) => x.label), ['Lamp', 'Door', 'Open', 'Auto', 'Plain']);
  assert.deepStrictEqual([u.hero.label, u.pills.map((x) => x.label)], ['V1', ['V2']]);
  assert.strictEqual(u.tiles[4].span, 2); // 5 tiles, last stretches
  assert.strictEqual(u.tiles[2].state, 'app.tile.runScene');
  const a = M.previewVM(draft, maps, 'admin', t);
  assert.deepStrictEqual(a.pills.map((x) => x.label), ['V2', 'VAdm']);
  assert.strictEqual(a.tiles.length, 6);
  assert.strictEqual(a.tiles[5].i, 5);
  assert.strictEqual(M.previewVM({ name: 'E', values: [], tiles: [] }, maps, 'user', t).empty, true);
  for (const v of [g, u, a]) { const s = JSON.stringify(v); for (const id of [lock.id, sw.id, 'rUnlock', 'rPlain', 'vid']) assert.ok(!s.includes(id), id); }

  // 7 moveTo
  const src = ['a', 'b', 'c'];
  assert.deepStrictEqual(M.moveTo(src, 0, 2), ['b', 'c', 'a']);
  assert.deepStrictEqual(src, ['a', 'b', 'c']);
  assert.strictEqual(M.moveTo(src, 0, 3), src);
  assert.strictEqual(M.moveTo(src, -1, 1), src);

  // 8 duplicate regression: same channel name, temperature vs humidity
  const m2 = { entities: new Map([['e1', { name: 'Wall', capability: 'temperature' }], ['e2', { name: 'Wall', capability: 'humidity' }]]) };
  const d = (id) => M.describe({ label: 'Wall', link: { type: 'entity', entityId: id, action: 'none' } }, m2, t);
  assert.notStrictEqual(d('e1'), d('e2'));
  assert.ok(d('e1').includes('cap.temperature') && d('e2').includes('cap.humidity'));

  // 9 source check
  const src9 = fs.readFileSync(file, 'utf8');
  for (const bad of ['fetch(', 'api(', 'data-act']) assert.ok(!src9.includes(bad), bad);

  // 10 page markup (editor redesign)
  {
    const { esc } = require('../lib/web/adminShell');
    const { panelsPage } = require('../lib/web/panelsPage');
    const ents = [{ id: 'e1', name: 'Lamp', room: '0 Flur', capability: 'switch' }];
    const de = panelsPage({ entities: ents, rules: [], variables: [], actions: ACTIONS_BY_CAP, userPort: 1 }, esc);
    const en = panelsPage({ entities: ents, rules: [], variables: [], actions: ACTIONS_BY_CAP, userPort: 1, lang: 'en' }, esc);
    for (const bad of ['id="prooms"', 'id="tlink"']) assert.ok(!de.includes(bad), bad);
    assert.ok(!/<select[^>]*\smultiple/.test(de), 'no multi-select');
    assert.ok(de.includes('src="/static/panels.mjs"'));
    for (const m of de.matchAll(/<script\b([^>]*)>/g)) assert.ok(/src=/.test(m[1]) || /type="application\/json"/.test(m[1]), 'inline script: ' + m[0]);
    assert.ok(/id="ppreview"[^>]*aria-hidden="true"|aria-hidden="true"[^>]*id="ppreview"/.test(de));
    assert.ok(de.indexOf('class="ac-adv"') > -1 && de.indexOf('class="ac-adv"') < de.indexOf('id="tvis"'));
    assert.ok(Array.isArray(JSON.parse(de.match(/id="data">([\s\S]*?)<\/script>/)[1]).entities));
    assert.ok(de.includes('data-room="0 Flur" aria-pressed="false"') && de.includes('data-room="" aria-pressed="true"'));
    assert.ok(en.includes('More options'));
    assert.ok(!fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/panels.mjs'), 'utf8').includes('innerHTML'));
  }


  // 11 builder helpers: pool, drop, move target, tile edit limits
  {
    const E = (id, capability, room, name) => ({ id, capability, room, name: name || id });
    const pool = [E('a', 'shutter', 'Wohn', 'Rollladen Terrasse'), E('b', 'setpoint', 'Wohn'), E('c', 'dimmer', 'Kueche', 'Deckenlicht'), E('d', 'temperature', 'Kueche'), E('k', 'lock', 'Flur', 'Haustuer')];
    assert.deepStrictEqual(pool.map(M.poolKind), ['shutter', 'heating', 'light', 'sensor', 'lock']);
    assert.deepStrictEqual(M.filterPool(pool, { room: 'Kueche' }).map((e) => e.id), ['c', 'd']);
    assert.deepStrictEqual(M.filterPool(pool, { kind: 'light', q: 'DECKEN' }).map((e) => e.id), ['c']);
    assert.strictEqual(M.filterPool(pool, { q: 'nothing' }).length, 0);
    for (const e of pool) assert.ok(M.POOL_KINDS.includes(M.poolKind(e)));
    assert.ok(/POOL_KINDS = \['shutter', 'heating', 'light', 'sensor', 'lock'\]/.test(fs.readFileSync(path.join(__dirname, '../lib/web/panelsPage.js'), 'utf8')), 'page chips mirror POOL_KINDS');

    const d0 = { name: 'P', values: [], tiles: [{ label: 'x' }, { label: 'y' }] };
    const d1 = M.dropInto(d0, 'tiles', 1, { label: 'n' });
    assert.deepStrictEqual(d1.tiles.map((x) => x.label), ['x', 'n', 'y']);
    assert.strictEqual(d0.tiles.length, 2, 'input untouched');
    assert.deepStrictEqual(M.dropInto(d0, 'tiles', undefined, { label: 'e' }).tiles.map((x) => x.label), ['x', 'y', 'e']);
    assert.deepStrictEqual(M.dropInto(d0, 'tiles', 99, { label: 'e' }).tiles.length, 3);
    assert.strictEqual(M.dropInto(d0, 'nope', 0, {}), null);
    assert.strictEqual(M.dropInto({ values: [], tiles: new Array(M.MAX_TILES).fill({}) }, 'tiles', 0, {}), null, 'page full');
    assert.strictEqual(M.MAX_TILES, require('../lib/panels/store').MAX_TILES);
    assert.strictEqual(M.MAX_EXTRA, require('../lib/panels/store').MAX_EXTRA);
    assert.strictEqual(M.MAX_PRESETS, require('../lib/panels/store').MAX_PRESETS);
    assert.strictEqual(M.LABEL_MAX, require('../lib/panels/store').LABEL_MAX);
    assert.deepStrictEqual(M.SHOW_ATTRS, require('../lib/panels/store').SHOW_ATTRS);

    assert.deepStrictEqual(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'x'].map((k) => M.moveTarget(1, 3, k)), [0, 2, 0, 2, -1]);
    assert.strictEqual(M.moveTarget(0, 3, 'ArrowUp'), -1);
    assert.strictEqual(M.moveTarget(2, 3, 'ArrowDown'), -1);
    assert.deepStrictEqual(M.pageTargets([{ id: '1', name: 'A', published: null }, { id: '2', name: 'B', published: {} }], '1'), [{ id: '2', name: 'B', live: true }]);

    // new tiles: shutter default is updown plus one 80 % preset (tiles only); values are show-only; a lock never gets an action
    const sh = M.tileForEntity(pool[0], 'tiles', ACTIONS_BY_CAP, 'Heat');
    assert.deepStrictEqual(sh.shutter, { updown: true, presets: [{ label: 'Heat', pct: 80 }] });
    assert.strictEqual(M.tileForEntity(pool[0], 'values', ACTIONS_BY_CAP, 'Heat').shutter, undefined);
    assert.strictEqual(M.tileForEntity(pool[2], 'values', ACTIONS_BY_CAP, 'Heat').link.action, 'none');
    assert.strictEqual(M.tileForEntity(pool[4], 'tiles', ACTIONS_BY_CAP, 'Heat').link.action, 'none');
    assert.strictEqual(M.tileForEntity(pool[4], 'tiles', ACTIONS_BY_CAP, 'Heat').visibleTo, 'household');

    // pre-ticked extras: power only with a power sibling (hasPower), humidity only with hasHumidity; grid tiles only; never a lock
    const sw = { id: 'x1', name: 'Plug', capability: 'switch', hasPower: true };
    assert.deepStrictEqual(M.tileForEntity(sw, 'tiles', ACTIONS_BY_CAP, 'x').show, { extra: [{ attr: 'power' }] });
    assert.strictEqual(M.tileForEntity({ ...sw, hasPower: false }, 'tiles', ACTIONS_BY_CAP, 'x').show, undefined);
    assert.strictEqual(M.tileForEntity({ id: 'x2', name: 'Plug', capability: 'switch' }, 'tiles', ACTIONS_BY_CAP, 'x').show, undefined);
    assert.strictEqual(M.tileForEntity(sw, 'values', ACTIONS_BY_CAP, 'x').show, undefined, 'values list: no show');
    assert.strictEqual(M.tileForEntity({ id: 'x3', name: 'Door', capability: 'lock', hasPower: true }, 'tiles', ACTIONS_BY_CAP, 'x').show, undefined, 'lock: no show');
    const th = { id: 'x4', name: 'Heat', capability: 'setpoint', hasHumidity: true };
    assert.deepStrictEqual(M.tileForEntity(th, 'tiles', ACTIONS_BY_CAP, 'x').show, { extra: [{ attr: 'humidity' }] });
    assert.strictEqual(M.tileForEntity({ ...th, hasHumidity: false }, 'tiles', ACTIONS_BY_CAP, 'x').show, undefined);
    assert.strictEqual(M.tileForEntity(th, 'values', ACTIONS_BY_CAP, 'x').show, undefined);
    assert.deepStrictEqual(M.withPowerExtra({ link: { type: 'entity' } }, sw, 'tiles').show, { extra: [{ attr: 'power' }] });
    assert.strictEqual(M.withPowerExtra({ link: { type: 'variable' } }, sw, 'tiles').show, undefined, 'only entity links');

    // edit sections: grid tiles only; tilt attr needs hasTilt; lock/button never an extra entity
    const sT = { link: { type: 'entity', entityId: 'a', action: 'level' } };
    assert.deepStrictEqual([M.editSections(sT, 'tiles', { capability: 'shutter' }).shutter, M.editSections(sT, 'values', { capability: 'shutter' }).shutter], [true, false]);
    assert.deepStrictEqual(M.editSections(sT, 'tiles', { capability: 'shutter' }).attrs, []);
    assert.deepStrictEqual(M.editSections(sT, 'tiles', { capability: 'shutter', hasTilt: true }).attrs, ['tilt']);
    assert.deepStrictEqual(M.editSections(sT, 'tiles', { capability: 'switch', hasPower: true }).attrs, ['power']);
    assert.deepStrictEqual(M.editSections(sT, 'tiles', { capability: 'switch' }).attrs, []);
    assert.strictEqual(M.editSections({ link: { type: 'entity', entityId: 'b', action: 'setpoint' } }, 'tiles', { capability: 'setpoint' }).primary, true);
    assert.strictEqual(M.editSections({ link: { type: 'scene', ruleId: 'r' } }, 'tiles', undefined).show, false);
    assert.deepStrictEqual(M.extraEntities([...pool, E('btn', 'button')], 'd').map((e) => e.id), ['a', 'b', 'c']);

    let show = null;
    for (const a of ['humidity', 'valve', 'window']) show = M.setExtraAttr(show, a, true);
    assert.strictEqual(M.setExtraAttr(show, 'mode', true), null, 'fourth extra refused');
    assert.strictEqual(M.addExtraEntity(show, 'd'), null);
    assert.strictEqual(M.setExtraAttr(show, 'valve', true).extra.length, 3, 'same attr again is not a fourth');
    assert.strictEqual(M.dropExtra(M.setExtraAttr(null, 'valve', true), 0), undefined, 'empty show disappears');
    assert.strictEqual(M.setPrimary(null, true).primary, 'actual');
    assert.strictEqual(M.setPrimary(M.setPrimary(null, true), false), undefined);

    // a cleaned tile passes the server validator (lenient and shape rules) and a bad one is refused client-side
    const good = M.cleanTile({ label: ' L ', icon: 'blind', visibleTo: 'household', link: { type: 'entity', entityId: ent('shutter').id, action: 'level' }, shutter: { updown: true, presets: [{ label: ' Heat ', pct: 80.4, tilt: 0.5 }, { label: 'B', pct: 140 }] }, show: { extra: [] } });
    assert.strictEqual(good.ok, true);
    assert.deepStrictEqual(good.tile.shutter.presets.map((q) => [q.label, q.pct]), [['Heat', 80], ['B', 100]]);
    assert.strictEqual(good.tile.show, undefined);
    const v = validatePanel({ name: 'P', tiles: [good.tile] }, { registry, ruleStore: { get: () => null }, variables: { get: () => null } });
    assert.strictEqual(v.ok, true, JSON.stringify(v.errors));
    assert.strictEqual(M.cleanTile({ label: 'L', shutter: { updown: true, presets: [{ label: '', pct: 5 }] } }).ok, false);
    assert.strictEqual(M.cleanTile({ label: 'L', shutter: { updown: true, presets: [{ label: 'x'.repeat(21), pct: 5 }] } }).ok, false);
    assert.strictEqual(M.cleanTile({ label: '  ' }).ok, false);
    // latch only survives on an entity toggle tile
    const lat = (link, extra = {}) => M.cleanTile({ label: 'L', link, latch: true, ...extra }).tile.latch;
    assert.strictEqual(lat({ type: 'entity', entityId: 'L', action: 'toggle' }), true);
    for (const link of [{ type: 'entity', entityId: 'L', action: 'none' }, { type: 'fixed', entityId: 'L', value: 'UNLOCKED' }, { type: 'scene', ruleId: 'r' }]) assert.strictEqual(lat(link), undefined);
    assert.strictEqual(lat({ type: 'entity', entityId: 'L', action: 'toggle' }, { latch: 'true' }), undefined);
    assert.strictEqual(M.moveAcross({ name: 'p', rooms: [], values: [], tiles: [{ label: 'Door', sub: '', icon: 'lock', visibleTo: 'household', latch: true, link: { type: 'entity', entityId: 'L', action: 'toggle' } }] }, 'tiles', 0, { entities: new Map(), rules: new Map() }).draft.values[0].latch, undefined, 'moving to values drops latch');
    assert.ok(require('node:fs').readFileSync(require('node:path').join(__dirname, '../lib/web/panelsPage.js'), 'utf8').includes('id="elatchon"'), '#elatchon in the editor markup');

    // previewVM: shutter buttons and extras, no ids
    const pm = { entities: new Map([[ent('shutter').id, ent('shutter')], [ent('temperature').id, { ...ent('temperature'), name: 'Aussen' }]]), rules: new Map() };
    const pd = { name: 'P', values: [], tiles: [{ label: 'R', icon: 'blind', visibleTo: 'household', link: { type: 'entity', entityId: ent('shutter').id, action: 'level' }, shutter: { updown: true, presets: [{ label: 'Heat', pct: 80 }] }, show: { primary: 'actual', extra: [{ attr: 'valve' }, { entityId: ent('temperature').id }] } }] };
    const pv = M.previewVM(pd, pm, 'user', (k) => k).tiles[0];
    assert.deepStrictEqual(pv.acts, ['panels.pv.up', 'panels.pv.stop', 'panels.pv.down', 'Heat 80 %']);
    assert.deepStrictEqual(pv.extras, ['panels.show.valve', 'Aussen']);
    assert.strictEqual(pv.big, true);
    assert.ok(!JSON.stringify(pv).includes(ent('shutter').id));
    const pn = M.previewVM(pd, pm, 'user', (k) => k).tiles[0];
    assert.ok(M.previewVM({ ...pd, tiles: [{ ...pd.tiles[0], shutter: { updown: false, presets: [] } }] }, pm, 'user', (k) => k).tiles[0].acts.join() === 'panels.pv.stop' && pn);

    // kind: cleanTile keeps a valid one, drops junk; previewVM shows the default positions for a kind or for no config
    const kt = (kind) => M.cleanTile({ label: 'L', link: { type: 'entity', entityId: ent('shutter').id, action: 'level' }, shutter: { updown: true, presets: [], kind } });
    assert.strictEqual(kt('markise').tile.shutter.kind, 'markise');
    assert.strictEqual(kt('markise').ok, true);
    assert.ok(!('kind' in kt('x').tile.shutter) && !('kind' in kt(undefined).tile.shutter), 'junk or no kind: none stored');
    const tr = (k) => k;
    const bare = (shutter) => ({ name: 'P', values: [], tiles: [{ label: 'R', icon: 'blind', visibleTo: 'household', link: { type: 'entity', entityId: ent('shutter').id, action: 'level' }, ...(shutter ? { shutter } : {}) }] });
    const tilted = { entities: new Map([[ent('shutter').id, { ...ent('shutter'), hasTilt: true }]]), rules: new Map() };
    const flatEnt = { entities: new Map([[ent('shutter').id, { ...ent('shutter'), hasTilt: false }]]), rules: new Map() };
    assert.deepStrictEqual(M.previewVM(bare(), tilted, 'user', tr).tiles[0].acts, ['panels.pv.up', 'panels.pv.stop', 'app.shutter.pos.downOpen', 'app.shutter.pos.downClosed', 'app.shutter.pos.downTilt']);
    assert.deepStrictEqual(M.previewVM(bare(), flatEnt, 'user', tr).tiles[0].acts, ['panels.pv.up', 'panels.pv.stop', 'panels.pv.down', 'app.shutter.pos.shade']);
    assert.deepStrictEqual(M.previewVM(bare({ updown: false, presets: [], kind: 'markise' }), flatEnt, 'user', tr).tiles[0].acts, ['panels.pv.stop', 'app.shutter.pos.out', 'app.shutter.pos.in']);
    assert.deepStrictEqual(M.previewVM(bare({ updown: true, presets: [], kind: 'raffstore' }), flatEnt, 'user', tr).tiles[0].acts, ['panels.pv.up', 'panels.pv.stop'], 'no tilt positions without slats');
    assert.deepStrictEqual(M.previewVM(bare({ updown: true, presets: [{ label: 'Halb', pct: 50 }] }), tilted, 'user', tr).tiles[0].acts, ['panels.pv.up', 'panels.pv.stop', 'panels.pv.down', 'Halb 50 %'], 'stored without kind: as saved');
    // admin form: the type select exists and its texts are in both catalogues
    const pjs = require('node:fs').readFileSync(require('node:path').join(__dirname, '../lib/web/admin-static/panels.mjs'), 'utf8');
    assert.ok(pjs.includes("id: 'ekind'") && /raffstore/.test(pjs));
    for (const l of ['de', 'en']) { const c = require('../lib/core/i18n').readModuleJson(`i18n-${l}.mjs`); for (const k of ['panels.shutter.kind', 'panels.shutter.kind.auto', 'panels.shutter.kind.rollo', 'panels.shutter.kind.raffstore', 'panels.shutter.kind.markise', 'panels.shutter.kindHint']) assert.ok(c[k], `${l} ${k}`); }
    assert.deepStrictEqual(M.defaultShutter('X'), { updown: true, presets: [{ label: 'X', pct: 80 }] }, 'builder default unchanged');

    // size and spacer: spansFor parity, previewVM, moveAcross, spacerTile
    {
      const pairs = [[], [{}], [{}, {}, {}], [{}, { size: 'full' }, {}], [{ size: 'half' }, { size: 'full' }], [{ size: 'half' }, { size: 'half' }, { size: 'half' }], [{}, { kind: 'spacer' }, {}], [{ kind: 'spacer', size: 'half' }, {}, {}, {}]];
      for (const cols of [2, 3]) for (const l of pairs) assert.deepStrictEqual(M.spansFor(l, cols), vm.spansFor(l, cols), JSON.stringify(l) + cols);
      const A = { type: 'entity', entityId: ent('switch').id, action: 'toggle' };
      const mk = (label, extra = {}, link = A) => ({ label, icon: 'light', visibleTo: 'household', link, ...extra });
      const sp = (extra) => ({ ...M.spacerTile('Leerraum'), ...extra });
      const pm2 = { entities: new Map([[ent('switch').id, ent('switch')]]), rules: new Map() };
      const pv2 = M.previewVM({ name: 'P', values: [], tiles: [mk('a'), sp(), mk('b'), sp(), sp({ size: 'full' })] }, pm2, 'user', (k, p) => k + (p ? JSON.stringify(p) : ''));
      assert.deepStrictEqual(pv2.tiles.map((x) => [x.kind, x.span]), [['toggle', 1], ['spacer', 1], ['toggle', 2]], 'trailing spacers stripped, last tile fills');
      assert.strictEqual(M.previewVM({ name: 'P', values: [], tiles: [mk('a', { size: 'full' }), mk('b', { size: 'half' })] }, pm2, 'user', (k) => k).tiles.map((x) => x.span).join(), '2,1');
      assert.strictEqual(M.previewVM({ name: 'P', values: [], tiles: [sp()] }, pm2, 'guest', (k) => k).empty, true, 'only spacers: empty');
      assert.ok(!JSON.stringify(pv2).includes(ent('switch').id));
      assert.ok(M.describe(sp({ size: 'full' }), pm2, (k, p) => k + (p ? JSON.stringify(p) : '')).startsWith('panels.d.spacer'));
      assert.deepStrictEqual(M.moveAcross({ name: 'P', values: [], tiles: [sp()] }, 'tiles', 0, pm2), { error: 'kind' });
      const mv = M.moveAcross({ name: 'P', values: [], tiles: [mk('a', { size: 'full' }, { type: 'entity', entityId: ent('temperature').id, action: 'toggle' })] }, 'tiles', 0, pm2);
      assert.ok(mv.draft && !('size' in mv.draft.values[0]), 'size dropped on the way to values');
      const st = validatePanel({ name: 'P', values: [], tiles: [M.spacerTile('Leerraum')] }, { registry, ruleStore: { get: () => null }, variables: { get: () => null } }, { strict: true });
      assert.ok(st.ok, JSON.stringify(st.errors));
    }

    // page markup: pinned ids of the builder, in both languages; catalogue keys of the new panels.mjs texts exist in both
    const { esc } = require('../lib/web/adminShell');
    const { panelsPage } = require('../lib/web/panelsPage');
    const i18n = require('../lib/core/i18n');
    for (const lang of ['de', 'en']) {
      const h = panelsPage({ entities: [{ id: 'e1', name: 'Lamp', room: 'Flur', capability: 'switch' }], rules: [], variables: [], actions: ACTIONS_BY_CAP, userPort: 1, lang }, esc);
      for (const id of ['ptabs', 'pool', 'poolq', 'proom', 'pkind', 'ttool', 'mvto', 'mvgo', 'tedit', 'elabel', 'esub', 'eicon', 'evis', 'eshutter', 'eshow', 'eerr', 'eapply', 'ecancel', 'vlist', 'tlist', 'addtile', 'esize', 'addspacer']) assert.ok(h.includes(`id="${id}"`), `${lang} id ${id}`);
      assert.ok(/id="plive"[^>]*aria-live="polite"/.test(h), 'aria-live status region');
      assert.ok(h.includes('data-kind="shutter"') && h.includes('data-kind=""'));
    }
    const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
    const code = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/panels.mjs'), 'utf8') + fs.readFileSync(file, 'utf8');
    for (const m of code.matchAll(/\bt\('(panels\.[A-Za-z.]+)'/g)) if (!m[1].endsWith('.')) for (const l of ['de', 'en']) assert.ok(cats[l][m[1]], `${l} ${m[1]}`);
    for (const k of M.POOL_KINDS) assert.ok(cats.de['panels.kind.' + k]);
    for (const k of ['showShape', 'showFit', 'showEntity', 'showLock', 'shutterShape', 'shutterFit', 'tileLiveElsewhere']) assert.ok(cats.de['panels.err.' + k] && cats.en['panels.err.' + k], k);
    assert.ok(!/\.innerHTML|eval\(|outerHTML/.test(code));
    // publish-all button: in the page, hidden until a page is not visible, confirm before the POST
    for (const lang of ['de', 'en']) assert.ok(/id="publishall"[^>]*hidden/.test(panelsPage({ entities: [], rules: [], variables: [], actions: ACTIONS_BY_CAP, userPort: 1, lang }, esc)), `${lang} publishall`);
    assert.notStrictEqual(cats.de['panels.publishAll'], cats.en['panels.publishAll']);
    assert.ok(/confirm\(t\('panels\.publishAllConfirm'[\s\S]*?publish-all/.test(code), 'confirm before the POST');
  }

  // move between values and tiles (button path): action rules, extras, MAX_TILES, lock visibility, i18n, source guards
  {
    const ents = new Map([['L', { capability: 'lock' }], ['S', { capability: 'shutter' }], ['T', { capability: 'temperature' }]]);
    const rl = new Map([['r1', { unlocks: true }], ['r2', { unlocks: false }]]);
    const maps = { entities: ents, rules: rl };
    const tl = (label, link, extra = {}) => ({ label, sub: '', icon: 'value', visibleTo: 'household', link, ...extra });
    const lockV = tl('Door', { type: 'entity', entityId: 'L', action: 'none' });
    let d = { name: 'p', rooms: [], values: [lockV, tl('Temp', { type: 'entity', entityId: 'T', action: 'none' })], tiles: [] };
    let r = M.moveAcross(d, 'values', 0, maps);
    assert.deepStrictEqual([r.draft.values.length, r.draft.tiles.length, r.to, r.j], [1, 1, 'tiles', 0]);
    assert.deepStrictEqual([r.draft.tiles[0].label, r.draft.tiles[0].link.action, r.draft.tiles[0].visibleTo], ['Door', 'none', 'household']);
    assert.strictEqual(d.values.length, 2, 'input not mutated');
    r = M.moveAcross(r.draft, 'tiles', 0, maps);
    assert.deepStrictEqual([r.to, r.draft.values.map((x) => x.label)], ['values', ['Temp', 'Door']]);
    // lock toggle tile -> value forces none; shutter extras dropped; scene/automation/fixed refuse
    d = { name: 'p', rooms: [], values: [], tiles: [
      tl('Door', { type: 'entity', entityId: 'L', action: 'toggle' }),
      tl('Blind', { type: 'entity', entityId: 'S', action: 'level' }, { shutter: { updown: true, presets: [] }, show: { extra: [] } }),
      tl('Scene', { type: 'scene', ruleId: 'r2' }), tl('Auto', { type: 'automation', ruleId: 'r2' }), tl('Fix', { type: 'fixed', entityId: 'L', value: 'LOCKED' })] };
    assert.strictEqual(M.moveAcross(d, 'tiles', 0, maps).draft.values[0].link.action, 'none');
    const b = M.moveAcross(d, 'tiles', 1, maps).draft.values[0];
    assert.ok(!b.shutter && !b.show && b.link.action === 'none');
    for (const i of [2, 3, 4]) assert.strictEqual(M.moveAcross(d, 'tiles', i, maps).error, 'kind', 'only read-only links become values');
    assert.strictEqual(M.moveAcross(d, 'tiles', 9, maps).error, 'kind');
    // show-only scene/entity keeps its link going to tiles; variable value stays a variable link
    const vv = { name: 'p', rooms: [], tiles: [], values: [tl('V', { type: 'variable', varId: 'v1' })] };
    assert.deepStrictEqual(M.moveAcross(vv, 'values', 0, maps).draft.tiles[0].link, { type: 'variable', varId: 'v1' });
    // MAX_TILES: a full page cannot grow
    const big = { name: 'p', rooms: [], tiles: [], values: Array.from({ length: M.MAX_TILES + 1 }, () => lockV) };
    assert.strictEqual(M.moveAcross(big, 'values', 0, maps).error, 'max');
    const full = { name: 'p', rooms: [], tiles: [], values: Array.from({ length: M.MAX_TILES }, () => lockV) };
    assert.ok(M.moveAcross(full, 'values', 0, maps).draft);
    // deny: a lock (or unlocking scene/automation) can never end up visibleTo everyone through the move; the server rule stays covered by panels-test/panels-api-test (lockVisibility)
    for (const [link, from] of [[{ type: 'entity', entityId: 'L', action: 'none' }, 'values'], [{ type: 'scene', ruleId: 'r1' }, 'tiles'], [{ type: 'automation', ruleId: 'r2' }, 'tiles'], [{ type: 'fixed', entityId: 'L', value: 'LOCKED' }, 'tiles']]) {
      const x = M.moveAcross({ name: 'p', rooms: [], values: [], tiles: [], [from]: [tl('X', link, { visibleTo: 'everyone' })] }, from, 0, maps);
      if (x.draft) assert.notStrictEqual(x.draft[x.to][0].visibleTo, 'everyone', JSON.stringify(link));
    }
    const ev = M.moveAcross({ name: 'p', rooms: [], tiles: [], values: [tl('Temp', { type: 'entity', entityId: 'T', action: 'none' }, { visibleTo: 'everyone' })] }, 'values', 0, maps);
    assert.strictEqual(ev.draft.tiles[0].visibleTo, 'everyone', 'non-lock keeps its visibility');
    // default stays value for a lock (pinned above); tileForEntity gives a show-only lock either way
    assert.strictEqual(M.tileForEntity({ id: 'L', capability: 'lock', name: 'Door' }, 'tiles', ACTIONS_BY_CAP, 'x').link.action, 'none');
    // i18n: new keys exist, DE != EN; page has the lock action select; no innerHTML
    const i18n2 = require('../lib/core/i18n');
    const c2 = { de: i18n2.readModuleJson('i18n-de.mjs'), en: i18n2.readModuleJson('i18n-en.mjs') };
    for (const k of ['toTiles', 'toValues', 'toTilesLabel', 'toValuesLabel', 'movedToTiles', 'movedToValues', 'cannotValue', 'lockValueHint', 'lockAct', 'lockAct.none', 'lockAct.toggle', 'lockAct.hint']) {
      assert.ok(c2.de['panels.' + k] && c2.en['panels.' + k] && c2.de['panels.' + k] !== c2.en['panels.' + k], k);
    }
    const { esc: esc2 } = require('../lib/web/adminShell');
    const pg = require('../lib/web/panelsPage').panelsPage({ entities: [], rules: [], variables: [], actions: ACTIONS_BY_CAP, userPort: 1, lang: 'de' }, esc2);
    assert.ok(pg.includes('id="elockactsel"') && pg.includes('id="elockhint"') && /id="elockact"[^>]*hidden/.test(pg));
    const src = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/panels.mjs'), 'utf8');
    assert.ok(!/\.innerHTML|outerHTML|eval\(/.test(src) && /PM\.moveAcross/.test(src));
  }

  {
    // scene flags: editor controls, cleanTile keeps them on scenes only
    const pg2 = require('../lib/web/panelsPage').panelsPage({ entities: [], rules: [], variables: [], actions: ACTIONS_BY_CAP, userPort: 1, lang: 'de' }, require('../lib/web/adminShell').esc);
    assert.ok(pg2.includes('id="esceneconfirm"') && pg2.includes('id="escenepk"') && /id="escene"[^>]*hidden/.test(pg2) && pg2.includes('id="epasskeyhost"'));
    const sceneT = { label: 'Gate', sub: '', icon: 'gate', visibleTo: 'household', link: { type: 'scene', ruleId: 'r' }, confirm: true, passkey: true };
    const cs = M.cleanTile(sceneT).tile;
    assert.ok(cs.confirm === true && cs.passkey === true, 'cleanTile keeps scene flags');
    const cl = M.cleanTile({ ...sceneT, link: { type: 'entity', entityId: 'e', action: 'toggle' } }).tile;
    assert.ok(!('confirm' in cl) && !('passkey' in cl), 'flags dropped on a non-scene tile');
    const src2 = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/panels.mjs'), 'utf8');
    assert.ok(/#escene'\)\.hidden = !scene/.test(src2) && /addRule/.test(src2));
  }
  console.log('panels-editor: ok');
})().catch((e) => { console.error(e); process.exit(1); });
