'use strict';

// Sign-in protection of the external user port: settings row `external` (limits, validated), per-IP failure
// windows with escalating bans (the in-app counterpart of fail2ban), a global brake and the attack log (table
// auth_log, one AC-AUTH line per event on stdout for a host-side fail2ban). Never gets a name, PIN, password or
// token: rows carry the address, a reason code and, for verified identities only, the user id.

const net = require('net');
const crypto = require('crypto');
const { getSetting } = require('./db');

const DEFAULTS = {
  enabled: false, port: 9821, maxFails: 5, windowMin: 15, banMinutes: [15, 60, 240, 1440], resetHours: 24,
  globalMax: 30, globalWindowMin: 10, globalBlockMin: 15, allowlist: [], devicePinFails: 5, deviceDays: 90,
  sessionHours: 24, logDays: 90, unlock: 'passkey', hsts: true, internalLanOnly: true, enrolViaTunnel: false, shortcuts: false,
};
const RANGES = { port: [9002, 9999], maxFails: [3, 20], windowMin: [1, 1440], resetHours: [1, 720], globalMax: [5, 1000], globalWindowMin: [1, 60], globalBlockMin: [1, 1440], devicePinFails: [3, 10], deviceDays: [1, 365], sessionHours: [1, 168], logDays: [7, 365] };
const NO_BRAKE = new Set(['no_device', 'passkey', 'unknown_key', 'sig', 'bad_token']);
const MAX_IPS = 5000;
const MAX_ROWS = 20000;
const TRIM_EVERY = 500;
const MIN_MS = 60000;
const HOUR_MS = 3600000;
const SHARED_LOG_PER_MIN = 60; // log lines per minute for a shared address; the rest is only counted (quiet)
const NAME_FREE = 2; // failed passwords in a row per name before the wait starts
const NAME_CAP_S = 900;
const MAX_NAMES = 2000;

const stripV4 = (ip) => String(ip || '').replace(/^::ffff:/i, '');
// Ban/failure key: IPv4 as is; IPv6 (zone id dropped) grouped by its /64 as 'a:b:c:d::', so one household prefix is one address
// (a client rotates the lower 64 bits at will). Anything that is not an IP ('unknown', '*') stays as it is.
function keyOf(ip) {
  const a = stripV4(ip).split('%')[0].toLowerCase();
  if (!net.isIPv6(a)) return stripV4(ip);
  const [head, tail] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = tail === undefined ? [] : tail ? tail.split(':') : [];
  const g = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  if (g.length !== 8 || g.some((x) => x.includes('.'))) return stripV4(ip); // embedded IPv4 notation: kept whole (not produced by the tunnel peer or CF)
  return `${g.slice(0, 4).map((x) => parseInt(x, 16).toString(16)).join(':')}::`;
}
// A shared address stands for many users (port forward, Docker NAT): it is never banned or allow-listed and its log is capped.
// ponytail: a forwarder that connects over loopback is not recognised (loopback stays banable); 'unknown' counts as shared.
function sharedAddress(ip) {
  const a = stripV4(ip);
  if (a === 'unknown') return true;
  const { isLanAddress, isLoopback } = require('../web/user'); // lazy: circular
  return isLanAddress(a) && !isLoopback(a);
}
// RAM-only key for the per-account wait: the guard never holds a plain name
const nameKey = (name) => crypto.createHash('sha256').update(String(name).trim().toLowerCase()).digest('base64url');
function ipInt(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m || m.slice(1).some((x) => String(Number(x)) !== x || Number(x) > 255)) return null;
  return m.slice(1).reduce((a, x) => a * 256 + Number(x), 0);
}
// 'a.b.c.d' or 'a.b.c.d/8..32' -> { net, mask } (never /0..7: that would be "everybody")
function parseCidr(s) {
  if (typeof s !== 'string') return null;
  const [ip, bits, extra] = s.split('/');
  const n = ipInt(ip);
  const b = bits === undefined ? 32 : /^\d{1,2}$/.test(bits) ? Number(bits) : NaN;
  if (extra !== undefined || n === null || !(b >= 8 && b <= 32)) return null;
  const mask = b === 32 ? 0xffffffff : (0xffffffff << (32 - b)) >>> 0;
  return { net: (n & mask) >>> 0, mask };
}
const allowed = (ip, list) => { const n = ipInt(stripV4(ip)); return n !== null && list.some((c) => { const p = parseCidr(c); return p && ((n & p.mask) >>> 0) === p.net; }); };

