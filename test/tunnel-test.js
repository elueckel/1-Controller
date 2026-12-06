'use strict';
// Cloudflare tunnel supervisor (lib/core/tunnel.js), the create/check flows and the admin routes. Everything is fake: the "cloudflared"
// is a script written into a temp dir at run time (shebang = this node), Cloudflare and /ready answer from an injected fetch, time is a
// fake clock. Nothing here downloads or runs the real binary, nothing contacts Cloudflare, no fixed port is used. Placeholders only.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const http = require('node:http');
const { openDb, setSetting, getSetting } = require('../lib/core/db');
const { createTunnel, scrubLine, UUID } = require('../lib/core/tunnel');

const HOST = 'ext.example.test';
const ACC = 'a1'.repeat(16);
const TID = '11111111-2222-4333-8444-555555555555';
const SECRET = 'c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LTAxMjM0NTY3OA=='; // fake
const TOKEN = 'FAKE-ONE-SHOT-API-TOKEN-0123456789abcdef'; // fake
const ZONEKEY = 'FAKE-ZONE-KEY-0123456789abcdefghijkl'; // fake

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond, what, ms = 5000) => { const t = Date.now(); while (!(await cond())) { if (Date.now() - t > ms) assert.fail(`timeout: ${what}`); await sleep(10); } };

