'use strict';
// Performance pass, group 2 (per-delta work): a delta re-extracts only the touched devices, yet the registry
// must end up identical (entities, states, state.changed sequence) to the old extract-everything handler.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { HcuConnector } = require('../lib/connectors/homematic/HcuConnector');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const clone = (o) => JSON.parse(JSON.stringify(o));
const k = (e) => `${e.connector}|${e.deviceId}|${e.channelIndex}|${e.field}`;

// --- mapping: deviceIds subset == filter of the full pass; groups skipped
{
  const st = systemState();
  const full = extractEntities(st);
  for (const ids of [['LAMP'], ['THERMO', 'PSM'], ['PLUGIN'], ['NOPE'], []]) {
    const sub = extractEntities(st, { deviceIds: ids });
    assert.deepStrictEqual(sub, full.filter((i) => ids.includes(i.deviceId) && i.deviceId !== 'H1'), ids.join());
  }
  assert.ok(full.some((i) => i.deviceId === 'H1'), 'full pass has the heating group');
  assert.ok(!extractEntities(st, { deviceIds: ['H1'] }).length, 'a group id is not a device');
  assert.deepStrictEqual(extractEntities(st, { deviceIds: ['PLUGIN'], ignorePluginDevices: false }).map((i) => i.deviceId), ['PLUGIN']);
}

// --- old handler vs new handler on the same event stream
function rig(mode) {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => 1000 });
  const events = [];
  bus.on('state.changed', (e) => { const ent = registry.get(e.entityId); events.push(`${ent ? k(ent) : '?'}=${JSON.stringify([e.value, e.attrs, e.available])}`); });
  const c = new HcuConnector({ host: 'x', authToken: 't', pluginId: 'de.test.plugin', getConfigTemplate: () => ({}), log: () => {} });
  c.connected = true;
  let extracted = 0;
  c.on('stateChanged', (state, opts, deviceIds) => {
    const items = extractEntities(state, mode === 'new' ? { deviceIds } : {});
    extracted += items.length;
    registry.sync('hm', items, opts);
  });
  return { c, registry, events, extracted: () => extracted };
}
const dump = (r) => r.registry.list().map((e) => [k(e), e.name, e.room, e.roomId, e.present, e.capability, JSON.stringify(r.registry.getState(e.id))]).sort((a, b) => (a[0] < b[0] ? -1 : 1));

const A = rig('old');
const B = rig('new');
const both = (f) => { f(A.c); f(B.c); };
const tx = (events) => ({ eventTransaction: { events } });
const base = systemState();
both((c) => { c.systemState = clone(base); c.emit('stateChanged', c.systemState, { full: true }); });
assert.deepStrictEqual(dump(A), dump(B));
const afterFull = B.extracted();

