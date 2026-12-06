'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TimeSeriesStore } = require('../lib/history/store');

const TZ = 'Europe/Berlin';
const sec = (iso) => Math.floor(Date.parse(iso) / 1000);

function fresh() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ts-'));
  const file = path.join(dir, 'timeseries.db');
  return { store: new TimeSeriesStore(file).open(), file };
}
const rowsOf = (key, ts, v = 1) => ts.map((t) => ({ seriesKey: key, t, v }));
const total = (rows) => rows.reduce((a, r) => a + r.n, 0);

// --- WAL on, incremental auto_vacuum on ----------------------------------------
{
  const { store } = fresh();
  assert.strictEqual(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.strictEqual(store.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2);
  store.close();
}

// --- unknown series are dropped; last_value tracks the newest ---------------------
{
  const { store } = fresh();
  const a = store.ensureSeries('a');
  assert.strictEqual(store.ensureSeries('a').id, a.id);
  assert.strictEqual(store.ensureSeries('a', { retention: 'long', label: 'A' }).retention, 'long');
  assert.strictEqual(store.getSeriesById(a.id).retention, 'long', 'retention mirrored to the row');
  const written = store.insertSamples([
    { seriesKey: 'a', t: 100, v: 1 }, { seriesKey: 'zz', t: 100, v: 3 }, { seriesKey: 'a', t: 101, v: null }, { seriesKey: 'a', t: 90, v: 9 },
  ]);
  assert.strictEqual(written, 2);
  assert.strictEqual(store.getSeriesByKey('a').last_value, 1);
  store.close();
}

// --- hour peak survives, days cut at local midnight, rollup idempotent -------------
{
  const { store } = fresh();
  const s = store.ensureSeries('p');
  const day1 = sec('2026-07-14T22:00:00Z'); // local midnight, 15 July
  const rows = [];
  for (let h = 0; h < 48; h++) rows.push({ seriesKey: 'p', t: day1 + h * 3600 + 60, v: 100 });
  rows.push({ seriesKey: 'p', t: day1 + 5 * 3600 + 120, v: 2500 });
  store.insertSamples(rows);
  const now = day1 + 48 * 3600 + 7200;
  store.rollupHours(now);
  store.rollupDays(now, TZ);
  const spike = store.readSeries(s.id, 'hour', day1, day1 + 6 * 3600).find((r) => r.t === day1 + 5 * 3600);
  assert.strictEqual(spike.mx, 2500);
  assert.strictEqual(spike.n, 2);
  const days = store.readSeries(s.id, 'day', day1 - 86400, now);
  assert.strictEqual(days.length, 2);
  assert.strictEqual(days[0].t, day1, 'local midnight, not UTC');
  assert.strictEqual(days[0].mx, 2500);
  const before = JSON.stringify(days);
  store.rollupHours(now);
  store.rollupDays(now, TZ);
  assert.strictEqual(JSON.stringify(store.readSeries(s.id, 'day', day1 - 86400, now)), before, 'idempotent');
  store.close();
}

// --- a late value reaches the hour tier ----------------------------------------------
{
  const { store } = fresh();
  const s = store.ensureSeries('late');
  const base = sec('2026-07-15T00:00:00Z');
  store.insertSamples(rowsOf('late', [base + 60], 10));
  const now = base + 2 * 3600;
  store.rollupHours(now);
  store.insertSamples(rowsOf('late', [base + 120], 30));
  store.rollupHours(now);
  const b = store.readSeries(s.id, 'hour', base, base + 3600)[0];
  assert.strictEqual(b.n, 2);
  assert.strictEqual(b.mx, 30);
  store.close();
}

// --- prune before rollup keeps raw; after rollup it may go; 'all' keeps everything ---
{
  const { store } = fresh();
  const s = store.ensureSeries('r');
  const k = store.ensureSeries('keep', { retention: 'all' });
  const now = sec('2026-07-15T12:00:00Z');
  const old = now - 30 * 86400;
  store.insertSamples([...rowsOf('r', [old], 1), ...rowsOf('r', [now - 60], 2), ...rowsOf('keep', [now - 400 * 86400])]);
  store.prune(now);
  assert.strictEqual(store.readSeries(s.id, 'raw', 0, now).length, 2, 'not summarised yet: kept');
  store.rollupHours(now);
  store.prune(now);
  const left = store.readSeries(s.id, 'raw', 0, now);
  assert.strictEqual(left.length, 1);
  assert.strictEqual(left[0].t, now - 60);
  assert.strictEqual(store.readSeries(s.id, 'hour', 0, now).length, 2);
  assert.strictEqual(store.readSeries(k.id, 'raw', 0, now).length, 1, '"all" never prunes');
  store.close();
}

// --- raw-only preset prunes every tier at its window -----------------------------------
{
  const { store } = fresh();
  const s = store.ensureSeries('valve', { retention: 'raw3' });
  const now = sec('2026-07-15T12:00:00Z');
  store.insertSamples([...rowsOf('valve', [now - 10 * 86400], 1), ...rowsOf('valve', [now - 60], 2)]);
  store.rollupHours(now);
  store.rollupDays(now, TZ);
  store.prune(now);
  assert.strictEqual(store.readSeries(s.id, 'raw', 0, now).length, 1);
  assert.strictEqual(store.readSeries(s.id, 'day', 0, now).length, 0);
  store.deleteSeries(s.id);
  assert.strictEqual(store.getSeriesByKey('valve'), null);
  store.close();
}

// --- range() across the watermark: no double counting ----------------------------------
{
  const { store } = fresh();
  const s = store.ensureSeries('x');
  const day0 = sec('2026-07-12T22:00:00Z'); // local midnight 13 July
  const ts = [];
  for (let i = 0; i < 4 * 24 * 6; i++) ts.push(day0 + i * 600 + 5); // every 10 min for 4 days
  store.insertSamples(rowsOf('x', ts, 2));
  // roll up only the first 2.5 days, then add the rest as not yet rolled up
  const now = day0 + 2 * 86400 + 12 * 3600 + 100;
  store.rollupHours(now);
  store.rollupDays(now, TZ);
  const upTo = (t) => ts.filter((x) => x <= t).length;
  const to = day0 + 4 * 86400 - 1;
  for (const res of ['hour', 'day']) {
    const rows = store.range('x', day0, to, res, TZ);
    assert.strictEqual(total(rows), ts.length, `${res}: every sample counted once`);
    assert.deepStrictEqual(rows.map((r) => r.t), [...new Set(rows.map((r) => r.t))].sort((a, b) => a - b), `${res}: sorted, no duplicate buckets`);
  }
  assert.strictEqual(store.range('x', day0, to, 'day', TZ).length, 4);
  assert.strictEqual(store.range('x', day0, to, 'raw', TZ).length, ts.length);
  assert.strictEqual(total(store.range('x', day0, day0 + 3600 * 5, 'auto', TZ)), upTo(day0 + 3600 * 5));
  assert.deepStrictEqual(store.range('nope', 0, 10, 'hour', TZ), []);
  assert.ok(s);
  store.close();
}

// --- a failure inside a rollup leaves the watermark alone and prune deletes nothing ------
{
  const { store } = fresh();
  const s = store.ensureSeries('b');
  const now = sec('2026-07-15T12:00:00Z');
  store.insertSamples(rowsOf('b', [now - 30 * 86400, now - 20 * 86400, now - 60]));
  store.db.exec("CREATE TRIGGER boom BEFORE INSERT ON sample_hour BEGIN SELECT RAISE(ABORT,'boom'); END");
  assert.throws(() => store.rollupHours(now), /boom/);
  assert.strictEqual(store.getMetaInt('rollup_hour_until', 0), 0, 'watermark unchanged');
  store.prune(now);
  assert.strictEqual(store.readSeries(s.id, 'raw', 0, now).length, 3, 'nothing deleted after a failed compaction');
  assert.strictEqual(store.stats().hour, 0);
  store.db.exec('DROP TRIGGER boom');
  store.rollupHours(now);
  assert.ok(store.getMetaInt('rollup_hour_until', 0) > 0);
  store.close();
}

// --- crash between compaction and delete -------------------------------------------------
{
  const { store, file } = fresh();
  const s = store.ensureSeries('c');
  const now = sec('2026-07-15T12:00:00Z');
  const old = now - 30 * 86400;
  store.insertSamples(rowsOf('c', [old, now - 60]));
  store.rollupHours(now);
  store.close(); // "crash": no prune
  const again = new TimeSeriesStore(file).open();
  assert.strictEqual(again.readSeries(s.id, 'hour', 0, now).length, 2, 'hour rows present');
  assert.strictEqual(again.getMetaInt('rollup_hour_until', 0), sec('2026-07-15T12:00:00Z'));
  assert.strictEqual(again.readSeries(s.id, 'raw', 0, now).length, 2, 'raw intact');
  again.prune(now);
  const raw = again.readSeries(s.id, 'raw', 0, now);
  assert.deepStrictEqual(raw.map((r) => r.t), [now - 60], 'only the rolled-up old raw row went');
  again.close();
}

// --- dirty_from: a row far behind the watermark is rolled up and not pruned first -------------
{
  const { store } = fresh();
  const s = store.ensureSeries('d', { retention: 'raw3' });
  const base = sec('2026-07-15T00:00:00Z');
  store.insertSamples(rowsOf('d', [base + 60], 1));
  const now = base + 20 * 3600;
  store.rollupHours(now);
  store.rollupDays(now, TZ);
  const lateT = now - 10 * 3600 + 30; // 10 h behind the watermark, outside the redo window
  store.insertSamples(rowsOf('d', [lateT], 7));
  assert.strictEqual(store.getMetaInt('dirty_from'), lateT);
  // 5 days later the row would be prunable by age; dirty_from holds it
  const later = now + 5 * 86400;
  store.prune(later);
  assert.ok(store.readSeries(s.id, 'raw', 0, later).some((r) => r.t === lateT), 'not pruned while dirty');
  // maintenance order: rollups pick it up from dirty_from
  const next = now + 3 * 3600; // past local midnight, so the dirty day is complete
  store.rollupHours(next);
  const hb = store.readSeries(s.id, 'hour', ((lateT / 3600) | 0) * 3600, lateT)[0];
  assert.ok(hb && hb.n === 1 && hb.mx === 7, 'late row reached the hour tier');
  store.rollupDays(next, TZ);
  assert.strictEqual(store.getMeta('dirty_from'), null, 'cleared with the day commit');
  store.prune(later);
  assert.ok(!store.readSeries(s.id, 'raw', 0, later).some((r) => r.t === lateT), 'prunable after rollup');
  store.close();
}

// circular series (wind direction) rolls up around the compass; others stay linear
{
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ts-')), 'timeseries.db');
  const store = new TimeSeriesStore(file, { isCircular: (k) => k === 'wd' }).open();
  const s = store.ensureSeries('wd'); const p = store.ensureSeries('lin');
  const day1 = sec('2026-07-14T22:00:00Z');
  const rows = [];
  for (let h = 0; h < 48; h++) for (const k of ['wd', 'lin']) {
    rows.push({ seriesKey: k, t: day1 + h * 3600 + 60, v: 350 }, { seriesKey: k, t: day1 + h * 3600 + 120, v: 10 });
  }
  store.insertSamples(rows);
  const now = day1 + 48 * 3600 + 7200;
  const near0 = (x) => Math.min(x, 360 - x) < 1e-9;
  const hourRange = store.range('wd', day1, day1 + 3600, 'hour', TZ);
  assert.ok(near0(hourRange[0].av) && hourRange[0].mn === hourRange[0].av, 'range over raw');
  store.rollupHours(now);
  store.rollupDays(now, TZ);
  const h = store.readSeries(s.id, 'hour', day1, day1 + 3600)[0];
  assert.ok(near0(h.av) && h.mn === h.mx, 'hour rollup circular');
  assert.strictEqual(store.readSeries(p.id, 'hour', day1, day1 + 3600)[0].av, 180, 'hour rollup linear');
  const dd = store.readSeries(s.id, 'day', day1, day1 + 86400)[0];
  assert.ok(near0(dd.av) && dd.mn === dd.mx && dd.n === 48, 'day rollup circular');
  assert.strictEqual(store.readSeries(p.id, 'day', day1, day1 + 86400)[0].av, 180, 'day rollup linear');
  assert.ok(near0(store.range('wd', day1, day1 + 86400, 'day', TZ)[0].av));
  store.close();
}

console.log('history-store-test: ok');
