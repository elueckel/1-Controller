'use strict';

// Presence through the Fritzbox (connector id 'presence', read-only, off by default): one boolean entity per person with
// MAC addresses or device names and one for "anyone home". No send(): the router treats it as read-only.
// An unreachable Fritzbox is "unknown" (last value, available:false), never "everyone left".
// Logs connection changes only: never a MAC, a host name, an arrival or a departure.

const crypto = require('node:crypto');
const { getSetting, setSetting } = require('../../core/db');
const { BAD_CHARS } = require('../../core/registry');
const i18n = require('../../core/i18n');
const { validHost } = require('../hue/HueConnector');
const { fetchHosts } = require('./fritzbox');

const DEFAULTS = { enabled: false, host: '', port: 49000, username: '', password: '', departMin: 20, alertMin: 15 };
const MAX_GROUPS = 10;
const MAX_MEMBERS = 20;
const POLL_MS = 30000;
// ponytail: names match exactly (case and outer spaces ignored), no wildcards; renaming the device in the Fritzbox breaks the match; lastSeen lives in memory only
const nameKey = (s) => 'name:' + s.trim().toLowerCase();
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
    alertMin: int(b.alertMin, cur.alertMin, 0, 1440, 'alertMin'), // 0 = no alert
  };
  if (cur.password && !b.password && (out.host !== cur.host || out.port !== cur.port)) throw new Error('enter the password again when changing the host or port');
  if (out.host && !(validHost(out.host) && /^\d+\.\d+\.\d+\.\d+$/.test(out.host))) throw new Error('host must be a private IPv4 address');
  if (out.username.length > 64 || /[\u0000-\u001f\u007f:"]/.test(out.username)) throw new Error('username must be at most 64 printable characters without : and "');
  if (out.password.length > 128) throw new Error('password must be at most 128 characters');
  if (out.enabled && !(out.host && out.username && out.password)) throw new Error('presence needs the address, a user name and a password');
  return out;
}

// -> [{id, name, userIds}] from a request body, or throws. Ids come from the stored list only, never from the client.
function validGroups(b, cur, people) {
  if (!b || typeof b !== 'object' || !Array.isArray(b.groups) || b.groups.length > MAX_GROUPS) throw new Error(`groups must be a list of at most ${MAX_GROUPS}`);
  const known = new Set(people.map((p) => p.id));
  const oldIds = new Set(cur.map((g) => g.id));
  const usedIds = new Set();
  const names = new Set();
  return b.groups.map((g) => {
    if (!g || typeof g !== 'object' || Array.isArray(g)) throw new Error(`groups must be a list of at most ${MAX_GROUPS}`);
    const name = typeof g.name === 'string' ? g.name.trim() : '';
    if (!name || name.length > 40 || BAD_CHARS.test(name)) throw new Error('a group name has 1 to 40 characters without control or direction characters');
    if (names.has(name.toLowerCase())) throw new Error('group names must be different');
    names.add(name.toLowerCase());
    if (!Array.isArray(g.userIds) || g.userIds.length > MAX_MEMBERS || g.userIds.some((u) => typeof u !== 'string' || !known.has(u))) throw new Error(`userIds must be a list of known people`);
    const id = typeof g.id === 'string' && oldIds.has(g.id) && !usedIds.has(g.id) ? g.id : crypto.randomUUID();
    usedIds.add(id);
    return { id, name, userIds: [...new Set(g.userIds)] };
  });
}

class PresenceConnector {
  constructor({ db, publish, people, log = () => {}, now = Date.now, fetchImpl = (...a) => fetch(...a), pollMs = POLL_MS, onProblem = () => {} }) {
    this.id = 'presence';
    Object.assign(this, { db, publish, people, log, now, fetchImpl, pollMs, onProblem });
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
    this.downSince = null; // start of the current outage (memory only: a restart starts the count again)
    this.problemFired = false; // one alert per outage
  }

  // stored groups without members that are no longer people
  _groups(people = this.people()) {
    // ponytail: stale members are filtered at read; user ids are UUIDs, never reused
    const known = new Set(people.map((p) => p.id));
    const stored = getSetting(this.db, 'presence.groups', []);
    // ponytail: a corrupt row is skipped silently; the next saveGroups overwrites it
    return (Array.isArray(stored) ? stored : []).filter((g) => g && typeof g === 'object' && Array.isArray(g.userIds)).map((g) => ({ ...g, userIds: g.userIds.filter((u) => known.has(u)) }));
  }

  saveGroups(body) {
    const people = this.people();
    const old = getSetting(this.db, 'presence.groups', []);
    const groups = validGroups(body, (Array.isArray(old) ? old : []).filter((g) => g && typeof g === 'object'), people);
    setSetting(this.db, 'presence.groups', groups);
    this.refresh();
    return { groups: this._groups(people) };
  }

  // republish with the current delay (people or groups changed); no network
  refresh() { if (this.memory.size) this._publish(this.now(), this._cfg().departMin * 60000); }

  failing(c = this._cfg(), now = this.now()) {
    return Boolean(c.enabled && c.alertMin > 0 && this.downSince !== null && now - this.downSince >= c.alertMin * 60000);
  }

  flags() {
    const c = this._cfg();
    return { failing: this.failing(), down: Boolean(c.enabled && this._configured(c) && this.connected === false) }; // down: health page, regardless of alertMin
  }

  _cfg() { return { ...DEFAULTS, ...getSetting(this.db, 'presence', {}) }; }

  // masked: the password never leaves (hasPassword only)
  settings() {
    const { password, ...rest } = this._cfg();
    return { ...rest, hasPassword: Boolean(password) };
  }

  _configured(c) { return Boolean(c.host && c.username && c.password); }

  async saveSettings(body) {
    const old = this._cfg();
    const next = validSettings(body, old);
    setSetting(this.db, 'presence', next);
    // only a changed connection (or switching on/off) starts over; other settings keep the waiting time and the outage count
    if (['enabled', 'host', 'port', 'username', 'password'].every((k) => next[k] === old[k])) {
      this.refresh(); // ponytail: the timer keeps running; a changed delay applies at once
      return this.settings();
    }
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
      for (const h of hosts) {
        if (!h.active) continue;
        this.lastSeen.set(h.mac, now);
        if (h.name.trim()) this.lastSeen.set(nameKey(h.name), now); // same-named devices: any active one counts
      }
    } else this.upSince = null;
    const up = Boolean(hosts);
    if (up !== this.connected) {
      if (!up) this.log(`Presence: the Fritzbox cannot be read (${error})`, 'warn');
      else if (this.connected === false) this.log('Presence: the Fritzbox is reachable again', 'info');
      this.connected = up;
    }
    if (up) { this.downSince = null; this.problemFired = false; } else if (this.downSince === null) this.downSince = now;
    if (!this.problemFired && this.failing(c, now)) {
      this.problemFired = true;
      try { Promise.resolve(this.onProblem(c.alertMin)).catch(() => {}); } catch { /* the alert must never break polling */ }
    }
    this._publish(now, c.departMin * 60000);
  }

  // true home, false away, null unknown
  _stateOf(keys, now, departMs) {
    if (this.upSince === null) return null;
    const seen = Math.max(0, ...keys.map((m) => this.lastSeen.get(m) || 0));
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
    const byId = new Map();
    const people = this.people();
    for (const p of people) {
      const keys = [...p.macs, ...p.names.map(nameKey)];
      if (!keys.length) continue;
      const s = this._stateOf(keys, now, p.departMin ? p.departMin * 60000 : departMs);
      states.push(s);
      byId.set(p.id, s);
      items.push(this._item(`user:${p.id}`, i18n.t(lang, 'presence.entity.person', { name: p.name }), s, now));
    }
    // three values: somebody home -> true; false only when every single one is known to be away
    const anyOf = (st) => (st.includes(true) ? true : st.every((s) => s === false) ? false : null);
    if (states.length) items.push(this._item('any', i18n.t(lang, 'presence.entity.any'), anyOf(states), now));
    for (const g of this._groups(people)) {
      const gs = g.userIds.filter((u) => byId.has(u)).map((u) => byId.get(u));
      if (gs.length) items.push(this._item(`group:${g.id}`, i18n.t(lang, 'presence.entity.person', { name: g.name }), anyOf(gs), now));
    }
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
      people: this.people().map((p) => ({ id: p.id, name: p.name, devices: p.macs.length + p.names.length, ...word(`user:${p.id}`) })),
      anyone: word('any'),
      groups: this._groups().map((g) => ({ ...g, ...word(`group:${g.id}`) })),
    };
  }

  hosts() { return this.seenHosts.map((h) => ({ ...h })); }
}

module.exports = { PresenceConnector, validSettings, validGroups };
