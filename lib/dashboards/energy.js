'use strict';

// Data of the Energy dashboard (admin port). Read only: recorder, registry, energy and costs are queried, nothing is written and no device is touched.
// Money follows the battery pool (P4): solar = the lost feed-in price (or 0, setting costs.solarValue), discharge = what went into the store, grid = paid.
//   saved   = home at the buy price (R) - grid import paid (K); the same K is the grid source of the Sankey and the "grid" line of the cost block.
//             A cash difference: grid charge not yet discharged counts against it. Only the Sankey note uses it; the tiles show the two below.
//   sun     = PV used directly plus the PV part of the discharges, at the buy price of the slot of use (gross: feed-in is its own cost line)
//   smart   = grid part of the discharges at the buy price when used, minus what it cost when charged, plus direct grid use x (average buy price of that
//             local day - slot price); may be negative, 0 on a fixed price. Which consumer moved is not shown in euro.
//   Sankey  = links between 3 sources (pv, grid, battery) and 3 sinks (home, charge, export); both sides add up by construction
// A value without a recorded source is null, never 0.

const { zonedMs } = require('../core/time');
const { localDate } = require('../core/astro');
const { addDays } = require('../core/holidays');
const flows = require('../history/flows');
const tariff = require('../history/tariff');

const RANGES = ['today', '7d', 'month', 'year'];
const MIN_LOAD_W = 10;
const pad = (n) => String(n).padStart(2, '0');
const str = (d) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const shiftDay = (s, n) => new Date(Date.parse(`${s}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const realDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T12:00:00Z`)) && shiftDay(v, 0) === v;
const MAX_DAYS_BACK = 400;
// a day the price card may show: a real calendar date, today or at most 400 days back; anything else is null (= today)
function validDay(v, nowMs, tz) {
  if (!realDate(v)) return null;
  const today = str(localDate(new Date(nowMs), tz));
  return v <= today && v >= shiftDay(today, -MAX_DAYS_BACK) ? v : null;
}
const make = (key, unit, color, style, values, extra = {}) => (values.length ? [{ key, unit, color, style, axis: 'left', points: values.map(([t, v]) => ({ t, av: v, mn: v, mx: v })), ...extra }] : []);

// euro paid / earned and the average paid price per local day or month, from the cost days (price card and /energy-costs). fromStr, toStr = YYYY-MM-DD
function euroSeries(costs, fromStr, toStr, monthly) {
  const tz = costs.timeZone();
  const date = (s) => { const [year, month, day] = s.split('-').map(Number); return { year, month, day }; };
  const sec = (d) => Math.round(zonedMs(d, 0, tz) / 1000);
  const bucket = (t) => { const d = localDate(new Date(t * 1000), tz); return sec(monthly ? { ...d, day: 1 } : d); };
  let unpriced = false;
  const sums = (key) => {
    const m = new Map();
    for (const x of costs.chartData(`flow:${key}`, fromStr, toStr).points) {
      if (x.ct === null) { if (x.kWh > 0) unpriced = true; continue; }
      const b = m.get(bucket(x.t)) || { kWh: 0, eur: 0 };
      m.set(bucket(x.t), { kWh: b.kWh + x.kWh, eur: b.eur + (x.kWh * x.ct) / 100 });
    }
    return m;
  };
  const half = monthly ? 15 * 86400 : 43200;
  const imp = sums('import');
  const exp = sums('export');
  const per = (m, value) => [...m.entries()].map(([t, v]) => [t + half, value(v)]);
  const from = date(fromStr);
  const to = date(toStr);
  return {
    hasTariff: true, mode: monthly ? 'months' : 'days', fromSec: sec(monthly ? { ...from, day: 1 } : from),
    toSec: Math.max(sec(addDays(to.year, to.month, to.day, 1)), ...[...imp.keys(), ...exp.keys()].map((t) => t + 2 * half)),
    money: [...make('paid', '€', 's4', 'bar', per(imp, (v) => v.eur)), ...make('earned', '€', 's6', 'bar', per(exp, (v) => v.eur))],
    avg: make('paidCt', 'ct/kWh', 's4', 'line', per(new Map([...imp].filter(([, v]) => v.kWh > 0)), (v) => (v.eur * 100) / v.kWh)),
    unpriced,
  };
}

