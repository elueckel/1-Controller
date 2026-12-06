'use strict';

// HTTPS certificate for the user port, made by the /tls assistant: a small local CA (name-constrained to the
// entered addresses, key deleted right after signing) and one server certificate. Needs the `openssl` binary
// (image dependency). Only validated names and generated values reach the config file; openssl gets fixed
// argument arrays (no shell). The private key of the server certificate is written once to user-key.pem and
// is never returned by status() or any route.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile: nodeExecFile } = require('child_process');
const { promisify } = require('util');

class TlsError extends Error {
  constructor(message, status = 500, code = 'tls.failed') { super(message); this.status = status; this.code = code; }
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

function privateIPv4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1);
  if (o.some((x) => String(Number(x)) !== x || Number(x) > 255)) return false;
  const [a, b] = o.map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// -> { ips: [...], hosts: [...] } (normalised, deduplicated)
function validateNames(list) {
  const bad = (why) => new TlsError(`invalid address: ${why}`, 400, 'tls.invalid');
  if (!Array.isArray(list) || list.length < 1 || list.length > 4) throw bad('1 to 4 entries are needed');
  const seen = new Set();
  const ips = [];
  const hosts = [];
  for (const raw of list) {
    if (typeof raw !== 'string') throw bad('entries must be text');
    const s = raw.trim().toLowerCase();
    if (!s || s.length > 253) throw bad('empty or too long');
    if (seen.has(s)) continue;
    seen.add(s);
    if (/^[0-9.]+$/.test(s)) {
      if (privateIPv4(s) !== true) throw bad('only private IPv4 addresses (10.x, 172.16-31.x, 192.168.x) are allowed');
      ips.push(s);
      continue;
    }
    const labels = s.split('.');
    if (s === 'localhost' || labels.length < 2 || !labels.every((l) => LABEL.test(l)) || /^\d+$/.test(labels[labels.length - 1])) throw bad('host names need at least two labels of letters, digits and hyphens');
    hosts.push(s);
  }
  return { ips, hosts };
}

const rand = () => { const b = crypto.randomBytes(8); b[0] = (b[0] & 0x7f) | 0x10; return `0x${b.toString('hex')}`; };
const stamp = (d) => d.toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
const exists = (f) => fs.existsSync(f);
const rm = (p) => fs.rmSync(p, { recursive: true, force: true });

function configText({ ips, hosts }, now) {
  const nc = [...ips.map((ip, i) => `permitted;IP.${i + 1}=${ip}/255.255.255.255`), ...(hosts.length ? hosts : ['invalid']).map((h, i) => `permitted;DNS.${i}=${h}`)];
  const san = [...ips.map((ip, i) => `IP.${i + 1}=${ip}`), ...hosts.map((h, i) => `DNS.${i + 1}=${h}`)];
  return [
    '[req]', 'prompt=no', 'distinguished_name=dn', '',
    '[dn]', `CN=1 Controller CA ${now.toISOString()}`, '',
    '[v3_ca]', 'basicConstraints=critical,CA:TRUE,pathlen:0', 'keyUsage=critical,keyCertSign,cRLSign', 'subjectKeyIdentifier=hash', 'nameConstraints=critical,@nc', '',
    '[nc]', ...nc, '',
    '[v3_leaf]', 'basicConstraints=critical,CA:FALSE', 'keyUsage=critical,digitalSignature', 'extendedKeyUsage=serverAuth', 'subjectKeyIdentifier=hash', 'authorityKeyIdentifier=keyid', 'subjectAltName=@san', '',
    '[san]', ...san, '',
  ].join('\n');
}

// Writes a certificate set into dir: user-cert.pem (chain), user-key.pem (0600) and, for the local CA, ca.pem.
// An existing set moves into old-<ts>/ (newest previous set only); with ca === null an existing ca.pem moves there too
// and no new one is written (a public CA needs no profile on the phone). Shared by generate() and the ACME client.
function install({ dir, chain, key, ca = null, now = new Date() }) {
  const certF = path.join(dir, 'user-cert.pem');
  const keyF = path.join(dir, 'user-key.pem');
  const caF = path.join(dir, 'ca.pem');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const nw = [certF, keyF, caF].map((f) => `${f}.new`);
  try {
    for (const f of nw) rm(f);
    fs.writeFileSync(nw[0], chain);
    fs.writeFileSync(nw[1], key, { mode: 0o600, flag: 'wx' });
    if (ca !== null) fs.writeFileSync(nw[2], ca);
    const had = [certF, keyF, caF].filter(exists);
    if (had.length) {
      let old = path.join(dir, `old-${stamp(now)}`);
      for (let i = 2; exists(old); i += 1) old = path.join(dir, `old-${stamp(now)}-${i}`);
      fs.mkdirSync(old, { mode: 0o700 });
      for (const f of had) fs.renameSync(f, path.join(old, path.basename(f)));
    }
    // ponytail: a crash between these renames leaves a mismatched pair; the boot check in index.js falls back to HTTP with a warn row
    for (const f of [certF, keyF, ...(ca !== null ? [caF] : [])]) fs.renameSync(`${f}.new`, f);
  } catch (err) {
    for (const f of nw) rm(f);
    throw err;
  }
  const olds = fs.readdirSync(dir).filter((n) => /^old-/.test(n)).sort();
  for (const n of olds.slice(0, -1)) rm(path.join(dir, n));
}

