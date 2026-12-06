'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Climate } = require('../lib/climate/climate');
const { facadeGain } = require('../lib/climate/signals');
const { createClimateRoutes } = require('../lib/climate/routes');
const { formatValue } = require('../lib/core/format');

// 1: facade geometry (sun in the south at 30 degrees, 800 W/m2)
assert.strictEqual(facadeGain(800, -5, 180, 180), 0, 'night');
assert.strictEqual(facadeGain(800, 0, 180, 180), 0);
assert.strictEqual(facadeGain(800, 30, 0, 180), 0, 'opposite facade');
assert.ok(facadeGain(800, 30, 270, 180) < 1e-9, 'sun beside the wall');
const best = facadeGain(800, 30, 180, 180);
assert.ok(Math.abs(best - 800 * Math.cos(Math.PI / 6)) < 1e-9);
assert.ok(facadeGain(800, 30, 150, 180) < best);
assert.ok(facadeGain(800, 10, 180, 180) > best, 'low sun hits the wall more squarely');
// sloped surface (roof): slope 90 is the old wall formula, 0 is flat
{
  const near = (x, y) => Math.abs(x - y) < 1e-9;
  for (const [e, az] of [[30, 180], [10, 150], [45, 270], [60, 100]]) assert.strictEqual(facadeGain(800, e, az, 180, 90), facadeGain(800, e, az, 180), 'slope 90 = no slope');
  assert.ok(near(facadeGain(800, 30, 123, 180, 0), 800 * Math.sin(Math.PI / 6)), 'slope 0 = ghi * sin(elevation)');
  assert.ok(facadeGain(800, 60, 180, 180, 15) > facadeGain(800, 60, 180, 180), 'a south roof at 15 degrees beats the wall at noon');
  assert.ok(facadeGain(800, 15, 270, 180, 15) < facadeGain(800, 15, 270, 270), 'low west sun: the west wall gets more than the south roof');
  const { validateSettings } = require('../lib/climate/signals');
  const reg = new Registry({ db: openDb(':memory:'), bus: new EventEmitter() });
  const fac = (x) => ({ facades: [{ id: 'r', name: 'Roof', azimuthDeg: 180, ...x }] });
  assert.strictEqual(validateSettings(fac({ slopeDeg: 15 }), reg).facades[0].slopeDeg, 15);
  assert.ok(!('slopeDeg' in validateSettings(fac({}), reg).facades[0]), 'no slopeDeg given: no key stored');
  for (const bad of [-1, 91, '15', NaN]) assert.throws(() => validateSettings(fac({ slopeDeg: bad }), reg), /slopeDeg/);
}

// setup
const HOUR = 3600000;
const T0 = Date.UTC(2026, 6, 1, 10, 0, 0); // 1 July, 12:00 in Berlin
let clock = T0;
let calendar = { timeZone: () => 'UTC', location: () => ({ latitude: 52.5, longitude: 13.4, fallback: false }) };
const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus });
const mk = (db2, bus2, reg2) => new Climate({ db: db2, bus: bus2, registry: reg2, calendar: { timeZone: () => 'UTC', location: () => calendar.location() }, variables: null, ruleStore: null, arbiter: null, publish: (i, o) => reg2.sync('climate', i, o), now: () => clock });
const climate = mk(db, bus, registry);

const eco = (field, capability, value, available = true) => ({ deviceId: 'station', channelIndex: 0, field, capability, unit: '', name: field, room: 'Outdoor', value, available });
const setEco = (items) => registry.sync('ecowitt', items);
const fcItem = (field, capability, value, available = true, attrs = {}) => ({ deviceId: 'open-meteo', channelIndex: 0, field, capability, unit: '', name: field, room: '', value, available, attrs });
const sig = (field) => registry.getState(registry.idFor('climate', 'signals', 0, field));
const ent = (path) => registry.idFor('ecowitt', 'station', 0, path);
const FIELDS = (t, h, sol, ws, gust, dir) => [eco('outdoor.temperature', 'temperature', t), eco('outdoor.humidity', 'humidity', h), eco('solar_and_uvi.solar', 'solarRadiation', sol),
  eco('wind.wind_speed', 'wind', ws), eco('wind.wind_gust', 'wind', gust), eco('wind.wind_direction', 'windDirection', dir)];

