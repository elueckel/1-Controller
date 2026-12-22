'use strict';

// Heating zones: validation, the schedule maths and the decision (desired target + reason). Pure except ZoneStore.

const { addDays, weekdayOf, isHoliday, holidayAtFor } = require('../core/holidays');
const { localDate } = require('../core/astro');
const { zonedMs, hhmm } = require('../core/time');

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const LEVELS = ['comfort', 'eco'];
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
const f1 = (n) => String(Math.round(n * 10) / 10).replace('-', '−');

const DEFAULT_ZONE = {
  setpointEntityIds: [], temperatureEntityId: null,
  setpoints: { comfort: 21, eco: 18, away: 16 },
  switchPoints: [], leadMin: 0, learnLead: false, reference: null, coldBoost: null, summerLockout: true,
  windowEntityIds: [], windowDelayMin: 2, presenceEntityId: null, presenceTimeoutMin: 30,
  mode: null, visibleTo: 'household',
};
const COLD_BOOST = { refC: 5, kPerK: 0.1, maxK: 1 };
const REFERENCE = { entityId: null, maxK: 2, baselineK: 0, smoothMin: 30, always: false };

// body -> clean zone fields (no id), or throws Error. The error carries `path`, the field the message starts with
// (name, switchPoints[0].at, ...), so the page can mark that control. ponytail: taken from the message; a structured path per throw if messages ever change shape.
function validateZone(b, deps) {
  try { return checkZone(b, deps); } catch (err) {
    if (err instanceof Error && !err.path) { const m = /^([A-Za-z][\w.[\]]*)/.exec(err.message); if (m) err.path = m[1]; }
    throw err;
  }
}

