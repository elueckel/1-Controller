'use strict';
const assert = require('node:assert');
const { formatValue, esc } = require('../lib/web/admin');

const f = (capability, value, extra = {}, unit = '') => formatValue({ capability, unit }, { value, attrs: {}, available: true, ...extra });
assert.strictEqual(formatValue({ capability: 'switch' }, null), 'Unknown');
assert.strictEqual(f('switch', true, { available: false }), 'Unavailable');
assert.strictEqual(f('switch', true), 'On');
assert.strictEqual(f('switch', false), 'Off');
assert.strictEqual(f('dimmer', 0), 'Off');
assert.strictEqual(f('dimmer', 0.5), '50 %');
assert.strictEqual(f('colour', 0.6), '60 %');
assert.strictEqual(f('shutter', 0), 'Open');
assert.strictEqual(f('shutter', 1), 'Closed');
assert.strictEqual(f('shutter', 0.25), '25 % closed');
assert.strictEqual(f('lock', 'LOCKED'), 'Locked');
assert.strictEqual(f('contact', 'TILTED'), 'Tilted');
assert.strictEqual(f('battery', true), 'Low');
assert.strictEqual(f('battery', false), 'OK');
assert.strictEqual(f('temperature', 21.5, {}, '°C'), '21.5 °C');
assert.strictEqual(f('power', 12.3456, {}, 'W'), '12.35 W');
assert.strictEqual(f('setpoint', 21, {}, '°C'), '21 °C');
assert.strictEqual(f('appliance', 'RUNNING'), 'Running');
assert.strictEqual(esc('<a&"\'>'), '&lt;a&amp;&quot;&#39;&gt;');

// /static/<file>: JS content type, exact names only, behind the login
(async () => {
  const http = require('node:http');
  const { EventEmitter } = require('node:events');
  const { openDb } = require('../lib/core/db');
  const { Registry } = require('../lib/core/registry');
  const { Arbiter } = require('../lib/core/arbiter');
  const { createAuth } = require('../lib/web/auth');
  const { createAdminServer } = require('../lib/web/admin');
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const ok = await req('GET', '/static/rules-model.mjs');
  assert.strictEqual(ok.status, 200);
  assert.match(ok.headers['content-type'], /^text\/javascript/);
  assert.strictEqual(ok.headers['x-content-type-options'], 'nosniff');
  assert.ok(ok.body.includes('export function toForm'));
  assert.strictEqual((await req('GET', '/static/rules-model.mjs', { 'If-None-Match': ok.headers.etag })).status, 304);
  for (const p of ['/static/../index.js', '/static/%2e%2e/index.js', '/static/..%2findex.js', '/static/nope.mjs', '/static/', '/static/sw.js', '/static/rules-model.mjs/x']) assert.strictEqual((await req('GET', p)).status, 404, p);
  assert.strictEqual((await req('POST', '/static/rules-model.mjs', { 'Content-Type': 'application/json' }, '{}')).status, 404);
  for (const p of ['/icon.png', '/favicon.ico']) { // logo favicon: static, before the login gate
    const i = await req('GET', p);
    assert.strictEqual(i.status, 200, p);
    assert.strictEqual(i.headers['content-type'], 'image/png');
    assert.match(i.headers['cache-control'], /public, max-age=/);
    assert.strictEqual((await req('HEAD', p)).status, 200);
    assert.strictEqual((await req('POST', p, { 'Content-Type': 'application/json' }, '{}')).status === 200, false);
  }
  // F5: Host check (DNS rebinding); the Ecowitt push stays open and always answers 200
  const h = async (host, p = '/health') => (await req('GET', p, host === undefined ? {} : { Host: host })).status;
  for (const host of ['127.0.0.1', '10.0.0.5:8820', 'localhost', 'localhost:8820', 'LocalHost', 'hcu1-abcd.local:8820', '[::1]:8820', '[fe80::1]']) assert.strictEqual(await h(host), 200, host);
  for (const host of ['evil.example', 'evil.example:8820', '127.0.0.1.evil.example', 'local', 'x.local.evil.com', '[evil]:80', 'localhost.evil.com']) assert.strictEqual(await h(host), 421, host);
  assert.strictEqual((await req('GET', '/', { Host: 'evil.example' })).status, 421);
  assert.strictEqual((await req('GET', '/api/v1/entities', { Host: 'evil.example' })).body, 'Misdirected Request');
  process.env.ADMIN_ALLOWED_HOSTS = 'hcu.home, Other.Lan';
  assert.strictEqual(await h('hcu.home:8820'), 200);
  assert.strictEqual(await h('other.lan'), 200);
  assert.strictEqual(await h('evil.example'), 421);
  delete process.env.ADMIN_ALLOWED_HOSTS;
  assert.strictEqual(await h('hcu.home'), 421);
  const eco = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, rawRoutes: [async (q, s, u) => { if (q.method !== 'POST' || u !== '/ecowitt') return false; s.writeHead(200); s.end('OK'); return true; }] });
  await new Promise((r) => eco.listen(0, '127.0.0.1', r));
  const ecoReq = (method, host) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: eco.address().port, method, path: '/ecowitt', headers: { Host: host } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.end();
  });
  assert.strictEqual(await ecoReq('POST', 'my-console-name'), 200, 'push with any Host');
  assert.strictEqual(await ecoReq('GET', 'my-console-name'), 421, 'the page itself is checked');
  eco.close();
  const J = { 'Content-Type': 'application/json' };
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  // the login gate answers non-API paths with the login page (API paths get 401): the module must not leak
  const gated = await req('GET', '/static/rules-model.mjs');
  assert.ok(/^text\/html/.test(gated.headers['content-type']) && !gated.body.includes('toForm') && gated.body.includes('type="password"'), 'password on, no session');
  assert.strictEqual((await req('GET', '/api/v1/rules/validate')).status, 401);
  const login = await req('POST', '/login', { 'Content-Type': 'application/x-www-form-urlencoded' }, 'password=longenough');
  const cookie = /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0];
  assert.strictEqual((await req('GET', '/static/rules-model.mjs', { Cookie: cookie })).status, 200);
  server.close();
  console.log('admin-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
