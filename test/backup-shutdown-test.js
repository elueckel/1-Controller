'use strict';
// Configuration copy on shutdown and after changes (opt-in). FakeSmbClient on a temp dir and a fake smbclient script: no network.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Backups, smbExecFile, SHUTDOWN_LIMIT_MS } = require('../lib/core/backup');
const { smbClient: { FakeSmbClient, SmbClient } } = require('homematic-tools');

const PW = 'smb-pw-Fake-Sd77';
const SMB = { enabled: true, host: 'nas.invalid', share: 'bk', username: 'u', password: PW, domain: '', remoteDir: 'ac', onShutdown: true };
const tmps = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-shutdown-')); tmps.push(d); return d; };
const addUser = (db) => db.prepare("INSERT INTO users (id,name,role,created_at,updated_at) VALUES ('u1','Anna','user',1,1)").run();
const MIN = 60000;

function env({ config = true, smb = SMB, ...opts } = {}) {
  const dir = tmp();
  const share = tmp();
  fs.mkdirSync(path.join(share, 'ac'));
  const file = path.join(dir, 'advanced-controller.db');
  const db = openDb(file);
  if (config) addUser(db);
  if (smb) setSetting(db, 'backup.smb', smb);
  const made = [];
  const logs = [];
  const clock = { t: Date.parse('2026-03-10T12:00:00Z') };
  const recorder = { state: 'off', file: path.join(dir, 'timeseries.db'), store: null, flush() {}, status: () => ({ state: 'off' }) };
  const b = new Backups({ db, dataDir: dir, configFile: file, recorder, auth: { isOn: () => true }, calendar: { timeZone: () => 'Europe/Berlin' }, now: () => clock.t, log: (...a) => logs.push(a), smbFactory: (o) => { made.push(o); return new FakeSmbClient(share); }, ...opts });
  const onShare = () => fs.readdirSync(path.join(share, 'ac')).sort();
  return { dir, share, db, b, made, logs, clock, onShare };
}
const run = (e, ms = SHUTDOWN_LIMIT_MS) => e.b.shutdownBackup({ deadline: Date.now() + ms });

