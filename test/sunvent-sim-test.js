'use strict';
// Sun & ventilation, package P3 (docs/sunvent-explain-sim-spec.md section 4): the day simulator. Validation with paths, one run at a time,
// the time budget, 401, statelessness, determinism, the 23 and 25 hour days, the templates, live = simulation, static bans.
// Fake clock, in-memory DB, no device, no network.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const i18n = require('../lib/core/i18n');
const astro = require('../lib/core/astro');
const { hhmm } = require('../lib/core/time');
const { render } = require('../lib/climate/sunventText');
const sim = require('../lib/climate/sunventSim');
const { createClimateRoutes } = require('../lib/climate/routes');
const { mkWorld, TZ, LOC, zonedMs } = require('./fixtures/sunvent-world');

const OK = { date: '2026-07-21', scenario: 'summerHot', stepMin: 5 };

(async () => {
  i18n.setHousehold('de');
  const w = mkWorld({ max: 31 }).setup({}, 180);
  const c = w.climate;
  const ids = w.ids();
  const call = (b, o) => c.sunventSimulate(b, o);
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
    await bad({ ...OK, date: '1999-12-31' }, 'date', 'year range');
    await bad({ ...OK, date: '21.07.2026' }, 'date', 'format');
    await bad({ ...OK, stepMin: 4 }, 'stepMin', 'step');
    await bad({ ...OK, from: '25:00' }, 'from', 'from');
    await bad({ ...OK, to: '24:30' }, 'to', 'to');
    await bad({ ...OK, from: '12:00', to: '11:00' }, 'to', 'window');
    await bad({ ...OK, stepMin: 2 }, 'stepMin', '720 steps');
    await bad({ ...OK, stepMin: 1, from: '06:00', to: '17:00' }, 'stepMin', '660 steps');
    {
      const r = await call({ ...OK, stepMin: 1, from: '08:00', to: '18:00' });
      assert.strictEqual(r.status, 200, 'exactly 600 steps are fine');
      assert.strictEqual(r.body.areas[0].series.t.length, 600);
    }
    await bad({ ...OK, scenario: 'rain' }, 'scenario', 'template');
    await bad({ date: '2026-07-21' }, 'scenario', 'no data source at all');
    await bad({ ...OK, points: { ghi: [['12:00', 5], ['11:00', 5]] } }, 'points.ghi[1]', 'points not rising');
    await bad({ ...OK, points: { ghi: [['12:00', 5000]] } }, 'points.ghi[0]', 'point value');
    await bad({ ...OK, points: { cloud: [['xx', 5]] } }, 'points.cloud[0]', 'point time');
    await bad({ ...OK, points: { wind: [] } }, 'points.wind', 'unknown series');
    await bad({ ...OK, points: { ghi: Array.from({ length: 49 }, (_, i) => [`${String(Math.floor(i / 2)).padStart(2, '0')}:${i % 2 ? '30' : '00'}`, 1]) } }, 'points.ghi', '49 points');
    await bad({ ...OK, room: { mode: 'magic' } }, 'room.mode', 'room mode');
    await bad({ ...OK, room: { startC: 99 } }, 'room.startC', 'room start');
    await bad({ ...OK, room: { tauH: 0 } }, 'room.tauH', 'room tau');
    await bad({ ...OK, room: { mode: 'points' } }, 'room.points', 'points mode without points');
    await bad({ ...OK, room: { speed: 1 } }, 'room.speed', 'unknown room field');
    await bad({ ...OK, warmDayC: 5 }, 'warmDayC', 'warm day');
    await bad({ ...OK, rules: 'yes' }, 'rules', 'rules type');
    await bad({ ...OK, shutterStartPct: 150 }, 'shutterStartPct', 'start position');
    await bad({ ...OK, extra: 1 }, 'extra', 'unknown field');
    await bad({ ...OK, areaIds: ['zz'] }, 'areaIds[0]', 'unknown area');
    await bad({ ...OK, areaIds: [] }, 'areaIds', 'empty list');
    await bad({ ...OK, areaIds: ['a'], area: { name: 'x' } }, 'area', 'both');
    // an unsaved area is validated like the setting, the path starts with area.
    await bad({ ...OK, area: { name: 'Neu', facadeId: 'nope', roomEntityId: ids.sp } }, 'area.facadeId', 'unsaved: house side');
    await bad({ ...OK, area: { name: 'Neu', facadeId: 'f', roomEntityId: 'x' } }, 'area.roomEntityId', 'unsaved: room');
    await bad({ ...OK, area: { name: 'Neu', facadeId: 'f', roomEntityId: ids.sp, coolAboveC: 99 } }, 'area.coolAboveC', 'unsaved: range');
    await bad({ ...OK, area: { name: 'Neu', facadeId: 'f', roomEntityId: ids.sp, bogus: 1 } }, 'area.bogus', 'unsaved: unknown');
    await bad({ ...OK, area: 'x' }, 'area', 'unsaved: not an object');
    await bad(null, '', 'body');
    // too much work: more areas x steps than 3000
    const many = Array.from({ length: 10 }, (_, i) => ({ id: `m${i}`, name: `M${i}`, facadeId: 'f', roomEntityId: ids.sp }));
    c.saveSunvent({ areas: [{ id: 'a', name: 'Test', facadeId: 'f', roomEntityId: ids.sp }, ...many] }); // 11 areas
    await bad({ ...OK, areaIds: [...many.map((m) => m.id), 'a'] }, 'areaIds', '11 x 288 steps');
    assert.strictEqual((await call({ ...OK, areaIds: many.map((m) => m.id) })).status, 200, '10 x 288 steps are fine');
    c.saveSunvent({ areas: [{ id: 'a', name: 'Test', facadeId: 'f', roomEntityId: ids.sp }] });
    // the unsaved area works and keeps the saved list as it was
    const r = await call({ ...OK, area: { name: 'Neu hier', facadeId: 'f', roomEntityId: ids.sp, closeAboveWm2: 150 } });
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.areas.map((a) => [a.id, a.name]), [['Neu-hier', 'Neu hier']]);
    assert.deepStrictEqual(c.sunvent().areas.map((a) => a.id), ['a'], 'nothing saved');
    // rules: calculated since P4; without a matching rule the list is empty with a hint (owner-approved change of these two lines)
    const rr = await call({ ...OK, rules: true });
    assert.ok(rr.body.warnings.includes('rulesNotSimulated') && rr.body.warnings.includes('rulesNone') && Array.isArray(rr.body.areas[0].rules) && rr.body.areas[0].rules.length === 0, 'rules calculated, none match here');
    assert.deepStrictEqual(Object.keys(r.body), ['date', 'tz', 'stepMin', 'warnings', 'areas']);
    assert.deepStrictEqual(Object.keys(r.body.areas[0]), ['id', 'name', 'series', 'changes', 'entries', 'summary']);
    assert.deepStrictEqual(Object.keys(r.body.areas[0].series), ['t', 'stage', 'useSun', 'beam', 'ghi', 'room', 'avail']);
    assert.deepStrictEqual(Object.keys(r.body.areas[0].summary), ['moves', 'minutesPerStage', 'firstShadeAt', 'lastOpenAt']);
  }

  // ---------------------------------------------------------------- location fallback: a warning, the run goes on
  {
    const f = mkWorld({ max: 31 }).setup({}, 180);
    f.calendar.setHome({ latitude: NaN, longitude: NaN, timeZoneId: TZ });
    const r = await f.climate.sunventSimulate(OK);
    assert.ok(r.status === 200 && r.body.warnings.includes('locationFallback'), JSON.stringify(r.body.warnings));
  }

  // ---------------------------------------------------------------- one run at a time, the time budget
  {
    const first = call(OK);
    const second = await call(OK);
    assert.strictEqual(second.status, 429);
    assert.strictEqual(second.body.code, 'busy');
    assert.strictEqual((await first).status, 200);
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
    const live = () => JSON.stringify([[...c.svLog.ring], [...c.svLog.curve], [...c.svLog.days], [...c.svRt].map(([k, v]) => [k, v.st, v.j]), c.svState]);
    w.step(zonedMs({ year: 2026, month: 6, day: 21 }, 10 * 60, TZ), {});
    const before = { db: dump(), reg: JSON.stringify(w.registry.snapshot()), live: live(), pubs: w.pubs.n, logs: w.logs.length, settings: JSON.stringify(c.settings()) };
    for (const b of [OK, { ...OK, scenario: 'cloudyGaps', room: { mode: 'fixed' } }, { ...OK, area: { name: 'Neu', facadeId: 'f', roomEntityId: ids.sp } }, { ...OK, rules: true }, { ...OK, areaIds: ['a'], from: '08:00', to: '12:00' }]) assert.strictEqual((await call(b)).status, 200);
    await call({ ...OK, date: 'bad' });
    assert.strictEqual(dump(), before.db, 'no table row changed (settings, events, rule_log, command_log, pending_jobs, rules ...)');
    for (const t of ['settings', 'events', 'rule_log', 'command_log', 'pending_jobs', 'rules']) assert.ok(w.db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n >= 0);
    assert.strictEqual(JSON.stringify(w.registry.snapshot()), before.reg, 'registry unchanged');
    assert.strictEqual(live(), before.live, 'live ring, curve and state unchanged');
    assert.strictEqual(w.pubs.n, before.pubs, '0 publishes');
    assert.strictEqual(w.logs.length, before.logs, 'no log line');
    assert.strictEqual(JSON.stringify(c.settings()), before.settings);
  }

  // ---------------------------------------------------------------- deterministic
  {
    const a = await call({ ...OK, scenario: 'cloudyGaps' });
    const b = await call({ ...OK, scenario: 'cloudyGaps' });
    assert.deepStrictEqual(a.body, b.body);
    assert.ok(JSON.stringify(a.body).length > 1000);
  }

  // ---------------------------------------------------------------- the 23 and 25 hour days, steps from local midnight
  {
    for (const [date, hours, steps] of [['2026-03-29', 23, 276], ['2026-10-25', 25, 300], ['2026-07-21', 24, 288]]) {
      const r = await call({ date, scenario: 'summerHot', stepMin: 5 });
      assert.strictEqual(r.status, 200, date);
      const t = r.body.areas[0].series.t;
      assert.strictEqual(t.length, steps, `${date}: ${steps} steps`);
      assert.strictEqual(hhmm(t[0], TZ), '00:00', `${date}: starts at local midnight`);
      assert.strictEqual(t[t.length - 1] - t[0] + 5 * 60000, hours * 3600000, `${date}: ${hours} h`);
      assert.ok(t.every((x, i) => i === 0 || x - t[i - 1] === 5 * 60000), `${date}: even steps`);
    }
    // the window is local: 08:00 on the long day is one hour later in elapsed time than on the short day
    const s = await call({ date: '2026-03-29', scenario: 'summerHot', from: '08:00', to: '09:00' });
    assert.strictEqual(hhmm(s.body.areas[0].series.t[0], TZ), '08:00');
  }

  // ---------------------------------------------------------------- the templates behave as the owner expects
  {
    const by = async (b, a) => (await call({ stepMin: 5, areaIds: ['a'], ...b, ...(a ? { area: a, areaIds: undefined } : {}) })).body.areas[0];
    // hot summer day, south wall: the shade comes before the sun is on the wall
    const hot = await by({ date: '2026-07-21', scenario: 'summerHot' });
    const i0 = hot.series.stage.findIndex((s) => s > 0);
    assert.ok(i0 > 0 && !(hot.series.beam[i0] >= 200), `proactive: stage ${hot.series.stage[i0]} at beam ${hot.series.beam[i0]}`);
    assert.ok(hot.changes[0].text.includes('vorausschauend') && hot.summary.firstShadeAt === hot.series.t[i0], hot.changes[0].text);
    assert.ok(hot.series.stage.includes(2) || hot.series.stage.includes(3));
    assert.ok(hot.summary.lastOpenAt > hot.summary.firstShadeAt && hot.summary.moves === hot.changes.length);
    assert.strictEqual(hot.summary.minutesPerStage.reduce((x, y) => x + y, 0), 24 * 60);
    // clear winter day, cold room: use the sun (stage 0), never shade
    const win = await by({ date: '2026-12-21', scenario: 'winterClear', room: { mode: 'fixed', startC: 19 } });
    assert.ok(win.series.useSun.includes(true) && Math.max(...win.series.stage) === 0, 'winter: useSun, no shade');
    // cloud gaps: the dwell times keep the shutters from following every cloud
    const gaps = await by({ date: '2026-06-21', scenario: 'cloudyGaps' });
    assert.ok(gaps.summary.moves <= 30, `gaps: ${gaps.summary.moves} moves`);
    const calm = await by({ date: '2026-06-21', scenario: 'cloudyGaps' }, { name: 'Ruhig', facadeId: 'f', roomEntityId: ids.sp, openDwellMin: 30 });
    assert.ok(calm.summary.moves <= 6, `gaps with a long open wait: ${calm.summary.moves} moves`);
    // outage at noon: the level is held, the area says it has no data
    const out = await by({ date: '2026-07-21', scenario: 'outageNoon' });
    const dark = out.series.t.map((t, i) => i).filter((i) => !out.series.avail[i]);
    assert.ok(dark.length >= 17 && hhmm(out.series.t[dark[0]], TZ) === '11:30' && hhmm(out.series.t[dark[dark.length - 1]], TZ) === '12:55', `outage ${dark.length}`);
    for (const i of dark) assert.strictEqual(out.series.stage[i], out.series.stage[dark[0] - 1], 'the held level');
    assert.ok(out.series.stage[dark[0] - 1] > 0 && out.series.beam[dark[0]] === null && out.series.ghi[dark[0]] === null);
    assert.ok(out.entries.some((e) => e.kind === 'data') && out.entries.some((e) => e.kind === 'dataBack'));
    // own points override the template (radiation 0 all day: no shade)
    const dull = await by({ date: '2026-07-21', scenario: 'summerHot', points: { ghi: [['00:00', 0]], maxToday: [['00:00', 15]] } });
    assert.strictEqual(Math.max(...dull.series.stage), 0);
    // the room model: sun heats, the shade helps
    const ro = await by({ date: '2026-07-21', scenario: 'summerHot', room: { startC: 20 } });
    assert.ok(Math.max(...ro.series.room) > 20 && ro.series.room[0] === 20);
    // interpolation: linear, null = a gap until the next point
    assert.strictEqual(sim.interpolate([[0, 0], [60, 10]], 30), 5);
    assert.strictEqual(sim.interpolate([[0, 5], [60, null], [120, 7]], 90), null);
    assert.strictEqual(sim.interpolate([[0, 5], [60, null], [120, 7]], 130), 7);
    assert.strictEqual(sim.interpolate([[0, 5], [60, 8]], 10 * 60), 8);
  }

  // ---------------------------------------------------------------- live = simulation (same days, 2-minute steps)
  {
    const D = { year: 2026, month: 6, day: 21 };
    const Rf = (mm) => (mm < 600 ? 21 : mm < 810 ? 21 + (mm - 600) * 4.6 / 210 : mm < 990 ? 25.6 - (mm - 810) * 5.6 / 180 : 20);
    const room = { mode: 'points', points: [['00:00', 21], ['10:00', 21], ['13:30', 25.6], ['16:30', 20], ['23:59', 20]] };
    const MAX = { cloudyGaps: 24, outageNoon: 31 };
    for (const scenario of ['cloudyGaps', 'outageNoon']) {
      const lw = mkWorld({ max: MAX[scenario] }).setup({}, 180);
      const live = { stage: [], useSun: [], avail: [], beam: [], entries: [] };
      lw.step(zonedMs(D, 238), { ghi: 0, T: 21, C: 21, cloud: 20, max: MAX[scenario] }); // the fixture's set-up tick left a daytime state: settle it at night first
      for (let mm = 240; mm < 21 * 60; mm += 2) {
        const ms = zonedMs(D, mm, TZ);
        const tpl = sim.templateAt(scenario, astro.sunPosition(new Date(ms), LOC.latitude, LOC.longitude).elevation, mm);
        const v = lw.step(ms, { ghi: tpl.ghi, T: Rf(mm), C: Rf(mm), cloud: tpl.cloud, max: tpl.maxToday });
        live.stage.push(v.stage); live.useSun.push(v.useSun); live.avail.push(v.available); live.beam.push(v.beam);
        for (const e of lw.climate.svEntries) live.entries.push(e);
      }
      for (const lang of ['de', 'en']) {
        i18n.setHousehold(lang);
        const r = await lw.climate.sunventSimulate({ date: '2026-06-21', from: '04:00', to: '21:00', stepMin: 2, scenario, areaIds: ['a'], room });
        assert.strictEqual(r.status, 200, JSON.stringify(r.body));
        const a = r.body.areas[0];
        assert.deepStrictEqual(a.series.stage, live.stage, `${scenario}: same stage series`);
        assert.deepStrictEqual(a.series.useSun, live.useSun, `${scenario}: useSun`);
        assert.deepStrictEqual(a.series.avail, live.avail, `${scenario}: available`);
        assert.deepStrictEqual(a.series.beam.map((b) => (b === null ? 0 : b)), live.beam.map((b) => (b === null ? 0 : b)), `${scenario}: beam`);
        assert.deepStrictEqual(a.entries.map((e) => [e.t, e.kind]), live.entries.map((e) => [e.at, e.kind]), `${scenario}: same entries`);
        assert.deepStrictEqual(a.entries.map((e) => e.text), live.entries.map((e) => render(e, lang, TZ)), `${scenario}: same texts ${lang}`);
        assert.ok(a.entries.every((e) => e.text && !/[{}]/.test(e.text) && !/Entity|Release|Override/.test(e.text)), 'texts');
        if (lang === 'de') {
          const kinds = new Set(a.entries.map((e) => e.kind));
          assert.ok(kinds.has('decision') && a.changes.length >= 2, `${scenario}: ${[...kinds]}`);
          if (scenario === 'outageNoon') assert.ok(kinds.has('data') && kinds.has('dataBack'));
        }
      }
      i18n.setHousehold('de');
    }
  }

  // ---------------------------------------------------------------- the route on the real admin server: 200, 400, 429, 401 with a password
  {
    const { createAuth } = require('../lib/web/auth');
    const { createAdminServer } = require('../lib/web/admin');
    const rw = mkWorld({ max: 31 }).setup({}, 180);
    const cr = createClimateRoutes({ climate: rw.climate });
    const adb = openDb(':memory:');
    const abus = new EventEmitter();
    let reached = 0;
    const server = createAdminServer({ registry: new Registry({ db: adb, bus: abus }), bus: abus, getStatus: () => ({}), arbiter: { command: async () => ({}) }, auth: createAuth({ db: adb }), captureFile: null, routes: [async (req, res, x) => { if (x.url.startsWith('/api/v1/climate/sunvent')) reached++; return cr(req, res, x); }] });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const hreq = (method, p, body) => new Promise((resolve, reject) => { const x = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let d = ''; res.on('data', (k) => { d += k; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); }); x.on('error', reject); x.end(body); });
    const U = '/api/v1/climate/sunvent/simulate';
    const ok = await hreq('POST', U, JSON.stringify(OK));
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(JSON.parse(ok.body).areas.length, 1);
    const b400 = await hreq('POST', U, JSON.stringify({ ...OK, stepMin: 7 }));
    assert.ok(b400.status === 400 && JSON.parse(b400.body).path === 'stepMin');
    assert.strictEqual((await hreq('POST', U, 'not json')).status, 400);
    assert.strictEqual((await hreq('GET', U)).status === 200, false, 'POST only');
    const p1 = hreq('POST', U, JSON.stringify(OK));
    const p2 = hreq('POST', U, JSON.stringify(OK));
    const both = [await p1, await p2].map((x) => x.status).sort();
    assert.ok(both.includes(200) && (both.includes(429) || both[0] === 200), `parallel: ${both}`);
    await hreq('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await hreq('POST', '/api/v1/auth/confirm', '{}');
    reached = 0;
    assert.strictEqual((await hreq('POST', U, JSON.stringify(OK))).status, 401);
    assert.strictEqual(reached, 0, 'not reached without a session');
    server.close();
  }

  // ---------------------------------------------------------------- page card, catalogue, help, static bans
  {
    const src = fs.readFileSync(path.join(__dirname, '../lib/climate/sunventSim.js'), 'utf8');
    assert.ok(src.includes('evaluateArea('), 'the simulation uses the shared step');
    for (const bad of [/stepArea\(/, /setSetting/, /registry\.sync/, /arbiter/i, /command\(/, /\.send\(/, /\blog\(/]) assert.ok(!bad.test(src), `sunventSim.js contains ${bad}`);
    const mjs = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/sunvent-sim.mjs'), 'utf8');
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|\beval\(/.test(mjs), 'the browser module builds nodes only');
    assert.ok(mjs.includes('createElementNS'), 'the chart is built with createElementNS');
    const { sunventPage } = require('../lib/climate/pages');
    const html = sunventPage({ settings: c.settings(), sunvent: c.sunventView() });
    assert.ok(html.includes('id="sv-sim"') && html.includes('data-help="sunvent.sim"') && html.includes('id="sv-sim-body"'), 'the card');
    const de = fs.readFileSync(path.join(__dirname, '../lib/web/app/i18n-de.mjs'), 'utf8');
    const keys = [...de.matchAll(/"((?:help\.)?sunvent\.sim\.[^"]+)"/g)].map((m) => m[1]);
    assert.ok(keys.length >= 50, `${keys.length} keys`);
    for (const k of keys) {
      const p = { n: 1, name: 'A', from: '1', to: '2', time: '1', lo: 1, hi: 2, stage: 1, min: 1 };
      const a = i18n.t('de', k, p);
      const b = i18n.t('en', k, p);
      assert.ok(a !== k && b !== k && a !== b, `${k}: de/en`);
      assert.ok(!/Entity|Release|Override/i.test(a + b), `${k}: forbidden word`);
    }
    for (const k of ['warn.locationFallback', 'warn.rulesNotYet', ...Object.keys(sim.SCENARIOS).map((s) => `tpl.${s}`)]) assert.ok(keys.includes(`sunvent.sim.${k}`), `catalogue has ${k}`);
    const { default: index } = await import('../lib/web/app/help-index.mjs');
    assert.ok(index['sunvent.sim'] && index['sunvent.sim'].page === '/sunvent' && index['sunvent.sim'].related.length, 'help id with related');
  }

  console.log('sunvent-sim: ok');
})().catch((e) => { console.error(e); process.exit(1); });
