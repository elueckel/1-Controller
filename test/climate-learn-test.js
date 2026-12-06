'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { zonedMs } = require('../lib/core/time');
const { Climate } = require('../lib/climate/climate');
const { createClimateRoutes } = require('../lib/climate/routes');
const { validateZone, levelAt, desired } = require('../lib/climate/zones');
const L = require('../lib/climate/learn');

const TZ = 'Europe/Berlin';
const MIN = 60000;
const HOUR = 3600000;

// ---- pure module ----
assert.deepStrictEqual([-9, -5, -0.1, 0, 4.9, 5, 9.9, 10, 30].map(L.band), [0, 1, 1, 2, 2, 3, 3, 4, 4], 'band edges -5/0/5/10');
assert.strictEqual(L.band(null), null);
assert.strictEqual(L.median([3, 1, 2]), 2);
assert.strictEqual(L.median([1, 2, 3, 4]), 2.5);
const ph = (band, rateKh, at = 1) => ({ at, band, rateKh, dT: 3, min: 60 });
assert.strictEqual(L.robustRate([ph(2, 2), ph(2, 2), ph(2, 2), ph(2, 2)], 2), null, 'fewer than 5 phases: no rate');
assert.strictEqual(L.robustRate([ph(2, 2), ph(2, 2), ph(2, 2), ph(2, 2), ph(2, 2)], null), null);
assert.strictEqual(L.robustRate([ph(2, 2), ph(2, 2.1), ph(2, 1.9), ph(2, 2), ph(2, 2)], 2).rateKh, 2);
// the outlier (5 K/h) is rejected, the rest decides
const out = L.robustRate([ph(1, 2), ph(1, 2.1), ph(1, 1.9), ph(1, 2), ph(1, 2.05), ph(1, 5)], 1);
assert.ok(Math.abs(out.rateKh - 2) < 0.06 && out.n === 6);
// neighbour pooling only when it reaches 5; two bands away never counts
assert.strictEqual(L.robustRate([ph(2, 2), ph(2, 2), ph(1, 2), ph(3, 2), ph(3, 2)], 2).n, 5);
assert.strictEqual(L.robustRate([ph(2, 2), ph(2, 2), ph(0, 2), ph(4, 2), ph(4, 2)], 2), null);
// lead: clamp to 0 when already warm, capped at leadMin, leadMin 0 gives 0 but keeps the learned value
assert.strictEqual(L.leadMin({ comfortC: 21, tempC: 18, rateKh: 2, capMin: 240 }).applied, 90);
assert.strictEqual(L.leadMin({ comfortC: 21, tempC: 22, rateKh: 2, capMin: 240 }).applied, 0);
assert.deepStrictEqual(L.leadMin({ comfortC: 21, tempC: 18, rateKh: 2, capMin: 60 }), { raw: 90, applied: 60 });
assert.deepStrictEqual(L.leadMin({ comfortC: 21, tempC: 18, rateKh: 2, capMin: 0 }), { raw: 90, applied: 0 });
assert.strictEqual(L.leadMin({ comfortC: 21, tempC: 18, rateKh: null, capMin: 60 }), null);
// newest 12 per band
let list = [];
for (let i = 0; i < 15; i++) list = L.addPhase(list, ph(2, 2, i));
list = L.addPhase(list, ph(1, 2, 100));
assert.strictEqual(list.filter((p) => p.band === 2).length, 12);
assert.strictEqual(Math.min(...list.filter((p) => p.band === 2).map((p) => p.at)), 3);
assert.strictEqual(list.filter((p) => p.band === 1).length, 1);

