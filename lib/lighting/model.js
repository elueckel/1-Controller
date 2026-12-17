'use strict';

// Outdoor lighting model: pure functions only (no I/O, no timers, no Arbiter). The controller feeds them
// the clock, sensor readings and the registry; everything here is level-triggered and easy to unit-test.
const crypto = require('crypto');
const { isWallboxCharge } = require('../connectors/sigenergy/SigenergyConnector');
const i18n = require('../core/i18n');
const { localMinutes, localDate } = require('../core/astro');
const { zonedMs } = require('../core/time');
const { addDays } = require('../core/holidays');

const LIMITS = { areas: 8, lamps: 8, expanded: 16, motion: 8, triggers: 8, events: 12, text: 200 };
// what may start the motion light besides a motion sensor: read only, a lock is never a lamp and never commanded
const TRIGGER_CAPS = ['button', 'lock', 'contact'];
const LAMP_CAPS = ['switch', 'dimmer', 'colour'];
const USES = ['auto', 'colour', 'ct', 'level'];
const BAD_KEYS = ['__proto__', 'constructor', 'prototype'];
const STEP_MS = 5 * 60000;

class LightingError extends Error {
  constructor(msg, httpStatus = 400, field = null) { super(msg); this.httpStatus = httpStatus; if (field) this.field = field; }
}
const bad = (m, field) => { throw new LightingError(m, 400, field); };
// runs fn; an error without a field gets `field` (the editor marks that control)
const at = (field, fn) => { try { return fn(); } catch (e) { if (e instanceof LightingError && !e.field) e.field = field; throw e; } };

// --- defaults ---------------------------------------------------------------------

const offLook = (transitionS = 0) => ({ level: 0, colour: null, ctK: null, transitionS });

function defaultArea() {
  return {
    name: '', live: false, lamps: [], motionIds: [], triggerIds: [],
    dark: { mode: 'sun', luxEntityId: null, luxBelow: 20, luxAbove: 80, dwellMin: 5, sunBelowDeg: -3, sunGuard: true },
    baseline: { level: 30, colour: null, ctK: 2700, transitionS: 0 },
    motion: { enabled: false, holdMin: 3, onlyWhenDark: true, ignoreAfterOwnS: 5, look: { level: 100, colour: null, ctK: 4000, transitionS: 0 } },
    curfew: { enabled: true, from: '23:00', to: '05:00', baseline: 'keep', motion: 'off' },
    events: [],
    nightBelongsToEvening: true,
  };
}

// --- validation -------------------------------------------------------------------

function noBadKeys(v, depth = 0) {
  if (depth > 8) bad('too deeply nested');
  if (typeof v === 'string') { if (v.length > LIMITS.text) bad(`strings are limited to ${LIMITS.text} characters`); return; }
  if (!v || typeof v !== 'object') return;
  for (const k of Object.keys(v)) {
    if (BAD_KEYS.includes(k)) bad(`key ${k} is not allowed`);
    noBadKeys(v[k], depth + 1);
  }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function num(v, lo, hi, what, dflt) {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) bad(`${what} must be a number from ${lo} to ${hi}`);
  return v;
}
function int(v, lo, hi, what, dflt) {
  const n = num(v, lo, hi, what, dflt);
  if (!Number.isInteger(n)) bad(`${what} must be a whole number from ${lo} to ${hi}`);
  return n;
}
const bool = (v, d) => (v === undefined ? d : typeof v === 'boolean' ? v : bad('expected true or false'));
const oneOf = (v, list, what, d) => (v === undefined ? d : list.includes(v) ? v : bad(`${what} must be one of ${list.join(', ')}`));
function hhmmOk(s, what) {
  if (typeof s !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) bad(`${what} must be HH:MM`);
  return s;
}
function mmddOk(s, what) {
  const m = typeof s === 'string' && /^(\d\d)-(\d\d)$/.exec(s);
  // 2028 is a leap year: 02-29 is valid and simply never matches in other years
  if (!m || Number(m[1]) < 1 || Number(m[1]) > 12 || Number(m[2]) < 1 || Number(m[2]) > new Date(Date.UTC(2028, Number(m[1]), 0)).getUTCDate()) bad(`${what} must be MM-DD`);
  return s;
}
function name(v, what) {
  if (typeof v !== 'string' || !v.trim() || v.trim().length > 80) bad(`${what} must be 1 to 80 characters`);
  return v.trim();
}

