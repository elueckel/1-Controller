'use strict';

// Day simulator of the sun areas and the ventilation areas (docs/sunvent-explain-sim-spec.md section 4, docs/sunvent-spec.md 'Simulation').
// STATELESS: it reads copies of the configuration and the house sides, the location, the season settings and the heat-expected
// thresholds, runs fresh state objects through the same evaluateArea as the live path and returns numbers and texts. It stores
// nothing, publishes nothing and never touches a device. Only the cutting into chunks (one await per area) is asynchronous.

const astro = require('../core/astro');
const { zonedMs } = require('../core/time');
const { seasonOf } = require('../core/calendar');
const sunvent = require('./sunvent');
const sunventText = require('./sunventText');
const sunventVent = require('./sunventVent');
const { HEAT_EXPECTED } = require('./signals');
const engine = require('../rules/engine');
const i18n = require('../core/i18n');

const MAX_STEPS = 600; // per area
const MAX_WORK = 3000; // areas x steps
const BUDGET_MS = 3000;
const STEPS = [1, 2, 3, 5, 10];
const D = [1, 0.55, 0.3, 0.1]; // share of the sun that still reaches the room per stage (rough assumption)
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (path, msg) => Object.assign(new Error(`${path}: ${msg}`), { path });

// k = clear-sky factor, cloud %, max = forecast maximum of the day, gaps = 15 min sun / 25 min x0.25, outage = [from, to) minute without a radiation value
const SCENARIOS = {
  summerHot: { k: 0.95, cloud: 10, max: 31 },
  cloudyGaps: { k: 1, cloud: 65, max: 24, gaps: true },
  springMild: { k: 0.9, cloud: 30, max: 21, startC: 19.8 },
  winterClear: { k: 0.9, cloud: 10, max: 3 },
  autumnLowSun: { k: 0.9, cloud: 40, max: 17 },
  outageNoon: { k: 0.95, cloud: 10, max: 31, outage: [11 * 60 + 30, 13 * 60] },
};

// Haurwitz clear sky, W/m2 on the horizontal
const clearSky = (elev) => { const s = Math.sin(elev * Math.PI / 180); return elev > 0 ? 1098 * s * Math.exp(-0.057 / s) : 0; };

// the template's values at one instant: {ghi|null, cloud, maxToday}
function templateAt(name, elev, localMin) {
  const sc = SCENARIOS[name];
  let ghi = clearSky(elev) * sc.k;
  if (sc.gaps && localMin % 40 >= 15) ghi *= 0.25;
  if (sc.outage && localMin >= sc.outage[0] && localMin < sc.outage[1]) ghi = null;
  return { ghi: ghi === null ? null : Math.round(ghi * 10) / 10, cloud: sc.cloud, maxToday: sc.max };
}

// points [[minute, value|null]] sorted; linear, null = no value until the next point, before/after the ends the end value counts
function interpolate(pts, min) {
  const n = pts.length;
  if (min <= pts[0][0]) return pts[0][1];
  for (let i = 0; i < n - 1; i++) {
    if (min < pts[i + 1][0]) {
      const [m0, v0] = pts[i];
      const [m1, v1] = pts[i + 1];
      if (v0 === null) return null;
      if (v1 === null) return v0;
      return v0 + (v1 - v0) * (min - m0) / (m1 - m0);
    }
  }
  return pts[n - 1][1];
}

const hm = (s, allow24) => {
  if (allow24 && s === '24:00') return 1440;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

function parsePoints(raw, base, [lo, hi]) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.length > 48) throw bad(base, 'must be a list of at most 48 points');
  let prev = -1;
  return raw.map((p, i) => {
    const path = `${base}[${i}]`;
    if (!Array.isArray(p) || p.length !== 2) throw bad(path, 'must be [HH:MM, number or null]');
    const m = typeof p[0] === 'string' ? hm(p[0], false) : null;
    if (m === null) throw bad(path, 'time must be HH:MM');
    if (m <= prev) throw bad(path, 'times must be rising');
    prev = m;
    if (p[1] !== null && (!isNum(p[1]) || p[1] < lo || p[1] > hi)) throw bad(path, `value must be null or a number from ${lo} to ${hi}`);
    return [m, p[1]];
  });
}

