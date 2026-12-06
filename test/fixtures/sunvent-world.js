'use strict';
// Helper for the sun & ventilation tests: a Climate over an in-memory DB with a fake clock (copy of the mkWorld pattern of
// test/climate-sunvent-test.js, which stays as it is). Berlin, one house side, one area 'a'.
const { EventEmitter } = require('node:events');
const { openDb } = require('../../lib/core/db');
const { Registry } = require('../../lib/core/registry');
const { Calendar } = require('../../lib/core/calendar');
const { zonedMs } = require('../../lib/core/time');
const astro = require('../../lib/core/astro');
const { Climate } = require('../../lib/climate/climate');

const TZ = 'Europe/Berlin';
const MIN = 60000;
const rad = Math.PI / 180;
const LOC = { latitude: 52.52, longitude: 13.4 };
const clear = (elev) => (elev > 0 ? 1098 * Math.sin(elev * rad) * Math.exp(-0.057 / Math.sin(elev * rad)) : 0); // Haurwitz clear sky
const at = (m, d, h, mi = 0, y = 2026) => zonedMs({ year: y, month: m, day: d }, h * 60 + mi, TZ);

function mkWorld(o = {}) {
  const clock = { t: at(6, 21, 12) };
  const db = o.db || openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  calendar.setHome({ ...LOC, timeZoneId: TZ });
  const pubs = { n: 0 };
  const logs = [];
  const arbiter = new Proxy({}, { get() { throw new Error('the decider must never touch the arbiter'); } });
  const climate = new Climate({ db, bus, registry, calendar, variables: null, ruleStore: null, arbiter, log: (t, l, e) => logs.push({ t, l, e }), publish: (i, p) => { pubs.n++; return registry.sync('climate', i, p); }, now: () => clock.t });
  const w = { clock, db, bus, registry, calendar, climate, pubs, logs };
  w.set = (x = {}) => {
    registry.sync('hm', [
      { deviceId: 'H1', channelIndex: 0, field: 'sp', capability: 'setpoint', name: 'Heizung Wohnzimmer', unit: '°C', room: 'Wohnzimmer', value: x.S ?? 21, available: x.S !== null, attrs: { actualTemperature: x.T ?? 21 } },
      { deviceId: 'T1', channelIndex: 0, field: 't', capability: 'temperature', name: 'Fuehler Wintergarten', unit: '°C', room: 'Wintergarten', value: x.C ?? 20, available: x.C !== null },
      { deviceId: 'R1', channelIndex: 0, field: 'sol', capability: 'solarRadiation', name: 'Solar', unit: 'W/m²', room: 'Aussen', value: x.ghi ?? 0, available: x.ghi !== null },
    ]);
    const fc = [];
    if (x.max !== undefined) fc.push({ deviceId: 'open-meteo', channelIndex: 0, field: 'temperature.maxToday', capability: 'temperature', unit: '°C', name: 'max', room: '', value: x.max, available: x.max !== null, attrs: {} });
    if (x.cloud !== undefined) fc.push({ deviceId: 'open-meteo', channelIndex: 0, field: 'cloudCover.now', capability: 'measurement', unit: '%', name: 'cloud', room: '', value: x.cloud, available: x.cloud !== null, attrs: {} });
    if (fc.length) registry.sync('forecast', fc);
  };
  w.ids = () => ({ sp: registry.idFor('hm', 'H1', 0, 'sp'), t: registry.idFor('hm', 'T1', 0, 't'), sol: registry.idFor('hm', 'R1', 0, 'sol') });
  w.setup = (area = {}, facAz = 180) => {
    w.set({ max: o.max });
    const id = w.ids();
    climate.saveSettings({ inputs: { solarRadiation: id.sol }, facades: [{ id: 'f', name: 'Sued', azimuthDeg: facAz }] });
    if (area !== null) climate.saveSunvent({ areas: [{ id: 'a', name: 'Test', facadeId: 'f', roomEntityId: id.sp, ...area }] });
    return w;
  };
  // set the world, tick, return the first area view (ghi defaults to a clear sky)
  w.step = (ms, x = {}) => {
    clock.t = ms;
    const p = astro.sunPosition(new Date(ms), LOC.latitude, LOC.longitude);
    w.set({ ghi: x.ghi === undefined ? clear(p.elevation) : x.ghi, ...x });
    climate.tick();
    return climate.sunventView().areas[0];
  };
  return w;
}

module.exports = { mkWorld, TZ, MIN, LOC, clear, at, zonedMs };
