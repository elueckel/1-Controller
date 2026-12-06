'use strict';

// Minimal, dependency-free password/session helpers for a plugin's own
// embedded web UI — Node's built-in `crypto` only, no HTML, no knowledge of
// any particular plugin's routes or config shape. Deliberately generic and
// copyable: any plugin in this module family that wants an optional password
// gate in front of some or all of its pages (while keeping e.g. a dashboard
// page open) can reuse this file as-is — only the route wiring and the login
// page's HTML are plugin-specific, and those stay in that plugin's own
// server.js/render.js.

const crypto = require('crypto');

const SCRYPT_KEYLEN = 64;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
  return `scrypt:${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  if (!stored) return false;
  const [algo, saltHex, hashHex] = stored.split(':');
  if (algo !== 'scrypt' || !saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, salt, expected.length);
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Used for both the session cookie value and the recovery token — high
// entropy, hex so it needs no encoding in a cookie or a URL path.
function generateToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

// Recovery tokens are already high-entropy (unlike passwords, not a guessing
// target), so a plain hash — not scrypt — is enough to avoid storing the
// plaintext on disk.
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function verifyTokenHash(token, storedHash) {
  if (!token || !storedHash) return false;
  const actual = Buffer.from(hashToken(token), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// In-memory only, like this plugin's other runtime-only state (Ecowitt push
// status, sunshine accumulator) — a restart simply signs everyone out again,
// an acceptable trade for never persisting bearer tokens to disk.
function createSessionStore(ttlMs = 30 * 24 * 60 * 60 * 1000) {
  const sessions = new Map(); // token -> expiresAt
  return {
    create() {
      const token = generateToken();
      sessions.set(token, Date.now() + ttlMs);
      return token;
    },
    verify(token) {
      if (!token) return false;
      const expiresAt = sessions.get(token);
      if (!expiresAt) return false;
      if (Date.now() > expiresAt) { sessions.delete(token); return false; }
      return true;
    },
    destroy(token) {
      sessions.delete(token);
    },
  };
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function appendSetCookie(res, value) {
  const existing = res.getHeader('Set-Cookie');
  const list = existing ? (Array.isArray(existing) ? existing.slice() : [existing]) : [];
  list.push(value);
  res.setHeader('Set-Cookie', list);
}

// No `Secure` flag: this plugin family serves its embedded web UI over plain
// HTTP on the local network (see CLAUDE.md), the same trust boundary the rest
// of the config already lives in.
function setCookie(res, name, value, { maxAgeSec } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (maxAgeSec !== undefined) parts.push(`Max-Age=${maxAgeSec}`);
  appendSetCookie(res, parts.join('; '));
}

function clearCookie(res, name) {
  appendSetCookie(res, `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

module.exports = {
  hashPassword, verifyPassword, generateToken, hashToken, verifyTokenHash,
  createSessionStore, parseCookies, setCookie, clearCookie,
};
