'use strict';

// Starter rules for the sun & ventilation stage (docs/sunvent-spec.md section 10). Pure: request check and rule drafts only.
// Climate validates the drafts with validateRule and saves them SWITCHED OFF; nothing here sends or commands anything.
// Levels are percent as in every rule action (0 = open, larger = more closed); the owner types the positions, the direction
// depends on the actuator.

const KINDS = ['rollo', 'raffstore', 'markise'];
const POSITIONS = { rollo: ['open', 'shade'], raffstore: ['open', 'shade', 'tiltHalf', 'tiltClosed'], markise: ['retracted', 'extended'] };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const bad = (msg, path) => Object.assign(new Error(msg), { path });
const pct = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;

// list of shutter entities or shutter groups (1 to 20, no duplicate); throws an Error with .path (400)
function checkShutters(ids, path, { registry, groups }) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 20) throw bad(`${path} must be a list of 1 to 20 shutter entities or shutter groups`, path);
  ids.forEach((id, i) => {
    const e = typeof id === 'string' && registry.get(id);
    if (e) { if (e.capability !== 'shutter') throw bad(`${id} is not a shutter entity`, `${path}[${i}]`); return; }
    const g = typeof id === 'string' && groups.get(id);
    if (!g || g.kind !== 'shutter' || !g.members.length) throw bad(`${String(id).slice(0, 40)} is not a shutter entity or a shutter group`, `${path}[${i}]`);
  });
  if (new Set(ids).size !== ids.length) throw bad(`${path} has a duplicate`, path);
}

// body -> {kind, entityIds, positions, options}; throws an Error with .path (400)
function parse(body, { registry, groups }) {
  if (!isObj(body)) throw bad('body must be an object', '');
  for (const k of Object.keys(body)) if (!['kind', 'entityIds', 'positions', 'options'].includes(k)) throw bad(`${k}: unknown field`, k);
  if (!KINDS.includes(body.kind)) throw bad(`kind must be one of ${KINDS.join(', ')}`, 'kind');
  const ids = body.entityIds;
  checkShutters(ids, 'entityIds', { registry, groups });
  const pos = body.positions;
  if (!isObj(pos)) throw bad('positions must be an object', 'positions');
  for (const k of Object.keys(pos)) if (!POSITIONS[body.kind].includes(k)) throw bad(`${k}: unknown position`, `positions.${k}`);
  for (const k of POSITIONS[body.kind]) if (!pct(pos[k])) throw bad(`${k} must be a number from 0 to 100`, `positions.${k}`);
  const o = body.options === undefined ? {} : body.options;
  if (!isObj(o)) throw bad('options must be an object', 'options');
  const options = { dayFrom: '07:00', storm: false, frost: false, morning: false, earlyProtect: true, winterOff: false, ...o };
  for (const k of Object.keys(o)) if (!(k in { dayFrom: 1, storm: 1, frost: 1, morning: 1, earlyProtect: 1, winterOff: 1 })) throw bad(`${k}: unknown option`, `options.${k}`);
  if (typeof options.dayFrom !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(options.dayFrom)) throw bad('dayFrom must be HH:MM', 'options.dayFrom');
  for (const k of ['storm', 'frost', 'morning', 'earlyProtect', 'winterOff']) if (typeof options[k] !== 'boolean') throw bad(`${k} must be true or false`, `options.${k}`);
  return { kind: body.kind, entityIds: ids, positions: pos, options };
}

