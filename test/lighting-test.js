'use strict';
// Outdoor lighting: model (pure) and controller (real Arbiter, counting send stub, injected clock).
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { zonedMs } = require('../lib/core/time');
const M = require('../lib/lighting/model');
const { Lighting } = require('../lib/lighting/controller');

const TZ = 'Europe/Berlin';
const MIN = 60000;
const utc = (...a) => Date.UTC(...a);
const clock = { t: utc(2026, 10, 28, 17, 0) }; // 18:00 Berlin, well after sunset

// ===== fixture: registry with lamps, sensors, a lock ========================================

const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus, now: () => clock.t });
const calendar = new Calendar({ db, now: () => clock.t });
calendar.setHome({ latitude: 52.52, longitude: 13.405, timeZoneId: TZ });

const items = {
  colour: { deviceId: 'C1', channelIndex: 1, field: 'light', capability: 'colour', name: 'Colour lamp', value: 0, available: true, attrs: { hue: 0, saturationLevel: 0, colorTemperature: 2700, minimalColorTemperature: 2000, maximumColorTemperature: 6500 } },
  ct: { deviceId: 'T1', channelIndex: 1, field: 'light', capability: 'colour', name: 'White lamp', value: 0, available: true, attrs: { colorSupported: false, colorTemperature: 3000, minimalColorTemperature: 2200, maximumColorTemperature: 4000 } },
  d1: { deviceId: 'D1', channelIndex: 1, field: 'dim', capability: 'dimmer', name: 'Dimmer 1', value: 0, available: true, attrs: {} },
  d2: { deviceId: 'D2', channelIndex: 1, field: 'dim', capability: 'dimmer', name: 'Dimmer 2', value: 0, available: true, attrs: {} },
  sw: { deviceId: 'S1', channelIndex: 1, field: 'on', capability: 'switch', name: 'Switch', value: false, available: true, attrs: {} },
  lock: { deviceId: 'K1', channelIndex: 1, field: 'lock', capability: 'lock', name: 'Door lock', value: 'LOCKED', available: true, attrs: {} },
  m1: { deviceId: 'M1', channelIndex: 1, field: 'motion', capability: 'motion', name: 'Motion 1', value: false, available: true, attrs: {} },
  m2: { deviceId: 'M2', channelIndex: 1, field: 'motion', capability: 'motion', name: 'Motion 2', value: false, available: true, attrs: {} },
  lux: { deviceId: 'X1', channelIndex: 1, field: 'illumination', capability: 'illumination', name: 'Lux', unit: 'lx', value: 5, available: true, attrs: {} },
  btn: { deviceId: 'B1', channelIndex: 1, field: 'keypress', capability: 'button', name: 'Button', value: null, available: true, attrs: {} },
  door: { deviceId: 'W1', channelIndex: 1, field: 'windowState', capability: 'contact', name: 'Door', value: 'CLOSED', available: true, attrs: {} },
  temp: { deviceId: 'Y1', channelIndex: 1, field: 'temperature', capability: 'temperature', name: 'Temp', unit: '°C', value: 5, available: true, attrs: {} },
};
registry.sync('hm', Object.values(items));
const id = Object.fromEntries(Object.keys(items).map((k) => [k, registry.idFor('hm', items[k].deviceId, 1, items[k].field)]));
const set = (k, patch) => { Object.assign(items[k], patch); registry.sync('hm', [items[k]]); };

const calls = [];
const ctl = { fail: false };
// the lamp follows what is sent (echo), unless the stub is told to fail
const send = async (e, t) => {
  calls.push({ entityId: e.id, ...t, at: clock.t });
  if (ctl.fail) throw new Error('HCU not connected');
  const k = Object.keys(items).find((x) => id[x] === e.id);
  const attrs = { ...items[k].attrs };
  if (t.hue !== undefined) { attrs.hue = t.hue; attrs.saturationLevel = t.saturationLevel; }
  if (t.colorTemperature !== undefined) attrs.colorTemperature = t.colorTemperature;
  set(k, { value: t.value, attrs });
  return { path: '/p' };
};
const arbiter = new Arbiter({ db, bus, registry, send, getTimeZone: () => TZ, now: () => clock.t });
const groups = { get: (gid) => (gid === 'g1' ? { id: 'g1', kind: 'dimmer', members: [id.d1, id.d2] } : gid === 'lg' ? { id: 'lg', kind: 'lock', members: [id.lock] } : null) };
const mk = () => new Lighting({ db, bus, registry, calendar, groups, arbiter, now: () => clock.t });

// ===== model: validation ========================================================================

const ctx = { registry, groups, otherAreas: [] };
const body = (extra = {}) => ({ id: 'a1', name: 'Garden', lamps: [{ entityId: id.d1 }], ...extra });
const denies = (b, re, c = ctx) => assert.throws(() => M.validateArea(b, c), (e) => e instanceof M.LightingError && e.httpStatus === 400 && re.test(e.message), `should deny ${JSON.stringify(b).slice(0, 80)}`);

const ok = M.validateArea(body(), ctx);
assert.strictEqual(ok.live, false);
assert.deepStrictEqual(ok.curfew, { enabled: true, from: '23:00', to: '05:00', baseline: 'keep', motion: 'off' });
assert.strictEqual(ok.dark.sunBelowDeg, -3);
assert.strictEqual(M.validateArea(body({ live: true }), ctx).live, true); // the model keeps the flag; the controller owns who may set it
denies(body({ lamps: [{ entityId: 'nope' }] }), /unknown entity/);
denies(body({ lamps: [{ entityId: id.lock }] }), /lock cannot be used/);
denies(body({ lamps: [{ entityId: 'lg' }] }), /group of that kind/);
denies(body({ lamps: [{ entityId: id.m1 }] }), /motion cannot be used/);
denies(body({ lamps: [] }), /1 to 8/);
denies(body({ lamps: Array.from({ length: 9 }, () => ({ entityId: id.d1 })) }), /1 to 8/);
denies(body({ motionIds: [id.d1] }), /motion sensor/);
denies(body({ motionIds: Array(9).fill(id.m1) }), /at most 8/);
// triggers: button, lock, contact entities only; a lamp, a sensor, a group or an unknown id is denied
denies(body({ triggerIds: [id.temp] }), /trigger must have capability/);
denies(body({ triggerIds: [id.d1] }), /trigger must have capability/);
denies(body({ triggerIds: ['nope'] }), /unknown entity/);
denies(body({ triggerIds: ['lg'] }), /unknown entity/); // no groups
denies(body({ triggerIds: Array(9).fill(id.lock) }), /at most 8/);
denies(body({ motion: { enabled: true } }), /needs a motion sensor or a trigger/);
assert.deepStrictEqual(M.validateArea(body({ triggerIds: [id.lock, id.btn, id.door, id.lock], motion: { enabled: true } }), ctx).triggerIds, [id.lock, id.btn, id.door]);
assert.strictEqual(M.validateArea(body({ motion: { enabled: true }, triggerIds: [id.btn] }), ctx).motion.enabled, true);
const fieldOf = (b) => { try { M.validateArea(b, ctx); } catch (e) { return e.field; } return 'none'; };
assert.strictEqual(fieldOf(body({ dark: { mode: 'lux' } })), 'dark.luxEntityId');
assert.strictEqual(fieldOf(body({ dark: { luxBelow: 50, luxAbove: 50 } })), 'dark.luxAbove');
assert.strictEqual(fieldOf(body({ name: ' ' })), 'name');
assert.strictEqual(fieldOf(body({ lamps: [] })), 'lamps');
assert.strictEqual(fieldOf(body({ motionIds: [id.d1] })), 'motionIds');
assert.strictEqual(fieldOf(body({ triggerIds: [id.d1] })), 'triggerIds');
assert.strictEqual(fieldOf(body({ motion: { enabled: true } })), 'motionIds');
assert.strictEqual(fieldOf(body({ curfew: { from: '23:00', to: '23:00' } })), 'curfew.from');
assert.strictEqual(fieldOf(body({ events: [{ name: 'a', from: '01-01', to: '01-02' }, { name: 'b', from: '13-01', to: '01-02' }] })), 'events.1.from');
assert.strictEqual(fieldOf(body({ baseline: { sceneEntityId: id.d1 } })), 'baseline.sceneEntityId');
denies(body({ dark: { mode: 'lux', luxEntityId: id.temp } }), /illumination/);
denies(body({ dark: { mode: 'lux' } }), /needs a lux sensor/);
denies(body({ dark: { luxBelow: 50, luxAbove: 50 } }), /luxAbove/);
denies(body({ motion: { holdMin: 0 } }), /holdMin/);
denies(body({ motion: { holdMin: 61 } }), /holdMin/);
denies(body({ curfew: { from: '25:00' } }), /HH:MM/);
denies(body({ curfew: { from: '23:00', to: '23:00' } }), /differ/);
denies(body({ events: [{ name: 'x', from: '13-01', to: '01-02' }] }), /MM-DD/);
denies(body({ events: [{ name: 'x', from: '02-30', to: '03-02' }] }), /MM-DD/);
denies(body({ events: Array.from({ length: 13 }, (_, i) => ({ id: `e${i}`, name: 'x', from: '01-01', to: '01-02' })) }), /at most 12/);
denies(body({ baseline: { level: 101 } }), /level/);
denies(body({ baseline: { ctK: 900 } }), /ctK/);
denies(body({ name: 'x'.repeat(201) }), /characters/);
denies(JSON.parse('{"id":"a1","name":"n","lamps":[{"entityId":"x"}],"__proto__":{"a":1}}'), /not allowed/);
denies(body({ baseline: JSON.parse('{"constructor":1}') }), /not allowed/);
denies(body(), /already used/, { ...ctx, otherAreas: [{ id: 'a2', lamps: [{ entityId: id.d1 }] }] });
denies(body({ lamps: [{ entityId: 'g1' }] }), /already used/, { ...ctx, otherAreas: [{ id: 'a2', lamps: [{ entityId: id.d2 }] }] }); // overlap through a group
denies(body(), /at most 8 areas/, { ...ctx, otherAreas: Array.from({ length: 8 }, (_, i) => ({ id: `o${i}`, lamps: [] })) });
assert.strictEqual(M.validateArea(body({ events: [{ name: 'Schalttag', from: '02-29', to: '02-29' }] }), ctx).events[0].from, '02-29');
assert.deepStrictEqual(M.expandLamps([{ entityId: 'g1' }, { entityId: id.d1 }], ctx).map((l) => l.entityId), [id.d1, id.d2]); // group expanded, duplicate dropped

