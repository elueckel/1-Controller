'use strict';

// Weather forecast (read-only). DISABLED by default. Provider 'open-meteo' (default, no API key) sends the home
// location, rounded to 2 decimals (~1 km), to api.open-meteo.com; provider 'wunderground' (owner's opt-in) sends the
// same rounded location plus the Wunderground API key (settings 'wunderground'.apiKey, never logged) to api.weather.com.
// Config is the settings row 'forecast', the last good response is kept in 'forecast.cache' ({provider, fetchedAt, fc})
// (Open-Meteo also stores 'days', the number asked for) so a restart while offline still has values; a cache of the other provider is ignored.
// Open-Meteo's free tier is non-commercial only; data is CC BY 4.0.

const { getSetting, setSetting } = require('../../core/db');
const { zonedMs } = require('../../core/time');
const astro = require('../../core/astro');
const { localDate } = astro;
const { addDays } = require('../../core/holidays');
const wu = require('./wunderground');
const pvLib = require('./pv');
const i18n = require('../../core/i18n');

const KEY = 'forecast';
const CACHE_KEY = 'forecast.cache';
const PROVIDERS = ['open-meteo', 'wunderground'];
const DEFAULTS = { enabled: false, provider: 'open-meteo', intervalMin: 60, staleAfterMin: 180, timeoutMs: 10000, pv: { kWp: 0, performanceRatio: 0.8, arrays: [], inverterKw: 0 } };
const DAYS = 7; // Open-Meteo days asked for; a cache from a shorter request is refetched once
const RETRY_MS = 10 * 60 * 1000;
const RECOMPUTE_MS = 5 * 60 * 1000;
const HOURLY = { temperature_2m: 'temp', precipitation: 'precip', cloud_cover: 'cloud', shortwave_radiation: 'rad', wind_speed_10m: 'wind', wind_gusts_10m: 'gust' };
const round2 = (v) => Math.round(v * 100) / 100;

function buildUrl(base, { latitude, longitude, timeZoneId }) {
  const q = `latitude=${latitude.toFixed(2)}&longitude=${longitude.toFixed(2)}&hourly=${Object.keys(HOURLY).join(',')}`
    + `&forecast_days=${DAYS}&timezone=${encodeURIComponent(timeZoneId)}&timeformat=unixtime&wind_speed_unit=kmh`;
  return `${base.replace(/\/+$/, '')}/v1/forecast?${q}`;
}

// Open-Meteo JSON -> equal-length arrays, or throws
function parse(json) {
  const h = json && json.hourly;
  if (!h || !Array.isArray(h.time) || !h.time.length) throw new Error('unexpected response: no hourly data');
  const out = { time: h.time };
  if (!h.time.every(Number.isFinite)) throw new Error('unexpected response: bad time');
  for (const [src, dst] of Object.entries(HOURLY)) {
    const a = h[src];
    if (!Array.isArray(a) || a.length !== h.time.length || !a.every((v) => v === null || Number.isFinite(v))) throw new Error(`unexpected response: bad ${src}`);
    out[dst] = a;
  }
  return out;
}

// ponytail: assumes the panels see horizontal irradiance (GHI); upgrade path is tilt/azimuth per array
// (transposition to plane-of-array) once someone has more than one roof face.
const pvKWh = (radWm2, pv) => (radWm2 / 1000) * pv.kWp * pv.performanceRatio;

// kWh per local hour for the day starting at dayStartSec, or null when the data does not cover it.
// Open-Meteo radiation is the mean of the PRECEDING hour, so slot i reads the value at dayStart+(i+1)h.
// With module fields (pv.arrays) the slots come from the pure transposition in ./pv.js, else the old horizontal path.
function pvSlots(fc, dayStartSec, n, pv, loc) {
  const at = new Map(fc.time.map((t, i) => [t, i]));
  if (pv.arrays && pv.arrays.length) {
    const r = pvLib.hourly({ ghiAt: (i) => { const k = at.get(dayStartSec + (i + 1) * 3600); return k === undefined ? undefined : fc.rad[k]; }, dayStartSec, n, pv, loc });
    return r && r.total;
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const k = at.get(dayStartSec + (i + 1) * 3600);
    if (k === undefined) return null;
    out.push(fc.rad[k] === null ? 0 : pvKWh(fc.rad[k], pv));
  }
  return out;
}

// entity names in the household language (catalogue forecast.field.*); ids never depend on the name
const nameOf = (field) => {
  const m = /^day(\d)\.(\w+)$/.exec(field);
  return m ? i18n.t(i18n.household(), `forecast.field.day.${m[2]}`, { n: m[1] }) : i18n.t(i18n.household(), `forecast.field.${field}`);
};

