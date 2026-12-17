'use strict';

// Pure: what the user app may see and do. Entity and rule ids never leave this module's inputs.
const { formatValue, num } = require('../core/format');
const i18n = require('../core/i18n');
const { canStop } = require('../core/arbiter');
const { isWallboxCharge } = require('../connectors/sigenergy/SigenergyConnector');

const RANK = { guest: 0, user: 1, admin: 2 };
const REQUIRED = { everyone: 0, household: 1, admins: 2 };
const WARM = new Set(['light', 'heat', 'power']);

class PressError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

const canSee = (role, visibleTo) => role in RANK && RANK[role] >= (REQUIRED[visibleTo] ?? 2);

// A rule that can open a lock: any lock action whose target is not LOCKED (missing counts as open).
const unlocks = (rule) => Boolean(rule) && (rule.branches || []).some((b) => (b.actions || []).some((a) => Boolean(a) && a.type === 'lock' && a.targetLockState !== 'LOCKED'));

// A rule also counts as unlocking when it writes a variable that an unlocking rule reads (trigger or condition), followed to a
// fixpoint (A sets X, B reads X and sets Y, C reads Y and unlocks: A and B count). Used on every port for guests, Face ID, webhooks,
// chat and publishing. Variables are the only indirection followed: other side channels (a device a rule reacts to, a webhook another
// rule triggers) are not. rules = ruleStore.cachedList().
// Button presses of these connectors are trusted (they come over an authenticated, encrypted link). Every other source - a
// Shelly webhook without login, anything added later, an entity the registry does not know - never unlocks. Fail closed.
const TRUSTED_KEY_SOURCES = new Set(['hm', 'hue']);
const untrustedKeySource = (entity) => !TRUSTED_KEY_SOURCES.has(entity && entity.connector);

const indexes = new WeakMap(); // cachedList() array -> Map varId -> rules that read it (the store hands out a new array after every write)
function readVars(rule) {
  const out = new Set();
  const walk = (o) => {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (!o || typeof o !== 'object') return;
    if (o.kind === 'variable' && typeof o.varId === 'string') out.add(o.varId);
    if (typeof o.entityId === 'string' && o.entityId.startsWith('var:')) out.add(o.entityId.slice(4));
    Object.values(o).forEach(walk);
  };
  walk(rule.triggers);
  (rule.branches || []).forEach((b) => walk(b.conditions));
  // a variable copied into another one through {{var:id}} is read too
  for (const b of rule.branches || []) for (const a of b.actions || []) if (a.type === 'variable') for (const m of String(a.value).matchAll(/\{\{\s*var:([^}]+?)\s*\}\}/g)) out.add(m[1]);
  return out;
}
const writtenVars = (rule) => new Set((rule.branches || []).flatMap((b) => (b.actions || []).filter((a) => a.type === 'variable' && typeof a.varId === 'string').map((a) => a.varId)));
function readersOf(rules) {
  let idx = indexes.get(rules);
  if (idx) return idx;
  idx = new Map();
  for (const r of rules) for (const v of readVars(r)) idx.set(v, [...(idx.get(v) || []), r]);
  indexes.set(rules, idx);
  return idx;
}
// the rule and every rule reached from it through written variables
function reach(rule, rules) {
  if (!rule) return [];
  const idx = readersOf(rules);
  const seen = new Map([[rule.id, rule]]);
  for (const r of seen.values()) for (const v of writtenVars(r)) for (const n of idx.get(v) || []) if (!seen.has(n.id)) seen.set(n.id, n); // a Map also visits entries added while iterating
  return [...seen.values()];
}
// ponytail: test fakes without cachedList only get the direct check
const ruleList = (store) => (store && typeof store.cachedList === 'function' ? store.cachedList() : []);
// ---- presence never unlocks (MAC addresses can be faked by anyone on the WLAN)
// Entity ids a rule reads: triggers, conditions, rechecks, and {{id}} / {{id.attr}} copied into a variable.
function readEntities(rule) {
  const out = new Set();
  const walk = (o) => {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    if (!o || typeof o !== 'object') return;
    if (typeof o.entityId === 'string') out.add(o.entityId);
    Object.values(o).forEach(walk);
  };
  walk(rule.triggers);
  for (const b of rule.branches || []) {
    walk(b.conditions);
    for (const a of b.actions || []) {
      if (!a) continue; // the validator also asks about broken drafts
      walk(a.recheck);
      if (a.type === 'variable') for (const m of String(a.value).matchAll(/\{\{\s*([^}]+?)\s*\}\}/g)) out.add(m[1].split('.')[0]);
    }
  }
  return out;
}
const readsPresence = (rule, registry) => Boolean(rule && registry) && [...readEntities(rule)].some((id) => (registry.get(id) || {}).connector === 'presence');

