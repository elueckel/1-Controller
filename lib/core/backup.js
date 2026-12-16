'use strict';

// Backup / export / restore of the config DB (and optionally the history DB).
//
// A restore can never happen live (about 20 objects hold the `db` handle), so it is STAGED into
// DATA_DIR/restore-staged/ and APPLIED AT BOOT, before openDb, by applyStagedRestore().
// Archives are made with our own tar call (archiver.createArchive would stage a full copy in os.tmpdir).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { Worker } = require('worker_threads');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { DatabaseSync } = require('node:sqlite');
const { archiver, rotation, smbClient } = require('homematic-tools');
const { SmbClient, validateRemotePath } = smbClient;
const { getSetting, setSetting, migrate, MIGRATIONS } = require('./db');
const { TS_MIGRATIONS } = require('../history/store');

const FORMAT = 'advanced-controller-backup';
const FORMAT_VERSION = 1;
const NAME_RE = /^hcu-advanced-controller-(auto|manual|upload|shutdown|change)(-full)?-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.tar\.gz$/;
const ALLOWED = new Set(['manifest.json', 'config.db', 'timeseries.db']);
const SECRET_KEY = /(pass(word|key)?|secret|token|api[_-]?key|pins?)$/i;
const DEFAULTS = { enabled: true, at: '03:15', retentionDays: 14, includeHistory: false, includeSecrets: false };
const MB = 1024 * 1024;
const SMB_DEFAULTS = { enabled: false, host: '', share: '', username: '', password: '', domain: '', remoteDir: '', onShutdown: false };
// Only this plugin's own scheduled archives are ever rotated on the share (never other plugins' files, manual ones or -full-).
const SMB_COPIED_MAX = 60;
const SMB_AUTO_RE = /^hcu-advanced-controller-auto-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.tar\.gz$/;
// Configuration copies (on shutdown / after a change): their own file class, locally and on the share, newest CONFIG_KEEP stay.
const CONFIG_RE = /^hcu-advanced-controller-(shutdown|change)-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.tar\.gz$/;
const CONFIG_KEEP = 10;
const CHANGE_QUIET_MS = 5 * 60000;
// ponytail: assumes the container runtime kills after Podman's default 10 s; the HCU's real value is unknown, tune with lastShutdownBackup.durationMs.
const SHUTDOWN_LIMIT_MS = 7000;

// Everything but the n newest, by the timestamp at the end of the name (the whole name would sort by kind first).
const keepNewest = (names, n) => [...names].sort((a, b) => (a.slice(-26) < b.slice(-26) ? 1 : -1)).slice(n);

// smbclient's default 30 s child timeout is far too short for a put of a big archive on a slow link.
// With a deadline (shutdown, real clock) every call, put included, is killed when the remaining time is up.
function smbExecFile(execFileFn, deadline = 0) {
  return (cmd, args, opts, cb) => {
    const c = String(args[args.length - 1] || '');
    const timeout = deadline ? Math.max(1, deadline - Date.now()) : /(^|;)\s*put\s/.test(c) ? 900000 : 0;
    return execFileFn(cmd, args, timeout ? { ...opts, timeout } : opts, (err, stdout, stderr) => cb(err, guardSmbOut(stdout), stderr));
  };
}

// homematic-tools parses `ls` with a backtracking regex (ReDoS on a long line of spaces, audit M4). A real line is
// well under 512 chars (names max 255), so longer lines are dropped and oversized output is refused before the parse.
const SMB_MAX_LINE = 512;
const SMB_MAX_OUT = 256 * 1024;
function guardSmbOut(stdout) {
  if (stdout == null) return stdout;
  const s = String(stdout);
  if (s.length > SMB_MAX_OUT) return 'NT_STATUS_IO_TIMEOUT output too large\n';
  return s.split('\n').filter((l) => l.length <= SMB_MAX_LINE).join('\n');
}

// Maps an smbclient failure to a stable code. The message is never shown raw to the caller of this.
function smbErrorCode(err) {
  const m = String((err && err.message) || err);
  if (/ENOENT/.test(m)) return 'smb.missingClient';
  if (/LOGON_FAILURE|WRONG_PASSWORD|ACCOUNT_/.test(m)) return 'smb.auth';
  if (/BAD_NETWORK_NAME/.test(m)) return 'smb.share';
  if (/PATH_NOT_FOUND|OBJECT_NAME_NOT_FOUND/.test(m)) return 'smb.path';
  if (/ACCESS_DENIED/.test(m)) return 'smb.denied';
  if (/timed out|IO_TIMEOUT/.test(m)) return 'smb.timeout';
  if (/UNREACHABLE|CONNECTION_REFUSED|UNSUCCESSFUL|HOST_NOT_FOUND|BAD_NETWORK_PATH/.test(m)) return 'smb.unreachable';
  return 'smb.failed';
}

// Bytes after gunzip, counted as a stream and aborted past the cap (a decompression bomb never reaches the disk).
async function uncompressedBytes(file, cap) {
  let n = 0;
  const count = new Transform({ transform(chunk, enc, cb) { n += chunk.length; cb(n > cap ? new BackupError('the archive is too large when unpacked', 413, 'backup.tooLarge') : null); } });
  try { await pipeline(fs.createReadStream(file), require('zlib').createGunzip(), count); } catch (err) {
    if (err instanceof BackupError) throw err;
    throw new BackupError('not a valid backup archive', 400, 'backup.invalid');
  }
  return n;
}

class BackupError extends Error {
  constructor(message, status = 400, code) { super(message); this.status = status; if (code) this.code = code; }
}

const execFileP = (args) => new Promise((resolve, reject) => execFile('tar', args, (err) => (err ? reject(err) : resolve())));
const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
const rm = (p) => fs.rmSync(p, { recursive: true, force: true });

