'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Users, verifySecret, passwordProblem } = require('../lib/core/users');

(async () => {
  const clock = { t: 1000000 };
  const db = openDb(':memory:');
  const users = new Users({ db, bus: new EventEmitter(), now: () => clock.t });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const H = 3600000;

  // password policy and storage
  for (const bad of ['short1A!', 'x'.repeat(129), '123456789012', 'alllowercase', 'ANNAxyz-Zwölf-99', 'annaannaanna1A', undefined, 12345678901234]) assert.ok(passwordProblem(bad, 'Anna'), String(bad));
  assert.strictEqual(passwordProblem('Correct-Horse-9', 'Anna'), null);
  assert.strictEqual(passwordProblem('correct horse battery staple', 'Anna'), null, '16+ characters need one class only');
  assert.throws(() => users.setPassword(gast.id, 'Correct-Horse-9'), /guests/);
  assert.throws(() => users.setPassword(anna.id, 'weak'), /password/);
  users.setPassword(anna.id, 'Correct-Horse-9');
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(anna.id);
  assert.ok(/^scrypt:/.test(row.password_hash) && !row.password_hash.includes('Correct'));
  assert.strictEqual(await verifySecret('Correct-Horse-9', row.password_hash), true);
  assert.strictEqual(await verifySecret('Correct-Horse-8', row.password_hash), false);
  assert.strictEqual(await verifySecret('x', null), false);
  assert.strictEqual(await verifySecret(undefined, row.password_hash), false);
  assert.strictEqual(users.get(anna.id).hasPassword, true);
  assert.ok(!JSON.stringify(users.list()).includes('scrypt'));
  assert.strictEqual(users.byName('anna').id, anna.id, 'name lookup ignores case');
  assert.strictEqual(users.byName('nobody'), null);

  // realms: a session works on its own port only
  const int = users.createToken(anna.id, { kind: 'session', scopes: ['read'] });
  const ext = users.createToken(anna.id, { kind: 'session', scopes: ['read'], ttlMs: 24 * H, realm: 'ext' });
  assert.ok(users.resolve(int.token) && users.resolve(int.token, 'int'));
  assert.strictEqual(users.resolve(int.token, 'ext'), null, 'int session is not an ext session');
  assert.strictEqual(users.resolve(ext.token), null, 'ext session is not an int session');
  assert.ok(users.resolve(ext.token, 'ext'));
  // ext sessions end at a fixed time: no sliding
  const exp0 = db.prepare('SELECT expires_at FROM user_tokens WHERE id = ?').get(ext.id).expires_at;
  clock.t += 25 * H;
  assert.strictEqual(users.resolve(ext.token, 'ext'), null, 'expired at the fixed time');
  const ext2 = users.createToken(anna.id, { kind: 'session', scopes: [], ttlMs: 48 * H, realm: 'ext' });
  const e0 = db.prepare('SELECT expires_at FROM user_tokens WHERE id = ?').get(ext2.id).expires_at;
  clock.t += 25 * H;
  assert.ok(users.resolve(ext2.token, 'ext'));
  assert.strictEqual(db.prepare('SELECT expires_at FROM user_tokens WHERE id = ?').get(ext2.id).expires_at, e0, 'a use does not extend it');
  assert.ok(exp0 > 0);
  const int2 = users.createToken(anna.id, { kind: 'session', scopes: [] });
  const i0 = db.prepare('SELECT expires_at FROM user_tokens WHERE id = ?').get(int2.id).expires_at;
  clock.t += 25 * H;
  users.resolve(int2.token);
  assert.ok(db.prepare('SELECT expires_at FROM user_tokens WHERE id = ?').get(int2.id).expires_at > i0, 'the LAN session still slides');
  assert.strictEqual(users.resolve(ext2.token, 'ext'), null, 'ext2 expired meanwhile');
  const bearer = users.createToken(anna.id, { kind: 'api', scopes: ['read'] });
  assert.strictEqual(users.resolve(bearer.token, 'ext'), null, 'api tokens never work on the external port');

  // devices: only the hash is stored; cookie value resolves; expiry; failures; slide
  const d = users.createDevice(anna.id, { label: 'Phone', days: 90 });
  assert.ok(db.prepare('SELECT token_hash FROM user_devices').all().every((x) => x.token_hash !== d.token));
  assert.strictEqual(users.resolveDevice(d.token).user.id, anna.id);
  assert.strictEqual(users.resolveDevice('nope'), null);
  assert.strictEqual(users.resolveDevice(undefined), null);
  assert.strictEqual(users.get(anna.id).devices, 1);
  assert.deepStrictEqual(Object.keys(users.devicesOf(anna.id)[0]).sort(), ['createdAt', 'expiresAt', 'id', 'label', 'lastUsed']);
  assert.strictEqual(users.deviceFailed(d.id), 1);
  assert.strictEqual(users.deviceFailed(d.id), 2);
  users.deviceOk(d.id, 90);
  assert.strictEqual(users.resolveDevice(d.token).fails, 0, 'a right PIN resets the counter');
  clock.t += 91 * 24 * H;
  assert.strictEqual(users.resolveDevice(d.token), null, 'expired device');
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM user_devices').get().n, 0, 'expired row deleted');

  // devices of a guest never resolve
  const dg = users.createDevice(gast.id, { days: 1 });
  assert.strictEqual(users.resolveDevice(dg.token), null);
  users.deleteDevices(gast.id);

  // the device is deleted at N wrong PINs (the caller counts with deviceFailed; here the primitives)
  const d2 = users.createDevice(anna.id, { label: 'Tablet', days: 90 });
  let fails = 0;
  for (let i = 0; i < 5; i++) fails = users.deviceFailed(d2.id);
  assert.strictEqual(fails, 5);
  assert.ok(users.deleteDevice(d2.id));
  assert.strictEqual(users.resolveDevice(d2.token), null, 'revoked at the limit');

  // PIN change: ext sessions go, devices stay; password change/removal: both go
  const d3 = users.createDevice(anna.id, { days: 90 });
  const x1 = users.createToken(anna.id, { kind: 'session', scopes: [], ttlMs: 24 * H, realm: 'ext' });
  users.save({ id: anna.id, name: 'Anna', role: 'user', pin: '9999' });
  assert.strictEqual(users.resolve(x1.token, 'ext'), null, 'PIN change revokes the ext session');
  assert.ok(users.resolveDevice(d3.token), 'PIN change keeps the device');
  const x2 = users.createToken(anna.id, { kind: 'session', scopes: [], ttlMs: 24 * H, realm: 'ext' });
  users.setPassword(anna.id, 'Another-Horse-77');
  assert.strictEqual(users.resolve(x2.token, 'ext'), null);
  assert.strictEqual(users.resolveDevice(d3.token), null, 'new password ends devices');
  const d4 = users.createDevice(anna.id, { days: 90 });
  const x3 = users.createToken(anna.id, { kind: 'session', scopes: [], ttlMs: 24 * H, realm: 'ext' });
  users.clearPassword(anna.id);
  assert.strictEqual(users.resolveDevice(d4.token), null);
  assert.strictEqual(users.resolve(x3.token, 'ext'), null);
  assert.strictEqual(users.get(anna.id).hasPassword, false);

  // revokeUser(id) clears devices but still counts tokens only; kind 'session' keeps devices
  const d5 = users.createDevice(anna.id, { days: 90 });
  users.createToken(anna.id, { kind: 'session', scopes: [] });
  users.revokeUser(anna.id, 'session');
  assert.ok(users.resolveDevice(d5.token));
  const n = users.revokeUser(anna.id);
  assert.strictEqual(typeof n, 'number');
  assert.strictEqual(users.resolveDevice(d5.token), null);

  // role -> guest and delete clear devices and the password
  const ben = users.save({ name: 'Ben', role: 'user', pin: '4321' });
  users.setPassword(ben.id, 'Staple-Horse-55');
  const d6 = users.createDevice(ben.id, { days: 90 });
  users.save({ id: ben.id, name: 'Ben', role: 'guest' });
  assert.strictEqual(users.resolveDevice(d6.token), null);
  assert.strictEqual(users.get(ben.id).hasPassword, false);
  const cy = users.save({ name: 'Cy', role: 'user', pin: '1111' });
  users.createDevice(cy.id, { days: 90 });
  users.delete(cy.id);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM user_devices').get().n, 0);

  // at most ten devices per user, the oldest go
  for (let i = 0; i < 12; i++) { clock.t += 1000; users.createDevice(anna.id, { days: 1 }); }
  assert.strictEqual(users.devicesOf(anna.id).length, 10);

  console.log('user-devices: ok');
})().catch((err) => { console.error(err); process.exit(1); });
