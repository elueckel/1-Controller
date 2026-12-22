'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Calendar } = require('../lib/core/calendar');
const { zonedMs, hhmm } = require('../lib/core/time');
const { levelAt, coldBoost, desired, validateZone, effectiveLeadMs } = require('../lib/climate/zones');

const TZ = 'Europe/Berlin';
const at = (y, mo, d, h, mi) => zonedMs({ year: y, month: mo, day: d }, h * 60 + mi, TZ);
const zone = (o = {}) => ({
  setpoints: { comfort: 21, eco: 18, away: 16 }, switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }],
  leadMin: 0, coldBoost: null, summerLockout: true, windowEntityIds: [], windowDelayMin: 2, presenceTimeoutMin: 30, mode: null, ...o,
});

// switch points: across midnight, the previous day's last point still holds
let r = levelAt(zone(), {}, at(2026, 6, 10, 3, 0), TZ, '');
assert.strictEqual(r.level, 'eco');
assert.strictEqual(r.sinceMs, at(2026, 6, 9, 22, 0));
assert.strictEqual(r.nextMs, at(2026, 6, 10, 6, 0));
r = levelAt(zone(), {}, at(2026, 6, 10, 7, 0), TZ, '');
assert.strictEqual(r.level, 'comfort');
assert.strictEqual(levelAt(zone({ switchPoints: [] }), {}, at(2026, 6, 10, 7, 0), TZ, '').level, 'comfort', 'no switch points = comfort');

// DST: the spring-forward night is an hour short, the fall-back night an hour long
const night = zone();
r = levelAt(night, {}, at(2026, 3, 29, 5, 0), TZ, '');
assert.strictEqual(r.level, 'eco');
assert.strictEqual(r.nextMs - r.sinceMs, 7 * 3600000);
assert.strictEqual(levelAt(night, {}, at(2026, 3, 29, 6, 30), TZ, '').level, 'comfort');
r = levelAt(night, {}, at(2026, 10, 25, 5, 0), TZ, '');
assert.strictEqual(r.nextMs - r.sinceMs, 9 * 3600000);
assert.strictEqual(hhmm(r.nextMs, TZ), '06:00');

// weekdays and holidays (Friday 2026-12-25 is a holiday and counts as Sunday)
const week = zone({ switchPoints: [{ at: '06:00', level: 'comfort', days: [1, 2, 3, 4, 5] }, { at: '08:00', level: 'comfort', days: [0, 6] }, { at: '22:00', level: 'eco' }] });
assert.strictEqual(levelAt(week, {}, at(2026, 12, 25, 7, 0), TZ, 'DE-HE').level, 'eco', 'holiday = Sunday: comfort only from 08:00');
assert.strictEqual(levelAt(week, {}, at(2026, 12, 25, 7, 0), TZ, '').level, 'comfort', 'holidays off: a plain Friday');
assert.strictEqual(levelAt(week, {}, at(2026, 12, 25, 9, 0), TZ, 'DE-HE').level, 'comfort');

// time profiles (a profile that is not daily is ignored)
const profs = { p1: { id: 'p1', mode: 'daily', at: '05:30' }, p2: { id: 'p2', mode: 'interval' } };
const viaProfile = zone({ switchPoints: [{ profileId: 'p1', level: 'comfort' }, { profileId: 'p2', level: 'eco' }, { at: '22:00', level: 'eco' }] });
assert.strictEqual(levelAt(viaProfile, profs, at(2026, 6, 10, 5, 45), TZ, '').level, 'comfort');
assert.strictEqual(levelAt(viaProfile, profs, at(2026, 6, 10, 5, 15), TZ, '').level, 'eco');

