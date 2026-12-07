'use strict';

// Electricity tariffs, pure (no db, no clock): validation of the `tariffs` setting and the price of every 15-minute slot of a local day.
// Shape: { buy: Period[], feed: Period[] }, Period = { id, name, from:'YYYY-MM-DD', to:'YYYY-MM-DD'|null (exclusive, null = open), kind:'fixed'|'tou',
//   ct (fixed: gross ct/kWh), zones:[{id,name,ct}], defaultZone, windows:[{zone, days:[1..7], from:'HH:MM', to:'HH:MM', months?:[1..12]}], holidaysAsSunday? }
// base (buy only, optional): { eur, per:'day'|'month'|'year' } = standing charge (Grundpreis), gross; read at query time (baseFeeCt), never part of a slot price.
// Prices are gross ct/kWh. A day without a period has no price (NaN): kWh are still shown, the money is not.
// P2: kind 'spot' (exchange price) takes its net price per slot from imported price series (deps.spot); no call to the outside. zones/windows of a spot period are a net surcharge per zone.
//   spot: { adderNetCt, vatPct (buy only), factor (feed only, default 1), fallbackCt }; zeroWhenNegative (feed): no payment while the exchange price is below zero.

const { zonedMs, localMinutes } = require('../core/time');
const { addDays, weekdayOf } = require('../core/holidays');

const SLOT = 900;
const SIDES = ['buy', 'feed'];
const KINDS = ['fixed', 'tou', 'spot'];
const MAX = { periods: 50, zones: 8, windows: 48 };
const CT = [-100, 500];
const BASE_PER = ['day', 'month', 'year'];
const PERIOD_KEYS = new Set(['id', 'name', 'from', 'to', 'kind', 'ct', 'zones', 'defaultZone', 'windows', 'holidaysAsSunday', 'spot', 'zeroWhenNegative', 'base']);
const ID = /^[A-Za-z0-9_-]{1,40}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;

const fail = (path, msg) => { throw new Error(`${path}: ${msg}`); };
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const dateOk = (s) => {
  const m = typeof s === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
};
const minOf = (s) => { const m = typeof s === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const name = (p, v) => { if (typeof v !== 'string' || !v.trim() || v.length > 60 || CONTROL.test(v)) fail(p, 'must be a name of 1 to 60 characters without control characters'); return v.trim(); };
const ct = (p, v) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < CT[0] || v > CT[1]) fail(p, `must be a number from ${CT[0]} to ${CT[1]}`); return v; };

