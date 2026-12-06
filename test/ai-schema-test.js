'use strict';
const assert = require('node:assert');
const S = require('../lib/rules/schema');
const { ICONS, LINKS } = require('../lib/panels/store');
const { DEFAULT_ZONE } = require('../lib/climate/zones');
const { ruleSchema, panelSchema, zoneSchema, schemas } = require('../lib/ai/schemas');
const { DENIED_ACTIONS, DENIED_TRIGGERS } = require('../lib/ai/policy');
const { build } = require('./ai-fixture');

const full = ruleSchema();
const draft = ruleSchema({ forDraft: true });
const d = (s, k) => s.$defs[k].properties;

// enums equal the validator constants
assert.deepStrictEqual(d(full, 'trigger_time').mode.enum, S.TIME_MODES);
assert.deepStrictEqual(d(full, 'trigger_keypress').events.items.enum, S.KEY_EVENTS);
assert.deepStrictEqual(d(full, 'condition_device').op.enum, S.OPS);
assert.deepStrictEqual(d(full, 'condition_holiday').check.enum, S.HOLIDAY_CHECKS);
assert.deepStrictEqual(d(full, 'condition_calendarEvent').check.enum, S.EVENT_CHECKS);
assert.deepStrictEqual(d(full, 'condition_season').season.enum, S.SEASONS);
for (const [prefix, list] of [['trigger', S.TRIGGER_TYPES], ['action', S.ACTION_TYPES]]) {
  for (const t of list) assert.strictEqual(d(full, `${prefix}_${t}`).type.const, t, `${prefix}_${t}`);
}
for (const k of S.CONDITION_KINDS) assert.strictEqual(d(full, `condition_${k}`).kind.const, k);
assert.ok(d(full, 'action_switch').recheck && d(full, 'trigger_event').ref);

// draft variant: no denied types, no extras
for (const t of DENIED_TRIGGERS) assert.ok(!draft.$defs[`trigger_${t}`] && !JSON.stringify(draft.properties.triggers).includes(`trigger_${t}"`));
for (const t of DENIED_ACTIONS) assert.ok(!draft.$defs[`action_${t}`] && !JSON.stringify(draft.properties.branches).includes(`action_${t}"`));
assert.ok(!draft.$defs.condition_group && !d(draft, 'action_switch').recheck && !d(draft, 'trigger_event').ref && !d(draft, 'condition_device').ref);
assert.deepStrictEqual(Object.keys(draft.$defs).filter((k) => k.startsWith('action_')).length, S.ACTION_TYPES.length - DENIED_ACTIONS.length);
assert.deepStrictEqual(Object.keys(schemas()), ['rule', 'panel', 'zone']);

// zone keys, panel enums
assert.deepStrictEqual(Object.keys(zoneSchema().properties).sort(), [...Object.keys(DEFAULT_ZONE), 'name'].sort());
const tile = panelSchema().properties.tiles.items.properties;
assert.deepStrictEqual(tile.icon.enum, ICONS);
assert.deepStrictEqual(tile.link.properties.type.enum, LINKS);

// ~30-line JSON-Schema subset: type, enum, const, required, properties, items, oneOf (+ $ref into $defs)
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const TYPES = { object: isObj, array: Array.isArray, string: (v) => typeof v === 'string', number: (v) => typeof v === 'number', integer: Number.isInteger, boolean: (v) => typeof v === 'boolean' };
function valid(s, v, root = s) {
  if (s.$ref) return valid(root.$defs[s.$ref.split('/').pop()], v, root);
  if ('const' in s && v !== s.const) return false;
  if (s.enum && !s.enum.includes(v)) return false;
  if (s.type && !TYPES[s.type](v)) return false;
  if (s.required && isObj(v) && !s.required.every((k) => k in v)) return false;
  if (s.properties && isObj(v)) for (const [k, p] of Object.entries(s.properties)) if (k in v && !valid(p, v[k], root)) return false;
  if (s.items && Array.isArray(v) && !v.every((x) => valid(s.items, x, root))) return false;
  if (s.oneOf && s.oneOf.filter((x) => valid(x, v, root)).length !== 1) return false;
  return true;
}

const { registry, variables, groups, calendar, notify, ids } = build();
const deps = { registry, variables, groups, calendar, notify };
const rule = (triggers, conditions, actions, extra) => ({ name: 'Sample', triggers, branches: [{ conditions, actions }], ...extra });
const samples = [
  rule([{ type: 'time', mode: 'daily', at: '07:00', days: [1, 2] }], [], [{ type: 'switch', entityId: ids.sw, on: true, onForMin: 5 }]),
  rule([{ type: 'event', entityId: ids.temp, op: '>', value: 25, hysteresis: 1 }], [{ kind: 'device', entityId: ids.sw, op: '=', value: false }], [{ type: 'dim', entityId: ids.dim, level: 40 }]),
  rule([{ type: 'astro', event: 'sunset', offsetMin: -10 }], [{ kind: 'weekday', days: [0, 6] }, { kind: 'season', season: 'winter' }], [{ type: 'dim', entityId: ids.dim, level: 100, delayS: 3 }]),
  rule([{ type: 'keypress', entityId: ids.sw, events: ['KEY_PRESS_SHORT'] }], [{ kind: 'time', from: '08:00', to: '20:00' }], [{ type: 'heating', entityId: ids.heat, setPoint: 21 }]),
  rule([{ type: 'manual' }], [], [{ type: 'variable', varId: 'var-1', value: 'true' }, { type: 'message', text: 'hello' }]),
  rule([{ type: 'time', mode: 'interval', everyMin: 10 }], [{ kind: 'group', combine: 'OR', conditions: [{ kind: 'holiday', check: 'today' }, { kind: 'sunPosition', field: 'elevation', op: '>', value: 5 }] }], [{ type: 'wait', delayS: 2 }]),
];
for (const [i, r] of samples.entries()) {
  assert.ok(S.validateRule(r, deps).ok, `sample ${i} is accepted by validateRule: ${JSON.stringify(S.validateRule(r, deps).errors)}`);
  assert.ok(valid(full, r), `sample ${i} passes the schema`);
}
const missing = rule([{ type: 'manual' }], [], [{ type: 'switch', entityId: ids.sw }]); // `on` missing
assert.ok(!S.validateRule(missing, deps).ok && !valid(full, missing), 'a missing required field fails both');
assert.ok(!valid(full, rule([{ type: 'bogus' }], [], [])), 'unknown trigger type fails the schema');
console.log('ai-schema-test: ok');
