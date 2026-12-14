'use strict';
// Module package format v1: deny matrix first, then accept cases and pins on the bundled manifests (docs/modules.md).
const assert = require('node:assert');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const pkgmod = require('../lib/modules/package');
const { validatePackage, validateManifest, permissions, allowlist, pack, loadBuiltin, sha256, RESERVED, SECRET_KEY } = pkgmod;

const manifest = (over = {}) => ({
  id: 'demo', version: '1.0.0', apiVersion: 1, name: { de: 'Demo', en: 'Demo' }, description: { de: 'Beschreibung', en: 'Description' },
  reads: ['power'], writes: [],
  net: [{ proto: 'tcp', host: 'host', port: 'port' }],
  settings: { fields: [{ key: 'host', type: 'host', label: { de: 'Adresse', en: 'Address' } }, { key: 'port', type: 'port', default: 502, label: { de: 'Port', en: 'Port' } }] },
  ...over,
});
const pkg = (m = {}, code = "'use strict'; module.exports = () => {};") => ({ format: 'ac-module', apiVersion: 1, manifest: manifest(m), code });
const bad = (p, re, opts, what) => assert.throws(() => validatePackage(typeof p === 'string' ? p : p, opts), (e) => e instanceof pkgmod.PackageError && re.test(e.message), what || String(re));

// --- deny ---
bad('not json', /not valid JSON/);
bad('[]', /must be an object/);
bad('x'.repeat(256 * 1024 + 1), /larger than 256 KB/);
bad({ ...pkg(), extra: 1 }, /unknown key extra/);
bad({ ...pkg(), format: 'other' }, /format/);
bad({ ...pkg(), apiVersion: 2 }, /apiVersion/);
bad({ ...pkg(), code: 5 }, /code must be a text/);
bad({ ...pkg(), code: '' }, /code must be a text/);
bad(pkg({}, 'x'.repeat(200 * 1024 + 1)), /larger than 200 KB/);
bad(JSON.stringify(pkg({}, 'a'.repeat(250 * 1024))).concat(' '.repeat(10 * 1024)), /larger than 256 KB/);

