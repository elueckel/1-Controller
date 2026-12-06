'use strict';

// Quick automations: three small wizards (stairs light, button, brightness) that turn a handful of params
// into ordinary rules. Pure: no I/O, nothing saved here. The routes (lib/web/quickRoutes.js) validate, save
// DISABLED and mark the rules. Safety by construction: only motion/presence/button/illumination sensors and
// switch/dimmer(/colour) lamps are accepted, and only `switch` and `dim` actions are ever generated, so a
// generated rule can neither touch a lock or shutter nor message anyone.
const i18n = require('../core/i18n');

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const SENSOR_CAPS = ['motion', 'presence'];
const LAMP_CAPS = { stairs: ['switch', 'dimmer', 'colour'], brightness: ['switch', 'dimmer', 'colour'], button: ['switch', 'dimmer', 'colour'] };
const label = (e) => (e && (e.alias || e.name)) || '';
const minOf = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const DATE = '2026-06-15'; // a fixed summer day for the scenarios (sun is high at 13:00, below the horizon at 01:00)

// --- checking ----------------------------------------------------------------

function checker(deps) {
  const { registry, groups } = deps;
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  const ent = (id) => { const e = typeof id === 'string' && id.length <= 200 ? registry.get(id) : null; return e && e.present !== false ? e : null; };
  const capOk = (caps, what) => (id) => {
    const e = ent(id);
    if (!e) return `unknown ${what}`;
    return caps.includes(e.capability) ? '' : `${what} must be ${caps.join(' or ')}, not ${e.capability}`;
  };
  // a lamp is one entity or a group (of the same allowed kind, every member allowed); never a lock or shutter
  const lampOk = (caps) => (id) => {
    if (ent(id)) return capOk(caps, 'lamp')(id);
    const g = typeof id === 'string' && id.length <= 200 ? groups.get(id) : null;
    if (!g) return 'unknown lamp';
    return caps.includes(g.kind) && g.members.length && g.members.every((m) => ent(m) && caps.includes(ent(m).capability)) ? '' : `lamp group must be ${caps.join(' or ')}`;
  };
  const ids = (path, v, min, max, ok) => {
    if (v === undefined && min === 0) return [];
    if (!Array.isArray(v) || v.length > 50) { err(path, 'must be a list'); return []; }
    const list = [...new Set(v)];
    if (list.length < min || list.length > max) err(path, `needs ${min} to ${max} entries`);
    list.forEach((id, i) => { const m = typeof id === 'string' ? ok(id) : 'must be text'; if (m) err(`${path}[${i}]`, m); });
    return list.filter((x) => typeof x === 'string');
  };
  const one = (path, v, ok) => { const m = typeof v === 'string' ? ok(v) : 'required'; if (m) { err(path, m); return ''; } return v; };
  const num = (path, v, lo, hi, { int = false, def } = {}) => {
    if (v === undefined || v === null || v === '') { if (def === undefined) err(path, 'required'); return def; }
    const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN;
    if (!Number.isFinite(n) || n < lo || n > hi || (int && !Number.isInteger(n))) { err(path, `must be ${int ? 'a whole number' : 'a number'} from ${lo} to ${hi}`); return def; }
    return n;
  };
  const bool = (path, v, def) => { if (v === undefined) return def; if (typeof v !== 'boolean') { err(path, 'must be true or false'); return def; } return v; };
  const window = (v) => {
    if (v === undefined || v === null) return null;
    if (!v || typeof v !== 'object' || Array.isArray(v) || !HHMM.test(v.from) || !HHMM.test(v.to) || v.from === v.to) { err('window', 'must be null or {from, to} as two different HH:MM times'); return null; }
    return { from: v.from, to: v.to };
  };
  const name = (v, def) => {
    if (v === undefined || v === null || (typeof v === 'string' && !v.trim())) return def;
    if (typeof v !== 'string' || v.trim().length > 80) { err('name', 'must be text of 1 to 80 characters'); return def; }
    return v.trim();
  };
  return { errors, err, ent, capOk, lampOk, ids, one, num, bool, window, name };
}

