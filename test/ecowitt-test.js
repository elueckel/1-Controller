'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { EcowittConnector, itemsFrom } = require('../lib/connectors/ecowitt/EcowittConnector');
const { createEcowittRoutes } = require('../lib/connectors/ecowitt/routes');
const { parseEcowittPost } = require('../lib/connectors/ecowitt/ecowittPush');
const i18n = require('../lib/core/i18n');

// Realistic HP2550 payload (from the Climate plugin's test).
const KEY = 'A1B2C3D4E5F60718293A4B5C6D7E8F90';
const PAYLOAD = [
  `PASSKEY=${KEY}`, 'stationtype=HP2550_V1.9.4', 'runtime=1234567', 'dateutc=2026-08-23+07:16:10', 'freq=868M',
  'tempf=57.56', 'humidity=81', 'dewptf=51.8', 'heatindexf=57.56', 'windchillf=57.56', 'indoortempf=72.68', 'indoorhumidity=54',
  'baromrelin=29.36', 'baromabsin=29.36', 'winddir=261', 'windspeedmph=10', 'windgustmph=20', 'maxdailygust=25',
  'drain_piezo=0.2', 'rrain_piezo=0', 'yrain_piezo=11.03', 'solarradiation=0.00', 'uv=0',
  'lightning=14', 'lightning_num=1', 'lightning_time=1756012570', 'soilmoisture2=46', 'soilmoisture3=68', 'soilmoisture4=55',
  'soilmoisture5=56', 'soilbatt2=1.3', 'soilbatt3=1.5', 'wh65batt=0', 'wh25batt=0',
].join('&');

