'use strict';
// PV forecast with module fields (lib/connectors/forecast/pv.js) and the forecast routes for pv.arrays + preview. No network.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { zonedMs } = require('../lib/core/time');
const astro = require('../lib/core/astro');
const pvLib = require('../lib/connectors/forecast/pv');
const { ForecastConnector, parse } = require('../lib/connectors/forecast/ForecastConnector');
const { createForecastRoutes, validPv } = require('../lib/connectors/forecast/routes');
const wuf = require('../lib/connectors/forecast/wunderground');

const TZ = 'Europe/Berlin';
const loc = { latitude: 50.1, longitude: 8.7, timeZoneId: TZ, fallback: false };
const dayOf = (y, m, d) => zonedMs({ year: y, month: m, day: d }, 0, TZ) / 1000;
const arr = (o) => ({ name: 'F', kWp: 5, tiltDeg: 30, azimuthDeg: 180, shade: [], ...o });
const PR = 0.8;
const clearAt = (dayStart) => (i) => pvLib.clearSkyGhi(Math.sin(astro.sunPosition(new Date((dayStart + i * 3600 + 1800) * 1000), loc.latitude, loc.longitude).elevation * Math.PI / 180));
const run = (day, arrays, extra = {}, ghiAt) => pvLib.hourly({ ghiAt: ghiAt || clearAt(day), dayStartSec: day, n: 24, pv: { kWp: 0, performanceRatio: PR, arrays, inverterKw: 0, ...extra }, loc });
const sum = (a) => a.reduce((x, y) => x + y, 0);
const argmax = (a) => a.indexOf(Math.max(...a));
const JUN = dayOf(2026, 6, 21);
const DEC = dayOf(2026, 12, 21);

