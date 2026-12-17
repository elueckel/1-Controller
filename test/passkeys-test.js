'use strict';
// Face ID (WebAuthn) step-up for unlocking flagged locks. A software authenticator builds the bytes by hand
// (COSE key, attestation object with fmt none, authData); nothing here touches a real device or network.
const assert = require('node:assert');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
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
const { validateRule } = require('../lib/rules/schema');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer } = require('../lib/web/user');
const { Passkeys, PasskeyError, contextFor, dnsNamesOf, cborItem } = require('../lib/core/passkeys');
const { unlocksAny, tileView } = require('../lib/panels/model');

const sha = (b) => crypto.createHash('sha256').update(b).digest();
const b64 = (b) => Buffer.from(b).toString('base64url');
const hex = (s) => Buffer.from(s.replace(/ /g, ''), 'hex');
const UP = 1; const UV = 4; const AT = 0x40;

// ---- software authenticator ------------------------------------------------------------------
function authenticator(kind) {
  const { publicKey, privateKey } = kind === 'ec' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = kind === 'ec'
    ? Buffer.concat([hex('a5 01 02 03 26 20 01 21 58 20'), Buffer.from(jwk.x, 'base64url'), hex('22 58 20'), Buffer.from(jwk.y, 'base64url')])
    : Buffer.concat([hex('a4 01 03 03 39 01 00 20 59 01 00'), Buffer.from(jwk.n, 'base64url'), hex('21 43 01 00 01')]);
  return { id: crypto.randomBytes(32), cose, privateKey, jwk, x: jwk.x || jwk.n };
}
const bstr = (b) => Buffer.concat([b.length < 24 ? Buffer.from([0x40 | b.length]) : b.length < 256 ? Buffer.from([0x58, b.length]) : Buffer.from([0x59, b.length >> 8, b.length & 255]), b]);
const tstr = (s) => Buffer.concat([Buffer.from([0x60 | s.length]), Buffer.from(s)]);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const authData = (rpId, { flags, counter = 0, cred }) => Buffer.concat([sha(rpId), Buffer.from([flags]), u32(counter), ...(cred ? [Buffer.alloc(16), Buffer.from([cred.id.length >> 8, cred.id.length & 255]), cred.id, cred.cose] : [])]);
const attObj = (ad, fmt = 'none') => Buffer.concat([Buffer.from([0xa3]), tstr('fmt'), tstr(fmt), tstr('attStmt'), Buffer.from([0xa0]), tstr('authData'), bstr(ad)]);
const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

// registration answer for options o (the JSON the server sent); override what a test wants to break
function create(a, o, { origin, rpId, flags = UP | UV | AT, fmt, counter = 0, hashOf } = {}) {
  const k = o.publicKey;
  const ad = authData(hashOf || rpId || k.rp.id, { flags, counter, cred: a });
  return { id: b64(a.id), type: 'public-key', response: { clientDataJSON: b64(clientData('webauthn.create', k.challenge, origin)), attestationObject: b64(attObj(ad, fmt)) } };
}
function get(a, o, { origin, flags = UP | UV, counter = 0, key, type = 'webauthn.get', id } = {}) {
  const k = o.publicKey;
  const cd = clientData(type, k.challenge, origin);
  const ad = authData(k.rpId, { flags, counter });
  const sig = crypto.sign('sha256', Buffer.concat([ad, sha(cd)]), key || a.privateKey);
  return { id: id || b64(a.id), type: 'public-key', response: { authenticatorData: b64(ad), clientDataJSON: b64(cd), signature: b64(sig) } };
}
const fails = (fn, reason) => assert.throws(fn, (e) => e instanceof PasskeyError && e.reason === reason, `expected ${reason}`);