function checkZone(b, { registry, calendar }) {
  if (!isObj(b)) throw new Error('body must be an object');
  for (const k of Object.keys(b)) if (!(k in DEFAULT_ZONE) && k !== 'name' && k !== 'id') throw new Error(`${k}: unknown field`);
  const z = JSON.parse(JSON.stringify(DEFAULT_ZONE));
  if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 80) throw new Error('name is required (80 characters at most)');
  const need = (id, caps, what) => {
    const e = typeof id === 'string' && registry.get(id);
    if (!e) throw new Error(`${what}: unknown entity`);
    if (!caps.includes(e.capability)) throw new Error(`${what} must be an entity with capability ${caps.join(' or ')}`);
    return id;
  };
  const list = (v, caps, what) => {
    if (!Array.isArray(v)) throw new Error(`${what} must be a list of entity ids`);
    return v.map((id, i) => need(id, caps, `${what}[${i}]`));
  };
  const num = (v, lo, hi, what) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new Error(`${what} must be a number from ${lo} to ${hi}`);
    return v;
  };
  z.setpointEntityIds = list(b.setpointEntityIds, ['setpoint'], 'setpointEntityIds');
  if (!z.setpointEntityIds.length) throw new Error('setpointEntityIds needs at least one entity');
  if (b.temperatureEntityId) z.temperatureEntityId = need(b.temperatureEntityId, ['temperature'], 'temperatureEntityId');
  if (b.setpoints !== undefined) {
    if (!isObj(b.setpoints)) throw new Error('setpoints must be an object');
    for (const k of Object.keys(b.setpoints)) if (!(k in z.setpoints)) throw new Error(`setpoints.${k}: unknown level`);
  }
  for (const k of Object.keys(z.setpoints)) z.setpoints[k] = num(b.setpoints && k in b.setpoints ? b.setpoints[k] : z.setpoints[k], 5, 30, `setpoints.${k}`);
  if (z.setpoints.eco > z.setpoints.comfort) throw new Error('setpoints.eco must not exceed comfort');
  if (b.switchPoints !== undefined) {
    if (!Array.isArray(b.switchPoints) || b.switchPoints.length > 48) throw new Error('switchPoints must be a list of at most 48');
    z.switchPoints = b.switchPoints.map((p, i) => {
      const w = `switchPoints[${i}]`;
      if (!isObj(p)) throw new Error(`${w} must be an object`);
      if (!LEVELS.includes(p.level)) throw new Error(`${w}.level must be comfort or eco`);
      const out = { level: p.level };
      if (p.profileId !== undefined) {
        if (p.at !== undefined) throw new Error(`${w} takes profileId or at, not both`);
        const prof = typeof p.profileId === 'string' && calendar.getTimeProfile(p.profileId);
        if (!prof) throw new Error(`${w}.profileId: unknown time profile`);
        if ((prof.mode || 'daily') !== 'daily') throw new Error(`${w}.profileId must be a time profile with mode daily`);
        out.profileId = p.profileId;
      } else {
        if (typeof p.at !== 'string' || !HHMM.test(p.at)) throw new Error(`${w}.at must be HH:MM`);
        out.at = p.at;
      }
      if (p.days !== undefined) {
        if (!Array.isArray(p.days) || !p.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw new Error(`${w}.days must be weekdays 0-6`);
        out.days = p.days;
      }
      return out;
    });
  }
  if (b.leadMin !== undefined) z.leadMin = num(b.leadMin, 0, 240, 'leadMin');
  if (b.learnLead !== undefined) { if (typeof b.learnLead !== 'boolean') throw new Error('learnLead must be true or false'); z.learnLead = b.learnLead; }
  if (b.reference !== undefined && b.reference !== null) {
    if (!isObj(b.reference)) throw new Error('reference must be an object or null');
    for (const k of Object.keys(b.reference)) if (!(k in REFERENCE)) throw new Error(`reference.${k}: unknown setting`);
    const r = b.reference;
    if (typeof r.always !== 'undefined' && typeof r.always !== 'boolean') throw new Error('reference.always must be true or false');
    z.reference = {
      entityId: need(r.entityId, ['temperature'], 'reference.entityId'),
      maxK: num(r.maxK === undefined ? REFERENCE.maxK : r.maxK, 0, 6, 'reference.maxK'),
      baselineK: num(r.baselineK === undefined ? REFERENCE.baselineK : r.baselineK, -10, 10, 'reference.baselineK'),
      smoothMin: num(r.smoothMin === undefined ? REFERENCE.smoothMin : r.smoothMin, 0, 240, 'reference.smoothMin'),
      always: r.always === true,
    };
  }
  if (b.coldBoost !== undefined && b.coldBoost !== null) {
    if (!isObj(b.coldBoost)) throw new Error('coldBoost must be an object or null');
    z.coldBoost = { ...COLD_BOOST };
    for (const k of Object.keys(b.coldBoost)) if (!(k in COLD_BOOST)) throw new Error(`coldBoost.${k}: unknown setting`);
    for (const k of Object.keys(COLD_BOOST)) if (k in b.coldBoost) z.coldBoost[k] = num(b.coldBoost[k], k === 'refC' ? -30 : 0, k === 'refC' ? 30 : 10, `coldBoost.${k}`);
  }
  if (b.summerLockout !== undefined) { if (typeof b.summerLockout !== 'boolean') throw new Error('summerLockout must be true or false'); z.summerLockout = b.summerLockout; }
  if (b.windowEntityIds !== undefined) z.windowEntityIds = list(b.windowEntityIds, ['contact'], 'windowEntityIds');
  if (b.windowDelayMin !== undefined) z.windowDelayMin = num(b.windowDelayMin, 0, 120, 'windowDelayMin');
  if (b.presenceEntityId) {
    z.presenceEntityId = typeof b.presenceEntityId === 'string' && b.presenceEntityId.startsWith('var:') && b.presenceEntityId.length > 4
      ? b.presenceEntityId : need(b.presenceEntityId, ['presence', 'motion', 'switch'], 'presenceEntityId');
  }
  if (b.presenceTimeoutMin !== undefined) z.presenceTimeoutMin = num(b.presenceTimeoutMin, 1, 1440, 'presenceTimeoutMin');
  if (b.mode !== undefined && b.mode !== null) {
    if (!['comfort', 'eco', 'away'].includes(b.mode)) throw new Error('mode must be null, comfort, eco or away');
    z.mode = b.mode;
  }
  if (b.visibleTo !== undefined) {
    if (!['household', 'admin'].includes(b.visibleTo)) throw new Error('visibleTo must be household or admin');
    z.visibleTo = b.visibleTo;
  }
  return { name: b.name.trim(), ...z };
}

