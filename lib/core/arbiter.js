'use strict';

const crypto = require('crypto');
const fs = require('fs');
const { getSetting, setSetting } = require('./db');
const { endOfDay, hhmm } = require('./time');

const SOURCES = ['manual', 'scene', 'rule', 'climate', 'lighting', 'manager', 'ai'];
const DEFAULT_PRIORITY = { manual: 100, scene: 60, rule: 50, climate: 40, lighting: 50, manager: 30, ai: 10 };
const CONTROLLABLE = new Set(['switch', 'dimmer', 'colour', 'shutter', 'lock', 'setpoint', 'scene']);
const ECHO_WINDOW_MS = { shutter: 180000, lock: 30000, default: 15000 };
const NO_MANUAL = new Set(['setpoint', 'scene']); // a scene's own state flips with its lamps; the lamps carry the leases
const TOL = 0.01;
// only Shelly can stop a running shutter
const canStop = (e) => Boolean(e) && e.capability === 'shutter' && e.connector === 'shelly';
const LOG_KEEP_MS = 30 * 24 * 3600 * 1000;
const DEFAULT_SETTINGS = { detectManual: true, manualHold: { mode: 'duration', minutes: 120 } };

class ArbiterError extends Error {
  constructor(msg, httpStatus = 400) { super(msg); this.httpStatus = httpStatus; }
}

// 'final' = the commanded value arrived, 'between' = a plausible intermediate
// position of a moving actuator, null = not explained by this command.
function parseHint(s) {
  try { return JSON.parse(s); } catch { return null; }
}

function matchEcho(p, value, attrs) {
  if (typeof p.expected !== 'number') return value === p.expected ? 'final' : null;
  if (typeof value !== 'number') return null;
  if (Math.abs(value - p.expected) <= TOL) {
    if (p.tilt == null || (attrs && Math.abs(Number(attrs.tilt) - p.tilt) <= TOL)) return 'final';
  }
  if (value >= Math.min(p.from, p.expected) - TOL && value <= Math.max(p.from, p.expected) + TOL) return 'between';
  return null;
}

class Arbiter {
  constructor({ db, bus, registry, send, getTimeZone = () => 'Europe/Berlin', now = Date.now, log = () => {}, capture = null, logKeepDays = () => 30, expandEcho = () => [], defaults = {} }) {
    // expandEcho(entity) -> entity ids that move as a side effect of commanding `entity` (Hue scene -> member lamps)
    Object.assign(this, { db, bus, registry, send, getTimeZone, now, log, capture, logKeepDays, expandEcho, defaults }); // defaults: app-level overrides of DEFAULT_SETTINGS (index.js: detectManual off), saved values still win
    this.pending = new Map(); // entityId -> Pending[]
    this.leaseMap = new Map();
    for (const r of db.prepare('SELECT * FROM leases').all()) {
      this.leaseMap.set(r.entity_id, {
        entityId: r.entity_id, source: r.source, actor: r.actor, priority: r.priority, until: r.until,
        reason: r.reason, correlationId: r.correlation_id, createdAt: r.created_at,
      });
    }
    bus.on('state.changed', (s) => { try { this._onState(s); } catch (err) { this.log(`arbiter state handler failed: ${err.message}`, 'err'); } });
    bus.on('device.event', (e) => this._cap({ kind: 'channelEvent', deviceId: e.deviceId, channelIndex: e.channelIndex, eventType: e.eventType }));
  }

  _cap(entry) {
    if (!this.capture) return;
    try { this.capture(entry); } catch (err) { this.log(`capture failed: ${err.message}`, 'warn'); }
  }

  _window(entity) {
    const env = Number(process.env.ARBITER_ECHO_WINDOW_MS);
    return env > 0 ? env : ECHO_WINDOW_MS[entity.capability] || ECHO_WINDOW_MS.default;
  }

  // --- settings ---------------------------------------------------------------

  // Read on every state change (detectManual): cached, dropped by setSettings; callers get a copy.
  settings() {
    if (!this._settings) {
      const s = getSetting(this.db, 'arbiter', {});
      this._settings = { ...DEFAULT_SETTINGS, ...this.defaults, ...s, manualHold: { ...DEFAULT_SETTINGS.manualHold, ...s.manualHold } };
    }
    return { ...this._settings, manualHold: { ...this._settings.manualHold } };
  }

