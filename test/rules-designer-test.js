'use strict';
// Rules designer helpers: model (import/export/copy/search), POST /api/v1/rules/describe, simulate labels, static guard.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { createRulesRoutes } = require('../lib/web/rulesApi');
const { describeAction, describeTrigger } = require('../lib/rules/simulator');
const fixture = require('./fixtures/rules.json');

const staticDir = path.join(__dirname, '../lib/web/admin-static');

(async () => {
  const m = await import(pathToFileURL(path.join(staticDir, 'rules-model.mjs')).href);

  // model helpers
  assert.ok(m.matchTerms('Kitchen light Switch', 'kit  SWITCH') && !m.matchTerms('Kitchen light', 'kit door') && m.matchTerms('x', ''));
  assert.deepStrictEqual(m.importRule('nope').error !== undefined, true);
  assert.ok(m.importRule('[]').error && m.importRule('1').error);
  const imp = m.importRule(JSON.stringify({ rule: { id: 'x', name: 'A', enabled: true, position: 3, lastFired: 1, managedBy: 'climate', triggers: [] } }));
  assert.deepStrictEqual(imp.rule, { name: 'A', triggers: [], enabled: false });
  assert.ok(m.importRule('{"name":"o","triggers":[{"deviceId":"D"}]}').note, 'old export noted');
  assert.strictEqual(m.importRule('{"name":"n","triggers":[{"entityId":"e"}]}').note, '');
  const ex = m.exportRule({ name: 'Ärger: Licht!' });
  assert.ok(/^rule-[a-z0-9-]+\.json$/.test(ex.name) && JSON.parse(ex.text).name === 'Ärger: Licht!');
  const cp = m.copyRule({ id: 'i', name: 'N', enabled: true, lastFired: 5, triggers: [] });
  assert.deepStrictEqual(cp, { name: 'N (copy)', enabled: false, triggers: [] });
  assert.strictEqual(m.META.find((x) => x.key === 'category').list, 'rd-categories');

  // describe + simulate
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', [
    { deviceId: 'S', channelIndex: 1, field: 'on', capability: 'switch', name: 'Name S', value: false },
    { deviceId: 'L', channelIndex: 1, field: 'lockState', capability: 'lock', name: 'Front door', value: 'LOCKED' },
  ]);
  const sw = registry.idFor('hm', 'S', 1, 'on');
  const lock = registry.idFor('hm', 'L', 1, 'lockState');
  const variables = new Variables({ db, bus });
  variables.save({ id: 'v1', name: 'Guests', type: 'boolean', value: true });
  const calendar = new Calendar({ db });
  let allowUnlock = false;
  const runtime = { webhookSettings: () => ({ allowUnlock }) };
  const store = new RuleStore({ db, bus });
  const route = createRulesRoutes({ store, registry, calendar, variables, groups: new Groups({ db, registry }), notify: new Notify({ db }), runtime });
  const call = async (p, obj, raw) => {
    const out = {};
    await route({ method: 'POST' }, {}, { url: p, params: new URLSearchParams(), rawBody: raw !== undefined ? raw : JSON.stringify(obj), json: (o, s = 200) => { out.status = s; out.body = o; } });
    return out;
  };
  const rule = {
    name: 'R', triggers: [{ type: 'manual' }, { type: 'webhook', name: 'hook' }],
    branches: [
      { conditions: [], actions: [{ type: 'switch', entityId: sw, on: true }] },
      { conditions: [{ kind: 'variable', varId: 'v1', op: '=', value: true }], actions: [{ type: 'lock', entityId: lock, targetLockState: 'UNLOCKED' }] },
    ],
  };
  const d = (await call('/api/v1/rules/describe', { rule })).body;
  assert.deepStrictEqual(d.triggers, ['Manuell', 'Webhook „hook"']);
  assert.strictEqual(d.branches[0].label, 'WENN 1');
  assert.strictEqual(d.branches[0].when, 'ohne Bedingung');
  assert.strictEqual(d.branches[0].actions[0], 'Name S → ein', 'switch text with live name');
  assert.ok(d.branches[1].conditions[0].includes('Guests'), 'variable name filled');
  assert.ok(d.branches[1].actions[0].includes('Front door'));
  const msgs = d.warnings.map((w) => `${w.path}|${w.message}`);
  assert.ok(msgs.some((x) => x.startsWith('branches[1]|never runs')), 'unreachable branch');
  assert.ok(msgs.some((x) => x.includes('unlocks a door')) && msgs.some((x) => x.startsWith('triggers|Webhook')), 'unlock + webhook');
  // every validator / describe warning carries a code with a German and an English catalogue text (the editor shows t('rules.warn.<code>'))
  const i18n = require('../lib/core/i18n');
  const codes = new Set(d.warnings.map((w) => w.code));
  for (const w of [...d.warnings, ...(await call('/api/v1/rules/describe', { rule: { ...rule, branches: [{ conditions: [], actions: [] }], importNotes: [{ path: 'x', message: 'm' }] } })).body.warnings]) { assert.ok(w.code, `warning without code: ${w.message}`); codes.add(w.code); }
  assert.deepStrictEqual([...codes].sort(), ['import', 'neverRuns', 'noActions', 'unlocksDoor', 'webhookNoUnlock']);
  for (const c of codes) { const de = i18n.t('de', `rules.warn.${c}`); const en = i18n.t('en', `rules.warn.${c}`); assert.ok(de !== `rules.warn.${c}` && en !== `rules.warn.${c}` && de !== en, `rules.warn.${c} in both catalogues`); }
  assert.strictEqual(require('../lib/rules/schema').validateRule({ name: 'n', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [] }] }, { registry: { get: () => null }, variables: { get: () => null }, groups: { get: () => null }, calendar: {}, notify: {} }).warnings[0].code, 'noActions');
  allowUnlock = true;
  assert.ok(!(await call('/api/v1/rules/describe', rule)).body.warnings.some((w) => w.path === 'triggers'), 'bare rule body accepted; webhook warning off');
  assert.strictEqual((await call('/api/v1/rules/describe', [], '[]')).status, 400);
  assert.strictEqual((await call('/api/v1/rules/describe', null, 'nope')).status, 400);
  // never throws: fixtures and junk
  const junk = [{}, { triggers: 'x', branches: 'y' }, { branches: [null, 3, { conditions: 'x', actions: 'y' }, { conditions: [null, { kind: 'group', conditions: 'str' }], actions: [null, 7, { type: 'nope' }] }], triggers: [null, 5] }, { branches: [{ conditions: [{ kind: 'group' }] }] }];
  for (const r of [...(Array.isArray(fixture) ? fixture : fixture.rules || []), ...junk]) {
    const res = await call('/api/v1/rules/describe', { rule: r });
    assert.strictEqual(res.status, 200, JSON.stringify(r).slice(0, 80));
    assert.ok(Array.isArray(res.body.triggers) && Array.isArray(res.body.branches) && Array.isArray(res.body.warnings));
  }
  assert.strictEqual(store.list().length, 0, 'describe stores nothing');

  const sim = (await call('/api/v1/rules/simulate', { rule: { ...rule, branches: [rule.branches[0]] }, input: { webhook: 'hook' } })).body;
  assert.ok(sim.trace.some((t) => String(t.text).includes('Name S → ein')), 'simulate trace uses the registry name');

  // simulator texts
  assert.strictEqual(describeAction({ type: 'switch', on: false }), 'Schalten → aus');
  assert.strictEqual(describeAction({ type: 'switch', on: 'toggle', label: 'X' }), 'X → umschalten');
  assert.strictEqual(describeTrigger({ type: 'manual' }), 'Manuell');
  assert.strictEqual(describeTrigger({ type: 'weird' }), 'weird');

  // pass 2: picker list, typed values, boundaries, day presets
  const ents = [
    { id: 'a', name: 'Lamp', alias: 'Reading light', room: 'Living', capability: 'switch', field: 'on', connector: 'hm', text: 'on' },
    { id: 'b', name: 'Blind', room: 'Living', capability: 'shutter', field: 'shutterLevel', text: '40 %' },
    { id: 'c', name: 'Door button', room: '', capability: 'button', field: 'keypress' },
    { id: 'd', name: 'Temp', room: 'Bath', capability: 'temperature', field: 'actualTemperature', unit: 'C', state: { available: false } },
  ];
  const ids = (r) => r.groups.flatMap((g) => g.items.map((i) => i.id)).sort();
  assert.deepStrictEqual(ids(m.pickList(ents, { caps: ['switch', 'shutter'] })), ['a', 'b'], 'caps are a hard filter');
  assert.deepStrictEqual(ids(m.pickList(ents, { hint: ['button'] })), ['c'], 'the hint filters softly');
  assert.strictEqual(m.pickList(ents, { hint: ['button'], all: true }).total, 4, 'all lifts the hint');
  assert.deepStrictEqual(ids(m.pickList(ents, { caps: ['button'], hint: ['switch'], all: true })), ['c'], 'all never lifts caps');
  assert.deepStrictEqual(ids(m.pickList(ents, { q: 'living  SWITCH' })), ['a'], 'multi-word search over room and type');
  assert.deepStrictEqual(ids(m.pickList(ents, { q: 'reading' })), ['a'], 'alias is searched');
  assert.deepStrictEqual(m.pickList(ents).groups.map((g) => g.name), ['Bath', 'Living', 'No room'], 'No room last');
  assert.deepStrictEqual(m.pickList(ents, { by: 'type' }).groups.map((g) => g.name), ['button', 'shutter', 'switch', 'temperature']);
  assert.deepStrictEqual(m.pickList([...ents, { id: 'h', name: 'Lamp', capability: 'colour', connector: 'hue' }], { by: 'connector' }).groups.map((g) => g.name), ['hm', 'hue'], 'grouping by connector, no connector counts as hm');
  const lim = m.pickList(ents, { limit: 2 });
  assert.deepStrictEqual([lim.total, lim.shown, ids(lim).length], [4, 2, 2], 'limit counts');
  const flagged = m.pickList(ents, { used: new Set(['a']) }).groups.flatMap((g) => g.items);
  assert.deepStrictEqual([flagged.find((i) => i.id === 'a').used, flagged.find((i) => i.id === 'b').used, flagged.find((i) => i.id === 'd').available], [true, false, false]);
  assert.deepStrictEqual(ids(m.pickList(ents, { extra: [{ id: 'var:v', label: 'Guests', room: 'Variables', capability: 'variable' }], q: 'guests' })), ['var:v']);
  assert.strictEqual(m.pickList(Array.from({ length: 200 }, (_, k) => ({ id: `x${k}`, name: `n${k}`, capability: 'switch' }))).shown, 80, 'default cap is 80');

  assert.deepStrictEqual([m.typeForEntity('triggers', { capability: 'button' }), m.typeForEntity('triggers', { capability: 'switch' }), m.typeForEntity('triggers', 'var:x')], ['keypress', 'event', 'event']);
  assert.deepStrictEqual([m.typeForEntity('conditions', { capability: 'switch' }), m.typeForEntity('conditions', 'var:x')], ['device', 'variable']);
  assert.deepStrictEqual(['switch', 'dimmer', 'colour', 'shutter', 'setpoint', 'lock'].map((c) => m.typeForEntity('actions', { capability: c })), ['switch', 'dim', 'dim', 'shutter', 'heating', 'lock']);
  assert.strictEqual(m.typeForEntity('actions', { kind: 'shutter' }), 'shutter', 'a group is typed by its kind');
  assert.strictEqual(m.typeForEntity('actions', { capability: 'temperature' }), null);
  assert.strictEqual(m.typeForEntity('actions', 'var:x'), 'variable');
  assert.deepStrictEqual(m.prefill('conditions', { kind: 'device', op: '=' }, 21.5), { kind: 'device', op: '<', value: 21.5 }, 'numbers get <');
  assert.deepStrictEqual(m.prefill('conditions', { kind: 'device', op: '=' }, true), { kind: 'device', op: '=', value: true });
  assert.deepStrictEqual(m.prefill('conditions', { kind: 'device', op: '>', value: 3 }, 9), { kind: 'device', op: '>', value: 3 }, 'only an empty value');
  assert.deepStrictEqual(m.prefill('actions', { type: 'switch' }, 1), { type: 'switch' });
  assert.deepStrictEqual(m.valueHints({ field: 'windowState', capability: 'x' }).options, ['OPEN', 'TILTED', 'CLOSED']);
  assert.deepStrictEqual([m.valueHints({ capability: 'switch' }).options, m.valueHints({ capability: 'shutter', unit: '' }).unit, m.valueHints({ capability: 'temperature', unit: 'C' }).unit], [['true', 'false'], '%', 'C']);

  const engine = require('../lib/rules/engine');
  for (const s of ['08:30', 'sunrise', 'sunset+45', 'sunrise-15', '', 'junk']) assert.deepStrictEqual(m.parseBoundary(s), engine.parseBoundary(s), `parseBoundary ${s}`);
  const { validateRule } = require('../lib/rules/schema');
  const lenient = { registry: { get: () => ({}) }, variables: { get: () => ({}) }, groups: { get: () => ({}) }, calendar: {}, notify: {} };
  for (const b of [{ ref: 'fixed', fixed: '07:05' }, { ref: 'sunrise', offsetMin: 0 }, { ref: 'sunset', offsetMin: 30 }, { ref: 'sunrise', offsetMin: -90 }]) {
    const out = m.formatBoundary(b);
    assert.deepStrictEqual(validateRule({ name: 'n', triggers: [{ type: 'manual' }], branches: [{ conditions: [{ kind: 'time', from: out, to: '23:00' }], actions: [] }] }, lenient).errors, [], out);
    assert.strictEqual(m.formatBoundary(m.parseBoundary(out)), out, 'boundary round trip');
  }
  assert.deepStrictEqual(m.DAY_ORDER, [1, 2, 3, 4, 5, 6, 0], 'Monday first');
  assert.deepStrictEqual(m.DAY_PRESETS.map(([, d]) => d), [[0, 1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5], [0, 6]]);
  assert.strictEqual(m.fieldsOf('conditions', { kind: 'time', from: '08:00', to: '20:00' })[0].input, 'boundary');
  assert.strictEqual(m.fieldsOf('actions', { type: 'colorTemperature' }).find((x) => x.key === 'value').list, 'rd-kelvin');

  // pass 3: undo history, simulator wording, live mode writes no log row
  const hs = m.createHistory(3);
  assert.ok(!hs.canUndo && hs.undo('x') === null && hs.redo('x') === null);
  hs.record('a'); hs.record('b');
  assert.strictEqual(hs.undo('c'), 'b');
  assert.ok(hs.canRedo && hs.redo('b') === 'c');
  hs.record('x'); assert.ok(!hs.canRedo, 'a new change clears redo');
  const h2 = m.createHistory(2);
  ['1', '2', '3'].forEach((x) => h2.record(x));
  assert.deepStrictEqual([h2.undo('4'), h2.undo('3'), h2.undo('2')], ['3', '2', null], 'limit drops the oldest');
  const h3 = m.createHistory();
  h3.record('t0', { typing: true, now: 1000 }); h3.record('t1', { typing: true, now: 1500 }); h3.record('t2', { typing: true, now: 2100 });
  assert.deepStrictEqual([h3.undo('t3'), h3.undo('t2'), h3.undo('t1')], ['t2', 't0', null], 'typing: one snapshot per second');
  h3.clear(); assert.ok(!h3.canUndo && !h3.canRedo);
  assert.strictEqual(m.whyNot({ fired: true, trace: [] }), '');
  assert.strictEqual(m.whyNot({ fired: false, trace: [{ verdict: 'OK', scope: 'a', text: 'b' }, { verdict: 'DENIED', scope: 'Bedingung 1', text: 'Temperatur < 20', fact: 'ist 22' }, { verdict: 'DENIED', scope: 'Ergebnis', text: 'kein Zweig' }] }), 'Bedingung 1: Temperatur < 20 (ist 22)');
  assert.strictEqual(m.whyNot({ fired: false, trace: [{ verdict: 'SKIP', scope: 'Auslöser 1', text: 'x', fact: '' }] }), 'no trigger fires at this time');
  assert.deepStrictEqual(Object.keys(m.VERDICT), ['OK', 'DENIED', 'SKIP', 'SIM']);
  assert.deepStrictEqual([m.VERDICT.DENIED[0], m.VERDICT.OK[0]], ['Failed', 'Passed'], 'words, not only colour');
  const ents3 = [{ id: 'e1', name: 'Lamp', lease: { until: 0 } }, { id: 'e2', name: 'Free' }, { id: 'e3', alias: 'Grp member', lease: {} }];
  assert.deepStrictEqual(m.holdNotes([{ entityId: 'e1' }, { entityId: 'e2' }, null, { entityId: 'g' }], ents3, [{ id: 'g', members: ['e3'] }], true).map((x) => x.split(' is on')[0]), ['Lamp', 'Grp member']);
  assert.deepStrictEqual(m.holdNotes([{ entityId: 'e1' }], ents3, [], false), [], 'respectOverride off: no notes');
  const logTotal = () => store.queryLog({}).total;
  const before = logTotal();
  const bare = { ...rule, branches: [rule.branches[0]] };
  assert.strictEqual((await call('/api/v1/rules/simulate', { rule: bare, input: { webhook: 'hook' } })).status, 200);
  assert.strictEqual(logTotal(), before, 'live mode (no id) writes no log row');
  await call('/api/v1/rules/simulate', { rule: { ...bare, id: 'rid' }, input: { webhook: 'hook' } });
  assert.strictEqual(logTotal(), before + 1, 'an explicit simulation of a saved rule still logs');

  assert.deepStrictEqual([m.layoutMode({ branches: [{ conditions: [], actions: [] }] }), m.layoutMode({ branches: [] }), m.layoutMode({}), m.layoutMode(null), m.layoutMode({ branches: [{ conditions: [{}] }, { conditions: [] }] }), m.layoutMode({ branches: [{}, {}, {}] })], ['flat', 'flat', 'flat', 'flat', 'branches', 'branches']);

  // legacySettings: only whitelisted, type-checked paths; secrets in the same file never show up
  {
    const cfg = { holidays: { region: 'BY', includeChristmasEveAndNewYearsEve: true, other: 'x' }, seasons: { springStartMonth: 3, summerStartMonth: 13, autumnStartMonth: '9' }, cooldownSeconds: 30, backup: { scheduleHour: 3, scheduleMinute: 15, retentionDays: 14, smb: { password: 'FAKE-SMB-PASS' } }, astro: { source: 'local' },
      auth: { password: 'FAKE-AUTH' }, deviceKey: 'FAKE-DEVICE-KEY', doorLockPins: { a: '0000' }, smtp: { pass: 'FAKE-SMTP' }, push: { key: 'FAKE-PUSH' }, externalSources: [{ token: 'FAKE-TOKEN' }] };
    const out = m.legacySettings(cfg);
    const json = JSON.stringify(out);
    for (const bad of ['FAKE-', '0000', 'smb', 'auth', 'smtp']) assert.ok(!json.includes(bad), `no ${bad}`);
    assert.deepStrictEqual(out.map((x) => x.labelKey), ['holidays_region', 'holidays_includeChristmasEveAndNewYearsEve', 'seasons_springStartMonth', 'cooldownSeconds', 'backup_scheduleHour', 'backup_scheduleMinute', 'backup_retentionDays', 'astro_source'].map((k) => `migrate.settings.${k}`), 'whitelist only; invalid values dropped');
    assert.ok(out.every((x) => typeof x.value === 'string' && /^\//.test(x.href)));
    assert.deepStrictEqual([m.legacySettings(null), m.legacySettings([]), m.legacySettings('x')], [[], [], []]);
  }

  // legacyBatches: tables first, every body under the limit, oversized rule listed, bad shapes refused
  {
    const bytes = (o) => Buffer.byteLength(JSON.stringify(o));
    const mkRule = (i, pad = 0) => ({ id: `r${i}`, name: `Rule ${i}`, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'message', text: 'ä'.repeat(pad || 300) }] }] });
    const rules = Array.from({ length: 800 }, (_, i) => mkRule(i));
    rules.push(mkRule('big', 70000));
    const exp = { version: 2, rules, variables: [{ id: 'v', name: 'V', type: 'string' }], groups: [], timeProfiles: [], calendarEvents: [] };
    assert.ok(bytes(exp) > 200000);
    const lb = m.legacyBatches(exp, 60000);
    assert.deepStrictEqual(Object.keys(lb.batches[0]), ['variables'], 'tables first');
    assert.ok(lb.batches.every((b) => bytes(b) <= 60000));
    assert.deepStrictEqual(lb.tooBig, ['Rule big']);
    assert.strictEqual(lb.batches.slice(1).reduce((s, b) => s + b.rules.length, 0), 800);
    assert.strictEqual(lb.count, 801);
    assert.strictEqual(m.legacyBatches(mkRule(1)).batches[0].rules.length, 1, 'single rule');
    assert.strictEqual(m.legacyBatches([mkRule(1), mkRule(2)]).batches[0].rules.length, 2, 'list of rules');
    assert.ok(m.legacyBatches('x').error && m.legacyBatches({}).error && m.legacyBatches(null).error);
    assert.ok(m.legacyBatches({ rules: [], variables: [{ pad: 'x'.repeat(70000) }] }, 60000).error, 'tables too big');
  }

  // page views: hash <-> view
  for (const [h, r] of [['', { view: 'list' }], ['#x', { view: 'list' }], ['#new', { view: 'editor', isNew: true }], ['#editor', { view: 'editor' }], ['#rule=a%20b', { view: 'editor', rule: 'a b' }], ['#ai-draft=d-1', { view: 'editor', draft: 'd-1' }],
    ['#sim', { view: 'sim' }], ['#sim=r1', { view: 'sim', rule: 'r1' }], ['#log=r1', { view: 'log', rule: 'r1' }], ['#rule=%E0%A4%A', { view: 'list' }]]) assert.deepStrictEqual(m.parseRoute(h), r, h);
  assert.deepStrictEqual([m.routeHash('list', { id: 'r' }), m.routeHash('editor', { id: 'a b' }), m.routeHash('editor', { loaded: true }), m.routeHash('editor', {}), m.routeHash('editor', { draft: 'd1', loaded: true }), m.routeHash('sim', { id: 'r1' }), m.routeHash('log', {})],
    ['', '#rule=a%20b', '#new', '#editor', '#ai-draft=d1', '#sim=r1', '#log']);
  for (const h of ['#rule=a%20b', '#new', '#sim=r1', '#log', '#editor']) { const r = m.parseRoute(h); assert.strictEqual(m.routeHash(r.view, { id: r.rule, draft: r.draft, loaded: r.isNew }), h, h); }

  // static guard: browser modules never build HTML from strings
  for (const f of ['rules-editor.mjs', 'rules-model.mjs', 'rules-picker.mjs']) assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|eval\(/.test(fs.readFileSync(path.join(staticDir, f), 'utf8')), f);
  {
    const row = (name, cat, enabled, pos, fired) => ({ name, cat, enabled, pos, fired });
    const rs = [row('b', '', true, '2', ''), row('A', 'x', false, '1', '500'), row('c', 'a', true, '3', '900'), row('a2', '', false, '4', '')];
    const names = (k, d) => m.sortRuleRows(rs, k, d).map((r) => r.name).join();
    assert.deepStrictEqual(m.RULE_SORTS, ['position', 'name', 'lastFired', 'enabled', 'category']);
    assert.strictEqual(names('position', 'asc'), 'A,b,c,a2'); assert.strictEqual(names('position', 'desc'), 'a2,c,b,A');
    assert.strictEqual(names('name', 'asc'), 'a2,A,b,c'.replace('a2,A', 'A,a2')); assert.strictEqual(names('name', 'desc'), 'c,b,a2,A');
    assert.strictEqual(names('lastFired', 'asc'), 'A,c,a2,b'); assert.strictEqual(names('lastFired', 'desc'), 'c,A,a2,b');
    assert.strictEqual(names('enabled', 'asc'), 'A,a2,b,c'); assert.strictEqual(names('enabled', 'desc'), 'b,c,A,a2');
    assert.strictEqual(names('category', 'asc'), 'c,A,a2,b'); assert.strictEqual(names('category', 'desc'), 'A,c,a2,b');
    assert.strictEqual(names('bogus', 'asc'), names('position', 'asc'));
    assert.strictEqual(rs[0].name, 'b', 'input not mutated');
    // default sort is by name: natural numbers, umlauts, case; groups alphabetical, empty category last
    assert.strictEqual(m.RULE_SORT_DEFAULT, 'name');
    const nat = [row('Raffstore 4 - Tür Zu', 'Wintergarten', true, '1', ''), row('raffstore 10', 'Wintergarten', true, '2', ''), row('Raffstore 1-3 - Hoch', 'Wintergarten', true, '3', ''), row('Ärger', '', true, '4', ''), row('Zoo', 'Bad', true, '5', ''), row('Raffstore 4 - Tür Auf', 'Wintergarten', true, '6', '')];
    const sorted = m.sortRuleRows(nat, m.RULE_SORT_DEFAULT, 'asc');
    assert.deepStrictEqual(m.groupRuleRows(sorted).map((g) => `${g.cat}:${g.rows.map((r) => r.name).join('|')}`), ['Bad:Zoo', 'Wintergarten:Raffstore 1-3 - Hoch|Raffstore 4 - Tür Auf|Raffstore 4 - Tür Zu|raffstore 10', ':Ärger']);
  }
  {
    const rows = [{ hay: 'Licht Bad', cat: 'Haus' }, { hay: 'Licht Flur', cat: '' }, { hay: 'Rollo', cat: 'Haus' }, { hay: 'Heizung', cat: 'Klima' }];
    const f = (o) => m.filterRuleRows(rows, o).map((r) => r.hay).join('|');
    assert.strictEqual(f({ q: 'licht' }), 'Licht Bad|Licht Flur', 'text only');
    assert.strictEqual(f({ cat: 'Haus' }), 'Licht Bad|Rollo', 'category only');
    assert.strictEqual(f({ q: 'licht', cat: 'Haus' }), 'Licht Bad', 'both');
    assert.strictEqual(f({ cat: m.NO_CAT }), 'Licht Flur', 'none category');
    assert.strictEqual(f({ q: 'rollo', cat: 'Klima' }), '', 'no match');
    assert.strictEqual(f({}), 'Licht Bad|Licht Flur|Rollo|Heizung', 'empty');
    assert.strictEqual(m.filterRuleRows([], { q: 'x', cat: 'y' }).length, 0);
  }

  // --- issues helpers: rowOfPath parity, errorText/errorShort, groupRuleRows ---
  {
    const { validateRule, rowOfPath } = require('../lib/rules/schema');
    const i18n = await import(pathToFileURL(path.join(staticDir, '../app/i18n.mjs')).href);
    const DE = (await import(pathToFileURL(path.join(staticDir, '../app/i18n-de.mjs')).href)).default;
    const EN = (await import(pathToFileURL(path.join(staticDir, '../app/i18n-en.mjs')).href)).default;
    const ents = Object.fromEntries(['switch', 'dimmer', 'shutter', 'lock'].map((c) => [`e-${c}`, { id: `e-${c}`, capability: c }]));
    const deps2 = {
      registry: { get: (id) => ents[id] || null },
      variables: { get: () => null },
      groups: { get: (id) => (id === 'g-sw' ? { id, kind: 'switch' } : id === 'g-lock' ? { id, kind: 'lock' } : null) },
      calendar: { getTimeProfile: () => null, getCalendarEvent: () => null },
      notify: { getPushUser: () => null, getPushGroup: () => null },
    };
    const long = 'x'.repeat(2100);
    const bads = [
      { cooldownSeconds: -1, triggers: [{ type: 'bogus' }, { type: 'time', at: '99:99' }, { type: 'keypress', entityId: 'nope' }],
        branches: [{ conditions: [{ kind: 'device', entityId: 'nope', op: '?' }, { kind: 'group', conditions: [{ kind: 'weekday', days: 'x' }, { kind: 'group', conditions: [] }] }],
          actions: [{ type: 'message', text: '' }, { type: 'push', recipientType: 'user', recipientId: 'zz' }, { type: 'dim', entityId: 'e-dimmer', level: 500 }] }, 5] },
      { name: '', triggers: [] },
      { name: 'n', triggers: [{ type: 'time', profileId: 'nope' }, { type: 'time', mode: 'interval', everyMin: 0 }, { type: 'time', mode: 'once', date: 'x' },
        { type: 'device', entityId: 'e-switch', hysteresis: -1 }, { type: 'webhook', name: 'Bad Name' }, { type: 'manual', note: long }],
      branches: [{ conditions: [{ kind: 'variable', varId: 'nope' }, { kind: 'variable' }, { kind: 'calendar', eventId: 'nope' }],
        actions: [{ type: 'email' }, { type: 'switch', entityId: 'e-lock', on: true }, { type: 'lock', entityId: 'g-lock', targetLockState: 'LOCKED' }, { type: 'dim', entityId: 'g-sw', level: 5 },
          { type: 'shutter', entityId: 'nope', level: 5 }, { type: 'switch', on: true, onForMin: 0 }, { type: 'message', text: long }] }] },
    ];
    const msgs = bads.flatMap((b) => validateRule(b, deps2).errors);
    const paths = ['', 'name', 'triggers', 'branches', 'branches[0].actions', 'branches[0].conditions[1].conditions[0].days', 'triggers[0].__proto__', 'x[0]', '[0]', ...msgs.map((e) => e.path)];
    for (const p of paths) assert.strictEqual(m.rowOfPath(p), rowOfPath(p), `rowOfPath ${p}`);
    assert.strictEqual(rowOfPath('triggers[1].entityId'), 'triggers[1]');
    assert.strictEqual(rowOfPath('branches[0].conditions'), 'branches[0]');
    assert.strictEqual(rowOfPath('branches[0].conditions[1].conditions[0].days'), 'branches[0].conditions[1].conditions[0]');
    assert.strictEqual(rowOfPath('branches[0].actions[2].level'), 'branches[0].actions[2]');
    assert.strictEqual(rowOfPath('name'), 'name');
    assert.strictEqual(rowOfPath('[0]'), '');
    assert.strictEqual(rowOfPath('triggers[0].__proto__'), 'triggers[0]');

    // pattern rot guard: every table pattern still matches a real validator message
    const all = msgs.map((e) => e.message).concat(validateRule({ name: 'n', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'push', recipientType: 'group', recipientId: 'q', text: 'x' }, { type: 'switch', entityId: 'g-nope', on: true }, { type: 'message', text: 'x', level: undefined }] }] }, deps2).errors.map((e) => e.message))
      .concat(validateRule({ name: 'x'.repeat(121), category: 'y'.repeat(121), triggers: [] }, deps2).errors.map((e) => e.message)); // name / category too long
    assert.ok(m.ERR_PATTERNS.length >= 17);
    for (const re of m.ERR_PATTERNS) assert.ok(all.some((x) => re.test(x)), `no real message matches ${re}`);

    for (const [lang, cat, want] of [['de', DE, ['Gerät wählen', 'Erlaubt: 0 bis 100']], ['en', EN, ['Pick a device', 'Allowed: 0 to 100']]]) {
      i18n.setMessages(lang, cat); // also makes it the current language
      assert.strictEqual(m.errorText('unknown entity undefined'), want[0]);
      assert.strictEqual(m.errorShort('unknown entity undefined'), want[0]);
      assert.strictEqual(m.errorText('level must be 0-100'), want[1]);
    }
    i18n.setMessages('de', DE);
    // unknown messages stay as they are; the id travels only as a parameter
    assert.strictEqual(m.errorText('something odd'), 'something odd');
    const evil = m.errorText('unknown entity "<img src=x>"');
    assert.strictEqual(typeof evil, 'string');
    assert.ok(evil.includes('<img src=x>'), 'id shown verbatim as text (rendered with textContent)');
    assert.ok(!/entity/.test(evil), 'translated');
    assert.notStrictEqual(m.errorShort('unknown entity "abc"'), m.errorText('unknown entity "abc"'));
    assert.strictEqual(m.errorShort('whatever'), m.errorShort('nope again'));
    // every key exists in DE and EN and differs
    const keys = Object.keys(DE).filter((k) => k.startsWith('rules.err.') || k.startsWith('rules.ui.iss.'));
    assert.ok(keys.length >= 21);
    for (const k of keys) assert.ok(EN[k] && DE[k] !== EN[k], k);
    for (const k of Object.keys(EN).filter((k) => k.startsWith('rules.err.') || k.startsWith('rules.ui.iss.'))) assert.ok(DE[k], `${k} in DE`);

    const rows = [{ id: 1, cat: 'b' }, { id: 2, cat: '' }, { id: 3, cat: 'A' }, { id: 4, cat: 'b' }, { id: 5, cat: 'a10' }, { id: 6, cat: 'a2' }];
    const copy = JSON.stringify(rows);
    const g = m.groupRuleRows(rows);
    assert.deepStrictEqual(g.map((x) => x.cat), ['A', 'a2', 'a10', 'b', ''], 'base/numeric order, empty last');
    assert.deepStrictEqual(g.find((x) => x.cat === 'b').rows.map((r) => r.id), [1, 4], 'stable');
    assert.strictEqual(JSON.stringify(rows), copy, 'no mutation');
    assert.deepStrictEqual(m.groupRuleRows([]), []);
    assert.deepStrictEqual(m.groupRuleRows([{ id: 1 }]).map((x) => x.cat), ['']);
    // name / category too long: translated with the limit (was shown in English)
    for (const [lang, cat, want] of [['de', DE, 'Höchstens 120 Zeichen'], ['en', EN, 'At most 120 characters']]) {
      i18n.setMessages(lang, cat);
      assert.strictEqual(m.errorText('name must be at most 120 characters'), want);
      assert.strictEqual(m.errorText('category must be text of at most 120 characters'), want);
    }
    i18n.setMessages('de', DE);
  }
  // batch D: compact rows and collapsible branches (source guard; the DOM itself is not run here)
  {
    const ed = fs.readFileSync(path.join(staticDir, 'rules-editor.mjs'), 'utf8');
    for (const x of ["'rtoggle'", "'btoggle'", 'rd-sum', 'rd-btog', 'reveal(', "S.edit.add(pathOfT"]) assert.ok(ed.includes(x), `editor has ${x}`);
    const [de, en] = await Promise.all(['de', 'en'].map((l) => import(pathToFileURL(path.join(__dirname, `../lib/web/app/i18n-${l}.mjs`)).href)));
    const cat = (mod) => mod.default || mod.messages || Object.values(mod).find((v) => v && typeof v === 'object');
    for (const k of ['rules.ui.addShort.conditions', 'rules.ui.addShort.actions', 'rules.ui.nCond.one', 'rules.ui.nCond.other', 'rules.ui.nAct.one', 'rules.ui.nAct.other', 'rules.ui.afterS']) {
      assert.ok(cat(de)[k] && cat(en)[k] && cat(de)[k] !== cat(en)[k], `i18n ${k}`);
    }
  }
  const DE_E = (await import(pathToFileURL(path.join(staticDir, '../app/i18n-de.mjs')).href)).default;
  const EN_E = (await import(pathToFileURL(path.join(staticDir, '../app/i18n-en.mjs')).href)).default;
  // batch E: issues bar, jump and narrow CSS (source guards; the DOM itself is not run here)
  {
    const ed = fs.readFileSync(path.join(staticDir, 'rules-editor.mjs'), 'utf8');
    for (const x of ['function paintIssues', 'function jumpNext', 'function reveal(', 'S.fresh', 'rd-idet', 'rd-pchip', "$('#rd-wchip')", 'errorShort(', 'rd-ichip', 'rd-bad', 'a[data-target]']) assert.ok(ed.includes(x), `editor has ${x}`);
    for (const x of ['showErrors', 'revealRow', 'rules.ui.problems', 'rules.ui.editing']) assert.ok(!ed.includes(x), `editor no longer has ${x}`);
    assert.ok(/textContent/.test(ed) && !/innerHTML/.test(ed));
    const css = fs.readFileSync(path.join(staticDir, 'admin.css'), 'utf8');
    const narrow = css.slice(css.indexOf('@media (max-width:480px)'));
    assert.ok(narrow.length > 24, 'narrow media query');
    assert.ok(/\.rd-lbl \{[^}]*clip:rect/.test(narrow), 'label hidden by the clip technique, not display:none');
    assert.ok(!/\.rd-lbl[^}]*display:none/.test(css));
    assert.ok(/@media \(pointer:coarse\)[^}]*min-height:44px/.test(css.slice(css.indexOf('rules page: issue chips'))));
    for (const k of ['.rd-ichip.bad', '.rd-ichip.warn', '.rd-bad', '.rd-ibar']) assert.ok(css.includes(k), `css ${k}`);
    assert.ok(!/url\(|@import/.test(css));
    for (const k of ['rules.ui.showDetails', 'rules.ui.chipNote', 'rules.ui.unmapped']) assert.ok(DE_E[k] && EN_E[k] && DE_E[k] !== EN_E[k], `i18n ${k}`);
    for (const k of ['rules.ui.problems.one', 'rules.ui.problems.other', 'rules.ui.editing', 'rules.ui.cascade', 'rules.ui.run', 'rules.ui.lede', 'rules.ui.thenHint']) assert.ok(!(k in DE_E) && !(k in EN_E), `unused key ${k} removed`);
  }
  { // the category input sits in the header next to the name, not under "more options"
    const page = fs.readFileSync(path.join(__dirname, '../lib/web/rulesPage.js'), 'utf8');
    const head = page.slice(page.indexOf('class="rd-head"'));
    assert.ok(head.indexOf('id="f-category"') > head.indexOf('id="f-name"') && head.indexOf('id="f-category"') < head.indexOf('id="rd-state"'), 'category input right after the name');
    assert.ok(head.includes('list="rd-categories"') && head.includes('data-key="category"'));
    const ed = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/rules-editor.mjs'), 'utf8');
    assert.ok(/filter\(\(x\) => x\.key !== 'name' && x\.key !== 'category'\)/.test(ed), 'no duplicate in the meta row');
  }
  console.log('rules-designer-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
