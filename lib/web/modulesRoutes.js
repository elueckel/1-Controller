'use strict';

// Admin routes for the module runtime (docs/modules.md). Admin port only, behind the admin login like every /api/ route.
// List, built-in switch (in-process <-> module, default in-process), self-check, and (Phase 3, `uploads` given) uploaded packages:
// upload (raw route, own auth), approve, enable, disable, rollback, remove, settings. Rule 9 (CLAUDE.md): admin port only, never the user port.
// The /integrations PAGE is static HTML served by corePages.js; it loads its data from GET /api/v1/modules.

const { setSetting } = require('../core/db');
const { readState, DEFAULTS, UploadError } = require('../modules/uploads');

const KEY = 'modules';
const BUILTIN_MODES = ['inproc', 'module'];
const MAX_UPLOAD = 256 * 1024;
const ID = '([a-z][a-z0-9-]{1,30})';

// peer checks are injectable for tests only (the test client is itself a self peer); production uses the real ones
const realPeer = () => ({ isLan: require('./user').isLanAddress, self: require('./admin').selfPeer });

// The gates every upload-side action passes, in this order (first failure answers): uploads switch, admin password on, session, LAN peer that is not
// this machine, same-origin, and (when `sandbox`) a passed sandbox self-check for this Node version. -> null or { status, body }
// A stored self-check pass counts only for this Node version AND (when the host gives a binding) for this runner file, these spawn arguments and this uid situation.
const sandboxPassed = (c, binding = null) => Boolean(c && c.passed === true && c.node === process.version && (!binding || c.binding === binding()));

function createGate({ db, auth, peer = realPeer(), binding = null, log = () => {} }) {
  const deny = (status, code, error) => ({ status, body: { error, code } });
  // audit of refused attempts: the reason only (no body, no address), at most one event per reason every 10 s so a LAN client cannot flood the log
  const seen = new Map();
  const audit = (code) => {
    const t = Date.now();
    if (t - (seen.get(code) || 0) < 10000) return;
    seen.set(code, t);
    log(`module request refused: ${code}`, 'warn', { code: 'module.denied', params: { reason: code } });
  };
  const origin = (req) => {
    const o = req.headers.origin;
    const f = req.headers['sec-fetch-site'];
    if (o !== undefined && String(o).toLowerCase() !== `http://${String(req.headers.host || '').toLowerCase()}`) return deny(403, 'modules.badOrigin', 'cross-origin request refused');
    if (f !== undefined && f !== 'same-origin') return deny(403, 'modules.badOrigin', 'cross-origin request refused');
    return null;
  };
  const sandbox = () => sandboxPassed(readState(db).selfcheck, binding);
  const check = (req, { needSandbox = true } = {}) => {
    if (!readState(db).uploads) return deny(403, 'modules.uploadsOff', 'module uploads are switched off');
    if (!auth.isOn()) return deny(403, 'modules.passwordOff', 'module uploads need the admin password to be on');
    if (!auth.allowed(req)) return deny(401, 'modules.loginRequired', 'login required');
    const a = req.socket && req.socket.remoteAddress;
    if (!peer.isLan(a) || peer.self(a)) return deny(403, 'modules.badPeer', 'modules can only be managed from another device on the home network');
    const o = origin(req);
    if (o) return o;
    if (needSandbox && !sandbox()) return deny(409, 'modules.sandboxUnverified', 'the sandbox self-check has not passed for this Node version');
    return null;
  };
  const full = (req, o) => { const d = check(req, o); if (d) audit(d.body.code); return d; };
  const originAudited = (req) => { const d = origin(req); if (d) audit(d.body.code); return d; };
  return { full, origin: originAudited, sandbox, audit };
}

const send = (res, status, obj, close = false) => { res.writeHead(status, { 'Content-Type': 'application/json', ...(close ? { Connection: 'close' } : {}) }); res.end(JSON.stringify(obj)); };

