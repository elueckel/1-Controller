'use strict';
// Performance pass, group 6 (heavy sync work): cached stats() counts, raw row cap on the history route,
// recorder flush-on-full deferred, backup integrity check in the worker (covered by backup-test).
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Recorder } = require('../lib/history/recorder');
const { TimeSeriesStore } = require('../lib/history/store');
const { createHistoryRoutes } = require('../lib/history/routes');

const T0 = Date.UTC(2026, 10, 21, 10, 0, 0);
const clock = { t: T0 };
const tick = () => new Promise((r) => setImmediate(r));
const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus, now: () => clock.t });
registry.sync('hm', [{ deviceId: 'P1', channelIndex: 0, field: 'v', capability: 'power', name: 'P1', unit: 'W', value: 1, attrs: {}, available: true }]);
const pid = registry.idFor('hm', 'P1', 0, 'v');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ph-'));
const rec = new Recorder({ db, bus, registry, file: path.join(dir, 'timeseries.db'), now: () => clock.t, flushMs: 1e9 });
rec.start();
rec.save({ entityId: pid, mode: 'interval', intervalS: 60, retention: 'standard' });

(async () => {
  const exact = () => { const c = (t) => rec.store.db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get().c; return { series: c('series'), raw: c('sample_raw'), hour: c('sample_hour'), day: c('sample_day') }; };
  const counts = () => { const s = rec.status(); return { series: s.series, raw: s.raw, hour: s.hour, day: s.day }; };
  assert.deepStrictEqual(counts(), exact());
  const nowSec = Math.floor(T0 / 1000);

  // stats(): counts come from the cache, refreshed by maintenance; bytes/watermarks stay live
  const calls = [];
  const realPrepare = rec.store.db.prepare.bind(rec.store.db);
  rec.store.db.prepare = (sql) => { if (/COUNT\(\*\)/.test(sql)) calls.push(sql); return realPrepare(sql); };
  for (let i = 0; i < 20; i++) rec.status();
  assert.strictEqual(calls.length, 0, 'status() does not scan the tables');
  for (let i = 0; i < 30; i++) rec.buffer.add(pid, nowSec - 7200 + i * 60, i);
  rec.flush('t');
  assert.strictEqual(counts().raw, 0, 'cached count lags until the next maintenance');
  rec.maintenance('run');
  assert.deepStrictEqual(counts(), exact(), 'maintenance refreshes the counts');
  assert.strictEqual(counts().raw, 30);
  assert.ok(counts().hour > 0);
  assert.ok(calls.length > 0, 'and that is where the scans happen');
  rec.store.db.prepare = realPrepare;
  const sid = rec.store.getSeriesByKey(pid).id;
  rec.store.deleteSeries(sid);
  assert.deepStrictEqual(counts(), exact(), 'deleteSeries drops the cache');
  assert.strictEqual(counts().raw, 0);
  rec.save({ entityId: pid, mode: 'interval', intervalS: 60, retention: 'standard' });

  // flush-on-full: deferred one turn, once, and the data still lands
  let flushes = 0;
  const realFlush = rec.flush.bind(rec);
  rec.flush = (reason) => { flushes++; return realFlush(reason); };
  for (let i = 0; i < 20500; i++) rec._add(pid, i, T0 + i * 1000);
  assert.strictEqual(flushes, 0, 'nothing flushed inside the handler that filled the buffer');
  assert.ok(rec.buffer.size >= 20000);
  await tick();
  assert.strictEqual(flushes, 1, 'exactly one deferred flush');
  assert.strictEqual(rec.buffer.size, 0);
  assert.strictEqual(exact().raw, 20500);
  // stop() cancels a queued flush and still writes the buffer once
  flushes = 0;
  for (let i = 0; i < 20001; i++) rec._add(pid, i, T0 + 30000000 + i * 1000);
  rec.stop();
  assert.strictEqual(flushes, 1, 'stop flushes itself, the queued one is cleared');
  await tick();
  assert.strictEqual(flushes, 1);

  // raw cap on the route
  const rec2 = new Recorder({ db, bus, registry, file: path.join(dir, 'ts2.db'), now: () => clock.t, flushMs: 1e9 });
  rec2.start();
  rec2.save({ entityId: pid, mode: 'interval', intervalS: 60, retention: 'standard' });
  const route = createHistoryRoutes({ recorder: rec2, aggregates: { list: () => [], get: () => null }, registry, db, energy: { settings: () => ({}), configured: () => false }, now: () => clock.t });
  const big = [];
  for (let i = 0; i < 50500; i++) big.push({ seriesKey: pid, t: nowSec - 86400 + i, v: i % 100 });
  rec2.store.insertSamples(big);
  const call = async (url) => {
    let out;
    const [u, q = ''] = url.split('?');
    await route({ method: 'GET' }, { writeHead() {}, end() {} }, { url: u, params: new URLSearchParams(q), rawBody: '', json: (o, status = 200) => { out = { status, o }; } });
    return out;
  };
  const P = `/api/v1/history/${encodeURIComponent(pid)}`;
  const win = (h) => `from=${T0 - h * 3600e3}&to=${T0}`;
  let r = await call(`${P}?${win(25)}&resolution=raw`);
  assert.strictEqual(r.status, 413, 'over 50000 raw rows');
  assert.match(r.o.error, /resolution=hour or day/);
  r = await call(`${P}?${win(25)}&resolution=hour`);
  assert.strictEqual(r.status, 200); assert.ok(r.o.points.length > 0);
  r = await call(`${P}?${win(25)}`); // auto picks hour for 25 h
  assert.strictEqual(r.status, 200);
  r = await call(`${P}?from=${T0 - 3600e3 * 18 - 1000 * 400}&to=${T0 - 3600e3 * 18 + 1000 * 40000}&resolution=raw`);
  assert.strictEqual(r.status, 200, 'a raw window below the cap is unchanged');
  assert.ok(r.o.points.length > 100);
  rec2.stop();
  console.log('perf-history: ok');
})().catch((e) => { console.error(e); process.exit(1); });
