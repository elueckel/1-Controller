'use strict';
// runDueJobs() against stub store/buildContext/runAction/evalCondition - no
// HCU, no server, same style as rules-engine-test.js.
const assert = require('node:assert');
const { runDueJobs } = require('../lib/rules/jobs');

function makeStore(jobs, rules) {
  const log = [];
  const deleted = [];
  const rescheduled = [];
  return {
    log, deleted, rescheduled,
    dueJobs(now) { return jobs.filter((j) => j.dueAt <= now); },
    get(id) { return rules[id] || null; },
    deleteJob(id) { deleted.push(id); jobs = jobs.filter((j) => j.id !== id); },
    rescheduleJob(id, newDueAt) { rescheduled.push({ id, newDueAt }); },
    append(entry) { log.push(entry); },
  };
}

const now = 1000000;

// (a) a plain due job with no recheck runs its action and gets deleted
{
  const jobs = [{ id: 'j1', ruleId: 'r1', dueAt: now - 1, action: { type: 'switch', on: false }, recheck: null }];
  const rules = { r1: { id: 'r1', name: 'Regel 1' } };
  const store = makeStore(jobs, rules);
  const ranActions = [];
  runDueJobs({
    store, now,
    buildContext: () => ({ fresh: true }),
    runAction: async (action, rule, ctx) => { ranActions.push({ action, rule, ctx }); return 'aus'; },
    evalCondition: () => { throw new Error('nicht erwartet'); },
  });
  assert.deepStrictEqual(store.deleted, ['j1'], 'Job wird geloescht');
  assert.strictEqual(ranActions.length, 1, 'Aktion wird ausgefuehrt');
  assert.strictEqual(ranActions[0].rule.id, 'r1');
}

// (b) a job with a recheck condition that still passes gets rescheduled
//     further out and does NOT run its action
{
  const jobs = [{ id: 'j2', ruleId: 'r1', dueAt: now - 1, action: { type: 'switch', on: false },
    recheck: { kind: 'device', extendMin: 7 } }];
  const rules = { r1: { id: 'r1', name: 'Regel 1' } };
  const store = makeStore(jobs, rules);
  let ranAction = false;
  runDueJobs({
    store, now,
    buildContext: () => ({ fresh: true }),
    runAction: async () => { ranAction = true; return 'x'; },
    evalCondition: () => ({ pass: true, fact: 'noch Bewegung' }),
  });
  assert.strictEqual(ranAction, false, 'Aktion laeuft nicht, solange die Nachpruefung noch zutrifft');
  assert.strictEqual(store.deleted.length, 0, 'Job bleibt bestehen');
  assert.strictEqual(store.rescheduled.length, 1);
  assert.strictEqual(store.rescheduled[0].id, 'j2');
  assert.strictEqual(store.rescheduled[0].newDueAt, now + 7 * 60000, 'um extendMin verlaengert');
  assert.ok(store.log.some((e) => e.verdict === 'info' && e.message === 'Ausstehende Aktion verlängert'));
}

// (c) a job with a recheck condition that now fails runs its action and gets deleted
{
  const jobs = [{ id: 'j3', ruleId: 'r1', dueAt: now - 1, action: { type: 'switch', on: false },
    recheck: { kind: 'device', extendMin: 5 } }];
  const rules = { r1: { id: 'r1', name: 'Regel 1' } };
  const store = makeStore(jobs, rules);
  let ranAction = false;
  runDueJobs({
    store, now,
    buildContext: () => ({ fresh: true }),
    runAction: async () => { ranAction = true; return 'aus'; },
    evalCondition: () => ({ pass: false, fact: 'keine Bewegung mehr' }),
  });
  assert.strictEqual(ranAction, true, 'Aktion laeuft, sobald die Nachpruefung nicht mehr zutrifft');
  assert.deepStrictEqual(store.deleted, ['j3']);
  assert.strictEqual(store.rescheduled.length, 0);
}

// (d) a job whose rule has meanwhile been deleted is silently dropped, not run
{
  const jobs = [{ id: 'j4', ruleId: 'gone', dueAt: now - 1, action: { type: 'switch', on: false }, recheck: null }];
  const store = makeStore(jobs, {});
  let ranAction = false;
  runDueJobs({
    store, now,
    buildContext: () => ({ fresh: true }),
    runAction: async () => { ranAction = true; return 'x'; },
    evalCondition: () => { throw new Error('nicht erwartet'); },
  });
  assert.strictEqual(ranAction, false, 'keine Aktion fuer eine geloeschte Regel');
  assert.deepStrictEqual(store.deleted, ['j4'], 'der verwaiste Job wird trotzdem aufgeraeumt');
  assert.strictEqual(store.log.length, 0, 'kein Logeintrag - weder gefeuert noch fehlgeschlagen');
}