(async () => {
  // helpers
  assert.strictEqual(pvLib.pvConfigured({ kWp: 0, arrays: [] }), false);
  assert.strictEqual(pvLib.pvConfigured({ kWp: 3 }), true);
  assert.strictEqual(pvLib.pvConfigured({ kWp: 0, arrays: [arr()] }), true);
  assert.strictEqual(pvLib.totalKWp({ kWp: 9, arrays: [arr({ kWp: 2 }), arr({ kWp: 3 })] }), 5);
  assert.strictEqual(pvLib.totalKWp({ kWp: 9 }), 9);
  assert.strictEqual(pvLib.clearSkyGhi(0), 0);
  assert.ok(pvLib.clearSkyGhi(1) > 900 && pvLib.clearSkyGhi(1) < 1100);

  // 1: flat, no shade = GHI * kWp * PR by day (anchor); GHI 600 in every slot
  const flat = run(JUN, [arr({ tiltDeg: 0 })], {}, () => 600);
  for (const i of [10, 11, 12, 13, 14, 15]) assert.ok(Math.abs(flat.total[i] - 0.6 * 5 * PR) < 1e-9, `flat slot ${i}`);

  // 5: night hours are 0 even with GHI > 0
  for (const i of [0, 1, 23]) assert.strictEqual(flat.total[i], 0, `night slot ${i}`);
  assert.strictEqual(run(DEC, [arr()], {}, () => 500).total[2], 0);

  // 3: orientation, season
  const day = (d, o) => run(d, [arr(o)], {}, clearAt(d));
  const sJ = day(JUN, {}); const hJ = day(JUN, { tiltDeg: 0 }); const nJ = day(JUN, { azimuthDeg: 0 });
  // midsummer at 50 N: a 30 degree south roof and a flat one are within a few percent (physics), both well above north
  assert.ok(sum(sJ.total) > 0.95 * sum(hJ.total) && sum(hJ.total) > sum(nJ.total) * 1.1, 'June: south ~ flat > north');
  const sD = day(DEC, {}); const hD = day(DEC, { tiltDeg: 0 }); const nD = day(DEC, { azimuthDeg: 0 });
  assert.ok(sum(sD.total) > sum(hD.total) && sum(hD.total) > sum(nD.total), 'December: south > flat > north');
  assert.ok(sum(sD.total) / sum(hD.total) > 1.5, 'December south/flat');
  assert.ok(sum(nD.total) < 0.6 * sum(hD.total), 'December north');
  const eJ = day(JUN, { azimuthDeg: 90 }); const wJ = day(JUN, { azimuthDeg: 270 });
  assert.ok(argmax(sJ.total) === 13 || argmax(sJ.total) === 12, `south peak ${argmax(sJ.total)}`); // 13-14 CEST
  assert.ok(argmax(eJ.total) < argmax(sJ.total) && argmax(wJ.total) > argmax(sJ.total), 'east before south before west');

  // 4: shade windows
  const base = sJ.total;
  const garden = day(JUN, { shade: [{ fromAzDeg: 200, toAzDeg: 300, belowElevDeg: 90 }] }).total;
  let inWin = 0;
  for (let i = 0; i < 24; i++) {
    const s = sJ.sun[i];
    if (s.elev > 10 && s.az > 205 && s.az < 295) { inWin++; assert.ok(garden[i] > 0 && garden[i] < base[i], `shaded slot ${i}`); }
  }
  assert.ok(inWin >= 2);
  const all = day(JUN, { shade: [{ fromAzDeg: 0, toAzDeg: 360, belowElevDeg: 90 }] }).total;
  const wrap = day(JUN, { shade: [{ fromAzDeg: 100, toAzDeg: 80, belowElevDeg: 90 }] }).total; // over north: everything but 80..100
  assert.ok(sum(all) > 0 && sum(all) < sum(base));
  assert.ok(sum(wrap) < sum(base) * 0.9 && sum(wrap) >= sum(all), 'window over north works');
  const north = day(JUN, { shade: [{ fromAzDeg: 330, toAzDeg: 30, belowElevDeg: 90 }] }).total; // no sun there in June at 50N: unchanged
  assert.deepStrictEqual(north, base);
  const low = (d) => day(d, { shade: [{ fromAzDeg: 0, toAzDeg: 360, belowElevDeg: 20 }] }).total;
  assert.ok(sum(low(DEC)) < sum(sD.total) * 0.99, 'December sun below 20 degrees is shaded');
  assert.ok(Math.abs(low(JUN)[13] - base[13]) < 1e-9, 'June noon sun is above 20 degrees');

  // 6: inverter limit
  const big = run(JUN, [arr({ kWp: 10 })]).total;
  const cap = run(JUN, [arr({ kWp: 10 })], { inverterKw: 2 }).total;
  assert.ok(Math.max(...big) > 2 && Math.max(...cap) === 2);
  assert.deepStrictEqual(run(JUN, [arr({ kWp: 10 })], { inverterKw: 0 }).total, big);

  // 7: DST days
  for (const [d, n] of [[dayOf(2026, 3, 29), 23], [dayOf(2026, 10, 25), 25]]) {
    const r = pvLib.hourly({ ghiAt: () => 300, dayStartSec: d, n, pv: { performanceRatio: PR, arrays: [arr()], inverterKw: 0 }, loc });
    assert.strictEqual(r.total.length, n); assert.strictEqual(r.sun.length, n); assert.strictEqual(r.perArray[0].length, n);
  }
  // not covered -> null
  assert.strictEqual(pvLib.hourly({ ghiAt: (i) => (i === 3 ? undefined : 1), dayStartSec: JUN, n: 24, pv: { performanceRatio: PR, arrays: [arr()] }, loc }), null);

  // connector: 2 old setting = old numbers; with fields the connector follows pv.hourly
  const N = 72;
  const fixture = (d0) => ({ hourly: {
    time: Array.from({ length: N }, (_, k) => d0 + k * 3600), temperature_2m: Array(N).fill(10), precipitation: Array(N).fill(0), cloud_cover: Array(N).fill(0),
    shortwave_radiation: Array.from({ length: N }, (_, k) => k * 100), wind_speed_10m: Array(N).fill(1), wind_gusts_10m: Array(N).fill(1) } });
  const fetches = [];
  let published = 0;
  const bus = new EventEmitter();
  const mkFc = (pv, extra = {}) => {
    const db = openDb(':memory:');
    setSetting(db, 'forecast', { enabled: true, intervalMin: 60, staleAfterMin: 180, timeoutMs: 1000, pv, ...extra });
    setSetting(db, 'forecast.cache', { fetchedAt: JUN * 1000, fc: parse(fixture(JUN)) });
    const c = new ForecastConnector({ db, now: () => JUN * 1000, getLocation: () => loc, publish: () => { published++; }, fetchImpl: async (u) => { fetches.push(u); throw new Error('no network'); } });
    return { c, db };
  };
  const old = mkFc({ kWp: 10, performanceRatio: 0.8 }).c.pvHours(JUN, 24);
  assert.deepStrictEqual(old, Array.from({ length: 24 }, (_, i) => (((i + 1) * 100) / 1000) * 10 * 0.8));
  assert.deepStrictEqual(mkFc({ kWp: 10, performanceRatio: 0.8, arrays: [], inverterKw: 0 }).c.pvHours(JUN, 24), old);
  const withArr = mkFc({ kWp: 10, performanceRatio: 0.8, arrays: [arr({ tiltDeg: 0, kWp: 4 })], inverterKw: 0 }).c;
  const h = withArr.pvHours(JUN, 24);
  assert.strictEqual(h.length, 24);
  assert.ok(Math.abs(h[12] - (1300 / 1000) * 4 * 0.8) < 1e-9, 'flat field: ghi*kWp*PR at noon (kWp 10 ignored)');
  assert.strictEqual(h[0], 0);
  assert.strictEqual(mkFc({ kWp: 0, performanceRatio: 0.8, arrays: [arr()] }).c.pvHours(JUN, 24).length, 24);

  // 8: Wunderground with fields: pvEnergy rows exist and are null
  const rows = wuf.rowsFrom({ segs: [], days: [] }, { nowMs: 0, tz: TZ, kWp: pvLib.totalKWp({ arrays: [arr()] }) });
  assert.ok(rows.some((r) => r[0] === 'pvEnergy.today' && r[3] === null));
  const wuC = mkFc({ kWp: 0, performanceRatio: 0.8, arrays: [arr()], inverterKw: 0 }, { provider: 'wunderground' }).c;
  assert.strictEqual(wuC.pvHours(JUN, 24), null);

  // shadeTimes: clock-time windows (local, plant zone)
  {
    const garden = (st, sh) => arr({ azimuthDeg: 180, shadeTimes: st, shade: sh || [] });
    const free = run(JUN, [garden([])]).total;
    const tw = run(JUN, [garden([{ from: '15:00', to: '18:00' }])]);
    const tl = tw.total;
    // JUN 2026 is CEST: slot i starts at local hour i
    for (const i of [15, 16, 17]) assert.ok(tl[i] > 0 && tl[i] < free[i], `time shade slot ${i}`);
    for (const i of [8, 9, 10, 11, 12, 13, 14, 18]) assert.strictEqual(tl[i], free[i], `outside slot ${i}`);
    assert.deepStrictEqual([14, 15, 17, 18].map((i) => tw.shaded[0][i]), [false, true, true, false]);
    // combined with a direction window: shade when either applies
    const az = run(JUN, [garden([], [{ fromAzDeg: 60, toAzDeg: 100, belowElevDeg: 90 }])]).total;
    const both = run(JUN, [garden([{ from: '15:00', to: '18:00' }], [{ fromAzDeg: 60, toAzDeg: 100, belowElevDeg: 90 }])]).total;
    for (let i = 0; i < 24; i++) assert.ok(both[i] <= Math.min(tl[i], az[i]) + 1e-12, `combined slot ${i}`);
    assert.ok(both[7] < free[7] && both[16] < free[16], 'both kinds act');
    // DST: the sample clock is the wall clock, also after the switch (2026-03-29 has 23 hours, 2026-10-25 has 25)
    const D1 = dayOf(2026, 3, 29); const D2 = dayOf(2026, 10, 25); const D3 = dayOf(2026, 1, 15);
    for (const [d, n] of [[D1, 23], [D2, 25], [D3, 24]]) {
      const f0 = pvLib.hourly({ ghiAt: clearAt(d), dayStartSec: d, n, pv: { kWp: 0, performanceRatio: PR, arrays: [garden([])], inverterKw: 0 }, loc }).total;
      const f1 = pvLib.hourly({ ghiAt: clearAt(d), dayStartSec: d, n, pv: { kWp: 0, performanceRatio: PR, arrays: [garden([{ from: '12:00', to: '13:00' }])], inverterKw: 0 }, loc }).total;
      // wall clock 12:00 is slot 11 on the 23 h day (after the switch), slot 12 otherwise (25 h day: the repeated hour is before 12:00 -> slot 13)
      const slot = n === 23 ? 11 : n === 25 ? 13 : 12;
      f0.forEach((v, i) => { if (i === slot) assert.ok(f1[i] < v, `dst ${n} shaded slot`); else assert.strictEqual(f1[i], v, `dst ${n} slot ${i}`); });
    }
  }

  // beamPct: share of the direct beam that still arrives per window
  {
    const garden = (o) => arr({ azimuthDeg: 180, ...o });
    const sky = (p) => [{ fromAzDeg: 0, toAzDeg: 360, belowElevDeg: 90, ...(p === undefined ? {} : { beamPct: p }) }];
    const TW = (p) => [{ from: '15:00', to: '18:00', ...(p === undefined ? {} : { beamPct: p }) }];
    for (const d of [JUN, DEC]) {
      assert.deepStrictEqual(run(d, [garden({ shade: sky(0) })]), run(d, [garden({ shade: sky() })]), 'beamPct 0 = no key');
      assert.deepStrictEqual(run(d, [garden({ shadeTimes: TW(0) })]), run(d, [garden({ shadeTimes: TW() })]), 'beamPct 0 time = no key');
      const open = run(d, [garden()]);
      const full = run(d, [garden({ shade: sky(100) })]);
      assert.deepStrictEqual(full, open, 'beamPct 100 = no window');
      assert.ok(full.shaded[0].every((x) => x === false));
      assert.deepStrictEqual(run(d, [garden({ shadeTimes: TW(100) })]), open);
    }
    const cases = [
      ['south June', JUN, { tiltDeg: 30, azimuthDeg: 180 }, sky],
      ['south December', DEC, { tiltDeg: 30, azimuthDeg: 180 }, sky],
      ['west field 15-18 June', JUN, { tiltDeg: 30, azimuthDeg: 270 }, (p) => TW(p)],
    ];
    for (const [name, d, o, mk] of cases) {
      const key = mk === sky ? 'shade' : 'shadeTimes';
      const P = {}; for (const p of [0, 20, 50, 100]) P[p] = run(d, [arr({ ...o, [key]: mk(p) })]);
      const sunUp = P[0].sun;
      for (let i = 0; i < 24; i++) {
        if (name.startsWith('west') && !(i >= 15 && i < 18)) { assert.strictEqual(P[0].total[i], P[100].total[i], `${name} outside ${i}`); continue; }
        if (sunUp[i].elev <= 10) continue;
        const a = P[0].total[i]; const b = P[100].total[i];
        assert.ok(Math.abs(P[50].total[i] - (a + b) / 2) < 1e-9, `${name} p50 linear ${i}`);
        assert.ok(Math.abs(P[20].total[i] - (a + 0.2 * (b - a))) < 1e-9, `${name} p20 linear ${i}`);
        assert.ok(a <= P[20].total[i] && P[20].total[i] <= P[50].total[i] && P[50].total[i] <= b, `${name} monotone ${i}`);
      }
      const t = [0, 20, 50, 100].map((p) => sum(P[p].total));
      assert.ok(t[0] < t[1] && t[1] < t[2] && t[2] < t[3], `${name} day sums strictly between`);
    }
    // weather: clear sky loses most (diffuse comes from the sun side), overcast hardly cares
    {
      const at = (ghiAt, p) => run(JUN, [arr({ shade: sky(p) })], {}, ghiAt).total[13];
      const clr = clearAt(JUN); const ovc = (i) => 0.15 * clr(i);
      assert.ok(at(clr, 0) / at(clr, 100) < 0.15, `clear p0 ${at(clr, 0) / at(clr, 100)}`);
      const r20 = at(clr, 20) / at(clr, 100);
      assert.ok(r20 > 0.18 && r20 < 0.35, `clear p20 ${r20}`);
      assert.ok(at(ovc, 0) / at(ovc, 100) > 0.95, `overcast p0 ${at(ovc, 0) / at(ovc, 100)}`);
    }
    // several windows: the smallest beamPct wins
    {
      const one = run(JUN, [arr({ shade: [{ fromAzDeg: 0, toAzDeg: 360, belowElevDeg: 90, beamPct: 30 }] })]);
      const two = run(JUN, [arr({ shade: [{ fromAzDeg: 0, toAzDeg: 360, belowElevDeg: 90, beamPct: 30 }], shadeTimes: [{ from: '00:00', to: '23:59', beamPct: 60 }] })]);
      assert.deepStrictEqual(two, one, '30 + 60 = 30');
      const z = run(JUN, [arr({ shade: [{ fromAzDeg: 0, toAzDeg: 360, belowElevDeg: 90 }] })]);
      const hz = run(JUN, [arr({ shade: [{ fromAzDeg: 0, toAzDeg: 360, belowElevDeg: 90 }, { fromAzDeg: 0, toAzDeg: 360, belowElevDeg: 90, beamPct: 100 }] })]);
      assert.deepStrictEqual(hz, z, '100 over 0 = 0');
    }
    // edge cases
    {
      const f = (p) => run(JUN, [arr({ tiltDeg: 0, shade: sky(p) })], {}, () => 600).total[12];
      assert.ok(f(0) <= f(50) && f(50) <= f(100) && f(0) < f(100), 'flat GHI 600');
      const base = run(JUN, [arr({ azimuthDeg: 0 })]).total;
      assert.deepStrictEqual(run(JUN, [arr({ azimuthDeg: 0, shade: [{ fromAzDeg: 330, toAzDeg: 30, belowElevDeg: 90, beamPct: 50 }] })]).total, base);
    }
  }

  // validPv
  const cur = { kWp: 0, performanceRatio: 0.8, arrays: [], inverterKw: 0 };
  assert.deepStrictEqual(validPv({}, cur), cur);
  const keep = { ...cur, arrays: [arr()] };
  assert.deepStrictEqual(validPv({ kWp: 5 }, keep).arrays, keep.arrays);
  assert.deepStrictEqual(validPv({ arrays: [] }, keep).arrays, []);
  {
    const w = (p) => [arr({ shade: [{ fromAzDeg: 0, toAzDeg: 360, belowElevDeg: 90, beamPct: p }] })];
    const t = (p) => [arr({ shadeTimes: [{ from: '15:00', to: '18:00', beamPct: p }] })];
    for (const p of [0, 1, 100]) { validPv({ arrays: w(p) }, cur); validPv({ arrays: t(p) }, cur); }
    assert.strictEqual('beamPct' in validPv({ arrays: w(0) }, cur).arrays[0].shade[0], false);
    assert.strictEqual('beamPct' in validPv({ arrays: t(0) }, cur).arrays[0].shadeTimes[0], false);
    assert.strictEqual(validPv({ arrays: w(7) }, cur).arrays[0].shade[0].beamPct, 7);
    for (const p of [101, -1, '20', NaN, Infinity, 12.5, null, true]) {
      assert.throws(() => validPv({ arrays: w(p) }, cur), /beamPct/, `shade ${String(p)}`);
      assert.throws(() => validPv({ arrays: t(p) }, cur), /beamPct/, `time ${String(p)}`);
    }
  }

  // routes
  const db = openDb(':memory:');
  const registry = new Registry({ db, bus });
  let clock = JUN * 1000 + 3600000 * 10;
  const fc = new ForecastConnector({ db, now: () => clock, getLocation: () => loc, publish: () => { published++; }, fetchImpl: async (u) => { fetches.push(u); throw new Error('no network'); } });
  setSetting(db, 'forecast.cache', { fetchedAt: clock, fc: parse(fixture(JUN)) });
  fc._loadCache();
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({}) });
  const auth = createAuth({ db });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createForecastRoutes({ forecast: fc })] });
  await new Promise((r) => admin.listen(0, '127.0.0.1', r));
  const port = admin.address().port;
  const req = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d, headers: res.headers })); });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  await req('POST', '/api/v1/auth/password', { headers: J, body: JSON.stringify({ password: 'longenough', password2: 'longenough' }) });
  await req('POST', '/api/v1/auth/confirm', { headers: J, body: '{}' });
  const cookie = /ac_session=[0-9a-f]+/.exec((await req('POST', '/login', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=longenough' })).headers['set-cookie'][0])[0];
  const A = { Cookie: cookie, ...J };
  const put = (b) => req('PUT', '/api/v1/forecast/settings', { headers: A, body: JSON.stringify(b) });
  const prev = (b, headers = A) => req('POST', '/api/v1/forecast/pv/preview', { headers, body: JSON.stringify(b) });
  const stored = () => JSON.stringify(getSetting(db, 'forecast', null));

  // preview without session
  assert.strictEqual((await prev({ date: '2026-06-21', sky: 'clear' }, J)).status, 401);

  const g = (o) => ({ name: 'Süd', kWp: 5, tiltDeg: 30, azimuthDeg: 180, shade: [], ...o });
  const bad = [
    { arrays: [g({ tiltDeg: 91 })] }, { arrays: [g({ azimuthDeg: -1 })] }, { arrays: [g({ azimuthDeg: 361 })] }, { arrays: [g({ kWp: 0 })] },
    { arrays: Array.from({ length: 9 }, () => g({ kWp: 1 })) }, { arrays: [{ ...g(), x: 1 }] },
    { arrays: [g({ shade: [{ fromAzDeg: 90, toAzDeg: 90, belowElevDeg: 90 }] })] }, { arrays: [g({ kWp: 60 }), g({ kWp: 50 })] },
    { arrays: [g({ name: '  ' })] }, { arrays: [g({ kWp: '5' })] }, { arrays: [g({ tiltDeg: '30' })] }, { arrays: [g({ name: 'x'.repeat(41) })] },
    { arrays: [g({ shade: [{ fromAzDeg: 1, toAzDeg: 2, belowElevDeg: 91 }] })] }, { arrays: [g({ shade: Array.from({ length: 7 }, () => ({ fromAzDeg: 1, toAzDeg: 2, belowElevDeg: 5 })) })] },
    { arrays: 'no' }, { inverterKw: 101 }, { inverterKw: '3' },
  ];
  const before = stored();
  for (const pv of bad) {
    const r = await put({ pv });
    assert.strictEqual(r.status, 400, JSON.stringify(pv).slice(0, 80));
    assert.strictEqual(JSON.parse(r.body).code, 'forecast.pv');
    assert.strictEqual(stored(), before, 'nothing stored');
  }
  const msg = JSON.parse((await put({ pv: { arrays: [g({ tiltDeg: 91 })] } })).body).error;
  assert.strictEqual(msg, 'pv.arrays[0].tiltDeg must be 0 to 90');

  const good = { kWp: 3, performanceRatio: 0.8, inverterKw: 4, arrays: [g({ shade: [{ fromAzDeg: 200, toAzDeg: 300, belowElevDeg: 90 }] }), g({ name: 'Nord', azimuthDeg: 0 })] };
  assert.strictEqual((await put({ pv: good })).status, 200);
  assert.deepStrictEqual(fc.settings().pv, good);
  assert.deepStrictEqual(getSetting(db, 'forecast', null).pv, good);
  assert.strictEqual((await put({ pv: { kWp: 5 } })).status, 200);
  assert.deepStrictEqual(fc.settings().pv.arrays, good.arrays);
  assert.strictEqual(fc.settings().pv.kWp, 5);

  // preview: pure
  const setBefore = stored(); const cacheBefore = JSON.stringify(getSetting(db, 'forecast.cache', null)); const regBefore = JSON.stringify(registry.list()); const pubBefore = published; const fetchBefore = fetches.length;
  const ok = await prev({ pv: good, date: '2026-06-21', sky: 'clear' });
  assert.strictEqual(ok.status, 200);
  const o = JSON.parse(ok.body);
  assert.strictEqual(o.covered, true); assert.strictEqual(o.n, 24); assert.strictEqual(o.perArray.length, 2); assert.ok(o.dayTotal > 0);
  const f = JSON.parse((await prev({ date: '2026-06-21', sky: 'forecast' })).body);
  assert.strictEqual(f.covered, true);
  const far = JSON.parse((await prev({ date: '2026-09-01', sky: 'forecast' })).body);
  assert.strictEqual(far.covered, false);
  assert.strictEqual(stored(), setBefore); assert.strictEqual(JSON.stringify(getSetting(db, 'forecast.cache', null)), cacheBefore);
  assert.strictEqual(JSON.stringify(registry.list()), regBefore); assert.strictEqual(published, pubBefore); assert.strictEqual(fetches.length, fetchBefore);
  for (const b of [{ date: '2026-02-30', sky: 'clear' }, { date: 'x', sky: 'clear' }, { date: '2026-06-21', sky: 'rain' }, { date: '2020-01-01', sky: 'clear' }, { date: '2028-01-01', sky: 'clear' }, {}]) {
    const r = await prev(b);
    assert.strictEqual(r.status, 400, JSON.stringify(b)); assert.strictEqual(JSON.parse(r.body).code, 'forecast.preview');
  }
  assert.strictEqual(JSON.parse((await prev({ pv: { arrays: [g({ tiltDeg: 91 })] }, date: '2026-06-21', sky: 'clear' })).body).code, 'forecast.pv');
  loc.fallback = true;
  assert.strictEqual((await prev({ date: '2026-06-21', sky: 'clear' })).status, 400);
  loc.fallback = false;
  assert.strictEqual(stored(), setBefore);

  // shadeTimes routes
  {
    const st = (x) => ({ arrays: [g({ shadeTimes: x })] });
    const badT = [
      st([{ from: '9:00', to: '10:00' }]), st([{ from: '15:00', to: '24:00' }]), st([{ from: '15:60', to: '16:00' }]), st([{ from: '15:00', to: '15:00' }]),
      st([{ from: '16:00', to: '15:00' }]), st(Array.from({ length: 7 }, (_, i) => ({ from: `0${i}:00`, to: `0${i}:30` }))), st([{ from: '15:00', to: '16:00', x: 1 }]),
      st([{ from: 1500, to: 1600 }]), st([{ from: '15:00' }]), st('15:00'), st([null]),
    ];
    const b0 = stored();
    for (const pv of badT) {
      const r = await put({ pv });
      assert.strictEqual(r.status, 400, JSON.stringify(pv).slice(0, 90)); assert.strictEqual(JSON.parse(r.body).code, 'forecast.pv'); assert.strictEqual(stored(), b0);
    }
    assert.strictEqual(JSON.parse((await put({ pv: st([{ from: '15:00', to: '15:60' }]) })).body).error, 'pv.arrays[0].shadeTimes[0].to must be a time HH:MM (00:00 to 23:59)');
    const win = [{ from: '15:00', to: '18:00' }, { from: '07:30', to: '09:00' }];
    assert.strictEqual((await put({ pv: { arrays: [g({ shadeTimes: win })] } })).status, 200);
    assert.deepStrictEqual(fc.settings().pv.arrays[0].shadeTimes, win);
    assert.deepStrictEqual(getSetting(db, 'forecast', null).pv.arrays[0].shadeTimes, win);
    assert.strictEqual((await put({ pv: { kWp: 4 } })).status, 200);
    assert.deepStrictEqual(fc.settings().pv.arrays[0].shadeTimes, win, 'missing arrays keeps shadeTimes');
    // preview: shaded flag, existing fields unchanged
    const pw = JSON.parse((await prev({ pv: { arrays: [g({ shadeTimes: [{ from: '15:00', to: '18:00' }] })] }, date: '2026-06-21', sky: 'clear' })).body);
    assert.strictEqual(pw.covered, true);
    assert.deepStrictEqual([14, 15, 17, 18].map((i) => pw.shaded[0][i]), [false, true, true, false]);
    const p0 = JSON.parse((await prev({ pv: { arrays: [g()] }, date: '2026-06-21', sky: 'clear' })).body);
    assert.ok(p0.shaded[0].every((x) => x === false));
    for (const i of [15, 16, 17]) assert.ok(pw.perArray[0][i] > 0 && pw.perArray[0][i] < p0.perArray[0][i]);
    assert.strictEqual((await prev({ date: '2026-06-21', sky: 'clear' }, J)).status, 401);
  }

  // beamPct routes
  {
    const SH = (p) => ({ arrays: [g({ shade: [{ fromAzDeg: 200, toAzDeg: 300, belowElevDeg: 90, beamPct: p }] })] });
    const TT = (p) => ({ arrays: [g({ shadeTimes: [{ from: '15:00', to: '18:00', beamPct: p }] })] });
    const b1 = stored();
    for (const p of [101, -1, '20', null, 12.5]) for (const pv of [SH(p), TT(p)]) {
      const r = await put({ pv });
      assert.strictEqual(r.status, 400, String(p)); assert.strictEqual(JSON.parse(r.body).code, 'forecast.pv'); assert.strictEqual(stored(), b1);
    }
    assert.strictEqual(JSON.parse((await put({ pv: TT(101) })).body).error, 'pv.arrays[0].shadeTimes[0].beamPct must be a whole number 0 to 100');
    assert.strictEqual(JSON.parse((await put({ pv: SH(101) })).body).error, 'pv.arrays[0].shade[0].beamPct must be a whole number 0 to 100');
    assert.strictEqual((await put({ pv: { arrays: [g({ shadeTimes: [{ from: '15:00', to: '18:00', beamPctx: 5 }] })] } })).status, 400);
    assert.strictEqual((await put({ pv: { arrays: [g({ shade: [{ fromAzDeg: 1, toAzDeg: 2, belowElevDeg: 5, beamPctx: 5 }] })] } })).status, 400);
    assert.strictEqual(stored(), b1);
    assert.strictEqual((await put({ pv: { arrays: [g({ shade: [{ fromAzDeg: 200, toAzDeg: 300, belowElevDeg: 90, beamPct: 20 }], shadeTimes: [{ from: '15:00', to: '18:00', beamPct: 20 }] })] } })).status, 200);
    assert.strictEqual(fc.settings().pv.arrays[0].shade[0].beamPct, 20);
    assert.strictEqual(fc.settings().pv.arrays[0].shadeTimes[0].beamPct, 20);
    assert.strictEqual((await put({ pv: { kWp: 4 } })).status, 200);
    assert.strictEqual(fc.settings().pv.arrays[0].shade[0].beamPct, 20, 'missing arrays keeps beamPct');
    assert.strictEqual(fc.settings().pv.arrays[0].shadeTimes[0].beamPct, 20);
    assert.strictEqual((await put({ pv: { arrays: [g({ shade: [{ fromAzDeg: 200, toAzDeg: 300, belowElevDeg: 90, beamPct: 0 }], shadeTimes: [{ from: '15:00', to: '18:00', beamPct: 0 }] })] } })).status, 200);
    assert.deepStrictEqual(fc.settings().pv.arrays[0].shade[0], { fromAzDeg: 200, toAzDeg: 300, belowElevDeg: 90 });
    assert.deepStrictEqual(fc.settings().pv.arrays[0].shadeTimes[0], { from: '15:00', to: '18:00' });
    const pb = JSON.parse((await prev({ pv: TT(50), date: '2026-06-21', sky: 'clear' })).body);
    const pz = JSON.parse((await prev({ pv: { arrays: [g({ shadeTimes: [{ from: '15:00', to: '18:00' }] })] }, date: '2026-06-21', sky: 'clear' })).body);
    const po = JSON.parse((await prev({ pv: { arrays: [g()] }, date: '2026-06-21', sky: 'clear' })).body);
    assert.deepStrictEqual([14, 15, 17, 18].map((i) => pb.shaded[0][i]), [false, true, true, false]);
    for (const i of [15, 16, 17]) assert.ok(pz.perArray[0][i] < pb.perArray[0][i] && pb.perArray[0][i] < po.perArray[0][i], `preview slot ${i}`);
  }

  admin.close();
  console.log('forecast-pv: ok');
})().catch((e) => { console.error(e); process.exit(1); });
