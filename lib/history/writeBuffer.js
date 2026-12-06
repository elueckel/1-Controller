'use strict';

// In-memory buffer between "a value arrived" and "a value is on disk".
//
// This is the piece that protects the USB stick. The HCU runs its plugin
// containers from a USB drive (Connect-API doc, chapter 4) and /data lives on
// it, so an event-driven plugin that wrote every incoming value straight
// through would put tens of thousands of small writes a day on flash storage
// that was never meant for it. Values collect here and go to disk as one
// transaction every few minutes -- roughly 300 writes a day instead of 50 000.
//
// The cost is stated plainly rather than hidden: a power cut loses whatever is
// still in the buffer, at most one flush interval. For measurement history that
// is the right trade; for anything that must survive a power cut, it would not be.
//
// Pure: no timers, no I/O. The caller decides when to flush, which is what makes
// it testable with `node test/write-buffer-test.js`.

// A hard ceiling so a database that cannot be written to -- full disk, unplugged
// stick -- cannot grow the buffer until the container is OOM-killed. At ~40
// series this is many hours of headroom; past it, the oldest entries go first,
// because a graph missing its oldest few minutes beats a plugin that dies.
const MAX_ENTRIES = 200000;

class WriteBuffer {
  constructor({ maxEntries = MAX_ENTRIES } = {}) {
    this.maxEntries = maxEntries;
    // Insertion-ordered, keyed by series+timestamp: a Map preserves order, so
    // dropping "the oldest" on overflow is just taking the first key.
    this.entries = new Map();
    // Newest value per series, maintained as values arrive.
    //
    // Computed datapoints need "what does this series read right now", and the
    // answer has to include what is still buffered -- reading only the database
    // would use the value from before the last flush and lag a whole interval
    // behind. Scanning `entries` for it would be O(n) per lookup on a buffer
    // that holds up to 200 000 rows, once per formula variable, every cycle.
    this.latest = new Map();
    this.droppedTotal = 0;
  }

  // The newest buffered value for a series, or undefined if it has none.
  // Survives a drain deliberately: after a flush the value is on disk and
  // still current, and forgetting it would make every computed datapoint miss
  // one cycle after every flush.
  latestOf(seriesKey) {
    const entry = this.latest.get(seriesKey);
    return entry ? entry.v : undefined;
  }

  // Later values for the same series and second replace earlier ones instead of
  // both being written. Two events in the same second are the same reading as
  // far as a chart is concerned, and the raw table's primary key would reject
  // the duplicate anyway.
  add(seriesKey, tSec, value) {
    const t = Math.floor(tSec);
    const key = `${seriesKey}\u0000${t}`;
    if (this.entries.has(key)) this.entries.delete(key); // re-insert to keep order honest
    this.entries.set(key, { seriesKey, t, v: value });
    // Only when this really is the newest reading: a value backfilled with an
    // older timestamp must not become "the current value".
    const known = this.latest.get(seriesKey);
    if (!known || t >= known.t) this.latest.set(seriesKey, { t, v: value });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
      this.droppedTotal += 1;
    }
  }

  get size() {
    return this.entries.size;
  }

  // Returns everything and empties the buffer. The caller writes the returned
  // rows; if that write throws, it can hand them back with restore().
  drain() {
    const rows = Array.from(this.entries.values());
    this.entries.clear();
    return rows;
  }

  // Puts drained rows back after a failed write, so a transient disk error
  // costs a retry rather than the data. Existing (newer) entries win, since
  // they are the more recent reading for that series and second.
  restore(rows) {
    for (const row of rows) {
      const key = `${row.seriesKey}\u0000${row.t}`;
      if (!this.entries.has(key)) this.entries.set(key, row);
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      this.entries.delete(oldest);
      this.droppedTotal += 1;
    }
  }
}

module.exports = { WriteBuffer, MAX_ENTRIES };