// (e) a job not yet due is left alone
{
  const jobs = [{ id: 'j5', ruleId: 'r1', dueAt: now + 60000, action: { type: 'switch', on: false }, recheck: null }];
  const rules = { r1: { id: 'r1', name: 'Regel 1' } };
  const store = makeStore(jobs, rules);
  let ranAction = false;
  runDueJobs({
    store, now,
    buildContext: () => ({ fresh: true }),
    runAction: async () => { ranAction = true; return 'x'; },
    evalCondition: () => { throw new Error('nicht erwartet'); },
  });
  assert.strictEqual(ranAction, false, 'noch nicht faelliger Job laeuft nicht');
  assert.strictEqual(store.deleted.length, 0);
}

// (B3) re-trigger replaces the earlier pending off job for the same rule + target only
{
  const { openDb } = require('../lib/core/db');
  const { RuleStore } = require('../lib/rules/store');
  const { scheduleFollowUp } = require('../lib/rules/jobs');
  const st = new RuleStore({ db: openDb(':memory:'), now: () => 0 });
  const min = 60000;
  const act = (entityId) => ({ type: 'switch', entityId, on: true, onForMin: 5 });
  scheduleFollowUp(st, { id: 'r1' }, act('lamp'), 0);
  scheduleFollowUp(st, { id: 'r1' }, act('other'), 0);
  scheduleFollowUp(st, { id: 'r2' }, act('lamp'), 0);
  scheduleFollowUp(st, { id: 'r1' }, act('lamp'), 3 * min);
  const all = st.dueJobs(Infinity);
  const r1lamp = all.filter((j) => j.ruleId === 'r1' && j.action.entityId === 'lamp');
  assert.deepStrictEqual(r1lamp.map((j) => j.dueAt), [8 * min], 'only the later deadline remains');
  assert.strictEqual(st.dueJobs(5 * min).filter((j) => j.ruleId === 'r1' && j.action.entityId === 'lamp').length, 0, 'not switched off at t0+5');
  assert.strictEqual(all.length, 3, 'other target / other rule untouched');
  assert.ok(all.every((j) => j.action.on === false), 'follow-ups are switch-off only');
  // onForMin + recheck: still only one pair after a re-trigger
  scheduleFollowUp(st, { id: 'r3' }, { ...act('x'), recheck: { extendMin: 2 } }, 0);
  scheduleFollowUp(st, { id: 'r3' }, { ...act('x'), recheck: { extendMin: 2 } }, min);
  assert.strictEqual(st.dueJobs(Infinity).filter((j) => j.ruleId === 'r3').length, 2, 'no stacking of older pairs');
}

// (f) a due row that is not "switch off" is discarded, logged and never run (tampered or restored DB)
{
  const bad = [{ type: 'lock', entityId: 'l', targetLockState: 'UNLOCKED' }, { type: 'push', recipientType: 'user', recipientId: 'u' },
    { type: 'switch', entityId: 'x', on: true }, { type: 'switch', entityId: 'x', on: 'toggle' }];
  const jobs = bad.map((action, i) => ({ id: `f${i}`, ruleId: 'r1', dueAt: now - 1, action, recheck: null }));
  const store = makeStore(jobs, { r1: { id: 'r1', name: 'Regel 1' } });
  let ran = 0;
  runDueJobs({ store, now, buildContext: () => ({}), runAction: async () => { ran++; return ''; }, evalCondition: () => ({ pass: false }) });
  assert.strictEqual(ran, 0, 'none run');
  assert.deepStrictEqual(store.deleted, ['f0', 'f1', 'f2', 'f3'], 'all deleted');
  assert.strictEqual(store.log.filter((l) => l.verdict === 'error' && l.message === 'Geplante Aktion verworfen').length, 4);
}

// (g) a valid off job is rebuilt: planted fields do not reach the executor
{
  const jobs = [{ id: 'g1', ruleId: 'r1', dueAt: now - 1, action: { type: 'switch', on: false, entityId: 'x', groupId: 'grp', delayS: 5, onForMin: 3 }, recheck: null }];
  const store = makeStore(jobs, { r1: { id: 'r1', name: 'Regel 1' } });
  const seen = [];
  runDueJobs({ store, now, buildContext: () => ({}), runAction: async (a) => { seen.push(a); return 'aus'; }, evalCondition: () => ({ pass: false }) });
  assert.deepStrictEqual(seen, [{ type: 'switch', entityId: 'x', on: false }]);
}

