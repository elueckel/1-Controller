'use strict';
// HTTPS assistant: validation, real openssl generation in temp dirs, routes on the admin server, boot fallback. No real data dir, no network beyond loopback.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const tls = require('../lib/core/tls');
const { createTlsRoutes } = require('../lib/web/tlsRoutes');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const code = async (p) => { try { await p; } catch (e) { return `${e.status} ${e.code}`; } return 'ok'; };

(async () => {
  // validation
  const ok = tls.validateNames([' 192.168.1.20 ', 'AC.Example.Lan', '192.168.1.20', '172.16.3.4']);
  assert.deepStrictEqual(ok, { ips: ['192.168.1.20', '172.16.3.4'], hosts: ['ac.example.lan'] });
  for (const bad of [['*.local'], ['a;rm -rf /'], ['$(id)'], ['8.8.8.8'], ['127.0.0.1'], ['0.0.0.0'], ['192.168.001.010'], ['256.1.1.1'], ['::1'], ['localhost'], ['printer'], ['172.32.0.1'], ['100.64.0.1'], ['a.123'], [''], [5], ['a.b', 'c.d', 'e.f', 'g.h', 'i.j'], [], 'x.example', null]) {
    assert.strictEqual((await code(tls.generate({ dir: path.join(os.tmpdir(), 'ac-never'), names: bad }))), '400 tls.invalid', JSON.stringify(bad));
  }
  assert.ok(!fs.existsSync(path.join(os.tmpdir(), 'ac-never')));

  // generation
  const root = tmp('ac-tlstest-');
  const tmpRoot = tmp('ac-tlswork-');
  const dir = path.join(root, 'tls');
  const opts = { dir, tmpRoot, names: ['192.168.1.20', 'ac.example.lan'] };
  assert.deepStrictEqual(await tls.generate(opts), { replaced: false });
  const f = (n) => path.join(dir, n);
  const sh = (...a) => execFileSync('openssl', a, { encoding: 'utf8' });
  assert.ok(/: OK/.test(sh('verify', '-CAfile', f('ca.pem'), f('user-cert.pem'))));
  const x = new crypto.X509Certificate(fs.readFileSync(f('user-cert.pem')));
  assert.match(x.subjectAltName, /IP Address:192\.168\.1\.20/);
  assert.match(x.subjectAltName, /DNS:ac\.example\.lan/);
  assert.ok(x.checkIP('192.168.1.20') && x.checkHost('ac.example.lan'));
  assert.ok(sh('x509', '-in', f('user-cert.pem'), '-noout', '-text').includes('1.3.6.1.5.5.7.3.1') || /TLS Web Server Authentication/.test(sh('x509', '-in', f('user-cert.pem'), '-noout', '-text')));
  assert.ok((Date.parse(x.validTo) - Date.parse(x.validFrom)) / 864e5 <= 825);
  const caText = sh('x509', '-in', f('ca.pem'), '-noout', '-text');
  assert.match(caText, /Name Constraints: critical/);
  assert.match(caText, /IP:192\.168\.1\.20\/255\.255\.255\.255/);
  assert.ok(x.checkPrivateKey(crypto.createPrivateKey(fs.readFileSync(f('user-key.pem')))));
  const caX = new crypto.X509Certificate(fs.readFileSync(f('ca.pem')));
  assert.strictEqual(caX.ca, true);
  assert.strictEqual(fs.readFileSync(f('user-cert.pem'), 'utf8').match(/BEGIN CERTIFICATE/g).length, 2); // leaf + CA
  for (const file of walk(root)) {
    assert.ok(!/ca\.key$/.test(file), file);
    assert.strictEqual(fs.readFileSync(file, 'utf8').includes('PRIVATE KEY'), path.basename(file) === 'user-key.pem', file);
  }
  assert.strictEqual(fs.statSync(f('user-key.pem')).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
  assert.deepStrictEqual(fs.readdirSync(tmpRoot), []);
  const st = tls.status({ dir, loadedCert: null });
  assert.ok(st.exists && st.restartNeeded && !st.https && st.daysLeft > 800 && st.ca.present && !JSON.stringify(st).includes('PRIVATE'));
  assert.ok(!tls.status({ dir, loadedCert: fs.readFileSync(f('user-cert.pem')) }).restartNeeded);

  // overwrite
  const fp1 = new crypto.X509Certificate(fs.readFileSync(f('user-cert.pem'))).fingerprint256;
  assert.strictEqual(await code(tls.generate(opts)), '409 tls.exists');
  assert.strictEqual(new crypto.X509Certificate(fs.readFileSync(f('user-cert.pem'))).fingerprint256, fp1);
  assert.deepStrictEqual(await tls.generate({ ...opts, confirmOverwrite: true }), { replaced: true });
  assert.notStrictEqual(new crypto.X509Certificate(fs.readFileSync(f('user-cert.pem'))).fingerprint256, fp1);
  const olds = fs.readdirSync(dir).filter((n) => /^old-/.test(n));
  assert.strictEqual(olds.length, 1);
  assert.strictEqual(new crypto.X509Certificate(fs.readFileSync(path.join(dir, olds[0], 'user-cert.pem'))).fingerprint256, fp1);
  await tls.generate({ ...opts, confirmOverwrite: true });
  assert.strictEqual(fs.readdirSync(dir).filter((n) => /^old-/.test(n)).length, 1);
  assert.ok(!fs.readdirSync(dir).some((n) => n.endsWith('.new')));

  // failure paths: sign step fails, no openssl
  const real = require('node:child_process').execFile;
  const d2 = path.join(tmp('ac-tlsfail-'), 'tls');
  const failing = (cmd, args, o, cb) => (args[0] === 'x509' ? cb(Object.assign(new Error('x'), { stderr: 'boom\nsecond' })) : real(cmd, args, o, cb));
  assert.strictEqual(await code(tls.generate({ dir: d2, tmpRoot, names: ['10.1.2.3'], execFile: failing })), '500 tls.failed');
  assert.ok(!fs.existsSync(d2) || fs.readdirSync(d2).length === 0);
  assert.deepStrictEqual(fs.readdirSync(tmpRoot), []);
  assert.strictEqual(await code(tls.generate({ dir: d2, tmpRoot, names: ['10.1.2.3'], execFile: (c, a, o, cb) => cb(Object.assign(new Error('x'), { code: 'ENOENT' })) })), '503 tls.noOpenssl');
  assert.deepStrictEqual(fs.readdirSync(tmpRoot), []);

  // routes on the admin server, password on
  const rdir = path.join(tmp('ac-tlsroutes-'), 'tls');
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const logs = [];
  const routes = createTlsRoutes({ dir: rdir, log: (...a) => logs.push(a), getLanHost: () => '192.168.1.20', genOpts: { tmpRoot } });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [routes] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  let cookie = '';
  const raw = (method, p, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(bufs).toString('utf8') }));
    });
    r.on('error', (err) => (err.code === 'ECONNRESET' || err.code === 'EPIPE' ? resolve({ status: 'reset' }) : reject(err)));
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  const api = (m, p, o, h = {}) => raw(m, p, { headers: { ...J, ...h }, body: o === undefined ? undefined : JSON.stringify(o) });
  assert.strictEqual((await api('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' })).status, 200);
  assert.strictEqual((await api('POST', '/api/v1/auth/confirm', {})).status, 200);
  assert.strictEqual((await api('GET', '/api/v1/tls')).status, 401);
  assert.strictEqual((await api('GET', '/api/v1/tls/ca.pem')).status, 401);
  assert.strictEqual((await api('POST', '/api/v1/tls/generate', { names: ['10.1.2.3'] })).status, 401);
  assert.ok(!fs.existsSync(rdir));
  const login = await raw('POST', '/login', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=longenough' });
  cookie = /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0];
  assert.strictEqual((await api('GET', '/api/v1/tls', undefined, { 'x-forwarded-for': '1.2.3.4' })).status, 403);
  assert.strictEqual((await api('GET', '/api/v1/tls', undefined, { Host: 'evil.example' })).status, 421);
  assert.strictEqual((await raw('POST', '/api/v1/tls/generate', { headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
  assert.ok(!fs.existsSync(rdir));
  const big = await raw('POST', '/api/v1/tls/generate', { headers: J, body: JSON.stringify({ pad: 'x'.repeat(70000) }) });
  assert.ok(big.status === 413 || big.status === 'reset', String(big.status));
  assert.strictEqual((await api('POST', '/api/v1/tls/generate', { names: ['8.8.8.8'] })).status, 400);
  assert.strictEqual((await api('GET', '/api/v1/tls/ca.pem')).status, 404);
  let s0 = await api('GET', '/api/v1/tls');
  assert.strictEqual(JSON.parse(s0.body).suggested, '192.168.1.20'); // Host is 127.0.0.1 (not private) -> LAN host
  assert.ok((await raw('GET', '/tls')).body.includes('id="tls-make"'));
  const gen = await api('POST', '/api/v1/tls/generate', { names: ['192.168.1.20'] });
  assert.strictEqual(gen.status, 200, gen.body);
  assert.strictEqual((await api('POST', '/api/v1/tls/generate', { names: ['192.168.1.20'], confirmOverwrite: true })).status, 429);
  assert.ok(logs.some((l) => l[2] && l[2].code === 'tls.generated'));
  const keyB64 = fs.readFileSync(path.join(rdir, 'user-key.pem'), 'utf8').split('\n').filter((l) => l && !l.startsWith('-----')).join('');
  const bodies = [gen.body, (await api('GET', '/api/v1/tls')).body, (await raw('GET', '/tls')).body, JSON.stringify(logs)];
  for (const b of bodies) assert.ok(!b.includes('PRIVATE KEY') && !b.includes(keyB64.slice(0, 40)));
  const ca = await api('GET', '/api/v1/tls/ca.pem');
  assert.strictEqual(ca.status, 200);
  assert.match(ca.headers['content-type'], /^application\/x-x509-ca-cert/);
  assert.match(ca.headers['content-disposition'], /advanced-controller-ca\.crt/);
  assert.strictEqual(ca.body.match(/BEGIN CERTIFICATE/g).length, 1);
  const cax = new crypto.X509Certificate(ca.body);
  assert.strictEqual(cax.ca, true);
  assert.strictEqual(cax.fingerprint256, JSON.parse(gen.body).ca.fingerprint256);
  assert.ok((await raw('GET', '/tls')).body.includes('id="tls-restart"')); // not loaded yet: restart needed
  server.close();

  // boot: user port HTTPS with a pair, HTTP fallback with a mismatched pair; admin stays HTTP
  const bootTest = async (pair, expectHttps) => {
    const data = tmp('ac-tlsboot-');
    fs.mkdirSync(path.join(data, 'tls'));
    fs.writeFileSync(path.join(data, 'tls', 'user-cert.pem'), pair.cert);
    fs.writeFileSync(path.join(data, 'tls', 'user-key.pem'), pair.key, { mode: 0o600 });
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), 'de.test.plugin', '127.0.0.1', path.join(data, 'no-token')], { env: { ...process.env, DATA_DIR: data, ADMIN_PORT: '18836', USER_PORT: '18837', RECORDER_DISABLED: '1', RULES_DISABLED: '1' }, stdio: 'ignore' });
    try {
      const get = (mod, opts) => new Promise((resolve, reject) => { const r = mod.get(opts, (res) => { const fp = res.socket.getPeerCertificate && res.socket.getPeerCertificate().fingerprint256; res.resume(); res.on('end', () => resolve({ status: res.statusCode, fp })); }); r.on('error', reject); });
      let admin;
      for (let i = 0; i < 60 && !admin; i++) { try { admin = await get(http, { host: '127.0.0.1', port: 18836, path: '/health' }); } catch { await new Promise((r) => setTimeout(r, 250)); } }
      assert.strictEqual(admin && admin.status, 200, 'admin /health');
      if (expectHttps) {
        const r = await get(https, { host: '127.0.0.1', port: 18837, path: '/health', rejectUnauthorized: false });
        assert.strictEqual(r.fp, pair.fp);
      } else {
        assert.strictEqual((await get(http, { host: '127.0.0.1', port: 18837, path: '/health' })).status, 200);
      }
    } finally {
      child.kill('SIGKILL');
      await new Promise((r) => setTimeout(r, 300));
      fs.rmSync(data, { recursive: true, force: true });
    }
  };
  const pairOf = async (n) => { const d = path.join(tmp('ac-tlspair-'), 'tls'); await tls.generate({ dir: d, tmpRoot, names: [n] }); const cert = fs.readFileSync(path.join(d, 'user-cert.pem')); return { cert, key: fs.readFileSync(path.join(d, 'user-key.pem')), fp: new crypto.X509Certificate(cert).fingerprint256, d }; };
  const a = await pairOf('192.168.1.20');
  const b = await pairOf('192.168.1.21');
  await bootTest(a, true);
  await bootTest({ cert: a.cert, key: b.key }, false);

  for (const d of [root, tmpRoot, path.dirname(d2), path.dirname(rdir), path.dirname(a.d), path.dirname(b.d)]) fs.rmSync(d, { recursive: true, force: true });
  console.log('tls-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
