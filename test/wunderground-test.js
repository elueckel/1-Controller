'use strict';
// Wunderground connector + routes. ONLY an injected fake fetch: no real network, nothing is ever sent to wunderground.com.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createRouter } = require('../lib/connectors/contract');
const { WundergroundConnector, callsPerDay, FIELDS } = require('../lib/connectors/wunderground/WundergroundConnector');
const { createWundergroundRoutes } = require('../lib/connectors/wunderground/routes');
const i18n = require('../lib/core/i18n');

const KEY = 'abcdef0123456789abcdef0123456789'; // fake
const PW = 'FAKEstationPW-7731'; // fake
const lines = []; // every log line and console write
const orig = {};
for (const m of ['log', 'error', 'warn', 'info']) { orig[m] = console[m]; console[m] = (...a) => { lines.push(a.join(' ')); }; }
const restore = () => { for (const m of Object.keys(orig)) console[m] = orig[m]; };
const noSecret = (text, what) => { for (const s of [KEY, PW, encodeURIComponent(PW)]) assert.ok(!String(text).includes(s), `${what}: secret leaked`); };

let t = 1700000000000;
const obs = (over = {}) => JSON.stringify({ observations: [{ stationID: 'ITEST1', epoch: Math.floor(t / 1000), humidity: 61, winddir: 200, uv: 3, solarRadiation: 450.5, metric: { temp: 21.5, heatIndex: 21, dewpt: 13.2, windChill: 21.5, windSpeed: 16.09344, windGust: 24, pressure: 1012.3, precipRate: 0, precipTotal: 1.2 }, ...over }] });
const calls = [];
let next = () => ({ status: 200, body: obs() });
const fakeFetch = async (url, opts) => {
  calls.push({ url: String(url), opts });
  const r = next(url);
  if (r instanceof Error) throw r;
  return { status: r.status, headers: { get: () => null }, text: async () => r.body };
};
const reply = (status, body = '') => { next = () => ({ status, body }); };

function make(settings, extra = {}) {
  const db = openDb(':memory:');
  if (settings) setSetting(db, 'wunderground', settings);
  const published = [];
  const log = [];
  const c = new WundergroundConnector({ db, publish: (items) => published.push(items), log: (m) => log.push(m), now: () => t, fetchImpl: fakeFetch, ...extra });
  return { db, c, published, log };
}
const ST = { apiKey: KEY, station: { enabled: true, stationId: 'ITEST1', pollIntervalSec: 300 }, upload: { enabled: false, stationId: '', stationPassword: '', intervalSec: 300 } };
const UP = { apiKey: '', station: { enabled: false, stationId: '', pollIntervalSec: 300 }, upload: { enabled: true, stationId: 'ITEST1', stationPassword: PW, intervalSec: 300 } };

