'use strict';
// The pure model of the rules form editor (lib/web/admin-static/rules-model.mjs), tested against the real schema.
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const schema = require('../lib/rules/schema');
const fixture = require('./fixtures/rules.json');

const { validateRule } = schema;
const model = () => import(pathToFileURL(path.join(__dirname, '../lib/web/admin-static/rules-model.mjs')).href);
const i18nMod = () => import(pathToFileURL(path.join(__dirname, '../lib/web/app/i18n.mjs')).href);
const cat = (l) => import(pathToFileURL(path.join(__dirname, `../lib/web/app/i18n-${l}.mjs`)).href).then((x) => x.default);
const sameSet = (a, b, what) => assert.deepStrictEqual([...a].sort(), [...b].sort(), what);

// a registry with one entity per capability the schema can ask for
const CAPS = ['switch', 'dimmer', 'colour', 'shutter', 'setpoint', 'lock', 'temperature', 'scene'];
const entities = CAPS.map((c) => ({ id: `e-${c}`, name: `Name ${c}`, capability: c }));
const deps = {
  registry: { get: (id) => entities.find((e) => e.id === id) || null },
  variables: { get: (id) => (id === 'v1' ? { id } : null) },
  groups: { get: () => null },
  calendar: { getTimeProfile: (id) => (id === 'p1' ? { id } : null), getCalendarEvent: (id) => (id === 'e1' ? { id } : null) },
  notify: { getPushUser: (id) => (id === 'u1' ? { id } : null), getPushGroup: () => null },
};

