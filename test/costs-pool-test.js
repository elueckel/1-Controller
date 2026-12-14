'use strict';
// Energy costs P4: battery as a pool (what goes in keeps its price) and the comparison tariff. Fake recorder, in-memory db, fixed clock.
// Routes and deny cases: 400 on bad input, 401 on the admin port with the password on, guests 403 and no entity ids on the user port; the comparison tariff never causes an exchange price call.
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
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
const flows = require('../lib/history/flows');

const close = (a, b, msg) => assert.ok(typeof a === 'number' && Math.abs(a - b) < 1e-9, `${msg || ''} ${a} != ${b}`);
const TZ = 'Europe/Berlin';
const NOW = Date.UTC(2026, 11, 4, 11, 0); // 2026-12-04 12:00 local
const DAY4 = Date.UTC(2026, 11, 3, 23) / 1000;
const DAY = '2026-12-04';

// ---- pure pool
{
  const arr = (...v) => Float64Array.from(v);
  const set = (buy, feed) => ({ buy: arr(...buy), feed: arr(...feed) });
  // 1 kWh from the grid at 10 ct and 1 kWh of solar worth 8 ct, 1 kWh out
  let r = flows.poolDay(flows.poolEmpty(1), { gridToBat: arr(1000, 0), pvToBat: arr(1000, 0), D: arr(0, 1000) }, [set([10, 40], [8, 8])], { eff: 1 });
  close(r.mix[0][1], 5); close(r.mixPv[0][1], 4); close(r.state.grid, 500); close(r.state.pv, 500); close(r.state.ct[0], 5);
  assert.strictEqual(r.est[1], 0);
  // losses are part of the price
  r = flows.poolDay(flows.poolEmpty(1), { gridToBat: arr(1000, 0), pvToBat: arr(0, 0), D: arr(0, 800) }, [set([20, 40], [0, 0])], { eff: 0.8 });
  close(r.mix[0][1], 25); close(r.state.grid, 0);
  // empty pool: unknown origin, value 0, flagged
  r = flows.poolDay(flows.poolEmpty(1), { gridToBat: arr(0), pvToBat: arr(0), D: arr(100) }, [set([20], [0])], {});
  assert.strictEqual(r.est[0], 1); close(r.mix[0][0], 0);
  // capacity: the content is cut, the average price stays
  r = flows.poolDay(flows.poolEmpty(1), { gridToBat: arr(2000, 0), pvToBat: arr(0, 0), D: arr(0, 500) }, [set([10, 10], [0, 0])], { capWh: 1000 });
  close(r.mix[0][1], 10); close(r.state.grid, 500); close(r.state.ct[0], 5);
  // the discharge is split by the origin of what went in; unknown (empty pool) is claimed by neither
  r = flows.poolDay(flows.poolEmpty(1), { gridToBat: arr(3000, 0), pvToBat: arr(1000, 0), D: arr(0, 1000) }, [set([10, 40], [8, 8])], { eff: 0.9 });
  close(r.share.pv[1], 0.25); close(r.share.grid[1], 0.75); close(r.share.pv[1] + r.share.grid[1], 1);
  r = flows.poolDay(flows.poolEmpty(1), { gridToBat: arr(0), pvToBat: arr(0), D: arr(100) }, [set([20], [0])], {});
  close(r.share.pv[0] + r.share.grid[0], 0);
  // two price sets: same Wh, own bases
  r = flows.poolDay(flows.poolEmpty(2), { gridToBat: arr(1000), pvToBat: arr(0), D: arr(0) }, [set([10], [0]), set([30], [0])], {});
  close(r.state.grid, 1000); close(r.state.ct[0], 10); close(r.state.ct[1], 30);
  // grid charge without a current price goes to unknown
  r = flows.poolDay(flows.poolEmpty(1), { gridToBat: arr(1000), pvToBat: arr(0), D: arr(0) }, [set([NaN], [0])], {});
  close(r.state.unk, 1000); close(r.state.grid, 0);
}

