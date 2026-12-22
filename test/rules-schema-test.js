'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { validateRule, ACTION_TYPES, SCHEMA_VERSION } = require('../lib/rules/schema');

const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus });
const hm = (deviceId, field, capability, value) => ({ deviceId, channelIndex: 1, field, capability, name: deviceId, value });
registry.sync('hm', [hm('S', 'on', 'switch', false), hm('SH', 'shutterLevel', 'shutter', 0), hm('D', 'dimLevel', 'dimmer', 0), hm('T', 'actualTemperature', 'temperature', 20), hm('H1', 'setPointTemperature', 'setpoint', 20), hm('T2', 'setPointTemperature', 'thermostatSetpoint', 20), hm('L', 'lockState', 'lock', 'LOCKED'), hm('C', 'dimLevel', 'colour', 0.5)]);
const id = (d, f) => registry.idFor('hm', d, 1, f);
const sw = id('S', 'on'); const sh = id('SH', 'shutterLevel'); const dim = id('D', 'dimLevel'); const temp = id('T', 'actualTemperature');
const variables = new Variables({ db, bus });
variables.save({ id: 'v1', name: 'V', type: 'number', value: '1' });
const groups = new Groups({ db, registry });
groups.save({ id: 'g-sw', name: 'Lichter', kind: 'switch', members: [sw] });
const calendar = new Calendar({ db });
const notify = new Notify({ db });
const deps = { registry, variables, groups, calendar, notify };

assert.deepStrictEqual(ACTION_TYPES, ['switch', 'dim', 'shutter', 'slats', 'variable', 'wait', 'message', 'push', 'email', 'heating', 'lock', 'color', 'colorTemperature', 'hueScene']);
const base = { name: 'R', triggers: [{ type: 'time', at: '06:30' }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: sw, on: true }] }] };
const check = (patch) => validateRule({ ...base, ...patch }, deps);
const paths = (r) => r.errors.map((e) => e.path);

const good = check({});
assert.strictEqual(good.ok, true, JSON.stringify(good.errors));
assert.strictEqual(good.rule.schemaVersion, SCHEMA_VERSION);
assert.strictEqual(good.rule.respectOverride, true);
assert.strictEqual(check({ branches: [{ conditions: [], actions: [{ type: 'switch', entityId: 'g-sw', on: false }] }] }).ok, true, 'group target');
assert.strictEqual(check({ branches: [{ conditions: [], actions: [{ type: 'switch', entityId: sw, on: 'toggle' }] }] }).ok, true, 'toggle is a valid switch value');
assert.strictEqual(check({ branches: [{ conditions: [], actions: [{ type: 'switch', entityId: sw, on: 'maybe' }] }] }).ok, false, 'other strings are not');

// unknown references
let r = check({ triggers: [{ type: 'event', entityId: 'nope', op: '>', to: '1' }] });
assert.deepStrictEqual(paths(r), ['triggers[0].entityId']);
r = check({ branches: [{ conditions: [{ kind: 'device', entityId: 'nope', op: '<', value: '1' }, { kind: 'variable', varId: 'zz', op: '=', value: '1' }], actions: [] }] });
assert.deepStrictEqual(paths(r), ['branches[0].conditions[0].entityId', 'branches[0].conditions[1].varId']);
assert.ok(paths(check({ triggers: [{ type: 'time', profileId: 'nope' }] })).includes('triggers[0].profileId'));
assert.ok(paths(check({ branches: [{ conditions: [{ kind: 'calendarEvent', eventId: 'nope' }], actions: [] }] })).includes('branches[0].conditions[0].eventId'));
assert.ok(paths(check({ branches: [{ conditions: [], actions: [{ type: 'push', recipientType: 'user', recipientId: 'nope', body: 'x' }] }] })).includes('branches[0].actions[0].recipientId'));
assert.ok(paths(check({ branches: [{ conditions: [], actions: [{ type: 'variable', varId: 'nope', value: '1' }] }] })).includes('branches[0].actions[0].varId'));
assert.ok(paths(check({ triggers: [{ type: 'event', entityId: temp, op: '>', to: '1', ref: { entityId: 'nope' } }] })).includes('triggers[0].ref.entityId'));