// phase tracker: start / end / aborts
const T0 = 1000 * HOUR;
const start = () => L.step(null, { now: T0, tc: 18, sp: 21, prevSp: 18, outdoorC: 3, disturbed: false }).open;
assert.ok(start(), 'a 3 K step with the room 3 K below starts a phase');
assert.strictEqual(L.step(null, { now: T0, tc: 17, sp: 18.8, prevSp: 18, outdoorC: 3 }).open, null, 'step under 1 K');
assert.strictEqual(L.step(null, { now: T0, tc: 20.5, sp: 21, prevSp: 18, outdoorC: 3 }).open, null, 'room within 1 K of the setpoint');
assert.strictEqual(L.step(null, { now: T0, tc: 18, sp: 21, prevSp: 18, outdoorC: 3, disturbed: true }).open, null, 'disturbed: no start');
assert.strictEqual(L.step(null, { now: T0, tc: null, sp: 21, prevSp: 18, outdoorC: 3 }).open, null);
const o = start();
const mid = L.step(o, { now: T0 + 30 * MIN, tc: 19.5, sp: 21, prevSp: 21, outdoorC: 3 });
assert.ok(mid.open && !mid.phase);
const end = L.step(o, { now: T0 + 70 * MIN, tc: 20.9, sp: 21, prevSp: 21, outdoorC: 3 });
assert.strictEqual(end.open, null);
assert.deepStrictEqual([end.phase.band, end.phase.min, end.phase.rateKh], [2, 70, 2.486]);
for (const [what, s] of [
  ['window / lease / pause (disturbed)', { now: T0 + 20 * MIN, tc: 19, sp: 21, disturbed: true }],
  ['setpoint change', { now: T0 + 20 * MIN, tc: 19, sp: 22, disturbed: false }],
  ['setpoint unavailable', { now: T0 + 20 * MIN, tc: 19, sp: null, disturbed: false }],
  ['8 h timeout', { now: T0 + 8 * HOUR + MIN, tc: 19, sp: 21, disturbed: false }],
]) assert.deepStrictEqual(L.step(o, { prevSp: 21, outdoorC: 3, ...s }), { open: null, phase: null }, what);
// sensor lost: kept for 15 min, then aborted
const lost1 = L.step(o, { now: T0 + 10 * MIN, tc: null, sp: 21, prevSp: 21 });
assert.ok(lost1.open && lost1.open.lostAt === T0 + 10 * MIN);
assert.ok(L.step(lost1.open, { now: T0 + 25 * MIN, tc: null, sp: 21, prevSp: 21 }).open);
assert.strictEqual(L.step(lost1.open, { now: T0 + 26 * MIN, tc: null, sp: 21, prevSp: 21 }).open, null);
// implausible results are dropped: too fast (>5 K/h), too slow (<0.05), too short, dT under 0.5 K, no outdoor value
const done = (o2, dtMin, tc) => L.step(o2, { now: o2.startMs + dtMin * MIN, tc, sp: o2.sp, prevSp: o2.sp, outdoorC: 3 });
assert.strictEqual(done({ startMs: T0, T0: 18, sp: 21, outdoorC: 3 }, 20, 20.9).phase, null, '8.7 K/h');
assert.strictEqual(done({ startMs: T0, T0: 18, sp: 21, outdoorC: 3 }, 10, 20.9).phase, null, 'under 15 min');
assert.strictEqual(done({ startMs: T0, T0: 20.6, sp: 21, outdoorC: 3 }, 120, 20.9).phase, null, 'dT under 0.5 K');
assert.strictEqual(done({ startMs: T0, T0: 18, sp: 21, outdoorC: null }, 70, 20.9).phase, null, 'no outdoor value at the start');
assert.ok(done({ startMs: T0, T0: 18, sp: 21, outdoorC: 3 }, 70, 20.9).phase);
// DST: durations are absolute; 2026-03-29 has 23 hours
{
  const prof = {};
  const z = { switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }] };
  const now = zonedMs({ year: 2026, month: 3, day: 28 }, 23 * 60, TZ);
  const r = levelAt(z, prof, now, TZ, '', 72 * MIN);
  assert.strictEqual(r.nextComfortMs, zonedMs({ year: 2026, month: 3, day: 29 }, 6 * 60, TZ));
  assert.strictEqual(r.nextComfortMs - now, 6 * HOUR, 'the spring-forward night is 6 h long, not 7');
  assert.strictEqual(r.nextMs, r.nextComfortMs - 72 * MIN, 'nextMs shifted, nextComfortMs plain');
  assert.strictEqual(levelAt({ switchPoints: [{ at: '22:00', level: 'eco' }] }, prof, now, TZ, '').nextComfortMs, null);
}

