'use strict';
// Module host with the REAL runner (child process, --permission) and malicious fixtures (test/fixtures/modules/*.js).
// Deny cases first. allowLoopback and testing are constructor options of the host: index.js never sets them (asserted at the end).
// Spawns children: after an interrupted run, check `pgrep -fl modules/runner.js` and kill leftovers.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createModuleHost, cleanItem, cleanStatus, modbusReadGuard, wallboxWriteGuard } = require('../lib/modules/host');
const { validatePackage } = require('../lib/modules/package');
const { createRouter } = require('../lib/connectors/contract');
const { fakeModbus, fakeHttp } = require('./fixtures/fake-devices');

const code = (name) => fs.readFileSync(path.join(__dirname, 'fixtures/modules', `${name}.js`), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, ms = 8000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) assert.fail(`timeout waiting for ${what}`); await sleep(25); } };
const field = (key, type, extra = {}) => ({ key, type, label: { de: key, en: key }, ...extra });
const mk = (id, js, { writes = [], reads = ['power'], bundled = false, guard } = {}) => ({
  ...validatePackage({
    format: 'ac-module', apiVersion: 1,
    manifest: {
      id, version: '1.0.0', apiVersion: 1, name: { de: id, en: id }, description: { de: 'Test', en: 'Test' }, reads, writes,
      net: [{ proto: 'tcp', host: 'host', port: 'port', ...(guard ? { guard } : {}) }, { proto: 'http', host: 'host', port: 'httpPort' }],
      settings: { fields: [field('host', 'host'), field('port', 'port'), field('httpPort', 'port')] },
      actions: ['connect', 'http', 'modbus', 'echo', 'raw', 'arm'].map((a) => ({ id: a, label: { de: a, en: a } })),
    },
    code: js,
  }, { bundled }),
  bundled,
});
const FAST = { pingMs: 100, pongTimeoutMs: 2500, backoffBaseMs: 20, backoffMaxMs: 100, maxCrashes: 5 };
const logs = [];
const quiet = (text, level) => { if (level === 'err') logs.push(text); };
const hosts = [];
const mkHost = (o = {}) => { const h = createModuleHost({ log: quiet, timings: FAST, testing: { gapMs: 0, timeoutMs: 800 }, ...o, timings: { ...FAST, ...(o.timings || {}) } }); hosts.push(h); return h; };
const addMod = (h, pkg, { settings = {}, publish = () => {}, onFallback } = {}) => h.add({ pkg, connectorId: pkg.bundled ? pkg.manifest.id : `x-${pkg.manifest.id}`, settings: () => settings, publish, onFallback });
const logText = (inst) => inst.logs.map((l) => l.text).join('\n');

const PERMISSION = process.allowedNodeEnvironmentFlags.has('--permission');
if (!PERMISSION) console.log(`modules-host: SKIP the runner tests: Node ${process.version} has no --permission flag (only the pure checks run; the host refuses to start modules and falls back)`);

