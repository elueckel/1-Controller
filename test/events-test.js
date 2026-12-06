'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, MIGRATIONS } = require('../lib/core/db');
const { Events } = require('../lib/core/events');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');

const DAY = 86400000;
const T0 = Date.UTC(2026, 10, 21, 10, 0);

// migration 15
assert.ok(MIGRATIONS.length >= 15); // approved: migration 16 (messages) is covered in notify-test
const db = openDb(':memory:');
assert.ok(db.prepare('PRAGMA user_version').get().user_version >= 15);
const names = (t) => db.prepare('SELECT name FROM sqlite_master WHERE type=? ').all(t).map((r) => r.name);
assert.ok(names('table').includes('events') && names('table').includes('alert_state'));
assert.ok(names('index').includes('events_ts') && names('index').includes('command_log_created'));

const clock = { t: T0 };
const ev = new Events({ db, now: () => clock.t });
const count = () => db.prepare('SELECT COUNT(*) n FROM events').get().n;

// dedupe
assert.strictEqual(ev.add({ level: 'warn', code: 'x', text: 'a' }), true);
clock.t += 59999;
assert.strictEqual(ev.add({ level: 'warn', code: 'x', text: 'a' }), false);
assert.strictEqual(ev.add({ level: 'warn', code: 'x', text: 'b' }), true);
clock.t += 1;
assert.strictEqual(ev.add({ level: 'warn', code: 'x', text: 'a' }), true);
assert.strictEqual(count(), 3);

// caps and level
ev.add({ level: 'bogus', code: 'c', text: 'y'.repeat(600), params: { a: 1 } });
let r = db.prepare("SELECT * FROM events WHERE code='c'").get();
assert.strictEqual(r.level, 'info');
assert.strictEqual(r.text.length, 500);
assert.strictEqual(r.params, '{"a":1}');
ev.add({ code: 'big', text: 'z', params: { s: 'q'.repeat(3000) } });
assert.strictEqual(db.prepare("SELECT params FROM events WHERE code='big'").get().params, null);

// failure swallowed
assert.strictEqual(new Events({ db: { prepare() { throw new Error('boom'); } } }).add({ text: 'x' }), false);
const closed = openDb(':memory:'); closed.close();
assert.strictEqual(new Events({ db: closed }).add({ text: 'x' }), false);

// purge boundary and clear
db.exec('DELETE FROM events');
const ins = db.prepare('INSERT INTO events (ts, level, text) VALUES (?,?,?)');
ins.run(T0 - 3 * DAY - 1, 'info', 'old');
ins.run(T0 - 3 * DAY, 'info', 'edge');
ins.run(T0, 'info', 'new');
clock.t = T0;
assert.strictEqual(ev.purge(0), 0);
assert.strictEqual(ev.purge(1.5), 0);
assert.strictEqual(count(), 3);
assert.strictEqual(ev.purge(3), 1);
assert.strictEqual(count(), 2);
assert.strictEqual(ev.clear(), 2);
assert.strictEqual(count(), 0);

// arbiter sweep retention
function sweepWith(opt) {
  const d = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db: d, bus, now: () => T0 });
  const a = new Arbiter({ db: d, bus, registry, send: async () => ({}), now: () => T0, ...opt });
  const add = d.prepare("INSERT INTO command_log (id, entity_id, source, priority, status, created_at) VALUES (?,?,?,?,?,?)");
  for (const [id, age] of [['d40', 40], ['d8', 8], ['d6', 6]]) add.run(id, 'e', 'test', 1, 'done', T0 - age * DAY);
  a.sweep();
  return d.prepare('SELECT id FROM command_log ORDER BY id').all().map((x) => x.id);
}
assert.deepStrictEqual(sweepWith({ logKeepDays: () => 7 }), ['d6']);
assert.deepStrictEqual(sweepWith({}), ['d6', 'd8']);
assert.deepStrictEqual(sweepWith({ logKeepDays: () => 'garbage' }), ['d6', 'd8']);
assert.deepStrictEqual(sweepWith({ logKeepDays: () => { throw new Error('x'); } }), ['d6', 'd8']);

console.log('events-test: ok');
