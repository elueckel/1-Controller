'use strict';

// Ecowitt weather station via local push (WSView Plus "Customized" server), READ-ONLY
// (no send method). Config is one settings row (key 'ecowitt'). The endpoint is a raw
// route: it answers 200 'OK' first and always, whatever happens afterwards.
// Owner decision 2026-12-01: NO station key (WSView Plus cannot set a PASSKEY). Remaining guards:
// LAN source address only, 20 pushes/min per address, 5 s gap, known fields with plausible ranges.

const { getSetting, setSetting } = require('../../core/db');
const { readBody } = require('../../web/admin');
const { parseEcowittPost } = require('./ecowittPush');

const KEY = 'ecowitt';
const DEFAULTS = { room: 'Outdoor', staleAfterSec: 300, stationSeenAt: null };
const MIN_PUSH_GAP_MS = 5000;
const SRC_WINDOW_MS = 60 * 1000;
const SRC_MAX = 20; // per source address and window; a station pushes about once a minute
// Sunlight luminous efficacy: lux = W/m2 x 126.7 (standard factor for daylight). Artificial light and twilight
// deviate; the value is an estimate, not a lux meter reading. ponytail: fixed factor, no calibration knob until a real station shows drift.
const LUX_PER_WM2 = 126.7;
const UNITS = { '℃': '°C', 'mm/hr': 'mm/h', 'º': '°' };

// Climate input suggestions (lib/climate/signals.js suggestInputs; the first hit of an array wins)
const CLIMATE_FIELDS = {
  outdoorTemperature: 'outdoor.temperature',
  outdoorHumidity: 'outdoor.humidity',
  solarRadiation: 'solar_and_uvi.solar',
  rainRate: ['rainfall.rain_rate', 'rainfall_piezo.rain_rate'],
  raining: 'raining',
  windSpeed: 'wind.wind_speed',
  windGust: 'wind.wind_gust',
  windDirection: 'wind.wind_direction',
};

function capabilityOf(path) {
  const [group, field] = path.split('.');
  if (/^(outdoor|indoor)$/.test(group) && field === 'temperature') return 'temperature';
  if (/^(temp|tf)_ch\d$/.test(group)) return 'temperature';
  if (field === 'humidity') return 'humidity';
  if (path === 'wind.wind_direction') return 'windDirection';
  if (group === 'wind' && /^(wind_speed|wind_gust|wind_gust_max_daily)$/.test(field)) return 'wind';
  if (path === 'solar_and_uvi.solar') return 'solarRadiation';
  if (path === 'solar_and_uvi.uvi') return 'uv';
  if (field === 'rain_rate') return 'rainRate';
  if (group.startsWith('rainfall')) return 'precipitation';
  if (group === 'pressure') return 'pressure';
  return 'measurement';
}

// Pure: normalised push (parseEcowittPost().raw) -> entity items. Battery telemetry is left out.
function itemsFrom(raw, room) {
  const items = [];
  const item = (field, capability, unit, value) => items.push({
    deviceId: 'station', channelIndex: 0, field, capability, unit, value,
    name: `Weather station ${field.replace(/[._]/g, ' ')}`, room,
  });
  for (const [group, fields] of Object.entries(raw)) {
    if (group === 'battery') continue;
    for (const [f, v] of Object.entries(fields)) {
      item(`${group}.${f}`, capabilityOf(`${group}.${f}`), UNITS[v.unit] || v.unit, Number(v.value));
    }
  }
  const rate = (raw.rainfall && raw.rainfall.rain_rate) || (raw.rainfall_piezo && raw.rainfall_piezo.rain_rate);
  // additional value, only from an accepted (plausible) solar reading; W/m2 stays for Climate/shading
  const sun = raw.solar_and_uvi && raw.solar_and_uvi.solar;
  if (sun) item('solar_and_uvi.illuminance', 'illumination', 'lx', Math.round(Number(sun.value) * LUX_PER_WM2));
  if (rate) item('raining', 'rain', '', Number(rate.value) > 0);
  return items;
}

class EcowittConnector {
  constructor({ db, publish, log = () => {}, now = Date.now }) {
    this.id = 'ecowitt';
    this.db = db; this.publish = publish; this.log = log; this.now = now;
    this.cache = new Map();
    this.lastPushAt = null;
    this.lastMeta = null;
    this.lastAcceptedAt = 0;
    this.stale = false;
    this.dropped = 0;
    this.sources = new Map(); // address -> { start, n }
    this.limited = 0;
    this.timer = null;
    // ponytail: leftover of the removed station key; idempotent, an old key counts as "station seen"
    try {
      const row = getSetting(db, KEY, {});
      if ('passkey' in row) {
        const { passkey, ...rest } = row;
        setSetting(db, KEY, { ...rest, stationSeenAt: rest.stationSeenAt || (passkey ? this.now() : null) });
      }
    } catch { /* read-only or fallback DB: nothing to clean */ }
  }

  settings() { return { ...DEFAULTS, ...getSetting(this.db, KEY, {}) }; }

