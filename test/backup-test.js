'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting, MIGRATIONS } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Users } = require('../lib/core/users');
const { Notify, sendPush } = require('../lib/core/notify');
const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
const { TimeSeriesStore } = require('../lib/history/store');
const { Backups, applyStagedRestore, rollbackRestore, smbExecFile } = require('../lib/core/backup');
const { smbClient: { FakeSmbClient } } = require('homematic-tools');

const NAMES = { config: 'advanced-controller.db', timeseries: 'timeseries.db' };
const S = {
  lockPin: '90817265', smtp: 'smtp-pass-Xk29', ntfy: 'ntfy-topic-Wp41', shelly: 'shelly-pw-Zq83', eco: 'ECOPASSKEY0123456789ABCDEF', ai: 'sk-test-AiKey-Hn58', hue: 'FAKE-HUE-KEY-0000',
  vapid: 'VAPIDSECRET-Lm62', endpoint: 'https://fcm.googleapis.com/fcm/send/ENDPOINTMARKER-Ty19',
  smb: 'smb-pw-Fake-Rv55',
  tunnel: 'eyJhIjoiVFVOTkVMVE9LRU4tUXo3NyJ9AAAAAAAAAAAAAAAA',
  hook: 'b00c0123456789abcdef0123456789ab',
  wuKey: 'fa4e0123456789abcdef0123456789ab', wuPw: 'WUSTATIONKEY-Jd47',
};
const secrets = []; // filled by seed(): includes the PIN hash and a token hash

function env(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-backup-'));
  const db = openDb(path.join(dir, NAMES.config));
  const store = new TimeSeriesStore(path.join(dir, NAMES.timeseries)).open();
  const recorder = { state: 'ok', file: store.filePath, store, flush() {}, status: () => ({ state: 'ok', bytes: 0, walBytes: 0, series: 1, lastError: null }) };
  const b = new Backups({ db, dataDir: dir, configFile: path.join(dir, NAMES.config), recorder, auth: { isOn: () => true }, calendar: { timeZone: () => 'Europe/Berlin' }, ...opts });
  const close = () => { store.close(); try { db.close(); } catch { /* closed already */ } };
  return { dir, db, store, recorder, b, close };
}

