'use strict';

// Optional admin password: off until set. Ported from the Advanced Rules web UI.
const { webAuth: auth } = require('homematic-tools');
const { shell: adminShell, field } = require('./adminShell');
const i18n = require('../core/i18n');
const { getSetting, setSetting } = require('../core/db');

const COOKIE_NAME = 'ac_session';
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 5 * 60 * 1000;
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const COOKIE_AGE_SEC = 30 * 24 * 60 * 60;

const esc = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const shell = (title, body) => adminShell({ title, body, nav: false });
const T = (k, p) => i18n.t(i18n.household(), k, p);

function loginPage({ error, lockedSeconds } = {}) {
  const off = lockedSeconds ? ' disabled' : '';
  return shell(T('auth.signIn'), `<form method="post" action="/login" class="card">
${error ? `<p role="alert">${esc(error)}</p>` : ''}
${lockedSeconds ? `<p role="alert">${esc(i18n.tn(i18n.household(), 'auth.tooMany', Math.ceil(lockedSeconds / 60)))}</p>` : ''}
${field(T('auth.password'), `<input type="password" name="password" autofocus autocomplete="current-password"${off}>`)}
<div class="actions plain"><button type="submit"${off}>${esc(T('auth.signIn'))}</button></div></form>`);
}

const recoveryPage = (ok) => shell(T('auth.recoveryTitle'), `<p>${esc(T(ok ? 'auth.recoveryOk' : 'auth.recoveryBad'))}</p>
<p><a href="/">${esc(T('auth.openAdmin'))}</a></p>`);

