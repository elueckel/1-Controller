'use strict';
// A switch action's follow-up check over several sensors names them (label), in the saved rule and in the explain text.
const assert = require('node:assert');
const { validateRule } = require('../lib/rules/schema');
const { describeAction } = require('../lib/rules/simulator');
const fs = require('node:fs');
const path = require('node:path');

const registry = { get: (id) => (id === 'l' ? { id, connector: 'hm', capability: 'switch', field: 'on', name: id } : { id, connector: 'hm', capability: 'motion', field: 'motion', name: id }), getState: () => null };
const deps = { registry, variables: { get: () => null }, groups: { get: () => null }, calendar: {}, notify: {} };
const dev = (id, label, i) => ({ kind: 'device', entityId: id, op: '=', value: 'true', label, ...(i ? { combine: 'OR' } : {}) });
const rule = { name: 'x', triggers: [{ type: 'event', entityId: 'a', op: '=', to: 'true' }],
  branches: [{ conditions: [], actions: [{ type: 'switch', entityId: 'l', on: true, label: 'Licht', recheck: { kind: 'group', extendMin: 3, conditions: [dev('a', 'Melder A', 0), dev('b', 'Melder B', 1)] } }] }] };
const v = validateRule(rule, deps);
assert.deepStrictEqual(v.errors, [], JSON.stringify(v.errors));
const text = describeAction(v.rule.branches[0].actions[0]);
assert.ok(text.includes('Melder A = true ODER Melder B = true'), text);

// the explain route fills missing labels inside recheck (rules saved before the fix have none)
const src = fs.readFileSync(path.join(__dirname, '../lib/web/rulesApi.js'), 'utf8');
assert.ok(src.includes('if (isObj(o.recheck)) item(o.recheck);'), 'withLabels follows recheck');
const quick = fs.readFileSync(path.join(__dirname, '../lib/rules/quick.js'), 'utf8');
assert.ok(/const dev = \(id, i\) => \(\{[^}]*label: nm\(id\)/.test(quick), 'quick names the keep-on sensors');
console.log('rules-recheck-label-test: ok');
