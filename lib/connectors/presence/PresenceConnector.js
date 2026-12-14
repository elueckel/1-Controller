'use strict';

// Presence through the Fritzbox (connector id 'presence', read-only, off by default): one boolean entity per person with
// MAC addresses and one for "anyone home". No send(): the router treats it as read-only.
// An unreachable Fritzbox is "unknown" (last value, available:false), never "everyone left".
// Logs connection changes only: never a MAC, a host name, an arrival or a departure.

const { getSetting, setSetting } = require('../../core/db');
const i18n = require('../../core/i18n');
const { validHost } = require('../hue/HueConnector');
const { fetchHosts } = require('./fritzbox');

const DEFAULTS = { enabled: false, host: '', port: 49000, username: '', password: '', departMin: 20 };
const POLL_MS = 30000;
const STALL_MS = 4 * POLL_MS; // a longer gap between two good polls (stalled process, clock jump) starts the delay again

// -> a clean settings object, or throws (English, for the API). A blank password keeps the stored one.
function validSettings(b, cur) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('body must be an object');
  for (const k of ['host', 'username', 'password']) if (b[k] !== undefined && typeof b[k] !== 'string') throw new Error(`${k} must be a string`);
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw new Error('enabled must be true or false');
  const int = (v, old, min, max, name) => {
    if (v === undefined) return old;
    const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
    return n;
  };
  const out = {
    enabled: b.enabled ?? cur.enabled,
    host: b.host === undefined ? cur.host : b.host.trim(),
    port: int(b.port, cur.port, 1, 65535, 'port'),
    username: b.username === undefined ? cur.username : b.username.trim(),
    password: b.password ? b.password : cur.password,
    departMin: int(b.departMin, cur.departMin, 5, 120, 'departMin'),
  };
  if (out.host && !(validHost(out.host) && /^\d+\.\d+\.\d+\.\d+$/.test(out.host))) throw new Error('host must be a private IPv4 address');
  if (out.username.length > 64 || /[\u0000-\u001f\u007f:"]/.test(out.username)) throw new Error('username must be at most 64 printable characters without : and "');
  if (out.password.length > 128) throw new Error('password must be at most 128 characters');
  if (out.enabled && !(out.host && out.username && out.password)) throw new Error('presence needs the address, a user name and a password');
  return out;
}

class PresenceConnector {
  constructor({ db, publish, people, log = () => {}, now = Date.now, fetchImpl = (...a) => fetch(...a), pollMs = POLL_MS }) {
    this.id = 'presence';
    Object.assign(this, { db, publish, people, log, now, fetchImpl, pollMs });
    this.timer = null;
    this.gen = 0; // a poll that was running across a stop or a settings change is thrown away
    this.busy = false;
    this._reset();
    this.memory = new Map(); // entity deviceId -> {value: true|false|null, known: boolean, since: ms|null}
  }

  _reset() {
    this.lastSeen = new Map(); // MAC -> time of the last good poll that reported it active
    this.upSince = null; // start of the current unbroken run of good polls
    this.lastOkAt = null;
    this.connected = null;
    this.error = null;
    this.lastPollAt = null;
    this.seenHosts = []; // memory only, for the picker on the admin port
  }

  _cfg() { return { ...DEFAULTS, ...getSetting(this.db, 'presence', {}) }; }

  // masked: the password never leaves (hasPassword only)
  settings() {
    const { password, ...rest } = this._cfg();
    return { ...rest, hasPassword: Boolean(password) };
  }

  _configured(c) { return Boolean(c.host && c.username && c.password); }

  async saveSettings(body) {
    setSetting(this.db, 'presence', validSettings(body, this._cfg()));
    this.stop();
    this._reset();
    if (this.memory.size) this._publish(this.now(), 0); // nothing read yet (or switched off): unknown, not the last answer
    await this.start();
    return this.settings();
  }

  start() {
    if (this.timer) return Promise.resolve();
    const c = this._cfg();
    if (!c.enabled || !this._configured(c)) return Promise.resolve();
    this.timer = setInterval(() => this.poll(), this.pollMs);
    this.timer.unref();
    return this.poll();
  }

  stop() {
    this.gen++;
    this.busy = false;
    clearInterval(this.timer);
    this.timer = null;
    this.upSince = null;
    for (const m of this.memory.values()) m.known = false;
  }

  _fetch(c) { return fetchHosts({ host: c.host, port: c.port, username: c.username, password: c.password, fetchImpl: this.fetchImpl }); }

  // one click on /presence: reads once with the saved settings, publishes nothing
  async test() {
    const c = this._cfg();
    if (!this._configured(c)) return { ok: false, error: 'presence.notConfigured' };
    try {
      const hosts = await this._fetch(c);
      this.seenHosts = hosts;
      return { ok: true, hosts: hosts.length };
    } catch (err) { return { ok: false, error: err.code || 'presence.unreachable' }; }
  }

  async poll() {
    const c = this._cfg();
    if (this.busy || !c.enabled || !this._configured(c)) return;
    this.busy = true;
    const gen = this.gen;
    let hosts = null;
    let error = null;
    try { hosts = await this._fetch(c); } catch (err) { error = err.code || 'presence.unreachable'; }
    if (gen !== this.gen) return;
    this.busy = false;
    const now = this.now();
    this.lastPollAt = now;
    this.error = error;
    if (hosts) {
      if (this.upSince === null || now - this.lastOkAt > STALL_MS) this.upSince = now;
      this.lastOkAt = now;
      this.seenHosts = hosts;
      for (const h of hosts) if (h.active) this.lastSeen.set(h.mac, now);
    } else this.upSince = null;
    const up = Boolean(hosts);
    if (up !== this.connected) {
      if (!up) this.log(`Presence: the Fritzbox cannot be read (${error})`, 'warn');
      else if (this.connected === false) this.log('Presence: the Fritzbox is reachable again', 'info');
      this.connected = up;
    }
    this._publish(now, c.departMin * 60000);
  }

  // true home, false away, null unknown
  _stateOf(macs, now, departMs) {
    if (this.upSince === null) return null;
    const seen = Math.max(0, ...macs.map((m) => this.lastSeen.get(m) || 0));
    if (seen === now) return true;
    if (now - Math.max(seen, this.upSince) >= departMs) return false;
    return seen >= this.upSince ? true : null; // seen in this run, still inside the departure delay
  }

  _item(deviceId, name, state, now) {
    let m = this.memory.get(deviceId);
    if (!m) this.memory.set(deviceId, m = { value: null, known: false, since: null });
    if (state !== null && state !== m.value) Object.assign(m, { value: state, since: now });
    m.known = state !== null;
    return { deviceId, channelIndex: 0, field: 'home', capability: 'presence', name, value: m.value, available: m.known };
  }

  _publish(now, departMs) {
    const lang = i18n.household();
    const states = [];
    const items = [];
    for (const p of this.people()) {
      if (!p.macs.length) continue;
      const s = this._stateOf(p.macs, now, departMs);
      states.push(s);
      items.push(this._item(`user:${p.id}`, i18n.t(lang, 'presence.entity.person', { name: p.name }), s, now));
    }
    // three values: somebody home -> true; false only when every single person is known to be away
    if (states.length) items.push(this._item('any', i18n.t(lang, 'presence.entity.any'), states.includes(true) ? true : states.every((s) => s === false) ? false : null, now));
    this.publish(items, { full: true });
  }

  status() {
    const c = this._cfg();
    const word = (deviceId) => {
      const m = this.memory.get(deviceId);
      return { state: !m || !m.known ? 'unknown' : m.value ? 'home' : 'away', since: m && m.known ? m.since : null };
    };
    return {
      enabled: c.enabled, configured: this._configured(c), connected: this.connected, error: this.error, lastPollAt: this.lastPollAt,
      people: this.people().map((p) => ({ id: p.id, name: p.name, devices: p.macs.length, ...word(`user:${p.id}`) })),
      anyone: word('any'),
    };
  }

  hosts() { return this.seenHosts.map((h) => ({ ...h })); }
}

module.exports = { PresenceConnector, validSettings };
