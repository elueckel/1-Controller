'use strict';

// Pure functions of the energy manager: learned load profiles, the 36 h battery simulation, the battery target, run time suggestions and the
// switching decision. No state, no I/O: nothing is switched here. Energy per slot is kWh per 15 minutes, times are slot indexes.

const { zonedMs, localMinutes } = require('../core/time');
const { localDate } = require('../core/astro');
const { addDays } = require('../core/holidays');
const { hdd } = require('../dashboards/climate');

const SLOT = 900;
const WINDOW_DAYS = 56;
const MIN_DAYS = 7;
const COVERED_SLOTS = 48; // a day of the home series counts with at least half of its slots
const ACTIVE_KW = 0.1;
const SOLAR_KW = 0.3;
const DWELL_S = 300; // ponytail: surplus must hold (or be gone) this long; a setting once someone's clouds need it

const pad = (n) => String(n).padStart(2, '0');
const str = (d) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;
const parse = (s) => { const [year, month, day] = s.split('-').map(Number); return { year, month, day }; };
const shift = (date, n) => { const d = parse(date); return str(addDays(d.year, d.month, d.day, n)); };
const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
const sum = (a) => a.reduce((x, y) => x + y, 0);

// one local day: start, number of slots (92 / 96 / 100) and the local quarter hour 0..95 of each slot
const cache = new Map();
function dayInfo(date, tz) {
  const key = `${tz}|${date}`;
  let v = cache.get(key);
  if (v) return v;
  const t0 = Math.round(zonedMs(parse(date), 0, tz) / 1000);
  const n = Math.round((Math.round(zonedMs(parse(shift(date, 1)), 0, tz) / 1000) - t0) / SLOT);
  const idx = Array.from({ length: n }, (_, k) => (n === 96 ? k : Math.floor(localMinutes(new Date((t0 + k * SLOT) * 1000), tz) / 15)));
  v = { t0, n, idx };
  if (cache.size > 400) cache.clear();
  cache.set(key, v);
  return v;
}
const dateOf = (sec, tz) => str(localDate(new Date(sec * 1000), tz));

// rows [{t, wh}] -> Set of the local dates before today with enough slots
function coveredDays(rows, { tz, today, days = WINDOW_DAYS }) {
  const have = new Set(rows.map((r) => r.t));
  const out = new Set();
  for (let i = days; i >= 1; i -= 1) {
    const date = shift(today, -i);
    const d = dayInfo(date, tz);
    let n = 0;
    for (let k = 0; k < d.n; k += 1) if (have.has(d.t0 + k * SLOT)) n += 1;
    if (n >= COVERED_SLOTS) out.add(date);
  }
  return out;
}