// Level at nowMs from the switch points of the last 8 days and the next one. A holiday counts as weekday 0
// when `region` is given (the caller passes '' when holidays are off). Comfort switches fire leadMs early.
// dayOf(date) -> {public, school} (optional): a profile's onHoliday then skips its switch point on those days or moves it to onHoliday.at.
function levelAt(zone, profiles, nowMs, tz, region, leadMs = 0, dayOf = null) {
  const sps = zone.switchPoints || [];
  const today = localDate(new Date(nowMs), tz);
  const occ = [];
  for (let d = -8; d <= 1; d++) {
    const date = addDays(today.year, today.month, today.day, d);
    const wd = region && isHoliday(date, region) ? 0 : weekdayOf(date.year, date.month, date.day);
    for (const sp of sps) {
      const prof = sp.profileId ? (profiles || {})[sp.profileId] : null;
      if (sp.profileId && (!prof || (prof.mode || 'daily') !== 'daily')) continue;
      let at = sp.at || prof.at;
      if (prof && dayOf) {
        const alt = holidayAtFor(prof, dayOf(date));
        if (alt === null) continue;
        if (alt !== undefined) at = alt;
      }
      const days = sp.days || (prof && prof.days);
      if (typeof at !== 'string' || !HHMM.test(at) || (Array.isArray(days) && !days.includes(wd))) continue;
      const u = zonedMs(date, minutes(at), tz);
      occ.push({ t: u - (sp.level === 'comfort' ? leadMs : 0), u, level: sp.level });
    }
  }
  occ.sort((a, b) => a.t - b.t);
  const past = occ.filter((o) => o.t <= nowMs);
  const next = occ.find((o) => o.t > nowMs);
  const cur = past[past.length - 1];
  // nextComfortMs: the next comfort switch at its plain (unshifted) time, the anchor of the learned-lead latch
  const nc = occ.filter((o) => o.level === 'comfort' && o.u > nowMs).sort((a, b) => a.u - b.u)[0];
  return { level: cur ? cur.level : 'comfort', sinceMs: cur ? cur.t : null, nextMs: next ? next.t : null, nextComfortMs: nc ? nc.u : null };
}

// kelvin to add to comfort; 0 without a forecast value (plain schedule)
function coldBoost(cfg, fminC) {
  if (!cfg || typeof fminC !== 'number' || !Number.isFinite(fminC)) return 0;
  return Math.min(Math.max((cfg.refC - fminC) * cfg.kPerK, 0), cfg.maxK);
}

// lead time grows with the boost, at most doubling
const effectiveLeadMs = (zone, boost) => zone.leadMin * 60000 * (1 + (zone.coldBoost && zone.coldBoost.maxK > 0 ? boost / zone.coldBoost.maxK : 0));