function period(side, i, b) {
  const p = `${side}[${i}]`;
  if (!isObj(b)) fail(p, 'must be an object');
  for (const k of Object.keys(b)) if (!PERIOD_KEYS.has(k)) fail(`${p}.${k}`, 'unknown key');
  if (typeof b.id !== 'string' || !ID.test(b.id)) fail(`${p}.id`, 'must be 1 to 40 letters, digits, - or _');
  const out = { id: b.id, name: name(`${p}.name`, b.name) };
  if (!dateOk(b.from)) fail(`${p}.from`, 'must be a date YYYY-MM-DD');
  out.from = b.from;
  if (b.to === null || b.to === undefined || b.to === '') out.to = null;
  else {
    if (!dateOk(b.to)) fail(`${p}.to`, 'must be a date YYYY-MM-DD or empty');
    if (b.to <= b.from) fail(`${p}.to`, 'must be after from');
    out.to = b.to;
  }
  if (!KINDS.includes(b.kind)) fail(`${p}.kind`, 'must be fixed, tou or spot');
  out.kind = b.kind;
  // standing charge (Grundpreis), gross euro per day / month / year; the buy side only, any kind
  if (b.base !== undefined && b.base !== null) {
    if (side !== 'buy') fail(`${p}.base`, 'feed-in has no base fee');
    if (!isObj(b.base)) fail(`${p}.base`, 'must be an object {eur, per}');
    for (const k of Object.keys(b.base)) if (k !== 'eur' && k !== 'per') fail(`${p}.base.${k}`, 'unknown key');
    if (typeof b.base.eur !== 'number' || !Number.isFinite(b.base.eur) || b.base.eur < 0 || b.base.eur > 2000) fail(`${p}.base.eur`, 'must be a number from 0 to 2000');
    if (!BASE_PER.includes(b.base.per)) fail(`${p}.base.per`, 'must be day, month or year');
    out.base = { eur: b.base.eur, per: b.base.per };
  }
  if (b.zeroWhenNegative !== undefined) {
    if (typeof b.zeroWhenNegative !== 'boolean') fail(`${p}.zeroWhenNegative`, 'must be true or false');
    if (side !== 'feed' || b.kind === 'tou') fail(`${p}.zeroWhenNegative`, 'only for feed periods of kind fixed or spot');
    if (b.zeroWhenNegative) out.zeroWhenNegative = true;
  }
  if (b.kind !== 'spot' && b.spot !== undefined) fail(`${p}.spot`, 'only for kind spot');
  if (b.kind === 'fixed') {
    out.ct = ct(`${p}.ct`, b.ct);
    for (const k of ['zones', 'defaultZone', 'windows', 'holidaysAsSunday']) if (b[k] !== undefined) fail(`${p}.${k}`, 'only for kind tou');
    return out;
  }
  if (b.kind === 'spot') {
    if (!isObj(b.spot)) fail(`${p}.spot`, 'required for kind spot (the exchange price is not available yet without it)');
    if (b.ct !== undefined) fail(`${p}.ct`, 'only for kind fixed');
    const sp = b.spot;
    const allowed = side === 'buy' ? ['adderNetCt', 'vatPct', 'fallbackCt'] : ['adderNetCt', 'factor', 'fallbackCt'];
    for (const k of Object.keys(sp)) if (!allowed.includes(k)) fail(`${p}.spot.${k}`, side === 'feed' && k === 'vatPct' ? 'feed-in has no VAT' : 'unknown key');
    const num = (k, lo, hi, def) => {
      const v = sp[k] === undefined ? def : sp[k];
      if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) fail(`${p}.spot.${k}`, `must be a number from ${lo} to ${hi}`);
      return v;
    };
    out.spot = { adderNetCt: num('adderNetCt', -50, 100, 0) };
    if (side === 'buy') out.spot.vatPct = num('vatPct', 0, 30, undefined);
    else out.spot.factor = num('factor', 0, 2, 1);
    out.spot.fallbackCt = num('fallbackCt', CT[0], CT[1], undefined);
    if (b.zones === undefined) {
      for (const k of ['defaultZone', 'windows', 'holidaysAsSunday']) if (b[k] !== undefined) fail(`${p}.${k}`, 'needs zones');
      return out;
    }
  }
  if (b.ct !== undefined) fail(`${p}.ct`, 'only for kind fixed');
  zoneBlock(p, b, out);
  return out;
}

