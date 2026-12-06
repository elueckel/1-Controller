'use strict';
// Sun & ventilation, package P2 (docs/sunvent-explain-sim-spec.md section 3): decision log. Ring (200) and curve in memory, throttling,
// the lasting trace in the system log (fixed codes and params keys, daily cap, one line per cause and tick, one 'restored' per start),
// the log route (401/404/400) and texts without registry ids. Fake clock, in-memory DB, no device, no network.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const i18n = require('../lib/core/i18n');
const { SvLog, RING_MAX, CURVE_MAX, DAY_CAP } = require('../lib/climate/sunventLog');
const { createClimateRoutes } = require('../lib/climate/routes');
const { mkWorld, MIN, at } = require('./fixtures/sunvent-world');

const CODES = {
  'sunvent.decision': ['area', 'from', 'to', 'why', 'text'],
  'sunvent.data': ['cause', 'areas', 'text'],
  'sunvent.dataBack': ['cause', 'areas', 'text'],
  'sunvent.room': ['area'],
  'sunvent.restored': ['areas'],
  'sunvent.config': ['area', 'changes'],
  'sunvent.capped': ['area'],
};
const svLogs = (w) => w.logs.filter((l) => l.e && /^sunvent\./.test(l.e.code));
const byCode = (w, c) => w.logs.filter((l) => l.e && l.e.code === c);