// Decision, first match wins. ctx: {nowMs, tz, region, profiles, mode (global), setpoint {available, value, min, max},
// lease, pause {ruleName, sinceMs}|null, summerMode, outdoorC, windowOpenSinceMs, presenceAbsentSinceMs, fminC,
// leadMs (optional number: learned lead replaces effectiveLeadMs), compK (optional >= 0: reference-sensor compensation in K,
// added to schedule/mode/presence targets only)}
// -> {target (null = nothing to command), level, status, reason, why, nextMs}
// `reason` is the English developer/audit string (also the stored command reason). `why` = {key, p} is the
// language-neutral code that lib/climate/text.js renders in the household language; times in p are epoch ms.
// Keys (p): unavailable | manual {value, actor, until|null} | pausedRule {rule, time} | paused {time} |
// summer {outdoor|null} | window {time} | away | eco | presence {time} | ecoSchedule {target} | comfort {target, extra, fmin};
// p.ref (K, only when compensation > 0) on eco/presence/ecoSchedule/comfort makes text.js append climate.why.refAdd
function desired(zone, ctx) {
  const { nowMs, tz, setpoint: sp } = ctx;
  const lo = Number.isFinite(sp.min) ? sp.min : 5;
  const hi = Number.isFinite(sp.max) ? sp.max : 30;
  const fit = (x) => Math.min(Math.max(Math.round(x * 2) / 2, lo), hi);
  const at = (ms) => hhmm(ms, tz);
  const out = (target, level, status, reason, why, nextMs = null) => ({ target: target === null ? null : fit(target), level, status, reason, why, nextMs });
  const z = zone.setpoints;
  const mode = zone.mode || ctx.mode;

  if (!sp.available) return out(null, null, 'unavailable', 'Thermostat unavailable', { key: 'unavailable', p: {} });
  if (ctx.lease) {
    const until = ctx.lease.until == null ? 'indefinitely' : `until ${at(ctx.lease.until)}`;
    return out(null, null, 'manual', `Manual ${f1(sp.value)} °C by ${ctx.lease.actor || 'someone'} ${until}`,
      { key: 'manual', p: { value: sp.value, actor: ctx.lease.actor || null, until: ctx.lease.until ?? null } });
  }
  if (ctx.pause) {
    return out(z.eco, 'eco', 'paused', ctx.pause.ruleName
      ? `Paused by rule “${ctx.pause.ruleName}” since ${at(ctx.pause.sinceMs)}` : `Paused by a rule since ${at(ctx.pause.sinceMs)}`,
      ctx.pause.ruleName ? { key: 'pausedRule', p: { rule: ctx.pause.ruleName, time: ctx.pause.sinceMs } } : { key: 'paused', p: { time: ctx.pause.sinceMs } });
  }
  if (zone.summerLockout && ctx.summerMode === true) {
    return out(lo, 'eco', 'summer', `Summer lockout${typeof ctx.outdoorC === 'number' ? `: outdoor ${f1(ctx.outdoorC)} °C` : ''}`,
      { key: 'summer', p: { outdoor: typeof ctx.outdoorC === 'number' ? ctx.outdoorC : null } });
  }
  // away is already lower than eco, an open window must not raise it
  if (ctx.windowOpenSinceMs != null && nowMs - ctx.windowOpenSinceMs >= zone.windowDelayMin * 60000 && mode !== 'away') {
    return out(z.eco, 'eco', 'window', `Eco: window open since ${at(ctx.windowOpenSinceMs)}`, { key: 'window', p: { time: ctx.windowOpenSinceMs } });
  }
  if (mode === 'away') return out(z.away, 'away', 'mode', 'Away mode', { key: 'away', p: {} });
  // compensation only lifts the setpoint (never lowers it) and only where a person is meant to be warm: eco and comfort, not away/window/summer/manual/pause
  const ck = typeof ctx.compK === 'number' && ctx.compK > 0 ? ctx.compK : 0;
  const ref = (p) => (ck > 0 ? { ...p, ref: ck } : p);
  const plus = (reason) => (ck > 0 ? `${reason} (+${f1(ck)} K reference sensor)` : reason);
  if (mode === 'eco') return out(z.eco + ck, 'eco', 'mode', plus('Eco mode'), { key: 'eco', p: ref({}) });

  const boost = coldBoost(zone.coldBoost, ctx.fminC);
  const sched = levelAt(zone, ctx.profiles, nowMs, tz, ctx.region, typeof ctx.leadMs === 'number' ? ctx.leadMs : effectiveLeadMs(zone, boost), ctx.dayOf);
  if (sched.level === 'comfort' && ctx.presenceAbsentSinceMs != null && nowMs - ctx.presenceAbsentSinceMs >= zone.presenceTimeoutMin * 60000) {
    return out(z.eco + ck, 'eco', 'presence', plus(`Eco: nobody present since ${at(ctx.presenceAbsentSinceMs)}`), { key: 'presence', p: ref({ time: ctx.presenceAbsentSinceMs }) }, sched.nextMs);
  }
  if (sched.level === 'eco') return out(z.eco + ck, 'eco', 'schedule', plus(`Eco ${f1(fit(z.eco))} °C`), { key: 'ecoSchedule', p: ref({ target: fit(z.eco) }) }, sched.nextMs);
  const base = fit(z.comfort + boost); // cold boost part; the compensation is shown separately (p.ref)
  const extra = base - fit(z.comfort);
  const target = fit(z.comfort + boost + ck);
  return out(target, 'comfort', 'schedule', plus(`Comfort ${f1(base)} °C${extra > 0 ? ` (+${f1(extra)}: ${f1(ctx.fminC)} °C expected)` : ''}`),
    { key: 'comfort', p: ref({ target: base, extra, fmin: extra > 0 ? ctx.fminC : null }) }, sched.nextMs);
}

