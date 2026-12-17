'use strict';

const crypto = require('crypto');
const { webAuth } = require('homematic-tools');
const { promisify } = require('util');
const { BAD_CHARS } = require('./registry');
const { EVENTS } = require('./notify');

const scrypt = promisify(crypto.scrypt);

const ROLES = ['admin', 'user', 'guest'];
const PIN = /^\d{4,8}$/;
const SESSION_MS = 90 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const MIN_MS = 60000;
const IP_FAILS = 20;
const IP_WINDOW_MS = 15 * MIN_MS;
const MAX_VIEW = 48;
const MAX_API_TOKENS = 10;
const MAX_SESSIONS = 20; // per user; the oldest go first
const MAX_IPS = 1000;
const MAX_MACS = 5;
const MAX_NAMES = 5;
const DEPART_MIN = [5, 240]; // per-person departure delay, minutes

// 0 below 5 consecutive failures, then 5 min doubling up to 12 h.
function lockoutMs(failures) {
  if (failures < 5) return 0;
  return Math.min(5 * MIN_MS * 2 ** (failures - 5), 12 * 3600 * 1000);
}

// Async check of a scrypt:salt:hash string (same format as webAuth.hashPassword): the event loop keeps serving while it runs.
async function verifySecret(plain, stored) {
  const [algo, saltHex, hashHex] = String(stored || '').split(':');
  if (algo !== 'scrypt' || !saltHex || !hashHex || typeof plain !== 'string') return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await scrypt(plain, Buffer.from(saltHex, 'hex'), expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Password for the external port (first sign-in on a device). null = fine, else the English reason.
function passwordProblem(pw, name = '') {
  if (typeof pw !== 'string' || pw.length < 12 || pw.length > 128) return 'password must be 12 to 128 characters';
  if (/^\d+$/.test(pw)) return 'password must not be digits only';
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^a-zA-Z\d]/].filter((r) => r.test(pw)).length;
  if (classes < 3 && pw.length < 16) return 'password needs 3 kinds of characters (lower, upper, digit, symbol) or 16 characters';
  const n = String(name).trim().toLowerCase();
  if (n && pw.toLowerCase().includes(n)) return 'password must not contain the user name';
  return null;
}

class Users {
  constructor({ db, bus, now = Date.now, maxIps = MAX_IPS }) {
    Object.assign(this, { db, bus, now, maxIps });
    this.purgedAt = 0;
    this.locks = new Map(); // userId -> { fails, until }   (memory only)
    this.ipFails = new Map(); // ip -> [ts]
  }

  _public(r) {
    const views = this.db.prepare('SELECT json FROM user_views WHERE user_id = ?').get(r.id);
    const sessions = this.db.prepare("SELECT COUNT(*) AS n FROM user_tokens WHERE user_id = ? AND kind = 'session' AND (expires_at IS NULL OR expires_at > ?)").get(r.id, this.now()).n;
    return { id: r.id, name: r.name, role: r.role, hasPin: Boolean(r.pin_hash), hasPassword: Boolean(r.password_hash), devices: this.db.prepare('SELECT COUNT(*) AS n FROM user_devices WHERE user_id = ?').get(r.id).n, lang: r.lang || null, extPasskey: Boolean(r.ext_passkey), viewTiles: views ? JSON.parse(views.json).items.length : 0, sessions };
  }

  _row(id) { return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null; }

  // expired tokens are otherwise only deleted when presented; at most once a minute, from list() (login-options calls it)
  purgeExpired() {
    const now = this.now();
    if (now - this.purgedAt < MIN_MS) return 0;
    this.purgedAt = now;
    return this._gone(this.db.prepare('SELECT id, user_id FROM user_tokens WHERE expires_at IS NOT NULL AND expires_at <= ?').all(now));
  }

  list() {
    this.purgeExpired();
    return this.db.prepare('SELECT * FROM users ORDER BY name COLLATE NOCASE').all().map((r) => this._public(r));
  }

  get(id) { const r = this._row(id); return r ? this._public(r) : null; }