// ===== model: curfew (half-open), events, DST ===================================================

const cf = { enabled: true, from: '23:00', to: '05:00', baseline: 'keep', motion: 'off' };
const berlin = (y, mo, d, h, mi) => zonedMs({ year: y, month: mo, day: d }, h * 60 + mi, TZ);
assert.deepStrictEqual([[22, 59], [23, 0], [4, 59], [5, 0], [12, 0]].map(([h, m]) => M.curfewActive(cf, berlin(2026, 11, 28, h, m), TZ)), [false, true, true, false, false]);
assert.strictEqual(M.curfewActive({ ...cf, enabled: false }, berlin(2026, 11, 28, 23, 30), TZ), false);
assert.strictEqual(M.curfewActive({ ...cf, from: '08:00', to: '10:00' }, berlin(2026, 11, 28, 10, 0), TZ), false); // non-wrapping window ends at 10:00 too
// DST: the curfew starts at 23:00 local, which is 21:00Z in summer time and 22:00Z in winter time
assert.deepStrictEqual([utc(2026, 9, 24, 20, 59), utc(2026, 9, 24, 21, 0), utc(2026, 9, 25, 21, 59), utc(2026, 9, 25, 22, 0)].map((t) => M.curfewActive(cf, t, TZ)), [false, true, false, true]);
assert.strictEqual(berlin(2026, 10, 24, 23, 0), utc(2026, 9, 24, 21, 0));
assert.strictEqual(berlin(2026, 10, 25, 23, 0), utc(2026, 9, 25, 22, 0));

const ev = (from, to, extra = {}) => ({ nightBelongsToEvening: true, events: [{ id: 'e', name: 'Halloween', from, to, enabled: true, look: { level: 80 }, ...extra }] });
const on = (a, t) => Boolean(M.eventFor(a, t, TZ));
const hal = ev('10-25', '11-02');
assert.deepStrictEqual([berlin(2026, 10, 24, 23, 59), berlin(2026, 10, 25, 0, 0), berlin(2026, 11, 2, 23, 59), berlin(2026, 11, 3, 11, 59), berlin(2026, 11, 3, 12, 0)].map((t) => on(hal, t)), [false, true, true, true, false]);
assert.strictEqual(on({ ...hal, nightBelongsToEvening: false }, berlin(2026, 11, 3, 0, 30)), false);
const xmas = ev('12-01', '01-06');
assert.deepStrictEqual([[2026, 12, 31], [2027, 1, 1], [2027, 1, 6]].map(([y, m, d]) => on(xmas, berlin(y, m, d, 20, 0))), [true, true, true]);
assert.strictEqual(on(xmas, berlin(2027, 1, 7, 20, 0)), false);
assert.strictEqual(on(xmas, berlin(2026, 11, 30, 20, 0)), false);
const leap = { ...ev('02-29', '02-29'), nightBelongsToEvening: false };
assert.deepStrictEqual([berlin(2028, 2, 29, 12, 0), berlin(2027, 2, 28, 12, 0), berlin(2027, 3, 1, 12, 0)].map((t) => on(leap, t)), [true, false, false]);
assert.strictEqual(on(ev('10-25', '11-02', { enabled: false }), berlin(2026, 10, 30, 20, 0)), false);
const two = { nightBelongsToEvening: true, events: [{ id: 'a', name: 'First', from: '10-01', to: '10-31', enabled: true, look: {} }, { id: 'b', name: 'Second', from: '10-20', to: '11-05', enabled: true, look: {} }] };
assert.strictEqual(M.eventFor(two, berlin(2026, 10, 25, 20, 0), TZ).name, 'First'); // list order, first match wins

// ===== model: decide (first match wins, four curfew combinations) ==============================

const A = M.validateArea(body({ motionIds: [id.m1], motion: { enabled: true }, baseline: { level: 30, ctK: 2700 }, events: [{ id: 'e', name: 'Fest', from: '01-01', to: '12-31', look: { level: 70 } }] }), ctx);
const evt = A.events[0];
const mo = { active: true, until: 123 };
const no = { active: false, until: null };
const kind = (d) => d.kind;
// curfew keep/no motion (default): motion suppressed, baseline stays
const cKeep = { ...A.curfew, baseline: 'keep', motion: 'off' };
assert.strictEqual(kind(M.decide(A, { dark: true, curfew: cKeep, event: null, motion: mo })), 'baseline');
assert.deepStrictEqual(M.decide(A, { dark: true, curfew: cKeep, event: null, motion: mo }).reason, { key: 'baseline', p: { noMotion: true } });
// curfew off + no motion, off + motion, keep + motion
assert.strictEqual(kind(M.decide(A, { dark: true, curfew: { ...cKeep, baseline: 'off' }, event: evt, motion: mo })), 'off');
assert.strictEqual(M.decide(A, { dark: true, curfew: { ...cKeep, baseline: 'off' }, event: evt, motion: no }).reason.key, 'curfewOff');
assert.strictEqual(kind(M.decide(A, { dark: true, curfew: { ...cKeep, baseline: 'off', motion: 'on' }, event: evt, motion: mo })), 'motion'); // classic night motion light
assert.strictEqual(kind(M.decide(A, { dark: true, curfew: { ...cKeep, motion: 'on' }, event: null, motion: mo })), 'motion');
// priorities: motion > day > curfewOff > event > baseline
assert.strictEqual(kind(M.decide(A, { dark: true, curfew: null, event: evt, motion: mo })), 'motion');
assert.strictEqual(kind(M.decide(A, { dark: false, curfew: null, event: evt, motion: mo })), 'off'); // onlyWhenDark
assert.strictEqual(M.decide(A, { dark: false, curfew: null, event: evt, motion: no }).reason.key, 'day');
assert.strictEqual(kind(M.decide({ ...A, motion: { ...A.motion, onlyWhenDark: false } }, { dark: false, curfew: null, event: null, motion: mo })), 'motion');
assert.strictEqual(kind(M.decide(A, { dark: true, curfew: null, event: evt, motion: no })), 'event');
assert.strictEqual(M.decide(A, { dark: true, curfew: null, event: evt, motion: no }).look.level, 70);
assert.strictEqual(kind(M.decide(A, { dark: true, curfew: null, event: null, motion: no })), 'baseline');
assert.strictEqual(kind(M.decide({ ...A, motionIds: [] }, { dark: true, curfew: null, event: null, motion: mo })), 'baseline'); // no sensor, no boost
assert.strictEqual(kind(M.decide({ ...A, motion: { ...A.motion, enabled: false } }, { dark: true, curfew: null, event: null, motion: mo })), 'baseline');
assert.deepStrictEqual(M.decide({ ...A, baseline: { level: 0, colour: null, ctK: null, transitionS: 0 } }, { dark: true, motion: no }).look.level, 0); // pure motion light

