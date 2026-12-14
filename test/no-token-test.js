'use strict';
// Without a /TOKEN the process must stay up and both web servers must answer.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-notoken-'));
const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'),
  'de.test.plugin', '127.0.0.1', path.join(dir, 'MISSING')], {
  env: { ...process.env, ADMIN_PORT: '18830', USER_PORT: '18831', DATA_DIR: dir },
  stdio: 'ignore',
});
let exited = false;
child.on('exit', () => { exited = true; });

const health = (port) => new Promise((resolve) => {
  http.get(`http://127.0.0.1:${port}/health`, (res) => { res.resume(); resolve(res.statusCode); })
    .on('error', () => resolve(0));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    const deadline = Date.now() + 5000;
    let ok = false;
    while (Date.now() < deadline && !ok) {
      ok = (await health(18830)) === 200 && (await health(18831)) === 200;
      if (!ok) await sleep(100);
    }
    assert.ok(ok, 'both /health endpoints must answer 200 within 5 s');
    await sleep(2000);
    assert.ok(!exited, 'the process must stay alive without a token');
    // SIGTERM with the shutdown copy off (default): immediate, clean exit
    const t0 = Date.now();
    const code = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    assert.strictEqual(await Promise.race([code, sleep(3000).then(() => 'still running')]), 0);
    assert.ok(Date.now() - t0 < 1000, 'exit without delay');
    console.log('no-token-test: ok');
    process.exitCode = 0;
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();
