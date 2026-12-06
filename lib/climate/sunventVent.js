'use strict';

// Ventilation of the sun & ventilation page (docs/sunvent-vent-plan.md, docs/sunvent-spec.md section 17). PURE: no I/O, no
// device writes, no warner values. It only turns room and outdoor temperature, rain, presence and the pause switch into a
// level 0..3 plus an "allowed" flag per area; ordinary rules do the driving. Unlike the sun stage it CLOSES when in doubt.

const { latch, slugIds } = require('./sunvent');

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const MIN = 60000;
const EPS = 1e-9; // band edges count as inside (21 - 0.2 is not exactly 20.8)
const MAX_VENTS = 8;
const LEVELS = { top: [0, 50, 100, 100], bottom: [0, 0, 0, 100] }; // window position in % per level

const VENT_DEFAULTS = {
  presenceHoldMin: 30, hotC: 25, bigHeatC: 28, nightTargetC: 21, minOutdoorC: 12, deltaK: 2, coolMode: 'auto',
  coolForecastC: 26, rainHoldMin: 30, openDwellMin: 10, closeDwellMin: 10,
  // level -> window position in % (upper / lower windows). Main table = LEVELS; the mild table is used when mildWhen says so
  // ('season': every season but summer; 'forecast': the 24 h maximum is below coolForecastC; 'off': never).
  top1: 50, bottom1: 0, top2: 100, bottom2: 0, top3: 100, bottom3: 100,
  mildWhen: 'off', mildTop1: 50, mildBottom1: 0, mildTop2: 50, mildBottom2: 0, mildTop3: 100, mildBottom3: 50,
  bottomMinOutdoorC: 0, // 0 = off; below this outdoor temperature the lower windows stay shut (draught). New areas start with 16 (UI / new-area path)
};
const VENT_RANGES = {
  presenceHoldMin: [0, 240], hotC: [20, 35], bigHeatC: [20, 40], nightTargetC: [18, 28], minOutdoorC: [0, 25], deltaK: [0.5, 10],
  coolForecastC: [18, 40], rainHoldMin: [0, 240], openDwellMin: [0, 120], closeDwellMin: [0, 120], bottomMinOutdoorC: [0, 30],
};
const TOP_KEY = /^(mildT|t)op[123]$/;
const BOTTOM_KEY = /^(mildB|b)ottom[123]$/;
const OPTIONAL_ENTITY = { rainEntityId: ['rain'], presenceEntityId: ['presence', 'motion'] };

const bad = (path, msg) => Object.assign(new Error(`${path}: ${msg}`), { path });

