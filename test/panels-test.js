'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Panels, validatePanel } = require('../lib/panels/store');
const { canSee, isOn, tileState, tileView, pressTarget, appModel, PressError } = require('../lib/panels/model');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const db = openDb(':memory:');
const bus = new EventEmitter();
const events = [];
bus.on('panels.changed', (e) => events.push(e));
const registry = new Registry({ db, bus });
registry.sync('hm', extractEntities(systemState()));
const variables = new Variables({ db, bus });
const ruleStore = new RuleStore({ db, bus });
const id = (d, f) => registry.list().find((e) => e.deviceId === d && e.field === f).id;
const lamp = id('LAMP', 'on');
const dimmer = id('DIMMER', 'dimLevel');
const shutter = id('SHUTTER', 'shutterLevel');
const lock = id('LOCK', 'lockState');
const temp = id('THERMO', 'actualTemperature');
const deps = { registry, ruleStore, variables };
const tile = (label, link, extra = {}) => ({ label, icon: 'light', visibleTo: 'everyone', link, ...extra });
const errs = (p, strict = true) => validatePanel(p, deps, { strict }).errors;
const panel = (tiles, values = []) => ({ name: 'P', rooms: [], values, tiles });

// validatePanel
assert.ok(validatePanel(panel([tile('Lamp', { type: 'entity', entityId: lamp, action: 'toggle' })]), deps, { strict: true }).ok);
assert.match(errs(panel([tile('X', { type: 'entity', entityId: 'nope', action: 'none' })]))[0].message, /unknown entity/);
assert.strictEqual(errs(panel([tile('X', { type: 'entity', entityId: lamp, action: 'level' })]))[0].path, 'tiles[0].link.action');
assert.strictEqual(errs(panel([tile('X', { type: 'entity', entityId: lock, action: 'toggle' })]))[0].path, 'tiles[0].visibleTo');
assert.ok(validatePanel(panel([tile('X', { type: 'entity', entityId: lock, action: 'toggle' }, { visibleTo: 'household' })]), deps, { strict: true }).ok);
assert.strictEqual(errs(panel([tile('X', { type: 'fixed', entityId: dimmer, value: 3 })]))[0].path, 'tiles[0].link.value');
assert.ok(!errs(panel([tile('X', { type: 'fixed', entityId: shutter, value: 0.3, tilt: 0.5 })])).length);
assert.strictEqual(errs(panel([tile('A', { type: 'entity', entityId: lamp, action: 'none' }, { id: 'same' }), tile('B', { type: 'entity', entityId: lamp, action: 'none' }, { id: 'same' })]))[0].message, 'duplicate tile id');
assert.strictEqual(errs(panel([], [tile('V', { type: 'entity', entityId: lamp, action: 'toggle' })]))[0].path, 'values[0].link');
assert.strictEqual(errs(panel([tile('X', { type: 'scene', ruleId: 'nope' })]))[0].path, 'tiles[0].link.ruleId');
assert.strictEqual(errs(panel([tile('X', { type: 'variable', varId: 'nope' })]))[0].path, 'tiles[0].link.varId');
assert.deepStrictEqual(errs(panel([tile('X', { type: 'entity', entityId: 'nope', action: 'none' })]), false), [], 'drafts are lenient about references');
assert.ok(errs({ name: '', tiles: [tile('', { type: 'x' })] }, false).length >= 2);
assert.ok(validatePanel(panel([tile('X', { type: 'entity', entityId: lamp, action: 'none' })]), deps).panel.tiles[0].id, 'id assigned');

// window and awning icons are selectable, anything else is refused
for (const n of ['window', 'awning']) assert.ok(validatePanel(panel([tile('X', { type: 'entity', entityId: lamp, action: 'none' }, { icon: n })]), deps, { strict: true }).ok, `icon ${n}`);
for (const n of ['awnOut', 'calendar', 'Window', 'awnings', '', undefined]) assert.deepStrictEqual(errs(panel([tile('X', { type: 'entity', entityId: lamp, action: 'none' }, { icon: n })])).map((e) => e.code), ['tileIcon'], `icon ${String(n)}`);

// canSee / isOn
const rows = [['guest', 'everyone', true], ['guest', 'household', false], ['user', 'household', true], ['user', 'admins', false], ['admin', 'admins', true]];
for (const [r, v, ok] of rows) assert.strictEqual(canSee(r, v), ok, `${r} ${v}`);
const st = (value, extra = {}) => ({ value, attrs: {}, available: true, ...extra });
assert.ok(isOn('switch', st(true)) && !isOn('switch', st(false)));
assert.ok(isOn('dimmer', st(0.1)) && !isOn('dimmer', st(0)));
assert.ok(isOn('shutter', st(0.5)) && !isOn('shutter', st(1)));
assert.ok(isOn('lock', st('LOCKED')) && !isOn('lock', st('UNLOCKED')));
assert.ok(!isOn('switch', st(true, { available: false })));

// pressTarget
const t = (cap, action, extra) => ({ entity: { capability: cap }, tile: { link: { type: 'entity', entityId: 'e', action, ...extra } } });
const press = (cap, action, state, body) => { const x = t(cap, action); return pressTarget(x.tile, x.entity, state, body); };
assert.deepStrictEqual(press('switch', 'toggle', st(false), {}), { value: true });
assert.deepStrictEqual(press('switch', 'toggle', st(false), { value: false }), { value: false });
assert.deepStrictEqual(press('dimmer', 'toggle', st(0.4), {}), { value: 0 });
assert.deepStrictEqual(press('dimmer', 'toggle', st(0), {}), { value: 1 });
assert.deepStrictEqual(press('shutter', 'toggle', st(1), {}), { value: 0 }, 'closed -> open');
assert.deepStrictEqual(press('shutter', 'toggle', st(0), {}), { value: 1 });
assert.deepStrictEqual(press('lock', 'toggle', st('LOCKED'), {}), { value: 'UNLOCKED' });
assert.deepStrictEqual(press('lock', 'toggle', st('UNLOCKED'), {}), { value: 'LOCKED' });
assert.deepStrictEqual(press('dimmer', 'level', st(0), { value: 0.6 }), { value: 0.6 });
assert.throws(() => press('dimmer', 'level', st(0), { value: 2 }), (e) => e instanceof PressError && e.status === 400);
assert.deepStrictEqual(press('setpoint', 'setpoint', st(20), { value: 22 }), { value: 22 });
assert.throws(() => press('setpoint', 'setpoint', st(20), { value: 99 }), (e) => e.status === 400);
assert.throws(() => press('switch', 'none', st(true), {}), (e) => e.status === 403);
assert.throws(() => pressTarget({ link: { type: 'variable', varId: 'v' } }, null, null, {}), (e) => e.status === 403);
assert.deepStrictEqual(pressTarget({ link: { type: 'fixed', entityId: 'e', value: 0.3, tilt: 0.5 } }, null, null, { value: 9 }), { value: 0.3, tilt: 0.5 });

