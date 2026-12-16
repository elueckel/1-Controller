'use strict';
// The bundled Shelly module in the REAL runner against loopback Gen1/Gen2 fakes (digest and Basic auth): same entities as the in-process code,
// writes only through Arbiter.command (and the shelly-rpc guard blocks everything else), password scoping, delete, hot switch, crash fallback.
// Spawns children: after an interrupted run, check `pgrep -fl modules/runner.js` and kill leftovers.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
const { createModuleHost, shellyRpcGuard, ownHookList, cleanStatus } = require('../lib/modules/host');
const { loadBuiltin } = require('../lib/modules/package');
const { fakeShellyDevice } = require('./fixtures/fake-devices');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, ms = 10000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) assert.fail(`timeout waiting for ${what}`); await sleep(25); } };
const PW = 'pw-fake-module-9';
const reads = (f, re) => f.seen.filter((s) => re.test(s.url)).length;

// ---- pure: the guard matrix ----
{
  const rpc = (method, params, extra = {}) => ({ method: 'POST', path: '/rpc', body: JSON.stringify({ id: 1, method, params, ...extra }) });
  const get = (path) => ({ method: 'GET', path });
  for (const r of [get('/shelly'), get('/status'), get('/settings'), rpc('Shelly.GetStatus', {}), rpc('Shelly.GetDeviceInfo'), rpc('Switch.GetStatus', { id: 1 }), rpc('Cover.GetStatus', { id: 0 }), rpc('EM.GetStatus', { id: 0 }), rpc('EMData.GetStatus', { id: 0 }), rpc('Switch.GetStatus', { id: 0 }, { auth: { realm: 'x' } })]) assert.strictEqual(shellyRpcGuard(r, false), null, JSON.stringify(r));
  const writes = [get('/relay/0?turn=on'), get('/relay/3?turn=off'), get('/roller/0?go=open'), get('/roller/0?go=close'), get('/roller/0?go=to_pos&roller_pos=0'), get('/roller/0?go=to_pos&roller_pos=100'),
    rpc('Switch.Set', { id: 0, on: true }), rpc('Cover.Open', { id: 0 }), rpc('Cover.Close', { id: 2 }), rpc('Cover.GoToPosition', { id: 0, pos: 50 }),
    get('/roller/0?go=stop'), rpc('Cover.Stop', { id: 0 })];
  for (const r of writes) { assert.match(shellyRpcGuard(r, false), /Arbiter command/, `no window: ${JSON.stringify(r)}`); assert.strictEqual(shellyRpcGuard(r, true), null, `window: ${JSON.stringify(r)}`); }
  const never = [get('/relay/0?turn=toggle'), get('/relay/4?turn=on'), get('/relay/0?turn=on&timer=5'), get('/roller/0?go=stop&x=1'), get('/roller/0?go=to_pos&roller_pos=101'), get('/roller/0?go=to_pos'), get('/roller/1?go=open'), get('/roller/0/calibrate'),
    get('/settings?mode=relay'), get('/settings/relay/0?name=x'), get('/reboot'), get('/ota?update=true'), get('/status?x=1'), get('/rpc'), get('/'),
    { method: 'PUT', path: '/status' }, { method: 'POST', path: '/status', body: '{}' }, { method: 'POST', path: '/rpc', body: null }, { method: 'POST', path: '/rpc', body: 'not json' },
    rpc('Shelly.Reboot', {}), rpc('Shelly.SetAuth', { user: 'admin' }), rpc('Shelly.Update', {}), rpc('Cover.Stop', { id: 0, x: 1 }), rpc('Cover.Stop', {}), rpc('Cover.Calibrate', { id: 0 }), rpc('Script.PutCode', { id: 1, code: 'x' }), rpc('Switch.SetConfig', { id: 0 }), rpc('Sys.SetConfig', {}),
    rpc('Switch.Set', { id: 0 }), rpc('Switch.Set', { id: 0, on: 'yes' }), rpc('Switch.Set', { id: 0, on: true, toggle_after: 5 }), rpc('Switch.Set', { id: 7, on: true }), rpc('Cover.GoToPosition', { id: 0, pos: 101 }), rpc('Cover.GoToPosition', { id: 0, pos: 1.5 }),
    rpc('Cover.Open', { id: 0, duration: 5 }), rpc('Switch.GetStatus', { id: 0, on: true }), rpc('toString', {}), rpc('__proto__', {}), rpc('Cover.Open', 'x'), { method: 'POST', path: '/rpc', body: JSON.stringify({ method: 'Switch.GetStatus', extra: 1 }) }];
  for (const r of never) assert.notStrictEqual(shellyRpcGuard(r, true), null, `denied even with a window: ${JSON.stringify(r)}`);
}