// body {vents?: [...]} -> clean {vents}, or throws an Error with .path (the caller writes nothing then).
// ctx: {registry, variables|null}
function validateVents(b, { registry, variables }) {
  if (!isObj(b)) throw bad('', 'body must be an object');
  for (const k of Object.keys(b)) if (k !== 'vents') throw bad(k, 'unknown setting');
  const list = b.vents === undefined ? [] : b.vents;
  if (!Array.isArray(list) || list.length > MAX_VENTS) throw bad('vents', `must be a list of at most ${MAX_VENTS}`);
  let ids;
  try { ids = slugIds(list, 'vents', 'vent'); } catch (e) { throw Object.assign(e, { path: e.message.split(' ')[0] }); }
  const known = new Set(['id', 'name', 'roomEntityId', 'homeVarId', ...Object.keys(OPTIONAL_ENTITY), ...Object.keys(VENT_DEFAULTS)]);
  const seen = new Set();
  const vents = list.map((a, i) => {
    const p = `vents[${i}]`;
    if (!isObj(a)) throw bad(p, 'must be an object');
    for (const k of Object.keys(a)) if (!known.has(k)) throw bad(`${p}.${k}`, 'unknown setting');
    const id = ids[i];
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw bad(`${p}.id`, 'must be 1 to 32 letters, digits, - or _');
    if (seen.has(id)) throw bad(`${p}.id`, 'is a duplicate');
    seen.add(id);
    if (typeof a.name !== 'string' || !a.name.trim() || a.name.length > 80) throw bad(`${p}.name`, 'is required (80 characters at most)');
    const entity = (k, caps, required) => {
      const v = a[k];
      if (v === undefined || v === null || v === '') { if (required) throw bad(`${p}.${k}`, 'is required'); return null; }
      const e = typeof v === 'string' && registry.get(v);
      if (!e) throw bad(`${p}.${k}`, 'unknown entity');
      if (!caps.includes(e.capability)) throw bad(`${p}.${k}`, `must be an entity with capability ${caps.join(' or ')}`);
      return v;
    };
    const c = { id, name: a.name.trim(), roomEntityId: entity('roomEntityId', ['temperature'], true) };
    c.rainEntityId = entity('rainEntityId', OPTIONAL_ENTITY.rainEntityId);
    c.homeVarId = null;
    if (a.homeVarId !== undefined && a.homeVarId !== null && a.homeVarId !== '') {
      const v = typeof a.homeVarId === 'string' && variables ? variables.get(a.homeVarId) : null;
      if (!v) throw bad(`${p}.homeVarId`, 'unknown variable');
      if (v.type !== 'boolean') throw bad(`${p}.homeVarId`, 'must be a variable of type boolean');
      c.homeVarId = a.homeVarId;
    }
    c.presenceEntityId = entity('presenceEntityId', OPTIONAL_ENTITY.presenceEntityId);
    for (const [k, d] of Object.entries(VENT_DEFAULTS)) {
      const v = a[k] === undefined ? d : a[k];
      if (k === 'coolMode') {
        if (!['auto', 'on', 'off'].includes(v)) throw bad(`${p}.${k}`, 'must be auto, on or off');
      } else if (k === 'mildWhen') {
        if (!['off', 'season', 'forecast'].includes(v)) throw bad(`${p}.${k}`, 'must be off, season or forecast');
      } else if (TOP_KEY.test(k) || BOTTOM_KEY.test(k)) {
        const ok = TOP_KEY.test(k) ? [50, 100] : [0, 50, 100]; // upper windows never fully shut on an open level; lower ones 0, half or open
        if (!isNum(v) || !ok.includes(v)) throw bad(`${p}.${k}`, `must be ${ok.join(', ')}`);
      } else {
        const [lo, hi] = VENT_RANGES[k];
        if (!isNum(v) || v < lo || v > hi) throw bad(`${p}.${k}`, `must be a number from ${lo} to ${hi}`);
      }
      c[k] = v;
    }
    for (const pre of ['', 'mild']) {
      for (const w of ['top', 'bottom']) {
        const key = (n) => (pre ? `mild${w[0].toUpperCase()}${w.slice(1)}${n}` : `${w}${n}`);
        for (const n of [2, 3]) if (c[key(n)] < c[key(n - 1)]) throw bad(`${p}.${key(n)}`, `must not be below ${key(n - 1)}`); // a window never closes on a higher level
      }
    }
    if (c.bigHeatC < c.hotC + 1) throw bad(`${p}.bigHeatC`, 'must be at least hotC + 1');
    if (c.nightTargetC > c.hotC) throw bad(`${p}.nightTargetC`, 'must not exceed hotC');
    return c;
  });
  return { vents };
}

// window positions per level of the main (mild false) or the mild table: {top: [0, t1, t2, t3], bottom: [0, b1, b2, b3]}
function posOf(a, mild) {
  const g = (k) => a[k] ?? VENT_DEFAULTS[k];
  const col = (w) => [0, 1, 2, 3].map((n) => (n ? g(`${mild ? 'mild' + w[0].toUpperCase() + w.slice(1) : w}${n}`) : 0));
  return { top: col('top'), bottom: col('bottom') };
}
const tablesOf = (a) => [posOf(a, false), ...(a.mildWhen && a.mildWhen !== 'off' ? [posOf(a, true)] : [])];
const samePos = (p) => JSON.stringify(p) === JSON.stringify(LEVELS);

// --- presence ------------------------------------------------------------------------

// mode: climate mode; homeVar: true | false | null (no variable, or never set); det: true | false | null (no detector or not reachable)
// -> {state: 'home'|'away'|'unknown', src}. Unknown counts like away in the decision.
function presenceOf({ mode, homeVar, det }) {
  if (mode === 'away') return { state: 'away', src: 'mode' };
  if (homeVar === false) return { state: 'away', src: 'var' };
  if (homeVar === true) return { state: 'home', src: 'var' };
  if (det === true) return { state: 'home', src: 'detector' };
  return { state: 'unknown', src: null };
}

