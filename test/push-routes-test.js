'use strict';
// Web Push routes: user port (sessions only, deny cases, no endpoint or key in any response) and admin port (page, settings, templates).
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { WebPush } = require('../lib/core/webpush');
const { RuleStore } = require('../lib/rules/store');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer } = require('../lib/web/user');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createPushRoutes } = require('../lib/web/pushRoutes');
const i18n = require('../lib/core/i18n');

(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const hm = (deviceId, field, capability, value) => ({ deviceId, channelIndex: 1, field, capability, name: deviceId, value });
  registry.sync('hm', [hm('L', 'lockState', 'lock', 'LOCKED'), hm('LAMP', 'on', 'switch', false)]);
  const lock = registry.idFor('hm', 'L', 1, 'lockState');
  const lamp = registry.idFor('hm', 'LAMP', 1, 'on');
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const calendar = new Calendar({ db });
  const ruleStore = new RuleStore({ db, bus });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const dev = crypto.createECDH('prime256v1'); dev.generateKeys();
  const subOf = (endpoint) => ({ endpoint, keys: { p256dh: dev.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') } });
  const pushed = []; // what the fake push service received
  const webPush = new WebPush({ db, bus, fetchImpl: async (u, o) => { pushed.push({ u, o }); return { status: 201 }; } });
  const notify = new Notify({ db, webPush });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const bob = users.save({ name: 'Bob', role: 'admin', pin: '4321' });
  const gast = users.save({ name: 'Gast', role: 'guest' });

  const server = createUserServer({ users, panels, registry, variables, ruleStore, arbiter, bus, log: () => {}, webPush, notify });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const A = '/api/v1/app';
  const call = (method, p, { body, token, ua } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw || '') }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(ua ? { 'User-Agent': ua } : {}) } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, body: b, text: d, headers: res.headers }); });
    });
    r.on('error', reject);
    r.end(raw);
  });
  const login = async (u, pin) => (await call('POST', `${A}/login`, { body: { userId: u.id, pin, bearer: true } })).body.token;
  const tA = await login(anna, '1234');
  const tB = await login(bob, '4321');
  const tG = await login(gast, '');
  const api = (await call('POST', `${A}/tokens`, { token: tA, body: { label: 'ro', scopes: ['read', 'control'] } })).body.token;
  const FCM = 'https://fcm.googleapis.com/fcm/send/';

  // deny: no auth, guest, API token
  for (const [method, p, body] of [['GET', 'push/status'], ['POST', 'push/subscribe', {}], ['POST', 'push/test', {}], ['PUT', 'push/events', { key: 'door.unlocked', on: true }]]) {
    assert.strictEqual((await call(method, `${A}/${p}`, { body })).status, 401, `${p} anonymous`);
    assert.strictEqual((await call(method, `${A}/${p}`, { token: tG, body })).status, 403, `${p} guest`);
    assert.strictEqual((await call(method, `${A}/${p}`, { token: api, body })).status, 403, `${p} api token`);
  }

  // status: public key only, no secret, no endpoint
  let st = await call('GET', `${A}/push/status`, { token: tA });
  assert.strictEqual(st.status, 200);
  assert.strictEqual(Buffer.from(st.body.publicKey, 'base64url').length, 65);
  assert.ok(!/vapidSecret|endpoint|fcm/.test(st.text));
  assert.ok(!st.body.events.some((e) => e.key === 'backup.failed'), 'a user is not offered admin events');

  // subscribe
  const ok = await call('POST', `${A}/push/subscribe`, { token: tA, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0) AppleWebKit Version/17 Safari/604', body: { subscription: subOf(`${FCM}anna1`) } });
  assert.strictEqual(ok.status, 201, ok.text);
  assert.strictEqual((await call('POST', `${A}/push/subscribe`, { token: tA, body: { subscription: subOf('http://fcm.googleapis.com/x') } })).status, 400);
  assert.strictEqual((await call('POST', `${A}/push/subscribe`, { token: tA, body: { subscription: subOf('https://evil.example/x') } })).status, 400);
  st = await call('GET', `${A}/push/status`, { token: tA });
  assert.strictEqual(st.body.devices[0].label, 'iPhone Safari');
  assert.ok(!st.text.includes('anna1'));
  assert.ok(db.prepare('SELECT 1 FROM push_users WHERE user_id=?').get(anna.id), 'a linked push user exists');

  // test: 3 per minute
  for (let i = 0; i < 3; i += 1) { const t = await call('POST', `${A}/push/test`, { token: tA, body: {} }); assert.strictEqual(t.status, 200, t.text); assert.strictEqual(t.body.sent, 1); }
  assert.strictEqual((await call('POST', `${A}/push/test`, { token: tA, body: {} })).status, 429);
  assert.strictEqual(pushed.length, 3);
  assert.strictEqual((await call('POST', `${A}/push/test`, { token: tB, body: {} })).status, 409, 'Bob has no device');

  // events: role-restricted
  assert.strictEqual((await call('PUT', `${A}/push/events`, { token: tA, body: { key: 'backup.failed', on: true } })).status, 403);
  assert.strictEqual((await call('PUT', `${A}/push/events`, { token: tB, body: { key: 'backup.failed', on: true } })).status, 200);
  const ev = await call('PUT', `${A}/push/events`, { token: tA, body: { key: 'door.unlocked', on: true } });
  assert.strictEqual(ev.body.events.find((e) => e.key === 'door.unlocked').on, true);
  assert.strictEqual((await call('PUT', `${A}/push/events`, { token: tA, body: { key: 'nope', on: true } })).status, 400);

  // Anna cannot remove Bob's device
  assert.strictEqual((await call('POST', `${A}/push/subscribe`, { token: tB, body: { subscription: subOf(`${FCM}bob1`) } })).status, 201);
  assert.strictEqual((await call('DELETE', `${A}/push/subscribe`, { token: tA, body: { endpoint: `${FCM}bob1` } })).status, 200);
  assert.strictEqual(webPush.count(bob.id), 1);

  // sign-out removes the device with the session
  assert.strictEqual(webPush.count(anna.id), 1);
  assert.strictEqual((await call('POST', `${A}/logout`, { token: tA, body: {} })).status, 200);
  assert.strictEqual(webPush.count(anna.id), 0, 'subscription ends with the session');

  // a server without Web Push has no such routes
  const bare = createUserServer({ users, panels, registry, variables, ruleStore, arbiter, bus, log: () => {} });
  await new Promise((r) => bare.listen(0, '127.0.0.1', r));
  const tB2 = await login(bob, '4321');
  const r404 = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: bare.address().port, path: `${A}/push/status`, headers: { Authorization: `Bearer ${tB2}` } }, (res) => { res.resume(); resolve(res.statusCode); }));
  assert.strictEqual(r404, 404);
  bare.close();

  // ---- admin port
  const auth = createAuth({ db });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createPushRoutes({ webPush, notify, ruleStore, registry, variables, groups, calendar })] });
  await new Promise((r) => admin.listen(0, '127.0.0.1', r));
  const adm = (method, p, obj) => new Promise((resolve, reject) => {
    const raw = obj === undefined ? undefined : JSON.stringify(obj);
    const r = http.request({ host: '127.0.0.1', port: admin.address().port, method, path: p, headers: obj === undefined ? {} : { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(raw);
  });
  const page = await adm('GET', '/push');
  assert.strictEqual(page.status, 200);
  assert.ok(page.text.includes('href="/push"') && page.text.includes('/static/push.mjs'));
  assert.ok(!/<script(?![^>]*\ssrc=)/.test(page.text), 'no inline script');
  // German is the default (intended change: the page used to be English); English is available; no secret or endpoint in the page
  const vapid = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='webpush'").get().value).vapidSecret;
  assert.ok(page.text.includes('lang="de"') && page.text.includes(i18n.t('de', 'push.title')) && page.text.includes(i18n.t('de', 'push.status.ready', { n: 1 })), 'German page and status');
  assert.ok(!page.text.includes('Notifications') && !page.text.includes(vapid) && !page.text.includes('fcm.googleapis.com') && !page.text.includes('bob1'), 'no English title, no secret or endpoint');
  i18n.setHousehold('en');
  const pageEn = await adm('GET', '/push');
  assert.ok(pageEn.text.includes('lang="en"') && pageEn.text.includes(i18n.t('en', 'push.title')) && pageEn.text.includes(i18n.t('en', 'push.lede')) && !pageEn.text.includes(vapid));
  i18n.setHousehold('de');
  const view = await adm('GET', '/api/v1/webpush');
  assert.strictEqual(view.status, 200);
  const secret = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='webpush'").get().value).vapidSecret;
  assert.ok(!view.text.includes(secret) && !/vapidSecret|endpoint/.test(view.text));
  assert.ok(view.body.events.find((e) => e.key === 'door.unlocked').members >= 1);
  assert.ok(view.body.candidates.lock.some((c) => c.id === lock));
  assert.strictEqual((await adm('PUT', '/api/v1/settings/webpush', { hosts: ['not a host'] })).status, 400);
  assert.strictEqual((await adm('PUT', '/api/v1/settings/webpush', { hcuOfflineMin: 30 })).body.hcuOfflineMin, 30);

  // templates: wrong capability 400, lock 201 and disabled
  assert.strictEqual((await adm('POST', '/api/v1/webpush/templates/door.unlocked', { entityId: lamp })).status, 400);
  assert.strictEqual((await adm('POST', '/api/v1/webpush/templates/climate.problem', { entityId: lock })).status, 404);
  const made = await adm('POST', '/api/v1/webpush/templates/door.unlocked', { entityId: lock });
  assert.strictEqual(made.status, 201, made.text);
  assert.strictEqual(ruleStore.get(made.body.id).enabled, false);
  // weather template: needs an alarm entity (a lamp or lock is refused), creates a disabled rule on it, and the push page lists the alarm as a candidate
  registry.sync('climate', [{ deviceId: 'signals', channelIndex: 0, field: 'warning.heat', capability: 'alarm', name: 'Heat warning', value: false }]);
  const alarm = registry.idFor('climate', 'signals', 0, 'warning.heat');
  assert.ok((await adm('GET', '/api/v1/webpush')).body.candidates.weather.some((c) => c.id === alarm));
  assert.strictEqual((await adm('POST', '/api/v1/webpush/templates/weather.warning', { entityId: lamp })).status, 400);
  assert.strictEqual((await adm('POST', '/api/v1/webpush/templates/weather.warning', { entityId: lock })).status, 400);
  const wmade = await adm('POST', '/api/v1/webpush/templates/weather.warning', { entityId: alarm });
  assert.strictEqual(wmade.status, 201, wmade.text);
  const wrule = ruleStore.get(wmade.body.id);
  assert.strictEqual(wrule.enabled, false);
  assert.strictEqual(wrule.triggers[0].entityId, alarm);
  assert.strictEqual(wrule.branches[0].actions[0].recipientId, 'event:weather.warning');

  // test send
  assert.strictEqual((await adm('POST', '/api/v1/webpush/test', { userId: 'nope' })).status, 404);
  assert.strictEqual((await adm('POST', '/api/v1/webpush/test', { userId: anna.id })).status, 409);
  const before = pushed.length;
  assert.deepStrictEqual((await adm('POST', '/api/v1/webpush/test', { userId: bob.id })).body, { sent: 1, total: 1 });
  assert.strictEqual(pushed.length, before + 1);

  // deny: password on, no session -> login page, no push page
  assert.strictEqual((await adm('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' })).status, 200);
  await adm('POST', '/api/v1/auth/confirm', {});
  const locked = await adm('GET', '/push');
  assert.ok(locked.text.includes('type="password"') && !locked.text.includes('id="people"'), 'login page without a session');
  assert.strictEqual((await adm('GET', '/api/v1/webpush')).status, 401);

  server.close(); admin.close();
  console.log('push-routes: ok');
})().catch((err) => { console.error(err); process.exit(1); });