function checkLook(l, base) {
  if (l === undefined) return { ...base };
  if (!isObj(l)) bad('look must be an object');
  let colour = null;
  if (l.colour !== undefined && l.colour !== null) {
    if (!isObj(l.colour)) bad('look.colour must be an object');
    colour = { hue: num(l.colour.hue, 0, 360, 'look.colour.hue'), sat: num(l.colour.sat, 0, 100, 'look.colour.sat') };
    if (colour.hue === undefined || colour.sat === undefined) bad('look.colour needs hue and sat');
  }
  return {
    level: num(l.level, 0, 100, 'look.level', base.level), colour,
    ctK: l.ctK === undefined || l.ctK === null ? null : int(l.ctK, 1500, 7000, 'look.ctK'),
    transitionS: num(l.transitionS, 0, 60, 'look.transitionS', 0),
  };
}

// Every look may recall a Hue scene (sceneEntityId). The scene must be a Hue scene entity
// (never a lamp, lock or anything else); a stored id whose scene is gone from the bridge still validates (the controller falls back).
function eventLook(l, registry, base = defaultArea().baseline, field = null) {
  const look = checkLook(l, base);
  const sid = isObj(l) ? l.sceneEntityId : undefined;
  if (sid === undefined || sid === null || sid === '') return look;
  const e = typeof sid === 'string' && registry.get(sid);
  if (!e) bad(`unknown entity ${sid}`, field);
  if (e.capability !== 'scene' || e.connector !== 'hue') bad('sceneEntityId must be a Hue scene', field);
  return { ...look, sceneEntityId: sid };
}

// lamps: entity or group ids -> flat, de-duplicated [{entityId, use}] of switch/dimmer/colour entities.
// Unknown ids and non-lamps (a lock group, a scene) throw; used by validation and by every controller pass.
function expandLamps(lamps, { registry, groups }, { strict = true } = {}) {
  const out = [];
  const seen = new Set();
  for (const l of lamps) {
    const e = registry.get(l.entityId);
    const g = !e && groups && groups.get ? groups.get(l.entityId) : null;
    if (!e && !g) { if (strict) bad(`unknown entity ${l.entityId}`); continue; }
    if (g && !LAMP_CAPS.includes(g.kind)) { if (strict) bad('a group of that kind cannot be used as a lamp'); continue; }
    for (const id of g ? g.members : [l.entityId]) {
      const m = registry.get(id);
      if (!m) { if (strict) bad(`unknown entity ${id}`); continue; }
      if (isWallboxCharge(m)) { if (strict) bad('the wallbox cannot be used as a lamp'); continue; }
      if (!LAMP_CAPS.includes(m.capability)) { if (strict) bad(`${m.capability} cannot be used as a lamp`); continue; }
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ entityId: id, use: l.use || 'auto' });
    }
  }
  return out;
}

