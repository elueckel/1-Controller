'use strict';
// Shortcuts and tokens from outside (owner decision 2026-12-10, docs/OWNER-NOTES.md): the admin switch external.shortcuts (default off),
// tokens created outside (user_tokens.via), trigger-only, never unlocking, own rate limits, address ban on bad bearers.
// Fake everything, loopback only, placeholder host names, software authenticator. Setup as in face-code-test.js.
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
const { openDb, setSetting, getSetting } = require('../lib/core/db');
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
const { createExternalRoutes } = require('../lib/web/externalRoutes');
const { ExtGuard, load: loadExternal, DEFAULTS } = require('../lib/core/extGuard');
const { Passkeys, contextFor } = require('../lib/core/passkeys');
const { Backups, applyStagedRestore } = require('../lib/core/backup');
const { TimeSeriesStore } = require('../lib/history/store');
const { authenticator, create, get } = require('./fixtures/webauthn');
const core = require('../lib/core/i18n');

const HOST = 'ext.example.test';
const ORIGIN = `https://${HOST}`;
const PASSWORD = 'Correct-Horse-Battery-9';
const realLog = console.log;
const captured = [];
console.log = (...a) => { captured.push(a.join(' ')); };
const app = (f) => import(pathToFileURL(path.join(__dirname, '../lib/web/app', f)).href);
// the rate-limit windows are module-level in userApi.js: a clock offset (instead of a minute of waiting) starts a fresh window
const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;
const newMinute = () => { skew += 61000; };

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ext-shortcuts-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(tmp, 'k.pem'), '-out', path.join(tmp, 'c.pem'), '-days', '2', '-subj', '/CN=test', '-addext', `subjectAltName=DNS:${HOST}`], { stdio: 'ignore' });
  const pair = { cert: fs.readFileSync(path.join(tmp, 'c.pem')), key: fs.readFileSync(path.join(tmp, 'k.pem')) };

  assert.strictEqual(DEFAULTS.shortcuts, false, 'off by default');
  assert.strictEqual(loadExternal(openDb(':memory:')).shortcuts, false);

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const item = (deviceId, capability, value) => ({ deviceId, channelIndex: 1, field: 'f', capability, name: deviceId, room: 'Flur', value });
  registry.sync('hm', [item('LAMP', 'switch', false), item('LOCK1', 'lock', 'LOCKED'), item('LOCK2', 'lock', 'LOCKED')]);
  const eid = (d) => registry.idFor('hm', d, 1, 'f');
  const sent = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (e, target) => { sent.push({ deviceId: e.deviceId, target }); return { path: '/x' }; } });
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const ruleStore = new RuleStore({ db, bus });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, sleep: async () => {} });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const rule = (name, actions, { triggers = [{ type: 'manual' }], conditions = [] } = {}) => ruleStore.save({ name, enabled: true, triggers, branches: [{ conditions, actions }] });
  const unlock = (d) => ({ type: 'lock', entityId: eid(d), targetLockState: 'UNLOCKED', label: 'Door' });
  const lampAct = { type: 'switch', entityId: eid('LAMP'), on: true, label: 'L' };
  const openRule = rule('Open door', [unlock('LOCK1')]);
  const lampRule = rule('Light', [lampAct]);
  const varSet = rule('Set flag', [{ type: 'variable', varId: 'flag', value: true }]); // writes a variable that an unlocking rule reads
  rule('Open on flag', [unlock('LOCK2')], { triggers: [{ type: 'manual' }], conditions: [{ kind: 'variable', varId: 'flag', op: '==', value: true }] });
  rule('Door hook', [unlock('LOCK2')], { triggers: [{ type: 'webhook', name: 'door' }] });
  rule('Light hook', [lampAct], { triggers: [{ type: 'webhook', name: 'light', reply: 'Lights on' }] });
  const t = (label, link, extra) => ({ label, icon: 'light', visibleTo: 'household', link, ...extra });
  const pg = panels.save({ name: 'Flur', rooms: ['Flur'], values: [], tiles: [
    t('Scene lamp', { type: 'scene', ruleId: lampRule.id }),
    t('Scene open', { type: 'scene', ruleId: openRule.id }),
    t('Scene flag', { type: 'scene', ruleId: varSet.id }),
    t('Scene pk', { type: 'scene', ruleId: lampRule.id }, { passkey: true }),
    t('Scene admin', { type: 'scene', ruleId: lampRule.id }, { visibleTo: 'admins' }),
  ] });
  assert.ok(panels.publish(pg.id).ok, JSON.stringify(panels.publish(pg.id)));
  const tid = (label) => pg.draft.tiles.find((x) => x.label === label).id;
  await runtime.ready();

  const events = [];
  const alerts = [];
  const ext = (over = {}) => setSetting(db, 'external', { maxFails: 20, globalMax: 1000, ...over });
  ext();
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
  const auth = createAuth({ db });
  const deps = { users, panels, registry, variables, ruleStore, arbiter, runtime, bus, log: (...a) => events.push(a), adminPort: 0, version: 'test' };
  const base = { settings: () => loadExternal(db), guard, adminOn: () => true };
  const tunnelSrv = createUserServer({ ...deps, passkeys, external: { ...base, tunnel: true, port: 443, clientIp: cfClientIp, names: () => [HOST] } });
  const directSrv = createUserServer({ ...deps, passkeys, tls: pair, external: { ...base, names: () => [HOST] } });
  const lanSrv = createUserServer({ ...deps, passkeys });
  const listener = { status: () => ({}), apply: async () => ({}) };
  const adminSrv = createAdminServer({ db, registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createExternalRoutes({ db, guard, listener, auth, users })] });
  const servers = [tunnelSrv, directSrv, lanSrv, adminSrv];
  for (const s of servers) await new Promise((r) => s.listen(0, '127.0.0.1', r));

  const seen = [];
  const call = (srv, method, p, { host = HOST, headers = {}, body, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
    const r = (srv === directSrv ? https : http).request({ host: '127.0.0.1', port: srv.address().port, method, path: p, agent: false, rejectUnauthorized: false, servername: HOST,
      headers: { Host: host, ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(method !== 'GET' ? { 'Content-Length': Buffer.byteLength(payload || '') } : {}), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } if (!(method === 'POST' && /\/tokens$/.test(p) && res.statusCode === 201)) seen.push(d); resolve({ status: res.statusCode, headers: res.headers, body: b, text: d }); });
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
  const failRows = (ip, reason) => db.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE event = 'fail' AND ip = ? AND reason = ?").get(ip, reason).n;
  const via = (srv, ip) => (srv === directSrv ? {} : { 'cf-connecting-ip': ip });
  const settle = () => new Promise((r) => setTimeout(r, 40));

  // password / PIN session
  const sessionOf = async (srv, user) => {
    const ip = srv === directSrv ? '127.0.0.1' : newIp();
    const r = await call(srv, 'POST', `${A}/login/password`, { headers: via(srv, ip), body: { name: user.name, password: PASSWORD } });
    assert.strictEqual(r.status, 200, 'password login');
    return { srv, ip, cookie: cookieOf(r), headers: { cookie: cookieOf(r), ...via(srv, ip) } };
  };
  // Face ID session on the tunnel instance: a credential, the sign-in, signed writes
  const mkKey = () => { const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }); const j = k.publicKey.export({ format: 'jwk' }); return { priv: k.privateKey, jwk: { kty: j.kty, crv: j.crv, x: j.x, y: j.y } }; };
  const ctx = contextFor(HOST, true);
  const faceSession = async (user) => {
    const D = authenticator('ec');
    passkeys.register({ user, tokenId: 'seed', ctx, label: 'Phone', credential: create(D, passkeys.registerOptions({ user, tokenId: 'seed', ctx }), { origin: ORIGIN }) });
    const key = mkKey();
    const ip = newIp();
    const o = await call(tunnelSrv, 'POST', `${A}/login/passkey/options`, { headers: { 'cf-connecting-ip': ip }, body: { sessionKey: key.jwk } });
    const r = await call(tunnelSrv, 'POST', `${A}/login/passkey`, { headers: { 'cf-connecting-ip': ip }, body: { assertion: get(D, o.body, { origin: ORIGIN }), sessionKey: key.jwk } });
    assert.strictEqual(r.status, 200, 'Face ID sign-in');
    const s = { srv: tunnelSrv, ip, key, D, cookie: cookieOf(r), n: 0 };
    s.assert = (opts) => get(D, opts, { origin: ORIGIN, counter: (s.n += 1) });
    s.send = (method, url, body, { sign = true } = {}) => {
      const raw = JSON.stringify(body === undefined ? {} : body);
      const ts = Date.now();
      const nonce = crypto.randomBytes(16).toString('base64url');
      const data = `ac1\n${method}\n${url}\n${ts}\n${nonce}\n${crypto.createHash('sha256').update(raw).digest('base64url')}`;
      const sig = `${ts}.${nonce}.${crypto.sign('sha256', Buffer.from(data), { key: key.priv, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
      return call(tunnelSrv, method, url, { raw, headers: { cookie: s.cookie, 'cf-connecting-ip': ip, ...(sign ? { 'X-AC-Sig': sig } : {}) } });
    };
    return s;
  };
  const trig = (user, v = 'external', scopes = ['trigger']) => users.createToken(user.id, { kind: 'api', label: 'T', scopes, via: v });
  const run = (srv, tok, p, ip = newIp(), headers = {}) => call(srv, 'POST', `${A}/${p}`, { headers: { ...via(srv, ip), ...(tok ? { Authorization: `Bearer ${tok.token}` } : {}), ...headers } });
  const sceneRun = (label) => `scenes/${encodeURIComponent(tid(label))}/run`;
  const FAMILY = [['GET', 'tokens'], ['POST', 'tokens'], ['DELETE', 'tokens/x'], ['POST', 'tokens/challenge'], ['GET', 'shortcuts'], ['POST', 'webhook/light'], ['POST', sceneRun('Scene lamp')]];

  const anna = mkPerson();
  const SD = await sessionOf(directSrv, anna);
  const ST = await sessionOf(tunnelSrv, anna);
  const good = trig(anna);

  // ---- switch off: the whole family 404 before any auth, whatever is presented -----------------------------------
  for (const [m, p] of FAMILY) {
    for (const [srv, S] of [[directSrv, SD], [tunnelSrv, ST]]) {
      const ip = newIp();
      for (const headers of [via(srv, ip), S.headers, { ...via(srv, ip), Authorization: `Bearer ${good.token}` }]) assert.strictEqual((await call(srv, m, `${A}/${p}`, { headers, ...(m === 'GET' ? {} : { body: {} }) })).status, 404, `${m} ${p} while the switch is off`);
    }
  }
  assert.strictEqual(failRows('127.0.0.1', 'bad_token'), 0, 'a 404 is no failure');
  // admin: the switch needs the admin password (it is off here) and nothing is stored on the refusal
  const no = await adm('PUT', '/api/v1/settings/external', { shortcuts: true });
  assert.deepStrictEqual([no.status, no.body.code], [409, 'external.adminPasswordOff']);
  assert.strictEqual(loadExternal(db).shortcuts, false, 'nothing stored');
  assert.strictEqual((await adm('PUT', '/api/v1/settings/external', { shortcuts: false })).status, 200, 'switching off needs no password');
  assert.strictEqual((await adm('PUT', '/api/v1/settings/external', { shortcuts: 'yes' })).status, 400, 'boolean only');

  // ---- switch on: PIN change and Face ID management stay home-only; the LAN port has no challenge route -----------------
  ext({ shortcuts: true });
  for (const [srv, S] of [[directSrv, SD], [tunnelSrv, ST]]) {
    for (const [m, p] of [['PUT', 'pin'], ['POST', 'passkeys'], ['POST', 'passkeys/options'], ['DELETE', 'passkeys/x']]) assert.strictEqual((await call(srv, m, `${A}/${p}`, { headers: S.headers, body: {} })).status, 404, `${m} ${p} with the switch on`);
  }
  const lanH = (extra = {}) => ({ host: '127.0.0.1', ...extra });
  assert.strictEqual((await call(lanSrv, 'POST', `${A}/tokens/challenge`, lanH({ body: {} }))).status, 404, 'LAN: no such route');

  // ---- token creation: trigger only, step-up by the sign-in of the session -----------------------------------------------
  const before = users.apiTokens(anna.id).length;
  for (const scopes of [['read'], ['read', 'control']]) {
    const r = await call(directSrv, 'POST', `${A}/tokens`, { headers: SD.headers, body: { label: 'x', scopes, pin: PINS[anna.id] } });
    assert.deepStrictEqual([r.status, r.body.code], [403, 'external.triggerOnly'], JSON.stringify(scopes));
  }
  assert.strictEqual(users.apiTokens(anna.id).length, before, 'nothing stored');
  assert.strictEqual((await call(directSrv, 'POST', `${A}/tokens`, { headers: SD.headers, body: { label: 'x', scopes: ['trigger'] } })).status, 400, 'PIN missing');
  assert.strictEqual((await call(directSrv, 'POST', `${A}/tokens`, { headers: SD.headers, body: { label: 'x', scopes: ['trigger'], pin: 'x'.repeat(65) } })).status, 400);
  assert.strictEqual((await call(directSrv, 'POST', `${A}/tokens`, { headers: { cookie: 'x' }, body: { label: 'x', scopes: ['trigger'], pin: '1' } })).status, 401, 'no session');
  const bp = await call(directSrv, 'POST', `${A}/tokens`, { headers: SD.headers, body: { label: 'x', scopes: ['trigger'], pin: '000000' } });
  assert.strictEqual(bp.status, 403, 'wrong PIN is 403, not 401');
  assert.ok(db.prepare("SELECT 1 FROM auth_log WHERE event = 'fail' AND reason = 'bad_pin' AND user_id = ?").get(anna.id), 'wrong PIN is logged');
  const mk1 = await call(directSrv, 'POST', `${A}/tokens`, { headers: SD.headers, body: { label: 'Siri away', scopes: ['trigger'], pin: PINS[anna.id] } });
  assert.strictEqual(mk1.status, 201, mk1.text);
  assert.deepStrictEqual(Object.keys(mk1.body).sort(), ['id', 'label', 'scopes', 'token']);
  const outside = [mk1.body.token];
  assert.strictEqual(db.prepare('SELECT via FROM user_tokens WHERE id = ?').get(mk1.body.id).via, 'external');
  assert.ok(rowsOf('token_created').some((r) => r.user_id === anna.id), 'creation is logged');
  const listed = await call(directSrv, 'GET', `${A}/tokens`, { headers: SD.headers });
  assert.strictEqual(listed.body.tokens.find((x) => x.id === mk1.body.id).via, 'external');
  // a PIN lockout answers 429 with retryAfterSec (shared lockout)
  const lk = mkPerson();
  const SL = await sessionOf(directSrv, lk);
  let lastR;
  for (let i = 0; i < 6; i += 1) lastR = await call(directSrv, 'POST', `${A}/tokens`, { headers: SL.headers, body: { label: 'x', scopes: ['trigger'], pin: '000000' } });
  assert.strictEqual(lastR.status, 429);
  assert.ok(lastR.body.retryAfterSec > 0 && lastR.headers['retry-after']);
  assert.strictEqual((await call(directSrv, 'POST', `${A}/tokens`, { headers: SL.headers, body: { label: 'x', scopes: ['trigger'], pin: PINS[lk.id] } })).status, 429, 'even the right PIN waits');
  guard.fails.clear();
  // a PIN session has no Face ID challenge
  assert.deepStrictEqual((await call(directSrv, 'POST', `${A}/tokens/challenge`, { headers: SD.headers, body: {} })).body.code, 'passkey.unavailable');
  // Face ID session: assertion with its own purpose
  const fid = mkPerson();
  const SF = await faceSession(fid);
  const unsigned = await SF.send('POST', `${A}/tokens`, { label: 'x', scopes: ['trigger'] }, { sign: false });
  assert.deepStrictEqual([unsigned.status, unsigned.body.code], [401, 'session.unsigned']);
  const nA = await SF.send('POST', `${A}/tokens`, { label: 'x', scopes: ['trigger'], pin: PINS[fid.id] });
  assert.deepStrictEqual([nA.status, nA.body.code], [403, 'passkey.required'], 'a PIN does not replace Face ID on a Face ID session');
  const ch1 = await SF.send('POST', `${A}/tokens/challenge`, {});
  assert.strictEqual(ch1.status, 200, ch1.text);
  const bogus = await SF.send('POST', `${A}/tokens`, { label: 'x', scopes: ['trigger'], assertion: { id: 'nope', type: 'public-key', response: {} } });
  assert.deepStrictEqual([bogus.status, bogus.body.code], [403, 'passkey.failed']);
  assert.ok(db.prepare("SELECT 1 FROM auth_log WHERE event = 'fail' AND reason = 'passkey' AND user_id = ?").get(fid.id), 'passkey failure is logged');
  // an assertion made for an unlock tile cannot be reused here
  const tc = await SF.send('POST', `${A}/tiles/${encodeURIComponent(tid('Scene pk'))}/challenge`, {});
  assert.strictEqual(tc.status, 200, tc.text);
  const reuse = await SF.send('POST', `${A}/tokens`, { label: 'x', scopes: ['trigger'], assertion: SF.assert(tc.body) });
  assert.deepStrictEqual([reuse.status, reuse.body.code], [403, 'passkey.failed'], 'tile challenge is not a token challenge');
  assert.strictEqual(users.apiTokens(fid.id).length, 0);
  const ch2 = await SF.send('POST', `${A}/tokens/challenge`, {});
  const mk2 = await SF.send('POST', `${A}/tokens`, { label: 'Siri tunnel', scopes: ['trigger'], assertion: SF.assert(ch2.body) });
  assert.strictEqual(mk2.status, 201, mk2.text);
  outside.push(mk2.body.token);
  assert.strictEqual(db.prepare('SELECT via FROM user_tokens WHERE id = ?').get(mk2.body.id).via, 'tunnel');
  const replay = await SF.send('POST', `${A}/tokens`, { label: 'again', scopes: ['trigger'], assertion: SF.assert(ch2.body) });
  assert.strictEqual(replay.status, 403, 'one challenge, one token');
  assert.ok(rowsOf('token_created').some((r) => r.user_id === fid.id));
  // revoking from outside works
  assert.strictEqual((await call(directSrv, 'DELETE', `${A}/tokens/${mk1.body.id}`, { headers: SD.headers, body: {} })).status, 200);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM user_tokens WHERE id = ?').get(mk1.body.id).n, 0);
  // a token made outside stops working at once when the switch goes off
  const live = trig(anna);
  assert.strictEqual((await run(tunnelSrv, live, sceneRun('Scene lamp'))).status, 200);
  ext({ shortcuts: false });
  assert.strictEqual((await run(tunnelSrv, live, sceneRun('Scene lamp'))).status, 404, 'switch off: 404 at once');
  ext({ shortcuts: true });

  // ---- bearer refusals ---------------------------------------------------------------------------------------------------
  const chk401 = async (tok, label, srv = tunnelSrv) => {
    const ip = newIp();
    const r = await run(srv, tok, sceneRun('Scene lamp'), ip);
    assert.strictEqual(r.status, 401, label);
    return ip;
  };
  const ip0 = newIp();
  assert.strictEqual((await run(tunnelSrv, null, sceneRun('Scene lamp'), ip0)).status, 401, 'no Authorization header');
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE ip = ?").get(ip0).n, 0, 'and no failure row: a cross-site no-cors post cannot ban anybody');
  const rowsBefore = db.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE reason = 'bad_token'").get().n;
  assert.strictEqual((await call(directSrv, 'POST', `${A}/${sceneRun('Scene lamp')}`, { headers: SD.headers })).status, 401, 'cookie only');
  assert.strictEqual((await call(tunnelSrv, 'POST', `${A}/${sceneRun('Scene lamp')}`, { headers: ST.headers })).status, 401, 'cookie only (tunnel)');
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE reason = 'bad_token'").get().n, rowsBefore, 'no row either');
  const home = users.createToken(anna.id, { kind: 'api', label: 'home', scopes: ['trigger'] });
  const ipH = await chk401(home, 'trigger token made at home');
  assert.strictEqual(failRows(ipH, 'bad_token'), 1, 'a refused bearer is a failure of the address');
  await chk401(trig(anna, 'external', ['read']), 'read token');
  await chk401(trig(anna, 'tunnel', ['read', 'control']), 'control token');
  await chk401(trig(anna, 'external', ['trigger', 'read']), 'trigger plus read');
  await chk401(users.createToken(anna.id, { kind: 'session', label: 'x', scopes: ['read', 'control', 'view', 'account'] }), 'int session token');
  await chk401({ token: ST.cookie.split('=')[1] }, 'ext session token as bearer');
  await chk401({ token: 'garbage' }, 'garbage');
  const gone = mkPerson();
  const goneTok = trig(gone);
  db.prepare('UPDATE users SET password_hash = NULL, ext_passkey = 0 WHERE id = ?').run(gone.id);
  await chk401(goneTok, 'owner without outside access');
  users.setPassword(gone.id, PASSWORD);
  assert.strictEqual((await run(tunnelSrv, goneTok, sceneRun('Scene lamp'))).status, 200, 'a password is outside access too');
  const gast = mkPerson('guest');
  await chk401(users.createToken(gast.id, { kind: 'api', label: 'x', scopes: ['trigger'], via: 'external' }), 'guest row with via forced');
  assert.strictEqual(users.apiTokens(anna.id).find((x) => x.id === home.id).via, undefined);
  // the home token still works at home
  assert.strictEqual((await call(lanSrv, 'POST', `${A}/${sceneRun('Scene lamp')}`, lanH({ headers: { Authorization: `Bearer ${home.token}` } }))).status, 200, 'LAN unchanged');
  // bad bearers ban the address (not the password step of others); the ban follows cf-connecting-ip
  ext({ shortcuts: true, maxFails: 5, globalMax: 5 });
  const bad = newIp();
  for (let i = 0; i < 5; i += 1) assert.strictEqual((await run(tunnelSrv, { token: `junk${i}` }, sceneRun('Scene lamp'), bad)).status, 401);
  assert.ok(rowsOf('ban').some((r) => r.ip === bad), 'banned after maxFails');
  const banned = await run(tunnelSrv, good, sceneRun('Scene lamp'), bad);
  assert.strictEqual(banned.status, 429, 'a good token from a banned address waits');
  assert.ok(banned.headers['retry-after']);
  const other = newIp();
  for (let i = 0; i < 3; i += 1) await run(tunnelSrv, { token: `junk${i}` }, sceneRun('Scene lamp'), other);
  assert.strictEqual(rowsOf('global_block').length, 0, 'bad_token never feeds the global brake');
  assert.strictEqual((await call(tunnelSrv, 'POST', `${A}/login/password`, { headers: { 'cf-connecting-ip': newIp() }, body: { name: anna.name, password: PASSWORD } })).status, 200, 'password step from another address stays open');
  assert.strictEqual((await run(tunnelSrv, good, sceneRun('Scene lamp'), newIp())).status, 200, 'another address is fine');
  ext({ shortcuts: true });
  guard.bans.clear(); guard.fails.clear();

  // ---- scenes and webhooks ----------------------------------------------------------------------------------------------
  newMinute();
  const tokA = trig(anna);
  sent.length = 0;
  for (const [label, why] of [['Scene open', 'unlocking scene'], ['Scene flag', 'scene that only sets a variable read by an unlocking rule'], ['Scene pk', 'Face ID tile'], ['Scene admin', 'admins-only tile']]) {
    assert.strictEqual((await run(tunnelSrv, tokA, sceneRun(label))).status, 403, why);
  }
  assert.strictEqual((await run(tunnelSrv, tokA, 'scenes/nope/run')).status, 404);
  await settle();
  assert.strictEqual(sent.length, 0, 'nothing reached the arbiter');
  const lamp = await run(directSrv, tokA, sceneRun('Scene lamp'));
  assert.strictEqual(lamp.status, 200, lamp.text);
  await settle();
  assert.ok(sent.some((s) => s.deviceId === 'LAMP'), 'the lamp scene ran');
  assert.ok(ruleStore.queryLog({ limit: 100 }).rows.some((e) => /von Person\d+ \(extern\)/.test(e.detail || '') || /Person\d+ \(extern\)/.test(e.message || '')), 'rule log names the outside caller');
  assert.ok(db.prepare("SELECT 1 FROM command_log WHERE actor LIKE '%(extern)'").get(), 'command log too');
  // the shortcut list shows no unlocking scene and no Face ID tile, and says https on both ports
  for (const [srv, S] of [[directSrv, SD], [tunnelSrv, ST]]) {
    const sc = await call(srv, 'GET', `${A}/shortcuts`, { headers: S.headers });
    assert.strictEqual(sc.status, 200, sc.text);
    assert.deepStrictEqual(sc.body.scenes.map((x) => x.label), ['Scene lamp'], 'only scenes that never open a door');
    assert.strictEqual(sc.body.https, true);
  }
  // webhooks: from outside a door rule is skipped even when webhooks.allowUnlock is on; a normal one runs
  runtime.setWebhookSettings({ allowUnlock: true });
  const tokB = trig(anna);
  sent.length = 0;
  const door = await run(tunnelSrv, tokB, 'webhook/door');
  assert.strictEqual(door.status, 200);
  assert.ok(/skipped|übersprungen/.test(door.text) && !/^Done/.test(door.text), door.text);
  await settle();
  assert.ok(!sent.some((s) => s.deviceId === 'LOCK2'), 'no lock command from outside');
  assert.ok(ruleStore.queryLog({ limit: 100 }).rows.some((e) => /Aufruf von außen/.test(e.message || '')), 'the skip is in the rule log');
  const lightHook = await run(directSrv, tokB, 'webhook/light');
  assert.strictEqual(lightHook.status, 200);
  assert.ok(!/skipped|übersprungen/.test(lightHook.text), lightHook.text);
  await settle();
  assert.ok(sent.some((s) => s.deviceId === 'LAMP'));
  // the same door webhook at home still follows allowUnlock (unchanged behaviour)
  runtime.cooldown.clear();
  assert.strictEqual((await call(lanSrv, 'POST', `${A}/webhook/door`, lanH({ headers: { Authorization: `Bearer ${home.token}` } }))).status, 200);
  await settle();
  assert.ok(sent.some((s) => s.deviceId === 'LOCK2'), 'at home the webhook opens the door when the owner allowed it');
  runtime.setWebhookSettings({ allowUnlock: false });

  // ---- rate limits (own windows for 9821 and the tunnel together) ------------------------------------------------------
  newMinute();
  const one = trig(anna);
  for (let i = 0; i < 6; i += 1) assert.strictEqual((await run(directSrv, one, sceneRun('Scene lamp'))).status, 200, `direct ${i}`);
  for (let i = 0; i < 4; i += 1) assert.strictEqual((await run(tunnelSrv, one, sceneRun('Scene lamp'))).status, 200, `tunnel ${i}`);
  const over = await run(tunnelSrv, one, sceneRun('Scene lamp'));
  assert.strictEqual(over.status, 429, '11th call of one token, 6 direct + 5 tunnel');
  assert.ok(Number(over.headers['retry-after']) >= 1);
  assert.strictEqual((await run(directSrv, one, sceneRun('Scene lamp'))).status, 429, 'also on the direct port');
  newMinute();
  const four = [trig(anna), trig(anna), trig(anna), trig(anna)];
  let n = 0;
  for (; n < 30; n += 1) assert.strictEqual((await run(n % 2 ? directSrv : tunnelSrv, four[n % 4], sceneRun('Scene lamp'))).status, 200, `call ${n + 1}`);
  const tot = await run(tunnelSrv, four[2], sceneRun('Scene lamp'));
  assert.strictEqual(tot.status, 429, '31st call in total');
  assert.ok(Number(tot.headers['retry-after']) >= 1);
  guard.fails.clear();
  newMinute();

  // ---- the admin port stays out of reach; the tunnel origin refuses other peers ------------------------------------------------
  for (const srv of [directSrv, tunnelSrv]) {
    for (const p of ['/external', '/api/v1/settings/external', '/api/v1/users', '/api/v1/external/log']) assert.strictEqual((await call(srv, 'GET', p, { headers: ST.headers })).status, 404, `${p} on the user port`);
  }
  assert.strictEqual((await call(adminSrv, 'GET', '/external', { host: '127.0.0.1', headers: { 'cf-connecting-ip': '203.0.113.7' } })).status, 403, 'admin refuses proxied requests');
  const emitRes = { status: 0, setHeader() {}, getHeader() {}, writeHead(s) { this.status = s; }, write() {}, end() {}, headersSent: false };
  tunnelSrv.emit('request', { method: 'POST', url: `${A}/${sceneRun('Scene lamp')}`, headers: { host: HOST, authorization: `Bearer ${good.token}`, 'cf-connecting-ip': '203.0.113.7' }, socket: { remoteAddress: '192.0.2.5' }, on() {} }, emitRes);
  assert.strictEqual(emitRes.status, 403, 'tunnel: non-loopback peer with a valid bearer');

  // ---- secrets: no token string anywhere in the logs ------------------------------------------------------------------
  const dump = JSON.stringify({ captured, events, log: db.prepare('SELECT * FROM auth_log').all(), seen });
  for (const tk of outside) assert.ok(!dump.includes(tk), 'a token leaked');
  for (const pin of Object.values(PINS)) assert.ok(!dump.includes(pin), 'a PIN leaked');
  assert.ok(!dump.includes(good.token) && !dump.includes(home.token));

  // ---- restore: the switch comes back off --------------------------------------------------------------------------------------
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ext-sc-'));
    const NAMES = { config: 'advanced-controller.db', timeseries: 'timeseries.db' };
    const cdb = openDb(path.join(dir, NAMES.config));
    const store = new TimeSeriesStore(path.join(dir, NAMES.timeseries)).open();
    const rec = { state: 'ok', file: store.filePath, store, flush() {}, status: () => ({ state: 'ok', bytes: 0, walBytes: 0, series: 1, lastError: null }) };
    const b = new Backups({ db: cdb, dataDir: dir, configFile: path.join(dir, NAMES.config), recorder: rec, auth: { isOn: () => true }, calendar: { timeZone: () => 'Europe/Berlin' } });
    setSetting(cdb, 'external', { enabled: true, port: 9900, shortcuts: true });
    const full = await b.create({ kind: 'manual', includeHistory: false, includeSecrets: true });
    const red = await b.create({ kind: 'manual', includeHistory: false });
    for (const bk of [full, red]) {
      await b.stageRestore(bk.name, { restoreHistory: false });
      assert.ok(applyStagedRestore({ dataDir: dir, names: NAMES }).applied.includes(NAMES.config));
      const after = openDb(path.join(dir, NAMES.config));
      assert.deepStrictEqual(getSetting(after, 'external'), { enabled: true, port: 9900, shortcuts: false }, 'shortcuts off after a restore, the rest kept');
      after.close();
      setSetting(cdb, 'external', { enabled: true, port: 9900, shortcuts: true });
    }
    store.close(); try { cdb.close(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // ---- app view-model ---------------------------------------------------------------------------------------------------
  const v = await app('views.mjs');
  const vm = await app('vm.mjs');
  const i18n = await app('i18n.mjs');
  const cats = { de: core.readModuleJson('i18n-de.mjs'), en: core.readModuleJson('i18n-en.mjs') };
  const walk = (d, f) => { if (typeof d === 'string') return; f(d); d.children.forEach((c) => walk(c, f)); };
  const all = (r) => { const out = []; walk(r, (d) => out.push(d)); return out; };
  const text = (d) => (typeof d === 'string' ? d : d.children.map(text).join(''));
  const KEYS = ['ext.set.shortcuts', 'ext.set.shortcuts.hint', 'ext.event.token_created', 'ext.why.bad_token', 'reply.hook.whyOutside', 'app.acct.homeOnlySc', 'app.acct.extTokenNote', 'app.acct.tokenPin', 'app.sc.step5ext', 'ext.warn.unlock', 'help.page.system.external.long'];
  for (const k of KEYS) {
    assert.ok(cats.de[k] && cats.en[k] && cats.de[k] !== cats.en[k], `${k} differs DE/EN`);
    assert.deepStrictEqual(cats.de[k].match(/\{\w+\}/g) || [], cats.en[k].match(/\{\w+\}/g) || [], `${k} placeholders`);
  }
  assert.ok(cats.de['ext.warn.unlock'].includes('nur mit Face ID'));
  const user = { id: 'u', name: 'A', role: 'user' };
  const mk = (env, account) => vm.accountVM(user, { tokens: [], max: 10, ...account }, null, '', env);
  const shortcuts = { webhooks: [{ name: 'light', reply: '', path: `${A}/webhook/light` }], scenes: [], https: true };
  for (const lang of ['de', 'en']) {
    i18n.setMessages(lang, cats[lang]);
    const tokenForm = (d) => all(d).find((x) => x.attrs && x.attrs['data-form'] === 'token');
    const ids = (d) => all(d).filter((x) => x.attrs && x.attrs.id).map((x) => x.attrs.id);
    const onLocal = v.accountDialog(mk({ external: true, faceSession: false }, { extTokens: true, shortcuts, tokens: [{ id: 'a', label: 'Siri', scopes: ['trigger'], via: 'external' }, { id: 'b', label: 'Old', scopes: ['trigger'] }] }));
    const form = tokenForm(onLocal);
    assert.ok(form, `${lang} token form on the external port`);
    const opts = all(form).filter((x) => x.tag === 'option').map((x) => x.attrs.value);
    assert.deepStrictEqual(opts, ['trigger'], 'only the trigger option');
    assert.ok(ids(form).includes('tok-pin'), 'PIN field on a PIN session');
    assert.ok(!ids(tokenForm(v.accountDialog(mk({ external: true, faceSession: true }, { extTokens: true, shortcuts })))).includes('tok-pin'), 'no PIN field on a Face ID session');
    const t1 = text(onLocal);
    assert.ok(t1.includes(cats[lang]['app.acct.extTokenNote']) && t1.includes(cats[lang]['app.acct.homeOnlySc']) && !t1.includes(cats[lang]['app.acct.homeOnly']));
    assert.ok(t1.includes(`(${cats[lang]['app.token.shortcutsLong']}) · ${cats[lang]['ext.person.via.external']}`) || t1.includes(cats[lang]['ext.person.via.external']), 'via shown on the token row');
    assert.ok(t1.includes(cats[lang]['app.sc.step5ext']) && !t1.includes(cats[lang]['app.sc.step5']), 'step 5 for the outside');
    const plain = v.accountDialog(mk({ external: true }, { shortcuts }));
    assert.ok(!tokenForm(plain) && !all(plain).some((x) => x.attrs && x.attrs.id === 'sc-title') && text(plain).includes(cats[lang]['app.acct.homeOnly']), 'external without the switch is as before');
    const lan = v.accountDialog(mk({}, { shortcuts }));
    const lopts = all(tokenForm(lan)).filter((x) => x.tag === 'option').map((x) => x.attrs.value);
    assert.deepStrictEqual(lopts, ['read', 'control', 'trigger'], 'LAN unchanged');
    assert.ok(!ids(tokenForm(lan)).includes('tok-pin') && text(lan).includes(cats[lang]['app.sc.step5']));
  }
  i18n.setMessages('de', cats.de);
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
  assert.ok(src.includes('if (!S.external) await loadPasskeys()') && !/innerHTML/.test(src));
  assert.ok(/credentials\.get\(passkeyGetOptions\(o\)\)/.test(src) && /tokens\/challenge/.test(src));

  for (const s of servers) { s.closeAllConnections(); await new Promise((r) => s.close(r)); }
  fs.rmSync(tmp, { recursive: true, force: true });
  Date.now = realNow;
  console.log = realLog;
  console.log('external-shortcuts: ok');
})().catch((e) => { Date.now = realNow; console.log = realLog; console.error(e); process.exit(1); });
