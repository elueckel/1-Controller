'use strict';

// Records numeric entity states into timeseries.db.
//
// What is recorded (and how) lives in config.db (`recorded_entities`); the
// recorder only reads it and mirrors retention into series.retention. The
// samples go through a write buffer and are flushed in one transaction every
// few minutes, which is what keeps this off the USB stick's back.
//
// The recorder must never take the process down or slow the state path: the
// bus listener swallows everything (EventEmitter is synchronous, a throw would
// surface in registry._setState, connector sync and the rules path).

const fs = require('fs');
const { TimeSeriesStore } = require('./store');
const { WriteBuffer } = require('./writeBuffer');
const ds = require('./downsample');
const agg = require('./aggregate');

const TICK_MS = 10000;
const HEARTBEAT_MS = 900 * 1000;       // on-change entities: keeps hour buckets dense
const MAINTENANCE_MS = 3600 * 1000;
const FIRST_MAINTENANCE_MS = 300 * 1000;
const REOPEN_MS = 600 * 1000;
const FLUSH_MAX_ENTRIES = 20000;
const BUFFER_CAP = 50000;
const MODES = ['on-change', 'interval'];

const errCode = (err) => (typeof err.errcode === 'number' ? err.errcode & 0xff : null);
const isCorrupt = (err) => /not a database|malformed|corrupt/i.test(err.message) || errCode(err) === 11 || errCode(err) === 26;
const isFull = (err) => /database or disk is full/i.test(err.message) || errCode(err) === 13;

// booleans -> 1/0, finite numbers as is; strings and everything else are not recorded
function numeric(value) {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  return null;
}

class Recorder {
  constructor({
    db, bus, registry, file, log, getTimeZone, now = Date.now,
    flushMs = (Number(process.env.RECORDER_FLUSH_S) || 300) * 1000,
    maxBytes = (Number(process.env.RECORDER_MAX_MB) || 512) * 1024 * 1024,
    StoreClass = TimeSeriesStore,
  }) {
    this.db = db;
    this.bus = bus;
    this.registry = registry;
    this.file = file;
    this.log = log || (() => {});
    this.getTimeZone = getTimeZone || (() => 'UTC');
    this.now = now;
    this.flushMs = flushMs;
    this.maxBytes = maxBytes;
    this.StoreClass = StoreClass;
    this.store = null;
    this.buffer = new WriteBuffer({ maxEntries: BUFFER_CAP });
    this.recorded = new Map(); // entityId -> {mode, intervalS, retention}
    this.lastAt = new Map();   // entityId -> ms of the last recorded sample
    this.stateName = 'off';
    this.lastError = null;
    this.loggedError = null;
    this.recreatedAt = null;
    this.dropped = 0;
    this.lastFlushAt = null;
    this.started = false;
    this.timers = [];
    this.reopenTimer = null;
    this._onState = (e) => {
      try { this._onStateChanged(e); } catch (err) { this._logOnce(`record failed: ${err.message}`); }
    };
  }

  get state() { return this.stateName; }

  // --- lifecycle -------------------------------------------------------------

  start() {
    if (this.started) return;
    this.started = true;
    this._open();
    this.bus.on('state.changed', this._onState);
    const every = (fn, ms) => { const t = setInterval(() => { try { fn(); } catch (err) { this._logOnce(err.message); } }, ms); t.unref(); this.timers.push(t); };
    every(() => this.tick(this.now()), TICK_MS);
    every(() => this.flush('interval'), this.flushMs);
    every(() => this.maintenance('run'), MAINTENANCE_MS);
    const first = setTimeout(() => this.maintenance('run'), FIRST_MAINTENANCE_MS);
    first.unref();
    this.timers.push(first);
  }

  stop() {
    if (!this.started) return;
    this.started = false;
    this.bus.off('state.changed', this._onState);
    for (const t of this.timers) { clearInterval(t); clearTimeout(t); }
    this.timers = [];
    if (this.reopenTimer) { clearTimeout(this.reopenTimer); this.reopenTimer = null; }
    if (this._flushQueued) { clearImmediate(this._flushQueued); this._flushQueued = null; }
    try { this.flush('stop'); } catch (_) { /* nothing more to do */ }
    if (this.store) { this.store.close(); this.store = null; }
    this.stateName = 'off';
  }

  _stamp() { return new Date(this.now()).toISOString().replace(/[:.]/g, '-'); }