// Ids of rules that presence reaches: they read it, or read a variable or a device (same channel) that such a rule writes, to a fixpoint.
// ponytail: physical side effects (a lamp changes a light sensor) and Climate/Sunvent driving a device from presence are not followed.
function presenceTainted(rules, { registry, groups, sceneLamps = () => null }) {
  const channel = (e) => `${e.connector}|${e.deviceId}|${e.channelIndex}`;
  const ids = new Set();
  const vars = new Set();
  const devices = new Set();
  const reached = (r) => readsPresence(r, registry) || [...readVars(r)].some((v) => vars.has(v))
    || [...readEntities(r)].some((id) => { const e = registry.get(id); return Boolean(e) && e.capability !== 'button' && devices.has(channel(e)); });
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rules) {
      if (ids.has(r.id) || !reached(r)) continue;
      ids.add(r.id);
      grew = true;
      for (const v of writtenVars(r)) vars.add(v);
      for (const a of (r.branches || []).flatMap((b) => b.actions || [])) {
        if (!a.entityId) continue;
        const group = groups && groups.get(a.entityId);
        const scene = a.type === 'hueScene' ? registry.get(a.entityId) : null;
        const lamps = scene ? (sceneLamps(scene) || []).map((l) => l.entityId) : [];
        for (const id of [...(group ? group.members : [a.entityId]), ...lamps]) { const e = registry.get(id); if (e) devices.add(channel(e)); }
      }
    }
  }
  return ids;
}

const unlocksExternal = (rule, rules) => reach(rule, rules).some(unlocks);
// a variable an unlocking rule reads, directly or through rules that copy it on: never written from outside
const varUnlocksExternal = (varId, rules) => (readersOf(rules).get(varId) || []).some((r) => unlocksExternal(r, rules));

// a switch action on the wallbox, directly or through a group
const switchesWallbox = (rule, registry, groups) => (rule.branches || []).some((b) => (b.actions || []).some((a) => {
  if (!a || a.type !== 'switch') return false;
  const g = !registry.get(a.entityId) && groups && groups.get(a.entityId);
  return (g ? g.members : [a.entityId]).some((id) => isWallboxCharge(registry.get(id)));
}));
const touchesWallbox = (rule, rules, registry, groups) => Boolean(registry) && reach(rule, rules).some((r) => switchesWallbox(r, registry, groups));

// Entity ids a rule's lock actions open (target other than LOCKED). Lock groups are refused at execution (actions.js), so ids are plain locks.
const unlockedIds = (rule) => (rule ? (rule.branches || []).flatMap((b) => (b.actions || []).filter((a) => a.type === 'lock' && a.targetLockState !== 'LOCKED' && a.entityId).map((a) => a.entityId)) : []);
// ids: Set of lock entity ids that need Face ID (settings hm.passkeyLocks)
const unlocksAny = (rule, ids, rules = []) => Boolean(ids && ids.size) && reach(rule, rules).some((r) => unlockedIds(r).some((id) => ids.has(id)));
const varUnlocksAny = (varId, ids, rules) => (readersOf(rules).get(varId) || []).some((r) => unlocksAny(r, ids, rules));