(async () => {
  // default off: no promise, no factory call, no file (the exit stays immediate)
  const off = env({ smb: null });
  assert.strictEqual(off.b.smbView().onShutdown, false);
  assert.strictEqual(run(off), null);
  setSetting(off.db, 'backup.smb', { ...SMB, onShutdown: false });
  assert.strictEqual(run(off), null);
  setSetting(off.db, 'backup.smb', { ...SMB, enabled: false });
  assert.strictEqual(run(off), null);
  assert.deepStrictEqual([off.made.length, off.b.list().length], [0, 0]);
  // deny: not a boolean
  assert.throws(() => off.b.setSmb({ onShutdown: 'yes' }), (err) => err.status === 400 && err.code === 'smb.invalid');

  // on: redacted copy on the share, never -full-, no lastBackup / lastSmb
  const on = env();
  on.b.setSettings({ includeSecrets: true, includeHistory: true });
  const res = await run(on);
  assert.strictEqual(res.state, 'ok');
  assert.ok(Number.isInteger(res.durationMs));
  assert.deepStrictEqual(on.onShare(), [res.name]);
  assert.match(res.name, /^hcu-advanced-controller-shutdown-\d{4}/);
  const { manifest } = await on.b.inspect(res.name);
  assert.strictEqual(manifest.redacted, true);
  assert.ok(!require('node:zlib').gunzipSync(fs.readFileSync(path.join(on.share, 'ac', res.name))).includes(PW), 'no SMB password on the share');
  assert.strictEqual(getSetting(on.db, 'system.lastBackup', null), null);
  assert.strictEqual(getSetting(on.db, 'system.lastSmb', null), null);
  assert.deepStrictEqual(getSetting(on.db, 'system.lastShutdownBackup'), res);
  assert.deepStrictEqual(on.b.status().shutdown, res);
  assert.ok(on.made[0].deadline > 0 && on.logs.some((l) => l[2] && l[2].code === 'backup.shutdown.ok'));
  // a restore does not bring back the 'running' marker that the snapshot contains
  await on.b.stageRestore(res.name);
  const staged = openDb(path.join(on.dir, 'restore-staged', 'config.db'));
  assert.strictEqual(getSetting(staged, 'system.lastShutdownBackup', null), null);
  staged.close();

  // fresh / wiped install: nothing is written, nothing is rotated, whatever the trigger
  const empty = env({ config: false });
  const good = [];
  for (let i = 10; i < 20; i++) good.push(`hcu-advanced-controller-change-2020-01-${i}_00-00-00.tar.gz`);
  for (let i = 10; i < 13; i++) good.push(`hcu-advanced-controller-auto-2020-01-${i}_00-00-00.tar.gz`);
  for (const n of good) fs.writeFileSync(path.join(empty.share, 'ac', n), 'good');
  const sk = await run(empty);
  assert.deepStrictEqual([sk.state, sk.reason], ['skipped', 'empty']);
  empty.b.touched();
  empty.clock.t += 10 * MIN;
  await empty.b.tick();
  await empty.b.create({ kind: 'manual' });
  empty.clock.t = Date.parse('2026-03-11T02:15:00Z');
  await empty.b.tick(); // nightly auto
  assert.ok(empty.b.list().some((x) => x.kind === 'auto'), 'the local nightly backup still runs');
  assert.strictEqual(empty.made.length, 0);
  assert.deepStrictEqual(empty.onShare(), good.sort());

  // skipped: database unavailable, another backup running
  const nodb = env({ isDbOk: () => false });
  assert.strictEqual((await run(nodb)).reason, 'db');
  const busy = env();
  busy.b.busy = true;
  assert.strictEqual((await run(busy)).reason, 'busy');
  assert.deepStrictEqual([...nodb.onShare(), ...busy.onShare()], []);

  // a failing share: state and code, no alert row
  class Denied extends FakeSmbClient { async putFile() { throw new Error('NT_STATUS_LOGON_FAILURE'); } }
  const bad = env({ smbFactory: () => new Denied(tmp()) });
  const f = await run(bad);
  assert.deepStrictEqual([f.state, f.code], ['failed', 'smb.auth']);
  assert.strictEqual(getSetting(bad.db, 'system.lastSmb', null), null);

  // time limit: a hanging upload never holds up the exit
  class Hang extends FakeSmbClient { putFile() { return new Promise(() => {}); } }
  const slow = env({ smbFactory: () => new Hang(tmp()) });
  const t0 = Date.now();
  const to = await run(slow, 1000);
  assert.strictEqual(to.state, 'timeout');
  assert.ok(Date.now() - t0 < 2000);
  // every smbclient child (put included) gets at most the remaining time
  const timeouts = [];
  const cl = new SmbClient({ execFileFn: smbExecFile((c, a, o, cb) => { timeouts.push(o.timeout); cb(null, '', ''); }, Date.now() + 5000) });
  await cl.connect({ host: 'h', share: 's', username: 'u' });
  await cl.putFile('d/a', '/tmp/a');
  await cl.listFiles('d');
  assert.ok(timeouts.length === 2 && timeouts.every((x) => x >= 1 && x <= 5000), String(timeouts));

  // killed in the middle: 'running' becomes 'aborted' at the next start and the change push catches up
  const ab = env();
  setSetting(ab.db, 'system.lastShutdownBackup', { at: 1, state: 'running' });
  ab.b.start();
  ab.b.stop();
  assert.strictEqual(getSetting(ab.db, 'system.lastShutdownBackup').state, 'aborted');
  assert.strictEqual(ab.b.dirtyAt, ab.clock.t);
  ab.b.setSettings({ enabled: false }); // the nightly switch does not stop the change push
  ab.clock.t += 5 * MIN - 1;
  await ab.b.tick();
  assert.deepStrictEqual(ab.onShare(), [], 'not before the quiet time');
  ab.clock.t += 1;
  await ab.b.tick();
  assert.strictEqual(ab.onShare().length, 1);
  assert.match(ab.onShare()[0], /-change-/);
  assert.strictEqual(getSetting(ab.db, 'system.lastSmb').ok, true);
  ab.clock.t += 60 * MIN;
  await ab.b.tick();
  assert.strictEqual(ab.onShare().length, 1, 'no push without a new change');
  ab.b.setSmb({ onShutdown: false });
  ab.b.touched();
  ab.clock.t += 10 * MIN;
  await ab.b.tick();
  assert.strictEqual(ab.onShare().length, 1, 'switched off: no push');

  // rotation: the newest 10 configuration files by time (not by kind); auto and foreign files stay
  const rot = env();
  const old = [];
  for (let i = 10; i < 22; i++) old.push(`hcu-advanced-controller-${i % 2 ? 'shutdown' : 'change'}-2026-01-${i}_00-00-00.tar.gz`);
  const keep = [10, 11, 12].map((i) => `hcu-advanced-controller-auto-2020-01-${i}_00-00-00.tar.gz`).concat('hcu-advanced-rules-2020-01-01.tar.gz');
  fs.mkdirSync(path.join(rot.dir, 'backups'));
  for (const n of [...old, ...keep]) fs.writeFileSync(path.join(rot.share, 'ac', n), 'x');
  for (const n of old) fs.writeFileSync(path.join(rot.dir, 'backups', n), 'x');
  rot.b.touched();
  rot.clock.t += 5 * MIN;
  await rot.b.tick();
  const fresh = rot.b.list().find((x) => x.kind === 'change' && x.name.includes('2026-03-10')).name;
  const expected = [...old.slice(3), fresh];
  assert.deepStrictEqual(rot.onShare(), [...expected, ...keep].sort());
  assert.deepStrictEqual(rot.b.list().map((x) => x.name).sort(), expected.sort());

  // admin writes mark the configuration as changed; reads, failures and backup/test/command routes do not
  const hook = env();
  const hit = (method, url, statusCode = 200) => {
    hook.b.dirtyAt = null;
    const resp = Object.assign(new EventEmitter(), { statusCode });
    assert.strictEqual(hook.b.noteWrite({ method }, resp, { url }), false);
    resp.emit('finish');
    return hook.b.dirtyAt !== null;
  };
  assert.ok(hit('POST', '/api/v1/rules') && hit('PUT', '/api/v1/panels/p1') && hit('DELETE', '/api/v1/users/u1'));
  assert.ok(!hit('GET', '/api/v1/rules') && !hit('POST', '/api/v1/rules', 400) && !hit('POST', '/login'));
  for (const u of ['/api/v1/system/backups', '/api/v1/settings/backup', '/api/v1/settings/backup/smb', '/api/v1/commands', '/api/v1/rules/simulate', '/api/v1/shelly/test', '/api/v1/wunderground/test/station']) assert.ok(!hit('POST', u), u);

  // the real process: SIGTERM with the option on runs the copy (a fake smbclient on PATH records the calls), then exits 0
  const dir = tmp();
  const bin = tmp();
  const calls = path.join(bin, 'calls');
  fs.writeFileSync(path.join(bin, 'smbclient'), `#!/bin/sh\nfor a; do last="$a"; done\necho "$last" >> '${calls}'\n`, { mode: 0o755 });
  const db = openDb(path.join(dir, 'advanced-controller.db'));
  addUser(db);
  setSetting(db, 'backup.smb', SMB);
  db.close();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), 'de.test.plugin', '127.0.0.1', path.join(dir, 'MISSING')], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ADMIN_PORT: '18832', USER_PORT: '18833', DATA_DIR: dir }, stdio: 'ignore',
  });
  const exit = new Promise((r) => child.once('exit', r));
  try {
    const health = () => new Promise((r) => http.get('http://127.0.0.1:18832/health', (x) => { x.resume(); r(x.statusCode === 200); }).on('error', () => r(false)));
    for (const end = Date.now() + 8000; Date.now() < end && !(await health());) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 1500)); // let the deferred services start
    child.kill('SIGTERM');
    assert.strictEqual(await Promise.race([exit, new Promise((r) => setTimeout(r, SHUTDOWN_LIMIT_MS + 3000, 'still running').unref())]), 0);
  } finally { child.kill('SIGKILL'); }
  assert.match(fs.readFileSync(calls, 'utf8'), /^cd "ac"; put .*-shutdown-[^\n]*\n$/, 'exactly one put, no mkdir, no rotation');
  const after = openDb(path.join(dir, 'advanced-controller.db'));
  assert.strictEqual(getSetting(after, 'system.lastShutdownBackup').state, 'ok');
  after.close();

  for (const d of tmps) fs.rmSync(d, { recursive: true, force: true });
  console.log('backup-shutdown: ok');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
