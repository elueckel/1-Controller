'use strict';

// Pure folding of bucket rows ({t, mn, av, mx, n, fv, lv}, t in seconds,
// ordered) into one number. The only place that defines what min/max/avg/
// delta/integral mean. A plain `sum` is deliberately not offered: with
// on-change recording the number of samples says nothing about the quantity.

const STATS = ['min', 'max', 'avg', 'delta', 'integral'];

// Increases of a counter across buckets. A step < 0 is a counter reset: it adds
// nothing and the value after it is the new baseline. Includes the increments
// *between* buckets (lv of one -> fv of the next), which per-bucket deltas miss.
function steps(rows, baseline) {
  let prev = baseline === undefined ? null : baseline;
  return rows.map((r) => {
    let sum = 0; let reset = false;
    for (const v of [r.fv, r.lv]) {
      if (prev !== null && prev !== undefined) { if (v - prev >= 0) sum += v - prev; else reset = true; }
      prev = v;
    }
    return { t: r.t, sum, reset };
  });
}

function hourlySteps(rows, baseline) {
  return steps(rows, baseline).map((s) => ({ t: s.t, delta: s.reset ? null : s.sum }));
}

// Splits rows fetched from one bucket before `fromSec` into the window rows and
// the baseline (lv of the last bucket that ended before the window).
function split(rows, fromSec, bucketSec) {
  let baseline = null;
  const inside = [];
  for (const r of rows) {
    if (r.t + bucketSec <= fromSec) baseline = r.lv; else inside.push(r);
  }
  return { rows: inside, baseline };
}

function fold(rows, stat, { fromSec = -Infinity, toSec = Infinity, nowSec = toSec, bucketSec = 3600, baseline = null, circular = false } = {}) {
  if (!STATS.includes(stat)) throw new Error(`unknown stat ${stat}`);
  if (!rows.length) return null;
  if (stat === 'min') return Math.min(...rows.map((r) => r.mn));
  if (stat === 'max') return Math.max(...rows.map((r) => r.mx));
  if (stat === 'avg') {
    const n = rows.reduce((a, r) => a + r.n, 0);
    if (circular) {
      if (!n) return null;
      const s = rows.reduce((a, r) => a + Math.sin(r.av * Math.PI / 180) * r.n, 0);
      const c = rows.reduce((a, r) => a + Math.cos(r.av * Math.PI / 180) * r.n, 0);
      return (Math.atan2(s, c) * 180 / Math.PI + 360) % 360;
    }
    return n ? rows.reduce((a, r) => a + r.av * r.n, 0) / n : null;
  }
  if (stat === 'delta') return steps(rows, baseline).reduce((a, s) => a + s.sum, 0);
  // integral: covered seconds of each bucket, clipped to the window and to now
  const limit = Math.min(toSec, nowSec);
  let sum = 0;
  rows.forEach((r, i) => {
    const next = i + 1 < rows.length ? rows[i + 1].t : Infinity;
    const end = Math.min(r.t + bucketSec, next, limit);
    sum += r.av * Math.max(0, end - Math.max(r.t, fromSec));
  });
  return sum / 3600;
}

module.exports = { STATS, fold, hourlySteps, split };
