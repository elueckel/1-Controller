'use strict';

// Opt-in recording for the three dashboards: which values they need, what that costs in storage, and switching it on after the user confirmed.
// Rules: only values that are not recorded yet are added; an existing configuration is never touched; history that is still stored is never given a shorter retention.
// Read only towards devices: only the recorder configuration changes.

const { getSetting, setSetting } = require('../core/db');
const ds = require('../history/downsample');
const { resolveSources } = require('./weather');

const TABS = ['energy', 'climate', 'weather'];
const CHOICES = ['standard', 'tier1m', 'tier6m', 'long', 'lean', 'all'];
// what the assistant preselects for values that are not recorded yet; a stored retention that is longer wins (keep())
const TAB_DEFAULT = { energy: 'standard', climate: 'standard', weather: 'long' };
const ON_CHANGE_ROWS_PER_DAY = 300;

// steady size in MB of one series: raw rows about 25 bytes, hour and day rows about 60 bytes. "Kept forever" tiers count one year (they keep growing).
function estimate(mode, intervalS, retention) {
  const p = ds.RETENTION[retention] || ds.RETENTION[ds.DEFAULT_RETENTION];
  const days = (v) => (v === null ? 365 : v);
  const rawPerDay = mode === 'interval' ? 86400 / intervalS : ON_CHANGE_ROWS_PER_DAY;
  return (rawPerDay * days(p.rawDays) * 25 + 24 * days(p.hourDays) * 60 + days(p.dayDays) * 60) / 1e6;
}

// true when policy a keeps every tier at least as long as b
function covers(a, b) {
  const x = ds.retentionPolicy(a);
  const y = ds.retentionPolicy(b);
  return ['rawDays', 'hourDays', 'dayDays'].every((k) => (x[k] === null ? Infinity : x[k]) >= (y[k] === null ? Infinity : y[k]));
}

const change = () => ({ mode: 'on-change', intervalS: 60 });
const every = (intervalS) => ({ mode: 'interval', intervalS });

const WEATHER_STATION = {
  'outdoor.temperature': change(), 'outdoor.humidity': change(), 'outdoor.dew_point': change(),
  'indoor.temperature': change(), 'indoor.humidity': change(),
  'pressure.relative': every(300), 'wind.wind_speed': every(60), 'wind.wind_gust': every(60), 'wind.wind_direction': every(60),
  'rainfall.rain_rate': every(60), 'rainfall.daily': every(300), 'rainfall_piezo.rain_rate': every(60), 'rainfall_piezo.daily': every(300),
  'solar_and_uvi.solar': every(60), 'solar_and_uvi.uvi': every(60),
};
const WEATHER_PWS = {
  temperature: change(), humidity: change(), dewPoint: change(), pressure: every(300), windSpeed: every(60), windGust: every(60),
  windDirection: every(60), precipRate: every(60), precipTotal: every(300), uv: every(60), solarRadiation: every(60),
};

