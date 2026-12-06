'use strict';
// Energy: fallback source (Modbus <-> cloud), forecast total, daily report (days), auto-fill from the cloud. Fakes only, no network.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { createEnergy, energyToday } = require('../lib/history/energy');
const { twinOf, suggestEnergy } = require('../lib/connectors/sigenergy/SigenergyConnector');

const db = openDb(':memory:');
const registry = new Registry({ db, bus: new EventEmitter() });
const it = (deviceId, field, capability, unit, value, available = true) => ({ roomId: null, room: 'R', channelIndex: 0, deviceId, field, capability, name: `${deviceId} ${field}`, unit, value, available });
const modbus = (avail = true) => registry.sync('sigenergy', [it('plant', 'pvPower', 'power', 'W', 4000, avail), it('plant', 'gridPower', 'power', 'W', 1, avail), it('plant', 'homePower', 'power', 'W', 1, avail), it('inverter', 'batteryPower', 'power', 'W', 1, avail), it('inverter', 'batterySoc', 'soc', '%', 50, avail), it('wallbox', 'chargingPower', 'power', 'W', 7, avail)]);
const cloud = (avail = true) => registry.sync('sigencloud', [it('plant', 'pvPower', 'power', 'kW', 3.5, avail), it('plant', 'gridPower', 'power', 'W', 2, avail), it('plant', 'homePower', 'power', 'W', 2, avail), it('plant', 'heatPumpPower', 'power', 'W', 800, avail), it('battery', 'batteryPower', 'power', 'W', 2, avail), it('battery', 'batterySoc', 'soc', '%', 60, avail), it('wallbox', 'chargingPower', 'power', 'W', 3, avail)]);
modbus(); cloud();
const id = (c, d, f) => registry.idFor(c, d, 0, f);

const NOW = Date.UTC(2026, 10, 21, 12); // 13:00 in Berlin
const mkRec = (state = 'ok') => ({ state, bus: null, get: () => ({}), save() {}, range: (eid, from) => [{ t: from + 3600 * 11, mn: 1000, av: 1000, mx: 1000, n: 1, fv: 1, lv: 1 }] });
const mk = (rec = mkRec(), forecast) => createEnergy({ db: openDb(':memory:'), recorder: rec, registry, getTimeZone: () => 'Europe/Berlin', now: () => NOW, forecast, twin: (x) => twinOf(registry, x) });

// twinOf pairs
assert.strictEqual(twinOf(registry, id('sigenergy', 'inverter', 'batterySoc')), id('sigencloud', 'battery', 'batterySoc'));
assert.strictEqual(twinOf(registry, id('sigencloud', 'battery', 'batteryPower')), id('sigenergy', 'inverter', 'batteryPower'));
assert.strictEqual(twinOf(registry, id('sigenergy', 'plant', 'pvPower')), id('sigencloud', 'plant', 'pvPower'));
assert.strictEqual(twinOf(registry, id('sigencloud', 'wallbox', 'chargingPower')), id('sigenergy', 'wallbox', 'chargingPower'));
assert.strictEqual(twinOf(registry, id('sigencloud', 'plant', 'heatPumpPower')), null, 'no counterpart');
assert.strictEqual(twinOf(registry, 'nope'), null);
registry.sync('shelly', [it('s', 'pvPower', 'power', 'W', 1)]);
assert.strictEqual(twinOf(registry, id('shelly', 's', 'pvPower')), null, 'foreign connector');

// fallback source: live values only
const e = mk();
e.save({ pvPower: id('sigenergy', 'plant', 'pvPower'), batterySoc: id('sigenergy', 'inverter', 'batterySoc'), carPower: id('sigenergy', 'wallbox', 'chargingPower'), heatPumpPower: id('sigencloud', 'plant', 'heatPumpPower') });
assert.strictEqual(e.payload().now.pvW, 4000, 'chosen source usable: chosen wins');
assert.strictEqual(e.payload().now.heatPumpW, 800);
assert.strictEqual(e.payload().now.carW, 7);
modbus(false);
let p = e.payload();
assert.strictEqual(p.now.pvW, 3500, 'chosen unavailable: counterpart, kW -> W');
assert.strictEqual(p.now.socPct, 60);
assert.strictEqual(p.now.carW, 3);
cloud(false);
p = e.payload();
assert.strictEqual(p.now.pvW, null, 'both gone');
assert.strictEqual(p.now.socPct, null);
assert.strictEqual(p.now.heatPumpW, null);
modbus(); cloud();
// ids(): chosen plus counterparts (the SSE filter), none for heat pump
const ids = e.ids();
assert.ok(ids.has(id('sigencloud', 'plant', 'pvPower')) && ids.has(id('sigenergy', 'plant', 'pvPower')) && ids.has(id('sigencloud', 'battery', 'batterySoc')) && ids.has(id('sigencloud', 'plant', 'heatPumpPower')));
assert.strictEqual(ids.has(id('sigenergy', 'plant', 'gridPower')), false);

// forecast total
const e2 = mk(mkRec(), (d, n) => Array.from({ length: n }, () => 1));
e2.save({ pvPower: id('sigenergy', 'plant', 'pvPower') });
assert.strictEqual(e2.payload().today.forecastKWh, 24);
assert.ok(!('forecastKWh' in e.payload().today), 'no forecast: key absent');

