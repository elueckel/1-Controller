'use strict';

// Read-only TR-064 client for the Fritzbox host list. Exactly two requests are allowed: the SOAP action
// X_AVM-DE_GetHostListPath on the Hosts service and one GET of the list path it returns. Nothing is ever written.
// Errors carry a code only: never a URL (the list path holds a session id), a user name or a password.

const crypto = require('crypto');

const SERVICE = 'urn:dslforum-org:service:Hosts:1';
const ACTION = 'X_AVM-DE_GetHostListPath';
const CONTROL = '/upnp/control/hosts';
const LIST_PATH = /^\/devicehostlist\.lua\?[A-Za-z0-9=&_-]{1,200}$/;
const TIMEOUT_MS = 10000;
const MAX_BYTES = 1024 * 1024;

const fail = (code) => Object.assign(new Error(code), { code });
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

// HTTP digest, MD5 with qop=auth (not the SHA-256 variant Shelly uses)
function digestHeader(challenge, { username, password, method, uri, cnonce = crypto.randomBytes(8).toString('hex') }) {
  const p = {};
  for (const m of String(challenge).replace(/^\s*Digest\s+/i, '').matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)) p[m[1].toLowerCase()] = m[2] ?? m[3];
  if (!/^\s*Digest\s/i.test(challenge) || !p.nonce || p.realm === undefined || (p.algorithm && p.algorithm.toUpperCase() !== 'MD5')) throw fail('presence.auth');
  const q = (s) => String(s).replace(/["\\\r\n]/g, '');
  const qop = p.qop ? 'auth' : '';
  const nc = '00000001';
  const ha1 = md5(`${username}:${p.realm}:${password}`);
  const ha2 = md5(`${method}:${uri}`);
  const response = md5(qop ? `${ha1}:${p.nonce}:${nc}:${cnonce}:${qop}:${ha2}` : `${ha1}:${p.nonce}:${ha2}`);
  return `Digest username="${q(username)}", realm="${q(p.realm)}", nonce="${q(p.nonce)}", uri="${uri}", algorithm=MD5, response="${response}"`
    + (qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : '') + (p.opaque ? `, opaque="${q(p.opaque)}"` : '');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = (s) => s.replace(/&(#x?[0-9a-fA-F]+|[a-z]+);/g, (whole, k) => {
  if (k[0] !== '#') return ENTITIES[k] || whole;
  const n = k[1] === 'x' ? parseInt(k.slice(2), 16) : Number(k.slice(1));
  return n <= 0x10ffff ? String.fromCodePoint(n) : whole;
});
const tag = (xml, name) => { const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml); return m ? unxml(m[1]) : ''; };
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

// -> [{mac, active, name, iface}]; entries without a well-formed MAC are dropped
function parseHosts(xml) {
  const out = [];
  for (const [, item] of String(xml).matchAll(/<Item>([\s\S]*?)<\/Item>/g)) {
    const mac = tag(item, 'MACAddress').trim().toUpperCase();
    if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) continue;
    const i = tag(item, 'InterfaceType');
    out.push({ mac, active: tag(item, 'Active').trim() === '1', name: tag(item, 'HostName').replace(CONTROL_CHARS, '').slice(0, 60), iface: i === '802.11' ? 'WLAN' : i === 'Ethernet' ? 'LAN' : '' });
  }
  return out;
}

async function readCapped(res) {
  const chunks = [];
  let n = 0;
  for await (const c of res.body || []) {
    n += c.length;
    if (n > MAX_BYTES) throw fail('presence.protocol');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function request({ host, port, username, password, fetchImpl }, { method, uri, headers = {}, body }) {
  const send = async (authorization) => {
    try {
      return await fetchImpl(`http://${host}:${port}${uri}`, { method, body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { ...headers, ...(authorization ? { Authorization: authorization } : {}) } });
    } catch { throw fail('presence.unreachable'); }
  };
  let res = await send();
  if (res.status === 401) {
    const challenge = res.headers.get('www-authenticate') || '';
    await res.body?.cancel();
    res = await send(digestHeader(challenge, { username, password, method, uri }));
  }
  if (res.status === 401 || res.status === 403) { await res.body?.cancel(); throw fail('presence.auth'); }
  if (res.status !== 200) { await res.body?.cancel(); throw fail('presence.protocol'); }
  try { return await readCapped(res); } catch (err) { throw err.code === 'presence.protocol' ? err : fail('presence.unreachable'); }
}

// cfg: {host, port, username, password, fetchImpl} -> host list. An empty list is an error: a Fritzbox always
// knows at least one device, and "no devices" must never read as "everyone left".
async function fetchHosts(cfg) {
  const answer = await request(cfg, {
    method: 'POST', uri: CONTROL,
    headers: { 'Content-Type': 'text/xml; charset="utf-8"', SOAPAction: `"${SERVICE}#${ACTION}"` },
    body: `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${ACTION} xmlns:u="${SERVICE}"/></s:Body></s:Envelope>`,
  });
  const path = tag(answer, `NewX_AVM-DE_HostListPath`);
  if (!LIST_PATH.test(path)) throw fail('presence.protocol');
  const hosts = parseHosts(await request(cfg, { method: 'GET', uri: path }));
  if (!hosts.length) throw fail('presence.protocol');
  return hosts;
}

module.exports = { fetchHosts, parseHosts, digestHeader };
