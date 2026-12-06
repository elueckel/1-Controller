'use strict';
// Sun & ventilation, package P4 (docs/sunvent-explain-sim-spec.md section 5): the starter rules in the day simulation (rules:true).
// Fake clock, in-memory DB, a rule store stub that only reads. The rules say 'would move'; nothing is sent, saved or published.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const i18n = require('../lib/core/i18n');
const sunventRules = require('../lib/climate/sunventRules');
const { mkWorld } = require('./fixtures/sunvent-world');

const hm = (ms) => new Date(ms + 2 * 3600000).toISOString().slice(11, 16); // Berlin in summer (UTC+2); all days below are summer time
const P = { rollo: { open: 0, shade: 80 }, raffstore: { open: 0, shade: 100, tiltHalf: 50, tiltClosed: 100 }, markise: { retracted: 0, extended: 100 } };

(async () => {
  i18n.setHousehold('de');
  const T = (k, p) => i18n.t('de', `climate.sunvent.rule.${k}`, p);

  // a world with one shutter, one lamp (a 'foreign' value) and a rule store that can only be read
  const mk = (az, rules) => {
    const w = mkWorld({ max: 31 }).setup({}, az);
    w.registry.sync('hm', [
      { deviceId: 'S1', channelIndex: 0, field: 'lvl', capability: 'shutter', name: 'Rollo Ost', unit: '', room: '', value: 0, available: true },
      { deviceId: 'L1', channelIndex: 0, field: 'sw', capability: 'switch', name: 'Lampe Flur', unit: '', room: '', value: false, available: true },
    ]);
    w.climate.tick();
    w.shutter = w.registry.idFor('hm', 'S1', 0, 'lvl');
    w.lamp = w.registry.idFor('hm', 'L1', 0, 'sw');
    w.stage = w.registry.idFor('climate', 'area:a', 0, 'stage');
    assert.ok(w.stage && w.shutter && w.lamp, 'entities exist');
    w.reads = 0;
    w.list = [];
    w.climate.ruleStore = { cachedList: () => { w.reads++; return w.list; }, save() { throw new Error('the simulation must not save a rule'); }, get() { throw new Error('no rule lookup'); }, remove() { throw new Error('no remove'); } };
    w.build = (kind, options = {}, on = true) => {
      const req = sunventRules.parse({ kind, entityIds: [w.shutter], positions: P[kind], options }, { registry: w.registry, groups: { get: () => null } });
      const built = sunventRules.build({ area: { id: 'a', name: 'Test' }, ids: { stage: w.stage, storm: null, frost: null }, first: w.shutter, T, req });
      return built.rules.map((r) => ({ ...r, enabled: on }));
    };
    w.sim = async (b) => { const r = await w.climate.sunventSimulate({ stepMin: 5, rules: true, room: { startC: 25 }, ...b }); assert.strictEqual(r.status, 200, JSON.stringify(r.body)); return r.body; };
    return w;
  };
  const rows = (body) => body.areas[0].rules;
  const moves = (body) => rows(body).filter((r) => r.moves);

  // ---------------------------------------------------------------- morning rule at dayFrom, early protection, rollo
  // the shade branch holds 'from dayFrom OR the rollo is still below the shade position': a closed rollo (100 percent) stays put before dayFrom
  {
    const w = mk(90, null); // east wall: the stage is 3 from 04:55 on, and 0 again at 12:50
    const day = { date: '2026-06-21', scenario: 'summerHot', room: { startC: 25 } };
    w.list = w.build('rollo', { dayFrom: '07:00', morning: true });
    const b = await w.sim({ ...day, shutterStartPct: 100 });
    const r = rows(b);
    const early = r.find((x) => hm(x.t) === '04:55');
    assert.ok(early && early.reason === 'noBranch' && !early.moves, 'closed rollo, stage change at 05:00 before dayFrom: no action');
    assert.ok(!r.some((x) => x.moves && hm(x.t) < '07:00'), 'no move before dayFrom');
    const morning = r.filter((x) => hm(x.t) === '07:00');
    assert.strictEqual(morning.length, 1, 'the morning rule fires at dayFrom');
    assert.deepStrictEqual(morning[0].moves, [{ name: 'Rollo Ost', level: 80, tilt: null }]);
    assert.strictEqual(morning[0].enabled, true);
    assert.ok(morning[0].text.includes('würde fahren auf 80 %') && morning[0].text.includes('Rollo Ost'), morning[0].text);
    // the area section keeps its old shape plus the rule keys
    assert.deepStrictEqual(Object.keys(b.areas[0]).slice(-3), ['rules', 'rulesCount', 'rulesUnavailable']);
    assert.ok(b.warnings.includes('rulesNotSimulated') && !b.warnings.includes('rulesNone'));
    // the virtual position follows 'would move': after 07:00 the rollo stands at 80, stage 0 at 12:50 opens it (sun above 8 degrees)
    assert.deepStrictEqual(r.find((x) => hm(x.t) === '12:50').moves, [{ name: 'Rollo Ost', level: 0, tilt: null }]);
    // another dayFrom
    w.list = w.build('rollo', { dayFrom: '06:00', morning: true });
    assert.ok(rows(await w.sim({ ...day, shutterStartPct: 100 })).some((x) => hm(x.t) === '06:00' && x.moves), 'dayFrom 06:00 moves the morning rule');
    // an open rollo (start 0 percent) is below the shade position: the early branch holds at 04:55
    w.list = w.build('rollo', { dayFrom: '07:00' });
    assert.deepStrictEqual(rows(await w.sim({ ...day, shutterStartPct: 0 })).find((x) => hm(x.t) === '04:55').moves, [{ name: 'Rollo Ost', level: 80, tilt: null }]);
    // the default start is 100 percent
    assert.deepStrictEqual(rows(await w.sim(day)), rows(await w.sim({ ...day, shutterStartPct: 100 })));
    // south wall: the stage rises at 08:40, after dayFrom: the closed rollo moves
    const s = mk(180, null);
    s.list = s.build('rollo', { dayFrom: '07:00' });
    const sb = await s.sim({ date: '2026-06-21', scenario: 'summerHot', shutterStartPct: 100, room: { startC: 25 } });
    assert.deepStrictEqual(moves(sb).map((x) => [hm(x.t), x.moves[0].level]), [['08:40', 80], ['17:05', 0]]);
  }

  // ---------------------------------------------------------------- stage 0 with the sun below 8 degrees: nothing
  {
    const w = mk(180, null);
    w.list = w.build('rollo', { dayFrom: '07:00' });
    const b = await w.sim({ date: '2026-12-21', scenario: 'winterClear', shutterStartPct: 0 });
    const down = rows(b).find((x) => x.reason && x.t > 0);
    assert.ok(down, JSON.stringify(rows(b)));
    const last = rows(b).filter((x) => x.reason).pop();
    assert.strictEqual(last.reason, 'noBranch', 'stage 0 at sunset: the sun is below 8 degrees, no open move');
    assert.ok(!rows(b).some((x) => x.moves && x.moves[0].level === 0), 'no open move in the winter evening');
  }

  // ---------------------------------------------------------------- raffstore branches
  {
    const w = mk(180, null);
    w.list = w.build('raffstore', { dayFrom: '07:00' });
    const sum = await w.sim({ date: '2026-06-21', scenario: 'summerHot' }); // stage 3 at 08:40, 0 at 17:05
    assert.deepStrictEqual(moves(sum).map((x) => [hm(x.t), x.moves[0].level, x.moves[0].tilt]), [['08:40', 100, 100], ['17:05', 0, null]], 'stage 3 closed, stage 0 open');
    assert.ok(moves(sum)[0].text.includes('Kippwinkel 100 %'));
    const aut = await w.sim({ date: '2026-10-10', scenario: 'autumnLowSun' }); // stage 1 at 09:20
    assert.deepStrictEqual(moves(aut)[0].moves, [{ name: 'Rollo Ost', level: 100, tilt: 50 }], 'stage 1: half tilt');
    assert.strictEqual(rows(aut).find((x) => hm(x.t) === '17:45').reason, 'noBranch', 'stage 0 at low sun: nothing');
    assert.ok(rows(aut).every((x) => x.branch === null || typeof x.branch === 'string'));
  }

  // ---------------------------------------------------------------- awning: out from stage 1, in at stage 0; a rule that is off is marked
  {
    const w = mk(180, null);
    w.list = w.build('markise', { dayFrom: '07:00' }, false);
    const b = await w.sim({ date: '2026-06-21', scenario: 'summerHot' });
    assert.deepStrictEqual(moves(b).map((x) => [hm(x.t), x.moves[0].level, x.enabled]), [['08:40', 100, false], ['17:05', 0, false]], 'out at stage 1 and up, in at stage 0; marked off');
    assert.strictEqual(b.areas[0].rulesCount, 1);
    w.list = w.build('markise', { dayFrom: '07:00' }, true);
    assert.ok(moves(await w.sim({ date: '2026-06-21', scenario: 'summerHot' })).every((x) => x.enabled === true));
  }

  // ---------------------------------------------------------------- foreign values count as unreachable and are named
  {
    const w = mk(180, null);
    const foreign = { id: 'x1', name: '<b>Fremd</b>', enabled: true, triggers: [{ type: 'event', entityId: w.stage }], branches: [
      { label: 'Wenn Lampe an', conditions: [{ kind: 'device', entityId: w.lamp, op: '=', value: true }], actions: [{ type: 'shutter', entityId: w.shutter, level: 10 }] },
      { label: 'Sonst', conditions: [], actions: [{ type: 'shutter', entityId: w.shutter, level: 20 }] }] };
    w.list = [foreign];
    const before = JSON.stringify(w.list);
    const b = await w.sim({ date: '2026-06-21', scenario: 'summerHot' });
    assert.deepStrictEqual(b.areas[0].rulesUnavailable, ['Lampe Flur'], 'the foreign device is named');
    assert.ok(rows(b).length && rows(b).every((x) => x.moves[0].level === 20 && x.branch === 'Sonst'), 'the lamp branch never holds: unreachable');
    assert.strictEqual(rows(b)[0].rule, '<b>Fremd</b>', 'the rule name is data; the page sets it with textContent');
    assert.ok(!JSON.stringify(b).includes(w.lamp) && !JSON.stringify(b).includes(w.stage) && !JSON.stringify(b).includes('x1'), 'no ids in the answer');
    assert.strictEqual(JSON.stringify(w.list), before, 'the rule is not changed');
  }

  // ---------------------------------------------------------------- deny: no matching rule -> empty list with a note, no error
  {
    const w = mk(180, null);
    w.list = [{ id: 'other', name: 'Anderes', enabled: true, triggers: [{ type: 'event', entityId: w.lamp }], branches: [{ conditions: [], actions: [] }] }];
    const b = await w.sim({ date: '2026-06-21', scenario: 'summerHot' });
    assert.deepStrictEqual(rows(b), []);
    assert.strictEqual(b.areas[0].rulesCount, 0);
    assert.ok(b.warnings.includes('rulesNone') && b.warnings.includes('rulesNotSimulated'));
    w.list = [];
    const e = await w.sim({ date: '2026-06-21', scenario: 'summerHot' });
    assert.ok(e.warnings.includes('rulesNone') && rows(e).length === 0);
    // rules:false and rules missing: nothing about rules at all, the store is not even read
    w.reads = 0;
    for (const x of [{ rules: false }, {}]) {
      const o = await w.climate.sunventSimulate({ date: '2026-06-21', scenario: 'summerHot', stepMin: 5, ...x });
      assert.ok(!('rules' in o.body.areas[0]) && !o.body.warnings.some((k) => k.startsWith('rules')));
    }
    assert.strictEqual(w.reads, 0, 'without rules:true the rules are not read');
  }

  // ---------------------------------------------------------------- stateless: nothing saved, published or sent; the arbiter stub throws
  {
    const w = mk(180, null);
    w.list = [...w.build('raffstore', { morning: true }), ...w.build('markise')];
    const snap = () => ({
      reg: JSON.stringify(w.registry.snapshot()),
      settings: JSON.stringify(w.db.prepare('SELECT key, value FROM settings ORDER BY key').all()),
      rules: JSON.stringify(w.db.prepare('SELECT * FROM rules').all()),
      cmd: w.db.prepare('SELECT COUNT(*) n FROM command_log').get().n,
      leases: w.db.prepare('SELECT COUNT(*) n FROM leases').get().n,
      pubs: w.pubs.n, logs: w.logs.length, list: JSON.stringify(w.list),
    });
    const before = snap();
    const b = await w.sim({ date: '2026-06-21', scenario: 'summerHot' });
    assert.ok(moves(b).length > 0, 'the run did work');
    assert.deepStrictEqual(snap(), before, 'registry, settings, rules, command log, leases, publishes, log and rules unchanged');
    assert.strictEqual(before.cmd, 0);
  }

  // ---------------------------------------------------------------- catalogue, static bans
  {
    const src = fs.readFileSync(path.join(__dirname, '../lib/climate/sunventSim.js'), 'utf8');
    for (const bad of [/arbiter/i, /command\(/, /\.send\(/, /setSetting/, /registry\.sync/, /\blog\(/, /ruleStore/, /\.save\(/]) assert.ok(!bad.test(src), `sunventSim.js contains ${bad}`);
    assert.ok(src.includes('engine.evaluate('), 'the rules run through the rule engine');
    const mjs = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/sunvent-sim.mjs'), 'utf8');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML/.test(mjs) && mjs.includes('data-sim-rules'), 'rule lines are built as nodes');
    assert.ok(!/disabled: true/.test(mjs.slice(mjs.indexOf("'data-s': 'rules'"), mjs.indexOf("'data-s': 'rules'") + 80)), 'the checkbox is enabled');
    const de = fs.readFileSync(path.join(__dirname, '../lib/web/app/i18n-de.mjs'), 'utf8');
    const keys = [...de.matchAll(/"(sunvent\.sim\.(?:rules[^"]*|warn\.rules[^"]*))"/g)].map((m) => m[1]);
    for (const k of ['sunvent.sim.rules.title', 'sunvent.sim.rules.move', 'sunvent.sim.rules.moveTilt', 'sunvent.sim.rules.tiltOnly', 'sunvent.sim.rules.reason.noBranch', 'sunvent.sim.rules.reason.noAction', 'sunvent.sim.rules.off', 'sunvent.sim.rules.count', 'sunvent.sim.rules.empty', 'sunvent.sim.rules.unavailable', 'sunvent.sim.warn.rulesNotSimulated', 'sunvent.sim.warn.rulesNone']) assert.ok(keys.includes(k), `catalogue has ${k}`);
    for (const k of keys) {
      const p = { n: 1, name: 'A', level: 1, tilt: 2, names: 'B' };
      const a = i18n.t('de', k, p);
      const e = i18n.t('en', k, p);
      assert.ok(a !== k && e !== k && a !== e, `${k}: de differs from en`);
      assert.ok(!/Entity|Release|Override/i.test(a + e), `${k}: forbidden word`);
    }
    assert.ok(i18n.t('en', 'sunvent.sim.rules.move', { name: 'R', level: 5 }).includes('would move to 5 %'));
  }

  console.log('sunvent-sim-rules: ok');
})().catch((e) => { console.error(e); process.exit(1); });
