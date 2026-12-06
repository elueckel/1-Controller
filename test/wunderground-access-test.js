'use strict';
// Wunderground access card: the API key has its own save/clear path (PUT /api/v1/wunderground/settings {apiKey} / {clearApiKey}),
// the forecast sees the stored key, and the key never appears in a response or page. Fake fetch only: nothing leaves this process.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { WundergroundConnector } = require('../lib/connectors/wunderground/WundergroundConnector');
const { createWundergroundRoutes } = require('../lib/connectors/wunderground/routes');
const { ForecastConnector } = require('../lib/connectors/forecast/ForecastConnector');
const { createForecastRoutes } = require('../lib/connectors/forecast/routes');
const i18n = require('../lib/core/i18n');

const KEY = 'abcdef0123456789abcdef0123456789'; // fake
const KEY2 = 'fedcba9876543210fedcba9876543210'; // fake
const PW = 'FAKEstationPW-4417'; // fake

(async () => {
  const db = openDb(':memory:');
  const fetchImpl = async () => { throw new Error('no network in this test'); };
  const wu = new WundergroundConnector({ db, publish: () => {}, fetchImpl });
  const fc = new ForecastConnector({ db, publish: () => {}, fetchImpl, getLocation: () => ({ latitude: 50, longitude: 8, timeZoneId: 'Europe/Berlin', fallback: false }), getWuKey: () => getSetting(db, 'wunderground', {}).apiKey || '' });
  const routes = [createWundergroundRoutes({ wu, getForecastCalls: () => fc.callsPerDay() }), createForecastRoutes({ forecast: fc })];
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const req = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => { let d = ''; res.on('data', (x) => { d += x; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d })); });
    q.on('error', reject); q.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  const login = await req('POST', '/login', { 'Content-Type': 'application/x-www-form-urlencoded' }, 'password=longenough');
  const cookie = /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0];
  const H = { Cookie: cookie, ...J };
  const put = (b) => req('PUT', '/api/v1/wunderground/settings', H, typeof b === 'string' ? b : JSON.stringify(b));
  const get = async () => JSON.parse((await req('GET', '/api/v1/wunderground', { Cookie: cookie })).body);
  const noKey = (text, what) => { for (const s of [KEY, KEY2, PW, encodeURIComponent(PW)]) assert.ok(!String(text).includes(s), `${what}: secret leaked`); };

  // deny: no session
  assert.strictEqual((await req('PUT', '/api/v1/wunderground/settings', J, JSON.stringify({ apiKey: KEY }))).status, 401);
  assert.strictEqual(getSetting(db, 'wunderground', {}).apiKey, undefined, 'nothing stored without a session');

  // station and upload are set first; a PUT with only the key must leave them as they are
  let r = await put({ apiKey: KEY2, station: { enabled: false, stationId: 'ITEST1', pollIntervalSec: 120 }, upload: { enabled: true, stationId: 'ITEST1', stationPassword: PW, intervalSec: 90 } });
  assert.strictEqual(r.status, 200);
  const before = JSON.stringify(wu.settings());
  r = await put({ apiKey: KEY });
  assert.strictEqual(r.status, 200); noKey(r.body, 'PUT response');
  const after = wu.settings();
  assert.strictEqual(after.apiKey, KEY);
  assert.strictEqual(JSON.stringify({ ...after, apiKey: KEY2 }), before, 'station and upload unchanged');
  assert.strictEqual(after.upload.stationPassword, PW); assert.strictEqual(after.station.pollIntervalSec, 120);

  // GET and pages: only the flag, never the key
  const g = await req('GET', '/api/v1/wunderground', { Cookie: cookie });
  noKey(g.body, 'GET'); assert.strictEqual(JSON.parse(g.body).settings.hasApiKey, true);
  for (const l of ['de', 'en']) {
    i18n.setHousehold(l);
    for (const p of ['/wunderground', '/forecast']) { const h = await req('GET', p, { Cookie: cookie }); assert.strictEqual(h.status, 200); noKey(h.body, `${p} ${l}`); }
    const w = (await req('GET', '/wunderground', { Cookie: cookie })).body;
    assert.ok(w.includes('id="access"') && w.includes('id="wu-key"') && w.includes('id="wu-key-save"') && w.includes('id="wu-quota"'), `card ${l}`);
    assert.ok(w.indexOf('id="access"') < w.indexOf('id="station"') && !w.slice(w.indexOf('id="station"')).includes('id="wu-key"'), 'key field only in the access card');
    assert.ok(w.includes(l === 'de' ? 'Wunderground-Zugang' : 'Wunderground access') && w.includes(l === 'de' ? 'Eigene Station' : 'Your own station'));
    assert.ok(!/<script(?![^>]*src=)/.test(w), 'no inline script');
    assert.ok((await req('GET', '/forecast', { Cookie: cookie })).body.includes('href="/wunderground#access"'), 'needKey link');
  }
  i18n.setHousehold('de');

  // the forecast sees the stored key (hasKey), and without a key it reports noKey
  const fcSet = { enabled: true, provider: 'wunderground' };
  fc.saveSettings({ ...fc.settings(), ...fcSet });
  assert.strictEqual(fc.status().hasKey, true); assert.strictEqual(fc.status().reasonCode, '');
  const st = await req('GET', '/api/v1/forecast', { Cookie: cookie });
  assert.strictEqual(JSON.parse(st.body).status.hasKey, true); noKey(st.body, 'forecast API');

  // deny: bad input
  for (const bad of [{ apiKey: 'short' }, { apiKey: 'g'.repeat(32) }, { apiKey: KEY + 'a' }, { apiKey: 12345 }, { apiKey: null }, { apiKey: [KEY] }, { apiKey: { a: 1 } }, { clearApiKey: 'yes' }, { clearApiKey: false }, { clearApiKey: true, apiKey: KEY2 }, '[1]', '{nope']) {
    r = await put(bad);
    assert.strictEqual(r.status, 400, JSON.stringify(bad)); noKey(r.body, 'error body');
    assert.strictEqual(wu.settings().apiKey, KEY, `unchanged after ${JSON.stringify(bad)}`);
  }

  // deny: clearing while the station download is on
  r = await put({ station: { enabled: true, stationId: 'ITEST1' } });
  assert.strictEqual(r.status, 200);
  r = await put({ clearApiKey: true });
  assert.strictEqual(r.status, 400); assert.strictEqual(JSON.parse(r.body).code, 'wu.credentials');
  assert.strictEqual(wu.settings().apiKey, KEY, 'key kept');
  assert.strictEqual(fc.status().hasKey, true);

  // with the station download off the key can be removed; the forecast then reports noKey
  assert.strictEqual((await put({ station: { enabled: false } })).status, 200);
  r = await put({ clearApiKey: true });
  assert.strictEqual(r.status, 200); noKey(r.body, 'clear response');
  assert.strictEqual(wu.settings().apiKey, ''); assert.strictEqual((await get()).settings.hasApiKey, false);
  assert.strictEqual(wu.settings().upload.stationPassword, PW, 'upload key untouched');
  assert.strictEqual(fc.status().hasKey, false); assert.strictEqual(fc.status().reasonCode, 'noKey'); assert.strictEqual(fc.status().state, 'unset');
  // a blank key keeps nothing to keep: still empty, and a new key restores the forecast
  assert.strictEqual((await put({ apiKey: '  ' })).status, 200); assert.strictEqual(wu.settings().apiKey, '');
  assert.strictEqual((await put({ apiKey: KEY2 })).status, 200); assert.strictEqual(fc.status().hasKey, true);

  server.close();
  console.log('wunderground-access: ok');
})().catch((e) => { console.error(e); process.exit(1); });
