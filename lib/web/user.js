'use strict';

const http = require('http');
const https = require('https');
const net = require('net');
const { readBody, hostAllowed, selfPeer, viaProxy } = require('./admin');
const { createUserApi } = require('./userApi');
const { canSee, tileState } = require('../panels/model');
const i18n = require('../core/i18n');
const { createClimateApp } = require('../climate/app');
const { loadApp, serveApp, secureHeaders } = require('./appStatic');
const fs = require('fs');
const path = require('path');
const nodeTls = require('tls');
const { dnsNamesOf } = require('../core/passkeys');
const { privateIPv4, reloadInto } = require('../core/tls');
const { load: loadExternal } = require('../core/extGuard');
const crypto = require('crypto');
const { USER_CSS } = require('../dashboards/routes');

// The read-only dashboard of the LAN port: its scripts are the admin page's own modules (one copy), served under /dashboard/ and, for
// their absolute imports, /app/. Only exact names, only to the local network (see `local` in handle).
function dashboardFiles(appFiles) {
  const own = loadApp(path.join(__dirname, 'admin-static')).files;
  const files = new Map(['dashboards.mjs', 'dashboards-model.mjs', 'ui.mjs', 'compass.mjs'].map((n) => [`/dashboard/${n}`, own.get(`/${n}`)]));
  for (const n of ['icons.mjs', 'i18n.mjs', 'i18n-de.mjs', 'i18n-en.mjs']) files.set(`/app/${n}`, appFiles.get(`/${n}`));
  const mine = loadApp(path.join(__dirname, 'dashboard')).files;
  files.set('/dashboard/theme.js', mine.get('/theme.js'));
  const body = Buffer.concat([appFiles.get('/app.css').body, Buffer.from(USER_CSS), mine.get('/glass.css').body]); // order matters: overlay last
  files.set('/dashboard/style.css', { body, type: 'text/css; charset=utf-8', etag: `"${crypto.createHash('sha256').update(body).digest('hex').slice(0, 20)}"` });
  return files;
}

