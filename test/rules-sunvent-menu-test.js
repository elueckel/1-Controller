'use strict';

// Rules editor: trigger label "Sonnenauf-/untergang" and the "Sonne & Lüften" quick-pick group (pure logic in rules-model.mjs).
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { validateRule } = require('../lib/rules/schema');

const staticDir = path.join(__dirname, '../lib/web/admin-static');
const imp = (p) => import(pathToFileURL(path.join(staticDir, p)).href);

(async () => {
  const m = await imp('rules-model.mjs');
  const DE = (await imp('../app/i18n-de.mjs')).default;
  const EN = (await imp('../app/i18n-en.mjs')).default;
  for (const k of ['rules.type.triggers.astro', 'rules.ui.addSunvent']) assert.ok(DE[k] && EN[k] && DE[k] !== EN[k], `${k}: de differs from en`);
  assert.strictEqual(DE['rules.type.triggers.astro'], 'Sonnenauf-/untergang');
  assert.strictEqual(EN['rules.type.triggers.astro'], 'Sunrise / sunset');
  assert.strictEqual(DE['rules.ui.addSunvent'], 'Sonne & Lüften');
  assert.strictEqual(EN['rules.ui.addSunvent'], 'Sun & ventilation');
  assert.ok(!Object.entries(DE).some(([k, v]) => k.startsWith('rules.type.triggers.') && v === 'Sonne'), 'no trigger label is just "Sonne"');
  assert.strictEqual(DE['rules.f.sun'], 'Sonne', 'sun condition field unchanged');

  const ent = (o) => ({ id: 'e', connector: 'climate', deviceId: 'area:a1', channelIndex: 0, field: 'stage', capability: 'measurement', name: 'Sonne Süd: Stufe', alias: null, ...o });
  assert.deepStrictEqual(m.sunventPicks([]), [], 'no entities: no group');
  assert.deepStrictEqual(m.sunventPicks([{ id: 'x', connector: 'hm', deviceId: 'd', field: 'switch', capability: 'switch', name: 'Lampe' }]), []);
  const one = m.sunventPicks([ent({ id: 's1' })]);
  assert.deepStrictEqual(one, [{ id: 's1', field: 'stage', label: 'Sonne Süd: Stufe' }]);
  const many = m.sunventPicks([ent({ id: 's2', name: 'Sonne West: Stufe' }), ent({ id: 'u1', field: 'useSun', capability: 'signal', name: 'Sonne nutzen Süd' }), ent({ id: 's1' })]);
  assert.deepStrictEqual(many.map((p) => p.id), ['s1', 's2', 'u1'].sort((a, b) => many.find((p) => p.id === a).label.localeCompare(many.find((p) => p.id === b).label)));
  assert.strictEqual(m.sunventPicks([ent({ id: 's3', alias: 'Wintergarten' })])[0].label, 'Wintergarten', 'alias wins');
  // deny: wrong connector, device id, field or capability
  for (const bad of [{ connector: 'hm' }, { deviceId: 'zone:z1' }, { deviceId: 5 }, { field: 'other' }, { capability: 'signal' }, { field: 'useSun', capability: 'measurement' }, { name: 'Sonne Süd: Stufe', connector: 'shelly' }]) {
    assert.deepStrictEqual(m.sunventPicks([ent({ id: 'b', ...bad })]), [], `refused ${JSON.stringify(bad)}`);
  }
  assert.deepStrictEqual(m.sunventPicks(null), []);

  // creation + validator
  const trig = m.itemFromSunvent('triggers', one[0]);
  assert.deepStrictEqual(trig, { type: 'event', entityId: 's1' }, 'trigger without target value');
  const cs = m.itemFromSunvent('conditions', one[0]);
  assert.deepStrictEqual(cs, { kind: 'device', op: '=', entityId: 's1', value: 0 });
  const cu = m.itemFromSunvent('conditions', { id: 'u1', field: 'useSun', label: 'x' });
  assert.deepStrictEqual(cu, { kind: 'device', op: '=', entityId: 'u1', value: true });
  assert.strictEqual(m.itemFromSunvent('actions', one[0]), null, 'no quick pick for actions');
  const have = new Map([['s1', ent({ id: 's1' })], ['u1', ent({ id: 'u1', field: 'useSun', capability: 'signal' })]]);
  const deps = { registry: { get: (id) => have.get(id) || null }, variables: { get: () => null }, groups: { get: () => null }, calendar: {}, notify: {} };
  const r = validateRule({ name: 'R', triggers: [trig], branches: [{ conditions: [cs, { ...cu, entityId: 'u1', combine: 'AND' }], actions: [{ type: 'message', text: 'x' }] }] }, deps);
  assert.deepStrictEqual(r.errors, [], 'validateRule accepts the generated items');

  // the menu inserts names as text only, never actions
  const src = fs.readFileSync(path.join(staticDir, 'rules-editor.mjs'), 'utf8');
  assert.ok(/sv\.length > 0 && h\('optgroup'/.test(src) && /sec === 'actions' \? \[\] : sunventPicks/.test(src), 'group wired, none for actions');
  assert.ok(!/innerHTML/.test(src.split('function addSelect')[1].split('function rowEl')[0]), 'addSelect builds no HTML');
  console.log('rules-sunvent-menu: ok');
})();
