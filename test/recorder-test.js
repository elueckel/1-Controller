'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Recorder } = require('../lib/history/recorder');

const T0 = Date.UTC(2026, 10, 21, 10, 0, 0);

function setup(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-rec-'));
  const file = path.join(dir, 'timeseries.db');
  const clock = { t: T0 };
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const logs = [];
  const item = (deviceId, field, value, extra = {}) => ({ deviceId, channelIndex: 0, field, capability: 'temperature', name: deviceId, value, attrs: {}, available: true, unit: 'C', ...extra });
  const put = (connector, it) => registry.sync(connector, [it]);
  put('hm', item('d1', 'temp', 20));
  put('hm', item('d2', 'on', true, { capability: 'switch' }));
  put('hm', item('d3', 'txt', 'hello', { capability: 'text' }));
  put('reports', item('r1', 'temp', 1));
  const id = (d) => registry.list().find((e) => e.deviceId === d).id;
  const rec = new Recorder({ db, bus, registry, file, log: (m, l) => logs.push([l || 'info', m]), now: () => clock.t, flushMs: 1e9, ...opts });
  return { dir, file, clock, db, bus, registry, rec, logs, id, item, put };
}
const rawRows = (rec, key) => rec.store.db.prepare('SELECT t, v FROM sample_raw WHERE series_id = (SELECT id FROM series WHERE key = ?) ORDER BY t').all(key);

// --- on-change dedup, heartbeat, interval, types ------------------------------------------------
{
  const { rec, clock, id, item, put, db } = setup();
  rec.start();
  assert.strictEqual(rec.status().state, 'ok');
  rec.save({ entityId: id('d1') });
  rec.save({ entityId: id('d2'), mode: 'interval', intervalS: 30 });
  rec.save({ entityId: id('d3') });
  rec.tick(clock.t); // first tick: every recorded numeric entity gets a point; d3 is a string
  assert.strictEqual(rec.status().buffered, 2);

  put('hm', item('d1', 'temp', 20.5));
  put('hm', item('d1', 'temp', 20.5, { attrs: { x: 1 } })); // state.changed again with the same value
  assert.strictEqual(rec.status().buffered, 2, 'same second replaces; unchanged value is not recorded');
  clock.t += 1000;
  put('hm', item('d1', 'temp', 20.5, { attrs: { x: 2 } }));
  assert.strictEqual(rec.buffer.size, 2, 'dedup against the buffered value');
  clock.t += 1000;
  put('hm', item('d1', 'temp', 21));
  assert.strictEqual(rec.buffer.size, 3);
  put('hm', item('d3', 'txt', 'x'));
  put('hm', item('d1', 'temp', 22, { available: false }));
  assert.strictEqual(rec.buffer.size, 3, 'strings and unavailable are skipped');

  // booleans on an interval entity: recorded by tick only
  put('hm', item('d2', 'on', false, { capability: 'switch' }));
  assert.strictEqual(rec.buffer.size, 3, 'interval entities ignore state events');
  clock.t += 20000; rec.tick(clock.t);
  assert.strictEqual(rec.buffer.size, 3, '20 s < 30 s interval');
  clock.t += 10000; rec.tick(clock.t);
  assert.strictEqual(rec.buffer.size, 4);
  // heartbeat for the unchanged on-change entity after 900 s
  put('hm', item('d1', 'temp', 21)); // available again, same value: not recorded
  assert.strictEqual(rec.buffer.size, 4);
  clock.t += 900000; rec.tick(clock.t);
  assert.strictEqual(rec.flush('t') > 0, true);
  const d2 = rawRows(rec, id('d2')).map((r) => r.v);
  assert.strictEqual(d2[0], 1, 'true -> 1');
  assert.ok(d2.includes(0), 'false -> 0');
  assert.ok(rawRows(rec, id('d1')).length >= 3, 'heartbeat added a row');
  assert.strictEqual(rec.series().find((s) => s.entityId === id('d1')).lastValue, 21);
  // after the flush the on-change decision falls back to series.last_value
  clock.t += 1000;
  const n = rec.buffer.size;
  put('hm', item('d1', 'temp', 21, { attrs: { y: 1 } }));
  assert.strictEqual(rec.buffer.size, n);
  assert.strictEqual(db.prepare('SELECT count(*) c FROM settings').get().c, 0, 'recorder never writes settings');
  rec.stop();
}

