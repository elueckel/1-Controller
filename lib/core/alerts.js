'use strict';

// Proactive alerts, derived live from state on every tick. Only first_seen / ack / snooze are stored (alert_state).
// Read-only by design: an alert never runs a command and never touches the arbiter's leases.
const crypto = require('node:crypto');
const { PROBLEM } = require('../climate/climate');
const i18n = require('./i18n');
const { inWindow } = require('../rules/engine');
const { localMinutes } = require('./astro');
const { getSetting, setSetting } = require('./db');

const DEFAULTS = { enabled: true, unreachableMin: 15, windowMin: 10, hcuOfflineMin: 5, overrideHours: 24, windowIgnore: [], windowQuiet: null };
const minOf = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const HOUR = 3600000;
const MIN = 60000;
const EXPECTED_KEY = 'alerts.expectedOffline'; // { 'connector|deviceId': sinceMs }: devices the owner knows are off (no ack: that is lost when the alert row is cleared)
const EXPECTED_MAX = 500;
// ponytail: hue key = resource id, so a multi-sensor Hue device gets one mark per resource
const EXPECTABLE = new Set(['hm', 'shelly', 'hue']);
const SNOOZE_HOURS = [1, 24, 168];
const DEVICE_KINDS = new Set(['battery', 'unreach', 'window']);
const WEATHER = { 'warning.heat': ['weather.heat', 'warn'], 'warning.frost': ['weather.frost', 'warn'], 'warning.storm': ['weather.storm', 'err'], 'warning.stale': ['weather.stale', 'warn'] };

class AlertError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

class Alerts {
  constructor({ db, registry, arbiter, getStatus = () => ({}), climate, panels, notify, bus, now = Date.now, setting = () => ({}), canSee = null, timeZone = () => undefined }) {
    Object.assign(this, { db, registry, arbiter, getStatus, climate, panels, notify, bus, now, setting, timeZone });
    this.canSee = canSee || require('../panels/model').canSee;
    this.current = new Map(); // key -> alert (live, includes entityIds for the role filter)
    this.pending = new Map(); // key -> first time the condition was seen (dwell); in memory; after a restart _held seeds from alert_state.first_seen
    this.sig = '';
    this._salt = crypto.randomBytes(16);
    this.timer = null;
    this._exp = null;
    this._onState = null;
  }

  _expMap() {
    if (!this._exp) { const v = getSetting(this.db, EXPECTED_KEY, {}); this._exp = v && typeof v === 'object' && !Array.isArray(v) ? { ...v } : {}; }
    return this._exp;
  }

  expected() { return new Set(Object.keys(this._expMap())); }

  // Owner marks a device that is fully gone as expected offline: no alert, no count, until it is reachable again.
  setExpected(entityId, on) {
    const e = typeof entityId === 'string' ? this.registry.get(entityId) : null;
    if (!e || !e.present) throw new AlertError(404, 'unknown device');
    if (!EXPECTABLE.has(e.connector)) throw new AlertError(400, 'only Homematic, Shelly and Hue devices');
    const k = `${e.connector}|${e.deviceId}`;
    const map = this._expMap();
    if (on) {
      const mine = this.registry.list().filter((x) => x.present && x.connector === e.connector && x.deviceId === e.deviceId);
      if (!mine.every((x) => (this.registry.getState(x.id) || {}).available === false)) throw new AlertError(409, 'device is reachable');
      if (!(k in map) && Object.keys(map).length >= EXPECTED_MAX) throw new AlertError(400, 'too many expected devices');
      map[k] = this.now();
    } else delete map[k];
    setSetting(this.db, EXPECTED_KEY, map);
    this.tick();
  }

