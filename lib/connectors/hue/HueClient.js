'use strict';

// Hue bridge client, probe, certificate-pinned GET, SSE event stream; writes: pair() and put() (lamp commands, called by HueConnector.send only).
// node:https / node:tls only. Every error carries hueCode (hue.cert | hue.auth | hue.unreachable | hue.rate | hue.invalid)
// and never the application key: the key travels in the hue-application-key header, not in URLs or messages.

const https = require('node:https');
const tls = require('node:tls');

const MAX_EVENT_BYTES = 256 * 1024;
const GET_MAX_BYTES = 4 * 1024 * 1024;
const PROBE_MAX_BYTES = 64 * 1024;
const CERT_ERR = /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH|ERR_TLS|DEPTH_ZERO/i;

function hueError(code, message) {
  const e = new Error(message);
  e.hueCode = code;
  return e;
}

function toPem(der) {
  return `-----BEGIN CERTIFICATE-----\n${der.toString('base64').replace(/(.{64})/g, '$1\n').trim()}\n-----END CERTIFICATE-----\n`;
}

// Map a node error to a hueCode (errors raised by us already have one).
function classify(err) {
  if (err && err.hueCode) return err;
  const code = String((err && err.code) || '');
  return hueError(CERT_ERR.test(code) ? 'hue.cert' : 'hue.unreachable', CERT_ERR.test(code) ? 'bridge certificate does not match the pinned one' : `bridge unreachable (${code || 'error'})`);
}

class HueClient {
  // pin: {certPem, certSha256, bridgeId} (required for everything except probe's first step); key: application key
  constructor({ host, pin = null, key = '', timeoutMs = 15000 } = {}) {
    this.host = host;
    this.pin = pin;
    this.key = key;
    this.timeoutMs = timeoutMs;
    this.badEvents = 0;
  }

  _hostPort() {
    const m = /^(.+?)(?::(\d+))?$/.exec(this.host || '');
    return { hostname: m[1], port: m[2] ? Number(m[2]) : 443 };
  }

  // Bridge certificates have no IP SAN, so identity = the pinned fingerprint and the bridge id in the CN
  // (the default hostname check cannot work here). The chain check (ca = the pinned leaf, allowPartialTrustChain
  // so a CA-signed leaf may act as its own anchor) still runs first.
  _tlsOptions(pin) {
    return {
      rejectUnauthorized: true,
      ca: [pin.certPem],
      allowPartialTrustChain: true,
      checkServerIdentity: (_h, cert) => {
        const cn = cert.subject && cert.subject.CN;
        if (cert.fingerprint256 !== pin.certSha256 || String(cn || '').toLowerCase() !== String(pin.bridgeId || '').toLowerCase()) {
          const e = hueError('hue.cert', 'bridge certificate does not match the pinned one');
          return e;
        }
        return undefined;
      },
    };
  }

