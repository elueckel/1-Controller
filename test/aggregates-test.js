'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Recorder } = require('../lib/history/recorder');
const { Aggregates } = require('../lib/history/aggregates');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { Arbiter } = require('../lib/core/arbiter');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { evalCondition } = require('../lib/rules/engine');
const { validateRule } = require('../lib/rules/schema');
const { createRouter } = require('../lib/connectors/contract');

const T0 = Date.UTC(2026, 10, 21, 10, 0, 0);
const clock = { t: T0 };
const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus, now: () => clock.t });
const item = (deviceId, extra) => ({ deviceId, channelIndex: 0, field: 'v', capability: 'power', name: deviceId, unit: 'W', value: 100, attrs: {}, available: true, ...extra });
registry.sync('hm', [item('P1', {}), item('L1', { capability: 'switch', value: false, unit: '' }), item('T1', { capability: 'text', value: 'x', unit: '' })]);
registry.sync('reports', [item('R0', {})]);
const pid = registry.list().find((e) => e.deviceId === 'P1').id;
const lid = registry.list().find((e) => e.deviceId === 'L1').id;
const rid = registry.list().find((e) => e.deviceId === 'R0').id;
const tid = registry.list().find((e) => e.deviceId === 'T1').id;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-agg-'));
const rec = new Recorder({ db, bus, registry, file: path.join(dir, 'timeseries.db'), now: () => clock.t, flushMs: 1e9 });
rec.start();
rec.save({ entityId: pid });
const base = Math.floor(T0 / 1000) - 4 * 3600;
for (let i = 0; i < 8; i++) rec.buffer.add(pid, base + i * 1800, 100 * (i % 2 ? 3 : 1)); // 100 / 300 W
rec.flush('t');

const ag = new Aggregates({ db, registry, recorder: rec, publish: (items, o) => registry.sync('reports', items, o), now: () => clock.t });
assert.throws(() => ag.save({ id: 'a0', name: 'x', sourceEntityId: rid, stat: 'avg' }), /cannot be the source/);
assert.throws(() => ag.save({ id: 'a0', name: 'x', sourceEntityId: tid, stat: 'avg' }), /neither recorded nor numeric/);
assert.throws(() => ag.save({ id: 'a0', name: 'x', sourceEntityId: pid, stat: 'sum' }), /stat/);
assert.throws(() => ag.save({ id: 'a0', name: 'x', sourceEntityId: pid, stat: 'avg', windowH: 9000 }), /windowH/);
assert.throws(() => ag.save({ id: 'a0', name: 'x', sourceEntityId: pid, stat: 'avg', align: 'week' }), /align/);

const a = ag.save({ id: 'a1', name: 'Avg power', sourceEntityId: pid, stat: 'avg', windowH: 6 });
assert.strictEqual(a.value, 200);
assert.strictEqual(a.unit, 'W');
assert.strictEqual(a.available, true);
const e = registry.get(a.entityId);
assert.strictEqual(e.connector, 'reports');
assert.strictEqual(e.capability, 'aggregate');
assert.strictEqual(ag.save({ id: 'a2', name: 'Energy', sourceEntityId: pid, stat: 'integral', windowH: 6 }).unit, 'Wh');
assert.strictEqual(ag.save({ id: 'a3', name: 'Today', sourceEntityId: pid, stat: 'max', align: 'today' }).value, 300);
assert.strictEqual(ag.list().length, 3);

// rules see it like a sensor
const calendar = new Calendar({ db, now: () => clock.t });
const variables = new Variables({ db, bus });
const groups = new Groups({ db, registry });
const notify = new Notify({ db, fetchImpl: async () => {} });
const arbiter = new Arbiter({ db, bus, registry, now: () => clock.t, send: createRouter([{ id: 'hm', send: async () => ({ path: '/p' }) }, { id: 'reports' }]) });
const rt = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: new RuleStore({ db, bus, now: () => clock.t }), now: () => clock.t });
let ctx = rt.buildContext(clock.t);
assert.strictEqual(ctx.values[a.entityId], 200);
const cond = { kind: 'device', entityId: a.entityId, op: '>=', value: 150 };
assert.strictEqual(evalCondition(cond, ctx, 'c').pass, true);
assert.strictEqual(evalCondition({ ...cond, op: '<' }, ctx, 'c').pass, false);

// validator: ok as condition and event trigger, not as an action target
const deps = { registry, variables, groups, calendar, notify };
const v = validateRule({
  name: 'r', enabled: true, triggers: [{ type: 'event', entityId: a.entityId, op: '<', to: 5, hysteresis: 0.5 }],
  branches: [{ conditions: [cond], actions: [{ type: 'switch', entityId: lid, on: true }] }],
}, deps);
assert.ok(v.ok, JSON.stringify(v.errors));
const bad = validateRule({ name: 'r', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: a.entityId, on: true }] }] }, deps);
assert.ok(!bad.ok && /needs a switch entity/.test(bad.errors[0].message));
// a command to it fails at the router
assert.throws(() => createRouter([{ id: 'reports' }])({ connector: 'reports' }, {}, {}), /connector reports accepts no commands/);

// recorder failed -> unavailable, denied with a reason
rec.stateName = 'failed';
ag.refresh();
assert.strictEqual(registry.getState(a.entityId).available, false);
ctx = rt.buildContext(clock.t);
const r = evalCondition(cond, ctx, 'c');
assert.strictEqual(r.pass, false);
assert.match(r.fact, /nicht erreichbar/);
rec.stateName = 'ok';

// maintenance refreshes started aggregates
ag.start();
let n = 0;
const pub = ag.publish;
ag.publish = (...x) => { n++; return pub(...x); };
rec.maintenance('run');
assert.ok(n >= 1, 'refresh after maintenance');
ag.stop();

// avg on a windDirection entity is circular
registry.sync('hm', [item('W1', { capability: 'windDirection', unit: '°', value: 350 })]);
const wid = registry.list().find((e) => e.deviceId === 'W1').id;
rec.save({ entityId: wid });
rec.buffer.add(wid, base + 3600, 350);
rec.buffer.add(wid, base + 7200, 10);
rec.flush('t');
const wa = ag.save({ id: 'aw', name: 'Avg wind dir', sourceEntityId: wid, stat: 'avg', windowH: 6 });
assert.ok(Math.min(wa.value, 360 - wa.value) < 0.01, `wind avg ${wa.value}`);
ag.delete('aw');

ag.delete('a1');
assert.strictEqual(ag.get('a1'), null);
assert.strictEqual(registry.get(a.entityId).present, false);
rec.stop();
console.log('aggregates-test: ok');
