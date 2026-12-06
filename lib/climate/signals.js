'use strict';

// Climate settings (key 'climate'), validation, input suggestions and the facade sun model. Pure.

const { CLIMATE_FIELDS } = require('../connectors/ecowitt/EcowittConnector');
const { parseTimeToMinutes } = require('./weather/timeOfDay');
const i18n = require('../core/i18n');

// input -> required entity capability
const INPUTS = {
  outdoorTemperature: 'temperature', outdoorHumidity: 'humidity', solarRadiation: 'solarRadiation',
  windSpeed: 'wind', windGust: 'wind', windDirection: 'windDirection',
};
// forecast entity suggestInputs offers (one-time auto-fill) when no weather station entity exists. Not a runtime fallback:
// an empty input stays "not used" and its signals stay unavailable.
const FORECAST_FALLBACK = { outdoorTemperature: 'temperature.now', solarRadiation: 'solarRadiation.now', windSpeed: 'windSpeed.now' };

const WU_FIELD = { outdoorTemperature: 'temperature', outdoorHumidity: 'humidity', windSpeed: 'windSpeed', windGust: 'windGust', windDirection: 'windDirection', solarRadiation: 'solarRadiation' };

// Warner defaults from Advanced Climate 2.15 (lib/config.js), without `source` and `pushNotification`
// (push is a user rule on the alarm entity, or the opt-in `notify` flag per warner: default off).
const DEFAULTS = {
  // heating zones (8c): enabled false = dry run, Climate computes but never commands
  enabled: false, mode: 'comfort', tickS: 60, holidayAs: 'sunday', visibleTo: 'household',
  inputs: Object.fromEntries(Object.keys(INPUTS).map((k) => [k, null])),
  summer: { onC: 18, offC: 15, dwellMin: 240 },
  heatExpected: { maxC: 26, hysteresisK: 1 }, // from forecast temperature.maxToday
  coldAhead: { minC: 0, hysteresisK: 1 }, // from forecast temperature.min12h
  facades: [],
  warners: {
    heat: {
      enabled: false, notify: false, currentThresholdC: 28, currentTriggerFromTime: '11:00',
      useForecastHigh: false, forecastHighThresholdC: 28, forecastTriggerFromTime: '08:00', resetTime: '23:00',
    },
    frost: { enabled: false, notify: false, thresholdTempC: -1, thresholdHumidityPct: 90, resetTempC: 2 },
    storm: {
      enabled: false, notify: false, thresholdFrontalSpeed: 35, thresholdShadowSpeed: 50, frontalFromDeg: 73, frontalToDeg: 250,
      cooldownMinutes: 15, cooldownMaxSpeed: 15, watchdogThresholdMin: 30, forecastMode: 'off',
      averageWindowMinutes: 10, instantGustThresholdKmh: 90,
    },
    stale: { enabled: false, notify: false, thresholdMin: 10 },
  },
};

// allowed [min, max] per warner number; outside -> the save is refused (400)
const RANGES = {
  'warners.heat.currentThresholdC': [10, 50], 'warners.heat.forecastHighThresholdC': [10, 50],
  'warners.frost.thresholdTempC': [-30, 10], 'warners.frost.thresholdHumidityPct': [0, 100], 'warners.frost.resetTempC': [-30, 20],
  'warners.storm.thresholdFrontalSpeed': [1, 250], 'warners.storm.thresholdShadowSpeed': [1, 250], 'warners.storm.cooldownMaxSpeed': [1, 250],
  'warners.storm.instantGustThresholdKmh': [1, 250], 'warners.storm.frontalFromDeg': [0, 360], 'warners.storm.frontalToDeg': [0, 360],
  'warners.storm.cooldownMinutes': [1, 240], 'warners.storm.watchdogThresholdMin': [1, 1440],
  'warners.stale.thresholdMin': [1, 1440],
};

// Cross-field fixes that are applied (not refused) and reported: -> {warners (new object), clamped: [{path, from, to}]}
function clampWarners(w) {
  const out = JSON.parse(JSON.stringify(w));
  const clamped = [];
  const set = (path, obj, k, to) => { if (obj[k] !== to) { clamped.push({ path, from: obj[k], to }); obj[k] = to; } };
  set('warners.frost.resetTempC', out.frost, 'resetTempC', Math.max(out.frost.resetTempC, Math.round((out.frost.thresholdTempC + 0.1) * 10) / 10));
  set('warners.storm.instantGustThresholdKmh', out.storm, 'instantGustThresholdKmh', Math.max(out.storm.instantGustThresholdKmh, out.storm.thresholdShadowSpeed));
  set('warners.storm.averageWindowMinutes', out.storm, 'averageWindowMinutes', Math.min(120, Math.max(1, out.storm.averageWindowMinutes)));
  return { warners: out, clamped };
}

const rad = Math.PI / 180;

