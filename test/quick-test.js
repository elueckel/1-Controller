'use strict';
// Quick automation builders (lib/rules/quick.js): params checks incl. deny cases, built rules validate and stay safe,
// simulator scenarios, and runtime integration (jobs, keep-on, restart, buttons, brightness dwell) on fakes.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { createRuleTools } = require('../lib/web/rulesApi');
const { validateRule } = require('../lib/rules/schema');
const { checkSimInput } = require('../lib/rules/simulator');
const { touchesLock, sendsOut } = require('../lib/panels/model');
const quick = require('../lib/rules/quick');
const i18n = require('../lib/core/i18n');

const tick = () => new Promise((r) => setImmediate(r));
const T0 = Date.UTC(2026, 5, 15, 10, 0, 0); // 12:00 Berlin
const MIN = 60000;

function world() {
  const db = openDb(':memory:');
  i18n.init(db);
  const clock = { t: T0 };
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const items = {};
  const def = (deviceId, field, capability, value, extra = {}) => { items[deviceId] = { deviceId, channelIndex: 1, field, capability, name: deviceId, room: 'Flur', value, ...extra }; };
  def('M1', 'motion', 'motion', false); def('M2', 'motion', 'motion', false); def('PR', 'presence', 'presence', false);
  def('B1', 'keypress', 'button', null, { attrs: { longPress: true } }); def('B2', 'keypress', 'button', null, { attrs: { longPress: false } });
  def('L', 'on', 'switch', false); def('L2', 'on', 'switch', false); def('D', 'level', 'dimmer', 0); def('C', 'level', 'colour', 0);
  def('LUX', 'illumination', 'illumination', 500); def('LUX2', 'illumination', 'illumination', 500); def('TEMP', 'temp', 'temperature', 20);
  def('LOCK', 'lockState', 'lock', 'LOCKED'); def('SH', 'shutterLevel', 'shutter', 0);
  const sync = () => registry.sync('hm', Object.values(items));
  sync();
  const id = (d) => registry.idFor('hm', d, 1, items[d].field);
  const set = (d, patch) => { Object.assign(items[d], patch); sync(); };
  const groups = new Groups({ db, registry });
  groups.save({ id: 'g-sw', name: 'Flurlichter', kind: 'switch', members: [id('L'), id('L2')] });
  groups.save({ id: 'g-dim', name: 'Dimmer', kind: 'dimmer', members: [id('D')] });
  groups.save({ id: 'g-lock', name: 'Schloesser', kind: 'lock', members: [id('LOCK')] });
  groups.save({ id: 'g-sh', name: 'Rollos', kind: 'shutter', members: [id('SH')] });
  const calendar = new Calendar({ db, now: () => clock.t });
  const variables = new Variables({ db, bus });
  const notify = new Notify({ db, fetchImpl: async () => {} });
  const store = new RuleStore({ db, bus, now: () => clock.t });
  const calls = [];
  const arbiter = new Arbiter({ db, bus, registry, now: () => clock.t, send: async (e, target) => {
    calls.push({ deviceId: e.deviceId, value: target.value });
    items[e.deviceId].value = target.value; // echo of the device
    sync();
    return { path: '/p' };
  } });
  const mkRuntime = () => new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store, now: () => clock.t, sleep: async () => {} });
  const deps = { registry, variables, groups, calendar, notify };
  const tools = createRuleTools({ store, registry, calendar, variables, groups, notify, runtime: { webhookSettings: () => ({ allowUnlock: false }) } });
  return { db, clock, registry, items, id, set, groups, calendar, store, calls, mkRuntime, deps, tools };
}