  // First reachable state of an expected device ends the mark. A restart or an HCU outage (available:false) leaves it.
  _onStateChanged(s) {
    if (s.available === false || (s.prev && s.prev.available !== false)) return;
    const map = this._expMap();
    if (!Object.keys(map).length) return;
    const e = this.registry.get(s.entityId);
    const k = e && `${e.connector}|${e.deviceId}`;
    if (k && k in map) { delete map[k]; setSetting(this.db, EXPECTED_KEY, map); }
  }

  cfg() { return { ...DEFAULTS, ...(this.setting() || {}) }; }

  _held(next, key, cond, ms) {
    if (!cond) return false;
    const since = this.pending.get(key) ?? (this.stored.has(key) ? this.stored.get(key) - ms : this.now()); // an alert shown before a restart counts as held
    next.set(key, since);
    return this.now() - since >= ms;
  }

  _compute() {
    const c = this.cfg();
    const out = new Map();
    if (!c.enabled) return out;
    const now = this.now();
    const next = new Map();
    this.stored = new Map(this.db.prepare('SELECT key, first_seen FROM alert_state').all().map((r) => [r.key, r.first_seen]));
    const ignore = new Set(Array.isArray(c.windowIgnore) ? c.windowIgnore : []);
    const q = c.windowQuiet;
    const quiet = Boolean(q && q.from && q.to && inWindow(localMinutes(new Date(now), this.timeZone()), minOf(q.from), minOf(q.to)));
    const add = (key, a) => out.set(key, { level: 'warn', name: '', room: '', params: {}, fix: { href: '/' }, show: {}, entityIds: [], ...a, key });
    const status = this.getStatus() || {};
    const hm = status.hm || null;
    const hcuDown = Boolean(hm && hm.connected === false && !hm.waitingForToken);

    const signals = new Map(((this.climate && this.climate.signals && this.climate.signals()) || []).map((s) => [s.field, s]));
    const summer = signals.get('summerMode');
    const isSummer = Boolean(summer && summer.available !== false && summer.value === true);

    const devices = new Map(); // connector|deviceId -> entities
    for (const e of this.registry.list()) {
      if (!e.present) continue;
      const st = this.registry.getState(e.id);
      if (e.capability === 'battery' && st && st.value === true) {
        add(`battery:${e.id}`, { kind: 'battery', name: e.alias || e.name, room: e.room, fix: { href: '/devices' }, show: { query: e.alias || e.name }, entityIds: [e.id] });
      }
      if (e.connector === 'hm' || e.connector === 'shelly') {
        const k = `${e.connector}|${e.deviceId}`;
        if (!devices.has(k)) devices.set(k, []);
        devices.get(k).push({ e, st });
      }
      // ponytail: heuristic, the window flag of the heating group stands for the whole room; no per-room open/close history
      const open = st && st.available !== false && st.attrs && (st.attrs.windowState === 'OPEN' || st.attrs.windowState === 'TILTED');
      if (e.capability === 'setpoint' && this._held(next, `window:${e.id}`, open && !isSummer && !quiet && !ignore.has(e.id), c.windowMin * MIN)) {
        add(`window:${e.id}`, { kind: 'window', name: e.alias || e.name, room: e.room, fix: { href: '/devices' }, show: { query: e.alias || e.name }, entityIds: [e.id] });
      }
    }
    const expected = this.expected();
    for (const [k, list] of devices) {
      if (list[0].e.connector === 'hm' && hcuDown) continue; // an HCU outage must not raise one alert per device
      const down = list.every(({ st }) => st && st.available === false);
      if (this._held(next, `unreach:${k}`, down, c.unreachableMin * MIN) && !expected.has(k)) {
        const first = list[0].e;
        add(`unreach:${k}`, { kind: 'unreach', name: first.alias || first.name, room: first.room, fix: { href: '/devices' }, show: { query: first.alias || first.name }, entityIds: list.map(({ e }) => e.id) });
      }
    }

    for (const [field, [kind, level]] of Object.entries(WEATHER)) {
      const s = signals.get(field);
      if (s && s.value === true) add(field, { kind, level, fix: { href: '/warnings' }, show: { href: '/warnings' } });
    }

    const b = status.backup || {};
    if (b.lastBackup && b.lastBackup.ok === false) add('backup', { kind: 'backup', level: 'err', fix: { href: '/system' }, show: { href: '/system' } });
    if (b.smb && b.smb.enabled && b.smb.last && b.smb.last.ok === false) add('smb', { kind: 'smb', fix: { href: '/system#ac-smb' }, show: { href: '/system#ac-smb' } });
    const t = status.tls || {};
    if (Number.isFinite(t.daysLeft) && t.daysLeft < 10) add('tls', { kind: 'tls', level: t.daysLeft < 3 ? 'err' : 'warn', params: { days: Math.max(0, t.daysLeft) }, fix: { href: '/tls' }, show: { href: '/tls' } });
    if (t.renewFailed === true) add('tlsRenew', { kind: 'tlsRenew', fix: { href: '/tls' }, show: { href: '/tls' } });
    if ((status.dyndns || {}).failing === true) add('dyndns', { kind: 'dyndns', fix: { href: '/external' }, show: { href: '/external' } });
    if ((status.presence || {}).failing === true) add('presence', { kind: 'presence', fix: { href: '/presence' }, show: { href: '/presence' } });
    if ((status.cfTunnel || {}).failing === true) add('tunnel', { kind: 'tunnel', fix: { href: '/external#ext-tunnel' }, show: { href: '/external#ext-tunnel' } });
    if (this._held(next, 'hcu', hcuDown, c.hcuOfflineMin * MIN)) add('hcu', { kind: 'hcu', level: 'err', params: { minutes: Math.round((now - next.get('hcu')) / MIN) }, fix: { href: '/hm' }, show: { href: '/hm' } });

    for (const l of (this.arbiter && this.arbiter.leases && this.arbiter.leases()) || []) {
      if (l.source !== 'manual') continue;
      const indefinite = l.until == null;
      if (!indefinite && now - l.createdAt < c.overrideHours * HOUR) continue;
      const e = this.registry.get(l.entityId);
      if (!e) continue;
      add(`hold:${l.entityId}`, { kind: 'hold', level: 'info', name: e.alias || e.name, room: e.room, params: { indefinite, hours: Math.floor((now - l.createdAt) / HOUR) }, fix: { href: '/devices' }, show: { query: e.alias || e.name }, entityIds: [l.entityId] });
    }

    for (const z of (this.climate && this.climate.zonesView && this.climate.zonesView()) || []) {
      if (PROBLEM.has(z.status)) add(`climate:${z.id}`, { kind: 'climate', name: z.name, fix: { href: '/climate' }, show: { href: '/climate' } });
    }
    this.pending = next;
    return out;
  }

