'use strict';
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
const { ACTIONS, fillPlaceholders } = require('../lib/rules/actions');
const { ACTION_TYPES, validateRule } = require('../lib/rules/schema');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

assert.deepStrictEqual(Object.keys(ACTIONS), ACTION_TYPES, 'ACTIONS and schema ACTION_TYPES must match');

const at = (h, m, s = 0, day = 0) => Date.UTC(2026, 10, 21 + day, h - 1, m, s); // Europe/Berlin = UTC+1 in November
const tick = () => new Promise((r) => setImmediate(r));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function setup(t0, db = openDb(':memory:')) {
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
  const rt = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store, now: () => clock.t, sleep: async () => {} });
  const deps = { registry, variables, groups, calendar, notify };
  const id = (deviceId, field) => registry.list().find((e) => e.deviceId === deviceId && e.field === field).id;
  const mk = (rule) => {
    const v = validateRule({ enabled: true, ...rule }, deps);
    assert.ok(v.ok, JSON.stringify(v.errors));
    return store.save(v.rule);
  };
  const eval_ = async () => { await rt.evaluateAll(); await tick(); };
  const log = () => store.queryLog({ limit: 100 }).rows;
  return { db, clock, bus, registry, arbiter, calendar, variables, groups, notify, store, rt, calls, fetched, id, mk, eval_, log };
}

const daily = (c, extra = {}, actions) => c.mk({
  name: 'Lampe an', triggers: [{ type: 'time', at: '06:30' }],
  branches: [{ conditions: [], actions: actions || [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true, label: 'Lampe' }] }], ...extra,
});