const CHECKS = {
  stairs(b, c, T) {
    const p = {};
    p.name = c.name(b.name, T('quick.stairs.defaultName'));
    p.sensorIds = c.ids('sensorIds', b.sensorIds, 1, 8, c.capOk(SENSOR_CAPS, 'sensor'));
    p.buttonIds = c.ids('buttonIds', b.buttonIds, 0, 8, c.capOk(['button'], 'button'));
    p.lampIds = c.ids('lampIds', b.lampIds, 1, 8, c.lampOk(LAMP_CAPS.stairs));
    p.minutes = c.num('minutes', b.minutes, 1, 120, { int: true });
    p.keepOn = c.bool('keepOn', b.keepOn, false);
    const d = b.dark === undefined || b.dark === null ? { mode: 'none' } : b.dark;
    p.dark = { mode: 'none' };
    if (!d || typeof d !== 'object' || Array.isArray(d) || !['none', 'lux', 'sun'].includes(d.mode)) c.err('dark.mode', 'must be none, lux or sun');
    else if (d.mode === 'lux') p.dark = { mode: 'lux', luxEntityId: c.one('dark.luxEntityId', d.luxEntityId, c.capOk(['illumination'], 'brightness sensor')), luxBelow: c.num('dark.luxBelow', d.luxBelow, 1, 100000) };
    else if (d.mode === 'sun') p.dark = { mode: 'sun', sunBelowDeg: c.num('dark.sunBelowDeg', d.sunBelowDeg, -18, 20, { def: 0 }) };
    p.window = c.window(b.window);
    p.dimLevel = c.num('dimLevel', b.dimLevel, 1, 100, { int: true, def: 100 });
    p.respectOverride = c.bool('respectOverride', b.respectOverride, true);
    return p;
  },
  button(b, c, T) {
    const p = {};
    p.name = c.name(b.name, T('quick.button.defaultName'));
    p.buttonId = c.one('buttonId', b.buttonId, c.capOk(['button'], 'button'));
    p.lampIds = c.ids('lampIds', b.lampIds, 1, 8, c.lampOk(LAMP_CAPS.button));
    if (!['shortLong', 'toggle'].includes(b.mode)) c.err('mode', 'must be shortLong or toggle');
    p.mode = b.mode === 'toggle' ? 'toggle' : 'shortLong';
    p.level = c.num('level', b.level, 1, 100, { int: true, def: 100 });
    p.respectOverride = c.bool('respectOverride', b.respectOverride, false);
    return p;
  },
  brightness(b, c, T) {
    const p = {};
    p.name = c.name(b.name, T('quick.brightness.defaultName'));
    p.sensorId = c.one('sensorId', b.sensorId, c.capOk(['illumination'], 'brightness sensor'));
    p.onBelow = c.num('onBelow', b.onBelow, 1, 100000);
    p.offAbove = c.num('offAbove', b.offAbove, 1, 100000);
    if (p.onBelow !== undefined && p.offAbove !== undefined && !(p.offAbove > p.onBelow)) c.err('offAbove', 'must be greater than onBelow');
    p.dwellMin = c.num('dwellMin', b.dwellMin, 0, 120, { int: true, def: 5 });
    p.lampIds = c.ids('lampIds', b.lampIds, 1, 8, c.lampOk(LAMP_CAPS.brightness));
    p.level = c.num('level', b.level, 1, 100, { int: true, def: 100 });
    p.window = c.window(b.window);
    p.respectOverride = c.bool('respectOverride', b.respectOverride, false);
    p.restartGuard = c.bool('restartGuard', b.restartGuard, true);
    return p;
  },
};

