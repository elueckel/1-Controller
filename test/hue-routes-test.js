'use strict';

// /hue page and /api/v1/hue routes (H2): pinning, pairing, enable, unpair, masking, deny cases. Fake bridge on 127.0.0.1 only.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { HueConnector } = require('../lib/connectors/hue/HueConnector');
const { createHueRoutes } = require('../lib/connectors/hue/routes');
const i18n = require('../lib/core/i18n');
const { createFakeHue, KEY } = require('./fixtures/fake-hue');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 4000) {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(10); }
}

(async () => {
  const fake = await createFakeHue();
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const hue = new HueConnector({ db, publish: (i, o) => registry.sync('hue', i, o), coalesceMs: 50, backoffBaseMs: 20, backoffMaxMs: 80, syncMs: 3600000, roomNames: () => registry.rooms() });
  let clock = 1000000;
  const server = createAdminServer({ registry, bus, getStatus: () => ({ hue: hue.status() }), arbiter, auth, captureFile: null, routes: [createHueRoutes({ hue, now: () => clock })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const seen = []; // every byte the server sent: the key must be in none of it
  const req = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { seen.push(d); let o = null; try { o = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body: d, o }); });
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const posts = () => fake.requests.filter((q) => q.method === 'POST' && q.path === '/api').length;
  const withKey = () => fake.requests.filter((q) => q.key).length;

  // page: both languages, no inline script, data-help on every card, words not codes
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const r = await req('GET', '/hue');
    assert.strictEqual(r.status, 200);
    assert.ok(r.body.includes(`lang="${lang}"`) && r.body.includes(i18n.t(lang, 'hue.title')));
    assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(r.body.replace(/<style[\s\S]*?<\/style>/g, '')), `${lang}: inline script`);
    assert.ok(r.body.includes('/static/hue.mjs'));
    const cards = r.body.match(/<section class="card"[^>]*>/g);
    assert.ok(cards.length >= 8 && cards.every((c) => c.includes('data-help=')), `${lang}: card without data-help`);
  }
  i18n.setHousehold('de');
  assert.strictEqual((await req('GET', '/static/hue.mjs')).status, 200);

  // fresh state: masked, nothing sent to the bridge
  let r = await req('GET', '/api/v1/hue');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.o.settings.hasKey, false);
  assert.ok(!('apiKey' in r.o.settings) && !('certPem' in r.o.settings));
  assert.strictEqual(fake.requests.length, 0);

  // deny cases: key cannot be set, bad hosts, probe needs a valid host
  assert.strictEqual((await req('PUT', '/api/v1/hue/settings', { apiKey: 'FAKE-HUE-KEY-0000' })).o.code, 'hue.keyPairingOnly');
  for (const host of ['8.8.8.8', 'user@10.0.0.1', '10.0.0.1/path', 'http://10.0.0.1', 'example.com', '10.0.0.999', '', 5]) {
    assert.strictEqual((await req('PUT', '/api/v1/hue/settings', { host })).status, 400, `PUT host ${host}`);
    assert.strictEqual((await req('POST', '/api/v1/hue/probe', { host })).status, 400, `probe host ${host}`);
  }
  assert.strictEqual((await req('PUT', '/api/v1/hue/settings', { enabled: 'yes' })).status, 400);
  assert.strictEqual((await req('PUT', '/api/v1/hue/settings', { enabled: true })).o.code, 'hue.pairFirst', 'enable without pin and key');
  assert.strictEqual(fake.requests.length, 0, 'no bridge call so far');
  // wrong methods fall through to 404 (pairing needs POST)
  for (const [m, p] of [['GET', '/api/v1/hue/pair'], ['PUT', '/api/v1/hue/pair'], ['GET', '/api/v1/hue/probe'], ['GET', '/api/v1/hue/unpair'], ['DELETE', '/api/v1/hue']]) assert.strictEqual((await req(m, p)).status, 404, `${m} ${p}`);

  for (const m of ['GET', 'POST']) assert.strictEqual((await req(m, '/api/v1/hue/rooms')).status, 404, `${m} rooms`);

  // probe: GET only toward the bridge, never a key, PEM stays on the server
  r = await req('POST', '/api/v1/hue/probe', { host: fake.host });
  assert.strictEqual(r.status, 200, r.body);
  assert.ok(r.o.certSha256 && r.o.bridgeId && !('certPem' in r.o) && !r.body.includes('BEGIN CERTIFICATE'));
  assert.ok(fake.requests.length > 0 && fake.requests.every((q) => q.method === 'GET' && !q.key));
  const fp = r.o.certSha256;

  // pin confirm must match the probe
  assert.strictEqual((await req('PUT', '/api/v1/hue/settings', { host: fake.host, certSha256: 'AA:BB' })).status, 409);
  assert.strictEqual((await req('PUT', '/api/v1/hue/settings', { host: '127.0.0.2:1', certSha256: fp })).status, 409, 'other host than probed');
  r = await req('PUT', '/api/v1/hue/settings', { host: fake.host, certSha256: fp });
  assert.strictEqual(r.status, 200);
  assert.ok(r.o.settings.hasCert && r.o.settings.certSha256 === fp && r.o.settings.hasKey === false && r.o.status.configured);
  clock += 11 * 60000;
  assert.strictEqual((await req('PUT', '/api/v1/hue/settings', { host: fake.host, certSha256: fp })).status, 409, 'probe result expired');

  // pairing: needs confirm, one POST per click, 101 -> 409, 3 s gap
  const before = posts();
  assert.strictEqual((await req('POST', '/api/v1/hue/pair', {})).status, 400);
  assert.strictEqual((await req('POST', '/api/v1/hue/pair', { confirm: 'true' })).status, 400);
  assert.strictEqual(posts(), before, 'no POST without confirm:true');
  r = await req('POST', '/api/v1/hue/pair', { confirm: true });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.o.code, 'hue.linkButton');
  assert.strictEqual(posts(), before + 1, 'exactly one POST per click');
  assert.strictEqual((await req('POST', '/api/v1/hue/pair', { confirm: true })).status, 429);
  assert.strictEqual(posts(), before + 1, 'rate-limited click sends nothing');
  clock += 4000;
  fake.linkButton = true;
  r = await req('POST', '/api/v1/hue/pair', { confirm: true });
  assert.strictEqual(r.status, 200, r.body);
  assert.strictEqual(r.o.settings.hasKey, true);
  assert.strictEqual(r.o.settings.enabled, false, 'pairing does not enable');
  assert.strictEqual(r.o.status.connected, false);
  assert.strictEqual(registry.list().length, 0);
  assert.ok(!fake.requests.some((q) => q.key), 'pairing sent no key');

  // enable: connects, resources from the cache
  r = await req('PUT', '/api/v1/hue/settings', { enabled: true });
  assert.strictEqual(r.status, 200);
  await until(() => hue.status().connected, 'connected');
  r = await req('GET', '/api/v1/hue/resources');
  assert.ok(r.o.lights.length >= 3 && r.o.sensors.length >= 1 && Array.isArray(r.o.scenes) && Array.isArray(r.o.automations));
  assert.ok(registry.list().some((e) => e.present));
  r = await req('POST', '/api/v1/hue/test', {});
  assert.strictEqual(r.o.ok, true);
  assert.strictEqual((await req('POST', '/api/v1/hue/resync', {})).status, 200);
  // assign lamps to an existing room: local only, never a bridge write
  registry.sync('hm', [{ deviceId: 'HM1', channelIndex: 1, field: 'f', capability: 'temperature', name: 'Thermo', room: 'Wohnzimmer', unit: '°C', value: 20 }]);
  r = await req('GET', '/api/v1/hue/resources');
  assert.ok(r.o.rooms.includes('Wohnzimmer') && r.o.rooms.includes('Hof'), JSON.stringify(r.o.rooms));
  let ct = r.o.lights.find((l) => l.id === 'light-ct');
  assert.ok(ct && ct.hueRoom === 'No room' && ct.assigned === false);
  const nonGet = () => fake.requests.filter((q) => q.method !== 'GET').length;
  const ng0 = nonGet();
  const roomOf = (rid) => registry.get(registry.idFor('hue', rid, 0, 'light')).room;
  const rooms0 = () => getSetting(db, 'hue.rooms', {});
  r = await req('PUT', '/api/v1/hue/rooms', { lights: ['light-ct', 'light-plug'], room: 'Wohnzimmer' });
  assert.strictEqual(r.status, 200, r.body);
  assert.deepStrictEqual(rooms0(), { 'light-ct': 'Wohnzimmer', 'light-plug': 'Wohnzimmer' });
  assert.strictEqual(roomOf('light-ct'), 'Wohnzimmer');
  assert.strictEqual(roomOf('light-plug'), 'Wohnzimmer');
  ct = r.o.lights.find((l) => l.id === 'light-ct');
  assert.ok(ct.room === 'Wohnzimmer' && ct.hueRoom === 'No room' && ct.assigned === true);
  assert.strictEqual((await req('POST', '/api/v1/hue/resync', {})).status, 200);
  await sleep(150);
  assert.strictEqual(roomOf('light-ct'), 'Wohnzimmer', 'survives a resync');
  r = await req('PUT', '/api/v1/hue/rooms', { lights: ['light-plug'], room: null });
  assert.strictEqual(r.status, 200, r.body);
  assert.strictEqual(roomOf('light-plug'), 'No room');
  assert.deepStrictEqual(rooms0(), { 'light-ct': 'Wohnzimmer' });
  // deny: nothing stored, nothing changed, no bridge write
  const keep = JSON.stringify(rooms0());
  const bad = async (body, status, code, extra) => {
    r = await req('PUT', '/api/v1/hue/rooms', body, extra);
    assert.strictEqual(r.status, status, `${JSON.stringify(body)} -> ${r.body}`);
    if (code) assert.strictEqual(r.o.code, code);
    assert.strictEqual(JSON.stringify(rooms0()), keep);
    assert.strictEqual(roomOf('light-ct'), 'Wohnzimmer');
    assert.strictEqual(roomOf('light-plug'), 'No room');
  };
  await bad({ lights: ['light-plug'], room: 'Keller' }, 400, 'hue.unknownRoom');
  await bad({ lights: ['light-plug', 'nope'], room: 'Hof' }, 404, 'hue.unknownLight');
  await bad({ lights: ['motion-1'], room: 'Hof' }, 404, 'hue.unknownLight');
  await bad({ lights: 'light-ct', room: 'Hof' }, 400);
  await bad({ lights: [], room: 'Hof' }, 400);
  await bad({ lights: ['light-plug', 'light-plug'], room: 'Hof' }, 400);
  await bad({ lights: ['light-plug'], room: 5 }, 400);
  await bad({ lights: ['light-plug'] }, 400);
  await bad(['light-plug'], 400);
  const tp = await req('PUT', '/api/v1/hue/rooms', { lights: ['light-plug'], room: 'Hof' }, { 'Content-Type': 'text/plain' });
  assert.strictEqual(tp.status, 415);
  const ho = await req('PUT', '/api/v1/hue/rooms', { lights: ['light-plug'], room: 'Hof' }, { Host: 'evil.example' });
  assert.strictEqual(ho.status, 421);
  assert.strictEqual(JSON.stringify(rooms0()), keep);
  assert.strictEqual(nonGet(), ng0, 'room assignment sent no bridge write');
  assert.ok((await req('GET', '/hue')).body.includes('id="hue-bulk-room"'));

  registry.sync('hm', [], { full: true }); // test entity gone again
  assert.ok(withKey() > 0 && fake.requests.filter((q) => q.key).every((q) => q.key === KEY && q.method === 'GET'), 'only GETs carry the key (H2 has no lamp writes)');

  // unpair: key gone, disabled, entities missing, no bridge call
  const n = fake.requests.length;
  r = await req('POST', '/api/v1/hue/unpair', {});
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.o.settings.hasKey, false);
  assert.strictEqual(r.o.settings.enabled, false);
  assert.ok(registry.list().every((e) => !e.present));
  assert.ok(fake.requests.length <= n + 1, 'unpair is local (at most the closing stream request)');

  // a host change without a confirmed pin of the same bridge clears the key
  r = await req('POST', '/api/v1/hue/probe', { host: fake.host });
  await req('PUT', '/api/v1/hue/settings', { host: fake.host, certSha256: r.o.certSha256 });
  clock += 4000;
  assert.strictEqual((await req('POST', '/api/v1/hue/pair', { confirm: true })).o.settings.hasKey, true);
  r = await req('PUT', '/api/v1/hue/settings', { host: '127.0.0.1:9' });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.o.settings.hasKey, r.o.settings.hasCert, r.o.settings.enabled], [false, false, false], 'host change to an unconfirmed bridge drops key and pin');

  // the key is in no response
  assert.ok(seen.length > 20 && seen.every((b) => !b.includes(KEY)), 'application key leaked into a response');
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM events").all()).includes(KEY), 'key in events');

  // the address alone can be saved without probing (a new host drops key and pin, nothing is sent to it)
  const q0 = fake.requests.length;
  const hs = await req('PUT', '/api/v1/hue/settings', { host: '10.20.30.40' });
  assert.strictEqual(hs.status, 200, hs.body);
  assert.strictEqual((await req('GET', '/api/v1/hue')).o.settings.host, '10.20.30.40');
  assert.strictEqual(fake.requests.length, q0, 'saving an address contacts no bridge');

  // password on, no session: 401 and no bridge call; the user port has no hue routes
  const p0 = posts();
  await req('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await req('POST', '/api/v1/auth/confirm', {});
  for (const [m, p] of [['GET', '/api/v1/hue'], ['POST', '/api/v1/hue/pair'], ['POST', '/api/v1/hue/probe'], ['PUT', '/api/v1/hue/settings'], ['POST', '/api/v1/hue/unpair']]) {
    assert.strictEqual((await req(m, p, m === 'GET' ? undefined : { confirm: true, host: fake.host })).status, 401, `${m} ${p}`);
  }
  assert.strictEqual(posts(), p0, 'unauthenticated pair sent nothing');
  const noSess = await req('PUT', '/api/v1/hue/rooms', { lights: ['light-ct'], room: null });
  assert.strictEqual(noSess.status, 401);
  assert.deepStrictEqual(getSetting(db, 'hue.rooms', {}), { 'light-ct': 'Wohnzimmer' }, 'no session: unchanged');
  const root = path.join(__dirname, '..');
  const idx = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  const adminCall = idx.slice(idx.indexOf("['admin', createAdminServer("));
  assert.ok(/createHueRoutes\(\{ hue \}\)/.test(adminCall.slice(0, adminCall.indexOf('ADMIN_PORT]'))), 'mounted on the admin server');
  assert.ok(idx.split('createHueRoutes(').length === 2, 'mounted exactly once');
  for (const f of ['lib/web/user.js', 'lib/web/userApi.js']) assert.ok(!/hue/i.test(fs.readFileSync(path.join(root, f), 'utf8')), `${f} must not know the hue routes`);

  hue.stop();
  server.close();
  await fake.close();
  console.log('hue-routes-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
