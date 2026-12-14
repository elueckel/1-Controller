'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { Backups } = require('../lib/core/backup');
const { smbClient: { FakeSmbClient } } = require('homematic-tools');
const { createSystemRoutes } = require('../lib/web/systemRoutes');
const { t } = require('../lib/core/i18n');

delete process.env.RESTORE_SELF_RESTART;

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-sysroutes-'));
  const db = openDb(path.join(dir, 'advanced-controller.db'));
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const recorder = { state: 'off', file: path.join(dir, 'timeseries.db'), store: null, flush() {}, status: () => ({ state: 'off', bytes: 0, walBytes: 0, series: 0, lastError: null }) };
  const share = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-sysshare-'));
  const backups = new Backups({ db, dataDir: dir, configFile: path.join(dir, 'advanced-controller.db'), recorder, auth, calendar: { timeZone: () => 'Europe/Berlin' }, smbFactory: () => new FakeSmbClient(share) });
  const sys = createSystemRoutes({ backups, auth, maxUploadMb: 1 });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, rawRoutes: [sys.uploadRoute], routes: [sys.routes] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const raw = (method, p, { headers = {}, body, chunks } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => { const buf = Buffer.concat(bufs); resolve({ status: res.statusCode, headers: res.headers, buf, body: buf.toString('utf8') }); });
    });
    r.on('error', (err) => (err.code === 'ECONNRESET' || err.code === 'EPIPE' ? resolve({ status: 'reset' }) : reject(err)));
    if (chunks) { for (const c of chunks) r.write(c); r.end(); } else r.end(body);
  });
  let cookie = '';
  const J = () => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) });
  const api = async (method, p, obj) => { const r = await raw(method, p, { headers: J(), body: obj === undefined ? undefined : JSON.stringify(obj) }); try { r.json = JSON.parse(r.body); } catch { /* not json */ } return r; };
  const OCT = () => ({ 'Content-Type': 'application/octet-stream', ...(cookie ? { Cookie: cookie } : {}) });
  const bdir = path.join(dir, 'backups');

  // password off: a full backup is refused, a plain one works
  assert.strictEqual((await api('POST', '/api/v1/system/backups', { includeSecrets: true })).status, 403);
  const made = await api('POST', '/api/v1/system/backups', { includeHistory: true });
  assert.strictEqual(made.status, 200);
  const name = made.json.name;
  assert.match(name, /^hcu-advanced-controller-manual-/);
  assert.strictEqual((await api('GET', '/api/v1/system/backups')).json.length, 1);

  // page
  const pg = await raw('GET', '/system');
  assert.strictEqual(pg.status, 200);
  assert.ok(pg.body.includes(t('de', 'system.now.title')) && pg.body.includes(name) && pg.body.includes(t('de', 'system.list.hint'))); // intended change: German default
  assert.ok((await raw('GET', '/')).body.includes('href="/system"'));
  assert.strictEqual((await api('GET', '/api/v1/system/status')).json.backups.count, 1);

  // names: bad -> 404; full backup download needs the password
  for (const bad of ['evil.txt', '..%2Fetc%2Fpasswd', 'hcu-advanced-controller-manual-2026-01-01_00-00-00.tar.gz']) assert.strictEqual((await api('GET', `/api/v1/system/backups/${bad}`)).status, 404, bad);
  assert.strictEqual((await api('POST', '/api/v1/system/backups/evil.txt/inspect')).status, 404);
  assert.strictEqual((await api('DELETE', '/api/v1/system/backups/evil.txt')).status, 404);
  const fullName = 'hcu-advanced-controller-manual-full-2026-01-01_00-00-00.tar.gz';
  fs.writeFileSync(path.join(bdir, fullName), 'x');
  assert.strictEqual((await api('GET', `/api/v1/system/backups/${fullName}`)).status, 403);
  fs.rmSync(path.join(bdir, fullName));

  // download
  const dl = await raw('GET', `/api/v1/system/backups/${name}`, { headers: J() });
  assert.strictEqual(dl.status, 200);
  assert.strictEqual(dl.headers['content-type'], 'application/gzip');
  assert.strictEqual(dl.headers['content-disposition'], `attachment; filename="${name}"`);
  assert.deepStrictEqual(dl.buf, fs.readFileSync(path.join(bdir, name)));
  assert.ok(zlib.gunzipSync(dl.buf).length > 0);

  // inspect
  const insp = await api('POST', `/api/v1/system/backups/${name}/inspect`);
  assert.strictEqual(insp.status, 200);
  assert.deepStrictEqual(insp.json.counts, { entities: 0, rules: 0, panels: 0, users: 0 });
  assert.strictEqual(insp.json.manifest.format, 'advanced-controller-backup');

  // upload: content type, cap (declared and streamed), garbage, good
  assert.strictEqual((await raw('POST', '/api/v1/system/backups/upload', { headers: { 'Content-Type': 'text/plain' }, body: 'x' })).status, 415);
  assert.strictEqual((await raw('POST', '/api/v1/system/backups/upload', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'x=1' })).status, 415);
  // declared size over the cap: answered before any body is read (a bare socket, so the reply is not lost to a reset)
  const declared = await new Promise((resolve) => {
    const sock = require('node:net').connect(port, '127.0.0.1', () => sock.write('POST /api/v1/system/backups/upload HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/octet-stream\r\nContent-Length: 5000000\r\n\r\n'));
    let got = '';
    sock.on('data', (c) => { got += c; });
    sock.on('close', () => resolve(got));
  });
  assert.match(declared, /^HTTP\/1.1 413 /);
  const streamed = await raw('POST', '/api/v1/system/backups/upload', { headers: OCT(), chunks: Array.from({ length: 6 }, () => crypto.randomBytes(256 * 1024)) });
  assert.ok(streamed.status === 413 || streamed.status === 'reset', String(streamed.status));
  assert.strictEqual((await raw('POST', '/api/v1/system/backups/upload', { headers: OCT(), body: crypto.randomBytes(2000) })).status, 400);
  assert.deepStrictEqual(fs.readdirSync(bdir).filter((n) => n.startsWith('.')), []);
  assert.strictEqual(backups.list().length, 1);
  const up = await raw('POST', '/api/v1/system/backups/upload', { headers: OCT(), body: dl.buf });
  assert.strictEqual(up.status, 200);
  assert.match(JSON.parse(up.body).name, /^hcu-advanced-controller-upload-/);
  assert.strictEqual(backups.list().length, 2);

  // schedule settings
  assert.strictEqual((await api('PUT', '/api/v1/settings/backup', { at: '25:99' })).status, 400);
  assert.strictEqual((await api('PUT', '/api/v1/settings/backup', { retentionDays: 0 })).status, 400);
  assert.strictEqual((await api('PUT', '/api/v1/settings/backup', { enabled: 'yes' })).status, 400);
  assert.strictEqual((await api('PUT', '/api/v1/settings/backup', { includeSecrets: true })).status, 403);
  assert.deepStrictEqual((await api('PUT', '/api/v1/settings/backup', { at: '04:30', retentionDays: 7 })).json, { enabled: true, at: '04:30', retentionDays: 7, includeHistory: false, includeSecrets: false });
  assert.strictEqual((await api('GET', '/api/v1/settings/backup')).json.at, '04:30');

  // SMB settings: masked, never echoed, test route works against the fake
  const PW = 'smb-pw-Fake-Zz42';
  const smbBody = { enabled: true, host: 'nas.local', share: 'Backups', username: 'anna', password: PW, domain: '', remoteDir: 'ac' };
  assert.strictEqual((await api('GET', '/api/v1/settings/backup/smb')).json.enabled, false);
  const bad = await api('PUT', '/api/v1/settings/backup/smb', { ...smbBody, host: 'a b' });
  assert.deepStrictEqual([bad.status, bad.json.code], [400, 'smb.invalid']);
  const put = await api('PUT', '/api/v1/settings/backup/smb', smbBody);
  assert.strictEqual(put.status, 200);
  assert.deepStrictEqual([put.json.password, put.json.hasPassword, put.json.host], ['', true, 'nas.local']);
  const got = await api('GET', '/api/v1/settings/backup/smb');
  assert.deepStrictEqual(got.json, put.json);
  const reent = await api('PUT', '/api/v1/settings/backup/smb', { host: 'other.local' });
  assert.deepStrictEqual([reent.status, reent.json.code], [400, 'smb.reentry']);
  const tst = await api('POST', '/api/v1/system/smb/test', {});
  assert.deepStrictEqual(tst.json, { ok: true, fileCount: 0 });
  const spg = await raw('GET', '/system');
  assert.ok(spg.body.includes('id="ac-smb"') && spg.body.includes('type="password" id="ac-smb-pass"') && spg.body.includes(`placeholder="${t('de', 'smb.passwordSaved')}"`) && spg.body.includes('value="nas.local"'));
  assert.ok(!/id="ac-smb-pass"[^>]*value=/.test(spg.body), 'password field has no value');
  assert.ok(spg.body.includes(t('de', 'smb.hint')) && spg.body.includes(t('de', 'smb.status.none')), 'redacted-only hint and status in words');
  for (const r of [put, got, reent, tst, spg, await api('GET', '/api/v1/system/status')]) assert.ok(!r.body.includes(PW));
  assert.ok(!(await raw('GET', '/static/system.mjs')).body.includes(PW));

  // shutdown copy: off by default, strictly boolean, status line in both languages
  assert.ok(/<input type="checkbox" name="onShutdown">/.test(spg.body), 'checkbox present and unchecked');
  assert.ok(spg.body.includes(t('de', 'smb.shutdown.none')) && spg.body.includes(t('de', 'smb.restoreHowto').slice(0, 30)));
  assert.strictEqual((await api('PUT', '/api/v1/settings/backup/smb', { onShutdown: 'yes' })).status, 400);
  assert.strictEqual((await api('PUT', '/api/v1/settings/backup/smb', { onShutdown: true })).json.onShutdown, true);
  setSetting(db, 'system.lastShutdownBackup', { at: Date.now(), state: 'failed', code: 'smb.auth', durationMs: 900 });
  const sdp = (await raw('GET', '/system')).body;
  assert.ok(/<input type="checkbox" name="onShutdown" checked>/.test(sdp) && sdp.includes(t('de', 'err.smb.auth.what')));
  const i18n = require('../lib/core/i18n');
  setSetting(db, 'ui', { lang: 'en' });
  setSetting(db, 'system.lastShutdownBackup', { at: Date.now(), state: 'skipped', reason: 'empty', durationMs: 1 });
  i18n.init(db);
  const enp = (await raw('GET', '/system')).body;
  assert.ok(enp.includes('skipped (no configuration)'), 'english status line');
  setSetting(db, 'ui', { lang: 'de' });
  i18n.init(db);
  assert.strictEqual((await api('PUT', '/api/v1/settings/backup/smb', { onShutdown: false })).json.onShutdown, false);

  // restore: stage, status shows it, cancel removes it
  assert.strictEqual((await api('POST', '/api/v1/system/restore', { name: 'nope' })).status, 404);
  assert.strictEqual((await api('POST', '/api/v1/system/restore', { name })).status, 200);
  const st = await api('GET', '/api/v1/system/status');
  assert.strictEqual(st.json.staged.name, name);
  assert.ok(fs.existsSync(path.join(dir, 'restore-staged', 'READY.json')));
  assert.ok((await raw('GET', '/system')).body.includes(t('de', 'system.staged.title'))); // intended change: German default
  assert.strictEqual((await api('DELETE', '/api/v1/system/restore')).status, 200);
  assert.strictEqual((await api('GET', '/api/v1/system/status')).json.staged, null);
  assert.ok(!fs.existsSync(path.join(dir, 'restore-staged')));

  // misc
  assert.strictEqual((await api('POST', '/api/v1/system/restart')).status, 404);
  assert.strictEqual((await api('POST', '/api/v1/system/needs-reentry/dismiss')).status, 200);
  assert.strictEqual((await api('DELETE', `/api/v1/system/backups/${name}`)).status, 200);
  assert.strictEqual(backups.list().length, 1);

  // password on
  const pw = await api('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  assert.strictEqual(pw.status, 200);
  assert.strictEqual((await api('POST', '/api/v1/auth/confirm', {})).status, 200);
  assert.strictEqual((await raw('POST', '/api/v1/system/backups/upload', { headers: OCT(), body: dl.buf })).status, 401); // no session
  assert.strictEqual((await api('GET', '/api/v1/system/status')).status, 401);
  assert.strictEqual((await api('GET', '/api/v1/settings/backup/smb')).status, 401);
  assert.strictEqual((await api('PUT', '/api/v1/settings/backup/smb', smbBody)).status, 401);
  assert.strictEqual((await api('POST', '/api/v1/system/smb/test', {})).status, 401);
  const login = await raw('POST', '/login', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=longenough' });
  cookie = /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0];
  assert.strictEqual((await raw('POST', '/api/v1/system/backups/upload', { headers: OCT(), body: dl.buf })).status, 200);
  const fullMade = await api('POST', '/api/v1/system/backups', { includeSecrets: true });
  assert.strictEqual(fullMade.status, 200);
  assert.strictEqual(fullMade.json.full, true);
  assert.strictEqual((await raw('GET', `/api/v1/system/backups/${fullMade.json.name}`, { headers: J() })).status, 200);
  assert.strictEqual((await api('POST', '/api/v1/system/backups', {})).status, 200);
  assert.ok(!(await raw('GET', '/system', { headers: J() })).body.includes('id="b-secrets" disabled'));

  // F4: an uploaded unredacted archive is stored as full, so it needs the password to download
  const fullBuf = (await raw('GET', `/api/v1/system/backups/${fullMade.json.name}`, { headers: J() })).buf;
  const realIsOn = auth.isOn;
  auth.isOn = () => false;
  const upFull = await raw('POST', '/api/v1/system/backups/upload', { headers: OCT(), body: fullBuf });
  assert.strictEqual(upFull.status, 200, upFull.body);
  assert.match(JSON.parse(upFull.body).name, /^hcu-advanced-controller-upload-full-/);
  assert.strictEqual(JSON.parse(upFull.body).full, true);
  assert.strictEqual((await raw('GET', `/api/v1/system/backups/${JSON.parse(upFull.body).name}`, { headers: J() })).status, 403);
  auth.isOn = realIsOn;

  server.close();
  fs.rmSync(share, { recursive: true, force: true });
  db.close();
  console.log('system routes: all assertions passed');
})().catch((err) => { console.error(err); process.exit(1); });