// W/m2 on a vertical facade. ponytail: GHI stands in for the direct beam on the wall; the per-facade
// threshold in the rules is the calibration knob.
// slopeDeg < 90 is a tilted surface (roof, 0 = flat): ghi * (sin e cos b + cos e sin b cos(A - g)), never below 0.
function facadeGain(ghiWm2, elevDeg, sunAzDeg, facadeAzDeg, slopeDeg = 90) {
  if (!(elevDeg > 0)) return 0;
  if (slopeDeg < 90) {
    const e = elevDeg * rad; const b = slopeDeg * rad;
    return ghiWm2 * Math.max(0, Math.sin(e) * Math.cos(b) + Math.cos(e) * Math.sin(b) * Math.cos((sunAzDeg - facadeAzDeg) * rad));
  }
  return ghiWm2 * Math.max(0, Math.cos((sunAzDeg - facadeAzDeg) * rad)) * Math.cos(elevDeg * rad);
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// body -> full clean settings (missing fields take the defaults), or throws
function validateSettings(b, registry) {
  if (!isObj(b)) throw new Error('body must be an object');
  const out = JSON.parse(JSON.stringify(DEFAULTS));
  if (b.enabled !== undefined) { if (typeof b.enabled !== 'boolean') throw new Error('enabled must be true or false'); out.enabled = b.enabled; }
  if (b.mode !== undefined) { if (!['comfort', 'eco', 'away'].includes(b.mode)) throw new Error('mode must be comfort, eco or away'); out.mode = b.mode; }
  if (b.tickS !== undefined) { if (!Number.isInteger(b.tickS) || b.tickS < 10 || b.tickS > 3600) throw new Error('tickS must be a whole number from 10 to 3600'); out.tickS = b.tickS; }
  if (b.holidayAs !== undefined) { if (!['sunday', 'none'].includes(b.holidayAs)) throw new Error('holidayAs must be sunday or none'); out.holidayAs = b.holidayAs; }
  if (b.visibleTo !== undefined) { if (!['household', 'admin'].includes(b.visibleTo)) throw new Error('visibleTo must be household or admin'); out.visibleTo = b.visibleTo; }
  if (b.inputs !== undefined) {
    if (!isObj(b.inputs)) throw new Error('inputs must be an object');
    for (const [k, id] of Object.entries(b.inputs)) {
      if (!(k in INPUTS)) throw new Error(`inputs.${k}: unknown input`);
      if (id === null || id === '') continue;
      const e = typeof id === 'string' && registry.get(id);
      if (!e) throw new Error(`inputs.${k}: unknown entity`);
      if (e.capability !== INPUTS[k]) throw new Error(`inputs.${k} must be an entity with capability ${INPUTS[k]}`);
      out.inputs[k] = id;
    }
  }
  // numbers/booleans/strings of the given section must keep the type of the default
  const section = (name, src, dst, path) => {
    if (src === undefined) return;
    if (!isObj(src)) throw new Error(`${path} must be an object`);
    for (const [k, v] of Object.entries(src)) {
      if (!(k in dst)) throw new Error(`${path}.${k}: unknown setting`);
      if (typeof v !== typeof dst[k] || (typeof v === 'number' && !Number.isFinite(v))) throw new Error(`${path}.${k} must be a ${typeof dst[k]}`);
      const range = RANGES[`${path}.${k}`];
      if (range && (v < range[0] || v > range[1])) throw new Error(`${path}.${k} must be from ${range[0]} to ${range[1]}`);
      if (/Time$/.test(k) && parseTimeToMinutes(v) === null) throw new Error(`${path}.${k} must be HH:MM`);
      dst[k] = v;
    }
  };
  section('summer', b.summer, out.summer, 'summer');
  section('heatExpected', b.heatExpected, out.heatExpected, 'heatExpected');
  section('coldAhead', b.coldAhead, out.coldAhead, 'coldAhead');
  if (out.summer.offC > out.summer.onC) throw new Error('summer.offC must not exceed onC');
  if (out.summer.dwellMin < 0) throw new Error('summer.dwellMin must be 0 or more');
  if (out.heatExpected.hysteresisK < 0 || out.coldAhead.hysteresisK < 0) throw new Error('hysteresisK must be 0 or more');
  if (b.warners !== undefined) {
    if (!isObj(b.warners)) throw new Error('warners must be an object');
    for (const k of Object.keys(b.warners)) if (!(k in out.warners)) throw new Error(`warners.${k}: unknown warner`);
    for (const k of Object.keys(out.warners)) section(k, b.warners[k], out.warners[k], `warners.${k}`);
  }
  if (!['off', 'proactive', 'reactive'].includes(out.warners.storm.forecastMode)) throw new Error('warners.storm.forecastMode must be off, proactive or reactive');
  const c = clampWarners(out.warners);
  out.warners = c.warners;
  Object.defineProperty(out, 'clamped', { value: c.clamped, enumerable: false }); // not stored, only reported
  if (b.facades !== undefined) {
    if (!Array.isArray(b.facades) || b.facades.length > 16) throw new Error('facades must be a list of at most 16');
    const seen = new Set();
    out.facades = b.facades.map((f, i) => {
      if (!isObj(f)) throw new Error(`facades[${i}] must be an object`);
      if (typeof f.id !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(f.id)) throw new Error(`facades[${i}].id must be 1 to 32 letters, digits, - or _`);
      if (seen.has(f.id)) throw new Error(`facades[${i}].id is a duplicate`);
      seen.add(f.id);
      if (typeof f.name !== 'string' || !f.name.trim() || f.name.length > 80) throw new Error(`facades[${i}].name is required (80 characters at most)`);
      if (typeof f.azimuthDeg !== 'number' || !(f.azimuthDeg >= 0 && f.azimuthDeg <= 360)) throw new Error(`facades[${i}].azimuthDeg must be 0 to 360`);
      const out = { id: f.id, name: f.name.trim(), azimuthDeg: f.azimuthDeg };
      if (f.slopeDeg !== undefined) {
        if (typeof f.slopeDeg !== 'number' || !(f.slopeDeg >= 0 && f.slopeDeg <= 90)) throw new Error(`facades[${i}].slopeDeg must be 0 to 90`);
        out.slopeDeg = f.slopeDeg;
      }
      return out;
    });
  }
  return out;
}

// input -> entity id or null: weather station first, then the forecast
function suggestInputs(registry) {
  const out = {};
  for (const k of Object.keys(INPUTS)) {
    const paths = [].concat(CLIMATE_FIELDS[k] || []);
    let id = null;
    for (const p of paths) id = id || registry.idFor('ecowitt', 'station', 0, p);
    if (!id && WU_FIELD[k]) id = registry.idFor('wunderground', 'pws', 0, WU_FIELD[k]); // connector comes in a later slice
    if (!id && FORECAST_FALLBACK[k]) id = registry.idFor('forecast', 'open-meteo', 0, FORECAST_FALLBACK[k]);
    out[k] = id;
  }
  return out;
}

// which inputs each feature needs and which of them are still unset
const NEEDS = {
  summerMode: ['outdoorTemperature'], heat: ['outdoorTemperature'], frost: ['outdoorTemperature', 'outdoorHumidity'],
  storm: ['windSpeed', 'windGust', 'windDirection'], shading: ['solarRadiation'],
};
function needs(settings) {
  return Object.entries(NEEDS).map(([feature, keys]) => ({ feature, missing: keys.filter((k) => !settings.inputs[k]) }));
}

// the heat-expected hysteresis edges, shared by the signal and the sunvent probe/simulation (one copy)
const HEAT_EXPECTED = (h) => ({ holds: (v) => v > h.maxC, released: (v) => v < h.maxC - h.hysteresisK });

// weather source pickers (/climate, /warnings): entities per input grouped by source
const SOURCES = ['ecowitt', 'wunderground', 'forecast'];
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// display name only, never stored: alias wins, else the catalogue's station-field name, else the raw name
function sourceName(e, src, lang) {
  if (e.alias) return e.alias;
  const known = (key, p) => { const v = i18n.t(lang, key, p); return v !== key ? v : null; };
  let n = null;
  if (src === 'ecowitt') {
    n = known(`ecowitt.field.${e.field}`);
    // ponytail: same rule as fieldName in admin-static/ecowitt.mjs
    const m = !n && /^(\w+?)_ch(\d)\.(\w+)$/.exec(e.field || '');
    if (m) n = known(`ecowitt.field.${m[1]}_chN.${m[3]}`, { n: m[2] });
  } else if (src === 'wunderground') n = known(`wunderground.field.${e.field}`);
  n = n || e.name;
  return src === 'other' && e.room && e.room !== 'No room' ? `${n} · ${e.room}` : n;
}

function sourceGroups(registry, key, lang) {
  const groups = Object.fromEntries([...SOURCES, 'other'].map((s) => [s, []]));
  for (const e of registry.list()) {
    if (!e.present || e.capability !== INPUTS[key] || e.connector === 'climate') continue;
    const st = registry.getState(e.id);
    const v = st && st.available !== false ? num(st.value) : null;
    const src = SOURCES.includes(e.connector) ? e.connector : 'other';
    groups[src].push({ id: e.id, name: sourceName(e, src, lang), value: v, unit: e.unit || '', unsupported: Boolean(st && st.attrs && st.attrs.unsupported) });
  }
  return [...SOURCES, ...(groups.other.length ? ['other'] : [])].map((s) => ({ source: s, options: groups[s] }));
}

module.exports = { SOURCES, num, sourceName, sourceGroups, HEAT_EXPECTED, DEFAULTS, INPUTS, FORECAST_FALLBACK, RANGES, facadeGain, validateSettings, clampWarners, needs, suggestInputs };