(async () => {
  assert.strictEqual(callsPerDay(300), 288); assert.strictEqual(callsPerDay(60), 1440);

  // --- idle: nothing enabled, no fetch ever; the timer is injectable
  {
    let cb; let cleared = 0;
    const { c } = make(null, { setIntervalFn: (f) => { cb = f; return { unref() {} }; }, clearIntervalFn: () => { cleared += 1; } });
    c.start(); c.start();
    await cb(); await c.tick(); t += 3600000; await c.tick();
    c.stop(); assert.strictEqual(cleared, 1);
    assert.strictEqual(calls.length, 0, 'no fetch while disabled');
    assert.strictEqual(c.status().source.state, 'unset');
    const half = make({ ...ST, apiKey: '' }); await half.c.tick(); // enabled but no key
    assert.strictEqual(calls.length, 0, 'no fetch without credentials');
    assert.strictEqual(typeof c.send, 'undefined', 'read-only: no send');
    assert.throws(() => createRouter([c])({ connector: 'wunderground' }, {}, {}), /accepts no commands/);
  }

  // --- download: parse, entities, interval, floor, request shape
  {
    const { c, published } = make(ST);
    await c.tick();
    assert.strictEqual(calls.length, 1);
    const u = new URL(calls[0].url);
    assert.strictEqual(u.origin + u.pathname, 'https://api.weather.com/v2/pws/observations/current');
    assert.strictEqual(u.searchParams.get('units'), 'm'); assert.strictEqual(u.searchParams.get('stationId'), 'ITEST1');
    assert.strictEqual(calls[0].opts.redirect, 'error'); assert.ok(calls[0].opts.signal, 'timeout signal');
    const items = published[0];
    assert.strictEqual(items.length, Object.keys(FIELDS).length);
    const by = Object.fromEntries(items.map((i) => [i.field, i]));
    assert.ok(items.every((i) => i.deviceId === 'pws' && i.channelIndex === 0 && i.available === true));
    assert.strictEqual(by.temperature.value, 21.5); assert.strictEqual(by.temperature.capability, 'temperature'); assert.strictEqual(by.temperature.unit, '°C');
    assert.strictEqual(by.humidity.value, 61); assert.strictEqual(by.windDirection.capability, 'windDirection');
    assert.strictEqual(by.windGust.capability, 'wind'); assert.strictEqual(by.windGust.unit, 'km/h');
    assert.strictEqual(by.dewPoint.capability, 'measurement'); assert.strictEqual(by.pressure.unit, 'hPa');
    assert.strictEqual(by.precipRate.capability, 'rainRate'); assert.strictEqual(by.uv.capability, 'uv'); assert.strictEqual(by.solarRadiation.unit, 'W/m²');
    assert.strictEqual(c.status().source.state, 'ok');
    await c.tick(); assert.strictEqual(calls.length, 1, 'not due yet');
    t += 299000; await c.tick(); assert.strictEqual(calls.length, 1);
    t += 2000; await c.tick(); assert.strictEqual(calls.length, 2, 'due after 300 s');
    // floor: a stored interval under 60 s still waits 60 s
    setSetting(c.db, 'wunderground', { ...ST, station: { ...ST.station, pollIntervalSec: 5 } });
    c.st.nextAt = 0; calls.length = 0;
    await c.tick(); t += 30000; await c.tick(); assert.strictEqual(calls.length, 1, 'floor 60 s');
    t += 31000; await c.tick(); assert.strictEqual(calls.length, 2);
    // a missing field becomes unavailable but stays
    next = () => ({ status: 200, body: obs({ uv: undefined }) });
    t += 61000; await c.tick();
    assert.strictEqual(c.items.find((i) => i.field === 'uv').available, false);
  }

  // --- error codes
  for (const [mk, code] of [[() => ({ status: 204, body: '' }), 'noData'], [() => ({ status: 200, body: '' }), 'noData'], [() => ({ status: 200, body: '{"observations":[]}' }), 'noData'],
    [() => ({ status: 200, body: obs({ epoch: Math.floor(t / 1000) - 3700 }) }), 'noData'],
    [() => ({ status: 401, body: 'x' }), 'badKey'], [() => ({ status: 403, body: 'x' }), 'badKey'], [() => ({ status: 429, body: 'x' }), 'quota'],
    [() => ({ status: 500, body: 'x' }), 'http'], [() => ({ status: 200, body: 'not json' }), 'parse'], [() => ({ status: 200, body: '"x"' }), 'parse'],
    [() => ({ status: 200, body: ' '.repeat(262145) }), 'parse'], [() => new Error('boom'), 'network']]) {
    const { c, published, log } = make(ST);
    next = mk;
    await c.tick();
    const s = c.status().source;
    assert.deepStrictEqual([s.state, s.error], ['error', code]);
    assert.strictEqual(published.length, 0, `${code}: nothing published`);
    log.forEach((l) => noSecret(l, 'log'));
  }
  reply(200, obs());

  // --- unavailable after 3 missed polls
  {
    const { c, published } = make(ST);
    await c.tick();
    t += 899000; c.sweep(); assert.strictEqual(c.stale, false);
    t += 2000; c.sweep();
    assert.strictEqual(c.stale, true);
    assert.ok(published[published.length - 1].every((i) => i.available === false));
    assert.deepStrictEqual([c.status().source.state, c.status().source.error], ['error', 'stale']);
    next = () => ({ status: 200, body: obs() }); c.st.nextAt = 0; await c.tick();
    assert.strictEqual(c.stale, false); assert.strictEqual(c.status().source.state, 'ok');
  }

  // --- upload
  {
    const inputs = { outdoorTemperature: { value: 20, connector: 'ecowitt' }, outdoorHumidity: { value: 50, connector: 'forecast' }, windSpeed: { value: 16.09344, connector: 'ecowitt' }, windGust: { value: 5, connector: 'wunderground' }, windDirection: { value: 200.4, connector: 'shelly' } };
    let cur = inputs;
    const { c, log } = make(UP, { getInputs: () => cur });
    calls.length = 0; reply(200, 'success\n');
    await c.tick();
    assert.strictEqual(calls.length, 1);
    const u = new URL(calls[0].url);
    assert.strictEqual(u.origin + u.pathname, 'https://weatherstation.wunderground.com/weatherstation/updateweatherstation.php');
    const q = Object.fromEntries(u.searchParams);
    assert.deepStrictEqual([q.action, q.ID, q.PASSWORD, q.dateutc], ['updateraw', 'ITEST1', PW, 'now']);
    assert.strictEqual(q.tempf, '68.0'); assert.strictEqual(q.windspeedmph, '10.0'); assert.strictEqual(q.winddir, '200');
    assert.ok(!('humidity' in q) && !('windgustmph' in q), 'forecast and wunderground inputs are skipped');
    assert.strictEqual(c.status().upload.state, 'ok');
    await c.tick(); assert.strictEqual(calls.length, 1, 'interval');
    // floor 30 s
    setSetting(c.db, 'wunderground', { ...UP, upload: { ...UP.upload, intervalSec: 1 } });
    c.up.nextAt = 0; calls.length = 0;
    await c.tick(); t += 29000; await c.tick(); assert.strictEqual(calls.length, 1, 'floor 30 s'); t += 2000; await c.tick(); assert.strictEqual(calls.length, 2);
    // rejected
    reply(200, 'INVALIDPASSWORDID|Password and/or id are incorrect\n'); t += 40000; await c.tick();
    assert.deepStrictEqual([c.status().upload.state, c.status().upload.error], ['error', 'uploadRejected']);
    log.forEach((l) => noSecret(l, 'upload log'));
    // nothing to send: no request
    cur = { outdoorTemperature: { value: null, connector: 'ecowitt' }, outdoorHumidity: { value: 50, connector: 'forecast' } };
    calls.length = 0; t += 40000; await c.tick();
    assert.strictEqual(calls.length, 0, 'all null: nothing sent');
    assert.strictEqual(c.status().upload.state, 'waiting');
    // upload off: nothing
    const off = make({ ...UP, upload: { ...UP.upload, enabled: false } }, { getInputs: () => inputs }); await off.c.tick(); assert.strictEqual(calls.length, 0);
  }

  // --- secrets in errors: a fetch error that quotes the URL never reaches the status, the log or the console
  {
    const { c, log } = make({ ...ST, upload: { ...UP.upload } }, { getInputs: () => ({ outdoorTemperature: { value: 20, connector: 'ecowitt' } }) });
    next = (url) => new Error(`fetch failed: ${url}`);
    await c.tick();
    const all = JSON.stringify(c.status()) + log.join('\n') + lines.join('\n');
    noSecret(all, 'status/log/console');
    assert.ok(!/api\.weather\.com|weatherstation\.wunderground\.com|apiKey=|PASSWORD=/.test(all), 'no URL in any log');
    assert.strictEqual(c._scrub(`x ${KEY} y ${encodeURIComponent(PW)}`).includes(KEY), false);
    assert.ok(!c._scrub(`PW=${PW}`).includes(PW));
  }
  reply(200, obs());

  // --- routes: direct calls
  const { c: wu, db } = make(null);
  const route = createWundergroundRoutes({ wu });
  const call = async (method, url, body) => {
    let out; let html;
    const res = { writeHead() {}, end(x) { html = x; } };
    const json = (o, status = 200) => { out = { status, o }; };
    const handled = await route({ method }, res, { url, rawBody: body === undefined ? '' : (typeof body === 'string' ? body : JSON.stringify(body)), json });
    return { handled, out, html };
  };
  let r = await call('GET', '/api/v1/wunderground');
  assert.strictEqual(r.out.status, 200); assert.strictEqual(r.out.o.status.source.state, 'unset'); assert.strictEqual(r.out.o.settings.hasApiKey, false);
  assert.strictEqual(r.out.o.limits.callsPerDay, 288); assert.strictEqual(r.out.o.limits.minPollSec, 60);
  assert.strictEqual((await call('GET', '/nope')).handled, false);
  for (const [body, code] of [[{ station: { pollIntervalSec: 59 } }, 'wu.interval'], [{ upload: { intervalSec: 29 } }, 'wu.interval'], [{ station: { stationId: 'a b' } }, 'wu.stationId'], [{ station: { stationId: 'ab' } }, 'wu.stationId'],
    [{ upload: { stationId: 'x'.repeat(21) } }, 'wu.stationId'], [{ apiKey: 'xyz' }, 'wu.apiKey'], [{ apiKey: KEY.slice(1) }, 'wu.apiKey'], [{ station: { enabled: true } }, 'wu.credentials'], [{ upload: { enabled: true, stationId: 'ITEST1' } }, 'wu.credentials'],
    [{ upload: { stationPassword: 'has space' } }, 'wu.password'], [{ station: { enabled: 'yes' } }, 'wu.body'], [[], 'wu.body'], ['{bad', 'wu.body'], [{ apiKey: 5 }, 'wu.body']]) {
    r = await call('PUT', '/api/v1/wunderground/settings', body);
    assert.strictEqual(r.out.status, 400, JSON.stringify(body)); assert.strictEqual(r.out.o.code, code, JSON.stringify(body));
    for (const l of ['de', 'en']) assert.ok(i18n.t(l, `err.${code}.what`) !== `err.${code}.what`, `${l} err.${code}`);
  }
  assert.strictEqual(wu.settings().apiKey, '', 'a rejected PUT stores nothing');
  // test before configuring: 409
  r = await call('POST', '/api/v1/wunderground/test/station', {}); assert.strictEqual(r.out.status, 409); assert.strictEqual(r.out.o.code, 'wu.notConfigured');
  r = await call('POST', '/api/v1/wunderground/test/upload', {}); assert.strictEqual(r.out.status, 409);
  // test with credentials in the body: allowed while disabled, nothing stored
  calls.length = 0; reply(200, obs());
  r = await call('POST', '/api/v1/wunderground/test/station', { apiKey: KEY, stationId: 'ITEST1' });
  assert.strictEqual(r.out.status, 200); assert.strictEqual(r.out.o.ok, true);
  assert.ok(r.out.o.values.some((v) => v.field === 'temperature' && v.value === 21.5 && v.unit === '°C'));
  assert.strictEqual(calls.length, 1); assert.strictEqual(wu.settings().apiKey, '');
  noSecret(JSON.stringify(r.out.o), 'test response');
  reply(204); r = await call('POST', '/api/v1/wunderground/test/station', { apiKey: KEY, stationId: 'ITEST1' });
  assert.deepStrictEqual([r.out.status, r.out.o.ok, r.out.o.error], [200, false, 'noData']);
  r = await call('POST', '/api/v1/wunderground/test/station', { apiKey: 'bad', stationId: 'ITEST1' }); assert.strictEqual(r.out.status, 400);
  // save, blank keeps
  r = await call('PUT', '/api/v1/wunderground/settings', { apiKey: KEY, station: { enabled: true, stationId: 'ITEST1', pollIntervalSec: 120 }, upload: { enabled: true, stationId: 'ITEST2', stationPassword: PW, intervalSec: 60 } });
  assert.strictEqual(r.out.status, 200);
  assert.deepStrictEqual([r.out.o.settings.hasApiKey, r.out.o.settings.upload.hasStationPassword], [true, true]);
  noSecret(JSON.stringify(r.out.o), 'PUT response');
  r = await call('PUT', '/api/v1/wunderground/settings', { apiKey: '', upload: { stationPassword: '  ', enabled: true } });
  assert.strictEqual(r.out.status, 200); assert.strictEqual(wu.settings().apiKey, KEY); assert.strictEqual(wu.settings().upload.stationPassword, PW);
  r = await call('GET', '/api/v1/wunderground'); noSecret(JSON.stringify(r.out.o), 'GET response');
  assert.strictEqual(r.out.o.settings.station.pollIntervalSec, 120);
  // upload test: 429 within 10 s
  wu.getInputs = () => ({ outdoorTemperature: { value: 20, connector: 'ecowitt' } });
  reply(200, 'success'); calls.length = 0;
  r = await call('POST', '/api/v1/wunderground/test/upload', {}); assert.deepStrictEqual([r.out.status, r.out.o.ok, r.out.o.sent], [200, true, 1]);
  r = await call('POST', '/api/v1/wunderground/test/upload', {}); assert.strictEqual(r.out.status, 429); assert.strictEqual(r.out.o.code, 'wu.tooFast');
  assert.strictEqual(calls.length, 1);
  t += 11000; r = await call('POST', '/api/v1/wunderground/test/upload', {}); assert.strictEqual(r.out.status, 200);
  noSecret(JSON.stringify(r.out.o), 'upload test response');
  // page: no secret, both languages
  for (const l of ['de', 'en']) {
    i18n.setHousehold(l);
    r = await call('GET', '/wunderground');
    noSecret(r.html, `page ${l}`);
    assert.ok(r.html.includes(`lang="${l}"`) && r.html.includes('/static/wunderground.mjs') && r.html.includes('id="wu-save"'));
    assert.ok(!/<script(?![^>]*src=)/.test(r.html), 'no inline script');
  }
  i18n.setHousehold('de');
  r = await call('GET', '/wunderground');
  assert.ok(r.html.includes('wunderground.com') && /Eigene Station/.test(r.html));

  // --- behind the admin login, JSON-only
  {
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus });
    const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
    const auth = createAuth({ db });
    const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [route] });
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const req = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => { let d = ''; res.on('data', (x) => { d += x; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d })); });
      q.on('error', reject); q.end(body);
    });
    const J = { 'Content-Type': 'application/json' };
    await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await req('POST', '/api/v1/auth/confirm', J, '{}');
    assert.strictEqual((await req('GET', '/api/v1/wunderground')).status, 401);
    assert.strictEqual((await req('PUT', '/api/v1/wunderground/settings', J, '{}')).status, 401);
    assert.strictEqual((await req('POST', '/api/v1/wunderground/test/station', J, '{}')).status, 401);
    const login = await req('POST', '/login', { 'Content-Type': 'application/x-www-form-urlencoded' }, 'password=longenough');
    const cookie = /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0];
    const ok = await req('GET', '/api/v1/wunderground', { Cookie: cookie });
    assert.strictEqual(ok.status, 200); noSecret(ok.body, 'GET with session');
    assert.strictEqual((await req('PUT', '/api/v1/wunderground/settings', { Cookie: cookie, 'Content-Type': 'text/plain' }, '{}')).status, 415);
    assert.strictEqual((await req('GET', '/wunderground', { Cookie: cookie })).status, 200);
    server.close();
  }

  // --- wired in index.js: read-only router entry, started, stopped, in the status, mounted
  const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  for (const needle of ["{ id: 'wunderground' }", 'wunderground.start()', 'wunderground.stop()', 'wunderground: wunderground.status()', 'createWundergroundRoutes({ wu: wunderground, getForecastCalls: () => forecast.callsPerDay() })']) assert.ok(idx.includes(needle), needle);
  assert.ok(!/\.send\(|systemRequest|sendHm/.test(fs.readFileSync(path.join(__dirname, '..', 'lib/connectors/wunderground/WundergroundConnector.js'), 'utf8')), 'connector never writes to the house');

  restore();
  console.log('wunderground: ok');
})().catch((e) => { restore(); console.error(e); process.exit(1); });
