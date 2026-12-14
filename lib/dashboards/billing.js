'use strict';

// Data of the cost page (/dashboards/costs, and /dashboard?tab=costs of the user port): one billing month or billing year at the tariffs of the day.
// Read only. No entity ids in the result. Money and savings follow lib/dashboards/energy.js, so both pages agree.

const { localDate } = require('../core/astro');
const { rangeData, recordedSources, savingParts } = require('./energy');

const DAY = 86400000;
const LIMIT = { month: -120, year: -10 };
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const sum = (list) => list.reduce((a, v) => a + v, 0);

// billing = costs.settings().billing; kind 'month'|'year'; offset 0 = running, -1 = the one before; today {year, month, day}
// -> {from, to (inclusive), days, buckets: [[from, to]]} (month: its days from the billing day, year: the 12 calendar months)
// the year is always the calendar year (yearStartMonth of old settings is ignored)
function billingPeriod({ day }, kind, offset, today) {
  const year = kind === 'year';
  let y = today.year;
  let m = today.month - 1;
  if (year) {
    y += offset;
    m = 0;
  } else {
    if (today.day < day) m -= 1;
    m += offset;
  }
  const at = (months) => Date.UTC(y, m + months, year ? 1 : day);
  const from = at(0);
  const end = at(year ? 12 : 1);
  const days = Math.round((end - from) / DAY);
  const buckets = year ? Array.from({ length: 12 }, (_, i) => [iso(at(i)), iso(at(i + 1) - DAY)]) : Array.from({ length: days }, (_, i) => [iso(from + i * DAY), iso(from + i * DAY)]);
  return { from: iso(from), to: iso(end - DAY), days, buckets };
}

// query -> {period, offset}; anything unusual is the running month
function pickPeriod(query) {
  const period = query.get('period') === 'year' ? 'year' : 'month';
  const raw = query.get('offset') || '0';
  const n = /^-\d{1,3}$/.test(raw) ? Number(raw) : 0;
  return { period, offset: n >= LIMIT[period] && n < 0 ? n : 0 };
}

// c = costs.car(), s = costs.settings().car: what the same distance would have cost with a combustion car
function carView(c, s) {
  if (!c) return null;
  const km = (c.kWh / s.kwhPer100) * 100;
  const litres = (c.comparedKWh / s.kwhPer100) * s.lPer100; // only what has a charging cost to compare with
  const fuelEur = s.fuelEur === null || c.eur === null ? null : litres * s.fuelEur;
  return { ...c, km, litres, fuelEur, saved: fuelEur === null ? null : fuelEur - c.eur, evSaved: fuelEur === null || c.eurBuy == null ? null : fuelEur - c.eurBuy, fuel: s.fuel, kwhPer100: s.kwhPer100, lPer100: s.lPer100, fuelPrice: s.fuelEur };
}