// date, from, to, stepMin -> the window of the run (shared by the sun and the ventilation); throws an Error with .path (400)
function parseWindow(b, ctx) {
  const dm = typeof b.date === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(b.date);
  const date = dm && { year: Number(dm[1]), month: Number(dm[2]), day: Number(dm[3]) };
  if (!date || date.year < 2000 || date.year > 2100 || new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDate() !== date.day || date.month > 12 || date.month < 1) throw bad('date', 'must be a date YYYY-MM-DD from 2000 to 2100');
  const fromMin = b.from === undefined ? 0 : typeof b.from === 'string' ? hm(b.from, false) : null;
  if (fromMin === null) throw bad('from', 'must be HH:MM');
  const toMin = b.to === undefined ? 1440 : typeof b.to === 'string' ? hm(b.to, true) : null;
  if (toMin === null) throw bad('to', 'must be HH:MM or 24:00');
  if (toMin <= fromMin) throw bad('to', 'must be later than from');
  const stepMin = b.stepMin === undefined ? 5 : b.stepMin;
  if (!STEPS.includes(stepMin)) throw bad('stepMin', `must be one of ${STEPS.join(', ')}`);
  const tz = ctx.loc.timeZoneId || 'UTC';
  const startMs = zonedMs(date, fromMin, tz);
  const endMs = zonedMs(date, toMin, tz); // the 23 and 25 hour days come out right here
  const steps = Math.ceil((endMs - startMs) / (stepMin * 60000));
  if (steps < 1) throw bad('to', 'must be at least one step after from');
  if (steps > MAX_STEPS) throw bad('stepMin', `at most ${MAX_STEPS} steps per area (use a larger step or a shorter window)`);
  return { date, tz, startMs, stepMin, steps };
}

// body -> plan; throws an Error with .path (400). ctx: {cfg, facades, registry, loc, seasons, heatExpected, lang}
function parse(b, ctx) {
  if (!isObj(b)) throw bad('', 'body must be an object');
  const KEYS = ['date', 'from', 'to', 'stepMin', 'areaIds', 'area', 'warmDayC', 'scenario', 'points', 'room', 'rules', 'shutterStartPct'];
  for (const k of Object.keys(b)) if (!KEYS.includes(k)) throw bad(k, 'unknown field');
  const { date, tz, startMs, stepMin, steps } = parseWindow(b, ctx);

  let areas;
  if (b.area !== undefined && b.areaIds !== undefined) throw bad('area', 'give either areaIds or area, not both');
  if (b.area !== undefined) {
    try { areas = [{ ...sunvent.AREA_DEFAULTS, ...sunvent.validateSunvent({ areas: [b.area] }, { facades: ctx.facades, registry: ctx.registry }).areas[0] }]; } catch (e) {
      const path = String(e.path || '').replace(/^areas\[0\]/, 'area').replace(/^areas$/, 'area') || 'area';
      throw Object.assign(new Error(e.message.replace(/^areas\[0\]/, 'area')), { path });
    }
  } else if (b.areaIds !== undefined) {
    if (!Array.isArray(b.areaIds) || !b.areaIds.length || b.areaIds.length > 16) throw bad('areaIds', 'must be a list of 1 to 16 area ids');
    areas = b.areaIds.map((id, i) => {
      const a = typeof id === 'string' && ctx.cfg.areas.find((x) => x.id === id);
      if (!a) throw bad(`areaIds[${i}]`, 'unknown area');
      return a;
    });
    if (new Set(b.areaIds).size !== b.areaIds.length) throw bad('areaIds', 'has a duplicate');
  } else {
    areas = ctx.cfg.areas;
    if (!areas.length) throw bad('areaIds', 'there is no area to simulate');
  }
  if (areas.length * steps > MAX_WORK) throw bad('areaIds', `areas x steps must not exceed ${MAX_WORK} (fewer areas or a larger step)`);

  const warmDayC = b.warmDayC === undefined ? ctx.cfg.warmDayC : b.warmDayC;
  if (!isNum(warmDayC) || warmDayC < 10 || warmDayC > 30) throw bad('warmDayC', 'must be a number from 10 to 30');
  const scenario = b.scenario === undefined ? null : b.scenario;
  if (scenario !== null && !Object.prototype.hasOwnProperty.call(SCENARIOS, scenario)) throw bad('scenario', `must be null or one of ${Object.keys(SCENARIOS).join(', ')}`);
  const pin = b.points === undefined || b.points === null ? {} : b.points;
  if (!isObj(pin)) throw bad('points', 'must be an object');
  for (const k of Object.keys(pin)) if (!['ghi', 'cloud', 'maxToday'].includes(k)) throw bad(`points.${k}`, 'unknown series');
  const points = { ghi: parsePoints(pin.ghi, 'points.ghi', [0, 1500]), cloud: parsePoints(pin.cloud, 'points.cloud', [0, 100]), maxToday: parsePoints(pin.maxToday, 'points.maxToday', [-40, 60]) };
  if (!scenario && !(points.ghi && points.ghi.length)) throw bad('scenario', 'choose a template or give radiation points');

  const rin = b.room === undefined || b.room === null ? {} : b.room;
  if (!isObj(rin)) throw bad('room', 'must be an object');
  for (const k of Object.keys(rin)) if (!['mode', 'startC', 'heatC', 'setpointC', 'gainK', 'tauH', 'points'].includes(k)) throw bad(`room.${k}`, 'unknown field');
  const mode = rin.mode === undefined ? 'model' : rin.mode;
  if (!['model', 'fixed', 'points'].includes(mode)) throw bad('room.mode', 'must be model, fixed or points');
  const temp = (k, d) => {
    const v = rin[k] === undefined ? d : rin[k];
    if (!isNum(v) || v < -20 || v > 50) throw bad(`room.${k}`, 'must be a number from -20 to 50');
    return v;
  };
  const startC = temp('startC', scenario && SCENARIOS[scenario].startC !== undefined ? SCENARIOS[scenario].startC : 21);
  const room = { mode, startC, heatC: temp('heatC', startC), setpointC: temp('setpointC', 21) };
  for (const [k, lo, hi] of [['gainK', 0, 10], ['tauH', 0.25, 48]]) {
    if (rin[k] !== undefined && (!isNum(rin[k]) || rin[k] < lo || rin[k] > hi)) throw bad(`room.${k}`, `must be a number from ${lo} to ${hi}`);
    room[k] = rin[k];
  }
  if (mode === 'points') {
    room.points = parsePoints(rin.points, 'room.points', [-20, 50]);
    if (!room.points || !room.points.length) throw bad('room.points', 'is required in mode points');
  } else if (rin.points !== undefined) throw bad('room.points', 'only used in mode points');
  if (b.rules !== undefined && typeof b.rules !== 'boolean') throw bad('rules', 'must be true or false');
  if (b.shutterStartPct !== undefined && (!isNum(b.shutterStartPct) || b.shutterStartPct < 0 || b.shutterStartPct > 100)) throw bad('shutterStartPct', 'must be a number from 0 to 100');
  return { date, tz, startMs, stepMin, steps, areas, warmDayC, scenario, points, room, rules: b.rules === true, shutterStartPct: b.shutterStartPct === undefined ? 100 : b.shutterStartPct };
}

