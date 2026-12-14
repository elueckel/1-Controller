'use strict';
// The bundled Sigenergy module in the real runner against a fake Modbus TCP server: same values as the in-process code
// (test/sigenergy-test.js), zero write frames, no commands, hot switch keeps entity ids, SigenergyConnector serves the same routes in remote mode.
// Spawns children: after an interrupted run, check `pgrep -fl modules/runner.js` and kill leftovers.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter, ArbiterError } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { ModbusClient } = require('../lib/connectors/sigenergy/modbusClient');
const { SigenergyConnector, itemsFor } = require('../lib/connectors/sigenergy/SigenergyConnector');
const { createSigenergyRoutes } = require('../lib/connectors/sigenergy/routes');
const { createModuleHost } = require('../lib/modules/host');
const { fakeModbus } = require('./fixtures/fake-devices');

if (!process.allowedNodeEnvironmentFlags.has('--permission')) {
  console.log(`modules-sigenergy: SKIP: Node ${process.version} has no --permission flag, so the module cannot run (the host falls back to the in-process code; see modules-host-test)`);
  process.exit(0);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, ms = 10000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) assert.fail(`timeout waiting for ${what}`); await sleep(25); } };
async function call(route, method, url) {
  let out; let html;
  const res = { writeHead() {}, end(t) { html = t; } };
  await route({ method }, res, { url, rawBody: '', json: (o, status = 200) => { out = { status, o }; } });
  return { out, html };
}

