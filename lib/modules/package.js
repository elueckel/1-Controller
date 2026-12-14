'use strict';

// Module package format v1 (docs/modules.md): one JSON object { format, apiVersion, manifest, code }.
// Everything here is pure validation. The parent NEVER compiles or evaluates `code`; only lib/modules/runner.js does.
// CLI: node lib/modules/package.js pack <dir> [out.json]   (dir holds manifest.json + module.js)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_PACKAGE = 256 * 1024;
const MAX_CODE = 200 * 1024;
const API_VERSION = 1;
// ids of built-in connectors and features: an uploaded package may not take them (bundled ones are decided by the loader, not by the package)
const RESERVED = ['hm', 'shelly', 'sigenergy', 'hue', 'ecowitt', 'forecast', 'wunderground', 'sigencloud', 'climate', 'reports', 'derived'];
const NEVER = ['lock', 'scene']; // CLAUDE.md rule 5: a module can neither read nor write these
const WRITABLE = ['switch', 'dimmer', 'colour', 'shutter', 'setpoint'];
const GUARDS = ['modbus-read', 'shelly-rpc', 'sigenergy-wallbox'];
const FIELD_TYPES = ['text', 'number', 'boolean', 'select', 'host', 'port', 'secret'];
const ID_RE = /^[a-z][a-z0-9-]{1,30}$/;
const VERSION_RE = /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})$/; // canonical: no leading zeros, so 1.01.0 and 1.1.0 are never two versions of one thing
const CAP_RE = /^[a-z][a-z0-9_]{0,23}$/;
const KEY_RE = /^[a-zA-Z][a-zA-Z0-9]{0,31}$/;
const PATH_RE = /^[a-zA-Z][a-zA-Z0-9]{0,31}(\[\]\.[a-zA-Z][a-zA-Z0-9]{0,31})?$/;
const CTRL = /[\u0000-\u001f\u007f]/;
const HOST_RE = /^[A-Za-z0-9.-]{1,253}$/;
// same pattern as the backup redaction (lib/core/backup.js SECRET_KEY): a key like this is always a masked secret field
const SECRET_KEY = /(pass(word|key)?|secret|token|api[_-]?key|pins?)$/i;

class PackageError extends Error {}
const bad = (m) => { throw new PackageError(m); };

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const only = (o, keys, what) => { for (const k of Object.keys(o)) if (!keys.includes(k)) bad(`${what}: unknown key ${k}`); };
const str = (v, max, what, min = 1) => { if (typeof v !== 'string' || v.length < min || v.length > max || CTRL.test(v)) bad(`${what} must be a text of ${min} to ${max} characters without control characters`); return v; };
function langText(v, max, what) {
  if (!isObj(v)) bad(`${what} must be {de, en}`);
  only(v, ['de', 'en'], what);
  str(v.de, max, `${what}.de`); str(v.en, max, `${what}.en`);
  return { de: v.de, en: v.en };
}
const capList = (v, what, allowed) => {
  if (!Array.isArray(v) || v.length > 16) bad(`${what} must be a list of at most 16 capabilities`);
  const seen = new Set();
  for (const c of v) {
    if (typeof c !== 'string' || !CAP_RE.test(c)) bad(`${what}: bad capability`);
    if (NEVER.includes(c)) bad(`${what}: ${c} is never allowed for a module`);
    if (allowed && !allowed.includes(c)) bad(`${what}: ${c} is not a writable capability`);
    if (seen.has(c)) bad(`${what}: ${c} twice`);
    seen.add(c);
  }
  return [...v];
};

function validateField(f, i) {
  const w = `settings.fields[${i}]`;
  if (!isObj(f)) bad(`${w} must be an object`);
  only(f, ['key', 'type', 'label', 'hint', 'required', 'min', 'max', 'options', 'default', 'maxLength'], w);
  if (typeof f.key !== 'string' || !KEY_RE.test(f.key)) bad(`${w}.key is not valid`);
  if (!FIELD_TYPES.includes(f.type)) bad(`${w}.type must be one of ${FIELD_TYPES.join(', ')}`);
  langText(f.label, 80, `${w}.label`);
  if (f.hint !== undefined) langText(f.hint, 200, `${w}.hint`);
  if (f.required !== undefined && typeof f.required !== 'boolean') bad(`${w}.required must be a boolean`);
  for (const k of ['min', 'max']) if (f[k] !== undefined && !Number.isFinite(f[k])) bad(`${w}.${k} must be a number`);
  if (f.maxLength !== undefined && !(Number.isInteger(f.maxLength) && f.maxLength >= 1 && f.maxLength <= 200)) bad(`${w}.maxLength must be 1 to 200`);
  if (f.type === 'select') {
    if (!Array.isArray(f.options) || !f.options.length || f.options.length > 20) bad(`${w}.options must list 1 to 20 values`);
    for (const o of f.options) str(o, 64, `${w}.options`);
  } else if (f.options !== undefined) bad(`${w}.options is only for select`);
  const secretish = SECRET_KEY.test(f.key);
  if (f.type === 'secret' && !secretish) bad(`${w}: a secret field key must match the redaction pattern (for example password, apiKey, token)`);
  if (secretish && f.type !== 'secret') bad(`${w}: key ${f.key} looks like a secret, so its type must be secret`);
  if (f.type === 'secret' && f.default !== undefined) bad(`${w}: a secret field has no default`);
  if (f.default !== undefined) {
    const d = f.default;
    const ok = f.type === 'boolean' ? typeof d === 'boolean'
      : f.type === 'number' ? Number.isFinite(d)
        : f.type === 'port' ? Number.isInteger(d) && d >= 1 && d <= 65535
          : f.type === 'select' ? f.options.includes(d)
            : typeof d === 'string' && d.length <= 200 && !CTRL.test(d);
    if (!ok) bad(`${w}.default does not fit type ${f.type}`);
  }
  return f;
}