// the starter rules of one area over the whole day: only READS the rules, writes nothing. Foreign values are unavailable, the
// actuators of the rules are virtual positions (0-1) that start at shutterStartPct and follow every 'would move'.
// ponytail: rules are evaluated in list order on one shared value set; leases, cooldown and exceptions are not simulated (the answer says so).
// series: [[entityId|null, values[]], ...] = the values this run produces (the sun: stage and useSun; the ventilation: top, bottom, allowed)
function ruleLines(rl, steps, ctx, plan, ts, series, calAt) {
  const own = new Set(series.map(([id]) => id).filter(Boolean));
  const lang = ctx.lang;
  const T = (k, p) => i18n.t(lang, `sunvent.sim.rules.${k}`, p);
  const target = (id) => { const g = ctx.groups.get(id); return g && Array.isArray(g.members) && g.members.length ? g.members : [id]; };
  const nameOf = (id) => { const g = ctx.groups.get(id); const e = ctx.registry.get(id); return (g && g.name) || (e && (e.alias || e.name)) || '?'; };
  const values = {};
  const unreach = {};
  const unavailable = new Set();
  for (const r of rl) {
    const add = (o) => {
      for (const id of [o && o.entityId, o && o.ref && o.ref.entityId]) {
        if (!id || own.has(id)) continue;
        const e = ctx.registry.get(id);
        if (e && e.capability === 'shutter') values[id] = plan.shutterStartPct / 100;
        else { unreach[id] = true; unavailable.add(nameOf(id)); }
      }
    };
    const walk = (list) => { for (const c of list || []) if (c && typeof c === 'object') { add(c); walk(c.conditions); } };
    walk(r.triggers);
    for (const b of engine.branchesOf(r)) walk(b.conditions);
  }
  const lines = [];
  let snap = {};
  for (let i = 0; i < steps; i++) {
    for (const [id, vals] of series) if (id) values[id] = vals[i];
    const now0 = { ...values };
    const cal = calAt(ts[i]);
    const c = { ...cal, values, prevValues: i ? snap : {}, unreach, variables: {}, prevMinute: i ? calAt(ts[i - 1]).nowMinute : cal.nowMinute, ignoreDwell: true, triggerState: {}, onceFired: new Set() };
    for (const rule of rl) {
      const r = engine.evaluate(rule, c);
      if (!r.triggered) continue;
      const row = { t: ts[i], rule: rule.name, enabled: rule.enabled === true, branch: null };
      if (!r.fired) row.reason = 'noBranch';
      else {
        const bs = engine.branchesOf(rule);
        row.branch = engine.branchLabel(bs[r.branchIndex], r.branchIndex, bs.length);
        const moves = [];
        for (const x of r.actions || []) {
          if (!x || (x.type !== 'shutter' && x.type !== 'slats')) continue;
          const lvl = x.type === 'shutter' ? x.level : x.shutterLevel;
          const tilt = x.type === 'shutter' ? x.slatsLevel : x.level;
          const ok = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));
          moves.push({ name: nameOf(x.entityId), level: ok(lvl) ? Number(lvl) : null, tilt: ok(tilt) ? Number(tilt) : null });
          if (ok(lvl)) for (const m of target(x.entityId)) values[m] = Number(lvl) / 100;
        }
        if (moves.length) {
          row.moves = moves;
          row.text = moves.map((m) => (m.level === null ? T('tiltOnly', m) : m.tilt === null ? T('move', m) : T('moveTilt', m))).join('; ');
        } else row.reason = 'noAction';
      }
      if (row.reason) row.text = T(`reason.${row.reason}`);
      lines.push(row);
    }
    snap = now0;
  }
  return { lines, unavailable: [...unavailable] };
}