// Merges a partial change over `base` (defaults when omitted); throws Error('invalid <key>') on the first bad value.
function validate(input, base = DEFAULTS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('invalid settings');
  const out = { ...base };
  for (const [k, v] of Object.entries(input)) {
    const bad = () => new Error(`invalid ${k}`);
    if (!(k in DEFAULTS)) throw new Error(`unknown setting ${k}`);
    if (k in RANGES) { if (!Number.isInteger(v) || v < RANGES[k][0] || v > RANGES[k][1]) throw bad(); } else if (typeof DEFAULTS[k] === 'boolean') { if (typeof v !== 'boolean') throw bad(); } else if (k === 'unlock') { if (v !== 'never' && v !== 'passkey') throw bad(); } else if (k === 'banMinutes') {
      if (!Array.isArray(v) || v.length < 1 || v.length > 6 || !v.every((x, i) => Number.isInteger(x) && x >= 1 && x <= 10080 && (i === 0 || x >= v[i - 1]))) throw bad();
    } else if (k === 'allowlist') {
      if (!Array.isArray(v) || v.length > 20 || !v.every((x) => parseCidr(x))) throw bad();
    }
    out[k] = Array.isArray(v) ? [...v] : v;
  }
  return out;
}

// Stored row over the defaults; a bad stored value falls back to the safe defaults (listener off).
function load(db) {
  try { return validate(getSetting(db, 'external', {})); } catch { return { ...DEFAULTS, banMinutes: [...DEFAULTS.banMinutes], allowlist: [] }; }
}

class ExtGuard {
  // settings(): current limits; onAlert(event, reason) fires on ban / global_block / device revoked by PIN failures
  constructor({ db, now = Date.now, settings = () => load(db), onAlert = () => {}, port = () => settings().port }) {
    Object.assign(this, { db, now, settings, onAlert, port });
    // ponytail: failure windows live in memory and start empty after a restart; bans and the global block come back from auth_log
    this.fails = new Map(); // ip -> [ts]
    this.bans = new Map(); // ip -> until
    this.global = [];
    this.globalUntil = 0;
    this.names = new Map(); // nameKey -> { n, until, last }
    this.quiet = 0; this.qMin = 0; this.qN = 0; // shared address: failures not logged
    this.refused = 0; // refused while banned: counted, not logged
    this.inserts = 0;
    this._load();
  }

  _load() {
    const now = this.now();
    for (const r of this.db.prepare("SELECT ip, MAX(id) AS id, until FROM auth_log WHERE event = 'ban' AND until > ? GROUP BY ip").all(now)) {
      if (!sharedAddress(r.ip) && !this.db.prepare("SELECT 1 FROM auth_log WHERE event = 'unban' AND ip = ? AND id > ?").get(r.ip, r.id)) this.bans.set(r.ip, r.until);
    }
    const g = this.db.prepare("SELECT id, until FROM auth_log WHERE event = 'global_block' ORDER BY id DESC LIMIT 1").get();
    if (g && g.until > now && !this.db.prepare("SELECT 1 FROM auth_log WHERE event = 'unban' AND ip = '*' AND id > ?").get(g.id)) this.globalUntil = g.until;
  }

  // port: the listener the event came from (the tunnel instance passes 443); default is the external port setting
  log(event, ip, reason = null, userId = null, until = null, port = undefined) {
    const ip2 = keyOf(ip) || 'unknown';
    const pt = port === undefined || port === null ? this.port() : port;
    this.db.prepare('INSERT INTO auth_log (ts, ip, port, event, reason, until, user_id) VALUES (?,?,?,?,?,?,?)').run(this.now(), ip2, pt, event, reason, until, userId);
    // bound the table here, not only in purge(): a flood must not grow it between purges. O(deleted) by the primary key.
    if (++this.inserts % TRIM_EVERY === 0) this.db.prepare('DELETE FROM auth_log WHERE id <= (SELECT MAX(id) FROM auth_log) - ?').run(MAX_ROWS);
    console.log(`${new Date(this.now()).toISOString()} AC-AUTH event=${event} ip=${ip2} port=${pt} reason=${reason || '-'}${until ? ` until=${new Date(until).toISOString()}` : ''}`); // not log(): its filter drops lines with password/token words
    if (event === 'ban' || event === 'global_block' || (event === 'device_revoked' && reason === 'pin_failures') || (event === 'enrol_failed' && reason === 'locked')) { try { this.onAlert(event, reason); } catch { /* an alert must not break sign-in */ } }
  }

  // Is this address held back? password: the password step (global block applies too). -> 0 or Retry-After seconds
  blockedFor(ip, { password = true } = {}) {
    const now = this.now();
    const a = keyOf(ip);
    const shared = sharedAddress(ip);
    if (!shared && allowed(stripV4(ip), this.settings().allowlist)) return 0;
    const until = Math.max(shared ? 0 : this.bans.get(a) || 0, password ? this.globalUntil : 0);
    if (until <= now) { if ((this.bans.get(a) || 0) <= now) this.bans.delete(a); return 0; }
    this.refused += 1;
    return Math.max(1, Math.ceil((until - now) / 1000));
  }

