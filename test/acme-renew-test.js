'use strict';
// Certificate renewal timer, hot reload of the user-port certificate, expiry alerts. Fakes only: the ACME issue run is
// a stub that installs a throwaway openssl certificate, the failure case drives the real acme.issue against a fake
// Cloudflare that answers 403. Nothing here talks to Let's Encrypt or Cloudflare; HTTPS runs on loopback port 0.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const tlsLib = require('node:tls');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const tls = require('../lib/core/tls');
const acme = require('../lib/core/acme');
const i18n = require('../lib/core/i18n');
const { Alerts } = require('../lib/core/alerts');
const { EVENTS, eventMsg } = require('../lib/core/notify');
const { createTlsRoutes } = require('../lib/web/tlsRoutes');

const TOKEN = 'FAKE-CF-TOKEN-NOT-REAL';
const HOST = 'home.example.com';
const DAY = 86400000;
const made = [];
const tmp = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); made.push(d); return d; };
// throwaway self-signed pair for a host name
function mkpair(host, days = 90) {
  const w = tmp('ac-renewkey-');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', path.join(w, 'k.pem'), '-out', path.join(w, 'c.pem'), '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`, '-days', String(days)], { stdio: 'ignore' });
  const r = { cert: fs.readFileSync(path.join(w, 'c.pem'), 'utf8'), key: fs.readFileSync(path.join(w, 'k.pem'), 'utf8') };
  fs.rmSync(w, { recursive: true, force: true });
  return r;
}
const fp = (pem) => new crypto.X509Certificate(pem).fingerprint256;
const validTo = (pem) => Date.parse(new crypto.X509Certificate(pem).validTo);
const dirOf = () => path.join(tmp('ac-renew-'), 'tls');
const put = (dir, p) => tls.install({ dir, chain: p.cert, key: p.key, ca: null, now: new Date(1e12) });

(async () => {
  const logs = [];
  const log = (m, lvl, extra) => logs.push(JSON.stringify([m, lvl, extra]));
  const base = { hostname: HOST, cfApiToken: TOKEN, staging: false, autoRenew: true, last: null };

  // one rig: db, dir, routes with a stub issuer; opts tweak the settings / certificate / time
  function rig({ cfg = {}, host = HOST, days = 90, reload, issue, isBusy = () => false } = {}) {
    const db = openDb(':memory:');
    const dir = dirOf();
    const first = mkpair(host, days);
    put(dir, first);
    let t = 0;
    const R = { db, dir, first, calls: 0, alerts: 0, reloads: 0, setNow: (v) => { t = v; }, nowOf: (daysLeft) => validTo(first.cert) - daysLeft * DAY };
    t = R.nowOf(20);
    setSetting(db, 'tls.acme', { ...base, ...cfg });
    const acmeImpl = { isBusy, issue: issue || (async () => { R.calls += 1; R.next = mkpair(HOST, 90); tls.install({ dir, chain: R.next.cert, key: R.next.key, ca: null, now: new Date(t) }); return { installed: true }; }) };
    R.routes = createTlsRoutes({ db, dir, log, now: () => t, acmeImpl, onProblem: () => { R.alerts += 1; }, reload: () => { R.reloads += 1; return reload ? reload() : true; }, loadedCert: () => R.first.cert });
    R.row = () => getSetting(db, 'tls.acme', {});
    R.certFp = () => fp(fs.readFileSync(path.join(dir, 'user-cert.pem')));
    return R;
  }
  const same = async (R, why) => { // gating: no issue call, no state change, no alert
    const before = JSON.stringify(R.row()); const cert = R.certFp();
    await R.routes.renewTick();
    assert.strictEqual(R.calls, 0, `${why}: no ACME call`);
    assert.strictEqual(R.alerts, 0, `${why}: no alert`);
    assert.strictEqual(JSON.stringify(R.row()), before, `${why}: state unchanged`);
    assert.strictEqual(R.certFp(), cert, `${why}: certificate unchanged`);
  };

  // --- gating: each condition false -> nothing happens
  await same(rig({ cfg: { autoRenew: false } }), 'autoRenew off');
  await same(rig({ cfg: { staging: true } }), 'staging on');
  await same(rig({ cfg: { cfApiToken: '' } }), 'no access key');
  await same(rig({ cfg: { hostname: '' } }), 'no host name');
  await same(rig({ host: 'other.example.com' }), 'certificate of another host');
  { const R = rig(); R.setNow(R.nowOf(60)); await same(R, 'plenty of days left'); }
  { const R = rig(); R.setNow(R.nowOf(20)); setSetting(R.db, 'tls.acme', { ...R.row(), last: { at: R.nowOf(20) - 3 * 3600000, ok: false, code: 'acme.failed', staging: false, detail: '' } }); await same(R, 'last attempt 3 h ago'); }
  await same(rig({ isBusy: () => true }), 'busy');
  { // lifetime rule: a 45-day certificate renews below 15 days, not at 20
    const R = rig({ days: 45 }); R.setNow(R.nowOf(20)); await same(R, '45-day certificate, 20 days left');
    R.setNow(R.nowOf(14)); await R.routes.renewTick(); assert.strictEqual(R.calls, 1, '45-day certificate renews at 14 days');
  }

  // --- renewal due: exactly one run, installed, old pair kept, reload attempted, last.ok
  {
    const R = rig();
    assert.strictEqual(await R.routes.renewTick(), 'renewed');
    assert.strictEqual(R.calls, 1);
    assert.strictEqual(R.reloads, 1, 'reload attempted');
    assert.notStrictEqual(R.certFp(), fp(R.first.cert), 'new certificate installed');
    assert.strictEqual(R.certFp(), fp(R.next.cert));
    const olds = fs.readdirSync(R.dir).filter((n) => /^old-/.test(n));
    assert.strictEqual(olds.length, 1);
    assert.strictEqual(fp(fs.readFileSync(path.join(R.dir, olds[0], 'user-cert.pem'))), fp(R.first.cert), 'previous pair in old-*');
    assert.strictEqual(R.row().last.ok, true);
    assert.strictEqual(R.alerts, 0);
    // a second tick right away: the 20 h gap
    await R.routes.renewTick(); assert.strictEqual(R.calls, 1, 'gap');
  }

  // --- failure: the real acme.issue against a fake Cloudflare that says 403 (the reply echoes the access key)
  {
    let net = 0;
    const fetchImpl = async (url) => { net += 1; assert.ok(/^https:\/\/api\.cloudflare\.com\//.test(String(url)), 'only the fake Cloudflare is asked'); return new Response(JSON.stringify({ success: false, errors: [{ message: `denied ${TOKEN}` }] }), { status: 403 }); };
    const R = rig({ issue: (o) => { R.calls += 1; return acme.issue({ ...o, fetchImpl }); } });
    logs.length = 0;
    assert.strictEqual(await R.routes.renewTick(), 'failed');
    assert.strictEqual(R.calls, 1); assert.ok(net >= 1);
    assert.strictEqual(R.row().last.ok, false);
    assert.strictEqual(R.alerts, 1, 'one alert');
    const all = JSON.stringify([R.row().last, logs]);
    assert.ok(!all.includes(TOKEN), 'no access key in state or log');
    assert.strictEqual(R.certFp(), fp(R.first.cert), 'old certificate stays');
    assert.strictEqual(R.reloads, 0);
    // the next tick within 20 h: no second run; daily dedupe of the push (days left 20 -> no extra push either)
    await R.routes.renewTick(); assert.strictEqual(R.calls, 1); assert.strictEqual(R.alerts, 1);
  }

  // --- below 10 days: push at most once a day, also while the gap blocks a new run
  {
    const R = rig();
    setSetting(R.db, 'tls.acme', { ...R.row(), last: { at: R.nowOf(8) - 3600000, ok: false, code: 'acme.failed', staging: false, detail: '' } });
    R.setNow(R.nowOf(8));
    await R.routes.renewTick(); assert.strictEqual(R.alerts, 1, 'first push');
    assert.ok(R.row().lastAlertAt, 'lastAlertAt stored');
    R.setNow(R.nowOf(8) + 3 * 3600000); await R.routes.renewTick(); assert.strictEqual(R.alerts, 1, 'no second push the same day');
    R.setNow(R.nowOf(8) + 25 * 3600000); setSetting(R.db, 'tls.acme', { ...R.row(), last: { ...R.row().last, at: R.nowOf(8) + 24 * 3600000 } });
    await R.routes.renewTick(); assert.strictEqual(R.alerts, 2, 'next day pushes again');
    assert.ok(!JSON.stringify(R.row()).includes('PRIVATE KEY'));
  }

  // --- alerts.js: kinds for admin, nothing for user/guest, only two fields from the status
  {
    const db = openDb(':memory:');
    let status = { tls: { daysLeft: 12, renewFailed: false } };
    const A = new Alerts({ db, registry: { list: () => [], get: () => null, getState: () => null }, arbiter: { leases: () => [] }, getStatus: () => status, climate: { signals: () => [], zonesView: () => [] }, panels: { tilesFor: () => [] }, notify: { alert() {} }, bus: { emit() {} } });
    A.tick(); assert.deepStrictEqual(A.list().map((a) => a.kind), []);
    status = { tls: { daysLeft: 9, renewFailed: true } }; A.tick();
    assert.deepStrictEqual(A.list().map((a) => a.kind).sort(), ['tls', 'tlsRenew']);
    assert.strictEqual(A.list().find((a) => a.kind === 'tls').level, 'warn');
    assert.ok(A.list().every((a) => a.fix.href === '/tls' || !a.fix));
    status = { tls: { daysLeft: 2, renewFailed: false } }; A.tick();
    assert.strictEqual(A.list()[0].level, 'err');
    assert.deepStrictEqual(A.forRole('admin').map((a) => a.kind), ['tls']);
    assert.deepStrictEqual(A.forRole('user'), []); assert.deepStrictEqual(A.forRole('guest'), []);
    for (const k of ['alerts.kind.tls', 'alerts.kind.tlsRenew', 'app.alerts.kind.tls', 'app.alerts.kind.tlsRenew']) for (const l of ['de', 'en']) assert.notStrictEqual(i18n.t(l, k, { days: 3 }), k, `${k} ${l}`);
  }

  // --- push event: admin only, texts in both languages, no forbidden words
  {
    const e = EVENTS.find((x) => x.key === 'tls.problem');
    assert.deepStrictEqual(e.roles, ['admin']);
    const m = eventMsg('tls.problem');
    for (const l of ['de', 'en']) assert.ok(!/token|passkey|secret|password|bearer/i.test(m.title(l) + m.body(l)), l);
  }

  // --- hot reload against a real HTTPS server on port 0
  {
    const dir = dirOf();
    const A = mkpair('a.example.com'); const B = mkpair('b.example.com'); const C = mkpair('c.example.com');
    put(dir, A);
    const server = https.createServer({ cert: A.cert, key: A.key }, (q, s) => s.end('ok'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const seen = () => new Promise((resolve, reject) => {
      const s = tlsLib.connect({ port, host: '127.0.0.1', rejectUnauthorized: false }, () => { const f = s.getPeerCertificate().fingerprint256; s.end(); resolve(f); });
      s.on('error', reject);
    });
    let userCert = A.cert;
    const reload = () => { try { userCert = tls.reloadInto(server, dir); log('user port: certificate reloaded', 'info', { code: 'tls.reloaded' }); return true; } catch { log('reload failed', 'warn', { code: 'tls.reloadFailed' }); return false; } };
    const db = openDb(':memory:');
    const routes = createTlsRoutes({ db, dir, log, loadedCert: () => userCert, reload, genOpts: {} });
    const status = async () => { let out; await routes({ method: 'GET', url: '/api/v1/tls', headers: {} }, {}, { url: '/api/v1/tls', json: (b) => { out = b; } }); return out; };
    assert.strictEqual(await seen(), fp(A.cert));
    assert.strictEqual((await status()).restartNeeded, false);
    logs.length = 0;
    put(dir, B);
    assert.strictEqual((await status()).restartNeeded, true, 'new pair on disk, not served yet');
    assert.strictEqual(reload(), true);
    assert.strictEqual(await seen(), fp(B.cert), 'new connection presents the new certificate');
    assert.strictEqual((await status()).restartNeeded, false);
    // mismatched pair: cert of C with the key of B
    tls.install({ dir, chain: C.cert, key: B.key, ca: null, now: new Date(2e12) });
    assert.strictEqual(reload(), false);
    assert.strictEqual(await seen(), fp(B.cert), 'old certificate keeps serving');
    assert.strictEqual(fp(userCert), fp(B.cert));
    assert.ok(!logs.join('').includes('PRIVATE KEY'), 'no key bytes in the log');
    // HTTP at boot: reload() is false, the restart card state stays
    const dir2 = dirOf(); put(dir2, A);
    const r2 = createTlsRoutes({ db: openDb(':memory:'), dir: dir2, log, loadedCert: () => null, reload: () => false });
    let out; await r2({ method: 'GET', url: '/api/v1/tls', headers: {} }, {}, { url: '/api/v1/tls', json: (b) => { out = b; } });
    assert.strictEqual(out.restartNeeded, true);
    server.close(); server.closeAllConnections();
  }
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
  console.log('acme-renew: ok');
})().catch((e) => { console.error(e); process.exit(1); });
