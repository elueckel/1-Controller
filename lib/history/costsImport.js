'use strict';

// Parser for imported energy and price series (P2), pure: no db, no clock, no network, no files. The text is untrusted; every row is validated.
// CSV: delimiter ; , or tab, decimal comma or point, optional header, time as ISO (with or without offset), DD.MM.YYYY [HH:MM[:SS]] or epoch seconds.
// A row becomes slot rows { t, v } on the 15-minute grid: energy v = Wh in the slot, price v = net ct/kWh.
// parseEnergyCharts() reads the JSON of the public price API ({unix_seconds, price, unit}); it only parses what it is handed, it never fetches.

const { zonedMs, localMinutes } = require('../core/time');
const { localDate } = require('../core/astro');
const { addDays } = require('../core/holidays');

const SLOT = 900;
const LIMITS = { lines: 200000, bytes: 8 * 1024 * 1024, chunkBytes: 48 * 1024, detectBytes: 8 * 1024, ecChunk: 2000, reasons: 20, cols: 40, cell: 64, counterGapS: 7 * 86400 };
const T_MIN = Date.UTC(2010, 0, 1) / 1000;
const T_AHEAD = 3 * 86400;
const WH_SLOT_MAX = 1e6;           // 1 MWh in a quarter hour is not a household
const CT_RANGE = [-100, 500];      // net ct/kWh (-1000 .. 5000 EUR/MWh)
const ENERGY_UNITS = ['kwh', 'wh', 'w', 'kw', 'counter_kwh'];
const PRICE_UNITS = ['eur_mwh', 'ct_kwh', 'eur_kwh'];
const INTERVALS = [15, 60, 'day'];

const fail = (status, msg) => { throw Object.assign(new Error(msg), { status }); };

// ---- cells

const clean = (s) => String(s).replace(/^﻿/, '').replace(/[ \s]+/g, ' ').trim().replace(/^"(.*)"$/s, '$1').trim();

// one line -> cells; double quotes protect the delimiter, "" is a quote
function split(line, d) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i += 1; } else q = false; } else cur += c; } else if (c === '"') q = true;
    else if (c === d) { out.push(cur); cur = ''; if (out.length > LIMITS.cols) return out; } else cur += c;
  }
  out.push(cur);
  return out;
}

// "1.234,5", "1,234.5", "12,5", "12.5", "-3" -> number, else NaN (no exponent, no letters)
function num(cell) {
  let s = clean(cell).replace(/ /g, '');
  if (!s || s.length > LIMITS.cell) return NaN;
  const c = s.lastIndexOf(',');
  const p = s.lastIndexOf('.');
  if (c >= 0 && p >= 0) s = c > p ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (c >= 0) s = s.replace(',', '.');
  return /^[+-]?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}

// ---- time

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i;
const DE = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;

function validDate(y, m, d) {
  const x = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && y <= 2100 && x.getUTCFullYear() === y && x.getUTCMonth() === m - 1 && x.getUTCDate() === d;
}

// The local wall clock to instants: [] (does not exist: spring gap), [t] or [early, late] (the hour that happens twice in autumn)
function localInstants(date, minute, tz) {
  const want = Date.UTC(date.year, date.month - 1, date.day) / 60000 + minute;
  const got = (ms) => { const dt = new Date(ms); const l = localDate(dt, tz); return Date.UTC(l.year, l.month - 1, l.day) / 60000 + localMinutes(dt, tz); };
  const base = zonedMs(date, minute, tz);
  const hits = [base - 3600000, base, base + 3600000].filter((ms) => got(ms) === want);
  return [...new Set(hits)].sort((a, b) => a - b).map((ms) => Math.round(ms / 1000));
}

