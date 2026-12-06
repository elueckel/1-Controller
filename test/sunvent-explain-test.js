'use strict';
// Sun & ventilation: shared core (docs/sunvent-explain-sim-spec.md, package P1): explain -> render texts, journal events,
// probe text, live path = evaluateArea (same stage series, same entries, same texts), static bans.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const i18n = require('../lib/core/i18n');
const astro = require('../lib/core/astro');
const sv = require('../lib/climate/sunvent');
const { render } = require('../lib/climate/sunventText');
const { mkWorld, TZ, MIN, LOC, clear, at, zonedMs } = require('./fixtures/sunvent-world');

const HE = { maxC: 26, hysteresisK: 1 };
const A = { ...sv.AREA_DEFAULTS, id: 'a', name: 'Test', facadeId: 'f', roomEntityId: 'x' };
const DOY = sv.dayOfYear({ year: 2026, month: 6, day: 21 });
const probe = (b, a = A) => sv.probe(a, { b, doy: DOY, heatExpected: HE, warmDayC: 20 });
const texts = (e) => ({ de: render(e, 'de', TZ), en: render(e, 'en', TZ) });
const noRest = (s, what) => assert.ok(s && !/[{}]/.test(s) && !/Entity|Release|Override/.test(s) && !/\bundefined\b|NaN/.test(s), `${what}: "${s}"`);

