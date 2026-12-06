'use strict';

// Pure helpers for the Wunderground 5-day daily forecast (api.weather.com v3 wx forecast daily 5day).
// Day segment 7:00-19:00 local, night segment 19:00-7:00 (the API's own definition). The API empties
// (null) the current day's Day segment after about 15:00; an empty value is never turned into 0.

const { zonedMs } = require('../../core/time');
const { localDate } = require('../../core/astro');
const { addDays } = require('../../core/holidays');

const BASE_URL = 'https://api.weather.com';
const MIN_INTERVAL_MIN = 60; // free key is shared with the station download; hourly is plenty for a 12 h segment forecast
const DAYS_AHEAD = [1, 2, 3, 4]; // day0 = today (maxToday), the 5-day answer has today + 4
const DAY_FIELDS = [['temperatureMax', 'temperature', '°C'], ['temperatureMin', 'temperature', '°C'], ['precipitation', 'precipitation', 'mm'], ['precipChance', 'measurement', '%']];

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const ymd = (d) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
const round2 = (v) => Math.round(v * 100) / 100;
const MAX_CARRY_SEC = 24 * 3600;
const SEG_FIELDS = ['temp', 'precipChance', 'wind', 'cloud', 'qpf'];
const UNSUPPORTED = { unsupported: true }; // rows this provider never supplies (the page says so instead of "unavailable")

// location rounded to 2 decimals (~1 km), like Open-Meteo. The key is part of the query string (the service requires it):
// never log or show the result.
function buildUrl(base, { latitude, longitude }, apiKey) {
  const geocode = `${latitude.toFixed(2)},${longitude.toFixed(2)}`;
  return `${base.replace(/\/+$/, '')}/v3/wx/forecast/daily/5day?geocode=${encodeURIComponent(geocode)}&format=json&units=m&language=de-DE&apiKey=${encodeURIComponent(apiKey)}`;
}

// API JSON -> { segs: [{startSec, endSec, temp, precipChance, wind, cloud, qpf}], days: [{date, max, min, qpf, chance}] } or throws Error('parse')
function parseForecast(json, { tz }) {
  const dp = json && Array.isArray(json.daypart) ? json.daypart[0] : null;
  if (!dp || !Array.isArray(dp.temperature) || !Array.isArray(json.validTimeUtc) || !json.validTimeUtc.length || !json.validTimeUtc.every(Number.isFinite)) throw new Error('parse');
  const at = (a, i) => (Array.isArray(a) ? num(a[i]) : null);
  const days = json.validTimeUtc.map((sec, d) => {
    const date = localDate(new Date(sec * 1000), tz);
    return { date: ymd(date), ymd: date, max: at(json.calendarDayTemperatureMax, d) ?? at(json.temperatureMax, d), min: at(json.calendarDayTemperatureMin, d) ?? at(json.temperatureMin, d), qpf: at(json.qpf, d), chance: null };
  });
  const segs = [];
  for (let i = 0; i < dp.temperature.length && Math.floor(i / 2) < days.length; i++) {
    const day = days[Math.floor(i / 2)];
    const night = i % 2 === 1; // fixed by position: the API keeps the empty current Day segment in place
    const startSec = Math.round(zonedMs(day.ymd, (night ? 19 : 7) * 60, tz) / 1000);
    const endDay = night ? addDays(day.ymd.year, day.ymd.month, day.ymd.day, 1) : day.ymd;
    const endSec = Math.round(zonedMs(endDay, (night ? 7 : 19) * 60, tz) / 1000);
    segs.push({ startSec, endSec, night, temp: at(dp.temperature, i), precipChance: at(dp.precipChance, i), wind: at(dp.windSpeed, i), cloud: at(dp.cloudCover, i), qpf: at(dp.qpf, i) });
  }
  if (segs.length < 2) throw new Error('parse');
  days.forEach((d, k) => {
    const s = segs.slice(2 * k, 2 * k + 2);
    const ch = s.map((x) => x.precipChance).filter((x) => x !== null);
    d.chance = ch.length ? Math.max(...ch) : null;
    if (d.qpf === null) { const q = s.map((x) => x.qpf).filter((x) => x !== null); d.qpf = q.length ? round2(q.reduce((a, b) => a + b, 0)) : null; }
    delete d.ymd;
  });
  return { segs, days };
}

