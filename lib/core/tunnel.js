'use strict';

// Opt-in Cloudflare Tunnel (settings row `tunnel`, default OFF). A supervisor for the bundled, pinned `cloudflared` binary.
// Facts that must stay true (docs/architecture.md boundary 2c, docs/flows.md section 11 and 11i):
//  - while disabled: no process, no listener, no outbound call (apply() does nothing but record the state);
//  - the config is written HERE, locally: exactly one ingress to the loopback origin (an `external` user-server instance, never the
//    admin app, never 8821, never tcp://) plus http_status:404, WARP routing off; a configuration pushed from the dashboard
//    ("Updated to new configuration" on stderr) is a kill switch: the process is killed and the setting switched off;
//  - cloudflared is started without a shell, with a scrubbed environment (HOME and PATH only), unprivileged (uid 65534 when we are
//    root, never a fallback to root), metrics on loopback only, no auto-update;
//  - the tunnel secret lives only in settings.tunnel (plain text like the other secrets; redacted in backups by its name) and in
//    two files of a 0700 run dir that exist only while the process runs; the one-shot API token of create() is never stored;
//  - output of the child is scrubbed and rate limited, and goes to the console only (never the events table).
// Not verified against the real cloudflared or Cloudflare; all tests use a fake binary and an injected fetch.

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { getSetting, setSetting } = require('./db');
const { cloudflare, AcmeError, ID, scrub } = require('./acme');
const tls = require('./tls');

const DEFAULT_BIN = '/usr/local/bin/cloudflared';
const NOBODY = 65534;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEYS = ['enabled', 'hostname', 'clearCredentials'];
const POLL_FIRST_MS = 5000;
const POLL_MS = 30000;
const KILL_MS = 5000;
const MAX_BACKOFF_MS = 15 * 60000;
const UP_RESET_MS = 10 * 60000;
const STUCK_MS = 15 * 60000;
const RATE_MS = 10000;
const LINE_MAX = 300;
const LINES_PER_MIN = 30;
const REMOTE_CONFIG = /Updated to new configuration/;

class TunnelError extends Error {
  constructor(code, status = 400, detail = '') { super(code); this.code = code; this.status = status; this.detail = detail; }
}
const MAP = { 'acme.cfAuth': 'tunnel.cfAuth', 'acme.zone': 'tunnel.zone', 'acme.dns': 'tunnel.cloudflare', 'acme.timeout': 'tunnel.timeout', 'acme.network': 'tunnel.network' };
const toTunnel = (e, secrets = []) => {
  if (e instanceof TunnelError) return e;
  let detail = e instanceof AcmeError ? String(e.detail || '') : '';
  for (const s of secrets) detail = scrub(detail, s);
  return new TunnelError(e instanceof AcmeError ? (MAP[e.code] || 'tunnel.network') : 'tunnel.network', 502, detail);
};