// (E1/E3) group recheck and dim follow-ups, with the real store and the real condition evaluator
{
  const { openDb } = require('../lib/core/db');
  const { RuleStore } = require('../lib/rules/store');
  const { scheduleFollowUp } = require('../lib/rules/jobs');
  const { evalCondition } = require('../lib/rules/engine');
  const min = 60000;
  const st = new RuleStore({ db: openDb(':memory:'), now: () => 0 });
  const rule = { id: 'r1', name: 'Treppe' };
  st.get = (id) => (id === 'r1' ? rule : null);
  let values = { m1: false, m2: true };
  const group = { kind: 'group', extendMin: 3, conditions: [{ kind: 'device', entityId: 'm1', op: '=', value: 'true' }, { kind: 'device', entityId: 'm2', op: '=', value: 'true', combine: 'OR' }] };
  const ran = [];
  const tick = (t) => runDueJobs({ store: st, now: t, buildContext: () => ({ values, unreach: {} }), runAction: async (a) => { ran.push(a); return 'ok'; },
    evalCondition: (c, ctx, label) => evalCondition({ kind: 'device', ...c }, ctx, label) });
  scheduleFollowUp(st, rule, { type: 'switch', entityId: 'lamp', on: true, recheck: group }, 0);
  tick(2 * min); assert.strictEqual(ran.length, 0, 'not due');
  tick(3 * min); assert.strictEqual(ran.length, 0, 'one sensor still true: extended');
  assert.deepStrictEqual(st.dueJobs(Infinity).map((j) => j.dueAt), [6 * min], 'extended by extendMin');
  values = { m1: false, m2: false };
  tick(6 * min);
  assert.deepStrictEqual(ran, [{ type: 'switch', entityId: 'lamp', on: false }], 'both false: off');
  ran.length = 0;

  // dim: follow-up is a level-0 dim; onForMin + recheck stay two independent jobs; retrigger replaces them
  const dimAct = { type: 'dim', entityId: 'dl', level: 70, label: 'Flur', onForMin: 5, recheck: { extendMin: 2 } };
  scheduleFollowUp(st, rule, dimAct, 0);
  scheduleFollowUp(st, rule, dimAct, min);
  const jobs = st.dueJobs(Infinity);
  assert.strictEqual(jobs.length, 2, 'two independent jobs, no stacking');
  assert.ok(jobs.every((j) => j.action.type === 'dim' && j.action.level === 0 && j.action.entityId === 'dl'), 'level-0 dim follow-ups');
  assert.deepStrictEqual(jobs.map((j) => j.dueAt).sort((a, b) => a - b), [3 * min, 6 * min]);
  values = {};
  tick(6 * min + 1);
  assert.ok(ran.some((a) => a.type === 'dim' && a.level === 0 && a.entityId === 'dl' && a.label === 'Flur'), 'dimmer turned to 0');
  assert.ok(ran.every((a) => a.type === 'dim' && a.level === 0), 'only level-0 dims ran');
  // a dim row that is not level 0 (planted/restored) is discarded
  ran.length = 0;
  for (const level of [50, '0', undefined]) st.scheduleJob({ ruleId: 'r1', dueAt: 1, action: { type: 'dim', entityId: 'dl', level }, recheck: null });
  tick(10 * min);
  assert.strictEqual(ran.length, 0, 'non-zero dim follow-up never runs');
  assert.strictEqual(st.dueJobs(Infinity).length, 0, 'and is deleted');
  // restart survival: the rows live in the db, a fresh tick on the same store still runs them
  scheduleFollowUp(st, rule, { type: 'dim', entityId: 'dl', level: 70, onForMin: 1 }, 0);
  tick(min); assert.deepStrictEqual(ran, [{ type: 'dim', entityId: 'dl', level: 0 }]);
}