// days
const d7 = e.days(7);
assert.strictEqual(d7.history, 'ok');
assert.strictEqual(d7.days.length, 7);
assert.strictEqual(d7.days[6].today, true);
assert.ok(d7.days.slice(0, 6).every((d) => d.today === false));
assert.ok(d7.days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d.date)));
assert.strictEqual(d7.days[6].date, '2026-11-21');
assert.strictEqual(d7.days[0].date, '2026-11-15');
assert.deepStrictEqual(Object.values(d7.recorded).map((v) => typeof v), ['boolean', 'boolean', 'boolean', 'boolean']);
assert.strictEqual(d7.recorded.produced, true);
assert.strictEqual(d7.recorded.used, false);
assert.strictEqual(d7.days[3].producedKWh, 1);
assert.strictEqual(e.days(30).days.length, 30);
assert.strictEqual(e.days(7), d7, 'memoised per minute');
const eOff = mk(mkRec('off'));
eOff.save({ pvPower: id('sigenergy', 'plant', 'pvPower') });
assert.deepStrictEqual(eOff.days(7).days, []);
assert.strictEqual(eOff.days(7).history, 'unavailable');
assert.strictEqual(mk().days(7).configured, false);
const json = JSON.stringify([d7, p, e.days(30)]);
for (const x of registry.list()) assert.ok(!json.includes(x.id), 'no entity id in the payloads');
assert.ok(energyToday({ recorder: mkRec(), registry, settings: e.settings(), tz: 'UTC', nowMs: NOW }).configured);

// auto-fill from the cloud: only into empty settings, once
const e3 = mk();
suggestEnergy(e3, registry, () => {}, 'sigencloud');
assert.strictEqual(e3.settings().batterySoc, id('sigencloud', 'battery', 'batterySoc'));
assert.strictEqual(e3.settings().heatPumpPower, id('sigencloud', 'plant', 'heatPumpPower'));
assert.strictEqual(e3.settings().carPower, id('sigencloud', 'wallbox', 'chargingPower'));
e3.save({});
suggestEnergy(e3, registry, () => {}, 'sigencloud');
assert.strictEqual(e3.settings().batterySoc, null, 'once');
const e4 = mk();
e4.save({ pvPower: id('sigenergy', 'plant', 'pvPower') });
suggestEnergy(e4, registry, () => {}, 'sigencloud');
assert.strictEqual(e4.settings().pvPower, id('sigenergy', 'plant', 'pvPower'), 'chosen source stays');
assert.strictEqual(e4.settings().gridPower, null);


// homeDay: today's consumption in 15-minute bars (raw rows only)
{
  const { homeDay } = require('../lib/history/energy');
  const hid = id('sigenergy', 'plant', 'homePower');
  const dayStart = NOW / 1000 - 13 * 3600; // 00:00 Berlin
  const rawRec = (rows, state = 'ok', has = true) => ({ state, bus: null, get: () => (has ? {} : null), save() {}, range: (eid, f, t, res) => (res === 'raw' ? rows : []) });
  const row = (t, av) => ({ t, mn: av, av, mx: av, n: 1 });
  const rows = [row(dayStart + 36000, 1000), row(dayStart + 36060, 3000), row(dayStart + 36900, 500)];
  const eh = mk(rawRec(rows));
  eh.save({ homePower: hid });
  const hd = eh.homeDay();
  assert.strictEqual(hd.slots.length, 96);
  assert.strictEqual(hd.nowIndex, 52);
  assert.deepStrictEqual(hd.slots[40], { label: '10:00', avgW: 2000, maxW: 3000 });
  assert.deepStrictEqual(hd.slots[41], { label: '10:15', avgW: 500, maxW: 500 });
  assert.deepStrictEqual(hd.slots[0], { label: '00:00', avgW: null, maxW: null });
  assert.deepStrictEqual(hd.peak, { w: 3000, label: '10:01' });
  assert.strictEqual(hd.avgW, 1500);
  assert.strictEqual(eh.homeDay(), hd, 'memoised per minute');
  eh.save({ homePower: hid, pvPower: id('sigenergy', 'plant', 'pvPower') });
  assert.notStrictEqual(eh.homeDay(), hd, 'recomputed after save');
  assert.ok(!JSON.stringify(hd).includes(hid), 'no entity id');
  const kwId = id('sigencloud', 'plant', 'pvPower'); // kW entity
  const ek = mk(rawRec([row(dayStart + 36000, 2)]));
  ek.save({ homePower: kwId });
  assert.strictEqual(ek.homeDay().slots[40].avgW, 2000, 'kW -> W');
  const dst = homeDay({ recorder: rawRec([]), registry, settings: { homePower: hid }, tz: 'Europe/Berlin', nowMs: Date.UTC(2026, 9, 25, 12) });
  assert.strictEqual(dst.slots.length, 100, 'DST day has 25 hours');
  assert.strictEqual(mk(rawRec(rows, 'ok', false)).homeDay().configured, false);
  const en = mk(rawRec(rows, 'ok', false)); en.save({ homePower: hid });
  assert.strictEqual(en.homeDay().recorded, false);
  assert.deepStrictEqual(en.homeDay().slots, []);
  const eo = mk(rawRec(rows, 'off')); eo.save({ homePower: hid });
  assert.strictEqual(eo.homeDay().history, 'unavailable');
}
console.log('energy-report-test: ok');
