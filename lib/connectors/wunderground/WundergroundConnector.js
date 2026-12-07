'use strict';

// Weather Underground (api.weather.com) personal weather station: READ-ONLY toward the house (no send method).
// Two optional outbound calls, both OFF by default (settings row 'wunderground'):
//  - station download: GET v2/pws/observations/current (metric) -> entities connector 'wunderground', device 'pws'
//  - upload: GET weatherstation.wunderground.com/.../updateweatherstation.php with the Climate input values (OWN opt-in)
// Secrets: apiKey and upload.stationPassword. Both go into a query string (the services require it), so a URL is
// never logged and every text that leaves this file passes scrub().

const { getSetting, setSetting } = require('../../core/db');
const i18n = require('../../core/i18n');

const KEY = 'wunderground';
const DEFAULTS = {
  apiKey: '',
  station: { enabled: false, stationId: '', pollIntervalSec: 300 },
  upload: { enabled: false, stationId: '', stationPassword: '', intervalSec: 300 },
};
const MIN_POLL_SEC = 60;
const MIN_UPLOAD_SEC = 30;
const TIMEOUT_MS = 10000;
const MAX_BYTES = 256 * 1024;
const MAX_AGE_MS = 60 * 60 * 1000; // an observation older than this is "no data"
const MISSED_POLLS = 3;
const TICK_MS = 10000;
const DAILY_LIMIT = 1500; // free tier, informational (the page shows it)
const OBS_URL = 'https://api.weather.com/v2/pws/observations/current';
const UPLOAD_URL = 'https://weatherstation.wunderground.com/weatherstation/updateweatherstation.php';

const callsPerDay = (sec) => Math.round(86400 / sec);

// field -> [capability, unit, name]; same capabilities and units as the Ecowitt entities where the quantity exists
const FIELDS = {
  temperature: ['temperature', '°C', 'Temperature'],
  humidity: ['humidity', '%', 'Humidity'],
  dewPoint: ['measurement', '°C', 'Dew point'],
  heatIndex: ['measurement', '°C', 'Heat index'],
  windChill: ['measurement', '°C', 'Wind chill'],
  windSpeed: ['wind', 'km/h', 'Wind speed'],
  windGust: ['wind', 'km/h', 'Wind gust'],
  windDirection: ['windDirection', '°', 'Wind direction'],
  pressure: ['pressure', 'hPa', 'Pressure'],
  precipRate: ['rainRate', 'mm/h', 'Precipitation rate'],
  precipTotal: ['precipitation', 'mm', 'Precipitation today'],
  uv: ['uv', '', 'UV index'],
  solarRadiation: ['solarRadiation', 'W/m²', 'Solar radiation'],
};

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Pure: parsed API JSON -> { values: {field: number|null}, epochMs } or throws Error('noData'|'parse')
function parseObservation(data) {
  if (!data || typeof data !== 'object') throw new Error('parse');
  const obs = Array.isArray(data.observations) ? data.observations[0] : null;
  if (!obs) throw new Error('noData');
  if (typeof obs !== 'object') throw new Error('parse');
  const m = obs.metric && typeof obs.metric === 'object' ? obs.metric : {};
  const values = {
    temperature: num(m.temp), humidity: num(obs.humidity), dewPoint: num(m.dewpt), heatIndex: num(m.heatIndex), windChill: num(m.windChill),
    windSpeed: num(m.windSpeed), windGust: num(m.windGust), windDirection: num(obs.winddir), pressure: num(m.pressure),
    precipRate: num(m.precipRate), precipTotal: num(m.precipTotal), uv: num(obs.uv), solarRadiation: num(obs.solarRadiation),
  };
  if (!Object.values(values).some((v) => v !== null)) throw new Error('noData');
  const epoch = num(obs.epoch);
  return { values, epochMs: epoch === null ? null : epoch * 1000 };
}

