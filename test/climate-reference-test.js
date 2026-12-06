'use strict';
// Reference sensor compensation and stove suspicion in the Climate controller (fake registry, fake clock, no HCU).
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { zonedMs } = require('../lib/core/time');
const { Climate } = require('../lib/climate/climate');
const { createClimateApp } = require('../lib/climate/app');

const TZ = 'Europe/Berlin';
const MIN = 60000;

function env() {
  const clock = { t: zonedMs({ year: 2026, month: 1, day: 12 }, 10 * 60, TZ) };
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
  const sent = [];
  const th = (sp, tc) => ({ deviceId: 'H1', channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name: 'Heating', unit: '°C', value: sp, available: true, attrs: { minTemperature: 5, maxTemperature: 30, actualTemperature: tc } });
  const arbiter = new Arbiter({ db, bus, registry, getTimeZone: () => TZ, now: () => clock.t, send: async (e, t) => { sent.push(t.value); registry.sync('hm', [th(t.value, state.thermo)]); return { path: '/p' }; } });
  const state = { thermo: 21 };
  const ref = (v, available = true) => registry.sync('hm', [{ deviceId: 'T1', channelIndex: 0, field: 'temperature', capability: 'temperature', name: 'Ref', unit: '°C', value: v, available, attrs: {} }]);
  const thermo = (tc, sp = 21) => { state.thermo = tc; registry.sync('hm', [th(sp, tc)]); };
  thermo(21); ref(21);
  const mk = () => new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, publish: (i, o) => registry.sync('climate', i, o), now: () => clock.t });
  const climate = mk();
  const sp = registry.idFor('hm', 'H1', 0, 'setPointTemperature');
  const rid = registry.idFor('hm', 'T1', 0, 'temperature');
  const save = (reference, c = climate) => c.zoneApi().save({ ...c.validateZone({ name: 'Living', setpointEntityIds: [sp], reference }), id: 'z1' });
  const run = async (c = climate) => { c.tick(); await c.settle(); };
  // minutes of ticks, one per minute
  const minutes = async (n, c = climate) => { for (let i = 0; i < n; i++) { clock.t += MIN; await run(c); } };
  const view = (c = climate) => c.zonesView().find((z) => z.id === 'z1');
  return { clock, climate, mk, save, run, minutes, view, thermo, ref, sent, sp, rid, registry };
}

