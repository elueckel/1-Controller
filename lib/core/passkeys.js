'use strict';

// WebAuthn (Face ID) as a step-up for UNLOCKING flagged locks. node:crypto only.
// Stored: settings row `passkeys` (credential metadata + public keys, no private material) and `hm.passkeyLocks` (lock entity ids).
// Challenges live in memory only (a restart drops them: fails closed). Nothing here logs or returns a key or a challenge
// except what the browser needs in the options (challenge, rp id, user handle, credential ids).
const crypto = require('node:crypto');
const net = require('node:net');
const { getSetting, setSetting } = require('./db');

const CHALLENGE_MS = 120000;
const MAX_CHALLENGES = 200;
const MAX_PER_USER = 5;
const MAX_CBOR = 4096;
const CODE_MS = 600000;
const CODE_TRIES = 5;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0 O 1 I
const codeHash = (c) => crypto.createHash('sha256').update(c).digest();

class PasskeyError extends Error {
  // reason: short constant for tests and the audit trail; never sent to the client
  constructor(status, message, reason, code) { super(message); Object.assign(this, { status, reason, code }); }
}
const bad = (reason) => new PasskeyError(400, 'Invalid credential', reason);
const denied = (reason) => new PasskeyError(403, 'Face ID check failed', reason, 'passkey.failed');

const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

// --- minimal CBOR: major types 0-5, definite lengths only, depth <= 8; tags, floats, 64-bit and indefinite refused ---
function cborItem(buf, o, depth) {
  if (depth > 8 || o >= buf.length) throw bad('cbor');
  const ib = buf[o++];
  const major = ib >> 5;
  const info = ib & 31;
  let n = info;
  if (o + ({ 24: 1, 25: 2, 26: 4 }[info] || 0) > buf.length) throw bad('cbor');
  if (info === 24) { n = buf[o]; o += 1; } else if (info === 25) { n = buf.readUInt16BE(o); o += 2; } else if (info === 26) { n = buf.readUInt32BE(o); o += 4; } else if (info > 23) throw bad('cbor');
  if (major === 0) return [n, o];
  if (major === 1) return [-1 - n, o];
  if (major === 2 || major === 3) {
    if (o + n > buf.length) throw bad('cbor');
    const s = buf.subarray(o, o + n);
    return [major === 2 ? s : s.toString('utf8'), o + n];
  }
  if (major === 4 || major === 5) {
    if (n > 64) throw bad('cbor');
    const arr = [];
    const map = new Map();
    for (let i = 0; i < n; i++) {
      const [k, o2] = cborItem(buf, o, depth + 1);
      o = o2;
      if (major === 4) { arr.push(k); continue; }
      if (typeof k !== 'number' && typeof k !== 'string') throw bad('cbor');
      const [v, o3] = cborItem(buf, o, depth + 1);
      o = o3;
      if (map.has(k)) throw bad('cbor');
      map.set(k, v);
    }
    return [major === 4 ? arr : map, o];
  }
  throw bad('cbor');
}

function parseAuthData(buf) {
  if (buf.length < 37) throw bad('authdata');
  const flags = buf[32];
  const out = { rpIdHash: buf.subarray(0, 32), up: Boolean(flags & 1), uv: Boolean(flags & 4), at: Boolean(flags & 0x40), counter: buf.readUInt32BE(33) };
  if (!out.at) return out;
  const idLen = buf.length >= 55 ? buf.readUInt16BE(53) : -1;
  if (idLen < 1 || idLen > 1023 || 55 + idLen > buf.length) throw bad('authdata');
  out.credId = buf.subarray(55, 55 + idLen);
  const [cose, end] = cborItem(buf, 55 + idLen, 0);
  if (end !== buf.length && !(flags & 0x80)) throw bad('authdata'); // trailing bytes only with the extension flag
  out.cose = cose;
  return out;
}

// COSE key -> {pem (SPKI), alg}. EC2 / ES256 / P-256 and RSA / RS256 only.
function coseToKey(cose) {
  if (!(cose instanceof Map)) throw bad('cose');
  const kty = cose.get(1);
  const alg = cose.get(3);
  const buf = (k) => { const v = cose.get(k); if (!Buffer.isBuffer(v)) throw bad('cose'); return v; };
  let jwk;
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    const x = buf(-2);
    const y = buf(-3);
    if (x.length !== 32 || y.length !== 32) throw bad('cose');
    jwk = { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) };
  } else if (kty === 3 && alg === -257) {
    const n = buf(-1);
    const e = buf(-2);
    if (n.length < 256 || n.length > 512 || e.length < 1 || e.length > 4) throw bad('cose');
    jwk = { kty: 'RSA', n: b64u(n), e: b64u(e) };
  } else throw bad('alg');
  try { return { pem: crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'pem' }), alg }; } catch { throw bad('cose'); }
}

