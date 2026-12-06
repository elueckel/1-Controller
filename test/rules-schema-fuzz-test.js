'use strict';
// validateRule must never throw and must reject malformed shapes with a sensible path, whatever it is fed.
const assert = require('node:assert');
const { validateRule } = require('../lib/rules/schema');

const deps = {
  registry: { get: (id) => ({ sw: { capability: 'switch' }, dim: { capability: 'dimmer' }, sh: { capability: 'shutter' }, t: { capability: 'temperature' }, h: { capability: 'setpoint' }, l: { capability: 'lock' }, c: { capability: 'colour' } })[id] },
  variables: { get: (id) => (id === 'v1' ? { id } : undefined) },
  groups: { get: () => undefined },
  calendar: { getTimeProfile: (id) => (id === 'tp' ? {} : undefined), getCalendarEvent: (id) => (id === 'ev' ? {} : undefined) },
  notify: { getPushUser: (id) => (id === 'u1' ? {} : undefined), getPushGroup: () => undefined },
};
const goodTrigger = { type: 'time', at: '06:30' };
const goodAction = { type: 'switch', entityId: 'sw', on: true };
const base = { name: 'R', triggers: [goodTrigger], branches: [{ conditions: [], actions: [goodAction] }] };
const rule = (patch) => ({ ...base, ...patch });
const withTrigger = (t) => rule({ triggers: [t] });
const withCond = (c) => rule({ branches: [{ conditions: [c], actions: [goodAction] }] });
const withAction = (a) => rule({ branches: [{ conditions: [], actions: [a] }] });
const deep = (n, leaf) => { let o = leaf; for (let i = 0; i < n; i++) o = { kind: 'group', conditions: [o] }; return o; };
const nest = (n) => { let a = []; for (let i = 0; i < n; i++) a = [a]; return a; };
const big = (n, x) => Array.from({ length: n }, () => x);
const HUGE = 'x'.repeat(1e6);

const cases = []; // { label, input, path?: the first error must be at/below this path }
const add = (label, input, path) => cases.push({ label, input, path });

// roots
for (const [l, v] of [['null', null], ['undefined', undefined], ['array', []], ['string', 'str'], ['number', 7], ['NaN', NaN], ['boolean', true], ['nested array', nest(50)]]) add(`root ${l}`, v, '');
add('root missing everything', {}, 'name');
add('legacy branches:"bad"', { name: 'R', triggers: [], branches: 'bad' }, 'branches');

// top-level fields of the wrong type
const WRONG = [['string', 'bad'], ['object', {}], ['number', 5], ['null', null], ['nested array', nest(5)], ['array of numbers', [1, 2]], ['array of strings', ['a']], ['array of null', [null]], ['array of arrays', [[], []]], ['deep object', JSON.parse(`${'{"a":'.repeat(50)}1${'}'.repeat(50)}`)]];
for (const [l, v] of WRONG) {
  if (!Array.isArray(v)) add(`triggers ${l}`, rule({ triggers: v }), 'triggers');
  if (!Array.isArray(v) || !v.length) add(`branches ${l}`, rule({ branches: v }), 'branches');
  else add(`branches ${l}`, rule({ branches: v }), 'branches[0]');
  add(`triggers items ${l}`, rule({ triggers: [v] }), 'triggers[0]');
  add(`branch.conditions ${l}`, rule({ branches: [{ conditions: v, actions: [goodAction] }] }), 'branches[0].conditions');
  add(`branch.actions ${l}`, rule({ branches: [{ conditions: [], actions: v }] }), 'branches[0].actions');
  add(`condition item ${l}`, withCond(v), 'branches[0].conditions[0]');
  add(`action item ${l}`, withAction(v), 'branches[0].actions[0]');
  if (typeof v !== 'string') add(`name ${l}`, rule({ name: v }), 'name');
  if (v !== null && typeof v !== 'string') add(`id ${l}`, rule({ id: v }), 'id');
  if (v !== null) add(`legacy top-level conditions ${l}`, { name: 'R', triggers: [goodTrigger], conditions: v, actions: [goodAction] }, 'branches[0].conditions');
}
add('empty triggers', rule({ triggers: [] }), 'triggers');
add('legacy empty branches + bad actions', { name: 'R', triggers: [goodTrigger], branches: [], actions: 'x' }, 'branches[0].actions');
add('empty name', rule({ name: '  ' }), 'name');
add('cooldown negative', rule({ cooldownSeconds: -1 }), 'cooldownSeconds');
add('cooldown Infinity', rule({ cooldownSeconds: Infinity }), 'cooldownSeconds');
add('cooldown array', rule({ cooldownSeconds: [5] }), 'cooldownSeconds');
add('note not text', rule({ note: 5 }), 'note');

