'use strict';

// Web Push (RFC 8030 transport, RFC 8291 aes128gcm encryption, RFC 8292 VAPID). Node crypto only.
// Outbound HTTPS goes only to allowlisted push services, https on 443, no redirects, short timeout.
const crypto = require('crypto');
const { getSetting, setSetting } = require('./db');

const DEFAULT_HOSTS = ['fcm.googleapis.com', '*.push.apple.com', 'updates.push.services.mozilla.com', '*.notify.windows.com'];
const DEFAULTS = { hosts: DEFAULT_HOSTS, subject: 'mailto:webpush@advanced-controller.invalid', hcuOfflineMin: 15, inboxTempHours: 24 };
const MAX_PER_USER = 10;
const MAX_PAYLOAD = 3000; // bytes of JSON
const TTL_S = 4 * 3600;
const RS = 4096;
const SEND_MAX = 30;
const SEND_WINDOW_MS = 3600e3; // per app user, in memory

class WebPushError extends Error { constructor(m, status = 400) { super(m); this.status = status; } }

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => {
  if (typeof s !== 'string' || s.length > 400 || !/^[A-Za-z0-9_-]+={0,2}$/.test(s)) throw new WebPushError('bad base64url');
  return Buffer.from(s, 'base64url');
};
const hkdf = (ikm, salt, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

// RFC 8291 section 3: one record, no padding.
function encrypt(plaintext, { p256dh, auth }, { salt = crypto.randomBytes(16), asPrivate = null } = {}) {
  const uaPublic = Buffer.isBuffer(p256dh) ? p256dh : fromB64u(p256dh);
  const authSecret = Buffer.isBuffer(auth) ? auth : fromB64u(auth);
  const pt = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext);
  if (pt.length + 1 + 16 > RS) throw new WebPushError('payload too large');
  const ecdh = crypto.createECDH('prime256v1');
  if (asPrivate) ecdh.setPrivateKey(Buffer.isBuffer(asPrivate) ? asPrivate : fromB64u(asPrivate)); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(uaPublic); // throws for a point that is not on the curve
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdf(secret, authSecret, keyInfo, 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const c = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  const ct = Buffer.concat([c.update(Buffer.concat([pt, Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4); rs.writeUInt32BE(RS);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ct]);
}

function generateVapid() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  return { publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])), vapidSecret: jwk.d };
}

