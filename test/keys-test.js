'use strict';
// /keys: pure helpers, KeyLog ring + statistics, rule-log hints, admin routes (incl. deny cases), learn module, backup redaction, catalogue.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { redactConfig } = require('../lib/core/backup');
const { keyLabel, keyUsers, usersIndex, logHint, keyWarnings, KeyLog } = require('../lib/rules/keys');
const { createKeysRoutes } = require('../lib/web/keysRoutes');
const i18n = require('../lib/core/i18n');

const root = path.join(__dirname, '..');
const SHORT = 'KEY_PRESS_SHORT';
const LONG = 'KEY_PRESS_LONG';

(async () => {
  // ---- A: pure helpers
  const rules = [
    { id: 'r1', name: 'Licht', enabled: true, triggers: [{ type: 'keypress', entityId: 'K1' }, { type: 'keypress', entityId: 'K1', events: [LONG] }] },
    { id: 'r2', name: 'Aus', enabled: false, managedBy: 'quick', triggers: [{ type: 'keypress', entityId: 'K1', events: [SHORT] }, { type: 'keypress', entityId: 'K2' }] },
    { id: 'r3', name: 'Zeit', enabled: true, triggers: [{ type: 'time', at: '06:00' }] },
  ];
  const areas = [{ id: 'a1', name: 'Garten', triggerIds: ['K3'] }];
  const u1 = keyUsers('K1', { rules, areas });
  assert.deepStrictEqual(u1.map((u) => u.id), ['r1', 'r2']);
  assert.deepStrictEqual(u1[0].events.sort(), ['KEY_PRESS_LONG', 'KEY_PRESS_LONG_STOP', 'KEY_PRESS_SHORT'].sort(), 'default events plus the second trigger are united');
  assert.deepStrictEqual([u1[1].enabled, u1[1].managed], [false, true]);
  assert.deepStrictEqual(keyUsers('K3', { rules, areas }), [{ kind: 'lighting', id: 'a1', name: 'Garten' }]);
  assert.deepStrictEqual(keyUsers('K9', { rules, areas }), []);
  const idx = usersIndex({ rules, areas });
  assert.deepStrictEqual([...idx.keys()].sort(), ['K1', 'K2', 'K3']);
  assert.strictEqual(logHint(u1, SHORT), '');
  assert.strictEqual(logHint(u1, 'KEY_PRESS_LONG_START'), 'otherEvent');
  assert.strictEqual(logHint(idx.get('K2'), SHORT), 'disabledOnly');
  assert.strictEqual(logHint([], SHORT), 'none');
  assert.strictEqual(logHint(idx.get('K3'), 'ANYTHING'), '', 'a lighting area listens');
  assert.strictEqual(keyLabel({ alias: 'Flur', name: 'X', connector: 'hm', channelIndex: 2 }), 'Flur');
  assert.strictEqual(keyLabel({ name: 'Taster', connector: 'hm', channelIndex: 2 }), 'Taster (Taste 2)');
  const codes = (o) => keyWarnings(o).map((w) => w.code);
  const rule = (events, enabled = true) => ({ kind: 'rule', id: 'x', name: 'R', enabled, events });
  assert.deepStrictEqual(codes({ users: [rule([SHORT])], seen: { ev: { [SHORT]: 1 } } }), [], 'all fine: no warning');
  assert.deepStrictEqual(codes({ users: [rule([SHORT])], seen: null, since: 5 }), ['never']);
  assert.deepStrictEqual(codes({ users: [rule([SHORT])], seen: { ev: { [LONG]: 1 } } }), ['noEvent']);
  assert.deepStrictEqual(codes({ users: [rule(['KEY_PRESS_LONG_START'])], seen: { ev: { KEY_PRESS_LONG_STOP: 1 } } }), ['noEvent'], 'longStart is dropped when noEvent applies');
  assert.deepStrictEqual(codes({ users: [rule([SHORT, 'KEY_PRESS_LONG_START'])], seen: { ev: { [SHORT]: 1, KEY_PRESS_LONG_STOP: 1 } } }), ['longStart']);
  assert.deepStrictEqual(codes({ users: [rule([LONG])], seen: { ev: { [LONG]: 1 } }, longPress: false }), ['shortOnly']);
  assert.deepStrictEqual(codes({ users: [], seen: { ev: {} } }), ['unused']);
  assert.deepStrictEqual(codes({ users: [rule([SHORT], false)], seen: null }), ['disabledOnly']);

  // ---- B: KeyLog
  const mkEnv = () => {
    const db = openDb(':memory:');
    const bus = new EventEmitter();
    const clock = { t: 1e12 };
    const registry = new Registry({ db, bus, now: () => clock.t });
    registry.sync('hm', [
      { deviceId: 'BTN', channelIndex: 1, field: 'keypress', capability: 'button', name: 'Wandtaster', room: 'Flur', value: null },
      { deviceId: 'BTN', channelIndex: 2, field: 'keypress', capability: 'button', name: 'Wandtaster', room: 'Flur', value: null },
      { deviceId: 'LAMP', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lampe', room: 'Flur', value: false },
    ]);
    const id = (d, ch, f) => registry.idFor('hm', d, ch, f);
    return { db, bus, clock, registry, id, btn1: id('BTN', 1, 'keypress'), btn2: id('BTN', 2, 'keypress'), lamp: id('LAMP', 1, 'on') };
  };
  let env = mkEnv();
  let log = new KeyLog({ db: env.db, bus: env.bus, registry: env.registry, now: () => env.clock.t });
  assert.ok(getSetting(env.db, 'keys.seen', null), 'since is written on first construction');
  const emitted = [];
  env.bus.on('key.pressed', (k) => emitted.push(k));
  env.bus.emit('device.event', { connector: 'hm', deviceId: 'BTN', channelIndex: 1, eventType: SHORT, entityId: env.btn1 });
  assert.strictEqual(emitted.length, 1);
  assert.deepStrictEqual([emitted[0].name, emitted[0].room, emitted[0].known], ['Wandtaster', 'Flur', true]);
  env.clock.t += 1000;
  env.bus.emit('device.event', { connector: 'hm', deviceId: 'BTN', channelIndex: 1, eventType: SHORT, entityId: env.btn1 });
  assert.strictEqual(log.recent().length, 1);
  assert.strictEqual(log.recent()[0].count, 2, 'same key and type within 2 s are merged');
  env.clock.t += 2000;
  env.bus.emit('device.event', { connector: 'hm', deviceId: 'BTN', channelIndex: 1, eventType: SHORT, entityId: env.btn1 });
  assert.strictEqual(log.recent().length, 2, 'after 2 s a new entry');
  assert.strictEqual(log.seen().keys[env.btn1].n, 3);
  for (const bad of ['short', 'KEY PRESS', '', 'X'.repeat(41), 5, null, undefined]) env.bus.emit('device.event', { connector: 'hm', deviceId: 'BTN', channelIndex: 1, eventType: bad, entityId: env.btn1 });
  assert.strictEqual(log.recent().length, 2, 'invalid event types are dropped');
  env.bus.emit('device.event', { connector: 'hm', deviceId: 'BTN', channelIndex: 1, eventType: SHORT, entityId: env.lamp });
  assert.strictEqual(log.seen().keys[env.lamp], undefined, 'a non-button entity is not counted');
  env.bus.emit('device.event', { connector: 'hm', deviceId: 'NEWDEV', channelIndex: 7, eventType: SHORT, entityId: null });
  const unk = log.recent()[0];
  assert.deepStrictEqual([unk.known, unk.entityId, unk.device, unk.channelIndex], [false, null, 'NEWDEV', 7]);
  assert.ok(!Object.keys(log.seen().keys).some((k) => k === 'null'), 'unknown channel is not in seen');
  env.bus.emit('device.event', { connector: 'hm', deviceId: 'BTN', channelIndex: 9, eventType: SHORT, entityId: null });
  assert.strictEqual(log.recent()[0].device, 'Wandtaster', 'unknown channel of a known device shows the device name');
  log.flush();
  const log2 = new KeyLog({ db: env.db, bus: new EventEmitter(), registry: env.registry, now: () => env.clock.t });
  assert.strictEqual(log2.seen().keys[env.btn1].n, 3, 'flush and reload');
  // ring limit
  env = mkEnv();
  log = new KeyLog({ db: env.db, bus: env.bus, registry: env.registry, now: () => env.clock.t });
  for (let i = 0; i < 150; i++) { env.clock.t += 5000; env.bus.emit('device.event', { connector: 'hm', deviceId: `D${i}`, channelIndex: 1, eventType: SHORT, entityId: null }); }
  assert.strictEqual(log.recent().length, 100);
  assert.strictEqual(log.recent()[99].device, 'D50', 'the oldest entries are gone');
  // 500 key limit
  const big = {};
  for (let i = 0; i < 500; i++) big[`k${i}`] = { last: i + 1, n: 1, ev: {} };
  setSetting(env.db, 'keys.seen', { since: 1, keys: big });
  const log3 = new KeyLog({ db: env.db, bus: env.bus, registry: env.registry, now: () => env.clock.t });
  env.bus.emit('device.event', { connector: 'hm', deviceId: 'BTN', channelIndex: 1, eventType: SHORT, entityId: env.btn1 });
  const ks = Object.keys(log3.seen().keys);
  assert.strictEqual(ks.length, 500);
  assert.ok(!ks.includes('k0') && ks.includes(env.btn1), 'the key with the oldest press is dropped');
  for (const t of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']) { env.clock.t += 5000; env.bus.emit('device.event', { connector: 'hm', deviceId: 'BTN', channelIndex: 1, eventType: `T_${t}`, entityId: env.btn1 }); }
  assert.strictEqual(Object.keys(log3.seen().keys[env.btn1].ev).length, 8, 'at most 8 event types per key');
  log3.stop();
  log.stop();

  // ---- C: rule log hints
  {
    const e = mkEnv();
    const calls = [];
    const arbiter = new Arbiter({ db: e.db, bus: e.bus, registry: e.registry, now: () => e.clock.t, send: async (ent, target) => { calls.push(target); return { path: '/p' }; } });
    const store = new RuleStore({ db: e.db, bus: e.bus, now: () => e.clock.t });
    let areasNow = [];
    const mkRt = (keyAreas) => new RulesRuntime({ db: e.db, bus: e.bus, registry: e.registry, arbiter, calendar: new Calendar({ db: e.db, now: () => e.clock.t }), variables: new Variables({ db: e.db, bus: e.bus }), groups: new Groups({ db: e.db, registry: e.registry }), notify: new Notify({ db: e.db, fetchImpl: async () => {} }), store, now: () => e.clock.t, sleep: async () => {}, keyAreas });
    const deps = { registry: e.registry, variables: new Variables({ db: e.db, bus: e.bus }), groups: new Groups({ db: e.db, registry: e.registry }), calendar: new Calendar({ db: e.db }), notify: new Notify({ db: e.db }) };
    const v = validateRule({ enabled: true, name: 'Taster', triggers: [{ type: 'keypress', entityId: e.btn1, events: [SHORT] }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: e.lamp, on: true }] }] }, deps);
    assert.ok(v.ok, JSON.stringify(v.errors));
    const saved = store.save(v.rule);
    const rt = mkRt(() => areasNow);
    rt.start();
    await rt.ready();
    const rows = () => store.queryLog({ limit: 100 }).rows.filter((r) => r.message.startsWith('Tastendruck'));
    const tick = () => new Promise((r) => setImmediate(r));
    e.bus.emit('device.event', { entityId: e.btn1, eventType: LONG });
    await tick();
    let row = rows()[0];
    assert.ok(row.message.includes('KEY_PRESS_LONG'));
    assert.ok(row.detail.includes('Wandtaster (Taste 1)') && row.detail.includes('Flur') && row.detail.includes('keine Regel hört auf KEY_PRESS_LONG') && row.detail.endsWith(e.btn1), row.detail);
    e.bus.emit('device.event', { entityId: e.btn2, eventType: SHORT });
    await tick();
    assert.ok(rows()[0].detail.includes('keine Regel hört auf diese Taste'), rows()[0].detail);
    store.setEnabled ? store.setEnabled(saved.id, false) : store.save({ ...saved, enabled: false });
    e.bus.emit('device.event', { entityId: e.btn1, eventType: SHORT });
    await tick();
    assert.ok(rows()[0].detail.includes('nur ausgeschaltete Regeln'), rows()[0].detail);
    areasNow = [{ id: 'a', name: 'G', triggerIds: [e.btn1] }];
    e.bus.emit('device.event', { entityId: e.btn1, eventType: SHORT });
    await tick();
    assert.ok(!rows()[0].detail.includes('keine Regel') && !rows()[0].detail.includes('nur ausgeschaltete'), 'a lighting area listens: no hint');
    rt.stop();
    // a throwing keyAreas: the detail falls back to the id and the rule still fires
    store.save({ ...saved, enabled: true });
    const rt2 = mkRt(() => { throw new Error('boom'); });
    rt2.start();
    await rt2.ready();
    e.bus.emit('device.event', { entityId: e.btn1, eventType: SHORT });
    await tick();
    await tick();
    assert.strictEqual(rows()[0].detail, e.btn1, 'fallback detail');
    assert.ok(calls.length >= 1, 'the rule fired anyway');
    rt2.stop();
    rt.stop();
  }

  // ---- D: admin HTTP
  const env2 = mkEnv();
  const ruleStore = new RuleStore({ db: env2.db, bus: env2.bus });
  const deps2 = { registry: env2.registry, variables: new Variables({ db: env2.db, bus: env2.bus }), groups: new Groups({ db: env2.db, registry: env2.registry }), calendar: new Calendar({ db: env2.db }), notify: new Notify({ db: env2.db }) };
  const vr = validateRule({ enabled: true, name: 'Flurlicht', triggers: [{ type: 'keypress', entityId: env2.btn1, events: [SHORT] }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: env2.lamp, on: true }] }] }, deps2);
  assert.ok(vr.ok, JSON.stringify(vr.errors));
  const sr = ruleStore.save(vr.rule);
  const keyLog = new KeyLog({ db: env2.db, bus: env2.bus, registry: env2.registry });
  const arbiter = new Arbiter({ db: env2.db, bus: env2.bus, registry: env2.registry, send: async () => { throw new Error('no device write expected'); } });
  const auth = createAuth({ db: env2.db });
  const server = createAdminServer({ registry: env2.registry, bus: env2.bus, getStatus: () => ({}), arbiter, auth, captureFile: null, ruleStore, routes: [createKeysRoutes({ keyLog, registry: env2.registry, ruleStore })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const req = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  const put = (id, body, headers = J) => req('PUT', `/api/v1/keys/${encodeURIComponent(id)}`, headers, typeof body === 'string' ? body : JSON.stringify(body));
  const page = await req('GET', '/keys');
  assert.strictEqual(page.status, 200);
  assert.ok(page.body.includes('/static/keys.mjs'));
  assert.strictEqual([...page.body.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>/g)].length, 0, 'no inline script');
  assert.ok(!/<label>/.test(page.body.split('<main')[1] || ''), 'no bare label rows');
  let api = JSON.parse((await req('GET', '/api/v1/keys')).body);
  assert.deepStrictEqual(api.keys.map((k) => k.channelIndex), [1, 2], 'only buttons, sorted by channel');
  const k1 = api.keys[0];
  assert.deepStrictEqual([k1.entityId, k1.room, k1.deviceName, k1.users.map((u) => u.id), k1.seen], [env2.btn1, 'Flur', 'Wandtaster', [sr.id], null]);
  assert.deepStrictEqual(k1.warnings.map((w) => w.code), ['never']);
  assert.deepStrictEqual(api.keys[1].warnings, []);
  let r = await put(env2.btn1, { name: 'Flur oben links', note: 'Bad hinter der Tür' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(env2.registry.get(env2.btn1).alias, 'Flur oben links');
  assert.strictEqual(keyLog.notes()[env2.btn1], 'Bad hinter der Tür');
  assert.strictEqual(JSON.parse(r.body).note, 'Bad hinter der Tür');
  r = await put(env2.btn1, { name: '' });
  assert.strictEqual(env2.registry.get(env2.btn1).alias, null, 'empty name resets');
  assert.strictEqual(keyLog.notes()[env2.btn1], 'Bad hinter der Tür', 'note untouched by a name-only PUT');
  await put(env2.btn1, { name: 'Fest', note: 'N' });
  const state = () => `${env2.registry.get(env2.btn1).alias}|${keyLog.notes()[env2.btn1]}`;
  const deny = async (what, res, status) => { assert.strictEqual(res.status, status, what); assert.strictEqual(state(), 'Fest|N', `${what}: unchanged`); };
  await deny('unknown field', await put(env2.btn1, { name: 'x', color: 'red' }), 400);
  await deny('61 chars', await put(env2.btn1, { name: 'x'.repeat(61) }), 400);
  await deny('note with newline', await put(env2.btn1, { name: 'x', note: 'a\nb' }), 400);
  await deny('note with RLO', await put(env2.btn1, { name: 'x', note: 'a‮b' }), 400);
  await deny('note 201 chars', await put(env2.btn1, { name: 'x', note: 'n'.repeat(201) }), 400);
  await deny('note number', await put(env2.btn1, { note: 5 }), 400);
  await deny('array', await put(env2.btn1, '[]'), 400);
  await deny('number body', await put(env2.btn1, '5'), 400);
  await deny('empty object', await put(env2.btn1, {}), 400);
  await deny('broken JSON', await put(env2.btn1, '{nope'), 400);
  await deny('unknown id', await put('nope', { name: 'x' }), 404);
  await deny('non-button entity', await put(env2.lamp, { name: 'x' }), 404);
  assert.strictEqual(env2.registry.get(env2.lamp).alias, null);
  await deny('bad % encoding', await req('PUT', '/api/v1/keys/%E0%A4%A', J, '{"name":"x"}'), 400);
  await deny('text/plain', await put(env2.btn1, { name: 'x' }, { 'Content-Type': 'text/plain' }), 415);
  await deny('body over 64 KB', await put(env2.btn1, { name: 'x', note: 'n'.repeat(70000) }), 413);
  await deny('evil host', await put(env2.btn1, { name: 'x' }, { ...J, Host: 'evil.example' }), 421);
  await deny('proxy header', await put(env2.btn1, { name: 'x' }, { ...J, 'X-Forwarded-For': '1.2.3.4' }), 403);
  assert.strictEqual(arbiter.history({ limit: 10 }).length, 0, 'no command was created');
  // SSE: a press arrives as "event: keypress"
  const sse = await new Promise((resolve, reject) => {
    const q = http.get({ host: '127.0.0.1', port, path: '/api/v1/events' }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; if (d.includes('event: keypress')) { q.destroy(); resolve(d); } });
      setTimeout(() => env2.bus.emit('device.event', { connector: 'hm', deviceId: 'BTN', channelIndex: 1, eventType: SHORT, entityId: env2.btn1 }), 100);
    });
    q.on('error', (e) => (e.code === 'ECONNRESET' ? null : reject(e)));
    setTimeout(() => reject(new Error('no keypress event')), 4000);
  });
  assert.ok(sse.includes('event: keypress'));
  api = JSON.parse((await req('GET', '/api/v1/keys')).body);
  assert.ok(api.keys[0].seen && api.keys[0].seen.n === 1 && api.recent.length === 1);
  // password on, no session: 401 for GET and PUT
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  await deny('password on, no session (PUT)', await put(env2.btn1, { name: 'x' }), 401);
  assert.strictEqual((await req('GET', '/api/v1/keys')).status, 401);
  server.close();
  keyLog.stop();

  // ---- E: the user port knows nothing about it
  for (const f of ['lib/web/userApi.js', 'lib/web/user.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!src.includes('/api/v1/keys') && !src.includes('key.pressed') && !/keys\.(seen|notes)/.test(src), `${f} must not touch /keys`);
  }

  // ---- F: learn module
  const { learnKey } = await import('../lib/web/admin-static/keys-learn.mjs');
  const mkEs = () => {
    const es = new EventTarget();
    es.readyState = 1;
    es.n = 0;
    const add = es.addEventListener.bind(es);
    const rem = es.removeEventListener.bind(es);
    es.addEventListener = (...a) => { es.n++; add(...a); };
    es.removeEventListener = (...a) => { es.n--; rem(...a); };
    es.press = (d) => es.dispatchEvent(new MessageEvent('keypress', { data: JSON.stringify(d) }));
    return es;
  };
  let es = mkEs();
  let l = learnKey(es, { ms: 2000, settleMs: 20 });
  es.press({ entityId: 'E1', name: 'Taste', room: 'Flur' });
  assert.deepStrictEqual(await l.promise, { ok: true, entityId: 'E1', name: 'Taste', room: 'Flur' });
  assert.strictEqual(es.n, 0, 'listeners removed (ok)');
  es = mkEs(); l = learnKey(es, { ms: 2000, settleMs: 100 });
  es.press({ entityId: 'E1', name: 'A' }); es.press({ entityId: 'E2', name: 'B' });
  let res = await l.promise;
  assert.deepStrictEqual([res.ok, res.code, res.names], [false, 'multiple', ['A', 'B']]);
  assert.strictEqual(es.n, 0);
  es = mkEs(); l = learnKey(es, { ms: 2000, settleMs: 20 });
  es.press({ entityId: null, device: 'DEV', channelIndex: 3 });
  res = await l.promise;
  assert.deepStrictEqual([res.code, res.device, res.channel], ['unknown', 'DEV', 3]);
  es = mkEs(); l = learnKey(es, { ms: 30, settleMs: 20 });
  assert.strictEqual((await l.promise).code, 'timeout');
  assert.strictEqual(es.n, 0);
  es = mkEs(); l = learnKey(es, { ms: 2000 });
  l.cancel();
  assert.strictEqual((await l.promise).code, 'cancelled');
  assert.strictEqual(es.n, 0);
  es = mkEs(); l = learnKey(es, { ms: 2000 });
  es.readyState = 2; es.dispatchEvent(new Event('error'));
  assert.strictEqual((await l.promise).code, 'offline');
  assert.strictEqual(es.n, 0);

  // ---- G: backup redaction leaves the keys rows alone
  const rdb = openDb(':memory:');
  setSetting(rdb, 'keys.seen', { since: 1, keys: { '11111111-2222-3333-4444-555555555555': { last: 5, n: 2, ev: { [SHORT]: 5 } } } });
  setSetting(rdb, 'keys.notes', { '11111111-2222-3333-4444-555555555555': 'Notiz' });
  const before = [getSetting(rdb, 'keys.seen'), getSetting(rdb, 'keys.notes')];
  const hits = redactConfig(rdb.db || rdb);
  assert.ok(!JSON.stringify(hits).includes('keys.'), 'no redaction hit on keys.*');
  assert.deepStrictEqual([getSetting(rdb, 'keys.seen'), getSetting(rdb, 'keys.notes')], before);

  { // a Shelly button is a known key like any other
    const e = mkEnv();
    e.registry.sync('shelly', [{ deviceId: 'SH', channelIndex: 0, field: 'keypress', capability: 'button', name: 'Wand input 1', value: null }]);
    const sid = e.registry.idFor('shelly', 'SH', 0, 'keypress');
    const l = new KeyLog({ db: e.db, bus: e.bus, registry: e.registry, now: () => e.clock.t });
    e.bus.emit('device.event', { connector: 'shelly', deviceId: 'SH', channelIndex: 0, eventType: 'KEY_PRESS_LONG_START', entityId: sid });
    assert.deepStrictEqual([l.recent()[0].known, l.recent()[0].entityId, l.recent()[0].connector], [true, sid, 'shelly']);
    assert.ok(l.seen().keys[sid]);
    l.stop();
  }

  // ---- H: catalogue
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  const keysOf = Object.keys(cats.de).filter((k) => k.startsWith('keys.') || k === 'nav.automation.keys');
  assert.ok(keysOf.length > 40);
  for (const k of keysOf) {
    assert.ok(typeof cats.en[k] === 'string' && cats.en[k], `en ${k} missing`);
    assert.notStrictEqual(cats.de[k], cats.en[k], `${k}: de equals en`);
  }
  for (const k of Object.keys(cats.en).filter((k) => k.startsWith('keys.'))) assert.ok(cats.de[k], `de ${k} missing`);

  console.log('keys-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
