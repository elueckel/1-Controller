'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { zonedMs } = require('../lib/core/time');
const { energyToday } = require('../lib/history/energy');
const { ForecastConnector, buildUrl, parse } = require('../lib/connectors/forecast/ForecastConnector');
const { createForecastRoutes } = require('../lib/connectors/forecast/routes');
const wuf = require('../lib/connectors/forecast/wunderground');
const i18n = require('../lib/core/i18n');

const TZ = 'Europe/Berlin';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY0 = zonedMs({ year: 2026, month: 6, day: 15 }, 0, TZ) / 1000; // local midnight
const NOW = (DAY0 + 10.5 * 3600) * 1000; // 10:30 local
const N = 72;
const fixture = (day0) => ({
  hourly: {
    time: Array.from({ length: N }, (_, k) => day0 + k * 3600),
    temperature_2m: Array.from({ length: N }, (_, k) => 30 - Math.abs(k - 15)),
    precipitation: Array.from({ length: N }, (_, k) => k / 10),
    cloud_cover: Array.from({ length: N }, (_, k) => k),
    shortwave_radiation: Array.from({ length: N }, (_, k) => k * 100),
    wind_speed_10m: Array.from({ length: N }, (_, k) => k + 0.5),
    wind_gusts_10m: Array.from({ length: N }, (_, k) => k * 2),
  },
});