// per-field wrong values: [builder, field, template, bad values, path]
const NUM = [NaN, Infinity, -Infinity, 'abc', {}, [5], [[1]], null, true, ' ', ''];
const specs = [
  [withTrigger, { type: 'time', at: '06:30' }, 'at', ['25:00', '6:3', 5, [], ['06:30'], null, {}, 'sunrise+', HUGE], 'triggers[0].at'],
  [withTrigger, { type: 'time', at: '06:30' }, 'days', ['x', {}, 5, null, [7], [-1], [1.5], ['1'], [[1]], big(1000, 1)], 'triggers[0].days'],
  [withTrigger, { type: 'time', at: '06:30' }, 'profileId', [{}, [], 5, HUGE, { toString: 1 }], 'triggers[0].profileId'],
  [withTrigger, { type: 'time', at: '06:30' }, 'mode', [{}, [], 5, 'weekly', HUGE], 'triggers[0].mode'],
  [withTrigger, { type: 'time', mode: 'interval', everyMin: 5 }, 'everyMin', [-1, 0, ...NUM], 'triggers[0].everyMin'],
  [withTrigger, { type: 'time', mode: 'once', at: '06:30', date: '2030-01-01' }, 'date', [5, ['2030-01-01'], {}, null, '2030-1-1', HUGE], 'triggers[0].date'],
  [withTrigger, { type: 'time', mode: 'yearly', at: '06:30', month: 3, day: 4 }, 'month', [0, 13, -1, ...NUM], 'triggers[0].month'],
  [withTrigger, { type: 'time', mode: 'monthly', at: '06:30', day: 4 }, 'day', [0, 32, -1, ...NUM], 'triggers[0].day'],
  [withTrigger, { type: 'time', mode: 'monthly', at: '06:30', dayMode: 'nthWeekday', weekday: 1, ordinal: 2 }, 'ordinal', [0, 6, ...NUM], 'triggers[0].ordinal'],
  [withTrigger, { type: 'astro', event: 'sunrise' }, 'event', ['noon', {}, [], 5, null, HUGE], 'triggers[0].event'],
  [withTrigger, { type: 'astro', event: 'sunrise', offsetMin: 5 }, 'offsetMin', [NaN, Infinity, 'abc', {}, [5], null, true, ' '], 'triggers[0].offsetMin'],
  [withTrigger, { type: 'event', entityId: 't', op: '>', to: '1' }, 'entityId', [{}, [], 5, null, 'nope', HUGE, { startsWith: 1 }, 'var:nope'], 'triggers[0].entityId'],
  [withTrigger, { type: 'event', entityId: 't', op: '>', to: '1' }, 'op', ['~', {}, [], 5, null], 'triggers[0].op'],
  [withTrigger, { type: 'event', entityId: 't', op: '>', to: '1' }, 'hysteresis', [-1, NaN, Infinity, 'abc', {}, [5], true], 'triggers[0].hysteresis'],
  [withTrigger, { type: 'event', entityId: 't', op: '>', to: '1' }, 'dwellS', [-1, NaN, 'abc', {}, [5]], 'triggers[0].dwellS'],
  [withTrigger, { type: 'event', entityId: 't', op: '>', to: '1' }, 'ref', ['x', 5, [], { entityId: {} }, { entityId: 'nope' }], 'triggers[0].ref'],
  [withTrigger, { type: 'keypress', entityId: 'sw' }, 'events', ['x', {}, 5, null, [5], ['NOPE'], [[]], big(1000, 'KEY_PRESS_SHORT')], 'triggers[0].events'],
  [withTrigger, { type: 'webhook', name: 'abc' }, 'name', ['A B', '', {}, [], 5, null, HUGE, 'x'.repeat(41)], 'triggers[0].name'],
  [withTrigger, { type: 'webhook', name: 'abc' }, 'reply', [5, {}, [], null, 'x'.repeat(121)], 'triggers[0].reply'],
  [withCond, { kind: 'device', entityId: 't', op: '>', value: '1' }, 'entityId', [{}, [], 5, null, HUGE], 'branches[0].conditions[0].entityId'],
  [withCond, { kind: 'device', entityId: 't', op: '>', value: '1' }, 'op', [{}, [], 5, null, 'x'], 'branches[0].conditions[0].op'],
  [withCond, { kind: 'device', entityId: 't', op: '>', value: '1' }, 'combine', ['XOR', {}, [], 5, null], 'branches[0].conditions[0].combine'],
  [withCond, { kind: 'variable', varId: 'v1', op: '=', value: '1' }, 'varId', [{}, [], 5, null, HUGE], 'branches[0].conditions[0].varId'],
  [withCond, { kind: 'time', from: '08:00', to: '09:00' }, 'from', [{}, [], 5, null, ['08:00'], '24:00'], 'branches[0].conditions[0].from'],
  [withCond, { kind: 'weekday', days: [1] }, 'days', ['x', {}, 5, null, [9], [[1]], big(1000, 1), [NaN], [Infinity]], 'branches[0].conditions[0].days'],
  [withCond, { kind: 'holiday', check: 'today' }, 'check', ['x', {}, [], 5, null], 'branches[0].conditions[0].check'],
  [withCond, { kind: 'calendarEvent', eventId: 'ev' }, 'eventId', [{}, [], 5, null, HUGE], 'branches[0].conditions[0].eventId'],
  [withCond, { kind: 'sunPosition', field: 'azimuth', op: '>', value: 1 }, 'value', [NaN, Infinity, 'abc', {}, [5], null, true, ' '], 'branches[0].conditions[0].value'],
  [withCond, { kind: 'season', season: 'winter' }, 'season', ['x', {}, [], 5, null], 'branches[0].conditions[0].season'],
  [withCond, { kind: 'group', conditions: [{ kind: 'weekday', days: [1] }] }, 'conditions', ['x', {}, 5, null, [5], nest(5), big(1000, { kind: 'weekday', days: [1] })], 'branches[0].conditions[0].conditions'],
  [withAction, { type: 'switch', entityId: 'sw', on: true }, 'on', ['true', 1, {}, [], null, undefined], 'branches[0].actions[0].on'],
  [withAction, { type: 'switch', entityId: 'sw', on: true }, 'entityId', [{}, [], 5, null, HUGE], 'branches[0].actions[0].entityId'],
  [withAction, { type: 'switch', entityId: 'sw', on: true }, 'onForMin', [-1, 0, NaN, Infinity, 'abc', {}, [5], true], 'branches[0].actions[0].onForMin'],
  [withAction, { type: 'switch', entityId: 'sw', on: true }, 'delayS', [-1, NaN, Infinity, 'abc', {}, [5], true], 'branches[0].actions[0].delayS'],
  [withAction, { type: 'switch', entityId: 'sw', on: true }, 'recheck', ['x', 5, [], { kind: 'nope' }, { kind: 'group', conditions: [] }], 'branches[0].actions[0].recheck'],
  [withAction, { type: 'dim', entityId: 'dim', level: 50 }, 'level', [-1, 101, 1e9, ...NUM], 'branches[0].actions[0].level'],
  [withAction, { type: 'shutter', entityId: 'sh', level: 50 }, 'slatsLevel', [-1, 101, NaN, 'abc', {}, [5], true], 'branches[0].actions[0].slatsLevel'],
  [withAction, { type: 'heating', entityId: 'h', setPoint: 21 }, 'setPoint', [4, 31, -1, ...NUM], 'branches[0].actions[0].setPoint'],
  [withAction, { type: 'lock', entityId: 'l', targetLockState: 'LOCKED' }, 'targetLockState', ['locked', {}, [], 5, null], 'branches[0].actions[0].targetLockState'],
  [withAction, { type: 'color', entityId: 'c', hue: 10, saturationLevel: 1 }, 'hue', [-1, 361, ...NUM], 'branches[0].actions[0].hue'],
  [withAction, { type: 'color', entityId: 'c', hue: 10, saturationLevel: 1 }, 'saturationLevel', [-0.1, 1.1, ...NUM], 'branches[0].actions[0].saturationLevel'],
  [withAction, { type: 'colorTemperature', entityId: 'c', value: 3000 }, 'value', [0, -5, ...NUM], 'branches[0].actions[0].value'],
  [withAction, { type: 'colorTemperature', entityId: 'c', value: 3000 }, 'dimLevel', [-1, 101, NaN, 'abc', {}, [5], true], 'branches[0].actions[0].dimLevel'],
  [withAction, { type: 'variable', varId: 'v1', value: '1' }, 'varId', [{}, [], 5, null, HUGE], 'branches[0].actions[0].varId'],
  [withAction, { type: 'wait', delayS: 5 }, 'delayS', [-1, ...NUM], 'branches[0].actions[0].delayS'],
  [withAction, { type: 'message', text: 'hi' }, 'text', ['', '  ', {}, [], 5, null, HUGE, 'x'.repeat(2001)], 'branches[0].actions[0].text'],
  [withAction, { type: 'push', recipientType: 'user', recipientId: 'u1', body: 'x' }, 'recipientId', [{}, [], 5, null, HUGE], 'branches[0].actions[0].recipientId'],
  [withAction, { type: 'push', recipientType: 'user', recipientId: 'u1', body: 'x' }, 'recipientType', ['x', {}, [], 5, null], 'branches[0].actions[0].recipientType'],
  [withAction, { type: 'push', recipientType: 'user', recipientId: 'u1', body: 'x' }, 'body', [HUGE, 'x'.repeat(2001)], 'branches[0].actions[0].body'],
  [withAction, { type: 'email', to: 'a@b.c' }, 'to', ['', {}, [], 5, null, HUGE], 'branches[0].actions[0].to'],
  [withAction, { type: 'switch', entityId: 'sw', on: true }, 'type', ['nope', {}, [], 5, null, HUGE, '__proto__'], 'branches[0].actions[0].type'],
  [withCond, { kind: 'device', entityId: 't', op: '>', value: '1' }, 'kind', ['nope', {}, [], 5, null, HUGE, 'constructor'], 'branches[0].conditions[0].kind'],
  [withTrigger, { type: 'time', at: '06:30' }, 'type', ['nope', {}, [], 5, null, HUGE, '__proto__'], 'triggers[0].type'],
];
for (const [build, tpl, field, bads, path] of specs) {
  for (const bad of bads) {
    const item = { ...tpl };
    if (bad === undefined) delete item[field]; else item[field] = bad;
    add(`${path.replace(/\.[^.]+$/, '')}.${field}=${typeof bad === 'string' ? JSON.stringify(bad.slice(0, 12)) : Array.isArray(bad) ? `array(${bad.length})` : typeof bad === 'object' ? 'object' : String(bad)}`, build(item), path);
  }
}

