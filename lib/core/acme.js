'use strict';

// Let's Encrypt certificate for the user port via ACME DNS-01 with the Cloudflare DNS API (RFC 8555), on node:crypto only.
// Outbound calls (docs/flows.md section 11): the ACME directory host and api.cloudflare.com, nothing else. EVERY url,
// including those the CA hands back (Location, authorization, challenge, finalize, certificate), must be https, without a
// port, on the allowlist (and, for CA urls, on the host of the chosen directory) or it is refused before any fetch.
// Staging (default) is a dry run: the whole flow incl. the chain checks runs, nothing is installed.
// The Cloudflare access key never leaves this file except in the Authorization header; err.message is only the code.
// The account key (acme-account.pem, 0600) is created once, never read by status() or any route, never in backups.
// No account contact is sent. Not verified against the real Let's Encrypt or Cloudflare.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const tls = require('./tls');

const DIRS = {
  staging: 'https://acme-staging-v02.api.letsencrypt.org/directory',
  production: 'https://acme-v02.api.letsencrypt.org/directory',
};
const HOSTS = new Set(['acme-v02.api.letsencrypt.org', 'acme-staging-v02.api.letsencrypt.org', 'api.cloudflare.com']);
const CF = 'https://api.cloudflare.com/client/v4';
const TIMEOUT_MS = 15000;
const MAX_BYTES = 256 * 1024;
const ID = /^[0-9a-f]{32}$/;

class AcmeError extends Error {
  constructor(code, detail = '') { super(code); this.code = code; this.detail = detail; }
}

const b64u = (b) => Buffer.from(b).toString('base64url');
const parse = (t) => { try { return JSON.parse(t); } catch { return null; } };
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// every text that may be stored: the access key (plain and URL-encoded) removed, short
function scrub(text, secret) {
  let t = String(text == null ? '' : text);
  if (secret) for (const v of [secret, encodeURIComponent(secret)]) t = t.split(v).join('***');
  return t.slice(0, 200);
}

function checkUrl(u, onlyHost = null, hosts = HOSTS) {
  let x;
  try { x = new URL(u); } catch { throw new AcmeError('acme.failed', 'bad url'); }
  const ok = x.protocol === 'https:' && !x.port && !x.username && !x.password && hosts.has(x.hostname) && (!onlyHost || x.hostname === onlyHost);
  if (!ok || /^https:\/\/[^/?#]*:\d/.test(String(u))) throw new AcmeError('acme.failed', 'url not allowed');
  return x.href;
}

// One request: allowlist first, no redirects, timeout, capped streamed body. -> { status, headers, text }
async function req(fetchImpl, url, { onlyHost = null, hosts = HOSTS, ...opts } = {}) {
  const href = checkUrl(url, onlyHost, hosts);
  const timeoutOr = (e, fallback) => new AcmeError(e && e.name === 'TimeoutError' ? 'acme.timeout' : fallback); // the cause may quote the url: dropped
  let res;
  try { res = await fetchImpl(href, { ...opts, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch (e) { throw timeoutOr(e, 'acme.network'); }
  const len = Number(res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-length') : 0);
  if (len > MAX_BYTES) throw new AcmeError('acme.failed', 'response too big');
  let text = '';
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const rd = res.body.getReader();
      const dec = new TextDecoder();
      let n = 0;
      for (;;) {
        const { done, value } = await rd.read();
        if (done) break;
        n += value.length;
        if (n > MAX_BYTES) { try { await rd.cancel(); } catch { /* aborted anyway */ } throw new AcmeError('acme.failed', 'response too big'); }
        text += dec.decode(value, { stream: true });
      }
    } else {
      text = await res.text();
      if (text.length > MAX_BYTES) throw new AcmeError('acme.failed', 'response too big');
    }
  } catch (e) { throw e instanceof AcmeError ? e : timeoutOr(e, 'acme.network'); }
  return { status: res.status, headers: res.headers, text };
}

// --- CSR: plain DER, no openssl ------------------------------------------------------------------
const len = (n) => (n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]));
const tlv = (tag, ...parts) => { const b = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(b.length), b]); };
const hex = (s) => Buffer.from(s, 'hex');

