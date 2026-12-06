'use strict';
// Admin framing headers, user-port Host check, webhooks.allowUnlock settings route.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createUserServer } = require('../lib/web/user');
const { createUserApi } = require('../lib/web/userApi');
const { createRulesRoutes } = require('../lib/web/rulesApi');

const get = (server, path, host, extra = {}) => new Promise((resolve, reject) => {
  const headers = { ...(host === undefined ? {} : { Host: host }), ...extra };
  const r = http.request({ host: '127.0.0.1', port: server.address().port, path, headers }, (res) => {
    let d = '';
    res.on('data', (c) => { d += c; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
  });
  r.on('error', reject);
  r.end();
});
const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s)));

(async () => {
  // admin: framing headers on every response, and the Unlock button asks first
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const admin = await listen(createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null }));
  for (const p of ['/', '/health', '/nope', '/api/v1/status']) {
    const r = await get(admin, p);
    assert.strictEqual(r.headers['x-frame-options'], 'DENY', p);
    assert.strictEqual(r.headers['content-security-policy'], "frame-ancestors 'none'", p);
    assert.strictEqual(r.headers['x-content-type-options'], 'nosniff', p);
  }
  assert.ok((await get(admin, '/devices')).body.includes(`confirm(${JSON.stringify(require('../lib/core/i18n').t('de', 'devices.unlockConfirm'))})`), 'unlock still asks first');

  // proxy/tunnel headers: the admin port refuses them (also /health), no header gives 200
  for (const p of ['/health', '/']) {
    assert.strictEqual((await get(admin, p)).status, 200, p);
    for (const h of ['CF-Connecting-IP', 'CF-Ray', 'X-Forwarded-For', 'Forwarded']) assert.strictEqual((await get(admin, p, undefined, { [h]: '203.0.113.7' })).status, 403, `${p} ${h}`);
  }
  admin.close();

  // user api with a stub: guests (no PIN) never through a proxy, client address is the socket, Secure only with tls
  {
    const seen = [];
    const people = [{ id: 'a', name: 'Anna', role: 'user' }, { id: 'g', name: 'Gast', role: 'guest' }];
    const users = {
      list: () => people,
      verifyPin: (id, pin, ip) => { seen.push(ip); return { ok: true, user: people.find((p) => p.id === id) }; },
      createToken: () => ({ token: 't' }),
      resolve: (tok) => (tok === 'guest' ? { user: people[1], scopes: ['read'], tokenId: 'x', kind: 'session' } : null),
      setPin() {},
    };
    const call = async (api, headers, path, body, method = 'POST') => {
      const out = { headers: {} };
      const res = { setHeader: (k, v) => { out.headers[k] = v; }, writeHead(s, h) { out.status = s; Object.assign(out.headers, h); }, end(t) { out.body = t ? JSON.parse(t) : null; } };
      await api({ method, headers, socket: { remoteAddress: '192.168.9.9' } }, res, { url: `/api/v1/app/${path}`, rawBody: JSON.stringify(body || {}) });
      return out;
    };
    const api = createUserApi({ users, panels: {}, ruleStore: {}, registry: {} });
    assert.strictEqual((await call(api, { 'x-forwarded-for': '203.0.113.7' }, 'login', { userId: 'g' })).status, 403);
    assert.strictEqual((await call(api, {}, 'login', { userId: 'g' })).status, 200);
    assert.strictEqual((await call(api, { 'cf-connecting-ip': '203.0.113.7' }, 'login-options', null, 'GET')).body.hasGuest, false);
    assert.strictEqual((await call(api, {}, 'login-options', null, 'GET')).body.hasGuest, true);
    assert.strictEqual((await call(api, { forwarded: 'for=203.0.113.7', authorization: 'Bearer guest' }, 'me', null, 'GET')).status, 401);
    assert.strictEqual((await call(api, { authorization: 'Bearer guest' }, 'me', null, 'GET')).status, 200);
    seen.length = 0;
    await call(api, { 'cf-connecting-ip': '203.0.113.7' }, 'login', { userId: 'a', pin: '1' });
    assert.deepStrictEqual(seen, ['192.168.9.9'], 'forged proxy headers never become the client address');
    const proto = { 'x-forwarded-proto': 'https' };
    assert.doesNotMatch((await call(api, proto, 'login', { userId: 'a', pin: '1' })).headers['Set-Cookie'], /Secure/);
    const apiTls = createUserApi({ users, panels: {}, ruleStore: {}, registry: {}, tls: {} });
    assert.match((await call(apiTls, {}, 'login', { userId: 'a', pin: '1' })).headers['Set-Cookie'], /; Secure/);
  }

  // user port: Host check (421 for foreign names), allowed via env
  const user = await listen(createUserServer({}));
  const code = async (h) => (await get(user, '/health', h)).status;
  for (const h of ['evil.example.com', 'evil.example.com:8821', 'home.example.com']) assert.strictEqual(await code(h), 421, h);
  for (const h of ['127.0.0.1:8821', 'localhost', '192.168.1.5', '[::1]:8821', 'hcu.local', undefined]) assert.strictEqual(await code(h), 200, String(h));
  process.env.USER_ALLOWED_HOSTS = 'Home.Example.com, other.example.org';
  assert.strictEqual(await code('home.example.com'), 200);
  assert.strictEqual(await code('evil.example.com'), 421);
  delete process.env.USER_ALLOWED_HOSTS;
  assert.strictEqual(await code('home.example.com'), 421);
  user.close();

  // settings/webhooks: default off, boolean only
  const runtime = { webhookSettings: () => ({ allowUnlock: false, ...saved }), setWebhookSettings: (b) => { Object.assign(saved, b); return runtime.webhookSettings(); } };
  const saved = {};
  const route = createRulesRoutes({ store: {}, registry, calendar: {}, variables: {}, groups: {}, notify: {}, runtime });
  const call = async (method, raw) => { const out = {}; await route({ method }, {}, { url: '/api/v1/settings/webhooks', params: new URLSearchParams(), rawBody: raw, json: (o, s = 200) => { out.status = s; out.body = o; } }); return out; };
  assert.deepStrictEqual((await call('GET')).body, { allowUnlock: false });
  for (const bad of ['{"allowUnlock":"yes"}', '{"x":1}', '{}', '[]', 'nope']) assert.strictEqual((await call('PUT', bad)).status, 400, bad);
  assert.strictEqual((await call('PUT', '{"allowUnlock":true}')).body.allowUnlock, true);
  console.log('hardening-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
