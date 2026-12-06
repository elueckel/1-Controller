'use strict';

// Sun & ventilation decider (docs/sunvent-spec.md, phase 1a). PURE: no I/O, no device writes, no warner values.
// It only turns sun geometry, radiation, forecast and room temperatures into a stage 0..3 and a "use the sun"
// flag per area; ordinary rules do the driving. Called from Climate.tick() after the zones.

const astro = require('../core/astro');
const { HEAT_EXPECTED } = require('./signals');

const rad = Math.PI / 180;
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

const DEFAULTS = { warmDayC: 20, areas: [] };
const AREA_DEFAULTS = {
  temperatureEntityId: null, coolAboveC: 24, warmMarginK: 2, useSunMaxK: 3,
  closeAboveWm2: 200, openBelowWm2: 80, closeDwellMin: 5, openDwellMin: 20,
  leadMin: 45, cloudyPct: 80, glareGuard: false, glareMaxElevDeg: 25,
};
// [min, max] per numeric key
const RANGES = {
  warmDayC: [10, 30], coolAboveC: [15, 35], warmMarginK: [0, 10], useSunMaxK: [0, 10],
  closeAboveWm2: [0, 1500], openBelowWm2: [0, 1500], closeDwellMin: [0, 240], openDwellMin: [0, 240],
  leadMin: [0, 180], cloudyPct: [0, 100], glareMaxElevDeg: [5, 45],
};

// ids from names, shared with Climate.saveFacades: a given id is kept, a missing one is slugged from the name
// (umlauts transliterated, duplicates numbered). Returns the id list; throws like the facade editor always did.
function slugIds(list, label = 'facades', fallback = 'facade') {
  const used = new Set(list.filter((f) => isObj(f) && typeof f.id === 'string').map((f) => f.id));
  const MAP = { ä: 'ae', ö: 'oe', ü: 'ue', ß: 'ss', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue' };
  const slug = (name) => name.replace(/[äöüßÄÖÜ]/g, (c) => MAP[c]).replace(/[^A-Za-z0-9_-]/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '') || fallback;
  return list.map((f, i) => {
    if (!isObj(f)) throw new Error(`${label}[${i}] must be an object`);
    let id = f.id;
    if (id === undefined || id === null || id === '') {
      if (typeof f.name !== 'string' || !f.name.trim() || f.name.length > 80) throw new Error(`${label}[${i}].name is required (80 characters at most)`);
      const base = slug(f.name);
      id = base;
      for (let n = 2; used.has(id); n++) id = `${base.slice(0, 32 - String(n).length - 1).replace(/-+$/, '')}-${n}`;
      used.add(id);
    }
    return id;
  });
}

const bad = (path, msg) => Object.assign(new Error(`${path}: ${msg}`), { path });

// body {warmDayC?, areas?} -> clean full setting, or throws an Error with .path (nothing is written by the caller then).
// ctx: {facades: [{id}], registry}
function validateSunvent(b, { facades, registry }) {
  if (!isObj(b)) throw bad('', 'body must be an object');
  for (const k of Object.keys(b)) if (!(k in DEFAULTS)) throw bad(k, 'unknown setting');
  const out = { warmDayC: DEFAULTS.warmDayC, areas: [] };
  const num = (path, v, key) => {
    const [lo, hi] = RANGES[key];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw bad(path, `must be a number from ${lo} to ${hi}`);
    return v;
  };
  if (b.warmDayC !== undefined) out.warmDayC = num('warmDayC', b.warmDayC, 'warmDayC');
  if (b.areas !== undefined) {
    if (!Array.isArray(b.areas) || b.areas.length > 16) throw bad('areas', 'must be a list of at most 16');
    let ids;
    try { ids = slugIds(b.areas, 'areas', 'area'); } catch (e) { throw Object.assign(e, { path: e.message.split(' ')[0] }); }
    const seen = new Set();
    out.areas = b.areas.map((a, i) => {
      const p = `areas[${i}]`;
      if (!isObj(a)) throw bad(p, 'must be an object');
      for (const k of Object.keys(a)) if (!['id', 'name', 'facadeId', 'roomEntityId'].includes(k) && !(k in AREA_DEFAULTS)) throw bad(`${p}.${k}`, 'unknown setting');
      const id = ids[i];
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) throw bad(`${p}.id`, 'must be 1 to 32 letters, digits, - or _');
      if (seen.has(id)) throw bad(`${p}.id`, 'is a duplicate');
      seen.add(id);
      if (typeof a.name !== 'string' || !a.name.trim() || a.name.length > 80) throw bad(`${p}.name`, 'is required (80 characters at most)');
      if (typeof a.facadeId !== 'string' || !facades.some((f) => f.id === a.facadeId)) throw bad(`${p}.facadeId`, 'must be an existing house side');
      // ponytail: a tilted roof needs its own sun-vent model (incidence on the glass); refuse until then
      if (facades.some((f) => f.id === a.facadeId && f.slopeDeg < 90)) throw bad(`${p}.facadeId`, 'a roof cannot be used for sun protection yet');
      const room = typeof a.roomEntityId === 'string' && registry.get(a.roomEntityId);
      if (!room) throw bad(`${p}.roomEntityId`, 'is required and must be an existing entity');
      if (room.capability !== 'setpoint') throw bad(`${p}.roomEntityId`, 'must be an entity with capability setpoint');
      const c = { id, name: a.name.trim(), facadeId: a.facadeId, roomEntityId: a.roomEntityId };
      for (const [k, d] of Object.entries(AREA_DEFAULTS)) {
        const v = a[k] === undefined ? d : a[k];
        if (k === 'temperatureEntityId') {
          if (v !== null && v !== '') {
            const e = typeof v === 'string' && registry.get(v);
            if (!e) throw bad(`${p}.${k}`, 'unknown entity');
            if (e.capability !== 'temperature') throw bad(`${p}.${k}`, 'must be an entity with capability temperature');
            c[k] = v;
          } else c[k] = null;
        } else if (k === 'glareGuard') {
          if (typeof v !== 'boolean') throw bad(`${p}.${k}`, 'must be true or false');
          c[k] = v;
        } else c[k] = num(`${p}.${k}`, v, k);
      }
      if (c.openBelowWm2 > c.closeAboveWm2) throw bad(`${p}.openBelowWm2`, 'must not exceed closeAboveWm2');
      return c;
    });
  }
  return out;
}