(async () => {
  // ---- CBOR decoder limits ----
  assert.deepStrictEqual(cborItem(hex('a1 01 02'), 0, 0)[0], new Map([[1, 2]]));
  for (const bad of ['c1 01', 'f9 00 00', '9f 01 ff', '5f 41 00 ff', '1b 00 00 00 00 00 00 00 01', '82 01']) assert.throws(() => cborItem(hex(bad), 0, 0), PasskeyError, bad);
  assert.throws(() => cborItem(Buffer.from('81'.repeat(10) + '00', 'hex'), 0, 0), PasskeyError, 'depth');
  assert.strictEqual(contextFor('127.0.0.1:8821', true), null);
  assert.strictEqual(contextFor('[::1]:8821', true), null);
  assert.strictEqual(contextFor('home.example.test:8821', false), null, 'HTTP');
  assert.deepStrictEqual(contextFor('Home.Example.Test:8821', true), { rpId: 'home.example.test', origin: 'https://home.example.test:8821' });

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const item = (deviceId, capability, value) => ({ deviceId, channelIndex: 1, field: 'f', capability, name: deviceId, room: 'Flur', value });
  registry.sync('hm', [item('LOCK', 'lock', 'LOCKED'), item('LOCK2', 'lock', 'LOCKED'), item('LAMP', 'switch', false), item('LAMP2', 'switch', false)]);
  const eid = (d) => registry.idFor('hm', d, 1, 'f');
  const sent = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (e, target) => { sent.push({ deviceId: e.deviceId, value: target.value }); return { path: '/x' }; } });
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const ruleStore = new RuleStore({ db, bus });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, sleep: async () => {} });
  const mkRule = (name, actions, triggers = [{ type: 'manual' }]) => { const v = validateRule({ name, enabled: true, triggers, branches: [{ conditions: [], actions }] }, { registry, variables, groups, calendar, notify }); assert.ok(v.ok, JSON.stringify(v.errors)); return ruleStore.save(v.rule); };
  const openRule = mkRule('Open door', [{ type: 'lock', entityId: eid('LOCK'), targetLockState: 'UNLOCKED', label: 'Door' }]);
  const open2Rule = mkRule('Open door 2', [{ type: 'lock', entityId: eid('LOCK2'), targetLockState: 'UNLOCKED', label: 'Door 2' }]);
  const closeRule = mkRule('Close door', [{ type: 'lock', entityId: eid('LOCK'), targetLockState: 'LOCKED', label: 'Door' }]);
  const lampRule = mkRule('Lamp scene', [{ type: 'switch', entityId: eid('LAMP2'), on: true, label: 'Lamp' }]);
  const hookRule = mkRule('Hook door', [{ type: 'lock', entityId: eid('LOCK'), targetLockState: 'UNLOCKED', label: 'Door' }], [{ type: 'webhook', name: 'door' }]);

  let clock = 1700000000000;
  const pk = new Passkeys({ db, now: () => clock });
  const users = new Users({ db, bus });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const cleo = users.save({ name: 'Cleo', role: 'user', pin: '2345' });
  const dora = users.save({ name: 'Dora', role: 'user', pin: '3456' });
  const eve = users.save({ name: 'Eve', role: 'user', pin: '4567' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const ctx = { rpId: 'home.example.test', origin: 'https://home.example.test:8821' };

  // ---- unit: registration (deny cases first; every one consumes its challenge) ----
  const reg = (user, a, tok, over, opts = {}) => { const o = pk.registerOptions({ user, tokenId: tok, ctx }); return pk.register({ user, tokenId: tok, ctx, label: 'Phone', credential: create(a, o, { origin: ctx.origin, ...over }), ...opts }); };
  const A1 = authenticator('ec');
  fails(() => reg(anna, A1, 't1', { origin: 'https://evil.example.test' }), 'origin');
  fails(() => reg(anna, A1, 't1', { hashOf: 'evil.example.test' }), 'rpIdHash');
  fails(() => reg(anna, A1, 't1', { flags: UP | AT }), 'flags');
  fails(() => reg(anna, A1, 't1', { flags: UV | AT }), 'flags');
  fails(() => reg(anna, A1, 't1', { fmt: 'packed' }), 'fmt');
  const ob = pk.registerOptions({ user: anna, tokenId: 't1', ctx }); // challenge of another session
  fails(() => pk.register({ user: anna, tokenId: 't2', ctx, label: 'x', credential: create(A1, ob, { origin: ctx.origin }) }), 'binding');
  assert.strictEqual(pk.list(anna.id).length, 0, 'nothing was stored by a refused registration');
  const o1 = pk.registerOptions({ user: anna, tokenId: 't1', ctx });
  assert.deepStrictEqual(Object.keys(o1.publicKey).sort(), ['attestation', 'authenticatorSelection', 'challenge', 'excludeCredentials', 'pubKeyCredParams', 'rp', 'timeout', 'user']);
  assert.strictEqual(o1.publicKey.attestation, 'none');
  assert.strictEqual(o1.publicKey.authenticatorSelection.userVerification, 'required');
  const c1 = create(A1, o1, { origin: ctx.origin });
  pk.register({ user: anna, tokenId: 't1', ctx, label: 'Phone', credential: c1 });
  fails(() => pk.register({ user: anna, tokenId: 't1', ctx, label: 'Phone', credential: c1 }), 'challenge'); // replayed challenge
  fails(() => reg(anna, A1, 't1', {}), 'duplicate'); // same credential id again
  assert.strictEqual(pk.list(anna.id).length, 1);
  const o1b = pk.registerOptions({ user: anna, tokenId: 't1', ctx });
  assert.strictEqual(o1b.publicKey.excludeCredentials.length, 1, 'known credentials are excluded');
  // an expired registration challenge
  const oe = pk.registerOptions({ user: anna, tokenId: 't1', ctx });
  clock += 121000;
  fails(() => pk.register({ user: anna, tokenId: 't1', ctx, label: 'x', credential: create(authenticator('ec'), oe, { origin: ctx.origin }) }), 'expired');

  // ---- unit: assertions ----
  const ask = (user, tok, tile) => pk.assertionOptions({ user, tokenId: tok, tileId: tile, ctx });
  const ver = (user, tok, tile, assertion) => pk.verify({ user, tokenId: tok, tileId: tile, ctx, assertion });
  const good = (a, over) => { const o = ask(anna, 't1', 'tile-1'); return ver(anna, 't1', 'tile-1', get(a, o, { origin: ctx.origin, counter: 1, ...over })); };
  let o = ask(anna, 't1', 'tile-1');
  assert.deepStrictEqual(o.publicKey.allowCredentials, [{ type: 'public-key', id: b64(A1.id) }]);
  assert.strictEqual(o.publicKey.userVerification, 'required');
  assert.ok(ver(anna, 't1', 'tile-1', get(A1, o, { origin: ctx.origin, counter: 1 })), 'ES256 happy path');
  const replay = get(A1, o, { origin: ctx.origin, counter: 2 });
  fails(() => ver(anna, 't1', 'tile-1', replay), 'challenge'); // used challenge
  fails(() => good(A1, { key: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey, counter: 5 }), 'signature');
  fails(() => good(A1, { counter: 1 }), 'signCount'); // rollback (stored 1)
  assert.ok(good(A1, { counter: 7 }));
  fails(() => good(A1, { counter: 6 }), 'signCount');
  fails(() => good(A1, { flags: UP, counter: 9 }), 'flags'); // UV missing
  fails(() => good(A1, { flags: UV, counter: 9 }), 'flags'); // UP missing
  fails(() => good(A1, { origin: 'https://evil.example.test', counter: 9 }), 'origin');
  fails(() => good(A1, { type: 'webauthn.create', counter: 9 }), 'type');
  // a failed attempt uses the challenge up as well
  o = ask(anna, 't1', 'tile-1');
  fails(() => ver(anna, 't1', 'tile-1', get(A1, o, { origin: ctx.origin, counter: 9, key: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey })), 'signature');
  fails(() => ver(anna, 't1', 'tile-1', get(A1, o, { origin: ctx.origin, counter: 9 })), 'challenge');
  // bound to tile and session
  o = ask(anna, 't1', 'tile-1');
  fails(() => ver(anna, 't1', 'tile-2', get(A1, o, { origin: ctx.origin, counter: 9 })), 'binding');
  o = ask(anna, 't1', 'tile-1');
  fails(() => ver(anna, 't2', 'tile-1', get(A1, o, { origin: ctx.origin, counter: 9 })), 'binding');
  // another user's credential
  o = ask(cleo, 'tc', 'tile-1');
  fails(() => ver(cleo, 'tc', 'tile-1', get(A1, o, { origin: ctx.origin, counter: 9 })), 'credential');
  // expired
  o = ask(anna, 't1', 'tile-1');
  clock += 120001;
  fails(() => ver(anna, 't1', 'tile-1', get(A1, o, { origin: ctx.origin, counter: 9 })), 'expired');
  // wrong rp id hash inside authData
  o = ask(anna, 't1', 'tile-1');
  const wrongHash = get(A1, o, { origin: ctx.origin, counter: 9 });
  const ad0 = Buffer.from(wrongHash.response.authenticatorData, 'base64url');
  const forged = Buffer.concat([sha('evil.example.test'), ad0.subarray(32)]);
  const cdRaw = Buffer.from(wrongHash.response.clientDataJSON, 'base64url');
  fails(() => ver(anna, 't1', 'tile-1', { ...wrongHash, response: { ...wrongHash.response, authenticatorData: b64(forged), signature: b64(crypto.sign('sha256', Buffer.concat([forged, sha(cdRaw)]), A1.privateKey)) } }), 'rpIdHash');
  // 0 and 0 is allowed (iCloud Keychain); a counter that was non-zero may not fall back to 0
  const A0 = authenticator('ec');
  reg(cleo, A0, 'tc', {}); // counter 0
  const goodC = () => { const oc = ask(cleo, 'tc', 'tile-1'); return ver(cleo, 'tc', 'tile-1', get(A0, oc, { origin: ctx.origin, counter: 0 })); };
  assert.ok(goodC()); assert.ok(goodC());
  // revoked credential
  assert.strictEqual(pk.remove(anna.id, b64(A1.id)), true);
  o = ask(anna, 't1', 'tile-1');
  assert.deepStrictEqual(o.publicKey.allowCredentials, []);
  fails(() => ver(anna, 't1', 'tile-1', get(A1, o, { origin: ctx.origin, counter: 99 })), 'credential');
  assert.strictEqual(pk.remove(anna.id, b64(A1.id)), false);
  // RS256 happy path (RSA, PKCS1 v1.5)
  const AR = authenticator('rsa');
  reg(dora, AR, 'td', {});
  o = ask(dora, 'td', 'tile-1');
  assert.ok(ver(dora, 'td', 'tile-1', get(AR, o, { origin: ctx.origin, counter: 3 })), 'RS256 happy path');
  assert.strictEqual(pk.list(dora.id)[0].label, 'Phone');
  for (const row of JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'passkeys'").get().value)) assert.ok(row.publicKey.startsWith('-----BEGIN PUBLIC KEY-----') && !('privateKey' in row));
  // credentials of a deleted user are ignored and pruned on the next write
  users.delete(dora.id);
  assert.strictEqual(pk.list(dora.id).length, 0);
  pk.remove(cleo.id, 'none');
  pk.revokeUser(cleo.id);
  assert.strictEqual(JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'passkeys'").get().value).length, 0);
  // challenge store is bounded
  for (let i = 0; i < 230; i++) ask(cleo, 'tc', `tile-${i}`);
  assert.ok(pk.challenges.size <= 200);
  // restart drops challenges (fails closed)
  o = ask(cleo, 'tc', 'tile-x');
  assert.ok(new Passkeys({ db, now: () => clock }).challenges.size === 0);

  // ---- HTTPS user port ------------------------------------------------------------------------
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-passkey-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=home.example.test', '-addext', 'subjectAltName=DNS:home.example.test,IP:127.0.0.1'], { stdio: 'ignore' });
  const tls = { cert: fs.readFileSync(path.join(dir, 'c.pem')), key: fs.readFileSync(path.join(dir, 'k.pem')) };
  fs.rmSync(dir, { recursive: true, force: true });
  assert.deepStrictEqual(dnsNamesOf(tls.cert), ['home.example.test']);
  assert.deepStrictEqual(dnsNamesOf('not a certificate'), []);

  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const t = (label, link, extra) => ({ label, icon: 'light', visibleTo: 'household', link, ...extra });
  const page = panels.save({ name: 'Flur', rooms: ['Flur'], values: [], tiles: [
    t('Door', { type: 'entity', entityId: eid('LOCK'), action: 'toggle' }, { icon: 'lock' }),
    t('Door2', { type: 'entity', entityId: eid('LOCK2'), action: 'toggle' }, { icon: 'lock' }),
    t('Door fixed', { type: 'fixed', entityId: eid('LOCK'), value: 'UNLOCKED' }, { icon: 'lock' }),
    t('Door shut', { type: 'fixed', entityId: eid('LOCK'), value: 'LOCKED' }, { icon: 'lock' }),
    t('Open', { type: 'scene', ruleId: openRule.id }),
    t('Open2', { type: 'scene', ruleId: open2Rule.id }),
    t('Close', { type: 'scene', ruleId: closeRule.id }),
    t('Lamp scene', { type: 'scene', ruleId: lampRule.id }),
  ] });
  assert.ok(panels.publish(page.id).ok);
  const tid = (label) => page.draft.tiles.find((x) => x.label === label).id;

  pk.setFlag(eid('LOCK'), true);
  assert.deepStrictEqual([...pk.flagged()], [eid('LOCK')]);
  assert.ok(unlocksAny(openRule, pk.flagged()) && !unlocksAny(closeRule, pk.flagged()) && !unlocksAny(open2Rule, pk.flagged()));
  const logs = [];
  const mk = (withTls) => new Promise((r) => { const s = createUserServer({ users, panels, registry, variables, ruleStore, arbiter, runtime, bus, passkeys: pk, extraHosts: () => ['home.example.test'], ...(withTls ? { tls } : {}), log: (text, level, ev) => logs.push({ text, level, ev }), adminPort: 0, version: 'test' }); s.listen(0, '127.0.0.1', () => r(s)); });
  const sHttps = await mk(true);
  const sHttp = await mk(false);
  const responses = [];
  const call = (srv, method, p, { body, headers = {}, host } = {}) => new Promise((resolve, reject) => {
    const port = srv.address().port;
    const opt = { host: '127.0.0.1', port, method, path: p, rejectUnauthorized: false, headers: { Host: host || `home.example.test:${port}`, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Content-Length': body === undefined ? 0 : Buffer.byteLength(JSON.stringify(body)) }), ...headers } }; // DELETE: Node's client sends no length by itself
    const r = (srv === sHttps ? https : require('node:http')).request(opt, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } responses.push(d); resolve({ status: res.statusCode, headers: res.headers, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const A = '/api/v1/app';
  const login = async (u, pin) => { const r = await call(sHttps, 'POST', `${A}/login`, { body: { userId: u.id, pin, bearer: true } }); assert.strictEqual(r.status, 200); return { Authorization: `Bearer ${r.body.token}`, tokenId: users.resolve(r.body.token).tokenId, token: r.body.token }; };
  const hdr = (l) => ({ Authorization: l.Authorization });
  const H = await login(anna, '1234');
  const origin = (srv) => `https://home.example.test:${srv.address().port}`;
  const OR = origin(sHttps);

  // availability and who may use the routes
  assert.deepStrictEqual((await call(sHttps, 'GET', `${A}/passkeys`, { headers: hdr(H) })).body, { available: true, items: [] });
  assert.strictEqual((await call(sHttps, 'GET', `${A}/passkeys`, { headers: hdr(H), host: `127.0.0.1:${sHttps.address().port}` })).body.available, false, 'IP host');
  assert.strictEqual((await call(sHttps, 'POST', `${A}/passkeys/options`, { headers: hdr(H), host: `127.0.0.1:${sHttps.address().port}`, body: {} })).body.code, 'passkey.unavailable');
  const HT = await (async () => { const r = await call(sHttp, 'POST', `${A}/login`, { body: { userId: eve.id, pin: '4567', bearer: true } }); return { Authorization: `Bearer ${r.body.token}` }; })();
  assert.strictEqual((await call(sHttp, 'GET', `${A}/passkeys`, { headers: HT })).body.available, false, 'plain HTTP');
  const po = await call(sHttp, 'POST', `${A}/passkeys/options`, { headers: HT, body: {} });
  assert.strictEqual(po.status, 403); assert.strictEqual(po.body.code, 'passkey.unavailable');
  assert.strictEqual((await call(sHttps, 'GET', `${A}/passkeys`)).status, 401);
  const G = await login(gast, '');
  assert.strictEqual((await call(sHttps, 'GET', `${A}/passkeys`, { headers: hdr(G) })).status, 403, 'guest');
  assert.strictEqual((await call(sHttps, 'POST', `${A}/tiles/${tid('Door')}/challenge`, { headers: hdr(G), body: {} })).status, 403, 'guest challenge');
  const apiTok = users.createToken(anna.id, { kind: 'api', label: 'x', scopes: ['read', 'control', 'account'] }).token;
  const AT_ = { Authorization: `Bearer ${apiTok}` };
  assert.strictEqual((await call(sHttps, 'GET', `${A}/passkeys`, { headers: AT_ })).status, 403, 'API token');
  assert.strictEqual((await call(sHttps, 'POST', `${A}/passkeys/options`, { headers: AT_, body: {} })).status, 403);
  assert.strictEqual((await call(sHttps, 'POST', `${A}/tiles/${tid('Door')}/challenge`, { headers: AT_, body: {} })).status, 403, 'API token challenge');

  // registration over HTTP: wrong PIN counts toward the lockout and stores nothing
  const D = await login(dora, '3456').catch(() => null); // Dora was deleted above: login must fail
  assert.strictEqual(D, null);
  const E = await login(eve, '4567');
  let r = await call(sHttps, 'POST', `${A}/passkeys`, { headers: hdr(E), body: { label: 'Phone', pin: '0000', credential: {} } });
  assert.strictEqual(r.status, 403); assert.strictEqual(users.locks.get(eve.id).fails, 1, 'wrong PIN counts toward the lockout');
  assert.strictEqual(pk.list(eve.id).length, 0);
  // rate limit: 10 a minute per user (one used above)
  const codes = [];
  for (let i = 0; i < 10; i++) codes.push((await call(sHttps, 'POST', `${A}/passkeys/options`, { headers: hdr(E), body: {} })).status);
  assert.deepStrictEqual(codes, [200, 200, 200, 200, 200, 200, 200, 200, 200, 429]);

  // Anna: register with the right PIN
  const AE = authenticator('ec');
  const opt = (await call(sHttps, 'POST', `${A}/passkeys/options`, { headers: hdr(H), body: {} })).body;
  assert.ok(opt.publicKey && opt.publicKey.rp.id === 'home.example.test');
  r = await call(sHttps, 'POST', `${A}/passkeys`, { headers: hdr(H), body: { label: 'iPhone', pin: '1234', credential: create(AE, opt, { origin: OR }) } });
  assert.strictEqual(r.status, 201, r.text);
  assert.deepStrictEqual(Object.keys(r.body).sort(), ['id', 'label']);
  const list = (await call(sHttps, 'GET', `${A}/passkeys`, { headers: hdr(H) })).body;
  assert.deepStrictEqual(list.items.map((i) => [i.id, i.label]), [[b64(AE.id), 'iPhone']]);
  assert.deepStrictEqual(Object.keys(list.items[0]).sort(), ['createdAt', 'id', 'label', 'lastUsed']);

  // the app model: boolean flag only, no ids
  const model = (await call(sHttps, 'GET', `${A}/model`, { headers: hdr(H) })).body;
  const allTiles = model.panels.flatMap((p) => p.tiles);
  const flag = (l) => allTiles.find((x) => x.label === l).passkey;
  assert.deepStrictEqual(['Door', 'Door fixed', 'Open'].map(flag), [true, true, true]);
  assert.deepStrictEqual(['Door2', 'Door shut', 'Open2', 'Close', 'Lamp scene'].map(flag), [undefined, undefined, undefined, undefined, undefined]);
  const modelText = JSON.stringify(model);
  for (const id of [eid('LOCK'), eid('LOCK2'), openRule.id, closeRule.id]) assert.ok(!modelText.includes(id), 'no entity or rule id in the model');

  // press: no assertion -> refused, nothing reaches the arbiter
  const press = (tile, body = {}, hd = H) => call(sHttps, 'POST', `${A}/tiles/${tid(tile)}/press`, { headers: hdr(hd), body });
  const chal = (tile, hd = H) => call(sHttps, 'POST', `${A}/tiles/${tid(tile)}/challenge`, { headers: hdr(hd), body: {} });
  const settle = () => new Promise((rs) => setTimeout(rs, 80));
  const before = sent.length;
  for (const tile of ['Door', 'Door fixed', 'Open']) { r = await press(tile); assert.strictEqual(r.status, 403, tile); assert.strictEqual(r.body.code, 'passkey.required'); }
  r = await press('Door', { assertion: { id: 'x', response: {} } }); assert.strictEqual(r.status, 403);
  await settle();
  assert.strictEqual(sent.length, before, 'no arbiter call without a valid assertion');
  assert.deepStrictEqual(Object.keys(r.body).sort(), ['code', 'error']);

  // challenge only for protected tiles
  assert.strictEqual((await chal('Door2')).status, 400);
  assert.strictEqual((await chal('Lamp scene')).status, 400);
  assert.strictEqual((await call(sHttps, 'POST', `${A}/tiles/nope/challenge`, { headers: hdr(H), body: {} })).status, 404);

  // valid assertion -> the arbiter gets UNLOCKED
  let ch = (await chal('Door')).body;
  assert.deepStrictEqual(ch.publicKey.allowCredentials, [{ type: 'public-key', id: b64(AE.id) }]);
  let n = 1;
  r = await press('Door', { assertion: get(AE, ch, { origin: OR, counter: n++ }) });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(sent.slice(before).map((s) => [s.deviceId, s.value]), [['LOCK', 'UNLOCKED']]);
  // the same assertion again: challenge used up
  r = await press('Door', { assertion: get(AE, ch, { origin: OR, counter: n++ }) });
  assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.failed');
  // an assertion issued for another tile does not work here
  ch = (await chal('Door fixed')).body;
  r = await press('Door', { assertion: get(AE, ch, { origin: OR, counter: n++ }) });
  assert.strictEqual(r.body.code, 'passkey.failed');
  // bad signature
  ch = (await chal('Door')).body;
  r = await press('Door', { assertion: get(AE, ch, { origin: OR, counter: n++, key: crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey }) });
  assert.strictEqual(r.body.code, 'passkey.failed');
  await settle();
  assert.strictEqual(sent.length, before + 1, 'only the valid assertion reached the arbiter');

  // locking needs nothing
  registry.sync('hm', [item('LOCK', 'lock', 'UNLOCKED')]);
  r = await press('Door', { value: true });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(sent[sent.length - 1], { deviceId: 'LOCK', value: 'LOCKED' });
  registry.sync('hm', [item('LOCK', 'lock', 'LOCKED')]);
  r = await press('Door shut'); assert.notStrictEqual(r.status, 403, 'a fixed LOCKED tile needs no Face ID');
  // an unflagged lock behaves as before
  r = await press('Door2'); assert.strictEqual(r.status, 200, r.text);
  assert.strictEqual(sent[sent.length - 1].deviceId, 'LOCK2'); assert.strictEqual(sent[sent.length - 1].value, 'UNLOCKED');
  r = await press('Open2'); assert.strictEqual(r.status, 200, r.text);
  r = await press('Close'); assert.notStrictEqual(r.status, 403);
  r = await press('Lamp scene'); assert.strictEqual(r.status, 200);

  // an unlocking scene of a flagged lock needs the assertion
  ch = (await chal('Open')).body;
  r = await press('Open', { assertion: get(AE, ch, { origin: OR, counter: n++ }) });
  assert.strictEqual(r.status, 200, r.text); assert.strictEqual(r.body.status, 'started');
  await settle();
  // the rule ran (a manual override of the lock by the earlier press may skip the command itself, which is not what is tested here)
  assert.ok(ruleStore.queryLog({ ruleId: openRule.id }).rows.some((x) => x.verdict === 'fired' && /Door → UNLOCKED/.test(x.detail)));

  // per-tile Face ID: a scene button the admin flagged, whose rule only switches a lamp (no flagged lock involved)
  {
    const gRule = mkRule('Garage', [{ type: 'switch', entityId: eid('LAMP'), on: true, label: 'Garage' }]);
    const gPage = panels.save({ name: 'Garage', rooms: ['Flur'], values: [], tiles: [
      t('Garage A', { type: 'scene', ruleId: gRule.id }, { passkey: true }),
      t('Garage B', { type: 'scene', ruleId: gRule.id }, { passkey: true }),
    ] });
    assert.ok(panels.publish(gPage.id).ok);
    const gid = (l) => gPage.draft.tiles.find((x) => x.label === l).id;
    const gpress = (l, body = {}, hd = H, srv = sHttps) => call(srv, 'POST', `${A}/tiles/${gid(l)}/press`, { headers: hdr(hd), body });
    const gchal = (l, hd = H) => call(sHttps, 'POST', `${A}/tiles/${gid(l)}/challenge`, { headers: hdr(hd), body: {} });
    const gModel = (await call(sHttps, 'GET', `${A}/model`, { headers: hdr(H) })).body;
    assert.strictEqual(gModel.panels.flatMap((p) => p.tiles).find((x) => x.label === 'Garage A').passkey, true, 'tile flag shows in the model');
    assert.ok(!JSON.stringify(gModel).includes(gRule.id), 'no rule id in the model');
    const sentBefore = sent.length;
    const ran = () => ruleStore.queryLog({ ruleId: gRule.id }).rows.some((x) => x.verdict === 'fired');
    // no assertion: refused, nothing runs
    r = await gpress('Garage A'); assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.required');
    await settle();
    assert.ok(!ruleStore.get(gRule.id).lastFired && !ran() && sent.length === sentBefore, 'nothing ran without an assertion');
    // challenge of tile A used on tile B
    ch = (await gchal('Garage A')).body;
    r = await gpress('Garage B', { assertion: get(AE, ch, { origin: OR, counter: n++ }) });
    assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.failed');
    // expired challenge
    ch = (await gchal('Garage A')).body;
    clock += 121000;
    r = await gpress('Garage A', { assertion: get(AE, ch, { origin: OR, counter: n++ }) });
    assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.failed');
    // guest, API token, session without credential, plain HTTP: all refused, never silent
    assert.strictEqual((await gpress('Garage A', {}, G)).status, 403, 'guest');
    assert.strictEqual((await gpress('Garage A', {}, { Authorization: `Bearer ${apiTok}` })).body.code, 'passkey.unavailable', 'API token');
    const CL = await login(cleo, '2345');
    assert.strictEqual((await gpress('Garage A', {}, CL)).body.code, 'passkey.unavailable', 'no credential');
    r = await gpress('Garage A', {}, HT, sHttp); assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.unavailable', 'plain HTTP');
    await settle();
    assert.ok(!ran() && sent.length === sentBefore, 'still nothing ran');
    // bearer scene run refuses these tiles
    const gtok = users.createToken(anna.id, { kind: 'api', label: 'g', scopes: ['trigger'] }).token;
    assert.strictEqual((await call(sHttps, 'POST', `${A}/scenes/${gid('Garage A')}/run`, { headers: { Authorization: `Bearer ${gtok}` } })).status, 403, 'scene run of a Face ID button');
    // valid assertion, then replay
    ch = (await gchal('Garage A')).body;
    const good = get(AE, ch, { origin: OR, counter: n++ });
    r = await gpress('Garage A', { assertion: good });
    assert.strictEqual(r.status, 200, r.text); assert.strictEqual(r.body.status, 'started');
    await settle();
    assert.ok(ran(), 'the rule ran after Face ID');
    r = await gpress('Garage A', { assertion: good }); assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.failed');
    // an unflagged scene still gets no challenge
    assert.strictEqual((await chal('Lamp scene')).status, 400);
  }

  // bearer scene run and webhook: never for a flagged door
  const trig = users.createToken(anna.id, { kind: 'api', label: 'sc', scopes: ['trigger'] }).token;
  const TR = { Authorization: `Bearer ${trig}` };
  const ctrl = users.createToken(anna.id, { kind: 'api', label: 'ct', scopes: ['read', 'control'] }).token;
  const afterScene = sent.length;
  for (const h of [TR, { Authorization: `Bearer ${ctrl}` }]) assert.strictEqual((await call(sHttps, 'POST', `${A}/scenes/${tid('Open')}/run`, { headers: h })).status, 403, 'scene run of a protected door');
  assert.strictEqual((await call(sHttps, 'POST', `${A}/scenes/${tid('Lamp scene')}/run`, { headers: TR })).status, 200, 'other scenes still run');
  setSetting(db, 'webhooks', { allowUnlock: true });
  runtime.isReady = true;
  r = await call(sHttps, 'POST', `${A}/webhook/door`, { headers: TR });
  assert.strictEqual(r.status, 200); assert.ok(/Face ID/.test(r.text) || /Not run|Nicht/.test(r.text), r.text);
  await settle();
  assert.ok(!sent.slice(afterScene).some((s) => s.deviceId === 'LOCK'), 'no unlock by scene run or webhook');
  assert.ok(ruleStore.queryLog({ ruleId: hookRule.id }).rows.some((x) => /Face ID/.test(x.message)), 'rule_log row for the skipped webhook');
  pk.setFlag(eid('LOCK'), false);
  r = await call(sHttps, 'POST', `${A}/webhook/door`, { headers: TR });
  await settle();
  assert.ok(ruleStore.queryLog({ ruleId: hookRule.id }).rows.some((x) => x.verdict === 'fired'), 'without the flag allowUnlock decides again');
  pk.setFlag(eid('LOCK'), true);
  // chat never reaches a protected unlock: its press passes no Face ID context (and chat refuses locks before that)
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/userApi.js'), 'utf8');
  assert.ok(/press: \(id, b\) => pressTile\(auth, id, b, \{ actor, reason: 'via chat' \}\)/.test(src), 'chat press carries no pk');
  assert.ok(/if \(!pk\) return refuse\('passkey.required'/.test(src));

  // a variable chain to a flagged lock: every gate follows it
  {
    variables.save({ id: 'arrive', name: 'Arrive', type: 'boolean', value: 'false' });
    const setArrive = mkRule('Set arrive', [{ type: 'variable', varId: 'arrive', value: 'true' }]);
    mkRule('Hook arrive', [{ type: 'variable', varId: 'arrive', value: 'true' }], [{ type: 'webhook', name: 'arrive' }]);
    const aPage = panels.save({ name: 'Arrive', rooms: ['Flur'], values: [], tiles: [
      t('Arrive', { type: 'scene', ruleId: setArrive.id }, { visibleTo: 'everyone' }),
      t('Arrive auto', { type: 'automation', ruleId: setArrive.id }, { visibleTo: 'household' }),
    ] });
    assert.ok(panels.publish(aPage.id).ok);
    mkRule('Unlock on arrive', [{ type: 'lock', entityId: eid('LOCK'), targetLockState: 'UNLOCKED', label: 'Door' }], [{ type: 'event', entityId: 'var:arrive', op: '=', to: 'true' }]);
    const aid = (l) => aPage.draft.tiles.find((x) => x.label === l).id;
    const apress = (l, body = {}, hd = H) => call(sHttps, 'POST', `${A}/tiles/${aid(l)}/press`, { headers: hdr(hd), body });
    const aTiles = (await call(sHttps, 'GET', `${A}/model`, { headers: hdr(H) })).body.panels.flatMap((p) => p.tiles);
    for (const l of ['Arrive', 'Arrive auto']) assert.strictEqual(aTiles.find((x) => x.label === l).passkey, true, `${l}: model flag`);
    r = await apress('Arrive'); assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.required');
    r = await apress('Arrive auto', { value: true }); assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.required');
    assert.strictEqual((await apress('Arrive', {}, G)).status, 403, 'guest');
    r = await apress('Arrive', {}, { Authorization: `Bearer ${ctrl}` }); assert.strictEqual(r.body.code, 'passkey.unavailable', 'control token');
    assert.strictEqual((await call(sHttps, 'POST', `${A}/scenes/${aid('Arrive')}/run`, { headers: TR })).status, 403, 'trigger token');
    r = await call(sHttps, 'POST', `${A}/webhook/arrive`, { headers: TR });
    assert.ok(/Face ID/.test(r.text), r.text);
    assert.strictEqual(variables.get('arrive').value, false, 'nothing wrote the variable');
    const again = panels.save({ name: 'Arrive again', rooms: ['Flur'], values: [], tiles: [t('Arrive', { type: 'scene', ruleId: setArrive.id }, { visibleTo: 'everyone' })] });
    assert.ok(panels.publish(again.id).errors.some((e) => e.code === 'sceneUnlockVisibility'), 'not for everyone');
    const c = (await call(sHttps, 'POST', `${A}/tiles/${aid('Arrive')}/challenge`, { headers: hdr(H), body: {} })).body;
    r = await apress('Arrive', { assertion: get(AE, c, { origin: OR, counter: n++ }) });
    assert.strictEqual(r.status, 200, r.text); assert.strictEqual(r.body.status, 'started');
  }

  // remove (own only), audit rows, and a byte search for material that must not leak
  const E2 = await login(cleo, '2345');
  { const dd = await call(sHttps, 'DELETE', `${A}/passkeys/${encodeURIComponent(b64(AE.id))}`, { headers: hdr(E2), body: {} }); assert.strictEqual(dd.status, 404, dd.text); }
  assert.strictEqual((await call(sHttps, 'DELETE', `${A}/passkeys/${encodeURIComponent(b64(AE.id))}`, { headers: hdr(H), body: {} })).status, 200);
  assert.strictEqual((await press('Door')).body.code, 'passkey.unavailable', 'no credential left: fail closed, no PIN fallback');
  const codesLogged = new Set(logs.map((l) => l.ev && l.ev.code));
  for (const c of ['webauthn.added', 'webauthn.failed', 'webauthn.unlock', 'webauthn.removed']) assert.ok(codesLogged.has(c), c);
  const SECRETISH = /token|bearer\s|password|passkey|secret/i;
  for (const l of logs.filter((x) => x.ev && x.ev.code.startsWith('webauthn.'))) assert.ok(!SECRETISH.test(l.text), `audit text would be dropped: ${l.text}`);
  const logText = JSON.stringify(logs) + JSON.stringify(db.prepare('SELECT * FROM rule_log').all());
  for (const x of [AE.x, opt.publicKey.challenge, ch.publicKey.challenge, 'BEGIN PUBLIC KEY']) assert.ok(!logText.includes(x), `log leaks ${x.slice(0, 12)}`);
  for (const x of [AE.x, 'BEGIN PUBLIC KEY', 'publicKey":"-----']) assert.ok(!responses.some((y) => y.includes(x)), `response leaks ${x.slice(0, 12)}`);
  assert.ok(!logText.includes(b64(AE.id)), 'credential id is not logged');
  assert.ok(!responses.some((x) => /"pin"/.test(x) || x.includes('pin_hash')), 'PIN is never returned');

  // tileView without deps stays as before
  assert.strictEqual(tileView(page.draft.tiles[0], { registry, ruleStore }).passkey, undefined);
  // grace: the flag set is read fresh (admin change takes effect at once)
  pk.setFlag(eid('LOCK'), false);
  assert.strictEqual(tileView(page.draft.tiles[0], { registry, ruleStore, passkeyIds: pk.flagged() }).passkey, undefined);

  await Promise.all([sHttps, sHttp].map((s) => new Promise((rs) => { s.closeAllConnections && s.closeAllConnections(); s.close(rs); })));
  console.log('passkeys: ok');
})().catch((err) => { console.error(err); process.exit(1); });