// capability mismatch
const act = (a) => paths(check({ branches: [{ conditions: [], actions: [a] }] }));
assert.deepStrictEqual(act({ type: 'switch', entityId: dim, on: true }), []);
// 'Schalten' also accepts dimmers and colour lamps (Hue); shutters, thermostats and locks stay refused
assert.deepStrictEqual(act({ type: 'switch', entityId: dim, on: 'toggle' }), []);
assert.deepStrictEqual(act({ type: 'switch', entityId: sh, on: true }), ['branches[0].actions[0].entityId']);
assert.deepStrictEqual(act({ type: 'switch', entityId: temp, on: true }), ['branches[0].actions[0].entityId']);
assert.deepStrictEqual(act({ type: 'dim', entityId: dim, level: 50 }), []);
assert.deepStrictEqual(act({ type: 'dim', entityId: sw, level: 50 }), ['branches[0].actions[0].entityId']);
assert.deepStrictEqual(act({ type: 'shutter', entityId: sh, level: 100, slatsLevel: 50 }), []);
assert.deepStrictEqual(act({ type: 'slats', entityId: sh, level: 50 }), []);
assert.deepStrictEqual(act({ type: 'slats', entityId: sw, level: 50 }), ['branches[0].actions[0].entityId']);
assert.deepStrictEqual(act({ type: 'shutter', entityId: 'g-sw', level: 50 }), ['branches[0].actions[0].entityId'], 'group kind must match');
const P0 = 'branches[0].actions[0].';
const heat = id('H1', 'setPointTemperature');
assert.deepStrictEqual(act({ type: 'heating', entityId: heat, setPoint: 21 }), []);
assert.deepStrictEqual(act({ type: 'heating', entityId: heat, setPoint: 40 }), [`${P0}setPoint`]);
assert.deepStrictEqual(act({ type: 'heating', entityId: id('T2', 'setPointTemperature'), setPoint: 21 }), [`${P0}entityId`], 'channel setpoint is read-only');
const lockE = id('L', 'lockState');
assert.deepStrictEqual(act({ type: 'lock', entityId: lockE, targetLockState: 'LOCKED' }), []);
assert.deepStrictEqual(act({ type: 'lock', entityId: lockE, targetLockState: 'OPEN' }), [`${P0}targetLockState`]);
const hueE = id('C', 'dimLevel');
assert.deepStrictEqual(act({ type: 'color', entityId: hueE, hue: 200, saturationLevel: 0.5, dimLevel: 50 }), []);
assert.deepStrictEqual(act({ type: 'color', entityId: hueE, hue: 400, saturationLevel: 2 }), [`${P0}hue`, `${P0}saturationLevel`]);
assert.deepStrictEqual(act({ type: 'colorTemperature', entityId: hueE, value: 2700 }), []);
assert.deepStrictEqual(act({ type: 'colorTemperature', entityId: hueE, value: 0, dimLevel: 101 }), [`${P0}value`, `${P0}dimLevel`]);
assert.deepStrictEqual(act({ type: 'teleport' }), ['branches[0].actions[0].type']);

// groups nest one level only
const grp = (conditions) => ({ kind: 'group', conditions });
const dev = { kind: 'device', entityId: temp, op: '<', value: '5' };
assert.strictEqual(check({ branches: [{ conditions: [grp([dev, { ...dev, combine: 'OR' }])], actions: [] }] }).ok, true);
r = check({ branches: [{ conditions: [grp([grp([dev])])], actions: [] }] });
assert.deepStrictEqual(paths(r), ['branches[0].conditions[0].conditions[0]']);

// time strings and ops
for (const bad of ['25:00', '6', 'sunrise+', 'noon', 'sunset--1']) {
  assert.ok(paths(check({ branches: [{ conditions: [{ kind: 'time', from: bad, to: '23:00' }], actions: [] }] })).includes('branches[0].conditions[0].from'), bad);
}
for (const ok of ['06:30', '6:30', 'sunrise', 'sunset-30', 'sunrise+15']) {
  assert.strictEqual(check({ branches: [{ conditions: [{ kind: 'time', from: ok, to: '23:00' }], actions: [] }] }).ok, true, ok);
}
assert.ok(paths(check({ triggers: [{ type: 'time', at: 'later' }] })).includes('triggers[0].at'));
assert.ok(paths(check({ branches: [{ conditions: [{ ...dev, op: '~' }], actions: [] }] })).includes('branches[0].conditions[0].op'));
assert.ok(paths(check({ name: ' ' })).includes('name'));

// legacy top-level conditions/actions become one branch
const legacy = validateRule({ name: 'Alt', triggers: [{ type: 'manual' }], conditions: [dev], actions: [{ type: 'wait', delayS: 5 }] }, deps);
assert.strictEqual(legacy.ok, true, JSON.stringify(legacy.errors));
assert.strictEqual(legacy.rule.branches.length, 1);
assert.deepStrictEqual(legacy.rule.branches[0].conditions, [dev]);
assert.ok(!('conditions' in legacy.rule) && !('actions' in legacy.rule));

