'use strict';
// The old plugin's .db read directly: conversion equals the JSON export path, the upload route denies what it must
// (auth, proxy, Host, content type, size, bad file), and nothing of the upload or of the secret tables survives.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createLegacyImporter, readLegacyDb } = require('../lib/rules/legacyImport');
const { createLegacyUploadRoutes } = require('../lib/web/legacyUploadRoutes');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');
const exp = require('./fixtures/legacy-advanced-rules-export.json');

const clone = (o) => JSON.parse(JSON.stringify(o));
const without = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

const SCHEMA = `
CREATE TABLE rules (id TEXT PRIMARY KEY, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, expose INTEGER NOT NULL DEFAULT 0, position INTEGER NOT NULL DEFAULT 0, last_fired INTEGER, json TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', room_id TEXT NOT NULL DEFAULT '');
CREATE TABLE variables (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, value TEXT, updated INTEGER);
CREATE TABLE device_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE push_users (id TEXT PRIMARY KEY, name TEXT NOT NULL, key TEXT NOT NULL);
CREATE TABLE push_groups (id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, rule_id TEXT, rule_name TEXT, verdict TEXT NOT NULL, message TEXT NOT NULL, detail TEXT);
CREATE TABLE time_profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL, json TEXT NOT NULL);
CREATE TABLE calendar_events (id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', start_date TEXT NOT NULL, end_date TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual');`;

function buildLegacyDb(file) {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  exp.rules.forEach((r, i) => db.prepare('INSERT INTO rules (id,name,enabled,expose,position,json,category,room_id) VALUES (?,?,?,?,?,?,?,?)')
    .run(r.id, r.name, r.enabled ? 1 : 0, r.expose ? 1 : 0, i, JSON.stringify(without(r, ['id', 'name', 'enabled', 'expose', 'position', 'lastFired', 'category', 'roomId'])), r.category || '', r.roomId || ''));
  for (const v of exp.variables) db.prepare('INSERT INTO variables (id,name,type,value) VALUES (?,?,?,?)').run(v.id, v.name, v.type, v.raw);
  for (const g of exp.groups) db.prepare('INSERT INTO device_groups (id,name,json) VALUES (?,?,?)').run(g.id, g.name, JSON.stringify(without(g, ['id', 'name'])));
  for (const p of exp.timeProfiles) db.prepare('INSERT INTO time_profiles (id,name,json) VALUES (?,?,?)').run(p.id, p.name, JSON.stringify(without(p, ['id', 'name'])));
  for (const e of exp.calendarEvents) db.prepare('INSERT INTO calendar_events (id,name,category,start_date,end_date,source) VALUES (?,?,?,?,?,?)').run(e.id, e.name, e.category, e.startDate, e.endDate, e.source);
  db.prepare('INSERT INTO push_users (id,name,key) VALUES (?,?,?)').run('p1', 'Anna', 'FAKE-PUSH-KEY-NOT-REAL');
  db.prepare('INSERT INTO log (ts,rule_id,rule_name,verdict,message) VALUES (1,?,?,?,?)').run('x', 'FAKE-LOG-ROW', 'ok', 'FAKE-LOG-MESSAGE');
  db.close();
}

const world = (withHm = true) => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  if (withHm) registry.sync('hm', extractEntities(systemState()));
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const store = new RuleStore({ db, bus });
  return { db, bus, registry, calendar, variables, groups, notify, store };
};