// 8: suggestions pick the weather station first, fall back to the forecast, auto-fill happens once
registry.sync('forecast', [fcItem('temperature.now', 'temperature', 22), fcItem('solarRadiation.now', 'solarRadiation', 500), fcItem('windSpeed.now', 'wind', 10)]);
let sug = climate.suggestions();
assert.strictEqual(sug.outdoorTemperature, registry.idFor('forecast', 'open-meteo', 0, 'temperature.now'));
assert.strictEqual(sug.outdoorHumidity, null);
setEco(FIELDS(20, 50, 500, 12, 20, 180));
sug = climate.suggestions();
assert.strictEqual(sug.outdoorTemperature, ent('outdoor.temperature'));
assert.strictEqual(sug.outdoorHumidity, ent('outdoor.humidity'));
assert.strictEqual(sug.windDirection, ent('wind.wind_direction'));
assert.strictEqual(sug.windSpeed, ent('wind.wind_speed'));
assert.strictEqual(climate.fillIfEmpty(), true);
assert.strictEqual(climate.settings().inputs.outdoorTemperature, ent('outdoor.temperature'));
assert.strictEqual(getSetting(db, 'climate.autoFilled', false), true);
climate.saveSettings({ ...climate.settings(), inputs: { ...climate.settings().inputs, outdoorTemperature: null } });
assert.strictEqual(climate.fillIfEmpty(), false);
assert.strictEqual(climate.settings().inputs.outdoorTemperature, null, 'a user-cleared input is not refilled');
climate.saveSettings({ ...climate.settings(), inputs: { ...climate.settings().inputs, outdoorTemperature: ent('outdoor.temperature') } });

// unconfigured signals are not published; forecast signals follow the forecast entities
assert.strictEqual(registry.idFor('climate', 'signals', 0, 'warning.heat'), null);
assert.strictEqual(registry.idFor('climate', 'signals', 0, 'heatExpected'), null);
assert.ok(registry.idFor('climate', 'signals', 0, 'summerMode'));

// 2: summer mode needs the dwell, holds at 16, releases at 14.9, survives a restart
climate.tick();
assert.strictEqual(sig('summerMode').value, false);
clock = T0 + 239 * 60000;
climate.tick();
assert.strictEqual(sig('summerMode').value, false, 'not before the dwell');
clock = T0 + 240 * 60000;
climate.tick();
assert.strictEqual(sig('summerMode').value, true);
assert.strictEqual(getSetting(db, 'climate.signalState', {}).summerMode.active, true);
setEco([eco('outdoor.temperature', 'temperature', 16)]);
climate.tick();
assert.strictEqual(sig('summerMode').value, true, 'still on at 16');
const restarted = mk(db, bus, registry);
restarted.tick();
assert.strictEqual(restarted.items().find((i) => i.field === 'summerMode').value, true, 'restart in summer does not wait the dwell');
setEco([eco('outdoor.temperature', 'temperature', 14.9)]);
climate.tick();
assert.strictEqual(sig('summerMode').value, false);
assert.strictEqual(getSetting(db, 'climate.signalState', {}).summerMode.active, false);
assert.strictEqual(formatValue({ capability: 'signal' }, { value: true }), 'Yes');
assert.strictEqual(formatValue({ capability: 'alarm' }, { value: false }), 'OK');
assert.strictEqual(formatValue({ capability: 'mode' }, { value: 'a_b' }), 'A b');

// 3: missing or unavailable outdoor sensor
climate.saveSettings({ ...climate.settings(), warners: { frost: { enabled: true } } });
setEco([eco('outdoor.temperature', 'temperature', 1, false)]);
climate.tick();
for (const f of ['summerMode', 'warning.frost']) assert.deepStrictEqual([sig(f).value, sig(f).available], [null, false], f);
setEco([eco('outdoor.temperature', 'temperature', 1)]);
climate.tick();
assert.strictEqual(sig('warning.frost').available, true);
setEco([eco('outdoor.temperature', 'temperature', -2), eco('outdoor.humidity', 'humidity', 95)]);
climate.tick();
assert.strictEqual(sig('warning.frost').value, true);
assert.strictEqual(sig('warning.frost').attrs.triggerValue, -2);
registry.sync('ecowitt', [], { full: true }); // entities gone
climate.tick();
assert.deepStrictEqual([sig('summerMode').value, sig('summerMode').available], [null, false]);
setEco(FIELDS(20, 50, 500, 12, 20, 180));

