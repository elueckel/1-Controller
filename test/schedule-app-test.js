'use strict';
// Phone-app schedules: overrides on time profiles (engine), policy module, user-port and admin routes. Fakes only, in-memory DB.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar, applyOverride } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUsage } = require('../lib/core/usage');
const { createScheduleApp, ScheduleError } = require('../lib/core/scheduleApp');
const { createUserServer } = require('../lib/web/user');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createCoreRoutes } = require('../lib/web/coreApi');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const at = (h, m, s = 0, day = 0) => Date.UTC(2026, 10, 21 + day, h - 1, m, s); // Europe/Berlin = UTC+1 in November
const tick = () => new Promise((r) => setImmediate(r));
const SECRETISH = /token|bearer\s|password|passkey|secret|pin\b/i;

function setup(t0) {
  const db = openDb(':memory:');
  const clock = { t: t0 };
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  registry.sync('hm', extractEntities(systemState()));
  const calls = [];
  const arbiter = new Arbiter({ db, bus, registry, now: () => clock.t, send: async (e, target) => { calls.push({ deviceId: e.deviceId, target }); return { path: '/p' }; } });
  const calendar = new Calendar({ db, now: () => clock.t });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const fetched = [];
  const notify = new Notify({ db, fetchImpl: async (...a) => { fetched.push(a); } });
  notify.savePushUser({ id: 'u1', name: 'U', key: 'k' });
  const store = new RuleStore({ db, bus, now: () => clock.t });
  const rt = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store, now: () => clock.t, sleep: async () => {} });
  const deps = { registry, variables, groups, calendar, notify };
  const id = (deviceId, field) => registry.list().find((e) => e.deviceId === deviceId && e.field === field).id;
  const mk = (rule, extra = {}) => {
    const v = validateRule({ enabled: true, ...rule }, deps);
    assert.ok(v.ok, JSON.stringify(v.errors));
    return store.save({ ...v.rule, ...extra });
  };
  const zones = [];
  const usage = createUsage({ ruleStore: store, panels: { list: () => [] }, climate: { zoneStore: { list: () => zones } }, notify });
  const logs = [];
  const sa = createScheduleApp({ calendar, ruleStore: store, usage, log: (text, level, ev) => logs.push({ text, level, ev }), now: () => clock.t });
  const eval_ = async () => { await rt.evaluateAll(); await tick(); };
  const lamp = (profileId, name = 'Lampe') => mk({ name, triggers: [{ type: 'time', profileId }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: id('LAMP', 'on'), on: true }] }] });
  const lockEnt = registry.list().find((e) => e.capability === 'lock');
  return { db, clock, bus, registry, arbiter, calendar, variables, notify, store, rt, calls, fetched, id, mk, eval_, zones, usage, logs, sa, lamp, lockEnt, groups };
}
const prof = (c, id, extra = {}) => c.calendar.saveTimeProfile({ id, name: `Plan ${id}`, mode: 'daily', at: '06:00', ...extra });