let busy = false;

// -> { replaced }. Throws TlsError. err.detail = first stderr line of a failed openssl run (for the log only).
async function generate({ dir, names, confirmOverwrite = false, execFile = nodeExecFile, now = () => new Date(), tmpRoot = os.tmpdir() }) {
  const parsed = validateNames(names);
  if (busy) throw new TlsError('a certificate is being created', 409, 'tls.busy');
  busy = true;
  let work = null;
  try {
    const certF = path.join(dir, 'user-cert.pem');
    const keyF = path.join(dir, 'user-key.pem');
    const replaced = exists(certF) || exists(keyF);
    if (replaced && confirmOverwrite !== true) throw new TlsError('a certificate exists already; confirm to replace it', 409, 'tls.exists');
    const t0 = now();
    work = fs.mkdtempSync(path.join(tmpRoot, 'ac-tls-'));
    fs.chmodSync(work, 0o700);
    const w = (n) => path.join(work, n);
    const pem = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    fs.writeFileSync(w('ca.key'), pem(), { mode: 0o600, flag: 'wx' });
    const leafKey = pem();
    fs.writeFileSync(w('leaf.key'), leafKey, { mode: 0o600, flag: 'wx' });
    fs.writeFileSync(w('openssl.cnf'), configText(parsed, t0), { mode: 0o600, flag: 'wx' });
    const run = async (args) => {
      try { await promisify(execFile)('openssl', args, { timeout: 20000 }); } catch (err) {
        if (err && err.code === 'ENOENT') throw new TlsError('openssl is not installed', 503, 'tls.noOpenssl');
        const e = new TlsError('creating the certificate failed', 500, 'tls.failed');
        e.detail = String((err && err.stderr) || '').split('\n').find((l) => l.trim()) || '';
        throw e;
      }
    };
    const cnf = w('openssl.cnf');
    await run(['req', '-new', '-x509', '-config', cnf, '-extensions', 'v3_ca', '-key', w('ca.key'), '-sha256', '-days', '826', '-set_serial', rand(), '-out', w('ca.pem')]);
    await run(['req', '-new', '-config', cnf, '-key', w('leaf.key'), '-subj', '/CN=1 Controller', '-out', w('leaf.csr')]);
    await run(['x509', '-req', '-in', w('leaf.csr'), '-CA', w('ca.pem'), '-CAkey', w('ca.key'), '-set_serial', rand(), '-days', '825', '-sha256', '-extfile', cnf, '-extensions', 'v3_leaf', '-out', w('leaf.pem')]);
    rm(w('ca.key')); // the CA can sign nothing from now on
    await run(['verify', '-CAfile', w('ca.pem'), w('leaf.pem')]);

    const ca = fs.readFileSync(w('ca.pem'), 'utf8');
    const chain = fs.readFileSync(w('leaf.pem'), 'utf8') + ca;
    install({ dir, chain, key: leafKey, ca, now: t0 });
    return { replaced };
  } catch (err) {
    if (err instanceof TlsError) throw err;
    throw new TlsError('creating the certificate failed', 500, 'tls.failed');
  } finally {
    if (work) rm(work);
    busy = false;
  }
}

const readCert = (f) => { try { return new crypto.X509Certificate(fs.readFileSync(f)); } catch { return null; } };

// Public facts only; never reads the key file.
function status({ dir, loadedCert = null, now = () => Date.now() }) {
  const x = readCert(path.join(dir, 'user-cert.pem'));
  const ca = readCert(path.join(dir, 'ca.pem'));
  const loaded = loadedCert ? (() => { try { return new crypto.X509Certificate(loadedCert).fingerprint256; } catch { return null; } })() : null;
  const out = {
    exists: exists(path.join(dir, 'user-cert.pem')),
    https: Boolean(loadedCert),
    restartNeeded: Boolean(x) && x.fingerprint256 !== loaded,
    names: x ? x.subjectAltName || '' : '',
    issuer: x ? x.issuer : '',
    validTo: x ? x.validTo : '',
    daysLeft: x ? Math.floor((Date.parse(x.validTo) - now()) / 86400000) : null,
    fingerprint256: x ? x.fingerprint256 : '',
    ca: { present: Boolean(ca && ca.ca), fingerprint256: ca ? ca.fingerprint256 : '' },
  };
  return out;
}

// Hot reload: reads the pair from dir into a running https server. setSecureContext throws on a mismatched or corrupt
// pair and then the old context keeps serving. Returns the new certificate PEM.
function reloadInto(server, dir) {
  const pair = { cert: fs.readFileSync(path.join(dir, 'user-cert.pem')), key: fs.readFileSync(path.join(dir, 'user-key.pem')) };
  server.setSecureContext(pair);
  return pair.cert;
}

// The CA certificate only, re-emitted from the parsed certificate; null when there is none.
function caPem(dir) {
  const x = readCert(path.join(dir, 'ca.pem'));
  return x && x.ca === true ? x.toString() : null;
}

module.exports = { TlsError, validateNames, generate, install, status, reloadInto, caPem, privateIPv4 };
