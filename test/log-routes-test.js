'use strict';
// Log page and API (logRoutes.js): page de/en, query + filter, exports (csv/json), clear, admin login deny case, no secrets, index.js event codes.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Events } = require('../lib/core/events');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createLogRoutes } = require('../lib/web/logRoutes');
const i18n = require('../lib/core/i18n');

(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const events = new Events({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createLogRoutes({ db, events, tz: 'Europe/Berlin' })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, p, headers, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };

  // seed: today's rows in every table; a fake PIN sits in a command target and in a command reason-free column, never exported
  const now = Date.now();
  db.prepare('INSERT INTO rule_log (ts, rule_id, rule_name, verdict, message, detail, trace) VALUES (?,?,?,?,?,?,?)').run(now, 'r1', 'Licht', 'fired', 'Regel ausgefuehrt', null, null);
  db.prepare('INSERT INTO rule_log (ts, rule_id, rule_name, verdict, message, detail, trace) VALUES (?,?,?,?,?,?,?)').run(now - 1, 'r2', 'Rollo', 'error', '=SUM(A1)', null, null);
  db.prepare('INSERT INTO command_log (id, entity_id, source, actor, priority, target, status, reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)').run('c1', 'e1', 'user', 'anna', 50, '{"value":"unlock","pin":"fakepin-4711"}', 'acked', 'Tuer', now - 2);
  events.add({ level: 'info', code: 'hcu.connected', text: 'Connected to the HCU' });
  events.add({ level: 'warn', code: 'climate.status', params: { zone: 'Bad', status: 'heating' }, text: 'Climate zone' });

  // page, de and en
  const de = await req('GET', '/log');
  i18n.setHousehold('en');
  const en = await req('GET', '/log');
  i18n.setHousehold('de');
  assert.strictEqual(de.status, 200);
  assert.ok(de.body.includes('lang="de"') && de.body.includes('<h1>Protokoll</h1>'));
  assert.ok(en.body.includes('lang="en"') && en.body.includes('<h1>Log</h1>'));
  for (const b of [de.body, en.body]) assert.ok(b.includes('href="/log" aria-current="page"') && b.includes('/static/log.mjs') && b.includes('data-help="page.home.log"') && b.includes('data-help="log.retention"'));
  assert.strictEqual((await req('POST', '/log')).status, 404);
  const mod = await req('GET', '/static/log.mjs');
  assert.strictEqual(mod.status, 200);
  assert.ok(!mod.body.includes('innerHTML'));

  {
    const d2 = openDb(':memory:');
    d2.prepare("INSERT INTO command_log (id, entity_id, source, priority, target, status, reason, created_at) VALUES ('x', 'e', 'manual', 1, '{}', 'manual', 'changed at the device', ?)").run(Date.now());
    const row = require('../lib/web/logQuery').queryLog(d2, {}).rows.find((r) => r.src === 'command');
    assert.strictEqual(row.code, 'reason.device');
    for (const k of ['device', 'admin', 'chat', 'app']) assert.notStrictEqual(i18n.t('de', `log.code.reason.${k}`), i18n.t('en', `log.code.reason.${k}`));
    assert.strictEqual(i18n.t('en', 'log.code.reason.device'), 'Changed at the device');
  }
  // query and filter
  const all = JSON.parse((await req('GET', '/api/v1/log')).body);
  assert.strictEqual(all.total, 5);
  assert.ok(all.rows.some((r) => r.src === 'system' && r.code === 'hcu.connected') && all.rows.some((r) => r.src === 'command'));
  assert.strictEqual(all.lastError.title, '=SUM(A1)');
  assert.ok(!JSON.stringify(all).includes('fakepin'), 'no pin in the api');
  const only = JSON.parse((await req('GET', '/api/v1/log?src=system&errors=1')).body);
  assert.strictEqual(only.total, 1);
  assert.strictEqual(only.rows[0].code, 'climate.status');
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/log?ruleId=r1')).body).total, 1);

  // exports
  const csv = await req('GET', '/api/v1/log/export?format=csv');
  assert.strictEqual(csv.status, 200);
  assert.ok(/^attachment/.test(csv.headers['content-disposition']) && csv.headers['content-type'].startsWith('text/csv'));
  assert.ok(csv.body.startsWith('﻿ts;src;level;'), 'BOM and ; separator');
  assert.ok(csv.body.includes("'=SUM(A1)"), 'formula guard');
  const js = await req('GET', '/api/v1/log/export?format=json&src=rule');
  assert.ok(/^attachment/.test(js.headers['content-disposition']));
  assert.strictEqual(JSON.parse(js.body).length, 2);
  assert.ok(!csv.body.includes('fakepin') && !js.body.includes('fakepin') && !csv.body.includes('unlock'), 'no command target in exports');

  // clear
  assert.strictEqual((await req('POST', '/api/v1/log/clear', J, '{}')).status, 400);
  assert.strictEqual((await req('POST', '/api/v1/log/clear', J, '{"confirm":"yes"}')).status, 400);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM rule_log').get().n, 2);
  const cleared = await req('POST', '/api/v1/log/clear', J, '{"confirm":true}');
  assert.strictEqual(cleared.status, 200);
  assert.deepStrictEqual(JSON.parse(cleared.body), { rules: 2, events: 2 });
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM command_log').get().n, 1, 'commands survive');
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM events WHERE code = 'log.cleared'").get().n, 1);

  // deny case: password on, no session
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  const page = await req('GET', '/log');
  assert.ok(page.body.includes('type="password"') && !page.body.includes('log-root'));
  for (const [m, p, b] of [['GET', '/api/v1/log'], ['GET', '/api/v1/log/export?format=csv'], ['POST', '/api/v1/log/clear', '{"confirm":true}']]) {
    const r = await req(m, p, J, b);
    assert.strictEqual(r.status, 401, `${m} ${p}`);
  }
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM events WHERE code = 'log.cleared'").get().n, 1, 'unauthenticated clear did nothing');
  server.close();

  // index.js wiring has no harness: scan that every documented code is emitted and log() stores through Events
  const idx = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
  for (const c of ['hcu.connected', 'hcu.lost', 'backup.failed', 'smb.failed', 'restore.applied', 'climate.status']) assert.ok(idx.includes(`'${c}'`), `index.js emits ${c}`);
  assert.ok(idx.includes('events.purge(') && idx.includes('logKeepDays:'));
  const cat = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  for (const l of ['de', 'en']) for (const c of ['hcu.connected', 'hcu.lost', 'backup.failed', 'smb.failed', 'restore.applied', 'log.cleared', 'climate.status']) assert.ok(cat[l][`log.code.${c}`], `${l} log.code.${c}`);
  console.log('log-routes-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
