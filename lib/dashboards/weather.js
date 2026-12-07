'use strict';

// Data of the Weather dashboard. Read only: registry, recorder and the forecast cache are queried; nothing is fetched or switched.
// Source per quantity: the dashboard's own choice, else the climate input (a station or own sensor), else Ecowitt station, Wunderground
// station (pws), forecast. A quantity without a source is left out; a value that is not there is null, never 0.
// No answer of data() carries an entity id or a device name.

const { getSetting, setSetting } = require('../core/db');
const { zonedMs } = require('../core/time');
const { localDate } = require('../core/astro');
const { addDays } = require('../core/holidays');
const { DAYS, aheadOf, sky } = require('./outlook');

const WEATHER_RANGES = ['24h', '7d'];
const pad = (n) => String(n).padStart(2, '0');
const str = (d) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round1 = (v) => Math.round(v * 10) / 10;
const TREND_SEC = 3 * 3600;
const RAIN_BAR_DAYS = 30;

const piezo = (f) => [`rainfall.${f}`, `rainfall_piezo.${f}`];
// key: [capabilities, unit (null = any), Ecowitt station fields, pws field, forecast field, climate input]
const QUANTITIES = {
  temperature: [['temperature'], null, ['outdoor.temperature'], 'temperature', 'temperature.now', 'outdoorTemperature'],
  humidity: [['humidity'], null, ['outdoor.humidity'], 'humidity', null, 'outdoorHumidity'],
  dewPoint: [['measurement', 'temperature'], '°C', ['outdoor.dew_point'], 'dewPoint'],
  pressure: [['pressure'], null, ['pressure.relative'], 'pressure'],
  windSpeed: [['wind'], null, ['wind.wind_speed'], 'windSpeed', 'windSpeed.now', 'windSpeed'],
  windGust: [['wind'], null, ['wind.wind_gust'], 'windGust', null, 'windGust'],
  windDirection: [['windDirection'], null, ['wind.wind_direction'], 'windDirection', null, 'windDirection'],
  rainRate: [['rainRate'], null, piezo('rain_rate'), 'precipRate'],
  rainToday: [['precipitation'], 'mm', piezo('daily'), 'precipTotal'],
  rainMonth: [['precipitation'], 'mm', piezo('monthly')],
  rainYear: [['precipitation'], 'mm', piezo('yearly')],
  solar: [['solarRadiation'], null, ['solar_and_uvi.solar'], 'solarRadiation', 'solarRadiation.now', 'solarRadiation'],
  uv: [['uv'], null, ['solar_and_uvi.uvi'], 'uv'],
};
const KEYS = Object.keys(QUANTITIES);
const SOURCE_KINDS = ['ecowitt', 'wunderground', 'forecast'];
const kindOf = (e) => (SOURCE_KINDS.includes(e.connector) ? e.connector : 'other');

const usable = (registry, id) => { const e = id && registry.get(id); return e && e.present !== false ? e : null; };
const fits = (e, key) => { const [caps, unit] = QUANTITIES[key]; return caps.includes(e.capability) && (!unit || e.unit === unit) && e.connector !== 'reports' && e.connector !== 'climate'; };

function autoSource(registry, key, climateInputs = {}) {
  const [, , station, pws, forecast, input] = QUANTITIES[key];
  const chosen = input && usable(registry, climateInputs[input]);
  if (chosen && chosen.connector !== 'forecast') return chosen.id;
  const ids = [...station.map((f) => registry.idFor('ecowitt', 'station', 0, f)), pws && registry.idFor('wunderground', 'pws', 0, pws), forecast && registry.idFor('forecast', 'open-meteo', 0, forecast)];
  return ids.find((id) => usable(registry, id) && !(((registry.getState(id) || {}).attrs) || {}).unsupported) || null;
}

// -> {key: entityId|null}
function resolveSources({ db, registry, climate = null }) {
  const own = ((getSetting(db, 'dashboards', {}).weather) || {}).sources || {};
  const inputs = climate ? climate.settings().inputs : {};
  return Object.fromEntries(KEYS.map((k) => {
    const e = usable(registry, own[k]);
    return [k, e && fits(e, k) ? e.id : autoSource(registry, k, inputs)];
  }));
}

// 3 h change against the value held 3 h ago; rows = raw rows. null without a value from about then.
function trendOf(rows, current, nowSec, threshold) {
  if (current === null) return null;
  const at = nowSec - TREND_SEC;
  const before = rows.filter((r) => r.t <= at && r.t >= at - 3600);
  const ref = before.length ? before[before.length - 1] : rows.find((r) => r.t > at && r.t <= at + 1200);
  if (!ref) return null;
  const delta = round1(current - ref.av);
  return { delta, dir: delta >= threshold ? 'up' : delta <= -threshold ? 'down' : 'steady' };
}