// ===== model: darkness with dwell on both edges ================================================

const D = { mode: 'lux', luxBelow: 20, luxAbove: 80, dwellMin: 5, sunBelowDeg: -3, sunGuard: true };
const T = (m) => m * MIN;
let ds = M.darkStep(null, { dark: D, lux: 5, sunElevationDeg: 20, now: 0 });
assert.deepStrictEqual([ds.dark, ds.state.active], [true, true]); // first start: decided at once
assert.strictEqual(M.darkStep(null, { dark: D, lux: 500, sunElevationDeg: -20, now: 0 }).dark, false);
assert.strictEqual(M.darkStep(null, { dark: D, lux: 50, sunElevationDeg: -20, now: 0 }).dark, true); // inside the band: the sun decides
let s = ds.state;
for (const [m, lux] of [[1, 30], [2, 79], [3, 25], [4, 60]]) { ds = M.darkStep(s, { dark: D, lux, sunElevationDeg: 20, now: T(m) }); s = ds.state; assert.strictEqual(ds.dark, true, 'flapping inside the band changes nothing'); }
ds = M.darkStep(s, { dark: D, lux: 100, sunElevationDeg: 20, now: T(10) }); s = ds.state; assert.strictEqual(ds.dark, true); // above, dwell starts
ds = M.darkStep(s, { dark: D, lux: 100, sunElevationDeg: 20, now: T(14) }); s = ds.state; assert.strictEqual(ds.dark, true);
ds = M.darkStep(s, { dark: D, lux: 50, sunElevationDeg: 20, now: T(14.5) }); s = ds.state; assert.strictEqual(s.pend, null); // dipping back resets the dwell
ds = M.darkStep(s, { dark: D, lux: 100, sunElevationDeg: 20, now: T(20) }); s = ds.state;
ds = M.darkStep(s, { dark: D, lux: 100, sunElevationDeg: 20, now: T(25) }); s = ds.state;
assert.strictEqual(ds.dark, false); // bright after the dwell
ds = M.darkStep(s, { dark: D, lux: 10, sunElevationDeg: 20, now: T(30) }); s = ds.state; assert.strictEqual(ds.dark, false); // and the dwell applies going dark too
ds = M.darkStep(s, { dark: D, lux: 10, sunElevationDeg: 20, now: T(35) }); assert.strictEqual(ds.dark, true);
// sun guard: the lamp lighting its own sensor cannot end the night while the sun is below the limit
let g = M.darkStep(null, { dark: D, lux: 5, sunElevationDeg: -20, now: 0 }).state;
for (const m of [10, 20, 30]) { ds = M.darkStep(g, { dark: D, lux: 300, sunElevationDeg: -20, now: T(m) }); g = ds.state; assert.strictEqual(ds.dark, true); }
assert.strictEqual(M.darkStep(g, { dark: { ...D, sunGuard: false }, lux: 300, sunElevationDeg: -20, now: T(40) }).state.pend, T(40)); // without the guard the dwell would run
// unavailable lux falls back to the sun
ds = M.darkStep(null, { dark: D, lux: null, sunElevationDeg: -10, now: 0 });
assert.deepStrictEqual([ds.dark, ds.hint], [true, 'noLux']);
assert.strictEqual(M.darkStep(null, { dark: D, lux: NaN, sunElevationDeg: 10, now: 0 }).dark, false);
assert.strictEqual(M.darkStep(null, { dark: { ...D, mode: 'sun' }, lux: 5, sunElevationDeg: 10, now: 0 }).dark, false); // sun mode ignores lux
assert.strictEqual(M.darkStep(null, { dark: { ...D, mode: 'sun' }, lux: 500, sunElevationDeg: -3.5, now: 0 }).dark, true);

// ===== model: lamp targets ======================================================================

const look = (level, o = {}) => ({ level, colour: null, ctK: null, transitionS: 0, ...o });
assert.strictEqual(M.lampKind({ capability: 'switch' }, {}), 'switch');
assert.strictEqual(M.lampKind({ capability: 'dimmer' }, {}), 'dimmer');
assert.strictEqual(M.lampKind({ capability: 'colour' }, items.colour.attrs), 'colour');
assert.strictEqual(M.lampKind({ capability: 'colour' }, items.ct.attrs), 'ct');
assert.strictEqual(M.lampKind({ capability: 'colour' }, { colorSupported: true }), 'colour');
assert.strictEqual(M.lampKind({ capability: 'colour' }, {}), 'level');
assert.strictEqual(M.lampKind({ capability: 'colour' }, items.colour.attrs, 'ct'), 'ct'); // forced by the owner
assert.deepStrictEqual(M.lampTarget(look(40), 'switch'), { value: true });
assert.deepStrictEqual(M.lampTarget(look(0), 'switch'), { value: false });
assert.deepStrictEqual(M.lampTarget(look(40), 'dimmer'), { value: 0.4 });
assert.deepStrictEqual(M.lampTarget(look(0, { ctK: 2700 }), 'colour'), { value: 0 }); // off sends the value only
assert.deepStrictEqual(M.lampTarget(look(50, { colour: { hue: 120, sat: 80 } }), 'colour'), { value: 0.5, hue: 120, saturationLevel: 0.8 });
assert.deepStrictEqual(M.lampTarget(look(50, { colour: { hue: 120, sat: 80 }, ctK: 2700 }), 'ct', items.ct.attrs), { value: 0.5, colorTemperature: 2700 }); // ct lamp shows the white tone
assert.deepStrictEqual(M.lampTarget(look(50, { colour: { hue: 120, sat: 80 } }), 'ct', items.ct.attrs), { value: 0.5 }); // colour-only look on a white lamp: brightness only
assert.deepStrictEqual(M.lampTarget(look(50, { ctK: 1800 }), 'ct', items.ct.attrs), { value: 0.5, colorTemperature: 2200 }); // clamped into the lamp's range
assert.deepStrictEqual(M.lampTarget(look(50, { ctK: 6000 }), 'colour', items.ct.attrs), { value: 0.5, colorTemperature: 4000 });
assert.deepStrictEqual(M.lampTarget(look(50, { ctK: 2700 }), 'level', items.ct.attrs), { value: 0.5 });
assert.deepStrictEqual(M.lampTarget(look(50, { transitionS: 2.5 }), 'dimmer'), { value: 0.5, transitionMs: 2500 });
assert.strictEqual(M.targetKey({ value: 0.5, transitionMs: 1000 }), M.targetKey({ value: 0.5 }));
assert.strictEqual(M.matchesTarget({ value: 0.3 }, { value: 0.31, attrs: {} }), true);
assert.strictEqual(M.matchesTarget({ value: 0.3 }, { value: 0.4, attrs: {} }), false);
assert.strictEqual(M.matchesTarget({ value: 0.3, colorTemperature: 2700 }, { value: 0.3, attrs: { colorTemperature: 2850 } }), false);
assert.strictEqual(M.matchesTarget({ value: 0.3, hue: 358 }, { value: 0.3, attrs: { hue: 2 } }), true); // hue wraps
assert.strictEqual(M.matchesTarget({ value: 0 }, { value: 0, attrs: {} }), true);
assert.strictEqual(M.matchesTarget({ value: false }, { value: false, attrs: {} }), true);
assert.strictEqual(M.matchesTarget({ value: 0.3 }, { value: 0.3, available: false, attrs: {} }), false);