function validateNet(n, i, fields, bundled) {
  const w = `net[${i}]`;
  if (!isObj(n)) bad(`${w} must be an object`);
  only(n, ['proto', 'host', 'port', 'guard'], w);
  if (n.proto !== 'tcp' && n.proto !== 'http') bad(`${w}.proto must be tcp or http`);
  if (typeof n.host !== 'string' || !PATH_RE.test(n.host)) bad(`${w}.host must be a settings field path`);
  if (!(Number.isInteger(n.port) && n.port >= 1 && n.port <= 65535) && !(typeof n.port === 'string' && PATH_RE.test(n.port))) bad(`${w}.port must be a settings field path or a port number`);
  if (n.guard !== undefined) {
    if (!GUARDS.includes(n.guard)) bad(`${w}.guard is not known`);
    if (!bundled) bad(`${w}.guard is for bundled modules only`);
  }
  for (const p of [n.host, typeof n.port === 'string' ? n.port : null]) if (p && !p.includes('[]') && !fields.some((f) => f.key === p)) bad(`${w}: ${p} is not a settings field`);
  return n;
}

// -> { manifest } or throws PackageError. Unknown keys are rejected at every level.
function validateManifest(m, { bundled = false } = {}) {
  if (!isObj(m)) bad('manifest must be an object');
  only(m, ['id', 'version', 'apiVersion', 'name', 'description', 'icon', 'reads', 'writes', 'net', 'settings', 'actions'], 'manifest');
  if (typeof m.id !== 'string' || !ID_RE.test(m.id)) bad('manifest.id must match /^[a-z][a-z0-9-]{1,30}$/');
  if (!bundled && (RESERVED.includes(m.id) || m.id.startsWith('x-'))) bad(`manifest.id ${m.id} is reserved`);
  if (m.id in Object.prototype || m.id === 'prototype') bad(`manifest.id ${m.id} is reserved`); // 'constructor' must never resolve to an Object.prototype member in an id-keyed map
  if (typeof m.version !== 'string' || !VERSION_RE.test(m.version)) bad('manifest.version must be MAJOR.MINOR.PATCH');
  if (m.apiVersion !== API_VERSION) bad(`manifest.apiVersion must be ${API_VERSION}`);
  langText(m.name, 60, 'manifest.name');
  langText(m.description, 300, 'manifest.description');
  if (m.icon !== undefined && !Object.hasOwn(require('../core/i18n').readModuleJson('icons.mjs'), m.icon)) bad('manifest.icon is not in the icon set');
  capList(m.reads, 'manifest.reads');
  capList(m.writes, 'manifest.writes', WRITABLE);
  if (!isObj(m.settings)) bad('manifest.settings must be an object');
  only(m.settings, ['fields'], 'manifest.settings');
  if (!Array.isArray(m.settings.fields) || m.settings.fields.length > 32) bad('manifest.settings.fields must be a list of at most 32');
  const keys = new Set();
  m.settings.fields.forEach((f, i) => { validateField(f, i); if (keys.has(f.key)) bad(`settings.fields: ${f.key} twice`); keys.add(f.key); });
  if (!Array.isArray(m.net) || m.net.length > 8) bad('manifest.net must be a list of at most 8 grants');
  m.net.forEach((n, i) => validateNet(n, i, m.settings.fields, bundled));
  if (m.actions !== undefined) {
    if (!Array.isArray(m.actions) || m.actions.length > 8) bad('manifest.actions must be a list of at most 8');
    for (const a of m.actions) {
      if (!isObj(a)) bad('manifest.actions[] must be an object');
      only(a, ['id', 'label'], 'manifest.actions[]');
      if (typeof a.id !== 'string' || !KEY_RE.test(a.id)) bad('manifest.actions[].id is not valid');
      langText(a.label, 60, 'manifest.actions[].label');
    }
  }
  return m;
}

