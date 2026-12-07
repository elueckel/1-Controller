'use strict';
// Shared fixture of the dashboard tests: a plant (PV, house, grid, battery, state of charge), one measured socket, a heating group with wall
// thermostat and a weather station, a fake recorder with a day phase (surplus: charge + feed-in) and a night phase (battery + grid).
const { EventEmitter } = require('node:events');
const { openDb } = require('../../lib/core/db');
const { Registry } = require('../../lib/core/registry');
const { createEnergy } = require('../../lib/history/energy');
const { createCosts } = require('../../lib/history/costs');

const NOW = Date.UTC(2026, 11, 4, 11, 0); // 12:00 local (Europe/Berlin)
const FROM = NOW / 1000 - 3 * 86400;
const day = (t) => { const h = (Math.floor(t / 3600) + 1) % 24; return h >= 8 && h < 18; };

function fixture({ now = () => NOW, db = openDb(':memory:') } = {}) {
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const plant = (field, name, unit, value, capability = 'power') => ({ deviceId: 'plant', channelIndex: 0, field, capability, name, room: '', unit, value });
  registry.sync('sigenergy', [plant('pvPower', 'PV', 'W', 5000), plant('homePower', 'Home', 'W', 2000), plant('gridPower', 'Grid', 'W', -2000), plant('batteryPower', 'Battery', 'W', 1000), plant('batterySoc', 'SoC', '%', 60, 'soc')]);
  registry.sync('shelly', [{ deviceId: 'plug', channelIndex: 0, field: 'power', capability: 'power', name: 'Dryer', room: 'Keller', unit: 'W', value: 1200 }]);
  registry.sync('hm', [
    { deviceId: 'W', channelIndex: 1, field: 'actualTemperature', capability: 'temperature', name: 'Wall', roomId: 'r1', room: 'Bad', unit: '°C', value: 21 },
    { deviceId: 'G', channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name: 'Bad heating', roomId: 'r1', room: 'Bad', unit: '°C', value: 22 },
    { deviceId: 'V', channelIndex: 1, field: 'valvePosition', capability: 'valve', name: 'Valve', roomId: 'r1', room: 'Bad', value: 0.4 },
  ]);
  const station = (field, capability, unit, value) => ({ deviceId: 'station', channelIndex: 0, field, capability, unit, name: field, room: '', value });
  registry.sync('ecowitt', [station('outdoor.temperature', 'temperature', '°C', 5), station('wind.wind_direction', 'windDirection', '°', 180)]);
  const id = (c, d, f, i = 0) => registry.idFor(c, d, i, f);
  const ids = { pv: id('sigenergy', 'plant', 'pvPower'), home: id('sigenergy', 'plant', 'homePower'), grid: id('sigenergy', 'plant', 'gridPower'), bat: id('sigenergy', 'plant', 'batteryPower'),
    soc: id('sigenergy', 'plant', 'batterySoc'), dryer: id('shelly', 'plug', 'power'), wall: id('hm', 'W', 'actualTemperature', 1), heating: id('hm', 'G', 'setPointTemperature'), valve: id('hm', 'V', 'valvePosition', 1),
    outdoor: id('ecowitt', 'station', 'outdoor.temperature'), windDir: id('ecowitt', 'station', 'wind.wind_direction') };
  const power = { [ids.pv]: (t) => (day(t) ? 5000 : 0), [ids.home]: () => 2000, [ids.grid]: (t) => (day(t) ? -2000 : 1500), [ids.bat]: (t) => (day(t) ? 1000 : -500), [ids.soc]: () => 60, [ids.dryer]: () => 500 };
  const recorded = new Map();
  const history = new Map(); // series that are stored but not recorded any more: entityId -> retention
  const saves = [];
  const recorder = {
    state: 'ok',
    bus,
    get: (e) => (recorded.has(e) ? { entityId: e, ...recorded.get(e) } : null),
    save: (o) => { saves.push(o); recorded.set(o.entityId, { mode: o.mode, intervalS: o.intervalS || 60, retention: o.retention }); },
    series: () => [...history].map(([entityId, retention]) => ({ entityId, retention, firstSeen: FROM * 1000 })),
    range(e, from, to, res) {
      const f = power[e];
      const out = [];
      if (!f || !recorded.has(e)) return out;
      const step = res === 'raw' ? 60 : 3600;
      for (let t = Math.ceil(Math.max(from, FROM) / step) * step; t <= Math.min(to, now() / 1000); t += step) { const v = f(t); out.push({ t, av: v, mn: v, mx: v, n: 60, fv: v, lv: v }); }
      return out;
    },
  };
  const energy = createEnergy({ db, recorder, registry, getTimeZone: () => 'Europe/Berlin', now });
  const costs = createCosts({ db, recorder, registry, energy, getTimeZone: () => 'Europe/Berlin', now });
  return { db, bus, registry, recorder, recorded, history, saves, energy, costs, ids };
}

const TARIFFS = { buy: [{ id: 'b', name: 'Strom', from: '2026-01-01', to: null, kind: 'fixed', ct: 30, base: { eur: 12.4, per: 'month' } }], feed: [{ id: 'f', name: 'Einspeisung', from: '2026-01-01', to: null, kind: 'fixed', ct: 8 }] };

// sources chosen (starts the recording of the power values), the socket as consumer, tariffs, one cost run
async function filled(f) {
  f.energy.save({ pvPower: f.ids.pv, homePower: f.ids.home, gridPower: f.ids.grid, batteryPower: f.ids.bat, batterySoc: f.ids.soc });
  f.costs.saveSettings({ consumers: [{ id: f.ids.dryer }] });
  f.costs.saveTariffs(TARIFFS);
  await f.costs.run();
  return f;
}

module.exports = { NOW, TARIFFS, fixture, filled };
