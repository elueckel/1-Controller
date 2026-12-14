'use strict';
// Dashboard on the user port: signed-in members of the home network only, read only, no entity ids, euro never for guests,
// refused on the external port, on the tunnel origin and through any proxy.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { Arbiter } = require('../lib/core/arbiter');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { ExtGuard, load: loadExternal } = require('../lib/core/extGuard');
const { createUserServer } = require('../lib/web/user');
const { createEnergyView } = require('../lib/dashboards/energy');
const i18n = require('../lib/core/i18n');
const vm = require('node:vm');
const { designSystem } = require('homematic-tools');
const chart = require('../lib/history/chart');
const { dashboardPage } = require('../lib/dashboards/routes');
const { NOW, fixture, filled } = require('./fixtures/dashboards');

(async () => {
  const f = await filled(fixture());
  i18n.init(f.db);
  const { db, bus, registry, energy, costs, recorder } = f;
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => { throw new Error('dashboards never command'); } });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const dashboards = createEnergyView({ energy, costs, registry, recorder, now: () => NOW });
  const deps = { dashboards, users, panels, registry, variables, ruleStore, arbiter, runtime: {}, bus, energy, costs, log: () => {} };
  const token = (u, o = {}) => users.createToken(u.id, { kind: 'session', scopes: ['read', 'control', 'view', 'account'], ...o }).token;
  const annaCookie = { Cookie: `ac_user=${token(anna)}` };
  const gastCookie = { Cookie: `ac_user=${token(gast, { scopes: ['read', 'control'] })}` };

  const servers = [];
  const listen = async (s) => { await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); servers.push(s); return s.address().port; };
  const request = (port, method, p, { headers = {}, body, lib = http } = {}) => new Promise((resolve, reject) => {
    const q = lib.request({ host: '127.0.0.1', port, method, path: p, rejectUnauthorized: false, servername: lib === https ? 'home.example.org' : undefined, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body || '') }), ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = null; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, body: b, text: d, headers: res.headers }); });
    });
    q.on('error', reject); q.end(body);
  });
  const lan = await listen(createUserServer(deps));
  const get = (p, headers) => request(lan, 'GET', p, { headers });
  const ASSETS = ['/dashboard/dashboards.mjs', '/dashboard/dashboards-model.mjs', '/dashboard/ui.mjs', '/dashboard/compass.mjs', '/dashboard/style.css', '/app/icons.mjs', '/app/i18n.mjs', '/app/i18n-de.mjs', '/dashboard/theme.js'];
  const noIds = (text, what) => { for (const id of Object.values(f.ids)) assert.ok(!text.includes(id) && !text.includes(JSON.stringify(id).slice(1, -1)), `${what}: entity id ${id}`); };

  // without a session
  assert.strictEqual((await get('/api/v1/app/dash/energy')).status, 401);
  let r = await get('/dashboard');
  assert.strictEqual(r.status, 401);
  assert.ok(r.text.includes('href="/"') && !r.text.includes('kWh'));
  assert.ok(r.text.includes('class="login"') && r.text.includes('href="/dashboard/style.css"'));

  // a household member: page, chart, data with euro, no ids, no admin controls
  r = await get('/dashboard?range=month', annaCookie);
  assert.strictEqual(r.status, 200);
  assert.ok(r.text.includes('data-readonly="1"') && r.text.includes('id="d-kpis"') && r.text.includes('id="d-costs"') && r.text.includes('<svg class="chart"'));
  assert.ok(!/ style="|<style|<script(?![^>]*\bsrc=)/.test(r.text), 'nothing the CSP of the user port would block');
  assert.ok(!/d-recopen|d-dlg|href="\/(recording|energy-costs|tariffs|climate|dashboards)/.test(r.text), 'no write control, no admin link');
  noIds(r.text, 'page');
  assert.ok(r.text.includes('id="d-money"') && r.text.includes('ct/kWh'), 'a member with money gets the price card');
  // the app's look: defaults, theme script, back link per tab
  assert.ok(['data-theme="dark"', 'data-glass="on"', 'viewport-fit=cover', '<script src="/dashboard/theme.js"></script>', 'class="dash"', 'id="d-back" href="/#/energy"'].every((s) => r.text.includes(s)));
  const css = (await get('/dashboard/style.css')).text;
  for (const s of ['--fill', '.dash::before', '[data-glass=off]', 'prefers-reduced-transparency', '.ac-main .dgrid']) assert.ok(css.includes(s), s);
  for (const n of ['s1', 's2', 's3', 's4', 's5', 's6']) assert.ok(css.includes(`[stroke="${chart.colorVar(n)}"]`) && css.includes(`[fill="${chart.colorVar(n)}"]`), n);
  assert.ok(!css.includes(designSystem.DESIGN_SYSTEM_CSS.slice(0, 80)), 'no admin design system');
  const themeJs = (await get('/dashboard/theme.js')).text;
  const runTheme = (localStorage) => {
    const root = { dataset: {} }; const meta = {};
    vm.runInNewContext(themeJs, { localStorage, document: { documentElement: root, querySelector: () => ({ setAttribute: (k, v) => { meta[k] = v; } }) } });
    return [root.dataset.theme, root.dataset.glass, meta.content];
  };
  assert.deepStrictEqual(runTheme({ getItem: (k) => ({ 'ac-theme': 'light', 'ac-glass': 'off' })[k] }), ['light', 'off', '#E8F2F1']);
  assert.deepStrictEqual(runTheme({ getItem: () => null }), ['dark', 'on', '#0A121A']);
  assert.deepStrictEqual(runTheme({ getItem: () => { throw new Error('blocked'); } }), [undefined, undefined, undefined]);
  const adminHtml = dashboardPage({ view: dashboards, climateView: { energyOutlook: () => null } }, 'energy', 'today', 'de');
  assert.ok(!adminHtml.includes('class="dash"') && !adminHtml.includes('/dashboard/style.css'), 'admin page unchanged');
  r = await get('/api/v1/app/dash/energy?range=month', annaCookie);
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.money && r.body.saved > 0 && r.body.cost.base > 0 && r.body.sankey.eur && r.body.consumers.length === 1);
  noIds(r.text, 'data');
  assert.ok(!/"(id|entityId|ruleId)":/.test(r.text));
  for (const a of ASSETS) assert.strictEqual((await get(a)).status, 200, a);
  assert.strictEqual((await get('/dashboard/costs.mjs')).status, 404, 'only the named modules');
  assert.strictEqual((await get('/dashboard/..%2fadmin.css')).status, 404);

  // guests: refused while the energy screen is household only; with "everyone": live and today, no euro, no consumers, no history
  assert.strictEqual((await get('/api/v1/app/dash/energy', gastCookie)).status, 403);
  assert.strictEqual((await get('/dashboard', gastCookie)).status, 403);
  energy.save({ ...energy.settings(), visibleTo: 'everyone' });
  r = await get('/api/v1/app/dash/energy?range=year', gastCookie);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.body.range, r.body.money, r.body.saved, r.body.without, r.body.paid, r.body.cost, r.body.compare, r.body.potCt, r.body.sankey.eur, r.body.rest], ['today', false, null, null, null, null, null, null, null, null]);
  assert.deepStrictEqual(r.body.consumers, []);
  assert.deepStrictEqual(r.body.live.loads, []);
  assert.deepStrictEqual([r.body.sun, r.body.smart], [null, null], 'a guest gets no saving');
  assert.ok(!/"(eur|solarValue)":\s*[^n]/.test(r.text) && !r.text.includes('Dryer'), 'no euro and no consumer in the payload of a guest');
  noIds(r.text, 'guest data');
  r = await get('/dashboard?range=month', gastCookie);
  assert.ok(r.status === 200 && !r.text.includes('id="d-costs"') && !r.text.includes('id="d-chart"') && !r.text.includes('id="d-rank"') && !r.text.includes('range=month'));
  assert.ok(!r.text.includes('d-money') && !r.text.includes('ct/kWh'), 'no price card and no price for a guest');
  r = await get('/dashboard?range=today&day=2026-12-02', gastCookie);
  assert.ok(r.status === 200 && !r.text.includes('d-money') && !r.text.includes('ct/kWh') && !r.text.includes('02.12.2026'), 'DENY: a guest gets no day');
  r = await get('/dashboard?range=today&day=2026-12-02', annaCookie);
  assert.ok(r.status === 200 && r.text.includes('02.12.2026') && r.text.includes('day=2026-12-01#d-money'), 'a member with money gets the day');

  // a member who may not see costs gets none
  costs.saveSettings({ visibleTo: 'admins' });
  r = await get('/api/v1/app/dash/energy', annaCookie);
  assert.deepStrictEqual([r.body.money, r.body.cost, r.body.saved, r.body.sankey.eur, r.body.consumers[0].eur], [false, null, null, null, null]);
  assert.ok(!(await get('/dashboard', annaCookie)).text.includes('id="d-costs"'));
  for (const range of ['today', 'month']) {
    const page = (await get(`/dashboard?range=${range}`, annaCookie)).text;
    assert.ok(!page.includes('d-money') && !page.includes('ct/kWh'), `${range}: no price card and no price without money`);
  }
  r = await get('/dashboard?range=today&day=2026-12-02', annaCookie);
  assert.ok(!r.text.includes('d-money') && !r.text.includes('02.12.2026'), 'DENY: no day without money');
  costs.saveSettings({ visibleTo: 'household' });

  // no write route exists on this port
  const before = f.saves.length;
  for (const [m, p] of [['POST', '/api/v1/app/dash/energy'], ['PUT', '/api/v1/app/dash/energy'], ['DELETE', '/api/v1/app/dash/energy'], ['POST', '/api/v1/app/dash/energy/recording'], ['POST', '/api/v1/dashboards/energy/recording'], ['POST', '/dashboard']]) {
    r = await request(lan, m, p, { headers: annaCookie, body: '{"confirm":true,"items":[]}' });
    assert.strictEqual(r.status, 404, `${m} ${p}`);
  }
  assert.strictEqual((await get('/dashboards', annaCookie)).status, 404);
  assert.strictEqual((await get('/api/v1/dashboards/energy/live', annaCookie)).status, 404);
  assert.strictEqual(f.saves.length, before);

  // through a proxy or the tunnel edge: refused although the peer is on the LAN
  for (const h of [{ 'x-forwarded-for': '203.0.113.7' }, { 'cf-connecting-ip': '203.0.113.7' }]) {
    for (const p of ['/dashboard', '/api/v1/app/dash/energy', ...ASSETS]) assert.ok([403, 404].includes((await get(p, { ...annaCookie, ...h })).status), `${Object.keys(h)[0]} ${p}`);
  }

  // the tunnel origin and the direct external port: refused with and without a session, even if the view were handed to them
  const external = { settings: () => loadExternal(db), guard: new ExtGuard({ db }), adminOn: () => true, names: () => ['home.example.org'] };
  const extCookie = { Cookie: `__Host-ac_ext=${token(anna, { realm: 'ext' })}` };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-dashext-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '2', '-subj', '/CN=home.example.org', '-addext', 'subjectAltName=DNS:home.example.org'], { stdio: 'ignore' });
    const tunnel = await listen(createUserServer({ ...deps, external: { ...external, tunnel: true, port: 443, clientIp: () => '203.0.113.7' } }));
    const direct = await listen(createUserServer({ ...deps, external, tls: { cert: fs.readFileSync(path.join(dir, 'c.pem')), key: fs.readFileSync(path.join(dir, 'k.pem')) } }));
    for (const [name, port, lib] of [['tunnel', tunnel, http], ['external', direct, https]]) {
      const Host = { Host: 'home.example.org' };
      assert.strictEqual((await request(port, 'GET', '/api/v1/app/me', { lib, headers: { ...Host, ...extCookie } })).status, 200, `${name}: the session itself is valid`);
      for (const p of ['/dashboard', '/api/v1/app/dash/energy', '/api/v1/app/dash/page', '/dashboard/dashboards.mjs', '/dashboard/dashboards-model.mjs', '/dashboard/style.css', '/app/icons.mjs', '/dashboard/theme.js']) {
        for (const headers of [Host, { ...Host, ...extCookie }]) assert.strictEqual((await request(port, 'GET', p, { lib, headers })).status, 404, `${name} ${p}`);
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  // index.js hands the view to the LAN instance only
  const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  assert.strictEqual((idx.match(/dashboards: createEnergyView/g) || []).length, 1);
  assert.ok(!/createUserServer\(\{ external[^}]*dashboards/.test(idx));
  // the service worker never stores the dashboard as the app shell
  assert.ok(fs.readFileSync(path.join(__dirname, '../lib/web/app/sw.js'), 'utf8').includes("url.pathname.startsWith('/dashboard')"));

  for (const s of servers) { s.closeAllConnections(); s.close(); }
  console.log('dashboards-user-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
