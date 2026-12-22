'use strict';
// Old Advanced Rules export -> v2 rules: mapping, safety (disabled, lock target stripped, enable/run guard), idempotence.
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createRulesRoutes } = require('../lib/web/rulesApi');
const { createLegacyImporter, NOTE, GLOBAL_NOTES } = require('../lib/rules/legacyImport');
const { validateRule } = require('../lib/rules/schema');
const { unlocks } = require('../lib/panels/model');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');
const exp = require('./fixtures/legacy-advanced-rules-export.json');
const single = require('./fixtures/legacy-advanced-rule-single.json');

const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const clone = (o) => JSON.parse(JSON.stringify(o));

(async () => {
  const state = systemState();
  state.devices.WRC2 = { id: 'WRC2', label: 'Taster', modelType: 'HmIP-WRC2', functionalChannels: {
    0: { index: 0, deviceId: 'WRC2', unreach: false, groups: [] },
    1: { index: 1, deviceId: 'WRC2', functionalChannelType: 'SINGLE_KEY_CHANNEL', groups: [], supportedOptionalFeatures: {} } } };

  const mk = () => {
    const db = openDb(':memory:');
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus });
    const calendar = new Calendar({ db });
    const variables = new Variables({ db, bus });
    const groups = new Groups({ db, registry });
    const notify = new Notify({ db });
    const store = new RuleStore({ db, bus });
    return { db, bus, registry, calendar, variables, groups, notify, store };
  };
  const w = mk();
  const { registry, calendar, variables, groups, notify, store, bus, db } = w;
  const deps = { registry, variables, groups, calendar, notify };

  // empty registry: refused
  const empty = mk();
  assert.throws(() => createLegacyImporter(empty).importLegacy({ rules: [] }), (e) => e.status === 409);

  registry.sync('hm', extractEntities(state));
  notify.savePushUser({ id: U(50), name: 'Anna', key: 'test-topic' });
  const imp = createLegacyImporter({ ...deps, store });

  // --- a system export ---
  const res = imp.importLegacy(clone(exp));
  const by = Object.fromEntries(res.rules.map((r) => [r.id, r]));
  assert.strictEqual(res.rules.length, 4);
  assert.deepStrictEqual([res.tables.variables.new, res.tables.groups.new, res.tables.timeProfiles.new, res.tables.calendarEvents.new], [1, 2, 1, 2]);
  assert.ok(res.notes.length >= 5);

  // nothing dropped: step counts equal the old ones
  const oldSteps = (r) => r.triggers.length + r.branches.reduce((s, b) => s + b.actions.length + b.conditions.reduce((t, c) => t + 1 + (c.conditions ? c.conditions.length : 0), 0), 0);
  for (const r of exp.rules) assert.strictEqual(by[r.id].steps, oldSteps(r), r.name);

  // every rule is off, old ids kept, no old-style keys anywhere
  for (const r of exp.rules) {
    const s = store.get(r.id);
    assert.ok(s && s.enabled === false, 'imported switched off');
    assert.ok(Array.isArray(s.importNotes));
    const json = JSON.stringify(s);
    for (const k of ['deviceId', 'channelIndex', 'groupId', 'field', 'group']) assert.ok(!json.includes(`"${k}":`), `${r.name}: no ${k}`);
  }
  assert.strictEqual(by[U(1)].status, 'imported', JSON.stringify(by[U(1)].notes));
  assert.strictEqual(by[U(2)].status, 'imported', JSON.stringify(by[U(2)].notes));
  assert.strictEqual(by[U(3)].status, 'needs-attention');
  assert.strictEqual(by[U(4)].status, 'needs-attention');

  const id = (d, ch, f) => registry.idFor('hm', d, ch, f);
  const r1 = store.get(U(1));
  const r2 = store.get(U(2));
  assert.ok(validateRule(r1, deps).ok && validateRule(r2, deps).ok);
  assert.strictEqual(r1.category, 'Bad');
  assert.strictEqual(r1.cooldownSeconds, 120);
  assert.strictEqual(r1.respectOverride, true);
  assert.strictEqual(r1.triggers[0].entityId, id('CONTACT', 1, 'windowState'));
  assert.deepStrictEqual(r1.triggers[0].dp, { kind: 'enum', options: ['OPEN', 'CLOSED'] });
  assert.strictEqual(r1.branches[0].actions[0].entityId, id('H1', 0, 'setPointTemperature'));
  const temp = id('THERMO', 1, 'actualTemperature');
  assert.strictEqual(r1.branches[0].actions[1].body, `Temp {{${temp}}} Grad`);
  assert.strictEqual(r1.branches[0].actions[1].recipientId, U(50));
  // R2: attrs, combine from the old letters, calendar label dropped, group kept
  const c2 = r2.branches[0].conditions;
  assert.deepStrictEqual(c2.map((c) => c.combine), [undefined, 'AND', 'OR', 'AND', 'AND', 'AND']);
  assert.strictEqual(c2[4].conditions[0].attr, 'tilt');
  assert.strictEqual(c2[4].conditions[1].attr, 'hue');
  assert.strictEqual(c2[4].conditions[1].combine, 'OR');
  assert.deepStrictEqual(c2[3], { kind: 'calendarEvent', eventId: U(14), check: 'today', combine: 'AND' });
  assert.strictEqual(c2[5].varId, U(10));
  assert.strictEqual(r2.triggers[0].profileId, U(13));
  assert.strictEqual(r2.branches.length, 2);
  assert.strictEqual(r2.branches[1].conditions.length, 0);
  const a2 = r2.branches[0].actions;
  assert.strictEqual(a2[0].entityId, U(12));
  assert.strictEqual(a2[0].delayS, 2);
  assert.strictEqual(a2[5].entityId, U(11));
  assert.ok(!('onForMin' in a2[5]));
  assert.deepStrictEqual(a2[7], { type: 'variable', varId: U(10), value: 'true' });

  // every item of R1 and R2 stays editable in the form
  const m = await import(pathToFileURL(path.join(__dirname, '../lib/web/admin-static/rules-model.mjs')).href);
  for (const r of [r1, r2]) {
    const f = m.toForm(r);
    const cards = [...f.triggers, ...f.branches.flatMap((b) => [...b.conditions, ...b.actions])];
    for (const c of cards) assert.ok(c.editable, `${r.name}: ${c.reason}`);
  }

  // tables
  assert.strictEqual(variables.get(U(10)).name, 'Urlaub');
  assert.strictEqual(groups.get(U(11)).members.length, 2);
  assert.ok(res.tables.problems.some((p) => p.includes('GONE')), 'missing group member reported');
  assert.strictEqual(groups.get(U(12)).kind, 'shutter');
  assert.strictEqual(calendar.getTimeProfile(U(13)).at, '06:30');
  assert.strictEqual(calendar.getCalendarEvent(U(15)).source, 'manual');
  assert.ok(res.tables.problems.some((p) => p.includes('school-holiday')));
  // school-holiday conditions validate; a profile's onHoliday is not part of the legacy format and never arrives
  for (const check of ['school', 'schoolTomorrow', 'notSchool', 'notSchoolTomorrow']) {
    assert.ok(validateRule({ name: 'S', triggers: [{ type: 'time', at: '07:00' }], branches: [{ conditions: [{ kind: 'holiday', check }], actions: [] }] }, deps).ok, check);
  }
  assert.ok(!validateRule({ name: 'S', triggers: [{ type: 'time', at: '07:00' }], branches: [{ conditions: [{ kind: 'holiday', check: 'notSchoolX' }], actions: [] }] }, deps).ok, 'unknown check still refused');
  imp.importLegacy({ timeProfiles: [{ id: U(91), name: 'Ferien', mode: 'daily', at: '07:00', onHoliday: { school: true, public: false } }], rules: [] });
  assert.ok(calendar.getTimeProfile(U(91)) && !('onHoliday' in calendar.getTimeProfile(U(91))), 'onHoliday dropped on import');

  // R3: lock step has no target, rule cannot be enabled or run
  const r3 = store.get(U(3));
  assert.ok(!('entityId' in r3.branches[0].actions[0]));
  assert.strictEqual(r3.triggers[0].entityId, id('WRC2', 1, 'keypress'));
  assert.deepStrictEqual(r3.triggers[0].events, ['KEY_PRESS_SHORT']);
  assert.ok(unlocks(r3));
  assert.ok(by[U(3)].notes.some((n) => n.path === 'branches[0].actions[0]' && /without its target/.test(n.message) && /Haustuer|Haustür/.test(n.message)));
  assert.strictEqual(by[U(3)].attention, 1);
  // R4: notes on the right paths
  const n4 = (p) => by[U(4)].notes.filter((n) => n.level === 'attention' && n.path === p);
  assert.ok(n4('triggers[0]').length);
  assert.ok(/external value/.test(n4('branches[0].conditions[0]')[0].message));
  assert.ok(/dim level/.test(n4('branches[0].conditions[1]')[0].message));
  assert.strictEqual(store.get(U(4)).branches[0].conditions[2].kind, 'variable');
  assert.ok(n4('branches[0].actions[0]').length);
  assert.strictEqual(store.get(U(4)).branches[0].actions[1].on, 'toggle');
  assert.strictEqual(n4('branches[0].actions[1]').length, 0, 'toggle is accepted');
  assert.deepStrictEqual(store.get(U(4)).branches[0].actions[2].recheck, { kind: 'device', entityId: id('PSM', 1, 'currentPowerConsumption'), op: '<', value: 5, extendMin: 3 });
  assert.ok(n4('branches[0].actions[3]').some((n) => /OPEN/.test(n.message)));
  const at = (p) => by[U(4)].notes.some((n) => n.level === 'attention' && n.path.startsWith(p));
  assert.ok(at('branches[0].actions[4]') && at('branches[0].actions[5].to') && at('branches[0].actions[6].text'));

  // --- HTTP: deny and allow cases, describe ---
  const sent = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (...a) => { sent.push(a); return { path: '/x' }; } });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, store, calendar, variables, groups, notify });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes: [createRulesRoutes({ store, registry, calendar, variables, groups, notify, runtime })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, p, obj, raw) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (rs) => {
      let d = '';
      rs.on('data', (c) => { d += c; });
      rs.on('end', () => resolve({ status: rs.statusCode, body: d.startsWith('{') || d.startsWith('[') ? JSON.parse(d) : d }));
    });
    r.on('error', reject);
    r.end(raw !== undefined ? raw : obj === undefined ? undefined : JSON.stringify(obj));
  });
  const R = '/api/v1/rules';
  const en = await call('POST', `${R}/${U(3)}/enabled`, { enabled: true });
  assert.strictEqual(en.status, 409, 'deny: enabling an imported rule that needs attention');
  assert.strictEqual(store.get(U(3)).enabled, false);
  assert.strictEqual((await call('POST', `${R}/${U(3)}/run`)).status, 409, 'deny: running it');
  assert.strictEqual((await call('POST', `${R}/${U(3)}/enabled`, { enabled: false })).status, 200, 'switching off is always fine');
  const d3 = (await call('POST', `${R}/describe`, store.get(U(3)))).body;
  assert.ok(d3.warnings.some((x) => x.message.startsWith('Import: ')));
  assert.ok(d3.warnings.some((x) => x.message === 'This rule unlocks a door.'));
  assert.ok(d3.warnings.some((x) => x.code === 'import' && x.note && /^[A-Za-z]+$/.test(x.note.code) && typeof x.note.params === 'object'), 'import warnings carry the note code');
  // allow: pick the lock, save, then enabling works and the notes are gone
  const fixed = clone(store.get(U(3)));
  fixed.branches[0].actions[0].entityId = id('LOCK', 1, 'lockState');
  fixed.branches[0].actions[0].targetLockState = 'LOCKED';
  assert.strictEqual((await call('PUT', `${R}/${U(3)}`, fixed)).status, 200);
  assert.ok(!('importNotes' in store.get(U(3))));
  assert.strictEqual((await call('POST', `${R}/${U(3)}/enabled`, { enabled: true })).status, 200);

  // --- re-import: untouched ones are refreshed, edited ones skipped ---
  const again = (await call('POST', `${R}/import-legacy`, { rules: clone(exp.rules) })).body;
  const st = Object.fromEntries(again.rules.map((r) => [r.id, r.status]));
  assert.deepStrictEqual(st, { [U(1)]: 'updated', [U(2)]: 'updated', [U(3)]: 'skipped', [U(4)]: 'updated' });
  assert.strictEqual(store.get(U(3)).enabled, true, 'an edited rule is never overwritten');
  await call('PUT', `${R}/${U(1)}`, { ...store.get(U(1)), name: 'Edited' });
  assert.strictEqual((await call('POST', `${R}/import-legacy`, { rules: [clone(exp.rules[0])] })).body.rules[0].status, 'skipped');
  assert.strictEqual(store.get(U(1)).name, 'Edited');

  // per-rule export (a single rule object) arrives disabled and with a fresh id when needed
  const one = (await call('POST', `${R}/import-legacy`, single)).body;
  assert.strictEqual(one.rules[0].id, U(5));
  assert.strictEqual(store.get(U(5)).enabled, false);
  assert.ok(one.rules[0].notes.some((n) => /virtual/.test(n.message)) && one.rules[0].notes.some((n) => /room/.test(n.message)));

  // hostile input: route-shadowing id, __proto__ key, junk
  const evil = JSON.parse('{"id":"validate","name":"x","__proto__":{"enabled":true},"triggers":[{"type":"manual","__proto__":{"a":1}}],"branches":[{"conditions":[],"actions":[{"type":"message","text":"hi","constructor":"x"}]}]}');
  const ev = (await call('POST', `${R}/import-legacy`, { rules: [evil, 5, null, 'x'] })).body.rules;
  assert.notStrictEqual(ev[0].id, 'validate');
  assert.ok(/^[0-9a-f-]{36}$/.test(ev[0].id));
  const sv = store.get(ev[0].id);
  assert.strictEqual(sv.enabled, false);
  assert.ok(!JSON.stringify(sv).includes('__proto__') && !JSON.stringify(sv).includes('constructor'));
  assert.deepStrictEqual(ev.slice(1).map((r) => r.status), ['failed', 'failed', 'failed']);
  assert.strictEqual((await call('POST', `${R}/import-legacy`, undefined, '[1]')).status, 400);
  assert.strictEqual((await call('POST', `${R}/import-legacy`, undefined, 'nope')).status, 400);
  assert.strictEqual((await call('POST', `${R}/import-legacy`, { rules: new Array(201).fill({}) })).status, 400);

  // --- coded notes, wasEnabled, external values (Climate warnings, Ecowitt) in a second world ---
  {
    const w2 = mk();
    w2.registry.sync('hm', extractEntities(state));
    const sig = (f, name) => ({ deviceId: 'signals', channelIndex: 0, field: f, capability: 'alarm', name, unit: '', value: false, available: true });
    w2.registry.sync('climate', [sig('warning.storm', 'Sturmwarnung'), sig('warning.frost', 'Frostwarnung')], { full: true });
    w2.registry.sync('ecowitt', [{ deviceId: 'station', channelIndex: 0, field: 'solar_and_uvi.solar', capability: 'solarRadiation', name: 'Solarstrahlung', unit: 'W/m2', value: 100, available: true }], { full: true });
    const imp2 = createLegacyImporter({ ...w2, store: w2.store });
    const cond = (extra) => ({ kind: 'device', channelIndex: 0, ...extra });
    const ext = (field, label, op = '=', value = 0) => cond({ deviceId: 'ext:Climate', field, label, op, value });
    const old = (n, conds, enabled = true) => ({ id: U(n), name: `W${n}`, enabled, triggers: [{ type: 'manual' }], branches: [{ conditions: conds, actions: [{ type: 'message', text: 'x' }] }] });
    const rules2 = [
      old(60, [ext('warner:stormActive', 'Climate · Warnung Sturm')]),
      old(61, [ext('x', 'Climate · Warnung Frost', '>=', 1)]),
      old(62, [cond({ deviceId: 'ext:Reports', field: 'x', label: 'Reports · Sonne Mittel', op: '>', value: 5 })]),
      old(63, [ext('warner:stormActive', 'Climate · Warnung Frost')]),
      old(64, [ext('warner:heatActive', 'Climate · Warnung Hitze')]),
      old(65, [ext('warner:stormActive', 'Climate · Warnung Sturm', '>', 5)]),
      old(66, [cond({ deviceId: '1111-2222', field: 'illumination', label: 'System · Ecowitt Wetterstation', op: '>', value: 500, dp: { kind: 'number', unit: 'lux' } })], false),
      old(67, [cond({ deviceId: '1111-2222', field: 'illumination', label: 'System · Wetterstation', op: '>', value: 500 })]),
    ];
    const r2 = Object.fromEntries(imp2.importLegacy({ rules: clone(rules2) }).rules.map((r) => [r.id, r]));
    const codes = (id) => r2[id].notes.map((x) => x.code);
    const storm = w2.registry.idFor('climate', 'signals', 0, 'warning.storm');
    const frost = w2.registry.idFor('climate', 'signals', 0, 'warning.frost');
    const c60 = w2.store.get(U(60)).branches[0].conditions[0];
    assert.strictEqual(c60.entityId, storm);
    assert.strictEqual(c60.value, 'false', '= 0 on a warning becomes false');
    assert.ok(codes(U(60)).includes('extMapped') && codes(U(60)).includes('boolValue'));
    assert.deepStrictEqual([w2.store.get(U(61)).branches[0].conditions[0].entityId, w2.store.get(U(61)).branches[0].conditions[0].op, w2.store.get(U(61)).branches[0].conditions[0].value], [frost, '=', 'true'], 'alias only; >= 1 becomes = true');
    assert.ok(codes(U(62)).includes('extAggregate') && !w2.store.get(U(62)).branches[0].conditions[0].entityId);
    assert.ok(codes(U(63)).includes('extAmbiguous') && !w2.store.get(U(63)).branches[0].conditions[0].entityId, 'key and alias disagree: not mapped');
    assert.ok(codes(U(64)).includes('extTargetMissing') && r2[U(64)].notes.some((x) => x.params && x.params.page === '/warnings'));
    assert.ok(codes(U(65)).includes('boolCompare') && w2.store.get(U(65)).branches[0].conditions[0].op === '>');
    const solar = w2.registry.idFor('ecowitt', 'station', 0, 'solar_and_uvi.solar');
    assert.strictEqual(w2.store.get(U(66)).branches[0].conditions[0].entityId, solar);
    assert.ok(codes(U(66)).includes('ecowittUnit'));
    assert.ok(codes(U(67)).includes('mapOtherPlugin') && !w2.store.get(U(67)).branches[0].conditions[0].entityId, 'no "Ecowitt" in the label: not guessed');
    assert.deepStrictEqual([r2[U(60)].wasEnabled, r2[U(66)].wasEnabled], [true, false]);
    assert.ok(codes(U(60)).includes('wasEnabled') && r2[U(60)].notes.some((x) => x.code === 'wasEnabled' && /switched on in the old plugin/.test(x.message)));
    // re-import after the heat warner exists
    w2.registry.sync('climate', [sig('warning.heat', 'Hitzewarnung')]);
    const again2 = imp2.importLegacy({ rules: [clone(rules2[4])] }).rules[0];
    assert.strictEqual(again2.status, 'updated');
    assert.strictEqual(w2.store.get(U(64)).branches[0].conditions[0].entityId, w2.registry.idFor('climate', 'signals', 0, 'warning.heat'));
    // failed rows keep wasEnabled and a code
    const bad = imp2.importLegacy({ rules: [null] }).rules[0];
    assert.ok(bad.status === 'failed' && bad.wasEnabled === false && bad.notes[0].code === 'notRule');
    const res2 = imp2.importLegacy({ rules: [], variables: [{ id: 'nope' }] });
    assert.deepStrictEqual(res2.tables.problemCodes.map((x) => x.code), ['tblNoId']);
    assert.strictEqual(res2.tables.problems.length, res2.tables.problemCodes.length);
    assert.deepStrictEqual(res2.noteCodes.map((x) => x.code), GLOBAL_NOTES.map((x) => x.code));
    assert.strictEqual(res2.notes.length, GLOBAL_NOTES.length);
  }

  // every note code has a catalogue text in both languages with the same placeholders
  {
    const de = (await import(pathToFileURL(path.join(__dirname, '../lib/web/app/i18n-de.mjs')).href)).default;
    const en = (await import(pathToFileURL(path.join(__dirname, '../lib/web/app/i18n-en.mjs')).href)).default;
    const ph = (s) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((x) => x[1]))].sort();
    for (const code of Object.keys(NOTE)) {
      const used = new Set();
      NOTE[code](new Proxy({}, { get: (_, k) => { used.add(String(k)); return 'x'; } }));
      for (const [lang, cat] of [['de', de], ['en', en]]) {
        assert.ok(typeof cat[`migrate.note.${code}`] === 'string', `migrate.note.${code} (${lang})`);
        assert.deepStrictEqual(ph(cat[`migrate.note.${code}`]), [...used].sort(), `placeholders of ${code} (${lang})`);
      }
    }
    for (const g of GLOBAL_NOTES) assert.ok(de[`migrate.global.${g.code}`] && en[`migrate.global.${g.code}`], g.code);
  }

  // L12: a legacy lock group is not imported (one action could unlock every door)
  {
    const lockId = '00000000-0000-4000-8000-0000000000aa';
    const lr = imp.importLegacy({ groups: [{ id: lockId, name: 'Alle Tueren', kind: 'lock', members: [{ deviceId: 'LOCK', channelIndex: 1, field: 'lockState' }] }] });
    assert.strictEqual(lr.tables.groups.skipped, 1);
    assert.ok(lr.tables.problemCodes.some((p) => p.code === 'lockGroup'));
    assert.strictEqual(groups.get(lockId), null);
  }

  assert.strictEqual(sent.length, 0, 'the importer never sends anything to a device');
  server.close();
  console.log('rules-legacy-import-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
