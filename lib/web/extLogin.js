'use strict';

// Sign-in on the external user port. No name list: the first sign-in on a device takes name + password and
// leaves a device cookie; after that the device cookie + PIN is enough. Every failure of the password step
// answers the same 401 (no hint whether the name exists). Called from userApi.js only when `external` is set.
const crypto = require('crypto');
const { webAuth } = require('homematic-tools');
const { verifySecret } = require('../core/users');
const { Passkeys, PasskeyError, contextFor } = require('../core/passkeys');
const { keyOf, sharedAddress } = require('../core/extGuard');
const i18n = require('../core/i18n');

const SESSION_COOKIE = '__Host-ac_ext';
const DEVICE_COOKIE = '__Secure-ac_dev';
const DEVICE_PATH = '/api/v1/app/login/';
const FAILED = { error: 'Sign-in failed.' };
const MAX_INFLIGHT = 2; // concurrent scrypt checks: they run on the libuv thread pool, not the event loop, but must not starve it
const PIN = /^\d{4,8}$/;

const BOOT_MS = Date.now(); // a signed write must be stamped after this: a header captured before a restart cannot be replayed after it
const SKEW_MS = 60000;
const NONCE_KEEP_MS = 2 * SKEW_MS + 5000;
const MAX_NONCES = 256; // per session; full of fresh ones = refuse (fail closed)
const nonces = new Map(); // session token id -> Map(nonce -> ts). Module level: the 9821 and the tunnel instance share it. Memory only.
const OPT_PER_MIN = 10;
const OPT_SHARED_PER_MIN = 60; // shared address (all users behind one NAT): 60/min x 120 s challenge life = 120 < MAX_CHALLENGES 200 in passkeys.js
const b64u = (b) => Buffer.from(b).toString('base64url');
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

// Strict session key from the browser: EC P-256 public JWK, 32-byte x and y, no private part, nothing else. -> canonical {kty,crv,x,y} or null
function cleanJwk(j) {
  if (!j || typeof j !== 'object' || Array.isArray(j) || 'd' in j) return null;
  if (Object.keys(j).some((k) => !['kty', 'crv', 'x', 'y', 'ext', 'key_ops'].includes(k))) return null;
  if (j.kty !== 'EC' || j.crv !== 'P-256' || typeof j.x !== 'string' || typeof j.y !== 'string') return null;
  const ok = (v) => /^[A-Za-z0-9_-]{43}$/.test(v) && Buffer.from(v, 'base64url').length === 32;
  if (!ok(j.x) || !ok(j.y)) return null;
  const k = { kty: 'EC', crv: 'P-256', x: j.x, y: j.y };
  try { crypto.createPublicKey({ key: k, format: 'jwk' }); } catch { return null; }
  return k;
}
const thumbOf = (k) => b64u(sha256(JSON.stringify({ crv: k.crv, kty: k.kty, x: k.x, y: k.y })));