  tick() {
    const now = this.now();
    this.current = this._compute();
    const rows = new Map(this.db.prepare('SELECT key FROM alert_state').all().map((r) => [r.key, true]));
    const ins = this.db.prepare('INSERT INTO alert_state (key, first_seen) VALUES (?, ?)');
    for (const [key, a] of this.current) {
      if (rows.has(key)) continue;
      ins.run(key, now);
      if (a.kind === 'battery') this._pushBattery(a);
    }
    const del = this.db.prepare('DELETE FROM alert_state WHERE key = ?'); // cleared: a recurrence must show again
    for (const key of rows.keys()) if (!this.current.has(key)) del.run(key);
    this._emit();
  }

  _pushBattery(a) {
    try {
      const r = this.notify && this.notify.alert('battery.low', { title: (l) => i18n.t(l, 'notify.battery.low.title'), body: (l) => i18n.t(l, a.room ? 'notify.battery.low.body' : 'notify.battery.low.bodyNoRoom', { name: a.name, room: a.room }), url: '/', name: a.name, room: a.room });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch { /* a failing push must not break the tick */ }
  }

  _emit() {
    const sig = this.list().map((a) => a.key).sort().join('\n');
    if (sig === this.sig) return;
    this.sig = sig;
    if (this.bus) this.bus.emit('alerts.changed', { count: this.list().length });
  }

  list({ all = false } = {}) {
    const now = this.now();
    const rows = new Map(this.db.prepare('SELECT * FROM alert_state').all().map((r) => [r.key, r]));
    const out = [];
    for (const [key, a] of this.current) {
      const r = rows.get(key);
      if (!r) continue;
      const hidden = r.acked_at != null ? 'acked' : r.snoozed_until != null && r.snoozed_until > now ? 'snoozed' : null;
      if (hidden && !all) continue;
      const { entityIds, ...rest } = a;
      // sinceMs clamped: a clock that stepped back must not give a negative age
      out.push({ ...rest, sinceMs: Math.max(0, now - r.first_seen), ...(hidden ? { hidden } : {}) });
    }
    return out;
  }

  _need(key) {
    if (!this.current.has(key)) throw new AlertError(404, 'unknown alert');
  }

  ack(key, by = null) {
    this._need(key);
    this.db.prepare('UPDATE alert_state SET acked_at = ?, by = ? WHERE key = ?').run(this.now(), by, key);
    this._emit();
  }

  snooze(key, hours) {
    if (!SNOOZE_HOURS.includes(hours)) throw new AlertError(400, 'hours must be 1, 24 or 168');
    this._need(key);
    this.db.prepare('UPDATE alert_state SET snoozed_until = ? WHERE key = ?').run(this.now() + hours * HOUR, key);
    this._emit();
  }

  // User port: no ids or links. ref (opaque, per process) and tileId are the only handles.
  ref(key) { return crypto.createHmac('sha256', this._salt).update(key).digest('hex').slice(0, 16); }

  // Acknowledge by ref: same global ack as the admin (alert_state.acked_at), only for rows forRole(role) shows. Returns false when unknown.
  ackRef(role, ref, by = null) {
    if (typeof ref !== 'string') return false;
    const hit = this._rows(role).find((r) => r.row.ref === ref);
    if (!hit) return false;
    this.ack(hit.key, by);
    return true;
  }

  forRole(role) { return this._rows(role).map((r) => r.row); }

  _rows(role) {
    if (role !== 'admin' && role !== 'user') return [];
    const out = [];
    for (const a of this.list()) {
      let tileId = null;
      if (role === 'user') {
        if (a.kind.startsWith('weather.')) { /* everyone in the household */ } else if (DEVICE_KINDS.has(a.kind)) {
          const full = this.current.get(a.key);
          const hit = full.entityIds.flatMap((id) => this.panels.tilesFor(id)).find(({ tile }) => this.canSee(role, tile.visibleTo));
          if (!hit) continue;
          tileId = hit.tile.id;
        } else continue;
      } else if (this.current.get(a.key).entityIds.length) {
        const hit = this.current.get(a.key).entityIds.flatMap((id) => this.panels.tilesFor(id)).find(({ tile }) => this.canSee(role, tile.visibleTo));
        tileId = hit ? hit.tile.id : null;
      }
      out.push({ key: a.key, row: { ref: this.ref(a.key), kind: a.kind, level: a.level, name: a.name, room: a.room, sinceMs: a.sinceMs, tileId } });
    }
    return out;
  }

  start() {
    if (this.timer) return;
    if (this.bus && typeof this.bus.on === 'function') { this._onState = (s) => { try { this._onStateChanged(s); } catch { /* next tick retries */ } }; this.bus.on('state.changed', this._onState); }
    this.timer = setInterval(() => { try { this.tick(); } catch { /* next tick retries */ } }, 60000);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    if (this._onState) { this.bus.off('state.changed', this._onState); this._onState = null; }
  }
}

module.exports = { Alerts, AlertError, DEFAULTS, EXPECTABLE };
