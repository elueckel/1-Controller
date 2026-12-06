'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Variables, Groups } = require('../lib/core/variables');

const db = openDb(':memory:');
const bus = new EventEmitter();
const vars = new Variables({ db, bus });
const events = [];
bus.on('variable.changed', (e) => events.push(e));

assert.strictEqual(vars.save({ id: 'n', name: 'Temp', type: 'number', value: '18,5' }).value, 18.5);
assert.strictEqual(vars.save({ id: 'b', name: 'Flag', type: 'boolean', value: true }).value, true);
assert.strictEqual(vars.save({ id: 's', name: 'Text', type: 'string', value: 'hi' }).value, 'hi');
assert.strictEqual(vars.save({ id: 'e', name: 'Empty', type: 'number' }).value, 0);
assert.strictEqual(vars.get('n').raw, '18,5');
assert.strictEqual(vars.values().b, true);
assert.strictEqual(vars.list().length, 4);

vars.setValue('n', '20');
assert.deepStrictEqual(events, [{ id: 'n', value: 20, prev: 18.5 }]);
vars.setValue('b', false);
assert.strictEqual(vars.get('b').value, false);
vars.delete('s');
assert.strictEqual(vars.get('s'), null);

// groups: members must exist and match the group's capability
const registry = new Registry({ db, bus });
registry.sync('hm', [
  { deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: 'A', value: false },
  { deviceId: 'B', channelIndex: 1, field: 'on', capability: 'switch', name: 'B', value: false },
  { deviceId: 'C', channelIndex: 1, field: 'dimLevel', capability: 'dimmer', name: 'C', value: 0 },
]);
const id = (d, f) => registry.idFor('hm', d, 1, f);
assert.strictEqual(registry.idFor('hm', 'ZZ', 1, 'on'), null);
const groups = new Groups({ db, registry });
const g = groups.save({ id: 'g1', name: 'Lights', kind: 'switch', members: [id('A', 'on'), id('B', 'on')] });
assert.deepStrictEqual(g.members, [id('A', 'on'), id('B', 'on')]);
assert.throws(() => groups.save({ id: 'g2', name: 'Mixed', kind: 'switch', members: [id('C', 'dimLevel')] }), /not switch/);
assert.throws(() => groups.save({ id: 'g3', name: 'Ghost', kind: 'switch', members: ['nope'] }), /unknown entity/);
assert.strictEqual(groups.get('g2'), null);
assert.strictEqual(groups.list().length, 1);
groups.delete('g1');
assert.strictEqual(groups.get('g1'), null);
console.log('variables-test: ok');