// "2026-01-12 03:15:00" in the given zone
const local = (ms, tz) => new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(ms));

// --- redaction (on the snapshot copy only) ---------------------------------------

function blank(v) { return typeof v === 'string' ? '' : Array.isArray(v) ? [] : {}; }
function walk(v, p, hits) {
  if (!v || typeof v !== 'object') return;
  for (const k of Object.keys(v)) {
    const x = v[k];
    const filled = (typeof x === 'string' && x !== '') || (x && typeof x === 'object' && Object.keys(x).length > 0);
    if (SECRET_KEY.test(k) && filled) { hits.push({ path: `${p}.${k}`, count: typeof x === 'string' ? 1 : Object.keys(x).length }); v[k] = blank(x); } else walk(x, `${p}.${k}`, hits);
  }
}

function redactConfig(snapDb) {
  const hits = [];
  snapDb.exec('PRAGMA secure_delete = ON');
  const put = (key, v) => snapDb.prepare('UPDATE settings SET value = ? WHERE key = ?').run(JSON.stringify(v), key);
  for (const r of snapDb.prepare('SELECT key, value FROM settings').all()) {
    let v;
    try { v = JSON.parse(r.value); } catch { continue; }
    if (r.key === 'auth') {
      if (v && v.mode === 'on') hits.push({ path: 'settings.auth', count: 1 });
      put('auth', { mode: 'off', hash: null, recoveryTokenHash: null, redacted: true });
    } else if (r.key === 'hm.lockPins') {
      if (v && Object.keys(v).length) { hits.push({ path: 'settings.hm.lockPins', count: Object.keys(v).length }); put(r.key, {}); }
    } else if (r.key === 'sigencloud') { // the user name is a credential too, but "username" does not match SECRET_KEY
      if (v && typeof v.username === 'string' && v.username) { hits.push({ path: 'settings.sigencloud.username', count: 1 }); v.username = ''; }
      const before = hits.length;
      walk(v, 'settings.sigencloud', hits); // password
      if (hits.length > before || (v && v.username === '')) put(r.key, v);
    } else if (r.key === 'passkeys') { // Face ID credentials (public keys): a restored backup needs them registered again
      if (Array.isArray(v) && v.length) { hits.push({ path: 'settings.passkeys', count: v.length }); put(r.key, []); }
    } else if (r.key !== 'rooms.aliases') { // its keys are room names ("Kompass" ends in "pass"), never secrets
      const before = hits.length;
      walk(v, `settings.${r.key}`, hits);
      if (hits.length > before) put(r.key, v);
    }
  }
  const tableHit = (p, sql) => { const n = snapDb.prepare(sql).run().changes; if (n) hits.push({ path: p, count: Number(n) }); };
  tableHit('shelly_devices.password', "UPDATE shelly_devices SET password = '' WHERE password <> ''");
  tableHit('users.pin_hash', 'UPDATE users SET pin_hash = NULL WHERE pin_hash IS NOT NULL');
  tableHit('users.password_hash', 'UPDATE users SET password_hash = NULL WHERE password_hash IS NOT NULL'); // external-port password
  tableHit('user_tokens', 'DELETE FROM user_tokens');
  tableHit('user_devices', 'DELETE FROM user_devices'); // remembered devices: restored ones would stay signed in
  tableHit('auth_log', 'DELETE FROM auth_log'); // addresses of failed sign-ins
  tableHit('push_subscriptions', 'DELETE FROM push_subscriptions'); // capability URLs, useless once the VAPID key is regenerated
  tableHit('push_users.key', "UPDATE push_users SET key = '' WHERE key <> ''");
  snapDb.exec('DELETE FROM messages'); // private inbox copies, not a redacted field (restore needs no re-entry); full backups keep them
  snapDb.exec('VACUUM'); // old values must leave the free pages
  return hits;
}

// --- snapshot ---------------------------------------------------------------------

// The worker also runs integrity_check on the finished snapshot (it walks the whole file, synchronously) and
// reports the verdict, so the main thread never does it.
const WORKER = `const { workerData: { src, dest }, parentPort } = require('worker_threads');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(src);
db.exec('PRAGMA busy_timeout = 5000');
db.prepare('VACUUM INTO ?').run(dest);
db.close();
const d = new DatabaseSync(dest);
try {
  d.exec('PRAGMA journal_mode = DELETE'); // one self-contained file
  parentPort.postMessage({ integrity: d.prepare('PRAGMA integrity_check').get().integrity_check });
} finally { d.close(); }`;

// VACUUM INTO is the consistent snapshot (no backup API in node:sqlite on Node 22.15). It is synchronous,
// so it runs on its own connection in a worker; WAL lets it read alongside the writers.
async function snapshot(srcFile, destFile, liveDb = null) {
  if (liveDb) { try { liveDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* busy: the snapshot reads the WAL anyway */ } }
  const ok = await new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { eval: true, workerData: { src: srcFile, dest: destFile } });
    let verdict = null;
    w.once('message', (m) => { verdict = m.integrity; });
    w.once('error', reject);
    w.once('exit', (code) => (code === 0 ? resolve(verdict) : reject(new Error(`snapshot worker exited with ${code}`))));
  });
  if (ok !== 'ok') throw new Error(`snapshot is damaged: ${ok}`);
}

async function sha256(file) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

// --- inspect ----------------------------------------------------------------------