bad(pkg({ surprise: 1 }), /unknown key surprise/);
for (const id of ['A', 'a', '1abc', 'ab_c', 'x'.repeat(32), '', 'ab cd']) bad(pkg({ id }), /manifest.id/, {}, `id ${id}`);
for (const id of [...RESERVED, 'x-foo']) bad(pkg({ id }), /reserved/, {}, `reserved ${id}`);
for (const version of ['1', '1.0', 'v1.0.0', '1.0.0-beta', '1.0.0.0']) bad(pkg({ version }), /version/, {}, version);
bad(pkg({ apiVersion: 2 }), /apiVersion/);
bad(pkg({ name: { de: 'x', en: 'y'.repeat(61) } }), /name.en/);
bad(pkg({ name: { de: 'x', en: 'y\u0007' } }), /control characters/);
bad(pkg({ name: { de: 'x' } }), /name.en/);
bad(pkg({ name: { de: 'x', en: 'y', fr: 'z' } }), /unknown key fr/);
bad(pkg({ description: { de: 'x', en: 'y'.repeat(301) } }), /description.en/);
bad(pkg({ icon: 'not-an-icon' }), /icon/);
bad(pkg({ reads: ['lock'] }), /lock is never allowed/);
bad(pkg({ reads: ['power', 'scene'] }), /scene is never allowed/);
bad(pkg({ writes: ['lock'] }), /lock is never allowed/);
bad(pkg({ writes: ['scene'] }), /scene is never allowed/);
bad(pkg({ writes: ['power'] }), /not a writable capability/);
bad(pkg({ writes: ['switch', 'switch'] }), /twice/);
bad(pkg({ reads: ['Power'] }), /bad capability/);
bad(pkg({ reads: 'power' }), /list/);
bad(pkg({ net: [{ proto: 'udp', host: 'host', port: 'port' }] }), /proto/);
bad(pkg({ net: [{ proto: 'tcp', host: 'http://x', port: 'port' }] }), /settings field path/);
bad(pkg({ net: [{ proto: 'tcp', host: 'host', port: 70000 }] }), /port/);
bad(pkg({ net: [{ proto: 'tcp', host: 'nothere', port: 'port' }] }), /not a settings field/);
bad(pkg({ net: [{ proto: 'tcp', host: 'host', port: 'port', url: 'x' }] }), /unknown key url/);
bad(pkg({ net: [{ proto: 'tcp', host: 'host', port: 'port', guard: 'modbus-read' }] }), /bundled modules only/);
bad(pkg({ net: [{ proto: 'tcp', host: 'host', port: 'port', guard: 'sigenergy-wallbox' }] }), /bundled modules only/);
bad(pkg({ net: [{ proto: 'tcp', host: 'host', port: 'port', guard: 'nope' }] }, undefined), /guard is not known/);
bad(pkg({ net: [{ proto: 'tcp', host: 'host', port: 'port', guard: 'nope' }] }, undefined), /guard is not known/, { bundled: true });
bad(pkg({ net: new Array(9).fill({ proto: 'tcp', host: 'host', port: 'port' }) }), /at most 8/);
const field = (f) => ({ settings: { fields: [{ key: 'host', type: 'host', label: { de: 'A', en: 'A' } }, { label: { de: 'L', en: 'L' }, ...f }] }, net: [] });
bad(pkg(field({ key: 'apiKey', type: 'text' })), /looks like a secret/);
bad(pkg(field({ key: 'password', type: 'host' })), /looks like a secret/);
bad(pkg(field({ key: 'label', type: 'secret' })), /redaction pattern/);
bad(pkg(field({ key: 'password', type: 'secret', default: 'x' })), /no default/);
bad(pkg(field({ key: 'mode', type: 'select' })), /options/);
bad(pkg(field({ key: 'mode', type: 'text', options: ['a'] })), /only for select/);
bad(pkg(field({ key: 'mode', type: 'select', options: ['a'], default: 'b' })), /default/);
bad(pkg(field({ key: 'n', type: 'number', default: 'x' })), /default/);
bad(pkg(field({ key: 'n', type: 'list' })), /type must be one of/);
bad(pkg(field({ key: '1bad', type: 'text' })), /key is not valid/);
bad(pkg(field({ key: 'host', type: 'text' })), /twice/);
bad(pkg(field({ key: 'n', type: 'text', secretly: 1 })), /unknown key secretly/);
bad(pkg({ settings: { fields: [], extra: 1 }, net: [] }), /unknown key extra/);
bad(pkg({ actions: [{ id: 'go', label: { de: 'x', en: 'y' }, run: 'x' }] }), /unknown key run/);
bad(pkg({ actions: [{ id: '1', label: { de: 'x', en: 'y' } }] }), /actions\[\].id/);
// a package cannot declare itself bundled, and a guard needs the loader's flag
bad({ ...pkg(), bundled: true }, /unknown key bundled/);

// --- accept ---
{
  const v = validatePackage(pkg());
  assert.strictEqual(v.manifest.id, 'demo');
  const text = JSON.stringify(pkg());
  assert.strictEqual(validatePackage(text).sha256, sha256(text), 'sha256 is over the received bytes');
  assert.strictEqual(validatePackage(Buffer.from(text)).sha256, sha256(text));
  validateManifest(manifest({ id: 'a-b', icon: 'energy', writes: ['switch', 'dimmer', 'colour', 'shutter', 'setpoint'], actions: [{ id: 'test', label: { de: 'T', en: 'T' } }] }));
  validatePackage(pkg({ id: 'sigenergy', net: [{ proto: 'tcp', host: 'host', port: 'port', guard: 'modbus-read' }] }), { bundled: true });
  validatePackage(pkg({ net: [{ proto: 'http', host: 'devices[].host', port: 'devices[].port' }] }));
  validatePackage(pkg(field({ key: 'password', type: 'secret' })));
  validatePackage(pkg(field({ key: 'apiKey', type: 'secret', required: true })));
}

// secret key rule is the backup redaction rule
assert.strictEqual(SECRET_KEY.source, require('../lib/core/backup').SECRET_KEY.source);