// --- CRUD persists in config.db, retention mirrored, reports rejected ----------------------------------------------
{
  const { rec, id, db, item, put } = setup();
  rec.start();
  const e = id('d1');
  const saved = rec.save({ entityId: e, retention: 'long' });
  assert.deepStrictEqual([saved.mode, saved.intervalS, saved.retention], ['on-change', 60, 'long']);
  assert.strictEqual(rec.store.getSeriesByKey(e).retention, 'long');
  rec.save({ entityId: e, mode: 'interval', intervalS: 120 });
  assert.strictEqual(db.prepare('SELECT interval_s FROM recorded_entities WHERE entity_id = ?').get(e).interval_s, 120);
  assert.strictEqual(rec.get(e).retention, 'long', 'unspecified fields keep their value');
  assert.strictEqual(rec.list().length, 1);
  assert.throws(() => rec.save({ entityId: e, intervalS: 5 }), /intervalS/);
  assert.throws(() => rec.save({ entityId: e, mode: 'x' }), /mode/);
  assert.throws(() => rec.save({ entityId: e, retention: 'forever' }), /retention/);
  assert.throws(() => rec.save({ entityId: 'nope' }), /unknown entity/);
  assert.throws(() => rec.save({ entityId: id('r1') }), /reports/);
  put('presence', item('any', 'home', true, { capability: 'presence', name: 'anyone' }));
  assert.throws(() => rec.save({ entityId: id('any') }), /presence is not recorded/);
  rec.tick(T0);
  rec.flush('t');
  rec.delete(e);
  assert.strictEqual(rec.list().length, 0);
  assert.strictEqual(rec.series().length, 1, 'history is kept');
  rec.deleteHistory(e);
  assert.strictEqual(rec.series().length, 0);
  // survives a restart
  rec.save({ entityId: e });
  rec.stop();
  rec.start();
  assert.strictEqual(rec.list().length, 1);
  assert.ok(rec.store.getSeriesByKey(e), 'start mirrors config into the store');
  rec.stop();
}