// ---- pure: stage 2 reads, the webhook window, the Webhook.List filter, token scrubbing ----
{
  const rpc = (method, params) => ({ method: 'POST', path: '/rpc', body: JSON.stringify({ id: 1, method, params }) });
  for (const r of [rpc('Input.GetStatus', { id: 3 }), rpc('Input.GetConfig', { id: 0 }), rpc('Switch.GetConfig', { id: 1 }), rpc('Temperature.GetStatus', { id: 100 }), rpc('Temperature.GetStatus', { id: 199 })]) assert.strictEqual(shellyRpcGuard(r, false), null, r.body);
  for (const r of [rpc('Temperature.GetStatus', { id: 99 }), rpc('Temperature.GetStatus', { id: 200 }), rpc('Temperature.GetStatus', { id: '100' }), rpc('Input.GetStatus', { id: 4 }),
    rpc('Input.SetConfig', { id: 0 }), rpc('Switch.SetConfig', { id: 0 }), rpc('Temperature.SetConfig', { id: 100 }), rpc('Shelly.GetConfig', {})]) assert.notStrictEqual(shellyRpcGuard(r, true), null, r.body);

  const tok = 'a'.repeat(32);
  const url = `http://192.168.1.5:8820/hook/shelly/${tok}`;
  const on = { cid: 0, enable: true, event: 'switch.on', urls: [url], name: 'advctl-0-on' };
  const push = { cid: 0, enable: true, event: 'input.button_push', urls: [`${url}/b/0/push`], name: 'advctl-i0-push' };
  const win = (ids = [7], want = [on, push]) => ({ deviceId: 'd', want, ownIds: new Set(ids) });
  const calls = [rpc('Webhook.List', {}), rpc('Webhook.Create', on), rpc('Webhook.Create', push), rpc('Webhook.Update', { id: 7, ...on }), rpc('Webhook.Delete', { id: 7 })];
  for (const r of calls) {
    assert.strictEqual(shellyRpcGuard(r, true, win()), null, `in the window: ${r.body}`);
    assert.notStrictEqual(shellyRpcGuard(r, true), null, `no window: ${r.body}`);
    assert.notStrictEqual(shellyRpcGuard(r, true, win([7], null)), null, `probe phase: ${r.body}`);
  }
  const bad = [
    rpc('Webhook.Create', { ...on, name: 'advctl-0-off' }), rpc('Webhook.Create', { ...on, name: 'mine' }),
    rpc('Webhook.Create', { ...on, urls: push.urls }), // the button URL on a relay event: a switching would be believed as a keypress
    rpc('Webhook.Create', { ...push, urls: [`${url}/b/1/push`] }), rpc('Webhook.Create', { ...push, event: 'switch.on' }), rpc('Webhook.Create', { ...on, cid: 1 }),
    rpc('Webhook.Create', { ...on, urls: [url.replace(tok, 'b'.repeat(32))] }), rpc('Webhook.Create', { ...on, urls: [url.replace('.5:', '.6:')] }), rpc('Webhook.Create', { ...on, urls: [url.replace('http:', 'https:')] }),
    ...['ssl_ca', 'condition', 'repeat_period', 'active_between'].map((k) => rpc('Webhook.Create', { ...on, [k]: null })),
    rpc('Webhook.Create', { ...on, urls: [url, url] }), rpc('Webhook.Create', { ...on, enable: false }), rpc('Webhook.Create', { id: 7, ...on }),
    rpc('Webhook.Update', { id: 7, ...on, urls: push.urls }), rpc('Webhook.Update', { id: 1, ...on }), rpc('Webhook.Delete', { id: 1 }), rpc('Webhook.Delete', { id: '7' }),
    rpc('Webhook.DeleteAll', {}), rpc('Webhook.ListSupported', {}), rpc('Webhook.List', { x: 1 }), rpc('Webhook.List', []), rpc('webhook.create', on), rpc('webhook.list', {}),
    { method: 'GET', path: '/rpc/Webhook.List' }, { method: 'GET', path: `/rpc/Webhook.Create?cid=0&event=switch.on&urls=["${url}"]` }, { method: 'POST', path: '/rpc/Webhook.Create', body: JSON.stringify(on) },
    { method: 'POST', path: '/rpc', body: JSON.stringify([{ id: 1, method: 'Webhook.List', params: {} }]) },
  ];
  for (const r of bad) assert.notStrictEqual(shellyRpcGuard(r, true, win()), null, `denied in the window: ${r.path} ${r.body}`);
  assert.notStrictEqual(shellyRpcGuard(rpc('Webhook.Delete', { id: 7 }), false, win([])), null, 'delete before any list');
  assert.match(shellyRpcGuard(rpc('Switch.Set', { id: 0, on: true }), false, win()), /Arbiter command/, 'a hook window is not a write window');

  const w = win([]);
  const list = (result, extra = {}) => JSON.stringify({ id: 1, result, ...extra });
  const out = JSON.parse(ownHookList(list({ rev: 3, hooks: [
    { id: 1, cid: 0, enable: true, event: 'switch.on', urls: ['http://other.lan/secret'], name: 'mine' }, null, 'x',
    { id: 2, ...on, ssl_ca: 'ca.pem', condition: 'c' }, { id: 3, ...on, name: 'advctl-old', urls: ['http://other.lan/own-name'] }, { id: 4, ...push, urls: [push.urls[0], 'http://other.lan/second'] },
  ] }), w));
  assert.deepStrictEqual(out.result, { hooks: [{ id: 2, ...on }, { id: 3, ...on, name: 'advctl-old', urls: [] }, { id: 4, ...push, urls: [] }], foreign: 1 });
  assert.deepStrictEqual([...w.ownIds], [2, 3, 4]);
  assert.ok(!JSON.stringify(out).includes('other.lan'));
  for (const body of ['<html>302 http://other.lan/</html>', list({ rev: 1 }), list({ hooks: 'x' }), JSON.stringify({ id: 1, error: { code: -1, message: 'http://other.lan/' } }), 'null']) {
    const e = JSON.parse(ownHookList(body, w));
    assert.ok(e.error && !e.result && !JSON.stringify(e).includes('other.lan'), body);
    assert.strictEqual(w.ownIds.size, 0, 'a broken list leaves nothing to delete');
  }

  const st = cleanStatus({ health: 'ok', message: `echo ${url}/b/0/push`, details: { u: url }, items: { d: { status: 'ok', message: url, failures: 0 } } });
  assert.ok(!JSON.stringify(st).includes(tok));
  assert.strictEqual(st.details.u, 'http://192.168.1.5:8820/hook/shelly/***');
  const inst = createModuleHost({}).add({ pkg: loadBuiltin('shelly'), connectorId: 'shelly', settings: () => ({}), publish() {} });
  assert.strictEqual(inst.scrub(`failed for ${url}`), 'failed for http://192.168.1.5:8820/hook/shelly/***');
  assert.ok(!inst.scrub(`${'x'.repeat(270)} ${url}`).includes(tok.slice(0, 8)), 'no half token at the 300 character cut');
}

if (!process.allowedNodeEnvironmentFlags.has('--permission')) {
  console.log(`modules-shelly: SKIP the runner tests: Node ${process.version} has no --permission flag (the host falls back to the in-process code)`);
  console.log('modules-shelly: ok');
  process.exit(0);
}

