'use strict';
// Rules logic matrix: exhaustive truth tables for conditions/branches (pure engine), comparison properties,
// trigger x condition table, runtime flows (enabled/cooldown/sequences/shared targets/loops), lock/alert deny
// cases and the Climate desired() precedence. Plain node:assert, in-memory DB, injected clock and sleep, no ports.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, setSetting, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { scheduleFollowUp } = require('../lib/rules/jobs');
const { evaluate, evaluateConditionsOnly, evalConditionList, evalCondition, compare } = require('../lib/rules/engine');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');
const { zonedMs } = require('../lib/core/time');
const { desired } = require('../lib/climate/zones');

const at = (h, m, s = 0, day = 0) => Date.UTC(2026, 10, 21 + day, h - 1, m, s); // Europe/Berlin = UTC+1 in November
const tick = () => new Promise((r) => setImmediate(r));
const counts = {};
const bump = (k, n = 1) => { counts[k] = (counts[k] || 0) + n; };

// ---------------------------------------------------------------------------------------------------
// A) Condition truth tables (pure engine) against an independently written reference evaluator
// ---------------------------------------------------------------------------------------------------

// Four leaf kinds rotate so the engine's per-kind paths all take part. Each leaf knows how to make itself true/false.
function mkLeaf(n) {
  const k = n % 4;
  if (k === 0) return { cond: { kind: 'device', entityId: `e${n}`, op: '>', value: '10' }, apply: (ctx, t) => { ctx.values[`e${n}`] = t ? 20 : 5; } };
  if (k === 1) return { cond: { kind: 'variable', varId: `v${n}`, op: '=', value: '1' }, apply: (ctx, t) => { ctx.variables[`v${n}`] = t ? 1 : 0; } };
  if (k === 2) return { cond: { kind: 'device', entityId: `n${n}`, op: '!=', value: '10' }, apply: (ctx, t) => { ctx.values[`n${n}`] = t ? 5 : 10; } };
  const cond = { kind: 'weekday', days: [3] };
  return { cond, apply: (ctx, t) => { cond.days = t ? [2] : [3]; } }; // ctx.weekday is 2
}

// el: { c: combine|undefined, kids: null (leaf) | [el...] (group) }
function build(els, leaves) {
  return els.map((e) => {
    let o;
    if (e.kids) o = { kind: 'group', conditions: build(e.kids, leaves) };
    else { const l = mkLeaf(leaves.length); leaves.push(l); o = l.cond; }
    if (e.c) o.combine = e.c;
    return o;
  });
}

// Reference: split into runs at index > 0 where combine === 'OR'; run = every, list = some, empty = true.
function refPass(conds, truth) {
  if (!conds.length) return true;
  const runs = [];
  conds.forEach((c, i) => { if (i === 0 || c.combine === 'OR') runs.push([]); runs[runs.length - 1].push(c); });
  return runs.some((run) => run.every((c) => (c.kind === 'group' ? refPass(c.conditions, truth) : truth.get(c))));
}
const refVerdicts = (conds, truth) => conds.flatMap((c) => (c.kind === 'group'
  ? [...refVerdicts(c.conditions, truth), refPass(c.conditions, truth) ? 'OK' : 'DENIED']
  : [truth.get(c) ? 'OK' : 'DENIED']));

const ACT = { type: 'wait', delayS: 0 };
const TRIG = [{ type: 'time', at: '06:30' }];
const baseCtx = () => ({ values: {}, variables: {}, unreach: {}, weekday: 2, prevMinute: 389, nowMinute: 391, nowMs: 0, year: 2026, month: 11, day: 25 });

function checkShape(els, label) {
  const leaves = [];
  const conds = build(els, leaves);
  const rule = { id: 'r', triggers: TRIG, branches: [{ conditions: conds, actions: [ACT] }] };
  for (let mask = 0; mask < (1 << leaves.length); mask++) {
    const ctx = baseCtx();
    const truth = new Map();
    leaves.forEach((l, i) => { const t = Boolean((mask >> i) & 1); l.apply(ctx, t); truth.set(l.cond, t); });
    const exp = refPass(conds, truth);
    const where = `${label} mask ${mask}`;
    const r = evalConditionList(conds, ctx, '');
    assert.strictEqual(r.pass, exp, `pass ${where}`);
    assert.deepStrictEqual(r.trace.map((t) => t.verdict), refVerdicts(conds, truth), `trace order ${where}`);
    const ev = evaluate(rule, ctx);
    assert.strictEqual(ev.triggered, true, `triggered ${where}`);
    assert.strictEqual(ev.fired, exp, `fired ${where}`);
    assert.strictEqual(evaluateConditionsOnly(rule, ctx).fired, exp, `conditions only ${where}`);
    const quiet = evaluate(rule, { ...ctx, prevMinute: 391, nowMinute: 392 });
    assert.strictEqual(quiet.triggered, false, `no crossing ${where}`);
    assert.strictEqual(quiet.fired, false, `no crossing fired ${where}`);
    bump('A conditions');
  }
  bump('A shapes');
}

// flat lists n = 1..5, every AND/OR pattern; the first element carries no combine or an ignored 'OR'
for (let n = 1; n <= 5; n++) {
  for (const first of [undefined, 'OR']) {
    for (let pat = 0; pat < (1 << (n - 1)); pat++) {
      const els = [{ c: first, kids: null }];
      for (let i = 1; i < n; i++) els.push({ c: (pat >> (i - 1)) & 1 ? 'OR' : (i % 2 ? 'AND' : undefined), kids: null });
      checkShape(els, `flat n=${n} first=${first} pat=${pat}`);
    }
  }
}

// one group level: 1..3 outer elements, each a leaf or a group of 0..3 leaves, every combine pattern, <= 5 leaves
const groupOf = (k, pat, firstC) => ({ kids: Array.from({ length: k }, (_, i) => ({ c: i === 0 ? firstC : ((pat >> (i - 1)) & 1 ? 'OR' : 'AND'), kids: null })) });
const options = (firstC) => {
  const o = [{ kids: null, tag: 'L' }];
  for (let k = 0; k <= 3; k++) for (let pat = 0; pat < Math.max(1, 1 << Math.max(0, k - 1)); pat++) o.push({ ...groupOf(k, pat, firstC), tag: `G${k}.${pat}` });
  return o;
};
for (const firstC of [undefined, 'OR']) {
  const opts = options(firstC);
  const leafCount = (o) => (o.kids ? o.kids.length : 1);
  const walk = (size, picked) => {
    if (picked.length === size) {
      if (picked.reduce((a, o) => a + leafCount(o), 0) > 5) return;
      for (let pat = 0; pat < (1 << (size - 1)); pat++) {
        const els = picked.map((o, i) => ({ c: i === 0 ? firstC : ((pat >> (i - 1)) & 1 ? 'OR' : 'AND'), kids: o.kids }));
        checkShape(els, `group ${picked.map((o) => o.tag).join('|')} pat=${pat} first=${firstC}`);
      }
      return;
    }
    for (const o of opts) walk(size, [...picked, o]);
  };
  for (let size = 1; size <= 3; size++) walk(size, []);
}

