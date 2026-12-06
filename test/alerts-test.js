'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { openDb } = require('../lib/core/db');
const { Alerts } = require('../lib/core/alerts');

const MIN = 60000;
let t = 1e9;
const db = openDb(':memory:');
const ents = new Map();
const states = new Map();
const addE = (id, o, st) => { ents.set(id, { id, connector: 'hm', deviceId: `dev-${id}`, present: true, name: `Dev ${ents.size}`, alias: null, room: 'Kitchen', capability: 'switch', ...o }); states.set(id, { value: null, attrs: {}, available: true, ...st }); };
const registry = { list: () => [...ents.values()], get: (id) => ents.get(id) || null, getState: (id) => states.get(id) || null };
let leases = [];
const arbiter = { leases: () => leases };
let sig = {};
let zones = [];
const climate = {
  signals: () => Object.entries(sig).map(([field, value]) => ({ field, value, available: true })),
  zonesView: () => zones,
};
const tiles = new Map(); // entityId -> [{tile}]
const panels = { tilesFor: (id) => tiles.get(id) || [] };
const pushes = [];
let failPush = false;
const notify = { alert: (k, p) => { pushes.push([k, p]); if (failPush) throw new Error('boom'); } };
const events = [];
const bus = { emit: (n) => events.push(n) };
let status = { hm: { connected: true }, backup: { lastBackup: { ok: true } } };
let cfg = {};
const A = new Alerts({ db, registry, arbiter, getStatus: () => status, climate, panels, notify, bus, now: () => t, setting: () => cfg });
const kinds = () => A.list().map((a) => a.kind).sort();
const changed = () => events.filter((e) => e === 'alerts.changed').length;

addE('E-bat', { capability: 'battery', deviceId: 'D-bat' }, { value: false });
addE('E-sw', { deviceId: 'D-sw' }, { value: true, available: true });
addE('E-hz', { capability: 'setpoint', deviceId: 'G-heat', room: 'Bath' }, { value: 21, attrs: { windowState: 'CLOSED' } });
addE('E-shelly', { connector: 'shelly', deviceId: 'S-1' }, { value: true });
addE('E-held', { deviceId: 'D-held' }, { value: 1 });
A.tick();
assert.deepStrictEqual(kinds(), []);
const base = changed();

// battery: appears once, one push, no repeat
states.get('E-bat').value = true;
A.tick(); A.tick(); t += MIN; A.tick();
assert.deepStrictEqual(kinds(), ['battery']);
assert.strictEqual(pushes.length, 1);
assert.strictEqual(pushes[0][0], 'battery.low');
assert.strictEqual(pushes[0][1].name, 'Dev 0');
assert.strictEqual(changed(), base + 1, 'emitted only when the visible set changed');
states.get('E-bat').value = false; A.tick();
assert.deepStrictEqual(kinds(), []);
assert.strictEqual(db.prepare('SELECT count(*) c FROM alert_state').get().c, 0, 'cleared rows are deleted');

// failing notify does not break tick
failPush = true; states.get('E-bat').value = true;
A.tick(); assert.deepStrictEqual(kinds(), ['battery']);
failPush = false; states.get('E-bat').value = false; A.tick();

// ack, clear, recur -> shows again
states.get('E-bat').value = true; A.tick();
A.ack('battery:E-bat', 'admin');
assert.deepStrictEqual(kinds(), []);
assert.strictEqual(A.list({ all: true })[0].hidden, 'acked');
states.get('E-bat').value = false; A.tick();
states.get('E-bat').value = true; A.tick();
assert.deepStrictEqual(kinds(), ['battery']);
assert.throws(() => A.ack('nope'), (e) => e.status === 404);

// snooze
assert.throws(() => A.snooze('battery:E-bat', 5), (e) => e.status === 400);
assert.throws(() => A.snooze('nope', 1), (e) => e.status === 404);
A.snooze('battery:E-bat', 1);
assert.deepStrictEqual(kinds(), []);
assert.strictEqual(A.list({ all: true })[0].hidden, 'snoozed');
t += 59 * MIN; A.tick(); assert.deepStrictEqual(kinds(), []);
t += 2 * MIN; A.tick(); assert.deepStrictEqual(kinds(), ['battery']);
states.get('E-bat').value = false; A.tick();

// unreachable dwell, one alert per device
states.get('E-sw').available = false;
A.tick(); assert.deepStrictEqual(kinds(), []);
t += 14 * MIN; A.tick(); assert.deepStrictEqual(kinds(), []);
t += MIN; A.tick(); assert.deepStrictEqual(kinds(), ['unreach']);
addE('E-sw2', { deviceId: 'D-sw' }, { available: false });
A.tick(); assert.strictEqual(A.list().filter((a) => a.kind === 'unreach').length, 1);
states.get('E-sw').available = true; states.get('E-sw2').available = true; A.tick();
assert.deepStrictEqual(kinds(), []);

