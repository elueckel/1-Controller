'use strict';

// Shading preset (setting 'climate.shading'): per facade a close and an open rule, generated from a small config.
// Pure. The rules use the existing event trigger (hysteresis + dwell) on the solarGain.<facade> signal; a null
// (unavailable) gain makes the comparison false, so a missing sensor never moves a blind.

const DEFAULT = { closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true, closedTilt: null, openTilt: null };
const i18n = require('../core/i18n');
// Raffstore mode (optional row field `raffstore`): fixed positions instead of closedLevel/closedTilt/openTilt. Absent = legacy.
const RS_DEFAULT = { tiltPct: 60, sun: 'downTilt', heat: 'downClosed', sunGone: 'downOpen', stormUp: true, frostUp: true };
// Awning mode (optional row field `markise`): extended/retracted levels, optional guards. Wind protection comes from warning.storm only.
const AW_DEFAULT = { extendedLevel: 100, retractedLevel: 0, frostIn: false, nightIn: false, rainEntityId: null };
const POS = { up: { level: 0 }, downClosed: { level: 100, tilt: 100 }, downOpen: { level: 100, tilt: 0 }, downTilt: { level: 100, tilt: 'tiltPct' } };
const KINDS = ['close', 'open', 'protect'];
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const ruleId = (facadeId, kind) => `climate-shade-${facadeId}-${kind}`;