// rows [{t, wh}] of one series. covered: the days that count (a missing slot is 0 then); without it the days with at least one row.
// firstSec: first slot ever stored for the series (earlier days do not count). outdoorDays: Map date -> mean outdoor temperature.
function learn(rows, { tz, today, covered = null, firstSec = null, outdoorDays = new Map(), days = WINDOW_DAYS }) {
  const by = new Map(rows.map((r) => [r.t, r.wh / 1000]));
  const first = firstSec === null ? null : dateOf(firstSec, tz);
  const zero = () => new Array(96).fill(0);
  const total = Array.from({ length: 7 }, zero);
  const count = Array.from({ length: 7 }, zero);
  const wdDays = new Array(7).fill(0);
  const list = []; // {date, wd, kWh}
  const active = [];
  for (let i = days; i >= 1; i -= 1) {
    const date = shift(today, -i);
    const d = dayInfo(date, tz);
    if (covered ? !covered.has(date) || (first !== null && date < first) : !d.idx.some((_, k) => by.has(d.t0 + k * SLOT))) continue;
    const wd = weekday(date);
    let kWh = 0;
    for (let k = 0; k < d.n; k += 1) {
      const v = by.get(d.t0 + k * SLOT) || 0;
      kWh += v;
      total[wd][d.idx[k]] += v;
      count[wd][d.idx[k]] += 1;
      if (v * 4 > ACTIVE_KW) active.push(v * 4);
    }
    wdDays[wd] += 1;
    list.push({ date, wd, kWh });
  }
  const all = zero().map((_, s) => { const n = sum(count.map((c) => c[s])); return n ? sum(total.map((x) => x[s])) / n : 0; });
  // a weekday with fewer than 2 days uses the mean of all days
  const slots = total.map((x, wd) => x.map((v, s) => (wdDays[wd] >= 2 && count[wd][s] ? v / count[wd][s] : all[s])));
  active.sort((a, b) => a - b);
  const dayKWh = list.length ? sum(list.map((x) => x.kWh)) / list.length : 0;
  const model = { days: list.length, since: first, dayKWh, all, slots, runKW: active.length ? active[Math.floor(active.length / 2)] : null, dependency: 'steady', a: 0, b: 0, quality: 'learning', error: null };

  // temperature: straight line over the heating days
  const pairs = list.filter((x) => outdoorDays.has(x.date)).map((x) => ({ h: hdd(outdoorDays.get(x.date)), kWh: x.kWh })).filter((p) => p.h > 0);
  if (pairs.length >= 10) {
    const mh = sum(pairs.map((p) => p.h)) / pairs.length;
    const mk = sum(pairs.map((p) => p.kWh)) / pairs.length;
    const sxx = sum(pairs.map((p) => (p.h - mh) ** 2));
    const syy = sum(pairs.map((p) => (p.kWh - mk) ** 2));
    const b = sxx > 0 ? sum(pairs.map((p) => (p.h - mh) * (p.kWh - mk))) / sxx : 0;
    const a = mk - b * mh;
    const r2 = syy > 0 && sxx > 0 ? 1 - sum(pairs.map((p) => (p.kWh - a - b * p.h) ** 2)) / syy : 0;
    if (b > 0 && r2 >= 0.5) Object.assign(model, { dependency: 'temperature', a, b });
  }
  if (model.dependency === 'steady' && dayKWh > 0) {
    const means = wdDays.map((n, wd) => (n >= 2 ? sum(list.filter((x) => x.wd === wd).map((x) => x.kWh)) / n : null)).filter((v) => v !== null);
    if (means.length > 1 && (Math.max(...means) - Math.min(...means)) / dayKWh > 0.3) model.dependency = 'weekday';
  }
  if (list.length >= MIN_DAYS) {
    // ponytail: measured in-sample over the last 14 days, which flatters the model; leave-one-out if the chip turns out to mislead
    const last = list.slice(-14);
    const miss = last.map((x) => Math.abs(x.kWh - expectedDayKWh(model, x.date, outdoorDays.has(x.date) ? hdd(outdoorDays.get(x.date)) : null)));
    model.error = dayKWh > 0 ? sum(miss) / last.length / dayKWh : null;
    model.quality = model.error === null ? 'uncertain' : list.length >= 28 && model.error < 0.25 ? 'good' : model.error < 0.5 ? 'medium' : 'uncertain';
  }
  return model;
}

// kWh of one day; heatDegrees = heating degree days of that day or null
function expectedDayKWh(model, date, heatDegrees = null) {
  if (model.dependency === 'temperature' && heatDegrees !== null) return Math.max(0, model.a + model.b * heatDegrees);
  return sum(model.slots[weekday(date)]);
}

// kWh per real slot of the local day (92 / 96 / 100 values)
function expectedSlots(model, date, tAvg, tz) {
  const profile = model.slots[weekday(date)];
  const whole = sum(profile);
  const f = model.dependency === 'temperature' && tAvg !== null && whole > 0 ? expectedDayKWh(model, date, hdd(tAvg)) / whole : 1;
  return dayInfo(date, tz).idx.map((s) => profile[s] * f);
}