// --- geometry ----------------------------------------------------------------------

const dAz = (az, facAz) => ((az - facAz + 540) % 360) - 180; // -180..180

// fixed 5 deg / 80 deg: the sun is up and can reach the wall
const geoOn = (elev, az, facAz) => elev >= 5 && Math.abs(dAz(az, facAz)) <= 80;

// pos(ms) -> {elevation, azimuth}
function geometry(now, pos, facAz, leadMin) {
  const p = pos(now);
  const on = geoOn(p.elevation, p.azimuth, facAz);
  let soon = false;
  let soonMin = null; // minutes until the sun reaches the wall (10-minute raster), for the explanation
  if (!on) for (let k = 10; k <= leadMin && !soon; k += 10) { const q = pos(now + k * 60000); soon = geoOn(q.elevation, q.azimuth, facAz); if (soon) soonMin = k; }
  return { elev: p.elevation, azim: p.azimuth, geoOn: on, soon, soonMin };
}

const posAt = (loc) => (ms) => astro.sunPosition(new Date(ms), loc.latitude, loc.longitude);

function dayOfYear({ year, month, day }) { return Math.round((Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 0)) / 86400000); }

// direct beam in W/m2 on a vertical wall, from global horizontal radiation (Erbs split)
function wallBeam(ghi, h, az, facAz, doy) {
  const d = dAz(az, facAz);
  if (ghi === null || ghi === undefined || h < 3 || Math.abs(d) >= 90) return 0;
  const s = Math.sin(h * rad);
  const g0 = 1361 * (1 + 0.033 * Math.cos(2 * Math.PI * doy / 365)) * s;
  const kt = Math.min(1, Math.max(0, ghi / g0));
  const df = astro.diffuseFraction(kt);
  return Math.round(Math.min(1000, ghi * (1 - df) / s) * Math.cos(h * rad) * Math.cos(d * rad));
}

// --- Lage (0 cool, 1 warm day, 2 hot day) -------------------------------------------

// x: {maxToday: number|null, heatExpected: boolean, summer: boolean, warmDay: latch state, warmDayC, now}
// -> {W, warmDay}. Without a forecast the calendar season is the fallback and never gives 2.
function lage(x) {
  let warmDay = x.warmDay || { on: false };
  if (x.maxToday === null || x.maxToday === undefined) return { W: x.summer ? 1 : 0, warmDay };
  warmDay = latch(warmDay, x.maxToday >= x.warmDayC, x.maxToday < x.warmDayC - 1, x.now);
  return { W: x.heatExpected === true ? 2 : warmDay.on ? 1 : 0, warmDay };
}