// body -> clean list (defaults filled), or throws
function validateShading(body, { facades, registry, groups }) {
  if (!Array.isArray(body) || body.length > 16) throw new Error('shading must be a list of at most 16');
  const seen = new Set();
  return body.map((s, i) => {
    const w = `shading[${i}]`;
    if (!isObj(s)) throw new Error(`${w} must be an object`);
    for (const k of Object.keys(s)) if (!(k in DEFAULT) && k !== 'raffstore' && k !== 'markise' && k !== 'facadeId' && k !== 'shutterEntityIds') throw new Error(`${w}.${k}: unknown field`);
    if (!facades.some((f) => f.id === s.facadeId)) throw new Error(`${w}.facadeId: unknown facade`);
    if (seen.has(s.facadeId)) throw new Error(`${w}.facadeId is a duplicate`);
    seen.add(s.facadeId);
    const t = s.shutterEntityIds;
    if (typeof t === 'string') {
      const g = groups.get(t);
      if (!g || g.kind !== 'shutter') throw new Error(`${w}.shutterEntityIds: unknown shutter group`);
    } else if (!Array.isArray(t) || !t.length) throw new Error(`${w}.shutterEntityIds must be a list of shutter entities or a group id`);
    else {
      for (const id of t) {
        const e = typeof id === 'string' && registry.get(id);
        if (!e || e.capability !== 'shutter') throw new Error(`${w}.shutterEntityIds: ${id} is not a shutter entity`);
      }
    }
    const out0 = {};
    const { raffstore, markise, ...rest } = s;
    if (markise !== null && markise !== undefined) {
      if (raffstore !== null && raffstore !== undefined) throw new Error(`${w}: raffstore and markise cannot be combined`);
      if (!isObj(markise)) throw new Error(`${w}.markise must be an object`);
      for (const k of Object.keys(markise)) if (!(k in AW_DEFAULT)) throw new Error(`${w}.markise.${k}: unknown field`);
      const aw = { ...AW_DEFAULT, ...markise };
      for (const k of ['extendedLevel', 'retractedLevel']) if (typeof aw[k] !== 'number' || !Number.isFinite(aw[k]) || aw[k] < 0 || aw[k] > 100) throw new Error(`${w}.markise.${k} must be a number from 0 to 100`);
      if (aw.extendedLevel === aw.retractedLevel) throw new Error(`${w}.markise: extendedLevel and retractedLevel must differ`);
      for (const k of ['frostIn', 'nightIn']) if (typeof aw[k] !== 'boolean') throw new Error(`${w}.markise.${k} must be true or false`);
      if (aw.rainEntityId !== null) {
        const e = typeof aw.rainEntityId === 'string' && registry.get(aw.rainEntityId);
        if (!e || e.capability !== 'rain') throw new Error(`${w}.markise.rainEntityId must be empty or a rain sensor entity`);
      }
      out0.markise = aw;
    }
    const out = { ...DEFAULT, ...rest, ...out0 };
    if (raffstore !== null && raffstore !== undefined) {
      if (!isObj(raffstore)) throw new Error(`${w}.raffstore must be an object`);
      for (const k of Object.keys(raffstore)) if (!(k in RS_DEFAULT)) throw new Error(`${w}.raffstore.${k}: unknown field`);
      const rs = { ...RS_DEFAULT, ...raffstore };
      const oneOf = (k, list) => { if (!list.includes(rs[k])) throw new Error(`${w}.raffstore.${k} must be one of ${list.join(', ')}`); };
      oneOf('sun', ['downTilt', 'downClosed', 'downOpen']); oneOf('heat', ['downTilt', 'downClosed', 'downOpen']); oneOf('sunGone', ['up', 'downOpen']);
      if (typeof rs.tiltPct !== 'number' || !Number.isFinite(rs.tiltPct) || rs.tiltPct < 0 || rs.tiltPct > 100) throw new Error(`${w}.raffstore.tiltPct must be a number from 0 to 100`);
      for (const k of ['stormUp', 'frostUp']) if (typeof rs[k] !== 'boolean') throw new Error(`${w}.raffstore.${k} must be true or false`);
      // only a shutter that reports a slat position can be a Raffstore (a roller shutter or Shelly would just drive to 100 %)
      const members = typeof t === 'string' ? groups.get(t).members : t;
      for (const id of members) {
        const st = registry.getState(id);
        if (!st || !st.attrs || st.attrs.tilt === null || st.attrs.tilt === undefined) throw new Error(`${w}.raffstore: ${id} reports no slat position`);
      }
      out.raffstore = rs;
    }
    const num = (k, lo, hi) => { if (typeof out[k] !== 'number' || !Number.isFinite(out[k]) || out[k] < lo || out[k] > hi) throw new Error(`${w}.${k} must be a number from ${lo} to ${hi}`); };
    num('closedLevel', 0, 100); num('closeAboveWm2', 0, 2000); num('openBelowWm2', 0, 2000); num('closeDwellMin', 0, 1440); num('openDwellMin', 0, 1440);
    if (out.openBelowWm2 > out.closeAboveWm2) throw new Error(`${w}.openBelowWm2 must not exceed closeAboveWm2`);
    for (const k of ['closedTilt', 'openTilt']) if (out[k] !== null && (typeof out[k] !== 'number' || !Number.isFinite(out[k]) || out[k] < 0 || out[k] > 100)) throw new Error(`${w}.${k} must be empty or a number from 0 to 100`);
    for (const k of ['onlyWhenWarm', 'skipOnStorm']) if (typeof out[k] !== 'boolean') throw new Error(`${w}.${k} must be true or false`);
    return out;
  });
}