(async () => {
  // fake Open-Meteo
  let mode = 'ok';
  const urls = [];
  const server = http.createServer((req, res) => {
    urls.push(req.url);
    if (mode === 'hang') return;
    if (mode === '500') { res.writeHead(500); res.end('boom'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(mode === 'junk' ? '{not json' : JSON.stringify(fixture(DAY0)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  let clock = NOW;
  let loc = { latitude: 50.123456, longitude: 8.987654, timeZoneId: TZ, fallback: false };
  const mk = (d = db, reg = registry) => new ForecastConnector({ db: d, baseUrl, now: () => clock, getLocation: () => loc, publish: (i, o) => reg.sync('forecast', i, o) });
  const fc = mk();
  const val = (field) => registry.getState(registry.idFor('forecast', 'open-meteo', 0, field));
  const set = (patch) => setSetting(db, 'forecast', { ...fc.settings(), ...patch });

  // enable flag defaults to false
  assert.strictEqual(fc.settings().enabled, false);

  // 2: disabled or location fallback -> no request, nothing published
  await fc.tick();
  assert.strictEqual(await fc.refresh(), false);
  assert.strictEqual(urls.length, 0);
  assert.match(fc.status().reason, /disabled/);
  set({ enabled: true });
  loc = { ...loc, fallback: true };
  await fc.tick();
  await fc.refresh();
  assert.strictEqual(urls.length, 0);
  assert.strictEqual(registry.list().length, 0);
  assert.match(fc.status().reason, /location/);
  loc = { ...loc, fallback: false };

  // 1: values, URL
  set({ pv: { kWp: 10, performanceRatio: 0.8 } });
  await fc.tick(); // due: nothing fetched yet
  assert.strictEqual(urls.length, 1);
  const u = new URL(baseUrl + urls[0]);
  assert.strictEqual(u.pathname, '/v1/forecast');
  assert.strictEqual(u.searchParams.get('latitude'), '50.12');
  assert.strictEqual(u.searchParams.get('longitude'), '8.99');
  assert.strictEqual(u.searchParams.get('timezone'), TZ);
  assert.strictEqual(u.searchParams.get('timeformat'), 'unixtime');
  assert.ok(!urls[0].includes('50.1234') && !urls[0].includes('daily'));
  assert.strictEqual(buildUrl('http://x/', { latitude: 1, longitude: 2, timeZoneId: 'UTC' }), 'http://x/v1/forecast?latitude=1.00&longitude=2.00&hourly=temperature_2m,precipitation,cloud_cover,shortwave_radiation,wind_speed_10m,wind_gusts_10m&forecast_days=7&timezone=UTC&timeformat=unixtime&wind_speed_unit=kmh');
  assert.strictEqual(val('temperature.now').value, 25);       // k=10
  assert.strictEqual(val('temperature.min6h').value, 25);     // k 10..16
  assert.strictEqual(val('temperature.min12h').value, 23);    // k 10..22
  assert.strictEqual(val('temperature.min24h').value, 11);    // k 10..34
  assert.strictEqual(val('temperature.maxToday').value, 30);
  assert.strictEqual(val('temperature.maxToday').attrs.date, '2026-06-15');
  assert.strictEqual(val('temperature.max24h').value, 30);
  assert.strictEqual(val('precipitation.next6h').value, 8.1); // k 11..16
  assert.strictEqual(val('cloudCover.now').value, 10);
  assert.strictEqual(val('solarRadiation.now').value, 1000);
  assert.strictEqual(val('windSpeed.now').value, 10.5);
  assert.strictEqual(val('windGust.max12h').value, 44);       // k=22
  assert.strictEqual(val('pvEnergy.today').value, 240);      // slot i = radiation k=i+1: 0.8 * (1+..+24)
  assert.strictEqual(val('pvEnergy.rest').value, 187.2);     // slots 11..23: 0.8 * (12+..+24)
  assert.ok(registry.list().every((e) => e.connector === 'forecast') && registry.get(registry.idFor('forecast', 'open-meteo', 0, 'pvEnergy.today')).capability === 'measurement');
  assert.strictEqual(val('temperature.now').attrs.fetchedAt, NOW);
  assert.strictEqual(fc.status().lastError, '');

  // not due: no new request until intervalMin
  clock += 30 * 60000;
  await fc.tick();
  assert.strictEqual(urls.length, 1);

  // 8: restart with the persisted cache, nothing fetched
  const reg2 = new Registry({ db: openDb(':memory:'), bus: new EventEmitter() });
  const fc2 = mk(db, reg2);
  await fc2.tick();
  assert.strictEqual(urls.length, 1);
  assert.strictEqual(reg2.getState(reg2.idFor('forecast', 'open-meteo', 0, 'temperature.min6h')).value, 26); // now moved 30 min on

  // 3: stale
  clock = NOW + 181 * 60000;
  fc.recompute();
  assert.ok(registry.list().every((e) => registry.getState(e.id).available === false && registry.getState(e.id).value === null));
  assert.strictEqual(fc.pvHours(DAY0, 24), null);
  assert.strictEqual(fc.status().stale, true);

  // 4: failures keep the old cache
  mode = '500';
  await fc.tick(); // due
  assert.strictEqual(urls.length, 2);
  assert.match(fc.status().lastError, /500/);
  mode = 'junk';
  clock += 11 * 60000;
  await fc.tick();
  assert.strictEqual(urls.length, 3);
  assert.ok(fc.status().lastError);
  assert.throws(() => parse({ hourly: { time: [1, 2], temperature_2m: [1] } }));
  assert.throws(() => parse({}));
  clock = NOW; // the cache itself is intact: fresh again at its own time
  fc.recompute();
  assert.strictEqual(val('temperature.min6h').value, 25);

  // 5: hanging server, 1 s timeout, retry only after 10 minutes
  mode = 'hang';
  set({ timeoutMs: 200 });
  clock = NOW + 300 * 60000;
  const t0 = Date.now();
  await fc.tick();
  assert.ok(Date.now() - t0 < 5000);
  assert.strictEqual(urls.length, 4);
  assert.ok(fc.status().lastError);
  clock += 9 * 60000;
  await fc.tick();
  assert.strictEqual(urls.length, 4);
  clock += 2 * 60000;
  await fc.tick();
  assert.strictEqual(urls.length, 5);
  server.closeAllConnections();

  // 6: pvHours, preceding-hour shift, DST days
  const dst = (y, m, d, n) => {
    const day = zonedMs({ year: y, month: m, day: d }, 0, TZ) / 1000;
    const dbx = openDb(':memory:');
    setSetting(dbx, 'forecast', { enabled: true, intervalMin: 60, staleAfterMin: 180, timeoutMs: 1000, pv: { kWp: 10, performanceRatio: 0.8 } });
    setSetting(dbx, 'forecast.cache', { fetchedAt: day * 1000, fc: parse(fixture(day)) });
    const c = new ForecastConnector({ db: dbx, now: () => day * 1000, getLocation: () => loc, publish: () => {} });
    const h = c.pvHours(day, n);
    assert.strictEqual(h.length, n);
    assert.strictEqual(h[0], 0.8); // slot 0 = radiation at 01:00 (k=1 -> 100 W/m2)
    assert.ok(Math.abs(h[n - 1] - n * 0.8) < 1e-9);
    setSetting(dbx, 'forecast', { ...c.settings(), pv: { kWp: 0, performanceRatio: 0.8 } });
    assert.strictEqual(c.pvHours(day, n), null);
    return day;
  };
  const spring = dst(2026, 3, 29, 23);
  const autumn = dst(2026, 10, 25, 25);
  assert.strictEqual((zonedMs({ year: 2026, month: 3, day: 30 }, 0, TZ) / 1000 - spring) / 3600, 23);
  assert.strictEqual((zonedMs({ year: 2026, month: 10, day: 26 }, 0, TZ) / 1000 - autumn) / 3600, 25);

  // 7: energyToday uses the hook, forecast only after nowIndex
  const ents = { pvP: { id: 'pvP', unit: 'W' } };
  const reg = { get: (id) => ents[id] || null, getState: () => ({ value: 1, available: true }) };
  clock = NOW;
  fc.stop();
  const fresh = mk(db, registry);
  fresh.fc = parse(fixture(DAY0));
  fresh.fetchedAt = NOW;
  let askedN = 0;
  const p = energyToday({ tz: TZ, nowMs: NOW, registry: reg, recorder: { state: 'ok', range: () => [] }, settings: { pvPower: 'pvP' }, forecast: (d, n) => { askedN = n; return fresh.pvHours(d, n); } });
  assert.strictEqual(askedN, 24);
  assert.strictEqual(p.nowIndex, 10);
  assert.ok(p.hours.slice(0, 11).every((h) => h.forecastKWh === null));
  assert.ok(Math.abs(p.hours[11].forecastKWh - 0.8 * 12) < 1e-9);
  assert.ok(Math.abs(p.hours[23].forecastKWh - 0.8 * 24) < 1e-9);

  // 9: routes
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({}) });
  const auth = createAuth({ db });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createForecastRoutes({ forecast: fresh })] });
  await new Promise((r) => admin.listen(0, '127.0.0.1', r));
  const port = admin.address().port;
  const req = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  await req('POST', '/api/v1/auth/password', { headers: J, body: JSON.stringify({ password: 'longenough', password2: 'longenough' }) });
  await req('POST', '/api/v1/auth/confirm', { headers: J, body: '{}' });
  const cookie = /ac_session=[0-9a-f]+/.exec((await req('POST', '/login', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=longenough' })).headers['set-cookie'][0])[0];
  const A = { Cookie: cookie, ...J };
  const put = (b) => req('PUT', '/api/v1/forecast/settings', { headers: A, body: JSON.stringify(b) });
  assert.strictEqual((await req('GET', '/api/v1/forecast')).status, 401);

  const fresh2 = mk(openDb(':memory:'), new Registry({ db: openDb(':memory:'), bus: new EventEmitter() }));
  fresh.settings = () => fresh2.settings();
  Object.assign(fresh, { saveSettings: (c) => fresh2.saveSettings(c), refresh: () => fresh2.refresh(), status: () => fresh2.status() });
  let r = await req('GET', '/api/v1/forecast', { headers: A });
  assert.strictEqual(JSON.parse(r.body).settings.enabled, false);
  i18n.setHousehold('en'); // intended change: the page is German by default; the English facts stay verbatim true in English
  const pageHtml = (await req('GET', '/forecast', { headers: A })).body;
  assert.ok(pageHtml.includes('Weather data by <a href="https://open-meteo.com/">Open-Meteo.com</a> (CC BY 4.0)') && /non-commercial/.test(pageHtml) && /<input type="checkbox" id="enabled">/.test(pageHtml));
  // new (intended): German render of the same facts, default provider, no secret field
  i18n.setHousehold('de');
  const deHtml = (await req('GET', '/forecast', { headers: A })).body;
  assert.ok(deHtml.includes('Wetterdaten von <a href="https://open-meteo.com/">Open-Meteo.com</a> (CC BY 4.0)') && /nicht kommerzielle/.test(deHtml) && /api\.open-meteo\.com gesendet/.test(deHtml) && /2 Nachkommastellen/.test(deHtml) && deHtml.includes('lang="de"') && !/non-commercial/.test(deHtml));
  assert.ok(/id="prov-wu" value="wunderground" disabled/.test(deHtml) && deHtml.includes('Dafür brauchen Sie den Wunderground-Schlüssel (Seite Wunderground)'), 'Wunderground radio disabled without a key');
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/forecast', { headers: A })).body).settings.provider, 'open-meteo');
  const putBad = async (b) => { const x = await put(b); return [x.status, JSON.parse(x.body).code]; };
  assert.deepStrictEqual(await putBad({ provider: 'nope' }), [400, 'forecast.provider']);
  assert.deepStrictEqual(await putBad({ provider: 'wunderground', intervalMin: 30 }), [400, 'forecast.interval']);
  assert.deepStrictEqual(await putBad({ provider: 'wunderground', intervalMin: 59 }), [400, 'forecast.interval']);
  assert.strictEqual(fresh2.settings().provider, 'open-meteo');
  for (const bad of [{ enabled: 'yes' }, { intervalMin: 10 }, { intervalMin: 400 }, { staleAfterMin: 30 }, { intervalMin: 120, staleAfterMin: 90 }, { timeoutMs: 500 }, { timeoutMs: 40000 },
    { pv: { kWp: -1 } }, { pv: { kWp: 101 } }, { pv: { performanceRatio: 0.4 } }, { pv: { performanceRatio: 1.1 } }, { pv: 'x' }, []]) {
    assert.strictEqual((await put(bad)).status, 400, JSON.stringify(bad));
  }
  assert.strictEqual((await req('PUT', '/api/v1/forecast/settings', { headers: A, body: '{x' })).status, 400);
  assert.strictEqual(fresh2.settings().enabled, false);
  const before = urls.length;
  mode = 'ok';
  fresh2.baseUrl = baseUrl;
  assert.strictEqual((await put({ enabled: true, pv: { kWp: 5 } })).status, 200);
  for (let i = 0; i < 50 && urls.length === before; i++) await sleep(20);
  assert.strictEqual(urls.length, before + 1, 'enabling triggers a refresh');
  assert.strictEqual(fresh2.settings().pv.kWp, 5);
  // esc: a hostile error string cannot inject markup
  fresh2.lastError = '<script>alert(1)</script>';
  assert.ok(!(await req('GET', '/forecast', { headers: A })).body.includes('<script>alert(1)'));

  // 10: Wunderground provider with an injected fake fetch (never the real network)
  const KEY = 'FAKEwuFORECASTkey0123456789abcdef';
  const logs = [];
  const wuDb = openDb(':memory:');
  const wuReg = () => new Registry({ db: openDb(':memory:'), bus: new EventEmitter() });
  const wuCalls = [];
  let wuMode = 'ok';
  // 5-day answer at 10:30 local on 2026-06-15: day 0 Day segment present, tomorrow all present, day 3 night empty
  const midnight = (n) => zonedMs({ year: 2026, month: 6, day: 15 + n }, 7 * 60, TZ) / 1000;
  const body5 = (over = {}) => ({
    validTimeUtc: [0, 1, 2, 3, 4].map(midnight),
    calendarDayTemperatureMax: [24, 26, 22, 20, 18], calendarDayTemperatureMin: [12, 13, 11, 10, 9], qpf: [0, 1.5, null, 0.2, 4],
    daypart: [{
      temperature: [24, 14, 26, 15, 22, 12, 20, null, 18, 10],
      precipChance: [10, 20, 30, 40, 50, 60, 5, null, 70, 80],
      windSpeed: [11, 7, 13, 8, 9, 6, 5, null, 4, 3], cloudCover: [40, 20, 50, 60, 70, 80, 10, null, 5, 6], qpf: [0, 0, 1, 0.5, null, null, 0.1, null, 3, 1],
      ...over,
    }],
  });
  const fakeFetch = async (url, opts) => {
    wuCalls.push({ url: String(url), opts });
    if (wuMode === 'throw') throw new Error(`fetch failed ${url}`);
    if (wuMode === 'junk') return { ok: true, status: 200, text: async () => '{nope' };
    if (wuMode !== 'ok') { const st = Number(wuMode); return { ok: st >= 200 && st < 300, status: st, text: async () => '' }; }
    return { ok: true, status: 200, text: async () => JSON.stringify(body5()) };
  };
  setSetting(wuDb, 'wunderground', { apiKey: KEY });
  let clock2 = NOW;
  const wreg = wuReg();
  const wfc = new ForecastConnector({ db: wuDb, fetchImpl: fakeFetch, now: () => clock2, log: (m) => logs.push(m), getLocation: () => loc, getWuKey: () => getSetting(wuDb, 'wunderground', {}).apiKey || '', publish: (i, o) => wreg.sync('forecast', i, o) });
  const wval = (f) => wreg.getState(wreg.idFor('forecast', 'open-meteo', 0, f));
  assert.strictEqual(wfc.settings().provider, 'open-meteo'); assert.strictEqual(wfc.settings().enabled, false);
  // parse: pure
  const fcp = wuf.parseForecast(body5(), { tz: TZ });
  assert.strictEqual(fcp.segs.length, 10); assert.strictEqual(fcp.segs[1].startSec - fcp.segs[0].endSec, 0); assert.strictEqual(fcp.days[1].date, '2026-06-16');
  assert.strictEqual(fcp.days[2].qpf, null); // no daily value and both segments empty of qpf: not 0
  assert.throws(() => wuf.parseForecast({}, { tz: TZ }), /parse/); assert.throws(() => wuf.parseForecast({ validTimeUtc: [1], daypart: [{ temperature: [1] }] }, { tz: TZ }));
  const u2 = new URL(wuf.buildUrl('https://api.weather.com/', { latitude: 50.123456, longitude: 8.987654 }, 'K'));
  assert.strictEqual(u2.pathname, '/v3/wx/forecast/daily/5day'); assert.strictEqual(u2.searchParams.get('geocode'), '50.12,8.99'); assert.strictEqual(u2.searchParams.get('units'), 'm'); assert.strictEqual(u2.searchParams.get('format'), 'json');
  // no key -> inactive, no fetch, readable status
  setSetting(wuDb, 'wunderground', {});
  setSetting(wuDb, 'forecast', { ...wfc.settings(), enabled: true, provider: 'wunderground' });
  await wfc.tick(); await wfc.refresh();
  assert.strictEqual(wuCalls.length, 0);
  assert.strictEqual(wfc.status().reasonCode, 'noKey'); assert.strictEqual(wfc.status().state, 'unset'); assert.match(wfc.status().reason, /Wunderground/);
  // with a key: fetch, URL shape, values
  setSetting(wuDb, 'wunderground', { apiKey: KEY });
  await wfc.tick();
  assert.strictEqual(wuCalls.length, 1);
  assert.ok(wuCalls[0].url.startsWith('https://api.weather.com/v3/wx/forecast/daily/5day?geocode=50.12%2C8.99&') && !wuCalls[0].url.includes('50.1234') && wuCalls[0].opts.redirect === 'error');
  assert.strictEqual(wval('temperature.maxToday').value, 24); assert.strictEqual(wval('temperature.maxToday').attrs.date, '2026-06-15');
  assert.strictEqual(wval('temperature.min12h').value, 14);   // 10:30..22:30: Day 24 + Night 14
  assert.strictEqual(wval('temperature.min24h').value, 14);   // + Day tomorrow 26
  assert.strictEqual(wval('temperature.max24h').value, 26);
  assert.strictEqual(wval('windSpeed.now').value, 11); assert.strictEqual(wval('cloudCover.now').value, 40);
  for (const f of ['temperature.now', 'temperature.min6h', 'solarRadiation.now', 'windGust.max12h', 'precipitation.next6h']) assert.ok(wval(f).value === null && wval(f).available === false, f);
  assert.strictEqual(wval('day1.temperatureMax').value, 26); assert.strictEqual(wval('day1.temperatureMin').value, 13); assert.strictEqual(wval('day1.precipitation').value, 1.5); assert.strictEqual(wval('day1.precipChance').value, 40);
  assert.strictEqual(wval('day2.precipitation').value, null); assert.strictEqual(wval('day2.precipitation').available, false);
  assert.strictEqual(wval('day3.precipChance').value, 5); // the empty night segment is ignored, not 0
  assert.strictEqual(wval('day4.temperatureMax').value, 18);
  assert.strictEqual(wfc.pvHours(DAY0, 24), null);
  assert.strictEqual(wfc.callsPerDay(), 24);
  // an empty segment is never 0: after 15:00 the current Day segment is empty
  wfc.fc = wuf.parseForecast(body5({ temperature: [null, 14, 26, 15, 22, 12, 20, null, 18, 10], windSpeed: [null, 7, 13, 8, 9, 6, 5, null, 4, 3], cloudCover: [null, 20, 50, 60, 70, 80, 10, null, 5, 6] }), { tz: TZ });
  clock2 = NOW + 5.5 * 3600 * 1000; // 16:00
  wfc.fetchedAt = clock2;
  wfc.recompute();
  assert.strictEqual(wval('windSpeed.now').value, null); assert.strictEqual(wval('windSpeed.now').available, false);
  assert.strictEqual(wval('cloudCover.now').value, null);
  clock2 = NOW; wfc.fetchedAt = NOW;
  // entity ids of the shared fields do not change with the provider
  const keyOf = (e) => `${e.connector}|${e.deviceId}|${e.channelIndex}|${e.field}`; // the id the Climate code looks up
  const keysWu = new Set(wreg.list().map(keyOf));
  const omDb = openDb(':memory:');
  const omReg = wuReg();
  const omFc = new ForecastConnector({ db: omDb, fetchImpl: async () => ({ ok: true, status: 200, json: async () => fixture(DAY0) }), now: () => NOW, getLocation: () => loc, publish: (i, o) => omReg.sync('forecast', i, o) });
  setSetting(omDb, 'forecast', { ...omFc.settings(), enabled: true, pv: { kWp: 5, performanceRatio: 0.8 } });
  await omFc.refresh();
  const keysOm = omReg.list().map(keyOf);
  assert.ok(keysOm.length >= 13 && keysOm.every((k) => keysWu.has(k) || /pvEnergy/.test(k)), 'every Open-Meteo entity exists with Wunderground under the same key');
  assert.ok(keysOm.includes('forecast|open-meteo|0|temperature.maxToday'));
  assert.ok(wreg.list().filter((e) => /^day\d\./.test(e.field)).length === 16 && !omReg.list().some((e) => /^day\d\./.test(e.field)));
  assert.ok(wreg.list().every((e) => e.connector === 'forecast' && e.deviceId === 'open-meteo'));
  // switching provider on one connector: ids stay, cache of the other provider is ignored
  const swDb = openDb(':memory:');
  const swReg = wuReg();
  let swCalls = 0;
  const swFc = new ForecastConnector({ db: swDb, now: () => NOW, getLocation: () => loc, getWuKey: () => KEY, publish: (i, o) => swReg.sync('forecast', i, o), fetchImpl: async (url) => { swCalls++; return /open-meteo|127\.0\.0\.1/.test(String(url)) ? { ok: true, status: 200, json: async () => fixture(DAY0) } : { ok: true, status: 200, text: async () => JSON.stringify(body5()) }; }, baseUrl: 'http://open-meteo.test' });
  setSetting(swDb, 'forecast', { ...swFc.settings(), enabled: true });
  await swFc.refresh();
  assert.strictEqual(JSON.parse(swDb.prepare("SELECT value FROM settings WHERE key='forecast.cache'").get().value).provider, 'open-meteo');
  const idOf = (f) => swReg.idFor('forecast', 'open-meteo', 0, f);
  const idsBefore = ['temperature.maxToday', 'temperature.min12h', 'windSpeed.now'].map(idOf);
  swFc.saveSettings({ ...swFc.settings(), provider: 'wunderground' });
  assert.strictEqual(swFc.fc, null, 'the Open-Meteo cache is ignored by Wunderground');
  assert.strictEqual(swFc.status().hasData, false);
  await swFc.refresh();
  assert.strictEqual(swCalls, 2);
  assert.deepStrictEqual(['temperature.maxToday', 'temperature.min12h', 'windSpeed.now'].map(idOf), idsBefore);
  assert.strictEqual(swReg.getState(idsBefore[0]).value, 24);
  assert.strictEqual(JSON.parse(swDb.prepare("SELECT value FROM settings WHERE key='forecast.cache'").get().value).provider, 'wunderground');
  // restart with the Wunderground cache but provider open-meteo: ignored
  setSetting(swDb, 'forecast', { ...swFc.settings(), provider: 'open-meteo' });
  assert.strictEqual(new ForecastConnector({ db: swDb, now: () => NOW, getLocation: () => loc, publish: () => {} }).fc, null);
  // errors: codes, no key anywhere
  for (const [m, code] of [['401', 'badKey'], ['429', 'quota'], ['500', 'http'], ['throw', 'network'], ['junk', 'parse'], ['204', 'noData']]) {
    wuMode = m;
    clock2 += 61 * 60000;
    await wfc.refresh();
    assert.strictEqual(wfc.status().errorCode, code, m); assert.strictEqual(wfc.status().state, 'error');
  }
  wuMode = 'ok';
  const wuAdmin = createAdminServer({ registry: wreg, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createForecastRoutes({ forecast: wfc })] });
  await new Promise((r) => wuAdmin.listen(0, '127.0.0.1', r));
  const wreq = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: wuAdmin.address().port, method, path, headers }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
    r.on('error', reject); r.end(body);
  });
  // password on, no session: 401 and no page; with a session the key is in no response, page (de/en) or log line
  assert.strictEqual((await wreq('GET', '/api/v1/forecast')).status, 401);
  assert.ok(!(await wreq('GET', '/forecast')).body.includes('forecast.mjs'), 'no page without a session');
  wuMode = 'throw';
  clock2 += 61 * 60000;
  await wfc.refresh();
  const seen = [JSON.stringify(logs), wfc.lastError, (await wreq('GET', '/api/v1/forecast', { headers: A })).body];
  for (const l of ['de', 'en']) { i18n.setHousehold(l); seen.push((await wreq('GET', '/forecast', { headers: A })).body); }
  assert.ok(wfc.status().hasKey && seen.every((x) => !x.includes(KEY) && !x.includes('apiKey')), 'the key is in no log line, response, page or error text');
  assert.ok(seen[3].includes('id="prov-wu" value="wunderground" checked>'), 'Wunderground radio is enabled and selected with a key');
  // 11: a fresh cache from before the 7 day request (no 'days') is fetched again at once, a failure only after the retry pause
  const oldDb = openDb(':memory:');
  setSetting(oldDb, 'forecast', { enabled: true });
  setSetting(oldDb, 'forecast.cache', { provider: 'open-meteo', fetchedAt: NOW - 60000, fc: parse(fixture(DAY0)) });
  let clock3 = NOW;
  let down = true;
  let oldCalls = 0;
  const mkOld = () => new ForecastConnector({ db: oldDb, now: () => clock3, getLocation: () => loc, publish: () => {}, fetchImpl: async () => { oldCalls++; if (down) throw new Error('down'); return { ok: true, status: 200, json: async () => fixture(DAY0) }; } });
  const old = mkOld();
  assert.strictEqual(old.due(), true);
  await old.tick();
  clock3 += 9 * 60000;
  await old.tick();
  assert.deepStrictEqual([oldCalls, old.due()], [1, false], 'never every minute');
  clock3 += 2 * 60000;
  down = false;
  await old.tick();
  assert.deepStrictEqual([oldCalls, old.due(), getSetting(oldDb, 'forecast.cache', null).days], [2, false, 7]);
  assert.strictEqual(mkOld().due(), false, 'a cache with 7 days is not due');

  admin.close(); wuAdmin.close();
  server.close();
  console.log('forecast-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
