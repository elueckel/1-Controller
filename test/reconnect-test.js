'use strict';
// End to end: the HCU websocket drops, hm entities turn unavailable, the plugin reconnects by itself
// (5 s, HcuConnector's first delay), the state seen meanwhile is applied without a lease, and a rule command is not skipped.
// Separate from fake-hcu-test on purpose: this one waits for a real reconnect.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { execFileSync, spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { systemState } = require('./fixtures/system-state');

const HCU_PORT = 19111;
const ADMIN_PORT = 18830;
const USER_PORT = 18831;
const PLUGIN_ID = 'de.test.plugin';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-reconnect-'));
const tokenFile = path.join(dir, 'TOKEN');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
fs.writeFileSync(tokenFile, 'TESTTOKEN\n');

const server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) });
const wss = new WebSocketServer({ server });
const fixture = systemState();
const commands = [];
let ws = null;
let connections = 0;
let child = null;
let finished = false;

function finish(err) {
  if (finished) return;
  finished = true;
  if (child) child.kill('SIGKILL');
  try { wss.close(); server.close(); } catch { /* going away anyway */ }
  fs.rmSync(dir, { recursive: true, force: true });
  if (err) { console.error(err); process.exit(1); }
  console.log('reconnect-test: ok');
  process.exit(0);
}
const timer = setTimeout(() => finish(new Error('timeout: reconnect test took longer than 40 s')), 40000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, what) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v; }
  throw new Error(`timeout waiting for ${what}`);
};

wss.on('connection', (socket) => {
  ws = socket;
  connections++;
  socket.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.type !== 'HMIP_SYSTEM_REQUEST') return;
    const reply = (body) => socket.send(JSON.stringify({ pluginId: PLUGIN_ID, id: msg.id, type: 'HMIP_SYSTEM_RESPONSE', body: { code: 200, body } }));
    if (msg.body.path === '/hmip/home/getSystemState') reply(fixture);
    else if (msg.body.path.startsWith('/hmip/device/control/')) { commands.push({ path: msg.body.path, body: msg.body.body }); reply({}); }
  });
});

const call = (method, p, obj) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: ADMIN_PORT, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, json: body ? JSON.parse(body) : null }));
  });
  r.on('error', reject);
  r.end(obj === undefined ? undefined : JSON.stringify(obj));
});
const entities = async () => (await call('GET', '/api/v1/entities')).json;
const lampOf = async () => (await entities()).find((e) => e.deviceId === 'LAMP');

async function main() {
  await new Promise((r) => server.listen(HCU_PORT, '127.0.0.1', r));
  child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), PLUGIN_ID, '127.0.0.1', tokenFile], {
    env: { ...process.env, HCU_PORT: String(HCU_PORT), ADMIN_PORT: String(ADMIN_PORT), USER_PORT: String(USER_PORT), DATA_DIR: path.join(dir, 'data'), HM_RESYNC_MS: '600000' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (d) => process.stderr.write(`[plugin] ${d}`));
  child.on('exit', (code) => { if (!finished) finish(new Error(`the plugin exited (code ${code})`)); });

  await until(async () => { try { return (await entities()).length === 16; } catch { return false; } }, 15000, '16 entities');
  assert.strictEqual(connections, 1);
  const lamp = await lampOf();
  assert.strictEqual(lamp.state.value, false);
  assert.strictEqual(lamp.state.available, true);
  assert.deepStrictEqual((await call('GET', '/api/v1/leases')).json, [], 'no lease before the outage');

  // outage: every hm entity goes unavailable
  ws.terminate();
  await until(async () => (await entities()).every((e) => e.state.available === false), 5000, 'all entities unavailable');
  const down = Date.now();
  // the lamp is switched on at the device while the plugin is away
  fixture.devices.LAMP.functionalChannels[1].on = true;

  // the plugin reconnects by itself and takes the state it missed
  await until(() => connections === 2, 15000, 'the reconnect');
  console.log(`reconnected after ${Date.now() - down} ms`);
  await until(async () => { const l = await lampOf(); return l.state.value === true && l.state.available === true; }, 5000, 'LAMP on and available again');
  const after = await entities();
  assert.strictEqual(after.find((e) => e.deviceId === 'OFFLINE').state.available, false, 'a device the HCU reports offline stays unavailable');
  assert.ok(after.filter((e) => e.deviceId !== 'OFFLINE').every((e) => e.state.available === true), 'everything else is available again');
  assert.deepStrictEqual((await call('GET', '/api/v1/leases')).json, [], 'the catch-up created no lease');

  // a rule command is not skipped as a manual override
  const r = await call('POST', '/api/v1/commands', { entityId: lamp.id, value: false, source: 'rule' });
  assert.strictEqual(r.status, 200, JSON.stringify(r.json));
  await until(() => commands.length === 1, 3000, 'the command at the HCU');
  assert.deepStrictEqual(commands[0], { path: '/hmip/device/control/setSwitchState', body: { deviceId: 'LAMP', channelIndex: 1, on: false } });
  clearTimeout(timer);
}

main().then(() => finish(), (err) => finish(err));
