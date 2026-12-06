'use strict';
// "Required choice empty -> visible": rule warnings for an empty group / an entity without a value, and source guards for
// groups.mjs, quick.mjs, panels.mjs, ai.mjs and the catalogue keys they use.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { createRuleTools } = require('../lib/web/rulesApi');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', [
    { deviceId: 'S', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', value: false },
    { deviceId: 'T', channelIndex: 1, field: 'actualTemperature', capability: 'temperature', name: 'Temp', value: 20 },
  ]);
  const sw = registry.idFor('hm', 'S', 1, 'on');
  const temp = registry.idFor('hm', 'T', 1, 'actualTemperature');
  const groups = new Groups({ db, registry });
  const empty = groups.save({ id: 'g-empty', name: 'Leer', kind: 'switch', members: [] });
  const full = groups.save({ id: 'g-full', name: 'Voll', kind: 'switch', members: [sw] });
  const emptyId = typeof empty === 'object' ? empty.id : empty;
  const fullId = typeof full === 'object' ? full.id : full;
  const tools = createRuleTools({ store: new RuleStore({ db, bus }), registry, calendar: new Calendar({ db }), variables: new Variables({ db, bus }), groups, notify: new Notify({ db }), runtime: { webhookSettings: () => ({}) } });
  const rule = (gid, tid) => ({ name: 'r', triggers: [{ type: 'event', entityId: tid, op: '>', value: 1 }], branches: [{ conditions: [{ entityId: tid, op: '>', value: 1 }], actions: [{ type: 'switch', entityId: gid, state: true }] }] });
  const codes = (r) => tools.describe(r).warnings.map((w) => w.code);
  const w = tools.describe(rule(emptyId, temp)).warnings;
  assert.ok(w.some((x) => x.code === 'emptyGroup' && x.path === 'branches[0].actions[0]'), 'empty group warned');
  assert.ok(!codes(rule(fullId, temp)).includes('emptyGroup'), 'group with a member: no warning');
  assert.ok(!codes(rule(fullId, temp)).includes('noValue'), 'entity with value: no hint');
  registry.markUnavailable('hm');
  const w2 = tools.describe(rule(fullId, temp)).warnings.filter((x) => x.code === 'noValue').map((x) => x.path);
  assert.deepStrictEqual(w2, ['triggers[0]', 'branches[0].conditions[0]'], 'unreachable entity hinted in trigger and condition');
  assert.strictEqual(tools.issues(rule(fullId, temp)).notes, 2, 'list badge counts the soft hints apart from errors');

  // source guards and catalogue
  const adm = (f) => fs.readFileSync(path.join(__dirname, '../lib/web/admin-static', f), 'utf8');
  assert.match(adm('groups.mjs'), /groups\.emptyWarn/);
  assert.match(adm('quick.mjs'), /errText/);
  assert.ok(!/e\.path, e\.message/.test(adm('quick.mjs')), 'quick: no raw "path: message" list');
  assert.match(adm('panels.mjs'), /markField/);
  assert.match(adm('ai.mjs'), /placeOf/);
  for (const f of ['groups', 'quick', 'panels', 'ai']) assert.ok(!/innerHTML/.test(adm(`${f}.mjs`)), `${f}: no innerHTML`);
  const de = (await import(pathToFileURL(path.join(__dirname, '../lib/web/app/i18n-de.mjs')).href)).default;
  const en = (await import(pathToFileURL(path.join(__dirname, '../lib/web/app/i18n-en.mjs')).href)).default;
  const keys = ['rules.warn.emptyGroup', 'rules.warn.noValue', 'groups.emptyWarn', 'quick.err.required', 'quick.err.count', 'quick.err.range', 'quick.err.unknown', 'quick.err.invalid',
    ...['tiles', 'values', 'label', 'icon', 'visibleTo', 'link', 'entityId', 'ruleId', 'varId', 'branches', 'actions'].map((k) => `ai.path.${k}`)];
  const ph = (s) => (String(s).match(/\{\w+\}/g) || []).sort().join();
  for (const k of keys) {
    assert.ok(de[k] && en[k], `${k} in both languages`);
    assert.notStrictEqual(de[k], en[k], `${k}: DE differs from EN`);
    assert.strictEqual(ph(de[k]), ph(en[k]), `${k}: same placeholders`);
  }
  console.log('required-choice: ok');
})().catch((e) => { console.error(e); process.exit(1); });
