'use strict';

const crypto = require('crypto');
const { getSetting, setSetting } = require('./db');

const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/; // control and direction characters

// Room merge map {source name: shown name}. One step only: a target is never a source itself (no chains, no cycles).
function validRoomAliases(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('aliases must be an object');
  const entries = Object.entries(map);
  if (entries.length > 200) throw new Error('at most 200 room aliases');
  for (const [from, to] of entries) {
    for (const s of [from, to]) {
      if (typeof s !== 'string') throw new Error('room names must be strings');
      if (!s.trim() || s.trim().length > 80) throw new Error('room names must be 1 to 80 characters');
      if (BAD_CHARS.test(s)) throw new Error('room names must not contain control or direction characters');
      if (s === 'No room') throw new Error('"No room" cannot be merged');
    }
    if (from === to) throw new Error('a room cannot be merged into itself');
    if (Object.hasOwn(map, to)) throw new Error('a target room must not be merged itself');
  }
  return Object.fromEntries(entries);
}

// ponytail: split registry/state store when arbiter or rules need state alone
class Registry {
  constructor({ db, bus, now = Date.now }) {
    this.db = db;
    this.bus = bus;
    this.now = now;
    this.entities = new Map(); // id -> entity
    this.index = new Map();    // connector|deviceId|channelIndex|field -> id
    this.states = new Map();   // id -> state
    this.heard = new Map();    // id -> ms the source last delivered the value, null = the source cannot say. state.ts is the last CHANGE.
    this._sorted = null;       // list() cache; dropped whenever an entity is added or its name/room changes
    this.roomSrc = new Map();  // id -> room name from the source (DB column); e.room is the merged name
    try { this.aliases = validRoomAliases(getSetting(db, 'rooms.aliases', {})); } catch { this.aliases = {}; }
    const rows = db.prepare('SELECT * FROM entities').all();
    for (const r of rows) {
      const e = {
        id: r.id, connector: r.connector, deviceId: r.device_id, channelIndex: r.channel_index,
        field: r.field, capability: r.capability, name: r.name, alias: r.alias,
        roomId: r.room_id, room: this._room(r.room), unit: r.unit, present: r.present === 1,
        createdAt: r.created_at, updatedAt: r.updated_at,
      };
      this.entities.set(e.id, e);
      this.index.set(key(e), e.id);
      this.roomSrc.set(e.id, r.room);
    }
  }

  sync(connector, items, { full = false } = {}) {
    const result = { added: 0, updated: 0, missing: 0 };
    const ts = this.now();
    const seen = new Set();

    for (const it of items || []) {
      const k = `${connector}|${it.deviceId}|${it.channelIndex}|${it.field}`;
      let id = this.index.get(k);
      let e = id && this.entities.get(id);
      const src = it.room || '';
      if (!e) {
        e = {
          id: crypto.randomUUID(), connector, deviceId: it.deviceId, channelIndex: it.channelIndex,
          field: it.field, capability: it.capability, name: it.name, alias: null,
          roomId: it.roomId || null, room: this._room(src), unit: it.unit || '', present: true,
          createdAt: ts, updatedAt: ts,
        };
        this.db.prepare(`INSERT INTO entities (id, connector, device_id, channel_index, field, capability,
          name, alias, room_id, room, unit, present, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 1, ?, ?)`)
          .run(e.id, connector, e.deviceId, e.channelIndex, e.field, e.capability, e.name, e.roomId, src, e.unit, ts, ts);
        this.roomSrc.set(e.id, src);
        this.entities.set(e.id, e);
        this.index.set(k, e.id);
        this._sorted = null;
        this.bus.emit('entity.added', e);
        result.added++;
      } else {
        const next = { name: it.name, room: this._room(src), roomId: it.roomId || null, unit: it.unit || '', capability: it.capability };
        const changed = !e.present || this.roomSrc.get(e.id) !== src || Object.keys(next).some((f) => e[f] !== next[f]);
        if (changed) {
          Object.assign(e, next, { present: true, updatedAt: ts });
          this.roomSrc.set(e.id, src);
          this._sorted = null;
          this.db.prepare(`UPDATE entities SET name=?, room=?, room_id=?, unit=?, capability=?, present=1, updated_at=? WHERE id=?`)
            .run(e.name, src, e.roomId, e.unit, e.capability, ts, e.id);
          this.bus.emit('entity.updated', e);
          result.updated++;
        }
      }
      // ponytail: device type is memory only (no change event, no DB write); empty after a restart until the first HCU sync. Persist later with a migration.
      e.model = it.model || e.model || null;
      seen.add(e.id);
      // it.heardAt: a connector that republishes cached items says when each was really read (null = unknown); without it the publish itself is the delivery
      if (it.available !== false) this.heard.set(e.id, it.heardAt === undefined ? ts : it.heardAt === null ? null : Math.min(it.heardAt, ts));
      this._setState(e.id, { value: it.value, attrs: it.attrs || {}, available: it.available !== false }, ts);
    }

    if (full === true) {
      for (const e of this.entities.values()) {
        if (e.connector !== connector || !e.present || seen.has(e.id)) continue;
        e.present = false;
        e.updatedAt = ts;
        this.db.prepare('UPDATE entities SET present=0, updated_at=? WHERE id=?').run(ts, e.id);
        this.bus.emit('entity.updated', e);
        this._setState(e.id, { available: false }, ts);
        result.missing++;
      }
    }
    return result;
  }

