'use strict';
// Let's Encrypt (ACME DNS-01 + Cloudflare): fake ACME server and fake Cloudflare in this process behind an injected
// fetchImpl. Nothing here ever talks to the network; the CA is a throwaway one made with the host's openssl.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createUserServer } = require('../lib/web/user');
const tls = require('../lib/core/tls');
const acme = require('../lib/core/acme');
const { createTlsRoutes } = require('../lib/web/tlsRoutes');

const TOKEN = 'FAKE-CF-TOKEN-NOT-REAL';
const HOST = 'home.example.com';
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const b64u = (b) => Buffer.from(b).toString('base64url');
const sh = (...a) => execFileSync('openssl', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const code = async (p) => { try { await p; } catch (e) { return e.code; } return 'ok'; };
const hex32 = (n) => n.toString(16).padStart(32, '0');

const work = tmp('ac-acmework-');
const w = (n) => path.join(work, n);
const cnf = w('ca.cnf');
fs.writeFileSync(cnf, '[req]\nprompt=no\ndistinguished_name=dn\n[dn]\nCN=Fake Test CA\n[v3_ca]\nbasicConstraints=critical,CA:TRUE\n');
const pem = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
fs.writeFileSync(w('ca.key'), pem());
sh('req', '-new', '-x509', '-config', cnf, '-extensions', 'v3_ca', '-key', w('ca.key'), '-days', '30', '-out', w('ca.pem'));
fs.writeFileSync(w('other.key'), pem());
let serial = 1;
const sign = (csrPem, host) => {
  fs.writeFileSync(w('ext.cnf'), `subjectAltName=DNS:${host}\nbasicConstraints=CA:FALSE\n`);
  fs.writeFileSync(w('in.csr'), csrPem);
  sh('x509', '-req', '-in', w('in.csr'), '-CA', w('ca.pem'), '-CAkey', w('ca.key'), '-set_serial', String(serial += 1), '-days', '90', '-sha256', '-extfile', w('ext.cnf'), '-out', w('leaf.pem'));
  return fs.readFileSync(w('leaf.pem'), 'utf8') + fs.readFileSync(w('ca.pem'), 'utf8');
};

// --- the fake world ------------------------------------------------------------------------------------
function world(o = {}) {
  const W = { calls: [], txt: [], cfPosts: 0, cfDeletes: 0, nonces: new Set(), n: 0, badNonces: 0, seenJwk: false, seenKid: false, kidsOk: 0, csrVerified: false, challengeChecked: false, accounts: new Map(), order: null, thumb: null, authz: 'pending', polls: 0, leftoverDeleted: false };
  if (o.leftover) W.txt.push({ id: hex32(900), name: `_acme-challenge.${HOST}`, content: 'stale' });
  const zones = [{ id: hex32(1), name: 'example.com' }, { id: hex32(2), name: 'ample.com' }];
  const res = (status, body, headers = {}) => new Response(typeof body === 'string' || body === null ? body : JSON.stringify(body), { status, headers });
  const nonce = () => { const v = `n${(W.n += 1)}`; W.nonces.add(v); return v; };
  let nid = 1000;

  const cf = (url, opts) => {
    const u = new URL(url);
    if (opts.headers.Authorization !== `Bearer ${o.cfToken || TOKEN}`) return res(403, { success: false, errors: [{ message: `denied ${TOKEN}` }] });
    const m = /^\/client\/v4\/zones(?:\/([0-9a-f]{32})\/dns_records(?:\/([0-9a-f]{32}))?)?$/.exec(u.pathname);
    assert.ok(m, `cloudflare path ${u.pathname}`);
    if (!m[1]) return res(200, { success: true, result: zones });
    if (opts.method === 'GET') return res(200, { success: true, result: W.txt.filter((r) => r.name === u.searchParams.get('name')).map((r) => ({ ...r, type: 'TXT', content: `"${r.content}"` })) }); // Cloudflare quotes TXT content
    if (opts.method === 'POST') {
      const b = JSON.parse(opts.body);
      assert.strictEqual(b.type, 'TXT');
      assert.strictEqual(b.name, `_acme-challenge.${HOST}`);
      assert.strictEqual(b.ttl, 60);
      W.cfPosts += 1;
      const r = { id: hex32(nid += 1), name: b.name, content: b.content };
      W.txt.push(r);
      return res(200, { success: true, result: { id: r.id } });
    }
    assert.strictEqual(opts.method, 'DELETE');
    W.cfDeletes += 1;
    if (m[2] === hex32(900)) W.leftoverDeleted = true;
    W.txt = W.txt.filter((r) => r.id !== m[2]);
    return res(200, { success: true, result: { id: m[2] } });
  };

  const acmeHost = (h) => `https://${h}`;
  const handle = async (url, opts) => {
    const u = new URL(url);
    const base = acmeHost(u.hostname);
    const p = u.pathname;
    if (o.bigDirectory && p === '/directory') return res(200, 'x'.repeat(300 * 1024));
    if (p === '/directory') return res(200, { newNonce: `${base}/acme/new-nonce`, newAccount: `${base}/acme/new-acct`, newOrder: `${base}/acme/new-order` });
    if (p === '/acme/new-nonce') { assert.strictEqual(opts.method, 'HEAD'); return res(200, null, { 'Replay-Nonce': nonce() }); }
    assert.strictEqual(opts.method, 'POST', p);
    assert.strictEqual(opts.headers['Content-Type'], 'application/jose+json');
    const j = JSON.parse(opts.body);
    const prot = JSON.parse(Buffer.from(j.protected, 'base64url').toString());
    assert.strictEqual(prot.alg, 'ES256');
    assert.strictEqual(prot.url, url, 'JWS url header equals the request url');
    const fresh = () => ({ 'Replay-Nonce': nonce() });
    if (!W.nonces.delete(prot.nonce)) return res(400, { type: 'urn:ietf:params:acme:error:badNonce', detail: 'bad nonce' }, fresh());
    if (o.badNonceOnNewOrder && p === '/acme/new-order' && W.badNonces === 0) { W.badNonces += 1; return res(400, { type: 'urn:ietf:params:acme:error:badNonce', detail: 'forced' }, fresh()); }
    let key;
    if (prot.jwk) {
      assert.ok(!W.seenKid, 'jwk only before the account exists');
      W.seenJwk = true;
      assert.deepStrictEqual(Object.keys(prot.jwk).sort(), ['crv', 'kty', 'x', 'y']);
      key = crypto.createPublicKey({ key: prot.jwk, format: 'jwk' });
      W.thumb = b64u(crypto.createHash('sha256').update(JSON.stringify({ crv: prot.jwk.crv, kty: prot.jwk.kty, x: prot.jwk.x, y: prot.jwk.y })).digest());
    } else {
      assert.ok(W.seenJwk);
      W.seenKid = true;
      key = W.accounts.get(prot.kid);
      assert.ok(key, 'known kid');
      W.kidsOk += 1;
    }
    const sigOk = crypto.verify('sha256', Buffer.from(`${j.protected}.${j.payload}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(j.signature, 'base64url'));
    assert.ok(sigOk, 'JWS signature verifies');
    const payload = j.payload === '' ? '' : JSON.parse(Buffer.from(j.payload, 'base64url').toString());

    if (p === '/acme/new-acct') {
      assert.deepStrictEqual(payload, { termsOfServiceAgreed: true }); // no contact
      const kid = o.evilLocation ? 'https://evil.example/acct/1' : `${base}/acme/acct/1`;
      W.accounts.set(kid, key);
      W.accounts.set(`${base}/acme/acct/1`, key);
      return res(201, { status: 'valid' }, { ...fresh(), Location: kid });
    }
    if (p === '/acme/new-order') {
      if (o.rateLimited) return res(429, { type: 'urn:ietf:params:acme:error:rateLimited', detail: 'too many certificates already issued' }, fresh());
      assert.deepStrictEqual(payload, { identifiers: [{ type: 'dns', value: HOST }] });
      W.order = { status: 'pending' };
      return res(201, { status: 'pending', authorizations: [`${base}/acme/authz/1`], finalize: `${base}/acme/finalize/1` }, { ...fresh(), Location: `${base}/acme/order/1` });
    }
    if (p === '/acme/authz/1') {
      assert.strictEqual(payload, '');
      if (W.authz === 'checking') { W.polls += 1; if (W.polls < 2) return res(200, { status: 'pending', challenges: [] }, { ...fresh(), 'Retry-After': '99' }); W.authz = 'valid'; }
      const ch = { type: 'dns-01', url: `${base}/acme/chall/1`, token: 'tok-ABC_123', status: W.authz };
      if (W.authz === 'invalid') ch.error = { detail: `DNS problem: NXDOMAIN, ${TOKEN}` };
      return res(200, { status: W.authz, challenges: [{ type: 'http-01', url: `${base}/acme/chall/0`, token: 'x' }, ch] }, fresh());
    }
    if (p === '/acme/chall/1') {
      assert.deepStrictEqual(payload, {});
      const want = b64u(crypto.createHash('sha256').update(`tok-ABC_123.${W.thumb}`).digest());
      const got = W.txt.find((r) => r.name === `_acme-challenge.${HOST}`);
      W.challengeChecked = true;
      W.authz = got && got.content === want && !o.invalid ? 'checking' : 'invalid';
      return res(200, { type: 'dns-01', status: 'pending' }, fresh());
    }
    if (p === '/acme/finalize/1') {
      const der = Buffer.from(payload.csr, 'base64url');
      fs.writeFileSync(w('req.der'), der);
      const v = spawnSync('openssl', ['req', '-verify', '-inform', 'DER', '-in', w('req.der'), '-noout'], { encoding: 'utf8' });
      assert.strictEqual(v.status, 0, `csr verify: ${v.stderr}`);
      W.csrVerified = true;
      const csrPem = sh('req', '-inform', 'DER', '-in', w('req.der'), '-outform', 'PEM');
      if (o.wrongKey) {
        sh('req', '-new', '-config', cnf, '-key', w('other.key'), '-subj', `/CN=${HOST}`, '-out', w('o.csr'));
        W.chain = sign(fs.readFileSync(w('o.csr')), HOST);
      } else W.chain = sign(csrPem, o.wrongHost ? 'other.example.com' : HOST);
      W.order.status = 'processing';
      return res(200, { status: 'processing' }, fresh());
    }
    if (p === '/acme/order/1') { W.order.status = 'valid'; return res(200, { status: 'valid', certificate: `${base}/acme/cert/1` }, fresh()); }
    if (p === '/acme/cert/1') return res(200, W.chain, { ...fresh(), 'Content-Type': 'application/pem-certificate-chain' });
    throw new Error(`unexpected ${p}`);
  };

  W.fetch = async (url, opts = {}) => {
    W.calls.push(url);
    assert.strictEqual(opts.redirect, 'error');
    assert.ok(opts.signal, 'a timeout signal is set');
    const h = new URL(url).hostname;
    assert.ok(['api.cloudflare.com', 'acme-v02.api.letsencrypt.org', 'acme-staging-v02.api.letsencrypt.org'].includes(h), `host ${h} was fetched`);
    return h === 'api.cloudflare.com' ? cf(url, opts) : handle(url, opts);
  };
  return W;
}

const slept = [];
const base = (W, dir, extra = {}) => ({ dir, hostname: HOST, cfToken: TOKEN, fetchImpl: W.fetch, sleep: async (ms) => { slept.push(ms); }, now: () => Date.now(), ...extra });

(async () => {
  const keepFiles = [];

  // --- production happy path: previous (local CA) pair moves to old-*, no ca.pem afterwards
  {
    const dir = path.join(tmp('ac-acme1-'), 'tls');
    keepFiles.push(path.dirname(dir));
    await tls.generate({ dir, names: ['192.168.1.20'], tmpRoot: work });
    const before = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'user-cert.pem'))).fingerprint256;
    const W = world({ leftover: true, badNonceOnNewOrder: true });
    slept.length = 0;
    const r = await acme.issue(base(W, dir, { staging: false }));
    assert.strictEqual(r.installed, true);
    assert.ok(W.calls[0].startsWith('https://api.cloudflare.com/'), 'zone lookup first');
    assert.ok(W.calls.some((u) => u.startsWith('https://acme-v02.api.letsencrypt.org/')) && !W.calls.some((u) => u.includes('staging')));
    assert.ok(W.seenJwk && W.seenKid && W.kidsOk >= 4 && W.badNonces === 1 && W.csrVerified && W.challengeChecked && W.leftoverDeleted);
    assert.ok(slept.includes(20000), 'waits 20 s for DNS');
    assert.ok(slept.includes(10000), 'Retry-After capped at 10 s');
    assert.deepStrictEqual(W.txt, [], 'no TXT left behind');
    const f = (n) => path.join(dir, n);
    const x = new crypto.X509Certificate(fs.readFileSync(f('user-cert.pem')));
    assert.ok(x.checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(f('user-key.pem')))) && x.checkHost(HOST));
    assert.strictEqual(fs.readFileSync(f('user-cert.pem'), 'utf8').match(/BEGIN CERTIFICATE/g).length, 2);
    assert.strictEqual(fs.statSync(f('user-key.pem')).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(f('acme-account.pem')).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(f('ca.pem')));
    const olds = fs.readdirSync(dir).filter((n) => /^old-/.test(n));
    assert.strictEqual(olds.length, 1);
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, olds[0])).sort(), ['ca.pem', 'user-cert.pem', 'user-key.pem']);
    assert.strictEqual(new crypto.X509Certificate(fs.readFileSync(path.join(dir, olds[0], 'user-cert.pem'))).fingerprint256, before);
    assert.ok(!tls.status({ dir }).ca.present && !JSON.stringify(tls.status({ dir })).includes('PRIVATE'));
    // second run: the account key is reused (no new key file), a new run posts newAccount again
    const keyBefore = fs.readFileSync(f('acme-account.pem'), 'utf8');
    await acme.issue(base(world(), dir, { staging: true }));
    assert.strictEqual(fs.readFileSync(f('acme-account.pem'), 'utf8'), keyBefore);
  }

  // --- staging: full flow, nothing installed
  {
    const dir = path.join(tmp('ac-acme2-'), 'tls');
    keepFiles.push(path.dirname(dir));
    const W = world();
    const r = await acme.issue(base(W, dir, { staging: true }));
    assert.strictEqual(r.installed, false);
    assert.ok(W.calls.some((u) => u.includes('acme-staging-v02')) && !W.calls.some((u) => u.includes('acme-v02.api')));
    assert.ok(W.csrVerified && W.challengeChecked);
    assert.deepStrictEqual(fs.readdirSync(dir), ['acme-account.pem']);
    assert.deepStrictEqual(W.txt, []);
  }

  // --- failures
  const fail = async (o, extra, expect) => {
    const dir = path.join(tmp('ac-acmef-'), 'tls');
    keepFiles.push(path.dirname(dir));
    const W = world(o);
    let err;
    try { await acme.issue(base(W, dir, { staging: false, ...extra })); } catch (e) { err = e; }
    assert.ok(err, 'expected a failure');
    assert.strictEqual(err.code, expect, `${err.code} ${err.detail}`);
    assert.strictEqual(err.message, expect, 'err.message is only the code');
    assert.ok(!JSON.stringify(err.detail).includes(TOKEN));
    assert.ok(!fs.existsSync(path.join(dir, 'user-cert.pem')) && !fs.existsSync(path.join(dir, 'user-key.pem')), 'nothing installed');
    assert.deepStrictEqual(W.txt, [], 'no TXT left behind');
    return { W, err };
  };
  let r1 = await fail({}, { hostname: 'home.other.org' }, 'acme.zone');
  assert.strictEqual(r1.W.cfPosts, 0);
  assert.ok(r1.W.calls.every((u) => u.includes('cloudflare')), 'nothing asked of the CA for a host outside the zone');
  r1 = await fail({}, { hostname: 'notample.com' }, 'acme.zone'); // suffix without a dot boundary
  r1 = await fail({ cfToken: 'x' }, {}, 'acme.cfAuth');
  assert.strictEqual(r1.W.cfPosts, 0);
  r1 = await fail({ invalid: true }, {}, 'acme.invalid');
  assert.strictEqual(r1.W.cfPosts, 1);
  assert.ok(r1.err.detail.includes('NXDOMAIN') && !r1.err.detail.includes(TOKEN) && r1.err.detail.length <= 200);
  r1 = await fail({ rateLimited: true }, {}, 'acme.rateLimited');
  assert.match(r1.err.detail, /too many certificates/);
  r1 = await fail({ evilLocation: true }, {}, 'acme.failed');
  assert.ok(!r1.W.calls.some((u) => u.includes('evil.example')), 'a url on evil.example is never fetched');
  r1 = await fail({ bigDirectory: true }, {}, 'acme.failed');
  assert.match(r1.err.detail, /too big/);
  r1 = await fail({ wrongHost: true }, {}, 'acme.badCert');
  assert.deepStrictEqual(r1.W.txt, []);
  r1 = await fail({ wrongKey: true }, {}, 'acme.badCert');
  assert.strictEqual(await code(acme.issue(base(world(), path.join(work, 'x'), { hostname: '192.168.1.20' }))), 'acme.failed');
  assert.strictEqual(await code(acme.issue(base(world(), path.join(work, 'x'), { hostname: '*.example.com' }))), 'acme.failed');
  // network error and timeout map to codes without the cause
  assert.strictEqual(await code(acme.issue(base(world(), path.join(work, 'x'), { fetchImpl: async () => { throw new Error(`boom ${TOKEN}`); } }))), 'acme.network');
  assert.strictEqual(await code(acme.issue(base(world(), path.join(work, 'x'), { fetchImpl: async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); } }))), 'acme.timeout');
  // testZone
  assert.deepStrictEqual(await acme.testZone({ hostname: HOST, cfToken: TOKEN, fetchImpl: world().fetch }), { zone: 'example.com' });
  assert.strictEqual(await code(acme.testZone({ hostname: 'a.b.org', cfToken: TOKEN, fetchImpl: world().fetch })), 'acme.zone');

  // --- busy
  {
    const dir = path.join(tmp('ac-acmeb-'), 'tls');
    keepFiles.push(path.dirname(dir));
    let release;
    const gate = new Promise((r) => { release = r; });
    const first = acme.issue(base(world(), dir, { staging: true, sleep: async () => gate }));
    assert.ok(acme.isBusy());
    assert.strictEqual(await code(acme.issue(base(world(), dir))), 'acme.busy');
    release();
    await first;
    assert.ok(!acme.isBusy());
  }

  // --- CSR
  {
    const key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    const check = (host) => {
      fs.writeFileSync(w('u.der'), acme.csr(host, key));
      const v = spawnSync('openssl', ['req', '-verify', '-inform', 'DER', '-in', w('u.der'), '-noout'], { encoding: 'utf8' });
      assert.strictEqual(v.status, 0, v.stderr);
      return sh('req', '-inform', 'DER', '-in', w('u.der'), '-noout', '-text');
    };
    const t1 = check(HOST);
    assert.ok(t1.includes(`DNS:${HOST}`) && t1.includes(`CN=${HOST}`) && /ecdsa-with-SHA256/.test(t1));
    const long = `${'a'.repeat(60)}.${'b'.repeat(60)}.example.com`; // 132 chars: CN dropped
    const t2 = check(long);
    assert.ok(t2.includes(`DNS:${long}`) && !/CN\s?=/.test(t2));
    check(`${'c'.repeat(61)}.${'d'.repeat(61)}.${'e'.repeat(61)}.${'f'.repeat(60)}.com`); // long DER lengths
  }

  // --- routes (admin server, password on)
  const rdir = path.join(tmp('ac-acmeroutes-'), 'tls');
  keepFiles.push(path.dirname(rdir));
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const logs = [];
  let clock = Date.now(); // route clock: only the 10-minute gap uses it
  let RW = world();
  let gate = null;
  const acmeOpts = { fetchImpl: (...a) => RW.fetch(...a), sleep: async () => { if (gate) await gate; } };
  const routes = createTlsRoutes({ db, dir: rdir, log: (...a) => logs.push(a), getLanHost: () => '192.168.1.20', genOpts: { tmpRoot: work }, now: () => clock, acmeOpts });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [routes] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  let cookie = '';
  const seen = [];
  const raw = (method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => { const o = { status: res.statusCode, headers: res.headers, body: Buffer.concat(bufs).toString('utf8') }; seen.push(o.body); resolve(o); });
    });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  const api = (m, p, o, h = {}) => raw(m, p, { headers: { ...J, ...h }, body: o === undefined ? undefined : JSON.stringify(o) });
  const A = '/api/v1/tls/acme';
  assert.strictEqual((await api('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' })).status, 200);
  assert.strictEqual((await api('POST', '/api/v1/auth/confirm', {})).status, 200);
  for (const [m, p, b] of [['GET', A], ['PUT', A, { hostname: HOST }], ['POST', `${A}/test`, {}], ['POST', `${A}/issue`, {}]]) assert.strictEqual((await api(m, p, b)).status, 401, `${m} ${p}`);
  const login = await raw('POST', '/login', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=longenough' });
  cookie = /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0];
  for (const [m, p, b] of [['GET', A], ['PUT', A, { hostname: HOST }], ['POST', `${A}/test`, {}], ['POST', `${A}/issue`, {}]]) assert.strictEqual((await api(m, p, b, { 'x-forwarded-for': '1.2.3.4' })).status, 403, `${m} ${p}`);
  assert.strictEqual((await raw('PUT', A, { headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  assert.strictEqual((await raw('POST', `${A}/issue`, { headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  for (const bad of ['192.168.1.20', '*.example.com', 'printer', 'localhost', `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.com`, 5, null, ['x.y']]) {
    assert.strictEqual((await api('PUT', A, { hostname: bad })).status, 400, JSON.stringify(bad));
  }
  assert.strictEqual((await api('PUT', A, { staging: 'yes' })).status, 400);
  assert.strictEqual((await api('PUT', A, { cfApiToken: 'has space' })).status, 400);
  assert.strictEqual((await api('PUT', A, { cfApiToken: 5 })).status, 400);
  assert.strictEqual(getSetting(db, 'tls.acme', null), null, 'nothing stored by rejected requests');
  let g = JSON.parse((await api('GET', A)).body);
  assert.deepStrictEqual(g, { hostname: '', staging: true, autoRenew: false, last: null, hasToken: false, running: false });
  assert.strictEqual((await api('POST', `${A}/test`, {})).status, 400); // no host name
  assert.strictEqual(JSON.parse((await api('POST', `${A}/issue`, {})).body).code, 'acme.noHost');

  // save, mask, keep, clear
  let p = await api('PUT', A, { hostname: ` ${HOST.toUpperCase()} `, cfApiToken: TOKEN, autoRenew: false });
  assert.strictEqual(p.status, 200);
  assert.ok(!p.body.includes(TOKEN));
  g = JSON.parse((await api('GET', A)).body);
  assert.strictEqual(g.hostname, HOST);
  assert.strictEqual(g.hasToken, true);
  assert.ok(!('cfApiToken' in g));
  assert.strictEqual(getSetting(db, 'tls.acme').cfApiToken, TOKEN);
  assert.strictEqual(JSON.parse((await api('PUT', A, { cfApiToken: '', staging: true })).body).hasToken, true); // blank keeps
  assert.strictEqual(getSetting(db, 'tls.acme').cfApiToken, TOKEN);
  assert.ok((await raw('GET', '/tls')).body.includes('id="tls-acme"'));
  assert.ok(!(await raw('GET', '/tls')).body.includes(TOKEN));

  // test connection
  const t = JSON.parse((await api('POST', `${A}/test`, {})).body);
  assert.deepStrictEqual(t, { ok: true, zone: 'example.com' });
  assert.strictEqual(RW.cfPosts, 0);
  await api('PUT', A, { hostname: 'home.other.org' });
  const t2 = await api('POST', `${A}/test`, {});
  assert.strictEqual(t2.status, 502);
  assert.strictEqual(JSON.parse(t2.body).code, 'acme.zone');
  await api('PUT', A, { hostname: HOST });

  // issue: staging (default) runs in the background
  const settle = async () => { for (let i = 0; i < 400; i += 1) { const s = JSON.parse((await api('GET', A)).body); if (!s.running) return s; await new Promise((r) => setTimeout(r, 25)); } throw new Error('still running'); };
  const i1 = await api('POST', `${A}/issue`, {});
  assert.strictEqual(i1.status, 202);
  g = await settle();
  assert.strictEqual(g.last.ok, true);
  assert.strictEqual(g.last.staging, true);
  assert.ok(!fs.existsSync(path.join(rdir, 'user-cert.pem')));
  assert.ok(RW.calls.some((u) => u.includes('acme-staging-v02')) && RW.csrVerified);
  assert.ok(logs.some((l) => l[2] && l[2].code === 'tls.acme.ok'));
  assert.strictEqual((await api('POST', `${A}/issue`, {})).status, 429); // 10-minute gap (memory and persisted last.at)
  clock += 11 * 60000;

  // failure is recorded without the access key; the gap applies again
  RW = world({ invalid: true });
  assert.strictEqual((await api('POST', `${A}/issue`, {})).status, 202);
  g = await settle();
  assert.strictEqual(g.last.ok, false);
  assert.strictEqual(g.last.code, 'acme.invalid');
  assert.ok(!JSON.stringify(g.last).includes(TOKEN));
  assert.ok(logs.some((l) => l[2] && l[2].code === 'tls.acme.failed' && l[2].params.reason === 'acme.invalid'));
  clock += 11 * 60000;

  // production over an existing local-CA certificate: confirm needed, then busy while running
  await tls.generate({ dir: rdir, names: ['192.168.1.20'], tmpRoot: work });
  await api('PUT', A, { staging: false });
  RW = world();
  const ex = await api('POST', `${A}/issue`, {});
  assert.strictEqual(ex.status, 409);
  assert.strictEqual(JSON.parse(ex.body).code, 'tls.exists');
  assert.strictEqual(RW.calls.length, 0);
  let release;
  gate = new Promise((r) => { release = r; });
  assert.strictEqual((await api('POST', `${A}/issue`, { confirmOverwrite: true })).status, 202);
  assert.strictEqual(JSON.parse((await api('GET', A)).body).running, true);
  const busy = await api('POST', `${A}/issue`, { confirmOverwrite: true });
  assert.strictEqual(busy.status, 409);
  assert.strictEqual(JSON.parse(busy.body).code, 'acme.busy');
  gate = null;
  release();
  g = await settle();
  assert.strictEqual(g.last.ok, true, JSON.stringify(g.last));
  assert.strictEqual(g.last.staging, false);
  assert.ok(!fs.existsSync(path.join(rdir, 'ca.pem')));
  const page = (await raw('GET', '/tls')).body;
  assert.ok(/kein Profil|No profile/.test(page), 'phone card: no profile needed');
  assert.ok(!page.includes('id="tls-ca"'));
  assert.strictEqual((await api('GET', '/api/v1/tls/ca.pem')).status, 404);
  assert.ok(!logs.some((l) => /token|bearer\s|password|passkey|secret/i.test(String(l[0]))), 'log texts avoid the words the log filter drops');

  // clear
  assert.strictEqual(JSON.parse((await api('PUT', A, { clearToken: true })).body).hasToken, false);
  assert.strictEqual(getSetting(db, 'tls.acme').cfApiToken, '');
  assert.strictEqual(JSON.parse((await api('POST', `${A}/issue`, {})).body).code, 'acme.noToken');

  // secrets: the fake access key and the keys appear in no response, log, `last` or event
  const everything = [...seen, JSON.stringify(logs), JSON.stringify(getSetting(db, 'tls.acme').last)].join('\n');
  assert.ok(!everything.includes(TOKEN), 'access key leaked');
  assert.ok(!everything.includes('PRIVATE KEY'));
  const acctB64 = fs.readFileSync(path.join(rdir, 'acme-account.pem'), 'utf8').split('\n').filter((l) => l && !l.startsWith('-----')).join('');
  assert.ok(!everything.includes(acctB64.slice(0, 40)));
  server.close();

  // --- user port: the Let's Encrypt name passes the Host check only when it is passed in
  const hostStatus = async (deps, host) => {
    const s = createUserServer(deps);
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const status = await new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port: s.address().port, path: '/health', headers: { Host: host } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject); });
    s.close();
    return status;
  };
  assert.strictEqual(await hostStatus({ extraHosts: () => [HOST] }, HOST), 200);
  assert.strictEqual(await hostStatus({ extraHosts: () => [HOST] }, `${HOST}:8821`), 200);
  assert.strictEqual(await hostStatus({ extraHosts: () => [HOST] }, 'evil.example'), 421);
  assert.strictEqual(await hostStatus({}, HOST), 421);
  // M6: the DNS names of the certificate still served stay accepted when the saved name changes (index.js closure itself is not covered)
  {
    const { dnsNamesOf } = require('../lib/core/passkeys');
    sh('req', '-new', '-key', w('other.key'), '-subj', '/CN=x', '-out', w('m6.csr'));
    const leaf = sign(fs.readFileSync(w('m6.csr'), 'utf8'), HOST);
    const deps = { extraHosts: () => [...new Set(['other.example.com', ...dnsNamesOf(leaf)])] };
    assert.strictEqual(await hostStatus(deps, HOST), 200);
    assert.strictEqual(await hostStatus(deps, 'evil.example'), 421);
    assert.deepStrictEqual(dnsNamesOf(null), []);
  }

  for (const d of [work, ...keepFiles]) fs.rmSync(d, { recursive: true, force: true });
  console.log(`openssl: ${sh('version').trim()}`);
  console.log('acme-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
