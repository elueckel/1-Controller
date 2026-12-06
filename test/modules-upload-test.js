'use strict';
// Phase 3: uploading module packages (docs/modules.md, CLAUDE.md rule 9). Admin port only, local admin only.
// Deny matrix first (nothing may be stored by any refused request), then the happy path with the REAL runner (skipped without --permission):
// approve with sha256, x-<id> connector through the Arbiter router, settings with masked secrets, versions, rollback, disable/enable,
// password off and restore stop the child, a changed file refuses to start, remove, the user port knows none of it.
// Spawns runner children: after an interrupted run, check `pgrep -fl modules/runner.js` and kill leftovers.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createUserServer } = require('../lib/web/user');
const { createCorePages } = require('../lib/web/corePages');
const { createModulesRoutes, createUploadRoute, readState } = require('../lib/web/modulesRoutes');
const { createModuleHost } = require('../lib/modules/host');
const { createUploads } = require('../lib/modules/uploads');
const { createRouter } = require('../lib/connectors/contract');
const { sha256 } = require('../lib/modules/package');
const i18n = require('../lib/core/i18n');

const PERMISSION = process.allowedNodeEnvironmentFlags.has('--permission');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, ms = 8000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) assert.fail(`timeout waiting for ${what}`); await sleep(25); } };
const root = path.join(__dirname, '..');
const demoCode = fs.readFileSync(path.join(__dirname, 'fixtures/modules/upload-demo.js'), 'utf8');
const roCode = "'use strict'; module.exports = (api) => { api.publish([{ deviceId: 'd', channelIndex: 0, field: 'f', capability: 'power', name: 'P', value: 1 }], { full: true }); };";
const f = (key, type, extra = {}) => ({ key, type, label: { de: key, en: key }, ...extra });
const manifest = (over = {}) => ({
  id: 'demo', version: '1.0.0', apiVersion: 1, name: { de: 'Demo', en: 'Demo' }, description: { de: 'Test', en: 'Test' }, reads: ['power'], writes: ['switch'],
  net: [{ proto: 'http', host: 'host', port: 'port' }], settings: { fields: [f('host', 'host'), f('port', 'port'), f('apiKey', 'secret')] }, ...over,
});
const pack = (m, code = demoCode, extra = {}) => JSON.stringify({ format: 'ac-module', apiVersion: 1, manifest: m, code, ...extra });

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-modupload-'));
  const modDir = path.join(dir, 'modules');
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const logs = [];
  const log = (t, l, ev) => logs.push({ t, l, ev });
  const evs = (code) => logs.filter((l) => l.ev && l.ev.code === code);
  const auth = createAuth({ db });
  // the test client is itself a self peer, so the peer rules and the password are switchable here (production uses the real ones, checked below)
  const flags = { pw: true, lan: true, self: false, hold: false };
  const authGate = { isOn: () => flags.pw && auth.isOn(), allowed: (r) => auth.allowed(r) };
  const peer = { isLan: () => flags.lan, self: () => flags.self };
  const modules = createModuleHost({ registry, log, timings: { pingMs: 100, pongTimeoutMs: 3000, backoffBaseMs: 20, backoffMaxMs: 100 } });
  const uploads = createUploads({ db, modules, registry, dir: modDir, log, allowed: () => authGate.isOn() && readState(db).uploads, sandboxOk: () => { const c = readState(db).selfcheck; return Boolean(c && c.passed && c.node === process.version); } });
  const arbiter = new Arbiter({ db, bus, registry, send: createRouter([], (id) => uploads.resolve(id)) });
  const route = createModulesRoutes({ db, modules, apply: () => {}, log, uploads, auth: authGate, peer });
  const server = createAdminServer({
    db, registry, bus, getStatus: () => ({ version: '9.9.9', hm: { connected: false }, entities: 0 }), arbiter, auth, captureFile: null, userPort: 8821,
    tunnelActive: () => flags.hold && modules.uploadedRunning(), // index.js: tunnel.active() || modules.uploadedRunning()
    rawRoutes: [createUploadRoute({ db, auth: authGate, uploads, peer })], routes: [route, createCorePages({})],
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  let cookie = '';
  const origin = `http://127.0.0.1:${port}`;
  const req = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const hs = { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers };
    if (hs['Content-Type'] === null) delete hs['Content-Type'];
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: hs, agent: false }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body: d, json: j }); });
    });
    r.on('error', (e) => reject(new Error(`${method} ${p}: ${e.message}`)));
    r.end(body === undefined ? undefined : typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  });
  const up = (body, headers) => req('POST', '/api/v1/modules/upload', body, { Origin: origin, ...headers });
  const act = (method, p, body) => req(method, p, body === undefined ? (method === 'DELETE' ? undefined : {}) : body, { Origin: origin });
  const stored = () => (fs.existsSync(modDir) ? fs.readdirSync(modDir).flatMap((d) => fs.readdirSync(path.join(modDir, d))) : []);
  const nothingStored = (why) => { assert.deepStrictEqual(stored(), [], why); assert.deepStrictEqual(Object.keys(readState(db).installed), [], why); };

  // log in (password on)
  await req('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  assert.strictEqual((await req('POST', '/api/v1/auth/confirm', {})).status, 200);
  const lr = await req('POST', '/login', 'password=longenough', { 'Content-Type': 'application/x-www-form-urlencoded' });
  cookie = (await new Promise((res) => { const r = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/login', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, (x) => { x.resume(); res(String(x.headers['set-cookie'] || '').split(';')[0]); }); r.end('password=longenough'); }));
  assert.ok(cookie && lr.status < 500, 'logged in');
  const good = pack(manifest());

  // ---- uploads switch: default off ----
  assert.strictEqual(readState(db).uploads, false);
  let r = await up(good);
  assert.deepStrictEqual([r.status, r.json.code], [403, 'modules.uploadsOff'], 'uploads off by default');
  nothingStored('uploads off');
  r = await req('PUT', '/api/v1/modules/uploads', { enabled: true }, { Origin: 'http://evil.example' });
  assert.deepStrictEqual([r.status, r.json.code], [403, 'modules.badOrigin']);
  flags.pw = false;
  r = await act('PUT', '/api/v1/modules/uploads', { enabled: true });
  assert.deepStrictEqual([r.status, r.json.code], [403, 'modules.passwordOff'], 'cannot be switched on without the password');
  flags.pw = true;
  assert.strictEqual((await act('PUT', '/api/v1/modules/uploads', { enabled: 'yes' })).status, 400);
  assert.strictEqual(readState(db).uploads, false, 'refused requests changed nothing');
  r = await act('PUT', '/api/v1/modules/uploads', { enabled: true });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json.uploads, true);

  // ---- deny matrix (nothing is stored by any of these) ----
  r = await up(good, { Cookie: '' });
  assert.strictEqual(r.status, 401, 'no session');
  flags.pw = false;
  r = await up(good);
  assert.deepStrictEqual([r.status, r.json.code], [403, 'modules.passwordOff'], 'admin password off');
  flags.pw = true;
  r = await up(good, { 'X-Forwarded-For': '203.0.113.5' });
  assert.strictEqual(r.status, 403, 'proxied request is refused by the admin server');
  flags.lan = false;
  r = await up(good);
  assert.deepStrictEqual([r.status, r.json.code], [403, 'modules.badPeer'], 'non-LAN peer');
  flags.lan = true; flags.self = true;
  r = await up(good);
  assert.deepStrictEqual([r.status, r.json.code], [403, 'modules.badPeer'], 'self peer');
  flags.self = false;
  r = await up(good, { Origin: 'http://evil.example' });
  assert.deepStrictEqual([r.status, r.json.code], [403, 'modules.badOrigin'], 'origin mismatch');
  r = await up(good, { 'Sec-Fetch-Site': 'cross-site' });
  assert.deepStrictEqual([r.status, r.json.code], [403, 'modules.badOrigin'], 'cross-site');
  r = await up(good, { 'Content-Type': 'text/plain' });
  assert.deepStrictEqual([r.status, r.json.code], [415, 'modules.badType'], 'wrong content type');
  r = await up(Buffer.alloc(300 * 1024, 'a'));
  assert.deepStrictEqual([r.status, r.json.code], [413, 'modules.tooLarge'], 'over 256 KB (Content-Length)');
  r = await up(good);
  assert.deepStrictEqual([r.status, r.json.code], [409, 'modules.sandboxUnverified'], 'self-check never ran');
  setSetting(db, 'modules', { ...readState(db), selfcheck: { passed: true, node: 'v1.0.0', checks: {} } });
  r = await up(good);
  assert.deepStrictEqual([r.status, r.json.code], [409, 'modules.sandboxUnverified'], 'self-check passed for another Node version');
  setSetting(db, 'modules', { ...readState(db), selfcheck: { passed: false, node: process.version, checks: {} } });
  assert.strictEqual((await up(good)).status, 409, 'self-check failed');
  nothingStored('refused before the package was read');
  setSetting(db, 'modules', { ...readState(db), selfcheck: { at: 1, passed: true, node: process.version, checks: {} } });
  // a missing Content-Length (chunked) is capped while streaming
  r = await new Promise((resolve) => {
    const q = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/v1/modules/upload', headers: { 'Content-Type': 'application/json', Cookie: cookie, Origin: origin, 'Transfer-Encoding': 'chunked' } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(d) })); });
    q.on('error', () => resolve({ status: 'closed', json: {} }));
    for (let i = 0; i < 40; i++) q.write(Buffer.alloc(8 * 1024, 'a'));
    q.end();
  });
  assert.ok(r.status === 413 || r.status === 'closed', `streamed cap: ${r.status}`);

  const bad = {
    'not JSON': '{', 'array': '[]', 'empty': '', 'extra top-level key': pack(manifest(), demoCode, { bundled: true }), 'wrong format': JSON.stringify({ format: 'x', apiVersion: 1, manifest: manifest(), code: demoCode }),
    'unknown manifest key': pack(manifest({ evil: 1 })), 'bad apiVersion': pack(manifest({ apiVersion: 2 })), 'reserved id': pack(manifest({ id: 'shelly' })), 'reserved id sigenergy': pack(manifest({ id: 'sigenergy' })),
    'x- prefix': pack(manifest({ id: 'x-demo' })), 'bad id': pack(manifest({ id: '../etc' })), 'guard in an uploaded package': pack(manifest({ net: [{ proto: 'tcp', host: 'host', port: 'port', guard: 'modbus-read' }] })),
    'lock in reads': pack(manifest({ reads: ['lock'] })), 'scene in reads': pack(manifest({ reads: ['scene'] })), 'lock in writes': pack(manifest({ writes: ['lock'] })), 'scene in writes': pack(manifest({ writes: ['scene'] })),
    'secret without a secret key': pack(manifest({ settings: { fields: [f('label', 'secret')] } })), 'secret default': pack(manifest({ settings: { fields: [f('apiKey', 'secret', { default: 'x' })] } })),
    'password field as text': pack(manifest({ settings: { fields: [f('password', 'text')] } })), 'host path not a field': pack(manifest({ net: [{ proto: 'tcp', host: 'nope', port: 'port' }] })), 'code too large': pack(manifest(), 'x'.repeat(201 * 1024)),
  };
  for (const [why, body] of Object.entries(bad)) { r = await up(body); assert.deepStrictEqual([r.status, r.json && r.json.code], [400, 'modules.badPackage'], why); }
  nothingStored('every bad package was refused before anything was written');
  assert.ok(evs('module.uploaded').length === 0);

  // ---- happy path: upload (stored, not running) ----
  r = await up(good);
  assert.strictEqual(r.status, 200, r.body);
  assert.deepStrictEqual([r.json.id, r.json.version, r.json.state, r.json.idempotent], ['demo', '1.0.0', 'uploaded', false]);
  assert.strictEqual(r.json.sha256, sha256(Buffer.from(good)), 'sha256 over the received bytes');
  assert.deepStrictEqual([r.json.permissions.reads, r.json.permissions.writes, r.json.permissions.secrets], [['power'], ['switch'], ['apiKey']]);
  assert.strictEqual(r.json.diff, null);
  const sha1 = r.json.sha256;
  const file1 = path.join(modDir, 'demo', '1.0.0.json');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(file1).mode & 0o777, 0o600, 'file 0600');
    assert.strictEqual(fs.statSync(path.join(modDir, 'demo')).mode & 0o777, 0o700, 'dir 0700');
    assert.strictEqual(fs.statSync(modDir).mode & 0o777, 0o700, 'modules dir 0700');
  }
  assert.deepStrictEqual(fs.readdirSync(path.join(modDir, 'demo')), ['1.0.0.json'], 'no tmp file left');
  assert.strictEqual(sha256(fs.readFileSync(file1)), sha1);
  assert.strictEqual(modules.get('demo'), null, 'uploaded is not approved: nothing runs');
  assert.strictEqual(modules.uploadedRunning(), false);
  assert.strictEqual(evs('module.uploaded').length, 1);
  assert.deepStrictEqual(evs('module.uploaded')[0].ev.params, { id: 'demo', version: '1.0.0', sha8: sha1.slice(0, 8) });
  r = await req('GET', '/api/v1/modules');
  const entry = r.json.modules.find((m) => m.id === 'demo');
  assert.deepStrictEqual([entry.bundled, entry.upload.state, entry.upload.pending.version, entry.upload.pending.sha256, entry.upload.active], [false, 'uploaded', '1.0.0', sha1, null]);
  assert.ok(!r.body.includes('module.exports') && !r.body.includes(modDir), 'no code and no path in the list');

  // idempotent re-upload, conflicts, downgrade
  const before = fs.statSync(file1).mtimeMs;
  r = await up(good);
  assert.deepStrictEqual([r.status, r.json.idempotent], [200, true], 'same version, same bytes');
  assert.strictEqual(fs.statSync(file1).mtimeMs, before, 'file untouched');
  assert.strictEqual(evs('module.uploaded').length, 1, 'no second event');
  r = await up(pack(manifest({ description: { de: 'anders', en: 'other' } })));
  assert.deepStrictEqual([r.status, r.json.code], [409, 'modules.versionConflict'], 'same version, different bytes');
  r = await up(pack(manifest({ version: '0.9.0' })));
  assert.deepStrictEqual([r.status, r.json.code], [409, 'modules.versionOld'], 'downgrade');
  assert.deepStrictEqual(stored(), ['1.0.0.json']);

  // approve: wrong sha256, unknown version, gates; the file is hashed again
  const ap = (id, body) => act('POST', `/api/v1/modules/${id}/approve`, body);
  r = await ap('demo', { version: '1.0.0', sha256: 'f'.repeat(64) });
  assert.deepStrictEqual([r.status, r.json.code], [409, 'modules.shaMismatch']);
  assert.strictEqual((await ap('demo', { version: '9.9.9', sha256: sha1 })).status, 404);
  assert.strictEqual((await ap('demo', {})).status, 404);
  assert.strictEqual((await ap('nothere', { version: '1.0.0', sha256: sha1 })).status, 404);
  flags.lan = false;
  assert.strictEqual((await ap('demo', { version: '1.0.0', sha256: sha1 })).status, 403, 'approve needs a LAN peer');
  flags.lan = true;
  r = await req('POST', '/api/v1/modules/demo/approve', { version: '1.0.0', sha256: sha1 }, { Origin: 'http://evil.example' });
  assert.strictEqual(r.status, 403, 'approve needs same-origin');
  r = await req('POST', '/api/v1/modules/demo/approve', { version: '1.0.0', sha256: sha1 }, { Cookie: '' });
  assert.strictEqual(r.status, 401, 'approve needs a session');
  assert.strictEqual(readState(db).installed.demo.active, null, 'nothing approved yet');
  assert.strictEqual(modules.get('demo'), null);
  assert.strictEqual(evs('module.approved').length, 0);

  // settings of a stored module: validation, masked secrets, blank = unchanged, clearX, host change needs the secret again
  const SECRET = 'FAKE-DEMO-SECRET-Mm42';
  const put = (b) => act('PUT', '/api/v1/modules/demo/settings', b);
  for (const [why, b] of Object.entries({ 'unknown key': { evil: 1 }, 'port text': { port: '80' }, 'port range': { port: 70000 }, 'host chars': { host: 'a b' }, 'host long': { host: 'a'.repeat(300) }, 'secret control': { apiKey: 'a\nb' }, array: [] })) assert.strictEqual((await put(b)).status, 400, why);
  assert.strictEqual(getSetting(db, 'module.demo', null), null, 'refused settings stored nothing');
  r = await put({ host: '192.168.0.9', port: 8080, apiKey: SECRET });
  assert.strictEqual(r.status, 200, r.body);
  assert.deepStrictEqual([r.json.settings.values.host, r.json.settings.values.port, r.json.settings.values.hasApiKey], ['192.168.0.9', 8080, true]);
  assert.ok(!r.body.includes(SECRET), 'the secret is never returned');
  assert.strictEqual(getSetting(db, 'module.demo').apiKey, SECRET, 'stored in the module row');
  assert.ok(!JSON.stringify((await req('GET', '/api/v1/modules/demo')).json).includes(SECRET));
  assert.ok(!JSON.stringify((await req('GET', '/api/v1/modules')).json).includes(SECRET));
  r = await put({ port: 8081, apiKey: '' });
  assert.strictEqual(getSetting(db, 'module.demo').apiKey, SECRET, 'blank = unchanged');
  r = await put({ host: '192.168.0.10' });
  assert.deepStrictEqual([r.status, r.json.code], [400, 'modules.secretRehost'], 'a changed host needs the secret again');
  assert.strictEqual((await put({ host: '192.168.0.10', apiKey: `${SECRET}b` })).status, 200);
  r = await put({ clearApiKey: true });
  assert.strictEqual(r.json.settings.values.hasApiKey, false);
  assert.strictEqual(getSetting(db, 'module.demo').apiKey, undefined, 'clearX removes it');
  assert.strictEqual((await put({ apiKey: SECRET })).status, 200);
  assert.ok(!logs.some((l) => l.t.includes(SECRET)), 'no secret in the log');

  // pages: the detail page is static markup (no inline script), its module reads the API with textContent only
  r = await req('GET', '/integrations/demo', undefined, { 'Content-Type': null });
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.includes('/static/module-detail.mjs') && !/<script(?![^>]*\ssrc=)/.test(r.body));
  assert.strictEqual((await req('GET', '/integrations/Bad_Id', undefined, { 'Content-Type': null })).status, 404);
  const detailJs = fs.readFileSync(path.join(root, 'lib/web/admin-static/module-detail.mjs'), 'utf8');
  assert.ok(!detailJs.includes('innerHTML') && !/(src|href)=["']https?:/.test(detailJs) && !/\bhref\b/.test(detailJs), 'module text is data: no HTML, no link');
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  for (const file of ['module-detail.mjs', 'modules.mjs']) {
    const src = fs.readFileSync(path.join(root, 'lib/web/admin-static', file), 'utf8');
    for (const k of new Set([...src.matchAll(/\bt\('([\w.]+)'\)/g)].map((x) => x[1]))) for (const l of ['de', 'en']) assert.ok(cats[l][k], `${file}: ${l} ${k}`);
  }
  for (const code of ['uploadsOff', 'passwordOff', 'badPeer', 'badOrigin', 'badType', 'tooLarge', 'sandboxUnverified', 'badPackage', 'versionOld', 'versionConflict', 'storeFull', 'notFound', 'shaMismatch', 'tampered', 'noPrevious', 'notApproved', 'badSettings', 'secretRehost']) for (const l of ['de', 'en']) for (const k of ['what', 'why', 'next']) assert.ok(cats[l][`err.modules.${code}.${k}`], `${l} err.modules.${code}.${k}`);
  for (const c of ['uploaded', 'approved', 'enabled', 'disabled', 'crashed', 'removed', 'tampered']) for (const l of ['de', 'en']) assert.ok(cats[l][`log.code.module.${c}`], `${l} log.code.module.${c}`);

  // ---- the user port knows none of it (404, with and without a login) ----
  {
    const users = new Users({ db, bus });
    const variables = new Variables({ db, bus });
    const ruleStore = new RuleStore({ db, bus });
    const panels = new Panels({ db, bus, registry, ruleStore, variables });
    const user = createUserServer({ users, panels, registry, variables, ruleStore, arbiter, runtime: {}, bus, log: () => {}, adminPort: 0, version: 'test' });
    await new Promise((res) => user.listen(0, '127.0.0.1', res));
    const uport = user.address().port;
    const ureq = (method, p) => new Promise((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: uport, method, path: p, agent: false, headers: { Cookie: cookie } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      q.on('error', (e) => reject(new Error(`user ${method} ${p}: ${e.message}`)));
      q.end();
    });
    // the user port serves only its own app and /api/v1/app/*: every module route, page and static file is a plain 404 there
    for (const [m, p] of [['POST', '/api/v1/modules/upload'], ['GET', '/api/v1/modules'], ['GET', '/api/v1/modules/demo'], ['POST', '/api/v1/modules/demo/approve'], ['POST', '/api/v1/modules/demo/enable'], ['POST', '/api/v1/modules/demo/disable'], ['POST', '/api/v1/modules/demo/rollback'], ['DELETE', '/api/v1/modules/demo'], ['PUT', '/api/v1/modules/demo/settings'], ['PUT', '/api/v1/modules/uploads'], ['GET', '/integrations'], ['GET', '/integrations/demo'], ['GET', '/static/module-detail.mjs'], ['GET', '/static/modules.mjs']]) {
      assert.strictEqual(await ureq(m, p), 404, `${m} ${p} on the user port`);
    }
    assert.deepStrictEqual(stored(), ['1.0.0.json'], 'nothing arrived through the user port');
    await new Promise((res) => user.close(res));
  }
  for (const f2 of ['lib/web/user.js', 'lib/web/userApi.js', 'lib/web/extLogin.js']) assert.ok(!/modulesRoutes|modules\/uploads/.test(fs.readFileSync(path.join(root, f2), 'utf8')), `${f2} does not know the module routes`);
  const idx = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert.ok(/tunnelActive: \(\) => tunnel\.active\(\) \|\| modules\.uploadedRunning\(\)/.test(idx), 'admin port: self peers refused while an uploaded module runs');
  assert.ok(/tunnelActive: \(\) => Boolean\(tunnel && tunnel\.active\(\)\) \|\| modules\.uploadedRunning\(\)/.test(idx), 'user port: the same');
  assert.ok(/rawRoutes: \[[^\n]*createUploadRoute\(/.test(idx) && /createAdminServer\(\{[^\n]*createModulesRoutes\([^\n]*uploads, auth/.test(idx), 'mounted on the admin server only');
  assert.ok(!idx.includes('allowLoopback'), 'index.js never sets allowLoopback');

  // the production peer rule: a self peer (this test client) is refused by the real checks
  {
    const real = createUploadRoute({ db, auth: authGate, uploads });
    let status = 0;
    const res = { writeHead(s) { status = s; }, end() {} };
    assert.strictEqual(await real({ method: 'POST', url: '/api/v1/modules/upload', headers: { host: `127.0.0.1:${port}`, cookie, 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' }, on() {} }, res, '/api/v1/modules/upload'), true);
    assert.strictEqual(status, 403, 'real peer check: loopback is a self peer');
  }

  // ---- the real runner ----
  if (!PERMISSION) {
    console.log(`modules-upload: SKIP the runner part: Node ${process.version} has no --permission flag (approval is stored, the module stays off)`);
    r = await ap('demo', { version: '1.0.0', sha256: sha1 });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(readState(db).installed.demo.active, '1.0.0');
    assert.strictEqual(modules.uploadedRunning(), false);
  } else {
    r = await ap('demo', { version: '1.0.0', sha256: sha1 });
    assert.strictEqual(r.status, 200, r.body);
    assert.strictEqual(r.json.started, true);
    assert.deepStrictEqual(evs('module.approved').map((l) => l.ev.params), [{ id: 'demo', version: '1.0.0', sha8: sha1.slice(0, 8) }]);
    assert.strictEqual(evs('module.enabled').length, 1);
    const approval = readState(db).installed.demo.versions['1.0.0'].approved;
    assert.deepStrictEqual([approval.sha256, typeof approval.permissionsHash, typeof approval.at], [sha1, 'string', 'number']);
    const inst = () => modules.get('demo');
    await waitFor(() => inst() && inst().state === 'running', 'the module to run');
    assert.strictEqual(inst().connectorId, 'x-demo');
    assert.strictEqual(modules.uploadedRunning(), true);

    // entities through the x-<id> connector, status, command through the Arbiter router
    await waitFor(() => registry.list().some((e) => e.connector === 'x-demo'), 'published entities');
    const ent = (field) => registry.list().find((e) => e.connector === 'x-demo' && e.field === field);
    assert.deepStrictEqual(registry.list().filter((e) => e.connector === 'x-demo').map((e) => e.capability).sort(), ['power', 'switch']);
    assert.strictEqual(registry.getState(ent('level').id).value, 42);
    await waitFor(() => inst().status, 'status');
    r = await req('GET', '/api/v1/modules/demo');
    assert.deepStrictEqual([r.json.health.status, r.json.upload.state, r.json.settings.values.host, r.json.status.message], ['ok', 'enabled', '192.168.0.10', 'demo']);
    assert.ok(r.json.logs.some((l) => l.text.includes('demo started')) && !r.body.includes(SECRET));
    const res1 = await arbiter.command({ entityId: ent('relay').id, value: true, source: 'manual', actor: 'test' });
    assert.ok(res1, 'command accepted');
    assert.ok(JSON.stringify(arbiter.history({ entityId: ent('relay').id })).includes('cmd:switch:true'), 'the module got the command and answered');
    await assert.rejects(() => arbiter.command({ entityId: ent('level').id, value: 1, source: 'manual', actor: 'test' }), /not controllable|accepts no commands/, 'a read-only value is never commanded');
    const router = createRouter([], (id) => uploads.resolve(id));
    assert.throws(() => router({ connector: 'x-demo', capability: 'lock' }, {}), /does not accept lock commands/, 'lock is not in writes');
    assert.throws(() => router({ connector: 'x-shelly', capability: 'switch' }, {}), /no connector/, 'x-shelly is not the bundled shelly');
    assert.throws(() => router({ connector: 'x-nope', capability: 'switch' }, {}), /no connector/);
    assert.throws(() => router({ connector: 'shelly', capability: 'switch' }, {}), /no connector/, 'the bundled ids are never resolved here');

    // a read-only uploaded module: "accepts no commands"
    const roM = manifest({ id: 'rodemo', writes: [], net: [] , settings: { fields: [] } });
    r = await up(pack(roM, roCode));
    assert.strictEqual(r.status, 200, r.body);
    r = await ap('rodemo', { version: '1.0.0', sha256: r.json.sha256 });
    assert.strictEqual(r.status, 200);
    await waitFor(() => modules.get('rodemo') && modules.get('rodemo').state === 'running', 'rodemo');
    assert.throws(() => router({ connector: 'x-rodemo', capability: 'switch' }, {}), /accepts no commands/);
    await act('POST', '/api/v1/modules/rodemo/disable');

    // while an uploaded module runs, 8820/8821 refuse self peers (/health stays)
    flags.hold = true;
    assert.strictEqual((await req('GET', '/health', undefined, { 'Content-Type': null })).status, 200, '/health stays');
    assert.strictEqual((await req('GET', '/api/v1/modules', undefined, { 'Content-Type': null })).status, 403, 'self peer refused while an uploaded module runs');
    flags.hold = false;

    // versions: a new upload waits for approval while the old one keeps running; the permission diff is shown
    const m11 = manifest({ version: '1.1.0', reads: ['power', 'energy'] });
    r = await up(pack(m11));
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual([r.json.diff.changed, r.json.diff.added, r.json.diff.removed], [true, ['reads:energy'], []]);
    const sha11 = r.json.sha256;
    assert.strictEqual(inst().manifest.version, '1.0.0', 'the old version keeps running');
    assert.strictEqual(readState(db).installed.demo.active, '1.0.0');
    r = await ap('demo', { version: '1.1.0', sha256: sha11 });
    assert.strictEqual(r.status, 200);
    await waitFor(() => inst().manifest.version === '1.1.0' && inst().state === 'running', 'the new version');
    assert.deepStrictEqual([readState(db).installed.demo.active, readState(db).installed.demo.previous], ['1.1.0', '1.0.0']);
    r = await up(pack(manifest({ version: '1.2.0' })));
    const sha12 = r.json.sha256;
    assert.deepStrictEqual(r.json.diff.removed, ['reads:energy']);
    assert.strictEqual((await ap('demo', { version: '1.2.0', sha256: sha12 })).status, 200);
    await waitFor(() => inst().manifest.version === '1.2.0' && inst().state === 'running', '1.2.0');
    assert.deepStrictEqual(fs.readdirSync(path.join(modDir, 'demo')).sort(), ['1.1.0.json', '1.2.0.json'], 'active plus one previous; 1.0.0 is deleted');
    r = await act('POST', '/api/v1/modules/demo/rollback');
    assert.strictEqual(r.status, 200, r.body);
    await waitFor(() => inst().manifest.version === '1.1.0' && inst().state === 'running', 'rollback');
    assert.deepStrictEqual([readState(db).installed.demo.active, readState(db).installed.demo.previous], ['1.1.0', '1.2.0']);
    assert.strictEqual(evs('module.rolledback').length, 1);

    // disable and enable
    assert.strictEqual((await act('POST', '/api/v1/modules/demo/disable')).status, 200);
    assert.strictEqual(inst().child, null, 'the child is gone');
    assert.strictEqual(readState(db).installed.demo.enabled, false);
    assert.strictEqual(registry.getState(ent('level').id).available, false, 'entities unavailable, not deleted');
    assert.strictEqual(modules.uploadedRunning(), false);
    assert.strictEqual(evs('module.disabled').length >= 1, true);
    assert.strictEqual((await act('POST', '/api/v1/modules/demo/enable')).status, 200);
    await waitFor(() => inst().state === 'running', 'enable');
    assert.strictEqual(modules.uploadedRunning(), true);

    // the admin password goes off: the child stops at the next ping and stays off
    flags.pw = false;
    await waitFor(() => inst().state === 'disabled' && inst().child === null, 'stop after the password went off');
    assert.strictEqual(readState(db).installed.demo.enabled, false);
    assert.strictEqual(modules.uploadedRunning(), false);
    assert.ok(evs('module.disabled').length >= 2);
    flags.pw = true;
    await sleep(300);
    assert.strictEqual(inst().child, null, 'the password coming back does not restart it');
    assert.strictEqual((await act('POST', '/api/v1/modules/demo/enable')).status, 200);
    await waitFor(() => inst() && inst().state === 'running', 'enable again');
    // uploads switched off: stops too
    r = await act('PUT', '/api/v1/modules/uploads', { enabled: false });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(inst().child, null);
    assert.strictEqual(readState(db).installed.demo.enabled, false);
    assert.strictEqual((await act('POST', '/api/v1/modules/demo/enable')).status, 403, 'enable needs the uploads switch');
    assert.strictEqual((await act('PUT', '/api/v1/modules/uploads', { enabled: true })).status, 200);
    assert.strictEqual((await act('POST', '/api/v1/modules/demo/enable')).status, 200);
    await waitFor(() => inst() && inst().state === 'running', 'enable after the switch');

    // a restore at boot disables every uploaded module, with an event; a normal boot starts the ones that were on
    uploads.boot({ restored: true });
    assert.strictEqual(inst().child, null);
    assert.strictEqual(readState(db).installed.demo.enabled, false);
    assert.ok(evs('module.disabled').some((l) => l.ev.params.id === 'demo'));
    uploads.boot({ restored: false });
    assert.strictEqual(inst().child, null, 'a disabled module is not started by a normal boot');
    assert.strictEqual((await act('POST', '/api/v1/modules/demo/enable')).status, 200);
    await waitFor(() => inst().state === 'running', 'enabled again');
    inst().stop();
    uploads.boot({ restored: false });
    await waitFor(() => inst() && inst().state === 'running', 'a boot starts an enabled module');

    // a changed file refuses to start (hash re-verified on every start)
    assert.strictEqual((await act('POST', '/api/v1/modules/demo/disable')).status, 200);
    const f11 = path.join(modDir, 'demo', '1.1.0.json');
    const tampered = JSON.parse(fs.readFileSync(f11, 'utf8'));
    tampered.code += '\n// changed';
    fs.writeFileSync(f11, JSON.stringify(tampered));
    r = await act('POST', '/api/v1/modules/demo/enable');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.started, false);
    assert.strictEqual(r.json.upload.state, 'tampered');
    assert.strictEqual(modules.get('demo'), null, 'no instance, no child');
    assert.strictEqual(modules.uploadedRunning(), false);
    assert.strictEqual(evs('module.tampered').length >= 1, true);
    assert.deepStrictEqual(evs('module.tampered')[0].ev.params.id, 'demo');
    assert.strictEqual(readState(db).installed.demo.enabled, false);
    // a changed previous file is refused by rollback too
    const f12 = path.join(modDir, 'demo', '1.2.0.json');
    fs.writeFileSync(f12, `${fs.readFileSync(f12, 'utf8')} `);
    r = await act('POST', '/api/v1/modules/demo/rollback');
    assert.deepStrictEqual([r.status, r.json.code], [409, 'modules.tampered']);
    assert.strictEqual(readState(db).installed.demo.active, '1.1.0', 'nothing switched');
  }

  // ---- remove (UI confirm): files, settings row and the connector's entities ----
  r = await act('DELETE', '/api/v1/modules/demo');
  assert.strictEqual(r.status, 200, r.body);
  assert.strictEqual(fs.existsSync(path.join(modDir, 'demo')), false, 'package files deleted');
  assert.strictEqual(getSetting(db, 'module.demo', null), null, 'settings row (with its secrets) deleted');
  assert.strictEqual(readState(db).installed.demo, undefined);
  assert.strictEqual(modules.get('demo'), null);
  assert.strictEqual(evs('module.removed').length, 1);
  for (const e of registry.list().filter((x) => x.connector === 'x-demo')) assert.strictEqual(e.present, false, 'entities are missing, not deleted');
  assert.strictEqual((await act('DELETE', '/api/v1/modules/demo')).status, 404);
  if (PERMISSION) { await act('DELETE', '/api/v1/modules/rodemo'); }
  assert.deepStrictEqual(stored(), []);
  for (const l of logs) assert.ok(!l.t.includes(SECRET), 'no secret in any log line');

  modules.stopAll();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('modules-upload: ok');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 100));