// size caps
add('1000 triggers', rule({ triggers: big(1000, goodTrigger) }), 'triggers');
add('21 triggers', rule({ triggers: big(21, goodTrigger) }), 'triggers');
add('1000 branches', rule({ branches: big(1000, { conditions: [], actions: [goodAction] }) }), 'branches');
add('1000 conditions', rule({ branches: [{ conditions: big(1000, { kind: 'weekday', days: [1] }), actions: [goodAction] }] }), 'branches[0].conditions');
add('41 conditions', rule({ branches: [{ conditions: big(41, { kind: 'weekday', days: [1] }), actions: [goodAction] }] }), 'branches[0].conditions');
add('1000 actions', rule({ branches: [{ conditions: [], actions: big(1000, goodAction) }] }), 'branches[0].actions');
add('41 actions', rule({ branches: [{ conditions: [], actions: big(41, goodAction) }] }), 'branches[0].actions');
add('huge name', rule({ name: HUGE }), 'name');
add('name 121 chars', rule({ name: 'x'.repeat(121) }), 'name');
add('huge note', rule({ note: HUGE }), 'note');
add('note 2001 chars', rule({ note: 'x'.repeat(2001) }), 'note');
add('huge category', rule({ category: HUGE }), 'category');
add('huge id', rule({ id: HUGE }), 'id');
add('id 201 chars', rule({ id: 'x'.repeat(201) }), 'id');
add('huge email subject', withAction({ type: 'email', to: 'a@b.c', subject: HUGE }), 'branches[0].actions[0].subject');