// -> normalised area; throws LightingError (400). `otherAreas`: the stored areas except this one.
function validateArea(body, { registry, groups = null, otherAreas = [] } = {}) {
  if (!isObj(body)) bad('area must be an object');
  noBadKeys(body);
  const D = defaultArea();
  const a = { id: body.id === undefined ? crypto.randomUUID() : body.id };
  if (typeof a.id !== 'string' || !/^[\w-]{1,64}$/.test(a.id)) bad('id must be 1 to 64 letters, digits, _ or -');
  if (otherAreas.filter((o) => o.id !== a.id).length >= LIMITS.areas) bad(`at most ${LIMITS.areas} areas`);
  a.name = at('name', () => name(body.name, 'name'));
  a.live = body.live === true;

  at('lamps', () => {
    if (!Array.isArray(body.lamps) || body.lamps.length < 1 || body.lamps.length > LIMITS.lamps) bad(`lamps must list 1 to ${LIMITS.lamps} entries`);
    const lamps = body.lamps.map((l) => {
      if (!isObj(l) || typeof l.entityId !== 'string') bad('each lamp needs an entityId');
      return { entityId: l.entityId, use: oneOf(l.use, USES, 'use', 'auto') };
    });
    if (new Set(lamps.map((l) => l.entityId)).size !== lamps.length) bad('a lamp is listed twice');
    const flat = expandLamps(lamps, { registry, groups });
    if (flat.length > LIMITS.expanded) bad(`at most ${LIMITS.expanded} lamps after expanding groups`);
    const taken = new Map(); // lamp id -> name of the area that has it
    for (const o of otherAreas) if (o.id !== a.id) for (const l of expandLamps(o.lamps || [], { registry, groups }, { strict: false })) taken.set(l.entityId, o.name || o.id);
    const clash = flat.find((l) => taken.has(l.entityId));
    if (clash) bad(`a lamp is already used in another area: ${registry.get(clash.entityId).name || clash.entityId} (${taken.get(clash.entityId)})`);
    a.lamps = lamps;
  });

  // sensors and triggers: entities only (no groups), capability checked; triggers are only ever read
  const sources = (field, raw, max, caps, what) => at(field, () => {
    const ids = raw === undefined ? [] : raw;
    if (!Array.isArray(ids) || ids.length > max) bad(`${field} must list at most ${max} entities`);
    for (const id of ids) {
      const e = typeof id === 'string' && registry.get(id);
      if (!e) bad(`unknown entity ${id}`);
      if (!caps.includes(e.capability)) bad(what);
      if (e.connector === 'presence') bad('presence from the Fritzbox is not a motion sensor');
    }
    return [...new Set(ids)];
  });
  a.motionIds = sources('motionIds', body.motionIds, LIMITS.motion, ['motion', 'presence'], 'a motion sensor must have capability motion or presence');
  a.triggerIds = sources('triggerIds', body.triggerIds, LIMITS.triggers, TRIGGER_CAPS, 'a trigger must have capability button, lock or contact');

  const d = body.dark === undefined ? {} : body.dark;
  if (!isObj(d)) bad('dark must be an object');
  a.dark = {
    mode: oneOf(d.mode, ['lux', 'sun'], 'dark.mode', D.dark.mode),
    luxEntityId: d.luxEntityId == null || d.luxEntityId === '' ? null : d.luxEntityId,
    luxBelow: num(d.luxBelow, 0, 100000, 'dark.luxBelow', D.dark.luxBelow),
    luxAbove: num(d.luxAbove, 0, 100000, 'dark.luxAbove', D.dark.luxAbove),
    dwellMin: num(d.dwellMin, 0, 120, 'dark.dwellMin', D.dark.dwellMin),
    sunBelowDeg: at('dark.sunBelowDeg', () => num(d.sunBelowDeg, -18, 10, 'dark.sunBelowDeg', D.dark.sunBelowDeg)),
    sunGuard: bool(d.sunGuard, D.dark.sunGuard),
  };
  if (a.dark.mode !== 'lux') a.dark.luxEntityId = null; // only lux mode reads it: switching to sun and saving removes it
  if (a.dark.luxAbove <= a.dark.luxBelow) bad('luxAbove must be greater than luxBelow', 'dark.luxAbove');
  at('dark.luxEntityId', () => {
    if (a.dark.luxEntityId !== null) {
      const e = typeof a.dark.luxEntityId === 'string' && registry.get(a.dark.luxEntityId);
      if (!e) bad(`unknown entity ${a.dark.luxEntityId}`);
      if (e.capability !== 'illumination') bad('the lux sensor must have capability illumination');
    }
    if (a.dark.mode === 'lux' && a.dark.luxEntityId === null) bad('lux mode needs a lux sensor');
  });

  a.baseline = at('baseline', () => eventLook(body.baseline, registry, D.baseline, 'baseline.sceneEntityId'));
  const m = body.motion === undefined ? {} : body.motion;
  if (!isObj(m)) bad('motion must be an object');
  a.motion = {
    enabled: bool(m.enabled, D.motion.enabled),
    holdMin: int(m.holdMin, 1, 60, 'motion.holdMin', D.motion.holdMin),
    onlyWhenDark: bool(m.onlyWhenDark, D.motion.onlyWhenDark),
    ignoreAfterOwnS: num(m.ignoreAfterOwnS, 0, 30, 'motion.ignoreAfterOwnS', D.motion.ignoreAfterOwnS),
    look: at('motion.look', () => eventLook(m.look, registry, D.motion.look, 'motion.look.sceneEntityId')),
  };
  if (a.motion.enabled && !a.motionIds.length && !a.triggerIds.length) bad('motion light needs a motion sensor or a trigger', 'motionIds');
  const c = body.curfew === undefined ? {} : body.curfew;
  if (!isObj(c)) bad('curfew must be an object');
  a.curfew = {
    enabled: bool(c.enabled, D.curfew.enabled),
    from: at('curfew.from', () => hhmmOk(c.from === undefined ? D.curfew.from : c.from, 'curfew.from')),
    to: at('curfew.to', () => hhmmOk(c.to === undefined ? D.curfew.to : c.to, 'curfew.to')),
    baseline: oneOf(c.baseline, ['keep', 'off'], 'curfew.baseline', D.curfew.baseline),
    motion: oneOf(c.motion, ['off', 'on'], 'curfew.motion', D.curfew.motion),
  };
  if (a.curfew.from === a.curfew.to) bad('curfew.from and curfew.to must differ', 'curfew.from');

  const evs = body.events === undefined ? [] : body.events;
  if (!Array.isArray(evs) || evs.length > LIMITS.events) bad(`at most ${LIMITS.events} events`);
  const ids = new Set();
  a.events = evs.map((e, i) => {
    if (!isObj(e)) bad('each event must be an object');
    const id = e.id === undefined ? crypto.randomUUID() : e.id;
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id) || ids.has(id)) bad('event id must be unique, 1 to 64 letters, digits, _ or -');
    ids.add(id);
    return {
      id, name: at(`events.${i}.name`, () => name(e.name, 'event name')), from: at(`events.${i}.from`, () => mmddOk(e.from, 'event.from')), to: at(`events.${i}.to`, () => mmddOk(e.to, 'event.to')),
      look: at(`events.${i}.look`, () => eventLook(e.look, registry, undefined, `events.${i}.look.sceneEntityId`)), enabled: bool(e.enabled, true),
    };
  });
  a.nightBelongsToEvening = bool(body.nightBelongsToEvening, D.nightBelongsToEvening);
  return a;
}

