'use strict';
// Performance pass, group 1 (rules pass): every cache must give results identical to the uncached code
// and be dropped by its writer. Timings are printed, never asserted.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const astro = require('../lib/core/astro');
const { hhmm } = require('../lib/core/time');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const ms = (f, n) => { const t = process.hrtime.bigint(); for (let i = 0; i < n; i++) f(); return Number(process.hrtime.bigint() - t) / 1e6; };
const bench = (label, before, after, n = 300) => console.log(`  bench ${label}: ${(ms(before, n) / n).toFixed(3)} -> ${(ms(after, n) / n).toFixed(3)} ms/call`);

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  let t = Date.UTC(2026, 10, 21, 5, 30, 4);
  const registry = new Registry({ db, bus, now: () => t });
  registry.sync('hm', extractEntities(systemState()));

  // --- registry.list(): same order as the old sort, rebuilt after add/rename/room change
  const refList = () => {
    const rank = (e) => (e.room === 'No room' || e.room === '' ? 1 : 0);
    const label = (e) => e.alias || e.name;
    return [...registry.entities.values()].sort((a, b) => rank(a) - rank(b) || a.room.localeCompare(b.room) || label(a).localeCompare(label(b)));
  };
  assert.deepStrictEqual(registry.list().map((e) => e.id), refList().map((e) => e.id));
  const first = registry.list();
  first.pop(); first.reverse(); // a caller mutating its copy must not corrupt the cache
  assert.deepStrictEqual(registry.list().map((e) => e.id), refList().map((e) => e.id));
  const items = extractEntities(systemState());
  registry.sync('hm', [...items, { ...items[0], deviceId: 'NEW-1', name: 'Aaa new', room: 'Aaa room', capability: items[0].capability }]);
  assert.deepStrictEqual(registry.list().map((e) => e.id), refList().map((e) => e.id), 'add');
  assert.strictEqual(registry.list()[0].deviceId, 'NEW-1');
  registry.sync('hm', [...items, { ...items[0], deviceId: 'NEW-1', name: 'Aaa new', room: 'Zzz room' }]);
  assert.deepStrictEqual(registry.list().map((e) => e.id), refList().map((e) => e.id), 'room change');
  assert.notStrictEqual(registry.list()[0].deviceId, 'NEW-1');
  registry.sync('hm', items, { full: true }); // NEW-1 becomes absent: stays listed, present=false
  assert.strictEqual(registry.list().find((e) => e.deviceId === 'NEW-1').present, false);
  bench('registry.list', refList, () => registry.list());

  // --- store + calendar + variables caches
  const calendar = new Calendar({ db, now: () => t });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const store = new RuleStore({ db, bus, now: () => t });
  const deps = { registry, variables, groups, calendar, notify: { channels: () => [] } };
  const light = registry.list().find((e) => e.deviceId === 'LAMP' && e.field === 'on');
  const mk = (name, enabled = true) => {
    const v = validateRule({ enabled, name, triggers: [{ type: 'time', at: '06:30' }],
      branches: [{ conditions: [], actions: [{ type: 'switch', entityId: light.id, on: true, label: 'Lampe' }] }] }, deps);
    assert.ok(v.ok, JSON.stringify(v.errors));
    return store.save(v.rule);
  };
  const fresh = () => new RuleStore({ db, bus, now: () => t }); // uncached reference
  const same = (label) => assert.deepStrictEqual(store.cachedList(), fresh().list(), label);
  same('empty');
  const a = mk('A'); same('save');
  const b = mk('B', false); same('save 2');
  store.setEnabled(b.id, true); same('setEnabled');
  store.markFired(a.id, 12345); same('markFired');
  assert.strictEqual(store.cachedList().find((r) => r.id === a.id).lastFired, 12345);
  const edited = { ...store.get(a.id), name: 'A2' };
  store.save(edited); same('update');
  assert.notStrictEqual(store.cachedList(), store.list());
  store.markOnceFired(a.id, 0);
  assert.deepStrictEqual([...store.onceFiredKeys()], [`${a.id}:0`]);
  store.onceFiredKeys().add('x'); // copy: cache unharmed
  assert.deepStrictEqual([...store.onceFiredKeys()], [`${a.id}:0`]);
  store.clearOnceFired(a.id, 0);
  assert.strictEqual(store.onceFiredKeys().size, 0);
  store.markOnceFired(b.id, 1);
  store.delete(b.id); same('delete');
  assert.strictEqual(store.onceFiredKeys().size, 0, 'delete clears once_fired');
  bench('store.list', () => fresh().list(), () => store.cachedList());
  bench('store.onceFiredKeys', () => fresh().onceFiredKeys(), () => store.onceFiredKeys());

  const vref = () => { const o = {}; new Variables({ db, bus }).list().forEach((v) => { o[v.id] = v.value; }); return o; };
  assert.deepStrictEqual(variables.values(), vref());
  variables.save({ id: 'v1', name: 'V1', type: 'number', value: 3 }); assert.deepStrictEqual(variables.values(), vref());
  variables.setValue('v1', 7); assert.strictEqual(variables.values().v1, 7); assert.deepStrictEqual(variables.values(), vref());
  variables.values().v1 = 99; assert.strictEqual(variables.values().v1, 7, 'copy');
  variables.delete('v1'); assert.deepStrictEqual(variables.values(), vref());

  const cref = () => new Calendar({ db, now: () => t });
  const ctxOf = (c) => { c.setHome({ latitude: 50.5, longitude: 8.4, timeZoneId: 'Europe/Berlin' }); return c.context(t); };
  calendar.setHome({ latitude: 50.5, longitude: 8.4, timeZoneId: 'Europe/Berlin' });
  assert.deepStrictEqual(calendar.context(t), ctxOf(cref()));
  calendar.saveTimeProfile({ id: 'p1', name: 'P1', category: 'x', days: [1] });
  assert.deepStrictEqual(calendar.context(t), ctxOf(cref()), 'profile saved');
  assert.ok(calendar.context(t).timeProfiles.p1);
  calendar.saveTimeProfile({ id: 'p1', name: 'P1b', category: 'y', days: [2] });
  assert.strictEqual(calendar.context(t).timeProfiles.p1.name, 'P1b');
  calendar.saveCalendarEvent({ id: 'e1', name: 'E1', startDate: '2026-11-21', endDate: '2026-11-22' });
  assert.deepStrictEqual(calendar.context(t), ctxOf(cref()), 'event saved');
  calendar.saveCalendarEvent({ id: 'e2', name: 'E2', startDate: '2026-12-01', endDate: '2026-12-02', source: 'schoolHolidays' });
  calendar.deleteCalendarEventsBySource('schoolHolidays');
  assert.deepStrictEqual(Object.keys(calendar.context(t).calendarEvents), ['e1']);
  calendar.deleteCalendarEvent('e1'); calendar.deleteTimeProfile('p1');
  assert.deepStrictEqual(calendar.context(t), ctxOf(cref()), 'deleted');
  calendar.setSettings({ location: { source: 'manual', latitude: 10, longitude: 20 }, holidays: { region: 'DE-HE' } });
  assert.deepStrictEqual(calendar.settings(), cref().settings());
  assert.deepStrictEqual(calendar.location(), cref().location());
  assert.strictEqual(calendar.location().latitude, 10);
  assert.strictEqual(calendar.context(t).holidayRegion, 'DE-HE');
  calendar.settings().holidays.region = 'zzz'; assert.strictEqual(calendar.settings().holidays.region, 'DE-HE', 'copy');
  calendar.setHome({ latitude: 1, longitude: 2, timeZoneId: 'Asia/Tokyo' });
  assert.strictEqual(calendar.timeZone(), 'Asia/Tokyo'); // setHome drops the location cache
  calendar.setSettings({ location: { source: 'hcu' } });
  calendar.setHome({ latitude: 50.5, longitude: 8.4, timeZoneId: 'Europe/Berlin' });
  bench('calendar.context', () => ctxOf(cref()), () => calendar.context(t), 100);

  // --- Intl formatter cache: identical output, bad zone still throws
  const direct = (d, tz) => { const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d); return Number(p.find((x) => x.type === 'hour').value) * 60 + Number(p.find((x) => x.type === 'minute').value); };
  for (const tz of ['Europe/Berlin', 'Asia/Tokyo', 'America/New_York', 'UTC']) {
    for (let i = 0; i < 50; i++) {
      const d = new Date(Date.UTC(2026, 2, 28) + i * 3600e3 * 7.3); // spans the March DST change
      assert.strictEqual(astro.localMinutes(d, tz), direct(d, tz));
      assert.strictEqual(hhmm(d.getTime(), tz), new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).format(d));
      assert.strictEqual(astro.localWeekday(d, tz), ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(d)));
    }
  }
  assert.throws(() => astro.localMinutes(new Date(), 'Not/AZone'), RangeError);
  assert.throws(() => astro.localMinutes(new Date(), 'Not/AZone'), RangeError);
  bench('localMinutes', () => direct(new Date(t), 'Europe/Berlin'), () => astro.localMinutes(new Date(t), 'Europe/Berlin'), 2000);

  // --- buildContext: identical to the old registry.list() iteration
  const rt = new RulesRuntime({ db, bus, registry, arbiter: {}, calendar, variables, groups, notify: {}, store, now: () => t, sleep: async () => {} });
  const oldValues = () => {
    const values = {}; const unreach = {};
    for (const e of registry.list()) {
      const s = registry.getState(e.id); if (!s) continue;
      values[e.id] = s.value;
      for (const [k, v] of Object.entries(s.attrs || {})) values[`${e.id}.${k}`] = v;
      if (s.available === false) unreach[e.id] = true;
    }
    return { values, unreach };
  };
  const ctx = rt.buildContext(t);
  const old = oldValues();
  assert.deepStrictEqual(ctx.values, old.values);
  assert.deepStrictEqual(ctx.unreach, old.unreach);
  assert.ok(Object.keys(ctx.values).length > 10);

  // --- rules.lastEval throttle: <= 1 write per local minute, flush on stop, restart catch-up unchanged
  let writes = 0;
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql) => { const st = realPrepare(sql); if (/INTO settings/.test(sql)) { const run = st.run.bind(st); st.run = (...a) => { if (a[0] === 'rules.lastEval') writes++; return run(...a); }; } return st; };
  t = Date.UTC(2026, 10, 21, 5, 30, 4); // 06:30:04 Berlin
  rt.isReady = true;
  for (let i = 0; i < 30; i++) { t += 1000; await rt.evaluateAll(); } // 06:30:05 .. 06:30:34
  assert.strictEqual(writes, 1, 'one write for 30 passes in one minute');
  t = Date.UTC(2026, 10, 21, 5, 31, 2); await rt.evaluateAll();
  assert.strictEqual(writes, 2, 'next minute writes again');
  const stale = getSetting(db, 'rules.lastEval', null);
  assert.strictEqual(stale, t);
  t += 20000; await rt.evaluateAll(); assert.strictEqual(writes, 2);
  assert.strictEqual(getSetting(db, 'rules.lastEval', null), stale, 'persisted value is the stale one');
  rt.flush();
  assert.strictEqual(getSetting(db, 'rules.lastEval', null), t, 'flush persists the exact last evaluation');
  // crash (no flush) variant: the persisted minute equals the real last minute, so prevMinute after restart is identical
  t += 10000; await rt.evaluateAll();
  const lastReal = t;
  assert.strictEqual(astro.localMinutes(new Date(getSetting(db, 'rules.lastEval', null)), 'Europe/Berlin'), astro.localMinutes(new Date(lastReal), 'Europe/Berlin'));
  t += 5 * 60000; // restart inside the 15 min catch-up window
  const rt2 = new RulesRuntime({ db, bus, registry, arbiter: {}, calendar, variables, groups, notify: {}, store, now: () => t, sleep: async () => {} });
  await rt2.ready();
  assert.strictEqual(rt2.settings().catchUpMinutes, 15);
  assert.strictEqual(rt2.prevMinute, astro.localMinutes(new Date(t), 'Europe/Berlin'), 'after ready() the pass has advanced prevMinute');
  assert.ok(rt2.lastEvalMs === t);
  // the catch-up decision itself: persisted within 15 min -> gapOk; older -> not
  const p = rt2.settings().catchUpMinutes * 60000;
  assert.ok(t - getSetting(db, 'rules.lastEval', null) <= p + 60000);
  console.log('perf-rules: ok');
})().catch((e) => { console.error(e); process.exit(1); });
