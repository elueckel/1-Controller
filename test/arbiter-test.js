'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter, ArbiterError } = require('../lib/core/arbiter');
const { hhmm } = require('../lib/core/time');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const T0 = Date.UTC(2026, 10, 21, 10, 0);
const TZ = 'Europe/Berlin';

const items = extractEntities(systemState());
function setup(db = openDb(':memory:')) {
  const clock = { t: T0 };
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const items = extractEntities(systemState());
  registry.sync('hm', items);
  const calls = [];
  const ctl = { fail: false };
  const send = async (e, t) => {
    calls.push({ deviceId: e.deviceId, target: t });
    if (ctl.fail) throw new Error('HCU not connected');
    return { path: '/p' };
  };
  const capture = [];
  const arbiter = new Arbiter({ db, bus, registry, send, getTimeZone: () => TZ, now: () => clock.t, capture: (x) => capture.push(x) });
  const id = (deviceId, field) => registry.list().find((e) => e.deviceId === deviceId && (!field || e.field === field)).id;
  // simulate a device report: re-sync one item with a new value
  const report = (deviceId, value, attrs) => {
    const it = items.find((i) => i.deviceId === deviceId && ['switch', 'dimmer', 'shutter'].includes(i.capability));
    registry.sync('hm', [{ ...it, value, attrs: attrs || it.attrs }]);
  };
  const events = { lease: [], logged: [] };
  bus.on('lease.changed', (e) => events.lease.push(e));
  bus.on('command.logged', (e) => events.logged.push(e));
  return { db, clock, bus, registry, arbiter, calls, ctl, capture, id, report, events };
}
const status = (a, id) => a.history({ entityId: id })[0].status;

