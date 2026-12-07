'use strict';

// Bucketing, aggregation and retention -- all pure, no I/O, no clock of its
// own. Everything takes an explicit timestamp so the whole module is testable
// with `node test/downsample-test.js`.
//
// Three tiers, because they answer three different questions:
//
//   raw   every value as it arrived      "what exactly happened at 09:14?"
//   hour  min/avg/max per hour           "how did yesterday look?"
//   day   min/avg/max per local day      "how does this month compare?"
//
// Each tier keeps **min, avg and max**, not just the average. An hourly average
// hides the very peak someone opens a graph to look for -- the 2 kW spike that
// lasted four minutes disappears into a 180 W hour.
//
// Day buckets cut at **local** midnight, not UTC. A "Tagesverbrauch" chart that
// silently runs 01:00-01:00 in winter and 02:00-02:00 in summer would be wrong
// in a way nobody spots for months. The base image ships full ICU (verified in
// the container, not assumed), so Intl does the DST arithmetic.

const { dtf } = require('../core/astro');

const HOUR_SEC = 3600;
const DAY_SEC = 86400;

// ---------------------------------------------------------------------------
// Time zone handling
// ---------------------------------------------------------------------------

// Minutes east of UTC for `tz` at instant `ms`. Falls back to UTC for an
// unknown zone rather than throwing -- a bad timeZoneId from the HCU must not
// stop recording.
function tzOffsetMinutes(tz, ms) {
  if (!tz) return 0;
  try {
    const parts = dtf('off', tz, 'en-US', { timeZoneName: 'longOffset' }).formatToParts(new Date(ms)); // cached formatter: hot in rollups
    const name = (parts.find((p) => p.type === 'timeZoneName') || {}).value || '';
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
    if (!m) return 0; // "GMT" with no offset means UTC
    const sign = m[1] === '-' ? -1 : 1;
    return sign * (Number(m[2]) * 60 + Number(m[3]));
  } catch (_) {
    return 0;
  }
}

// Start of the local day containing `sec`, returned as a UTC epoch second.
//
// Two passes on purpose: the offset that applies at midnight is not always the
// offset that applies at `sec`. On the March switchover an evening reading is
// at +02:00 while its own midnight was still +01:00, and a single-pass
// calculation lands an hour into the previous day.
function localDayStart(sec, tz) {
  const ms = sec * 1000;
  let offset = tzOffsetMinutes(tz, ms);
  for (let pass = 0; pass < 2; pass++) {
    const localMs = ms + offset * 60000;
    const midnightLocalMs = Math.floor(localMs / 86400000) * 86400000;
    const guessUtcMs = midnightLocalMs - offset * 60000;
    const offsetAtGuess = tzOffsetMinutes(tz, guessUtcMs);
    if (offsetAtGuess === offset) return Math.floor(guessUtcMs / 1000);
    offset = offsetAtGuess;
  }
  // Both passes disagreed -- happens only inside the skipped hour of a DST
  // jump. Take the second result; being an hour off once a year beats looping.
  const localMs = ms + offset * 60000;
  return Math.floor((Math.floor(localMs / 86400000) * 86400000 - offset * 60000) / 1000);
}