// -> { errors: [{path,message}], params (normalised, only known keys), warnings: [{code, params}] }
function checkParams(kind, body, deps) {
  const lang = deps.lang || i18n.household();
  const T = (k, p) => i18n.t(lang, k, p);
  if (!Object.hasOwn(CHECKS, kind)) return { errors: [{ path: 'kind', message: 'unknown kind' }], params: {}, warnings: [] };
  const c = checker(deps);
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errors: [{ path: '', message: 'params must be an object' }], params: {}, warnings: [] };
  const params = CHECKS[kind](body, c, T);
  const warnings = [];
  const picked = [...(params.sensorIds || []), ...(params.buttonIds || []), params.buttonId, params.sensorId, params.dark && params.dark.luxEntityId, ...lampsOf(params.lampIds || [], deps).flatMap((l) => l.members.map((m) => m.id))];
  for (const id of new Set(picked.filter(Boolean))) {
    const st = c.ent(id) && deps.registry.getState(id);
    if (st && st.available === false) warnings.push({ code: 'unavailable', params: { name: label(deps.registry.get(id)) } });
  }
  const buttons = [...(params.buttonIds || []), ...(params.buttonId && params.mode !== 'toggle' ? [params.buttonId] : [])];
  for (const id of buttons) {
    const st = c.ent(id) && deps.registry.getState(id);
    if (st && st.attrs && st.attrs.longPress === false) warnings.push({ code: 'noLongPress', params: { name: label(deps.registry.get(id)) } });
  }
  if (params.dark && params.dark.mode === 'sun' && deps.calendar && deps.calendar.location().fallback) warnings.push({ code: 'location', params: {} });
  return { errors: c.errors, params, warnings };
}

// --- building ----------------------------------------------------------------

// lamp ids -> [{id, name, kind: 'switch'|'dim', members: [{id, kind}]}]; a group keeps its id for the actions
// and is expanded to its members for conditions (ponytail: members are frozen at generation time)
function lampsOf(ids, { registry, groups }) {
  const kindOf = (cap) => (cap === 'switch' ? 'switch' : 'dim');
  return ids.map((id) => {
    const e = registry.get(id);
    if (e) return { id, name: label(e), kind: kindOf(e.capability), members: [{ id, kind: kindOf(e.capability), name: label(e) }] };
    const g = groups.get(id);
    if (!g) return null;
    return { id, name: g.name, kind: kindOf(g.kind), members: g.members.map((m) => ({ id: m, kind: kindOf((registry.get(m) || {}).capability || g.kind), name: label(registry.get(m)) })) };
  }).filter(Boolean);
}

const lampOn = (m) => (m.kind === 'switch' ? { kind: 'device', entityId: m.id, op: '=', value: 'true', label: m.name } : { kind: 'device', entityId: m.id, op: '>', value: '0', label: m.name });
// on/off action of one lamp; `extra` (onForMin/recheck) only belongs to an on action
const act = (l, on, level, extra = {}) => (l.kind === 'switch'
  ? { type: 'switch', entityId: l.id, on, label: l.name, ...(on ? extra : {}) }
  : { type: 'dim', entityId: l.id, level: on ? level : 0, label: l.name, ...(on ? extra : {}) });
const timeCond = (w) => ({ kind: 'time', from: w.from, to: w.to });
// terms are AND-ed inside, OR-ed between (the engine lets AND bind before OR)
const flatten = (terms) => terms.flatMap((t, ti) => t.map((c, ci) => (ci > 0 ? { ...c, combine: 'AND' } : ti > 0 ? { ...c, combine: 'OR' } : c)));