(async () => {
  // ---------------------------------------------------------------- every reason -> text with the deciding numbers and limits
  const cases = [
    ['noSun', { beamWm2: 10, R_heat: 21, R_cool: 21, S: 21, maxTodayC: 22 }, ['10', '80']],
    ['useSun', { beamWm2: 500, R_heat: 19, R_cool: 19, S: 21, maxTodayC: 10 }, ['19', '21', '500', '200']],
    ['sunOk', { beamWm2: 300, R_heat: 22, R_cool: 22, maxTodayC: 10 }, ['22', '24', '300']],
    ['glare', { beamWm2: 300, elevDeg: 10, R_heat: 22, R_cool: 22, maxTodayC: 10 }, ['10', '25', '300'], { glareGuard: true }],
    ['cap', { beamWm2: 300, R_heat: 28.4, R_cool: 28.4, maxTodayC: 10 }, ['28,4', '27']],
    ['mild', { beamWm2: 300, R_heat: 20, R_cool: 20, maxTodayC: 22 }, ['20', '22', '300']],
    ['warm', { beamWm2: 300, R_heat: 22.5, R_cool: 22.5, maxTodayC: 22 }, ['22,5', '22', '300']],
    ['hot', { beamWm2: 262, R_heat: 24.3, R_cool: 24.3, maxTodayC: 22 }, ['24,3', '24', '262', '22']],
    ['hotDay', { beamWm2: 300, R_heat: 25, R_cool: 25, maxTodayC: 30 }, ['25', '24', '300', '30']],
    ['proactive', { beamWm2: 0, soon: true, R_heat: 21, R_cool: 21, maxTodayC: 30 }, ['Vorlaufzeit', '30']],
  ];
  for (const [key, b, nums, over] of cases) {
    const p = probe(b, { ...A, ...(over || {}) });
    assert.strictEqual(p.why, key, `${key}: key`);
    assert.strictEqual(p.expl.key, key);
    const t = texts(p.expl);
    for (const n of nums) assert.ok(t.de.includes(n), `${key}: de has ${n}: ${t.de}`);
    noRest(t.de, `${key} de`); noRest(t.en, `${key} en`);
    assert.notStrictEqual(t.de, t.en, `${key}: de differs from en`);
    assert.ok(t.de.startsWith('Stufe '), t.de);
    assert.ok(/^Level /.test(t.en), t.en);
  }
  // not-reasons in lage 2: sun too low, clouds block the shade ahead of time
  {
    const low = probe({ beamWm2: 0, elevDeg: 2, R_heat: 21, R_cool: 21, maxTodayC: 30 });
    assert.strictEqual(low.why, 'noSun');
    assert.ok(/zu tief/.test(render(low.expl, 'de', TZ)) && render(low.expl, 'de', TZ).includes('2'), render(low.expl, 'de', TZ));
    const cl = probe({ beamWm2: 0, soon: true, cloudPct: 90, R_heat: 21, R_cool: 21, maxTodayC: 30 });
    assert.strictEqual(cl.why, 'noSun');
    const ct = render(cl.expl, 'de', TZ);
    assert.ok(ct.includes('90') && ct.includes('80'), ct);
  }
  // the spec example: hot room, sun above the closing limit since 11:05, hot day lage
  {
    const e = { kind: 'decision', from: 1, to: 3, stage: 3, key: 'hot', p: { c: 24, r: 24.3 }, facts: [['sunAbove', { beam: 262, close: 200, sinceMs: at(6, 21, 11, 5) }], ['lage', { w: 2, max: 31, src: 'forecast' }]] };
    assert.strictEqual(render(e, 'de', TZ), 'Stufe 1 → 3 (voll): Der Raum ist zu warm (24,3 °C, Grenze 24 °C): voller Schutz. Sonne an der Wand 262 W/m² über Schließgrenze 200 (seit 11:05); Lage heißer Tag (Höchstwert heute 31 °C).');
    noRest(render(e, 'en', TZ), 'example en');
  }
  // render never throws
  for (const bad of [null, undefined, 5, {}, { key: 'zzz', facts: 7 }, { key: 'hot', facts: [['nope', null]] }, { key: 'hot', stage: 'x', facts: [['lage', {}]] }]) assert.strictEqual(typeof render(bad, 'de', TZ), 'string');
  assert.strictEqual(render(null, 'de', TZ), '');

  // ---------------------------------------------------------------- wait, ratchet, data loss, no room (pure evaluateArea)
  {
    const pos = sv.posAt(LOC);
    const rt = { st: sv.newState(), dec: null, lastStage: 0 };
    const lage = { W: 1, maxToday: 22, src: 'forecast' };
    const step = (ms, o = {}) => {
      const p = astro.sunPosition(new Date(ms), LOC.latitude, LOC.longitude);
      return sv.evaluateArea(rt, A, { now: ms, pos, doy: DOY, facAz: 180, ghi: clear(p.elevation), fallback: false, cloudPct: 20, lage, rHeat: 21, rCool: 21, S: 21, ...o });
    };
    const t0 = at(6, 21, 12);
    let ev = step(t0 - 60 * MIN, { ghi: 0 });
    assert.strictEqual(ev.r.stage, 0);
    ev = step(t0, { rHeat: 20.9, rCool: 20.9 });
    assert.ok(ev.expl.facts.some(([c]) => c === 'pending'), 'wait starts');
    assert.deepStrictEqual(ev.entries.map((e) => e.kind), ['wait']);
    const tx = render({ ...ev.entries[0] }, 'de', TZ);
    assert.ok(/wechselt um 12:05 auf Stufe 1/.test(tx) || /wechselt um 12:05 auf Stufe/.test(tx), tx);
    assert.ok(/changes to level \d at 12:05/.test(render(ev.entries[0], 'en', TZ)));
    // opposing reading resets the wait: a quiet tick, then waitEnd
    ev = step(t0 + 2 * MIN, { ghi: 0 });
    assert.deepStrictEqual(ev.entries.map((e) => e.kind), ['waitEnd']);
    ev = step(t0 + 3 * MIN, { ghi: 0 });
    assert.deepStrictEqual(ev.entries, [], 'quiet ticks produce no entries');
    // episode on, then the room gets hot: stage 3; the room cools: the ratchet holds
    step(t0 + 10 * MIN); ev = step(t0 + 16 * MIN);
    assert.strictEqual(rt.st.ep.on, true);
    ev = step(t0 + 17 * MIN, { rHeat: 25, rCool: 25 });
    assert.strictEqual(ev.r.stage, 3);
    assert.ok(ev.entries.some((e) => e.kind === 'decision' && e.to === 3));
    ev = step(t0 + 18 * MIN, { rHeat: 20, rCool: 20 });
    assert.strictEqual(ev.r.stage, 3, 'ratchet');
    assert.ok(ev.expl.target < 3 && ev.expl.facts.some(([c]) => c === 'ratchet'));
    assert.ok(ev.entries.some((e) => e.kind === 'hold'));
    const rtx = texts(ev.expl);
    assert.ok(/Ziel wäre Stufe/.test(rtx.de) && /target would be level/.test(rtx.en), `${rtx.de} | ${rtx.en}`);
    ev = step(t0 + 19 * MIN, { rHeat: 20, rCool: 20 });
    assert.deepStrictEqual(ev.entries, [], 'holding is not repeated');
    // radiation gone: data, then back
    ev = step(t0 + 20 * MIN, { ghi: null });
    assert.strictEqual(ev.r.available, false);
    assert.deepStrictEqual(ev.entries.map((e) => e.kind), ['data']);
    const dt = texts(ev.expl);
    assert.ok(/Einstrahlung/.test(dt.de) && /radiation/.test(dt.en), `${dt.de} | ${dt.en}`);
    ev = step(t0 + 21 * MIN, { fallback: true });
    assert.ok(/Standort/.test(render(ev.expl, 'de', TZ)), 'location cause');
    assert.deepStrictEqual(ev.entries, [], 'still no data: no second entry');
    ev = step(t0 + 22 * MIN, { rHeat: 20, rCool: 20 });
    assert.ok(ev.entries.some((e) => e.kind === 'dataBack'));
    // no room value
    ev = step(t0 + 23 * MIN, { rHeat: null, rCool: null });
    assert.ok(ev.entries.some((e) => e.kind === 'room') && ev.expl.facts.some(([c]) => c === 'noRoom'));
    assert.ok(/Raumtemperatur fehlt/.test(render(ev.expl, 'de', TZ)) && /Room temperature is missing/.test(render(ev.expl, 'en', TZ)));
    ev = step(t0 + 24 * MIN, { rHeat: 20, rCool: 20 });
    assert.ok(ev.entries.some((e) => e.kind === 'roomBack'));
    for (const e of [ev, step(t0 + 25 * MIN, { rHeat: null, rCool: null })]) for (const x of e.entries) { noRest(render(x, 'de', TZ), x.kind); noRest(render(x, 'en', TZ), x.kind); }
    // lage change is an entry
    ev = step(t0 + 26 * MIN, { rHeat: 20, rCool: 20, lage: { W: 2, maxToday: 30, src: 'forecast' } });
    assert.ok(ev.entries.some((e) => e.kind === 'lage'));
    // no facade
    const rt2 = { st: sv.newState(), dec: null, lastStage: 0 };
    const nf = sv.evaluateArea(rt2, A, { now: t0, pos, doy: DOY, facAz: null, ghi: 300, fallback: false, cloudPct: null, lage, rHeat: 21, rCool: 21, S: 21 });
    assert.strictEqual(nf.r.key, 'noFacade');
    assert.ok(/Hausseite/.test(render(nf.expl, 'de', TZ)));
  }

  // ---------------------------------------------------------------- probe: old fields stay, text = render(explain(...))
  {
    const w = mkWorld({ max: 22 }).setup();
    const b = { beamWm2: 500, R_heat: 19, R_cool: 19, S: 21, maxTodayC: 10 };
    const r = w.climate.sunventTest({ ...b, area: 'a' });
    assert.deepStrictEqual(Object.keys(r).sort(), ['beam', 'episode', 'lage', 'stage', 'text', 'useSun', 'why']);
    assert.deepStrictEqual([r.stage, r.useSun, r.why, r.lage, r.beam, r.episode], [0, true, 'useSun', 0, 500, true]);
    const p = sv.probe({ ...sv.AREA_DEFAULTS, ...w.climate.sunvent().areas[0] }, { b: { ...b, area: 'a' }, doy: sv.dayOfYear(require('../lib/core/astro').localDate(new Date(w.clock.t), TZ)), heatExpected: w.climate.settings().heatExpected, warmDayC: 20 });
    assert.strictEqual(r.text, render(p.expl, i18n.household(), TZ));
    assert.ok(r.text.includes('19') && r.text.includes('500'), r.text);
  }

  // ---------------------------------------------------------------- live = evaluateArea over scripted days (1-minute steps)
  const strip = ({ area, ...e }) => e;
  const runDay = (name, o, script) => {
    const w = mkWorld({ max: o.max }).setup({}, o.facAz);
    const pos = sv.posAt(LOC);
    const rt = { st: sv.newState(), dec: null, lastStage: 0 };
    const kinds = new Set();
    const stages = [];
    const liveStages = [];
    for (let mm = 240; mm < 21 * 60; mm++) {
      const ms = zonedMs({ year: 2026, month: 6, day: 21 }, mm, TZ);
      const p = astro.sunPosition(new Date(ms), LOC.latitude, LOC.longitude);
      const s = script(mm, clear(p.elevation));
      const view = w.step(ms, { ghi: s.ghi, T: s.T, C: s.T, cloud: s.cloud });
      const live = w.climate.svEntries.map(strip);
      const ev = sv.evaluateArea(rt, { ...sv.AREA_DEFAULTS, ...w.climate.sunvent().areas[0] }, { now: ms, pos, doy: DOY, facAz: o.facAz, ghi: s.ghi, fallback: false, cloudPct: s.cloud, lage: { W: view.lage, maxToday: o.max, src: 'forecast' }, rHeat: s.T, rCool: s.T, S: 21 });
      const tag = `${name} ${mm}`;
      assert.deepStrictEqual([view.stage, view.useSun, view.available], [ev.r.stage, Boolean(ev.r.useSun), ev.r.available], `${tag}: series`);
      assert.deepStrictEqual(live, ev.entries, `${tag}: entries`);
      for (const e of live) { kinds.add(e.kind); for (const l of ['de', 'en']) assert.strictEqual(render(e, l, TZ), render(ev.entries[live.indexOf(e)], l, TZ)); }
      assert.strictEqual(view.explainText, render(ev.expl, i18n.household(), TZ), `${tag}: explainText`);
      assert.ok(view.whyText && !/[{}]/.test(view.explainText), `${tag}: texts`);
      stages.push(ev.r.stage); liveStages.push(view.stage);
    }
    assert.deepStrictEqual(stages, liveStages);
    return { kinds, stages };
  };
  {
    // south, forecast 22 (lage 1): cloud gaps, outage 11:30-13:00, hot room that cools (ratchet)
    const A1 = runDay('south', { max: 22, facAz: 180 }, (mm, g) => ({
      ghi: mm >= 690 && mm < 780 ? null : (mm >= 670 && mm < 685) || (mm >= 820 && mm < 845) ? g * 0.2 : g,
      T: mm < 600 ? 21 : mm < 810 ? 21 + (mm - 600) * 4.6 / 210 : mm < 990 ? 25.6 - (mm - 810) * 5.6 / 180 : 20,
      cloud: 30,
    }));
    for (const k of ['decision', 'wait', 'data', 'dataBack', 'hold']) assert.ok(A1.kinds.has(k), `south day has ${k}: ${[...A1.kinds]}`);
    assert.ok(new Set(A1.stages).size >= 3, `stages ${[...new Set(A1.stages)]}`);
    // west, forecast 29 (lage 2, proactive), clouds around one start
    const B = runDay('west', { max: 29, facAz: 270 }, (mm, g) => ({ ghi: g, T: 22, cloud: mm >= 780 && mm < 800 ? 90 : 20 }));
    assert.ok(B.kinds.has('decision') && B.stages.includes(2), `west day: ${[...B.kinds]} ${[...new Set(B.stages)]}`);
  }

  // ---------------------------------------------------------------- static bans
  {
    const dir = path.join(__dirname, '../lib/climate');
    for (const f of ['sunvent.js', 'sunventText.js']) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const bad of [/arbiter/i, /command\(/, /warning\./, /\.send\(/]) assert.ok(!bad.test(src), `${f} contains ${bad}`);
    }
    const cs = fs.readFileSync(path.join(dir, 'climate.js'), 'utf8');
    const part = cs.slice(cs.indexOf('  sunventStep('), cs.indexOf('  items() {'));
    assert.ok(part.includes('evaluateArea(') && !/stepArea\(|decide\(/.test(part), 'the live path uses evaluateArea');
    assert.ok(/HEAT_EXPECTED\(/.test(cs), 'heatExpected edges come from signals');
  }

  // ---------------------------------------------------------------- catalogue: both languages, different, no stray words
  {
    const w = fs.readFileSync(path.join(__dirname, '../lib/web/app/i18n-de.mjs'), 'utf8');
    const keys = [...w.matchAll(/"(sunvent\.fact\.[^"]+)"/g)].map((m) => m[1]);
    assert.ok(keys.length >= 40, `${keys.length} fact keys`);
    for (const k of keys) {
      const p = { stage: 1, name: 'x', from: 1, to: 2, beam: 1, close: 1, open: 1, since: 'x', elev: 1, inMin: 1, pct: 1, limit: 1, r: 1, rh: 1, s: 1, cap: 1, max: 1, target: 1, at: 'x' };
      const de = i18n.t('de', k, p);
      const en = i18n.t('en', k, p);
      assert.ok(de !== k && en !== k && de !== en, `${k}: de/en`);
      assert.ok(!/Entity|Release|Override/i.test(de + en), `${k}: forbidden word`);
      assert.ok(!/[{}]/.test(de + en), `${k}: placeholder left`);
    }
  }

  console.log('sunvent-explain: ok');
})().catch((e) => { console.error(e); process.exit(1); });