// ctx: {area, ids: {stage, storm, frost} (storm/frost only when the warning entity exists), first (entity id of the first actuator),
//       T (catalogue lookup), req (parse result)} -> {rules: [draft], notes: [code]}
function build({ area, ids, first, T, req }) {
  const { kind, entityIds: targets, positions: p, options: o } = req;
  const notes = [];
  const dev = (entityId, op, value, combine) => ({ kind: 'device', entityId, op, value, ...(combine ? { combine } : {}) });
  const stage = (op, v, combine) => dev(ids.stage, op, v, combine);
  const day = { kind: 'time', from: o.dayFrom, to: '23:59' };
  const act = (level, tilt) => targets.map((entityId) => ({ type: 'shutter', entityId, level, ...(tilt === undefined ? {} : { slatsLevel: tilt }) }));
  // optional FIRST branch: a warning that is on means no action (never a "!= true" condition: a missing warner would block for good)
  const warn = [];
  for (const w of ['storm', 'frost']) {
    if (!o[w]) continue;
    if (!ids[w]) { notes.push(`${w}Missing`); continue; }
    warn.push(dev(ids[w], '=', true, warn.length ? 'OR' : undefined));
  }
  const first0 = warn.length ? [{ label: T('branch.warn'), conditions: warn, actions: [] }] : [];
  const notWinter = o.winterOff && kind === 'markise' ? [{ kind: 'group', conditions: ['spring', 'summer', 'autumn'].map((s, i) => ({ kind: 'season', season: s, ...(i ? { combine: 'OR' } : {}) })) }] : [];
  const base = { category: T('category'), respectOverride: true, enabled: false, cooldownSeconds: 0 };
  const sun = { kind: 'sunPosition', field: 'elevation', op: '>', value: 8 };
  const under = dev(first, p.shade >= p.open ? '<' : '>', Math.round((p.shade || 0) * 100) / 10000, 'OR'); // entity values are 0-1
  const trig = [{ type: 'event', entityId: ids.stage }]; // 'stage changes': no target value
  const nm = (k) => T(`name.${k}`, { area: area.name });
  let branches;
  if (kind === 'rollo') {
    branches = [...first0,
      { label: T('branch.open'), conditions: [stage('=', 0), sun], actions: act(p.open) },
      { label: T('branch.shade'), conditions: [stage('>=', 1), { kind: 'group', conditions: [day, under] }], actions: act(p.shade) }];
  } else if (kind === 'raffstore') {
    const early = o.earlyProtect ? [day] : [];
    branches = [...first0,
      { label: T('branch.open'), conditions: [stage('=', 0), sun], actions: act(p.open) },
      { label: T('branch.half'), conditions: [{ kind: 'group', conditions: [stage('=', 1), stage('=', 2, 'OR')] }, ...early], actions: act(p.shade, p.tiltHalf) },
      { label: T('branch.closed'), conditions: [stage('=', 3), ...early], actions: act(p.shade, p.tiltClosed) }];
  } else {
    branches = [...first0,
      { label: T('branch.in'), conditions: [stage('=', 0)], actions: act(p.retracted) },
      { label: T('branch.out'), conditions: [stage('>=', 1), day, ...notWinter], actions: act(p.extended) }];
  }
  const rules = [{ ...base, id: `sunvent-${area.id}-${kind}`, name: nm(kind), note: T(`note.${kind}`, { area: area.name, from: o.dayFrom }), triggers: trig, branches }];
  if (o.morning) {
    const m = kind === 'markise' ? [{ label: T('branch.out'), conditions: [stage('>=', 1), ...notWinter], actions: act(p.extended) }]
      : kind === 'raffstore' ? [{ label: T('branch.closed'), conditions: [stage('=', 3)], actions: act(p.shade, p.tiltClosed) }, { label: T('branch.half'), conditions: [stage('>=', 1)], actions: act(p.shade, p.tiltHalf) }]
        : [{ label: T('branch.shade'), conditions: [stage('>=', 1)], actions: act(p.shade) }];
    rules.push({ ...base, id: `sunvent-${area.id}-${kind}-morning`, name: nm('morning'), note: T('note.morning', { area: area.name, from: o.dayFrom }),
      triggers: [{ type: 'time', mode: 'daily', at: o.dayFrom }], branches: [...first0, ...m] });
  }
  return { rules, notes };
}

// --- ventilation: windows are shutter entities too (docs/sunvent-vent-plan.md, phase L2) ----------------------------
// body {topEntityIds, bottomEntityIds?, positions: {topClosed, topHalf, topOpen, bottomClosed?, bottomOpen?, bottomHalf? (optional)}, options: {storm?, recheck?}}
function parseVent(body, { registry, groups }) {
  if (!isObj(body)) throw bad('body must be an object', '');
  for (const k of Object.keys(body)) if (!['topEntityIds', 'bottomEntityIds', 'positions', 'options'].includes(k)) throw bad(`${k}: unknown field`, k);
  checkShutters(body.topEntityIds, 'topEntityIds', { registry, groups });
  const bottom = body.bottomEntityIds === undefined || body.bottomEntityIds === null ? [] : body.bottomEntityIds;
  if (bottom.length || !Array.isArray(bottom)) checkShutters(bottom, 'bottomEntityIds', { registry, groups });
  const all = [...body.topEntityIds, ...bottom];
  if (new Set(all).size !== all.length) throw bad('a window is in the upper and the lower list', 'bottomEntityIds');
  const pos = body.positions;
  if (!isObj(pos)) throw bad('positions must be an object', 'positions');
  const keys = bottom.length ? ['topClosed', 'topHalf', 'topOpen', 'bottomClosed', 'bottomOpen'] : ['topClosed', 'topHalf', 'topOpen'];
  for (const k of Object.keys(pos)) if (!keys.includes(k) && !(bottom.length && k === 'bottomHalf')) throw bad(`${k}: unknown position`, `positions.${k}`);
  for (const k of keys) if (!pct(pos[k])) throw bad(`${k} must be a number from 0 to 100`, `positions.${k}`);
  if (pos.bottomHalf !== undefined && !pct(pos.bottomHalf)) throw bad('bottomHalf must be a number from 0 to 100', 'positions.bottomHalf');
  if (pos.topClosed === pos.topOpen) throw bad('topClosed and topOpen must differ', 'positions.topOpen');
  if (bottom.length && pos.bottomClosed === pos.bottomOpen) throw bad('bottomClosed and bottomOpen must differ', 'positions.bottomOpen');
  const o = body.options === undefined ? {} : body.options;
  if (!isObj(o)) throw bad('options must be an object', 'options');
  for (const k of Object.keys(o)) if (!['storm', 'recheck'].includes(k)) throw bad(`${k}: unknown option`, `options.${k}`);
  const options = { storm: false, recheck: true, ...o };
  for (const k of ['storm', 'recheck']) if (typeof options[k] !== 'boolean') throw bad(`${k} must be true or false`, `options.${k}`);
  return { topEntityIds: body.topEntityIds, bottomEntityIds: bottom, positions: pos, options };
}

