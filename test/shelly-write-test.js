'use strict';
// Shelly WRITES (in-process connector), always through Arbiter.command, against loopback fakes (test/fixtures/fake-devices.js):
// Gen1 relay, Gen1 roller, Gen2 switch, Gen2 cover. Deny cases first-class: mode mismatch, uncalibrated, bad value, tilt, other capabilities.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter, ArbiterError } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
const { fakeShellyDevice } = require('./fixtures/fake-devices');

const PW = 'pw-fake-write-1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reads = (f, re) => f.seen.filter((s) => re.test(s.url)).length;

(async () => {
  const g1 = fakeShellyDevice(PW);
  const g2 = fakeShellyDevice(PW);
  g2.gen2 = true;
  await Promise.all([g1.listen(), g2.listen()]);
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const shelly = new ShellyConnector({ db, publish: (i, o) => registry.sync('shelly', i, o), pollMs: 3600000, backoffMs: 1000, followMs: 10, followMaxMs: 50, log: () => {} });
  shelly.verifyMs = 1;
  const route = createRouter([shelly]);
  const arbiter = new Arbiter({ db, bus, registry, send: route });
  const ents = (dev, field) => registry.list().filter((e) => e.connector === 'shelly' && e.deviceId === dev && (!field || e.field === field));
  const st = (e) => registry.getState(e.id);
  const cmd = (e, extra) => arbiter.command({ entityId: e.id, source: 'rule', ...extra });
  const h1 = `127.0.0.1:${g1.port}`;
  const h2 = `127.0.0.1:${g2.port}`;
  assert.deepStrictEqual(shelly.writes, ['switch', 'shutter'], 'the connector carries the manifest writes for the router check');

  // ---- Gen1 relay (2.5 in relay mode) ----
  shelly.save({ id: 'rl', name: 'Relay', host: h1, kind: 'switchgen1', channels: 2, password: PW });
  await shelly.pollDevice('rl');
  const out1 = ents('rl', 'output').find((e) => e.channelIndex === 1);
  let r = await cmd(out1, { value: true });
  assert.strictEqual(r.status, 'echoed');
  assert.deepStrictEqual(g1.writes, ['/relay/1?turn=on']);
  assert.strictEqual(st(out1).value, true);
  assert.strictEqual(arbiter.history({ entityId: out1.id })[0].path, '/relay');
  r = await cmd(out1, { value: false });
  assert.strictEqual(r.status, 'echoed');
  assert.deepStrictEqual(g1.writes, ['/relay/1?turn=on', '/relay/1?turn=off']);
  assert.strictEqual(arbiter.getLease(out1.id), null);
  // every write is preceded by a /settings mode check
  assert.strictEqual(reads(g1, /^\/settings$/), 2);

  // mode switched on the device after the last poll: the relay command is refused, the fake saw NO write
  g1.writes.length = 0;
  g1.mode = 'roller';
  r = await cmd(out1, { value: true });
  assert.strictEqual(r.status, 'failed');
  assert.match(JSON.stringify(arbiter.history({ entityId: out1.id })[0]), /device is in roller mode/);
  assert.deepStrictEqual(g1.writes, []);
  await shelly.pollDevice('rl'); // now a mismatch: entities unavailable, the Arbiter refuses before send
  await assert.rejects(cmd(out1, { value: true }), /entity not available/);
  assert.deepStrictEqual(g1.writes, []);
  // a switch command for a channel beyond `channels` and a shutter command for a switch device never reach the device
  g1.mode = 'relay';
  await shelly.pollDevice('rl');
  await assert.rejects(shelly.send({ capability: 'switch', deviceId: 'rl', channelIndex: 2 }, { value: true }), /not controllable/);
  await assert.rejects(shelly.send({ capability: 'shutter', deviceId: 'rl', channelIndex: 0 }, { value: 0.5 }), /not controllable/);
  assert.deepStrictEqual(g1.writes, []);
  // confirm, resend once, then fail (switches only). Gen1: one ignored write is repeated, the mode is read before each
  g1.writes.length = 0;
  let settings0 = reads(g1, /^\/settings$/);
  g1.ignoreWrites = 1;
  r = await cmd(out1, { value: !st(out1).value });
  assert.strictEqual(r.status, 'echoed');
  assert.strictEqual(g1.writes.length, 2);
  assert.strictEqual(g1.writes[0], g1.writes[1]);
  assert.strictEqual(reads(g1, /^\/settings$/) - settings0, 2);
  // auto-off relay (impulse): no second pulse, not failed, no extra read
  g1.writes.length = 0;
  settings0 = reads(g1, /^\/settings$/);
  g1.autoOff = true;
  g1.ignoreWrites = 1;
  r = await cmd(out1, { value: !st(out1).value });
  assert.notStrictEqual(r.status, 'failed');
  assert.strictEqual(g1.writes.length, 1);
  assert.strictEqual(reads(g1, /^\/settings$/) - settings0, 1);
  g1.autoOff = false;
  // the read-back fails: unknown, so exactly one write and not failed
  g1.writes.length = 0;
  g1.bad = '500';
  r = await cmd(out1, { value: !st(out1).value });
  assert.notStrictEqual(r.status, 'failed');
  assert.strictEqual(g1.writes.length, 1);
  g1.bad = '';
  shelly.delete('rl');

  // ---- Gen1 roller (2.5 in roller mode) ----
  g1.mode = 'roller';
  g1.roller.current_pos = 100; // open
  shelly.save({ id: 'ro', name: 'Blind', host: h1, kind: 'rollergen1', password: PW });
  await shelly.pollDevice('ro');
  const sh = ents('ro', 'shutterLevel')[0];
  assert.strictEqual(st(sh).value, 0);
  g1.writes.length = 0;
  r = await cmd(sh, { value: 0.5 });
  assert.deepStrictEqual(g1.writes, ['/roller/0?go=to_pos&roller_pos=50']);
  assert.strictEqual(r.status, 'echoed');
  assert.strictEqual(st(sh).value, 0.5);
  assert.strictEqual(arbiter.history({ entityId: sh.id })[0].path, '/roller');
  r = await cmd(sh, { value: 1 });
  assert.strictEqual(g1.writes[1], '/roller/0?go=close');
  assert.strictEqual(r.status, 'echoed');
  r = await cmd(sh, { value: 0 });
  assert.strictEqual(g1.writes[2], '/roller/0?go=open');
  assert.strictEqual(r.status, 'echoed');
  r = await cmd(sh, { value: 0.25 });
  assert.strictEqual(g1.writes[3], '/roller/0?go=to_pos&roller_pos=75');
  assert.strictEqual(st(sh).value, 0.25);
  assert.strictEqual(arbiter.getLease(sh.id), null, 'our own move is no manual lease');
  assert.strictEqual(g1.writes.length, 4);

  // stop: exactly the Gen1 stop URL, after the mode check; never resent
  r = await cmd(sh, { stop: true });
  assert.strictEqual(r.status, 'acked');
  assert.strictEqual(g1.writes[4], '/roller/0?go=stop');
  assert.strictEqual(arbiter.history({ entityId: sh.id })[0].path, '/roller');
  g1.mode = 'relay';
  r = await cmd(sh, { stop: true });
  assert.strictEqual(r.status, 'failed', 'relay-mode device');
  assert.strictEqual(g1.writes.length, 5, 'no write on a relay-mode device');
  g1.mode = 'roller';
  await assert.rejects(cmd(sh, { stop: true, value: 0.5 }), /stop takes no value or tilt/);
  await assert.rejects(cmd(ents('ro', 'power')[0], { stop: true }), /not controllable/);
  await assert.rejects(shelly.send({ capability: 'switch', deviceId: 'ro', channelIndex: 0 }, { stop: true }), /not controllable/);
  await assert.rejects(shelly.send({ ...sh, channelIndex: 1 }, { stop: true }), /not controllable/);
  assert.strictEqual(g1.writes.length, 5);

  // bounded follow-up poll: every followMs while moving, stops when the shutter stops
  await sleep(120);
  g1.moveReads = 3;
  let before = reads(g1, /^\/status$/);
  await cmd(sh, { value: 1 });
  await sleep(200);
  assert.strictEqual(reads(g1, /^\/status$/) - before, 4, 'one re-read plus a follow-up poll per moving report, then it stops');
  // always moving: capped by followMaxMs (50 ms / 10 ms = 5 ticks), the timers are unref'd
  g1.moveReads = 1e6;
  before = reads(g1, /^\/status$/);
  await cmd(sh, { value: 0 });
  await sleep(300);
  const used = reads(g1, /^\/status$/) - before;
  assert.ok(used >= 5 && used <= 7, `follow-up poll is bounded (${used})`);
  await sleep(100);
  assert.strictEqual(reads(g1, /^\/status$/) - before, used, 'no polling after the bound');
  g1.moveReads = 0;
  g1.moving = 0;
  assert.ok([...shelly.follow.values()].length === 0);

  // deny: bad value, tilt, other capabilities; nothing reaches the device
  const nw = g1.writes.length;
  await assert.rejects(cmd(sh, { value: 1.5 }), (e) => e instanceof ArbiterError && /from 0 to 1/.test(e.message));
  await assert.rejects(cmd(sh, { tilt: 0.5 }), /entity has no tilt/);
  await assert.rejects(shelly.send(sh, { value: 1.5 }), /value must be a number from 0 to 1/);
  await assert.rejects(shelly.send(sh, { value: 'x' }), /value must be a number/);
  await assert.rejects(shelly.send(sh, { value: 0.5, tilt: 0.5 }), /tilt not supported/);
  await assert.rejects(shelly.send({ ...sh, channelIndex: 1 }, { value: 0.5 }), /not controllable/);
  await assert.rejects(shelly.send({ capability: 'switch', deviceId: 'ro', channelIndex: 0 }, { value: true }), /not controllable/, 'a relay command never goes to a roller device');
  await assert.rejects(shelly.send({ capability: 'power', deviceId: 'x' }, { value: 1 }), /not controllable/);
  await assert.rejects(shelly.send({ capability: 'lock', deviceId: 'ro' }, { value: 'UNLOCKED' }), /not controllable/);
  await assert.rejects(shelly.send({ capability: 'dimmer', deviceId: 'ro' }, { value: 0.5 }), /not controllable/);
  await assert.rejects(Promise.resolve().then(() => route({ connector: 'shelly', capability: 'power' }, { value: 1 })), /does not accept power commands/);
  await assert.rejects(arbiter.command({ entityId: ents('ro', 'power')[0].id, value: 1, source: 'rule' }), /not controllable/);
  assert.strictEqual(g1.writes.length, nw);

  // roller mode left (device back in relay mode) after the last poll: refused, no write
  g1.mode = 'relay';
  r = await cmd(sh, { value: 0.5 });
  assert.strictEqual(r.status, 'failed');
  assert.match(JSON.stringify(arbiter.history({ entityId: sh.id })[0]), /device is not in roller mode/);
  assert.strictEqual(g1.writes.length, nw);
  g1.mode = 'roller';

  // uncalibrated: the entity is unavailable, the Arbiter refuses
  g1.roller.positioning = false;
  await shelly.pollDevice('ro');
  assert.strictEqual(st(sh).available, false);
  await assert.rejects(cmd(sh, { value: 0.5 }), /entity not available/);
  assert.strictEqual(g1.writes.length, nw);
  g1.roller.positioning = true;
  shelly.delete('ro');

  // ---- Gen2 switch + cover (digest) ----
  shelly.save({ id: 'sw', name: 'Plug', host: h2, kind: 'switch', channels: 2, password: PW });
  g2.coverProfile = false;
  await shelly.pollDevice('sw');
  r = await cmd(ents('sw', 'output').find((e) => e.channelIndex === 1), { value: true });
  assert.strictEqual(r.status, 'echoed');
  assert.deepStrictEqual(g2.writes, [{ method: 'Switch.Set', params: { id: 1, on: true } }]);
  // Gen2: ignored once -> resent and echoed; ignored twice -> failed after exactly 2 writes
  const sw1 = ents('sw', 'output').find((e) => e.channelIndex === 1);
  g2.writes.length = 0;
  g2.ignoreWrites = 1;
  r = await cmd(sw1, { value: false });
  assert.strictEqual(r.status, 'echoed');
  assert.deepStrictEqual(g2.writes, [{ method: 'Switch.Set', params: { id: 1, on: false } }, { method: 'Switch.Set', params: { id: 1, on: false } }]);
  assert.strictEqual(st(sw1).value, false);
  g2.writes.length = 0;
  g2.ignoreWrites = 2;
  r = await cmd(sw1, { value: true });
  assert.strictEqual(r.status, 'failed');
  assert.match(arbiter.history({ entityId: sw1.id })[0].reason, /after 2 writes/);
  assert.strictEqual(g2.writes.length, 2);
  g2.writes.length = 0;
  // auto-off relay, and a failed config read: one pulse only, not failed. An echoed command reads no config
  const cfgReads = () => g2.seen.filter((x) => x.rpc === 'Switch.GetConfig').length;
  let cfg0 = cfgReads();
  r = await cmd(sw1, { value: !st(sw1).value });
  assert.strictEqual(r.status, 'echoed');
  assert.strictEqual(cfgReads() - cfg0, 0);
  for (const flag of ['autoOff', 'cfgFail']) {
    g2.writes.length = 0;
    g2[flag] = true;
    g2.ignoreWrites = 1;
    cfg0 = cfgReads();
    r = await cmd(sw1, { value: !st(sw1).value });
    assert.notStrictEqual(r.status, 'failed', flag);
    assert.strictEqual(g2.writes.length, 1, flag);
    assert.ok(cfgReads() > cfg0, flag);
    g2[flag] = false;
  }
  g2.writes.length = 0;
  // two quick commands (bypassing the Arbiter): the older one's read-back must not resend over the newer
  g2.delayMs = 30;
  await Promise.all([shelly.send(sw1, { value: true }), shelly.send(sw1, { value: false })]);
  g2.delayMs = 0;
  assert.deepStrictEqual(g2.writes.map((w) => w.params.on), [true, false]);
  await shelly.pollDevice('sw');
  assert.strictEqual(st(sw1).value, false);
  g2.writes.length = 0;
  shelly.delete('sw');
  shelly.save({ id: 'cv', name: 'Cover', host: h2, kind: 'cover', password: PW });
  await shelly.pollDevice('cv');
  const cs = ents('cv', 'shutterLevel')[0];
  assert.strictEqual(st(cs).value, 0.75);
  r = await cmd(cs, { value: 0.5 });
  assert.deepStrictEqual(g2.writes[0], { method: 'Cover.GoToPosition', params: { id: 0, pos: 50 } });
  assert.strictEqual(r.status, 'echoed');
  r = await cmd(cs, { value: 0 });
  assert.deepStrictEqual(g2.writes[1], { method: 'Cover.Open', params: { id: 0 } });
  r = await cmd(cs, { value: 1 });
  assert.deepStrictEqual(g2.writes[2], { method: 'Cover.Close', params: { id: 0 } });
  assert.strictEqual(arbiter.history({ entityId: cs.id })[0].path, 'Cover.Close');
  assert.strictEqual(st(cs).value, 1);
  await assert.rejects(shelly.send(cs, { value: 0.5, tilt: 0.1 }), /tilt not supported/);
  await assert.rejects(shelly.send({ ...cs, channelIndex: 1 }, { value: 0.5 }), /not controllable/);
  assert.strictEqual(g2.writes.length, 3);
  // a shutter is never resent
  g2.ignoreWrites = 1;
  r = await cmd(cs, { value: 0.5 });
  assert.notStrictEqual(r.status, 'failed');
  assert.strictEqual(g2.writes.length, 4);
  g2.writes.pop();
  g2.cover = [{ state: 'stopped', current_pos: null, pos_control: false }];
  await shelly.pollDevice('cv');
  await assert.rejects(cmd(cs, { value: 0.5 }), /entity not available/);
  assert.strictEqual(g2.writes.length, 3);

  // Gen2 stop
  g2.cover = [{ state: 'stopped', current_pos: 50, pos_control: true }];
  await shelly.pollDevice('cv');
  r = await cmd(cs, { stop: true });
  assert.strictEqual(r.status, 'acked');
  assert.deepStrictEqual(g2.writes[3], { method: 'Cover.Stop', params: { id: 0 } });
  assert.strictEqual(arbiter.history({ entityId: cs.id })[0].path, 'Cover.Stop');

  // only the allowed write calls ever reached any fake: no Calibrate
  const allowed = new Set(['Switch.Set', 'Cover.Open', 'Cover.Close', 'Cover.GoToPosition', 'Cover.Stop']);
  for (const w of g2.seen.filter((s) => s.rpc)) assert.ok(!/Calibrate/.test(w.rpc), w.rpc);
  assert.ok(g2.seen.every((s) => !s.rpc || allowed.has(s.rpc) || /GetStatus|GetDeviceInfo|^Switch\.GetConfig$/.test(s.rpc)));
  assert.ok(g1.writes.every((w) => /^\/(relay\/[01]\?turn=(on|off)|roller\/0\?go=(open|close|stop|to_pos&roller_pos=\d+))$/.test(w)));
  // the password is never in an API-visible output
  assert.ok(!JSON.stringify([shelly.list(), shelly.status(), arbiter.history({ limit: 50 })]).includes(PW));

  shelly.stop();
  await Promise.all([g1.close(), g2.close()]);
  console.log('shelly-write-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