// HCU down: no flood, hcu alert after hcuOfflineMin
for (const id of ['E-sw', 'E-hz', 'E-held']) states.get(id).available = false;
status = { hm: { connected: false } };
A.tick(); assert.deepStrictEqual(kinds(), []);
t += 20 * MIN; A.tick();
assert.deepStrictEqual(kinds(), ['hcu'], 'only the hcu alert, no per-device flood');
const down = new Alerts({ db: openDb(':memory:'), registry, arbiter, getStatus: () => status, climate, panels, notify, bus, now: () => t, setting: () => ({ hcuOfflineMin: 5 }) });
down.tick(); t += 5 * MIN; down.tick();
assert.deepStrictEqual(down.list().map((a) => a.kind), ['hcu']);
status = { hm: { connected: true } };
for (const id of ['E-sw', 'E-hz', 'E-held']) states.get(id).available = true;
A.tick(); down.tick();
assert.deepStrictEqual(kinds(), []);
assert.deepStrictEqual(down.list(), []);

// window heuristic: dwell 10 min, not in summer
states.get('E-hz').attrs = { windowState: 'TILTED' };
A.tick(); t += 9 * MIN; A.tick(); assert.deepStrictEqual(kinds(), []);
t += MIN; A.tick(); assert.deepStrictEqual(kinds(), ['window']);
sig = { summerMode: true }; A.tick(); assert.deepStrictEqual(kinds(), []);
sig = {}; A.tick(); t += 10 * MIN; A.tick(); assert.deepStrictEqual(kinds(), ['window']);
states.get('E-hz').attrs = { windowState: 'CLOSED' }; A.tick();

// weather, backup, smb, hold, climate
sig = { 'warning.heat': true, 'warning.frost': true, 'warning.storm': true, 'warning.stale': true };
status = { hm: { connected: true }, backup: { lastBackup: { ok: false }, smb: { enabled: true, last: { ok: false } } } };
leases = [{ entityId: 'E-held', source: 'manual', until: null, createdAt: t }];
zones = [{ id: 'Z-1', name: 'Living', status: 'unavailable' }, { id: 'Z-2', name: 'Bed', status: 'sending' }];
A.tick();
assert.deepStrictEqual(kinds(), ['backup', 'climate', 'hold', 'smb', 'weather.frost', 'weather.heat', 'weather.stale', 'weather.storm']);
// timed hold only after overrideHours
leases = [{ entityId: 'E-held', source: 'manual', until: t + 99 * HOURS(), createdAt: t }];
A.tick(); assert.ok(!kinds().includes('hold'));
t += 25 * 60 * MIN; leases[0].until = t + HOURS(); A.tick(); assert.ok(kinds().includes('hold'));
function HOURS() { return 60 * MIN; }

// forRole gating
tiles.set('E-bat', [{ tile: { id: 'T-bat', visibleTo: 'household' } }]);
tiles.set('E-held', [{ tile: { id: 'T-held', visibleTo: 'household' } }]);
states.get('E-bat').value = true;
addE('E-adm', { capability: 'battery', deviceId: 'D-adm' }, { value: true });
tiles.set('E-adm', [{ tile: { id: 'T-adm', visibleTo: 'admins' } }]);
addE('E-nopanel', { capability: 'battery', deviceId: 'D-np' }, { value: true });
A.tick();
assert.deepStrictEqual(A.forRole('guest'), []);
const user = A.forRole('user');
assert.ok(user.some((a) => a.kind === 'battery' && a.tileId === 'T-bat'));
assert.ok(user.some((a) => a.kind === 'weather.heat' && a.tileId === null));
assert.strictEqual(user.filter((a) => a.kind === 'battery').length, 1, 'admin-only and unpublished tiles hidden from users');
assert.ok(!user.some((a) => ['hold', 'backup', 'smb', 'climate', 'hcu'].includes(a.kind)));
const admin = A.forRole('admin');
assert.strictEqual(admin.filter((a) => a.kind === 'battery').length, 3);
assert.ok(admin.some((a) => a.kind === 'backup'));
for (const out of [user, admin]) {
  for (const a of out) assert.deepStrictEqual(Object.keys(a).sort(), ['kind', 'level', 'name', 'ref', 'room', 'sinceMs', 'tileId']);
  const bytes = JSON.stringify(out);
  for (const needle of ['E-', 'D-', 'G-heat', 'S-1', 'Z-1', 'battery:', 'unreach:', 'href', '/system', '/devices']) assert.ok(!bytes.includes(needle), `leak: ${needle}`);
}

// disabled
cfg = { enabled: false }; A.tick();
assert.deepStrictEqual(A.list(), []);
assert.deepStrictEqual(A.forRole('admin'), []);

// start/stop do not keep the process alive
A.start(); assert.ok(A.timer.hasRef() === false); A.stop();

// read-only: the module never writes to a device or the arbiter
const src = fs.readFileSync(path.join(__dirname, '../lib/core/alerts.js'), 'utf8').replace(/\/\/.*$/gm, '');
for (const bad of ['.command(', '.release(', 'send(', 'sendHm', 'systemRequest', '_setLease', 'fetch(']) assert.ok(!src.includes(bad), `forbidden: ${bad}`);