// RFC 8292: 'vapid t=<jwt>, k=<public key>'
function vapidAuth(endpoint, { publicKey, vapidSecret }, subject, nowS = Math.floor(Date.now() / 1000)) {
  const raw = fromB64u(publicKey);
  const key = crypto.createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33, 65)), d: vapidSecret }, format: 'jwk' });
  const input = `${b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }))}.${b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: nowS + 12 * 3600, sub: subject }))}`;
  const sig = crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${input}.${b64u(sig)}, k=${publicKey}`;
}

function hostAllowed(endpoint, patterns) {
  let u;
  try { u = new URL(endpoint); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port !== '') return false;
  const h = u.hostname.toLowerCase();
  if (h.startsWith('[') || /^[\d.]+$/.test(h)) return false; // IP literals never match
  return (patterns || []).some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

// Validates a browser PushSubscription; messages are generic and never echo the input.
function cleanSubscription(sub, patterns) {
  const keys = sub && typeof sub === 'object' ? sub.keys : null;
  const endpoint = sub && sub.endpoint;
  if (typeof endpoint !== 'string' || endpoint.length > 1024 || !hostAllowed(endpoint, patterns)) throw new WebPushError('endpoint is not an allowed push service');
  if (!keys || typeof keys !== 'object') throw new WebPushError('subscription keys are invalid');
  let p, a;
  try {
    p = fromB64u(keys.p256dh);
    a = fromB64u(keys.auth);
    if (p.length !== 65 || p[0] !== 4 || a.length !== 16) throw new Error('shape');
    const t = crypto.createECDH('prime256v1'); t.generateKeys(); t.computeSecret(p);
  } catch { throw new WebPushError('subscription keys are invalid'); }
  return { endpoint, p256dh: keys.p256dh.replace(/=+$/, ''), auth: keys.auth.replace(/=+$/, '') };
}

const clean = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').slice(0, n);
function buildPayload({ title, body, tag, url, unread }) {
  const o = { title: clean(title, 120), body: clean(body, 1000), tag: clean(tag, 64), url: typeof url === 'string' && /^\/(#\/\w+)?$/.test(url) ? url : '/' };
  if (Number.isInteger(unread) && unread >= 0) o.unread = Math.min(unread, 999); // app icon badge; anything else is dropped
  let out = JSON.stringify(o);
  while (Buffer.byteLength(out) > MAX_PAYLOAD && o.body.length) {
    o.body = Array.from(o.body).slice(0, Math.floor(Array.from(o.body).length * 0.75)).join('');
    out = JSON.stringify(o);
  }
  return Buffer.from(out);
}

function uaLabel(ua) {
  const s = String(ua || '');
  const os = /iPhone/.test(s) ? 'iPhone' : /iPad/.test(s) ? 'iPad' : /Android/.test(s) ? 'Android' : /Windows/.test(s) ? 'Windows' : /Mac OS X|Macintosh/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : 'Device';
  const br = /Edg\//.test(s) ? 'Edge' : /Firefox|FxiOS/.test(s) ? 'Firefox' : /Chrome|CriOS/.test(s) ? 'Chrome' : /Safari/.test(s) ? 'Safari' : '';
  return br ? `${os} ${br}` : os;
}

// hours a temporary inbox row lives (whole 1-168, else the default); read when the row is stored
const inboxTempHours = (db) => {
  const h = getSetting(db, 'webpush', {}).inboxTempHours;
  return Number.isInteger(h) && h >= 1 && h <= 168 ? h : DEFAULTS.inboxTempHours;
};

class WebPush {
  constructor({ db, bus, fetchImpl = fetch, now = Date.now, log = () => {}, timeoutMs = 10000 }) {
    Object.assign(this, { db, bus, fetchImpl, now, log, timeoutMs });
    this.sends = new Map();
    if (bus) { try { bus.on('user.revoked', ({ tokenId }) => this.removeToken(tokenId)); } catch { /* no bus: cleanup by expiry only */ } }
  }

  // never includes the keys
  settings() {
    const s = getSetting(this.db, 'webpush', {});
    return {
      hosts: Array.isArray(s.hosts) && s.hosts.length ? s.hosts : DEFAULTS.hosts,
      subject: typeof s.subject === 'string' && s.subject ? s.subject : DEFAULTS.subject,
      hcuOfflineMin: Number.isInteger(s.hcuOfflineMin) ? s.hcuOfflineMin : DEFAULTS.hcuOfflineMin,
      inboxTempHours: inboxTempHours(this.db),
    };
  }

  saveSettings(b) {
    if (!b || typeof b !== 'object') throw new WebPushError('invalid body');
    const cur = getSetting(this.db, 'webpush', {});
    const next = { ...cur };
    if (b.hosts !== undefined) {
      if (!Array.isArray(b.hosts) || b.hosts.length < 1 || b.hosts.length > 20) throw new WebPushError('hosts must list 1 to 20 push service hosts');
      const hosts = b.hosts.map((h) => String(h).trim().toLowerCase());
      if (!hosts.every((h) => /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h))) throw new WebPushError('a host pattern is invalid (example: *.push.example.com)');
      next.hosts = [...new Set(hosts)];
    }
    if (b.subject !== undefined) {
      if (typeof b.subject !== 'string' || b.subject.length > 200 || !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/.test(b.subject)) throw new WebPushError('subject must be a mailto: or https: URL');
      next.subject = b.subject;
    }
    if (b.hcuOfflineMin !== undefined) {
      if (!Number.isInteger(b.hcuOfflineMin) || b.hcuOfflineMin < 1 || b.hcuOfflineMin > 1440) throw new WebPushError('hcuOfflineMin must be 1 to 1440');
      next.hcuOfflineMin = b.hcuOfflineMin;
    }
    if (b.inboxTempHours !== undefined) {
      if (!Number.isInteger(b.inboxTempHours) || b.inboxTempHours < 1 || b.inboxTempHours > 168) throw new WebPushError('inboxTempHours must be 1 to 168');
      next.inboxTempHours = b.inboxTempHours;
    }
    setSetting(this.db, 'webpush', next);
    return this.settings();
  }

  // Generated on first use, or after a redacted restore. Never logged, never returned except the public half.
  keys() {
    const s = getSetting(this.db, 'webpush', {});
    if (s.publicKey && s.vapidSecret) return { publicKey: s.publicKey, vapidSecret: s.vapidSecret };
    const k = generateVapid();
    setSetting(this.db, 'webpush', { ...s, ...k });
    this.log('web push: VAPID keys generated');
    return k;
  }

  publicKey() { return this.keys().publicKey; }

  list(userId) {
    return this.db.prepare('SELECT label, created_at, last_ok, last_error FROM push_subscriptions WHERE user_id=? ORDER BY created_at').all(userId)
      .map((r) => ({ label: r.label, createdAt: r.created_at, lastOk: r.last_ok, lastError: r.last_error }));
  }

  count(userId) { return this.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id=?').get(userId).n; }

  adminView() {
    const users = this.db.prepare(`SELECT u.id, u.name, COUNT(s.id) AS devices, MAX(s.last_ok) AS last_ok, COUNT(s.last_error) AS errors,
      (SELECT COUNT(*) FROM messages m WHERE m.user_id = u.id) AS messages -- ponytail: counts expired temporary rows until the next purge
      FROM users u LEFT JOIN push_subscriptions s ON s.user_id = u.id WHERE u.role <> 'guest' GROUP BY u.id ORDER BY u.name`).all()
      .map((r) => ({ id: r.id, name: r.name, devices: r.devices, lastOk: r.last_ok, errors: r.errors, messages: r.messages })); // counts only, never contents
    return { publicKey: this.publicKey(), ...this.settings(), users };
  }

  subscribe(userId, tokenId, sub, ua, replaces) {
    const c = cleanSubscription(sub, this.settings().hosts);
    if (typeof replaces === 'string') this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?').run(replaces, userId);
    this.db.prepare(`INSERT INTO push_subscriptions (id,user_id,token_id,endpoint,p256dh,auth,label,created_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id, token_id=excluded.token_id, p256dh=excluded.p256dh, auth=excluded.auth, label=excluded.label, last_error=NULL`)
      .run(crypto.randomUUID(), userId, tokenId || null, c.endpoint, c.p256dh, c.auth, uaLabel(ua), this.now());
    this.db.prepare('DELETE FROM push_subscriptions WHERE user_id=? AND id NOT IN (SELECT id FROM push_subscriptions WHERE user_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?)').run(userId, userId, MAX_PER_USER);
    return this.count(userId);
  }

  unsubscribe(userId, endpoint) {
    if (typeof endpoint !== 'string') return false;
    return Number(this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint=? AND user_id=?').run(endpoint, userId).changes) > 0;
  }

  removeToken(tokenId) { if (tokenId) this.db.prepare('DELETE FROM push_subscriptions WHERE token_id=?').run(tokenId); }

  async sendToUser(userId, msg) {
    const rows = this.db.prepare('SELECT * FROM push_subscriptions WHERE user_id=?').all(userId);
    const now = this.now();
    const w = (this.sends.get(userId) || []).filter((t) => now - t < SEND_WINDOW_MS);
    if (w.length >= SEND_MAX) { this.sends.set(userId, w); return { sent: 0, total: rows.length, failures: ['rate limited'] }; }
    w.push(now);
    this.sends.set(userId, w);
    if (!rows.length) return { sent: 0, total: 0, failures: [] };
    const payload = buildPayload(msg);
    const s = this.settings();
    const keys = this.keys();
    const res = await Promise.all(rows.map((r) => this._sendOne(r, payload, s, keys, msg)));
    const failures = res.filter((x) => x !== true);
    if (failures.length) this.log(`web push: ${failures.length} of ${rows.length} devices failed (${failures.join(', ')})`, 'warn');
    return { sent: rows.length - failures.length, total: rows.length, failures };
  }

  _mark(row, text) {
    this.db.prepare('UPDATE push_subscriptions SET last_error=?, last_error_at=? WHERE id=?').run(text, this.now(), row.id);
    return text;
  }

  // Resolves true, or the short failure reason. Never throws, never logs the endpoint or keys.
  async _sendOne(row, payload, s, keys, msg) {
    if (!hostAllowed(row.endpoint, s.hosts)) return this._mark(row, 'host not allowed');
    let body, authz;
    try {
      body = encrypt(payload, { p256dh: row.p256dh, auth: row.auth });
      authz = vapidAuth(row.endpoint, keys, s.subject, Math.floor(this.now() / 1000));
    } catch { return this._mark(row, 'bad keys'); }
    let res;
    try {
      res = await this.fetchImpl(row.endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
        headers: { TTL: String(msg.ttlS || TTL_S), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: authz },
        body,
      });
    } catch (err) {
      return this._mark(row, err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'timeout' : 'network error');
    }
    try { if (res.body && res.body.cancel) res.body.cancel(); } catch { /* never read */ }
    if (res.status === 404 || res.status === 410) { this.db.prepare('DELETE FROM push_subscriptions WHERE id=?').run(row.id); return `HTTP ${res.status} (device removed)`; }
    if (res.status >= 200 && res.status < 300) { this.db.prepare('UPDATE push_subscriptions SET last_ok=?, last_error=NULL WHERE id=?').run(this.now(), row.id); return true; }
    return this._mark(row, `HTTP ${res.status}`);
  }
}

module.exports = { inboxTempHours, WebPush, WebPushError, encrypt, vapidAuth, hostAllowed, cleanSubscription, buildPayload, clean, uaLabel, DEFAULT_HOSTS };