// Carry-forward without an extra call: the API empties the current Day segment after ~15:00 and drops the Night
// segment that began yesterday evening before ~07:00. A field that is newly null keeps the earlier value of the same
// segment; a still running old segment missing from the answer is put in front. A cache older than 24 h is never
// used; without an earlier value the field stays null (nothing is invented). Pure: returns a new object.
function mergeForecast(prev, next, nowSec, prevAtMs) {
  if (!prev || !Array.isArray(prev.segs) || !(prevAtMs > 0) || nowSec - prevAtMs / 1000 > MAX_CARRY_SEC) return next;
  const old = new Map(prev.segs.map((s) => [s.startSec, s]));
  const segs = next.segs.map((s) => {
    const o = old.get(s.startSec);
    if (!o) return s;
    const m = { ...s };
    for (const f of SEG_FIELDS) if (m[f] === null && typeof o[f] === 'number') m[f] = o[f];
    return m;
  });
  const first = next.segs[0].startSec;
  const lead = prev.segs.filter((s) => s.startSec < first && s.endSec > nowSec);
  return { ...next, segs: [...lead, ...segs] };
}

// fc -> rows [field, capability, unit, value|null, attrs] in the shape of the Open-Meteo rows (same field names).
// Fields the daily API cannot supply are null (-> unavailable). pvEnergy rows only when a kWp is configured, like Open-Meteo.
function rowsFrom(fc, { nowMs, tz, kWp = 0 }) {
  const nowSec = Math.floor(nowMs / 1000);
  const todayStr = ymd(localDate(new Date(nowMs), tz));
  const cur = fc.segs.find((s) => s.startSec <= nowSec && nowSec < s.endSec) || null;
  const over = (h) => { // segments touching [now, now+h]; null when the data does not reach that far
    const to = nowSec + h * 3600;
    return fc.segs.length && fc.segs[fc.segs.length - 1].endSec >= to ? fc.segs.filter((s) => s.endSec > nowSec && s.startSec < to) : null;
  };
  const agg = (list, fn) => { const v = (list || []).map((s) => s.temp).filter((x) => x !== null); return v.length ? fn(v) : null; };
  const today = fc.days.findIndex((d) => d.date === todayStr);
  const rows = [
    ['temperature.now', 'temperature', '°C', null, UNSUPPORTED],
    // min6h only when the window touches a Night segment (the Day value is the maximum, not a minimum)
    ['temperature.min6h', 'temperature', '°C', (over(6) || []).some((s) => s.night) ? agg(over(6), (v) => Math.min(...v)) : null],
    ['temperature.min12h', 'temperature', '°C', agg(over(12), (v) => Math.min(...v))],
    ['temperature.min24h', 'temperature', '°C', agg(over(24), (v) => Math.min(...v))],
    ['temperature.maxToday', 'temperature', '°C', today >= 0 ? fc.days[today].max : null, { date: todayStr }],
    ['temperature.max24h', 'temperature', '°C', agg(over(24), (v) => Math.max(...v))],
    ['precipitation.next6h', 'precipitation', 'mm', null, UNSUPPORTED],
    ['cloudCover.now', 'measurement', '%', cur ? cur.cloud : null],
    ['solarRadiation.now', 'solarRadiation', 'W/m²', null, UNSUPPORTED],
    ['windSpeed.now', 'wind', 'km/h', cur ? cur.wind : null],
    ['windGust.max12h', 'wind', 'km/h', null, UNSUPPORTED],
  ];
  if (kWp > 0) rows.push(['pvEnergy.today', 'measurement', 'kWh', null], ['pvEnergy.rest', 'measurement', 'kWh', null]);
  for (const n of DAYS_AHEAD) {
    const d = today >= 0 ? fc.days[today + n] : null;
    const vals = { temperatureMax: d && d.max, temperatureMin: d && d.min, precipitation: d && d.qpf, precipChance: d && d.chance };
    for (const [f, cap, unit] of DAY_FIELDS) rows.push([`day${n}.${f}`, cap, unit, d ? vals[f] : null, { date: d ? d.date : null }]);
  }
  return rows;
}

module.exports = { buildUrl, parseForecast, rowsFrom, mergeForecast, BASE_URL, MIN_INTERVAL_MIN, DAYS_AHEAD, DAY_FIELDS };
