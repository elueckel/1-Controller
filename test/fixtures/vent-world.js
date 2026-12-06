'use strict';
// Helper for the ventilation tests (docs/sunvent-vent-plan.md): a Climate over an in-memory DB with a fake clock, a real
// Variables store, a room sensor, an outdoor sensor, a rain detector, a motion detector and one area 'v'. Berlin.
// The arbiter is a Proxy that throws: the decider must never touch it.
const { EventEmitter } = require('node:events');
const { openDb } = require('../../lib/core/db');
const { Registry } = require('../../lib/core/registry');
const { Calendar } = require('../../lib/core/calendar');
const { Variables } = require('../../lib/core/variables');
const { zonedMs } = require('../../lib/core/time');
const { Climate } = require('../../lib/climate/climate');

const TZ = 'Europe/Berlin';
const MIN = 60000;
const LOC = { latitude: 52.52, longitude: 13.4 };
const at = (m, d, h, mi = 0, y = 2026) => zonedMs({ year: y, month: m, day: d }, h * 60 + mi, TZ);

function mkVentWorld(o = {}) {
  const clock = { t: at(6, 21, 12) };
  const db = o.db || openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  if (!o.noLocation) calendar.setHome({ ...LOC, timeZoneId: TZ });
  const variables = new Variables({ db, bus });
  const pubs = { n: 0 };
  const logs = [];
  const arbiter = new Proxy({}, { get() { throw new Error('the decider must never touch the arbiter'); } });
  const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore: null, arbiter, log: (t, l, e) => logs.push({ t, l, e }), publish: (i, p) => { pubs.n++; return registry.sync('climate', i, p); }, now: () => clock.t });
  climate.isReady = o.notReady !== true;
  const w = { clock, db, bus, registry, calendar, variables, climate, pubs, logs };
  // x: {C room, O outdoor, rain (true|false|null = unreachable), motion (same), max24h}; null = the entity is unreachable, undefined = default
  w.set = (x = {}) => {
    registry.sync('hm', [
      { deviceId: 'T1', channelIndex: 0, field: 't', capability: 'temperature', name: 'Fuehler Wintergarten', unit: '°C', room: 'Wintergarten', value: x.C ?? 20, available: x.C !== null },
      { deviceId: 'O1', channelIndex: 0, field: 't', capability: 'temperature', name: 'Aussen', unit: '°C', room: 'Aussen', value: x.O ?? 15, available: x.O !== null },
      { deviceId: 'R2', channelIndex: 0, field: 'rain', capability: 'rain', name: 'Regenmelder', unit: '', room: 'Aussen', value: x.rain === true, available: x.rain !== null },
      { deviceId: 'M1', channelIndex: 0, field: 'm', capability: 'motion', name: 'Bewegung', unit: '', room: 'Flur', value: x.motion === true, available: x.motion !== null },
      { deviceId: 'H1', channelIndex: 0, field: 'sp', capability: 'setpoint', name: 'Heizung', unit: '°C', room: 'Wohnzimmer', value: 21, available: true, attrs: { actualTemperature: 21 } },
      { deviceId: 'L1', channelIndex: 0, field: 's', capability: 'switch', name: 'Lampe', unit: '', room: 'Flur', value: false, available: true },
    ]);
    if (x.max24h !== undefined) {
      registry.sync('forecast', [{ deviceId: 'open-meteo', channelIndex: 0, field: 'temperature.max24h', capability: 'temperature', unit: '°C', name: 'max24', room: '', value: x.max24h, available: x.max24h !== null, attrs: {} }]);
    }
  };
  w.ids = () => ({ room: registry.idFor('hm', 'T1', 0, 't'), out: registry.idFor('hm', 'O1', 0, 't'), rain: registry.idFor('hm', 'R2', 0, 'rain'), motion: registry.idFor('hm', 'M1', 0, 'm'), sp: registry.idFor('hm', 'H1', 0, 'sp'), lamp: registry.idFor('hm', 'L1', 0, 's') });
  w.home = (v) => variables.save({ id: 'home', name: 'Jemand zuhause', type: 'boolean', value: v });
  // vent: overrides of the area; {homeVarId:'home'} and the room sensor are the default; the variable 'home' is true
  w.setup = (vent = {}, world = {}) => {
    w.set({ max24h: o.max24h, ...world });
    const id = w.ids();
    w.home(true);
    climate.saveSettings({ inputs: { outdoorTemperature: id.out } });
    if (vent !== null) climate.saveVents({ vents: [{ id: 'v', name: 'Wintergarten', roomEntityId: id.room, homeVarId: 'home', ...vent }] });
    return w;
  };
  // set the world, tick, return the first area item of the view
  w.step = (ms, x = {}) => {
    clock.t = ms;
    w.set(x);
    climate.tick();
    return climate.sunventView().vent.items[0];
  };
  w.entity = (f) => registry.idFor('climate', 'vent:v', 0, f);
  return w;
}

module.exports = { mkVentWorld, TZ, MIN, LOC, at, zonedMs };