// lead time: comfort only, longer when cold
const lead = zone({ leadMin: 60, coldBoost: { refC: 5, kPerK: 0.1, maxK: 1 } });
assert.strictEqual(levelAt(lead, {}, at(2026, 6, 10, 5, 10), TZ, '', 3600000).level, 'comfort', 'comfort starts 60 min early');
assert.strictEqual(levelAt(lead, {}, at(2026, 6, 10, 4, 50), TZ, '', 3600000).level, 'eco');
assert.strictEqual(levelAt(lead, {}, at(2026, 6, 10, 21, 30), TZ, '', 3600000).level, 'comfort', 'eco is never shifted');
assert.strictEqual(levelAt(lead, {}, at(2026, 6, 10, 21, 50), TZ, '', 3600000).level, 'comfort', 'eco switch is not early either');
assert.strictEqual(levelAt(lead, {}, at(2026, 6, 10, 22, 10), TZ, '', 3600000).level, 'eco');
assert.strictEqual(effectiveLeadMs(lead, 0), 3600000);
assert.strictEqual(effectiveLeadMs(lead, 1), 7200000, 'cold at most doubles it');
assert.strictEqual(effectiveLeadMs(lead, 0.5), 5400000);

// cold boost: clamped, 0 without a forecast value
const cb = { refC: 5, kPerK: 0.1, maxK: 1 };
assert.ok(Math.abs(coldBoost(cb, 0) - 0.5) < 1e-9);
assert.strictEqual(coldBoost(cb, -20), 1);
assert.strictEqual(coldBoost(cb, 12), 0);
assert.strictEqual(coldBoost(cb, null), 0);
assert.strictEqual(coldBoost(cb, NaN), 0);
assert.strictEqual(coldBoost(null, -5), 0);

// decision: every precedence step and its reason
const NOW = at(2026, 1, 12, 10, 50); // a Monday, 10:50
const base = () => ({
  nowMs: NOW, tz: TZ, region: '', profiles: {}, mode: 'comfort', setpoint: { available: true, value: 21, min: 5, max: 30 },
  lease: null, pause: null, summerMode: false, outdoorC: 3, windowOpenSinceMs: null, presenceAbsentSinceMs: null, fminC: null,
});
const D = (z, c) => desired(z, { ...base(), ...c });
let d = D(zone(), { setpoint: { available: false } });
assert.deepStrictEqual([d.target, d.status], [null, 'unavailable']);
d = D(zone(), { lease: { actor: 'Anna', until: at(2026, 1, 12, 14, 30) }, setpoint: { available: true, value: 23, min: 5, max: 30 }, pause: { ruleName: 'x', sinceMs: NOW }, summerMode: true });
assert.deepStrictEqual([d.target, d.status, d.reason], [null, 'manual', 'Manual 23 °C by Anna until 14:30'], 'manual beats everything below');
d = D(zone(), { pause: { ruleName: 'Sun on winter garden', sinceMs: at(2026, 1, 12, 12, 10) }, summerMode: true });
assert.deepStrictEqual([d.target, d.status, d.reason], [18, 'paused', 'Paused by rule “Sun on winter garden” since 12:10'], 'pause beats summer lockout');
d = D(zone(), { summerMode: true, outdoorC: 27, windowOpenSinceMs: NOW - 600000 });
assert.deepStrictEqual([d.target, d.status, d.reason], [5, 'summer', 'Summer lockout: outdoor 27 °C']);
d = D(zone({ summerLockout: false }), { summerMode: true, windowOpenSinceMs: at(2026, 1, 12, 10, 42) });
assert.deepStrictEqual([d.target, d.status, d.reason], [18, 'window', 'Eco: window open since 10:42']);
d = D(zone(), { windowOpenSinceMs: NOW - 60000 });
assert.strictEqual(d.status, 'schedule', 'a window open for under the delay is ignored');
d = D(zone({ mode: 'away' }), { windowOpenSinceMs: NOW - 600000 });
assert.deepStrictEqual([d.target, d.reason], [16, 'Away mode'], 'an open window never raises away');
d = D(zone(), { mode: 'eco' });
assert.deepStrictEqual([d.target, d.status, d.reason], [18, 'mode', 'Eco mode']);
d = D(zone({ mode: 'comfort' }), { mode: 'away' });
assert.strictEqual(d.status, 'schedule', 'the zone mode overrides the global one');
d = D(zone(), { mode: 'away' });
assert.deepStrictEqual([d.target, d.level, d.reason], [16, 'away', 'Away mode']);
d = D(zone(), {});
assert.deepStrictEqual([d.target, d.level, d.reason, d.nextMs], [21, 'comfort', 'Comfort 21 °C', at(2026, 1, 12, 22, 0)]);
d = D(zone(), { nowMs: at(2026, 1, 12, 23, 0) });
assert.deepStrictEqual([d.target, d.level, d.reason], [18, 'eco', 'Eco 18 °C']);
d = D(zone(), { presenceAbsentSinceMs: NOW - 31 * 60000 });
assert.deepStrictEqual([d.target, d.status], [18, 'presence'], 'absent past the timeout: eco');
assert.strictEqual(D(zone(), { presenceAbsentSinceMs: NOW - 10 * 60000 }).target, 21);
d = D(zone({ coldBoost: cb }), { fminC: 0 });
assert.deepStrictEqual([d.target, d.reason], [21.5, 'Comfort 21.5 °C (+0.5: 0 °C expected)']);
d = D(zone({ coldBoost: cb }), { fminC: -6 });
assert.deepStrictEqual([d.target, d.reason], [22, 'Comfort 22 °C (+1: −6 °C expected)'], 'boost is capped at maxK');
assert.strictEqual(D(zone({ coldBoost: cb }), { fminC: null }).target, 21, 'no forecast: plain schedule');