  // One request on its own connection (no agent: a pinned connection must never be reused for another host).
  _request({ method = 'GET', path, pin, withKey, accept = 'application/json', timeoutMs = this.timeoutMs, maxBytes = GET_MAX_BYTES, body = null }) {
    return new Promise((resolve, reject) => {
      const { hostname, port } = this._hostPort();
      const headers = { Accept: accept };
      if (body !== null) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(body); }
      if (withKey) headers['hue-application-key'] = this.key;
      const req = https.request({ host: hostname, port, path, method, headers, agent: false, ...this._tlsOptions(pin) }, (res) => {
        const chunks = [];
        let n = 0;
        res.on('data', (c) => {
          n += c.length;
          if (n > maxBytes) { req.destroy(hueError('hue.invalid', 'bridge response too large')); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', (e) => reject(classify(e)));
      });
      req.setTimeout(timeoutMs, () => req.destroy(hueError('hue.unreachable', 'bridge timeout')));
      req.on('error', (e) => reject(classify(e)));
      req.end(body === null ? undefined : body);
    });
  }

  _parse(res, what) {
    if (res.status === 401 || res.status === 403) throw hueError('hue.auth', 'bridge refused the application key');
    if (res.status === 429) throw hueError('hue.rate', 'bridge rate limit');
    if (res.status < 200 || res.status >= 300) throw hueError('hue.unreachable', `${what}: HTTP ${res.status}`);
    try { return JSON.parse(res.text); } catch { throw hueError('hue.invalid', `${what}: invalid JSON`); }
  }

  // Authenticated, pinned GET of a CLIP v2 path -> parsed body. 
  async get(path, opts = {}) {
    if (!this.pin || !this.key) throw hueError('hue.auth', 'not paired');
    return this._parse(await this._request({ path, pin: this.pin, withKey: true, ...opts }), 'GET');
  }

  // Lamp command: PUT of a CLIP v2 body over the pinned connection, key in the header only. Returns nothing; throws
  // hueError (hue.rate / hue.auth / hue.invalid / hue.unreachable) with err.httpStatus. 5 s timeout, 64 KB response cap.
  async put(path, obj, { timeoutMs = 5000 } = {}) {
    if (!this.pin || !this.key) throw hueError('hue.auth', 'not paired');
    const res = await this._request({ method: 'PUT', path, pin: this.pin, withKey: true, timeoutMs, maxBytes: 64 * 1024, body: JSON.stringify(obj) });
    const fail = (e) => { e.httpStatus = res.status; throw e; };
    if (res.status === 404) fail(hueError('hue.invalid', 'unknown Hue resource'));
    let out;
    try { out = this._parse(res, 'PUT'); } catch (e) {
      if (e.hueCode === 'hue.unreachable' && res.status < 500) { // 4xx with a bridge reason: show it (trimmed, never a header)
        let d = ''; try { d = JSON.parse(res.text).errors[0].description; } catch { /* no reason given */ }
        if (d) e = hueError('hue.invalid', String(d).slice(0, 200));
      }
      fail(e);
    }
    const errs = out && Array.isArray(out.errors) ? out.errors : [];
    if (errs.length) fail(hueError('hue.invalid', String((errs[0] && errs[0].description) || 'bridge error').slice(0, 200)));
  }

  // Pairing: the one write of H2. Exactly one POST /api over the pinned connection, no key header, no retry here.
  // Bridge error 101 (link button not pressed) -> hue.linkButton. Returns the new application key.
  async pair() {
    if (!this.pin) throw hueError('hue.cert', 'no pinned certificate');
    const res = await this._request({ method: 'POST', path: '/api', pin: this.pin, withKey: false, maxBytes: PROBE_MAX_BYTES, body: JSON.stringify({ devicetype: 'advanced_controller#hcu' }) });
    const out = this._parse(res, 'pair');
    const first = Array.isArray(out) ? out[0] : null;
    if (first && first.error) throw hueError(first.error.type === 101 ? 'hue.linkButton' : 'hue.invalid', first.error.type === 101 ? 'link button not pressed' : 'bridge refused pairing');
    const key = first && first.success && first.success.username;
    if (typeof key !== 'string' || !key) throw hueError('hue.invalid', 'unexpected pairing answer');
    return key;
  }

  // Admin "Pruefen": nothing is stored here. The one TOFU step reads the certificate and writes no application data;
  // the bridge's identity is then confirmed over a connection pinned to exactly that certificate. No key is ever sent.
  async probe() {
    const { hostname, port } = this._hostPort();
    const cert = await new Promise((resolve, reject) => {
      // rejectUnauthorized:false is deliberate and local to this handshake: we only read the certificate, then close.
      const s = tls.connect({ host: hostname, port, rejectUnauthorized: false, timeout: 8000 }, () => {
        const c = s.getPeerCertificate(false);
        s.end();
        resolve(c);
      });
      s.on('timeout', () => s.destroy(hueError('hue.unreachable', 'bridge timeout')));
      s.on('error', (e) => reject(classify(e)));
    });
    if (!cert || !cert.raw) throw hueError('hue.invalid', 'no certificate');
    const cn = cert.subject && cert.subject.CN;
    const pin = { certPem: toPem(cert.raw), certSha256: cert.fingerprint256, bridgeId: cn };
    const cfg = this._parse(await this._request({ path: '/api/0/config', pin, withKey: false, maxBytes: PROBE_MAX_BYTES }), 'config');
    if (!cfg || String(cfg.bridgeid || '').toLowerCase() !== String(cn || '').toLowerCase()) throw hueError('hue.invalid', 'bridge id does not match the certificate');
    return {
      host: this.host, bridgeId: String(cfg.bridgeid).toUpperCase(), name: String(cfg.name || ''), modelId: String(cfg.modelid || ''), swVersion: String(cfg.swversion || ''),
      certPem: pin.certPem, certSha256: pin.certSha256,
      issuer: cert.issuer && cert.issuer.CN ? String(cert.issuer.CN) : '', selfSigned: JSON.stringify(cert.subject) === JSON.stringify(cert.issuer),
      validFrom: cert.valid_from, validTo: cert.valid_to,
    };
  }

  // Long-lived SSE request. onOpen() once the 200 arrives; onEvents(array of containers) per event;
  // onClose(err|null, wasOpen) exactly once. Returns {close()}.
  stream({ onOpen, onEvents, onClose }) {
    if (!this.pin || !this.key) { setImmediate(() => onClose(hueError('hue.auth', 'not paired'), false)); return { close() {} }; }
    const { hostname, port } = this._hostPort();
    let open = false;
    let done = false;
    const finish = (err) => { if (done) return; done = true; onClose(err ? classify(err) : null, open); };
    const req = https.request({
      host: hostname, port, path: '/eventstream/clip/v2', method: 'GET', agent: false,
      headers: { Accept: 'text/event-stream', 'hue-application-key': this.key }, ...this._tlsOptions(this.pin),
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(hueError(res.statusCode === 401 || res.statusCode === 403 ? 'hue.auth' : 'hue.unreachable', `stream: HTTP ${res.statusCode}`));
        req.destroy();
        return;
      }
      open = true;
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        buf = buf.replace(/\r\n/g, '\n');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (block.length > MAX_EVENT_BYTES) { finish(hueError('hue.invalid', 'stream event too large')); req.destroy(); return; }
          const data = block.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
          if (!data) continue; // comment / keep-alive
          let parsed;
          try { parsed = JSON.parse(data); } catch { this.badEvents++; continue; }
          if (Array.isArray(parsed)) { try { onEvents(parsed); } catch { /* a bad handler must not kill the stream */ } } else this.badEvents++;
        }
        if (buf.length > MAX_EVENT_BYTES) { finish(hueError('hue.invalid', 'stream event too large')); req.destroy(); }
      });
      res.on('end', () => finish(null));
      res.on('error', (e) => finish(e));
      res.on('aborted', () => finish(null));
      res.on('close', () => finish(null));
      if (onOpen) onOpen();
    });
    req.on('error', (e) => finish(e));
    req.end();
    return { close() { done = true; req.destroy(); } };
  }
}

module.exports = { HueClient, hueError };