(async () => {
  const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-test-src-'));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-test-tmp-'));
  const dbFile = path.join(srcDir, 'old.db');
  buildLegacyDb(dbFile);
  const servers = [];
  try {
    // --- conversion: the .db gives the same result as the JSON export ---
    const wj = world();
    const viaJson = createLegacyImporter(wj).importLegacy(clone(exp));
    const wd = world(false); // same registry as the JSON world, so entity ids can be compared
    wd.registry = wj.registry;
    wd.groups = new Groups({ db: wd.db, registry: wj.registry });
    const d = readLegacyDb(dbFile);
    assert.deepStrictEqual(d.rules.map((r) => r.id), exp.rules.map((r) => r.id), 'position order');
    assert.ok(d.failed.length === 0 && d.problems.length === 0);
    assert.ok(!JSON.stringify(d).includes('FAKE-'), 'push_users and log are never read');
    const viaDb = createLegacyImporter(wd).importLegacy(d);
    assert.deepStrictEqual(viaDb.rules.map((r) => [r.id, r.status, r.steps, r.attention, r.wasEnabled]), viaJson.rules.map((r) => [r.id, r.status, r.steps, r.attention, r.wasEnabled]));
    assert.deepStrictEqual([viaDb.tables.variables, viaDb.tables.groups, viaDb.tables.timeProfiles, viaDb.tables.calendarEvents], [viaJson.tables.variables, viaJson.tables.groups, viaJson.tables.timeProfiles, viaJson.tables.calendarEvents]);
    for (const r of exp.rules) assert.deepStrictEqual(wd.store.get(r.id), wj.store.get(r.id), `stored rule ${r.name}`);

    // a damaged rule row becomes a failed entry, a too-small limit reports it
    const bad = path.join(srcDir, 'bad.db');
    buildLegacyDb(bad);
    const b = new DatabaseSync(bad);
    b.prepare("UPDATE rules SET json='{nope' WHERE id=?").run(exp.rules[0].id);
    b.close();
    const dd = readLegacyDb(bad, { limit: 3 });
    assert.strictEqual(dd.failed.length, 1);
    assert.strictEqual(dd.failed[0].status, 'failed');
    assert.ok(dd.problems.some((p) => p.code === 'rowsCut'));

    // --- the upload route ---
    const mkServer = (w, opts = {}) => {
      const auth = createAuth({ db: w.db });
      const route = createLegacyUploadRoutes({ auth, store: w.store, registry: w.registry, variables: w.variables, groups: w.groups, calendar: w.calendar, notify: w.notify, tmpRoot, ...opts });
      const server = createAdminServer({ registry: w.registry, bus: w.bus, getStatus: () => ({}), arbiter: null, auth, captureFile: null, rawRoutes: [route], routes: [] });
      servers.push(server);
      return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
    };
    const call = (port, { method = 'POST', body, headers = {} } = {}) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: '/api/v1/rules/import-legacy-db', headers: { 'Content-Type': 'application/octet-stream', ...headers } }, (rs) => {
        let s = '';
        rs.on('data', (c) => { s += c; });
        rs.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* not json */ } resolve({ status: rs.statusCode, text: s, body: j }); });
      });
      r.on('error', reject);
      r.end(body);
    });
    const clean = (what) => assert.deepStrictEqual(fs.readdirSync(tmpRoot), [], `temp dir empty after ${what}`);
    const good = fs.readFileSync(dbFile);

    const w1 = world();
    const port = await mkServer(w1);
    const ok = await call(port, { body: good });
    assert.strictEqual(ok.status, 200, ok.text);
    assert.deepStrictEqual(ok.body.rules.map((r) => [r.id, r.status]), viaJson.rules.map((r) => [r.id, r.status]));
    assert.deepStrictEqual(ok.body.source.counts, { rules: 4, variables: 1, groups: 2, timeProfiles: 1, calendarEvents: 2 });
    assert.ok(ok.body.notes.length && ok.body.noteCodes.length === ok.body.notes.length && Array.isArray(ok.body.tables.problemCodes));
    assert.ok(!ok.text.includes('FAKE-PUSH-KEY') && !ok.text.includes('FAKE-LOG'), 'secret tables never reach the response');
    assert.ok(w1.store.get(exp.rules[0].id).enabled === false, 'imported switched off');
    clean('allow');

    // deny cases
    const denied = [
      ['GET (405)', 405, { method: 'GET' }],
      ['proxy header (403)', 403, { body: good, headers: { 'X-Forwarded-For': '10.0.0.1' } }],
      ['bad Host (421)', 421, { body: good, headers: { Host: 'evil.example' } }],
      ['JSON content type (415)', 415, { body: good, headers: { 'Content-Type': 'application/json' } }],
      ['bad magic (400)', 400, { body: Buffer.from('this is not a database at all') }],
    ];
    for (const [what, status, o] of denied) {
      const r = await call(port, o);
      assert.strictEqual(r.status, status, what);
      clean(what);
    }
    assert.strictEqual((await call(port, { body: Buffer.from('this is not a database at all') })).body.code, 'legacy.notSqlite');
    const junk = await call(port, { body: Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(200, 7)]) });
    assert.deepStrictEqual([junk.status, junk.body.code], [400, 'legacy.notSqlite'], 'magic but not a database');
    clean('junk');
    // SQLite without a rules table, and a view called rules
    for (const [what, sql] of [['no rules table', 'CREATE TABLE other (x)'], ['rules is a view', 'CREATE TABLE t (id, name, enabled, expose, position, json); CREATE VIEW rules AS SELECT * FROM t']]) {
      const f = path.join(srcDir, 'x.db');
      fs.rmSync(f, { force: true });
      const x = new DatabaseSync(f);
      x.exec(sql);
      x.close();
      const r = await call(port, { body: fs.readFileSync(f) });
      assert.deepStrictEqual([r.status, r.body.code], [400, 'legacy.notAdvancedRules'], what);
      assert.ok(!r.text.includes(tmpRoot) && !r.text.includes(srcDir), 'no path in the error');
      clean(what);
    }

    // size cap: declared and streamed (chunked, no content-length)
    const small = await mkServer(world(), { maxBytes: 100 });
    const big = await call(small, { body: good });
    assert.deepStrictEqual([big.status, big.body.code], [413, 'legacy.tooLarge'], 'content-length over the cap');
    clean('413 content-length');
    const chunked = await call(small, { body: good, headers: { 'Transfer-Encoding': 'chunked' } }).catch((e) => ({ status: e.code }));
    assert.ok([413, 'ECONNRESET', 'EPIPE'].includes(chunked.status), `streamed over the cap: ${chunked.status}`);
    await new Promise((r) => setTimeout(r, 50));
    clean('413 streamed');

    // no HCU entities yet: 409 passes through
    const none = await mkServer(world(false));
    const nohm = await call(none, { body: good });
    assert.strictEqual(nohm.status, 409);
    assert.ok(!nohm.text.includes('FAKE-'));
    clean('409');

    // password on, no session: 401 and nothing written
    const w2 = world();
    const locked = await mkServer(w2);
    const hdr = await new Promise((resolve, reject) => {
      const post = (p, b) => new Promise((res, rej) => { const r = http.request({ host: '127.0.0.1', port: locked, method: 'POST', path: p, headers: { 'Content-Type': 'application/json' } }, (rs) => { rs.resume(); rs.on('end', () => res(rs.statusCode)); }); r.on('error', rej); r.end(JSON.stringify(b)); });
      post('/api/v1/auth/password', { password: 'long-enough-fake-pass', password2: 'long-enough-fake-pass' }).then(() => post('/api/v1/auth/confirm', {})).then(resolve, reject);
    });
    void hdr;
    const un = await call(locked, { body: good });
    assert.strictEqual(un.status, 401, 'password on, no session');
    assert.strictEqual(w2.store.list().length, 0, 'nothing imported');
    clean('401');
  } finally {
    for (const s of servers) s.close();
    fs.rmSync(srcDir, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
  console.log('legacy-db-import-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