  // Connection lost: values stay (stale) but are no longer live, so the first state after the
  // reconnect has prev.available === false and the arbiter creates no 'manual' lease from it.
  markUnavailable(connector) {
    const ts = this.now();
    for (const e of this.entities.values()) if (e.connector === connector && e.present) this._setState(e.id, { available: false }, ts);
  }

  _setState(id, patch, ts) {
    const prev = this.states.get(id);
    const next = {
      value: 'value' in patch ? patch.value : prev ? prev.value : null,
      attrs: 'attrs' in patch ? patch.attrs : prev ? prev.attrs : {},
      available: patch.available,
      ts,
    };
    if (prev && prev.value === next.value && prev.available === next.available
      && (sameFlat(prev.attrs, next.attrs) || JSON.stringify(prev.attrs) === JSON.stringify(next.attrs))) return;
    this.states.set(id, next);
    this.bus.emit('state.changed', {
      entityId: id, value: next.value, attrs: next.attrs, available: next.available, prev: prev || null, ts,
    });
  }

  _room(src) { return Object.hasOwn(this.aliases, src) ? this.aliases[src] : src; }

  // Merge room names (this plugin only): stored as a setting, entities.room keeps the source name. Throws on a bad map.
  setRoomAliases(map) {
    const clean = validRoomAliases(map);
    setSetting(this.db, 'rooms.aliases', clean);
    this.aliases = clean;
    const changed = [];
    for (const e of this.entities.values()) {
      const room = this._room(this.roomSrc.get(e.id));
      if (room !== e.room) { e.room = room; changed.push(e); }
    }
    this._sorted = null;
    for (const e of changed) this.bus.emit('entity.updated', e);
    return { ...clean };
  }

  roomAliases() { return { ...this.aliases }; }

  roomSources() { return [...new Set([...this.entities.values()].filter((e) => e.present).map((e) => this.roomSrc.get(e.id)).filter((r) => r && r !== 'No room'))].sort((a, b) => a.localeCompare(b)); }

  // Room names that exist (Hue lamps may only be assigned to one of these).
  rooms() { return [...new Set(this.list().filter((e) => e.present && e.room && e.room !== 'No room').map((e) => e.room))].sort((a, b) => a.localeCompare(b)); }

  list() {
    // "No room" sorts last. Sorted once per entity change, a copy is returned so callers may sort/push.
    if (!this._sorted) {
      const rank = (e) => (e.room === 'No room' || e.room === '' ? 1 : 0);
      const label = (e) => e.alias || e.name;
      this._sorted = [...this.entities.values()].sort((a, b) =>
        rank(a) - rank(b) || a.room.localeCompare(b.room) || label(a).localeCompare(label(b)));
    }
    return this._sorted.slice();
  }

  idFor(connector, deviceId, channelIndex, field) {
    return this.index.get(`${connector}|${deviceId}|${channelIndex}|${field}`) || null;
  }

  // Display name for one value. null/'' resets to the HCU name. Returns the entity, null for an unknown id; throws on a bad value.
  setAlias(id, alias) {
    const e = this.entities.get(id);
    if (!e) return null;
    if (alias !== null && typeof alias !== 'string') throw new Error('alias must be a string or null');
    const v = alias === null ? '' : alias.trim();
    if (v.length > 60) throw new Error('alias must be at most 60 characters');
    if (alias !== null && BAD_CHARS.test(alias)) throw new Error('alias must not contain control or direction characters');
    const next = v || null;
    if (next === e.alias) return e;
    const ts = this.now();
    e.alias = next;
    e.updatedAt = ts;
    this._sorted = null;
    this.db.prepare('UPDATE entities SET alias=?, updated_at=? WHERE id=?').run(next, ts, id);
    this.bus.emit('entity.updated', e);
    return e;
  }

  get(id) { return this.entities.get(id) || null; }

  getState(id) { return this.states.get(id) || null; }

  heardAt(id) { return this.heard.get(id) ?? null; }

  snapshot() { return this.list().map((e) => ({ ...e, state: this.getState(e.id) })); }
}

// Cheap "definitely JSON-equal" test for attrs: same keys in the same order, primitive values equal by ===.
// Anything else (nested values, NaN, undefined, a difference) falls back to the JSON comparison, so the
// outcome is exactly the old one and only the common unchanged-attrs case got cheaper.
function sameFlat(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    const k = ka[i];
    if (k !== kb[i]) return false;
    const x = a[k];
    const y = b[k];
    if (x !== y || x === undefined || (typeof x === 'object' && x !== null) || typeof x === 'function') return false;
  }
  return true;
}

function key(e) { return `${e.connector}|${e.deviceId}|${e.channelIndex}|${e.field}`; }

module.exports = { Registry, validRoomAliases, BAD_CHARS };
