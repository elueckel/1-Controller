'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { NAV } = require('../lib/web/adminShell');

const src = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/setup.mjs'), 'utf8');
assert.ok(!/innerHTML/.test(src));
// defaults guard: the wizard never switches climate live or the tunnel on
assert.ok(!src.includes('/api/v1/climate') && !src.includes('/api/v1/settings/remote') && !/tunnel/i.test(src.replace(/\/\/.*$/gm, '')));
assert.ok(NAV.some((g) => g.items.some(([h]) => h === '/setup')));

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({ users: 1, hm: { connected: true } }), arbiter, auth, captureFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const r = await req('GET', '/setup');
  assert.strictEqual(r.status, 200);
  for (const id of ['password', 'hcu', 'import', 'user', 'backup']) assert.ok(r.body.includes(`<li id="${id}"`), id);
  assert.ok(!r.body.includes('<li id="remote"'));
  assert.ok(/<li id="user" data-done="true"/.test(r.body) && /<li id="password" data-done="false"/.test(r.body));
  assert.ok(r.body.includes('/static/setup.mjs') && r.body.includes('aria-current="page"') && r.body.includes('href="/setup#password"') === false);
  assert.strictEqual((await req('GET', '/static/setup.mjs')).status, 200);
  assert.ok((await req('GET', '/')).body.includes('/setup#password'));

  const pw = await req('GET', '/password');
  assert.strictEqual(pw.status, 200);
  assert.ok(pw.body.includes('data-step="password"') && pw.body.includes('/static/setup.mjs') && pw.body.includes('href="/password" aria-current="page"'));
  assert.ok(!pw.body.includes('data-step="user"'), 'one card only');

  const J = { 'Content-Type': 'application/json' };
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  const denied = await req('GET', '/setup');
  assert.ok(!denied.body.includes('data-step=') && denied.body.includes('type="password"'), 'password on, no session: login page');
  const deniedPw = await req('GET', '/password');
  assert.ok(!deniedPw.body.includes('data-step=') && deniedPw.body.includes('type="password"'), 'password on, no session: login page for /password');
  server.close();
  console.log('admin-setup: ok');
})().catch((e) => { console.error(e); process.exit(1); });
