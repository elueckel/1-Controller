'use strict';
// "Open (pull the latch)" for locks: per-tile opt-in, same gates as unlocking, human session on the HTTP press route only.
// Fake HCU send, in-memory DB, software authenticator, loopback HTTPS; nothing touches a device.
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
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer } = require('../lib/web/user');
const { Passkeys } = require('../lib/core/passkeys');
const { ExtGuard, load: loadExternal } = require('../lib/core/extGuard');
const { tileOps } = require('../lib/ai/intents');
const { authenticator, create, get } = require('./fixtures/webauthn');

const HOST = 'home.example.test';
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-latch-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', `/CN=${HOST}`, '-addext', `subjectAltName=DNS:${HOST},IP:127.0.0.1`], { stdio: 'ignore' });
  const tls = { cert: fs.readFileSync(path.join(dir, 'c.pem')), key: fs.readFileSync(path.join(dir, 'k.pem')) };
  fs.rmSync(dir, { recursive: true, force: true });

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const item = (deviceId, capability, value) => ({ deviceId, channelIndex: 1, field: 'f', capability, name: deviceId, room: 'Flur', value });
  registry.sync('hm', [item('LOCKA', 'lock', 'LOCKED'), item('LOCKB', 'lock', 'LOCKED'), item('LOCKC', 'lock', 'LOCKED'), item('LOCKD', 'lock', 'LOCKED'), item('LOCKE', 'lock', 'LOCKED')]);
  const eid = (d) => registry.idFor('hm', d, 1, 'f');
  const sent = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (e, target) => { sent.push({ deviceId: e.deviceId, value: target.value }); return { path: '/x' }; } });
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, calendar: new Calendar({ db }), variables, groups: new Groups({ db, registry }), notify: new Notify({ db }), store: ruleStore, sleep: async () => {} });
  const users = new Users({ db, bus });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const pk = new Passkeys({ db });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const t = (label, e, extra = {}) => ({ label, icon: 'lock', visibleTo: 'household', link: { type: 'entity', entityId: eid(e), action: 'toggle' }, ...extra });
  const page = panels.save({ name: 'Flur', rooms: ['Flur'], values: [], tiles: [
    t('Plain latch', 'LOCKA', { latch: true }),
    t('Face latch', 'LOCKB', { latch: true }),
    t('No latch', 'LOCKC'),
    t('Fixed', 'LOCKD', { link: { type: 'fixed', entityId: eid('LOCKD'), value: 'UNLOCKED' } }),
    t('Latch 2', 'LOCKE', { latch: true }),
    t('Face fixed', 'LOCKB', { link: { type: 'fixed', entityId: eid('LOCKB'), value: 'UNLOCKED' } }),
  ] });
  assert.ok(panels.publish(page.id).ok);
  const tid = (l) => page.draft.tiles.find((x) => x.label === l).id;
  pk.setFlag(eid('LOCKB'), true);

  const mk = (opts) => new Promise((r) => { const s = createUserServer({ users, panels, registry, variables, ruleStore, arbiter, runtime, bus, passkeys: pk, tls, extraHosts: () => [HOST], log: () => {}, adminPort: 0, version: 'test', ...opts }); s.listen(0, '127.0.0.1', () => r(s)); });
  const srv = await mk({});
  const ext = (unlock) => { setSetting(db, 'external', { enabled: true, maxFails: 20, unlock }); return mk({ external: { settings: () => loadExternal(db), guard: new ExtGuard({ db }), adminOn: () => true, names: () => [HOST] } }); };
  const call = (s, method, p, { body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const port = s.address().port;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const r = https.request({ host: '127.0.0.1', port, method, path: p, agent: false, rejectUnauthorized: false, headers: { Host: `${HOST}:${port}`, ...(payload !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(payload);
  });
  const A = '/api/v1/app';
  const bearer = async (u, pin) => { const r = await call(srv, 'POST', `${A}/login`, { body: { userId: u.id, pin, bearer: true } }); assert.strictEqual(r.status, 200); return { Authorization: `Bearer ${r.body.token}` }; };
  const H = await bearer(anna, '1234');
  const press = (s, tile, body, headers = H) => call(s, 'POST', `${A}/tiles/${tid(tile)}/press`, { headers, body });
  const settle = () => new Promise((r) => setTimeout(r, 60));
  const seen = () => sent.map((x) => [x.deviceId, x.value]);

  // the model shows a boolean only, never an id; the fixed tile and the unflagged tile have none
  const model = (await call(srv, 'GET', `${A}/model`, { headers: H })).body;
  const tiles = model.panels.flatMap((p) => p.tiles);
  assert.deepStrictEqual(['Plain latch', 'Face latch', 'No latch', 'Fixed'].map((l) => tiles.find((x) => x.label === l).latch), [true, true, undefined, undefined]);
  assert.ok(!JSON.stringify(model).includes(eid('LOCKA')));

  // session press -> OPEN reaches the arbiter
  let r = await press(srv, 'Plain latch', { latch: true });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(seen(), [['LOCKA', 'OPEN']]);

  // deny: unflagged tile, fixed tile, bad latch values -> 403, nothing more is sent
  for (const [tile, body] of [['No latch', { latch: true }], ['Fixed', { latch: true }], ['Plain latch', { latch: 'true' }], ['Plain latch', { latch: false }], ['Plain latch', { latch: 1 }]]) {
    r = await press(srv, tile, body); assert.strictEqual(r.status, 403, `${tile} ${JSON.stringify(body)}`);
  }
  // deny: API token with read + control
  const api = { Authorization: `Bearer ${users.createToken(anna.id, { kind: 'api', label: 'x', scopes: ['read', 'control'] }).token}` };
  r = await press(srv, 'Latch 2', { latch: true }, api); assert.strictEqual(r.status, 403);
  // deny: a guest cannot even see the tile
  const G = await bearer(gast, '');
  r = await press(srv, 'Plain latch', { latch: true }, G); assert.strictEqual(r.status, 403);
  await settle();
  assert.deepStrictEqual(seen(), [['LOCKA', 'OPEN']], 'nothing else was sent');
  // chat can never offer a lock tile
  const ent = registry.get(eid('LOCKA'));
  assert.strictEqual(tileOps(panels.tile(tid('Plain latch')).tile, ent, null), null);

  // Face ID flagged lock: no assertion, replayed assertion, other tile's assertion -> refused; valid -> OPEN
  const OR = `https://${HOST}:${srv.address().port}`;
  const ctx = { rpId: HOST, origin: OR };
  const AE = authenticator('ec');
  const ro = pk.registerOptions({ user: anna, tokenId: 'home', ctx });
  pk.register({ user: anna, tokenId: 'home', ctx, label: 'Phone', credential: create(AE, ro, { origin: OR }) });
  const chal = async (tile) => (await call(srv, 'POST', `${A}/tiles/${tid(tile)}/challenge`, { headers: H, body: {} })).body;
  r = await press(srv, 'Face latch', { latch: true });
  assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.required');
  let ch = await chal('Face latch');
  assert.ok(ch.publicKey && ch.publicKey.challenge, 'the challenge route works for a latch press');
  let n = 1;
  const forOther = get(AE, await chal('Face fixed'), { origin: OR, counter: n++ });
  r = await press(srv, 'Face latch', { latch: true, assertion: forOther });
  assert.strictEqual(r.status, 403); assert.strictEqual(r.body.code, 'passkey.failed', 'assertion issued for another tile');
  ch = await chal('Face latch');
  const good = get(AE, ch, { origin: OR, counter: n++ });
  await settle();
  assert.deepStrictEqual(seen(), [['LOCKA', 'OPEN']], 'refusals sent nothing');
  r = await press(srv, 'Face latch', { latch: true, assertion: good });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(seen(), [['LOCKA', 'OPEN'], ['LOCKB', 'OPEN']]);
  r = await press(srv, 'Face latch', { latch: true, assertion: good });
  assert.strictEqual(r.body.code, 'passkey.failed', 'replay');
  await settle();
  assert.strictEqual(sent.length, 2);

  // external instance: 403 external.noUnlock unless unlock is 'passkey' and the lock is Face ID flagged
  const sess = users.createToken(anna.id, { kind: 'session', realm: 'ext', deviceId: 'legacy-device', scopes: ['read', 'control', 'view', 'account'] }).token;
  const X = { Cookie: `__Host-ac_ext=${sess}` };
  for (const mode of ['never', 'passkey']) {
    const xs = await ext(mode);
    r = await press(xs, 'Plain latch', { latch: true }, X);
    assert.strictEqual(r.status, 403, mode); assert.strictEqual(r.body.code, 'external.noUnlock', `${mode}: unflagged lock`);
    r = await press(xs, 'Face latch', { latch: true }, X);
    assert.strictEqual(r.status, 403, mode);
    assert.strictEqual(r.body.code, mode === 'never' ? 'external.noUnlock' : 'passkey.required', `${mode}: flagged lock`);
    await new Promise((res) => { xs.closeAllConnections(); xs.close(res); });
  }
  await settle();
  assert.strictEqual(sent.length, 2, 'nothing was sent from outside');

  await new Promise((res) => { srv.closeAllConnections(); srv.close(res); });
  console.log('lock-latch-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
