'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { zonedMs, hhmm } = require('../lib/core/time');
const { Climate } = require('../lib/climate/climate');
const { createClimateRoutes } = require('../lib/climate/routes');

const TZ = 'Europe/Berlin';
const MIN = 60000;
const clock = { t: zonedMs({ year: 2026, month: 1, day: 12 }, 10 * 60, TZ) }; // Monday 10:00 Berlin
const at = (day, h, m) => zonedMs({ year: 2026, month: 1, day }, h * 60 + m, TZ);

const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus, now: () => clock.t });
const calendar = new Calendar({ db, now: () => clock.t });
const variables = new Variables({ db, bus });
const ruleStore = new RuleStore({ db, bus, now: () => clock.t });

// the thermostat: a setpoint entity that follows what is sent (echo), unless the HCU is down
const spItem = (value, extra = {}) => ({ deviceId: 'H1', channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name: 'Heating Bath', unit: '°C', value, available: true, attrs: { minTemperature: 5, maxTemperature: 30, valvePosition: 0.4, ...extra } });
const calls = [];
const ctl = { fail: false };
const send = async (e, t) => {
  calls.push(t.value);
  if (ctl.fail) throw new Error('HCU not connected');
  registry.sync('hm', [spItem(t.value)]);
  return { path: '/p' };
};
registry.sync('hm', [spItem(20), { deviceId: 'W1', channelIndex: 1, field: 'windowState', capability: 'contact', name: 'Window', unit: '', value: 'CLOSED', available: true }]);
const sp = registry.idFor('hm', 'H1', 0, 'setPointTemperature');
const win = registry.idFor('hm', 'W1', 1, 'windowState');
const arbiter = new Arbiter({ db, bus, registry, send, getTimeZone: () => TZ, now: () => clock.t });
const alerts = [];
const mk = () => new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, notify: { alert: (k) => alerts.push(k), getPushUser: () => null, getPushGroup: () => null }, publish: (i, o) => registry.sync('climate', i, o), now: () => clock.t });
const climate = mk();
const events = [];
bus.on('climate.changed', (e) => events.push(e));

const run = async (c = climate) => { c.tick(); await c.settle(); };
const sent = async (fn) => { const n = calls.length; await fn(); return calls.slice(n); };
const view = (c = climate) => c.zonesView().find((z) => z.id === 'z1');
const zid = () => registry.idFor('climate', 'zone:z1', 0, 'state');