// Could pressing this tile unlock a protected lock? Static (ignores the lock's current state). deps: {registry, ruleStore}
function tileUnlocksProtected(tile, ids, deps) {
  if (!ids || !ids.size) return false;
  const l = tile.link;
  if (l.type === 'scene' || l.type === 'automation') return unlocksAny(deps.ruleStore.get(l.ruleId), ids, ruleList(deps.ruleStore));
  if (l.type !== 'entity' && l.type !== 'fixed') return false;
  const e = ids.has(l.entityId) ? deps.registry.get(l.entityId) : null;
  return Boolean(e) && e.capability === 'lock' && (l.type === 'fixed' ? l.value !== 'LOCKED' : l.action === 'toggle');
}

// Face ID needed: the admin ticked it on a scene button, or the rule opens a flagged lock.
const tileNeedsPasskey = (tile, ids, deps) => (tile.link.type === 'scene' && tile.passkey === true) || tileUnlocksProtected(tile, ids, deps);

// Stricter than unlocks(): any lock action at all. sendsOut: the rule messages people.
const touchesLock = (rule) => Boolean(rule) && (rule.branches || []).some((b) => (b.actions || []).some((a) => a.type === 'lock'));
const sendsOut = (rule) => Boolean(rule) && (rule.branches || []).some((b) => (b.actions || []).some((a) => ['message', 'push', 'email'].includes(a.type)));

const live = (state) => Boolean(state) && state.available !== false;

function isOn(cap, state) {
  if (!live(state)) return false;
  const v = state.value;
  switch (cap) {
    case 'switch': return v === true;
    case 'dimmer':
    case 'colour': return Number(v) > 0;
    case 'shutter': return Number(v) < 0.99;
    case 'lock': return v === 'LOCKED';
    default: return false;
  }
}

function kindOf(link) {
  if (link.type === 'spacer') return 'spacer';
  if (link.type === 'scene') return 'scene';
  if (link.type === 'fixed') return 'fixed';
  if (link.type === 'variable') return 'value';
  if (link.type === 'automation') return 'automation';
  return { toggle: 'toggle', level: 'level', setpoint: 'setpoint' }[link.action] || 'value';
}

const CLIMATE = new Set(['setpoint', 'temperature', 'humidity']);

// ---- shutter quick positions. One source (shutterOf) for what the app is shown and what a press may do.
const SHUTTER_KINDS = ['rollo', 'raffstore', 'markise'];
// updown: true = up and down buttons, 'upOnly' = up only (venetian blind: down is a position), false = none (awning).
// pct is 0 = open .. 100 = closed (HmIP shutter level); awning: 100 = out, 0 = in (owner default, check on a real device).
const SHUTTER_DEFAULTS = {
  rollo: { updown: true, presets: [{ pct: 80 }] },
  raffstore: { updown: 'upOnly', presets: [{ pct: 100, tilt: 0 }, { pct: 100, tilt: 1 }, { pct: 100, tilt: 0.5 }] },
  markise: { updown: false, presets: [{ pct: 100 }, { pct: 0 }] },
};
// pos names the position (the app picks icon and text from it); a press must name the same one, so a tile that changed meanwhile is refused.
const posOf = (kind, q) => (kind === 'raffstore' && typeof q.tilt === 'number' ? (q.tilt <= 0.1 ? 'downOpen' : q.tilt >= 0.9 ? 'downClosed' : 'downTilt')
  : kind === 'markise' ? (q.pct >= 50 ? 'out' : 'in') : 'shade');