const clampPct = (v) => Math.round(Math.min(1, Math.max(0, v)) * 100);
const unitW = (e) => (e && e.unit === 'kW' ? 1000 : 1);

// range key -> {from, to} as local dates
function rangeOf(range, nowMs, tz) {
  const t = localDate(new Date(nowMs), tz);
  const from = range === '7d' ? addDays(t.year, t.month, t.day, -6) : range === 'month' ? { ...t, day: 1 } : range === 'year' ? { year: t.year, month: 1, day: 1 } : t;
  return { from, to: t };
}

// What flows right now, in watts. now = energy.payload().now; consumers = [{name, w, heat}] with a live value.
// The home is the measured value; without it, it is derived from the balance only when every configured source has a value.
function liveFlows({ now, settings, consumers = [], heatPumpInHome = true }) {
  const has = { pv: Boolean(settings.pvPower), grid: Boolean(settings.gridPower), battery: Boolean(settings.batteryPower || settings.batterySoc) };
  const pvW = num(now.pvW) === null ? null : Math.max(0, now.pvW);
  const gridW = num(now.gridW);
  const batW = num(now.batteryW);
  const importW = gridW === null ? null : Math.max(0, gridW);
  const exportW = gridW === null ? null : Math.max(0, -gridW);
  const chargeW = batW === null ? null : Math.max(0, batW);
  const dischargeW = batW === null ? null : Math.max(0, -batW);
  let homeW = num(now.homeW) === null ? null : Math.max(0, now.homeW);
  const heat = num(now.heatPumpW);
  if (homeW !== null && !heatPumpInHome && heat !== null) homeW += Math.max(0, heat);
  if (homeW === null && !settings.homePower && gridW !== null && (!settings.pvPower || pvW !== null) && (!settings.batteryPower || batW !== null)) {
    homeW = flows.modelA({ P: pvW || 0, I: importW, X: exportW, C: chargeW || 0, D: dischargeW || 0 }).H;
  }
  const loads = consumers.filter((c) => num(c.w) !== null && c.w >= MIN_LOAD_W).sort((a, b) => b.w - a.w);
  const sum = loads.reduce((a, c) => a + c.w, 0);
  return { has, pvW, homeW, importW, exportW, chargeW, dischargeW, socPct: num(now.socPct), loads, restW: homeW === null ? null : Math.max(0, homeW - sum) };
}

// the four parts of what sun and cheap times saved (F = report flows by short name); each in EUR or null
function savingParts(F) {
  const B = F.batToHome;
  return {
    direct: F.pvToHome.eur,
    batSun: B.batSunEur ?? null,
    batGrid: B.kWh > 0 && B.batGridEur != null && B.poolGridEur != null ? B.batGridEur - B.poolGridEur : null,
    shift: F.gridToHome.shiftEur ?? null, // direct grid use only: never the discharge or grid charging, so nothing is counted twice
  };
}