const tick = () => new Promise((r) => setImmediate(r));

// plan -> the answer. ctx adds wall (clock for the time budget) and budgetMs.
async function run(plan, ctx) {
  const wall = ctx.wall || Date.now;
  const budget = ctx.budgetMs || BUDGET_MS;
  const t0 = wall();
  const over = () => { if (wall() - t0 > budget) throw Object.assign(new Error('the simulation took too long'), { status: 503, code: 'timeout' }); };
  const { tz, stepMin, steps, date } = plan;
  const lang = ctx.lang;
  const warnings = [];
  if (ctx.loc.fallback === true) warnings.push('locationFallback');
  if (plan.rules) warnings.push('rulesNotSimulated');
  let anyRules = false;
  const calCache = new Map();
  const cache = new Map(); // sun positions of this run, shared by all areas (geometry looks ahead in 10-minute raster)
  const pos = (ms) => { let p = cache.get(ms); if (!p) cache.set(ms, (p = astro.sunPosition(new Date(ms), ctx.loc.latitude, ctx.loc.longitude))); return p; };
  const doy = sunvent.dayOfYear(date);
  const summer = seasonOf(date.month, ctx.seasons) === 'summer';
  const hx = HEAT_EXPECTED(ctx.heatExpected);

  // the weather of every step (the same for all areas) and the lage that follows from it
  const ts = [];
  const ghi = [];
  const cloud = [];
  const lages = [];
  const roomPts = [];
  let warmDay = { on: false };
  let hxOn = false;
  for (let i = 0; i < steps; i++) {
    const ms = plan.startMs + i * stepMin * 60000;
    const lm = astro.localMinutes(new Date(ms), tz);
    const tpl = plan.scenario ? templateAt(plan.scenario, pos(ms).elevation, lm) : { ghi: null, cloud: null, maxToday: null };
    const g = plan.points.ghi ? interpolate(plan.points.ghi, lm) : tpl.ghi;
    const c = plan.points.cloud ? interpolate(plan.points.cloud, lm) : tpl.cloud;
    const m = plan.points.maxToday ? interpolate(plan.points.maxToday, lm) : tpl.maxToday;
    if (isNum(m)) hxOn = hxOn ? !hx.released(m) : hx.holds(m);
    const lg = sunvent.lage({ maxToday: m, heatExpected: isNum(m) && hxOn, summer, warmDay, warmDayC: plan.warmDayC, now: ms });
    warmDay = lg.warmDay;
    ts.push(ms);
    ghi.push(isNum(g) ? g : null);
    cloud.push(isNum(c) ? c : null);
    lages.push({ W: lg.W, maxToday: isNum(m) ? m : null, src: isNum(m) ? 'forecast' : 'calendar', season: summer ? 'summer' : null });
    if (plan.room.mode === 'points') roomPts.push(interpolate(plan.room.points, lm));
  }
  over();

  const out = [];
  for (const a of plan.areas) {
    const fac = ctx.facades.find((f) => f.id === a.facadeId);
    const own = Boolean(a.temperatureEntityId);
    const gainK = plan.room.gainK !== undefined ? plan.room.gainK : own ? 2.5 : 1;
    const tauH = plan.room.tauH !== undefined ? plan.room.tauH : own ? 2 : 4;
    const rt = { st: sunvent.newState(), dec: null };
    const s = { t: ts, stage: [], useSun: [], beam: [], ghi, room: [], avail: [] };
    const changes = [];
    const entries = [];
    const mins = [0, 0, 0, 0];
    let R = plan.room.startC;
    let first = null;
    let lastOpen = null;
    let moves = 0;
    const stageAt = [];
    const sunAt = [];
    for (let i = 0; i < steps; i++) {
      if (i % 100 === 99) over();
      const rCool = plan.room.mode === 'points' ? roomPts[i] : R;
      const rHeat = own ? plan.room.heatC : rCool;
      const ev = sunvent.evaluateArea(rt, a, { now: ts[i], pos, doy, facAz: fac ? fac.azimuthDeg : null, ghi: ghi[i], fallback: ctx.loc.fallback === true, cloudPct: cloud[i], lage: lages[i], rHeat, rCool, S: plan.room.setpointC });
      const r = ev.r;
      s.stage.push(rt.st.stage);
      s.useSun.push(Boolean(rt.st.useSun));
      s.beam.push(isNum(r.beam) ? r.beam : null);
      s.room.push(isNum(rCool) ? Math.round(rCool * 100) / 100 : null);
      s.avail.push(r.available);
      stageAt.push(rt.st.stage);
      sunAt.push(Boolean(rt.st.useSun));
      mins[Math.min(3, rt.st.stage | 0)] += stepMin;
      for (const e of ev.entries) {
        const text = sunventText.render(e, lang, tz);
        entries.push({ t: e.at, kind: e.kind, text });
        if (e.kind === 'decision' && e.from !== e.to) {
          changes.push({ t: e.at, from: e.from, to: e.to, text });
          moves++;
          if (first === null && e.to > 0) first = e.at;
          if (e.to === 0) lastOpen = e.at;
        }
      }
      if (plan.room.mode === 'model') R += (stepMin / 60) * (gainK * (r.beam || 0) / 100 * D[Math.min(3, rt.st.stage | 0)] - (R - plan.room.startC) / tauH);
    }
    const area = { id: a.id, name: a.name, series: s, changes, entries, summary: { moves, minutesPerStage: mins, firstShadeAt: first, lastOpenAt: lastOpen } };
    if (plan.rules) {
      const ids = ctx.idsOf(a);
      const rl = ids.stage ? ctx.rulesFor([ids.stage, ids.useSun]) : [];
      const res = rl.length ? ruleLines(rl, steps, ctx, plan, ts, [[ids.stage, stageAt], [ids.useSun, sunAt]], (ms) => { let x = calCache.get(ms); if (!x) calCache.set(ms, (x = ctx.calendarContext(ms))); return x; }) : { lines: [], unavailable: [] };
      if (rl.length) anyRules = true;
      area.rules = res.lines;
      area.rulesCount = rl.length;
      area.rulesUnavailable = res.unavailable;
    }
    out.push(area);
    await tick(); // one chunk per area: the event loop breathes in between
    over();
  }
  if (plan.rules && !anyRules) warnings.push('rulesNone');
  return { date: `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`, tz, stepMin, warnings, areas: out };
}