// Server-sent events for the user port: each client is {res, user, tokenId}; a tile event is computed once
// and written only to clients whose role can see that tile.
const MAX_CLIENTS = 50;          // SSE connections on the user port (a household, not a public site)
const MAX_BUFFERED = 1024 * 1024; // unread bytes after which a client is dropped
function createHub({ appVersion = '', users, panels, registry, variables, ruleStore, bus, log, energy, energyThrottleMs = 10000, climate, alerts, climateThrottleMs = 2000, maxClients = MAX_CLIENTS, now = Date.now, adminOn = null, pingMs = 25000 }) {
  const capp = climate ? createClimateApp(climate) : null;
  const clients = new Set();
  const deps = { registry, variables, ruleStore };
  const write = (c, event, data) => {
    if (c.res.writableLength > MAX_BUFFERED) { clients.delete(c); c.res.destroy(); return; }
    c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const guard = (fn) => (...a) => { try { fn(...a); } catch (err) { log(`user events failed: ${err.message}`, 'err'); } };

  const emitTiles = (found) => {
    if (!clients.size) return;
    const done = new Set();
    for (const { tile } of found) {
      if (done.has(tile.id)) continue;
      done.add(tile.id);
      const byLang = new Map(); // one computation per language in use, not per client
      for (const c of clients) {
        if (!canSee(c.user.role, tile.visibleTo)) continue;
        const lang = i18n.langFor(c.user);
        if (!byLang.has(lang)) byLang.set(lang, tileState(tile, deps, lang));
        write(c, 'tile', byLang.get(lang));
      }
    }
  };
  // energy: the full payload, at most once per throttle window (leading, then one trailing), to allowed roles only
  let energyAt = 0;
  let energyTimer = null;
  const emitEnergy = () => {
    energyAt = Date.now();
    energyTimer = null;
    const mine = [...clients].filter((c) => energy.allowed(c.user.role));
    if (!mine.length) return;
    const payload = energy.payload();
    for (const c of mine) write(c, 'energy', payload);
  };
  const energyChanged = (id) => {
    if (!energy || !clients.size || energyTimer || !energy.ids().has(id)) return;
    const wait = energyAt + energyThrottleMs - Date.now();
    if (wait <= 0) emitEnergy(); else { energyTimer = setTimeout(guard(emitEnergy), wait); energyTimer.unref(); }
  };
  // climate: per client (role and scope shape the payload), same leading + trailing throttle, allowed roles only
  let climateAt = 0;
  let climateTimer = null;
  const emitClimate = () => {
    climateAt = Date.now();
    climateTimer = null;
    for (const c of clients) if (capp.allowed(c.user.role)) write(c, 'climate', capp.payload(c.user.role, c.scopes, i18n.langFor(c.user)));
  };
  const climateChanged = () => {
    if (!capp || !clients.size || climateTimer) return;
    const wait = climateAt + climateThrottleMs - Date.now();
    if (wait <= 0) emitClimate(); else { climateTimer = setTimeout(guard(emitClimate), wait); climateTimer.unref(); }
  };
  const on = {
    'climate.changed': guard(climateChanged),
    'alerts.changed': guard(() => { if (alerts) for (const c of clients) if (c.user.role !== 'guest') write(c, 'alerts', {}); }), // payload-free: the app re-reads its own role's list
    'state.changed': guard((s) => { emitTiles(panels.tilesFor(s.entityId)); energyChanged(s.entityId); }),
    'variable.changed': guard((v) => emitTiles(panels.tilesFor(`var:${v.id}`))),
    'rule.logged': guard((e) => { if (e.verdict === 'fired' && e.ruleId) emitTiles(panels.tilesFor(`rule:${e.ruleId}`)); }),
    'rule.changed': guard((e) => emitTiles(panels.tilesFor(`rule:${e.id}`))),
    'panels.changed': guard((e) => { for (const c of clients) write(c, 'model', { version: e.version }); }),
    'messages.changed': guard((e) => { for (const c of clients) if (c.user.id === e.userId && c.scopes.includes('account')) write(c, 'messages', {}); }), // payload-free: the app re-reads its own list
    'user.changed': guard((e) => { for (const c of clients) if (c.user.id === e.userId) { clients.delete(c); c.res.end(); } }), // role changed: reconnect with the new one
    'user.revoked': guard((e) => { for (const c of clients) if (c.tokenId === e.tokenId) { clients.delete(c); c.res.end(); } }),
  };
  for (const [k, f] of Object.entries(on)) bus.on(k, f);

  // A stream outlives neither its session (expiry passed) nor, on the external port, the admin password (off = port closed). -> true when it was ended
  const expired = (c) => {
    if (!((c.expiresAt && now() >= c.expiresAt) || (adminOn && !adminOn()))) return false;
    clients.delete(c);
    c.res.end();
    return true;
  };

  return {
    sweep() { for (const c of [...clients]) expired(c); }, // the 25 s ping does this per client; exposed for tests
    connect(req, res, auth) {
      if (clients.size >= maxClients) {
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Retry-After': '30' });
        res.end(JSON.stringify({ error: 'too many live connections' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write('retry: 3000\n');
      const c = { res, user: auth.user, tokenId: auth.tokenId, scopes: auth.scopes, expiresAt: auth.expiresAt || null };
      const seen = new Set();
      const tiles = [];
      const lang = i18n.langFor(c.user);
      for (const p of panels.published()) {
        for (const t of [...p.values, ...p.tiles]) {
          if (t.link.type === 'spacer' || seen.has(t.id) || !canSee(c.user.role, t.visibleTo)) continue;
          seen.add(t.id);
          tiles.push(tileState(t, deps, lang));
        }
      }
      write(c, 'snapshot', { version: panels.version(), app: appVersion, tiles });
      clients.add(c);
      const ping = setInterval(() => { if (!expired(c)) res.write(': ping\n\n'); }, pingMs); // the same tick ends streams whose session ran out
      ping.unref();
      req.on('close', () => { clearInterval(ping); clients.delete(c); });
    },
    close() {
      for (const [k, f] of Object.entries(on)) bus.off(k, f);
      clearTimeout(energyTimer);
      clearTimeout(climateTimer);
      for (const c of clients) c.res.end();
      clients.clear();
    },
  };
}

// May this peer use the LAN port? Loopback, RFC1918, link-local (169.254/16, fe80::/10), CGNAT/VPN (100.64/10), ULA (fc00::/7).
function isLanAddress(addr) {
  const a = String(addr || '').replace(/^::ffff:/i, '').toLowerCase();
  if (a === '::1' || /^127\./.test(a)) return true;
  if (a.includes(':')) return /^(fe[89ab][0-9a-f]:|f[cd][0-9a-f]{2}:)/.test(a);
  if (privateIPv4(a) === true || /^169\.254\./.test(a)) return true;
  const m = /^100\.(\d{1,3})\./.exec(a);
  return Boolean(m) && Number(m[1]) >= 64 && Number(m[1]) <= 127 && privateIPv4(a) !== null;
}

// Client address on the tunnel origin. Only a loopback peer (cloudflared) is believed, and only a single, well-formed
// cf-connecting-ip; anything else is 'unknown' (one shared bucket, never a trusted-looking value). Used by the tunnel instance ONLY:
// the LAN port and the direct external port never read it, X-Forwarded-*, True-Client-IP and CF-IPCountry are ignored everywhere.
const isLoopback = (addr) => { const a = String(addr || '').replace(/^::ffff:/i, ''); return a === '::1' || /^127\./.test(a); };
function cfClientIp(req) {
  const peer = req.socket && req.socket.remoteAddress;
  if (!isLoopback(peer)) return peer || 'unknown';
  const h = req.headers['cf-connecting-ip']; // duplicate headers arrive joined with ', ' and fail isIP
  if (typeof h !== 'string' || h.length > 45) return 'unknown';
  const v = h.trim();
  return net.isIP(v) ? v : 'unknown';
}

// Host header of the external port: exactly one of the certificate's DNS names (or the Let's Encrypt name). IP literals,
// localhost, *.local and a missing Host never match.
function extHostOk(host, names) {
  if (!host || host.startsWith('[')) return false;
  const n = host.replace(/:\d+$/, '').toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(n) || n === 'localhost' || n.endsWith('.local')) return false;
  return names.some((x) => String(x).toLowerCase() === n);
}

// Only /health, the static app files (exact names, lib/web/app), /api/v1/app/* and, for the local network on the LAN port, the read-only /dashboard exist on this port.
function createUserServer(deps = {}) {
  const { users, tls, log = () => {}, extraHosts = () => [], external: ext = null, tunnelActive = () => false } = deps;
  // Host check (DNS rebinding): like the admin port, plus USER_ALLOWED_HOSTS
  const hostOk = (req) => hostAllowed(req.headers.host, 'USER_ALLOWED_HOSTS', extraHosts()); // + the Let's Encrypt name of /tls
  const misdirected = (res) => { res.writeHead(421, { 'Content-Type': 'text/plain' }); res.end('Misdirected Request'); };
  const { files, version } = loadApp();
  if (!users) {
    return http.createServer((req, res) => { // no stack wired (unit use): health + app files only
      secureHeaders(res);
      if (!hostOk(req)) { misdirected(res); return; }
      const url = (req.url || '/').split('?')[0];
      if (url === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
      if (serveApp(files, req, res, url)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });
  }
  const hub = createHub({ ...deps, appVersion: version, log, ...(ext ? { maxClients: 20, adminOn: ext.adminOn } : {}) });
  const api = createUserApi({ ...deps, hub });
  const dash = !ext && deps.dashboards ? dashboardFiles(files) : null; // never on the external port or the tunnel origin

  async function handle(req, res) {
    secureHeaders(res);
    if (ext && ext.tunnel && !isLoopback(req.socket && req.socket.remoteAddress)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('Forbidden'); return; } // tunnel origin: cloudflared on this machine only
    if (ext) {
      // external port: only the certificate's own names, no proxy headers trusted, off while the admin password is off
      const cfg = ext.settings();
      if (cfg.hsts) res.setHeader('Strict-Transport-Security', 'max-age=15552000'); // no includeSubDomains
      if (!extHostOk(req.headers.host, ext.names())) { misdirected(res); return; }
      if (!ext.adminOn()) { res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '60' }); res.end('Unavailable'); return; }
    } else {
      // LAN port: never serves a request that carries edge headers (it came through a proxy or the tunnel), nor, while the tunnel is on, this machine itself (GET /health excepted)
      if (req.headers['cf-connecting-ip'] !== undefined || req.headers['cf-ray'] !== undefined || (tunnelActive() && !(req.method === 'GET' && (req.url || '').split('?')[0] === '/health') && selfPeer(req.socket && req.socket.remoteAddress))) { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('Forbidden'); return; }
      // LAN port: answers only LAN, loopback and VPN peers (setting internalLanOnly, default on)
      if (loadExternal(users.db).internalLanOnly && !isLanAddress(req.socket && req.socket.remoteAddress)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('Forbidden'); return; }
      if (!hostOk(req)) { misdirected(res); return; }
    }
    const url = (req.url || '/').split('?')[0];
    // dashboards: the home network only, whatever internalLanOnly says, and never through a proxy
    const local = Boolean(dash) && !viaProxy(req) && isLanAddress(req.socket && req.socket.remoteAddress);
    if (!url.startsWith('/api/v1/app/')) {
      if (local && url === '/dashboard' && req.method === 'GET') { await api(req, res, { url: '/api/v1/app/dash/page', rawBody: '', local }); return; }
      if (local && serveApp(dash, req, res, url)) return;
      if (req.method === 'GET' && url === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
      if (serveApp(files, req, res, url)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    let rawBody = '';
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try { rawBody = (await readBody(req)).toString('utf8'); } catch {
        res.writeHead(413, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(JSON.stringify({ error: 'request too large' }));
        return;
      }
      // a non-simple content type forces a CORS preflight, and this server never answers one
      // Shortcuts posts without a body or content type. Only the two bearer-only routes are exempt (cookies never pass them).
      const bare = rawBody === '' && (url.startsWith('/api/v1/app/webhook/') || /^\/api\/v1\/app\/scenes\/[^/]+\/run$/.test(url));
      if (!bare && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
        res.writeHead(415, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Content-Type must be application/json' }));
        return;
      }
    }
    await api(req, res, { url, rawBody, local });
  }

  const listener = (req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ error: 'internal error' })); }
      else res.end();
      log(`user request failed: ${err.message}`, 'err');
    });
  };
  // external: HTTPS only (index.js never passes a missing certificate), TLS 1.2+, short timeouts, few connections.
  // The tunnel origin is the one plain-HTTP external server: loopback peers only (checked above), Cloudflare terminates TLS.
  const server = ext && ext.tunnel ? http.createServer(listener) : ext ? https.createServer({ ...tls, minVersion: 'TLSv1.2', handshakeTimeout: 10000 }, listener) : tls ? https.createServer(tls, listener) : http.createServer(listener);
  if (ext) Object.assign(server, { headersTimeout: 10000, requestTimeout: 15000, keepAliveTimeout: 5000, maxConnections: 64 });
  server.on('close', () => hub.close());
  return server;
}

// The external listener: off by default, never plain HTTP. apply() decides from the settings, the certificate in tlsDir
// and the admin password; when it cannot start it records why in status() and stays closed.
function createExternalListener({ makeServer, tlsDir, auth, getSettings, reservedPorts = [], log = () => {} }) {
  let server = null;
  let state = { running: false, reason: 'disabled', port: null };
  const read = () => ({ cert: fs.readFileSync(path.join(tlsDir, 'user-cert.pem')), key: fs.readFileSync(path.join(tlsDir, 'user-key.pem')) });
  const refuse = (reason, port) => { state = { running: false, reason, port }; log(`external port: not started (${reason})`, 'warn', { code: 'external.refused', params: { reason } }); return state; };

  async function stop() {
    const s = server;
    server = null;
    state = { ...state, running: false };
    if (!s) return;
    await new Promise((resolve) => { s.close(() => resolve()); s.closeAllConnections(); });
  }

  // One apply at a time (settings saves can overlap), and a no-op when what the server was started with is unchanged:
  // tweaking ban limits must not drop open connections. Limits are read live by the running server (ext.settings()).
  let chain = Promise.resolve();
  let runningKey = null;
  const apply = () => { const r = chain.then(applyNow); chain = r.catch(() => {}); return r; };

  async function applyNow() {
    const cfg = getSettings();
    let pair = null;
    if (server && cfg.enabled && auth.isOn()) {
      try { pair = read(); } catch { pair = null; }
      if (pair && runningKey === JSON.stringify([cfg.port, pair.cert.toString(), pair.key.toString()])) return { ...state };
    }
    await stop();
    runningKey = null;
    state = { running: false, reason: 'disabled', port: cfg.port };
    if (!cfg.enabled) return state;
    if (!Number.isInteger(cfg.port) || cfg.port < 9002 || cfg.port > 9999 || reservedPorts.includes(cfg.port)) return refuse('badPort', cfg.port);
    if (!auth.isOn()) return refuse('adminPasswordOff', cfg.port);
    try { pair = read(); nodeTls.createSecureContext(pair); } catch { return refuse('noCert', cfg.port); }
    if (!dnsNamesOf(pair.cert).length) return refuse('noName', cfg.port);
    const s = makeServer(pair);
    const ok = await new Promise((resolve) => {
      s.once('error', () => resolve(false));
      s.listen(cfg.port, '0.0.0.0', () => resolve(true));
    });
    if (!ok) { try { s.close(); } catch { /* never listened */ } return refuse('listenFailed', cfg.port); }
    s.on('error', () => log('external server error', 'err'));
    server = s;
    runningKey = JSON.stringify([cfg.port, pair.cert.toString(), pair.key.toString()]); // names come from the certificate
    state = { running: true, reason: null, port: cfg.port };
    log(`external server listening on port ${cfg.port}`, 'info', { code: 'external.listening', params: { port: cfg.port } });
    return state;
  }

  return {
    apply, stop,
    status: () => ({ ...state }),
    // new certificate into the running server; the old one keeps serving when the pair is unusable
    reload() {
      if (!server) return false;
      try { reloadInto(server, tlsDir); const p = read(); runningKey = JSON.stringify([state.port, p.cert.toString(), p.key.toString()]); return true; } catch { return false; }
    },
  };
}

module.exports = { createUserServer, createHub, createExternalListener, isLanAddress, extHostOk, cfClientIp, isLoopback };