// self-consumption only (the battery is not controlled). soc[i] = content after slot i, grid[i] > 0 import, < 0 export. The loss sits on the charge side.
function simulate({ pv, use, soc0KWh, capKWh, reserveKWh, eff, maxChargeKW, maxDischargeKW }) {
  let soc = Math.min(capKWh, Math.max(0, soc0KWh));
  const out = { soc: [], grid: [] };
  for (let i = 0; i < use.length; i += 1) {
    const rest = pv[i] - use[i];
    if (rest >= 0) {
      const into = Math.min(rest, maxChargeKW / 4, (capKWh - soc) / eff);
      soc += into * eff;
      out.grid.push(into - rest);
    } else {
      const from = Math.min(-rest, maxDischargeKW / 4, Math.max(0, soc - reserveKWh));
      soc -= from;
      out.grid.push(-rest - from);
    }
    out.soc.push(soc);
  }
  return out;
}

// cheap slots: at most cheapCt, or (empty) within 10 % of the lowest price; a flat price has no cheap phase
function cheapMask(buy, cheapCt = null) {
  const known = buy.filter((p) => p !== null);
  let limit = cheapCt;
  if (limit === null && known.length) {
    const min = Math.min(...known);
    limit = min + Math.abs(min) * 0.1;
    if (Math.max(...known) <= limit) limit = null;
  }
  return buy.map((p) => limit !== null && p !== null && p <= limit);
}

// solar phase: PV exceeds the use by more than 0.3 kW for at least one hour
function solarMask(pv, use) {
  const out = pv.map(() => false);
  let run = 0;
  for (let i = 0; i < pv.length; i += 1) {
    run = (pv[i] - use[i]) * 4 > SOLAR_KW ? run + 1 : 0;
    if (run === 4) out.fill(true, i - 3, i + 1);
    else if (run > 4) out[i] = true;
  }
  return out;
}

// Does the battery last until the next cheap or solar phase? Looks at the first stretch without either.
function batteryTarget({ sim, soc0KWh, pv, use, buy, cheapCt = null, maxChargeKW, eff, capKWh, reserveKWh }) {
  const cheap = cheapMask(buy, cheapCt);
  const solar = solarMask(pv, use);
  const good = use.map((_, i) => cheap[i] || solar[i]);
  const out = { needKWh: 0, haveKWh: Math.max(0, soc0KWh - reserveKWh), missingKWh: 0, deficitFrom: null, deficitTo: null, from: null, to: null, window: null, saveEur: null };
  const from = good.indexOf(false);
  if (from < 0) return out;
  const next = good.indexOf(true, from);
  const to = next < 0 ? use.length : next;
  Object.assign(out, { from, to, haveKWh: Math.max(0, (from ? sim.soc[from - 1] : soc0KWh) - reserveKWh) });
  let paid = 0; let priced = 0;
  for (let i = from; i < to; i += 1) {
    out.needKWh += Math.max(0, use[i] - pv[i]);
    const g = Math.max(0, sim.grid[i]);
    if (g < 1e-9) continue;
    out.missingKWh += g;
    if (out.deficitFrom === null) out.deficitFrom = i;
    out.deficitTo = i + 1;
    if (buy[i] !== null) { paid += g * buy[i]; priced += g; }
  }
  if (out.missingKWh < 0.05 || !out.deficitFrom || !priced) return out;
  const want = Math.min(out.missingKWh, capKWh - reserveKWh);
  const len = Math.min(out.deficitFrom, Math.max(1, Math.ceil(want / eff / (maxChargeKW / 4))));
  let best = null;
  for (let s = 0; s + len <= out.deficitFrom; s += 1) {
    const block = buy.slice(s, s + len);
    if (block.includes(null)) continue;
    const ct = sum(block) / len;
    if (!best || ct < best.ct - 1e-9) best = { from: s, to: s + len, ct };
  }
  if (!best) return out;
  const save = (Math.min(want, (len * maxChargeKW * eff) / 4) * (paid / priced - best.ct / eff)) / 100;
  if (save >= 0.005) Object.assign(out, { window: best, saveEur: save }); // below half a cent there is nothing to say
  return out;
}

// is minute-of-day m inside [from, to), also over midnight
const inRange = (m, from, to) => (from < to ? m >= from && m < to : m >= from || m < to);
const minutesOf = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
const inQuiet = (quiet, minute) => Boolean(quiet) && inRange(minute, minutesOf(quiet.from), minutesOf(quiet.to));

