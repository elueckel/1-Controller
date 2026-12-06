'use strict';
// Starter ideas: builders validate, always disabled, never touch a lock; routes create once (201 then 409), refuse wrong devices; admin auth gate.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createIdeasRoutes, IDEAS, buildIdea, createdCount } = require('../lib/web/ideasRoutes');
const { validateRule, MAX } = require('../lib/rules/schema');
const { evalCondition, evalConditionList } = require('../lib/rules/engine');
const { touchesLock } = require('../lib/panels/model');
const i18n = require('../lib/core/i18n');

(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const e = (deviceId, field, capability, value, name = deviceId) => ({ deviceId, channelIndex: 1, field, capability, name, room: 'Bad', value });
  registry.sync('hm', [e('LOCK', 'lockState', 'lock', 'LOCKED', 'Haustuer'), e('B1', 'lowBat', 'battery', false), e('B2', 'lowBat', 'battery', true),
    e('C1', 'windowState', 'contact', 'CLOSED'), e('SP', 'setpoint', 'setpoint', 21), e('R1', 'shutterLevel', 'shutter', 0), e('R2', 'shutterLevel', 'shutter', 0), e('LAMP', 'on', 'switch', false)]);
  registry.sync('derived', [e('WM', 'state', 'appliance', 'idle')]);
  const id = (c, d, f) => registry.idFor(c, d, 1, f);
  const lock = id('hm', 'LOCK', 'lockState'); const b1 = id('hm', 'B1', 'lowBat'); const b2 = id('hm', 'B2', 'lowBat');
  const c1 = id('hm', 'C1', 'windowState'); const sp = id('hm', 'SP', 'setpoint'); const r1 = id('hm', 'R1', 'shutterLevel'); const lamp = id('hm', 'LAMP', 'on');
  const wm = id('derived', 'WM', 'state');
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const calendar = new Calendar({ db });
  const ruleStore = new RuleStore({ db, bus });
  const notify = new Notify({ db });
  const deps = { registry, variables, groups, calendar, notify };
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });

  // builders vs validateRule (needs the event groups, as the route creates them first)
  for (const ev of ['battery.low', 'window.openHeating', 'appliance.finished']) notify.eventGroup(ev);
  const R = (k) => registry.get(k);
  const picks = { battery: { list: [R(b1), R(b2)] }, window: { main: R(c1), setpoint: R(sp) }, appliance: { main: R(wm) }, sunset: { list: [R(r1)] } };
  for (const lang of ['de', 'en']) for (const key of Object.keys(IDEAS)) {
    const rule = buildIdea(key, picks[key], lang);
    const v = validateRule(rule, deps);
    assert.ok(v.ok, `${key} ${lang}: ${JSON.stringify(v.errors)}`);
    assert.strictEqual(rule.id, `starter-${key}`);
    assert.strictEqual(rule.enabled, false);
    assert.strictEqual(rule.managedBy, undefined);
    assert.strictEqual(rule.category, i18n.t(lang, 'ideas.category'));
    assert.ok(!touchesLock(rule));
  }
  // even a lock entity handed to the builder never yields an enabled rule or a lock action
  for (const key of Object.keys(IDEAS)) assert.strictEqual(buildIdea(key, { list: [R(lock)], main: R(lock), setpoint: R(lock) }).enabled, false);

  // battery semantics: weekly Saturday trigger, OR over boolean lowBat: true -> pass, all false -> no pass
  const bat = buildIdea('battery', picks.battery);
  assert.deepStrictEqual(bat.triggers[0], { type: 'time', mode: 'daily', at: '10:00', days: [6] });
  const conds = bat.branches[0].conditions;
  assert.strictEqual(evalCondition(conds[1], { values: { [b2]: true } }, 'x').pass, true);
  assert.strictEqual(evalCondition(conds[1], { values: { [b2]: false } }, 'x').pass, false);
  assert.strictEqual(evalConditionList(conds, { values: { [b1]: false, [b2]: true } }, '').pass, true, 'one low battery is enough');
  assert.strictEqual(evalConditionList(conds, { values: { [b1]: false, [b2]: false } }, '').pass, false);
  assert.strictEqual(evalConditionList(conds, { values: { [b1]: true, [b2]: false } }, '').pass, true);
  const many = buildIdea('battery', { list: Array.from({ length: 60 }, () => R(b1)) });
  assert.strictEqual(many.branches[0].conditions.length, MAX.conditions);
  assert.ok(validateRule(many, deps).ok);
  // sunset: level 100 = closed (registry value 1), astro sunset, respectOverride
  const sun = buildIdea('sunset', picks.sunset);
  assert.strictEqual(sun.branches[0].actions[0].level, 100);
  assert.strictEqual(sun.triggers[0].event, 'sunset');
  assert.strictEqual(sun.respectOverride, true);
  assert.strictEqual(createdCount(ruleStore), 0);

  // HTTP
  const auth = createAuth({ db });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createIdeasRoutes({ ruleStore, registry, variables, groups, calendar, notify })] });
  await new Promise((r) => admin.listen(0, '127.0.0.1', r));
  const adm = (method, p, obj, raw) => new Promise((resolve, reject) => {
    const body = raw !== undefined ? raw : obj === undefined ? undefined : JSON.stringify(obj);
    const r = http.request({ host: '127.0.0.1', port: admin.address().port, method, path: p, headers: body === undefined ? {} : { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(body);
  });

  // page, de and en
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const p = await adm('GET', '/starter-ideas');
    assert.strictEqual(p.status, 200);
    assert.ok(p.text.includes(`lang="${lang}"`) && p.text.includes('/static/ideas.mjs') && p.text.includes('href="/starter-ideas"'));
    assert.ok(!/<script(?![^>]*\ssrc=)/.test(p.text), 'no inline script');
    assert.strictEqual(p.text.split('<section class="card" data-idea=').length - 1, 4);
    assert.ok(p.text.includes(i18n.t(lang, 'ideas.sunset.title')) && p.text.includes('data-help="ideas.how"'));
  }
  i18n.setHousehold('de');
  assert.ok((await adm('GET', '/starter-ideas')).text.includes('Was es braucht'));

  // listing: candidates only of the allowed capabilities, no lock anywhere
  const list = await adm('GET', '/api/v1/starter-ideas');
  assert.strictEqual(list.status, 200);
  assert.deepStrictEqual(list.body.map((i) => i.key), ['battery', 'window', 'appliance', 'sunset']);
  assert.ok(!list.text.includes(lock) && !list.text.includes('Haustuer'), 'no lock in any candidates list');
  assert.ok(!list.text.includes(lamp), 'no switch offered');
  const byKey = Object.fromEntries(list.body.map((i) => [i.key, i]));
  assert.deepStrictEqual(byKey.battery.candidates.battery.map((c) => c.id).sort(), [b1, b2].sort());
  assert.ok(byKey.window.needs.every((n) => n.ok) && byKey.sunset.status === 'none');

  // deny / bad input
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/nope', {})).status, 404);
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/__proto__', {})).status, 404);
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/window', undefined, '{bad')).status, 400);
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/window', { entityId: lock, setpointEntityId: sp })).status, 400, 'lock as contact');
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/window', { entityId: lamp, setpointEntityId: sp })).status, 400, 'wrong capability');
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/window', { entityId: c1 })).status, 400, 'missing setpoint');
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/appliance', { entityId: lock })).status, 400);
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/sunset', { entityIds: [r1, lock] })).status, 400);
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/battery', { entityIds: [] })).status, 400);
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/battery', { entityIds: 'x' })).status, 400);
  assert.strictEqual(createdCount(ruleStore), 0, 'refused requests saved nothing');
  for (const [m, p] of [['PUT', '/api/v1/starter-ideas/battery'], ['DELETE', '/api/v1/starter-ideas/battery'], ['POST', '/api/v1/starter-ideas/battery/enabled']]) assert.notStrictEqual((await adm(m, p, {})).status, 201, `${m} ${p}`);

  // create once, disabled; second time 409
  for (const [key, body] of [['battery', {}], ['window', { entityId: c1, setpointEntityId: sp }], ['appliance', { entityId: wm }], ['sunset', {}]]) {
    const r = await adm('POST', `/api/v1/starter-ideas/${key}`, body);
    assert.strictEqual(r.status, 201, `${key}: ${r.text}`);
    assert.strictEqual(r.body.id, `starter-${key}`);
    const saved = ruleStore.get(`starter-${key}`);
    assert.strictEqual(saved.enabled, false);
    assert.ok(!saved.managedBy && !touchesLock(saved));
    assert.strictEqual((await adm('POST', `/api/v1/starter-ideas/${key}`, body)).status, 409, `${key} second time`);
  }
  assert.strictEqual(createdCount(ruleStore), 4);
  assert.strictEqual(ruleStore.get('starter-battery').branches[0].conditions.length, 2, 'default: every battery');
  assert.strictEqual(ruleStore.get('starter-sunset').branches[0].actions.length, 2, 'default: every shutter');
  assert.ok((await adm('GET', '/api/v1/starter-ideas')).body.every((i) => i.status === 'off'));
  ruleStore.setEnabled('starter-battery', true); // what the owner does on /rules
  assert.strictEqual((await adm('GET', '/api/v1/starter-ideas')).body[0].status, 'on');

  // source guards
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/ideasRoutes.js'), 'utf8');
  assert.ok(!/enabled: true|setEnabled/.test(src));
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/ideas.mjs'), 'utf8')), 'no innerHTML in ideas.mjs');
  // regression: replaceChildren(..., null) prints the text "null" in the browser (seen next to the create button)
  assert.ok(!/replaceChildren\([^)]*\bnull\b/.test(fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/ideas.mjs'), 'utf8')), 'no null child in ideas.mjs');

  // deny: password on, no session
  assert.strictEqual((await adm('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' })).status, 200);
  await adm('POST', '/api/v1/auth/confirm', {});
  assert.strictEqual((await adm('GET', '/api/v1/starter-ideas')).status, 401);
  assert.strictEqual((await adm('POST', '/api/v1/starter-ideas/sunset', {})).status, 401);
  const locked = await adm('GET', '/starter-ideas');
  assert.ok(locked.text.includes('type="password"') && !locked.text.includes('data-idea='), 'login page without a session');

  admin.close();
  console.log('ideas: ok');
})().catch((err) => { console.error(err); process.exit(1); });