  setSettings(patch) {
    const cur = this.settings();
    const next = { ...cur, ...patch, manualHold: { ...cur.manualHold, ...(patch && patch.manualHold) } };
    setSetting(this.db, 'arbiter', next);
    this._settings = null;
    return next;
  }

  holdUntil() {
    const { manualHold } = this.settings();
    return manualHold.mode === 'end_of_day'
      ? endOfDay(this.now(), this.getTimeZone())
      : this.now() + manualHold.minutes * 60000;
  }

  // --- leases -----------------------------------------------------------------

  getLease(entityId) {
    const l = this.leaseMap.get(entityId);
    if (l && l.until != null && l.until <= this.now()) {
      this._dropLease(entityId);
      return null;
    }
    return l || null;
  }

  _dropLease(entityId) {
    this.leaseMap.delete(entityId);
    this.db.prepare('DELETE FROM leases WHERE entity_id = ?').run(entityId);
    this.bus.emit('lease.changed', { entityId, lease: null });
  }

  _setLease(entityId, l) {
    const lease = { entityId, createdAt: this.now(), correlationId: null, ...l };
    this.leaseMap.set(entityId, lease);
    this.db.prepare(`INSERT OR REPLACE INTO leases (entity_id, source, actor, priority, until, reason, correlation_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(entityId, lease.source, lease.actor, lease.priority, lease.until, lease.reason, lease.correlationId, lease.createdAt);
    this.bus.emit('lease.changed', { entityId, lease });
    return lease;
  }

  leases() { return [...this.leaseMap.keys()].map((id) => this.getLease(id)).filter(Boolean); }

  release(entityId) {
    if (!this.getLease(entityId)) return false;
    this._dropLease(entityId);
    return true;
  }

  // --- command log ------------------------------------------------------------

  _toRecord(r) {
    const e = this.registry.get(r.entity_id);
    return {
      correlationId: r.id, entityId: r.entity_id, capability: e ? e.capability : null, entityName: e ? e.alias || e.name : r.entity_id,
      source: r.source, actor: r.actor, priority: r.priority, target: r.target ? JSON.parse(r.target) : null,
      status: r.status, reason: r.reason, path: r.path, createdAt: r.created_at, ackedAt: r.acked_at, echoAt: r.echo_at,
      echoMs: r.echo_at != null ? r.echo_at - r.created_at : null,
      ...(r.hint ? { hint: parseHint(r.hint) } : {}),
    };
  }

  _get(id) { return this._toRecord(this.db.prepare('SELECT * FROM command_log WHERE id = ?').get(id)); }

  _insert(r) {
    this.db.prepare(`INSERT INTO command_log (id, entity_id, source, actor, priority, target, status, reason, path, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.id, r.entityId, r.source, r.actor || null, r.priority, JSON.stringify(r.target), r.status, r.reason || '', r.path || null, this.now());
    this.bus.emit('command.logged', this._get(r.id));
  }

  _update(id, f) {
    const cols = Object.keys(f);
    this.db.prepare(`UPDATE command_log SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...cols.map((c) => f[c]), id);
    this.bus.emit('command.logged', this._get(id));
  }

  history({ entityId, limit = 100 } = {}) {
    const n = Math.min(Math.max(Math.floor(Number(limit)) || 100, 1), 500);
    const rows = entityId
      ? this.db.prepare('SELECT * FROM command_log WHERE entity_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(entityId, n)
      : this.db.prepare('SELECT * FROM command_log ORDER BY created_at DESC, rowid DESC LIMIT ?').all(n);
    return rows.map((r) => this._toRecord(r));
  }

  // display-only; never touches leases, pending or echo matching. Only 'manual' rows can carry a hint.
  annotate(id, hint) {
    const row = this.db.prepare('SELECT status FROM command_log WHERE id = ?').get(id);
    if (!row || row.status !== 'manual') return false;
    this._update(id, { hint: JSON.stringify(hint) });
    return true;
  }

  // --- command ----------------------------------------------------------------

  async command({ entityId, value, stop, latch, tilt, hue, saturationLevel, colorTemperature, effect, gradient, source = 'manual', actor = null, priority, correlationId, respectOverride = true, reason = 'set in admin', holdUntil, transitionMs }) {
    const bad = (m) => { throw new ArbiterError(m); };
    const entity = this.registry.get(entityId);
    if (!entity || !entity.present) bad('unknown entity');
    const state = this.registry.getState(entityId);
    if (!state || state.available === false) bad('entity not available');
    if (!CONTROLLABLE.has(entity.capability)) bad(`capability ${entity.capability} not controllable yet`);
    if (!SOURCES.includes(source)) bad(`unknown source ${source}`);
    if (holdUntil !== undefined && !(Number.isInteger(holdUntil) && holdUntil > this.now() && holdUntil <= this.now() + 31 * 86400000)) bad('holdUntil must be a future time within 31 days');
    const unit = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
    const attrs = state.attrs || {};
    if (stop !== undefined) {
      if (stop !== true || !canStop(entity)) bad('entity cannot stop');
      if (value !== undefined || tilt !== undefined) bad('stop takes no value or tilt');
    } else if (entity.capability === 'switch') {
      if (typeof value !== 'boolean') bad('value must be true or false');
    } else if (entity.capability === 'scene') {
      if (value !== 'active') bad('value must be active');
    } else if (entity.capability === 'lock') {
      // OPEN (pull the latch): only a human press on a latch-flagged tile; rules, chat, tokens never get here (userApi gates it)
      const open = value === 'OPEN' && latch === true && source === 'manual';
      if (value !== 'LOCKED' && value !== 'UNLOCKED' && !open) bad('value must be LOCKED or UNLOCKED');
    } else if (entity.capability === 'setpoint') {
      const lo = attrs.minTemperature ?? 5;
      const hi = attrs.maxTemperature ?? 30;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < lo || value > hi) bad(`value must be a number from ${lo} to ${hi}`);
    } else if (!(entity.capability === 'shutter' && value === undefined && tilt !== undefined) && !unit(value)) {
      bad('value must be a number from 0 to 1');
    }
    if (latch !== undefined && !(latch === true && entity.capability === 'lock' && value === 'OPEN')) bad('latch only applies to OPEN on a lock');
    if (tilt !== undefined) {
      if (entity.capability !== 'shutter' || !state.attrs || state.attrs.tilt === undefined) bad('entity has no tilt');
      if (!unit(tilt)) bad('tilt must be a number from 0 to 1');
    }
    const colourArg = hue !== undefined || saturationLevel !== undefined || colorTemperature !== undefined;
    if (colourArg) {
      if (entity.capability !== 'colour') bad('entity has no colour');
      if (hue !== undefined && colorTemperature !== undefined) bad('hue and colorTemperature are mutually exclusive');
      if (hue !== undefined && !(typeof hue === 'number' && hue >= 0 && hue <= 360)) bad('hue must be a number from 0 to 360');
      if (saturationLevel !== undefined && !unit(saturationLevel)) bad('saturationLevel must be a number from 0 to 1');
      if (colorTemperature !== undefined) {
        const lo = attrs.minimalColorTemperature;
        const hi = attrs.maximumColorTemperature;
        if (!Number.isInteger(colorTemperature) || colorTemperature <= 0 || (lo !== undefined && colorTemperature < lo) || (hi !== undefined && colorTemperature > hi)) bad('colorTemperature must be a positive integer within the lamp range');
      }
    }
    // effect/gradient: only what a Hue scene carries, replayed per lamp (hueScene perLamp)
    if (effect !== undefined || gradient !== undefined) {
      if (entity.connector !== 'hue' || entity.capability !== 'colour') bad('entity has no effects');
      if (source !== 'rule' && source !== 'scene') bad('effect and gradient only come from Hue scene rules');
      const only = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).every((k) => keys.includes(k));
      const pair = (p) => Array.isArray(p) && p.length === 2 && p.every(unit);
      if (effect !== undefined && !(only(effect, ['name', 'xy', 'mirek', 'speed'])
        && typeof effect.name === 'string' && /^[a-z_]{1,32}$/.test(effect.name)
        && (effect.xy === undefined || pair(effect.xy))
        && (effect.mirek === undefined || (Number.isInteger(effect.mirek) && effect.mirek >= 50 && effect.mirek <= 1000))
        && (effect.speed === undefined || unit(effect.speed)))) bad('invalid effect');
      if (gradient !== undefined && !(only(gradient, ['points', 'mode'])
        && Array.isArray(gradient.points) && gradient.points.length >= 2 && gradient.points.length <= 5 && gradient.points.every(pair)
        && (gradient.mode === undefined || (typeof gradient.mode === 'string' && /^[a-z_]{1,40}$/.test(gradient.mode))))) bad('invalid gradient');
    }
    // transitionMs: fade time for lamps (Hue); connectors that do not know it ignore the extra target key
    if (transitionMs !== undefined) {
      if (!['switch', 'dimmer', 'colour', 'scene'].includes(entity.capability)) bad('transitionMs only applies to switch, dimmer, colour and scene');
      if (!Number.isInteger(transitionMs) || transitionMs < 0 || transitionMs > 60000) bad('transitionMs must be an integer from 0 to 60000');
    }
    if (priority === undefined) priority = DEFAULT_PRIORITY[source];
    else if (!Number.isInteger(priority)) bad('priority must be an integer');
    if (correlationId !== undefined && correlationId !== null && correlationId !== '') {
      if (typeof correlationId !== 'string' || !/^[\w-]{1,64}$/.test(correlationId)) bad('correlationId must be a string of letters, digits, _ or - (1 to 64)');
      if (this.db.prepare('SELECT 1 FROM command_log WHERE id = ?').get(correlationId)) bad('correlationId already used');
    }
    const id = correlationId || crypto.randomUUID();
    const target = stop ? { stop: true } : { value, ...(tilt !== undefined ? { tilt } : {}) };
    for (const [k, v] of Object.entries({ hue, saturationLevel, colorTemperature, effect, gradient, transitionMs })) if (v !== undefined) target[k] = v;
    const rec = { id, entityId, source, actor, priority, target };

    const lease = this.getLease(entityId);
    if (lease && source !== 'manual' && respectOverride !== false && priority <= lease.priority) {
      const reason = `skipped: manual override by ${lease.actor || 'someone'} ${lease.until == null ? 'indefinitely' : `until ${hhmm(lease.until, this.getTimeZone())}`}`;
      this._insert({ ...rec, status: 'skipped', reason });
      return { correlationId: id, status: 'skipped', reason, lease };
    }

    // A scene moves its member lamps: refuse while one is under a manual lease (this is the safety, not the caller's job).
    let members = [];
    if (entity.capability === 'scene') {
      try { members = (this.expandEcho(entity) || []).filter((m) => this.registry.get(m)); } catch (err) { this.log(`arbiter expandEcho failed: ${err.message}`, 'warn'); }
      if (source !== 'manual' && respectOverride !== false) {
        for (const m of members) {
          const ml = this.getLease(m);
          if (ml && priority <= ml.priority) {
            const me = this.registry.get(m);
            const reason = `skipped: manual override on ${me.alias || me.name}`;
            this._insert({ ...rec, status: 'skipped', reason });
            return { correlationId: id, status: 'skipped', reason, lease: ml };
          }
        }
      }
    }

    // Registered before sending: DEVICE_CHANGED can arrive before the response.
    const now = this.now();
    const until = now + this._window(entity) + (transitionMs || 0); // the echo can land after the fade
    // a stop has no expected value: any position inside the window is its doing, and it stays 'acked' (never unconfirmed)
    const p = stop ? { correlationId: id, any: true, sentAt: now, until }
      : { correlationId: id, from: state.value, expected: value === undefined ? state.value : value, tilt, sentAt: now, until };
    this._insert({ ...rec, status: 'pending' }); // before pending: a failing insert leaves nothing behind
    if (!this.pending.has(entityId)) this.pending.set(entityId, []);
    this.pending.get(entityId).push(p);
    // {any:true}: any change of a member lamp inside the window is explained by the recall (no false lease)
    for (const m of members) {
      if (!this.pending.has(m)) this.pending.set(m, []);
      this.pending.get(m).push({ correlationId: id, any: true, sentAt: now, until: p.until });
    }
    this._cap({ kind: 'cmd', correlationId: id, entityId, deviceId: entity.deviceId, channelIndex: entity.channelIndex, target });

    try {
      const { path } = await this.send(entity, target, state);
      const cur = this._get(id);
      this._update(id, { acked_at: this.now(), path, ...(cur.status === 'pending' ? { status: 'acked' } : {}) });
      this._cap({ kind: 'ack', correlationId: id, ackMs: this.now() - now });
    } catch (err) {
      for (const m of [entityId, ...members]) this._removePending(m, (x) => x.correlationId === id);
      this._update(id, { status: 'failed', reason: err.message });
      this._cap({ kind: 'fail', correlationId: id, error: err.message });
      return { correlationId: id, status: 'failed', reason: err.message, lease: this.getLease(entityId) };
    }

    if (stop) { // where the earlier moves were heading is never reached now
      const list = this.pending.get(entityId) || [];
      const earlier = list.slice(0, Math.max(0, list.indexOf(p))).filter((x) => !x.any);
      this._removePending(entityId, (x) => earlier.includes(x));
      for (const x of earlier) {
        const r = this._get(x.correlationId);
        if (r.status === 'pending' || r.status === 'acked') this._update(x.correlationId, { status: 'superseded' });
      }
    }

    if (source === 'manual') {
      this._setLease(entityId, {
        source: 'manual', actor: actor || 'admin', priority, until: holdUntil ?? this.holdUntil(), reason, correlationId: id,
      });
    }
    const done = this._get(id);
    return { correlationId: id, status: done.status, reason: done.reason, lease: this.getLease(entityId) };
  }

  _removePending(entityId, pred) {
    const left = (this.pending.get(entityId) || []).filter((x) => !pred(x));
    if (left.length) this.pending.set(entityId, left); else this.pending.delete(entityId);
  }

  // Pending commands past their window never got an echo.
  _expire(entityId) {
    const now = this.now();
    const dead = (this.pending.get(entityId) || []).filter((x) => x.until <= now);
    if (!dead.length) return;
    this._removePending(entityId, (x) => x.until <= now);
    for (const x of dead) {
      if (x.any) continue;
      const r = this._get(x.correlationId);
      if (r.status === 'pending' || r.status === 'acked') this._update(x.correlationId, { status: 'unconfirmed' });
    }
  }

  _onState(s) {
    const e = this.registry.get(s.entityId);
    if (!e || !CONTROLLABLE.has(e.capability)) return;
    const list = this.pending.get(s.entityId) || [];
    this._cap({
      kind: 'state', entityId: s.entityId, deviceId: e.deviceId, channelIndex: e.channelIndex,
      value: s.value, prev: s.prev ? s.prev.value : null, pendingIds: list.map((x) => x.correlationId),
    });
    if (!s.prev || s.prev.available === false || s.available === false) return;

    this._expire(s.entityId);
    const live = this.pending.get(s.entityId) || [];
    let between = false;
    for (let i = live.length - 1; i >= 0; i--) {
      const m = matchEcho(live[i], s.value, s.attrs);
      if (m === 'final') {
        const p = live[i];
        const at = this.now();
        this._removePending(s.entityId, (x) => live.indexOf(x) <= i && !x.any);
        for (const x of live.slice(0, i).filter((y) => !y.any)) { // earlier commands dropped with this echo never get their own
          const r = this._get(x.correlationId);
          if (r.status === 'pending' || r.status === 'acked') this._update(x.correlationId, { status: 'superseded' });
        }
        this._update(p.correlationId, { status: 'echoed', echo_at: at });
        this._cap({ kind: 'echo', correlationId: p.correlationId, sinceCmdMs: at - p.sentAt, match: 'final' });
        return;
      }
      if (m === 'between') between = true;
    }
    if (between) return;
    if (live.some((x) => x.any)) return; // a scene recall explains this change; once its window passes, changes count as manual again

    // ponytail: heuristic, unexplained value change = manual (conservative toward the human); tune with ARBITER_CAPTURE data
    // ponytail: a heating group's setpoint also moves via weekly profile, boost and window-open, so it never takes a lease
    if (!NO_MANUAL.has(e.capability) && s.value !== s.prev.value && this.settings().detectManual) {
      const id = crypto.randomUUID();
      this._setLease(s.entityId, { source: 'manual', actor: 'device', priority: 100, until: this.holdUntil(), reason: 'changed at the device', correlationId: id });
      this._insert({ id, entityId: s.entityId, source: 'manual', actor: 'device', priority: 100, target: { value: s.value }, status: 'manual', reason: 'changed at the device' });
    }
  }

  sweep() {
    for (const id of [...this.leaseMap.keys()]) this.getLease(id);
    for (const id of [...this.pending.keys()]) this._expire(id);
    let keep = LOG_KEEP_MS;
    try { const d = Number(this.logKeepDays()); if (Number.isFinite(d) && d > 0) keep = d * 86400000; } catch { /* default */ }
    this.db.prepare('DELETE FROM command_log WHERE created_at < ?').run(this.now() - keep);
  }
}

function createCapture(file, log) {
  return (entry) => {
    const line = JSON.stringify({ t: Date.now(), ...entry });
    fs.appendFileSync(file, `${line}\n`);
    log(`CAPTURE ${line}`);
  };
}

module.exports = { Arbiter, ArbiterError, matchEcho, CONTROLLABLE, DEFAULT_PRIORITY, canStop, createCapture };