// two group levels: the engine recurses (the schema allows one level only, see the validator check below)
const L = (c) => ({ c, kids: null });
for (let pat = 0; pat < 8; pat++) {
  const [c1, c2, c3] = [0, 1, 2].map((i) => ((pat >> i) & 1 ? 'OR' : 'AND'));
  checkShape([L(), { c: c1, kids: [L(), { c: c2, kids: [L(), L(c3)] }] }], `deep A,[B,[C,D]] pat=${pat}`);
  checkShape([{ kids: [{ kids: [L(), L(c3)] }, L(c2)] }, L(c1)], `deep [[A,B],C],D pat=${pat}`);
}

// the validator really does reject what the engine tolerates
{
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', extractEntities(systemState()));
  const nested = { name: 'x', triggers: TRIG, branches: [{ conditions: [{ kind: 'group', conditions: [{ kind: 'group', conditions: [] }] }], actions: [] }] };
  const v = validateRule(nested, { registry, variables: new Variables({ db, bus }), groups: new Groups({ db, registry }), calendar: new Calendar({ db }), notify: new Notify({ db, fetchImpl: async () => {} }) });
  assert.ok(!v.ok && v.errors.some((e) => /one level/.test(e.message)), 'depth-2 groups are rejected by the schema');
}

// branch matrix: 1..3 single-leaf branches, with and without SONST
for (let nb = 1; nb <= 3; nb++) {
  for (const sonst of [false, true]) {
    for (let mask = 0; mask < (1 << nb); mask++) {
      const leaves = [];
      const branches = Array.from({ length: nb }, () => ({ conditions: build([{ kids: null }], leaves), actions: [ACT] }));
      if (sonst) branches.push({ conditions: [], actions: [ACT] });
      const ctx = baseCtx();
      leaves.forEach((l, i) => l.apply(ctx, Boolean((mask >> i) & 1)));
      let want = -1;
      for (let b = 0; b < nb; b++) if ((mask >> b) & 1) { want = b; break; }
      if (want === -1 && sonst) want = nb;
      const ev = evaluate({ id: 'r', triggers: TRIG, branches }, ctx);
      assert.strictEqual(ev.branchIndex, want, `branch nb=${nb} sonst=${sonst} mask=${mask}`);
      assert.strictEqual(ev.fired, want !== -1);
      const skipRow = ev.trace.some((t) => t.verdict === 'SKIP' && t.scope === 'Weitere Zweige');
      assert.strictEqual(skipRow, want !== -1 && want < branches.length - 1, `Weitere Zweige nb=${nb} sonst=${sonst} mask=${mask}`);
      bump('A branch cases');
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// B) Comparison properties
// ---------------------------------------------------------------------------------------------------
const GRID = [-1, 0, 19.9, 20, 20.1, 100];
for (const x of GRID) {
  assert.strictEqual(compare(x, '<', '20'), !compare(x, '>=', '20'), `< vs >= at ${x}`);
  assert.strictEqual(compare(x, '>', '20'), !compare(x, '<=', '20'), `> vs <= at ${x}`);
  assert.strictEqual(compare(x, '=', '20'), !compare(x, '!=', '20'), `= vs != at ${x}`);
  assert.strictEqual(compare(x, '<', '20'), x < 20);
  assert.strictEqual(compare(x, '>=', '20'), x >= 20);
  assert.strictEqual(compare(x, '=', '20'), x === 20);
  bump('B numeric');
}
assert.ok(compare(20, '>=', '20') && compare(20, '<=', '20') && !compare(20, '<', '20') && !compare(20, '>', '20'), 'threshold is inclusive only for >= and <=');
for (const s of ['OPEN', 'CLOSED', 'TILTED']) {
  assert.strictEqual(compare(s, '=', 'OPEN'), s === 'OPEN');
  assert.strictEqual(compare(s, '!=', 'OPEN'), s !== 'OPEN');
  assert.strictEqual(compare(s, '=', 'OPEN'), !compare(s, '!=', 'OPEN'));
  bump('B string');
}
for (const missing of [undefined, null]) {
  for (const op of ['<', '<=', '>', '>=', '=', '!=']) assert.strictEqual(compare(missing, op, '20'), false, `${missing} ${op}`);
}
for (const op of ['=', '!=']) {
  const ctx = { values: { dev: 20 }, unreach: { dev: true } };
  assert.strictEqual(evalCondition({ kind: 'device', entityId: 'dev', op, value: '20' }, ctx, '1').pass, false, `unreachable ${op}`);
  ctx.unreach = {};
  assert.strictEqual(evalCondition({ kind: 'device', entityId: 'dev', op, value: '20' }, ctx, '1').pass, op === '=', `reachable ${op}`);
}
// De Morgan with != leaves
for (const ta of [false, true]) {
  for (const tb of [false, true]) {
    const ctx = { values: { a: ta ? 5 : 6, b: tb ? 5 : 6 }, unreach: {}, variables: {}, weekday: 2 };
    const A = (op) => ({ kind: 'device', entityId: 'a', op, value: '5' });
    const B = (op) => ({ kind: 'device', entityId: 'b', op, value: '5' });
    const pass = (conds) => evalConditionList(conds, ctx, '').pass;
    assert.strictEqual(pass([A('='), { ...B('='), combine: 'AND' }]), !pass([A('!='), { ...B('!='), combine: 'OR' }]), `!(A and B) = !A or !B (${ta},${tb})`);
    assert.strictEqual(pass([A('='), { ...B('='), combine: 'OR' }]), !pass([A('!='), { ...B('!='), combine: 'AND' }]), `!(A or B) = !A and !B (${ta},${tb})`);
    bump('B De Morgan');
  }
}

// ---------------------------------------------------------------------------------------------------
// C) Trigger x condition pass/fail table
// ---------------------------------------------------------------------------------------------------
const trigCtx = (o = {}) => ({ ...baseCtx(), prevValues: {}, timeProfiles: {}, onceFired: new Set(), sunriseMin: 390, sunsetMin: 1000, ...o });
const ROWS = [
  ['daily crossing', { type: 'time', at: '06:30' }, {}, true],
  ['daily other time', { type: 'time', at: '07:00' }, {}, false],
  ['interval', { type: 'time', mode: 'interval', everyMin: 30 }, {}, true],
  ['once today', { type: 'time', mode: 'once', date: '2026-11-25', at: '06:30' }, {}, true],
  ['once already fired', { type: 'time', mode: 'once', date: '2026-11-25', at: '06:30' }, { onceFired: new Set(['r:0']) }, false],
  ['yearly', { type: 'time', mode: 'yearly', month: 11, day: 25, at: '06:30' }, {}, true],
  ['monthly', { type: 'time', mode: 'monthly', everyMonth: 1, day: 25, at: '06:30' }, {}, true],
  ['profile', { type: 'time', profileId: 'p1' }, { timeProfiles: { p1: { mode: 'daily', at: '06:30' } } }, true],
  ['astro', { type: 'astro', event: 'sunrise', offsetMin: 0 }, {}, true],
  ['event =', { type: 'event', entityId: 'x', op: '=', to: '5' }, { prevValues: { x: 4 }, values: { x: 5 } }, true],
  ['event = unchanged', { type: 'event', entityId: 'x', op: '=', to: '5' }, { prevValues: { x: 5 }, values: { x: 5 } }, false],
  ['event >', { type: 'event', entityId: 'x', op: '>', to: 10 }, { prevValues: { x: 5 }, values: { x: 15 } }, true],
  ['event >=', { type: 'event', entityId: 'x', op: '>=', to: 10 }, { prevValues: { x: 5 }, values: { x: 10 } }, true],
  ['event !=', { type: 'event', entityId: 'x', op: '!=', to: 5 }, { prevValues: { x: 5 }, values: { x: 6 } }, true],
  ['wechselt', { type: 'event', entityId: 'x' }, { prevValues: { x: 1 }, values: { x: 2 } }, true],
  ['ref', { type: 'event', entityId: 'x', op: '>', ref: { entityId: 'y' } }, { prevValues: { x: 5, y: 10 }, values: { x: 15, y: 10 } }, true],
  ['keypress', { type: 'keypress', entityId: 'k', events: ['KEY_PRESS_SHORT'] }, { keypress: { entityId: 'k', channelEventType: 'KEY_PRESS_SHORT' } }, true],
  ['keypress other type', { type: 'keypress', entityId: 'k', events: ['KEY_PRESS_SHORT'] }, { keypress: { entityId: 'k', channelEventType: 'KEY_PRESS_LONG' } }, false],
  ['webhook', { type: 'webhook', name: 'w' }, { webhook: { name: 'w' } }, true],
  ['manual', { type: 'manual' }, {}, false],
];
for (const [name, trig, patch, fires] of ROWS) {
  for (const condPass of [true, false]) {
    const leaves = [];
    const conds = build([{ kids: null }], leaves);
    const ctx = trigCtx(patch);
    ctx.values = { ...ctx.values, ...(patch.values || {}) };
    leaves[0].apply(ctx, condPass);
    const ev = evaluate({ id: 'r', triggers: [trig], branches: [{ conditions: conds, actions: [ACT] }] }, ctx);
    assert.strictEqual(ev.triggered, fires, `${name}: triggered`);
    assert.strictEqual(ev.fired, fires && condPass, `${name} cond=${condPass}: fired`);
    bump('C table');
  }
}
{
  const ctx = trigCtx({ prevValues: { x: 5 }, values: { x: 15 } });
  const ev = evaluate({ id: 'r', triggers: [{ type: 'time', at: '06:30' }, { type: 'event', entityId: 'x', op: '>', to: 10 }], branches: [{ conditions: [], actions: [ACT] }] }, ctx);
  assert.deepStrictEqual(ev.firedTriggerIndexes, [0, 1], 'two triggers both reported');
}

// edge sequences: the engine fed value by value, like consecutive passes
function sequence(trig, values, { nowStep = 1000 } = {}) {
  const out = [];
  let prev = {};
  let state = {};
  values.forEach((v, i) => {
    const ctx = { ...baseCtx(), prevMinute: 391, nowMinute: 392, values: { x: v }, prevValues: prev, triggerState: state, nowMs: i * nowStep };
    const ev = evaluate({ id: 'r', triggers: [trig], branches: [{ conditions: [], actions: [ACT] }] }, ctx);
    out.push(ev.fired);
    state = { ...state, ...ev.triggerState };
    prev = ctx.values;
  });
  return { out, state };
}
assert.deepStrictEqual(sequence({ type: 'event', entityId: 'x', op: '!=', to: 5 }, [5, 6, 7, 5, 8]).out, [false, true, false, false, true], '!= edge');
assert.deepStrictEqual(sequence({ type: 'event', entityId: 'x', op: '>=', to: 10 }, [9, 10, 11]).out, [false, true, false], '>= fires exactly at the threshold');
assert.deepStrictEqual(sequence({ type: 'event', entityId: 'x', op: '<', to: 10 }, [11, 10, 9]).out, [false, false, true], '< does not fire exactly at the threshold');
assert.deepStrictEqual(sequence({ type: 'event', entityId: 'x' }, [1, 1, 2, 2, 3]).out, [false, false, true, false, true], 'wechselt: not on first observation, only on change');
{
  const trig = { type: 'event', entityId: 'x', op: '<', to: 18, hysteresis: 2 };
  assert.deepStrictEqual(sequence(trig, [17, 19, 20, 17]).out, [true, false, false, true], 'hysteresis < 18 h=2');
  assert.strictEqual(sequence(trig, [17, 19]).state['r:0'].active, true, '19 stays active');
  assert.strictEqual(sequence(trig, [17, 19, 20]).state['r:0'].active, false, '20 releases');
}
{
  // B1: with dwell + hysteresis, =/!= release against `to` itself, not to+h
  const eq = sequence({ type: 'event', entityId: 'x', op: '=', to: 20, dwellS: 60, hysteresis: 1 }, new Array(300).fill(20)).out;
  assert.strictEqual(eq.filter(Boolean).length, 1, '= held at target fires exactly once');
  const ne = sequence({ type: 'event', entityId: 'x', op: '!=', to: 5, dwellS: 2, hysteresis: 1 }, [6, 6, 6, 6, 5, 6, 6, 6]).out;
  assert.deepStrictEqual(ne, [false, false, true, false, false, false, false, true], '!= releases when the value returns to `to`');
}
bump('C sequences', 5);

// ---------------------------------------------------------------------------------------------------
// D/E) Runtime flows with a real Arbiter and a recording send
// ---------------------------------------------------------------------------------------------------
function setup(t0, db = openDb(':memory:'), { sleep = async () => {} } = {}) {
  const clock = { t: t0 };
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  registry.sync('hm', extractEntities(systemState()));
  const calls = [];
  const arbiter = new Arbiter({ db, bus, registry, now: () => clock.t, send: async (e, target) => { calls.push({ deviceId: e.deviceId, target }); return { path: '/p' }; } });
  const calendar = new Calendar({ db, now: () => clock.t });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const fetched = [];
  const notify = new Notify({ db, fetchImpl: async (...a) => { fetched.push(a); } });
  const store = new RuleStore({ db, bus, now: () => clock.t });
  const rt = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store, now: () => clock.t, sleep });
  const deps = { registry, variables, groups, calendar, notify };
  const id = (deviceId, field) => registry.list().find((e) => e.deviceId === deviceId && e.field === field).id;
  const mk = (rule) => {
    const v = validateRule({ enabled: true, ...rule }, deps);
    assert.ok(v.ok, JSON.stringify(v.errors));
    return store.save(v.rule);
  };
  const eval_ = async () => { await rt.evaluateAll(); await tick(); };
  const rows = (verdict, ruleId) => store.queryLog({ limit: 1000, verdict: verdict || '', ruleId: ruleId || '' }).rows;
  return { db, clock, bus, registry, arbiter, calendar, variables, notify, store, rt, calls, fetched, id, mk, eval_, rows };
}

const lampOn = (c) => [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true }];
const mkRule = (c, trig, extra = {}, actions) => c.mk({ name: extra.name || 'R', triggers: [trig], branches: [{ conditions: [], actions: actions || lampOn(c) }], ...extra });
const tempItem = extractEntities(systemState()).find((i) => i.deviceId === 'THERMO' && i.field === 'actualTemperature');
const contactItem = extractEntities(systemState()).find((i) => i.deviceId === 'CONTACT' && i.field === 'windowState');
const stepTemp = async (c, s, v) => { c.clock.t = at(6, 0, s); if (v !== undefined) c.registry.sync('hm', [{ ...tempItem, value: v }]); await c.eval_(); return c.calls.length; };
const contactIs = (c, op, value) => ({ kind: 'device', entityId: c.id('CONTACT', 'windowState'), op, value });
const tempRule = (c, extra = {}, trigExtra = {}) => mkRule(c, { type: 'event', entityId: c.id('THERMO', 'actualTemperature'), op: '>', to: 25, ...trigExtra }, extra);

