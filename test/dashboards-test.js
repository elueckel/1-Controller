'use strict';
// Dashboards, stage 0 + 1: standing charge, data builders (flow, Sankey, money), recording opt-in, admin routes, browser module against a minimal DOM.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const i18n = require('../lib/core/i18n');
const tariff = require('../lib/history/tariff');
const { rangeData, liveFlows, rangeOf, createEnergyView, forUser, recordedSources } = require('../lib/dashboards/energy');
const { estimate, covers, createDashboardRecording } = require('../lib/dashboards/record');
const { createDashboardRoutes } = require('../lib/dashboards/routes');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { Arbiter } = require('../lib/core/arbiter');
const { getSetting } = require('../lib/core/db');
const { NOW, TARIFFS, fixture, filled } = require('./fixtures/dashboards');

const ROOT = path.join(__dirname, '..');
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} != ${b}`);

(async () => {
  // ---- standing charge: validation and pro rata
  const buy = (base, extra = {}) => ({ buy: [{ id: 'a', name: 'A', from: '2026-01-01', to: null, kind: 'fixed', ct: 30, base, ...extra }] });
  assert.deepStrictEqual(tariff.validateTariffs(buy({ eur: 12, per: 'month' })).buy[0].base, { eur: 12, per: 'month' });
  assert.throws(() => tariff.validateTariffs({ feed: buy({ eur: 1, per: 'day' }).buy }), /feed\[0\]\.base: feed-in has no base fee/);
  for (const [b, re] of [[{ eur: -1, per: 'day' }, /base\.eur/], [{ eur: 2001, per: 'year' }, /base\.eur/], [{ eur: '1', per: 'day' }, /base\.eur/], [{ eur: 1, per: 'week' }, /base\.per/], [{ eur: 1, per: 'day', x: 1 }, /base\.x: unknown key/], [5, /base: must be an object/]]) assert.throws(() => tariff.validateTariffs(buy(b)), re);
  for (const kind of [{ kind: 'spot', ct: undefined, spot: { vatPct: 19, fallbackCt: 30 } }]) {
    const b = buy({ eur: 100, per: 'year' }, kind); delete b.buy[0].ct;
    assert.ok(tariff.validateTariffs(b).buy[0].base, 'spot periods keep the base fee');
  }
  const fee = (b, y, m, d) => tariff.baseFeeCt(tariff.validateTariffs(buy(b)), { year: y, month: m, day: d });
  close(fee({ eur: 0.4, per: 'day' }, 2026, 3, 1), 40, 'per day');
  close(fee({ eur: 31, per: 'month' }, 2026, 3, 5), 100, 'month with 31 days');
  close(fee({ eur: 28, per: 'month' }, 2026, 2, 5), 100, 'February');
  close(fee({ eur: 365, per: 'year' }, 2026, 2, 5), 100, 'year');
  close(fee({ eur: 366, per: 'year' }, 2028, 2, 29), 100, 'leap year');
  assert.ok(Number.isNaN(fee({ eur: 1, per: 'day' }, 2025, 12, 31)), 'before the period');
  assert.ok(Number.isNaN(tariff.baseFeeCt(tariff.empty(), { year: 2026, month: 1, day: 1 })));

  // ---- live flow: signs, derived home, heat pump outside the home, nothing invented
  const all = { pvPower: 'p', gridPower: 'g', batteryPower: 'b', homePower: 'h' };
  let l = liveFlows({ now: { pvW: 5000, homeW: 2000, gridW: -2000, batteryW: 1000, socPct: 60 }, settings: all, consumers: [{ name: 'a', w: 5 }, { name: 'b', w: 1200 }] });
  assert.deepStrictEqual([l.pvW, l.homeW, l.importW, l.exportW, l.chargeW, l.dischargeW, l.restW, l.loads.map((x) => x.name)], [5000, 2000, 0, 2000, 1000, 0, 800, ['b']]);
  l = liveFlows({ now: { pvW: 0, gridW: 1500, batteryW: -500 }, settings: { pvPower: 'p', gridPower: 'g', batteryPower: 'b' } });
  assert.strictEqual(l.homeW, 2000, 'home derived from the balance');
  l = liveFlows({ now: { pvW: null, gridW: 1500 }, settings: { pvPower: 'p', gridPower: 'g' } });
  assert.deepStrictEqual([l.homeW, l.restW, l.pvW], [null, null, null], 'a missing source is not guessed');
  l = liveFlows({ now: { homeW: 1000, heatPumpW: 500 }, settings: { homePower: 'h' }, heatPumpInHome: false });
  assert.strictEqual(l.homeW, 1500);
  assert.deepStrictEqual(l.has, { pv: false, grid: false, battery: false });
  assert.deepStrictEqual(rangeOf('7d', NOW, 'Europe/Berlin').from, { year: 2026, month: 11, day: 28 });
  assert.deepStrictEqual(rangeOf('year', NOW, 'Europe/Berlin').from, { year: 2026, month: 1, day: 1 });

  // ---- real stack: cost report with base fee, money consistent everywhere
  const f = fixture();
  assert.deepStrictEqual(createEnergyView({ ...f, now: () => NOW }).data('today').configured, false, 'no sources: nothing but the fact');
  await filled(f);
  const report = f.costs.report('2026-12-01', '2026-12-04');
  assert.strictEqual(report.base.days, 4);
  close(report.base.eur, (12.4 / 31) * 4, 'four days of December');
  const imp = report.flows.find((r) => r.key === 'flow:import');
  const exp = report.flows.find((r) => r.key === 'flow:export');
  close(report.gridFullEur, imp.eur + report.base.eur, 'gridFullEur');
  close(report.netFullEur, imp.eur + report.base.eur - exp.eur, 'netFullEur');
  close(report.avgCtFull, (report.gridFullEur * 100) / imp.kWh, 'avgCtFull');
  close(report.avgCtWork, 30, 'avgCtWork');
  assert.strictEqual(f.costs.report('2026-12-04', '2027-01-31').base.days, 1, 'no standing charge for days to come');
  const summary = f.costs.summary('month');
  close(summary.net, summary.grid.eur - summary.feed.eur, 'net stays energy only');
  close(summary.netFullEur, summary.net + summary.base.eur, 'full = net + base');

  const view = createEnergyView({ ...f, now: () => NOW });
  for (const range of ['today', '7d', 'month', 'year']) {
    const d = view.data(range);
    assert.ok(d.configured && d.hasData && d.sankey && d.sankey.eur, `${range}: data`);
    close(d.saved, d.without - d.paid, `${range}: saved`);
    close(d.paid, d.cost.work, `${range}: the tile, the cost block and the Sankey pay the same`);
    close(d.sankey.eur.gridHome + d.sankey.eur.gridBat, d.paid, `${range}: grid source of the Sankey`);
    close(d.cost.net, d.cost.work + d.cost.base - d.cost.feed, `${range}: net`);
    assert.ok(d.selfPct >= 0 && d.selfPct <= 100 && d.autarkyPct >= 0 && d.autarkyPct <= 100);
    assert.deepStrictEqual(d.consumers.map((c) => c.name), ['Keller / Dryer']);
    assert.ok(d.rest.kWh > 0);
  }
  assert.strictEqual(view.data('today').live.socPct, 60);

  // without a tariff: kWh, no euro anywhere
  const plain = recordedSources(f.energy.settings(), f.recorder);
  const noTariff = rangeData(report, { has: plain, hasBuy: false });
  assert.deepStrictEqual([noTariff.saved, noTariff.cost, noTariff.sankey.eur, noTariff.potCt, noTariff.consumers[0].eur], [null, null, null, null, null]);
  // without recorded sources nothing is claimed (in particular not 100 % self-consumption)
  const none = rangeData(report, { has: { pv: true, grid: false, home: false }, hasBuy: true });
  assert.deepStrictEqual([none.totals.imp, none.totals.exp, none.selfPct, none.autarkyPct, none.cost, none.saved], [null, null, null, null, null, null]);

  // regression: grid charge that is not discharged yet drove the old tile negative; the sun figure ignores it
  {
    const mk = (rows, extra = {}) => ({ flows: ['import', 'export', 'home', 'pv', 'charge', 'discharge', 'pvToHome', 'batToHome', 'gridToBat', 'gridToHome'].map((k) => ({ key: `flow:${k}`, kWh: 0, eur: null, ...(rows[k] || {}) })), consumers: [], ...extra });
    const has = { pv: true, grid: true, home: true };
    const rows = { import: { kWh: 11, eur: 3.3 }, pv: { kWh: 2, eur: null }, charge: { kWh: 10 }, pvToHome: { kWh: 2, eur: 0.6 }, gridToBat: { kWh: 10, eur: 3 }, gridToHome: { kWh: 1, eur: 0.3 } };
    let x = rangeData(mk(rows), { has, hasBuy: true });
    assert.ok(x.saved < 0); close(x.sun, 0.6, 'sun'); assert.strictEqual(x.smart, null);
    const dis = { ...rows, batToHome: { kWh: 5, eur: 2, batSunEur: 0.4, batGridEur: 1.6, poolGridEur: 1 } };
    x = rangeData(mk(dis), { has, hasBuy: true, variable: true });
    close(x.sun, 1, 'sun with the solar part of the discharge'); close(x.smart, 0.6, 'smart = batGridEur - poolGridEur');
    // fixed price, nothing from the grid in the discharge: no smart tile; a real loss is still shown
    assert.strictEqual(rangeData(mk({ ...rows, batToHome: { kWh: 5, eur: 2, batSunEur: 2, batGridEur: 0, poolGridEur: 0 } }), { has, hasBuy: true }).smart, null);
    close(rangeData(mk({ ...rows, batToHome: { kWh: 5, eur: 2, batSunEur: 0, batGridEur: 2, poolGridEur: 2.2 } }), { has, hasBuy: true }).smart, -0.2, 'fixed price loss');
    // time shift of the direct grid use adds to the battery part, and stands alone without one
    const sh = (base, shiftEur, more = {}) => ({ ...base, gridToHome: { ...base.gridToHome, shiftEur }, ...more });
    const opt = { has, hasBuy: true, variable: true };
    close(rangeData(mk(sh(rows, 0.12)), opt).smart, 0.12, 'shift only');
    close(rangeData(mk(sh(dis, 0.12)), opt).smart, 0.72, 'discharge plus shift');
    close(rangeData(mk(sh(rows, -0.5)), opt).smart, -0.5, 'dear hours are a loss');
    x = rangeData(mk(sh(rows, 0.05, { pvToHome: { kWh: 0, eur: null } })), opt);
    assert.strictEqual(x.sun, null); close(x.smart, 0.05, 'no PV to home');
    assert.strictEqual(rangeData(mk(sh(rows, 1e-15)), { has, hasBuy: true }).smart, null);
    assert.strictEqual(rangeData(mk(sh(rows, 0.12)), { has, hasBuy: false }).smart, null);
    const off = forUser({ configured: true, live: {}, consumers: [], rest: null, sankey: null, sun: 1, smart: 0.6 }, { money: false });
    assert.deepStrictEqual([off.sun, off.smart], [null, null]);
  }

  // chart series: curves today, bars per day / month, no ids
  const keys = (c) => [c.series.map((s) => s.key), c.strips.map((g) => g.map((s) => s.key))];
  assert.deepStrictEqual(keys(view.chart('today')), [['pv', 'home'], [['grid'], ['battery']]], 'the charge state is not recorded by choosing the sources');
  assert.strictEqual(view.chart('today').hasSoc, false);
  // the forecast covers the whole day, also the hours before now
  const withFc = createEnergyView({ ...f, now: () => NOW, forecast: { pvHours: (start, n) => Array.from({ length: n }, () => 1) } }).chart('today');
  assert.deepStrictEqual(withFc.series.map((s) => [s.key, Boolean(s.dash)]), [['pv', false], ['forecast', true], ['home', false]]);
  assert.ok(withFc.series[1].points[0].t < withFc.nowSec && withFc.series[1].points.length >= 23);
  const dayPage = async () => { let html; await createDashboardRoutes({ ...f, now: () => NOW })({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: '/dashboards/energy', rawBody: '', json() {} }); return html.split('id="d-chart"')[1].split('</section>')[0]; };
  const noSoc = await dayPage();
  assert.ok(!noSoc.includes(i18n.t(i18n.household(), 'dboard.chart.hintSoc')) && noSoc.includes(i18n.t(i18n.household(), 'dboard.chart.noSoc')) && noSoc.includes('class="mark"'));
  f.recorder.save({ entityId: f.ids.soc, mode: 'interval', intervalS: 300, retention: 'long' });
  const today = view.chart('today');
  assert.deepStrictEqual(keys(today), [['pv', 'home'], [['grid'], ['battery', 'soc']]]);
  assert.strictEqual(today.strips[1][1].axis, 'right');
  const socPage = await dayPage();
  assert.ok(socPage.includes(i18n.t(i18n.household(), 'dboard.chart.hintSoc')) && (socPage.match(/<svg class="chart" viewBox="0 0 1100 /g) || []).length === 3);
  const bars = view.chart('7d');
  assert.deepStrictEqual(bars.series.map((s) => [s.key, s.style]), [['pv', 'bar'], ['home', 'bar'], ['import', 'bar']]);
  assert.ok(view.chart('year').series[0].points.length <= 12);

  // ---- price card: today per hour, other ranges in euro
  {
    const sum = (points) => points.reduce((a, p) => a + p.av, 0);
    const dayRows = f.costs.report('2026-12-04', '2026-12-04').flows;
    const dayKWh = (key) => dayRows.find((r) => r.key === `flow:${key}`).kWh;
    const m = view.moneyChart('today');
    assert.deepStrictEqual([m.price.map((s) => s.key), m.energy.map((s) => s.key), m.tomorrow, m.cheapest], [['avg', 'buy', 'feed'], ['gridHome', 'gridBat', 'export'], null, null]);
    for (const [key, flow] of [['gridHome', 'gridToHome'], ['gridBat', 'gridToBat'], ['export', 'export']]) {
      const s = m.energy.find((x) => x.key === key);
      assert.strictEqual(s.points.length, 12, 'one bar per hour until now');
      assert.ok(Math.abs(sum(s.points) - dayKWh(flow)) < 0.002, `hourly ${key} adds up to the day: ${sum(s.points)} != ${dayKWh(flow)}`);
    }
    close(m.avgCt, 30, 'day average');
    close(m.paidCt, 30, 'paid so far');
    const w = view.moneyChart('7d');
    for (const [key, flow] of [['paid', 'import'], ['earned', 'export']]) {
      const days = f.costs.chartData(`flow:${flow}`, '2026-11-28', '2026-12-04').points;
      assert.deepStrictEqual(w.money.find((x) => x.key === key).points.map((p) => p.av), days.map((x) => (x.kWh * x.ct) / 100), `euro per day: ${key}`);
    }
    close(w.avg[0].points[0].av, 30, 'average paid ct/kWh');
    assert.ok(view.moneyChart('year').money[0].points.length <= 12);
    assert.deepStrictEqual(createEnergyView({ ...fixture(), now: () => NOW }).moneyChart('today'), { hasTariff: false });
    // tomorrow only from real exchange prices, never from the fallback
    const s = await filled(fixture());
    s.costs.saveTariffs({ buy: [{ id: 's', name: 'Spot', from: '2026-01-01', to: null, kind: 'spot', spot: { vatPct: 19, fallbackCt: 30 } }], feed: TARIFFS.feed });
    const spotView = createEnergyView({ ...s, now: () => NOW });
    assert.strictEqual(spotView.moneyChart('today').tomorrow, null, 'fallback prices are not tomorrow\'s prices');
    const t0 = s.costs.slotPrices('2026-12-05').t0;
    const add = s.db.prepare('INSERT INTO price_slot (t, ct, imp) VALUES (?, ?, NULL)');
    for (let k = 0; k < 96; k += 1) add.run(t0 + k * 900, k < 48 ? 5 : 10);
    assert.strictEqual(spotView.moneyChart('today').tomorrow.series[0].points.length, 96);
    // days with 23 and 25 hours
    for (const [at, hours] of [[Date.UTC(2026, 2, 29, 21, 59), 23], [Date.UTC(2026, 9, 25, 22, 59), 25]]) {
      const day = createEnergyView({ ...f, now: () => at, costs: { ...f.costs, chartData: () => ({ points: [{ t: at / 1000 - 3600, kWh: 1, ct: 30 }] }) } }).moneyChart('today');
      assert.strictEqual(day.energy[0].points.length, hours);
    }
    let html;
    await createDashboardRoutes({ ...f, now: () => NOW })({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: '/dashboards/energy', rawBody: '', json() {} });
    const card = html.split('id="d-money"')[1].split('</section>')[0];
    assert.ok(/^[^>]* hidden>/.test(card) && card.includes('ct/kWh') && card.includes('aria-live') && !card.includes(i18n.t(i18n.household(), 'dboard.money.tomorrow')) && !/NaN|undefined|dboard\./.test(card));
  }

  // ---- price card of a picked day
  {
    const page = async (query) => { let html; await createDashboardRoutes({ ...f, now: () => NOW })({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: '/dashboards/energy', params: new URLSearchParams(query), rawBody: '', json() {} }); return html; };
    const cardOf = (html) => html.split('id="d-money"')[1].split('</section>')[0];
    const lang = i18n.household();
    // bad, future and too old values are today, hidden as without a day, and never echoed
    for (const bad of ['2026-02-30', '2026-12-05', '2025-10-29', 'x"><b>zz', '2026-12-3', '']) {
      assert.deepStrictEqual([view.moneyChart('today', bad).day, view.moneyChart('today', bad).date], [null, '2026-12-04'], bad);
      const html = await page({ range: 'today', day: bad });
      assert.ok(/^[^>]* hidden>/.test(cardOf(html)) && (!bad || !html.includes(bad)), `ignored: ${bad}`);
    }
    assert.strictEqual(view.moneyChart('today', '2025-10-30').day, '2025-10-30', '400 days back is the limit');
    assert.strictEqual(view.moneyChart('today', '2025-10-30').prev, null);
    // today by name: open, still "now"
    const own = view.moneyChart('today', '2026-12-04');
    assert.deepStrictEqual([own.day, own.past, own.next], ['2026-12-04', false, null]);
    // a past day has its own prices and slots
    const p = await filled(fixture());
    p.costs.saveTariffs({ buy: [{ id: 'o', name: 'Alt', from: '2026-01-01', to: '2026-12-03', kind: 'fixed', ct: 20 }, { id: 'n', name: 'Neu', from: '2026-12-03', to: null, kind: 'fixed', ct: 40 }], feed: TARIFFS.feed });
    const pv = createEnergyView({ ...p, now: () => NOW });
    const old = pv.moneyChart('today', '2026-12-02');
    assert.deepStrictEqual([old.date, old.past, old.prev, old.next, old.tomorrow, old.avgCt, old.paidCt, pv.moneyChart('today').avgCt], ['2026-12-02', true, '2026-12-01', '2026-12-03', null, 20, 20, 40]);
    assert.strictEqual(old.fromSec, p.costs.slotPrices('2026-12-02').t0);
    const dayKWh = p.costs.report('2026-12-02', '2026-12-02').flows.find((r) => r.key === 'flow:gridToHome').kWh;
    const bars = old.energy.find((s) => s.key === 'gridHome').points;
    assert.ok(bars.length === 24 && dayKWh > 0 && Math.abs(bars.reduce((a, x) => a + x.av, 0) - dayKWh) < 0.002, 'the whole past day');
    // the split relies on this: a missing stored slot does not shift a series
    p.db.prepare("DELETE FROM energy_slot WHERE t = ? AND series_id = (SELECT id FROM energy_series WHERE key = 'flow:pv')").run(old.fromSec + 900);
    assert.deepStrictEqual(p.costs.chartData('flow:pv', '2026-12-02', '2026-12-02').points.map((x) => x.t), p.costs.chartData('flow:import', '2026-12-02', '2026-12-02').points.map((x) => x.t));

    const html = await page({ range: 'today', day: '2026-12-02' });
    const card = cardOf(html);
    assert.ok(!/^[^>]* hidden>/.test(card) && card.includes('02.12.2026') && card.includes('<svg') && !card.includes('class="mark"'), 'open, dated, no now mark');
    assert.ok(card.includes('day=2026-12-01#d-money') && card.includes('day=2026-12-03#d-money') && card.includes('href="?range=today#d-money"'));
    assert.ok(!card.includes(i18n.t(lang, 'dboard.money.today')) && !card.includes(i18n.t(lang, 'dboard.money.paid', { ct: '30' })) && !/NaN|undefined|dboard\./.test(card));
    // 7 days and month lead to a day, the year does not
    assert.ok(cardOf(await page({ range: '7d' })).includes('data-href="?range=today&amp;day=2026-12-02#d-money"'));
    assert.ok(!cardOf(await page({ range: 'year', day: '2026-12-02' })).includes('data-href'));
    assert.ok(/^[^>]* hidden>/.test(cardOf(await page({ range: 'month', day: '2026-12-02' }))), 'day counts only on today');
  }

  // user redaction (the routes of the user port are in dashboards-user-test)
  const u = forUser(view.data('today'), { money: false, guest: false });
  assert.deepStrictEqual([u.money, u.saved, u.cost, u.sankey.eur, u.consumers[0].eur, u.consumers[0].id], [false, null, null, null, null, undefined]);

  // ---- Sankey and flow geometry
  const model = await import('../lib/web/admin-static/dashboards-model.mjs');
  const d = view.data('month');
  for (const links of [d.sankey.kwh, d.sankey.eur]) {
    const s = model.sankeyLayout(links, [{ name: 'x', value: 0.1 }]);
    close(s.sources.reduce((a, n) => a + n.v, 0), s.targets.reduce((a, n) => a + n.v, 0), 'left = right');
    close(s.parts.reduce((a, n) => a + n.v, 0), s.targets[0].v, 'the third column adds up to the house');
  }
  const loads = model.splitLoads([{ name: 's', w: 100 }, { name: 'B', w: 2500 }, { name: 'A', w: 1000 }, ...Array.from({ length: 8 }, (_, i) => ({ name: `n${i}`, w: 30 }))], 200);
  assert.deepStrictEqual(loads.left.map((x) => x.name), ['B', 'A'], 'from 1 kW left, by power');
  assert.strictEqual(loads.right.length, 7);
  assert.ok(loads.right[6].rest && loads.right[6].w === 200 + 3 * 30, 'the smallest are merged into the rest, which is last');
  const quiet = model.flowLayout({ has: { pv: true, grid: true, battery: true }, pvW: 0, homeW: 500, importW: 500, exportW: 5, chargeW: 0, dischargeW: 0, loads: [], restW: 500 });
  assert.ok(!quiet.selling && quiet.importing, 'sensor noise is not a sale');
  const wide = { has: {}, loads: [{ name: 'h', w: 2000, heat: true }, { name: 's', w: 100 }], restW: 0 };
  assert.deepStrictEqual(model.flowLayout(wide).links.map((x) => x.kind), ['heat', 'house']);
  const slim = model.flowLayout(wide, { narrow: true });
  assert.deepStrictEqual([slim.links, slim.loads.map((x) => x.dir)], [[], [-1, 1]]);
  assert.ok(model.strokeOf(3000).glow > model.strokeOf(300).glow);
  // battery level with the house at 9 o'clock; big consumers above and below it, no node or line through it or its figure
  const full = model.flowLayout({ has: { battery: true }, chargeW: 800, dischargeW: 0, restW: 0, loads: Array.from({ length: 5 }, (_, i) => ({ name: `b${i}`, w: 3000 - i })) });
  assert.strictEqual(full.links.find((x) => x.kind === 'bat').d, 'M388 270 L334 270');
  assert.ok(full.loads.every((n) => n.dir === -1 && (n.y + n.r < 216 || n.y - n.r > 352)) && full.loads.some((n) => n.y < 270) && full.loads.some((n) => n.y > 270));
  const ys = full.loads.map((n) => n.y).sort((a, b) => a - b);
  assert.ok(ys.every((y, i) => !i || y - ys[i - 1] >= 68), 'nodes do not touch');
  assert.ok(full.top < 0 && full.bigTitleY < ys[0] - 30 && full.top < full.bigTitleY);
  for (const l of full.links.filter((x) => x.kind === 'house')) {
    const p = l.d.match(/-?[\d.]+/g).map(Number);
    for (let u = 0; u <= 1; u += 0.02) {
      const at = (k) => (1 - u) ** 3 * p[k] + 3 * (1 - u) ** 2 * u * p[k + 2] + 3 * (1 - u) * u * u * p[k + 4] + u ** 3 * p[k + 6];
      assert.ok(Math.hypot(at(0) - 280, at(1) - 270) > 58 && !(Math.abs(at(0) - 280) < 40 && at(1) > 320 && at(1) < 356), l.d);
    }
  }

  // ---- recording opt-in
  close(estimate('interval', 60, 'long'), 1440 * 30 * 25 / 1e6 + 24 * 730 * 60 / 1e6 + 365 * 60 / 1e6, 'estimate 60 s long');
  assert.ok(estimate('on-change', 60, 'standard') < 0.3);
  assert.ok(covers('long', 'standard') && !covers('standard', 'long') && covers('all', 'long'));
  const g = fixture();
  g.energy.save({ pvPower: g.ids.pv });
  const rec = createDashboardRecording(g);
  const en = rec.needs('energy').items;
  assert.deepStrictEqual(en.map((i) => [i.entityId, i.recorded, i.retention]), [[g.ids.pv, true, 'long']]);
  const cl = Object.fromEntries(rec.needs('climate').items.map((i) => [i.entityId, i.retention]));
  assert.deepStrictEqual([cl[g.ids.wall], cl[g.ids.heating], cl[g.ids.valve]], ['standard', 'standard', 'standard']);
  const we = Object.fromEntries(rec.needs('weather').items.map((i) => [i.entityId, i.retention]));
  assert.deepStrictEqual([we[g.ids.outdoor], we[g.ids.windDir]], ['long', 'long']);
  close(estimate('interval', 60, 'tier6m'), 1440 * 30 * 25 / 1e6 + 24 * 210 * 60 / 1e6 + 365 * 60 / 1e6, 'estimate 60 s tier6m');
  assert.ok(covers('tier6m', 'tier1m') && covers('long', 'tier6m') && !covers('standard', 'tier1m') && !covers('tier6m', 'long'));
  // a stored history keeps its longer retention in the offer and may be sent back; a new tier is accepted
  const k = fixture();
  k.history.set(k.ids.wall, 'raw30');
  const kr = createDashboardRecording(k);
  assert.strictEqual(kr.needs('climate').items.find((i) => i.entityId === k.ids.wall).retention, 'raw30');
  kr.activate('climate', { confirm: true, items: [{ entityId: k.ids.wall, retention: 'raw30' }, { entityId: k.ids.heating, retention: 'tier6m' }] });
  assert.deepStrictEqual([k.recorded.get(k.ids.wall).retention, k.recorded.get(k.ids.heating).retention], ['raw30', 'tier6m']);
  const before = g.saves.length;
  assert.throws(() => rec.activate('climate', { items: [{ entityId: g.ids.wall }] }), /confirm/);
  assert.throws(() => rec.activate('climate', { confirm: true, items: [{ entityId: g.ids.pv }] }), /not a value of this dashboard/);
  assert.throws(() => rec.activate('climate', { confirm: true, items: [{ entityId: g.ids.wall }, { entityId: g.ids.heating, retention: 'raw3' }] }), /unknown retention/);
  assert.throws(() => rec.activate('climate', { confirm: true, items: [{ entityId: g.ids.wall, mode: 'interval' }] }), /entityId, retention/);
  assert.strictEqual(g.saves.length, before, 'a rejected request records nothing');
  g.history.set(g.ids.wall, 'all'); // stored history that was kept forever
  assert.deepStrictEqual(rec.activate('climate', { confirm: true, items: [{ entityId: g.ids.wall, retention: 'lean' }, { entityId: g.ids.heating }] }).added, [g.ids.wall, g.ids.heating]);
  assert.strictEqual(g.recorded.get(g.ids.wall).retention, 'all', 'a stored retention is never shortened');
  assert.strictEqual(g.recorded.get(g.ids.heating).retention, 'standard');
  assert.deepStrictEqual(rec.activate('energy', { confirm: true, items: [{ entityId: g.ids.pv, retention: 'lean' }] }).added, [], 'already recorded: untouched');
  assert.strictEqual(g.recorded.get(g.ids.pv).retention, 'long');
  assert.deepStrictEqual(getSetting(g.db, 'dashboards', null).added, { climate: [g.ids.wall, g.ids.heating] });
  g.registry.sync('reports', [{ deviceId: 'r', channelIndex: 0, field: 'x', capability: 'valve', name: 'Report', room: '', value: 1 }]);
  assert.ok(!rec.needs('climate').items.some((i) => i.entityId.startsWith('reports')), 'report values are never offered');

  // ---- admin routes
  i18n.init(f.db);
  const routes = createDashboardRoutes({ ...f, now: () => NOW });
  const call = async (method, url, body) => {
    let out; let html;
    const res = { writeHead() {}, end(t) { html = t; } };
    const handled = await routes({ method }, res, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: body === undefined ? '' : JSON.stringify(body), json: (o, status = 200) => { out = { status, o }; } });
    return { handled, out, html };
  };
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const p = await call('GET', '/dashboards');
    assert.ok(p.html.includes(`lang="${lang}"`) && p.html.includes('src="/static/dashboards.mjs"') && !/<script(?![^>]*\bsrc=)/.test(p.html));
    assert.ok(p.html.includes('id="d-kpis"') && p.html.includes('<svg class="chart"') && p.html.includes('id="d-dlg"'));
    for (const tab of ['climate']) {
      const s = await call('GET', `/dashboards/${tab}`);
      assert.ok(s.html.includes('id="d-climate"') && s.html.includes(`href="${tab === 'climate' ? '/climate' : '/ecowitt'}"`) && !s.html.includes('id="d-kpis"'), `${tab} ${lang}: climate tab`);
    }
  }
  i18n.setHousehold('de');
  const empty = createDashboardRoutes({ ...fixture(), now: () => NOW });
  let page;
  await empty({ method: 'GET' }, { writeHead() {}, end(t) { page = t; } }, { url: '/dashboards/energy', rawBody: '', json() {} });
  assert.ok(page.includes('href="/recording#energy-screen"') && !page.includes('id="d-kpis"'), 'no sources: next step instead of numbers');
  assert.strictEqual((await call('GET', '/dashboards/nope')).handled, false);
  assert.strictEqual((await call('POST', '/dashboards')).handled, false);
  assert.strictEqual((await call('GET', '/api/v1/dashboards/energy/live?range=bogus')).out.o.range, 'today');
  assert.strictEqual((await call('GET', '/api/v1/dashboards/nope/recording')).handled, false);
  assert.strictEqual((await call('POST', '/api/v1/dashboards/energy/recording', { confirm: false, items: [] })).out.status, 400);
  assert.strictEqual((await call('DELETE', '/api/v1/dashboards/energy/recording')).handled, false);

  // DENY: the real admin server with the password on
  const auth = createAuth({ db: f.db });
  const arbiter = new Arbiter({ db: f.db, bus: f.bus, registry: f.registry, send: async () => { throw new Error('dashboards never command'); } });
  const admin = createAdminServer({ registry: f.registry, bus: f.bus, getStatus: () => ({ version: 't', timeZone: 'Europe/Berlin', hm: { connected: false }, entities: 0, users: 0, climateLive: false }), arbiter, auth, captureFile: null, userPort: 8821, rawRoutes: [], routes: [routes] });
  await new Promise((ok) => admin.listen(0, '127.0.0.1', ok));
  const reqA = (m, p, b) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: admin.address().port, method: m, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    q.on('error', reject); q.end(b);
  });
  assert.strictEqual(await reqA('GET', '/dashboards'), 200);
  await reqA('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await reqA('POST', '/api/v1/auth/confirm', '{}');
  for (const [m, p, b] of [['GET', '/api/v1/dashboards/energy/live'], ['GET', '/api/v1/dashboards/energy/recording'], ['POST', '/api/v1/dashboards/weather/recording', '{"confirm":true,"items":[]}']]) assert.strictEqual(await reqA(m, p, b), 401, `${m} ${p}`);
  assert.notStrictEqual(await reqA('GET', '/api/v1/dashboards/energy/live'), 200);
  admin.close();

  // ---- the browser module against a minimal DOM, talking to the real routes
  await browser({ routes, call });

  // ---- static guard: the dashboards only read
  for (const file of [...fs.readdirSync(path.join(ROOT, 'lib/dashboards')).map((n) => `lib/dashboards/${n}`), 'lib/web/admin-static/dashboards.mjs', 'lib/web/admin-static/dashboards-model.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    assert.ok(!/arbiter|\.send\(|\.command\(|innerHTML/i.test(src), `${file}: no device write path, no innerHTML`);
  }
  console.log('dashboards-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });

// Minimal DOM: just what dashboards.mjs and ui.mjs touch.
class Node_ {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.style = {}; this.dataset = {}; this.listeners = {}; this.hidden = false; this.disabled = false; this.checked = false; this.value = ''; this.open = false; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'disabled') this.disabled = true; if (k === 'class') this.className = String(v); }
  append(...kids) { for (const k of kids) this.children.push(typeof k === 'string' ? { text: k } : k); }
  replaceChildren(...kids) { this.children = []; this.append(...kids.filter((k) => k !== null && k !== undefined)); }
  replaceWith() {}
  addEventListener(type, fn) { this.listeners[type] = fn; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  set textContent(v) { this.children = [{ text: String(v) }]; }
  get textContent() { return this.children.map((c) => (c.text !== undefined ? c.text : c.textContent)).join(''); }
  all(pred, out = []) { for (const c of this.children) { if (c.text !== undefined) continue; if (pred(c)) out.push(c); c.all(pred, out); } return out; }
}

async function browser({ routes }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-dashdom-'));
  const app = `${pathToFileURL(path.join(ROOT, 'lib/web/app')).href}/`;
  for (const n of ['dashboards.mjs', 'dashboards-model.mjs', 'compass.mjs']) fs.copyFileSync(path.join(ROOT, 'lib/web/admin-static', n), path.join(dir, n));
  fs.writeFileSync(path.join(dir, 'ui.mjs'), fs.readFileSync(path.join(ROOT, 'lib/web/admin-static/ui.mjs'), 'utf8').replace(/(['`])\/app\//g, `$1${app}`));
  const posts = [];
  const realFetch = global.fetch;
  const realInterval = global.setInterval;
  let ids;
  const mount = (names, body = {}) => {
    ids = Object.fromEntries(names.map((n) => [`#${n}`, new Node_('div')]));
    global.document = { documentElement: { lang: 'de' }, visibilityState: 'visible', body: { dataset: body }, createElement: (t) => new Node_(t), createElementNS: (ns, t) => new Node_(t), createTextNode: (t) => ({ text: t }), querySelector: (s) => ids[s] || null, addEventListener() {} };
  };
  global.location = { search: '?range=month', href: 'http://x/dashboards', reload() { throw new Error('reload'); } };
  global.setInterval = () => 0;
  global.fetch = async (url, opts = {}) => {
    let out = { status: 404, o: {} };
    if (opts.method === 'POST') posts.push([url, JSON.parse(opts.body)]);
    await routes({ method: opts.method || 'GET' }, null, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: opts.body || '', json: (o, status = 200) => { out = { status, o: JSON.parse(JSON.stringify(o)) }; } });
    return { ok: out.status < 300, status: out.status, json: async () => out.o };
  };
  try {
    const full = ['d-kpis', 'd-flowbar', 'd-flowbox', 'd-flowtext', 'd-costbox', 'd-rank', 'd-stamp', 'msg', 'd-rectext', 'd-recopen', 'd-cancel', 'd-confirm', 'd-dlg', 'd-dlgrows', 'd-dlgsum'];
    mount(full);
    await import(pathToFileURL(path.join(dir, 'dashboards.mjs')).href);
    const text = (n) => ids[`#${n}`].textContent;
    assert.ok(text('d-kpis').includes(i18n.t('de', 'dboard.kpi.saved')) && text('d-kpis').includes('€'), 'tiles: the saving first');
    assert.ok(ids['#d-kpis'].children[0].className.includes('dhero'));
    assert.ok(ids['#d-flowbox'].all((n) => n.tag === 'svg').length === 1, 'live flow drawn');
    assert.ok(text('d-flowbox').includes('Dryer'));
    assert.ok(text('d-costbox').includes(i18n.t('de', 'dboard.costs.base')) && text('d-rank').includes('Keller / Dryer'));
    assert.ok(!/NaN|undefined|null|dboard\./.test(text('d-kpis') + text('d-flowbox') + text('d-costbox') + text('d-rank') + text('d-flowtext')), 'no placeholder leaks');
    // Sankey, in kWh and in euro
    const press = (key) => ids['#d-flowbar'].all((n) => n.tag === 'button' && n.attrs['data-key'] === key)[0].listeners.click();
    press('sankey');
    assert.ok(text('d-flowbox').includes('kWh') && !text('d-flowbox').includes('€'));
    press('eur');
    assert.ok(text('d-flowbox').includes('€') && text('d-flowtext').includes('gespart'));
    assert.ok(!/NaN|undefined|dboard\./.test(text('d-flowbox') + text('d-flowtext')));
    // recording: nothing is posted before the confirm button
    assert.ok(text('d-rectext').includes('Werten'));
    ids['#d-recopen'].listeners.click();
    assert.ok(ids['#d-dlg'].open && posts.length === 0);
    const boxes = ids['#d-dlgrows'].all((n) => n.tag === 'input' && !n.disabled);
    assert.ok(boxes.length >= 5 && text('d-dlgsum').includes('MB'));
    for (const s of ids['#d-dlgrows'].all((n) => n.tag === 'select' && !n.disabled)) assert.ok(['long', 'standard'].includes(s.value));
    ids['#d-cancel'].listeners.click();
    assert.ok(!ids['#d-dlg'].open && posts.length === 0, 'cancel switches nothing on');
    ids['#d-recopen'].listeners.click();
    await ids['#d-confirm'].listeners.click();
    assert.deepStrictEqual(posts.map((p) => p[0]), ['/api/v1/dashboards/climate/recording', '/api/v1/dashboards/weather/recording']);
    assert.ok(posts.every((p) => p[1].confirm === true) && text('msg').includes('eingeschaltet'));

    // read-only user page: no recording calls, no link to an admin page, works without a cost card and consumers
    posts.length = 0;
    mount(['d-kpis', 'd-flowbar', 'd-flowbox', 'd-flowtext', 'd-stamp', 'msg'], { api: '/api/v1/dashboards/energy/live', readonly: '1' });
    await import(`${pathToFileURL(path.join(dir, 'dashboards.mjs')).href}?ro`);
    assert.ok(ids['#d-kpis'].children.length === 7 && posts.length === 0);
    assert.strictEqual(ids['#d-kpis'].all((n) => n.tag === 'a').length, 0);

    // phone width: the consumers are a list below the picture
    mount(['d-kpis', 'd-flowbar', 'd-flowbox', 'd-flowtext', 'd-stamp', 'msg'], { api: '/api/v1/dashboards/energy/live', readonly: '1' });
    global.matchMedia = () => ({ matches: true, addEventListener() {} });
    await import(`${pathToFileURL(path.join(dir, 'dashboards.mjs')).href}?narrow`);
    const [pic] = ids['#d-flowbox'].all((n) => n.tag === 'svg');
    assert.strictEqual(pic.attrs.class, 'dsvg dnarrow');
    assert.ok(!pic.textContent.includes('Dryer'));
    assert.ok(ids['#d-flowbox'].all((n) => n.className === 'dloads')[0].textContent.includes('Dryer'));
  } finally {
    global.fetch = realFetch;
    global.setInterval = realInterval;
    delete global.document;
    delete global.location;
    delete global.matchMedia;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