async function inspectArchive(file, workDir) {
  const fail = (m) => { throw new BackupError(m, 400, 'backup.invalid'); };
  const cap = (Number(process.env.BACKUP_MAX_UNCOMPRESSED_MB) || 4096) * MB;
  const unpacked = await uncompressedBytes(file, cap);
  const stat = fs.statfsSync(fs.existsSync(path.dirname(workDir)) ? path.dirname(workDir) : path.dirname(path.dirname(workDir)));
  if (stat.bavail * stat.bsize < 2 * unpacked + 50 * MB) throw new BackupError('not enough free disk space to unpack the backup', 507, 'backup.disk');
  let entries;
  try { entries = await archiver.listArchiveContents(file); } catch { fail('not a valid backup archive'); }
  for (const e of entries) if (!ALLOWED.has(e)) fail(`unexpected entry in the archive: ${e}`);
  if (!entries.includes('manifest.json') || !entries.includes('config.db')) fail('the archive is incomplete');
  if (fs.existsSync(workDir) && fs.readdirSync(workDir).length) fail('work directory is not empty');
  try { await archiver.extractArchive(file, workDir); } catch { fail('the archive cannot be extracted'); }
  for (const e of new Set(entries)) {
    const st = fs.lstatSync(path.join(workDir, e));
    if (!st.isFile()) fail(`${e} is not a regular file`);
  }
  let manifest;
  try {
    if (fs.statSync(path.join(workDir, 'manifest.json')).size > MB) throw new Error('large');
    manifest = JSON.parse(fs.readFileSync(path.join(workDir, 'manifest.json'), 'utf8'));
  } catch { fail('manifest.json is not valid'); }
  if (!manifest || manifest.format !== FORMAT || manifest.formatVersion !== FORMAT_VERSION) fail('this is not a backup of this plugin (format or version differs)');
  const dbs = entries.filter((e) => e !== 'manifest.json');
  const listed = Object.keys(manifest.files || {});
  if (dbs.length !== listed.length || dbs.some((e) => !listed.includes(e))) fail('the manifest does not match the archive');
  for (const e of dbs) {
    const f = path.join(workDir, e);
    const m = manifest.files[e];
    if (!m || m.bytes !== fs.statSync(f).size || m.sha256 !== await sha256(f)) fail(`${e} does not match its checksum`);
  }
  const counts = {};
  for (const [e, migrations] of [['config.db', MIGRATIONS], ['timeseries.db', TS_MIGRATIONS]]) {
    if (!dbs.includes(e)) continue;
    let d;
    try {
      d = new DatabaseSync(path.join(workDir, e));
      const ok = d.prepare('PRAGMA integrity_check').get().integrity_check;
      if (ok !== 'ok') fail(`${e} is damaged`);
      const v = d.prepare('PRAGMA user_version').get().user_version;
      if (v > migrations.length) fail('backup is from a newer version');
      if (v === 0) fail(`${e} is not a database of this plugin`);
      try { migrate(d, migrations); } catch (err) { fail(`${e} cannot be upgraded: ${err.message}`); }
      if (e === 'config.db') for (const t of ['entities', 'rules', 'panels', 'users']) counts[t] = d.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    } catch (err) {
      if (err instanceof BackupError) throw err;
      fail(`${e} cannot be read: ${err.message}`);
    } finally { if (d) d.close(); }
  }
  return { manifest, counts };
}

// --- boot-time apply ---------------------------------------------------------------

const SIDE = ['', '-wal', '-shm'];

// A redacted restore keeps the CURRENT admin password: re-read the live row now, not at stage time,
// so a password change made between staging and restart survives.
function refreshAuth(staged, live, log) {
  let cur;
  try {
    const l = new DatabaseSync(live);
    try { cur = getSetting(l, 'auth', null); } finally { l.close(); }
  } catch { log('restore: current admin password setting unreadable, kept the one from staging'); return; }
  const d = new DatabaseSync(staged);
  try {
    if (cur === null) d.prepare("DELETE FROM settings WHERE key = 'auth'").run(); else setSetting(d, 'auth', cur);
  } finally { d.close(); }
}

// Synchronous and idempotent: a crash at any point is completed on the next boot.
// onStep(step, file) is a test hook (throw from it to simulate a crash).
function applyStagedRestore({ dataDir, names, log = () => {}, onStep = () => {} }) {
  const dir = path.join(dataDir, 'restore-staged');
  let info;
  try { info = JSON.parse(fs.readFileSync(path.join(dir, 'READY.json'), 'utf8')); } catch { rm(dir); return null; }
  const real = { 'config.db': names.config, 'timeseries.db': names.timeseries };
  const preDir = path.join(dataDir, info.preDir);
  fs.mkdirSync(preDir, { recursive: true });
  const applied = [];
  for (const f of info.files) {
    const staged = path.join(dir, f);
    if (!fs.existsSync(staged)) continue; // already done before a crash
    const live = path.join(dataDir, real[f]);
    if (f === 'config.db' && info.redacted !== false && fs.existsSync(live)) refreshAuth(staged, live, log);
    for (const s of SIDE) { if (fs.existsSync(live + s)) fs.renameSync(live + s, path.join(preDir, real[f] + s)); }
    onStep('moved-live', f);
    fs.renameSync(staged, live);
    applied.push(real[f]);
    log(`restore: ${real[f]} replaced from the backup ${info.name}`);
  }
  rm(dir);
  for (const d of fs.readdirSync(dataDir).filter((n) => /^pre-restore-/.test(n)).sort().slice(0, -1)) rm(path.join(dataDir, d)); // keep the newest only
  return { applied, preDir, dataDir };
}

function rollbackRestore({ dataDir, preDir, applied }) {
  for (const name of applied) {
    const live = path.join(dataDir, name);
    for (const s of SIDE) {
      rm(live + s);
      if (fs.existsSync(path.join(preDir, name + s))) fs.renameSync(path.join(preDir, name + s), live + s);
    }
  }
}

// --- service ------------------------------------------------------------------------