// report = costs.report(from, to); has = {pv, grid, home} (a recorded source exists); hasBuy = a buy tariff exists; variable = a buy tariff is not fixed
function rangeData(report, { has, hasBuy, variable = false }) {
  const F = Object.fromEntries(report.flows.map((r) => [r.key.slice(5), r]));
  const hasData = report.flows.some((r) => r.kWh > 0);
  const split = has.pv && ['pvToHome', 'batToHome', 'gridToHome'].some((k) => F[k].kWh > 0);
  const house = split ? F.pvToHome.kWh + F.batToHome.kWh + F.gridToHome.kWh : has.home && hasData ? F.home.kWh : null;
  const totals = {
    pv: has.pv && hasData ? F.pv.kWh : null, house,
    imp: has.grid && hasData ? F.import.kWh : null, exp: has.grid && hasData ? F.export.kWh : null,
  };
  const selfPct = totals.pv > 0 && totals.exp !== null ? clampPct(1 - totals.exp / totals.pv) : null;
  const autarkyPct = totals.house > 0 && totals.imp !== null ? clampPct(1 - totals.imp / totals.house) : null;
  const selfUsedKWh = totals.pv !== null && totals.exp !== null ? Math.max(0, totals.pv - totals.exp) : null;

  // euro of a row; null when it carries energy without a price
  const eur = (r) => (r.eur !== null ? r.eur : r.kWh > 0 ? null : 0);
  const work = hasBuy && has.grid && hasData ? eur(F.import) : null;
  let saved = null;
  let without = null;
  if (split && work !== null) {
    const parts = [eur(F.pvToHome), eur(F.batToHome), eur(F.gridToHome)];
    if (parts.every((v) => v !== null)) { without = parts[0] + parts[1] + parts[2]; saved = without - work; }
  }

  const { direct, batSun, batGrid: bat, shift } = savingParts(F);
  const sun = split && hasBuy && direct !== null ? direct + (batSun || 0) : null;
  let smart = split && hasBuy && (bat !== null || shift !== null) ? (bat || 0) + (shift || 0) : null;
  if (!variable && smart !== null && Math.abs(smart) < 0.01) smart = null; // a fixed price cannot gain: show only a real loss

  let cost = null;
  if (work !== null) {
    const base = report.base ? report.base.eur : null;
    const feed = F.export.eur || 0;
    cost = { work, importKWh: F.import.kWh, base, feed, exportKWh: F.export.kWh, net: work + (base || 0) - feed,
      avgFullCt: F.import.kWh > 0 ? ((work + (base || 0)) * 100) / F.import.kWh : null, noTariff: F.import.noTariff, partial: F.import.partial };
  }

  let sankey = null;
  if (split) {
    const gridBat = F.gridToBat.kWh;
    const pvBat = Math.max(0, F.charge.kWh - gridBat);
    const kwh = { pvHome: F.pvToHome.kWh, pvBat, pvExport: has.grid ? F.export.kWh : 0, gridHome: has.grid ? Math.max(0, F.import.kWh - gridBat) : F.gridToHome.kWh, gridBat, batHome: F.batToHome.kWh };
    let money = null;
    if (saved !== null) {
      const valued = report.solarValue === 'feed';
      const pvHome = valued ? F.pvToHome.poolSolarEur || 0 : 0;
      // ponytail: PV into the battery is valued at the average feed-in price of the range (no per-slot row for it); store it in costs.js if feed-in ever varies by time of day
      const rate = !valued ? 0 : F.pvToHome.kWh > 0 ? pvHome / F.pvToHome.kWh : F.export.kWh > 0 ? (F.export.eur || 0) / F.export.kWh : 0;
      const gb = F.gridToBat.eur || 0;
      money = { pvHome, pvBat: pvBat * rate, pvExport: F.export.eur || 0, gridHome: Math.max(0, work - gb), gridBat: gb, batHome: F.batToHome.poolEur || 0 };
    }
    // the measured balance does not add up exactly: say so instead of hiding it
    const off = Math.abs((kwh.pvHome + kwh.pvBat + kwh.pvExport) - F.pv.kWh) > 0.05 * Math.max(1, F.pv.kWh);
    sankey = { kwh, eur: money, unbalanced: off || Boolean(report.benefit && report.benefit.balance) };
  }

  // ranking: money like the Sankey (pool value), else the energy price
  const houseEur = sankey && sankey.eur ? sankey.eur.pvHome + sankey.eur.gridHome + sankey.eur.batHome : hasBuy ? F.home.eur : null;
  const consumers = report.consumers.filter((c) => c.kWh > 0).map((c) => ({ id: c.id, name: c.room ? `${c.room} / ${c.name}` : c.name, kWh: c.kWh, eur: hasBuy ? (sankey && sankey.eur ? c.poolEur ?? c.eur : c.eur) : null })).sort((a, b) => b.kWh - a.kWh);
  const used = consumers.reduce((a, c) => a + c.kWh, 0);
  const usedEur = consumers.reduce((a, c) => a + (c.eur || 0), 0);
  const rest = consumers.length && house !== null && house > used ? { kWh: house - used, eur: houseEur === null || houseEur === undefined ? null : Math.max(0, houseEur - usedEur) } : null;

  const c = report.compare;
  const compare = c && c.total.days ? { name: c.name, cur: c.total.cur, cmp: c.total.cmp, diff: c.total.diff, partial: c.total.estDays > 0 || c.total.missingDays > 0,
    base: c.base ? c.base.eur : null, curBase: report.base ? report.base.eur : null } : null;

  return { hasData, totals, selfPct, autarkyPct, selfUsedKWh, sun, smart, variable, saved, without, paid: saved === null ? null : work, cost, compare, sankey, consumers, rest,
    potCt: hasBuy && report.pool ? report.pool.avgPoolCt : null, solarValue: report.solarValue };
}

