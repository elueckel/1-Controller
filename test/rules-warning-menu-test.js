'use strict';

// Rules editor: "Warnung" entry in the add list (group Art), only with a configured climate warner; the item is a plain device trigger / condition.
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { validateRule } = require('../lib/rules/schema');

const imp = (p) => import(pathToFileURL(path.join(__dirname, '../lib/web/admin-static', p)).href);

(async () => {
  const m = await imp('rules-model.mjs');
  const DE = (await imp('../app/i18n-de.mjs')).default;
  const EN = (await imp('../app/i18n-en.mjs')).default;
  assert.ok(DE['rules.ui.addWarning'] && EN['rules.ui.addWarning'] && DE['rules.ui.addWarning'] !== EN['rules.ui.addWarning']);
  assert.strictEqual(DE['rules.ui.addWarning'], 'Warnung');
  assert.strictEqual(EN['rules.ui.addWarning'], 'Warning');

  const warn = { id: 'w1', connector: 'climate', deviceId: 'warn', field: 'frost', capability: 'alarm', name: 'Frost' };
  const lamp = { id: 'l1', connector: 'hm', deviceId: 'd', field: 'switch', capability: 'switch', name: 'Lampe' };
  const hmAlarm = { id: 'a1', connector: 'hm', deviceId: 'd', field: 'smoke', capability: 'alarm', name: 'Rauch' };
  assert.deepStrictEqual(m.warnPicks([]), [], 'no entities: no entry');
  assert.deepStrictEqual(m.warnPicks([lamp, hmAlarm]), [], 'only climate warners count');
  assert.deepStrictEqual(m.warnPicks([lamp, hmAlarm, warn]).map((e) => e.id), ['w1'], 'picker offers warnings only');
  assert.strictEqual(m.pickCat(m.pickList(m.warnPicks([lamp, warn, hmAlarm])).groups[0].items[0]), 'warning');

  const trig = m.itemFromWarning('triggers', 'w1');
  assert.deepStrictEqual(trig, { type: 'event', entityId: 'w1', op: '=', to: 'true' });
  assert.deepStrictEqual(m.boolWords({ ...warn }), { on: 'rules.bool.warn.on', off: 'rules.bool.warn.off' });
  const cond = m.itemFromWarning('conditions', 'w1');
  assert.strictEqual(cond.kind, 'device');
  assert.strictEqual(m.itemFromWarning('actions', 'w1'), null);
  const rule = { name: 'Warnung', enabled: false, triggers: [trig], branches: [{ conditions: [cond], actions: [{ type: 'message', text: 'x' }] }] };
  const have = new Map([['w1', warn]]);
  const deps = { registry: { get: (id) => have.get(id) || null }, variables: { get: () => null }, groups: { get: () => null }, calendar: {}, notify: {} };
  assert.deepStrictEqual(validateRule(rule, deps).errors, [], 'validateRule accepts the generated items');
  console.log('rules-warning-menu-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
