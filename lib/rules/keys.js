'use strict';

// Wall buttons ("Tasten"): who listens to a key, what each key sent, and the live key-press ring for the admin page /keys.
// Read-only towards the house: no device write, no arbiter. Only three settings rows are written (keys.seen, keys.notes, keys.devices)
// plus display names (registry aliases) of the learned buttons.
// keys.devices = [{ id:'kd-<8 hex>', name, aliases, created, updated, keys:[{ name, short:{entityId,events}|null, long:{entityId,events}|null }] }]
// ("Taster": a multi-button panel learned by the wizard on /keys; the rule editor offers it as a pick list).
// keys.seen = { since, keys: { [entityId]: { last, n, ev: { [eventType]: lastMs } } } } (statistics, lost at most flushMs on a crash)
// keys.notes = { [entityId]: text <= 200 }. The ring is memory only. Admin port only; the user port never sees any of it.
const { getSetting, setSetting } = require('../core/db');
const { DEFAULT_KEYPRESS_EVENTS } = require('./engine');

const MAX_KEYS = 500;
const MAX_EV = 8;
const EVENT_RE = /^[A-Z0-9_]{1,40}$/;
const MAX_DEVICES = 50;
const MAX_DEVICE_KEYS = 12;
const NAME_MAX = 30;
const KEY_NAME_MAX = 24;
const SHORT_EVENTS = ['KEY_PRESS_SHORT'];
// "long" in a rule is ONE event: release (STOP), or START if the key never sends a release. Never KEY_PRESS_LONG (repeats while held) nor both (toggles twice).
const LONG_EVENT_CHOICES = [['KEY_PRESS_LONG_STOP'], ['KEY_PRESS_LONG_START']];
const DEVICE_ID_RE = /^kd-[0-9a-f]{8}$/;
const NOTE_BAD = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/;

// German name for the rule log: the display name, else the HCU name plus the channel (a 6-button panel has six equal names)
function keyLabel(e) {
  if (!e) return '';
  if (e.alias) return e.alias;
  return e.connector === 'hm' && e.channelIndex != null ? `${e.name} (Taste ${e.channelIndex})` : e.name || '';
}

// who reacts to one key: enabled/disabled rules (with their events) and lighting areas
function keyUsers(entityId, { rules = [], areas = [] } = {}) {
  const out = [];
  for (const r of rules) {
    const ts = (r.triggers || []).filter((t) => t.type === 'keypress' && t.entityId === entityId);
    if (!ts.length) continue;
    const events = [...new Set(ts.flatMap((t) => (t.events && t.events.length ? t.events : DEFAULT_KEYPRESS_EVENTS)))];
    out.push({ kind: 'rule', id: r.id, name: r.name, enabled: r.enabled === true, managed: Boolean(r.managedBy), events });
  }
  for (const a of areas) if ((a.triggerIds || []).includes(entityId)) out.push({ kind: 'lighting', id: a.id, name: a.name });
  return out;
}

// the same for all keys at once (one pass per request)
function usersIndex({ rules = [], areas = [] } = {}) {
  const ids = new Set();
  for (const r of rules) for (const t of r.triggers || []) if (t.type === 'keypress' && t.entityId) ids.add(t.entityId);
  for (const a of areas) for (const id of a.triggerIds || []) ids.add(id);
  return new Map([...ids].map((id) => [id, keyUsers(id, { rules, areas })]));
}

// '' = somebody listens; else why nobody does
function logHint(users, eventType) {
  if (users.some((u) => u.kind === 'lighting')) return '';
  const active = users.filter((u) => u.enabled);
  if (active.some((u) => u.events.includes(eventType))) return '';
  if (active.length) return 'otherEvent';
  return users.length ? 'disabledOnly' : 'none';
}

