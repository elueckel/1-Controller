'use strict';
// Ecowitt without a station key (owner decision 2026-12-01): plausibility, field whitelist, LAN-only source, rate limits,
// read-only, legacy cleanup, page and catalogue. Fake clock, in-memory DB, loopback only.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { esc } = require('../lib/web/adminShell');
const { EcowittConnector, itemsFrom } = require('../lib/connectors/ecowitt/EcowittConnector');
const { createEcowittRoutes } = require('../lib/connectors/ecowitt/routes');
const { parseEcowittPost } = require('../lib/connectors/ecowitt/ecowittPush');
const i18n = require('../lib/core/i18n');

const root = path.join(__dirname, '..');
const mk = (db = openDb(':memory:')) => {
  const o = { db, clock: 1e12, logs: [], published: 0 };
  o.e = new EcowittConnector({ db, log: (m) => o.logs.push(m), now: () => o.clock, publish: () => { o.published++; } });
  return o;
};
const LAN = '192.168.1.50';

(async () => {
  // 1: plausibility
  const p = (q) => parseEcowittPost(q);
  const has = (r, g, f) => Boolean(r.raw[g] && r.raw[g][f]);
  let r = p('tempf=500&humidity=101&winddir=400&baromrelin=5&solarradiation=5000&uv=99&windspeedmph=-3&dewptf=50&indoorhumidity=100');
  assert.ok(!has(r, 'outdoor', 'temperature') && !has(r, 'outdoor', 'humidity') && !has(r, 'wind', 'wind_direction'));
  assert.ok(!has(r, 'pressure', 'relative') && !has(r, 'solar_and_uvi', 'solar') && !has(r, 'solar_and_uvi', 'uvi') && !has(r, 'wind', 'wind_speed'));
  assert.ok(has(r, 'outdoor', 'dew_point') && has(r, 'indoor', 'humidity'), 'valid values stay');
  for (const x of ['outdoor.temperature', 'outdoor.humidity', 'wind.wind_direction', 'pressure.relative', 'solar_and_uvi.solar', 'solar_and_uvi.uvi', 'wind.wind_speed']) assert.ok(r.meta.outOfRange.includes(x), x);
  assert.ok(has(p('humidity=100'), 'outdoor', 'humidity'));
  for (const bad of ['%20', '0x10', '1e3', 'NaN', 'Infinity', '-Infinity', '', '--']) assert.strictEqual(p(`humidity=${bad}`).meta.fieldCount, 0, `rejected: ${bad}`);
  assert.strictEqual(p('humidity=50&humidity=60').meta.fieldCount, 0, 'repeated key');
  assert.strictEqual(p('humidity=50').meta.fieldCount, 1);
  assert.strictEqual(p('tempf=-4').raw.outdoor.temperature.value, '-20');

  // 2: unknown fields and lengths
  r = p(`PASSKEY=SECRETVALUE123&foo=1&command=on&tempf=50&stationtype=${'S'.repeat(200)}&${Array.from({ length: 100 }, (_, i) => `${'k'.repeat(60)}${i}=1`).join('&')}`);
  assert.ok(!JSON.stringify(r.raw).includes('foo') && !JSON.stringify(r.raw).includes('command'));
  assert.ok(!r.meta.unknownKeys.includes('PASSKEY') && !JSON.stringify(r.meta).includes('SECRETVALUE123'));
  assert.ok(r.meta.unknownKeys.length <= 20 && r.meta.unknownKeys.every((k) => k.length <= 40));
  assert.ok(r.meta.stationType.length <= 40);
  assert.ok(r.meta.unknownKeys.includes('foo') || r.meta.unknownKeys.length === 20);

  // 3: items only from the whitelist, no battery
  const items = itemsFrom(p('tempf=50&foo=1&wh65batt=0&soilbatt2=1.3&soilmoisture2=40&PASSKEY=X').raw, 'Outdoor');
  assert.deepStrictEqual(items.map((i) => i.field).sort(), ['outdoor.temperature', 'soil_ch2.soilmoisture']);

  // 4: accepted with no key and with any key; nothing key-like in settings, status, lastPush or logs
  let t = mk();
  assert.strictEqual(t.e.receive('tempf=50', LAN).accepted, true);
  t.clock += 10000;
  assert.strictEqual(t.e.receive('PASSKEY=SECRETVALUE123&tempf=51', LAN).accepted, true);
  const dump = JSON.stringify([t.e.settings(), t.e.status(), t.e.lastPush(), t.logs, getSetting(t.db, 'ecowitt', {})]);
  assert.ok(!dump.includes('SECRETVALUE123') && !/passkey/i.test(dump));

  // 5: legacy row
  let db = openDb(':memory:');
  setSetting(db, 'ecowitt', { passkey: 'LEGACYKEY0123456789', room: 'Garden' });
  t = mk(db);
  assert.ok(!('passkey' in getSetting(db, 'ecowitt', {})));
  assert.strictEqual(t.e.settings().room, 'Garden');
  assert.strictEqual(t.e.status().hasStation, true);
  assert.strictEqual(t.e.status().source.state, 'waiting');
  const routes = createEcowittRoutes({ ecowitt: t.e, getLanHost: () => '192.168.7.42', adminPort: 8820 });
  let out;
  await routes({ method: 'GET' }, {}, { url: '/api/v1/ecowitt', json: (o) => { out = o; } });
  assert.ok(!/passkey|LEGACYKEY/i.test(JSON.stringify(out)));
  db = openDb(':memory:');
  setSetting(db, 'ecowitt', { passkey: '', room: 'Garden' });
  t = mk(db);
  assert.deepStrictEqual([t.e.status().hasStation, t.e.status().source.state], [false, 'unset']);

  // 6: 5 s gap
  t = mk();
  assert.strictEqual(t.e.receive('tempf=50', LAN).accepted, true);
  t.clock += 4999;
  assert.strictEqual(t.e.receive('tempf=51', LAN).reason, 'rate');
  t.clock += 1;
  assert.strictEqual(t.e.receive('tempf=51', LAN).accepted, true);

  // 7: per-address limit
  t = mk();
  for (let i = 0; i < 20; i++) assert.notStrictEqual(t.e.receive('tempf=50', LAN).reason, 'source-rate');
  assert.strictEqual(t.e.receive('tempf=50', LAN).reason, 'source-rate');
  assert.notStrictEqual(t.e.receive('tempf=50', '192.168.1.51').reason, 'source-rate');
  t.clock += 61000;
  assert.strictEqual(t.e.receive('tempf=52', LAN).accepted, true);

  // 8: route(): sender outside the home network is ignored (deny), loopback and LAN are accepted
  t = mk();
  const send = async (addr, body = 'tempf=50', url = '/ecowitt') => {
    const q = Readable.from([Buffer.from(body)]);
    q.method = 'POST'; q.socket = { remoteAddress: addr };
    const res = { head: null, body: '', writeHead(s) { this.head = s; }, end(b) { this.body = b; } };
    assert.strictEqual(await t.e.route(q, res, url), true);
    return res;
  };
  let res = await send('203.0.113.5');
  assert.deepStrictEqual([res.head, res.body, t.published, t.e.status().limited, t.e.status().hasStation], [200, 'OK', 0, 1, false]);
  assert.strictEqual((await send('::ffff:203.0.113.5')).body, 'OK');
  assert.strictEqual(t.published, 0);
  await send('127.0.0.1');
  assert.strictEqual(t.published, 1);
  t.clock += 10000;
  await send('::ffff:192.168.1.9', 'tempf=51', '/data/report/');
  assert.strictEqual(t.published, 2);
  assert.strictEqual((await t.e.route({ method: 'GET' }, {}, '/ecowitt')), false);

  // 9 + 10: real admin server and real arbiter with a spy on send
  db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  let sends = 0;
  const arbiter = new Arbiter({ db, bus, registry, send: async () => { sends++; return {}; } });
  const auth = createAuth({ db });
  t = mk(db);
  t.e.publish = (i, o) => { t.published++; registry.sync('ecowitt', i, o); };
  const server = createAdminServer({
    registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null,
    rawRoutes: [(q, s, u) => t.e.route(q, s, u)], routes: [createEcowittRoutes({ ecowitt: t.e, getLanHost: () => null })],
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const port = server.address().port;
  const post = (body) => new Promise((resolve) => {
    const q = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/ecowitt', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, (s) => {
      let d = '';
      s.on('data', (c) => { d += c; });
      s.on('end', () => resolve([s.statusCode, d]));
    });
    q.on('error', () => resolve(['error', '']));
    q.end(body);
  });
  for (const body of ['x'.repeat(70000), '', '\u0000\u0001%%%=&&&&=', 'tempf=500', 'tempf=--']) assert.deepStrictEqual(await post(body), [200, 'OK']);
  assert.strictEqual(t.published, 0, 'nothing published from garbage');
  assert.deepStrictEqual(await post('PASSKEY=whatever&tempf=50&humidity=50'), [200, 'OK']);
  assert.strictEqual(t.published, 1);
  assert.ok(registry.list().some((e) => e.connector === 'ecowitt'));
  assert.strictEqual(sends, 0, 'no device command from any push');
  assert.strictEqual(t.e.send, undefined);
  server.close();

  // 11: forget and re-register; a sent passkey is ignored
  t = mk();
  t.e.receive('tempf=50', LAN);
  const rt = createEcowittRoutes({ ecowitt: t.e, getLanHost: () => null });
  const put = async (b) => { let code = 200; await rt({ method: 'PUT' }, {}, { url: '/api/v1/ecowitt/settings', rawBody: JSON.stringify(b), json: (o, c) => { if (c) code = c; } }); return code; };
  assert.strictEqual(t.e.status().hasStation, true);
  assert.strictEqual(await put({ forgetStation: true }), 200);
  assert.deepStrictEqual([t.e.status().hasStation, t.e.status().source.state], [false, 'unset']);
  t.clock += 10000;
  t.e.receive('tempf=51', LAN);
  assert.strictEqual(t.e.status().hasStation, true);
  assert.strictEqual(await put({ passkey: 'x' }), 200);
  assert.ok(!('passkey' in getSetting(t.db, 'ecowitt', {})));

  // 12: page, DE and EN
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    let html = '';
    await rt({ method: 'GET', headers: { host: 'hcu.example.test:8820' } }, { writeHead() {}, end: (b) => { html = b; } }, { url: '/ecowitt' });
    assert.ok(!html.includes('id="passkey"') && !/passkey/i.test(html), lang);
    assert.ok(html.includes(esc(i18n.t(lang, 'ecowitt.open.hint'))), lang);
  }
  i18n.setHousehold('de');

  // 13: catalogue and source
  const de = (await import(pathToFileURL(path.join(root, 'lib/web/app/i18n-de.mjs')).href)).default;
  const en = (await import(pathToFileURL(path.join(root, 'lib/web/app/i18n-en.mjs')).href)).default;
  const idx = (await import(pathToFileURL(path.join(root, 'lib/web/app/help-index.mjs')).href)).default;
  const gone = ['ecowitt.key.heading', 'ecowitt.key.intro', 'ecowitt.key.label', 'ecowitt.key.hint', 'ecowitt.key.placeholderSet', 'ecowitt.key.placeholderNew', 'ecowitt.source.passkey', 'ecowitt.status.rejected.one', 'ecowitt.status.rejected.other', 'help.ecowitt.key.title', 'help.ecowitt.key.short', 'help.ecowitt.key.long'];
  const fresh = ['ecowitt.settings.heading', 'ecowitt.open.hint', 'ecowitt.source.unset', 'ecowitt.status.outOfRange.one', 'ecowitt.status.outOfRange.other', 'help.ecowitt.open.title', 'help.ecowitt.open.short', 'help.ecowitt.open.long'];
  for (const [name, cat] of [['de', de], ['en', en]]) {
    for (const k of gone) assert.ok(!(k in cat), `${name} ${k} removed`);
    for (const k of fresh) assert.ok(typeof cat[k] === 'string' && cat[k], `${name} ${k} present`);
  }
  assert.ok(!('ecowitt.key' in idx) && idx['ecowitt.open'] && idx['page.weather.stations'].related.includes('ecowitt.open'));
  assert.ok(de['help.ecowitt.open.short'].includes('Heimnetz') && en['help.ecowitt.open.short'].includes('home network'));
  assert.ok(/plausib/.test(de['help.ecowitt.open.long']) && /plausible/.test(en['help.ecowitt.open.long']));
  assert.ok(!fs.readFileSync(path.join(root, 'lib/connectors/ecowitt/EcowittConnector.js'), 'utf8').includes('timingSafeEqual'));

  console.log('ecowitt-open-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
