'use strict';
// Energy costs: slots from recorded rows, tariffs with validity, day results, summary/detail, selection, visibility, read-only guarantee.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { createCosts } = require('../lib/history/costs');

const TZ = 'Europe/Berlin';
// "now" = 2026-12-04 12:00 local (11:00Z); local day 12-04 starts 12-03 23:00Z
const NOW = Date.UTC(2026, 11, 4, 11, 0);
const DAY = (d) => Date.UTC(2026, 11, d - 1, 23) / 1000; // local midnight of 2026-12-<d>, CET
const RAW_FROM = DAY(3); // raw rows exist only from the start of 12-03; before that only hour rows (500 W)

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('shelly', [
    { deviceId: 'dev1', channelIndex: 0, field: 'power', capability: 'power', name: 'Dryer power', room: 'Cellar', unit: 'W', value: 0 },
    { deviceId: 'dev1', channelIndex: 0, field: 'energy', capability: 'energy', name: 'Dryer energy', room: 'Cellar', unit: 'kWh', value: 0 },
    { deviceId: 'dev2', channelIndex: 0, field: 'power', capability: 'power', name: 'Fridge power', room: 'Kitchen', unit: 'W', value: 0 },
    { deviceId: 'dev3', channelIndex: 0, field: 'power', capability: 'power', name: 'Oven power', room: 'Kitchen', unit: 'W', value: 0 },
  ]);
  registry.sync('sigenergy', [
    { deviceId: 'plant', channelIndex: 0, field: 'gridPower', capability: 'power', name: 'Grid', room: '', unit: 'W', value: 0 },
    { deviceId: 'plant', channelIndex: 0, field: 'homePower', capability: 'power', name: 'Home', room: '', unit: 'W', value: 0 },
    { deviceId: 'plant', channelIndex: 0, field: 'pvPower', capability: 'power', name: 'PV', room: '', unit: 'W', value: 0 },
  ]);
  registry.sync('reports', [{ deviceId: 'r', channelIndex: 0, field: 'avg', capability: 'power', name: 'Report', room: '', unit: 'W', value: 0 }]);
  const id = (c, d, f) => registry.idFor(c, d, 0, f);
  const dryerP = id('shelly', 'dev1', 'power'); const dryerE = id('shelly', 'dev1', 'energy');
  const fridge = id('shelly', 'dev2', 'power'); const oven = id('shelly', 'dev3', 'power');
  const gridP = id('sigenergy', 'plant', 'gridPower'); const homeP = id('sigenergy', 'plant', 'homePower');

  // fake recorder: constant power per entity, 60 s rows; hour rows before RAW_FROM; a counter for the dryer (+1 kWh per hour)
  const power = { [fridge]: () => 100, [oven]: () => 2000, [dryerP]: () => 1000, [homeP]: () => 4000, [gridP]: (t) => (t < DAY(4) + 6 * 3600 ? 1500 : -500) };
  const recorded = new Map();
  const saved = [];
  const recorder = {
    state: 'ok',
    get: (e) => recorded.get(e) || null,
    save: (o) => { saved.push(o); recorded.set(o.entityId, { mode: o.mode, intervalS: o.intervalS || 60, retention: o.retention }); },
    series: () => [...recorded.keys()].map((e) => ({ entityId: e, firstSeen: (DAY(1)) * 1000 })),
    range(e, from, to, res) {
      const f = power[e];
      const out = [];
      if (e === dryerE) {
        if (res === 'raw') for (let t = Math.max(from, RAW_FROM); t <= Math.min(to, NOW / 1000); t += 600) out.push({ t, av: 100 + (t - RAW_FROM) / 3600, mn: 0, mx: 0, n: 1, fv: 0, lv: 0 });
        return out;
      }
      if (!f) return out;
      if (res === 'raw') { for (let t = Math.max(from, RAW_FROM); t <= Math.min(to, NOW / 1000); t += 60) out.push({ t, av: f(t), mn: f(t), mx: f(t), n: 1, fv: f(t), lv: f(t) }); return out; }
      // hour rows: 500 W before RAW_FROM, the raw average after
      for (let t = Math.floor(from / 3600) * 3600; t <= to; t += 3600) { const v = t < RAW_FROM ? 500 : f(t); out.push({ t, av: v, mn: v, mx: v, n: 60, fv: v, lv: v }); }
      return out;
    },
  };
  let es = { pvPower: null, homePower: homeP, gridPower: gridP, pvEnergy: null, homeEnergy: null, gridImportEnergy: null, gridExportEnergy: null };
  const energy = { settings: () => es };
  const costs = createCosts({ db, recorder, registry, energy, getTimeZone: () => TZ, now: () => NOW });

  // --- candidates: the plant is information only, reports are no consumers, a channel groups power and counter
  const cands = costs.candidates();
  assert.deepStrictEqual(cands.consumers.map((c) => c.name).sort(), ['Dryer power', 'Fridge power', 'Oven power']);
  assert.deepStrictEqual(cands.plant.map((p) => p.field).sort(), ['gridPower', 'homePower', 'pvPower']);
  const dryer = cands.consumers.find((c) => c.name === 'Dryer power');
  assert.strictEqual(dryer.id, dryerP);
  assert.strictEqual(dryer.energyId, dryerE);
  assert.strictEqual(dryer.accuracy, 'none');

  // --- selection: validation, side effect = recording starts (counter on-change, power every 60 s), nothing else
  const bad = (b, re) => assert.throws(() => costs.saveSettings(b), re);
  bad({ consumers: [{ id: gridP }] }, /not a measured device/);
  bad({ consumers: [{ id: 'nope' }] }, /not a measured device/);
  bad({ consumers: [{ id: fridge }, { id: fridge }] }, /duplicate/);
  bad({ consumers: [{ id: fridge, x: 1 }] }, /must be \{id\}/);
  bad({ visibleTo: 'everyone' }, /household or admins/);
  bad({ other: 1 }, /unknown key/);
  bad({ consumers: Array.from({ length: 41 }, () => ({ id: fridge })) }, /at most 40/);
  assert.strictEqual(saved.length, 0, 'nothing started by rejected input');
  costs.saveSettings({ consumers: [{ id: dryerP }, { id: fridge }, { id: oven }] });
  assert.deepStrictEqual(saved.map((s) => [s.entityId === dryerE ? 'dryerCounter' : s.entityId === fridge ? 'fridge' : 'oven', s.mode, s.retention]), [['dryerCounter', 'on-change', 'long'], ['fridge', 'interval', 'long'], ['oven', 'interval', 'long']]);
  recorded.set(homeP, { mode: 'interval', intervalS: 60, retention: 'long' });
  recorded.set(gridP, { mode: 'interval', intervalS: 60, retention: 'long' });
  assert.strictEqual(costs.candidates().consumers.find((c) => c.id === dryerP).accuracy, 'counter');
  assert.strictEqual(costs.candidates().consumers.find((c) => c.id === fridge).accuracy, 'power');

  // --- no tariff yet: kWh are computed, the money is not, the app summary says "not configured"
  assert.strictEqual(costs.hasTariff(), false);
  let r = await costs.run();
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(costs.summary('today'), { configured: false, range: 'today' });
  let rep = costs.report('2026-12-04', '2026-12-04');
  assert.strictEqual(rep.hasTariff, false);
  const fr = rep.consumers.find((c) => c.id === fridge);
  // 100 W from 00:00 to the last settled slot: now 12:00 minus 6 min -> slots up to 11:45 (11.75 h) -> 1.175 kWh
  assert.strictEqual(fr.kWh, 1.175);
  assert.strictEqual(fr.eur, null, 'no tariff, no euro');
  // the dryer comes from its counter (+1 kWh per hour), not from the power rows
  assert.ok(Math.abs(rep.consumers.find((c) => c.id === dryerP).kWh - 11.75) < 0.02);

  // --- tariff with validity: fixed 30 ct from 2026-12-01
  costs.saveTariffs({ buy: [{ id: 'b1', name: 'Fixed', from: '2026-12-01', to: null, kind: 'fixed', ct: 30 }], feed: [{ id: 'f1', name: 'Feed', from: '2026-12-01', to: null, kind: 'fixed', ct: 8 }] });
  assert.ok(costs.status().dirtyFrom !== null, 'a tariff change marks the days from its start dirty');
  await costs.run();
  rep = costs.report('2026-12-04', '2026-12-04');
  const f2 = rep.consumers.find((c) => c.id === fridge);
  assert.ok(Math.abs(f2.eur - 1.175 * 0.30) < 1e-9, `fridge eur ${f2.eur}`);
  assert.strictEqual(f2.avgCt, 30);
  assert.ok(Math.abs(rep.consumers.find((c) => c.id === oven).kWh - 23.5) < 1e-9);
  // grid: +1.5 kW until 06:00 (import 9 kWh), then -0.5 kW (export 0.5 kW * 5.75 h)
  const imp = rep.flows.find((x) => x.key === 'flow:import'); const exp = rep.flows.find((x) => x.key === 'flow:export');
  assert.strictEqual(imp.kWh, 9);
  assert.strictEqual(exp.kWh, 2.875);
  assert.ok(Math.abs(imp.eur - 2.7) < 1e-9 && Math.abs(exp.eur - 2.875 * 0.08) < 1e-9, 'import at the buy price, export at the feed-in price');

  // --- summary (app): no ids, handles, top list, rest = home beyond the listed consumers, net = grid - feed
  const s = costs.summary('today');
  assert.strictEqual(s.configured, true);
  assert.ok(Math.abs(s.net - (2.7 - 2.875 * 0.08)) < 1e-9);
  assert.strictEqual(s.consumers.length, 3);
  assert.ok(s.consumers[0].eur >= s.consumers[1].eur && s.consumers[1].eur >= s.consumers[2].eur);
  assert.ok(s.consumers.every((c) => /^[A-Za-z0-9_-]{12}$/.test(c.handle)));
  const blob = JSON.stringify(s);
  for (const e of registry.list()) assert.ok(!blob.includes(e.id), 'no entity id in the app summary');
  assert.ok(s.rest && s.rest.kWh > 0, 'home 4 kW minus consumers');
  assert.strictEqual(costs.summary('decade'), null);

  // --- month view: earlier days come from hour rows only (500 W) and say so; days before the tariff have no price
  const m = costs.summary('month');
  assert.ok(m.partial === true, 'hour fallback days are marked partial');
  const det = costs.detail(s.consumers[0].handle, 'month');
  assert.ok(det.items.length >= 3 && det.items[0].label === '2026-12-01');
  assert.strictEqual(det.partial, true);
  assert.strictEqual(costs.detail('unknownhandle', 'month'), null);
  assert.strictEqual(costs.detail(s.consumers[0].handle, 'week'), null);
  const yr = costs.detail(s.consumers[0].handle, 'year');
  assert.strictEqual(yr.items.length, 1);
  assert.strictEqual(yr.items[0].label, '2026-12');

  // --- a retroactive tariff change recomputes the money from the stored slots
  const before = costs.report('2026-12-04', '2026-12-04').consumers.find((c) => c.id === oven).eur;
  costs.saveTariffs({ buy: [{ id: 'b1', name: 'Fixed', from: '2026-12-01', to: null, kind: 'fixed', ct: 60 }], feed: [] });
  await costs.run();
  const after = costs.report('2026-12-04', '2026-12-04').consumers.find((c) => c.id === oven).eur;
  assert.ok(Math.abs(after - before * 2) < 1e-9);
  assert.strictEqual(costs.report('2026-12-04', '2026-12-04').flows.find((x) => x.key === 'flow:export').eur, null, 'no feed tariff: no revenue');

  // --- a gap in the tariffs (period starts later): kWh stay, money says "no tariff"
  costs.saveTariffs({ buy: [{ id: 'b2', name: 'Later', from: '2026-12-04', to: null, kind: 'fixed', ct: 60 }], feed: [] });
  await costs.run();
  const d3 = costs.report('2026-12-03', '2026-12-03').consumers.find((c) => c.id === oven);
  assert.strictEqual(d3.eur, null);
  assert.strictEqual(d3.noTariff, true);
  assert.ok(d3.kWh > 40);

  // --- time of use: a zone share for the consumer
  costs.saveTariffs({ buy: [{ id: 'z', name: 'Zones', from: '2026-12-01', to: null, kind: 'tou', zones: [{ id: 'A', name: 'Low', ct: 10 }, { id: 'B', name: 'High', ct: 40 }], defaultZone: 'A', windows: [{ zone: 'B', days: [1, 2, 3, 4, 5, 6, 7], from: '06:00', to: '12:00' }] }], feed: [] });
  await costs.run();
  const z = costs.report('2026-12-04', '2026-12-04').consumers.find((c) => c.id === oven);
  assert.deepStrictEqual(z.zones.map((x) => x.zone).sort(), ['A', 'B']);
  assert.ok(Math.abs(z.zones.find((x) => x.zone === 'B').kWh - 11.5) < 1e-9, '2 kW from 06:00 to the last settled slot 11:45');
  assert.ok(Math.abs(z.eur - (11.5 * 0.4 + 12 * 0.1)) < 1e-9);
  const dz = costs.detail(costs.summary('today').consumers[0].handle, 'month');
  assert.ok(dz.zones.length === 2 && dz.zones.every((x) => x.pct > 0));

  // --- visibility: never guests, admins only when set so; everyone is not allowed
  assert.strictEqual(costs.allowed('guest'), false);
  assert.strictEqual(costs.allowed('user'), true);
  assert.strictEqual(costs.allowed('admin'), true);
  costs.saveSettings({ visibleTo: 'admins' });
  assert.strictEqual(costs.allowed('user'), false);
  assert.strictEqual(costs.allowed('admin'), true);
  assert.strictEqual(costs.allowed('guest'), false);
  assert.strictEqual(costs.allowed(undefined), false);

  // --- recorder off: the job does nothing and says why
  recorder.state = 'off';
  assert.deepStrictEqual(await costs.run(), { ok: false, reason: 'recorder' });
  recorder.state = 'ok';

  // --- rebuild: limits
  costs.rebuild('2026-12-01');
  assert.throws(() => costs.rebuild('2026-12-01'), /once per minute|rebuild per minute/);
  assert.throws(() => costs.rebuild('12/01'), /YYYY-MM-DD/);

  // --- single flight: two runs at once are one
  const a = costs.run(); const b = costs.run();
  assert.strictEqual(a, b);
  await a;

  // --- read only and out of the AI context (static)
  const root = path.join(__dirname, '..');
  for (const f of ['lib/history/costs.js', 'lib/history/costsRoutes.js', 'lib/history/tariff.js', 'lib/history/flows.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!/arbiter|\.command\(|\.send\(|connector\.|systemRequest/i.test(src), `${f} must not write to devices`);
  }
  for (const f of fs.readdirSync(path.join(root, 'lib/ai'))) assert.ok(!/costs|tariff/i.test(fs.readFileSync(path.join(root, 'lib/ai', f), 'utf8')), `lib/ai/${f} must not know about costs`);
  for (const f of ['lib/history/mailReports.js', 'lib/history/energy.js']) assert.ok(!/costs|tariff/i.test(fs.readFileSync(path.join(root, f), 'utf8')), `${f} stays free of euro values`);
  console.log('costs: ok');
})().catch((e) => { console.error(e); process.exit(1); });
