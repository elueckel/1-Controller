'use strict';
// webAuth.js is shared byte-identically across the plugin family, so this
// test pins its actual contract - not a convenient wrapper around it.
const assert = require('node:assert');
const auth = require('../lib/tools/webAuth');

// --- passwords: one self-describing string, algorithm included ---
const stored = auth.hashPassword('ein-gutes-passwort');
assert.match(stored, /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/, 'Format scrypt:<salt>:<hash>');
assert.strictEqual(auth.verifyPassword('ein-gutes-passwort', stored), true);
assert.strictEqual(auth.verifyPassword('falsch', stored), false);
assert.strictEqual(auth.verifyPassword('', stored), false);
assert.strictEqual(auth.verifyPassword('x', null), false, 'ohne gespeicherten Hash nie gueltig');
assert.strictEqual(auth.verifyPassword('x', 'kaputt'), false, 'unbrauchbarer Eintrag wird abgelehnt');
assert.strictEqual(auth.verifyPassword('x', 'md5:aa:bb'), false, 'fremdes Verfahren wird abgelehnt');
assert.notStrictEqual(auth.hashPassword('gleich'), auth.hashPassword('gleich'),
  'gleiches Passwort, anderes Salz, anderer Hash');

// --- tokens ---
assert.match(auth.generateToken(), /^[0-9a-f]{64}$/);
assert.notStrictEqual(auth.generateToken(), auth.generateToken());
const token = auth.generateToken();
assert.strictEqual(auth.verifyTokenHash(token, auth.hashToken(token)), true);
assert.strictEqual(auth.verifyTokenHash(token, auth.hashToken('anderer')), false);
assert.strictEqual(auth.verifyTokenHash('', 'x'), false);
assert.strictEqual(auth.verifyTokenHash(token, ''), false);

// --- sessions ---
const store = auth.createSessionStore();
const session = store.create();
assert.strictEqual(store.verify(session), true);
assert.strictEqual(store.verify('gibt-es-nicht'), false);
assert.strictEqual(store.verify(''), false);
store.destroy(session);
assert.strictEqual(store.verify(session), false);

const expiring = auth.createSessionStore(1);
const shortLived = expiring.create();
setTimeout(() => {
  assert.strictEqual(expiring.verify(shortLived), false, 'abgelaufene Sitzung gilt nicht mehr');
}, 20);

// A fresh store is how a password change signs everyone out - no destroyAll()
// in the shared file needed.
const before = store.create();
const replacement = auth.createSessionStore();
assert.strictEqual(replacement.verify(before), false, 'neuer Speicher kennt alte Sitzungen nicht');

// --- cookies: parseCookies takes the request, setCookie writes to the response ---
assert.strictEqual(auth.parseCookies({ headers: { cookie: 'ar_session=abc123; other=x' } }).ar_session, 'abc123');
assert.deepStrictEqual(auth.parseCookies({ headers: {} }), {});
assert.deepStrictEqual(auth.parseCookies({ headers: { cookie: 'kaputt' } }), {});

function fakeRes() {
  const headers = {};
  return { headers,
    setHeader: (k, v) => { headers[k] = v; },
    getHeader: (k) => headers[k] };
}
let res = fakeRes();
auth.setCookie(res, 'ar_session', 'tok', { maxAgeSec: 60 });
const [cookie] = res.getHeader('Set-Cookie');
assert.match(cookie, /^ar_session=tok/);
assert.ok(/HttpOnly/.test(cookie) && /SameSite=Lax/.test(cookie) && /Max-Age=60/.test(cookie));
assert.ok(!/Secure/.test(cookie), 'kein Secure-Flag: die Oberflaeche laeuft ueber HTTP im LAN');

// Several cookies on one response must not overwrite each other.
auth.setCookie(res, 'zweites', 'b');
assert.strictEqual(res.getHeader('Set-Cookie').length, 2);

res = fakeRes();
auth.clearCookie(res, 'ar_session');
assert.match(res.getHeader('Set-Cookie')[0], /Max-Age=0/);

console.log('tools-webauth: ok');