// st: registry state | null. Present now, or seen less than holdMs ago; not reachable -> null.
// ponytail: st.ts also jumps on attribute changes, so a battery update can extend the hold; a real "last motion" needs the detector's own timestamp
function detectorOf(st, now, holdMs) {
  if (!st || st.available === false) return null;
  const v = st.value;
  const present = v === true || (typeof v === 'string' && ['PRESENT', 'TRUE', '1'].includes(v.toUpperCase())) || (isNum(v) && v > 0);
  return present || (isNum(st.ts) && now - st.ts < holdMs);
}

// --- decision ------------------------------------------------------------------------

const newVentState = () => ({
  level: 0, allowed: false, cool: { on: false }, rain: { on: false }, delta: { on: false }, outOk: { on: false },
  w1: { on: false }, w2: { on: false }, w3: { on: false }, big: { on: false }, hot: { on: false }, mild: false, bOk: { on: false }, pend: null,
});

// the stored part (no in-memory dwell)
const persistVent = (st) => ({
  level: st.level, allowed: st.allowed, cool: { on: st.cool.on }, rain: { on: st.rain.on }, delta: { on: st.delta.on }, outOk: { on: st.outOk.on },
  w1: { on: st.w1.on }, w2: { on: st.w2.on }, w3: { on: st.w3.on }, big: { on: st.big.on }, hot: { on: st.hot.on }, mild: Boolean(st.mild), bOk: { on: st.bOk.on },
});

// Pure table, no dwell. f: {outOk, delta, w1, w2, w3, big, cool, night, cap?} -> {t, key}; cap = highest level whose lower windows are still shut
function targetOf(f) {
  if (!f.outOk) return { t: 0, key: 'outsideCold' };
  if (!f.delta) return { t: 0, key: 'outsideWarm' };
  if (!f.w1) return { t: 0, key: 'roomOk' };
  let t = f.w2 ? 2 : 1;
  if (t === 2 && (f.big || (f.cool && f.w3))) t = 3; // the lower windows only on big heat or active cooling
  if (isNum(f.cap) && t > f.cap) return { t: f.cap, key: 'draftCap' };
  return { t, key: f.night && f.cool ? 'nightCool' : t === 3 && f.big ? 'bigHeat' : 'heat' };
}

// One step of one area; mutates st.
// x: {now, rIn, rOut, rain (undefined = no detector, null = unknown, boolean), presence: {state, src}, pause, night, max24h, season?, mild?}
// -> {level, target, allowed, key, p, base, mild}
function stepVent(st, a, x) {
  const { now } = x;
  if (a.coolMode === 'on' || a.coolMode === 'off') st.cool = { on: a.coolMode === 'on' };
  else if (isNum(x.max24h)) st.cool = latch(st.cool, x.max24h >= a.coolForecastC - EPS, x.max24h <= a.coolForecastC - 1 + EPS, now); // no forecast: frozen
  if (a.mildWhen === 'forecast' && isNum(x.max24h)) st.hot = latch(st.hot, x.max24h >= a.coolForecastC - EPS, x.max24h <= a.coolForecastC - 1 + EPS, now); // no forecast: the last state
  const mild = typeof x.mild === 'boolean' ? x.mild : a.mildWhen === 'season' ? (x.season ? x.season !== 'summer' : false) : a.mildWhen === 'forecast' ? !st.hot.on : false;
  st.mild = mild;
  if (x.rain !== undefined) st.rain = latch(st.rain, x.rain !== false, x.rain === false, now, 0, a.rainHoldMin * MIN); // on at once, off after the hold
  const base = x.night && st.cool.on ? a.nightTargetC : a.hotC;
  const { rIn, rOut } = x;
  if (isNum(rIn) && isNum(rOut)) {
    const d = rIn - rOut;
    st.delta = latch(st.delta, d >= a.deltaK - EPS, d <= a.deltaK - 1 + EPS, now);
    st.outOk = latch(st.outOk, rOut >= a.minOutdoorC - EPS, rOut <= a.minOutdoorC - 1 + EPS, now);
    st.w1 = latch(st.w1, rIn >= base - EPS, rIn <= base - 0.5 + EPS, now);
    st.w2 = latch(st.w2, rIn >= base + 1 - EPS, rIn <= base + 0.5 + EPS, now);
    st.w3 = latch(st.w3, rIn >= base + 2 - EPS, rIn <= base + 1.5 + EPS, now);
    st.big = latch(st.big, rIn >= a.bigHeatC - EPS, rIn <= a.bigHeatC - 0.5 + EPS, now);
  }
  const X = a.bottomMinOutdoorC || 0;
  if (X > 0 && isNum(rOut)) st.bOk = latch(st.bOk, rOut >= X - EPS, rOut <= X - 1 + EPS, now); // the lower windows need it this warm
  const p = { r: isNum(rIn) ? rIn : null, o: isNum(rOut) ? rOut : null, base };
  const key = x.rain === null ? 'rainUnknown' : x.rain !== undefined && st.rain.on ? 'rain'
    : x.presence.state === 'away' ? 'away' : x.presence.state === 'unknown' ? 'presenceUnknown'
      : !isNum(rIn) ? 'noRoom' : !isNum(rOut) ? 'noOutdoor' : null;
  st.allowed = key === null;
  if (key) { st.level = 0; st.pend = null; return { level: 0, target: 0, allowed: false, key, p, base, mild }; } // safety: at once, no dwell
  if (x.pause) { st.pend = null; return { level: st.level, target: st.level, allowed: true, key: 'pause', p, base, mild }; } // the level is held
  const tg = targetOf({ outOk: st.outOk.on, delta: st.delta.on, w1: st.w1.on, w2: st.w2.on, w3: st.w3.on, big: st.big.on, cool: st.cool.on, night: x.night,
    cap: X > 0 && !st.bOk.on ? posOf(a, mild).bottom.lastIndexOf(0) : undefined });
  if (tg.t === st.level) st.pend = null;
  else {
    const up = tg.t > st.level;
    if (!st.pend || st.pend.up !== up) st.pend = { up, since: now };
    if (now - st.pend.since >= (up ? a.openDwellMin : a.closeDwellMin) * MIN) { st.level = tg.t; st.pend = null; } // the CURRENT target is taken
  }
  return { level: st.level, target: tg.t, allowed: true, key: tg.key, p, base, mild };
}