(async () => {
  // 1: itemsFrom
  const items = itemsFrom(parseEcowittPost(PAYLOAD).raw, 'Outdoor');
  const by = (f) => items.find((i) => i.field === f);
  assert.ok(Math.abs(by('outdoor.temperature').value - 14.2) < 0.05);
  assert.strictEqual(by('outdoor.temperature').capability, 'temperature');
  assert.strictEqual(by('outdoor.temperature').unit, '°C');
  assert.strictEqual(by('outdoor.humidity').value, 81);
  assert.strictEqual(by('outdoor.humidity').capability, 'humidity');
  assert.strictEqual(by('wind.wind_speed').value, 16.09);
  assert.strictEqual(by('wind.wind_speed').capability, 'wind');
  assert.strictEqual(by('wind.wind_direction').value, 261);
  assert.deepStrictEqual([by('wind.wind_direction').capability, by('wind.wind_direction').unit], ['windDirection', '°']);
  assert.strictEqual(by('pressure.relative').unit, 'hPa');
  assert.strictEqual(by('pressure.relative').capability, 'pressure');
  assert.strictEqual(by('rainfall_piezo.daily').value, 5.08);
  assert.strictEqual(by('rainfall_piezo.daily').capability, 'precipitation');
  assert.strictEqual(by('rainfall_piezo.rain_rate').capability, 'rainRate');
  assert.strictEqual(by('rainfall_piezo.rain_rate').unit, 'mm/h');
  assert.strictEqual(by('solar_and_uvi.solar').capability, 'solarRadiation');
  assert.strictEqual(by('solar_and_uvi.uvi').capability, 'uv');
  assert.strictEqual(by('soil_ch2.soilmoisture').capability, 'measurement');
  assert.strictEqual(by('raining').value, false);
  assert.strictEqual(by('raining').capability, 'rain');
  assert.ok(!items.some((i) => i.field.startsWith('battery.')));
  assert.ok(items.every((i) => i.deviceId === 'station' && i.room === 'Outdoor'));

  // setup: real admin server + real auth with the admin password on
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({}) });
  const auth = createAuth({ db });
  let clock = 1e12;
  const logs = [];
  const ecowitt = new EcowittConnector({ db, log: (m) => logs.push(m), now: () => clock, publish: (i, o) => registry.sync('ecowitt', i, o) });
  const server = createAdminServer({
    registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null,
    rawRoutes: [(q, s, u) => ecowitt.route(q, s, u)], routes: [createEcowittRoutes({ ecowitt, getLanHost: () => '192.168.7.42', adminPort: 8899 })],
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const req = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  const push = (body, headers = { 'Content-Type': 'application/x-www-form-urlencoded' }, path = '/data/report/') => req('POST', path, { headers, body });
  const post = (path, obj, headers = {}) => req('POST', path, { headers: { ...J, ...headers }, body: JSON.stringify(obj) });
  assert.strictEqual((await post('/api/v1/auth/password', { password: 'longenough', password2: 'longenough' })).status, 200);
  assert.strictEqual((await post('/api/v1/auth/confirm', {})).status, 200);
  assert.strictEqual((await req('GET', '/api/v1/entities')).status, 401);
  const cookie = /ac_session=[0-9a-f]+/.exec((await req('POST', '/login', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=longenough' })).headers['set-cookie'][0])[0];
  const A = { Cookie: cookie };
  const entities = () => registry.list().filter((e) => e.connector === 'ecowitt');
  const temp = () => registry.getState(registry.idFor('ecowitt', 'station', 0, 'outdoor.temperature'));

  const put = (b) => req('PUT', '/api/v1/ecowitt/settings', { headers: { ...J, ...A }, body: JSON.stringify(b) });

  // 1b: no PASSKEY configured: answered 200 but ignored (no trust on first use)
  let r = await push(PAYLOAD);
  assert.deepStrictEqual([r.status, r.body], [200, 'OK']);
  assert.strictEqual(entities().length, items.length);
  assert.strictEqual(ecowitt.settings().passkey, undefined, 'no key stored');
  assert.strictEqual(ecowitt.status().hasStation, true);
  assert.ok(!('rejected' in ecowitt.status()));
  assert.strictEqual(ecowitt.status().source.state, 'ok');
  assert.strictEqual((await put({ passkey: 'short' })).status, 200); // ignored
  assert.strictEqual((await put({ passkey: KEY })).status, 200);
  assert.strictEqual(ecowitt.status().source.state, 'ok');
  clock += 10000;

  // 2: no cookie, still accepted; the API stays behind auth
  r = await push(PAYLOAD);
  assert.deepStrictEqual([r.status, r.body], [200, 'OK']);
  assert.ok(r.headers['content-type'].startsWith('text/plain'));
  assert.strictEqual(entities().length, items.length);
  assert.ok(Math.abs(temp().value - 14.2) < 0.05);
  assert.strictEqual((await req('GET', '/api/v1/ecowitt')).status, 401);
  assert.strictEqual(ecowitt.status().hasStation, true);
  assert.strictEqual(ecowitt.status().connected, true);
  assert.deepStrictEqual(ecowitt.status().source, { state: 'ok', at: clock, error: '' });
  const api = JSON.parse((await req('GET', '/api/v1/ecowitt', { headers: A })).body);
  assert.ok(!JSON.stringify(api).includes(KEY));
  assert.strictEqual(api.settings.passkeyMasked, undefined);

  // 3: wrong PASSKEY
  clock += 10000;
  r = await push(PAYLOAD.replace(KEY, 'FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF').replace('tempf=57.56', 'tempf=90'));
  assert.deepStrictEqual([r.status, r.body], [200, 'OK']);
  assert.ok(Math.abs(temp().value - 32.22) < 0.05); // 90 F is plausible now
  assert.ok(!('lastRejected' in ecowitt.status()));
  assert.strictEqual((await push(PAYLOAD.replace(KEY, 'short'))).status, 200); // length mismatch
  assert.ok(!logs.some((l) => /PASSKEY/.test(l)));

  // 4: malformed bodies
  let published = 0;
  const orig = ecowitt.publish;
  ecowitt.publish = (...a) => { published++; return orig(...a); };
  clock += 10000;
  for (const b of ['', '%%%&&==', Buffer.from([0, 255, 254, 1, 2, 3, 200, 100]), `PASSKEY=${KEY}&tempf=--`]) {
    r = await push(b);
    assert.deepStrictEqual([r.status, r.body], [200, 'OK']);
  }
  assert.strictEqual(published, 0);

  // 5: oversize body still 200 'OK'
  r = await push('a=b&'.repeat(18000));
  assert.deepStrictEqual([r.status, r.body], [200, 'OK']);
  assert.strictEqual(published, 0);

  // 6: missing / text plain Content-Type still processed
  r = await push(PAYLOAD, {});
  assert.deepStrictEqual([r.status, r.body], [200, 'OK']);
  assert.strictEqual(published, 1);
  clock += 10000;
  r = await push(PAYLOAD.replace('tempf=57.56', 'tempf=68'), { 'Content-Type': 'text/plain' }, '/ecowitt');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(published, 2);
  assert.strictEqual(temp().value, 20);

  // 7: rate limit
  clock += 1000;
  await push(PAYLOAD.replace('tempf=57.56', 'tempf=50'));
  assert.strictEqual(ecowitt.status().dropped, 2);
  assert.strictEqual(temp().value, 20);

  // 8: stale -> unavailable, next push brings it back
  clock += 10000;
  ecowitt.sweep();
  assert.strictEqual(published, 2); // within staleAfterSec
  clock += 301 * 1000;
  ecowitt.sweep();
  assert.strictEqual(published, 3);
  ecowitt.sweep();
  assert.strictEqual(published, 3); // once
  assert.ok(entities().every((e) => registry.getState(e.id).available === false));
  assert.strictEqual(ecowitt.status().connected, false);
  assert.deepStrictEqual([ecowitt.status().source.state, ecowitt.status().source.error], ['error', 'stale']);
  await push(PAYLOAD);
  assert.ok(entities().every((e) => registry.getState(e.id).available === true));
  assert.strictEqual(ecowitt.status().connected, true);

  // a field missing from a push stays, unavailable
  clock += 10000;
  await push(PAYLOAD.replace('&humidity=81', '&humidity=--'));
  assert.strictEqual(registry.getState(registry.idFor('ecowitt', 'station', 0, 'outdoor.humidity')).available, false);
  assert.strictEqual(temp().available, true);

  // 9: GET /ecowitt is the page, not the raw route
  const page = await req('GET', '/ecowitt', { headers: A });
  assert.strictEqual(page.status, 200);
  i18n.setHousehold('de');
  assert.ok(page.body.includes(i18n.t('de', 'ecowitt.title')) && page.body.includes('lang="de"'));
  assert.ok(!page.body.includes('Weather station') && page.body.includes('Station einrichten'));
  assert.ok(!page.body.toUpperCase().includes(KEY) && !page.body.includes(KEY.slice(0, 12)), 'no PASSKEY in the page');
  // copy fields: the LAN host and the real admin port, the fixed path
  for (const [id, v] of [['eco-host', '192.168.7.42'], ['eco-path', '/ecowitt'], ['eco-port', '8899'], ['eco-protocol', 'Ecowitt'], ['eco-interval', '60']]) assert.ok(page.body.includes(`id="${id}" readonly value="${v}"`), id);
  assert.ok(page.body.includes('data-copy="eco-host"') && page.body.includes('src="/static/ecowitt.mjs"'));
  assert.ok(!/<script>\s*\S/.test(page.body), 'no inline script');
  i18n.setHousehold('en');
  const pageEn = await req('GET', '/ecowitt', { headers: A });
  assert.ok(pageEn.body.includes(i18n.t('en', 'ecowitt.title')) && pageEn.body.includes('lang="en"') && !pageEn.body.includes('Station einrichten'));
  assert.ok(!pageEn.body.toUpperCase().includes(KEY) && !pageEn.body.includes(KEY.slice(0, 12)));
  i18n.setHousehold('de');
  // without a LAN address the request Host header is used, with the hint
  const noLan = createEcowittRoutes({ ecowitt, getLanHost: () => null, adminPort: 8820 });
  let html = '';
  await noLan({ method: 'GET', headers: { host: 'hcu.example.test:8820' } }, { writeHead() {}, end: (b) => { html = b; } }, { url: '/ecowitt' });
  assert.ok(html.includes('id="eco-host" readonly value="hcu.example.test"') && html.includes('Adresszeile'));
  assert.strictEqual((await req('GET', '/ecowitt')).status, 200); // login page, not 'OK'
  assert.ok(!(await req('GET', '/ecowitt')).body.includes('id="eco-host"'), 'password on, no session: login page, not the setup page');
  assert.notStrictEqual((await req('GET', '/data/report/')).body, 'OK');

  // settings API
  assert.strictEqual((await put({ staleAfterSec: 10 })).status, 400);
  assert.strictEqual((await put({ room: 5 })).status, 400);
  assert.strictEqual((await put({ forgetStation: 'yes' })).status, 400);
  assert.strictEqual((await req('PUT', '/api/v1/ecowitt/settings', { headers: J, body: '{}' })).status, 401);
  assert.strictEqual((await put({ room: '<b>Garden</b>', staleAfterSec: 120 })).status, 200);
  assert.strictEqual(registry.get(registry.idFor('ecowitt', 'station', 0, 'outdoor.temperature')).room, '<b>Garden</b>');
  assert.ok(!(await req('GET', '/ecowitt', { headers: A })).body.includes('<b>Garden</b>'));

  // 10: forget the PASSKEY: pushes ignored again until a new one is entered
  assert.strictEqual((await put({ forgetStation: true })).status, 200);
  assert.strictEqual(ecowitt.status().hasStation, false);
  clock += 10000;
  const KEY2 = '0123456789ABCDEF0123456789ABCDEF';
  await push(PAYLOAD.replace(KEY, KEY2).replace('tempf=57.56', 'tempf=32'));
  assert.strictEqual(ecowitt.settings().passkey, undefined);
  assert.strictEqual(temp().value, 0);
  assert.strictEqual((await put({ passkey: KEY2 })).status, 200);
  clock += 10000;
  await push(PAYLOAD.replace(KEY, KEY2).replace('tempf=57.56', 'tempf=32'));
  assert.strictEqual(temp().value, 0);
  clock += 10000;
  await push(PAYLOAD);
  assert.ok(Math.abs(temp().value - 14.2) < 0.05);
  assert.throws(() => ecowitt.send(), TypeError); // read-only

  // 11: per-source-address rate limit (still 200, later pushes ignored)
  clock += 120000;
  const before = ecowitt.status().limited;
  for (let i = 0; i < 25; i++) assert.strictEqual((await push('a=b')).status, 200);
  assert.strictEqual(ecowitt.status().limited - before, 5);
  clock += 10000;
  await push(PAYLOAD.replace(KEY, KEY2).replace('tempf=57.56', 'tempf=50'));
  assert.ok(Math.abs(temp().value - 14.2) < 0.05, 'valid push from a limited address is ignored');
  clock += 61000;
  await push(PAYLOAD.replace(KEY, KEY2).replace('tempf=57.56', 'tempf=50'));
  assert.strictEqual(temp().value, 10, 'window passed, accepted again');

  server.close();
  // source state with an injected clock: only wrong-key pushes -> error(passkey); the state flips back to ok with the right key
  {
    let c2 = 1e12;
    const e2 = new EcowittConnector({ db: openDb(':memory:'), now: () => c2, publish: () => {} });
    assert.strictEqual(e2.status().source.state, 'unset');
    e2.saveSettings({ room: 'Outdoor', staleAfterSec: 300, forgetStation: false, passkey: KEY });
    assert.strictEqual(e2.status().source.state, 'unset');
    e2.receive(PAYLOAD.replace(KEY, 'FFFFFFFFFFFFFFFFFFFFFFFF'), '1.1.1.1');
    assert.deepStrictEqual([e2.status().source.state, e2.status().source.error], ['ok', '']);
    c2 += 400 * 1000;
    assert.strictEqual(e2.status().source.state, 'error');
    c2 += 10000;
    e2.receive(PAYLOAD, '1.1.1.1');
    assert.strictEqual(e2.status().source.state, 'ok');
    c2 += 301 * 1000;
    assert.strictEqual(e2.status().source.state, 'error'); // stale even before the sweep ran
  }
  console.log('ecowitt-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