const pids = new Set();
const reap = () => { for (const p of pids) { try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } } };
(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-tunnel-test-'));
  const bindir = path.join(tmp, 'bin');
  fs.mkdirSync(bindir);
  const BIN = path.join(bindir, 'cloudflared');
  fs.writeFileSync(BIN, `#!${process.execPath}
const fs = require('fs'); const path = require('path');
const d = __dirname; const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('cloudflared version 2026.0.0 (fake)'); process.exit(0); }
const f = (n) => path.join(d, n);
let mode = 'stay'; try { mode = fs.readFileSync(f('mode'), 'utf8').trim(); } catch (e) { /* default */ }
const cfg = a[a.indexOf('--config') + 1];
const cfgDir = path.dirname(cfg);
const st = (p) => (fs.statSync(p).mode & 0o777).toString(8);
const rec = { pid: process.pid, argv: a, env: process.env, cwd: process.cwd(), dirMode: st(cfgDir), cfgMode: st(cfg), cfg: fs.readFileSync(cfg, 'utf8'), credFile: JSON.parse(fs.readFileSync(path.join(cfgDir, 'credentials.json'), 'utf8')), credMode: st(path.join(cfgDir, 'credentials.json')) };
fs.appendFileSync(f('calls.ndjson'), JSON.stringify(rec) + '\\n');
if (mode.startsWith('exit:')) process.exit(Number(mode.slice(5)));
if (mode === 'ignore-SIGTERM') process.on('SIGTERM', () => fs.appendFileSync(f('term'), 'T'));
if (mode === 'print') { for (const l of fs.readFileSync(f('lines'), 'utf8').split('\\n')) console.error(l); }
if (mode === 'flood') { for (let i = 0; i < 100; i += 1) console.error('flood line ' + i); }
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const setMode = (m) => fs.writeFileSync(path.join(bindir, 'mode'), m);
  const calls = () => { try { return fs.readFileSync(path.join(bindir, 'calls.ndjson'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const resetCalls = () => fs.rmSync(path.join(bindir, 'calls.ndjson'), { force: true });

  // --- fake clock -------------------------------------------------------------------------------
  const clock = { t: 0, seq: 0, timers: new Map() };
  const setTimer = (fn, ms) => { const id = ++clock.seq; const h = { id, at: clock.t + ms, ms, fn }; clock.timers.set(id, h); return h; };
  const clearTimer = (h) => { if (h) clock.timers.delete(h.id); };
  const now = () => 1700000000000 + clock.t;
  const advance = async (ms) => {
    const end = clock.t + ms;
    for (;;) {
      const due = [...clock.timers.values()].filter((h) => h.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      clock.timers.delete(due.id);
      clock.t = Math.max(clock.t, due.at);
      due.fn();
      for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r));
    }
    clock.t = end;
  };
  const RATE = () => 10001;
  const pending = () => [...clock.timers.values()].map((h) => h.ms);

  // --- world factory ------------------------------------------------------------------------------
  const world = (over = {}) => {
    const db = openDb(':memory:');
    const w = { db, spawns: [], origins: 0, originSrv: null, logs: [], problems: 0, adminOn: true, ready: { status: 200, n: 0 }, fetches: [], cf: null };
    w.log = (text, level, ev) => w.logs.push({ text, level, ev });
    w.fetchImpl = async (url, opts = {}) => {
      w.fetches.push({ url: String(url), opts });
      const m = /^http:\/\/127\.0\.0\.1:(\d+)\/ready$/.exec(String(url));
      if (m) return { status: w.ready.status, headers: { get: () => null }, json: async () => ({ readyConnections: w.ready.n }), text: async () => '' };
      const r = w.cf ? await w.cf(String(url), opts) : { status: 500, body: { success: false } };
      return { status: r.status, headers: { get: () => null }, text: async () => JSON.stringify(r.body) };
    };
    w.t = createTunnel({
      db, bin: BIN, tmpRoot: tmp, adminOn: () => w.adminOn, log: w.log, onProblem: () => { w.problems += 1; }, now, setTimer, clearTimer, fetchImpl: w.fetchImpl,
      spawnImpl: (b, a, o) => { w.spawns.push({ b, a, o }); const c = spawn(b, a, o); pids.add(c.pid); return c; },
      makeOrigin: () => { w.origins += 1; w.originSrv = http.createServer((q, s) => { s.end('origin'); }); return w.originSrv; },
      ...over,
    });
    return w;
  };
  const creds = (db, extra = {}) => setSetting(db, 'tunnel', { enabled: false, hostname: HOST, accountTag: ACC, tunnelId: TID, tunnelSecret: SECRET, ...extra });
  const rowText = (db) => JSON.stringify(db.prepare('SELECT key, value FROM settings').all());
  const runDirs = () => fs.readdirSync(tmp).filter((n) => n.startsWith('ac-tunnel-') && !n.startsWith('ac-tunnel-test'));

  process.env.TUNNEL_TOKEN = 'FAKE-ENV-TUNNEL-TOKEN-MUST-NOT-LEAK';
  process.env.DATA_DIR = '/nonexistent-data-dir';

  // === 1. disabled: nothing at all ============================================================
  {
    const w = world();
    assert.strictEqual((await w.t.apply()).state, 'off');
    assert.strictEqual(w.t.status().reason, 'disabled');
    assert.strictEqual(w.spawns.length + w.origins + calls().length + clock.timers.size, 0, 'disabled: no spawn, no origin, no timer');
    creds(w.db); // credentials present but enabled is false
    await w.t.apply();
    assert.strictEqual(w.spawns.length + w.origins + clock.timers.size, 0, 'disabled with credentials: still nothing');
    assert.strictEqual(w.t.active(), false);
    assert.strictEqual(w.t.status().failing, false);
    assert.strictEqual(w.problems, 0);
  }

  // === 2. every refusal: zero spawns, zero origins ==================================================
  {
    const w = world();
    for (const [label, setup, want] of [
      ['admin password off', () => { creds(w.db, { enabled: true }); w.adminOn = false; }, 'adminPasswordOff'],
      ['no hostname', () => { creds(w.db, { enabled: true, hostname: '' }); w.adminOn = true; }, 'noHostname'],
      ['no credentials', () => { creds(w.db, { enabled: true, tunnelSecret: '' }); }, 'noCredentials'],
      ['bad tunnel id', () => { creds(w.db, { enabled: true, tunnelId: 'not-a-uuid' }); }, 'noCredentials'],
    ]) {
      setup();
      const s = await w.t.apply();
      assert.strictEqual(s.state, 'refused', label);
      assert.strictEqual(s.reason, want, label);
      assert.strictEqual(s.failing, true, `${label}: failing`);
      assert.strictEqual(w.spawns.length + w.origins + clock.timers.size, 0, `${label}: nothing started`);
    }
    assert.strictEqual(w.problems, 1, 'one onProblem per failing streak, not per refusal');
    const noBin = world({ bin: path.join(tmp, 'missing', 'cloudflared') });
    creds(noBin.db, { enabled: true });
    assert.strictEqual((await noBin.t.apply()).reason, 'binaryMissing');
    await noBin.t.apply();
    await noBin.t.apply();
    assert.strictEqual(noBin.spawns.length + noBin.origins + clock.timers.size, 0, 'binaryMissing: no process, no origin, no timer, no throw');
    assert.strictEqual(noBin.logs.filter((l) => l.ev && l.ev.params && l.ev.params.reason === 'binaryMissing').length, 1, 'logged once');
    // a port that cannot be listened on
    const lw = world({ makeOrigin: () => { const s = http.createServer(); s.listen = (p, h, cb) => { process.nextTick(() => s.emit('error', new Error('EADDRINUSE'))); return s; }; return s; } });
    creds(lw.db, { enabled: true });
    assert.strictEqual((await lw.t.apply()).reason, 'listenFailed');
    assert.strictEqual(lw.spawns.length, 0);
  }

  // === 3. start: exact argv, env, files, config ============================================================
  const W = world();
  creds(W.db, { enabled: true });
  setMode('stay');
  resetCalls();
  let st = await W.t.apply();
  assert.strictEqual(st.state, 'starting');
  assert.strictEqual(W.origins, 1);
  assert.strictEqual(W.spawns.length, 1);
  const sp = W.spawns[0];
  assert.strictEqual(sp.b, BIN);
  assert.ok(!sp.o.shell, 'no shell');
  assert.deepStrictEqual(sp.o.stdio, ['ignore', 'pipe', 'pipe']);
  assert.deepStrictEqual(Object.keys(sp.o.env).sort(), ['HOME', 'PATH'], 'environment is scrubbed');
  await waitFor(() => calls().length === 1, 'fake binary ran');
  const c1 = calls()[0];
  const runDir = sp.o.cwd;
  assert.ok(path.basename(runDir).startsWith('ac-tunnel-') && path.dirname(runDir) === tmp);
  assert.deepStrictEqual(Object.keys(c1.env).filter((k) => !k.startsWith('__CF')).sort(), ['HOME', 'PATH'], 'the child really sees HOME and PATH only (TUNNEL_TOKEN seeded in the parent)');
  assert.ok(!JSON.stringify(c1.env).includes('FAKE-ENV-TUNNEL-TOKEN') && !('DATA_DIR' in c1.env));
  assert.strictEqual(c1.env.HOME, runDir);
  assert.strictEqual(fs.realpathSync(c1.cwd), fs.realpathSync(runDir));
  const m1 = /^127\.0\.0\.1:(\d+)$/.exec(c1.argv[5]);
  assert.ok(m1 && Number(m1[1]) > 0, 'metrics on loopback');
  assert.deepStrictEqual(c1.argv, ['tunnel', '--config', path.join(runDir, 'config.yml'), '--no-autoupdate', '--metrics', `127.0.0.1:${m1[1]}`, 'run']);
  assert.strictEqual(c1.dirMode, '700');
  assert.strictEqual(c1.cfgMode, '600');
  assert.strictEqual(c1.credMode, '600');
  assert.deepStrictEqual(c1.credFile, { AccountTag: ACC, TunnelSecret: SECRET, TunnelID: TID });
  const cfg = JSON.parse(c1.cfg);
  assert.strictEqual(cfg.tunnel, TID);
  assert.strictEqual(cfg['credentials-file'], path.join(runDir, 'credentials.json'));
  assert.strictEqual(cfg['no-autoupdate'], true);
  assert.deepStrictEqual(cfg['warp-routing'], { enabled: false });
  assert.strictEqual(cfg.ingress.length, 2, 'exactly one rule plus the catch-all');
  assert.deepStrictEqual(cfg.ingress[0], { hostname: HOST, service: `http://127.0.0.1:${W.originSrv.address().port}` });
  assert.deepStrictEqual(cfg.ingress[1], { service: 'http_status:404' });
  assert.ok(!/tcp:|8820|8821|ssh:|rdp:|unix:/.test(c1.cfg), 'no tcp ingress, never the admin or home app port');
  assert.ok(!/warp-routing.*true|"token"|TUNNEL_TOKEN/.test(c1.cfg));
  assert.ok(W.originSrv.address().address === '127.0.0.1', 'the origin listens on loopback only');
  assert.strictEqual(W.t.active(), true);

  // a second apply with unchanged settings keeps the process
  await W.t.apply();
  assert.strictEqual(W.spawns.length, 1);

  // === 4. status: connecting -> connected ===============================================================
  W.ready = { status: 200, n: 0 };
  await advance(5000);
  assert.strictEqual(W.t.status().state, 'connecting');
  assert.ok(W.fetches.some((f) => f.url === `http://127.0.0.1:${m1[1]}/ready`), '/ready on the metrics port');
  W.ready = { status: 200, n: 4 };
  await advance(30000);
  st = W.t.status();
  assert.strictEqual(st.state, 'connected');
  assert.strictEqual(st.connections, 4);
  assert.strictEqual(st.failing, false);
  assert.ok(W.logs.some((l) => l.ev && l.ev.code === 'tunnel.started') && W.logs.some((l) => l.ev && l.ev.code === 'tunnel.connected'));
  W.ready = { status: 503, n: 0 };
  await advance(30000);
  assert.strictEqual(W.t.status().state, 'connecting', 'a failed /ready is "connecting"');
  W.ready = { status: 200, n: 1 };
  await advance(30000);
  assert.strictEqual(W.t.status().state, 'connected');

  // view(): no secret anywhere
  const vtext = JSON.stringify(W.t.view()) + JSON.stringify(W.t.status());
  for (const bad of [SECRET, encodeURIComponent(SECRET), ACC, 'tunnelSecret', 'TunnelSecret']) assert.ok(!vtext.includes(bad), `view/status leak ${bad}`);
  assert.strictEqual(W.t.view().settings.hasCredentials, true);
  assert.strictEqual(W.t.view().dns.target, `${TID}.cfargotunnel.com`);

  // === 5. admin password off ends the tunnel on the next poll ============================================
  W.adminOn = false;
  await advance(30000);
  await waitFor(() => W.t.status().reason === 'adminPasswordOff', 'refused after the admin password went off');
  assert.strictEqual(W.t.status().state, 'refused');
  assert.strictEqual(runDirs().length, 0, 'files removed');
  assert.strictEqual(W.originSrv.listening, false, 'origin closed');
  await waitFor(() => { try { process.kill(c1.pid, 0); return false; } catch { return true; } }, 'child gone');
  assert.strictEqual(W.t.status().failing, true);
  assert.strictEqual(W.problems, 1);
  W.adminOn = true;

  // === 6. exit and backoff ==================================================================================
  setMode('exit:3');
  resetCalls();
  W.spawns.length = 0;
  W.ready = { status: 200, n: 0 };
  await W.t.apply();
  const seen = [];
  for (let i = 0; i < 10; i += 1) {
    await waitFor(() => W.t.status().state === 'backoff' && W.t.status().fails === i + 1, `backoff ${i + 1}`);
    assert.strictEqual(W.t.status().lastExit, 3);
    const p = pending();
    assert.strictEqual(p.length, 1, 'only the restart timer is pending');
    seen.push(p[0]);
    if (i === 9) setMode('stay'); // the last respawn stays up
    await advance(p[0]);
  }
  assert.deepStrictEqual(seen, [5000, 10000, 20000, 40000, 80000, 160000, 320000, 640000, 900000, 900000], 'backoff min(15 min, 5 s * 2^fails)');
  assert.strictEqual(W.t.status().failing, true);
  assert.strictEqual(W.problems, 2, 'one more onProblem for the new streak, not one per failure');
  assert.ok(W.logs.some((l) => l.ev && l.ev.code === 'tunnel.exited' && l.ev.params.code === 3));
  // the process starts again and connects: fails reset, failing off
  await waitFor(() => W.t.status().state === 'starting', 'running again');
  W.ready = { status: 200, n: 2 };
  await advance(5000);
  assert.strictEqual(W.t.status().state, 'connected');
  assert.strictEqual(W.t.status().fails, 0, 'fails reset after connected');
  assert.strictEqual(W.t.status().failing, false);

  // === 7. stop: SIGTERM, then SIGKILL after 5 s =================================================================
  await W.t.stop();
  setMode('ignore-SIGTERM');
  fs.rmSync(path.join(bindir, 'term'), { force: true });
  resetCalls();
  await W.t.apply();
  await waitFor(() => calls().length === 1, 'ignoring child ran');
  const pid = calls()[0].pid;
  let stopped = false;
  const stopping = W.t.stop().then(() => { stopped = true; });
  await waitFor(() => fs.existsSync(path.join(bindir, 'term')), 'SIGTERM delivered');
  await sleep(100);
  assert.strictEqual(stopped, false, 'a child that ignores SIGTERM is not abandoned');
  assert.doesNotThrow(() => process.kill(pid, 0), 'still alive before the 5 s');
  await advance(5000);
  await stopping;
  assert.throws(() => process.kill(pid, 0), 'SIGKILL after 5 s');
  assert.strictEqual(runDirs().length, 0);
  assert.strictEqual(W.originSrv.listening, false);
  assert.strictEqual(W.t.status().state, 'off');
  assert.strictEqual(clock.timers.size, 0, 'no timer left behind');

  // === 8. remote configuration is a kill switch ================================================================
  setMode('print');
  fs.writeFileSync(path.join(bindir, 'lines'), 'Registered tunnel connection\nUpdated to new configuration config="{}" version=3\n');
  resetCalls();
  W.problems = 0;
  creds(W.db, { enabled: true });
  await W.t.apply();
  await waitFor(() => W.t.status().reason === 'remoteConfig', 'kill switch');
  assert.strictEqual(getSetting(W.db, 'tunnel', {}).enabled, false, 'persisted off');
  assert.strictEqual(W.t.active(), false);
  assert.strictEqual(W.t.status().state, 'refused');
  assert.strictEqual(W.problems, 1);
  await waitFor(() => { try { process.kill(calls()[0].pid, 0); return false; } catch { return true; } }, 'killed');
  assert.strictEqual(runDirs().length, 0);
  assert.ok(W.logs.some((l) => l.ev && l.ev.code === 'tunnel.remoteConfig'));
  assert.ok(!W.logs.some((l) => /Updated to new configuration/.test(l.text)), 'the push line itself is not forwarded');
  const nSpawns = W.spawns.length;
  await W.t.apply(); // enabled is false now
  assert.strictEqual(W.spawns.length, nSpawns, 'no restart after the kill switch');

  // === 9. output hygiene ======================================================================================
  const JWT = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop';
  const B64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU2Nzg5YWJjZGVm';
  const lines = [
    `connect secret=${SECRET} again`, `url https://x.example.test/?s=${encodeURIComponent(SECRET)}`, `auth Bearer ${JWT}`, `token ${TOKEN}`,
    `blob ${B64}`, 'peer 203.0.113.9:7844 and 2001:db8::7 and [2001:db8:1:2:3:4:5:6]:443', `time 2026-11-29T12:34:56Z ok`, `long ${'x'.repeat(900)}`, 'plain Registered tunnel connection',
  ];
  {
    const w = world();
    creds(w.db, { enabled: true });
    setMode('print');
    fs.writeFileSync(path.join(bindir, 'lines'), lines.join('\n'));
    await w.t.apply();
    await waitFor(() => w.logs.filter((l) => /^cloudflared: /.test(l.text)).length >= lines.length, 'child lines');
    const out = w.logs.filter((l) => /^cloudflared: /.test(l.text));
    const all = out.map((l) => l.text).join('\n');
    for (const bad of [SECRET, encodeURIComponent(SECRET), JWT, B64, TOKEN, '203.0.113.9', '2001:db8', 'eyJ']) assert.ok(!all.includes(bad), `leaked ${bad}`);
    assert.ok(all.includes('<ip>:7844') && /\[<ip>\]:443/.test(all), 'addresses replaced');
    assert.ok(all.includes('12:34:56'), 'a time of day is not an address');
    assert.ok(all.includes('Registered tunnel connection'));
    for (const l of out) { assert.ok(l.text.length <= 300 + 'cloudflared: '.length, 'line cap'); assert.ok(!l.ev, 'never a structured row: console only'); assert.strictEqual(l.level, 'info'); }
    await w.t.stop();
    // flood: at most 30 lines per minute, the rest counted
    const f = world();
    creds(f.db, { enabled: true });
    setMode('flood');
    await f.t.apply();
    await waitFor(() => f.t.status().dropped >= 70, 'flood counted');
    assert.strictEqual(f.logs.filter((l) => /^cloudflared: /.test(l.text)).length, 30);
    await advance(60000);
    await f.t.stop();
  }
  assert.strictEqual(scrubLine('a 10.0.0.1 b'), 'a <ip> b');
  assert.strictEqual(scrubLine(`x ${SECRET}`, [SECRET]), 'x ***');

  // structured codes: fixed texts, nothing the log filter of index.js would drop, no secret
  const SECRETISH = /token|bearer\s|password|passkey|secret|:\/\/[^\s/@]*@/i;
  for (const l of W.logs.filter((x) => x.ev)) { assert.ok(!SECRETISH.test(l.text), `would be dropped: ${l.text}`); assert.ok(/^tunnel\./.test(l.ev.code)); assert.ok(!JSON.stringify(l).includes(SECRET)); }

  // === 10. 10 minutes of uptime reset the failure count; 15 minutes without a connection is failing ===========
  {
    const w = world();
    creds(w.db, { enabled: true });
    w.ready = { status: 200, n: 0 };
    setMode('exit:1');
    await w.t.apply();
    await waitFor(() => w.t.status().fails === 1, 'first exit');
    await advance(5000);
    await waitFor(() => w.t.status().fails === 2, 'second exit');
    setMode('stay');
    await advance(10000);
    await waitFor(() => w.t.status().state === 'starting', 'third run');
    await advance(5000 + 30000 * 20); // 10 minutes, never connected
    assert.strictEqual(w.t.status().fails, 0, 'fails reset after 10 minutes of uptime');
    assert.strictEqual(w.t.status().failing, false, 'not yet 15 minutes');
    assert.strictEqual(w.problems, 0);
    await advance(5 * 60000 + 30000);
    assert.strictEqual(w.t.status().failing, true, 'not connected for 15 minutes');
    assert.strictEqual(w.problems, 1);
    await advance(10 * 60000);
    assert.strictEqual(w.problems, 1, 'once per streak');
    w.ready = { status: 200, n: 1 };
    await advance(30000);
    assert.strictEqual(w.t.status().failing, false);
    await w.t.stop();
  }

  // === 11. save(): validation, enabling checks ===============================================================
  {
    const w = world();
    setSetting(w.db, 'tunnel', { enabled: false, hostname: '', accountTag: '', tunnelId: '', tunnelSecret: '' });
    const fail = async (body, status, code, opts) => {
      let err = null;
      try { await w.t.save(body, opts); } catch (e) { err = e; }
      assert.ok(err, `must fail: ${JSON.stringify(body)}`);
      assert.strictEqual(err.status, status, JSON.stringify(body));
      if (code) assert.strictEqual(err.code, code, JSON.stringify(body));
      assert.strictEqual(getSetting(w.db, 'tunnel', {}).enabled, false, 'a refused save changes nothing');
    };
    for (const b of [null, [], 'x', { foo: 1 }, { enabled: 'yes' }, { enabled: 1 }, { hostname: 5 }, { hostname: 'bad host' }, { hostname: '192.168.1.5' }, { hostname: 'localhost' }, { hostname: 'a.test,b.test' }, { clearCredentials: false }, { clearCredentials: 'true' }, { tunnelSecret: 'x' }, { tunnelId: TID }, { accountTag: ACC }]) await fail(b, 400);
    await fail({ enabled: true }, 409, 'tunnel.noCredentials');
    creds(w.db, { hostname: '' });
    await fail({ enabled: true }, 409, 'tunnel.noHostname');
    setSetting(w.db, 'tunnel', { ...getSetting(w.db, 'tunnel', {}), hostname: HOST });
    w.adminOn = false;
    await fail({ enabled: true }, 409, 'tunnel.adminPasswordOff');
    w.adminOn = true;
    await fail({ enabled: true }, 409, 'tunnel.selfPeer', { peer: '127.0.0.1', selfPeer: () => true });
    setSetting(w.db, 'tls.acme', { hostname: HOST });
    setSetting(w.db, 'dyndns', { enabled: true });
    await fail({ enabled: true }, 409, 'tunnel.dyndnsConflict');
    setSetting(w.db, 'dyndns', { enabled: false });
    assert.strictEqual(w.spawns.length + w.origins, 0, 'no refused enable started anything');
    // hostname: trimmed, lowercased, "" falls back to the name of /tls
    const v = await w.t.save({ hostname: ' Ext.Example.Test ' });
    assert.strictEqual(getSetting(w.db, 'tunnel', {}).hostname, HOST);
    assert.strictEqual(v.hostname, HOST);
    await w.t.save({ hostname: '' });
    assert.strictEqual(w.t.view().hostname, HOST, 'default: the name of the HTTPS page');
    assert.strictEqual(w.t.view().suggestedHostname, HOST);
    // enable -> starts, disable -> stops, clearCredentials -> off and gone
    setMode('stay');
    const on = await w.t.save({ enabled: true }, { peer: '192.0.2.7', selfPeer: () => false });
    assert.strictEqual(on.status.state, 'starting');
    assert.strictEqual(w.t.active(), true);
    assert.strictEqual((await w.t.save({ enabled: false })).status.state, 'off');
    assert.strictEqual(w.t.active(), false);
    await w.t.save({ enabled: true });
    const cleared = await w.t.save({ clearCredentials: true });
    assert.strictEqual(cleared.settings.hasCredentials, false);
    assert.strictEqual(cleared.settings.enabled, false);
    assert.strictEqual(cleared.status.state, 'off');
    assert.ok(!rowText(w.db).includes(SECRET), 'secret gone from the settings');
    assert.strictEqual(clock.timers.size, 0);
  }

  // === 12. create(): one-shot token, locally managed, nothing of it stored ===================================
  {
    const w = world();
    setSetting(w.db, 'tls.acme', { hostname: HOST, cfApiToken: ZONEKEY });
    const cfCalls = [];
    let reply = null;
    const zone = (acc) => ({ status: 200, body: { success: true, result: [{ id: 'b2'.repeat(16), name: 'example.test', account: { id: acc } }, { id: 'c3'.repeat(16), name: 'other.test', account: { id: 'd4'.repeat(16) } }] } });
    w.cf = async (url, opts) => {
      cfCalls.push({ url, method: opts.method, auth: opts.headers.Authorization, body: opts.body });
      if (/\/zones\?per_page=50$/.test(url)) return zone(ACC);
      if (/\/accounts\/[0-9a-f]{32}\/cfd_tunnel$/.test(url) && opts.method === 'POST') return reply || { status: 200, body: { success: true, result: { id: TID } } };
      return { status: 404, body: { success: false } };
    };
    const err = async (fn) => { try { await fn(); } catch (e) { return e; } assert.fail('must fail'); };
    // input and preconditions: no outbound call
    for (const bad of [undefined, {}, { apiToken: 5 }, { apiToken: 'short' }, { apiToken: `${TOKEN} x` }, { apiToken: 'a'.repeat(200) }]) {
      const e = await err(() => w.t.create(bad));
      assert.strictEqual(e.status, 400);
      await advance(RATE());
    }
    assert.strictEqual(cfCalls.length, 0);
    setSetting(w.db, 'tls.acme', { hostname: HOST });
    assert.strictEqual((await err(() => w.t.create({ apiToken: TOKEN }))).code, 'tunnel.noZoneKey');
    await advance(RATE());
    setSetting(w.db, 'tls.acme', { hostname: HOST, cfApiToken: ZONEKEY });
    assert.strictEqual(cfCalls.length, 0);
    // account id missing from the zone
    w.cf = async () => ({ status: 200, body: { success: true, result: [{ id: 'b2'.repeat(16), name: 'example.test', account: {} }] } });
    assert.strictEqual((await err(() => w.t.create({ apiToken: TOKEN }))).code, 'tunnel.noAccount');
    await advance(RATE());
    w.cf = async () => ({ status: 200, body: { success: true, result: [{ id: 'b2'.repeat(16), name: 'unrelated.test', account: { id: ACC } }] } });
    assert.strictEqual((await err(() => w.t.create({ apiToken: TOKEN }))).code, 'tunnel.zone');
    await advance(RATE());
    // Cloudflare refuses: the token never shows up in the error
    w.cf = async (url) => (/zones/.test(url) ? zone(ACC) : { status: 400, body: { success: false, errors: [{ message: `bad ${TOKEN} here` }] } });
    const e1 = await err(() => w.t.create({ apiToken: TOKEN }));
    assert.strictEqual(e1.code, 'tunnel.cloudflare');
    assert.ok(!JSON.stringify({ m: e1.message, d: e1.detail, c: e1.code }).includes(TOKEN), 'error scrubbed');
    await advance(RATE());
    w.cf = async (url) => (/zones/.test(url) ? zone(ACC) : { status: 403, body: { success: false } });
    assert.strictEqual((await err(() => w.t.create({ apiToken: TOKEN }))).code, 'tunnel.cfAuth');
    await advance(RATE());
    // an id that is not a UUID is refused and nothing is stored
    w.cf = async (url) => (/zones/.test(url) ? zone(ACC) : { status: 200, body: { success: true, result: { id: '../../etc' } } });
    assert.strictEqual((await err(() => w.t.create({ apiToken: TOKEN }))).code, 'tunnel.cloudflare');
    assert.strictEqual(w.t.view().settings.hasCredentials, false);
    assert.ok(!/tunnelId|tunnelSecret|accountTag/.test(rowText(w.db)), 'nothing stored');
    await advance(RATE());
    // rate limit and busy
    let gate;
    const open = new Promise((r) => { gate = r; });
    w.cf = async (url, opts) => { cfCalls.push({ url, method: opts.method, auth: opts.headers.Authorization, body: opts.body }); if (/zones/.test(url)) { await open; return zone(ACC); } return { status: 200, body: { success: true, result: { id: TID } } }; };
    cfCalls.length = 0;
    const first = w.t.create({ apiToken: TOKEN });
    assert.strictEqual((await err(() => w.t.create({ apiToken: TOKEN }))).code, 'tunnel.busy');
    assert.strictEqual((await err(() => w.t.create({ apiToken: TOKEN }))).status, 409);
    gate();
    const made = await first;
    assert.strictEqual(made.settings.hasCredentials, true);
    // what went over the wire
    const zget = cfCalls.find((c) => /zones/.test(c.url));
    const post = cfCalls.find((c) => c.method === 'POST');
    assert.strictEqual(zget.method, 'GET');
    assert.strictEqual(zget.auth, `Bearer ${ZONEKEY}`, 'the zone is read with the key of the HTTPS page');
    assert.strictEqual(post.auth, `Bearer ${TOKEN}`, 'the one-shot token is used for the one POST');
    assert.ok(post.url.endsWith(`/accounts/${ACC}/cfd_tunnel`) && post.url.startsWith('https://api.cloudflare.com/client/v4/'));
    const pb = JSON.parse(post.body);
    assert.deepStrictEqual(Object.keys(pb).sort(), ['config_src', 'name', 'tunnel_secret']);
    assert.strictEqual(pb.config_src, 'local');
    assert.strictEqual(pb.name, 'advanced-controller');
    assert.strictEqual(Buffer.from(pb.tunnel_secret, 'base64').length, 32);
    const row = getSetting(w.db, 'tunnel', {});
    assert.deepStrictEqual(row, { enabled: false, hostname: '', accountTag: ACC, tunnelId: TID, tunnelSecret: pb.tunnel_secret });
    assert.ok(!rowText(w.db).includes(TOKEN), 'the one-shot token is not in the database');
    assert.ok(!JSON.stringify(w.logs).includes(TOKEN) && !JSON.stringify(w.logs).includes(pb.tunnel_secret), 'nor in the log');
    assert.ok(!JSON.stringify(made).includes(pb.tunnel_secret) && !JSON.stringify(made).includes(ACC));
    assert.ok(w.logs.some((l) => l.ev && l.ev.code === 'tunnel.created'));
    assert.strictEqual(w.spawns.length + w.origins, 0, 'create starts nothing');
    // credentials exist: 429 first, then 409
    assert.strictEqual((await err(() => w.t.create({ apiToken: TOKEN }))).status, 429);
    await advance(RATE());
    const e409 = await err(() => w.t.create({ apiToken: TOKEN }));
    assert.strictEqual(e409.status, 409);
    assert.strictEqual(e409.code, 'tunnel.credentialsExist');
    await w.t.save({ clearCredentials: true });
    assert.strictEqual(w.t.view().settings.hasCredentials, false);
    assert.ok(UUID.test(TID));
  }

  // === 13. check(): dry, GET only, never runs the tunnel ====================================================
  {
    const execs = [];
    const mk = (over = {}) => world({ execFileImpl: (f, a, o, cb) => { execs.push({ f, a, o }); cb(null, 'cloudflared version 2026.0.0 (built 2026-01-01)\n'); }, ...over });
    const w = mk();
    creds(w.db, { hostname: '' });
    setSetting(w.db, 'tls.acme', { hostname: HOST, cfApiToken: ZONEKEY });
    const methods = [];
    let recs = [];
    w.cf = async (url, opts) => {
      methods.push(opts.method);
      if (/\/zones\?per_page=50$/.test(url)) return { status: 200, body: { success: true, result: [{ id: 'b2'.repeat(16), name: 'example.test', account: { id: ACC } }] } };
      if (/dns_records\?name=/.test(url)) return { status: 200, body: { success: true, result: recs } };
      return { status: 404, body: { success: false } };
    };
    const want = `${TID}.cfargotunnel.com`;
    const cases = [
      [[], 'dnsMissing'],
      [[{ name: HOST, type: 'CNAME', content: want, proxied: true }], 'dnsOk'],
      [[{ name: HOST, type: 'CNAME', content: want.toUpperCase(), proxied: true }], 'dnsOk'],
      [[{ name: HOST, type: 'CNAME', content: want, proxied: false }], 'dnsNotProxied'],
      [[{ name: HOST, type: 'CNAME', content: 'other.example.test', proxied: true }], 'dnsWrong'],
      [[{ name: HOST, type: 'A', content: '203.0.113.5', proxied: false }], 'dnsWrong'],
      [[{ name: HOST, type: 'CNAME', content: want, proxied: true }, { name: HOST, type: 'A', content: '203.0.113.5' }], 'dnsMultiple'],
    ];
    for (const [r, code] of cases) {
      recs = r;
      const out = await w.t.check();
      assert.strictEqual(out.dns, code);
      assert.strictEqual(out.binary, true);
      assert.strictEqual(out.version, '2026.0.0');
      assert.strictEqual(out.ok, code === 'dnsOk');
      await advance(RATE());
    }
    assert.ok(methods.length > 0 && methods.every((m) => m === 'GET' || m === undefined), 'GET only');
    assert.ok(execs.length > 0 && execs.every((e) => e.f === BIN && JSON.stringify(e.a) === '["--version"]' && e.o.timeout === 5000), '--version with a 5 s timeout');
    assert.strictEqual(w.spawns.length + w.origins, 0, 'check never runs the tunnel');
    assert.strictEqual(clock.timers.size, 0);
    // problems
    w.adminOn = false;
    setSetting(w.db, 'dyndns', { enabled: true });
    const p = await w.t.check();
    assert.ok(p.problems.includes('adminPasswordOff') && p.problems.includes('dyndnsConflict'));
    assert.strictEqual(p.ok, false);
    await advance(RATE());
    // missing binary: not executed
    const nb = world({ bin: path.join(tmp, 'nope'), execFileImpl: () => assert.fail('must not run a missing binary') });
    assert.ok((await nb.t.check()).problems.includes('binaryMissing'));
    // rate and busy
    await w.t.check();
    await assert.rejects(() => w.t.check(), (e) => e.status === 429);
  }

  // === 14. the settings of the dashboard are the same row everywhere: legacy removal does not touch it ========
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8').includes("key = 'remote'"), 'the old removal targets row remote only');

  // === 15. admin routes ======================================================================================
  {
    const { createExternalRoutes } = require('../lib/web/externalRoutes');
    const { selfPeer } = require('../lib/web/admin');
    const w = world();
    setSetting(w.db, 'tls.acme', { hostname: HOST, cfApiToken: ZONEKEY });
    creds(w.db, { hostname: '' });
    const guard = { bans: new Map(), globalUntil: 0, refused: 0, unban: () => false };
    const routes = createExternalRoutes({ db: w.db, guard, listener: { status: () => ({}), apply: async () => ({}) }, auth: { isOn: () => true }, tunnel: w.t, selfPeer });
    const bare = createExternalRoutes({ db: w.db, guard, listener: { status: () => ({}), apply: async () => ({}) }, auth: { isOn: () => true } });
    const call = async (method, url, body, { peer = '192.0.2.7', r = routes, raw } = {}) => {
      let out = null;
      const res = { writeHead() {}, end() {} };
      const json = (o, status = 200) => { out = { status, body: o, text: JSON.stringify(o) }; };
      const handled = await r({ method, socket: { remoteAddress: peer }, headers: {} }, res, { url, params: new URLSearchParams(), rawBody: raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body), json });
      return handled ? out : null;
    };
    // GET never carries a secret
    const g = await call('GET', '/api/v1/tunnel');
    assert.strictEqual(g.status, 200);
    for (const bad of [SECRET, ACC, 'tunnelSecret', ZONEKEY]) assert.ok(!g.text.includes(bad), `GET leaks ${bad}`);
    assert.strictEqual(g.body.settings.hasCredentials, true);
    // deny cases
    assert.strictEqual((await call('PUT', '/api/v1/tunnel', null, { raw: 'nope' })).status, 400);
    assert.strictEqual((await call('PUT', '/api/v1/tunnel', { foo: true })).status, 400);
    assert.strictEqual((await call('PUT', '/api/v1/tunnel', { enabled: 'true' })).status, 400);
    assert.strictEqual((await call('PUT', '/api/v1/tunnel', { tunnelSecret: 'x' })).status, 400, 'credentials are never settable by PUT');
    assert.strictEqual((await call('PUT', '/api/v1/tunnel', { hostname: 'a b' })).status, 400);
    for (const peer of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
      const r = await call('PUT', '/api/v1/tunnel', { enabled: true }, { peer });
      assert.strictEqual(r.status, 409, `self peer ${peer}`);
      assert.strictEqual(r.body.code, 'tunnel.selfPeer');
    }
    assert.strictEqual(getSetting(w.db, 'tunnel', {}).enabled, false);
    w.adminOn = false;
    assert.strictEqual((await call('PUT', '/api/v1/tunnel', { enabled: true })).body.code, 'tunnel.adminPasswordOff');
    w.adminOn = true;
    assert.strictEqual(w.spawns.length + w.origins, 0, 'no refused request started anything');
    // create / check
    assert.strictEqual((await call('POST', '/api/v1/tunnel/create', { apiToken: 'short' })).status, 400);
    await advance(RATE());
    assert.strictEqual((await call('POST', '/api/v1/tunnel/create', { apiToken: TOKEN })).body.code, 'tunnel.credentialsExist');
    w.cf = async () => ({ status: 404, body: { success: false } });
    const ck = await call('POST', '/api/v1/tunnel/check', {});
    assert.strictEqual(ck.status, 200);
    assert.strictEqual(typeof ck.body.dns === 'string' || ck.body.dns === null, true);
    assert.strictEqual((await call('POST', '/api/v1/tunnel/check', {})).status, 429, 'rate limit');
    assert.ok(!ck.text.includes(SECRET) && !ck.text.includes(ZONEKEY));
    // the PUT of a good change returns the view without secrets
    const ok = await call('PUT', '/api/v1/tunnel', { hostname: HOST }, { peer: '192.0.2.7' });
    assert.strictEqual(ok.status, 200);
    assert.ok(!ok.text.includes(SECRET));
    // not ours: other methods and paths fall through, and without the dependency nothing is answered
    assert.strictEqual(await call('GET', '/api/v1/tunnel/check'), null);
    assert.strictEqual(await call('PUT', '/api/v1/tunnel/create', {}), null);
    assert.strictEqual(await call('POST', '/api/v1/tunnel', {}), null);
    assert.strictEqual(await call('GET', '/api/v1/tunnel', undefined, { r: bare }), null);
    // the page: card, password field, no value attribute for the token, help button, no inline script
    const page = await new Promise((resolve) => { const res = { writeHead() {}, end: (b) => resolve(b) }; routes({ method: 'GET', socket: {}, headers: {} }, res, { url: '/external', params: new URLSearchParams(), rawBody: '', json() {} }); });
    assert.ok(page.includes('id="ext-tunnel"') && /id="tun-apiToken"/.test(page) && /type="password"[^>]*id="tun-apiToken"|id="tun-apiToken"[^>]*type="password"/.test(page));
    assert.ok(!/id="tun-apiToken"[^>]*value=/.test(page) && /data-help="external\.tunnel"/.test(page));
    for (const id of ['tun-enabled', 'tun-hostname', 'tun-save', 'tun-create', 'tun-check', 'tun-facts', 'tun-dns']) assert.ok(page.includes(`id="${id}"`), id);
    assert.ok(page.indexOf('id="ext-settings"') < page.indexOf('id="ext-tunnel"') && page.indexOf('id="ext-tunnel"') < page.indexOf('id="ext-dyndns"'), 'between settings and dynamic address');
    const mjs = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/external.mjs'), 'utf8');
    assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|eval\(/.test(mjs));
    assert.ok(/\$\('#tun-apiToken'\)\.value = ''/.test(mjs), 'the token field is cleared right after it is read, never filled');
    assert.ok(!/tun-apiToken'\)\.value = (?!'')/.test(mjs));
    await w.t.stop();
  }

  // === 16. the image pins the binary =====================================================================
  {
    const df = fs.readFileSync(path.join(__dirname, '../Dockerfile'), 'utf8');
    assert.match(df, /^ARG CLOUDFLARED_VERSION=\d{4}\.\d+\.\d+$/m);
    assert.match(df, /^ARG CLOUDFLARED_SHA256=[0-9a-f]{64}$/m);
    assert.ok(df.includes('https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}/cloudflared-linux-arm64'));
    assert.ok(df.includes('sha256sum -c -') && df.includes('${CLOUDFLARED_SHA256}  /usr/local/bin/cloudflared'), 'checksum verified at build time');
    assert.ok(df.includes('COPY third_party/cloudflared-LICENSE /usr/share/licenses/cloudflared/LICENSE'));
    assert.ok(!/latest/.test(df.split('\n').filter((l) => /cloudflared/i.test(l)).join('\n')), 'no floating version');
    assert.ok(!/USER root|--token|TUNNEL_TOKEN/.test(df));
    assert.ok(fs.existsSync(path.join(__dirname, '../third_party/cloudflared-LICENSE')));
    const bs = fs.readFileSync(path.join(__dirname, '../build.sh'), 'utf8');
    assert.ok(/--entrypoint \/usr\/local\/bin\/cloudflared[^\n]*--version/.test(bs), 'build.sh --check runs cloudflared --version');
  }

  // === 17. nothing of the owner is hard coded; the feature is off by default ============================
  for (const f of ['lib/core/tunnel.js', 'lib/web/externalRoutes.js', 'lib/web/admin-static/external.mjs', 'lib/web/user.js', 'index.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    assert.ok(!/lueckel\.(de|com|net)|\b[a-z0-9-]+\.(ddns|dyndns)\./i.test(src.replace(/de\.lueckel\.advanced-controller|Enno Lueckel|lueckel\/|github\.com\/elueckel/g, '')), `${f}: no owner host name`);
  }
  assert.strictEqual(getSetting(openDb(':memory:'), 'tunnel', null), null, 'no tunnel row until the owner creates one');

  await W.t.stop();
  assert.strictEqual(runDirs().length, 0);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('tunnel: ok');
})().catch((e) => { reap(); console.error(e); process.exit(1); });