// tileState text
const mk = (label, link, x) => ({ id: label, ...tile(label, link), ...x });
assert.strictEqual(tileState(mk('a', { type: 'entity', entityId: lamp, action: 'toggle' }), deps).text, 'Off');
assert.strictEqual(tileState(mk('a', { type: 'entity', entityId: temp, action: 'none' }), deps).text, '21.5 °C');
assert.strictEqual(tileState(mk('a', { type: 'entity', entityId: id('OFFLINE', 'on'), action: 'toggle' }), deps).available, false);
assert.strictEqual(tileState(mk('a', { type: 'entity', entityId: lock, action: 'toggle' }), deps).on, true);
assert.deepStrictEqual(Object.keys(tileView(mk('a', { type: 'entity', entityId: lamp, action: 'toggle' }))), ['id', 'label', 'sub', 'icon', 'kind', 'tone']);

// draft vs published, dirty, events
const panels = new Panels({ db, bus, registry, ruleStore, variables });
const saved = panels.save({ name: 'Living', rooms: ['Wohnzimmer'], values: [], tiles: [tile('Lamp', { type: 'entity', entityId: lamp, action: 'toggle' }), tile('Lock', { type: 'entity', entityId: lock, action: 'toggle' }, { visibleTo: 'admins' })] });
assert.strictEqual(saved.published, null);
assert.strictEqual(saved.dirty, false);
assert.deepStrictEqual(panels.published(), []);
assert.deepStrictEqual(appModel(panels.published(), 'admin', { version: panels.version() }).panels, []);
assert.strictEqual(events.length, 0, 'saving a draft is silent');
const v0 = panels.version();
assert.deepStrictEqual(panels.publish(saved.id), { ok: true, errors: [] });
assert.strictEqual(events.length, 1);
assert.notStrictEqual(panels.version(), v0);
assert.strictEqual(panels.get(saved.id).dirty, false);
const edited = panels.save({ id: saved.id, ...saved.draft, name: 'Living 2' });
assert.ok(edited.dirty && edited.published.name === 'Living');
assert.strictEqual(panels.published()[0].name, 'Living');
assert.strictEqual(panels.tilesFor(lamp).length, 1);
assert.strictEqual(panels.tile(saved.draft.tiles[0].id).tile.label, 'Lamp');
assert.throws(() => panels.save({ name: 'Other', tiles: [{ ...saved.draft.tiles[0] }] }), /duplicate tile id/);
const m = appModel(panels.published(), 'user', { version: 'v' });
assert.strictEqual(m.panels[0].tiles.length, 1);
assert.ok(!JSON.stringify(m).includes(lamp));
assert.strictEqual(appModel(panels.published(), 'admin', { version: 'v' }).panels[0].tiles.length, 2);
const bad = panels.save({ name: 'Bad', tiles: [tile('X', { type: 'entity', entityId: 'nope', action: 'none' })] });
const pr = panels.publish(bad.id);
assert.ok(!pr.ok && pr.errors[0].path === 'tiles[0].link.entityId');
panels.reorder([bad.id, saved.id]);
assert.strictEqual(panels.list()[0].id, bad.id);
panels.unpublish(saved.id);
assert.strictEqual(panels.published().length, 0);
panels.delete(bad.id);
assert.strictEqual(panels.list().length, 1);
const { touchesLock, sendsOut } = require('../lib/panels/model');
const R = (...types) => ({ branches: [{ actions: types.map((type) => ({ type })) }] });
assert.ok(touchesLock({ branches: [{ actions: [{ type: 'lock', targetLockState: 'LOCKED' }] }] }), 'lock-only rule still touches a lock');
assert.ok(!touchesLock(R('switch', 'push')) && !touchesLock(null) && !touchesLock({}));
assert.ok(sendsOut(R('switch', 'message')) && sendsOut(R('push')) && sendsOut(R('email')));
assert.ok(!sendsOut(R('switch', 'lock')) && !sendsOut(null));
assert.strictEqual(appModel([], 'user', {}).chat, false);
assert.strictEqual(appModel([], 'user', { chat: true }).chat, true);