  // Moves timeseries.db{,-wal,-shm} aside as <file><suffix>-<ISO>.
  _moveAside(suffix) {
    const stamp = this._stamp();
    for (const ext of ['', '-wal', '-shm']) {
      try { fs.renameSync(this.file + ext, `${this.file}${ext}${suffix}-${stamp}`); } catch (_) { /* not there */ }
    }
  }

  _openStore() {
    const store = new this.StoreClass(this.file, { log: this.log, isCircular: (k) => this._circular(k) });
    try { return store.open(); } catch (err) { store.close(); throw err; }
  }

  _open() {
    let err = null;
    try {
      this.store = this._openStore();
    } catch (e) {
      err = e;
      if (isCorrupt(e)) {
        this.log(`timeseries.db is damaged (${e.message}); moved aside, starting a fresh one`, 'err');
        this._moveAside('.corrupt');
        try { this.store = this._openStore(); err = null; this.recreatedAt = this.now(); } catch (e2) { err = e2; }
      }
    }
    if (err) {
      this.store = null;
      this.stateName = 'off';
      this.lastError = err.message;
      this.log(`history unavailable, retry in 10 min: ${err.message}`, 'err');
      if (this.started && !this.reopenTimer) {
        this.reopenTimer = setTimeout(() => { this.reopenTimer = null; if (this.started && !this.store) this._open(); }, REOPEN_MS);
        this.reopenTimer.unref();
      }
      return;
    }
    this.stateName = 'ok';
    this.lastError = null;
    this.log(`history: recording to ${this.file}`);
    this._load();
    this._checkCap();
  }

  // config.db is the source of truth; mirror it into the store
  _load() {
    this.recorded.clear();
    for (const r of this.db.prepare('SELECT * FROM recorded_entities').all()) {
      this.recorded.set(r.entity_id, { mode: r.mode, intervalS: r.interval_s, retention: r.retention });
      this._ensureSeries(r.entity_id);
    }
  }

  _ensureSeries(entityId) {
    const cfg = this.recorded.get(entityId);
    if (!this.store || !cfg) return;
    const e = this.registry.get(entityId);
    this.store.ensureSeries(entityId, {
      label: e ? e.alias || e.name : null, unit: e && e.unit ? e.unit : null,
      retention: cfg.retention, nowSec: Math.floor(this.now() / 1000),
    });
  }

  _logOnce(msg) {
    this.lastError = msg;
    if (this.loggedError === msg) return;
    this.loggedError = msg;
    this.log(`history: ${msg}`, 'err');
  }

  // Classifies a runtime error; true when it was a known kind.
  _fail(err, what) {
    if (isCorrupt(err)) { this.stateName = 'failed'; this._logOnce(`${what}: database damaged, writes stopped (${err.message})`); return; }
    if (isFull(err)) { this.stateName = 'degraded'; this._logOnce(`${what}: disk full, rows stay buffered (${err.message})`); return; }
    this._logOnce(`${what}: ${err.message}`);
  }

  _size() {
    let n = 0;
    for (const ext of ['', '-wal']) { try { n += fs.statSync(this.file + ext).size; } catch (_) { /* absent */ } }
    return n;
  }

  // 'full' while file + WAL exceed the cap; recording resumes once under it
  _checkCap() {
    if (!this.store || this.stateName === 'failed' || this.stateName === 'off') return;
    const over = this._size() > this.maxBytes;
    if (over && this.stateName !== 'full') { this.stateName = 'full'; this._logOnce(`size cap reached, new samples are dropped`); }
    else if (!over && this.stateName === 'full') { this.stateName = 'ok'; this.loggedError = null; this.log('history: below the size cap again, recording resumes'); }
  }

  // --- recording -------------------------------------------------------------

  _add(entityId, v, nowMs) {
    if (this.stateName === 'failed' || this.stateName === 'full') { this.dropped += 1; return; }
    this.buffer.add(entityId, Math.floor(nowMs / 1000), v);
    this.lastAt.set(entityId, nowMs);
    if (this.buffer.size >= FLUSH_MAX_ENTRIES && !this._flushQueued) {
      // the transaction (20000 rows) must not run inside the state.changed handler that happened to fill the buffer;
      // the buffer holds up to 200000 entries, so the extra turn of the event loop loses nothing
      this._flushQueued = setImmediate(() => { this._flushQueued = null; this.flush('buffer full'); });
    }
  }