// rpId + origin for a request, or null: HTTPS only, and the host must be a DNS name (WebAuthn does not work on an IP)
function contextFor(host, https) {
  if (!https || typeof host !== 'string' || host.length > 255) return null;
  const h = host.toLowerCase();
  const name = h.replace(/:\d+$/, '');
  if (net.isIP(name) || /^[\d.]+$/.test(name) || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(name)) return null;
  return { rpId: name, origin: `https://${h}` };
}

// DNS names in a certificate's subjectAltName (for the admin hint: without one the flag cannot work yet)
function dnsNamesOf(pem) {
  try { return (new crypto.X509Certificate(pem).subjectAltName || '').split(',').map((s) => s.trim()).filter((s) => s.startsWith('DNS:')).map((s) => s.slice(4)); } catch { return []; }
}

class Passkeys {
  constructor({ db, now = Date.now }) {
    Object.assign(this, { db, now });
    this.challenges = new Map(); // challenge -> binding (memory only)
    this.codes = new Map(); // userId -> { hash, expiresAt, attempts }: set-up codes from outside, memory only (a restart drops them: fails closed)
  }

  // --- flags: which lock entities need Face ID to unlock -----------------------------
  flagged() { const l = getSetting(this.db, 'hm.passkeyLocks', []); return new Set(Array.isArray(l) ? l : []); }

  setFlag(entityId, on) {
    const s = this.flagged();
    if (on) s.add(entityId); else s.delete(entityId);
    setSetting(this.db, 'hm.passkeyLocks', [...s]);
  }

  // --- stored credentials (rows of deleted users are ignored and pruned on the next write) ------
  _all() {
    const l = getSetting(this.db, 'passkeys', []);
    if (!Array.isArray(l) || !l.length) return [];
    const ids = new Set(this.db.prepare('SELECT id FROM users').all().map((r) => r.id));
    return l.filter((c) => ids.has(c.userId));
  }

  _write(list) { setSetting(this.db, 'passkeys', list); }

  list(userId, rpId) {
    return this._all().filter((c) => c.userId === userId && (!rpId || c.rpId === rpId)).map((c) => ({ id: c.id, label: c.label, createdAt: c.createdAt, lastUsed: c.lastUsed }));
  }

  has(userId, rpId) { return this._all().some((c) => c.userId === userId && c.rpId === rpId); }

  remove(userId, id) {
    const all = this._all();
    const rest = all.filter((c) => !(c.userId === userId && c.id === id));
    if (rest.length === all.length) return false;
    this._write(rest);
    return true;
  }

  revokeUser(userId) {
    const all = this._all();
    const rest = all.filter((c) => c.userId !== userId);
    this._write(rest);
    return all.length - rest.length;
  }