// POST /api/v1/modules/upload: a RAW route (own body read, runs before the admin login), mounted on the admin server only.
function createUploadRoute({ db, auth, uploads, peer, binding = null, log = () => {} }) {
  const gate = createGate({ db, auth, peer, binding, log });
  return async (req, res, url) => {
    if (req.method !== 'POST' || url !== '/api/v1/modules/upload') return false;
    const stop = gate.full(req, { needSandbox: false });
    if (stop) { send(res, stop.status, stop.body, stop.status === 401); return true; }
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) { send(res, 415, { error: 'Content-Type must be application/json', code: 'modules.badType' }, true); return true; }
    if (Number(req.headers['content-length']) > MAX_UPLOAD) { send(res, 413, { error: 'package larger than 256 KB', code: 'modules.tooLarge' }, true); return true; }
    if (!gate.sandbox()) { gate.audit('modules.sandboxUnverified'); send(res, 409, { error: 'the sandbox self-check has not passed for this Node version', code: 'modules.sandboxUnverified' }); return true; }
    // streamed hard cap: a lying or missing Content-Length cannot make us buffer more than 256 KB
    const chunks = [];
    let n = 0;
    const body = await new Promise((resolve) => {
      req.on('data', (c) => { n += c.length; if (n > MAX_UPLOAD) { resolve(null); return; } chunks.push(c); });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', () => resolve(null));
    });
    if (!body) { send(res, 413, { error: 'package larger than 256 KB', code: 'modules.tooLarge' }, true); res.on('finish', () => req.destroy()); return true; }
    try { send(res, 200, uploads.ingest(body)); } catch (err) {
      if (err instanceof UploadError) send(res, err.status, { error: err.message, code: err.code }); else send(res, 500, { error: 'upload failed', code: 'modules.failed' });
    }
    return true;
  };
}