// -> null (not a shutter button) | {updown, presets[, kind]}. A stored shutter without kind stays exactly as saved (no pos, no kind).
function shutterOf(tile, entity, state) {
  const l = tile.link;
  if (!entity || entity.capability !== 'shutter' || l.type !== 'entity' || (l.action !== 'toggle' && l.action !== 'level')) return null;
  const sh = tile.shutter;
  if (sh && !sh.kind) return { updown: sh.updown, presets: sh.presets };
  // ponytail: tilt is only known once the device has reported it; until then a venetian blind looks like a roller shutter
  const hasTilt = Boolean(state && state.attrs && state.attrs.tilt !== undefined && state.attrs.tilt !== null);
  const kind = sh ? sh.kind : hasTilt ? 'raffstore' : 'rollo';
  const d = SHUTTER_DEFAULTS[kind];
  const list = sh && sh.presets.length ? sh.presets : d.presets;
  // a device without slats (Shelly) cannot take tilt: those positions drop out
  const presets = list.filter((q) => hasTilt || q.tilt === undefined).map((q) => ({ ...q, pos: posOf(kind, q) }));
  return { kind, updown: sh ? sh.updown : d.updown, presets };
}

// 'energy' | 'climate' | null, from the icon or the backing capability; the entity id itself never leaves.
function groupOf(tile, deps) {
  if (tile.icon === 'power') return 'energy';
  const e = tile.link.entityId && deps && deps.registry ? deps.registry.get(tile.link.entityId) : null;
  return e && CLIMATE.has(e.capability) ? 'climate' : null;
}

// Value tiles get a glyph from what they measure ('value' is the unset default icon). No id leaves.
const GLYPH = { temperature: 'thermo', setpoint: 'thermo', thermostatSetpoint: 'thermo', humidity: 'drop', moisture: 'drop', water: 'drop', contact: 'window', door: 'door', lock: 'lock', illumination: 'sun', motion: 'motion', presence: 'people', rain: 'cloud', wind: 'cloud', power: 'power', energy: 'energy', valve: 'heat' };

const tileView = (tile, deps) => {
  if (tile.link.type === 'spacer') return { kind: 'spacer', ...(tile.size ? { size: tile.size } : {}) }; // no id, label or icon leaves
  const group = groupOf(tile, deps);
  // shutter config is public (labels, percentages, position names); tilt and show.extra stay server-side, extra values come with tileState
  const e = deps && deps.registry && tile.link.entityId ? deps.registry.get(tile.link.entityId) : null;
  const so = deps && deps.registry ? shutterOf(tile, e, e ? deps.registry.getState(e.id) : null) : tile.shutter ? { updown: tile.shutter.updown, presets: tile.shutter.presets } : null;
  const sh = so ? { shutter: { updown: so.kind ? Boolean(so.updown) : so.updown, ...(so.kind ? { kind: so.kind } : {}), presets: so.presets.map((q, i) => ({ i, label: q.label || '', pct: q.pct, ...(so.kind ? { pos: q.pos } : {}) })), ...(canStop(e) ? { stop: true } : {}) } } : {};
  // an icon the admin chose already travels as tile.icon and wins in the app; glyph only fills the unset default
  const glyph = kindOf(tile.link) === 'value' && tile.icon === 'value' && e && GLYPH[e.capability] ? { glyph: GLYPH[e.capability] } : {};
  // confirm: boolean only (the app asks before running a scene that touches a lock); the rule id never leaves
  // plain: the confirm comes only from the admin's tile flag (no lock involved), so the app uses neutral wording
  const lockConfirm = tile.link.type === 'scene' && deps && deps.ruleStore && touchesLock(deps.ruleStore.get(tile.link.ruleId));
  const tileConfirm = tile.link.type === 'scene' && tile.confirm === true;
  const confirm = lockConfirm || tileConfirm ? { confirm: true } : {};
  const plain = !lockConfirm && (tileConfirm || (tile.link.type === 'scene' && tile.passkey === true)) ? { plain: true } : {};
  // passkey: boolean only (the app asks for Face ID before unlocking); no lock id leaves
  const pk = deps && deps.registry && deps.ruleStore && tileNeedsPasskey(tile, deps.passkeyIds, deps) ? { passkey: true } : {};
  // lock: boolean only, by capability (not by icon); the app asks before a lock is unlocked. No id leaves.
  const lk = (tile.link.type === 'entity' || tile.link.type === 'fixed') && deps && deps.registry && (deps.registry.get(tile.link.entityId) || {}).capability === 'lock' ? { lock: true } : {};
  // latch: boolean only (the app dialog offers Open); no id leaves
  const lt = tile.latch === true && lk.lock && tile.link.type === 'entity' && tile.link.action === 'toggle' ? { latch: true } : {};
  return { id: tile.id, label: tile.label, sub: tile.sub || '', icon: tile.icon, kind: kindOf(tile.link), tone: WARM.has(tile.icon) ? 'warm' : 'cool', ...(group ? { group } : {}), ...confirm, ...plain, ...pk, ...lk, ...lt, ...sh, ...glyph, ...(tile.size ? { size: tile.size } : {}) };
};