  _previous(entityId) {
    const buffered = this.buffer.latestOf(entityId);
    if (buffered !== undefined) return buffered;
    const s = this.store && this.store.getSeriesByKey(entityId);
    return s ? s.last_value : null;
  }

  _onStateChanged(e) {
    const cfg = this.recorded.get(e.entityId);
    if (!cfg || cfg.mode !== 'on-change' || e.available === false) return;
    const v = numeric(e.value);
    if (v === null) return;
    const prev = this._previous(e.entityId);
    if (prev !== null && prev !== undefined && prev === v) return;
    this._add(e.entityId, v, this.now());
  }

  tick(nowMs = this.now()) {
    try {
      for (const [id, cfg] of this.recorded) {
        const st = this.registry.getState(id);
        if (!st || st.available === false) continue;
        const v = numeric(st.value);
        if (v === null) continue;
        const age = nowMs - (this.lastAt.get(id) || 0);
        if (age >= (cfg.mode === 'interval' ? cfg.intervalS * 1000 : HEARTBEAT_MS)) this._add(id, v, nowMs);
      }
    } catch (err) { this._logOnce(`tick failed: ${err.message}`); }
  }

  // Writes the buffer as one transaction. On failure the rows go back.
  flush(reason = 'interval') {
    this._checkCap();
    if (!this.store || this.stateName === 'failed') return 0;
    const rows = this.buffer.drain();
    this.lastFlushAt = this.now();
    if (!rows.length) return 0;
    if (this.stateName === 'full') { this.dropped += rows.length; return 0; }
    try {
      const written = this.store.insertSamples(rows);
      if (this.stateName === 'degraded') this.stateName = 'ok';
      this.loggedError = null;
      this.log(`history flush (${reason}): ${written} values`);
      return written;
    } catch (err) {
      this.buffer.restore(rows);
      this._fail(err, `flush of ${rows.length} values failed`);
      return 0;
    }
  }

  // Order is not negotiable: flush, rollupHours, rollupDays, prune. A failing
  // step aborts the rest, so prune never runs after a failed compaction.
  maintenance(action = 'run') {
    if (!this.store || this.stateName === 'failed') return { error: `history is ${this.stateName}` };
    try {
      if (action === 'flush') return { written: this.flush('manual') };
      if (action === 'vacuum') { this.store.vacuum(); return { vacuumed: true }; }
      const nowSec = Math.floor(this.now() / 1000);
      const written = this.flush('maintenance');
      const hours = this.store.rollupHours(nowSec);
      const days = this.store.rollupDays(nowSec, this.getTimeZone());
      const pruned = this.store.prune(nowSec);
      this.store.refreshCounts();
      this._checkCap();
      if (hours || days || pruned) this.log(`history maintenance: ${hours} hour, ${days} day buckets, ${pruned} rows pruned`);
      this.bus.emit('history.maintenance', { hours, days, pruned });
      return { written, hours, days, pruned };
    } catch (err) {
      this._fail(err, 'maintenance failed');
      return { error: err.message };
    }
  }

  // Admin recovery from 'failed': the damaged file is kept as .bak-<ISO>.
  reset() {
    if (this.store) { this.store.close(); this.store = null; }
    this._moveAside('.bak');
    this.buffer.drain();
    this.lastAt.clear();
    this.loggedError = null;
    this._open();
    if (this.store) this.recreatedAt = this.now();
    return this.status();
  }

  // --- config (config.db) ------------------------------------------------------

  _row(r) {
    return { entityId: r.entity_id, mode: r.mode, intervalS: r.interval_s, retention: r.retention, createdAt: r.created_at, updatedAt: r.updated_at };
  }

  list() {
    return this.db.prepare('SELECT * FROM recorded_entities ORDER BY entity_id').all().map((r) => this._row(r));
  }

  get(entityId) {
    const r = this.db.prepare('SELECT * FROM recorded_entities WHERE entity_id = ?').get(entityId);
    return r ? this._row(r) : null;
  }