// zones, defaultZone, windows, holidaysAsSunday of a tou period (zone ct = price) or a spot period (zone ct = net surcharge)
function zoneBlock(p, b, out) {
  if (!Array.isArray(b.zones) || !b.zones.length || b.zones.length > MAX.zones) fail(`${p}.zones`, `must hold 1 to ${MAX.zones} zones`);
  const ids = new Set();
  out.zones = b.zones.map((z, k) => {
    const zp = `${p}.zones[${k}]`;
    if (!isObj(z)) fail(zp, 'must be an object');
    for (const key of Object.keys(z)) if (!['id', 'name', 'ct'].includes(key)) fail(`${zp}.${key}`, 'unknown key');
    if (typeof z.id !== 'string' || !/^[A-Za-z0-9_-]{1,12}$/.test(z.id)) fail(`${zp}.id`, 'must be 1 to 12 letters, digits, - or _');
    if (ids.has(z.id)) fail(`${zp}.id`, 'duplicate zone id');
    ids.add(z.id);
    return { id: z.id, name: name(`${zp}.name`, z.name), ct: ct(`${zp}.ct`, z.ct) };
  });
  if (typeof b.defaultZone !== 'string' || !ids.has(b.defaultZone)) fail(`${p}.defaultZone`, 'must name one of the zones');
  out.defaultZone = b.defaultZone;
  const wins = b.windows === undefined ? [] : b.windows;
  if (!Array.isArray(wins) || wins.length > MAX.windows) fail(`${p}.windows`, `must be a list of at most ${MAX.windows} windows`);
  out.windows = wins.map((w, k) => {
    const wp = `${p}.windows[${k}]`;
    if (!isObj(w)) fail(wp, 'must be an object');
    for (const key of Object.keys(w)) if (!['zone', 'days', 'from', 'to', 'months'].includes(key)) fail(`${wp}.${key}`, 'unknown key');
    if (!ids.has(w.zone)) fail(`${wp}.zone`, 'must name one of the zones');
    const list = (key, lo, hi, optional) => {
      if (w[key] === undefined && optional) return undefined;
      if (!Array.isArray(w[key]) || !w[key].length || w[key].some((d) => !Number.isInteger(d) || d < lo || d > hi) || new Set(w[key]).size !== w[key].length) fail(`${wp}.${key}`, `must be a list of different whole numbers from ${lo} to ${hi}`);
      return [...w[key]].sort((a, c) => a - c);
    };
    const days = list('days', 1, 7);
    const months = list('months', 1, 12, true);
    const f = minOf(w.from);
    const to = minOf(w.to);
    if (f === null) fail(`${wp}.from`, 'must be HH:MM');
    if (to === null) fail(`${wp}.to`, 'must be HH:MM');
    if (f === to) fail(`${wp}.to`, 'must differ from from');
    return { zone: w.zone, days, from: w.from, to: w.to, ...(months ? { months } : {}) };
  });
  if (b.holidaysAsSunday !== undefined && typeof b.holidaysAsSunday !== 'boolean') fail(`${p}.holidaysAsSunday`, 'must be true or false');
  if (b.holidaysAsSunday) out.holidaysAsSunday = true;
}

// body -> clean tariffs, or throws Error('buy[2].to: ...')
function validateTariffs(body) {
  if (!isObj(body)) throw new Error('body must be an object');
  for (const k of Object.keys(body)) if (!SIDES.includes(k)) fail(k, 'unknown key');
  const out = {};
  for (const side of SIDES) {
    const list = body[side] === undefined ? [] : body[side];
    if (!Array.isArray(list) || list.length > MAX.periods) fail(side, `must be a list of at most ${MAX.periods} periods`);
    const clean = list.map((b, i) => period(side, i, b));
    const seen = new Set();
    clean.forEach((c, i) => { if (seen.has(c.id)) fail(`${side}[${i}].id`, 'duplicate id'); seen.add(c.id); });
    // overlap: sorted by start, each period must end (exclusive) before the next one starts; gaps are fine
    const order = clean.map((c, i) => i).sort((a, b) => (clean[a].from < clean[b].from ? -1 : clean[a].from > clean[b].from ? 1 : a - b));
    for (let k = 1; k < order.length; k += 1) {
      const prev = clean[order[k - 1]];
      const cur = clean[order[k]];
      if (prev.to === null || prev.to > cur.from) fail(`${side}[${order[k]}].from`, `overlaps ${side}[${order[k - 1]}]`);
    }
    out[side] = order.map((i) => clean[i]);
  }
  return out;
}

const empty = () => ({ buy: [], feed: [] });
const ymd = (d) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
const periodFor = (list, date) => (list || []).find((p) => p.from <= date && (p.to === null || date < p.to)) || null;
const isoWeekday = (d) => { const w = weekdayOf(d.year, d.month, d.day); return w === 0 ? 7 : w; }; // 1 = Monday .. 7 = Sunday

