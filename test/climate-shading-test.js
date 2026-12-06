'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const i18n = require('../lib/core/i18n');
const { getSetting } = require('../lib/core/db');
const { Climate } = require('../lib/climate/climate');
const { createClimateRoutes } = require('../lib/climate/routes');
const { shadingPage } = require('../lib/climate/pages');
const { createRulesRoutes } = require('../lib/web/rulesApi');
const { rulesPage } = require('../lib/web/rulesPage');
const { esc } = require('../lib/web/admin');

const MIN = 60000;
const clock = { t: Date.UTC(2026, 6, 15, 8, 0, 0) };
const tick = () => new Promise((r) => setImmediate(r));

const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus, now: () => clock.t });
const calendar = new Calendar({ db, now: () => clock.t });
const variables = new Variables({ db, bus });
const groups = new Groups({ db, registry });
const notify = new Notify({ db });
const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
const calls = [];
const shutter = (d) => ({ deviceId: d, channelIndex: 1, field: 'level', capability: 'shutter', name: `Shutter ${d}`, value: 0, available: true, attrs: {} });
registry.sync('hm', [shutter('S1'), shutter('S2'), { ...shutter('S3'), attrs: { tilt: 0 } }]);
const s1 = registry.idFor('hm', 'S1', 1, 'level');
const s2 = registry.idFor('hm', 'S2', 1, 'level');
const s3 = registry.idFor('hm', 'S3', 1, 'level'); // Raffstore: reports a tilt
const arbiter = new Arbiter({ db, bus, registry, now: () => clock.t, send: async (e, t) => { calls.push({ deviceId: e.deviceId, value: t.value, tilt: t.tilt }); return { path: '/p' }; } });
const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, groups, notify, publish: (i, o) => registry.sync('climate', i, o), now: () => clock.t });
const rt = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, now: () => clock.t, sleep: async () => {} });

const sig = (field, value, capability = 'signal') => ({ deviceId: 'signals', channelIndex: 0, field, name: field, capability, unit: '', room: 'Climate', value, available: value !== null, attrs: {} });
const gain = (v) => registry.sync('climate', [sig('solarGain.south', v, 'solarRadiation')], { full: false });
climate.saveSettings({ facades: [{ id: 'south', name: 'South', azimuthDeg: 180 }, { id: 'west', name: 'West', azimuthDeg: 270 }] });
// the signals are faked after saveSettings (its tick would republish the real, empty set)
registry.sync('climate', [sig('summerMode', true), sig('heatExpected', false), sig('warning.storm', false, 'alarm'), sig('solarGain.south', 0, 'solarRadiation')], { full: false });

const CLOSE = 'climate-shade-south-close';
const OPEN = 'climate-shade-south-open';
const cfg = { facadeId: 'south', shutterEntityIds: [s1, s2] };

