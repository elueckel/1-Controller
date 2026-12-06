'use strict';
const assert = require('node:assert');
const { createUsage } = require('../lib/core/usage');

const deepFreeze = (o) => { if (o && typeof o === 'object' && !Object.isFrozen(o)) { Object.freeze(o); Object.values(o).forEach(deepFreeze); } return o; };

const rules = deepFreeze([
  { id: 'r1', name: 'Cond', triggers: [{ type: 'time', profileId: 'tp1' }], branches: [{ conditions: [{ kind: 'group', conditions: [{ kind: 'device', entityId: 'g1', ref: { entityId: 'var:v2' } }, { kind: 'calendarEvent', eventId: 'ce1' }] }], actions: [] }] },
  { id: 'r2', name: 'Recheck', triggers: [{ type: 'event', entityId: 'var:v1' }], branches: [{ actions: [{ type: 'notify', recipientType: 'user', recipientId: 'pu1', recheck: { kind: 'variable', varId: 'v3' } }] }] },
  { id: 'r3', name: 'Legacy scene', triggers: [{ type: 'manual' }], actions: [{ type: 'notify', recipientType: 'group', recipientId: 'pg1' }, { type: 'set', entityId: 'g2' }] },
  { id: 'r4', name: 'Nothing', triggers: [{ type: 'manual' }], branches: [] },
]);
const panelList = deepFreeze([
  { id: 'p1', name: 'Draft only', draft: { tiles: [{ link: { type: 'variable', varId: 'v4' } }] }, published: null },
  { id: 'p2', name: 'Pub', draft: { tiles: [] }, published: { tiles: [{ link: { type: 'entity', entityId: 'g3' } }] } },
]);
const zones = deepFreeze([{ id: 'z1', name: 'Living', switchPoints: [{ profileId: 'tp2' }], presenceEntityId: 'var:v5' }]);
const pushGroups = deepFreeze([{ id: 'pg2', name: 'Family', members: ['pu2'] }]);

const calls = [];
const spy = (name, v) => () => { calls.push(name); return v; };
const usage = createUsage({
  ruleStore: { cachedList: spy('rules', rules), save: () => assert.fail('write'), delete: () => assert.fail('write') },
  panels: { list: spy('panels', panelList), save: () => assert.fail('write') },
  climate: { zoneStore: { list: spy('zones', zones), save: () => assert.fail('write') } },
  notify: { listPushGroups: spy('pg', pushGroups), savePushGroup: () => assert.fail('write') },
});

const ids = (k, id) => usage.usedBy(k, id).map((u) => u.id);
assert.deepStrictEqual(ids('group', 'g1'), ['r1']);          // nested group child
assert.deepStrictEqual(ids('group', 'g2'), ['r3']);          // legacy top-level actions
assert.deepStrictEqual(ids('group', 'g3'), ['p2']);          // published only
assert.deepStrictEqual(ids('variable', 'v1'), ['r2']);       // var: event trigger
assert.deepStrictEqual(ids('variable', 'v2'), ['r1']);       // ref
assert.deepStrictEqual(ids('variable', 'v3'), ['r2']);       // recheck
assert.deepStrictEqual(ids('variable', 'v4'), ['p1']);       // draft-only panel
assert.deepStrictEqual(ids('variable', 'v5'), ['z1']);       // zone presence
assert.deepStrictEqual(ids('variable', 'climate-pause-z1'), ['z1']); // pause variable
assert.deepStrictEqual(ids('timeProfile', 'tp1'), ['r1']);
assert.deepStrictEqual(ids('timeProfile', 'tp2'), ['z1']);   // switch point
assert.deepStrictEqual(ids('calendarEvent', 'ce1'), ['r1']);
assert.deepStrictEqual(ids('pushUser', 'pu1'), ['r2']);
assert.deepStrictEqual(ids('pushUser', 'pu2'), ['pg2']);     // push-group member
assert.deepStrictEqual(ids('pushGroup', 'pg1'), ['r3']);
assert.strictEqual(usage.usedBy('pushGroup', 'pg2').length, 0); // type must match recipientType
assert.strictEqual(usage.usedBy('group', 'nope').length, 0);
assert.strictEqual(usage.usedBy('bogus', 'g1').length, 0);
assert.strictEqual(usage.usedBy('group', 'g2')[0].type, 'scene');
assert.strictEqual(usage.usedBy('group', 'g1')[0].type, 'rule');
assert.strictEqual(usage.usedBy('group', 'g1')[0].href, '/rules#rule=r1');
assert.strictEqual(usage.usedBy('pushUser', 'pu2')[0].href, '/channels#groups');
assert.strictEqual(usage.usedBy('group', 'g3')[0].href, '/panels');
assert.strictEqual(usage.usedBy('variable', 'v5')[0].href, '/climate');

for (const k of ['group', 'variable', 'timeProfile', 'calendarEvent', 'pushUser', 'pushGroup']) {
  const c = usage.counts(k);
  assert.ok(Object.keys(c).length > 0, k);
  for (const [id, n] of Object.entries(c)) assert.strictEqual(n, usage.usedBy(k, id).length, `${k} ${id}`);
}
assert.strictEqual(usage.counts('variable')['climate-pause-z1'], 1);
assert.strictEqual(usage.counts('pushUser').pu2, 1);
assert.ok(calls.every((c) => ['rules', 'panels', 'zones', 'pg'].includes(c)));
console.log('usage-test: ok');

// lighting areas count as usage (optional dependency; the first instance above has none)
{
  const areas = [{ id: 'a1', name: 'Garden', lamps: [{ entityId: 'g4', use: 'auto' }] }];
  const u2 = createUsage({ ruleStore: { cachedList: () => [] }, panels: { list: () => [] }, climate: { zoneStore: { list: () => [] } }, notify: { listPushGroups: () => [] }, lighting: { areas: () => areas } });
  assert.deepStrictEqual(u2.usedBy('group', 'g4'), [{ type: 'lighting', id: 'a1', name: 'Garden', href: '/lighting' }]);
  assert.strictEqual(u2.counts('group').g4, 1);
  assert.strictEqual(u2.usedBy('group', 'g5').length, 0);
}
