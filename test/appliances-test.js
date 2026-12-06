'use strict';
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
const { validateRule } = require('../lib/rules/schema');
const { Appliances, statusText } = require('../lib/connectors/derived/appliances');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const tick = () => new Promise((r) => setImmediate(r));
const MIN = 60000;
const T0 = Date.UTC(2026, 10, 21, 12, 0, 0);

(async () => {
  const db = openDb(':memory:');
  const clock = { t: T0 };
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  registry.sync('hm', [
    ...extractEntities(systemState()),
    { deviceId: 'PLUG', channelIndex: 0, field: 'power', capability: 'power', name: 'Washer plug', room: 'Cellar', unit: 'W', value: 0 },
  ]);
  const plug = registry.idFor('hm', 'PLUG', 0, 'power');
  const setW = (w) => registry.sync('hm', [{ deviceId: 'PLUG', channelIndex: 0, field: 'power', capability: 'power', name: 'Washer plug', room: 'Cellar', unit: 'W', value: w }]);
  const ap = new Appliances({ db, registry, now: () => clock.t, publish: (items, o) => registry.sync('derived', items, o) });

  // validation: not a power entity, unknown entity
  const lamp = registry.list().find((e) => e.deviceId === 'LAMP' && e.field === 'on').id;
  assert.throws(() => ap.save({ id: 'x', name: 'X', powerEntityId: lamp }), /power/);
  assert.throws(() => ap.save({ id: 'x', name: 'X', powerEntityId: 'nope' }), /unknown/);

  // a new appliance publishes idle under connector derived
  ap.save({ id: 'w1', name: 'Washer', powerEntityId: plug });
  const eid = registry.idFor('derived', 'w1', 0, 'state');
  assert.ok(eid);
  // not set up yet: idle/notSetUp in the attrs, value stays 'idle'
  assert.deepStrictEqual([registry.getState(eid).attrs.stage, registry.getState(eid).attrs.reason], ['idle', 'notSetUp']);
  assert.strictEqual(registry.get(eid).capability, 'appliance');
  assert.strictEqual(registry.get(eid).room, 'Cellar');
  assert.strictEqual(registry.getState(eid).value, 'idle');
  assert.strictEqual(ap.get('w1').status, 'new');

  // calibration
  const sample = async (w, min) => { clock.t += min * MIN; setW(w); ap.tick(clock.t); };
  ap.startCalibration('w1');
  assert.strictEqual(ap.get('w1').status, 'calibrating');
  assert.strictEqual(ap.get('w1').reason, 'calibrating');
  assert.strictEqual(registry.getState(eid).attrs.reason, 'calibrating');
  await sample(2, 1);
  await sample(100, 1);
  await sample(100, 5);
  await sample(0, 10);
  await sample(100, 5);
  await sample(0, 1);
  assert.ok(ap.calibration('w1').started);
  assert.ok(ap.calibration('w1').sampleCount >= 6);
  ap.evaluateCalibration('w1');
  const cal = ap.calibration('w1');
  assert.strictEqual(cal.reason, 'manual', 'calibration reasons are codes');
  assert.ok(ap.curve('w1').length >= 6 && ap.curve('nope').length === 0);
  assert.ok(cal.hasResult && cal.result.suggestion.powerThresholdW > 0);
  ap.applyCalibration('w1', cal.result.suggestion);
  let a = ap.get('w1');
  assert.strictEqual(a.status, 'active');
  assert.strictEqual(a.calibration, null);
  assert.ok(a.learned && a.learned.runtimeMinutes > 0);
  ap.save({ id: 'w1', name: 'Washer', powerEntityId: plug, powerThresholdW: 8, minRuntimeMinutes: 2, finishDelayMinutes: 5 });
  assert.strictEqual(ap.get('w1').status, 'active', 'save keeps status');

  // rule on the finish event
  const calendar = new Calendar({ db, now: () => clock.t });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db, fetchImpl: async () => {} });
  const calls = [];
  const arbiter = new Arbiter({ db, bus, registry, now: () => clock.t, send: async (e, target) => { calls.push(target); return { path: '/p' }; } });
  const store = new RuleStore({ db, bus, now: () => clock.t });
  const rt = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store, now: () => clock.t, sleep: async () => {} });
  const v = validateRule({
    enabled: true, name: 'Washer done', triggers: [{ type: 'event', entityId: eid, op: '=', to: 'finished' }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: lamp, on: true }] }],
  }, { registry, variables, groups, calendar, notify });
  assert.ok(v.ok, JSON.stringify(v.errors));
  store.save(v.rule);
  // {{trigger.durationMin}} resolves to the attr of the entity that fired the rule
  variables.save({ id: 'dur', name: 'Dauer', type: 'number', value: 0 });
  const v2 = validateRule({
    enabled: true, name: 'Washer duration', triggers: [{ type: 'event', entityId: eid, op: '=', to: 'finished' }],
    branches: [{ conditions: [], actions: [{ type: 'variable', varId: 'dur', value: '{{trigger.durationMin}}' }] }],
  }, { registry, variables, groups, calendar, notify });
  assert.ok(v2.ok, JSON.stringify(v2.errors));
  store.save(v2.rule);
  await rt.ready();

  const changes = [];
  bus.on('state.changed', (s) => { if (s.entityId === eid) changes.push(s.value); });
  const step = async (w, min) => { await sample(w, min); await rt.evaluateAll(); await tick(); };
  for (let i = 0; i < 6; i++) await step(100, 0.5); // 3 minutes
  assert.strictEqual(registry.getState(eid).value, 'running');
  assert.strictEqual(registry.getState(eid).attrs.stage, 'running');
  await step(0, 0.5);
  assert.deepStrictEqual([registry.getState(eid).attrs.stage, registry.getState(eid).attrs.reason], ['finishing', 'pause']);
  assert.ok(ap.get('w1').finishInMin > 0);
  for (let i = 0; i < 11; i++) await step(0, 0.5); // 6 minutes
  assert.strictEqual(registry.getState(eid).value, 'finished');
  assert.strictEqual(changes.filter((x) => x === 'finished').length, 1);
  assert.strictEqual(calls.length, 1, 'rule fired once');
  assert.strictEqual(registry.getState(eid).attrs.stage, 'done');
  assert.strictEqual(variables.get('dur').value, 3, 'duration excludes the finish delay');
  assert.notStrictEqual(statusText(ap.get('w1'), 'de'), statusText(ap.get('w1'), 'en'));
  assert.match(statusText(ap.get('w1'), 'en'), /Done/);
  // an unavailable plug reads as noReading, not as a stale stage
  registry.sync('hm', [{ deviceId: 'PLUG', channelIndex: 0, field: 'power', capability: 'power', name: 'Washer plug', room: 'Cellar', unit: 'W', value: 0, available: false }]);
  assert.strictEqual(ap.get('w1').reason, 'noReading');
  setW(0);
  assert.ok(ap.get('w1').runtimeMin >= 2);
  ap.reset('w1');
  assert.strictEqual(registry.getState(eid).value, 'idle');

  // a 6th appliance is rejected
  for (let i = 2; i <= 5; i++) ap.save({ id: `w${i}`, name: `A${i}`, powerEntityId: plug });
  assert.throws(() => ap.save({ id: 'w6', name: 'A6', powerEntityId: plug }), /at most/);
  assert.strictEqual(ap.list().length, 5);

  // delete leaves the entity non-present
  ap.delete('w1');
  assert.strictEqual(registry.get(eid).present, false);
  assert.strictEqual(ap.get('w1'), null);

  // orphaned calibrating rows are reset on construction
  const ts = 1;
  db.prepare("INSERT INTO appliances (id,name,power_entity_id,status,learned,created_at,updated_at) VALUES ('o1','O1',?,'calibrating','{}',?,?)").run(plug, ts, ts);
  db.prepare("DELETE FROM appliances WHERE id='w2'").run();
  db.prepare("INSERT INTO appliances (id,name,power_entity_id,status,created_at,updated_at) VALUES ('o2','O2',?,'calibrating',?,?)").run(plug, ts, ts);
  const ap2 = new Appliances({ db, registry, publish: () => {} });
  assert.strictEqual(ap2.get('o1').status, 'active');
  assert.strictEqual(ap2.get('o2').status, 'new');

  console.log('appliances-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