  saveSettings({ room, staleAfterSec, forgetStation }) {
    const next = { ...this.settings(), room, staleAfterSec };
    if (forgetStation) next.stationSeenAt = null;
    setSetting(this.db, KEY, next);
    if (this.cache.size) {
      for (const [k, it] of this.cache) this.cache.set(k, { ...it, room });
      this._publish();
    }
    return { settings: this.settings(), status: this.status() };
  }

  _publish() {
    // heardAt: a republish (room change) must not look like a new push
    try { this.publish([...this.cache.values()].map((it) => ({ ...it, heardAt: this.lastPushAt })), { full: true }); } catch (err) { this.log(`Ecowitt publish failed: ${err.message}`, 'err'); }
  }

  // Raw route: does its own body read and auth. Always 200 'OK', written before processing.
  async route(req, res, url) {
    if (req.method !== 'POST' || !(url === '/ecowitt' || url.startsWith('/data/report'))) return false;
    let body = '';
    let tooBig = false;
    try { body = (await readBody(req)).toString('utf8'); } catch { tooBig = true; } // oversize or aborted: still OK
    res.writeHead(200, { 'Content-Type': 'text/plain', ...(tooBig ? { Connection: 'close' } : {}) });
    res.end('OK');
    try {
      const addr = req.socket && req.socket.remoteAddress;
      // ponytail: lazy require, user.js -> climate/app -> signals.js -> this file would be a cycle at the top
      if (!tooBig && !require('../../web/user').isLanAddress(addr)) this.limited++;
      else if (!tooBig) this.receive(body, addr);
    } catch (err) { this.log(`Ecowitt push failed: ${err.message}`, 'err'); }
    return true;
  }

  // Per source address, before any parsing. In-memory (resets on restart).
  _sourceLimited(addr, t) {
    const k = String(addr || '');
    let e = this.sources.get(k);
    if (!e || t - e.start >= SRC_WINDOW_MS) {
      if (this.sources.size >= 1000) this.sources.clear(); // ponytail: crude cap against address floods
      e = { start: t, n: 0 };
      this.sources.set(k, e);
    }
    return ++e.n > SRC_MAX;
  }

  receive(body, addr) {
    const t = this.now();
    if (this._sourceLimited(addr, t)) { this.limited++; return { accepted: false, reason: 'source-rate' }; }
    const { raw, meta } = parseEcowittPost(body);
    const s = this.settings();
    if (t - this.lastAcceptedAt < MIN_PUSH_GAP_MS) { this.dropped++; return { accepted: false, reason: 'rate' }; }
    if (meta.fieldCount === 0) return { accepted: false, reason: 'empty' };
    this.lastAcceptedAt = t;
    const fresh = new Map(itemsFrom(raw, s.room).map((it) => [it.field, it]));
    // a field missing from this push stays, unavailable: one '--' must not delete the entity
    for (const [k, it] of this.cache) if (!fresh.has(k)) this.cache.set(k, { ...it, available: false });
    for (const [k, it] of fresh) this.cache.set(k, it);
    this.lastPushAt = t;
    this.lastMeta = meta;
    this.stale = false;
    if (!s.stationSeenAt) setSetting(this.db, KEY, { ...s, stationSeenAt: t });
    this._publish();
    return { accepted: true, reason: '' };
  }

  sweep() {
    if (this.stale || !this.lastPushAt || this.now() - this.lastPushAt <= this.settings().staleAfterSec * 1000) return;
    this.stale = true;
    for (const [k, it] of this.cache) this.cache.set(k, { ...it, available: false });
    this._publish();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { try { this.sweep(); } catch (err) { this.log(`Ecowitt sweep failed: ${err.message}`, 'err'); } }, 30000);
    this.timer.unref();
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  // Plain-language state of the source: unset (never pushed, or forgotten) | waiting (seen before, nothing since the start) | ok | error (stale)
  _source(staleAfterSec) {
    if (!this.settings().stationSeenAt) return { state: 'unset', at: null, error: '' };
    if (this.lastPushAt) {
      const stale = this.stale || this.now() - this.lastPushAt > staleAfterSec * 1000;
      return { state: stale ? 'error' : 'ok', at: this.lastPushAt, error: stale ? 'stale' : '' };
    }
    return { state: 'waiting', at: null, error: '' };
  }

  status() {
    const m = this.lastMeta || {};
    return {
      source: this._source(this.settings().staleAfterSec),
      hasStation: Boolean(this.settings().stationSeenAt), // a push was accepted before
      connected: Boolean(this.lastPushAt) && !this.stale,
      lastPushAt: this.lastPushAt,
      stationType: m.stationType || '',
      fieldCount: m.fieldCount || 0,
      unknownKeys: m.unknownKeys || [],
      dropped: this.dropped,
      limited: this.limited,
    };
  }

  lastPush() { return { meta: this.lastMeta, items: [...this.cache.values()] }; }
}

module.exports = { LUX_PER_WM2, EcowittConnector, itemsFrom, capabilityOf, CLIMATE_FIELDS, DEFAULTS };
