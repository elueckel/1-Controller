'use strict';
// /integrations page and /api/v1/modules on the admin server: login required, the built-in switch (default in-process), the self-check
// (booleans only), de/en page, no module code or path in any response. The routes are admin only: the user port never serves them.
// Spawns a runner child when the switch goes to "module": after an interrupted run, check `pgrep -fl modules/runner.js`.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createCorePages } = require('../lib/web/corePages');
const { createModulesRoutes } = require('../lib/web/modulesRoutes');
const { createModuleHost } = require('../lib/modules/host');
const { SigenergyConnector } = require('../lib/connectors/sigenergy/SigenergyConnector');
const { NAV } = require('../lib/web/adminShell');
const i18n = require('../lib/core/i18n');

const PERMISSION = process.allowedNodeEnvironmentFlags.has('--permission');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-modroutes-'));
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const sigenergy = new SigenergyConnector({ db, publish: (i, o) => registry.sync('sigenergy', i, o) });
  const logs = [];
  const modules = createModuleHost({ registry, log: (t, l, ev) => logs.push({ t, l, ev }), timings: { pingMs: 200, pongTimeoutMs: 5000 } });
  const delegate = modules.remote('sigenergy', { settings: () => sigenergy.settings(), publish: (i, o) => registry.sync('sigenergy', i, o) });
  const applied = [];
  const apply = (id, mode) => { applied.push([id, mode]); sigenergy.stop(); sigenergy.remote = mode === 'module' ? delegate : null; sigenergy.start(); };
  const routes = [createModulesRoutes({ db, modules, apply, selfcheckPaths: () => ['/TOKEN', dir], log: (t, l, ev) => logs.push({ t, l, ev }) }), createCorePages({})];
  const server = createAdminServer({ db, registry, bus, getStatus: () => ({ version: '9.9.9', hm: { connected: false }, entities: 0 }), arbiter, auth, captureFile: null, userPort: 8821, routes });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  let cookie = '';
  const req = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const hs = { ...(body !== undefined && typeof body !== 'string' ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers };
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: hs }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body: d, json: j, headers: res.headers }); });
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
  });

  // ---- deny first: with the admin password on, nothing here answers without a session ----
  await req('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  assert.strictEqual((await req('POST', '/api/v1/auth/confirm', {})).status, 200);
  for (const [m, p, b] of [['GET', '/api/v1/modules'], ['GET', '/api/v1/modules/sigenergy'], ['PUT', '/api/v1/modules/builtin', { id: 'sigenergy', mode: 'module' }], ['POST', '/api/v1/modules/selfcheck', {}]]) {
    assert.strictEqual((await req(m, p, b)).status, 401, `${m} ${p} without a session`);
  }
  assert.deepStrictEqual(applied, [], 'nothing was switched');
  assert.strictEqual(getSetting(db, 'modules', null), null, 'nothing was written');
  const lr = await req('POST', '/login', 'password=longenough', { 'Content-Type': 'application/x-www-form-urlencoded' });
  cookie = String(lr.headers['set-cookie'] || '').split(';')[0];
  assert.ok(cookie, 'logged in');
  // admin port only: the user app has no such route (static scan, and the router of the user port never saw the module routes)
  const root = path.join(__dirname, '..');
  const idx = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert.ok(/createAdminServer\(\{[^\n]*createModulesRoutes\(/.test(idx), 'mounted on the admin server');
  for (const f of ['lib/web/user.js', 'lib/web/userApi.js', 'lib/web/extLogin.js']) assert.ok(!/modules/i.test(fs.readFileSync(path.join(root, f), 'utf8').replace(/\bmodule\.exports\b|\bES modules?\b|\/\/.*$/gm, '')), `${f} does not know the module routes`);

  // ---- API: defaults, deny cases, no secrets or code ----
  let r = await req('GET', '/api/v1/modules');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.json.builtin, { sigenergy: 'inproc' }, 'default: in-process');
  assert.strictEqual(r.json.uploads, false);
  assert.strictEqual(r.json.selfcheck, null);
  assert.strictEqual(r.json.permissionFlag, PERMISSION);
  assert.strictEqual(r.json.modules.length, 1);
  const m = r.json.modules[0];
  assert.deepStrictEqual([m.id, m.bundled, m.mode, m.state, m.version], ['sigenergy', true, 'inproc', 'stopped', '1.0.0']);
  assert.deepStrictEqual(m.permissions.writes, ['switch']);
  assert.deepStrictEqual(m.permissions.secrets, []);
  assert.match(m.sha256, /^[0-9a-f]{64}$/);
  assert.ok(!r.body.includes('module.exports') && !/"code"/.test(r.body), 'no module code in the response');

  for (const [why, body, status, code] of [
    ['unknown id', { id: 'nope', mode: 'module' }, 400, 'modules.badId'], ['shelly is not a module yet', { id: 'shelly', mode: 'module' }, 400, 'modules.badId'],
    ['path id', { id: '../x', mode: 'module' }, 400, 'modules.badId'], ['id number', { id: 5, mode: 'module' }, 400, 'modules.badId'],
    ['bad mode', { id: 'sigenergy', mode: 'sandbox' }, 400, 'modules.badMode'], ['no mode', { id: 'sigenergy' }, 400, 'modules.badMode'],
  ]) {
    r = await req('PUT', '/api/v1/modules/builtin', body);
    assert.deepStrictEqual([r.status, r.json.code], [status, code], why);
  }
  r = await req('PUT', '/api/v1/modules/builtin', '[1]', { 'Content-Type': 'application/json' });
  assert.strictEqual(r.status, 400);
  r = await req('PUT', '/api/v1/modules/builtin', '{', { 'Content-Type': 'application/json' });
  assert.strictEqual(r.status, 400);
  r = await req('PUT', '/api/v1/modules/builtin', 'id=sigenergy', { 'Content-Type': 'text/plain' });
  assert.strictEqual(r.status, 415, 'JSON only');
  assert.strictEqual((await req('GET', '/api/v1/modules/nothere')).status, 404);
  assert.strictEqual((await req('DELETE', '/api/v1/modules/sigenergy', undefined, { 'Content-Type': 'application/json' })).status, 404, 'no delete in this version');
  assert.strictEqual((await req('POST', '/api/v1/modules/upload', {})).status, 404, 'no upload route in this version');
  assert.deepStrictEqual(applied, [], 'every refused request left the switch alone');
  assert.strictEqual(getSetting(db, 'modules', null), null);

  // no --permission: module mode is refused, nothing changes
  {
    const real = modules.host.permissionSupported;
    modules.host.permissionSupported = () => false;
    r = await req('PUT', '/api/v1/modules/builtin', { id: 'sigenergy', mode: 'module' });
    assert.deepStrictEqual([r.status, r.json.code], [409, 'modules.unsupported']);
    assert.deepStrictEqual(applied, []);
    assert.strictEqual(getSetting(db, 'modules', null), null);
    r = await req('PUT', '/api/v1/modules/builtin', { id: 'sigenergy', mode: 'inproc' });
    assert.strictEqual(r.status, 200, 'going back to in-process is always allowed');
    modules.host.permissionSupported = real;
    applied.length = 0;
  }

  // ---- the switch ----
  if (PERMISSION) {
    r = await req('PUT', '/api/v1/modules/builtin', { id: 'sigenergy', mode: 'module' });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(applied.at(-1), ['sigenergy', 'module']);
    assert.strictEqual(getSetting(db, 'modules', {}).builtin.sigenergy, 'module');
    assert.strictEqual(r.json.builtin.sigenergy, 'module');
    assert.ok(sigenergy.remote, 'delegate set');
    for (let i = 0; i < 100 && delegate.instance.state !== 'running'; i++) await sleep(50);
    assert.strictEqual(delegate.instance.state, 'running');
    r = await req('GET', '/api/v1/modules/sigenergy');
    assert.strictEqual(r.json.state, 'running');
    assert.ok(Array.isArray(r.json.logs));
    r = await req('PUT', '/api/v1/modules/builtin', { id: 'sigenergy', mode: 'inproc' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(sigenergy.remote, null);
    assert.strictEqual(delegate.instance.child, null, 'the child is gone');
    assert.strictEqual(getSetting(db, 'modules', {}).builtin.sigenergy, 'inproc');
    assert.ok(logs.some((l) => l.ev && l.ev.code === 'module.switched'));

    // ---- self-check: booleans only ----
    r = await req('POST', '/api/v1/modules/selfcheck', {});
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.passed, true, r.body);
    for (const v of Object.values(r.json.checks)) assert.ok(typeof v === 'boolean' || v === null);
    assert.ok(!r.body.includes('/TOKEN') && !r.body.includes(dir), 'no path in the result');
    assert.strictEqual(getSetting(db, 'modules', {}).selfcheck.passed, true, 'stored');
    assert.strictEqual((await req('GET', '/api/v1/modules')).json.selfcheck.passed, true);
  } else console.log(`modules-routes: SKIP the switch and self-check runs: Node ${process.version} has no --permission flag`);
  sigenergy.stop();

  // ---- the page, German and English ----
  const nav = NAV.find((g) => g.group === 'devices').items.find((i) => i[0] === '/integrations');
  assert.deepStrictEqual(nav, ['/integrations', 'nav.devices.modules', { advanced: true }]);
  const html = {};
  for (const l of ['de', 'en']) {
    i18n.setHousehold(l);
    r = await req('GET', '/integrations');
    assert.strictEqual(r.status, 200);
    html[l] = r.body;
    assert.ok(r.body.includes(`lang="${l}"`) && r.body.includes(i18n.t(l, 'modules.title')) && r.body.includes(i18n.t(l, 'modules.selfcheck.run')) && r.body.includes(i18n.t(l, 'modules.switch.heading')));
    assert.ok(r.body.includes('href="/integrations" aria-current="page"'), 'nav entry is active');
    assert.ok(r.body.includes('src="/static/modules.mjs"') && !/<script(?![^>]*\ssrc=)/.test(r.body), 'no inline script');
    for (const c of r.body.split('<section class="card"').slice(1)) assert.ok(/data-help="/.test(c.split('</section>')[0]), 'every card has a help id');
  }
  i18n.setHousehold('de');
  assert.notStrictEqual(html.de, html.en);
  assert.ok(html.de.includes('Sicherheitsprüfung') && html.en.includes('Sandbox check'));
  r = await req('GET', '/static/modules.mjs');
  assert.strictEqual(r.status, 200);
  assert.ok(!r.body.includes('innerHTML'), 'textContent only');
  assert.ok(!/(src|href)=["']https?:/.test(r.body));
  // every catalogue key the browser module uses exists in both languages
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  const used = new Set([...r.body.matchAll(/\bt\('([\w.]+)'\)/g)].map((x) => x[1]));
  for (const k of used) for (const l of ['de', 'en']) assert.ok(cats[l][k], `${l} ${k}`);
  for (const k of ['permissionActive', 'tokenAndDataReadDenied', 'runnerReadAllowed', 'childProcessDenied', 'workerDenied', 'fsWriteDenied', 'builtinModuleAbsent', 'heapLimited', 'childUnprivileged', 'killObserved', 'priorityLowered', 'probeRan']) for (const l of ['de', 'en']) assert.ok(cats[l][`modules.check.${k}`], `check ${k} ${l}`);
  for (const k of ['ok', 'unconfigured', 'unreachable', 'auth', 'error', 'unknown']) assert.ok(cats.de[`modules.health.${k}`] && cats.en[`modules.health.${k}`]);
  for (const k of ['inproc', 'stopped', 'starting', 'running', 'backoff', 'disabled']) assert.ok(cats.de[`modules.state.${k}`] && cats.en[`modules.state.${k}`]);

  modules.stopAll();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('modules-routes: ok');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => setTimeout(() => process.exit(process.exitCode || 0), 100));