(async () => {
  // 1: a daily time rule switches LAMP through the arbiter
  let c = setup(at(6, 29, 50));
  let rule = daily(c);
  await c.rt.ready();
  assert.strictEqual(c.calls.length, 0, 'nothing before 06:30');
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.deepStrictEqual(c.calls, [{ deviceId: 'LAMP', target: { value: true } }]);
  const h = c.arbiter.history({ entityId: c.id('LAMP', 'on') })[0];
  assert.strictEqual(h.source, 'rule');
  assert.strictEqual(h.actor, rule.id);
  assert.ok(c.store.get(rule.id).lastFired);

  // 2: a manual lease makes it skip
  c = setup(at(6, 29, 50));
  daily(c);
  await c.rt.ready();
  await c.arbiter.command({ entityId: c.id('LAMP', 'on'), value: false });
  c.calls.length = 0;
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.strictEqual(c.calls.length, 0);
  assert.ok(c.log().some((l) => l.verdict === 'fired' && l.detail.includes('skipped: manual override')), 'log says skipped');

  // 3: respectOverride false sends anyway
  c = setup(at(6, 29, 50));
  daily(c, { respectOverride: false });
  await c.rt.ready();
  await c.arbiter.command({ entityId: c.id('LAMP', 'on'), value: false });
  c.calls.length = 0;
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.strictEqual(c.calls.length, 1);

  // 4: restart pass sends the switch but not the push
  c = setup(at(6, 30, 10));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  c.mk({ name: 'Mit Push', triggers: [{ type: 'time', at: '06:30' }], branches: [{ conditions: [], actions: [
    { type: 'switch', entityId: c.id('LAMP', 'on'), on: true }, { type: 'push', recipientType: 'user', recipientId: 'u1', body: 'hi' }] }] });
  setSetting(c.db, 'rules.lastEval', at(6, 28));
  await c.rt.ready();
  await tick();
  assert.strictEqual(c.calls.length, 1, 'switch sent on the restart pass');
  assert.strictEqual(c.fetched.length, 0, 'push not sent on the restart pass');
  assert.ok(c.log().some((l) => l.verdict === 'fired' && l.detail.includes('skipped: restart pass')));
  c.clock.t = at(6, 29, 50, 1);
  await c.eval_();
  c.clock.t = at(6, 30, 10, 1);
  await c.eval_();
  assert.strictEqual(c.fetched.length, 1, 'push goes out on a normal pass');

  // 5: catch-up within catchUpMinutes only
  c = setup(at(6, 30, 10));
  daily(c);
  setSetting(c.db, 'rules.lastEval', at(6, 25, 10));
  await c.rt.ready();
  assert.strictEqual(c.calls.length, 1, 'fires at a 5 min gap');
  c = setup(at(6, 30, 10));
  daily(c);
  setSetting(c.db, 'rules.lastEval', at(6, 0, 10));
  await c.rt.ready();
  assert.strictEqual(c.calls.length, 0, 'not at a 30 min gap');

  // 6: an onForMin follow-up survives a new runtime on the same db
  c = setup(at(6, 29, 50));
  daily(c, {}, [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true, onForMin: 10 }]);
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.strictEqual(c.store.dueJobs(at(6, 41)).length, 1);
  const c2 = setup(at(6, 41), c.db);
  await c2.rt.ready();
  await tick();
  assert.deepStrictEqual(c2.calls, [{ deviceId: 'LAMP', target: { value: false } }]);
  assert.strictEqual(c2.store.dueJobs(at(7, 0)).length, 0);
  assert.ok(c2.log().some((l) => l.message === 'Geplante Aktion ausgeführt'));

  // 7: an interrupted sequence is logged
  c = setup(at(6, 0));
  rule = daily(c);
  setSetting(c.db, 'rules.running', { [rule.id]: at(5, 59) });
  await c.rt.ready();
  assert.ok(c.log().some((l) => l.message === 'Ablauf durch Neustart unterbrochen' && l.ruleId === rule.id));
  assert.deepStrictEqual(getSetting(c.db, 'rules.running', null), {});

  // 8: cooldown yields denied
  c = setup(at(6, 29, 50));
  // default cooldown 60 s -> 1 s (owner approval 2026-12-06): explicit 60 s keeps the 06:30:10 / 06:31:00 case blocking
  c.mk({ name: 'Minutentakt', cooldownSeconds: 60, triggers: [{ type: 'time', mode: 'interval', everyMin: 1 }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true }] }] });
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  c.clock.t = at(6, 31, 0);
  await c.eval_();
  assert.strictEqual(c.calls.length, 1);
  assert.ok(c.log().some((l) => l.verdict === 'denied' && l.message.includes('Sperrzeit')));

  // 8b: default cooldown is 1 s (no value set): blocks within < 1 s, allows after >= 1 s
  c = setup(at(6, 0));
  c.registry.sync('hm', [{ deviceId: 'BTN', channelIndex: 1, field: 'keypress', capability: 'button', name: 'Taster', value: null }]);
  const btn8 = c.id('BTN', 'keypress');
  c.mk({ name: 'Std', triggers: [{ type: 'keypress', entityId: btn8, events: ['KEY_PRESS_SHORT'] }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true }] }] });
  c.rt.start();
  await c.rt.ready();
  const press8 = async () => { c.bus.emit('device.event', { entityId: btn8, eventType: 'KEY_PRESS_SHORT' }); await tick(); };
  await press8();
  assert.strictEqual(c.calls.length, 1);
  c.clock.t += 999;
  await press8();
  assert.strictEqual(c.calls.length, 1, 'inside 1 s: held back');
  assert.ok(c.log().some((l) => l.verdict === 'denied' && l.message.includes('Sperrzeit')));
  c.clock.t += 1;
  await press8();
  assert.strictEqual(c.calls.length, 2, 'after 1 s: allowed');

  // 9: keypress via device.event
  c = setup(at(6, 0));
  c.registry.sync('hm', [{ deviceId: 'BTN', channelIndex: 1, field: 'keypress', capability: 'button', name: 'Taster', value: null }]);
  const btn = c.id('BTN', 'keypress');
  c.mk({ name: 'Taster', triggers: [{ type: 'keypress', entityId: btn, events: ['KEY_PRESS_SHORT'] }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true }] }] });
  c.rt.start();
  await c.rt.ready();
  c.bus.emit('device.event', { entityId: btn, eventType: 'KEY_PRESS_LONG' });
  await tick();
  assert.strictEqual(c.calls.length, 0, 'other press type ignored');
  c.bus.emit('device.event', { entityId: btn, eventType: 'KEY_PRESS_SHORT' });
  await tick();
  assert.strictEqual(c.calls.length, 1);
  assert.ok(c.log().some((l) => l.verdict === 'info' && l.message.includes('KEY_PRESS_SHORT')));

  // 10: dwell + hysteresis over the injected clock
  c = setup(at(6, 0));
  const temp = c.id('THERMO', 'actualTemperature');
  c.mk({ name: 'Heiss', cooldownSeconds: 0, triggers: [{ type: 'event', entityId: temp, op: '>', to: 25, hysteresis: 2, dwellS: 60 }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true }] }] });
  const item = extractEntities(systemState()).find((i) => i.deviceId === 'THERMO' && i.field === 'actualTemperature');
  const step = async (s, v) => { c.clock.t = at(6, 0, s); if (v !== undefined) c.registry.sync('hm', [{ ...item, value: v }]); await c.eval_(); return c.calls.length; };
  await c.rt.ready();
  assert.strictEqual(await step(10, 26), 0, 'dwell running');
  assert.strictEqual(await step(40), 0);
  assert.strictEqual(await step(75), 1, 'fires after the dwell');
  assert.strictEqual(await step(100, 24), 1, 'inside the band stays active');
  assert.strictEqual(await step(200), 1);
  assert.strictEqual(await step(210, 22), 1, 'released');
  assert.strictEqual(await step(220, 26), 1);
  assert.strictEqual(await step(290), 2, 'fires again after re-arming');

  // 10b: disable -> enable clears hysteresis state, so a fresh crossing fires again
  c = setup(at(6, 0));
  const r10 = c.mk({ name: 'Heiss2', cooldownSeconds: 0, triggers: [{ type: 'event', entityId: c.id('THERMO', 'actualTemperature'), op: '>', to: 25, hysteresis: 2 }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true }] }] });
  const it10 = extractEntities(systemState()).find((i) => i.deviceId === 'THERMO' && i.field === 'actualTemperature');
  await c.rt.ready();
  c.registry.sync('hm', [{ ...it10, value: 26 }]); await c.eval_();
  assert.strictEqual(c.calls.length, 1, 'fires on crossing');
  await c.eval_();
  assert.strictEqual(c.calls.length, 1, 'stays active, no refire');
  c.store.setEnabled(r10.id, false); await c.eval_();
  c.store.setEnabled(r10.id, true); await c.eval_();
  assert.strictEqual(c.calls.length, 2, 'state cleared by disable/enable: fresh crossing fires');
  assert.ok(!Object.keys(c.rt.triggerState).some((k) => k.startsWith(`${r10.id}:`)) || c.rt.triggerState[`${r10.id}:0`].active, 'state rebuilt');
  c.store.delete(r10.id);
  assert.ok(!Object.keys(c.rt.triggerState).some((k) => k.startsWith(`${r10.id}:`)), 'delete clears state');

  // 11: a variable action triggers a var: event rule
  c = setup(at(6, 29, 50));
  c.variables.save({ id: 'v1', name: 'Modus', type: 'number', value: 0 });
  daily(c, { name: 'Setzt' }, [{ type: 'variable', varId: 'v1', value: '1' }]);
  c.mk({ name: 'Reagiert', triggers: [{ type: 'event', entityId: 'var:v1', op: '=', to: '1' }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true }] }] });
  c.rt.start();
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  await wait(350); // coalesced cycle, 200 ms
  assert.strictEqual(c.variables.get('v1').value, 1);
  assert.strictEqual(c.calls.length, 1, 'var: rule fired');

  // 20: heating, lock, colour actions reach the arbiter with the right command
  const newActions = (c) => [
    { type: 'heating', entityId: c.id('H1', 'setPointTemperature'), setPoint: 22.5 },
    { type: 'lock', entityId: c.id('LOCK', 'lockState'), targetLockState: 'UNLOCKED' },
    { type: 'color', entityId: c.id('HUE', 'dimLevel'), hue: 120, saturationLevel: 0.5 },
    { type: 'colorTemperature', entityId: c.id('HUE', 'dimLevel'), value: 2700, dimLevel: 40 },
  ];
  c = setup(at(6, 29, 50));
  daily(c, {}, newActions(c));
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.deepStrictEqual(c.calls, [
    { deviceId: 'H1', target: { value: 22.5 } },
    { deviceId: 'LOCK', target: { value: 'UNLOCKED' } },
    { deviceId: 'HUE', target: { value: 0.6, hue: 120, saturationLevel: 0.5 } },
    { deviceId: 'HUE', target: { value: 0.4, colorTemperature: 2700 } },
  ]);

  // 21: restart pass skips UNLOCKED and colour-on-an-off-light, runs LOCKED and heating
  c = setup(at(6, 30, 10));
  const offState = systemState();
  offState.devices.HUE.functionalChannels[1].dimLevel = 0;
  c.registry.sync('hm', extractEntities(offState));
  daily(c, {}, [...newActions(c).slice(0, 3), { type: 'lock', entityId: c.id('LOCK', 'lockState'), targetLockState: 'LOCKED' }]);
  setSetting(c.db, 'rules.lastEval', at(6, 28));
  await c.rt.ready();
  await tick();
  assert.deepStrictEqual(c.calls.map((x) => x.deviceId), ['H1', 'LOCK']);
  assert.strictEqual(c.calls[1].target.value, 'LOCKED');
  assert.ok(c.log().some((l) => l.detail && l.detail.split('skipped: restart pass').length === 3), 'unlock and colour skipped');

  // 22: a scene started in the app carries its own source and the user as actor
  c = setup(at(6, 29, 50));
  rule = daily(c);
  const r22 = c.rt.runNow(rule.id, { source: 'scene', actor: 'X' });
  assert.ok(r22.ok);
  await r22.done;
  const rec22 = c.arbiter.history({ entityId: c.id('LAMP', 'on') })[0];
  assert.strictEqual(rec22.source, 'scene');
  assert.strictEqual(rec22.actor, 'X');
  assert.ok(c.log().some((l) => l.detail && l.detail.includes('Manuell ausgelöst von X')));
  assert.strictEqual(c.arbiter.history({ limit: 5 }).filter((r) => r.source === 'rule').length, 0);

  // 23: exceptions (skips) for automatic triggers
  c = setup(at(6, 29, 50));
  rule = daily(c, { category: 'Licht' });
  await c.rt.ready();
  const sk = c.rt.addSkip({ ruleId: rule.id, from: at(6, 0), until: at(7, 0), by: 'Anna' });
  assert.strictEqual(c.rt.skips().length, 1);
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.strictEqual(c.calls.length, 0, 'skipped, no action');
  assert.ok(c.log().some((l) => l.verdict === 'denied' && l.message.includes('Übersprungen')));
  assert.strictEqual(c.rt.cooldown.get(rule.id), undefined, 'a skipped fire does not arm the cooldown');
  const r23 = c.rt.runNow(rule.id);
  assert.ok(r23.ok); await r23.done;
  assert.strictEqual(c.calls.length, 1, 'runNow unaffected');
  c.clock.t = at(6, 30, 10, 1); // window over (and expired)
  assert.strictEqual(c.rt.skips().length, 0);
  c.clock.t = at(6, 29, 50, 1);
  await c.eval_();
  c.clock.t = at(6, 30, 10, 1);
  await c.eval_();
  assert.strictEqual(c.calls.length, 2, 'fires after the skip');
  assert.strictEqual(c.rt.removeSkips({ id: sk.id }), 0, 'already expired');

  // 24: category skip; lock and alert rules are never skipped
  c = setup(at(6, 29, 50));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  const lamp24 = daily(c, { category: 'Licht' });
  c.mk({ name: 'Push', category: 'Licht', triggers: [{ type: 'time', at: '06:30' }], branches: [{ conditions: [], actions: [{ type: 'push', recipientType: 'user', recipientId: 'u1', body: 'hi' }] }] });
  const lockEnt = c.registry.list().find((e) => e.capability === 'lock');
  assert.ok(lockEnt, 'fixture has a lock');
  const lockRule = c.mk({ name: 'Zu', category: 'Licht', triggers: [{ type: 'time', at: '06:30' }], branches: [{ conditions: [], actions: [{ type: 'lock', entityId: lockEnt.id, targetLockState: 'LOCKED' }] }] });
  await c.rt.ready();
  c.rt.addSkip({ category: 'Licht', from: at(6, 0), until: at(7, 0), by: 'Anna' });
  assert.ok(c.rt.skipFor(lamp24, at(6, 30)));
  assert.ok(!c.rt.skipFor(lamp24, at(7, 0)), 'until is exclusive');
  assert.ok(!c.rt.skipFor(lamp24, at(5, 59)), 'from is inclusive start');
  assert.ok(!c.rt.skipFor(c.store.list().find((r) => r.name === 'Push'), at(6, 30)), 'push rule never skipped');
  assert.ok(!c.rt.skipFor(lockRule, at(6, 30)), 'lock rule never skipped');
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.strictEqual(c.calls.filter((x) => x.deviceId === 'LAMP').length, 0, 'category skip holds the lamp rule');
  assert.strictEqual(c.fetched.length, 1, 'push rule still fires inside the skipped category');
  assert.ok(!c.log().some((l) => l.ruleName === 'Push' && l.message.includes('Übersprungen')));

  // 25: addSkip validation
  const a = at(6, 0);
  const add = (o) => c.rt.addSkip({ from: a, until: a + 3600000, by: 'X', ...o });
  assert.throws(() => add({}), /exactly one/);
  assert.throws(() => add({ ruleId: 'r', category: 'c' }), /exactly one/);
  assert.throws(() => add({ category: 'c', until: a }), /before until/);
  assert.throws(() => add({ category: 'c', from: 1.5 }), /before until/);
  assert.throws(() => add({ category: 'c', until: c.clock.t + 32 * 86400000 }), /31 days/);
  c = setup(at(6, 29, 50));
  for (let i = 0; i < 100; i++) c.rt.addSkip({ category: `c${i}`, from: at(6, 0), until: at(7, 0), by: 'X' });
  assert.throws(() => c.rt.addSkip({ category: 'more', from: at(6, 0), until: at(7, 0), by: 'X' }), /too many exceptions/);
  assert.strictEqual(c.rt.removeSkips({ category: 'c3' }), 1);
  assert.strictEqual(getSetting(c.db, 'rules.skips', []).length, 99, 'persisted');

  // 26 (M2): the first value of a late source (Ecowitt) after a start is not an edge: no unlock/push/colour-on, but plain switches run
  const eco = (value, available = true) => [{ deviceId: 'station', channelIndex: 0, field: 'temp', capability: 'temperature', name: 'Aussen', unit: '°C', value, available }];
  const ecoRule = (cc) => cc.mk({ name: 'Eco', cooldownSeconds: 0, triggers: [{ type: 'event', entityId: cc.id('station', 'temp'), op: '>', to: 5 }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: cc.id('LAMP', 'on'), on: true },
      { type: 'push', recipientType: 'user', recipientId: 'u1', body: 'hi' },
      { type: 'lock', entityId: cc.id('LOCK', 'lockState'), targetLockState: 'UNLOCKED' }] }] });
  c = setup(at(6, 0));
  c.registry.sync('ecowitt', eco(1));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  ecoRule(c);
  c = setup(at(6, 0), c.db); // restart: the entity loads without a state
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  await c.rt.ready();
  await tick();
  assert.strictEqual(c.calls.length, 0, 'nothing fires without a value');
  c.clock.t = at(6, 0, 20);
  c.registry.sync('ecowitt', eco(10));
  await c.eval_();
  assert.deepStrictEqual(c.calls.map((x) => x.deviceId), ['LAMP'], 'DENY: only the plain switch runs on a first value');
  assert.strictEqual(c.fetched.length, 0, 'no push on a first value');
  assert.ok(c.log().some((l) => l.verdict === 'fired' && l.detail.split('skipped: first value').length === 3), 'push and lock logged as skipped: first value');
  // control: a real crossing after the value was seen sends everything
  c = setup(at(6, 0));
  c.registry.sync('ecowitt', eco(1));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  ecoRule(c);
  c = setup(at(6, 0), c.db);
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  await c.rt.ready();
  c.clock.t = at(6, 0, 20);
  c.registry.sync('ecowitt', eco(3));
  await c.eval_();
  assert.strictEqual(c.calls.length, 0);
  c.clock.t = at(6, 0, 40);
  c.registry.sync('ecowitt', eco(10));
  await c.eval_();
  assert.deepStrictEqual(c.calls.map((x) => x.deviceId), ['LAMP', 'LOCK'], 'real edge: unlock goes out');
  assert.strictEqual(c.fetched.length, 1, 'real edge: push goes out');

  // 27 (L6/L11/L12): rows saved without validation are still contained at run time
  c = setup(at(6, 29, 50));
  const lampId = c.id('LAMP', 'on');
  c.groups.save({ id: 'gsw', name: 'Schalter', kind: 'switch', members: [c.id('PSM', 'on'), c.id('EVIL', 'on')] });
  const raw = (actions) => c.store.save({ ...c.mk({ name: 'Roh', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'wait', delayS: 1 }] }] }), enabled: true,
    triggers: [{ type: 'time', at: '06:30' }], branches: [{ label: '', conditions: [], actions }] });
  raw([{ type: 'switch', entityId: lampId, on: true, groupId: 'gsw' }]);
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.deepStrictEqual(c.calls.map((x) => x.deviceId), ['LAMP'], 'a hidden groupId no longer widens the target');
  c = setup(at(6, 29, 50));
  c.db.prepare('INSERT INTO entity_groups (id,name,kind,members) VALUES (?,?,?,?)').run('glock', 'Tueren', 'lock', JSON.stringify([c.id('LOCK', 'lockState')]));
  c.mk({ name: 'Roh', triggers: [{ type: 'time', at: '06:30' }], branches: [{ conditions: [], actions: [{ type: 'wait', delayS: 1 }] }] });
  const lr = c.store.list()[0];
  c.store.save({ ...lr, branches: [{ label: '', conditions: [], actions: [{ type: 'lock', entityId: 'glock', targetLockState: 'UNLOCKED' }] }] });
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.strictEqual(c.calls.length, 0, 'lock group never reaches the arbiter');
  assert.ok(c.log().some((l) => l.verdict === 'error' && /Aktion fehlgeschlagen/.test(l.message) && /Schlossgruppen/.test(l.detail)));
  assert.ok(!validateRule({ ...lr, branches: [{ conditions: [], actions: [{ type: 'lock', entityId: 'glock', targetLockState: 'UNLOCKED' }] }] }, { registry: c.registry, variables: c.variables, groups: c.groups, calendar: c.calendar, notify: c.notify }).ok, 'validator refuses it too');
  c = setup(at(6, 29, 50));
  c.mk({ name: 'Roh', triggers: [{ type: 'time', at: '06:30' }], branches: [{ conditions: [], actions: [{ type: 'wait', delayS: 1 }] }] });
  const dr = c.store.list()[0];
  c.store.save({ ...dr, branches: [{ label: '', conditions: [], actions: [
    { type: 'switch', entityId: c.id('LAMP', 'on'), on: true }, { type: 'wait', delayS: 90000 }, { type: 'lock', entityId: c.id('LOCK', 'lockState'), targetLockState: 'UNLOCKED' }] }] });
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.deepStrictEqual(c.calls.map((x) => x.deviceId), ['LAMP'], 'sequence stops at the oversized delay');
  assert.ok(c.log().some((l) => l.verdict === 'error' && l.message === 'Ablauf abgebrochen: Wartezeit über 24 h'));
  // runNow on an imported rule that does not validate
  c = setup(at(6, 29, 50));
  c.mk({ name: 'Imp', triggers: [{ type: 'time', at: '06:30' }], branches: [{ conditions: [], actions: [{ type: 'wait', delayS: 1 }] }] });
  const ir = c.store.list()[0];
  c.store.save({ ...ir, importNotes: [], branches: [{ label: '', conditions: [], actions: [{ type: 'switch', entityId: 'nope', on: true }] }] });
  const nr = c.rt.runNow(ir.id);
  assert.strictEqual(nr.ok, false);
  assert.strictEqual(nr.code, 'needsAttention');
  assert.strictEqual(c.calls.length, 0);

  // 28 (M1): a dwell hold that began at a restart (value already above) is not a crossing: device action runs, push/unlock do not
  const dwellRule = (cc, extra = {}) => cc.mk({ name: 'Dwell', cooldownSeconds: 0, triggers: [{ type: 'event', entityId: cc.id('station', 'temp'), op: '>', to: 5, dwellS: 60 }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: cc.id('LAMP', 'on'), on: true },
      { type: 'push', recipientType: 'user', recipientId: 'u1', body: 'hi' },
      { type: 'lock', entityId: cc.id('LOCK', 'lockState'), targetLockState: 'UNLOCKED' }] }], ...extra });
  c = setup(at(6, 0));
  c.registry.sync('ecowitt', eco(10));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  dwellRule(c);
  c = setup(at(6, 0), c.db); // restart with the value already held
  c.registry.sync('ecowitt', eco(10));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  await c.rt.ready();
  c.clock.t = at(6, 1, 30);
  await c.eval_();
  assert.deepStrictEqual(c.calls.map((x) => x.deviceId), ['LAMP'], 'DENY: hold without a crossing runs only the device action');
  assert.strictEqual(c.fetched.length, 0, 'no push without a new crossing');
  assert.ok(c.log().some((l) => l.verdict === 'fired' && l.detail.split('skipped: no new crossing').length === 3), 'push and lock logged as skipped: no new crossing');
  // control: the value crosses after start, the dwell runs, then everything goes out
  c = setup(at(6, 0));
  c.registry.sync('ecowitt', eco(3));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  dwellRule(c);
  c = setup(at(6, 0), c.db);
  c.registry.sync('ecowitt', eco(3));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  await c.rt.ready();
  c.clock.t = at(6, 0, 20);
  c.registry.sync('ecowitt', eco(10));
  await c.eval_();
  assert.strictEqual(c.calls.length, 0, 'dwell running');
  c.clock.t = at(6, 1, 30);
  await c.eval_();
  assert.deepStrictEqual(c.calls.map((x) => x.deviceId), ['LAMP', 'LOCK'], 'real crossing: unlock goes out after the dwell');
  assert.strictEqual(c.fetched.length, 1, 'real crossing: push goes out');

  // 29 (M2): saving or re-enabling a rule whose hysteresis hold is active re-runs device actions but does not re-send the push
  c = setup(at(6, 0));
  c.registry.sync('ecowitt', eco(20));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  const hrule = c.mk({ name: 'Hyst', cooldownSeconds: 0, triggers: [{ type: 'event', entityId: c.id('station', 'temp'), op: '>', to: 25, hysteresis: 2 }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true }, { type: 'push', recipientType: 'user', recipientId: 'u1', body: 'hi' }] }] });
  await c.rt.ready();
  c.clock.t = at(6, 0, 10);
  c.registry.sync('ecowitt', eco(26));
  await c.eval_();
  assert.strictEqual(c.fetched.length, 1, 'crossing: one push');
  c.clock.t = at(6, 0, 20);
  c.store.save({ ...c.store.get(hrule.id), note: 'edited' });
  await c.eval_();
  assert.strictEqual(c.calls.length, 2, 'save: device action runs again');
  assert.strictEqual(c.fetched.length, 1, 'DENY: save does not re-send the push');
  c.clock.t = at(6, 0, 30);
  c.store.setEnabled(hrule.id, false); await c.eval_();
  c.store.setEnabled(hrule.id, true); await c.eval_();
  assert.strictEqual(c.fetched.length, 1, 'DENY: disable/enable does not re-send the push');
  c.clock.t = at(6, 0, 40);
  c.registry.sync('ecowitt', eco(22)); await c.eval_();
  c.clock.t = at(6, 0, 50);
  c.registry.sync('ecowitt', eco(26)); await c.eval_();
  assert.strictEqual(c.fetched.length, 2, 'control: release then a real crossing pushes again');

  // 31: an edit, switch-off or delete during a wait stops the sequence; a scene run of an untouched switched-off rule goes on
  {
    const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
    for (const [name, touch] of [
      ['off', (k, r) => k.store.setEnabled(r.id, false)],
      ['delete', (k, r) => k.store.delete(r.id)],
      ['save', (k, r) => k.store.save({ ...k.store.get(r.id), note: 'x' })],
      ['control', () => {}],
    ]) {
      const k = setup(at(6, 29, 50));
      const g = gate();
      k.rt.sleep = () => g.p;
      const r = daily(k, {}, [{ type: 'switch', entityId: k.id('LAMP', 'on'), on: true }, { type: 'wait', delayS: 60 }, { type: 'lock', entityId: k.id('LOCK', 'lockState'), targetLockState: 'UNLOCKED' }]);
      await k.rt.ready();
      k.clock.t = at(6, 30, 10);
      const run = k.rt.evaluateAll();
      await tick();
      assert.deepStrictEqual(k.calls.map((x) => x.deviceId), ['LAMP'], name);
      touch(k, r);
      g.open();
      await run;
      assert.deepStrictEqual(k.calls.map((x) => x.deviceId), name === 'control' ? ['LAMP', 'LOCK'] : ['LAMP'], name);
      assert.strictEqual(k.log().some((l) => l.message === 'Ablauf abgebrochen: Regel geändert, ausgeschaltet oder gelöscht'), name !== 'control', name);
      assert.deepStrictEqual(getSetting(k.db, 'rules.running', {}), {}, name);
    }
    let k = setup(at(12, 0));
    let g = gate();
    k.rt.sleep = () => g.p;
    const sw = (on) => ({ type: 'switch', entityId: k.id('LAMP', 'on'), on });
    const scene = k.mk({ name: 'Szene', enabled: false, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [sw(true), { type: 'wait', delayS: 60 }, sw(false)] }] });
    await k.rt.ready();
    const { done } = k.rt.runNow(scene.id, { source: 'scene' });
    await tick();
    g.open();
    await done;
    assert.deepStrictEqual(k.calls.map((x) => x.target.value), [true, false], 'scene run of a switched-off rule');

    // toggle after a wait reads the current state
    k = setup(at(12, 0));
    g = gate();
    k.rt.sleep = () => g.p;
    const item = (value) => [{ deviceId: 'T', channelIndex: 0, field: 'on', capability: 'switch', name: 'T', value }];
    k.registry.sync('x', item(false));
    const toggle = { type: 'switch', entityId: k.id('T', 'on'), on: 'toggle' };
    const blink = k.mk({ name: 'Blink', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [toggle, { type: 'wait', delayS: 5 }, toggle] }] });
    await k.rt.ready();
    const run = k.rt.runNow(blink.id, {});
    await tick();
    k.registry.sync('x', item(true));
    g.open();
    await run.done;
    assert.deepStrictEqual(k.calls.map((x) => x.target.value), [true, false], 'toggle');
  }

  // fillPlaceholders: {{trigger.*}} reads the firing entity, '?' when unresolvable, other unknown keys stay literal
  const fp = { triggerEntityId: 'e1', values: { e1: 'finished', 'e1.durationMin': 42, x: 7 } };
  assert.strictEqual(fillPlaceholders('{{trigger.value}} {{ trigger.durationMin }} {{x}}', fp), 'finished 42 7');
  assert.strictEqual(fillPlaceholders('{{trigger.nope}}', fp), '?', 'missing attr');
  assert.strictEqual(fillPlaceholders('{{trigger.durationMin}} {{trigger.value}}', { values: { 'undefined.durationMin': 1 } }), '? ?', 'no trigger entity');
  assert.strictEqual(fillPlaceholders('{{unknown}}', fp), '{{unknown}}', 'non-trigger unknown key stays literal');

  // 8: a seconds follow-up is run at its due time by wakeAt, not by the 20 s tick; stop() clears the timer
  c = setup(at(6, 29, 50));
  daily(c, {}, [{ type: 'switch', entityId: c.id('LAMP', 'on'), on: true, onForS: 1 }]);
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  assert.deepStrictEqual(c.calls, [{ deviceId: 'LAMP', target: { value: true } }]);
  assert.strictEqual(c.rt.wakes.size, 1, 'a wake timer is set');
  c.clock.t += 1000; // the clock is injected; the timer itself is real (~1.05 s)
  await wait(1300);
  assert.deepStrictEqual(c.calls[1], { deviceId: 'LAMP', target: { value: false } }, 'off fired without the tick');
  assert.strictEqual(c.rt.wakes.size, 0);
  c.rt.wakeAt(c.clock.t + 60000);
  c.rt.wakeAt(c.clock.t + 60000);
  assert.strictEqual(c.rt.wakes.size, 1, 'de-duplicated');
  c.rt.stop();
  assert.strictEqual(c.rt.wakes.size, 0, 'stop clears');

  // Messwerte im Protokoll: denied/fired detail names the measured values
  c = setup(at(6, 29, 50));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  const lv = (cond) => c.mk({ name: 'Werte', cooldownSeconds: 0, triggers: [{ type: 'time', at: '06:30' }],
    branches: [{ conditions: cond, actions: [{ type: 'push', recipientType: 'user', recipientId: 'u1', body: 'hi' }] }] });
  const thermo = c.id('THERMO', 'actualTemperature'); const win = c.id('CONTACT', 'windowState');
  const lrule = lv([{ kind: 'device', entityId: thermo, op: '<', value: 20 }, { kind: 'device', entityId: win, op: '=', value: 'CLOSED' }]);
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  const dn = c.log().find((r) => r.verdict === 'denied');
  assert.ok(dn.detail.startsWith('[DENIED] '), dn.detail);
  assert.ok(dn.detail.includes('21,5 °C (< 20: nein)') && dn.detail.includes('OPEN (= CLOSED: nein)'), dn.detail);
  const rn = c.rt.runNow(lrule.id);
  await tick();
  const dm = c.log().find((r) => r.message === 'Bedingung nicht erfüllt (manuell ausgelöst)');
  assert.ok(dm && dm.detail.startsWith('[DENIED] ') && dm.detail.includes('21,5'), JSON.stringify(dm));
  c = setup(at(6, 29, 50));
  c.notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  lv([{ kind: 'device', entityId: c.id('THERMO', 'actualTemperature'), op: '<', value: 25 }, { kind: 'device', entityId: c.id('CONTACT', 'windowState'), op: '=', value: 'OPEN' }]);
  await c.rt.ready();
  c.clock.t = at(6, 30, 10);
  await c.eval_();
  const fr = c.log().find((r) => r.verdict === 'fired');
  assert.ok(fr.detail.startsWith('Auslöser: ') && fr.detail.includes(' · Bedingungen: ') && fr.detail.includes(': ja)'), fr.detail);
  assert.ok(fr.detail.split('skipped:').length === 1, 'no skipped marker added');

  // 30: a restart with a state trigger that merely still holds does not regulate heating; a real crossing and a missed time trigger still do
  const heatRule = (cc, extra = {}) => cc.mk({ name: 'Heat', cooldownSeconds: 0, triggers: [{ type: 'event', entityId: cc.id('station', 'temp'), op: '>', to: 5, ...extra }],
    branches: [{ conditions: [], actions: [{ type: 'heating', entityId: cc.id('H1', 'setPointTemperature'), setPoint: 17 }] }] });
  c = setup(at(6, 0));
  c.registry.sync('ecowitt', eco(10));
  heatRule(c);
  c = setup(at(6, 0), c.db); // restart with the value already held
  c.registry.sync('ecowitt', eco(10));
  await c.rt.ready();
  await tick();
  assert.strictEqual(c.calls.filter((x) => x.deviceId === 'H1').length, 0, 'DENY: restart with a held value does not send heating');
  assert.ok(c.log().some((l) => /skipped: (restart pass|first value)/.test(l.detail || '')), 'logged as skipped');
  // control: a real crossing 3 -> 10 after the start reaches H1
  c = setup(at(6, 0));
  c.registry.sync('ecowitt', eco(3));
  heatRule(c);
  c = setup(at(6, 0), c.db);
  c.registry.sync('ecowitt', eco(3));
  await c.rt.ready();
  c.clock.t = at(6, 0, 20);
  c.registry.sync('ecowitt', eco(10));
  await c.eval_();
  assert.deepStrictEqual(c.calls.filter((x) => x.deviceId === 'H1').map((x) => x.target.value), [17], 'real crossing heats');
  // dwell hold carried over a restart: no new crossing, heating skipped
  c = setup(at(6, 0));
  c.registry.sync('ecowitt', eco(10));
  heatRule(c, { dwellS: 60 });
  c = setup(at(6, 0), c.db);
  c.registry.sync('ecowitt', eco(10));
  await c.rt.ready();
  c.clock.t = at(6, 1, 30);
  await c.eval_();
  assert.strictEqual(c.calls.filter((x) => x.deviceId === 'H1').length, 0, 'DENY: dwell hold without a crossing does not heat');
  assert.ok(c.log().some((l) => (l.detail || '').includes('skipped: no new crossing')), 'skipped: no new crossing');
  // missed time trigger is still caught up (case 21 pins heating after a restart pass as well)

  { // push action hands temporary:true to notify only when the flag is exactly true
    const { runAction } = require('../lib/rules/actions');
    const seen = [];
    const notify = { push: async (o) => { seen.push(o.temporary); return { sent: 1, total: 1 }; } };
    for (const t of [true, undefined, false, 'true']) await runAction({ type: 'push', recipientType: 'user', recipientId: 'u', body: 'x', temporary: t }, { id: 'r', name: 'R' }, {}, { notify });
    assert.deepStrictEqual(seen, [true, false, false, false]);
  }
  { // a Shelly button press (webhook, no login) never unlocks: directly, through variables, a keypress condition or a delay
    const env = async () => {
      const k = setup(at(6, 0));
      k.registry.sync('hm', [{ deviceId: 'BTN', channelIndex: 1, field: 'keypress', capability: 'button', name: 'Taster', value: null },
        { deviceId: 'DOOR', channelIndex: 1, field: 'lockState', capability: 'lock', name: 'Haustür', value: 'LOCKED' }]);
      k.registry.sync('shelly', [{ deviceId: 'SH', channelIndex: 0, field: 'keypress', capability: 'button', name: 'Wand input 1', value: null }]);
      k.registry.sync('other', [{ deviceId: 'OT', channelIndex: 0, field: 'keypress', capability: 'button', name: 'Fremd', value: null }]);
      k.door = k.id('DOOR', 'lockState');
      k.hmBtn = k.id('BTN', 'keypress');
      k.shBtn = k.id('SH', 'keypress');
      k.otBtn = k.id('OT', 'keypress');
      k.lamp = k.id('LAMP', 'on');
      k.temp = k.id('THERMO', 'actualTemperature');
      k.item = extractEntities(systemState()).find((i) => i.deviceId === 'THERMO' && i.field === 'actualTemperature');
      k.rt.start();
      await k.rt.ready();
      k.press = async (entityId) => { k.clock.t += 5000; k.bus.emit('device.event', { connector: 'hm', entityId, eventType: 'KEY_PRESS_SHORT' }); await tick(); await tick(); }; // the sender's connector name is not trusted, the registry is
      k.locks = () => k.calls.filter((x) => x.deviceId === 'DOOR').map((x) => x.target.value);
      return k;
    };
    const unlock = (k, extra = {}) => ({ type: 'lock', entityId: k.door, targetLockState: 'UNLOCKED', ...extra });
    const key = (entityId) => [{ type: 'keypress', entityId, events: ['KEY_PRESS_SHORT'] }];
    const one = (k, name, triggers, actions, conditions = []) => k.mk({ name, cooldownSeconds: 60, triggers, branches: [{ conditions, actions }] });
    const deniedKey = (k, id) => k.log().some((l) => l.verdict === 'denied' && l.ruleId === id && l.message === 'Übersprungen: Taster per Webhook öffnet keine Tür');

    for (const which of ['shBtn', 'otBtn']) {
      const k = await env();
      const r = one(k, 'Tür', key(k[which]), [{ type: 'switch', entityId: k.lamp, on: true }, unlock(k)]);
      await k.press(k[which]);
      assert.deepStrictEqual(k.calls, [], `${which}: no command at all`);
      assert.ok(deniedKey(k, r.id));
      assert.ok(!k.rt.cooldown.has(r.id), 'no cooldown armed');
      assert.ok(!k.store.get(r.id).lastFired);
    }
    let k = await env(); // the same rule with an HmIP button still unlocks
    one(k, 'Tür', key(k.hmBtn), [unlock(k)]);
    await k.press(k.hmBtn);
    assert.deepStrictEqual(k.locks(), ['UNLOCKED']);

    k = await env(); // locking is fine
    one(k, 'Zu', key(k.shBtn), [{ type: 'lock', entityId: k.door, targetLockState: 'LOCKED' }]);
    await k.press(k.shBtn);
    assert.deepStrictEqual(k.locks(), ['LOCKED']);

    k = await env(); // through a variable
    let v = k.variables.save({ id: 'vx', name: 'X', type: 'number', value: 0 });
    let a = one(k, 'A', key(k.shBtn), [{ type: 'variable', varId: v.id, value: '1' }]);
    one(k, 'B', [{ type: 'event', entityId: `var:${v.id}`, op: '=', to: 1 }], [unlock(k)]);
    await k.press(k.shBtn);
    await wait(300);
    assert.strictEqual(Number(k.variables.get(v.id).value), 0, 'the variable is not even written');
    assert.ok(deniedKey(k, a.id));
    assert.deepStrictEqual(k.locks(), []);

    k = await env(); // through a variable that another rule only copies as a placeholder
    v = k.variables.save({ id: 'vx', name: 'X', type: 'number', value: 0 });
    const y = k.variables.save({ id: 'vy', name: 'Y', type: 'number', value: 0 });
    a = one(k, 'A', key(k.shBtn), [{ type: 'variable', varId: v.id, value: '1' }]);
    one(k, 'Copy', [{ type: 'time', at: '23:00' }], [{ type: 'variable', varId: y.id, value: `{{var:${v.id}}}` }]);
    one(k, 'C', [{ type: 'event', entityId: `var:${y.id}`, op: '=', to: 1 }], [unlock(k)]);
    await k.press(k.shBtn);
    assert.ok(deniedKey(k, a.id), 'placeholder chain');

    for (const nested of [false, true]) { // a keypress condition on a rule with another trigger, in the same pass as the press
      k = await env();
      const cond = nested ? [{ kind: 'group', conditions: [{ kind: 'keypress' }] }] : [{ kind: 'keypress' }];
      const r = one(k, 'Bedingung', [{ type: 'event', entityId: k.temp, op: '>', to: 25 }], [unlock(k)], cond);
      const press = one(k, 'Anderer Taster', key(k.shBtn), [{ type: 'switch', entityId: k.lamp, on: true }]);
      k.registry.sync('hm', [{ ...k.item, value: 30 }]);
      await k.press(k.shBtn);
      assert.ok(deniedKey(k, r.id), `keypress condition, nested ${nested}`);
      assert.ok(!deniedKey(k, press.id));
      assert.deepStrictEqual(k.locks(), []);
    }

    k = await env(); // an unrelated event rule of the same pass is not held back
    one(k, 'Ereignis', [{ type: 'event', entityId: k.temp, op: '>', to: 25 }], [unlock(k)]);
    one(k, 'Licht', key(k.shBtn), [{ type: 'switch', entityId: k.lamp, on: true }]);
    k.registry.sync('hm', [{ ...k.item, value: 30 }]);
    await k.press(k.shBtn);
    assert.deepStrictEqual(k.locks(), ['UNLOCKED']);

    k = await env(); // delayed and after a wait
    one(k, 'Später', key(k.shBtn), [{ type: 'wait', delayS: 5 }, unlock(k, { delayS: 10 })]);
    await k.press(k.shBtn);
    await wait(20);
    assert.deepStrictEqual(k.locks(), []);

    { // second line in actions.js
      const { runAction } = require('../lib/rules/actions');
      const sent = [];
      const d = { arbiter: { command: async (c) => { sent.push(c.value); return { status: 'sent' }; } }, registry: { get: () => null, getState: () => null }, groups: { get: () => null } };
      const what = await runAction({ type: 'lock', entityId: 'x', targetLockState: 'UNLOCKED' }, { id: 'r' }, { untrustedKey: true, values: {} }, d);
      assert.ok(what.includes('übersprungen: Taster per Webhook entsperrt nie'), what);
      assert.deepStrictEqual(sent, []);
      await runAction({ type: 'lock', entityId: 'x', targetLockState: 'LOCKED' }, { id: 'r' }, { untrustedKey: true, values: {} }, d);
      assert.deepStrictEqual(sent, ['LOCKED']);
    }
  }
  { // presence never unlocks: refused on save, and skipped at run time when a variable carries it over
    const c = setup(at(6, 29, 50));
    c.registry.sync('presence', [{ deviceId: 'any', channelIndex: 0, field: 'home', capability: 'presence', name: 'Jemand zuhause', value: false }], { full: true });
    const who = c.registry.idFor('presence', 'any', 0, 'home');
    const lock = c.id('LOCK', 'lockState');
    const bad = validateRule({ name: 'u', triggers: [{ type: 'event', entityId: who, op: '=', to: 'true' }], branches: [{ conditions: [], actions: [{ type: 'lock', entityId: lock, targetLockState: 'UNLOCKED' }] }] }, { registry: c.registry, variables: c.variables, groups: c.groups, calendar: c.calendar, notify: c.notify });
    assert.ok(bad.errors.some((e) => /presence never unlocks/.test(e.message)));
    const v = c.variables.save({ id: 'daheim', name: 'daheim', type: 'string', value: 'false' });
    c.mk({ name: 'merken', triggers: [{ type: 'event', entityId: who, op: '=', to: 'true' }], branches: [{ conditions: [], actions: [{ type: 'variable', varId: v.id, value: 'true' }] }] });
    const open = c.mk({ name: 'auf', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'lock', entityId: lock, targetLockState: 'UNLOCKED' }] }] });
    assert.strictEqual(c.rt.presenceBlocked(open), false, 'no connection to presence: runs');
    const chained = c.mk({ name: 'auf2', triggers: [{ type: 'event', entityId: `var:${v.id}`, op: '=', to: 'true' }], branches: [{ conditions: [], actions: [{ type: 'lock', entityId: lock, targetLockState: 'UNLOCKED' }] }] });
    assert.strictEqual(c.rt.presenceBlocked(chained), true);
    assert.strictEqual(c.rt.runNow(chained.id).ok, false);
  }
  console.log('rules-runtime-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