function createDashboardRecording({ db, registry, recorder, energy, costs, climate = null }) {
  function wanted(tab) {
    const out = new Map(); // entityId -> spec; the first entry wins
    const add = (id, spec) => {
      const e = id && registry.get(id);
      if (!e || e.connector === 'reports' || out.has(id)) return;
      const v = (registry.getState(id) || {}).value;
      if (typeof v === 'string') return; // the recorder stores numbers only
      out.set(id, spec);
    };
    const all = () => registry.list().filter((e) => e.present !== false);
    if (tab === 'energy') {
      const s = energy.settings();
      for (const k of ['pvPower', 'homePower', 'gridPower', 'batteryPower', 'heatPumpPower', 'carPower']) add(s[k], every(60));
      add(s.batterySoc, every(300));
      for (const k of ['pvEnergy', 'homeEnergy', 'gridImportEnergy', 'gridExportEnergy']) add(s[k], change());
      const cands = new Map(costs.candidates().consumers.map((c) => [c.id, c]));
      for (const { id } of costs.settings().consumers) {
        const c = cands.get(id);
        if (c) add(c.energyId || c.powerId, c.energyId ? change() : every(60));
      }
    } else if (tab === 'climate') {
      const zones = climate ? climate.zoneStore.list() : [];
      for (const z of zones) add(z.temperatureEntityId, change());
      const list = all();
      const rooms = new Set(list.filter((e) => e.capability === 'setpoint' && e.roomId).map((e) => e.roomId));
      for (const e of list) if (e.connector === 'hm' && (e.field === 'actualTemperature' || e.field === 'humidity') && rooms.has(e.roomId)) add(e.id, change());
      // the outdoor value the Climate tab uses (climate input, else the weather source); a forecast is not history of the house
      const outdoor = (climate && climate.settings().inputs.outdoorTemperature) || resolveSources({ db, registry, climate }).temperature;
      if (outdoor && registry.get(outdoor) && registry.get(outdoor).connector !== 'forecast') add(outdoor, change());
      for (const z of zones) { for (const id of z.setpointEntityIds) add(id, change()); for (const id of z.windowEntityIds) add(id, change()); }
      for (const e of list) if (e.capability === 'setpoint' || e.capability === 'valve' || (e.connector === 'climate' && e.field === 'heatingDemand')) add(e.id, change());
    } else if (tab === 'weather') {
      const list = all();
      const station = list.filter((e) => e.connector === 'ecowitt' && e.deviceId === 'station' && WEATHER_STATION[e.field]);
      for (const e of station) add(e.id, WEATHER_STATION[e.field]);
      if (!station.length) for (const e of list) if (e.connector === 'wunderground' && e.deviceId === 'pws' && WEATHER_PWS[e.field]) add(e.id, WEATHER_PWS[e.field]);
      // what the Weather tab really shows (own choice, climate input, pws filling a gap); forecast values are not history of the house
      for (const [key, id] of Object.entries(resolveSources({ db, registry, climate }))) {
        if (id && registry.get(id).connector !== 'forecast') add(id, WEATHER_PWS[key === 'solar' ? 'solarRadiation' : key === 'rainRate' ? 'precipRate' : key === 'rainToday' ? 'precipTotal' : key] || change());
      }
    }
    return out;
  }

  // history that is still stored for a value that is not recorded any more keeps at least its old retention
  const stored = () => new Map((typeof recorder.series === 'function' ? recorder.series() : []).map((s) => [s.entityId, s.retention]));
  const keep = (chosen, old) => (old && !covers(chosen, old) ? old : chosen);

  function needs(tab) {
    const old = stored();
    const items = [...wanted(tab)].map(([entityId, spec]) => {
      const e = registry.get(entityId);
      const cur = recorder.get(entityId);
      const retention = cur ? cur.retention : keep(TAB_DEFAULT[tab], old.get(entityId));
      const mode = cur ? cur.mode : spec.mode;
      const intervalS = cur ? cur.intervalS : spec.intervalS;
      const choices = [...new Set([...CHOICES, retention])];
      return { entityId, name: e.alias || e.name, room: e.room && e.room !== 'No room' ? e.room : '', recorded: Boolean(cur), mode, intervalS, retention,
        mb: Object.fromEntries(choices.map((r) => [r, estimate(mode, intervalS, r)])) };
    });
    return { tab, retention: TAB_DEFAULT[tab], choices: CHOICES, items, recorder: recorder.state };
  }

  // body {confirm:true, items:[{entityId, retention}]} -> {added:[ids]}; throws on anything the dashboard did not offer. All items are checked before the first one is saved.
  function activate(tab, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'confirm' && k !== 'items')) throw new Error('body must be {confirm, items}');
    if (body.confirm !== true) throw new Error('confirm must be true');
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 500) throw new Error('items must be a list of 1 to 500 values');
    const offered = wanted(tab);
    const old = stored();
    const todo = new Map();
    for (const it of body.items) {
      if (!it || typeof it !== 'object' || Object.keys(it).some((k) => k !== 'entityId' && k !== 'retention')) throw new Error('items must be {entityId, retention}');
      const spec = offered.get(it.entityId);
      if (!spec) throw new Error('entityId is not a value of this dashboard');
      const retention = it.retention === undefined ? TAB_DEFAULT[tab] : it.retention;
      // needs() may offer the retention of a stored history that is not one of the choices; sending it back is fine
      if (retention !== old.get(it.entityId) && !CHOICES.includes(retention)) throw new Error(`unknown retention ${String(retention).slice(0, 20)}`);
      if (!recorder.get(it.entityId)) todo.set(it.entityId, { entityId: it.entityId, mode: spec.mode, intervalS: spec.intervalS, retention: keep(retention, old.get(it.entityId)) });
    }
    for (const row of todo.values()) recorder.save(row);
    const added = [...todo.keys()];
    if (added.length) {
      const s = getSetting(db, 'dashboards', {});
      const prev = (s.added && s.added[tab]) || [];
      setSetting(db, 'dashboards', { ...s, added: { ...s.added, [tab]: [...new Set([...prev, ...added])] } });
    }
    return { added };
  }

  return { needs, activate };
}

module.exports = { TABS, CHOICES, TAB_DEFAULT, estimate, covers, createDashboardRecording };