function hourStart(sec) {
  return Math.floor(sec / HOUR_SEC) * HOUR_SEC;
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------

// The one place a value becomes a number, so the rules cannot drift apart.
//
// `Number()` alone is not enough and the difference is not academic: it turns
// null into 0, '' into 0 and [] into 0. A 0 that actually means "no reading"
// is worse than no point at all -- it draws the line down to the floor of the
// graph and reads as a real measurement. Booleans *are* converted, because a
// binary state (valve open, switch on) is a first-class series here and 1/0 is
// exactly how it should be stored.
function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// Wind direction is an angle: 350 and 10 average to 0, not 180. Buckets with
// `circular` use summed sin/cos and set mn = mx = av (a min-max band is
// meaningless across north). Buckets stored BEFORE this change keep the old
// linear mean outside the redo window (3 h hourly / 2 days daily); no recompute.
const RAD = Math.PI / 180;
function atan2Deg(sin, cos) {
  const d = Math.atan2(sin, cos) / RAD;
  const r = ((d % 360) + 360) % 360;
  return r >= 360 ? 0 : r;
}
// Mean direction in [0,360) of degree values; non-finite ignored, none -> null.
function circularMean(degs) {
  let s = 0; let c = 0; let n = 0;
  for (const d of degs) {
    if (typeof d !== 'number' || !Number.isFinite(d)) continue;
    s += Math.sin(d * RAD); c += Math.cos(d * RAD); n += 1;
  }
  return n ? atan2Deg(s, c) : null;
}

// Groups `{t, v}` samples into buckets. `keyFn` maps a timestamp to its bucket
// start, so the same function serves both the hour and the day tier.
//
// The average is weighted by count, not by duration. Values arrive on state
// change, so a value that held for 50 minutes carries the same weight as one
// that held for 10 -- imperfect, but a duration-weighted average needs the
// *next* sample to know how long a value held, which the last bucket never has.
// Min and max are exact either way, and they are what the extremes are read from.
// `fv`/`lv` (first value / last value) are tracked by the sample's own
// timestamp, not by insertion order -- this also makes the function robust to
// unsorted input, which it previously had no formal guarantee about. They
// feed counter/delta mode (see counterDelta below): the increase over a
// bucket is `lv - fv`, computed at display time, never stored as such.
function bucketize(samples, keyFn, { circular = false } = {}) {
  const buckets = new Map();
  for (const s of samples) {
    const v = toNumber(s.v);
    if (v === null) continue;
    const t = keyFn(s.t);
    let b = buckets.get(t);
    if (!b) { b = { t, mn: v, av: 0, mx: v, n: 0, sum: 0, sin: 0, cos: 0, fv: v, fvT: s.t, lv: v, lvT: s.t }; buckets.set(t, b); }
    if (v < b.mn) b.mn = v;
    if (v > b.mx) b.mx = v;
    b.sum += v;
    if (circular) { const r = v * RAD; b.sin += Math.sin(r); b.cos += Math.cos(r); }
    b.n += 1;
    if (s.t < b.fvT) { b.fv = v; b.fvT = s.t; }
    if (s.t >= b.lvT) { b.lv = v; b.lvT = s.t; }
  }
  const out = [];
  for (const b of buckets.values()) {
    if (circular) { const av = atan2Deg(b.sin, b.cos); out.push({ t: b.t, mn: av, av, mx: av, n: b.n, fv: b.fv, lv: b.lv }); continue; }
    out.push({ t: b.t, mn: b.mn, av: b.sum / b.n, mx: b.mx, n: b.n, fv: b.fv, lv: b.lv });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

// Merges already-aggregated rows into coarser ones. Used for hour -> day, where
// re-deriving from raw is impossible because raw is gone by then.
//
// The average of averages is weighted by each row's own sample count; ignoring
// `n` would let a bucket holding two samples count as much as one holding two
// hundred.
function mergeBuckets(rows, keyFn, { circular = false } = {}) {
  const buckets = new Map();
  for (const r of rows) {
    const t = keyFn(r.t);
    let b = buckets.get(t);
    if (!b) { b = { t, mn: r.mn, av: 0, mx: r.mx, n: 0, sum: 0, sin: 0, cos: 0, fv: r.fv, fvT: r.t, lv: r.lv, lvT: r.t }; buckets.set(t, b); }
    if (r.mn < b.mn) b.mn = r.mn;
    if (r.mx > b.mx) b.mx = r.mx;
    b.sum += r.av * r.n;
    if (circular) { const a = r.av * RAD; b.sin += Math.sin(a) * r.n; b.cos += Math.cos(a) * r.n; }
    b.n += r.n;
    if (r.t < b.fvT) { b.fv = r.fv; b.fvT = r.t; }
    if (r.t >= b.lvT) { b.lv = r.lv; b.lvT = r.t; }
  }
  const out = [];
  for (const b of buckets.values()) {
    if (circular && b.n) { const av = atan2Deg(b.sin, b.cos); out.push({ t: b.t, mn: av, av, mx: av, n: b.n, fv: b.fv, lv: b.lv }); continue; }
    out.push({ t: b.t, mn: b.mn, av: b.n ? b.sum / b.n : b.mn, mx: b.mx, n: b.n, fv: b.fv, lv: b.lv });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

// A bucket only stores its two endpoints, not every raw sample in between --
// so when the last reading is smaller than the first (a meter swap, a
// firmware reboot, a device's own daily reset landing a few seconds off the
// hour), the amount that had accumulated before the reset cannot be
// recovered from what is stored. Clamping to 0 or crediting the bucket with
// only the post-reset reading (`lv`) would draw a bar with a specific,
// confident number the data cannot support. This is exactly the call
// RRDtool's own COUNTER data source type makes: a decrease it cannot explain
// as a wraparound is reported as UNKNOWN for that one interval, not zero.
// `counterDelta()` returns `null` in this case, and the chart already
// renders null/missing buckets as an honest gap.
function counterDelta(fv, lv) {
  if (fv === null || fv === undefined || lv === null || lv === undefined) return null;
  if (lv < fv) return null; // reset inside the bucket -- see the comment above
  return lv - fv;
}

function counterDeltas(rows) {
  const out = [];
  for (const r of rows) {
    const delta = counterDelta(r.fv, r.lv);
    if (delta === null) continue;
    out.push({ t: r.t, av: delta, mn: delta, mx: delta });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

// Named policies rather than free-form numbers: three understandable choices
// beat six spin boxes whose interaction nobody can predict. `dayDays: null`
// means daily values are never deleted -- at three values a day that is a few
// kilobytes a year, so "keep forever" is an honest default rather than a trap.
// German -> English key mapping (fresh database, no legacy names):
//   standard -> standard   lang  -> long      sparsam -> lean
//   nurTage  -> daysOnly   roh3  -> raw3      roh7 -> raw7
//   roh14    -> raw14      roh30 -> raw30     alles -> all
const RETENTION = {
  standard: { rawDays: 7, hourDays: 90, dayDays: null },
  long: { rawDays: 30, hourDays: 730, dayDays: null },
  // 30 days of every value, then 1 or 6 more months of hourly values, then daily
  tier1m: { rawDays: 30, hourDays: 60, dayDays: null },
  tier6m: { rawDays: 30, hourDays: 210, dayDays: null },
  lean: { rawDays: 2, hourDays: 14, dayDays: null },
  daysOnly: { rawDays: 1, hourDays: 7, dayDays: null },
  // Raw-only, then gone entirely -- all three tiers share the same cutoff, so
  // nothing survives past it at any resolution (valve position, heating channel).
  raw3: { rawDays: 3, hourDays: 3, dayDays: 3 },
  raw7: { rawDays: 7, hourDays: 7, dayDays: 7 },
  raw14: { rawDays: 14, hourDays: 14, dayDays: 14 },
  raw30: { rawDays: 30, hourDays: 30, dayDays: 30 },
  all: { rawDays: null, hourDays: null, dayDays: null },
};

const DEFAULT_RETENTION = 'standard';

function retentionPolicy(name) {
  return RETENTION[name] || RETENTION[DEFAULT_RETENTION];
}

// Epoch second before which a tier may be pruned, or null for "keep everything".
function cutoffSec(policyName, tier, nowSec) {
  const p = retentionPolicy(policyName);
  const days = tier === 'raw' ? p.rawDays : tier === 'hour' ? p.hourDays : p.dayDays;
  if (days === null || days === undefined) return null;
  return nowSec - days * DAY_SEC;
}

// ---------------------------------------------------------------------------
// Choosing a tier for a query
// ---------------------------------------------------------------------------

// Which stored tier to read for a window, so a one-year chart does not try to
// pull a year of raw samples through the aggregator.
//
// The decision is by *bucket count*, not by window length: a series sampled
// every 30 seconds and one sampled hourly need different tiers for the same
// 24 h window. `maxPoints` is the chart's own downsample limit -- landing near
// it means the chart thins the series once, in memory, instead of the query
// dragging a hundred times more rows off the USB stick than it can draw.
function pickResolution(fromSec, toSec, maxPoints = 360) {
  const span = Math.max(1, toSec - fromSec);
  if (span / 60 <= maxPoints) return 'raw';       // up to ~6 h at one point a minute
  if (span / HOUR_SEC <= maxPoints) return 'hour'; // up to ~15 days
  return 'day';
}

// A <input type="date"> value is a calendar day, not an instant. Anchored
// at noon UTC before handing off to the existing localDayStart() -- noon
// UTC falls within the same calendar date in every real-world timezone
// (-12..+14), so this reuses the already-tested DST-safe midnight logic
// instead of duplicating it. `to` is clamped to `nowSec` so a range ending
// "today" reaches all the way to now rather than stopping at a midnight
// that hasn't happened yet.
function parseCustomRange(fromStr, toStr, tz, nowSec) {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromStr || '');
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toStr || '');
  if (!m1 || !m2) return null;
  const noonUtc = (m) => Math.floor(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12) / 1000);
  const fromSec = localDayStart(noonUtc(m1), tz);
  const toSec = Math.min(localDayStart(noonUtc(m2), tz) + DAY_SEC, nowSec);
  if (fromSec >= toSec) return null;
  return { fromSec, toSec };
}

module.exports = {
  HOUR_SEC,
  DAY_SEC,
  RETENTION,
  DEFAULT_RETENTION,
  tzOffsetMinutes,
  localDayStart,
  hourStart,
  toNumber,
  circularMean,
  bucketize,
  mergeBuckets,
  counterDelta,
  counterDeltas,
  retentionPolicy,
  cutoffSec,
  pickResolution,
  parseCustomRange,
};