// ---- controller integration ----
const BASE = { name: 'Bath', switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }], leadMin: 120 };
function env() {
  const clock = { t: zonedMs({ year: 2026, month: 1, day: 12 }, 5 * 60 + 50, TZ) };
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
  const sent = [];
  const th = (name, sp, tc) => ({ deviceId: name, channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name, unit: '°C', value: sp, available: true, attrs: { minTemperature: 5, maxTemperature: 30, actualTemperature: tc } });
  const arbiter = new Arbiter({ db, bus, registry, getTimeZone: () => TZ, now: () => clock.t, send: async (e, t) => { sent.push(t.value); return { path: '/p' }; } });
  const outdoor = (v) => registry.sync('ecowitt', [{ deviceId: 'station', channelIndex: 0, field: 'outdoor.temperature', capability: 'temperature', unit: '°C', name: 'Outdoor', value: v, available: true }]);
  const set = (name, sp, tc) => registry.sync('hm', [th(name, sp, tc)]);
  set('H1', 18, 18); set('H2', 18, 18); outdoor(3);
  const mk = () => new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, publish: (i, o) => registry.sync('climate', i, o), now: () => clock.t });
  const climate = mk();
  const id = (n) => registry.idFor('hm', n, 0, 'setPointTemperature');
  climate.saveSettings({ inputs: { ...climate.settings().inputs, outdoorTemperature: registry.idFor('ecowitt', 'station', 0, 'outdoor.temperature') } });
  const save = (zid, extra = {}, dev = 'H1') => climate.zoneApi().save({ ...climate.validateZone({ ...BASE, setpointEntityIds: [id(dev)], ...extra }), id: zid });
  const at = (day, h, m) => { clock.t = zonedMs({ year: 2026, month: 1, day }, h * 60 + m, TZ); };
  const run = async (c = climate) => { c.tick(); await c.settle(); };
  const view = (zid = 'z1', c = climate) => c.zonesView().find((z) => z.id === zid);
  return { clock, db, climate, mk, save, set, outdoor, at, run, view, sent, bus, registry };
}