// --- latch -------------------------------------------------------------------------

// Two-sided latch with dwell: the switching condition must hold CONTINUOUSLY for ms (one opposing reading resets
// the wait). p {on, since}; since lives in memory only. -> new {on, since}
// at = when it last switched (memory only, for the explanation; persist() leaves it out)
function latch(p, onC, offC, now, onMs = 0, offMs = 0) {
  const on = Boolean(p && p.on);
  const keep = p && p.at !== undefined ? { at: p.at } : {};
  if (!(on ? offC : onC)) return { on, since: null, ...keep };
  const since = p && p.since !== null && p.since !== undefined ? p.since : now;
  if (now - since >= (on ? offMs : onMs)) return { on: !on, since: null, at: now };
  return { on, since, ...keep };
}

// --- decision ----------------------------------------------------------------------

// Pure table (docs/sunvent-spec.md section 5), no dwell, no ratchet.
// f: {ep, heat, cap, hot, warm, W, elev, glareGuard, glareMaxElevDeg} -> {t, useSun, key}
function decide(f) {
  if (!f.ep) return { t: 0, useSun: false, key: 'noSun' };
  let t;
  let key;
  let useSun = false;
  if (f.heat && !f.cap && f.W <= 1) { t = 0; useSun = true; key = 'useSun'; }
  else if (f.W === 0) { t = f.hot || f.cap ? 1 : 0; key = f.cap ? 'cap' : f.hot ? 'hot' : 'sunOk'; }
  else if (f.W === 1) { t = f.hot ? 3 : f.warm ? 2 : 1; key = f.hot ? 'hot' : f.warm ? 'warm' : 'mild'; }
  else { t = f.hot ? 3 : 2; key = f.hot ? 'hotDay' : 'proactive'; }
  if (f.glareGuard && f.W <= 1 && t === 0 && f.elev <= f.glareMaxElevDeg) { t = 1; key = 'glare'; }
  return { t, useSun, key };
}

const newState = () => ({ stage: 0, ep: { on: false }, heat: { on: false }, hot: { on: false }, warm: { on: false }, cap: { on: false } });
const MIN = 60000;
const EPS = 1e-9; // 21 - 0.2 is not exactly 20.8 in floating point; the band edges count as inside

// One step of one area; mutates st (the latch states, the ratchet).
// x: {now, ghi, fallback, hasFacade, facAz, elev, azim, geoOn, soon, doy, W, cloudPct, rHeat, rCool, S}
// -> {stage, useSun, available, key, p, beam, t}
function stepArea(st, a, x) {
  const p = { c: a.coolAboveC };
  if (!x.hasFacade) return { stage: st.stage || 0, useSun: Boolean(st.useSun), available: false, key: 'noFacade', p, beam: null };
  if (x.ghi === null || x.ghi === undefined || x.fallback) {
    p.cause = x.ghi === null || x.ghi === undefined ? 'radiation' : 'location';
    return { stage: st.stage || 0, useSun: Boolean(st.useSun), available: false, key: 'noData', p, beam: null };
  }
  const beam = wallBeam(x.ghi, x.elev, x.azim, x.facAz, x.doy);
  const W = x.W;
  const sOk = typeof x.S === 'number' && x.S >= 10;
  const cloudy = typeof x.cloudPct === 'number' && x.cloudPct >= a.cloudyPct;
  const proactive = W === 2 && (x.soon || x.geoOn) && !cloudy;
  st.ep = latch(st.ep, beam >= a.closeAboveWm2 || proactive, W === 2 ? !x.geoOn && !x.soon : beam <= a.openBelowWm2, x.now,
    proactive ? 0 : a.closeDwellMin * MIN, W === 2 ? 0 : a.openDwellMin * MIN);
  const rHeat = x.rHeat;
  const rCool = x.rCool;
  if (!sOk) st.heat = { on: false, since: null };
  else if (typeof rHeat === 'number') st.heat = latch(st.heat, rHeat <= x.S - 0.2 + EPS, rHeat >= x.S + 1.0 - EPS, x.now);
  if (typeof rCool === 'number') {
    const k = a.coolAboveC + a.useSunMaxK;
    st.cap = latch(st.cap, rCool >= k - EPS, rCool <= k - 0.5 + EPS, x.now);
    st.hot = latch(st.hot, rCool >= a.coolAboveC - EPS, rCool <= a.coolAboveC - 0.5 + EPS, x.now);
    const w = a.coolAboveC - a.warmMarginK;
    st.warm = latch(st.warm, rCool >= w - EPS, rCool <= w - 0.5 + EPS, x.now);
  }
  if (typeof rCool !== 'number' || typeof rHeat !== 'number') p.noRoom = true;
  const d = decide({ ep: st.ep.on, heat: st.heat.on, cap: st.cap.on, hot: st.hot.on, warm: st.warm.on, W, elev: x.elev, glareGuard: a.glareGuard, glareMaxElevDeg: a.glareMaxElevDeg });
  if (!st.ep.on) st.stage = 0;
  else st.stage = Math.max(st.stage || 0, d.t); // ratchet: inside an episode the stage only rises
  const useSun = d.useSun && st.stage <= d.t;
  st.useSun = useSun; // memory only: what an unavailable tick keeps publishing
  if (typeof rCool === 'number') p.r = rCool;
  if (sOk) p.s = x.S;
  return { stage: st.stage, useSun, available: true, key: d.key, p, beam, t: d.t }; // t = the table's target (the stage can be higher: ratchet)
}

