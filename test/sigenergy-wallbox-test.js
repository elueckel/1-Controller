'use strict';
// Sigenergy wallbox start/stop (owner exception 2026-12-09, CLAUDE.md rule 4): the one Modbus write, its guards, the intervals,
// and every place that must refuse it. Loopback fake Modbus server on port 0, injected clock, in-memory DB. No real device.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter, ArbiterError } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { createRouter } = require('../lib/connectors/contract');
const { ModbusClient, WALLBOX_START_STOP } = require('../lib/connectors/sigenergy/modbusClient');
const { SigenergyConnector, isWallboxCharge } = require('../lib/connectors/sigenergy/SigenergyConnector');
const { validateRule } = require('../lib/rules/schema');
const { RuleStore } = require('../lib/rules/store');
const { runAction } = require('../lib/rules/actions');
const { checkRule, checkPanel } = require('../lib/ai/policy');
const { tileOps } = require('../lib/ai/intents');
const { validatePanel } = require('../lib/panels/store');
const { expandLamps } = require('../lib/lighting/model');
const { fakeModbus } = require('./fixtures/fake-devices');

(async () => {
  const fake = fakeModbus();
  await fake.listen();

  // ---- ModbusClient.writeSingleRegister: the exact frames, refusals before any frame, no retry ----
  {
    const c = new ModbusClient({ host: '127.0.0.1', port: fake.port, gapMs: 0, timeoutMs: 300 });
    await c.connect();
    assert.strictEqual(WALLBOX_START_STOP, 42000);
    await c.writeSingleRegister(2, 42000, 0, 'start');
    assert.strictEqual(fake.frames[fake.frames.length - 1].slice(4), '0000' + '0006' + '02' + '06' + 'a410' + '0000', 'Start frame');
    await c.writeSingleRegister(2, 42000, 1, 'stop');
    assert.strictEqual(fake.frames[fake.frames.length - 1].slice(4), '000000060206a4100001', 'Stop frame');
    assert.deepStrictEqual(fake.writeLog, [{ unit: 2, fc: 6, addr: 42000, value: 0 }, { unit: 2, fc: 6, addr: 42000, value: 1 }]);
    const before = fake.requests;
    for (const u of [0, 247, 248, 1.5, '2', -1, NaN]) await assert.rejects(c.writeSingleRegister(u, 42000, 0), /write refused/, `unit ${u}`);
    for (const a of [42001, 40029, 40031, 0, '42000']) await assert.rejects(c.writeSingleRegister(2, a, 0), /write refused/, `addr ${a}`);
    for (const v of [2, -1, true, '0', 0.5, undefined]) await assert.rejects(c.writeSingleRegister(2, 42000, v), /write refused/, `value ${String(v)}`);
    assert.strictEqual(fake.requests, before, 'nothing reached the wire');
    assert.strictEqual(typeof c.writeRegister, 'undefined');
    assert.strictEqual(typeof c.writeRegisters, 'undefined');
    // a wrong answer, an exception and silence each throw after exactly one frame (no retry)
    for (const [mode, re] of [['mismatch', /unexpected answer/], ['exception', /exception 2/], ['silent', /timed out/]]) {
      const n = fake.writeLog.length;
      fake.writeReply = mode;
      await assert.rejects(c.writeSingleRegister(2, 42000, 1), re, mode);
      assert.strictEqual(fake.writeLog.length, n + 1, `${mode}: one frame, no retry`);
      if (mode === 'silent') { assert.strictEqual(c.connected, false, 'timeout drops the socket'); await c.connect(); }
    }
    fake.writeReply = 'echo';
    c.disconnect();
    await assert.rejects(c.writeSingleRegister(2, 42000, 1), /No Modbus connection/);
  }

  // ---- connector + Arbiter ----
  fake.writeLog.length = 0; fake.writes = 0;
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  let clock = 1000000;
  const now = () => clock;
  const sig = new SigenergyConnector({ db, now, publish: (i, o) => registry.sync('sigenergy', i, o), makeClient: (o) => new ModbusClient({ ...o, gapMs: 0, timeoutMs: 300 }) });
  const router = createRouter([sig]);
  const arb = new Arbiter({ db, bus, registry, send: router, now, defaults: { detectManual: false } });
  const base = { host: '127.0.0.1', port: fake.port, inverterSlaveId: 1, wallboxSlaveId: 2, pollIntervalSec: 15, room: '', wallboxControl: false };
  const ent = () => registry.list().find((e) => e.connector === 'sigenergy' && e.deviceId === 'wallbox' && e.field === 'charging');
  const st = () => registry.getState(ent().id);
  const cmd = (value, extra = {}) => arb.command({ entityId: ent().id, value, source: 'manual', actor: 'test', ...extra });

  assert.strictEqual(sig.settings().wallboxControl, false, 'default off');
  await sig.saveSettings(base);
  assert.strictEqual(sig.status().health.status, 'ok');
  assert.ok(isWallboxCharge(ent()));
  assert.strictEqual(ent().capability, 'switch');
  assert.strictEqual(st().value, true, '11 kW > 50 W');
  assert.strictEqual(st().attrs.systemState, 3, '32000 kept raw');
  fake.set(2, 3, 32003, [0, 49, 0, 0, 0, 3200, 0, 0, 0]);
  await sig.pollNow();
  assert.strictEqual(st().value, false, '49 W is not charging');
  fake.set(2, 3, 32003, [0, 51, 0, 0, 0, 3200, 0, 0, 0]);
  await sig.pollNow();
  assert.strictEqual(st().value, true, '51 W is charging');
  delete fake.regs['2:3:32000'];
  await sig.pollNow();
  assert.strictEqual(st().attrs.systemState, null, 'a missing 32000 does not fail the poll');
  assert.strictEqual(sig.status().health.status, 'ok');
  fake.set(2, 3, 32000, [3]);
  fake.set(2, 3, 32003, [0, 11000, 0, 0, 0, 3200, 0, 0, 0]);
  sig.client.disconnect(); // reconnect
  await sig.pollNow();
  await sig.saveSettings(base);
  assert.strictEqual(fake.writes, 0, 'no write on settings save, poll or reconnect');

  // control off: refused before any frame
  let r = await cmd(false);
  assert.strictEqual(r.status, 'failed');
  assert.match(r.reason, /control is off/);
  assert.strictEqual(fake.writes, 0);

  // control on: Stop = exactly one frame, a re-poll, path 'stop'
  await sig.saveSettings({ ...base, wallboxControl: true });
  const reqs = fake.requests;
  clock += 20000;
  r = await cmd(false);
  assert.strictEqual(r.status, 'acked');
  assert.deepStrictEqual(fake.writeLog, [{ unit: 2, fc: 6, addr: 42000, value: 1 }]);
  assert.ok(fake.requests > reqs + 1, 'a poll followed the write');
  assert.strictEqual(arb.history({ entityId: ent().id, limit: 1 })[0].path, 'stop');
  assert.strictEqual(st().value, true, 'state only from reads, no optimistic echo');
  // 10 s between any two writes
  r = await cmd(true);
  assert.strictEqual(r.status, 'failed');
  assert.match(r.reason, /wait/);
  assert.strictEqual(fake.writeLog.length, 1);
  clock += 10001;
  r = await cmd(true);
  assert.strictEqual(r.status, 'acked');
  assert.strictEqual(arb.history({ entityId: ent().id, limit: 1 })[0].path, 'start');
  assert.deepStrictEqual(fake.writeLog[1], { unit: 2, fc: 6, addr: 42000, value: 0 });
  // 5 min between Starts (a Stop is held back only by the 10 s rule)
  clock += 120000;
  r = await cmd(true);
  assert.strictEqual(r.status, 'failed');
  assert.match(r.reason, /every 5 min/);
  r = await cmd(false);
  assert.strictEqual(r.status, 'acked', 'Stop is not held back by the 5 min rule');
  assert.strictEqual(fake.writeLog.length, 3);
  clock += 120000;
  r = await cmd(true);
  assert.match(r.reason || '', /every 5 min/, 'still inside 5 min of the Start');
  clock += 100000;
  r = await cmd(true);
  assert.strictEqual(r.status, 'acked', '5 min after the Start');
  assert.strictEqual(fake.writeLog.length, 4);
  // an exception: failed, the registry is unchanged, and the attempt still counts for the intervals
  clock += 400000;
  fake.writeReply = 'exception';
  const valBefore = st().value;
  r = await cmd(false);
  assert.strictEqual(r.status, 'failed');
  assert.match(r.reason, /exception/);
  assert.strictEqual(st().value, valBefore);
  assert.strictEqual(fake.writeLog.length, 5);
  fake.writeReply = 'echo';
  r = await cmd(false);
  assert.match(r.reason, /wait/, 'a failed write counts');
  assert.strictEqual(fake.writeLog.length, 5);

  // deny cases: router, forged entities, non-boolean, bad slave ids, no connection
  assert.throws(() => router({ connector: 'sigenergy', capability: 'soc' }, { value: 1 }, {}), /does not accept soc/);
  const real = ent();
  clock += 400000;
  for (const [why, e] of Object.entries({
    dimmer: { ...real, capability: 'dimmer' }, 'charge current': { ...real, field: 'chargeCurrent' }, inverter: { ...real, deviceId: 'inverter' }, channel: { ...real, channelIndex: 1 }, 'other connector': { ...real, connector: 'hm' }, none: null,
  })) await assert.rejects(sig.send(e, { value: true }), /not controllable/, why);
  for (const v of [1, 'true', 0, null, undefined]) await assert.rejects(sig.send(real, { value: v }), /true or false/, `value ${String(v)}`);
  await assert.rejects(sig.send(real, undefined), /true or false/);
  assert.ok(sig.send(real, { value: false, extra: 1 }) instanceof Promise);
  await sig.inflight;
  await sig.saveSettings({ ...base, wallboxControl: true, wallboxSlaveId: 1 });
  await assert.rejects(sig.send(real, { value: false }), /no wallbox configured/, 'wallbox id equals inverter id');
  await sig.saveSettings({ ...base, wallboxControl: true, wallboxSlaveId: null });
  await assert.rejects(sig.send(real, { value: false }), /no wallbox configured/);
  assert.strictEqual(fake.writeLog.length, 6, 'only the one allowed extra frame since the exception');
  await sig.saveSettings({ ...base, wallboxControl: true });
  sig.client.disconnect(); sig.client = null;
  const lw = sig.lastWriteAt;
  clock += 400000;
  await assert.rejects(sig.send(real, { value: false }), /No Modbus connection/);
  assert.strictEqual(sig.lastWriteAt, lw, 'no connection: the interval is not consumed');

  // server away: entity unavailable, the Arbiter refuses, no frame
  await sig.pollNow();
  const writesNow = fake.writeLog.length;
  const port = fake.port;
  await fake.close();
  await sig.pollNow();
  assert.strictEqual(st().available, false);
  await assert.rejects(cmd(false), (e) => e instanceof ArbiterError && /not available/.test(e.message));
  assert.strictEqual(fake.writeLog.length, writesNow);
  sig.stop();

  // ---- rules ----
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const wb = ent();
  const vr = (a) => validateRule({ name: 'WB', enabled: false, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [a] }] }, { registry, variables, groups, calendar, notify });
  assert.ok(vr({ type: 'switch', entityId: wb.id, on: true }).ok);
  assert.ok(vr({ type: 'switch', entityId: wb.id, on: false }).ok);
  const tg = vr({ type: 'switch', entityId: wb.id, on: 'toggle' });
  assert.strictEqual(tg.ok, false);
  assert.ok(tg.errors.some((e) => /takes start \(true\) or stop \(false\)/.test(e.message)));
  const spy = [];
  const arbSpy = { command: async (c) => { spy.push(c); return { status: 'acked' }; } };
  const deps = { arbiter: arbSpy, registry, groups: { get: () => null }, variables: null, notify: null, connector: null, store: null };
  const rule = { id: 'r1', name: 'R' };
  for (const pass of [true, 'first value', 'no new crossing']) {
    const out = await runAction({ type: 'switch', entityId: wb.id, on: true }, rule, { restartPass: pass, values: {} }, deps);
    assert.match(out, /skipped/, `Start skipped on ${pass}`);
  }
  assert.strictEqual(spy.length, 0, 'a restart or no-crossing pass never starts the wallbox');
  await runAction({ type: 'switch', entityId: wb.id, on: false }, rule, { restartPass: true, values: {} }, deps);
  assert.strictEqual(spy.length, 1, 'a Stop is allowed on the restart pass');
  assert.strictEqual(spy[0].value, false);
  await runAction({ type: 'switch', entityId: wb.id, on: true }, rule, { values: {} }, deps);
  assert.strictEqual(spy.length, 2, 'a real trigger may start');

  // ---- AI, panels, chat, lighting, manager ----
  const gs = { get: (id) => (id === 'g1' ? { kind: 'switch', members: [wb.id] } : null) };
  const rl = (a) => checkRule({ name: 'x', branches: [{ actions: [a] }] }, 'automation', { registry, groups: gs });
  assert.ok(rl({ type: 'switch', entityId: wb.id, on: true }).some((e) => /wallbox/.test(e.message)));
  assert.ok(rl({ type: 'switch', entityId: 'g1', on: true }).some((e) => /wallbox/.test(e.message)), 'a group containing it');
  registry.sync('shelly', [{ deviceId: 's1', channelIndex: 0, field: 'relay', capability: 'switch', name: 'Plug', room: 'R', value: false }]);
  const plug = registry.idFor('shelly', 's1', 0, 'relay');
  assert.deepStrictEqual(rl({ type: 'switch', entityId: plug, on: true }), [], 'a Shelly switch is fine');
  const tile = (visibleTo) => ({ label: 'W', icon: 'light', visibleTo, link: { type: 'entity', entityId: wb.id, action: 'toggle' } });
  assert.ok(checkPanel({ tiles: [tile('household')] }, { registry, ruleStore: { get: () => null } }).some((e) => /wallbox/.test(e.message)));
  assert.strictEqual(tileOps(tile('household'), registry.get(wb.id), null), null, 'chat cannot press it');
  const pv = (vis, strict) => validatePanel({ name: 'P', tiles: [tile(vis)] }, { registry, ruleStore: { get: () => null }, variables: { get: () => null } }, { strict });
  assert.ok(pv('everyone', true).errors.some((e) => e.code === 'wallboxVisibility'));
  assert.ok(!pv('household', true).errors.some((e) => e.code === 'wallboxVisibility'));
  assert.ok(!pv('admins', true).errors.some((e) => e.code === 'wallboxVisibility'));
  // scene tiles: a rule that switches the wallbox directly, through a group or through a variable
  {
    const ruleStore = new RuleStore({ db, bus });
    variables.save({ id: 'charge', name: 'Charge', type: 'boolean', value: 'false' });
    groups.save({ id: 'wbg', name: 'Box', kind: 'switch', members: [wb.id] });
    const save = (name, actions, triggers = [{ type: 'manual' }]) => ruleStore.save({ name, enabled: true, triggers, branches: [{ conditions: [], actions }] });
    const direct = save('Direct', [{ type: 'switch', entityId: wb.id, on: true }]);
    const viaGroup = save('Group', [{ type: 'switch', entityId: 'wbg', on: true }]);
    const viaVar = save('Var', [{ type: 'variable', varId: 'charge', value: 'true' }]);
    save('On charge', [{ type: 'switch', entityId: wb.id, on: true }], [{ type: 'event', entityId: 'var:charge', op: '=', to: 'true' }]);
    const plain = save('Plain', [{ type: 'switch', entityId: plug, on: true }]);
    const sdeps = { registry, ruleStore, groups, variables };
    const st = (r, visibleTo) => ({ label: 'S', icon: 'scene', visibleTo, link: { type: 'scene', ruleId: r.id } });
    const errs = (r, vis) => validatePanel({ name: 'P', tiles: [st(r, vis)] }, sdeps, { strict: true }).errors.map((e) => e.code);
    for (const r of [direct, viaGroup, viaVar]) {
      assert.ok(errs(r, 'everyone').includes('wallboxVisibility'), r.name);
      assert.ok(!errs(r, 'household').includes('wallboxVisibility'), r.name);
      assert.strictEqual(tileOps(st(r, 'household'), null, r, sdeps), null, `chat: ${r.name}`);
      assert.ok(checkPanel({ tiles: [st(r, 'household')] }, sdeps).some((e) => /wallbox/.test(e.message)), r.name);
    }
    assert.deepStrictEqual(tileOps(st(plain, 'everyone'), null, plain, sdeps), ['run']);
    assert.ok(!errs(plain, 'everyone').includes('wallboxVisibility'));
  }

  assert.throws(() => expandLamps([{ entityId: wb.id }], { registry, groups: null }), /wallbox/);
  assert.deepStrictEqual(expandLamps([{ entityId: wb.id }], { registry, groups: null }, { strict: false }), []);
  assert.match(fs.readFileSync(path.join(__dirname, '../lib/manager/manager.js'), 'utf8'), /NO_SWITCH = new Set\(\['sigenergy'/, 'the energy manager keeps excluding the connector');

  console.log('sigenergy-wallbox: ok');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 100));