(async () => {
  // D1) a disabled rule never fires, whichever trigger kind; an enabled twin proves the drive really fires
  assert.strictEqual(setup(at(6, 0)).calendar.context(at(7, 39, 10)).sunriseMin, 459, 'astro fixture: sunrise 07:39 in Berlin');
  const crossAt = async (c, hh, mm) => { c.clock.t = at(hh, mm, 10); await c.eval_(); };
  const KINDS = [
    ['daily', at(6, 29, 50), () => ({ type: 'time', at: '06:30' }), (c) => crossAt(c, 6, 30)],
    ['interval', at(6, 29, 50), () => ({ type: 'time', mode: 'interval', everyMin: 1 }), (c) => crossAt(c, 6, 30)],
    ['astro', at(7, 38, 50), () => ({ type: 'astro', event: 'sunrise' }), (c) => crossAt(c, 7, 39)],
    ['once', at(6, 29, 50), () => ({ type: 'time', mode: 'once', date: '2026-11-21', at: '06:30' }), (c) => crossAt(c, 6, 30)],
    ['event >', at(6, 0), (c) => ({ type: 'event', entityId: c.id('THERMO', 'actualTemperature'), op: '>', to: 25 }), (c) => stepTemp(c, 10, 26)],
    ['event =', at(6, 0), (c) => ({ type: 'event', entityId: c.id('THERMO', 'actualTemperature'), op: '=', to: 30 }), (c) => stepTemp(c, 10, 30)],
    ['wechselt', at(6, 0), (c) => ({ type: 'event', entityId: c.id('THERMO', 'actualTemperature') }), (c) => stepTemp(c, 10, 22)],
    ['keypress', at(6, 0), (c) => ({ type: 'keypress', entityId: c.id('BTN', 'keypress'), events: ['KEY_PRESS_SHORT'] }),
      async (c) => { await c.rt.evaluateAll({ keypress: { entityId: c.id('BTN', 'keypress'), channelEventType: 'KEY_PRESS_SHORT' } }); await tick(); }],
  ];
  for (const [name, t0, trig, drive] of KINDS) {
    for (const enabled of [true, false]) {
      const c = setup(t0);
      c.registry.sync('hm', [{ deviceId: 'BTN', channelIndex: 1, field: 'keypress', capability: 'button', name: 'Taster', value: null }]);
      const rule = mkRule(c, trig(c), { enabled });
      await c.rt.ready();
      await drive(c);
      if (enabled) assert.strictEqual(c.calls.length, 1, `${name}: the enabled twin fires`);
      else {
        assert.strictEqual(c.calls.length, 0, `${name}: disabled sends nothing`);
        assert.strictEqual(c.rows('fired').length + c.rows('denied').length, 0, `${name}: no fired/denied rows`);
        assert.strictEqual(c.store.onceFiredKeys().size, 0, `${name}: once_fired unset`);
        assert.strictEqual(c.store.get(rule.id).lastFired, null);
      }
      bump('D disabled kinds');
    }
  }
  // enabling later: the edge that already passed does not fire, a fresh one does
  {
    const c = setup(at(6, 0));
    const rule = tempRule(c, { enabled: false });
    await c.rt.ready();
    await stepTemp(c, 10, 26);
    c.store.setEnabled(rule.id, true);
    assert.strictEqual(await stepTemp(c, 20), 0, 'still above 25: the old edge is gone');
    await stepTemp(c, 30, 24);
    assert.strictEqual(await stepTemp(c, 40, 26), 1, 'a fresh edge fires');
    const d = setup(at(6, 29, 50));
    const dr = mkRule(d, { type: 'time', at: '06:30' }, { enabled: false });
    await d.rt.ready();
    await crossAt(d, 6, 30);
    d.store.setEnabled(dr.id, true);
    d.clock.t = at(6, 30, 30);
    await d.eval_();
    assert.strictEqual(d.calls.length, 0, 'the passed minute does not fire after enabling');
    d.clock.t = at(6, 29, 50, 1); await d.eval_();
    d.clock.t = at(6, 30, 10, 1); await d.eval_();
    assert.strictEqual(d.calls.length, 1, 'next day fires');
  }
  // a rule without actions is never evaluated; runNow on a disabled rule runs (documented in rules/runtime.js)
  {
    const c = setup(at(6, 29, 50));
    const bare = c.mk({ name: 'Leer', triggers: [{ type: 'time', at: '06:30' }], branches: [{ conditions: [], actions: [] }] });
    await c.rt.ready();
    await crossAt(c, 6, 30);
    assert.strictEqual(c.rows('fired').length + c.rows('denied').length + c.rows('error').length, 0);
    assert.strictEqual(c.store.get(bare.id).lastFired, null);
    assert.deepStrictEqual(c.rt.runNow(bare.id).ok, false, 'runNow refuses a rule without actions');
    const off = mkRule(c, { type: 'time', at: '06:30' }, { enabled: false, name: 'Aus' });
    const r = c.rt.runNow(off.id);
    assert.ok(r.ok); await r.done;
    assert.strictEqual(c.calls.length, 1, 'runNow runs a disabled rule');
  }

  // D2) cooldown table
  {
    // edge lost: 26 fires, 24, 26 inside the cooldown is denied, and after the cooldown the edge is gone
    const c = setup(at(6, 0));
    const rule = tempRule(c, { cooldownSeconds: 120 });
    await c.rt.ready();
    assert.strictEqual(await stepTemp(c, 10, 26), 1);
    await stepTemp(c, 20, 24);
    assert.strictEqual(await stepTemp(c, 30, 26), 1, 'inside the cooldown: not sent');
    assert.strictEqual(c.rows('denied', rule.id).filter((r) => r.message.includes('Sperrzeit')).length, 1);
    assert.strictEqual(await stepTemp(c, 200), 1, 'after the cooldown the lost edge does not come back');
    // repeat: level-triggered, fires again once the cooldown is over
    const r2 = setup(at(6, 0));
    tempRule(r2, { cooldownSeconds: 120 }, { repeat: true });
    await r2.rt.ready();
    assert.strictEqual(await stepTemp(r2, 10, 26), 1);
    assert.strictEqual(await stepTemp(r2, 20), 1);
    assert.strictEqual(r2.rows('denied').length, 1);
    assert.strictEqual(await stepTemp(r2, 140), 2, 'repeat:true fires again after the cooldown');
  }
  {
    // failed conditions do not arm the cooldown
    const c = setup(at(6, 29, 50));
    const rule = c.mk({ name: 'Zu', triggers: [{ type: 'time', mode: 'interval', everyMin: 1 }], branches: [{ conditions: [contactIs(c, '=', 'CLOSED')], actions: lampOn(c) }] });
    await c.rt.ready();
    await crossAt(c, 6, 30);
    assert.strictEqual(c.rows('denied', rule.id).filter((r) => r.message.includes('Bedingung')).length, 1);
    assert.strictEqual(c.rt.cooldown.get(rule.id), undefined, 'not armed');
    c.registry.sync('hm', [{ ...contactItem, value: 'CLOSED' }]);
    await crossAt(c, 6, 31);
    assert.strictEqual(c.calls.length, 1, 'fires right away, no cooldown in the way');
  }
  {
    // cooldown 0 fires every minute
    const c = setup(at(6, 29, 50));
    mkRule(c, { type: 'time', mode: 'interval', everyMin: 1 }, { cooldownSeconds: 0 });
    await c.rt.ready();
    for (const m of [30, 31, 32]) await crossAt(c, 6, m);
    assert.strictEqual(c.calls.length, 3);
    // cooldownSeconds null takes the setting
    const s = setup(at(6, 29, 50));
    const rule = mkRule(s, { type: 'time', mode: 'interval', everyMin: 1 });
    assert.strictEqual(rule.cooldownSeconds, null);
    s.rt.setSettings({ cooldownSeconds: 300 });
    await s.rt.ready();
    await crossAt(s, 6, 30);
    assert.strictEqual(s.rt.cooldown.get(rule.id), at(6, 30, 10) + 300000);
    for (const m of [31, 32, 33, 34, 35, 36]) await crossAt(s, 6, m);
    assert.strictEqual(s.calls.length, 2, 'fires at 06:30 and again at 06:35 (cooldown over)');
    assert.strictEqual(s.rows('denied').length, 5);
  }
  {
    // armed by runNow
    const c = setup(at(6, 29, 50));
    // default cooldown 60 s -> 1 s (owner approval 2026-12-06): the 20 s gap needs an explicit 60 s cooldown to stay held back
    const rule = mkRule(c, { type: 'time', at: '06:30' }, { cooldownSeconds: 60 });
    await c.rt.ready();
    const r = c.rt.runNow(rule.id); await r.done;
    assert.ok(c.rt.cooldown.get(rule.id) > c.clock.t);
    await crossAt(c, 6, 30);
    assert.strictEqual(c.calls.length, 1, 'the crossing is held back by the runNow cooldown');
    assert.ok(c.rows('denied').some((x) => x.message.includes('Sperrzeit')));
    // armed by webhook
    const w = setup(at(6, 0));
    mkRule(w, { type: 'webhook', name: 'hook' });
    await w.rt.ready();
    assert.strictEqual(w.rt.webhook('hook', { actor: 't' }).status, 200);
    await tick();
    const again = w.rt.webhook('hook', { actor: 't' });
    await tick();
    assert.ok(/cooling down/.test(again.reply), again.reply);
    assert.strictEqual(w.calls.length, 1);
    // a new runtime on the same db starts with no cooldown
    const a = setup(at(6, 29, 50));
    mkRule(a, { type: 'time', mode: 'interval', everyMin: 1 }, { cooldownSeconds: 60 }); // explicit 60 s: default is 1 s now (owner approval 2026-12-06)
    await a.rt.ready();
    await crossAt(a, 6, 30);
    assert.strictEqual(a.calls.length, 1);
    const b = setup(at(6, 31, 5), a.db); // inside a's cooldown (until 06:31:10)
    await b.rt.ready();
    await tick();
    assert.strictEqual(b.calls.length, 1, 'cooldown is in-memory only');
  }
  {
    // a once trigger that is denied (condition / cooldown / skip) is not marked; a fire marks it
    const open = (c) => c.mk({ name: 'Einmal', triggers: [{ type: 'time', mode: 'once', date: '2026-11-21', at: '06:30' }],
      branches: [{ conditions: [contactIs(c, '=', 'CLOSED')], actions: lampOn(c) }] });
    let c = setup(at(6, 29, 50));
    open(c);
    await c.rt.ready();
    await crossAt(c, 6, 30);
    assert.strictEqual(c.rows('denied').length, 1);
    assert.strictEqual(c.store.onceFiredKeys().size, 0, 'condition denied: not marked');

    c = setup(at(6, 29, 50));
    let rule = mkRule(c, { type: 'time', mode: 'once', date: '2026-11-21', at: '06:30' }, { cooldownSeconds: 60 }); // explicit 60 s: default 1 s (owner approval 2026-12-06)
    await c.rt.ready();
    await c.rt.runNow(rule.id).done;
    await crossAt(c, 6, 30);
    assert.ok(c.rows('denied').some((x) => x.message.includes('Sperrzeit')));
    assert.strictEqual(c.store.onceFiredKeys().size, 0, 'cooldown denied: not marked');

    c = setup(at(6, 29, 50));
    rule = mkRule(c, { type: 'time', mode: 'once', date: '2026-11-21', at: '06:30' });
    await c.rt.ready();
    c.rt.addSkip({ ruleId: rule.id, from: at(6, 0), until: at(7, 0), by: 'T' });
    await crossAt(c, 6, 30);
    assert.ok(c.rows('denied').some((x) => x.message.includes('Übersprungen')));
    assert.strictEqual(c.store.onceFiredKeys().size, 0, 'skip denied: not marked');
    assert.strictEqual(c.calls.length, 0);

    c = setup(at(6, 29, 50));
    rule = mkRule(c, { type: 'time', mode: 'once', date: '2026-11-21', at: '06:30' });
    await c.rt.ready();
    await crossAt(c, 6, 30);
    assert.ok(c.store.onceFiredKeys().has(`${rule.id}:0`), 'a real fire marks the once trigger');
  }

  // D3) action sequences with a controllable sleep
  const gated = () => {
    const sleeps = [];
    const gates = [];
    return { sleeps, gates, sleep: (ms) => { sleeps.push(ms); return new Promise((r) => gates.push(r)); }, release: async () => { gates.shift()(); await tick(); } };
  };
  const running = (c) => getSetting(c.db, 'rules.running', {});
  const seqActions = (c) => [
    { type: 'switch', entityId: c.id('LAMP', 'on'), on: true },
    { type: 'switch', entityId: c.id('LAMP', 'on'), on: false, delayS: 30 },
    { type: 'wait', delayS: 10 },
    { type: 'heating', entityId: c.id('H1', 'setPointTemperature'), setPoint: 21 },
  ];
  {
    const g = gated();
    const c = setup(at(6, 29, 50), undefined, { sleep: g.sleep });
    const rule = mkRule(c, { type: 'time', at: '06:30' }, {}, seqActions(c));
    await c.rt.ready();
    c.clock.t = at(6, 30, 10);
    const p = c.rt.evaluateAll();
    await tick();
    assert.deepStrictEqual(c.calls, [{ deviceId: 'LAMP', target: { value: true } }]);
    assert.deepStrictEqual(g.sleeps, [30000]);
    assert.ok(rule.id in running(c), 'rules.running is set while waiting');
    await g.release();
    assert.deepStrictEqual(c.calls.map((x) => x.target.value), [true, false]);
    assert.deepStrictEqual(g.sleeps, [30000, 10000]);
    await g.release();
    await p;
    assert.deepStrictEqual(c.calls.map((x) => x.deviceId), ['LAMP', 'LAMP', 'H1']);
    assert.strictEqual(c.calls[2].target.value, 21);
    assert.deepStrictEqual(running(c), {}, 'rules.running is cleared');
    assert.ok(c.rows('fired').some((x) => x.message.includes('4 von 4')));
  }
  {
    // a failing action does not stop the later ones
    const c = setup(at(6, 29, 50));
    c.variables.save({ id: 'v1', name: 'Modus', type: 'number', value: 0 });
    const rule = mkRule(c, { type: 'time', at: '06:30' }, {}, [
      ...lampOn(c), { type: 'variable', varId: 'v1', value: '1' }, { type: 'heating', entityId: c.id('H1', 'setPointTemperature'), setPoint: 21 }]);
    c.variables.delete('v1');
    await c.rt.ready();
    await crossAt(c, 6, 30);
    assert.deepStrictEqual(c.calls.map((x) => x.deviceId), ['LAMP', 'H1']);
    assert.ok(c.rows('error', rule.id).some((x) => x.message.startsWith('Aktion fehlgeschlagen')));
    assert.ok(c.rows('fired', rule.id).some((x) => x.message.includes('2 von 3')));
  }
  {
    // no condition re-check after a delay; disabling mid-sequence does not stop it
    // owner decision O1: pinned as current behaviour (not an endorsement)
    for (const how of ['condition changes', 'rule disabled']) {
      const g = gated();
      const c = setup(at(6, 29, 50), undefined, { sleep: g.sleep });
      const rule = c.mk({ name: 'Mit Bedingung', triggers: [{ type: 'time', at: '06:30' }], branches: [{ conditions: [contactIs(c, '=', 'OPEN')],
        actions: [...lampOn(c), { type: 'switch', entityId: c.id('LAMP', 'on'), on: false, delayS: 30 }] }] });
      await c.rt.ready();
      c.clock.t = at(6, 30, 10);
      const p = c.rt.evaluateAll();
      await tick();
      assert.strictEqual(c.calls.length, 1);
      if (how === 'condition changes') c.registry.sync('hm', [{ ...contactItem, value: 'CLOSED' }]);
      else c.store.setEnabled(rule.id, false);
      await g.release();
      await p;
      assert.deepStrictEqual(c.calls.map((x) => x.target.value), [true, false], `${how}: the remaining action is still sent`);
    }
  }
  {
    // restart pass: a delayed unlock is still skipped, the LOCKED action goes out
    const c = setup(at(6, 30, 10));
    const lock = c.id('LOCK', 'lockState');
    mkRule(c, { type: 'time', at: '06:30' }, {}, [{ type: 'lock', entityId: lock, targetLockState: 'UNLOCKED', delayS: 30 }, { type: 'lock', entityId: lock, targetLockState: 'LOCKED' }]);
    setSetting(c.db, 'rules.lastEval', at(6, 28, 10));
    await c.rt.ready();
    await tick();
    assert.deepStrictEqual(c.calls, [{ deviceId: 'LOCK', target: { value: 'LOCKED' } }], 'no unlock on the restart pass');
    assert.ok(c.rows('fired').some((x) => x.detail.includes('skipped: restart pass')));
  }

  // D4) two rules, one target
  {
    const c = setup(at(6, 29, 50));
    const lamp = c.id('LAMP', 'on');
    const a = mkRule(c, { type: 'time', at: '06:30' }, { name: 'A' }, [{ type: 'switch', entityId: lamp, on: true }]);
    const b = mkRule(c, { type: 'time', at: '06:30' }, { name: 'B' }, [{ type: 'switch', entityId: lamp, on: false }]);
    c.registry.sync('hm', [{ ...extractEntities(systemState()).find((i) => i.deviceId === 'LAMP'), value: true }]);
    c.arbiter.release(lamp); // the sync above looked like a manual change
    await c.rt.ready();
    await crossAt(c, 6, 30);
    assert.deepStrictEqual(c.calls.map((x) => x.target.value), [true, false], 'same pass: A then B (store position)');
    const hist = c.arbiter.history({ entityId: lamp }).filter((h) => h.source === 'rule');
    assert.deepStrictEqual(hist.map((h) => [h.source, h.actor]).sort(), [['rule', a.id], ['rule', b.id]].sort());
    assert.strictEqual(c.arbiter.getLease(lamp), null, 'rules never take a lease');
    // the echo of the last command explains the earlier one as superseded
    c.registry.sync('hm', [{ ...extractEntities(systemState()).find((i) => i.deviceId === 'LAMP'), value: false }]);
    const byActor = Object.fromEntries(c.arbiter.history({ entityId: lamp }).map((h) => [h.actor, h.status]));
    assert.deepStrictEqual([byActor[a.id], byActor[b.id]], ['superseded', 'echoed']);
    assert.strictEqual(c.arbiter.getLease(lamp), null, 'an explained echo is not a manual change');
  }
  {
    // scene vs rule: both go out
    const c = setup(at(6, 29, 50));
    const lamp = c.id('LAMP', 'on');
    mkRule(c, { type: 'time', at: '06:30' }, { name: 'Regel' }, [{ type: 'switch', entityId: lamp, on: true }]);
    const scene = mkRule(c, { type: 'manual' }, { name: 'Szene' }, [{ type: 'switch', entityId: lamp, on: false }]);
    await c.rt.ready();
    await crossAt(c, 6, 30);
    await c.rt.runNow(scene.id, { source: 'scene', actor: 'Anna' }).done;
    assert.deepStrictEqual(c.calls.map((x) => x.target.value), [true, false]);
    assert.deepStrictEqual(c.arbiter.history({ entityId: lamp }).map((h) => h.source).sort(), ['rule', 'scene']);
  }
  {
    // a manual lease holds back rule and scene; respectOverride:false goes out
    const c = setup(at(6, 29, 50));
    const lamp = c.id('LAMP', 'on');
    mkRule(c, { type: 'time', at: '06:30' }, { name: 'Regel' }, [{ type: 'switch', entityId: lamp, on: true }]);
    mkRule(c, { type: 'time', at: '06:30' }, { name: 'Stur', respectOverride: false }, [{ type: 'switch', entityId: lamp, on: true }]);
    const scene = mkRule(c, { type: 'manual' }, { name: 'Szene' }, [{ type: 'switch', entityId: lamp, on: true }]);
    await c.rt.ready();
    await c.arbiter.command({ entityId: lamp, value: false });
    assert.ok(c.arbiter.getLease(lamp));
    c.calls.length = 0;
    await crossAt(c, 6, 30);
    await c.rt.runNow(scene.id, { source: 'scene', actor: 'Anna' }).done;
    assert.strictEqual(c.calls.length, 1, 'only the respectOverride:false rule is sent');
    const st = c.arbiter.history({ entityId: lamp }).filter((h) => h.source !== 'manual');
    assert.deepStrictEqual(st.map((h) => `${h.source}:${h.status === 'skipped' ? 'skipped' : 'sent'}`).sort(), ['rule:sent', 'rule:skipped', 'scene:skipped']);
  }
  {
    // a 3-branch rule sends exactly one action set
    const c = setup(at(6, 29, 50));
    const rule = c.mk({ name: 'Drei', triggers: [{ type: 'time', at: '06:30' }], branches: [
      { conditions: [contactIs(c, '=', 'OPEN')], actions: lampOn(c) },
      { conditions: [contactIs(c, '!=', 'CLOSED')], actions: [{ type: 'heating', entityId: c.id('H1', 'setPointTemperature'), setPoint: 22 }] },
      { conditions: [], actions: [{ type: 'dim', entityId: c.id('DIMMER', 'dimLevel'), level: 30 }] }] });
    await c.rt.ready();
    await crossAt(c, 6, 30);
    assert.deepStrictEqual(c.calls, [{ deviceId: 'LAMP', target: { value: true } }]);
    assert.ok(c.rows('fired', rule.id)[0].message.includes('WENN 1'));
  }

  // D5) loops: variable ping-pong
  for (const cooldownSeconds of [undefined, 0]) {
    const c = setup(at(6, 0));
    c.variables.save({ id: 'a', name: 'A', type: 'number', value: 0 });
    c.variables.save({ id: 'b', name: 'B', type: 'number', value: 0 });
    const pingPong = (name, watch, clear, raise) => mkRule(c, { type: 'event', entityId: `var:${watch}`, op: '=', to: '1' }, { name, ...(cooldownSeconds === undefined ? {} : { cooldownSeconds }) },
      [{ type: 'variable', varId: watch, value: '0' }, { type: 'variable', varId: raise, value: '1' }]);
    const r1 = pingPong('R1', 'a', 'a', 'b');
    const r2 = pingPong('R2', 'b', 'b', 'a');
    await c.rt.ready();
    c.variables.setValue('a', 1);
    let fires = 0;
    for (let pass = 0; pass < 10; pass++) {
      const before = c.rows('fired').length;
      await c.eval_();
      const d = c.rows('fired').length - before;
      assert.ok(d <= 1, 'never more than one rule per pass');
      fires += d;
    }
    if (cooldownSeconds === undefined) {
      // default is 1 s now (was 60 s, owner approval 2026-12-06); the clock stays fixed over the 10 passes, so still once each
      assert.deepStrictEqual([c.rows('fired', r1.id).length, c.rows('fired', r2.id).length], [1, 1], 'default cooldown: once each over 10 passes');
      assert.ok(c.rows('denied').some((x) => x.message.includes('Sperrzeit')));
    } else {
      // owner decision O3: with cooldown 0 a two-rule loop runs on every pass, nothing else stops it
      assert.strictEqual(fires, 10, 'cooldown 0: one fire per pass');
    }
  }

  // E) lock / alert deny cases
  {
    for (const branch1Matches of [true, false]) {
      const c = setup(at(6, 0));
      const lock = c.id('LOCK', 'lockState');
      const rule = c.mk({ name: 'Tür', triggers: [{ type: 'webhook', name: 'door' }], branches: [
        { conditions: [contactIs(c, '=', branch1Matches ? 'OPEN' : 'CLOSED')], actions: lampOn(c) },
        { conditions: [], actions: [{ type: 'lock', entityId: lock, targetLockState: 'UNLOCKED' }] }] });
      await c.rt.ready();
      const r = c.rt.webhook('door', { actor: 't' });
      await tick();
      assert.ok(/unlocks a door/.test(r.reply), r.reply);
      assert.strictEqual(c.calls.length, 0, 'nothing sent, not even the harmless branch');
      assert.ok(c.rows('info', rule.id).some((x) => x.message.includes('Webhook übersprungen')));
      c.rt.setWebhookSettings({ allowUnlock: true });
      c.rt.webhook('door', { actor: 't' });
      await tick();
      assert.ok(c.calls.length >= 1, 'with allowUnlock on it runs (positive control)');
    }
    const c = setup(at(6, 0));
    mkRule(c, { type: 'webhook', name: 'zu' }, {}, [{ type: 'lock', entityId: c.id('LOCK', 'lockState'), targetLockState: 'LOCKED' }]);
    await c.rt.ready();
    c.rt.webhook('zu', { actor: 't' });
    await tick();
    assert.deepStrictEqual(c.calls, [{ deviceId: 'LOCK', target: { value: 'LOCKED' } }], 'a LOCKED-only webhook rule runs');
  }
  {
    const c = setup(at(6, 29, 50));
    c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
    const lock = c.id('LOCK', 'lockState');
    const second = (action) => c.mk({ name: `B2 ${action.type}${action.targetLockState || ''}`, category: 'K', triggers: [{ type: 'time', at: '06:30' }],
      branches: [{ conditions: [contactIs(c, '=', 'OPEN')], actions: lampOn(c) }, { conditions: [], actions: [action] }] });
    const protectedRules = [
      second({ type: 'lock', entityId: lock, targetLockState: 'LOCKED' }),
      second({ type: 'lock', entityId: lock, targetLockState: 'UNLOCKED' }),
      second({ type: 'message', text: 'x' }),
      second({ type: 'push', recipientType: 'user', recipientId: 'u1', body: 'b' }),
      second({ type: 'email', to: 'a@example.invalid', subject: 's', body: 'b' }),
    ];
    const plain = second({ type: 'switch', entityId: c.id('PSM', 'on'), on: true });
    await c.rt.ready();
    c.rt.addSkip({ category: 'K', from: at(6, 0), until: at(7, 0), by: 'T' });
    for (const r of protectedRules) assert.strictEqual(c.rt.skipFor(r, at(6, 30)), null, `${r.name} is never skipped`);
    assert.ok(c.rt.skipFor(plain, at(6, 30)), 'a plain switch rule is skipped');
    await crossAt(c, 6, 30);
    assert.ok(c.rows('denied', plain.id).some((x) => x.message.includes('Übersprungen')));
    for (const r of protectedRules) assert.ok(!c.rows('denied', r.id).some((x) => x.message.includes('Übersprungen')), `${r.name}: no skip row`);
  }
  {
    // follow-up jobs only ever switch off, even for toggle
    const c = setup(at(6, 29, 50));
    const lamp = c.id('LAMP', 'on');
    const rule = mkRule(c, { type: 'time', at: '06:30' }, {}, [{ type: 'switch', entityId: lamp, on: 'toggle', onForMin: 5, label: 'Lampe' }]);
    scheduleFollowUp(c.store, rule, { type: 'switch', entityId: lamp, on: 'toggle', onForMin: 5 }, c.clock.t);
    let jobs = c.store.dueJobs(at(7, 0));
    assert.strictEqual(jobs.length, 1);
    assert.deepStrictEqual([jobs[0].action.type, jobs[0].action.on], ['switch', false]);
    jobs.forEach((j) => c.store.deleteJob(j.id));
    await c.rt.ready();
    await crossAt(c, 6, 30); // LAMP is off: toggle turns it on and schedules the off job
    jobs = c.store.dueJobs(at(7, 0));
    assert.strictEqual(jobs.length, 1);
    assert.deepStrictEqual([jobs[0].action.type, jobs[0].action.on], ['switch', false]);
  }

  // F) Climate desired(): precedence over every combination against a first-match reference
  {
    const TZ = 'Europe/Berlin';
    const mkZone = (o) => ({ setpoints: { comfort: 21, eco: 18, away: 16 }, switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }],
      leadMin: 0, coldBoost: null, windowEntityIds: [], windowDelayMin: 2, presenceTimeoutMin: 30, ...o });
    const MIN = 6;
    const MAX = 28;
    const TIMES = { '10:50': zonedMs({ year: 2026, month: 1, day: 12 }, 650, TZ), '23:00': zonedMs({ year: 2026, month: 1, day: 12 }, 1380, TZ) };
    const WINDOW = { none: null, 'open<delay': -60000, 'open>=delay': -600000 };
    const PRESENCE = { none: null, 'absent<timeout': -10 * 60000, 'absent>=timeout': -31 * 60000 };
    const ref = (c) => {
      const mode = c.zoneMode || c.mode;
      if (!c.available) return ['unavailable', null, null];
      if (c.lease) return ['manual', null, null];
      if (c.pause) return ['paused', 'eco', 18];
      if (c.summerLockout && c.summerMode === true) return ['summer', 'eco', MIN];
      if (c.window === 'open>=delay' && mode !== 'away') return ['window', 'eco', 18];
      if (mode === 'away') return ['mode', 'away', 16];
      if (mode === 'eco') return ['mode', 'eco', 18];
      const sched = c.time === '10:50' ? 'comfort' : 'eco';
      if (sched === 'comfort' && c.presence === 'absent>=timeout') return ['presence', 'eco', 18];
      if (sched === 'eco') return ['schedule', 'eco', 18];
      return ['schedule', 'comfort', 21];
    };
    const bools = [true, false];
    for (const available of bools) for (const lease of bools) for (const pause of bools) for (const summerLockout of bools)
      for (const summerMode of [true, false, null]) for (const window of Object.keys(WINDOW))
        for (const zoneMode of [null, 'comfort', 'eco', 'away']) for (const mode of ['comfort', 'eco', 'away'])
          for (const time of Object.keys(TIMES)) for (const presence of Object.keys(PRESENCE)) {
            const c = { available, lease, pause, summerLockout, summerMode, window, zoneMode, mode, time, presence };
            const nowMs = TIMES[time];
            const d = desired(mkZone({ summerLockout, mode: zoneMode }), {
              nowMs, tz: TZ, region: '', profiles: {}, mode, setpoint: { available, value: 21, min: MIN, max: MAX },
              lease: lease ? { actor: 'Anna', until: nowMs + 3600000 } : null, pause: pause ? { ruleName: 'R', sinceMs: nowMs - 60000 } : null,
              summerMode, outdoorC: 3, windowOpenSinceMs: WINDOW[window] === null ? null : nowMs + WINDOW[window],
              presenceAbsentSinceMs: PRESENCE[presence] === null ? null : nowMs + PRESENCE[presence], fminC: null,
            });
            const label = JSON.stringify(c);
            assert.deepStrictEqual([d.status, d.level, d.target], ref(c), label);
            const mustBeNull = !available || lease;
            assert.strictEqual(d.target === null, Boolean(mustBeNull), `target null only for unavailable/manual: ${label}`);
            if (d.target !== null) assert.ok(d.target >= MIN && d.target <= MAX && d.target * 2 === Math.round(d.target * 2), `target in range: ${label}`);
            if (summerMode !== true) assert.notStrictEqual(d.status, 'summer', `summerMode ${summerMode} never locks out: ${label}`);
            bump('F combinations');
          }
  }

  console.log(`rules-logic-matrix-test: counts ${JSON.stringify(counts)}`);
  console.log('rules-logic-matrix-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