// text -> { sec, dateOnly, date } | { error }. state.amb (array of "YYYY-MM-DD HH:MM" seen in the double hour) decides early / late in file order.
function parseTime(text, tz, state) {
  const s = clean(text);
  if (/^\d{9,10}$/.test(s)) return { sec: Number(s), dateOnly: false };
  let y; let mo; let d; let h = 0; let mi = 0; let se = 0; let off = null; let hasTime = false;
  let m = ISO.exec(s);
  if (m) { [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]; if (m[4] !== undefined) { hasTime = true; h = Number(m[4]); mi = Number(m[5]); se = m[6] === undefined ? 0 : Number(m[6]); } if (m[7]) off = m[7].toUpperCase() === 'Z' ? 0 : (m[7][0] === '-' ? -1 : 1) * (Number(m[7].slice(1, 3)) * 60 + Number(m[7].replace(':', '').slice(3, 5) || 0)); } else {
    m = DE.exec(s);
    if (!m) return { error: 'unknown time format' };
    [d, mo, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (m[4] !== undefined) { hasTime = true; h = Number(m[4]); mi = Number(m[5]); se = m[6] === undefined ? 0 : Number(m[6]); }
  }
  if (!validDate(y, mo, d) || h > 23 || mi > 59 || se > 59) return { error: 'not a valid date or time' };
  const date = { year: y, month: mo, day: d };
  if (off !== null) return { sec: Date.UTC(y, mo - 1, d, h, mi, se) / 1000 - off * 60, dateOnly: false };
  if (se) return { error: 'seconds are not supported' };
  const hits = localInstants(date, h * 60 + mi, tz);
  if (!hits.length) return { error: 'this local time does not exist (clock change in spring)' };
  if (hits.length === 1) return { sec: hits[0], dateOnly: !hasTime, date };
  // the hour that happens twice: first occurrence in the file is the early one (+02:00), the second the late one (+01:00)
  const key = `${y}-${mo}-${d} ${h}:${mi}`;
  const seen = state.amb.filter((k) => k === key).length;
  if (seen >= 2) return { error: 'this local time appears more than twice (clock change in autumn)' };
  if (state.amb.length < 400) state.amb.push(key);
  return { sec: hits[seen], dateOnly: false, date };
}

// ---- detection (first lines of a file)

const HEAD_TIME = /zeit|time|datum|date|von|start|ende|end|unix|stamp/i;
const HEAD_VALUE = /kwh|wh|\bkw\b|\bw\b|leistung|energie|preis|price|wert|value|verbrauch|ertrag|bezug|einspeis|eur|ct/i;

function guessUnit(h) {
  const s = String(h).toLowerCase().replace(/\s/g, '');
  if (/(€|eur)\/mwh/.test(s)) return 'eur_mwh';
  if (/ct\/kwh|cent\/kwh/.test(s)) return 'ct_kwh';
  if (/(€|eur)\/kwh/.test(s)) return 'eur_kwh';
  if (/kwh/.test(s)) return 'kwh';
  if (/\bwh\b|\(wh\)|\[wh\]/.test(s)) return 'wh';
  if (/\bkw\b|\(kw\)|\[kw\]/.test(s)) return 'kw';
  if (/\bw\b|\(w\)|\[w\]/.test(s)) return 'w';
  return null;
}

// text (first lines) -> { delimiter, header, columns, timeCol, timeCol2, valueCol, unit, sample:[[cell]] }; throws {status:400}
function detect(text, tz = 'UTC') {
  if (typeof text !== 'string' || !text.trim()) fail(400, 'text must not be empty');
  if (Buffer.byteLength(text) > LIMITS.detectBytes) fail(413, 'sample is too large');
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#')).slice(0, 12);
  if (!lines.length) fail(400, 'no lines');
  const counts = { ';': 0, ',': 0, '\t': 0 };
  for (const d of Object.keys(counts)) counts[d] = split(lines[0], d).length;
  // the delimiter that gives the most columns; a comma only wins if nothing else splits (decimal commas are common)
  const delimiter = counts[';'] > 1 ? ';' : counts['\t'] > 1 ? '\t' : counts[','] > 1 ? ',' : ';';
  const rows = lines.map((l) => split(l, delimiter).map(clean));
  const width = Math.min(rows[0].length, LIMITS.cols);
  const st = { amb: [] };
  const isTime = (c) => c !== undefined && !parseTime(c, tz, st).error;
  const header = !rows[0].some((c, i) => i < width && isTime(c)) ? true : false;
  const data = rows.slice(header ? 1 : 0, (header ? 1 : 0) + 5);
  const columns = header ? rows[0].slice(0, width) : Array.from({ length: width }, (_, i) => String(i + 1));
  let timeCol = -1;
  for (let i = 0; i < width && timeCol < 0; i += 1) if (data.length && data.every((r) => isTime(r[i]))) timeCol = i;
  let timeCol2 = null;
  if (timeCol >= 0 && data.length && data.every((r) => r[timeCol + 1] !== undefined && /^\d{1,2}:\d{2}(:\d{2})?$/.test(r[timeCol + 1])) && data.every((r) => parseTime(r[timeCol], tz, st).dateOnly)) timeCol2 = timeCol + 1;
  let valueCol = -1;
  for (let i = 0; i < width && valueCol < 0; i += 1) if (i !== timeCol && i !== timeCol2 && header && HEAD_VALUE.test(columns[i]) && !HEAD_TIME.test(columns[i]) && data.every((r) => !Number.isNaN(num(r[i])))) valueCol = i;
  for (let i = 0; i < width && valueCol < 0; i += 1) if (i !== timeCol && i !== timeCol2 && data.length && data.every((r) => !Number.isNaN(num(r[i])))) valueCol = i;
  return { delimiter, header, columns, timeCol: timeCol < 0 ? null : timeCol, timeCol2, valueCol: valueCol < 0 ? null : valueCol, unit: header && valueCol >= 0 ? guessUnit(columns[valueCol]) : null, sample: data.map((r) => r.slice(0, width)) };
}

// ---- configuration

const isIdx = (v) => Number.isInteger(v) && v >= 0 && v < LIMITS.cols;

// create body -> clean config; throws {status:400}. energy: unit kwh|wh|w|kw|counter_kwh, interval 15|60|'day'; price: unit eur_mwh|ct_kwh|eur_kwh, interval 15|60.
function config(b) {
  const o = {};
  o.kind = b.kind;
  if (o.kind !== 'energy' && o.kind !== 'price') fail(400, 'kind must be energy or price');
  o.format = b.format === undefined ? 'csv' : b.format;
  if (o.format !== 'csv' && !(o.format === 'energycharts' && o.kind === 'price')) fail(400, 'format must be csv (energycharts only for prices)');
  o.interval = typeof b.interval === 'string' && /^\d+$/.test(b.interval) ? Number(b.interval) : b.interval;
  if (!INTERVALS.includes(o.interval) || (o.kind === 'price' && o.interval === 'day')) fail(400, o.kind === 'price' ? 'interval must be 15 or 60 minutes' : 'interval must be 15, 60 or day');
  o.unit = b.unit;
  if (o.format === 'energycharts') o.unit = 'eur_mwh';
  if (!(o.kind === 'energy' ? ENERGY_UNITS : PRICE_UNITS).includes(o.unit)) fail(400, `unit must be one of ${(o.kind === 'energy' ? ENERGY_UNITS : PRICE_UNITS).join(', ')}`);
  o.stamp = b.stamp === undefined ? 'start' : b.stamp;
  if (o.stamp !== 'start' && o.stamp !== 'end') fail(400, 'stamp must be start or end');
  if (o.format === 'csv') {
    o.delimiter = b.delimiter === undefined ? ';' : b.delimiter;
    if (![';', ',', '\t'].includes(o.delimiter)) fail(400, 'delimiter must be ; , or tab');
    if (!isIdx(b.timeCol) || !isIdx(b.valueCol) || b.timeCol === b.valueCol) fail(400, 'timeCol and valueCol must be different column numbers (0 based)');
    o.timeCol = b.timeCol;
    o.valueCol = b.valueCol;
    if (b.timeCol2 !== undefined && b.timeCol2 !== null) { if (!isIdx(b.timeCol2) || b.timeCol2 === b.timeCol || b.timeCol2 === b.valueCol) fail(400, 'timeCol2 must be another column number'); o.timeCol2 = b.timeCol2; }
    o.header = b.header === undefined ? true : b.header;
    if (typeof o.header !== 'boolean') fail(400, 'header must be true or false');
  }
  return o;
}

// ---- rows

const dayStart = (date, tz) => Math.round(zonedMs(date, 0, tz) / 1000);

// spread `wh` over the 15-minute slots of [a, b); weights = overlap seconds, or a custom weight per slot. -> [{t, v}]
function spread(a, b, wh, weight) {
  const out = [];
  let total = 0;
  const w = [];
  for (let t = Math.floor(a / SLOT) * SLOT; t < b; t += SLOT) {
    const ov = Math.min(b, t + SLOT) - Math.max(a, t);
    if (ov <= 0) continue;
    const x = weight ? weight(t, ov) : ov;
    w.push([t, x]); total += x;
  }
  if (total <= 0) { total = 0; for (const e of w) { e[1] = 1; total += 1; } } // no daylight at all: plain spread
  for (const [t, x] of w) out.push({ t, v: (wh * x) / total });
  return out;
}

// lines (array of strings of one piece) -> { rows:[{t,v}], accepted, rejected:[{line, reason}] }; state is updated in place:
//   state = { lines (count so far), amb:[], prev: {t, v}|null (counter), first: true (header not skipped yet) }
// deps = { tz, now (ms), daylight(date) -> [sunriseSec, sunsetSec] | null (PV of a day value only) }
function parseLines(lines, cfg, state, deps) {
  const tz = deps.tz || 'UTC';
  const nowSec = Math.floor((deps.now || Date.now)() / 1000);
  const rows = [];
  const rejected = [];
  let accepted = 0;
  const reject = (line, reason) => { rejected.push({ line, reason }); };
  for (const raw of lines) {
    const text = raw.replace(/^﻿/, '');
    if (!text.trim() || text.trim().startsWith('#')) continue;
    state.lines += 1;
    const line = state.lines;
    if (state.lines > LIMITS.lines) fail(413, `more than ${LIMITS.lines} lines`);
    if (state.first) { state.first = false; if (cfg.header) continue; }
    const cells = split(text, cfg.delimiter);
    if (cells.length > LIMITS.cols) { reject(line, 'too many columns'); continue; }
    const tc = cells[cfg.timeCol];
    const vc = cells[cfg.valueCol];
    if (tc === undefined || vc === undefined) { reject(line, 'column missing'); continue; }
    const tt = cfg.timeCol2 !== undefined && cells[cfg.timeCol2] !== undefined ? `${clean(tc)} ${clean(cells[cfg.timeCol2])}` : tc;
    const tm = parseTime(tt, tz, state);
    if (tm.error) { reject(line, tm.error); continue; }
    const v = num(vc);
    if (Number.isNaN(v)) { reject(line, 'value is not a number'); continue; }
    if (cfg.kind === 'price') {
      const ct = cfg.unit === 'eur_mwh' ? v / 10 : cfg.unit === 'eur_kwh' ? v * 100 : v;
      const out = priceRow(tm.sec, ct, cfg, nowSec);
      if (out.error) { reject(line, out.error); continue; }
      rows.push(...out.rows); accepted += 1;
      continue;
    }
    const out = energyRow(tm, v, cfg, state, { tz, nowSec, daylight: deps.daylight, pv: deps.pv });
    if (out.error) { reject(line, out.error); continue; }
    rows.push(...out.rows); accepted += 1;
  }
  return { rows, accepted, rejected };
}

function inRange(sec, nowSec) { return sec >= T_MIN && sec <= nowSec + T_AHEAD; }

// price at `sec` (stamp), ct net per kWh
function priceRow(sec, ct, cfg, nowSec) {
  const len = cfg.interval * 60;
  const start = cfg.stamp === 'end' ? sec - len : sec;
  if (start % SLOT !== 0) return { error: 'time is not on a quarter hour' };
  if (!inRange(start, nowSec)) return { error: 'time outside 2010 until 3 days ahead' };
  if (!Number.isFinite(ct) || ct < CT_RANGE[0] || ct > CT_RANGE[1]) return { error: `price outside ${CT_RANGE[0]} to ${CT_RANGE[1]} ct/kWh` };
  const rows = [];
  for (let t = start; t < start + len; t += SLOT) rows.push({ t, v: ct });
  return { rows };
}

function energyRow(tm, v, cfg, state, deps) {
  const { tz, nowSec } = deps;
  if (cfg.unit === 'counter_kwh') {
    // cumulative meter in kWh: the difference to the previous reading is the energy since then
    const cur = { t: tm.sec, v };
    const prev = state.prev;
    state.prev = cur;
    if (!prev) return { rows: [] };
    if (!inRange(cur.t, nowSec) || !inRange(prev.t, nowSec)) return { error: 'time outside 2010 until 3 days ahead' };
    if (cur.t <= prev.t) return { error: 'readings are not in time order' };
    if (cur.v < prev.v) return { error: 'meter went down (reset); the interval is skipped' };
    if (cur.t - prev.t > LIMITS.counterGapS) return { error: 'gap between readings is longer than 7 days' };
    const wh = (cur.v - prev.v) * 1000;
    if (wh > WH_SLOT_MAX * Math.ceil((cur.t - prev.t) / SLOT)) return { error: 'energy out of range' };
    return { rows: spread(prev.t, cur.t, wh) };
  }
  let a; let b;
  if (cfg.interval === 'day') {
    // a day value: the local day; with an end stamp and a time the instant just before it names the day
    const date = tm.dateOnly ? tm.date : localDate(new Date((cfg.stamp === 'end' ? tm.sec - 1 : tm.sec) * 1000), tz);
    a = dayStart(date, tz);
    b = dayStart(addDays(date.year, date.month, date.day, 1), tz);
  } else {
    const len = cfg.interval * 60;
    a = cfg.stamp === 'end' ? tm.sec - len : tm.sec;
    if (a % SLOT !== 0) return { error: 'time is not on a quarter hour' };
    b = a + len;
  }
  if (!inRange(a, nowSec)) return { error: 'time outside 2010 until 3 days ahead' };
  if (!Number.isFinite(v) || v < 0) return { error: 'negative values are not accepted' };
  const hours = (b - a) / 3600;
  const wh = cfg.unit === 'kwh' ? v * 1000 : cfg.unit === 'wh' ? v : cfg.unit === 'kw' ? v * 1000 * hours : v * hours; // w: mean power
  if (wh > WH_SLOT_MAX * Math.ceil((b - a) / SLOT)) return { error: 'energy out of range' };
  // a day value of PV is spread over the daylight only (sunrise to sunset), everything else evenly
  let weight = null;
  if (cfg.interval === 'day' && deps.pv && deps.daylight) {
    const date = localDate(new Date(a * 1000), tz);
    const sun = deps.daylight(date);
    if (sun && sun[0] && sun[1] > sun[0]) weight = (t) => Math.max(0, Math.min(t + SLOT, sun[1]) - Math.max(t, sun[0]));
  }
  return { rows: spread(a, b, wh, weight) };
}

// ---- Energy-Charts JSON (parser only)

// json {unix_seconds:[...], price:[...], unit:'EUR/MWh'} -> { rows:[{t, v}] (ct/kWh net per slot), accepted, rejected:[{line, reason}] }
// interval in minutes (15 or 60) of every value; unknown = guessed from the first two timestamps. Values that are null or out of range are rejected one by one.
function parseEnergyCharts(json, { interval = null, now = Date.now } = {}) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) fail(400, 'JSON object expected');
  const ts = json.unix_seconds;
  const pr = json.price;
  if (!Array.isArray(ts) || !Array.isArray(pr) || ts.length !== pr.length) fail(400, 'unix_seconds and price must be lists of the same length');
  if (ts.length > LIMITS.lines) fail(413, `more than ${LIMITS.lines} values`);
  if (json.unit !== undefined && !/^eur\s*\/\s*mwh$/i.test(String(json.unit))) fail(400, 'unit must be EUR/MWh');
  let step = interval ? interval * 60 : null;
  if (!step) step = ts.length > 1 && ts[1] - ts[0] >= 3600 ? 3600 : SLOT;
  if (step !== SLOT && step !== 3600) fail(400, 'interval must be 15 or 60 minutes');
  const nowSec = Math.floor(now() / 1000);
  const cfg = { interval: step / 60, stamp: 'start' };
  const rows = [];
  const rejected = [];
  let accepted = 0;
  for (let i = 0; i < ts.length; i += 1) {
    const t = ts[i];
    const p = pr[i];
    if (!Number.isInteger(t)) { rejected.push({ line: i + 1, reason: 'time is not a whole number of seconds' }); continue; }
    if (typeof p !== 'number' || !Number.isFinite(p)) { rejected.push({ line: i + 1, reason: 'no price' }); continue; }
    const out = priceRow(t, p / 10, cfg, nowSec);
    if (out.error) { rejected.push({ line: i + 1, reason: out.error }); continue; }
    rows.push(...out.rows); accepted += 1;
  }
  return { rows, accepted, rejected };
}

module.exports = { LIMITS, SLOT, ENERGY_UNITS, PRICE_UNITS, INTERVALS, num, split, parseTime, detect, config, parseLines, parseEnergyCharts, spread };