(async () => {
  // 1: own command is echoed, no lease
  let c = setup();
  let lamp = c.id('LAMP');
  let r = await c.arbiter.command({ entityId: lamp, value: true, source: 'rule' });
  assert.strictEqual(r.status, 'acked');
  c.clock.t += 400;
  c.report('LAMP', true);
  let h = c.arbiter.history({ entityId: lamp })[0];
  assert.strictEqual(h.status, 'echoed');
  assert.strictEqual(h.echoMs, 400);
  assert.deepStrictEqual(c.arbiter.leases(), []);

  // 2: unsolicited change = manual, default hold is 120 minutes
  c.report('LAMP', false);
  let l = c.arbiter.getLease(lamp);
  assert.strictEqual(l.source, 'manual');
  assert.strictEqual(l.actor, 'device');
  assert.strictEqual(l.until, c.clock.t + 120 * 60000);
  assert.strictEqual(status(c.arbiter, lamp), 'manual');
  const c2 = setup();
  c2.arbiter.setSettings({ manualHold: { mode: 'end_of_day' } });
  c2.report('LAMP', true);
  assert.strictEqual(c2.arbiter.getLease(c2.id('LAMP')).until, Date.UTC(2026, 10, 21, 23, 0) - 1);

  // 3: a rule is skipped
  const n = c.calls.length;
  r = await c.arbiter.command({ entityId: lamp, value: true, source: 'rule' });
  assert.strictEqual(r.status, 'skipped');
  assert.strictEqual(r.reason, `skipped: manual override by device until ${hhmm(l.until, TZ)}`);
  assert.strictEqual(c.calls.length, n);

  // 4: overrides
  assert.strictEqual((await c.arbiter.command({ entityId: lamp, value: true, source: 'rule', respectOverride: false })).status, 'acked');
  assert.strictEqual((await c.arbiter.command({ entityId: lamp, value: false, source: 'rule', priority: 101 })).status, 'acked');

  // 5: manual command replaces the lease
  r = await c.arbiter.command({ entityId: lamp, value: true });
  assert.strictEqual(r.status, 'acked');
  assert.strictEqual(c.arbiter.getLease(lamp).actor, 'admin');

  // 5b: holdUntil sets the lease end (manual only); bounds and non-integers throw
  c = setup();
  lamp = c.id('LAMP');
  const until = c.clock.t + 3 * 3600000;
  await c.arbiter.command({ entityId: lamp, value: true, holdUntil: until });
  assert.strictEqual(c.arbiter.getLease(lamp).until, until);
  for (const bad of [c.clock.t - 1, c.clock.t + 31 * 86400000 + 1, 1.5, '5', null, NaN]) {
    await assert.rejects(c.arbiter.command({ entityId: lamp, value: false, holdUntil: bad }), ArbiterError, `holdUntil ${bad}`);
  }
  c = setup();
  lamp = c.id('LAMP');
  await c.arbiter.command({ entityId: lamp, value: true, source: 'rule', holdUntil: c.clock.t + 3600000 });
  assert.strictEqual(c.arbiter.getLease(lamp), null, 'non-manual source creates no lease');

  // 6: shutter movement
  const sh = c.id('SHUTTER');
  await c.arbiter.command({ entityId: sh, value: 1, source: 'rule' });
  c.report('SHUTTER', 0.6);
  assert.strictEqual(c.arbiter.getLease(sh), null);
  c.report('SHUTTER', 1);
  assert.strictEqual(status(c.arbiter, sh), 'echoed');
  await c.arbiter.command({ entityId: sh, value: 0.8, source: 'rule' });
  c.report('SHUTTER', 0.1);
  assert.strictEqual(c.arbiter.getLease(sh).actor, 'device');

  // 7: failed send, next change is manual
  c = setup();
  lamp = c.id('LAMP');
  c.ctl.fail = true;
  r = await c.arbiter.command({ entityId: lamp, value: true, source: 'rule' });
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(status(c.arbiter, lamp), 'failed');
  c.report('LAMP', true);
  assert.strictEqual(c.arbiter.getLease(lamp).actor, 'device');

  // 8: no echo -> unconfirmed
  c = setup();
  lamp = c.id('LAMP');
  await c.arbiter.command({ entityId: lamp, value: true, source: 'rule' });
  c.clock.t += 16000;
  c.arbiter.sweep();
  assert.strictEqual(status(c.arbiter, lamp), 'unconfirmed');

  // 8b: a command dropped by a later command's echo is finalised as superseded, never left pending
  c = setup();
  const sp = c.id('H1');
  const setRep = (v) => { const it = items.find((i) => i.deviceId === 'H1' && i.capability === 'setpoint'); c.registry.sync('hm', [{ ...it, value: v }]); };
  const ra = await c.arbiter.command({ entityId: sp, value: 22, source: 'rule' });
  const rb = await c.arbiter.command({ entityId: sp, value: 23, source: 'rule' });
  setRep(23);
  const rows = c.arbiter.history({ entityId: sp });
  assert.strictEqual(rows.find((r) => r.id === ra.correlationId || r.correlationId === ra.correlationId).status, 'superseded');
  assert.strictEqual(rows.find((r) => r.id === rb.correlationId || r.correlationId === rb.correlationId).status, 'echoed');
  assert.ok(!rows.some((r) => r.status === 'pending'));

  // 9: detectManual off
  c = setup();
  c.arbiter.setSettings({ detectManual: false });
  c.report('LAMP', true);
  assert.deepStrictEqual(c.arbiter.leases(), []);

  // 10: lease expiry
  c = setup();
  lamp = c.id('LAMP');
  c.report('LAMP', true);
  assert.strictEqual(c.arbiter.leases().length, 1);
  c.events.lease.length = 0;
  c.clock.t += 121 * 60000;
  c.arbiter.sweep();
  assert.deepStrictEqual(c.arbiter.leases(), []);
  assert.deepStrictEqual(c.events.lease, [{ entityId: lamp, lease: null }]);

  // 11: leases survive a new instance
  c.report('LAMP', false);
  const again = new Arbiter({ db: c.db, bus: new EventEmitter(), registry: c.registry, send: async () => ({}), now: () => c.clock.t });
  assert.strictEqual(again.getLease(lamp).actor, 'device');

  // 12: validation
  const bad = (a) => assert.rejects(c.arbiter.command(a), (e) => e instanceof ArbiterError && e.httpStatus === 400);
  await bad({ entityId: 'nope', value: true });
  await bad({ entityId: lamp, value: 'on' });
  await bad({ entityId: c.id('DIMMER'), value: 1.5 });
  await bad({ entityId: c.id('DIMMER'), value: 0.5, tilt: 0.5 });
  await bad({ entityId: lamp, value: true, source: 'x' });
  await bad({ entityId: c.id('LOCK'), value: true });
  await bad({ entityId: c.id('LOCK'), value: 'OPEN' });
  await bad({ entityId: c.id('H1'), value: 40 });
  await bad({ entityId: c.id('HUE'), value: 0.5, hue: 400 });
  await bad({ entityId: c.id('HUE'), value: 0.5, hue: 10, colorTemperature: 3000 });

  // 12a: OPEN (pull the latch) only with latch:true from a manual command on a lock
  {
    const lk = c.id('LOCK');
    await bad({ entityId: lk, value: 'OPEN', latch: true, source: 'rule' });
    await bad({ entityId: lk, value: 'OPEN', latch: true, source: 'api' });
    await bad({ entityId: lk, value: 'UNLOCKED', latch: true });
    await bad({ entityId: lk, value: 'OPEN', latch: 'yes' });
    await bad({ entityId: lk, value: 'OPEN', latch: false });
    await bad({ entityId: lamp, value: true, latch: true });
    await bad({ entityId: lamp, value: 'OPEN', latch: true });
    const n0 = c.calls.length;
    await c.arbiter.command({ entityId: lk, value: 'OPEN', latch: true, source: 'manual', actor: 'Anna' });
    assert.strictEqual(c.calls.length, n0 + 1);
    assert.deepStrictEqual(c.calls[n0].target, { value: 'OPEN' }, 'latch itself is not part of the target');
  }

  // 12b: setpoint echo, no lease for unexplained setpoint, lease for unexplained lock
  c = setup();
  const h1 = c.id('H1');
  const setReport = (deviceId, value) => { const it = items.find((i) => i.deviceId === deviceId && ['setpoint', 'lock'].includes(i.capability)); c.registry.sync('hm', [{ ...it, value }]); };
  await c.arbiter.command({ entityId: h1, value: 22, source: 'rule' });
  setReport('H1', 22);
  assert.strictEqual(status(c.arbiter, h1), 'echoed');
  setReport('H1', 18);
  assert.deepStrictEqual(c.arbiter.leases(), []);
  setReport('LOCK', 'UNLOCKED');
  assert.strictEqual(c.arbiter.getLease(c.id('LOCK')).actor, 'device');

  // 13: capture order
  c = setup();
  lamp = c.id('LAMP');
  await c.arbiter.command({ entityId: lamp, value: true, source: 'rule' });
  c.report('LAMP', true);
  assert.deepStrictEqual(c.capture.map((x) => x.kind).filter((k) => k !== 'state'), ['cmd', 'ack', 'echo']);

  // F6: HCU outage -> unavailable, a change during the outage is no manual lease, a rule is not skipped
  c = setup();
  lamp = c.id('LAMP');
  const seen = [];
  c.bus.on('state.changed', (s) => seen.push(s));
  c.registry.markUnavailable('hm');
  assert.strictEqual(c.registry.getState(lamp).available, false);
  assert.ok(seen.every((s) => s.available === false));
  c.report('LAMP', !c.registry.getState(lamp).value); // changed while away, value comes back with the resync
  assert.strictEqual(c.registry.getState(lamp).available, true);
  assert.deepStrictEqual(c.arbiter.leases(), []);
  r = await c.arbiter.command({ entityId: lamp, value: true, source: 'rule' });
  assert.notStrictEqual(r.status, 'skipped');

  // F10: correlationId validation, no ghost pending, a throwing listener does not break the others
  c = setup();
  lamp = c.id('LAMP');
  await c.arbiter.command({ entityId: lamp, value: true, source: 'rule', correlationId: 'abc-1' });
  for (const bad of ['abc-1', {}, 'x y', 'a'.repeat(65), 5]) {
    await assert.rejects(c.arbiter.command({ entityId: lamp, value: false, source: 'rule', correlationId: bad }), (err) => err instanceof ArbiterError && err.httpStatus === 400);
  }
  assert.strictEqual(c.arbiter.pending.get(lamp).length, 1);
  const origInsert = c.arbiter._insert.bind(c.arbiter);
  c.arbiter._insert = () => { throw new Error('SQLITE_FULL'); };
  await assert.rejects(c.arbiter.command({ entityId: lamp, value: false, source: 'rule' }), /SQLITE_FULL/);
  assert.strictEqual(c.arbiter.pending.get(lamp).length, 1);
  c.arbiter._insert = origInsert;
  c.arbiter.log = () => {};
  c.arbiter._onState = () => { throw new Error('SQLITE_FULL'); };
  let other = 0;
  c.bus.on('state.changed', () => other++);
  c.report('LAMP', !c.registry.getState(lamp).value);
  assert.strictEqual(other, 1);

  // H3: transitionMs is validated, only for switch/dimmer/colour, lands in the target and widens the echo window
  c = setup();
  lamp = c.id('LAMP');
  for (const bad of [-1, 1.5, '500', 60001, null]) {
    await assert.rejects(c.arbiter.command({ entityId: lamp, value: true, source: 'rule', transitionMs: bad }), (err) => err instanceof ArbiterError && /transitionMs/.test(err.message), `transitionMs ${bad}`);
  }
  await assert.rejects(c.arbiter.command({ entityId: c.id('SHUTTER'), value: 0.5, source: 'rule', transitionMs: 500 }), (err) => err instanceof ArbiterError && /transitionMs/.test(err.message));
  assert.strictEqual(c.calls.length, 0, 'rejected before anything was sent');
  await c.arbiter.command({ entityId: lamp, value: true, source: 'rule', transitionMs: 2000 });
  assert.strictEqual(c.calls[0].target.transitionMs, 2000);
  const pend = c.arbiter.pending.get(lamp)[0];
  assert.strictEqual(pend.until - pend.sentAt, 15000 + 2000, 'echo window widened by the fade time');

  // source lighting (outdoor lighting controller): accepted, priority 50 like rules
  await c.arbiter.command({ entityId: lamp, value: false, source: 'lighting', actor: 'lighting:a' });
  assert.strictEqual(c.arbiter.history({ entityId: lamp })[0].priority, 50);
  assert.strictEqual(c.arbiter.history({ entityId: lamp })[0].source, 'lighting');

  // S1: Hue scene (capability scene). Value 'active' only, never a lease of its own, members explained by {any:true} pendings,
  // recall refused while a member lamp holds a manual lease
  c = setup();
  lamp = c.id('LAMP');
  const dim = c.id('DIMMER');
  c.registry.sync('hue', [{ deviceId: 'SC1', channelIndex: 0, field: 'scene', capability: 'scene', name: 'Abend (Hof)', value: 'inactive', available: true, attrs: {} }]);
  const scene = c.registry.idFor('hue', 'SC1', 0, 'scene');
  const setScene = (v) => c.registry.sync('hue', [{ deviceId: 'SC1', channelIndex: 0, field: 'scene', capability: 'scene', name: 'Abend (Hof)', value: v, available: true, attrs: {} }]);
  c.arbiter.expandEcho = (e) => (e.capability === 'scene' ? [lamp, dim, 'gone'] : []);
  for (const bad of [true, 1, 'inactive', undefined]) await assert.rejects(c.arbiter.command({ entityId: scene, value: bad, source: 'rule' }), (err) => err instanceof ArbiterError && /active/.test(err.message), `scene value ${bad}`);
  await assert.rejects(c.arbiter.command({ entityId: scene, value: 'active', source: 'rule', hue: 5 }), /no colour/);
  assert.strictEqual(c.calls.length, 0);
  r = await c.arbiter.command({ entityId: scene, value: 'active', source: 'lighting', transitionMs: 3000 });
  assert.strictEqual(r.status, 'acked');
  assert.deepStrictEqual(c.calls[0].target, { value: 'active', transitionMs: 3000 });
  assert.strictEqual(c.arbiter.pending.get(lamp).filter((x) => x.any).length, 1);
  assert.strictEqual(c.arbiter.pending.get(lamp)[0].until - c.clock.t, 15000 + 3000);
  c.clock.t += 500;
  setScene('active');
  assert.strictEqual(status(c.arbiter, scene), 'echoed');
  c.report('LAMP', true); // member changes inside the window: explained, no lease
  c.report('DIMMER', 0.4);
  assert.deepStrictEqual(c.arbiter.leases(), [], 'member changes inside the recall window create no lease');
  assert.strictEqual(c.db.prepare("SELECT COUNT(*) AS n FROM command_log WHERE status = 'manual'").get().n, 0);
  setScene('inactive'); // scene state flipping never takes a lease either
  assert.deepStrictEqual(c.arbiter.leases(), []);
  c.clock.t += 40000; // window over: the same change counts as manual again
  c.report('LAMP', false);
  assert.strictEqual(c.arbiter.getLease(lamp).source, 'manual');
  // deny: the lamp now holds a lease, so the recall is refused with no send
  const sent = c.calls.length;
  r = await c.arbiter.command({ entityId: scene, value: 'active', source: 'rule' });
  assert.strictEqual(r.status, 'skipped');
  assert.match(r.reason, /^skipped: manual override on /);
  assert.strictEqual(c.calls.length, sent, 'refused recall sends nothing');
  assert.strictEqual(c.arbiter.pending.get(scene), undefined);
  assert.ok(!(c.arbiter.pending.get(dim) || []).some((x) => x.correlationId === r.correlationId), 'a refused recall leaves no pending on the other members');
  r = await c.arbiter.command({ entityId: scene, value: 'active', source: 'lighting', respectOverride: false });
  assert.strictEqual(r.status, 'acked', 'only an explicit respectOverride:false passes a lease');
  c.arbiter.release(lamp);
  // a failing send removes the member pendings again
  c.ctl.fail = true;
  r = await c.arbiter.command({ entityId: scene, value: 'active', source: 'rule' });
  assert.strictEqual(r.status, 'failed');
  assert.ok(!(c.arbiter.pending.get(dim) || []).some((x) => x.any && x.correlationId === r.correlationId));
  c.ctl.fail = false;

  // source manager (energy manager): accepted with priority 30; a manual lease overrides it
  r = await c.arbiter.command({ entityId: lamp, value: true, source: 'manager', actor: 'manager:a' });
  assert.notStrictEqual(r.status, 'skipped');
  assert.deepStrictEqual([c.arbiter.history({ entityId: lamp })[0].source, c.arbiter.history({ entityId: lamp })[0].priority], ['manager', 30]);
  await c.arbiter.command({ entityId: lamp, value: false, source: 'manual', actor: 'anna' });
  const before = c.calls.length;
  r = await c.arbiter.command({ entityId: lamp, value: true, source: 'manager' });
  assert.deepStrictEqual([r.status, c.calls.length], ['skipped', before]);

  // effect/gradient: only Hue colour lamps, only from rule/scene, only the known shape
  c = setup();
  c.registry.sync('hue', [{ deviceId: 'L-FX', channelIndex: 0, field: 'light', capability: 'colour', name: 'FX', value: 0.5, attrs: { colorSupported: true }, available: true }]);
  const fx = c.id('L-FX');
  const effect = { name: 'sparkle', xy: [0.4, 0.4], mirek: 300, speed: 0.5 };
  const gradient = { points: [[0.1, 0.2], [0.3, 0.4]], mode: 'interpolated_palette' };
  const hmColour = c.registry.list().find((e) => e.connector === 'hm' && e.capability === 'colour') || c.registry.list().find((e) => e.connector === 'hm' && e.capability === 'dimmer');
  const sentBefore = c.calls.length;
  for (const bad of [
    { entityId: hmColour.id, effect }, { source: 'manual', effect }, { source: 'ai', effect },
    { effect: { name: 'Sparkle!' } }, { effect: { ...effect, extra: 1 } }, { effect: { name: 'sparkle', xy: [2, 0] } },
    { gradient: { points: [[0.1, 0.1]] } }, { gradient: { points: Array(6).fill([0.1, 0.1]) } }, { gradient: { ...gradient, mode: 'Bad Mode' } },
  ]) await assert.rejects(c.arbiter.command({ entityId: fx, value: 1, source: 'rule', ...bad }), (e) => e instanceof ArbiterError && e.httpStatus === 400, JSON.stringify(bad));
  assert.strictEqual(c.calls.length, sentBefore);
  await c.arbiter.command({ entityId: fx, value: 1, source: 'rule', effect, gradient });
  assert.deepStrictEqual([c.calls.at(-1).target.effect, c.calls.at(-1).target.gradient], [effect, gradient]);

  // stop (Shelly shutters only): supersedes the running move, ends 'acked' and is never unconfirmed
  c = setup();
  c.registry.sync('shelly', [{ deviceId: 'RO', channelIndex: 0, field: 'shutterLevel', capability: 'shutter', name: 'Blind', value: 0, attrs: {}, available: true },
    { deviceId: 'SW', channelIndex: 0, field: 'output', capability: 'switch', name: 'Plug', value: false }]);
  const ro = c.id('RO');
  const move = await c.arbiter.command({ entityId: ro, value: 1, source: 'rule' });
  c.ctl.fail = true;
  r = await c.arbiter.command({ entityId: ro, stop: true });
  assert.strictEqual(r.status, 'failed');
  assert.strictEqual(c.arbiter.history({ entityId: ro }).find((x) => x.correlationId === move.correlationId).status, 'acked', 'a failed stop supersedes nothing');
  assert.strictEqual(c.arbiter.getLease(ro), null);
  c.ctl.fail = false;
  r = await c.arbiter.command({ entityId: ro, stop: true });
  assert.strictEqual(r.status, 'acked');
  assert.deepStrictEqual(c.calls.at(-1).target, { stop: true });
  assert.strictEqual(c.arbiter.getLease(ro).source, 'manual', 'a human stop takes the hold');
  c.registry.sync('shelly', [{ deviceId: 'RO', channelIndex: 0, field: 'shutterLevel', capability: 'shutter', name: 'Blind', value: 0.4, attrs: {}, available: true }]);
  c.clock.t += 200000;
  c.arbiter.sweep();
  const of = (cid) => c.arbiter.history({ entityId: ro }).find((x) => x.correlationId === cid).status;
  assert.deepStrictEqual([of(move.correlationId), of(r.correlationId)], ['superseded', 'acked']);
  assert.strictEqual(c.arbiter.pending.get(ro), undefined);
  const sentStop = c.calls.length;
  for (const bad of [{ entityId: c.id('SHUTTER'), stop: true }, { entityId: c.id('SW'), stop: true }, { entityId: ro, stop: 'yes' }, { entityId: ro, stop: false }, { entityId: ro, stop: true, value: 0.5 }, { entityId: ro, stop: true, tilt: 0.5 }]) {
    await assert.rejects(c.arbiter.command(bad), ArbiterError, JSON.stringify(bad));
  }
  assert.strictEqual(c.calls.length, sentStop);

  console.log('arbiter-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
