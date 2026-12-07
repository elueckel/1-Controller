'use strict';
// Energy manager, stage 5b: switching. Real Arbiter with a fake send, plus every deny case: dry run, live only by its own call, stale / unproven
// readings, wrong entities, manual override, foreign control, start grace, minimum pause over a restart, restore, guests, the single command path.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const m = require('../lib/manager/model');
const { Manager } = require('../lib/manager/manager');
const { createManagerRoutes } = require('../lib/manager/routes');
const { Arbiter } = require('../lib/core/arbiter');
const { Backups, applyStagedRestore } = require('../lib/core/backup');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { TimeSeriesStore } = require('../lib/history/store');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { managerFixture } = require('./fixtures/manager');

const ROOT = path.join(__dirname, '..');
const NOON = Date.UTC(2026, 11, 7, 9, 0); // 10:00 local, normal price (30 ct)

// ---- the pure decision
const C = { onKW: 1.5, hystKW: 0.3, maxCt: null, minRunMin: 15, minPauseMin: 15 };
const X = { on: false, kW: 2, ownKW: 0, price: null, inWindow: true, coldOk: true, forced: false };
assert.strictEqual(m.decide(C, X, {}, {}, 1000).action, null, 'the surplus must last');
assert.strictEqual(m.decide(C, X, { above: 700 }, {}, 1000).action, 'on');
assert.strictEqual(m.decide(C, X, { above: 700 }, { lastOffAt: 999 }, 1000).status, 'minPause');
assert.strictEqual(m.decide(C, { ...X, on: true, kW: -2, ownKW: 2 }, { below: 0 }, {}, 1000).action, 'off', 'import while running: the own load does not count as surplus');
assert.strictEqual(m.decide(C, { ...X, on: true, kW: -0.1, ownKW: 2 }, { below: 0 }, {}, 1000).action, null);
assert.strictEqual(m.decide(C, { ...X, on: true, kW: -2, ownKW: null }, { below: 0 }, {}, 1000).status, 'unclear', 'unknown own power: no command');
assert.strictEqual(m.decide({ ...C, maxCt: 25 }, { ...X, on: true, kW: -2, ownKW: 2, price: null }, { below: 0 }, {}, 1000).status, 'unclear', 'unknown price: no command');
assert.strictEqual(m.decide(C, { ...X, on: true, inWindow: false }, {}, { lastOnAt: 900 }, 1000).status, 'minRun');
assert.strictEqual(m.decide(C, { ...X, on: true, inWindow: false }, {}, {}, 1000).action, 'off');
assert.strictEqual(m.decide(C, { ...X, forced: true, kW: -1 }, {}, {}, 1000).reason.k, 'deadline');
assert.strictEqual(m.decide(C, { ...X, forced: true, inWindow: false }, {}, {}, 1000).action, null, 'never outside the window');

// ---- what each source proves about the age of a value
const hm = (lastStatusUpdate) => extractEntities({ devices: { D: { id: 'D', lastStatusUpdate, functionalChannels: { 1: { index: 1, actualTemperature: 5 } } } } })[0].heardAt;
assert.deepStrictEqual([hm(1234), hm(undefined), hm(0)], [1234, null, null]);

async function setup({ own = 0, sends = [], answer = null } = {}) {
  const f = await managerFixture();
  const { registry, bus, db, at, ids } = f;
  at.ms = NOON;
  const arbiter = new Arbiter({ db, bus, registry, now: () => at.ms, defaults: { detectManual: false }, send: async (entity, target) => { if (answer) answer(); sends.push([entity.id, target.value]); if (entity.connector === 'shelly' && entity.deviceId === 'plug') state.on = target.value; return { path: 'fake' }; } });
  const calls = [];
  const real = arbiter.command.bind(arbiter);
  arbiter.command = (o) => { calls.push(o); return real(o); };
  const item = (deviceId, field, capability, value, unit = '', name = field) => ({ deviceId, channelIndex: 0, field, capability, name, room: '', unit, value });
  const sw = (value, extra = {}) => registry.sync('shelly', [{ ...item('plug', 'on', 'switch', value, '', 'Dryer'), ...extra }]);
  const state = { grid: -2000, bat: 0, own, on: false };
  // one delivery of every reading, like a poll
  const poll = () => {
    registry.sync('sigenergy', [item('plant', 'gridPower', 'power', state.grid, 'W'), item('plant', 'batteryPower', 'power', state.bat, 'W'), item('plant', 'batterySoc', 'soc', 60, '%')]);
    registry.sync('shelly', [item('plug', 'power', 'power', state.own, 'W', 'Dryer')]);
    sw(state.on);
  };
  poll();
  const id = registry.idFor('shelly', 'plug', 0, 'on');
  const manager = new Manager({ ...f.deps, arbiter });
  const step = async (min = 1, { silent = false, who = manager } = {}) => { at.ms += min * 60000; if (!silent) poll(); await who.tick(); };
  const run = async (n, o) => { for (let i = 0; i < n; i += 1) await step(1, o); };
  const configure = (c = {}) => manager.saveSettings({ consumers: [{ id: ids.dryer, mode: 'auto', switchEntityId: id, onKW: 1.5, ...c }] });
  return { ...f, manager, arbiter, calls, sends, sw: id, setSwitch: sw, state, poll, step, run, configure, item };
}
const live = (t) => { t.manager.setLive({ live: true }); t.manager.ready(); };
const status = (t) => t.manager.status.get(t.ids.dryer);

