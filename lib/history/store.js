'use strict';

// Time-series storage (timeseries.db), on `node:sqlite`. Adapted from Advanced
// Reports' database.js.
//
// Three tiers, one table each (raw / hour / day), all `WITHOUT ROWID`: the
// primary key *is* (series_id, t), a plain table would store it twice.
// Timestamps are seconds inside the store (milliseconds in the APIs above it).
// The series key is the entity id, so history follows an entity through a
// later rebind.
//
// The rule everything follows: **compact first, delete second.** Rollups write
// their buckets and move the watermark in ONE transaction (both land or
// neither), and prune never deletes raw/hour rows that the watermark or the
// dirty marker say are not summarised yet.

const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');
const { migrate } = require('../core/db');
const ds = require('./downsample');

const TS_MIGRATIONS = [
  `CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE series (id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, label TEXT, unit TEXT, retention TEXT NOT NULL DEFAULT 'standard', first_seen INTEGER, last_seen INTEGER, last_value REAL);
  CREATE TABLE sample_raw (series_id INTEGER NOT NULL, t INTEGER NOT NULL, v REAL NOT NULL, PRIMARY KEY (series_id, t)) WITHOUT ROWID;
  CREATE TABLE sample_hour (series_id INTEGER NOT NULL, t INTEGER NOT NULL, mn REAL, av REAL, mx REAL, n INTEGER, fv REAL, lv REAL, PRIMARY KEY (series_id, t)) WITHOUT ROWID;
  CREATE TABLE sample_day (series_id INTEGER NOT NULL, t INTEGER NOT NULL, mn REAL, av REAL, mx REAL, n INTEGER, fv REAL, lv REAL, PRIMARY KEY (series_id, t)) WITHOUT ROWID;`,
];

// How far back each rollup pass re-computes: values can arrive late and would
// otherwise land in raw for an hour that was already summarised.
const REDO_HOURS = 3;
const REDO_DAYS = 2;

const UPSERT_BUCKET = (table) => `INSERT INTO ${table} (series_id, t, mn, av, mx, n, fv, lv) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(series_id, t) DO UPDATE SET mn = excluded.mn, av = excluded.av, mx = excluded.mx, n = excluded.n, fv = excluded.fv, lv = excluded.lv`;

class TimeSeriesStore {
  constructor(filePath, { log, isCircular } = {}) {
    this.filePath = filePath;
    this.isCircular = isCircular || (() => false); // series key -> true for angles (wind direction)
    this.log = log || (() => {});
    this.db = null;
    this.seriesCache = new Map(); // key -> row
    this._counts = null;          // stats() row counts, see refreshCounts()
  }