// ids: {gain: {facadeId: entityId}, summerMode, heatExpected, storm} (entity ids or null)
// -> {rules: [draft], skipped: [{id, reason}]}
function buildRules(shading, facades, ids) {
  const rules = [];
  const skipped = [];
  for (const s of shading) {
    const f = facades.find((x) => x.id === s.facadeId);
    const gain = ids.gain[s.facadeId];
    const closeId = ruleId(s.facadeId, 'close');
    const openId = ruleId(s.facadeId, 'open');
    if (isObj(s.markise) && f && gain) { buildAwning(s, f, gain, ids, rules, skipped); continue; }
    if (isObj(s.raffstore) && f && gain) { buildRaffstore(s, f, gain, ids, rules, skipped); continue; }
    const warm = [ids.summerMode, ids.heatExpected].filter(Boolean);
    if (!f || !gain) { skipped.push({ id: closeId, reason: 'no solar gain signal for this facade' }, { id: openId, reason: 'no solar gain signal for this facade' }); continue; }
    if (s.onlyWhenWarm && !warm.length) { skipped.push({ id: closeId, reason: 'no summer mode or heat expected signal' }); }
    const hysteresis = (s.closeAboveWm2 - s.openBelowWm2) / 2;
    const target = typeof s.shutterEntityIds === 'string' ? [s.shutterEntityIds] : s.shutterEntityIds;
    // slatsLevel only when a tilt is set; the rules runtime sends it only to shutters that report a tilt
    const actions = (level, tilt) => target.map((entityId) => ({ type: 'shutter', entityId, level, ...(tilt !== null && tilt !== undefined ? { slatsLevel: tilt } : {}) }));
    const T = (k, p) => i18n.t(i18n.household(), `climate.shade.${k}`, p);
    const dev = (entityId, op, value, combine) => ({ kind: 'device', entityId, op, value, ...(combine ? { combine } : {}) });
    const conditions = [];
    if (s.onlyWhenWarm) {
      // AND binds tighter than OR, so the two warm signals sit in one group
      conditions.push(warm.length > 1
        ? { kind: 'group', conditions: [dev(warm[0], '=', true), dev(warm[1], '=', true, 'OR')] }
        : dev(warm[0], '=', true));
    }
    if (s.skipOnStorm && ids.storm) conditions.push(dev(ids.storm, '!=', true));
    const base = { category: 'Climate', respectOverride: true, enabled: true };
    if (!(s.onlyWhenWarm && !warm.length)) {
      rules.push({ ...base, id: closeId, name: T('closeName', { facade: f.name }),
        note: T('closeNote', { facade: f.name, level: s.closedLevel, wm2: s.closeAboveWm2, dwell: s.closeDwellMin, tilt: s.closedTilt == null ? '' : T('tiltPart', { tilt: s.closedTilt }), warm: s.onlyWhenWarm ? T('warmPart') : '', storm: s.skipOnStorm ? T('stormPart') : '' }),
        triggers: [{ type: 'event', entityId: gain, op: '>', to: s.closeAboveWm2, hysteresis, dwellS: s.closeDwellMin * 60 }],
        branches: [{ conditions, actions: actions(s.closedLevel, s.closedTilt) }] });
    }
    rules.push({ ...base, id: openId, name: T('openName', { facade: f.name }),
      note: T('openNote', { facade: f.name, level: 0, wm2: s.openBelowWm2, dwell: s.openDwellMin, tilt: s.openTilt == null ? '' : T('tiltPart', { tilt: s.openTilt }) }),
      triggers: [{ type: 'event', entityId: gain, op: '<', to: s.openBelowWm2, hysteresis, dwellS: s.openDwellMin * 60 }],
      branches: [{ conditions: [], actions: actions(0, s.openTilt) }] });
  }
  return { rules, skipped };
}

