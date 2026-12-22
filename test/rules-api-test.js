'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createRulesRoutes } = require('../lib/web/rulesApi');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const hm = (deviceId, field, capability, value) => ({ deviceId, channelIndex: 1, field, capability, name: `Name ${deviceId}`, value });
  registry.sync('hm', [hm('S', 'on', 'switch', false), hm('WTH', 'actualTemperature', 'temperature', 18.4), hm('SWDO', 'windowState', 'window', 'CLOSED')]);
  const sw = registry.idFor('hm', 'S', 1, 'on');
  const temp = registry.idFor('hm', 'WTH', 1, 'actualTemperature');
  const win = registry.idFor('hm', 'SWDO', 1, 'windowState');
  const store = new RuleStore({ db, bus });
  const logged = [];
  bus.on('rule.logged', (e) => logged.push(e));
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const cal = new Calendar({ db });
  const routes = [createRulesRoutes({ store, registry, calendar: cal, variables: new Variables({ db, bus }), groups: new Groups({ db, registry }), notify: new Notify({ db }), runtime: new (require('../lib/rules/runtime').RulesRuntime)({ db, bus, registry, arbiter, store, calendar: new Calendar({ db }), variables: new Variables({ db, bus }), groups: new Groups({ db, registry }), notify: new Notify({ db }) }) })];
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, path, obj, raw) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d.startsWith('{') || d.startsWith('[') ? JSON.parse(d) : d }));
    });
    r.on('error', reject);
    r.end(raw !== undefined ? raw : obj === undefined ? undefined : JSON.stringify(obj));
  });

  const rule = {
    name: 'Test', enabled: false,
    triggers: [{ type: 'time', at: '06:30', days: [1, 2, 3, 4, 5] }],
    branches: [{ conditions: [
      { kind: 'device', entityId: temp, label: 'Thermostat', op: '<', value: '20', dp: { kind: 'number', unit: '°C' } },
      { kind: 'device', entityId: win, op: '=', value: 'CLOSED', dp: { kind: 'enum', options: ['OPEN', 'CLOSED'] } },
    ], actions: [{ type: 'switch', entityId: sw, on: true, label: 'Heizung' }, { type: 'message', text: 'x' }] }],
  };

  // --- CRUD round trip ---
  assert.deepStrictEqual((await call('GET', '/api/v1/rules')).body, []);
  const created = await call('POST', '/api/v1/rules', rule);
  assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  assert.ok(id);
  assert.strictEqual(created.body.schemaVersion, 2);
  assert.strictEqual((await call('GET', `/api/v1/rules/${id}`)).body.name, 'Test');
  assert.strictEqual((await call('GET', '/api/v1/rules')).body.length, 1);
  const put = await call('PUT', `/api/v1/rules/${id}`, { ...rule, name: 'Neu' });
  assert.strictEqual(put.status, 200);
  assert.strictEqual(put.body.id, id);
  assert.strictEqual((await call('GET', '/api/v1/rules')).body.length, 1, 'update, not duplicate');
  assert.strictEqual((await call('GET', `/api/v1/rules/${id}`)).body.name, 'Neu');
  const en = await call('POST', `/api/v1/rules/${id}/enabled`, { enabled: true });
  assert.strictEqual(en.body.enabled, true);
  assert.strictEqual(store.list()[0].enabled, true);
  assert.strictEqual((await call('POST', `/api/v1/rules/${id}/enabled`, { enabled: 'yes' })).status, 400);

  // once-fired state clears when a once trigger's date/at changes
  const onceRule = { ...rule, triggers: [{ type: 'time', mode: 'once', date: '2026-12-24', at: '18:00' }] };
  const oid = (await call('POST', '/api/v1/rules', onceRule)).body.id;
  store.markOnceFired(oid, 0);
  await call('PUT', `/api/v1/rules/${oid}`, { ...onceRule, name: 'same' });
  assert.ok(store.onceFiredKeys().has(`${oid}:0`), 'unchanged trigger keeps its fired state');
  await call('PUT', `/api/v1/rules/${oid}`, { ...onceRule, triggers: [{ ...onceRule.triggers[0], at: '19:00' }] });
  assert.ok(!store.onceFiredKeys().has(`${oid}:0`), 'changed at re-arms');

  // --- rules settings ---
  assert.strictEqual((await call('GET', '/api/v1/settings/rules')).body.catchUpMinutes, 15);
  assert.strictEqual((await call('PUT', '/api/v1/settings/rules', { catchUpMinutes: 5 })).body.catchUpMinutes, 5);
  assert.strictEqual((await call('PUT', '/api/v1/settings/rules', { catchUpMinutes: -1 })).status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/settings/rules', { logRetentionDays: 'x' })).status, 400);
  assert.strictEqual((await call('POST', '/api/v1/rules/nope/run')).status, 404);

  // --- error paths ---
  let bad = await call('POST', '/api/v1/rules', { ...rule, triggers: [{ type: 'event', entityId: 'nope' }] });
  assert.strictEqual(bad.status, 400);
  assert.strictEqual(bad.body.error, 'invalid rule');
  assert.strictEqual(bad.body.errors[0].path, 'triggers[0].entityId');
  assert.strictEqual((await call('POST', '/api/v1/rules', { ...rule, name: '' })).status, 400);
  assert.strictEqual((await call('POST', '/api/v1/rules', undefined, 'nonsense')).status, 400);
  assert.strictEqual((await call('PUT', `/api/v1/rules/${id}`, { ...rule, branches: [{ conditions: [], actions: [{ type: 'switch', entityId: temp, on: true }] }] })).status, 400, 'capability mismatch');
  assert.strictEqual((await call('GET', '/api/v1/rules/nope')).status, 404);
  assert.strictEqual((await call('PUT', '/api/v1/rules/nope', rule)).status, 404);
  assert.strictEqual((await call('DELETE', '/api/v1/rules/nope')).status, 404);
  assert.strictEqual((await call('POST', '/api/v1/rules/simulate', {})).status, 400);

  // --- validate and mock-fields for a draft (POST, nothing stored) ---
  const before = store.list().length;
  assert.deepStrictEqual((await call('POST', '/api/v1/rules/validate', rule)).body, { ok: true, errors: [] });
  const vb = (await call('POST', '/api/v1/rules/validate', { ...rule, name: '', triggers: [{ type: 'event', entityId: 'nope' }] })).body;
  assert.strictEqual(vb.ok, false);
  assert.deepStrictEqual(vb.errors.map((e) => e.path), ['name', 'triggers[0].entityId']);
  assert.strictEqual((await call('POST', '/api/v1/rules/validate', undefined, 'nonsense')).status, 400);
  assert.strictEqual((await call('GET', '/api/v1/rules/validate')).status, 404, 'POST only');
  const mfd = (await call('POST', '/api/v1/rules/mock-fields', { rule })).body;
  assert.deepStrictEqual(mfd.map((x) => x.key), [temp, win]);
  assert.strictEqual(mfd[0].value, 18.4, 'live value prefilled');
  assert.strictEqual((await call('POST', '/api/v1/rules/mock-fields', {})).status, 400);
  assert.strictEqual(store.list().length, before, 'nothing stored');

  // --- mock fields: live values and registry labels ---
  const mf = (await call('GET', `/api/v1/rules/${id}/mock-fields`)).body;
  assert.deepStrictEqual(mf.map((f) => f.key), [temp, win]);
  assert.strictEqual(mf[0].value, 18.4);
  assert.strictEqual(mf[0].label, 'Thermostat', 'rule label kept');
  assert.strictEqual(mf[1].label, 'Name SWDO', 'registry name fills the missing label');
  registry.entities.get(win).alias = 'Fenster';
  assert.strictEqual((await call('GET', `/api/v1/rules/${id}/mock-fields`)).body[1].label, 'Fenster');

  // --- simulate: the R simulator-test rule fires, and is denied ---
  const simIn = (values) => ({ rule: { ...rule, id }, input: { date: '2026-09-08', time: '06:30', values } });
  const fired = await call('POST', '/api/v1/rules/simulate', simIn({ [temp]: '18,4', [win]: 'CLOSED' }));
  assert.strictEqual(fired.status, 200);
  assert.strictEqual(fired.body.fired, true, JSON.stringify(fired.body.trace));
  assert.strictEqual(fired.body.branchIndex, 0);
  assert.strictEqual(fired.body.actions.length, 2);
  assert.strictEqual(fired.body.trace.filter((t) => t.verdict === 'SIM').length, 2);
  const denied = await call('POST', '/api/v1/rules/simulate', simIn({ [temp]: '22,4', [win]: 'OPEN' }));
  assert.strictEqual(denied.body.fired, false);
  assert.strictEqual(denied.body.triggered, true);
  const wrongDay = await call('POST', '/api/v1/rules/simulate', { ...simIn({}), input: { date: '2026-09-06', time: '06:30', values: {} } }); // Sunday
  assert.strictEqual(wrongDay.body.triggered, false);
  // keypress selection
  const kp = { rule: { name: 'K', triggers: [{ type: 'keypress', entityId: sw, events: ['KEY_PRESS_SHORT'] }], branches: [{ conditions: [], actions: [] }] },
    input: { keypress: { index: 0, channelEventType: 'KEY_PRESS_SHORT' } } };
  assert.strictEqual((await call('POST', '/api/v1/rules/simulate', kp)).body.fired, true);
  // dryrun log entries only for saved rules
  const log = (await call('GET', `/api/v1/rule-log?ruleId=${id}`)).body;
  assert.strictEqual(log.total, 3);
  assert.strictEqual(log.rows[0].verdict, 'dryrun');
  assert.ok(Array.isArray(log.rows[0].trace));
  assert.strictEqual(logged.length, 3, 'rule.logged emitted');
  assert.strictEqual((await call('GET', '/api/v1/rule-log?limit=1')).body.rows.length, 1);
  assert.strictEqual((await call('GET', '/api/v1/rule-log?ruleId=none')).body.total, 0);

  // --- delete cascades ---
  store.scheduleJob({ ruleId: oid, dueAt: 1, action: { type: 'wait' } });
  assert.strictEqual((await call('DELETE', `/api/v1/rules/${oid}`)).status, 200);
  assert.strictEqual(store.dueJobs(10).length, 0, 'pending jobs removed with the rule');
  assert.strictEqual((await call('GET', `/api/v1/rules/${oid}`)).status, 404);

  // --- issues on the list: {count, code} computed per request, never stored, nothing but count and code leaves the server ---
  {
    const list = async () => (await call('GET', '/api/v1/rules')).body;
    const issuesOf = async (rid) => (await list()).find((r) => r.id === rid).issues;
    const trig = [{ type: 'manual' }];
    const okRule = await call('POST', '/api/v1/rules', { ...rule, name: 'Fine' });
    const fine = (await list()).find((r) => r.id === okRule.body.id);
    assert.deepStrictEqual(fine.issues, { count: 0, code: '' });
    assert.deepStrictEqual(Object.keys(fine.issues).sort(), ['code', 'count']);
    const mk = (name, branches, extra = {}) => store.save({ name, enabled: false, schemaVersion: 2, triggers: trig, branches, ...extra }).id;
    const noDev = mk('NoDevice', [{ conditions: [], actions: [{ type: 'switch', on: true }] }]);
    assert.deepStrictEqual(await issuesOf(noDev), { count: 1, code: 'device' });
    const noVar = mk('NoVar', [{ conditions: [{ kind: 'variable', varId: 'no-such-var', op: '=', value: 1 }], actions: [] }]);
    assert.deepStrictEqual(await issuesOf(noVar), { count: 1, code: 'variable' });
    const three = mk('Three', [{ conditions: [], actions: [{ type: 'dim', entityId: sw, level: 500 }, { type: 'message', text: '' }, { type: 'switch', entityId: sw, on: 'maybe' }] }]);
    assert.deepStrictEqual(await issuesOf(three), { count: 3, code: 'open' });
    const note = (path) => ({ level: 'attention', path, message: 'check this', code: 'x', params: {} });
    const dup = mk('NoteOnError', [{ conditions: [], actions: [{ type: 'switch', on: true }] }], { importNotes: [note('branches[0].actions[0].entityId')] });
    assert.strictEqual((await issuesOf(dup)).count, 1, 'note on an already erroring row counts once');
    const glob = mk('GlobalNote', [{ conditions: [], actions: [{ type: 'message', text: 'x' }] }], { importNotes: [note('')] });
    assert.strictEqual((await issuesOf(glob)).count, 1, 'global note counts 1');
    const junk = mk('Junk', [{ conditions: [], actions: [{ type: 'message', text: 'x' }] }], { importNotes: ['str', null, 5, [], { level: 'attention' }, { level: 'attention', message: 7 }, ...Array.from({ length: 500 }, (_, i) => note(`branches[0].actions[${i}]`))] });
    assert.strictEqual((await issuesOf(junk)).count, 94, 'only the first 100 entries are read (6 of them are junk)');
    const leak = mk('Leak', [{ conditions: [], actions: [{ type: 'switch', entityId: 'leak-probe-id', on: true }] }]);
    const li = await issuesOf(leak);
    assert.deepStrictEqual(li, { count: 1, code: 'device' });
    assert.ok(!JSON.stringify(li).includes('leak-probe'));
    assert.ok(!('issues' in store.get(leak)), 'issues are never stored');
    assert.ok(!('issues' in (await call('GET', `/api/v1/rules/${leak}`)).body), 'single GET carries no issues');
    for (const rid of [noDev, noVar, three, dup, glob, junk, leak, okRule.body.id]) store.delete(rid);
  }

  { // saving a rule that a Shelly button could use to open a door warns (the runtime refuses it anyway)
    registry.sync('hm', [hm('B', 'keypress', 'button', null), hm('L', 'lockState', 'lock', 'LOCKED')]);
    registry.sync('shelly', [{ deviceId: 'SH', channelIndex: 0, field: 'keypress', capability: 'button', name: 'Wand', value: null }]);
    const warns = async (btn, target) => (await call('POST', '/api/v1/rules/describe', { rule: { name: 'T', triggers: [{ type: 'keypress', entityId: btn }],
      branches: [{ conditions: [], actions: [{ type: 'lock', entityId: registry.idFor('hm', 'L', 1, 'lockState'), targetLockState: target }] }] } })).body.warnings.map((w) => w.code);
    const sh = registry.idFor('shelly', 'SH', 0, 'keypress');
    assert.ok((await warns(sh, 'UNLOCKED')).includes('shellyKeyNoUnlock'));
    assert.ok(!(await warns(sh, 'LOCKED')).includes('shellyKeyNoUnlock'));
    assert.ok(!(await warns(registry.idFor('hm', 'B', 1, 'keypress'), 'UNLOCKED')).includes('shellyKeyNoUnlock'));
  }

  { // school checks / profile onHoliday.school warn while today's school-holiday data is missing
    const desc = async (rule) => (await call('POST', '/api/v1/rules/describe', { rule })).body.warnings.map((w) => w.code);
    const cond = (c) => ({ name: 'S', triggers: [{ type: 'time', at: '07:00' }], branches: [{ conditions: [c], actions: [] }] });
    const school = cond({ kind: 'holiday', check: 'notSchool' });
    const grouped = cond({ kind: 'group', conditions: [{ kind: 'holiday', check: 'schoolTomorrow' }] });
    const plain = cond({ kind: 'holiday', check: 'today' });
    cal.saveTimeProfile({ id: 'tp-s', name: 'TP', mode: 'daily', at: '07:00', onHoliday: { school: true, public: false } });
    cal.saveTimeProfile({ id: 'tp-p', name: 'TP2', mode: 'daily', at: '07:00', onHoliday: { school: false, public: true } });
    const viaProfile = (id) => ({ name: 'S', triggers: [{ type: 'time', profileId: id }], branches: [{ conditions: [], actions: [] }] });
    assert.ok((await desc(school)).includes('noSchoolData'), 'no rows: warns');
    assert.ok((await desc(grouped)).includes('noSchoolData'), 'group child counts');
    assert.ok((await desc(viaProfile('tp-s'))).includes('noSchoolData'), 'profile onHoliday.school counts');
    assert.ok(!(await desc(plain)).includes('noSchoolData'), 'public-holiday check: no warning');
    assert.ok(!(await desc(viaProfile('tp-p'))).includes('noSchoolData'), 'public-only profile: no warning');
    const y = new Date().getFullYear();
    cal.saveCalendarEvent({ id: 'sh1', name: 'Ferien', category: '', startDate: `${y - 1}-01-01`, endDate: `${y + 2}-12-31`, source: 'schoolHolidays' });
    assert.ok(!(await desc(school)).includes('noSchoolData'), 'data covers today: no warning');
    assert.ok(!(await desc(viaProfile('tp-s'))).includes('noSchoolData'));
  }

  server.close();
  console.log('rules-api-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