// The power-reading sibling of a switch/dimmer/shutter entity (same channel). ponytail: field names are HM (currentPowerConsumption) and Shelly (power).
function powerOf(entity, registry) {
  if (!entity || !registry) return null;
  for (const f of ['currentPowerConsumption', 'power']) {
    const id = registry.idFor(entity.connector, entity.deviceId, entity.channelIndex, f);
    const p = id && registry.get(id);
    if (p && p.capability === 'power' && p.present !== false) return p;
  }
  return null;
}
// ponytail: assumes the reading is in W; one decimal below 100 W (the plan's 12,3 W example), whole watts above.
function fmtPower(w, lang) {
  const l = lang || 'en';
  const a = Math.abs(w);
  if (a >= 1000) return `${i18n.fmtNumber(l, Number((w / 1000).toFixed(2)))} kW`;
  return `${i18n.fmtNumber(l, a < 100 ? Math.round(w * 10) / 10 : Math.round(w), a < 100 ? 1 : 0)} W`;
}

// Attribute extras read from the linked entity's state attrs; entity extras from their own state. -> {attr|label, text} or null.
const ATTR_KEY = { actual: 'actualTemperature', humidity: 'humidity', valve: 'valvePosition', window: 'windowState', mode: 'controlMode', tilt: 'tilt' };
function extraOf(x, entity, state, deps, lang) {
  if (x.attr === 'power') {
    const p = powerOf(entity, deps.registry);
    const v = p ? deps.registry.getState(p.id) : null;
    return { attr: 'power', text: p && live(v) && typeof v.value === 'number' && Number.isFinite(v.value) ? fmtPower(v.value, lang) : '' };
  }
  if (x.attr) {
    const v = state && state.attrs ? state.attrs[ATTR_KEY[x.attr]] : undefined;
    if (v === undefined || v === null) return { attr: x.attr, text: '' };
    const n = Number(v);
    const text = x.attr === 'actual' ? `${lang ? i18n.fmtNumber(lang, Number(n.toFixed(2))) : num(n)} °C` : x.attr === 'humidity' ? `${Math.round(n)} %`
      : x.attr === 'valve' || x.attr === 'tilt' ? `${Math.round((n <= 1 ? n * 100 : n))} %` : String(v).replace(/_/g, ' ').toLowerCase();
    return { attr: x.attr, text };
  }
  const e = deps.registry.get(x.entityId);
  if (!e || e.capability === 'lock' || e.capability === 'button') return { label: x.label || '', text: '' };
  const st = deps.registry.getState(e.id);
  return { label: x.label || e.alias || e.name, text: formatValue(e, e.present === false ? { ...st, available: false } : st, lang) };
}

// Valves are 0..1 and rest at 0; an eTRV reports a leftover 0.01, so only > 0.05 counts as open.
const VALVE_OPEN = 0.05;

// Same HCU room (roomId, never the room name), same connector, live. Used by tileState and the panel index.
function roomValves(entity, registry) {
  if (!entity.roomId || typeof registry.list !== 'function') return [];
  return registry.list().filter((v) => v.capability === 'valve' && v.connector === entity.connector && v.roomId === entity.roomId && v.present !== false);
}