(async () => {
  // always on, thermostat 3 K warmer than the reference: compensation ramps to maxK, few setpoint changes
  let e = env();
  e.climate.saveSettings({ enabled: true });
  e.save({ entityId: e.rid, maxK: 2, always: true });
  e.climate.ready(); await e.climate.settle();
  e.thermo(24); e.ref(21);
  const t0 = e.sent.length;
  const targets = [];
  for (let i = 0; i < 60; i++) { await e.minutes(1); targets.push(e.view().target); }
  assert.ok(targets.every((t) => t >= 21 && t <= 23), `never negative, never above maxK: ${targets}`);
  assert.ok(e.sent.length - t0 >= 1 && e.sent.length - t0 <= 4, `hysteresis limits the commands over 60 min (${e.sent.length - t0})`);
  assert.ok(e.view().target >= 22.5, 'ramps up towards +maxK');
  await e.minutes(30);
  assert.strictEqual(e.view().target, 23, 'ends at +maxK');
  assert.match(e.view().reasonText, /Referenzf|reference sensor/);
  assert.strictEqual(e.view().refInfo.available, true);
  assert.strictEqual(e.view().refInfo.compK, 2);
  assert.ok(e.sent.every((v) => v >= 21 && v <= 23));

  // reference gone: declines to 0
  e.ref(21, false);
  await e.minutes(150);
  assert.strictEqual(e.view().target, 21, 'reference unavailable declines to 0');
  assert.strictEqual(e.view().refInfo.available, false);
  assert.ok(e.sent.every((v) => v >= 21 && v <= 23));

  // hot reference (thermostat colder): compensation stays 0, no extra command
  e = env();
  e.save({ entityId: e.rid, always: true });
  e.climate.saveSettings({ enabled: true });
  e.climate.ready(); await e.climate.settle();
  e.thermo(18); e.ref(22);
  const n0 = e.sent.length;
  await e.minutes(90);
  assert.strictEqual(e.view().target, 21, 'never lowers');
  assert.strictEqual(e.sent.length, n0, 'no command for a hot reference');

  // no reference configured: unchanged, and the user payload carries no entity id
  e = env();
  e.save(undefined);
  e.thermo(24); await e.minutes(5);
  assert.strictEqual(e.view().target, 21);
  assert.strictEqual(e.view().refInfo, null);
  assert.strictEqual(e.view().stove, null);

  // stove suspicion (always=false): a steady offset is no stove, a jump is; compensation follows, learning is disturbed
  e = env();
  e.save({ entityId: e.rid, maxK: 2, always: false, smoothMin: 0 });
  e.thermo(21); e.ref(20);
  await e.minutes(45);
  assert.strictEqual(e.view().stove.suspected, false, 'constant 1 K offset: no stove');
  assert.strictEqual(e.view().target, 21);
  e.thermo(24); e.ref(20);
  await e.minutes(1);
  assert.strictEqual(e.view().stove.suspected, true, '4 K diff that rose 3 K within 30 min: suspected');
  assert.ok(e.view().target > 21, 'compensation active while suspected');
  const z = e.climate.zoneStore.get('z1');
  assert.ok(e.climate.disturbances(z, { comp: { suspected: true, active: true, compK: 1 } }).includes('stove'));
  assert.ok(e.climate.disturbances(z, { comp: { suspected: false, active: true, compK: 1 } }).includes('compensation'));
  assert.deepStrictEqual(e.climate.disturbances(z, { comp: { suspected: false, active: false, compK: 0 } }), []);
  await e.minutes(100); // the jump stays visible for 30 min, then 60 min hold
  e.thermo(21); await e.minutes(5);
  assert.strictEqual(e.view().stove.suspected, false, 'suspicion ends after 60 min');

  // restart: EMA and applied value start at 0
  e = env();
  e.save({ entityId: e.rid, always: true, smoothMin: 30 });
  e.thermo(24); e.ref(21);
  await e.minutes(120);
  assert.strictEqual(e.view().target, 23);
  const c2 = e.mk();
  await e.run(c2);
  assert.strictEqual(e.view(c2).target, 21, 'a new instance starts without compensation');

  // DENY: dry run (enabled=false, default) sends no command and does not leak the entity id on the user port
  e = env();
  assert.strictEqual(e.climate.settings().enabled, false);
  e.save({ entityId: e.rid, always: true, smoothMin: 0 });
  e.climate.ready();
  e.thermo(24); e.ref(21);
  await e.minutes(90);
  assert.strictEqual(e.sent.length, 0, 'DENY: enabled=false means 0 arbiter commands');
  assert.match(e.view().status, /would set 23/);
  assert.ok(e.view().refInfo.compK > 0);
  const app = createClimateApp(e.climate);
  for (const role of ['admin', 'user']) {
    const json = JSON.stringify(app.payload(role, null, 'de'));
    assert.ok(!json.includes(e.rid), `DENY: no reference entity id in the ${role} payload`);
    assert.ok(!json.includes(e.sp), 'no thermostat entity id either');
    assert.ok(!/refInfo|"reference"|"stove"/.test(json), 'no reference internals in the user payload');
  }
  assert.match(JSON.stringify(app.payload('admin', null, 'de')), /Referenzf/);
  assert.match(JSON.stringify(app.payload('admin', null, 'en')), /reference sensor/);

  console.log('climate-reference: ok');
})().catch((err) => { console.error(err); process.exit(1); });
