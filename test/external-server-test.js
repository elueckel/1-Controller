'use strict';
// External user port: listener start rules, Host check, route proof, sign-in (password, device, PIN), realms, deny list,
// unlock policy, no secrets in logs, LAN-only predicate. Temp certificate via openssl, no real network beyond loopback.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const tls = require('node:tls');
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
const { validateRule } = require('../lib/rules/schema');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer, createExternalListener, isLanAddress, extHostOk } = require('../lib/web/user');
const { createPanelsRoutes } = require('../lib/web/panelsApi');
const { ExtGuard, load: loadExternal } = require('../lib/core/extGuard');
const { dnsNamesOf } = require('../lib/core/passkeys');

const HOST = 'ext.example.test';
const PASSWORD = 'Correct-Horse-Battery-9';
const PIN = '482915';
const logged = []; // everything log() and console.log saw
const realLog = console.log;
console.log = (...a) => { logged.push(a.join(' ')); };

function makeCert(dir, san) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(dir, 'user-key.pem'), '-out', path.join(dir, 'user-cert.pem'), '-days', '2', '-subj', '/CN=test', '-addext', `subjectAltName=${san}`], { stdio: 'ignore' });
}
const freePort = async () => {
  for (let p = 9100 + Math.floor(Math.random() * 800); ; p += 1) {
    const ok = await new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(p, '0.0.0.0', () => s.close(() => r(true))); });
    if (ok) return p;
  }
};

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ext-'));
  const good = path.join(tmp, 'good');
  makeCert(good, `DNS:${HOST}`);
  makeCert(path.join(tmp, 'noname'), 'IP:127.0.0.1');
  fs.mkdirSync(path.join(tmp, 'junk'));
  fs.writeFileSync(path.join(tmp, 'junk', 'user-cert.pem'), 'not a cert');
  fs.writeFileSync(path.join(tmp, 'junk', 'user-key.pem'), 'not a key');

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const item = (deviceId, capability, value) => ({ deviceId, channelIndex: 1, field: 'f', capability, name: deviceId, room: 'Flur', value });
  const syncAll = (l1, l2) => registry.sync('hm', [item('LAMP', 'switch', false), item('LOCK1', 'lock', l1), item('LOCK2', 'lock', l2)]);
  syncAll('LOCKED', 'LOCKED');
  const eid = (d) => registry.idFor('hm', d, 1, 'f');
  const sent = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (e, target) => { sent.push({ deviceId: e.deviceId, target }); return { path: '/x' }; } });
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const ruleStore = new RuleStore({ db, bus });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, sleep: async () => {} });
  const rule = (name, actions) => { const v = validateRule({ name, enabled: true, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions }] }, { registry, variables, groups, calendar, notify }); assert.ok(v.ok, JSON.stringify(v.errors)); return ruleStore.save(v.rule); };
  const openRule = rule('Open door', [{ type: 'lock', entityId: eid('LOCK1'), targetLockState: 'UNLOCKED', label: 'Door' }]);
  const lampRule = rule('Light', [{ type: 'switch', entityId: eid('LAMP'), on: true, label: 'L' }]);

  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: PIN });
  const cy = users.save({ name: 'Cy', role: 'user', pin: '1111' }); // no password
  const gast = users.save({ name: 'Gast', role: 'guest' });
  users.setPassword(anna.id, PASSWORD);
  const t = (label, link, extra) => ({ label, icon: 'light', visibleTo: 'household', link, ...extra });
  const pg = panels.save({ name: 'Flur', rooms: ['Flur'], values: [], tiles: [
    t('Lamp', { type: 'entity', entityId: eid('LAMP'), action: 'toggle' }),
    t('Lock1', { type: 'fixed', entityId: eid('LOCK1'), value: 'LOCKED' }),
    t('Open1', { type: 'fixed', entityId: eid('LOCK1'), value: 'UNLOCKED' }),
    t('Open2', { type: 'fixed', entityId: eid('LOCK2'), value: 'UNLOCKED' }),
    t('Scene open', { type: 'scene', ruleId: openRule.id }),
    t('Auto open', { type: 'automation', ruleId: openRule.id }),
    t('Scene lamp', { type: 'scene', ruleId: lampRule.id }),
  ] });
  assert.ok(panels.publish(pg.id).ok, JSON.stringify(panels.publish(pg.id)));
  const tid = (label) => pg.draft.tiles.find((x) => x.label === label).id;
  setSetting(db, 'hm.passkeyLocks', [eid('LOCK1')]);
  // a registered Face ID credential (fake row) so the gate asks for an assertion instead of saying "not set up"
  setSetting(db, 'passkeys', [{ id: 'c1', userId: anna.id, rpId: HOST, label: 'Phone', createdAt: 1 }]);

  const ext = (over) => setSetting(db, 'external', { enabled: true, maxFails: 20, ...over });
  let adminOn = true;
  const auth = { isOn: () => adminOn };
  const guard = new ExtGuard({ db });
  const logs = [];
  const log = (text) => logs.push(text);
  const deps = { users, panels, registry, variables, ruleStore, arbiter, runtime, bus, log, adminPort: 0, version: 'test' };
  const mkListener = (dir, getSettings = () => loadExternal(db), reserved = [8820, 8821, 9001]) => createExternalListener({
    tlsDir: dir, auth, getSettings, reservedPorts: reserved, log,
    makeServer: (pair) => createUserServer({ ...deps, tls: pair, external: { settings: () => loadExternal(db), guard, adminOn: () => auth.isOn(), names: () => dnsNamesOf(pair.cert) } }),
  });

  // --- listener start rules -----------------------------------------------------------------
  const port = await freePort();
  const probe = (p) => new Promise((r) => { const s = net.connect(p, '127.0.0.1'); s.once('error', (e) => r(e.code)); s.once('connect', () => { s.destroy(); r('open'); }); });
  let listener = mkListener(good);
  assert.deepStrictEqual(loadExternal(db).enabled, false, 'off by default');
  assert.strictEqual((await listener.apply()).reason, 'disabled');
  assert.strictEqual(await probe(9821), 'ECONNREFUSED', 'nothing on the default port while disabled');
  ext({ port });
  assert.strictEqual((await mkListener(path.join(tmp, 'nothing')).apply()).reason, 'noCert');
  assert.strictEqual((await mkListener(path.join(tmp, 'junk')).apply()).reason, 'noCert');
  assert.strictEqual((await mkListener(path.join(tmp, 'noname')).apply()).reason, 'noName');
  adminOn = false;
  assert.strictEqual((await listener.apply()).reason, 'adminPasswordOff');
  adminOn = true;
  for (const [p, r] of [[8821, []], [8820, []], [9001, []], [9100, [9100]], [9001.5, []], [80, []]]) {
    assert.strictEqual((await mkListener(good, () => ({ ...loadExternal(db), port: p }), [8820, 8821, 9001, ...r]).apply()).reason, 'badPort', String(p));
  }
  assert.strictEqual(await probe(port), 'ECONNREFUSED', 'no refusal started a server');
  const blocker = net.createServer();
  await new Promise((r) => blocker.listen(port, '0.0.0.0', r));
  assert.strictEqual((await listener.apply()).reason, 'listenFailed');
  await new Promise((r) => blocker.close(r));
  assert.strictEqual((await listener.apply()).running, true);
  assert.strictEqual(listener.status().port, port);

  // --- requests ------------------------------------------------------------------------------
  const req = (method, p, { body, headers = {}, host = HOST, raw, ct = 'application/json' } = {}) => new Promise((resolve, reject) => {
    const r = https.request({ host: '127.0.0.1', port, method, path: p, servername: HOST, rejectUnauthorized: false, agent: false,
      headers: { Host: host, ...(method === 'GET' || ct === null ? {} : { 'Content-Type': ct }), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, headers: res.headers, body: b, text: d }); });
    });
    r.on('error', reject);
    const payload = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) r.setHeader('Content-Length', Buffer.byteLength(payload)); // DELETE has no implicit length
    r.end(payload);
  });
  const A = '/api/v1/app';
  const jar = (res) => Object.fromEntries((res.headers['set-cookie'] || []).map((c) => [c.split('=')[0], c]));
  const cv = (c) => c.split(';')[0]; // name=value
  const rawTls = (data) => new Promise((resolve) => {
    const s = tls.connect({ host: '127.0.0.1', port, servername: HOST, rejectUnauthorized: false }, () => s.write(data));
    let d = '';
    s.on('data', (c) => { d += c; });
    s.on('close', () => resolve(d));
    s.on('error', () => resolve(d));
    setTimeout(() => s.destroy(), 800);
  });

  // plain HTTP on the TLS port gets no app response
  const plain = await new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`GET / HTTP/1.1\r\nHost: ${HOST}\r\n\r\n`));
    let d = '';
    s.on('data', (c) => { d += c; });
    s.on('close', () => resolve(d));
    s.on('error', () => resolve(d));
    setTimeout(() => s.destroy(), 600);
  });
  assert.ok(!/1 Controller|Advanced Controller|HTTP\/1\.1 200|login-options/.test(plain), 'plain HTTP is not served');

  // Host check
  for (const h of ['127.0.0.1', `127.0.0.1:${port}`, 'localhost', 'box.local', '[::1]', 'evil.example.test', `${HOST}.evil.test`]) assert.strictEqual((await req('GET', '/health', { host: h })).status, 421, h);
  assert.ok((await rawTls('GET /health HTTP/1.0\r\n\r\n')).startsWith('HTTP/1.1 421'), 'missing Host');
  assert.strictEqual((await req('GET', '/health', { host: `${HOST}:${port}` })).status, 200);
  assert.strictEqual((await req('GET', '/health', { host: HOST.toUpperCase() })).status, 200);
  assert.ok(!extHostOk('127.0.0.1', ['127.0.0.1']) && extHostOk(HOST, [HOST]) && !extHostOk(undefined, [HOST]));
  // a forwarded-for header changes nothing (client address is the socket)
  assert.strictEqual((await req('GET', '/health', { headers: { 'X-Forwarded-For': '10.0.0.1' } })).status, 200);

  // route proof: only /health, app files and /api/v1/app/*
  const page = await req('GET', '/');
  assert.strictEqual(page.status, 200);
  assert.ok(page.text.includes('1 Controller'));
  assert.strictEqual(page.headers['strict-transport-security'], 'max-age=15552000');
  assert.ok(!/includeSubDomains/i.test(page.headers['strict-transport-security']));
  assert.ok(/default-src 'self'/.test(page.headers['content-security-policy']));
  for (const p of ['/api/v1/entities', '/api/v1/rules', '/api/v1/users', '/login', '/static/app.mjs', '/static/admin.css', '/ecowitt', '/data/report', '/data/report/x', '/rules', '/panels', '/people', '/tls', '/setup', '/api/v1/auth']) {
    assert.strictEqual((await req('GET', p)).status, 404, p);
    assert.strictEqual((await req('POST', p, { body: {} })).status, 404, `POST ${p}`);
  }

  // login-options: no names
  const opts = await req('GET', `${A}/login-options`);
  assert.deepStrictEqual(opts.body, { users: [], hasGuest: false, lang: opts.body.lang, external: true });
  assert.ok(!/Anna|Cy|Gast/.test(opts.text));
  assert.strictEqual((await req('POST', `${A}/login`, { body: { userId: anna.id, pin: PIN } })).status, 404, 'the LAN login route does not exist here');

  // password step: every failure is byte-identical
  const pw = (name, password) => req('POST', `${A}/login/password`, { body: { name, password } });
  const fails = [await pw('Nobody', PASSWORD), await pw('Anna', 'Wrong-Horse-Battery-9'), await pw('Gast', PASSWORD), await pw('Cy', PASSWORD), await pw('anna', ''), await req('POST', `${A}/login/password`, { body: { name: 5 } }), await req('POST', `${A}/login/password`, { raw: '{bad' })];
  for (const f of fails) { assert.strictEqual(f.status, 401); assert.strictEqual(f.text, fails[0].text); assert.ok(!f.headers['set-cookie']); }
  assert.deepStrictEqual(fails[0].body, { error: 'Sign-in failed.' });

  // PIN only, no device cookie
  const noDev = await req('POST', `${A}/login/pin`, { body: { pin: PIN } });
  assert.strictEqual(noDev.status, 401);
  assert.strictEqual(noDev.body.code, 'device.unknown');
  assert.ok(/__Secure-ac_dev=; .*Max-Age=0/.test((noDev.headers['set-cookie'] || []).join()), 'a stale device cookie is cleared');
  assert.deepStrictEqual((await req('GET', `${A}/login/device`)).body, { device: false });

  // first sign-in: name + password (name ignores case); cookie attributes
  const ok = await req('POST', `${A}/login/password`, { body: { name: 'anna', password: PASSWORD, label: 'My phone' } });
  assert.strictEqual(ok.status, 200, ok.text);
  assert.strictEqual(ok.body.user.name, 'Anna');
  assert.ok(!('pin' in ok.body) && !/hash|scrypt|token/i.test(ok.text));
  const ck = jar(ok);
  assert.ok(/^__Host-ac_ext=[0-9a-f]{64}; Path=\/; HttpOnly; Secure; SameSite=Strict; Max-Age=86400$/.test(ck['__Host-ac_ext']), ck['__Host-ac_ext']);
  assert.ok(/^__Secure-ac_dev=[0-9a-f]{64}; Path=\/api\/v1\/app\/login\/; HttpOnly; Secure; SameSite=Strict; Max-Age=7776000$/.test(ck['__Secure-ac_dev']), ck['__Secure-ac_dev']);
  const S = { Cookie: cv(ck['__Host-ac_ext']) };
  const DV = { Cookie: cv(ck['__Secure-ac_dev']) };
  assert.strictEqual((await req('GET', `${A}/me`, { headers: S })).body.user.name, 'Anna');
  assert.deepStrictEqual((await req('GET', `${A}/login/device`, { headers: DV })).body, { device: true, name: 'Anna' });
  assert.strictEqual(users.devicesOf(anna.id)[0].label, 'My phone');
  assert.ok(!db.prepare('SELECT token_hash FROM user_devices').all().some((r) => ck['__Secure-ac_dev'].includes(r.token_hash)), 'only a hash is stored');

  // realms: LAN cookie and bearer tokens are refused here, the ext cookie is refused on the LAN port
  const intTok = users.createToken(anna.id, { kind: 'session', scopes: ['read', 'control', 'view', 'account'] }).token;
  const apiTok = users.createToken(anna.id, { kind: 'api', scopes: ['read', 'control'] }).token;
  assert.strictEqual((await req('GET', `${A}/me`, { headers: { Cookie: `ac_user=${intTok}` } })).status, 401);
  assert.strictEqual((await req('GET', `${A}/me`, { headers: { Authorization: `Bearer ${apiTok}` } })).status, 401);
  assert.strictEqual((await req('GET', `${A}/me`, { headers: { Cookie: `__Host-ac_ext=${intTok}` } })).status, 401, 'an int token in the ext cookie');
  const lanSrv = createUserServer({ ...deps });
  await new Promise((r) => lanSrv.listen(0, '127.0.0.1', r));
  const lan = (p, headers) => new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port: lanSrv.address().port, path: p, headers }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, text: d })); }).on('error', reject); });
  assert.strictEqual((await lan(`${A}/me`, { Cookie: cv(ck['__Host-ac_ext']) })).status, 401, 'ext cookie is nothing on the LAN port');
  assert.strictEqual((await lan(`${A}/me`, { Cookie: `ac_user=${cv(ck['__Host-ac_ext']).split('=')[1]}` })).status, 401, 'ext token under the LAN cookie name');
  assert.strictEqual((await lan(`${A}/me`, { Cookie: `ac_user=${intTok}` })).status, 200, 'the LAN session still works there');
  assert.ok((await lan(`${A}/login-options`)).text.includes('Anna'), 'the LAN port keeps its name list');
  await new Promise((r) => { lanSrv.closeAllConnections(); lanSrv.close(r); });

  // deny list: 404 with and without a session
  for (const h of [S, {}]) {
    for (const [m, p] of [['GET', 'tokens'], ['POST', 'tokens'], ['DELETE', 'tokens/x'], ['PUT', 'pin'], ['POST', 'passkeys/options'], ['POST', 'passkeys'], ['DELETE', 'passkeys/x'], ['POST', 'webhook/x'], ['POST', `scenes/${tid('Scene lamp')}/run`], ['GET', 'shortcuts']]) {
      const r = await req(m, `${A}/${p}`, { headers: h, body: m === 'GET' ? undefined : {}, ct: p.startsWith('webhook') || p.startsWith('scenes') ? null : 'application/json', raw: p.startsWith('webhook') || p.startsWith('scenes') ? '' : undefined });
      assert.strictEqual(r.status, 404, `${m} ${p} ${r.text}`);
    }
  }
  assert.strictEqual((await req('GET', `${A}/passkeys`, { headers: S })).status, 200, 'listing Face ID labels stays');
  assert.ok((await req('GET', `${A}/model`, { headers: S })).body.panels, 'the app model works');

  // unlock policy
  const press = (label, body = label === 'Auto open' ? { value: true } : {}) => req('POST', `${A}/tiles/${tid(label)}/press`, { headers: S, body });
  const chal = (label) => req('POST', `${A}/tiles/${tid(label)}/challenge`, { headers: S, body: {} });
  const sent0 = sent.length;
  ext({ port, unlock: 'never' });
  for (const l of ['Open1', 'Open2', 'Scene open', 'Auto open']) { const r = await press(l); assert.strictEqual(r.status, 403, l); assert.strictEqual(r.body.code, 'external.noUnlock', l); }
  assert.strictEqual((await chal('Open1')).body.code, 'external.noUnlock');
  ext({ port, unlock: 'passkey' });
  for (const l of ['Open2', 'Scene open', 'Auto open']) { const r = await press(l); assert.strictEqual(r.status, 403, l); assert.strictEqual(r.body.code, 'external.noUnlock', `${l} stays denied`); }
  assert.strictEqual((await chal('Open2')).body.code, 'external.noUnlock', 'unflagged lock: no challenge');
  const flagged = await press('Open1');
  assert.strictEqual(flagged.status, 403);
  assert.strictEqual(flagged.body.code, 'passkey.required', 'flagged lock: the normal Face ID gate applies');
  assert.strictEqual((await chal('Open1')).status, 200, 'flagged lock: a challenge is issued');
  assert.strictEqual((await press('Open1', { assertion: { bogus: true } })).body.code, 'passkey.failed');
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(sent.length, sent0, 'nothing reached the arbiter');
  // locking and ordinary tiles work from outside
  syncAll('UNLOCKED', 'LOCKED');
  assert.strictEqual((await press('Lock1')).status, 200);
  assert.strictEqual((await press('Lamp')).status, 200);
  assert.strictEqual((await press('Scene lamp')).status, 200);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(sent.some((s) => s.deviceId === 'LOCK1' && s.target.value === 'LOCKED'), 'locking is allowed');
  assert.ok(!sent.some((s) => s.target.value === 'UNLOCKED'));

  // device + PIN
  const pin = (headers, p) => req('POST', `${A}/login/pin`, { headers, body: { pin: p } });
  users.locks.clear();
  const good1 = await pin(DV, PIN);
  assert.strictEqual(good1.status, 200, good1.text);
  assert.ok(jar(good1)['__Host-ac_ext'] && jar(good1)['__Secure-ac_dev']);
  assert.strictEqual((await req('GET', `${A}/me`, { headers: { Cookie: cv(jar(good1)['__Host-ac_ext']) } })).status, 200);
  const w1 = await pin(DV, '000000');
  assert.strictEqual(w1.status, 401);
  assert.deepStrictEqual(w1.body, { error: 'Wrong PIN.', left: 4 });
  assert.strictEqual(users.locks.size, 0, 'the device PIN path never touches the LAN lockout');
  for (const left of [3, 2, 1]) assert.strictEqual((await pin(DV, '000000')).body.left, left);
  const last = await pin(DV, '000000');
  assert.strictEqual(last.status, 401);
  assert.strictEqual(last.body.left, 0);
  assert.deepStrictEqual((await req('GET', `${A}/login/device`, { headers: DV })).body, { device: false }, 'device deleted at the limit');
  assert.strictEqual((await pin(DV, PIN)).body.code, 'device.unknown', 'even the right PIN no longer works');
  assert.ok(db.prepare("SELECT 1 FROM auth_log WHERE event = 'device_revoked' AND reason = 'pin_failures'").get());
  // forget: only the device behind the cookie
  const d1 = users.createDevice(anna.id, { days: 90 });
  const d2 = users.createDevice(anna.id, { days: 90 });
  const fg = await req('POST', `${A}/login/forget`, { headers: { Cookie: `__Secure-ac_dev=${d1.token}` }, body: {} });
  assert.strictEqual(fg.status, 200);
  assert.strictEqual(users.resolveDevice(d1.token), null);
  assert.ok(users.resolveDevice(d2.token), 'the other device stays');
  assert.ok(/Max-Age=0/.test(jar(fg)['__Secure-ac_dev']));
  // logout ends the ext session only
  assert.strictEqual((await req('POST', `${A}/logout`, { headers: S, body: {} })).status, 200);
  assert.strictEqual((await req('GET', `${A}/me`, { headers: S })).status, 401);

  // ban: 429 on the password step and the device-less PIN step, valid device still passes; the global brake covers everybody
  ext({ port, maxFails: 3 });
  for (let i = 0; i < 3; i++) await pw('Nobody', 'x');
  const banned = await pw('Anna', PASSWORD);
  assert.strictEqual(banned.status, 429, 'even the right password is refused while banned');
  assert.ok(Number(banned.headers['retry-after']) > 0);
  assert.strictEqual((await req('POST', `${A}/login/pin`, { body: { pin: PIN } })).status, 429);
  assert.strictEqual((await req('POST', `${A}/login/pin`, { headers: { Cookie: `__Secure-ac_dev=${d2.token}` }, body: { pin: PIN } })).status, 200, 'a valid device passes');
  assert.ok(db.prepare("SELECT 1 FROM auth_log WHERE event = 'ban'").get());
  guard.unban('127.0.0.1');
  assert.strictEqual((await pw('Anna', PASSWORD)).status, 200, 'after the unban');

  // per-account wait: 3 wrong passwords, then 429 (even for the right one), same answer for an unknown name; device + PIN unaffected
  guard.unban('127.0.0.1');
  guard.clearNames(); // 'Nobody' collected failures in the ban block above
  ext({ port, maxFails: 20 });
  const waitSeq = async (name) => {
    for (let i = 0; i < 3; i++) assert.strictEqual((await pw(name, 'wrong-password-x')).status, 401);
    const w = await pw(name, 'wrong-password-x');
    assert.strictEqual(w.status, 429);
    assert.strictEqual((await pw(name, PASSWORD)).status, 429, 'the right password is refused during the wait');
    return w;
  };
  const wa = await waitSeq('Anna');
  const wn = await waitSeq('Nobody');
  assert.strictEqual(wn.status, wa.status);
  assert.deepStrictEqual(wn.body, wa.body);
  assert.strictEqual(wn.headers['retry-after'], wa.headers['retry-after']);
  assert.strictEqual((await req('POST', `${A}/login/pin`, { headers: { Cookie: `__Secure-ac_dev=${d2.token}` }, body: { pin: PIN } })).status, 200, 'device + PIN passes during the wait');
  guard.clearNames();
  ext({ port });

  // admin password switched off while running: 503
  adminOn = false;
  assert.strictEqual((await req('GET', '/health')).status, 503);
  adminOn = true;
  assert.strictEqual((await req('GET', '/health')).status, 200);

  // hot reload keeps serving; stop() closes the port
  assert.strictEqual(listener.reload(), true);
  assert.strictEqual((await req('GET', '/health')).status, 200);
  await listener.stop();
  assert.strictEqual(await probe(port), 'ECONNREFUSED');

  // admin-port routes for password and devices (called directly, no server)
  {
    const routes = createPanelsRoutes({ users, panels, registry, ruleStore, variables, extGuard: guard });
    const call = async (method, url, body) => {
      let out = null;
      const handled = await routes({ method }, {}, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json: (b, s = 200) => { out = { status: s, body: b }; } });
      assert.ok(handled, url);
      return out;
    };
    const base = `/api/v1/users/${anna.id}`;
    assert.strictEqual((await call('POST', `/api/v1/users/nope/password`, { generate: true })).status, 404);
    assert.strictEqual((await call('POST', `${base}/password`, { password: 'short' })).status, 400);
    assert.strictEqual((await call('POST', `${base}/password`, {})).status, 400);
    assert.strictEqual((await call('POST', `/api/v1/users/${gast.id}/password`, { generate: true })).status, 400, 'guests get no password');
    const gen = await call('POST', `${base}/password`, { generate: true });
    assert.strictEqual(gen.status, 200);
    assert.ok(/^[A-HJ-NP-Za-km-np-z2-9]{20}$/.test(gen.body.password), 'no look-alike characters');
    assert.strictEqual(await require('../lib/core/users').verifySecret(gen.body.password, db.prepare('SELECT password_hash FROM users WHERE id = ?').get(anna.id).password_hash), true);
    const dd = users.createDevice(anna.id, { days: 1 });
    const list = await call('GET', `${base}/devices`);
    assert.deepStrictEqual(Object.keys(list.body[0]).sort(), ['createdAt', 'expiresAt', 'id', 'label', 'lastUsed']);
    assert.strictEqual((await call('DELETE', `${base}/devices/nope`)).status, 404);
    assert.strictEqual((await call('DELETE', `${base}/devices/${dd.id}`)).body.removed, 1);
    assert.strictEqual(users.resolveDevice(dd.token), null);
    users.createDevice(anna.id, { days: 1 });
    assert.ok((await call('DELETE', `${base}/devices`)).body.removed >= 1);
    assert.strictEqual(users.devicesOf(anna.id).length, 0);
    assert.strictEqual((await call('DELETE', `${base}/password`)).status, 200);
    assert.strictEqual(users.get(anna.id).hasPassword, false);
    assert.strictEqual((await call('POST', `${base}/password`, { password: 'x'.repeat(12) })).status, 400, 'policy applies');
    assert.ok(!JSON.stringify([gen.body]).includes('scrypt'));
  }

  // LAN-only predicate
  for (const a of ['127.0.0.1', '::1', '::ffff:192.168.1.5', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.178.20', '169.254.3.4', '100.64.0.1', '100.127.255.254', 'fe80::1', 'fd12:3456::1']) assert.ok(isLanAddress(a), a);
  for (const a of ['8.8.8.8', '203.0.113.9', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '2001:db8::1', '::ffff:93.184.216.34', '', undefined, 'garbage']) assert.ok(!isLanAddress(a), String(a));

  // nothing sensitive in the log, auth_log or stdout
  const secretsSeen = [PASSWORD, PIN, 'Anna', 'My phone', ck['__Host-ac_ext'].split('=')[1].split(';')[0], ck['__Secure-ac_dev'].split('=')[1].split(';')[0], intTok, apiTok, d2.token];
  const haystack = [JSON.stringify(db.prepare('SELECT * FROM auth_log').all()), ...logged.filter((l) => /AC-AUTH/.test(l)), ...logs, ...logged.filter((l) => /AC-AUTH|external/.test(l))].join('\n');
  for (const s of secretsSeen) assert.ok(!haystack.includes(s), `leaked ${s.slice(0, 6)}`);
  assert.ok(logged.some((l) => /AC-AUTH event=fail .*reason=unknown_user/.test(l)));
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE user_id IS NOT NULL AND event = 'fail' AND reason IN ('unknown_user','bad_password','no_access')").get().n === 0, 'a guessed name is never stored as an identity');

  console.log = realLog;
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('external-server: ok');
})().catch((err) => { console.log = realLog; console.error(err); process.exit(1); });