// permissions and the allowlist
{
  const m = manifest({ writes: ['switch'], settings: { fields: [{ key: 'host', type: 'host', label: { de: 'A', en: 'A' } }, { key: 'port', type: 'port', label: { de: 'P', en: 'P' } }, { key: 'password', type: 'secret', label: { de: 'K', en: 'K' } }] } });
  const p = permissions(m);
  assert.deepStrictEqual([p.reads, p.writes, p.secrets], [['power'], ['switch'], ['password']]);
  assert.notStrictEqual(permissions({ ...m, writes: [] }).hash, p.hash);
  assert.notStrictEqual(permissions({ ...m, net: [{ proto: 'http', host: 'host', port: 'port' }] }).hash, p.hash);
  assert.strictEqual(permissions({ ...m, name: { de: 'X', en: 'X' } }).hash, p.hash, 'only permissions are in the hash');
  assert.deepStrictEqual(allowlist(m, { host: 'Dev.Local', port: 80 }), [{ proto: 'tcp', host: 'dev.local', port: 80, guard: null }]);
  assert.deepStrictEqual(allowlist(m, { host: '', port: 80 }), [], 'empty host: nothing allowed');
  assert.deepStrictEqual(allowlist(m, { host: 'a b', port: 80 }), []);
  assert.deepStrictEqual(allowlist(m, { host: 'x', port: 0 }), []);
  assert.deepStrictEqual(allowlist(m, { host: 'x', port: '99999' }), []);
  assert.deepStrictEqual(allowlist(m, {}), []);
  const many = { ...m, net: [{ proto: 'http', host: 'devices[].host', port: 'devices[].port' }] };
  assert.deepStrictEqual(allowlist(many, { devices: [{ host: 'a', port: 80 }, { host: 'b', port: 8080 }, 'junk'] }).map((g) => `${g.host}:${g.port}`), ['a:80', 'b:8080']);
}

// bundled Sigenergy: pins (read only, modbus-read guard, no lock/scene, connector id)
{
  const b = loadBuiltin('sigenergy');
  assert.strictEqual(b.bundled, true);
  assert.strictEqual(b.manifest.id, 'sigenergy');
  assert.deepStrictEqual(b.manifest.writes, ['switch'], 'Sigenergy writes only the wallbox switch');
  assert.deepStrictEqual(b.manifest.net, [{ proto: 'tcp', host: 'host', port: 'port', guard: 'sigenergy-wallbox' }]);
  assert.ok(!b.manifest.reads.includes('lock') && !b.manifest.reads.includes('scene'));
  assert.deepStrictEqual(b.manifest.settings.fields.map((f) => f.key), ['host', 'port', 'inverterSlaveId', 'wallboxSlaveId', 'pollIntervalSec', 'room']);
  assert.strictEqual(permissions(b.manifest).secrets.length, 0);
  // the same folder as an upload is refused: id is reserved and the guard is for bundled modules only
  assert.throws(() => validatePackage(pack(path.join(pkgmod.BUILTIN_DIR, 'sigenergy'))), /reserved/);
  assert.throws(() => loadBuiltin('../x'), /bad module id/);
  assert.throws(() => loadBuiltin('nothere'), /ENOENT/);
  // the module code itself: plain CommonJS, no require, no write function codes
  const code = b.code;
  assert.ok(!/\brequire\s*\(/.test(code), 'no require in module code');
  assert.strictEqual(code.split(/\b0x06\b/i).length - 1, 1, 'exactly one single-register write function code in the module');
  assert.ok(!/\b0x(05|0f|10|16|17)\b|writeRegister|WRITE_/i.test(code), 'no other write function code in the module');
  // the CLI (node lib/modules/package.js pack <dir>) packs a third-party folder into the same object, and refuses a reserved id
  const fs = require('node:fs');
  const tmp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ac-modpack-'));
  try {
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(manifest()));
    fs.writeFileSync(path.join(tmp, 'module.js'), "'use strict'; module.exports = () => {};");
    const cli = (dir) => execFileSync(process.execPath, [path.join(__dirname, '../lib/modules/package.js'), 'pack', dir], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
    assert.deepStrictEqual(JSON.parse(cli(tmp)), pack(tmp));
    assert.throws(() => cli(path.join(pkgmod.BUILTIN_DIR, 'sigenergy')), /Command failed/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

console.log('modules-package: ok');
