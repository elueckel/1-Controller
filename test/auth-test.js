'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb, openFallbackDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');

async function boot(db, extra = {}) {
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({ entities: 0, ...extra }), arbiter, auth, captureFile: null });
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
  const post = (path, obj, headers = {}) => req('POST', path, { headers: { ...J, ...headers }, body: JSON.stringify(obj) });
  const login = (password) => req('POST', '/login', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `password=${password}` });
  return { server, auth, req, post, login };
}

(async () => {
  const db = openDb(':memory:');
  let s = await boot(db);

  assert.strictEqual((await s.req('GET', '/api/v1/entities')).status, 200); // 1
  assert.strictEqual((await s.post('/api/v1/auth/password', { password: 'short', password2: 'short' })).status, 400); // 2
  const pw = await s.post('/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  assert.strictEqual(pw.status, 200);
  const { recoveryUrl } = JSON.parse(pw.body);
  assert.match(recoveryUrl, /\/reset\/[0-9a-f]{64}$/);
  assert.deepStrictEqual(JSON.parse((await s.req('GET', '/api/v1/auth')).body), { mode: 'off', pending: true });
  assert.strictEqual((await s.req('GET', '/api/v1/entities')).status, 200);

  assert.strictEqual((await s.post('/api/v1/auth/confirm', {})).status, 200); // 3
  assert.strictEqual((await s.req('GET', '/api/v1/entities')).status, 401);
  const home = await s.req('GET', '/');
  assert.strictEqual(home.status, 200);
  assert.ok(home.body.includes('type="password"'));
  assert.strictEqual((await s.req('GET', '/health')).status, 200);

  assert.strictEqual((await s.login('wrongpass')).status, 401); // 4
  const ok = await s.login('longenough');
  assert.strictEqual(ok.status, 303);
  const cookie = /ac_session=[0-9a-f]+/.exec(ok.headers['set-cookie'][0])[0];
  assert.strictEqual((await s.req('GET', '/api/v1/entities', { headers: { Cookie: cookie } })).status, 200);

  const plain = await s.req('POST', '/api/v1/commands', { headers: { 'Content-Type': 'text/plain', Cookie: cookie }, body: '{}' }); // 5
  assert.strictEqual(plain.status, 415);

  assert.strictEqual(createAuth({ db }).isOn(), true); // 6

  const reset = await s.req('GET', new URL(recoveryUrl).pathname); // 7
  assert.strictEqual(reset.status, 200);
  assert.strictEqual((await s.req('GET', '/api/v1/entities')).status, 200);
  assert.strictEqual(createAuth({ db }).isOn(), false);
  s.server.close();

  // 8: lockout
  s = await boot(openDb(':memory:'));
  await s.post('/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await s.post('/api/v1/auth/confirm', {});
  for (let i = 0; i < 5; i++) assert.strictEqual((await s.login('nope')).status, 401);
  assert.strictEqual((await s.login('nope')).status, 429);
  assert.strictEqual((await s.login('longenough')).status, 429);
  s.server.close();

  // 9: F2 memory fallback never fails open
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-auth-'));
  const good = path.join(dir, 'good.db');
  const real = openDb(good);
  s = await boot(real);
  await s.post('/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await s.post('/api/v1/auth/confirm', {});
  s.server.close();
  real.close();
  s = await boot(openFallbackDb(good)); // readable file with auth on: password still enforced
  assert.strictEqual((await s.req('GET', '/api/v1/entities')).status, 401);
  assert.strictEqual((await s.login('longenough')).status, 303);
  s.server.close();
  const bad = path.join(dir, 'bad.db');
  fs.writeFileSync(bad, 'this is not a database, just junk bytes '.repeat(100));
  s = await boot(openFallbackDb(bad)); // unreadable file: locked
  assert.strictEqual((await s.req('GET', '/api/v1/entities')).status, 503);
  assert.strictEqual((await s.req('GET', '/')).status, 503);
  assert.strictEqual((await s.req('GET', '/health')).status, 200);
  s.server.close();
  s = await boot(openFallbackDb(path.join(dir, 'missing.db')), { db: 'error: x' }); // nothing stored: unchanged
  assert.ok((await s.req('GET', '/')).body.includes(require('../lib/core/i18n').t('de', 'health.db'))); // page is German by default
  assert.strictEqual((await s.req('GET', '/api/v1/entities')).status, 200);
  s.server.close();
  // F13a: the failure map is bounded
  {
    const auth = createAuth({ db: openDb(':memory:'), maxTracked: 3 });
    await auth.handle({ method: 'POST', headers: { host: 'h' }, socket: { remoteAddress: 'x' } }, { writeHead() {}, end() {} }, '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await auth.handle({ method: 'POST', headers: { host: 'h' }, socket: { remoteAddress: 'x' } }, { writeHead() {}, end() {} }, '/api/v1/auth/confirm', '{}');
    for (let i = 0; i < 8; i++) await auth.handle({ method: 'POST', headers: { host: 'h' }, socket: { remoteAddress: `ip${i}` } }, { writeHead() {}, end() {} }, '/login', 'password=wrong');
    assert.strictEqual(auth.tracked(), 3);
  }
  // M1: raw upload routes deny in locked mode (DB fallback), when a password is set without a session, and allow only with the password off
  {
    const { createSystemRoutes } = require('../lib/web/systemRoutes');
    const { createLegacyUploadRoutes } = require('../lib/web/legacyUploadRoutes');
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-m1-'));
    const mkRes = () => ({ status: 0, writeHead(s) { this.status = s; }, end() {} });
    const mkReq = (url) => Object.assign(require('node:stream').Readable.from([Buffer.from('abc')]), { method: 'POST', url, headers: { 'content-type': 'application/octet-stream', 'content-length': '3' }, socket: { remoteAddress: '127.0.0.1' } });
    const probe = async (db) => {
      const auth = createAuth({ db });
      let ingested = 0; let touched = 0;
      const sys = createSystemRoutes({ backups: { ingest: async () => { ingested += 1; return {}; } }, auth });
      const stub = new Proxy({}, { get: () => () => { touched += 1; return []; } });
      const leg = createLegacyUploadRoutes({ auth, store: stub, registry: stub, variables: stub, groups: stub, calendar: stub, notify: stub, tmpRoot: dir2 });
      const a = mkRes(); await sys.uploadRoute(mkReq('/api/v1/system/backups/upload'), a, '/api/v1/system/backups/upload');
      const b = mkRes(); await leg(mkReq('/api/v1/rules/import-legacy-db'), b, '/api/v1/rules/import-legacy-db');
      return { a: a.status, b: b.status, ingested, touched, allowed: auth.allowed(mkReq('/x')) };
    };
    const lockedPath = path.join(dir2, 'bad.db');
    fs.writeFileSync(lockedPath, 'this is not a database, just junk bytes '.repeat(100));
    const L = await probe(openFallbackDb(lockedPath));
    assert.deepStrictEqual([L.a, L.b, L.ingested, L.touched, L.allowed], [401, 401, 0, 0, false], 'locked mode must deny both raw routes');
    assert.deepStrictEqual(fs.readdirSync(dir2).filter((f) => f.startsWith('ac-legacy-')), [], 'nothing written in locked mode');
    const onDb = openDb(':memory:');
    require('../lib/core/db').setSetting(onDb, 'auth', { mode: 'on', hash: 'scrypt$x', recoveryTokenHash: 'y' });
    const N = await probe(onDb);
    assert.deepStrictEqual([N.a, N.b, N.ingested, N.allowed], [401, 401, 0, false], 'password on without session stays denied');
    const requireDb = openDb(':memory:');
    require('../lib/core/db').setSetting(requireDb, 'auth', { mode: 'weird' });
    assert.strictEqual((await probe(requireDb)).allowed, false, 'unknown mode denies');
    const O = await probe(openDb(':memory:'));
    assert.deepStrictEqual([O.a, O.b, O.ingested, O.allowed], [200, 400, 1, true], 'password off still allowed');
    fs.rmSync(dir2, { recursive: true, force: true });
  }
  console.log('auth-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