// One line of child output -> printable, secret free (exported for the test). `secrets`: values that must never appear.
function scrubLine(line, secrets = []) {
  let t = String(line).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ');
  for (const s of secrets) if (s) for (const v of [s, encodeURIComponent(s)]) t = t.split(v).join('***');
  t = t.replace(/eyJ[\w-]{20,}/g, '***').replace(/[A-Za-z0-9+/=_-]{40,}/g, '***');
  t = t.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<ip>');
  t = t.replace(/[0-9a-fA-F:.%\w]*:[0-9a-fA-F:.]*/g, (m) => { const core = m.replace(/[:.]+$/, ''); return core.length > 1 && net.isIP(core.split('%')[0]) === 6 ? `<ip>${m.slice(core.length)}` : m; });
  return t.slice(0, LINE_MAX);
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

function createTunnel({
  db, bin = DEFAULT_BIN, makeOrigin, adminOn = () => true, log = () => {}, onProblem = () => {},
  spawnImpl = spawn, execFileImpl = execFile, fetchImpl = fetch, now = Date.now,
  setTimer = setTimeout, clearTimer = clearTimeout, tmpRoot = os.tmpdir(), isRoot = () => typeof process.getuid === 'function' && process.getuid() === 0,
}) {
  const DEFAULTS = { enabled: false, hostname: '', accountTag: '', tunnelId: '', tunnelSecret: '' };
  const cfg = () => ({ ...DEFAULTS, ...(getSetting(db, 'tunnel', {}) || {}) });
  const store = (patch) => setSetting(db, 'tunnel', { ...cfg(), ...patch });
  const acme = () => getSetting(db, 'tls.acme', {}) || {};
  const hostOf = (c = cfg()) => String(c.hostname || acme().hostname || '').toLowerCase();
  const creds = (c = cfg()) => Boolean(c.accountTag && c.tunnelId && c.tunnelSecret && ID.test(c.accountTag) && UUID.test(c.tunnelId));

  let enabledFlag = cfg().enabled === true; // read by tunnelActive() on every request of 8820/8821: no DB read there
  let state = 'off';
  let reason = 'disabled';
  let since = now();
  let gen = 0; // bumped by every stop; a late event of an old child or timer is ignored
  let child = null;
  let origin = null;
  let runDir = null;
  let runningKey = null;
  let fails = 0;
  let startedAt = 0;
  let lastGood = 0;
  let connections = 0;
  let lastExit = null;
  let version = '';
  let restartTimer = null;
  let pollTimer = null;
  let problemFired = false;
  let loggedBinary = false;
  let dropped = 0;
  let minuteAt = 0;
  let minuteLines = 0;
  let busy = false;
  const last = { check: 0, create: 0 };
  let secrets = [];

  const timer = (fn, ms) => { const t = setTimer(fn, ms); if (t && typeof t.unref === 'function') t.unref(); return t; };
  const setState = (s, r = null) => { if (s !== state || r !== reason) since = now(); state = s; reason = r; checkProblem(); };

  // failing = enabled and (a reason is set, or 3+ failed starts, or 15 minutes without a connection)
  function failing() {
    if (!enabledFlag) return reason === 'remoteConfig'; // a dashboard push switched it off: stays an alert until the owner looks
    if (reason && reason !== 'disabled') return true;
    if (fails >= 3) return true;
    return state !== 'connected' && state !== 'off' && lastGood > 0 && now() - lastGood >= STUCK_MS;
  }
  function checkProblem() {
    const f = failing();
    if (f && !problemFired) { problemFired = true; try { onProblem(); } catch { /* an alert must not break the supervisor */ } }
    if (!f) problemFired = false;
  }

  // end the current run for a reason found outside the apply chain (poll, child error): serialised with apply()
  const endWith = (g, why) => { chain = chain.then(async () => { if (g !== gen) return; await stop(); refuse(why); }).catch(() => {}); };
  const code = (c, text, params, level = 'info') => log(text, level, { code: c, params });
  const refuse = (r) => {
    setState('refused', r);
    if (r !== 'binaryMissing' || !loggedBinary) { code('tunnel.refused', 'Cloudflare tunnel not started', { reason: r }, 'warn'); if (r === 'binaryMissing') loggedBinary = true; }
    return status();
  };

  // --- child output ---------------------------------------------------------------------------
  function onLine(raw, g) {
    if (g !== gen || !raw.trim()) return;
    if (REMOTE_CONFIG.test(raw)) { killSwitch(); return; }
    const t = now();
    if (t - minuteAt >= 60000) { minuteAt = t; minuteLines = 0; }
    if (minuteLines >= LINES_PER_MIN) { dropped += 1; return; }
    minuteLines += 1;
    log(`cloudflared: ${scrubLine(raw, secrets)}`, 'info'); // no ev: console only, never the events table
  }
  function pipe(stream, g) {
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i), g); buf = buf.slice(i + 1); }
      if (buf.length > 4096) { onLine(buf, g); buf = ''; }
    });
    stream.on('error', () => {});
  }

  // --- files ----------------------------------------------------------------------------------
  const cfgFile = () => path.join(runDir, 'config.yml');
  const credFile = () => path.join(runDir, 'credentials.json');
  const unlinkFiles = () => { if (runDir) for (const f of [cfgFile(), credFile()]) { try { fs.rmSync(f, { force: true }); } catch { /* gone */ } } };
  const removeDir = () => { if (runDir) { try { fs.rmSync(runDir, { recursive: true, force: true }); } catch { /* gone */ } runDir = null; } };
  function writeFiles(c, host, port) {
    const own = (f) => { if (isRoot()) fs.chownSync(f, NOBODY, NOBODY); };
    // ingress: exactly one loopback rule for the origin plus the catch-all 404. Never 8820/8821, never tcp://.
    const config = {
      tunnel: c.tunnelId, 'credentials-file': credFile(), 'no-autoupdate': true, loglevel: 'info', 'transport-loglevel': 'warn',
      'warp-routing': { enabled: false },
      originRequest: { connectTimeout: '5s', keepAliveTimeout: '4s', keepAliveConnections: 16 },
      ingress: [{ hostname: host, service: `http://127.0.0.1:${port}` }, { service: 'http_status:404' }],
    };
    fs.writeFileSync(cfgFile(), JSON.stringify(config, null, 1), { mode: 0o600 }); // JSON is valid YAML
    fs.writeFileSync(credFile(), JSON.stringify({ AccountTag: c.accountTag, TunnelSecret: c.tunnelSecret, TunnelID: c.tunnelId }), { mode: 0o600 });
    for (const f of [cfgFile(), credFile()]) { fs.chmodSync(f, 0o600); own(f); }
  }

  // --- process --------------------------------------------------------------------------------
  const originPort = () => origin.address().port;

  async function spawnChild(c, host) {
    const g = gen;
    const m = await freePort();
    if (g !== gen) return;
    writeFiles(c, host, originPort());
    const opts = { shell: false, stdio: ['ignore', 'pipe', 'pipe'], cwd: runDir, env: { HOME: runDir, PATH: '/usr/local/bin:/usr/bin:/bin' } };
    if (isRoot()) { opts.uid = NOBODY; opts.gid = NOBODY; } // unprivileged; if that fails the start fails (spawnFailed), never root
    let ch;
    try { ch = spawnImpl(bin, ['tunnel', '--config', cfgFile(), '--no-autoupdate', '--metrics', `127.0.0.1:${m}`, 'run'], opts); } catch { await stop(); refuse('spawnFailed'); return; }
    child = ch;
    ch.metrics = m;
    startedAt = now();
    if (!lastGood) lastGood = startedAt;
    connections = 0;
    setState('starting');
    code('tunnel.started', 'Cloudflare tunnel started', {});
    ch.on('error', () => { if (g === gen && child === ch) endWith(g, 'spawnFailed'); }); // never falls back to another user
    if (ch.stdout) pipe(ch.stdout, g);
    if (ch.stderr) pipe(ch.stderr, g);
    ch.on('exit', (exitCode, signal) => {
      if (g !== gen || child !== ch) return;
      child = null; unlinkFiles();
      lastExit = exitCode === null || exitCode === undefined ? String(signal || '') : exitCode;
      clearTimer(pollTimer);
      code('tunnel.exited', 'Cloudflare tunnel process exited', { code: lastExit }, 'warn');
      const delay = Math.min(MAX_BACKOFF_MS, 5000 * 2 ** fails);
      fails += 1;
      connections = 0;
      setState('backoff');
      restartTimer = timer(() => { chain = chain.then(() => respawn(g)).catch(() => {}); }, delay);
    });
    pollTimer = timer(() => poll(g), POLL_FIRST_MS);
  }

  async function respawn(g) {
    if (g !== gen) return;
    const c = cfg();
    const why = refusal(c);
    if (why) { await stop(); refuse(why); return; }
    await spawnChild(c, hostOf(c));
  }

  async function poll(g) {
    if (g !== gen || !child) return;
    const ch = child;
    if (!adminOn()) { endWith(g, 'adminPasswordOff'); return; } // the same tick that reads /ready ends a tunnel whose admin password went off
    let ok = false;
    let n = 0;
    try {
      const r = await fetchImpl(`http://127.0.0.1:${ch.metrics}/ready`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
      const j = r.status === 200 ? await r.json() : null;
      n = j && Number.isInteger(j.readyConnections) ? j.readyConnections : 0;
      ok = r.status === 200 && n > 0;
    } catch { ok = false; }
    if (g !== gen || child !== ch) return;
    connections = ok ? n : 0;
    if (ok) {
      lastGood = now();
      fails = 0;
      if (state !== 'connected') { setState('connected'); code('tunnel.connected', 'Cloudflare tunnel connected', {}); }
    } else {
      if (state !== 'connecting') setState('connecting'); else checkProblem();
      if (now() - startedAt >= UP_RESET_MS) fails = 0;
    }
    pollTimer = timer(() => poll(g), POLL_MS);
  }

  function killSwitch() {
    gen += 1;
    clearTimer(restartTimer); clearTimer(pollTimer);
    const c = child; child = null;
    if (c) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    unlinkFiles(); removeDir();
    closeOrigin();
    runningKey = null;
    try { store({ enabled: false }); } catch { /* read-only DB: the process is dead anyway */ }
    enabledFlag = false;
    setState('refused', 'remoteConfig'); // failing() is true for it: one onProblem()
    code('tunnel.remoteConfig', 'Cloudflare tunnel stopped: configuration changed at Cloudflare', {}, 'warn');
  }

  function closeOrigin() {
    const s = origin; origin = null;
    if (!s) return Promise.resolve();
    return new Promise((resolve) => { try { s.close(() => resolve()); if (s.closeAllConnections) s.closeAllConnections(); } catch { resolve(); } });
  }

  // SIGTERM, SIGKILL after 5 s, files removed, origin closed
  async function stop() {
    gen += 1;
    clearTimer(restartTimer); clearTimer(pollTimer);
    const c = child; child = null;
    if (c && c.exitCode === null && c.signalCode === null) {
      await new Promise((resolve) => {
        let done = false;
        let k = null;
        let h = null;
        const fin = () => { if (!done) { done = true; clearTimer(k); clearTimer(h); resolve(); } };
        c.once('exit', fin);
        try { c.kill('SIGTERM'); } catch { fin(); return; }
        k = timer(() => { try { c.kill('SIGKILL'); } catch { /* gone */ } }, KILL_MS);
        h = timer(fin, KILL_MS + 3000); // never hang on a process that cannot be killed
      });
    }
    unlinkFiles(); removeDir();
    if (c || origin) code('tunnel.stopped', 'Cloudflare tunnel stopped', {});
    await closeOrigin();
    runningKey = null;
    fails = 0; lastGood = 0; connections = 0;
    state = 'off'; reason = 'disabled'; since = now(); // the caller sets what follows (refused / starting / off)
  }

  // synchronous: for the SIGTERM / exit handler of the plugin. No waiting, no SIGTERM grace.
  function stopNow() {
    gen += 1;
    clearTimer(restartTimer); clearTimer(pollTimer);
    const c = child; child = null;
    if (c) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
    unlinkFiles(); removeDir();
    const s = origin; origin = null;
    if (s) { try { s.close(); if (s.closeAllConnections) s.closeAllConnections(); } catch { /* closing */ } }
  }

  // --- apply ----------------------------------------------------------------------------------
  function refusal(c) {
    if (!adminOn()) return 'adminPasswordOff';
    if (!hostOf(c)) return 'noHostname';
    if (!creds(c)) return 'noCredentials';
    try { fs.accessSync(bin, fs.constants.X_OK); } catch { return 'binaryMissing'; }
    return null;
  }

  let chain = Promise.resolve();
  const apply = () => { const r = chain.then(applyNow); chain = r.catch(() => {}); return r; };

  async function applyNow() {
    const c = cfg();
    enabledFlag = c.enabled === true;
    if (!enabledFlag) { await stop(); reason = 'disabled'; setState('off', 'disabled'); return status(); }
    const why = refusal(c);
    if (why) { await stop(); return refuse(why); }
    const host = hostOf(c);
    const key = JSON.stringify([host, c.tunnelId, c.accountTag, c.tunnelSecret]);
    if (runningKey === key && origin) return status();
    await stop();
    loggedBinary = false;
    secrets = [c.tunnelSecret];
    const o = makeOrigin();
    const ok = await new Promise((resolve) => { o.once('error', () => resolve(false)); o.listen(0, '127.0.0.1', () => resolve(true)); });
    if (!ok) { try { o.close(); } catch { /* never listened */ } return refuse('listenFailed'); }
    o.on('error', () => log('tunnel origin error', 'err'));
    origin = o;
    try {
      runDir = fs.mkdtempSync(path.join(tmpRoot, 'ac-tunnel-'));
      fs.chmodSync(runDir, 0o700);
      if (isRoot()) fs.chownSync(runDir, NOBODY, NOBODY);
    } catch { await stop(); return refuse('spawnFailed'); }
    runningKey = key;
    await spawnChild(c, host);
    return status();
  }

  function status() {
    return { state, reason, enabled: enabledFlag, hostname: hostOf(), connections, since, lastExit, fails, version, failing: failing(), dropped };
  }

  // --- settings, create, check ------------------------------------------------------------------
  function view() {
    const c = cfg();
    const a = acme();
    return {
      settings: { enabled: c.enabled === true, hostname: String(c.hostname || ''), hasCredentials: creds(c) },
      suggestedHostname: String(a.hostname || ''),
      hostname: hostOf(c),
      dns: creds(c) ? { name: hostOf(c), type: 'CNAME', target: `${c.tunnelId}.cfargotunnel.com`, proxied: true } : null,
      status: status(),
    };
  }

  const dyndnsClash = (c) => { const d = getSetting(db, 'dyndns', {}) || {}; const h = hostOf(c); return d.enabled === true && Boolean(h) && h === String(acme().hostname || '').toLowerCase(); };

  // body: { enabled?, hostname?, clearCredentials? }; peer: socket address of the admin request (the self-peer guard)
  async function save(body, { peer = '', selfPeer = () => false } = {}) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TunnelError('invalid body');
    const bad = (k) => new TunnelError(`invalid ${k}`);
    for (const k of Object.keys(body)) if (!KEYS.includes(k)) throw new TunnelError(`unknown setting ${k}`);
    const n = cfg();
    if ('enabled' in body) { if (typeof body.enabled !== 'boolean') throw bad('enabled'); n.enabled = body.enabled; }
    if ('clearCredentials' in body) {
      if (body.clearCredentials !== true) throw bad('clearCredentials');
      Object.assign(n, { accountTag: '', tunnelId: '', tunnelSecret: '', enabled: false });
    }
    if ('hostname' in body) {
      if (typeof body.hostname !== 'string') throw bad('hostname');
      const h = body.hostname.trim().toLowerCase();
      if (h) {
        let v;
        try { v = tls.validateNames([h]); } catch { throw bad('hostname'); }
        if (v.ips.length || v.hosts.length !== 1 || v.hosts[0] !== h) throw bad('hostname');
      }
      n.hostname = h;
    }
    if (n.enabled) {
      if (!adminOn()) throw new TunnelError('tunnel.adminPasswordOff', 409);
      if (!creds(n)) throw new TunnelError('tunnel.noCredentials', 409);
      if (!hostOf(n)) throw new TunnelError('tunnel.noHostname', 409);
      if (dyndnsClash(n)) throw new TunnelError('tunnel.dyndnsConflict', 409);
      if (selfPeer(peer)) throw new TunnelError('tunnel.selfPeer', 409);
    }
    setSetting(db, 'tunnel', n);
    await apply();
    return view();
  }

  async function guarded(kind, fn) {
    if (busy) throw new TunnelError('tunnel.busy', 409);
    const t = now();
    if (last[kind] && t - last[kind] < RATE_MS) throw new TunnelError('tunnel.rate', 429);
    last[kind] = t;
    busy = true;
    try { return await fn(); } finally { busy = false; }
  }

  // The account id comes from the zone of the host, read with the Cloudflare key of /tls (DNS read only).
  async function zoneOf(host, cf) {
    const zl = await cf.call('GET', '/zones?per_page=50');
    const z = (Array.isArray(zl.result) ? zl.result : []).filter((x) => x && typeof x.name === 'string' && (host === x.name || host.endsWith(`.${x.name}`))).sort((a, b) => b.name.length - a.name.length)[0];
    if (!z) throw new TunnelError('tunnel.zone', 409);
    if (!ID.test(String(z.id))) throw new TunnelError('tunnel.cloudflare', 502, 'unexpected zone id');
    return z;
  }

  // Creates the locally managed tunnel. The one-shot API token (Account, Cloudflare Tunnel, Edit) is used for exactly one POST and kept nowhere.
  const create = (body) => guarded('create', async () => {
    const tok = body && typeof body === 'object' && !Array.isArray(body) ? body.apiToken : undefined;
    if (typeof tok !== 'string' || !/^[A-Za-z0-9_-]{20,128}$/.test(tok)) throw new TunnelError('invalid apiToken');
    if (creds()) throw new TunnelError('tunnel.credentialsExist', 409);
    const host = hostOf();
    if (!host) throw new TunnelError('tunnel.noHostname', 409);
    const zoneKey = acme().cfApiToken;
    if (!zoneKey) throw new TunnelError('tunnel.noZoneKey', 409);
    const secret = crypto.randomBytes(32).toString('base64');
    try {
      const zone = await zoneOf(host, cloudflare({ fetchImpl, cfToken: zoneKey }));
      const acc = zone.account && zone.account.id;
      if (!ID.test(String(acc))) throw new TunnelError('tunnel.noAccount', 409);
      const j = await cloudflare({ fetchImpl, cfToken: tok }).call('POST', `/accounts/${acc}/cfd_tunnel`, { name: 'advanced-controller', config_src: 'local', tunnel_secret: secret });
      const id = j.result && j.result.id;
      if (typeof id !== 'string' || !UUID.test(id)) throw new TunnelError('tunnel.cloudflare', 502, 'unexpected tunnel id');
      store({ accountTag: acc, tunnelId: id, tunnelSecret: secret, enabled: false });
    } catch (e) { throw toTunnel(e, [tok, secret, zoneKey]); }
    code('tunnel.created', 'Cloudflare tunnel created', {});
    return view();
  });

  // Dry check: the binary answers --version, settings are complete, the DNS record is read (GET only). Never starts the tunnel.
  const check = () => guarded('check', async () => {
    const c = cfg();
    const out = { binary: false, version: '', problems: [], dns: null };
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      const txt = await new Promise((resolve, reject) => execFileImpl(bin, ['--version'], { timeout: 5000, env: { PATH: '/usr/local/bin:/usr/bin:/bin' } }, (err, so) => (err ? reject(err) : resolve(String(so || '')))));
      const m = /version\s+(\S+)/i.exec(txt);
      version = m ? m[1].slice(0, 40) : '';
      out.binary = true;
      out.version = version;
    } catch { out.problems.push('binaryMissing'); }
    if (!adminOn()) out.problems.push('adminPasswordOff');
    const host = hostOf(c);
    if (!host) out.problems.push('noHostname');
    if (!creds(c)) out.problems.push('noCredentials');
    if (dyndnsClash(c)) out.problems.push('dyndnsConflict');
    if (host && creds(c)) {
      const zoneKey = acme().cfApiToken;
      if (!zoneKey) out.dns = 'noZoneKey';
      else {
        try {
          const cf = cloudflare({ fetchImpl, cfToken: zoneKey });
          const z = await zoneOf(host, cf);
          const j = await cf.call('GET', `/zones/${z.id}/dns_records?name=${encodeURIComponent(host)}&per_page=10`);
          const recs = (Array.isArray(j.result) ? j.result : []).filter((r) => r && r.name === host);
          const want = `${c.tunnelId}.cfargotunnel.com`;
          if (!recs.length) out.dns = 'dnsMissing';
          else if (recs.length > 1) out.dns = 'dnsMultiple';
          else if (recs[0].type !== 'CNAME' || String(recs[0].content).toLowerCase() !== want) out.dns = 'dnsWrong';
          else out.dns = recs[0].proxied === true ? 'dnsOk' : 'dnsNotProxied';
        } catch (e) { out.dns = toTunnel(e, [zoneKey]).code; }
      }
    }
    out.ok = out.problems.length === 0 && out.dns === 'dnsOk';
    return out;
  });

  return { apply, stop, stopNow, status, view, hostname: () => hostOf(), save, create, check, active: () => enabledFlag, flags: () => ({ failing: failing() }) };
}

module.exports = { createTunnel, TunnelError, scrubLine, UUID, DEFAULT_BIN };