function createWeatherView({ db, registry, recorder, climate = null, forecast = null, tz, now = Date.now }) {
  const sec = (d, zone) => Math.round(zonedMs(d, 0, zone) / 1000);
  const rows = (id, from, to, res) => (id && recorder.get(id) ? recorder.range(id, from, to, res).filter((r) => Number.isFinite(r.av)) : []);
  const live = (id) => { const st = id && registry.getState(id); return st && st.available !== false ? num(st.value) : null; };

  // rain per local day from the highest value of the station's "today" counter
  // ponytail: a sample taken just after midnight, before the station reset its counter, books yesterday's total on today; use the hour rows (last value of hour 0) if that shows up
  function rainDays(id, from, nowSec, zone) {
    const out = new Map(rows(id, sec(from, zone), nowSec, 'day').map((r) => [str(localDate(new Date(r.t * 1000), zone)), r.mx]));
    const v = live(id);
    const today = str(localDate(new Date(nowSec * 1000), zone));
    if (v !== null) out.set(today, Math.max(v, out.get(today) || 0));
    return new Map([...out].filter(([d]) => d >= str(from)).sort());
  }

  function rain(ids, nowSec, zone) {
    const today = localDate(new Date(nowSec * 1000), zone);
    const history = Boolean(ids.rainToday && recorder.get(ids.rainToday));
    const sum = (from) => {
      const days = history ? rainDays(ids.rainToday, from, nowSec, zone) : new Map();
      if (!days.size) return null;
      const first = [...days.keys()][0];
      return { mm: round1([...days.values()].reduce((a, v) => a + v, 0)), days: days.size, since: first > str(from) ? first : null };
    };
    // the station's own counter wins; without one the recorded days are added up and the start is named
    const period = (key, from) => (ids[key] ? (live(ids[key]) === null ? null : { mm: live(ids[key]), since: null }) : sum(from));
    return {
      rate: live(ids.rainRate), today: live(ids.rainToday),
      week: sum(addDays(today.year, today.month, today.day, -6)),
      month: period('rainMonth', { ...today, day: 1 }),
      year: period('rainYear', { year: today.year, month: 1, day: 1 }),
    };
  }

  function forecastInfo() {
    if (!forecast) return { state: 'disabled', days: [] };
    const st = forecast.status();
    const state = st.reasonCode || (!st.hasData ? 'waiting' : st.stale ? 'stale' : 'ok');
    const today = str(localDate(new Date(now()), tz()));
    const days = forecast.daily().slice(0, DAYS).map((d) => ({ ...d, ahead: aheadOf(d.date, today), sky: sky(d) }));
    return { state, provider: st.provider, until: days.length ? days[days.length - 1].date : null, nextFetchAt: st.nextFetchAt || null, days };
  }

  function data() {
    const zone = tz();
    const nowSec = Math.floor(now() / 1000);
    const start = sec(localDate(new Date(nowSec * 1000), zone), zone);
    const ids = resolveSources({ db, registry, climate });
    const sources = {};
    const values = {};
    for (const k of KEYS) {
      if (!ids[k]) continue;
      const e = registry.get(ids[k]);
      sources[k] = kindOf(e);
      values[k] = { v: live(ids[k]), unit: e.unit || '' };
    }
    const range = (key) => {
      const list = rows(ids[key], start, nowSec, 'raw');
      if (!list.length) return null;
      const all = [...list, ...(live(ids[key]) === null ? [] : [{ t: nowSec, av: live(ids[key]) }])];
      const min = all.reduce((a, r) => (r.av < a.av ? r : a));
      const max = all.reduce((a, r) => (r.av > a.av ? r : a));
      return { min: min.av, minAt: min.t * 1000, max: max.av, maxAt: max.t * 1000 };
    };
    const trend = (key, threshold) => trendOf(rows(ids[key], nowSec - TREND_SEC - 3600, nowSec, 'raw'), live(ids[key]), nowSec, threshold);
    const fc = forecastInfo();
    return {
      asOf: nowSec * 1000,
      configured: Object.keys(sources).length > 0 || fc.days.length > 0,
      station: Object.values(sources).some((s) => s !== 'forecast'),
      recorded: KEYS.some((k) => ids[k] && recorder.get(ids[k])),
      sources,
      now: values,
      today: { temperature: range('temperature'), humidity: range('humidity') },
      trend: { temperature: trend('temperature', 0.5), pressure: trend('pressure', 1) },
      rain: rain(ids, nowSec, zone),
      forecast: fc,
    };
  }

  // series for lib/history/chart.js
  function charts(range) {
    const zone = tz();
    const nowSec = Math.floor(now() / 1000);
    const today = localDate(new Date(nowSec * 1000), zone);
    const ids = resolveSources({ db, registry, climate });
    const fromSec = nowSec - (range === '7d' ? 7 : 1) * 86400;
    const series = (list) => list.flatMap(([key, color, axis]) => {
      const points = rows(ids[key], fromSec, nowSec, range === '7d' ? 'hour' : 'raw').map((r) => ({ t: r.t, av: r.av, mn: r.mn, mx: r.mx }));
      return points.length ? [{ key, unit: registry.get(ids[key]).unit || '', color, axis, style: 'line', points }] : [];
    });
    const first = addDays(today.year, today.month, today.day, -(RAIN_BAR_DAYS - 1));
    const bars = ids.rainToday && recorder.get(ids.rainToday)
      ? [...rainDays(ids.rainToday, first, nowSec, zone)].map(([d, v]) => { const [year, month, day] = d.split('-').map(Number); return { t: sec({ year, month, day }, zone) + 43200, av: v, mn: v, mx: v }; })
      : [];
    const hours = forecast ? forecast.hourly(nowSec - 3600, nowSec + 48 * 3600) : null;
    const fcSeries = (key, field, unit, color, axis, style = 'line', minTop) => {
      const points = (hours || []).filter((h) => num(h[field]) !== null).map((h) => ({ t: h.t, av: h[field], mn: h[field], mx: h[field] }));
      return points.length ? [{ key, unit, color, axis, style, minTop, points }] : [];
    };
    const end = hours && hours.length ? hours[hours.length - 1].t : nowSec;
    return {
      fromSec, toSec: nowSec,
      air: series([['temperature', 's5', 'left'], ['dewPoint', 's1', 'left'], ['humidity', 's3', 'right']]),
      wind: series([['windSpeed', 's1', 'left'], ['windGust', 's4', 'left'], ['pressure', 's6', 'right']]),
      rain: { fromSec: sec(first, zone), toSec: sec(addDays(today.year, today.month, today.day, 1), zone), series: bars.length ? [{ key: 'rainDay', unit: 'mm', color: 's1', axis: 'left', style: 'bar', minTop: 5, points: bars }] : [] },
      forecast: {
        fromSec: nowSec - 3600, toSec: end,
        air: [...fcSeries('fcTemp', 'temp', '°C', 's5', 'left'), ...fcSeries('fcRain', 'precip', 'mm', 's1', 'right', 'bar', 2)],
        wind: [...fcSeries('fcWind', 'wind', 'km/h', 's1', 'left'), ...fcSeries('fcGust', 'gust', 'km/h', 's4', 'left')],
      },
    };
  }

  // admin only (carries ids): the picker of each quantity
  function sourceChoices() {
    const own = ((getSetting(db, 'dashboards', {}).weather) || {}).sources || {};
    const inputs = climate ? climate.settings().inputs : {};
    return KEYS.map((key) => ({
      key,
      chosen: usable(registry, own[key]) ? own[key] : null,
      auto: autoSource(registry, key, inputs),
      options: registry.list().filter((e) => e.present !== false && fits(e, key)).map((e) => ({ id: e.id, source: kindOf(e), name: e.alias || e.name })),
    }));
  }

  // body {weather:{sources:{key: entityId|null}}}; null = automatic. Everything is checked before anything is stored.
  function saveSettings(body) {
    const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
    const only = (o, k) => isObj(o) && Object.keys(o).length === 1 && isObj(o[k]);
    if (!only(body, 'weather') || !only(body.weather, 'sources')) throw new Error('body must be {weather:{sources}}');
    const row = getSetting(db, 'dashboards', {});
    const sources = { ...((row.weather || {}).sources) };
    for (const [key, id] of Object.entries(body.weather.sources)) {
      if (!Object.prototype.hasOwnProperty.call(QUANTITIES, key)) throw new Error('unknown quantity');
      if (id === null) { delete sources[key]; continue; }
      const e = typeof id === 'string' && usable(registry, id);
      if (!e || !fits(e, key)) throw new Error(`${key}: not a value that fits`);
      sources[key] = id;
    }
    setSetting(db, 'dashboards', { ...row, weather: { ...row.weather, sources } });
    return settings();
  }
  const settings = () => ({ weather: { sources: ((getSetting(db, 'dashboards', {}).weather) || {}).sources || {} } });

  return { data, charts, sourceChoices, settings, saveSettings, forecast: forecastInfo, tz };
}

module.exports = { WEATHER_RANGES, QUANTITIES, resolveSources, trendOf, createWeatherView };