// a plant with time-dependent watts and one consumer (the dryer)
function setup(watts) {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('shelly', [{ deviceId: 'dryer', channelIndex: 0, field: 'power', capability: 'power', name: 'Dryer', room: 'Cellar', unit: 'W', value: 0 }]);
  registry.sync('sigenergy', ['pvPower', 'gridPower', 'homePower', 'batteryPower'].map((field) => ({ deviceId: 'plant', channelIndex: 0, field, capability: 'power', name: field, room: '', unit: 'W', value: 0 })));
  const idOf = (c, d, f) => registry.idFor(c, d, 0, f);
  const ids = { pv: idOf('sigenergy', 'plant', 'pvPower'), grid: idOf('sigenergy', 'plant', 'gridPower'), home: idOf('sigenergy', 'plant', 'homePower'), bat: idOf('sigenergy', 'plant', 'batteryPower'), dryer: idOf('shelly', 'dryer', 'power') };
  const byId = new Map(Object.entries(ids).map(([k, v]) => [v, k]));
  const recorded = new Set([ids.pv, ids.grid, ids.home, ids.bat]);
  const recorder = {
    state: 'ok',
    get: (e) => (recorded.has(e) ? { mode: 'interval', intervalS: 60, retention: 'long' } : null),
    save: (o) => recorded.add(o.entityId),
    series: () => [...recorded].map((entityId) => ({ entityId, firstSeen: DAY4 * 1000 })),
    range(e, from, to, res) {
      const out = [];
      if (res === 'raw') for (let t = Math.max(from, DAY4); t <= Math.min(to, NOW / 1000); t += 60) { const w = watts(t)[byId.get(e)]; out.push({ t, av: w, mn: w, mx: w, n: 1, fv: w, lv: w }); }
      return out;
    },
  };
  const es = { pvPower: ids.pv, gridPower: ids.grid, homePower: ids.home, batteryPower: ids.bat, heatPumpPower: null, pvEnergy: null, homeEnergy: null, gridImportEnergy: null, gridExportEnergy: null };
  const calls = [];
  const clock = { t: NOW };
  const costs = createCosts({ db, recorder, registry, energy: { settings: () => es }, getTimeZone: () => TZ, now: () => clock.t, fetchImpl: async (u) => { calls.push(u); throw new Error('no network in tests'); }, sleep: async () => {} });
  costs.saveSettings({ consumers: [{ id: ids.dryer }] });
  const redo = async () => { clock.t += 61000; costs.rebuild(DAY); await costs.run(); };
  return { db, bus, registry, recorder, costs, ids, calls, redo };
}
// night: the grid charges the battery; from 06:00 the battery serves half of the house
const night = (t) => (t < DAY4 + 6 * 3600 ? { pv: 0, grid: 1500, home: 1000, bat: 500, dryer: 1000 } : { pv: 0, grid: 500, home: 1000, bat: -500, dryer: 1000 });
const fixed = (id, ct, extra = {}) => ({ id, name: id, from: '2026-12-01', to: null, kind: 'fixed', ct, ...extra });
const TOU = { id: 'b', name: 'Night', from: '2026-12-01', to: null, kind: 'tou', zones: [{ id: 'D', name: 'Day', ct: 40 }, { id: 'N', name: 'Night', ct: 10 }], defaultZone: 'D', windows: [{ zone: 'N', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '06:00' }] };

