'use strict';
// Sun & ventilation decider (docs/sunvent-spec.md section 12, phase 1a): pure module, Climate wiring, API. Fake clock, in-memory DB, Berlin.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Calendar } = require('../lib/core/calendar');
const { zonedMs } = require('../lib/core/time');
const i18n = require('../lib/core/i18n');
const astro = require('../lib/core/astro');
const { Climate } = require('../lib/climate/climate');
const { createClimateRoutes } = require('../lib/climate/routes');
const sv = require('../lib/climate/sunvent');

const TZ = 'Europe/Berlin';
const MIN = 60000;
const rad = Math.PI / 180;
const at = (m, d, h, mi = 0, y = 2026) => zonedMs({ year: y, month: m, day: d }, h * 60 + mi, TZ);
const LOC = { latitude: 52.52, longitude: 13.4 };
const clear = (elev) => (elev > 0 ? 1098 * Math.sin(elev * rad) * Math.exp(-0.057 / Math.sin(elev * rad)) : 0); // Haurwitz clear sky

(async () => {
  // ---------------------------------------------------------------- 1 validation
  {
    const db = openDb(':memory:');
    const registry = new Registry({ db, bus: new EventEmitter() });
    registry.sync('hm', [
      { deviceId: 'H1', channelIndex: 0, field: 'sp', capability: 'setpoint', name: 'Heizung', unit: '°C', value: 21, available: true, attrs: { actualTemperature: 21 } },
      { deviceId: 'T1', channelIndex: 0, field: 't', capability: 'temperature', name: 'Fuehler', unit: '°C', value: 22, available: true },
      { deviceId: 'L1', channelIndex: 0, field: 's', capability: 'switch', name: 'Lampe', unit: '', value: false, available: true },
    ]);
    const sp = registry.idFor('hm', 'H1', 0, 'sp');
    const tp = registry.idFor('hm', 'T1', 0, 't');
    const lamp = registry.idFor('hm', 'L1', 0, 's');
    const ctx = { facades: [{ id: 'f', name: 'Sued', azimuthDeg: 180 }, { id: 'roof', name: 'Dach', azimuthDeg: 180, slopeDeg: 15 }], registry };
    const ok = { name: 'Wohnzimmer Süd', facadeId: 'f', roomEntityId: sp };
    const bad = (body, p, re) => {
      try { sv.validateSunvent(body, ctx); } catch (e) { assert.strictEqual(e.path, p, `${JSON.stringify(body)} -> ${e.message}`); if (re) assert.match(e.message, re); return; }
      assert.fail(`accepted: ${JSON.stringify(body)}`);
    };
    const v = sv.validateSunvent({ areas: [ok, { ...ok, name: 'Wohnzimmer Süd', temperatureEntityId: tp, coolAboveC: 26 }, { ...ok, id: 'x', name: 'X' }] }, ctx);
    assert.deepStrictEqual(v.areas.map((a) => a.id), ['Wohnzimmer-Sued', 'Wohnzimmer-Sued-2', 'x'], 'slug ids, duplicates numbered');
    assert.strictEqual(v.areas[0].coolAboveC, 24, 'defaults filled');
    assert.strictEqual(v.areas[1].coolAboveC, 26);
    assert.strictEqual(v.warmDayC, 20);
    assert.deepStrictEqual(sv.validateSunvent({}, ctx), { warmDayC: 20, areas: [] });
    bad([], '');
    bad({ foo: 1 }, 'foo');
    bad({ areas: [{ ...ok, foo: 1 }] }, 'areas[0].foo');
    bad({ areas: [{ ...ok, facadeId: 'nope' }] }, 'areas[0].facadeId');
    bad({ areas: [{ ...ok, facadeId: 'roof' }] }, 'areas[0].facadeId', /roof cannot be used for sun protection yet/);
    bad({ areas: [{ ...ok, roomEntityId: lamp }] }, 'areas[0].roomEntityId', /setpoint/);
    bad({ areas: [{ ...ok, roomEntityId: 'zz' }] }, 'areas[0].roomEntityId');
    bad({ areas: [{ ...ok, temperatureEntityId: lamp }] }, 'areas[0].temperatureEntityId', /temperature/);
    bad({ areas: [{ ...ok, id: 'a', name: 'A' }, { ...ok, id: 'a', name: 'B' }] }, 'areas[1].id', /duplicate/);
    bad({ areas: [{ ...ok, id: 'bad id!' }] }, 'areas[0].id');
    bad({ areas: [{ facadeId: 'f', roomEntityId: sp }] }, 'areas[0].name');
    bad({ areas: [{ ...ok, openBelowWm2: 300, closeAboveWm2: 200 }] }, 'areas[0].openBelowWm2');
    bad({ areas: new Array(17).fill(ok) }, 'areas');
    for (const [k, lo, hi] of [['coolAboveC', 15, 35], ['closeAboveWm2', 0, 1500], ['closeDwellMin', 0, 240], ['openDwellMin', 0, 240], ['leadMin', 0, 180], ['glareMaxElevDeg', 5, 45], ['useSunMaxK', 0, 10], ['warmMarginK', 0, 10]]) {
      bad({ areas: [{ ...ok, [k]: lo - 1 }] }, `areas[0].${k}`);
      bad({ areas: [{ ...ok, [k]: hi + 1 }] }, `areas[0].${k}`);
      bad({ areas: [{ ...ok, [k]: '5' }] }, `areas[0].${k}`);
      sv.validateSunvent({ areas: [{ ...ok, [k]: lo, ...(k === 'closeAboveWm2' ? { openBelowWm2: 0 } : {}) }] }, ctx);
    }
    bad({ warmDayC: 9 }, 'warmDayC');
    bad({ warmDayC: 31 }, 'warmDayC');
    bad({ areas: [{ ...ok, glareGuard: 'yes' }] }, 'areas[0].glareGuard');
    assert.ok(!Object.keys({ ...sv.AREA_DEFAULTS, ...sv.DEFAULTS }).some((k) => /pass|secret|token|apikey|pins?$/i.test(k)), 'no secret-looking key names');
  }

  // ---------------------------------------------------------------- 2 wallBeam
  {
    assert.strictEqual(sv.wallBeam(500, -5, 180, 180, 172), 0, 'night');
    assert.strictEqual(sv.wallBeam(500, 2, 180, 180, 172), 0, 'sun below 3 deg');
    assert.strictEqual(sv.wallBeam(500, 40, 0, 180, 172), 0, 'sun behind the wall');
    assert.strictEqual(sv.wallBeam(500, 40, 270, 180, 172), 0, 'sun beside the wall (90 deg)');
    assert.strictEqual(sv.wallBeam(null, 40, 180, 180, 172), 0);
    const w = sv.wallBeam(170, 10, 270, 270, 172);
    assert.ok(w > 600 && w < 850, `low west, clear: ${w}`);
    assert.ok(sv.wallBeam(60, 30, 180, 180, 172) < 10, 'overcast (kt about 0.1)');
    const noon = sv.wallBeam(900, 61.4, 180, 180, 172);
    assert.ok(noon > 330 && noon < 430, `south noon, 21 June: ${noon}`);
    const winter = sv.wallBeam(290, 15, 180, 180, 355);
    assert.ok(winter > 800 && winter < 1000, `south winter: ${winter}`);
    let prev = -1;
    for (let ghi = 0; ghi <= 900; ghi += 50) { const b = sv.wallBeam(ghi, 40, 180, 180, 172); assert.ok(b >= prev - 1, `monotone in kt: ${ghi}`); prev = b; }
  }

  // ---------------------------------------------------------------- 3 Lage
  {
    const L = (maxToday, o = {}) => sv.lage({ maxToday, heatExpected: maxToday !== null && maxToday > 26, summer: false, warmDay: o.warmDay || { on: false }, warmDayC: 20, now: 0, ...o });
    assert.strictEqual(L(27).W, 2);
    assert.strictEqual(L(22).W, 1);
    assert.strictEqual(L(18).W, 0);
    let r = L(20);
    assert.strictEqual(r.W, 1);
    r = L(19.5, { warmDay: r.warmDay });
    assert.strictEqual(r.W, 1, 'warm day holds down to 19 (hysteresis)');
    assert.strictEqual(L(18.9, { warmDay: r.warmDay }).W, 0);
    assert.strictEqual(L(19.5).W, 0, 'from off it needs 20');
    // heatExpected has its own hysteresis (26 / 25), handed in as the signal
    assert.strictEqual(L(25.5, { heatExpected: true }).W, 2);
    assert.strictEqual(L(25.5, { heatExpected: false }).W, 1);
    assert.strictEqual(L(null, { summer: true }).W, 1, 'no forecast: calendar summer');
    assert.strictEqual(L(null, { summer: false }).W, 0, 'no forecast: other season');
    assert.strictEqual(L(null, { summer: true, heatExpected: true }).W, 1, 'no forecast is never 2');
  }

  // ---------------------------------------------------------------- 4 decision table
  {
    const D = (o) => sv.decide({ ep: true, heat: false, cap: false, hot: false, warm: false, W: 1, elev: 40, glareGuard: false, glareMaxElevDeg: 25, ...o });
    const eq = (o, t, useSun) => { const d = D(o); assert.deepStrictEqual([d.t, d.useSun], [t, useSun], JSON.stringify(o)); };
    for (const W of [0, 1, 2]) eq({ ep: false, W, hot: true }, 0, false);
    eq({ W: 0, heat: true }, 0, true);
    eq({ W: 0, heat: true, glareGuard: true, elev: 20 }, 1, true);
    eq({ W: 0, heat: true, glareGuard: true, elev: 30 }, 0, true);
    eq({ W: 0 }, 0, false);
    eq({ W: 0, glareGuard: true, elev: 10 }, 1, false);
    eq({ W: 0, hot: true }, 1, false);
    eq({ W: 0, cap: true, hot: true, heat: true }, 1, false);
    eq({ W: 0, cap: true }, 1, false);
    eq({ W: 1, heat: true }, 0, true);
    eq({ W: 1, heat: true, glareGuard: true, elev: 5 }, 1, true);
    eq({ W: 1 }, 1, false);
    eq({ W: 1, warm: true }, 2, false);
    eq({ W: 1, warm: true, hot: true }, 3, false);
    eq({ W: 1, heat: true, cap: true, hot: true, warm: true }, 3, false);
    eq({ W: 2 }, 2, false);
    eq({ W: 2, heat: true }, 2, false);
    eq({ W: 2, hot: true }, 3, false);
    assert.strictEqual(D({ W: 2, glareGuard: true, elev: 10 }).t, 2, 'glare guard only in W 0 and 1');
  }

  // ---------------------------------------------------------------- 5-7, 9, 10, 11 stepArea
  const A = { ...sv.AREA_DEFAULTS, id: 'a', name: 'A', facadeId: 'f', roomEntityId: 'x' };
  const X = (o) => ({ now: 0, ghi: 800, fallback: false, hasFacade: true, facAz: 180, elev: 40, azim: 180, geoOn: true, soon: false, doy: 172, W: 1, cloudPct: null, rHeat: 22.5, rCool: 22.5, S: 21, ...o });
  const feed = (st, a, x, fromMin, toMin, stepMin = 1) => { let r; for (let m = fromMin; m <= toMin; m += stepMin) r = sv.stepArea(st, a, { ...x, now: m * MIN }); return r; };
  {
    // dwell: 4:59 no, 5:00 yes
    let st = sv.newState();
    sv.stepArea(st, A, X({ now: 0 }));
    sv.stepArea(st, A, X({ now: 299000 }));
    assert.strictEqual(st.ep.on, false, '4:59');
    sv.stepArea(st, A, X({ now: 300000 }));
    assert.strictEqual(st.ep.on, true, '5:00');
    // one outlier resets the wait
    st = sv.newState();
    feed(st, A, X(), 0, 3);
    sv.stepArea(st, A, X({ now: 4 * MIN, ghi: 0 }));
    feed(st, A, X(), 5, 9);
    assert.strictEqual(st.ep.on, false, 'outlier at minute 4 restarted the 5 minutes');
    feed(st, A, X(), 10, 10);
    assert.strictEqual(st.ep.on, true);
    // broken clouds do not end the episode (20 min continuous low beam needed), 1-min ticks
    feed(st, A, X({ ghi: 20 }), 11, 25);
    sv.stepArea(st, A, X({ now: 26 * MIN }));
    feed(st, A, X({ ghi: 20 }), 27, 45);
    assert.strictEqual(st.ep.on, true, '19 minutes low, interrupted once');
    feed(st, A, X({ ghi: 20 }), 46, 47);
    assert.strictEqual(st.ep.on, false, '20 minutes continuously low ends it');
  }
  {
    // 6 ratchet: the room cools / Lage falls, the stage does not
    const st = sv.newState();
    feed(st, A, X({ rCool: 22.5 }), 0, 6);
    assert.strictEqual(st.stage, 2, 'W1 warm room');
    let r = feed(st, A, X({ rCool: 25 }), 7, 7);
    assert.strictEqual(r.stage, 3);
    r = feed(st, A, X({ rCool: 20, rHeat: 20, W: 0 }), 8, 12);
    assert.strictEqual(r.stage, 3, 'no lowering inside the episode');
    r = feed(st, A, X({ rCool: 20, rHeat: 20, W: 0, ghi: 0 }), 13, 40);
    assert.strictEqual(r.stage, 0, 'episode end resets');
    assert.strictEqual(r.useSun, false);
  }
  {
    // 7 Lage 2 by clouds: proactive, held until the geometry ends; a start in heavy cloud is not proactive; missing cloud = clear
    const o = { W: 2, ghi: 0, rCool: 20, rHeat: 20, soon: true, geoOn: false };
    let st = sv.newState();
    let r = feed(st, A, X({ ...o, cloudPct: 10 }), 0, 0);
    assert.deepStrictEqual([r.stage, r.key], [2, 'proactive']);
    r = feed(st, A, X({ ...o, cloudPct: 95, soon: false, geoOn: true }), 1, 120);
    assert.strictEqual(r.stage, 2, 'clouds do not end a W2 episode');
    r = feed(st, A, X({ ...o, cloudPct: 95, soon: false, geoOn: false }), 121, 121);
    assert.strictEqual(r.stage, 0, 'geometry over');
    st = sv.newState();
    r = feed(st, A, X({ ...o, cloudPct: 85 }), 0, 30);
    assert.strictEqual(r.stage, 0, 'starting in >=80 % cloud is not proactive');
    st = sv.newState();
    r = feed(st, A, X({ ...o, cloudPct: null }), 0, 0);
    assert.strictEqual(r.stage, 2, 'missing cloud cover counts as clear');
  }
  {
    // 9 useSun: band S-0.2 / S+1.0, cap, W2 never, S < 10 invalid
    const base = { W: 1, S: 21, rCool: 20.9 };
    let st = sv.newState();
    let r = feed(st, A, X({ ...base, rHeat: 20.9 }), 0, 6);
    assert.deepStrictEqual([r.useSun, r.stage], [false, 1], '20.9 is above S-0.2');
    st = sv.newState();
    r = feed(st, A, X({ ...base, rHeat: 20.8 }), 0, 6);
    assert.strictEqual(r.useSun, true, 'on at S-0.2');
    r = feed(st, A, X({ ...base, rHeat: 21.9 }), 7, 7);
    assert.strictEqual(r.useSun, true, 'holds below S+1.0');
    r = feed(st, A, X({ ...base, rHeat: 22 }), 8, 8);
    assert.strictEqual(r.useSun, false, 'off at S+1.0');
    assert.ok(r.stage >= 1);
    // cap: heat demand stops at C + useSunMaxK
    const s2 = sv.newState();
    r = feed(s2, A, X({ W: 0, S: 21, rHeat: 20, rCool: 26 }), 0, 6);
    assert.deepStrictEqual([r.stage, r.useSun], [0, true], 'below the cap');
    r = feed(s2, A, X({ W: 0, S: 21, rHeat: 20, rCool: 27 }), 7, 7);
    assert.deepStrictEqual([r.stage, r.useSun], [1, false], 'cap reached (C 24 + 3)');
    // W2 never
    const s3 = sv.newState();
    r = feed(s3, A, X({ W: 2, S: 21, rHeat: 19, rCool: 19 }), 0, 6);
    assert.strictEqual(r.useSun, false);
    // S below 10 (summer lock of the zones sets 5) = no heating target
    const s4 = sv.newState();
    r = feed(s4, A, X({ W: 1, S: 5, rHeat: 15, rCool: 15 }), 0, 6);
    assert.strictEqual(r.useSun, false);
    assert.strictEqual(r.stage, 1);
  }
  {
    // 10 conservatory: R_heat from the living room, R_cool from its own sensor
    const a = { ...A, coolAboveC: 26 };
    const st = sv.newState();
    let r = feed(st, a, X({ W: 0, S: 21, rHeat: 19.5, rCool: 28 }), 0, 6);
    assert.deepStrictEqual([r.stage, r.useSun], [0, true], 'room needs heat, conservatory 28 < 29');
    r = feed(st, a, X({ W: 0, S: 21, rHeat: 19.5, rCool: 29 }), 7, 7);
    assert.deepStrictEqual([r.stage, r.useSun], [1, false], 'conservatory at C+3');
    r = feed(st, a, X({ W: 0, S: 21, rHeat: 19.5, rCool: 25 }), 8, 8);
    assert.strictEqual(r.stage, 1, 'held while the sun is on');
    // the living room is warm, the conservatory is not: no heat demand
    const s2 = sv.newState();
    r = feed(s2, a, X({ W: 0, S: 21, rHeat: 22.5, rCool: 20 }), 0, 6);
    assert.deepStrictEqual([r.stage, r.useSun], [0, false]);
  }
  {
    // 11 glare guard (only with the option, W 0/1, low sun)
    const st = sv.newState();
    let r = feed(st, { ...A, glareGuard: true }, X({ W: 0, rHeat: 22.5, rCool: 20, elev: 10 }), 0, 6);
    assert.deepStrictEqual([r.stage, r.key], [1, 'glare']);
    const s2 = sv.newState();
    r = feed(s2, A, X({ W: 0, rHeat: 22.5, rCool: 20, elev: 10 }), 0, 6);
    assert.strictEqual(r.stage, 0, 'off by default');
    const s3 = sv.newState();
    r = feed(s3, { ...A, glareGuard: true }, X({ W: 0, rHeat: 22.5, rCool: 20, elev: 40 }), 0, 6);
    assert.strictEqual(r.stage, 0, 'high sun: no glare level');
    // heat demand keeps useSun while glare lifts the stage (spec: useSun stays)
    const s4 = sv.newState();
    r = feed(s4, { ...A, glareGuard: true }, X({ W: 0, rHeat: 19, rCool: 20, elev: 10 }), 0, 6);
    assert.deepStrictEqual([r.stage, r.useSun], [1, true], 'glare lifts the stage, useSun stays (spec section 4)');
  }
  {
    // 13 data loss: frozen, unavailable, no edge on return; room missing; fallback place
    const st = sv.newState();
    feed(st, A, X({ rCool: 25, rHeat: 25 }), 0, 6);
    const before = JSON.stringify(sv.persist(st));
    let r = feed(st, A, X({ ghi: null, rCool: 15, rHeat: 15 }), 7, 20);
    assert.deepStrictEqual([r.available, r.stage, r.key], [false, 3, 'noData']);
    assert.strictEqual(JSON.stringify(sv.persist(st)), before, 'latches frozen');
    r = feed(st, A, X({ fallback: true }), 21, 21);
    assert.strictEqual(r.available, false, 'fallback location');
    r = feed(st, A, X({ rCool: 25, rHeat: 25 }), 22, 22);
    assert.deepStrictEqual([r.available, r.stage], [true, 3], 'returns with the same value');
    r = sv.stepArea(st, A, X({ now: 23 * MIN, hasFacade: false }));
    assert.deepStrictEqual([r.available, r.key, r.stage], [false, 'noFacade', 3]);
    // room value missing: room latches frozen (hot stays), why.p.noRoom
    r = feed(st, A, X({ rCool: null, rHeat: null }), 24, 30);
    assert.deepStrictEqual([r.stage, r.p.noRoom], [3, true]);
    const s2 = sv.newState();
    r = feed(s2, A, X({ W: 1, rCool: null, rHeat: null }), 0, 6);
    assert.deepStrictEqual([r.stage, r.useSun, r.p.noRoom], [1, false, true], 'never known: off');
  }

  // ---------------------------------------------------------------- the world for the Climate tests
  const mkWorld = (o = {}) => {
    const clock = { t: at(6, 21, 12) };
    const db = o.db || openDb(':memory:');
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus, now: () => clock.t });
    const calendar = new Calendar({ db, now: () => clock.t });
    calendar.setHome({ ...LOC, timeZoneId: TZ });
    const pubs = { n: 0 };
    const logs = [];
    const arbiter = new Proxy({}, { get() { throw new Error('the decider must never touch the arbiter'); } });
    const climate = new Climate({ db, bus, registry, calendar, variables: null, ruleStore: null, arbiter, log: (t, l, e) => logs.push({ t, l, e }), publish: (i, p) => { pubs.n++; return registry.sync('climate', i, p); }, now: () => clock.t });
    const w = { clock, db, bus, registry, calendar, climate, pubs, logs };
    w.set = (x = {}) => {
      registry.sync('hm', [
        { deviceId: 'H1', channelIndex: 0, field: 'sp', capability: 'setpoint', name: 'Heizung Wohnzimmer', unit: '°C', room: 'Wohnzimmer', value: x.S ?? 21, available: x.S !== null, attrs: { actualTemperature: x.T ?? 21 } },
        { deviceId: 'T1', channelIndex: 0, field: 't', capability: 'temperature', name: 'Fuehler Wintergarten', unit: '°C', room: 'Wintergarten', value: x.C ?? 20, available: x.C !== null },
        { deviceId: 'R1', channelIndex: 0, field: 'sol', capability: 'solarRadiation', name: 'Solar', unit: 'W/m²', room: 'Aussen', value: x.ghi ?? 0, available: x.ghi !== null },
      ]);
      const fc = [];
      if (x.max !== undefined) fc.push({ deviceId: 'open-meteo', channelIndex: 0, field: 'temperature.maxToday', capability: 'temperature', unit: '°C', name: 'max', room: '', value: x.max, available: x.max !== null, attrs: {} });
      if (x.cloud !== undefined) fc.push({ deviceId: 'open-meteo', channelIndex: 0, field: 'cloudCover.now', capability: 'measurement', unit: '%', name: 'cloud', room: '', value: x.cloud, available: x.cloud !== null, attrs: {} });
      if (fc.length) registry.sync('forecast', fc);
    };
    w.ids = () => ({ sp: registry.idFor('hm', 'H1', 0, 'sp'), t: registry.idFor('hm', 'T1', 0, 't'), sol: registry.idFor('hm', 'R1', 0, 'sol') });
    w.setup = (area = {}, facAz = 180) => {
      w.set({ max: o.max });
      const id = w.ids();
      climate.saveSettings({ inputs: { solarRadiation: id.sol }, facades: [{ id: 'f', name: 'Sued', azimuthDeg: facAz }] });
      if (area !== null) climate.saveSunvent({ areas: [{ id: 'a', name: 'Test', facadeId: 'f', roomEntityId: id.sp, ...area }] });
      return w;
    };
    // one 5-minute-style step: set the world, tick, return the first area view
    w.step = (ms, x = {}) => {
      clock.t = ms;
      const p = astro.sunPosition(new Date(ms), LOC.latitude, LOC.longitude);
      w.set({ ghi: x.ghi === undefined ? clear(p.elevation) : x.ghi, ...x });
      climate.tick();
      return climate.sunventView().areas[0];
    };
    w.entity = (f) => registry.idFor('climate', 'area:a', 0, f);
    return w;
  };
  // run a local day in 5-minute ticks; fn(minuteOfDay) -> world values; returns [{h, stage, useSun, view}]
  const day = (w, m, d, fn, from = 0, to = 24 * 60, stepMin = 5) => {
    const out = [];
    for (let mm = from; mm < to; mm += stepMin) {
      const v = w.step(zonedMs({ year: 2026, month: m, day: d }, mm, TZ), fn(mm));
      out.push({ mm, stage: v.stage, useSun: v.useSun, v });
    }
    return out;
  };
  const seq = (tl) => tl.map((x) => `${x.stage}${x.useSun ? 'u' : ''}`).filter((s, i, a) => s !== a[i - 1]);

  // ---------------------------------------------------------------- 8 proactive with the real sun
  {
    const loc = sv.posAt(LOC);
    const e = (h, mi) => sv.geometry(at(6, 21, h, mi), loc, 90, 45);
    assert.deepStrictEqual([e(4, 30).soon, e(4, 30).geoOn], [false, false], 'east, 04:30: sun still more than 45 min from 5 deg');
    assert.deepStrictEqual([e(5, 0).soon, e(5, 0).geoOn], [true, false], 'east, 05:00: soon');
    assert.strictEqual(e(12, 0).geoOn, true, 'east, midday: still within 80 deg');
    assert.strictEqual(e(14, 0).geoOn, false);
    const wst = (h, mi) => sv.geometry(at(6, 21, h, mi), loc, 270, 45);
    assert.deepStrictEqual([wst(13, 0).soon, wst(13, 0).geoOn], [true, false], 'west, 13:00: soon');
    assert.strictEqual(wst(12, 0).soon, false, 'west, 12:00: later than 45 min');
    assert.strictEqual(wst(15, 0).geoOn, true);
    assert.strictEqual(sv.geometry(at(12, 21, 3), loc, 180, 45).soon, false, 'night, south: no');
    assert.ok(sv.dayOfYear({ year: 2026, month: 6, day: 21 }) === 172);
  }

  // ---------------------------------------------------------------- 12 seasons over a day, synthetic clear sky
  {
    // 21.12. south: heat demand all day -> 0 with useSun
    const w = mkWorld({ max: 3 }).setup();
    const tl = day(w, 12, 21, () => ({ S: 21, T: 19.5, C: 19.5 }));
    assert.deepStrictEqual(seq(tl), ['0', '0u', '0'], '21.12. south');
    assert.ok(tl.every((x) => x.stage === 0));
    assert.strictEqual(w.climate.sunventView().areas[0].lage, 0);
  }
  {
    // 21.12. conservatory: 0 with useSun until the cap, then 1, held until the sun goes
    const w = mkWorld({ max: 3 }).setup({ coolAboveC: 26, temperatureEntityId: null });
    const sensor = w.ids().t;
    w.climate.saveSunvent({ areas: [{ id: 'a', name: 'Wintergarten', facadeId: 'f', roomEntityId: w.ids().sp, temperatureEntityId: sensor, coolAboveC: 26 }] });
    const tl = day(w, 12, 21, (mm) => ({ S: 21, T: 20, C: mm < 11 * 60 ? 18 : mm < 12 * 60 ? 29.5 : 24 }));
    assert.deepStrictEqual(seq(tl), ['0', '0u', '1', '0'], '21.12. conservatory');
    const heldAt = tl.filter((x) => x.mm >= 12 * 60 && x.mm <= 13 * 60);
    assert.ok(heldAt.every((x) => x.stage === 1), 'held although the sensor fell to 24');
  }
  {
    // 21.3. cool morning, max 21: 0 with useSun -> 2 -> 3
    const w = mkWorld({ max: 21 }).setup();
    const tl = day(w, 3, 21, (mm) => ({ S: 21, T: mm < 10 * 60 ? 18 : mm < 12 * 60 ? 22.5 : 24.5, C: 18 }), 0, 24 * 60);
    const s = seq(tl);
    assert.deepStrictEqual(s.slice(0, 4), ['0', '0u', '2', '3'], `21.3. ${s}`);
    assert.strictEqual(w.climate.sunventView().areas[0].lage, 1);
  }
  {
    // 21.6. hot day east: stage 2 before the sun hits the wall
    const w = mkWorld({ max: 29 }).setup({}, 90);
    const tl = day(w, 6, 21, () => ({ S: 21, T: 22, C: 22 }), 3 * 60, 12 * 60);
    const first2 = tl.find((x) => x.stage === 2);
    const firstBeam = tl.find((x) => x.v.beam >= 200);
    assert.ok(first2 && firstBeam && first2.mm < firstBeam.mm, `proactive: stage 2 at ${first2 && first2.mm}, beam from ${firstBeam && firstBeam.mm}`);
    assert.ok(first2.mm >= 4 * 60 + 30 && first2.mm <= 5 * 60 + 5, 'started about 45 min before the sun reaches 5 deg');
    assert.ok(tl.every((x) => !x.useSun), 'W2 never use-sun');
    assert.strictEqual(tl[tl.length - 1].v.lage, 2);
  }
  {
    // 21.9. low sun in the south, room 21.5 at target 21, max 20 -> 1 while the sun is on the wall
    const w = mkWorld({ max: 20 }).setup();
    const tl = day(w, 9, 21, () => ({ S: 21, T: 21.5, C: 21.5 }));
    assert.ok(tl.some((x) => x.stage === 1), 'light shade with the sun on the wall');
    assert.ok(tl.every((x) => x.stage <= 1), 'never more at 21.5 degrees');
    assert.deepStrictEqual(tl.filter((x) => x.mm < 4 * 60 || x.mm > 21 * 60).map((x) => x.stage).filter(Boolean), [], 'night 0');
  }
  {
    // July without a forecast: calendar summer, Lage 1, never 2
    const w = mkWorld({}).setup();
    const tl = day(w, 7, 15, () => ({ S: 21, T: 23, C: 23, cloud: 10 }), 6 * 60, 20 * 60);
    assert.ok(tl.every((x) => x.v.lage === 1), 'July without a forecast is Lage 1');
    assert.ok(tl.some((x) => x.stage === 2));
    assert.ok(tl.every((x) => x.stage <= 2 || x.v.rCool >= 24));
    const a = mkWorld({}).setup();
    assert.strictEqual(day(a, 4, 15, () => ({ S: 21, T: 23, C: 23 }), 12 * 60, 12 * 60 + 5)[0].v.lage, 0, 'April without a forecast is Lage 0');
  }
  {
    // midnight with a Lage change: stage stays 0
    const w = mkWorld({ max: 22 }).setup({}, 180);
    const tl = [];
    for (let m = -120; m <= 180; m += 5) tl.push(w.step(zonedMs({ year: 2026, month: 6, day: 21 }, 24 * 60 + m, TZ), { S: 21, T: 22, C: 22, max: m < 0 ? 22 : 30 }));
    assert.ok(tl.some((v) => v.lage === 1) && tl.some((v) => v.lage === 2), 'Lage changed at midnight');
    assert.ok(tl.every((v) => v.stage === 0 && !v.useSun), 'night: stage stays 0');
  }

  // ---------------------------------------------------------------- 15 clock changes
  for (const [m, d] of [[3, 29], [10, 25]]) {
    const w = mkWorld({ max: 21 }).setup();
    const tl = day(w, m, d, (mm) => ({ S: 21, T: mm < 11 * 60 ? 19 : 24.5, C: 19 }), 0, 24 * 60);
    const s = seq(tl);
    let down = false;
    for (let i = 1; i < s.length; i++) { const a = parseInt(s[i - 1], 10); const b = parseInt(s[i], 10); if (b < a) down = true; else assert.ok(!down || b === 0, `no flutter on ${d}.${m}.: ${s}`); }
    assert.ok(s.length <= 5, `${d}.${m}.: ${s}`);
  }

  // ---------------------------------------------------------------- 14 restart with the same DB, saving resets nothing
  {
    const w = mkWorld({ max: 29 }).setup({}, 90);
    day(w, 6, 21, () => ({ S: 21, T: 25, C: 25 }), 5 * 60, 10 * 60);
    const v0 = w.climate.sunventView().areas[0];
    assert.strictEqual(v0.stage, 3, 'hot room, hot day');
    const saved = getSetting(w.db, 'climate.sunvent.state', null);
    assert.strictEqual(saved.areas.a.stage, 3);
    assert.ok(!('since' in saved.areas.a.ep), 'the dwell timer is not stored');
    // saving the area again keeps stage and latches
    w.climate.saveSunvent({ areas: [{ id: 'a', name: 'Test 2', facadeId: 'f', roomEntityId: w.ids().sp }] });
    assert.strictEqual(w.climate.sunventView().areas[0].stage, 3, 'save does not reset');
    // restart: a fresh Climate over the same db
    const w2 = Object.assign(mkWorld({ db: w.db }), {});
    w2.set({ max: 29 });
    w2.clock.t = w.clock.t;
    w2.climate.tick();
    assert.strictEqual(w2.climate.sunventView().areas[0].stage, 3, 'stage survives a restart');
    assert.strictEqual(w2.logs.filter((l) => l.e && l.e.code === 'sunvent.decision').length, 0, 'a restart is not a stage change');
    // a deleted area loses its state
    w.climate.saveSunvent({ areas: [] });
    w.climate.tick();
    assert.deepStrictEqual(getSetting(w.db, 'climate.sunvent.state', null).areas, {});
  }

  // ---------------------------------------------------------------- log, names (catalogue), 16 static
  {
    const w = mkWorld({ max: 29 }).setup({}, 90);
    day(w, 6, 21, () => ({ S: 21, T: 22, C: 22 }), 4 * 60, 8 * 60);
    const logs = w.logs.filter((l) => l.e && l.e.code === 'sunvent.decision');
    assert.ok(logs.length >= 1);
    assert.deepStrictEqual(Object.keys(logs[0].e.params), ['area', 'from', 'to', 'why', 'text']);
    assert.strictEqual(logs[0].e.params.from, 0);
    const reg = w.registry;
    const stage = reg.get(w.entity('stage'));
    const us = reg.get(w.entity('useSun'));
    assert.deepStrictEqual([stage.capability, us.capability, stage.connector, stage.room], ['measurement', 'signal', 'climate', 'Wohnzimmer']);
    const { CONTROLLABLE } = (() => { const src = fs.readFileSync(path.join(__dirname, '../lib/core/arbiter.js'), 'utf8'); return { CONTROLLABLE: /CONTROLLABLE = new Set\(\[([^\]]*)\]/.exec(src)[1] }; })();
    assert.ok(!CONTROLLABLE.includes('measurement') && !CONTROLLABLE.includes('signal'), 'outputs are not controllable');
    // catalogue: both languages, different texts, no forbidden words
    const keys = ['climate.sig.sunvent.stage', 'climate.sig.sunvent.useSun', 'log.code.sunvent.stage', ...['noFacade', 'noData', 'noSun', 'useSun', 'sunOk', 'glare', 'cap', 'mild', 'warm', 'hot', 'hotDay', 'proactive'].map((k) => `climate.sig.sunvent.why.${k}`)];
    for (const k of keys) {
      const de = i18n.t('de', k, { area: 'A', from: 0, to: 1, r: 1, c: 1 });
      const en = i18n.t('en', k, { area: 'A', from: 0, to: 1, r: 1, c: 1 });
      assert.ok(de !== k && en !== k && de !== en, `${k}: de/en`);
      assert.ok(!/Entity|Release|Override/i.test(de + en), `${k}: forbidden word`);
    }
    const src = fs.readFileSync(path.join(__dirname, '../lib/climate/sunvent.js'), 'utf8');
    for (const bad of [/arbiter/i, /command\(/, /warning\./, /\.send\(/, /require\('\.\.\/core\/(db|registry)/]) assert.ok(!bad.test(src), `sunvent.js contains ${bad}`);
    const cs = fs.readFileSync(path.join(__dirname, '../lib/climate/climate.js'), 'utf8');
    const part = cs.slice(cs.indexOf('  sunventStep('), cs.indexOf('  items() {'));
    for (const bad of [/warning\./, /arbiter/i, /command\(/, /connector\.send|sendHm|systemRequest/]) assert.ok(!bad.test(part), `the decider in climate.js touches ${bad}`);
    assert.ok(cs.indexOf('this.sunItems = this.sunventStep') > cs.indexOf('this.zoneItems = zi.items') - 1 && cs.indexOf('this.sunventStep(items') > cs.indexOf('this.zonesStep(items'), 'runs after zonesStep');
  }

  // ---------------------------------------------------------------- 17 no configuration, nothing changes
  {
    const w = mkWorld({ max: 22 }).setup(null);
    w.step(at(6, 21, 12), { S: 21, T: 22 });
    const snap = () => JSON.stringify(w.registry.list().filter((e) => e.connector === 'climate').map((e) => [e.id, e.name, w.registry.getState(e.id)]));
    const a = snap();
    w.step(at(6, 21, 12), { S: 21, T: 23 }); // same minute: only the room moved
    assert.ok(!w.registry.list().some((e) => e.connector === 'climate' && /^area:/.test(e.deviceId)), 'no area entity');
    assert.strictEqual(a, snap(), 'items unchanged');
    assert.strictEqual(getSetting(w.db, 'climate.sunvent.state', null), null, 'nothing stored');
    assert.deepStrictEqual(w.climate.sunventView().areas, []);
    assert.strictEqual(w.logs.length, 0);
  }

  // ---------------------------------------------------------------- 18 attributes stay put while numbers move
  {
    const w = mkWorld({ max: 22 }).setup();
    // get into an episode first
    for (let m = 0; m <= 8; m++) w.step(at(6, 21, 11, m), { S: 21, T: 22.3, C: 22.3, ghi: 800, cloud: 10 });
    const ids = [w.entity('stage'), w.entity('useSun')];
    const ev = [];
    w.bus.on('state.changed', (e) => { if (ids.includes(e.entityId)) ev.push(e); });
    const a0 = JSON.stringify(w.registry.get(ids[0]) && w.registry.getState(ids[0]).attrs);
    for (let m = 9; m < 40; m++) w.step(at(6, 21, 11, m), { S: 21, T: 22.3 + (m % 3) * 0.2, C: 22.3, ghi: 700 + m * 3, cloud: 10 + m % 7 });
    assert.strictEqual(ev.length, 0, `no state.changed for live-number changes (${ev.length})`);
    assert.strictEqual(JSON.stringify(w.registry.getState(ids[0]).attrs), a0);
    const v = w.climate.sunventView().areas[0];
    assert.ok(typeof v.beam === 'number' && typeof v.rHeat === 'number', 'live numbers are in the API view');
    assert.ok(v.whyText && v.entityIds.stage === ids[0]);
    // a full publish keeps the area items (no 'missing' flicker)
    assert.ok(w.registry.get(ids[0]).present && w.registry.getState(ids[0]).available);
  }

  // data loss through the real wiring: value stays, available false, the same value coming back is no edge
  {
    const w = mkWorld({ max: 22 }).setup();
    for (let m = 0; m <= 8; m++) w.step(at(6, 21, 11, m), { S: 21, T: 23, C: 23, ghi: 800 });
    const id = w.entity('stage');
    const ev = [];
    const before = w.registry.getState(id);
    assert.deepStrictEqual([before.value, before.available], [2, true]);
    w.step(at(6, 21, 11, 9), { S: 21, T: 23, C: 23, ghi: null });
    const mid = w.registry.getState(id);
    assert.deepStrictEqual([mid.value, mid.available], [2, false], 'last value, not reachable');
    assert.strictEqual(w.climate.sunventView().areas[0].why.key, 'noData');
    w.bus.on('state.changed', (e) => { if (e.entityId === id) ev.push(e); });
    w.step(at(6, 21, 11, 10), { S: 21, T: 23, C: 23, ghi: 800 });
    assert.deepStrictEqual([w.registry.getState(id).value, w.registry.getState(id).available], [2, true]);
    assert.ok(ev.every((e) => e.prev && e.prev.value === e.value), 'the value did not change on return');
  }

  // ---------------------------------------------------------------- 19 API
  {
    const w = mkWorld({ max: 22 }).setup(null);
    const cr = createClimateRoutes({ climate: w.climate });
    const call = async (method, url, body) => {
      const out = {};
      out.handled = await cr({ method }, { writeHead() {}, end() {} }, { url, rawBody: typeof body === 'string' ? body : JSON.stringify(body), json: (d, st = 200) => { out.status = st; out.json = d; } });
      return out;
    };
    const id = w.ids();
    const good = { warmDayC: 21, areas: [{ name: 'Süd', facadeId: 'f', roomEntityId: id.sp }] };
    const put = await call('PUT', '/api/v1/climate/sunvent', good);
    assert.strictEqual(put.status, 200, JSON.stringify(put.json));
    assert.strictEqual(put.json.settings.warmDayC, 21);
    assert.strictEqual(put.json.areas[0].id, 'Sued');
    assert.ok(w.registry.idFor('climate', 'area:Sued', 0, 'stage'), 'entities exist after the save (same publish)');
    const get = await call('GET', '/api/v1/climate/sunvent');
    assert.strictEqual(get.status, 200);
    assert.strictEqual(get.json.timeZone, TZ);
    const dump = () => JSON.stringify([getSetting(w.db, 'climate.sunvent', null), getSetting(w.db, 'climate.sunvent.state', null), w.registry.list().map((e) => e.id)]);
    const b0 = dump();
    for (const body of [{ areas: [{ ...good.areas[0], facadeId: 'zz' }] }, { areas: [{ ...good.areas[0], leadMin: 999 }] }, { nope: 1 }, [], '{x']) {
      const r = await call('PUT', '/api/v1/climate/sunvent', body);
      assert.strictEqual(r.status, 400, JSON.stringify(body));
      assert.ok(typeof r.json.error === 'string' && 'path' in r.json);
    }
    assert.strictEqual((await call('PUT', '/api/v1/climate/sunvent', { areas: [{ ...good.areas[0], leadMin: 999 }] })).json.path, 'areas[0].leadMin');
    assert.strictEqual(dump(), b0, '400 writes nothing');
    // the what-if endpoint is pure
    const snap = () => JSON.stringify([w.registry.list().map((e) => [e.id, w.registry.getState(e.id)]), getSetting(w.db, 'climate.sunvent', null), getSetting(w.db, 'climate.sunvent.state', null)]);
    const s0 = snap();
    const p0 = w.pubs.n;
    const t1 = await call('POST', '/api/v1/climate/sunvent/test', { beamWm2: 500, elevDeg: 40, sunOnWall: true, R_heat: 22.5, R_cool: 25, S: 21, maxTodayC: 22, cloudPct: 10, season: 'summer' });
    assert.strictEqual(t1.status, 200, JSON.stringify(t1.json));
    assert.deepStrictEqual([t1.json.stage, t1.json.useSun, t1.json.lage], [3, false, 1]);
    const t2 = await call('POST', '/api/v1/climate/sunvent/test', { beamWm2: 500, R_heat: 19, R_cool: 19, S: 21, maxTodayC: 10 });
    assert.deepStrictEqual([t2.json.stage, t2.json.useSun], [0, true]);
    const t3 = await call('POST', '/api/v1/climate/sunvent/test', { beamWm2: 0, soon: true, maxTodayC: 30 });
    assert.deepStrictEqual([t3.json.stage, t3.json.lage], [2, 2], 'proactive what-if');
    assert.strictEqual((await call('POST', '/api/v1/climate/sunvent/test', { beamWm2: 'x' })).status, 400);
    assert.strictEqual((await call('POST', '/api/v1/climate/sunvent/test', { season: 'monsoon' })).status, 400);
    assert.strictEqual(w.pubs.n, p0, 'no publish');
    assert.strictEqual(snap(), s0, 'registry and settings unchanged');
    // 401 without a session when the admin password is on; the route never sees the call
    const { createAuth } = require('../lib/web/auth');
    const { createAdminServer } = require('../lib/web/admin');
    const adb = openDb(':memory:');
    const abus = new EventEmitter();
    let reached = 0;
    const server = createAdminServer({ registry: new Registry({ db: adb, bus: abus }), bus: abus, getStatus: () => ({}), arbiter: { command: async () => ({}) }, auth: createAuth({ db: adb }), captureFile: null, routes: [async (req, res, c) => { if (c.url.startsWith('/api/v1/climate/sunvent')) reached++; return cr(req, res, c); }] });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const J = { 'Content-Type': 'application/json' };
    const hreq = (method, p, body) => new Promise((resolve, reject) => { const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: J }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); q.on('error', reject); q.end(body); });
    await hreq('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await hreq('POST', '/api/v1/auth/confirm', '{}');
    assert.strictEqual(await hreq('GET', '/api/v1/climate/sunvent'), 401);
    assert.strictEqual(await hreq('PUT', '/api/v1/climate/sunvent', JSON.stringify(good)), 401);
    assert.strictEqual(await hreq('POST', '/api/v1/climate/sunvent/test', '{}'), 401);
    assert.strictEqual(reached, 0, 'no route reached without a session');
    server.close();
  }

  console.log('climate-sunvent: ok');
})().catch((e) => { console.error(e); process.exit(1); });