// A write on a Face ID session must carry X-AC-Sig: <ts>.<nonce>.<sig>. sig = ECDSA P-256 (P1363) by the session key over
// "ac1\nMETHOD\nurl\nts\nnonce\nb64u(sha256(body))". -> true when valid and fresh (the nonce is then used up).
function signed(req, auth, rawBody, now = Date.now()) {
  const m = /^(\d{10,16})\.([A-Za-z0-9_-]{16,64})\.([A-Za-z0-9_-]{80,100})$/.exec(String(req.headers['x-ac-sig'] || ''));
  if (!m) return false;
  const ts = Number(m[1]);
  if (Math.abs(ts - now) > SKEW_MS || ts < BOOT_MS) return false;
  let ok = false;
  try {
    const key = crypto.createPublicKey({ key: cleanJwk(JSON.parse(auth.pubkey)), format: 'jwk' });
    const data = `ac1\n${req.method}\n${req.url}\n${m[1]}\n${m[2]}\n${b64u(sha256(Buffer.from(rawBody || '', 'utf8')))}`;
    ok = crypto.verify('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3], 'base64url'));
  } catch { ok = false; }
  if (!ok) return false;
  let seen = nonces.get(auth.tokenId);
  if (!seen) {
    if (nonces.size > 2000) for (const [k, v] of nonces) if (!v.size) nonces.delete(k);
    seen = new Map();
    nonces.set(auth.tokenId, seen);
  }
  for (const [n, t] of seen) if (now - t > NONCE_KEEP_MS) seen.delete(n);
  if (seen.has(m[2]) || seen.size >= MAX_NONCES) return false;
  seen.set(m[2], ts);
  return true;
}

const readCookie = (req, name) => { try { return webAuth.parseCookies(req)[name]; } catch { return undefined; } };

function createExtLogin({ users, ext, scopesOf }) {
  const pkLogin = new Passkeys({ db: users.db }); // its own challenge memory: an internet flood of options cannot evict the unlock challenges
  const optHits = new Map(); // address key -> [ts]
  const dummy = webAuth.hashPassword(crypto.randomBytes(16).toString('hex')); // unknown names cost the same scrypt run as known ones
  let inflight = 0;
  const hours = () => ext.settings().sessionHours * 3600;
  const cookie = (name, value, path, maxAge) => `${name}=${value}; Path=${path}; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
  const sessionCookie = (token, maxAge = hours()) => cookie(SESSION_COOKIE, token, '/', maxAge);
  const deviceCookie = (token, maxAge = ext.settings().deviceDays * 86400) => cookie(DEVICE_COOKIE, token, DEVICE_PATH, maxAge);
  // the tunnel instance reads the client address from the edge header (ext.clientIp, loopback peers only); every other instance uses the socket
  const ip = (req) => (ext.clientIp ? ext.clientIp(req) : (req.socket && req.socket.remoteAddress) || 'unknown');

  function session(user, deviceId, pubkey = null) { // the device id lets a revoked device end the sessions it signed in
    return users.createToken(user.id, { kind: 'session', label: 'external', scopes: scopesOf(user.role), ttlMs: hours() * 1000, realm: 'ext', deviceId, pubkey });
  }

  return {
    SESSION_COOKIE,
    addr: ip,
    sessionCookie,
    clearSession: () => sessionCookie('', 0),
    token: (req) => readCookie(req, SESSION_COOKIE),

    // -> true when the route was one of the sign-in routes (and has been answered)
    async handle(req, res, { path, body, json }) {
      const m = req.method;
      const a = ip(req);
      const P = ext.port; // undefined: the guard's own port setting
      const guard = ext.guard;
      const cfg = ext.settings();
      const tooMany = (wait) => json({ error: 'Too many attempts. Try again later.', retryAfterSec: wait }, 429, { 'Retry-After': String(wait) });
      const busy = () => json({ error: 'Busy. Try again in a moment.' }, 503, { 'Retry-After': '2' });
      const clearDevice = () => res.setHeader('Set-Cookie', deviceCookie('', 0));

      if (m === 'GET' && path === 'login-options') { json({ users: [], hasGuest: false, lang: i18n.household(), external: true }); return true; }

      if (m === 'GET' && path === 'login/device') {
        const d = users.resolveDevice(readCookie(req, DEVICE_COOKIE));
        json(d ? { device: true, name: d.user.name } : { device: false });
        return true;
      }

      // Face ID sign-in. Every failure is the same 401 for the client; the reason goes to the guard only. Nothing of the assertion, challenge or key is logged.
      if (m === 'POST' && (path === 'login/passkey/options' || path === 'login/passkey')) {
        const wait = guard.blockedFor(a, { password: false });
        if (wait) { tooMany(wait); return true; }
        const fail = (reason) => { guard.fail(a, reason, null, P); json(FAILED, 401); return true; };
        const b = body();
        const key = b ? cleanJwk(b.sessionKey) : null;
        const ctx = contextFor(req.headers.host, true); // external instances are HTTPS to the browser (direct TLS or the tunnel edge)
        if (!key || !ctx) return fail('malformed');
        if (path === 'login/passkey/options') {
          const now = Date.now();
          const k = keyOf(a);
          const w = (optHits.get(k) || []).filter((t) => now - t < 60000);
          if (w.length >= (sharedAddress(a) ? OPT_SHARED_PER_MIN : OPT_PER_MIN)) { optHits.set(k, w); return tooMany(Math.max(1, Math.ceil((w[0] + 60000 - now) / 1000))) || true; }
          w.push(now);
          optHits.delete(k); optHits.set(k, w);
          while (optHits.size > 2000) optHits.delete(optHits.keys().next().value);
          json(pkLogin.loginOptions({ ctx, keyThumb: thumbOf(key) }));
          return true;
        }
        let r;
        try {
          r = pkLogin.verifyLogin({ ctx, assertion: b.assertion, keyThumb: thumbOf(key), allow: (id) => { const u = users._row(id); return Boolean(u && u.role !== 'guest' && u.ext_passkey); } });
        } catch (err) {
          if (!(err instanceof PasskeyError)) throw err;
          return fail(err.reason === 'credential' ? 'unknown_key' : err.reason === 'access' ? 'no_access' : 'passkey');
        }
        const row = users._row(r.userId);
        const s = session(row, `pk:${r.credId}`, JSON.stringify(key)); // no device cookie: Face ID is the device
        guard.success(a, row.id, P);
        res.setHeader('Set-Cookie', sessionCookie(s.token));
        json({ user: { id: row.id, name: row.name, role: row.role } });
        return true;
      }

      if (m === 'POST' && path === 'login/password') {
        const wait = guard.blockedFor(a);
        if (wait) { tooMany(wait); return true; }
        if (inflight >= MAX_INFLIGHT) { busy(); return true; }
        const b = body();
        if (!b || typeof b.name !== 'string' || typeof b.password !== 'string' || b.name.length > 100 || b.password.length > 256) {
          guard.fail(a, 'malformed', null, P);
          json(FAILED, 401);
          return true;
        }
        const nw = guard.nameWait(b.name); // before scrypt; same answer as the address wait
        if (nw) { tooMany(nw); return true; }
        const row = users.byName(b.name);
        const usable = Boolean(row && row.role !== 'guest' && row.password_hash);
        inflight += 1;
        let ok;
        try { ok = await verifySecret(b.password, usable ? row.password_hash : dummy); } finally { inflight -= 1; }
        if (!(ok && usable)) {
          guard.nameFail(b.name);
          guard.fail(a, !row ? 'unknown_user' : usable ? 'bad_password' : 'no_access', null, P); // no user id: the name was only a guess
          json(FAILED, 401);
          return true;
        }
        guard.nameOk(b.name);
        const label = typeof b.label === 'string' && b.label.trim() ? b.label.trim().slice(0, 40) : 'Browser';
        const dev = users.createDevice(row.id, { label, days: cfg.deviceDays });
        const s = session(row, dev.id);
        guard.log('device_enrolled', a, null, row.id, null, P);
        guard.success(a, row.id, P);
        res.setHeader('Set-Cookie', [deviceCookie(dev.token), sessionCookie(s.token)]);
        json({ user: { id: row.id, name: row.name, role: row.role } });
        return true;
      }

      if (m === 'POST' && path === 'login/pin') {
        const tok = readCookie(req, DEVICE_COOKIE);
        const dev = users.resolveDevice(tok);
        if (!dev) {
          const wait = guard.blockedFor(a, { password: false });
          if (wait) { tooMany(wait); return true; }
          guard.fail(a, 'no_device', null, P);
          clearDevice();
          json({ ...FAILED, code: 'device.unknown' }, 401);
          return true;
        }
        if (inflight >= MAX_INFLIGHT) { busy(); return true; }
        const b = body();
        const row = users._row(dev.user.id);
        const pin = b && typeof b.pin === 'string' ? b.pin : '';
        inflight += 1;
        let ok;
        try { ok = PIN.test(pin) && Boolean(row) && await verifySecret(pin, row.pin_hash); } finally { inflight -= 1; }
        if (!ok) {
          const n = users.deviceFailed(dev.id);
          guard.fail(a, !b || !PIN.test(pin) ? 'malformed' : 'bad_pin', dev.user.id, P);
          const left = Math.max(0, cfg.devicePinFails - n);
          if (left === 0) {
            users.deleteDevice(dev.id);
            guard.log('device_revoked', a, 'pin_failures', dev.user.id, null, P);
            clearDevice();
            json({ error: 'Wrong PIN.', left: 0, code: 'device.revoked' }, 401);
          } else json({ error: 'Wrong PIN.', left }, 401);
          return true;
        }
        users.deviceOk(dev.id, cfg.deviceDays);
        const s = session(dev.user, dev.id);
        guard.success(a, dev.user.id, P);
        res.setHeader('Set-Cookie', [deviceCookie(tok), sessionCookie(s.token)]);
        json({ user: dev.user });
        return true;
      }

      if (m === 'POST' && path === 'login/forget') {
        const dev = users.resolveDevice(readCookie(req, DEVICE_COOKIE));
        if (dev) { users.deleteDevice(dev.id); guard.log('device_revoked', a, 'forgotten', dev.user.id, null, P); }
        clearDevice();
        json({ ok: true });
        return true;
      }
      return false;
    },
  };
}

module.exports = { createExtLogin, signed, cleanJwk, thumbOf, BOOT_MS, SESSION_COOKIE, DEVICE_COOKIE, DEVICE_PATH };