  save({ id = crypto.randomUUID(), name, role, pin }) {
    if (typeof name !== 'string' || !name.trim()) throw new Error('name is required');
    if (!ROLES.includes(role)) throw new Error('role must be admin, user or guest');
    if (role === 'guest' && pin) throw new Error('guests have no PIN');
    if (pin !== undefined && pin !== null && pin !== '' && !PIN.test(String(pin))) throw new Error('PIN must be 4 to 8 digits');
    const old = this._row(id);
    const newPin = pin !== undefined && pin !== null && pin !== '';
    if (!old && role !== 'guest' && !newPin) throw new Error('PIN is required');
    const ts = this.now();
    let hash = role === 'guest' ? null : old ? old.pin_hash : null;
    if (newPin) hash = webAuth.hashPassword(String(pin));
    if (role !== 'guest' && !hash) throw new Error('PIN is required');
    try {
      if (old) this.db.prepare('UPDATE users SET name=?, role=?, pin_hash=?, updated_at=? WHERE id=?').run(name.trim(), role, hash, ts, id);
      else this.db.prepare('INSERT INTO users (id,name,role,pin_hash,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, name.trim(), role, hash, ts, ts);
    } catch (err) {
      if (/UNIQUE/i.test(err.message)) throw new Error('name is already in use');
      throw err;
    }
    const roleChanged = old && old.role !== role;
    if (roleChanged) { // a demotion ends the opt-ins the new role may not have; later admin adds on /push-groups stay
      const pu = this.db.prepare('SELECT id FROM push_users WHERE user_id=?').get(id);
      for (const e of pu ? EVENTS.filter((x) => !x.roles.includes(role)) : []) {
        this.db.prepare('UPDATE push_groups SET members=(SELECT json_group_array(value) FROM json_each(push_groups.members) WHERE value<>?) WHERE id=?').run(pu.id, `event:${e.key}`);
      }
    }
    if (roleChanged && role === 'guest') { this.revokeUser(id); this.db.prepare('UPDATE users SET password_hash = NULL, ext_passkey = 0 WHERE id = ?').run(id); } // a guest keeps no API token (trigger tokens run every webhook), no password, no device
    else if (old && (newPin || roleChanged)) this.revokeUser(id, 'session'); // scopes and PIN are fixed at login
    if (roleChanged && role !== 'guest') this.bus.emit('user.changed', { userId: id }); // open API-token streams reconnect with the new role
    if (newPin) this.locks.delete(id);
    return this.get(id);
  }

  delete(id) {
    this.revokeUser(id);
    this.db.prepare('DELETE FROM user_views WHERE user_id = ?').run(id);
    this.db.prepare('DELETE FROM messages WHERE user_id = ?').run(id);
    this.db.prepare('DELETE FROM users WHERE id = ?').run(id);
    this.locks.delete(id);
  }

  // --- devices for presence detection (admin port only: never part of _public) --------

  presenceMacs(id) {
    const r = this._row(id);
    return r ? JSON.parse(r.presence_macs) : [];
  }

  // at most 5 per person, one owner per address; stored as AA:BB:CC:DD:EE:FF
  setPresenceMacs(id, macs) {
    if (!this._row(id)) throw new Error('unknown user');
    if (!Array.isArray(macs)) throw new Error('macs must be a list');
    const clean = [...new Set(macs.map((m) => {
      const s = typeof m === 'string' ? m.trim() : '';
      if (!/^([0-9a-f]{2}([:-]?))([0-9a-f]{2}\2){4}[0-9a-f]{2}$/i.test(s)) throw new Error('a MAC address looks like AA:BB:CC:DD:EE:FF');
      return s.replace(/[:-]/g, '').toUpperCase().match(/../g).join(':');
    }))];
    if (clean.length > MAX_MACS) throw new Error(`at most ${MAX_MACS} devices per person`);
    if (this.presencePeople().some((p) => p.id !== id && p.macs.some((m) => clean.includes(m)))) throw new Error('this MAC address already belongs to another person');
    this.db.prepare('UPDATE users SET presence_macs=?, updated_at=? WHERE id=?').run(JSON.stringify(clean), this.now(), id);
    return clean;
  }

  presenceNames(id) {
    const r = this._row(id);
    return r ? JSON.parse(r.presence_names) : [];
  }

  // at most 5 per person, one owner per name (case-insensitive); matched exactly against the Fritzbox host name
  setPresenceNames(id, names) {
    if (!this._row(id)) throw new Error('unknown user');
    if (!Array.isArray(names)) throw new Error('names must be a list');
    const seen = new Set();
    const clean = [];
    for (const n of names) {
      const s = typeof n === 'string' ? n.trim() : '';
      if (!s || s.length > 60 || BAD_CHARS.test(s)) throw new Error('a device name has 1 to 60 characters without control or direction characters');
      if (!seen.has(s.toLowerCase())) { seen.add(s.toLowerCase()); clean.push(s); }
    }
    if (clean.length > MAX_NAMES) throw new Error(`at most ${MAX_NAMES} device names per person`);
    if (this.presencePeople().some((p) => p.id !== id && p.names.some((m) => seen.has(m.toLowerCase())))) throw new Error('this device name already belongs to another person');
    this.db.prepare('UPDATE users SET presence_names=?, updated_at=? WHERE id=?').run(JSON.stringify(clean), this.now(), id);
    return clean;
  }

  presencePeople() {
    // ponytail: a corrupt JSON cell counts as an empty list
    const list = (j) => { try { const v = JSON.parse(j); return Array.isArray(v) ? v : []; } catch { return []; } };
    return this.db.prepare('SELECT id, name, presence_macs, presence_names, presence_depart_min FROM users ORDER BY name COLLATE NOCASE').all().map((r) => ({ id: r.id, name: r.name, macs: list(r.presence_macs), names: list(r.presence_names), departMin: r.presence_depart_min ?? null }));
  }

  // minutes before this person counts as away; null = the global setting
  presenceDepartMin(id) {
    const r = this._row(id);
    return r ? r.presence_depart_min ?? null : null;
  }

  setPresenceDepartMin(id, v) {
    if (!this._row(id)) throw new Error('unknown user');
    const n = v === null || v === '' ? null : typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
    if (n !== null && !(Number.isInteger(n) && n >= DEPART_MIN[0] && n <= DEPART_MIN[1])) throw new Error('departMin must be empty or an integer from 5 to 240');
    this.db.prepare('UPDATE users SET presence_depart_min=?, updated_at=? WHERE id=?').run(n, this.now(), id);
    return n;
  }

  // --- PIN check with lockout ---------------------------------------------------

  verifyPin(userId, pin, ip = 'unknown') {
    const now = this.now();
    const recent = (this.ipFails.get(ip) || []).filter((t) => now - t < IP_WINDOW_MS);
    if (recent.length) this.ipFails.set(ip, recent); else this.ipFails.delete(ip);
    if (recent.length >= IP_FAILS) return { ok: false, user: null, retryAfterMs: recent[0] + IP_WINDOW_MS - now };
    const lock = this.locks.get(userId);
    if (lock && lock.until > now) return { ok: false, user: null, retryAfterMs: lock.until - now };

    const row = this._row(userId);
    const good = row && (row.role === 'guest' || (typeof pin === 'string' && PIN.test(pin) && webAuth.verifyPassword(pin, row.pin_hash)));
    if (good) {
      this.locks.delete(userId);
      return { ok: true, user: { id: row.id, name: row.name, role: row.role }, retryAfterMs: 0 };
    }
    recent.push(now);
    this.ipFails.delete(ip); // re-insert: the Map stays ordered oldest first
    this.ipFails.set(ip, recent);
    if (this.ipFails.size > this.maxIps) {
      for (const [k, v] of this.ipFails) if (now - v[v.length - 1] >= IP_WINDOW_MS) this.ipFails.delete(k);
      for (const k of this.ipFails.keys()) { if (this.ipFails.size <= this.maxIps) break; this.ipFails.delete(k); }
    }
    if (row) {
      const fails = (lock ? lock.fails : 0) + 1;
      this.locks.set(userId, { fails, until: now + lockoutMs(fails) });
    }
    return { ok: false, user: null, retryAfterMs: 0 };
  }

  // --- tokens ---------------------------------------------------------------------

  createToken(userId, { kind = 'session', label = '', scopes = [], ttlMs, realm = 'int', deviceId = null, pubkey = null, via = null } = {}) {
    const token = webAuth.generateToken();
    const id = crypto.randomUUID();
    const ts = this.now();
    if (kind === 'session') { // a guest login needs no PIN, so rows must not pile up
      this._gone(this.db.prepare("SELECT id, user_id FROM user_tokens WHERE user_id = ? AND kind = 'session' AND expires_at IS NOT NULL AND expires_at <= ?").all(userId, ts));
      this._gone(this.db.prepare("SELECT id, user_id FROM user_tokens WHERE user_id = ? AND kind = 'session' AND realm = ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?").all(userId, realm, MAX_SESSIONS - 1));
    }
    const ttl = ttlMs === undefined && kind === 'session' ? SESSION_MS : ttlMs;
    this.db.prepare('INSERT INTO user_tokens (id,user_id,kind,token_hash,label,scopes,created_at,last_used,expires_at,realm,device_id,pubkey,via) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, userId, kind, webAuth.hashToken(token), label, JSON.stringify(scopes), ts, ts, ttl ? ts + ttl : null, realm, deviceId, pubkey, via);
    return { id, token };
  }

  // realm: a token only works on the port it was issued for ('int' = LAN port, 'ext' = external port)
  resolve(token, realm = 'int') {
    if (!token || typeof token !== 'string') return null;
    const t = this.db.prepare('SELECT * FROM user_tokens WHERE token_hash = ?').get(webAuth.hashToken(token));
    if (!t || t.realm !== realm) return null;
    const now = this.now();
    if (t.expires_at != null && t.expires_at <= now) { this._gone([t]); return null; } // emits user.revoked: Web Push rows go with the session
    const u = this._row(t.user_id);
    if (!u) return null;
    let exp = t.expires_at;
    if (t.last_used == null || now - t.last_used >= DAY_MS) {
      exp = t.kind === 'session' && t.realm === 'int' && t.expires_at != null ? now + SESSION_MS : t.expires_at; // ext sessions end at a fixed time
      this.db.prepare('UPDATE user_tokens SET last_used = ?, expires_at = ? WHERE id = ?').run(now, exp, t.id);
    }
    return { user: { id: u.id, name: u.name, role: u.role, lang: u.lang || null }, scopes: JSON.parse(t.scopes), tokenId: t.id, kind: t.kind, expiresAt: exp, pubkey: t.pubkey || null, via: t.via || null };
  }

  _gone(rows) {
    for (const r of rows) {
      this.db.prepare('DELETE FROM user_tokens WHERE id = ?').run(r.id);
      this.bus.emit('user.revoked', { userId: r.user_id, tokenId: r.id });
    }
    return rows.length;
  }

  revoke(tokenId) { return this._gone(this.db.prepare('SELECT id, user_id FROM user_tokens WHERE id = ?').all(tokenId)) > 0; }

  revokeUser(userId, kind) {
    if (!kind) this.deleteDevices(userId); // return value still counts tokens only
    return this._gone(kind
      ? this.db.prepare('SELECT id, user_id FROM user_tokens WHERE user_id = ? AND kind = ?').all(userId, kind)
      : this.db.prepare('SELECT id, user_id FROM user_tokens WHERE user_id = ?').all(userId));
  }

  // --- password and remembered devices (external port) ------------------------------

  // throws an English reason when refused (policy, guest); ends devices and external sessions
  setPassword(userId, pw) {
    const row = this._row(userId);
    if (!row) throw new Error('unknown user');
    if (row.role === 'guest') throw new Error('guests have no password');
    const bad = passwordProblem(pw, row.name);
    if (bad) throw new Error(bad);
    this.db.prepare('UPDATE users SET password_hash=?, updated_at=? WHERE id=?').run(webAuth.hashPassword(pw), this.now(), userId);
    this.dropExternal(userId);
  }

  clearPassword(userId) {
    if (!this._row(userId)) throw new Error('unknown user');
    this.db.prepare('UPDATE users SET password_hash=NULL, updated_at=? WHERE id=?').run(this.now(), userId);
    this.dropExternal(userId);
  }

  // devices and external sessions of one user (password set/removed)
  dropExternal(userId) {
    this._gone(this.db.prepare("SELECT id, user_id FROM user_tokens WHERE user_id = ? AND realm = 'ext'").all(userId));
    return this.deleteDevices(userId);
  }

  // Face ID sign-in on the external port: per-person grant. Off ends the sessions that came in by Face ID (device_id 'pk:...'), not the password devices.
  setExtPasskey(userId, on) {
    const row = this._row(userId);
    if (!row) throw new Error('unknown user');
    if (on && row.role === 'guest') throw new Error('guests have no Face ID access');
    this.db.prepare('UPDATE users SET ext_passkey=?, updated_at=? WHERE id=?').run(on ? 1 : 0, this.now(), userId);
    if (!on) this.dropPasskeySessions(userId);
  }

  // external sessions that signed in by Face ID: all of the user, or those of one credential
  dropPasskeySessions(userId, credId) {
    return this._gone(credId === undefined
      ? this.db.prepare("SELECT id, user_id FROM user_tokens WHERE user_id = ? AND device_id LIKE 'pk:%'").all(userId)
      : this.db.prepare('SELECT id, user_id FROM user_tokens WHERE user_id = ? AND device_id = ?').all(userId, `pk:${credId}`));
  }

  // sign-in by name on the external port: the row with password_hash, case-insensitive; null when unknown
  byName(name) {
    const r = typeof name === 'string' ? this.db.prepare('SELECT id, name, role, password_hash FROM users WHERE name = ? COLLATE NOCASE').get(name.trim()) : null;
    return r || null;
  }

  // -> { id, token }; the token is shown to the browser once, only its sha256 is stored
  createDevice(userId, { label = '', days = 90 } = {}) {
    const token = webAuth.generateToken();
    const id = crypto.randomUUID();
    const ts = this.now();
    this.db.prepare('INSERT INTO user_devices (id,user_id,token_hash,label,fails,created_at,last_used,expires_at) VALUES (?,?,?,?,0,?,?,?)')
      .run(id, userId, webAuth.hashToken(token), String(label).slice(0, 40), ts, ts, ts + days * DAY_MS);
    const old = this.db.prepare('SELECT id FROM user_devices WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 10').all(userId); // ten devices per user
    for (const o of old) this._dropDevices('id = ?', o.id);
    return { id, token };
  }

  // valid, unexpired device behind the cookie value -> { id, user: {id,name,role}, fails } or null (an expired row is deleted)
  resolveDevice(token) {
    if (!token || typeof token !== 'string') return null;
    const d = this.db.prepare('SELECT * FROM user_devices WHERE token_hash = ?').get(webAuth.hashToken(token));
    if (!d) return null;
    if (d.expires_at <= this.now()) { this._dropDevices('id = ?', d.id); return null; }
    const u = this._row(d.user_id);
    if (!u || u.role === 'guest') return null;
    return { id: d.id, user: { id: u.id, name: u.name, role: u.role }, fails: d.fails };
  }

  deviceFailed(id) {
    this.db.prepare('UPDATE user_devices SET fails = fails + 1 WHERE id = ?').run(id);
    const r = this.db.prepare('SELECT fails FROM user_devices WHERE id = ?').get(id);
    return r ? r.fails : 0;
  }

  deviceOk(id, days) {
    const ts = this.now();
    this.db.prepare('UPDATE user_devices SET fails = 0, last_used = ?, expires_at = ? WHERE id = ?').run(ts, ts + days * DAY_MS, id);
  }

  // label and dates only: never the hash
  devicesOf(userId) {
    return this.db.prepare('SELECT id, label, created_at, last_used, expires_at FROM user_devices WHERE user_id = ? ORDER BY created_at, id').all(userId)
      .map((d) => ({ id: d.id, label: d.label, createdAt: d.created_at, lastUsed: d.last_used, expiresAt: d.expires_at }));
  }

  // one device (did) or all of the user; -> number removed
  deleteDevices(userId, did) {
    return did === undefined ? this._dropDevices('user_id = ?', userId) : this._dropDevices('user_id = ? AND id = ?', userId, did);
  }

  // Every removal of a device row goes through here: the external sessions it signed in end with it (user.revoked closes their streams).
  _dropDevices(where, ...args) {
    this._gone(this.db.prepare(`SELECT id, user_id FROM user_tokens WHERE device_id IN (SELECT id FROM user_devices WHERE ${where})`).all(...args));
    return Number(this.db.prepare(`DELETE FROM user_devices WHERE ${where}`).run(...args).changes);
  }

  purgeDevices() { return this._dropDevices('expires_at <= ?', this.now()); }

  deleteDevice(id) { return this._dropDevices('id = ?', id) > 0; }

  setLang(userId, lang) {
    if (lang !== null && lang !== 'de' && lang !== 'en') throw new Error('language must be de, en or null');
    if (!this._row(userId)) throw new Error('unknown user');
    this.db.prepare('UPDATE users SET lang=? WHERE id=?').run(lang, userId);
    return this.get(userId);
  }

  // PIN change by the user themselves: ends their other sessions, keeps the one making the change (keepTokenId).
  setPin(userId, pin, keepTokenId) {
    const row = this._row(userId);
    if (!row || row.role === 'guest') throw new Error('this user has no PIN');
    if (typeof pin !== 'string' || !PIN.test(pin)) throw new Error('PIN must be 4 to 8 digits');
    this.db.prepare('UPDATE users SET pin_hash=?, updated_at=? WHERE id=?').run(webAuth.hashPassword(pin), this.now(), userId);
    this.locks.delete(userId);
    this._gone(this.db.prepare("SELECT id, user_id FROM user_tokens WHERE user_id = ? AND kind = 'session' AND id != ?").all(userId, keepTokenId || ''));
  }

  apiTokens(userId) {
    return this.db.prepare("SELECT id, label, scopes, created_at, last_used, via FROM user_tokens WHERE user_id = ? AND kind = 'api' ORDER BY created_at, id").all(userId)
      .map((t) => ({ id: t.id, label: t.label, scopes: JSON.parse(t.scopes), createdAt: t.created_at, lastUsed: t.last_used, ...(t.via ? { via: t.via } : {}) }));
  }

  // -> true when it existed and belonged to the user as an API token
  revokeApiToken(userId, tokenId) {
    const r = this.db.prepare("SELECT id, user_id FROM user_tokens WHERE id = ? AND user_id = ? AND kind = 'api'").all(tokenId, userId);
    return this._gone(r) > 0;
  }

  // --- personal view --------------------------------------------------------------

  getView(userId) {
    const r = this.db.prepare('SELECT json FROM user_views WHERE user_id = ?').get(userId);
    return r ? JSON.parse(r.json) : { version: 1, items: [] };
  }

  saveView(userId, view) {
    const items = view && Array.isArray(view.items) ? view.items : null;
    if (!items || items.length > MAX_VIEW || !items.every((i) => i && typeof i.tileId === 'string')) throw new Error(`items must be a list of up to ${MAX_VIEW} tile ids`);
    const v = { version: 1, items: items.map((i) => ({ tileId: i.tileId })), ...(this.getView(userId).start === 'me' ? { start: 'me' } : {}) };
    this._putView(userId, v);
    return v;
  }

  _putView(userId, v) {
    this.db.prepare('INSERT INTO user_views (user_id,json,updated_at) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at')
      .run(userId, JSON.stringify(v), this.now());
  }

  // Start screen of the user app: 'me' = personal view, 'home' = default (key omitted)
  setStart(userId, start) {
    if (start !== 'home' && start !== 'me') throw new Error('start must be "home" or "me"');
    if (!this._row(userId)) throw new Error('unknown user');
    const v = this.getView(userId);
    if (start === 'me') v.start = 'me'; else delete v.start;
    this._putView(userId, v);
    return start;
  }
}

module.exports = { Users, verifySecret, passwordProblem, lockoutMs, MAX_VIEW, MAX_API_TOKENS, MAX_SESSIONS };