const lamp = (on) => { const d = clone(base.devices.LAMP); d.functionalChannels[1].on = on; return d; };
const steps = [
  tx({ 1: { pushEventType: 'DEVICE_CHANGED', device: lamp(true) } }),                                   // plain value change
  tx({ 1: { pushEventType: 'DEVICE_CHANGED', device: lamp(true) } }),                                   // no-op delta
  tx({ 1: { pushEventType: 'DEVICE_CHANGED', device: lamp(false) }, 2: { pushEventType: 'DEVICE_CHANGED', device: (() => { const d = clone(base.devices.THERMO); d.functionalChannels[1].actualTemperature = 22.5; return d; })() } }),
  tx({ 1: { pushEventType: 'DEVICE_ADDED', device: (() => { const d = clone(base.devices.LAMP); d.id = 'LAMP2'; d.label = 'Neu'; d.functionalChannels[1].groups = ['R2']; return d; })() } }),
  tx({ 1: { pushEventType: 'DEVICE_CHANGED', device: (() => { const d = clone(base.devices.OFFLINE); d.functionalChannels[0].unreach = false; return d; })() } }), // availability flip
  tx({ 1: { pushEventType: 'DEVICE_REMOVED', id: 'DIMMER' } }),                                         // a delta never removes entities
  tx({ 1: { pushEventType: 'GROUP_CHANGED', group: { id: 'R1', type: 'META', label: 'Wohnen neu' } } }), // room rename: full pass, devices follow
  tx({ 1: { pushEventType: 'GROUP_CHANGED', group: { ...clone(base.groups.H1), setPointTemperature: 23 } } }), // heating group entity
  tx({ 1: { pushEventType: 'HOME_CHANGED', home: { timeZoneId: 'Europe/Berlin', x: 1 } } }),
  tx({ 1: { pushEventType: 'GROUP_REMOVED', id: 'R2' } }),
  tx({ 1: { pushEventType: 'DEVICE_CHANGED', device: lamp(true) } }),
];
let deltaB = 0;
for (const s of steps) {
  both((c) => c._applyEventTransaction(clone(s)));
  assert.deepStrictEqual(dump(A), dump(B), JSON.stringify(s).slice(0, 80));
  assert.deepStrictEqual(A.events, B.events, 'state.changed sequence: ' + JSON.stringify(s).slice(0, 80));
}
assert.ok(A.registry.list().some((e) => e.deviceId === 'DIMMER' && e.present), 'removed device keeps its entity until a full pass (unchanged behaviour)');
assert.ok(B.registry.list().some((e) => e.deviceId === 'DIMMER' && e.present));
assert.ok(B.registry.list().some((e) => e.deviceId === 'LAMP' && e.room === 'Wohnen neu'), 'group rename reached the devices');
const perDelta = B.extracted() - afterFull;
console.log(`  items extracted over ${steps.length} deltas: old ${A.extracted() - afterFull}, new ${perDelta}`);
assert.ok(perDelta < A.extracted() - afterFull);

// a full pass after the deltas: entities absent from the full state become unavailable/missing, as before
both((c) => { const s = clone(c.systemState); delete s.devices.LAMP2; c.systemState = s; c.emit('stateChanged', s, { full: true }); });
assert.deepStrictEqual(dump(A), dump(B));
assert.strictEqual(B.registry.list().find((e) => e.deviceId === 'LAMP2').present, false);

// reconnect: state nulled, deltas dropped until the next full refresh
{
  const n = B.events.length;
  B.c.systemState = null;
  B.c._applyEventTransaction(clone(steps[0]));
  assert.strictEqual(B.events.length, n);
  assert.strictEqual(B.c.getCachedState(), null);
}

// --- registry._setState attrs compare: same decisions as the JSON comparison
{
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const reg = new Registry({ db, bus, now: () => 1 });
  let n = 0;
  bus.on('state.changed', () => n++);
  const item = (attrs, value = 1) => [{ deviceId: 'D', channelIndex: 1, field: 'f', capability: 'x', name: 'n', value, attrs }];
  const cases = [
    [{ a: 1, b: 'x' }, { a: 1, b: 'x' }, false],
    [{ a: 1 }, { a: 2 }, true],
    [{ a: 1, b: 2 }, { b: 2, a: 1 }, true],           // key order counted as different by JSON.stringify
    [{ a: [1, 2] }, { a: [1, 2] }, false],            // nested equal, via the fallback
    [{ a: [1, 2] }, { a: [1, 3] }, true],
    [{ a: 1 }, { a: 1, b: 1 }, true],
    [{ a: undefined }, {}, false],                    // JSON drops undefined
    [{ a: NaN }, { a: null }, false],                 // JSON turns NaN into null
    [{}, {}, false],
  ];
  for (const [p, q, changes] of cases) {
    reg.sync('t', item(p)); n = 0;
    reg.sync('t', item(q));
    assert.strictEqual(n === 1, changes, `${JSON.stringify(p)} -> ${JSON.stringify(q)}`);
    assert.strictEqual(n === 1, JSON.stringify(p) !== JSON.stringify(q));
  }
  const big = {}; for (let i = 0; i < 12; i++) big[`k${i}`] = i;
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 20000; i++) reg.sync('t', item({ ...big }));
  console.log(`  bench registry.sync unchanged attrs: ${(Number(process.hrtime.bigint() - t0) / 1e6 / 20000).toFixed(4)} ms/item`);
}

console.log('perf-delta: ok');