// Cheapest start of one run. A slot costs the lost feed-in price when the PV surplus covers the load, else the buy price.
// minutes[i] = local minute of the day of slot i; from / to / readyBy are minutes of the day or null; ok[i] = false excludes a slot.
function suggest({ kW, runMin, from = null, to = null, readyBy = null, buy, feed, surplus, minutes, ok = null }) {
  const len = Math.max(1, Math.ceil(runMin / 15));
  let end = buy.length;
  if (readyBy !== null) {
    const at = minutes.findIndex((m, i) => i >= len && m === Math.floor(readyBy / 15) * 15);
    if (at >= 0) end = at;
  }
  const covered = buy.map((_, i) => surplus[i] * 4 >= kW);
  const price = buy.map((p, i) => (covered[i] ? feed[i] || 0 : p));
  let best = null;
  for (let s = 0; s + len <= end; s += 1) {
    let cost = 0; let sunny = 0; let fits = true;
    for (let i = s; i < s + len && fits; i += 1) {
      fits = price[i] !== null && (!ok || ok[i]) && (from === null || to === null || inRange(minutes[i], from, to));
      cost += price[i];
      if (covered[i]) sunny += 1;
    }
    if (fits && (!best || cost / len < best.ct - 1e-9)) best = { from: s, to: s + len, ct: cost / len, why: sunny * 2 > len ? 'surplus' : 'cheap' };
  }
  return best;
}

// One consumer, one tick -> {action: 'on'|'off'|null, status, reason, hold}. The caller has already refused stale readings, holds and foreign control.
// x: {on, kW (net surplus, negative = drawn from grid or battery), ownKW (null = unknown), price (ct, null = unknown), inWindow, coldOk, forced (deadline)}
// c: consumer settings; hold: {above, below} = since when; rt: {lastOnAt, lastOffAt}; times in seconds.
function decide(c, x, hold, rt, now) {
  const price = c.maxCt === null ? false : x.price === null ? null : x.price <= c.maxCt;
  const out = (status, h = {}, action = null, reason = null) => ({ action, status, reason, hold: h });
  if (x.on) {
    const off = (reason, h) => (rt.lastOnAt && now - rt.lastOnAt < c.minRunMin * 60 ? out('minRun', h) : out('stopping', h, 'off', reason));
    if (!x.inWindow) return off({ k: 'window' }, {});
    if (!x.coldOk) return off({ k: 'cold' }, {});
    if (x.forced || price === true) return out('running');
    // available = what the house has to spare plus what the consumer itself takes
    const have = c.onKW === null || x.ownKW === null ? null : x.kW + x.ownKW;
    const low = c.onKW === null ? true : have === null ? null : have < c.onKW - c.hystKW;
    if (low === false) return out('running');
    if (low === null || price === null) return out('unclear'); // unknown own power or price: no command
    const below = hold.below ?? now;
    return now - below < DWELL_S ? out('running', { below }) : off({ k: c.onKW === null ? 'done' : 'noSurplus' }, { below });
  }
  if (!x.inWindow) return out('window');
  if (!x.coldOk) return out('warm');
  const above = c.onKW !== null && x.kW >= c.onKW ? hold.above ?? now : null;
  const h = above === null ? {} : { above };
  const reason = x.forced ? { k: 'deadline' } : price === true ? { k: 'price', v: x.price } : above !== null && now - above >= DWELL_S ? { k: 'surplus', v: x.kW } : null;
  if (!reason) return out('waiting', h);
  if (rt.lastOffAt && now - rt.lastOffAt < c.minPauseMin * 60) return out('minPause', h);
  return out('toStart', h, 'on', reason);
}

module.exports = { decide, DWELL_S, SLOT, WINDOW_DAYS, MIN_DAYS, str, parse, shift, dayInfo, coveredDays, learn, expectedDayKWh, expectedSlots, simulate, cheapMask, solarMask, batteryTarget, inRange, minutesOf, inQuiet, suggest };