(async () => {
  // validateZone rejects (14)
  assert.throws(() => climate.validateZone({ name: 'x', setpointEntityIds: [win] }), /capability setpoint/);
  assert.throws(() => climate.validateZone({ name: 'x', setpointEntityIds: [sp], setpoints: { comfort: 17, eco: 18 } }), /eco must not exceed/);

  // 13: saving a zone creates the pause variable once; deleting the zone keeps it
  const api = climate.zoneApi();
  const body = climate.validateZone({ name: 'Bath', setpointEntityIds: [sp], windowEntityIds: [win], switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }] });
  api.save({ ...body, id: 'z1' });
  const pid = 'climate-pause-z1';
  assert.strictEqual(variables.get(pid).name, 'Climate pause: Bath');
  assert.strictEqual(variables.get(pid).type, 'boolean');
  variables.setValue(pid, 'true');
  api.save({ ...body, id: 'z1' });
  assert.strictEqual(variables.list().filter((v) => v.id === pid).length, 1);
  assert.strictEqual(variables.get(pid).value, true, 'a second save does not reset it');
  variables.setValue(pid, 'false');
  api.save({ ...body, name: 'Bath 2', id: 'z2' });
  const z2 = () => registry.idFor('climate', 'zone:z2', 0, 'state');
  assert.ok(variables.get('climate-pause-z2'));
  assert.ok(registry.get(z2()).present);
  api.delete('z2');
  assert.ok(variables.get('climate-pause-z2'), 'the variable survives the zone');
  assert.strictEqual(api.get('z2'), null);
  assert.strictEqual(registry.get(z2()).present, false);

  // 10 dry run (enabled false, the default): computes, never commands
  assert.strictEqual(climate.settings().enabled, false);
  assert.deepStrictEqual(await sent(() => run()), []);
  assert.strictEqual(view().status, 'would set 21 °C');
  assert.deepStrictEqual(view().statusWhy, { key: 'wouldSet', p: { target: 21 } });
  assert.deepStrictEqual([view().statusText, view().reasonText], ['Würde 21 °C einstellen', 'Komfort 21 °C'], 'texts in the household language (German)');
  assert.strictEqual(view().reason, 'Comfort 21 °C');
  assert.strictEqual(registry.getState(zid()).value, 'comfort');
  assert.strictEqual(registry.getState(zid()).attrs.target, 21);
  assert.strictEqual(registry.getState(registry.idFor('climate', 'signals', 0, 'heatingDemand')).value, 40);
  assert.ok(events.length > 0, 'climate.changed was emitted');

  // 11 live but not ready: still no command
  climate.saveSettings({ enabled: true });
  assert.deepStrictEqual(await sent(() => climate.settle()), []);
  assert.strictEqual(view().status, 'starting');
  assert.strictEqual(view().statusWhy.key, 'starting');
  assert.strictEqual(climate.settings().summer.onC, 18, 'a partial settings body keeps the rest');

  // 1 idempotency: two ticks, one command
  assert.deepStrictEqual(await sent(async () => { climate.ready(); await climate.settle(); }), [21]);
  assert.deepStrictEqual(await sent(() => run()), []);
  assert.strictEqual(view().status, 'set 21 °C');
  assert.deepStrictEqual(view().statusWhy, { key: 'set', p: { target: 21 } });

  // 3 window: open for under the delay changes nothing, past it gives eco, closing brings comfort back
  clock.t = at(12, 10, 5);
  registry.sync('hm', [{ deviceId: 'W1', channelIndex: 1, field: 'windowState', capability: 'contact', name: 'Window', unit: '', value: 'OPEN', available: true }]);
  assert.deepStrictEqual(await sent(() => run()), []);
  clock.t = at(12, 10, 7);
  assert.deepStrictEqual(await sent(() => run()), [18]);
  assert.strictEqual(view().reason, 'Eco: window open since 10:05');
  clock.t = at(12, 10, 8);
  registry.sync('hm', [{ deviceId: 'W1', channelIndex: 1, field: 'windowState', capability: 'contact', name: 'Window', unit: '', value: 'CLOSED', available: true }]);
  assert.deepStrictEqual(await sent(() => run()), [21]);

  // 2 a switch point gives exactly one new command
  clock.t = at(12, 22, 0) + 30000;
  assert.deepStrictEqual(await sent(() => run()), [18]);
  clock.t += MIN;
  assert.deepStrictEqual(await sent(() => run()), []);
  assert.strictEqual(view().reason, 'Eco 18 °C');

  // 4 manual: an app command takes the lease, Climate stays quiet and says why
  clock.t = at(13, 7, 0);
  assert.deepStrictEqual(await sent(() => run()), [21]);
  assert.deepStrictEqual(await sent(() => arbiter.command({ entityId: sp, value: 23, source: 'manual', actor: 'Anna' })), [23]);
  assert.ok(arbiter.getLease(sp));
  clock.t += 30 * MIN;
  assert.deepStrictEqual(await sent(() => run()), []);
  assert.strictEqual(view().status, 'manual hold');
  assert.strictEqual(view().statusWhy.key, 'manual');
  assert.strictEqual(view().why.key, 'manual');
  assert.strictEqual(view().reason, 'Manual 23 °C by Anna until 09:00');
  assert.strictEqual(arbiter.history({ entityId: sp, limit: 50 }).filter((r) => r.status === 'skipped').length, 0, 'no skipped rows');
  clock.t = at(13, 7, 0) + 121 * MIN;
  assert.deepStrictEqual(await sent(() => run()), [21], 'commands once the lease has run out');

  // 5 resume releases the lease and re-asserts
  await arbiter.command({ entityId: sp, value: 24, source: 'manual', actor: 'Bob' });
  assert.ok(arbiter.getLease(sp));
  await run();
  assert.strictEqual(view().status, 'manual hold');
  assert.deepStrictEqual(await sent(async () => { assert.ok(climate.resume('z1')); await climate.settle(); }), [21]);
  assert.strictEqual(arbiter.getLease(sp), null);
  assert.strictEqual(climate.resume('nope'), false);

  // 12 a change at the thermostat takes no lease and is not fought
  clock.t += MIN;
  registry.sync('hm', [spItem(19)]);
  assert.strictEqual(arbiter.getLease(sp), null, 'setpoint changes take no lease');
  clock.t += 3 * MIN;
  assert.deepStrictEqual(await sent(() => run()), []);
  assert.strictEqual(view().status, 'Changed at the thermostat; Climate resumes at 22:00');
  assert.strictEqual(view().statusWhy.key, 'changedAtDevice');
  assert.strictEqual(view().statusText, 'Am Thermostat geändert; Klima übernimmt um 22:00 wieder');
  clock.t += 3 * MIN;
  assert.deepStrictEqual(await sent(() => run()), []);

  // 6 HCU down: nothing stored, backoff 1, 2 min, then through
  registry.sync('hm', [spItem(21)]);
  const stored = () => climate.zrow('z1').last_target;
  assert.deepStrictEqual(await sent(async () => { ctl.fail = true; climate.saveSettings({ mode: 'eco' }); await climate.settle(); }), [18]);
  assert.strictEqual(view().status, 'HCU not reachable');
  assert.strictEqual(view().statusWhy.key, 'hcu');
  assert.deepStrictEqual(alerts, ['climate.problem'], 'one alert on the way into the problem state');
  assert.strictEqual(stored(), 21);
  assert.deepStrictEqual(await sent(() => run()), [], 'backing off');
  clock.t += 61000;
  assert.deepStrictEqual(await sent(() => run()), [18]);
  clock.t += 61000;
  assert.deepStrictEqual(await sent(() => run()), [], 'second back-off is 2 minutes');
  assert.deepStrictEqual(alerts, ['climate.problem'], 'retries do not alert again');
  ctl.fail = false;
  clock.t += 61000;
  assert.deepStrictEqual(await sent(() => run()), [18]);
  assert.strictEqual(stored(), 18);
  assert.strictEqual(view().status, 'set 18 °C');
  assert.strictEqual(view().reason, 'Eco mode');
  assert.deepStrictEqual(await sent(async () => { climate.saveSettings({ mode: 'comfort' }); await climate.settle(); }), [21]);

  // 8 summer lockout: minTemperature with the outdoor value; a missing sensor falls back to the schedule
  const out = (value, available = true) => ({ deviceId: 'station', channelIndex: 0, field: 'outdoor.temperature', capability: 'temperature', unit: '°C', name: 'Outdoor', value, available });
  registry.sync('ecowitt', [out(27)]);
  const outId = registry.idFor('ecowitt', 'station', 0, 'outdoor.temperature');
  assert.deepStrictEqual(await sent(async () => { climate.saveSettings({ inputs: { ...climate.settings().inputs, outdoorTemperature: outId }, summer: { onC: 18, offC: 15, dwellMin: 0 } }); await climate.settle(); }), [5]);
  assert.strictEqual(view().reason, 'Summer lockout: outdoor 27 °C');
  registry.sync('ecowitt', [out(null, false)]);
  assert.deepStrictEqual(await sent(() => run()), [21]);
  assert.strictEqual(view().reason, 'Comfort 21 °C');
  registry.sync('ecowitt', [out(10)]);
  assert.deepStrictEqual(await sent(() => run()), [], 'summer mode released, schedule unchanged');

  // 9 pause variable: eco plus the rule that set it, false resumes
  ruleStore.save({ id: 'r1', name: 'Sun on winter garden', enabled: true, note: '', branches: [{ conditions: [], actions: [{ type: 'variable', varId: pid, value: 'true' }] }] });
  const firedAt = clock.t - 10 * MIN;
  ruleStore.append({ verdict: 'fired', ruleId: 'r1', ruleName: 'Sun on winter garden', message: 'ok', trace: [{ verdict: 'OK', scope: 'Bedingungen', text: 'Sonne', fact: '800 W/m²' }], ts: firedAt });
  variables.setValue(pid, 'true');
  assert.deepStrictEqual(await sent(() => run()), [18]);
  assert.strictEqual(view().reason, `Paused by rule “Sun on winter garden” since ${hhmm(firedAt, TZ)}`);
  assert.strictEqual(view().detail, 'Sonne — 800 W/m²');
  variables.setValue(pid, 'false');
  assert.deepStrictEqual(await sent(() => run()), [21]);
  assert.strictEqual(view().detail, '');

  // 7 restart: a new instance sends nothing when unchanged, and a switch point missed while down
  const c2 = mk();
  assert.deepStrictEqual(await sent(async () => { c2.ready(); await c2.settle(); }), []);
  assert.strictEqual(view(c2).status, 'set 21 °C');
  clock.t = at(13, 22, 5);
  assert.deepStrictEqual(await sent(() => run(c2)), [18]);

  // admin routes
  const handler = createClimateRoutes({ climate: c2 });
  const call = async (method, url, b) => {
    const o = {};
    const res = { writeHead: (s) => { o.status = s; }, end: (h) => { o.html = h; } };
    o.handled = await handler({ method }, res, { url, rawBody: b === undefined ? '' : JSON.stringify(b), json: (d, s = 200) => { o.status = s; o.json = d; } });
    return o;
  };
  let r = await call('GET', '/api/v1/climate');
  assert.strictEqual(r.json.zones[0].name, 'Bath');
  r = await call('POST', '/api/v1/climate/zones', { name: '<b>x</b>', setpointEntityIds: [win] });
  assert.strictEqual(r.status, 400);
  r = await call('POST', '/api/v1/climate/zones', { ...body, name: '<img src=x>' });
  assert.strictEqual(r.status, 201);
  r = await call('GET', '/climate');
  assert.ok(r.html.includes('&lt;img src=x&gt;') && !r.html.includes('<img src=x>'));
  // the page is German now: the test-mode / live status sentence comes from the catalogue
  const i18nCat = require('../lib/core/i18n');
  assert.ok(r.html.includes(i18nCat.t('de', 'climate.page.mode.statusTest')) || r.html.includes(i18nCat.t('de', 'climate.page.mode.statusLive')));
  assert.strictEqual((await call('POST', '/api/v1/climate/zones/nope/resume')).status, 404);
  assert.strictEqual((await call('POST', '/api/v1/climate/zones/z1/resume')).status, 200);
  assert.strictEqual((await call('POST', '/api/v1/climate/evaluate')).status, 200);
  const created = (await call('GET', '/api/v1/climate/zones')).json.find((z) => z.name === '<img src=x>');
  assert.strictEqual((await call('DELETE', `/api/v1/climate/zones/${created.id}`)).status, 200);
  assert.strictEqual((await call('PUT', '/api/v1/climate/zones/z1', { ...body, setpointEntityIds: [] })).status, 400);

  // partial zone: one of two thermostats unavailable -> last_target stays unset, next tick retries and completes
  {
    const t = { t: at(12, 10, 0) };
    const db2 = openDb(':memory:');
    const bus2 = new EventEmitter();
    const reg2 = new Registry({ db: db2, bus: bus2, now: () => t.t });
    const cal2 = new Calendar({ db: db2, now: () => t.t });
    const vars2 = new Variables({ db: db2, bus: bus2 });
    const item = (dev, value, available) => ({ deviceId: dev, channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name: dev, unit: '°C', value, available, attrs: { minTemperature: 5, maxTemperature: 30 } });
    const state = { A: [20, true], B: [20, false] };
    const pub = () => reg2.sync('hm', Object.entries(state).map(([d, [v, a]]) => item(d, v, a)));
    pub();
    const sent2 = [];
    const arb2 = new Arbiter({ db: db2, bus: bus2, registry: reg2, now: () => t.t, getTimeZone: () => TZ,
      send: async (e, tg) => { sent2.push(`${e.deviceId}:${tg.value}`); state[e.deviceId] = [tg.value, true]; pub(); return { path: '/p' }; } });
    const c3 = new Climate({ db: db2, bus: bus2, registry: reg2, calendar: cal2, variables: vars2, ruleStore: new RuleStore({ db: db2, bus: bus2, now: () => t.t }), arbiter: arb2, publish: (i, o) => reg2.sync('climate', i, o), now: () => t.t });
    const ea = reg2.idFor('hm', 'A', 0, 'setPointTemperature');
    const eb = reg2.idFor('hm', 'B', 0, 'setPointTemperature');
    c3.zoneApi().save({ ...c3.validateZone({ name: 'Two', setpointEntityIds: [ea, eb], switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }] }), id: 'z9' });
    c3.saveSettings({ enabled: true });
    c3.ready(); await c3.settle();
    assert.ok(sent2.length >= 1, 'the available thermostat was commanded');
    assert.deepStrictEqual(sent2, ['A:21']);
    assert.strictEqual(c3.zrow('z9').last_target, null, 'partial send does not persist last_target');
    assert.strictEqual(c3.zrow('z9').last_sent_at, null);
    assert.ok(/partly set/.test(c3.zonesView().find((z) => z.id === 'z9').status));
    assert.strictEqual(c3.zonesView().find((z) => z.id === 'z9').statusWhy.key, 'partly');
    assert.ok(!/Changed at the thermostat/.test(c3.zonesView().find((z) => z.id === 'z9').status));
    const step = async () => { t.t += 61000; c3.tick(); await c3.settle(); };
    for (let i = 0; i < 60; i += 1) await step();
    assert.deepStrictEqual(sent2, ['A:21'], 'a reachable thermostat gets a target once');
    assert.strictEqual(c3.zonesView().find((z) => z.id === 'z9').statusWhy.key, 'partly');
    state.A = [19, true]; pub();
    await step();
    assert.deepStrictEqual(sent2, ['A:21'], 'a change at the thermostat is not overwritten');
    state.B = [20, true]; pub();
    await step();
    assert.deepStrictEqual(sent2, ['A:21', 'B:21']);
    assert.strictEqual(c3.zrow('z9').last_target, 21, 'full send persists');
    // new target while partial reaches the live one; back to the last full target it is sent again
    state.B = [21, false]; pub();
    c3.saveSettings({ mode: 'eco' }); await c3.settle(); await step();
    assert.deepStrictEqual(sent2.slice(2), ['A:18']);
    c3.saveSettings({ mode: 'comfort' }); await c3.settle(); await step();
    assert.deepStrictEqual(sent2.slice(2), ['A:18', 'A:21']);
    // the unreachable thermostat leaves the zone: the zone completes without another command
    c3.zoneApi().save({ ...c3.validateZone({ name: 'Two', setpointEntityIds: [ea], switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }] }), id: 'z9' });
    await c3.settle(); await step();
    assert.strictEqual(sent2.length, 4);
    assert.strictEqual(c3.zonesView().find((z) => z.id === 'z9').statusWhy.key, 'set');
  }

  // no false 'zone unavailable' alert before the first HCU snapshot; a real outage after ready() still alerts
  {
    const t = { t: at(12, 10, 0) };
    const db2 = openDb(':memory:');
    const reg2 = new Registry({ db: db2, bus: new EventEmitter(), now: () => t.t });
    const al = [];
    const c4 = new Climate({ db: db2, bus: new EventEmitter(), registry: reg2, calendar, variables, ruleStore, arbiter, notify: { alert: (k) => al.push(k), getPushUser: () => null, getPushGroup: () => null }, publish: () => {}, now: () => t.t });
    reg2.sync('hm', [spItem(20)]);
    c4.zoneApi().save({ ...c4.validateZone({ name: 'Early', setpointEntityIds: [reg2.idFor('hm', 'H1', 0, 'setPointTemperature')] }), id: 'z8' });
    reg2.sync('hm', [{ ...spItem(20), available: false }]); // the registry is empty/unavailable before the first HCU snapshot
    c4.tick(); await c4.settle();
    assert.deepStrictEqual(al, [], 'before ready(): no alert');
    c4.ready(); await c4.settle();
    reg2.sync('hm', [spItem(20)]);
    t.t += 61000; c4.tick(); await c4.settle();
    assert.deepStrictEqual(al, [], 'recovered: still none');
    reg2.sync('hm', [{ ...spItem(20), available: false }]);
    t.t += 61000; c4.tick(); await c4.settle();
    assert.deepStrictEqual(al, ['climate.problem'], 'real outage after ready(): alert');
  }

  console.log('climate controller: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