(async () => {
  const w = world();
  const { id, deps } = w;
  const chk = (kind, body) => quick.checkParams(kind, body, { registry: w.registry, groups: w.groups, calendar: w.calendar, lang: 'en' });
  const stairsBase = () => ({ name: 'Flur', sensorIds: [id('M1')], lampIds: [id('L')], minutes: 3 });
  const buttonBase = () => ({ name: 'Taster', buttonId: id('B1'), lampIds: [id('L')], mode: 'shortLong' });
  const brBase = () => ({ name: 'Dämmerung', sensorId: id('LUX'), onBelow: 50, offAbove: 400, dwellMin: 5, lampIds: [id('L')] });
  const bad = (kind, body, path) => { const r = chk(kind, body); assert.ok(r.errors.length, `${kind} ${JSON.stringify(body)} must be refused`); if (path) assert.ok(r.errors.some((e) => e.path.startsWith(path)), `${path} in ${JSON.stringify(r.errors)}`); };

  assert.deepStrictEqual(quick.KINDS, ['stairs', 'button', 'brightness']);
  assert.ok(chk('nope', {}).errors.length && chk('__proto__', {}).errors.length);

  // ---- deny cases: stairs
  assert.strictEqual(chk('stairs', stairsBase()).errors.length, 0);
  bad('stairs', { ...stairsBase(), lampIds: [id('LOCK')] }, 'lampIds');
  bad('stairs', { ...stairsBase(), lampIds: ['g-lock'] }, 'lampIds');
  bad('stairs', { ...stairsBase(), lampIds: ['g-sh'] }, 'lampIds');
  bad('stairs', { ...stairsBase(), lampIds: [id('SH')] }, 'lampIds');
  assert.strictEqual(chk('stairs', { ...stairsBase(), lampIds: [id('C')] }).errors.length, 0, 'a colour/Hue lamp is accepted for stairs (D5)');
  bad('stairs', { ...stairsBase(), lampIds: [id('LOCK'), id('C')] }, 'lampIds'); // a lock next to a colour lamp is still refused
  bad('stairs', { ...stairsBase(), lampIds: [id('C'), id('SH')] }, 'lampIds'); // so is a shutter
  bad('stairs', { ...stairsBase(), lampIds: [id('M1')] }, 'lampIds');
  bad('stairs', { ...stairsBase(), sensorIds: [id('L')] }, 'sensorIds');
  bad('stairs', { ...stairsBase(), sensorIds: [id('LOCK')] }, 'sensorIds');
  bad('stairs', { ...stairsBase(), buttonIds: [id('L')] }, 'buttonIds');
  bad('stairs', { ...stairsBase(), buttonIds: [id('LOCK')] }, 'buttonIds');
  bad('stairs', { ...stairsBase(), dark: { mode: 'lux', luxEntityId: id('TEMP'), luxBelow: 30 } }, 'dark.luxEntityId');
  bad('stairs', { ...stairsBase(), dark: { mode: 'lux', luxEntityId: id('LUX'), luxBelow: 0 } }, 'dark.luxBelow');
  bad('stairs', { ...stairsBase(), dark: { mode: 'sun', sunBelowDeg: 45 } }, 'dark.sunBelowDeg');
  bad('stairs', { ...stairsBase(), dark: { mode: 'moon' } }, 'dark.mode');
  bad('stairs', { ...stairsBase(), sensorIds: [] }, 'sensorIds');
  bad('stairs', { ...stairsBase(), sensorIds: Array.from({ length: 9 }, (_, i) => `x${i}`) }, 'sensorIds');
  bad('stairs', { ...stairsBase(), sensorIds: 'M1' }, 'sensorIds');
  bad('stairs', { ...stairsBase(), lampIds: [] }, 'lampIds');
  bad('stairs', { ...stairsBase(), sensorIds: ['nope'] }, 'sensorIds');
  for (const minutes of [0, 121, 'abc', 1.5, undefined]) bad('stairs', { ...stairsBase(), minutes }, 'minutes');
  for (const win of [{ from: '25:00', to: '06:00' }, { from: '06:00', to: '06:00' }, 'x', { from: '6:00', to: '07:00' }]) bad('stairs', { ...stairsBase(), window: win }, 'window');
  bad('stairs', { ...stairsBase(), keepOn: 'yes' }, 'keepOn');
  bad('stairs', { ...stairsBase(), dimLevel: 0 }, 'dimLevel');
  bad('stairs', { ...stairsBase(), name: 'x'.repeat(81) }, 'name');
  bad('stairs', [], '');
  bad('stairs', null, '');
  // normalised params keep only known keys; duplicates collapse
  const np = chk('stairs', { ...stairsBase(), sensorIds: [id('M1'), id('M1')], evil: 1, __proto__: { x: 1 } }).params;
  assert.deepStrictEqual(np.sensorIds, [id('M1')]);
  assert.ok(!('evil' in np));
  assert.strictEqual(chk('stairs', { ...stairsBase(), name: '  ' }).params.name, 'Stairs light');

  // ---- deny cases: button
  bad('button', { ...buttonBase(), buttonId: id('L') }, 'buttonId');
  bad('button', { ...buttonBase(), buttonId: id('LOCK') }, 'buttonId');
  bad('button', { ...buttonBase(), lampIds: [id('LOCK')] }, 'lampIds');
  bad('button', { ...buttonBase(), lampIds: ['g-lock'] }, 'lampIds');
  bad('button', { ...buttonBase(), lampIds: [id('SH')] }, 'lampIds');
  bad('button', { ...buttonBase(), mode: 'hold' }, 'mode');
  assert.strictEqual(chk('button', { ...buttonBase(), lampIds: [id('C'), id('D'), 'g-dim'] }).errors.length, 0, 'colour and dimmer lamps are fine for a button');
  assert.ok(chk('button', { ...buttonBase(), buttonId: id('B2') }).warnings.some((x) => x.code === 'noLongPress'));
  assert.ok(!chk('button', { ...buttonBase(), buttonId: id('B2'), mode: 'toggle' }).warnings.some((x) => x.code === 'noLongPress'), 'toggle needs no long press');
  w.set('L', { available: false });
  assert.ok(chk('stairs', stairsBase()).warnings.some((x) => x.code === 'unavailable'));
  w.set('L', { available: true });
  assert.ok(chk('stairs', { ...stairsBase(), dark: { mode: 'sun' } }).warnings.some((x) => x.code === 'location'), 'no home location: Berlin fallback warned');

  // ---- deny cases: brightness
  assert.strictEqual(chk('brightness', brBase()).errors.length, 0);
  assert.deepStrictEqual([chk('brightness', { ...brBase(), dwellMin: undefined }).params.dwellMin, chk('brightness', brBase()).params.respectOverride, chk('brightness', brBase()).params.level], [5, false, 100]);
  bad('brightness', { ...brBase(), lampIds: [id('LOCK')] }, 'lampIds');
  bad('brightness', { ...brBase(), lampIds: ['g-lock'] }, 'lampIds');
  bad('brightness', { ...brBase(), lampIds: [id('SH')] }, 'lampIds');
  bad('brightness', { ...brBase(), lampIds: ['g-sh'] }, 'lampIds');
  assert.strictEqual(chk('brightness', { ...brBase(), lampIds: [id('C')] }).errors.length, 0, 'a colour/Hue lamp is accepted for brightness (D5)');
  bad('brightness', { ...brBase(), lampIds: [id('LOCK'), id('C')] }, 'lampIds');
  bad('brightness', { ...brBase(), lampIds: [id('SH')] }, 'lampIds');
  bad('brightness', { ...brBase(), sensorId: id('TEMP') }, 'sensorId');
  bad('brightness', { ...brBase(), sensorId: id('M1') }, 'sensorId');
  bad('brightness', { ...brBase(), sensorId: id('LOCK') }, 'sensorId');
  bad('brightness', { ...brBase(), onBelow: 400 }, 'offAbove');
  bad('brightness', { ...brBase(), onBelow: 500 }, 'offAbove');
  bad('brightness', { ...brBase(), onBelow: 0 }, 'onBelow');
  bad('brightness', { ...brBase(), offAbove: 100001 }, 'offAbove');
  for (const dwellMin of [-1, 121, 'abc', 2.5]) bad('brightness', { ...brBase(), dwellMin }, 'dwellMin');
  bad('brightness', { ...brBase(), lampIds: [] }, 'lampIds');
  bad('brightness', { ...brBase(), lampIds: Array.from({ length: 9 }, (_, i) => `x${i}`) }, 'lampIds');
  bad('brightness', { ...brBase(), window: { from: '25:00', to: '06:00' } }, 'window');

  // ---- built rules: valid, disabled, safe
  const variants = {
    stairs: [stairsBase(), { ...stairsBase(), sensorIds: [id('M1'), id('M2')], buttonIds: [id('B1')], lampIds: [id('L'), 'g-sw', id('D'), 'g-dim'], keepOn: true, dark: { mode: 'lux', luxEntityId: id('LUX'), luxBelow: 30 }, window: { from: '06:00', to: '23:00' } },
      { ...stairsBase(), dark: { mode: 'sun', sunBelowDeg: 5 }, respectOverride: false }, { ...stairsBase(), window: { from: '22:00', to: '06:00' }, buttonIds: [id('B1')] }],
    button: [buttonBase(), { ...buttonBase(), mode: 'toggle', lampIds: [id('L'), id('D'), id('C'), 'g-sw'] }],
    brightness: [brBase(), { ...brBase(), window: { from: '17:00', to: '23:00' }, lampIds: [id('D'), 'g-sw'], dwellMin: 0, level: 60, respectOverride: true }],
  };
  const built = [];
  for (const lang of ['de', 'en']) for (const kind of quick.KINDS) for (const body of variants[kind]) {
    const c = quick.checkParams(kind, body, { ...deps, lang });
    assert.deepStrictEqual(c.errors, [], `${kind}`);
    const parts = quick.build(kind, c.params, lang, deps);
    for (const { part, rule } of parts) {
      const v = validateRule({ ...rule, id: `quick-aaaaaaaa-${part}` }, deps);
      assert.ok(v.ok, `${kind}/${part}: ${JSON.stringify(v.errors)}`);
      assert.strictEqual(rule.enabled, false);
      assert.ok(!touchesLock(v.rule) && !sendsOut(v.rule));
      assert.strictEqual(rule.category, i18n.t(lang, 'quick.category'));
      assert.notStrictEqual(rule.note, `quick.note.${kind}`, 'note is translated');
      for (const b of v.rule.branches) for (const a of b.actions) assert.ok(['switch', 'dim'].includes(a.type), 'only switch/dim actions');
      // loop guard: triggers are sensors/buttons/lux only, never a lamp
      for (const t of v.rule.triggers) assert.ok(['M1', 'M2', 'B1', 'LUX'].some((d) => id(d) === t.entityId), 'trigger entity is no lamp');
      const targets = v.rule.branches.flatMap((b) => b.actions.map((a) => a.entityId));
      for (const x of targets) assert.ok(['L', 'L2', 'D', 'C'].some((d) => id(d) === x) || ['g-sw', 'g-dim'].includes(x), 'targets are lamps or lamp groups');
      built.push({ kind, body, part, rule: v.rule });
    }
  }
  const pick = (kind, i, part = 'main') => built.find((b) => b.kind === kind && b.body === variants[kind][i] && b.part === part && b.rule.note).rule;
  // stairs specifics
  const s0 = pick('stairs', 0);
  assert.strictEqual(s0.cooldownSeconds, 10);
  assert.strictEqual(s0.respectOverride, true);
  assert.deepStrictEqual(s0.branches[0].conditions, [], 'no restriction: no conditions');
  assert.deepStrictEqual(s0.branches[0].actions.map((a) => [a.type, a.on, a.onForMin]), [['switch', true, 3]]);
  assert.strictEqual(s0.triggers[0].to, 'true');
  const s1 = pick('stairs', 1);
  assert.strictEqual(s1.branches[0].actions.length, 4);
  assert.ok(s1.branches[0].actions.every((a) => a.onForMin === undefined && a.recheck.kind === 'group' && a.recheck.extendMin === 3 && a.recheck.conditions.length === 2), 'keepOn with 2 sensors: group recheck, no fixed off');
  assert.deepStrictEqual(s1.branches[0].actions.map((a) => a.type), ['switch', 'switch', 'dim', 'dim']);
  assert.strictEqual(s1.triggers.filter((t) => t.type === 'keypress').length, 1);
  assert.deepStrictEqual(s1.triggers.find((t) => t.type === 'keypress').events, ['KEY_PRESS_SHORT', 'KEY_PRESS_LONG_START']);
  assert.deepStrictEqual(s1.branches[0].conditions.slice(0, 3).map((c) => [c.kind, c.combine]), [['keypress', undefined], ['device', 'OR'], ['time', 'AND']]);
  assert.ok(s1.branches[0].conditions.slice(3).every((c) => c.combine === 'OR' && c.kind === 'device'), 'lamp-on terms are OR-ed');
  assert.ok(s1.branches[0].conditions.some((c) => c.op === '>' && c.value === '0') && s1.branches[0].conditions.some((c) => c.op === '=' && c.value === 'true'));
  assert.ok(s1.branches[0].conditions.filter((c) => c.entityId === id('L')).length >= 2, 'group members expanded');
  const keep1 = built.find((b) => b.kind === 'stairs' && b.body === variants.stairs[0]);
  assert.ok(keep1);
  const oneKeep = quick.build('stairs', chk('stairs', { ...stairsBase(), keepOn: true }).params, 'en', deps)[0].rule.branches[0].actions[0];
  assert.deepStrictEqual(oneKeep.recheck, { entityId: id('M1'), op: '=', value: 'true', extendMin: 3 }, 'one sensor: plain device recheck');
  assert.strictEqual(pick('stairs', 2).respectOverride, false);
  assert.deepStrictEqual(pick('stairs', 2).branches[0].conditions.map((c) => [c.kind, c.combine]), [['sunPosition', undefined], ['device', 'OR']]);
  // button specifics
  const bOn = built.find((b) => b.kind === 'button' && b.part === 'on').rule;
  const bOff = built.find((b) => b.kind === 'button' && b.part === 'off').rule;
  assert.deepStrictEqual([bOn.cooldownSeconds, bOn.respectOverride, bOn.triggers[0].events, bOff.triggers[0].events], [0, false, ['KEY_PRESS_SHORT'], ['KEY_PRESS_LONG_START']]);
  const tg = pick('button', 1);
  assert.strictEqual(tg.branches.length, 2);
  assert.strictEqual(tg.branches[1].conditions.length, 0, 'SONST branch');
  assert.ok(tg.branches[0].conditions.length === 5 && tg.branches[0].conditions.slice(1).every((c) => c.combine === 'OR'), 'any lamp on, group expanded to members');
  assert.ok(tg.branches[0].actions.every((a) => (a.type === 'switch' ? a.on === false : a.level === 0)));
  assert.ok(tg.branches[1].actions.some((a) => a.type === 'dim' && a.level === 100));
  // brightness: exact shape
  const brOn = built.find((b) => b.kind === 'brightness' && b.part === 'on' && b.rule.note).rule;
  const brOff = built.find((b) => b.kind === 'brightness' && b.part === 'off').rule;
  assert.deepStrictEqual(brOn.triggers, [{ type: 'event', entityId: id('LUX'), op: '<', to: 50, hysteresis: 350, dwellS: 300, label: 'LUX' }]);
  assert.deepStrictEqual(brOff.triggers, [{ type: 'event', entityId: id('LUX'), op: '>', to: 400, hysteresis: 350, dwellS: 300, label: 'LUX' }]);
  assert.deepStrictEqual([brOn.cooldownSeconds, brOff.cooldownSeconds, brOn.respectOverride], [60, 60, false]);
  assert.deepStrictEqual(brOn.branches[0].conditions, []);
  assert.deepStrictEqual(brOn.branches[0].actions, [{ type: 'switch', entityId: id('L'), on: true, label: 'L' }]);
  assert.deepStrictEqual(brOff.branches[0].actions, [{ type: 'switch', entityId: id('L'), on: false, label: 'L' }]);
  const brOn2 = built.find((b) => b.kind === 'brightness' && b.body === variants.brightness[1] && b.part === 'on' && b.rule.note).rule;
  assert.deepStrictEqual(brOn2.branches[0].conditions, [{ kind: 'time', from: '17:00', to: '23:00' }]);
  assert.deepStrictEqual(brOn2.branches[0].actions.map((a) => [a.type, a.level ?? a.on]), [['dim', 60], ['switch', true]]);
  assert.strictEqual(brOn2.triggers[0].dwellS, 0);
  assert.strictEqual(brOn2.respectOverride, true);

  // ---- scenarios through the simulator: every scenario passes for every variant
  let nScen = 0;
  for (const kind of quick.KINDS) for (const body of variants[kind]) {
    const c = quick.checkParams(kind, body, { ...deps, lang: 'en' });
    const parts = quick.build(kind, c.params, 'en', deps).map(({ part, rule }) => ({ part, rule: validateRule({ ...rule, id: `quick-aaaaaaaa-${part}` }, deps).rule }));
    const list = quick.scenarios(kind, c.params, deps);
    assert.ok(list.length >= 3, `${kind} has scenarios`);
    for (const s of list) {
      const rule = parts.find((p) => p.part === s.part).rule;
      assert.deepStrictEqual(checkSimInput(s.input, rule), [], `${s.nameKey}: input matches the rule`);
      assert.notStrictEqual(i18n.t('en', s.nameKey), s.nameKey, `${s.nameKey} translated en`);
      assert.notStrictEqual(i18n.t('de', s.nameKey), s.nameKey, `${s.nameKey} translated de`);
      const r = w.tools.simulate({ rule, input: s.input }, { log: false });
      assert.strictEqual(r.fired, s.expect.fired, `${kind} ${s.nameKey}: ${JSON.stringify(r.trace.map((t) => t.fact))}`);
      if (s.expect.fired && s.expect.branchIndex != null) assert.strictEqual(r.branchIndex, s.expect.branchIndex, s.nameKey);
      nScen++;
    }
  }
  assert.ok(nScen > 30, `scenarios ran: ${nScen}`);
  // the plan's explicit cases, by hand on the rich stairs rule (lux 30, window 06-23, button, keepOn)
  const rich = pick('stairs', 1);
  const sim = (rule, input) => w.tools.simulate({ rule, input }, { log: false });
  const base = { date: '2026-06-15', values: { [id('M1')]: false, [id('M2')]: false, [id('LUX')]: 10, [id('L')]: false, [id('L2')]: false, [id('D')]: 0 } };
  assert.strictEqual(sim(rich, { ...base, time: '12:00', values: { ...base.values, [id('M1')]: true } }).fired, true, 'motion in the dark');
  const dayOff = { ...base.values, [id('M1')]: true, [id('LUX')]: 500 };
  const r = sim(rich, { ...base, time: '12:00', values: dayOff });
  assert.ok(r.triggered && !r.fired, 'daylight, light off: triggered but does not fire');
  assert.strictEqual(sim(rich, { ...base, time: '12:00', values: { ...dayOff, [id('L')]: true } }).fired, true, 'daylight, light already on');
  assert.strictEqual(sim(rich, { ...base, time: '12:00', values: dayOff, keypress: { index: 2, channelEventType: 'KEY_PRESS_SHORT' } }).fired, true, 'button by day');
  assert.strictEqual(sim(rich, { ...base, time: '03:00', values: { ...base.values, [id('M1')]: true } }).fired, false, 'outside the window, light off');
  assert.strictEqual(sim(rich, { ...base, time: '03:00', values: { ...base.values, [id('M1')]: true, [id('L')]: true } }).fired, true, 'outside the window, light on');
  assert.ok(!sim(rich, { ...base, time: '12:00', values: { ...base.values, [id('M1')]: true }, unavailable: [id('M1')] }).triggered, 'unavailable sensor does not trigger');
  assert.ok(!sim(rich, { ...base, time: '12:00' }).triggered, 'no motion, no trigger');
  const sun = pick('stairs', 2);
  const sunV = { [id('M1')]: true };
  assert.strictEqual(sim(sun, { date: '2026-06-15', time: '13:00', values: sunV }).fired, false);
  assert.strictEqual(sim(sun, { date: '2026-06-15', time: '01:00', values: sunV }).fired, true);
  // deny: a long press cannot be simulated on the short-press rule
  assert.ok(checkSimInput({ keypress: { index: 0, channelEventType: 'KEY_PRESS_LONG_START' } }, bOn).length > 0);
  // toggle by hand: {L:false,D:0} -> branch 1, {L:true} -> 0, {D:0.5} -> 0
  const tgv = (o) => ({ date: '2026-06-15', time: '12:00', keypress: { index: 0, channelEventType: 'KEY_PRESS_SHORT' }, values: { [id('L')]: false, [id('L2')]: false, [id('D')]: 0, [id('C')]: 0, ...o } });
  assert.strictEqual(sim(tg, tgv({})).branchIndex, 1);
  assert.strictEqual(sim(tg, tgv({ [id('L')]: true })).branchIndex, 0);
  assert.strictEqual(sim(tg, tgv({ [id('D')]: 0.5 })).branchIndex, 0);

  // ---- runtime integration (fake HCU: echoing send stub, injected clock)
  const save = (kind, body, enabled = true) => {
    const c = quick.checkParams(kind, body, { ...deps, lang: 'en' });
    assert.deepStrictEqual(c.errors, []);
    const ids = [];
    for (const { part, rule } of quick.build(kind, c.params, 'en', deps)) {
      const v = validateRule({ ...rule, id: `quick-${kind.slice(0, 4)}${String(w.store.list().length).padStart(4, '0')}-${part}`, enabled }, deps);
      assert.ok(v.ok, JSON.stringify(v.errors));
      ids.push(w.store.save({ ...v.rule, enabled, quick: { id: 't', kind, part, v: 1, params: c.params } }).id);
    }
    return ids;
  };
  const step = async (rt, min, patches = {}, extra) => {
    w.clock.t = T0 + min * MIN;
    for (const [d, p] of Object.entries(patches)) Object.assign(w.items[d], p);
    w.registry.sync('hm', Object.values(w.items));
    await rt.evaluateAll(extra);
    await tick();
  };
  const jobs = () => w.store.dueJobs(Number.MAX_SAFE_INTEGER);
  const lamp = (d) => w.items[d].value;

  // A: onForMin, two sensors
  const [stairsId] = save('stairs', { ...stairsBase(), sensorIds: [id('M1'), id('M2')] });
  let rt = w.mkRuntime();
  await rt.ready();
  assert.strictEqual(w.calls.length, 0);
  await step(rt, 0, { M1: { value: true } });
  assert.deepStrictEqual(w.calls.map((c) => [c.deviceId, c.value]), [['L', true]]);
  assert.strictEqual(jobs().length, 1);
  assert.strictEqual(jobs()[0].dueAt, T0 + 3 * MIN);
  await step(rt, 0.5, {}); // echo of our own on adds no command
  assert.strictEqual(w.calls.length, 1);
  await step(rt, 1, { M2: { value: true } }); // second sensor re-sends on and replaces the job
  assert.strictEqual(w.calls.length, 2);
  assert.strictEqual(jobs().length, 1);
  assert.strictEqual(jobs()[0].dueAt, T0 + 4 * MIN);
  await step(rt, 3.5, {});
  assert.strictEqual(w.calls.length, 2, 'not yet due');
  await step(rt, 4.1, {});
  assert.deepStrictEqual(w.calls[2], { deviceId: 'L', value: false });
  assert.strictEqual(lamp('L'), false);
  assert.strictEqual(jobs().length, 0);
  w.store.delete(stairsId);

  // B: keep on while a sensor is still true; unreachable or both false ends it
  w.calls.length = 0;
  Object.assign(w.items.M1, { value: false }); Object.assign(w.items.M2, { value: false });
  const [keepId] = save('stairs', { ...stairsBase(), sensorIds: [id('M1'), id('M2')], keepOn: true });
  rt = w.mkRuntime();
  await step(rt, 10, {});
  await rt.ready();
  await step(rt, 10.1, { M1: { value: true } });
  assert.deepStrictEqual(w.calls.map((c) => c.value), [true]);
  assert.strictEqual(jobs()[0].dueAt, T0 + 13.1 * MIN);
  await step(rt, 11, { M2: { value: true } });
  assert.strictEqual(w.calls.length, 2);
  assert.strictEqual(jobs().length, 1, 'one job per rule and lamp');
  const due = jobs()[0].dueAt;
  await step(rt, (due - T0) / MIN + 0.1, { M1: { value: false } }); // M2 still true: extended, no off
  assert.strictEqual(w.calls.length, 2, 'extended, no off');
  assert.strictEqual(jobs().length, 1);
  assert.ok(jobs()[0].dueAt > due);
  const due2 = jobs()[0].dueAt;
  await step(rt, (due2 - T0) / MIN - 1, { M2: { value: false } }); // both false, job not yet due
  assert.strictEqual(w.calls.length, 2);
  await step(rt, (due2 - T0) / MIN + 0.1, {});
  assert.deepStrictEqual(w.calls.at(-1), { deviceId: 'L', value: false });
  // unreachable sensor at due time counts as false
  w.calls.length = 0;
  await step(rt, 40, { M1: { value: true } });
  assert.strictEqual(lamp('L'), true);
  await step(rt, 41, { M1: { available: false } });
  await step(rt, 44, {});
  assert.strictEqual(lamp('L'), false, 'unreachable sensor: fails toward off');
  w.store.delete(keepId);
  Object.assign(w.items.M1, { value: false, available: true }); Object.assign(w.items.M2, { value: false });

  // C: restart. An overdue job runs on the first pass; a sensor that is still true switches on again
  w.calls.length = 0;
  const [rsId] = save('stairs', stairsBase());
  rt = w.mkRuntime();
  await step(rt, 50, {});
  await rt.ready();
  await step(rt, 50.1, { M1: { value: true } });
  assert.strictEqual(lamp('L'), true);
  const rt2 = w.mkRuntime(); // restart ten minutes later, sensor already false
  w.clock.t = T0 + 61 * MIN;
  Object.assign(w.items.M1, { value: false });
  w.registry.sync('hm', Object.values(w.items));
  await rt2.ready();
  await tick();
  assert.strictEqual(lamp('L'), false, 'overdue job ran on the first pass');
  w.calls.length = 0;
  const rt3 = w.mkRuntime(); // restart with the sensor still true
  Object.assign(w.items.M1, { value: true });
  w.registry.sync('hm', Object.values(w.items));
  w.clock.t = T0 + 70 * MIN;
  await rt3.ready();
  await tick();
  assert.strictEqual(lamp('L'), true, 'sensor still true after restart: light on');
  assert.strictEqual(jobs().length, 1);
  w.store.delete(rsId);
  Object.assign(w.items.M1, { value: false });
  Object.assign(w.items.L, { value: false });

  // D: dimmer lamp uses dim levels, follow-up goes to 0
  w.calls.length = 0;
  const [dimId] = save('stairs', { ...stairsBase(), lampIds: [id('D')], dimLevel: 40 });
  rt = w.mkRuntime();
  await step(rt, 80, {});
  await rt.ready();
  await step(rt, 80.1, { M1: { value: true } });
  assert.deepStrictEqual(w.calls.map((c) => [c.deviceId, c.value]), [['D', 0.4]]);
  await step(rt, 84, {});
  assert.deepStrictEqual(w.calls.at(-1), { deviceId: 'D', value: 0 });
  w.store.delete(dimId);
  Object.assign(w.items.M1, { value: false });

  // E: buttons
  w.calls.length = 0;
  const press = (type, b = 'B1') => ({ keypress: { entityId: id(b), channelEventType: type } });
  const [onId, offId] = save('button', buttonBase());
  rt = w.mkRuntime();
  await step(rt, 100, {});
  await rt.ready();
  await step(rt, 100.1, {}, press('KEY_PRESS_SHORT'));
  await step(rt, 100.1, {}, press('KEY_PRESS_LONG_START')); // back to back, cooldown 0
  assert.deepStrictEqual(w.calls.map((c) => c.value), [true, false]);
  await step(rt, 100.2, {}, press('KEY_PRESS_LONG_STOP'));
  assert.strictEqual(w.calls.length, 2, 'long stop does nothing');
  w.store.delete(onId); w.store.delete(offId);
  w.calls.length = 0;
  const [tId] = save('button', { ...buttonBase(), mode: 'toggle', lampIds: [id('L'), id('D')] });
  await step(rt, 101, {}, press('KEY_PRESS_SHORT'));
  assert.deepStrictEqual(w.calls.map((c) => [c.deviceId, c.value]), [['L', true], ['D', 1]], 'all on');
  await step(rt, 102, {}, press('KEY_PRESS_SHORT'));
  assert.deepStrictEqual(w.calls.slice(2).map((c) => [c.deviceId, c.value]), [['L', false], ['D', 0]], 'any on: all off');
  w.store.delete(tId);

  // F: brightness with dwell. lux 500 -> 10 for less than five minutes does nothing, five minutes switches on
  w.calls.length = 0;
  Object.assign(w.items.LUX, { value: 500 }); Object.assign(w.items.L, { value: false });
  const [bOnId, bOffId] = save('brightness', brBase());
  rt = w.mkRuntime();
  await step(rt, 200, {});
  await rt.ready();
  await step(rt, 200.1, { LUX: { value: 10 } });
  await step(rt, 204, {});
  assert.strictEqual(w.calls.length, 0, 'dwell running');
  await step(rt, 202, { LUX: { value: 80 } }); // rises again: dwell restarts
  await step(rt, 203, { LUX: { value: 10 } });
  await step(rt, 207, {});
  assert.strictEqual(w.calls.length, 0, 'dwell restarted at 203');
  await step(rt, 208.1, {});
  assert.deepStrictEqual(w.calls.map((c) => [c.deviceId, c.value]), [['L', true]]);
  await step(rt, 210, { LUX: { value: 80 } }); // between the thresholds: on rule stays latched, off rule not armed
  await step(rt, 211, { LUX: { value: 10 } });
  await step(rt, 230, {});
  assert.strictEqual(w.calls.length, 1, 'one switch-on per dusk');
  await step(rt, 240, { LUX: { value: 500 } });
  await step(rt, 244, {});
  assert.strictEqual(w.calls.length, 1, 'off dwell running');
  await step(rt, 245.1, {});
  assert.deepStrictEqual(w.calls.at(-1), { deviceId: 'L', value: false });
  assert.strictEqual(w.calls.length, 2);
  // restart while already dark: the hold starts at the first value, nothing is sent on the restart pass itself
  w.store.delete(bOnId); w.store.delete(bOffId);
  Object.assign(w.items.LUX, { value: 10 }); w.registry.sync('hm', Object.values(w.items));
  w.calls.length = 0;
  save('brightness', brBase());
  const rt4 = w.mkRuntime();
  w.clock.t = T0 + 300 * MIN;
  await rt4.ready();
  await tick();
  assert.strictEqual(w.calls.length, 0, 'no command on the restart pass');
  await step(rt4, 310, {});
  assert.strictEqual(w.calls.length, 0, 'restartGuard: still dark after the wait, light stays off');
  // restartGuard off (outdoor light): the same restart switches on after the wait
  for (const r of w.store.list()) if (r.quick && r.quick.kind === 'brightness') w.store.delete(r.id);
  save('brightness', { ...brBase(), restartGuard: false });
  w.clock.t = T0 + 320 * MIN;
  const rt5 = w.mkRuntime();
  await rt5.ready();
  await tick();
  await step(rt5, 330, {});
  assert.ok(w.calls.some((c) => c.deviceId === 'L' && c.value === true), 'restartGuard off: switches on after the wait');
  w.calls.length = 0;

  // nothing ever targeted a lock or shutter
  assert.ok(w.calls.every((c) => !['LOCK', 'SH'].includes(c.deviceId)));

  // ---- summaries (one line for the list) per kind and language, deleted device
  {
    const sd = { registry: w.registry, groups: w.groups };
    const st = { ...stairsBase(), name: 'Flur', sensorIds: [id('M1'), id('M2')], lampIds: [id('L'), 'g-sw'], buttonIds: [id('B1')], keepOn: true, dark: { mode: 'lux', luxEntityId: id('LUX'), luxBelow: 30 }, window: { from: '18:00', to: '23:00' } };
    const de = quick.summarize('stairs', st, sd, 'de');
    const en = quick.summarize('stairs', st, sd, 'en');
    assert.ok(de.text.includes('M1, M2, B1') && de.text.includes('3 Min.') && de.text.includes('30 lx') && de.text.includes('18:00'), de.text);
    assert.ok(en.text.includes('3 min') && en.text.includes('30 lx') && en.text !== de.text, en.text);
    assert.deepStrictEqual(de.devices, ['L', 'Flurlichter']);
    assert.ok(quick.summarize('stairs', { ...stairsBase(), dark: { mode: 'sun', sunBelowDeg: 0 } }, sd, 'de').text.includes('Dämmerung'));
    for (const lang of ['de', 'en']) {
      const bt = quick.summarize('button', buttonBase(), sd, lang);
      const bg = quick.summarize('button', { ...buttonBase(), mode: 'toggle' }, sd, lang);
      const br = quick.summarize('brightness', { ...brBase(), window: { from: '18:00', to: '23:00' } }, sd, lang);
      assert.ok(bt.text.includes('B1') && bt.text.includes('L') && bt.text !== bg.text, bt.text);
      assert.ok(br.text.includes('50') && br.text.includes('400') && br.text.includes('18:00') && br.text.includes('LUX'), br.text);
      assert.ok(!/\{\w+\}|undefined/.test(`${bt.text}${bg.text}${br.text}`), 'no unfilled placeholder');
    }
    // a device deleted since the automation was made shows as missing, it does not throw
    const gone = quick.summarize('button', { ...buttonBase(), buttonId: 'gone', lampIds: ['gone2', id('L')] }, sd, 'en');
    assert.ok(gone.text.includes('(missing)') && gone.devices.includes('(missing)') && gone.devices.includes('L'), gone.text);
    assert.deepStrictEqual(quick.summarize('nope', {}, sd, 'en'), { text: '', devices: [] });
  }
  console.log('quick-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