function keyWarnings({ users = [], seen = null, longPress, since = null }) {
  const out = [];
  const active = users.filter((u) => u.kind === 'lighting' || u.enabled);
  const rules = users.filter((u) => u.kind === 'rule' && u.enabled);
  const got = seen ? Object.keys(seen.ev || {}) : [];
  if (active.length && !seen) out.push({ code: 'never', level: 'warn', params: { since } });
  if (seen) {
    for (const u of rules) {
      if (!u.events.some((x) => got.includes(x))) { out.push({ code: 'noEvent', level: 'warn', params: { rule: u.name, want: u.events, got } }); continue; }
      if (u.events.includes('KEY_PRESS_LONG_START') && !got.includes('KEY_PRESS_LONG_START') && got.some((x) => x === 'KEY_PRESS_LONG' || x === 'KEY_PRESS_LONG_STOP')) out.push({ code: 'longStart', level: 'warn', params: { rule: u.name } });
    }
  }
  if (longPress === false && rules.some((u) => u.events.some((x) => x.startsWith('KEY_PRESS_LONG')))) out.push({ code: 'shortOnly', level: 'warn', params: {} });
  if (seen && !users.length) out.push({ code: 'unused', level: 'info', params: {} });
  if (users.length && !active.length) out.push({ code: 'disabledOnly', level: 'info', params: {} });
  return out;
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
const isLongKind = (events) => (events || []).some((x) => String(x).startsWith('KEY_PRESS_LONG'));

// the users of one key, narrowed to what a short or a long press reaches (lighting reacts to every press)
function kindUsers(users, kind) {
  return users.filter((u) => u.kind === 'lighting' || (kind === 'short' ? u.events.includes('KEY_PRESS_SHORT') : isLongKind(u.events)));
}

// Validates a learned panel. -> { ok:true, value:{ name, aliases, keys } } | { ok:false, status, error, code? }
// devices = the stored list, selfId = the panel being replaced (its own names and pairs do not collide with themselves)
function validateKeyDevice(body, { registry, devices = [], selfId = null }) {
  const bad = (error) => ({ ok: false, status: 400, error });
  const conflict = (error, code) => ({ ok: false, status: 409, error, code });
  if (!isObj(body)) return bad('body must be an object');
  for (const k of Object.keys(body)) if (!['name', 'keys', 'aliases'].includes(k)) return bad(`unknown field ${k}`);
  const nameOk = (v, max, what) => {
    if (typeof v !== 'string') return `${what} must be a string`;
    const n = v.trim();
    if (!n || n.length > max) return `${what} must be 1 to ${max} characters`;
    if (NOTE_BAD.test(v)) return `${what} must not contain control or direction characters`;
    return null;
  };
  let e = nameOk(body.name, NAME_MAX, 'name');
  if (e) return bad(e);
  const name = body.name.trim();
  if ('aliases' in body && typeof body.aliases !== 'boolean') return bad('aliases must be true or false');
  if (!Array.isArray(body.keys) || body.keys.length < 1 || body.keys.length > MAX_DEVICE_KEYS) return bad(`keys must be a list of 1 to ${MAX_DEVICE_KEYS}`);
  const pairs = new Set();
  const keys = [];
  let any = false;
  for (const k of body.keys) {
    if (!isObj(k)) return bad('each key must be an object');
    for (const f of Object.keys(k)) if (!['name', 'short', 'long'].includes(f)) return bad(`unknown field ${f}`);
    e = nameOk(k.name, KEY_NAME_MAX, 'key name');
    if (e) return bad(e);
    const out = { name: k.name.trim(), short: null, long: null };
    for (const kind of ['short', 'long']) {
      const slot = k[kind] === undefined ? null : k[kind];
      if (slot === null) continue;
      if (!isObj(slot)) return bad(`${kind} must be an object or null`);
      for (const f of Object.keys(slot)) if (!['entityId', 'events'].includes(f)) return bad(`unknown field ${f}`);
      const okEv = kind === 'short' ? sameList(slot.events, SHORT_EVENTS) : LONG_EVENT_CHOICES.some((c) => sameList(slot.events, c));
      if (!okEv) return bad(`${kind}.events must be ${kind === 'short' ? SHORT_EVENTS[0] : 'KEY_PRESS_LONG_STOP or KEY_PRESS_LONG_START'} only`);
      const ent = typeof slot.entityId === 'string' ? registry.get(slot.entityId) : null;
      if (!ent || ent.capability !== 'button' || ent.present === false) return bad(`${kind}.entityId is not a present button`);
      const pair = `${slot.entityId}|${kind}`;
      if (pairs.has(pair)) return bad(`${kind} of the same channel is used twice`);
      pairs.add(pair);
      out[kind] = { entityId: slot.entityId, events: [...slot.events] };
      any = true;
    }
    keys.push(out);
  }
  if (!any) return bad('at least one short or long press must be learned');
  const others = devices.filter((d) => d.id !== selfId);
  if (others.some((d) => d.name.toLowerCase() === name.toLowerCase())) return conflict('a panel with this name exists', 'nameTaken');
  if (selfId === null && devices.length >= MAX_DEVICES) return conflict(`at most ${MAX_DEVICES} panels`, 'limit');
  for (const d of others) for (const k of d.keys) for (const kind of ['short', 'long']) if (k[kind] && pairs.has(`${k[kind].entityId}|${kind}`)) return conflict('a channel is already part of another panel', 'taken');
  return { ok: true, value: { name, aliases: body.aliases !== false, keys } };
}

// entityId -> display name "<panel> · <key>"; a channel that sits in two keys gets none (ambiguous)
function aliasLabels(dev) {
  const out = new Map();
  const at = new Map();
  dev.keys.forEach((k, i) => {
    for (const kind of ['short', 'long']) {
      const s = k[kind];
      if (!s) continue;
      if (at.has(s.entityId) && at.get(s.entityId) !== i) out.set(s.entityId, null); else { at.set(s.entityId, i); if (!out.has(s.entityId)) out.set(s.entityId, `${dev.name} · ${k.name}`); }
    }
  });
  return out;
}

// Keeps registry aliases in step with a panel (prev/next may be null = created/deleted). An alias the owner typed is never overwritten or reset:
// only an empty alias or one that still equals the label computed earlier is touched. -> { kept: [label of the channels left alone] }
function syncAliases(registry, prev, next) {
  const before = prev && prev.aliases ? aliasLabels(prev) : new Map();
  const after = next && next.aliases ? aliasLabels(next) : new Map();
  const kept = [];
  for (const [id, label] of before) {
    if (!label || after.get(id) === label) continue;
    const e = registry.get(id);
    if (e && e.alias === label) registry.setAlias(id, null);
  }
  for (const [id, label] of after) {
    if (!label) continue;
    const e = registry.get(id);
    if (!e || e.alias === label) continue;
    if (!e.alias || e.alias === before.get(id)) registry.setAlias(id, label); else kept.push(label);
  }
  return { kept };
}

// the panels for the page and the rule editor. keyViewsById: entityId -> the per-key view of keysRoutes (users, warnings, seen ...)
function devicesView(devices, keyViewsById, registry) {
  const slot = (s, kind) => {
    if (!s) return null;
    const v = keyViewsById.get(s.entityId);
    const ent = registry.get(s.entityId);
    if (!v) return { entityId: s.entityId, events: s.events, present: false, deviceName: ent ? ent.name : '', channelIndex: ent ? ent.channelIndex : null, room: ent && ent.room ? ent.room : '', last: null, users: [], warnings: [{ code: 'gone', level: 'warn', params: {} }] };
    return { entityId: s.entityId, events: s.events, present: true, deviceName: v.deviceName, channelIndex: v.channelIndex, room: v.room, last: v.seen ? v.seen.last : null, users: kindUsers(v.users, kind), warnings: v.warnings };
  };
  return devices.map((d) => ({ id: d.id, name: d.name, aliases: d.aliases, created: d.created, updated: d.updated, keys: d.keys.map((k) => ({ name: k.name, short: slot(k.short, 'short'), long: slot(k.long, 'long') })) }));
}

// stored rows can come from a restore: anything that is not a complete panel is dropped
function cleanDevices(row) {
  if (!Array.isArray(row)) return [];
  const slot = (s) => (isObj(s) && typeof s.entityId === 'string' && Array.isArray(s.events) ? { entityId: s.entityId, events: s.events.filter((x) => typeof x === 'string') } : null);
  return row.filter((d) => isObj(d) && typeof d.id === 'string' && DEVICE_ID_RE.test(d.id) && typeof d.name === 'string' && Array.isArray(d.keys))
    .map((d) => ({ id: d.id, name: d.name, aliases: d.aliases === true, created: Number(d.created) || 0, updated: Number(d.updated) || 0,
      keys: d.keys.filter((k) => isObj(k) && typeof k.name === 'string').map((k) => ({ name: k.name, short: slot(k.short), long: slot(k.long) })) }));
}

class KeyLog {
  constructor({ db, bus, registry, now = Date.now, max = 100, mergeMs = 2000, flushMs = 10000 }) {
    Object.assign(this, { db, bus, registry, now, max, mergeMs, flushMs });
    this.ring = [];
    this.seq = 0;
    this.timer = null;
    const row = getSetting(db, 'keys.seen', null);
    this.data = row && typeof row === 'object' && row.keys && typeof row.keys === 'object' ? { since: Number(row.since) || now(), keys: row.keys } : { since: now(), keys: {} };
    if (!row) this.flush();
    this.listener = (e) => { try { this.record(e); } catch { /* a bad event must never break the bus */ } };
    bus.on('device.event', this.listener);
  }

  record(e) {
    if (!e || typeof e.eventType !== 'string' || !EVENT_RE.test(e.eventType)) return;
    const ent = e.entityId ? this.registry.get(e.entityId) : null;
    const known = Boolean(ent && ent.capability === 'button');
    const ts = this.now();
    const entityId = known ? e.entityId : null;
    const connector = String(e.connector || '').slice(0, 40);
    const deviceId = String(e.deviceId == null ? '' : e.deviceId).slice(0, 80);
    const channelIndex = Number.isInteger(e.channelIndex) ? e.channelIndex : null;
    let entry = this.ring.find((x) => x.eventType === e.eventType && (entityId ? x.entityId === entityId : !x.entityId && x.connector === connector && x.deviceId === deviceId && x.channelIndex === channelIndex) && ts - x.lastTs < this.mergeMs);
    if (entry) { entry.count++; entry.lastTs = ts; } else {
      entry = { seq: ++this.seq, ts, lastTs: ts, count: 1, connector, deviceId, channelIndex, entityId, eventType: e.eventType };
      this.ring.push(entry);
      if (this.ring.length > this.max) this.ring.shift();
    }
    if (known) this._seen(entityId, e.eventType, ts);
    this.bus.emit('key.pressed', this.view(entry));
  }

  _seen(id, type, ts) {
    const keys = this.data.keys;
    const k = keys[id] || (keys[id] = { last: 0, n: 0, ev: {} });
    k.last = ts;
    k.n++;
    k.ev[type] = ts;
    const types = Object.keys(k.ev);
    if (types.length > MAX_EV) delete k.ev[types.sort((a, b) => k.ev[a] - k.ev[b])[0]];
    const ids = Object.keys(keys);
    if (ids.length > MAX_KEYS) delete keys[ids.sort((a, b) => keys[a].last - keys[b].last)[0]];
    if (!this.timer) { this.timer = setTimeout(() => { this.timer = null; this.flush(); }, this.flushMs); this.timer.unref(); }
  }

  view(x) {
    const ent = x.entityId ? this.registry.get(x.entityId) : null;
    const sib = ent || this.registry.list().find((e) => e.connector === x.connector && String(e.deviceId) === x.deviceId);
    return { seq: x.seq, ts: x.ts, lastTs: x.lastTs, count: x.count, connector: x.connector, channelIndex: x.channelIndex, entityId: x.entityId, eventType: x.eventType,
      name: ent ? ent.alias || ent.name : '', room: ent ? ent.room || '' : '', device: sib ? sib.name : x.deviceId, known: Boolean(ent) };
  }

  recent() { return this.ring.slice().reverse().map((x) => this.view(x)); }

  seen() { return this.data; }

  notes() { const n = getSetting(this.db, 'keys.notes', {}); return n && typeof n === 'object' ? n : {}; }

  setNote(id, text) {
    const n = { ...this.notes() };
    if (text === null || text === '') delete n[id]; else n[id] = text;
    setSetting(this.db, 'keys.notes', n);
  }

  devices() { return cleanDevices(getSetting(this.db, 'keys.devices', [])); }

  saveDevices(list) { setSetting(this.db, 'keys.devices', list); }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    setSetting(this.db, 'keys.seen', this.data);
  }

  stop() { this.bus.off('device.event', this.listener); this.flush(); }
}

module.exports = { keyLabel, keyUsers, usersIndex, logHint, keyWarnings, KeyLog, NOTE_BAD, MAX_DEVICES, MAX_DEVICE_KEYS, NAME_MAX, KEY_NAME_MAX, LONG_EVENT_CHOICES, DEVICE_ID_RE, kindUsers, validateKeyDevice, aliasLabels, syncAliases, devicesView };
