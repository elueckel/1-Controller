'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { openDb, migrate, MIGRATIONS } = require('../lib/core/db');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-db-'));
const file = path.join(dir, 'sub', 'x.db');
const N = MIGRATIONS.length;
const ver = (db) => db.prepare('PRAGMA user_version').get().user_version;

let db = openDb(file);
assert.strictEqual(ver(db), N);
assert.strictEqual(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
db.close();

db = openDb(file); // reopen is a no-op
assert.strictEqual(ver(db), N);

assert.strictEqual(migrate(db, [...MIGRATIONS, 'CREATE TABLE x(a)']), N + 1);
assert.strictEqual(ver(db), N + 1);
assert.strictEqual(migrate(db, [...MIGRATIONS, 'CREATE TABLE x(a)']), N + 1); // applied once

assert.throws(() => migrate(db, [...MIGRATIONS, 'CREATE TABLE x(a)', 'CREATE TABLE y(a); NOT SQL']), new RegExp(`migration ${N + 2} failed`));
assert.strictEqual(ver(db), N + 1, 'version unchanged after failure');
assert.strictEqual(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='y'").get().n, 0, 'rolled back');

assert.throws(() => migrate(db, MIGRATIONS), /newer than this module/);
db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log('db-test: ok');