// sources of the energy settings that are actually recorded
function recordedSources(settings, recorder) {
  const rec = (...keys) => keys.some((k) => settings[k] && recorder.get(settings[k]));
  return { pv: rec('pvPower', 'pvEnergy'), grid: rec('gridPower', 'gridImportEnergy', 'gridExportEnergy'), home: rec('homePower', 'homeEnergy') };
}

// The user port's view of data(): never an entity id; euro only with money (never guests); guests get what the app already shows them,
// i.e. live values and today's totals, no per-consumer values (the app denies guests the history and the consumption curve too).
function forUser(d, { money = false, guest = false } = {}) {
  const out = { ...d };
  const eur = money && !guest;
  out.money = eur;
  if (!out.configured) { out.hasTariff = false; return out; }
  out.consumers = guest ? [] : d.consumers.map(({ id, ...c }) => (eur ? c : { ...c, eur: null }));
  out.rest = guest || !d.rest ? null : { kWh: d.rest.kWh, eur: eur ? d.rest.eur : null };
  if (guest) out.live = { ...d.live, loads: d.live.loads.filter((l) => l.kind), restW: d.live.homeW === null ? null : Math.max(0, d.live.homeW - d.live.loads.filter((l) => l.kind).reduce((a, l) => a + l.w, 0)) };
  if (!eur) {
    Object.assign(out, { hasTariff: false, sun: null, smart: null, saved: null, without: null, paid: null, cost: null, compare: null, potCt: null, solarValue: null });
    out.sankey = d.sankey ? { ...d.sankey, eur: null } : null;
  }
  return out;
}