function createAuth({ db, log = () => {}, maxTracked = 1000, clientIp = (req) => req.socket.remoteAddress || 'unknown' }) {
  let cfg = { mode: 'off', hash: null, recoveryTokenHash: null, ...getSetting(db, 'auth', {}) };
  const save = () => setSetting(db, 'auth', cfg);
  // Recreated on confirm/reset: that signs everyone out.
  let sessions = auth.createSessionStore();
  let pendingAuth = null; // memory only until confirmed
  const failures = new Map(); // remote address -> { count, until, at }, oldest first

  function lockedFor(key) {
    const entry = failures.get(key);
    if (!entry || !entry.until) return 0;
    const left = entry.until - Date.now();
    if (left <= 0) { failures.delete(key); return 0; }
    return left;
  }
  function recordFailure(key) {
    const now = Date.now();
    const entry = failures.get(key) || { count: 0, until: 0, at: now };
    if (now - entry.at >= FAIL_WINDOW_MS && entry.until <= now) entry.count = 0; // old failures no longer count
    entry.count += 1;
    entry.at = now;
    if (entry.count >= MAX_ATTEMPTS) { entry.until = now + LOCKOUT_MS; entry.count = 0; }
    failures.delete(key);
    failures.set(key, entry);
    if (failures.size > maxTracked) {
      for (const [k, v] of failures) if (v.until <= now && now - v.at >= FAIL_WINDOW_MS) failures.delete(k);
      for (const k of failures.keys()) { if (failures.size <= maxTracked) break; failures.delete(k); }
    }
  }

  const html = (res, body, status = 200) => { res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(body); };
  const json = (res, obj, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const redirect = (res, to) => { res.writeHead(303, { Location: to }); res.end(); };
  const hasSession = (req) => sessions.verify(auth.parseCookies(req)[COOKIE_NAME]);

  async function handle(req, res, path, rawBody) {
    const on = cfg.mode === 'on';
    if (cfg.mode === 'locked' && path !== '/health') { html(res, shell(T('auth.lockedTitle'), `<p role="alert">${esc(T('auth.locked'))}</p>`), 503); return true; }
    const key = clientIp(req);
    const body = String(rawBody || '');

    if (on && path === '/login' && req.method === 'POST') {
      const locked = lockedFor(key);
      if (locked) { html(res, loginPage({ lockedSeconds: locked / 1000 }), 429); return true; }
      if (auth.verifyPassword(new URLSearchParams(body).get('password') || '', cfg.hash)) {
        failures.delete(key);
        auth.setCookie(res, COOKIE_NAME, sessions.create(), { maxAgeSec: COOKIE_AGE_SEC });
        redirect(res, '/');
      } else {
        recordFailure(key);
        log(`Failed sign-in from ${key}`, 'warn');
        html(res, loginPage({ error: T('auth.wrong') }), 401);
      }
      return true;
    }

    if (path === '/logout') {
      sessions.destroy(auth.parseCookies(req)[COOKIE_NAME]);
      auth.clearCookie(res, COOKIE_NAME);
      redirect(res, '/');
      return true;
    }

    // Lost password: reachable without a session. Protection goes off
    // completely (mode, hash and token), or the lockout would recreate itself.
    const m = req.method === 'GET' && path.match(/^\/reset\/([0-9a-f]{64})$/);
    if (m) {
      const ok = auth.verifyTokenHash(m[1], cfg.recoveryTokenHash);
      if (ok) {
        cfg = { mode: 'off', hash: null, recoveryTokenHash: null };
        sessions = auth.createSessionStore();
        save();
      }
      html(res, recoveryPage(ok));
      return true;
    }

    if (path === '/health') return false;

    if (on && !hasSession(req)) {
      if (path.startsWith('/api/')) { json(res, { error: 'login required' }, 401); return true; }
      const locked = lockedFor(key);
      html(res, loginPage({ lockedSeconds: locked ? locked / 1000 : 0 }), locked ? 429 : 200);
      return true;
    }

    // Two-step password flow: nothing is saved until /confirm, so a freshly
    // shown recovery link can never lock the plugin before it was noted down.
    if (path === '/api/v1/auth' && req.method === 'GET') { json(res, { mode: cfg.mode, pending: !!pendingAuth }); return true; }
    if (req.method !== 'POST' || !path.startsWith('/api/v1/auth/')) return false;
    let data = {};
    try { data = body ? JSON.parse(body) : {}; } catch { json(res, { error: 'invalid JSON' }, 400); return true; }

    if (path === '/api/v1/auth/password') {
      const { password = '', password2 = '' } = data;
      if (typeof password !== 'string' || password !== password2) { json(res, { error: 'The two passwords do not match.', code: 'auth.mismatch' }, 400); return true; }
      if (password.length < 8) { json(res, { error: 'The password needs at least 8 characters.', code: 'auth.short' }, 400); return true; }
      const token = auth.generateToken();
      pendingAuth = { hash: auth.hashPassword(password), recoveryTokenHash: auth.hashToken(token), mode: 'on' };
      json(res, { recoveryUrl: `http://${req.headers.host}/reset/${token}` });
      return true;
    }
    if (path === '/api/v1/auth/confirm') {
      if (!pendingAuth) { json(res, { error: 'nothing pending' }, 409); return true; }
      cfg = { ...pendingAuth };
      sessions = auth.createSessionStore();
      pendingAuth = null;
      save();
      json(res, { mode: 'on' });
      return true;
    }
    if (path === '/api/v1/auth/discard') { pendingAuth = null; json(res, { ok: true }); return true; }
    if (path === '/api/v1/auth/off') {
      if (on && !hasSession(req)) { json(res, { error: 'login required' }, 401); return true; }
      cfg = { mode: 'off', hash: null, recoveryTokenHash: null };
      save();
      json(res, { mode: 'off' });
      return true;
    }
    return false;
  }

  // allowed: for raw routes that run before handle() (no session needed while the password is off; locked/unknown mode denies)
  return { handle, tracked: () => failures.size, isOn: () => cfg.mode === 'on', allowed: (req) => cfg.mode === 'off' || (cfg.mode === 'on' && hasSession(req)) };
}

module.exports = { createAuth };