// Raffstore mode of one row. Same trigger/hysteresis as the legacy pair; the warning guards keep a lowering from running into
// a storm/frost. Edge-triggered like the rest: a later heat or a warning that ends changes nothing by itself.
function buildRaffstore(s, f, gain, ids, rules, skipped) {
  const rs = { ...RS_DEFAULT, ...s.raffstore };
  const closeId = ruleId(s.facadeId, 'close');
  const openId = ruleId(s.facadeId, 'open');
  const protectId = ruleId(s.facadeId, 'protect');
  const T = (k, p) => i18n.t(i18n.household(), `climate.shade.${k}`, p);
  const dev = (entityId, op, value, combine) => ({ kind: 'device', entityId, op, value, ...(combine ? { combine } : {}) });
  const orGroup = (list, op, value) => ({ kind: 'group', conditions: list.map((id, i) => dev(id, op, value, i ? 'OR' : undefined)) });
  const target = typeof s.shutterEntityIds === 'string' ? [s.shutterEntityIds] : s.shutterEntityIds;
  const tiltOk = Number.isFinite(rs.tiltPct);
  const known = [rs.sun, rs.heat, rs.sunGone].every((n) => POS[n]) && tiltOk; // a raw restored row can hold anything: skip, never NaN
  if (!known) {
    const reason = 'unknown raffstore position';
    skipped.push({ id: closeId, reason }, { id: openId, reason });
    return;
  }
  const act = (name) => {
    const p = POS[name];
    const tilt = p.tilt === 'tiltPct' ? rs.tiltPct : p.tilt;
    return target.map((entityId) => ({ type: 'shutter', entityId, level: p.level, ...(tilt !== undefined ? { slatsLevel: tilt } : {}) }));
  };
  const warm = [ids.summerMode, ids.heatExpected].filter(Boolean);
  const guards = [];
  if ((s.skipOnStorm || rs.stormUp) && ids.storm) guards.push(dev(ids.storm, '!=', true));
  if (rs.frostUp && ids.frost) guards.push(dev(ids.frost, '!=', true));
  const warmC = [];
  if (s.onlyWhenWarm) warmC.push(warm.length > 1 ? orGroup(warm, '=', true) : dev(warm[0], '=', true));
  const hysteresis = (s.closeAboveWm2 - s.openBelowWm2) / 2;
  const base = { category: 'Climate', respectOverride: true, enabled: true };
  const heatIds = [ids.heat, ids.heatExpected].filter(Boolean);
  const pos = (n) => T(`pos.${n}`, { tilt: rs.tiltPct });
  if (s.onlyWhenWarm && !warm.length) skipped.push({ id: closeId, reason: 'no summer mode or heat expected signal' });
  else {
    const branches = [];
    const twoWay = rs.heat !== rs.sun && heatIds.length > 0;
    if (twoWay) branches.push({ conditions: [...warmC, ...guards, orGroup(heatIds, '=', true)], actions: act(rs.heat) }); // first match wins
    branches.push({ conditions: [...warmC, ...guards], actions: act(rs.sun) });
    rules.push({ ...base, id: closeId, name: T('closeName', { facade: f.name }),
      note: T('rsCloseNote', { facade: f.name, wm2: s.closeAboveWm2, dwell: s.closeDwellMin, sun: pos(rs.sun), heat: twoWay ? T('heatPart', { pos: pos(rs.heat) }) : '', warm: s.onlyWhenWarm ? T('warmPart') : '', storm: (ids.storm && (s.skipOnStorm || rs.stormUp) ? T('stormPart') : '') + (ids.frost && rs.frostUp ? T('frostPart') : '') }),
      triggers: [{ type: 'event', entityId: gain, op: '>', to: s.closeAboveWm2, hysteresis, dwellS: s.closeDwellMin * 60 }],
      branches });
  }
  rules.push({ ...base, id: openId, name: T('openName', { facade: f.name }),
    note: T('rsOpenNote', { facade: f.name, wm2: s.openBelowWm2, dwell: s.openDwellMin, pos: pos(rs.sunGone) }),
    triggers: [{ type: 'event', entityId: gain, op: '<', to: s.openBelowWm2, hysteresis, dwellS: s.openDwellMin * 60 }],
    branches: [{ conditions: rs.sunGone === 'up' ? [] : guards, actions: act(rs.sunGone) }] });
  const warners = [rs.stormUp && ids.storm, rs.frostUp && ids.frost].filter(Boolean);
  if (warners.length) {
    rules.push({ ...base, id: protectId, name: T('protectName', { facade: f.name }),
      note: T('protectNote', { facade: f.name, what: [rs.stormUp && ids.storm ? T('stormWord') : '', rs.frostUp && ids.frost ? T('frostWord') : ''].filter(Boolean).join(' / ') }),
      triggers: warners.map((entityId) => ({ type: 'event', entityId })),
      branches: [{ conditions: [orGroup(warners, '=', true)], actions: act('up') }] });
  } else if (rs.stormUp || rs.frostUp) skipped.push({ id: protectId, reason: 'no storm or frost warning' });
}

