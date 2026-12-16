'use strict';
// Opt-in virtual HCU devices (lib/core/hcuPublish.js, owner decision 2026-12-15). Fakes only: in-memory DB, a fake socket, spy connectors.
// Deny cases: nothing without main switch AND chosen device; never connectors other than shelly/hue/sigenergy/presence; never cover,
// button, lock, scene, wallbox or EMS; display-only devices refuse commands; HCU commands only through Arbiter.command; admin port only.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { HcuConnector } = require('../lib/connectors/homematic/HcuConnector');
const { createHmRoutes } = require('../lib/connectors/homematic/routes');
const { HcuPublisher, validateDevice, hcuIdFor, CONNECTORS } = require('../lib/core/hcuPublish');
const { Backups, applyStagedRestore } = require('../lib/core/backup');
const { TimeSeriesStore } = require('../lib/history/store');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ROOT = path.join(__dirname, '..');
const strip = (src) => src.split('\n').map((l) => l.replace(/^\s*\/\/.*$/, '').replace(/\s\/\/\s.*$/, '')).join('\n');

function make({ withControl = true, validate, throwDevices = false, errGap = 200 } = {}) {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const calls = [];
  const logs = [];
  const spy = (id, writes) => ({ id, writes, send: async (e, t) => { calls.push({ id: e.id, connector: e.connector, field: e.field, target: t }); return { path: '/spy' }; } });
  const arbiter = new Arbiter({ db, bus, registry, defaults: { detectManual: false }, send: createRouter([spy('shelly', ['switch']), spy('hue', ['switch', 'dimmer', 'colour']), { id: 'hm', send: async () => { throw new Error('hm must not be reached'); } }]) });
  const sent = [];
  const shellyList = [
    { id: 's1', name: 'Plug', kind: 'switch', host: '192.168.1.5', password: 'x', hasPassword: true, hook: { token: 'x' } },
    { id: 's2', name: 'Meter', kind: 'em3', host: '192.168.1.6' },
    { id: 's3', name: 'Blind', kind: 'cover', host: '192.168.1.7' },
    { id: 's4', name: 'Inputs', kind: 'input', host: '192.168.1.8' },
    { id: 'sl', name: 'Lockrelay', kind: 'switch', host: '192.168.1.9' },
  ];
  let activeChanged = 0;
  let pub = null;
  const c = new HcuConnector({
    host: 'x', authToken: 't', pluginId: 'de.test.plugin', log: (m) => logs.push(m), errorAnnounceGapMs: errGap,
    getDevices: throwDevices ? () => { throw new Error('boom'); } : () => pub.devices(true),
    ...(withControl ? { onControl: (r) => pub.control(r) } : {}),
    ...(throwDevices ? {} : { getStatusDevices: (ids) => pub.statusDevices(ids) }),
  });
  c.connected = true;
  c.ws = { send: (raw) => sent.push(JSON.parse(raw)) };
  pub = new HcuPublisher({ db, bus, registry, arbiter, log: (m) => logs.push(m), getConnector: () => c, shellyDevices: () => shellyList, onActiveChanged: () => { activeChanged++; }, announceMs: 20, flushMs: 20, ...(validate ? { validate } : {}) });
  const it = (connector, deviceId, channelIndex, field, capability, name, value, extra = {}) => ({ deviceId, channelIndex, field, capability, name, value, room: 'R', unit: '', ...extra });
  const seed = {
    shelly: [
      it('shelly', 's1', 0, 'output', 'switch', 'Plug', true), it('shelly', 's1', 0, 'power', 'power', 'Plug power', 12.5), it('shelly', 's1', 0, 'energy', 'energy', 'Plug energy', 1.234),
      it('shelly', 's1', 0, 'temperature', 'temperature', 'Plug temp', 21.5),
      it('shelly', 's2', 0, 'power', 'power', 'Meter power', -300), it('shelly', 's2', 0, 'energyImport', 'energy', 'Meter import', 100), it('shelly', 's2', 0, 'energyExport', 'energy', 'Meter export', 50),
      ...[1, 2, 3].flatMap((n) => [it('shelly', 's2', n, 'power', 'power', `Meter power L${n}`, 10 * n), it('shelly', 's2', n, 'energyImport', 'energy', `Meter import L${n}`, n), it('shelly', 's2', n, 'energyExport', 'energy', `Meter export L${n}`, n + 1)]),
      it('shelly', 's3', 0, 'shutterLevel', 'shutter', 'Blind', 0.5), it('shelly', 's3', 0, 'power', 'power', 'Blind power', 5),
      it('shelly', 's4', 1, 'input', 'signal', 'Signal', true), it('shelly', 's4', 2, 'keypress', 'button', 'Button', null),
      it('shelly', 'sl', 0, 'output', 'lock', 'Lock', true),
    ],
    hue: [
      it('hue', 'L1', 0, 'light', 'dimmer', 'Lamp1', 0.4, { attrs: { on: true } }), it('hue', 'L2', 0, 'light', 'switch', 'Lamp2', false),
      it('hue', 'M1', 0, 'motion', 'motion', 'Motion', true), it('hue', 'LL1', 0, 'illumination', 'illumination', 'Light', 25000), it('hue', 'T1', 0, 'temperature', 'temperature', 'Temp', 70),
      it('hue', 'B1', 0, 'keypress', 'button', 'Button', null), it('hue', 'SC1', 0, 'scene', 'scene', 'Scene', null),
    ],
    presence: [it('presence', 'user:u1', 0, 'home', 'presence', 'Anna', true), it('presence', 'any', 0, 'home', 'presence', 'Anyone', null, { available: false }), it('presence', 'group:g1', 0, 'home', 'presence', 'Group', false)],
    sigenergy: [
      it('sigenergy', 'plant', 0, 'gridPower', 'power', 'Grid', 500), it('sigenergy', 'plant', 0, 'pvPower', 'power', 'PV', 2000), it('sigenergy', 'plant', 0, 'homePower', 'power', 'Home', 1200),
      it('sigenergy', 'plant', 0, 'emsMode', 'mode', 'EMS', 'x'), it('sigenergy', 'inverter', 0, 'batteryPower', 'power', 'Bat', 300), it('sigenergy', 'inverter', 0, 'batterySoc', 'soc', 'SOC', 55),
      it('sigenergy', 'wallbox', 0, 'charging', 'switch', 'Wallbox', false), it('sigenergy', 'wallbox', 0, 'chargeCurrent', 'setpoint', 'Current', 16),
    ],
    hm: [it('hm', 'LAMP', 1, 'on', 'switch', 'HmLamp', true)],
    'x-foo': [it('x-foo', 'f', 0, 'on', 'switch', 'Foo', true)],
    sigencloud: [it('sigencloud', 'plant', 0, 'gridPower', 'power', 'Cloud grid', 9)],
  };
  // seed after the publisher exists so state changes are seen; entities of hue first so lastLevel is learned
  const sync = () => { for (const [k, v] of Object.entries(seed)) registry.sync(k, v, { full: true }); };
  const id = (connector, dev, ch, field) => registry.idFor(connector, dev, ch, field);
  const select = (cfg) => { setSetting(db, 'hcu.publish', cfg); pub._cfg = null; };
  const byName = (list, n) => list.filter((d) => d.deviceType === n);
  const pubId = (connector, dev, ch, role) => hcuIdFor(connector, dev, ch, role);
  return { db, bus, registry, arbiter, pub, c, sent, calls, logs, sync, id, select, byName, pubId, seed, shellyList, get activeChanged() { return activeChanged; } };
}

