'use strict';
// Static guard for CLAUDE.md rule 4: every device write goes through Arbiter.command. The write primitives (connector.send, sendHm,
// systemRequest, writeRegister(s), and any `.send(` call) may only appear in the files that implement or wire them.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
// path prefix (relative to the repo, / separators) -> why it may use the primitives
const ALLOW = {
  'lib/core/arbiter.js': 'the one caller: this.send(entity, target, state) after policy, leases and logging',
  'lib/connectors/': 'connector internals: the router (contract.js), HcuConnector websocket, sendHm, Hue/Shelly/Sigenergy clients',
  'lib/history/mailReports.js': 'MailReports.send is the e-mail report, not a device',
  'lib/web/mailReportsRoutes.js': 'calls MailReports.send (test mail), not a device',
  'index.js': 'wires sendHm into the Arbiter as the hm connector (hm.send); nothing else',
};
// outside the allowlist on purpose, each reviewed: HCU *user message* (a notification on the HCU, not a device command)
const REVIEWED = { 'lib/rules/actions.js': ['sendUserMessage('] };
const PATTERNS = [/\bconnector\.send\(/, /\bsendHm\(/, /\bsystemRequest\(/, /\bwriteRegisters?\(/, /\bwriteSingleRegister\(/, /\.send\(/];

const files = [];
const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/\.(c|m)?js$/.test(f.name)) files.push(p); } };
walk(path.join(ROOT, 'lib'));
files.push(path.join(ROOT, 'index.js'));

const stripComments = (src) => src.split('\n').map((l) => l.replace(/^\s*\/\/.*$/, '').replace(/\s\/\/\s.*$/, '')).join('\n');
const offenders = (rel, src) => {
  if (Object.keys(ALLOW).some((a) => rel === a || (a.endsWith('/') && rel.startsWith(a)))) return [];
  return stripComments(src).split('\n').flatMap((l, i) => (PATTERNS.some((p) => p.test(l)) ? [`${rel}:${i + 1}: ${l.trim().slice(0, 100)}`] : []));
};

// the detector itself works (deny case): a feature calling the primitives directly is flagged, a comment is not
assert.strictEqual(offenders('lib/foo.js', 'await connector.send(e, t);').length, 1);
assert.strictEqual(offenders('lib/foo.js', 'sendHm(c, e, t, s);').length, 1);
assert.strictEqual(offenders('lib/foo.js', 'x.connector.systemRequest(p, {});').length, 1);
assert.strictEqual(offenders('lib/foo.js', 'await client.writeRegister(1, 2, 3);').length, 1);
assert.strictEqual(offenders('lib/foo.js', 'await client.writeSingleRegister(2, 42000, 1);').length, 1);
assert.strictEqual(offenders('lib/foo.js', 'ws.send(x)').length, 1);
assert.strictEqual(offenders('lib/foo.js', '// never call connector.send( here').length, 0);
assert.strictEqual(offenders('lib/connectors/hue/x.js', 'this.send(x)').length, 0, 'allowlisted');

const bad = [];
let scanned = 0;
for (const f of files) {
  const rel = path.relative(ROOT, f).split(path.sep).join('/');
  scanned += 1;
  bad.push(...offenders(rel, fs.readFileSync(f, 'utf8')));
}
assert.deepStrictEqual(bad, [], `device write primitives outside the allowlist (use Arbiter.command):\n${bad.join('\n')}`);
assert.ok(scanned > 100, 'the scan found the source tree');

// the one owner-approved Modbus write (wallbox start/stop, 2026-12-09): one definition in the client, one call in SigenergyConnector.send, nowhere else
const wsr = {};
for (const f of files) { const n = (fs.readFileSync(f, 'utf8').match(/writeSingleRegister\(/g) || []).length; if (n) wsr[path.relative(ROOT, f).split(path.sep).join('/')] = n; }
assert.deepStrictEqual(wsr, { 'lib/connectors/sigenergy/SigenergyConnector.js': 1, 'lib/connectors/sigenergy/modbusClient.js': 1 }, 'writeSingleRegister( only in the client (definition) and SigenergyConnector (call)');

// the allowlist is not stale, and the reviewed exceptions still look like they did when reviewed
for (const a of Object.keys(ALLOW)) assert.ok(fs.existsSync(path.join(ROOT, a)), `allowlist entry ${a} exists`);
for (const [rel, needles] of Object.entries(REVIEWED)) for (const n of needles) assert.ok(fs.readFileSync(path.join(ROOT, rel), 'utf8').includes(n), `${rel} still contains ${n}`);
// features hand the Arbiter a command: only index.js builds the router
const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
assert.strictEqual((idx.match(/sendHm\(/g) || []).length, 1, 'index.js calls sendHm once, inside the hm connector passed to the Arbiter');
console.log('device-write-guard: ok');