// --- darkness ----------------------------------------------------------------------

// Schmitt trigger with a dwell on BOTH edges (core/hysteresis only dwells on the rising one).
// prev {active, since, pend}: active = dark, since = last change, pend = when the opposite reading began (memory only).
// No prev (first start): the readings decide at once, so a restart never waits for a dwell.
// -> {state, dark, hint}   hint 'noLux' when lux mode had no usable reading and the sun decided.
function darkStep(prev, { dark, lux, sunElevationDeg, now }) {
  const sunDark = sunElevationDeg < dark.sunBelowDeg;
  const keep = (active, since, pend, hint) => ({ state: { active, since, pend }, dark: active, hint });
  if (dark.mode !== 'lux') return keep(sunDark, prev && prev.active === sunDark ? prev.since : now, null, null);
  if (typeof lux !== 'number' || !Number.isFinite(lux)) return keep(sunDark, prev && prev.active === sunDark ? prev.since : now, null, 'noLux');
  if (!prev) {
    const active = lux < dark.luxBelow ? true : lux > dark.luxAbove ? false : sunDark; // inside the band: the sun decides
    return keep(active, now, null, null);
  }
  const dwellMs = dark.dwellMin * 60000;
  const wants = prev.active
    ? lux > dark.luxAbove && (!dark.sunGuard || !sunDark) // bright, and (guard) the sun is really up, not our own lamp
    : lux < dark.luxBelow;
  if (!wants) return keep(prev.active, prev.since, null, null);
  const pend = prev.pend == null ? now : prev.pend;
  if (now - pend >= dwellMs) return keep(!prev.active, now, null, null);
  return keep(prev.active, prev.since, pend, null);
}

// --- curfew / events ---------------------------------------------------------------

const toMin = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));

// Half-open [from, to): ends at `to` (the rules' time condition includes its end minute; do not copy that here).
function curfewActive(curfew, nowMs, tz) {
  if (!curfew || !curfew.enabled) return false;
  const f = toMin(curfew.from);
  const t = toMin(curfew.to);
  const m = localMinutes(new Date(nowMs), tz);
  return f < t ? m >= f && m < t : m >= f || m < t;
}

