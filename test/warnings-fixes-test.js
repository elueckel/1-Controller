'use strict';
// /warnings fixes (2026-12-01): storm ends on wind speed alone, heat stays quiet between the reset time and midnight,
// no fetchedAt age check for forecast inputs, foldable cards with a status chip, catalogue parity. Fake registry only.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Climate } = require('../lib/climate/climate');
const Heat = require('../lib/climate/weather/HeatWarning');
const { testWarner } = require('../lib/climate/warnings');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createWarningsRoutes, warningsPage } = require('../lib/web/warningsRoutes');
const { zonedMs } = require('../lib/core/time');
const i18n = require('../lib/core/i18n');

const TZ = 'Europe/Berlin';
const MIN = 60000;

(async () => {
  // --- climate harness (UTC, like climate-signals-test) -----------------------------------------------------------
  const T0 = Date.UTC(2026, 6, 1, 10, 0, 0);
  const make = () => {
    const st = { clock: T0 };
    const db = openDb(':memory:');
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus });
    const climate = new Climate({ db, bus, registry, calendar: { timeZone: () => 'UTC', location: () => ({ latitude: 52.5, longitude: 13.4, fallback: false }) }, variables: null, ruleStore: null, arbiter: null, publish: (i, o) => registry.sync('climate', i, o), now: () => st.clock });
    const sig = (f) => registry.getState(registry.idFor('climate', 'signals', 0, f));
    const eco = (field, capability, value, available = true) => ({ deviceId: 'station', channelIndex: 0, field, capability, unit: '', name: field, room: '', value, available });
    const ent = (f) => registry.idFor('ecowitt', 'station', 0, f);
    return { st, db, registry, climate, sig, eco, ent };
  };

  // storm with a wind SPEED input only (no gust source): ends after the cooldown
  {
    const { st, registry, climate, sig, eco, ent } = make();
    registry.sync('ecowitt', [eco('wind.wind_speed', 'wind', 100)]);
    climate.saveSettings({ inputs: { windSpeed: ent('wind.wind_speed') }, warners: { storm: { enabled: true, cooldownMinutes: 15 } } });
    climate.tick();
    assert.strictEqual(sig('warning.storm').value, true, 'speed above the single-gust threshold triggers');
    registry.sync('ecowitt', [eco('wind.wind_speed', 'wind', 5)]);
    for (let i = 0; i < 20; i += 1) { st.clock += 2 * MIN; climate.tick(); }
    assert.strictEqual(sig('warning.storm').value, false, 'calm for longer than the cooldown ends it without a gust source');
  }
  // deny: a gust at or above the calm limit keeps it on, whatever the mean wind does
  {
    const { st, registry, climate, sig, eco, ent } = make();
    registry.sync('ecowitt', [eco('wind.wind_speed', 'wind', 5), eco('wind.wind_gust', 'wind', 100)]);
    climate.saveSettings({ inputs: { windSpeed: ent('wind.wind_speed'), windGust: ent('wind.wind_gust') }, warners: { storm: { enabled: true, cooldownMinutes: 15 } } });
    climate.tick();
    assert.strictEqual(sig('warning.storm').value, true);
    registry.sync('ecowitt', [eco('wind.wind_gust', 'wind', 20)]);
    for (let i = 0; i < 20; i += 1) { st.clock += 2 * MIN; climate.tick(); }
    assert.strictEqual(sig('warning.storm').value, true, 'a gust of 20 (>= the 15 calm limit) keeps the warning on');
  }

  // --- heat: nothing re-triggers between the reset time and midnight; next day it can again ------------------------
  {
    const cfg = { currentThresholdC: 28, currentTriggerFromTime: '11:00', useForecastHigh: true, forecastHighThresholdC: 28, resetTime: '23:00' };
    const at = (d, h, m) => zonedMs({ year: 2026, month: 7, day: d }, h * 60 + m, TZ);
    const key = (d) => `2026-07-0${d}`;
    let r = Heat.update(cfg, 20, { value: 31, date: key(1) }, at(1, 12, 0), TZ, '08:00', null);
    assert.strictEqual(r.active, true);
    r = Heat.update(cfg, 20, { value: 31, date: key(1) }, at(1, 23, 1), TZ, '08:00', r.state);
    assert.strictEqual(r.active, false, 'reset at 23:00 and the forecast for today does not re-latch');
    r = Heat.update(cfg, 35, { value: 31, date: key(1) }, at(1, 23, 30), TZ, '08:00', r.state);
    assert.strictEqual(r.active, false, 'still hot, still quiet until midnight');
    r = Heat.update(cfg, 20, { value: 31, date: key(2) }, at(2, 7, 0), TZ, '08:00', r.state);
    assert.strictEqual(r.active, false, 'before the from-time');
    r = Heat.update(cfg, 20, { value: 31, date: key(2) }, at(2, 8, 1), TZ, '08:00', r.state);
    assert.strictEqual(r.active, true, 'next day after the from-time it triggers again');
    // the test endpoint's pure path shares the rule
    assert.strictEqual(testWarner('heat', { ...cfg, resetTime: '00:00' }, { tempC: 40 }, { nowMs: at(1, 12, 0), tz: TZ }).active, false, 'late for the whole day: nothing triggers');
    assert.strictEqual(testWarner('heat', cfg, { tempC: 40 }, { nowMs: at(1, 12, 0), tz: TZ }).active, true);
  }

  // --- stale: no fetchedAt age check; the forecast entity's own availability decides ------------------------------
  {
    const { st, registry, climate, sig } = make();
    const fc = (v, avail, fetchedAt) => ({ deviceId: 'open-meteo', channelIndex: 0, field: 'temperature.now', capability: 'temperature', unit: '°C', name: 'x', room: '', value: v, available: avail, attrs: { fetchedAt } });
    registry.sync('forecast', [fc(20, true, T0)]);
    climate.saveSettings({ inputs: { outdoorTemperature: registry.idFor('forecast', 'open-meteo', 0, 'temperature.now') }, warners: { stale: { enabled: true } } });
    st.clock = T0 + 20 * MIN; // thresholdMin is 10: the old check would alarm
    climate.tick();
    assert.strictEqual(sig('warning.stale').value, false, 'a forecast fetched 20 minutes ago is not stale');
    registry.sync('forecast', [fc(null, false, T0)]);
    climate.tick();
    assert.strictEqual(sig('warning.stale').value, true, 'an unavailable forecast alarms');
  }

  // --- page + API on the admin server ------------------------------------------------------------------------------
  const clock = { t: zonedMs({ year: 2026, month: 1, day: 12 }, 10 * 60, TZ) };
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }), now: () => clock.t });
  const climate = new Climate({ db, bus, registry, calendar, variables: null, ruleStore: null, arbiter, notify: { alert() {}, getPushUser: () => null, getPushGroup: () => null }, publish: (i, o) => registry.sync('climate', i, o), now: () => clock.t });
  const ruleStore = { list: () => [] };
  let fcOn = false;
  const station = (temp, avail = true) => registry.sync('ecowitt', [{ deviceId: 'station', channelIndex: 0, field: 'tempout', capability: 'temperature', name: 'Outdoor temperature', unit: '°C', value: temp, available: avail }]);
  station(20);
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({ timeZone: TZ }), arbiter, auth, captureFile: null, routes: [createWarningsRoutes({ climate, registry, ruleStore, getForecastStatus: () => ({ active: fcOn }) })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  let cookie = '';
  const req = (method, p, obj, headers = {}) => new Promise((resolve, reject) => {
    const raw = obj === undefined ? undefined : typeof obj === 'string' ? obj : JSON.stringify(obj);
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...(cookie ? { Cookie: cookie } : {}), ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; });
      res.on('end', () => { let body = d; try { body = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body, raw: d, headers: res.headers }); });
    });
    r.on('error', reject); r.end(raw);
  });
  const A = '/api/v1/weather/warnings';
  await req('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await req('POST', '/api/v1/auth/confirm', {});
  assert.strictEqual((await req('GET', A)).status, 401, 'no session: API denied');
  assert.strictEqual((await req('GET', '/warnings')).raw.includes('data-chip'), false, 'no session: the page is the login');
  const login = await req('POST', '/login', 'password=longenough', { 'Content-Type': 'application/x-www-form-urlencoded' });
  cookie = /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0];

  // states: off -> watching -> no data -> triggered; forecastActive follows the injected status
  const heat = async () => (await req('GET', `${A}/heat`)).body;
  let h = await heat();
  assert.deepStrictEqual([h.state, h.available, h.forecastActive], ['off', false, false]);
  climate.saveSettings({ inputs: { outdoorTemperature: registry.idFor('ecowitt', 'station', 0, 'tempout') } });
  await req('PUT', `${A}/heat`, { enabled: true, currentTriggerFromTime: '00:00' });
  climate.tick();
  h = await heat();
  assert.deepStrictEqual([h.state, h.available], ['watching', true]);
  station(null, false); climate.tick();
  h = await heat();
  assert.deepStrictEqual([h.state, h.available, h.reason.key], ['watching', false, 'noData'], 'enabled, no data');
  station(40); climate.tick();
  h = await heat();
  assert.strictEqual(h.state, 'triggered'); assert.strictEqual(typeof h.since, 'number');
  fcOn = true;
  assert.strictEqual((await heat()).forecastActive, true);
  // source options carry the unsupported flag
  registry.sync('wunderground', [{ deviceId: 'wu', channelIndex: 0, field: 'temperature.now', capability: 'temperature', unit: '°C', name: 'Temp', room: '', value: null, available: false, attrs: { unsupported: true } }]);
  registry.sync('forecast', [{ deviceId: 'open-meteo', channelIndex: 0, field: 'temperature.now', capability: 'temperature', unit: '°C', name: 'Temp', room: '', value: null, available: false, attrs: { unsupported: true } }]);
  const fg = (await heat()).inputs[0].groups.find((g) => g.source === 'forecast');
  assert.strictEqual(fg.options[0].unsupported, true);
  assert.strictEqual(fg.options[0].value, null);

  // the old threshold is no longer in the form but the API keeps taking it
  const put = await req('PUT', `${A}/stale`, { thresholdMin: 20 });
  assert.strictEqual(put.status, 200);
  assert.strictEqual(put.body.warner.config.thresholdMin, 20);
  assert.strictEqual((await req('PUT', `${A}/stale`, { thresholdMin: 0 })).status, 400, 'range still enforced');

  // page html in both languages
  const mod = (await req('GET', '/static/warnings.mjs')).raw;
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const p = (await req('GET', '/warnings')).raw;
    const cards = p.split('<section class="card"').slice(1);
    assert.strictEqual(cards.length, 4, lang);
    for (const c of cards) {
      assert.ok(/<details data-fold class="w-fold"><summary><h2>[^<]+<\/h2><span class="badge off" data-chip><\/span><\/summary>/.test(c), `${lang}: details[data-fold] with a chip in the summary`);
      assert.ok(!/<summary>[^]*<button[^]*<\/summary>/.test(c.split('</summary>')[0] + '</summary>'), 'no button inside the summary');
    }
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(p.slice(p.indexOf('id="w-heat"'))), `${lang}: no inline script on the page body`);
    assert.ok(!/<label[ >]/.test(p.slice(p.indexOf('id="w-heat"'))), `${lang}: no bare labels in the static html`);
    assert.ok(!warningsPage(lang).includes('thresholdMin'), 'the stale threshold is not offered');
  }
  i18n.setHousehold('de');
  // forecast fields follow their checkbox; the reset-time note and the unsupported mark exist
  assert.ok(/\.disabled = !f\.useForecastHigh\.checked/.test(mod) && mod.includes('forecastHighThresholdC') && mod.includes('forecastTriggerFromTime'));
  assert.ok(mod.includes("class: 'field field-inline span-all'"), 'checkboxes on their own row');
  assert.ok(/\['currentThresholdC', 'num'\], \['currentTriggerFromTime', 'time'\], \['resetTime', 'time'\], \['useForecastHigh', 'bool'\]/.test(mod), 'heat field order');
  assert.ok(!/\['thresholdMin'/.test(mod), 'no stale threshold field');
  assert.ok(mod.includes('REFRESH_MS = 15000'));
  // localStorage only inside try
  const ls = mod.split('\n').filter((l) => l.includes('localStorage'));
  assert.ok(ls.length >= 2 && ls.every((l) => l.includes('try {')), 'localStorage only inside try');
  assert.ok(!/innerHTML/.test(mod));

  // catalogue: every new key in both languages, different texts, no banned words in German
  const keys = ['warnings.chip.off', 'warnings.chip.watching', 'warnings.chip.noData', 'warnings.chip.triggered', 'warnings.forecast.off', 'warnings.resetEarly', 'warnings.source.unsupported', 'warnings.source.gone',
    'warnings.field.currentTriggerFromTime.label', 'warnings.field.forecastTriggerFromTime.label', 'warnings.field.resetTime.hint', 'warnings.field.cooldownMaxSpeed.label', 'warnings.storm.intro', 'warnings.source.hint'];
  for (const k of keys) {
    const de = i18n.t('de', k, { since: 'x' }); const en = i18n.t('en', k, { since: 'x' });
    assert.ok(de !== k && en !== k, `${k} exists in both`);
    assert.notStrictEqual(de, en, `${k} DE differs from EN`);
    assert.ok(!/Entity|Release|Override/.test(de), `${k} wording`);
  }
  assert.ok(i18n.t('de', 'warnings.chip.triggered', { since: '14:05' }).includes('14:05'));
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'lib/web/admin-static/warnings.mjs')));

  // shared source picker model (weather-source.mjs)
  {
    const { pathToFileURL } = require('node:url');
    const { sourceOptions } = await import(pathToFileURL(path.join(__dirname, '../lib/web/admin-static/weather-source.mjs')).href);
    const { fmtNumber } = await import(pathToFileURL(path.join(__dirname, '../lib/web/app/i18n.mjs')).href);
    const I = { t: (k) => k, fmtNumber };
    const o = (id, name, value, unit = '', unsupported = false) => ({ id, name, value, unit, unsupported });
    const groups = [{ source: 'ecowitt', options: [o('a', 'Wind', 3.5, 'km/h'), o('b', 'Leer', null)] }, { source: 'wunderground', options: [] }, { source: 'forecast', options: [o('c', 'Vorh', 4, 'C'), o('d', 'Weg', null), o('e', 'Nein', 1, '', true)] }];
    const r = sourceOptions({ groups, selected: 'a' }, I);
    assert.deepStrictEqual(r.groups.map((g) => g.label), ['warnings.source.ecowitt', 'warnings.source.forecast']);
    assert.strictEqual(r.groups[0].options[0].text, `Wind (${fmtNumber(3.5)} km/h)`);
    assert.strictEqual(r.groups[0].options[1].text, 'Leer', 'null value outside forecast: name only');
    assert.strictEqual(r.groups[1].options[0].text, `Vorh (${fmtNumber(4)} C)`);
    assert.strictEqual(r.groups[1].options[1].text, 'Weg warnings.source.unsupported');
    assert.strictEqual(r.groups[1].options[2].text, 'Nein warnings.source.unsupported');
    assert.deepStrictEqual(r.missing, ['wunderground']);
    assert.strictEqual(r.gone, null, 'offered selection is not gone');
    assert.deepStrictEqual(sourceOptions({ groups, selected: 'zzz' }, I).gone, { value: 'zzz', text: 'warnings.source.gone' });
    assert.strictEqual(sourceOptions({ groups, selected: null }, I).gone, null);
  }
  // --- start-up wait (2026-12-03): after a restart the registry has no state until the station pushes ------------------
  {
    const A = make();
    const ids = ['wind.wind_speed', 'wind.wind_gust', 'wind.wind_direction'];
    A.registry.sync('ecowitt', ids.map((f) => A.eco(f, f.endsWith('direction') ? 'windDirection' : 'wind', 0)));
    A.climate.saveSettings({ inputs: { windSpeed: A.ent(ids[0]), windGust: A.ent(ids[1]), windDirection: A.ent(ids[2]) }, warners: { storm: { enabled: true } } });
    const restart = () => {
      const bus = new EventEmitter();
      const registry = new Registry({ db: A.db, bus });
      const st = { clock: T0 };
      const climate = new Climate({ db: A.db, bus, registry, calendar: { timeZone: () => 'UTC', location: () => ({ latitude: 52.5, longitude: 13.4, fallback: false }) }, variables: null, ruleStore: null, arbiter: null, publish: (i, o) => registry.sync('climate', i, o), now: () => st.clock });
      const sig = (f) => registry.getState(registry.idFor('climate', 'signals', 0, f));
      const push = (a, b, c) => registry.sync('ecowitt', [A.eco(ids[0], 'wind', a), A.eco(ids[1], 'wind', b), A.eco(ids[2], 'windDirection', c)]);
      return { st, registry, climate, sig, push };
    };
    // (a) first tick after the restart: not true, unavailable
    let r = restart();
    r.climate.tick();
    assert.notStrictEqual(r.sig('warning.storm').value, true, 'no storm alarm right after a restart');
    assert.strictEqual(r.sig('warning.storm').available, false);
    // (b) first push 2/4/180 a minute later: calm
    r.st.clock = T0 + MIN; r.push(2, 4, 180); r.climate.tick();
    assert.strictEqual(r.sig('warning.storm').value, false);
    // (c) another restart, no push: waits watchdogThresholdMin (30), then staleData
    r = restart();
    r.climate.tick();
    r.st.clock = T0 + 29 * MIN; r.climate.tick();
    assert.notStrictEqual(r.sig('warning.storm').value, true, 'still waiting at 29 min');
    r.st.clock = T0 + 30 * MIN; r.climate.tick();
    assert.strictEqual(r.sig('warning.storm').value, true);
    assert.strictEqual(r.climate.warn.storm.triggerKind, 'staleData');
    // (d) deny: a real gust during the wait is never held back
    r = restart();
    r.push(null, 100, null); r.climate.tick();
    assert.strictEqual(r.sig('warning.storm').value, true, 'single gust triggers during the wait');
    assert.strictEqual(r.climate.warn.storm.triggerKind, 'instantGust');
    // (e) an input that delivered once and then fails triggers at once
    r = restart();
    r.push(2, 4, 180); r.climate.tick();
    r.st.clock = T0 + 2 * MIN; r.registry.sync('ecowitt', ids.map((f) => A.eco(f, f.endsWith('direction') ? 'windDirection' : 'wind', null, false))); r.climate.tick();
    assert.strictEqual(r.sig('warning.storm').value, true, 'later failure is not delayed');
    assert.strictEqual(r.climate.warn.storm.triggerKind, 'staleData');
    // (f) stale warner: thresholdMin is the start-up wait
    r = restart();
    r.climate.saveSettings({ warners: { stale: { enabled: true, thresholdMin: 10 } } });
    r.climate.tick();
    assert.strictEqual(r.sig('warning.stale').value, false);
    r.st.clock = T0 + 9 * MIN; r.climate.tick();
    assert.strictEqual(r.sig('warning.stale').value, false);
    r.st.clock = T0 + 10 * MIN; r.climate.tick();
    assert.strictEqual(r.sig('warning.stale').value, true);
    // (g) catalogue
    for (const l of ['de', 'en']) assert.ok(i18n.t(l, 'log.code.climate.storm', { kind: 'x', value: 1, missing: 'y' }) !== 'log.code.climate.storm', `${l} text`);
  }
  server.close();
  console.log('warnings-fixes: ok');
})().catch((e) => { console.error(e); process.exit(1); });