// nesting
add('group depth 50', rule({ branches: [{ conditions: [deep(50, { kind: 'weekday', days: [1] })], actions: [goodAction] }] }), 'branches[0].conditions[0]');
add('group in group', withCond({ kind: 'group', conditions: [{ kind: 'group', conditions: [] }] }), 'branches[0].conditions[0].conditions[0]');
add('triggers nested depth 50', rule({ triggers: nest(50) }), 'triggers[0]');
add('recheck group', withAction({ ...goodAction, recheck: { kind: 'group', conditions: [] } }), 'branches[0].actions[0].recheck');

// prototype pollution
const parse = (s) => JSON.parse(s);
add('__proto__ in trigger', rule({ triggers: [parse('{"type":"time","at":"06:30","__proto__":{"polluted":1}}')] }), 'triggers[0]');
add('__proto__ in action', withAction(parse('{"type":"switch","entityId":"sw","on":true,"__proto__":{"polluted":1}}')), 'branches[0].actions[0]');
add('__proto__ in condition', withCond(parse('{"kind":"weekday","days":[1],"__proto__":{"polluted":1}}')), 'branches[0].conditions[0]');
add('__proto__ in branch', rule({ branches: [parse('{"conditions":[],"actions":[{"type":"switch","entityId":"sw","on":true}],"__proto__":{"polluted":1}}')] }), 'branches[0]');
add('constructor in action', withAction({ ...goodAction, constructor: { prototype: { polluted: 1 } } }), 'branches[0].actions[0]');
add('type:"__proto__"', withAction({ type: '__proto__' }), 'branches[0].actions[0].type');