// malformed shapes are rejected (more in rules-schema-fuzz-test)
assert.deepStrictEqual(paths(check({ branches: 'bad' })), ['branches'], 'branches must be a list, not silently legacy');
assert.deepStrictEqual(paths(check({ triggers: [] })), ['triggers'], 'a rule needs a trigger');
assert.strictEqual(check({ branches: [{ conditions: [], actions: [] }] }).warnings.length, 1, 'no actions is only a warning');
const omit = check({ triggers: [{ type: 'manual' }], branches: [{ actions: [{ type: 'switch', entityId: sw, on: true }] }] });
assert.ok(omit.ok, JSON.stringify(omit.errors)); assert.deepStrictEqual(omit.rule.branches[0].conditions, []);
const omitA = check({ branches: [{ conditions: [] }] });
assert.ok(omitA.ok && omitA.warnings.some((w) => w.message === 'rule has no actions') && omitA.rule.branches[0].actions.length === 0);
for (const bad of ['x', {}, 5]) { const r = check({ branches: [{ conditions: bad, actions: [] }] }); assert.ok(!r.ok && r.errors[0].path === 'branches[0].conditions', 'conditions ' + JSON.stringify(bad)); }
assert.deepStrictEqual(paths(check({ branches: [{ conditions: [], actions: [{ type: 'dim', entityId: dim, level: [50] }] }] })), ['branches[0].actions[0].level'], 'array is not a number');
assert.deepStrictEqual(paths(check({ name: 'x'.repeat(121) })), ['name']);

// unknown action keys are dropped, known ones survive
{
  const a = { type: 'switch', entityId: sw, on: true, label: 'L', delayS: 5, recheck: { kind: 'device', entityId: temp, op: '>', value: '1', extendMin: 2 }, groupId: 'g-sw', foo: 1 };
  const k = check({ branches: [{ conditions: [], actions: [a] }] });
  assert.ok(k.ok, JSON.stringify(k.errors));
  assert.deepStrictEqual(k.rule.branches[0].actions[0], { type: 'switch', label: 'L', delayS: 5, entityId: sw, on: true, recheck: a.recheck });
}
// delayS is capped at 24 h
for (const act of [{ type: 'wait', delayS: 86401 }, { type: 'switch', entityId: sw, on: true, delayS: 86401 }]) {
  assert.ok(paths(check({ branches: [{ conditions: [], actions: [act] }] })).includes('branches[0].actions[0].delayS'), act.type + ' over 24 h');
}
for (const act of [{ type: 'wait', delayS: 86400 }, { type: 'switch', entityId: sw, on: true, delayS: 86400 }]) assert.ok(check({ branches: [{ conditions: [], actions: [act] }] }).ok, act.type + ' at 24 h');
// a lock action never targets a group (the group is inserted by SQL: the API refuses to create one)
db.prepare('INSERT INTO entity_groups (id,name,kind,members) VALUES (?,?,?,?)').run('g-lock', 'Tueren', 'lock', JSON.stringify([id('L', 'lockState')]));
assert.deepStrictEqual(paths(check({ branches: [{ conditions: [], actions: [{ type: 'lock', entityId: 'g-lock', targetLockState: 'LOCKED' }] }] })), ['branches[0].actions[0].entityId']);

// E1/E2/E3: group recheck, keypress condition, dim follow-ups
{
  const dev = (e, extra) => ({ kind: 'device', entityId: e, op: '=', value: 'true', ...extra });
  const withRc = (a) => check({ branches: [{ conditions: [], actions: [a] }] });
  const grp = { kind: 'group', extendMin: 2, conditions: [dev(sw), dev(temp, { combine: 'OR' })] };
  for (const type of ['switch', 'dim']) {
    const base = type === 'switch' ? { type, entityId: sw, on: true } : { type, entityId: dim, level: 80 };
    const ok = withRc({ ...base, onForMin: 3, recheck: grp });
    assert.ok(ok.ok, type + ' ' + JSON.stringify(ok.errors));
    assert.deepStrictEqual(ok.rule.branches[0].actions[0].recheck, grp, type + ' group recheck kept');
    assert.ok(withRc({ ...base, recheck: { kind: 'device', entityId: sw, op: '=', value: 'true' } }).ok, type + ' device recheck');
    assert.deepStrictEqual(paths(withRc({ ...base, recheck: { ...grp, conditions: [] } })), ['branches[0].actions[0].recheck.conditions'], type + ' empty group');
    assert.deepStrictEqual(paths(withRc({ ...base, recheck: { kind: 'group' } })), ['branches[0].actions[0].recheck.conditions'], type + ' missing list');
    assert.ok(paths(withRc({ ...base, recheck: { ...grp, conditions: [{ kind: 'group', conditions: [] }] } })).includes('branches[0].actions[0].recheck.conditions[0]'), type + ' group in group');
    assert.ok(paths(withRc({ ...base, recheck: { ...grp, conditions: [dev('nope')] } })).includes('branches[0].actions[0].recheck.conditions[0].entityId'), type + ' unknown entity inside');
    assert.ok(paths(withRc({ ...base, onForMin: 0 })).includes('branches[0].actions[0].onForMin'), type + ' onForMin 0');
    assert.ok(paths(withRc({ ...base, recheck: 'x' })).includes('branches[0].actions[0].recheck'), type + ' recheck not an object');
  }
  // other action types still drop the keys
  const sh2 = withRc({ type: 'shutter', entityId: sh, level: 10, onForMin: 3 });
  assert.ok(sh2.ok && !('onForMin' in sh2.rule.branches[0].actions[0]), 'shutter drops onForMin');
  assert.ok(check({ branches: [{ conditions: [{ kind: 'keypress' }], actions: [{ type: 'switch', entityId: sw, on: true }] }] }).ok, 'keypress condition valid');
}