// the part of the state that is stored (latches without the in-memory dwell)
const persist = (st) => ({ stage: st.stage, ep: { on: st.ep.on }, heat: { on: st.heat.on }, hot: { on: st.hot.on }, warm: { on: st.warm.on }, cap: { on: st.cap.on } });

// --- explanation, journal, shared step (docs/sunvent-explain-sim-spec.md section 2) -----------

const r1 = (v) => Math.round(v * 10) / 10;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// What the area waits for: a latch that has started counting. -> {to, atMs} | null
function pendingOf(st, a, W, geo) {
  if (st.ep.since === null || st.ep.since === undefined) return null;
  const ms = st.ep.on ? (W === 2 ? 0 : a.openDwellMin * MIN) : (W === 2 ? 0 : a.closeDwellMin * MIN);
  const to = st.ep.on ? 0 : decide({ ep: true, heat: st.heat.on, cap: st.cap.on, hot: st.hot.on, warm: st.warm.on, W, elev: geo.elev, glareGuard: a.glareGuard, glareMaxElevDeg: a.glareMaxElevDeg }).t;
  return { to, atMs: st.ep.since + ms };
}

// Language-neutral reason: {key, stage, target, p, facts: [[code, params], ...]}; rendered by sunventText.render.
// r: stepArea result; x: its input; st: latch state; lage: {W, maxToday, src}; pending: pendingOf(...) | null
function explain({ r, x, st, a, lage, pending }) {
  const stage = r.stage;
  const target = isNum(r.t) ? r.t : stage;
  const facts = [];
  const f = (code, params) => facts.push([code, params]);
  const out = { key: r.key, stage, target, p: r.p || {}, facts };
  if (!r.available) {
    f('data', { cause: r.key === 'noFacade' ? 'facade' : (r.p && r.p.cause) || 'radiation' });
    return out;
  }
  const beam = r.beam;
  const W = lage.W;
  const cloudy = isNum(x.cloudPct) && x.cloudPct >= a.cloudyPct;
  const sun = () => {
    if (W === 2 && beam < a.closeAboveWm2) { if (x.soon) f('soon', { inMin: x.soonMin }); return; } // the shade is ahead of the sun there
    const at = st.ep && st.ep.at;
    if (beam >= a.closeAboveWm2) f('sunAbove', { beam, close: a.closeAboveWm2, ...(st.ep.on && at != null ? { sinceMs: at } : {}) });
    else if (beam <= a.openBelowWm2) f('sunBelow', { beam, open: a.openBelowWm2, ...(!st.ep.on && at != null ? { sinceMs: at } : {}) });
    else f('sunBetween', { beam, open: a.openBelowWm2, close: a.closeAboveWm2 });
  };
  const lageF = () => f('lage', { w: W, max: isNum(lage.maxToday) ? r1(lage.maxToday) : null, src: lage.src });
  const room = (which, limit) => { if (isNum(x.rCool)) f('room', { r: r1(x.rCool), limit: r1(limit), which }); };
  switch (r.key) {
    case 'noSun':
      if (W === 2) {
        if (x.soon) f('soon', { inMin: x.soonMin });
        else if (!x.geoOn) f('geoOff', { elev: r1(x.elev), side: x.elev < 5 ? 'low' : 'away' });
        if ((x.soon || x.geoOn) && cloudy) f('cloud', { pct: Math.round(x.cloudPct), limit: a.cloudyPct });
      } else sun();
      break;
    case 'useSun': f('heat', { rh: r1(x.rHeat), s: r1(x.S) }); sun(); lageF(); break;
    case 'sunOk': sun(); room('mild', a.coolAboveC); lageF(); break;
    case 'glare': f('glare', { elev: r1(x.elev), limit: a.glareMaxElevDeg }); sun(); break;
    case 'cap': if (isNum(x.rCool)) f('cap', { r: r1(x.rCool), cap: r1(a.coolAboveC + a.useSunMaxK) }); sun(); lageF(); break;
    case 'mild': sun(); room('mild', a.coolAboveC - a.warmMarginK); lageF(); break;
    case 'warm': room('warm', a.coolAboveC - a.warmMarginK); sun(); lageF(); break;
    case 'hot': sun(); lageF(); break; // the sentence already names the room and its limit
    case 'hotDay': room('hot', a.coolAboveC); sun(); lageF(); break;
    case 'proactive': sun(); lageF(); break;
    default: break;
  }
  if (stage > target) f('ratchet', { target });
  if (st.ep.on && W <= 1 && isNum(x.S) && x.S < 10) f('noTarget', { s: r1(x.S) });
  if (r.p && r.p.noRoom) f('noRoom', {});
  if (pending) f('pending', { to: pending.to, atMs: pending.atMs });
  return out;
}