// --- ventilation (docs/sunvent-vent-plan.md phase L3) ------------------------------------------------------------------------

const OUTDOOR = { summerHot: [18, 31], cloudyGaps: [15, 24], springMild: [8, 21], winterClear: [-4, 3], autumnLowSun: [7, 17], outageNoon: [18, 31] }; // [min 05:00, max 15:00] in C
const flag = (v) => (v === 1 ? true : v === 0 ? false : null);

// outdoor temperature of a template at a local minute: half cosines, rising 05:00 -> 15:00, falling 15:00 -> 05:00
function outdoorAt(name, localMin) {
  const [lo, hi] = OUTDOOR[name];
  if (localMin >= 300 && localMin <= 900) return lo + (hi - lo) * (1 - Math.cos(Math.PI * (localMin - 300) / 600)) / 2;
  const ph = ((localMin > 900 ? localMin - 900 : localMin + 540)) / 840;
  return hi - (hi - lo) * (1 - Math.cos(Math.PI * ph)) / 2;
}

// step values [[minute, 0|1|null]]: the last point at or before the minute counts, before the first one dflt
function flagAt(pts, min, dflt) {
  let v = dflt;
  for (const [m, x] of pts) { if (m > min) break; v = x; }
  return v;
}

function parseFlags(raw, base) {
  const pts = parsePoints(raw, base, [0, 1]);
  if (pts) pts.forEach((p, i) => { if (p[1] !== null && p[1] !== 0 && p[1] !== 1) throw bad(`${base}[${i}]`, 'value must be 0, 1 or null'); });
  return pts;
}