(async () => {
  const g1 = fakeShellyDevice(PW); // Gen1 relay (2.5 in relay mode), Basic auth
  const g1b = fakeShellyDevice(PW); // Gen1 roller mode
  g1b.mode = 'roller';
  const g2 = fakeShellyDevice(PW); // Gen2: switch, cover, em3 (digest)
  g2.gen2 = true;
  const g3 = fakeShellyDevice(''); // Gen1 3EM, no password
  g3.model = 'SHEM-3';
  const other = fakeShellyDevice('');
  const fresh = fakeShellyDevice(PW); // not saved anywhere: only the one-shot test allowance reaches it
  const fakes = [g1, g1b, g2, g3, other, fresh];
  await Promise.all(fakes.map((f) => f.listen()));
  const at = (f) => `127.0.0.1:${f.port}`;

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const publish = (i, o) => registry.sync('shelly', i, o);
  const log = [];
  const shelly = new ShellyConnector({ db, publish, pollMs: 3600000, backoffMs: 1000, followMs: 10, followMaxMs: 50, log: (m, l) => log.push([m, l]) });
  const modules = createModuleHost({ registry, allowLoopback: true, testing: { retryMs: 5, followMs: 10, followMaxMs: 50, verifyMs: 1 }, timings: { pingMs: 200, pongTimeoutMs: 5000, maxCrashes: 3, backoffBaseMs: 20, backoffMaxMs: 50 } });
  const route = createRouter([shelly]);
  const arbiter = new Arbiter({ db, bus, registry, send: route });
  const ents = (dev, field) => registry.list().filter((e) => e.connector === 'shelly' && e.deviceId === dev && (!field || e.field === field));
  const st = (e) => registry.getState(e.id);
  const cmd = (e, extra) => arbiter.command({ entityId: e.id, source: 'rule', ...extra });
  const snap = () => Object.fromEntries(registry.list().filter((e) => e.connector === 'shelly').map((e) => { const s = st(e); return [`${e.deviceId}|${e.channelIndex}|${e.field}`, { id: e.id, name: e.name, cap: e.capability, unit: e.unit, room: e.room, present: e.present, value: s.value, available: s.available, attrs: s.attrs }]; }));
  let n = 0;
  const touch = async (id) => { // a settings change makes the module poll that device now
    const r = shelly._raw(id);
    shelly.save({ id, name: r.name, host: r.host, kind: r.kind, channels: r.channels, room: `R${++n}` });
    await shelly.remote.reconfigure();
  };

  // ---- 1. in-process baseline: every kind ----
  g1b.roller.positioning = false; // uncalibrated: the parity covers available:false too
  const devs = [
    { id: 'rl', name: 'Relay', host: at(g1), kind: 'switchgen1', channels: 2, password: PW },
    { id: 'ro', name: 'Blind', host: at(g1b), kind: 'rollergen1', password: PW },
    { id: 'sw', name: 'Plug', host: at(g2), kind: 'switch', channels: 2, password: PW, room: 'Kitchen' },
    { id: 'cv', name: 'Cover', host: at(g2), kind: 'cover', password: PW },
    { id: 'em', name: 'Grid', host: at(g2), kind: 'em3', password: PW },
    { id: 'eg', name: 'Old grid', host: at(g3), kind: 'em3gen1' },
  ];
  // Gen2 inputs and add-on sensors (what a webhook setup found) and an input-only device: the parity covers them too
  g2.inputs = [{ type: 'button' }, { type: 'switch', state: true }];
  g2.temps = { 100: { tC: 20.5 }, 101: { tC: null } };
  devs.push({ id: 'inp', name: 'Wall', host: at(g2), kind: 'input', channels: 2, password: PW });
  for (const d of devs) shelly.save(d);
  const entry = (token) => ({ token, hub: '192.168.0.5:8820', at: 1, error: '', auth: true, inputs: [{ id: 0, type: 'button' }, { id: 1, type: 'switch' }], temps: [100, 101] });
  setSetting(db, 'shelly.hooks', { sw: entry('a'.repeat(32)), inp: entry('c'.repeat(32)) });
  await shelly.pollAll();
  const before = snap();
  assert.ok(Object.keys(before).length >= 18, `in-process entities: ${Object.keys(before).length}`);
  assert.strictEqual(before['ro|0|shutterLevel'].available, false);
  assert.ok(Object.values(before).every((e) => e.present));
  assert.strictEqual(before['em|1|power'].value, 100);
  assert.strictEqual(before['em|3|power'].available, false);
  assert.strictEqual(before['eg|3|energyImport'].available, false);
  assert.strictEqual(before['em|0|power'].value, 450);
  for (const k of ['sw|0|temperature', 'sw|0|keypress', 'sw|1|input', 'inp|0|keypress', 'inp|1|input', 'inp|0|temperature']) assert.ok(before[k], `in-process ${k}`);

  // ---- 2. hot switch to the module: same ids, same values (parity of the port), nothing missing ----
  shelly.stop();
  const delegate = modules.remote('shelly', { settings: () => shelly.moduleSettings(), publish, onFallback: () => { shelly.stop(); shelly.remote = null; shelly.start(); } });
  shelly.remote = delegate;
  shelly.start();
  const inst = delegate.instance;
  await waitFor(() => devs.every((d) => shelly.get(d.id).health.status === 'ok'), 'module polled every device');
  assert.deepStrictEqual(snap(), before, 'module mapping == in-process mapping, ids unchanged');
  assert.strictEqual(shelly.status().failing, 0);
  assert.strictEqual(shelly.list().find((d) => d.id === 'ro').health.message, 'not calibrated, calibrate in the Shelly app');
  assert.strictEqual(inst.state, 'running');
  assert.deepStrictEqual(inst.view().permissions.writes, ['shutter', 'switch']);
  assert.ok(inst.view().permissions.hosts.every((h) => h.proto === 'http' && h.guard === 'shelly-rpc'));
  assert.strictEqual(inst.view().permissions.hosts.length, 7);
  // module-mode save/delete/list use the module's health, and nothing polls in the parent
  assert.strictEqual(shelly.timer, null);
  assert.strictEqual(shelly.cache.size, 0);
  { // module mode: a press is decided in the parent, the module is not involved
    const pressed = [];
    shelly.onButton = (e) => pressed.push(e);
    shelly.hookHit(`${'a'.repeat(32)}/b/0/push`, '127.0.0.1');
    assert.deepStrictEqual(pressed, [{ deviceId: 'sw', channelIndex: 0, eventType: 'KEY_PRESS_SHORT' }]);
    shelly.onButton = () => {};
  }
  assert.ok(g2.auths > 0 && g1.auths > 0, 'digest (Gen2) and Basic (Gen1) were used');

  // a device change shows up through the module
  g1.relays[0].ison = false;
  await touch('rl');
  await waitFor(() => st(ents('rl', 'output')[0]).value === false, 'relay state');

  await sleep(1500); // the message bucket refills: the input and sensor reads of the first polls used most of it

  // ---- 3. writes: only through Arbiter.command, via the module ----
  g1b.roller.positioning = true;
  g1b.roller.current_pos = 100;
  await touch('ro');
  await waitFor(() => st(ents('ro', 'shutterLevel')[0]).available === true, 'calibrated');
  const out1 = ents('rl', 'output').find((e) => e.channelIndex === 1);
  let r = await cmd(out1, { value: true });
  assert.strictEqual(r.status, 'echoed');
  assert.deepStrictEqual(g1.writes, ['/relay/1?turn=on']);
  assert.strictEqual(arbiter.history({ entityId: out1.id })[0].path, '/relay');
  const sh = ents('ro', 'shutterLevel')[0];
  r = await cmd(sh, { value: 0.5 });
  assert.deepStrictEqual(g1b.writes, ['/roller/0?go=to_pos&roller_pos=50']);
  assert.strictEqual(r.status, 'echoed');
  assert.strictEqual(st(sh).value, 0.5);
  r = await cmd(sh, { value: 1 });
  r = await cmd(sh, { value: 0 });
  assert.deepStrictEqual(g1b.writes.slice(1), ['/roller/0?go=close', '/roller/0?go=open']);
  assert.strictEqual(arbiter.getLease(sh.id), null);
  const cs = ents('cv', 'shutterLevel')[0];
  r = await cmd(cs, { value: 0.5 });
  assert.deepStrictEqual(g2.writes[0], { method: 'Cover.GoToPosition', params: { id: 0, pos: 50 } });
  assert.strictEqual(r.status, 'echoed');
  r = await cmd(cs, { value: 0 });
  r = await cmd(cs, { value: 1 });
  assert.deepStrictEqual(g2.writes.slice(1), [{ method: 'Cover.Open', params: { id: 0 } }, { method: 'Cover.Close', params: { id: 0 } }]);
  r = await cmd(ents('sw', 'output').find((e) => e.channelIndex === 1), { value: true });
  assert.strictEqual(r.status, 'echoed');
  assert.deepStrictEqual(g2.writes[3], { method: 'Switch.Set', params: { id: 1, on: true } });
  assert.strictEqual(inst.violations, 0, 'the module never needed a write outside a command');
  assert.strictEqual(inst.writing.size, 0, 'the write window closes with the command');

  // confirm, resend once, then fail: in the module too, inside one write window
  const sw1 = ents('sw', 'output').find((e) => e.channelIndex === 1);
  let nw = g2.writes.length;
  g2.ignoreWrites = 1;
  r = await cmd(sw1, { value: false });
  assert.strictEqual(r.status, 'echoed');
  assert.deepStrictEqual(g2.writes.slice(nw), [{ method: 'Switch.Set', params: { id: 1, on: false } }, { method: 'Switch.Set', params: { id: 1, on: false } }]);
  nw = g2.writes.length;
  g2.ignoreWrites = 2;
  r = await cmd(sw1, { value: true });
  assert.strictEqual(r.status, 'failed');
  assert.match(arbiter.history({ entityId: sw1.id })[0].reason, /after 2 writes/);
  assert.strictEqual(g2.writes.length - nw, 2);
  // auto-off relay, and a failed config read: one pulse only, not failed, the config read passes the guard
  for (const flag of ['autoOff', 'cfgFail']) {
    nw = g2.writes.length;
    g2[flag] = true;
    g2.ignoreWrites = 1;
    const cfg0 = g2.seen.filter((x) => x.rpc === 'Switch.GetConfig').length;
    r = await cmd(sw1, { value: !st(sw1).value });
    assert.notStrictEqual(r.status, 'failed', flag);
    assert.strictEqual(g2.writes.length - nw, 1, flag);
    assert.ok(g2.seen.filter((x) => x.rpc === 'Switch.GetConfig').length > cfg0, flag);
    g2[flag] = false;
  }
  assert.strictEqual(inst.violations, 0);
  assert.strictEqual(inst.writing.size, 0);
  await sleep(1500); // the host's message bucket (50/s, burst 100) refills: this test commands far faster than any real use

  // follow-up poll runs in the module and stops
  g1b.moveReads = 3;
  const sBefore = reads(g1b, /^\/status$/);
  await cmd(sh, { value: 1 });
  await sleep(300);
  assert.strictEqual(reads(g1b, /^\/status$/) - sBefore, 4);
  g1b.moveReads = 0;

  // stop through the module: inside the command window, no guard violation
  const s1 = g1b.writes.length;
  const s2 = g2.writes.length;
  r = await cmd(sh, { stop: true });
  assert.strictEqual(r.status, 'acked', r.reason);
  r = await cmd(cs, { stop: true });
  assert.strictEqual(r.status, 'acked', r.reason);
  assert.deepStrictEqual(g1b.writes.slice(s1), ['/roller/0?go=stop']);
  assert.deepStrictEqual(g2.writes.slice(s2), [{ method: 'Cover.Stop', params: { id: 0 } }]);
  assert.strictEqual(inst.violations, 0);
  assert.strictEqual(inst.writing.size, 0);
  await sleep(1500); // the message bucket refills (see above), else the later blocks run into the flood limit

  // deny cases through the module: mode mismatch (no write reaches the fake), tilt, value, other capabilities
  const w1 = g1.writes.length;
  g1.mode = 'roller';
  r = await cmd(out1, { value: false });
  assert.strictEqual(r.status, 'failed');
  assert.match(JSON.stringify(arbiter.history({ entityId: out1.id })[0]), /device is in roller mode/);
  g1.mode = 'relay';
  const w2 = g1b.writes.length;
  g1b.mode = 'relay';
  r = await cmd(sh, { value: 0.5 });
  assert.strictEqual(r.status, 'failed');
  assert.match(JSON.stringify(arbiter.history({ entityId: sh.id })[0]), /device is not in roller mode/);
  g1b.mode = 'roller';
  assert.strictEqual(g1.writes.length, w1);
  assert.strictEqual(g1b.writes.length, w2);
  await assert.rejects(cmd(sh, { value: 1.5 }), /from 0 to 1/);
  await assert.rejects(cmd(sh, { tilt: 0.2 }), /no tilt/);
  await assert.rejects(cmd(ents('ro', 'power')[0], { value: 1 }), /not controllable/);
  // a capability outside `writes` is refused before it reaches the child: through the router, the proxy connector and the instance
  const pc = modules.proxyConnector('shelly');
  assert.deepStrictEqual(pc.writes, ['switch', 'shutter']);
  let asked = 0;
  const realRequest = inst._request.bind(inst);
  inst._request = (...a) => { asked += 1; return realRequest(...a); };
  for (const capability of ['dimmer', 'lock', 'scene', 'power', 'setpoint', 'colour']) {
    assert.throws(() => pc.send({ connector: 'shelly', capability, deviceId: 'rl', channelIndex: 0 }, { value: 1 }), /not allowed for module shelly/, capability);
    assert.throws(() => createRouter([pc])({ connector: 'shelly', capability }, { value: 1 }), /does not accept/, capability);
  }
  assert.strictEqual(asked, 0, 'the child was never asked');
  // a switch command for a roller device reaches the child (valid capability) but the module refuses it, no write at the fake
  await assert.rejects(pc.send({ connector: 'shelly', capability: 'switch', deviceId: 'ro', channelIndex: 0 }, { value: true }), /not controllable/);
  await assert.rejects(pc.send({ connector: 'shelly', capability: 'shutter', deviceId: 'ghost', channelIndex: 0 }, { value: 0.5 }), /unknown Shelly device/);
  inst._request = realRequest;
  assert.strictEqual(g1b.writes.length, w2);

  // ---- 4. the guard blocks writes without a command in flight (real host, host instance without a child) ----
  {
    const hostB = createModuleHost({ allowLoopback: true });
    const instB = hostB.add({ pkg: loadBuiltin('shelly'), connectorId: 'shelly', settings: () => ({ devices: [{ id: 'd', host: '127.0.0.1', port: other.port, kind: 'switchgen1', channels: 1, enabled: true, password: '' }] }), publish() {} });
    const probe = (req) => new Promise((res) => { instB._res = (rid, ok, extra) => res({ ok, ...extra }); instB._httpReq({ type: 'http', rid: 1, req: { host: '127.0.0.1', port: other.port, ...req } }); });
    const seen0 = other.seen.length;
    const w0 = other.writes.length;
    for (const req of [{ method: 'GET', path: '/relay/0?turn=on' }, { method: 'GET', path: '/roller/0?go=open' }, { method: 'POST', path: '/rpc', body: JSON.stringify({ id: 1, method: 'Switch.Set', params: { id: 0, on: true } }) },
      { method: 'POST', path: '/rpc', body: JSON.stringify({ id: 1, method: 'Cover.Open', params: { id: 0 } }) }, { method: 'GET', path: '/reboot' }, { method: 'POST', path: '/rpc', body: JSON.stringify({ id: 1, method: 'Shelly.Reboot', params: {} }) }]) {
      const a = await probe(req);
      assert.strictEqual(a.ok, false, JSON.stringify(req));
      assert.strictEqual(a.code, 'EDENIED');
      assert.match(a.error, /shelly-rpc guard/);
    }
    assert.strictEqual(other.seen.length, seen0, 'the fake saw none of them');
    assert.ok(instB.violations >= 3, 'violations are counted (3 disable the module)');
    assert.strictEqual(instB.state, 'disabled');
    instB.violations = 0; instB.state = 'stopped';
    // a read passes, a write passes only inside the window and only in the exact shape
    assert.strictEqual((await probe({ method: 'GET', path: '/shelly' })).ok, true);
    assert.strictEqual((await probe({ method: 'POST', path: '/rpc', body: JSON.stringify({ id: 1, method: 'Shelly.GetStatus', params: {} }) })).ok, true);
    instB.writing.set(`127.0.0.1:${other.port}`, 1);
    assert.strictEqual((await probe({ method: 'GET', path: '/relay/0?turn=off' })).ok, true);
    assert.strictEqual(other.writes.length, w0 + 1);
    assert.strictEqual((await probe({ method: 'GET', path: '/roller/0/calibrate' })).ok, false);
    // the window is per host: another device of the allowlist stays closed
    instB.violations = 0;
    assert.strictEqual(instB.writing.has(`127.0.0.1:${g1b.port}`), false);
    // a host that is not in the allowlist is refused before the guard
    const o = await probe({ method: 'GET', path: '/shelly', port: g1.port });
    assert.strictEqual(o.ok, false);
    assert.match(o.error, /not in the module settings/);
  }

  // ---- 5. "Test" action: one-shot allowance, the password goes only where the admin pointed it ----
  other.seen.length = 0; other.auths = 0;
  const t0 = await shelly.test({ host: at(other), kind: 'switchgen1', id: 'ro' }); // stored password of another host: NOT sent
  assert.strictEqual(other.auths, 0, 'stored password never goes to another host');
  assert.strictEqual(typeof t0.status, 'string');
  assert.ok(other.seen.length > 0, 'the one-shot allowance let the test reach the host');
  assert.strictEqual(inst.oneShot.length, 0, 'the allowance ends with the action');
  const t1 = await shelly.test({ host: at(fresh), kind: 'switchgen1', password: PW }); // typed password, host not saved
  assert.strictEqual(t1.status, 'green');
  assert.deepStrictEqual([t1.detected.kind, t1.detected.supported], ['switchgen1', true]);
  assert.ok(fresh.auths > 0);
  assert.strictEqual((await shelly.test({ host: at(g1b), kind: 'rollergen1', id: 'ro' })).status, 'green', 'a saved host with its stored password');
  assert.strictEqual((await shelly.test({ host: at(fresh), kind: 'switchgen1', password: 'wrong' })).status, 'yellow');
  const t2 = await shelly.test({ host: at(g2), kind: 'cover', id: 'cv' });
  assert.strictEqual(t2.status, 'green');
  assert.strictEqual(t2.detected.kind, 'cover');
  // without allowHosts the same action cannot leave the saved hosts
  fresh.seen.length = 0;
  const denied = await inst.action('test', { host: '127.0.0.1', port: fresh.port, kind: 'switchgen1', password: PW });
  assert.strictEqual(denied.status, 'yellow');
  assert.match(denied.message, /not in the module settings/);
  assert.strictEqual(fresh.seen.length, 0);
  await assert.rejects(inst.action('stop', {}), /unknown action/);
  await assert.rejects(inst.action('test', { host: 'x', port: 'no', kind: 'bad' }), /bad test request/);

  // ---- 6. broken answers, size cap, per-device queue ----
  for (const bad of ['500', 'json', 'big']) {
    g1.bad = bad;
    const before1 = reads(g1, /^\/status$/);
    await touch('rl');
    await waitFor(() => shelly.get('rl').health.status === 'unreachable', `rl unreachable (${bad})`);
    assert.strictEqual(shelly.get('rl').health.status, 'unreachable');
    assert.ok(ents('rl').every((e) => st(e).available === false) && ents('rl').every((e) => e.present), 'unavailable, not missing');
    assert.strictEqual(reads(g1, /^\/status$/) - before1, 1, `a content error is not retried (${bad})`);
    if (bad === 'big') assert.match(shelly.get('rl').health.message, /256 KB/);
    g1.bad = '';
    await touch('rl');
    await waitFor(() => shelly.get('rl').health.status === 'ok', 'rl back');
  }
  g1.delayMs = 40;
  g1.maxActive = 0;
  const [ra, rb] = await Promise.all([cmd(ents('rl', 'output').find((e) => e.channelIndex === 0), { value: true }), cmd(out1, { value: false })]);
  g1.delayMs = 0;
  assert.ok(ra.status && rb.status);
  assert.strictEqual(g1.maxActive, 1, 'requests to one device never overlap');
  // a wrong password: auth health, nothing thrown
  shelly.save({ id: 'rl', name: 'Relay', host: at(g1), kind: 'switchgen1', channels: 2, password: 'wrong-pw-xyz' });
  await delegate.reconfigure();
  await waitFor(() => shelly.get('rl').health.status === 'auth', 'auth health');
  shelly.save({ id: 'rl', name: 'Relay', host: at(g1), kind: 'switchgen1', channels: 2, password: PW });
  await delegate.reconfigure();
  await waitFor(() => shelly.get('rl').health.status === 'ok', 'auth fixed');

  // ---- 7. delete in module mode: the others stay present, the parent never publishes from its empty cache ----
  shelly._publish = () => assert.fail('the parent published from its (empty) cache');
  shelly.save({ id: 'tmp', name: 'Temp', host: at(g1), kind: 'switchgen1', channels: 1, password: PW });
  await delegate.reconfigure();
  await waitFor(() => ents('tmp').length === 3, 'temp entities');
  const others = snap();
  shelly.delete('tmp');
  await delegate.reconfigure();
  await waitFor(() => ents('tmp').every((e) => e.present === false), 'temp missing, by the module');
  const after = snap();
  for (const k of Object.keys(others)) if (!k.startsWith('tmp|')) assert.strictEqual(after[k].present, true, `${k} stays present`);
  assert.strictEqual(shelly.cache.size, 0);
  shelly.delete('does-not-exist'); // a delete of an unknown id is harmless too
  await delegate.reconfigure();
  assert.ok(Object.entries(snap()).filter(([k]) => !k.startsWith('tmp|')).every(([, e]) => e.present));
  delete shelly._publish;

  // ---- 7b. webhooks in module mode: probe window, write window, filtered list ----
  const hk = fakeShellyDevice(PW);
  hk.gen2 = true;
  hk.inputs = [{ type: 'button' }, { type: 'switch', state: true }];
  hk.temps = { 100: { tC: 19 } };
  hk.authEn = false;
  const FOREIGN = 'http://other.lan/foreign-secret';
  const foreign = { id: 1, cid: 0, enable: true, event: 'switch.on', urls: [FOREIGN], name: 'mine' };
  hk.hooks.push({ ...foreign });
  await hk.listen();
  const HUB = '192.168.0.5:8820';
  const captured = [];
  const realRes = inst._res.bind(inst);
  inst._res = (rid, ok, extra) => { captured.push(JSON.stringify(extra)); realRes(rid, ok, extra); };
  const pressed = [];
  shelly.onButton = (e) => pressed.push(e);
  shelly.save({ id: 'hk', name: 'Hook', host: at(hk), kind: 'switch', channels: 2, password: PW });
  await delegate.reconfigure();
  await waitFor(() => shelly.get('hk').health.status === 'ok', 'hook device');
  const entryHk = () => getSetting(db, 'shelly.hooks').hk;
  const names = () => hk.hooks.map((h) => h.name);
  const writesHk = () => hk.hookCalls.filter((c) => c.method !== 'Webhook.List').map((c) => c.method);
  const caps = () => ents('hk').filter((e) => e.present && ['temperature', 'button', 'signal'].includes(e.capability)).map((e) => e.capability).sort();
  const setup = async () => { await sleep(1500); hk.hookCalls.length = 0; await shelly.hookSetup('hk', HUB); }; // sleep: the message bucket refills

  await setup(); // no device password: relay and switch-input hooks only
  assert.deepStrictEqual(names(), ['mine', 'advctl-0-on', 'advctl-0-off', 'advctl-1-on', 'advctl-1-off', 'advctl-i1-on', 'advctl-i1-off']);
  assert.strictEqual(entryHk().auth, false);
  await waitFor(() => caps().join() === 'signal,temperature', 'sensor and switch input, no button');
  const open = entryHk().token;
  hk.authEn = true;
  await setup();
  assert.notStrictEqual(entryHk().token, open, 'new token once the device has a password');
  assert.deepStrictEqual(writesHk().sort(), [...Array(2).fill('Webhook.Create'), ...Array(6).fill('Webhook.Update')]);
  assert.strictEqual(entryHk().auth, true);
  await waitFor(() => caps().join() === 'button,signal,temperature', 'button entity');
  await setup();
  assert.deepStrictEqual(writesHk(), [], 'second setup writes nothing');
  hk.hooks[1].urls = ['http://other.lan/under-our-name'];
  await setup();
  assert.deepStrictEqual(writesHk(), ['Webhook.Update']);
  assert.deepStrictEqual(hk.hooks[0], foreign);
  assert.ok(captured.some((c) => c.includes('advctl-0-on')) && !captured.some((c) => c.includes('other.lan')), 'the child never sees foreign data');

  shelly.hookHit(`${entryHk().token}/b/0/push`, '127.0.0.1');
  assert.deepStrictEqual(pressed, [{ deviceId: 'hk', channelIndex: 0, eventType: 'KEY_PRESS_SHORT' }]);
  const relay = ents('hk', 'output').find((e) => e.channelIndex === 0);
  assert.strictEqual(st(relay).value, true);
  hk.sw = [{ ...hk.sw[0], output: false }, hk.sw[1]];
  shelly.hookHit(entryHk().token, '127.0.0.1');
  await waitFor(() => st(relay).value === false, 'the hint makes the module read (pollMs is an hour)');

  await sleep(1500);
  await shelly.hookRemove('hk');
  assert.deepStrictEqual(hk.hooks, [foreign]);
  await waitFor(() => caps().length === 0, 'input entities missing after removal');
  assert.strictEqual(inst.violations, 0);
  assert.strictEqual(inst.hooking.size, 0);

  // a lying child: says auth although the device has no password
  hk.authEn = false;
  const realReq = inst._request.bind(inst);
  inst._request = (type, body, ms) => realReq(type, body, ms).then((res) => (body.name === 'hookProbe' ? { ...res, auth: true } : res));
  await setup();
  inst._request = realReq;
  assert.strictEqual(entryHk().auth, false);
  assert.ok(!names().some((x) => /-(push|long)$/.test(x)), 'no button webhooks');

  const tokens = [open, entryHk().token];
  const dumpHk = JSON.stringify([inst.logs, modules.list(), inst.view(), shelly.list(), log]);
  for (const t of tokens) assert.ok(!dumpHk.includes(t), 'token in no log or view');

  // the child dies during the write phase: rejected, window closed, error stored
  await sleep(1500);
  hk.delayMs = 150;
  hk.hookCalls.length = 0;
  const dying = assert.rejects(shelly.hookSetup('hk', HUB), { code: 'shelly.hookFailed' });
  await waitFor(() => hk.hookCalls.length > 0 && inst.hooking.size === 1, 'writing window open');
  inst.child.kill('SIGKILL');
  await dying;
  assert.strictEqual(inst.hooking.size, 0);
  assert.ok(entryHk().error && !entryHk().error.includes(entryHk().token));
  hk.delayMs = 0;
  await waitFor(() => inst.state === 'running', 'restarted');
  inst.reset(); // forget that crash: section 9 counts its own
  inst._res = realRes;
  shelly.delete('hk');
  await delegate.reconfigure();
  await hk.close();
  // the restarted child prunes only once every device has answered: without this the prune can land inside section 9's crash and look like a wipe.
  await waitFor(() => ents('hk').every((e) => !e.present), 'hk pruned by the module');

  // ---- 7c. who gets a webhook window (no child needed) ----
  {
    let t = 1e6;
    const rows = [{ id: 'a', host: '127.0.0.1', port: other.port, kind: 'switch' }, { id: 'b', host: '127.0.0.1', port: g1b.port, kind: 'switch' }];
    const hostC = createModuleHost({ allowLoopback: true, clock: () => t });
    const opts = { connectorId: 'shelly', settings: () => ({ devices: rows }), publish() {} };
    const instC = hostC.add({ pkg: loadBuiltin('shelly'), ...opts });
    const probe = (port, method = 'Webhook.List', params = {}) => new Promise((res) => { instC._res = (rid, ok, extra) => res({ ok, ...extra }); instC._httpReq({ type: 'http', rid: 1, req: { method: 'POST', host: '127.0.0.1', port, path: '/rpc', body: JSON.stringify({ id: 1, method, params }) } }); });
    const n0 = other.seen.length + g1b.seen.length;
    assert.strictEqual((await probe(other.port)).code, 'EDENIED');
    assert.strictEqual(instC.violations, 1, 'no window');
    instC.hooking.set(`127.0.0.1:${other.port}`, { want: [], ownIds: new Set() });
    assert.strictEqual((await probe(g1b.port)).code, 'EDENIED', 'a window for device a does not open device b');
    assert.strictEqual(instC.violations, 2);
    assert.strictEqual(other.seen.length + g1b.seen.length, n0);
    await assert.rejects(instC.action('hooks', {}, { hookWindow: { deviceId: 'a', want: [] } }), /already running/);
    instC.hooking.clear();
    await assert.rejects(instC.action('hooks', {}, { hookWindow: { deviceId: 'ghost', want: [] } }), /unknown device/);
    await assert.rejects(instC.action('hooks', {}, { hookWindow: { deviceId: 'a', want: [{ cid: 0, enable: true, event: 'switch.on', urls: ['https://x/'], name: 'advctl-0-on' }] } }), /bad webhook list/);
    assert.strictEqual(instC.hooking.size, 0);
    // a refusal within 60 s of the window closing is a late retry, not a violation
    instC.violations = 0;
    instC._request = async () => null;
    await instC.action('hooks', {}, { hookWindow: { deviceId: 'a', want: [] } });
    assert.strictEqual(instC.hooking.size, 0);
    t += 59000;
    assert.strictEqual((await probe(other.port)).code, 'EDENIED');
    assert.strictEqual(instC.violations, 0);
    t += 2000;
    await probe(other.port);
    assert.strictEqual(instC.violations, 1);
    // never for a module that is not bundled
    const hostD = createModuleHost({ allowLoopback: true });
    const instD = hostD.add({ pkg: { ...loadBuiltin('shelly'), bundled: false }, ...opts });
    await assert.rejects(instD.action('hooks', {}, { hookWindow: { deviceId: 'a', want: [] } }), /no webhook window/);
  }

  // ---- 8. the password is in no API output or log ----
  const dump = JSON.stringify([shelly.list(), shelly.get('rl'), shelly.status(), modules.list(), inst.view(), inst.logs, t0, t1, t2, denied, arbiter.history({ limit: 100 }), registry.snapshot()]);
  assert.ok(!dump.includes(PW) && !dump.includes('wrong-pw-xyz'));
  assert.ok(!/HomeNet-SSID|bob-login/.test(dump));
  assert.ok(!inst.scrub(`x ${PW} y`).includes(PW), 'the log scrubber knows the device passwords');
  assert.ok(!JSON.stringify(log).includes(PW));

  // ---- 9. crash: unavailable but never missing, a restarted module with failing devices does not wipe, then fallback ----
  const idsBefore = Object.fromEntries(Object.entries(snap()).filter(([k]) => !k.startsWith('tmp|')).map(([k, e]) => [k, e.id]));
  const presentBefore = registry.list().filter((e) => e.present).length;
  g1.bad = '500'; g1b.bad = '500';
  inst.child.kill('SIGKILL');
  await waitFor(() => inst.crashes.length >= 1, 'crash counted');
  assert.strictEqual(registry.list().filter((e) => e.present).length, presentBefore, 'markUnavailable, never an empty full sync');
  await waitFor(() => inst.state === 'running', 'restarted');
  await sleep(500);
  assert.strictEqual(registry.list().filter((e) => e.present).length, presentBefore, 'the restarted module failed some first polls and wiped nothing');
  g1.bad = ''; g1b.bad = '';
  await touch('rl');
  await waitFor(() => shelly.get('rl').health.status === 'ok', 'recovered');
  // crash again until the host disables the module: the in-process code takes over with the same entity ids
  for (let i = 0; i < 5 && shelly.remote; i += 1) {
    await waitFor(() => inst.child || !shelly.remote, 'child up');
    if (!shelly.remote) break;
    inst.child.kill('SIGKILL');
    await waitFor(() => inst.crashes.length >= i + 2 || !shelly.remote, 'crash');
  }
  await waitFor(() => shelly.remote === null, 'fallback to in-process');
  assert.strictEqual(inst.state, 'disabled');
  await waitFor(() => registry.list().filter((e) => e.deviceId === 'rl' && e.field === 'output').every((e) => st(e).available === true), 'in-process poll after the fallback');
  assert.deepStrictEqual(Object.fromEntries(Object.entries(snap()).filter(([k]) => !k.startsWith('tmp|')).map(([k, e]) => [k, e.id])), idsBefore, 'same entity ids after the fallback');
  shelly.stop();

  // ---- 10. circuit breaker in the module (stubbed api, real clock): 3 failures open it, no more requests during the backoff ----
  {
    const hang = fakeShellyDevice('');
    hang.bad = '500';
    await hang.listen();
    const start = require('../lib/modules/builtin/shelly/module.js');
    const published = [];
    let statusNow = null;
    const handlers = {};
    const api = {
      apiVersion: 1, id: 'shelly', testing: { backoffMs: 60000, retryMs: 1 }, now: () => Date.now(), log() {},
      settings: () => ({ devices: [{ id: 'h', name: 'H', host: '127.0.0.1', port: hang.port, kind: 'switchgen1', channels: 1, enabled: true, room: '', password: '' }], pollMs: 1000 }),
      publish: (items, o) => published.push({ items, o }), status: (s) => { statusNow = s; },
      onCommand: (f) => { handlers.command = f; }, onAction: () => {}, onSettings: () => {},
      http: (req) => new Promise((res, rej) => {
        const q = require('node:http').request({ host: req.host, port: req.port, path: req.path, method: req.method, headers: req.headers }, (m) => { let b = ''; m.on('data', (c) => { b += c; }); m.on('end', () => res({ status: m.statusCode, headers: m.headers, body: b })); });
        q.on('error', rej); q.end(req.body || undefined);
      }),
    };
    start(api);
    await waitFor(() => reads(hang, /^\/status$/) >= 1, 'first poll');
    await sleep(2300); // polls at ~0 s, 1 s, 2 s: the third failure opens the breaker
    const nReq = reads(hang, /^\/status$/);
    assert.strictEqual(nReq, 3, `3 failing polls (${nReq})`);
    assert.strictEqual(statusNow.items.h.status, 'unreachable');
    assert.strictEqual(statusNow.items.h.failures, 3);
    await sleep(2200);
    assert.strictEqual(reads(hang, /^\/status$/), 3, 'breaker open: no request during the backoff');
    assert.deepStrictEqual(published, [], 'a device that never answered publishes nothing (no empty full sync)');
    // a command still works while the poll breaker is open (it is a deliberate human/rule action); it reaches the device exactly once
    assert.deepStrictEqual(await handlers.command({ capability: 'switch', deviceId: 'h', channelIndex: 0, target: { value: true } }), { path: '/relay' });
    assert.deepStrictEqual(hang.writes, ['/relay/0?turn=on']);
    await assert.rejects(handlers.command({ capability: 'lock', deviceId: 'h', channelIndex: 0, target: { value: 'UNLOCKED' } }), /not controllable/);
    await hang.close();

    // ---- 11. 12 devices: never more than the host's 4 requests in flight, a command jumps the waiting polls ----
    {
      let now = 0;
      let peak = 0;
      const urls = [];
      const many = {};
      start({
        ...api, log() {}, publish() {}, status() {}, onCommand: (f) => { many.command = f; },
        settings: () => ({ devices: Array.from({ length: 12 }, (_, i) => ({ id: `d${i}`, name: `D${i}`, host: `d${i}`, port: 80, kind: 'switchgen1', channels: 1, enabled: true, room: '', password: '' })), pollMs: 3600000 }),
        http: async (req) => {
          urls.push(req.host + req.path);
          peak = Math.max(peak, now += 1);
          await sleep(20);
          now -= 1;
          return { status: 200, headers: {}, body: JSON.stringify(req.path === '/settings' ? { mode: 'relay' } : { relays: [{ ison: true }] }) };
        },
      });
      await many.command({ capability: 'switch', deviceId: 'd11', channelIndex: 0, target: { value: true } });
      await waitFor(() => new Set(urls.filter((u) => u.endsWith('/status'))).size === 12 && now === 0, 'all devices polled');
      assert.strictEqual(peak, 4, `peak ${peak}`);
      assert.ok(urls.indexOf('d11/settings') < 12, `the command overtook waiting polls (FIFO would be 12): ${urls.indexOf('d11/settings')}`);
    }

    // ---- 12. two commands queued behind a poll keep their order, the older one is never resent over the newer ----
    {
      let out = false;
      let open;
      const held = new Promise((r) => { open = r; });
      const writes = [];
      let statusReads = 0;
      const one = {};
      start({
        ...api, log() {}, publish() {}, status() {}, onCommand: (f) => { one.command = f; },
        settings: () => ({ devices: [{ id: 'o', name: 'O', host: 'o', port: 80, kind: 'switch', channels: 1, enabled: true, room: '', password: '' }], pollMs: 3600000 }),
        http: async (req) => {
          const { method, params } = JSON.parse(req.body);
          let result = { auto_on: false, auto_off: false };
          if (method === 'Switch.Set') { writes.push(params.on); out = params.on; result = {}; }
          if (method === 'Switch.GetStatus') { if (!statusReads++) await held; result = { output: out }; }
          return { status: 200, headers: {}, body: JSON.stringify({ result }) };
        },
      });
      await waitFor(() => statusReads === 1, 'start poll on the wire');
      const cmd = (value) => one.command({ capability: 'switch', deviceId: 'o', channelIndex: 0, target: { value } });
      const both = Promise.all([cmd(true), cmd(false)]);
      open();
      await both;
      assert.deepStrictEqual(writes, [true, false]);
      assert.strictEqual(out, false);
    }
    modules.stopAll();
    await Promise.all(fakes.map((f) => f.close()));
    console.log('modules-shelly: ok');
    setTimeout(() => process.exit(0), 50);
  }
})().catch((e) => { console.error(e); process.exit(1); });