// Events only, never one entry per tick. j: per-area memory {stage, useSun, wait, hold, W, avail, room}; mutated.
// cur: {r, expl, pending, W}. Restart ('restore') and saving ('config') are made by the caller.
function journal(j, now, cur) {
  const { r, expl, pending, W } = cur;
  const out = [];
  const add = (kind, extra) => out.push({ at: now, kind, stage: r.stage, key: expl.key, p: expl.p, facts: expl.facts, ...extra });
  const changed = r.available && (r.stage !== j.stage || Boolean(r.useSun) !== j.useSun);
  if (!r.available && j.avail) add('data');
  else if (r.available && !j.avail) add('dataBack');
  if (changed) add('decision', { from: j.stage, to: r.stage });
  if (r.available) {
    if (pending && !j.wait) add('wait');
    else if (!pending && j.wait && !changed) add('waitEnd');
    const hold = r.stage > expl.target;
    if (hold && (!j.hold || j.holdTarget !== expl.target)) add('hold');
    const noRoom = Boolean(r.p && r.p.noRoom);
    if (noRoom && !j.noRoom) add('room');
    else if (!noRoom && j.noRoom) add('roomBack');
    if (W !== j.W && j.avail) add('lage');
    Object.assign(j, { stage: r.stage, useSun: Boolean(r.useSun), wait: Boolean(pending), hold, holdTarget: hold ? expl.target : null, noRoom });
  } else Object.assign(j, { wait: false, hold: false });
  j.W = W;
  j.avail = r.available;
  return out;
}