// ===== model: timeline and text =================================================================

const elev = (ms) => require('../lib/core/astro').sunPosition(new Date(ms), 52.52, 13.405).elevation;
const segs = M.timeline(M.validateArea(body({ curfew: { from: '23:00', to: '05:00' }, baseline: { level: 30, ctK: 2700 } }), ctx), { date: { year: 2026, month: 11, day: 28 }, tz: TZ, elevationAt: elev });
assert.deepStrictEqual(segs.map((x) => x.label), ['curfew', 'baseline', 'off', 'baseline', 'curfew']); // night, dark morning after 05:00, day, evening, curfew
assert.strictEqual(segs[0].fromMs, berlin(2026, 11, 28, 0, 0));
assert.strictEqual(segs[segs.length - 1].toMs, berlin(2026, 11, 29, 0, 0));
assert.strictEqual(segs.find((x) => x.label === 'curfew' && x.fromMs > segs[0].fromMs).fromMs, berlin(2026, 11, 28, 23, 0));
const spanH = (y, m, d) => { const sg = M.timeline(M.validateArea(body(), ctx), { date: { year: y, month: m, day: d }, tz: TZ, elevationAt: elev }); return (sg[sg.length - 1].toMs - sg[0].fromMs) / 3600000; };
assert.deepStrictEqual([spanH(2026, 3, 29), spanH(2026, 10, 25), spanH(2026, 11, 28)], [23, 25, 24]);
assert.strictEqual(M.timelineText(segs.filter((x) => x.fromMs > segs[0].fromMs), 'de', TZ).split(' · ').length, 4);
assert.match(M.timelineText(segs, 'de', TZ), /Grundlicht · 23:00 Nachtruhe$/);
assert.match(M.timelineText(segs, 'en', TZ), /base light · 23:00 quiet hours$/);
assert.strictEqual(M.reasonText({ key: 'motion', p: { until: berlin(2026, 11, 28, 20, 5) } }, 'de', TZ), 'Bewegung, Licht bis 20:05');
assert.strictEqual(M.reasonText({ key: 'baseline', p: { noMotion: true } }, 'en', TZ), 'Dark, base light (motion light is off during quiet hours)');
assert.strictEqual(M.statusText({ key: 'wouldSet', p: { target: { value: 0.3, colorTemperature: 2700 } } }, 'de', TZ), 'würde setzen: 30 % hell, 2700 K Weißton');
assert.strictEqual(M.statusText({ key: 'manual', p: { until: berlin(2026, 11, 28, 22, 10) } }, 'de', TZ), 'manuell bis 22:10');

// ===== controller ===============================================================================

