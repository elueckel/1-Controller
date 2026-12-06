'use strict';
// Face ID set-up from outside with an admin-issued code (docs/flows.md 6e). Software authenticator, fake everything, loopback only,
// placeholder host names. Same setup as ext-passkey-test.js: direct TLS instance, tunnel-origin instance, LAN instance, admin routes.
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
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
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createPanelsRoutes } = require('../lib/web/panelsApi');
const { ExtGuard, load: loadExternal, keyOf, DEFAULTS } = require('../lib/core/extGuard');
const { Passkeys, CODE_MS, CODE_TRIES } = require('../lib/core/passkeys');
const { authenticator, create, get, b64 } = require('./fixtures/webauthn');

const HOST = 'ext.example.test';
const ORIGIN = `https://${HOST}`;
const PASSWORD = 'Correct-Horse-Battery-9';
const realLog = console.log;
const captured = [];
console.log = (...a) => { captured.push(a.join(' ')); };
const app = (f) => import(pathToFileURL(path.join(__dirname, '../lib/web/app', f)).href);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-face-code-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem'), '-days', '2', '-subj', '/CN=test', '-addext', `subjectAltName=DNS:${HOST}`], { stdio: 'ignore' });
  const pair = { cert: fs.readFileSync(path.join(tmp, 'c.pem')), key: fs.readFileSync(path.join(tmp, 'k.pem')) };

  // ---- unit: the code itself ------------------------------------------------------------------------------
  {
    const udb = openDb(':memory:');
    const uu = new Users({ db: udb, bus: new EventEmitter() });
    const u = uu.save({ name: 'Anna', role: 'user', pin: '482915' });
    const g = uu.save({ name: 'Gast', role: 'guest' });
    let t = 1000000;
    const pk = new Passkeys({ db: udb, now: () => t });
    assert.strictEqual(DEFAULTS.enrolViaTunnel, false, 'tunnel set-up is off by default');
    const c1 = pk.issueCode(u.id);
    assert.ok(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/.test(c1.code), c1.code);
    assert.strictEqual(c1.expiresAt, t + CODE_MS);
    assert.strictEqual(CODE_TRIES, 5);
    const c2 = pk.issueCode(u.id);
    assert.strictEqual(pk.codes.size, 1, 'one pending code per user');
    assert.strictEqual(pk.checkCode(u.id, c1.code).ok, false, 'a new code replaces the old one');
    const loose = ` ${c2.code.toLowerCase().replace('-', ' - ')} `;
    assert.deepStrictEqual(pk.checkCode(u.id, loose), { ok: true, left: 4 }, 'case, spaces and dash do not matter');
    assert.deepStrictEqual(pk.checkCode(u.id, c2.code.replace('-', '')), { ok: true, left: 4 });
    const st = pk.codeState(u.id);
    assert.deepStrictEqual(Object.keys(st).sort(), ['expiresAt', 'left']);
    assert.ok(!JSON.stringify(st).includes(c2.code.replace('-', '')) && !('hash' in st));
    assert.strictEqual(pk.checkCode(g.id, 'AAAA-AAAA'), null, 'guest');
    pk.codes.set(g.id, { hash: crypto.randomBytes(32), expiresAt: t + 1000, attempts: 0 });
    assert.strictEqual(pk.checkCode(g.id, 'AAAA-AAAA'), null, 'even a forced guest row');
    assert.strictEqual(pk.checkCode('nobody', 'AAAA-AAAA'), null, 'unknown user');
    pk.issueCode(u.id);
    for (let i = 4; i >= 0; i -= 1) assert.deepStrictEqual(pk.checkCode(u.id, 'WRONG-CODE'), { ok: false, left: i });
    assert.strictEqual(pk.checkCode(u.id, 'WRONG-CODE'), null, 'five wrong tries burn it');
    assert.strictEqual(pk.codeState(u.id), null);
    const c3 = pk.issueCode(u.id);
    pk.failCode(u.id);
    assert.strictEqual(pk.codeState(u.id).left, 4);
    t += CODE_MS - 1;
    assert.ok(pk.checkCode(u.id, c3.code).ok, 'still valid just before the end');
    t += 2;
    assert.strictEqual(pk.checkCode(u.id, c3.code), null, 'expired');
    assert.strictEqual(pk.codeState(u.id), null);
    assert.strictEqual(pk.codes.size === 0 || ![...pk.codes.keys()].includes(u.id), true);
    pk.issueCode(u.id);
    assert.strictEqual(pk.dropCode(u.id), true);
    assert.strictEqual(pk.checkCode(u.id, 'AAAA-AAAA'), null);
    udb.close();
  }

  // ---- servers ----------------------------------------------------------------------------------------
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
  const events = [];
  const alerts = [];
  setSetting(db, 'external', { maxFails: 20 });
  const guard = new ExtGuard({ db, onAlert: (e, r) => alerts.push([e, r]) });
  const passkeys = new Passkeys({ db });
  const PINS = {};
  let nameN = 0;
  const mkPerson = (role = 'user', grant = true) => {
    const name = `Person${nameN += 1}`;
    const pin = String(100000 + crypto.randomInt(899999));
    const u = users.save({ name, role, ...(role === 'guest' ? {} : { pin }) });
    PINS[u.id] = pin;
    if (role !== 'guest') { users.setPassword(u.id, PASSWORD); if (grant) users.setExtPasskey(u.id, true); }
    return u;
  };
  const deps = { users, panels, registry, variables, ruleStore, arbiter, runtime, bus, log: (...a) => events.push(a), adminPort: 0, version: 'test' };
  const base = { settings: () => loadExternal(db), guard, adminOn: () => true };
  const tunnelSrv = createUserServer({ ...deps, passkeys, external: { ...base, tunnel: true, port: 443, clientIp: cfClientIp, names: () => [HOST] } });
  const directSrv = createUserServer({ ...deps, passkeys, tls: pair, external: { ...base, names: () => [HOST] } });
  const lanSrv = createUserServer({ ...deps, passkeys });
  const adminSrv = createAdminServer({ db, registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes: [createPanelsRoutes({ users, panels, registry, ruleStore, variables, passkeys, extGuard: guard })] });
  const servers = [tunnelSrv, directSrv, lanSrv, adminSrv];
  for (const s of servers) await new Promise((r) => s.listen(0, '127.0.0.1', r));

  const seen = []; // every response body except the admin code issue: no secret may be in there
  const call = (srv, method, p, { host = HOST, headers = {}, body, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
    const r = (srv === directSrv ? https : http).request({ host: '127.0.0.1', port: srv.address().port, method, path: p, agent: false, rejectUnauthorized: false, servername: HOST,
      headers: { Host: host, ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } if (!(srv === adminSrv && method === 'POST' && /face-code$/.test(p))) seen.push(d); resolve({ status: res.statusCode, headers: res.headers, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(payload);
  });
  const A = '/api/v1/app';
  let ipN = 10;
  const newIp = () => `198.51.100.${ipN += 1}`;
  const cookieOf = (r) => ((r.headers['set-cookie'] || []).find((c) => c.startsWith('__Host-ac_ext=')) || '').split(';')[0];
  const adm = (m, p, b) => call(adminSrv, m, p, { host: '127.0.0.1', ...(b !== undefined ? { body: b } : m !== 'GET' ? { body: {} } : {}) });
  const rowsOf = (ev) => db.prepare('SELECT ip, event, reason, user_id FROM auth_log WHERE event = ? ORDER BY id').all(ev);

  // a person with a password session on the given instance
  const sessionOf = async (srv, user) => {
    const ip = srv === directSrv ? '127.0.0.1' : newIp();
    const r = await call(srv, 'POST', `${A}/login/password`, { headers: srv === directSrv ? {} : { 'cf-connecting-ip': ip }, body: { name: user.name, password: PASSWORD } });
    assert.strictEqual(r.status, 200, 'password login');
    return { srv, ip, headers: { cookie: cookieOf(r), ...(srv === directSrv ? {} : { 'cf-connecting-ip': ip }) } };
  };
  const optionsOf = (s) => call(s.srv, 'POST', `${A}/enrol/options`, { headers: s.headers, body: {} });
  const postEnrol = (s, o, a, { code, pin, label = 'Phone', origin = ORIGIN, rpId, body } = {}) => call(s.srv, 'POST', `${A}/enrol`, { headers: s.headers, body: body || { label, code, pin, credential: create(a, o.body, { origin, ...(rpId ? { rpId } : {}) }) } });
  const issue = async (u) => { const r = await adm('POST', `/api/v1/users/${u.id}/face-code`, {}); assert.strictEqual(r.status, 201); return r.body; };
  const issued = [];
  const issueTracked = async (u) => { const c = await issue(u); issued.push(c.code, c.code.replace('-', '')); return c; };

  // ---- admin routes ---------------------------------------------------------------------------------------
  const anna = mkPerson();
  const gast = mkPerson('guest');
  assert.strictEqual((await adm('POST', `/api/v1/users/${gast.id}/face-code`, {})).status, 400, 'guest');
  assert.strictEqual((await adm('POST', '/api/v1/users/nope/face-code', {})).status, 404);
  assert.strictEqual((await adm('GET', '/api/v1/users/nope/passkeys')).status, 404);
  assert.strictEqual((await adm('DELETE', '/api/v1/users/nope/face-code')).status, 404);
  assert.deepStrictEqual((await adm('GET', `/api/v1/users/${anna.id}/passkeys`)).body, { items: [], code: null });
  const made = await issueTracked(anna);
  assert.ok(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(made.code) && made.expiresAt > Date.now());
  const listed = await adm('GET', `/api/v1/users/${anna.id}/passkeys`);
  assert.deepStrictEqual(Object.keys(listed.body.code).sort(), ['expiresAt', 'left']);
  assert.ok(!listed.text.includes(made.code.replace('-', '')) && !listed.text.includes(made.code), 'GET never shows the code');
  assert.deepStrictEqual((await adm('DELETE', `/api/v1/users/${anna.id}/face-code`)).body, { ok: true });
  assert.strictEqual(passkeys.codeState(anna.id), null);
  assert.ok(rowsOf('enrol_code_issued').some((r) => r.user_id === anna.id), 'issuing is logged');
  // every route that ends a person's outside access drops the pending code
  for (const [m, p, b] of [['POST', 'revoke', {}], ['POST', 'revoke-passkeys', {}], ['POST', 'password', { generate: true }], ['POST', 'password', { password: 'Another-Pass-Word-77' }], ['DELETE', 'password'], ['DELETE', 'devices'], ['PUT', 'external', { passkey: false }]]) {
    await issueTracked(anna);
    assert.ok(passkeys.codeState(anna.id), 'pending');
    const r = await adm(m, `/api/v1/users/${anna.id}/${p}`, b);
    assert.ok(r.status === 200, `${m} ${p}: ${r.status}`);
    assert.strictEqual(passkeys.codeState(anna.id), null, `${m} ${p} drops the code`);
  }
  users.setExtPasskey(anna.id, true);
  users.setPassword(anna.id, PASSWORD);

  // ---- external, direct port: denials ----------------------------------------------------------------
  const S = await sessionOf(directSrv, anna);
  assert.strictEqual((await call(directSrv, 'GET', `${A}/enrol`)).status, 401, 'no session');
  assert.strictEqual((await call(directSrv, 'POST', `${A}/enrol/options`, { body: {} })).status, 401);
  assert.strictEqual((await call(directSrv, 'POST', `${A}/enrol`, { body: {} })).status, 401);
  const g0 = await call(directSrv, 'GET', `${A}/enrol`, { headers: S.headers });
  assert.deepStrictEqual(g0.body, { available: true, items: [] });
  const o0 = await optionsOf(S);
  assert.strictEqual(o0.status, 200);
  assert.strictEqual(o0.body.publicKey.rp.id, HOST);
  const D1 = authenticator('ec');
  assert.strictEqual((await postEnrol(S, o0, D1, { code: 'ABCD-EFGH', pin: PINS[anna.id] })).body.code, 'enrol.noCode', 'no pending code');
  const code = await issueTracked(anna);
  const w1 = await postEnrol(S, o0, D1, { code: 'AAAA-AAAA', pin: PINS[anna.id] });
  assert.deepStrictEqual([w1.status, w1.body.code, w1.body.left], [403, 'enrol.failed', 4], 'wrong code');
  const w2 = await postEnrol(S, o0, D1, { code: code.code, pin: '000000' });
  assert.deepStrictEqual([w2.status, w2.body.code, w2.body.left], [403, 'enrol.failed', 3], 'right code, wrong PIN');
  assert.ok(rowsOf('enrol_failed').some((r) => r.reason === 'code') && rowsOf('enrol_failed').some((r) => r.reason === 'pin'));
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE event IN ('fail','ban') AND user_id = ?").get(anna.id).n, 0, 'no ban counting for set-up failures');
  // another person cannot use this code, and it stays untouched
  const eve = mkPerson();
  const SE = await sessionOf(directSrv, eve);
  const oe = await optionsOf(SE);
  assert.strictEqual((await call(directSrv, 'POST', `${A}/enrol`, { headers: SE.headers, body: { label: '', code: 'x', pin: '1', credential: {} } })).status, 400, 'shape');
  assert.strictEqual((await call(directSrv, 'POST', `${A}/enrol`, { headers: SE.headers, raw: 'nope' })).status, 400);
  const left0 = passkeys.codeState(anna.id).left;
  assert.strictEqual((await postEnrol(SE, oe, authenticator('ec'), { code: code.code, pin: PINS[eve.id] })).body.code, 'enrol.noCode', "another person's code");
  assert.strictEqual(passkeys.codeState(anna.id).left, left0);
  // wrong origin / rp id: refused, and each costs a try (a bad credential is not free)
  const zed = mkPerson();
  const SZ = await sessionOf(directSrv, zed);
  const zc = await issueTracked(zed);
  const wo = await postEnrol(SZ, await optionsOf(SZ), D1, { code: zc.code, pin: PINS[zed.id], origin: 'https://other.example.test' });
  assert.deepStrictEqual([wo.status, wo.body.code], [403, 'enrol.failed'], 'wrong origin');
  assert.strictEqual((await postEnrol(SZ, await optionsOf(SZ), D1, { code: zc.code, pin: PINS[zed.id], rpId: 'other.example.test' })).status, 403, 'wrong rp id');
  assert.strictEqual(passkeys.list(zed.id).length, 0, 'nothing was stored');
  assert.strictEqual(passkeys.codeState(zed.id).left, 3);
  // success
  const oS = await optionsOf(S);
  const ok = await postEnrol(S, oS, D1, { code: code.code.toLowerCase(), pin: PINS[anna.id], label: 'Anna phone' });
  assert.strictEqual(ok.status, 201, ok.text);
  assert.deepStrictEqual(Object.keys(ok.body).sort(), ['id', 'label']);
  assert.strictEqual(passkeys.codeState(anna.id), null, 'the code is used up');
  assert.ok(rowsOf('enrol').some((r) => r.user_id === anna.id));
  const aud = (await adm('GET', `/api/v1/users/${anna.id}/passkeys`)).body;
  assert.deepStrictEqual(Object.keys(aud.items[0]).sort(), ['createdAt', 'host', 'label', 'lastUsed', 'via']);
  assert.strictEqual(aud.items[0].host, HOST);
  assert.strictEqual(aud.items[0].via, 'external');
  assert.deepStrictEqual((await call(directSrv, 'GET', `${A}/enrol`, { headers: S.headers })).body, { available: true, items: [{ label: 'Anna phone' }] });
  // a used code cannot enrol a second device; a replayed challenge is refused
  const o2 = await optionsOf(S);
  assert.strictEqual((await postEnrol(S, o2, authenticator('ec'), { code: code.code, pin: PINS[anna.id] })).body.code, 'enrol.noCode', 'used code');
  const code2 = await issueTracked(anna);
  const replay = await postEnrol(S, oS, D1, { code: code2.code, pin: PINS[anna.id] });
  assert.strictEqual(replay.status, 403, 'the same challenge twice');
  assert.strictEqual(passkeys.list(anna.id).length, 1);
  // the new credential signs in (Face ID session; the sign-in rules of ext-passkey-test.js apply as before)
  const key = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const j = key.publicKey.export({ format: 'jwk' });
  const sk = { kty: j.kty, crv: j.crv, x: j.x, y: j.y };
  const lo = await call(directSrv, 'POST', `${A}/login/passkey/options`, { body: { sessionKey: sk } });
  assert.strictEqual(lo.status, 200);
  const li = await call(directSrv, 'POST', `${A}/login/passkey`, { body: { assertion: get(D1, lo.body, { origin: ORIGIN }), sessionKey: sk } });
  assert.strictEqual(li.status, 200, 'Face ID sign-in with the credential that was set up from outside');
  // a Face ID session needs the signature for the set-up routes too
  const fs1 = { srv: directSrv, headers: { cookie: cookieOf(li) } };
  const un = await optionsOf(fs1);
  assert.deepStrictEqual([un.status, un.body.code], [401, 'session.unsigned']);
  // after five failures even the right code is refused
  passkeys.dropCode(anna.id);
  const bu = mkPerson();
  const SU = await sessionOf(directSrv, bu);
  const burn = await issueTracked(bu);
  const ob = await optionsOf(SU);
  for (let i = 4; i >= 0; i -= 1) assert.strictEqual((await postEnrol(SU, ob, authenticator('ec'), { code: 'BBBB-BBBB', pin: PINS[bu.id] })).body.left, i);
  const late = await postEnrol(SU, ob, authenticator('ec'), { code: burn.code, pin: PINS[bu.id] });
  assert.deepStrictEqual([late.status, late.body.code], [403, 'enrol.noCode'], 'right code after five failures');
  assert.ok(rowsOf('enrol_failed').some((r) => r.reason === 'locked'), 'locked is logged');
  assert.ok(alerts.some(([e, r]) => e === 'enrol_failed' && r === 'locked'), 'and raises the alert');
  // PIN lockout: no attempt used, 429
  const hal = mkPerson();
  const SH = await sessionOf(directSrv, hal);
  const oh = await optionsOf(SH);
  await issueTracked(hal);
  const hc = await issueTracked(hal);
  for (let i = 0; i < 5; i += 1) users.verifyPin(hal.id, '000000', keyOf('127.0.0.1'));
  const lockedPin = await postEnrol(SH, oh, authenticator('ec'), { code: hc.code, pin: PINS[hal.id] });
  assert.strictEqual(lockedPin.status, 429, 'PIN lockout');
  assert.strictEqual(passkeys.codeState(hal.id).left, 5, 'a PIN lockout uses no attempt');

  // ---- rate limit and banned address -------------------------------------------------------------------------
  const rl = mkPerson();
  const SR = await sessionOf(tunnelSrv, rl);
  setSetting(db, 'external', { maxFails: 20, enrolViaTunnel: true });
  let last;
  for (let i = 0; i < 11; i += 1) last = await optionsOf(SR);
  assert.strictEqual(last.status, 429, '11 option requests in a minute');
  const ban = mkPerson();
  const SB = await sessionOf(tunnelSrv, ban);
  guard.bans.set(keyOf(SB.ip), Date.now() + 60000);
  assert.strictEqual((await optionsOf(SB)).status, 429, 'banned address');
  assert.strictEqual((await call(tunnelSrv, 'POST', `${A}/enrol`, { headers: SB.headers, body: {} })).status, 429);

  // ---- tunnel: off = 404 everywhere, on = works (via tunnel) -----------------------------------------------------
  const tp = mkPerson();
  const ST = await sessionOf(tunnelSrv, tp);
  setSetting(db, 'external', { maxFails: 20 });
  const tcode = await issueTracked(tp);
  for (const [m, p, b] of [['GET', 'enrol'], ['POST', 'enrol/options', {}], ['POST', 'enrol', { label: 'x', code: tcode.code, pin: PINS[tp.id], credential: {} }]]) {
    for (const headers of [ST.headers, { 'cf-connecting-ip': ST.ip }]) assert.strictEqual((await call(tunnelSrv, m, `${A}/${p}`, { headers, ...(b ? { body: b } : {}) })).status, 404, `${m} ${p} while the setting is off`);
  }
  assert.strictEqual(passkeys.codeState(tp.id).left, 5, 'a refused request touched nothing');
  setSetting(db, 'external', { maxFails: 20, enrolViaTunnel: true });
  assert.strictEqual((await call(tunnelSrv, 'GET', `${A}/enrol`, { headers: ST.headers })).status, 200);
  const TA = authenticator('ec');
  const ot = await optionsOf(ST);
  const tok = await postEnrol(ST, ot, TA, { code: tcode.code, pin: PINS[tp.id] });
  assert.strictEqual(tok.status, 201, tok.text);
  assert.strictEqual((await adm('GET', `/api/v1/users/${tp.id}/passkeys`)).body.items[0].via, 'tunnel');
  // a guest never; the LAN port has no enrol routes
  assert.strictEqual((await call(lanSrv, 'POST', `${A}/enrol/options`, { host: '127.0.0.1', body: {} })).status, 404, 'LAN port');
  assert.strictEqual((await call(lanSrv, 'GET', `${A}/enrol`, { host: '127.0.0.1' })).status, 404);

  // ---- secrets ------------------------------------------------------------------------------------------------------
  const settings = db.prepare("SELECT key, value FROM settings WHERE key != 'passkeys'").all();
  const dump = JSON.stringify({ captured, events, log: db.prepare('SELECT * FROM auth_log').all(), settings, seen });
  for (const c of [...issued, 'AAAA-AAAA']) assert.ok(!dump.includes(c), `a code leaked: ${c.slice(0, 2)}...`);
  for (const pin of Object.values(PINS)) assert.ok(!dump.includes(pin), 'a PIN leaked');

  // ---- views --------------------------------------------------------------------------------------------------------------
  const v = await app('views.mjs');
  const vm = await app('vm.mjs');
  const i18n = await app('i18n.mjs');
  const core = require('../lib/core/i18n');
  const cats = { de: core.readModuleJson('i18n-de.mjs'), en: core.readModuleJson('i18n-en.mjs') };
  const walk = (d, f) => { if (typeof d === 'string') return; f(d); d.children.forEach((c) => walk(c, f)); };
  const all = (r) => { const out = []; walk(r, (d) => out.push(d)); return out; };
  const text = (d) => (typeof d === 'string' ? d : d.children.map(text).join(''));
  const KEYS = ['app.enrol.intro', 'app.enrol.code', 'app.enrol.codeHint', 'app.enrol.failed', 'app.enrol.noCode', 'app.enrol.tunnelOff', 'app.acct.homeOnly', 'ext.event.enrol_code_issued', 'ext.event.enrol', 'ext.event.enrol_failed', 'ext.set.enrolViaTunnel', 'ext.set.enrolViaTunnel.hint',
    'ext.person.code.title', 'ext.person.code.make', 'ext.person.code.makeLabel', 'ext.person.code.once', 'ext.person.code.where', 'ext.person.code.active', 'ext.person.code.cancel', 'ext.person.code.cancelLabel', 'ext.person.code.needSwitch', 'ext.person.faceIds', 'ext.person.faceId', 'ext.person.noFaceIds', 'ext.person.via.home', 'ext.person.via.external', 'ext.person.via.tunnel', 'ext.person.passkey.hint'];
  for (const k of KEYS) {
    assert.ok(cats.de[k] && cats.en[k] && cats.de[k] !== cats.en[k], `${k} differs DE/EN`);
    assert.deepStrictEqual(cats.de[k].match(/\{\w+\}/g) || [], cats.en[k].match(/\{\w+\}/g) || [], `${k} placeholders`);
  }
  const mk = (env, account) => vm.accountVM({ id: 'u', name: 'A', role: 'user' }, { tokens: [], max: 10, ...account }, null, '', env);
  for (const lang of ['de', 'en']) {
    i18n.setMessages(lang, cats[lang]);
    const ext = all(v.accountDialog(mk({ external: true, passkeySupported: true }, { enrol: { available: true, items: [{ label: 'Phone' }] } })));
    const form = ext.find((d) => d.attrs && d.attrs['data-form'] === 'enrol');
    assert.ok(form, `${lang} enrol form`);
    const ids = all(form).filter((d) => d.attrs && d.attrs.id).map((d) => d.attrs.id);
    assert.deepStrictEqual(ids, ['enr-label', 'enr-code', 'enr-pin']);
    const codeIn = all(form).find((d) => d.attrs && d.attrs.id === 'enr-code').attrs;
    assert.strictEqual(codeIn.autocomplete, 'one-time-code');
    assert.strictEqual(codeIn.autocapitalize, 'characters');
    assert.ok(!ext.some((d) => d.attrs && d.attrs['data-form'] === 'passkey'), 'no home form on the external port');
    assert.ok(!JSON.stringify(ext).includes('data-id'), 'no ids');
    assert.ok(text(v.accountDialog(mk({ external: true, passkeySupported: true }, { enrol: { off: true } }))).includes(cats[lang]['app.enrol.tunnelOff']));
    assert.ok(text(v.accountDialog(mk({ external: true, passkeySupported: false }, { enrol: { available: true, items: [] } }))).includes(cats[lang]['app.passkey.unsupported']));
    const home = all(v.accountDialog(mk({ passkeySupported: true }, { passkeys: { available: true, items: [] } })));
    assert.ok(home.some((d) => d.attrs && d.attrs['data-form'] === 'passkey') && !home.some((d) => d.attrs && d.attrs['data-form'] === 'enrol'), 'home unchanged');
  }
  i18n.setMessages('de', cats.de);
  assert.strictEqual(mk({ external: false }, { enrol: { available: true, items: [] } }).enrol, null, 'never at home');
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  assert.ok(src.includes('if (!S.external) await loadPasskeys();') && !/innerHTML/.test(src));

  // set-up steps (phone password manager), autocomplete, no leftovers in the source
  const HOWTO_KEYS = ['app.passkey.howto', 'app.passkey.step.1', 'app.enrol.step.1', 'app.passkey.step.2', 'app.passkey.step.3', 'app.passkey.step.4', 'app.enrol.pinHint', 'app.passkey.orphan'];
  for (const k of HOWTO_KEYS) assert.ok(cats.de[k] && cats.en[k] && cats.de[k] !== cats.en[k], k);
  const attrOf = (nodes, id) => nodes.find((d) => d.attrs && d.attrs.id === id).attrs;
  for (const lang of ['de', 'en']) {
    i18n.setMessages(lang, cats[lang]);
    const stepsOf = (dlg) => { const det = all(dlg).find((d) => d.tag === 'details'); return { det, lis: all(det).filter((d) => d.tag === 'li').map(text) }; };
    const extOf = (items) => v.accountDialog(mk({ external: true, passkeySupported: true }, { enrol: { available: true, items } }));
    const e0 = stepsOf(extOf([]));
    assert.ok(e0.det && all(e0.det).some((d) => d.tag === 'summary') && e0.lis.length === 4, 'enrol howto');
    assert.strictEqual(e0.lis[0], cats[lang]['app.enrol.step.1']);
    assert.ok('open' in e0.det.attrs && e0.det.attrs.open !== false, 'open without credential');
    { const o = stepsOf(extOf([{ label: 'P' }])).det.attrs; assert.ok(!('open' in o) || o.open === false || o.open == null, 'closed with credential'); };
    const homeD = v.accountDialog(mk({ passkeySupported: true }, { passkeys: { available: true, items: [] } }));
    assert.strictEqual(stepsOf(homeD).lis[0], cats[lang]['app.passkey.step.1']);
    const forms = all(extOf([])).filter((d) => d.attrs && d.attrs['data-form'] === 'enrol');
    assert.ok(!all(forms[0]).some((d) => d.tag === 'details'), 'no details in the form');
    assert.ok(!JSON.stringify(extOf([])).includes('data-id'));
    const ef = all(forms[0]);
    assert.strictEqual(attrOf(ef, 'enr-pin').autocomplete, 'off');
    assert.strictEqual(attrOf(ef, 'enr-label').autocomplete, 'off');
    assert.strictEqual(attrOf(all(homeD), 'pk-label').autocomplete, 'off');
    assert.strictEqual(attrOf(all(homeD), 'pk-pin').autocomplete, 'current-password');
  }
  i18n.setMessages('de', cats.de);
  const fn = src.slice(src.indexOf('function addPasskey'), src.indexOf('function removePasskey'));
  assert.ok(fn.includes('navigator.credentials.create(') && !/localStorage|sessionStorage|\?code=/.test(fn));

  for (const s of servers) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log = realLog;
  console.log('face-code: ok');
})().catch((e) => { console.log = realLog; console.error(e); process.exit(1); });
