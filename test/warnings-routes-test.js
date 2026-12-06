'use strict';
// /warnings page and /api/v1/weather/warnings: auth, partial saves, clamping, the pure test, reset, the notify template. Fake registry, arbiter and push only.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Notify } = require('../lib/core/notify');
const { WebPush } = require('../lib/core/webpush');
const { Climate } = require('../lib/climate/climate');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createWarningsRoutes } = require('../lib/web/warningsRoutes');
const { createPushRoutes } = require('../lib/web/pushRoutes');
const { zonedMs } = require('../lib/core/time');
const i18n = require('../lib/core/i18n');

const TZ = 'Europe/Berlin';
const clock = { t: zonedMs({ year: 2026, month: 1, day: 12 }, 10 * 60, TZ) }; // Monday 10:00 Berlin
const FAKE_PIN = 'fake-lock-pin-5521';
const FAKE_SMTP = 'fake-smtp-pass-7710';

(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  setSetting(db, 'hm.lockPins', { x: FAKE_PIN });
  setSetting(db, 'notify', { smtp: { host: 'mail.invalid', pass: FAKE_SMTP }, push: { serverUrl: 'https://ntfy.invalid' } });
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
  const sends = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (e, t) => { sends.push(t); return { path: '/x' }; }, now: () => clock.t });
  let publishes = 0;
  const webPush = new WebPush({ db, bus, fetchImpl: async () => ({ status: 201 }) });
  const notify = new Notify({ db, webPush });
  const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, notify: { alert() {}, getPushUser: () => null, getPushGroup: () => null }, publish: (i, o) => { publishes += 1; registry.sync('climate', i, o); }, now: () => clock.t });
  const station = (temp, hum = 60) => registry.sync('ecowitt', [
    { deviceId: 'station', channelIndex: 0, field: 'tempout', capability: 'temperature', name: 'Outdoor temperature', unit: '°C', value: temp, available: true },
    { deviceId: 'station', channelIndex: 0, field: 'humidityout', capability: 'humidity', name: 'Outdoor humidity', unit: '%', value: hum, available: true },
  ]);
  station(20);
  registry.sync('hm', [
    { deviceId: 'LAMP', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', value: false },
    { deviceId: 'L', channelIndex: 1, field: 'lockState', capability: 'lock', name: 'Door', value: 'LOCKED' },
  ]);
  const lamp = registry.idFor('hm', 'LAMP', 1, 'on');
  const lock = registry.idFor('hm', 'L', 1, 'lockState');

  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({ timeZone: TZ }), arbiter, auth, captureFile: null, routes: [
    createWarningsRoutes({ climate, registry, ruleStore }),
    createPushRoutes({ webPush, notify, ruleStore, registry, variables, groups, calendar })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const J = { 'Content-Type': 'application/json' };
  let cookie = '';
  const seen = [];
  const req = (method, path, obj, headers = {}) => new Promise((resolve, reject) => {
    const raw = obj === undefined ? undefined : typeof obj === 'string' ? obj : JSON.stringify(obj);
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { ...(method === 'GET' ? {} : J), ...(cookie ? { Cookie: cookie } : {}), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let body = d; try { body = JSON.parse(d); } catch { /* html */ } seen.push(d); resolve({ status: res.statusCode, body, raw: d, headers: res.headers }); });
    });
    r.on('error', reject);
    r.end(raw);
  });
  const A = '/api/v1/weather/warnings';

  // password on: no session, no access on any route
  await req('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await req('POST', '/api/v1/auth/confirm', {});
  for (const [m, p, b] of [['GET', A], ['GET', `${A}/heat`], ['PUT', `${A}/heat`, { enabled: true }], ['POST', `${A}/heat/test`, { input: { tempC: 40 } }], ['POST', `${A}/heat/reset`, {}], ['POST', '/api/v1/webpush/templates/weather.warning', { entityId: lamp }]]) {
    assert.strictEqual((await req(m, p, b)).status, 401, `${m} ${p} without a session`);
  }
  const gated = await req('GET', '/warnings');
  assert.ok(!gated.raw.includes('warnings.mjs') && gated.raw.includes('type="password"'), 'the page is behind the login');
  const login = await req('POST', '/login', 'password=longenough', { 'Content-Type': 'application/x-www-form-urlencoded' });
  cookie = /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0];

  // JSON only
  assert.strictEqual((await req('PUT', `${A}/heat`, '{}', { 'Content-Type': 'text/plain' })).status, 415);

  // everything is off at first; the hidden watchdog field is not offered
  const first = await req('GET', A);
  assert.strictEqual(first.status, 200);
  assert.deepStrictEqual(first.body.warnings.map((w) => [w.kind, w.state]), [['heat', 'off'], ['frost', 'off'], ['storm', 'off'], ['stale', 'off']]);
  assert.ok(!('watchdogThresholdMin' in first.body.warnings[2].config), 'watchdogThresholdMin does nothing and is hidden');
  assert.strictEqual(first.body.warnings[0].config.currentThresholdC, 28);
  assert.deepStrictEqual(first.body.warnings[0].ranges.currentThresholdC, [10, 50]);
  assert.strictEqual(first.body.warnings.every((w) => w.notifyRule === null), true, 'no alarm entity yet, no rule button');
  assert.strictEqual(first.body.warnings[0].available, false, 'no input chosen');

  // source options are grouped; a source without entities still appears (empty) so the page can say "not set up"
  climate.saveSettings({ inputs: { outdoorTemperature: registry.idFor('ecowitt', 'station', 0, 'tempout'), outdoorHumidity: registry.idFor('ecowitt', 'station', 0, 'humidityout') } });
  const heat0 = (await req('GET', `${A}/heat`)).body;
  const tempInput = heat0.inputs.find((i) => i.key === 'outdoorTemperature');
  assert.deepStrictEqual(tempInput.groups.map((g) => g.source), ['ecowitt', 'wunderground', 'forecast']);
  assert.strictEqual(tempInput.groups[0].options[0].value, 20);
  assert.strictEqual(tempInput.groups[1].options.length, 0);
  assert.strictEqual(tempInput.selected, registry.idFor('ecowitt', 'station', 0, 'tempout'));
  assert.strictEqual(heat0.available, true, 'the needed input is chosen');

  // partial PUT: one warner, siblings stay
  let r = await req('PUT', `${A}/heat`, { enabled: true, currentTriggerFromTime: '00:00' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.warner.state, 'watching');
  assert.deepStrictEqual(r.body.clamped, []);
  r = await req('PUT', `${A}/storm`, { thresholdFrontalSpeed: 40 });
  assert.strictEqual(r.status, 200);
  const stored = () => getSetting(db, 'climate', {});
  assert.strictEqual(stored().warners.heat.enabled, true, 'heat kept');
  assert.strictEqual(stored().warners.heat.currentTriggerFromTime, '00:00');
  assert.strictEqual(stored().warners.storm.thresholdFrontalSpeed, 40);
  assert.strictEqual(stored().warners.storm.thresholdShadowSpeed, 50, 'siblings of the changed field keep their value');
  assert.ok(stored().inputs.outdoorTemperature, 'inputs kept');

  // clamp: the reset temperature is raised above the trigger and reported
  r = await req('PUT', `${A}/frost`, { thresholdTempC: 5, resetTempC: 3 });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.clamped, [{ path: 'warners.frost.resetTempC', from: 3, to: 5.1 }]);
  assert.strictEqual(r.body.warner.config.resetTempC, 5.1);
  r = await req('PUT', `${A}/frost`, { thresholdTempC: -1, resetTempC: 2 });
  assert.deepStrictEqual(r.body.clamped, []);

  // out of range / wrong type / unknown: 400 and nothing written
  const before = JSON.stringify(stored());
  for (const b of [{ currentThresholdC: 99 }, { currentThresholdC: 'hot' }, { resetTime: '25:99' }, { nope: 1 }, { enabled: 'yes' }]) {
    const bad = await req('PUT', `${A}/heat`, b);
    assert.strictEqual(bad.status, 400, JSON.stringify(b));
    assert.strictEqual(bad.body.code, 'warnings.invalid');
    assert.strictEqual(JSON.stringify(stored()), before, `${JSON.stringify(b)} wrote something`);
  }
  assert.strictEqual((await req('PUT', `${A}/heat`, '[1]')).status, 400);
  assert.strictEqual((await req('PUT', `${A}/heat`, '{bad')).status, 400);
  assert.strictEqual((await req('PUT', `${A}/hail`, { enabled: true })).status, 404);
  assert.strictEqual((await req('POST', `${A}/hail/test`, { input: {} })).status, 404);
  assert.strictEqual((await req('POST', `${A}/hail/reset`, {})).status, 404);

  // the test switches nothing: registry, publishes, arbiter, stored settings and live warner state stay as they were
  const snap = () => JSON.stringify({ reg: registry.snapshot(), pub: publishes, sends: sends.length, calls: arbiter.history({ limit: 1000 }).length, set: stored(), sig: climate.signals(), warn: climate.warn });
  const state0 = snap();
  r = await req('POST', `${A}/heat/test`, { input: { tempC: 40 } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.active, true);
  assert.strictEqual(r.body.reason.key, 'heat.current');
  assert.strictEqual(r.body.reason.p.value, 40);
  assert.strictEqual((await req('POST', `${A}/heat/test`, { input: { tempC: 20 } })).body.active, false);
  assert.strictEqual((await req('POST', `${A}/frost/test`, { input: { tempC: -5, humidityPct: 95 } })).body.active, true, 'a disabled warning can be tested');
  assert.strictEqual((await req('POST', `${A}/frost/test`, { input: { tempC: -5 } })).body.active, false, 'no humidity, no frost warning');
  assert.strictEqual((await req('POST', `${A}/storm/test`, { input: { gustKmh: 120 } })).body.reason.key, 'storm.gust');
  assert.strictEqual((await req('POST', `${A}/storm/test`, { input: { speedAvgKmh: 45, dirDeg: 200 } })).body.active, true, '45 km/h from a front direction passes the 40 set above');
  assert.strictEqual((await req('POST', `${A}/stale/test`, { input: { ageMin: 30 } })).body.active, true);
  assert.strictEqual((await req('POST', `${A}/stale/test`, { input: { ageMin: 1 } })).body.active, false);
  for (const b of [{ input: { tempC: 'x' } }, { input: { nope: 1 } }, { input: 5 }, {}, { input: { tempC: 1e9 } }]) assert.strictEqual((await req('POST', `${A}/heat/test`, b)).status, 400, JSON.stringify(b));
  assert.strictEqual(snap(), state0, 'the test changed state');

  // reset: not triggered -> 409, stale has none
  assert.strictEqual((await req('POST', `${A}/heat/reset`, {})).status, 409);
  assert.strictEqual((await req('POST', `${A}/stale/reset`, {})).status, 409);
  assert.strictEqual((await req('POST', `${A}/frost/reset`, {})).status, 409, 'a disabled warning is not triggered');

  // trigger heat for real (dry run: only the alarm entity changes)
  station(40);
  climate.tick();
  const hot = (await req('GET', `${A}/heat`)).body;
  assert.strictEqual(hot.state, 'triggered');
  assert.strictEqual(hot.reason.key, 'heat.current');
  assert.strictEqual(hot.reason.p.reset, '23:00');
  assert.ok(typeof hot.since === 'number' && hot.canReset);
  // reset while still hot: honest answer, it triggers again at once
  r = await req('POST', `${A}/heat/reset`, {});
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.triggeredAgain, true);
  assert.strictEqual(r.body.warner.state, 'triggered');
  // cooled down: the reset sticks
  station(20);
  r = await req('POST', `${A}/heat/reset`, {});
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.triggeredAgain, false);
  assert.strictEqual(r.body.warner.state, 'watching');
  assert.strictEqual((await req('POST', `${A}/heat/reset`, {})).status, 409, 'second reset: nothing to clear');
  assert.strictEqual(sends.length, 0, 'no device command at any point');

  // missing data shows in the reason line
  registry.sync('ecowitt', [{ deviceId: 'station', channelIndex: 0, field: 'tempout', capability: 'temperature', name: 'Outdoor temperature', unit: '°C', value: null, available: false }]);
  climate.tick();
  const dark = (await req('GET', `${A}/heat`)).body;
  assert.strictEqual(dark.state, 'watching');
  assert.strictEqual(dark.available, false);
  assert.strictEqual(dark.reason.key, 'noData');
  station(20);
  climate.tick();

  // notify template: a DISABLED rule on the alarm entity; devices are refused
  const alarm = registry.idFor('climate', 'signals', 0, 'warning.heat');
  assert.ok(alarm, 'alarm entity exists once the warning is on');
  const view = (await req('GET', `${A}/heat`)).body;
  assert.strictEqual(view.alarmEntityId, alarm);
  assert.deepStrictEqual(view.notifyRule, { exists: false, enabled: false });
  assert.strictEqual((await req('POST', '/api/v1/webpush/templates/weather.warning', { entityId: lamp })).status, 400);
  assert.strictEqual((await req('POST', '/api/v1/webpush/templates/weather.warning', { entityId: lock })).status, 400);
  assert.strictEqual((await req('POST', '/api/v1/webpush/templates/weather.warning', {})).status, 400);
  assert.strictEqual(ruleStore.list().length, 0, 'refused requests create nothing');
  r = await req('POST', '/api/v1/webpush/templates/weather.warning', { entityId: alarm });
  assert.strictEqual(r.status, 201);
  const rule = ruleStore.get(r.body.id);
  assert.strictEqual(rule.enabled, false);
  assert.strictEqual(rule.triggers[0].entityId, alarm);
  assert.strictEqual(rule.triggers[0].op, '=');
  assert.strictEqual(rule.cooldownSeconds, 1800);
  assert.strictEqual(rule.branches[0].actions[0].type, 'push');
  assert.strictEqual(rule.branches[0].actions[0].recipientId, 'event:weather.warning');
  assert.deepStrictEqual((await req('GET', `${A}/heat`)).body.notifyRule, { exists: true, enabled: false, ruleId: rule.id });
  assert.strictEqual((await req('GET', `${A}/frost`)).body.notifyRule, null, 'frost is off: no alarm entity, no rule button');

  // no secret in any response so far
  for (const body of seen) for (const s of [FAKE_PIN, FAKE_SMTP, 'longenough']) assert.ok(!body.includes(s), 'secret in a response');

  // the page: both languages, a help topic on every card, module served without innerHTML
  const index = i18n.readModuleJson('help-index.mjs');
  for (const [lang, title, bad] of [['de', 'Warnungen', 'Switch the warning on'], ['en', 'Warnings', 'Hitzewarnung']]) {
    i18n.setHousehold(lang);
    const p = await req('GET', '/warnings');
    assert.strictEqual(p.status, 200);
    assert.ok(p.raw.includes(`lang="${lang}"`) && p.raw.includes(`<h1>${title}</h1>`) && p.raw.includes('/static/warnings.mjs') && !p.raw.includes(bad), lang);
    assert.ok(p.raw.includes(i18n.t(lang, 'warnings.disclaimer')));
    const cards = p.raw.split('<section class="card"').slice(1);
    assert.strictEqual(cards.length, 4);
    for (const c of cards) { const m = /data-help="([^"]*)"/.exec(c); assert.ok(m && index[m[1]], `card help ${m && m[1]}`); }
    for (const id of ['warnings.test', 'warnings.reset', 'warnings.notify']) assert.ok(p.raw.includes(`data-help="${id}"`), id);
  }
  i18n.setHousehold('de');
  const mod = await req('GET', '/static/warnings.mjs');
  assert.strictEqual(mod.status, 200);
  assert.ok(!/innerHTML/.test(mod.raw));
  assert.ok(/<a class="navitem on" href="\/warnings"/.test((await req('GET', '/warnings')).raw), 'nav entry');

  server.close();
  console.log('warnings-routes-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