// what the area waits for. -> {to, atMs} | null
function pendingVent(st, a, r) {
  if (!st.pend || !r.allowed || r.key === 'pause') return null;
  return { to: r.target, atMs: st.pend.since + (st.pend.up ? a.openDwellMin : a.closeDwellMin) * MIN };
}

const r1 = (v) => Math.round(v * 10) / 10;

// Language-neutral reason {key, level, target, allowed, p, facts: [[code, params], ...]}, rendered by sunventText.renderVent
function explainVent({ r, x, st, a, pending }) {
  const facts = [];
  const f = (code, params) => facts.push([code, params]);
  if (x.presence.state !== 'unknown') f('presence', { state: x.presence.state, src: x.presence.src });
  else f('presence', { state: 'unknown', src: 'none' });
  if (isNum(x.rIn)) f('room', { r: r1(x.rIn), limit: r1(r.base) });
  if (isNum(x.rIn) && isNum(x.rOut)) f('delta', { o: r1(x.rOut), r: r1(x.rIn), k: a.deltaK });
  if (isNum(x.rOut)) f('outMin', { o: r1(x.rOut), min: a.minOutdoorC });
  f('cooling', { on: st.cool.on, mode: a.coolMode, ...(isNum(x.max24h) ? { max: r1(x.max24h) } : {}), limit: a.coolForecastC });
  if (a.coolMode === 'auto' && !isNum(x.max24h)) f('noForecast', {});
  f(x.night ? 'night' : 'day', {});
  if (x.fallback) f('location', {});
  if (x.rain === false && st.rain.on && st.rain.since !== null && st.rain.since !== undefined) f('rainHold', { atMs: st.rain.since + a.rainHoldMin * MIN });
  if (a.mildWhen && a.mildWhen !== 'off') f('table', { which: r.mild ? 'mild' : 'main', src: a.mildWhen });
  if (pending) f('pending', { to: pending.to, atMs: pending.atMs });
  const pos = posOf(a, r.mild); // only a table that differs from the built-in levels is named in the text
  return { key: r.key, level: r.level, target: r.target, allowed: r.allowed, p: r.p, facts, ...(samePos(pos) ? {} : { pos }) };
}