  // --- set-up code: lets the owner of a Face ID grant enrol a device from outside (admin issues it, one pending per user) ---
  issueCode(userId) {
    let raw = '';
    for (const b of crypto.randomBytes(8)) raw += CODE_CHARS[b % 32]; // 256 % 32 === 0: no modulo bias
    const expiresAt = this.now() + CODE_MS;
    this.codes.set(userId, { hash: codeHash(raw), expiresAt, attempts: 0 });
    return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt };
  }

  _pending(userId) {
    const c = this.codes.get(userId);
    if (c && c.expiresAt <= this.now()) { this.codes.delete(userId); return null; }
    return c || null;
  }

  // -> { ok, left } or null when nothing is pending, the user is gone or a guest. A wrong code uses an attempt; the last one deletes the code.
  checkCode(userId, code) {
    const c = this._pending(userId);
    const u = this.db.prepare('SELECT role FROM users WHERE id = ?').get(userId);
    if (!c || !u || u.role === 'guest') return null;
    const norm = String(code || '').toUpperCase().replace(/[\s-]/g, '');
    const ok = crypto.timingSafeEqual(codeHash(norm), c.hash);
    if (ok) return { ok: true, left: CODE_TRIES - c.attempts };
    return { ok: false, left: this.failCode(userId) };
  }

  // one failed try (wrong code, PIN or credential) -> tries left; 0 deletes the code
  failCode(userId) {
    const c = this._pending(userId);
    if (!c) return 0;
    c.attempts += 1;
    const left = Math.max(0, CODE_TRIES - c.attempts);
    if (!left) this.codes.delete(userId);
    return left;
  }

  dropCode(userId) { return this.codes.delete(userId); }

  codeState(userId) {
    const c = this._pending(userId);
    return c ? { expiresAt: c.expiresAt, left: Math.max(0, CODE_TRIES - c.attempts) } : null;
  }

  // admin view of one person's Face ID devices: no ids, no keys
  audit(userId) {
    return this._all().filter((c) => c.userId === userId).map((c) => ({ label: c.label, host: c.rpId, via: c.via || 'home', createdAt: c.createdAt, lastUsed: c.lastUsed }));
  }

  // --- challenges ---------------------------------------------------------------------
  _issue(bind, ctx) {
    const now = this.now();
    for (const [k, v] of this.challenges) if (now - v.at > CHALLENGE_MS) this.challenges.delete(k);
    while (this.challenges.size >= MAX_CHALLENGES) this.challenges.delete(this.challenges.keys().next().value);
    const challenge = b64u(crypto.randomBytes(32));
    this.challenges.set(challenge, { ...bind, rpId: ctx.rpId, origin: ctx.origin, at: now });
    return challenge;
  }

  // Parses clientDataJSON and checks it against the challenge it names. The challenge is deleted first: ANY attempt uses it up.
  _check(clientDataB64, type, bind, ctx) {
    const raw = bytes(clientDataB64, 2048);
    let cd;
    try { cd = JSON.parse(raw.toString('utf8')); } catch { throw bad('clientdata'); }
    if (!cd || typeof cd.challenge !== 'string') throw bad('clientdata');
    const ch = this.challenges.get(cd.challenge);
    this.challenges.delete(cd.challenge);
    if (!ch) throw denied('challenge');
    if (cd.type !== type) throw denied('type');
    if (ch.purpose !== bind.purpose || ch.keyThumb !== bind.keyThumb || ch.userId !== bind.userId || ch.tokenId !== bind.tokenId || ch.tileId !== bind.tileId) throw denied('binding');
    if (this.now() - ch.at > CHALLENGE_MS) throw denied('expired');
    if (cd.origin !== ch.origin || ch.origin !== ctx.origin || ch.rpId !== ctx.rpId || cd.crossOrigin === true) throw denied('origin');
    return { raw, ch };
  }

  // --- registration -----------------------------------------------------------------------
  registerOptions({ user, tokenId, ctx }) {
    const challenge = this._issue({ purpose: 'register', userId: user.id, tokenId, tileId: null }, ctx);
    return { publicKey: {
      challenge, rp: { id: ctx.rpId, name: '1 Controller' },
      user: { id: b64u(Buffer.from(user.id)), name: user.name, displayName: user.name },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'required' },
      excludeCredentials: this._all().filter((c) => c.userId === user.id && c.rpId === ctx.rpId).map((c) => ({ type: 'public-key', id: c.id })),
      attestation: 'none', timeout: 60000,
    } };
  }

  register({ user, tokenId, ctx, label, credential, via }) {
    if (!credential || typeof credential !== 'object' || !credential.response || typeof credential.id !== 'string') throw bad('shape');
    if (this._all().filter((c) => c.userId === user.id).length >= MAX_PER_USER) throw new PasskeyError(409, `at most ${MAX_PER_USER} Face ID credentials`, 'limit');
    this._check(credential.response.clientDataJSON, 'webauthn.create', { purpose: 'register', userId: user.id, tokenId, tileId: null }, ctx);
    const [att] = cborItem(bytes(credential.response.attestationObject, MAX_CBOR), 0, 0);
    if (!(att instanceof Map) || att.get('fmt') !== 'none' || !(att.get('attStmt') instanceof Map) || att.get('attStmt').size || !Buffer.isBuffer(att.get('authData'))) throw bad('fmt');
    const ad = parseAuthData(att.get('authData'));
    if (!ad.rpIdHash.equals(sha256(ctx.rpId))) throw bad('rpIdHash');
    if (!ad.up || !ad.uv || !ad.at) throw bad('flags');
    const id = b64u(ad.credId);
    if (id !== credential.id) throw bad('id');
    const { pem, alg } = coseToKey(ad.cose);
    const all = this._all();
    if (all.some((c) => c.id === id)) throw new PasskeyError(409, 'Credential already registered', 'duplicate');
    this._write([...all, { id, userId: user.id, label, publicKey: pem, alg, rpId: ctx.rpId, signCount: ad.counter, createdAt: this.now(), lastUsed: null, ...(via ? { via } : {}) }]);
    return { id, label };
  }

  // --- assertion (the unlock itself) ----------------------------------------------------------
  assertionOptions({ user, tokenId, tileId, ctx, purpose = 'unlock' }) {
    const challenge = this._issue({ purpose, userId: user.id, tokenId, tileId }, ctx);
    return { publicKey: {
      challenge, rpId: ctx.rpId, userVerification: 'required', timeout: 60000,
      allowCredentials: this._all().filter((c) => c.userId === user.id && c.rpId === ctx.rpId).map((c) => ({ type: 'public-key', id: c.id })),
    } };
  }

  // Throws PasskeyError unless the assertion is fresh, bound to this user, session, tile and host, and signed by one of the user's keys.
  verify({ user, tokenId, tileId, ctx, assertion, purpose = 'unlock' }) {
    if (!assertion || typeof assertion !== 'object' || typeof assertion.id !== 'string' || !assertion.response) throw denied('shape');
    const r = assertion.response;
    const { raw, ch } = this._check(r.clientDataJSON, 'webauthn.get', { purpose, userId: user.id, tokenId, tileId }, ctx);
    const all = this._all();
    const cred = all.find((c) => c.id === assertion.id && c.userId === user.id);
    if (!cred) throw denied('credential');
    this._finish(all, cred, ch, r, raw);
    return true;
  }

  // Shared tail of every assertion: rp id, authenticator data, UP/UV, signature, signCount, write-back. Reasons are audit constants.
  _finish(all, cred, ch, r, raw) {
    if (cred.rpId !== ch.rpId) throw denied('rpId');
    let authData;
    let ad;
    try { authData = bytes(r.authenticatorData, 1024); ad = parseAuthData(authData); } catch { throw denied('authdata'); }
    if (!ad.rpIdHash.equals(sha256(ch.rpId))) throw denied('rpIdHash');
    if (!ad.up || !ad.uv) throw denied('flags');
    let ok = false;
    try { ok = crypto.verify('sha256', Buffer.concat([authData, sha256(raw)]), cred.publicKey, bytes(r.signature, 1024)); } catch { ok = false; }
    if (!ok) throw denied('signature');
    // 0 and 0 is allowed on purpose: iCloud Keychain passkeys do not count
    if ((cred.signCount || ad.counter) && ad.counter <= cred.signCount) throw denied('signCount');
    cred.signCount = ad.counter;
    cred.lastUsed = this.now();
    this._write(all);
  }

  // --- Face ID sign-in on the external port (no session yet: bound to the hash of the browser's session key, not to a user) ---
  loginOptions({ ctx, keyThumb }) {
    const challenge = this._issue({ purpose: 'login', userId: null, tokenId: null, tileId: null, keyThumb }, ctx);
    return { publicKey: { challenge, rpId: ctx.rpId, userVerification: 'required', timeout: 60000 } }; // no allowCredentials: the passkey picker names nobody
  }

  // -> { userId, credId }; throws PasskeyError ('credential' = unknown key). allow(userId): the grant check, before the counter is written
  verifyLogin({ ctx, assertion, keyThumb, allow = () => true }) {
    if (!assertion || typeof assertion !== 'object' || typeof assertion.id !== 'string' || !assertion.response) throw denied('shape');
    const r = assertion.response;
    const { raw, ch } = this._check(r.clientDataJSON, 'webauthn.get', { purpose: 'login', userId: null, tokenId: null, tileId: null, keyThumb }, ctx);
    const all = this._all();
    const cred = all.find((c) => c.id === assertion.id);
    if (!cred) throw denied('credential');
    if (!allow(cred.userId)) throw denied('access');
    this._finish(all, cred, ch, r, raw);
    return { userId: cred.userId, credId: cred.id };
  }
}

function bytes(s, max) {
  if (typeof s !== 'string' || s.length > max * 2) throw bad('encoding');
  const b = Buffer.from(s, 'base64url');
  if (b.length > max) throw bad('encoding');
  return b;
}

module.exports = { Passkeys, PasskeyError, contextFor, dnsNamesOf, cborItem, parseAuthData, coseToKey, CHALLENGE_MS, MAX_CHALLENGES, CODE_MS, CODE_TRIES };