// 4: stale forecast
registry.sync('forecast', [fcItem('temperature.maxToday', 'temperature', 30, true, { date: '2026-07-01' }), fcItem('temperature.min12h', 'temperature', -3)]);
climate.tick();
assert.strictEqual(sig('heatExpected').value, true);
assert.strictEqual(sig('coldAhead').value, true);
assert.strictEqual(sig('coldAhead').attrs.forecastMinC, -3);
registry.sync('forecast', [fcItem('temperature.maxToday', 'temperature', null, false), fcItem('temperature.min12h', 'temperature', null, false)]);
climate.tick();
for (const f of ['heatExpected', 'coldAhead']) assert.deepStrictEqual([sig(f).value, sig(f).available], [null, false], f);

// 7: location fallback makes solarGain unavailable
climate.saveSettings({ ...climate.settings(), facades: [{ id: 'south', name: 'South', azimuthDeg: 180 }, { id: 'north', name: 'North', azimuthDeg: 0 }] });
climate.saveSettings({ ...climate.settings(), inputs: { ...climate.settings().inputs, solarRadiation: ent('solar_and_uvi.solar') } });
clock = Date.UTC(2026, 6, 1, 11, 0, 0); // about solar noon in Berlin
climate.tick();
assert.strictEqual(sig('solarGain.south').available, true);
assert.ok(sig('solarGain.south').value > 100, `south ${sig('solarGain.south').value}`);
assert.strictEqual(sig('solarGain.north').value, 0);
assert.ok(sig('solarGain.south').attrs.elevation > 50);
assert.strictEqual(sig('sunshine').value, true);
calendar = { ...calendar, location: () => ({ latitude: 0, longitude: 0, fallback: true }) };
climate.tick();
assert.deepStrictEqual([sig('solarGain.south').value, sig('solarGain.south').available], [null, false]);
calendar = { ...calendar, location: () => ({ latitude: 52.5, longitude: 13.4, fallback: false }) };

// 5: storm warning with the wind input unavailable is forced on
const storm = (over) => climate.saveSettings({ ...climate.settings(), inputs: { ...climate.settings().inputs, windSpeed: ent('wind.wind_speed'), windGust: ent('wind.wind_gust'), windDirection: ent('wind.wind_direction') }, warners: { storm: { enabled: true, ...over } } });
storm({});
climate.tick();
assert.strictEqual(sig('warning.storm').value, false);
setEco([eco('wind.wind_gust', 'wind', 0, false)]);
clock += 1000;
climate.tick();
assert.strictEqual(sig('warning.storm').value, true);
assert.strictEqual(sig('warning.storm').available, true);
assert.strictEqual(sig('warning.storm').attrs.triggerKind, 'staleData');

// 6: the stale warner names the dead input
climate.saveSettings({ ...climate.settings(), warners: { storm: { enabled: true }, stale: { enabled: true } } });
clock += 1000;
climate.tick();
assert.strictEqual(sig('warning.stale').value, true);
assert.deepStrictEqual(sig('warning.stale').attrs.staleInputs, ['windGust']);
setEco([eco('wind.wind_gust', 'wind', 5)]);
clock += 1000;
climate.tick();
assert.strictEqual(sig('warning.stale').value, false);
assert.deepStrictEqual(sig('warning.stale').attrs.staleInputs, []);

