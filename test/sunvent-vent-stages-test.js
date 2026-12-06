'use strict';
// Ventilation level tables (docs/sunvent-vent-plan.md, addendum 2026-12-03): window positions per level, the mild table
// (by season or forecast), the draught guard for the lower windows, the starter-rule gap and the new-area default. Fake clock,
// in-memory DB, no device, no network.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { mockFields, dryRun } = require('../lib/rules/simulator');
const i18n = require('../lib/core/i18n');
const vv = require('../lib/climate/sunventVent');
const { mkVentWorld, at } = require('./fixtures/vent-world');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const HOME = { state: 'home', src: 'var' };
const A = { ...vv.VENT_DEFAULTS, id: 'v', name: 'W', coolMode: 'off', openDwellMin: 0, closeDwellMin: 0 };
const X = (o = {}) => ({ now: 0, rIn: 27, rOut: 14, rain: false, presence: HOME, pause: false, night: false, max24h: null, ...o });
const ev = (a, w, rt) => { const r = rt || { st: vv.newVentState(), dec: null }; return { rt: r, ...vv.evaluateVent(r, a, w) }; };

(async () => {
  i18n.setHousehold('de');

  // ---------------------------------------------------------------- the default behaves like LEVELS
  {
    const explicit = { ...A, top1: 50, bottom1: 0, top2: 100, bottom2: 0, top3: 100, bottom3: 100, mildWhen: 'off', bottomMinOutdoorC: 0 };
    let n = 0;
    for (const rIn of [20, 25, 26, 27, 28, 30]) for (const rOut of [5, 10, 14, 20]) for (const night of [false, true]) for (const coolMode of ['on', 'off']) {
      for (const season of ['spring', 'summer', undefined]) for (const max24h of [20, 30]) {
        const w = X({ rIn, rOut, night, season, max24h });
        const r = ev({ ...A, coolMode }, w);
        assert.strictEqual(r.view.top, vv.LEVELS.top[r.view.level], 'top = LEVELS');
        assert.strictEqual(r.view.bottom, vv.LEVELS.bottom[r.view.level], 'bottom = LEVELS');
        assert.strictEqual(r.view.mild, false);
        assert.ok(!('pos' in r.expl) && !r.expl.facts.some((f) => f[0] === 'table'), 'default text: no table, no positions');
        assert.strictEqual(ev({ ...explicit, coolMode }, w).view.level, r.view.level, 'explicit defaults = defaults');
        n++;
      }
    }
    assert.ok(n > 400);
    assert.deepStrictEqual(vv.posOf(A, false), vv.LEVELS);
    assert.strictEqual(vv.tablesOf(A).length, 1, 'mildWhen off: one table');
    assert.strictEqual(vv.tablesOf({ ...A, mildWhen: 'season' }).length, 2);
    // bottomMinOutdoorC 0 never caps, however cold (above minOutdoorC 0)
    const cold = ev({ ...A, minOutdoorC: 0 }, X({ rIn: 30, rOut: 1 }));
    assert.deepStrictEqual([cold.view.level, cold.view.bottom], [3, 100], 'no draught guard at 0');
  }

  // ---------------------------------------------------------------- validation: deny with a path
  const w0 = mkVentWorld().setup(null);
  const ids = w0.ids();
  {
    const area = { id: 'v', name: 'W', roomEntityId: ids.room };
    const deny = (extra, p, why) => {
      let err = null;
      try { w0.climate.saveVents({ vents: [{ ...area, ...extra }] }); } catch (e) { err = e; }
      assert.ok(err, `${why}: refused`);
      assert.strictEqual(err.path, `vents[0].${p}`, `${why}: path ${err.path}`);
      return err;
    };
    deny({ top1: 0 }, 'top1', 'upper windows never 0 on an open level');
    deny({ mildTop1: 0 }, 'mildTop1', 'mild upper 0');
    assert.ok(/must not be below top1/.test(deny({ top1: 100, top2: 50 }, 'top2', 'top2 below top1').message));
    assert.ok(/must not be below mildBottom2/.test(deny({ mildBottom2: 50, mildBottom3: 0 }, 'mildBottom3', 'mild bottom 3 below 2').message));
    deny({ bottom1: 30 }, 'bottom1', '30 is not a position');
    deny({ mildWhen: 'x' }, 'mildWhen', 'unknown mildWhen');
    deny({ bottomMinOutdoorC: 31 }, 'bottomMinOutdoorC', 'range');
    deny({ top3: '100' }, 'top3', 'a string is not a number');
    deny({ mildBottom1: '50' }, 'mildBottom1', 'a string is not a number (mild)');
    assert.strictEqual(w0.climate.vents().vents.length, 0, 'nothing saved on a refusal');
    const ok = w0.climate.saveVents({ vents: [{ ...area, bottom1: 50, bottom2: 50, mildWhen: 'season', bottomMinOutdoorC: 16 }] });
    assert.strictEqual(ok.vent.settings.vents[0].bottom2, 50);
    // an area saved before the tables existed: defaults fill in, the guard stays off
    const db = w0.db;
    db.prepare("UPDATE settings SET value = ? WHERE key = 'climate.sunvent.vent'").run(JSON.stringify({ vents: [{ id: 'v', name: 'W', roomEntityId: ids.room }] }));
    const old = w0.climate.vents().vents[0];
    assert.deepStrictEqual([old.bottomMinOutdoorC, old.mildWhen, old.bottom3, old.mildBottom3], [0, 'off', 100, 50], 'missing keys: defaults, guard off');
  }

  // ---------------------------------------------------------------- table choice
  {
    const S = { ...A, mildWhen: 'season' };
    for (const [season, mild] of [['spring', true], ['autumn', true], ['winter', true], ['summer', false], [undefined, false]]) {
      const r = ev(S, X({ rIn: 30, season }));
      assert.strictEqual(r.view.mild, mild, `season ${season}`);
      assert.deepStrictEqual([r.view.level, r.view.top, r.view.bottom], [3, 100, mild ? 50 : 100], `positions ${season}`);
      assert.ok(r.expl.facts.some((f) => f[0] === 'table' && f[1].which === (mild ? 'mild' : 'main') && f[1].src === 'season'));
    }
    const F = { ...A, mildWhen: 'forecast' };
    const rt = { st: vv.newVentState(), dec: null };
    const m = (max24h, now) => ev(F, X({ max24h, now }), rt).view.mild;
    assert.strictEqual(m(null, 0), true, 'start: off = mild');
    assert.strictEqual(m(26, 1), false, '26: hot');
    assert.strictEqual(m(25.5, 2), false, '25.5: still hot');
    assert.strictEqual(m(null, 3), false, 'no forecast: the last state');
    assert.strictEqual(m(25, 4), true, '25: off');
    assert.strictEqual(m(25.5, 5), true, '25.5: still mild');
    assert.strictEqual(m(26, 6), false, '26 again');
    assert.deepStrictEqual(vv.persistVent(rt.st).hot, { on: true });
    // a probe may name the table
    assert.strictEqual(ev({ ...A, mildWhen: 'off' }, X({ rIn: 30, mild: true })).view.bottom, 50, 'x.mild is taken as it is');
  }

  // ---------------------------------------------------------------- the same level in the other table: view and journal 'table', no 'decision'
  {
    const S = { ...A, mildWhen: 'season' };
    const rt = { st: vv.newVentState(), dec: null };
    const a1 = ev(S, X({ rIn: 30, season: 'summer', now: 0 }), rt);
    assert.ok(a1.entries.some((e) => e.kind === 'decision'), 'first: level 0 -> 3');
    const a2 = ev(S, X({ rIn: 30, season: 'spring', now: 60000 }), rt);
    assert.deepStrictEqual([a2.view.level, a2.view.bottom, a2.view.mild], [3, 50, true], 'same level, other positions');
    assert.deepStrictEqual(a2.entries.map((e) => e.kind), ['table'], 'only a table entry');
    assert.ok(a2.entries[0].pos && a2.entries[0].pos.bottom[3] === 50, 'the entry carries the positions');
    const text = require('../lib/climate/sunventText').renderVent(a2.entries[0], 'de', 'Europe/Berlin');
    assert.ok(/Stufe 3: oben 100 %, unten 50 %/.test(text) && /milde Tabelle/.test(text), text);
    assert.strictEqual(ev(S, X({ rIn: 30, season: 'spring', now: 120000 }), rt).entries.length, 0, 'no repeat');
  }

  // ---------------------------------------------------------------- safety denies at once, whatever table
  {
    const S = { ...A, mildWhen: 'season', bottom1: 50, bottom2: 50 };
    const cases = { rain: { rain: true }, 'rain unknown': { rain: null }, away: { presence: { state: 'away', src: 'var' } }, 'presence unknown': { presence: { state: 'unknown', src: null } }, 'room missing': { rIn: null }, 'outdoor missing': { rOut: null }, 'pause and rain': { rain: true, pause: true } };
    for (const [why, o] of Object.entries(cases)) {
      const rt = { st: vv.newVentState(), dec: null };
      const up = ev(S, X({ rIn: 30, season: 'spring', now: 0 }), rt);
      assert.ok(up.view.level > 0 && up.view.allowed, 'open first');
      const r = ev(S, X({ rIn: 30, season: 'spring', now: 60000, ...o }), rt);
      assert.deepStrictEqual([r.view.level, r.view.top, r.view.bottom, r.view.allowed], [0, 0, 0, false], why);
      assert.strictEqual(r.view.mild, true, `${why}: the table is still reported`);
    }
  }

  // ---------------------------------------------------------------- draught guard (bottomMinOutdoorC)
  {
    const G = { ...A, bottomMinOutdoorC: 16 };
    const rt = { st: vv.newVentState(), dec: null };
    const lv = (rOut, now, o = {}) => ev(G, X({ rIn: 30, rOut, now, ...o }), rt);
    let r = lv(14, 0);
    assert.deepStrictEqual([r.view.level, r.view.bottom, r.view.key], [2, 0, 'draftCap'], 'cold outside: capped below the lower windows');
    assert.ok(/Zugluft/.test(require('../lib/climate/sunventText').renderVent(r.entries[0], 'de', 'UTC')), 'the reason says draught');
    r = lv(16, 1);
    assert.deepStrictEqual([r.view.level, r.view.bottom], [3, 100], '16: allowed');
    assert.strictEqual(lv(15.5, 2).view.level, 3, 'hysteresis: still allowed');
    assert.strictEqual(lv(15, 3).view.level, 2, '15: capped again');
    // safety wins
    r = lv(20, 4);
    assert.strictEqual(r.view.level, 3);
    r = lv(20, 5, { rain: true });
    assert.deepStrictEqual([r.view.level, r.view.bottom, r.view.allowed], [0, 0, false], 'rain beats everything');
    // the cap follows the active table: lower windows half from level 1 in the main table -> no level at all
    const H = { ...A, bottomMinOutdoorC: 16, bottom1: 50, bottom2: 50 };
    assert.deepStrictEqual([ev(H, X({ rIn: 30, rOut: 14 })).view.level, ev(H, X({ rIn: 30, rOut: 14 })).view.key], [0, 'draftCap']);
    // mild table: bottom 0/50/50 -> level 1 is the highest with the lower windows shut
    const M = { ...A, bottomMinOutdoorC: 16, mildWhen: 'season', mildBottom2: 50 };
    assert.strictEqual(ev(M, X({ rIn: 30, rOut: 14, season: 'spring' })).view.level, 1, 'mild: capped at 1');
    assert.strictEqual(ev(M, X({ rIn: 30, rOut: 14, season: 'summer' })).view.level, 2, 'main: capped at 2');
    assert.strictEqual(ev({ ...G, bottomMinOutdoorC: 0 }, X({ rIn: 30, rOut: 14 })).view.level, 3, 'guard off');
  }

  // ---------------------------------------------------------------- Climate: entities, restart, missing forecast
  {
    const w = mkVentWorld();
    w.clock.t = at(4, 15, 12);
    w.setup({ mildWhen: 'season', openDwellMin: 0, closeDwellMin: 0 }, { C: 30, O: 15 });
    w.clock.t = at(4, 15, 12);
    w.set({ C: 30, O: 15 });
    w.climate.tick();
    const item = w.climate.sunventView().vent.items[0];
    assert.deepStrictEqual([item.level, item.top, item.bottom, item.mild], [3, 100, 50, true], JSON.stringify(item));
    const val = (f) => w.registry.getState(w.entity(f)).value;
    assert.deepStrictEqual([val('top'), val('bottom')], [100, 50], 'entities carry the mild table');
    w.clock.t = at(6, 21, 12);
    w.set({ C: 30, O: 15 });
    w.climate.tick();
    assert.strictEqual(val('bottom'), 100, 'summer: the main table');
    w.clock.t = at(4, 15, 13);
    w.set({ C: 30, O: 15 });
    w.climate.tick();
    assert.strictEqual(val('bottom'), 50);
    // restart on the same DB: nothing is decided before the first full state, the stored table is published
    const w2 = mkVentWorld({ db: w.db, notReady: true });
    w2.clock.t = w.clock.t;
    w2.set({ C: 30, O: 15 });
    w2.climate.tick();
    const val2 = (f) => w2.registry.getState(w2.entity(f)).value;
    assert.deepStrictEqual([val2('top'), val2('bottom')], [100, 50], 'before isReady: the same values');
    w2.climate.isReady = true;
    w2.climate.tick();
    assert.deepStrictEqual([val2('top'), val2('bottom')], [100, 50], 'after isReady: the same values');
    const kinds = (w2.climate.vtLog.ring.get('v') || []).map((e) => e.kind);
    assert.ok(!kinds.includes('decision'), `no decision after a restart: ${kinds}`);
    // forecast table without a forecast is listed as missing
    const w3 = mkVentWorld().setup({ mildWhen: 'forecast', coolMode: 'on' });
    assert.ok(w3.climate.sunventView().vent.missing.includes('forecast'), 'mildWhen forecast needs the forecast');
    const w4 = mkVentWorld().setup({ coolMode: 'on' });
    assert.ok(!w4.climate.sunventView().vent.missing.includes('forecast'), 'not needed otherwise');
    // the test probe
    const c = w.climate;
    const probe = (mild) => c.ventTest({ vent: 'v', rIn: 30, rOut: 15, presence: 'home', mild });
    assert.deepStrictEqual([probe(true).bottom, probe(false).bottom], [50, 100]);
    assert.throws(() => c.ventTest({ vent: 'v', mild: 'x' }), (e) => e.path === 'mild');
  }

  // ---------------------------------------------------------------- starter rules: bottomHalf, the 50 branch, the gap, the safety rule
  {
    const rw = mkVentWorld();
    const { climate, registry, db, bus, clock } = rw;
    i18n.init(db);
    const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
    Object.assign(climate, { ruleStore, groups: new Groups({ db, registry }), notify: new Notify({ db }) });
    const shutter = (d, name) => ({ deviceId: d, channelIndex: 1, field: 'level', capability: 'shutter', name, unit: '', room: 'Wintergarten', value: 0, available: true, attrs: {} });
    registry.sync('hmx', [shutter('S1', 'Oben 1'), shutter('S2', 'Oben 2'), shutter('B1', 'Unten')]);
    const [s1, s2, b1] = ['S1', 'S2', 'B1'].map((d) => registry.idFor('hmx', d, 1, 'level'));
    rw.setup({});
    const body = (extra = {}) => ({ topEntityIds: [s1, s2], bottomEntityIds: [b1], positions: { topClosed: 100, topHalf: 40, topOpen: 0, bottomClosed: 100, bottomOpen: 0, ...extra } });
    const n0 = ruleStore.list().length;
    const ventRules = () => ruleStore.list().filter((r) => r.id.startsWith('sunvent-vent-'));
    const gap = () => climate.sunventView().vent.items[0].ruleGap;
    // mildWhen off: the mild table does not count, no bottomHalf needed
    assert.strictEqual(climate.createVentRules('v', body()).rules.length, 3);
    assert.strictEqual(gap(), null, 'no table with 50 below: no gap');
    assert.ok(!ruleStore.get('sunvent-vent-v-bottom').branches.some((b) => b.conditions[0].value === 50), 'no 50 branch without bottomHalf');
    // the mild table (default bottom 3 = 50) turns on: the old rule has a gap
    climate.saveVents({ vents: [{ ...climate.vents().vents[0], mildWhen: 'season' }] });
    assert.strictEqual(gap(), 'bottom50', 'old rule, a table opens half');
    for (const r of ventRules()) ruleStore.delete(r.id);
    const before = ruleStore.list().length;
    assert.throws(() => climate.createVentRules('v', body()), (e) => e.path === 'positions.bottomHalf');
    assert.strictEqual(ruleStore.list().length, before, 'nothing saved');
    const made = climate.createVentRules('v', body({ bottomHalf: 60 }));
    assert.strictEqual(made.rules.length, 3);
    assert.ok(ventRules().every((r) => r.enabled === false), 'all switched off');
    const bottom = ruleStore.get('sunvent-vent-v-bottom');
    const half = bottom.branches.find((b) => b.conditions[0].value === 50);
    assert.ok(half && half.actions.every((a) => a.level === 60) && bottom.branches.map((b) => b.conditions[0].value).join() === '0,50,100', 'a 50 branch between closed and open');
    assert.strictEqual(gap(), null, 'after creating anew: no gap');
    // the safety rule closes when ANY window is open (not only the first upper one)
    const safety = ruleStore.get('sunvent-vent-v-safety');
    const ms = at(6, 21, 12);
    const allowedId = climate.sunventView().vent.items[0].entityIds.allowed;
    const sim = (allowed, vals) => dryRun(safety, { ...clockCtx(rw, ms), fields: mockFields(safety).map((f) => (f.key === allowedId ? { ...f, kind: 'boolean', value: allowed } : { ...f, kind: 'number', value: vals[f.key] ?? 1 })), time: '12:00', variables: {}, nowMs: ms });
    assert.ok(!JSON.stringify(safety).includes('"op":"!="'));
    assert.strictEqual(sim(false, { [s1]: 1, [s2]: 1, [b1]: 1 }).actions.length, 0, 'locked, everything closed: nothing');
    assert.strictEqual(sim(false, { [s1]: 1, [s2]: 0.5, [b1]: 1 }).actions.length, 3, 'the second upper window is open');
    assert.strictEqual(sim(false, { [s1]: 1, [s2]: 1, [b1]: 0.3 }).actions.length, 3, 'a lower window is open');
    assert.strictEqual(sim(true, { [s1]: 0.5, [s2]: 0.5, [b1]: 0.5 }).actions.length, 0, 'allowed: nothing');
    assert.ok(ruleStore.list().length > n0);
  }

  // ---------------------------------------------------------------- simulator: April with the season
  {
    const w = mkVentWorld();
    w.setup({ mildWhen: 'season', openDwellMin: 0, closeDwellMin: 0 });
    const run = async (vent, date, scenario) => (await w.climate.ventSimulate({ date, scenario, stepMin: 10, ventIds: ['v'], ...(vent ? {} : {}) })).body;
    const april = await run(null, '2026-04-15', 'springMild');
    assert.ok(april.vents, JSON.stringify(april).slice(0, 200));
    const bottoms = new Set(april.vents[0].series.bottom);
    assert.ok(!bottoms.has(100), 'April: the mild table never opens the lower windows fully');
    const july = await run(null, '2026-07-21', 'summerHot');
    assert.ok(new Set(july.vents[0].series.bottom).has(100), 'July: the main table');
  }

  // ---------------------------------------------------------------- static: nothing writes; the catalogue; the new-area default
  {
    for (const f of ['lib/climate/sunventVent.js', 'lib/climate/sunventText.js', 'lib/climate/sunventRules.js', 'lib/climate/sunventSim.js', 'lib/web/admin-static/sunvent.mjs']) {
      assert.ok(!/arbiter|command\(|\.send\(/i.test(read(f)), `${f}: no arbiter, command( or .send(`);
    }
    const cl = read('lib/climate/climate.js');
    const step = cl.slice(cl.indexOf('  ventStep('), cl.indexOf('  // Pure what-if for the page: nothing stored'));
    assert.ok(step.length > 500 && !/arbiter|command\(|warning\./.test(step), 'ventStep: no arbiter, command( or warning.');
    const mjs = read('lib/web/admin-static/sunvent.mjs');
    assert.ok(/const NEW_BOTTOM_MIN_C = 16;/.test(mjs) && /bottomMinOutdoorC: NEW_BOTTOM_MIN_C \}, '', true\)/.test(mjs), 'a NEW area starts with 16');
    assert.strictEqual(vv.VENT_DEFAULTS.bottomMinOutdoorC, 0, 'saved areas and the API default stay 0');
    const cats = {};
    for (const l of ['de', 'en']) cats[l] = (await import(`../lib/web/app/i18n-${l}.mjs`)).default;
    const keys = new Set([...mjs.matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1]));
    const dyn = (p, list) => list.forEach((x) => keys.add(`${p}${x}`));
    const tk = ['top1', 'bottom1', 'top2', 'bottom2', 'top3', 'bottom3', 'mildTop1', 'mildBottom1', 'mildTop2', 'mildBottom2', 'mildTop3', 'mildBottom3'];
    dyn('sunvent.vent.f.', [...Object.keys(vv.VENT_DEFAULTS), ...tk, 'bottomMinOutdoorCHint', 'coolForecastCHint']);
    dyn('sunvent.vent.sec.', ['basic', 'stages', 'safety', 'temps', 'night', 'waits']);
    dyn('sunvent.vent.stages.', ['intro', 'mildWhenHint', 'mildWhen.off', 'mildWhen.season', 'mildWhen.forecast', 'row.1', 'row.2', 'row.3', 'col.mainTop', 'col.mainBottom', 'col.mildTop', 'col.mildBottom', 'opt.0', 'opt.50', 'opt.100', 'draftWarn', 'draftInfo']);
    dyn('sunvent.vent.fact.table.', ['main.season', 'main.forecast', 'mild.season', 'mild.forecast']);
    dyn('sunvent.vent.', ['level.pos', 'fact.kind.table', 'why.draftCap', 'now.table.main', 'now.table.mild', 'test.mild', 'rules.gapBottom50', 'dlg.pos.bottomHalf', 'dlg.bottomHalfNeeded', 'dlg.bottomHalfOptional']);
    for (const k of keys) {
      if (!k.startsWith('sunvent.vent.')) continue;
      for (const l of ['de', 'en']) assert.ok(typeof cats[l][k] === 'string' && cats[l][k].trim(), `${l} ${k} missing`);
      assert.notStrictEqual(cats.de[k], cats.en[k], `${k}: de equals en`);
      assert.ok(!/Entity|Release|Override|Sturm|Frost|storm|frost/i.test(cats.de[k].replace(/Sturmwarnung/g, '') + cats.en[k].replace(/storm warning/gi, '')), `${k}: forbidden word`);
      assert.strictEqual([...cats.de[k].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(), [...cats.en[k].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(), `${k}: placeholders`);
    }
    for (const l of ['de', 'en']) assert.ok(cats[l]['help.sunvent.vent.long'].split('\n').length <= 6, `${l}: help at most 6 lines`);
  }

  console.log('sunvent-vent-stages: ok');
})().catch((e) => { console.error(e); process.exit(1); });

function clockCtx(w, ms) { return w.calendar.context(ms); }
