'use strict';
// Measurement harness (NOT part of npm test): spawns index.js against a minimal fake HCU and prints
//   open->READY, DISCOVER_REQUEST->RESPONSE (request sent 37 ms after open, like the real HCU), max event-loop lag.
//   node test/startup-profile.js [runs=10] [port=19300]     (run several copies in parallel / with `yes >/dev/null` for load)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync, spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { systemState } = require('./fixtures/system-state');

const runs = Number(process.argv[2]) || 10;
const base = Number(process.argv[3]) || 19300;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-prof-'));
const key = path.join(dir, 'k.pem'); const cert = path.join(dir, 'c.pem'); const tok = path.join(dir, 'TOKEN');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
fs.writeFileSync(tok, 'T\n');

function once(i) {
  return new Promise((resolve) => {
    const hp = base + i * 3; const r = {};
    const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) });
    const wss = new WebSocketServer({ server });
    let child;
    const done = () => { child.kill('SIGKILL'); wss.close(); server.close(); resolve(r); };
    wss.on('connection', (ws) => {
      const opened = Date.now();
      setTimeout(() => { r.reqAt = Date.now(); ws.send(JSON.stringify({ pluginId: 'p', id: 'd', type: 'DISCOVER_REQUEST', body: {} })); }, 37);
      ws.on('message', (raw) => {
        const m = JSON.parse(raw); const now = Date.now();
        if (m.type === 'PLUGIN_STATE_RESPONSE' && !r.ready) r.ready = now - opened;
        if (m.type === 'DISCOVER_RESPONSE') r.discover = now - r.reqAt;
        if (m.type === 'HMIP_SYSTEM_REQUEST' && m.body.path === '/hmip/home/getSystemState') {
          ws.send(JSON.stringify({ pluginId: 'p', id: m.id, type: 'HMIP_SYSTEM_RESPONSE', body: { code: 200, body: systemState() } }));
        }
      });
    });
    server.listen(hp, '127.0.0.1', () => {
      child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), 'p', '127.0.0.1', tok], {
        env: { ...process.env, STARTUP_PROFILE: '1', HCU_PORT: String(hp), ADMIN_PORT: String(hp + 1), USER_PORT: String(hp + 2), DATA_DIR: path.join(dir, `d${i}`) },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      child.stdout.on('data', (d) => {
        if (/TIMING/.test(d)) process.stdout.write(String(d)); const m = /PROFILE (\{.*\})/.exec(d);
        if (m) { Object.assign(r, JSON.parse(m[1])); done(); }
      });
    });
  });
}
const pct = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))];
(async () => {
  const all = [];
  for (let i = 0; i < runs; i++) all.push(await once(i));
  for (const k of ['ready', 'discover', 'maxLagMs']) {
    const a = all.map((r) => r[k] === undefined ? 99999 : r[k]);
    console.log(`${k}: p50=${pct(a, 0.5)} p95=${pct(a, 0.95)} max=${Math.max(...a)}`);
  }
  if (process.env.BIG) console.log(all.map((r) => (r.big || []).join(' ')).join('\n'));
  console.log('lag peaks at (ms since start):', all.map((r) => r.atMs).join(','));
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
})();