// One step of one area for live, probe and simulation (pure but for rt, the area's memory).
// rt: {st, dec, j}; w: {now, pos, doy, facAz|null, ghi, fallback, cloudPct, lage:{W, maxToday, src, season}, rHeat, rCool, S}
// -> {r, view, attrs, expl, entries}: view = the API numbers, attrs = the frozen entity attributes (change only at a decision)
function evaluateArea(rt, a, w) {
  const hasFacade = w.facAz !== null && w.facAz !== undefined;
  const usable = hasFacade && w.ghi !== null && w.fallback !== true;
  const W = w.lage.W;
  const geo = usable ? geometry(w.now, w.pos, w.facAz, a.leadMin) : { elev: 0, azim: 0, geoOn: false, soon: false, soonMin: null };
  const rHeat = isNum(w.rHeat) ? w.rHeat : null;
  const x = { now: w.now, ghi: w.ghi, fallback: w.fallback === true, hasFacade, facAz: hasFacade ? w.facAz : 0, ...geo, doy: w.doy, W, cloudPct: w.cloudPct, rHeat, rCool: w.rCool, S: w.S };
  if (!rt.j) rt.j = { stage: rt.st.stage || 0, useSun: Boolean(rt.st.useSun), wait: false, hold: false, W, avail: true, noRoom: false };
  const r = stepArea(rt.st, a, x);
  if (r.available && (!rt.dec || rt.dec.stage !== r.stage || rt.dec.useSun !== r.useSun)) {
    // frozen at the switch: why, p and the context attributes change only here, never with live numbers
    rt.dec = { stage: r.stage, useSun: r.useSun, why: { key: r.key, p: r.p }, lage: W, episode: rt.st.ep.on, sunOnWall: geo.geoOn };
  }
  const attrs = r.available ? { ...rt.dec } : { ...(rt.dec || {}), why: { key: r.key, p: {} } };
  const pending = r.available ? pendingOf(rt.st, a, W, geo) : null;
  const expl = explain({ r, x, st: rt.st, a, lage: w.lage, pending });
  const entries = journal(rt.j, w.now, { r, expl, pending, W });
  const view = { stage: rt.st.stage, available: r.available, useSun: Boolean(rt.st.useSun), why: attrs.why || { key: r.key, p: r.p }, beam: r.beam,
    elevDeg: usable ? r1(geo.elev) : null, azimDeg: usable ? r1(geo.azim) : null, rHeat, rCool: w.rCool, S: w.S, lage: W, cloudPct: w.cloudPct, pending };
  return { r, view, attrs, expl, entries };
}

// Pure what-if for the page: no dwell, no ratchet, nothing stored. a: area with defaults;
// i: {b: the validated request, doy, heatExpected: {maxC, hysteresisK}, warmDayC} -> {stage, useSun, why, lage, beam, episode, expl}
function probe(a, i) {
  const b = i.b;
  const num = (v) => (typeof v === 'number' ? v : null);
  const elev = num(b.elevDeg) ?? 30;
  const on = b.sunOnWall === true;
  const beam = num(b.beamWm2) ?? (num(b.ghiWm2) !== null && on ? wallBeam(b.ghiWm2, elev, 0, 0, i.doy) : 0);
  const mt = num(b.maxTodayC);
  const lg = lage({ maxToday: mt, heatExpected: mt !== null && HEAT_EXPECTED(i.heatExpected).holds(mt), summer: b.season === 'summer', warmDay: { on: false }, warmDayC: i.warmDayC, now: 0 });
  const cloudy = num(b.cloudPct) !== null && b.cloudPct >= a.cloudyPct;
  const proactive = lg.W === 2 && (b.soon === true || on) && !cloudy;
  const rHeat = num(b.R_heat);
  const rCool = num(b.R_cool) ?? rHeat;
  const S = num(b.S);
  const ge = (v, t) => v !== null && v >= t;
  const episode = proactive || beam >= a.closeAboveWm2;
  const f = { ep: episode, heat: S !== null && S >= 10 && rHeat !== null && rHeat <= S - 0.2, cap: ge(rCool, a.coolAboveC + a.useSunMaxK), hot: ge(rCool, a.coolAboveC), warm: ge(rCool, a.coolAboveC - a.warmMarginK),
    W: lg.W, elev, glareGuard: a.glareGuard, glareMaxElevDeg: a.glareMaxElevDeg };
  const d = decide(f);
  const p = { c: a.coolAboveC };
  if (rCool !== null) p.r = rCool;
  if (S !== null && S >= 10) p.s = S;
  if (rCool === null || rHeat === null) p.noRoom = true;
  const x = { elev, geoOn: on, soon: b.soon === true, soonMin: null, cloudPct: num(b.cloudPct), rHeat, rCool, S };
  const st = { stage: d.t, ep: { on: episode }, heat: { on: f.heat }, cap: { on: f.cap }, hot: { on: f.hot }, warm: { on: f.warm } };
  const expl = explain({ r: { stage: d.t, key: d.key, p, beam, t: d.t, available: true }, x, st, a, lage: { W: lg.W, maxToday: mt, src: mt !== null ? 'forecast' : 'calendar' }, pending: null });
  return { stage: d.t, useSun: d.useSun, why: d.key, lage: lg.W, beam, episode, expl };
}

module.exports = {
  DEFAULTS, AREA_DEFAULTS, RANGES, slugIds, validateSunvent, geoOn, geometry, posAt, dayOfYear, wallBeam, lage, latch, decide, newState, stepArea, persist,
  pendingOf, explain, journal, evaluateArea, probe,
};