const BUILD = {
  stairs(p, T, deps) {
    const nm = (id) => label(deps.registry.get(id));
    const lamps = lampsOf(p.lampIds, deps);
    const triggers = [
      ...p.sensorIds.map((id) => ({ type: 'event', entityId: id, op: '=', to: 'true', label: nm(id) })),
      ...p.buttonIds.map((id) => ({ type: 'keypress', entityId: id, events: ['KEY_PRESS_SHORT', 'KEY_PRESS_LONG_START'], label: nm(id) })),
    ];
    // "light is on" is OR-ed in because a brightness sensor in the stairwell sees the lamp itself
    const gate = [];
    if (p.dark.mode === 'lux') gate.push({ kind: 'device', entityId: p.dark.luxEntityId, op: '<', value: p.dark.luxBelow, label: nm(p.dark.luxEntityId) });
    else if (p.dark.mode === 'sun') gate.push({ kind: 'sunPosition', field: 'elevation', op: '<', value: p.dark.sunBelowDeg });
    if (p.window) gate.push(timeCond(p.window));
    const terms = [];
    if (gate.length) {
      if (p.buttonIds.length) terms.push([{ kind: 'keypress' }]);
      terms.push(gate);
      for (const l of lamps) for (const m of l.members) terms.push([lampOn(m)]);
    }
    // keep-on: no fixed off job; after x minutes the light stays on while a sensor still reports presence
    const dev = (id, i) => ({ kind: 'device', entityId: id, op: '=', value: 'true', label: nm(id), ...(i ? { combine: 'OR' } : {}) });
    const recheck = p.sensorIds.length === 1
      ? { entityId: p.sensorIds[0], op: '=', value: 'true', extendMin: p.minutes }
      : { kind: 'group', extendMin: p.minutes, conditions: p.sensorIds.map(dev) };
    const extra = p.keepOn ? { recheck } : { onForMin: p.minutes };
    return [{ part: 'main', rule: {
      name: p.name, enabled: false, category: T('quick.category'), note: T('quick.note.stairs'), cooldownSeconds: 10, respectOverride: p.respectOverride,
      triggers, branches: [{ label: '', conditions: flatten(terms), actions: lamps.map((l) => act(l, true, p.dimLevel, extra)) }],
    } }];
  },

  button(p, T, deps) {
    const lamps = lampsOf(p.lampIds, deps);
    const trig = (events) => [{ type: 'keypress', entityId: p.buttonId, events, label: label(deps.registry.get(p.buttonId)) }];
    const base = { enabled: false, category: T('quick.category'), note: T('quick.note.button'), cooldownSeconds: 0, respectOverride: p.respectOverride };
    const on = lamps.map((l) => act(l, true, p.level));
    const off = lamps.map((l) => act(l, false, p.level));
    if (p.mode === 'shortLong') {
      return [
        { part: 'on', rule: { ...base, name: T('quick.button.partOn', { name: p.name }), triggers: trig(['KEY_PRESS_SHORT']), branches: [{ label: '', conditions: [], actions: on }] } },
        { part: 'off', rule: { ...base, name: T('quick.button.partOff', { name: p.name }), triggers: trig(['KEY_PRESS_LONG_START']), branches: [{ label: '', conditions: [], actions: off }] } },
      ];
    }
    // toggle: any lamp on -> all off, otherwise (SONST branch) all on
    const anyOn = flatten(lamps.flatMap((l) => l.members).map((m) => [lampOn(m)]));
    return [{ part: 'main', rule: { ...base, name: p.name, triggers: trig(['KEY_PRESS_SHORT']),
      branches: [{ label: '', conditions: anyOn, actions: off }, { label: '', conditions: [], actions: on }] } }];
  },

  // Two plain rules on the lux entity. on: `<` onBelow, off: `>` offAbove, both with dwellS = dwellMin * 60 and
  // hysteresis = offAbove - onBelow, so each rule re-arms only once the value is beyond the other threshold
  // (one switch-on per dusk, one switch-off per dawn). The engine's hysteresis/dwell trigger is a state machine,
  // not an edge detector; see docs/automation.md.
  brightness(p, T, deps) {
    const lamps = lampsOf(p.lampIds, deps);
    const trig = (op, to) => [{ type: 'event', entityId: p.sensorId, op, to, hysteresis: p.offAbove - p.onBelow, dwellS: p.dwellMin * 60, label: label(deps.registry.get(p.sensorId)) }];
    const base = { enabled: false, category: T('quick.category'), note: T('quick.note.brightness'), cooldownSeconds: 60, respectOverride: p.respectOverride };
    return [
      { part: 'on', rule: { ...base, name: T('quick.brightness.partOn', { name: p.name }), triggers: trig('<', p.onBelow),
        branches: [{ label: '', conditions: p.window ? [timeCond(p.window)] : [], actions: lamps.map((l) => act(l, true, p.level)) }] } },
      { part: 'off', rule: { ...base, name: T('quick.brightness.partOff', { name: p.name }), triggers: trig('>', p.offAbove),
        branches: [{ label: '', conditions: [], actions: lamps.map((l) => act(l, false, p.level)) }] } },
    ];
  },
};