async function seed(e) {
  const { db, store } = e;
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', [{ deviceId: 'D1', channelIndex: 0, field: 'on', capability: 'switch', name: 'Lamp', unit: '', value: true, available: true }]);
  db.prepare('INSERT INTO rules (id,name,enabled,position,schema_version,json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)').run('r1', 'Rule 1', 1, 0, 1, '{"a":1}', 1, 1);
  db.prepare('INSERT INTO panels (id,name,position,draft,created_at,updated_at) VALUES (?,?,?,?,?,?)').run('p1', 'Panel 1', 0, '{"items":[]}', 1, 1);
  db.prepare('INSERT INTO variables (id,name,type,value,updated) VALUES (?,?,?,?,?)').run('v1', 'Var', 'number', '5', 1);
  const users = new Users({ db, bus });
  const u = users.save({ name: 'Anna', role: 'admin', pin: '482915' });
  users.createToken(u.id, { kind: 'session' });
  secrets.push(db.prepare('SELECT pin_hash FROM users').get().pin_hash, db.prepare('SELECT token_hash FROM user_tokens').get().token_hash);
  // external port: password hash, remembered device (token hash) and the attack log must not leave in a redacted backup
  users.setPassword(u.id, 'Fake-Pass-Word-12345');
  users.createDevice(u.id, { label: 'FAKE-DEVICE-LABEL' });
  db.prepare("INSERT INTO auth_log (ts,ip,port,event,reason) VALUES (1,'203.0.113.77',9821,'fail','bad_password')").run();
  secrets.push(db.prepare('SELECT password_hash FROM users').get().password_hash, db.prepare('SELECT token_hash FROM user_devices').get().token_hash, '203.0.113.77', 'FAKE-DEVICE-LABEL');
  db.prepare('INSERT INTO shelly_devices (id,name,host,kind,password,created_at,updated_at) VALUES (?,?,?,?,?,?,?)').run('s1', 'Shelly', '10.0.0.5', 'plug', S.shelly, 1, 1);
  db.prepare('INSERT INTO push_users (id,name,key) VALUES (?,?,?)').run('n1', 'Phone', S.ntfy);
  setSetting(db, 'shelly.hooks', { s1: { token: S.hook, hub: '192.168.0.5:8820', at: 1, error: '' }, s2: { token: S.hook, hub: '192.168.0.5:8820', at: 1, error: '', auth: true, inputs: [{ id: 0, type: 'button', mode: 'momentary' }], temps: [100] } });
  setSetting(db, 'webpush', { publicKey: 'PUBK', vapidSecret: S.vapid });
  db.prepare('INSERT INTO push_subscriptions (id,user_id,token_id,endpoint,p256dh,auth,created_at) VALUES (?,?,?,?,?,?,?)').run('ps1', 'u', 't', S.endpoint, 'k', 'a', 1);
  setSetting(db, 'hm.lockPins', { D9: S.lockPin });
  setSetting(db, 'rooms.aliases', { Kompass: '0 Flur' });
  setSetting(db, 'notify', { smtp: { host: 'mail', pass: S.smtp }, push: { serverUrl: 'https://ntfy.sh' } });
  setSetting(db, 'ecowitt', { passkey: S.eco, room: 'Garden' });
  setSetting(db, 'presence', { enabled: false, host: '192.168.178.1', port: 49000, username: 'presence-user', password: 'FAKE-FRITZ-PW-Mm31', departMin: 20, alertMin: 15 });
  setSetting(db, 'presence.groups', [{ id: 'g-1', name: 'Kinder', userIds: [u.id] }]);
  presenceUid = u.id;
  db.prepare('UPDATE users SET presence_depart_min = 30, presence_names = ? WHERE id = ?').run('["Anna-Phone"]', u.id);
  secrets.push('FAKE-FRITZ-PW-Mm31');
  setSetting(db, 'wunderground', { apiKey: S.wuKey, station: { enabled: false, stationId: 'ITEST1', pollIntervalSec: 300 }, upload: { enabled: false, stationId: 'ITEST1', stationPassword: S.wuPw, intervalSec: 300 } });
  setSetting(db, 'sigencloud', { enabled: false, username: 'fake-cloud-user-Qa51', password: 'fake-cloud-pw-Qb62', systemId: 'SYSFAKE1', intervalSec: 300 }); // user name does not match the key-name rule: explicit branch
  setSetting(db, 'ai', { enabled: false, url: 'https://example.invalid', model: 'm', apiKey: S.ai });
  setSetting(db, 'hue', { enabled: false, host: '192.168.0.2', bridgeId: 'FAKEBRIDGE', certPem: 'PEM-PUBLIC-MARKER', certSha256: 'AA:BB', apiKey: S.hue, pairedAt: 1, readSensors: true });
  // Face ID credentials (public keys): redacted like the other credential rows; the lock flags are not secret and stay
  setSetting(db, 'passkeys', [{ id: 'CRED-ID-MARKER-Ab12', userId: u.id, label: 'iPhone', publicKey: 'PUBKEY-MARKER-Cd34', alg: -7, rpId: 'home.example.test', signCount: 0, createdAt: 1, lastUsed: null }]);
  setSetting(db, 'hm.passkeyLocks', ['LOCK-FLAG-MARKER']);
  secrets.push('CRED-ID-MARKER-Ab12', 'PUBKEY-MARKER-Cd34');
  // legacy row of the removed tunnel feature: must still be redacted
  setSetting(db, 'remote', { trustedProxies: [], publicUrl: '', tunnel: { enabled: true, token: S.tunnel } });
  setSetting(db, 'tunnel', { enabled: true, hostname: 'ext.example.test', accountTag: 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1', tunnelId: '11111111-2222-4333-8444-555555555555', tunnelSecret: 'FAKE-TUNNEL-SECRET-MARKER-Zz9' }); // Cloudflare tunnel credentials
  setSetting(db, 'backup.smb', { enabled: false, host: 'nas.invalid', share: 'bk', username: 'u', password: S.smb, domain: '', remoteDir: 'ac' });
  setSetting(db, 'tls.acme', { hostname: 'home.example.com', cfApiToken: 'FAKE-CF-TOKEN-NOT-REAL', staging: true, autoRenew: false, last: null });
  setSetting(db, 'auth', { mode: 'on', hash: 'scrypt$LIVEHASH', recoveryTokenHash: 'LIVERECOV' });
  // M3: a failed ntfy delivery is logged scrubbed, so the redacted backup holds no topic key (FAKE-NTFY-KEY is the stored key's stand-in)
  db.prepare('INSERT INTO push_users (id,name,key) VALUES (?,?,?)').run('n2', 'Tablet', 'FAKE-NTFY-KEY');
  db.prepare('INSERT INTO messages (user_id,ts,kind,title,body) VALUES (?,?,?,?,?)').run('u', 1, 'message', 'T', 'FAKE-INBOX-MARKER'); // private inbox copy
  await sendPush({ store: new Notify({ db }), config: { push: { serverUrl: 'https://ntfy.invalid' } }, recipientType: 'user', recipientId: 'n2', title: 't', body: 'b', fetchImpl: async (u) => { throw new Error(`fetch failed ${u}`); } })
    .catch((err) => db.prepare('INSERT INTO rule_log (ts,rule_id,rule_name,verdict,message,detail) VALUES (?,?,?,?,?,?)').run(1, 'r1', 'Rule 1', 'error', 'Aktion fehlgeschlagen', err.message));
  secrets.push(S.smb, S.vapid, S.endpoint, S.lockPin, S.smtp, S.ntfy, S.shelly, S.eco, S.ai, S.hue, S.hook, S.tunnel, S.wuKey, S.wuPw, 'FAKE-CF-TOKEN-NOT-REAL', 'scrypt$LIVEHASH', 'LIVERECOV');
  secrets.push('fake-cloud-user-Qa51', 'fake-cloud-pw-Qb62');
  secrets.push('FAKE-TUNNEL-SECRET-MARKER-Zz9');
  // an uploaded module keeps its settings (and secrets) in the row module.<id>: the key-name rule redacts it, the host stays
  setSetting(db, 'module.demo', { host: '192.168.0.9', apiKey: 'FAKE-MODULE-SECRET-MARKER-Qq7' });
  secrets.push('FAKE-MODULE-SECRET-MARKER-Qq7');
  // tariffs and cost settings are no secrets: they stay in the redacted backup (marker is a fictitious tariff name)
  setSetting(db, 'tariffs', { buy: [{ id: 'b1', name: 'FAKE-TARIFF-MARKER', from: '2026-01-01', to: null, kind: 'fixed', ct: 12.5 }], feed: [] });
  setSetting(db, 'costs', { consumers: [], visibleTo: 'household' });
  store.ensureSeries('s1', { nowSec: 1000 });
  store.insertSamples([1, 2, 3, 4, 5].map((i) => ({ seriesKey: 's1', t: 1000 + i * 60, v: i })));
}

const rows = (db, t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all().map((r) => ({ ...r }));
const gz = (file) => zlib.gunzipSync(fs.readFileSync(file));
let presenceUid;
const stagedExists = (dir) => fs.existsSync(path.join(dir, 'restore-staged'));

// A fresh "new install" next to an existing backups dir: wipe the db files, open an empty config db.
function wipe(e) {
  e.close();
  for (const f of fs.readdirSync(e.dir)) if (f !== 'backups') fs.rmSync(path.join(e.dir, f), { recursive: true, force: true });
  const db = openDb(path.join(e.dir, NAMES.config));
  setSetting(db, 'auth', { mode: 'on', hash: 'scrypt$OTHERHASH', recoveryTokenHash: 'OTHERRECOV' }); // the live value a restore must keep
  setSetting(db, 'marker', 'previous');
  const b = new Backups({ db, dataDir: e.dir, configFile: path.join(e.dir, NAMES.config), recorder: e.recorder, auth: { isOn: () => true }, calendar: { timeZone: () => 'Europe/Berlin' } });
  return { db, b };
}

// Makes a tampered copy of a valid archive in the backups dir.
function forge(e, from, label, mutate) {
  const w = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-forge-'));
  execFileSync('tar', ['-xzf', path.join(e.dir, 'backups', from), '-C', w]);
  mutate(w);
  const name = `hcu-advanced-controller-upload-2026-01-0${label}_00-00-00.tar.gz`;
  execFileSync('tar', ['-czf', path.join(e.dir, 'backups', name), '-C', w, ...fs.readdirSync(w)]);
  fs.rmSync(w, { recursive: true, force: true });
  return name;
}

(async () => {
  const e = env();
  await seed(e);
  fs.mkdirSync(path.join(e.dir, 'tls')); // the HTTPS key lives outside the backup allow-list: it must never be archived
  fs.writeFileSync(path.join(e.dir, 'tls', 'user-key.pem'), '-----BEGIN PRIVATE KEY----- fake\n');
  const before = { entities: rows(e.db, 'entities'), rules: rows(e.db, 'rules'), panels: rows(e.db, 'panels'), variables: rows(e.db, 'variables') };
  const samples = e.store.db.prepare('SELECT COUNT(*) AS n FROM sample_raw').get().n;
  assert.strictEqual(samples, 5);

  const full = await e.b.create({ kind: 'manual', includeHistory: true, includeSecrets: true });
  const red = await e.b.create({ kind: 'manual', includeHistory: true });
  assert.ok(full.full && !red.full);
  assert.deepStrictEqual(e.b.list().map((x) => x.name).sort(), [full.name, red.name].sort());
  assert.strictEqual(getSetting(e.db, 'system.lastBackup').ok, true);
  const bdir = path.join(e.dir, 'backups');

  // 2 redaction proof (and that the search works: the full backup must contain them)
  const redRaw = gz(path.join(bdir, red.name));
  const fullRaw = gz(path.join(bdir, full.name));
  for (const s of secrets) {
    assert.ok(fullRaw.includes(s), `full backup must contain ${s}`);
    assert.ok(!redRaw.includes(s), `redacted backup leaks ${s}`);
  }

  for (const raw of [fullRaw, redRaw]) assert.ok(!raw.includes('BEGIN PRIVATE KEY----- fake') && !raw.includes('tls/user-key.pem'), 'tls key is never in a backup');
  assert.ok(fullRaw.includes('FAKE-NTFY-KEY') && !redRaw.includes('FAKE-NTFY-KEY'), 'failed ntfy delivery row / key stay out of the redacted backup');
  assert.ok(fullRaw.includes('FAKE-TARIFF-MARKER') && redRaw.includes('FAKE-TARIFF-MARKER'), 'tariffs survive the redaction (no key matches the secret rule)');
  assert.ok(fullRaw.includes('FAKE-INBOX-MARKER') && !redRaw.includes('FAKE-INBOX-MARKER'), 'inbox messages: full backup keeps them, redacted drops them');
  // 1 round trip with the full backup
  const w1 = wipe(e);
  await w1.b.stageRestore(full.name, { restoreHistory: true });
  assert.ok(w1.b.staged());
  w1.db.close();
  const applied = applyStagedRestore({ dataDir: e.dir, names: NAMES });
  assert.deepStrictEqual(applied.applied.sort(), ['advanced-controller.db', 'timeseries.db']);
  const db1 = openDb(path.join(e.dir, NAMES.config));
  for (const t of Object.keys(before)) assert.deepStrictEqual(rows(db1, t), before[t], t);
  const ts1 = new TimeSeriesStore(path.join(e.dir, NAMES.timeseries)).open();
  assert.strictEqual(ts1.db.prepare('SELECT COUNT(*) AS n FROM sample_raw').get().n, samples);
  assert.deepStrictEqual(getSetting(db1, 'system.needsReentry'), []);
  assert.strictEqual(getSetting(db1, 'auth').hash, 'scrypt$LIVEHASH'); // a full backup brings its own password
  assert.ok(!stagedExists(e.dir));
  ts1.close(); db1.close();

  // 3 redacted restore keeps working, keeps the live auth
  const w3 = wipe(e);
  const insp = await w3.b.inspect(red.name);
  assert.deepStrictEqual(insp.counts, { entities: 1, rules: 1, panels: 1, users: 1 });
  assert.strictEqual(insp.manifest.redacted, true);
  await w3.b.stageRestore(red.name, { restoreHistory: false });
  w3.db.close();
  fs.rmSync(path.join(e.dir, NAMES.timeseries), { force: true });
  const ap3 = applyStagedRestore({ dataDir: e.dir, names: NAMES });
  assert.deepStrictEqual(ap3.applied, [NAMES.config]); // history not restored
  const db3 = openDb(path.join(e.dir, NAMES.config));
  assert.deepStrictEqual(getSetting(db3, 'auth'), { mode: 'on', hash: 'scrypt$OTHERHASH', recoveryTokenHash: 'OTHERRECOV' });
  assert.strictEqual(new Notify({ db: db3 }).settings().smtp.pass, '');
  assert.strictEqual(new Notify({ db: db3 }).settings().smtp.host, 'mail');
  const shelly = new ShellyConnector({ db: db3, publish() {} });
  assert.strictEqual(shelly.list()[0].hasPassword, false);
  assert.strictEqual(new Users({ db: db3, bus: new EventEmitter() }).list()[0].hasPin, false);
  assert.strictEqual(db3.prepare('SELECT COUNT(*) AS n FROM user_tokens').get().n, 0);
  assert.deepStrictEqual(getSetting(db3, 'hm.lockPins'), {});
  assert.strictEqual(getSetting(db3, 'ecowitt').room, 'Garden');
  assert.deepStrictEqual(getSetting(db3, 'rooms.aliases'), { Kompass: '0 Flur' }, 'room names are not secrets');
  const paths = getSetting(db3, 'system.needsReentry').map((f) => f.path).sort();
  assert.deepStrictEqual(paths, insp.manifest.redactedFields.map((f) => f.path).sort());
  assert.ok(paths.includes('settings.passkeys'), 'passkeys row is reported as redacted');
  assert.ok(paths.includes('settings.tunnel.tunnelSecret'), 'the tunnel secret is reported as redacted (needs re-entry)');
  assert.strictEqual(getSetting(db3, 'tunnel').tunnelSecret, '', 'the restored tunnel secret is blank');
  assert.ok(paths.includes('settings.module.demo.apiKey'), 'an uploaded module secret is reported as redacted');
  assert.deepStrictEqual(getSetting(db3, 'module.demo'), { host: '192.168.0.9', apiKey: '' }, 'module secret blank, host kept');
  for (const p of ['settings.hm.lockPins', 'settings.notify.smtp.pass', 'settings.auth', 'settings.ecowitt.passkey', 'settings.wunderground.apiKey', 'settings.wunderground.upload.stationPassword', 'settings.remote.tunnel.token', 'settings.backup.smb.password', 'settings.presence.password', 'shelly_devices.password', 'users.pin_hash', 'user_tokens', 'push_users.key', 'settings.webpush.vapidSecret', 'push_subscriptions', 'settings.tls.acme.cfApiToken', 'settings.hue.apiKey']) assert.ok(paths.includes(p), p);
  for (const p of ['settings.sigencloud.password', 'settings.sigencloud.username']) assert.ok(paths.includes(p), p);
  assert.deepStrictEqual(getSetting(db3, 'sigencloud'), { enabled: false, username: '', password: '', systemId: 'SYSFAKE1', intervalSec: 300 }, 'cloud credentials blank, the rest kept');
  assert.strictEqual(getSetting(db3, 'hue').apiKey, '');
  assert.strictEqual(getSetting(db3, 'presence').alertMin, 15);
  assert.strictEqual(getSetting(db3, 'presence').password, '', 'the Fritzbox password stays blank');
  assert.deepStrictEqual(getSetting(db3, 'presence.groups'), [{ id: 'g-1', name: 'Kinder', userIds: [presenceUid] }]);
  assert.strictEqual(new Users({ db: db3, bus: new EventEmitter() }).presenceDepartMin(presenceUid), 30);
  assert.deepStrictEqual(new Users({ db: db3, bus: new EventEmitter() }).presenceNames(presenceUid), ['Anna-Phone']);
  assert.ok(paths.includes('settings.shelly.hooks.s1.token'), 'the webhook token is redacted');
  assert.deepStrictEqual(getSetting(db3, 'shelly.hooks').s1, { token: '', hub: '192.168.0.5:8820', at: 1, error: '' });
  assert.deepStrictEqual(getSetting(db3, 'shelly.hooks').s2, { token: '', hub: '192.168.0.5:8820', at: 1, error: '', auth: true, inputs: [{ id: 0, type: 'button', mode: 'momentary' }], temps: [100] }, 'inputs and sensors survive, only the token is emptied');
  assert.strictEqual(getSetting(db3, 'hue').certPem, 'PEM-PUBLIC-MARKER'); // the pinned certificate is public and stays
  assert.strictEqual(getSetting(db3, 'webpush').publicKey, 'PUBK'); // the public half stays
  assert.strictEqual(db3.prepare('SELECT COUNT(*) AS n FROM push_subscriptions').get().n, 0);
  assert.strictEqual(db3.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
  assert.ok(!paths.some((p) => /messages/.test(p)), 'messages are dropped silently, not a redacted field');
  assert.strictEqual(getSetting(db3, 'system.restoredFrom').name, red.name);
  db3.close();

  // 3b redacted restore re-reads the live auth when applied (a password change between staging and restart survives)
  for (const [stageHash, newHash] of [['scrypt$FAKE-NEWHASH', null], ['scrypt$OTHERHASH', 'scrypt$FAKE-THIRDHASH']]) {
    const wb = wipe(e);
    const stagedAuth = newHash === null ? { mode: 'off', hash: null, recoveryTokenHash: null } : { mode: 'on', hash: stageHash, recoveryTokenHash: 'OTHERRECOV' };
    setSetting(wb.db, 'auth', stagedAuth);
    await wb.b.stageRestore(red.name);
    const changed = newHash === null ? { mode: 'on', hash: 'scrypt$FAKE-NEWHASH', recoveryTokenHash: 'FAKE-NEWRECOV' } : { mode: 'on', hash: newHash, recoveryTokenHash: 'OTHERRECOV' };
    setSetting(wb.db, 'auth', changed);
    wb.db.close();
    applyStagedRestore({ dataDir: e.dir, names: NAMES });
    const dbb = openDb(path.join(e.dir, NAMES.config));
    assert.deepStrictEqual(getSetting(dbb, 'auth'), changed);
    dbb.close();
  }

  // 4 corrupt input rejected, nothing staged
  const w4 = wipe(e);
  const put = (n, data) => { fs.writeFileSync(path.join(bdir, n), data); return n; };
  const good = fs.readFileSync(path.join(bdir, red.name));
  const bad = {
    random: put('hcu-advanced-controller-upload-2026-01-01_00-00-00.tar.gz', require('node:crypto').randomBytes(4000)),
    truncated: put('hcu-advanced-controller-upload-2026-01-02_00-00-00.tar.gz', good.subarray(0, good.length >> 1)),
    extra: forge(e, red.name, '3', (w) => fs.writeFileSync(path.join(w, 'evil.txt'), 'x')),
    symlink: forge(e, red.name, '4', (w) => { fs.rmSync(path.join(w, 'config.db')); fs.symlinkSync('/etc/hosts', path.join(w, 'config.db')); }),
    sha: forge(e, red.name, '5', (w) => { const m = JSON.parse(fs.readFileSync(path.join(w, 'manifest.json'))); m.files['config.db'].sha256 = '0'.repeat(64); fs.writeFileSync(path.join(w, 'manifest.json'), JSON.stringify(m)); }),
  };
  for (const [k, n] of Object.entries(bad)) {
    await assert.rejects(w4.b.stageRestore(n), (err) => err.message.length > 5 && err.status === 400, k);
    assert.ok(!stagedExists(e.dir), k);
  }
  await assert.rejects(w4.b.stageRestore(bad.extra), /unexpected entry/);
  await assert.rejects(w4.b.stageRestore(bad.symlink), /not a regular file/);
  await assert.rejects(w4.b.stageRestore(bad.sha), /checksum/);

  // 5 newer schema rejected (valid manifest, so only the version check can fire)
  const newer = forge(e, red.name, '6', (w) => {
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(path.join(w, 'config.db'));
    d.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    d.close();
    const m = JSON.parse(fs.readFileSync(path.join(w, 'manifest.json')));
    const buf = fs.readFileSync(path.join(w, 'config.db'));
    m.files['config.db'] = { bytes: buf.length, sha256: require('node:crypto').createHash('sha256').update(buf).digest('hex') };
    fs.writeFileSync(path.join(w, 'manifest.json'), JSON.stringify(m));
  });
  await assert.rejects(w4.b.stageRestore(newer), /newer version/);
  assert.ok(!stagedExists(e.dir));

  // F13c: decompression bomb and disk space are checked before anything is unpacked
  const bomb = put('hcu-advanced-controller-upload-2026-01-09_00-00-00.tar.gz', zlib.gzipSync(Buffer.alloc(3 * 1024 * 1024)));
  process.env.BACKUP_MAX_UNCOMPRESSED_MB = '1';
  await assert.rejects(w4.b.stageRestore(bomb), (err) => err.status === 413 && /too large/.test(err.message));
  process.env.BACKUP_MAX_UNCOMPRESSED_MB = '0.01';
  await assert.rejects(w4.b.stageRestore(red.name), (err) => err.status === 413, 'a real backup over the cap');
  assert.ok(!stagedExists(e.dir));
  assert.deepStrictEqual(fs.readdirSync(bdir).filter((n) => n.startsWith('.work-')), [], 'nothing was unpacked');
  delete process.env.BACKUP_MAX_UNCOMPRESSED_MB;
  const realStatfs = fs.statfsSync;
  fs.statfsSync = () => ({ bavail: 1, bsize: 1024 });
  try { await assert.rejects(w4.b.stageRestore(red.name), (err) => err.status === 507); } finally { fs.statfsSync = realStatfs; }
  assert.ok(!stagedExists(e.dir));
  await w4.b.stageRestore(red.name); // both limits are fine again
  w4.b.cancelStaged();

  // 6 crash safety: a failing tar leaves the earlier backup untouched and no partial in the list
  const prev = fs.readFileSync(path.join(bdir, red.name));
  const listBefore = w4.b.list().length;
  const failing = new Backups({ db: w4.db, dataDir: e.dir, configFile: path.join(e.dir, NAMES.config), recorder: e.recorder, auth: { isOn: () => true }, calendar: { timeZone: () => 'Europe/Berlin' },
    tar: async (args) => { fs.writeFileSync(args[1], 'half an archive'); throw new Error('tar died'); } });
  await assert.rejects(failing.create({ kind: 'manual' }), /tar died/);
  assert.deepStrictEqual(fs.readFileSync(path.join(bdir, red.name)), prev);
  assert.strictEqual(failing.list().length, listBefore);
  assert.strictEqual(getSetting(w4.db, 'system.lastBackup').ok, false);
  fs.writeFileSync(path.join(bdir, 'hcu-advanced-controller-manual-2026-02-02_00-00-00.tar.gz.partial'), 'x');
  fs.mkdirSync(path.join(bdir, '.work-1'));
  fs.writeFileSync(path.join(bdir, '.upload-1'), 'x');
  assert.strictEqual(failing.list().length, listBefore);
  failing.cleanupPartials();
  assert.deepStrictEqual(fs.readdirSync(bdir).filter((n) => n.startsWith('.') || n.endsWith('.partial')), []);

  // crash between the two renames of the boot apply, then the next boot completes it
  await w4.b.stageRestore(full.name, { restoreHistory: false });
  w4.db.close();
  const liveBytes = fs.readFileSync(path.join(e.dir, NAMES.config));
  assert.throws(() => applyStagedRestore({ dataDir: e.dir, names: NAMES, onStep: () => { throw new Error('power cut'); } }), /power cut/);
  assert.ok(!fs.existsSync(path.join(e.dir, NAMES.config))); // live moved away, staged not yet in place
  const done = applyStagedRestore({ dataDir: e.dir, names: NAMES });
  assert.deepStrictEqual(done.applied, [NAMES.config]);
  assert.ok(!stagedExists(e.dir));
  const db6 = openDb(path.join(e.dir, NAMES.config));
  assert.deepStrictEqual(rows(db6, 'rules'), before.rules);
  db6.close();
  assert.strictEqual(applyStagedRestore({ dataDir: e.dir, names: NAMES }), null); // idempotent
  rollbackRestore(done);
  assert.deepStrictEqual(fs.readFileSync(path.join(e.dir, NAMES.config)), liveBytes);
  const db6b = openDb(path.join(e.dir, NAMES.config));
  assert.strictEqual(getSetting(db6b, 'marker'), 'previous');
  db6b.close();

  // 7 rotation: only old -auto- files go
  const e7 = env();
  e7.b.now = () => Date.parse('2026-03-10T12:00:00Z');
  const b7 = path.join(e7.dir, 'backups');
  fs.mkdirSync(b7);
  const old = ['auto', 'auto-full', 'manual', 'upload'].map((k) => `hcu-advanced-controller-${k}-2020-01-01_00-00-00.tar.gz`);
  const recent = 'hcu-advanced-controller-auto-2026-03-05_03-15-00.tar.gz';
  for (const n of [...old, recent, 'notes.txt']) fs.writeFileSync(path.join(b7, n), 'x');
  const made = await e7.b.create({ kind: 'auto' });
  const left = fs.readdirSync(b7).sort();
  assert.deepStrictEqual(left, [old[2], old[3], 'notes.txt', recent, made.name].sort());
  e7.close();

  // scheduler: once per day at the configured time in the home time zone (Berlin = UTC+1 in March)
  const e8 = env();
  const clock = { t: Date.parse('2026-03-10T02:14:00Z') }; // 03:14 Berlin
  e8.b.now = () => clock.t;
  const autos = () => e8.b.list().filter((x) => x.kind === 'auto').length;
  assert.strictEqual(e8.b.nextRun(), '2026-03-10 03:15');
  await e8.b.tick();
  assert.strictEqual(autos(), 0);
  clock.t = Date.parse('2026-03-10T03:15:00Z'); // 04:15 Berlin: not the time
  await e8.b.tick();
  assert.strictEqual(autos(), 0);
  clock.t = Date.parse('2026-03-10T02:15:00Z');
  await e8.b.tick();
  assert.strictEqual(autos(), 1);
  clock.t += 60000;
  await e8.b.tick();
  assert.strictEqual(autos(), 1); // once per day
  assert.strictEqual(e8.b.nextRun(), '2026-03-11 03:15');
  clock.t = Date.parse('2026-03-11T02:15:30Z');
  await e8.b.tick();
  assert.strictEqual(autos(), 2);
  e8.b.setSettings({ enabled: false });
  clock.t = Date.parse('2026-03-12T02:15:00Z');
  await e8.b.tick();
  assert.strictEqual(autos(), 2);
  assert.throws(() => e8.b.setSettings({ at: '25:00' }), /HH:MM/);
  assert.throws(() => e8.b.setSettings({ retentionDays: 0 }), /retentionDays/);
  // a full backup needs the password; in-memory db refuses
  e8.b.auth = { isOn: () => false };
  await assert.rejects(e8.b.create({ includeSecrets: true }), (err) => err.status === 403);
  // F9: password off + includeSecrets stored -> the scheduled backup still runs, redacted, with a note
  e8.b.setSettings({ enabled: true, includeSecrets: true });
  clock.t = Date.parse('2026-03-13T02:15:00Z');
  const nAuto = autos();
  await e8.b.tick();
  assert.strictEqual(autos(), nAuto + 1);
  const lb = e8.b.summary().lastBackup;
  assert.strictEqual(lb.ok, true);
  assert.match(lb.note, /secrets not included/);
  assert.ok(e8.b.list().filter((x) => x.kind === 'auto').every((x) => !x.full));
  e8.b.isDbOk = () => false;
  await assert.rejects(e8.b.create({}), /database unavailable/);
  // a failed scheduled backup raises the alert hook once (no error text is needed by the hook)
  let failed = 0;
  e8.b.onFail = () => { failed += 1; };
  clock.t = Date.parse('2026-03-14T02:15:00Z');
  await e8.b.tick();
  assert.strictEqual(failed, 1);
  e8.close();

  // SMB copy (FakeSmbClient: the "share" is a temp dir; nothing touches a network)
  const share = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-share-'));
  const configs = [];
  class RecSmb extends FakeSmbClient { async connect(c) { configs.push({ ...c }); if (RecSmb.fail) throw new Error(`smbclient command failed (NT_STATUS_LOGON_FAILURE): ls with ${c.password}`); } }
  let alerts = 0;
  const e9 = env({ smbFactory: () => new RecSmb(share), onFail: () => { alerts += 1; } });
  e9.db.prepare("INSERT INTO users (id,name,role,created_at,updated_at) VALUES ('u1','Anna','user',1,1)").run(); // an install without any configuration copies nothing to the share
  const sg = { enabled: true, host: 'nas.local', share: 'Backups', username: 'anna', password: 'smb-pw-Fake-Qq11', domain: 'HOME', remoteDir: 'hcu/ac' };
  const code = (fn) => { try { fn(); } catch (err) { return `${err.status}:${err.code}`; } return 'no error'; };
  assert.deepStrictEqual(e9.b.smbView(), { enabled: false, host: '', share: '', username: '', password: '', domain: '', remoteDir: '', onShutdown: false, hasPassword: false });
  for (const [k, v] of [['host', '-bad'], ['host', 'a b'], ['host', 'a/b'], ['share', '-x'], ['share', 'a/b'], ['share', 'a;b'], ['username', 'a%b'], ['username', '-u'], ['domain', 'a b'], ['remoteDir', 'a;b'], ['remoteDir', '../x']]) {
    assert.strictEqual(code(() => e9.b.setSmb({ ...sg, [k]: v })), '400:smb.invalid', `${k}=${v}`);
  }
  assert.strictEqual(code(() => e9.b.setSmb({ ...sg, host: '' })), '400:smb.incomplete');
  assert.strictEqual(code(() => e9.b.setSmb({ ...sg, remoteDir: '' })), '400:smb.incomplete');
  assert.strictEqual(getSetting(e9.db, 'backup.smb', null), null); // nothing stored by the refused calls
  const v = e9.b.setSmb(sg);
  assert.strictEqual(v.password, '');
  assert.strictEqual(v.hasPassword, true);
  assert.ok(!JSON.stringify(e9.b.summary()).includes(sg.password) && !JSON.stringify(e9.b.status()).includes(sg.password));
  assert.strictEqual(e9.b.setSmb({ share: 'Other' }).hasPassword, true); // blank keeps the password
  assert.strictEqual(e9.b.smbSettings().password, sg.password);
  assert.strictEqual(code(() => e9.b.setSmb({ host: 'other.local' })), '400:smb.reentry'); // deny: host change, blank password
  assert.strictEqual(e9.b.smbSettings().host, 'nas.local');
  assert.strictEqual(e9.b.setSmb({ host: 'other.local', password: 'smb-pw-Fake-New1' }).hasPassword, true);
  assert.strictEqual(e9.b.setSmb({ host: 'nas.local', password: sg.password }).hasPassword, true);
  assert.strictEqual(e9.b.setSmb({ clearPassword: true }).hasPassword, false);
  assert.strictEqual(e9.b.setSmb({ password: sg.password }).hasPassword, true);

  // testSmb: stored password only for an unchanged host
  assert.deepStrictEqual(await e9.b.testSmb({}), { ok: true, fileCount: 0 });
  assert.strictEqual(configs.pop().password, sg.password);
  assert.strictEqual((await e9.b.testSmb({ host: 'elsewhere.local' })).ok, true);
  assert.strictEqual(configs.pop().password, '');
  assert.strictEqual((await e9.b.testSmb({ host: 'elsewhere.local', password: 'typed' })).ok, true);
  assert.strictEqual(configs.pop().password, 'typed');
  assert.deepStrictEqual(fs.readdirSync(path.join(share, 'hcu/ac')), []); // probe file removed
  const slow = e9.b.testSmb({});
  await assert.rejects(e9.b.testSmb({}), (err) => err.status === 409);
  await slow;

  // manual backup is uploaded; -full- and secrets-including ones are not; rotation only touches own auto files
  const rdir = path.join(share, 'hcu/ac');
  e9.b.now = () => Date.parse('2026-03-10T12:00:00Z');
  for (const n of ['hcu-advanced-rules-2020-01-01.tar.gz', 'hcu-advanced-controller-manual-2020-01-01_00-00-00.tar.gz', 'hcu-advanced-controller-auto-2020-01-01_00-00-00.tar.gz', 'hcu-advanced-controller-auto-2026-03-09_03-15-00.tar.gz']) fs.writeFileSync(path.join(rdir, n), 'x');
  const m9 = await e9.b.create({ kind: 'manual' });
  await e9.b.smbPending;
  assert.deepStrictEqual(fs.readdirSync(rdir).sort(), ['hcu-advanced-controller-auto-2026-03-09_03-15-00.tar.gz', 'hcu-advanced-controller-manual-2020-01-01_00-00-00.tar.gz', 'hcu-advanced-rules-2020-01-01.tar.gz', m9.name].sort());
  assert.deepStrictEqual(fs.readFileSync(path.join(rdir, m9.name)), fs.readFileSync(path.join(e9.dir, 'backups', m9.name)));
  const ls = getSetting(e9.db, 'system.lastSmb');
  assert.strictEqual(ls.ok, true);
  assert.strictEqual(ls.name, m9.name);
  const f9 = await e9.b.create({ kind: 'manual', includeSecrets: true });
  await e9.b.smbPending;
  assert.ok(f9.full && !fs.existsSync(path.join(rdir, f9.name)), 'a backup with secrets never goes to the share');
  e9.b.setSmb({ enabled: false });
  const n9 = fs.readdirSync(rdir).length;
  await e9.b.create({ kind: 'manual' });
  assert.strictEqual(fs.readdirSync(rdir).length, n9, 'disabled: no copy');
  e9.b.setSmb({ enabled: true });

  // failed upload: lastSmb + exactly one alert, and the password is in no text
  RecSmb.fail = true;
  const clock9 = { t: Date.parse('2026-03-11T02:15:00Z') };
  e9.b.now = () => clock9.t;
  e9.b.setSettings({ enabled: true });
  await e9.b.tick();
  assert.strictEqual(alerts, 1);
  const bad9 = getSetting(e9.db, 'system.lastSmb');
  assert.strictEqual(bad9.ok, false);
  assert.strictEqual(bad9.code, 'smb.auth');
  assert.ok(bad9.error.length <= 200);
  assert.deepStrictEqual(e9.b.summary().smb.last, bad9);
  const tf = await e9.b.testSmb({});
  assert.deepStrictEqual([tf.ok, tf.code], [false, 'smb.auth']);
  assert.ok(!JSON.stringify([bad9, tf, e9.b.status()]).includes(sg.password), 'password in an error text');
  RecSmb.fail = false;

  // smbExecFile: a longer child timeout only for put
  const seen = [];
  const ex = smbExecFile((cmd, args, opts) => seen.push(opts.timeout));
  ex('smbclient', ['//h/s', '-c', 'cd "d"; put "/tmp/a" "a"'], { timeout: 30000 }, () => {});
  ex('smbclient', ['//h/s', '-c', 'cd "d"; ls'], { timeout: 30000 }, () => {});
  ex('smbclient', ['//h/s', '-c', 'del "output.tar"'], { timeout: 30000 }, () => {});
  assert.deepStrictEqual(seen, [900000, 30000, 30000]);
  // M4: an `ls` line of 20 000 spaces never reaches homematic-tools' regex
  {
    const t0 = Date.now();
    const ls = `  a.tar.gz   A  5  Sat Aug  1 02:00:03 2026\n${' '.repeat(20000)}x\n`;
    const out = [];
    smbExecFile((c, a, o, cb) => cb(null, ls, ''))('smbclient', ['-c', 'ls'], {}, (err, so) => out.push(so));
    smbExecFile((c, a, o, cb) => cb(null, 'x'.repeat(300000), ''))('smbclient', ['-c', 'ls'], {}, (err, so) => out.push(so));
    const names = new (require('homematic-tools').smbClient.SmbClient)({ execFileFn: smbExecFile((c, a, o, cb) => cb(null, ls, '')) });
    await names.connect({ host: 'h', share: 's', username: 'u' });
    const listed = await names.listFiles('/d').catch((er) => er);
    assert.ok(Date.now() - t0 < 200, 'guard is fast');
    assert.ok(!out[0].includes('   '.repeat(100)) && out[0].includes('a.tar.gz'));
    assert.ok(/NT_STATUS/.test(out[1]) && out[1].length < 100);
    assert.deepStrictEqual(listed, ['a.tar.gz']);
  }
  e9.close();
  fs.rmSync(share, { recursive: true, force: true });
  e.close();
  console.log('backup: all assertions passed');
})().catch((err) => { console.error(err); process.exit(1); });