// mixed valid / invalid
add('valid then invalid trigger', rule({ triggers: [goodTrigger, { type: 'time', at: '99:99' }, goodTrigger] }), 'triggers[1]');
add('valid then invalid action', rule({ branches: [{ conditions: [], actions: [goodAction, { type: 'dim', entityId: 'dim', level: NaN }, goodAction] }] }), 'branches[0].actions[1]');
add('valid branch then bad branch', rule({ branches: [{ conditions: [], actions: [goodAction] }, 'bad'] }), 'branches[1]');
add('valid branch then null branch', rule({ branches: [{ conditions: [], actions: [goodAction] }, null] }), 'branches[1]');

// legitimate shapes that must stay valid (and may not be rejected by the hardening)
const valid = [
  ['base', base],
  ['legacy top-level conditions/actions', { name: 'R', triggers: [goodTrigger], conditions: [{ kind: 'weekday', days: [1] }], actions: [goodAction] }],
  ['legacy empty branches', { name: 'R', triggers: [goodTrigger], branches: [], actions: [goodAction] }],
  ['manual scene, no conditions', { name: 'R', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [goodAction] }] }],
  ['else branch without conditions', rule({ branches: [{ conditions: [{ kind: 'weekday', days: [1] }], actions: [goodAction] }, { label: 'else', conditions: [], actions: [goodAction] }] })],
  ['omitted conditions/actions (else branch)', rule({ branches: [{ actions: [goodAction] }, { label: 'else' }] })],
  ['no actions yet (draft)', rule({ branches: [{ conditions: [], actions: [] }] })],
  ['numeric strings from the form', withAction({ type: 'dim', entityId: 'dim', level: '50', delayS: '3' })],
  ['max sizes', rule({ triggers: big(20, goodTrigger), branches: big(20, { conditions: big(40, { kind: 'weekday', days: [1] }), actions: big(40, goodAction) }), name: 'x'.repeat(120), note: 'y'.repeat(2000) })],
  ['unknown top-level key ignored', rule({ whatever: { a: 1 }, id: 'abc' })],
  ['__proto__ top-level ignored', parse('{"name":"R","__proto__":{"polluted":1},"triggers":[{"type":"manual"}],"branches":[{"conditions":[],"actions":[]}]}')],
];

