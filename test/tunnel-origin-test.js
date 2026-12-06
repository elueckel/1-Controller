'use strict';
// Tunnel origin (batch 1): the client address behind the Cloudflare edge is trusted ONLY on the tunnel instance and only from a
// loopback peer; ban keys (IPv6 /64), Host check, cookies/HSTS, passkey context, LAN-port edge-header refusal and the self-peer
// layer on 8820/8821. Fake everything, loopback only, no cloudflared, no Cloudflare. Hostname is a placeholder.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer, cfClientIp } = require('../lib/web/user');
const { createAdminServer, selfPeer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createExternalRoutes } = require('../lib/web/externalRoutes');
const { ExtGuard, keyOf, load: loadExternal } = require('../lib/core/extGuard');

const HOST = 'ext.example.test';
const PASSWORD = 'Correct-Horse-Battery-9';
const realLog = console.log;
console.log = () => {}; // AC-AUTH lines

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-tunnel-origin-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem'), '-days', '2', '-subj', '/CN=test', '-addext', `subjectAltName=DNS:${HOST}`], { stdio: 'ignore' });
  const pair = { cert: fs.readFileSync(path.join(tmp, 'c.pem')), key: fs.readFileSync(path.join(tmp, 'k.pem')) };

  // --- pure helpers ---------------------------------------------------------------------------
  assert.strictEqual(keyOf('203.0.113.7'), '203.0.113.7');
  assert.strictEqual(keyOf('::ffff:203.0.113.7'), '203.0.113.7');
  assert.strictEqual(keyOf('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:db8:1:2::');
  assert.strictEqual(keyOf('2001:DB8:1:2::9'), '2001:db8:1:2::');
  assert.strictEqual(keyOf('2001:db8::1'), '2001:db8:0:0::');
  assert.strictEqual(keyOf('fe80::1%eth0'), 'fe80:0:0:0::');
  assert.strictEqual(keyOf('2001:db8:1:2::'), '2001:db8:1:2::', 'idempotent');
  assert.strictEqual(keyOf('unknown'), 'unknown');
  assert.strictEqual(keyOf('*'), '*');
  const peer = (addr, h = {}) => ({ socket: { remoteAddress: addr }, headers: h });
  assert.strictEqual(cfClientIp(peer('127.0.0.1', { 'cf-connecting-ip': '203.0.113.7' })), '203.0.113.7');
  assert.strictEqual(cfClientIp(peer('::ffff:127.0.0.1', { 'cf-connecting-ip': ' 2001:db8::5 ' })), '2001:db8::5');
  for (const bad of [undefined, '', 'nope', '203.0.113.7, 198.51.100.1', '1'.repeat(46), '203.0.113.7:80', '<script>', ['203.0.113.7']]) assert.strictEqual(cfClientIp(peer('127.0.0.1', bad === undefined ? {} : { 'cf-connecting-ip': bad })), 'unknown', String(bad));
  assert.strictEqual(cfClientIp(peer('192.0.2.5', { 'cf-connecting-ip': '203.0.113.7' })), '192.0.2.5', 'a non-loopback peer never gets the header read');
  assert.strictEqual(selfPeer('127.0.0.1') && selfPeer('::1') && selfPeer('::ffff:127.0.0.1'), true);
  assert.strictEqual(selfPeer('192.0.2.5'), false);
  const own = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  if (own) assert.strictEqual(selfPeer(own.address, Date.now() + 120000), true, 'an own interface address');

  // --- world ----------------------------------------------------------------------------------
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const ruleStore = new RuleStore({ db, bus });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, sleep: async () => {} });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '482915' });
  users.setPassword(anna.id, PASSWORD);
  setSetting(db, 'external', { maxFails: 5 });
  let adminOn = true;
  let active = false;
  const guard = new ExtGuard({ db });
  const deps = { users, panels, registry, variables, ruleStore, arbiter, runtime, bus, log: () => {}, adminPort: 0, version: 'test' };
  const base = { settings: () => loadExternal(db), guard, adminOn: () => adminOn };
  const tunnelSrv = createUserServer({ ...deps, tunnelActive: () => active, external: { ...base, tunnel: true, port: 443, clientIp: cfClientIp, names: () => [HOST] } });
  const directSrv = createUserServer({ ...deps, tls: pair, external: { ...base, names: () => [HOST] } }); // the 9821 style instance
  const lanSrv = createUserServer({ ...deps, tunnelActive: () => active });
  const adminSrv = createAdminServer({ db, registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, tunnelActive: () => active });
  const servers = [tunnelSrv, directSrv, lanSrv, adminSrv];
  for (const s of servers) await new Promise((r) => s.listen(0, '127.0.0.1', r));

  const call = (srv, method, p, { host = HOST, headers = {}, body, tlsOn = false } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = (tlsOn ? https : http).request({ host: '127.0.0.1', port: srv.address().port, method, path: p, agent: false, rejectUnauthorized: false, servername: HOST,
      headers: { Host: host, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, headers: res.headers, body: b }); });
    });
    r.on('error', reject);
    r.end(payload);
  });
  const A = '/api/v1/app';
  let badN = 0; // a fresh unknown name per call: the per-account wait must not interfere
  const bad = (ip, srv = tunnelSrv, extra = {}) => call(srv, 'POST', `${A}/login/password`, { tlsOn: srv === directSrv, headers: ip ? { 'cf-connecting-ip': ip, ...extra } : extra, body: { name: `Nobody-${badN++}`, password: 'wrong-password' } });
  const rows = (ip) => db.prepare('SELECT ip, port, event, reason FROM auth_log WHERE ip = ? ORDER BY id').all(ip);

  // --- Host, HSTS, non-loopback peer -----------------------------------------------------------
  const h = await call(tunnelSrv, 'GET', '/health');
  assert.strictEqual(h.status, 200);
  assert.ok(h.headers['strict-transport-security'], 'HSTS still sent');
  for (const bh of ['127.0.0.1', 'localhost', 'box.local', 'evil.example.test', `${HOST}.evil.test`]) assert.strictEqual((await call(tunnelSrv, 'GET', '/health', { host: bh })).status, 421, bh);
  assert.strictEqual((await call(tunnelSrv, 'GET', '/health', { host: `${HOST}:443` })).status, 200, 'port-less match');
  const emit = (srv, addr, headers = {}, url = '/health') => {
    const res = { status: 0, setHeader() {}, getHeader() {}, writeHead(s) { this.status = s; }, write() {}, end() {}, headersSent: false };
    srv.emit('request', { method: 'GET', url, headers: { host: HOST, ...headers }, socket: { remoteAddress: addr }, on() {} }, res);
    return res;
  };
  assert.strictEqual(emit(tunnelSrv, '192.0.2.5', { 'cf-connecting-ip': '203.0.113.7' }).status, 403, 'non-loopback peer on the tunnel origin');
  assert.strictEqual(emit(tunnelSrv, '::ffff:192.0.2.5').status, 403);
  assert.strictEqual((await call(tunnelSrv, 'GET', '/api/v1/settings/external')).status, 404, 'no admin route on the origin');
  adminOn = false;
  assert.strictEqual((await call(tunnelSrv, 'GET', '/health')).status, 503, 'admin password off: closed');
  adminOn = true;

  // --- trusted client address: ban per Cloudflare client ----------------------------------------
  for (let i = 0; i < 5; i += 1) assert.strictEqual((await bad('203.0.113.7')).status, 401);
  const r7 = rows('203.0.113.7');
  assert.ok(r7.length >= 6 && r7.every((x) => x.port === 443), 'auth_log carries the CF address and port 443');
  assert.ok(r7.some((x) => x.event === 'ban'));
  assert.strictEqual((await bad('203.0.113.7')).status, 429, 'banned client');
  assert.strictEqual((await bad('203.0.113.8')).status, 401, 'another client is not hit by that ban');
  assert.strictEqual(rows('127.0.0.1').length, 0, 'the loopback peer is never the key while the header is valid');

  // malformed / duplicate / over-long: one shared bucket 'unknown'
  for (const v of ['garbage', '1'.repeat(46), ['203.0.113.1', '203.0.113.2']]) assert.strictEqual((await bad(null, tunnelSrv, { 'cf-connecting-ip': v })).status, 401);
  assert.strictEqual((await bad(null)).status, 401);
  assert.ok(rows('unknown').length >= 4 && rows('unknown').every((x) => x.port === 443));
  assert.strictEqual(rows('garbage').length, 0);

  // --- IPv6: /64 shares the ban, unban by key through the route ----------------------------------
  for (let i = 0; i < 5; i += 1) await bad(`2001:db8:1:2:aaaa::${i + 1}`);
  assert.ok(rows('2001:db8:1:2::').some((x) => x.event === 'ban'), 'the key is the /64');
  assert.strictEqual((await bad('2001:db8:1:2:bbbb::99')).status, 429, 'another address of the same /64 is banned');
  assert.strictEqual((await bad('2001:db8:1:3::1')).status, 401, 'the next /64 is not');
  const routes = createExternalRoutes({ db, guard, listener: { status: () => ({}), apply: async () => ({}) }, auth: { isOn: () => true } });
  let out;
  const json = (o, s = 200) => { out = { o, s }; };
  await routes({ method: 'POST', socket: {}, headers: {} }, {}, { url: '/api/v1/external/bans/clear', params: new URLSearchParams(), rawBody: JSON.stringify({ ip: '2001:db8:1:2::' }), json });
  assert.deepStrictEqual(out, { o: { cleared: 1 }, s: 200 });
  assert.strictEqual((await bad('2001:db8:1:2:cccc::1')).status, 401, 'lifted');
  assert.strictEqual(guard.unban('2001:db8:1:3:ffff::7'), false, 'unban accepts any address of a /64 (a ban existed only for the key)');

  // --- cookies, passkey context --------------------------------------------------------------
  const ok = await call(tunnelSrv, 'POST', `${A}/login/password`, { headers: { 'cf-connecting-ip': '198.51.100.20' }, body: { name: 'Anna', password: PASSWORD } });
  assert.strictEqual(ok.status, 200);
  const cookies = ok.headers['set-cookie'];
  assert.ok(cookies.some((c) => c.startsWith('__Host-ac_ext=') && /Secure/.test(c)) && cookies.some((c) => c.startsWith('__Secure-ac_dev=')), 'cookies as on the direct port (the browser sees HTTPS)');
  assert.ok(rows('198.51.100.20').some((x) => x.event === 'login' && x.port === 443));
  const sess = cookies.find((c) => c.startsWith('__Host-ac_ext=')).split(';')[0];
  const pk = await call(tunnelSrv, 'GET', `${A}/passkeys`, { headers: { cookie: sess } });
  assert.strictEqual(pk.status, 200);
  assert.strictEqual(pk.body.available, true, 'passkeys: an https origin although the origin server is plain HTTP');

  // --- the 9821 style instance never reads the edge header ---------------------------------------
  const before = rows('198.51.100.9').length;
  assert.strictEqual((await bad('198.51.100.9', directSrv)).status, 401);
  assert.strictEqual(rows('198.51.100.9').length, before, 'cf-connecting-ip ignored on the direct port');
  const direct = db.prepare("SELECT ip, port FROM auth_log WHERE ip = '127.0.0.1' ORDER BY id DESC LIMIT 1").get();
  assert.ok(direct && direct.port !== 443, 'keyed by the socket address, port from the setting');

  // --- LAN port: edge headers are refused, other headers are not trusted nor refused --------------
  const lan = (headers, p = '/health') => call(lanSrv, 'GET', p, { host: '127.0.0.1', headers });
  assert.strictEqual((await lan({})).status, 200);
  assert.strictEqual((await lan({ 'cf-connecting-ip': '203.0.113.7' })).status, 403);
  assert.strictEqual((await lan({ 'cf-ray': 'abc-FRA' })).status, 403);
  assert.strictEqual((await lan({ 'cf-connecting-ip': '203.0.113.7' }, '/api/v1/app/login-options')).status, 403);
  assert.strictEqual((await lan({ 'x-forwarded-for': '203.0.113.7' })).status, 200, 'x-forwarded-for is not an edge marker (the admin port handles proxies)');

  // --- self-peer layer: only while the tunnel is active --------------------------------------------
  for (const [name, srv, p] of [['user', lanSrv, '/'], ['admin', adminSrv, '/api/v1/status']]) {
    active = false;
    assert.notStrictEqual((await call(srv, 'GET', p, { host: '127.0.0.1' })).status, 403, `${name}: tunnel off, loopback served`);
    active = true;
    assert.strictEqual((await call(srv, 'GET', p, { host: '127.0.0.1' })).status, 403, `${name}: tunnel on, own machine refused`);
    assert.strictEqual((await call(srv, 'GET', '/health', { host: '127.0.0.1' })).status, 200, `${name}: /health stays`);
    assert.strictEqual((await call(srv, 'POST', p, { host: '127.0.0.1', body: {} })).status, 403, `${name}: also writes`);
  }
  active = true;
  assert.strictEqual(emit(lanSrv, '192.168.1.20', {}, '/').status !== 403, true, 'a real LAN peer is not a self peer');
  assert.strictEqual(emit(tunnelSrv, '127.0.0.1', { 'cf-connecting-ip': '203.0.113.50' }).status !== 403, true, 'the tunnel origin itself still answers loopback');
  active = false;

  for (const s of servers) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log = realLog;
  console.log('tunnel-origin: ok');
})().catch((e) => { console.log = realLog; console.error(e); process.exit(1); });
