'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Users, lockoutMs } = require('../lib/core/users');

const MIN = 60000;
const clock = { t: 1000000 };
const db = openDb(':memory:');
const bus = new EventEmitter();
const revoked = [];
bus.on('user.revoked', (e) => revoked.push(e));
const users = new Users({ db, bus, now: () => clock.t });

// lockout schedule
assert.deepStrictEqual([0, 4, 5, 6, 7, 8].map(lockoutMs), [0, 0, 5 * MIN, 10 * MIN, 20 * MIN, 40 * MIN]);
assert.strictEqual(lockoutMs(30), 12 * 60 * MIN);

const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
assert.strictEqual(anna.hasPin, true);
assert.ok(!JSON.stringify(users.list()).includes('pin_hash') && !JSON.stringify(users.list()).includes('scrypt'));
assert.throws(() => users.save({ name: 'anna', role: 'user', pin: '5555' }), /already in use/);
assert.throws(() => users.save({ name: 'X', role: 'user', pin: '12' }), /PIN/);
assert.throws(() => users.save({ name: 'X', role: 'user' }), /PIN is required/);
const guest = users.save({ name: 'Gast', role: 'guest' });
assert.strictEqual(guest.hasPin, false);
assert.throws(() => users.save({ name: 'G2', role: 'guest', pin: '1234' }), /no PIN/);
assert.ok(users.verifyPin(guest.id, undefined, '1.1.1.1').ok);

// verify, lock, unlock; counter resets only on success
assert.ok(users.verifyPin(anna.id, '1234', 'a').ok);
for (let i = 0; i < 4; i++) assert.strictEqual(users.verifyPin(anna.id, '0000', 'a').retryAfterMs, 0);
assert.ok(users.verifyPin(anna.id, '1234', 'a').ok, 'fifth attempt right: success, counter reset');
for (let i = 0; i < 5; i++) users.verifyPin(anna.id, '0000', 'a');
let r = users.verifyPin(anna.id, '1234', 'a');
assert.ok(!r.ok && r.retryAfterMs === 5 * MIN, 'locked even with the right PIN');
clock.t += 5 * MIN + 1;
assert.ok(users.verifyPin(anna.id, '1234', 'a').ok, 'unlocked after the wait');
for (let i = 0; i < 5; i++) users.verifyPin(anna.id, '0000', 'b');
clock.t += 5 * MIN + 1;
assert.strictEqual(users.verifyPin(anna.id, '0000', 'b').retryAfterMs, 0);
assert.strictEqual(users.locks.get(anna.id).fails, 6, 'doubling continues');
assert.strictEqual(users.verifyPin(anna.id, '1234', 'b').retryAfterMs, 10 * MIN);
users.locks.clear();

// IP limit: 20 failures in 15 min
const u2 = users.save({ name: 'Ben', role: 'user', pin: '4321' });
for (let i = 0; i < 20; i++) { users.locks.clear(); users.verifyPin(u2.id, '0000', 'ip'); }
r = users.verifyPin(u2.id, '4321', 'ip');
assert.ok(!r.ok && r.retryAfterMs > 0, 'ip blocked');
assert.ok(users.verifyPin(u2.id, '4321', 'other').ok);
clock.t += 15 * MIN + 1;
assert.ok(users.verifyPin(u2.id, '4321', 'ip').ok, 'window passed');

// tokens: expiry and sliding
const t = users.createToken(anna.id, { kind: 'session', scopes: ['read'] });
assert.ok(db.prepare('SELECT token_hash FROM user_tokens').all().every((x) => x.token_hash !== t.token));
const exp0 = db.prepare('SELECT expires_at FROM user_tokens WHERE id = ?').get(t.id).expires_at;
assert.strictEqual(users.resolve(t.token).user.name, 'Anna');
assert.strictEqual(db.prepare('SELECT expires_at FROM user_tokens WHERE id = ?').get(t.id).expires_at, exp0, 'no slide within a day');
clock.t += 25 * 3600 * 1000;
users.resolve(t.token);
assert.ok(db.prepare('SELECT expires_at FROM user_tokens WHERE id = ?').get(t.id).expires_at > exp0, 'slides after a day');
assert.strictEqual(users.resolve('nope'), null);
clock.t += 91 * 24 * 3600 * 1000;
assert.strictEqual(users.resolve(t.token), null, 'expired');
const api = users.createToken(anna.id, { kind: 'api', label: 'x', scopes: ['read'] });
assert.ok(users.resolve(api.token), 'api token without expiry');

