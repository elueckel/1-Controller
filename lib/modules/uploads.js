'use strict';

// Uploaded module packages (docs/modules.md, Phase 3): store, approval, versions, start. Pure logic, no HTTP (the routes are lib/web/modulesRoutes.js).
// Rule 9 (CLAUDE.md): off until approved, only through the admin port, stop when the admin password goes off, disabled after a restore.
// The parent never compiles or evaluates package code; it only hashes, validates and hands it to the runner (lib/modules/host.js).
// Files: DATA_DIR/modules/<id>/<version>.json, dir 0700, file 0600, written tmp + rename. Paths come only from validated ids and versions.

const fs = require('fs');
const path = require('path');
const { getSetting, setSetting } = require('../core/db');
const { validatePackage, permissions, allowlist, sha256, HOST_RE } = require('./package');

const KEY = 'modules';
const MAX_STORE = 5 * 1024 * 1024;
const DEFAULTS = { builtin: { sigenergy: 'inproc', shelly: 'inproc' }, uploads: false, installed: {}, selfcheck: null };
const CTRL = /[\u0000-\u001f\u007f]/;

const readState = (db) => {
  const s = getSetting(db, KEY, {}) || {};
  return { ...DEFAULTS, ...s, builtin: { ...DEFAULTS.builtin, ...(s.builtin || {}) }, uploads: s.uploads === true, installed: s.installed && typeof s.installed === 'object' ? s.installed : {} };
};

class UploadError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new UploadError(status, code, message); };

