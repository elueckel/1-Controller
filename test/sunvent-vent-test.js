'use strict';
// Ventilation of the sun & ventilation page (docs/sunvent-vent-plan.md, phase L1): pure core, text, Climate wiring. Fake clock, in-memory DB, Berlin.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const i18n = require('../lib/core/i18n');
const vv = require('../lib/climate/sunventVent');
const { renderVent } = require('../lib/climate/sunventText');
const { SvLog } = require('../lib/climate/sunventLog');
const { Climate } = require('../lib/climate/climate');
const { mkVentWorld, MIN, at, TZ } = require('./fixtures/vent-world');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const HOME = { state: 'home', src: 'var' };
const A = { ...vv.VENT_DEFAULTS, id: 'v', name: 'V', roomEntityId: 'x', rainEntityId: null, homeVarId: null, presenceEntityId: null };
const X = (o) => ({ now: 0, rIn: 26, rOut: 15, rain: undefined, presence: HOME, pause: false, night: false, max24h: null, ...o });
// minute-wise steps of one state; returns the last result
const feed = (st, a, x, from, to) => { let r; for (let m = from; m <= to; m++) r = vv.stepVent(st, a, { ...x, now: m * MIN }); return r; };

(async () => {
  // ---------------------------------------------------------------- 1 validation
  {
    const db = openDb(':memory:');
    const registry = new Registry({ db, bus: new EventEmitter() });
    registry.sync('hm', [
      { deviceId: 'T1', channelIndex: 0, field: 't', capability: 'temperature', name: 'Fuehler', unit: '°C', value: 22, available: true },
      { deviceId: 'R1', channelIndex: 0, field: 'rain', capability: 'rain', name: 'Regen', unit: '', value: false, available: true },
      { deviceId: 'M1', channelIndex: 0, field: 'm', capability: 'motion', name: 'Bewegung', unit: '', value: false, available: true },
      { deviceId: 'P1', channelIndex: 0, field: 'p', capability: 'presence', name: 'Praesenz', unit: '', value: false, available: true },
      { deviceId: 'L1', channelIndex: 0, field: 's', capability: 'switch', name: 'Lampe', unit: '', value: false, available: true },
    ]);
    const id = (d, f) => registry.idFor('hm', d, 0, f);
    const vars = { get: (k) => ({ home: { id: 'home', type: 'boolean' }, num: { id: 'num', type: 'number' } }[k] || null) };
    const ctx = { registry, variables: vars };
    const ok = { name: 'Wintergarten Süd', roomEntityId: id('T1', 't') };
    const bad = (body, p, re) => {
      try { vv.validateVents(body, ctx); } catch (e) { assert.strictEqual(e.path, p, `${JSON.stringify(body)} -> ${e.message}`); if (re) assert.match(e.message, re); return; }
      assert.fail(`accepted: ${JSON.stringify(body)}`);
    };
    const v = vv.validateVents({ vents: [ok, { ...ok, rainEntityId: id('R1', 'rain'), presenceEntityId: id('M1', 'm'), homeVarId: 'home', hotC: 27, bigHeatC: 30 }, { ...ok, id: 'x', name: 'X', presenceEntityId: id('P1', 'p') }] }, ctx);
    assert.deepStrictEqual(v.vents.map((a) => a.id), ['Wintergarten-Sued', 'Wintergarten-Sued-2', 'x'], 'slug ids, duplicates numbered');
    assert.strictEqual(v.vents[0].hotC, 25, 'defaults filled');
    assert.strictEqual(v.vents[0].coolMode, 'auto');
    assert.strictEqual(v.vents[1].hotC, 27);
    assert.deepStrictEqual(vv.validateVents({}, ctx), { vents: [] });
    bad([], '');
    bad({ foo: 1 }, 'foo');
    bad({ vents: [{ ...ok, foo: 1 }] }, 'vents[0].foo');
    bad({ vents: [{ name: 'A' }] }, 'vents[0].roomEntityId', /required/);
    bad({ vents: [{ ...ok, roomEntityId: id('L1', 's') }] }, 'vents[0].roomEntityId', /temperature/);
    bad({ vents: [{ ...ok, roomEntityId: 'zz' }] }, 'vents[0].roomEntityId', /unknown/);
    bad({ vents: [{ ...ok, rainEntityId: id('T1', 't') }] }, 'vents[0].rainEntityId', /rain/);
    bad({ vents: [{ ...ok, presenceEntityId: id('T1', 't') }] }, 'vents[0].presenceEntityId', /presence or motion/);
    bad({ vents: [{ ...ok, homeVarId: 'nope' }] }, 'vents[0].homeVarId', /unknown/);
    bad({ vents: [{ ...ok, homeVarId: 'num' }] }, 'vents[0].homeVarId', /boolean/);
    bad({ vents: [{ ...ok, id: 'a' }, { ...ok, id: 'a', name: 'B' }] }, 'vents[1].id', /duplicate/);
    bad({ vents: [{ ...ok, id: 'bad id!' }] }, 'vents[0].id');
    bad({ vents: [{ roomEntityId: ok.roomEntityId }] }, 'vents[0].name');
    bad({ vents: [{ ...ok, hotC: 30, bigHeatC: 30 }] }, 'vents[0].bigHeatC', /hotC \+ 1/);
    bad({ vents: [{ ...ok, hotC: 22, nightTargetC: 23 }] }, 'vents[0].nightTargetC');
    bad({ vents: [{ ...ok, coolMode: 'maybe' }] }, 'vents[0].coolMode');
    bad({ vents: new Array(9).fill(ok).map((a, i) => ({ ...a, id: `a${i}` })) }, 'vents');
    for (const [k, lo, hi] of [['presenceHoldMin', 0, 240], ['hotC', 20, 35], ['nightTargetC', 18, 28], ['minOutdoorC', 0, 25], ['deltaK', 0.5, 10], ['coolForecastC', 18, 40], ['rainHoldMin', 0, 240], ['openDwellMin', 0, 120], ['closeDwellMin', 0, 120], ['bigHeatC', 20, 40]]) {
      bad({ vents: [{ ...ok, [k]: lo - 1 }] }, `vents[0].${k}`);
      bad({ vents: [{ ...ok, [k]: hi + 1 }] }, `vents[0].${k}`);
      bad({ vents: [{ ...ok, [k]: String(lo) }] }, `vents[0].${k}`);
      if (!['hotC', 'nightTargetC', 'bigHeatC'].includes(k)) vv.validateVents({ vents: [{ ...ok, [k]: lo }] }, ctx);
    }
    assert.strictEqual(vv.validateVents({ vents: new Array(8).fill(0).map((_, i) => ({ ...ok, id: `a${i}` })) }, ctx).vents.length, 8);
    assert.ok(!Object.keys({ ...vv.VENT_DEFAULTS, id: 1, roomEntityId: 1, rainEntityId: 1, homeVarId: 1, presenceEntityId: 1 }).some((k) => /pass|secret|token|apikey|pins?$/i.test(k)), 'no secret-looking key names');
  }

  // ---------------------------------------------------------------- 2 presenceOf, detectorOf
  {
    const P = (mode, homeVar, det) => vv.presenceOf({ mode, homeVar, det });
    assert.deepStrictEqual(P('away', true, true), { state: 'away', src: 'mode' }, 'climate mode away wins');
    assert.deepStrictEqual(P('comfort', false, true), { state: 'away', src: 'var' }, 'variable false beats a detector');
    assert.deepStrictEqual(P('comfort', true, false), { state: 'home', src: 'var' });
    assert.deepStrictEqual(P('eco', null, true), { state: 'home', src: 'detector' });
    assert.strictEqual(P('comfort', null, false).state, 'unknown', 'detector without motion proves nothing');
    assert.strictEqual(P('comfort', null, null).state, 'unknown', 'never set variable, no detector');
    assert.strictEqual(P('comfort', null, null).src, null);
    const d = (st, now = 1000000) => vv.detectorOf(st, now, 30 * MIN);
    assert.strictEqual(d(null), null);
    assert.strictEqual(d({ available: false, value: true, ts: 1 }), null, 'not reachable');
    assert.strictEqual(d({ available: true, value: true, ts: 0 }), true, 'present now');
    assert.strictEqual(d({ available: true, value: false, ts: 1000000 - 29 * MIN }), true, 'within the hold');
    assert.strictEqual(d({ available: true, value: false, ts: 1000000 - 30 * MIN }), false, 'hold over');
  }

  // ---------------------------------------------------------------- 3 targetOf, every row
  {
    const F = (o) => ({ outOk: true, delta: true, w1: true, w2: false, w3: false, big: false, cool: false, night: false, ...o });
    const eq = (o, t, key) => assert.deepStrictEqual([vv.targetOf(F(o)).t, vv.targetOf(F(o)).key], [t, key], JSON.stringify(o));
    eq({ outOk: false, w2: true, big: true }, 0, 'outsideCold');
    eq({ delta: false, w2: true }, 0, 'outsideWarm');
    eq({ outOk: false, delta: false }, 0, 'outsideCold');
    eq({ w1: false }, 0, 'roomOk');
    eq({}, 1, 'heat');
    eq({ w2: true }, 2, 'heat');
    eq({ w2: true, w3: true }, 2, 'heat');
    eq({ w2: true, w3: true, cool: true }, 3, 'heat');
    eq({ w2: true, cool: true }, 2, 'heat');
    eq({ w2: true, big: true }, 3, 'bigHeat');
    eq({ w2: true, big: true, cool: true, night: true }, 3, 'nightCool');
    eq({ night: true, cool: true }, 1, 'nightCool');
    eq({ night: true, cool: false, w2: true }, 2, 'heat');
    eq({ w1: false, night: true, cool: true }, 0, 'roomOk');
    assert.deepStrictEqual(vv.LEVELS, { top: [0, 50, 100, 100], bottom: [0, 0, 0, 100] });
  }

  // ---------------------------------------------------------------- 4 dwell, hysteresis, thresholds
  {
    // dwell: 9:59 no, 10:00 yes; an outlier resets
    let st = vv.newVentState();
    vv.stepVent(st, A, X({ now: 0 }));
    vv.stepVent(st, A, X({ now: 599000 }));
    assert.strictEqual(st.level, 0, '9:59');
    let r = vv.stepVent(st, A, X({ now: 600000 }));
    assert.deepStrictEqual([st.level, r.level], [2, 2], '10:00 (26 K = hotC+1: level 2)');
    st = vv.newVentState();
    feed(st, A, X(), 0, 8);
    feed(st, A, X({ rIn: 20 }), 9, 9); // roomOk: the target is the level again -> the wait is dropped
    feed(st, A, X(), 10, 19);
    assert.strictEqual(st.level, 0, 'the outlier restarted the 10 minutes');
    feed(st, A, X(), 20, 20);
    assert.strictEqual(st.level, 2);
    // closing waits too (closeDwell), and a closing target that flips back to open keeps the level
    r = feed(st, A, X({ rIn: 22 }), 21, 30);
    assert.strictEqual(st.level, 2, 'closing: 9 min');
    r = feed(st, A, X({ rIn: 22 }), 31, 31);
    assert.strictEqual(st.level, 0, 'closing after 10 min');
    // direction change restarts the wait: up (1) then down
    st = vv.newVentState();
    feed(st, A, X({ rIn: 25.2 }), 0, 4); // target 1
    assert.ok(st.pend && st.pend.up);
    feed(st, A, X({ rIn: 20 }), 5, 5);
    assert.strictEqual(st.pend, null, 'target = level (0): no wait');
    // one dwell of 0 switches at once
    st = vv.newVentState();
    assert.strictEqual(vv.stepVent(st, { ...A, openDwellMin: 0 }, X()).level, 2);
    // hysteresis edges: w1 on at base, off at base-0.5
    const a0 = { ...A, openDwellMin: 0, closeDwellMin: 0 };
    st = vv.newVentState();
    const lvl = (rIn, o = {}) => vv.stepVent(st, a0, X({ rIn, ...o })).level;
    assert.strictEqual(lvl(24.9), 0);
    assert.strictEqual(lvl(25), 1, 'on at hotC');
    assert.strictEqual(lvl(24.6), 1, 'holds above hotC-0.5');
    assert.strictEqual(lvl(24.5), 0, 'off at hotC-0.5');
    assert.strictEqual(lvl(26), 2, 'w2 at hotC+1');
    assert.strictEqual(lvl(25.6), 2, 'w2 holds above +0.5');
    assert.strictEqual(lvl(25.5), 1, 'w2 off at +0.5');
    assert.strictEqual(lvl(28), 3, 'big heat at 28');
    assert.strictEqual(lvl(27.6), 3);
    assert.strictEqual(lvl(27.5), 2);
    // outdoor: min 12 (off at 11), delta 2 (off at 1)
    st = vv.newVentState();
    assert.strictEqual(vv.stepVent(st, a0, X({ rOut: 11.9 })).level, 0, 'outsideCold');
    assert.strictEqual(vv.stepVent(st, a0, X({ rOut: 12 })).level, 2);
    assert.strictEqual(vv.stepVent(st, a0, X({ rOut: 11.5 })).level, 2, 'outdoor holds down to min-1');
    assert.strictEqual(vv.stepVent(st, a0, X({ rOut: 11 })).level, 0);
    st = vv.newVentState();
    assert.strictEqual(vv.stepVent(st, a0, X({ rIn: 26, rOut: 24.5 })).level, 0, '1.5 K is not enough');
    assert.strictEqual(vv.stepVent(st, a0, X({ rIn: 26, rOut: 24 })).level, 2, '2 K');
    assert.strictEqual(vv.stepVent(st, a0, X({ rIn: 26, rOut: 24.9 })).level, 2, 'holds down to deltaK-1');
    assert.strictEqual(vv.stepVent(st, a0, X({ rIn: 26, rOut: 25 })).level, 0);
  }

  // ---------------------------------------------------------------- 5 cooling
  {
    const a0 = { ...A, openDwellMin: 0, closeDwellMin: 0 };
    // auto: on at max24h >= 26, off at <= 25, forecast missing freezes the latch
    let st = vv.newVentState();
    vv.stepVent(st, a0, X({ max24h: 25.9 }));
    assert.strictEqual(st.cool.on, false);
    vv.stepVent(st, a0, X({ max24h: 26 }));
    assert.strictEqual(st.cool.on, true);
    vv.stepVent(st, a0, X({ max24h: 25.5 }));
    assert.strictEqual(st.cool.on, true, 'holds above 25');
    vv.stepVent(st, a0, X({ max24h: null }));
    assert.strictEqual(st.cool.on, true, 'no forecast: frozen on');
    vv.stepVent(st, a0, X({ max24h: 25 }));
    assert.strictEqual(st.cool.on, false);
    vv.stepVent(st, a0, X({ max24h: null }));
    assert.strictEqual(st.cool.on, false, 'no forecast: frozen off');
    // fixed modes ignore the forecast
    st = vv.newVentState();
    vv.stepVent(st, { ...a0, coolMode: 'on' }, X({ max24h: 10 }));
    assert.strictEqual(st.cool.on, true);
    vv.stepVent(st, { ...a0, coolMode: 'off' }, X({ max24h: 40 }));
    assert.strictEqual(st.cool.on, false);
    // night + cooling: base is the night target; the lower window needs w3 (target + 2)
    st = vv.newVentState();
    let r = vv.stepVent(st, { ...a0, coolMode: 'on' }, X({ rIn: 23, night: true }));
    assert.deepStrictEqual([r.level, r.key, r.base], [3, 'nightCool', 21]);
    r = vv.stepVent(vv.newVentState(), { ...a0, coolMode: 'on' }, X({ rIn: 22.4, night: true }));
    assert.deepStrictEqual([r.level, r.key], [2, 'nightCool']);
    r = vv.stepVent(vv.newVentState(), { ...a0, coolMode: 'on' }, X({ rIn: 21, night: true }));
    assert.deepStrictEqual([r.level, r.base], [1, 21]);
    r = vv.stepVent(vv.newVentState(), { ...a0, coolMode: 'on' }, X({ rIn: 23, night: false }));
    assert.deepStrictEqual([r.level, r.base], [0, 25], 'by day the base is hotC again');
    r = vv.stepVent(vv.newVentState(), { ...a0, coolMode: 'off' }, X({ rIn: 23, night: true }));
    assert.deepStrictEqual([r.level, r.base], [0, 25], 'cooling off: no night target');
  }

  // ---------------------------------------------------------------- 6 safety, pause
  {
    const a0 = { ...A, openDwellMin: 0, closeDwellMin: 0 };
    const open3 = (a = a0, o = {}) => { const st = vv.newVentState(); vv.stepVent(st, { ...a, coolMode: 'off' }, X({ rIn: 29, ...o })); assert.strictEqual(st.level, 3); return st; };
    // rain closes at once from level 3, no dwell even with long dwell times
    const aL = { ...A, openDwellMin: 10, closeDwellMin: 10 };
    let st = vv.newVentState();
    feed(st, aL, X({ rIn: 29 }), 0, 12);
    assert.strictEqual(st.level, 3);
    let r = vv.stepVent(st, aL, X({ rIn: 29, rain: true, now: 13 * MIN }));
    assert.deepStrictEqual([r.level, r.allowed, r.key], [0, false, 'rain']);
    assert.strictEqual(st.pend, null);
    // rain unknown
    r = vv.stepVent(open3(), a0, X({ rIn: 29, rain: null }));
    assert.deepStrictEqual([r.level, r.allowed, r.key], [0, false, 'rainUnknown']);
    // no detector (undefined) is ignored
    r = vv.stepVent(open3(), a0, X({ rIn: 29, rain: undefined }));
    assert.deepStrictEqual([r.level, r.allowed], [3, true]);
    // rain hold 30 min, then the open dwell
    st = vv.newVentState();
    const aR = { ...A, openDwellMin: 10, closeDwellMin: 10, rainHoldMin: 30 };
    feed(st, aR, X({ rIn: 29, rain: true }), 0, 0);
    r = feed(st, aR, X({ rIn: 29, rain: false }), 1, 30);
    assert.deepStrictEqual([r.allowed, r.key, st.level], [false, 'rain', 0], 'dry again, but the hold runs (30 min since 1)');
    r = feed(st, aR, X({ rIn: 29, rain: false }), 31, 31);
    assert.deepStrictEqual([r.allowed, r.level], [true, 0], 'hold over: allowed, the open wait starts');
    r = feed(st, aR, X({ rIn: 29, rain: false }), 32, 40);
    assert.strictEqual(r.level, 0, 'open dwell 9 min');
    r = feed(st, aR, X({ rIn: 29, rain: false }), 41, 41);
    assert.strictEqual(r.level, 3, 'open dwell over');
    // rain again during the hold restarts it
    st = vv.newVentState();
    feed(st, aR, X({ rain: true }), 0, 0);
    feed(st, aR, X({ rain: false }), 1, 20);
    feed(st, aR, X({ rain: true }), 21, 21);
    r = feed(st, aR, X({ rain: false }), 22, 51);
    assert.strictEqual(r.key, 'rain', 'the hold restarted at 22');
    // presence
    for (const [presence, key] of [[{ state: 'away', src: 'var' }, 'away'], [{ state: 'unknown', src: null }, 'presenceUnknown']]) {
      r = vv.stepVent(open3(), a0, X({ rIn: 29, presence }));
      assert.deepStrictEqual([r.level, r.allowed, r.key], [0, false, key]);
    }
    r = vv.stepVent(open3(), a0, X({ rIn: null }));
    assert.deepStrictEqual([r.level, r.allowed, r.key], [0, false, 'noRoom']);
    r = vv.stepVent(open3(), a0, X({ rIn: 29, rOut: null }));
    assert.deepStrictEqual([r.level, r.allowed, r.key], [0, false, 'noOutdoor']);
    r = vv.stepVent(vv.newVentState(), a0, X({ rIn: undefined }));
    assert.strictEqual(r.key, 'noRoom', 'a missing value is a safety, not a crash');
    // order: rain before presence before room
    r = vv.stepVent(vv.newVentState(), a0, X({ rain: null, presence: { state: 'away', src: 'var' }, rIn: null }));
    assert.strictEqual(r.key, 'rainUnknown');
    // pause holds the level (also a closed one), the wait is dropped, allowed stays
    st = open3();
    r = vv.stepVent(st, a0, X({ rIn: 20, pause: true }));
    assert.deepStrictEqual([r.level, r.allowed, r.key], [3, true, 'pause'], 'pause holds level 3 while the room cools');
    assert.strictEqual(st.pend, null);
    r = vv.stepVent(st, a0, X({ rIn: 20 }));
    assert.strictEqual(r.level, 0, 'pause over: the closing target applies');
    st = vv.newVentState();
    r = vv.stepVent(st, a0, X({ rIn: 29, pause: true }));
    assert.deepStrictEqual([r.level, r.key], [0, 'pause'], 'a closed area stays closed');
    // safety wins over pause
    st = open3();
    r = vv.stepVent(st, a0, X({ rIn: 29, pause: true, rain: true }));
    assert.deepStrictEqual([r.level, r.allowed, r.key], [0, false, 'rain']);
  }

  // ---------------------------------------------------------------- 7 text and probe
  {
    const a0 = { ...A, openDwellMin: 0 };
    const rt = { st: vv.newVentState(), dec: null };
    const ev = vv.evaluateVent(rt, a0, X({ rIn: 29.4, rOut: 14.3, rain: false, max24h: 30, night: true, fallback: true }));
    assert.strictEqual(ev.r.level, 3);
    assert.deepStrictEqual([ev.view.top, ev.view.bottom, ev.view.allowed], [100, 100, true]);
    assert.ok(ev.expl.facts.some(([c]) => c === 'location') && ev.expl.facts.some(([c]) => c === 'cooling'));
    for (const lang of ['de', 'en']) {
      const t = renderVent(ev.expl, lang, TZ);
      assert.ok(t.includes(lang === 'de' ? '29,4' : '29.4') && t.includes(lang === 'de' ? '14,3' : '14.3'), `${lang}: numbers in ${t}`);
      assert.ok(!/[{}]/.test(t) && !/\?/.test(t), `${lang}: no placeholder left: ${t}`);
      const e2 = renderVent({ kind: 'decision', from: 0, to: 3, level: 3, key: ev.expl.key, p: ev.expl.p, facts: ev.expl.facts }, lang, TZ);
      assert.ok(e2.startsWith(i18n.t(lang, 'sunvent.vent.fact.head.change', { from: i18n.t(lang, 'sunvent.vent.level.0'), to: i18n.t(lang, 'sunvent.vent.level.3') })), `${lang}: ${e2}`);
    }
    assert.notStrictEqual(renderVent(ev.expl, 'de', TZ), renderVent(ev.expl, 'en', TZ));
    // never throws
    for (const bad of [null, undefined, 5, {}, { key: 'x', facts: [null] }, { key: 'rain', facts: [['pending', null]] }]) assert.strictEqual(typeof renderVent(bad, 'de', TZ), 'string');
    assert.strictEqual(renderVent(null, 'de', TZ), '');
    // every why and fact text exists in both languages, different, no stray words
    const keys = [];
    for (const k of ['rain', 'rainUnknown', 'away', 'presenceUnknown', 'noRoom', 'noOutdoor', 'pause', 'outsideCold', 'outsideWarm', 'roomOk', 'nightCool', 'bigHeat', 'heat', 'restored']) keys.push(`sunvent.vent.why.${k}`);
    for (const k of [0, 1, 2, 3]) keys.push(`sunvent.vent.level.${k}`);
    for (const k of ['wait', 'waitEnd', 'safety', 'safetyBack', 'pause', 'pauseEnd', 'cooling', 'config']) keys.push(`sunvent.vent.fact.kind.${k}`);
    for (const k of ['head', 'head.change', 'presence.home.var', 'presence.home.detector', 'presence.away.mode', 'presence.away.var', 'presence.unknown', 'room', 'delta', 'outMin', 'cooling.on', 'cooling.off', 'cooling.fixedOn', 'cooling.fixedOff', 'noForecast', 'night', 'day', 'location', 'rainHold', 'pending']) keys.push(`sunvent.vent.fact.${k}`);
    for (const k of ['top', 'bottom', 'allowed']) keys.push(`climate.sig.vent.${k}`);
    for (const k of ['decision', 'safety', 'restored', 'config', 'capped']) keys.push(`log.code.vent.${k}`);
    keys.push('sunvent.vent.pauseName', ...Object.keys({ name: 1, roomEntityId: 1, rainEntityId: 1, homeVarId: 1, presenceEntityId: 1, ...vv.VENT_DEFAULTS }).map((k) => `sunvent.vent.f.${k}`));
    for (const k of keys) {
      const p = { name: 'x', from: 'x', to: 'x', r: 1, o: 1, base: 1, limit: 1, k: 1, min: 1, max: 1, at: 'x', area: 'A', text: 'x', areas: 'A', changes: 'x', why: 'x' };
      const de = i18n.t('de', k, p);
      const en = i18n.t('en', k, p);
      assert.ok(de !== k && en !== k && de !== en, `${k}: de/en`);
      assert.ok(!/Entity|Release|Override/i.test(de + en), `${k}: forbidden word`);
      assert.ok(!/[{}]/.test(de + en), `${k}: placeholder left`);
    }
    // the probe is pure and has no dwell
    const p = vv.probeVent({ ...vv.VENT_DEFAULTS, id: 'v' }, { rIn: 29, rOut: 14, rain: false, presence: 'home', night: false, cooling: false });
    assert.deepStrictEqual([p.level, p.top, p.bottom, p.allowed, p.key], [3, 100, 100, true, 'bigHeat']);
    assert.strictEqual(vv.probeVent({ ...vv.VENT_DEFAULTS }, { rIn: 29, rOut: 14, rain: true, presence: 'home' }).key, 'rain');
    assert.strictEqual(vv.probeVent({ ...vv.VENT_DEFAULTS }, { rIn: 29, rOut: 14, presence: 'unknown' }).allowed, false);
    assert.strictEqual(vv.probeVent({ ...vv.VENT_DEFAULTS }, { rIn: 29, rOut: 14, presence: 'home', pause: true }).key, 'pause');
    assert.ok(vv.probeVent({ ...vv.VENT_DEFAULTS }, { rIn: 23, rOut: 14, presence: 'home', night: true, cooling: true }).level === 3);
    // curve extra
    const lg = new SvLog();
    lg.point('v', 1, 2, null, { r: 22.5, o: 14 });
    lg.point('s', 1, 2, 300);
    assert.deepStrictEqual(lg.curve.get('v'), [{ t: 1, stage: 2, beam: null, r: 22.5, o: 14 }]);
    assert.deepStrictEqual(lg.curve.get('s'), [{ t: 1, stage: 2, beam: 300 }], 'the sun point keeps its shape');
  }

  // ---------------------------------------------------------------- 8 Climate wiring: entities, attributes, publish
  {
    const w = mkVentWorld({ max24h: 22 }).setup({});
    w.step(at(6, 21, 12), { C: 20, O: 15 });
    const reg = w.registry;
    const ids = ['top', 'bottom', 'allowed'].map((f) => w.entity(f));
    assert.ok(ids.every(Boolean), 'three entities');
    const [top, bottom, allowed] = ids.map((i) => reg.get(i));
    assert.deepStrictEqual([top.capability, bottom.capability, allowed.capability], ['measurement', 'measurement', 'signal']);
    assert.deepStrictEqual([top.connector, top.room, top.unit], ['climate', 'Wintergarten', '%']);
    assert.deepStrictEqual([top.name, allowed.name], ['Lüftung Wintergarten: Fenster oben', 'Lüftung Wintergarten: erlaubt']);
    const arb = read('lib/core/arbiter.js');
    const CONTROLLABLE = /CONTROLLABLE = new Set\(\[([^\]]*)\]/.exec(arb)[1];
    assert.ok(!CONTROLLABLE.includes('measurement') && !CONTROLLABLE.includes('signal'), 'outputs are not controllable');
    assert.ok(ids.every((i) => reg.getState(i).available), 'always available');
    assert.deepStrictEqual(ids.map((i) => reg.getState(i).value), [0, 0, true]);
    // heat: 10 minutes of wait, then 100 % top
    for (let m = 0; m <= 12; m++) w.step(at(6, 21, 12, m), { C: 26.5, O: 15 });
    assert.deepStrictEqual(ids.map((i) => reg.getState(i).value), [100, 0, true]);
    // attributes stay put while live numbers move
    const ev = [];
    w.bus.on('state.changed', (e) => { if (ids.includes(e.entityId)) ev.push(e); });
    const a0 = JSON.stringify(reg.getState(ids[0]).attrs);
    for (let m = 13; m < 40; m++) w.step(at(6, 21, 12, m), { C: 26 + (m % 3) * 0.3, O: 15 + (m % 2) });
    assert.strictEqual(ev.length, 0, `no state.changed for live-number changes (${ev.length})`);
    assert.strictEqual(JSON.stringify(reg.getState(ids[0]).attrs), a0);
    const at0 = JSON.parse(a0);
    assert.deepStrictEqual([at0.why.key, at0.presence, at0.cooling, at0.night], ['heat', 'home', false, false]);
    const v = w.climate.sunventView().vent.items[0];
    assert.ok(typeof v.rIn === 'number' && typeof v.rOut === 'number' && v.whyText && v.explainText, 'live numbers and texts are in the API view');
    assert.deepStrictEqual(v.entityIds, { top: ids[0], bottom: ids[1], allowed: ids[2] });
    assert.strictEqual(v.pauseVarId, 'climate-pause-vent-v');
    assert.ok(w.climate.sunventView().vent.defaults.hotC === 25 && w.climate.sunventView().vent.settings.vents[0].id === 'v');
    // a change of level switches the attributes with the value
    w.step(at(6, 21, 12, 41), { C: 20, O: 15 });
    for (let m = 42; m <= 52; m++) w.step(at(6, 21, 12, m), { C: 20, O: 15 });
    assert.deepStrictEqual(ids.map((i) => reg.getState(i).value), [0, 0, true]);
    assert.strictEqual(reg.getState(ids[0]).attrs.why.key, 'roomOk');
  }

  // sun and ventilation in the same publish, watch / varWatch with zones
  {
    const w = mkVentWorld({ max24h: 22 }).setup({ rainEntityId: null, presenceEntityId: null });
    const id = w.ids();
    w.climate.saveSettings({ facades: [{ id: 'f', name: 'Sued', azimuthDeg: 180 }] });
    w.climate.saveVents({ vents: [{ id: 'v', name: 'Wintergarten', roomEntityId: id.room, homeVarId: 'home', rainEntityId: id.rain, presenceEntityId: id.motion }] });
    w.climate.saveSunvent({ areas: [{ id: 'a', name: 'Test', facadeId: 'f', roomEntityId: id.sp }] });
    w.step(at(6, 21, 12), { C: 20 });
    assert.ok(w.registry.idFor('climate', 'area:a', 0, 'stage') && w.registry.get(w.entity('top')).present, 'both present after one publish');
    const n = w.pubs.n;
    w.step(at(6, 21, 12, 1), { C: 20 });
    assert.strictEqual(w.pubs.n, n + 1, 'one publish per tick');
    assert.ok(w.registry.get(w.registry.idFor('climate', 'area:a', 0, 'stage')).present && w.registry.get(w.entity('top')).present, 'a full publish keeps both');
    assert.ok([id.room, id.rain, id.motion].every((i) => w.climate.watch.has(i)), 'ventilation ids are watched');
    assert.deepStrictEqual([...w.climate.varWatch], ['home']);
    // with a zone (zonesStep empties watch first) the ids are still there
    w.climate.arbiter = { getLease: () => null };
    w.climate.zoneApi().save({ ...w.climate.validateZone({ name: 'Zone', setpointEntityIds: [id.sp] }), id: 'z1' });
    w.step(at(6, 21, 12, 2), { C: 20 });
    assert.ok([id.room, id.rain, id.motion, id.sp].every((i) => w.climate.watch.has(i)), 'watch holds zone and ventilation ids after a tick with zones');
    assert.deepStrictEqual([...w.climate.varWatch], ['home']);
  }

  // start(): the home variable and the pause variable re-evaluate, others do not
  {
    const w = mkVentWorld({ max24h: 22 }).setup({});
    w.step(at(6, 21, 12), { C: 20 });
    w.climate.tick = () => {};
    let ticks = 0;
    w.climate.safeTick = () => { ticks++; };
    const timers = [];
    const real = global.setTimeout;
    global.setTimeout = (fn, ms) => { const t = real(fn, ms); timers.push(t); return t; };
    try {
      w.climate.start(); // loop timer + listeners
      const t0 = ticks;
      w.bus.emit('variable.changed', { id: 'unrelated', value: true });
      assert.strictEqual(w.climate.debounce, null, 'an unrelated variable does nothing');
      w.bus.emit('variable.changed', { id: 'home', value: false });
      assert.ok(w.climate.debounce, 'the home variable schedules a re-evaluation');
      clearTimeout(w.climate.debounce); w.climate.debounce = null;
      w.bus.emit('variable.changed', { id: 'climate-pause-vent-v', value: true });
      assert.ok(w.climate.debounce, 'the pause variable too');
      assert.strictEqual(ticks, t0);
    } finally { global.setTimeout = real; w.climate.stop(); timers.forEach(clearTimeout); }
  }

  // ---------------------------------------------------------------- 9 restart, save, delete, pause variable, not ready
  {
    const db = openDb(':memory:');
    const w = mkVentWorld({ db, max24h: 22 }).setup({});
    for (let m = 0; m <= 12; m++) w.step(at(6, 21, 12, m), { C: 27, O: 15 });
    assert.strictEqual(w.registry.getState(w.entity('top')).value, 100);
    const dec = w.logs.filter((l) => l.e && l.e.code === 'vent.decision');
    assert.strictEqual(dec.length, 1);
    assert.deepStrictEqual(Object.keys(dec[0].e.params), ['area', 'from', 'to', 'why', 'text']);
    assert.deepStrictEqual([dec[0].e.params.from, dec[0].e.params.to], [0, 2]);
    assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}/.test(dec[0].t) && !dec[0].t.includes(w.ids().room), 'no id in the log line');
    assert.strictEqual(getSetting(db, 'climate.sunvent.ventState', null).vents.v.level, 2);
    // saving does not reset
    w.climate.saveVents({ vents: [{ ...w.climate.vents().vents[0], hotC: 24 }] });
    assert.strictEqual(w.registry.getState(w.entity('top')).value, 100, 'saving keeps the level');
    assert.ok(w.logs.some((l) => l.e && l.e.code === 'vent.config'), 'a config line');
    // restart with the same DB, not ready: the stored state is published, nothing decided
    const w2 = mkVentWorld({ db, max24h: 22, notReady: true });
    w2.set({ C: 20, O: 15, max24h: 22 });
    w2.home(true);
    w2.climate.saveSettings({ inputs: { outdoorTemperature: w2.ids().out } });
    w2.clock.t = at(6, 21, 12, 30);
    w2.climate.tick();
    assert.strictEqual(w2.registry.getState(w2.entity('top')).value, 100, 'the stored level is published before ready');
    assert.strictEqual(w2.registry.getState(w2.entity('allowed')).value, true);
    assert.strictEqual(w2.logs.filter((l) => l.e && l.e.code === 'vent.decision').length, 0);
    assert.strictEqual(w2.logs.filter((l) => l.e && l.e.code === 'vent.restored').length, 1);
    w2.clock.t = at(6, 21, 12, 31);
    w2.climate.tick();
    assert.strictEqual(w2.registry.getState(w2.entity('top')).value, 100, 'still nothing decided (room 20 would close)');
    assert.strictEqual(w2.logs.filter((l) => l.e && l.e.code === 'vent.restored').length, 1, 'restored once');
    w2.climate.ready();
    assert.strictEqual(w2.logs.filter((l) => l.e && l.e.code === 'vent.decision').length, 0, 'ready: the closing wait only starts');
    assert.strictEqual(w2.registry.getState(w2.entity('top')).value, 100);
    for (let m = 32; m <= 43; m++) w2.step(at(6, 21, 12, m), { C: 20, O: 15 });
    assert.strictEqual(w2.registry.getState(w2.entity('top')).value, 0, 'after ready the decision runs');
    assert.strictEqual(w2.logs.filter((l) => l.e && l.e.code === 'vent.decision').length, 1);
    // pause variable: made once, renamed on a new name, kept when the area is deleted
    const pv = w.variables.get('climate-pause-vent-v');
    assert.deepStrictEqual([pv.type, pv.value], ['boolean', false]);
    assert.ok(/Wintergarten/.test(pv.name));
    const n0 = w.variables.list().length;
    w.climate.saveVents({ vents: [{ ...w.climate.vents().vents[0] }] });
    assert.strictEqual(w.variables.list().length, n0, 'not made twice');
    w.climate.saveVents({ vents: [{ ...w.climate.vents().vents[0], name: 'Wintergarten neu' }] });
    assert.ok(/Wintergarten neu/.test(w.variables.get('climate-pause-vent-v').name), 'renamed');
    assert.strictEqual(w.variables.list().length, n0);
    // delete: state, ring and curve are dropped, the variable stays
    assert.ok(w.climate.vtLog.ring.has('v') && w.climate.vtLog.curve.has('v'));
    w.climate.saveVents({ vents: [] });
    w.step(at(6, 21, 13), { C: 20 });
    assert.deepStrictEqual(getSetting(db, 'climate.sunvent.ventState', null).vents, {});
    assert.ok(!w.climate.vtLog.ring.has('v') && !w.climate.vtLog.curve.has('v') && !w.climate.vtRt.has('v'));
    assert.ok(w.variables.get('climate-pause-vent-v'), 'the pause variable is not deleted');
    assert.strictEqual(w.registry.idFor('climate', 'vent:v', 0, 'top') && w.registry.get(w.registry.idFor('climate', 'vent:v', 0, 'top')).present, false, 'entities are gone');
    // 400 writes nothing
    const dump = () => JSON.stringify([getSetting(db, 'climate.sunvent.vent', null), w.variables.list().length]);
    const b0 = dump();
    assert.throws(() => w.climate.saveVents({ vents: [{ name: 'X', roomEntityId: 'zz' }] }), (e) => e.path === 'vents[0].roomEntityId');
    assert.strictEqual(dump(), b0);
  }

  // ---------------------------------------------------------------- 10 nothing configured: nothing changes
  {
    const w = mkVentWorld({ max24h: 22 }).setup(null);
    w.step(at(6, 21, 12), { C: 20 });
    w.step(at(6, 21, 12, 1), { C: 25 });
    assert.ok(!w.registry.list().some((e) => /^vent:/.test(e.deviceId)), 'no entity');
    assert.strictEqual(getSetting(w.db, 'climate.sunvent.ventState', null), null, 'nothing stored');
    assert.strictEqual(w.variables.list().filter((v) => v.id.startsWith('climate-pause-vent-')).length, 0, 'no variable');
    assert.strictEqual(w.logs.length, 0, 'no log line');
    assert.deepStrictEqual(w.climate.sunventView().vent.items, []);
    assert.deepStrictEqual(w.climate.sunventView().vent.missing, ['room']);
    assert.strictEqual(w.climate.vtLog.ring.size + w.climate.vtLog.curve.size, 0);
  }

  // ---------------------------------------------------------------- 11 log lines: parameters, cap, safety
  {
    const w = mkVentWorld({ max24h: 22 }).setup({ openDwellMin: 0, closeDwellMin: 0 });
    // 60 flips between level 0 and 2 inside one day: 50 decision lines, one 'capped'
    for (let i = 0; i < 60; i++) {
      w.step(at(6, 21, 10, i * 2), { C: 27 });
      w.step(at(6, 21, 10, i * 2 + 1), { C: 20 });
    }
    const codes = w.logs.map((l) => l.e && l.e.code);
    assert.strictEqual(codes.filter((c) => c === 'vent.decision').length, 50);
    assert.strictEqual(codes.filter((c) => c === 'vent.capped').length, 1);
    assert.ok(w.logs.every((l) => !/climate-|[0-9a-f]{32}/.test(l.t)), 'no id pattern');
    const r = w.climate.vtLog.ring.get('v');
    assert.ok(r.length <= 200, 'ring cap');
    // safety line only on allowed true -> false, with text
    const w2 = mkVentWorld({ max24h: 22 }).setup({});
    const id = w2.ids();
    w2.climate.saveVents({ vents: [{ id: 'v', name: 'W', roomEntityId: id.room, homeVarId: 'home', rainEntityId: id.rain, openDwellMin: 0 }] });
    w2.step(at(6, 21, 12), { C: 27, rain: false });
    w2.step(at(6, 21, 12, 1), { C: 27, rain: false });
    assert.strictEqual(w2.logs.filter((l) => l.e && l.e.code === 'vent.safety').length, 0);
    w2.step(at(6, 21, 12, 2), { C: 27, rain: true });
    w2.step(at(6, 21, 12, 3), { C: 27, rain: true });
    const s = w2.logs.filter((l) => l.e && l.e.code === 'vent.safety');
    assert.strictEqual(s.length, 1, 'once on the switch');
    assert.deepStrictEqual(Object.keys(s[0].e.params), ['area', 'why', 'text']);
    assert.strictEqual(s[0].e.params.why, 'rain');
    assert.strictEqual(w2.registry.getState(w2.entity('top')).value, 0);
    assert.strictEqual(w2.registry.getState(w2.entity('allowed')).value, false);
    // rain detector unreachable -> closed at once; a never-set variable -> unknown -> closed
    w2.step(at(6, 21, 12, 4), { C: 27, rain: null });
    assert.strictEqual(w2.climate.sunventView().vent.items[0].key, 'rainUnknown');
    const w3 = mkVentWorld({ max24h: 22 }).setup({});
    w3.variables.save({ id: 'home', name: 'Jemand zuhause', type: 'boolean', value: '' });
    assert.strictEqual(w3.step(at(6, 21, 12), { C: 27 }).key, 'presenceUnknown', 'raw "" is unknown, not false');
    w3.variables.setValue('home', 'true');
    assert.strictEqual(w3.step(at(6, 21, 12, 1), { C: 27 }).allowed, true);
    w3.variables.setValue('home', 'false');
    assert.strictEqual(w3.step(at(6, 21, 12, 2), { C: 27 }).key, 'away');
    // a motion detector alone: motion = home, then the hold, then unknown
    const w4 = mkVentWorld({ max24h: 22 }).setup({});
    const i4 = w4.ids();
    w4.climate.saveVents({ vents: [{ id: 'v', name: 'W', roomEntityId: i4.room, presenceEntityId: i4.motion, presenceHoldMin: 30 }] });
    assert.strictEqual(w4.step(at(6, 21, 12), { C: 27, motion: true }).presence, 'home');
    assert.strictEqual(w4.step(at(6, 21, 12, 10), { C: 27, motion: false }).presence, 'home', 'within the hold');
    assert.strictEqual(w4.step(at(6, 21, 12, 45), { C: 27, motion: false }).presence, 'unknown', 'hold over');
    // climate mode away closes
    const w5 = mkVentWorld({ max24h: 22 }).setup({});
    w5.climate.saveSettings({ mode: 'away' });
    assert.strictEqual(w5.step(at(6, 21, 12), { C: 27 }).key, 'away');
  }

  // ---------------------------------------------------------------- 12 night with the real sun, stand-in location
  {
    const w = mkVentWorld({ max24h: 30 }).setup({ openDwellMin: 0, closeDwellMin: 0 });
    const night = (h, mi = 0) => w.step(at(6, 21, h, mi), { C: 24, O: 14, max24h: 30 });
    assert.strictEqual(night(2).key, 'nightCool', '21 June 02:00 is night');
    assert.strictEqual(night(2).level, 3);
    const day = night(12);
    assert.deepStrictEqual([day.key, day.level], ['roomOk', 0], 'day: the base is hotC (24 is below it)');
    assert.strictEqual(night(23).key, 'nightCool', 'after sunset');
    const wf = mkVentWorld({ max24h: 30, noLocation: true }).setup({ openDwellMin: 0, closeDwellMin: 0 });
    assert.strictEqual(wf.calendar.location().fallback, true, 'stand-in location');
    const v = wf.step(at(6, 21, 2), { C: 24, O: 14, max24h: 30 });
    assert.strictEqual(v.night, false, 'a stand-in location counts as day');
    assert.ok(wf.climate.sunventView().vent.missing.includes('location'));
    assert.ok(v.explainText.length > 0);
  }

  // ---------------------------------------------------------------- 13 day scenario: night cooling, rain 02:00, absence 09:00
  {
    const w = mkVentWorld({ max24h: 30 }).setup({});
    w.climate.saveVents({ vents: [{ ...w.climate.vents().vents[0], rainEntityId: w.ids().rain }] });
    const t = (h, mi, x) => w.step(at(6, 21, h, mi), { C: 27, O: 14, max24h: 30, rain: false, ...x });
    const top = () => w.registry.getState(w.entity('top')).value;
    const bottom = () => w.registry.getState(w.entity('bottom')).value;
    for (let m = 0; m <= 115; m += 5) t(Math.floor(m / 60), m % 60);
    assert.deepStrictEqual([top(), bottom()], [100, 100], 'night cooling opens up and down before 02:00');
    t(2, 0, { rain: true });
    assert.deepStrictEqual([top(), bottom(), w.registry.getState(w.entity('allowed')).value], [0, 0, false], 'rain closes at once');
    for (let m = 5; m <= 34; m += 1) t(2, m, { rain: false });
    assert.strictEqual(w.climate.sunventView().vent.items[0].key, 'rain', 'the rain hold runs (dry since 02:05, 30 min)');
    for (let m = 35; m <= 44; m += 1) t(2, m, { rain: false });
    assert.deepStrictEqual([top(), w.registry.getState(w.entity('allowed')).value], [0, true], 'allowed again but the open wait runs');
    t(2, 45, { rain: false });
    assert.deepStrictEqual([top(), bottom()], [100, 100], 'open again after the wait');
    for (let m = 20; m <= 59; m += 5) t(8, m, { rain: false });
    assert.deepStrictEqual([top(), bottom()], [100, 100]);
    w.variables.setValue('home', false);
    t(9, 0, { rain: false });
    assert.deepStrictEqual([top(), bottom(), w.registry.getState(w.entity('allowed')).value], [0, 0, false], 'absence closes at once');
    assert.strictEqual(w.climate.sunventView().vent.items[0].key, 'away');
    const kinds = w.climate.vtLog.ring.get('v').map((e) => e.kind);
    assert.ok(['decision', 'wait', 'safety', 'safetyBack'].every((k) => kinds.includes(k)), kinds.join());
    assert.ok(w.climate.vtLog.curve.get('v').length > 10 && w.climate.vtLog.curve.get('v')[0].r === 27, 'curve with room and outdoor');
  }

  // ---------------------------------------------------------------- 14 static
  {
    const src = read('lib/climate/sunventVent.js');
    for (const bad of [/arbiter/i, /command\(/, /warning\./, /\.send\(/, /storm/i, /frost/i, /require\('\.\.\/core\/(db|registry)/]) assert.ok(!bad.test(src), `sunventVent.js contains ${bad}`);
    const cs = read('lib/climate/climate.js');
    const part = cs.slice(cs.indexOf('  sunventStep('), cs.indexOf('  items() {'));
    assert.ok(part.includes('evaluateVent(') && !/stepVent\(|stepArea\(|decide\(/.test(part), 'the live path uses evaluateVent');
    assert.ok(cs.indexOf('this.ventStep(items') > cs.indexOf('this.sunventStep(items'), 'ventilation runs after the sun');
    assert.ok(/\.\.\.this\.sunItems, \.\.\.this\.ventItems\]/.test(cs), 'one publish');
    const text = read('lib/climate/sunventText.js');
    for (const bad of [/arbiter/i, /command\(/, /\.send\(/]) assert.ok(!bad.test(text), `sunventText.js contains ${bad}`);
    assert.ok(!/storm|frost/i.test(read('lib/climate/sunventVent.js')));
    assert.ok(/'climate-pause-'/.test(cs) && /varWatch\.has/.test(cs));
    assert.ok(Climate && typeof vv.evaluateVent === 'function');
  }

  console.log('sunvent-vent: ok');
})().catch((e) => { console.error(e); process.exit(1); });
