'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { attention, setupSteps, ago } = require('../lib/web/adminHealth');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');

const NOW = 1e12;
const A = (o) => attention({ passwordOn: true, now: NOW, lang: 'en', ...o });
const texts = (o) => A(o).items.map((i) => i.text);
const lvl = (o, re) => (A(o).items.find((i) => re.test(i.text)) || {}).level;

const empty = attention({ lang: 'en' });
assert.ok(!empty.items.some((i) => i.level === 'err'));
// intended change: the Climate chip only shows when there is something to look at (HCU, backup, problems stay)
assert.strictEqual(empty.bar.length, 3);
const chip = (o, key) => A(o).bar.find((b) => b.key === key);
assert.ok(!chip({ status: { climateLive: false } }, 'climate'));
// a legacy status that still carries a tunnel produces neither chip nor item
assert.ok(!chip({ status: { tunnel: { enabled: true, state: 'running' } } }, 'tunnel') && A({ status: { tunnel: { enabled: true, state: 'running' } } }).items.length === A({}).items.length);
assert.deepStrictEqual([chip({ status: { climateLive: false, climate: { zones: 1 } } }, 'climate').text, chip({ status: { climateLive: false, climate: { zones: 1 } } }, 'climate').level], ['Climate in test mode', 'info']);
assert.strictEqual(chip({ status: { climateLive: true } }, 'climate').level, 'ok');
assert.ok(!texts({ status: { climateLive: false } }).some((x) => /test mode/.test(x)), 'no zones: no test-mode item');
assert.strictEqual(lvl({ status: { db: 'memory' } }, /^Database/), 'err');
assert.ok(texts({ status: { db: 'memory' } }).includes('Database unavailable: running from memory, changes are NOT saved.'));
assert.strictEqual(attention({ passwordOn: false }).items[0].href, '/setup#password');
assert.strictEqual(attention({ passwordOn: false }).items[0].step, 'password');
assert.strictEqual(A({ status: { hm: { waitingForToken: true } } }).items.find((i) => /token/.test(i.text)).step, 'hcu');
assert.strictEqual(lvl({ status: { hm: { waitingForToken: true } } }, /token/), 'warn');
assert.strictEqual(lvl({ status: { hm: { connected: false } } }, /HCU/), 'err');
assert.deepStrictEqual(A({ status: {} }).items.filter((i) => /HCU/.test(i.text)), []);
assert.strictEqual(lvl({ status: { shelly: { failing: 2 } } }, /Shelly/), 'warn');
assert.strictEqual(lvl({ status: { sigenergy: { configured: true, connected: false } } }, /Sigenergy/), 'warn');
assert.strictEqual(lvl({ status: { presence: { down: true } } }, /Fritzbox/), 'warn');
assert.strictEqual(A({ status: { presence: { down: true } } }).items.find((i) => /Fritzbox/.test(i.text)).href, '/presence');
assert.ok(!texts({ status: { presence: { down: false } } }).some((x) => /Fritzbox/.test(x)) && !texts({ status: { presence: {} } }).some((x) => /Fritzbox/.test(x)) && !texts({ status: {} }).some((x) => /Fritzbox/.test(x)));
assert.strictEqual(A({ status: { presence: { down: true } } }).items.find((i) => /Fritzbox/.test(i.text)).text, 'Fritzbox is not answering (presence unknown)');
assert.strictEqual(attention({ passwordOn: true, now: NOW, lang: 'de', status: { presence: { down: true } } }).items.find((i) => /Fritzbox/.test(i.text)).text, 'Die Fritzbox antwortet nicht (Anwesenheit unbekannt)');
assert.strictEqual(A({ status: { presence: { down: true } } }).bar.find((b) => b.key === 'problems').text, '1 needs attention');
assert.strictEqual(lvl({ status: { ecowitt: { hasStation: true, connected: false } } }, /station/), 'warn');
assert.strictEqual(lvl({ status: { forecast: { enabled: true, stale: true } } }, /Forecast/), 'warn');
assert.strictEqual(lvl({ status: { history: 'failed' } }, /History/), 'warn');
assert.strictEqual(lvl({ unavailable: 1 }, /unavailable/), 'warn');
assert.strictEqual(lvl({ failedCommands: 1 }, /command/), 'warn');
assert.strictEqual(lvl({ ruleErrors: 1 }, /rule error/), 'warn');
assert.strictEqual(lvl({ status: { climateLive: false, climate: { zones: 1 } } }, /test mode/), 'info');
assert.strictEqual(lvl({ status: { backup: { lastBackup: null } } }, /No backup/), 'warn');
assert.strictEqual(lvl({ status: { backup: { lastBackup: { at: NOW, ok: false } } } }, /failed/), 'err');
assert.strictEqual(lvl({ status: { backupSchedule: true, backup: { lastBackup: { at: NOW - 40 * 3600000, ok: true } } } }, /older/), 'warn');
assert.strictEqual(lvl({ status: { backupSchedule: false, backup: { lastBackup: { at: NOW - 40 * 3600000, ok: true } } } }, /off/), 'info');
assert.strictEqual(lvl({ status: { backup: { lastBackup: { at: NOW, ok: true }, staged: 'x' } } }, /restore/), 'info');
assert.strictEqual(lvl({ status: { backup: { lastBackup: { at: NOW, ok: true }, needsReentry: 2 } } }, /secrets/), 'warn');
const smbItem = (smb) => A({ status: { backup: { lastBackup: { at: NOW, ok: true }, smb } } }).items.find((i) => /network drive/.test(i.text));
assert.deepStrictEqual(smbItem({ enabled: true, last: { ok: false } }), { level: 'warn', text: 'Backup was not copied to the network drive', href: '/system#ac-smb' });
assert.ok(!smbItem({ enabled: false, last: { ok: false } }) && !smbItem({ enabled: true, last: { ok: true } }) && !smbItem({ enabled: true, last: null }), 'only enabled and failed');
assert.strictEqual(attention({ passwordOn: true, now: NOW, lang: 'de', status: { backup: { lastBackup: { at: NOW, ok: true }, smb: { enabled: true, last: { ok: false } } } } }).items.find((i) => i.href === '/system#ac-smb').text, 'Die Sicherung wurde nicht auf das Netzlaufwerk kopiert');
// problems counts err+warn only
const p = A({ status: { climateLive: false, history: 'failed' }, unavailable: 1 });
assert.strictEqual(p.bar.find((b) => b.key === 'problems').text, '2 need attention');
assert.strictEqual(A({ status: { climateLive: false } }).bar.find((b) => b.key === 'problems').text, 'All clear');
assert.strictEqual(ago(NOW - 3 * 3600000, NOW, 'en'), '3 hours ago');
assert.strictEqual(ago(NOW - 3 * 3600000, NOW, 'de'), 'vor 3 Stunden');
// German (default language) strings
const D = (o) => attention({ passwordOn: false, now: NOW, ...o });
assert.strictEqual(D({}).items[0].text, 'Die Verwaltung ist nicht durch ein Passwort geschützt');
assert.strictEqual(D({ unavailable: 2 }).items.find((i) => /erreichbar/.test(i.text)).text, '2 Geräte nicht erreichbar');
assert.strictEqual(D({ unavailable: 1 }).items.find((i) => /erreichbar/.test(i.text)).text, '1 Gerät nicht erreichbar');
// the alert row links to the device list already filtered to the unreachable ones
assert.strictEqual(D({ unavailable: 3 }).items.find((i) => /erreichbar/.test(i.text)).href, '/devices?unavailable=1');
assert.strictEqual(D({ status: { climateLive: false, climate: { zones: 2 } } }).bar.find((b) => b.key === 'climate').text, 'Heizung im Testmodus');
assert.strictEqual(D({ unavailable: 1 }).bar.find((b) => b.key === 'problems').text, '2 Punkte brauchen Aufmerksamkeit');
assert.strictEqual(D({}).bar.find((b) => b.key === 'backup').text, 'Keine Sicherung');
assert.strictEqual(setupSteps({ lang: 'de' })[0].label, 'Passwort für die Verwaltung festlegen');
assert.strictEqual(setupSteps({ lang: 'en' })[0].label, 'Set an admin password');

const steps = Object.fromEntries(setupSteps({ status: { hm: { connected: true }, entities: 3, users: 1, backupSchedule: true }, passwordOn: true }).map((s) => [s.id, s]));
assert.ok(steps.password.done && steps.hcu.done && steps.import.done && steps.user.done && steps.backup.done && !('remote' in steps));
assert.ok(!setupSteps({ status: { entities: 3 } }).find((s) => s.id === 'import').done);

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, userPort: 8821 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const ok = await req('GET', '/api/v1/admin/health');
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(Object.keys(JSON.parse(ok.body)).sort(), ['bar', 'items', 'passwordOn', 'steps', 'userApp']);
  const J = { 'Content-Type': 'application/json' };
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  assert.strictEqual((await req('GET', '/api/v1/admin/health')).status, 401, 'password on, no session');
  server.close();
  console.log('admin-health: ok');
})().catch((e) => { console.error(e); process.exit(1); });
