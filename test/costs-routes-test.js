'use strict';
// Costs routes: admin API (validation, candidates, 401 with the password on) and the user-port routes (guests 403, role gate, no entity ids, model flag).
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer } = require('../lib/web/user');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createEnergy } = require('../lib/history/energy');
const { createCosts } = require('../lib/history/costs');
const { createCostsRoutes } = require('../lib/history/costsRoutes');
const { AiDrafts } = require('../lib/ai/drafts');
const i18n = require('../lib/core/i18n');
const { fixture, filled } = require('./fixtures/dashboards');

const NOW = Date.UTC(2026, 11, 4, 11, 0);
const FROM = NOW / 1000 - 2 * 86400;

(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('shelly', [
    { deviceId: 'plug', channelIndex: 0, field: 'power', capability: 'power', name: 'Plug power', room: 'Keller', unit: 'W', value: 0 },
    { deviceId: 'plug', channelIndex: 0, field: 'energy', capability: 'energy', name: 'Plug energy', room: 'Keller', unit: 'kWh', value: 0 },
  ]);
  registry.sync('sigenergy', [{ deviceId: 'plant', channelIndex: 0, field: 'pvPower', capability: 'power', name: 'PV', room: '', unit: 'W', value: 0 }]);
  const plugP = registry.idFor('shelly', 'plug', 0, 'power');
  const plugE = registry.idFor('shelly', 'plug', 0, 'energy');
  const pv = registry.idFor('sigenergy', 'plant', 0, 'pvPower');
  const rec = new Map();
  const saved = [];
  const recorder = {
    state: 'ok',
    get: (e) => rec.get(e) || null,
    save: (o) => { saved.push(o.entityId); rec.set(o.entityId, { mode: o.mode, intervalS: o.intervalS || 60 }); },
    series: () => [],
    range: (e, from, to, res) => {
      const out = [];
      if (e !== plugP || res !== 'raw') return out;
      for (let t = Math.max(from, FROM); t <= Math.min(to, NOW / 1000); t += 60) out.push({ t, av: 500, mn: 500, mx: 500, n: 1, fv: 500, lv: 500 });
      return out;
    },
  };
  const energy = createEnergy({ db, registry, recorder });
  const costs = createCosts({ db, recorder, registry, energy, getTimeZone: () => 'Europe/Berlin', now: () => NOW });
  const routes = createCostsRoutes({ costs });

  // ---- admin routes called directly
  const call = async (method, url, body) => {
    let out; let html;
    const res = { writeHead() {}, end(t) { html = t; } };
    const json = (o, status = 200) => { out = { status, o }; };
    const handled = await routes({ method }, res, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: body === undefined ? '' : JSON.stringify(body), json });
    return { handled, out, html };
  };
  assert.strictEqual((await call('GET', '/other')).handled, false);
  let r = await call('GET', '/api/v1/costs/settings');
  assert.strictEqual(r.out.status, 200);
  assert.deepStrictEqual(r.out.o.candidates.consumers.map((c) => c.id), [plugP]);
  assert.deepStrictEqual(r.out.o.candidates.plant.map((p) => p.id), [pv], 'the plant is information, not selectable');
  assert.strictEqual(r.out.o.settings.visibleTo, 'household');
  assert.strictEqual((await call('PUT', '/api/v1/costs/settings', { consumers: [{ id: pv }] })).out.status, 400, 'plant is no consumer');
  assert.strictEqual((await call('PUT', '/api/v1/costs/settings', { consumers: [{ id: 'nope' }] })).out.status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/costs/settings', { visibleTo: 'everyone' })).out.status, 400, 'everyone is refused');
  assert.strictEqual((await call('PUT', '/api/v1/costs/settings', { surprise: 1 })).out.status, 400);
  assert.deepStrictEqual(saved, [], 'rejected input starts nothing');
  assert.strictEqual((await call('PUT', '/api/v1/costs/settings', { consumers: [{ id: plugP }] })).out.status, 200);
  assert.deepStrictEqual(saved, [plugE], 'the counter is recorded on save');
  rec.set(plugP, { mode: 'interval', intervalS: 60 });
  // tariffs: errors name the path; nothing is stored on error
  r = await call('PUT', '/api/v1/costs/tariffs', { buy: [{ id: 'a', name: 'A', from: '2026-01-01', to: null, kind: 'fixed', ct: 30 }, { id: 'b', name: 'B', from: '2026-06-01', to: null, kind: 'fixed', ct: 31 }] });
  assert.strictEqual(r.out.status, 400);
  assert.match(r.out.o.error, /buy\[1\]\.from: overlaps buy\[0\]/);
  assert.deepStrictEqual(costs.tariffs(), { buy: [], feed: [] });
  assert.strictEqual((await call('PUT', '/api/v1/costs/tariffs', 'x')).out.status, 400);
  // back-dated period given in reverse order incl. a past one: stored sorted; to === from and an open period followed by a later one are refused
  r = await call('PUT', '/api/v1/costs/tariffs', { buy: [{ id: 'n', name: 'New', from: '2026-12-01', to: null, kind: 'fixed', ct: 31 }, { id: 'o', name: 'Old', from: '2026-04-27', to: '2026-12-01', kind: 'fixed', ct: 30 }, { id: 'p', name: 'Past', from: '2025-01-01', to: '2026-04-27', kind: 'fixed', ct: 28 }] });
  assert.strictEqual(r.out.status, 200);
  assert.deepStrictEqual((await call('GET', '/api/v1/costs/tariffs')).out.o.tariffs.buy.map((x) => x.id), ['p', 'o', 'n']);
  const kept = JSON.stringify(costs.tariffs());
  assert.strictEqual((await call('PUT', '/api/v1/costs/tariffs', { buy: [{ id: 'z', name: 'Z', from: '2026-05-01', to: '2026-05-01', kind: 'fixed', ct: 30 }] })).out.status, 400, 'DENY: to === from');
  assert.strictEqual((await call('PUT', '/api/v1/costs/tariffs', { buy: [{ id: 'a', name: 'A', from: '2026-01-01', to: null, kind: 'fixed', ct: 30 }, { id: 'b', name: 'B', from: '2026-06-01', to: null, kind: 'fixed', ct: 31 }] })).out.status, 400, 'DENY: open period followed by a later one');
  assert.strictEqual(JSON.stringify(costs.tariffs()), kept, 'nothing stored on error');
  await call('PUT', '/api/v1/costs/tariffs', { buy: [], feed: [] });
  assert.strictEqual((await call('GET', '/api/v1/costs/report?from=2026-12-04')).out.status, 400);
  assert.strictEqual((await call('GET', '/api/v1/costs/report?from=2026-12-05&to=2026-12-04')).out.status, 400);
  assert.strictEqual((await call('GET', '/api/v1/costs/report?from=2000-01-01&to=2026-12-04')).out.status, 400, 'at most ten years');
  assert.strictEqual((await call('POST', '/api/v1/costs/rebuild', { from: 'x' })).out.status, 400);
  assert.strictEqual((await call('POST', '/api/v1/costs/rebuild', { from: '2026-12-01', extra: 1 })).out.status, 400);
  assert.strictEqual((await call('POST', '/api/v1/costs/rebuild', { from: '2026-12-01' })).out.status, 200);
  assert.strictEqual((await call('POST', '/api/v1/costs/rebuild', { from: '2026-12-01' })).out.status, 429);
  await costs.run();
  r = await call('GET', '/api/v1/costs/report?from=2026-12-03&to=2026-12-04');
  assert.strictEqual(r.out.status, 200);
  assert.strictEqual(r.out.o.hasTariff, false);
  assert.ok(r.out.o.consumers[0].kWh > 10, 'kWh without a tariff');
  assert.strictEqual(r.out.o.consumers[0].eur, null);
  assert.ok(Array.isArray(r.out.o.unpriced.import.runs) && Array.isArray(r.out.o.unpriced.export.runs), 'report names the days without a tariff');
  // the page: in both languages, no inline script, fold-free structure from the shell
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const p = await call('GET', '/energy-costs');
    assert.ok(p.html.includes(`lang="${lang}"`) && p.html.includes('src="/static/costs.mjs"') && !/<script(?![^>]*\bsrc=)/.test(p.html));
    assert.ok(p.html.includes(i18n.t(lang, 'costs.status.noTariff')), `${lang}: empty state names the missing tariff`);
    assert.ok(!p.html.includes(plugP), 'no entity id in the page');
  }
  // /tariffs: eight folding cards, help button in each, save bar outside, pinned ids kept
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const p = (await call('GET', '/tariffs')).html;
    assert.strictEqual(p.split('<details class="c-fold" data-fold').length - 1, 8, `${lang}: 8 cards`);
    assert.strictEqual(p.split('<summary><h2>').length - 1, 8);
    assert.strictEqual(p.split('data-dirty hidden').length - 1, 8);
    for (const h of ['costs.consumers', 'costs.pool', 'costs.tariffs', 'costs.billing', 'costs.car', 'costs.compare', 'costs.import', 'costs.spot']) assert.ok(p.includes(`data-help="${h}"`), `${lang}: help ${h}`);
    assert.ok(/id="c-tariffs"><details class="c-fold" data-fold open data-attn>/.test(p), 'no tariff: open and attention');
    assert.ok(/id="c-consumers"><details class="c-fold" data-fold>/.test(p), 'consumers chosen: closed, no attention');
    assert.ok(/id="c-pool"><details class="c-fold" data-fold>/.test(p) && /id="c-car"><details class="c-fold" data-fold>/.test(p), 'others closed');
    assert.ok(p.lastIndexOf('</details>') < p.indexOf('id="c-savebar"'), 'save bar after the last card');
    for (const k of ['id="car-price"', 'id="s-enabled"', 'data-act="spot-fetch"']) assert.ok(p.includes(k), `${lang}: ${k}`);
  }
  i18n.setHousehold('de');
  await call('PUT', '/api/v1/costs/tariffs', { buy: [{ id: 'a', name: 'A', from: '2026-12-01', to: null, kind: 'fixed', ct: 30 }], feed: [] });
  await costs.run();
  // the euro chart above the table, on the plant of the dashboard fixture (the page without a tariff, above, has none)
  {
    const plant = await filled(fixture());
    const dated = createCostsRoutes({ costs: plant.costs, now: () => NOW });
    const money = async (query) => { let html; await dated({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: '/energy-costs', params: new URLSearchParams(query), rawBody: '', json() {} }); return html.split('<div id="c-money">')[1].split('<div id="c-out">')[0]; };
    const month = await money();
    assert.ok(month.includes('<svg class="chart"') && month.includes(i18n.t('de', 'dboard.money.euroDays')) && month.includes('data-href="/dashboards/energy?range=today&amp;day=2026-12-03#d-money"') && !/NaN|undefined|dboard\./.test(month));
    const long = await money({ from: '2026-01-15', to: '2026-12-04' });
    assert.ok(long.includes(i18n.t('de', 'dboard.money.euroMonths')) && !long.includes('data-href'), 'long ranges per month, no day links');
    assert.ok((await money({ from: '"><b>', to: 'zz' })).includes(i18n.t('de', 'dboard.money.euroDays')), 'bad range: the running month');
    plant.costs.saveTariffs({ buy: [], feed: [] });
    assert.strictEqual((await money()).trim(), '</div>', 'no tariff: no chart');
  }

  // ---- DENY: the real admin server with the password on
  const auth = createAuth({ db });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({ version: 't', timeZone: 'Europe/Berlin', hm: { connected: false }, entities: 0, users: 0, climateLive: false }), arbiter, auth, captureFile: null, userPort: 8821, rawRoutes: [], routes: [routes] });
  await new Promise((ok) => admin.listen(0, '127.0.0.1', ok));
  const reqA = (m, p, b) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: admin.address().port, method: m, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    q.on('error', reject); q.end(b);
  });
  assert.strictEqual(await reqA('GET', '/api/v1/costs/settings'), 200, 'password off: reachable');
  await reqA('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await reqA('POST', '/api/v1/auth/confirm', '{}');
  for (const [m, p, b] of [['GET', '/api/v1/costs/settings'], ['PUT', '/api/v1/costs/settings', '{}'], ['PUT', '/api/v1/costs/tariffs', '{}'], ['GET', '/api/v1/costs/report?from=2026-12-01&to=2026-12-02'], ['POST', '/api/v1/costs/rebuild', '{"from":"2026-12-01"}'], ['GET', '/api/v1/costs/status']]) {
    assert.strictEqual(await reqA(m, p, b), 401, `${m} ${p}`);
  }
  admin.close();

  // ---- user port
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const ruleStore = new RuleStore({ db, bus });
  const arb2 = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter: arb2, calendar, variables, groups, notify, store: ruleStore, sleep: async () => {} });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const bob = users.save({ name: 'Bob', role: 'admin', pin: '4321' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const server = createUserServer({ ai: new AiDrafts({ db, registry, groups, variables, calendar, notify, ruleStore, panels }), users, panels, registry, variables, ruleStore, arbiter: arb2, runtime, bus, energy, costs, log: () => {}, adminPort: 0, version: 'test' });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const U = (method, path, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    q.on('error', reject); q.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const A = '/api/v1/app';
  const tok = async (u, pin) => ({ Authorization: `Bearer ${(await U('POST', `${A}/login`, { body: { userId: u.id, pin, bearer: true } })).body.token}` });
  const AH = await tok(anna, '1234'); const BH = await tok(bob, '4321'); const GH = await tok(gast);

  assert.strictEqual((await U('GET', `${A}/energy/costs?range=today`)).status, 401, 'login required');
  assert.strictEqual((await U('GET', `${A}/energy/costs?range=today`, { headers: GH })).status, 403, 'guest');
  assert.strictEqual((await U('GET', `${A}/model`, { headers: GH })).body.costs, false, 'guest: no model flag');
  assert.strictEqual((await U('GET', `${A}/model`, { headers: AH })).body.costs, true);
  assert.strictEqual((await U('GET', `${A}/model`, { headers: BH })).body.costs, true);
  const today = await U('GET', `${A}/energy/costs?range=today`, { headers: AH });
  assert.strictEqual(today.status, 200);
  assert.strictEqual(today.body.configured, true);
  assert.strictEqual(today.body.consumers.length, 1);
  const handle = today.body.consumers[0].handle;
  for (const e of registry.list()) assert.ok(!today.text.includes(e.id), 'no entity id in the summary');
  assert.ok(!today.text.includes(plugP));
  const det = await U('GET', `${A}/energy/costs/${handle}?range=month`, { headers: AH });
  assert.strictEqual(det.status, 200);
  for (const e of registry.list()) assert.ok(!det.text.includes(e.id), 'no entity id in the detail');
  assert.strictEqual((await U('GET', `${A}/energy/costs/${handle}?range=month`, { headers: GH })).status, 403, 'guest: detail');
  assert.strictEqual((await U('GET', `${A}/energy/costs/${handle}?range=week`, { headers: AH })).status, 404, 'unknown range');
  assert.strictEqual((await U('GET', `${A}/energy/costs/AAAAAAAAAAAA?range=month`, { headers: AH })).status, 404, 'unknown handle');
  assert.strictEqual((await U('GET', `${A}/energy/costs?range=decade`, { headers: AH })).status, 404);
  // the energy payload stays free of euro values
  energy.save({ pvPower: pv });
  const en = await U('GET', `${A}/energy`, { headers: AH });
  assert.ok(!/eur|"ct"|cost/i.test(en.text), 'no euro values in the energy payload');
  // admins only: the user is out, the admin stays; the model flag follows
  costs.saveSettings({ visibleTo: 'admins' });
  assert.strictEqual((await U('GET', `${A}/energy/costs?range=today`, { headers: AH })).status, 403);
  assert.strictEqual((await U('GET', `${A}/model`, { headers: AH })).body.costs, false);
  assert.strictEqual((await U('GET', `${A}/energy/costs?range=today`, { headers: BH })).status, 200);
  assert.strictEqual((await U('GET', `${A}/energy/costs?range=today`, { headers: GH })).status, 403);
  // no tariff -> no model flag, the route answers "not configured"
  costs.saveSettings({ visibleTo: 'household' });
  costs.saveTariffs({ buy: [], feed: [] });
  assert.strictEqual((await U('GET', `${A}/model`, { headers: AH })).body.costs, false);
  assert.deepStrictEqual((await U('GET', `${A}/energy/costs?range=today`, { headers: AH })).body, { configured: false, range: 'today' });
  // P2: the import routes exist on the admin port only; the user port answers none of them, for no role
  for (const H of [{}, GH, AH, BH]) {
    for (const [m, p] of [['GET', '/api/v1/costs/imports'], ['POST', '/api/v1/costs/imports'], ['POST', '/api/v1/costs/imports/1/chunk'], ['POST', '/api/v1/costs/imports/1/finish'], ['DELETE', '/api/v1/costs/imports/1'], ['GET', `${A}/costs/imports`], ['POST', `${A}/energy/costs/imports`]]) {
      const x = await U(m, p, { headers: H, ...(m === 'GET' || m === 'DELETE' ? {} : { body: {} }) });
      assert.ok(x.status >= 400 && x.status !== 200 && x.status !== 201, `${m} ${p} on the user port: ${x.status}`);
    }
  }
  server.close();
  console.log('costs-routes: ok');
})().catch((e) => { console.error(e); process.exit(1); });