class Backups {
  constructor({ db, dataDir, configFile, recorder, auth, calendar, log = () => {}, version = '', now = Date.now, tar = execFileP, isDbOk = () => true, onFail = () => {}, smbFactory = (opts = {}) => new SmbClient({ execFileFn: smbExecFile(execFile, opts.deadline) }) }) {
    Object.assign(this, { db, dataDir, configFile, recorder, auth, calendar, log, version, now, tar, isDbOk, onFail, smbFactory });
    this.smbPending = null;
    this.smbTesting = false;
    this.dir = path.join(dataDir, 'backups');
    this.stagedDir = path.join(dataDir, 'restore-staged');
    this.busy = false;
    this.timer = null;
    this.lastRunDay = null;
    this.dirtyAt = null; // ponytail: in memory; a restart loses it, but then the shutdown copy runs
  }

  // --- settings
  settings() { return { ...DEFAULTS, ...getSetting(this.db, 'backup', {}) }; }
  setSettings(b) {
    const n = { ...this.settings(), ...b };
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(n.at)) throw new BackupError('at must be HH:MM', 400, 'backup.invalid');
    if (!Number.isInteger(n.retentionDays) || n.retentionDays < 1 || n.retentionDays > 365) throw new BackupError('retentionDays must be 1 to 365', 400, 'backup.invalid');
    for (const k of ['enabled', 'includeHistory', 'includeSecrets']) if (typeof n[k] !== 'boolean') throw new BackupError(`${k} must be true or false`, 400, 'backup.invalid');
    const out = { enabled: n.enabled, at: n.at, retentionDays: n.retentionDays, includeHistory: n.includeHistory, includeSecrets: n.includeSecrets };
    setSetting(this.db, 'backup', out);
    return out;
  }

  // --- SMB copy (own settings row; off by default; the password is plain text like the other secrets)
  smbSettings() { return { ...SMB_DEFAULTS, ...getSetting(this.db, 'backup.smb', {}) }; }
  smbView() { const { password, ...v } = this.smbSettings(); return { ...v, password: '', hasPassword: password !== '' }; }

  // Shared by setSmb and testSmb: picks the text fields from b (falling back to cur) and validates them.
  _smbFields(b, cur) {
    const bad = (m) => { throw new BackupError(m, 400, 'smb.invalid'); };
    const f = {};
    for (const k of ['host', 'share', 'username', 'domain', 'remoteDir']) {
      const v = b[k] === undefined ? cur[k] : b[k];
      if (typeof v !== 'string') bad(`${k} must be text`);
      f[k] = v.trim();
    }
    if (f.host && !/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(f.host)) bad('host must be a host name or IP address');
    if (f.share && !(/^[A-Za-z0-9 ._-]{1,80}$/.test(f.share) && f.share[0] !== '-')) bad('share has invalid characters');
    if (f.username && (f.username.includes('%') || f.username[0] === '-' || f.username.length > 80 || /[\r\n]/.test(f.username))) bad('username must not contain % or start with -');
    if (!/^[A-Za-z0-9._-]{0,64}$/.test(f.domain)) bad('domain has invalid characters');
    if (f.remoteDir) { try { validateRemotePath(f.remoteDir, 'directory'); } catch (e) { bad(e.message); } }
    if (b.password !== undefined && (typeof b.password !== 'string' || b.password.length > 256)) bad('password must be text of at most 256 characters');
    return f;
  }

  setSmb(b) {
    const cur = this.smbSettings();
    const f = this._smbFields(b, cur);
    const enabled = b.enabled === undefined ? cur.enabled : b.enabled;
    if (typeof enabled !== 'boolean') throw new BackupError('enabled must be true or false', 400, 'smb.invalid');
    const onShutdown = b.onShutdown === undefined ? cur.onShutdown : b.onShutdown;
    if (typeof onShutdown !== 'boolean') throw new BackupError('onShutdown must be true or false', 400, 'smb.invalid');
    const fresh = typeof b.password === 'string' && b.password !== '';
    if (f.host !== cur.host && cur.password && !fresh && b.clearPassword !== true) throw new BackupError('the host changed: enter the password again', 400, 'smb.reentry');
    const password = b.clearPassword === true ? '' : fresh ? b.password : cur.password;
    if (enabled && !(f.host && f.share && f.username && f.remoteDir)) throw new BackupError('host, share, user name and folder are required', 400, 'smb.incomplete');
    setSetting(this.db, 'backup.smb', { enabled, ...f, password, onShutdown });
    return this.smbView();
  }

  // Shelly pattern: the stored password is only reused while the host is unchanged.
  async testSmb(form = {}) {
    if (this.smbTesting) throw new BackupError('a test is already running', 409, 'smb.busy');
    this.smbTesting = true;
    let tmp = null;
    const cur = this.smbSettings();
    try {
      const f = this._smbFields(form, cur);
      const password = typeof form.password === 'string' && form.password !== '' ? form.password : f.host === cur.host ? cur.password : '';
      if (!(f.host && f.share && f.username && f.remoteDir)) throw new BackupError('host, share, user name and folder are required', 400, 'smb.incomplete');
      const config = { ...f, password };
      const client = this.smbFactory();
      try {
        await client.connect(config);
        await client.ensureDir(f.remoteDir);
        tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ac-smbtest-'));
        const local = path.join(tmp, 'probe.txt');
        fs.writeFileSync(local, 'advanced-controller smb test\n');
        const remote = `${f.remoteDir}/.ac-probe-${this.now()}.txt`;
        await client.putFile(remote, local);
        await client.deleteFile(remote);
        const files = await client.listFiles(f.remoteDir);
        return { ok: true, fileCount: files.length };
      } catch (err) {
        if (err instanceof BackupError) throw err;
        return { ok: false, code: smbErrorCode(err), error: this._smbMsg(err, password) };
      } finally { try { await client.disconnect(); } catch { /* nothing to close */ } }
    } finally {
      if (tmp) rm(tmp);
      this.smbTesting = false;
    }
  }

  _smbMsg(err, password) {
    let m = String((err && err.message) || err);
    if (password) m = m.split(password).join('***');
    return m.slice(0, 200);
  }

  // Never throws: the outcome lands in system.lastSmb, tick() raises the alert.
  // With a deadline (shutdown): put only (no mkdir, no rotation) and no system.lastSmb, so a slow stop raises no alert.
  async _smbUpload(name, { deadline } = {}) {
    const s = this.smbSettings();
    const client = this.smbFactory({ deadline });
    let res;
    const gone = [];
    try {
      await client.connect(s);
      if (!deadline) await client.ensureDir(s.remoteDir);
      await client.putFile(`${s.remoteDir}/${name}`, path.join(this.dir, name));
      const del = async (p) => { await client.deleteFile(p); gone.push(path.posix.basename(String(p))); };
      if (!deadline && CONFIG_RE.test(name)) {
        for (const n of keepNewest((await client.listFiles(s.remoteDir)).filter((n) => CONFIG_RE.test(n)), CONFIG_KEEP)) {
          try { await del(`${s.remoteDir}/${n}`); } catch { /* next rotation tries again */ }
        }
      } else if (!deadline) {
        const own = { listFiles: async (d) => (await client.listFiles(d)).filter((n) => SMB_AUTO_RE.test(n)), deleteFile: del };
        await rotation.rotateBackups(own, s.remoteDir, this.settings().retentionDays, new Date(this.now()));
      }
      res = { at: this.now(), name, ok: true, code: null, error: null };
      // Display-only memory of what sits on the share (no network query for the page); file names only, no secret.
      try { setSetting(this.db, 'system.smbCopied', [...getSetting(this.db, 'system.smbCopied', []).filter((n) => n !== name && !gone.includes(n)), name].slice(-SMB_COPIED_MAX)); } catch { /* db trouble */ }
    } catch (err) {
      res = { at: this.now(), name, ok: false, code: smbErrorCode(err), error: this._smbMsg(err, s.password) };
      this.log(`smb copy of ${name} failed: ${res.code}`, 'err');
    } finally { try { await client.disconnect(); } catch { /* nothing to close */ } }
    if (!deadline) { try { setSetting(this.db, 'system.lastSmb', res); } catch { /* db trouble */ } }
    return res;
  }

  // --- configuration copies: on shutdown and after admin changes (opt-in backup.smb.onShutdown)

  // A fresh or wiped install has none of these. It must never copy to the share: that would rotate the good files away.
  hasConfig() {
    return this.db.prepare('SELECT (SELECT COUNT(*) FROM rules) + (SELECT COUNT(*) FROM panels) + (SELECT COUNT(*) FROM users) + (SELECT COUNT(*) FROM climate_zones) + (SELECT COUNT(*) FROM shelly_devices) AS n').get().n > 0;
  }

  touched() { this.dirtyAt = this.now(); }

  // First admin route (after the login check): any successful API write counts as a configuration change.
  // ponytail: user-app changes are not noticed; they go along with the next admin change, shutdown or nightly run.
  noteWrite(req, res, { url }) {
    if (req.method !== 'GET' && req.method !== 'HEAD' && url.startsWith('/api/') && !/^\/api\/v1\/(system\/|settings\/backup|commands$)|\/(simulate|test)(\/|$)/.test(url)) {
      res.once('finish', () => { if (res.statusCode < 300) this.touched(); });
    }
    return false;
  }

  // null when switched off (the process can exit at once), else a promise that never rejects and settles by the deadline.
  shutdownBackup({ deadline }) {
    try {
      const s = this.smbSettings();
      if (!(s.enabled && s.onShutdown && s.host && s.share && s.username && s.remoteDir)) return null;
    } catch { return null; }
    return this._shutdownRun(deadline);
  }

  async _shutdownRun(deadline) {
    const at = this.now();
    const t0 = Date.now();
    const save = (v) => { try { setSetting(this.db, 'system.lastShutdownBackup', v); } catch { /* db trouble */ } };
    let timer = null;
    let res;
    try {
      const reason = !this.isDbOk() ? 'db' : !this.hasConfig() ? 'empty' : this.busy ? 'busy' : null;
      if (reason) res = { state: 'skipped', reason };
      else {
        save({ at, state: 'running' }); // still 'running' at the next start: we were killed
        const run = async () => {
          const { name } = await this.create({ kind: 'shutdown' });
          const up = await this._smbUpload(name, { deadline });
          return up.ok ? { state: 'ok', name } : { state: up.code === 'smb.timeout' ? 'timeout' : 'failed', name, code: up.code };
        };
        res = await Promise.race([run(), new Promise((resolve) => { timer = setTimeout(resolve, Math.max(0, deadline - Date.now()), { state: 'timeout' }); })]);
      }
    } catch (err) {
      res = { state: 'failed', code: err.code || 'backup.failed' };
    } finally { clearTimeout(timer); }
    const out = { at, reason: null, name: null, code: null, ...res, durationMs: Date.now() - t0 };
    save(out);
    const kind = out.state === 'ok' || out.state === 'skipped' ? out.state : 'failed';
    this.log(`shutdown backup: ${out.state}${out.reason ? ` (${out.reason})` : ''}${out.code ? ` (${out.code})` : ''} after ${out.durationMs} ms`, kind === 'failed' ? 'warn' : 'info', { code: `backup.shutdown.${kind}` });
    return out;
  }

  // --- files
  cleanupPartials(minAgeMs = 0) {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return; }
    for (const n of names) {
      if (!(n.startsWith('.work-') || n.startsWith('.upload-') || n.endsWith('.partial'))) continue;
      try { if (this.now() - fs.statSync(path.join(this.dir, n)).mtimeMs >= minAgeMs || minAgeMs === 0) rm(path.join(this.dir, n)); } catch { /* gone already */ }
    }
  }

  list() {
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return []; }
    return names.map((n) => ({ n, m: NAME_RE.exec(n) })).filter((x) => x.m).sort((a, b) => (a.n < b.n ? 1 : -1)).map(({ n, m }) => {
      const st = fs.statSync(path.join(this.dir, n));
      return { name: n, bytes: st.size, createdAt: st.mtimeMs, kind: m[1], full: Boolean(m[2]) };
    });
  }

  file(name) { return NAME_RE.test(name) && fs.existsSync(path.join(this.dir, name)) ? path.join(this.dir, name) : null; }

  remove(name) {
    const f = this.file(name);
    if (f) fs.rmSync(f);
    return Boolean(f);
  }

  _name(kind, full, ms) {
    const tz = this.calendar.timeZone();
    let t = ms;
    let name;
    do { name = `hcu-advanced-controller-${kind}${full ? '-full' : ''}-${local(t, tz).replace(' ', '_').replace(/:/g, '-')}.tar.gz`; t += 1000; } while (fs.existsSync(path.join(this.dir, name)));
    return name;
  }

  // --- create
  async create({ kind = 'manual', includeHistory = false, includeSecrets = false, secretsDropped = false } = {}) {
    if (this.busy) throw new BackupError('a backup or restore is already running', 409, 'backup.busy');
    const configCopy = kind === 'shutdown' || kind === 'change';
    if (configCopy) { includeHistory = false; includeSecrets = false; } // always redacted, never -full-
    this.busy = true;
    const ts = this.now();
    const work = path.join(this.dir, `.work-${ts}`);
    let final = null;
    try {
      if (!this.isDbOk()) throw new BackupError('database unavailable', 503, 'backup.db');
      if (includeSecrets && !this.auth.isOn()) throw new BackupError('a backup with secrets needs the admin password to be switched on', 403, 'backup.secrets');
      const hist = includeHistory && this.recorder.store && ['ok', 'full', 'degraded'].includes(this.recorder.state);
      const need = 2 * (size(this.configFile) + size(`${this.configFile}-wal`) + (hist ? size(this.recorder.file) + size(`${this.recorder.file}-wal`) : 0)) + 50 * MB;
      fs.mkdirSync(this.dir, { recursive: true });
      const fsStat = fs.statfsSync(this.dataDir);
      if (fsStat.bavail * fsStat.bsize < need) throw new BackupError('not enough free disk space for a backup', 507, 'backup.disk');
      this.cleanupPartials(10 * 60 * 1000);
      fs.mkdirSync(work);
      const notes = [];
      if (secretsDropped) notes.push('secrets not included: the admin password is switched off');
      if (includeHistory && !hist) notes.push(`history not included: recorder is ${this.recorder.state}`);
      try { this.recorder.flush('backup'); } catch { /* the snapshot is still consistent */ }
      await snapshot(this.configFile, path.join(work, 'config.db'), this.db);
      if (hist) await snapshot(this.recorder.file, path.join(work, 'timeseries.db'), this.recorder.store.db);
      let redactedFields = [];
      if (!includeSecrets) {
        const d = new DatabaseSync(path.join(work, 'config.db'));
        try { redactedFields = redactConfig(d); } finally { d.close(); }
      }
      const files = {};
      const schema = {};
      for (const f of fs.readdirSync(work)) {
        files[f] = { bytes: fs.statSync(path.join(work, f)).size, sha256: await sha256(path.join(work, f)) };
        const d = new DatabaseSync(path.join(work, f));
        try { schema[f === 'config.db' ? 'config' : 'timeseries'] = d.prepare('PRAGMA user_version').get().user_version; } finally { d.close(); }
      }
      const manifest = { format: FORMAT, formatVersion: FORMAT_VERSION, createdAt: new Date(ts).toISOString(), version: this.version, redacted: !includeSecrets, redactedFields, schema, files, notes };
      fs.writeFileSync(path.join(work, 'manifest.json'), JSON.stringify(manifest, null, 2));
      final = path.join(this.dir, this._name(kind, includeSecrets, ts));
      // ponytail: own tar call, archiver.createArchive stages a copy in os.tmpdir
      await this.tar(['-czf', `${final}.partial`, '-C', work, 'manifest.json', ...Object.keys(files)]);
      fs.renameSync(`${final}.partial`, final);
      rm(work);
      if (kind === 'auto') {
        const client = {
          listFiles: async () => fs.readdirSync(this.dir).filter((n) => NAME_RE.test(n) && n.includes('-auto-')),
          deleteFile: async (p) => fs.rmSync(p, { force: true }),
        };
        await rotation.rotateBackups(client, this.dir, this.settings().retentionDays, new Date(this.now()));
      }
      if (configCopy) for (const n of keepNewest(fs.readdirSync(this.dir).filter((x) => CONFIG_RE.test(x)), CONFIG_KEEP)) fs.rmSync(path.join(this.dir, n), { force: true });
      const name = path.basename(final);
      // a shutdown copy has its own status row (system.lastShutdownBackup) and never touches lastBackup, which raises alerts
      if (kind !== 'shutdown') setSetting(this.db, 'system.lastBackup', { at: ts, name, ok: true, error: null, ...(secretsDropped ? { note: 'secrets not included: the admin password is switched off' } : {}) });
      // Only redacted archives leave the box: a -full- one (includeSecrets) is never copied to the share.
      const smb = this.smbSettings();
      // 'shutdown' uploads itself (with a deadline). hasConfig: a fresh install must not rotate the good files off the share.
      if (smb.enabled && !includeSecrets && ['auto', 'manual', 'change'].includes(kind) && this.hasConfig()) this.smbPending = this._smbUpload(name);
      this.log(`backup ${name} created (${kind}${includeSecrets ? ', with secrets' : ''}${hist ? ', with history' : ''})`);
      return this.list().find((b) => b.name === name);
    } catch (err) {
      rm(work);
      if (final) rm(`${final}.partial`);
      if (err.status !== 409 && kind !== 'shutdown') { try { setSetting(this.db, 'system.lastBackup', { at: ts, name: null, ok: false, error: err.message }); } catch { /* db trouble is the reason */ } }
      throw err;
    } finally { this.busy = false; }
  }

  // --- inspect / upload
  async inspect(name) {
    const f = this.file(name);
    if (!f) throw new BackupError('not found', 404, 'backup.notFound');
    const work = path.join(this.dir, `.work-inspect-${this.now()}-${crypto.randomBytes(3).toString('hex')}`);
    try { return await inspectArchive(f, work); } finally { rm(work); }
  }

  // Streams to .upload-<ts>, enforces the cap, then checks the archive; a bad one is deleted.
  async ingest(readable, maxBytes) {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = path.join(this.dir, `.upload-${this.now()}-${crypto.randomBytes(3).toString('hex')}`);
    let n = 0;
    const cap = new Transform({ transform(chunk, enc, cb) { n += chunk.length; cb(n > maxBytes ? new BackupError('upload too large', 413, 'backup.tooLarge') : null, chunk); } });
    let final;
    try {
      await pipeline(readable, cap, fs.createWriteStream(tmp));
      final = path.join(this.dir, this._name('upload', false, this.now()));
      fs.renameSync(tmp, final);
      const { manifest } = await this.inspect(path.basename(final));
      if (manifest.redacted !== true) { // an archive with secrets stays behind the download gate
        const full = path.join(this.dir, this._name('upload', true, this.now()));
        fs.renameSync(final, full);
        final = full;
      }
      return this.list().find((b) => b.name === path.basename(final));
    } catch (err) {
      rm(tmp);
      if (final) rm(final);
      throw err;
    }
  }

  // --- restore (staged, applied at the next boot)
  staged() {
    try { return JSON.parse(fs.readFileSync(path.join(this.stagedDir, 'READY.json'), 'utf8')); } catch { return null; }
  }

  cancelStaged() { rm(this.stagedDir); }

  async stageRestore(name, { restoreHistory = false } = {}) {
    if (!this.file(name)) throw new BackupError('not found', 404, 'backup.notFound');
    if (this.busy) throw new BackupError('a backup or restore is already running', 409, 'backup.busy');
    this.busy = true;
    const ts = this.now();
    const work = path.join(this.dir, `.work-restore-${ts}`);
    try {
      const { manifest } = await inspectArchive(this.file(name), work);
      const files = ['config.db'];
      if (restoreHistory && manifest.files['timeseries.db']) files.push('timeseries.db');
      const d = new DatabaseSync(path.join(work, 'config.db'));
      try {
        if (manifest.redacted) { // a redacted restore must NEVER switch the admin password off
          const live = getSetting(this.db, 'auth', null);
          if (live === null) d.prepare("DELETE FROM settings WHERE key = 'auth'").run(); else setSetting(d, 'auth', live);
        }
        const spot = d.prepare("SELECT value FROM settings WHERE key = 'costs.spot'").get(); // outbound switch stays off after a restore (owner decision 2026-12-05)
        if (spot) { let v = {}; try { v = JSON.parse(spot.value); } catch { /* reset below */ } setSetting(d, 'costs.spot', { ...(v && typeof v === 'object' ? v : {}), enabled: false }); }
        const mgr = d.prepare("SELECT value FROM settings WHERE key = 'manager'").get(); // the energy manager comes back in dry run
        if (mgr) { let v = {}; try { v = JSON.parse(mgr.value); } catch { /* reset below */ } setSetting(d, 'manager', { ...(v && typeof v === 'object' ? v : {}), live: false }); }
        const ext = d.prepare("SELECT value FROM settings WHERE key = 'external'").get(); // Shortcuts from outside come back off (owner decision 2026-12-10)
        if (ext) { let v = {}; try { v = JSON.parse(ext.value); } catch { /* reset below */ } setSetting(d, 'external', { ...(v && typeof v === 'object' ? v : {}), shortcuts: false }); }
        const pub = d.prepare("SELECT value FROM settings WHERE key = 'hcu.publish'").get(); // reporting devices to the HCU comes back off, the choice stays (owner decision 2026-12-15)
        if (pub) { let v = {}; try { v = JSON.parse(pub.value); } catch { /* reset below */ } setSetting(d, 'hcu.publish', { ...(v && typeof v === 'object' && !Array.isArray(v) ? v : {}), on: {} }); }
        d.prepare("DELETE FROM settings WHERE key = 'system.lastShutdownBackup'").run(); // a shutdown copy contains its own 'running' marker
        setSetting(d, 'system.needsReentry', manifest.redacted ? manifest.redactedFields : []);
        setSetting(d, 'system.restoredFrom', { name, at: ts, createdAt: manifest.createdAt });
      } finally { d.close(); }
      rm(this.stagedDir);
      fs.mkdirSync(this.stagedDir, { recursive: true });
      for (const f of files) fs.renameSync(path.join(work, f), path.join(this.stagedDir, f));
      const info = { files, preDir: `pre-restore-${ts}`, name, at: ts, redacted: manifest.redacted === true };
      fs.writeFileSync(path.join(this.stagedDir, 'READY.tmp'), JSON.stringify(info));
      fs.renameSync(path.join(this.stagedDir, 'READY.tmp'), path.join(this.stagedDir, 'READY.json')); // READY last
      this.log(`restore of ${name} staged; it applies at the next restart`);
      return info;
    } catch (err) {
      rm(this.stagedDir);
      throw err;
    } finally { rm(work); this.busy = false; }
  }

  canRestart() { return process.env.RESTORE_SELF_RESTART === '1' && typeof process.execve === 'function'; }

  // Only with RESTORE_SELF_RESTART=1. The DBs are left open on purpose: execve closes them, and if it
  // throws the process must keep working (the apply moves db and -wal aside together, so this is safe).
  restartToApply() {
    if (!this.canRestart()) return false;
    try { this.recorder.flush('restart'); } catch { /* nothing more to do */ }
    try {
      process.execve(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], process.env);
    } catch (err) {
      this.log(`self restart failed, the staged restore stays pending: ${err.message}`, 'err');
      return false;
    }
    return true;
  }

  dismissReentry() { this.db.prepare("DELETE FROM settings WHERE key = 'system.needsReentry'").run(); }

  // --- scheduler
  nextRun() {
    const s = this.settings();
    if (!s.enabled) return null;
    const tz = this.calendar.timeZone();
    const l = local(this.now(), tz);
    const day = l.slice(0, 10);
    if (l.slice(11, 16) < s.at && this.lastRunDay !== day) return `${day} ${s.at}`;
    return `${local(this.now() + 24 * 3600 * 1000, tz).slice(0, 10)} ${s.at}`;
  }

  // ponytail: not scheduleDaily, that runs in container time (UTC). A 10 minute window after `at`
  // survives a stalled tick; lastRunDay keeps it to one run per day (in memory, a restart may repeat it once).
  async tick() {
    await this._pushChange(); // before the schedule check: switching the nightly run off must not stop this
    const s = this.settings();
    if (!s.enabled || this.busy) return;
    const l = local(this.now(), this.calendar.timeZone());
    const mins = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
    const late = mins(l.slice(11, 16)) - mins(s.at);
    if (late < 0 || late >= 10 || this.lastRunDay === l.slice(0, 10)) return;
    this.lastRunDay = l.slice(0, 10);
    try { await this.create({ kind: 'auto', includeHistory: s.includeHistory, includeSecrets: s.includeSecrets && this.auth.isOn(), secretsDropped: s.includeSecrets && !this.auth.isOn() }); } catch (err) { this.log(`scheduled backup failed: ${err.message}`, 'err'); try { this.onFail(err.message); } catch { /* an alert must not break the scheduler */ } return; }
    const up = this.smbPending;
    this.smbPending = null;
    if (up && !(await up).ok) { try { this.onFail('smb'); } catch { /* an alert must not break the scheduler */ } }
  }

  // The config was changed and then left alone for CHANGE_QUIET_MS: copy it now, so the share is current before any shutdown.
  async _pushChange() {
    if (this.dirtyAt === null || this.busy || this.now() - this.dirtyAt < CHANGE_QUIET_MS) return;
    const smb = this.smbSettings();
    if (!(smb.enabled && smb.onShutdown && this.isDbOk() && this.hasConfig())) return;
    this.dirtyAt = null;
    try { await this.create({ kind: 'change' }); } catch (err) { this.log(`backup after a change failed: ${err.message}`, 'err'); try { this.onFail(err.message); } catch { /* an alert must not break the scheduler */ } return; }
    const up = this.smbPending;
    this.smbPending = null;
    if (up && !(await up).ok) { try { this.onFail('smb'); } catch { /* an alert must not break the scheduler */ } }
  }

  start() {
    this.cleanupPartials();
    if (this.timer) return;
    try {
      const last = getSetting(this.db, 'system.lastShutdownBackup', null);
      if (last && last.state === 'running') setSetting(this.db, 'system.lastShutdownBackup', { ...last, state: 'aborted' });
      if (last && last.state !== 'ok' && this.smbSettings().onShutdown) this.touched(); // catch up after the quiet time
    } catch { /* db trouble */ }
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, 60000);
    this.timer.unref();
  }

  stop() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }

  summary() {
    const st = this.staged();
    return { lastBackup: getSetting(this.db, 'system.lastBackup', null), staged: st ? st.name : null, needsReentry: getSetting(this.db, 'system.needsReentry', []).length, smb: { ...this.smbView(), last: getSetting(this.db, 'system.lastSmb', null) }, shutdown: getSetting(this.db, 'system.lastShutdownBackup', null) };
  }

  status() {
    let free = null;
    try { const s = fs.statfsSync(this.dataDir); free = s.bavail * s.bsize; } catch { /* unknown */ }
    const backups = this.list();
    return {
      dbOk: this.isDbOk(),
      config: { bytes: size(this.configFile), walBytes: size(`${this.configFile}-wal`) },
      history: this.recorder.status(),
      backups: { count: backups.length, bytes: backups.reduce((a, b) => a + b.bytes, 0) },
      freeBytes: free,
      lastBackup: getSetting(this.db, 'system.lastBackup', null),
      nextRun: this.nextRun(),
      staged: this.staged(),
      needsReentry: getSetting(this.db, 'system.needsReentry', []),
      restoredFrom: getSetting(this.db, 'system.restoredFrom', null),
      canRestart: this.canRestart(),
      hasPassword: this.auth.isOn(),
      smb: { ...this.smbView(), last: getSetting(this.db, 'system.lastSmb', null) },
      smbCopied: getSetting(this.db, 'system.smbCopied', []),
      shutdown: getSetting(this.db, 'system.lastShutdownBackup', null),
    };
  }
}

module.exports = { SECRET_KEY, FORMAT, FORMAT_VERSION, NAME_RE, SHUTDOWN_LIMIT_MS, BackupError, redactConfig, smbExecFile, smbErrorCode, snapshot, inspectArchive, applyStagedRestore, rollbackRestore, Backups };