(async () => {
  const cfg = (extra = {}) => ({
    id: 'a1', name: 'Garden', lamps: [{ entityId: id.d1 }, { entityId: id.d2 }],
    dark: { mode: 'lux', luxEntityId: id.lux }, baseline: { level: 30, ctK: 2700 },
    curfew: { enabled: false }, ...extra,
  });
  const lastCmds = () => calls.splice(0);
  const run = async (l) => { l.tick(); await l.settle(); };
  const advance = (ms) => { clock.t += ms; };
  const logRows = () => db.prepare("SELECT * FROM command_log WHERE source = 'lighting'").all();
  const reset = () => {
    db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run('lighting', 'lighting.state');
    db.prepare('DELETE FROM command_log').run();
    for (const k of ['d1', 'd2', 'sw', 'colour', 'ct']) set(k, { value: k === 'sw' ? false : 0, available: true });
    for (const l of arbiter.leases()) arbiter.release(l.entityId); // after the resets: they look manual to the Arbiter
    db.prepare('DELETE FROM command_log').run();
    set('m1', { value: false, available: true }); set('lux', { value: 5, available: true });
    ctl.fail = false; calls.length = 0;
  };
  let L;

  // --- dry run: zero Arbiter calls, status says "would set"
  reset();
  L = mk();
  L.saveArea(cfg());
  assert.strictEqual(L.areas()[0].live, false, 'a new area is dry run');
  L.ready();
  await run(L);
  assert.strictEqual(calls.length, 0, 'dry run sends nothing');
  assert.strictEqual(logRows().length, 0);
  let v = L.areasView('de')[0];
  assert.strictEqual(v.decision.kind, 'baseline');
  assert.deepStrictEqual(v.lamps.map((l) => l.status.key), ['wouldSet', 'wouldSet']);
  assert.match(v.lamps[0].text, /^würde setzen: 30 % hell/);
  assert.deepStrictEqual(L.status(), { areas: 1, live: 0, lastTickAt: clock.t });
  // saving never switches live: a body claiming live:true is ignored, on create and on update
  L.saveArea({ ...cfg(), live: true });
  assert.strictEqual(L.areas()[0].live, false);
  assert.throws(() => L.setLive('a1', 'yes'), /true or false/);

  // --- no command before ready()
  L = mk();
  L.setLive('a1', true);
  await run(L);
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(L.areasView('en')[0].lamps[0].status.key, 'starting');

  // --- live: sends once, re-sends nothing, only commands the area's lamps
  L.ready();
  await L.settle();
  let c = lastCmds();
  assert.deepStrictEqual(c.map((x) => [x.entityId, x.value]).sort(), [[id.d1, 0.3], [id.d2, 0.3]].sort());
  assert.ok(logRows().every((r) => r.actor === 'lighting:a1' && r.priority === 50));
  advance(30000); await run(L);
  advance(30000); await run(L);
  assert.strictEqual(calls.length, 0, 'an unchanged target is never re-sent');
  assert.strictEqual(L.areasView('de')[0].lamps[0].status.key, 'set');
  assert.ok(c.every((x) => [id.d1, id.d2].includes(x.entityId)), 'every commanded entity is one of the area lamps');

  // --- the day ends the light (lux up, sun guard off for this check)
  L.saveArea(cfg({ dark: { mode: 'lux', luxEntityId: id.lux, sunGuard: false, dwellMin: 5 } }));
  set('lux', { value: 300 });
  advance(MIN); await run(L);
  assert.strictEqual(calls.length, 0, 'dwell: not yet bright');
  advance(6 * MIN); await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => x.value), [0, 0]);
  assert.strictEqual(L.areasView('en')[0].decision.reason.key, 'day');
  assert.strictEqual(getSetting(db, 'lighting.state', {}).a1.dark.active, false, 'dark state persisted on the transition');

  // --- mixed lamp types: right Arbiter arguments, colour temperature clamped
  reset();
  L = mk();
  L.saveArea({ id: 'm', name: 'Mixed', lamps: [{ entityId: id.colour }, { entityId: id.ct }, { entityId: id.d1 }, { entityId: id.sw }], dark: { mode: 'lux', luxEntityId: id.lux }, baseline: { level: 40, ctK: 1800 }, curfew: { enabled: false } });
  L.setLive('m', true);
  L.ready(); await L.settle();
  const byId = Object.fromEntries(lastCmds().map((x) => [x.entityId, x]));
  assert.strictEqual(byId[id.colour].colorTemperature, 2000); // clamped to the lamp's min
  assert.strictEqual(byId[id.ct].colorTemperature, 2200);
  assert.strictEqual(byId[id.d1].value, 0.4);
  assert.strictEqual(byId[id.d1].colorTemperature, undefined);
  assert.strictEqual(byId[id.sw].value, true);
  L.saveArea({ ...L.areas()[0], baseline: { level: 40, colour: { hue: 200, sat: 50 }, transitionS: 3 } });
  advance(5000); await run(L);
  const byId2 = Object.fromEntries(lastCmds().map((x) => [x.entityId, x]));
  assert.deepStrictEqual([byId2[id.colour].hue, byId2[id.colour].saturationLevel, byId2[id.colour].transitionMs], [200, 0.5, 3000]);
  assert.strictEqual(byId2[id.ct].hue, undefined, 'a white lamp gets no colour');
  assert.strictEqual(byId2[id.ct].colorTemperature, undefined);
  assert.strictEqual(byId2[id.sw], undefined, 'the switch target did not change');
  L.deleteArea('m');
  assert.deepStrictEqual(L.areas(), []);

  // --- motion: hold, retrigger, boost and return are one command each per lamp
  reset();
  L = mk();
  L.saveArea(cfg({ motionIds: [id.m1], motion: { enabled: true, holdMin: 3, look: { level: 100 } } }));
  L.setLive('a1', true);
  L.ready(); await L.settle();
  assert.strictEqual(lastCmds().length, 2); // baseline
  advance(30000);
  for (let i = 0; i < 10; i++) { // ten motion edges, 20 s apart, all inside the hold
    set('m1', { value: true }); await run(L); advance(10000);
    set('m1', { value: false }); await run(L); advance(10000);
  }
  c = lastCmds();
  assert.deepStrictEqual(c.map((x) => x.value), [1, 1], 'one boost per lamp, retriggers cause no radio traffic');
  const lastTrue = clock.t - 20000; // the last true reading
  advance(2 * MIN + 30000); await run(L); // 2:30 after the last true: still boosting
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'motion');
  clock.t = lastTrue + 3 * MIN + 1000; await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => x.value), [0.3, 0.3], 'one return per lamp after holdMin');
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline');

  // --- a motion edge right after our own command is a false trigger and is ignored until the sensor drops
  reset();
  L = mk();
  L.saveArea(cfg({ motionIds: [id.m1], motion: { enabled: true, holdMin: 3, ignoreAfterOwnS: 5, look: { level: 100 } } }));
  L.setLive('a1', true);
  L.ready(); await L.settle();
  lastCmds();
  advance(3000); set('m1', { value: true }); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline', 'edge 3 s after our command is ignored');
  advance(60000); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline', 'and stays ignored while the sensor stays true');
  set('m1', { value: false }); await run(L); advance(10000);
  set('m1', { value: true }); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'motion');
  assert.deepStrictEqual(lastCmds().map((x) => x.value), [1, 1]);
  // an unavailable sensor counts as no motion
  set('m1', { value: true, available: false }); advance(4 * MIN); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline');
  set('m1', { value: false, available: true });

  // --- lux unavailable: the sun decides (18:00 Berlin in November is dark), hint says so
  reset();
  L = mk();
  L.saveArea(cfg());
  set('lux', { value: 1, available: false });
  await run(L);
  v = L.areasView('en')[0];
  assert.strictEqual(v.dark, true);
  assert.ok(v.hints.includes('noLux'));

  // --- lease: no command to a leased lamp, no "skipped" rows, re-assert after the lease
  reset();
  L = mk();
  L.saveArea(cfg());
  L.setLive('a1', true);
  L.ready(); await L.settle();
  lastCmds();
  set('d1', { value: 0.9 }); // changed at the device -> manual lease
  assert.ok(arbiter.getLease(id.d1));
  L.saveArea({ ...L.areas()[0], baseline: { level: 60, ctK: null } });
  await L.settle(); advance(5000); await run(L);
  c = lastCmds();
  assert.deepStrictEqual(c.map((x) => x.entityId), [id.d2], 'only the free lamp is commanded');
  assert.strictEqual(arbiter.history({ entityId: id.d1 }).filter((r) => r.status === 'skipped').length, 0);
  assert.match(L.areasView('de')[0].lamps[0].text, /^manuell bis /);
  assert.strictEqual(L.resume('a1'), 1);
  await L.settle(); advance(5000); await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => [x.entityId, x.value]), [[id.d1, 0.6]], 'after the lease the target is re-asserted');

  // --- unavailable lamp: no command; once, when it returns
  reset();
  L = mk();
  L.saveArea(cfg());
  L.setLive('a1', true);
  set('d2', { available: false });
  L.ready(); await L.settle();
  assert.deepStrictEqual(lastCmds().map((x) => x.entityId), [id.d1]);
  assert.strictEqual(L.areasView('de')[0].lamps[1].status.key, 'unavailable');
  advance(30000); await run(L);
  assert.strictEqual(calls.length, 0);
  set('d2', { available: true, value: 0 });
  await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => [x.entityId, x.value]), [[id.d2, 0.3]]);
  await run(L);
  assert.strictEqual(calls.length, 0);

  // --- restart: a new instance on the same DB keeps the dark state and commands nothing that already matches
  set('lux', { value: 50 }); // inside the band: without the stored state the sun would decide; same answer, but the state is read
  const st = getSetting(db, 'lighting.state', {});
  assert.strictEqual(st.a1.dark.active, true);
  const L2 = mk();
  assert.strictEqual(L2.rt.size, 0);
  L2.ready(); await L2.settle();
  assert.strictEqual(L2._rt('a1').dark.active, true);
  assert.strictEqual(calls.length, 0, 'lamps already match: nothing sent');
  assert.strictEqual(L2.areasView('de')[0].lamps[0].status.key, 'set');

  // --- tampered row: a lock id (or unknown id) in the stored lamps sends nothing
  reset();
  setSetting(db, 'lighting', { areas: [{ ...M.validateArea(body({ id: 'evil', lamps: [{ entityId: id.d1 }], dark: { mode: 'lux', luxEntityId: id.lux } }), ctx), live: true, lamps: [{ entityId: id.lock }, { entityId: 'g-unknown' }, { entityId: 'lg' }, { entityId: id.m1 }] }] });
  L = mk();
  L.ready(); await L.settle();
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM command_log WHERE entity_id = ?').get(id.lock).n, 0);

  // --- 2 s gap between commands to one lamp and the failure backoff
  reset();
  L = mk();
  L.saveArea(cfg({ lamps: [{ entityId: id.d1 }] }));
  L.setLive('a1', true);
  L.ready(); await L.settle();
  assert.strictEqual(lastCmds().length, 1);
  advance(500);
  L.saveArea({ ...L.areas()[0], baseline: { level: 50, ctK: null } });
  await L.settle();
  assert.strictEqual(calls.length, 0, 'less than 2 s after the last command');
  assert.strictEqual(L.areasView('en')[0].lamps[0].status.key, 'wait');
  advance(2000); await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => x.value), [0.5]);
  ctl.fail = true;
  L.saveArea({ ...L.areas()[0], baseline: { level: 70, ctK: null } });
  advance(3000); await run(L);
  assert.strictEqual(lastCmds().length, 1);
  assert.strictEqual(L.areasView('en')[0].lamps[0].status.key, 'failed');
  advance(30000); await run(L);
  assert.strictEqual(calls.length, 0, 'inside the 1 minute backoff');
  advance(31000); await run(L);
  assert.strictEqual(lastCmds().length, 1, 'retry after 1 minute');
  advance(61000); await run(L);
  assert.strictEqual(calls.length, 0, 'second failure backs off for 2 minutes');
  advance(61000); ctl.fail = false; await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => x.value), [0.7]);

  // --- storage guards
  assert.throws(() => L.saveArea({ ...cfg(), id: 'zz', lamps: [{ entityId: id.d1 }] }), /already used/);
  assert.strictEqual(L.deleteArea('nope'), false);
  assert.strictEqual(L.setLive('nope', true), null);
  assert.strictEqual(L.deleteArea('a1'), true);
  assert.deepStrictEqual(getSetting(db, 'lighting.state', {}), {});
  assert.ok(L.decisionLog('de').length > 0);
  assert.ok(L.decisionLog('en').every((x) => typeof x.text === 'string' && x.text));

  // --- S2: event look with a Hue scene (scene entity of connector hue; members d1, d2; the switch is no member)
  const sceneItem = (value, available = true) => ({ deviceId: 'SC1', channelIndex: 0, field: 'scene', capability: 'scene', name: 'Weihnacht (Garten)', value, available, attrs: {} });
  registry.sync('hue', [sceneItem('inactive')]);
  const sceneId = registry.idFor('hue', 'SC1', 0, 'scene');
  const sceneState = (value, available = true) => registry.sync('hue', [sceneItem(value, available)]);
  arbiter.expandEcho = (e) => (e.capability === 'scene' ? [id.d1, id.d2] : []);
  const plainSend = arbiter.send;
  arbiter.send = async (e, t, s) => {
    if (e.capability !== 'scene') return plainSend(e, t, s);
    calls.push({ entityId: e.id, ...t, at: clock.t });
    if (ctl.fail) throw new Error('Hue bridge not connected');
    sceneState('active');
    set('d1', { value: 0.6 }); set('d2', { value: 0.6 }); // the members follow the recall
    return { path: '/scene' };
  };
  const scenArea = (extra = {}, sceneEntityId = sceneId) => cfg({
    id: 'sc', name: 'Sc', lamps: [{ entityId: id.d1 }, { entityId: id.d2 }, { entityId: id.sw }], events: [{ id: 'x', name: 'Weihnacht', from: '01-01', to: '12-31', look: { level: 60, ctK: 2200, sceneEntityId } }], ...extra,
  });
  // validation: only a Hue scene entity, only on event looks
  denies(body({ events: [{ name: 'x', from: '01-01', to: '01-02', look: { level: 50, sceneEntityId: id.d1 } }] }), /must be a Hue scene/);
  denies(body({ events: [{ name: 'x', from: '01-01', to: '01-02', look: { level: 50, sceneEntityId: 'nope' } }] }), /unknown entity/);
  denies(body({ events: [{ name: 'x', from: '01-01', to: '01-02', look: { level: 50, sceneEntityId: id.lock } }] }), /must be a Hue scene/);
  assert.strictEqual(M.validateArea(body({ baseline: { level: 50, sceneEntityId: sceneId } }), ctx).baseline.sceneEntityId, sceneId, 'baseline and motion looks may carry a valid Hue scene');
  denies(body({ baseline: { level: 50, sceneEntityId: id.d1 } }), /must be a Hue scene/); // a non-Hue-scene id is denied
  assert.strictEqual(M.validateArea(body({ events: [{ name: 'x', from: '01-01', to: '01-02', look: { level: 50, sceneEntityId: sceneId } }] }), ctx).events[0].look.sceneEntityId, sceneId);
  assert.throws(() => M.expandLamps([{ entityId: sceneId }], ctx), /scene cannot be used as a lamp/);

  // one scene command plus per-lamp commands for the non-member; nothing re-sent
  reset(); sceneState('inactive');
  L = mk();
  L.saveArea(scenArea({ motionIds: [id.m1], motion: { enabled: true, holdMin: 3, ignoreAfterOwnS: 0, look: { level: 100 } } }));
  L.setLive('sc', true);
  L.ready(); await L.settle();
  c = lastCmds();
  assert.deepStrictEqual(c.filter((x) => x.entityId === sceneId).map((x) => x.value), ['active'], 'exactly one scene command');
  assert.deepStrictEqual(c.filter((x) => x.entityId !== sceneId).map((x) => [x.entityId, x.value]), [[id.sw, true]], 'the non-member gets its own values');
  assert.strictEqual(c.length, 2);
  assert.ok(!c.some((x) => x.entityId === id.d1 || x.entityId === id.d2), 'members are not commanded one by one');
  assert.deepStrictEqual(arbiter.leases(), [], 'the recall left no manual lease on the members');
  assert.deepStrictEqual(L.areasView('en')[0].lamps.map((l) => l.kind), ['scene', 'scene', 'switch']);
  assert.match(L.areasView('de')[0].lamps[0].text, /^Szene „Weihnacht \(Garten\)“ abgerufen$/);
  advance(30000); await run(L);
  assert.strictEqual(calls.length, 0, 'unchanged: nothing re-sent');
  // boost during the event: per-lamp commands for the members, then the return re-recalls the scene
  set('m1', { value: true }); await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => [x.entityId, x.value]).sort(), [[id.d1, 1], [id.d2, 1]].sort(), 'boost = per-lamp values');
  set('m1', { value: false }); await run(L);
  const lastTrueAt = clock.t;
  clock.t = lastTrueAt + 3 * MIN + 1000; await run(L);
  c = lastCmds();
  assert.deepStrictEqual(c.filter((x) => x.entityId === sceneId).map((x) => x.value), ['active'], 'the return recalls the scene again');
  assert.ok(!c.some((x) => x.entityId === id.d1 || x.entityId === id.d2));
  L.stop();

  // missing / unavailable scene: per-lamp values plus the hint
  reset(); sceneState('inactive', false);
  L = mk();
  L.saveArea(scenArea());
  L.setLive('sc', true);
  L.ready(); await L.settle();
  c = lastCmds();
  assert.ok(!c.some((x) => x.entityId === sceneId), 'an unavailable scene is never commanded');
  assert.deepStrictEqual(c.map((x) => [x.entityId, x.value]).sort(), [[id.d1, 0.6], [id.d2, 0.6], [id.sw, true]].sort());
  assert.ok(L.areasView('en')[0].hints.includes('sceneMissing'));
  sceneState('inactive'); // it comes back: the members get the scene (their own values differ from it)
  advance(5000); await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => x.entityId), [sceneId]);
  assert.ok(!L.areasView('en')[0].hints.includes('sceneMissing'));
  L.stop();

  // restart with the scene already active: counts as matching, only the non-member is sent
  reset(); sceneState('active');
  L = mk();
  L.saveArea(scenArea());
  L.setLive('sc', true);
  L.ready(); await L.settle();
  assert.deepStrictEqual(lastCmds().map((x) => x.entityId), [id.sw]);
  assert.strictEqual(L.areasView('en')[0].lamps[0].status.key, 'setScene');
  L.stop();

  // dry run: no Arbiter call at all, the status says what would happen
  reset(); sceneState('inactive');
  L = mk();
  L.saveArea(scenArea());
  L.ready(); await L.settle();
  assert.strictEqual(calls.length, 0);
  assert.deepStrictEqual(L.areasView('en')[0].lamps.map((l) => l.status.key), ['wouldScene', 'wouldScene', 'wouldSet']);
  L.stop();

  // a member under a manual lease: no recall (it would be refused); the free lamps get their own values
  reset(); sceneState('inactive');
  advance(60000); // the earlier recalls' echo windows are over: this change is a manual one
  L = mk();
  L.saveArea(scenArea());
  L.setLive('sc', true);
  set('d1', { value: 0.9 });
  assert.ok(arbiter.getLease(id.d1));
  L.ready(); await L.settle();
  c = lastCmds();
  assert.ok(!c.some((x) => x.entityId === sceneId));
  assert.deepStrictEqual(c.map((x) => x.entityId).sort(), [id.d2, id.sw].sort());
  assert.strictEqual(arbiter.history({ entityId: sceneId }).length, 0, 'the controller does not even ask');
  L.stop();

  // baseline look with a Hue scene: one scene command; a leased member lamp gets its own values
  reset(); sceneState('inactive');
  advance(60000);
  L = mk();
  L.saveArea(cfg({ id: 'bs', name: 'Bs', lamps: [{ entityId: id.d1 }, { entityId: id.d2 }, { entityId: id.sw }], baseline: { level: 40, ctK: 2700, sceneEntityId: sceneId } }));
  L.setLive('bs', true);
  L.ready(); await L.settle();
  c = lastCmds();
  assert.deepStrictEqual(c.filter((x) => x.entityId === sceneId).map((x) => x.value), ['active'], 'baseline scene: exactly one scene command');
  assert.deepStrictEqual(c.filter((x) => x.entityId !== sceneId).map((x) => [x.entityId, x.value]), [[id.sw, true]]);
  L.stop();
  reset(); sceneState('inactive');
  advance(60000);
  L = mk();
  L.saveArea(cfg({ id: 'bs', name: 'Bs', lamps: [{ entityId: id.d1 }, { entityId: id.d2 }, { entityId: id.sw }], baseline: { level: 40, ctK: 2700, sceneEntityId: sceneId } }));
  L.setLive('bs', true);
  set('d1', { value: 0.9 });
  assert.ok(arbiter.getLease(id.d1));
  L.ready(); await L.settle();
  c = lastCmds();
  assert.ok(!c.some((x) => x.entityId === sceneId), 'a leased member blocks the recall');
  assert.deepStrictEqual(c.map((x) => [x.entityId, x.value]).sort(), [[id.d2, 0.4], [id.sw, true]].sort(), 'the free lamps get per-lamp values');
  L.stop();

  // a tampered row naming a lamp as the scene sends nothing to it as a scene
  reset();
  L = mk();
  setSetting(db, 'lighting', { areas: [{ ...M.validateArea(scenArea(), ctx), live: true, events: [{ id: 'x', name: 'x', from: '01-01', to: '12-31', enabled: true, look: { level: 60, colour: null, ctK: null, transitionS: 0, sceneEntityId: id.d1 } }] }] });
  L.ready(); await L.settle();
  assert.ok(lastCmds().every((x) => x.value !== 'active'), 'a non-scene entity is no scene');
  assert.ok(L.areasView('en')[0].hints.includes('sceneMissing'));
  arbiter.send = plainSend;
  arbiter.expandEcho = () => [];
  L.stop();

  // --- triggers: a lock is only read; its change starts the same hold as motion, and no command ever names it
  const everything = []; // every command of this block
  const take = () => { const x = lastCmds(); everything.push(...x); return x; };
  reset(); set('lock', { value: 'LOCKED', available: true });
  const trigCfg = (extra = {}) => cfg({ triggerIds: [id.lock], motion: { enabled: true, holdMin: 3, look: { level: 100 } }, ...extra });
  L = mk();
  L.saveArea(trigCfg());
  L.setLive('a1', true);
  L.ready(); await L.settle();
  assert.strictEqual(take().length, 2); // baseline
  advance(5000); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline', 'the first value never fires');
  set('lock', { value: 'UNLOCKED' }); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'motion');
  assert.strictEqual(L.areasView('en')[0].decision.reason.key, 'trigger');
  assert.match(L.areasView('en')[0].decision.text, /^Triggered by Door lock, light until /);
  assert.deepStrictEqual(take().map((x) => [x.entityId, x.value]).sort(), [[id.d1, 1], [id.d2, 1]].sort());
  const firedAt = clock.t;
  advance(2 * MIN); await run(L);
  assert.strictEqual(calls.length, 0, 'still inside the hold');
  clock.t = firedAt + 3 * MIN + 1000; await run(L);
  assert.deepStrictEqual(take().map((x) => x.value), [0.3, 0.3], 'hold ends after holdMin');
  set('lock', { value: 'LOCKED' }); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline', 'locking does not fire');
  set('lock', { value: 'LOCKED' }); advance(5000); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline', 'LOCKED to LOCKED does not fire');
  // unavailable, then back unlocked: that first value does not fire
  set('lock', { available: false }); advance(5000); await run(L);
  set('lock', { available: true, value: 'UNLOCKED' }); advance(5000); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline', 'the first value after unavailable never fires');
  take();
  // a new instance (restart) with the lock left unlocked: no boost
  const Lr = mk();
  Lr.ready(); await Lr.settle();
  assert.strictEqual(Lr.areasView('de')[0].decision.kind, 'baseline', 'the first value after a restart never fires');
  assert.strictEqual(take().length, 0);
  assert.ok(!everything.some((x) => x.entityId === id.lock), 'the lock was never commanded');
  // the only rows for the lock are the device-side changes the Arbiter records as manual (actor device); lighting wrote none
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM command_log WHERE entity_id = ? AND (source = 'lighting' OR status != 'manual')").get(id.lock).n, 0);
  // a contact opening fires too
  reset();
  L = mk();
  L.saveArea(trigCfg({ triggerIds: [id.door] }));
  L.setLive('a1', true);
  set('door', { value: 'CLOSED' });
  L.ready(); await L.settle(); take();
  advance(5000); set('door', { value: 'OPEN' }); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'motion');
  take();

  // a button press (device.event) boosts; one before ready() is ignored
  reset();
  L = mk();
  L.saveArea(trigCfg({ triggerIds: [id.btn] }));
  L.setLive('a1', true);
  const listeners = bus.listenerCount('device.event'); // the Arbiter listens too
  L.start();
  assert.strictEqual(bus.listenerCount('device.event'), listeners + 1);
  bus.emit('device.event', { entityId: id.btn, eventType: 'PRESS_SHORT' });
  L.ready(); await L.settle(); take();
  advance(5000); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline', 'a press before ready is ignored');
  bus.emit('device.event', { entityId: id.btn, eventType: 'PRESS_SHORT' });
  await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'motion');
  assert.deepStrictEqual(take().map((x) => x.value), [1, 1]);
  L.stop();
  assert.strictEqual(bus.listenerCount('device.event'), listeners, 'stop() removes the listener');

  // tampered row: a lamp id in triggerIds is ignored and never commanded
  reset();
  setSetting(db, 'lighting', { areas: [{ ...M.validateArea(body({ id: 'tr', lamps: [{ entityId: id.d2 }], motionIds: [id.m1], motion: { enabled: true }, dark: { mode: 'lux', luxEntityId: id.lux } }), ctx), live: true, motionIds: [], triggerIds: [id.d1, id.sw] }] });
  L = mk();
  L.ready(); await L.settle(); take();
  advance(5000); set('d1', { value: 0.8 }); set('sw', { value: true }); await run(L);
  assert.strictEqual(L.areasView('de')[0].decision.kind, 'baseline', 'a lamp is no trigger');
  assert.ok(![id.d1, id.sw].some((i) => calls.some((x) => x.entityId === i)), 'the foreign lamps were never commanded');
  take();

  // --- external off: re-set once after SETTLE, at most every REASSERT; only "should be on, reports off"
  arbiter.setSettings({ detectManual: false }); // as in operation (index.js)
  const dcfg = () => cfg({ lamps: [{ entityId: id.d1 }] });
  const dstatus = () => L.areasView('en')[0].lamps[0].status.key;
  reset();
  L = mk();
  L.saveArea(dcfg());
  L.setLive('a1', true);
  L.ready(); await L.settle();
  assert.deepStrictEqual(lastCmds().map((x) => [x.entityId, x.value]), [[id.d1, 0.3]]);
  advance(10000); set('d1', { value: 0 }); await run(L); // off again inside SETTLE of our own command
  assert.strictEqual(calls.length, 0, 'inside SETTLE nothing is re-sent');
  advance(20500); await run(L); // off for 20.5 s now: quiet time counts from the off (review A1)
  assert.deepStrictEqual(lastCmds().map((x) => [x.entityId, x.value]), [[id.d1, 0.3]], 'one re-set after SETTLE');
  advance(30000); set('d1', { value: 0 }); await run(L); advance(20500); await run(L);
  assert.strictEqual(calls.length, 0, 'second external off inside 10 min: no command');
  assert.strictEqual(dstatus(), 'drift');
  assert.match(L.areasView('de')[0].lamps[0].text, /^von außen ausgeschaltet, wird um \d\d:\d\d wieder angeschaltet$/);
  assert.match(L.areasView('en')[0].lamps[0].text, /^switched off from outside, will be switched on again at /);
  advance(10 * MIN); await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => x.value), [0.3], 'after REASSERT the next re-set');
  // only brightness differs: ignored
  advance(30000); set('d1', { value: 0.2 }); await run(L);
  assert.strictEqual(calls.length, 0, 'brightness drift is ignored');
  assert.strictEqual(dstatus(), 'set');
  // lease (manual command): no re-set, status manual
  advance(10 * MIN);
  await arbiter.command({ entityId: id.d1, value: 0.5, source: 'manual' }); lastCmds();
  set('d1', { value: 0 }); advance(60000); await run(L);
  assert.strictEqual(calls.length, 0, 'a lease wins');
  assert.strictEqual(dstatus(), 'manual');
  // daytime (target off): an external on is never switched off
  reset();
  L = mk();
  L.saveArea(dcfg());
  L.setLive('a1', true);
  L.ready(); await L.settle(); lastCmds();
  set('lux', { value: 500 }); advance(30 * MIN); await run(L); advance(5 * MIN); await run(L);
  lastCmds();
  set('d1', { value: 0.8 }); advance(60000); await run(L);
  assert.strictEqual(calls.length, 0, 'external on by day stays on');
  // dry run: never an Arbiter call
  reset();
  L = mk();
  L.saveArea(dcfg());
  L.ready(); await run(L);
  set('d1', { value: 0.3 }); await run(L); // matches: lastKey set
  advance(60000); set('d1', { value: 0 }); await run(L); advance(20500); await run(L);
  assert.strictEqual(calls.length, 0, 'dry run sends nothing');
  assert.strictEqual(dstatus(), 'wouldSet');
  // off long after our last command: quiet time counts from the off, not from the command
  reset();
  L = mk();
  L.saveArea(dcfg());
  L.setLive('a1', true);
  L.ready(); await L.settle(); lastCmds();
  advance(3 * 60 * MIN); await run(L);
  set('d1', { value: 0 }); await run(L);
  assert.strictEqual(calls.length, 0, 'external off hours after our command: no instant re-set');
  advance(19000); await run(L);
  assert.strictEqual(calls.length, 0, 'still inside SETTLE since the off');
  advance(1500); await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => [x.entityId, x.value]), [[id.d1, 0.3]], 'one re-set 20 s after the off');
  // short off (on again within SETTLE): never a command, and the clock restarts
  reset();
  L = mk();
  L.saveArea(dcfg());
  L.setLive('a1', true);
  L.ready(); await L.settle(); lastCmds();
  advance(3 * 60 * MIN); await run(L);
  set('d1', { value: 0 }); await run(L);
  advance(15000); set('d1', { value: 0.3 }); await run(L);
  advance(10000); set('d1', { value: 0 }); await run(L);
  advance(15000); await run(L);
  assert.strictEqual(calls.length, 0, 'short offs never add up');
  // dimmer target 0.01, state 0: within tolerance, nothing to send, no drift
  reset();
  L = mk();
  L.saveArea(cfg({ lamps: [{ entityId: id.d1 }], baseline: { level: 1, ctK: 2700 } }));
  L.setLive('a1', true);
  L.ready(); await L.settle(); lastCmds();
  set('d1', { value: 0 }); advance(3 * 60 * MIN); await run(L);
  advance(30000); await run(L);
  assert.strictEqual(calls.length, 0, 'tiny target: state 0 matches');
  assert.strictEqual(dstatus(), 'set');
  // dry run does not use up the 10 min window
  reset();
  L = mk();
  L.saveArea(dcfg());
  L.ready(); await run(L);
  set('d1', { value: 0.3 }); await run(L);
  advance(60000); set('d1', { value: 0 }); await run(L);
  advance(30000); await run(L);
  assert.strictEqual(dstatus(), 'wouldSet');
  L.setLive('a1', true); await run(L);
  assert.deepStrictEqual(lastCmds().map((x) => x.value), [0.3], 'going live right after dry run: the re-set is not held back');
  arbiter.setSettings({ detectManual: true });

  // --- sun mode drops the lux sensor (also one that is gone); lux mode keeps it and still refuses unknown ids
  assert.strictEqual(M.validateArea(body({ dark: { mode: 'sun', luxEntityId: id.lux } }), ctx).dark.luxEntityId, null);
  assert.strictEqual(M.validateArea(body({ dark: { mode: 'sun', luxEntityId: 'gone' } }), ctx).dark.luxEntityId, null);
  assert.strictEqual(M.validateArea(body({ dark: { mode: 'lux', luxEntityId: id.lux } }), ctx).dark.luxEntityId, id.lux);
  denies(body({ dark: { mode: 'lux', luxEntityId: 'gone' } }), /unknown entity/);

  // --- sense text
  const sense = { lux: 12, luxAt: clock.t - 5 * MIN, sunDeg: -7.25, since: clock.t, switchAt: clock.t + 5 * MIN, seen: ['Motion 1'] };
  const luxDark = { mode: 'lux', luxBelow: 20, luxAbove: 80, sunBelowDeg: -3 };
  const sde = M.senseText(sense, luxDark, true, 'de', TZ, clock.t);
  assert.match(sde, /^Helligkeit 12 lx \(vor 5 Minuten\), an unter 20, aus über 80 · Sonne -7,[23]° \(dunkel unter -3°\) · dunkel seit \d\d:\d\d · wird um \d\d:\d\d hell, wenn es so bleibt · Bewegung gemeldet: Motion 1$/);
  assert.match(M.senseText({ ...sense, switchAt: null, seen: [] }, luxDark, false, 'en', TZ, clock.t), /^Brightness 12 lx .* · Sun -7\.[23]° \(dark below -3°\) · light since \d\d:\d\d$/);
  assert.match(M.senseText({ ...sense, lux: null, luxAt: null }, luxDark, true, 'de', TZ, clock.t), /^kein Helligkeitswert · /);
  assert.match(M.senseText(sense, { mode: 'sun', sunBelowDeg: -3 }, true, 'de', TZ, clock.t), /^Sonne /);

  // --- the page view carries sense text with sensor names, never ids
  reset();
  L = mk();
  L.saveArea(cfg({ lamps: [{ entityId: id.d1 }], motionIds: [id.m1], motion: { enabled: true } }));
  set('m1', { value: true });
  L.ready(); await run(L);
  let view = L.areasView('de')[0];
  assert.match(view.senseText, /Bewegung gemeldet: Motion 1/);
  assert.ok(!Object.values(id).some((x) => view.senseText.includes(x)), 'no ids in the sense text');
  assert.strictEqual(typeof view.dark, 'boolean');

  // --- a running motion light keeps one row whose "until" moves; older rows stay as they are
  const rows = L.decisionLog('de').length;
  const until0 = L.dlog[0].reason.p.until;
  const older = JSON.stringify(L.dlog.slice(1));
  advance(2 * MIN); await run(L);
  assert.strictEqual(L.dlog.length, rows, 'no new row');
  assert.strictEqual(L.dlog[0].reason.p.until, until0 + 2 * MIN);
  assert.strictEqual(JSON.stringify(L.dlog.slice(1)), older);
  set('m1', { value: false });

  // --- hint lampsNotSet: live and a lamp that is not following; not in dry run, not when all are set
  reset();
  L = mk();
  L.saveArea(dcfg());
  set('d1', { available: false });
  L.ready(); await run(L);
  assert.ok(!L.areasView('de')[0].hints.includes('lampsNotSet'), 'dry run: no hint');
  L.setLive('a1', true); await run(L);
  assert.ok(L.areasView('de')[0].hints.includes('lampsNotSet'));
  set('d1', { available: true }); await run(L); await run(L);
  assert.ok(!L.areasView('de')[0].hints.includes('lampsNotSet'), 'all set: no hint');
  lastCmds();

  // --- external off: exactly one row and one /log line per off, with the lamp name, never an id
  arbiter.setSettings({ detectManual: false });
  const logged = [];
  reset();
  L = new Lighting({ db, bus, registry, calendar, groups, arbiter, now: () => clock.t, log: (...x) => logged.push(x) });
  L.saveArea(dcfg());
  L.setLive('a1', true);
  L.ready(); await L.settle(); lastCmds();
  const offs = () => L.dlog.filter((x) => x.reason.key === 'offOutside');
  advance(60 * MIN); await run(L);
  set('d1', { value: 0 }); await run(L);
  advance(21000); await run(L); advance(21000); await run(L); advance(MIN); await run(L);
  assert.strictEqual(offs().length, 1, 'one row per off, also over the re-set');
  assert.strictEqual(logged.length, 1);
  assert.deepStrictEqual(logged[0][2], { code: 'lighting.offOutside', params: { name: 'Dimmer 1', area: dcfg().name } });
  assert.ok(!logged[0][0].includes(id.d1));
  assert.ok(L.decisionLog('de').some((x) => x.text === 'Dimmer 1 wurde von außen ausgeschaltet'));
  assert.ok(L.decisionLog('en').some((x) => x.text === 'Dimmer 1 was switched off from outside'));
  advance(10 * MIN); set('d1', { value: 0 }); await run(L);
  assert.strictEqual(offs().length, 2, 'a new off after the lamp was on again');
  lastCmds();
  arbiter.setSettings({ detectManual: true });

  // --- the source is known to the Arbiter, priority 50
  const sources = require('../lib/core/arbiter');
  assert.strictEqual(sources.DEFAULT_PRIORITY.lighting, 50);

  L.stop();
  console.log('lighting-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