// Heating group rule (valvePosition > 0) unchanged; additionally any open valve entity of the room. Boolean only.
function heatingOf(entity, state, registry) {
  if (Number(state.attrs && state.attrs.valvePosition) > 0) return true;
  return roomValves(entity, registry).some((v) => { const st = registry.getState(v.id); return Boolean(st) && st.available !== false && Number(st.value) > VALVE_OPEN; });
}

// deps: {registry, variables, ruleStore}. lang (user port): state texts from the catalogue; without it they stay English (admin preview, tests).
function tileState(tile, deps, lang) {
  const { link } = tile;
  const w = (key, en) => (lang ? i18n.t(lang, `val.${key}`) : en);
  const base = { id: tile.id, on: null, text: '', value: null, min: 0, max: 1, available: true, lastRun: null };
  if (link.type === 'scene') {
    const rule = deps.ruleStore.get(link.ruleId);
    return { ...base, available: Boolean(rule), lastRun: rule ? rule.lastFired || null : null };
  }
  if (link.type === 'automation') {
    const rule = deps.ruleStore.get(link.ruleId);
    return { ...base, available: Boolean(rule), on: rule ? rule.enabled === true : null, text: rule ? (rule.enabled ? w('on', 'On') : w('off', 'Off')) : w('unknown', 'Unknown') };
  }
  if (link.type === 'variable') {
    const v = deps.variables.get(link.varId);
    if (!v) return { ...base, text: w('unknown', 'Unknown'), available: false };
    return { ...base, text: typeof v.value === 'boolean' ? (v.value ? w('yes', 'Yes') : w('no', 'No')) : typeof v.value === 'number' ? (lang ? i18n.fmtNumber(lang, Number(v.value.toFixed(2))) : num(v.value)) : String(v.value) };
  }
  const entity = deps.registry.get(link.entityId);
  const state = entity ? deps.registry.getState(entity.id) : null;
  if (!entity) return { ...base, text: w('unknown', 'Unknown'), available: false };
  const available = entity.present !== false && live(state);
  const out = { ...base, available, text: formatValue(entity, entity.present === false ? { ...state, available: false } : state, lang) };
  if (!available) return withShow(out, tile, entity, state, deps, lang);
  const numeric = ['dimmer', 'colour', 'shutter', 'setpoint'].includes(entity.capability);
  if (numeric && typeof state.value === 'number') out.value = state.value;
  if (entity.capability === 'setpoint') {
    out.min = (state.attrs && state.attrs.minTemperature) ?? 5;
    out.max = (state.attrs && state.attrs.maxTemperature) ?? 30;
    out.heating = heatingOf(entity, state, deps.registry); // boolean only
    // ponytail: humidity 0 % = no sensor in the group, so it is left out; only [{attr,text}], never ids
    const reads = ['actual', 'humidity'].filter((a) => { const v = (state.attrs || {})[ATTR_KEY[a]]; return Number.isFinite(v) && (a !== 'humidity' || v > 0); }).map((a) => extraOf({ attr: a }, entity, state, deps, lang));
    if (reads.length) out.reads = reads;
  }
  if (link.type === 'entity' && (link.action === 'toggle' || link.action === 'level')) out.on = isOn(entity.capability, state);
  return withShow(out, tile, entity, state, deps, lang);
}

function withShow(out, tile, entity, state, deps, lang) {
  if (!tile.show) return out;
  const extra = tile.show.extra.map((x) => extraOf(x, entity, state, deps, lang));
  const big = tile.show.primary === 'actual' ? extraOf({ attr: 'actual' }, entity, state, deps, lang).text : '';
  return { ...out, extra, ...(tile.show.primary ? { big } : {}) };
}