// revoke, PIN change revokes sessions
const s1 = users.createToken(anna.id, { kind: 'session', scopes: [] });
const s2 = users.createToken(anna.id, { kind: 'session', scopes: [] });
revoked.length = 0;
assert.ok(users.revoke(s1.id));
assert.strictEqual(users.resolve(s1.token), null);
assert.deepStrictEqual(revoked, [{ userId: anna.id, tokenId: s1.id }]);
users.save({ id: anna.id, name: 'Anna', role: 'user', pin: '9999' });
assert.strictEqual(users.resolve(s2.token), null, 'PIN change revokes sessions');
assert.ok(users.resolve(api.token), 'api token survives');
assert.ok(users.verifyPin(anna.id, '9999', 'z').ok);
users.save({ id: anna.id, name: 'Anna', role: 'user' });
assert.ok(users.verifyPin(anna.id, '9999', 'z').ok, 'no pin keeps the old one');

// views
assert.deepStrictEqual(users.getView(anna.id), { version: 1, items: [] });
users.saveView(anna.id, { items: [{ tileId: 'a' }] });
assert.strictEqual(users.list().find((x) => x.id === anna.id).viewTiles, 1);
assert.throws(() => users.setStart(anna.id, 'bad'));
assert.strictEqual(users.setStart(anna.id, 'me'), 'me');
assert.strictEqual(users.getView(anna.id).start, 'me');
users.saveView(anna.id, { items: [{ tileId: 'a' }] });
assert.strictEqual(users.getView(anna.id).start, 'me', 'saveView keeps the start');
users.setStart(anna.id, 'home');
assert.ok(!('start' in users.getView(anna.id)));
assert.throws(() => users.setStart('nope', 'me'));
assert.throws(() => users.saveView(anna.id, { items: Array(49).fill({ tileId: 'a' }) }));
db.prepare('INSERT INTO messages (user_id,ts,title,body) VALUES (?,?,?,?)').run(anna.id, 1, 'T', 'B');
db.prepare('INSERT INTO messages (user_id,ts,title,body) VALUES (?,?,?,?)').run('other', 1, 'T', 'B');
users.delete(anna.id);
assert.deepStrictEqual(db.prepare('SELECT user_id FROM messages').all().map((r) => r.user_id), ['other'], 'delete removes only that user\'s messages');
assert.strictEqual(users.get(anna.id), null);
assert.strictEqual(users.resolve(api.token), null);
assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM user_views').get().n, 0);

// F7: guest logins do not pile up; expired rows are purged
const ids = [];
for (let i = 0; i < 25; i++) { clock.t += 1000; ids.push(users.createToken(guest.id, { kind: 'session', scopes: [] })); }
const rows = () => db.prepare("SELECT id FROM user_tokens WHERE user_id = ? AND kind = 'session'").all(guest.id).map((r) => r.id);
assert.strictEqual(rows().length, 20);
assert.deepStrictEqual(rows().sort(), ids.slice(5).map((t) => t.id).sort(), 'the oldest went first');
assert.strictEqual(users.resolve(ids[0].token), null);
assert.ok(users.resolve(ids[24].token));
clock.t += 91 * 24 * 3600 * 1000; // all expired
users.createToken(anna.id, { kind: 'session', scopes: [] });
users.createToken(guest.id, { kind: 'session', scopes: [] });
assert.strictEqual(rows().length, 1, 'expired rows deleted at the next login');
const old = users.createToken(anna.id, { kind: 'session', scopes: [], ttlMs: 1000 });
clock.t += 2000;
users.list(); // periodic purge (throttled to once a minute)
assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM user_tokens WHERE id = ?').get(old.id).n, 0, 'list() purges expired tokens');

// F11: demoted to guest loses every token; another role change closes open streams via user.changed
const bob = users.save({ name: 'Bob', role: 'admin', pin: '2468' });
const bs = users.createToken(bob.id, { kind: 'session', scopes: [] });
const ba = users.createToken(bob.id, { kind: 'api', scopes: ['trigger'] });
const changed = [];
bus.on('user.changed', (e) => changed.push(e));
users.save({ id: bob.id, name: 'Bob', role: 'user' });
assert.deepStrictEqual(changed, [{ userId: bob.id }]);
assert.strictEqual(users.resolve(bs.token), null, 'session ends on a role change');
assert.ok(users.resolve(ba.token), 'api token survives a non-guest change');
users.save({ id: bob.id, name: 'Bob', role: 'user' });
assert.strictEqual(changed.length, 1, 'no change, no event');
users.save({ id: bob.id, name: 'Bob', role: 'guest' });
assert.strictEqual(users.resolve(ba.token), null, 'demotion to guest revokes API tokens');
assert.strictEqual(changed.length, 1);