// -> DER of a PKCS#10 request for `host` (SAN dNSName; CN only up to 64 chars, else an empty subject), signed ES256
function csr(host, leafKey) {
  const spki = crypto.createPublicKey(leafKey).export({ type: 'spki', format: 'der' });
  const name = host.length <= 64 ? tlv(0x30, tlv(0x31, tlv(0x30, hex('0603550403'), tlv(0x0c, Buffer.from(host))))) : tlv(0x30);
  const san = tlv(0x30, tlv(0x82, Buffer.from(host)));
  const ext = tlv(0x30, tlv(0x30, hex('0603551d11'), tlv(0x04, san)));
  const attrs = tlv(0xa0, tlv(0x30, hex('06092a864886f70d01090e'), tlv(0x31, ext)));
  const info = tlv(0x30, hex('020100'), name, spki, attrs);
  const sig = crypto.sign('sha256', info, leafKey);
  return tlv(0x30, info, hex('300a06082a8648ce3d040302'), tlv(0x03, Buffer.from([0]), sig));
}

// --- account key -----------------------------------------------------------------------------------
function accountKey(dir) {
  const f = path.join(dir, 'acme-account.pem');
  const read = () => crypto.createPrivateKey(fs.readFileSync(f));
  try { return read(); } catch (e) { if (!e || e.code !== 'ENOENT') throw new AcmeError('acme.failed', 'account key unusable'); }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const k = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  try { fs.writeFileSync(f, k.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' }); } catch (e) {
    if (e && e.code === 'EEXIST') return read();
    throw e;
  }
  return k;
}

// --- Cloudflare ------------------------------------------------------------------------------------
function cloudflare({ fetchImpl, cfToken }) {
  const call = async (method, p, body) => {
    const r = await req(fetchImpl, CF + p, { method, headers: { Authorization: `Bearer ${cfToken}`, 'Content-Type': 'application/json', Accept: 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status === 401 || r.status === 403) throw new AcmeError('acme.cfAuth');
    const j = parse(r.text);
    if (r.status < 200 || r.status >= 300 || !j || j.success === false) throw new AcmeError('acme.dns', scrub(j && j.errors && j.errors[0] && j.errors[0].message, cfToken));
    return j;
  };
  // the zone that contains the host (longest match); its id must look like an id before it goes into a path
  const zoneFor = async (host) => {
    const j = await call('GET', '/zones?per_page=50');
    const z = (Array.isArray(j.result) ? j.result : []).filter((x) => x && typeof x.name === 'string' && (host === x.name || host.endsWith(`.${x.name}`))).sort((a, b) => b.name.length - a.name.length)[0];
    if (!z) throw new AcmeError('acme.zone');
    if (!ID.test(String(z.id))) throw new AcmeError('acme.dns', 'unexpected zone id');
    return { id: z.id, name: z.name };
  };
  const recs = async (zone, name) => {
    const j = await call('GET', `/zones/${zone.id}/dns_records?type=TXT&name=${encodeURIComponent(name)}&per_page=50`);
    return (Array.isArray(j.result) ? j.result : []).filter((x) => x && ID.test(String(x.id)));
  };
  const del = (zone, id) => call('DELETE', `/zones/${zone.id}/dns_records/${id}`);
  return { call, zoneFor, recs, del, create: async (zone, name, content) => { const j = await call('POST', `/zones/${zone.id}/dns_records`, { type: 'TXT', name, content, ttl: 60 }); const id = j.result && j.result.id; if (!ID.test(String(id))) throw new AcmeError('acme.dns', 'unexpected record id'); return id; } };
}

// Zone lookup only (the "Test connection" button). -> { zone }
async function testZone({ hostname, cfToken, fetchImpl = fetch }) {
  const z = await cloudflare({ fetchImpl, cfToken }).zoneFor(hostname);
  return { zone: z.name };
}

let busy = false;
const isBusy = () => busy;

// Whole flow. -> { installed, validTo } (installed false for staging). Throws AcmeError (code, detail scrubbed).
async function issue({ dir, hostname, cfToken, staging = true, fetchImpl = fetch, sleep = defaultSleep, now = () => Date.now(), settleMs = 20000, pollMs = 2000 }) {
  if (busy) throw new AcmeError('acme.busy');
  busy = true;
  const host = String(hostname || '').toLowerCase();
  let cfCtx = null;
  try {
    const v = tls.validateNames([host]);
    if (v.hosts.length !== 1) throw new AcmeError('acme.failed', 'invalid host name');
    const dirUrl = DIRS[staging === false ? 'production' : 'staging'];
    const acmeHost = new URL(dirUrl).hostname;
    const cf = cloudflare({ fetchImpl, cfToken });
    const zone = await cf.zoneFor(host); // fail early: nothing is created at the CA for a host outside the zone
    const key = accountKey(dir);
    const pub = crypto.createPublicKey(key).export({ format: 'jwk' });
    const jwk = { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y };
    const thumb = b64u(crypto.createHash('sha256').update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })).digest());

    const acmeReq = (url, opts) => req(fetchImpl, url, { ...opts, onlyHost: acmeHost });
    const d = parse((await acmeReq(dirUrl)).text);
    if (!d || typeof d.newNonce !== 'string' || typeof d.newAccount !== 'string' || typeof d.newOrder !== 'string') throw new AcmeError('acme.failed', 'bad directory');
    let nonce = null;
    let kid = null;
    const problem = (r) => { const p = parse(r.text) || {}; const type = String(p.type || ''); return { type, err: new AcmeError(r.status === 429 || /rateLimited$/.test(type) ? 'acme.rateLimited' : 'acme.failed', scrub(p.detail || type || `status ${r.status}`, cfToken)) }; };
    const post = async (url, payload, retry = true) => {
      if (!nonce) {
        nonce = (await acmeReq(d.newNonce, { method: 'HEAD' })).headers.get('replay-nonce');
        if (!nonce) throw new AcmeError('acme.failed', 'no nonce');
      }
      const prot = b64u(JSON.stringify({ alg: 'ES256', nonce, url, ...(kid ? { kid } : { jwk }) }));
      const pl = payload === '' ? '' : b64u(JSON.stringify(payload));
      const sig = crypto.sign('sha256', Buffer.from(`${prot}.${pl}`), { key, dsaEncoding: 'ieee-p1363' });
      const r = await acmeReq(url, { method: 'POST', headers: { 'Content-Type': 'application/jose+json', Accept: 'application/json' }, body: JSON.stringify({ protected: prot, payload: pl, signature: b64u(sig) }) });
      nonce = r.headers.get('replay-nonce');
      if (r.status >= 400) {
        const p = problem(r);
        if (retry && nonce && /badNonce$/.test(p.type)) return post(url, payload, false);
        throw p.err;
      }
      return r;
    };
    const retryAfter = (r) => { const s = Number(r.headers.get('retry-after')); return s > 0 ? Math.min(s * 1000, 10000) : pollMs; };

    const acct = await post(d.newAccount, { termsOfServiceAgreed: true });
    kid = checkUrl(acct.headers.get('location') || '', acmeHost);
    const ord = await post(d.newOrder, { identifiers: [{ type: 'dns', value: host }] });
    const orderUrl = checkUrl(ord.headers.get('location') || '', acmeHost);
    const order = parse(ord.text) || {};
    if (!Array.isArray(order.authorizations) || order.authorizations.length !== 1 || typeof order.finalize !== 'string') throw new AcmeError('acme.failed', 'bad order');
    const authzUrl = order.authorizations[0];
    const az = parse((await post(authzUrl, '')).text) || {};
    if (az.status !== 'valid') {
      const ch = (Array.isArray(az.challenges) ? az.challenges : []).find((c) => c && c.type === 'dns-01');
      if (!ch || typeof ch.url !== 'string' || !/^[A-Za-z0-9_-]+$/.test(String(ch.token))) throw new AcmeError('acme.failed', 'no dns-01 challenge');
      const name = `_acme-challenge.${host}`;
      const value = b64u(crypto.createHash('sha256').update(`${ch.token}.${thumb}`).digest());
      cfCtx = { cf, zone, id: null };
      for (const r of await cf.recs(zone, name)) await cf.del(zone, r.id); // leftovers of an earlier run
      cfCtx.id = await cf.create(zone, name, value);
      const back = await cf.recs(zone, name);
      if (!back.some((r) => String(r.content).replace(/^"|"$/g, '') === value)) throw new AcmeError('acme.dns', 'record not visible');
      // ponytail: fixed wait instead of asking resolvers (that would be one more outbound call)
      await sleep(settleMs);
      await post(ch.url, {});
      let valid = false;
      for (let i = 0; i < 30 && !valid; i += 1) {
        const r = await post(authzUrl, '');
        const a = parse(r.text) || {};
        if (a.status === 'valid') valid = true;
        else if (a.status === 'invalid') {
          const c = (Array.isArray(a.challenges) ? a.challenges : []).find((x) => x && x.type === 'dns-01');
          throw new AcmeError('acme.invalid', scrub(c && c.error && c.error.detail, cfToken));
        } else await sleep(retryAfter(r));
      }
      if (!valid) throw new AcmeError('acme.timeout', 'validation did not finish');
    }

    const leafKey = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    let o = parse((await post(order.finalize, { csr: b64u(csr(host, leafKey)) })).text) || {};
    for (let i = 0; i < 30 && o.status !== 'valid'; i += 1) {
      if (o.status === 'invalid') throw new AcmeError('acme.failed', scrub(o.error && o.error.detail, cfToken) || 'order invalid');
      await sleep(pollMs);
      const r = await post(orderUrl, '');
      o = parse(r.text) || {};
    }
    if (o.status !== 'valid' || typeof o.certificate !== 'string') throw new AcmeError('acme.timeout', 'certificate not ready');
    const pemText = (await post(o.certificate, '')).text;

    // checks BEFORE anything is installed
    const blocks = pemText.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) || [];
    let chain;
    try {
      if (blocks.length < 1 || blocks.length > 5) throw new Error('count');
      const xs = blocks.map((b) => new crypto.X509Certificate(b));
      const leaf = xs[0];
      if (!leaf.checkPrivateKey(leafKey) || !leaf.checkHost(host) || leaf.ca || !(Date.parse(leaf.validTo) > now() + 7 * 86400000)) throw new Error('mismatch');
      chain = xs.map((x) => x.toString()).join('');
    } catch { throw new AcmeError('acme.badCert', 'the certificate does not match the request'); }
    const validTo = new crypto.X509Certificate(blocks[0]).validTo;
    if (staging !== false) return { installed: false, validTo };
    tls.install({ dir, chain, key: leafKey.export({ type: 'pkcs8', format: 'pem' }), ca: null, now: new Date(now()) });
    return { installed: true, validTo };
  } catch (e) {
    throw e instanceof AcmeError ? e : new AcmeError('acme.failed');
  } finally {
    if (cfCtx && cfCtx.id) { try { await cfCtx.cf.del(cfCtx.zone, cfCtx.id); } catch { /* best effort; the next run deletes leftovers */ } }
    busy = false;
  }
}

module.exports = { AcmeError, DIRS, HOSTS, ID, issue, testZone, isBusy, csr, scrub, cloudflare, req };