// --- corrupt file: renamed, fresh database, config.db untouched ---------------------------------------------------
{
  const { rec, file, dir, id, db } = setup();
  rec.save({ entityId: id('d1') });
  fs.writeFileSync(file, Buffer.alloc(4096, 'garbage'));
  rec.start();
  assert.strictEqual(rec.status().state, 'ok');
  assert.ok(rec.status().recreatedAt);
  assert.ok(fs.readdirSync(dir).some((f) => f.includes('.corrupt-')), 'old file kept as *.corrupt-<ISO>');
  rec.tick(T0);
  assert.strictEqual(rec.flush('t'), 1, 'recording works again');
  assert.strictEqual(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.strictEqual(db.prepare('SELECT count(*) c FROM recorded_entities').get().c, 1);
  assert.strictEqual(db.prepare('SELECT count(*) c FROM entities').get().c, 4);
  rec.stop();
}

// --- any other open error: 'off' ------------------------------------------------------------------------------
{
  class Broken { open() { throw new Error('EACCES nope'); } close() {} }
  const { rec } = setup({ StoreClass: Broken });
  rec.start();
  assert.strictEqual(rec.status().state, 'off');
  assert.match(rec.status().lastError, /EACCES/);
  rec.stop();
}

// --- disk full: degraded, buffer kept, resumes -------------------------------------------------------------------
{
  const { rec, id, clock } = setup();
  rec.start();
  rec.save({ entityId: id('d1'), mode: 'interval', intervalS: 10 });
  rec.tick(clock.t);
  assert.strictEqual(rec.flush('t'), 1);
  const pages = rec.store.db.prepare('PRAGMA page_count').get().page_count;
  rec.store.db.exec(`PRAGMA max_page_count=${pages}`);
  for (let i = 1; i <= 3000; i++) rec.buffer.add(id('d1'), Math.floor(T0 / 1000) + i, i * 1.5);
  assert.strictEqual(rec.flush('t'), 0);
  assert.strictEqual(rec.status().state, 'degraded');
  assert.strictEqual(rec.status().buffered, 3000, 'rows stay buffered');
  assert.ok(rec.status().lastError);
  rec.store.db.exec('PRAGMA max_page_count=1000000');
  assert.strictEqual(rec.flush('t'), 3000);
  assert.strictEqual(rec.status().state, 'ok');
  assert.strictEqual(rec.status().buffered, 0);
  rec.stop();
}

// --- write error and log-once ------------------------------------------------------------------------------------
{
  const { rec, id, clock, logs } = setup();
  rec.start();
  rec.save({ entityId: id('d1') });
  rec.tick(clock.t);
  rec.store.insertSamples = () => { throw new Error('disk on fire'); };
  assert.strictEqual(rec.flush('t'), 0);
  assert.strictEqual(rec.flush('t'), 0);
  assert.strictEqual(rec.status().buffered, 1);
  assert.strictEqual(logs.filter((l) => /disk on fire/.test(l[1])).length, 1, 'same error logged once');
  assert.strictEqual(rec.status().state, 'ok');
  // a corrupt error at runtime: failed, writes stop; reset() recovers
  rec.store.insertSamples = () => { throw new Error('database disk image is malformed'); };
  rec.flush('t');
  assert.strictEqual(rec.status().state, 'failed');
  assert.strictEqual(rec.flush('t'), 0);
  assert.ok(rec.maintenance('run').error);
  const before = rec.status().dropped;
  clock.t += 901000; rec.tick(clock.t);
  assert.strictEqual(rec.status().dropped, before + 1, 'rows while failed are dropped and counted');
  rec.reset();
  assert.strictEqual(rec.status().state, 'ok');
  assert.ok(fs.readdirSync(path.dirname(rec.file)).some((f) => f.includes('.bak-')));
  rec.tick(clock.t + 2000);
  assert.strictEqual(rec.flush('t'), 1);
  rec.stop();
}

// --- size cap -------------------------------------------------------------------------------------------------------
{
  const { rec, id, clock } = setup({ maxBytes: 1 });
  rec.start();
  assert.strictEqual(rec.status().state, 'full');
  rec.save({ entityId: id('d1'), mode: 'interval', intervalS: 10 });
  rec.buffer.add(id('d1'), 1, 1);
  rec.buffer.add(id('d1'), 2, 2);
  assert.strictEqual(rec.flush('t'), 0);
  assert.strictEqual(rec.status().dropped, 2, 'dropped and counted');
  rec.tick(clock.t);
  assert.strictEqual(rec.status().dropped, 3);
  assert.strictEqual(rec.status().buffered, 0);
  assert.ok(!rec.maintenance('run').error, 'prune keeps running');
  rec.maxBytes = 512 * 1024 * 1024;
  rec.buffer.add(id('d1'), 3, 3);
  assert.strictEqual(rec.flush('t'), 1);
  assert.strictEqual(rec.status().state, 'ok');
  rec.stop();
}

// --- maintenance runs in order and aggregates read the stitched tiers ---------------------------------------------
{
  const { rec, id, clock } = setup();
  rec.start();
  const k = id('d1');
  rec.save({ entityId: k });
  const base = Math.floor(T0 / 1000) - 5 * 3600;
  for (let i = 0; i < 10; i++) rec.buffer.add(k, base + i * 1800, i);
  const r = rec.maintenance('run');
  assert.strictEqual(r.written, 10);
  assert.ok(r.hours > 0);
  assert.strictEqual(rec.status().raw, 10);
  assert.ok(rec.status().rollupHourUntil > 0);
  assert.strictEqual(rec.aggregate(k, 'min', base, base + 5 * 3600), 0);
  assert.strictEqual(rec.aggregate(k, 'max', base, base + 5 * 3600), 9);
  assert.strictEqual(rec.aggregate(k, 'avg', base, base + 5 * 3600), 4.5);
  assert.strictEqual(rec.aggregate(k, 'delta', base, base + 5 * 3600), 9);
  assert.strictEqual(rec.aggregate('nothing', 'min', base, base + 5 * 3600), null);
  assert.strictEqual(rec.range(k, base, base + 5 * 3600, 'hour').reduce((a, x) => a + x.n, 0), 10);
  assert.ok(rec.maintenance('flush').written === 0);
  assert.ok(rec.maintenance('vacuum').vacuumed);
  rec.stop();
  void clock;
}

// --- isolation: a throwing record path must not reach the emitter ---------------------------------------------------------
{
  const { rec, bus, id, item, put } = setup();
  rec.start();
  rec.save({ entityId: id('d1') });
  rec.buffer.add = () => { throw new Error('buffer exploded'); };
  let later = 0;
  bus.on('state.changed', () => { later += 1; });
  assert.doesNotThrow(() => put('hm', item('d1', 'temp', 33)));
  assert.doesNotThrow(() => bus.emit('state.changed', { entityId: id('d1'), value: 1, available: true }));
  assert.ok(later >= 2, 'later listeners still run');
  rec.stop();
}

// --- RECORDER_DISABLED=1 (index.js does not start it): no file ---------------------------------------------------------------
{
  const { rec, file } = setup();
  if (process.env.RECORDER_DISABLED !== '1') { /* index.js skips start() when disabled; creating the recorder alone touches nothing */ }
  assert.strictEqual(fs.existsSync(file), false, 'constructing creates no file');
  assert.strictEqual(rec.status().state, 'off');
  rec.stop();
}

console.log('recorder-test: ok');
