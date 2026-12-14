'use strict';
// Where a backup lives (local / network drive) on /system. Fake HCU-less: FakeSmbClient on a temp dir, no network.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { Backups } = require('../lib/core/backup');
const { smbClient: { FakeSmbClient } } = require('homematic-tools');
const { createSystemRoutes } = require('../lib/web/systemRoutes');
const i18n = require('../lib/core/i18n');
const { t } = i18n;

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-target-'));
  const share = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-targetshare-'));
  const db = openDb(path.join(dir, 'advanced-controller.db'));
  db.prepare("INSERT INTO users (id,name,role,created_at,updated_at) VALUES ('u1','Anna','user',1,1)").run(); // an install without any configuration copies nothing to the share
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const recorder = { state: 'off', file: path.join(dir, 'timeseries.db'), store: null, flush() {}, status: () => ({ state: 'off', bytes: 0, walBytes: 0, series: 0, lastError: null }) };
  let made = 0;
  let fail = false;
  class Rec extends FakeSmbClient { constructor(s) { super(s); made += 1; } async connect(c) { if (fail) throw new Error(`NT_STATUS_LOGON_FAILURE with ${c.password}`); } }
  const backups = new Backups({ db, dataDir: dir, configFile: path.join(dir, 'advanced-controller.db'), recorder, auth: { isOn: () => true, ...auth }, calendar: { timeZone: () => 'Europe/Berlin' }, smbFactory: () => new Rec(share) });
  backups.auth = { isOn: () => true };
  const sys = createSystemRoutes({ backups, auth, maxUploadMb: 1 });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, rawRoutes: [sys.uploadRoute], routes: [sys.routes] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const page = () => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/system' }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve(b)); }).on('error', reject));
  const L = (k, p) => i18n.t(i18n.household(), k, p);
  const rowOf = (body, name) => (body.match(new RegExp(`<tr data-name="${name.replace(/[.]/g, '\\.')}">[\\s\\S]*?</tr>`)) || [''])[0];

  // 1. no SMB: local only
  let b = await page();
  assert.ok(b.includes(`${L('system.target.label')}: ${L('system.target.local')}</li>`));
  const m0 = await backups.create({ kind: 'manual' });
  b = await page();
  assert.ok(rowOf(b, m0.name).includes(`>${L('system.where.local')}</span>`) && !rowOf(b, m0.name).includes(L('system.where.both')));
  assert.strictEqual(made, 0);

  // 2. configured but off
  backups.setSmb({ enabled: false, host: 'nas.local', share: 'Backups', username: 'anna-user', password: 'smb-pw-Fake-Tt11', remoteDir: 'hcu/ac' });
  b = await page();
  assert.ok(b.includes(L('system.target.off')));

  // 3. enabled: copy of a secrets-free backup, status line, row chip
  backups.setSmb({ enabled: true });
  const m1 = await backups.create({ kind: 'manual' });
  await backups.smbPending;
  b = await page();
  assert.ok(b.includes(L('system.target.both', { where: 'nas.local/Backups/hcu/ac' })), 'host/share/folder shown');
  assert.ok(rowOf(b, m1.name).includes(L('system.where.both')), 'copied row');
  assert.ok(rowOf(b, m0.name).includes(`>${L('system.where.local')}</span>`), 'older one stays local');
  assert.ok(b.includes(`${m1.name} · ${L('system.where.both')}`), 'last backup line shows the place');
  // the existing SMB form shows the user name by design; status card and list (before the form) never do
  assert.ok(!b.slice(0, b.indexOf('id="ac-smb"')).includes('anna-user') && !b.includes('smb-pw-Fake-Tt11'), 'no user or password in status/list');
  assert.ok(b.includes('<strong>') && b.includes(L('smb.hint')));

  // 4. deny: backup with secrets is not copied, shown local only
  const before = made;
  const f = await backups.create({ kind: 'manual', includeSecrets: true });
  await backups.smbPending;
  assert.strictEqual(made, before, 'smbFactory not called for a secrets backup');
  b = await page();
  assert.ok(rowOf(b, f.name).includes(L('system.where.localOnly')));
  assert.ok(!getSetting(db, 'system.smbCopied', []).includes(f.name));

  // 5. failed upload: row stays local
  fail = true;
  backups.now = () => Date.now() + 5000;
  const m2 = await backups.create({ kind: 'manual' });
  await backups.smbPending;
  fail = false;
  b = await page();
  assert.ok(rowOf(b, m2.name).includes(`>${L('system.where.local')}</span>`) && !rowOf(b, m2.name).includes(L('system.where.both')));
  assert.ok(!b.includes(`${m2.name} · ${L('system.where.both')}`));

  // 6. setting holds only file names, capped at 60, newest last; no secrets
  setSetting(db, 'system.smbCopied', Array.from({ length: 70 }, (_, i) => `x-${i}`));
  backups.now = () => Date.now() + 9000;
  const m3 = await backups.create({ kind: 'manual' });
  await backups.smbPending;
  const cp = getSetting(db, 'system.smbCopied', []);
  assert.strictEqual(cp.length, 60);
  assert.strictEqual(cp[59], m3.name);
  const raw = JSON.stringify(cp);
  assert.ok(!raw.includes('anna-user') && !raw.includes('smb-pw-Fake-Tt11') && !raw.includes('nas.local'));

  // 7. names with '<' are escaped (setting content is untrusted display data)
  setSetting(db, 'backup.smb', { ...backups.smbSettings(), host: 'nas<b>.local' });
  b = await page();
  assert.ok(!b.includes('nas<b>') && b.includes('nas&lt;b&gt;.local'));

  // 8. catalogue: de and en both present and different
  for (const k of ['system.col.where', 'system.target.label', 'system.target.local', 'system.target.both', 'system.target.off', 'system.where.local', 'system.where.both', 'system.where.localOnly']) {
    assert.ok(t('de', k) !== k && t('en', k) !== k && t('de', k) !== t('en', k), k);
  }
  assert.notStrictEqual(t('de', 'smb.hint'), t('en', 'smb.hint'));

  server.close();
  for (const d of [dir, share]) fs.rmSync(d, { recursive: true, force: true });
  console.log('backup-target: ok');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