// onForS: seconds follow-up, additive to onForMin, switch and dim only
{
  const withRc = (a) => check({ branches: [{ conditions: [], actions: [a] }] });
  for (const type of ['switch', 'dim']) {
    const base = type === 'switch' ? { type, entityId: sw, on: true } : { type, entityId: dim, level: 80 };
    const r = withRc({ ...base, onForS: 30 });
    assert.ok(r.ok && r.rule.branches[0].actions[0].onForS === 30, type + ' onForS kept');
    assert.ok(withRc({ ...base, onForMin: 1, onForS: 30 }).ok, type + ' both');
    for (const bad of [0, -5, 'abc', 86401]) assert.ok(paths(withRc({ ...base, onForS: bad })).includes('branches[0].actions[0].onForS'), type + ' onForS ' + bad);
    assert.ok(paths(withRc({ ...base, onForMin: 1440, onForS: 1 })).includes('branches[0].actions[0].onForS'), type + ' total over a day');
  }
  const sh3 = withRc({ type: 'shutter', entityId: sh, level: 10, onForS: 3 });
  assert.ok(sh3.ok && !('onForS' in sh3.rule.branches[0].actions[0]), 'shutter drops onForS');
}

// seconds-only follow-up: onForMin 0 is fine when onForS > 0
{
  const withRc = (a) => check({ branches: [{ conditions: [], actions: [a] }] });
  const P = 'branches[0].actions[0].onForMin';
  for (const type of ['switch', 'dim']) {
    const base = type === 'switch' ? { type, entityId: sw, on: true } : { type, entityId: dim, level: 80 };
    assert.ok(withRc({ ...base, onForMin: 0, onForS: 5 }).ok, type + ' 0 min + 5 s');
    assert.ok(withRc({ ...base, onForS: 5 }).ok, type + ' seconds alone');
    assert.deepStrictEqual(paths(withRc({ ...base, onForMin: 0 })), [P], type + ' 0 min alone');
    assert.ok(paths(withRc({ ...base, onForMin: 0, onForS: 86401 })).includes('branches[0].actions[0].onForS'), type + ' sum over max');
  }
  const st = { scheduleJob(j) { this.j = j; } };
  assert.strictEqual(require('../lib/rules/jobs').scheduleFollowUp(st, { id: 'r' }, { type: 'switch', entityId: 'l', on: true, onForMin: 0, onForS: 5 }, 1000), 6000);
  assert.strictEqual(st.j.dueAt, 6000);
}

{ // push action: temporary flag (boolean only, kept on push, dropped elsewhere)
  const pu = notify.savePushUser({ id: 'ptmp', name: 'P', key: 'kk' });
  const rule = (a) => ({ ...base, branches: [{ conditions: [], actions: [{ type: 'push', recipientType: 'user', recipientId: pu.id, body: 'x', ...a }] }] });
  assert.strictEqual(check(rule({ temporary: true })).rule.branches[0].actions[0].temporary, true);
  const plain = check(rule({}));
  assert.ok(plain.ok && !('temporary' in plain.rule.branches[0].actions[0]), 'no key appears');
  assert.deepStrictEqual(check(rule({})).rule, plain.rule);
  for (const bad of ['true', 1, 'temporary']) assert.ok(paths(check(rule({ temporary: bad }))).includes('branches[0].actions[0].temporary'), String(bad));
  const sw2 = check({ branches: [{ conditions: [], actions: [{ type: 'switch', entityId: sw, on: true, temporary: true }] }] });
  assert.ok(!('temporary' in sw2.rule.branches[0].actions[0]), 'dropped on a switch');
}

{
  // school-holiday checks are known values of the holiday condition; anything else is refused
  const hc = (check) => validateRule({ name: 'H', triggers: [{ type: 'time', at: '07:00' }], branches: [{ conditions: [{ kind: 'holiday', check }], actions: [] }] }, {});
  for (const c of ['school', 'schoolTomorrow', 'notSchool', 'notSchoolTomorrow']) assert.ok(hc(c).ok, c);
  assert.ok(!hc('notschool').ok && !hc('schools').ok, 'unknown school check refused');
}

console.log('rules-schema-test: ok');
