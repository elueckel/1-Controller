'use strict';
// Energy costs P1: model A (PV / battery / grid), real cost with the solar share, benefit with its decomposition, balance check,
// heat pump switch, chart data and the admin detail chart, app view-model. Fake recorder, in-memory db, fixed clock.
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { createCosts } = require('../lib/history/costs');
const { createCostsRoutes } = require('../lib/history/costsRoutes');
const flows = require('../lib/history/flows');

const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} ${a} != ${b}`);

// ---- pure model A: identities per slot
{
  const m = flows.modelA({ P: 750, I: 0, X: 125, C: 125, D: 0, H: 500 });
  close(m.pvToHome, 500); close(m.pvToBat, 125); close(m.gridToHome, 0); close(m.g, 0); close(m.r, 0);
  assert.strictEqual(flows.unbalanced(m, 750), false);
  // night: the battery serves the house first, the grid the rest
  const n = flows.modelA({ P: 0, I: 100, X: 0, C: 0, D: 300, H: 400 });
  close(n.batToHome, 300); close(n.gridToHome, 100); close(n.g, 0.25);
  // grid charging is a cost of the battery, not of the house
  const c = flows.modelA({ P: 0, I: 500, X: 0, C: 200, D: 0, H: 300 });
  close(c.gridToBat, 200); close(c.gridToHome, 300); close(c.g, 1);
  // PV that cannot be used in the house or the battery is fed in: P = pvToHome + pvToBat + X
  const f = flows.modelA({ P: 1000, I: 0, X: 600, C: 100, D: 0, H: 300 });
  close(f.pvToHome + f.pvToBat + 600, 1000);
  // derived home from the balance; a wrong sign shows up as a balance residual
  close(flows.modelA({ P: 1000, I: 0, X: 600, C: 100 }).H, 300);
  assert.strictEqual(flows.unbalanced(flows.modelA({ P: 1000, I: 0, X: 0, C: 0, D: 0, H: 100 }), 1000), true);
  assert.strictEqual(flows.Q.BALANCE, 64);
}

(async () => {
  const TZ = 'Europe/Berlin';
  const NOW = Date.UTC(2026, 11, 4, 11, 0); // 2026-12-04 12:00 local
  const DAY4 = Date.UTC(2026, 11, 3, 23) / 1000;
  const db = openDb(':memory:');
  const registry = new Registry({ db, bus: new EventEmitter() });
  registry.sync('shelly', [{ deviceId: 'dryer', channelIndex: 0, field: 'power', capability: 'power', name: 'Dryer', room: 'Cellar', unit: 'W', value: 0 }]);
  registry.sync('sigenergy', ['pvPower', 'gridPower', 'homePower', 'batteryPower'].map((field) => ({ deviceId: 'plant', channelIndex: 0, field, capability: 'power', name: field, room: '', unit: 'W', value: 0 })));
  registry.sync('sigencloud', [{ deviceId: 'cloud', channelIndex: 0, field: 'heatPumpPower', capability: 'power', name: 'Heat pump', room: '', unit: 'W', value: 0 }]);
  const idOf = (c, d, f) => registry.idFor(c, d, 0, f);
  const ids = { pv: idOf('sigenergy', 'plant', 'pvPower'), grid: idOf('sigenergy', 'plant', 'gridPower'), home: idOf('sigenergy', 'plant', 'homePower'), bat: idOf('sigenergy', 'plant', 'batteryPower'), dryer: idOf('shelly', 'dryer', 'power'), hp: idOf('sigencloud', 'cloud', 'heatPumpPower') };
  // pv 3 kW, home 2 kW, battery charges 500 W, so 500 W go to the grid: P + I + D - X - C - H = 0
  const watts = { pv: 3000, grid: -500, home: 2000, bat: 500, dryer: 1000, hp: 500 };
  const byId = new Map(Object.entries(ids).map(([k, v]) => [v, k]));
  const recorded = new Set();
  const recorder = {
    state: 'ok',
    get: (e) => (recorded.has(e) ? { mode: 'interval', intervalS: 60, retention: 'long' } : null),
    save: (o) => recorded.add(o.entityId),
    series: () => [...recorded].map((entityId) => ({ entityId, firstSeen: DAY4 * 1000 })),
    range(e, from, to, res) {
      const out = [];
      const w = watts[byId.get(e)];
      if (res === 'raw') for (let t = Math.max(from, DAY4); t <= Math.min(to, NOW / 1000); t += 60) out.push({ t, av: w, mn: w, mx: w, n: 1, fv: w, lv: w });
      return out;
    },
  };
  for (const k of ['pv', 'grid', 'home', 'bat']) recorded.add(ids[k]);
  const es = { pvPower: ids.pv, gridPower: ids.grid, homePower: ids.home, batteryPower: ids.bat, heatPumpPower: ids.hp, pvEnergy: null, homeEnergy: null, gridImportEnergy: null, gridExportEnergy: null };
  let clock = NOW; // moves on a minute per rebuild (rebuilds are limited to one per minute); the slots stay the same (11:45 is the last settled one)
  const costs = createCosts({ db, recorder, registry, energy: { settings: () => es }, getTimeZone: () => TZ, now: () => clock });
  costs.saveSettings({ consumers: [{ id: ids.dryer }] });
  costs.saveTariffs({ buy: [{ id: 'b', name: 'Buy', from: '2026-12-01', to: null, kind: 'fixed', ct: 30 }], feed: [{ id: 'f', name: 'Feed', from: '2026-12-01', to: null, kind: 'fixed', ct: 8 }] });
  await costs.run();

  // slots up to 11:45 = 11.75 h. P 35.25, H 23.5, X = C = 5.875 kWh
  let rep = costs.report('2026-12-04', '2026-12-04');
  const fl = (k) => rep.flows.find((x) => x.key === `flow:${k}`);
  close(fl('pv').kWh, 35.25); close(fl('charge').kWh, 5.875); close(fl('discharge').kWh, 0);
  close(fl('pvToHome').kWh, 23.5); close(fl('gridToHome').kWh, 0); close(fl('gridToBat').kWh, 0);
  // benefit R - K + E = 23.5 kWh * 30 ct + 5.875 kWh * 8 ct, decomposed into direct, battery, feed-in, nothing left over
  const b = rep.benefit;
  close(b.eur, 7.05 + 0.47); close(b.direct, 7.05); close(b.battery, 0); close(b.feed, 0.47); close(b.residual, 0);
  assert.strictEqual(b.balance, false);
  // the dryer (11.75 kWh): cost at the price 3.525 EUR, real cost = lost feed-in 11.75 * 8 ct (no grid share)
  const dr = rep.consumers[0];
  close(dr.eur, 3.525); close(dr.realEur, 0.94);
  close(fl('home').realEur, 23.5 * 0.08);

  // the app summary carries the solar benefit, the real cost and no entity id
  const s = costs.summary('today');
  close(s.solar.eur, 7.52);
  close(s.consumers[0].realEur, 0.94);
  const blob = JSON.stringify([s, costs.detail(s.consumers[0].handle, 'month')]);
  for (const e of registry.list()) assert.ok(!blob.includes(e.id), 'no entity id in the app payloads');
  close(costs.detail(s.consumers[0].handle, 'month').total.realEur, 0.94);

  // battery serving the house at night, grid charging: discharge counts at the buy price, grid charging as cost
  watts.pv = 0; watts.grid = 1500; watts.home = 1000; watts.bat = -500; // I 1500 + D 500 - H 1000 - C 0 = 1000 off -> unbalanced on purpose
  clock += 61000; costs.rebuild('2026-12-04');
  await costs.run();
  rep = costs.report('2026-12-04', '2026-12-04');
  assert.strictEqual(rep.benefit.balance, true, 'a day that does not add up is flagged');
  assert.ok(rep.flows.find((x) => x.key === 'flow:pvToHome') === undefined || rep.flows.find((x) => x.key === 'flow:pvToHome').kWh === 0);
  watts.grid = 500; // balance again: 500 + 500 - 1000 = 0, the battery discharges 500 W into the house
  const nowCosts = costs;
  clock += 61000; nowCosts.rebuild('2026-12-04');
  await nowCosts.run();
  rep = nowCosts.report('2026-12-04', '2026-12-04');
  assert.strictEqual(rep.benefit.balance, false);
  const dis = rep.flows.find((x) => x.key === 'flow:batToHome');
  close(dis.kWh, 5.875); close(dis.eur, 5.875 * 0.3);
  close(rep.benefit.battery, 5.875 * 0.3);
  close(rep.benefit.eur, rep.benefit.direct + rep.benefit.battery + rep.benefit.feed, 'identity R - K + E');
  // back to the first scenario
  watts.pv = 3000; watts.grid = -500; watts.home = 2000; watts.bat = 500;
  clock += 61000; nowCosts.rebuild('2026-12-04'); await nowCosts.run();

  // heat pump: default "included in the home power" adds nothing; "separate" adds it to the home, and the owner switch is validated
  assert.strictEqual(nowCosts.settings().heatPumpInHome, true);
  assert.deepStrictEqual(nowCosts.status().heatPump, { configured: true, inHome: true });
  close(nowCosts.report('2026-12-04', '2026-12-04').flows.find((x) => x.key === 'flow:home').kWh, 23.5);
  assert.throws(() => nowCosts.saveSettings({ heatPumpInHome: 'no' }), /true or false/);
  recorded.add(ids.hp);
  nowCosts.saveSettings({ heatPumpInHome: false });
  assert.ok(nowCosts.status().dirtyFrom !== null, 'the switch recomputes the past');
  await nowCosts.run();
  rep = nowCosts.report('2026-12-04', '2026-12-04');
  close(rep.flows.find((x) => x.key === 'flow:home').kWh, 23.5 + 5.875);
  nowCosts.saveSettings({ heatPumpInHome: true });
  await nowCosts.run();
  close(nowCosts.report('2026-12-04', '2026-12-04').flows.find((x) => x.key === 'flow:home').kWh, 23.5);

  // chart data: one day = 15-minute slots with the price of the slot, several days = one point per day; unknown keys are refused
  const day = nowCosts.chartData(`c:${ids.dryer}`, '2026-12-04', '2026-12-04');
  assert.strictEqual(day.mode, 'slots'); assert.strictEqual(day.points.length, 96); assert.strictEqual(day.points[0].ct, 30);
  close(day.points[0].kWh, 0.25);
  const days = nowCosts.chartData('flow:export', '2026-12-01', '2026-12-04');
  assert.strictEqual(days.mode, 'days'); close(days.points[days.points.length - 1].ct, 8);
  assert.strictEqual(nowCosts.chartData('flow:nope', '2026-12-04', '2026-12-04'), null);
  assert.strictEqual(nowCosts.chartData(`c:${ids.pv}`, '2026-12-04', '2026-12-04'), null, 'only chosen consumers');

  // admin detail chart (server rendered, price line on the right axis), de and en; no tariff data, no chart
  const routes = createCostsRoutes({ costs: nowCosts });
  const page = async (url) => { let html; await routes({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: '', json() {} }); return html; };
  const h = await page(`/energy-costs?detail=${encodeURIComponent(`c:${ids.dryer}`)}&from=2026-12-04&to=2026-12-04`);
  assert.ok(h.includes('id="c-detail"') && h.includes('<svg'), 'chart rendered');
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(h), 'no inline script');
  assert.ok((await page('/energy-costs?detail=flow%3Anope&from=2026-12-04&to=2026-12-04')).includes('id="c-detail"'), 'unknown series: a message, no crash');
  assert.ok(!(await page('/energy-costs')).includes('id="c-detail"'));
  assert.ok((await page('/energy-costs')).includes('id="c-hp"'), 'heat pump switch shown when a heat pump is configured');

  // app view-model: solar row, balance note, real cost line (euro format from the catalogue)
  const vm = await import(pathToFileURL(path.join(__dirname, '../lib/web/app/vm.mjs')).href);
  const i18n = await import(pathToFileURL(path.join(__dirname, '../lib/web/app/i18n.mjs')).href);
  const cats = { de: require('../lib/core/i18n').readModuleJson('i18n-de.mjs'), en: require('../lib/core/i18n').readModuleJson('i18n-en.mjs') };
  i18n.setMessages('en', cats.en);
  const c = vm.costsVM({ configured: true, range: 'today', grid: { kWh: 1, eur: 0.3 }, feed: { kWh: 1, eur: 0.08 }, solar: { eur: 7.52, balance: false }, net: 0.22, consumers: [], rest: null }, 'today');
  assert.deepStrictEqual(c.rows.map((r) => r.label), ['Electricity from the grid', 'Feed-in', 'Solar saves', 'Net']);
  assert.strictEqual(c.rows[2].text, '€7.52');
  assert.strictEqual(vm.costsVM({ configured: true, range: 'today', grid: { kWh: 1, eur: 0.3 }, solar: { eur: 1, balance: true }, consumers: [], rest: null }, 'today').note, cats.en['app.cost.balance']);
  const d = vm.costDetailVM({ configured: true, range: 'month', name: 'Dryer', room: '', items: [{ label: '2026-12-01', kWh: 2, eur: 0.6 }], total: { kWh: 2, eur: 0.6, realEur: 0.16, avgCt: 30 }, zones: [] }, 'month');
  assert.ok(d.real.includes('€0.16'));
  i18n.setMessages('de', cats.de);
  assert.ok(vm.costsVM({ configured: true, range: 'today', grid: { kWh: 1, eur: 1 }, solar: { eur: 2, balance: false }, consumers: [], rest: null }, 'today').rows.some((r) => r.label === 'Solar spart' && r.text === '2,00 €'));
  for (const k of Object.keys(cats.de).filter((x) => /^(costs|app\.cost)\./.test(x))) assert.ok(cats.en[k], `${k} missing in en`);
  for (const k of Object.keys(cats.en).filter((x) => /^(costs|app\.cost)\./.test(x))) assert.ok(cats.de[k], `${k} missing in de`);

  // euro values stay out of the AI context, the mail reports and the energy payload
  const fs = require('node:fs');
  for (const f of ['lib/history/mailReports.js', 'lib/history/energy.js', 'lib/ai/context.js']) assert.ok(!/costs|tariff|ct_real|realEur/.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')), `${f} stays free of euro values`);
  console.log('costs-model: ok');
})().catch((e) => { console.error(e); process.exit(1); });