// body -> plan of the ventilation day; throws an Error with .path (400). ctx: {cfg: {vents}, registry, variables, loc, lang}
function parseVent(b, ctx) {
  if (!isObj(b)) throw bad('', 'body must be an object');
  const KEYS = ['date', 'from', 'to', 'stepMin', 'ventIds', 'vent', 'scenario', 'points', 'room', 'rules', 'shutterStartPct'];
  for (const k of Object.keys(b)) if (!KEYS.includes(k)) throw bad(k, 'unknown field');
  const { date, tz, startMs, stepMin, steps } = parseWindow(b, ctx);
  let vents;
  if (b.vent !== undefined && b.ventIds !== undefined) throw bad('vent', 'give either ventIds or vent, not both');
  if (b.vent !== undefined) {
    try { vents = [sunventVent.validateVents({ vents: [b.vent] }, { registry: ctx.registry, variables: ctx.variables }).vents[0]]; } catch (e) {
      const path = String(e.path || '').replace(/^vents\[0\]/, 'vent').replace(/^vents$/, 'vent') || 'vent';
      throw Object.assign(new Error(e.message.replace(/^vents\[0\]/, 'vent')), { path });
    }
  } else if (b.ventIds !== undefined) {
    if (!Array.isArray(b.ventIds) || !b.ventIds.length || b.ventIds.length > sunventVent.MAX_VENTS) throw bad('ventIds', `must be a list of 1 to ${sunventVent.MAX_VENTS} area ids`);
    vents = b.ventIds.map((id, i) => {
      const a = typeof id === 'string' && ctx.cfg.vents.find((x) => x.id === id);
      if (!a) throw bad(`ventIds[${i}]`, 'unknown area');
      return a;
    });
    if (new Set(b.ventIds).size !== b.ventIds.length) throw bad('ventIds', 'has a duplicate');
  } else {
    vents = ctx.cfg.vents;
    if (!vents.length) throw bad('ventIds', 'there is no ventilation area to simulate');
  }
  if (vents.length * steps > MAX_WORK) throw bad('ventIds', `areas x steps must not exceed ${MAX_WORK} (fewer areas or a larger step)`);

  const scenario = b.scenario === undefined ? null : b.scenario;
  if (scenario !== null && !Object.prototype.hasOwnProperty.call(SCENARIOS, scenario)) throw bad('scenario', `must be null or one of ${Object.keys(SCENARIOS).join(', ')}`);
  const pin = b.points === undefined || b.points === null ? {} : b.points;
  if (!isObj(pin)) throw bad('points', 'must be an object');
  for (const k of Object.keys(pin)) if (!['ghi', 'outdoor', 'max24h', 'rain', 'home'].includes(k)) throw bad(`points.${k}`, 'unknown series');
  const points = {
    ghi: parsePoints(pin.ghi, 'points.ghi', [0, 1500]), outdoor: parsePoints(pin.outdoor, 'points.outdoor', [-40, 60]), max24h: parsePoints(pin.max24h, 'points.max24h', [-40, 60]),
    rain: parseFlags(pin.rain, 'points.rain'), home: parseFlags(pin.home, 'points.home'),
  };
  if (!scenario && !(points.outdoor && points.outdoor.length)) throw bad('scenario', 'choose a template or give outdoor temperature points');

  const rin = b.room === undefined || b.room === null ? {} : b.room;
  if (!isObj(rin)) throw bad('room', 'must be an object');
  for (const k of Object.keys(rin)) if (!['mode', 'startC', 'gainK', 'tauH', 'ventK', 'points'].includes(k)) throw bad(`room.${k}`, 'unknown field');
  const mode = rin.mode === undefined ? 'model' : rin.mode;
  if (!['model', 'fixed', 'points'].includes(mode)) throw bad('room.mode', 'must be model, fixed or points');
  const room = { mode };
  for (const [k, d, lo, hi] of [['startC', 22, -20, 50], ['gainK', 0.5, 0, 10], ['tauH', 4, 0.25, 48], ['ventK', 1, 0, 10]]) {
    const v = rin[k] === undefined ? d : rin[k];
    if (!isNum(v) || v < lo || v > hi) throw bad(`room.${k}`, `must be a number from ${lo} to ${hi}`);
    room[k] = v;
  }
  if (mode === 'points') {
    room.points = parsePoints(rin.points, 'room.points', [-20, 50]);
    if (!room.points || !room.points.length) throw bad('room.points', 'is required in mode points');
  } else if (rin.points !== undefined) throw bad('room.points', 'only used in mode points');
  if (b.rules !== undefined && typeof b.rules !== 'boolean') throw bad('rules', 'must be true or false');
  if (b.shutterStartPct !== undefined && (!isNum(b.shutterStartPct) || b.shutterStartPct < 0 || b.shutterStartPct > 100)) throw bad('shutterStartPct', 'must be a number from 0 to 100');
  return { date, tz, startMs, stepMin, steps, vents, scenario, points, room, rules: b.rules === true, shutterStartPct: b.shutterStartPct === undefined ? 100 : b.shutterStartPct };
}

