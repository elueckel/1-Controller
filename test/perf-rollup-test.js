'use strict';
// Performance pass, group 3: rollupHours/rollupDays query per series through the (series_id, t) primary key
// instead of scanning the tables. Output must be byte-identical to the old whole-table version, kept here
// as the reference implementation.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TimeSeriesStore, REDO_HOURS, REDO_DAYS } = require('../lib/history/store');
const ds = require('../lib/history/downsample');

const TZ = 'Europe/Berlin';
const sec = (iso) => Math.floor(Date.parse(iso) / 1000);
const UPSERT = (table) => `INSERT INTO ${table} (series_id, t, mn, av, mx, n, fv, lv) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(series_id, t) DO UPDATE SET mn = excluded.mn, av = excluded.av, mx = excluded.mx, n = excluded.n, fv = excluded.fv, lv = excluded.lv`;

// --- reference: the pre-optimisation code, verbatim apart from `this` -> `s`
function refRollupHours(s, nowSec) {
  const end = ds.hourStart(nowSec);
  const watermark = s.getMetaInt('rollup_hour_until', 0);
  const newMark = Math.max(watermark, end);
  const minRaw = s.db.prepare('SELECT MIN(t) AS t FROM sample_raw').get();
  if (!minRaw || minRaw.t === null) {
    if (newMark !== watermark) s.setMeta('rollup_hour_until', newMark);
    return 0;
  }
  let start = Math.max(ds.hourStart(minRaw.t), watermark - REDO_HOURS * ds.HOUR_SEC);
  const dirty = s._dirtyFrom();
  if (dirty !== null) start = Math.min(start, ds.hourStart(dirty));
  if (start >= end) return 0;
  const samples = s.db.prepare('SELECT series_id, t, v FROM sample_raw WHERE t >= ? AND t < ? ORDER BY series_id, t').all(start, end);
  const bySeries = new Map();
  for (const x of samples) {
    if (!bySeries.has(x.series_id)) bySeries.set(x.series_id, []);
    bySeries.get(x.series_id).push({ t: x.t, v: x.v });
  }
  const insert = s.db.prepare(UPSERT('sample_hour'));
  return s._tx(() => {
    let written = 0;
    for (const [seriesId, rows] of bySeries) {
      for (const b of ds.bucketize(rows, ds.hourStart)) { insert.run(seriesId, b.t, b.mn, b.av, b.mx, b.n, b.fv, b.lv); written += 1; }
    }
    s.setMeta('rollup_hour_until', newMark);
    return written;
  });
}
function refRollupDays(s, nowSec, timeZone) {
  const end = ds.localDayStart(nowSec, timeZone);
  const watermark = s.getMetaInt('rollup_day_until', 0);
  const newMark = Math.max(watermark, end);
  const minHour = s.db.prepare('SELECT MIN(t) AS t FROM sample_hour').get();
  if (!minHour || minHour.t === null) {
    if (newMark !== watermark) s.setMeta('rollup_day_until', newMark);
    return 0;
  }
  let start = Math.max(ds.localDayStart(minHour.t, timeZone), watermark - REDO_DAYS * ds.DAY_SEC);
  const dirty = s._dirtyFrom();
  if (dirty !== null) start = Math.min(start, ds.localDayStart(dirty, timeZone));
  if (start >= end) return 0;
  const rows = s.db.prepare('SELECT series_id, t, mn, av, mx, n, fv, lv FROM sample_hour WHERE t >= ? AND t < ? ORDER BY series_id, t').all(start, end);
  const bySeries = new Map();
  for (const r of rows) {
    if (!bySeries.has(r.series_id)) bySeries.set(r.series_id, []);
    bySeries.get(r.series_id).push(r);
  }
  const insert = s.db.prepare(UPSERT('sample_day'));
  return s._tx(() => {
    let written = 0;
    for (const [seriesId, seriesRows] of bySeries) {
      for (const b of ds.mergeBuckets(seriesRows, (t) => ds.localDayStart(t, timeZone))) { insert.run(seriesId, b.t, b.mn, b.av, b.mx, b.n, b.fv, b.lv); written += 1; }
    }
    s.setMeta('rollup_day_until', newMark);
    s.db.prepare("DELETE FROM meta WHERE k = 'dirty_from'").run();
    return written;
  });
}

const open = () => new TimeSeriesStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ac-roll-')), 'timeseries.db')).open();
const dump = (s) => JSON.stringify(['series', 'sample_raw', 'sample_hour', 'sample_day', 'meta'].map((t) =>
  s.db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()));

// deterministic pseudo-random
let seed = 7;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };

const A = open(); // new code
const B = open(); // reference
const both = (f) => { f(A); f(B); };
const SERIES = 40;
both((s) => { for (let i = 0; i < SERIES; i++) s.ensureSeries(`s${i}`, { retention: i % 5 === 0 ? 'short' : 'standard', nowSec: 1 }); });