  open() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    this.db = new DatabaseSync(this.filePath);
    // auto_vacuum only takes effect before the first table exists, so it has to
    // precede WAL (which writes the header). Lets prune hand space back cheaply.
    this.db.exec('PRAGMA auto_vacuum = INCREMENTAL');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    migrate(this.db, TS_MIGRATIONS);
    this._loadSeriesCache();
    return this;
  }

  close() {
    if (this.db) { try { this.db.close(); } catch (_) { /* closing twice is fine */ } }
    this.db = null;
  }

  _tx(fn) {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch (_) { /* nothing open */ }
      throw err;
    }
  }

  // --- meta ----------------------------------------------------------------

  getMeta(key, fallback = null) {
    const row = this.db.prepare('SELECT v FROM meta WHERE k = ?').get(key);
    return row ? row.v : fallback;
  }

  setMeta(key, value) {
    this.db.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(key, String(value));
  }

  getMetaInt(key, fallback = 0) {
    const v = this.getMeta(key);
    const n = v === null ? NaN : Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  // --- series --------------------------------------------------------------

  _loadSeriesCache() {
    this.seriesCache.clear();
    for (const row of this.db.prepare('SELECT * FROM series').all()) this.seriesCache.set(row.key, row);
  }

  listSeries() {
    return this.db.prepare('SELECT * FROM series ORDER BY key').all();
  }

  getSeriesByKey(key) {
    return this.seriesCache.get(key) || null;
  }

  getSeriesById(id) {
    return this.db.prepare('SELECT * FROM series WHERE id = ?').get(id) || null;
  }

  // Registers a series the first time it is seen and returns its row. Later
  // calls mirror label/unit/retention (config.db is the source of truth for
  // those) into the row when they are given and differ.
  ensureSeries(key, { label = null, unit = null, retention = null, nowSec = null } = {}) {
    const existing = this.seriesCache.get(key);
    if (existing) {
      const sets = [];
      const args = [];
      for (const [col, val] of [['label', label], ['unit', unit], ['retention', retention]]) {
        if (val !== null && val !== existing[col]) { sets.push(`${col} = ?`); args.push(val); existing[col] = val; }
      }
      if (sets.length) this.db.prepare(`UPDATE series SET ${sets.join(', ')} WHERE id = ?`).run(...args, existing.id);
      return existing;
    }
    const now = nowSec === null ? Math.floor(Date.now() / 1000) : nowSec;
    this.db.prepare('INSERT INTO series (key, label, unit, retention, first_seen) VALUES (?, ?, ?, ?, ?)')
      .run(key, label, unit, retention || ds.DEFAULT_RETENTION, now);
    const row = this.db.prepare('SELECT * FROM series WHERE key = ?').get(key);
    this.seriesCache.set(key, row);
    return row;
  }

  // Removes a series and everything recorded for it ("stop recording" and
  // "throw away what was recorded" are different intents).
  deleteSeries(id) {
    this._tx(() => {
      for (const table of ['sample_raw', 'sample_hour', 'sample_day']) {
        this.db.prepare(`DELETE FROM ${table} WHERE series_id = ?`).run(id);
      }
      this.db.prepare('DELETE FROM series WHERE id = ?').run(id);
    });
    this._loadSeriesCache();
    this._counts = null;
  }

  // --- writing -------------------------------------------------------------

  // Writes a drained buffer as one transaction. Returns how many rows landed.
  // Rows for unknown series are dropped here, one gate for every caller.
  //
  // A row older than the hour watermark lands in an hour that was already
  // summarised; meta.dirty_from remembers the oldest such row (same
  // transaction) so the next rollups redo from there and prune keeps its hands
  // off. Without it, rows arriving later than the redo window after an outage
  // would never be rolled up and then be pruned.
  insertSamples(rows) {
    if (!rows.length) return 0;
    const insert = this.db.prepare('INSERT INTO sample_raw (series_id, t, v) VALUES (?, ?, ?) ON CONFLICT(series_id, t) DO UPDATE SET v = excluded.v');
    const touch = this.db.prepare('UPDATE series SET last_seen = ?, last_value = ? WHERE id = ?');
    const latest = new Map();
    let written = 0;

    this._tx(() => {
      const watermark = this.getMetaInt('rollup_hour_until', 0);
      let late = null;
      for (const row of rows) {
        const series = this.seriesCache.get(row.seriesKey);
        if (!series) continue;
        const v = ds.toNumber(row.v);
        if (v === null) continue;
        insert.run(series.id, row.t, v);
        written += 1;
        if (row.t < watermark && (late === null || row.t < late)) late = row.t;
        const prev = latest.get(series.id);
        if (!prev || row.t >= prev.t) latest.set(series.id, { t: row.t, v });
      }
      for (const [id, last] of latest) touch.run(last.t, last.v, id);
      if (late !== null) {
        const cur = this._dirtyFrom();
        if (cur === null || late < cur) this.setMeta('dirty_from', late);
      }
    });
    // after COMMIT: the cache is what every reader sees
    for (const series of this.seriesCache.values()) {
      const last = latest.get(series.id);
      if (last) { series.last_seen = last.t; series.last_value = last.v; }
    }
    return written;
  }

  _dirtyFrom() {
    const n = this.getMetaInt('dirty_from', NaN);
    return Number.isFinite(n) ? n : null;
  }

  // --- reading -------------------------------------------------------------

  // One series from one tier as `{t, mn, av, mx, n, fv, lv}`, oldest first.
  // Raw rows have no min/max of their own, so the single value fills all.
  readSeries(seriesId, tier, fromSec, toSec) {
    if (tier === 'raw') {
      return this.db.prepare(
        'SELECT t, v AS av, v AS mn, v AS mx FROM sample_raw WHERE series_id = ? AND t >= ? AND t <= ? ORDER BY t'
      ).all(seriesId, fromSec, toSec);
    }
    const table = tier === 'day' ? 'sample_day' : 'sample_hour';
    return this.db.prepare(
      `SELECT t, mn, av, mx, n, fv, lv FROM ${table} WHERE series_id = ? AND t >= ? AND t <= ? ORDER BY t`
    ).all(seriesId, fromSec, toSec);
  }

  // Stitches the tiers for one window without double counting. A bucket is only
  // read from the tier that owns its time span:
  //   day rows   t <  dayWM
  //   hour rows  [dayWM, hourWM)         (or [from, hourWM) for res 'hour')
  //   raw        t >= hourWM, bucketized by hour (not rolled up yet)
  // then merged to hours or local days. `res` raw returns the raw rows only.
  range(key, fromSec, toSec, res = 'auto', tz = null) {
    const series = this.seriesCache.get(key);
    if (!series) return [];
    if (res === 'auto') res = ds.pickResolution(fromSec, toSec);
    if (res === 'raw') {
      return this.readSeries(series.id, 'raw', fromSec, toSec)
        .map((r) => ({ t: r.t, mn: r.av, av: r.av, mx: r.av, n: 1, fv: r.av, lv: r.av }));
    }
    const hourWM = this.getMetaInt('rollup_hour_until', 0);
    const dayWM = this.getMetaInt('rollup_day_until', 0);
    const day = res === 'day';
    const from = day ? ds.localDayStart(fromSec, tz) : ds.hourStart(fromSec);

    const dayRows = day ? this.readSeries(series.id, 'day', from, Math.min(toSec, dayWM - 1)) : [];
    const hourFrom = day ? Math.max(from, dayWM) : from;
    const hourRows = this.readSeries(series.id, 'hour', hourFrom, Math.min(toSec, hourWM - 1));
    const rawRows = this.db.prepare('SELECT t, v FROM sample_raw WHERE series_id = ? AND t >= ? AND t <= ? ORDER BY t')
      .all(series.id, Math.max(from, hourWM), toSec);
    const circular = Boolean(this.isCircular(key));
    const fine = hourRows.concat(ds.bucketize(rawRows, ds.hourStart, { circular }));
    if (!day) return fine;
    return dayRows.concat(ds.mergeBuckets(fine, (t) => ds.localDayStart(t, tz), { circular }));
  }

  // --- rollup --------------------------------------------------------------

  // Distinct series ids of a tier by hopping the (series_id, t) primary key: one index seek per series
  // instead of a scan of the whole table.
  _seriesIds(table) {
    const next = this.db.prepare(`SELECT MIN(series_id) AS s FROM ${table} WHERE series_id > ?`);
    const ids = [];
    for (let last = Number.MIN_SAFE_INTEGER; ;) {
      const r = next.get(last);
      if (!r || r.s === null) return ids;
      ids.push(r.s);
      last = r.s;
    }
  }

  // MIN(t) of a tier without scanning it: the smallest t of each series is the first row of its PK range.
  _minT(table, ids) {
    const first = this.db.prepare(`SELECT MIN(t) AS t FROM ${table} WHERE series_id = ?`);
    let min = null;
    for (const id of ids) {
      const t = first.get(id).t;
      if (t !== null && (min === null || t < min)) min = t;
    }
    return min;
  }

  // Rows of one series from one tier in [start, end) via the primary key, oldest first.
  _window(table, cols, id, start, end) {
    return this.db.prepare(`SELECT ${cols} FROM ${table} WHERE series_id = ? AND t >= ? AND t < ? ORDER BY t`).all(id, start, end);
  }

  _circularId(seriesId) {
    for (const row of this.seriesCache.values()) if (row.id === seriesId) return Boolean(this.isCircular(row.key));
    return false;
  }

  // raw -> hour. Only complete hours: the hour in progress would be written now
  // and be wrong ten minutes later. Buckets and watermark commit together.
  rollupHours(nowSec) {
    const end = ds.hourStart(nowSec);
    const watermark = this.getMetaInt('rollup_hour_until', 0);
    const newMark = Math.max(watermark, end);
    // ponytail: still sync and one transaction. Yielding between series would let insertSamples land a row
    // in [watermark, end) after its series was summarised, and the watermark would then skip it for good.
    const ids = this._seriesIds('sample_raw');
    const minRaw = { t: this._minT('sample_raw', ids) };
    if (minRaw.t === null) {
      if (newMark !== watermark) this.setMeta('rollup_hour_until', newMark);
      return 0;
    }
    let start = Math.max(ds.hourStart(minRaw.t), watermark - REDO_HOURS * ds.HOUR_SEC);
    const dirty = this._dirtyFrom();
    if (dirty !== null) start = Math.min(start, ds.hourStart(dirty));
    if (start >= end) return 0;

    const insert = this.db.prepare(UPSERT_BUCKET('sample_hour'));
    return this._tx(() => {
      let written = 0;
      for (const seriesId of ids) { // ascending, like the old ORDER BY series_id
        const circular = this._circularId(seriesId);
        const rows = this._window('sample_raw', 't, v', seriesId, start, end);
        for (const b of ds.bucketize(rows, ds.hourStart, { circular })) {
          insert.run(seriesId, b.t, b.mn, b.av, b.mx, b.n, b.fv, b.lv);
          written += 1;
        }
      }
      this.setMeta('rollup_hour_until', newMark);
      return written;
    });
  }

  // hour -> day, at local midnight. Built from the hour tier rather than from
  // raw, because by the time a day is old enough to summarise its raw samples
  // may be gone. Clears dirty_from in the same commit: the hours were redone
  // by rollupHours just before, the days are redone here.
  rollupDays(nowSec, timeZone) {
    const end = ds.localDayStart(nowSec, timeZone);
    const watermark = this.getMetaInt('rollup_day_until', 0);
    const newMark = Math.max(watermark, end);
    const ids = this._seriesIds('sample_hour');
    const minHour = { t: this._minT('sample_hour', ids) };
    if (minHour.t === null) {
      if (newMark !== watermark) this.setMeta('rollup_day_until', newMark);
      return 0;
    }
    let start = Math.max(ds.localDayStart(minHour.t, timeZone), watermark - REDO_DAYS * ds.DAY_SEC);
    const dirty = this._dirtyFrom();
    if (dirty !== null) start = Math.min(start, ds.localDayStart(dirty, timeZone));
    if (start >= end) return 0;

    const insert = this.db.prepare(UPSERT_BUCKET('sample_day'));
    return this._tx(() => {
      let written = 0;
      for (const seriesId of ids) {
        const circular = this._circularId(seriesId);
        const seriesRows = this._window('sample_hour', 't, mn, av, mx, n, fv, lv', seriesId, start, end);
        for (const b of ds.mergeBuckets(seriesRows, (t) => ds.localDayStart(t, timeZone), { circular })) {
          insert.run(seriesId, b.t, b.mn, b.av, b.mx, b.n, b.fv, b.lv);
          written += 1;
        }
      }
      this.setMeta('rollup_day_until', newMark);
      this.db.prepare("DELETE FROM meta WHERE k = 'dirty_from'").run();
      return written;
    });
  }

  // --- retention -----------------------------------------------------------

  // Deletes what each series' own policy says may go, but never what is not
  // summarised yet: the raw cutoff is clamped to the hour watermark and
  // dirty_from, the hour cutoff to the day watermark and dirty_from. Both
  // watermarks are pulled back by the rollup redo window, because the next
  // rollup recomputes those buckets from what is still stored; deleting raw
  // inside the window would make the redo overwrite a bucket with a partial
  // one. Space freed is handed back with an incremental vacuum.
  prune(nowSec) {
    const hourWM = this.getMetaInt('rollup_hour_until', 0) - REDO_HOURS * ds.HOUR_SEC;
    const dayWM = this.getMetaInt('rollup_day_until', 0) - REDO_DAYS * ds.DAY_SEC;
    const dirty = this._dirtyFrom();
    const dirtyCap = dirty === null ? Infinity : dirty;
    const delRaw = this.db.prepare('DELETE FROM sample_raw WHERE series_id = ? AND t < ?');
    const delHour = this.db.prepare('DELETE FROM sample_hour WHERE series_id = ? AND t < ?');
    const delDay = this.db.prepare('DELETE FROM sample_day WHERE series_id = ? AND t < ?');

    const removed = this._tx(() => {
      let n = 0;
      for (const series of this.db.prepare('SELECT id, retention FROM series').all()) {
        const rawCut = ds.cutoffSec(series.retention, 'raw', nowSec);
        if (rawCut !== null) n += delRaw.run(series.id, Math.min(rawCut, hourWM, dirtyCap)).changes;
        const hourCut = ds.cutoffSec(series.retention, 'hour', nowSec);
        if (hourCut !== null) n += delHour.run(series.id, Math.min(hourCut, dayWM, dirtyCap)).changes;
        const dayCut = ds.cutoffSec(series.retention, 'day', nowSec);
        if (dayCut !== null) n += delDay.run(series.id, dayCut).changes;
      }
      return n;
    });
    this.db.exec('PRAGMA incremental_vacuum(2000)');
    return removed;
  }

  // Full VACUUM, for the admin action.
  vacuum() {
    this.db.exec('VACUUM');
  }

  // --- statistics ----------------------------------------------------------

  // Row counts are full table scans (sample_raw can hold millions of rows) and status() is polled by the admin
  // UI, so they are cached: refreshCounts() runs after every maintenance pass and deleteSeries() drops them.
  // Between two passes `raw` therefore lags the live table by what was flushed since; bytes/watermarks stay live.
  refreshCounts() {
    const count = (table) => this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
    this._counts = { series: count('series'), raw: count('sample_raw'), hour: count('sample_hour'), day: count('sample_day') };
    return this._counts;
  }

  // true when the raw tier holds more than `cap` rows for one series in [fromSec, toSec] (bounded scan, stops at cap + 1)
  rawExceeds(seriesKey, fromSec, toSec, cap) {
    const series = this.seriesCache.get(seriesKey);
    if (!series) return false;
    const r = this.db.prepare('SELECT COUNT(*) AS c FROM (SELECT 1 FROM sample_raw WHERE series_id = ? AND t >= ? AND t <= ? LIMIT ?)')
      .get(series.id, fromSec, toSec, cap + 1);
    return r.c > cap;
  }

  stats() {
    const counts = this._counts || this.refreshCounts();
    let bytes = 0;
    let walBytes = 0;
    try { bytes = fs.statSync(this.filePath).size; } catch (_) { /* not written yet */ }
    try { walBytes = fs.statSync(`${this.filePath}-wal`).size; } catch (_) { /* no WAL yet */ }
    return {
      bytes,
      walBytes,
      series: counts.series,
      raw: counts.raw,
      hour: counts.hour,
      day: counts.day,
      rollupHourUntil: this.getMetaInt('rollup_hour_until', 0),
      rollupDayUntil: this.getMetaInt('rollup_day_until', 0),
    };
  }
}

module.exports = { TimeSeriesStore, TS_MIGRATIONS, REDO_HOURS, REDO_DAYS };
