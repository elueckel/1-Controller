'use strict';
// Cost page: billing periods, the numbers against the energy dashboard, settings, price level names, and who may see it on the user port.
const assert = require('node:assert');
const http = require('node:http');
const { Arbiter } = require('../lib/core/arbiter');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer } = require('../lib/web/user');
const { createEnergyView } = require('../lib/dashboards/energy');
const { createDashboardRoutes } = require('../lib/dashboards/routes');
const { billingPeriod, pickPeriod, createBillingView } = require('../lib/dashboards/billing');
const i18n = require('../lib/core/i18n');
const { setSetting } = require('../lib/core/db');
const { costsPage } = require('../lib/history/costsRoutes');
const { NOW, TARIFFS, fixture, filled } = require('./fixtures/dashboards');

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const day = (s) => { const [year, month, d] = s.split('-').map(Number); return { year, month, day: d }; };

// periods
const first = { day: 1, yearStartMonth: 1 };
const mid = { day: 15, yearStartMonth: 4 };
const span = (b, kind, offset, today) => { const p = billingPeriod(b, kind, offset, day(today)); return [p.from, p.to, p.days, p.buckets.length]; };
assert.deepStrictEqual(span(first, 'month', 0, '2026-12-04'), ['2026-12-01', '2026-12-31', 31, 31]);
assert.deepStrictEqual(span(first, 'month', -1, '2026-01-04'), ['2025-12-01', '2025-12-31', 31, 31]);
assert.deepStrictEqual(span(mid, 'month', 0, '2026-04-14'), ['2026-03-15', '2026-04-14', 31, 31]);
assert.deepStrictEqual(span(mid, 'month', 0, '2026-04-15'), ['2026-04-15', '2026-05-14', 30, 30]);
// the year is the calendar year, whatever day or yearStartMonth is stored
assert.deepStrictEqual(span(mid, 'year', 0, '2026-04-14'), ['2026-01-01', '2026-12-31', 365, 12]);
assert.deepStrictEqual(span(mid, 'year', 0, '2026-04-15'), ['2026-01-01', '2026-12-31', 365, 12]);
assert.deepStrictEqual(span(mid, 'year', -1, '2026-04-15'), ['2025-01-01', '2025-12-31', 365, 12]);
assert.deepStrictEqual(span(first, 'year', 0, '2026-01-02'), ['2026-01-01', '2026-12-31', 365, 12]);
assert.deepStrictEqual(span(first, 'year', 0, '2026-12-31'), ['2026-01-01', '2026-12-31', 365, 12]);
assert.deepStrictEqual(span(first, 'year', -1, '2026-12-31'), ['2025-01-01', '2025-12-31', 365, 12]);
assert.deepStrictEqual(span(mid, 'year', -1, '2026-01-10'), ['2025-01-01', '2025-12-31', 365, 12]);
const months = billingPeriod(mid, 'year', 0, day('2026-04-15')).buckets;
assert.deepStrictEqual([months[0], months[11]], [['2026-01-01', '2026-01-31'], ['2026-12-01', '2026-12-31']]);

const pick = (q) => pickPeriod(new URLSearchParams(q));
assert.deepStrictEqual(pick(''), { period: 'month', offset: 0 });
assert.deepStrictEqual(pick('period=year&offset=-10'), { period: 'year', offset: -10 });
assert.deepStrictEqual(pick('period=month&offset=-120'), { period: 'month', offset: -120 });
for (const bad of ['offset=1', 'offset=-121', 'period=year&offset=-11', 'offset=-1.5', 'offset=abc', 'offset=-1e2', 'period=week']) assert.strictEqual(pick(bad).offset, 0, bad);

const TOU = { ...TARIFFS, buy: [{ id: 'b', name: 'Strom', from: '2026-01-01', to: null, kind: 'tou', base: { eur: 12.4, per: 'month' },
  zones: [{ id: 'Z1', name: 'Niedrig', ct: 20 }, { id: 'Z2', name: 'Hoch', ct: 40 }], defaultZone: 'Z2', windows: [{ zone: 'Z1', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '06:00' }] }] };