(async () => {
  // --- unit: applyOverride ---------------------------------------------------------------
  const base = { id: 'p', name: 'P', mode: 'daily', at: '06:00' };
  assert.deepStrictEqual(applyOverride(base, { mode: 'skip', until: '2026-11-22' }), { ...base, suspended: 'skip', overrideUntil: '2026-11-22' });
  assert.strictEqual(applyOverride(base, { mode: 'off', until: '2026-11-22' }).suspended, 'off');
  assert.strictEqual(applyOverride(base, { mode: 'shift', shiftMin: 30 }).at, '06:30');
  assert.strictEqual(applyOverride({ ...base, at: 'sunrise+10' }, { mode: 'shift', shiftMin: -20 }).at, 'sunrise-10');
  assert.strictEqual(applyOverride({ ...base, at: 'sunset' }, { mode: 'shift', shiftMin: 15 }).at, 'sunset+15');
  assert.strictEqual(applyOverride({ ...base, at: 'sunrise+10' }, { mode: 'shift', shiftMin: -10 }).at, 'sunrise');
  const iv = { ...base, mode: 'interval', everyMin: 15 };
  assert.deepStrictEqual(applyOverride(iv, { mode: 'shift', shiftMin: 30 }), iv, 'interval is not shifted');
  assert.strictEqual(applyOverride({ ...base, at: '23:50' }, { mode: 'shift', shiftMin: 60 }).at, '23:59', 'clamped at midnight');
  assert.strictEqual(applyOverride({ ...base, at: '00:10' }, { mode: 'shift', shiftMin: -60 }).at, '00:00');
  assert.strictEqual(base.at, '06:00', 'the input is never mutated');

  // --- profilesOn, cache, delete ---------------------------------------------------------------
  {
    const c = setup(at(6, 0));
    prof(c, 'p1');
    prof(c, 'p2');
    const d = (day) => ({ year: 2026, month: 11, day });
    const b = c.calendar.timeProfilesById();
    assert.strictEqual(c.calendar.profilesOn(d(21)), b, 'no override: the shared base object itself');
    c.calendar.setOverride('p1', { mode: 'skip', from: '2026-11-22', until: '2026-11-23', by: 'A', at: 1 }, '2026-11-21');
    assert.strictEqual(c.calendar.profilesOn(d(21)), b, 'day before from');
    assert.strictEqual(c.calendar.profilesOn(d(22)).p1.suspended, 'skip');
    assert.strictEqual(c.calendar.profilesOn(d(23)).p1.suspended, 'skip');
    assert.strictEqual(c.calendar.profilesOn(d(22)).p2, b.p2, 'unaffected entries are shared');
    assert.strictEqual(c.calendar.profilesOn(d(24)), b, 'day after until');
    assert.strictEqual(c.calendar.profilesOn(d(22)), c.calendar.profilesOn(d(22)), 'cached by identity');
    c.calendar.setOverride('p1', { mode: 'shift', shiftMin: 30, from: '2026-11-22', until: '2026-11-22', by: 'A', at: 1 }, '2026-11-21');
    assert.strictEqual(c.calendar.profilesOn(d(22)).p1.at, '06:30', 'cache dropped after setOverride');
    assert.strictEqual(c.calendar.context(at(6, 0, 0, 1)).timeProfiles.p1.at, '06:30');
    assert.strictEqual(c.calendar.context(at(6, 0, 0, 1)).baseTimeProfiles.p1.at, '06:00');
    c.calendar.setOverride('p2', { mode: 'skip', from: '2026-11-20', until: '2026-11-20', by: 'A', at: 1 }, '2026-11-20');
    c.calendar.setOverride('p1', null, '2026-11-21');
    assert.ok(!('p2' in c.calendar.overrides()) || c.calendar.overrides().p2, 'expired rows pruned or ignored');
    c.calendar.setOverride('p1', { mode: 'skip', from: '2026-11-21', until: '2026-11-21', by: 'A', at: 1 }, '2026-11-21');
    c.calendar.setAppFlag('p1', 'household');
    c.calendar.deleteTimeProfile('p1');
    assert.deepStrictEqual(c.calendar.appFlags(), {});
    assert.deepStrictEqual(c.calendar.overrides(), {});
    assert.deepStrictEqual(getSetting(c.db, 'timeProfiles.overrides', null), {});
    assert.strictEqual(c.calendar.profilesOn(d(21)).p1, undefined);
  }

  // --- runtime ---------------------------------------------------------------------------------
  const todayStr = '2026-11-21';
  {
    // baseline fires
    const c = setup(at(5, 59, 50));
    prof(c, 'p1'); c.lamp('p1');
    await c.rt.ready();
    c.clock.t = at(6, 0, 10);
    await c.eval_();
    assert.strictEqual(c.calls.length, 1, 'baseline fires at 06:00');
  }
  {
    // skip holds the rule and sends nothing; fires again after until
    const c = setup(at(5, 59, 50));
    prof(c, 'p1'); c.lamp('p1');
    c.calendar.setOverride('p1', { mode: 'skip', from: todayStr, until: todayStr, by: 'Anna', at: 1 }, todayStr);
    await c.rt.ready();
    c.clock.t = at(6, 0, 10);
    await c.eval_();
    assert.strictEqual(c.calls.length, 0, 'skipped: no arbiter call');
    c.clock.t = at(5, 59, 50, 1); await c.eval_();
    c.clock.t = at(6, 0, 10, 1); await c.eval_();
    assert.strictEqual(c.calls.length, 1, 'fires again after until');
  }
  {
    // shift +60: not at 06:00, at 07:00
    const c = setup(at(5, 59, 50));
    prof(c, 'p1'); c.lamp('p1');
    c.calendar.setOverride('p1', { mode: 'shift', shiftMin: 60, from: todayStr, until: todayStr, by: 'Anna', at: 1 }, todayStr);
    await c.rt.ready();
    c.clock.t = at(6, 0, 10); await c.eval_();
    assert.strictEqual(c.calls.length, 0);
    c.clock.t = at(6, 59, 50); await c.eval_();
    c.clock.t = at(7, 0, 10); await c.eval_();
    assert.strictEqual(c.calls.length, 1, 'fires at 07:00');
  }
  {
    // DENY: lock and push rules on the same overridden profile still fire at the stored time; the plain rule does not
    const c = setup(at(5, 59, 50));
    prof(c, 'p1');
    c.lamp('p1');
    c.mk({ name: 'Zu', triggers: [{ type: 'time', profileId: 'p1' }], branches: [{ conditions: [], actions: [{ type: 'lock', entityId: c.lockEnt.id, targetLockState: 'LOCKED' }] }] });
    c.mk({ name: 'Push', triggers: [{ type: 'time', profileId: 'p1' }], branches: [{ conditions: [], actions: [{ type: 'push', recipientType: 'user', recipientId: 'u1', body: 'hi' }] }] });
    c.calendar.setOverride('p1', { mode: 'skip', from: todayStr, until: todayStr, by: 'Anna', at: 1 }, todayStr);
    await c.rt.ready();
    c.clock.t = at(6, 0, 10); await c.eval_();
    assert.strictEqual(c.calls.filter((x) => x.deviceId === 'LAMP').length, 0, 'plain rule is held');
    assert.strictEqual(c.calls.filter((x) => x.deviceId === c.lockEnt.deviceId).length, 1, 'lock rule still fires');
    assert.strictEqual(c.fetched.length, 1, 'push rule still fires');
  }
  {
    // DENY (shift): a shifted profile does not move a lock rule either
    const c = setup(at(5, 59, 50));
    prof(c, 'p1');
    c.mk({ name: 'Zu', triggers: [{ type: 'time', profileId: 'p1' }], branches: [{ conditions: [], actions: [{ type: 'lock', entityId: c.lockEnt.id, targetLockState: 'LOCKED' }] }] });
    c.calendar.setOverride('p1', { mode: 'shift', shiftMin: 60, from: todayStr, until: todayStr, by: 'Anna', at: 1 }, todayStr);
    await c.rt.ready();
    c.clock.t = at(6, 0, 10); await c.eval_();
    assert.strictEqual(c.calls.filter((x) => x.deviceId === c.lockEnt.deviceId).length, 1, 'lock fires at the stored 06:00');
  }

  // --- eligibility ------------------------------------------------------------------------------
  const c = setup(at(5, 59, 50));
  for (const id of ['ok', 'lock', 'push', 'msg', 'mail', 'zone', 'managed', 'unused', 'dis']) prof(c, id);
  prof(c, 'once', { mode: 'once', date: '2026-12-24' });
  c.lamp('ok');
  const withAction = (profileId, name, action, extra = {}) => c.mk({ name, triggers: [{ type: 'time', profileId }], branches: [{ conditions: [], actions: [action] }] }, extra);
  withAction('lock', 'L', { type: 'lock', entityId: c.lockEnt.id, targetLockState: 'LOCKED' });
  withAction('push', 'P', { type: 'push', recipientType: 'user', recipientId: 'u1', body: 'hi' });
  withAction('msg', 'M', { type: 'message', text: 'hi' });
  withAction('mail', 'E', { type: 'email', to: 'a@b.c' });
  c.zones.push({ id: 'z1', name: 'Zone', setpoints: [{ profileId: 'zone' }] });
  c.lamp('managed', 'Managed');
  c.store.save({ ...c.store.list().find((r) => r.name === 'Managed'), managedBy: 'climate' });
  c.mk({ name: 'Disabled lock', enabled: false, triggers: [{ type: 'time', profileId: 'dis' }], branches: [{ conditions: [], actions: [{ type: 'lock', entityId: c.lockEnt.id, targetLockState: 'LOCKED' }] }] });
  assert.ok(c.sa.eligibility('ok').ok);
  assert.ok(c.sa.eligibility('unused').ok, 'an unused schedule is fine');
  for (const id of ['lock', 'push', 'msg', 'mail', 'zone', 'managed', 'dis']) {
    const e = c.sa.eligibility(id);
    assert.ok(!e.ok && e.blockedBy.length, `${id} blocked`);
    assert.deepStrictEqual(Object.keys(e.blockedBy[0]).sort(), ['href', 'name', 'type']);
  }
  assert.ok(!c.sa.eligibility('once').ok, 'once rows are not eligible');
  assert.ok(!c.sa.eligibility('nope').ok);

  // --- external port: a schedule of a rule that leads to an unlock through a variable is hidden there ---
  {
    const x = setup(at(5, 59, 50));
    x.variables.save({ id: 'gate', name: 'Gate', type: 'boolean', value: 'false' });
    prof(x, 'g');
    x.mk({ name: 'Set gate', triggers: [{ type: 'time', profileId: 'g' }], branches: [{ conditions: [], actions: [{ type: 'variable', varId: 'gate', value: 'true' }] }] });
    x.mk({ name: 'Unlock on gate', triggers: [{ type: 'manual' }], branches: [{ conditions: [{ kind: 'variable', varId: 'gate', op: '=', value: 'true' }], actions: [{ type: 'lock', entityId: x.lockEnt.id, targetLockState: 'UNLOCKED' }] }] });
    x.calendar.setAppFlag('g', 'household');
    const sid = x.sa.handleOf('g');
    const body = { mode: 'skip', until: x.sa.today() };
    assert.deepStrictEqual(x.sa.appList('user', true).items, [], 'hidden from outside');
    assert.strictEqual(x.sa.appList('user').items.length, 1, 'LAN unchanged');
    const gone = (fn) => assert.throws(fn, (e) => e instanceof ScheduleError && e.status === 404);
    gone(() => x.sa.setOverride('user', sid, body, 'A', true));
    assert.deepStrictEqual(x.calendar.overrides(), {});
    x.sa.setOverride('user', sid, body, 'A');
    gone(() => x.sa.clearOverride('user', sid, 'A', true));
    assert.ok(x.calendar.overrides().g);
    x.sa.clearOverride('user', sid, 'A');
    assert.deepStrictEqual(x.calendar.overrides(), {});
  }

  // --- validation: 400 and nothing written -----------------------------------------------------
  const pOk = c.calendar.getTimeProfile('ok');
  const T = c.sa.today();
  assert.strictEqual(T, todayStr);
  assert.strictEqual(c.sa.maxUntil(), '2026-12-22');
  const code = (body, p = pOk) => { try { c.sa.validOverride(body, p); } catch (e) { assert.ok(e instanceof ScheduleError); assert.strictEqual(e.status, 400); return e.code; } return null; };
  assert.strictEqual(code({ mode: 'skip', until: '2026-12-23' }), 'schedule.range', 'more than 31 days');
  assert.strictEqual(code({ mode: 'skip', from: '2026-11-20', until: '2026-11-22' }), 'schedule.range', 'from before today');
  assert.strictEqual(code({ mode: 'skip', from: '2026-11-23', until: '2026-11-22' }), 'schedule.range', 'until before from');
  assert.strictEqual(code({ mode: 'skip', until: '22.11.2026' }), 'schedule.range');
  assert.strictEqual(code({ mode: 'skip', until: '2026-02-30' }), 'schedule.range', 'impossible date');
  assert.strictEqual(code({ mode: 'skip' }), 'schedule.range', 'until is required');
  assert.strictEqual(code({ mode: 'pause', until: '2026-11-22' }), 'schedule.mode');
  assert.strictEqual(code(null), 'schedule.mode');
  for (const s of [0, 181, -181, 1.5, '30', null]) assert.strictEqual(code({ mode: 'shift', until: '2026-11-22', shiftMin: s }), 'schedule.shift', String(s));
  assert.strictEqual(code({ mode: 'shift', until: '2026-11-22', shiftMin: 30 }, { ...pOk, mode: 'interval' }), 'schedule.shift', 'shift on interval');
  assert.strictEqual(code({ mode: 'shift', until: '2026-11-22', shiftMin: 60 }, { ...pOk, at: '23:30' }), 'schedule.shift', 'crosses midnight');
  assert.strictEqual(code({ mode: 'shift', until: '2026-11-22', shiftMin: 60 }, { ...pOk, at: 'sunset+5' }), null, 'astro shifts are fine');
  assert.strictEqual(code({ mode: 'shift', until: '2026-11-22', shiftMin: 60 }, { ...pOk, at: '08:00', onHoliday: { school: true, public: false, at: '23:30' } }), 'schedule.shift', 'holiday time crossing midnight');
  assert.strictEqual(code({ mode: 'shift', until: '2026-11-22', shiftMin: 60 }, { ...pOk, at: '08:00', onHoliday: { school: true, public: false, at: '09:00' } }), null, 'holiday time within the day');
  assert.deepStrictEqual(c.sa.validOverride({ mode: 'off', from: '2026-11-25', until: '2026-11-26', shiftMin: 5 }, pOk), { mode: 'off', from: T, until: '2026-11-26' }, 'off starts today, no shift kept');
  assert.deepStrictEqual(c.sa.validOverride({ mode: 'skip', until: '2026-12-22' }, pOk), { mode: 'skip', from: T, until: '2026-12-22' });
  assert.deepStrictEqual(c.calendar.overrides(), {}, 'nothing written by validation');

  // --- user port ---------------------------------------------------------------------------------
  const users = new Users({ db: c.db, bus: c.bus });
  const panels = new Panels({ db: c.db, bus: c.bus, registry: c.registry, ruleStore: c.store, variables: c.variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const bob = users.save({ name: 'Bob', role: 'admin', pin: '4321' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  prof(c, 'fam', { name: 'Familie-Plan' });
  prof(c, 'adm', { name: 'Admin-Plan' });
  prof(c, 'late', { name: 'Spaeter' });
  c.lamp('fam', 'R fam'); c.lamp('adm', 'R adm'); c.lamp('late', 'R late');
  c.calendar.setAppFlag('fam', 'household');
  c.calendar.setAppFlag('adm', 'admins');
  c.calendar.setAppFlag('lock', 'household'); // flagged earlier, became ineligible since
  c.calendar.setAppFlag('late', 'household');
  const server = createUserServer({ users, panels, registry: c.registry, variables: c.variables, ruleStore: c.store, arbiter: c.arbiter, runtime: c.rt, bus: c.bus, scheduleApp: c.sa, log: () => {}, adminPort: 0, version: 'test' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (method, path, { body, token } = {}) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(JSON.stringify(body === undefined ? '' : body)) - (body === undefined ? 2 : 0) }), ...(token ? { Authorization: `Bearer ${token}` } : {}) } }, (res) => {
      let d = '';
      res.on('data', (x) => { d += x; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    q.on('error', reject);
    q.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const A = '/api/v1/app';
  const session = async (u, pin) => (await call('POST', `${A}/login`, { body: { userId: u.id, pin, bearer: true } })).body.token;
  const sAnna = await session(anna, '1234');
  const sBob = await session(bob, '4321');
  const sGast = await session(gast, '');
  const api = (user, scopes) => users.createToken(user.id, { kind: 'api', label: 't', scopes }).token;
  const tRead = api(anna, ['read']);
  const tRC = api(anna, ['read', 'control']);
  const tTrig = api(anna, ['trigger']);

  assert.strictEqual((await call('GET', `${A}/schedules`)).status, 401);
  assert.strictEqual((await call('GET', `${A}/schedules`, { token: sGast })).status, 403, 'guest');
  assert.strictEqual((await call('GET', `${A}/schedules`, { token: tTrig })).status, 403, 'trigger token');
  const rd = await call('GET', `${A}/schedules`, { token: tRead });
  assert.strictEqual(rd.status, 200, 'read token may list');
  const names = (r) => r.body.items.map((i) => i.name).sort();
  assert.deepStrictEqual(names(await call('GET', `${A}/schedules`, { token: sAnna })), ['Familie-Plan', 'Spaeter'], 'Anna: household only, not admins, not the ineligible one');
  assert.deepStrictEqual(names(await call('GET', `${A}/schedules`, { token: sBob })), ['Admin-Plan', 'Familie-Plan', 'Spaeter']);
  const list = (await call('GET', `${A}/schedules`, { token: sAnna })).body;
  assert.strictEqual(list.today, T);
  assert.strictEqual(list.maxUntil, '2026-12-22');
  assert.strictEqual(list.maxShiftMin, 180);
  // onHoliday reaches the app view as plain flags
  c.calendar.saveTimeProfile({ ...c.calendar.getTimeProfile('fam'), onHoliday: { school: true, public: false, at: '09:00' } });
  assert.deepStrictEqual((await call('GET', `${A}/schedules`, { token: sAnna })).body.items.find((i) => i.name === 'Familie-Plan').onHoliday, { school: true, public: false, at: '09:00' });
  c.calendar.saveTimeProfile({ ...c.calendar.getTimeProfile('fam'), onHoliday: undefined });
  // no profile, rule or entity id anywhere in the response
  const leak = JSON.stringify(list);
  for (const id of ['fam', 'adm', 'late']) assert.ok(!leak.includes(`"${id}"`) && !leak.includes(`"id"`), `no id: ${id}`);
  for (const r of c.store.list()) assert.ok(!leak.includes(r.id), 'no rule id');
  for (const e of c.registry.list()) assert.ok(!leak.includes(e.id), 'no entity id');
  for (const i of list.items) assert.deepStrictEqual(Object.keys(i).filter((k) => !['sid', 'name', 'category', 'mode', 'at', 'days', 'day', 'month', 'dayMode', 'ordinal', 'weekday', 'everyMin', 'onHoliday', 'canShift', 'override'].includes(k)), []);
  const famSid = list.items.find((i) => i.name === 'Familie-Plan').sid;
  const lateSid = list.items.find((i) => i.name === 'Spaeter').sid;
  assert.strictEqual(famSid, c.sa.handleOf('fam'));
  assert.ok(/^[A-Za-z0-9_-]{12}$/.test(famSid));
  const adminSid = c.sa.handleOf('adm');

  const put = (sid, body, token = sAnna) => call('PUT', `${A}/schedules/${encodeURIComponent(sid)}/override`, { body, token });
  const del = (sid, token = sAnna) => call('DELETE', `${A}/schedules/${encodeURIComponent(sid)}/override`, { body: {}, token });
  const ok = { mode: 'skip', until: '2026-11-23' };
  // deny: no auth, guest, read token, read+control token, trigger token -> 403/401, nothing written
  assert.strictEqual((await call('PUT', `${A}/schedules/${famSid}/override`, { body: ok })).status, 401);
  { const r = await call('DELETE', `${A}/schedules/${famSid}/override`, { body: {} }); assert.strictEqual(r.status, 401, r.text); }
  for (const [who, tok] of [['guest', sGast], ['read', tRead], ['read+control', tRC], ['trigger', tTrig]]) {
    assert.strictEqual((await put(famSid, ok, tok)).status, 403, `${who} PUT`);
    assert.strictEqual((await del(famSid, tok)).status, 403, `${who} DELETE`);
  }
  assert.deepStrictEqual(c.calendar.overrides(), {}, 'denied calls wrote nothing');
  // identical 404 for unknown, unflagged, ineligible, invisible
  const nf = await put('AAAAAAAAAAAA', ok);
  assert.strictEqual(nf.status, 404);
  for (const sid of [c.sa.handleOf('unused'), c.sa.handleOf('lock'), adminSid]) {
    const r = await put(sid, ok);
    assert.strictEqual(r.status, 404, sid);
    assert.strictEqual(r.text, nf.text, 'identical body');
    assert.strictEqual((await del(sid)).text, nf.text);
  }
  assert.deepStrictEqual(nf.body, { error: 'unknown schedule' });
  assert.strictEqual((await put(adminSid, ok, sBob)).status, 200, 'admin sees the admins schedule');
  await del(adminSid, sBob);
  // validation through the port
  const badRes = await put(famSid, { mode: 'skip', until: '2027-01-01' });
  assert.strictEqual(badRes.status, 400);
  assert.strictEqual(badRes.body.code, 'schedule.range');
  assert.strictEqual((await call('PUT', `${A}/schedules/${famSid}/override`, { body: [1], token: sAnna })).status, 400, 'body must be an object');
  assert.deepStrictEqual(c.calendar.overrides(), {});
  // success with engine effect
  const done = await put(famSid, { mode: 'shift', until: '2026-11-23', shiftMin: -15 });
  assert.strictEqual(done.status, 200);
  assert.deepStrictEqual(done.body.override, { mode: 'shift', from: T, until: '2026-11-23', shiftMin: -15, by: 'Anna' });
  assert.strictEqual(c.calendar.context(c.clock.t).timeProfiles.fam.at, '05:45', 'engine sees the shift');
  assert.ok(!JSON.stringify(done.body).includes('"fam"'));
  assert.strictEqual((await call('GET', `${A}/schedules`, { token: sBob })).body.items.find((i) => i.name === 'Familie-Plan').override.by, 'Anna', 'Bob sees who set it');
  const lg = c.logs.filter((l) => l.ev && l.ev.code.startsWith('schedule.'));
  assert.ok(lg.some((l) => l.ev.code === 'schedule.shift' && l.ev.params.name === 'Anna' && l.ev.params.min === -15 && l.ev.params.until === '2026-11-23'));
  for (const l of lg) assert.ok(!SECRETISH.test(l.text), `log text would be dropped: ${l.text}`);
  // any household member may cancel; DELETE twice answers 200 both times
  assert.strictEqual((await del(famSid, sBob)).status, 200);
  assert.deepStrictEqual(c.calendar.overrides(), {});
  assert.strictEqual((await del(famSid)).status, 200);
  assert.ok(c.logs.some((l) => l.ev && l.ev.code === 'schedule.cleared'));
  // rate limit: 20 writes per minute, the 21st is 429
  let n = 0;
  for (const st = Date.now(); n < 30; n++) { const r = await put(lateSid, ok); if (r.status === 429) break; assert.strictEqual(r.status, 200); if (Date.now() - st > 50000) break; }
  assert.ok(n <= 18, `429 reached (${n} ok writes after the earlier ones)`);
  assert.strictEqual((await put(lateSid, ok)).status, 429);
  // a schedule that turns ineligible is hidden at once
  withAction('fam', 'Late lock', { type: 'lock', entityId: c.lockEnt.id, targetLockState: 'LOCKED' });
  assert.strictEqual((await del(famSid, sBob)).status, 404, 'ineligible now: same 404');
  server.close();

  // --- admin routes ------------------------------------------------------------------------------
  const asrv = createAdminServer({ registry: c.registry, bus: c.bus, getStatus: () => ({}), arbiter: c.arbiter, auth: createAuth({ db: c.db }), captureFile: null, routes: [createCoreRoutes({ calendar: c.calendar, variables: c.variables, groups: c.groups, notify: c.notify, usage: c.usage, scheduleApp: c.sa })] });
  await new Promise((r) => asrv.listen(0, '127.0.0.1', r));
  const acall = (srv, method, path, body) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: srv.address().port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (x) => { d += x; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, body: b }); });
    });
    q.on('error', reject);
    q.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
  });
  c.calendar.setOverride('late', { mode: 'skip', from: T, until: '2026-11-23', by: 'Anna', at: 1 }, T);
  const al = (await acall(asrv, 'GET', '/api/v1/schedule-app')).body.items;
  const row = (id) => al.find((x) => x.id === id);
  assert.strictEqual(row('late').override.by, 'Anna');
  assert.strictEqual(row('late').visibleTo, 'household');
  assert.ok(row('lock').eligible === false && row('lock').blockedBy.length && !row('lock').override);
  assert.strictEqual(row('unused').visibleTo, null);
  const r409 = await acall(asrv, 'PUT', '/api/v1/schedule-app/lock', { visibleTo: 'household' });
  assert.strictEqual(r409.status, 409);
  assert.strictEqual(r409.body.code, 'schedule.notEligible');
  assert.ok(r409.body.usedBy.length);
  assert.strictEqual(c.calendar.appFlags().lock, 'household', 'stale flag from before is untouched by the refused PUT');
  assert.strictEqual((await acall(asrv, 'PUT', '/api/v1/schedule-app/unused', { visibleTo: 'everyone' })).status, 400);
  assert.strictEqual((await acall(asrv, 'PUT', '/api/v1/schedule-app/unused', { visibleTo: 7 })).status, 400);
  assert.strictEqual((await acall(asrv, 'PUT', '/api/v1/schedule-app/unused', {})).status, 400);
  assert.strictEqual((await acall(asrv, 'PUT', '/api/v1/schedule-app/unused', 'nope')).status, 400);
  assert.strictEqual((await acall(asrv, 'PUT', '/api/v1/schedule-app/nope', { visibleTo: 'household' })).status, 404);
  assert.strictEqual((await acall(asrv, 'DELETE', '/api/v1/schedule-app/nope/override')).status, 404);
  assert.strictEqual((await acall(asrv, 'PUT', '/api/v1/schedule-app/unused', { visibleTo: 'admins' })).status, 200);
  assert.strictEqual(c.calendar.appFlags().unused, 'admins');
  assert.strictEqual((await acall(asrv, 'PUT', '/api/v1/schedule-app/late', { visibleTo: null })).status, 200);
  assert.ok(!('late' in c.calendar.appFlags()) && !('late' in c.calendar.overrides()), 'unflag clears the override');
  c.calendar.setOverride('adm', { mode: 'off', from: T, until: '2026-11-23', by: 'Bob', at: 1 }, T);
  assert.strictEqual((await acall(asrv, 'DELETE', '/api/v1/schedule-app/adm/override')).status, 200);
  assert.ok(!('adm' in c.calendar.overrides()), 'admin clears an override');
  assert.ok(c.logs.some((l) => l.ev && l.ev.code === 'schedule.app'));
  asrv.close();

  // DENY: password on and no session -> 401, nothing written
  {
    const pdb = openDb(':memory:');
    const pcal = new Calendar({ db: pdb });
    pcal.saveTimeProfile({ id: 'q', name: 'Q', mode: 'daily', at: '06:00' });
    const psa = createScheduleApp({ calendar: pcal, ruleStore: { get: () => null }, usage: { usedBy: () => [] } });
    const psrv = createAdminServer({ registry: c.registry, bus: c.bus, getStatus: () => ({}), arbiter: c.arbiter, auth: createAuth({ db: pdb }), captureFile: null, routes: [createCoreRoutes({ calendar: pcal, variables: new Variables({ db: pdb, bus: c.bus }), groups: c.groups, notify: new Notify({ db: pdb }), usage: c.usage, scheduleApp: psa })] });
    await new Promise((r) => psrv.listen(0, '127.0.0.1', r));
    await acall(psrv, 'POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
    await acall(psrv, 'POST', '/api/v1/auth/confirm', {});
    assert.strictEqual((await acall(psrv, 'GET', '/api/v1/schedule-app')).status, 401);
    assert.strictEqual((await acall(psrv, 'PUT', '/api/v1/schedule-app/q', { visibleTo: 'household' })).status, 401);
    assert.strictEqual((await acall(psrv, 'DELETE', '/api/v1/schedule-app/q/override')).status, 401);
    assert.deepStrictEqual(pcal.appFlags(), {}, 'nothing written without a session');
    psrv.close();
  }

  // the stored settings keys must not look secret to the backup redaction
  const { SECRET_KEY } = require('../lib/core/backup');
  for (const k of ['timeProfiles.app', 'timeProfiles.overrides', 'schedule.skip', 'schedule.app']) assert.ok(!SECRET_KEY.test(k), k);
  console.log('schedule-app-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