const cmpVer = (a, b) => { const x = a.split('.').map(Number); const y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
// own property or undefined: an id or a version like 'constructor' must never resolve to an Object.prototype member
const own = (o, k) => (o && typeof k === 'string' && Object.hasOwn(o, k) ? o[k] : undefined);
const cap = (k) => k[0].toUpperCase() + k.slice(1);
const netKey = (n) => `${n.proto}:${n.host}:${n.port}${n.guard ? `:${n.guard}` : ''}`;

function createUploads({ db, modules, registry = null, dir, log = () => {}, now = Date.now, allowed = () => false, sandboxOk = () => false }) {
  const refused = new Set(); // ids whose active file did not match its approval: not started until re-approved or removed
  const st = () => readState(db);
  const save = (s) => setSetting(db, KEY, s);
  const fileOf = (id, version) => path.join(dir, id, `${version}.json`);
  const ev = (code, id, version, sha, level = 'info') => log(`module ${id}: ${code}`, level, { code, params: { id, version, sha8: String(sha || '').slice(0, 8) } });

  // the host asks this at every ping: uploaded code runs only while the password is on, uploads are on and the sandbox check passed
  const runAllowed = () => allowed() && sandboxOk();
  modules.host.uploadAllowed = runAllowed;

  function storeBytes() {
    let n = 0;
    try {
      for (const d of fs.readdirSync(dir)) for (const f of fs.readdirSync(path.join(dir, d))) { try { n += fs.statSync(path.join(dir, d, f)).size; } catch { /* just removed */ } }
    } catch { /* no store yet */ }
    return n;
  }

  function writeFile(id, version, buf) {
    fs.mkdirSync(path.join(dir, id), { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    fs.chmodSync(path.join(dir, id), 0o700);
    const f = fileOf(id, version);
    const tmp = `${f}.tmp`;
    fs.writeFileSync(tmp, buf, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, f);
  }

  // file -> validated package, or null when it is missing or its hash differs from `expect` (tampering)
  function load(id, version, expect) {
    let buf;
    try { buf = fs.readFileSync(fileOf(id, version)); } catch { return null; }
    if (sha256(buf) !== expect) return null;
    try {
      const v = validatePackage(buf);
      if (v.manifest.id !== id || v.manifest.version !== version) return null;
      return v;
    } catch { return null; }
  }

  const perms = (m) => { const p = permissions(m); return { reads: p.reads, writes: p.writes, secrets: p.secrets, net: p.net, hash: p.hash }; };
  const diffOf = (from, to) => {
    const flat = (p) => new Set([...p.reads.map((x) => `reads:${x}`), ...p.writes.map((x) => `writes:${x}`), ...p.secrets.map((x) => `secret:${x}`), ...p.net.map((n) => `net:${netKey(n)}`)]);
    const a = flat(from);
    const b = flat(to);
    return { changed: from.hash !== to.hash, added: [...b].filter((x) => !a.has(x)), removed: [...a].filter((x) => !b.has(x)) };
  };

  // keep the active version, the previous one and only the NEWEST version waiting for approval; everything else goes
  // (`all`: no unapproved version at all, used to make room in a full store)
  function prune(e, id, all = false) {
    const unapproved = Object.keys(e.versions).filter((v) => !e.versions[v].approved).sort(cmpVer);
    const keep = new Set([e.active, e.previous, ...(all ? [] : unapproved.slice(-1))].filter(Boolean));
    for (const v of Object.keys(e.versions)) if (!keep.has(v)) { delete e.versions[v]; try { fs.rmSync(fileOf(id, v), { force: true }); } catch { /* gone */ } }
  }

  // only keys the manifest declares: a stored row (restore, older version) cannot smuggle a host or port the admin never saw in the form
  // What the allowlist is computed from: ONLY what the admin saved for the fields that net grants name as host or port. A default written by the package
  // author never becomes a reachable address (the approval screen shows field names, not values); the admin enters and saves them after approving.
  const savedNetSettings = (id, manifest) => {
    const row = getSetting(db, `module.${id}`, {}) || {};
    const keys = new Set(manifest.net.flatMap((n) => [n.host, typeof n.port === 'string' ? n.port : null]).filter(Boolean));
    const declared = new Set(manifest.settings.fields.map((f) => f.key));
    const out = {};
    for (const k of keys) if (declared.has(k) && Object.hasOwn(row, k)) out[k] = row[k];
    return out;
  };

  const settingsOf = (id, fields) => {
    const row = getSetting(db, `module.${id}`, {}) || {};
    const out = {};
    for (const f of fields || []) {
      if (f.default !== undefined) out[f.key] = f.default;
      if (Object.hasOwn(row, f.key)) out[f.key] = row[f.key];
    }
    return out;
  };

  // --- upload ---------------------------------------------------------------------

  // buf: the received bytes (already size-capped by the route). -> response body or throws UploadError
  function ingest(buf) {
    if (!buf.length) fail(400, 'modules.badPackage', 'empty upload');
    let v;
    try {
      v = validatePackage(buf);
      if (!Buffer.from(buf.toString('utf8')).equals(buf)) fail(400, 'modules.badPackage', 'package is not valid UTF-8');
    } catch (err) {
      if (err instanceof UploadError) throw err;
      fail(400, 'modules.badPackage', err.message);
    }
    const { manifest } = v;
    const id = manifest.id;
    const s = st();
    const e = own(s.installed, id) || { versions: {}, active: null, previous: null, enabled: false };
    const known = own(e.versions, manifest.version);
    if (known) {
      if (known.sha256 !== v.sha256) fail(409, 'modules.versionConflict', `version ${manifest.version} is already stored with different content`);
      return response(id, e, manifest.version, true);
    }
    for (const old of Object.keys(e.versions)) if (cmpVer(manifest.version, old) <= 0) fail(409, 'modules.versionOld', `version ${manifest.version} is not newer than the stored ${old}`);
    if (storeBytes() + buf.length > MAX_STORE) {
      // make room first: versions that were never approved are the only thing that can go
      for (const [oid, oe] of Object.entries(s.installed)) prune(oe, oid, true);
      save(s);
      if (storeBytes() + buf.length > MAX_STORE) fail(413, 'modules.storeFull', 'the module store would exceed 5 MB');
    }
    writeFile(id, manifest.version, buf);
    const p = perms(manifest);
    e.versions[manifest.version] = { sha256: v.sha256, bytes: v.bytes, uploadedAt: now(), perms: p, meta: { name: manifest.name, description: manifest.description, icon: manifest.icon || null }, approved: null };
    prune(e, id);
    s.installed[id] = e;
    save(s);
    ev('module.uploaded', id, manifest.version, v.sha256);
    return response(id, e, manifest.version, false);
  }

  function response(id, e, version, idempotent) {
    const ver = e.versions[version];
    const act = e.active && e.versions[e.active];
    return { id, version, sha256: ver.sha256, bytes: ver.bytes, state: 'uploaded', idempotent, permissions: ver.perms, diff: act ? diffOf(act.perms, ver.perms) : null };
  }

  // --- approve, enable, disable, rollback, remove -------------------------------------

  function entry(id) {
    const e = own(st().installed, id);
    if (!e) fail(404, 'modules.notFound', 'no such uploaded module');
    return e;
  }

  // the second explicit click: the body must echo the sha256 that was shown; the file is hashed again before anything runs
  function approve(id, { version, sha256: shown } = {}) {
    const s = st();
    const e = own(s.installed, id);
    if (!e) fail(404, 'modules.notFound', 'no such uploaded module');
    const v = own(e.versions, version) || null;
    if (!v) fail(404, 'modules.notFound', 'no such version');
    if (typeof shown !== 'string' || shown !== v.sha256) fail(409, 'modules.shaMismatch', 'the sha256 does not match the uploaded package');
    if (version === e.active) fail(409, 'modules.alreadyActive', 'this version is already the active one');
    const pkg = load(id, version, v.sha256);
    if (!pkg) { ev('module.tampered', id, version, v.sha256, 'err'); fail(409, 'modules.tampered', 'the stored package file no longer matches its hash'); }
    const p = perms(pkg.manifest);
    if (e.active) e.previous = e.active;
    e.active = version;
    e.enabled = true;
    v.perms = p;
    v.approved = { sha256: v.sha256, permissionsHash: p.hash, at: now() };
    prune(e, id);
    save(s);
    refused.delete(id);
    ev('module.approved', id, version, v.sha256);
    ev('module.enabled', id, version, v.sha256);
    return startNow(id);
  }

  function enable(id) {
    const s = st();
    const e = own(s.installed, id);
    if (!e) fail(404, 'modules.notFound', 'no such uploaded module');
    if (!e.active) fail(409, 'modules.notApproved', 'approve a version first');
    e.enabled = true;
    save(s);
    ev('module.enabled', id, e.active, e.versions[e.active].sha256);
    return startNow(id);
  }

  function markOff(id) { // enabled flag off, entities unavailable (never deleted)
    const s = st();
    const e = own(s.installed, id);
    if (e && e.enabled) { e.enabled = false; save(s); }
    if (registry) { try { registry.markUnavailable(`x-${id}`); } catch { /* none yet */ } }
  }

  function disable(id) {
    const e = entry(id);
    const inst = modules.get(id);
    if (inst && !inst.bundled) inst.stop();
    markOff(id);
    const v = e.active && e.versions[e.active];
    ev('module.disabled', id, e.active, v && v.sha256);
    return view(id);
  }

  function rollback(id) {
    const s = st();
    const e = own(s.installed, id);
    if (!e) fail(404, 'modules.notFound', 'no such uploaded module');
    const v = e.previous && e.versions[e.previous];
    if (!v || !v.approved) fail(409, 'modules.noPrevious', 'there is no previous approved version');
    if (!load(id, e.previous, v.approved.sha256)) { ev('module.tampered', id, e.previous, v.sha256, 'err'); fail(409, 'modules.tampered', 'the stored package file no longer matches its hash'); }
    [e.active, e.previous] = [e.previous, e.active];
    save(s);
    refused.delete(id);
    ev('module.rolledback', id, e.active, e.versions[e.active].sha256);
    return e.enabled ? startNow(id) : view(id);
  }

  function remove(id) {
    const e = entry(id);
    modules.remove(id);
    const v = e.active && e.versions[e.active];
    const s = st();
    delete s.installed[id];
    save(s);
    try { fs.rmSync(path.join(dir, id), { recursive: true, force: true }); } catch { /* gone */ }
    try { db.prepare('DELETE FROM settings WHERE key = ?').run(`module.${id}`); } catch { /* none */ }
    if (registry) { try { registry.sync(`x-${id}`, [], { full: true }); } catch { /* none */ } } // entities become missing, not deleted
    refused.delete(id);
    ev('module.removed', id, e.active || Object.keys(e.versions)[0], v ? v.sha256 : Object.values(e.versions)[0] && Object.values(e.versions)[0].sha256);
    return { id, removed: true };
  }

  // --- running ----------------------------------------------------------------------

  // the hash of the active file is checked on every start; a mismatch refuses the start
  function start(id) {
    const e = own(st().installed, id);
    if (!e || !e.active || !e.enabled) return false;
    if (!runAllowed()) return false;
    const v = e.versions[e.active];
    const pkg = load(id, e.active, v.approved && v.approved.sha256);
    if (!pkg) { refused.add(id); modules.remove(id); ev('module.tampered', id, e.active, v.sha256, 'err'); markOff(id); return false; }
    refused.delete(id);
    // a module with network grants and no saved host/port reaches nothing; it does not start until the admin has saved the settings (saveSettings starts it)
    if (pkg.manifest.net.length && !allowlist(pkg.manifest, savedNetSettings(id, pkg.manifest)).length) {
      modules.remove(id);
      log(`module ${id}: not started, no host and port saved yet`, 'warn', { code: 'module.needsSettings', params: { id } });
      return false;
    }
    const inst = modules.add({
      pkg, connectorId: `x-${id}`, settings: () => settingsOf(id, pkg.manifest.settings.fields), grantSettings: () => savedNetSettings(id, pkg.manifest),
      publish: (items, o) => registry && registry.sync(`x-${id}`, items, o),
      onDisable: () => markOff(id),
    });
    return inst.start();
  }
  function startNow(id) {
    const ok = start(id);
    const out = view(id);
    return { ...out, started: ok };
  }

  // the Arbiter router resolves x-<id> connectors here (createRouter(list, resolve)); read-only modules answer "accepts no commands"
  const resolve = (connectorId) => {
    const m = /^x-([a-z][a-z0-9-]{1,30})$/.exec(String(connectorId));
    const inst = m && modules.get(m[1]);
    return inst && !inst.bundled ? modules.proxyConnector(m[1]) : null;
  };

  // owner switch off, password off or a restore: nothing uploaded runs; the modules stay stored and need an explicit enable
  function stopAll(code, why) {
    const s = st();
    for (const [id, e] of Object.entries(s.installed)) {
      const inst = modules.get(id);
      if (inst && !inst.bundled) inst.stop();
      if (e.enabled) {
        e.enabled = false;
        const v = e.active && e.versions[e.active];
        if (registry) { try { registry.markUnavailable(`x-${id}`); } catch { /* none yet */ } }
        ev(code, id, e.active, v && v.sha256, 'warn');
        log(`module ${id}: ${why}`, 'warn');
      }
    }
    save(s);
  }

  // boot: a restore disables everything; otherwise modules that were enabled start again if the gates hold
  // a restored database may carry an uploads switch and a self-check from another machine: neither is trusted, the owner switches and checks again.
  // index.js calls this right before boot({restored: true}).
  function distrustRestore() {
    const m = st();
    m.uploads = false;
    m.selfcheck = null;
    save(m);
  }

  function boot({ restored = false } = {}) {
    const s = st();
    if (!Object.keys(s.installed).length) return;
    if (restored) { stopAll('module.disabled', 'disabled after a restore'); return; }
    if (!runAllowed()) { stopAll('module.disabled', 'not started: admin password, uploads switch or sandbox check is off'); return; }
    for (const id of Object.keys(s.installed)) { try { start(id); } catch (err) { log(`module ${id}: start failed: ${err.message}`, 'err'); } }
  }

  // --- settings -------------------------------------------------------------------------

  function cleanSettings(fields, body, current) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'modules.badSettings', 'body must be an object');
    const known = new Set(fields.flatMap((f) => [f.key, `clear${cap(f.key)}`]));
    for (const k of Object.keys(body)) if (!known.has(k)) fail(400, 'modules.badSettings', `unknown setting ${k.slice(0, 40)}`);
    const out = { ...current };
    let hostChanged = false;
    let secretGiven = false;
    for (const f of fields) {
      const w = `setting ${f.key}`;
      const v = body[f.key];
      if (f.type === 'secret') {
        if (typeof v === 'string' && v !== '') { if (v.length > (f.maxLength || 200) || CTRL.test(v)) fail(400, 'modules.badSettings', `${w} is not valid`); out[f.key] = v; secretGiven = true; } else if (body[`clear${cap(f.key)}`] === true) { delete out[f.key]; secretGiven = true; }
        continue;
      }
      if (v === undefined) continue;
      let x = v;
      const max = f.maxLength || 200;
      if (f.type === 'boolean') { if (typeof v !== 'boolean') fail(400, 'modules.badSettings', `${w} must be true or false`); } else if (f.type === 'number') {
        if (typeof v !== 'number' || !Number.isFinite(v) || (f.min !== undefined && v < f.min) || (f.max !== undefined && v > f.max)) fail(400, 'modules.badSettings', `${w} is not a valid number`);
      } else if (f.type === 'port') { if (!Number.isInteger(v) || v < 1 || v > 65535) fail(400, 'modules.badSettings', `${w} must be a port`); } else if (f.type === 'select') { if (!f.options.includes(v)) fail(400, 'modules.badSettings', `${w} is not one of the options`); } else {
        if (typeof v !== 'string' || v.length > max || CTRL.test(v)) fail(400, 'modules.badSettings', `${w} is not valid text`);
        x = v.trim();
        if (f.type === 'host' && x !== '' && !HOST_RE.test(x)) fail(400, 'modules.badSettings', `${w} is not a valid host`);
        if (f.type === 'host' && x !== String(current[f.key] || '')) hostChanged = true;
      }
      out[f.key] = x;
    }
    for (const f of fields) if (f.required && f.type !== 'secret' && (out[f.key] === undefined || out[f.key] === '')) fail(400, 'modules.badSettings', `setting ${f.key} is required`);
    // a changed host must not inherit the secret saved for the old one (same rule as Shelly)
    if (hostChanged && !secretGiven && fields.some((f) => f.type === 'secret' && current[f.key] !== undefined)) fail(400, 'modules.secretRehost', 'enter the secret again when the host changes');
    return out;
  }

  async function saveSettings(id, body) {
    const e = entry(id);
    const shown = e.active || Object.keys(e.versions).sort(cmpVer).pop();
    const pkg = load(id, shown, e.versions[shown].sha256);
    if (!pkg) fail(409, 'modules.tampered', 'the stored package file no longer matches its hash');
    const fields = pkg.manifest.settings.fields;
    const next = cleanSettings(fields, body, settingsOf(id, fields));
    setSetting(db, `module.${id}`, next);
    log(`module ${id}: settings saved`, 'info', { code: 'module.settingsSaved', params: { id } }); // the event never carries values
    const inst = modules.get(id);
    if (inst && !inst.bundled && inst.child) await inst.pushSettings();
    else if (e.enabled && e.active && !(inst && inst.wanted)) start(id); // approved and on, but it was waiting for its first host
    return detail(id);
  }

  // --- views ------------------------------------------------------------------------------

  function uploadInfo(id, e) {
    const pendingV = Object.keys(e.versions).filter((v) => !e.versions[v].approved).sort(cmpVer).pop();
    const act = e.active && e.versions[e.active];
    const state = refused.has(id) ? 'tampered' : !e.active ? 'uploaded' : e.enabled ? 'enabled' : 'disabled';
    return {
      state, enabled: e.enabled, active: e.active, previous: e.previous,
      pending: pendingV ? { version: pendingV, sha256: e.versions[pendingV].sha256, bytes: e.versions[pendingV].bytes, permissions: e.versions[pendingV].perms, diff: act ? diffOf(act.perms, e.versions[pendingV].perms) : null } : null,
    };
  }

  function view(id) {
    const e = own(st().installed, id);
    if (!e) return null;
    const shown = e.active || Object.keys(e.versions).sort(cmpVer).pop();
    const v = e.versions[shown];
    const inst = modules.get(id);
    const base = inst && !inst.bundled ? inst.view() : {
      id, connectorId: `x-${id}`, bundled: false, version: shown, sha256: v.sha256, name: v.meta.name, description: v.meta.description, icon: v.meta.icon,
      state: 'stopped', reason: '', pid: null, rssMb: null, crashes: 0, violations: 0, health: { status: 'unknown', message: '', failures: 0 }, details: {}, logs: [],
      permissions: { reads: v.perms.reads, writes: v.perms.writes, secrets: v.perms.secrets, hosts: [] },
    };
    return { ...base, upload: uploadInfo(id, e) };
  }

  // one module with the settings form: fields from the manifest, secrets only as has<Key>
  function detail(id) {
    const e = entry(id);
    const base = view(id);
    const inst = modules.get(id);
    const shown = e.active || Object.keys(e.versions).sort(cmpVer).pop();
    const pkg = load(id, shown, e.versions[shown].sha256);
    const fields = pkg ? pkg.manifest.settings.fields : [];
    const cur = settingsOf(id, fields);
    const values = {};
    for (const f of fields) { if (f.type === 'secret') values[`has${cap(f.key)}`] = cur[f.key] !== undefined && cur[f.key] !== ''; else values[f.key] = cur[f.key] === undefined ? null : cur[f.key]; }
    return {
      ...base, logs: inst && !inst.bundled ? inst.logs.slice(-50) : [], settings: { fields, values },
      status: inst && !inst.bundled && inst.status ? { message: inst.status.message, details: inst.status.details, table: inst.status.table } : null,
      actions: pkg ? pkg.manifest.actions || [] : [],
    };
  }

  const list = () => Object.keys(st().installed).map(view);

  return { ingest, approve, enable, disable, rollback, remove, start, boot, stopAll, resolve, list, view, detail, saveSettings, distrustRestore, has: (id) => Boolean(own(st().installed, id)), runAllowed, storeBytes };
}

module.exports = { createUploads, UploadError, readState, DEFAULTS, MAX_STORE };
