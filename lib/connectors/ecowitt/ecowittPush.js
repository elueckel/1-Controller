'use strict';

// Pure functions, no I/O.
//
// Parses the payload an Ecowitt console/gateway sends to a "Customized Server"
// (WSView Plus -> Others -> DIY Upload Servers -> Customized, protocol type
// "Ecowitt"). The console POSTs application/x-www-form-urlencoded with FLAT,
// imperial-unit keys: tempf, humidity, soilmoisture1, ...
//
// The Ecowitt *cloud* API instead returns a NESTED, metric structure
// ({ outdoor: { temperature: { value, unit, time } } }). This module normalises
// the push payload into exactly that shape, so both sources are
// indistinguishable downstream: field labels (ecowittFields.js), feature
// carriers (featureMapper.js), station composition (ecowittStationPaths) and
// device naming (deviceCatalog.js) all keep working unchanged — and switching a
// user from cloud to push does not rename a single Homematic device.
//
// Only sensors that are actually paired are transmitted, so every field is
// optional and an unknown key must never break the parse.

const querystring = require('querystring');
const { fToC, inToMm, inHgToHpa, mphToKmh } = require('./units');

// Keys that identify the station rather than measure anything. They are
// reported separately and never become Homematic values. PASSKEY is listed so it is
// neither shown as an unknown key nor stored or logged: owner decision 2026-12-01,
// the plugin does not check a station key at all (WSView Plus cannot set one).
const META_KEYS = new Set(['PASSKEY', 'stationtype', 'dateutc', 'freq', 'runtime', 'model', 'interval']);

const identity = (n) => n;

// flat key -> [canonical dotted path, converter, unit]
const FIELD_MAP = {
  // --- outdoor ---
  tempf: ['outdoor.temperature', fToC, '℃'],
  humidity: ['outdoor.humidity', identity, '%'],
  dewptf: ['outdoor.dew_point', fToC, '℃'],
  heatindexf: ['outdoor.heat_index', fToC, '℃'],
  windchillf: ['outdoor.wind_chill', fToC, '℃'],

  // --- indoor ---
  indoortempf: ['indoor.temperature', fToC, '℃'],
  indoorhumidity: ['indoor.humidity', identity, '%'],

  // --- pressure ---
  baromrelin: ['pressure.relative', inHgToHpa, 'hPa'],
  baromabsin: ['pressure.absolute', inHgToHpa, 'hPa'],

  // --- wind ---
  winddir: ['wind.wind_direction', identity, 'º'],
  windspeedmph: ['wind.wind_speed', mphToKmh, 'km/h'],
  windgustmph: ['wind.wind_gust', mphToKmh, 'km/h'],
  maxdailygust: ['wind.wind_gust_max_daily', mphToKmh, 'km/h'],

  // --- rain (tipping bucket) ---
  rainratein: ['rainfall.rain_rate', inToMm, 'mm/hr'],
  eventrainin: ['rainfall.event', inToMm, 'mm'],
  hourlyrainin: ['rainfall.hourly', inToMm, 'mm'],
  dailyrainin: ['rainfall.daily', inToMm, 'mm'],
  weeklyrainin: ['rainfall.weekly', inToMm, 'mm'],
  monthlyrainin: ['rainfall.monthly', inToMm, 'mm'],
  yearlyrainin: ['rainfall.yearly', inToMm, 'mm'],
  totalrainin: ['rainfall.total', inToMm, 'mm'],

  // --- rain (piezo, newer stations report these alongside or instead) ---
  rrain_piezo: ['rainfall_piezo.rain_rate', inToMm, 'mm/hr'],
  erain_piezo: ['rainfall_piezo.event', inToMm, 'mm'],
  hrain_piezo: ['rainfall_piezo.hourly', inToMm, 'mm'],
  drain_piezo: ['rainfall_piezo.daily', inToMm, 'mm'],
  wrain_piezo: ['rainfall_piezo.weekly', inToMm, 'mm'],
  mrain_piezo: ['rainfall_piezo.monthly', inToMm, 'mm'],
  yrain_piezo: ['rainfall_piezo.yearly', inToMm, 'mm'],

  // --- solar / UV ---
  solarradiation: ['solar_and_uvi.solar', identity, 'W/m²'],
  uv: ['solar_and_uvi.uvi', identity, ''],

  // --- lightning ---
  lightning: ['lightning.distance', identity, 'km'],
  lightning_num: ['lightning.count', identity, ''],
  lightning_time: ['lightning.time', identity, ''],

  // --- air quality (indoor console) ---
  co2: ['co2.co2', identity, 'ppm'],
  co2_24h: ['co2.co2_24h', identity, 'ppm'],

  // --- main outdoor array battery ---
  wh65batt: ['battery.wh65', identity, ''],
  wh25batt: ['battery.wh25', identity, ''],
  wh40batt: ['battery.wh40', identity, ''],
};