function createEnergyView({ energy, costs, registry, recorder, forecast = null, now = Date.now }) {
  // the chosen cost consumers plus heat pump and wallbox of the energy settings, with their live watts
  function liveConsumers(s, live) {
    const watts = (id) => { const e = registry.get(id); const st = e && registry.getState(id); return st && st.available !== false && typeof st.value === 'number' ? st.value * unitW(e) : null; };
    const cands = new Map(costs.candidates().consumers.map((c) => [c.id, c]));
    const out = [];
    const taken = new Set();
    for (const { id } of costs.settings().consumers) {
      const c = cands.get(id);
      if (!c || !c.powerId) continue;
      taken.add(c.powerId);
      out.push({ name: c.name, w: watts(c.powerId), heat: c.powerId === s.heatPumpPower });
    }
    if (s.heatPumpPower && !taken.has(s.heatPumpPower)) out.push({ kind: 'heatPump', w: live.heatPumpW, heat: true });
    if (s.carPower && !taken.has(s.carPower)) out.push({ kind: 'car', w: live.carW, heat: false });
    return out;
  }

  // -> JSON for GET /api/v1/dashboards/energy/live
  function data(range) {
    const s = energy.settings();
    const payload = energy.payload();
    const tz = costs.timeZone();
    const { from, to } = rangeOf(range, now(), tz);
    const status = costs.status();
    const head = { range, from: str(from), to: str(to), asOf: status.lastRunAt, configured: Boolean(payload.configured), hasTariff: costs.tariffs().buy.length > 0 };
    if (!payload.configured) return head;
    const report = costs.report(head.from, head.to, range === 'year' ? 'month' : 'day');
    return {
      ...head,
      live: liveFlows({ now: payload.now, settings: s, consumers: liveConsumers(s, payload.now), heatPumpInHome: costs.settings().heatPumpInHome }),
      ...rangeData(report, { has: recordedSources(s, recorder), hasBuy: head.hasTariff, variable: costs.tariffs().buy.some((p) => p.kind !== 'fixed') }),
    };
  }

  // Series for lib/history/chart.js. today: PV, PV forecast of the whole day and house (series), grid and battery/charge state as strips; else kWh bars per day (year: per month) from the cost days.
  function chart(range) {
    const s = energy.settings();
    const tz = costs.timeZone();
    const nowMs = now();
    const { from, to } = rangeOf(range, nowMs, tz);
    const sec = (d) => Math.round(zonedMs(d, 0, tz) / 1000);
    const end = sec(addDays(to.year, to.month, to.day, 1));
    const series = [];
    if (range === 'today') {
      const start = sec(from);
      const read = (key, id, color, axis, style = 'line', extra = {}) => {
        const e = id && registry.get(id);
        if (!e || recorder.state === 'off' || recorder.state === 'failed') return null;
        const f = key === 'soc' ? 1 : unitW(e) / 1000;
        const points = recorder.range(id, start, Math.floor(nowMs / 1000), 'raw').filter((r) => Number.isFinite(r.av)).map((r) => ({ t: r.t, av: r.av * f, mn: r.mn * f, mx: r.mx * f }));
        return points.length ? { key, unit: key === 'soc' ? '%' : 'kW', color, style, axis, points, ...extra } : null;
      };
      const pv = read('pv', s.pvPower, 's5', 'left', 'area');
      const home = read('home', s.homePower, 's1', 'left');
      const grid = read('grid', s.gridPower, 's4', 'left', 'area', { zero: true });
      const soc = read('soc', s.batterySoc, 's3', 'right');
      const strips = [[grid], [read('battery', s.batteryPower, 's6', 'left'), soc]].map((g) => g.filter(Boolean)).filter((g) => g.length);
      series.push(...[pv, home].filter(Boolean));
      // the whole day, also the hours already gone, so forecast and measurement can be compared; only next to measured values
      const n = Math.round((end - start) / 3600);
      const hours = forecast && (series.length || strips.length) ? forecast.pvHours(start, n) || forecast.pvHours(start, n - 1) : null;
      const points = (hours || []).flatMap((v, i) => (typeof v === 'number' ? [{ t: start + i * 3600 + 1800, av: v, mn: v, mx: v }] : []));
      if (points.length) series.splice(pv ? 1 : 0, 0, { key: 'forecast', unit: 'kW', color: 's5', style: 'line', axis: 'left', dash: true, points });
      return { mode: 'line', series, strips, nowSec: Math.floor(nowMs / 1000), hasSoc: Boolean(soc), battery: Boolean(s.batteryPower || s.batterySoc), fromSec: start, toSec: end };
    }
    const monthly = range === 'year';
    const bucket = (t) => { const d = localDate(new Date(t * 1000), tz); return sec(monthly ? { ...d, day: 1 } : d); };
    const sums = (keys) => {
      const m = new Map();
      for (const key of keys) {
        const d = costs.chartData(key, str(from), str(to));
        for (const p of d ? d.points : []) m.set(bucket(p.t), (m.get(bucket(p.t)) || 0) + p.kWh);
      }
      return m;
    };
    const half = monthly ? 15 * 86400 : 43200;
    const add = (key, color, m) => {
      const points = [...m.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t: t + half, av: v, mn: v, mx: v }));
      if (points.length) series.push({ key, unit: 'kWh', color, style: 'bar', axis: 'left', points });
    };
    add('pv', 's5', sums(['flow:pv']));
    let home = sums(['flow:home']);
    if (!home.size) home = sums(['flow:pvToHome', 'flow:batToHome', 'flow:gridToHome']);
    add('home', 's1', home);
    add('import', 's4', sums(['flow:import']));
    return { mode: monthly ? 'months' : 'days', series, fromSec: sec(from), toSec: end };
  }

  // Series of the card "Preise und Ertrag" (euro values: the caller renders it only for users who may see money).
  // today: price curves, grid and feed-in kWh per hour, tomorrow's curve only from real exchange prices; else euro paid / earned and the average paid price per day (year: per month).
  // day (range today only, unchecked input): show that day instead; no "now", no tomorrow for a past one. -> day = the accepted value or null
  function moneyChart(range, day = null) {
    if (!costs.tariffs().buy.length) return { hasTariff: false };
    const tz = costs.timeZone();
    const nowMs = now();
    const { from, to } = rangeOf(range, nowMs, tz);
    const mean = (list) => { const known = list.filter((v) => v !== null); return known.length ? known.reduce((a, v) => a + v, 0) / known.length : null; };
    if (range === 'today') {
      const nowSec = Math.floor(nowMs / 1000);
      const picked = validDay(day, nowMs, tz);
      const date = picked || str(to);
      const past = date !== str(to);
      const p = costs.slotPrices(date);
      // at the slot start, so a tapped value reads 13:30 and not 13:37
      const curve = (day, list, skip = () => false) => list.flatMap((v, k) => (v === null || skip(k) ? [] : [[day.t0 + k * tariff.SLOT, v]]));
      const avgCt = mean(p.buy);
      // chartData of one day is padded to every slot (or empty), so the series below line up by index
      const rows = (key) => costs.chartData(`flow:${key}`, date, date).points;
      // hours since local midnight, also right on days with 23 or 25 hours
      const hours = Math.min(Math.ceil(p.n / 4), Math.max(0, Math.ceil((nowSec - p.t0) / 3600)));
      const hourly = (points) => {
        if (!points.length) return [];
        const sum = new Array(hours).fill(0);
        for (const x of points) { const h = Math.floor((x.t - p.t0) / 3600); if (h < hours) sum[h] += x.kWh; }
        return sum.map((v, h) => [p.t0 + h * 3600 + 1800, v]);
      };
      const imported = rows('import');
      const priced = imported.filter((x) => x.ct !== null);
      const kWh = priced.reduce((a, x) => a + x.kWh, 0);
      const byHour = Array.from({ length: Math.ceil(p.n / 4) }, (_, h) => ({ t: p.t0 + h * 3600, ct: mean(p.buy.slice(h * 4, h * 4 + 4)) })).filter((h) => h.ct !== null);
      const low = byHour.reduce((a, h) => (!a || h.ct < a.ct ? h : a), null);
      // grid to house / battery exists only as day sums in the cost days: split the day's slots with the same model (flows.modelA, like costs.js)
      const split = (() => {
        const [P, X, C, D, H] = ['pv', 'export', 'charge', 'discharge', 'home'].map(rows);
        if (!P.length || !imported.length) return null;
        const heat = costs.settings().heatPumpInHome ? [] : rows('heatpump');
        const at = (list, k) => (list.length ? list[k]?.kWh || 0 : 0) * 1000;
        const m = P.map((x, k) => flows.modelA({ P: at(P, k), I: at(imported, k), X: at(X, k), C: at(C, k), D: at(D, k), H: H.length ? at(H, k) + at(heat, k) : undefined }));
        return (key) => hourly(m.map((v, k) => ({ t: P[k].t, kWh: v[key] / 1000 })));
      })();
      const next = addDays(to.year, to.month, to.day, 1);
      let tomorrow = null;
      const period = tariff.periodFor(costs.tariffs().buy, str(next));
      if (!past && period && period.kind === 'spot') {
        const n = costs.slotPrices(str(next));
        const real = curve(n, n.buy, (k) => n.est[k]); // fetched prices only, never the fallback
        if (real.length >= n.n * 0.75) tomorrow = { fromSec: n.t0, toSec: n.t0 + n.n * tariff.SLOT, series: make('buy', 'ct/kWh', 's4', 'line', real) };
      }
      return {
        hasTariff: true, mode: 'today', fromSec: p.t0, toSec: p.t0 + p.n * tariff.SLOT, nowSec, estimated: p.est.some(Boolean),
        day: picked, date, past, prev: date > shiftDay(str(to), -MAX_DAYS_BACK) ? shiftDay(date, -1) : null, next: past ? shiftDay(date, 1) : null, today: str(to),
        // the average first: on a flat price the buy line must stay on top of it
        price: [...make('avg', 'ct/kWh', 's3', 'line', curve(p, p.buy.map((v) => (v === null ? null : avgCt)))), ...make('buy', 'ct/kWh', 's4', 'line', curve(p, p.buy)), ...make('feed', 'ct/kWh', 's5', 'line', curve(p, p.feed), { dash: true })],
        energy: [...(split ? [...make('gridHome', 'kWh', 's1', 'bar', split('gridToHome')), ...make('gridBat', 'kWh', 's2', 'bar', split('gridToBat'))] : make('import', 'kWh', 's1', 'bar', hourly(imported))),
          ...make('export', 'kWh', 's5', 'bar', hourly(rows('export')))],
        paidCt: kWh > 0 ? priced.reduce((a, x) => a + x.kWh * x.ct, 0) / kWh : null, avgCt,
        // a flat price has no cheapest hour
        cheapest: low && byHour.some((h) => h.ct - low.ct > 0.005) ? low : null,
        tomorrow,
      };
    }
    return euroSeries(costs, str(from), str(to), range === 'year');
  }

  return { data, chart, moneyChart, tz: () => costs.timeZone(), configured: () => energy.configured() };
}

module.exports = { RANGES, realDate, validDay, euroSeries, rangeOf, liveFlows, rangeData, savingParts, recordedSources, forUser, createEnergyView };