(async () => {
  const f = await filled(fixture());
  i18n.init(f.db);
  const { db, bus, registry, energy, costs, recorder } = f;
  const view = createBillingView({ costs, energy, recorder, now: () => NOW });
  const dash = createEnergyView({ energy, costs, registry, recorder, now: () => NOW });

  const agrees = () => {
    const b = view.data('month', 0);
    const e = dash.data('month');
    near(b.net, e.cost.net);
    near(b.avgCt, e.cost.avgFullCt);
    near(b.saved, e.sun + (e.smart || 0));
    near(b.savings.total, b.saved);
    near(b.levels.reduce((a, l) => a + l.kWh, 0), b.importKWh, 0.05);
    near(b.levels.reduce((a, l) => a + (l.eur || 0), 0) + b.base, b.expenses, 1e-3);
    near(b.net, b.expenses - b.feed);
    near(b.cumulative.current[b.cumulative.current.length - 1], b.net, 1e-3);
    return b;
  };
  let b = agrees();
  assert.deepStrictEqual([b.from, b.to, b.days, b.running, b.dayX, b.next, b.prev], ['2026-12-01', '2026-12-31', 31, true, 4, null, -1]);
  assert.deepStrictEqual(b.levels.map((l) => l.name), ['Strom']);
  // two tariff periods: levels in the order they first apply, the older one first even when more expensive
  const two = structuredClone(TARIFFS);
  two.buy = [{ ...two.buy[0], id: 'a', name: 'Alt', ct: 50, to: '2026-12-03' }, { ...two.buy[0], id: 'n', name: 'Neu', ct: 20, from: '2026-12-03' }];
  costs.saveTariffs(two);
  await costs.run();
  assert.deepStrictEqual(view.data('month', 0).levels.map((l) => l.name), ['Alt', 'Neu']);
  costs.saveTariffs(TARIFFS);
  await costs.run();
  near(b.projection.net, (b.net / 4) * 31);
  assert.strictEqual(b.savings.rows.length, 2, 'fixed price: no cheap-times rows');
  assert.strictEqual(createBillingView({ costs, energy, recorder, now: () => NOW - 2 * 86400000 }).data('month', 0).projection, null, 'no projection on day 2');
  assert.ok(!JSON.stringify(b).includes(f.ids.dryer) && !JSON.stringify(b).includes(f.ids.grid), 'no entity ids');

  // price levels by name; renaming recomputes nothing, a price does
  costs.saveTariffs(TOU);
  await costs.run();
  b = agrees();
  assert.deepStrictEqual(b.levels.map((l) => l.name).sort(), ['Hoch', 'Niedrig']);
  near(b.levels.find((l) => l.name === 'Niedrig').ct, 20, 1e-3);
  assert.strictEqual(b.savings.rows.length, 4);
  const renamed = structuredClone(TOU);
  renamed.buy[0].name = 'Neu';
  renamed.buy[0].zones[0].name = 'Nacht';
  assert.strictEqual(costs.status().dirtyFrom, null);
  costs.saveTariffs(renamed);
  assert.strictEqual(costs.status().dirtyFrom, null, 'a rename marks nothing dirty');
  assert.ok(view.data('month', 0).levels.some((l) => l.name === 'Nacht'), 'the new name shows at once');
  renamed.buy[0].zones[0].ct = 21;
  costs.saveTariffs(renamed);
  assert.notStrictEqual(costs.status().dirtyFrom, null);

  // a part of the period without a tariff
  costs.saveTariffs({ ...TARIFFS, buy: [{ ...TARIFFS.buy[0], from: '2026-12-03' }] });
  await costs.run();
  b = view.data('month', 0);
  const none = b.levels.find((l) => l.name === '');
  assert.ok(none && none.kWh > 0 && none.eur === null && b.noTariff);
  near(b.levels.reduce((a, l) => a + l.kWh, 0), b.importKWh, 0.05);
  assert.deepStrictEqual(b.unpriced.import.runs, [['2026-12-01', '2026-12-02']], 'the days without a buy tariff');
  near(b.unpriced.import.kWh, none.kWh, 0.05);
  {
    const un = (await (async () => { let html = ''; await createDashboardRoutes({ ...f, now: () => NOW })({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: '/dashboards/costs', params: new URLSearchParams(''), rawBody: '', json() {} }); return html; })());
    assert.ok(un.includes('01.12.2026–02.12.2026'), 'page names the days without a tariff');
  }
  // feed-in priced only from the 3rd: the missing days are flagged, the PV total is partly known
  costs.saveTariffs({ ...TARIFFS, feed: [{ ...TARIFFS.feed[0], from: '2026-12-03' }] });
  await costs.run();
  b = view.data('month', 0);
  assert.deepStrictEqual(b.unpriced.export.runs, [['2026-12-01', '2026-12-02']]);
  assert.ok(b.unpriced.export.kWh > 0);
  assert.strictEqual(b.pv.partial, true, 'a missing feed price makes the total partial');
  {
    let html = '';
    await createDashboardRoutes({ ...f, now: () => NOW })({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: '/dashboards/costs', params: new URLSearchParams(''), rawBody: '', json() {} });
    assert.ok(html.includes(i18n.t(i18n.household(), 'dboard.bill.feedUnpriced')) && html.includes('01.12.2026–02.12.2026'), 'feed-in row without a price');
  }
  // no feed price at all: no PV total, the tile says why
  costs.saveTariffs({ ...TARIFFS, feed: [] });
  await costs.run();
  b = view.data('month', 0);
  assert.strictEqual(b.pv.total, null);
  {
    let html = '';
    await createDashboardRoutes({ ...f, now: () => NOW })({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: '/dashboards/costs', params: new URLSearchParams(''), rawBody: '', json() {} });
    assert.ok(html.includes('id="b-pv"') && html.includes(i18n.t(i18n.household(), 'dboard.bill.pvNoFeed')) && html.includes('<dd class="dsum">–</dd>'), 'card shows a dash and why');
  }
  costs.saveTariffs(TARIFFS);
  await costs.run();
  // PV total = feed-in + what the sun saved directly and via the battery; cheap times keep their own lines
  b = view.data('month', 0);
  near(b.pv.total, b.savings.rows.find((r) => r.key === 'direct').eur + (b.savings.rows.find((r) => r.key === 'batSun').eur || 0) + b.feed, 1e-6);
  assert.strictEqual(b.pv.partial, b.pv.partial === true);
  costs.saveTariffs(TOU);
  await costs.run();
  b = view.data('month', 0);
  const sv = (k) => (b.savings.rows.find((r) => r.key === k) || { eur: 0 }).eur || 0;
  near(b.pv.total + sv("shift"), b.savings.total + b.feed, 1e-6); // the total holds batGrid, only shift stays in the savings card
  near(b.pv.total, b.pv.feed + b.pv.sun + (b.pv.bat || 0), 1e-6);
  assert.ok(b.pv.sunKWh > 0 && b.pv.feedKWh === b.exportKWh && b.pv.ev === null, 'kWh shown, no car: no row');
  costs.saveTariffs(TARIFFS);
  await costs.run();

  // settings: merged, validated, no recompute
  assert.deepStrictEqual(costs.settings().billing, { day: 1, yearStartMonth: 1, prepayEur: null });
  for (const bad of [{ day: 0 }, { day: 29 }, { day: 1.5 }, { day: '1' }, { yearStartMonth: 13 }, { yearStartMonth: 0 }, { prepayEur: -1 }, { prepayEur: 10001 }, { prepayEur: NaN }, { prepayEur: '5' }, { other: 1 }, [], null, 5]) {
    assert.throws(() => costs.saveSettings({ billing: bad }), /billing/, JSON.stringify(bad));
  }
  costs.saveSettings({ billing: { yearStartMonth: 11, prepayEur: 100 } });
  costs.saveSettings({ billing: { day: 1 } });
  assert.deepStrictEqual(costs.settings().billing, { day: 1, yearStartMonth: 11, prepayEur: 100 });
  assert.strictEqual(costs.status().dirtyFrom, null);
  const y = view.data('year', 0);
  assert.deepStrictEqual([y.from, y.to, y.prepay.paid], ['2026-01-01', '2026-12-31', 1200]);
  near(y.prepay.projected, y.projection.expenses);
  near(y.prepay.settle, 1200 - y.prepay.projected);
  assert.strictEqual(view.data('month', 0).prepay, null);

  // data starting inside the period (billing year from January, recording since December): projected from the days with data only
  costs.saveSettings({ billing: { yearStartMonth: 1 } });
  const g = view.data('year', 0);
  const m = view.data('month', 0);
  assert.deepStrictEqual([g.from, g.gapFrom, g.avgCt, m.gapFrom], ['2026-01-01', '2026-12-01', null, null]);
  const work = g.expenses - g.base;
  near(g.projection.expenses, (work / 4) * 365 + 12 * 12.4, 1e-6);
  near(g.projection.net, g.projection.expenses - (g.feed / 4) * 365, 1e-6);
  near(g.prepay.settle, 1200 - g.projection.expenses);
  const late = createBillingView({ costs, energy, recorder, now: () => Date.UTC(2027, 0, 10) }).data('year', -1);
  assert.deepStrictEqual([late.running, late.gapFrom, late.projection, late.prepay.settle], [false, '2026-12-01', null, null], 'a closed period with a gap has no settlement');
  const short = createBillingView({ costs, energy, recorder, now: () => NOW - 2 * 86400000 }).data('year', 0);
  assert.deepStrictEqual([short.projection, short.prepay.projected, short.prepay.settle], [null, null, null], 'two data days are too few');
  const gapPage = createDashboardRoutes({ ...f, now: () => NOW });
  let html = '';
  await gapPage({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: '/dashboards/costs', params: new URLSearchParams('period=year'), rawBody: '', json() {} });
  assert.ok(html.includes('id="b-gap"') && html.includes('01.12.2026') && !html.includes(i18n.t(i18n.household(), 'dboard.bill.avg', { ct: '–' })) && !html.includes('inkl. Grundpreis'));

  // admin pages
  const admin = createDashboardRoutes({ ...f, now: () => NOW });
  const page = async (url, query = '') => { let status; let html = ''; await admin({ method: 'GET' }, { writeHead(s) { status = s; }, end(t) { html = t; } }, { url, params: new URLSearchParams(query), rawBody: '', json() {} }); return { status, html }; };
  for (const q of ['', 'period=year', 'period=month&offset=-1', 'period=year&offset=-10']) {
    const r = await page('/dashboards/costs', q);
    assert.strictEqual(r.status, 200, q);
    const main = r.html.slice(r.html.indexOf('<main'));
    assert.ok(main.includes('data-help="dboard.bill"') && !/NaN|undefined|dboard\.[a-z]+\.[a-z]/.test(main.replace(/data-help="[^"]*"/g, '')), q);
  }
  const month = (await page('/dashboards/costs')).html;
  assert.ok(month.includes(i18n.t(i18n.household(), 'dboard.bill.table')) && (month.match(/<svg class="chart"/g) || []).length === 3);
  assert.ok(month.includes('href="/tariffs#c-billing"') && !month.includes('id="d-kpis"') && !month.includes('id="d-rec"'));
  assert.ok(!(await page('/dashboards/energy', 'range=month')).html.includes('id="d-chart"'));
  assert.ok(!(await page('/dashboards/energy', 'range=7d')).html.includes('id="d-chart"'));
  assert.ok((await page('/dashboards/energy', 'range=today')).html.includes('id="d-chart"'));
  assert.ok((await page('/dashboards/energy', 'range=year')).html.includes('id="d-chart"'));

  // car vs. petrol: the wallbox series (here the dryer socket, also a consumer) changes no existing number
  assert.strictEqual(view.data('month', 0).car, null, 'no wallbox chosen');
  assert.ok(!(await page('/dashboards/costs')).html.includes('id="b-car"'));
  const noCar = () => JSON.stringify([{ ...view.data('month', 0), car: 0 }, { ...view.data('year', 0), car: 0 }, costs.report('2026-12-01', '2026-12-04', 'day'), costs.summary('month')]);
  const before = noCar();
  // an applied flow:car day import without a wallbox: the card shows it (admin hint and link), nothing else changes, undo removes it
  const ic = costs.imports.create({ kind: 'energy', target: 'flow:car', unit: 'kwh', interval: 'day', timeCol: 0, valueCol: 1, header: false, delimiter: ';' }).id;
  costs.imports.chunk(ic, { seq: 0, text: '02.12.2026;8' });
  costs.imports.finish(ic);
  await costs.run();
  assert.strictEqual(noCar(), before, 'an imported car changes no total');
  const ci = view.data('month', 0).car;
  assert.ok(ci && Math.abs(ci.kWh - 8) < 0.01 && ci.configured === false && ci.recorded === false && ci.pooled && ci.pvPct > 0 && ci.batPct > 0 && ci.pvPct + ci.batPct <= 100 && ci.eur !== null && ci.partial);
  const ciHtml = (await page('/dashboards/costs')).html;
  assert.ok(ciHtml.includes('id="b-car"') && ciHtml.includes(i18n.t(i18n.household(), 'dboard.bill.carImportOnly')) && ciHtml.includes('/recording#energy-screen') && !/NaN|undefined|dboard\.bill\.car[A-Z]/.test(ciHtml.slice(ciHtml.indexOf('<main'))));
  costs.imports.remove(ic, true);
  await costs.run();
  assert.strictEqual(view.data('month', 0).car, null, 'undo: no car card again');
  assert.strictEqual(noCar(), before);
  energy.save({ ...energy.settings(), carPower: f.ids.dryer });
  await costs.run();
  assert.strictEqual(noCar(), before, 'the car is part of the home already: no total changes');
  let car = view.data('month', 0).car;
  const dryer = costs.report('2026-12-01', '2026-12-04', 'day').consumers[0];
  near(car.kWh, dryer.kWh);
  near(car.eur, dryer.poolEur);
  assert.ok(car.kWh > 0 && car.recorded && car.pooled && car.pvPct > 0 && car.batPct > 0 && car.pvPct + car.batPct <= 100);
  costs.saveSettings({ solarValue: 'zero' });
  assert.ok(view.data('month', 0).car.eur < car.eur);
  costs.saveSettings({ solarValue: 'feed' });
  await costs.run();
  assert.deepStrictEqual(costs.settings().car, { kwhPer100: 18, lPer100: 7, fuelEur: null, fuel: 'petrol' });
  assert.deepStrictEqual([car.saved, car.fuelEur], [null, null], 'no price, no comparison');
  let carHtml = (await page('/dashboards/costs')).html;
  assert.strictEqual(view.data('month', 0).pv.ev, null, 'no price per litre: no EV row');
  assert.ok(!carHtml.includes(i18n.t(i18n.household(), 'dboard.bill.pvEvHint')) && carHtml.includes(i18n.t(i18n.household(), 'dboard.bill.pvBat')));
  const noEv = view.data('month', 0).pv.total;
  assert.ok(carHtml.includes('id="b-car"') && carHtml.includes('href="/tariffs#c-car"') && !/NaN|undefined|dboard\.bill\.car[A-Z]/.test(carHtml.slice(carHtml.indexOf('<main'))));
  assert.ok(carHtml.includes(i18n.t(i18n.household(), 'dboard.bill.carShareHint')) && /Sonne direkt · .* Speicher · .* Netz/.test(carHtml), 'three sources of the charging energy');
  costs.saveSettings({ car: { fuelEur: 1.8 } });
  assert.strictEqual(costs.status().dirtyFrom, null, 'car settings recompute nothing');
  car = view.data('month', 0).car;
  near(car.km, (car.kWh / 18) * 100);
  near(car.fuelEur, (car.km / 100) * 7 * 1.8);
  near(car.saved, car.fuelEur - car.eur);
  carHtml = (await page('/dashboards/costs')).html;
  {
    const v = view.data('month', 0);
    near(v.car.evSaved, v.car.fuelEur - v.car.eurBuy);
    assert.ok(v.car.eurBuy > v.car.eur && Math.abs(v.car.evSaved - v.car.saved) > 1e-6, 'all kWh at the buy price, not the pool');
    near(v.pv.ev, v.car.evSaved); near(v.pv.total, v.pv.feed + v.pv.sun + (v.pv.bat || 0) + v.car.evSaved, 1e-6);
    near(v.pv.total - noEv, v.car.evSaved, 1e-6);
    assert.ok(carHtml.includes(i18n.t(i18n.household(), 'dboard.bill.pvEvHint')), 'EV row in the PV card');
  }
  assert.ok(!carHtml.includes('href="/tariffs#c-car"') && carHtml.includes(i18n.t(i18n.household(), 'dboard.bill.carSaved')));
  // days without a tariff are left out of cost and comparison alike
  const { carView } = require('../lib/dashboards/billing');
  const part = carView({ kWh: 100, comparedKWh: 36, eur: 5 }, { kwhPer100: 18, lPer100: 7, fuelEur: 2, fuel: 'petrol' });
  near(part.fuelEur, 28); near(part.saved, 23); near(part.km, 100 / 18 * 100);
  near(car.comparedKWh, car.kWh);
  for (const bad of [{ kwhPer100: 0 }, { kwhPer100: '18' }, { lPer100: 31 }, { fuelEur: -1 }, { fuelEur: NaN }, { fuel: 'lpg' }, { other: 1 }, [], null]) {
    assert.throws(() => costs.saveSettings({ car: bad }), /car/, JSON.stringify(bad));
  }
  const stored = JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'costs'").get().value);
  setSetting(db, 'costs', { ...stored, car: { kwhPer100: 'x', lPer100: 999, fuelEur: {}, fuel: '<b>' } });
  assert.deepStrictEqual(costs.settings().car, { kwhPer100: 18, lPer100: 7, fuelEur: null, fuel: 'petrol' });
  setSetting(db, 'costs', stored);
  const setupPage = costsPage({ costs, now: () => NOW }, 'de', new URLSearchParams(), '/tariffs');
  assert.ok(setupPage.includes('id="c-car"') && setupPage.includes('id="car-price"'));

  // user port
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => { throw new Error('dashboards never command'); } });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const cookie = (u, scopes) => ({ Cookie: `ac_user=${users.createToken(u.id, { kind: 'session', scopes }).token}` });
  const annaCookie = cookie(anna, ['read', 'control', 'view', 'account']);
  const gastCookie = cookie(gast, ['read', 'control']);
  const server = createUserServer({ dashboards: dash, billingView: view, users, panels, registry, variables, ruleStore, arbiter, runtime: {}, bus, energy, costs, log: () => {} });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const get = (path, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path, headers }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, text: d })); }).on('error', reject);
  });
  try {
    let r = await get('/dashboard?tab=costs', annaCookie);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('id="b-pv"'), 'Anna sees the PV card');
    assert.ok(r.text.includes('id="b-table"') && r.text.includes('href="/dashboard?tab=costs&amp;period=year"') && r.text.includes('id="d-back" href="/#/energy"'));
    assert.ok(!/ style="|<style|<script(?![^>]*\bsrc=)/.test(r.text), 'nothing the CSP of the user port would block');
    assert.ok(!/href="\/(recording|energy-costs|tariffs|climate|dashboards)|range=/.test(r.text), 'no admin link, no range switch');
    for (const id of Object.values(f.ids)) assert.ok(!r.text.includes(id), id);
    assert.ok((await get('/dashboard', annaCookie)).text.includes('href="/dashboard?tab=costs"'));
    assert.strictEqual((await get('/api/v1/app/dash/costs', annaCookie)).status, 404, 'page only');
    assert.strictEqual((await get('/dashboard?tab=costs')).status, 401);
    assert.ok(r.text.includes('id="b-car"') && !r.text.includes('/tariffs'), 'car card without admin link');
    energy.save({ ...energy.settings(), visibleTo: 'everyone' });
    assert.strictEqual((await get('/dashboard?tab=costs', gastCookie)).status, 403, 'DENY: guest');
    assert.ok(!(await get('/dashboard?tab=costs', gastCookie)).text.includes('id="b-pv"'), 'DENY: the guest page has no PV card');
    assert.ok(!(await get('/dashboard', gastCookie)).text.includes('tab=costs'));
    costs.saveSettings({ visibleTo: 'admins' });
    assert.strictEqual((await get('/dashboard?tab=costs', annaCookie)).status, 403, 'DENY: costs for admins only');
    costs.saveSettings({ visibleTo: 'household' });
    costs.saveTariffs({ buy: [], feed: [] });
    assert.strictEqual((await get('/dashboard?tab=costs', annaCookie)).status, 403, 'DENY: no tariff');
  } finally {
    server.closeAllConnections();
    server.close();
  }
  console.log('dashboards-billing-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