(async () => {
  // validation
  const e = env();
  assert.throws(() => e.climate.validateZone({ ...BASE, setpointEntityIds: [e.registry.idFor('hm', 'H1', 0, 'setPointTemperature')], learnLead: 'yes' }), /learnLead must be true or false/);
  assert.strictEqual(validateZone({ ...BASE, setpointEntityIds: [e.registry.idFor('hm', 'H1', 0, 'setPointTemperature')] }, e.climate).learnLead, false, 'default off');
  // a zone stored without the field keeps working (older zones)
  const plain = { setpoints: { comfort: 21, eco: 18, away: 16 }, switchPoints: BASE.switchPoints, leadMin: 60, windowDelayMin: 2, presenceTimeoutMin: 30, setpointEntityIds: [] };
  const dz = desired(plain, { nowMs: zonedMs({ year: 2026, month: 1, day: 12 }, 5 * 60 + 30, TZ), tz: TZ, region: '', profiles: {}, mode: 'comfort', setpoint: { available: true, value: 18, min: 5, max: 30 } });
  assert.strictEqual(dz.level, 'comfort', 'manual lead 60 min still applies without learnLead');

  e.save('z1', { learnLead: true });
  e.save('z2', { learnLead: false }, 'H2');
  // five mornings (Jan 12-16): 06:00 the HCU profile steps the setpoint 18 -> 21, the room warms by 2.5 K/h
  for (let day = 12; day <= 16; day++) {
    for (const n of ['H1', 'H2']) e.set(n, 18, 18);
    e.at(day, 5, 59); await e.run();
    for (let m = 0; m <= 70; m += 10) {
      e.at(day, 6, m);
      const tc = Math.min(18 + 2.5 * (m / 60), 21);
      e.set('H1', 21, tc); e.set('H2', 21, tc);
      await e.run();
    }
    e.at(day, 22, 0); e.set('H1', 18, 21); e.set('H2', 18, 21); await e.run();
  }
  const row = () => JSON.parse(JSON.stringify(require('../lib/core/db').getSetting(e.db, 'climate.learn', {})));
  assert.strictEqual(row().zones.z1.phases.length, 5, 'five phases stored');
  assert.ok(row().zones.z1.phases.every((p) => p.band === 2 && Math.abs(p.rateKh - 2.5) < 0.15));
  assert.ok(!/pass|secret|token|pin/i.test(JSON.stringify(Object.keys(row().zones.z1))));
  assert.strictEqual(e.sent.length, 0, 'DENY: dry run (enabled=false) sent no command while learning');

  // day 17, 04:40: room at 18 K. learned lead ~72 min -> comfort from 04:48; the manual 120 min zone is already in comfort
  e.at(17, 4, 40);
  for (const n of ['H1', 'H2']) e.set(n, 18, 18);
  await e.run();
  const v1 = e.view('z1');
  const v2 = e.view('z2');
  assert.strictEqual(v1.level, 'eco', 'learned lead: not yet');
  assert.strictEqual(v2.level, 'comfort', 'learnLead=false uses the manual 120 min even with phases');
  assert.deepStrictEqual([v1.lead.source, v1.lead.n, v1.lead.need, v1.lead.band, v1.lead.capMin], ['learned', 5, 5, 2, 120]);
  assert.ok(v1.lead.min >= 70 && v1.lead.min <= 76 && Math.abs(v1.lead.rateKh - 2.5) < 0.15);
  assert.strictEqual(v2.lead.source, 'manual');
  assert.strictEqual(v2.lead.min, 120);
  assert.ok(v2.lead.learnedMin > 0, 'the learned value is shown for a zone that does not use it');
  assert.strictEqual(row().zones.z1.latch, null, 'no latch before pre-heating');
  e.at(17, 4, 50); await e.run();
  assert.strictEqual(e.view('z1').level, 'comfort', 'comfort starts at 06:00 minus the learned lead');
  assert.ok(row().zones.z1.latch && row().zones.z1.latch.forMs === zonedMs({ year: 2026, month: 1, day: 17 }, 6 * 60, TZ), 'latch persisted when pre-heating starts');
  // the room warms up: L shrinks to ~12 min, the latch keeps comfort
  e.at(17, 5, 10); e.set('H1', 21, 20.5); await e.run();
  assert.strictEqual(e.view('z1').level, 'comfort', 'latch: no flapping back to eco while the room warms');
  const c2 = e.mk();
  assert.strictEqual(c2.zonesView().find((z) => z.id === 'z1').level, null, 'a new instance has not ticked yet');
  await e.run(c2);
  assert.strictEqual(e.view('z1', c2).level, 'comfort', 'restart: latch persisted');
  assert.strictEqual(e.view('z1', c2).lead.n, 5, 'restart: phases persisted');
  // without the latch the same moment would be eco (proves the latch is what holds it)
  const saved = row();
  const dbm = require('../lib/core/db');
  dbm.setSetting(e.db, 'climate.learn', { zones: { ...saved.zones, z1: { ...saved.zones.z1, latch: null } } });
  const c3 = e.mk();
  await e.run(c3);
  assert.strictEqual(e.view('z1', c3).level, 'eco', 'without the latch the shrunken lead would flip back to eco');
  dbm.setSetting(e.db, 'climate.learn', saved);
  assert.ok(row().zones.z1.latch);
  e.at(17, 6, 5); await e.run();
  assert.strictEqual(row().zones.z1.latch, null, 'latch cleared once the comfort switch has passed');
  assert.strictEqual(e.sent.length, 0, 'DENY: dry run sent no command while pre-heating');

  // leadMin 0: learned value shown, not applied
  e.save('z1', { learnLead: true, leadMin: 0 });
  e.at(18, 4, 40); for (const n of ['H1', 'H2']) e.set(n, 18, 18); await e.run();
  const v0 = e.view('z1');
  assert.strictEqual(v0.lead.min, 0); assert.ok(v0.lead.learnedMin > 60 && v0.lead.capMin === 0);
  assert.strictEqual(v0.level, 'eco');
  e.save('z1', { learnLead: true });

  // no outdoor value: no phase stored, hint flag
  const e2 = env();
  e2.save('z1', { learnLead: true });
  e2.outdoor(null);
  e2.registry.sync('ecowitt', [{ deviceId: 'station', channelIndex: 0, field: 'outdoor.temperature', capability: 'temperature', unit: '°C', name: 'Outdoor', value: null, available: false }]);
  e2.at(12, 5, 59); await e2.run();
  for (let m = 0; m <= 70; m += 10) { e2.at(12, 6, m); e2.set('H1', 21, Math.min(18 + 2.5 * m / 60, 21)); await e2.run(); }
  assert.deepStrictEqual(require('../lib/core/db').getSetting(e2.db, 'climate.learn', { zones: {} }).zones, {}, 'no outdoor temperature: nothing stored');
  assert.strictEqual(e2.view('z1').lead.needOutdoor, true);
  // a window open during the heat-up disturbs it: no phase
  const e3 = env();
  e3.registry.sync('hm', [{ deviceId: 'W', channelIndex: 1, field: 'windowState', capability: 'contact', name: 'W', unit: '', value: 'OPEN', available: true }]);
  e3.save('z1', { learnLead: true, windowEntityIds: [e3.registry.idFor('hm', 'W', 1, 'windowState')] });
  e3.at(12, 5, 59); await e3.run();
  for (let m = 0; m <= 70; m += 10) { e3.at(12, 6, m); e3.set('H1', 21, Math.min(18 + 2.5 * m / 60, 21)); await e3.run(); }
  assert.strictEqual(require('../lib/core/db').getSetting(e3.db, 'climate.learn', { zones: {} }).zones.z1, undefined, 'open window: no phase');

  // routes: reset
  const handler = createClimateRoutes({ climate: e.climate });
  const call = async (method, url) => {
    const o = {};
    o.handled = await handler({ method }, { writeHead() {}, end() {} }, { url, rawBody: '', json: (d, s = 200) => { o.status = s; o.json = d; } });
    return o;
  };
  const before = JSON.stringify(row().zones.z2 || null);
  dbm.setSetting(e.db, 'climate.learn', { zones: { z1: { phases: [ph(2, 2.5)], latch: null }, z2: { phases: [ph(2, 2.5), ph(2, 2.6)], latch: null } } });
  const keep = JSON.stringify(row());
  assert.strictEqual((await call('POST', '/api/v1/climate/zones/nope/learn/reset')).status, 404, 'DENY: unknown zone');
  assert.strictEqual(JSON.stringify(row()), keep, 'unknown zone changed nothing');
  const g = await call('GET', '/api/v1/climate/zones/z1/learn/reset');
  assert.ok(g.handled !== true || g.status === 404 || g.status === 405, 'DENY: GET does not reset');
  assert.strictEqual(row().zones.z1.phases.length, 1, 'GET did not reset');
  assert.strictEqual((await call('POST', '/api/v1/climate/zones/z1/learn/reset')).status, 200);
  assert.strictEqual(row().zones.z1, undefined, 'z1 reset');
  assert.strictEqual(row().zones.z2.phases.length, 2, 'other zone untouched');
  // zone delete drops its entry
  e.climate.zoneApi().delete('z2');
  assert.strictEqual(row().zones.z2, undefined, 'zone delete cleans up');
  void before; void setSetting;

  console.log('climate-learn: ok');
})().catch((err) => { console.error(err); process.exit(1); });