(async () => {
  const m = await model();
  const i18n = await i18nMod();
  const DE = await cat('de');
  const EN = await cat('en');
  i18n.setMessages('en', EN);
  i18n.setMessages('de', DE); // the model translates lazily through the shared t(); German is the default

  // (3) the form and the schema stay in sync: a new type without a descriptor fails here
  sameSet(Object.keys(m.TRIGGERS), schema.TRIGGER_TYPES, 'trigger types');
  sameSet(Object.keys(m.CONDITIONS), schema.CONDITION_KINDS, 'condition kinds');
  sameSet(Object.keys(m.ACTIONS), schema.ACTION_TYPES, 'action types');
  assert.deepStrictEqual(m.ACTION_CAPS, schema.ACTION_CAPS);
  for (const k of ['OPS', 'TIME_MODES', 'KEY_EVENTS', 'HOLIDAY_CHECKS', 'EVENT_CHECKS', 'SEASONS']) assert.deepStrictEqual(m[k], schema[k], k);
  for (const [type, fields] of Object.entries(m.ACTIONS)) {
    assert.deepStrictEqual(fields.some((x) => x.key === 'delayS'), true, `${type} has delayS`);
    if (schema.ACTION_CAPS[type]) assert.deepStrictEqual(fields[0].caps, schema.ACTION_CAPS[type], `${type} target caps`);
  }

  // (1) every fixture rule survives the form; legacy v1 shapes (no branches) are normalised by validateRule first
  const lenient = { ...deps, registry: { get: () => ({}) }, groups: { get: () => ({}) }, variables: { get: () => ({}) }, calendar: { getTimeProfile: () => ({}), getCalendarEvent: () => ({}) }, notify: { getPushUser: () => ({}), getPushGroup: () => ({}) } };
  let legacy = 0;
  const editable = { triggers: 0, conditions: 0, actions: 0 };
  const jsonOnly = new Set();
  for (const raw of fixture) {
    const r = Array.isArray(raw.branches) ? raw : (legacy++, validateRule(raw, lenient).rule);
    const form = m.toForm(r);
    assert.deepStrictEqual(m.fromForm(form), r, `round trip of ${r.name}`);
    assert.deepStrictEqual(m.fromForm(JSON.parse(JSON.stringify(form))), JSON.parse(JSON.stringify(r)), 'the form is plain JSON');
    // (2) applying every field's own value as a string changes nothing
    const cards = [...form.triggers.map((c) => ['triggers', c]), ...form.branches.flatMap((b) => [...b.conditions.map((c) => ['conditions', c]), ...b.actions.map((c) => ['actions', c])])];
    for (const [section, c] of cards) {
      if (!c.editable) { jsonOnly.add(c.reason + JSON.stringify(c.params || {})); continue; }
      editable[section]++;
      let item = c.item;
      for (const field of m.fieldsOf(section, item)) item = m.applyField(item, field, String(field.value ?? ''));
      assert.deepStrictEqual(item, c.item, `applyField of ${JSON.stringify(c.item)}`);
    }
  }
  assert.ok(legacy > 0 && fixture.length > 100, 'the fixture holds the legacy and the real rules');
  assert.ok(Object.values(editable).every((n) => n > 10), JSON.stringify(editable));
  // groups, ref, recheck and dp are form-editable now; what stays JSON-only: unknown kinds and keys the form does not know (the old `group` tag)
  // (reasons are catalogue keys now, with their params, instead of English text: stricter than the old regexes)
  assert.ok([...jsonOnly].some((x) => x === 'rules.json.extra{"keys":"group"}') && [...jsonOnly].some((x) => x.startsWith('rules.json.unknown')), [...jsonOnly].join(' | '));
  assert.ok(![...jsonOnly].some((x) => /\b(ref|recheck|dp)\b/.test(x)), [...jsonOnly].join(' | '));

  // JSON-only cards are passed through unchanged and not editable
  const odd = { name: 'x', triggers: [{ type: 'future', a: 1 }], branches: [{ conditions: [{ kind: 'group', conditions: 'str' }, { kind: 'device', entityId: 'e', op: '=', value: 1, ref: 'x' }, { kind: 'device', entityId: 'e', op: '=', value: 1, ref: { entityId: 'e', wat: 1 } }], actions: [{ type: 'switch', entityId: 'e', on: true, recheck: { kind: 'device', foo: 1 } }, { type: 'switch', entityId: 'e', on: true, wat: 1 }, 'nope'] }] };
  const of = m.toForm(odd);
  assert.deepStrictEqual([...of.triggers, ...of.branches[0].conditions, ...of.branches[0].actions].map((c) => c.editable), [false, false, false, false, false, false, false]);
  assert.deepStrictEqual(m.fromForm(of), odd);
  assert.deepStrictEqual(of.branches[0].conditions.map((c) => [c.reason, c.params]), [['rules.json.groupNoList', {}], ['rules.json.extra', { keys: 'ref' }], ['rules.json.extra', { keys: 'ref.wat' }]]);
  assert.deepStrictEqual(m.card('conditions', { kind: 'group', conditions: [] }, true).reason, 'rules.json.groupNested');
  assert.deepStrictEqual([m.card('triggers', 5).reason, m.card('triggers', { type: 'x' }).params], ['rules.json.notObject', { part: 'type', value: '"x"' }]);
  assert.ok(m.card('conditions', { kind: 'group', conditions: [] }).editable && !m.card('conditions', { kind: 'group', conditions: [] }, true).editable, 'groups nest one level');

  // group, ref, recheck and dp edit in place; empty parents are pruned, unrelated keys stay
  const g = m.card('conditions', { kind: 'group', combine: 'OR', conditions: [{ kind: 'weekday', days: [1] }] });
  assert.ok(g.editable && m.fieldsOf('conditions', g.item).map((x) => x.key).join() === 'conditions,combine');
  const dev = { kind: 'device', entityId: 'e-temperature', op: '<', value: 5 };
  const f = (sec, it, key) => m.fieldsOf(sec, it).find((x) => x.key === key);
  const withRef = m.applyField(dev, f('conditions', dev, 'ref'), 'true');
  assert.deepStrictEqual(withRef.ref, {});
  assert.ok(!m.fieldsOf('conditions', withRef).some((x) => x.key === 'value') && m.fieldsOf('conditions', withRef).some((x) => x.key === 'ref.entityId'), 'the fixed value hides while ref is on');
  const refd = m.applyField(withRef, f('conditions', withRef, 'ref.entityId'), 'e-temperature');
  assert.deepStrictEqual(refd.ref, { entityId: 'e-temperature' });
  assert.deepStrictEqual(m.applyField(refd, f('conditions', refd, 'ref'), 'false'), dev);
  assert.deepStrictEqual(validateRule({ name: 'n', triggers: [{ type: 'manual' }], branches: [{ conditions: [refd], actions: [] }] }, deps).errors, []);
  const dpd = m.applyField(m.applyField(dev, f('conditions', dev, 'dp.kind'), 'enum'), f('conditions', dev, 'dp.options'), 'OPEN, CLOSED');
  assert.deepStrictEqual(dpd.dp, { kind: 'enum', options: ['OPEN', 'CLOSED'] });
  assert.deepStrictEqual(m.applyField(m.applyField(dpd, f('conditions', dpd, 'dp.kind'), ''), f('conditions', dpd, 'dp.options'), ''), dev, 'clearing dp removes it');
  const sw = { type: 'switch', entityId: 'e-switch', on: true, onForMin: 5 };
  const rc = m.applyField(sw, f('actions', sw, 'recheck'), 'true');
  assert.deepStrictEqual(rc.recheck, { kind: 'device', op: '>' });
  const rc2 = m.applyField(m.applyField(rc, f('actions', rc, 'recheck.entityId'), 'e-temperature'), f('actions', rc, 'recheck.value'), '25');
  assert.deepStrictEqual(rc2.recheck, { kind: 'device', op: '>', entityId: 'e-temperature', value: 25 });
  assert.deepStrictEqual(validateRule({ name: 'n', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [rc2] }] }, deps).errors, []);
  assert.deepStrictEqual(m.applyField(rc2, f('actions', rc2, 'recheck'), 'false'), sw);

  // percent values: 0-100 shown, 0-1 stored, no float drift, untouched values keep their digits
  const ctx = { isPct: (id) => id === 'e-dimmer' };
  const dim = { kind: 'device', entityId: 'e-dimmer', op: '>', value: 0.57 };
  const pv = m.fieldsOf('conditions', dim, ctx).find((x) => x.key === 'value');
  assert.deepStrictEqual([pv.pct, pv.value], [true, 57]);
  assert.strictEqual(m.applyField(dim, pv, '57'), dim);
  assert.strictEqual(m.applyField({ ...dim, value: 0.333 }, { ...pv, value: 33.3 }, '33.3').value, 0.333);
  assert.deepStrictEqual([m.applyField(dim, pv, '58').value, m.applyField(dim, pv, '29').value, m.applyField(dim, pv, '75.5').value, m.applyField(dim, pv, '100').value], [0.58, 0.29, 0.755, 1]);
  assert.strictEqual(m.fieldsOf('conditions', { ...dim, entityId: 'e-switch' }, ctx).find((x) => x.key === 'value').value, 0.57, 'other devices are not converted');

  // applyField coercion
  const num = m.fieldsOf('actions', { type: 'dim' }).find((x) => x.key === 'level');
  assert.deepStrictEqual(m.applyField({ type: 'dim' }, num, '40'), { type: 'dim', level: 40 });
  assert.deepStrictEqual(m.applyField({ type: 'dim', level: 40 }, num, ''), { type: 'dim' }, 'empty drops the key');
  assert.deepStrictEqual(m.applyField({ type: 'dim' }, num, 'abc'), { type: 'dim', level: 'abc' }, 'garbage stays visible for validation');
  const on = m.fieldsOf('actions', { type: 'switch' }).find((x) => x.key === 'on');
  assert.deepStrictEqual([m.applyField({}, on, 'true').on, m.applyField({}, on, 'false').on, m.applyField({}, on, 'toggle').on], [true, false, 'toggle']);
  const val = m.fieldsOf('conditions', { kind: 'device' }).find((x) => x.key === 'value');
  assert.deepStrictEqual([m.applyField({}, val, '20').value, m.applyField({}, val, 'true').value, m.applyField({}, val, 'OPEN').value, m.applyField({ value: '20' }, val, '20').value], [20, true, 'OPEN', '20']);
  const days = m.fieldsOf('conditions', { kind: 'weekday' })[0];
  assert.deepStrictEqual(m.applyField({ kind: 'weekday' }, days, '1,2,3').days, [1, 2, 3]);
  const push = m.fieldsOf('actions', { type: 'push' })[0];
  assert.deepStrictEqual(m.applyField({ type: 'push' }, push, 'user:u1'), { type: 'push', recipientType: 'user', recipientId: 'u1' });
  assert.deepStrictEqual(m.fieldsOf('actions', { type: 'push', recipientType: 'group', recipientId: 'g' })[0].value, 'group:g');
  assert.deepStrictEqual(m.applyField({ type: 'push', recipientType: 'user', recipientId: 'u' }, push, ''), { type: 'push' });
  const meta = { name: 'a', enabled: true };
  const nm = m.fieldsOf('meta', meta);
  assert.deepStrictEqual(m.applyField(meta, nm.find((x) => x.key === 'enabled'), 'false'), { name: 'a', enabled: false });
  // time trigger fields follow the mode
  const keys = (i) => m.fieldsOf('triggers', i).map((x) => x.key).join();
  assert.strictEqual(keys({ type: 'time', mode: 'interval' }), 'profileId,mode,everyMin');
  assert.strictEqual(keys({ type: 'time', profileId: 'p1' }), 'profileId');
  assert.ok(keys({ type: 'time', mode: 'monthly', dayMode: 'nthWeekday' }).includes('ordinal,weekday'));

  // (4) newItem validates once the references the user must pick are filled in
  const fill = (section, item) => {
    for (const field of m.fieldsOf(section, item)) {
      if (item[field.key] !== undefined || field.value !== undefined || (field.optional && field.input !== 'pushTarget') ) continue;
      const raw = { entity: `e-${(field.caps || ['temperature'])[0]}`, variable: 'v1', calendarEvent: 'e1', profile: 'p1', pushTarget: 'user:u1', time: '08:00', date: '2026-01-01', number: String(field.min ?? 1), select: String(field.options && field.options[0][0]), text: field.key === 'name' ? 'hook' : field.key === 'to' ? 'a@b.c' : 'x' }[field.input];
      item = m.applyField(item, field, raw);
    }
    return item;
  };
  const wrap = (o) => validateRule({ name: 'n', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [] }], ...o }, deps);
  let n = 0;
  for (const type of Object.keys(m.TRIGGERS)) { const r = wrap({ triggers: [fill('triggers', m.newItem('triggers', type))] }); assert.deepStrictEqual(r.errors, [], `trigger ${type}`); n++; }
  for (const kind of Object.keys(m.CONDITIONS)) { const r = wrap({ branches: [{ conditions: [fill('conditions', m.newItem('conditions', kind))], actions: [] }] }); assert.deepStrictEqual(r.errors, [], `condition ${kind}`); n++; }
  for (const type of Object.keys(m.ACTIONS)) { const r = wrap({ branches: [{ conditions: [], actions: [fill('actions', m.newItem('actions', type))] }] }); assert.deepStrictEqual(r.errors, [], `action ${type}`); n++; }
  const mode = m.fieldsOf('triggers', { type: 'time' }).find((x) => x.key === 'mode');
  for (const [md, extra] of [['interval', {}], ['once', {}], ['yearly', {}], ['monthly', {}], ['monthly', { dayMode: 'nthWeekday' }]]) {
    const t = fill('triggers', { ...m.applyField(m.newItem('triggers', 'time'), mode, md), ...extra });
    assert.deepStrictEqual(wrap({ triggers: [t] }).errors, [], `time ${md} ${JSON.stringify(extra)}`);
  }
  assert.ok(n >= 25);

  // (5) every path shape validateRule emits maps to a control id
  const bad = validateRule({ cooldownSeconds: -1, triggers: [{ type: 'bogus' }, { type: 'time', at: '99:99' }, { type: 'keypress', entityId: 'nope' }],
    branches: [{ conditions: [{ kind: 'device', entityId: 'nope', op: '?' }, { kind: 'group', conditions: [{ kind: 'weekday', days: 'x' }, { kind: 'group', conditions: [] }] }],
      actions: [{ type: 'message', text: '' }, { type: 'push', recipientType: 'user', recipientId: 'zz' }, { type: 'dim', entityId: 'e-dimmer', level: 500 }, { type: 'switch', entityId: 'e-switch', on: true, recheck: { op: '>', value: 1, extendMin: -1 } }] }, 5] }, deps);
  const map = m.errorsByPath(bad.errors);
  for (const e of bad.errors) assert.ok(map.has(m.fieldId(e.path.replace(/\.recipientType$/, '.recipientId'))), e.path);
  for (const id of map.keys()) assert.match(id, /^f-[A-Za-z0-9-]+$/);
  assert.deepStrictEqual(map.get('f-branches-0-actions-2-level'), ['level must be 0-100']);
  for (const id of ['f-name', 'f-cooldownSeconds', 'f-triggers-0-type', 'f-triggers-1-at', 'f-triggers-2-entityId', 'f-branches-0-conditions-0-op', 'f-branches-0-conditions-1-conditions-0-days', 'f-branches-0-conditions-1-conditions-1', 'f-branches-0-actions-0-text', 'f-branches-0-actions-1-recipientId', 'f-branches-0-actions-3-recheck-extendMin', 'f-branches-1']) assert.ok(map.has(id), id);
  assert.deepStrictEqual([...m.errorsByPath(validateRule(7, deps).errors).keys()].includes('f-rule'), true, 'root error');
  assert.strictEqual(m.errorsByPath([{ path: 'name', message: 'a' }, { path: 'name', message: 'b' }]).get('f-name').length, 2);

  // (6) entityOptions filters by capability and groups by room
  const reg = [{ id: 'a', name: 'Lamp', alias: 'Zlamp', capability: 'switch', room: 'Kitchen' }, { id: 'b', name: 'Blind', capability: 'shutter', room: 'Bath' }, { id: 'c', name: 'Aplug', capability: 'switch', room: 'Kitchen' }, { id: 'd', name: 'Free', capability: 'switch' }, { id: 'e', name: 'Dim', capability: 'dimmer', room: 'Bath' }];
  assert.deepStrictEqual(m.entityOptions(reg, ['switch']), [{ room: 'Kitchen', items: [{ id: 'c', label: 'Aplug' }, { id: 'a', label: 'Zlamp' }] }, { room: 'No room', items: [{ id: 'd', label: 'Free' }] }]);
  assert.deepStrictEqual(m.entityOptions(reg, ['shutter', 'dimmer']).map((g) => [g.room, g.items.map((i) => i.id)]), [['Bath', ['b', 'e']]]);
  assert.deepStrictEqual(m.entityOptions(reg).map((g) => g.room), ['Bath', 'Kitchen', 'No room']);
  assert.deepStrictEqual(m.entityOptions(reg, ['lock']), []);

  assert.strictEqual(m.webhookUrl({ hostname: 'hcu.local' }, 18821, false, 'lights'), 'http://hcu.local:18821/api/v1/app/webhook/lights');
  assert.strictEqual(m.webhookUrl({ hostname: 'h' }, 1, true, 'x'), 'https://h:1/api/v1/app/webhook/x');
  assert.deepStrictEqual(m.move([1, 2, 3], 0, 1), [2, 1, 3]);
  assert.deepStrictEqual(m.move([1, 2, 3], 0, -1), [1, 2, 3]);

  // hide until configured: nothing set up -> every option needs its page; set up -> null
  const none = m.setupNeeds({});
  assert.deepStrictEqual(Object.keys(none).sort(), ['calendarEvent', 'email', 'groups', 'holiday', 'profile', 'push']);
  assert.deepStrictEqual(Object.entries(none).map(([k, v]) => [k, v.href, v.key]).sort(), [
    ['calendarEvent', '/calendar', 'rules.needs.calendarEvent'], ['email', '/channels', 'rules.needs.email'], ['groups', '/groups', 'rules.needs.groups'],
    ['holiday', '/calendar', 'rules.needs.holiday'], ['profile', '/schedules', 'rules.needs.profile'], ['push', '/channels', 'rules.needs.push']]);
  const ready = m.setupNeeds({ pushUsers: [], pushGroups: [{ id: 'g' }], notifySettings: { smtp: { host: 'smtp.example.test' } }, calendarSettings: { holidays: { region: 'DE-BY' } }, calendarEvents: [{ id: 'e' }], timeProfiles: [{ id: 'p' }], groups: [{ id: 'x' }] });
  assert.ok(Object.values(ready).every((v) => v === null), 'all ready');
  assert.strictEqual(m.setupNeeds({ pushUsers: [{ id: 'u' }] }).push, null);
  assert.ok(m.setupNeeds({ notifySettings: { smtp: { host: '  ' } } }).email, 'blank smtp host is not set up');
  assert.ok(m.setupNeeds({ calendarSettings: { holidays: { region: '' } } }).holiday, 'no region');
  // existing items stay visible
  const byType = { push: 'push', email: 'email', holiday: 'holiday' };
  const vis = m.visibleTypes(['switch', 'push', 'email'], none, byType, new Set(['push']));
  assert.deepStrictEqual(vis.types, ['switch', 'push']);
  assert.deepStrictEqual(vis.missing.map((n) => n.href), ['/channels']);
  assert.deepStrictEqual(m.visibleTypes(['switch', 'push'], ready, byType).types, ['switch', 'push']);

  // B5: every label, option and reason key the model uses exists in both catalogues; German and English differ and render
  const used = new Set();
  const walk = (tbl) => { for (const fields of Object.values(tbl)) for (const x of fields) { used.add(x.lk); for (const [, k] of x.options || []) used.add(k); } };
  [m.TRIGGERS, m.CONDITIONS, m.ACTIONS].forEach(walk);
  walk({ meta: m.META });
  for (const o of m.OPS) used.add(`rules.op.${m.OP_NAMES[o]}`);
  for (const k of m.KEY_EVENTS) used.add(`rules.key.${k}`);
  for (const k of [...m.DAY_NAMES, ...m.DAY_PRESETS.map(([n]) => n)]) used.add(k);
  for (const k of Object.keys(m.VERDICT)) used.add(`rules.verdict.${k}`);
  for (const r of ['notObject', 'unknown', 'groupNested', 'groupNoList', 'extra', 'badJson', 'notRule', 'oldExport', 'notLegacy', 'tablesTooBig', 'unnamed']) used.add(`rules.json.${r}`);
  for (const [sec, tbl] of [['triggers', m.TRIGGERS], ['conditions', m.CONDITIONS], ['actions', m.ACTIONS]]) for (const type of Object.keys(tbl)) used.add(`rules.type.${sec}.${type}`);
  for (const k of ['rules.copySuffix', 'rules.ui.noTriggerNow', 'rules.ui.hold', 'rules.ui.holdUntil']) used.add(k);
  assert.ok(used.size > 150, `walked ${used.size} keys`);
  for (const k of used) { assert.strictEqual(typeof DE[k], 'string', `de ${k}`); assert.strictEqual(typeof EN[k], 'string', `en ${k}`); assert.notStrictEqual(DE[k], EN[k], `${k} is untranslated`); }
  const lab = (lang, sec, item) => { i18n.setMessages(lang, lang === 'de' ? DE : EN); return m.fieldsOf(sec, item).map((x) => x.label); };
  assert.deepStrictEqual(lab('de', 'triggers', { type: 'event' }).slice(0, 3), ['Gerätewert oder Variable', 'Attribut', 'Vergleich']);
  assert.deepStrictEqual(lab('en', 'triggers', { type: 'event' }).slice(0, 3), ['Device value or variable', 'Attribute', 'Comparison']);
  assert.deepStrictEqual(m.fieldsOf('meta', {}).find((x) => x.key === 'cooldownSeconds').label, 'Cooldown (seconds)');
  i18n.setMessages('de', DE);
  assert.strictEqual(m.fieldsOf('meta', {}).find((x) => x.key === 'cooldownSeconds').label, 'Sperrzeit (Sekunden)');
  const ne = m.fieldsOf('conditions', { kind: 'device' }).find((x) => x.key === 'op').options;
  assert.deepStrictEqual(ne.map(([v]) => v), ['<', '<=', '>', '>=', '=', '!='], 'option values stay');
  assert.strictEqual(ne[5][1], 'ist nicht');
  assert.deepStrictEqual(m.fieldsOf('triggers', { type: 'keypress' }).find((x) => x.key === 'events').options.map(([, l]) => l)[0], 'kurz gedrückt');
  assert.ok(m.fieldsOf('triggers', { type: 'event', entityId: 'x' }).filter((x) => x.adv).map((x) => x.key).includes('hysteresis'), 'Toleranz sits under More');
  assert.ok(m.fieldsOf('triggers', { type: 'event', entityId: 'x' }).filter((x) => x.adv).map((x) => x.key).includes('attr'), 'attribute is advanced');
  assert.ok(/Kopie/.test(m.copyRule({ name: 'N' }, DE['rules.copySuffix']).name), 'the editor passes the German copy suffix');
  assert.ok(/^Das ist kein gültiges JSON/.test(m.importRule('nope').error) && !/Not valid/.test(m.importRule('nope').error));
  assert.strictEqual(m.whyNot({ fired: false, trace: [] }), 'Zu diesem Zeitpunkt löst kein Auslöser aus');
  i18n.setMessages('en', EN);
  assert.strictEqual(m.whyNot({ fired: false, trace: [] }), 'no trigger fires at this time');
  i18n.setMessages('de', DE);

  for (const type of ['switch', 'dim']) assert.ok(m.fieldsOf('actions', { type }, {}).some((x) => x.key === 'onForS'), type + ' has onForS');
  for (const type of ['shutter', 'lock', 'message']) assert.ok(!m.fieldsOf('actions', { type }, {}).some((x) => x.key === 'onForS'), type + ' has no onForS');
  { // push action: temporary flag is an editable select, shown as "message" while the key is absent
    const p = { type: 'push', recipientType: 'user', recipientId: 'u1', body: 'x', temporary: true };
    assert.ok(m.card('actions', p).editable, 'temporary push stays an editable card');
    const kind = (item) => m.fieldsOf('actions', item, {}).find((x) => x.key === 'temporary');
    const absent = kind({ ...p, temporary: undefined });
    assert.ok(absent && absent.value === undefined && absent.def === false, 'absent key: form default is Nachricht, the rule is untouched');
    assert.strictEqual(m.applyField({ type: 'push', recipientType: 'user', recipientId: 'u1', body: 'x' }, kind(p), 'true').temporary, true);
    assert.strictEqual(m.applyField(p, kind(p), 'false').temporary, false);
    for (const k of ['rules.f.pushKind', 'rules.o.pushKind.message', 'rules.o.pushKind.temporary']) assert.ok(DE[k] && EN[k] && DE[k] !== EN[k], k);
  }
  console.log(`rules-form-test: ok (${fixture.length} fixture rules, ${legacy} legacy normalised, editable cards ${JSON.stringify(editable)})`);
})().catch((e) => { console.error(e); process.exit(1); });
