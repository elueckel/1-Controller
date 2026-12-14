'use strict';
// Dashboards stage 2, tab Weather: source choice, min/max, trends, rain sums, forecast cache reads (no fetch), admin routes,
// the browser module against a minimal DOM, and the user port (home network, household only, no ids, no write).
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { ForecastConnector } = require('../lib/connectors/forecast/ForecastConnector');
const { createWeatherView, resolveSources, trendOf } = require('../lib/dashboards/weather');
const { createDashboardRecording } = require('../lib/dashboards/record');
const { createDashboardRoutes } = require('../lib/dashboards/routes');
const { createEnergyView } = require('../lib/dashboards/energy');
const { createUserServer } = require('../lib/web/user');
const { Arbiter } = require('../lib/core/arbiter');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const i18n = require('../lib/core/i18n');
const { fixture } = require('./fixtures/dashboards');

const ROOT = path.join(__dirname, '..');
const NOW = Date.UTC(2026, 11, 4, 11, 0); // 12:00 Europe/Berlin
const SEC = NOW / 1000;
const TZ = 'Europe/Berlin';
const MIDNIGHT = Date.UTC(2026, 11, 3, 23, 0) / 1000;

(async () => {
  const f = fixture({ now: () => NOW });
  const { db, registry, bus, energy, costs } = f;
  i18n.init(db);
  const item = (deviceId, field, capability, unit, value) => ({ deviceId, channelIndex: 0, field, capability, unit, name: `<b>${field}</b>`, room: '', value });
  registry.sync('ecowitt', [
    item('station', 'outdoor.temperature', 'temperature', '°C', 8), item('station', 'outdoor.humidity', 'humidity', '%', 70), item('station', 'pressure.relative', 'pressure', 'hPa', 1015),
    item('station', 'wind.wind_speed', 'wind', 'km/h', 14), item('station', 'wind.wind_gust', 'wind', 'km/h', 31), item('station', 'wind.wind_direction', 'windDirection', '°', 248),
    item('station', 'rainfall.daily', 'precipitation', 'mm', 1.5), item('station', 'rainfall.monthly', 'precipitation', 'mm', 20), item('station', 'rainfall.rain_rate', 'rainRate', 'mm/h', 0),
  ]);
  registry.sync('wunderground', [item('pws', 'temperature', 'temperature', '°C', 99), item('pws', 'uv', 'uv', '', 2)]);
  const eco = (field) => registry.idFor('ecowitt', 'station', 0, field);
  const ids = { temp: eco('outdoor.temperature'), press: eco('pressure.relative'), rain: eco('rainfall.daily'), pwsTemp: registry.idFor('wunderground', 'pws', 0, 'temperature') };

  // ---- sources: station first, pws fills gaps, a missing quantity stays missing
  let s = resolveSources({ db, registry });
  assert.deepStrictEqual([s.temperature, s.uv, s.dewPoint, s.solar, s.rainYear], [ids.temp, registry.idFor('wunderground', 'pws', 0, 'uv'), null, null, null]);
  const climate = { settings: () => ({ inputs: { outdoorTemperature: ids.pwsTemp } }), zoneStore: { list: () => [] } };
  assert.strictEqual(resolveSources({ db, registry, climate }).temperature, ids.pwsTemp, 'the climate input wins over the automatic order');

  // ---- recorded history: a fake recorder for the weather values
  const rows = new Map([
    [ids.temp, [{ t: MIDNIGHT + 3600, av: 1 }, { t: SEC - 3 * 3600 - 60, av: 6 }, { t: SEC - 600, av: 9 }]],
    [ids.press, [{ t: SEC - 3 * 3600 - 60, av: 1018 }]],
  ]);
  const dayStart = (back) => MIDNIGHT - back * 86400;
  const rainRows = [[8, 9], [6, 4], [2, 2], [0, 1]].map(([back, mx]) => ({ t: dayStart(back), mx, av: mx }));
  const recorded = new Set([ids.temp, ids.press, ids.rain]);
  const recorder = {
    state: 'ok', get: (id) => (recorded.has(id) ? { entityId: id } : null), series: () => [],
    range: (id, from, to, res) => ((id === ids.rain && res === 'day' ? rainRows : rows.get(id) || []).filter((r) => r.t >= from && r.t <= to).map((r) => ({ mn: r.av, mx: r.av, ...r }))),
  };

  // ---- forecast: read from the cache only
  let fetches = 0;
  const first = MIDNIGHT;
  const time = Array.from({ length: 72 }, (_, i) => first + i * 3600);
  const arr = (fn) => time.map((t, i) => fn(i));
  setSetting(db, 'forecast', { enabled: true });
  setSetting(db, 'forecast.cache', { provider: 'open-meteo', fetchedAt: NOW - 60000, fc: { time, temp: arr((i) => i % 24), precip: arr(() => 0.1), cloud: arr(() => 50), rad: arr(() => 0), wind: arr(() => 10), gust: arr(() => 20) } });
  const forecast = new ForecastConnector({ db, publish() {}, getLocation: () => ({ latitude: 52, longitude: 13, timeZoneId: TZ }), now: () => NOW, fetchImpl: async () => { fetches += 1; throw new Error('no network'); } });
  const hours = forecast.hourly(SEC, SEC + 48 * 3600);
  assert.strictEqual(hours.length, 49);
  assert.deepStrictEqual([hours[0].t, hours[0].temp, hours[0].precip], [SEC, 12, 0.1]);
  const days = forecast.daily();
  assert.deepStrictEqual(days.map((d) => [d.date, d.min, d.max]), [['2026-12-04', 0, 23], ['2026-12-05', 0, 23], ['2026-12-06', 0, 23]], 'only the days the cache has');
  setSetting(db, 'forecast', { enabled: false });
  assert.deepStrictEqual([forecast.hourly(SEC, SEC + 3600), forecast.daily()], [null, []], 'switched off: nothing');
  setSetting(db, 'forecast', { enabled: true });
  const old = new ForecastConnector({ db, publish() {}, getLocation: () => ({ latitude: 52, longitude: 13, timeZoneId: TZ }), now: () => NOW + 86400000 });
  assert.deepStrictEqual([old.hourly(0, 2e9), old.daily()], [null, []], 'stale: nothing');

  // ---- data
  assert.strictEqual(trendOf([], 5, SEC, 1), null);
  const view = createWeatherView({ db, registry, recorder, forecast, tz: () => TZ, now: () => NOW });
  let d = view.data();
  assert.deepStrictEqual([d.configured, d.station, d.recorded], [true, true, true]);
  assert.deepStrictEqual([d.now.temperature.v, d.sources.temperature, d.now.dewPoint, d.now.solar], [8, 'ecowitt', undefined, undefined]);
  assert.deepStrictEqual([d.today.temperature.min, d.today.temperature.max, d.today.humidity], [1, 9, null], 'min/max only from recorded values');
  assert.deepStrictEqual([d.trend.temperature, d.trend.pressure], [{ delta: 2, dir: 'up' }, { delta: -3, dir: 'down' }]);
  assert.deepStrictEqual(d.rain.week, { mm: 7.5, days: 3, since: null }, '4 + 2 + today (live 1.5 over the recorded 1)');
  assert.deepStrictEqual([d.rain.today, d.rain.month, d.rain.year.since, d.rain.year.mm], [1.5, { mm: 20, since: null }, '2026-11-26', 16.5], 'station counter, else the recorded days with their start');
  for (const id of [...Object.values(ids), 'ecowitt|', '<b>']) assert.ok(!JSON.stringify(d).includes(id), `no id or device name: ${id}`);
  const c = view.charts('24h');
  assert.deepStrictEqual([c.air.map((x) => x.key), c.wind.map((x) => x.key), c.forecast.air.map((x) => x.key)], [['temperature'], ['pressure'], ['fcTemp', 'fcRain']]);
  assert.strictEqual(c.rain.series[0].points.length, 4);
  assert.deepStrictEqual([c.forecast.air[1].minTop, c.rain.series[0].minTop], [2, 5], 'rain axes have a minimum top');

  // nothing at all
  const bare = new Registry({ db: openDb(':memory:'), bus: new EventEmitter() });
  const none = createWeatherView({ db: openDb(':memory:'), registry: bare, recorder, tz: () => TZ, now: () => NOW }).data();
  assert.deepStrictEqual([none.configured, none.station, none.recorded, none.sources, none.rain.today, none.forecast.state], [false, false, false, {}, null, 'disabled']);

  // ---- source settings: only fitting values, all or nothing
  assert.throws(() => view.saveSettings({ weather: { sources: { temperature: ids.press } } }), /fits/);
  assert.throws(() => view.saveSettings({ weather: { sources: { temperature: ids.pwsTemp, nope: null } } }), /unknown quantity/);
  assert.throws(() => view.saveSettings({ added: {} }), /body/);
  assert.strictEqual(resolveSources({ db, registry }).temperature, ids.temp, 'a rejected request stores nothing');
  setSetting(db, 'dashboards', { added: { weather: ['x'] } });
  view.saveSettings({ weather: { sources: { temperature: ids.pwsTemp } } });
  assert.strictEqual(view.data().now.temperature.v, 99);
  const offered = createDashboardRecording({ db, registry, recorder, energy, costs }).needs('weather').items.map((i) => i.entityId);
  assert.ok(offered.includes(ids.pwsTemp) && offered.includes(registry.idFor('wunderground', 'pws', 0, 'uv')), 'what the tab shows can be recorded');
  view.saveSettings({ weather: { sources: { temperature: null } } });
  assert.deepStrictEqual(require('../lib/core/db').getSetting(db, 'dashboards', null), { added: { weather: ['x'] }, weather: { sources: {} } });

  // ---- admin pages and routes
  const routes = createDashboardRoutes({ db, registry, recorder, energy, costs, forecast, now: () => NOW });
  const call = async (method, url, body) => {
    let out; let html;
    const handled = await routes({ method }, { writeHead() {}, end(t) { html = t; } }, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: body === undefined ? '' : JSON.stringify(body), json: (o, status = 200) => { out = { status, o }; } });
    return { handled, out, html };
  };
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const p = (await call('GET', '/dashboards/weather')).html;
    assert.ok(p.includes('id="d-weather"') && p.includes('id="d-compass"') && p.includes('<svg class="chart"') && p.includes('class="ddays"') && p.includes('id="d-wsave"'), lang);
    assert.ok(p.includes('href="/dashboards/weather?range=7d"') && p.includes('src="/static/dashboards.mjs"') && !/<script(?![^>]*\bsrc=)/.test(p));
    assert.ok(!p.includes('<b>outdoor') && p.includes('&lt;b&gt;outdoor'), 'device names are escaped');
    assert.ok(!/dboard\.w\./.test(p) && !p.includes('id="d-wnostation"'), `${lang}: texts`);
    const at = ['d-wtiles', 'd-compass', 'd-whistory', 'd-wdays', 'd-wforecast'].map((id) => p.indexOf(`id="${id}"`));
    assert.ok(at.every((v, i) => v > 0 && (!i || v > at[i - 1])), `${lang}: order ${at}`);
  }
  i18n.setHousehold('de');
  assert.ok((await call('GET', '/dashboards/weather?range=7d')).html.includes(i18n.t('de', 'dboard.w.history7')));
  assert.strictEqual((await call('GET', '/api/v1/dashboards/weather/live')).out.o.now.temperature.v, 8);
  assert.strictEqual((await call('PUT', '/api/v1/dashboards/settings', { weather: { sources: { temperature: 'nope' } } })).out.status, 400);
  assert.strictEqual((await call('DELETE', '/api/v1/dashboards/settings')).handled, false);
  assert.strictEqual((await call('POST', '/api/v1/dashboards/weather/live')).handled, false);
  // empty states name the next step
  const e = fixture();
  e.registry.sync('ecowitt', [], { full: true });
  let page;
  await createDashboardRoutes({ ...e, now: () => NOW })({ method: 'GET' }, { writeHead() {}, end(t) { page = t; } }, { url: '/dashboards/weather', rawBody: '', json() {} });
  assert.ok(page.includes('href="/ecowitt"') && page.includes('href="/forecast"') && page.includes(i18n.t('de', 'dboard.w.setupStation')) && page.includes(i18n.t('de', 'dboard.w.fc.enable')));
  assert.ok(!page.includes('id="d-weather"'));

  // ---- the browser module
  await browser(routes);

  // ---- user port: home network, household only, read only
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => { throw new Error('dashboards never command'); } });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  energy.save({ visibleTo: 'everyone' });
  const dashboards = createEnergyView({ energy, costs, registry, recorder, now: () => NOW });
  const deps = { dashboards, weatherView: view, users, panels, registry, variables, ruleStore, arbiter, runtime: {}, bus, energy, costs, log: () => {} };
  const cookie = (u, scopes) => ({ Cookie: `ac_user=${users.createToken(u.id, { kind: 'session', scopes }).token}` });
  const A = cookie(anna, ['read', 'control', 'view', 'account']);
  const G = cookie(gast, ['read', 'control']);
  const server = createUserServer(deps);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const request = (method, p, headers = {}) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Content-Length': 2 }), ...headers } }, (res) => {
      let t = ''; res.on('data', (x) => { t += x; });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    q.on('error', reject); q.end(method === 'GET' ? undefined : '{}');
  });
  const API = '/api/v1/app/dash/weather';
  assert.strictEqual((await request('GET', API)).status, 401);
  assert.strictEqual((await request('GET', '/dashboard?tab=weather')).status, 401);
  let r = await request('GET', API, A);
  assert.ok(r.status === 200 && JSON.parse(r.text).now.temperature.v === 8);
  const page2 = await request('GET', '/dashboard?tab=weather&range=7d', A);
  assert.ok(page2.text.includes('id="d-back" href="/#/home"'));
  assert.ok(page2.status === 200 && page2.text.includes(`data-api="${API}"`) && page2.text.includes('id="d-weather"') && page2.text.includes('<svg class="chart"'));
  assert.ok(!/ style="|<style|<script(?![^>]*\bsrc=)/.test(page2.text), 'nothing the CSP blocks');
  assert.ok(!/d-recopen|d-dlg|d-wsave|<select|href="\/(recording|ecowitt|forecast|dashboards)/.test(page2.text), 'no write control, no admin link');
  for (const text of [r.text, page2.text]) for (const id of [...Object.values(ids), 'ecowitt|', 'outdoor.temperature', 'wunderground|']) assert.ok(!text.includes(id), `no id: ${id}`);
  assert.ok((await request('GET', '/dashboard', A)).text.includes('href="/dashboard?tab=weather"'));
  // DENY: guests, also while energy is visible to everyone
  assert.strictEqual((await request('GET', API, G)).status, 403);
  assert.strictEqual((await request('GET', '/dashboard?tab=weather', G)).status, 403);
  const gp = await request('GET', '/dashboard', G);
  assert.ok(gp.status === 200 && !gp.text.includes('tab=weather'));
  // DENY: writes, admin paths, proxies
  for (const m of ['POST', 'PUT', 'DELETE']) assert.strictEqual((await request(m, API, A)).status, 404, m);
  assert.strictEqual((await request('PUT', '/api/v1/dashboards/settings', A)).status, 404);
  assert.strictEqual((await request('GET', '/api/v1/dashboards/weather/live', A)).status, 404);
  for (const h of [{ 'x-forwarded-for': '203.0.113.7' }, { 'cf-connecting-ip': '203.0.113.7' }]) {
    for (const p of [API, '/dashboard?tab=weather']) assert.ok([403, 404].includes((await request('GET', p, { ...A, ...h })).status), `proxy ${p}`);
  }
  server.closeAllConnections(); server.close();
  // the external instances never get a view
  const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.strictEqual((idx.match(/weatherView:/g) || []).length, 1);
  assert.ok(!/createUserServer\(\{ external[^}]*weatherView/.test(idx));
  const ext = createUserServer({ ...deps, external: { tunnel: true, port: 443, settings: () => ({}), names: () => ['home.example.org'], adminOn: () => true, clientIp: () => '203.0.113.7', guard: new (require('../lib/core/extGuard').ExtGuard)({ db }) } });
  await new Promise((ok) => ext.listen(0, '127.0.0.1', ok));
  const status = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: ext.address().port, path: API, headers: { Host: 'home.example.org', ...A } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject));
  assert.strictEqual(status, 404, 'tunnel origin');
  ext.closeAllConnections(); ext.close();

  assert.strictEqual(fetches, 0, 'the dashboard never fetches a forecast');
  console.log('dashboards-weather-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });

// Minimal DOM: just what dashboards.mjs and ui.mjs touch on the weather tab.
class Node_ {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.style = {}; this.dataset = {}; this.listeners = {}; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(...kids) { for (const k of kids) this.children.push(typeof k === 'string' ? { text: k } : k); }
  replaceChildren(...kids) { this.children = []; this.append(...kids.filter((k) => k !== null && k !== undefined)); }
  replaceWith() {}
  addEventListener(type, fn) { this.listeners[type] = fn; }
  set textContent(v) { this.children = [{ text: String(v) }]; }
  get textContent() { return this.children.map((c) => (c.text !== undefined ? c.text : c.textContent)).join(''); }
}

async function browser(routes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-weatherdom-'));
  const app = `${pathToFileURL(path.join(ROOT, 'lib/web/app')).href}/`;
  for (const n of ['dashboards.mjs', 'dashboards-model.mjs', 'compass.mjs']) fs.copyFileSync(path.join(ROOT, 'lib/web/admin-static', n), path.join(dir, n));
  fs.writeFileSync(path.join(dir, 'ui.mjs'), fs.readFileSync(path.join(ROOT, 'lib/web/admin-static/ui.mjs'), 'utf8').replace(/(['`])\/app\//g, `$1${app}`));
  const real = { fetch: global.fetch, setInterval: global.setInterval };
  const ids = Object.fromEntries(['d-weather', 'd-wtiles', 'd-compass', 'd-wrain', 'd-wsource', 'd-stamp', 'msg'].map((n) => [`#${n}`, new Node_('div')]));
  const urls = [];
  global.document = { documentElement: { lang: 'de' }, visibilityState: 'visible', body: { dataset: { readonly: '1' } }, createElement: (t) => new Node_(t), createElementNS: (ns, t) => new Node_(t), createTextNode: (t) => ({ text: t }), querySelector: (q) => ids[q] || null, addEventListener() {} };
  global.location = { search: '?range=24h', href: 'http://x/dashboards/weather' };
  global.setInterval = () => 0;
  global.fetch = async (url) => {
    urls.push(url);
    let out = {};
    await routes({ method: 'GET' }, null, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: '', json: (o) => { out = JSON.parse(JSON.stringify(o)); } });
    return { ok: true, status: 200, json: async () => out };
  };
  try {
    const model = await import(pathToFileURL(path.join(dir, 'dashboards-model.mjs')).href);
    assert.deepStrictEqual([0, 248, 359, 45].map(model.compassCode), ['N', 'W', 'N', 'NE']);
    await import(pathToFileURL(path.join(dir, 'dashboards.mjs')).href);
    assert.deepStrictEqual(urls, ['/api/v1/dashboards/weather/live?range=24h']);
    const text = (n) => ids[`#${n}`].textContent;
    assert.ok(text('d-wtiles').includes('Außentemperatur') && text('d-wtiles').includes('steigend') && !text('d-wtiles').includes('Taupunkt'), 'missing quantities have no tile');
    assert.ok(text('d-compass').includes('Westen (W)') && text('d-compass').includes('Böen'));
    assert.ok(text('d-wrain').includes('Werte von 3 Tagen') && text('d-wrain').includes('erst seit 26.11.'));
    assert.ok(text('d-wsource').includes('Ecowitt'));
    assert.ok(!/NaN|undefined|null|dboard\./.test(Object.keys(ids).map((k) => ids[k].textContent).join(' ')));
  } finally {
    Object.assign(global, real);
    delete global.document;
    delete global.location;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