// -> [{ part, rule }] for already checked params; `deps` = { registry, groups }
function build(kind, params, lang, deps) {
  if (!Object.hasOwn(BUILD, kind)) throw new Error('unknown kind');
  return BUILD[kind](params, (k, p) => i18n.t(lang || i18n.household(), k, p), deps);
}

// --- scenarios ---------------------------------------------------------------
// Simulator inputs with explicit date/time and values; [{ nameKey, part, input, expect: {fired, branchIndex?} }].
// The simulator ignores dwell times, so dwell handling is covered by the runtime test, not here.

const midInside = (w) => hhmm(Math.round(minOf(w.from) + ((minOf(w.to) - minOf(w.from) + 1440) % 1440) / 2) % 1440);
const midOutside = (w) => hhmm(Math.round(minOf(w.to) + ((minOf(w.from) - minOf(w.to) + 1440) % 1440) / 2) % 1440);

const SCENARIOS = {
  stairs(p, deps) {
    const lamps = lampsOf(p.lampIds, deps);
    const lux = p.dark.mode === 'lux';
    const members = lux || p.dark.mode === 'sun' || p.window ? lamps.flatMap((l) => l.members) : []; // only read by the rule when restricted
    const m1 = p.sensorIds[0];
    const sunOnly = p.dark.mode === 'sun' && !p.window;
    const inside = p.window ? midInside(p.window) : '22:00';
    const values = (o = {}) => ({
      ...Object.fromEntries(p.sensorIds.map((id) => [id, false])),
      ...(lux ? { [p.dark.luxEntityId]: Math.floor(p.dark.luxBelow / 2) } : {}),
      ...Object.fromEntries(members.map((m) => [m.id, m.kind === 'switch' ? false : 0])),
      ...o,
    });
    const day = lux ? { [p.dark.luxEntityId]: p.dark.luxBelow * 2 } : {};
    const lampsOn = Object.fromEntries(members.map((m) => [m.id, m.kind === 'switch' ? true : 0.5]));
    const inp = (time, v, extra = {}) => ({ date: DATE, time, values: values(v), ...extra });
    const yes = { fired: true, branchIndex: 0 };
    const out = [];
    const add = (nameKey, input, expect) => out.push({ nameKey: `quick.sim.stairs.${nameKey}`, part: 'main', input, expect });
    const best = sunOnly ? '01:00' : inside;
    const motion = { [m1]: true };
    if (!lux && p.dark.mode !== 'sun' && !p.window) add('motion', inp(best, motion), yes);
    if (lux) {
      add('motionDark', inp(best, motion), yes);
      add('motionDay', inp(best, { ...motion, ...day }), { fired: false });
      add('motionDayLampOn', inp(best, { ...motion, ...day, ...lampsOn }), yes);
    }
    if (sunOnly) {
      add('sunNight', inp('01:00', motion), yes);
      add('sunDay', inp('13:00', motion), { fired: false });
      add('motionDayLampOn', inp('13:00', { ...motion, ...lampsOn }), yes);
    }
    if (p.window && p.dark.mode !== 'sun') {
      if (!lux) add('motion', inp(best, motion), yes);
      const outT = midOutside(p.window);
      add('outsideWindow', inp(outT, motion), { fired: false });
      add('outsideWindowLampOn', inp(outT, { ...motion, ...lampsOn }), yes);
    }
    if (p.buttonIds.length) {
      const worstT = sunOnly ? '13:00' : p.window ? midOutside(p.window) : inside;
      add('buttonDay', inp(worstT, day, { keypress: { index: p.sensorIds.length, channelEventType: 'KEY_PRESS_SHORT' } }), yes);
    }
    add('unavailable', inp(best, motion, { unavailable: [m1] }), { fired: false });
    add('noMotion', inp(best, {}), { fired: false });
    return out;
  },

  button(p, deps) {
    const members = lampsOf(p.lampIds, deps).flatMap((l) => l.members);
    const off = Object.fromEntries(members.map((m) => [m.id, m.kind === 'switch' ? false : 0]));
    const press = (type) => ({ date: DATE, time: '12:00', values: {}, keypress: { index: 0, channelEventType: type } });
    const add = (nameKey, part, input, expect) => ({ nameKey: `quick.sim.button.${nameKey}`, part, input, expect });
    if (p.mode === 'shortLong') {
      return [
        add('on', 'on', press('KEY_PRESS_SHORT'), { fired: true, branchIndex: 0 }),
        add('off', 'off', press('KEY_PRESS_LONG_START'), { fired: true, branchIndex: 0 }),
        add('noPress', 'on', { date: DATE, time: '12:00', values: {} }, { fired: false }),
      ];
    }
    const first = members[0];
    return [
      add('toggleOff', 'main', { ...press('KEY_PRESS_SHORT'), values: { ...off, [first.id]: first.kind === 'switch' ? true : 0.5 } }, { fired: true, branchIndex: 0 }),
      add('toggleOn', 'main', { ...press('KEY_PRESS_SHORT'), values: off }, { fired: true, branchIndex: 1 }),
      add('noPress', 'main', { date: DATE, time: '12:00', values: off }, { fired: false }),
    ];
  },

  brightness(p) {
    const inside = p.window ? midInside(p.window) : '22:00';
    const inp = (time, lux) => ({ date: DATE, time, values: { [p.sensorId]: lux } });
    const add = (nameKey, part, input, expect) => ({ nameKey: `quick.sim.brightness.${nameKey}`, part, input, expect });
    const out = [
      add('dark', 'on', inp(inside, Math.floor(p.onBelow / 2)), { fired: true, branchIndex: 0 }),
      add('bright', 'on', inp(inside, p.offAbove), { fired: false }),
    ];
    if (p.window) out.push(add('outsideWindow', 'on', inp(midOutside(p.window), Math.floor(p.onBelow / 2)), { fired: false }));
    out.push(add('offBright', 'off', inp(inside, p.offAbove + 1), { fired: true, branchIndex: 0 }), add('offDark', 'off', inp(inside, p.onBelow), { fired: false }));
    return out;
  },
};