(async () => {
  // ---- without a discharge the pool value (solar = lost feed-in) is the model A real cost
  {
    const s = setup(() => ({ pv: 3000, grid: -500, home: 2000, bat: 500, dryer: 1000 }));
    s.costs.saveTariffs({ buy: [fixed('b', 30)], feed: [fixed('f', 8)] });
    await s.costs.run();
    let rep = s.costs.report(DAY, DAY);
    close(rep.consumers[0].realEur, 0.94); close(rep.consumers[0].poolEur, 0.94); close(rep.consumers[0].poolSolarEur, 0.94);
    assert.strictEqual(rep.pool, null, 'no discharge, no pool benefit');
    assert.strictEqual(rep.compare, null);
    assert.strictEqual('battery' in s.costs.summary('today'), false);
    assert.strictEqual('compare' in s.costs.summary('today'), false);
    // the solar valuation switches without a recompute
    s.costs.saveSettings({ solarValue: 'zero' });
    assert.strictEqual(s.costs.status().dirtyFrom, null);
    rep = s.costs.report(DAY, DAY);
    close(rep.consumers[0].poolEur, 0); close(rep.consumers[0].realEur, 0.94);
  }

  const s = setup(night);
  const { costs, db } = s;
  assert.deepStrictEqual(costs.settings().battery, { efficiencyPct: 90, capacityKWh: null });
  assert.strictEqual(costs.settings().solarValue, 'feed');
  costs.saveTariffs({ buy: [TOU], feed: [fixed('f', 8)] });
  await costs.run();

  // ---- 90 %: the discharge is larger than what was stored, the rest is unknown and flagged
  let rep = costs.report(DAY, DAY);
  assert.strictEqual(rep.pool.partial, true);

  // ---- settings: refused values, a battery change recomputes
  for (const bad of [{ battery: { efficiencyPct: 40 } }, { battery: { size: 1 } }, { battery: { capacityKWh: 0 } }, { battery: 5 }, { solarValue: 'x' }]) assert.throws(() => costs.saveSettings(bad), /battery|solarValue/, JSON.stringify(bad));
  costs.saveSettings({ battery: { efficiencyPct: 100 } });
  assert.ok(costs.status().dirtyFrom !== null, 'a battery change recomputes the past');
  await costs.run();
  rep = costs.report(DAY, DAY);
  const fl = (k) => rep.flows.find((x) => x.key === `flow:${k}`);
  close(fl('gridToBat').kWh, 3); close(fl('gridToBat').eur, 0.3);
  close(fl('batToHome').kWh, 2.875); close(fl('batToHome').eur, 1.15); close(fl('batToHome').poolEur, 0.2875);
  close(rep.pool.battery, 0.8625); close(rep.pool.avgPoolCt, 10); close(rep.pool.avgBuyCt, 40);
  close(rep.pool.end.kWh, 0.125); close(rep.pool.end.gridCt, 10); assert.strictEqual(rep.pool.end.gridPct, 100);
  assert.strictEqual(rep.pool.partial, false);
  close(rep.consumers[0].poolEur, 2.0375);
  close(rep.benefit.battery, 1.15 - 0.3, 'model A is unchanged');
  close(fl('gridToHome').shiftEur, 1.134375); // day average 32.5 ct: 6 kWh at 10 ct, 2.875 kWh at 40 ct
  close(costs.summary('today').battery.eur, 0.8625);
  const info = costs.poolInfo();
  assert.strictEqual(info.measuredPct, 96); close(info.now.kWh, 0.125);

  // ---- comparison tariff: invalid input stores nothing, a valid one is dirty from its start
  const before = () => db.prepare('SELECT series_id, day, ct, ct_real, ct_pool, ct_pool_pv FROM energy_day ORDER BY series_id, day').all();
  const without = before();
  assert.throws(() => costs.saveCompare({ buy: [fixed('c', 25)], extra: 1 }), /unknown key/);
  assert.deepStrictEqual(costs.compareTariffs(), { buy: [], feed: [] });
  costs.saveCompare({ buy: [fixed('Flat', 25)] });
  assert.strictEqual(costs.status().dirtyFrom, Date.UTC(2026, 10, 30, 23) / 1000);
  await costs.run();
  assert.deepStrictEqual(before(), without, 'the current values never depend on the comparison tariff');
  assert.deepStrictEqual(costs.tariffs().buy.map((p) => p.id), ['b']);
  rep = costs.report(DAY, DAY);
  assert.strictEqual(rep.compare.name, 'Flat');
  close(rep.compare.total.cur, 2.05); close(rep.compare.total.cmp, 2.96875); close(rep.compare.total.diff, 0.91875);
  assert.strictEqual(rep.compare.total.days, 1); assert.strictEqual(rep.compare.total.estDays, 0);
  close(rep.compare.consumers[0].cur, 2.0375); close(rep.compare.consumers[0].cmp, 2.9375);
  close(rep.compare.battery.batToHome.poolCmp, 2.875 * 0.25);
  for (const [group, key] of [['day', DAY], ['week', '2026-11-30'], ['month', '2026-12'], ['year', '2026']]) {
    const c = costs.report(DAY, DAY, group).compare;
    assert.deepStrictEqual(c.buckets.map((b) => b.key), [key], group);
    close(c.buckets[0].diff, 0.91875);
  }
  const sum = costs.summary('today');
  close(sum.compare.eur, 2.96875); close(sum.compare.base, 2.05); assert.strictEqual(sum.compare.partial, false);
  const det = costs.detail(sum.consumers[0].handle, 'month');
  close(det.total.poolEur, 2.0375); close(det.total.cmpEur, 2.9375); close(det.total.cmpBaseEur, 2.0375);
  assert.strictEqual(det.total.compareName, 'Flat'); assert.strictEqual(det.total.solarValue, 'feed');
  const blob = JSON.stringify([sum, det]);
  for (const e of s.registry.list()) assert.ok(!blob.includes(e.id), 'no entity id in the app payloads');

  // ---- deterministic, and the day starts from the pool row of the day before
  const snap = () => [db.prepare('SELECT * FROM energy_day ORDER BY series_id, day').all(), db.prepare('SELECT * FROM energy_pool ORDER BY day').all()];
  const first = snap();
  await s.redo();
  assert.deepStrictEqual(snap(), first);
  db.prepare('UPDATE energy_pool SET grid = 1000, ct = 20 WHERE day = 20261202').run(); // the rebuild reaches back 2 h, so 12-03 is recomputed from 12-02 and hands it on
  await s.redo();
  rep = costs.report(DAY, DAY);
  close(rep.pool.start.kWh, 1); close(rep.pool.start.gridCt, 20); close(rep.pool.end.kWh, 1.125);

  // ---- a new model version fills the new columns once
  db.exec('UPDATE energy_day SET ct_pool = NULL, ct_cmp = NULL');
  db.exec('UPDATE energy_day SET ct_shift = NULL');
  setSetting(db, 'costs.state', { ...getSetting(db, 'costs.state', {}), modelV: 1 });
  await costs.run();
  close(costs.report(DAY, DAY).compare.total.cmp, 2.96875);
  assert.ok(costs.report(DAY, DAY).consumers[0].poolEur > 0);
  assert.strictEqual(getSetting(db, 'costs.state', {}).modelV, 4);
  close(costs.report(DAY, DAY).flows.find((x) => x.key === 'flow:gridToHome').shiftEur, 1.134375);

  // ---- time shift: nothing on a fixed price, a loss when the cheap hours are the dear ones
  {
    const x = setup(night);
    const g = () => x.costs.report(DAY, DAY).flows.find((r) => r.key === 'flow:gridToHome');
    x.costs.saveTariffs({ buy: [fixed('b', 31.7)] });
    await x.costs.run();
    close(g().kWh, 8.875);
    assert.ok(Math.abs(g().shiftEur) < 1e-9);
    x.costs.saveTariffs({ buy: [{ ...TOU, zones: [{ id: 'D', name: 'Day', ct: 10 }, { id: 'N', name: 'Night', ct: 40 }] }] });
    await x.costs.run();
    close(g().shiftEur, -1.134375);
  }

  // ---- exchange price as comparison: stored prices only, missing ones are the fallback and flagged; never a call to the outside
  costs.saveCompare({ buy: [{ id: 'x', name: 'Exchange', from: '2026-12-01', to: null, kind: 'spot', spot: { adderNetCt: 0, vatPct: 0, fallbackCt: 30 } }] });
  for (let k = 0; k < 8; k += 1) db.prepare('INSERT INTO price_slot (t, ct, imp) VALUES (?, 5, NULL)').run(DAY4 + k * 900);
  await costs.run();
  rep = costs.report(DAY, DAY);
  assert.strictEqual(rep.compare.spot, true);
  assert.strictEqual(rep.compare.total.estDays, 1);
  assert.strictEqual(rep.compare.consumers[0].partial, true);
  assert.strictEqual(costs.summary('today').compare.partial, true);
  assert.strictEqual(rep.flows.find((x) => x.key === 'flow:import').partial, false, 'the current values are not estimated');
  costs.spot.saveSettings({ enabled: true, zone: 'DE-LU' });
  assert.strictEqual(costs.spot.status().hasSpotTariff, false, 'a comparison tariff of kind spot does not ask for prices');
  assert.strictEqual((await costs.spot.fetchNow({ manual: true })).performed, false);
  assert.deepStrictEqual(s.calls, []);
  costs.spot.saveSettings({ enabled: false, zone: 'DE-LU' });
  costs.saveCompare({ buy: [fixed('Flat', 25)] });
  await costs.run();

  // ---- admin routes
  i18n.init(db);
  const routes = createCostsRoutes({ costs });
  const call = async (method, url, body) => {
    let out; let html;
    await routes({ method }, { writeHead() {}, end(t) { html = t; } }, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: body === undefined ? '' : JSON.stringify(body), json: (o, status = 200) => { out = { status, o }; } });
    return { out, html };
  };
  assert.strictEqual((await call('GET', '/api/v1/costs/compare')).out.o.tariffs.buy[0].name, 'Flat');
  assert.strictEqual((await call('PUT', '/api/v1/costs/compare', { buy: [{ id: 'a' }] })).out.status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/costs/compare', 'x')).out.status, 400);
  assert.strictEqual(costs.compareTariffs().buy[0].name, 'Flat');
  assert.strictEqual((await call('PUT', '/api/v1/costs/compare', { buy: [fixed('Flat', 25)] })).out.status, 200);
  assert.strictEqual((await call('GET', `/api/v1/costs/report?from=${DAY}&to=${DAY}&group=hour`)).out.status, 400);
  assert.strictEqual((await call('GET', '/api/v1/costs/report?from=2025-01-01&to=2026-12-04&group=day')).out.status, 400, 'group day: at most 400 days');
  assert.strictEqual((await call('GET', '/api/v1/costs/report?from=2025-01-01&to=2026-12-04')).out.status, 200);
  assert.strictEqual((await call('GET', `/api/v1/costs/report?from=${DAY}&to=${DAY}&group=week`)).out.o.compare.buckets[0].key, '2026-11-30');
  assert.deepStrictEqual((await call('GET', '/api/v1/costs/settings')).out.o.pool.battery, { efficiencyPct: 100, capacityKWh: null });
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const html = (await call('GET', '/energy-costs')).html + (await call('GET', '/tariffs')).html;
    for (const id of ['c-pool', 'c-compare', 'p-eff', 'c-group', 'c-cbuy', 'c-cfeed']) assert.ok(html.includes(`id="${id}"`), `${lang} ${id}`);
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), 'no inline script');
    assert.ok(!/costs\.(pool|group|heading|hint|side)\./.test(html), 'no missing texts');
  }

  // ---- DENY: the real admin server with the password on
  const arbiter = new Arbiter({ db, bus: s.bus, registry: s.registry, send: async () => ({ path: '/x' }) });
  const admin = createAdminServer({ registry: s.registry, bus: s.bus, getStatus: () => ({ version: 't', timeZone: TZ, hm: { connected: false }, entities: 0, users: 0, climateLive: false }), arbiter, auth: createAuth({ db }), captureFile: null, userPort: 8821, rawRoutes: [], routes: [routes] });
  await new Promise((ok) => admin.listen(0, '127.0.0.1', ok));
  const reqA = (m, p, b) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: admin.address().port, method: m, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    q.on('error', reject); q.end(b);
  });
  await reqA('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await reqA('POST', '/api/v1/auth/confirm', '{}');
  for (const [m, p, b] of [['GET', '/api/v1/costs/compare'], ['PUT', '/api/v1/costs/compare', '{}'], ['GET', `/api/v1/costs/report?from=${DAY}&to=${DAY}&group=week`]]) assert.strictEqual(await reqA(m, p, b), 401, `${m} ${p}`);
  admin.close();

  // ---- DENY: user port
  const bus = s.bus;
  const registry = s.registry;
  const energy = createEnergy({ db, registry, recorder: s.recorder });
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const ruleStore = new RuleStore({ db, bus });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, sleep: async () => {} });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const bob = users.save({ name: 'Bob', role: 'admin', pin: '4321' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const server = createUserServer({ ai: new AiDrafts({ db, registry, groups, variables, calendar, notify, ruleStore, panels }), users, panels, registry, variables, ruleStore, arbiter, runtime, bus, energy, costs, log: () => {}, adminPort: 0, version: 'test' });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const U = (method, p, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    q.on('error', reject); q.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const A = '/api/v1/app';
  const tok = async (u, pin) => ({ Authorization: `Bearer ${(await U('POST', `${A}/login`, { body: { userId: u.id, pin, bearer: true } })).body.token}` });
  const BH = await tok(bob, '4321'); const GH = await tok(gast);
  assert.strictEqual((await U('GET', `${A}/energy/costs?range=today`, { headers: GH })).status, 403, 'guest');
  const today = await U('GET', `${A}/energy/costs?range=today`, { headers: BH });
  assert.strictEqual(today.status, 200);
  assert.ok(today.body.battery && today.body.compare);
  const month = await U('GET', `${A}/energy/costs/${today.body.consumers[0].handle}?range=month`, { headers: BH });
  for (const e of registry.list()) assert.ok(!today.text.includes(e.id) && !month.text.includes(e.id), 'no entity id on the user port');
  assert.strictEqual((await U('GET', `${A}/energy/costs/compare?range=month`, { headers: BH })).status, 404, 'no comparison route for the app');
  assert.ok((await U('PUT', '/api/v1/costs/compare', { headers: BH, body: {} })).status >= 400);
  energy.save({ pvPower: s.ids.pv });
  assert.ok(!/eur|"ct"|cost|compare/i.test((await U('GET', `${A}/energy`, { headers: BH })).text), 'no euro values in the energy payload');
  server.close();

  // ---- app view-model
  const vm = await import(pathToFileURL(path.join(__dirname, '../lib/web/app/vm.mjs')).href);
  const web = await import(pathToFileURL(path.join(__dirname, '../lib/web/app/i18n.mjs')).href);
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  web.setMessages('en', cats.en);
  const payload = { configured: true, range: 'today', grid: { kWh: 1, eur: 0.3 }, battery: { eur: 0.86 }, net: 0.3, compare: { name: 'Flat', eur: 2.97, base: 2.05, diff: 0.92, partial: true }, consumers: [], rest: null };
  const card = vm.costsVM(payload, 'today');
  assert.deepStrictEqual(card.rows.map((r) => r.label), ['Electricity from the grid', 'Battery saves', 'Net', 'With Flat']);
  assert.strictEqual(card.rows[3].text, '€2.97 (+€0.92) (estimated)');
  assert.strictEqual(vm.costsVM({ ...payload, compare: { name: 'Flat', eur: 1, diff: -0.5 } }, 'today').rows[3].text, '€1.00 (-€0.50)');
  const d = (total) => vm.costDetailVM({ configured: true, range: 'month', name: 'Dryer', room: '', items: [{ label: DAY, kWh: 2, eur: 0.6 }], total: { kWh: 2, eur: 0.6, realEur: 0.16, avgCt: 30, ...total }, zones: [] }, 'month');
  assert.ok(d({ poolEur: 0.2, solarValue: 'feed', cmpEur: 0.5, cmpBaseEur: 0.2, compareName: 'Flat' }).real.includes('€0.20'));
  assert.ok(d({ poolEur: 0.2, solarValue: 'zero' }).real.includes('solar free'));
  assert.ok(d({ poolEur: 0.2, cmpEur: 0.5, cmpBaseEur: 0.2, compareName: 'Flat' }).compare.includes('With Flat: €0.50 instead of €0.20'));
  assert.strictEqual(d({}).compare, undefined);
  web.setMessages('de', cats.de);
  assert.ok(vm.costsVM(payload, 'today').rows.some((r) => r.label === 'Batterie spart' && r.text === '0,86 €'));
  console.log('costs-pool: ok');
})().catch((e) => { console.error(e); process.exit(1); });
