'use strict';
// With every deferred start() made 300 ms slow (STARTUP_TEST_DELAY_MS), READY and the DISCOVER answer
// must still be immediate, and the first full state is requested only after the services started.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync, spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { systemState } = require('./fixtures/system-state');

const PORT = 19131;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-defer-'));
const key = path.join(dir, 'k.pem'); const cert = path.join(dir, 'c.pem'); const tok = path.join(dir, 'TOKEN');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
fs.writeFileSync(tok, 'T\n');
const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) });
const wss = new WebSocketServer({ server });
let child;
const fail = (err) => { console.error(err); child && child.kill('SIGKILL'); process.exit(1); };
setTimeout(() => fail(new Error('timeout')), 15000).unref();

wss.on('connection', (ws) => {
  const opened = Date.now();
  let sentAt = 0;
  let readyAt = 0;
  setTimeout(() => { sentAt = Date.now(); ws.send(JSON.stringify({ pluginId: 'p', id: 'd', type: 'DISCOVER_REQUEST', body: {} })); }, 37);
  let discoverAt = 0;
  ws.on('message', (raw) => {
    const m = JSON.parse(raw); const now = Date.now();
    try {
      if (m.type === 'PLUGIN_STATE_RESPONSE' && !readyAt) { readyAt = now; assert.ok(now - opened <= 200, `READY took ${now - opened} ms`); }
      if (m.type === 'DISCOVER_RESPONSE') {
        discoverAt = now;
        assert.ok(now - sentAt <= 200, `DISCOVER_RESPONSE took ${now - sentAt} ms`);
      }
      if (m.type === 'HMIP_SYSTEM_REQUEST' && m.body.path === '/hmip/home/getSystemState') {
        assert.ok(discoverAt, 'the first state was requested before DISCOVER was answered');
        // 9 start steps x 300 ms: the state request must wait for them (recorder.start before the first state.changed)
        assert.ok(now - discoverAt >= 2000, `first state requested only ${now - discoverAt} ms after DISCOVER`);
        ws.send(JSON.stringify({ pluginId: 'p', id: m.id, type: 'HMIP_SYSTEM_RESPONSE', body: { code: 200, body: systemState() } }));
        console.log('startup-deferral ok');
        child.kill('SIGKILL'); process.exit(0);
      }
    } catch (err) { fail(err); }
  });
});
server.listen(PORT, '127.0.0.1', () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), 'p', '127.0.0.1', tok], {
    env: { ...process.env, STARTUP_TEST_DELAY_MS: '300', HCU_PORT: String(PORT), ADMIN_PORT: String(PORT + 1), USER_PORT: String(PORT + 2), DATA_DIR: path.join(dir, 'd') },
    stdio: 'ignore',
  });
});