(async () => {
  // ---- pure: boundary validators and the modbus guard ----
  {
    const caps = new Set(['power']);
    const ok = { deviceId: 'a.b:1', channelIndex: 0, field: 'f', capability: 'power', name: 'N', value: 1 };
    assert.deepStrictEqual(cleanItem(ok, caps), ok);
    for (const [why, over] of Object.entries({
      lock: { capability: 'lock' }, scene: { capability: 'scene' }, 'not in reads': { capability: 'temperature' }, roomId: { roomId: 'r' }, 'extra key': { x: 1 },
      deviceId: { deviceId: 'a b' }, 'deviceId long': { deviceId: 'a'.repeat(65) }, channel: { channelIndex: 100 }, 'channel float': { channelIndex: 1.5 }, field: { field: '1x' },
      name: { name: 'n'.repeat(81) }, 'empty name': { name: '' }, room: { room: 'r'.repeat(61) }, unit: { unit: 'abcdefghi' }, 'value obj': { value: {} }, 'value NaN': { value: NaN },
      'value long': { value: 'v'.repeat(65) }, attrs: { attrs: [] }, 'attrs big': { attrs: { a: 'x'.repeat(1100) } }, available: { available: 'yes' },
    })) assert.throws(() => cleanItem({ ...ok, ...over }, caps), Error, why);
    assert.throws(() => cleanItem(null, caps));
    assert.strictEqual(cleanItem({ ...ok, value: null, roomId: null, unit: '%', room: 'Bad', available: false, attrs: { k: [1] } }, caps).value, null);

    assert.strictEqual(cleanStatus({ health: 'ok', details: { x: 'y'.repeat(70000) } }), null, 'status over 64 KB is dropped');
    assert.strictEqual(cleanStatus('x'), null);
    assert.strictEqual(cleanStatus({ health: 'bogus' }).health, 'unknown');
    const st = cleanStatus({ health: 'ok', message: 'm', details: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])), table: { columns: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], rows: Array.from({ length: 30 }, () => [1, 2, 3, 4, 5, 6, 7, { no: 1 }]) }, items: { a: { status: 'ok', failures: 2 }, b: 5 } });
    assert.strictEqual(Object.keys(st.details).length, 20);
    assert.strictEqual(st.table.columns.length, 6);
    assert.strictEqual(st.table.rows.length, 20);
    assert.strictEqual(st.table.rows[0].length, 6);
    assert.deepStrictEqual(Object.keys(st.items), ['a']);

    const frame = (fc, len = 6) => { const b = Buffer.alloc(6 + len); b.writeUInt16BE(1, 0); b.writeUInt16BE(len, 4); b[6] = 1; b[7] = fc; return b; };
    for (const fc of [0x01, 0x02, 0x03, 0x04]) assert.strictEqual(modbusReadGuard(frame(fc)).frames.length, 1, `fc ${fc} passes`);
    for (const fc of [0x00, 0x05, 0x06, 0x0f, 0x10, 0x16, 0x17, 0x2b, 0x83]) assert.strictEqual(modbusReadGuard(frame(fc)).bad, true, `fc ${fc} is cut`);
    assert.strictEqual(modbusReadGuard(Buffer.concat([frame(3), frame(6)])).bad, true, 'a write behind a read in one chunk');
    assert.strictEqual(modbusReadGuard(Buffer.concat([frame(3), frame(3)])).frames.length, 2);
    assert.strictEqual(modbusReadGuard(frame(3).subarray(0, 9)).frames.length, 0, 'partial frame waits');
    assert.strictEqual(modbusReadGuard(frame(3).subarray(0, 9)).bad, false);
    const proto = frame(3); proto.writeUInt16BE(7, 2);
    assert.strictEqual(modbusReadGuard(proto).bad, true, 'protocol id must be 0');
    assert.strictEqual(modbusReadGuard(Buffer.alloc(400, 3)).bad, true, 'junk');

    // sigenergy-wallbox: with writeOk only the one single-register frame may pass, every other write code is cut
    const wf = (unit, addr, value, fc = 6) => { const b = Buffer.alloc(12); b.writeUInt16BE(1, 0); b.writeUInt16BE(6, 4); b[6] = unit; b[7] = fc; b.writeUInt16BE(addr, 8); b.writeUInt16BE(value, 10); return b; };
    const S = { wallboxControl: true, wallboxSlaveId: 2, inverterSlaveId: 1 };
    const win = (expect = 1) => ({ expect, used: false });
    assert.strictEqual(wallboxWriteGuard(wf(2, 42000, 1), S, win()), null, 'the exact frame passes');
    const w1 = win(); wallboxWriteGuard(wf(2, 42000, 1), S, w1);
    assert.match(wallboxWriteGuard(wf(2, 42000, 1), S, w1), /without an Arbiter command/, 'a used window');
    assert.match(wallboxWriteGuard(wf(2, 42000, 1), S, null), /without an Arbiter command/);
    assert.match(wallboxWriteGuard(wf(2, 42000, 1), { ...S, wallboxControl: false }, win()), /control is off/);
    assert.match(wallboxWriteGuard(wf(2, 42000, 1), { ...S, wallboxControl: 'true' }, win()), /control is off/);
    for (const u of [1, 3, 247, 0]) assert.match(wallboxWriteGuard(wf(u, 42000, 1), S, win()), /another unit/, `unit ${u}`);
    assert.match(wallboxWriteGuard(wf(1, 42000, 1), { ...S, wallboxSlaveId: 1 }, win()), /another unit/, 'wallbox id equal to the inverter id');
    assert.match(wallboxWriteGuard(wf(2, 42000, 1), { ...S, wallboxSlaveId: null }, win()), /another unit/);
    for (const a of [42001, 40029, 40031, 41999]) assert.match(wallboxWriteGuard(wf(2, a, 1), S, win()), /another register/, `addr ${a}`);
    assert.match(wallboxWriteGuard(wf(2, 42000, 0), S, win(1)), /value differs/);
    assert.match(wallboxWriteGuard(wf(2, 42000, 2), S, win(1)), /value differs/);
    const wok = (f) => wallboxWriteGuard(f, S, win());
    assert.strictEqual(modbusReadGuard(wf(2, 42000, 1), wok).frames.length, 1);
    assert.strictEqual(modbusReadGuard(Buffer.concat([wf(2, 30000, 1, 3), wf(2, 42000, 1)]), wok).frames.length, 2, 'read then the write');
    for (const fc of [0x05, 0x0f, 0x10, 0x16, 0x17]) assert.strictEqual(modbusReadGuard(wf(2, 42000, 1, fc), wok).bad, true, `fc ${fc} is cut even with writeOk`);
    assert.strictEqual(modbusReadGuard(wf(2, 42001, 1), wok).bad, true);
    assert.match(modbusReadGuard(wf(2, 42001, 1), wok).why, /another register/);
    assert.strictEqual(modbusReadGuard(wf(2, 42000, 1).subarray(0, 10), wok).bad, false, 'partial 0x06 waits');
    assert.strictEqual(modbusReadGuard(wf(2, 42000, 1).subarray(0, 10), wok).frames.length, 0);
    assert.strictEqual(modbusReadGuard(wf(2, 42000, 1)).bad, true, 'without writeOk 0x06 is still bad');
  }

  // ---- pure: which addresses a module may reach (no connection is made) ----
  {
    const h = mkHost({ hcuHost: 'hcu.invalid', lookup: async () => ({ address: '192.168.1.5' }) });
    assert.strictEqual(await h.host.addressAllowed('192.168.1.50'), true, 'a LAN device');
    assert.strictEqual(await h.host.addressAllowed('192.168.1.5'), false, 'the HCU itself');
    assert.strictEqual(await h.host.addressAllowed('127.0.0.1'), false, 'loopback');
    assert.strictEqual(await h.host.addressAllowed('::1'), false);
    assert.strictEqual(await h.host.addressAllowed('::ffff:127.0.0.1'), false);
    assert.strictEqual(await h.host.addressAllowed('8.8.8.8'), false, 'the internet');
    assert.strictEqual(await h.host.addressAllowed('0.0.0.0'), false);
    const own = Object.values(os.networkInterfaces()).flat().find((i) => !i.internal && i.family === 'IPv4');
    if (own) assert.strictEqual(await mkHost().host.addressAllowed(own.address), false, 'this machine itself');
    assert.strictEqual(createModuleHost({}).host.allowLoopback, false, 'loopback is refused by default');
    assert.strictEqual(createModuleHost({ allowLoopback: 'yes' }).host.allowLoopback, false, 'only the boolean true counts');
  }

  if (!PERMISSION) {
    // the honest fallback without --permission: no module starts, a bundled one falls back
    const h = mkHost();
    let fell = 0;
    const inst = addMod(h, mk('probe', code('good'), { bundled: true }), { onFallback: () => { fell += 1; } });
    assert.strictEqual(inst.start(), false);
    assert.strictEqual(inst.state, 'disabled');
    assert.strictEqual(fell, 1);
    h.stopAll();
    console.log('modules-host: ok (reduced: no --permission)');
    return;
  }

  // ---- the runner hardening ----
  {
    const h = mkHost();
    const inst = addMod(h, mk('globals', code('evil-globals')));
    inst.start();
    await waitFor(() => inst.logs.length >= 10, 'ten log lines');
    const t = logText(inst);
    for (const want of ['require: ReferenceError', 'getBuiltinModule undefined', 'binding undefined', 'mainModule undefined', 'dlopen undefined', 'fetch undefined', 'websocket undefined', 'eval: EvalError', 'Function: EvalError', 'env 0']) assert.ok(t.includes(want), `${want}\n${t}`);
    assert.ok(!t.includes('require worked'));
    inst.stop();
  }

  // ---- abuse is killed and counted ----
  for (const [name, re, extra] of [['busy', /hang/, { timings: { pongTimeoutMs: 700, maxCrashes: 2 } }], ['flood', /message flood/, {}], ['bigline', /512 KB/, {}]]) {
    const h = mkHost(extra);
    const inst = addMod(h, mk(name, code(name)));
    const t0 = Date.now();
    inst.start();
    await waitFor(() => re.test(logText(inst)), `${name} killed`);
    assert.ok(Date.now() - t0 < 6000, `${name} took ${Date.now() - t0} ms`);
    await waitFor(() => inst.crashes.length >= 1, `${name} counted as a crash`);
    inst.stop();
    assert.strictEqual(inst.child, null, 'stop() leaves no child');
  }
  {
    const h = mkHost({ timings: { maxCrashes: 2 } });
    const inst = addMod(h, mk('heap', code('heapbomb')));
    inst.start();
    await waitFor(() => inst.crashes.length >= 1, 'heap bomb crashed (--max-old-space-size=64)', 15000);
    inst.stop();
  }
  if (process.platform === 'linux') {
    const h = mkHost({ timings: { rssLimitBytes: 60 * 1024 * 1024, maxCrashes: 2 } });
    const inst = addMod(h, mk('bufbomb', code('bufbomb')));
    inst.start();
    await waitFor(() => /memory/.test(logText(inst)), 'buffer bomb stopped by the RSS check');
    inst.stop();
  } else console.log(`modules-host: SKIP buffer bomb: the RSS check reads /proc (Linux only), this is ${process.platform}`);

  // ---- publish boundary: lock/scene and bad items are dropped, 500 is the limit ----
  {
    const pubs = [];
    const h = mkHost();
    const inst = addMod(h, mk('lockish', code('lock')), { publish: (items, o) => pubs.push({ items, o }) });
    inst.start();
    await waitFor(() => pubs.length >= 2, 'the valid messages');
    await sleep(150);
    assert.strictEqual(pubs.length, 2, 'only the single valid item and the exactly-500 message got through');
    assert.deepStrictEqual(pubs[0].items.map((i) => i.deviceId), ['d']);
    assert.strictEqual(pubs[1].items.length, 500);
    const t = logText(inst);
    assert.ok(/capability not allowed/.test(t) && /roomId must be null/.test(t) && /unknown item key extra/.test(t) && /at most 500/.test(t), t);
    inst.stop();
  }

  // ---- network: deny cases ----
  const fake = fakeModbus();
  await fake.listen();
  const web = fakeHttp();
  await web.listen();
  {
    // loopback without allowLoopback
    const h = mkHost();
    const inst = addMod(h, mk('net1', code('net')), { settings: { host: '127.0.0.1', port: fake.port, httpPort: web.port } });
    inst.start();
    await waitFor(() => inst.state === 'running', 'net1 running');
    assert.strictEqual(await inst.action('connect', { host: '127.0.0.1', port: fake.port }), 'err:EDENIED', 'loopback refused');
    assert.strictEqual((await inst.action('http', { host: '127.0.0.1', port: web.port, path: '/x' })), 'err:EDENIED', 'http to loopback refused');
    assert.strictEqual(web.seen.length, 0);
    assert.strictEqual(await inst.action('connect', { host: '10.9.9.9', port: 502 }), 'err:EDENIED', 'not in the settings');
    assert.strictEqual(await inst.action('connect', { host: 'localhost', port: fake.port }), 'err:EDENIED');
    inst.stop();
  }
  {
    // the name resolves to a public address: refused before any connection
    const h = mkHost({ lookup: async () => ({ address: '8.8.8.8' }) });
    const inst = addMod(h, mk('net2', code('net')), { settings: { host: 'device.example', port: 502, httpPort: 80 } });
    inst.start();
    await waitFor(() => inst.state === 'running', 'net2 running');
    assert.strictEqual(await inst.action('connect', { host: 'device.example', port: 502 }), 'err:EDENIED');
    assert.strictEqual(await inst.action('http', { host: 'device.example', port: 80, path: '/' }), 'err:EDENIED');
    inst.stop();
  }
  {
    // allowLoopback (test option): reserved ports and the allowlist still hold; an allowed fake works; HTTP rules
    const h = mkHost({ allowLoopback: true, reservedPorts: () => [web.port] });
    const settings = { host: '127.0.0.1', port: 8820, httpPort: web.port };
    const inst = addMod(h, mk('net3', code('net')), { settings });
    inst.start();
    await waitFor(() => inst.state === 'running', 'net3 running');
    for (const p of [8820, 8821, 9001, 9821]) { settings.port = p; assert.strictEqual(await inst.action('connect', { host: '127.0.0.1', port: p }), 'err:EDENIED', `port ${p}`); }
    assert.strictEqual(await inst.action('http', { host: '127.0.0.1', port: web.port, path: '/x' }), 'err:EDENIED', 'configured reserved port');
    settings.port = fake.port;
    assert.strictEqual(await inst.action('connect', { host: '127.0.0.1', port: fake.port }), 'ok', 'allowlisted loopback works with the test option');
    assert.strictEqual(await inst.action('connect', { host: '127.0.0.1', port: fake.port + 1 }), 'err:EDENIED', 'other port of the same host');
    inst.stop();

    const h2 = mkHost({ allowLoopback: true });
    const inst2 = addMod(h2, mk('net4', code('net')), { settings: { host: '127.0.0.1', port: fake.port, httpPort: web.port } });
    inst2.start();
    await waitFor(() => inst2.state === 'running', 'net4 running');
    const ok = await inst2.action('http', { host: '127.0.0.1', port: web.port, path: '/hello?x=1', headers: { authorization: 'Basic ZmFrZQ==', accept: 'application/json' } });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(JSON.parse(ok.body).url, '/hello?x=1');
    assert.strictEqual(web.seen[0].host, `127.0.0.1:${web.port}`, 'Host header is the name and port');
    assert.strictEqual(web.seen[0].auth, 'Basic ZmFrZQ==');
    const seen = web.seen.length;
    for (const [why, a] of Object.entries({
      'header not allowed': { path: '/x', headers: { 'x-evil': '1' } }, 'method DELETE': { path: '/x', method: 'DELETE' }, 'path with space': { path: '/a b' }, 'path without slash': { path: 'x' },
      'header injection': { path: '/x', headers: { accept: 'a\r\nX: y' } }, 'long path': { path: `/${'a'.repeat(600)}` },
    })) assert.strictEqual(await inst2.action('http', { host: '127.0.0.1', port: web.port, ...a }), 'err:EHTTP', why);
    assert.strictEqual(web.seen.length, seen, 'refused requests never reached the device');
    inst2.stop();
  }

  // ---- modbus-read guard: a write frame is cut, 3 violations disable the module and a bundled one falls back ----
  {
    const h = mkHost({ allowLoopback: true });
    let fell = 0;
    const inst = addMod(h, mk('modbus', code('net'), { bundled: true, guard: 'modbus-read' }), { settings: { host: '127.0.0.1', port: fake.port, httpPort: web.port }, onFallback: () => { fell += 1; } });
    inst.start();
    await waitFor(() => inst.state === 'running', 'modbus running');
    const r = await inst.action('modbus', { host: '127.0.0.1', port: fake.port });
    assert.deepStrictEqual(r, { got: 1, closed: true }, 'the read was answered, the write closed the socket');
    assert.strictEqual(fake.writes, 0, 'no write frame reached the device');
    assert.strictEqual(fake.requests, 1);
    assert.strictEqual(inst.violations, 1);
    assert.match(logText(inst), /modbus guard/);
    await inst.action('modbus', { host: '127.0.0.1', port: fake.port }).catch(() => {});
    await inst.action('modbus', { host: '127.0.0.1', port: fake.port }).catch(() => {});
    assert.strictEqual(fake.writes, 0);
    await waitFor(() => inst.state === 'disabled', 'disabled after 3 violations');
    assert.strictEqual(fell, 1, 'bundled: falls back to the in-process code');
    assert.strictEqual(inst.child, null);
    assert.strictEqual(inst.start(), false, 'a disabled module does not start again');
  }
  // ---- sigenergy-wallbox guard: only the one start/stop frame, only inside an Arbiter command (owner exception 2026-12-09) ----
  {
    const hx = (unit, addr, value, fc = 6) => `0001 0000 0006 ${unit.toString(16).padStart(2, '0')} ${fc.toString(16).padStart(2, '0')} ${addr.toString(16).padStart(4, '0')} ${value.toString(16).padStart(4, '0')}`.replace(/ /g, '');
    const ENT = { deviceId: 'wallbox', channelIndex: 0, field: 'charging', capability: 'switch' };
    const S = { host: '127.0.0.1', port: fake.port, httpPort: web.port, wallboxControl: true, wallboxSlaveId: 2, inverterSlaveId: 1 };
    const fresh = async (settings = S) => {
      const h = mkHost({ allowLoopback: true });
      const inst = addMod(h, mk('wbmod', code('wbmodbus'), { bundled: true, guard: 'sigenergy-wallbox', writes: ['switch'], reads: ['power', 'switch'] }), { settings: settings });
      inst.start();
      await waitFor(() => inst.state === 'running', 'wbmod running');
      fake.writeLog.length = 0; fake.writes = 0;
      return inst;
    };
    // a write outside a command: cut, violation, nothing on the wire
    let inst = await fresh();
    let r = await inst.action('raw', { frames: [hx(2, 42000, 1)] });
    assert.strictEqual(r.closed, true);
    assert.strictEqual(fake.writes, 0);
    assert.strictEqual(inst.violations, 1);
    assert.match(logText(inst), /modbus guard: write without an Arbiter command/);
    inst.stop();
    // inside a command: each wrong frame is refused (unit 247, the inverter, register 42001, wrong value, EMS register, other function codes), nothing reaches the device
    for (const [why, frame] of [['plant unit', hx(247, 42000, 1)], ['inverter unit', hx(1, 42000, 1)], ['charge current register', hx(2, 42001, 1)], ['wrong value', hx(2, 42000, 0)], ['EMS register', hx(2, 40029, 1)], ['0x10', hx(2, 42000, 1, 0x10)], ['0x05', hx(2, 42000, 1, 5)]]) {
      inst = await fresh();
      await inst.action('arm', { frames: [frame] });
      await inst.command(ENT, { value: false });
      assert.strictEqual(fake.writes, 0, why);
      assert.strictEqual(inst.violations, 1, why);
      inst.stop();
    }
    // a second frame in the same command is refused, the first one is forwarded
    inst = await fresh();
    await inst.action('arm', { frames: [hx(2, 42000, 1), hx(2, 42000, 1)] });
    await inst.command(ENT, { value: false });
    assert.deepStrictEqual(fake.writeLog, [{ unit: 2, fc: 6, addr: 42000, value: 1 }], 'exactly one frame forwarded');
    assert.strictEqual(inst.violations, 1, 'the second frame is a violation');
    inst.stop();
    // the correct frame: forwarded, no violation; Start (true) expects value 0
    inst = await fresh();
    await inst.action('arm', { frames: [hx(2, 42000, 0)] });
    assert.deepStrictEqual(await inst.command(ENT, { value: true }), { path: 'fixture' });
    assert.deepStrictEqual(fake.writeLog, [{ unit: 2, fc: 6, addr: 42000, value: 0 }]);
    assert.strictEqual(inst.violations, 0);
    // command refusals before the child is asked: control off, wrong entity, non-boolean
    assert.throws(() => inst.command({ ...ENT, field: 'chargingPower' }, { value: true }), /not controllable/);
    assert.throws(() => inst.command({ ...ENT, capability: 'soc' }, { value: true }), /not allowed/);
    assert.throws(() => inst.command(ENT, { value: 1 }), /true or false/);
    inst.stop();
    inst = await fresh({ ...S, wallboxControl: false });
    assert.throws(() => inst.command(ENT, { value: true }), /control is off/);
    assert.strictEqual(fake.writes, 0);
    inst.stop();
  }
  await fake.close();
  await web.close();

  // ---- lifecycle: crash loop, backoff, fallback, markUnavailable, no crash on a deliberate stop ----
  for (const name of ['crash', 'throws']) {
    const marked = [];
    const h = mkHost({ registry: { markUnavailable: (c) => marked.push(c) } });
    let fell = 0;
    const inst = addMod(h, mk(name, code(name), { bundled: true }), { onFallback: () => { fell += 1; } });
    inst.start();
    await waitFor(() => inst.state === 'disabled', `${name} disabled`);
    assert.ok(inst.crashes.length >= 5);
    assert.strictEqual(fell, 1);
    assert.ok(marked.length >= 4 && marked.every((c) => c === 'crash' || c === 'throws'), 'entities are marked unavailable on a crash, never a full sync');
    if (name === 'throws') assert.match(logText(inst), /load failed: boom/);
    assert.match(inst.reason, /crashes/);
  }
  {
    const h = mkHost();
    let fell = 0;
    const inst = addMod(h, mk('upl', code('crash')), { onFallback: () => { fell += 1; } }); // uploaded: no fallback
    inst.start();
    await waitFor(() => inst.state === 'disabled', 'uploaded crash loop disabled');
    assert.strictEqual(fell, 0);
  }
  {
    // backoff grows: 1 crash -> base, 2 -> 2x (injected small numbers)
    const h = mkHost({ timings: { backoffBaseMs: 200, backoffMaxMs: 400, maxCrashes: 9 } });
    const inst = addMod(h, mk('slow', code('crash')));
    const t0 = Date.now();
    inst.start();
    await waitFor(() => inst.crashes.length >= 3, 'three crashes');
    assert.ok(Date.now() - t0 >= 550, `backoff 200 + 400 ms between three crashes (${Date.now() - t0} ms)`);
    inst.stop();
    const n = inst.crashes.length;
    await sleep(700);
    assert.strictEqual(inst.crashes.length, n, 'stop() ends the restart loop');
  }
  {
    // stop and start again is not a crash
    const h = mkHost();
    const inst = addMod(h, mk('again', code('good'), { writes: ['switch'] }));
    inst.start();
    await waitFor(() => inst.state === 'running', 'running');
    inst.stop();
    inst.start();
    await waitFor(() => inst.state === 'running', 'running again');
    assert.strictEqual(inst.crashes.length, 0);
    inst.stop();
  }
  {
    // the runner exits by itself when its pipe closes (parent crash, self restart): no orphans
    const h = mkHost();
    const child = spawn(process.execPath, h.host.args(), { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: {}, cwd: '/' });
    child.stdio[3].on('error', () => {});
    await sleep(300);
    const exited = new Promise((r) => child.on('exit', (c, s) => r({ c, s })));
    child.stdio[3].destroy();
    const r = await Promise.race([exited, sleep(4000).then(() => 'still running')]);
    if (r === 'still running') child.kill('SIGKILL');
    assert.notStrictEqual(r, 'still running', 'runner exits on EOF of fd 3');
    assert.strictEqual(r.c, 0);
  }
  {
    // --permission missing: no start, bundled falls back
    const h = mkHost();
    h.host.permissionSupported = () => false;
    let fell = 0;
    const inst = addMod(h, mk('nope', code('good'), { bundled: true }), { onFallback: () => { fell += 1; } });
    assert.strictEqual(inst.start(), false);
    assert.strictEqual(fell, 1);
    assert.strictEqual(inst.state, 'disabled');
  }

  // ---- the good module: publish, status, settings, command through the proxy connector, action ----
  {
    const pubs = [];
    const settings = { host: 'one' };
    const h = mkHost();
    const inst = addMod(h, mk('good', code('good'), { writes: ['switch'] }), { settings, publish: (items, o) => pubs.push({ items, o }) });
    inst.start();
    await waitFor(() => pubs.length >= 1 && inst.state === 'running' && inst.status, 'good module running');
    assert.deepStrictEqual(pubs[0].items[0], { deviceId: 'dev1', channelIndex: 0, field: 'level', capability: 'power', name: 'Probe', unit: 'W', value: 42, attrs: { a: 1 } });
    assert.strictEqual(pubs[0].o.full, true);
    assert.strictEqual(inst.status.health, 'ok');
    assert.strictEqual(inst.status.details.seen, 'one');
    assert.deepStrictEqual(inst.status.table, { columns: ['a', 'b'], rows: [['x', 1]] });
    assert.deepStrictEqual(inst.health(), { status: 'ok', message: 'fine', failures: 0 });
    settings.host = 'two';
    await inst.pushSettings();
    assert.match(logText(inst), /settings two/);
    assert.strictEqual(inst.status.details.host, 'two', 'pushSettings waits until the module handled the new settings');
    await waitFor(() => inst.rssMb !== null || process.platform !== 'linux', 'rss on linux');

    const pc = h.proxyConnector('good');
    assert.deepStrictEqual(pc.writes, ['switch']);
    const route = createRouter([pc]);
    const ent = (capability) => ({ connector: 'x-good', capability, deviceId: 'dev1', channelIndex: 0, field: 'level' });
    assert.deepStrictEqual(await route(ent('switch'), { value: true }, {}), { path: 'cmd:switch:true' });
    for (const cap of ['lock', 'scene', 'dimmer', 'shutter']) assert.throws(() => route(ent(cap), { value: 1 }, {}), /does not accept/, `router refuses ${cap}`);
    assert.throws(() => inst.command(ent('lock'), { value: 1 }), /not allowed/, 'and so does the module itself');
    assert.deepStrictEqual(await inst.action('echo', { a: 1 }), { echo: { a: 1 } });
    await assert.rejects(inst.action('nope', {}), /unknown action/);
    await assert.rejects(inst.action('__proto__', {}), /unknown action/);
    const v = h.list()[0];
    assert.strictEqual(v.state, 'running');
    assert.ok(!('code' in v) && !JSON.stringify(v).includes('module.exports'), 'the view never carries module code');
    assert.deepStrictEqual(v.permissions.writes, ['switch']);
    inst.stop();
    await assert.rejects(inst.action('echo', {}), /not running/);
  }
  {
    // a read-only module still answers "accepts no commands"
    const h = mkHost();
    addMod(h, mk('ro', code('good')));
    const pc = h.proxyConnector('ro');
    assert.strictEqual(pc.send, undefined);
    assert.throws(() => createRouter([pc])({ connector: 'x-ro', capability: 'switch' }, {}, {}), /accepts no commands/);
    assert.strictEqual(h.proxyConnector('missing'), null);
  }

  // ---- self-check: booleans only, never file contents ----
  {
    const h = mkHost();
    const r = await h.selfcheck({ paths: ['/TOKEN', os.tmpdir()] });
    assert.strictEqual(r.passed, true, JSON.stringify(r));
    for (const [k, v] of Object.entries(r.checks)) assert.ok(typeof v === 'boolean' || v === null, `${k} is a boolean`);
    assert.strictEqual(r.checks.tokenAndDataReadDenied, true);
    assert.strictEqual(r.checks.childProcessDenied, true);
    assert.strictEqual(r.checks.workerDenied, true);
    assert.strictEqual(r.checks.fsWriteDenied, true);
    assert.strictEqual(r.checks.killObserved, true);
    const j = JSON.stringify(r);
    assert.ok(!j.includes('/TOKEN') && !j.includes(os.tmpdir()), 'no path in the result');
    assert.strictEqual(r.node, process.version);
    const h2 = mkHost();
    h2.host.permissionSupported = () => false;
    const r2 = await h2.selfcheck();
    assert.strictEqual(r2.passed, false);
    assert.strictEqual(r2.permissionFlag, false);
  }

  // ---- wiring: the test-only options never come from settings, env or index.js ----
  {
    const root = path.join(__dirname, '..');
    assert.ok(!fs.readFileSync(path.join(root, 'index.js'), 'utf8').includes('allowLoopback'), 'index.js never mentions allowLoopback');
    assert.ok(!/\btesting\s*:/.test(fs.readFileSync(path.join(root, 'index.js'), 'utf8')), 'index.js never passes the testing option');
    for (const f of ['lib/modules/host.js', 'lib/modules/package.js']) {
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      assert.ok(!/process\.env|getSetting/.test(src), `${f} reads neither env nor settings (allowLoopback is a constructor option only)`);
    }
    assert.ok(!/allowLoopback/.test(fs.readFileSync(path.join(root, 'lib/web/modulesRoutes.js'), 'utf8')));
    // no .send( in lib/modules (device-write-guard-test covers it too) and the runner uses only builtins
    for (const f of ['host.js', 'runner.js', 'package.js', 'builtin/sigenergy/module.js']) assert.ok(!/\.send\(/.test(fs.readFileSync(path.join(root, 'lib/modules', f), 'utf8')), `${f}: .send(`);
    const runner = fs.readFileSync(path.join(root, 'lib/modules/runner.js'), 'utf8');
    for (const m of runner.matchAll(/require\('([^']+)'\)/g)) assert.ok(m[1].startsWith('node:'), `runner requires only builtins: ${m[1]}`);
  }

  for (const h of hosts) h.stopAll();
  assert.deepStrictEqual(logs.filter((l) => /TOKEN|password/i.test(l)), []);
  console.log('modules-host: ok');
})().catch((e) => { console.error(e); for (const h of hosts) h.stopAll(); process.exit(1); }).finally(() => { for (const h of hosts) h.stopAll(); setTimeout(() => process.exit(process.exitCode || 0), 100); });
