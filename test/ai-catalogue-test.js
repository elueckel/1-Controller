'use strict';
// Alias collisions must not silently overwrite: both targets stay resolvable.
const assert = require('node:assert');
const { buildCatalogue, sha } = require('../lib/ai/catalogue');

const salt = 'test-salt';
const seen = new Map();
let pair = null;
for (let i = 0; !pair; i++) {
  const p = sha(`${salt}variablev${i}`).slice(0, 8);
  if (seen.has(p)) pair = [seen.get(p), `v${i}`]; else seen.set(p, `v${i}`);
}
const none = { list: () => [] };
const cat = buildCatalogue({
  registry: none, groups: none, ruleStore: none,
  variables: { list: () => pair.map((id) => ({ id, name: id, type: 'boolean' })) },
  notify: { listPushUsers: () => [], listPushGroups: () => [] },
  calendar: { listTimeProfiles: () => [], listCalendarEvents: () => [] }, salt,
});
const [a, b] = cat.catalogue.variables.map((v) => v.a);
assert.notStrictEqual(a, b, 'colliding aliases are widened');
assert.deepStrictEqual(cat.aliases.get(a), { kind: 'variable', id: pair[0] });
assert.deepStrictEqual(cat.aliases.get(b), { kind: 'variable', id: pair[1] });
console.log('ai-catalogue-test: ok');