(async () => {
  // ---- dry run (the default): everything is fulfilled, nothing is sent
  let t = await setup();
  assert.strictEqual(t.manager.settings().live, false);
  t.configure();
  await t.run(8);
  assert.strictEqual(t.manager.decisions.length, 0, 'before ready() nothing is decided');
  t.manager.ready();
  await t.run(4);
  assert.strictEqual(t.manager.decisions.length, 0, 'start grace');
  await t.run(8);
  assert.deepStrictEqual([t.calls.length, t.sends.length], [0, 0], 'dry run: no command');
  assert.deepStrictEqual(t.manager.decisions.map((d) => [d.action, d.result, d.reason.k]), [['on', 'would', 'surplus']], 'logged once');
  assert.deepStrictEqual(getSetting(t.db, 'manager.state', {}).rt || {}, {}, 'the dry run stores no runtime');
  t.state.grid = 500;
  await t.run(20);
  assert.deepStrictEqual([t.calls.length, t.manager.decisions[0].action], [0, 'off']);

  // ---- live only by its own call
  assert.throws(() => t.manager.saveSettings({ live: true }), /unknown key/);
  for (const body of [{ live: 'yes' }, {}, { live: true, more: 1 }, null]) assert.throws(() => t.manager.setLive(body));
  assert.strictEqual(t.manager.settings().live, false);
  const route = createManagerRoutes({ manager: t.manager });
  const call = async (method, url, body) => { let out = null; const hit = await route({ method }, {}, { url, rawBody: body, json: (o, code = 200) => { out = [code, o]; } }); return hit ? out : [404, null]; };
  assert.strictEqual((await call('PUT', '/api/v1/manager', '{"live":true}'))[0], 400);
  assert.strictEqual(t.manager.settings().live, false);
  assert.strictEqual((await call('GET', '/api/v1/manager/live'))[0], 404);
  assert.strictEqual((await call('PUT', '/api/v1/manager/live', 'x'))[0], 400);
  let r = await call('PUT', '/api/v1/manager/live', '{"live":true}');
  assert.deepStrictEqual([r[0], r[1].settings.live, r[1].control.live], [200, true, true]);
  t.manager.saveSettings({ battery: { reservePct: 15 } });
  assert.strictEqual(t.manager.settings().live, true, 'saving keeps live');
  await call('PUT', '/api/v1/manager/live', '{"live":false}');

  // ---- live: exactly one command, then the runtime is stored
  t = await setup();
  t.configure();
  live(t);
  await t.run(12);
  assert.strictEqual(t.calls.length, 1);
  assert.deepStrictEqual([t.calls[0].entityId, t.calls[0].value, t.calls[0].source, t.calls[0].actor, t.calls[0].respectOverride], [t.sw, true, 'manager', `manager:${t.ids.dryer}`, true]);
  assert.deepStrictEqual(t.sends, [[t.sw, true]]);
  // the switch reports on, the plug draws 2 kW, the grid is level: it stays on
  Object.assign(t.state, { on: true, own: 2000, grid: 0 });
  await t.run(30);
  assert.deepStrictEqual([t.calls.length, status(t)], [1, 'running']);
  // clouds: import. The reading goes stale -> nothing; fresh again -> off after the dwell time
  t.state.grid = 2000;
  await t.step(1);
  await t.step(10, { silent: true }); // past staleS before the dwell time is over
  for (let i = 0; i < 20; i += 1) await t.step(1, { silent: true });
  assert.deepStrictEqual([t.calls.length, status(t)], [1, 'stale'], 'stale: not even off');
  await t.run(10);
  assert.deepStrictEqual(t.calls.map((c) => c.value), [true, false]);

  // ---- stale, unavailable or unproven readings: no command
  const noCommand = async (name, prepare, o) => {
    const u = await setup();
    u.configure();
    live(u);
    u.at.ms += 6 * 60000;
    prepare(u);
    for (let i = 0; i < 15; i += 1) await u.step(1, o);
    assert.strictEqual(u.calls.length, 0, name);
    return u;
  };
  // unchanged value, never delivered again: state.ts is no proof either way
  await noCommand('silent source', () => {}, { silent: true });
  const only = (u, what) => () => { // everything keeps arriving except one value
    const keep = u.registry.sync.bind(u.registry);
    u.registry.sync = (c, items, o) => keep(c, items.filter((i) => i.field !== what), o);
  };
  for (const field of ['gridPower', 'batteryPower']) await noCommand(`${field} not delivered`, (u) => only(u, field)(), {});
  await noCommand('battery unavailable', (u) => { const keep = u.registry.sync.bind(u.registry); u.registry.sync = (c, items, o) => keep(c, items.map((i) => (i.field === 'batteryPower' ? { ...i, available: false } : i)), o); });
  await noCommand('delivery time unknown', (u) => { const keep = u.registry.sync.bind(u.registry); u.registry.sync = (c, items, o) => keep(c, items.map((i) => ({ ...i, heardAt: null })), o); });
  await noCommand('old delivery time (cached republish)', (u) => { const keep = u.registry.sync.bind(u.registry); u.registry.sync = (c, items, o) => keep(c, items.map((i) => (i.field === 'gridPower' ? { ...i, heardAt: NOON - 3600000 } : i)), o); });
  await noCommand('switch unavailable', (u) => { const keep = u.registry.sync.bind(u.registry); u.registry.sync = (c, items, o) => keep(c, items.map((i) => (i.field === 'on' ? { ...i, available: false } : i)), o); });
  // belowC needs a fresh outdoor temperature (the station never pushes again here)
  await noCommand('outdoor temperature stale', (u) => { u.configure({ belowC: 10 }); u.registry.heard.set(u.ids.outdoor, NOON - 3600000); });
  await noCommand('delivery time in the future', (u) => { u.configure({ belowC: 10 }); u.registry.heard.set(u.ids.outdoor, NOON + 86400000); });
  // the unchanged value that IS delivered again counts: state.ts stays old, heardAt moves
  t = await setup();
  t.configure();
  live(t);
  const ts = t.registry.getState(t.ids.grid).ts;
  await t.run(20);
  assert.ok(t.registry.getState(t.ids.grid).ts === ts && t.registry.heardAt(t.ids.grid) === t.at.ms);
  assert.strictEqual(t.calls.length, 1);

  // ---- wrong entities: refused by the validation, and ignored when the stored row was tampered with
  t = await setup();
  const bad = (connector, capability, value) => { t.registry.sync(connector, [t.item(`x-${connector}-${capability}`, 'f', capability, value)]); return t.registry.idFor(connector, `x-${connector}-${capability}`, 0, 'f'); };
  const wrong = [bad('hm', 'lock', 'LOCKED'), bad('hm', 'shutter', 0), bad('hm', 'dimmer', 0), bad('hue', 'scene', 'inactive'), bad('sigenergy', 'switch', false), bad('ecowitt', 'switch', false), bad('derived', 'switch', false)];
  for (const id of wrong) assert.throws(() => t.configure({ switchEntityId: id }), /not a switch/);
  assert.throws(() => t.configure({ switchEntityId: null }), /needs a switch/);
  assert.throws(() => t.manager.saveSettings({ consumers: [{ id: t.ids.dryer, mode: 'auto', switchEntityId: t.sw, hystKW: -1 }] }), /hystKW/);
  live(t);
  for (const id of wrong) {
    setSetting(t.db, 'manager', { live: true, consumers: [{ id: t.ids.dryer, mode: 'auto', switchEntityId: id, onKW: 1.5 }] });
    await t.run(12);
    await t.manager._send(t.ids.dryer, id, true, { k: 'deadline' });
  }
  assert.deepStrictEqual([t.calls.length, t.sends.length], [0, 0]);
  // _send re-reads: not live, not auto, another switch
  t.configure();
  t.manager.setLive({ live: false });
  await t.manager._send(t.ids.dryer, t.sw, true, { k: 'deadline' });
  t.manager.setLive({ live: true });
  t.configure({ mode: 'notify' });
  await t.manager._send(t.ids.dryer, t.sw, true, { k: 'deadline' });
  t.configure();
  await t.manager._send(t.ids.dryer, 'other', true, { k: 'deadline' });
  assert.strictEqual(t.calls.length, 0);

  // ---- a hand on the switch pauses
  // a manual lease
  t = await setup();
  t.configure();
  live(t);
  await t.arbiter.command({ entityId: t.sw, value: false, source: 'manual', actor: 'anna' });
  t.calls.length = 0;
  await t.run(20);
  assert.deepStrictEqual([t.calls.length, status(t)], [0, 'paused']);
  t.arbiter.release(t.sw);
  await t.run(20);
  assert.deepStrictEqual([t.calls.length, status(t)], [0, 'paused'], 'until the end of the day, also after the hold');
  // the arbiter itself refuses: the lease appears between decision and command -> skipped, paused
  t = await setup();
  t.configure();
  live(t);
  t.at.ms += 10 * 60000;
  t.poll();
  await t.arbiter.command({ entityId: t.sw, value: false, source: 'manual', actor: 'anna' });
  t.sends.length = 0;
  await t.manager._send(t.ids.dryer, t.sw, true, { k: 'deadline' });
  assert.deepStrictEqual([t.sends.length, t.manager.decisions[0].result], [0, 'skipped']);
  assert.ok(getSetting(t.db, 'manager.state').rt[t.ids.dryer].pausedUntil > t.at.ms / 1000);
  // switched off at the device after our command (no lease, detection is off)
  t = await setup();
  t.configure();
  live(t);
  await t.run(12);
  assert.strictEqual(t.calls.length, 1);
  t.state.on = false; // switched off by hand again
  await t.run(5);
  assert.deepStrictEqual([t.calls.length, status(t)], [1, 'paused']);
  // someone else's run is not ended
  t = await setup({ own: 2000 });
  t.configure();
  live(t);
  Object.assign(t.state, { on: true, grid: 3000 });
  await t.run(30);
  assert.deepStrictEqual([t.calls.length, status(t)], [0, 'external']);

  // ---- a rule used the switch within 30 minutes: nothing
  t = await setup();
  t.configure();
  live(t);
  await t.arbiter.command({ entityId: t.sw, value: false, source: 'rule', actor: 'rule:x' });
  t.calls.length = 0;
  await t.run(25);
  assert.deepStrictEqual([t.calls.length, status(t)], [0, 'otherControl']);
  await t.run(15);
  assert.strictEqual(t.calls.length, 1, 'after 30 minutes');

  // ---- a failing command backs off
  t = await setup({ answer: () => { throw new Error('boom'); } });
  t.configure();
  live(t);
  await t.run(12);
  const after = t.calls.length;
  assert.ok(after >= 1);
  await t.run(60);
  assert.ok(t.calls.length - after < 12, `backoff, got ${t.calls.length - after}`);

  // ---- start grace and minimum pause hold over a restart
  t = await setup();
  t.configure({ minPauseMin: 60 });
  live(t);
  await t.run(12);
  Object.assign(t.state, { on: true, own: 2000, grid: 0 });
  await t.run(16);
  t.state.grid = 2000;
  await t.run(10);
  assert.deepStrictEqual(t.calls.map((c) => c.value), [true, false]);
  Object.assign(t.state, { on: false, own: 0, grid: -2000 });
  const again = new Manager({ ...t.deps, arbiter: t.arbiter });
  await t.run(10, { who: again });
  assert.strictEqual(t.calls.length, 2, 'no ready(): nothing');
  again.ready();
  await t.run(20, { who: again });
  assert.deepStrictEqual([t.calls.length, again.status.get(t.ids.dryer)], [2, 'minPause']);
  await t.run(30, { who: again });
  assert.strictEqual(t.calls.length, 3);

  // ---- deadline: runs without surplus, then stops
  t = await setup();
  t.configure({ onKW: null, readyBy: '12:00', runMin: 30 });
  live(t);
  t.state.grid = 500;
  await t.run(60);
  assert.strictEqual(t.calls.length, 0, 'there is still time');
  await t.run(40);
  assert.deepStrictEqual(t.calls.map((c) => c.value), [true]);
  Object.assign(t.state, { on: true, own: 2000 });
  await t.run(45);
  assert.deepStrictEqual(t.calls.map((c) => c.value), [true, false]);

  // ---- priority: one command per tick, the first consumer first
  t = await setup();
  t.registry.sync('shelly', [t.item('plug2', 'power', 'power', 0, 'W'), t.item('plug2', 'on', 'switch', false)]);
  const p2 = t.registry.idFor('shelly', 'plug2', 0, 'power');
  const s2 = t.registry.idFor('shelly', 'plug2', 0, 'on');
  t.costs.saveSettings({ consumers: [{ id: t.ids.dryer }, { id: p2 }] });
  const two = [{ id: p2, mode: 'auto', switchEntityId: s2, onKW: 1 }, { id: t.ids.dryer, mode: 'auto', switchEntityId: t.sw, onKW: 1 }];
  assert.throws(() => t.manager.saveSettings({ consumers: [two[0], { ...two[1], switchEntityId: s2 }] }), /already switched/);
  t.manager.saveSettings({ consumers: two });
  live(t);
  const both = () => { t.at.ms += 60000; t.poll(); t.registry.sync('shelly', [t.item('plug2', 'power', 'power', 0, 'W'), t.item('plug2', 'on', 'switch', false)]); return t.manager.tick(); };
  for (let i = 0; i < 9; i += 1) await both();
  assert.strictEqual(t.calls.length, 0);
  await both();
  assert.deepStrictEqual(t.calls.map((c) => c.entityId), [s2]);
  await both();
  assert.strictEqual(t.calls.length, 1, 'settle time');

  // ---- message "switched": only live, never to a guest
  t = await setup();
  const ben = t.users.save({ name: 'Ben', role: 'user', pin: '4321' });
  t.notify.savePushUser({ id: 'ntfy', name: 'Handy', key: 'fake-topic' });
  t.notify.savePushUser({ id: 'ben', name: 'Ben', key: 'fake-ben', userId: ben.id });
  t.configure();
  t.manager.saveSettings({ notify: { events: { switched: ['ntfy', 'ben'] } } });
  t.db.prepare("UPDATE users SET role='guest' WHERE id=?").run(ben.id);
  t.manager.ready();
  await t.run(12);
  assert.strictEqual(t.pushes.length, 0, 'dry run: no message');
  t.manager.setLive({ live: true });
  await t.run(10);
  assert.strictEqual(t.calls.length, 1);
  assert.deepStrictEqual(t.pushes.map((p) => p.url.split('/').pop()), ['fake-topic']);
  assert.ok(t.pushes[0].body.includes('Dryer') && !/\{|mgr\./.test(t.pushes[0].body) && !t.pushes[0].body.includes(t.sw), t.pushes[0].body);

  // ---- a restore brings the manager back in dry run (full and redacted backup)
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-mgrctl-'));
    const NAMES = { config: 'advanced-controller.db', timeseries: 'timeseries.db' };
    const cdb = openDb(path.join(dir, NAMES.config));
    const store = new TimeSeriesStore(path.join(dir, NAMES.timeseries)).open();
    const rec = { state: 'ok', file: store.filePath, store, flush() {}, status: () => ({ state: 'ok', bytes: 0, walBytes: 0, series: 1, lastError: null }) };
    const b = new Backups({ db: cdb, dataDir: dir, configFile: path.join(dir, NAMES.config), recorder: rec, auth: { isOn: () => true }, calendar: { timeZone: () => 'Europe/Berlin' } });
    const row = { live: true, consumers: [{ id: 'c', mode: 'auto', switchEntityId: 's' }] };
    setSetting(cdb, 'manager', row);
    const full = await b.create({ kind: 'manual', includeHistory: false, includeSecrets: true });
    const red = await b.create({ kind: 'manual', includeHistory: false });
    for (const bk of [full, red]) {
      await b.stageRestore(bk.name, { restoreHistory: false });
      applyStagedRestore({ dataDir: dir, names: NAMES });
      const restored = openDb(path.join(dir, NAMES.config));
      assert.deepStrictEqual(getSetting(restored, 'manager'), { ...row, live: false });
      restored.close();
    }
    store.close(); try { cdb.close(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- static guard: exactly one command call, switches only, nothing on the user port
  const src = fs.readdirSync(path.join(ROOT, 'lib/manager')).map((n) => fs.readFileSync(path.join(ROOT, 'lib/manager', n), 'utf8')).join('\n');
  assert.strictEqual((src.match(/\.command\(/g) || []).length, 1);
  assert.ok(src.includes("source: 'manager'") && src.includes('respectOverride: true') && !/\.send\(|systemRequest|'lock'|'scene'|'shutter'|'dimmer'/.test(src));
  for (const f of ['lib/web/user.js', 'lib/web/userApi.js']) assert.ok(!/lib\/manager|\.\.\/manager|api\/v1\/manager/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')), `${f}: no manager on the user port`);

  console.log('manager-control-test: ok');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