// Pure: cached forecast -> entity items. A value whose window the data does not cover (or any value once
// stale) is null and unavailable.
function itemsFrom(fc, { nowMs, tz, fetchedAt, settings, loc }) {
  const stale = nowMs - fetchedAt > settings.staleAfterMin * 60000;
  const nowSec = Math.floor(nowMs / 1000);
  let cur = -1; // index of the hour containing now
  fc.time.forEach((t, i) => { if (t <= nowSec && nowSec < t + 3600) cur = i; });
  const today = localDate(new Date(nowMs), tz);
  const dateOf = (sec) => { const d = localDate(new Date(sec * 1000), tz); return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`; };
  const todayStr = `${today.year}-${String(today.month).padStart(2, '0')}-${String(today.day).padStart(2, '0')}`;
  // fn over arr[a..b]; null when the window is not covered or has no numbers
  const win = (arr, a, b, fn) => {
    if (cur < 0 || a < 0 || b >= arr.length) return null;
    const v = arr.slice(a, b + 1).filter((x) => x !== null);
    return v.length ? fn(v) : null;
  };
  const min = (v) => Math.min(...v);
  const max = (v) => Math.max(...v);
  const sum = (v) => round2(v.reduce((x, y) => x + y, 0));
  const dayIdx = fc.time.map((t, i) => (dateOf(t) === todayStr ? i : -1)).filter((i) => i >= 0);

  const rows = [
    ['temperature.now', 'temperature', '°C', win(fc.temp, cur, cur, max)],
    ['temperature.min6h', 'temperature', '°C', win(fc.temp, cur, cur + 6, min)],
    ['temperature.min12h', 'temperature', '°C', win(fc.temp, cur, cur + 12, min)],
    ['temperature.min24h', 'temperature', '°C', win(fc.temp, cur, cur + 24, min)],
    ['temperature.maxToday', 'temperature', '°C', dayIdx.length ? win(fc.temp, dayIdx[0], dayIdx[dayIdx.length - 1], max) : null, { date: todayStr }],
    ['temperature.max24h', 'temperature', '°C', win(fc.temp, cur, cur + 24, max)],
    ['precipitation.next6h', 'precipitation', 'mm', win(fc.precip, cur + 1, cur + 6, sum)], // each value is the sum of the preceding hour
    ['cloudCover.now', 'measurement', '%', win(fc.cloud, cur, cur, max)],
    ['solarRadiation.now', 'solarRadiation', 'W/m²', win(fc.rad, cur, cur, max)],
    ['windSpeed.now', 'wind', 'km/h', win(fc.wind, cur, cur, max)],
    ['windGust.max12h', 'wind', 'km/h', win(fc.gust, cur + 1, cur + 12, max)],
  ];
  if (pvLib.pvConfigured(settings.pv)) {
    const dayStart = Math.round(zonedMs(today, 0, tz) / 1000);
    const n = Math.round((zonedMs(addDays(today.year, today.month, today.day, 1), 0, tz) / 1000 - dayStart) / 3600);
    const slots = pvSlots(fc, dayStart, n, settings.pv, loc);
    const cut = Math.floor((nowSec - dayStart) / 3600);
    const total = (a) => (slots ? round2(slots.slice(a).reduce((x, y) => x + y, 0)) : null);
    // 'measurement' on purpose: the Energy settings validator wants capability 'energy' for counters
    rows.push(['pvEnergy.today', 'measurement', 'kWh', total(0)], ['pvEnergy.rest', 'measurement', 'kWh', total(cut + 1)]); // rest: full hours after the current one
  }
  return toItems(rows, { stale, fetchedAt });
}

// ponytail: deviceId 'open-meteo' is historical and is used for BOTH providers on purpose: Climate inputs and rules
// reference the entities by id (forecast|open-meteo|0|<field>), so switching the provider must not change any id.
function toItems(rows, { stale, fetchedAt }) {
  return rows.map(([field, capability, unit, v, attrs]) => {
    const value = stale || v === null || v === undefined ? null : v;
    return { deviceId: 'open-meteo', channelIndex: 0, field, capability, unit, value, name: nameOf(field), room: '', available: value !== null, attrs: { ...attrs, fetchedAt } };
  });
}

class ForecastConnector {
  constructor({ db, publish, getLocation, getWuKey = () => '', log = () => {}, now = Date.now, baseUrl = process.env.FORECAST_BASE_URL || 'https://api.open-meteo.com', wuBaseUrl = wu.BASE_URL, fetchImpl = fetch }) {
    this.id = 'forecast';
    this.db = db; this.publish = publish; this.getLocation = getLocation; this.getWuKey = getWuKey; this.log = log; this.now = now;
    this.baseUrl = baseUrl; this.wuBaseUrl = wuBaseUrl; this.fetchImpl = fetchImpl;
    this.lastError = '';
    this.lastErrorCode = '';
    this.lastFailAt = 0;
    this.lastComputeAt = 0;
    this.items = [];
    this.published = false;
    this.busy = false;
    this.pending = null;
    this.timer = null;
    this._loadCache();
  }

  // a cache written by the other provider is ignored (no cached provider = Open-Meteo, the only one before)
  _loadCache() {
    const c = getSetting(this.db, CACHE_KEY, null);
    const ok = c && c.fc && (c.provider || 'open-meteo') === this.settings().provider;
    this.fc = ok ? c.fc : null;
    this.fetchedAt = ok && c.fetchedAt ? c.fetchedAt : 0;
    this.outdated = Boolean(ok) && this.settings().provider === 'open-meteo' && c.days !== DAYS;
  }

  settings() {
    const s = getSetting(this.db, KEY, {});
    return { ...DEFAULTS, ...s, pv: { ...DEFAULTS.pv, ...s.pv } };
  }

  saveSettings(clean) {
    const was = this.settings().provider;
    setSetting(this.db, KEY, clean);
    if (clean.provider !== was) { this._loadCache(); this.lastError = ''; this.lastErrorCode = ''; this.lastFailAt = 0; }
    this.recompute();
    return { settings: this.settings(), status: this.status() };
  }

  hasKey() { return Boolean(this.getWuKey()); }

  // calls per day of the Wunderground forecast (0 when it is not the active provider)
  callsPerDay() {
    const s = this.settings();
    return s.enabled && s.provider === 'wunderground' ? Math.round(1440 / this._intervalMin(s)) : 0;
  }

  _intervalMin(s) { return s.provider === 'wunderground' ? Math.max(wu.MIN_INTERVAL_MIN, s.intervalMin) : s.intervalMin; }

  // '' when it may fetch/publish, else the reason; reasonCode() is the machine-readable twin for the page
  inactive() {
    const s = this.settings();
    if (!s.enabled) return 'disabled';
    if (s.provider === 'wunderground' && !this.hasKey()) return 'no Wunderground API key (enter it on the Wunderground page)';
    if (this.getLocation().fallback === true) return 'no location (set the HCU location or a manual location)';
    return '';
  }

  reasonCode() {
    const r = this.inactive();
    return !r ? '' : r === 'disabled' ? 'disabled' : /Wunderground/.test(r) ? 'noKey' : 'noLocation';
  }

  due() {
    const t = this.now();
    if (this.lastFailAt > this.fetchedAt) return t - this.lastFailAt >= RETRY_MS;
    if (this.outdated) return true; // after the failure branch: never every minute
    return t - this.fetchedAt >= this._intervalMin(this.settings()) * 60000;
  }

  // Wunderground: GET with no redirects, 256 KB cap. Errors carry a safe message and a code; the URL (it holds the key) never leaves this function.
  async _fetchWu(s) {
    const fail = (code, message) => Object.assign(new Error(message), { code });
    let res;
    try {
      res = await this.fetchImpl(wu.buildUrl(this.wuBaseUrl, this.getLocation(), this.getWuKey()), { redirect: 'error', signal: AbortSignal.timeout(s.timeoutMs), headers: { Accept: 'application/json' } });
    } catch { throw fail('network', 'network error'); }
    if (res.status === 401 || res.status === 403) throw fail('badKey', `HTTP ${res.status}`);
    if (res.status === 429) throw fail('quota', 'HTTP 429');
    if (res.status === 204) throw fail('noData', 'no data');
    if (!res.ok) throw fail('http', `HTTP ${res.status}`);
    let text;
    try { text = await res.text(); } catch { throw fail('network', 'network error'); }
    if (text.length > 256 * 1024) throw fail('parse', 'unexpected response');
    try { return wu.parseForecast(JSON.parse(text), { tz: this.getLocation().timeZoneId }); } catch { throw fail('parse', 'unexpected response'); }
  }

  // concurrent callers (save + test button) share the one running request
  refresh() {
    if (this.inactive()) return Promise.resolve(false);
    if (this.busy) return this.pending;
    this.busy = true;
    this.pending = this._refresh().finally(() => { this.busy = false; });
    return this.pending;
  }

  async _refresh() {
    const s = this.settings();
    try {
      if (s.provider === 'wunderground') this.fc = wu.mergeForecast(this.fc, await this._fetchWu(s), Math.floor(this.now() / 1000), this.fetchedAt);
      else {
        const res = await this.fetchImpl(buildUrl(this.baseUrl, this.getLocation()), { signal: AbortSignal.timeout(s.timeoutMs) }).catch((e) => { throw Object.assign(e instanceof Error ? e : new Error(String(e)), { code: 'network' }); });
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { code: 'http' });
        this.fc = parse(await res.json());
      }
      this.fetchedAt = this.now();
      this.lastError = ''; this.lastErrorCode = '';
      this.outdated = false;
      setSetting(this.db, CACHE_KEY, { provider: s.provider, fetchedAt: this.fetchedAt, ...(s.provider === 'open-meteo' && { days: DAYS }), fc: this.fc });
    } catch (err) {
      this.lastError = err && err.message ? err.message : String(err);
      this.lastErrorCode = err && err.code ? err.code : 'parse';
      this.lastFailAt = this.now();
      this.log(`Forecast fetch failed: ${this.lastError}`, 'warn');
    }
    this.recompute();
    return !this.lastError;
  }

  recompute() {
    try {
      this.lastComputeAt = this.now();
      if (this.inactive() || !this.fc) {
        if (this.published) { this.published = false; this.items = []; this.publish([], { full: true }); }
        return;
      }
      const s = this.settings();
      const args = { nowMs: this.now(), tz: this.getLocation().timeZoneId, fetchedAt: this.fetchedAt, settings: s, loc: this.getLocation() };
      this.items = s.provider === 'wunderground'
        ? toItems(wu.rowsFrom(this.fc, { ...args, kWp: pvLib.totalKWp(s.pv) }), { stale: args.nowMs - this.fetchedAt > s.staleAfterMin * 60000, fetchedAt: this.fetchedAt })
        : itemsFrom(this.fc, args);
      this.published = true;
      this.publish(this.items, { full: true });
    } catch (err) { this.log(`Forecast publish failed: ${err.message}`, 'err'); }
  }

  // kWh per local hour (n = 23/24/25), null when no PV configured, stale or not covered; never with Wunderground (daily data only)
  pvHours(dayStartSec, n) {
    const s = this.settings();
    if (s.provider !== 'open-meteo' || !pvLib.pvConfigured(s.pv) || !this.fc || this.inactive() || this.now() - this.fetchedAt > s.staleAfterMin * 60000) return null;
    return pvSlots(this.fc, dayStartSec, n, s.pv, this.getLocation());
  }

  // PV kWh of one local day (YYYY-MM-DD) from the cache, any day it reaches; null like pvHours
  // ponytail: the hour 23-24 is left out: it is dark, and its value is stamped at the next midnight, which the last forecast day lacks
  pvDay(date) {
    const tz = this.getLocation().timeZoneId;
    const [year, month, day] = date.split('-').map(Number);
    const start = Math.round(zonedMs({ year, month, day }, 0, tz) / 1000);
    const h = this.pvHours(start, Math.round((zonedMs(addDays(year, month, day, 1), 0, tz) / 1000 - start) / 3600) - 1);
    return h && h.reduce((a, v) => a + v, 0);
  }

  _fresh() { return Boolean(this.fc) && !this.inactive() && this.now() - this.fetchedAt <= this.settings().staleAfterMin * 60000; }

  // Cached hourly values between fromSec and toSec, never a fetch. precip is the sum of the hour BEFORE t (Open-Meteo).
  // null when off, without data, stale, or with Wunderground (daily data only).
  hourly(fromSec, toSec) {
    if (!this._fresh() || this.settings().provider !== 'open-meteo') return null;
    const f = this.fc;
    return f.time.map((t, i) => ({ t, temp: f.temp[i], precip: f.precip[i], cloud: f.cloud[i], rad: f.rad[i], wind: f.wind[i], gust: f.gust[i] })).filter((h) => h.t >= fromSec && h.t <= toSec);
  }

  // [{date, min, max, precip, chance, cloud}] from today on, as far as the cache reaches (never a fetch); [] when off or stale.
  daily() {
    if (!this._fresh()) return [];
    const tz = this.getLocation().timeZoneId;
    const dateOf = (sec) => { const d = localDate(new Date(sec * 1000), tz); return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`; };
    const today = dateOf(Math.floor(this.now() / 1000));
    const avg = (a) => (a.length ? Math.round(a.reduce((x, v) => x + v, 0) / a.length) : null);
    if (this.settings().provider === 'wunderground') {
      const cloud = (date) => avg((this.fc.segs || []).filter((s) => s.cloud !== null && dateOf(s.startSec) === date).map((s) => s.cloud));
      return this.fc.days.filter((d) => d.date >= today).map((d) => ({ date: d.date, min: d.min, max: d.max, precip: d.qpf, chance: d.chance, cloud: cloud(d.date) }));
    }
    const days = new Map();
    const day = (date) => days.get(date) || days.set(date, { temp: [], precip: [], cloud: [] }).get(date);
    this.fc.time.forEach((t, i) => {
      if (this.fc.temp[i] !== null) day(dateOf(t)).temp.push(this.fc.temp[i]);
      if (this.fc.precip[i] !== null) day(dateOf(t - 1)).precip.push(this.fc.precip[i]);
      if (this.fc.cloud[i] !== null) day(dateOf(t)).cloud.push(this.fc.cloud[i]);
    });
    // a day the data covers only in part would show a wrong minimum or maximum: left out
    return [...days].filter(([date, d]) => date >= today && d.temp.length >= 23).sort().map(([date, d]) => ({
      date, min: Math.min(...d.temp), max: Math.max(...d.temp), precip: d.precip.length ? round2(d.precip.reduce((a, v) => a + v, 0)) : null, chance: null, cloud: avg(d.cloud),
    }));
  }

  // Preview of module fields for one local day (YYYY-MM-DD): pure, no fetch, nothing saved or published.
  // sky 'forecast' reads the cached radiation (covered:false without data for that day), 'clear' uses a clear-sky curve.
  pvPreview(pv, { date, sky }) {
    const loc = this.getLocation();
    const [year, month, day] = date.split('-').map(Number);
    const dayStart = Math.round(zonedMs({ year, month, day }, 0, loc.timeZoneId) / 1000);
    const n = Math.round((zonedMs(addDays(year, month, day, 1), 0, loc.timeZoneId) / 1000 - dayStart) / 3600);
    const at = this.fc ? new Map(this.fc.time.map((t, i) => [t, i])) : new Map();
    const ghiAt = sky === 'clear'
      ? (i) => { const p = astro.sunPosition(new Date((dayStart + i * 3600 + 1800) * 1000), loc.latitude, loc.longitude); return pvLib.clearSkyGhi(Math.sin(p.elevation * Math.PI / 180)); }
      : (i) => { const k = at.get(dayStart + (i + 1) * 3600); return k === undefined ? undefined : this.fc.rad[k]; };
    const r = pvLib.hourly({ ghiAt, dayStartSec: dayStart, n, pv, loc });
    if (!r) return { covered: false, date, sky };
    const sum = (a) => round2(a.reduce((x, y) => x + y, 0));
    return {
      covered: true, date, sky, dayStartSec: dayStart, n,
      sun: r.sun.map((p) => ({ az: Math.round(p.az * 10) / 10, elev: Math.round(p.elev * 10) / 10 })),
      perArray: r.perArray.map((a) => a.map(round2)), shaded: r.shaded, total: r.total.map(round2),
      dayPerArray: r.perArray.map(sum), dayTotal: sum(r.total),
    };
  }

  async tick() {
    if (this.inactive()) { this.recompute(); return; } // withdraws published items after a disable
    if (this.due()) await this.refresh();
    else if (this.now() - this.lastComputeAt >= RECOMPUTE_MS) this.recompute();
  }

  start() {
    if (this.timer) return;
    const run = () => this.tick().catch((err) => this.log(`Forecast tick failed: ${err.message}`, 'err'));
    this.timer = setInterval(run, 60000);
    this.timer.unref();
    run();
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  status() {
    const s = this.settings();
    const reason = this.inactive();
    const stale = Boolean(this.fc) && this.now() - this.fetchedAt > s.staleAfterMin * 60000;
    const failing = this.lastFailAt > this.fetchedAt;
    // words of source.state.*: unset | waiting | ok | error
    const state = reason ? 'unset' : failing || stale ? 'error' : this.fc ? 'ok' : 'waiting';
    return {
      enabled: s.enabled,
      provider: s.provider,
      active: !reason,
      reason,
      reasonCode: this.reasonCode(),
      state,
      errorCode: reason ? '' : failing ? this.lastErrorCode : stale ? 'stale' : '',
      hasKey: this.hasKey(),
      callsPerDay: this.callsPerDay(),
      hasData: Boolean(this.fc),
      fetchedAt: this.fetchedAt || null,
      stale,
      lastError: this.lastError,
      nextFetchAt: reason ? null : failing ? this.lastFailAt + RETRY_MS : (this.fetchedAt || this.now()) + this._intervalMin(s) * 60000,
    };
  }
}

module.exports = { ForecastConnector, buildUrl, parse, itemsFrom, pvKWh, DEFAULTS, PROVIDERS };
