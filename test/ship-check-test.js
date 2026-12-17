'use strict';
// Ship-check regressions (security, deny cases first): device revocation/expiry end external sessions and streams, transitive unlock
// via variables on the external port, device-less PIN failures do not hold the global brake, auth_log is bounded at insert time,
// the external listener serialises apply() and keeps connections on a no-op change, LAN-only guard over HTTP, forged X-Forwarded-For,
// the scrypt cap, inbox and push views over/for the external port, external guest deny, automation enable deny.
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
const { WebPush } = require('../lib/core/webpush');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { unlocksExternal, varUnlocksExternal } = require('../lib/panels/model');
const { authorize, execute } = require('../lib/ai/intents');
const { createUserServer, createExternalListener, createHub } = require('../lib/web/user');
const { createExtLogin } = require('../lib/web/extLogin');
const { ExtGuard, load: loadExternal, MAX_ROWS } = require('../lib/core/extGuard');
const { dnsNamesOf } = require('../lib/core/passkeys');

const HOST = 'ship.example.test';
const PASSWORD = 'Correct-Horse-Battery-9';
const PIN = '482915';
const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('AC-AUTH')) realLog(...a); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = async () => {
  for (let p = 9100 + Math.floor(Math.random() * 800); ; p += 1) {
    const ok = await new Promise((r) => { const s = net.createServer(); s.once('error', () => r(false)); s.listen(p, '0.0.0.0', () => s.close(() => r(true))); });
    if (ok) return p;
  }
};

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ship-'));
  fs.mkdirSync(tmp, { recursive: true });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(tmp, 'user-key.pem'), '-out', path.join(tmp, 'user-cert.pem'), '-days', '2', '-subj', '/CN=test', '-addext', `subjectAltName=DNS:${HOST}`], { stdio: 'ignore' });

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const item = (deviceId, capability, value) => ({ deviceId, channelIndex: 1, field: 'f', capability, name: deviceId, room: 'Flur', value });
  registry.sync('hm', [item('LAMP', 'switch', false), item('LOCK1', 'lock', 'LOCKED')]);
  const eid = (d) => registry.idFor('hm', d, 1, 'f');
  const sent = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (e, target) => { sent.push({ deviceId: e.deviceId, target }); return { path: '/x' }; } });
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, sleep: async () => {} });
  variables.save({ id: 'open', name: 'Open', type: 'boolean', value: 'false' });
  variables.save({ id: 'other', name: 'Other', type: 'boolean', value: 'false' });
  const rule = (name, actions, conditions = [], triggers = [{ type: 'manual' }]) => {
    const v = validateRule({ name, enabled: true, triggers, branches: [{ conditions, actions }] }, { registry, variables, groups, calendar, notify });
    assert.ok(v.ok, JSON.stringify(v.errors));
    return ruleStore.save(v.rule);
  };
  const unlockWhenOpen = rule('Unlock when open', [{ type: 'lock', entityId: eid('LOCK1'), targetLockState: 'UNLOCKED', label: 'Door' }], [{ kind: 'variable', varId: 'open', op: '=', value: 'true' }]);
  const setOpen = rule('Set open', [{ type: 'variable', varId: 'open', value: 'true' }]);
  const setOther = rule('Set other', [{ type: 'variable', varId: 'other', value: 'true' }]);
  const lampRule = rule('Light', [{ type: 'switch', entityId: eid('LAMP'), on: true, label: 'L' }]);
  const directOpen = rule('Open door', [{ type: 'lock', entityId: eid('LOCK1'), targetLockState: 'UNLOCKED', label: 'Door' }]);

  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: PIN });
  const cy = users.save({ name: 'Cy', role: 'user', pin: '1111' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  users.setPassword(anna.id, PASSWORD);
  const t = (label, link) => ({ label, icon: 'light', visibleTo: 'household', link });
  const pg = panels.save({ name: 'Flur', rooms: ['Flur'], values: [], tiles: [
    t('Scene set open', { type: 'scene', ruleId: setOpen.id }), t('Auto set open', { type: 'automation', ruleId: setOpen.id }),
    t('Scene set other', { type: 'scene', ruleId: setOther.id }), t('Scene lamp', { type: 'scene', ruleId: lampRule.id }),
    t('Auto open', { type: 'automation', ruleId: directOpen.id }), t('Auto lamp', { type: 'automation', ruleId: lampRule.id }),
  ] });
  assert.ok(panels.publish(pg.id).ok);
  const tid = (label) => pg.draft.tiles.find((x) => x.label === label).id;

  const ext = (over = {}) => setSetting(db, 'external', { enabled: true, maxFails: 20, ...over });
  let adminOn = true;
  let chatAct = null; // stub chat: invisible (404) until section 2 sets an action; the real authorize/execute decide
  const chat = {
    enabled: () => chatAct !== null,
    settings: () => ({ intents: ['tile', 'variable', 'skip'], variables: [{ id: 'open', values: [true] }, { id: 'other', values: [true] }], skipRules: [setOpen.id, setOther.id], skipCategories: [] }),
    drafts: { config: () => ({ minimise: 'names' }) },
    confirm: async ({ auth, deps: d, ops }) => { const v = authorize(chatAct, d, auth, Date.now()); return v.ok ? execute(v.action, ops) : { ok: false, why: v.why }; },
  };
  const guard = new ExtGuard({ db });
  const deps = { users, panels, registry, variables, ruleStore, arbiter, runtime, bus, notify, chat, log: () => {}, adminPort: 0, version: 'test', pingMs: 60 };
  const port = await freePort();
  ext({ port });
  const pairOf = () => ({ cert: fs.readFileSync(path.join(tmp, 'user-cert.pem')), key: fs.readFileSync(path.join(tmp, 'user-key.pem')) });
  const makeExtServer = (pair) => createUserServer({ ...deps, tls: pair, external: { settings: () => loadExternal(db), guard, adminOn: () => adminOn, names: () => dnsNamesOf(pair.cert) } });
  let makes = 0;
  const listener = createExternalListener({ tlsDir: tmp, auth: { isOn: () => adminOn }, getSettings: () => loadExternal(db), reservedPorts: [8820, 8821, 9001], makeServer: (pair) => { makes += 1; return makeExtServer(pair); } });
  const st0 = await listener.apply();
  assert.strictEqual(st0.running, true, JSON.stringify(st0));

  const req = (method, p, { body, headers = {}, raw, ct = 'application/json', stream = false, at = port } = {}) => new Promise((resolve, reject) => {
    const r = https.request({ host: '127.0.0.1', port: at, method, path: p, servername: HOST, rejectUnauthorized: false, agent: false,
      headers: { Host: HOST, ...(method === 'GET' ? {} : { 'Content-Type': ct }), ...headers } }, (res) => {
      if (stream) { resolve({ status: res.statusCode, res }); return; }
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, headers: res.headers, body: b, text: d }); });
    });
    r.on('error', reject);
    const payload = raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body);
    if (payload !== undefined) r.setHeader('Content-Length', Buffer.byteLength(payload));
    r.end(payload);
  });
  const A = '/api/v1/app';
  const jar = (res) => Object.fromEntries((res.headers['set-cookie'] || []).map((c) => [c.split('=')[0], c.split(';')[0]]));
  const pwLogin = async (label = 'Phone') => {
    const r = await req('POST', `${A}/login/password`, { body: { name: 'Anna', password: PASSWORD, label } });
    assert.strictEqual(r.status, 200, r.text);
    const j = jar(r);
    return { S: { Cookie: j['__Host-ac_ext'] }, D: { Cookie: j['__Secure-ac_dev'] } };
  };
  const me = async (c) => (await req('GET', `${A}/me`, { headers: c })).status;
  const devOf = async (c) => users.resolveDevice(c.D.Cookie.split('=')[1]);

  // === 1a. device revoked / forgotten / PIN-failure-revoked / expired -> the sessions it signed in end ===============
  {
    const a = await pwLogin('A');
    const b = await pwLogin('B');
    assert.strictEqual(await me(a.S), 200);
    assert.strictEqual(await me(b.S), 200);
    const da = await devOf(a);
    assert.ok(db.prepare('SELECT 1 FROM user_tokens WHERE device_id = ?').get(da.id), 'the session carries its device id');
    users.deleteDevice(da.id);
    assert.strictEqual(await me(a.S), 401, 'deleteDevice: the old session cookie is dead');
    assert.strictEqual(await me(b.S), 200, 'another device keeps its session');
    // PIN login: the session belongs to the device behind the cookie
    users.locks.clear();
    const p = await req('POST', `${A}/login/pin`, { headers: b.D, body: { pin: PIN } });
    assert.strictEqual(p.status, 200);
    const S2 = { Cookie: jar(p)['__Host-ac_ext'] };
    assert.strictEqual(await me(S2), 200);
    assert.strictEqual((await req('POST', `${A}/login/forget`, { headers: b.D, body: {} })).status, 200);
    assert.strictEqual(await me(S2), 401, 'forget ends the PIN-login session');
    assert.strictEqual(await me(b.S), 401, 'and the password-login session of that device');
    // PIN-failure auto-revoke
    const c = await pwLogin('C');
    const keep = await pwLogin('D');
    for (let i = 0; i < 5; i += 1) await req('POST', `${A}/login/pin`, { headers: c.D, body: { pin: '000000' } });
    assert.strictEqual(users.resolveDevice(c.D.Cookie.split('=')[1]), null, 'device deleted at the limit');
    assert.strictEqual(await me(c.S), 401, 'PIN-failure revoke kills the session');
    assert.strictEqual(await me(keep.S), 200);
    // admin removal of one / all devices
    const dk = await devOf(keep);
    assert.strictEqual(users.deleteDevices(anna.id, dk.id), 1);
    assert.strictEqual(await me(keep.S), 401, 'deleteDevices(user, id)');
    const e = await pwLogin('E');
    users.deleteDevices(anna.id);
    assert.strictEqual(await me(e.S), 401, 'deleteDevices(user)');
    // expiry of the device row
    const f = await pwLogin('F');
    db.prepare('UPDATE user_devices SET expires_at = 1').run();
    assert.ok(users.purgeDevices() >= 1);
    assert.strictEqual(await me(f.S), 401, 'an expired device takes its sessions along');
    // the revoke event closes an open stream of that session (user.revoked, matched by token id)
    const g = await pwLogin('G');
    const sse = await req('GET', `${A}/events`, { headers: g.S, stream: true });
    assert.strictEqual(sse.status, 200);
    const ended = new Promise((r) => sse.res.on('close', r));
    sse.res.resume();
    users.deleteDevices(anna.id);
    await Promise.race([ended, sleep(2000).then(() => assert.fail('stream stayed open after the device was revoked'))]);
  }

  // === 1b. streams end with their session and with the admin password (external hub) ================================
  {
    const mkRes = () => ({ ended: false, writableLength: 0, writeHead() {}, write() { return true; }, end() { this.ended = true; } });
    let clock = 1000;
    let on = true;
    const panelsStub = { published: () => [], version: () => 1, tilesFor: () => [] };
    const hub = createHub({ users, panels: panelsStub, registry, variables, ruleStore, bus: new EventEmitter(), log: () => {}, now: () => clock, adminOn: () => on });
    const user = { id: anna.id, name: 'Anna', role: 'user' };
    const r1 = mkRes(); const r2 = mkRes(); const r3 = mkRes();
    hub.connect({ on() {} }, r1, { user, tokenId: 'x1', scopes: ['read'], expiresAt: 5000 });
    hub.connect({ on() {} }, r2, { user, tokenId: 'x2', scopes: ['read'], expiresAt: null });
    hub.sweep();
    assert.deepStrictEqual([r1.ended, r2.ended], [false, false], 'nothing ends early');
    clock = 5000;
    hub.sweep();
    assert.deepStrictEqual([r1.ended, r2.ended], [true, false], 'the stream ends when its session expires');
    on = false;
    hub.connect({ on() {} }, r3, { user, tokenId: 'x3', scopes: ['read'], expiresAt: null });
    hub.sweep();
    assert.strictEqual(r2.ended && r3.ended, true, 'admin password off: every stream of the external hub ends');
    hub.close();
    // a LAN hub (no adminOn) is unaffected by it
    const lan = createHub({ users, panels: panelsStub, registry, variables, ruleStore, bus: new EventEmitter(), log: () => {}, now: () => clock });
    const r4 = mkRes();
    lan.connect({ on() {} }, r4, { user, tokenId: 'x4', scopes: ['read'], expiresAt: null });
    lan.sweep();
    assert.strictEqual(r4.ended, false);
    lan.close();
    // Users.resolve reports the expiry
    let now = 10000;
    const u2 = new Users({ db: openDb(':memory:'), bus: new EventEmitter(), now: () => now });
    const w = u2.save({ name: 'W', role: 'user', pin: '1234' });
    const tk = u2.createToken(w.id, { kind: 'session', scopes: ['read'], realm: 'ext', ttlMs: 5000 });
    assert.strictEqual(u2.resolve(tk.token, 'ext').expiresAt, 15000);
    // end to end over the external server: ping tick ends a stream whose session ran out / when the admin password goes off
    const h = await pwLogin('H');
    db.prepare('UPDATE user_tokens SET expires_at = ? WHERE realm = ? AND device_id IS NOT NULL').run(Date.now() + 250, 'ext');
    const s1 = await req('GET', `${A}/events`, { headers: h.S, stream: true });
    assert.strictEqual(s1.status, 200);
    s1.res.resume();
    await Promise.race([new Promise((r) => s1.res.on('close', r)), sleep(3000).then(() => assert.fail('stream outlived its session'))]);
    const h2 = await pwLogin('H2');
    const s2 = await req('GET', `${A}/events`, { headers: h2.S, stream: true });
    s2.res.resume();
    const closed = new Promise((r) => s2.res.on('close', r));
    adminOn = false;
    await Promise.race([closed, sleep(3000).then(() => assert.fail('stream stayed open with the admin password off'))]);
    adminOn = true;
  }

  // === 2. transitive unlock over variables (external only) ==========================================================
  {
    const list = ruleStore.cachedList();
    assert.strictEqual(unlocksExternal(ruleStore.get(setOpen.id), list), true, 'writes a variable an unlocking rule reads');
    assert.strictEqual(unlocksExternal(ruleStore.get(setOther.id), list), false, 'unrelated variable');
    assert.strictEqual(unlocksExternal(ruleStore.get(lampRule.id), list), false);
    assert.strictEqual(unlocksExternal(ruleStore.get(directOpen.id), list), true);
    assert.strictEqual(unlocksExternal(null, list), false);
    // a trigger on the variable counts as a read, and the chain is followed (A sets mid, B reads mid and sets open)
    variables.save({ id: 'mid', name: 'Mid', type: 'boolean', value: 'false' });
    const chain = rule('Chain', [{ type: 'variable', varId: 'mid', value: 'true' }]);
    assert.strictEqual(unlocksExternal(ruleStore.get(chain.id), ruleStore.cachedList()), false, 'not yet connected');
    rule('Mid to open', [{ type: 'variable', varId: 'open', value: 'true' }], [{ kind: 'variable', varId: 'mid', op: '=', value: 'true' }]);
    assert.strictEqual(unlocksExternal(ruleStore.get(chain.id), ruleStore.cachedList()), true, 'two hops');
    assert.deepStrictEqual(['open', 'other', 'mid'].map((v) => varUnlocksExternal(v, ruleStore.cachedList())), [true, false, true]);

    const s = await pwLogin('T');
    const press = (label, body = {}) => req('POST', `${A}/tiles/${tid(label)}/press`, { headers: s.S, body });
    const sent0 = sent.length;
    const before = variables.get('open').value;
    for (const [label, body] of [['Scene set open', {}], ['Auto set open', { value: true }]]) {
      const r = await press(label, body);
      assert.strictEqual(r.status, 403, label);
      assert.strictEqual(r.body.code, 'external.noUnlock', label);
    }
    const ch = await req('POST', `${A}/tiles/${tid('Scene set open')}/challenge`, { headers: s.S, body: {} });
    assert.strictEqual(ch.status, 403);
    assert.strictEqual(ch.body.code, 'external.noUnlock');
    assert.deepStrictEqual(variables.get('open').value, before, 'the variable was not written');
    assert.strictEqual((await press('Scene set other')).status, 200, 'unrelated variable is not blocked');
    assert.strictEqual((await press('Scene lamp')).status, 200);
    // direct automation: enabling is denied with unlock "never", disabling stays possible
    ext({ port, unlock: 'never' });
    const en = await press('Auto open', { value: true });
    assert.strictEqual(en.status, 403);
    assert.strictEqual(en.body.code, 'external.noUnlock');
    assert.strictEqual((await press('Auto open', { value: false })).status, 200, 'disabling is allowed');
    assert.strictEqual(ruleStore.get(directOpen.id).enabled, false);
    ruleStore.setEnabled(directOpen.id, true);
    ext({ port });
    assert.strictEqual((await press('Auto lamp', { value: false })).status, 200);
    await sleep(50);
    assert.ok(!sent.slice(sent0).some((x) => x.deviceId === 'LOCK1'), 'no lock command');
    // chat from outside: confirm re-authorizes with the external flag
    const tileAct = (label, op) => { const x = panels.tile(tid(label)).tile; return { type: 'tile', tileId: x.id, linkSig: JSON.stringify(x.link), op }; };
    const skipAct = (ruleId, type = 'skip') => ({ type, ruleId, from: Date.now(), until: Date.now() + 3600000 });
    const varAct = (varId) => ({ type: 'variable', varId, value: true });
    const confirm = async (a) => { chatAct = a; return req('POST', `${A}/chat/confirm`, { headers: s.S, body: { id: 'c' } }); };
    for (const a of [varAct('open'), tileAct('Scene set open', 'run'), tileAct('Auto set open', 'on'), skipAct(setOpen.id), skipAct(setOpen.id, 'unskip')]) {
      const r = await confirm(a);
      assert.strictEqual(r.status, 200, r.text);
      assert.strictEqual(r.body.ok, false, `chat from outside: ${JSON.stringify(a)}`);
    }
    assert.deepStrictEqual(variables.get('open').value, before, 'chat did not write the variable');
    assert.strictEqual(runtime.skips().length, 0);
    for (const a of [varAct('other'), skipAct(setOther.id), skipAct(setOther.id, 'unskip')]) assert.strictEqual((await confirm(a)).body.ok, true, `chat from outside: ${JSON.stringify(a)}`);
    variables.setValue('other', false);
    // the same tile on the internal port is unchanged
    const lanSrv = createUserServer({ ...deps });
    await new Promise((r) => lanSrv.listen(0, '127.0.0.1', r));
    const intTok = users.createToken(anna.id, { kind: 'session', scopes: ['read', 'control', 'view', 'account'] }).token;
    const lan = (method, p, body) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: lanSrv.address().port, method, path: p, headers: { Cookie: `ac_user=${intTok}`, 'Content-Type': 'application/json' } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
      r.on('error', reject);
      r.end(body === undefined ? undefined : JSON.stringify(body));
    });
    assert.strictEqual((await lan('POST', `${A}/tiles/${tid('Scene set open')}/press`, {})).status, 200, 'internal press still works');
    assert.strictEqual(variables.get('open').value, true);
    variables.setValue('open', false);
    chatAct = varAct('open');
    const lc = await lan('POST', `${A}/chat/confirm`, { id: 'c' });
    assert.strictEqual(JSON.parse(lc.body).ok, true, `chat on the LAN unchanged: ${lc.body}`);
    assert.strictEqual(variables.get('open').value, true);
    variables.setValue('open', false);
    // the same through the real route once the lock needs Face ID: refused on the LAN too
    setSetting(db, 'hm.passkeyLocks', [eid('LOCK1')]);
    for (const a of [varAct('open'), tileAct('Scene set open', 'run')]) {
      chatAct = a;
      assert.strictEqual(JSON.parse((await lan('POST', `${A}/chat/confirm`, { id: 'c' })).body).ok, false, `Face ID lock, chat on the LAN: ${JSON.stringify(a)}`);
    }
    assert.strictEqual(variables.get('open').value, false);
    setSetting(db, 'hm.passkeyLocks', []);
    chatAct = null;
    await new Promise((r) => { lanSrv.closeAllConnections(); lanSrv.close(r); });
  }

  // === 6. device-less PIN failures do not hold the global brake =====================================================
  {
    const g = new ExtGuard({ db: openDb(':memory:'), settings: () => ({ ...loadExternal(db), maxFails: 20 }) });
    for (let i = 0; i < 80; i += 1) g.fail(`198.51.100.${i + 1}`, 'no_device');
    assert.strictEqual(g.globalUntil, 0, 'many no_device failures from many addresses set no global block');
    assert.strictEqual(g.blockedFor('203.0.113.77'), 0, 'a fresh address can still sign in with a password');
    const p = new ExtGuard({ db: openDb(':memory:'), settings: () => ({ ...loadExternal(db), maxFails: 20 }) });
    for (let i = 0; i < 40; i += 1) p.fail(`198.51.100.${i + 1}`, 'bad_password');
    assert.ok(p.globalUntil > 0, 'password failures still set it');
    assert.ok(p.blockedFor('203.0.113.77') > 0);
    assert.strictEqual(p.blockedFor('203.0.113.77', { password: false }), 0, 'the device-PIN step is outside the global block');
    const q = new ExtGuard({ db: openDb(':memory:') });
    for (let i = 0; i < 5; i += 1) q.fail('198.51.100.9', 'no_device');
    assert.ok(q.blockedFor('198.51.100.9', { password: false }) > 0, 'per-address counting stays');
  }

  // === 7. auth_log is bounded at insert time =========================================================================
  {
    const g = new ExtGuard({ db: openDb(':memory:') });
    for (let i = 0; i < MAX_ROWS + 1200; i += 1) g.log('fail', '198.51.100.1', 'bad_pin');
    const n = g.db.prepare('SELECT COUNT(*) AS n FROM auth_log').get().n;
    assert.ok(n <= MAX_ROWS + 500 && n >= MAX_ROWS, `table stays bounded (${n})`);
    assert.ok(g.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'auth_log_event_ts'").get(), 'index of migration 18');
    assert.ok(g.db.prepare("SELECT 1 FROM pragma_table_info('user_tokens') WHERE name = 'device_id'").get());
    assert.ok(g.db.prepare('PRAGMA user_version').get().user_version >= 18);
  }

  // === 8. listener: serialised apply, no restart on an unchanged server ============================================
  {
    const p8 = await freePort();
    ext({ port: p8 });
    makes = 0;
    await listener.stop();
    const rs = await Promise.all([listener.apply(), listener.apply(), listener.apply()]);
    assert.ok(rs.every((x) => x.running && x.port === p8), 'overlapping applies all end running');
    assert.strictEqual(makes, 1, 'overlapping applies start one server');
    let closed = false;
    const sock = tls.connect({ host: '127.0.0.1', port: p8, servername: HOST, rejectUnauthorized: false });
    sock.on('close', () => { closed = true; });
    await new Promise((r) => sock.once('secureConnect', r));
    ext({ port: p8, maxFails: 7, banMinutes: [5, 10], unlock: 'never' }); // limits only
    assert.strictEqual((await listener.apply()).running, true);
    await sleep(100);
    assert.strictEqual(makes, 1, 'a limits-only change does not restart');
    assert.strictEqual(closed, false, 'the open connection survived');
    assert.strictEqual(listener.reload(), true);
    await listener.apply();
    assert.strictEqual(makes, 1, 'reload() then apply() does not restart either');
    const p9 = await freePort();
    ext({ port: p9 });
    assert.strictEqual((await listener.apply()).port, p9);
    assert.strictEqual(makes, 2, 'a port change restarts');
    await sleep(100);
    assert.strictEqual(closed, true);
    adminOn = false;
    assert.strictEqual((await listener.apply()).reason, 'adminPasswordOff', 'a running server stops when the admin password is off');
    adminOn = true;
    ext({ port: p9, enabled: false });
    assert.strictEqual((await listener.apply()).reason, 'disabled');
    await listener.stop();
    ext({ port });
    assert.strictEqual((await listener.apply()).running, true);
  }

  // === 10. further regressions ======================================================================================
  // LAN-only guard over HTTP (a fake peer address: the guard reads socket.remoteAddress)
  {
    const srv = createUserServer({ ...deps });
    const ask = (addr, url, host = 'localhost') => new Promise((resolve) => {
      const rq = { method: 'GET', url, headers: { host }, socket: { remoteAddress: addr }, on() {} };
      const heads = {};
      const rs = { setHeader(k, v) { heads[k] = v; }, writeHead(s) { this.status = s; }, write() {}, end() { resolve(this.status); } };
      srv.emit('request', rq, rs);
    });
    const urls = ['/health', '/', `${A}/login-options`, `${A}/me`];
    for (const u of urls) {
      assert.strictEqual(await ask('203.0.113.9', u), 403, `public address: ${u}`);
      assert.strictEqual(await ask('::ffff:93.184.216.34', u), 403, `public mapped address: ${u}`);
    }
    for (const u of ['/health', '/', `${A}/login-options`]) assert.strictEqual(await ask('192.168.1.5', u), 200, `private address: ${u}`);
    assert.strictEqual(await ask('192.168.1.5', `${A}/me`), 401);
    setSetting(db, 'external', { ...loadExternal(db), internalLanOnly: false });
    for (const u of ['/health', '/', `${A}/login-options`]) assert.strictEqual(await ask('203.0.113.9', u), 200, `internalLanOnly off: ${u}`);
    ext({ port });
  }

  // forged X-Forwarded-For: the ban and the log use the socket address
  {
    guard.unban('127.0.0.1');
    db.prepare('DELETE FROM auth_log').run();
    ext({ port, maxFails: 5 });
    for (let i = 0; i < 5; i += 1) {
      const r = await req('POST', `${A}/login/password`, { headers: { 'X-Forwarded-For': `203.0.113.${i + 10}`, 'X-Real-IP': `198.51.100.${i + 10}` }, body: { name: `Nobody-${i}`, password: 'Wrong-Horse-Battery-9' } });
      assert.strictEqual(r.status, 401);
    }
    const next = await req('POST', `${A}/login/password`, { headers: { 'X-Forwarded-For': '203.0.113.200' }, body: { name: 'Anna', password: PASSWORD } });
    assert.strictEqual(next.status, 429, 'the socket address is banned, a new forged address does not help');
    const ips = db.prepare('SELECT DISTINCT ip FROM auth_log').all().map((r) => r.ip);
    assert.deepStrictEqual(ips, ['127.0.0.1'], 'auth_log carries only the socket address');
    assert.ok(db.prepare("SELECT 1 FROM auth_log WHERE event = 'ban' AND ip = '127.0.0.1'").get());
    guard.unban('127.0.0.1');
    ext({ port });
  }

  // concurrent scrypt cap: the third parallel password login is answered 503 and not counted as a failure
  {
    const g = new ExtGuard({ db: openDb(':memory:') });
    const login = createExtLogin({ users, ext: { settings: () => loadExternal(db), guard: g }, scopesOf: () => ['read'] });
    const call = () => new Promise((resolve) => {
      const rq = { method: 'POST', socket: { remoteAddress: '198.51.100.7' }, headers: {} };
      const rs = { setHeader() {} };
      login.handle(rq, rs, { path: 'login/password', body: () => ({ name: 'Anna', password: 'Wrong-Horse-Battery-9' }), json: (b, s) => resolve(s || 200) });
    });
    const res = await Promise.all([call(), call(), call()]);
    assert.deepStrictEqual(res, [401, 401, 503], 'two checks run, the third is refused as busy');
    assert.strictEqual(g.db.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE event = 'fail'").get().n, 2, 'the busy answer is not a failure');
  }

  // inbox over the external port: own rows only, a foreign id is a 404 and untouched; admin push list shows counts only
  {
    notify.addMessage(anna.id, { title: 'ANNA-TITLE', body: 'ANNA-BODY' });
    notify.addMessage(cy.id, { title: 'CY-TITLE', body: 'CY-BODY' });
    const cyId = notify.messages(cy.id)[0].id;
    const annaId = notify.messages(anna.id)[0].id;
    const s = await pwLogin('I');
    const inbox = await req('GET', `${A}/messages`, { headers: s.S });
    assert.strictEqual(inbox.status, 200);
    assert.deepStrictEqual(inbox.body.messages.map((m) => m.id), [annaId]);
    assert.ok(!inbox.text.includes('CY-'), 'no foreign content');
    assert.strictEqual((await req('DELETE', `${A}/messages/${cyId}`, { headers: s.S, raw: '' })).status, 404);
    assert.strictEqual((await req('POST', `${A}/messages/read`, { headers: s.S, body: { id: String(cyId) } })).status, 404);
    assert.strictEqual(notify.messages(cy.id).length, 1, 'the foreign row is untouched');
    assert.strictEqual(notify.messages(cy.id)[0].read, false);
    assert.strictEqual((await req('GET', `${A}/messages`, { raw: undefined })).status, 401, 'no session, no inbox');
    const wp = new WebPush({ db, bus });
    const view = JSON.stringify(wp.adminView());
    const row = wp.adminView().users.find((u) => u.id === anna.id);
    assert.strictEqual(typeof row.messages, 'number');
    assert.ok(row.messages >= 1);
    for (const u of wp.adminView().users) assert.ok(!('title' in u) && !('body' in u) && !('link' in u), 'counts only');
    assert.ok(!/ANNA-TITLE|ANNA-BODY|CY-BODY/.test(view));
  }

  // external guest deny: a guest never gets anything on this port, whatever it presents
  {
    const lanTok = users.createToken(gast.id, { kind: 'session', scopes: ['read', 'control'] }).token;
    const apiTok = users.createToken(gast.id, { kind: 'api', scopes: ['read', 'control'] }).token;
    const extGuest = users.createToken(gast.id, { kind: 'session', scopes: ['read', 'control'], realm: 'ext', ttlMs: 60000 }).token;
    const gp = await req('POST', `${A}/login/password`, { body: { name: 'Gast', password: PASSWORD } });
    const bad = await req('POST', `${A}/login/password`, { body: { name: 'Nobody', password: PASSWORD } });
    assert.strictEqual(gp.status, 401);
    assert.strictEqual(gp.text, bad.text, 'a guest name answers like an unknown one');
    assert.ok(!gp.headers['set-cookie']);
    for (const h of [{ Cookie: `ac_user=${lanTok}` }, { Authorization: `Bearer ${apiTok}` }, { Cookie: `__Host-ac_ext=${extGuest}` }, { Cookie: `__Host-ac_ext=${lanTok}` }]) {
      assert.strictEqual((await req('GET', `${A}/me`, { headers: h })).status, 401, JSON.stringify(Object.keys(h)));
      assert.strictEqual((await req('GET', `${A}/model`, { headers: h })).status, 401);
    }
    assert.strictEqual((await req('GET', `${A}/me`, { headers: (await pwLogin('J')).S })).status, 200, 'a user still passes');
  }

  await listener.stop();
  console.log = realLog;
  { // a new certificate must be looked at again by an external port that is not running (e.g. refused earlier for 'no DNS name')
  const src = require('fs').readFileSync(require('path').join(__dirname, '../index.js'), 'utf8');
  assert.match(src, /function reloadUserTls\(\) \{\n  if \(!extListener\.reload\(\)\) extListener\.apply\(\)/, 'cert change re-applies a stopped external listener');
}
console.log('ship-check: ok');
})().catch((err) => { console.log = realLog; console.error(err); process.exit(1); });