  // One failed sign-in step from this address. userId only when the identity was verified server-side (never a guessed name).
  fail(ip, reason, userId = null, port = undefined) {
    const a = keyOf(ip) || 'unknown';
    const cfg = this.settings();
    const now = this.now();
    const shared = sharedAddress(ip);
    if (!shared) this.log('fail', a, reason, userId, null, port);
    else {
      if (now - this.qMin >= MIN_MS) { this.qMin = now; this.qN = 0; }
      if (this.qN < SHARED_LOG_PER_MIN) { this.qN += 1; this.log('fail', a, reason, userId, null, port); } else this.quiet += 1;
    }
    if (!shared && allowed(stripV4(ip), cfg.allowlist)) return; // never banned, not counted globally; still needs the password
    const win = shared ? [] : (this.fails.get(a) || []).filter((t) => now - t < cfg.windowMin * MIN_MS);
    if (!shared) {
      win.push(now);
      this.fails.delete(a); // re-insert: the Map stays oldest first
      this.fails.set(a, win);
      while (this.fails.size > MAX_IPS) this.fails.delete(this.fails.keys().next().value);
    }
    // a device-less PIN attempt cannot guess anything and costs no scrypt run: counting it would let anyone hold the global brake (and so every password login) shut
    // Face ID failures (passkey, unknown_key, sig) cost no scrypt run and guess nothing either: they ban the address, they do not feed the brake
    if (!NO_BRAKE.has(reason)) {
      this.global = this.global.filter((t) => now - t < cfg.globalWindowMin * MIN_MS);
      this.global.push(now);
      if (this.global.length > cfg.globalMax && this.globalUntil <= now) {
        this.globalUntil = now + cfg.globalBlockMin * MIN_MS;
        this.log('global_block', '*', 'global', null, this.globalUntil, port);
      }
    }
    if (!shared && win.length >= cfg.maxFails && !(this.bans.get(a) > now)) {
      const level = this.db.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE ip = ? AND event = 'ban' AND ts >= ?").get(a, now - cfg.resetHours * HOUR_MS).n;
      const until = now + cfg.banMinutes[Math.min(level, cfg.banMinutes.length - 1)] * MIN_MS;
      this.bans.set(a, until);
      this.fails.delete(a);
      this.log('ban', a, 'threshold', null, until, port);
    }
  }

  // Per-account wait at the password step only. -> 0 or seconds to wait (counts as refused)
  nameWait(name) {
    const e = this.names.get(nameKey(name));
    const left = e ? Math.ceil((e.until - this.now()) / 1000) : 0;
    if (left <= 0) return 0;
    this.refused += 1;
    return left;
  }

  nameFail(name) {
    const now = this.now();
    const k = nameKey(name);
    let e = this.names.get(k);
    if (e && now - e.last >= this.settings().resetHours * HOUR_MS) e = null;
    const n = (e ? e.n : 0) + 1;
    const wait = n <= NAME_FREE ? 0 : Math.min(2 ** (n - NAME_FREE), NAME_CAP_S);
    this.names.delete(k); // re-insert: oldest first
    this.names.set(k, { n, until: now + wait * 1000, last: now });
    while (this.names.size > MAX_NAMES) this.names.delete(this.names.keys().next().value);
  }

  nameOk(name) { this.names.delete(nameKey(name)); }

  clearNames() { const n = this.names.size; this.names.clear(); return n; }

  nameWaits() { const t = this.now(); let n = 0; for (const e of this.names.values()) if (e.until > t) n += 1; return n; }

  success(ip, userId, port = undefined) { this.log('login', ip, null, userId, null, port); }

  // admin lifts a ban ('*' = the global block)
  unban(ip0) {
    const ip = keyOf(ip0);
    const had = this.bans.delete(ip) || (ip === '*' && this.globalUntil > this.now());
    if (ip === '*') this.globalUntil = 0;
    this.fails.delete(ip);
    if (had) this.log('unban', ip, 'admin');
    return had;
  }

  purge() {
    const cfg = this.settings();
    const cutoff = this.now() - Math.max(cfg.logDays * 24, cfg.resetHours) * HOUR_MS; // the ban level of an address needs its rows for resetHours
    for (const [k, e] of this.names) if (this.now() - e.last >= cfg.resetHours * HOUR_MS) this.names.delete(k);
    const a = Number(this.db.prepare('DELETE FROM auth_log WHERE ts < ?').run(cutoff).changes);
    const b = Number(this.db.prepare('DELETE FROM auth_log WHERE id NOT IN (SELECT id FROM auth_log ORDER BY id DESC LIMIT ?)').run(MAX_ROWS).changes);
    return a + b;
  }
}

module.exports = { sharedAddress, keyOf, ExtGuard, DEFAULTS, validate, load, parseCidr, allowed, MAX_ROWS };