// text/object -> { manifest, code, sha256, bytes }. `bundled` is passed by the loader (from where the file lives), never read from the package.
function validatePackage(input, { bundled = false } = {}) {
  let text = null;
  let pkg = input;
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    text = Buffer.isBuffer(input) ? input.toString('utf8') : input;
    if (Buffer.byteLength(text) > MAX_PACKAGE) bad('package is larger than 256 KB');
    try { pkg = JSON.parse(text); } catch { bad('package is not valid JSON'); }
  }
  if (!isObj(pkg)) bad('package must be an object');
  only(pkg, ['format', 'apiVersion', 'manifest', 'code'], 'package');
  if (pkg.format !== 'ac-module') bad('package.format must be ac-module');
  if (pkg.apiVersion !== API_VERSION) bad(`package.apiVersion must be ${API_VERSION}`);
  validateManifest(pkg.manifest, { bundled });
  if (pkg.manifest.apiVersion !== pkg.apiVersion) bad('manifest.apiVersion differs from package.apiVersion');
  if (typeof pkg.code !== 'string' || !pkg.code.trim()) bad('package.code must be a text');
  if (Buffer.byteLength(pkg.code) > MAX_CODE) bad('code is larger than 200 KB');
  if (text === null) text = JSON.stringify(pkg);
  return { manifest: pkg.manifest, code: pkg.code, sha256: sha256(text), bytes: Buffer.byteLength(text) };
}

// plain-language facts for the permission summary (and the approval hash of Phase 3)
function permissions(m) {
  const canon = (v) => JSON.stringify(v);
  const out = {
    reads: [...m.reads].sort(), writes: [...m.writes].sort(),
    net: m.net.map((n) => ({ proto: n.proto, host: n.host, port: n.port, guard: n.guard || null })).sort((a, b) => canon(a).localeCompare(canon(b))),
    secrets: m.settings.fields.filter((f) => f.type === 'secret').map((f) => f.key).sort(),
  };
  return { ...out, hash: sha256(canon(out)) };
}

// settings path -> list of values: 'host' -> [v], 'devices[].host' -> [..]
function valuesAt(settings, p) {
  if (typeof p !== 'string') return [];
  const [a, b] = p.split('[].');
  const x = isObj(settings) ? settings[a] : undefined;
  if (b === undefined) return x === undefined || x === null ? [] : [x];
  return Array.isArray(x) ? x.filter(isObj).map((o) => o[b]) : [];
}

// grants + saved settings -> [{proto, host, port, guard}] (the allowlist of (host, port) pairs; recomputed on every settings change)
function allowlist(manifest, settings) {
  const out = [];
  for (const g of manifest.net) {
    const hosts = valuesAt(settings, g.host);
    const ports = typeof g.port === 'number' ? [g.port] : valuesAt(settings, g.port);
    hosts.forEach((h, i) => {
      const port = Number(ports.length === 1 ? ports[0] : ports[i]);
      if (typeof h !== 'string' || !HOST_RE.test(h) || !Number.isInteger(port) || port < 1 || port > 65535) return;
      out.push({ proto: g.proto, host: h.toLowerCase(), port, guard: g.guard || null });
    });
  }
  return out;
}

// source folder (manifest.json + module.js) -> the same object an upload carries
function pack(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const code = fs.readFileSync(path.join(dir, 'module.js'), 'utf8');
  return { format: 'ac-module', apiVersion: API_VERSION, manifest, code };
}

const BUILTIN_DIR = path.join(__dirname, 'builtin');
// bundled modules: validated like any package, flagged bundled because they live in this folder
function loadBuiltin(id) {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(id)) bad('bad module id');
  const v = validatePackage(pack(path.join(BUILTIN_DIR, id)), { bundled: true });
  if (v.manifest.id !== id) bad('bundled manifest id differs from its folder');
  return { ...v, bundled: true };
}

module.exports = { PackageError, validatePackage, validateManifest, permissions, allowlist, valuesAt, pack, loadBuiltin, sha256, RESERVED, NEVER, WRITABLE, MAX_PACKAGE, MAX_CODE, API_VERSION, HOST_RE, BUILTIN_DIR, SECRET_KEY };

if (require.main === module) {
  const [cmd, dir, out] = process.argv.slice(2);
  if (cmd !== 'pack' || !dir) { console.error('usage: node lib/modules/package.js pack <dir> [out.json]'); process.exit(2); }
  try {
    const v = validatePackage(JSON.stringify(pack(path.resolve(dir))));
    const text = JSON.stringify(pack(path.resolve(dir)));
    if (out) fs.writeFileSync(out, text); else process.stdout.write(`${text}\n`);
    console.error(`ok: ${v.manifest.id} ${v.manifest.version} sha256 ${v.sha256}`);
  } catch (err) { console.error(`error: ${err.message}`); process.exit(1); }
}