// window ignore, quiet hours and restart survival (own Alerts on a fresh db)
{
  const db2 = openDb(':memory:');
  let now2 = Date.UTC(2026, 0, 15, 22, 0); // 22:00 UTC
  const open = { value: 21, attrs: { windowState: 'OPEN' }, available: true };
  const e2 = [{ id: 'W1', connector: 'hm', deviceId: 'G1', present: true, name: 'Heat 1', alias: null, room: 'A', capability: 'setpoint' }, { id: 'W2', connector: 'hm', deviceId: 'G2', present: true, name: 'Heat 2', alias: null, room: 'B', capability: 'setpoint' }];
  const reg2 = { list: () => e2, get: (id) => e2.find((e) => e.id === id) || null, getState: () => open };
  let cfg2 = { windowIgnore: ['W2'] };
  let sig2 = {};
  const mkA = () => new Alerts({ db: db2, registry: reg2, arbiter: { leases: () => [] }, getStatus: () => ({ hm: { connected: true } }), climate: { signals: () => Object.entries(sig2).map(([field, value]) => ({ field, value, available: true })), zonesView: () => [] }, panels, bus: { emit() {} }, now: () => now2, setting: () => cfg2, timeZone: () => 'UTC' });
  const B = mkA();
  const names = () => B.list().map((a) => a.name).sort();
  B.tick(); now2 += 10 * MIN; B.tick();
  assert.deepStrictEqual(names(), ['Heat 1'], 'ignored setpoint never alerts, the other does');
  assert.deepStrictEqual(Object.keys(B.forRole('admin')[0]).sort(), ['kind', 'level', 'name', 'ref', 'room', 'sinceMs', 'tileId']);
  // restart: a second instance on the same db shows it on its first tick and keeps the ack
  B.ack('window:W1', 'admin');
  const B2 = mkA();
  B2.tick();
  assert.deepStrictEqual(B2.list({ all: true }).map((a) => [a.name, a.hidden]), [['Heat 1', 'acked']], 'ack survives a restart');
  now2 += 5 * MIN; B2.tick();
  assert.strictEqual(B2.list({ all: true })[0].sinceMs, 5 * MIN, 'since survives a restart');
  // summer suppression unchanged
  sig2 = { summerMode: true }; B2.tick();
  assert.deepStrictEqual(B2.list({ all: true }), []);
  sig2 = {};
  // quiet 22:00-07:00: cleared during the night, back at 07:00 + windowMin
  const C = mkA(); cfg2 = { windowMin: 10, windowQuiet: { from: '22:00', to: '07:00' } };
  now2 = Date.UTC(2026, 0, 16, 22, 0); C.tick(); now2 += 60 * MIN; C.tick(); // 23:00
  assert.deepStrictEqual(C.list({ all: true }), [], 'no alert at 23:00 in quiet hours');
  now2 = Date.UTC(2026, 0, 17, 7, 1); C.tick(); // 07:01, past the end
  assert.deepStrictEqual(C.list({ all: true }), [], 'dwell restarts after quiet hours');
  now2 += 10 * MIN; C.tick();
  assert.strictEqual(C.list({ all: true }).length, 2, 'alert returns at 07:01 + windowMin (W2 no longer ignored)');
}

// ackRef: opaque ref, same global ack as the admin, only for rows the role sees
{
  const E = [{ id: 'R1', present: true, connector: 'hm', deviceId: 'R1', capability: 'battery', name: 'One', room: 'K' }, { id: 'R2', present: true, connector: 'hm', deviceId: 'R2', capability: 'battery', name: 'Two', room: 'K' }];
  const tl = { R1: [{ tile: { id: 'T1', visibleTo: 'household' } }], R2: [{ tile: { id: 'T2', visibleTo: 'admins' } }] };
  const R = new Alerts({ db: openDb(':memory:'), registry: { list: () => E, get: (id) => E.find((e) => e.id === id), getState: () => ({ value: true }) }, arbiter: { leases: () => [] }, panels: { tilesFor: (id) => tl[id] || [] }, now: () => t });
  R.tick();
  const rows = R.forRole('user');
  assert.strictEqual(rows.length, 1);
  assert.ok(/^[0-9a-f]{16}$/.test(rows[0].ref));
  const adminOnly = R.forRole('admin').find((r) => r.ref !== rows[0].ref);
  assert.strictEqual(R.ackRef('user', 'nope'), false);
  assert.strictEqual(R.ackRef('user', adminOnly.ref), false, 'a user cannot ack what only admins see');
  assert.strictEqual(R.ackRef('guest', rows[0].ref), false);
  assert.strictEqual(R.ackRef('user', rows[0].ref, 'app:test'), true);
  assert.deepStrictEqual(R.forRole('user'), []);
  assert.strictEqual(R.forRole('admin').length, 1);
  assert.ok(R.list({ all: true }).some((a) => a.hidden === 'acked'));
}

console.log('alerts-test: ok');