function createBillingView({ costs, energy, recorder, now = Date.now }) {
  const netOf = (b) => (b.flows.import.eur || 0) + (b.base ? b.base.eur : 0) - (b.flows.export.eur || 0);
  const running = (list) => { let a = 0; return list.map((b) => { a += netOf(b); return a; }); };

  function data(kind, offset) {
    const t = localDate(new Date(now()), costs.timeZone());
    const today = iso(Date.UTC(t.year, t.month - 1, t.day));
    const settings = costs.settings().billing;
    const p = billingPeriod(settings, kind, offset, t);
    const open = p.to >= today;
    const out = {
      period: kind, offset, from: p.from, to: p.to, days: p.days, running: open, dayX: open ? Math.round((Date.parse(today) - Date.parse(p.from)) / DAY) + 1 : null,
      prev: offset > LIMIT[kind] ? offset - 1 : null, next: offset < 0 ? offset + 1 : null, buckets: p.buckets,
      configured: Boolean(energy.payload().configured), hasTariff: costs.tariffs().buy.length > 0,
    };
    if (!out.configured || !out.hasTariff) return out;
    const report = costs.report(p.from, open ? today : p.to, 'day');
    const d = rangeData(report, { has: recordedSources(energy.settings(), recorder), hasBuy: true, variable: costs.tariffs().buy.some((x) => x.kind !== 'fixed') });
    if (!d.cost) return out;
    const list = costs.billing(p.buckets);
    const c = d.cost;
    const expenses = c.work + (c.base || 0);

    const levels = new Map(); // name -> {kWh, eur, values per bucket}
    list.forEach((b, i) => {
      for (const z of b.flows.import.zones) {
        const l = levels.get(z.zone) || { kWh: 0, eur: 0, values: list.map(() => 0), first: Infinity };
        if (z.kWh > 0 && l.first === Infinity) l.first = i;
        l.kWh += z.kWh; l.eur += z.eur || 0; l.values[i] += z.eur || 0;
        levels.set(z.zone, l);
      }
    });

    // recording may have started inside the period: extrapolate only from the days that have data, the standing charge is known for the whole period
    const dataFrom = costs.firstImportDay(p.from, open ? today : p.to);
    const gap = dataFrom !== null && dataFrom > p.from;
    const dataDays = open && dataFrom !== null ? Math.round((Date.parse(today) - Date.parse(dataFrom)) / DAY) + 1 : 0;
    let proj = null;
    if (dataDays >= 3) {
      const full = (v) => (v / dataDays) * p.days;
      const base = costs.periodBase(p.from, p.to);
      const exp = full(c.work) + (base ? base.eur : 0);
      proj = { net: exp - full(c.feed), expenses: exp };
    }
    let prepay = null;
    if (kind === 'year' && settings.prepayEur > 0) {
      const projected = proj ? proj.expenses : open ? null : expenses;
      // a closed period with missing days says nothing about the settlement
      prepay = { monthly: settings.prepayEur, paid: settings.prepayEur * list.length, projected, settle: projected === null || (!open && gap) ? null : settings.prepayEur * 12 - projected };
    }

    const keys = d.smart === null ? ['direct', 'batSun'] : ['direct', 'batSun', 'batGrid', 'shift'];
    const F = Object.fromEntries(report.flows.map((r) => [r.key.slice(5), r]));
    const parts = savingParts(F);
    const perBucket = list.map((b) => savingParts(b.flows));

    const car = carView(costs.car(p.from, open ? today : p.to), costs.settings().car);
    const before = costs.billing(billingPeriod(settings, kind, offset - 1, t).buckets);
    return {
      ...out,
      car,
      // with a gap the standing charge of the uncovered days would distort the price per kWh
      gapFrom: gap ? dataFrom : null, net: c.net, importKWh: c.importKWh, avgCt: gap ? null : c.avgFullCt, exportKWh: c.exportKWh, feed: c.feed, base: c.base, expenses,
      // PV yield = feed-in + own use (sun directly and via the battery) + battery use (batGrid) + EV vs. petrol (all charged kWh at the buy price, the sun share is already in own use); shift stays in the savings card; no value without a feed price for exported energy
      pv: d.sun === null ? null : { feed: c.feed, feedKWh: c.exportKWh, sun: d.sun, sunKWh: d.selfUsedKWh, bat: parts.batGrid, ev: car && car.evSaved, total: F.export.kWh > 0 && F.export.eur === null ? null : d.sun + c.feed + (parts.batGrid || 0) + ((car && car.evSaved) || 0), partial: Boolean(F.export.partial || F.pvToHome.partial || F.batToHome.poolPartial || (car && car.evSaved != null && car.partial)) },
      unpriced: costs.unpriced(p.from, open ? today : p.to),
      saved: d.sun === null ? null : d.sun + (d.smart || 0), noTariff: c.noTariff, partial: c.partial, projection: proj, prepay,
      levels: [...levels].sort(([an, a], [bn, b]) => !an - !bn || a.first - b.first || (a.eur / a.kWh || 0) - (b.eur / b.kWh || 0)).map(([name, l]) => (name ? { name, kWh: l.kWh, eur: l.eur, ct: l.kWh > 0 ? (l.eur * 100) / l.kWh : null, values: l.values } : { name, kWh: l.kWh, eur: null, ct: null, values: null })),
      savings: d.sun === null ? null : { rows: keys.map((key) => ({ key, eur: parts[key] })), total: sum(keys.map((k) => parts[k] || 0)), values: keys.map((key) => ({ key, values: perBucket.map((x) => x[key] || 0) })) },
      cumulative: { current: running(list), previous: before.some((b) => b.flows.import.kWh > 0 || b.flows.export.kWh > 0) ? running(before).slice(0, p.buckets.length) : [] },
    };
  }

  return { data, tz: () => costs.timeZone() };
}

module.exports = { billingPeriod, pickPeriod, carView, createBillingView };
