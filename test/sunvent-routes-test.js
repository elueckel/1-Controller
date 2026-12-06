'use strict';
// Sun & ventilation, phase 1b (docs/sunvent-spec.md sections 9-12): the /sunvent page, help, starter rules per covering type
// (always switched off), simulator checks, conflict list, deny cases. Fake clock, in-memory DB, no device, no network.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { validateRule } = require('../lib/rules/schema');
const { mockFields, dryRun } = require('../lib/rules/simulator');
const { zonedMs } = require('../lib/core/time');
const i18n = require('../lib/core/i18n');
const { NAV, esc } = require('../lib/web/adminShell');
const { Climate } = require('../lib/climate/climate');
const { createClimateRoutes } = require('../lib/climate/routes');

const TZ = 'Europe/Berlin';
const at = (m, d, h, mi = 0) => zonedMs({ year: 2026, month: m, day: d }, h * 60 + mi, TZ);
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

(async () => {
  const clock = { t: at(6, 21, 12) };
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  calendar.setHome({ latitude: 52.52, longitude: 13.4, timeZoneId: TZ });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
  const arbiter = new Proxy({}, { get() { throw new Error('creating starter rules must never touch the arbiter'); } });
  let pubs = 0;
  const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, groups, notify, publish: (i, o) => { pubs++; return registry.sync('climate', i, o); }, now: () => clock.t });
  const shutter = (d, attrs = {}) => ({ deviceId: d, channelIndex: 1, field: 'level', capability: 'shutter', name: `Shutter ${d}`, unit: '', room: 'Wohnzimmer', value: 0, available: true, attrs });
  registry.sync('hm', [
    shutter('S1'), shutter('S2'), shutter('S3', { tilt: 0 }),
    { deviceId: 'L1', channelIndex: 0, field: 'lockState', capability: 'lock', name: 'Haustuer', unit: '', room: 'Flur', value: 'LOCKED', available: true, attrs: {} },
    { deviceId: 'W1', channelIndex: 0, field: 'on', capability: 'switch', name: 'Lampe', unit: '', room: 'Flur', value: false, available: true, attrs: {} },
    { deviceId: 'H1', channelIndex: 0, field: 'sp', capability: 'setpoint', name: 'Heizung Wohnzimmer', unit: '°C', room: 'Wohnzimmer', value: 21, available: true, attrs: { actualTemperature: 21 } },
    { deviceId: 'R1', channelIndex: 0, field: 'sol', capability: 'solarRadiation', name: 'Solar', unit: 'W/m²', room: 'Aussen', value: 0, available: true },
  ]);
  const id = (d, f = 'level', ch = 1) => registry.idFor('hm', d, ch, f);
  const [s1, s2, s3, lock, lamp] = [id('S1'), id('S2'), id('S3'), id('L1', 'lockState', 0), id('W1', 'on', 0)];
  groups.save({ id: 'g-shut', name: 'Wohnzimmer-Rollos', kind: 'shutter', members: [s1, s2] });
  groups.save({ id: 'g-lamps', name: 'Lampen', kind: 'switch', members: [lamp] });
  climate.saveSettings({ inputs: { solarRadiation: id('R1', 'sol', 0) }, facades: [{ id: 'f', name: 'Sued', azimuthDeg: 180 }] });
  climate.saveSunvent({ areas: [{ id: 'a', name: 'Wohnzimmer Sued', facadeId: 'f', roomEntityId: id('H1', 'sp', 0) }] });
  const stage = registry.idFor('climate', 'area:a', 0, 'stage');
  assert.ok(stage, 'the stage entity exists after the save');

  const cr = createClimateRoutes({ climate });
  const call = async (method, url, body) => {
    const out = {};
    const res = { writeHead() {}, end(t) { out.html = t; } };
    out.handled = await cr({ method }, res, { url, rawBody: typeof body === 'string' ? body : body === undefined ? '' : JSON.stringify(body), json: (d, s = 200) => { out.status = s; out.json = d; } });
    return out;
  };
  const post = (kind, extra = {}, area = 'a') => call('POST', `/api/v1/climate/sunvent/areas/${area}/rules`, { kind, ...extra });
  const rollo = { entityIds: [s1, s2], positions: { open: 0, shade: 80 } };
  const raff = { entityIds: [s3], positions: { open: 0, shade: 100, tiltHalf: 50, tiltClosed: 100 } };
  const mark = { entityIds: ['g-shut'], positions: { retracted: 0, extended: 100 } };
  const count = () => ruleStore.list().length;

  // ---------------------------------------------------------------- page, de and en
  const index = i18n.readModuleJson('help-index.mjs');
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  const pages = {};
  for (const l of ['de', 'en']) {
    i18n.setHousehold(l);
    const r = await call('GET', '/sunvent');
    assert.ok(r.handled && r.html.includes(`lang="${l}"`), `/sunvent ${l}`);
    assert.ok(r.html.includes(esc(i18n.t(l, 'climate.page.title.sunvent'))) && r.html.includes('src="/static/sunvent.mjs"') && r.html.includes('id="sv-areas"') && r.html.includes('id="sv-warmday"'), `/sunvent ${l}: skeleton`);
    assert.ok(r.html.includes(esc(i18n.t(l, 'sunvent.note'))), `/sunvent ${l}: the page says it moves nothing`);
    assert.ok(r.html.includes('aria-current="page"') && r.html.includes('href="/sunvent"'), `/sunvent ${l}: in the navigation`);
    assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(r.html), `/sunvent ${l}: no inline script`);
    assert.ok(!/Sturm|Frost|storm|frost/i.test(r.html.replace(/<style>[\s\S]*?<\/style>/, '')), `/sunvent ${l}: the page never mentions storm or frost`);
    for (const c of r.html.split('<section class="card"').slice(1)) { const m = /data-help="([^"]*)"/.exec(c.split('</section>')[0]); assert.ok(m && index[m[1]], `/sunvent ${l}: card with a known help id`); }
    pages[l] = r.html;
  }
  i18n.setHousehold('de');
  assert.notStrictEqual(pages.de, pages.en);
  assert.ok(pages.de.includes('Sonne &amp; Lüften') && pages.en.includes('Sun &amp; ventilation'));
  assert.ok(NAV.flatMap((g) => g.items).some((x) => x[0] === '/sunvent' && x[1] === 'nav.climate.sunvent'), 'NAV entry');
  assert.ok(NAV.find((g) => g.group === 'climate').items.some((x) => x[0] === '/sunvent'), 'in the climate group');

  // ---------------------------------------------------------------- help ids and the catalogue
  for (const hid of ['page.climate.sunvent', 'sunvent.stages', 'sunvent.rules']) {
    assert.strictEqual(index[hid].page, '/sunvent', hid);
    for (const l of ['de', 'en']) for (const p of ['title', 'short', 'long']) assert.ok(cats[l][`help.${hid}.${p}`], `${l} help.${hid}.${p}`);
  }
  for (const l of ['de', 'en']) {
    const lines = cats[l]['help.page.climate.sunvent.long'].split('\n').length;
    assert.ok(lines >= 3 && lines <= 6, `${l}: long help has 3 to 6 lines (${lines})`);
    assert.ok(cats[l]['help.page.climate.sunvent.short'].split(/[.!?]\s/).length <= 2, `${l}: short help is one or two sentences`);
  }
  assert.strictEqual(cats.de['nav.climate.sunvent'], 'Sonnenschutz');
  assert.strictEqual(cats.en['nav.climate.sunvent'], 'Sun protection');
  const mjs = read('lib/web/admin-static/sunvent.mjs');
  const keys = new Set([...mjs.matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1]));
  const dyn = (prefix, list, suffix = '') => list.forEach((x) => keys.add(`${prefix}${x}${suffix}`));
  dyn('sunvent.chip.', ['none', 'useSun', 'light', 'medium', 'full', 'noData', 'changes']);
  dyn('sunvent.lage.', [0, 1, 2]);
  for (const k of ['coolAboveC', 'warmMarginK', 'useSunMaxK', 'closeAboveWm2', 'openBelowWm2', 'closeDwellMin', 'openDwellMin', 'leadMin', 'cloudyPct', 'glareMaxElevDeg']) { dyn('sunvent.f.', [k]); dyn('sunvent.f.', [k], 'Hint'); }
  dyn('sunvent.test.', ['beamWm2', 'elevDeg', 'R_heat', 'R_cool', 'S', 'maxTodayC', 'cloudPct', 'sunOnWall', 'soon']);
  dyn('sunvent.dlg.pos.', ['open', 'shade', 'tiltHalf', 'tiltClosed', 'retracted', 'extended']);
  dyn('sunvent.dlg.kind.', ['rollo', 'raffstore', 'markise']);
  dyn('sunvent.dlg.opt.', ['storm', 'frost']);
  dyn('sunvent.dlg.', ['stormMissing', 'frostMissing']);
  dyn('sunvent.missing.', ['radiation', 'location', 'forecast', 'room', 'facades', 'none']);
  dyn('rules.o.season.', ['spring', 'summer', 'autumn', 'winter']);
  for (const k of Object.keys(cats.de).filter((x) => /^(sunvent\.|climate\.sunvent\.|help\.(page\.climate\.sunvent|sunvent\.))/.test(x))) keys.add(k);
  assert.ok(keys.size > 100, 'the catalogue has the sunvent keys');
  for (const k of keys) {
    if (k.endsWith('.')) continue;
    for (const l of ['de', 'en']) assert.ok(typeof cats[l][k] === 'string' && cats[l][k].trim(), `${l} ${k} missing`);
    if (!/^rules\.o\.season\./.test(k)) assert.notStrictEqual(cats.de[k], cats.en[k], `${k}: de equals en`);
    assert.ok(!/Entity|Release|Override/.test(cats.de[k] + cats.en[k]), `${k}: forbidden word`);
    assert.strictEqual([...cats.de[k].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(), [...cats.en[k].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(), `${k}: placeholders`);
  }

  // ---------------------------------------------------------------- the view: facades, missing, warners, defaults
  {
    const v = (await call('GET', '/api/v1/climate/sunvent')).json;
    assert.deepStrictEqual(v.facades, [{ id: 'f', name: 'Sued' }]);
    assert.strictEqual(v.defaults.coolAboveC, 24);
    assert.deepStrictEqual(v.conflicts, []);
    assert.deepStrictEqual(v.areas[0].rules, []);
    assert.ok(Array.isArray(v.missing) && !v.missing.includes('room') && !v.missing.includes('facades'));
    assert.ok(!v.missing.some((k) => /storm|frost|sturm/i.test(k)), 'never "missing" for storm or frost');
    assert.deepStrictEqual(v.warners, { storm: false, frost: false });
  }

  // ---------------------------------------------------------------- 401, 404, 400 and what 400 leaves behind
  {
    const n0 = count();
    assert.strictEqual((await post('rollo', rollo, 'nope')).status, 404, 'unknown area');
    assert.strictEqual((await call('POST', '/api/v1/climate/sunvent/areas/a/rules', '{x')).status, 400, 'bad JSON');
    assert.strictEqual((await call('POST', '/api/v1/climate/sunvent/areas/a/rules', '[]')).status, 400);
    assert.strictEqual((await post('garage', rollo)).status, 400, 'unknown kind');
    assert.strictEqual((await post('rollo', { ...rollo, entityIds: [lock] })).status, 400, 'a lock is refused');
    assert.strictEqual((await post('rollo', { ...rollo, entityIds: [s1, lock] })).status, 400, 'a lock among shutters is refused');
    assert.strictEqual((await post('rollo', { ...rollo, entityIds: [lamp] })).status, 400, 'a switch is refused');
    assert.strictEqual((await post('rollo', { ...rollo, entityIds: ['g-lamps'] })).status, 400, 'a switch group is refused');
    assert.strictEqual((await post('rollo', { ...rollo, entityIds: ['zz'] })).status, 400);
    assert.strictEqual((await post('rollo', { ...rollo, entityIds: [] })).status, 400);
    assert.strictEqual((await post('rollo', { ...rollo, positions: { open: 0 } })).status, 400, 'shade position missing');
    assert.strictEqual((await post('rollo', { ...rollo, positions: { open: 0, shade: 120 } })).status, 400);
    assert.strictEqual((await post('rollo', { ...rollo, positions: { open: 0, shade: 80, tiltHalf: 1 } })).status, 400, 'unknown position');
    assert.strictEqual((await post('rollo', { ...rollo, options: { dayFrom: '7:00' } })).status, 400);
    assert.strictEqual((await post('rollo', { ...rollo, options: { storm: 'yes' } })).status, 400);
    assert.strictEqual((await post('rollo', { ...rollo, options: { bogus: true } })).status, 400);
    assert.strictEqual((await post('rollo', { ...rollo, extra: 1 })).status, 400);
    const r = await post('rollo', { ...rollo, entityIds: [lock] });
    assert.ok(typeof r.json.error === 'string' && 'path' in r.json);
    assert.strictEqual(count(), n0, 'a 400 saves nothing');
  }

  // ---------------------------------------------------------------- Rollo
  const dep = { registry, variables, groups, calendar, notify };
  const noOp = (r, op) => assert.ok(!JSON.stringify(r).includes(`"op":"${op}"`), `${r.id}: no "${op}" comparison`);
  let rolloRule;
  {
    const r = await post('rollo', { ...rollo, options: { storm: true, morning: true } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json.rules.map((x) => x.id), ['sunvent-a-rollo', 'sunvent-a-rollo-morning']);
    assert.deepStrictEqual(r.json.notes, ['stormMissing'], 'storm asked for, no storm entity: said so, branch left out');
    rolloRule = ruleStore.get('sunvent-a-rollo');
    for (const x of [rolloRule, ruleStore.get('sunvent-a-rollo-morning')]) {
      assert.ok(validateRule(x, dep).ok, `${x.id} is valid`);
      assert.strictEqual(x.enabled, false, 'created switched off');
      assert.strictEqual(x.cooldownSeconds, 0);
      assert.strictEqual(x.respectOverride, true);
      assert.strictEqual(x.category, 'Sonne & Lüften');
      assert.ok(!('managedBy' in x) || !x.managedBy, 'no managedBy');
      assert.ok(x.note.length > 10);
      noOp(x, '!=');
    }
    assert.deepStrictEqual(rolloRule.triggers, [{ type: 'event', entityId: stage }], 'stage changes: event trigger without a target value');
    assert.strictEqual(rolloRule.branches.length, 2, 'no warning branch without the entity');
    const [open, shade] = rolloRule.branches;
    assert.deepStrictEqual(open.conditions.map((c) => [c.kind, c.op, c.value]), [['device', '=', 0], ['sunPosition', '>', 8]]);
    assert.strictEqual(open.conditions[1].field, 'elevation');
    assert.deepStrictEqual(open.actions.map((a) => [a.type, a.entityId, a.level]), [['shutter', s1, 0], ['shutter', s2, 0]]);
    assert.deepStrictEqual([shade.conditions[0].op, shade.conditions[0].value], ['>=', 1]);
    const grp = shade.conditions[1];
    assert.strictEqual(grp.kind, 'group');
    assert.deepStrictEqual([grp.conditions[0].kind, grp.conditions[0].from, grp.conditions[0].to], ['time', '07:00', '23:59']);
    assert.deepStrictEqual([grp.conditions[1].entityId, grp.conditions[1].op, grp.conditions[1].value, grp.conditions[1].combine], [s1, '<', 0.8, 'OR'], 'first actuator under the shade position');
    assert.deepStrictEqual(shade.actions.map((a) => a.level), [80, 80]);
    const morning = ruleStore.get('sunvent-a-rollo-morning');
    assert.deepStrictEqual(morning.triggers, [{ type: 'time', mode: 'daily', at: '07:00' }]);
    assert.deepStrictEqual(morning.branches[0].conditions.map((c) => [c.op, c.value]), [['>=', 1]]);
    // second call: 409, nothing changes
    const n = count();
    const again = await post('rollo', rollo);
    assert.strictEqual(again.status, 409);
    assert.strictEqual(count(), n);
    assert.strictEqual(ruleStore.get('sunvent-a-rollo').enabled, false);
    // a shutter group works too: the first member is the "first actuator"
    const g = await post('rollo', { ...rollo, entityIds: ['g-shut'] }, 'a');
    assert.strictEqual(g.status, 409, 'same area and kind again');
  }

  // ---------------------------------------------------------------- simulator: the rule does what it says
  {
    const sim = (rule, values, month, day, h, mi = 0) => {
      const ms = at(month, day, h, mi);
      const ctx = calendar.context(ms);
      const time = `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
      return dryRun(rule, { ...ctx, fields: mockFields(rule).filter((f) => f.key in values).map((f) => ({ ...f, kind: 'number', value: values[f.key] })), time, variables: {}, nowMs: ms });
    };
    const lvl = (r) => r.actions.map((a) => a.level);
    // stage 2 at 05:00 with the shutter closed (1 = closed): no action; at 08:00: shade
    let r = sim(rolloRule, { [stage]: 2, [s1]: 1 }, 6, 21, 5);
    assert.deepStrictEqual([r.fired, r.actions.length], [false, 0], 'stage 2 at 05:00, closed: nothing');
    r = sim(rolloRule, { [stage]: 2, [s1]: 1 }, 6, 21, 8);
    assert.deepStrictEqual([r.fired, lvl(r)], [true, [80, 80]], 'stage 2 at 08:00: shade');
    // the shutter is still up in the early hours: the "first actuator under L" branch lets it move
    r = sim(rolloRule, { [stage]: 3, [s1]: 0 }, 6, 21, 5);
    assert.deepStrictEqual([r.fired, lvl(r)], [true, [80, 80]], 'open shutter, early: shade');
    // stage 0: only with the sun above 8 degrees
    const low = calendar.context(at(6, 21, 5)).sunElevationDeg;
    assert.ok(low < 8, `sun at 05:00 is low (${low})`);
    r = sim(rolloRule, { [stage]: 0, [s1]: 0.8 }, 6, 21, 5);
    assert.deepStrictEqual([r.fired, r.actions.length], [false, 0], 'stage 0, sun below 8 degrees: nothing');
    r = sim(rolloRule, { [stage]: 0, [s1]: 0.8 }, 6, 21, 12);
    assert.deepStrictEqual([r.fired, lvl(r)], [true, [0, 0]], 'stage 0, high sun: open');
    // no value for the stage (unreachable): the trigger does not fire
    r = sim(rolloRule, { [s1]: 0 }, 6, 21, 12);
    assert.strictEqual(r.fired, false);
  }

  // ---------------------------------------------------------------- Raffstore, with the warning entities present
  const sig = (field, value) => ({ deviceId: 'signals', channelIndex: 0, field, name: field, capability: 'alarm', unit: '', room: 'Climate', value, available: true, attrs: {} });
  let raffRule;
  {
    const n0 = (await call('GET', '/api/v1/climate/sunvent')).json;
    assert.deepStrictEqual(n0.warners, { storm: false, frost: false });
    // the warners are published (faked after the save: a tick would republish the real, empty set)
    registry.sync('climate', [sig('warning.storm', false), sig('warning.frost', false)], { full: false });
    const warners = (await call('GET', '/api/v1/climate/sunvent')).json.warners;
    assert.deepStrictEqual(warners, { storm: true, frost: true });
    const storm = registry.idFor('climate', 'signals', 0, 'warning.storm');
    const frost = registry.idFor('climate', 'signals', 0, 'warning.frost');
    const r = await post('raffstore', { ...raff, options: { storm: true, frost: true, morning: true } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    assert.deepStrictEqual(r.json.notes, []);
    raffRule = ruleStore.get('sunvent-a-raffstore');
    assert.ok(validateRule(raffRule, dep).ok);
    assert.deepStrictEqual([raffRule.enabled, raffRule.cooldownSeconds, raffRule.respectOverride], [false, 0, true]);
    assert.strictEqual(raffRule.branches.length, 4);
    const [warn, open, half, closed] = raffRule.branches;
    assert.deepStrictEqual(warn.conditions.map((c) => [c.entityId, c.op, c.value, c.combine || null]), [[storm, '=', true, null], [frost, '=', true, 'OR']], 'first branch: warning = true');
    assert.strictEqual(warn.actions.length, 0, '... and no action');
    noOp(raffRule, '!=');
    assert.deepStrictEqual(open.conditions.map((c) => c.kind), ['device', 'sunPosition']);
    assert.deepStrictEqual(open.actions.map((a) => [a.level, a.slatsLevel]), [[0, undefined]]);
    assert.deepStrictEqual(half.conditions[0].conditions.map((c) => [c.op, c.value, c.combine || null]), [['=', 1, null], ['=', 2, 'OR']], 'stage 1 or 2');
    assert.deepStrictEqual(half.conditions[1], { kind: 'time', from: '07:00', to: '23:59' }, 'early protection');
    assert.deepStrictEqual(half.actions.map((a) => [a.level, a.slatsLevel]), [[100, 50]]);
    assert.deepStrictEqual([closed.conditions[0].op, closed.conditions[0].value], ['=', 3]);
    assert.deepStrictEqual(closed.actions.map((a) => [a.level, a.slatsLevel]), [[100, 100]]);
    const m = ruleStore.get('sunvent-a-raffstore-morning');
    assert.deepStrictEqual(m.branches.map((b) => b.conditions.length), [2, 1, 1], 'warning, stage 3, stage 1 and up');
    // without the early-protection option the time condition is gone
    ruleStore.delete('sunvent-a-raffstore');
    ruleStore.delete('sunvent-a-raffstore-morning');
    const r2 = await post('raffstore', { ...raff, options: { earlyProtect: false } });
    assert.strictEqual(r2.status, 200);
    assert.ok(ruleStore.get('sunvent-a-raffstore').branches.every((b) => !b.conditions.some((c) => c.kind === 'time')));
    // simulator: a storm warning means "no action" (the first branch wins)
    const ms = at(6, 21, 12);
    const rule = raffRule;
    const sim = (values) => dryRun(rule, { ...calendar.context(ms), fields: mockFields(rule).filter((f) => f.key in values).map((f) => ({ ...f, kind: f.key === storm || f.key === frost ? 'boolean' : 'number', value: values[f.key] })), time: '12:00', variables: {}, nowMs: ms });
    let s = sim({ [stage]: 3, [storm]: true, [frost]: false });
    assert.deepStrictEqual([s.fired, s.branchIndex, s.actions.length], [true, 0, 0], 'storm on: matched, no action');
    s = sim({ [stage]: 3, [storm]: false, [frost]: false });
    assert.deepStrictEqual([s.branchIndex, s.actions.map((a) => a.slatsLevel)], [3, [100]], 'storm off: stage 3 closes the slats');
    s = sim({ [stage]: 1, [storm]: false, [frost]: false });
    assert.deepStrictEqual([s.branchIndex, s.actions.map((a) => a.slatsLevel)], [2, [50]], 'stage 1: slats half');
    // frost alone is enough, too
    s = sim({ [stage]: 2, [storm]: false, [frost]: true });
    assert.strictEqual(s.actions.length, 0);
  }

  // ---------------------------------------------------------------- Markise: storm suggestion, winter option, morning rule
  let markRule;
  {
    const storm = registry.idFor('climate', 'signals', 0, 'warning.storm');
    const r = await post('markise', { ...mark, options: { storm: true, winterOff: true, morning: true, dayFrom: '08:30' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.json));
    markRule = ruleStore.get('sunvent-a-markise');
    assert.ok(validateRule(markRule, dep).ok);
    assert.deepStrictEqual([markRule.enabled, markRule.cooldownSeconds, markRule.respectOverride], [false, 0, true]);
    const [warn, inn, out] = markRule.branches;
    assert.deepStrictEqual(warn.conditions.map((c) => [c.entityId, c.op, c.value]), [[storm, '=', true]]);
    assert.deepStrictEqual(inn.conditions.map((c) => [c.op, c.value]), [['=', 0]], 'stage 0: retract, also at night (no time condition)');
    assert.deepStrictEqual(inn.actions.map((a) => [a.entityId, a.level]), [['g-shut', 0]], 'a group is the action target');
    assert.deepStrictEqual(out.conditions.slice(0, 2).map((c) => c.kind === 'time' ? [c.from, c.to] : [c.op, c.value]), [['>=', 1], ['08:30', '23:59']]);
    const winter = out.conditions[2];
    assert.deepStrictEqual([winter.kind, winter.conditions.map((c) => c.season), winter.conditions.map((c) => c.combine || null)], ['group', ['spring', 'summer', 'autumn'], [null, 'OR', 'OR']], 'not winter, via the season condition');
    assert.deepStrictEqual(out.actions.map((a) => a.level), [100]);
    assert.strictEqual(ruleStore.get('sunvent-a-markise-morning').triggers[0].at, '08:30');
    noOp(markRule, '!=');
    // simulator: in winter the awning is not extended (January), in July it is
    const sim = (m, d) => { const t = at(m, d, 12); return dryRun(markRule, { ...calendar.context(t), fields: mockFields(markRule).filter((f) => f.key === stage).map((f) => ({ ...f, kind: 'number', value: 2 })), time: '12:00', variables: {}, nowMs: t }); };
    assert.deepStrictEqual([sim(7, 15).fired, sim(7, 15).actions.map((a) => a.level)], [true, [100]], 'July: extend');
    assert.strictEqual(sim(1, 15).fired, false, 'January: not extended');
  }

  // ---------------------------------------------------------------- conflicts and the rules that use an area
  {
    const v0 = (await call('GET', '/api/v1/climate/sunvent')).json;
    assert.deepStrictEqual(v0.conflicts, [], 'all new rules are off: no conflict');
    assert.deepStrictEqual(v0.areas[0].rules.map((x) => x.id).sort(), ['sunvent-a-markise', 'sunvent-a-markise-morning', 'sunvent-a-raffstore', 'sunvent-a-rollo', 'sunvent-a-rollo-morning'], 'the rules that read the area are listed');
    assert.ok(v0.areas[0].rules.every((x) => x.enabled === false));
    // an unrelated rule is not listed
    ruleStore.save({ id: 'other', name: 'other', enabled: true, triggers: [{ type: 'event', entityId: s1, op: '>', to: 1 }], branches: [{ conditions: [], actions: [{ type: 'shutter', entityId: s1, level: 10 }] }] });
    assert.ok(!(await call('GET', '/api/v1/climate/sunvent')).json.areas[0].rules.some((x) => x.id === 'other'));
    // a shading rule (on) and a starter rule (on) on the same shutter
    const shadeBody = { name: 'shade', enabled: true, triggers: [{ type: 'event', entityId: s1, op: '>', to: 1 }], branches: [{ conditions: [], actions: [{ type: 'shutter', entityId: s1, level: 80 }] }] };
    ruleStore.save({ ...shadeBody, id: 'climate-shade-sued-close', managedBy: 'climate' });
    assert.deepStrictEqual((await call('GET', '/api/v1/climate/sunvent')).json.conflicts, [], 'the starter rule is still off');
    ruleStore.setEnabled('sunvent-a-rollo', true);
    let c = (await call('GET', '/api/v1/climate/sunvent')).json.conflicts;
    assert.deepStrictEqual(c.map((x) => [x.entityId, x.shadeRules, x.sunventRules]), [[s1, ['climate-shade-sued-close'], ['sunvent-a-rollo']]], 'one shutter, both on');
    assert.strictEqual(c[0].name, 'Shutter S1');
    // groups are resolved on both sides
    ruleStore.setEnabled('sunvent-a-rollo', false);
    ruleStore.setEnabled('sunvent-a-markise', true); // acts on the group g-shut = s1, s2
    ruleStore.save({ ...shadeBody, id: 'climate-shade-sued-open', managedBy: 'climate', branches: [{ conditions: [], actions: [{ type: 'shutter', entityId: s2, level: 0 }] }] });
    c = (await call('GET', '/api/v1/climate/sunvent')).json.conflicts;
    assert.deepStrictEqual(c.map((x) => x.entityId).sort(), [s1, s2].sort(), 'group members count');
    ruleStore.setEnabled('climate-shade-sued-close', false);
    ruleStore.setEnabled('climate-shade-sued-open', false);
    assert.deepStrictEqual((await call('GET', '/api/v1/climate/sunvent')).json.conflicts, [], 'a disabled rule is no conflict');
    ruleStore.setEnabled('sunvent-a-markise', false);
  }

  // ---------------------------------------------------------------- no device write path in the new files
  {
    for (const f of ['lib/climate/sunventRules.js', 'lib/web/admin-static/sunvent.mjs', 'lib/climate/pages.js']) {
      const src = read(f);
      assert.ok(!/arbiter/i.test(src), `${f}: no arbiter`);
      assert.ok(!/\bcommand\(|\.send\(|sendHm|systemRequest/.test(src), `${f}: no command`);
    }
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(mjs), 'sunvent.mjs: no innerHTML');
    assert.ok(!/fetch\(/.test(mjs), 'only the shared api helper talks to the server');
    assert.ok(!/\/api\/v1\/(entities\/[^'`]*\/command|rules\/[^'`]*\/(run|enabled)|scenes)/.test(mjs), 'sunvent.mjs: no command, run or enable call');
    const rules = read('lib/climate/sunventRules.js');
    assert.ok(/enabled: false/.test(rules), 'the starter rules are drafted switched off');
    // all saved sunvent rules are off, whatever the options
    assert.ok(ruleStore.list().filter((r) => r.id.startsWith('sunvent-')).every((r) => r.enabled === false || ['sunvent-a-rollo', 'sunvent-a-markise'].includes(r.id)));
  }

  // ---------------------------------------------------------------- the real admin server: page, module, 401 with a password
  {
    const { createAuth } = require('../lib/web/auth');
    const { createAdminServer } = require('../lib/web/admin');
    const adb = openDb(':memory:');
    const abus = new EventEmitter();
    let reached = 0;
    const server = createAdminServer({ registry: new Registry({ db: adb, bus: abus }), bus: abus, getStatus: () => ({}), arbiter: { command: async () => ({}) }, auth: createAuth({ db: adb }), captureFile: null, routes: [async (req, res, c) => { if (c.url.startsWith('/api/v1/climate/sunvent') || c.url === '/sunvent') reached++; return cr(req, res, c); }] });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const hreq = (method, p, body) => new Promise((resolve, reject) => { const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let d = ''; res.on('data', (x) => { d += x; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); }); q.on('error', reject); q.end(body); });
    assert.strictEqual((await hreq('GET', '/sunvent')).status, 200, 'page without a password');
    const m = await hreq('GET', '/static/sunvent.mjs');
    assert.ok(m.status === 200 && m.body.includes('/api/v1/climate/sunvent'), 'the module is served');
    await hreq('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await hreq('POST', '/api/v1/auth/confirm', '{}');
    reached = 0;
    assert.strictEqual((await hreq('POST', '/api/v1/climate/sunvent/areas/a/rules', JSON.stringify({ kind: 'rollo', ...rollo }))).status, 401);
    assert.strictEqual((await hreq('GET', '/api/v1/climate/sunvent')).status, 401);
    assert.ok(!(await hreq('GET', '/sunvent')).body.includes('id="sv-areas"'), 'the page needs a session (login page instead)');
    assert.strictEqual(reached, 0, 'no route reached without a session');
    server.close();
  }

  console.log('sunvent-routes: ok');
})().catch((e) => { console.error(e); process.exit(1); });