// 9: routes
(async () => {
  const handler = createClimateRoutes({ climate });
  const call = async (method, url, body) => {
    const out = { status: 200 };
    const res = { writeHead: (s) => { out.status = s; }, end: (t) => { out.html = t; } };
    const json = (d, s = 200) => { out.status = s; out.json = d; };
    const handled = await handler({ method }, res, { url, rawBody: body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body)), json });
    return { handled, ...out };
  };
  let r = await call('GET', '/api/v1/climate');
  assert.deepStrictEqual(Object.keys(r.json), ['settings', 'signals', 'suggestions', 'zones']);
  assert.strictEqual((await call('GET', '/nothing')).handled, false);
  const bad = [
    'not json', [], { inputs: { bogus: null } }, { inputs: { outdoorTemperature: 'nope' } }, { inputs: { outdoorTemperature: ent('wind.wind_speed') } },
    { summer: { onC: 'hot' } }, { summer: { nope: 1 } }, { summer: { onC: 10, offC: 15 } }, { warners: { heat: { resetTime: '25:99' } } },
    { warners: { storm: { forecastMode: 'maybe' } } }, { warners: { other: {} } }, { facades: [{ id: 'a b', name: 'x', azimuthDeg: 1 }] },
    { facades: [{ id: 'a', name: 'x', azimuthDeg: 400 }] }, { facades: [{ id: 'a', name: 'x', azimuthDeg: 1 }, { id: 'a', name: 'y', azimuthDeg: 2 }] },
  ];
  for (const b of bad) {
    r = await call('PUT', '/api/v1/climate/settings', b);
    assert.strictEqual(r.status, 400, JSON.stringify(b));
    assert.ok(r.json.error);
  }
  r = await call('PUT', '/api/v1/climate/settings', { facades: [{ id: 'x', name: '<script>alert(1)</script>', azimuthDeg: 90 }], summer: { onC: 19 } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(climate.settings().summer.onC, 19);
  assert.strictEqual(climate.settings().summer.offC, 15);
  r = await call('GET', '/climate');
  assert.strictEqual(r.status, 200);
  assert.ok(!r.html.includes('<script>alert(1)</script>'));
  assert.ok(r.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(r.html.includes('<button type="button" id="save">'));
  assert.ok(/<label for="in-windGust">/.test(r.html));
  assert.strictEqual(registry.idFor('climate', 'signals', 0, 'warning.heat'), null, 'unconfigured warner stays unpublished');

  // B2: partial saves keep siblings (data-loss fix)
  const fullW = JSON.parse(JSON.stringify(climate.settings().warners));
  r = await call('PUT', '/api/v1/climate/settings', { warners: { frost: { enabled: true, thresholdTempC: -3 } } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json.clamped, []);
  r = await call('PUT', '/api/v1/climate/settings', { warners: { heat: { enabled: true, currentThresholdC: 30, currentTriggerFromTime: '00:00' } } });
  let w = climate.settings().warners;
  assert.strictEqual(w.frost.thresholdTempC, -3, 'frost kept by a heat-only save');
  assert.strictEqual(w.frost.enabled, true);
  assert.strictEqual(w.heat.currentThresholdC, 30);
  assert.deepStrictEqual(w.storm, fullW.storm);
  assert.deepStrictEqual(w.stale, fullW.stale);
  const inBefore = { ...climate.settings().inputs };
  assert.ok(inBefore.outdoorTemperature && inBefore.windSpeed);
  r = await call('PUT', '/api/v1/climate/settings', { inputs: { outdoorHumidity: null } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(climate.settings().inputs, { ...inBefore, outdoorHumidity: null }, 'one input changed, the others kept');
  await call('PUT', '/api/v1/climate/settings', { inputs: { outdoorHumidity: ent('outdoor.humidity') } });

  // clamps are applied and reported
  r = await call('PUT', '/api/v1/climate/settings', { warners: { frost: { thresholdTempC: 2, resetTempC: 2 }, storm: { thresholdShadowSpeed: 60, instantGustThresholdKmh: 40, averageWindowMinutes: 500 } } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json.clamped.map((c) => c.path).sort(), ['warners.frost.resetTempC', 'warners.storm.averageWindowMinutes', 'warners.storm.instantGustThresholdKmh']);
  assert.deepStrictEqual(r.json.clamped.find((c) => c.path === 'warners.frost.resetTempC'), { path: 'warners.frost.resetTempC', from: 2, to: 2.1 });
  w = climate.settings().warners;
  assert.strictEqual(w.frost.resetTempC, 2.1);
  assert.strictEqual(w.storm.instantGustThresholdKmh, 60);
  assert.strictEqual(w.storm.averageWindowMinutes, 120);

  // out of range -> 400 and nothing written
  const before = JSON.stringify(getSetting(db, 'climate', {}));
  for (const b of [{ warners: { heat: { currentThresholdC: 5 } } }, { warners: { heat: { forecastHighThresholdC: 51 } } }, { warners: { frost: { thresholdTempC: 11 } } },
    { warners: { frost: { thresholdHumidityPct: 101 } } }, { warners: { frost: { resetTempC: 21 } } }, { warners: { storm: { thresholdFrontalSpeed: 0 } } },
    { warners: { storm: { frontalToDeg: 361 } } }, { warners: { storm: { cooldownMinutes: 241 } } }, { warners: { stale: { thresholdMin: 0 } } }, { warners: { stale: { thresholdMin: 1441 } } }]) {
    r = await call('PUT', '/api/v1/climate/settings', b);
    assert.strictEqual(r.status, 400, JSON.stringify(b));
  }
  assert.strictEqual(JSON.stringify(getSetting(db, 'climate', {})), before, 'a refused save writes nothing');

  // resetWarner: re-triggers while the condition holds, {ok:false} when not triggered
  assert.deepStrictEqual(climate.resetWarner('heat'), { ok: false }, 'not triggered yet');
  assert.deepStrictEqual(climate.resetWarner('bogus'), { ok: false });
  setEco(FIELDS(35, 50, 500, 12, 20, 180));
  climate.tick();
  assert.strictEqual(sig('warning.heat').value, true);
  assert.deepStrictEqual(climate.resetWarner('heat'), { ok: true, active: true }, 'condition still holds');
  assert.strictEqual(sig('warning.heat').value, true);
  setEco(FIELDS(20, 50, 500, 12, 20, 180));
  climate.tick();
  assert.strictEqual(sig('warning.heat').value, true, 'latched');
  assert.deepStrictEqual(climate.resetWarner('heat'), { ok: true, active: false });
  assert.strictEqual(sig('warning.heat').value, false);
  assert.deepStrictEqual(climate.resetWarner('heat'), { ok: false });
  // alarm attrs: frost humidity, storm sector
  await call('PUT', '/api/v1/climate/settings', { warners: { frost: { enabled: true, thresholdTempC: -1, resetTempC: 2 }, storm: { enabled: true } } });
  setEco(FIELDS(-2, 95, 0, 12, 20, 180));
  climate.tick();
  assert.strictEqual(sig('warning.frost').attrs.triggerHumidityPct, 95);
  assert.ok('triggerSector' in sig('warning.storm').attrs);
  setEco(FIELDS(20, 50, 500, 12, 20, 180));

  // needs()
  const nd = require('../lib/climate/signals').needs({ inputs: { outdoorTemperature: 'x', outdoorHumidity: null, windSpeed: null, windGust: null, windDirection: null, solarRadiation: null } });
  assert.deepStrictEqual(nd.find((n) => n.feature === 'frost').missing, ['outdoorHumidity']);
  assert.deepStrictEqual(nd.find((n) => n.feature === 'heat').missing, []);
  assert.deepStrictEqual(nd.find((n) => n.feature === 'storm').missing, ['windSpeed', 'windGust', 'windDirection']);
  assert.deepStrictEqual(nd.find((n) => n.feature === 'shading').missing, ['solarRadiation']);
  assert.ok(climate.needs().some((n) => n.feature === 'summerMode'));

  // Wunderground is tried after Ecowitt, before the forecast
  const db2 = openDb(':memory:');
  const reg2 = new Registry({ db: db2, bus: new EventEmitter() });
  const wu = (field, capability) => ({ deviceId: 'pws', channelIndex: 0, field, capability, unit: '', name: field, room: '', value: 1, available: true });
  reg2.sync('wunderground', [wu('temperature', 'temperature'), wu('windSpeed', 'wind')]);
  reg2.sync('forecast', [fcItem('temperature.now', 'temperature', 22)]);
  let s2 = require('../lib/climate/signals').suggestInputs(reg2);
  assert.strictEqual(s2.outdoorTemperature, reg2.idFor('wunderground', 'pws', 0, 'temperature'));
  assert.strictEqual(s2.windSpeed, reg2.idFor('wunderground', 'pws', 0, 'windSpeed'));
  assert.strictEqual(s2.outdoorHumidity, null);
  reg2.sync('ecowitt', [eco('outdoor.temperature', 'temperature', 5)]);
  s2 = require('../lib/climate/signals').suggestInputs(reg2);
  assert.strictEqual(s2.outdoorTemperature, reg2.idFor('ecowitt', 'station', 0, 'outdoor.temperature'), 'Ecowitt wins');

  // testWarner is pure: starts from the initial state and touches nothing
  const { testWarner, reasonOf } = require('../lib/climate/warnings');
  const snap = JSON.stringify(registry.snapshot());
  const warnBefore = JSON.stringify(climate.warn);
  let publishes = 0;
  const pub0 = climate.publish;
  climate.publish = (...a) => { publishes++; return pub0(...a); };
  const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const cfgW = climate.settings().warners;
  let t = testWarner('heat', cfgW.heat, { tempC: 40 }, { nowMs, tz: 'UTC' });
  assert.strictEqual(t.active, true);
  assert.strictEqual(t.reason.key, 'heat.current');
  assert.strictEqual(t.reason.p.value, 40);
  t = testWarner('heat', { ...cfgW.heat, useForecastHigh: true, forecastTriggerFromTime: '00:00', currentThresholdC: 50 }, { tempC: 20, forecastHighC: 31 }, { nowMs, tz: 'UTC' });
  assert.strictEqual(t.reason.key, 'heat.forecastHigh');
  assert.strictEqual(testWarner('heat', cfgW.heat, { tempC: 5 }, { nowMs, tz: 'UTC' }).active, false);
  t = testWarner('frost', cfgW.frost, { tempC: -5, humidityPct: 99 }, { nowMs, tz: 'UTC' });
  assert.deepStrictEqual([t.active, t.reason.key], [true, 'frost.temp']);
  t = testWarner('storm', cfgW.storm, { gustKmh: 200 }, { nowMs, tz: 'UTC' });
  assert.strictEqual(t.reason.key, 'storm.gust');
  t = testWarner('storm', cfgW.storm, { speedAvgKmh: 80, dirDeg: 180 }, { nowMs, tz: 'UTC' });
  assert.strictEqual(t.reason.key, 'storm.sector');
  assert.strictEqual(t.reason.p.sector, 'frontal');
  assert.strictEqual(testWarner('stale', cfgW.stale, { ageMin: 60 }, { nowMs, tz: 'UTC' }).reason.key, 'stale.noData');
  assert.strictEqual(testWarner('stale', cfgW.stale, { ageMin: 1 }, { nowMs, tz: 'UTC' }).active, false);
  assert.strictEqual(reasonOf('heat', { triggerKind: null }), null);
  assert.throws(() => testWarner('nope', {}, {}, { nowMs }), /unknown warner/);
  assert.strictEqual(JSON.stringify(registry.snapshot()), snap, 'registry unchanged');
  assert.strictEqual(JSON.stringify(climate.warn), warnBefore, 'live warner state unchanged');
  assert.strictEqual(publishes, 0, 'no publish');
  climate.publish = pub0;

  // GET /shading: its own page now (Beschattung), /climate is Heizung (intended change: they were the same page)
  const g1 = await call('GET', '/climate');
  const g2 = await call('GET', '/shading');
  assert.strictEqual(g2.status, 200);
  assert.ok(g1.html.includes('<title>Heizung - ') && g2.html.includes('<title>Hausseiten - ') && g1.html !== g2.html);

  // auth: with the admin password on, the settings PUT answers 401 without a session
  {
    const http = require('node:http');
    const { createAuth } = require('../lib/web/auth');
    const { createAdminServer } = require('../lib/web/admin');
    const adb = openDb(':memory:');
    const abus = new EventEmitter();
    const areg = new Registry({ db: adb, bus: abus });
    const server = createAdminServer({ registry: areg, bus: abus, getStatus: () => ({}), arbiter: { command: async () => ({}) }, auth: createAuth({ db: adb }), captureFile: null, routes: [handler] });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const hreq = (method, path, headers, body) => new Promise((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      q.on('error', reject);
      q.end(body);
    });
    const J = { 'Content-Type': 'application/json' };
    await hreq('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await hreq('POST', '/api/v1/auth/confirm', J, '{}');
    const b4 = JSON.stringify(getSetting(db, 'climate', {}));
    assert.strictEqual(await hreq('PUT', '/api/v1/climate/settings', J, JSON.stringify({ mode: 'away' })), 401);
    assert.strictEqual(JSON.stringify(getSetting(db, 'climate', {})), b4);
    server.close();
  }
  // weather source picker groups (shared by /climate and /warnings): German names, room only for "other", alias first
  {
    const { sourceGroups } = require('../lib/climate/signals');
    const reg = new Registry({ db: openDb(':memory:'), bus: new EventEmitter() });
    const it = (deviceId, field, capability, name, extra = {}) => ({ deviceId, channelIndex: 0, field, capability, name, unit: '', room: '', value: 1, available: true, attrs: {}, ...extra });
    reg.sync('ecowitt', [it('station', 'wind.wind_speed', 'wind', 'Weather station wind wind speed'), it('station', 'temp_ch3.temperature', 'temperature', 'raw ch3')]);
    reg.sync('wunderground', [it('pws', 'windGust', 'wind', 'raw gust')]);
    reg.sync('forecast', [it('om', 'windGust.max12h', 'wind', 'Stärkste Böe der nächsten 12 Stunden', { unit: 'km/h', value: 6.8 })]);
    reg.sync('hm', [it('W1', 'temperature', 'temperature', 'Wandthermostat', { room: 'Wohnzimmer' }), it('W2', 'temperature', 'temperature', 'Wandthermostat', { room: 'Bad' }), it('W3', 'temperature', 'temperature', 'Wandthermostat', { room: 'No room' }), it('W4', 'temperature', 'temperature', 'Gone', { room: 'Keller' })]);
    reg.sync('climate', [it('signals', 'x', 'temperature', 'Climate temp'), it('signals', 'y', 'wind', 'Climate wind')]);
    reg.sync('hm', ['W1', 'W2', 'W3'].map((d, i) => it(d, 'temperature', 'temperature', 'Wandthermostat', { room: ['Wohnzimmer', 'Bad', 'No room'][i] })), { full: true }); // W4 no longer present
    const names = (g, s) => g.find((x) => x.source === s).options.map((o) => o.name);
    const wg = sourceGroups(reg, 'windGust', 'de');
    assert.deepStrictEqual(wg.map((g) => g.source), ['ecowitt', 'wunderground', 'forecast']);
    assert.deepStrictEqual(names(wg, 'ecowitt'), ['Windgeschwindigkeit']);
    assert.deepStrictEqual(names(sourceGroups(reg, 'windGust', 'en'), 'ecowitt'), ['Wind speed']);
    assert.deepStrictEqual(names(wg, 'wunderground'), ['Windböen']);
    assert.deepStrictEqual(names(wg, 'forecast'), ['Stärkste Böe der nächsten 12 Stunden']);
    assert.strictEqual(wg[2].options[0].value, 6.8);
    const tg = sourceGroups(reg, 'outdoorTemperature', 'de');
    assert.deepStrictEqual(tg.map((g) => g.source), ['ecowitt', 'wunderground', 'forecast', 'other']);
    assert.deepStrictEqual(names(tg, 'ecowitt'), ['Temperaturfühler 3: Temperatur']);
    assert.deepStrictEqual(names(tg, 'other').sort(), ['Wandthermostat', 'Wandthermostat · Bad', 'Wandthermostat · Wohnzimmer']);
    assert.ok(tg.every((g) => g.options.every((o) => !/Climate|Gone/.test(o.name))), 'climate entities and absent ones are not offered');
    const eid = reg.idFor('ecowitt', 'station', 0, 'wind.wind_speed');
    assert.strictEqual(sourceGroups(reg, 'windGust', 'de')[0].options[0].id, eid, 'option id is the registry id');
    assert.strictEqual(reg.get(eid).name, 'Weather station wind wind speed', 'raw name stays stored');
    reg.setAlias(eid, 'Mein Wind');
    assert.deepStrictEqual(names(sourceGroups(reg, 'windGust', 'de'), 'ecowitt'), ['Mein Wind'], 'alias beats the catalogue');
  }
  console.log('climate signals: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