const ALL = { on: { shelly: true, hue: true, sigenergy: true, presence: true }, devices: { shelly: ['s1', 's2', 's3', 's4', 'sl'], hue: ['L1', 'L2', 'M1', 'LL1', 'T1', 'B1', 'SC1'], sigenergy: ['plant'], presence: ['user:u1', 'any', 'group:g1'] }, em: {} };

(async () => {
  // 1 (V) default: nothing, DISCOVER / STATUS answered with []
  {
    const t = make(); t.sync();
    assert.deepStrictEqual(t.pub.devices(), []);
    assert.strictEqual(t.pub.active(), false);
    t.c._handleMessage({ type: 'DISCOVER_REQUEST', id: 'd0' });
    t.c._handleMessage({ type: 'STATUS_REQUEST', id: 's0' });
    assert.deepStrictEqual(t.sent.find((m) => m.type === 'DISCOVER_RESPONSE').body.devices, []);
    assert.deepStrictEqual(t.sent.find((m) => m.type === 'STATUS_RESPONSE').body.devices, []);
  }
  // 2 (V) main switch without devices, devices without main switch
  {
    const t = make(); t.sync();
    t.select({ on: { shelly: true, hue: true, sigenergy: true, presence: true }, devices: {} });
    assert.deepStrictEqual(t.pub.devices(), []);
    t.select({ on: {}, devices: ALL.devices });
    assert.deepStrictEqual(t.pub.devices(), []);
    assert.strictEqual(t.pub.active(), false);
  }
  // 3 Shelly plug, 4 3EM, 5 (V) cover / button / lock
  {
    const t = make(); t.sync();
    t.select({ ...ALL, devices: { ...ALL.devices, hue: [], sigenergy: [], presence: [] } });
    let l = t.pub.devices();
    const sw = l.find((d) => d.deviceId === t.pubId('shelly', 's1', 0, 'switch'));
    assert.ok(/^ac_[0-9a-f]{24}$/.test(sw.deviceId));
    assert.deepStrictEqual(sw.features, [{ type: 'switchState', on: true }]);
    assert.strictEqual(sw.deviceId, t.pub.devices().find((d) => d.deviceId === sw.deviceId).deviceId, 'stable');
    const em = l.find((d) => d.deviceId === t.pubId('shelly', 's1', 0, 'meter'));
    assert.deepStrictEqual(em.features, [{ type: 'currentPower', currentPower: 12.5 }, { type: 'energyCounter', in: 1.234, out: 0 }]);
    const cs = l.find((d) => d.deviceId === t.pubId('shelly', 's1', 0, 'temp'));
    assert.deepStrictEqual(cs.deviceType === 'CLIMATE_SENSOR' && cs.features, [{ type: 'actualTemperature', actualTemperature: 21.5 }]);
    // 3EM sum
    const grid = t.byName(l, 'GRID_CONNECTION_POINT');
    assert.strictEqual(grid.length, 1);
    assert.deepStrictEqual(grid[0].features, [{ type: 'currentPower', currentPower: -300 }, { type: 'energyCounter', in: 50, out: 100 }]);
    assert.strictEqual(t.byName(l, 'ENERGY_METER').length, 1, 'only the plug meter');
    // phases
    t.select({ ...ALL, devices: { shelly: ['s2'] }, em: { s2: 'phases' } });
    l = t.pub.devices();
    assert.strictEqual(t.byName(l, 'ENERGY_METER').length, 3);
    assert.strictEqual(t.byName(l, 'GRID_CONNECTION_POINT').length, 0);
    // 5 (V)
    t.select({ ...ALL, devices: { shelly: ['s3', 's4', 'sl'] } });
    l = t.pub.devices();
    assert.deepStrictEqual(l.map((d) => d.deviceId), [t.pubId('shelly', 's4', 1, 'signal')], 'only the display-only input signal');
    assert.deepStrictEqual(l[0].deviceType, 'SWITCH');
    assert.ok(!l.some((d) => d.friendlyName.includes('Blind') || d.friendlyName.includes('Button') || d.friendlyName.includes('Lock')));
  }
  // 6 Hue
  {
    const t = make(); t.sync();
    t.select({ ...ALL, devices: { hue: ['L1', 'L2', 'M1', 'LL1', 'T1'] } });
    const l = t.pub.devices();
    const f = (k) => l.find((d) => d.deviceId === t.pubId('hue', k, 0, k === 'M1' ? 'motion' : k.startsWith('L') && k[1] === 'L' ? 'climate' : k === 'T1' ? 'climate' : 'switch'));
    assert.deepStrictEqual(f('L1').features, [{ type: 'switchState', on: true }]);
    assert.deepStrictEqual(f('L2').features, [{ type: 'switchState', on: false }]);
    assert.deepStrictEqual(f('M1').features, [{ type: 'switchState', on: true }]);
    assert.deepStrictEqual(f('LL1').features, [{ type: 'illumination', illumination: 20000 }]);
    assert.deepStrictEqual(f('T1').features, [{ type: 'actualTemperature' }], '70 degrees: no value');
    // (V) button and scene are not choosable, and never published even from a raw setting
    for (const k of ['B1', 'SC1']) {
      assert.throws(() => t.pub.save({ connector: 'hue', device: k, on: true }), (e) => e.status === 404);
    }
    t.select({ ...ALL, devices: { hue: ['B1', 'SC1'] } });
    assert.deepStrictEqual(t.pub.devices(), []);
  }
  // 7 presence, 8 sigenergy
  {
    const t = make(); t.sync();
    t.select({ ...ALL, devices: { presence: ['user:u1', 'any', 'group:g1'], sigenergy: ['plant'] } });
    const l = t.pub.devices();
    const p = (k) => l.find((d) => d.deviceId === t.pubId('presence', k, 0, 'presence')).features;
    assert.deepStrictEqual(p('user:u1'), [{ type: 'switchState', on: true }]);
    assert.deepStrictEqual(p('any'), [{ type: 'switchState' }]);
    assert.deepStrictEqual(p('group:g1'), [{ type: 'switchState', on: false }]);
    assert.deepStrictEqual(t.byName(l, 'INVERTER')[0].features, [{ type: 'currentPower', currentPower: 2000 }]);
    assert.deepStrictEqual(t.byName(l, 'BATTERY')[0].features, [{ type: 'batteryState', batteryLevel: 0.55 }, { type: 'currentPower', currentPower: 300 }]);
    assert.deepStrictEqual(t.byName(l, 'GRID_CONNECTION_POINT')[0].features, [{ type: 'currentPower', currentPower: 500 }]);
    assert.deepStrictEqual(t.byName(l, 'ENERGY_METER')[0].features, [{ type: 'currentPower', currentPower: 1200 }]);
    const sig = l.filter((d) => d.modelType.startsWith('Sigenergy'));
    assert.strictEqual(sig.length, 4);
    assert.ok(!sig.some((d) => d.features.some((x) => x.type === 'switchState')), 'no switch from Sigenergy');
    assert.ok(!JSON.stringify(sig).match(/Wallbox|EMS|Current/), 'nothing of the wallbox');
  }
  // 9 (V) other connectors in a raw setting, broken JSON
  {
    const t = make(); t.sync();
    t.select({ on: { hm: true, sigencloud: true, 'x-foo': true }, devices: { hm: ['LAMP'], sigencloud: ['plant'], 'x-foo': ['f'] } });
    assert.deepStrictEqual(t.pub.devices(), []);
    assert.strictEqual(t.pub.active(), false);
    assert.deepStrictEqual(CONNECTORS, ['shelly', 'hue', 'sigenergy', 'presence']);
    t.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('hcu.publish', '{broken')").run();
    t.pub._cfg = null;
    assert.deepStrictEqual(t.pub.devices(), []);
    t.c._handleMessage({ type: 'DISCOVER_REQUEST', id: 'd9' });
    assert.ok(t.sent.find((m) => m.id === 'd9' && m.body.devices.length === 0), 'still answered');
  }
  // 10 validator, skipped, throwing getDevices
  {
    const ok = { deviceId: 'ac_abc', deviceType: 'SWITCH', modelType: 'm', firmwareVersion: '1', friendlyName: 'n', features: [{ type: 'switchState', on: true }] };
    assert.deepStrictEqual(validateDevice(ok), []);
    const bad = (o) => assert.ok(validateDevice({ ...ok, ...o }).length > 0, JSON.stringify(o));
    bad({ deviceType: 'LIGHT' }); bad({ features: [{ type: 'switchState', on: true }, { type: 'switchState', on: false }] }); bad({ features: [{ type: 'switchState', on: 'yes' }] });
    bad({ deviceType: 'BATTERY', features: [{ type: 'batteryState', batteryLevel: 55 }, { type: 'currentPower', currentPower: 1 }] });
    bad({ deviceType: 'CLIMATE_SENSOR', features: [{ type: 'actualTemperature', actualTemperature: 70 }] });
    bad({ deviceType: 'CLIMATE_SENSOR', features: [{ type: 'illumination', illumination: 30000 }] });
    bad({ deviceType: 'ENERGY_METER', features: [] }); bad({ friendlyName: 5 }); bad({ friendlyName: 'a‮b' });
    bad({ deviceType: 'ENERGY_METER', features: [{ type: 'currentPower', currentPower: 1 }, { type: 'energyCounter', in: 1 }] });
    bad({ deviceType: 'ENERGY_METER', features: [{ type: 'currentPower', currentPower: 1 }, { type: 'energyCounter', out: 1 }] });
    const t = make({ validate: (d) => (d.deviceType === 'SWITCH' ? ['switch refused'] : validateDevice(d)) }); t.sync();
    t.select({ ...ALL, devices: { shelly: ['s1'] } });
    const l = t.pub.devices();
    assert.ok(l.length > 0 && !l.some((d) => d.deviceType === 'SWITCH'), 'the rest is still reported');
    assert.ok(t.pub.skipped.length > 0 && t.pub.skipped[0].errors[0] === 'switch refused');
    assert.ok(t.logs.some((m) => /not reported because invalid/.test(m)));
    const w = make({ throwDevices: true });
    w.c._handleMessage({ type: 'DISCOVER_REQUEST', id: 'dx' });
    assert.deepStrictEqual(w.sent.find((m) => m.id === 'dx').body.devices, []);
    assert.ok(w.logs.some((m) => /device list failed/.test(m)));
  }
  // 11 message handling
  {
    const t = make(); t.sync();
    t.select({ ...ALL, devices: { shelly: ['s1'] } });
    t.c._handleMessage({ type: 'DISCOVER_REQUEST', id: 'dd' });
    const d = t.sent.find((m) => m.id === 'dd');
    assert.strictEqual(d.type, 'DISCOVER_RESPONSE');
    assert.ok(d.body.devices.length >= 3);
    const one = d.body.devices[0].deviceId;
    t.c._handleMessage({ type: 'STATUS_REQUEST', id: 'sa' });
    t.c._handleMessage({ type: 'STATUS_REQUEST', id: 'sb', body: { deviceIds: [one] } });
    assert.strictEqual(t.sent.find((m) => m.id === 'sa').body.devices.length, d.body.devices.length);
    assert.deepStrictEqual(t.sent.find((m) => m.id === 'sb').body.devices.map((x) => x.deviceId), [one]);
    const n = t.sent.length;
    t.c._handleMessage({ type: 'INCLUSION_EVENT', id: 'i1', body: {} });
    assert.strictEqual(t.sent.length, n, 'INCLUSION_EVENT sends nothing');
    t.c._handleMessage({ type: 'ERROR_RESPONSE', id: 'e1', body: {} });
    assert.strictEqual(t.sent.filter((m) => m.type === 'DISCOVER_RESPONSE').length, 2);
    t.c._handleMessage({ type: 'ERROR_RESPONSE', id: 'e2', body: {} });
    assert.strictEqual(t.sent.filter((m) => m.type === 'DISCOVER_RESPONSE').length, 2, 'not again inside the gap');
    const e = make(); e.c._handleMessage({ type: 'ERROR_RESPONSE', id: 'e3', body: {} });
    assert.strictEqual(e.sent.length, 0, 'no devices, no announce');
  }
  // 12 control
  {
    const t = make(); t.sync();
    t.select(ALL);
    t.pub.devices();
    const ctl = (deviceId, features) => t.pub.control({ deviceId, features });
    // Shelly switch off
    const swId = t.pubId('shelly', 's1', 0, 'switch');
    t.c._handleMessage({ type: 'CONTROL_REQUEST', id: 'c1', body: { deviceId: swId, features: [{ type: 'switchState', on: false }] } });
    await sleep(30);
    const resp = t.sent.find((m) => m.id === 'c1');
    assert.deepStrictEqual(resp.body, { deviceId: swId, success: true });
    assert.deepStrictEqual(t.calls.map((c) => [c.id, c.target.value]), [[t.id('shelly', 's1', 0, 'output'), false]]);
    const h = t.arbiter.history()[0];
    assert.strictEqual(h.source, 'manual'); assert.strictEqual(h.actor, 'hcu');
    assert.strictEqual(t.arbiter.getLease(t.id('shelly', 's1', 0, 'output')).actor, 'hcu');
    // Hue: lamp off then on again goes back to the last level; switch lamp on
    t.calls.length = 0;
    const l1 = t.pubId('hue', 'L1', 0, 'switch');
    t.registry.sync('hue', [{ ...t.seed.hue[0], value: 0.45 }], {}); // the level is learned from state changes after the list exists
    t.registry.sync('hue', [t.seed.hue[0]].map((x) => ({ ...x, value: 0, attrs: { on: false } })), {});
    assert.deepStrictEqual(await ctl(l1, [{ type: 'switchState', on: true }]), { success: true });
    assert.strictEqual(t.calls[0].target.value, 0.45);
    assert.deepStrictEqual(await ctl(t.pubId('hue', 'L2', 0, 'switch'), [{ type: 'switchState', on: true }]), { success: true });
    assert.strictEqual(t.calls[1].target.value, true);
    // (V) display-only devices
    const n0 = t.calls.length;
    const ro = [
      t.pubId('presence', 'user:u1', 0, 'presence'), t.pubId('hue', 'M1', 0, 'motion'), t.pubId('shelly', 's4', 1, 'signal'), t.pubId('shelly', 's1', 0, 'meter'),
      t.pubId('sigenergy', 'plant', 0, 'inverter'), t.pubId('sigenergy', 'plant', 0, 'battery'), t.pubId('sigenergy', 'plant', 0, 'grid'), t.pubId('sigenergy', 'plant', 0, 'home'),
    ];
    for (const d of ro) {
      t.sent.length = 0;
      const r = await ctl(d, [{ type: 'switchState', on: true }]);
      assert.deepStrictEqual(r, { success: false, error: { code: 'CONTROL_FAILED', message: 'read-only device' } }, d);
      assert.ok(t.sent.some((m) => m.type === 'STATUS_EVENT' && m.body.deviceId === d), 'actual state pushed back');
    }
    assert.strictEqual(t.calls.length, n0, 'the spy was not called');
    // (V) unknown, bad requests
    assert.strictEqual((await ctl('ac_000000000000000000000000', [{ type: 'switchState', on: true }])).error.code, 'UNKNOWN_DEVICE');
    assert.strictEqual((await ctl(swId, [{ type: 'switchState', on: 'true' }])).error.message, 'unsupported request');
    assert.strictEqual((await ctl(swId, undefined)).error.message, 'unsupported request');
    assert.strictEqual(t.calls.length, n0);
    // unavailable entity, failing send
    t.registry.markUnavailable('shelly');
    const un = await ctl(swId, [{ type: 'switchState', on: true }]);
    assert.strictEqual(un.success, false); assert.strictEqual(un.error.code, 'CONTROL_FAILED');
    // (V) main switch off -> UNKNOWN_DEVICE
    t.select({ ...ALL, on: {} });
    assert.strictEqual((await ctl(swId, [{ type: 'switchState', on: true }])).error.code, 'UNKNOWN_DEVICE');
    // (V) connector without onControl
    const w = make({ withControl: false });
    w.c._handleMessage({ type: 'CONTROL_REQUEST', id: 'c9', body: { deviceId: 'x', features: [] } });
    assert.deepStrictEqual(w.sent.find((m) => m.id === 'c9').body, { deviceId: 'x', success: false, error: { code: 'UNKNOWN_DEVICE', message: 'unknown device' } });
    // sending failure: the arbiter reports failed
    const f = make(); f.sync(); f.select(ALL);
    f.arbiter.send = async () => { throw new Error('device offline'); };
    const fr = await f.pub.control({ deviceId: f.pubId('shelly', 's1', 0, 'switch'), features: [{ type: 'switchState', on: false }] });
    assert.deepStrictEqual(fr.error, { code: 'CONTROL_FAILED', message: 'device offline' });
  }
  // 13 save announces once
  {
    const t = make(); t.sync();
    t.pub.save({ connector: 'presence', on: true });
    t.pub.save({ connector: 'presence', device: 'group:g1', on: true });
    await sleep(80);
    assert.strictEqual(t.sent.filter((m) => m.type === 'DISCOVER_RESPONSE').length, 1);
    const dev = t.sent.find((m) => m.type === 'DISCOVER_RESPONSE').body.devices;
    assert.strictEqual(dev.length, 1);
    t.pub.save({ connector: 'presence', device: 'group:g1', on: true });
    await sleep(80);
    assert.strictEqual(t.sent.filter((m) => m.type === 'DISCOVER_RESPONSE').length, 1, 'same save, nothing new');
    t.registry.setAlias(t.id('presence', 'group:g1', 0, 'home'), 'Familie');
    await sleep(80);
    assert.strictEqual(t.sent.filter((m) => m.type === 'DISCOVER_RESPONSE').length, 2, 'a new name is announced');
    // not connected: nothing, no throw
    const u = make(); u.sync(); u.c.connected = false;
    u.pub.save({ connector: 'presence', on: true }); u.pub.save({ connector: 'presence', device: 'group:g1', on: true });
    await sleep(80);
    assert.strictEqual(u.sent.length, 0);
  }
  // 14 status events
  {
    const t = make(); t.sync();
    t.pub.save({ connector: 'shelly', on: true }); t.pub.save({ connector: 'shelly', device: 's1', on: true });
    t.pub.save({ connector: 'hue', on: true });
    await sleep(80);
    t.sent.length = 0;
    const pw = t.id('shelly', 's1', 0, 'power');
    const upd = (v) => t.registry.sync('shelly', [{ ...t.seed.shelly[1], value: v }], {});
    upd(20);
    await sleep(80);
    const ev = t.sent.filter((m) => m.type === 'STATUS_EVENT');
    assert.strictEqual(ev.length, 1);
    assert.deepStrictEqual(ev[0].body.features[0], { type: 'currentPower', currentPower: 20 });
    upd(20); upd(20);
    await sleep(80);
    assert.strictEqual(t.sent.filter((m) => m.type === 'STATUS_EVENT').length, 1, 'same value, nothing');
    // (V) not chosen, hm, unavailable
    t.registry.sync('shelly', [{ ...t.seed.shelly[4], value: 77 }], {}); // s2 not chosen
    t.registry.sync('hm', [{ ...t.seed.hm[0], value: false }], {});
    t.registry.sync('hue', [{ ...t.seed.hue[1], value: true }], {}); // main switch hue on, L2 not chosen
    t.registry.markUnavailable('shelly');
    await sleep(80);
    assert.strictEqual(t.sent.filter((m) => m.type === 'STATUS_EVENT').length, 1);
    assert.ok(pw);
  }
  // 15 routes
  {
    const t = make(); t.sync();
    let on = 0;
    const route = createHmRoutes({ db: t.db, registry: t.registry, publisher: t.pub });
    const call = async (method, url, body, raw) => {
      let out;
      const qi = url.indexOf('?');
      const handled = await route({ method }, { writeHead() {}, end() {} }, { url: qi < 0 ? url : url.slice(0, qi), params: new URLSearchParams(qi < 0 ? '' : url.slice(qi + 1)), rawBody: raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body), json: (o, status = 200) => { out = { status, o }; } });
      return { handled, out };
    };
    assert.strictEqual((await call('GET', '/api/v1/hcu/publish')).out.status, 400);
    assert.strictEqual((await call('GET', '/api/v1/hcu/publish?connector=hm')).out.status, 400);
    const g = await call('GET', '/api/v1/hcu/publish?connector=shelly');
    assert.strictEqual(g.out.status, 200);
    const txt = JSON.stringify(g.out.o);
    for (const w of ['host', 'password', 'hasPassword', 'hook', '192.168']) assert.ok(!txt.includes(w), `no ${w} in the view`);
    assert.deepStrictEqual(g.out.o.devices.filter((d) => d.em).map((d) => d.key), ['s2']);
    const P = (b, raw) => call('PUT', '/api/v1/hcu/publish', b, raw);
    assert.strictEqual((await P(undefined, '{x')).out.status, 400);
    assert.strictEqual((await P({ connector: 'hue', on: true, extra: 1 })).out.status, 400);
    assert.strictEqual((await P({ connector: 'hue', on: 'yes' })).out.status, 400);
    assert.strictEqual((await P({ connector: 'hm', on: true })).out.status, 400);
    assert.strictEqual((await P({ connector: 'hue', device: 'nope', on: true })).out.status, 404);
    assert.strictEqual((await P({ connector: 'hue', device: 'a b', on: true })).out.status, 400);
    assert.strictEqual((await P({ connector: 'hue', device: 'a'.repeat(101), on: true })).out.status, 400);
    assert.strictEqual((await P({ connector: 'shelly', device: 's2', on: true, em: 'x' })).out.status, 400);
    assert.strictEqual((await P({ connector: 'shelly', device: 's1', on: true, em: 'phases' })).out.status, 400);
    const ok = await P({ connector: 'shelly', device: 's2', on: true, em: 'phases' });
    assert.strictEqual(ok.out.status, 200);
    assert.strictEqual(getSetting(t.db, 'hcu.publish').em.s2, 'phases');
    assert.strictEqual(ok.out.o.devices.find((d) => d.key === 's2').em, 'phases');
    // activeChanged exactly on the flip
    assert.strictEqual(t.activeChanged, 0);
    await P({ connector: 'shelly', on: true });
    assert.strictEqual(t.activeChanged, 1);
    await P({ connector: 'hue', on: true });
    assert.strictEqual(t.activeChanged, 1, 'a second switch does not flip');
    await P({ connector: 'hue', on: false });
    await P({ connector: 'shelly', on: false });
    assert.strictEqual(t.activeChanged, 2);
    assert.ok(on === 0);
    // (V) without a publisher the route does not exist
    const bare = createHmRoutes({ db: t.db, registry: t.registry });
    let status = null;
    const handled = await bare({ method: 'GET' }, {}, { url: '/api/v1/hcu/publish', params: new URLSearchParams('connector=shelly'), rawBody: '', json: (o, s) => { status = s; } });
    assert.ok(!handled && status === null);
  }
  // 16 (V) user port
  {
    for (const f of ['lib/web/user.js', 'lib/web/userApi.js']) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.ok(!src.includes('hcu/publish') && !src.includes('hcuPublish'), `${f} knows nothing of publishing`);
    }
    const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
    assert.ok(!/createUserServer\([^\n]*hcuPublisher/.test(idx), 'the user server gets no publisher');
    const http = require('node:http');
    const { createUserServer } = require('../lib/web/user');
    const user = createUserServer({});
    await new Promise((r) => user.listen(0, '127.0.0.1', r));
    for (const method of ['GET', 'PUT']) {
      const status = await new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port: user.address().port, method, path: '/api/v1/hcu/publish?connector=shelly', headers: { 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
        r.on('error', reject); r.end(method === 'PUT' ? '{"connector":"shelly","on":true}' : undefined);
      });
      assert.notStrictEqual(status, 200, `${method} on the user port`);
    }
    user.close();
  }
  // 17 (V) static
  {
    const src = strip(fs.readFileSync(path.join(ROOT, 'lib/core/hcuPublish.js'), 'utf8'));
    for (const p of ['.send(', 'sendHm', 'systemRequest', 'connector.send']) assert.ok(!src.includes(p), `hcuPublish.js has no ${p}`);
    assert.ok(fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8').includes('ignorePluginDevices() || hcuPublisher.active()'));
  }
  // 18 (V) restore keeps the choice, the main switches come back off
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-hcupub-'));
    try {
      const NAMES = { config: 'advanced-controller.db', timeseries: 'timeseries.db' };
      const cdb = openDb(path.join(dir, NAMES.config));
      const store = new TimeSeriesStore(path.join(dir, NAMES.timeseries)).open();
      const rec = { state: 'ok', file: store.filePath, store, flush() {}, status: () => ({ state: 'ok', bytes: 0, walBytes: 0, series: 1, lastError: null }) };
      const b = new Backups({ db: cdb, dataDir: dir, configFile: path.join(dir, NAMES.config), recorder: rec, auth: { isOn: () => true }, calendar: { timeZone: () => 'Europe/Berlin' } });
      const cfg = { on: { shelly: true, hue: true }, devices: { shelly: ['s1'], hue: ['L1'] }, em: { s2: 'phases' } };
      setSetting(cdb, 'hcu.publish', cfg);
      const full = await b.create({ kind: 'manual', includeHistory: false, includeSecrets: true });
      const red = await b.create({ kind: 'manual', includeHistory: false });
      for (const bk of [full, red]) {
        await b.stageRestore(bk.name, { restoreHistory: false });
        applyStagedRestore({ dataDir: dir, names: NAMES });
        const after = openDb(path.join(dir, NAMES.config));
        assert.deepStrictEqual(getSetting(after, 'hcu.publish'), { on: {}, devices: cfg.devices, em: cfg.em });
        after.close();
      }
      store.close(); try { cdb.close(); } catch { /* closed */ }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  // 19 (M1) a change lost while offline, then reverted after DISCOVER, still reaches the HCU
  {
    const t = make(); t.sync();
    t.select({ on: { shelly: true }, devices: { shelly: ['s1'] } });
    const upd = (v) => t.registry.sync('shelly', [{ ...t.seed.shelly[0], value: v }], {});
    const swId = t.pubId('shelly', 's1', 0, 'switch');
    const evs = () => t.sent.filter((m) => m.type === 'STATUS_EVENT' && m.body.deviceId === swId);
    t.c._handleMessage({ type: 'DISCOVER_REQUEST', id: 'm1a' });
    upd(false); await sleep(60);
    upd(true); await sleep(60);
    assert.deepStrictEqual(evs().pop().body.features, [{ type: 'switchState', on: true }]);
    t.c.connected = false;
    upd(false); await sleep(60); // lost: not connected
    t.c.connected = true;
    t.c._handleMessage({ type: 'DISCOVER_REQUEST', id: 'm1b' }); // the HCU now shows "off"
    assert.strictEqual(t.sent.find((m) => m.id === 'm1b').body.devices.find((d) => d.deviceId === swId).features[0].on, false);
    const n = evs().length;
    upd(true); await sleep(60);
    assert.strictEqual(evs().length, n + 1, 'the revert is sent');
    assert.strictEqual(evs().pop().body.features[0].on, true);
  }
  // 20 (M2) STATUS_REQUEST between the choice and the debounce does not swallow the DISCOVER_RESPONSE
  {
    const t = make(); t.sync();
    t.pub.save({ connector: 'presence', on: true });
    t.pub.save({ connector: 'presence', device: 'group:g1', on: true });
    t.c._handleMessage({ type: 'STATUS_REQUEST', id: 'm2' });
    assert.strictEqual(t.sent.find((m) => m.id === 'm2').body.devices.length, 1);
    await sleep(80);
    assert.strictEqual(t.sent.filter((m) => m.type === 'DISCOVER_RESPONSE').length, 1, 'new device announced anyway');
  }
  // 21 PUT rejections not covered above: em without device, 501st device
  {
    const t = make(); t.sync();
    t.pub.save({ connector: 'shelly', on: true });
    assert.throws(() => t.pub.save({ connector: 'shelly', on: true, em: 'phases' }), (e) => e.status === 400);
    for (let i = 0; i < 501; i++) t.shellyList.push({ id: `x${i}`, name: `X${i}`, kind: 'switch', host: '192.168.1.50' });
    t.select({ on: { shelly: true }, devices: { shelly: Array.from({ length: 500 }, (_, i) => `x${i}`) } });
    assert.throws(() => t.pub.save({ connector: 'shelly', device: 'x500', on: true }), (e) => e.status === 400 && /too many devices/.test(e.message));
    assert.strictEqual(t.pub.config().devices.shelly.length, 500);
    assert.ok(!t.pub.config().devices.shelly.includes('x500'));
  }
  // 22 __proto__ / constructor as device keys: the prototype stays clean, no device appears
  {
    const t = make(); t.sync();
    t.pub.save({ connector: 'shelly', on: true });
    for (const k of ['__proto__', 'constructor']) {
      assert.throws(() => t.pub.save({ connector: 'shelly', device: k, on: true }), (e) => e.status === 404);
      assert.throws(() => t.pub.save({ connector: 'shelly', device: k, on: true, em: 'phases' }), (e) => e.status === 404 || e.status === 400);
      t.pub.save({ connector: 'shelly', device: k, on: false });
    }
    t.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('hcu.publish', ?)").run('{"on":{"shelly":true},"devices":{"shelly":["__proto__","constructor"],"__proto__":{"polluted":1}},"em":{"__proto__":"phases","constructor":"phases"},"__proto__":{"polluted":2}}');
    t.pub._cfg = null;
    assert.deepStrictEqual(t.pub.devices(), []);
    const cfg = t.pub.config();
    assert.strictEqual(Object.getPrototypeOf(cfg.em), Object.prototype);
    assert.strictEqual(({}).polluted, undefined);
    assert.strictEqual(({}).phases, undefined);
    assert.strictEqual(({}).constructor, Object);
    assert.deepStrictEqual(Object.keys(Object.prototype), []);
    assert.deepStrictEqual(Object.getOwnPropertyNames(Object.prototype).sort(), Object.getOwnPropertyNames(Object.getPrototypeOf({})).sort());
    assert.deepStrictEqual(t.pub.view('shelly').devices.filter((d) => d.selected).map((d) => d.key), []);
  }
  // 23 CONTROL garbage at the connector: always success:false, the spy is never reached, nothing throws
  {
    const t = make(); t.sync(); t.select(ALL); t.pub.devices();
    const swId = t.pubId('shelly', 's1', 0, 'switch');
    const bodies = [
      { deviceId: swId, features: null }, { deviceId: swId, features: [1, 2, 'x', null] }, { deviceId: swId },
      { deviceId: swId, features: [{ type: 'switchState', on: true }, { type: 'switchState', on: false }] },
      { deviceId: swId, features: [{ type: 'switchState', on: 'true' }] }, { deviceId: swId, features: [{ type: 'switchState', on: 1 }] },
      { deviceId: { a: 1 }, features: [{ type: 'switchState', on: true }] }, { deviceId: ['x'], features: [{ type: 'switchState', on: true }] },
      { deviceId: 'a'.repeat(10240), features: [{ type: 'switchState', on: true }] }, { deviceId: 5, features: [] }, null, 'x', 7,
    ];
    let k = 0;
    for (const body of bodies) {
      const id = `g${k++}`;
      assert.doesNotThrow(() => t.c._handleMessage({ type: 'CONTROL_REQUEST', id, body }));
      await sleep(15);
      const r = t.sent.find((m) => m.id === id);
      assert.ok(r && r.type === 'CONTROL_RESPONSE' && r.body.success === false, JSON.stringify(body).slice(0, 60));
      assert.ok(['UNKNOWN_DEVICE', 'CONTROL_FAILED'].includes(r.body.error.code));
    }
    assert.strictEqual(t.calls.length, 0, 'the spy was not called');
  }
  // 24 3EM sum <-> phases: the old device is gone (UNKNOWN_DEVICE), the new list is announced
  {
    const t = make(); t.sync();
    t.pub.save({ connector: 'shelly', on: true }); t.pub.save({ connector: 'shelly', device: 's2', on: true });
    await sleep(80);
    const grid = t.pubId('shelly', 's2', 0, 'grid');
    assert.ok(t.pub.devices(true).some((d) => d.deviceId === grid));
    t.sent.length = 0;
    t.pub.save({ connector: 'shelly', device: 's2', on: true, em: 'phases' });
    assert.strictEqual((await t.pub.control({ deviceId: grid, features: [{ type: 'switchState', on: true }] })).error.code, 'UNKNOWN_DEVICE');
    await sleep(80);
    const d1 = t.sent.filter((m) => m.type === 'DISCOVER_RESPONSE');
    assert.strictEqual(d1.length, 1);
    assert.ok(!d1[0].body.devices.some((d) => d.deviceId === grid) && d1[0].body.devices.length === 3);
    t.c._handleMessage({ type: 'CONTROL_REQUEST', id: 'cg', body: { deviceId: grid, features: [{ type: 'switchState', on: true }] } });
    await sleep(20);
    assert.strictEqual(t.sent.find((m) => m.id === 'cg').body.error.code, 'UNKNOWN_DEVICE');
    t.sent.length = 0;
    t.pub.save({ connector: 'shelly', device: 's2', on: true, em: 'sum' });
    await sleep(80);
    const d2 = t.sent.filter((m) => m.type === 'DISCOVER_RESPONSE');
    assert.strictEqual(d2.length, 1);
    assert.ok(d2[0].body.devices.some((d) => d.deviceId === grid));
  }
  // 25 two temperature entities on one (Hue) device: the device lands in skipped, the rest is reported
  {
    const t = make(); t.sync();
    t.registry.sync('hue', [...t.seed.hue, { ...t.seed.hue[4], channelIndex: 1, name: 'Temp2' }], { full: true });
    t.select({ on: { hue: true }, devices: { hue: ['T1', 'L2'] } });
    let list;
    assert.doesNotThrow(() => { list = t.pub.devices(true); });
    assert.deepStrictEqual(list.map((d) => d.deviceType), ['SWITCH']);
    assert.strictEqual(t.pub.skipped.length, 1);
    assert.ok(t.pub.skipped[0].errors.some((e) => /duplicate feature actualTemperature/.test(e)));
    assert.strictEqual(t.pub.view('hue').skipped.length, 1);
  }
  console.log('hcu-publish: ok');
})().catch((e) => { console.error(e); process.exit(1); });
