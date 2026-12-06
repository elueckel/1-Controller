'use strict';
// Saved rule test cases + checkSimInput + simulate unavailable/hold. No network, no AI.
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
const { createRulesRoutes, createRuleTools } = require('../lib/web/rulesApi');
const { checkSimInput, mockFields } = require('../lib/rules/simulator');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const hm = (deviceId, field, capability, value) => ({ deviceId, channelIndex: 1, field, capability, name: `Name ${deviceId}`, value });
  registry.sync('hm', [hm('S', 'on', 'switch', false), hm('WTH', 'actualTemperature', 'temperature', 18.4)]);
  const sw = registry.idFor('hm', 'S', 1, 'on');
  const temp = registry.idFor('hm', 'WTH', 1, 'actualTemperature');
  const store = new RuleStore({ db, bus });
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const runtime = new (require('../lib/rules/runtime').RulesRuntime)({ db, bus, registry, arbiter, store, calendar, variables, groups, notify });
  const tools = createRuleTools({ store, registry, calendar, variables, groups, notify, runtime });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes: [createRulesRoutes({ store, registry, calendar, variables, groups, notify, runtime, tools })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, path, obj) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d.startsWith('{') || d.startsWith('[') ? JSON.parse(d) : d }));
    });
    r.on('error', reject);
    r.end(obj === undefined ? undefined : JSON.stringify(obj));
  });

  const rule = {
    name: 'Cold', enabled: false,
    triggers: [{ type: 'time', at: '06:30' }, { type: 'keypress', entityId: sw, label: 'Button' }, { type: 'webhook', name: 'go' }],
    branches: [{ conditions: [{ kind: 'device', entityId: temp, label: 'Temp', op: '<', value: '20', dp: { kind: 'number', unit: '°C' } }], actions: [{ type: 'switch', entityId: sw, on: true, label: 'Heizung' }] }],
  };
  const saved = (await call('POST', '/api/v1/rules', rule)).body;
  const id = saved.id;
  const T = `/api/v1/rules/${id}/tests`;
  const key = mockFields(saved)[0].key;
  const input = (t, time = '06:30', extra = {}) => ({ values: { [key]: t }, date: '2026-01-15', time, ...extra });

  // ---- checkSimInput: deny cases
  const bad = (i, o) => assert.ok(checkSimInput(i, saved, o).length > 0, JSON.stringify(i).slice(0, 80));
  assert.deepStrictEqual(checkSimInput(input(10), saved, { complete: true }), []);
  bad({ ...input(10), actions: [] });
  bad({ ...input(10), enable: true });
  bad({ values: { 'nope.x': 1 } });
  bad({ values: { [key]: { a: 1 } } });
  bad({ values: { [key]: [1] } });
  bad({ values: { [key]: 'x'.repeat(101) } });
  bad({ ...input(10), date: '2026-02-30' });
  bad({ ...input(10), date: '1999-01-01' });
  bad({ ...input(10), time: '25:00' });
  bad({ ...input(10), keypress: { index: 0, channelEventType: 'KEY_PRESS_SHORT' } }); // a time trigger
  bad({ ...input(10), keypress: { index: 1, channelEventType: 'KEY_PRESS_LONG_START' } }); // not a default event
  bad({ ...input(10), webhook: 'other' });
  bad({ ...input(10), unavailable: ['hm:not-read'] });
  bad({ ...input(10), hold: 'yes' });
  bad({ values: { [key]: 'x'.repeat(100) }, note: 'y'.repeat(5000) });
  bad({ date: '2026-01-15', time: '06:30' }, { complete: true }); // missing value
  bad({ values: { [key]: 1 }, time: '06:30' }, { complete: true }); // missing date
  assert.deepStrictEqual(checkSimInput({ ...input(10), keypress: { index: 1, channelEventType: 'KEY_PRESS_SHORT' }, webhook: 'go', unavailable: [temp], hold: true }, saved, { complete: true }), []);

  // ---- simulate: unavailable and hold, log flag
  const logCount = () => db.prepare('SELECT COUNT(*) AS n FROM rule_log').get().n;
  const un = tools.simulate({ rule: saved, input: input(10, '06:30', { unavailable: [temp] }) }, { log: false });
  assert.strictEqual(un.fired, false);
  assert.ok(un.trace.some((t) => t.verdict === 'DENIED' && /nicht erreichbar|unavailable|unreach/i.test(`${t.text} ${t.fact}`)), JSON.stringify(un.trace));
  const fire = tools.simulate({ rule: saved, input: input(10) }, { log: false });
  assert.strictEqual(fire.fired, true);
  assert.strictEqual(fire.held, false);
  assert.strictEqual(tools.simulate({ rule: saved, input: input(10, '06:30', { hold: true }) }, { log: false }).held, true);
  assert.strictEqual(logCount(), 0, 'log:false writes nothing');
  assert.strictEqual((await call('POST', '/api/v1/rules/simulate', { rule: saved, input: input(10) })).body.fired, true);
  assert.strictEqual(logCount(), 1, 'the /simulate route still logs a row for a saved rule');

  // ---- routes
  assert.strictEqual((await call('GET', '/api/v1/rules/nope/tests')).status, 404);
  assert.deepStrictEqual((await call('GET', T)).body, []);
  const add = await call('POST', T, { tests: [{ name: 'cold fires', input: input(10), expect: { fired: true, branchIndex: 0 } }, { name: 'warm does not', input: input(25), expect: { fired: false }, source: 'ai' }] });
  assert.strictEqual(add.status, 201);
  assert.strictEqual(add.body.length, 2);
  assert.strictEqual(add.body[1].source, 'ai');
  for (const t of [{ name: '', input: input(1), expect: { fired: true } }, { name: 'x', input: input(1), expect: { fired: 'yes' } }, { name: 'x', input: { ...input(1), junk: 1 }, expect: { fired: true } }, { name: 'x', input: { values: {} }, expect: { fired: true } }, { name: 'x', input: input(1), expect: { fired: true }, source: 'robot' }]) {
    const r = await call('POST', T, { tests: [t] });
    assert.strictEqual(r.status, 400, JSON.stringify(t));
    assert.ok(/^tests\[0\]/.test(r.body.errors[0].path));
  }
  assert.strictEqual((await call('POST', T, { tests: [] })).status, 400);
  assert.strictEqual((await call('PATCH', T, {})).status, 404); // unrouted method falls through
  const before = logCount();
  const run1 = (await call('POST', `${T}/run`, {})).body;
  assert.deepStrictEqual([run1.total, run1.passed], [2, 2]);
  assert.strictEqual(logCount(), before, 'a test run writes no log row');

  // the rule changes: the threshold moves below the first test value
  const edited = JSON.parse(JSON.stringify(saved));
  edited.branches[0].conditions[0].value = '5';
  assert.strictEqual((await call('PUT', `/api/v1/rules/${id}`, edited)).status, 200);
  const run2 = (await call('POST', `${T}/run`, {})).body;
  assert.strictEqual(run2.passed, 1);
  const failed = run2.results.find((r) => !r.pass);
  assert.strictEqual(failed.name, 'cold fires');
  assert.strictEqual(failed.actual.fired, false);
  assert.ok(failed.reason.length > 0);

  // a test that no longer matches the rule (field removed) fails with a reason
  const noField = JSON.parse(JSON.stringify(saved));
  noField.branches[0].conditions = [];
  await call('PUT', `/api/v1/rules/${id}`, noField);
  const run3 = (await call('POST', `${T}/run`, {})).body;
  assert.ok(run3.results.every((r) => !r.pass && /no longer matches the rule/.test(r.reason)), JSON.stringify(run3.results));

  // limits: 20 per rule
  await call('PUT', `/api/v1/rules/${id}`, saved);
  const many = (n) => ({ tests: Array.from({ length: n }, (_, i) => ({ name: `t${i}`, input: input(10), expect: { fired: true } })) });
  assert.strictEqual((await call('POST', T, many(10))).status, 201);
  assert.strictEqual((await call('POST', T, many(9))).status, 409); // 12 + 9 > 20, nothing stored
  assert.strictEqual(store.listTests(id).length, 12);
  assert.strictEqual((await call('POST', T, many(8))).status, 201); // exactly 20
  assert.strictEqual((await call('POST', T, many(1))).status, 409);

  // delete one, 404 for an unknown one, cascade on rule delete
  const first = store.listTests(id)[0].id;
  assert.deepStrictEqual((await call('DELETE', `${T}/${first}`)).body, { deleted: true });
  assert.strictEqual((await call('DELETE', `${T}/${first}`)).status, 404);
  assert.strictEqual(store.listTests(id).length, 19);
  assert.strictEqual((await call('DELETE', `/api/v1/rules/${id}`)).status, 200);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM rule_tests').get().n, 0);

  server.close();
  console.log('rule-tests: ok');
})().catch((e) => { console.error(e); process.exit(1); });
