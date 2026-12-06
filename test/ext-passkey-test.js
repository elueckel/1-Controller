'use strict';
// Face ID (WebAuthn passkey) sign-in on the external port + signed writes (X-AC-Sig). Software authenticator, fake everything,
// loopback only, hostname is a placeholder. The tunnel-mode instance is plain HTTP like in tunnel-origin-test; the 9821 style instance is TLS.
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
const { ExtGuard, load: loadExternal } = require('../lib/core/extGuard');
const { Passkeys, PasskeyError, contextFor } = require('../lib/core/passkeys');
const { BOOT_MS, cleanJwk, thumbOf } = require('../lib/web/extLogin');
const { authenticator, create, get, UP, AT, b64 } = require('./fixtures/webauthn');

const HOST = 'ext.example.test';
const ORIGIN = `https://${HOST}`;
const PASSWORD = 'Correct-Horse-Battery-9';
const realLog = console.log;
const captured = [];
console.log = (...a) => { captured.push(a.join(' ')); }; // AC-AUTH lines: checked for secrets at the end
const app = (f) => import(pathToFileURL(path.join(__dirname, '../lib/web/app', f)).href);

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ext-passkey-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem'), '-days', '2', '-subj', '/CN=test', '-addext', `subjectAltName=DNS:${HOST}`], { stdio: 'ignore' });
  const pair = { cert: fs.readFileSync(path.join(tmp, 'c.pem')), key: fs.readFileSync(path.join(tmp, 'k.pem')) };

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
  const anna = users.save({ name: 'Anna', role: 'user', pin: '482915' });
  const bert = users.save({ name: 'Bert', role: 'user', pin: '593026' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  users.setPassword(anna.id, PASSWORD);
  setSetting(db, 'external', { maxFails: 20 });
  const guard = new ExtGuard({ db });
  const passkeys = new Passkeys({ db }); // enrolment (at home) is done through the module: the HTTP enrolment routes are proven to be 404 outside below
  const ctx = contextFor(HOST, true);
  assert.deepStrictEqual(Object.keys(ctx).sort(), ['origin', 'rpId']);
  const enrol = (user, a) => { const o = passkeys.registerOptions({ user, tokenId: 'home', ctx }); return passkeys.register({ user, tokenId: 'home', ctx, label: 'Phone', credential: create(a, o, { origin: ORIGIN }) }); };

  // ---- unit: users + passkeys ----------------------------------------------------------------------------
  assert.strictEqual(users.get(anna.id).extPasskey, false, 'off by default');
  assert.throws(() => users.setExtPasskey(gast.id, true), /guests/);
  assert.throws(() => users.setExtPasskey('nope', true), /unknown/);
  const A1 = authenticator('ec');
  enrol(anna, A1);
  const optsU = passkeys.loginOptions({ ctx, keyThumb: 'T1' });
  assert.strictEqual(optsU.publicKey.userVerification, 'required');
  assert.ok(!('allowCredentials' in optsU.publicKey), 'discoverable: no credential list');
  const reasonOf = (fn) => { try { fn(); } catch (e) { assert.ok(e instanceof PasskeyError); return e.reason; } return 'none'; };
  assert.strictEqual(reasonOf(() => passkeys.verifyLogin({ ctx, assertion: get(A1, optsU, { origin: ORIGIN }), keyThumb: 'T2' })), 'binding', 'another key thumbprint');
  const optsV = passkeys.loginOptions({ ctx, keyThumb: 'T1' });
  assert.strictEqual(reasonOf(() => passkeys.verifyLogin({ ctx, assertion: get(A1, optsV, { origin: ORIGIN }), keyThumb: 'T1', allow: () => false })), 'access');
  const optsW = passkeys.loginOptions({ ctx, keyThumb: 'T1' });
  assert.deepStrictEqual(passkeys.verifyLogin({ ctx, assertion: get(A1, optsW, { origin: ORIGIN }), keyThumb: 'T1' }), { userId: anna.id, credId: b64(A1.id) });
  const optsU2 = passkeys.loginOptions({ ctx, keyThumb: 'T1' });
  assert.strictEqual(reasonOf(() => passkeys.verifyLogin({ ctx, assertion: get(A1, optsU2, { origin: 'https://lan.example.test' }), keyThumb: 'T1' })), 'origin');
  const optsU3 = passkeys.loginOptions({ ctx, keyThumb: 'T1' });
  assert.strictEqual(reasonOf(() => passkeys.verifyLogin({ ctx, assertion: get(A1, optsU3, { origin: ORIGIN, flags: UP }), keyThumb: 'T1' })), 'flags', 'no user verification');
  assert.strictEqual(reasonOf(() => passkeys.verifyLogin({ ctx, assertion: get(A1, optsU3, { origin: ORIGIN }), keyThumb: 'T1' })), 'challenge', 'used up');
  // an unlock challenge cannot be used to sign in and the other way round
  const unlockOpt = passkeys.assertionOptions({ user: anna, tokenId: 'x', tileId: 'tile', ctx });
  assert.strictEqual(reasonOf(() => passkeys.verifyLogin({ ctx, assertion: get(A1, unlockOpt, { origin: ORIGIN }), keyThumb: undefined })), 'binding');
  // strict session key
  const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = kp.publicKey.export({ format: 'jwk' });
  assert.ok(cleanJwk(jwk) && thumbOf(cleanJwk(jwk)).length === 43);
  for (const bad of [null, [], { ...jwk, d: 'x' }, { ...jwk, kty: 'RSA' }, { ...jwk, crv: 'P-384' }, { ...jwk, x: 'AAAA' }, { ...jwk, extra: 1 }, { ...jwk, y: 5 }, { ...jwk, x: jwk.x.replace(/.$/, '!') }]) assert.strictEqual(cleanJwk(bad), null, JSON.stringify(bad));
  assert.strictEqual(cleanJwk(kp.privateKey.export({ format: 'jwk' })), null, 'a private key is refused');
  // grant off ends pk: sessions only; guest role change clears the grant
  users.setExtPasskey(bert.id, true);
  const s1 = users.createToken(bert.id, { kind: 'session', realm: 'ext', deviceId: 'pk:abc', pubkey: '{}' });
  const s2 = users.createToken(bert.id, { kind: 'session', realm: 'ext', deviceId: 'legacy-device' });
  assert.strictEqual(users.resolve(s1.token, 'ext').pubkey, '{}');
  assert.strictEqual(users.resolve(s2.token, 'ext').pubkey, null);
  users.setExtPasskey(bert.id, false);
  assert.strictEqual(users.resolve(s1.token, 'ext'), null, 'pk session ended');
  assert.ok(users.resolve(s2.token, 'ext'), 'legacy session stays');
  users.setExtPasskey(bert.id, true);
  users.save({ id: bert.id, name: 'Bert', role: 'guest' });
  assert.strictEqual(users.get(bert.id).extPasskey, false, 'a guest keeps no grant');
  users.save({ id: bert.id, name: 'Bert', role: 'user', pin: '593026' });

  // ---- servers ----------------------------------------------------------------------------------------
  const deps = { users, panels, registry, variables, ruleStore, arbiter, runtime, bus, log: (...a) => events.push(a), adminPort: 0, version: 'test' };
  const base = { settings: () => loadExternal(db), guard, adminOn: () => true };
  const tunnelSrv = createUserServer({ ...deps, passkeys, external: { ...base, tunnel: true, port: 443, clientIp: cfClientIp, names: () => [HOST] } });
  const directSrv = createUserServer({ ...deps, passkeys, tls: pair, external: { ...base, names: () => [HOST] } });
  const lanSrv = createUserServer({ ...deps, passkeys });
  const adminSrv = createAdminServer({ db, registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes: [createPanelsRoutes({ users, panels, registry, ruleStore, variables, passkeys })] });
  const servers = [tunnelSrv, directSrv, lanSrv, adminSrv];
  for (const s of servers) await new Promise((r) => s.listen(0, '127.0.0.1', r));

  const call = (srv, method, p, { host = HOST, headers = {}, body, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
    const tlsOn = srv === directSrv;
    const r = (tlsOn ? https : http).request({ host: '127.0.0.1', port: srv.address().port, method, path: p, agent: false, rejectUnauthorized: false, servername: HOST,
      headers: { Host: host, ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, headers: res.headers, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(payload);
  });
  const A = '/api/v1/app';
  let ipN = 10;
  const newIp = () => `198.51.100.${ipN++}`; // every scenario its own client address: failures must not ban the next one
  const cookieOf = (r) => ((r.headers['set-cookie'] || []).find((c) => c.startsWith('__Host-ac_ext=')) || '').split(';')[0];

  // a session key of the browser and the helpers that talk like the app does
  const mkKey = () => { const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }); const j = k.publicKey.export({ format: 'jwk' }); return { priv: k.privateKey, jwk: { kty: j.kty, crv: j.crv, x: j.x, y: j.y } }; };
  const options = (srv, key, ip, over = {}) => call(srv, 'POST', `${A}/login/passkey/options`, { headers: { 'cf-connecting-ip': ip }, body: { sessionKey: key.jwk }, ...over });
  const loginWith = async (auth, { srv = tunnelSrv, ip = newIp(), key = mkKey(), counter = 0, origin = ORIGIN, flags, sendKey } = {}) => {
    const o = await options(srv, key, ip);
    assert.strictEqual(o.status, 200, 'options');
    const assertion = get(auth, o.body, { origin, counter, ...(flags !== undefined ? { flags } : {}) });
    const r = await call(srv, 'POST', `${A}/login/passkey`, { headers: { 'cf-connecting-ip': ip }, body: { assertion, sessionKey: sendKey || key.jwk } });
    return { r, key, ip, assertion, opts: o.body };
  };
  const sigHeader = (key, method, url, body, { ts = Date.now(), nonce = crypto.randomBytes(16).toString('base64url'), signer = key } = {}) => {
    const data = `ac1\n${method}\n${url}\n${ts}\n${nonce}\n${crypto.createHash('sha256').update(body || '').digest('base64url')}`;
    return `${ts}.${nonce}.${crypto.sign('sha256', Buffer.from(data), { key: signer.priv, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  };
  const write = (srv, cookie, ip, key, { url = `${A}/lang`, method = 'PUT', body = { lang: 'de' }, signBody, header, sigOpts } = {}) => {
    const raw = JSON.stringify(body);
    const h = header === undefined && key ? sigHeader(key, method, url, signBody === undefined ? raw : signBody, sigOpts) : header;
    return call(srv, method, url, { raw, headers: { cookie, 'cf-connecting-ip': ip, ...(h ? { 'X-AC-Sig': h } : {}) } });
  };
  const rows = (ip) => db.prepare('SELECT event, reason, user_id FROM auth_log WHERE ip = ? ORDER BY id').all(ip);

  // ---- no grant / guest / unknown credential: the same 401 ---------------------------------------------------
  const nogrant = await loginWith(A1);
  assert.strictEqual(nogrant.r.status, 401);
  assert.deepStrictEqual(nogrant.r.body, { error: 'Sign-in failed.' }, 'identical failure body');
  assert.ok(!nogrant.r.headers['set-cookie'], 'no cookie');
  assert.ok(rows(nogrant.ip).some((x) => x.event === 'fail' && x.reason === 'no_access'));
  const unk = await loginWith(authenticator('ec'));
  assert.deepStrictEqual([unk.r.status, unk.r.body], [401, { error: 'Sign-in failed.' }]);
  assert.ok(rows(unk.ip).some((x) => x.reason === 'unknown_key'));
  const GA = authenticator('ec'); // a guest cannot have a grant; even a credential row of a guest never signs in
  setSetting(db, 'passkeys', [...JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'passkeys'").get().value), { id: b64(GA.id), userId: gast.id, label: 'x', publicKey: crypto.createPublicKey(GA.privateKey).export({ type: 'spki', format: 'pem' }), alg: -7, rpId: HOST, signCount: 0, createdAt: 1, lastUsed: null }]);
  db.prepare('UPDATE users SET ext_passkey = 1 WHERE id = ?').run(gast.id); // even forced by hand
  const g = await loginWith(GA);
  assert.deepStrictEqual([g.r.status, g.r.body], [401, { error: 'Sign-in failed.' }], 'guest');
  db.prepare('UPDATE users SET ext_passkey = 0 WHERE id = ?').run(gast.id);

  // ---- happy path -----------------------------------------------------------------------------------------------
  users.setExtPasskey(anna.id, true);
  const ok = await loginWith(A1);
  assert.strictEqual(ok.r.status, 200);
  assert.strictEqual(ok.r.body.user.name, 'Anna');
  const setc = ok.r.headers['set-cookie'];
  assert.strictEqual(setc.length, 1, 'a session cookie and nothing else');
  assert.ok(/^__Host-ac_ext=/.test(setc[0]) && /Secure/.test(setc[0]) && /HttpOnly/.test(setc[0]) && /SameSite=Strict/.test(setc[0]));
  assert.ok(!setc.some((c) => c.startsWith('__Secure-ac_dev=')), 'no device cookie');
  const sess = cookieOf(ok.r);
  const row = db.prepare("SELECT device_id, pubkey, realm FROM user_tokens WHERE user_id = ? AND device_id LIKE 'pk:%' ORDER BY created_at DESC, rowid DESC").get(anna.id);
  assert.strictEqual(row.device_id, `pk:${b64(A1.id)}`);
  assert.strictEqual(row.realm, 'ext');
  assert.deepStrictEqual(JSON.parse(row.pubkey), ok.key.jwk, 'the public session key is stored');
  assert.ok(rows(ok.ip).some((x) => x.event === 'login' && x.user_id === anna.id));
  assert.strictEqual((await call(tunnelSrv, 'GET', `${A}/me`, { headers: { cookie: sess, 'cf-connecting-ip': ok.ip } })).status, 200, 'unsigned GET works');
  // the session is Anna's and external: no tokens route, no enrolment
  for (const [m, p, b] of [['POST', 'passkeys/options', {}], ['POST', 'passkeys', { label: 'x', pin: '482915', credential: {} }], ['DELETE', 'passkeys/abc', {}], ['PUT', 'pin', {}], ['POST', 'tokens', {}]]) {
    for (const srv of [tunnelSrv, directSrv]) {
      const r = await call(srv, m, `${A}/${p}`, { headers: { cookie: sess, 'cf-connecting-ip': ok.ip }, ...(b ? { body: b } : {}) });
      assert.strictEqual(r.status, 404, `${m} ${p} stays at home`);
    }
  }

  // ---- signed writes ---------------------------------------------------------------------------------------------
  const ip = ok.ip;
  const unsigned = await write(tunnelSrv, sess, ip, null);
  assert.deepStrictEqual([unsigned.status, unsigned.body.code], [401, 'session.unsigned']);
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key)).status, 200, 'valid signature');
  const once = sigHeader(ok.key, 'PUT', `${A}/lang`, JSON.stringify({ lang: 'en' }));
  assert.strictEqual((await write(tunnelSrv, sess, ip, null, { body: { lang: 'en' }, header: once })).status, 200);
  assert.strictEqual((await write(tunnelSrv, sess, ip, null, { body: { lang: 'en' }, header: once })).status, 401, 'replayed header');
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key, { url: `${A}/lang?x=1`, header: sigHeader(ok.key, 'PUT', `${A}/lang`, JSON.stringify({ lang: 'de' })) })).status, 401, 'other path');
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key, { signBody: JSON.stringify({ lang: 'en' }) })).status, 401, 'changed body');
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key, { sigOpts: { ts: Date.now() + 61000 } })).status, 401, 'ts +61 s');
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key, { sigOpts: { ts: Date.now() - 61000 } })).status, 401, 'ts -61 s');
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key, { sigOpts: { ts: BOOT_MS - 1 } })).status, 401, 'stamped before this process started');
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key, { sigOpts: { signer: mkKey() } })).status, 401, 'another key');
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key, { header: 'garbage' })).status, 401, 'malformed');
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key, { sigOpts: { ts: Date.now() + 50000 } })).status, 200, 'inside the window');
  assert.strictEqual((await write(tunnelSrv, sess, ip, ok.key, { method: 'POST', url: `${A}/tiles/nope/press`, body: {} })).status, 404, 'a signed press passes the gate (unknown tile)');
  assert.ok(rows(ip).filter((x) => x.reason === 'sig').length >= 8 && rows(ip).filter((x) => x.reason === 'sig').every((x) => x.user_id === anna.id), 'failed signatures are in the attack log');
  // the nonce memory is capped: fail closed
  for (let i = 0; i < 260; i += 1) { const r = await write(tunnelSrv, sess, ip, ok.key, { body: { lang: i % 2 ? 'de' : 'en' } }); if (r.status !== 200) { assert.ok(i >= 250, `first refusal late (${i})`); assert.strictEqual(r.status, 401); break; } }
  // direct port (9821 style) takes the same signed writes with its own instance
  const dOk = await loginWith(A1, { srv: directSrv, ip: '127.0.0.1' });
  assert.strictEqual(dOk.r.status, 200);
  assert.strictEqual((await write(directSrv, cookieOf(dOk.r), '127.0.0.1', null)).status, 401);
  assert.strictEqual((await write(directSrv, cookieOf(dOk.r), '127.0.0.1', dOk.key)).status, 200);

  // ---- login denials -----------------------------------------------------------------------------------------------
  const rep = await loginWith(A1);
  assert.strictEqual(rep.r.status, 200);
  const again = await call(tunnelSrv, 'POST', `${A}/login/passkey`, { headers: { 'cf-connecting-ip': rep.ip }, body: { assertion: rep.assertion, sessionKey: rep.key.jwk } });
  assert.deepStrictEqual([again.status, again.body], [401, { error: 'Sign-in failed.' }], 'replayed assertion');
  const other = mkKey();
  assert.strictEqual((await loginWith(A1, { sendKey: other.jwk })).r.status, 401, 'another session key than at options');
  assert.strictEqual((await loginWith(A1, { origin: 'https://lan.example.test:8821' })).r.status, 401, 'LAN origin in clientData');
  assert.strictEqual((await loginWith(A1, { flags: UP })).r.status, 401, 'missing UV');
  assert.strictEqual((await loginWith(A1, { counter: 0, srv: tunnelSrv, ip: newIp() })).r.status, 200, 'iCloud style counters stay allowed');
  const badOpt = await call(tunnelSrv, 'POST', `${A}/login/passkey/options`, { headers: { 'cf-connecting-ip': newIp() }, body: { sessionKey: { ...ok.key.jwk, d: 'x' } } });
  assert.deepStrictEqual([badOpt.status, badOpt.body], [401, { error: 'Sign-in failed.' }], 'a JWK with a private part');
  assert.strictEqual((await call(tunnelSrv, 'POST', `${A}/login/passkey/options`, { headers: { 'cf-connecting-ip': newIp() }, raw: 'not json' })).status, 401);
  assert.ok(db.prepare("SELECT 1 FROM auth_log WHERE reason = 'malformed'").get());
  // LAN instance has no such route
  const lanTry = await call(lanSrv, 'POST', `${A}/login/passkey/options`, { host: '127.0.0.1', body: { sessionKey: ok.key.jwk } });
  assert.ok(lanTry.status >= 400 && !lanTry.headers['set-cookie'] && !lanTry.body.publicKey, 'the LAN port does not offer it');

  // ---- legacy password session stays unsigned ---------------------------------------------------------------------------
  const lipp = newIp();
  const pw = await call(tunnelSrv, 'POST', `${A}/login/password`, { headers: { 'cf-connecting-ip': lipp }, body: { name: 'Anna', password: PASSWORD } });
  assert.strictEqual(pw.status, 200);
  const pwCookie = cookieOf(pw);
  assert.strictEqual(db.prepare('SELECT pubkey FROM user_tokens WHERE token_hash IS NOT NULL AND device_id NOT LIKE ? AND user_id = ? AND realm = ? ORDER BY created_at DESC, rowid DESC').get('pk:%', anna.id, 'ext').pubkey, null);
  assert.strictEqual((await write(tunnelSrv, pwCookie, lipp, null)).status, 200, 'legacy session: unsigned write');
  assert.strictEqual((await call(tunnelSrv, 'GET', `${A}/me`, { headers: { cookie: pwCookie, 'cf-connecting-ip': lipp } })).status, 200);

  // ---- admin switch and revocation --------------------------------------------------------------------------------------------
  const adm = (m, p, b, raw) => call(adminSrv, m, p, { host: '127.0.0.1', ...(raw !== undefined ? { raw } : { body: b }) });
  assert.strictEqual((await adm('PUT', `/api/v1/users/${anna.id}/external`, { passkey: 'yes' })).status, 400);
  assert.strictEqual((await adm('PUT', `/api/v1/users/${anna.id}/external`, {})).status, 400);
  assert.strictEqual((await adm('PUT', `/api/v1/users/${anna.id}/external`, undefined, 'nope')).status, 400);
  assert.strictEqual((await adm('PUT', `/api/v1/users/${gast.id}/external`, { passkey: true })).status, 400, 'guest');
  assert.strictEqual((await adm('PUT', '/api/v1/users/nope/external', { passkey: true })).status, 404);
  assert.deepStrictEqual((await adm('PUT', `/api/v1/users/${anna.id}/external`, { passkey: false })).body, { passkey: false });
  assert.strictEqual((await call(tunnelSrv, 'GET', `${A}/me`, { headers: { cookie: sess, 'cf-connecting-ip': ip } })).status, 401, 'Face ID session ended');
  assert.strictEqual((await call(tunnelSrv, 'GET', `${A}/me`, { headers: { cookie: pwCookie, 'cf-connecting-ip': lipp } })).status, 200, 'legacy session untouched');
  assert.strictEqual((await loginWith(A1)).r.status, 401, 'switched off: no sign-in');
  assert.strictEqual((await adm('PUT', `/api/v1/users/${anna.id}/external`, { passkey: true })).status, 200);
  const re = await loginWith(A1);
  assert.strictEqual(re.r.status, 200);
  const reCookie = cookieOf(re.r);
  const lst = await adm('GET', '/api/v1/users');
  assert.strictEqual(lst.body.find((u) => u.id === anna.id).extPasskey, true);
  assert.deepStrictEqual((await adm('POST', `/api/v1/users/${anna.id}/revoke-passkeys`, {})).body, { revoked: 1 });
  assert.strictEqual((await call(tunnelSrv, 'GET', `${A}/me`, { headers: { cookie: reCookie, 'cf-connecting-ip': re.ip } })).status, 401, 'revoked: the session ends');
  const rv = await loginWith(A1);
  assert.strictEqual(rv.r.status, 401, 'revoked credential');
  assert.ok(rows(rv.ip).some((x) => x.reason === 'unknown_key'));
  // one credential removed (what DELETE passkeys/:id does at home) ends only its sessions
  enrol(anna, A1);
  const A2 = authenticator('ec');
  enrol(anna, A2);
  const s1b = await loginWith(A1);
  const s2b = await loginWith(A2);
  assert.ok(s1b.r.status === 200 && s2b.r.status === 200);
  passkeys.remove(anna.id, b64(A1.id));
  users.dropPasskeySessions(anna.id, b64(A1.id));
  assert.strictEqual((await call(tunnelSrv, 'GET', `${A}/me`, { headers: { cookie: cookieOf(s1b.r), 'cf-connecting-ip': s1b.ip } })).status, 401);
  assert.strictEqual((await call(tunnelSrv, 'GET', `${A}/me`, { headers: { cookie: cookieOf(s2b.r), 'cf-connecting-ip': s2b.ip } })).status, 200);

  // ---- bans and the brake -----------------------------------------------------------------------------------------------------------
  setSetting(db, 'external', { maxFails: 5 });
  const brakeBefore = guard.globalUntil;
  const bad = newIp();
  const junk = { assertion: { id: 'x', response: {} }, sessionKey: mkKey().jwk };
  for (let i = 0; i < 5; i += 1) assert.strictEqual((await call(tunnelSrv, 'POST', `${A}/login/passkey`, { headers: { 'cf-connecting-ip': bad }, body: junk })).status, 401);
  assert.ok(rows(bad).some((x) => x.event === 'ban'));
  assert.strictEqual((await call(tunnelSrv, 'POST', `${A}/login/passkey`, { headers: { 'cf-connecting-ip': bad }, body: junk })).status, 429);
  assert.strictEqual((await options(tunnelSrv, mkKey(), bad)).status, 429, 'options too');
  assert.strictEqual(guard.globalUntil, brakeBefore, 'the global brake is untouched');
  // many addresses failing with Face ID reasons never trip the brake; a password login elsewhere still works
  for (let i = 0; i < 40; i += 1) await call(tunnelSrv, 'POST', `${A}/login/passkey`, { headers: { 'cf-connecting-ip': `203.0.113.${i + 1}` }, body: junk });
  assert.strictEqual(guard.globalUntil, brakeBefore, 'still no brake');
  assert.strictEqual((await call(tunnelSrv, 'POST', `${A}/login/password`, { headers: { 'cf-connecting-ip': newIp() }, body: { name: 'Anna', password: PASSWORD } })).status, 200, 'password login not blocked by Face ID noise');
  // options limiter: 10 per minute per address
  setSetting(db, 'external', { maxFails: 20 });
  const lim = newIp();
  let last;
  for (let i = 0; i < 11; i += 1) last = await options(tunnelSrv, mkKey(), lim);
  assert.strictEqual(last.status, 429, 'options rate limit');

  // per-account wait: 3 wrong passwords, then 429; Face ID of the same person still signs in
  const wip = newIp();
  const pwTry = (password) => call(tunnelSrv, 'POST', `${A}/login/password`, { headers: { 'cf-connecting-ip': wip }, body: { name: 'Anna', password } });
  for (let i = 0; i < 3; i += 1) assert.strictEqual((await pwTry('wrong-password-x')).status, 401);
  assert.strictEqual((await pwTry('wrong-password-x')).status, 429, 'account wait');
  assert.strictEqual((await loginWith(A2)).r.status, 200, 'Face ID unaffected by the account wait');
  guard.clearNames();
  // shared internal address (Docker NAT) behind the tunnel header: never banned, options limit 60/min
  const NAT = '10.88.0.46';
  for (let i = 0; i < 5; i += 1) assert.strictEqual((await call(tunnelSrv, 'POST', `${A}/login/passkey`, { headers: { 'cf-connecting-ip': NAT }, body: junk })).status, 401);
  assert.strictEqual(guard.blockedFor(NAT, { password: false }), 0);
  for (let i = 0; i < 10; i += 1) assert.strictEqual((await options(tunnelSrv, mkKey(), NAT)).status, 200);
  assert.strictEqual((await options(tunnelSrv, mkKey(), NAT)).status, 200, '11th options request passes on a shared address');
  for (let i = 11; i < 60; i += 1) await options(tunnelSrv, mkKey(), NAT);
  assert.strictEqual((await options(tunnelSrv, mkKey(), NAT)).status, 429, '61st options request');

  // ---- no secret anywhere ----------------------------------------------------------------------------------------------------------------
  const secrets = [ok.key.jwk.x, ok.key.jwk.y, ok.assertion.response.signature, ok.assertion.response.clientDataJSON, ok.opts.publicKey.challenge, sess.split('=')[1], pwCookie.split('=')[1], PASSWORD, '482915', b64(A1.id)];
  const dump = JSON.stringify({ captured, events, log: db.prepare('SELECT * FROM auth_log').all(), ok: ok.r.body, bad: again.body, nogrant: nogrant.r.body });
  for (const s of secrets) assert.ok(!dump.includes(s), `a secret leaked: ${String(s).slice(0, 6)}...`);
  assert.ok(!JSON.stringify(ok.r.body).includes('pk:'), 'the response carries no credential id');
  assert.ok(!db.prepare("SELECT 1 FROM settings WHERE key = 'external' AND value LIKE '%pin%'").get());

  // ---- views: button, fold, no ids, DE != EN ---------------------------------------------------------------------------------------------------
  const v = await app('views.mjs');
  const vm = await app('vm.mjs');
  const i18n = await app('i18n.mjs');
  const core = require('../lib/core/i18n');
  const cats = { de: core.readModuleJson('i18n-de.mjs'), en: core.readModuleJson('i18n-en.mjs') };
  const walk = (d, f) => { if (typeof d === 'string') return; f(d); d.children.forEach((c) => walk(c, f)); };
  const all = (r) => { const out = []; walk(r, (d) => out.push(d)); return out; };
  const text = (d) => (typeof d === 'string' ? d : d.children.map(text).join(''));
  const bvm = { users: [], hasGuest: false, selected: null, error: '', external: true, device: false, deviceName: '' };
  const KEYS = ['app.login.ext.faceId', 'app.login.ext.faceIdHint', 'app.login.ext.passwordFold', 'app.login.ext.again', 'app.login.ext.faceIdUnsupported', 'app.passkey.away', 'ext.person.passkey', 'ext.person.passkey.hint', 'ext.person.pwLegacy', 'ext.why.passkey', 'ext.why.unknown_key', 'ext.why.sig'];
  for (const k of KEYS) assert.ok(cats.de[k] && cats.en[k] && cats.de[k] !== cats.en[k], `${k} differs DE/EN`);
  for (const lang of ['de', 'en']) {
    i18n.setMessages(lang, cats[lang]);
    for (const screen of [bvm, { ...bvm, device: true, deviceName: 'Anna' }]) {
      const s = v.loginScreen(screen);
      const nodes = all(s);
      const b = nodes.find((d) => d.tag === 'button' && d.attrs['data-act'] === 'extpasskey');
      assert.ok(b && b.attrs['aria-disabled'] === 'true' && text(b) === cats[lang]['app.login.ext.faceId'], `${lang} Face ID button, disabled until the challenge`);
      assert.ok(!JSON.stringify(s).includes('data-id'), 'no id on the screens');
    }
    const s = v.loginScreen(bvm);
    const fold = all(s).find((d) => d.tag === 'details');
    assert.ok(fold && text(fold).includes(cats[lang]['app.login.ext.passwordFold']) && all(fold).some((d) => d.attrs && d.attrs['data-form'] === 'extpw'), `${lang} password fold`);
    assert.ok(text(v.loginScreen({ ...bvm, faceId: false })).includes(cats[lang]['app.login.ext.faceIdUnsupported']));
  }
  i18n.setMessages('de', cats.de);
  assert.strictEqual(vm.extCodeText({ code: 'session.unsigned' }), cats.de['app.login.ext.again']);
  for (const lang of ['de', 'en']) for (const k of Object.keys(cats[lang])) if (KEYS.includes(k)) assert.deepStrictEqual((cats[lang][k].match(/\{\w+\}/g) || []), (cats[lang === 'de' ? 'en' : 'de'][k].match(/\{\w+\}/g) || []), `${k} placeholders`);
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  assert.ok(/X-AC-Sig/.test(src) && /indexedDB\.open\('ac-ext'/.test(src) && /extractable|generateKey\(\{ name: 'ECDSA', namedCurve: 'P-256' \}, false/.test(src), 'the key is non-extractable');
  assert.ok(!/innerHTML/.test(src), 'no innerHTML');

  for (const s of servers) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log = realLog;
  console.log('ext-passkey: ok');
})().catch((e) => { console.log = realLog; console.error(e); process.exit(1); });