// (E3) runAction: a dim above 0 with onForMin schedules a level-0 follow-up; a dim to 0 and a failed send schedule none
(async () => {
  const { runAction } = require('../lib/rules/actions');
  const jobs = [];
  let status = 'confirmed';
  const deps = { arbiter: { command: async () => ({ status }) }, registry: { get: () => ({ name: 'x' }), getState: () => ({}) }, groups: { get: () => null }, store: { scheduleJob: (j) => jobs.push(j) }, now: () => 0 };
  await runAction({ type: 'dim', entityId: 'd', level: 60, onForMin: 2 }, { id: 'r' }, { values: {} }, deps);
  await runAction({ type: 'dim', entityId: 'd', level: 0, onForMin: 2 }, { id: 'r' }, { values: {} }, deps);
  status = 'skipped';
  await runAction({ type: 'dim', entityId: 'd', level: 60, onForMin: 2 }, { id: 'r' }, { values: {} }, deps);
  assert.deepStrictEqual(jobs.map((j) => [j.dueAt, j.action.type, j.action.level]), [[120000, 'dim', 0]]);
})();

// switch action on dimmer / colour lamps: on -> 1, off -> 0, toggle reads >0 as on; real switches keep booleans; onForMin follow-up is switch off -> level 0
(async () => {
  const { runAction } = require('../lib/rules/actions');
  const sent = [];
  const caps = { sw: 'switch', di: 'dimmer', co: 'colour' };
  const jobs = [];
  const deps = {
    arbiter: { command: async (c) => { sent.push([c.entityId, c.value]); return { status: 'confirmed' }; } },
    registry: { get: (id) => ({ name: id, capability: caps[id] }), getState: () => ({}) },
    groups: { get: () => null }, store: { scheduleJob: (j) => jobs.push(j) }, now: () => 0,
  };
  const run = (id, on, v, extra = {}) => runAction({ type: 'switch', entityId: id, on, ...extra }, { id: 'r' }, { values: { [id]: v } }, deps);
  await run('di', true); await run('di', false); await run('co', true); await run('co', false);
  await run('di', 'toggle', 0.4); await run('co', 'toggle', 0); await run('sw', true); await run('sw', 'toggle', true);
  assert.deepStrictEqual(sent, [['di', 1], ['di', 0], ['co', 1], ['co', 0], ['di', 0], ['co', 1], ['sw', true], ['sw', false]]);
  await run('di', true, undefined, { onForMin: 3 });
  assert.deepStrictEqual(jobs.map((j) => j.action), [{ type: 'switch', entityId: 'di', label: undefined, on: false }]);
  sent.length = 0;
  await runAction(jobs[0].action, { id: 'r' }, { values: {} }, deps);
  assert.deepStrictEqual(sent, [['di', 0]], 'the off follow-up dims to level 0');
})().then(() => console.log('jobs-test: switch on dimmer ok'));

// onForS: seconds follow-up, adds to onForMin, alone triggers the follow-up, a skipped on schedules nothing, runtime is woken
(async () => {
  const { openDb } = require('../lib/core/db');
  const { RuleStore } = require('../lib/rules/store');
  const { scheduleFollowUp } = require('../lib/rules/jobs');
  const { runAction } = require('../lib/rules/actions');
  const st = new RuleStore({ db: openDb(':memory:'), now: () => 0 });
  assert.strictEqual(scheduleFollowUp(st, { id: 'a' }, { type: 'switch', entityId: 'l', on: true, onForS: 30 }, 1000), 31000);
  scheduleFollowUp(st, { id: 'b' }, { type: 'switch', entityId: 'l', on: true, onForMin: 1, onForS: 30 }, 0);
  const due = (id) => st.dueJobs(Infinity).filter((j) => j.ruleId === id).map((j) => j.dueAt);
  assert.deepStrictEqual(due('a'), [31000]);
  assert.deepStrictEqual(due('b'), [90000]);
  const jobs = []; const woke = []; let status = 'confirmed';
  const deps = { arbiter: { command: async () => ({ status }) }, registry: { get: () => ({ name: 'x' }), getState: () => ({}) }, groups: { get: () => null }, store: { scheduleJob: (j) => jobs.push(j) }, now: () => 0, wakeAt: (ms) => woke.push(ms) };
  await runAction({ type: 'switch', entityId: 's', on: true, onForS: 30 }, { id: 'r' }, { values: {} }, deps);
  status = 'skipped';
  await runAction({ type: 'switch', entityId: 's', on: true, onForS: 30 }, { id: 'r' }, { values: {} }, deps);
  assert.deepStrictEqual(jobs.map((j) => j.dueAt), [30000], 'only the reached on schedules');
  assert.deepStrictEqual(woke, [30000], 'runtime woken for the due time');
})().then(() => console.log('jobs-test: onForS ok'));

console.log('jobs-test: alle Pruefungen bestanden');
