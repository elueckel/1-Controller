'use strict';
// Fetch models (POST /api/v1/ai/models): GET <url>/models against a fake provider on 127.0.0.1 only.
const assert = require('node:assert');
const http = require('node:http');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createUserServer } = require('../lib/web/user');
const { createAiRoutes } = require('../lib/web/aiApi');
const { Arbiter } = require('../lib/core/arbiter');
const { Users } = require('../lib/core/users');
const { AiDrafts } = require('../lib/ai/drafts');
const { listModels } = require('../lib/ai/provider');
const { build, fakeProvider } = require('./ai-fixture');

const KEY = 'sk-test-SECRET-key-models-1';
const TYPED = 'sk-test-TYPED-key-models-2';
const list = (ids) => ({ json: { object: 'list', data: ids.map((id) => ({ id, object: 'model' })) } });

(async () => {
  const fp = await fakeProvider();
  const fetchImpl = (u, o) => { assert.ok(String(u).startsWith(`http://127.0.0.1:${fp.port}/`), `loopback only, got ${u}`); return fetch(u, o); };
  const f = build();
  const logs = [];
  const auth = createAuth({ db: f.db });
  const drafts = new AiDrafts({ db: f.db, registry: f.registry, groups: f.groups, variables: f.variables, calendar: f.calendar, notify: f.notify, ruleStore: f.ruleStore, panels: f.panels, auth, fetchImpl, log: (t) => logs.push(t) });
  const arbiter = new Arbiter({ db: f.db, bus: f.bus, registry: f.registry, send: async () => ({ path: '/x' }) });
  const admin = createAdminServer({ registry: f.registry, bus: f.bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createAiRoutes({ drafts })] });
  const users = new Users({ db: f.db, bus: f.bus });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const userSrv = createUserServer({ ai: drafts, users, panels: f.panels, registry: f.registry, variables: f.variables, ruleStore: f.ruleStore, arbiter, runtime: {}, bus: f.bus, log: () => {}, adminPort: 0, version: 'test' });
  const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
  const aport = await listen(admin);
  const uport = await listen(userSrv);
  const call = (port, method, p, obj, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body: b, text: d, headers: res.headers }); });
    });
    r.on('error', reject);
    r.end(obj === undefined ? undefined : JSON.stringify(obj));
  });
  const M = '/api/v1/ai/models';
  let cookie = {};
  const A = (m, p, o) => call(aport, m, p, o, cookie);
  const everything = [];
  const seen = (r) => { everything.push(r.text); return r; };

  // ---- password off: refused before any outbound call (also without a stored config)
  fp.next = () => { throw new Error('the provider must not be called'); };
  await A('PUT', '/api/v1/settings/ai', { url: fp.base, model: 'fake-1', apiKey: KEY });
  assert.strictEqual((await A('POST', M, {})).status, 409);
  assert.strictEqual(fp.hits.length, 0);

  // ---- password on: no cookie = 401, with cookie works
  const pw = await call(aport, 'POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  assert.strictEqual(pw.status, 200);
  assert.strictEqual((await call(aport, 'POST', '/api/v1/auth/confirm', {})).status, 200);
  assert.strictEqual((await call(aport, 'POST', M, {})).status, 401, 'no session');
  assert.strictEqual(fp.hits.length, 0);
  const login = await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: aport, method: 'POST', path: '/login', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, (res) => { res.resume(); res.on('end', () => resolve(res)); });
    r.on('error', reject);
    r.end('password=longenough');
  });
  cookie = { Cookie: /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0] };

  // ---- list works: bearer header, sorted, deduped, filtered, stored key
  fp.next = () => list(['zeta', 'alpha', 'alpha', 'bad id!', 'x'.repeat(101), 'gpt-4o:mini', { no: 'string' }, null]);
  let r = seen(await A('POST', M, {}));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body, { ok: true, status: 'ok', models: ['alpha', 'gpt-4o:mini', 'zeta'], total: 3 });
  let h = fp.hits[fp.hits.length - 1];
  assert.strictEqual(h.url, '/v1/models');
  assert.strictEqual(h.headers.authorization, `Bearer ${KEY}`);
  assert.strictEqual(drafts.config().enabled, false, 'nothing enabled as a side effect');

  // typed key wins and is not saved
  await A('POST', M, { apiKey: TYPED });
  assert.strictEqual(fp.hits[fp.hits.length - 1].headers.authorization, `Bearer ${TYPED}`);
  assert.strictEqual(drafts.config().apiKey, KEY, 'typed key not saved');
  // api-key header style
  await A('POST', M, { auth: 'api-key' });
  h = fp.hits[fp.hits.length - 1];
  assert.deepStrictEqual([h.headers['api-key'], h.headers.authorization], [KEY, undefined]);
  // typed URL on another host without a typed key: the stored key is not sent there
  const before = fp.hits.length;
  assert.strictEqual((await A('POST', M, { url: 'http://localhost:9/v1' })).status, 400);
  assert.strictEqual(fp.hits.length, before);

  // ---- 200 id cap
  fp.next = () => list(Array.from({ length: 300 }, (_, i) => `m${String(i).padStart(3, '0')}`));
  r = seen(await A('POST', M, {}));
  assert.strictEqual(r.body.models.length, 200);
  assert.strictEqual(r.body.total, 300);

  // ---- provider 401 -> ok:false with status and short hint, key scrubbed
  fp.next = () => ({ status: 401, json: { error: { message: `bad key ${KEY}` } } });
  r = seen(await A('POST', M, {}));
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.body.ok, r.body.status, r.body.httpStatus], [false, 'http', 401]);
  assert.ok(r.body.error.includes('bad key') && !r.body.error.includes(KEY));

  // ---- malformed / oversized
  fp.next = () => ({ raw: 'not json' });
  assert.strictEqual(seen(await A('POST', M, {})).body.status, 'format');
  fp.next = () => ({ json: { data: 'nope' } });
  assert.strictEqual(seen(await A('POST', M, {})).body.status, 'format');
  fp.next = () => ({ raw: JSON.stringify({ data: [{ id: 'a'.repeat(300 * 1024) }] }) });
  assert.strictEqual(seen(await A('POST', M, {})).body.status, 'oversize');

  // ---- redirect refused, no second request
  fp.next = (b, req) => (req.url === '/v1/models' ? { status: 302, headers: { Location: `http://127.0.0.1:${fp.port}/elsewhere` }, raw: '' } : list(['x']));
  const hits0 = fp.hits.length;
  assert.strictEqual(seen(await A('POST', M, {})).body.status, 'network');
  assert.strictEqual(fp.hits.length, hits0 + 1);

  // ---- keyless: public host refused, loopback allowed without a header
  fp.next = () => { throw new Error('the provider must not be called'); };
  const n0 = fp.hits.length;
  assert.strictEqual((await A('POST', M, { url: 'https://api.example.com/v1', auth: 'none' })).status, 400);
  assert.strictEqual(fp.hits.length, n0);
  fp.next = () => list(['local-1']);
  r = await A('POST', M, { auth: 'none' });
  assert.deepStrictEqual(r.body.models, ['local-1']);
  assert.strictEqual(fp.hits[fp.hits.length - 1].headers.authorization, undefined);

  // ---- validation
  for (const bad of [{ url: 'ftp://x/y' }, { url: 'http://u:p@127.0.0.1/' }, { url: 'nope' }, { apiKey: 5 }, { auth: 'x' }, { apiKey: 'k'.repeat(4097) }]) {
    assert.strictEqual((await A('POST', M, bad)).status, 400, JSON.stringify(bad));
  }
  assert.strictEqual((await call(aport, 'POST', M, undefined, cookie)).status, 400, 'no body');

  // ---- unit: key scrubbed from network errors, timeout
  const e = await listModels({ url: `http://127.0.0.1:1/${KEY}`, apiKey: KEY, timeoutMs: 2000 }).catch((x) => x);
  assert.ok(e && e.code === 'network' && !e.message.includes(KEY));
  fp.next = () => ({ hang: true });
  const t = await listModels({ url: fp.base, apiKey: KEY, timeoutMs: 200, fetchImpl }).catch((x) => x);
  assert.strictEqual(t.code, 'timeout');

  // ---- audit: one row per call, feature models, no key; counts toward the shared limit
  const audit = (await A('GET', '/api/v1/ai/audit?limit=500')).body.rows.filter((x) => x.feature === 'models');
  assert.ok(audit.length >= 10 && audit.every((x) => x.event === 'provider-call' && x.provider_host === `127.0.0.1:${fp.port}`));
  assert.ok(audit.some((x) => x.result === 'ok') && audit.some((x) => x.result === 'http'));
  const f2 = build();
  const d2 = new AiDrafts({ db: f2.db, registry: f2.registry, groups: f2.groups, variables: f2.variables, calendar: f2.calendar, notify: f2.notify, ruleStore: f2.ruleStore, panels: f2.panels, auth: { isOn: () => true }, fetchImpl });
  d2.saveSettings({ url: fp.base, model: 'm', apiKey: KEY }, 't');
  fp.next = () => list(['a']);
  for (let i = 0; i < 10; i++) assert.strictEqual((await d2.models({}, 't')).ok, true);
  await assert.rejects(d2.models({}, 't'), (x) => x.status === 429);

  // ---- the key is in no response, audit row or log line
  const blob = JSON.stringify([everything, audit, logs, (await A('GET', '/api/v1/settings/ai')).text]);
  assert.ok(!blob.includes(KEY) && !blob.includes(TYPED), 'key leaked');

  // ---- user port has no such route
  const tok = (await call(uport, 'POST', '/api/v1/app/login', { userId: anna.id, pin: '1234', bearer: true })).body.token;
  const n1 = fp.hits.length;
  for (const p of ['/api/v1/ai/models', '/api/v1/app/ai/models']) {
    const x = await call(uport, 'POST', p, {}, { Authorization: `Bearer ${tok}` });
    assert.ok(x.status === 404 || x.status === 403, `${p} -> ${x.status}`);
  }
  assert.strictEqual(fp.hits.length, n1);

  fp.close();
  admin.closeAllConnections(); admin.close(); userSrv.closeAllConnections(); userSrv.close();
  console.log('ai-models-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