// Events only, never one entry per tick. j: per-area memory {level, allowed, wait, pause, cool, mild}; mutated.
// cur: {r, expl, pending, cool}. Saving ('config') and restart are made by the caller.
function journalVent(j, now, cur) {
  const { r, expl, pending } = cur;
  const out = [];
  const add = (kind, extra) => out.push({ at: now, kind, level: r.level, key: expl.key, p: expl.p, facts: expl.facts, ...(expl.pos ? { pos: expl.pos } : {}), ...extra });
  const paused = r.key === 'pause';
  const changed = r.level !== j.level;
  if (j.allowed !== null) {
    if (j.allowed && !r.allowed) add('safety');
    else if (!j.allowed && r.allowed) add('safetyBack');
  }
  if (changed) add('decision', { from: j.level, to: r.level });
  if (paused && !j.pause) add('pause');
  else if (!paused && j.pause) add('pauseEnd');
  if (pending && !j.wait) add('wait');
  else if (!pending && j.wait && !changed && r.allowed && !paused) add('waitEnd');
  if (j.cool !== undefined && j.cool !== cur.cool) add('cooling');
  if (j.mild !== undefined && j.mild !== r.mild) add('table'); // the other table: same level, other positions
  Object.assign(j, { level: r.level, allowed: r.allowed, wait: Boolean(pending), pause: paused, cool: cur.cool, mild: r.mild });
  return out;
}

// One step of one area for live, probe and simulation (pure but for rt, the area's memory).
// rt: {st, dec, j}; w: {now, rIn, rOut, rain, presence, pause, night, max24h, fallback, season?, mild?}
// -> {r, view, attrs, expl, entries}: view = the API numbers, attrs = the frozen entity attributes (change only at a level or allowed switch)
function evaluateVent(rt, a, w) {
  if (!rt.j) rt.j = { level: rt.st.level || 0, allowed: null, wait: false, pause: false, cool: undefined };
  const r = stepVent(rt.st, a, w);
  if (!rt.dec || rt.dec.level !== r.level || rt.dec.allowed !== r.allowed) {
    rt.dec = { level: r.level, allowed: r.allowed, why: { key: r.key, p: r.p }, presence: w.presence.state, cooling: rt.st.cool.on, night: Boolean(w.night) };
  }
  const attrs = { ...rt.dec };
  const pending = pendingVent(rt.st, a, r);
  const expl = explainVent({ r, x: w, st: rt.st, a, pending });
  const entries = journalVent(rt.j, w.now, { r, expl, pending, cool: rt.st.cool.on });
  const pos = posOf(a, r.mild);
  const view = {
    level: r.level, top: pos.top[r.level], bottom: pos.bottom[r.level], mild: r.mild, allowed: r.allowed, why: rt.dec.why, key: r.key,
    rIn: expl.p.r, rOut: expl.p.o, base: r.base, presence: w.presence.state, cooling: rt.st.cool.on, rain: w.rain === undefined ? null : rt.st.rain.on, night: Boolean(w.night), pause: Boolean(w.pause), pending,
  };
  return { r, view, attrs, expl, entries };
}

// Pure what-if for the page: no dwell, nothing stored. a: area with defaults;
// input: {rIn, rOut, rain: true|false|null|undefined, presence: 'home'|'away'|'unknown', pause, night, cooling, mild?} -> {level, top, bottom, allowed, key, expl}
function probeVent(a, input) {
  const a0 = { ...a, openDwellMin: 0, closeDwellMin: 0, rainHoldMin: 0, coolMode: input.cooling ? 'on' : 'off' };
  const st = newVentState();
  const presence = { state: input.presence || 'unknown', src: input.presence === 'home' ? 'var' : input.presence === 'away' ? 'var' : null };
  const x = { now: 0, rIn: input.rIn, rOut: input.rOut, rain: input.rain, presence, pause: Boolean(input.pause), night: Boolean(input.night), max24h: null, ...(typeof input.mild === 'boolean' ? { mild: input.mild } : {}) };
  const r = stepVent(st, a0, x);
  const expl = explainVent({ r, x, st, a: a0, pending: null });
  const pos = posOf(a0, r.mild);
  return { level: r.level, top: pos.top[r.level], bottom: pos.bottom[r.level], allowed: r.allowed, key: r.key, expl };
}

module.exports = {
  VENT_DEFAULTS, VENT_RANGES, MAX_VENTS, LEVELS, validateVents, presenceOf, detectorOf, newVentState, targetOf, stepVent, pendingVent, explainVent,
  journalVent, evaluateVent, persistVent, probeVent, posOf, tablesOf,
};