  save({ entityId, mode, intervalS, retention } = {}) {
    const e = this.registry.get(entityId);
    if (!e) throw new Error('unknown entity');
    if (e.connector === 'reports') throw new Error('entities of the reports connector cannot be recorded');
    if (e.connector === 'presence') throw new Error('presence is not recorded: no movement history');
    const old = this.get(entityId);
    mode = mode || (old && old.mode) || 'on-change';
    intervalS = intervalS === undefined ? (old ? old.intervalS : 60) : intervalS;
    retention = retention || (old && old.retention) || ds.DEFAULT_RETENTION;
    if (!MODES.includes(mode)) throw new Error('mode must be on-change or interval');
    if (!Number.isInteger(intervalS) || intervalS < 10 || intervalS > 3600) throw new Error('intervalS must be a whole number from 10 to 3600');
    if (!Object.prototype.hasOwnProperty.call(ds.RETENTION, retention)) throw new Error(`unknown retention ${retention}`);
    const ts = this.now();
    this.db.prepare(`INSERT INTO recorded_entities (entity_id, mode, interval_s, retention, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(entity_id) DO UPDATE SET mode = excluded.mode, interval_s = excluded.interval_s, retention = excluded.retention, updated_at = excluded.updated_at`)
      .run(entityId, mode, intervalS, retention, ts, ts);
    this.recorded.set(entityId, { mode, intervalS, retention });
    try { this._ensureSeries(entityId); } catch (err) { this._fail(err, 'series update failed'); }
    return this.get(entityId);
  }

  // Stops recording; the history stays.
  delete(entityId) {
    this.db.prepare('DELETE FROM recorded_entities WHERE entity_id = ?').run(entityId);
    this.recorded.delete(entityId);
    this.lastAt.delete(entityId);
  }

  deleteHistory(entityId) {
    if (!this.store) throw new Error('history is not available');
    this.flush('delete');
    const s = this.store.getSeriesByKey(entityId);
    if (s) this.store.deleteSeries(s.id);
    if (this.recorded.has(entityId)) this._ensureSeries(entityId);
  }

  // --- reading -----------------------------------------------------------------

  series() {
    if (!this.store) return [];
    return this.store.listSeries().map((s) => ({
      entityId: s.key, label: s.label, unit: s.unit, retention: s.retention,
      firstSeen: s.first_seen === null ? null : s.first_seen * 1000,
      lastSeen: s.last_seen === null ? null : s.last_seen * 1000,
      lastValue: s.last_value, recorded: this.recorded.has(s.key),
    }));
  }

  // Seconds in, rows out: {t (s), mn, av, mx, n, fv, lv}. Rows still in the
  // write buffer (at most one flush interval) are not included.
  range(entityId, fromSec, toSec, res = 'auto') {
    if (!this.store) return [];
    return this.store.range(entityId, fromSec, toSec, res, this.getTimeZone());
  }

  _circular(entityId) { return ((this.registry.get(entityId) || {}).capability) === 'windDirection'; }

  rawExceeds(entityId, fromSec, toSec, cap) { return Boolean(this.store) && this.store.rawExceeds(entityId, fromSec, toSec, cap); }

  // One of aggregate.STATS over a window, or null without data. Hour buckets up
  // to 48 h, day buckets beyond; one extra bucket before `from` is the baseline
  // of the counter delta.
  aggregate(entityId, stat, fromSec, toSec, nowSec = Math.floor(this.now() / 1000)) {
    if (!agg.STATS.includes(stat)) throw new Error(`unknown stat ${stat}`);
    const hourly = toSec - fromSec <= 48 * 3600;
    const bucketSec = hourly ? 3600 : 86400;
    const { rows, baseline } = agg.split(this.range(entityId, fromSec - bucketSec, toSec, hourly ? 'hour' : 'day'), fromSec, bucketSec);
    return agg.fold(rows, stat, { fromSec, toSec, nowSec, bucketSec, baseline, circular: this._circular(entityId) });
  }

  status() {
    let st = { bytes: 0, walBytes: 0, series: 0, raw: 0, hour: 0, day: 0, rollupHourUntil: 0, rollupDayUntil: 0 };
    if (this.store) {
      try { st = this.store.stats(); } catch (err) { this._fail(err, 'stats failed'); }
    }
    return {
      state: this.stateName, lastError: this.lastError, recreatedAt: this.recreatedAt,
      bytes: st.bytes, walBytes: st.walBytes, series: st.series, raw: st.raw, hour: st.hour, day: st.day,
      buffered: this.buffer.size, dropped: this.dropped + this.buffer.droppedTotal, lastFlushAt: this.lastFlushAt,
      rollupHourUntil: st.rollupHourUntil, rollupDayUntil: st.rollupDayUntil,
    };
  }
}

module.exports = { Recorder };