function appModel(panels, role, deps) {
  const seen = new Set();
  const scenes = [];
  const automations = [];
  const out = [];
  for (const p of panels) {
    const values = p.values.filter((t) => canSee(role, t.visibleTo)).map((t) => tileView(t, deps));
    const tiles = p.tiles.filter((t) => canSee(role, t.visibleTo));
    while (tiles.length && tiles[tiles.length - 1].link.type === 'spacer') tiles.pop(); // a spacer at the end of a page is only noise
    for (const t of tiles) if (t.link.type === 'scene' && !seen.has(t.link.ruleId)) { seen.add(t.link.ruleId); scenes.push(tileView(t, deps)); }
    for (const t of tiles) if (t.link.type === 'automation' && !seen.has(`a:${t.link.ruleId}`)) { seen.add(`a:${t.link.ruleId}`); automations.push(tileView(t, deps)); }
    if (values.length || tiles.length) out.push({ id: p.id, name: p.name, rooms: p.rooms, values, tiles: tiles.map((t) => tileView(t, deps)) });
  }
  return { version: deps.version, user: deps.user || null, energy: Boolean(deps.energy), costs: Boolean(deps.costs), climate: Boolean(deps.climate), aiRequests: Boolean(deps.aiRequests), chat: Boolean(deps.chat), panels: out, scenes, automations };
}

const unit = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

// -> {value, tilt} for arbiter.command, or throws PressError.
function pressTarget(tile, entity, state, body = {}) {
  const { link } = tile;
  if (body.stop !== undefined) {
    if (body.stop !== true || !shutterOf(tile, entity, state) || !canStop(entity)) throw new PressError(400, 'cannot stop');
    return { stop: true };
  }
  if (body.preset !== undefined) {
    // human tap on a shutter preset: no entity id from the client, only the index into the tile's own list
    const so = shutterOf(tile, entity, state);
    const q = so && Number.isInteger(body.preset) ? so.presets[body.preset] : null;
    if (!q || entity.capability !== 'shutter' || link.type !== 'entity') throw new PressError(400, 'unknown preset');
    if (q.pos && body.pos !== q.pos) throw new PressError(409, 'tile changed'); // the app showed another position than the tile has now
    return { value: q.pct / 100, ...(q.tilt !== undefined ? { tilt: q.tilt } : {}) };
  }
  if (body.latch !== undefined) {
    // "Open" (pull the latch): only a flagged lock toggle tile; fixed tiles never get OPEN
    if (body.latch !== true || tile.latch !== true || link.type !== 'entity' || link.action !== 'toggle' || entity.capability !== 'lock') throw new PressError(403, 'not allowed');
    return { value: 'OPEN', latch: true };
  }
  if (link.type === 'fixed') return { value: link.value, tilt: link.tilt };
  if (link.type !== 'entity' || link.action === 'none') throw new PressError(403, 'read-only tile');
  const cap = entity.capability;
  if (link.action === 'toggle') {
    const want = typeof body.value === 'boolean' ? body.value : !isOn(cap, state);
    if (cap === 'switch') return { value: want };
    if (cap === 'dimmer' || cap === 'colour') return { value: want ? 1 : 0 };
    if (cap === 'shutter') return { value: want ? 0 : 1 };
    if (cap === 'lock') return { value: want ? 'LOCKED' : 'UNLOCKED' };
    throw new PressError(403, 'read-only tile');
  }
  const v = body.value;
  if (link.action === 'level') {
    if (!unit(v)) throw new PressError(400, 'value must be a number from 0 to 1');
    return { value: v };
  }
  const lo = (state && state.attrs && state.attrs.minTemperature) ?? 5;
  const hi = (state && state.attrs && state.attrs.maxTemperature) ?? 30;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new PressError(400, `value must be a number from ${lo} to ${hi}`);
  return { value: v };
}

module.exports = { readsPresence, presenceTainted, heatingOf, roomValves, unlocks, untrustedKeySource, unlocksExternal, varUnlocksExternal, varUnlocksAny, reach, ruleList, touchesWallbox, unlockedIds, unlocksAny, tileUnlocksProtected, tileNeedsPasskey, touchesLock, sendsOut, RANK, REQUIRED, PressError, canSee, isOn, kindOf, shutterOf, SHUTTER_KINDS, SHUTTER_DEFAULTS, tileView, tileState, appModel, pressTarget, powerOf, fmtPower };