// Pure: Climate input values -> upload query pairs (imperial), skipping nulls
function uploadParams(v) {
  const out = [];
  const add = (k, x, f) => { if (typeof x === 'number' && Number.isFinite(x)) out.push([k, f(x)]); };
  add('tempf', v.temperature, (c) => (c * 9 / 5 + 32).toFixed(1));
  add('humidity', v.humidity, (h) => String(Math.round(h)));
  add('windspeedmph', v.windSpeed, (k) => (k / 1.609344).toFixed(1));
  add('windgustmph', v.windGust, (k) => (k / 1.609344).toFixed(1));
  add('winddir', v.windDirection, (d) => String(Math.round(d)));
  return out;
}

class WundergroundConnector {
  constructor({ db, publish, getInputs = () => ({}), log = () => {}, now = Date.now, fetchImpl = fetch, setIntervalFn = setInterval, clearIntervalFn = clearInterval }) {
    this.id = 'wunderground';
    this.db = db; this.publish = publish; this.getInputs = getInputs; this.log = log; this.now = now;
    this.fetchImpl = fetchImpl; this.setIntervalFn = setIntervalFn; this.clearIntervalFn = clearIntervalFn;
    this.timer = null;
    this.items = [];
    this.obsAt = null;
    this.lastValues = {};
    this.stale = false;
    this.busy = { station: false, upload: false };
    this.st = { at: 0, ok: 0, error: '', nextAt: 0 };       // station download: last attempt, last success, last error code
    this.up = { at: 0, ok: 0, error: '', nextAt: 0 };       // upload
    this.lastUploadTest = 0;
  }

  settings() {
    const s = getSetting(this.db, KEY, {});
    return { apiKey: typeof s.apiKey === 'string' ? s.apiKey : '', station: { ...DEFAULTS.station, ...s.station }, upload: { ...DEFAULTS.upload, ...s.upload } };
  }

  saveSettings(clean) {
    setSetting(this.db, KEY, clean);
    this.st.nextAt = 0; this.up.nextAt = 0; // a changed interval or switch applies at the next tick
    if (!this._stationReady(clean)) { this.stale = false; if (this.items.length) { this.items = []; this._publish(); } }
    return { settings: this.settings(), status: this.status() };
  }

  _stationReady(s) { return Boolean(s.station.enabled && s.apiKey && s.station.stationId); }

  // every text leaving this file: secrets (raw and URL-encoded) removed, short
  _scrub(text, s = this.settings()) {
    let t = String(text || '');
    for (const secret of [s.apiKey, s.upload.stationPassword]) {
      if (!secret) continue;
      for (const v of [secret, encodeURIComponent(secret)]) t = t.split(v).join('***');
    }
    return t.slice(0, 200);
  }