// ctx: {vent, ids: {top, bottom, allowed, storm} (storm only when the warning entity exists), windows ([{entityId, bottom: boolean}], groups resolved),
//       T (catalogue lookup), req (parseVent result)} -> {rules: [draft], notes: [code]}
// Three rules, all switched off: the upper windows, the lower windows, and the safety rule that closes everything (it ignores a manual lock
// on purpose: closing against rain must not be skipped).
function buildVent({ vent, ids, windows, T, req }) {
  const { topEntityIds: tops, bottomEntityIds: bottoms, positions: p, options: o } = req;
  const notes = [];
  const dev = (entityId, op, value, combine) => ({ kind: 'device', entityId, op, value, ...(combine ? { combine } : {}) });
  const act = (list, level) => list.map((entityId) => ({ type: 'shutter', entityId, level }));
  const stormOn = o.storm && ids.storm ? dev(ids.storm, '=', true) : null;
  if (o.storm && !ids.storm) notes.push('stormMissing');
  const nm = (k) => T(`name.${k}`, { area: vent.name });
  const base = { category: T('category'), enabled: false, cooldownSeconds: 0 };
  const rules = [{
    ...base, id: `sunvent-vent-${vent.id}-top`, name: nm('top'), note: T('note.top', { area: vent.name }), respectOverride: true,
    triggers: [{ type: 'event', entityId: ids.top }],
    branches: [
      ...(stormOn ? [{ label: T('branch.warn'), conditions: [stormOn], actions: [] }] : []), // a warning that is on: no action (never "!=")
      { label: T('branch.closed'), conditions: [dev(ids.top, '=', 0)], actions: act(tops, p.topClosed) },
      { label: T('branch.half'), conditions: [dev(ids.top, '=', 50)], actions: act(tops, p.topHalf) },
      { label: T('branch.open'), conditions: [dev(ids.top, '=', 100)], actions: act(tops, p.topOpen) },
    ],
  }];
  if (bottoms.length) {
    rules.push({
      ...base, id: `sunvent-vent-${vent.id}-bottom`, name: nm('bottom'), note: T('note.bottom', { area: vent.name }), respectOverride: true,
      triggers: [{ type: 'event', entityId: ids.bottom }],
      branches: [
        ...(stormOn ? [{ label: T('branch.warn'), conditions: [stormOn], actions: [] }] : []),
        { label: T('branch.closed'), conditions: [dev(ids.bottom, '=', 0)], actions: act(bottoms, p.bottomClosed) },
        ...(p.bottomHalf !== undefined ? [{ label: T('branch.half'), conditions: [dev(ids.bottom, '=', 50)], actions: act(bottoms, p.bottomHalf) }] : []),
        { label: T('branch.open'), conditions: [dev(ids.bottom, '=', 100)], actions: act(bottoms, p.bottomOpen) },
      ],
    });
  }
  const triggers = [{ type: 'event', entityId: ids.allowed }];
  if (stormOn) triggers.push({ type: 'event', entityId: ids.storm });
  if (o.recheck) triggers.push({ type: 'time', mode: 'interval', everyMin: 10 }); // commands can fail while the HCU is away: ask again
  const stop = { kind: 'group', conditions: [dev(ids.allowed, '=', false), ...(stormOn ? [dev(ids.storm, '=', true, 'OR')] : [])] };
  // any window (groups resolved) not closed; entity values are 0-1. A lower window open while the first upper one is shut must close too.
  const notClosed = { kind: 'group', conditions: windows.map((w, i) => {
    const c = w.bottom ? p.bottomClosed : p.topClosed;
    const o = w.bottom ? p.bottomOpen : p.topOpen;
    return dev(w.entityId, c >= o ? '<' : '>', Math.round(c * 100) / 10000, i ? 'OR' : undefined);
  }) };
  rules.push({
    ...base, id: `sunvent-vent-${vent.id}-safety`, name: nm('safety'), note: T('note.safety', { area: vent.name }), respectOverride: false,
    triggers,
    branches: [{ label: T('branch.safety'), conditions: [stop, notClosed], actions: [...act(tops, p.topClosed), ...act(bottoms, p.bottomClosed)] }],
  });
  return { rules, notes };
}

module.exports = { KINDS, parse, build, parseVent, buildVent };