// Multi-channel sensors, matched by pattern. The canonical channel groups are
// chosen to hit the label patterns ecowittFields.js already understands
// (soil_chN, temp_chN, humidity_chN, battery.*), so translated names and the
// battery-before-moisture rule apply without extra work.
const CHANNEL_PATTERNS = [
  [/^temp(\d)f$/, (m) => [`temp_ch${m[1]}.temperature`, fToC, '℃']],
  [/^humidity(\d)$/, (m) => [`humidity_ch${m[1]}.humidity`, identity, '%']],
  [/^soilmoisture_?(?:ch)?(\d)$/, (m) => [`soil_ch${m[1]}.soilmoisture`, identity, '%']],
  [/^tf_ch(\d)$/, (m) => [`tf_ch${m[1]}.temperature`, fToC, '℃']],
  [/^pm25_ch(\d)$/, (m) => [`pm25_ch${m[1]}.pm25`, identity, 'µg/m³']],
  [/^pm25_avg_24h_ch(\d)$/, (m) => [`pm25_ch${m[1]}.pm25_24h`, identity, 'µg/m³']],
  [/^leak_ch(\d)$/, (m) => [`leak_ch${m[1]}.leak`, identity, '']],
  // Battery patterns must stay in the battery.* group: a value named
  // "soilbatt2" is a VOLTAGE, and letting it look like a moisture reading
  // would publish 1.3 V as 1 % humidity.
  [/^batt(\d)$/, (m) => [`battery.ch${m[1]}`, identity, '']],
  [/^soilbatt(\d)$/, (m) => [`battery.soilmoisture_sensor_ch${m[1]}`, identity, 'V']],
  [/^pm25batt(\d)$/, (m) => [`battery.pm25_sensor_ch${m[1]}`, identity, '']],
  [/^leakbatt(\d)$/, (m) => [`battery.leak_sensor_ch${m[1]}`, identity, '']],
  [/^tf_batt(\d)$/, (m) => [`battery.tf_sensor_ch${m[1]}`, identity, 'V']],
];

function resolveKey(key) {
  const direct = FIELD_MAP[key];
  if (direct) return direct;
  for (const [pattern, build] of CHANNEL_PATTERNS) {
    const match = pattern.exec(key);
    if (match) return build(match);
  }
  return null;
}

// "2026-08-23 07:16:10" (UTC) -> epoch seconds, matching the cloud's `time`.
function parseDateUtc(value) {
  if (!value) return null;
  const ms = Date.parse(`${String(value).replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? Math.round(ms / 1000) : null;
}

// Plausible range per canonical path, after unit conversion; first match wins. A value
// outside is dropped like '--' (the entity turns unavailable). No entry: unbounded.
const RANGES = [
  [/\.(temperature|dew_point|heat_index|wind_chill)$/, -60, 80],
  [/\.(humidity|soilmoisture)$/, 0, 100],
  [/^pressure\./, 500, 1100],
  [/^wind\.wind_direction$/, 0, 360],
  [/^wind\./, 0, 400],
  [/\.rain_rate$/, 0, 1000],
  [/^rainfall/, 0, 100000],
  [/^solar_and_uvi\.solar$/, 0, 2000],
  [/^solar_and_uvi\.uvi$/, 0, 30],
  [/^lightning\.distance$/, 0, 100],
  [/^lightning\.count$/, 0, 1e6],
  [/^co2\./, 0, 50000],
  [/\.pm25(_24h)?$/, 0, 2000],
  [/\.leak$/, 0, 1],
];
const NUMBER = /^-?\d+(\.\d+)?$/; // no ' ', hex, exponent, NaN, Infinity
function inRange(path, v) {
  const r = RANGES.find(([re]) => re.test(path));
  return !r || (v >= r[1] && v <= r[2]);
}

/**
 * @param {string} body raw application/x-www-form-urlencoded payload
 * @returns {{ raw: object, meta: object }} meta carries stationType, unknownKeys, outOfRange, ...
 *   `raw` is shaped exactly like EcowittClient.getRealTime()'s return value.
 */
function parseEcowittPost(body) {
  const form = querystring.parse(String(body || ''));
  const receivedAt = Math.round(Date.now() / 1000);
  const time = String(parseDateUtc(form.dateutc) || receivedAt);

  const raw = {};
  const unknownKeys = [];
  const outOfRange = [];
  const one = (v) => (Array.isArray(v) ? undefined : v); // a repeated key is garbage

  for (const [key, rawValue] of Object.entries(form)) {
    if (META_KEYS.has(key)) continue;

    const resolved = resolveKey(key);
    if (!resolved) {
      if (unknownKeys.length < 20) unknownKeys.push(key.slice(0, 40));
      continue;
    }

    // The console sends "--" or an empty string for a sensor that is paired but
    // currently not reporting. Publishing that as 0 would look like a real
    // reading, so it is dropped instead (as is anything that is not a plain decimal).
    const text = one(rawValue);
    if (typeof text !== 'string' || !NUMBER.test(text)) continue;
    const n = Number(text);
    if (!Number.isFinite(n)) continue;

    const [path, convert, unit] = resolved;
    const converted = Math.round(convert(n) * 100) / 100;
    if (!inRange(path, converted)) { outOfRange.push(path); continue; }
    const [group, field] = path.split('.');
    if (!raw[group]) raw[group] = {};
    // Round to a sane precision: converting °F to °C otherwise yields values
    // like 14.222222222222221 in the UI.
    raw[group][field] = { time, unit, value: String(converted) };
  }

  const meta = {
    receivedAt: receivedAt * 1000,
    stationType: typeof form.stationtype === 'string' ? form.stationtype.slice(0, 40) : '',
    frequency: typeof form.freq === 'string' ? form.freq.slice(0, 20) : '',
    runtimeSec: typeof form.runtime === 'string' && Number.isFinite(Number(form.runtime)) ? Number(form.runtime) : null,
    dateUtc: typeof form.dateutc === 'string' ? form.dateutc.slice(0, 30) : '',
    fieldCount: Object.values(raw).reduce((sum, group) => sum + Object.keys(group).length, 0),
    // Keys the station sent that this plugin has no mapping for. Part of meta
    // so a caller passing `meta` around cannot lose them.
    unknownKeys,
    outOfRange,
  };

  return { raw, meta };
}

module.exports = { parseEcowittPost, FIELD_MAP, CHANNEL_PATTERNS, META_KEYS };