(async () => {
  // validation of the config
  assert.throws(() => climate.saveShading([{ facadeId: 'nope', shutterEntityIds: [s1] }]), /unknown facade/);
  assert.throws(() => climate.saveShading([{ facadeId: 'south', shutterEntityIds: [] }]), /shutter/);
  assert.throws(() => climate.saveShading([{ ...cfg, openBelowWm2: 300 }]), /must not exceed/);
  assert.throws(() => climate.saveShading([{ ...cfg, bogus: 1 }]), /unknown field/);
  assert.throws(() => climate.saveShading('x'), /list/);

  // generated rules pass validateRule and carry hysteresis and dwell
  let gen = climate.saveShading([cfg]);
  assert.deepStrictEqual(gen.rules.sort(), [CLOSE, OPEN]);
  assert.deepStrictEqual(gen.skipped, []);
  const close = ruleStore.get(CLOSE);
  const open = ruleStore.get(OPEN);
  const deps = { registry, variables, groups, calendar, notify };
  for (const r of [close, open]) {
    assert.ok(validateRule(r, deps).ok, 'generated rule is valid');
    assert.strictEqual(r.managedBy, 'climate');
    assert.strictEqual(r.category, 'Climate');
    assert.strictEqual(r.respectOverride, true);
    assert.ok(r.note.length > 10);
  }
  assert.deepStrictEqual(close.triggers[0], { type: 'event', entityId: registry.idFor('climate', 'signals', 0, 'solarGain.south'), op: '>', to: 250, hysteresis: 65, dwellS: 600 });
  assert.deepStrictEqual([open.triggers[0].op, open.triggers[0].to, open.triggers[0].hysteresis, open.triggers[0].dwellS], ['<', 120, 65, 1200]);
  assert.deepStrictEqual(close.branches[0].actions.map((a) => [a.type, a.entityId, a.level]), [['shutter', s1, 80], ['shutter', s2, 80]]);
  assert.deepStrictEqual(open.branches[0].actions.map((a) => a.level), [0, 0]);
  const conds = close.branches[0].conditions;
  assert.strictEqual(conds[0].kind, 'group', 'warm signals are OR-ed inside one group (AND binds tighter)');
  assert.strictEqual(conds[0].conditions[1].combine, 'OR');
  assert.deepStrictEqual([conds[1].op, conds[1].value], ['!=', true]);
  assert.strictEqual(open.branches[0].conditions.length, 0);
  assert.strictEqual(close.enabled, false, 'S4.0: new generated rules start disabled (dry run first)');
  assert.strictEqual(open.enabled, false);

  // idempotent, keeps the enabled state, deletes removed facades
  ruleStore.setEnabled(CLOSE, false);
  gen = climate.saveShading([cfg]);
  assert.strictEqual(ruleStore.list().filter((r) => r.managedBy === 'climate').length, 2);
  assert.strictEqual(ruleStore.get(CLOSE).enabled, false, 'enabled state kept');
  ruleStore.setEnabled(CLOSE, true);
  climate.saveShading([cfg]);
  assert.strictEqual(ruleStore.get(CLOSE).enabled, true, 're-save keeps an enabled rule enabled');
  assert.strictEqual(ruleStore.get(OPEN).enabled, false);
  climate.saveShading([{ ...cfg, facadeId: 'west' }]); // no gain signal for the west yet
  assert.deepStrictEqual(ruleStore.list().map((r) => r.id), [], 'rules of the removed facade are gone');
  assert.ok(climate.shadingView().skipped.every((k) => /solar gain/.test(k.reason)));
  climate.saveShading([cfg]);
  assert.strictEqual(ruleStore.list().length, 2);

  // 409 on a managed rule through the rules API, convert, then PUT works
  const handler = createRulesRoutes({ store: ruleStore, registry, calendar, variables, groups, notify, runtime: rt });
  const call = async (method, url, body) => {
    const out = {};
    const res = { writeHead() {}, end() {} };
    const json = (d, s = 200) => { out.status = s; out.json = d; };
    out.handled = await handler({ method }, res, { url, params: new URLSearchParams(), rawBody: body === undefined ? '' : JSON.stringify(body), json });
    return out;
  };
  const edit = { ...ruleStore.get(CLOSE), name: 'Mine' };
  for (const [m, u, b] of [['PUT', `/api/v1/rules/${CLOSE}`, edit], ['DELETE', `/api/v1/rules/${CLOSE}`], ['POST', `/api/v1/rules/${CLOSE}/enabled`, { enabled: false }]]) {
    const r = await call(m, u, b);
    assert.strictEqual(r.status, 409, `${m} on a managed rule`);
    assert.deepStrictEqual(r.json, { error: 'managed by Climate; convert it first' });
  }
  assert.ok(ruleStore.get(CLOSE), 'not deleted');
  assert.strictEqual((await call('GET', `/api/v1/rules/${CLOSE}`)).status, 200);
  // the page is German by default now: the English literal became a catalogue lookup, English is asserted with lang 'en'
  assert.ok(rulesPage({ rules: ruleStore.list(), variables: [] }, esc).includes(esc(require('../lib/core/i18n').t('de', 'rules.ui.managed'))));
  assert.ok(rulesPage({ rules: ruleStore.list(), variables: [], lang: 'en' }, esc).includes('Managed by Climate'));
  assert.ok(/data-act="convert"/.test(rulesPage({ rules: ruleStore.list(), variables: [] }, esc)));
  assert.ok(!/data-act="edit"/.test(rulesPage({ rules: ruleStore.list(), variables: [] }, esc)), 'Edit is replaced by Convert');
  const conv = await call('POST', `/api/v1/rules/${CLOSE}/convert`);
  assert.strictEqual(conv.status, 200);
  assert.ok(!ruleStore.get(CLOSE).managedBy);
  const put = await call('PUT', `/api/v1/rules/${CLOSE}`, { ...edit, managedBy: 'climate' });
  assert.strictEqual(put.status, 200, JSON.stringify(put.json));
  assert.strictEqual(ruleStore.get(CLOSE).name, 'Mine');
  assert.ok(!ruleStore.get(CLOSE).managedBy, 'the API can never set managedBy');

  // a converted rule is never overwritten and is reported as skipped; the other rule is still regenerated
  gen = climate.regenerateShading();
  assert.deepStrictEqual(gen.skipped.map((k) => k.id), [CLOSE]);
  assert.strictEqual(ruleStore.get(CLOSE).name, 'Mine');
  assert.deepStrictEqual(gen.rules, [OPEN]);
  climate.saveShading([]);
  assert.deepStrictEqual(ruleStore.list().map((r) => r.id), [CLOSE], 'only the converted rule stays');
  ruleStore.delete(CLOSE);

  // admin routes: GET / PUT / regenerate
  const cr = createClimateRoutes({ climate });
  const croute = async (method, url, body) => {
    const out = {};
    const res = { writeHead() {}, end(t) { out.html = t; } };
    const json = (d, s = 200) => { out.status = s; out.json = d; };
    out.handled = await cr({ method }, res, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json });
    return out;
  };
  let r = await croute('PUT', '/api/v1/climate/shading', [cfg]);
  assert.deepStrictEqual(r.json.rules.map((x) => x.id).sort(), [CLOSE, OPEN]);
  assert.strictEqual(r.json.shading[0].closedLevel, 80, 'defaults filled');
  assert.strictEqual((await croute('PUT', '/api/v1/climate/shading', [{ facadeId: 'x' }])).status, 400);
  assert.strictEqual((await croute('GET', '/api/v1/climate/shading')).json.rules.length, 2);
  assert.strictEqual((await croute('POST', '/api/v1/climate/shading/regenerate')).json.rules.length, 2);

  // S4.0 switch route: only that facade's managed rules; deny cases
  const SW = '/api/v1/climate/shading/enabled';
  const en = () => [ruleStore.get(CLOSE).enabled, ruleStore.get(OPEN).enabled];
  assert.deepStrictEqual(en(), [false, false]);
  ruleStore.save({ ...validateRule({ name: 'other', triggers: [{ type: 'event', entityId: s1, op: '>', to: 1 }], branches: [{ conditions: [], actions: [{ type: 'shutter', entityId: s1, level: 10 }] }] }, deps).rule, id: 'my-own', enabled: false });
  r = await croute('POST', SW, { facadeId: 'south', enabled: true });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(en(), [true, true]);
  assert.strictEqual(ruleStore.get('my-own').enabled, false, 'non-managed rule untouched');
  assert.ok(r.json.rules.every((x) => x.enabled));
  assert.ok((await croute('GET', '/shading')).html.includes('data-auto="south" checked'), 'switch shows on');
  r = await croute('POST', SW, { facadeId: 'south', enabled: false });
  assert.deepStrictEqual(en(), [false, false]);
  assert.ok(!(await croute('GET', '/shading')).html.includes('data-auto="south" checked'), 'switch shows off');
  assert.strictEqual((await croute('POST', SW, { facadeId: 'nope', enabled: true })).status, 404);
  for (const bad of [{ facadeId: 'south' }, { facadeId: 'south', enabled: 'yes' }, { facadeId: 5, enabled: true }, [], 'x']) assert.strictEqual((await croute('POST', SW, bad)).status, 400);
  assert.strictEqual((await cr({ method: 'POST' }, { writeHead() {}, end() {} }, { url: SW, rawBody: 'not json', json: (d, s) => { assert.strictEqual(s, 400); } })), true);
  assert.deepStrictEqual(en(), [false, false], 'denied calls change nothing');
  // a converted rule is not touched by the switch
  ruleStore.save({ ...ruleStore.get(CLOSE), managedBy: undefined });
  await croute('POST', SW, { facadeId: 'south', enabled: true });
  assert.deepStrictEqual(en(), [false, true], 'converted rule untouched');
  ruleStore.delete('my-own');
  ruleStore.save({ ...ruleStore.get(CLOSE), managedBy: 'climate' });
  ruleStore.setEnabled(OPEN, false);
  // A5: /climate is the Heizung page, in de and en; Wetterquellen card first; no warning thresholds; going live is off by default and confirmed
  {
    const idx = require('../lib/core/i18n').readModuleJson('help-index.mjs');
    const heads = { de: [], en: [] };
    for (const l of ['de', 'en']) {
      i18n.setHousehold(l);
      const h = (await croute('GET', '/climate')).html;
      assert.ok(h.includes(`lang="${l}"`), `/climate ${l}`);
      const cards = h.split('<section class="card"').slice(1);
      assert.deepStrictEqual(cards.map((c) => /<h2>([^<]*)<\/h2>/.exec(c)[1]), ['climate.dash.overview.title', 'climate.dash.log.title', 'climate.page.zones.title', 'climate.page.src.title', 'climate.page.mean.title', 'climate.page.mode.title'].map((k) => esc(i18n.t(l, k))), `/climate ${l}: card order`);
      for (const c of cards) assert.ok(idx[/data-help="([^"]*)"/.exec(c)[1]], `/climate ${l}: help id resolves`);
      assert.ok(!/currentThresholdC|thresholdTempC|thresholdFrontalSpeed|warners/.test(h), `/climate ${l}: no warning thresholds on the page`);
      assert.ok(h.includes('href="/warnings"') && h.includes('href="/ecowitt"') && h.includes('href="/forecast"') && h.includes('href="/wunderground"'), `/climate ${l}: links to the sources and warnings`);
      assert.ok(h.includes('<button type="button" id="save">') && h.includes('<label for="in-windGust">'), `/climate ${l}: pinned ids`);
      const live = /<input type="checkbox" id="g-enabled"[^>]*>/.exec(h)[0];
      assert.ok(!/ checked/.test(live) && live.includes('data-confirm="'), `/climate ${l}: live switch is off by default and has a confirm`);
      assert.ok(h.includes(esc(i18n.t(l, 'climate.page.mode.statusTest'))), `/climate ${l}: test mode in words`);
      assert.ok(h.indexOf('<details class="ac-adv">') > h.indexOf('id="mean-list"') && h.indexOf('id="rest"') > h.indexOf('<details class="ac-adv">'), `/climate ${l}: raw JSON sits in the fold`);
      heads[l] = cards;
    }
    i18n.setHousehold('de');
    assert.notStrictEqual(heads.de[0], heads.en[0]);
    // live switch on: the page says so, and the checkbox is checked (the confirm is asked when switching on, not when the page loads)
    climate.saveSettings({ enabled: true });
    const hl = (await croute('GET', '/climate')).html;
    assert.ok(/<input type="checkbox" id="g-enabled"[^>]*checked/.test(hl) && hl.includes(esc(i18n.t('de', 'climate.page.mode.statusLive'))));
    climate.saveSettings({ enabled: false });
    registry.sync('climate', [sig('summerMode', true), sig('heatExpected', false), sig('warning.storm', false, 'alarm'), sig('solarGain.south', 0, 'solarRadiation')], { full: false }); // saveSettings ticked and republished the real, empty signals: fake them again for the runtime checks below
    // an empty input is "not used", never silently the forecast: the hint says it can be chosen
    assert.ok((await croute('GET', '/climate')).html.includes(esc(i18n.t('de', 'climate.page.src.forecastHint'))));
  }
  // A6: /shading is the Beschattung page, in de and en
  {
    const idx = require('../lib/core/i18n').readModuleJson('help-index.mjs');
    for (const l of ['de', 'en']) {
      i18n.setHousehold(l);
      const h = (await croute('GET', '/shading')).html;
      assert.ok(h.includes(`lang="${l}"`), `/shading ${l}`);
      const cards = h.split('<section class="card"').slice(1);
      assert.deepStrictEqual(cards.map((c) => /<h2>([^<]*)<\/h2>/.exec(c)[1]), ['climate.shade.fac.title', 'climate.shade.sun.title', 'climate.shade.rules.title'].map((k) => esc(i18n.t(l, k))), `/shading ${l}: card order`);
      for (const c of cards) assert.ok(idx[/data-help="([^"]*)"/.exec(c)[1]], `/shading ${l}: help id resolves`);
      assert.ok(h.includes(`href="/rules#rule=${CLOSE}"`) && h.includes(`href="/rules#rule=${OPEN}"`), `/shading ${l}: generated rules link to the rules page`);
      assert.ok(h.includes('data-facades="') && h.includes('id="facade-save"') && h.includes('id="shading-regen"') && h.includes('id="shading-errors"'), `/shading ${l}: editor and pinned ids`);
      assert.ok(h.indexOf('id="shading-json"') > h.indexOf('<details class="ac-adv">'), `/shading ${l}: raw JSON sits in the fold`);
      assert.ok(!h.includes('id="id"') && !/name="id"/.test(h), `/shading ${l}: no id field is asked for`);
      assert.ok(h.includes(esc(i18n.t(l, 'climate.shade.sun.none', { facade: 'South' }))) && h.includes(esc(i18n.t(l, 'climate.shade.sun.none', { facade: 'West' }))), `/shading ${l}: no data without a solar source`);
      assert.ok(h.includes('id="sun-need"') && h.includes('href="/climate"'), `/shading ${l}: no data points to the weather sources`);
      // sentences with values, from the signal (strong at or above the close threshold, weak below, plain without shading)
      const withGain = (v) => shadingPage({ settings: { ...climate.settings(), inputs: { ...climate.settings().inputs, solarRadiation: 'x' } }, signals: [{ field: 'solarGain.south', value: v, available: true }, { field: 'solarGain.west', value: 40, available: true }], shading: climate.shadingView() }, l);
      assert.ok(withGain(310).includes(esc(i18n.t(l, 'climate.shade.sun.strong', { facade: 'South', value: 310 }))), `/shading ${l}: strong sun`);
      assert.ok(withGain(100).includes(esc(i18n.t(l, 'climate.shade.sun.weak', { facade: 'South', value: 100 }))), `/shading ${l}: weak sun`);
      assert.ok(withGain(100).includes(esc(i18n.t(l, 'climate.shade.sun.plain', { facade: 'West', value: 40 }))) && !withGain(100).includes('id="sun-need"'), `/shading ${l}: facade without shading, no hint when the source is set`);
      assert.ok(h.includes(esc(i18n.t(l, 'climate.shade.sun.none', { facade: 'West' }))), `/shading ${l}: no data sentence for West`);
    }
    i18n.setHousehold('de');
    // hide until configured: with no facade there is only the editor card with the example and an add button that creates nothing
    const saved = climate.settings().facades;
    const savedShading = climate.shading();
    climate.saveFacades([]);
    const e = (await croute('GET', '/shading')).html;
    assert.strictEqual(e.split('<section class="card"').length - 1, 1, 'empty state: one card');
    assert.ok(e.includes('id="facade-first"') && e.includes(esc(i18n.t('de', 'climate.shade.fac.empty'))) && !e.includes('id="shading-json"'), 'empty state: example and add button');
    assert.deepStrictEqual(climate.settings().facades, [], 'the page created nothing');
    assert.deepStrictEqual(ruleStore.list().filter((r) => r.managedBy === 'climate'), []);
    climate.saveFacades(saved.map((f) => ({ ...f, shading: (savedShading.find((x) => x.facadeId === f.id) || null) && (({ facadeId, ...rest }) => rest)(savedShading.find((x) => x.facadeId === f.id)) })));
    registry.sync('climate', [sig('summerMode', true), sig('heatExpected', false), sig('warning.storm', false, 'alarm'), sig('solarGain.south', 0, 'solarRadiation')], { full: false });
    assert.strictEqual((await croute('GET', '/api/v1/climate/shading')).json.rules.length, 2, 'rules are back after the restore');
  }
  // intended change (A6): the shading card moved from /climate to /shading, ids unchanged
  const html = (await croute('GET', '/shading')).html;
  assert.ok(html.includes('id="shading-json"') && html.includes('shading-regen') && html.includes(CLOSE));

  // runtime: a flapping gain never closes before the dwell, and closes at most once afterwards
  ruleStore.setEnabled(CLOSE, true); // S4.0: generated rules start disabled; the runtime test needs the close rule on
  ruleStore.setEnabled(OPEN, false); // only the close rule is under test
  const rtEval = async () => { await rt.evaluateAll(); await tick(); await tick(); };
  gain(0);
  await rt.ready();
  const closes = () => calls.filter((c) => c.value === 0.8).length;
  for (let i = 0; i < 40; i++) { clock.t += MIN; gain(i % 2 ? 240 : 260); await rtEval(); }
  assert.strictEqual(closes(), 0, 'flapping gain: the dwell never completes');
  for (let i = 0; i < 9; i++) { clock.t += MIN; gain(260); await rtEval(); }
  assert.strictEqual(closes(), 0, 'not yet 10 minutes');
  clock.t += 2 * MIN; gain(260); await rtEval();
  assert.strictEqual(closes(), 2, 'one close per shutter once the dwell is reached');
  for (let i = 0; i < 30; i++) { clock.t += MIN; gain(i % 2 ? 240 : 260); await rtEval(); }
  assert.strictEqual(closes(), 2, 'no second close while the gain stays inside the hysteresis band');

  // a null (unavailable) gain never closes
  calls.length = 0;
  ruleStore.delete(CLOSE);
  climate.regenerateShading();
  ruleStore.setEnabled(OPEN, false);
  rt.triggerState = {};
  rt.prevValues = {};
  for (let i = 0; i < 30; i++) { clock.t += MIN; gain(null); await rtEval(); }
  assert.strictEqual(calls.length, 0, 'unavailable gain moves nothing');

  // facade changes follow into the managed rules; a mode-only save does not regenerate
  const F = [{ id: 'south', name: 'South', azimuthDeg: 180 }, { id: 'west', name: 'West', azimuthDeg: 270 }];
  climate.saveSettings({ facades: F });
  registry.sync('climate', [sig('solarGain.south', 0, 'solarRadiation')], { full: false });
  climate.saveShading([cfg]);
  ruleStore.save({ ...ruleStore.get(OPEN), name: 'Mine', managedBy: null }); // converted: must stay untouched
  let regen = 0;
  const orig = climate.regenerateShading.bind(climate);
  climate.regenerateShading = () => { regen++; return orig(); };
  climate.saveSettings({ mode: climate.settings().mode });
  assert.strictEqual(regen, 0, 'saving only the mode does not regenerate');
  climate.saveSettings({ facades: [{ ...F[0], name: 'Sued' }, F[1]] });
  assert.strictEqual(regen, 1, 'a facade rename regenerates');
  // German is the household default, so the generated name comes from the catalogue (was an English literal 'Shading Sued: close')
  assert.strictEqual(ruleStore.get(CLOSE).name, i18n.t('de', 'climate.shade.closeName', { facade: 'Sued' }), 'managed rule renamed');
  assert.strictEqual(ruleStore.get(CLOSE).name, 'Beschattung Sued: zu');
  assert.strictEqual(ruleStore.get(OPEN).name, 'Mine', 'converted rule untouched');
  climate.saveSettings({ facades: [F[1]] });
  assert.strictEqual(regen, 2);
  assert.ok(!ruleStore.get(CLOSE), 'managed rule of the removed facade is deleted');
  assert.strictEqual(ruleStore.get(OPEN).name, 'Mine');
  assert.deepStrictEqual(climate.shading(), [], 'stale shading entry dropped');
  climate.regenerateShading = orig;

  // --- B3: tilt, ids from names, the atomic facade save ---
  ruleStore.delete(OPEN);
  const gainsFor = (ids) => registry.sync('climate', ids.map((i) => sig(`solarGain.${i}`, 0, 'solarRadiation')), { full: false });
  const jstr = () => JSON.stringify([getSetting(db, 'climate', null), getSetting(db, 'climate.shading', null), ruleStore.list().map((r) => r.id)]);
  gainsFor(['Sued-Ost', 'Sued-Ost-2', 'Groesse-Wand', 'keep']);
  const sh = (x) => ({ shutterEntityIds: [s3], ...x });
  let v = climate.saveFacades([
    { name: 'Süd Ost', azimuthDeg: 135, shading: sh({ closedTilt: 40, openTilt: 100 }) },
    { name: 'Süd Ost', azimuthDeg: 140, shading: null },
    { name: 'Größe!!  Wand', azimuthDeg: 90 },
    { id: 'keep', name: 'Alt', azimuthDeg: 0, shading: sh({}) },
  ]);
  assert.deepStrictEqual(v.facades.map((f) => f.id), ['Sued-Ost', 'Sued-Ost-2', 'Groesse-Wand', 'keep'], 'ids from names, duplicates numbered, given id kept');
  assert.deepStrictEqual(v.shading.map((x) => x.facadeId), ['Sued-Ost', 'keep']);
  gainsFor(['Sued-Ost', 'keep']);
  climate.regenerateShading();
  const SC = 'climate-shade-Sued-Ost-close';
  const SO = 'climate-shade-Sued-Ost-open';
  assert.deepStrictEqual(ruleStore.get(SC).branches[0].actions.map((a) => [a.level, a.slatsLevel]), [[80, 40]], 'closed rule uses closedTilt');
  assert.deepStrictEqual(ruleStore.get(SO).branches[0].actions.map((a) => [a.level, a.slatsLevel]), [[0, 100]], 'open rule uses openTilt');
  const KC = ruleStore.get('climate-shade-keep-close');
  assert.ok(KC && KC.branches[0].actions.every((a) => !('slatsLevel' in a)), 'no tilt: no slatsLevel key');
  assert.strictEqual(KC.name, 'Beschattung Alt: zu');
  assert.ok(/Lamellen 40 %/.test(ruleStore.get(SC).note) && /40 %/.test(ruleStore.get(SC).note) && /80 %/.test(ruleStore.get(SC).note));
  // byte-identical output without tilt: the same row without the tilt keys builds the same rule JSON
  const sd = require('../lib/climate/shading');
  const fcs = [{ id: 'f', name: 'F', azimuthDeg: 180 }];
  const bi = { gain: { f: 'g' }, summerMode: 's', heatExpected: null, storm: null };
  const row = { facadeId: 'f', shutterEntityIds: ['x'], closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true };
  assert.strictEqual(JSON.stringify(sd.buildRules([{ ...row, closedTilt: null, openTilt: null }], fcs, bi)), JSON.stringify(sd.buildRules([row], fcs, bi)));

  // runtime: tilt goes out only to a shutter that reports a tilt; a plain shutter just gets the height (no failure)
  const act = { ...ruleStore.get(SC).branches[0].actions[0], entityId: s3 };
  const go = async (entityId) => {
    calls.length = 0;
    await rt._act({ ...act, entityId }, ruleStore.get(SC), rt.buildContext(clock.t));
    return calls.slice();
  };
  clock.t += 2 * MIN; // past any manual-override window
  const tiltCalls = await go(s3);
  assert.deepStrictEqual(tiltCalls.map((c) => [c.deviceId, c.value, c.tilt]), [['S3', 0.8, 0.4]], 'a shutter with a tilt gets height and tilt');
  const plainCalls = await go(s1);
  assert.deepStrictEqual(plainCalls.map((c) => [c.deviceId, c.value, c.tilt]), [['S1', 0.8, undefined]], 'a shutter without a tilt just gets the height (slatsLevel ignored, no failure)');

  // validation: tilt out of range or not a number -> 400, nothing written
  const cr2 = createClimateRoutes({ climate });
  const fput = async (url, body, raw) => {
    const out = {};
    out.handled = await cr2({ method: 'PUT' }, { writeHead() {}, end() {} }, { url, rawBody: raw !== undefined ? raw : JSON.stringify(body), json: (d, st = 200) => { out.status = st; out.json = d; } });
    return out;
  };
  const before = jstr();
  for (const bad of [101, -1, 'x']) {
    const r2 = await fput('/api/v1/climate/facades', [{ id: 'keep', name: 'Alt', azimuthDeg: 0, shading: sh({ closedTilt: bad }) }]);
    assert.strictEqual(r2.status, 400, `tilt ${bad}`);
    assert.ok(/closedTilt/.test(r2.json.error));
  }
  assert.strictEqual((await fput('/api/v1/climate/facades', [{ id: 'keep', name: 'Alt', azimuthDeg: 0, shading: sh({ openTilt: 101 }) }])).status, 400);
  assert.strictEqual(jstr(), before, 'validation failure writes nothing');
  assert.strictEqual((await fput('/api/v1/climate/facades', null, '{nope')).status, 400);
  assert.strictEqual((await fput('/api/v1/climate/facades', { a: 1 })).status, 400);

  // atomic: a bad azimuth with a valid shading row writes neither setting; a bad shading row with a valid facade neither
  assert.strictEqual((await fput('/api/v1/climate/facades', [{ id: 'keep', name: 'Alt', azimuthDeg: 400, shading: sh({ closedTilt: 10 }) }])).status, 400);
  assert.strictEqual(jstr(), before);
  assert.strictEqual((await fput('/api/v1/climate/facades', [{ id: 'keep', name: 'Alt2', azimuthDeg: 10, shading: { shutterEntityIds: [] } }])).status, 400);
  assert.strictEqual(jstr(), before);

  // a rename keeps the id (and therefore the rule ids); a removed facade takes its shading row and managed rules with it
  const rr = await fput('/api/v1/climate/facades', [
    { id: 'Sued-Ost', name: 'Südost neu', azimuthDeg: 135, shading: sh({ closedTilt: 40, openTilt: 100 }) },
    { id: 'Sued-Ost-2', name: 'Süd Ost', azimuthDeg: 140 },
  ]);
  assert.strictEqual(rr.status, 200, JSON.stringify(rr.json));
  assert.deepStrictEqual(rr.json.facades.map((f) => f.id), ['Sued-Ost', 'Sued-Ost-2']);
  assert.strictEqual(ruleStore.get(SC).name, 'Beschattung Südost neu: zu', 'rename keeps the rule id, new name');
  assert.ok(!ruleStore.get('climate-shade-keep-close') && !ruleStore.get('climate-shade-keep-open'), 'rules of the removed facade are gone');
  assert.deepStrictEqual(climate.shading().map((x) => x.facadeId), ['Sued-Ost'], 'its shading row is gone');
  assert.deepStrictEqual(rr.json.shading.map((x) => x.facadeId), ['Sued-Ost']);

  // English household: names and notes come from the catalogue
  i18n.setHousehold('en');
  try {
    climate.regenerateShading();
    assert.strictEqual(ruleStore.get(SC).name, 'Shading Südost neu: close');
    assert.strictEqual(ruleStore.get(SO).name, 'Shading Südost neu: open');
    assert.ok(/Moves the blinds on Südost neu to 80 % \(slats 40 %\)/.test(ruleStore.get(SC).note), ruleStore.get(SC).note);
  } finally { i18n.setHousehold('de'); }
  climate.regenerateShading();

  // --- Raffstore mode (S3 reports a tilt; s1 is a roller shutter) ---
  {
    const sd2 = require('../lib/climate/shading');
    const fcs2 = [{ id: 'f', name: 'F', azimuthDeg: 180 }];
    const idsAll = { gain: { f: 'g' }, summerMode: 's', heatExpected: 'he', storm: 'st', frost: 'fr', heat: 'hw' };
    const legacy = { facadeId: 'f', shutterEntityIds: ['x'], closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true, closedTilt: null, openTilt: null };
    // compat: no raffstore (absent or null) builds exactly the old rules
    assert.strictEqual(JSON.stringify(sd2.buildRules([{ ...legacy, raffstore: null }], fcs2, idsAll)), JSON.stringify(sd2.buildRules([legacy], fcs2, idsAll)));
    assert.strictEqual(sd2.buildRules([legacy], fcs2, idsAll).rules.length, 2, 'legacy: exactly two rules');
    climate.saveFacades([{ id: 'south', name: 'South', azimuthDeg: 180 }]);
    registry.sync('climate', [sig('summerMode', true), sig('heatExpected', false), sig('warning.storm', false, 'alarm'), sig('warning.frost', false, 'alarm'), sig('warning.heat', false, 'alarm'), sig('solarGain.south', 0, 'solarRadiation')], { full: false });
    climate.saveShading([{ facadeId: 'south', shutterEntityIds: [s3], raffstore: null }]);
    assert.ok(!('raffstore' in getSetting(db, 'climate.shading', null)[0]), 'legacy row saves no raffstore key');
    assert.strictEqual(climate.regenerateShading().rules.length, 2);

    // deny: each is a 400 and writes nothing
    const cr3 = createClimateRoutes({ climate });
    const put3 = async (shadingRow) => {
      const out = {};
      await cr3({ method: 'PUT' }, { writeHead() {}, end() {} }, { url: '/api/v1/climate/facades', rawBody: JSON.stringify([{ id: 'south', name: 'South', azimuthDeg: 180, shading: shadingRow }]), json: (d, st = 200) => { out.status = st; out.json = d; } });
      return out;
    };
    const rsRow = (rs, ids = [s3]) => ({ shutterEntityIds: ids, raffstore: rs });
    const jstr3 = () => JSON.stringify([getSetting(db, 'climate', null), getSetting(db, 'climate.shading', null), ruleStore.list().map((x) => x.id)]);
    const b3 = jstr3();
    for (const [what, row, re] of [
      ['roller shutter', rsRow({}, [s1]), /reports no slat position/],
      ['sun up', rsRow({ sun: 'up' }), /raffstore\.sun must be one of/],
      ['sunGone downTilt', rsRow({ sunGone: 'downTilt' }), /raffstore\.sunGone must be one of/],
      ['tiltPct 101', rsRow({ tiltPct: 101 }), /raffstore\.tiltPct/],
      ['unknown key', rsRow({ bogus: 1 }), /raffstore\.bogus: unknown field/],
      ['stormUp yes', rsRow({ stormUp: 'yes' }), /raffstore\.stormUp/],
    ]) {
      const o = await put3(row);
      assert.strictEqual(o.status, 400, what);
      assert.ok(re.test(o.json.error), `${what}: ${o.json.error}`);
      assert.strictEqual(jstr3(), b3, `${what}: nothing written`);
    }

    // generation from the built rules
    const rsFull = { ...legacy, raffstore: { tiltPct: 50, sun: 'downTilt', heat: 'downClosed', sunGone: 'up', stormUp: true, frostUp: true } };
    const g1 = sd2.buildRules([rsFull], fcs2, idsAll);
    assert.deepStrictEqual(g1.rules.map((x) => x.id), ['climate-shade-f-close', 'climate-shade-f-open', 'climate-shade-f-protect']);
    const [gc, go2, gp] = g1.rules;
    assert.strictEqual(gc.branches.length, 2, 'heat branch first, sun branch second');
    assert.deepStrictEqual(gc.branches[0].actions.map((a) => [a.level, a.slatsLevel]), [[100, 100]]);
    assert.deepStrictEqual(gc.branches[1].actions.map((a) => [a.level, a.slatsLevel]), [[100, 50]]);
    assert.ok(gc.branches[0].conditions.some((c) => c.kind === 'group' && c.conditions.some((d) => d.entityId === 'hw')), 'heat branch needs the heat group');
    assert.ok(go2.branches[0].actions.every((a) => a.level === 0 && !('slatsLevel' in a)) && go2.branches[0].conditions.length === 0, 'sun gone = up: no slatsLevel, no guard');
    assert.deepStrictEqual(gp.triggers.map((x) => x.entityId), ['st', 'fr']);
    assert.ok(gp.branches[0].actions.every((a) => a.level === 0 && !('slatsLevel' in a)) && gp.respectOverride === true);
    assert.strictEqual(sd2.buildRules([{ ...rsFull, raffstore: { ...rsFull.raffstore, heat: 'downTilt' } }], fcs2, idsAll).rules[0].branches.length, 1, 'heat === sun: one branch');
    assert.deepStrictEqual(sd2.buildRules([rsFull], fcs2, { ...idsAll, storm: null, frost: null }).skipped, [{ id: 'climate-shade-f-protect', reason: 'no storm or frost warning' }]);
    const raw = sd2.buildRules([{ ...rsFull, raffstore: { ...rsFull.raffstore, sun: 'bogus' } }], fcs2, idsAll);
    assert.ok(raw.rules.length === 0 && raw.skipped.length === 2, 'raw restored row with an unknown position is skipped, never NaN');

    // saved through the route: the rules validate and start disabled
    const okRow = { ...rsRow({ tiltPct: 50, sunGone: 'downOpen' }), onlyWhenWarm: true };
    assert.strictEqual((await put3(okRow)).status, 200);
    registry.sync('climate', [sig('summerMode', true), sig('heatExpected', false), sig('warning.storm', false, 'alarm'), sig('warning.frost', false, 'alarm'), sig('warning.heat', false, 'alarm'), sig('solarGain.south', 0, 'solarRadiation')], { full: false });
    const gen3 = climate.regenerateShading();
    const P = 'climate-shade-south-protect';
    const C3 = 'climate-shade-south-close';
    const O3 = 'climate-shade-south-open';
    assert.deepStrictEqual(gen3.rules.sort(), [C3, O3, P].sort());
    for (const id of gen3.rules) { assert.ok(validateRule(ruleStore.get(id), deps).ok, `${id} valid`); assert.strictEqual(ruleStore.get(id).enabled, false, `${id} starts off`); }
    assert.strictEqual(ruleStore.get(O3).branches[0].conditions.length, 2, 'sunGone downOpen lowers: storm and frost guards');

    // page: partly state and the no-warning skip
    assert.strictEqual(climate.setShadingEnabled('south', true), 3);
    assert.ok(gen3.rules.every((id) => ruleStore.get(id).enabled), 'all three switched together');
    ruleStore.setEnabled(P, false);
    let page = (await croute('GET', '/shading')).html;
    assert.ok(page.includes('data-auto="south"') && page.includes('Nur ein Teil der Regeln ist an'), 'mixed state is shown');
    climate.shadingSkipped = [{ id: P, reason: 'no storm or frost warning' }];
    page = (await croute('GET', '/shading')).html;
    assert.ok(page.includes('Für Sturm oder Frost gibt es noch keine Warnung'), 'skip.noWarn rendered');
    climate.regenerateShading();

    // runtime through the arbiter only (calls spy)
    const warn = (storm) => registry.sync('climate', [sig('warning.storm', storm, 'alarm')], { full: false });
    const reset = async () => { rt.triggerState = {}; rt.prevValues = {}; calls.length = 0; gain(0); await rtEval(); };
    const climb = async () => { for (let i = 0; i < 12; i++) { clock.t += MIN; gain(260); await rtEval(); } };
    ruleStore.setEnabled(O3, false); ruleStore.setEnabled(P, false); ruleStore.setEnabled(C3, true);
    clock.t += 5 * MIN;
    warn(true); await reset(); await climb();
    assert.strictEqual(calls.length, 0, 'storm: the blind is not lowered');
    warn(null); await reset(); await climb();
    assert.strictEqual(calls.length, 0, 'storm unavailable: not lowered');
    warn(false); await reset(); await climb();
    assert.deepStrictEqual(calls.map((c) => [c.deviceId, c.value, c.tilt]), [['S3', 1, 0.5]], 'no storm: down, tilted');
    // storm arrives: the protect rule raises (level 0, no tilt sent)
    ruleStore.setEnabled(P, true);
    calls.length = 0; clock.t += 5 * MIN;
    warn(true); await rtEval();
    assert.deepStrictEqual(calls.map((c) => [c.deviceId, c.value, c.tilt]), [['S3', 0, undefined]], 'storm flank raises');
    // dry run: the same flank with the rules off moves nothing
    for (const id of [C3, O3, P]) ruleStore.setEnabled(id, false);
    warn(false); await rtEval(); calls.length = 0; clock.t += 5 * MIN;
    warn(true); await rtEval();
    assert.strictEqual(calls.length, 0, 'disabled rules: dry run');
    warn(false); await rtEval();
    assert.ok(!/arbiter|\.send\(|command\(/i.test(require('node:fs').readFileSync(require('node:path').join(__dirname, '../lib/climate/shading.js'), 'utf8')), 'shading.js never touches the arbiter');
    climate.saveFacades([{ id: 'keep', name: 'Alt', azimuthDeg: 0, shading: null }]);
  }

  // --- Awning mode (markise): S1 is the awning drive (a roller shutter entity), RN a rain sensor, SW a plain switch ---
  {
    const sd3 = require('../lib/climate/shading');
    registry.sync('hm', [
      { deviceId: 'RN', channelIndex: 1, field: 'raining', capability: 'rain', name: 'Rain', value: false, available: true, attrs: {} },
      { deviceId: 'SW', channelIndex: 1, field: 'state', capability: 'switch', name: 'Switch', value: false, available: true, attrs: {} },
    ], { full: false });
    const rn = registry.idFor('hm', 'RN', 1, 'raining');
    const sw = registry.idFor('hm', 'SW', 1, 'state');
    const fcs3 = [{ id: 'f', name: 'F', azimuthDeg: 180 }];
    const idsA = { gain: { f: 'g' }, summerMode: 's', heatExpected: 'he', storm: 'st', frost: 'fr', first: { f: 'x' } };
    const legacy3 = { facadeId: 'f', shutterEntityIds: ['x'], closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true, closedTilt: null, openTilt: null };
    assert.strictEqual(JSON.stringify(sd3.buildRules([{ ...legacy3, markise: null }], fcs3, idsA)), JSON.stringify(sd3.buildRules([legacy3], fcs3, idsA)), 'markise null = old rules, byte-identical');

    climate.saveFacades([{ id: 'south', name: 'South', azimuthDeg: 180 }]);
    const fake = (extra = []) => registry.sync('climate', [sig('summerMode', true), sig('heatExpected', false), sig('warning.storm', false, 'alarm'), sig('warning.frost', false, 'alarm'), sig('solarGain.south', 0, 'solarRadiation'), ...extra], { full: false });
    fake();
    const cr5 = createClimateRoutes({ climate });
    const put5 = async (shadingRow) => {
      const out = {};
      await cr5({ method: 'PUT' }, { writeHead() {}, end() {} }, { url: '/api/v1/climate/facades', rawBody: JSON.stringify([{ id: 'south', name: 'South', azimuthDeg: 180, shading: shadingRow }]), json: (d, st = 200) => { out.status = st; out.json = d; } });
      return out;
    };
    const jstr5 = () => JSON.stringify([getSetting(db, 'climate', null), getSetting(db, 'climate.shading', null), ruleStore.list().map((x) => x.id)]);
    const b5 = jstr5();
    for (const [what, row, re] of [
      ['switch entity as target', { shutterEntityIds: [sw], markise: {} }, /not a shutter entity/],
      ['raffstore + markise', { shutterEntityIds: [s3], raffstore: {}, markise: {} }, /cannot be combined/],
      ['extended === retracted', { shutterEntityIds: [s1], markise: { extendedLevel: 50, retractedLevel: 50 } }, /must differ/],
      ['level 101', { shutterEntityIds: [s1], markise: { extendedLevel: 101 } }, /extendedLevel must be a number from 0 to 100/],
      ['unknown key', { shutterEntityIds: [s1], markise: { windInKmh: 40 } }, /markise\.windInKmh: unknown field/],
      ['rain entity of the wrong capability', { shutterEntityIds: [s1], markise: { rainEntityId: sw } }, /rainEntityId/],
      ['frostIn yes', { shutterEntityIds: [s1], markise: { frostIn: 'yes' } }, /frostIn must be true or false/],
    ]) {
      const o = await put5(row);
      assert.strictEqual(o.status, 400, what);
      assert.ok(re.test(o.json.error), `${what}: ${o.json.error}`);
      assert.strictEqual(jstr5(), b5, `${what}: nothing written`);
    }

    // generation
    const aw = { ...legacy3, markise: { extendedLevel: 100, retractedLevel: 0, frostIn: true, nightIn: true, rainEntityId: 'rn' } };
    const g5 = sd3.buildRules([aw], fcs3, idsA);
    assert.deepStrictEqual(g5.rules.map((x) => x.id), ['climate-shade-f-close', 'climate-shade-f-open', 'climate-shade-f-protect']);
    assert.ok(g5.rules.every((x) => x.enabled !== undefined));
    const [ac, ao, ap] = g5.rules;
    const ents = (conds) => conds.map((c) => c.entityId).filter(Boolean);
    assert.ok(ents(ac.branches[0].conditions).includes('st') && ents(ac.branches[0].conditions).includes('fr') && ents(ac.branches[0].conditions).includes('rn'), 'close guards: storm, frost, rain');
    assert.ok(ac.branches[0].conditions.find((c) => c.entityId === 'st').op === '!=' && ac.respectOverride === true);
    assert.strictEqual(ao.branches[0].conditions.length, 0, 'open has no guards');
    assert.ok(ao.triggers.some((x) => x.type === 'astro' && x.event === 'sunset'), 'nightIn adds sunset');
    assert.ok(!sd3.buildRules([{ ...aw, markise: { ...aw.markise, nightIn: false } }], fcs3, idsA).rules[1].triggers.some((x) => x.type === 'astro'));
    assert.strictEqual(ap.respectOverride, false); assert.strictEqual(ap.cooldownSeconds, 0);
    assert.ok(ap.triggers.some((x) => x.type === 'time' && x.mode === 'interval' && x.everyMin === 10), 'interval re-check');
    assert.deepStrictEqual(ap.triggers.filter((x) => x.type === 'event').map((x) => x.entityId), ['st', 'fr', 'rn']);
    assert.ok(ap.branches[0].actions.every((a) => a.level === 0) && ap.branches[0].conditions.some((c) => c.entityId === 'x' && c.op === '>' && c.value === 0.05));
    const rev = sd3.buildRules([{ ...aw, markise: { extendedLevel: 0, retractedLevel: 100 } }], fcs3, idsA).rules;
    assert.ok(rev[0].branches[0].actions.every((a) => a.level === 0) && rev[2].branches[0].actions.every((a) => a.level === 100));
    assert.ok(rev[2].branches[0].conditions.some((c) => c.entityId === 'x' && c.op === '<' && c.value === 0.95), 'reverse direction compares with <');
    const noStorm = sd3.buildRules([aw], fcs3, { ...idsA, storm: null });
    assert.deepStrictEqual(noStorm.rules.map((x) => x.id), ['climate-shade-f-open'], 'no storm entity: no close and no protect rule');
    assert.ok(noStorm.skipped.some((k) => k.id === 'climate-shade-f-close' && /never extends without wind protection/.test(k.reason)) && noStorm.skipped.some((k) => k.reason === 'no wind protection'));
    const rawAw = sd3.buildRules([{ ...aw, markise: { extendedLevel: NaN, retractedLevel: 0 } }], fcs3, idsA);
    assert.ok(rawAw.rules.length === 0 && rawAw.skipped.every((k) => k.reason === 'unknown awning position'));

    // saved through the route: valid and all OFF
    assert.strictEqual((await put5({ shutterEntityIds: [s1], markise: { frostIn: true } })).status, 200);
    fake();
    const gen5 = climate.regenerateShading();
    const C5 = 'climate-shade-south-close'; const O5 = 'climate-shade-south-open'; const P5 = 'climate-shade-south-protect';
    assert.deepStrictEqual(gen5.rules.sort(), [C5, O5, P5].sort());
    for (const id of gen5.rules) { assert.ok(validateRule(ruleStore.get(id), deps).ok, `${id} valid`); assert.strictEqual(ruleStore.get(id).enabled, false, `${id} starts off`); }
    assert.ok(ruleStore.get(P5).branches[0].conditions.some((c) => c.entityId === s1), 'protect checks the first actuator');

    // runtime through the arbiter spy only
    const warn5 = (storm, frost = false) => fake([sig('warning.storm', storm, 'alarm'), sig('warning.frost', frost, 'alarm')]);
    const pos = (v) => registry.sync('hm', [{ ...shutter('S1'), value: v }], { full: false });
    const reset5 = async () => { rt.triggerState = {}; rt.prevValues = {}; calls.length = 0; gain(0); await rtEval(); };
    const climb5 = async () => { for (let i = 0; i < 12; i++) { clock.t += MIN; gain(260); await rtEval(); } };
    const only = (...on) => { for (const id of [C5, O5, P5]) ruleStore.setEnabled(id, on.includes(id)); };
    arbiter._dropLease(s1);
    only(C5); pos(0); clock.t += 5 * MIN;
    warn5(true); await reset5(); await climb5();
    assert.strictEqual(calls.length, 0, 'storm: never extends');
    warn5(null); await reset5(); await climb5();
    assert.strictEqual(calls.length, 0, 'storm unavailable: never extends');
    warn5(false, true); await reset5(); await climb5();
    assert.strictEqual(calls.length, 0, 'frost (frostIn on): never extends');
    warn5(false); await reset5(); await climb5();
    assert.deepStrictEqual(calls.map((c) => [c.deviceId, c.value]), [['S1', 1]], 'no storm: extends');
    // storm flank: protect retracts
    only(P5); pos(1); calls.length = 0; clock.t += 5 * MIN;
    warn5(true); await rtEval();
    assert.deepStrictEqual(calls.map((c) => [c.deviceId, c.value]), [['S1', 0]], 'storm flank retracts');
    // a manual pause on the awning: protect still retracts, extending is skipped because of the lease
    arbiter._setLease(s1, { source: 'manual', actor: 'test', priority: 1000, until: null, reason: 'test' });
    warn5(false); await rtEval(); pos(1); calls.length = 0; clock.t += 5 * MIN;
    warn5(true); await rtEval();
    assert.deepStrictEqual(calls.map((c) => [c.deviceId, c.value]), [['S1', 0]], 'protect overrides the manual pause (retract only)');
    only(C5); warn5(false); await reset5(); await climb5();
    assert.strictEqual(calls.length, 0, 'extending respects the manual pause');
    arbiter._dropLease(s1);
    // interval re-check: still extended during a storm -> retracts again; already retracted -> no command
    warn5(true); pos(1); only(); await rtEval(); calls.length = 0;
    only(P5); clock.t += 10 * MIN; await rtEval();
    assert.deepStrictEqual(calls.map((c) => [c.deviceId, c.value]), [['S1', 0]], 'interval retracts an awning that is still out');
    pos(0); calls.length = 0; clock.t += 10 * MIN; await rtEval();
    assert.strictEqual(calls.length, 0, 'already retracted: no command');
    // dry run: all rules off
    only(); warn5(false); await rtEval(); pos(1); calls.length = 0; clock.t += 5 * MIN;
    warn5(true); await rtEval(); clock.t += 10 * MIN; await rtEval();
    assert.strictEqual(calls.length, 0, 'rules off: 0 calls');

    // switching "Automatisch fahren" off leaves the wind protection on; on switches all three
    assert.strictEqual(climate.setShadingEnabled('south', true), 3);
    assert.strictEqual(climate.setShadingEnabled('south', false), 2);
    assert.ok(ruleStore.get(P5).enabled && !ruleStore.get(C5).enabled && !ruleStore.get(O5).enabled, 'protect stays on');
    ruleStore.setEnabled(P5, false);

    // page: stormOff hint while the storm warner is off, gone when it is on; a warner switch regenerates
    let page5 = (await croute('GET', '/shading')).html;
    assert.ok(page5.includes('id="aw-storm-off"'), 'storm warning off: hint rendered');
    let regen = 0;
    const origRegen = climate.regenerateShading.bind(climate);
    climate.regenerateShading = () => { regen++; return origRegen(); };
    climate.saveSettings({ mode: 'eco' });
    assert.strictEqual(regen, 0, 'unrelated save: no regeneration');
    climate.saveSettings({ warners: { storm: { enabled: true } } });
    assert.strictEqual(regen, 1, 'storm warner switched: regenerated');
    page5 = (await croute('GET', '/shading')).html;
    assert.ok(!page5.includes('id="aw-storm-off"'), 'storm warning on: no hint');
    climate.saveSettings({ warners: { storm: { enabled: false } }, mode: 'comfort' });
    assert.strictEqual(regen, 2);
    climate.regenerateShading = origRegen;
    fake();
    climate.saveFacades([{ id: 'keep', name: 'Alt', azimuthDeg: 0, shading: null }]);
  }

  // HTTP: 415 for non-JSON and 401 with the admin password on and no session
  {
    const http = require('node:http');
    const { createAuth } = require('../lib/web/auth');
    const { createAdminServer } = require('../lib/web/admin');
    const adb = openDb(':memory:');
    const abus = new EventEmitter();
    const server = createAdminServer({ registry: new Registry({ db: adb, bus: abus }), bus: abus, getStatus: () => ({}), arbiter: { command: async () => ({}) }, auth: createAuth({ db: adb }), captureFile: null, routes: [cr2] });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const hreq = (path, headers, body) => new Promise((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: server.address().port, method: 'PUT', path, headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      q.on('error', reject);
      q.end(body);
    });
    const J = { 'Content-Type': 'application/json' };
    assert.strictEqual(await hreq('/api/v1/climate/facades', { 'Content-Type': 'text/plain' }, '[]'), 415);
    const cj = (u, h, b, m = 'POST') => new Promise((resolve, reject) => { const q = http.request({ host: '127.0.0.1', port: server.address().port, method: m, path: u, headers: h }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); q.on('error', reject); q.end(b); });
    await cj('/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await cj('/api/v1/auth/confirm', J, '{}');
    const b4 = jstr();
    assert.strictEqual(await hreq('/api/v1/climate/facades', J, JSON.stringify([{ name: 'X', azimuthDeg: 1 }])), 401);
    assert.strictEqual(jstr(), b4, '401 writes nothing');
    server.close();
  }

  console.log('climate shading: all assertions passed');
})().catch((e) => { console.error(e); process.exit(1); });