// every validator code has German and English page text (panels.err.<code>), and the English message is unchanged
{
  const i18n = require('../lib/core/i18n');
  const fakeRules = { unlock: { branches: [{ actions: [{ type: 'lock', targetLockState: 'UNLOCKED' }] }] }, empty: { branches: [{ actions: [] }] }, any: { branches: [{ actions: [{ type: 'switch' }] }] } };
  const d2 = { ...deps, ruleStore: { get: (rid) => fakeRules[rid] } };
  const A = { type: 'entity', entityId: lamp, action: 'toggle' };
  const seen = new Map(); // code -> first error
  const walk = (p, o = { strict: true }) => { for (const e of validatePanel(p, d2, o).errors) { assert.ok(e.code, `error without code: ${e.message}`); if (!seen.has(e.code)) seen.set(e.code, e); } };
  walk(null);
  walk({ name: 'P', tiles: 'x' }, { strict: false });
  walk({ name: 'P', tiles: [5] }, { strict: false });
  walk(panel([tile('A', A, { id: 's' }), tile('B', A, { id: 's' })]));
  walk(panel([tile('', { ...A, action: 'bogus' }, { icon: 'x', visibleTo: 'nobody' })]));
  walk(panel([tile('T', { type: 'x' })]));
  walk(panel([tile('T', { type: 'entity', action: 'none' })]));
  walk(panel([tile('T', { type: 'fixed', entityId: lamp, tilt: 2 })]));
  walk(panel([tile('T', { type: 'scene' }), tile('U', { type: 'variable' })]));
  walk(panel([], [tile('V', A)]));
  walk(panel([tile('T', A, { size: 'huge' })]));
  walk(panel([], [tile('V', { type: 'entity', entityId: lamp, action: 'none' }, { size: 'full' })]));
  walk(panel([tile('T', { type: 'entity', entityId: 'nope', action: 'none' })]));
  walk(panel([tile('T', { type: 'entity', entityId: lamp, action: 'level' })]));
  walk(panel([tile('T', { type: 'fixed', entityId: dimmer, value: 3 })]));
  walk(panel([tile('T', { type: 'fixed', entityId: lamp, value: true, tilt: 0.5 })]));
  walk(panel([tile('T', { type: 'entity', entityId: lock, action: 'toggle' })]));
  walk(panel([tile('T', { type: 'scene', ruleId: 'nope' }), tile('U', { type: 'scene', ruleId: 'empty' }), tile('W', { type: 'scene', ruleId: 'unlock' })]));
  walk(panel([tile('T', { type: 'automation', ruleId: 'nope' }), tile('U', { type: 'automation', ruleId: 'any' })]));
  walk(panel([tile('T', { type: 'variable', varId: 'nope' })]));
  walk({ name: ' ', rooms: [1], tiles: [] });
  walk({ name: 'P', tiles: Array.from({ length: 61 }, (_, i) => tile(`T${i}`, A)) });
  const codes = ['panelObject', 'mustList', 'tileObject', 'dupTileId', 'tileLabel', 'tileIcon', 'tileVisibleTo', 'linkType', 'entityId', 'linkAction', 'linkValue', 'linkTilt', 'ruleId', 'varId',
    'valueReadOnly', 'unknownEntity', 'actionFit', 'valueFit', 'tiltShutter', 'lockVisibility', 'sceneRule', 'sceneUnlockVisibility', 'unknownRule', 'automationVisibility', 'unknownVar', 'panelName', 'roomsText', 'maxTiles', 'tileSize', 'gridOnly'];
  assert.deepStrictEqual([...seen.keys()].sort(), [...codes].sort(), 'provoked codes = known codes');
  for (const c of codes) for (const l of ['de', 'en']) assert.notStrictEqual(i18n.t(l, `panels.err.${c}`), `panels.err.${c}`, `${l} panels.err.${c} missing`);
  assert.strictEqual(seen.get('lockVisibility').message, 'a lock may not be visible to everyone', 'pinned English message unchanged');
  assert.deepStrictEqual(seen.get('actionFit').params, { action: 'bogus', cap: 'switch' });
  assert.strictEqual(i18n.t('de', 'panels.err.actionFit', seen.get('actionFit').params), 'Die Aktion bogus passt nicht zu switch.');
}
// panel-tile phase 1: tile.shutter, tile.show, moveTile (additive)
{
  const h1 = id('H1', 'setPointTemperature');
  registry.sync('hm', [{ deviceId: 'H1', channelIndex: registry.get(h1).channelIndex, field: 'setPointTemperature', capability: 'setpoint', name: 'H1', room: 'Bad', value: 21, attrs: { minTemperature: 5, maxTemperature: 30, actualTemperature: 19.5, humidity: 48, valvePosition: 0.25, windowState: 'CLOSED', controlMode: 'AUTOMATIC' } }]);
  const sTile = (extra, label = 'Rollo') => tile(label, { type: 'entity', entityId: shutter, action: 'level' }, extra);
  const code = (p, c, strict = true) => errs(p, strict).filter((e) => e.code === c);
  const pre = { label: 'Halb', pct: 50, tilt: 0.5 };
  assert.ok(validatePanel(panel([sTile({ shutter: { updown: true, presets: [pre] } })]), deps, { strict: true }).ok);
  // normalisation: unknown keys never reach storage
  const norm = validatePanel(panel([sTile({ shutter: { updown: false, presets: [{ ...pre, evil: 1 }], x: 1 }, show: { extra: [{ attr: 'tilt', y: 1 }], z: 1 } })]), deps, { strict: true });
  assert.ok(norm.ok, JSON.stringify(norm.errors));
  assert.deepStrictEqual(norm.panel.tiles[0].shutter, { updown: false, presets: [pre] });
  assert.deepStrictEqual(norm.panel.tiles[0].show, { extra: [{ attr: 'tilt' }] });
  // shutterShape (also lenient), shutterFit
  for (const bad of [{ updown: 'y', presets: [] }, { updown: true, presets: [pre, pre, pre, pre] }, { updown: true, presets: [{ label: '', pct: 5 }] }, { updown: true, presets: [{ label: 'x'.repeat(21), pct: 5 }] },
    { updown: true, presets: [{ label: 'a', pct: 1.5 }] }, { updown: true, presets: [{ label: 'a', pct: 101 }] }, { updown: true, presets: [{ label: 'a', pct: 1, tilt: 2 }] }]) {
    assert.strictEqual(code(panel([sTile({ shutter: bad })]), 'shutterShape', false).length, 1, JSON.stringify(bad));
  }
  const sh = { shutter: { updown: true, presets: [pre] } };
  assert.strictEqual(code(panel([tile('L', { type: 'entity', entityId: lamp, action: 'toggle' }, sh)]), 'shutterFit').length, 1, 'preset on a non-shutter entity');
  assert.strictEqual(code(panel([tile('S', { type: 'entity', entityId: shutter, action: 'none' }, sh)]), 'shutterFit', false).length, 1);
  assert.strictEqual(code(panel([tile('S', { type: 'fixed', entityId: shutter, value: 0.3 }, sh)]), 'shutterFit', false).length, 1);
  // show
  const th = (show) => tile('Heiz', { type: 'entity', entityId: h1, action: 'setpoint' }, { show });
  assert.ok(validatePanel(panel([th({ primary: 'actual', extra: [{ attr: 'humidity' }, { attr: 'valve' }, { attr: 'window' }] })]), deps, { strict: true }).ok);
  assert.strictEqual(code(panel([th({ extra: [{ attr: 'a' }, { attr: 'actual' }, { attr: 'actual' }, { attr: 'mode' }] })]), 'showShape', false).length, 1, 'max 3 extras');
  assert.strictEqual(code(panel([th({ primary: 'x', extra: [] })]), 'showShape', false).length, 1);
  assert.strictEqual(code(panel([th({ extra: [{ attr: 'bogus' }] })]), 'showShape', false).length, 1);
  assert.strictEqual(code(panel([th({ extra: [{ attr: 'tilt' }] })]), 'showFit').length, 1, 'tilt does not fit a thermostat');
  assert.strictEqual(code(panel([tile('L', { type: 'entity', entityId: lamp, action: 'toggle' }, { show: { primary: 'actual', extra: [] } })]), 'showFit').length, 1);
  assert.strictEqual(code(panel([], [tile('V', { type: 'entity', entityId: temp, action: 'none' }, { show: { extra: [] } })]), 'showFit', false).length, 1, 'not on value lists');
  assert.strictEqual(code(panel([tile('S', { type: 'scene', ruleId: 'r' }, { show: { extra: [] } })]), 'showFit', false).length, 1);
  assert.strictEqual(code(panel([th({ extra: [{ entityId: 'nope' }] })]), 'showEntity').length, 1);
  assert.strictEqual(code(panel([th({ extra: [{ entityId: lock }] })]), 'showLock').length, 1, 'lock extras refused');
  assert.ok(validatePanel(panel([th({ extra: [{ entityId: temp, label: 'Raum' }] })]), deps, { strict: true }).ok);
  assert.strictEqual(code(panel([th({ extra: [{ entityId: temp, label: 'x'.repeat(21) }] })]), 'showShape', false).length, 1);

  // tilesFor indexes extra entities
  const ps = new Panels({ db: openDb(':memory:'), bus: new EventEmitter(), registry, ruleStore, variables });
  const a = ps.save(panel([th({ extra: [{ entityId: temp }] })]));
  const b = ps.save({ ...panel([tile('B', { type: 'entity', entityId: lamp, action: 'toggle' })]), name: 'B' });
  assert.ok(ps.publish(a.id).ok && ps.publish(b.id).ok);
  assert.strictEqual(ps.tilesFor(temp).length, 1);
  assert.strictEqual(ps.tilesFor(h1).length, 1);

  // tileState / tileView / pressTarget
  const t1 = ps.get(a.id).published.tiles[0];
  const st = tileState({ ...t1, show: { primary: 'actual', extra: [{ attr: 'humidity' }, { attr: 'valve' }, { attr: 'window' }, { attr: 'mode' }, { entityId: lock }] } }, deps);
  assert.strictEqual(st.big, '19.5 °C');
  assert.deepStrictEqual(st.extra.slice(0, 4).map((x) => x.text), ['48 %', '25 %', 'closed', 'automatic']);
  assert.strictEqual(st.extra[4].text, '', 'a lock extra never renders a value');
  assert.ok(!JSON.stringify(tileView({ ...t1, ...sh }, deps)).includes(h1));
  const lockTile = { id: 'lk', label: 'Door', icon: 'light', link: { type: 'entity', entityId: lock, action: 'toggle' } };
  const lv = tileView(lockTile, deps);
  assert.strictEqual(lv.lock, true, 'flagged by capability, not icon');
  assert.ok(!JSON.stringify(lv).includes(lock), 'no entity id');
  assert.strictEqual(tileView({ ...lockTile, link: { ...lockTile.link, entityId: lamp } }, deps).lock, undefined);
  const lockEnt = { capability: 'lock' };
  assert.deepStrictEqual(pressTarget(lockTile, lockEnt, { value: 'LOCKED' }, { value: true }), { value: 'LOCKED' }, 'stale lock tap never unlocks');
  assert.deepStrictEqual(pressTarget(lockTile, lockEnt, { value: 'LOCKED' }, { value: false }), { value: 'UNLOCKED' });

  // latch ("Open", pull the latch): per-tile opt-in on a lock toggle tile only
  {
    const lt = (extra, link = { type: 'entity', entityId: lock, action: 'toggle' }) => tile('L', link, { visibleTo: 'household', ...extra });
    const fit = (p, strict) => code(p, 'latchFit', strict).length;
    assert.strictEqual(fit(panel([lt({ latch: true })]), false), 0);
    assert.strictEqual(validatePanel(panel([lt({ latch: true })]), deps, { strict: true }).panel.tiles[0].latch, true);
    assert.strictEqual(validatePanel(panel([lt({ latch: false })]), deps, { strict: true }).panel.tiles[0].latch, undefined, 'false is not stored');
    assert.strictEqual(fit(panel([lt({ latch: true }, { type: 'entity', entityId: lamp, action: 'toggle' })]), false), 0, 'lenient: entity not checked');
    assert.strictEqual(fit(panel([lt({ latch: true }, { type: 'entity', entityId: lamp, action: 'toggle' })]), true), 1, 'strict: a switch is refused');
    assert.strictEqual(fit(panel([lt({ latch: true }, { type: 'entity', entityId: lock, action: 'none' })]), false), 1, 'lock with action none');
    assert.strictEqual(fit(panel([lt({ latch: true }, { type: 'fixed', entityId: lock, value: 'UNLOCKED' })]), false), 1, 'fixed tile');
    assert.strictEqual(fit(panel([lt({ latch: true }, { type: 'scene', ruleId: 'r' })]), false), 1, 'scene');
    assert.strictEqual(fit(panel([], [lt({ latch: true })]), false), 1, 'values list');
    for (const v of ['true', 1, null]) assert.strictEqual(fit(panel([lt({ latch: v })]), false), 1, `non-boolean ${v}`);
    const lv2 = tileView({ ...lockTile, latch: true }, deps);
    assert.strictEqual(lv2.latch, true);
    assert.ok(!JSON.stringify(lv2).includes(lock), 'no entity id');
    assert.strictEqual(tileView(lockTile, deps).latch, undefined);
    assert.strictEqual(tileView({ ...lockTile, latch: false }, deps).latch, undefined);
    assert.strictEqual(tileView({ ...lockTile, latch: true, link: { ...lockTile.link, entityId: lamp } }, deps).latch, undefined, 'not on a switch');
    const flagged = { ...lockTile, latch: true };
    const deny = (tl, body, ent = lockEnt) => assert.throws(() => pressTarget(tl, ent, { value: 'LOCKED' }, body), (e) => e instanceof PressError && e.status === 403);
    deny(lockTile, { latch: true });
    deny(flagged, { latch: 'true' });
    deny(flagged, { latch: false });
    deny(flagged, { latch: true }, { capability: 'switch' });
    deny({ ...flagged, link: { type: 'fixed', entityId: lock, value: 'UNLOCKED' } }, { latch: true });
    deny({ ...flagged, link: { ...flagged.link, action: 'none' } }, { latch: true });
    assert.deepStrictEqual(pressTarget(flagged, lockEnt, { value: 'LOCKED' }, { latch: true }), { value: 'OPEN', latch: true });
    assert.deepStrictEqual(pressTarget(flagged, lockEnt, { value: 'LOCKED' }, { value: false }), { value: 'UNLOCKED' }, 'a normal press never OPEN');
  }
  const sv = tileView(sTile(sh), deps);
  assert.deepStrictEqual(sv.shutter, { updown: true, presets: [{ i: 0, label: 'Halb', pct: 50 }] });
  const shTile = { ...sTile(sh), id: 'x' };
  const shEnt = registry.get(shutter);
  assert.deepStrictEqual(pressTarget(shTile, shEnt, registry.getState(shutter), { preset: 0 }), { value: 0.5, tilt: 0.5 });
  assert.throws(() => pressTarget(shTile, shEnt, registry.getState(shutter), { preset: 1 }), PressError);
  assert.throws(() => pressTarget(shTile, shEnt, registry.getState(shutter), { preset: '0' }), PressError);
  const lampTile = { ...tile('L', { type: 'entity', entityId: lamp, action: 'toggle' }), id: 'y', shutter: sh.shutter };
  assert.throws(() => pressTarget(lampTile, registry.get(lamp), registry.getState(lamp), { preset: 0 }), PressError, 'preset on a non-shutter');

  // stop: only an entity-link tile of a Shelly shutter; the flag is public, nothing else changes
  assert.ok(!('stop' in sv.shutter), 'no stop for an HCU shutter');
  assert.throws(() => pressTarget(shTile, shEnt, registry.getState(shutter), { stop: true }), (e) => e instanceof PressError && e.status === 400 && e.message === 'cannot stop');
  {
    registry.sync('shelly', [{ deviceId: 'RO', channelIndex: 0, field: 'shutterLevel', capability: 'shutter', name: 'RO', room: 'Bad', value: 0.5, attrs: {}, available: true }]);
    const roId = id('RO', 'shutterLevel');
    const ro = registry.get(roId);
    const roTile = { ...tile('R', { type: 'entity', entityId: roId, action: 'level' }), id: 'r' };
    assert.strictEqual(tileView(roTile, deps).shutter.stop, true);
    assert.deepStrictEqual(pressTarget(roTile, ro, registry.getState(roId), { stop: true }), { stop: true });
    for (const [tl, body] of [[roTile, { stop: 'yes' }], [roTile, { stop: false }], [{ ...roTile, link: { type: 'fixed', entityId: roId, value: 0.5 } }, { stop: true }], [{ ...roTile, link: { ...roTile.link, action: 'none' } }, { stop: true }]]) {
      assert.throws(() => pressTarget(tl, ro, registry.getState(roId), body), (e) => e instanceof PressError && e.status === 400, JSON.stringify(body));
    }
  }

  // moveTile
  const mp = new Panels({ db: openDb(':memory:'), bus: new EventEmitter(), registry, ruleStore, variables });
  const m1 = mp.save({ ...panel([tile('One', { type: 'entity', entityId: lamp, action: 'toggle' }), tile('Two', { type: 'entity', entityId: dimmer, action: 'level' })]), name: 'M1' });
  const m2 = mp.save({ ...panel([tile('Three', { type: 'entity', entityId: lamp, action: 'toggle' })]), name: 'M2' });
  const oneId = m1.draft.tiles[0].id;
  const r = mp.moveTile(oneId, m2.id, 'tiles', 0);
  assert.deepStrictEqual(r.to.draft.tiles.map((x) => x.label), ['One', 'Three']);
  assert.strictEqual(r.to.draft.tiles[0].id, oneId, 'id kept');
  assert.deepStrictEqual(r.from.draft.tiles.map((x) => x.label), ['Two']);
  assert.throws(() => mp.moveTile('nope', m2.id, 'tiles', 0), /unknown tile/);
  assert.throws(() => mp.moveTile(oneId, 'nope', 'tiles', 0), /unknown panel/);
  // live tile: refused until the source page is unpublished
  assert.ok(mp.publish(m2.id).ok);
  assert.throws(() => mp.moveTile(oneId, m1.id, 'tiles', 0), (e) => e.code === 'tileLiveElsewhere');
  assert.deepStrictEqual(mp.get(m2.id).draft.tiles.map((x) => x.label), ['One', 'Three'], 'refused move changes nothing');
  assert.deepStrictEqual(mp.get(m1.id).draft.tiles.map((x) => x.label), ['Two']);
  mp.unpublish(m2.id);
  assert.ok(mp.moveTile(oneId, m1.id, 'values', 1).to.draft.values.some((x) => x.id === oneId));
}
// moveTile between published pages: a draft must not collide with its own published snapshot
{
  const mp = new Panels({ db: openDb(':memory:'), bus: new EventEmitter(), registry, ruleStore, variables });
  const P = mp.save({ ...panel([tile('A', { type: 'entity', entityId: lamp, action: 'toggle' }), tile('B', { type: 'entity', entityId: dimmer, action: 'level' })]), name: 'P' });
  const Q = mp.save({ ...panel([tile('C', { type: 'entity', entityId: lamp, action: 'toggle' })]), name: 'Q' });
  assert.ok(mp.publish(P.id).ok); assert.ok(mp.publish(Q.id).ok);
  const pub = (id) => JSON.stringify(mp.get(id).published);
  const pubP = pub(P.id), pubQ = pub(Q.id);
  const [aId] = P.draft.tiles.map((x) => x.id);
  const withD = mp.get(P.id).draft;
  const saved = mp.save({ ...withD, id: P.id, name: 'P', tiles: [...withD.tiles, tile('D', { type: 'entity', entityId: lamp, action: 'toggle' })] });
  const dId = saved.draft.tiles[2].id;
  const mv = mp.moveTile(dId, Q.id, 'tiles');
  assert.ok(mv.to.draft.tiles.some((x) => x.id === dId));
  assert.ok(!mv.from.draft.tiles.some((x) => x.id === dId));
  assert.strictEqual(pub(P.id), pubP); assert.strictEqual(pub(Q.id), pubQ);
  const R = mp.save({ ...panel([tile('E', { type: 'entity', entityId: lamp, action: 'toggle' })]), name: 'R' });
  assert.ok(mp.moveTile(R.draft.tiles[0].id, Q.id, 'tiles').to.draft.tiles.some((x) => x.label === 'E'));
  // deny: A is live on P
  assert.throws(() => mp.moveTile(aId, Q.id, 'tiles'), (e) => e.code === 'tileLiveElsewhere');
  // deny: another row's draft repeats C's id, so a move into Q is a duplicate
  const cId = Q.draft.tiles[0].id;
  const dr = JSON.parse(JSON.stringify(mp.get(Q.id).draft)); dr.name = 'S';
  mp.db.prepare('INSERT INTO panels (id, name, draft, published, created_at, updated_at) VALUES (?,?,?,?,?,?)').run('S', 'S', JSON.stringify(dr), null, 1, 1);
  assert.strictEqual(dr.tiles.some((x) => x.id === cId), true);
  const T = mp.save({ ...panel([tile('F', { type: 'entity', entityId: lamp, action: 'toggle' })]), name: 'T' });
  assert.throws(() => mp.moveTile(T.draft.tiles[0].id, Q.id, 'tiles'), (e) => e.code === 'invalid' && /duplicate tile id/.test(e.message));
}
// scene confirm flag (boolean only, no rule id) and heating flag
{
  const rules = { RULE1: { id: 'RULE1', enabled: true, branches: [{ actions: [{ type: 'lock', targetLockState: 'UNLOCKED' }] }] }, RULE2: { id: 'RULE2', enabled: true, branches: [{ actions: [{ type: 'switch' }] }] } };
  const d2 = { ruleStore: { get: (rid) => rules[rid] }, registry, variables };
  const sceneTile = (rid) => ({ id: 'tile-a', label: 'Scene', icon: 'scene', link: { type: 'scene', ruleId: rid } });
  const unlockingView = tileView(sceneTile('RULE1'), d2);
  assert.strictEqual(unlockingView.confirm, true);
  assert.ok(!('confirm' in tileView(sceneTile('RULE2'), d2)) && !('confirm' in tileView(sceneTile('nope'), d2)), 'plain or unknown scene: no flag');
  assert.ok(!('confirm' in tileView({ id: 'x', label: 'L', icon: 'light', link: { type: 'entity', entityId: lamp, action: 'toggle' } }, d2)), 'only scenes carry it');
  assert.ok(!JSON.stringify(unlockingView).includes('RULE1') && !JSON.stringify(unlockingView).includes('ruleId'), 'no rule id leaks');
  const reg2 = { get: () => ({ id: 'e1', capability: 'setpoint', present: true }), getState: () => st(21, { attrs: { valvePosition: 0.4 } }) };
  const heat = (valve) => tileState({ id: 'h', label: 'H', icon: 'heat', link: { type: 'entity', entityId: 'e1', action: 'setpoint' } }, { registry: { ...reg2, getState: () => st(21, { attrs: { valvePosition: valve } }) }, ruleStore, variables });
  assert.deepStrictEqual([heat(0.4).heating, heat(0).heating, heat(undefined).heating], [true, false, false]);
  assert.strictEqual(heat(null).heating, false);
  const heatOff = tileState({ id: 'h', label: 'H', icon: 'heat', link: { type: 'entity', entityId: 'e1', action: 'setpoint' } }, { registry: { ...reg2, getState: () => st(21, { available: false, attrs: { valvePosition: 0.5 } }) }, ruleStore, variables });
  assert.ok(!('heating' in heatOff), 'unavailable: no heating key');
  assert.ok(!JSON.stringify(heat(0.4)).includes('e1'), 'no entity id');
}
// per-tile flags: confirm / passkey (scene buttons only, booleans only, never with "everyone")
{
  const sc = (extra) => tile('S', { type: 'scene', ruleId: 'r1' }, { visibleTo: 'household', ...extra });
  const kept = validatePanel(panel([sc({ confirm: true, passkey: true })]), deps).panel.tiles[0];
  assert.ok(kept.confirm === true && kept.passkey === true, 'flags are kept');
  const off = validatePanel(panel([sc({ confirm: false, passkey: false })]), deps).panel.tiles[0];
  assert.ok(!('confirm' in off) && !('passkey' in off), 'false is not stored');
  assert.strictEqual(errs(panel([sc({ confirm: 'yes' })]), false)[0].code, 'confirmFit');
  assert.strictEqual(errs(panel([sc({ passkey: 1 })]), false)[0].code, 'passkeyFit');
  const lampTile = (extra) => tile('L', { type: 'entity', entityId: lamp, action: 'toggle' }, { visibleTo: 'household', ...extra });
  assert.strictEqual(errs(panel([lampTile({ confirm: true })]), false)[0].code, 'confirmFit', 'not on a non-scene tile');
  assert.strictEqual(errs(panel([lampTile({ passkey: true })]), false)[0].code, 'passkeyFit');
  const pv = errs(panel([sc({ passkey: true, visibleTo: 'everyone' })]), false);
  assert.ok(pv.length === 1 && pv[0].code === 'passkeyVisibility' && pv[0].path === 'tiles[0].visibleTo', 'passkey with everyone refused');
  assert.ok(validatePanel(panel([sc({ confirm: true, visibleTo: 'everyone' })]), deps).ok, 'confirm alone may be for everyone');
  // model: no flagged locks at all, the tile flag alone asks for Face ID; confirm+plain for the tile flag; no ids
  const rules = { RULE2: { id: 'RULE2', enabled: true, branches: [{ actions: [{ type: 'switch' }] }] }, RULE1: { id: 'RULE1', enabled: true, branches: [{ actions: [{ type: 'lock', targetLockState: 'UNLOCKED' }] }] } };
  const d3 = { ruleStore: { get: (rid) => rules[rid] }, registry, variables, passkeyIds: new Set() };
  const mk = (rid, extra) => ({ id: 'tile-g', label: 'Gate', icon: 'scene', visibleTo: 'household', link: { type: 'scene', ruleId: rid }, ...extra });
  const v = tileView(mk('RULE2', { passkey: true, confirm: true }), d3);
  assert.ok(v.passkey === true && v.confirm === true && v.plain === true);
  assert.ok(tileView(mk('RULE2', { passkey: true }), d3).plain === true && !('confirm' in tileView(mk('RULE2', { passkey: true }), d3)));
  assert.ok(!('passkey' in tileView(mk('RULE2', {}), d3)) && !('plain' in tileView(mk('RULE2', {}), d3)));
  assert.ok(!('plain' in tileView(mk('RULE1', { confirm: true }), d3)), 'a lock rule keeps the lock wording');
  const m = appModel([{ id: 'p', name: 'P', rooms: [], values: [], tiles: [mk('RULE2', { passkey: true, confirm: true })] }], 'user', { ...d3, version: 'v' });
  assert.ok(!/RULE2|ruleId/.test(JSON.stringify(m)), 'no rule id in the app model');
}
// per-tile power use extra
{
  const { powerOf, fmtPower } = require('../lib/panels/model');
  const plug = id('PSM', 'on');
  const pw = id('PSM', 'currentPowerConsumption');
  const pTile = (entityId, action, extra) => tile('Plug', { type: 'entity', entityId, action }, extra);
  const withPower = { show: { extra: [{ attr: 'power' }] } };
  const code = (p, c) => errs(p).filter((e) => e.code === c);
  assert.strictEqual(powerOf(registry.get(plug), registry).id, pw);
  assert.strictEqual(powerOf(registry.get(lamp), registry), null);
  assert.ok(validatePanel(panel([pTile(plug, 'toggle', withPower)]), deps, { strict: true }).ok);
  assert.strictEqual(code(panel([pTile(lamp, 'toggle', withPower)]), 'showFit').length, 1, 'no power reading');
  assert.strictEqual(code(panel([pTile(lock, 'toggle', withPower)]), 'showFit').length, 1, 'lock tile');
  assert.strictEqual(code(panel([], [pTile(plug, 'none', withPower)]), 'showFit').length, 1, 'value list');
  const ts = (extra, lang) => tileState({ id: 'p', ...pTile(plug, 'toggle', extra) }, deps, lang);
  assert.deepStrictEqual(ts(withPower, 'de').extra, [{ attr: 'power', text: '12,3 W' }]);
  assert.deepStrictEqual(ts(withPower, 'en').extra, [{ attr: 'power', text: '12.3 W' }]);
  assert.strictEqual(ts({}, 'en').extra === undefined || ts({}, 'en').extra.length === 0, true, 'no attr, no item');
  assert.strictEqual(fmtPower(1234, 'de'), '1,23 kW');
  assert.strictEqual(fmtPower(250.4, 'en'), '250 W');
  const json = JSON.stringify(ts(withPower, 'de'));
  assert.ok(!json.includes(plug) && !json.includes(pw), 'no entity id');
  const ps2 = new Panels({ db: openDb(':memory:'), bus: new EventEmitter(), registry, ruleStore, variables });
  const q1 = ps2.save(panel([pTile(plug, 'toggle', withPower)]));
  const q2 = ps2.save({ ...panel([pTile(plug, 'toggle')]), name: 'Q2' });
  assert.ok(ps2.publish(q1.id).ok);
  assert.strictEqual(ps2.tilesFor(pw).length, 1, 'tile with the attr is found by the power id');
  assert.ok(ps2.publish(q2.id).ok);
  assert.strictEqual(ps2.tilesFor(pw).length, 1, 'tile without the attr is not');
  // absent: sibling unavailable, not present, non-number
  const item = registry.get(pw);
  const feed = (over) => registry.sync('hm', [{ deviceId: 'PSM', channelIndex: item.channelIndex, field: 'currentPowerConsumption', capability: 'power', name: item.name, room: item.room, value: 12.3, ...over }]);
  feed({ value: 1234 });
  assert.strictEqual(ts(withPower, 'de').extra[0].text, '1,23 kW');
  feed({ value: 'x' });
  assert.strictEqual(ts(withPower, 'de').extra[0].text, '', 'non-number');
  feed({ value: 5, available: false });
  assert.strictEqual(ts(withPower, 'de').extra[0].text, '', 'unavailable');
  const hum = id('THERMO', 'setPointTemperature');
  registry.sync('hm', [{ deviceId: 'THERMO', channelIndex: registry.get(hum).channelIndex, field: 'setPointTemperature', capability: 'setpoint', name: 'T', room: 'Bad', value: 20, attrs: {} }]);
  assert.strictEqual(tileState({ id: 'h', ...tile('H', { type: 'entity', entityId: hum, action: 'setpoint' }, { show: { extra: [{ attr: 'humidity' }] } }) }, deps).extra[0].text, '', 'humidity absent');
}
// quick positions (kind, default positions, shutterOf as the one source for view and press)
{
  const { shutterOf, SHUTTER_KINDS } = require('../lib/panels/model');
  const link = { type: 'entity', entityId: shutter, action: 'level' };
  const base = (extra = {}) => ({ ...tile('Rollo', link), id: 'q', ...extra });
  const ent = registry.get(shutter);
  const st = registry.getState(shutter); // the fixture shutter reports attrs.tilt
  const noTilt = { value: 0, available: true, attrs: {} }; // a Shelly-like state
  const code = (t, strict = true) => validatePanel(panel([t]), deps, { strict }).errors;
  assert.deepStrictEqual(SHUTTER_KINDS, ['rollo', 'raffstore', 'markise']);
  for (const kind of SHUTTER_KINDS) assert.ok(validatePanel(panel([base({ shutter: { updown: true, presets: [], kind } })]), deps, { strict: true }).ok, kind);
  assert.deepStrictEqual(validatePanel(panel([base({ shutter: { updown: true, presets: [], kind: 'markise' } })]), deps, { strict: true }).panel.tiles[0].shutter, { updown: true, presets: [], kind: 'markise' });
  assert.ok(!('kind' in validatePanel(panel([base({ shutter: { updown: true, presets: [] } })]), deps, { strict: true }).panel.tiles[0].shutter), 'no kind stays no kind');
  assert.strictEqual(code(base({ shutter: { updown: true, presets: [], kind: 'x' } }), false).length, 1, 'kind x');
  for (const bad of [{ label: 'a', pct: 140 }, { label: 'a', pct: -1 }, { label: 'a', pct: 10, tilt: 2 }]) {
    assert.strictEqual(code(base({ shutter: { updown: true, presets: [bad], kind: 'raffstore' } }), false).length, 1, JSON.stringify(bad));
  }
  // no config: kind by tilt, default positions
  assert.strictEqual(shutterOf(base(), ent, st).kind, 'raffstore');
  assert.deepStrictEqual(shutterOf(base(), ent, st).presets.map((q) => q.pos), ['downOpen', 'downClosed', 'downTilt']);
  assert.strictEqual(shutterOf(base(), ent, noTilt).kind, 'rollo');
  assert.deepStrictEqual(shutterOf(base(), ent, noTilt).presets.map((q) => [q.pos, q.pct]), [['shade', 80]]);
  // kind stored, list empty -> defaults of that kind; awning has no up/down
  const aw = shutterOf(base({ shutter: { updown: false, presets: [], kind: 'markise' } }), ent, noTilt);
  assert.deepStrictEqual(aw.presets.map((q) => [q.pos, q.pct]), [['out', 100], ['in', 0]]);
  // a device without slats: tilt positions drop out even when stored
  const rb = shutterOf(base({ shutter: { updown: true, presets: [], kind: 'raffstore' } }), ent, noTilt);
  assert.deepStrictEqual(rb.presets, [], 'Shelly-like: no tilt positions');
  // stored without kind: exactly as saved, no pos
  assert.deepStrictEqual(shutterOf(base({ shutter: { updown: true, presets: [{ label: 'Halb', pct: 50 }] } }), ent, st), { updown: true, presets: [{ label: 'Halb', pct: 50 }] });
  // lamps and non-level links: no shutter
  assert.strictEqual(shutterOf({ ...tile('L', { type: 'entity', entityId: lamp, action: 'toggle' }) }, registry.get(lamp), registry.getState(lamp)), null);
  // view: no tilt leaves, pos and kind appear
  const v = tileView(base(), deps);
  assert.strictEqual(v.shutter.kind, 'raffstore');
  assert.deepStrictEqual(v.shutter.presets, [{ i: 0, label: '', pct: 100, pos: 'downOpen' }, { i: 1, label: '', pct: 100, pos: 'downClosed' }, { i: 2, label: '', pct: 100, pos: 'downTilt' }]);
  assert.ok(!JSON.stringify(v).includes('tilt'));
  // press
  const t = base();
  assert.deepStrictEqual(pressTarget(t, ent, st, { preset: 2, pos: 'downTilt' }), { value: 1, tilt: 0.5 });
  assert.deepStrictEqual(pressTarget(t, ent, st, { preset: 0, pos: 'downOpen' }), { value: 1, tilt: 0 });
  for (const body of [{ preset: 2, pos: 'downOpen' }, { preset: 2 }]) assert.throws(() => pressTarget(t, ent, st, body), (e) => e instanceof PressError && e.status === 409, JSON.stringify(body));
  for (const preset of [5, -1, '0', 1.5]) assert.throws(() => pressTarget(t, ent, st, { preset, pos: 'shade' }), (e) => e instanceof PressError && e.status === 400, String(preset));
  assert.throws(() => pressTarget({ ...tile('L', { type: 'entity', entityId: lamp, action: 'toggle' }), id: 'l' }, registry.get(lamp), registry.getState(lamp), { preset: 0 }), (e) => e.status === 400, 'lamp');
}
// glyph for value tiles: by capability, only while the icon is the unset default, never on grid tiles
{
  const vt = (icon, entityId = temp) => ({ id: 'g', label: 'T', icon, visibleTo: 'everyone', link: { type: 'entity', entityId, action: 'none' } });
  assert.strictEqual(registry.get(temp).capability, 'temperature');
  assert.strictEqual(tileView(vt('value'), deps).glyph, 'thermo');
  assert.ok(!('glyph' in tileView(vt('heat'), deps)), 'an icon the admin picked wins: no glyph');
  assert.ok(!('glyph' in tileView(vt('value'), undefined)), 'no deps: no glyph');
  assert.ok(!('glyph' in tileView({ ...vt('value'), link: { type: 'variable', varId: 'v' } }, deps)), 'variable: no glyph');
  assert.ok(!('glyph' in tileView({ id: 'l', label: 'L', icon: 'light', visibleTo: 'everyone', link: { type: 'entity', entityId: lamp, action: 'toggle' } }, deps)), 'grid tile: no glyph');
}
// tile size (half/full) and the spacer tile: layout only, never addressable
{
  const A = { type: 'entity', entityId: lamp, action: 'toggle' };
  const sp = (extra = {}, link = { type: 'spacer' }) => tile('Leerraum', link, { icon: 'value', visibleTo: 'household', ...extra });
  const codes = (p, strict = true) => errs(p, strict).map((e) => e.code);
  for (const size of ['half', 'full']) assert.strictEqual(validatePanel(panel([tile('L', A, { size })]), deps, { strict: true }).panel.tiles[0].size, size);
  assert.ok(!('size' in validatePanel(panel([tile('L', A)]), deps, { strict: true }).panel.tiles[0]), 'no size stays absent');
  for (const size of ['huge', null, '', 1]) assert.deepStrictEqual(codes(panel([tile('L', A, { size })])), ['tileSize'], `size ${String(size)}`);
  assert.deepStrictEqual(codes(panel([], [tile('V', { type: 'entity', entityId: lamp, action: 'none' }, { size: 'half' })])), ['gridOnly'], 'size on a value');
  assert.deepStrictEqual(codes(panel([], [sp()])), ['gridOnly'], 'spacer in values');
  // spacer: link rebuilt, no ids ride along, drafts and strict publish both pass
  const v = validatePanel(panel([sp({}, { type: 'spacer', entityId: lamp, ruleId: 'r', varId: 'v' })]), deps, { strict: true });
  assert.ok(v.ok, JSON.stringify(v.errors));
  assert.deepStrictEqual(v.panel.tiles[0].link, { type: 'spacer' });
  assert.deepStrictEqual(errs(panel([sp({ size: 'full' })]), false), []);
  for (const [extra, c] of [[{ shutter: { updown: true, presets: [] } }, 'shutterFit'], [{ show: { extra: [] } }, 'showFit'], [{ latch: true }, 'latchFit'], [{ confirm: true }, 'confirmFit']]) assert.ok(codes(panel([sp(extra)])).includes(c), `spacer ${c}`);
  assert.strictEqual(validatePanel({ name: 'P', tiles: [...Array.from({ length: 60 }, (_, i) => tile(`T${i}`, A)), sp()] }, deps).errors.map((e) => e.code).join(), 'maxTiles');
  // store: tilesFor never finds it, Panels.tile() refuses it, the app model sends kind+size only
  const pn = new Panels({ db, bus, registry, ruleStore, variables });
  const saved = pn.save(panel([tile('L1', A), sp({ size: 'full' }, { type: 'spacer', entityId: lamp }), tile('L2', A)]));
  assert.ok(pn.publish(saved.id).ok);
  const spId = saved.draft.tiles[1].id;
  assert.strictEqual(pn.tile(spId), null);
  assert.ok(pn.tile(saved.draft.tiles[0].id));
  assert.ok(pn.tilesFor(lamp).every((x) => x.tile.link.type !== 'spacer'), 'tilesFor excludes spacers');
  const mdeps = { registry, variables, ruleStore };
  const am = (role, ps = pn.published()) => appModel(ps, role, mdeps);
  const mid = am('user').panels[0].tiles;
  assert.deepStrictEqual(Object.keys(mid[1]), ['kind', 'size']);
  assert.deepStrictEqual(mid[1], { kind: 'spacer', size: 'full' });
  assert.ok(!JSON.stringify(am('user')).includes(spId) && !JSON.stringify(am('user')).includes('Leerraum'));
  assert.deepStrictEqual(am('guest').panels[0].tiles.map((x) => x.kind), ['toggle', 'toggle'], 'a household spacer is hidden from a guest');
  const fake = (tiles) => [{ id: 'p', name: 'P', rooms: [], values: [], tiles }];
  const mk = (label, link, extra) => ({ id: label, label, sub: '', icon: 'light', visibleTo: 'everyone', link, ...extra });
  const SP = { type: 'spacer' };
  assert.deepStrictEqual(am('user', fake([mk('a', A), mk('s', SP), mk('t', SP, { size: 'half' })])).panels[0].tiles.map((x) => x.kind), ['toggle'], 'trailing spacers dropped');
  assert.deepStrictEqual(am('user', fake([mk('s', SP), mk('a', A)])).panels[0].tiles.map((x) => x.kind), ['spacer', 'toggle'], 'leading spacer stays');
  assert.deepStrictEqual(am('user', fake([mk('s', SP), mk('t', SP)])).panels, [], 'a page of only spacers is absent');
  assert.strictEqual(am('guest', fake([mk('a', A), mk('s', SP, { visibleTo: 'household' }), mk('b', A)])).panels[0].tiles.length, 2, 'spacers follow visibleTo');
  assert.strictEqual(tileView(mk('a', A, { size: 'full' }), mdeps).size, 'full');
  assert.ok(!('size' in tileView(mk('a', A), mdeps)));
}
// presence never reaches the app: neither as tile nor as extra value
{
  registry.sync('presence', [{ deviceId: 'any', channelIndex: 0, field: 'home', capability: 'presence', name: 'Jemand zuhause', value: true }], { full: true });
  registry.sync('presence', [
    { deviceId: 'any', channelIndex: 0, field: 'home', capability: 'presence', name: 'Jemand zuhause', value: true },
    { deviceId: 'group:kids', channelIndex: 0, field: 'home', capability: 'presence', name: 'Kinder zuhause', value: true },
  ], { full: true });
  const who = registry.idFor('presence', 'any', 0, 'home');
  const kidsId = registry.idFor('presence', 'group:kids', 0, 'home');
  const codes = (t, values = []) => errs(panel(t, values)).map((e) => e.code);
  assert.ok(codes([tile('Wer', { type: 'entity', entityId: who, action: 'none' }, { visibleTo: 'admins' })]).includes('presenceTile'));
  assert.ok(codes([], [tile('Wer', { type: 'entity', entityId: who, action: 'none' })]).includes('presenceTile'));
  assert.ok(codes([tile('Licht', { type: 'entity', entityId: lamp, action: 'toggle' }, { show: { extra: [{ entityId: who }] } })]).includes('presenceTile'));
  assert.ok(codes([tile('Kids', { type: 'entity', entityId: kidsId, action: 'none' }, { visibleTo: 'admins' })]).includes('presenceTile'), 'a group entity too');
}
console.log('panels-test: ok');