(async () => {
  i18n.setHousehold('de');
  const q = (o) => new URLSearchParams(o);

  // ---------------------------------------------------------------- ring, throttle, curve, cap (unit)
  {
    const L = new SvLog();
    for (let i = 0; i < 250; i++) L.add('a', { at: i * 10 * MIN, kind: 'decision', stage: 1, key: 'warm', facts: [] });
    assert.strictEqual(L.ring.get('a').length, RING_MAX, 'ring boundary 200');
    assert.strictEqual(RING_MAX, 200);
    assert.strictEqual(L.ring.get('a')[0].at, 50 * 10 * MIN, 'the oldest are dropped');
    assert.strictEqual(L.list('a', { limit: 5 })[0].at, 249 * 10 * MIN, 'newest first');
    const T = new SvLog();
    const t0 = at(6, 21, 12);
    T.add('a', { at: t0, kind: 'wait', stage: 1 });
    T.add('a', { at: t0 + 60000, kind: 'wait', stage: 1 });
    assert.strictEqual(T.ring.get('a').length, 1, 'wait within 2 min replaces the last one');
    assert.strictEqual(T.ring.get('a')[0].at, t0 + 60000);
    T.add('a', { at: t0 + 90000, kind: 'hold', stage: 1 });
    T.add('a', { at: t0 + 100000, kind: 'wait', stage: 1 });
    assert.deepStrictEqual(T.ring.get('a').map((e) => e.kind), ['hold', 'wait'], 'replaced across another kind');
    T.add('a', { at: t0 + 100000 + 3 * MIN, kind: 'wait', stage: 1 });
    assert.strictEqual(T.ring.get('a').length, 3, 'older than 2 min: a new entry');
    T.add('a', { at: t0 + 10 * MIN, kind: 'decision', stage: 2 });
    T.add('a', { at: t0 + 10 * MIN + 1000, kind: 'decision', stage: 3 });
    assert.strictEqual(T.ring.get('a').filter((e) => e.kind === 'decision').length, 2, 'decisions are never throttled');
    const C = new SvLog();
    for (let i = 0; i < 400; i++) { C.point('a', t0 + i * MIN, 1, 100.4); C.point('a', t0 + i * MIN + 1000, 1, 100); }
    assert.ok(C.curve.get('a').length <= CURVE_MAX, 'curve 288 points');
    assert.strictEqual(C.curve.get('a')[1].t - C.curve.get('a')[0].t, 5 * MIN, 'one point per 5 min');
    const D = new SvLog();
    const v = [];
    for (let i = 0; i < DAY_CAP + 3; i++) v.push(D.allow('a', 'd1'));
    assert.deepStrictEqual([v.filter((x) => x === 'ok').length, v.filter((x) => x === 'cap').length, v.filter((x) => x === 'skip').length], [DAY_CAP, 1, 2]);
    assert.strictEqual(D.allow('a', 'd2'), 'ok', 'a new day starts again');
    assert.strictEqual(D.allow('b', 'd1'), 'ok', 'per area');
    D.drop('a');
    assert.strictEqual(D.allow('a', 'd1'), 'ok');
  }

  // ---------------------------------------------------------------- 60 calm ticks: nothing
  {
    const w = mkWorld({ max: 22 }).setup({}, 180);
    for (let i = 0; i < 60; i++) w.step(at(6, 21, 2) + i * MIN, { S: 21, T: 21, C: 21 });
    assert.strictEqual(w.climate.svLog.list('a').length, 0, 'calm ticks: no entry');
    assert.strictEqual(svLogs(w).length, 0, 'calm ticks: no persistent line');
    assert.ok(w.climate.svLog.curve.get('a').length >= 11, 'but the curve fills (every 5 min)');
  }

  // ---------------------------------------------------------------- a hot day: ring, lasting lines with fixed keys, no ids
  {
    const w = mkWorld({ max: 29 }).setup({}, 180);
    for (let m = 5 * 60; m < 20 * 60; m += 2) w.step(at(6, 21, 0) + m * MIN, { S: 21, T: m > 11 * 60 + 20 && m < 11 * 60 + 40 ? 26 : 22, C: 22, cloud: m % 90 < 30 ? 90 : 10 });
    const ring = w.climate.svLog.list('a');
    assert.ok(ring.some((e) => e.kind === 'decision'), 'decisions in the ring');
    const lines = svLogs(w);
    assert.ok(lines.length >= 1);
    for (const l of lines) {
      assert.ok(CODES[l.e.code], `known code ${l.e.code}`);
      assert.deepStrictEqual(Object.keys(l.e.params), CODES[l.e.code], `params of ${l.e.code}`);
      assert.ok(String(l.e.params.text || '').length <= 400);
    }
    assert.strictEqual(w.logs.filter((l) => l.e && l.e.code === 'sunvent.stage').length, 0, 'sunvent.stage is no longer written');
    assert.ok(byCode(w, 'sunvent.decision').length >= 1);
    const ids = w.registry.list().map((e) => e.id);
    const r = w.climate.sunventLog(q({ area: 'a' }));
    assert.strictEqual(r.status, 200);
    const texts = [...lines.map((l) => `${l.t} ${JSON.stringify(l.e.params)}`), ...r.body.entries.map((e) => e.text), JSON.stringify(w.climate.sunventView().areas[0].explainText)];
    for (const x of texts) for (const id of ids) assert.ok(!x.includes(id), `no registry id in: ${x}`);
    for (const e of r.body.entries) assert.ok(e.text && !/\{\w+\}/.test(e.text) && !/undefined/.test(e.text), `text: ${e.text}`);
    assert.deepStrictEqual(Object.keys(r.body.entries[0]), ['at', 'kind', 'from', 'to', 'stage', 'key', 'text']);
    assert.ok(r.body.entries[0].at >= r.body.entries[r.body.entries.length - 1].at, 'newest first');
    assert.ok(r.body.curve.length > 10 && r.body.curve.length <= CURVE_MAX && r.body.tz === 'Europe/Berlin');
    // filter, since, limit
    const dec = w.climate.sunventLog(q({ area: 'a', kind: 'decision' })).body.entries;
    assert.ok(dec.length >= 1 && dec.every((e) => e.kind === 'decision'));
    assert.strictEqual(w.climate.sunventLog(q({ area: 'a', limit: '1' })).body.entries.length, 1);
    assert.strictEqual(w.climate.sunventLog(q({ area: 'a', since: String(w.clock.t + 1) })).body.entries.length, 0);
    // English household language: other text
    i18n.setHousehold('en');
    const en = w.climate.sunventLog(q({ area: 'a', kind: 'decision' })).body.entries;
    i18n.setHousehold('de');
    assert.notStrictEqual(en[0].text, dec[0].text);
  }

  // ---------------------------------------------------------------- 400 / 404
  {
    const w = mkWorld({ max: 22 }).setup({}, 180);
    const S = (o) => w.climate.sunventLog(q(o));
    assert.strictEqual(S({ area: 'zz' }).status, 404);
    assert.strictEqual(S({}).status, 404);
    for (const [o, p] of [[{ area: 'a', kind: 'bogus' }, 'kind'], [{ area: 'a', kind: 'decision,x' }, 'kind'], [{ area: 'a', limit: '0' }, 'limit'], [{ area: 'a', limit: '201' }, 'limit'], [{ area: 'a', limit: '1.5' }, 'limit'], [{ area: 'a', limit: 'x' }, 'limit'], [{ area: 'a', since: 'x' }, 'since'], [{ area: 'a', since: '-1' }, 'since']]) {
      const r = S(o);
      assert.ok(r.status === 400 && r.body.path === p, `${JSON.stringify(o)} -> 400 ${p}`);
    }
    assert.strictEqual(S({ area: 'a', limit: '200' }).status, 200);
    assert.strictEqual(S({ area: 'a', kind: 'wait,hold' }).status, 200);
  }

  // ---------------------------------------------------------------- radiation outage: one line for all areas
  {
    const w = mkWorld({ max: 29 }).setup({}, 180);
    const id = w.ids();
    w.climate.saveSunvent({ areas: [{ id: 'a', name: 'Bereich A', facadeId: 'f', roomEntityId: id.sp }, { id: 'b', name: 'Bereich B', facadeId: 'f', roomEntityId: id.sp }] });
    for (let i = 0; i < 5; i++) w.step(at(6, 21, 11) + i * MIN, { S: 21, T: 22, C: 22 });
    const before = svLogs(w).length;
    w.step(at(6, 21, 11) + 5 * MIN, { ghi: null, S: 21, T: 22, C: 22 });
    w.step(at(6, 21, 11) + 6 * MIN, { ghi: null, S: 21, T: 22, C: 22 });
    const data = byCode(w, 'sunvent.data');
    assert.strictEqual(data.length, 1, 'one line for both areas');
    assert.ok(data[0].e.params.areas.includes('Bereich A') && data[0].e.params.areas.includes('Bereich B') && data[0].e.params.cause === 'radiation');
    assert.strictEqual(svLogs(w).length, before + 1);
    w.step(at(6, 21, 11) + 7 * MIN, { S: 21, T: 22, C: 22 });
    const back = byCode(w, 'sunvent.dataBack');
    assert.strictEqual(back.length, 1);
    assert.strictEqual(back[0].e.params.cause, 'radiation');
    assert.ok(w.climate.svLog.list('a', { kinds: new Set(['data']) }).length === 1 && w.climate.svLog.list('b', { kinds: new Set(['dataBack']) }).length === 1, 'both rings have it');
  }

  // ---------------------------------------------------------------- daily cap: 50 decision lines plus one 'capped'
  {
    const w = mkWorld({ max: 22 }).setup({ closeDwellMin: 0, openDwellMin: 0 }, 180);
    for (let i = 0; i < 160; i++) w.step(at(6, 21, 12) + i * MIN, { ghi: i % 2 ? 0 : 900, S: 21, T: 21, C: 21 });
    const dec = byCode(w, 'sunvent.decision').length;
    const ringDec = w.climate.svLog.list('a', { kinds: new Set(['decision']) }).length;
    assert.ok(ringDec > DAY_CAP, `the ring holds more than the cap (${ringDec})`);
    assert.strictEqual(dec, DAY_CAP, 'at most 50 decision lines per area and day');
    assert.strictEqual(byCode(w, 'sunvent.capped').length, 1, 'one capped line');
    assert.deepStrictEqual(Object.keys(byCode(w, 'sunvent.capped')[0].e.params), ['area']);
    // the next day counts afresh
    for (let i = 0; i < 6; i++) w.step(at(6, 22, 12) + i * MIN, { ghi: i % 2 ? 0 : 900, S: 21, T: 21, C: 21 });
    assert.ok(byCode(w, 'sunvent.decision').length > DAY_CAP, 'a new local day');
    assert.strictEqual(byCode(w, 'sunvent.capped').length, 1);
  }

  // ---------------------------------------------------------------- config, restart (one 'restored'), deleted area
  {
    const w = mkWorld({ max: 29 }).setup({}, 180);
    for (let m = 0; m < 90; m++) w.step(at(6, 21, 11) + m * MIN, { S: 21, T: 25, C: 25 });
    assert.strictEqual(w.climate.sunventView().areas[0].stage, 3);
    const id = w.ids();
    w.climate.saveSunvent({ areas: [{ id: 'a', name: 'Test 2', facadeId: 'f', roomEntityId: id.sp, temperatureEntityId: id.t, coolAboveC: 27 }] });
    const cfg = byCode(w, 'sunvent.config');
    assert.strictEqual(cfg.length, 1);
    assert.deepStrictEqual(Object.keys(cfg[0].e.params), ['area', 'changes']);
    const ch = cfg[0].e.params.changes;
    assert.ok(ch.includes('Test -> Test 2') && ch.includes('Fuehler Wintergarten') && ch.includes('27'), ch);
    for (const i of Object.values(id)) assert.ok(!ch.includes(i), 'names, not ids');
    const ce = w.climate.svLog.list('a', { kinds: new Set(['config']) });
    assert.strictEqual(ce.length, 1);
    assert.ok(w.climate.sunventLog(q({ area: 'a', kind: 'config' })).body.entries[0].text.includes('Test -> Test 2'));
    w.climate.saveSunvent({ areas: [{ id: 'a', name: 'Test 2', facadeId: 'f', roomEntityId: id.sp, temperatureEntityId: id.t, coolAboveC: 27 }] });
    assert.strictEqual(byCode(w, 'sunvent.config').length, 1, 'an unchanged save adds nothing');
    assert.strictEqual(byCode(w, 'sunvent.restored').length, 0, 'no restart yet');

    const w2 = mkWorld({ db: w.db });
    w2.set({ max: 29 });
    w2.clock.t = w.clock.t;
    for (let i = 0; i < 3; i++) { w2.clock.t += MIN; w2.climate.tick(); }
    const res = byCode(w2, 'sunvent.restored');
    assert.strictEqual(res.length, 1, 'exactly one restored line per start');
    assert.deepStrictEqual(Object.keys(res[0].e.params), ['areas']);
    assert.ok(res[0].e.params.areas.includes('Test 2'));
    const r2 = w2.climate.svLog.list('a');
    assert.strictEqual(r2[r2.length - 1].kind, 'restore', 'the ring begins with restore');
    assert.strictEqual(byCode(w2, 'sunvent.decision').length, 0, 'a restart is no decision');
    assert.ok(w2.climate.sunventLog(q({ area: 'a', kind: 'restore' })).body.entries[0].text.includes('3'));

    w.climate.saveSunvent({ areas: [] });
    w.climate.tick();
    assert.ok(!w.climate.svLog.ring.has('a') && !w.climate.svLog.curve.has('a'), 'a deleted area loses ring and curve');
  }

  // ---------------------------------------------------------------- the route on the real admin server: 200 without a password, 401 with one
  {
    const { createAuth } = require('../lib/web/auth');
    const { createAdminServer } = require('../lib/web/admin');
    const w = mkWorld({ max: 22 }).setup({}, 180);
    const cr = createClimateRoutes({ climate: w.climate });
    const adb = openDb(':memory:');
    const abus = new EventEmitter();
    let reached = 0;
    const server = createAdminServer({ registry: new Registry({ db: adb, bus: abus }), bus: abus, getStatus: () => ({}), arbiter: { command: async () => ({}) }, auth: createAuth({ db: adb }), captureFile: null, routes: [async (req, res, c) => { if (c.url.startsWith('/api/v1/climate/sunvent')) reached++; return cr(req, res, c); }] });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const hreq = (method, p, body) => new Promise((resolve, reject) => { const x = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); }); x.on('error', reject); x.end(body); });
    const ok = await hreq('GET', '/api/v1/climate/sunvent/log?area=a&kind=decision&limit=5');
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual(Object.keys(JSON.parse(ok.body)), ['entries', 'curve', 'tz']);
    assert.strictEqual((await hreq('GET', '/api/v1/climate/sunvent/log?area=zz')).status, 404);
    const bad = await hreq('GET', '/api/v1/climate/sunvent/log?area=a&limit=999');
    assert.ok(bad.status === 400 && JSON.parse(bad.body).path === 'limit');
    assert.strictEqual((await hreq('GET', '/api/v1/climate/sunvent/log?area=a&kind=nope')).status, 400);
    await hreq('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await hreq('POST', '/api/v1/auth/confirm', '{}');
    reached = 0;
    assert.strictEqual((await hreq('GET', '/api/v1/climate/sunvent/log?area=a')).status, 401);
    assert.strictEqual(reached, 0, 'not reached without a session');
    server.close();
  }

  // ---------------------------------------------------------------- catalogue: both languages, different, the old code stays
  {
    const keys = ['log.code.sunvent.stage', ...['decision', 'data', 'dataBack', 'room', 'restored', 'config', 'capped'].map((k) => `log.code.sunvent.${k}`), 'sunvent.log.title', 'sunvent.log.empty', 'help.sunvent.log.short'];
    for (const k of keys) {
      const p = { area: 'A', from: 0, to: 1, text: 'X', areas: 'A', changes: 'c', cause: 'radiation' };
      const de = i18n.t('de', k, p);
      const en = i18n.t('en', k, p);
      assert.ok(de !== k && en !== k && de !== en, `${k}: de/en`);
      assert.ok(!/Entity|Release|Override/i.test(de + en), `${k}: forbidden word`);
    }
    assert.ok(!/\{(text|areas)\}/.test(i18n.t('de', 'log.code.sunvent.stage', { area: 'A', from: 0, to: 1 })), 'the old line keeps its placeholders');
  }

  console.log('sunvent-log: ok');
})().catch((e) => { console.error(e); process.exit(1); });