// plan -> the answer. ctx adds wall, budgetMs, idsOf(a) -> {top, bottom, allowed}, rulesFor(ids), groups, calendarContext(ms)
async function runVent(plan, ctx) {
  const wall = ctx.wall || Date.now;
  const budget = ctx.budgetMs || BUDGET_MS;
  const t0 = wall();
  const over = () => { if (wall() - t0 > budget) throw Object.assign(new Error('the simulation took too long'), { status: 503, code: 'timeout' }); };
  const { tz, stepMin, steps, date } = plan;
  const lang = ctx.lang;
  const fallback = ctx.loc.fallback === true;
  const warnings = [];
  if (fallback) warnings.push('locationFallback');
  if (plan.rules) warnings.push('rulesNotSimulated');
  if (plan.vents.some((a) => !a.homeVarId && !a.presenceEntityId) && !plan.points.home) warnings.push('noPresence');
  let anyRules = false;
  const calCache = new Map();
  const cache = new Map();
  const pos = (ms) => { let p = cache.get(ms); if (!p) cache.set(ms, (p = astro.sunPosition(new Date(ms), ctx.loc.latitude, ctx.loc.longitude))); return p; };

  // the weather of every step (the same for all areas)
  const W = { ts: [], ghi: [], out: [], max24h: [], night: [], roomPts: [] };
  const sc = plan.scenario;
  for (let i = 0; i < steps; i++) {
    const ms = plan.startMs + i * stepMin * 60000;
    const lm = astro.localMinutes(new Date(ms), tz);
    const elev = pos(ms).elevation;
    const g = plan.points.ghi ? interpolate(plan.points.ghi, lm) : sc ? templateAt(sc, elev, lm).ghi : null;
    const o = plan.points.outdoor ? interpolate(plan.points.outdoor, lm) : sc ? outdoorAt(sc, lm) : null;
    const m = plan.points.max24h ? interpolate(plan.points.max24h, lm) : sc ? OUTDOOR[sc][1] : null;
    W.ts.push(ms);
    W.ghi.push(isNum(g) ? g : null);
    W.out.push(isNum(o) ? o : null);
    W.max24h.push(isNum(m) ? m : null);
    W.night.push(!fallback && elev < 0); // a stand-in location counts as day, like live
    if (plan.room.mode === 'points') W.roomPts.push(interpolate(plan.room.points, lm));
  }
  const lms = W.ts.map((ms) => astro.localMinutes(new Date(ms), tz));
  over();
  const cx = ctx.calendarContext(W.ts[0]); // one season per run
  const season = seasonOf(cx.month, cx.seasonStarts);

  const out = [];
  for (const a of plan.vents) {
    const rt = { st: sunventVent.newVentState(), dec: null };
    const s = { t: W.ts, top: [], bottom: [], allowed: [], room: [], outdoor: [] };
    const changes = [];
    const entries = [];
    const mins = [0, 0, 0, 0];
    const topAt = [];
    const bottomAt = [];
    const allowedAt = [];
    let R = plan.room.startC;
    let first = null;
    let lastClose = null;
    let moves = 0;
    const homeDefault = a.homeVarId || a.presenceEntityId ? 1 : null; // no switch and no detector: unknown, as live
    for (let i = 0; i < steps; i++) {
      if (i % 100 === 99) over();
      const rIn = plan.room.mode === 'points' ? W.roomPts[i] : R;
      const rain = plan.points.rain ? flag(flagAt(plan.points.rain, lms[i], 0)) : a.rainEntityId ? false : undefined; // a what-if rain series also works without a detector
      const hv = flag(plan.points.home ? flagAt(plan.points.home, lms[i], 1) : homeDefault);
      // ponytail: the climate mode (Abwesend) and the pause switch are not simulated; the page says so
      const w = { now: W.ts[i], rIn: isNum(rIn) ? rIn : null, rOut: W.out[i], night: W.night[i], max24h: W.max24h[i], season, fallback, pause: false, rain, presence: sunventVent.presenceOf({ mode: 'normal', homeVar: hv, det: null }) };
      const ev = sunventVent.evaluateVent(rt, a, w);
      const lvl = ev.r.level;
      s.top.push(ev.view.top);
      s.bottom.push(ev.view.bottom);
      s.allowed.push(ev.r.allowed);
      s.room.push(isNum(rIn) ? Math.round(rIn * 100) / 100 : null);
      s.outdoor.push(isNum(W.out[i]) ? Math.round(W.out[i] * 100) / 100 : null);
      topAt.push(ev.view.top);
      bottomAt.push(ev.view.bottom);
      allowedAt.push(ev.r.allowed);
      mins[lvl] += stepMin;
      for (const e of ev.entries) {
        const text = sunventText.renderVent(e, lang, tz);
        entries.push({ t: e.at, kind: e.kind, text });
        if (e.kind === 'decision' && e.from !== e.to) {
          changes.push({ t: e.at, from: e.from, to: e.to, text });
          moves++;
          if (first === null && e.to > 0) first = e.at;
          if (e.to === 0) lastClose = e.at;
        }
      }
      if (plan.room.mode === 'model' && isNum(W.out[i])) R += (stepMin / 60) * ((plan.room.gainK * (W.ghi[i] || 0)) / 100 - (R - W.out[i]) / plan.room.tauH - plan.room.ventK * ((ev.view.top + 0.6 * ev.view.bottom) / 100) * (R - W.out[i]));
    }
    const vent = { id: a.id, name: a.name, series: s, changes, entries, summary: { moves, minutesPerLevel: mins, firstOpenAt: first, lastCloseAt: lastClose } };
    if (plan.rules) {
      const ids = ctx.idsOf(a);
      const rl = ids.top ? ctx.rulesFor([ids.top, ids.bottom, ids.allowed]) : [];
      const res = rl.length ? ruleLines(rl, steps, ctx, plan, W.ts, [[ids.top, topAt], [ids.bottom, bottomAt], [ids.allowed, allowedAt]], (ms) => { let x = calCache.get(ms); if (!x) calCache.set(ms, (x = ctx.calendarContext(ms))); return x; }) : { lines: [], unavailable: [] };
      if (rl.length) anyRules = true;
      vent.rules = res.lines;
      vent.rulesCount = rl.length;
      vent.rulesUnavailable = res.unavailable;
    }
    out.push(vent);
    await tick();
    over();
  }
  if (plan.rules && !anyRules) warnings.push('rulesNone');
  return { date: `${String(date.year).padStart(4, '0')}-${String(date.month).padStart(2, '0')}-${String(date.day).padStart(2, '0')}`, tz, stepMin, warnings, vents: out };
}

module.exports = { parse, run, parseVent, runVent, templateAt, outdoorAt, interpolate, SCENARIOS, OUTDOOR, MAX_STEPS, MAX_WORK, BUDGET_MS };