// Reference-sensor compensation and stove suspicion for one zone. st = the zone's in-memory state (start with {}),
// in: {now, cfg (zone.reference), thermo, ref (numbers or null), summerMode}. Mutates st.
// -> {active, suspected, suspectUntilMs, diffK, rawK, compK (the applied A, multiples of 0.5, 0..maxK)}
// diff = thermostat - reference; stove suspected = diff well above the baseline AND jumped up within 30 min, held 60 min;
// compensation only ever raises the setpoint: raw = clamp(diff - baselineK, 0, maxK), smoothed by an EMA, applied with
// hysteresis (moves at 0.5 K and at most once per 15 min = at most 4 setpoint changes per hour).
const COMP_HOLD_MS = 15 * 60000;
function compStep(st, { now, cfg, thermo, ref, summerMode }) {
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const dt = st.lastAt == null ? 0 : Math.max(0, now - st.lastAt);
  st.lastAt = now;
  st.ring = (st.ring || []).filter((r) => r.t > now - 30 * 60000);
  const diff = num(thermo) && num(ref) ? thermo - ref : null;
  if (diff !== null) {
    st.ring.push({ t: now, d: diff });
    const min = Math.min(...st.ring.map((r) => r.d));
    if (diff - cfg.baselineK >= 2 && diff - min >= 1.5) st.suspectUntil = now + 60 * 60000; // ponytail: fixed thresholds, calibrate with real data
  }
  const suspected = (st.suspectUntil || 0) > now;
  const active = diff !== null && summerMode !== true && (cfg.always || suspected);
  const raw = active ? Math.min(Math.max(diff - cfg.baselineK, 0), cfg.maxK) : 0;
  const tau = cfg.smoothMin * 60000;
  st.c = (st.c || 0) + (tau > 0 ? (raw - (st.c || 0)) * (1 - Math.exp(-dt / tau)) : raw - (st.c || 0));
  const A = st.A || 0;
  const cap = Math.floor(cfg.maxK * 2) / 2;
  const want = Math.min(Math.round(st.c * 2) / 2, cap);
  // the ends (0 and maxK) need no full 0.5 K gap, else an EMA that only approaches them would hang half a kelvin short
  if (want !== A && (Math.abs(st.c - A) >= 0.5 || want === 0 || want === cap) && (st.lastChangeAt == null || now - st.lastChangeAt >= COMP_HOLD_MS)) { st.A = want; st.lastChangeAt = now; }
  return { active, suspected, suspectUntilMs: suspected ? st.suspectUntil : null, diffK: diff, rawK: raw, compK: st.A || 0 };
}

class ZoneStore {
  constructor({ db, now = Date.now }) { Object.assign(this, { db, now }); }

  list() {
    return this.db.prepare('SELECT * FROM climate_zones ORDER BY position, name').all()
      .map((r) => ({ ...JSON.parse(r.json), id: r.id, name: r.name, position: r.position }));
  }

  get(id) { return this.list().find((z) => z.id === id) || null; }

  save({ id, name, position, ...fields }) {
    const ts = this.now();
    const body = JSON.stringify(fields);
    if (this.db.prepare('SELECT 1 FROM climate_zones WHERE id = ?').get(id)) {
      this.db.prepare('UPDATE climate_zones SET name=?, json=?, updated_at=? WHERE id=?').run(name, body, ts, id);
    } else {
      const next = this.db.prepare('SELECT COALESCE(MAX(position),0)+1 AS p FROM climate_zones').get().p;
      this.db.prepare('INSERT INTO climate_zones (id,name,position,json,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, name, next, body, ts, ts);
    }
    return this.get(id);
  }

  delete(id) {
    this.db.prepare('DELETE FROM climate_zones WHERE id=?').run(id);
    this.db.prepare('DELETE FROM climate_zone_state WHERE zone_id=?').run(id);
  }
}

module.exports = { validateZone, levelAt, coldBoost, effectiveLeadMs, desired, compStep, ZoneStore, DEFAULT_ZONE };