// F13a: the per-IP failure map is bounded and pruned
const small = new Users({ db, bus, now: () => clock.t, maxIps: 5 });
for (let i = 0; i < 12; i++) { clock.t += 10; small.verifyPin('nobody', '0000', `ip${i}`); }
assert.strictEqual(small.ipFails.size, 5);
assert.deepStrictEqual([...small.ipFails.keys()], ['ip7', 'ip8', 'ip9', 'ip10', 'ip11'], 'oldest evicted first');
clock.t += 16 * MIN;
small.verifyPin('nobody', '0000', 'late');
for (let i = 0; i < 5; i++) small.verifyPin('nobody', '0000', `n${i}`);
assert.ok(small.ipFails.size <= 5 && !small.ipFails.has('ip11'), 'expired entries dropped first');

// presence devices: normalised, at most 5, one owner, never part of the public user
const pia = users.save({ name: 'Pia', role: 'user', pin: '2468' });
assert.deepStrictEqual(users.setPresenceMacs(pia.id, ['aa-bb-cc-dd-ee-01', 'AABBCCDDEE01', 'aa:bb:cc:dd:ee:02']), ['AA:BB:CC:DD:EE:01', 'AA:BB:CC:DD:EE:02']);
assert.deepStrictEqual(users.presenceMacs(pia.id), ['AA:BB:CC:DD:EE:01', 'AA:BB:CC:DD:EE:02']);
assert.throws(() => users.setPresenceMacs(guest.id, ['AA:BB:CC:DD:EE:01']), /another person/);
assert.throws(() => users.setPresenceMacs(pia.id, ['AA:BB:CC']), /looks like/);
assert.throws(() => users.setPresenceMacs(pia.id, [1]), /looks like/);
assert.throws(() => users.setPresenceMacs(pia.id, [1, 2, 3, 4, 5, 6].map((i) => `AA:BB:CC:DD:EE:1${i}`)), /at most 5/);
assert.throws(() => users.setPresenceMacs('nobody', []), /unknown user/);
assert.ok(users.presencePeople().some((p) => p.id === pia.id && p.macs.length === 2));
assert.ok(!JSON.stringify(users.list()).includes('AA:BB'), 'MACs never travel with the public user');
assert.strictEqual(users.setPresenceDepartMin(pia.id, 30), 30);
assert.strictEqual(users.presencePeople().find((p) => p.id === pia.id).departMin, 30);
assert.strictEqual(users.setPresenceDepartMin(pia.id, '45'), 45);
assert.strictEqual(users.setPresenceDepartMin(pia.id, null), null);
users.setPresenceDepartMin(pia.id, 30);
assert.strictEqual(users.setPresenceDepartMin(pia.id, ''), null);
assert.strictEqual(users.presenceDepartMin(pia.id), null);
for (const bad of [4, 241, 2.5, 'x', {}]) assert.throws(() => users.setPresenceDepartMin(pia.id, bad), /departMin must be/, String(bad));
assert.throws(() => users.setPresenceDepartMin('nobody', 30), /unknown user/);
// presence device names: trimmed, deduplicated ignoring case (first spelling kept), at most 5, one owner
assert.deepStrictEqual(users.setPresenceNames(pia.id, ['  Pia-iPhone ', 'pia-iphone', 'Pia Watch']), ['Pia-iPhone', 'Pia Watch']);
assert.deepStrictEqual(users.presenceNames(pia.id), ['Pia-iPhone', 'Pia Watch']);
assert.throws(() => users.setPresenceNames(pia.id, [1, 2, 3, 4, 5, 6].map((i) => `n${i}`)), /at most 5/);
for (const bad of ['', '   ', 'x'.repeat(61), 'a\u0007b', 'a\u202eb', 5, null]) assert.throws(() => users.setPresenceNames(pia.id, [bad]), /1 to 60 characters/, String(bad));
assert.throws(() => users.setPresenceNames(pia.id, 'Pia'), /must be a list/);
assert.throws(() => users.setPresenceNames('nobody', []), /unknown user/);
assert.throws(() => users.setPresenceNames(guest.id, ['PIA-IPHONE']), /already belongs to another person/, 'deny: same name, other case');
assert.deepStrictEqual(users.presenceNames(guest.id), []);
assert.deepStrictEqual(users.presenceNames(pia.id), ['Pia-iPhone', 'Pia Watch'], 'a refused save changes nothing');
assert.deepStrictEqual(users.presencePeople().find((p) => p.id === pia.id).names, ['Pia-iPhone', 'Pia Watch']);
assert.ok(!JSON.stringify(users.list()).includes('Pia-iPhone'), 'names never travel with the public user');
users.delete(pia.id);
assert.deepStrictEqual(users.setPresenceNames(guest.id, ['pia-iphone']), ['pia-iphone'], 'deleting the person frees the names');
assert.ok(!users.presencePeople().some((p) => p.id === pia.id), 'deleting the person deletes the addresses');

console.log('users-test: ok');
