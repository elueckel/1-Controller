'use strict';
// Sun & ventilation, ventilation phase L3 (docs/sunvent-vent-plan.md): the ventilation day simulator (POST .../vents/simulate), the
// decision log route (GET .../vents/log), the shared busy flag, statelessness, live = simulation, rules:true, static bans, browser
// code and catalogue. Fake clock, in-memory DB, no device, no network.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const i18n = require('../lib/core/i18n');
const { hhmm } = require('../lib/core/time');
const { renderVent } = require('../lib/climate/sunventText');
const sim = require('../lib/climate/sunventSim');
const { createClimateRoutes } = require('../lib/climate/routes');
const { mkVentWorld, TZ, zonedMs } = require('./fixtures/vent-world');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const OK = { date: '2026-07-21', scenario: 'summerHot', stepMin: 5 };
const hh = (ms) => hhmm(ms, TZ);

(async () => {
  i18n.setHousehold('de');
  const w = mkVentWorld();
  w.set({ max24h: 31 });
  const ids = w.ids();
  w.setup({ rainEntityId: ids.rain }, { max24h: 31 });
  const c = w.climate;
  const call = (b, o) => c.ventSimulate(b, o);
  const bad = async (b, p, why) => {
    const r = await call(b);
    assert.strictEqual(r.status, 400, `${why}: ${JSON.stringify(r.body)}`);
    assert.strictEqual(r.body.path, p, `${why}: path ${r.body.path}`);
    assert.ok(typeof r.body.error === 'string' && r.body.error.startsWith(p), `${why}: message names the path`);
  };

  // ---------------------------------------------------------------- validation with a path
  {
    await bad({ scenario: 'summerHot' }, 'date', 'date missing');
    await bad({ ...OK, date: '2026-02-30' }, 'date', 'impossible day');
    await bad({ ...OK, stepMin: 4 }, 'stepMin', 'step');
    await bad({ ...OK, from: '25:00' }, 'from', 'from');
    await bad({ ...OK, to: '24:30' }, 'to', 'to');
    await bad({ ...OK, from: '12:00', to: '11:00' }, 'to', 'window');
    await bad({ ...OK, stepMin: 2 }, 'stepMin', '720 steps');
    await bad({ ...OK, scenario: 'rain' }, 'scenario', 'template');
    await bad({ date: '2026-07-21' }, 'scenario', 'no data source at all');
    await bad({ ...OK, scenario: null, points: { ghi: [['12:00', 5]] } }, 'scenario', 'radiation alone is not an outdoor series');
    await bad({ ...OK, points: { outdoor: [['12:00', 99]] } }, 'points.outdoor[0]', 'outdoor range');
    await bad({ ...OK, points: { max24h: [['12:00', 'x']] } }, 'points.max24h[0]', 'max24h value');
    await bad({ ...OK, points: { ghi: [['12:00', 5], ['11:00', 5]] } }, 'points.ghi[1]', 'points not rising');
    await bad({ ...OK, points: { rain: [['12:00', 0.5]] } }, 'points.rain[0]', 'rain is 0, 1 or null');
    await bad({ ...OK, points: { home: [['12:00', 2]] } }, 'points.home[0]', 'home is 0, 1 or null');
    await bad({ ...OK, points: { rain: [['xx', 1]] } }, 'points.rain[0]', 'rain time');
    await bad({ ...OK, points: { cloud: [] } }, 'points.cloud', 'a sun series');
    await bad({ ...OK, room: { mode: 'magic' } }, 'room.mode', 'room mode');
    await bad({ ...OK, room: { startC: 99 } }, 'room.startC', 'room start');
    await bad({ ...OK, room: { ventK: 11 } }, 'room.ventK', 'ventK');
    await bad({ ...OK, room: { setpointC: 21 } }, 'room.setpointC', 'a sun-only field');
    await bad({ ...OK, room: { mode: 'points' } }, 'room.points', 'points mode without points');
    await bad({ ...OK, rules: 'yes' }, 'rules', 'rules type');
    await bad({ ...OK, shutterStartPct: 150 }, 'shutterStartPct', 'start position');
    await bad({ ...OK, extra: 1 }, 'extra', 'unknown field');
    await bad({ ...OK, area: {} }, 'area', 'the sun field is not accepted');
    await bad({ ...OK, ventIds: ['zz'] }, 'ventIds[0]', 'unknown area');
    await bad({ ...OK, ventIds: [] }, 'ventIds', 'empty list');
    await bad({ ...OK, ventIds: ['v', 'v'] }, 'ventIds', 'duplicate');
    await bad({ ...OK, ventIds: ['v'], vent: { name: 'x' } }, 'vent', 'both');
    // an unsaved area is validated like the setting, the path starts with vent.
    await bad({ ...OK, vent: 'x' }, 'vent', 'unsaved: not an object');
    await bad({ ...OK, vent: { name: 'Neu' } }, 'vent.roomEntityId', 'unsaved: room missing');
    await bad({ ...OK, vent: { name: 'Neu', roomEntityId: ids.lamp } }, 'vent.roomEntityId', 'unsaved: wrong capability');
    await bad({ ...OK, vent: { name: 'Neu', roomEntityId: ids.room, hotC: 99 } }, 'vent.hotC', 'unsaved: range');
    await bad({ ...OK, vent: { name: 'Neu', roomEntityId: ids.room, homeVarId: 'nope' } }, 'vent.homeVarId', 'unsaved: variable');
    await bad({ ...OK, vent: { name: 'Neu', roomEntityId: ids.room, bogus: 1 } }, 'vent.bogus', 'unsaved: unknown key');
    await bad(null, '', 'body');
    // no area at all
    const e = mkVentWorld().setup(null);
    const r0 = await e.climate.ventSimulate(OK);
    assert.ok(r0.status === 400 && r0.body.path === 'ventIds', 'nothing to simulate');
    // too much work: six areas x 600 steps are more than 3000
    c.saveVents({ vents: Array.from({ length: 6 }, (_, i) => ({ id: `m${i}`, name: `M${i}`, roomEntityId: ids.room, homeVarId: 'home' })) });
    await bad({ ...OK, stepMin: 1, from: '08:00', to: '18:00' }, 'ventIds', '6 x 600 steps');
    assert.strictEqual((await call({ ...OK, stepMin: 1, from: '08:00', to: '18:00', ventIds: ['m0'] })).status, 200, '1 x 600 steps are fine');
    assert.strictEqual((await call({ ...OK, ventIds: ['m0', 'm1', 'm2', 'm3', 'm4', 'm5'] })).status, 200, '6 x 288 steps are fine');
    c.saveVents({ vents: [{ id: 'v', name: 'Wintergarten', roomEntityId: ids.room, homeVarId: 'home', rainEntityId: ids.rain }] });
    // the unsaved area works and keeps the saved list as it was
    const r = await call({ ...OK, vent: { name: 'Neu hier', roomEntityId: ids.room, homeVarId: 'home' } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.deepStrictEqual(r.body.vents.map((a) => [a.id, a.name]), [['Neu-hier', 'Neu hier']]);
    assert.deepStrictEqual(c.vents().vents.map((a) => a.id), ['v'], 'nothing saved');
    assert.deepStrictEqual(Object.keys(r.body), ['date', 'tz', 'stepMin', 'warnings', 'vents']);
    assert.deepStrictEqual(Object.keys(r.body.vents[0]), ['id', 'name', 'series', 'changes', 'entries', 'summary']);
    assert.deepStrictEqual(Object.keys(r.body.vents[0].series), ['t', 'top', 'bottom', 'allowed', 'room', 'outdoor']);
    assert.deepStrictEqual(Object.keys(r.body.vents[0].summary), ['moves', 'minutesPerLevel', 'firstOpenAt', 'lastCloseAt']);
    assert.strictEqual(r.body.vents[0].series.t.length, 288);
    // no switch and no detector: presence is unknown, the windows stay shut, and the answer says so
    const np = await call({ ...OK, vent: { name: 'Ohne', roomEntityId: ids.room } });
    assert.ok(np.body.warnings.includes('noPresence') && Math.max(...np.body.vents[0].series.top) === 0 && np.body.vents[0].series.allowed.every((x) => x === false), 'no presence source');
    // a stand-in location: a warning, the whole day is day
    const f = mkVentWorld();
    f.setup({}, { max24h: 31 });
    f.calendar.setHome({ latitude: NaN, longitude: NaN, timeZoneId: TZ });
    const fr = await f.climate.ventSimulate({ ...OK, room: { startC: 26 } });
    assert.ok(fr.status === 200 && fr.body.warnings.includes('locationFallback'), JSON.stringify(fr.body.warnings));
    assert.ok(!fr.body.vents[0].changes.some((e) => /Nachtkühlung:/.test(e.text)), 'no night cooling on a stand-in location');
  }

  // ---------------------------------------------------------------- one run at a time (the flag of the sun), the time budget
  {
    const first = call(OK);
    assert.strictEqual(c.svSimBusy, true, 'the busy flag is the one of the sun simulator');
    const second = await call(OK);
    assert.strictEqual(second.status, 429);
    assert.strictEqual(second.body.code, 'busy');
    assert.strictEqual((await first).status, 200);
    assert.strictEqual(c.svSimBusy, false);
    c.svSimBusy = true; // a sun run in flight
    assert.strictEqual((await call(OK)).status, 429, 'a sun run blocks a ventilation run');
    c.svSimBusy = false;
    assert.strictEqual((await call(OK)).status, 200, 'free again afterwards');
    let n = 0;
    const slow = await call(OK, { wall: () => (n += 2000), budgetMs: 3000 });
    assert.strictEqual(slow.status, 503);
    assert.strictEqual(slow.body.code, 'timeout');
    assert.strictEqual((await call(OK)).status, 200, 'the flag is released after an abort');
  }

  // ---------------------------------------------------------------- stateless: nothing is stored, published or sent
  {
    const dump = () => {
      const out = {};
      for (const t of w.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) out[t.name] = w.db.prepare(`SELECT * FROM ${t.name}`).all();
      return JSON.stringify(out);
    };
    const live = () => JSON.stringify([[...c.vtLog.ring], [...c.vtLog.curve], [...c.vtLog.days], [...c.vtRt].map(([k, v]) => [k, v.st, v.j]), c.vtState, [...c.svLog.ring]]);
    w.step(zonedMs({ year: 2026, month: 6, day: 21 }, 10 * 60, TZ), { C: 27, O: 20, max24h: 31 });
    const before = { db: dump(), reg: JSON.stringify(w.registry.snapshot()), live: live(), pubs: w.pubs.n, logs: w.logs.length, settings: JSON.stringify(c.settings()) };
    for (const b of [OK, { ...OK, scenario: 'cloudyGaps', room: { mode: 'fixed' } }, { ...OK, vent: { name: 'Neu', roomEntityId: ids.room, homeVarId: 'home' } }, { ...OK, rules: true }, { ...OK, ventIds: ['v'], from: '08:00', to: '12:00', points: { rain: [['09:00', 1]] } }]) assert.strictEqual((await call(b)).status, 200);
    await call({ ...OK, date: 'bad' });
    assert.strictEqual(dump(), before.db, 'no table row changed');
    assert.strictEqual(JSON.stringify(w.registry.snapshot()), before.reg, 'registry unchanged');
    assert.strictEqual(live(), before.live, 'live ring, curve and state unchanged');
    assert.strictEqual(w.pubs.n, before.pubs, '0 publishes');
    assert.strictEqual(w.logs.length, before.logs, 'no log line');
    assert.strictEqual(JSON.stringify(c.settings()), before.settings);
  }

  // ---------------------------------------------------------------- deterministic, the 23 and 25 hour days
  {
    const a = await call({ ...OK, scenario: 'cloudyGaps' });
    const b = await call({ ...OK, scenario: 'cloudyGaps' });
    assert.deepStrictEqual(a.body, b.body);
    assert.ok(JSON.stringify(a.body).length > 1000);
    for (const [date, hours, steps] of [['2026-03-29', 23, 276], ['2026-10-25', 25, 300], ['2026-07-21', 24, 288]]) {
      const r = await call({ date, scenario: 'summerHot', stepMin: 5 });
      const t = r.body.vents[0].series.t;
      assert.strictEqual(t.length, steps, `${date}: ${steps} steps`);
      assert.strictEqual(hh(t[0]), '00:00', `${date}: starts at local midnight`);
      assert.strictEqual(t[t.length - 1] - t[0] + 5 * 60000, hours * 3600000, `${date}: ${hours} h`);
    }
    // the template: half cosines, minimum 05:00, maximum 15:00
    for (const [name, [lo, hi]] of Object.entries(sim.OUTDOOR)) {
      assert.ok(Math.abs(sim.outdoorAt(name, 300) - lo) < 1e-9 && Math.abs(sim.outdoorAt(name, 900) - hi) < 1e-9, `${name}: 18/31 style extremes`);
      for (let m = 0; m < 1440; m += 10) assert.ok(sim.outdoorAt(name, m) >= lo - 1e-9 && sim.outdoorAt(name, m) <= hi + 1e-9);
    }
    assert.deepStrictEqual(Object.fromEntries(Object.entries(sim.OUTDOOR)), { summerHot: [18, 31], cloudyGaps: [15, 24], springMild: [8, 21], winterClear: [-4, 3], autumnLowSun: [7, 17], outageNoon: [18, 31] });
  }

  // ---------------------------------------------------------------- the owner's days
  {
    const by = async (b) => { const r = await call({ stepMin: 5, ventIds: ['v'], ...b }); assert.strictEqual(r.status, 200, JSON.stringify(r.body)); return r.body.vents[0]; };
    const inWindow = (v, from, to, key, ok) => v.series.t.forEach((ms, i) => { if (hh(ms) >= from && hh(ms) < to) assert.ok(ok(v.series[key][i]), `${hh(ms)} ${key}=${v.series[key][i]}`); });
    // hot summer day: night cooling opens the windows before 05:00, big heat opens them again by day
    const hot = await by({ ...OK, room: { startC: 26 } });
    const night = hot.changes.find((x) => x.from === 0 && x.to > 0);
    assert.ok(night && hh(night.t) < '05:00' && /Nachtkühlung/.test(night.text), `night cooling first: ${night && night.text}`);
    assert.ok(hot.changes.some((x) => hh(x.t) > '08:00' && hh(x.t) < '16:00' && x.to === 3 && /Hitze/.test(x.text)), 'big heat by day');
    assert.ok(hot.summary.moves === hot.changes.length && hot.summary.moves >= 4 && hot.summary.firstOpenAt === night.t);
    assert.strictEqual(hot.summary.minutesPerLevel.reduce((x, y) => x + y, 0), 24 * 60);
    assert.ok(Math.max(...hot.series.room) > 28 && hot.series.room[0] === 26, 'the room model heats');
    // rain 14-15: shut at once, locked until the hold (30 min) is over, then the windows may open again
    const rain = await by({ ...OK, room: { startC: 26 }, points: { rain: [['14:00', 1], ['15:00', 0]] } });
    inWindow(rain, '14:00', '15:30', 'allowed', (x) => x === false);
    inWindow(rain, '14:00', '15:30', 'top', (x) => x === 0);
    inWindow(rain, '14:00', '15:30', 'bottom', (x) => x === 0);
    assert.ok(rain.entries.some((e) => e.kind === 'safety' && hh(e.t) === '14:00' && /Regen/.test(e.text)), 'the safety entry at 14:00');
    assert.ok(rain.entries.some((e) => e.kind === 'safetyBack' && hh(e.t) === '15:30'), 'and back at 15:30');
    assert.ok(rain.series.top.slice(rain.series.t.findIndex((ms) => hh(ms) === '15:30')).some((x) => x > 0), 'open again later');
    // nobody home by day: locked from 09:00 to 17:00
    const away = await by({ ...OK, room: { startC: 26 }, points: { home: [['09:00', 0], ['17:00', 1]] } });
    inWindow(away, '09:00', '17:00', 'allowed', (x) => x === false);
    inWindow(away, '09:00', '17:00', 'top', (x) => x === 0);
    assert.ok(away.entries.some((e) => e.kind === 'safety' && hh(e.t) === '09:00'));
    assert.ok(away.summary.minutesPerLevel[0] > hot.summary.minutesPerLevel[0], 'away: less open time');
    // an unknown rain detector (null) closes at once
    const unk = await by({ ...OK, room: { startC: 26 }, points: { rain: [['10:00', null], ['11:00', 0]] } });
    inWindow(unk, '10:00', '11:00', 'allowed', (x) => x === false);
    // a clear winter day: it is too cold outside, the windows never open
    const win = await by({ date: '2026-12-21', scenario: 'winterClear' });
    assert.strictEqual(Math.max(...win.series.top, ...win.series.bottom), 0);
    assert.ok(win.summary.moves === 0 && win.summary.firstOpenAt === null && win.summary.lastCloseAt === null);
    // own outdoor points replace the template; the forecast maximum decides about cooling
    const cold = await by({ date: '2026-07-21', scenario: 'summerHot', room: { startC: 30 }, points: { outdoor: [['00:00', 5]] } });
    assert.strictEqual(Math.max(...cold.series.top), 0, 'outdoors 5 C: below minOutdoorC');
    const noCool = await by({ ...OK, room: { startC: 26 }, points: { max24h: [['00:00', 20]] } });
    assert.ok(!noCool.changes.some((e) => /Nachtkühlung:/.test(e.text)), 'forecast 20 C: no night cooling');
    // fixed room: no model
    const fixed = await by({ ...OK, room: { mode: 'fixed', startC: 27 } });
    assert.ok(fixed.series.room.every((x) => x === 27));
    // both languages, no placeholder left, no id
    for (const lang of ['de', 'en']) {
      i18n.setHousehold(lang);
      const v = await by({ ...OK, room: { startC: 26 }, points: { rain: [['14:00', 1], ['15:00', 0]] } });
      assert.ok(v.entries.length > 5 && v.entries.every((e) => e.text && !/[{}]/.test(e.text) && !/Entity|Release|Override/.test(e.text) && !/[0-9a-f]{8}-/.test(e.text)), `${lang} texts`);
      if (lang === 'en') assert.ok(v.entries.some((e) => /rain/i.test(e.text)));
    }
    i18n.setHousehold('de');
  }

  // ---------------------------------------------------------------- live = simulation (5-minute steps, same weather and flags)
  {
    const D = { year: 2026, month: 7, day: 21 };
    const pts = [['00:00', 26], ['06:00', 21], ['12:00', 29], ['18:00', 28], ['23:59', 24]];
    const roomAt = (mm) => sim.interpolate([[0, 26], [360, 21], [720, 29], [1080, 28], [1439, 24]], mm);
    const rainAt = (mm) => mm >= 840 && mm < 900;
    const homeAt = (mm) => !(mm >= 90 && mm < 120);
    const body = { ...OK, ventIds: ['v'], room: { mode: 'points', points: pts }, points: { rain: [['14:00', 1], ['15:00', 0]], home: [['01:30', 0], ['02:00', 1]] } };
    const lw = mkVentWorld();
    lw.clock.t = zonedMs(D, 0, TZ);
    lw.set({ max24h: 31 });
    lw.setup({ rainEntityId: lw.ids().rain }, { max24h: 31, C: roomAt(0), O: sim.outdoorAt('summerHot', 0), rain: false });
    const live = { top: [], bottom: [], allowed: [] };
    const push = (v) => { live.top.push(v.top); live.bottom.push(v.bottom); live.allowed.push(v.allowed); };
    push(lw.climate.sunventView().vent.items[0]);
    for (let mm = 5; mm < 1440; mm += 5) {
      lw.home(homeAt(mm));
      push(lw.step(zonedMs(D, mm, TZ), { C: roomAt(mm), O: sim.outdoorAt('summerHot', mm), rain: rainAt(mm), max24h: 31 }));
    }
    for (const lang of ['de', 'en']) {
      i18n.setHousehold(lang);
      const r = await lw.climate.ventSimulate(body);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      const v = r.body.vents[0];
      assert.deepStrictEqual(v.series.top, live.top, `${lang}: same upper windows`);
      assert.deepStrictEqual(v.series.bottom, live.bottom, `${lang}: same lower windows`);
      assert.deepStrictEqual(v.series.allowed, live.allowed, `${lang}: same allowed`);
      const ring = lw.climate.vtLog.list('v', { limit: 200 }).reverse();
      assert.ok(ring.length > 8 && ring.length < 200, `ring ${ring.length}`);
      assert.deepStrictEqual(v.entries.map((e) => [e.t, e.kind]), ring.map((e) => [e.at, e.kind]), `${lang}: same entries`);
      assert.deepStrictEqual(v.entries.map((e) => e.text), ring.map((e) => renderVent(e, lang, TZ)), `${lang}: same texts`);
      if (lang === 'de') {
        const kinds = new Set(v.entries.map((e) => e.kind));
        for (const k of ['decision', 'safety', 'safetyBack']) assert.ok(kinds.has(k), `kind ${k}: ${[...kinds]}`);
      }
    }
    i18n.setHousehold('de');

    // the log route reads the same ring: filters, 404, 400
    const q = (s) => lw.climate.ventLog(new URLSearchParams(s));
    const all = q('vent=v');
    assert.ok(all.status === 200 && all.body.entries.length > 8 && all.body.curve.length > 50 && all.body.tz === TZ, 'all');
    assert.ok(all.body.entries.every((e, i, a) => !i || a[i - 1].at >= e.at), 'newest first');
    assert.ok(all.body.entries.every((e) => typeof e.text === 'string' && e.text && 'level' in e && !('stage' in e)));
    const dec = q('vent=v&kind=decision');
    assert.ok(dec.body.entries.length > 2 && dec.body.entries.every((e) => e.kind === 'decision' && e.from !== null && e.to !== null));
    assert.ok(q('vent=v&kind=safety,safetyBack').body.entries.every((e) => e.kind === 'safety' || e.kind === 'safetyBack'));
    assert.strictEqual(q('vent=v&limit=3').body.entries.length, 3);
    assert.strictEqual(q('vent=v&since=99999999999999').body.entries.length, 0);
    assert.strictEqual(q('vent=zz').status, 404);
    assert.strictEqual(q('').status, 404);
    assert.strictEqual(q('area=v').status, 404, 'the sun parameter is not accepted');
    for (const bq of ['vent=v&kind=stage', 'vent=v&since=-1', 'vent=v&since=', 'vent=v&limit=0', 'vent=v&limit=201', 'vent=v&limit=x']) assert.strictEqual(q(bq).status, 400, bq);
    assert.strictEqual(q('vent=v&kind=stage').body.path, 'kind');
    // the sun log keeps its own answer
    assert.strictEqual(lw.climate.sunventLog(new URLSearchParams('area=v')).status, 404);
  }

  // ---------------------------------------------------------------- rules:true: the starter rules in the day (they only say 'would move')
  {
    const rw = mkVentWorld();
    const { climate, registry, db, bus, clock } = rw;
    i18n.init(db);
    const ruleStore = new RuleStore({ db, bus, now: () => clock.t });
    const groups = new Groups({ db, registry });
    Object.assign(climate, { ruleStore, groups, notify: new Notify({ db }) });
    const shutter = (d, name) => ({ deviceId: d, channelIndex: 1, field: 'level', capability: 'shutter', name, unit: '', room: 'Wintergarten', value: 0, available: true, attrs: {} });
    registry.sync('hmx', [shutter('S1', 'Fenster oben'), shutter('B1', 'Fenster unten')]);
    rw.set({ max24h: 31 });
    rw.setup({}, { max24h: 31 });
    const sid = registry.idFor('hmx', 'S1', 1, 'level');
    const bid = registry.idFor('hmx', 'B1', 1, 'level');
    const none = await climate.ventSimulate({ ...OK, rules: true, room: { startC: 26 } });
    assert.ok(none.body.warnings.includes('rulesNotSimulated') && none.body.warnings.includes('rulesNone') && none.body.vents[0].rules.length === 0 && none.body.vents[0].rulesCount === 0, 'no rule yet');
    const made = climate.createVentRules('v', { topEntityIds: [sid], bottomEntityIds: [bid], positions: { topClosed: 100, topHalf: 40, topOpen: 0, bottomClosed: 100, bottomOpen: 0 } });
    assert.strictEqual(made.rules.length, 3);
    const n0 = ruleStore.list().length;
    const r = await climate.ventSimulate({ ...OK, rules: true, room: { mode: 'points', points: [['00:00', 26], ['06:00', 21], ['23:59', 24]] }, shutterStartPct: 0, points: { home: [['01:30', 0], ['02:00', 1]] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    const v = r.body.vents[0];
    assert.ok(r.body.warnings.includes('rulesNotSimulated') && !r.body.warnings.includes('rulesNone'));
    assert.strictEqual(v.rulesCount, 3);
    assert.ok(Array.isArray(v.rulesUnavailable) && v.rules.length > 3, `${v.rules.length} rule lines`);
    const at0130 = v.rules.filter((x) => hh(x.t) === '01:30');
    const topRow = at0130.find((x) => x.rule === ruleStore.get('sunvent-vent-v-top').name);
    assert.ok(topRow && topRow.enabled === false && topRow.moves.some((m) => m.level === 100), `nobody home: the upper rule closes the window: ${JSON.stringify(at0130)}`);
    // rules run in list order on one value set: the safety rule sees the closed window and has nothing left to do
    const safetyRow = at0130.find((x) => x.rule === ruleStore.get('sunvent-vent-v-safety').name);
    assert.ok(safetyRow && safetyRow.reason === 'noBranch' && !safetyRow.moves, 'the safety rule is evaluated too');
    assert.ok(v.rules.every((x) => x.enabled === false && typeof x.text === 'string' && x.text), 'all switched off, all with a text');
    assert.ok(v.rules.some((x) => /Fenster oben/.test(x.text)), 'names, not ids');
    assert.strictEqual(ruleStore.list().length, n0, 'the simulation saves no rule');
    assert.ok(ruleStore.list().every((x) => x.enabled === false), 'and switches none on');
  }

  // ---------------------------------------------------------------- the routes on the real admin server: 200, 400, 429, 401 with a password
  {
    const { createAuth } = require('../lib/web/auth');
    const { createAdminServer } = require('../lib/web/admin');
    const rw = mkVentWorld();
    rw.setup({}, { max24h: 31 });
    const cr = createClimateRoutes({ climate: rw.climate });
    const adb = openDb(':memory:');
    const abus = new EventEmitter();
    let reached = 0;
    const server = createAdminServer({ registry: new Registry({ db: adb, bus: abus }), bus: abus, getStatus: () => ({}), arbiter: { command: async () => ({}) }, auth: createAuth({ db: adb }), captureFile: null, routes: [async (req, res, x) => { if (x.url.startsWith('/api/v1/climate/sunvent')) reached++; return cr(req, res, x); }] });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const hreq = (method, p, body) => new Promise((resolve, reject) => { const x = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let d = ''; res.on('data', (k) => { d += k; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); }); x.on('error', reject); x.end(body); });
    const U = '/api/v1/climate/sunvent/vents/simulate';
    const ok = await hreq('POST', U, JSON.stringify(OK));
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(JSON.parse(ok.body).vents.length, 1);
    const b400 = await hreq('POST', U, JSON.stringify({ ...OK, stepMin: 7 }));
    assert.ok(b400.status === 400 && JSON.parse(b400.body).path === 'stepMin');
    assert.strictEqual((await hreq('POST', U, 'not json')).status, 400);
    assert.notStrictEqual((await hreq('GET', U)).status, 200, 'POST only');
    const lg = await hreq('GET', '/api/v1/climate/sunvent/vents/log?vent=v');
    assert.ok(lg.status === 200 || lg.status === 404, `log route answers: ${lg.status}`);
    assert.strictEqual((await hreq('GET', '/api/v1/climate/sunvent/vents/log?vent=zz')).status, 404);
    assert.strictEqual((await hreq('POST', '/api/v1/climate/sunvent/vents/log', '{}')).status === 200, false, 'GET only');
    const p1 = hreq('POST', U, JSON.stringify(OK));
    const p2 = hreq('POST', U, JSON.stringify(OK));
    const both = [await p1, await p2].map((x) => x.status).sort();
    assert.ok(both.includes(200) && (both.includes(429) || both[0] === 200), `parallel: ${both}`);
    await hreq('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await hreq('POST', '/api/v1/auth/confirm', '{}');
    reached = 0;
    assert.strictEqual((await hreq('POST', U, JSON.stringify(OK))).status, 401);
    assert.strictEqual((await hreq('GET', '/api/v1/climate/sunvent/vents/log?vent=v')).status, 401);
    assert.strictEqual(reached, 0, 'not reached without a session');
    server.close();
  }

  // ---------------------------------------------------------------- static bans, browser code, catalogue, help
  {
    const src = read('lib/climate/sunventSim.js');
    assert.ok(src.includes('evaluateVent(') && src.includes('evaluateArea('), 'both simulations use the shared step');
    for (const b of [/stepArea\(/, /stepVent\(/, /setSetting/, /registry\.sync/, /arbiter/i, /command\(/, /\.send\(/, /\blog\(/]) assert.ok(!b.test(src), `sunventSim.js contains ${b}`);
    const cl = read('lib/climate/climate.js');
    const part = cl.slice(cl.indexOf('  async ventSimulate('), cl.indexOf('  vents() {'));
    assert.ok(part.includes('svSimBusy') && part.includes('sunventSim.runVent('), 'the vent run uses the busy flag of the sun');
    for (const f of ['lib/web/admin-static/sunvent-sim.mjs', 'lib/web/admin-static/sunvent.mjs']) {
      const mjs = read(f);
      assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|\beval\(/.test(mjs), `${f} builds nodes only`);
      assert.ok(mjs.includes('createElementNS'), `${f}: charts with createElementNS`);
    }
    const sm = read('lib/web/admin-static/sunvent-sim.mjs');
    assert.ok(sm.includes('/api/v1/climate/sunvent/vents/simulate'));
    assert.ok(/data-sim-vent/.test(sm) && /sunvent\.sim\.vent\.group/.test(sm), 'the vent group and result');
    for (const k of ['rainFrom', 'rainTo', 'awayFrom', 'awayTo']) assert.ok(sm.includes(k), `field ${k}`);
    const sv = read('lib/web/admin-static/sunvent.mjs');
    assert.ok(sv.includes('/api/v1/climate/sunvent/vents/log') && sv.includes('ventLogBlock') && sv.includes('ventTimeline'), 'the decisions fold of a ventilation card');
    assert.ok(sv.indexOf('const ventCards = new Map()') < sv.indexOf('const sim = initSim('), 'ventCards before initSim');
    for (const f of ['all', 'change', 'safety', 'wait', 'config']) assert.ok(sv.includes(`['${f}',`), `filter ${f}`);
    assert.ok(!/fetch\(|\.send\(|enabled\s*[:=]\s*true/.test(sm + sv), 'the page never sends a command or switches a rule on');
    const { sunventPage } = require('../lib/climate/pages');
    const html = sunventPage({ settings: c.settings(), sunvent: c.sunventView() });
    assert.ok(!/storm|frost|sturm/i.test(html), 'no storm or frost in the server HTML');
    const de = read('lib/web/app/i18n-de.mjs');
    const en = read('lib/web/app/i18n-en.mjs');
    const cat = (s) => Object.fromEntries([...s.matchAll(/^ "([^"]+)": "((?:[^"\\]|\\.)*)",?$/gm)].map((m) => [m[1], JSON.parse(`"${m[2]}"`)]));
    const cd = cat(de);
    const ce = cat(en);
    const keys = Object.keys(cd).filter((k) => /^sunvent\.(sim\.vent\.|vent\.log\.)|^sunvent\.sim\.warn\.(locationFallbackVent|noPresence)$/.test(k));
    assert.ok(keys.length >= 30, `${keys.length} new keys`);
    for (const k of keys) {
      assert.ok(typeof ce[k] === 'string' && ce[k].trim(), `en ${k}`);
      assert.notStrictEqual(cd[k], ce[k], `${k}: de equals en`);
      assert.ok(!/Entity|Release|Override/.test(cd[k] + ce[k]), `${k}: forbidden word`);
      const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join();
      assert.strictEqual(ph(cd[k]), ph(ce[k]), `${k}: placeholders`);
    }
    // every key the new browser code asks for exists
    const asked = new Set([...sm.matchAll(/\bt\('([\w.]+)'/g), ...sv.matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1]));
    for (const k of asked) { assert.ok(cd[k] && ce[k], `catalogue has ${k}`); }
    for (const k of ['rainFrom', 'rainTo', 'awayFrom', 'awayTo']) assert.ok(cd[`sunvent.sim.vent.${k}`]);
    for (const k of ['all', 'change', 'safety', 'wait', 'config']) assert.ok(cd[`sunvent.vent.log.filter.${k}`] && ce[`sunvent.vent.log.filter.${k}`]);
    for (const id of ['sunvent.vent', 'sunvent.ventRules', 'page.climate.sunvent', 'sunvent.sim']) {
      for (const [l, cc] of [['de', cd], ['en', ce]]) {
        const n = cc[`help.${id}.long`].split('\n').length;
        assert.ok(n >= 3 && n <= 6, `${l} help.${id}.long has ${n} lines`);
        assert.ok(cc[`help.${id}.short`].length < 260, `${l} help.${id}.short is short`);
      }
    }
    assert.ok(/Lüftung/.test(cd['help.page.climate.sunvent.long']) && /ventilation/i.test(ce['help.page.climate.sunvent.long']));
    const { default: index } = await import('../lib/web/app/help-index.mjs');
    for (const id of ['sunvent.vent', 'sunvent.ventRules']) assert.ok(index[id] && index[id].page === '/sunvent' && index[id].related.length, `help id ${id}`);
    assert.ok(index['sunvent.vent'].related.includes('sunvent.sim'), 'the ventilation help points at the simulator');
  }

  console.log('sunvent-vent-sim: ok');
})().catch((e) => { console.error(e); process.exit(1); });
