'use strict';
// Software WebAuthn authenticator for tests: builds COSE keys, attestation objects (fmt none) and assertions by hand.
// Copied from test/passkeys-test.js (that file stays as it is). Fake keys only; nothing touches a device or the network.
const crypto = require('node:crypto');

const sha = (b) => crypto.createHash('sha256').update(b).digest();
const b64 = (b) => Buffer.from(b).toString('base64url');
const hex = (s) => Buffer.from(s.replace(/ /g, ''), 'hex');
const UP = 1; const UV = 4; const AT = 0x40;

function authenticator(kind) {
  const { publicKey, privateKey } = kind === 'ec' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = kind === 'ec'
    ? Buffer.concat([hex('a5 01 02 03 26 20 01 21 58 20'), Buffer.from(jwk.x, 'base64url'), hex('22 58 20'), Buffer.from(jwk.y, 'base64url')])
    : Buffer.concat([hex('a4 01 03 03 39 01 00 20 59 01 00'), Buffer.from(jwk.n, 'base64url'), hex('21 43 01 00 01')]);
  return { id: crypto.randomBytes(32), cose, privateKey, jwk, x: jwk.x || jwk.n };
}
const bstr = (b) => Buffer.concat([b.length < 24 ? Buffer.from([0x40 | b.length]) : b.length < 256 ? Buffer.from([0x58, b.length]) : Buffer.from([0x59, b.length >> 8, b.length & 255]), b]);
const tstr = (s) => Buffer.concat([Buffer.from([0x60 | s.length]), Buffer.from(s)]);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const authData = (rpId, { flags, counter = 0, cred }) => Buffer.concat([sha(rpId), Buffer.from([flags]), u32(counter), ...(cred ? [Buffer.alloc(16), Buffer.from([cred.id.length >> 8, cred.id.length & 255]), cred.id, cred.cose] : [])]);
const attObj = (ad, fmt = 'none') => Buffer.concat([Buffer.from([0xa3]), tstr('fmt'), tstr(fmt), tstr('attStmt'), Buffer.from([0xa0]), tstr('authData'), bstr(ad)]);
const clientData = (type, challenge, origin) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));

function create(a, o, { origin, rpId, flags = UP | UV | AT, fmt, counter = 0, hashOf } = {}) {
  const k = o.publicKey;
  const ad = authData(hashOf || rpId || k.rp.id, { flags, counter, cred: a });
  return { id: b64(a.id), type: 'public-key', response: { clientDataJSON: b64(clientData('webauthn.create', k.challenge, origin)), attestationObject: b64(attObj(ad, fmt)) } };
}
function get(a, o, { origin, flags = UP | UV, counter = 0, key, type = 'webauthn.get', id } = {}) {
  const k = o.publicKey;
  const cd = clientData(type, k.challenge, origin);
  const ad = authData(k.rpId, { flags, counter });
  const sig = crypto.sign('sha256', Buffer.concat([ad, sha(cd)]), key || a.privateKey);
  return { id: id || b64(a.id), type: 'public-key', response: { authenticatorData: b64(ad), clientDataJSON: b64(cd), signature: b64(sig) } };
}

module.exports = { authenticator, create, get, UP, UV, AT, b64, sha };