let threw = 0;
const run = (input) => { try { return validateRule(input, deps); } catch (e) { threw++; return { ok: null, error: e, errors: [] }; } };
const sane = /^[A-Za-z]*(\[\d+\]|\.[A-Za-z_]+)*$/;
const failures = [];
for (const c of cases) {
  const r = run(c.input);
  if (r.error) { failures.push(`${c.label}: THREW ${r.error.message}`); continue; }
  if (r.ok !== false || !Array.isArray(r.errors) || !r.errors.length) { failures.push(`${c.label}: accepted`); continue; }
  const bad = r.errors.find((e) => typeof e.path !== 'string' || typeof e.message !== 'string' || !sane.test(e.path) || e.message.length > 300);
  if (bad) { failures.push(`${c.label}: bad error ${JSON.stringify(bad).slice(0, 120)}`); continue; }
  if (c.path !== undefined && !r.errors.some((e) => e.path === c.path || e.path.startsWith(`${c.path}.`) || e.path.startsWith(`${c.path}[`))) failures.push(`${c.label}: no error at ${c.path}, got ${r.errors.map((e) => e.path).join(',')}`);
}
for (const [label, input] of valid) {
  const r = run(input);
  if (r.error || !r.ok) failures.push(`valid ${label}: ${r.error ? `THREW ${r.error.message}` : JSON.stringify(r.errors)}`);
}
if (process.env.FUZZ_VERBOSE) console.log(failures.join('\n'));
assert.strictEqual({}.polluted, undefined, 'Object.prototype polluted');
const top = run(parse('{"name":"R","__proto__":{"polluted":1},"constructor":{"x":1},"triggers":[{"type":"manual"}],"branches":[]}')).rule;
assert.ok(!Object.hasOwn(top, '__proto__') && !Object.hasOwn(top, 'constructor') && top.polluted === undefined, 'top-level __proto__/constructor never copied');
assert.strictEqual(validateRule(base, deps).warnings.length, 0);
assert.strictEqual(run(rule({ branches: [{ conditions: [], actions: [] }] })).warnings[0].path, 'branches', 'no actions is a warning');
assert.ok(cases.length >= 200, `only ${cases.length} cases`);
assert.deepStrictEqual(failures, [], `${failures.length} of ${cases.length} fuzz cases failed:\n${failures.slice(0, 20).join('\n')}`);
console.log(`rules-schema-fuzz-test OK (${cases.length} malformed, ${valid.length} valid, 0 threw)`);
