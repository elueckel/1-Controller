'use strict';
// Web Push: RFC 8291 Appendix A vectors (checked against the RFC text), VAPID, SSRF allowlist,
// delivery against a local fake push service that decrypts what it receives, Notify integration.
const assert = require('node:assert');
const crypto = require('node:crypto');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const wp = require('../lib/core/webpush');
const { Notify, templateRule, EVENTS } = require('../lib/core/notify');
const { Users } = require('../lib/core/users');

const b = (s) => Buffer.from(s, 'base64url');
const V = { // RFC 8291 Appendix A and section 5
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  ecdh: 'kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs',
  ikm: 'S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg',
  cek: 'oIhVW04MRdy2XN9CiKLxTg',
  nonce: '4h_95klXJ5E_qnoN',
  ct: '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ',
  full: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};
const hkdf = (ikm, salt, info, n) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, n));

// receiver side (RFC 8291 section 4), used by the fake push service too
function decrypt(buf, uaPrivate, uaPublic, auth) {
  const salt = buf.subarray(0, 16);
  assert.strictEqual(buf.readUInt32BE(16), 4096);
  const idlen = buf[20];
  const asPublic = buf.subarray(21, 21 + idlen);
  const ct = buf.subarray(21 + idlen);
  const e = crypto.createECDH('prime256v1'); e.setPrivateKey(uaPrivate);
  const ikm = hkdf(e.computeSecret(asPublic), auth, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32);
  const cek = hkdf(ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  let pt = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  while (pt.length && pt[pt.length - 1] === 0) pt = pt.subarray(0, pt.length - 1);
  assert.strictEqual(pt[pt.length - 1], 2);
  return pt.subarray(0, pt.length - 1);
}

function newDevice() {
  const e = crypto.createECDH('prime256v1'); e.generateKeys();
  const auth = crypto.randomBytes(16);
  return { priv: e.getPrivateKey(), pub: e.getPublicKey(), auth, sub: (endpoint) => ({ endpoint, keys: { p256dh: e.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } }) };
}

(async () => {
  // --- RFC 8291 vectors, step by step ---
  const e = crypto.createECDH('prime256v1'); e.setPrivateKey(b(V.asPrivate));
  assert.deepStrictEqual(e.getPublicKey(), b(V.asPublic), 'as_public');
  const secret = e.computeSecret(b(V.uaPublic));
  assert.deepStrictEqual(secret, b(V.ecdh), 'ecdh_secret');
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), b(V.uaPublic), b(V.asPublic)]);
  assert.strictEqual(keyInfo.length, 144);
  const ikm = hkdf(secret, b(V.auth), keyInfo, 32);
  assert.deepStrictEqual(ikm, b(V.ikm), 'IKM');
  assert.deepStrictEqual(hkdf(ikm, b(V.salt), Buffer.from('Content-Encoding: aes128gcm\0'), 16), b(V.cek), 'CEK');
  assert.deepStrictEqual(hkdf(ikm, b(V.salt), Buffer.from('Content-Encoding: nonce\0'), 12), b(V.nonce), 'NONCE');
  const pt = b(V.plaintext);
  assert.strictEqual(pt.toString(), 'When I grow up, I want to be a watermelon');
  const msg = wp.encrypt(pt, { p256dh: V.uaPublic, auth: V.auth }, { salt: b(V.salt), asPrivate: V.asPrivate });
  assert.deepStrictEqual(msg, Buffer.concat([b(V.salt), Buffer.from([0, 0, 0x10, 0, 0x41]), b(V.asPublic), b(V.ct)]), 'header + ciphertext');
  assert.deepStrictEqual(msg, b(V.full), 'RFC section 5 message');
  assert.deepStrictEqual(decrypt(msg, b(V.uaPrivate), b(V.uaPublic), b(V.auth)), pt, 'receiver decrypts');

  // round trip with random keys and a big payload
  const dev = newDevice();
  const big = crypto.randomBytes(3000);
  assert.deepStrictEqual(decrypt(wp.encrypt(big, { p256dh: dev.pub, auth: dev.auth }), dev.priv, dev.pub, dev.auth), big);
  assert.throws(() => wp.encrypt(Buffer.alloc(4080), { p256dh: dev.pub, auth: dev.auth }));

  // --- buildPayload ---
  const pl = wp.buildPayload({ title: 'T', body: 'ü'.repeat(5000), tag: 'x', url: '/' });
  assert.ok(pl.length <= 3000);
  assert.strictEqual(JSON.parse(pl.toString()).title, 'T');
  assert.strictEqual(JSON.parse(wp.buildPayload({ title: 'a\u0000b', body: 'x', url: 'https://evil.example/' })).url, '/');
  assert.strictEqual(JSON.parse(wp.buildPayload({ title: 'a\u0000b', body: 'x', url: '/#/climate' })).url, '/#/climate');
  assert.strictEqual(JSON.parse(wp.buildPayload({ title: 'a\u0000b', body: 'x' })).title, 'ab');
  // unread badge: integer 0..999, anything else dropped
  const unreadOf = (u) => JSON.parse(wp.buildPayload({ title: 't', body: 'b', unread: u })).unread;
  assert.deepStrictEqual([unreadOf(0), unreadOf(5), unreadOf(5000)], [0, 5, 999]);
  for (const bad of [-1, 1.5, '3', NaN, null, undefined]) assert.strictEqual(unreadOf(bad), undefined, String(bad));
  assert.strictEqual(typeof wp.clean, 'function');

  // --- hostAllowed ---
  const H = wp.DEFAULT_HOSTS;
  for (const u of ['https://fcm.googleapis.com/x', 'https://web.push.apple.com/x', 'https://updates.push.services.mozilla.com/x', 'https://wns2-par02p.notify.windows.com/x']) assert.ok(wp.hostAllowed(u, H), u);
  for (const u of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com.evil.com/x', 'https://evil.com/fcm.googleapis.com', 'https://push.apple.com/x', 'https://user@fcm.googleapis.com/x', 'https://127.0.0.1/', 'https://[::1]/', 'nonsense']) assert.ok(!wp.hostAllowed(u, H), u);

  // --- cleanSubscription deny cases ---
  const ok = dev.sub('https://fcm.googleapis.com/fcm/send/abc');
  assert.ok(wp.cleanSubscription(ok, H));
  const bad = (sub) => assert.throws(() => wp.cleanSubscription(sub, H), (err) => err instanceof wp.WebPushError && err.status === 400);
  bad({ ...ok, keys: { ...ok.keys, p256dh: crypto.randomBytes(64).toString('base64url') } });
  bad({ ...ok, keys: { ...ok.keys, p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString('base64url') } });
  bad({ ...ok, keys: { ...ok.keys, auth: crypto.randomBytes(15).toString('base64url') } });
  bad({ ...ok, endpoint: `https://fcm.googleapis.com/${'a'.repeat(2000)}` });
  bad(null);

  // --- VAPID + persistence + no secret in views ---
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const w = new wp.WebPush({ db, bus });
  const pub = w.publicKey();
  assert.strictEqual(b(pub).length, 65);
  assert.strictEqual(new wp.WebPush({ db, bus }).publicKey(), pub, 'keys persist');
  const secretVal = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='webpush'").get().value).vapidSecret;
  assert.ok(secretVal);
  assert.ok(!JSON.stringify(w.adminView()).includes(secretVal) && !JSON.stringify(w.settings()).includes('vapidSecret'));
  // adminView counts messages per user, never contents
  db.prepare("INSERT INTO users (id,name,role,created_at,updated_at) VALUES ('mu','M','user',1,1)").run();
  db.prepare("INSERT INTO messages (user_id,ts,title,body) VALUES ('mu',1,'t','INBOXBODY'),('mu',2,'t','INBOXBODY')").run();
  assert.strictEqual(w.adminView().users.find((x) => x.id === 'mu').messages, 2);
  assert.ok(!JSON.stringify(w.adminView()).includes('INBOXBODY'));
  const hdr = wp.vapidAuth('https://fcm.googleapis.com/fcm/send/abc', { publicKey: pub, vapidSecret: secretVal }, 'mailto:a@b.invalid', 1000);
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(hdr);
  assert.ok(m && m[4] === pub);
  assert.deepStrictEqual(JSON.parse(b(m[1])), { typ: 'JWT', alg: 'ES256' });
  const claims = JSON.parse(b(m[2]));
  assert.strictEqual(claims.aud, 'https://fcm.googleapis.com');
  assert.ok(claims.exp - 1000 <= 86400 && claims.exp > 1000);
  const raw = b(m[4]);
  const vkey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: vkey, dsaEncoding: 'ieee-p1363' }, b(m[3])));

  // --- settings validation ---
  assert.throws(() => w.saveSettings({ hosts: ['evil host'] }), /invalid/);
  assert.throws(() => w.saveSettings({ subject: 'ftp://x' }), wp.WebPushError);
  assert.throws(() => w.saveSettings({ hcuOfflineMin: 0 }), wp.WebPushError);
  assert.throws(() => w.saveSettings({ hosts: [] }), wp.WebPushError);
  assert.strictEqual(w.publicKey(), pub, 'saving settings keeps the keys');

  // --- fake push service: decrypts like a device would ---
  const hits = { ok: 0, gone: 0, redirect: 0 };
  const received = [];
  const devOk = newDevice();
  const srv = http.createServer((req, res) => {
    if (req.url.startsWith('/ok/')) {
      hits.ok += 1;
      assert.strictEqual(req.headers['content-encoding'], 'aes128gcm');
      assert.ok(Number(req.headers.ttl) > 0);
      const a = /^vapid t=([\w-]+\.[\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(req.headers.authorization);
      assert.ok(a && (a[3] === w2.publicKey() || a[3] === w3.publicKey()));
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => { received.push(JSON.parse(decrypt(Buffer.concat(chunks), devOk.priv, devOk.pub, devOk.auth).toString())); res.writeHead(201); res.end(); });
      return;
    }
    req.resume();
    if (req.url === '/gone') { res.writeHead(410); res.end(); } else if (req.url === '/missing') { res.writeHead(404); res.end(); } else if (req.url === '/err') { res.writeHead(500); res.end(); } else if (req.url === '/slow') { setTimeout(() => { try { res.writeHead(201); res.end(); } catch { /* closed */ } }, 1500); } else if (req.url === '/redirect') { hits.redirect += 1; res.writeHead(302, { Location: '/ok/x' }); res.end(); } else { res.writeHead(500); res.end(); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const real = (u, o) => fetch(u.replace('https://fcm.googleapis.com', base), o);
  let mode = real;
  let clock = 1_000_000;
  const db2 = openDb(':memory:');
  const w2 = new wp.WebPush({ db: db2, bus, fetchImpl: (u, o) => mode(u, o), timeoutMs: 200, now: () => clock });
  db2.prepare("INSERT INTO users (id,name,role,created_at,updated_at) VALUES ('a','Anna','user',1,1)").run();
  const sub = (path, d = newDevice()) => w2.subscribe('a', 'tok1', d.sub(`https://fcm.googleapis.com${path}`), 'Mozilla/5.0 (iPhone) Safari');
  const state = () => db2.prepare('SELECT endpoint, last_error FROM push_subscriptions').all();

  sub('/ok/1', devOk);
  let r = await w2.sendToUser('a', { title: 'Hi', body: 'There', tag: 't', url: '/' });
  assert.deepStrictEqual([r.sent, r.total], [1, 1]);
  assert.deepStrictEqual(received[0], { title: 'Hi', body: 'There', tag: 't', url: '/' });
  assert.strictEqual(w2.list('a')[0].label, 'iPhone Safari');
  assert.ok(!JSON.stringify(w2.list('a')).includes('fcm'), 'list never returns the endpoint');
  db2.prepare('DELETE FROM push_subscriptions').run();

  sub('/gone'); sub('/missing');
  r = await w2.sendToUser('a', { title: 'x', body: 'y' });
  assert.strictEqual(r.sent, 0);
  assert.strictEqual(state().length, 0, '404/410 delete the row');

  sub('/slow');
  r = await w2.sendToUser('a', { title: 'x', body: 'y' });
  assert.strictEqual(state()[0].last_error, 'timeout');
  db2.prepare('DELETE FROM push_subscriptions').run();

  const okBefore = hits.ok;
  sub('/redirect');
  r = await w2.sendToUser('a', { title: 'x', body: 'y' });
  assert.strictEqual(r.sent, 0);
  assert.ok(state()[0].last_error);
  assert.strictEqual(hits.ok, okBefore, 'redirect not followed');
  db2.prepare('DELETE FROM push_subscriptions').run();

  sub('/err');
  await w2.sendToUser('a', { title: 'x', body: 'y' });
  assert.strictEqual(state()[0].last_error, 'HTTP 500');
  db2.prepare('DELETE FROM push_subscriptions').run();

  mode = async () => { throw new TypeError('fetch failed'); };
  sub('/ok/2');
  r = await w2.sendToUser('a', { title: 'x', body: 'y' });
  assert.deepStrictEqual([r.sent, state()[0].last_error], [0, 'network error']);

  // the allowlist is checked again at send time
  w2.saveSettings({ hosts: ['push.example.com'] });
  mode = real;
  r = await w2.sendToUser('a', { title: 'x', body: 'y' });
  assert.strictEqual(state()[0].last_error, 'host not allowed');
  assert.throws(() => sub('/ok/3'), wp.WebPushError, 'custom allowlist applies at subscribe');
  w2.saveSettings({ hosts: wp.DEFAULT_HOSTS });

  // per-user rate limit: no fetch once exceeded
  let calls = 0;
  mode = async () => { calls += 1; return { status: 201 }; };
  clock += 4 * 3600e3;
  for (let i = 0; i < 40; i += 1) r = await w2.sendToUser('a', { title: 'x', body: 'y' });
  assert.deepStrictEqual(r.failures, ['rate limited']);
  assert.strictEqual(calls, 30);

  // revocation removes the device's rows
  bus.emit('user.revoked', { userId: 'a', tokenId: 'tok1' });
  assert.strictEqual(w2.count('a'), 0);

  // --- Notify integration ---
  const db3 = openDb(':memory:');
  const bus3 = new EventEmitter();
  let n3 = 1_000_000;
  const w3 = new wp.WebPush({ db: db3, bus: bus3, now: () => n3, fetchImpl: (u, o) => real(u, o) });
  const ntfy = [];
  const notify = new Notify({ db: db3, webPush: w3, now: () => n3, fetchImpl: async (u, o) => { ntfy.push({ u, o }); return {}; } });
  db3.prepare("INSERT INTO users (id,name,role,created_at,updated_at) VALUES ('a','Anna','user',1,1),('b','Bob','admin',1,1)").run();
  const anna = { id: 'a', name: 'Anna', role: 'user' };
  const bob = { id: 'b', name: 'Bob', role: 'admin' };
  const annaPu = notify.ensureAppPushUser(anna);
  assert.strictEqual(notify.ensureAppPushUser(anna), annaPu);
  assert.strictEqual(notify.getPushUser(annaPu).userId, 'a');

  // PINs never leave in a payload
  setSetting(db3, 'hm.lockPins', { D: '482915' });
  received.length = 0;
  w3.subscribe('a', 't', devOk.sub('https://fcm.googleapis.com/ok/n1'), 'x');
  let res = await notify.push({ recipientType: 'user', recipientId: annaPu, title: 'Door 482915', body: 'code 482915 used' });
  assert.strictEqual(res.sent, 1);
  assert.strictEqual(ntfy.length, 0, 'web push first, ntfy untouched');
  assert.ok(!JSON.stringify(received).includes('482915'));
  assert.ok(JSON.stringify(received).includes('••••'));

  // all web push failing + a key -> ntfy
  db3.prepare('UPDATE push_users SET key=? WHERE id=?').run('hm-anna', annaPu);
  db3.prepare('UPDATE push_subscriptions SET endpoint=? WHERE user_id=?').run('https://fcm.googleapis.com/err', 'a');
  res = await notify.push({ recipientType: 'user', recipientId: annaPu, title: 'T', body: 'code 482915' });
  assert.strictEqual(res.sent, 1);
  assert.strictEqual(ntfy.length, 1);
  assert.ok(!ntfy[0].o.body.includes('482915') && !ntfy[0].o.headers.Title.includes('482915'));
  // linked, no device, key -> ntfy
  db3.prepare('DELETE FROM push_subscriptions').run();
  await notify.push({ recipientType: 'user', recipientId: annaPu, title: 'T', body: 'b' });
  assert.strictEqual(ntfy.length, 2);
  db3.prepare("UPDATE push_users SET key='' WHERE id=?").run(annaPu);

  // opt-in
  assert.throws(() => notify.setOptIn(anna, 'backup.failed', true), (err) => err.status === 403);
  assert.throws(() => notify.setOptIn(anna, 'nope', true), (err) => err.status === 400);
  assert.ok(notify.optIns(anna).every((o) => o.key !== 'backup.failed'));
  assert.ok(notify.setOptIn(anna, 'door.unlocked', true).find((o) => o.key === 'door.unlocked').on);
  assert.ok(notify.getPushGroup('event:door.unlocked').members.includes(annaPu));
  assert.ok(!notify.setOptIn(anna, 'door.unlocked', false).find((o) => o.key === 'door.unlocked').on);
  notify.setOptIn(anna, 'door.unlocked', true);

  // alerts: group missing -> quiet; delivered; cooldown
  await notify.alert('hcu.offline', { title: 'x', body: 'y' });
  w3.subscribe('a', 't', devOk.sub('https://fcm.googleapis.com/ok/n2'), 'x');
  received.length = 0;
  await notify.alert('door.unlocked', { title: 'Door', body: 'open' });
  assert.strictEqual(received.length, 1);
  await notify.alert('door.unlocked', { title: 'Door', body: 'open' });
  assert.strictEqual(received.length, 1, 'cooldown');
  n3 += 31 * 60e3;
  await notify.alert('door.unlocked', { title: 'Door', body: 'open' });
  assert.strictEqual(received.length, 2);

  // a demoted admin loses admin-only opt-ins; a leftover one can be switched off, never on
  {
    const users = new Users({ db: db3, bus: bus3 });
    const members = (k) => notify.getPushGroup(`event:${k}`).members;
    notify.setOptIn(bob, 'backup.failed', true);
    notify.setOptIn(bob, 'door.unlocked', true);
    const bobPu = notify.ensureAppPushUser(bob);
    users.save({ id: 'b', name: 'Bob', role: 'user', pin: '2468' });
    assert.ok(!members('backup.failed').includes(bobPu) && members('door.unlocked').includes(bobPu));
    w3.subscribe('b', 't', devOk.sub('https://fcm.googleapis.com/ok/b1'), 'x');
    received.length = 0;
    const inbox = () => db3.prepare("SELECT COUNT(*) n FROM messages WHERE user_id='b'").get().n;
    const had = inbox();
    await notify.alert('backup.failed', { title: 'B', body: 'b' });
    assert.deepStrictEqual([received.length, inbox()], [0, had]);
    const g = notify.getPushGroup('event:backup.failed');
    notify.savePushGroup({ id: g.id, name: g.name, members: [...g.members, bobPu] });
    users.save({ id: 'b', name: 'Bob', role: 'user' });
    assert.ok(members('backup.failed').includes(bobPu), 'a deliberate admin add stays');
    const demoted = { ...bob, role: 'user' };
    assert.ok(notify.optIns(demoted).find((o) => o.key === 'backup.failed').on);
    assert.ok(!notify.setOptIn(demoted, 'backup.failed', false).some((o) => o.key === 'backup.failed'));
    assert.throws(() => notify.setOptIn(demoted, 'backup.failed', true), (err) => err.status === 403);
    db3.prepare("DELETE FROM push_subscriptions WHERE user_id='b'").run();
  }

  // templates validate against the real rule schema
  const { validateRule } = require('../lib/rules/schema');
  const { Registry } = require('../lib/core/registry');
  const { Calendar } = require('../lib/core/calendar');
  const { Variables, Groups } = require('../lib/core/variables');
  const registry = new Registry({ db: db3, bus: bus3 });
  const hm = (deviceId, field, capability, value) => ({ deviceId, channelIndex: 1, field, capability, name: deviceId, value });
  registry.sync('hm', [hm('L', 'lockState', 'lock', 'LOCKED'), hm('W', 'windowState', 'contact', 'CLOSED'), hm('H', 'setPointTemperature', 'setpoint', 20), hm('A', 'state', 'appliance', 'idle')]);
  const id = (d, f) => registry.idFor('hm', d, 1, f);
  const deps = { registry, variables: new Variables({ db: db3, bus: bus3 }), groups: new Groups({ db: db3, registry }), calendar: new Calendar({ db: db3 }), notify };
  assert.ok(EVENTS.length >= 6);
  for (const [k, args] of [['door.unlocked', { entityId: id('L', 'lockState') }], ['window.openHeating', { entityId: id('W', 'windowState'), setpointEntityId: id('H', 'setPointTemperature') }], ['appliance.finished', { entityId: id('A', 'state') }]]) {
    notify.eventGroup(k);
    const rule = templateRule(k, { ...args, name: 'Thing' });
    assert.strictEqual(rule.enabled, false);
    assert.strictEqual(rule.actions, undefined);
    assert.strictEqual(rule.branches[0].actions[0].recipientId, `event:${k}`);
    const v = validateRule({ ...rule, id: 'r-' + k }, deps);
    assert.ok(v.ok, `${k}: ${JSON.stringify(v.errors)}`);
    assert.strictEqual(v.rule.enabled, false);
  }

  { // inboxTempHours: whole 1-168, default 24, untouched by other saves
    const sdb = openDb(':memory:');
    const w = new wp.WebPush({ db: sdb, bus: new EventEmitter() });
    assert.strictEqual(w.settings().inboxTempHours, 24);
    for (const bad of [0, 169, 1.5, '24', null]) assert.throws(() => w.saveSettings({ inboxTempHours: bad }), /inboxTempHours must be 1 to 168/, String(bad));
    assert.strictEqual(w.saveSettings({ inboxTempHours: 1 }).inboxTempHours, 1);
    assert.strictEqual(w.saveSettings({ inboxTempHours: 168 }).inboxTempHours, 168);
    assert.strictEqual(w.saveSettings({ hcuOfflineMin: 30 }).inboxTempHours, 168, 'another save keeps it');
    assert.strictEqual(w.adminView().inboxTempHours, 168);
  }

  srv.close();
  console.log('webpush: ok');
})().catch((err) => { console.error(err); process.exit(1); });