// clamp to the entity range and rounding to 0.5
assert.strictEqual(D(zone({ setpoints: { comfort: 21.3, eco: 18, away: 16 } }), {}).target, 21.5);
assert.strictEqual(D(zone({ setpoints: { comfort: 21.2, eco: 18, away: 16 } }), {}).target, 21);
assert.strictEqual(D(zone(), { setpoint: { available: true, value: 20, min: 6, max: 20 } }).target, 20, 'max clamp');
assert.strictEqual(D(zone({ setpoints: { comfort: 21, eco: 5, away: 5 } }), { mode: 'eco', setpoint: { available: true, value: 20, min: 7, max: 30 } }).target, 7, 'min clamp');

// validateZone
const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus });
registry.sync('hm', [
  { deviceId: 'H1', channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name: 'Heating', unit: '°C', value: 20, attrs: {}, available: true },
  { deviceId: 'L1', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', unit: '', value: false, available: true },
  { deviceId: 'W1', channelIndex: 1, field: 'windowState', capability: 'contact', name: 'Window', unit: '', value: 'CLOSED', available: true },
]);
const calendar = new Calendar({ db });
calendar.saveTimeProfile({ id: 'daily1', name: 'Morning', mode: 'daily', at: '06:00' });
calendar.saveTimeProfile({ id: 'int1', name: 'Often', mode: 'interval', everyMin: 5 });
const sp = registry.idFor('hm', 'H1', 0, 'setPointTemperature');
const okBody = { name: 'Bath', setpointEntityIds: [sp], windowEntityIds: [registry.idFor('hm', 'W1', 1, 'windowState')] };
const ok = validateZone({ ...okBody, switchPoints: [{ profileId: 'daily1', level: 'comfort' }, { at: '22:00', level: 'eco' }] }, { registry, calendar });
assert.deepStrictEqual(ok.setpoints, { comfort: 21, eco: 18, away: 16 });
assert.strictEqual(ok.windowDelayMin, 2);
const bad = (patch, re) => assert.throws(() => validateZone({ ...okBody, ...patch }, { registry, calendar }), re);
bad({ setpointEntityIds: [registry.idFor('hm', 'L1', 1, 'on')] }, /capability setpoint/);
bad({ setpointEntityIds: [] }, /at least one/);
bad({ setpoints: { comfort: 17, eco: 18, away: 16 } }, /eco must not exceed comfort/);
bad({ setpoints: { comfort: 40 } }, /5 to 30/);
bad({ switchPoints: [{ at: '25:00', level: 'eco' }] }, /HH:MM/);
bad({ switchPoints: [{ at: '7:00', level: 'eco' }] }, /HH:MM/);
bad({ switchPoints: [{ profileId: 'int1', level: 'eco' }] }, /mode daily/);
bad({ switchPoints: [{ profileId: 'nope', level: 'eco' }] }, /unknown time profile/);
bad({ windowEntityIds: [sp] }, /contact/);
bad({ mode: 'boost' }, /mode must be/);
bad({ leadMin: 500 }, /0 to 240/);
bad({ bogus: 1 }, /unknown field/);
bad({ name: '' }, /name is required/);

// language-neutral codes: `why` for every branch of desired(), rendered by lib/climate/text.js
{
  const { climateText, statusText, WHY_KEYS, STATUS_KEYS } = require('../lib/climate/text');
  const i18n = require('../lib/core/i18n');
  const lease = { actor: 'Anna', until: at(2026, 1, 12, 14, 30) };
  const mv = { available: true, value: 23.5, min: 5, max: 30 };
  const cases = [
    [D(zone(), { setpoint: { available: false } }), { key: 'unavailable', p: {} }, 'Thermostat nicht erreichbar', 'Thermostat unavailable'],
    [D(zone(), { lease, setpoint: mv }), { key: 'manual', p: { value: 23.5, actor: 'Anna', until: lease.until } }, 'Manuell 23,5 °C von Anna bis 14:30', 'Manual 23.5 °C by Anna until 14:30'],
    [D(zone(), { lease: { actor: null, until: null }, setpoint: mv }), { key: 'manual', p: { value: 23.5, actor: null, until: null } }, 'Manuell 23,5 °C von jemandem, unbefristet', 'Manual 23.5 °C by someone, indefinitely'],
    [D(zone(), { pause: { ruleName: 'Sonne', sinceMs: at(2026, 1, 12, 12, 10) } }), { key: 'pausedRule', p: { rule: 'Sonne', time: at(2026, 1, 12, 12, 10) } }, 'Pausiert durch Regel „Sonne“ seit 12:10', 'Paused by rule “Sonne” since 12:10'],
    [D(zone(), { pause: { sinceMs: at(2026, 1, 12, 12, 10) } }), { key: 'paused', p: { time: at(2026, 1, 12, 12, 10) } }, 'Pausiert durch eine Regel seit 12:10', 'Paused by a rule since 12:10'],
    [D(zone(), { summerMode: true, outdoorC: -2.5 }), { key: 'summer', p: { outdoor: -2.5 } }, 'Sommerbetrieb: außen −2,5 °C', 'Summer lockout: outdoor −2.5 °C'],
    [D(zone(), { summerMode: true, outdoorC: null }), { key: 'summer', p: { outdoor: null } }, 'Sommerbetrieb', 'Summer lockout'],
    [D(zone(), { windowOpenSinceMs: at(2026, 1, 12, 10, 42) }), { key: 'window', p: { time: at(2026, 1, 12, 10, 42) } }, 'Eco: Fenster offen seit 10:42', 'Eco: window open since 10:42'],
    [D(zone({ mode: 'away' }), {}), { key: 'away', p: {} }, 'Abwesenheitsmodus', 'Away mode'],
    [D(zone(), { mode: 'eco' }), { key: 'eco', p: {} }, 'Eco-Modus', 'Eco mode'],
    [D(zone(), { presenceAbsentSinceMs: at(2026, 1, 12, 10, 0) }), { key: 'presence', p: { time: at(2026, 1, 12, 10, 0) } }, 'Eco: niemand anwesend seit 10:00', 'Eco: nobody present since 10:00'],
    [D(zone(), { nowMs: at(2026, 1, 12, 23, 0) }), { key: 'ecoSchedule', p: { target: 18 } }, 'Eco-Stufe 18 °C', 'Eco 18 °C'],
    [D(zone(), {}), { key: 'comfort', p: { target: 21, extra: 0, fmin: null } }, 'Komfort 21 °C', 'Comfort 21 °C'],
    [D(zone({ coldBoost: cb }), { fminC: -6 }), { key: 'comfort', p: { target: 22, extra: 1, fmin: -6 } }, 'Komfort 22 °C (+1: −6 °C erwartet)', 'Comfort 22 °C (+1: −6 °C expected)'],
    [D(zone({ coldBoost: cb }), { fminC: 0 }), { key: 'comfort', p: { target: 21.5, extra: 0.5, fmin: 0 } }, 'Komfort 21,5 °C (+0,5: 0 °C erwartet)', 'Comfort 21.5 °C (+0.5: 0 °C expected)'],
  ];
  const seen = new Set();
  for (const [dd, why, de, en] of cases) {
    assert.deepStrictEqual(dd.why, why, dd.reason);
    assert.strictEqual(climateText(dd.why, 'de', TZ), de);
    assert.strictEqual(climateText(dd.why, 'en', TZ), en);
    seen.add(dd.why.key);
  }
  assert.deepStrictEqual([...seen].sort(), ['away', 'comfort', 'eco', 'ecoSchedule', 'manual', 'paused', 'pausedRule', 'presence', 'summer', 'unavailable', 'window']);
  assert.strictEqual(climateText(null, 'de'), '');
  // every code (and its text variants) has a catalogue text in both languages
  for (const k of WHY_KEYS) for (const l of ['de', 'en']) assert.notStrictEqual(i18n.t(l, `climate.why.${k}`), `climate.why.${k}`, `${l} climate.why.${k}`);
  for (const k of STATUS_KEYS) for (const l of ['de', 'en']) assert.notStrictEqual(i18n.t(l, `climate.status.${k}`), `climate.status.${k}`, `${l} climate.status.${k}`);
  for (const k of ['summerMode', 'heatExpected', 'coldAhead', 'solarGain', 'sunshine', 'sunshineHours', 'heatingDemand', 'warning.heat', 'warning.frost', 'warning.storm', 'warning.stale']) {
    for (const l of ['de', 'en']) assert.notStrictEqual(i18n.t(l, `climate.sig.${k}`), `climate.sig.${k}`, `${l} climate.sig.${k}`);
  }
  // status codes
  const n = at(2026, 1, 12, 22, 0);
  for (const [why, de, en] of [
    [{ key: 'wouldSet', p: { target: 21.5 } }, 'Würde 21,5 °C einstellen', 'Would set 21.5 °C'],
    [{ key: 'set', p: { target: 21 } }, 'Eingestellt auf 21 °C', 'Set to 21 °C'],
    [{ key: 'manual', p: {} }, 'Manuell gehalten', 'Manual hold'],
    [{ key: 'starting', p: {} }, 'Startet', 'Starting'],
    [{ key: 'sending', p: {} }, 'Wird gesendet', 'Sending'],
    [{ key: 'hcu', p: {} }, 'Zentrale nicht erreichbar', 'Controller not reachable'],
    [{ key: 'unavailable', p: {} }, 'Thermostat nicht erreichbar', 'Thermostat unavailable'],
    [{ key: 'partly', p: { target: 21.5, n: 1, of: 2 } }, 'Teilweise auf 21,5 °C gestellt (1 von 2 Thermostaten)', 'Partly set to 21.5 °C (1 of 2 thermostats)'],
    [{ key: 'changedByRule', p: { source: 'rule', name: 'Sonne', nextMs: n } }, 'Geändert durch Regel „Sonne“; Klima übernimmt um 22:00 wieder', 'Changed by rule “Sonne”; Climate resumes at 22:00'],
    [{ key: 'changedAtDevice', p: { nextMs: null } }, 'Am Thermostat geändert; Klima übernimmt bei der nächsten Änderung wieder', 'Changed at the thermostat; Climate resumes at its next change'],
  ]) {
    assert.strictEqual(statusText(why, 'de', TZ), de);
    assert.strictEqual(statusText(why, 'en', TZ), en);
  }
}

// reference sensor: validation, compensation in desired(), texts, compStep
{
  const { climateText } = require('../lib/climate/text');
  const { compStep } = require('../lib/climate/zones');
  registry.sync('hm', [{ deviceId: 'T1', channelIndex: 0, field: 'temperature', capability: 'temperature', name: 'Ref', unit: '°C', value: 20, attrs: {}, available: true }]);
  const rid = registry.idFor('hm', 'T1', 0, 'temperature');
  const v = validateZone({ ...okBody, reference: { entityId: rid } }, { registry, calendar });
  assert.deepStrictEqual(v.reference, { entityId: rid, maxK: 2, baselineK: 0, smoothMin: 30, always: false });
  assert.strictEqual(validateZone(okBody, { registry, calendar }).reference, null, 'default: off');
  assert.strictEqual(validateZone({ ...okBody, reference: null }, { registry, calendar }).reference, null);
  bad({ reference: { entityId: sp } }, /capability temperature/);
  bad({ reference: { entityId: registry.idFor('hm', 'L1', 1, 'on') } }, /capability temperature/);
  bad({ reference: { entityId: rid, maxK: 7 } }, /0 to 6/);
  bad({ reference: { entityId: rid, baselineK: 11 } }, /-10 to 10/);
  bad({ reference: { entityId: rid, smoothMin: 241 } }, /0 to 240/);
  bad({ reference: { entityId: rid, always: 'yes' } }, /true or false/);
  bad({ reference: { entityId: rid, stove: 1 } }, /unknown setting/);
  bad({ reference: { maxK: 1 } }, /unknown entity/);
  bad({ reference: 'x' }, /object or null/);

  // desired with compK: comfort and eco carry it, the rest does not
  const E = (z, c) => desired(z, { nowMs: at(2026, 1, 12, 10, 0), tz: TZ, region: '', profiles: {}, mode: 'comfort', setpoint: { available: true, value: 20, min: 5, max: 30 }, compK: 1.5, ...c });
  let d = E(zone(), {});
  assert.strictEqual(d.target, 22.5);
  assert.deepStrictEqual(d.why, { key: 'comfort', p: { target: 21, extra: 0, fmin: null, ref: 1.5 } });
  assert.strictEqual(climateText(d.why, 'de', TZ), 'Komfort 21 °C (+1,5 K wegen Referenzfühler)');
  assert.strictEqual(climateText(d.why, 'en', TZ), 'Comfort 21 °C (+1.5 K from the reference sensor)');
  assert.strictEqual(E(zone(), { nowMs: at(2026, 1, 12, 23, 0) }).target, 19.5, 'eco schedule');
  assert.strictEqual(E(zone(), { mode: 'eco' }).target, 19.5, 'eco mode');
  assert.strictEqual(E(zone(), { presenceAbsentSinceMs: at(2026, 1, 12, 9, 0) }).target, 19.5, 'presence eco');
  assert.strictEqual(E(zone({ setpoints: { comfort: 29, eco: 18, away: 16 } }), {}).target, 30, 'fit still clamps to the thermostat max');
  assert.strictEqual(E(zone(), { setpoint: { available: true, value: 20, min: 5, max: 21.5 } }).target, 21.5);
  for (const [c, want] of [[{ windowOpenSinceMs: at(2026, 1, 12, 9, 0) }, 18], [{ mode: 'away' }, 16], [{ summerMode: true }, 5], [{ pause: { sinceMs: 1 } }, 18]]) {
    const x = E(zone(), c);
    assert.strictEqual(x.target, want, JSON.stringify(c));
    assert.ok(!('ref' in x.why.p), 'no compensation text');
  }
  assert.strictEqual(E(zone(), { lease: { actor: 'A', until: null } }).target, null, 'manual hold');
  assert.strictEqual(E(zone(), { setpoint: { available: false } }).target, null);
  assert.strictEqual(E(zone(), { compK: 0 }).target, 21);
  assert.deepStrictEqual(E(zone(), { compK: 0 }).why.p, { target: 21, extra: 0, fmin: null }, 'no p.ref at 0');
  assert.strictEqual(E(zone(), { compK: -1 }).target, 21, 'never lowers');

  // compStep
  const cfg = { maxK: 2, baselineK: 0, smoothMin: 30, always: true };
  const MINMS = 60000;
  let st = {};
  let n = 0;
  let r2;
  for (let m = 0; m <= 120; m += 5) r2 = compStep(st, { now: m * MINMS, cfg, thermo: 23, ref: 20, summerMode: false }), n += 0;
  assert.strictEqual(r2.compK, 2, 'capped at maxK (diff 3)');
  st = {};
  assert.strictEqual(compStep(st, { now: 0, cfg, thermo: 18, ref: 21, summerMode: false }).compK, 0, 'hot reference: never negative');
  const steady = {};
for (let m = 0; m <= 60; m += 5) r2 = compStep(steady, { now: m * MINMS, cfg: { ...cfg, always: false }, thermo: 23, ref: 20 });
assert.strictEqual(r2.active, false, 'constant offset, not always: no stove, inactive');
assert.strictEqual(r2.suspected, false);
r2 = compStep(steady, { now: 65 * MINMS, cfg: { ...cfg, always: false }, thermo: 25, ref: 20 });
assert.strictEqual(r2.suspected, true, 'diff jumped 2 K within 30 min and is 2 K above baseline: stove suspected');
assert.strictEqual(r2.active, true);
  assert.strictEqual(compStep({}, { now: 0, cfg, thermo: 23, ref: null }).compK, 0, 'reference missing');
  assert.strictEqual(compStep({}, { now: 0, cfg, thermo: 23, ref: 20, summerMode: true }).active, false, 'summer: off');
}

// profile onHoliday in switch points: skip or move on public/school days, unchanged without dayOf
{
  const prof = { p6: { mode: 'daily', at: '06:00', onHoliday: { school: true, public: false } }, p6b: { mode: 'daily', at: '06:00', onHoliday: { school: false, public: true, at: '09:00' } } };
  const z = (id) => zone({ switchPoints: [{ profileId: id, level: 'comfort' }, { at: '22:00', level: 'eco' }] });
  const school = () => ({ public: false, school: true });
  const normal = () => ({ public: false, school: false });
  const t7 = at(2026, 6, 10, 7, 0);
  assert.strictEqual(levelAt(z('p6'), prof, t7, TZ, '', 0).level, 'comfort', 'no dayOf: unchanged');
  assert.strictEqual(levelAt(z('p6'), prof, t7, TZ, '', 0, normal).level, 'comfort', 'normal day');
  assert.strictEqual(levelAt(z('p6'), prof, t7, TZ, '', 0, school).level, 'eco', 'school holiday: switch point skipped');
  assert.strictEqual(levelAt(z('p6b'), prof, t7, TZ, '', 0, () => ({ public: true, school: false })).level, 'eco', 'public: not yet 09:00');
  assert.strictEqual(levelAt(z('p6b'), prof, at(2026, 6, 10, 9, 30), TZ, '', 0, () => ({ public: true, school: false })).level, 'comfort', 'public: moved to 09:00');
  assert.strictEqual(levelAt(z('p6b'), prof, t7, TZ, '', 0, school).level, 'comfort', 'school flag does not touch a public-only profile');
}

console.log('climate zones: all assertions passed');
