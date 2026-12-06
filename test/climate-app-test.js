'use strict';
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { Climate } = require('../lib/climate/climate');
const { createUserServer } = require('../lib/web/user');
const { zonedMs } = require('../lib/core/time');
const srvI18n = require('../lib/core/i18n');
const { createClimateApp } = require('../lib/climate/app');

const app = (f) => import(pathToFileURL(path.join(__dirname, '../lib/web/app', f)).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TZ = 'Europe/Berlin';
const clock = { t: zonedMs({ year: 2026, month: 1, day: 12 }, 10 * 60, TZ) }; // Monday 10:00 Berlin

(async () => {
  const vm = await app('vm.mjs');
  const v = await app('views.mjs');
  const i18n = await app('i18n.mjs');
  const cats = { de: require('../lib/core/i18n').readModuleJson('i18n-de.mjs'), en: require('../lib/core/i18n').readModuleJson('i18n-en.mjs') };
  i18n.setMessages('en', cats.en); // the English assertions pin the English catalogue; German is checked after them
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
  const spItem = (value) => ({ deviceId: 'H1', channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name: 'Heating Living', unit: '°C', value, available: true, attrs: { minTemperature: 5, maxTemperature: 30, valvePosition: 0.4, actualTemperature: 20.5 } });
  const sent = [];
  const send = async (e, t) => { sent.push(t.value); registry.sync('hm', [spItem(t.value)]); return { path: '/p' }; };
  registry.sync('hm', [spItem(20), { deviceId: 'W1', channelIndex: 1, field: 'windowState', capability: 'contact', name: 'Window', unit: '', value: 'CLOSED', available: true }]);
  const sp = registry.idFor('hm', 'H1', 0, 'setPointTemperature');
  const win = registry.idFor('hm', 'W1', 1, 'windowState');
  const arbiter = new Arbiter({ db, bus, registry, send, getTimeZone: () => TZ, now: () => clock.t });
  const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, groups, notify, publish: (i, o) => registry.sync('climate', i, o), now: () => clock.t });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, now: () => clock.t, sleep: async () => {} });
  climate.zoneApi().save({ ...climate.validateZone({ name: 'Living area', setpointEntityIds: [sp], windowEntityIds: [win] }), id: 'z1' });
  climate.ready(); // first full state is in
  await climate.settle();

  // a rule that pauses the zone, with a note and a fired log row
  const pv = 'climate-pause-z1';
  const rv = validateRule({ name: 'Sun pause', enabled: true, note: 'The winter garden is warm.', triggers: [{ type: 'manual' }],
    branches: [{ conditions: [], actions: [{ type: 'variable', varId: pv, value: 'true' }] }] }, { registry, variables, groups, calendar, notify });
  assert.ok(rv.ok, JSON.stringify(rv.errors));
  const rule = ruleStore.save(rv.rule);

  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const bob = users.save({ name: 'Bob', role: 'admin', pin: '4321' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const server = await new Promise((r) => { const s = createUserServer({ users, panels, registry, variables, ruleStore, arbiter, runtime, bus, climate, climateThrottleMs: 400, log: () => {} }); s.listen(0, '127.0.0.1', () => r(s)); });
  const call = (method, p, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const A = '/api/v1/app';
  const tok = async (u, pin) => {
    const t = (await call('POST', `${A}/login`, { body: { userId: u.id, pin, bearer: true } })).body.token;
    return { Authorization: `Bearer ${t}` };
  };
  const H = await tok(anna, '1234');
  const BH = await tok(bob, '4321');
  const GH = await tok(gast, '');
  const status = (p) => call('GET', `${A}/climate`, { headers: p || H });
  const zoneOf = (r) => r.body.zones.find((z) => z.id === 'z1');

  // reads: login required, guests follow visibleTo (household), model flag
  assert.strictEqual((await call('GET', `${A}/climate`)).status, 401);
  assert.strictEqual((await status(GH)).status, 403, 'guest, household');
  const ro = users.createToken(anna.id, { kind: 'api', label: 'ro', scopes: ['read'] });
  const first = await status();
  assert.strictEqual(first.status, 200, first.text);
  assert.deepStrictEqual([first.body.mode, first.body.modes, first.body.canControl, first.body.dryRun], ['comfort', ['comfort', 'eco', 'away'], true, true]);
  assert.strictEqual((await status({ Authorization: `Bearer ${ro.token}` })).body.canControl, false, 'read-only token cannot control');
  assert.strictEqual((await call('GET', `${A}/model`, { headers: H })).body.climate, true);
  assert.strictEqual((await call('GET', `${A}/model`, { headers: GH })).body.climate, false);
  let z = zoneOf(first);
  assert.deepStrictEqual([z.name, z.nowText, z.target, z.min, z.max, z.step, z.heating, z.status, z.explain, z.canResume], ['Living area', '20,5 °C', 21, 5, 30, 0.5, true, 'comfort', null, false]);
  assert.strictEqual(first.body.outdoorText, null);
  // server texts default to the household language (German); the English variants are checked below with lang 'en'
  assert.strictEqual(first.body.summary, srvI18n.t('de', 'climate.app.summary.on.one', { n: 1 }));
  setSetting(db, 'climate', { ...climate.settings(), visibleTo: 'everyone' }); // not settable through the API, but the rule is the same as for energy
  assert.strictEqual((await status(GH)).status, 200, 'guest, everyone');
  setSetting(db, 'climate', { ...climate.settings(), visibleTo: 'admin' });
  assert.strictEqual((await status()).status, 403, 'user, admin only');
  assert.strictEqual((await call('GET', `${A}/model`, { headers: H })).body.climate, false);
  assert.strictEqual((await status(BH)).status, 200, 'admin');
  assert.strictEqual((await call('POST', `${A}/climate/mode`, { headers: H, body: { mode: 'eco' } })).status, 403, 'writes follow visibleTo too');
  climate.saveSettings({ visibleTo: 'household' });

  // mode: guests and read-only tokens cannot change anything
  assert.strictEqual((await call('POST', `${A}/climate/mode`, { headers: GH, body: { mode: 'eco' } })).status, 403);
  assert.strictEqual((await call('POST', `${A}/climate/mode`, { headers: { Authorization: `Bearer ${ro.token}` }, body: { mode: 'eco' } })).status, 403);
  assert.strictEqual(climate.settings().mode, 'comfort');
  assert.strictEqual((await call('POST', `${A}/climate/mode`, { headers: H, body: { mode: 'sauna' } })).status, 400);
  const eco = await call('POST', `${A}/climate/mode`, { headers: H, body: { mode: 'eco' } });
  assert.strictEqual(eco.status, 200, eco.text);
  assert.strictEqual(eco.body.mode, 'eco');
  assert.strictEqual(climate.settings().mode, 'eco');
  assert.strictEqual(zoneOf(eco).status, 'eco');
  assert.strictEqual(zoneOf(eco).target, 18);
  assert.strictEqual((await call('POST', `${A}/climate/mode`, { headers: H, body: { mode: 'comfort' } })).body.mode, 'comfort');

  // target: manual lease, 'Manual' in the zone, validation, guests
  assert.strictEqual((await call('POST', `${A}/climate/zones/z1/target`, { headers: GH, body: { value: 22 } })).status, 403);
  for (const bad of [4.5, 30.5, 21.3, '22', null, undefined]) {
    assert.strictEqual((await call('POST', `${A}/climate/zones/z1/target`, { headers: H, body: { value: bad } })).status, 400, `value ${bad}`);
  }
  assert.strictEqual((await call('POST', `${A}/climate/zones/nope/target`, { headers: H, body: { value: 22 } })).status, 404);
  assert.strictEqual(sent.length, 0, 'nothing sent so far');
  const set = await call('POST', `${A}/climate/zones/z1/target`, { headers: H, body: { value: 22.5 } });
  assert.strictEqual(set.status, 200, set.text);
  assert.deepStrictEqual(sent, [22.5]);
  const lease = arbiter.getLease(sp);
  assert.deepStrictEqual([lease.source, lease.actor, lease.reason], ['manual', 'Anna', 'set in app']);
  z = zoneOf(set);
  assert.deepStrictEqual([z.status, z.target, z.canResume], ['manual', 22.5, true]);
  // statusText is now rendered from the reason code in the viewer's language (household default: German)
  assert.strictEqual(z.statusText, 'Manuell 22,5 °C von Anna bis 12:00');
  assert.strictEqual(climate.zonesView().find((x) => x.id === 'z1').why.key, 'manual');
  assert.ok(/^Manual/.test(climate.zonesView().find((x) => x.id === 'z1').reason), 'the English developer reason stays');
  assert.strictEqual((await call('POST', `${A}/climate/zones/z1/target`, { headers: H, body: { value: 5 } })).status, 200, 'lower limit is allowed');
  assert.strictEqual((await call('POST', `${A}/climate/zones/z1/target`, { headers: H, body: { value: 30 } })).status, 200, 'upper limit is allowed');

  // resume releases the lease
  assert.strictEqual((await call('POST', `${A}/climate/zones/z1/resume`, { headers: GH, body: {} })).status, 403);
  const res = await call('POST', `${A}/climate/zones/z1/resume`, { headers: H, body: {} });
  assert.strictEqual(res.status, 200, res.text);
  assert.strictEqual(arbiter.getLease(sp), null);
  assert.strictEqual(zoneOf(res).status, 'comfort');
  assert.strictEqual(zoneOf(res).canResume, false);

  const ez0 = () => climate.zonesView()[0];
  // a paused zone has an explanation card (rule name and note, nothing else)
  variables.setValue(pv, 'true');
  ruleStore.append({ verdict: 'fired', ruleId: rule.id, ruleName: rule.name, message: 'ok', ts: clock.t });
  const paused = await call('POST', `${A}/climate/zones/z1/resume`, { headers: H, body: {} });
  z = zoneOf(paused);
  assert.strictEqual(z.status, 'paused');
  assert.strictEqual(z.explain.title, srvI18n.t('de', 'climate.app.explain.title', { zone: 'Living area' }));
  assert.ok(z.explain.text.includes('Sun pause') && z.explain.text.includes('The winter garden is warm.'), z.explain.text);
  assert.strictEqual(z.statusText, srvI18n.t('de', 'climate.app.pausedSince', { time: '10:00' }));
  const en = createClimateApp(climate).payload('user', null, 'en');
  const ez = en.zones.find((x) => x.id === z.id);
  assert.deepStrictEqual([ez.explain.title, ez.statusText, en.summary, ez.nowText], ['Why is the Living area paused?', 'Paused since 10:00', 'heating on in 1 room', '20.5 °C']);
  assert.ok(ez.explain.text.startsWith('Climate keeps Living area at the Eco temperature because the rule “Sun pause”'), ez.explain.text);
  assert.ok(z.explain.text.startsWith('Klima hält Living area'), z.explain.text);
  assert.ok(/^value must be a number from 5 to 30 in steps of 0.5$/.test(createClimateApp(climate).checkTarget(ez0(), 99, 'en')), 'en check');
  assert.ok(/^Der Wert muss eine Zahl von 5 bis 30 in Schritten von 0,5 sein\.$/.test(createClimateApp(climate).checkTarget(ez0(), 99)), 'de check');

  // privacy: no entity id, rule id or pause variable id anywhere in a payload
  const bodies = [first.text, eco.text, set.text, res.text, paused.text, (await status(BH)).text];
  const secrets = [...registry.list().map((e) => e.id), ...ruleStore.list().map((r) => r.id), pv, 'climate-pause'];
  assert.ok(secrets.length > 5, String(secrets.length));
  const re = new RegExp(secrets.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
  for (const b of bodies) assert.ok(!re.test(b), `payload leaks an id: ${(re.exec(b) || [])[0]}`);
  variables.setValue(pv, 'false');

  // client: climateVM and climateScreen on the real payload
  const cvm = vm.climateVM(paused.body);
  const screen = v.climateScreen({ ...cvm, chrome: { theme: 'dark', user: { name: 'Anna', role: 'user' }, lights: 0, groups: ['climate'] } });
  const all = (d, out = []) => { if (typeof d === 'string') return out; out.push(d); d.children.forEach((c) => all(c, out)); return out; };
  const els = all(screen);
  assert.deepStrictEqual(els.filter((d) => d.attrs['data-act'] === 'climatemode').map((d) => d.attrs['aria-pressed']), ['true', 'false', 'false']);
  assert.deepStrictEqual(els.filter((d) => d.attrs['data-act'] === 'climatestep').map((d) => d.attrs['aria-label']), ['Lower Living area target', 'Raise Living area target']);
  const ex = els.find((d) => d.attrs.class === 'explain');
  assert.ok(ex && ex.attrs.role === 'group' && els.some((d) => d.attrs.id === ex.attrs['aria-labelledby']));
  assert.ok(els.every((d) => !('style' in d.attrs) && (d.tag !== 'button' || d.attrs.type === 'button')), 'a11y walk: no style attributes, buttons type=button');
  // German by default: the same real payload, German chrome and the comma in the target; the server's own explain text stays as delivered (known gap)
  i18n.setMessages('de', cats.de);
  const deCvm = vm.climateVM(paused.body);
  const deEls = all(v.climateScreen({ ...deCvm, chrome: { theme: 'dark', user: { name: 'Anna', role: 'user' }, lights: 0, groups: ['climate'] } }));
  assert.deepStrictEqual(deEls.filter((d) => d.attrs['data-act'] === 'climatestep').map((d) => d.attrs['aria-label']), ['Zieltemperatur Living area verringern', 'Zieltemperatur Living area erhöhen']);
  assert.ok(deEls.some((d) => d.attrs['aria-label'] === 'Heizmodus') && /^\d+,\d °C$/.test(deCvm.rows[0].targetText), deCvm.rows[0].targetText);
  assert.deepStrictEqual(deCvm.modeButtons.map((m) => m.label), ['Komfort', 'Öko', 'Abwesend']);
  assert.strictEqual(deEls.find((d) => d.attrs.class === 'explain').children[0].children[0], cvm.rows[0].explain.title);
  i18n.setMessages('en', cats.en);

  // SSE: `climate` only to allowed roles, throttled
  const events = [];
  const em = new EventEmitter();
  const sse = http.get({ host: '127.0.0.1', port: server.address().port, path: `${A}/events`, headers: H }, (r) => {
    let buf = '';
    r.setEncoding('utf8');
    r.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(block); const d = /^data: (.*)$/m.exec(block);
        if (ev && d) { const e = { event: ev[1], data: JSON.parse(d[1]), raw: d[1] }; events.push(e); em.emit('e', e); }
      }
    });
  });
  const until = (pred, what) => new Promise((resolve, reject) => {
    const hit = events.find(pred);
    if (hit) { resolve(hit); return; }
    const to = setTimeout(() => reject(new Error(`no ${what}`)), 2000);
    const h = (e) => { if (pred(e)) { clearTimeout(to); em.off('e', h); resolve(e); } };
    em.on('e', h);
  });
  await until((e) => e.event === 'snapshot', 'snapshot');
  const n = () => events.filter((e) => e.event === 'climate').length;
  climate.saveSettings({ mode: 'eco' });
  const c1 = await until((e) => e.event === 'climate', 'climate event');
  assert.strictEqual(c1.data.mode, 'eco');
  assert.ok(!re.test(c1.raw), 'no ids in the event');
  climate.saveSettings({ mode: 'away' });
  climate.saveSettings({ mode: 'comfort' });
  await sleep(120);
  assert.strictEqual(n(), 1, 'throttled');
  await until((e) => e.event === 'climate' && e.data.mode === 'comfort', 'trailing climate event');
  assert.strictEqual(n(), 2);
  setSetting(db, 'climate', { ...climate.settings(), visibleTo: 'admin' }); // Anna loses access
  await sleep(450);
  climate.saveSettings({ mode: 'eco' });
  await sleep(200);
  assert.strictEqual(n(), 2, 'nothing sent after the role lost access');

  // dry run shows the thermostat's real value (setNow); target stays the computed value; steps start from setNow, live from target
  climate.saveSettings({ mode: 'comfort' });
  registry.sync('hm', [spItem(20)]);
  climate.tick(); await climate.settle();
  const dz = createClimateApp(climate).payload('admin', null, 'en');
  assert.strictEqual(dz.dryRun, true);
  const d0 = dz.zones[0];
  assert.deepStrictEqual([d0.target, d0.setNow], [21, 20], 'computed target and real value are separate fields');
  assert.ok(!re.test(JSON.stringify(dz)), 'setNow adds no ids');
  const dvm = vm.climateVM(dz).rows[0];
  assert.deepStrictEqual([dvm.targetText, dvm.plannedText], ['20.0 °C', 'Test mode: would set 21.0 °C']);
  assert.strictEqual(vm.stepTarget(d0, 1, true), 20.5, 'dry run steps from the real value');
  assert.strictEqual(vm.stepTarget(d0, 1, false), 21.5, 'live steps from target');
  assert.strictEqual(vm.stepTarget({ ...d0, setNow: null }, 1, true), 21.5, 'no setNow: old behaviour');
  const lvm = vm.climateVM({ ...dz, dryRun: false }).rows[0];
  assert.deepStrictEqual([lvm.targetText, lvm.plannedText], ['21.0 °C', '']);
  assert.ok(cats.de['app.climate.wouldSet'] && cats.en['app.climate.wouldSet'] && cats.de['app.climate.wouldSet'] !== cats.en['app.climate.wouldSet']);
  assert.deepStrictEqual(cats.de['app.climate.wouldSet'].match(/\{\w+\}/g), cats.en['app.climate.wouldSet'].match(/\{\w+\}/g));

  sse.destroy();
  server.closeAllConnections();
  server.close();
  console.log('climate app: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