// apply(id, mode): hot switch done by index.js (stop, set the delegate, start). available: built-in ids that have a bundled module in this version.
function createModulesRoutes({ db, modules, apply, available = ['sigenergy'], selfcheckPaths = () => [], log = () => {}, uploads = null, auth = null, peer, binding = null }) {
  const gate = uploads && auth ? createGate({ db, auth, peer, binding, log }) : null;
  const view = () => {
    const st = readState(db);
    return {
      builtin: Object.fromEntries(available.map((id) => [id, st.builtin[id]])),
      uploads: st.uploads,
      selfcheck: st.selfcheck,
      permissionFlag: modules.host.permissionSupported(),
      node: process.version,
      modules: [...modules.list().filter((m) => !uploads || m.bundled).map((m) => ({ ...m, mode: st.builtin[m.id] || null })), ...(uploads ? uploads.list().map((m) => ({ ...m, mode: null })) : [])],
    };
  };

  return async (req, res, { url, rawBody, json }) => {
    if (!url.startsWith('/api/v1/modules')) return false;
    const body = () => { try { const b = rawBody ? JSON.parse(rawBody) : {}; return b && typeof b === 'object' && !Array.isArray(b) ? b : null; } catch { return null; } };

    if (req.method === 'GET' && url === '/api/v1/modules') { json(view()); return true; }

    if (req.method === 'GET') {
      const m = new RegExp(`^/api/v1/modules/${ID}$`).exec(url);
      if (m && uploads && uploads.has(m[1])) { json(uploads.detail(m[1])); return true; }
      const inst = m && modules.get(m[1]);
      if (!inst) return false;
      json({ ...inst.view(), logs: inst.logs.slice(-50) });
      return true;
    }

    // ---- uploaded modules (admin only; every change needs the same-origin check, and most need the full gate) ----
    if (uploads) {
      const refuse = (g) => { json(g.body, g.status); return true; };
      const run = async (fn) => {
        try { json(await fn()); } catch (err) {
          if (err instanceof UploadError) json({ error: err.message, code: err.code }, err.status); else { log(`Module action failed: ${err.message}`, 'err'); json({ error: 'action failed', code: 'modules.failed' }, 500); }
        }
        return true;
      };
      if (req.method === 'PUT' && url === '/api/v1/modules/uploads') {
        const g = gate.origin(req);
        if (g) return refuse(g);
        const b = body();
        if (!b || typeof b.enabled !== 'boolean') { json({ error: 'enabled must be true or false', code: 'modules.badRequest' }, 400); return true; }
        if (b.enabled && !auth.isOn()) { json({ error: 'module uploads need the admin password to be on', code: 'modules.passwordOff' }, 403); return true; }
        const st = readState(db);
        st.uploads = b.enabled;
        setSetting(db, KEY, st);
        if (!b.enabled) uploads.stopAll('module.disabled', 'uploads switched off');
        log(`Module uploads ${b.enabled ? 'on' : 'off'}`, 'info', { code: 'module.uploadsSwitched', params: { on: b.enabled } });
        json(view());
        return true;
      }
      const m = new RegExp(`^/api/v1/modules/${ID}(?:/(approve|rollback|enable|disable|settings))?$`).exec(url);
      if (m && uploads.has(m[1])) {
        const [, id, act] = m;
        const wantsBody = act === 'approve' || act === 'settings';
        if (req.method === 'DELETE' && !act) { const g = gate.origin(req); return g ? refuse(g) : run(() => uploads.remove(id)); }
        if (req.method === 'POST' && (act === 'disable')) { const g = gate.origin(req); return g ? refuse(g) : run(() => uploads.disable(id)); }
        if (req.method === 'PUT' && act === 'settings') { const g = gate.origin(req); if (g) return refuse(g); const b = body(); if (!b) { json({ error: 'invalid JSON', code: 'modules.badRequest' }, 400); return true; } return run(() => uploads.saveSettings(id, b)); }
        if (req.method === 'POST' && (act === 'approve' || act === 'rollback' || act === 'enable')) {
          const g = gate.full(req);
          if (g) return refuse(g);
          const b = wantsBody ? body() : {};
          if (!b) { json({ error: 'invalid JSON', code: 'modules.badRequest' }, 400); return true; }
          return run(async () => (act === 'approve' ? uploads.approve(id, b) : act === 'rollback' ? uploads.rollback(id) : uploads.enable(id)));
        }
      }
    }

    if (req.method === 'PUT' && url === '/api/v1/modules/builtin') {
      const b = body();
      if (!b || typeof b.id !== 'string' || !available.includes(b.id)) { json({ error: 'id must be a built-in module of this version', code: 'modules.badId' }, 400); return true; }
      if (!BUILTIN_MODES.includes(b.mode)) { json({ error: 'mode must be inproc or module', code: 'modules.badMode' }, 400); return true; }
      if (b.mode === 'module' && !modules.host.permissionSupported()) { json({ error: 'this Node version has no --permission flag, so modules cannot be sandboxed', code: 'modules.unsupported' }, 409); return true; }
      const st = readState(db);
      st.builtin[b.id] = b.mode;
      setSetting(db, KEY, st);
      let started;
      try { started = apply(b.id, b.mode); } catch (err) { log(`Module switch failed: ${err.message}`, 'err'); json({ error: 'switch failed', code: 'modules.switchFailed' }, 500); return true; }
      if (b.mode === 'module' && started === false) {
        // the owner asked for the module and it did not start: say so, and do not leave the last values looking current
        try { if (modules.host.registry) modules.host.registry.markUnavailable(b.id); } catch { /* none yet */ }
        const inst = modules.get(b.id);
        log(`Module ${b.id} did not start`, 'warn');
        json({ error: 'the module did not start', code: 'modules.startFailed', reason: inst ? String(inst.reason || '').slice(0, 200) : '' }, 409);
        return true;
      }
      log(`Built-in ${b.id} now runs ${b.mode === 'module' ? 'as a module' : 'in-process'}`, 'info', { code: 'module.switched', params: { id: b.id, mode: b.mode } });
      json(view());
      return true;
    }

    if (req.method === 'POST' && url === '/api/v1/modules/selfcheck') {
      const result = await modules.selfcheck({ paths: selfcheckPaths() });
      const st = readState(db);
      st.selfcheck = result;
      setSetting(db, KEY, st);
      log(`Module sandbox self-check ${result.passed ? 'passed' : 'FAILED'}`, result.passed ? 'info' : 'warn', { code: 'module.selfcheck', params: { passed: result.passed } });
      json(result);
      return true;
    }

    return false;
  };
}

module.exports = { createModulesRoutes, createUploadRoute, createGate, sandboxPassed, readState, DEFAULTS };