const t0 = sec('2026-03-27T00:00:00Z'); // spans the 29 March DST change
const gen = (from, to, every, skip = 0) => {
  const rows = [];
  for (let i = 0; i < SERIES; i++) {
    if (i < skip) continue;
    for (let t = from + Math.floor(rnd() * every); t < to; t += every + Math.floor(rnd() * 30)) rows.push({ seriesKey: `s${i}`, t, v: Math.round(rnd() * 1000) / 10 });
  }
  return rows;
};
const same = (label) => assert.strictEqual(dump(A), dump(B), label);

// 0: empty store, then raw only in the current hour (old code returned 0 and left the watermark alone)
{
  let now = t0 + 1800;
  assert.strictEqual(A.rollupHours(now), refRollupHours(B, now)); same('empty');
  assert.strictEqual(A.rollupDays(now, TZ), refRollupDays(B, now, TZ)); same('empty days');
  const rows = gen(t0 + 1810, t0 + 3000, 300);
  both((s) => s.insertSamples(rows));
  now = t0 + 3100;
  assert.strictEqual(A.rollupHours(now), refRollupHours(B, now)); same('current hour only');
}

// 1..N: hourly maintenance over five days, late rows (dirty marker), a series that appears later, prune
let written = 0;
for (let h = 1; h <= 5 * 24; h++) {
  const from = t0 + 3600 * h;
  const rows = gen(from, from + 3600, 240, h > 48 ? 0 : 5 * (h % 3)); // some series quiet for a while
  if (h % 37 === 0) rows.push(...gen(from - 6 * 3600, from - 6 * 3600 + 1200, 600, 30)); // late rows behind the watermark
  both((s) => s.insertSamples(rows));
  const now = from + 3600 - 5;
  const [a, b] = [A.rollupHours(now), refRollupHours(B, now)];
  assert.strictEqual(a, b, `hours ${h}`);
  written += a;
  if (h % 6 === 0) assert.strictEqual(A.rollupDays(now, TZ), refRollupDays(B, now, TZ), `days ${h}`);
  if (h % 24 === 0) { const [p, q] = [A.prune(now), B.prune(now)]; assert.strictEqual(p, q); }
  if (h % 10 === 0) same(`step ${h}`);
}
same('after 5 days');
assert.ok(written > 1000);

// a rerun at the same time and a clock that went backwards
{
  const now = t0 + 3600 * 100;
  assert.strictEqual(A.rollupHours(now), refRollupHours(B, now));
  assert.strictEqual(A.rollupDays(now, TZ), refRollupDays(B, now, TZ));
  const back = t0 + 3600 * 20;
  assert.strictEqual(A.rollupHours(back), refRollupHours(B, back));
  assert.strictEqual(A.rollupDays(back, TZ), refRollupDays(B, back, TZ));
  same('rerun / clock back');
  assert.deepStrictEqual(A.range('s7', t0, t0 + 3600 * 118, 'day', TZ), B.range('s7', t0, t0 + 3600 * 118, 'day', TZ));
}

// timing: new vs old on a larger raw tier (printed only)
{
  const big = open(); const bigRef = open();
  for (const s of [big, bigRef]) for (let i = 0; i < 150; i++) s.ensureSeries(`b${i}`, { nowSec: 1 });
  const rows = [];
  for (let i = 0; i < 150; i++) for (let t = t0; t < t0 + 7 * 86400; t += 600) rows.push({ seriesKey: `b${i}`, t, v: i + (t % 97) });
  for (const s of [big, bigRef]) for (let k = 0; k < rows.length; k += 50000) s.insertSamples(rows.slice(k, k + 50000));
  const now = t0 + 7 * 86400;
  big.rollupHours(now); refRollupHours(bigRef, now); // first pass: the whole backlog
  big.rollupDays(now, TZ); refRollupDays(bigRef, now, TZ);
  assert.strictEqual(dump(big), dump(bigRef), 'backlog pass identical');
  const time = (f) => { const t = process.hrtime.bigint(); f(); return Number(process.hrtime.bigint() - t) / 1e6; };
  const n = now + 3600;
  const tNew = time(() => { big.rollupHours(n); big.rollupDays(n, TZ); });
  const tOld = time(() => { refRollupHours(bigRef, n); refRollupDays(bigRef, n, TZ); });
  assert.strictEqual(dump(big), dump(bigRef), 'steady-state pass identical');
  console.log(`  bench steady-state rollup over ${rows.length} raw rows: ${tOld.toFixed(1)} ms (old) -> ${tNew.toFixed(1)} ms (new)`);
  big.close(); bigRef.close();
}
A.close(); B.close();
console.log('perf-rollup: ok');
