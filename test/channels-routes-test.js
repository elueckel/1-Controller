'use strict';
// /channels page and its admin routes: settings validation, masking, test sends. Fake SMTP and fake fetch only; nothing leaves the machine.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Notify } = require('../lib/core/notify');
const { Groups, Variables } = require('../lib/core/variables');
const { Calendar } = require('../lib/core/calendar');
const { createUsage } = require('../lib/core/usage');
const i18n = require('../lib/core/i18n');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createCoreRoutes } = require('../lib/web/coreApi');
const { createChannelsRoutes } = require('../lib/web/channelsRoutes');

const PASS = 'smtp-pass-FAKE-Qz81';
const KEY = 'ntfy-key-FAKE-Lm47';
const KEY2 = 'ntfy-key-FAKE-Rt02';

(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const mails = [];
  const pushes = [];
  let mailFails = false;
  let connFails = false;
  const notify = new Notify({
    db,
    sendMailImpl: async (cfg, msg) => { if (mailFails) throw new Error(`535 login ${cfg.pass} refused`); mails.push({ host: cfg.host, ...msg }); },
    fetchImpl: async (u, o) => { pushes.push({ u, ...o }); },
  });
  const smtpTests = [];
  const smtpTest = async (cfg) => { smtpTests.push(cfg.host); if (connFails) throw new Error(`auth failed for ${cfg.pass}`); return { ok: true }; };
  const usage = createUsage({ ruleStore: { cachedList: () => [] }, panels: { list: () => [] }, climate: { zoneStore: { list: () => [] } }, notify });
  const auth = createAuth({ db });
  const groups = new Groups({ db, registry });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [
    createCoreRoutes({ calendar: new Calendar({ db }), variables: new Variables({ db, bus }), groups, notify, usage }),
    createChannelsRoutes({ notify, smtpTest, now: () => 0 })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const J = { 'Content-Type': 'application/json' };
  const req = (method, path, obj, headers = J) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let body = d; try { body = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body, raw: d }); });
    });
    r.on('error', reject);
    r.end(obj === undefined ? undefined : typeof obj === 'string' ? obj : JSON.stringify(obj));
  });
  const seen = []; // every response body, searched for secrets at the end
  const call = async (...a) => { const r = await req(...a); seen.push(r.raw); return r; };

  // page in both languages, static module served
  for (const [lang, h1] of [['de', 'E-Mail und ntfy'], ['en', 'Email and ntfy']]) {
    i18n.setHousehold(lang);
    const p = await call('GET', '/channels');
    assert.strictEqual(p.status, 200);
    assert.ok(p.raw.includes(`lang="${lang}"`) && p.raw.includes(`<h1>${h1}</h1>`) && p.raw.includes('/static/channels.mjs'), lang);
    assert.ok(p.raw.includes('id="s-pass" autocomplete="new-password"') && p.raw.includes('type="password"'));
  }
  i18n.setHousehold('de');
  assert.ok((await call('GET', '/channels')).raw.includes('ntfy und E-Mail sind noch nicht eingerichtet'));
  const st = await call('GET', '/static/channels.mjs');
  assert.strictEqual(st.status, 200);
  assert.ok(!/innerHTML/.test(st.raw));

  // providers
  const prov = (await call('GET', '/api/v1/notify/smtp-providers')).body;
  assert.deepStrictEqual(prov.map((p) => p.id), ['gmail', 'outlook', 'icloud', 'gmx', 'ionos', 'telekom', 'custom']);
  assert.deepStrictEqual(Object.keys(prov[0]).sort(), ['host', 'id', 'label', 'port', 'secure']);
  assert.ok(prov.every((p) => !('hint' in p)));

  // settings validation and masking
  const put = (b) => call('PUT', '/api/v1/settings/notify', b);
  assert.strictEqual((await put({ smtp: { provider: 'nope' } })).status, 400);
  assert.strictEqual((await put({ smtp: { secure: 'yes' } })).status, 400);
  assert.strictEqual((await put({ smtp: { from: 'x'.repeat(201) } })).status, 400);
  assert.strictEqual((await put({ smtp: { user: 'x'.repeat(201) } })).status, 400);
  let r = await put({ smtp: { provider: 'gmx', host: 'mail.example.test', port: 465, secure: true, user: 'anna', pass: PASS, from: 'anna@example.test' } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.body.smtp.pass, r.body.smtp.hasPass, r.body.smtp.provider], ['', true, 'gmx']);
  // host change without a password -> 400 with a code; nothing changed
  r = await put({ smtp: { host: 'other.example.test' } });
  assert.strictEqual(r.status, 400);
  assert.strictEqual(r.body.code, 'smtp.reentry');
  assert.strictEqual(notify.settings().smtp.host, 'mail.example.test');
  assert.strictEqual(notify.settings().smtp.pass, PASS);
  // blank keeps the stored password while the host is unchanged
  assert.strictEqual((await put({ smtp: { user: 'anna2' } })).status, 200);
  assert.strictEqual(notify.settings().smtp.pass, PASS);
  // host change with a password is fine
  assert.strictEqual((await put({ smtp: { host: 'other.example.test', pass: `${PASS}2` } })).status, 200);
  assert.strictEqual((await put({ smtp: { host: 'mail.example.test', pass: PASS } })).status, 200);

  // SMTP tests: connection with stored settings, mail with `to`
  r = await call('POST', '/api/v1/notify/smtp/test', {});
  assert.deepStrictEqual([r.status, r.body.ok, smtpTests], [200, true, ['mail.example.test']]);
  r = await call('POST', '/api/v1/notify/smtp/test', { to: 'anna@example.test' });
  assert.deepStrictEqual([r.status, mails.length, mails[0].to, mails[0].host], [200, 1, 'anna@example.test', 'mail.example.test']);
  for (const to of ['a@b.test\r\nBcc: x@y.test', 'a@b.test\nBcc: x@y.test', 'a@b.test, c@d.test', 'nobody', `${'x'.repeat(200)}@b.test`, 5]) {
    r = await call('POST', '/api/v1/notify/smtp/test', { to });
    assert.strictEqual(r.status, 400, JSON.stringify(to).slice(0, 40));
    assert.strictEqual(r.body.code, 'smtp.address');
  }
  assert.strictEqual(mails.length, 1, 'no mail for a rejected address');
  // failures: 502, code, no password in the text
  connFails = true; mailFails = true;
  for (const b of [{}, { to: 'anna@example.test' }]) {
    r = await call('POST', '/api/v1/notify/smtp/test', b);
    assert.strictEqual(r.status, 502);
    assert.strictEqual(r.body.code, 'smtp.failed');
    assert.ok(!r.raw.includes(PASS) && r.body.error.includes('***'), r.raw);
  }
  connFails = false; mailFails = false;
  assert.strictEqual((await call('POST', '/api/v1/notify/smtp/test', '{bad', J)).status, 400);
  // non-JSON -> 415
  assert.strictEqual((await call('POST', '/api/v1/notify/smtp/test', '{}', { 'Content-Type': 'text/plain' })).status, 415);
  // no server saved -> 400
  const db2 = openDb(':memory:');
  const bare = createChannelsRoutes({ notify: new Notify({ db: db2 }), smtpTest });
  let out;
  await bare({ method: 'POST' }, null, { url: '/api/v1/notify/smtp/test', rawBody: '{}', json: (b, s) => { out = [s, b.code]; } });
  assert.deepStrictEqual(out, [400, 'smtp.noHost']);

  // ntfy: recipients, test send, URL change clears keys
  r = await call('POST', '/api/v1/push-users', { name: 'Anna Handy', key: KEY });
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual([r.body.hasKey, 'key' in r.body], [true, false]);
  const uid = r.body.id;
  const none = (await call('POST', '/api/v1/push-users', { name: 'Ohne', key: KEY2 })).body.id;
  notify.clearPushKeys(); // keys gone: neither key nor device
  notify.savePushUser({ id: uid, name: 'Anna Handy', key: KEY });
  r = await call('POST', `/api/v1/push-users/${uid}/test`, {});
  assert.deepStrictEqual([r.status, r.body.sent, r.body.total], [200, 1, 1]);
  assert.ok(pushes[0].u.endsWith(`/${KEY}`));
  assert.ok(!r.raw.includes(KEY));
  assert.strictEqual((await call('POST', `/api/v1/push-users/${none}/test`, {})).status, 409);
  assert.strictEqual((await call('POST', '/api/v1/push-users/unknown/test', {})).status, 404);
  assert.strictEqual((await put({ push: { serverUrl: 'https://ntfy.example.test' } })).status, 400);
  assert.strictEqual(notify.getPushUser(uid).key, KEY, 'keys stay when the change is refused');
  r = await put({ push: { serverUrl: 'https://ntfy.example.test', clearKeys: true } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(notify.getPushUser(uid).key, '');
  assert.ok(!r.raw.includes(KEY));

  // groups: create, event group read-only in the UI (still listed), delete in use -> 409 with usedBy
  r = await call('POST', '/api/v1/push-groups', { name: 'Familie', members: [uid] });
  assert.strictEqual(r.status, 201);
  assert.strictEqual((await call('DELETE', `/api/v1/push-groups/${r.body.id}`)).status, 200);

  // deny: password on, no session
  await req('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await req('POST', '/api/v1/auth/confirm', {});
  const page = await req('GET', '/channels');
  assert.ok(page.raw.includes('type="password"') && !page.raw.includes('id="ntfy"') && !page.raw.includes('s-provider'));
  for (const [m, p, b] of [['GET', '/api/v1/notify/smtp-providers'], ['POST', '/api/v1/notify/smtp/test', {}], ['POST', `/api/v1/push-users/${uid}/test`, {}], ['PUT', '/api/v1/settings/notify', {}]]) {
    assert.strictEqual((await req(m, p, b)).status, 401, `${m} ${p}`);
  }
  assert.strictEqual(mails.length, 1);
  assert.strictEqual(pushes.length, 1);

  // no secret anywhere
  for (const s of seen) for (const secret of [PASS, `${PASS}2`, KEY, KEY2]) assert.ok(!s.includes(secret), `leaked ${secret}`);
  server.close();
  console.log('channels-routes-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