function scenarios(kind, params, deps) {
  if (!Object.hasOwn(SCENARIOS, kind)) throw new Error('unknown kind');
  return SCENARIOS[kind](params, deps);
}

// --- summaries -----------------------------------------------------------------
// One line for the list ("Flur, Keller -> Treppenlicht, 3 Min.") and the device names behind it. Works on stored params, so a device
// that was deleted since shows as "(missing)" instead of failing. -> { text, devices: [names of lamps and groups] }
function summarize(kind, params, { registry, groups }, lang) {
  const T = (k, p) => i18n.t(lang || i18n.household(), k, p);
  const p = params || {};
  const name = (id) => { const e = registry.get(id); const g = !e && groups.get(id); return e ? label(e) : g ? g.name : T('quick.sum.missing'); };
  const names = (ids) => (Array.isArray(ids) ? ids : []).map(name);
  const devices = [...new Set(names(p.lampIds))];
  const lamps = devices.join(', ');
  const win = p.window ? T('quick.sum.window', { from: p.window.from, to: p.window.to }) : '';
  let text = '';
  if (kind === 'stairs') {
    const d = p.dark || {};
    const dark = d.mode === 'lux' ? T('quick.sum.darkLux', { lux: d.luxBelow }) : d.mode === 'sun' ? T('quick.sum.darkSun') : '';
    text = T('quick.sum.stairs', { sensors: [...names(p.sensorIds), ...names(p.buttonIds)].join(', '), lamps, minutes: p.minutes }) + (p.keepOn ? T('quick.sum.keepOn') : '') + dark + win;
  } else if (kind === 'button') {
    text = T(p.mode === 'toggle' ? 'quick.sum.button.toggle' : 'quick.sum.button.shortLong', { button: name(p.buttonId), lamps });
  } else if (kind === 'brightness') {
    text = T('quick.sum.brightness', { sensor: name(p.sensorId), on: p.onBelow, off: p.offAbove, lamps }) + win;
  }
  return { text, devices };
}

const KINDS = Object.keys(CHECKS);

module.exports = { KINDS, checkParams, build, scenarios, lampsOf, summarize };
