'use strict';
// Opt-in weather-warning push (warners.<kind>.notify, default off): rising edge only, never guests, skipped while an enabled
// rule covers the warning, one alert per warning kind per 30 minutes. In-memory DB, fake registry, injected clock.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Climate } = require('../lib/climate/climate');
const { RuleStore } = require('../lib/rules/store');
const { Notify, templateRule } = require('../lib/core/notify');
const i18n = require('../lib/core/i18n');
const MIN = 60000;
const T0 = Date.UTC(2026, 6, 1, 10, 0, 0);

(async () => {
  const make = () => {
    const st = { clock: T0, calls: [] };
    const db = openDb(':memory:');
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus });
    const ruleStore = new RuleStore({ db, bus, now: () => st.clock });
    const notify = { alert: (k, o) => { st.calls.push({ k, ...o }); return Promise.resolve(); } };
    const climate = new Climate({ db, bus, registry, calendar: { timeZone: () => 'UTC', location: () => ({ latitude: 52.5, longitude: 13.4, fallback: false }) }, variables: null, ruleStore, arbiter: null, notify, publish: (i, o) => registry.sync('climate', i, o), now: () => st.clock });
    const eco = (field, capability, value, available = true) => ({ deviceId: 'station', channelIndex: 0, field, capability, unit: '', name: field, room: '', value, available });
    const ent = (f) => registry.idFor('ecowitt', 'station', 0, f);
    const temp = (v) => registry.sync('ecowitt', [eco('outdoor.temperature', 'temperature', v, v !== null), eco('outdoor.humidity', 'humidity', 95)]);
    return { st, db, registry, ruleStore, climate, temp, ent };
  };
  const frost = (notify) => { const m = make(); m.temp(5); m.climate.saveSettings({ inputs: { outdoorTemperature: m.ent('outdoor.temperature'), outdoorHumidity: m.ent('outdoor.humidity') }, warners: { frost: { enabled: true, notify } } }); return m; };
  const tick = (m, min = 1) => { m.st.clock += min * MIN; return m.climate.tick(); };

  // (a) default off: no alerts, the default is false everywhere
  {
    const m = frost(false);
    for (const k of ['heat', 'frost', 'storm', 'stale']) assert.strictEqual(m.climate.settings().warners[k].notify, false, k);
    m.climate.tick(); m.temp(-5); tick(m); tick(m);
    assert.strictEqual(m.st.calls.length, 0);
  }
  // (b) on: exactly one call, cooldownKey per kind
  {
    const m = frost(true);
    m.climate.tick(); tick(m); m.temp(-5); tick(m); tick(m); tick(m);
    assert.strictEqual(m.st.calls.length, 1);
    assert.strictEqual(m.st.calls[0].k, 'weather.warning');
    assert.strictEqual(m.st.calls[0].cooldownKey, 'weather.warning.frost');
    assert.strictEqual(m.st.calls[0].body('en'), i18n.t('en', 'notify.weather.warning.bodyFrost'));
    // (e) reset while the condition holds: triggers again at once, no new edge
    assert.ok(m.climate.resetWarner('frost').ok);
    tick(m); tick(m);
    assert.strictEqual(m.st.calls.length, 1);
  }
  // (c) already active at the first tick: nothing
  {
    const m = make(); m.temp(-5);
    m.climate.saveSettings({ inputs: { outdoorTemperature: m.ent('outdoor.temperature'), outdoorHumidity: m.ent('outdoor.humidity') }, warners: { frost: { enabled: true, notify: true } } });
    m.climate.tick(); tick(m); tick(m);
    assert.strictEqual(m.st.calls.length, 0);
  }
  // (d) active -> no data -> active: no new edge
  {
    const m = make(); m.temp(5);
    m.climate.saveSettings({ inputs: { outdoorTemperature: m.ent('outdoor.temperature'), outdoorHumidity: m.ent('outdoor.humidity') }, warners: { frost: { enabled: true, notify: true } } });
    m.climate.tick(); m.temp(-5); tick(m);
    assert.strictEqual(m.st.calls.length, 1);
    m.temp(null); tick(m); tick(m);
    m.temp(-5); tick(m); tick(m);
    assert.strictEqual(m.st.calls.length, 1);
  }
  // (f) an enabled rule covering the warning skips the built-in alert (deny); the same rule disabled does not
  {
    const m = frost(true);
    m.climate.tick(); tick(m);
    const id = m.climate.warnerEntity('frost');
    assert.ok(id);
    const rule = { ...templateRule('weather.warning', { entityId: id, name: 'x' }, 'en'), id: 'r-frost', enabled: true };
    m.ruleStore.save(rule);
    m.temp(-5); tick(m); tick(m);
    assert.strictEqual(m.st.calls.length, 0, 'enabled rule covers it');
    m.ruleStore.setEnabled('r-frost', false);
    m.temp(5); tick(m); m.temp(-5); tick(m); tick(m);
    assert.strictEqual(m.st.calls.length, 1, 'disabled rule does not');
  }
  // (g) stale: never delivered = no alarm; delivered then gone = one alarm
  {
    const m = make();
    m.climate.saveSettings({ inputs: { outdoorTemperature: m.ent('outdoor.temperature') }, warners: { stale: { enabled: true, notify: true, thresholdMin: 10 } } });
    for (let i = 0; i < 30; i++) tick(m, 5);
    assert.strictEqual(m.st.calls.length, 0, 'never delivered');
    const n = make(); n.temp(5);
    n.climate.saveSettings({ inputs: { outdoorTemperature: n.ent('outdoor.temperature') }, warners: { stale: { enabled: true, notify: true, thresholdMin: 10 } } });
    n.climate.tick(); tick(n); assert.strictEqual(n.st.calls.length, 0);
    n.temp(null); tick(n); tick(n); tick(n);
    assert.strictEqual(n.st.calls.length, 1);
    assert.strictEqual(n.st.calls[0].cooldownKey, 'weather.warning.stale');
    assert.strictEqual(n.st.calls[0].body('en'), i18n.t('en', 'notify.weather.warning.bodyStale'));
  }
  // (h) storm because the wind data is dead uses the dedicated body
  {
    const m = make();
    const eco = (v) => m.registry.sync('ecowitt', [{ deviceId: 'station', channelIndex: 0, field: 'wind.wind_gust', capability: 'wind', unit: '', name: 'g', room: '', value: v, available: v !== null }]);
    eco(5);
    m.climate.saveSettings({ inputs: { windGust: m.ent('wind.wind_gust') }, warners: { storm: { enabled: true, notify: true, watchdogThresholdMin: 5 } } });
    m.climate.tick(); tick(m); eco(null); tick(m); tick(m);
    assert.strictEqual(m.st.calls.length, 1);
    assert.strictEqual(m.st.calls[0].body('de'), i18n.t('de', 'notify.weather.warning.bodyStormStale'));
  }
  // (i) a non-boolean notify is refused and the value stays false
  {
    const m = frost(false);
    assert.throws(() => m.climate.saveSettings({ warners: { frost: { notify: 'yes' } } }));
    assert.strictEqual(m.climate.settings().warners.frost.notify, false);
  }
  // (j) switching off and on while active: nothing until the next trigger
  {
    const m = frost(true);
    m.climate.tick(); m.temp(-5); tick(m);
    assert.strictEqual(m.st.calls.length, 1);
    m.climate.saveSettings({ warners: { frost: { notify: false } } }); tick(m);
    m.climate.saveSettings({ warners: { frost: { notify: true } } }); tick(m); tick(m);
    assert.strictEqual(m.st.calls.length, 1);
  }

  // --- real Notify: guests never get it, cooldown per warning ---
  {
    const db = openDb(':memory:');
    let now = 1_000_000;
    const sent = [];
    const webPush = { count: () => 1, sendToUser: async (uid) => { sent.push(uid); return { sent: 1, failures: [] }; } };
    const notify = new Notify({ db, webPush, now: () => now, fetchImpl: async () => ({}) });
    db.prepare("INSERT INTO users (id,name,role,created_at,updated_at) VALUES ('a','Anna','user',1,1),('g','Gast','guest',1,1)").run();
    const pa = notify.ensureAppPushUser({ id: 'a', name: 'Anna', role: 'user' });
    const pg = notify.ensureAppPushUser({ id: 'g', name: 'Gast', role: 'guest' });
    assert.strictEqual(notify.roleOf('g'), 'guest');
    assert.strictEqual(notify.roleOf('nobody'), null);
    notify.savePushGroup({ id: 'event:weather.warning', name: 'w', members: [pa, pg] });
    const msg = { title: 't', body: 'b' };
    await notify.alert('weather.warning', { ...msg, cooldownKey: 'weather.warning.frost' });
    assert.deepStrictEqual(sent, ['a']);
    assert.strictEqual(notify.messages('g').length, 0, 'guest inbox stays empty');
    assert.strictEqual(notify.messages('a').length, 1);
    await notify.alert('weather.warning', { ...msg, cooldownKey: 'weather.warning.frost' });
    assert.strictEqual(sent.length, 1, 'same warning within 30 min');
    await notify.alert('weather.warning', { ...msg, cooldownKey: 'weather.warning.heat' });
    assert.strictEqual(sent.length, 2, 'other warning is independent');
    now += 31 * MIN;
    await notify.alert('weather.warning', { ...msg, cooldownKey: 'weather.warning.frost' });
    assert.strictEqual(sent.length, 3, 'after 31 min again');
    // guest only in the group: nothing, no error
    notify.savePushGroup({ id: 'event:weather.warning', name: 'w', members: [pg] });
    now += 31 * MIN;
    await notify.alert('weather.warning', { ...msg, cooldownKey: 'weather.warning.storm' });
    assert.strictEqual(sent.length, 3);
    assert.strictEqual(notify.messages('g').length, 0);
  }

  // catalogue: every new key exists in de and en and is not the key itself
  for (const k of ['warnings.field.notify.label', 'warnings.field.notify.hint', 'notify.weather.warning.bodyHeat', 'notify.weather.warning.bodyFrost', 'notify.weather.warning.bodyStorm', 'notify.weather.warning.bodyStormStale', 'notify.weather.warning.bodyStale']) {
    for (const l of ['de', 'en']) assert.notStrictEqual(i18n.t(l, k), k, `${l} ${k}`);
  }
  console.log('warnings-notify: ok');
})().catch((e) => { console.error(e); process.exit(1); });