(async () => {
  const fake = fakeModbus();
  await fake.listen();
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const publish = (i, o) => registry.sync('sigenergy', i, o);
  const sig = new SigenergyConnector({ db, publish, makeClient: (o) => new ModbusClient({ ...o, gapMs: 0, timeoutMs: 300 }) });
  const modules = createModuleHost({ registry, allowLoopback: true, testing: { gapMs: 0, timeoutMs: 400 }, timings: { pingMs: 200, pongTimeoutMs: 5000 } });
  const base = { host: '127.0.0.1', port: fake.port, inverterSlaveId: 1, wallboxSlaveId: null, pollIntervalSec: 15, room: '' };
  const ent = (d, f) => registry.list().find((e) => e.connector === 'sigenergy' && e.deviceId === d && e.field === f);
  const st = (d, f) => registry.getState(ent(d, f).id);

  // in-process first: the ids to compare against after the hot switch
  await sig.saveSettings(base);
  assert.strictEqual(sig.status().health.status, 'ok');
  const idsBefore = Object.fromEntries(registry.list().map((e) => [`${e.deviceId}.${e.field}`, e.id]));
  assert.strictEqual(Object.keys(idsBefore).length, 7);
  const inprocItems = itemsFor({ plant: { gridPowerKw: -1.5, pvPowerKw: 4.2, operatingMode: 2, remoteEmsEnable: 0, alarms: [0, 0, 0, 0, 0] }, inverter: { batteryPowerKw: 2, batterySoc: 87.5 }, wallbox: null }, base);

  // hot switch (what PUT /api/v1/modules/builtin does): stop, set the delegate, start
  sig.stop();
  sig.remote = modules.remote('sigenergy', { settings: () => sig.settings(), publish });
  sig.start();
  await waitFor(() => sig.status().health.status === 'ok', 'module poll ok');
  assert.deepStrictEqual(Object.fromEntries(registry.list().map((e) => [`${e.deviceId}.${e.field}`, e.id])), idsBefore, 'entity ids are the same after the switch');
  assert.strictEqual(registry.list().length, 7, 'no new entities, none missing');
  assert.ok(registry.list().every((e) => e.present));

  // same values as sigenergy-test
  assert.strictEqual(st('plant', 'gridPower').value, -1500);
  assert.strictEqual(st('plant', 'pvPower').value, 4200);
  assert.strictEqual(st('inverter', 'batteryPower').value, 2000);
  assert.strictEqual(st('inverter', 'batterySoc').value, 87.5);
  assert.strictEqual(st('plant', 'homePower').value, 700);
  assert.strictEqual(st('plant', 'emsMode').value, 'max_self_consumption');
  assert.strictEqual(st('plant', 'alarm').value, false);
  assert.strictEqual(ent('inverter', 'batterySoc').capability, 'soc');
  assert.strictEqual(ent('inverter', 'batterySoc').unit, '%');
  assert.strictEqual(ent('plant', 'gridPower').room, 'No room');
  assert.ok(!ent('wallbox', 'chargingPower'));
  // the module's mapping equals the in-process itemsFor (parity of the port)
  for (const it of inprocItems) {
    const e = ent(it.deviceId, it.field);
    assert.strictEqual(e.name, it.name); assert.strictEqual(e.capability, it.capability); assert.strictEqual(e.unit, it.unit);
    assert.strictEqual(registry.getState(e.id).value, it.value, `${it.deviceId}.${it.field}`);
  }

  // save in module mode returns a fresh status (the host waits for the module's first poll)
  let r = await sig.saveSettings({ ...base, wallboxSlaveId: 2 });
  assert.strictEqual(r.status.health.status, 'ok');
  assert.strictEqual(st('wallbox', 'chargingPower').value, 11000);
  assert.strictEqual(st('wallbox', 'chargeCurrent').value, 16);
  assert.strictEqual(st('wallbox', 'chargeCurrent').attrs.maxA, 16);
  r = await sig.saveSettings(base);
  assert.strictEqual(ent('wallbox', 'chargingPower').present, false, 'wallbox removed again');
  r = await sig.saveSettings({ ...base, wallboxSlaveId: 9 });
  assert.strictEqual(r.status.health.status, 'ok');
  assert.match(r.status.health.message, /wallbox/);
  assert.strictEqual(st('wallbox', 'chargingPower').available, false);
  assert.strictEqual(st('inverter', 'batterySoc').available, true);
  await sig.saveSettings(base);

  // routes serve the same shapes in remote mode
  const route = createSigenergyRoutes({ sigenergy: sig });
  const view = (await call(route, 'GET', '/api/v1/sigenergy')).out.o;
  assert.deepStrictEqual(Object.keys(view).sort(), ['calls', 'settings', 'status']);
  assert.ok(view.calls.length > 0 && view.calls.every((c) => /^[0-9a-f]+$/.test(c.request) && /^[0-9a-f]+$/.test(c.response) && c.describe));
  assert.strictEqual(view.status.configured, true);
  assert.strictEqual(view.status.connected, true);
  assert.ok(Number.isFinite(view.status.lastPollAt));
  assert.ok((await call(route, 'GET', '/sigenergy')).html.includes('<!doctype html>'), 'the bespoke page renders in remote mode');

  // server away: unreachable, entities unavailable but NOT missing; back again: ok
  const port = fake.port;
  await fake.close();
  await sig.remote.reconfigure();
  assert.strictEqual(sig.status().health.status, 'unreachable');
  assert.strictEqual(st('plant', 'gridPower').available, false);
  assert.ok(ent('plant', 'gridPower').present, 'unreachable is not "missing"');
  assert.ok(sig.status().health.failures >= 1);
  await fake.listen(port);
  await sig.remote.reconfigure();
  assert.strictEqual(sig.status().health.status, 'ok');
  assert.strictEqual(st('plant', 'gridPower').available, true);

  // a crashed and restarted module has no cache: its first failed poll must not wipe the entities
  {
    const before = registry.list().filter((e) => e.present).length;
    const inst = sig.remote.instance;
    fake.mode = 'close';
    inst.child.kill('SIGKILL'); // an outside crash
    await waitFor(() => inst.crashes.length >= 1, 'crash counted');
    assert.strictEqual(registry.list().filter((e) => e.present).length, before, 'markUnavailable, never an empty full sync');
    await waitFor(() => inst.state !== 'backoff' && inst.child, 'restarted');
    await sleep(400);
    assert.strictEqual(registry.list().filter((e) => e.present).length, before, 'still all present after the restarted module failed its first poll');
    fake.mode = 'ok';
    await sig.remote.reconfigure();
    await waitFor(() => sig.status().health.status === 'ok', 'recovered');
    assert.strictEqual(st('plant', 'gridPower').available, true);
  }

  // read only until the wallbox command below: zero write frames, only read function codes on the wire
  assert.ok(fake.requests > 10, 'the module did poll');
  assert.strictEqual(fake.writes, 0);
  assert.ok(fake.frames.every((f) => ['03', '04'].includes(f.slice(14, 16))), 'only 0x03/0x04 requests');
  const pc = modules.proxyConnector('sigenergy');
  assert.deepStrictEqual(pc.writes, ['switch']);
  assert.throws(() => createRouter([pc])({ connector: 'sigenergy', capability: 'soc' }, {}, {}), /does not accept soc/);
  const arbiter = new Arbiter({ db, bus: new EventEmitter(), registry, send: createRouter([pc]) });
  await assert.rejects(arbiter.command({ entityId: ent('inverter', 'batterySoc').id, value: 50, source: 'rule' }), (e) => e instanceof ArbiterError && e.httpStatus === 400 && /not controllable/.test(e.message));
  assert.strictEqual(fake.writes, 0);
  const v = modules.list()[0];
  assert.deepStrictEqual(v.permissions.writes, ['switch']);
  assert.deepStrictEqual(v.permissions.hosts, [{ proto: 'tcp', host: '127.0.0.1', port: fake.port, guard: 'sigenergy-wallbox' }]);
  assert.strictEqual(v.violations, 0, 'the module never tried a write');

  // wallbox Stop in module mode (owner exception 2026-12-09): control on, slave 2 -> exactly one 0x06 frame, no violation
  {
    await sig.saveSettings({ ...base, wallboxSlaveId: 2, wallboxControl: true });
    const wbArb = new Arbiter({ db, bus: new EventEmitter(), registry, send: createRouter([sig]), defaults: { detectManual: false } });
    assert.strictEqual(st('wallbox', 'charging').value, true, '11 kW reads as charging');
    const rr = await wbArb.command({ entityId: ent('wallbox', 'charging').id, value: false, source: 'manual', actor: 'test' });
    assert.strictEqual(rr.status, 'acked');
    assert.deepStrictEqual(fake.writeLog, [{ unit: 2, fc: 6, addr: 42000, value: 1 }]);
    assert.strictEqual(modules.list()[0].violations, 0);
    await sig.saveSettings(base); // wallbox off again (the switch-back check below compares the original entities)
  }

  // switch back: the in-process code takes over with the same entity ids
  sig.stop();
  sig.remote = null;
  sig.start();
  await waitFor(() => sig.status().lastPollAt && sig.status().health.status === 'ok', 'in-process poll');
  assert.deepStrictEqual(Object.fromEntries(registry.list().filter((e) => e.present).map((e) => [`${e.deviceId}.${e.field}`, e.id])), idsBefore);
  sig.stop();
  modules.stopAll();
  await fake.close();
  console.log('modules-sigenergy: ok');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 100));