// Prices of the slots of one local day. date {year,month,day}; deps.holiday(date) -> bool; deps.spot(tSec) -> net exchange price in ct/kWh of the slot starting at tSec, or null/undefined (unknown).
// -> { t0, n, ct: Float64Array(n) (NaN = no tariff), zone: Array(n) (zone id or null), est: Uint8Array(n) (1 = price estimated: exchange price missing), periodId }
function dayPrices(tariffs, side, date, tz, deps = {}) {
  const t0 = Math.round(zonedMs(date, 0, tz) / 1000);
  const t1 = Math.round(zonedMs(addDays(date.year, date.month, date.day, 1), 0, tz) / 1000);
  const n = Math.round((t1 - t0) / SLOT); // 96, 92 or 100
  const out = { t0, n, ct: new Float64Array(n).fill(NaN), zone: new Array(n).fill(null), est: new Uint8Array(n), periodId: null };
  const p = periodFor((tariffs || empty())[side], ymd(date));
  if (!p) return out;
  out.periodId = p.id;
  const spotAt = (k) => { const v = deps.spot ? deps.spot(t0 + k * SLOT) : null; return typeof v === 'number' && Number.isFinite(v) ? v : null; };
  if (p.kind === 'fixed') {
    out.ct.fill(p.ct);
    if (p.zeroWhenNegative) for (let k = 0; k < n; k += 1) { const b = spotAt(k); if (b === null) out.est[k] = 1; else if (b < 0) out.ct[k] = 0; } // no exchange price: paid, but flagged as estimated
    return out;
  }
  const holiday = deps.holiday || (() => false);
  const dayType = (d) => (p.holidaysAsSunday && holiday(d) ? 7 : isoWeekday(d));
  const today = dayType(date);
  const yesterday = dayType(addDays(date.year, date.month, date.day, -1));
  const byId = new Map((p.zones || []).map((z) => [z.id, z]));
  for (let k = 0; k < n; k += 1) {
    let zone = null;
    if (p.zones) {
      const m = localMinutes(new Date((t0 + k * SLOT) * 1000), tz);
      zone = p.defaultZone;
      for (const w of p.windows) {
        if (w.months && !w.months.includes(date.month)) continue;
        const f = minOf(w.from);
        const to = minOf(w.to);
        // a window over midnight (22:00-06:00): the evening belongs to the listed day, the morning to the day after it
        const hit = f < to ? m >= f && m < to && w.days.includes(today)
          : (m >= f && w.days.includes(today)) || (m < to && w.days.includes(yesterday));
        if (hit) { zone = w.zone; break; }
      }
    }
    out.zone[k] = zone;
    if (p.kind === 'tou') { out.ct[k] = byId.get(zone).ct; continue; }
    // spot: buy = (B + adder + zone surcharge) x (1 + VAT), feed = B x factor + adder (no VAT); B is net ct/kWh and may be negative
    const b = spotAt(k);
    if (b === null) { out.ct[k] = p.spot.fallbackCt; out.est[k] = 1; continue; }
    const add = p.spot.adderNetCt + (zone ? byId.get(zone).ct : 0);
    if (side === 'buy') out.ct[k] = (b + add) * (1 + p.spot.vatPct / 100);
    else out.ct[k] = p.zeroWhenNegative && b < 0 ? 0 : b * p.spot.factor + p.spot.adderNetCt;
  }
  return out;
}

// standing charge of one local day {year,month,day} in cents, pro rata by the real length of the month / year; NaN = no buy period with a base fee
function baseFeeCt(tariffs, date) {
  const p = periodFor((tariffs || empty()).buy, ymd(date));
  if (!p || !p.base) return NaN;
  const days = p.base.per === 'month' ? new Date(Date.UTC(date.year, date.month, 0)).getUTCDate()
    : p.base.per === 'year' ? (new Date(Date.UTC(date.year, 1, 29)).getUTCMonth() === 1 ? 366 : 365) : 1;
  return (p.base.eur * 100) / days;
}

// -> { ct, zone } | null for one instant (tests, previews)
function priceAt(tariffs, side, tSec, tz, deps = {}) {
  const d = require('../core/astro').localDate(new Date(tSec * 1000), tz);
  const day = dayPrices(tariffs, side, d, tz, deps);
  const k = Math.min(day.n - 1, Math.max(0, Math.floor((tSec - day.t0) / SLOT)));
  return Number.isNaN(day.ct[k]) ? null : { ct: day.ct[k], zone: day.zone[k] };
}

module.exports = { SLOT, validateTariffs, dayPrices, priceAt, periodFor, empty, ymd, baseFeeCt };