// Awning mode of one row (sits on the roof/wall, outranks blinds through a lower threshold). close = extend: never without a
// storm warning entity; protect = retract on storm/frost/rain and ignores a manual pause (respectOverride false); open = retract
// when the sun is gone. Edge-triggered like the rest: nothing re-extends after a warning ends until the next threshold crossing.
function buildAwning(s, f, gain, ids, rules, skipped) {
  const aw = { ...AW_DEFAULT, ...s.markise };
  const closeId = ruleId(s.facadeId, 'close');
  const openId = ruleId(s.facadeId, 'open');
  const protectId = ruleId(s.facadeId, 'protect');
  const T = (k, p) => i18n.t(i18n.household(), `climate.shade.${k}`, p);
  const dev = (entityId, op, value, combine) => ({ kind: 'device', entityId, op, value, ...(combine ? { combine } : {}) });
  const orGroup = (list, op, value) => ({ kind: 'group', conditions: list.map((id, i) => dev(id, op, value, i ? 'OR' : undefined)) });
  const target = typeof s.shutterEntityIds === 'string' ? [s.shutterEntityIds] : s.shutterEntityIds;
  if (![aw.extendedLevel, aw.retractedLevel].every((n) => Number.isFinite(n))) { // a raw restored row can hold anything: skip, never NaN
    const reason = 'unknown awning position';
    skipped.push({ id: closeId, reason }, { id: openId, reason }, { id: protectId, reason });
    return;
  }
  const act = (level) => target.map((entityId) => ({ type: 'shutter', entityId, level }));
  const warm = [ids.summerMode, ids.heatExpected].filter(Boolean);
  const hysteresis = (s.closeAboveWm2 - s.openBelowWm2) / 2;
  const base = { category: 'Climate', enabled: true };
  const first = ids.first && ids.first[s.facadeId];
  const dirUp = aw.retractedLevel < aw.extendedLevel; // entity value 0..1: retracted is the low end
  const frost = aw.frostIn && ids.frost;
  const rain = aw.rainEntityId;
  const warners = [ids.storm, frost, rain].filter(Boolean);
  if (!ids.storm) skipped.push({ id: closeId, reason: 'no storm warning: an awning never extends without wind protection' }, { id: protectId, reason: 'no wind protection' });
  else if (s.onlyWhenWarm && !warm.length) skipped.push({ id: closeId, reason: 'no summer mode or heat expected signal' });
  else {
    const conditions = [];
    if (s.onlyWhenWarm) conditions.push(warm.length > 1 ? orGroup(warm, '=', true) : dev(warm[0], '=', true));
    conditions.push(dev(ids.storm, '!=', true));
    if (frost) conditions.push(dev(ids.frost, '!=', true));
    if (rain) conditions.push(dev(rain, '!=', true));
    rules.push({ ...base, respectOverride: true, id: closeId, name: T('awCloseName', { facade: f.name }),
      note: T('awCloseNote', { facade: f.name, level: aw.extendedLevel, wm2: s.closeAboveWm2, dwell: s.closeDwellMin, warm: s.onlyWhenWarm ? T('warmPart') : '' }),
      triggers: [{ type: 'event', entityId: gain, op: '>', to: s.closeAboveWm2, hysteresis, dwellS: s.closeDwellMin * 60 }],
      branches: [{ conditions, actions: act(aw.extendedLevel) }] });
  }
  rules.push({ ...base, respectOverride: true, id: openId, name: T('awOpenName', { facade: f.name }),
    note: T('awOpenNote', { facade: f.name, level: aw.retractedLevel, wm2: s.openBelowWm2, dwell: s.openDwellMin }),
    triggers: [{ type: 'event', entityId: gain, op: '<', to: s.openBelowWm2, hysteresis, dwellS: s.openDwellMin * 60 }, ...(aw.nightIn ? [{ type: 'astro', event: 'sunset' }] : [])],
    branches: [{ conditions: [], actions: act(aw.retractedLevel) }] });
  if (ids.storm) {
    // protect only checks the first actuator (a retract command goes to all); the 10 min interval re-asks when a command was lost
    const notIn = first ? [dev(first, dirUp ? '>' : '<', Math.round((aw.retractedLevel + (dirUp ? 5 : -5)) * 100) / 10000)] : [];
    rules.push({ ...base, respectOverride: false, cooldownSeconds: 0, id: protectId, name: T('awProtectName', { facade: f.name }),
      note: T('awProtectNote', { facade: f.name, what: [T('stormWord'), frost ? T('frostWord') : '', rain ? T('rainWord') : ''].filter(Boolean).join(' / ') }),
      triggers: [...warners.map((entityId) => ({ type: 'event', entityId })), { type: 'time', mode: 'interval', everyMin: 10 }],
      branches: [{ conditions: [orGroup(warners, '=', true), ...notIn], actions: act(aw.retractedLevel) }] });
  }
}

module.exports = { AW_DEFAULT, isObj, DEFAULT, RS_DEFAULT, POS, KINDS, ruleId, validateShading, buildRules };