const mmdd = (d) => `${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
const inRange = (k, from, to) => (from <= to ? k >= from && k <= to : k >= from || k <= to);

// First enabled event (list order) whose yearly range contains the local day, both ends inclusive.
// nightBelongsToEvening: until local noon the previous day still counts, so the last night of an event is lit.
function eventFor(area, nowMs, tz) {
  const keys = [mmdd(localDate(new Date(nowMs), tz))];
  if (area.nightBelongsToEvening) keys.push(mmdd(localDate(new Date(nowMs - 12 * 3600000), tz)));
  return (area.events || []).find((e) => e.enabled && keys.some((k) => inRange(k, e.from, e.to))) || null;
}

// --- decision ----------------------------------------------------------------------

// inputs: dark (bool), curfew (the area's curfew object while it is active, else null), event (or null),
// motion {active, until}. First match wins. -> {kind, look, reason:{key,p}}
function decide(area, { dark, curfew = null, event = null, motion = { active: false, until: null } }) {
  const m = area.motion || {};
  const boosts = m.enabled && area.motionIds.length + (area.triggerIds || []).length > 0 && (dark || !m.onlyWhenDark) && !(curfew && curfew.motion === 'off');
  if (boosts && motion.active) return { kind: 'motion', look: m.look, reason: motion.via === 'trigger' ? { key: 'trigger', p: { until: motion.until, name: motion.name } } : { key: 'motion', p: { until: motion.until } } };
  if (!dark) return { kind: 'off', look: offLook(area.baseline.transitionS), reason: { key: 'day', p: {} } };
  if (curfew && curfew.baseline === 'off') return { kind: 'off', look: offLook(area.baseline.transitionS), reason: { key: 'curfewOff', p: {} } };
  if (event) return { kind: 'event', look: event.look, reason: { key: 'event', p: { name: event.name } } };
  return { kind: 'baseline', look: area.baseline, reason: { key: 'baseline', p: m.enabled && curfew && curfew.motion === 'off' ? { noMotion: true } : {} } };
}

// --- lamp targets -------------------------------------------------------------------

// 'switch' | 'dimmer' | 'colour' (hue/saturation) | 'ct' (white tone) | 'level' (brightness only)
function lampKind(entity, attrs = {}, use = 'auto') {
  if (entity.capability === 'switch') return 'switch';
  if (entity.capability === 'dimmer') return 'dimmer';
  if (use === 'colour' || use === 'ct' || use === 'level') return use;
  if (attrs.colorSupported === true || ('hue' in attrs && attrs.colorSupported !== false)) return 'colour';
  if (attrs.minimalColorTemperature !== undefined || attrs.maximumColorTemperature !== undefined || attrs.colorTemperature !== undefined) return 'ct';
  return 'level';
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// Arbiter.command arguments (without entityId/source/actor/reason) for a look. Colour temperature is clamped to the
// lamp's range because the Arbiter rejects values outside it. A look the kind cannot show degrades to brightness only.
function lampTarget(look, kind, attrs = {}) {
  const t = {};
  if (kind === 'switch') t.value = look.level > 0;
  else if (!(look.level > 0)) t.value = 0;
  else {
    t.value = Math.round(look.level) / 100;
    if (kind === 'colour' && look.colour) {
      t.hue = Math.round(look.colour.hue);
      t.saturationLevel = Math.round(look.colour.sat) / 100;
    } else if ((kind === 'colour' || kind === 'ct') && look.ctK) {
      t.colorTemperature = Math.round(clamp(look.ctK, attrs.minimalColorTemperature ?? 1, attrs.maximumColorTemperature ?? 1e6));
    }
  }
  if (look.transitionS > 0) t.transitionMs = Math.round(look.transitionS * 1000);
  return t;
}

// Does the lamp already show this target (restart: send only what differs)? Only compares what the state carries.
function matchesTarget(target, state) {
  if (!state || state.available === false) return false;
  const a = state.attrs || {};
  if (typeof target.value === 'boolean' ? state.value !== target.value : !(typeof state.value === 'number' && Math.abs(state.value - target.value) <= 0.02)) return false;
  if (target.value === 0 || target.value === false) return true;
  if (target.hue !== undefined && typeof a.hue === 'number') {
    const d = Math.abs(a.hue - target.hue) % 360;
    if (Math.min(d, 360 - d) > 5) return false;
  }
  if (target.saturationLevel !== undefined && typeof a.saturationLevel === 'number' && Math.abs(a.saturationLevel - target.saturationLevel) > 0.05) return false;
  if (target.colorTemperature !== undefined && typeof a.colorTemperature === 'number' && Math.abs(a.colorTemperature - target.colorTemperature) > 100) return false;
  return true;
}

// the "last sent" identity of a target: the fade time does not make it a different target
const targetKey = (t) => JSON.stringify({ ...t, transitionMs: undefined });

// --- timeline ----------------------------------------------------------------------

// Segments for one local day (5-minute steps from local midnight to the next local midnight; 23 h / 25 h days work
// because the steps are real milliseconds). No motion; darkness from the sun for both modes (the preview says so).
// elevationAt(ms) is injected so the model stays free of the calendar.
function timeline(area, { date, tz, elevationAt }) {
  const start = zonedMs(date, 0, tz);
  const end = zonedMs(addDays(date.year, date.month, date.day, 1), 0, tz);
  const segs = [];
  for (let t = start; t < end; t += STEP_MS) {
    const cf = curfewActive(area.curfew, t, tz);
    const d = decide(area, { dark: elevationAt(t) < area.dark.sunBelowDeg, curfew: cf ? area.curfew : null, event: eventFor(area, t, tz) });
    const label = d.kind === 'baseline' && cf ? 'curfew' : d.kind;
    const key = `${label}|${JSON.stringify(d.look)}`;
    const last = segs[segs.length - 1];
    if (last && last.key === key) last.toMs = t + STEP_MS;
    else segs.push({ key, label, kind: d.kind, fromMs: t, toMs: t + STEP_MS, look: d.look, reason: d.reason });
  }
  if (segs.length) segs[segs.length - 1].toMs = end;
  return segs.map(({ key, ...s }) => s);
}

// --- text (reason and status codes {key,p} -> household language; same style as climate/text.js) -----

function whatText(target, lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  if (target.value === false || target.value === 0) return T('lighting.what.off');
  if (target.value === true) return T('lighting.what.on');
  const parts = [T('lighting.what.level', { level: Math.round(target.value * 100) })];
  if (target.hue !== undefined) parts.push(T('lighting.what.colour', { hue: target.hue }));
  if (target.colorTemperature !== undefined) parts.push(T('lighting.what.ct', { k: target.colorTemperature }));
  return parts.join(', ');
}

function render(ns, code, lang, tz) {
  if (!code || !code.key) return '';
  const p = { ...(code.p || {}) };
  if (typeof p.until === 'number') p.until = i18n.fmtTime(lang, p.until, tz);
  if (p.target) p.what = whatText(p.target, lang);
  const text = i18n.t(lang, `lighting.${ns}.${code.key}`, p);
  return ns === 'why' && p.noMotion ? `${text} ${i18n.t(lang, 'lighting.why.noMotion')}` : text;
}
const reasonText = (code, lang = i18n.household(), tz = 'UTC') => render('why', code, lang, tz);
const statusText = (code, lang = i18n.household(), tz = 'UTC') => render('st', code, lang, tz);

// why the area is dark or bright right now, for the page; `sense` comes from the controller (names only, never ids)
function senseText(sense, dark, isDark, lang = i18n.household(), tz = 'UTC', now = Date.now()) {
  if (!sense) return '';
  const T = (k, p) => i18n.t(lang, `lighting.sense.${k}`, p);
  const hm = (ms) => i18n.fmtTime(lang, ms, tz);
  const parts = [];
  if (dark.mode === 'lux') {
    parts.push(sense.lux === null ? T('noLux') : T('lux', { lux: i18n.fmtNumber(lang, sense.lux), ago: sense.luxAt === null ? '' : i18n.fmtAgo(lang, sense.luxAt, now), below: i18n.fmtNumber(lang, dark.luxBelow), above: i18n.fmtNumber(lang, dark.luxAbove) }).replace(' ()', ''));
  }
  parts.push(T('sun', { deg: i18n.fmtNumber(lang, sense.sunDeg, 1), limit: i18n.fmtNumber(lang, dark.sunBelowDeg) }));
  parts.push(T(isDark ? 'dark' : 'bright', { since: hm(sense.since) }));
  if (sense.switchAt !== null) parts.push(T(isDark ? 'toBright' : 'toDark', { at: hm(sense.switchAt) }));
  if (sense.seen.length) parts.push(T('motion', { names: sense.seen.join(', ') }));
  return parts.join(' · ');
}

// "16:45 Grundlicht · 23:00 Nachtruhe · 07:35 aus": the leading "off" before the first light is left out
function timelineText(segs, lang = i18n.household(), tz = 'UTC') {
  const shown = segs.filter((s, i) => !(i === 0 && s.kind === 'off'));
  return shown.map((s) => `${i18n.fmtTime(lang, s.fromMs, tz)} ${i18n.t(lang, `lighting.tl.${s.label}`)}`).join(' · ');
}

module.exports = {
  LIMITS, TRIGGER_CAPS, LightingError, defaultArea, validateArea, expandLamps, darkStep, curfewActive, eventFor, decide,
  lampKind, lampTarget, matchesTarget, targetKey, timeline, reasonText, statusText, senseText, timelineText, whatText, offLook,
};