  // GET with timeout, no redirects, capped body. -> { status, text }; throws Error('network'|'tooBig')
  async _get(url, cap = MAX_BYTES) {
    let res;
    try {
      res = await this.fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { Accept: 'application/json' } });
    } catch { throw new Error('network'); } // the cause may quote the URL: dropped
    const len = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
    if (len > cap) throw new Error('tooBig');
    let text = '';
    try {
      if (res.body && typeof res.body.getReader === 'function') {
        const rd = res.body.getReader();
        const dec = new TextDecoder();
        let n = 0;
        for (;;) {
          const { done, value } = await rd.read();
          if (done) break;
          n += value.length;
          if (n > cap) { try { await rd.cancel(); } catch { /* aborted anyway */ } throw new Error('tooBig'); }
          text += dec.decode(value, { stream: true });
        }
      } else {
        text = await res.text();
        if (text.length > cap) throw new Error('tooBig');
      }
    } catch (err) { throw new Error(err.message === 'tooBig' ? 'tooBig' : 'network'); }
    return { status: res.status, text };
  }

  // One download. creds = { apiKey, stationId } override the stored ones (test before saving).
  // -> { ok, error: code|'', values: {field: number|null}, epochMs }; never throws, never includes a secret
  async fetchStation(creds = {}) {
    const s = this.settings();
    const apiKey = creds.apiKey || s.apiKey;
    const stationId = creds.stationId || s.station.stationId;
    const url = `${OBS_URL}?stationId=${encodeURIComponent(stationId)}&format=json&units=m&apiKey=${encodeURIComponent(apiKey)}&numericPrecision=decimal`;
    const fail = (error) => ({ ok: false, error, values: {}, epochMs: null });
    let r;
    try { r = await this._get(url); } catch (err) { return fail(err.message === 'tooBig' ? 'parse' : 'network'); }
    if (r.status === 401 || r.status === 403) return fail('badKey');
    if (r.status === 429) return fail('quota');
    if (r.status === 204 || (r.status >= 200 && r.status < 300 && !r.text.trim())) return fail('noData');
    if (r.status < 200 || r.status >= 300) return fail('http');
    let data;
    try { data = JSON.parse(r.text); } catch { return fail('parse'); }
    try {
      const p = parseObservation(data);
      if (p.epochMs !== null && this.now() - p.epochMs > MAX_AGE_MS) return fail('noData');
      return { ok: true, error: '', ...p };
    } catch (err) { return fail(err.message === 'noData' ? 'noData' : 'parse'); }
  }

  _publish() {
    try { this.publish(this.items.map((it) => ({ ...it, heardAt: this.obsAt })), { full: true }); } catch (err) { this.log(`Wunderground publish failed: ${this._scrub(err.message)}`, 'err'); }
  }

  _setItems(values, available) {
    this.items = Object.entries(FIELDS).map(([field, [capability, unit]]) => ({
      deviceId: 'pws', channelIndex: 0, field, capability, unit, name: `Wunderground ${i18n.t(i18n.household(), `wunderground.field.${field}`)}`, room: 'Outdoor',
      value: values[field] === undefined ? null : values[field], available: available && values[field] !== null && values[field] !== undefined,
    }));
    this._publish();
  }

  async pollStation() {
    const s = this.settings();
    if (!this._stationReady(s) || this.busy.station) return;
    this.busy.station = true;
    const t = this.now();
    try {
      const r = await this.fetchStation();
      this.st.at = t;
      this.st.nextAt = t + Math.max(MIN_POLL_SEC, s.station.pollIntervalSec) * 1000;
      if (r.ok) {
        this.st.ok = t; this.st.error = ''; this.stale = false; this.lastValues = r.values;
        this.obsAt = r.epochMs ?? t; // when the station measured
        this._setItems(r.values, true);
      } else {
        this.st.error = r.error;
        this.log(`Wunderground station download failed: ${r.error}`, 'warn');
      }
    } finally { this.busy.station = false; }
  }

  // Sends the Climate inputs. Inputs from the forecast or from this connector are never sent (no loops, a forecast is no observation).
  // force: the test button (ignores the schedule). -> { ok, error, sent }
  async sendUpload() {
    const s = this.settings();
    const inputs = this.getInputs() || {};
    const pick = (key) => { const i = inputs[key]; return i && i.connector !== 'forecast' && i.connector !== 'wunderground' && typeof i.value === 'number' ? i.value : null; };
    const values = { temperature: pick('outdoorTemperature'), humidity: pick('outdoorHumidity'), windSpeed: pick('windSpeed'), windGust: pick('windGust'), windDirection: pick('windDirection') };
    const pairs = uploadParams(values);
    if (!pairs.length) return { ok: false, error: 'noValues', sent: 0 };
    const q = new URLSearchParams([['action', 'updateraw'], ['ID', s.upload.stationId], ['PASSWORD', s.upload.stationPassword], ['dateutc', 'now'], ...pairs, ['softwaretype', 'homematic-advanced-controller']]);
    let r;
    try { r = await this._get(`${UPLOAD_URL}?${q.toString()}`, 4096); } catch { return { ok: false, error: 'network', sent: 0 }; }
    if (r.status === 429) return { ok: false, error: 'quota', sent: 0 };
    if (r.status < 200 || r.status >= 300) return { ok: false, error: 'http', sent: 0 };
    if (!/success/i.test(r.text)) return { ok: false, error: 'uploadRejected', sent: 0 };
    return { ok: true, error: '', sent: pairs.length };
  }

  async pushUpload() {
    const s = this.settings();
    if (!s.upload.enabled || !s.upload.stationId || !s.upload.stationPassword || this.busy.upload) return;
    this.busy.upload = true;
    const t = this.now();
    try {
      const r = await this.sendUpload();
      this.up.at = t;
      this.up.nextAt = t + Math.max(MIN_UPLOAD_SEC, s.upload.intervalSec) * 1000;
      if (r.ok) { this.up.ok = t; this.up.error = ''; } else {
        this.up.error = r.error;
        if (r.error !== 'noValues') this.log(`Wunderground upload failed: ${r.error}`, 'warn');
      }
    } finally { this.busy.upload = false; }
  }

  // Test button of the upload: a real send, at most one per 10 s. -> result, or null when too fast
  async testUpload() {
    const t = this.now();
    if (t - this.lastUploadTest < 10000) return null;
    this.lastUploadTest = t;
    const r = await this.sendUpload();
    if (!r.ok && r.error !== 'noValues') this.log(`Wunderground upload test failed: ${r.error}`, 'warn');
    return r;
  }

  // 3 missed polls: values go unavailable (kept, flagged), like the Ecowitt sweep
  sweep() {
    const s = this.settings();
    if (this.stale || !this.st.ok || !this.items.length) return;
    if (this.now() - this.st.ok <= MISSED_POLLS * Math.max(MIN_POLL_SEC, s.station.pollIntervalSec) * 1000) return;
    this.stale = true;
    this._setItems(this.lastValues, false);
  }

  // Idle (no fetch at all) unless a switch is on and its credentials are set
  async tick() {
    const s = this.settings();
    const t = this.now();
    if (this._stationReady(s)) { this.sweep(); if (t >= this.st.nextAt) await this.pollStation(); }
    if (s.upload.enabled && t >= this.up.nextAt) await this.pushUpload();
  }

  start() {
    if (this.timer) return;
    this.timer = this.setIntervalFn(() => { this.tick().catch((err) => this.log(`Wunderground tick failed: ${this._scrub(err.message)}`, 'err')); }, TICK_MS);
    if (this.timer && this.timer.unref) this.timer.unref();
  }

  stop() { if (this.timer) this.clearIntervalFn(this.timer); this.timer = null; }

  // unset | waiting | ok | error, in the words of source.state.*
  _station(s) {
    if (!this._stationReady(s)) return { state: 'unset', at: null, error: '' };
    if (this.st.error) return { state: 'error', at: this.st.at, error: this.st.error };
    if (this.stale) return { state: 'error', at: this.st.ok, error: 'stale' };
    if (this.st.ok) return { state: 'ok', at: this.st.ok, error: '' };
    return { state: 'waiting', at: null, error: '' };
  }

  _upload(s) {
    const u = s.upload;
    if (!u.enabled || !u.stationId || !u.stationPassword) return { state: 'unset', at: null, error: '' };
    if (this.up.error === 'noValues') return { state: 'waiting', at: null, error: 'noValues' };
    if (this.up.error) return { state: 'error', at: this.up.at, error: this.up.error };
    if (this.up.ok) return { state: 'ok', at: this.up.ok, error: '' };
    return { state: 'waiting', at: null, error: '' };
  }

  status() {
    const s = this.settings();
    return {
      connected: this.st.ok > 0 && !this.stale,
      source: this._station(s),
      upload: this._upload(s),
      hasApiKey: Boolean(s.apiKey),
      hasStationPassword: Boolean(s.upload.stationPassword),
      callsPerDay: callsPerDay(Math.max(MIN_POLL_SEC, s.station.pollIntervalSec)),
    };
  }

  values() { return this.items; }
}

module.exports = { WundergroundConnector, callsPerDay, parseObservation, uploadParams, DEFAULTS, FIELDS, MIN_POLL_SEC, MIN_UPLOAD_SEC, DAILY_LIMIT };
