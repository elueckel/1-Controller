'use strict';

const assert = require('assert');
const d = require('../lib/history/downsample');

// --- local day boundaries, including both DST switches -----------------------
{
  const TZ = 'Europe/Berlin';
  const sec = (iso) => Math.floor(Date.parse(iso) / 1000);

  // Winter: local midnight is 23:00 UTC the day before.
  assert.strictEqual(
    d.localDayStart(sec('2026-01-15T12:00:00Z'), TZ),
    sec('2026-01-14T23:00:00Z'),
    'winter day start'
  );

  // Summer: local midnight is 22:00 UTC the day before.
  assert.strictEqual(
    d.localDayStart(sec('2026-07-15T12:00:00Z'), TZ),
    sec('2026-07-14T22:00:00Z'),
    'summer day start'
  );

  // The spring switchover is where a single-pass offset calculation breaks:
  // 20:00 local on 29 March is already +02:00, but that day began at +01:00.
  // Getting 23:00 UTC (not 22:00) is the whole point of the second pass.
  assert.strictEqual(
    d.localDayStart(sec('2026-03-29T18:00:00Z'), TZ),
    sec('2026-03-28T23:00:00Z'),
    'day start across the spring DST jump'
  );

  // Autumn switchover, the ambiguous hour: 02:30 local occurs twice.
  assert.strictEqual(
    d.localDayStart(sec('2026-10-25T12:00:00Z'), TZ),
    sec('2026-10-24T22:00:00Z'),
    'day start across the autumn DST jump'
  );

  // An unknown zone must degrade to UTC, not throw.
  assert.strictEqual(d.localDayStart(sec('2026-07-15T12:00:00Z'), 'Nowhere/Nothing'),
    sec('2026-07-15T00:00:00Z'), 'unknown zone falls back to UTC');
  assert.strictEqual(d.tzOffsetMinutes('Europe/Berlin', Date.parse('2026-07-15T12:00:00Z')), 120);
  assert.strictEqual(d.tzOffsetMinutes(null, Date.now()), 0);
}

// --- bucketize ---------------------------------------------------------------
{
  const samples = [
    { t: 3600, v: 10 }, { t: 3700, v: 30 }, { t: 3800, v: 20 },
    { t: 7200, v: 5 },
  ];
  const rows = d.bucketize(samples, d.hourStart);
  assert.strictEqual(rows.length, 2);
  assert.deepStrictEqual(
    { t: rows[0].t, mn: rows[0].mn, av: rows[0].av, mx: rows[0].mx, n: rows[0].n },
    { t: 3600, mn: 10, av: 20, mx: 30, n: 3 }
  );
  assert.strictEqual(rows[1].mx, 5);

  // A peak inside the bucket must survive aggregation -- this is the reason
  // min/max are stored at all.
  const spike = d.bucketize(
    [{ t: 0, v: 120 }, { t: 60, v: 2100 }, { t: 120, v: 130 }],
    d.hourStart
  );
  assert.strictEqual(spike[0].mx, 2100, 'peak must survive aggregation');
  assert.ok(spike[0].av < 900, 'average must not be dragged to the peak');

  assert.strictEqual(rows[0].fv, 10, 'fv is the earliest-timestamped sample');
  assert.strictEqual(rows[0].lv, 20, 'lv is the latest-timestamped sample');

  // Same samples, fed out of chronological order -- fv/lv must still be
  // picked by timestamp, not by input order.
  const shuffled = d.bucketize(
    [{ t: 3800, v: 20 }, { t: 3600, v: 10 }, { t: 3700, v: 30 }],
    d.hourStart
  );
  assert.strictEqual(shuffled[0].fv, 10, 'fv survives unsorted input');
  assert.strictEqual(shuffled[0].lv, 20, 'lv survives unsorted input');
}

// --- non-numeric values are dropped, never coerced ---------------------------
{
  const rows = d.bucketize(
    [{ t: 0, v: 5 }, { t: 10, v: null }, { t: 20, v: 'x' }, { t: 30, v: undefined }, { t: 40, v: 7 }],
    d.hourStart
  );
  assert.strictEqual(rows[0].n, 2, 'only the two real numbers count');
  assert.strictEqual(rows[0].mn, 5, 'null must not become a 0 reading');
}

// --- mergeBuckets weights by sample count ------------------------------------
{
  // 100 samples averaging 10, then 1 sample of 1000. An unweighted mean would
  // say 505; the true mean is 2000/101, about 19.8.
  const merged = d.mergeBuckets(
    [
      { t: 0, mn: 5, av: 10, mx: 15, n: 100, fv: 3, lv: 12 },
      { t: 3600, mn: 1000, av: 1000, mx: 1000, n: 1, fv: 1000, lv: 1000 },
    ],
    () => 0
  );
  assert.strictEqual(merged.length, 1);
  assert.ok(Math.abs(merged[0].av - 2000 / 101) < 1e-9, 'average of averages must be count-weighted');
  assert.strictEqual(merged[0].mn, 5);
  assert.strictEqual(merged[0].mx, 1000);
  assert.strictEqual(merged[0].fv, 3, 'fv is picked from the earlier row');
  assert.strictEqual(merged[0].lv, 1000, 'lv is picked from the later row');
}

// --- counterDelta / counterDeltas --------------------------------------------
{
  assert.strictEqual(d.counterDelta(10, 15), 5);
  assert.strictEqual(d.counterDelta(15, 3), null, 'a reset within the bucket is a gap, not a negative or zero');
  assert.strictEqual(d.counterDelta(null, 5), null);
  assert.strictEqual(d.counterDelta(5, undefined), null);

  assert.deepStrictEqual(
    d.counterDeltas([{ t: 1, fv: 0, lv: 5 }, { t: 2, fv: 8, lv: 3 }]),
    [{ t: 1, av: 5, mn: 5, mx: 5 }],
    'the reset row is dropped, not zeroed'
  );
}

// --- retention ---------------------------------------------------------------
{
  const now = 1_000_000_000;
  assert.strictEqual(d.cutoffSec('standard', 'raw', now), now - 7 * 86400);
  assert.strictEqual(d.cutoffSec('standard', 'hour', now), now - 90 * 86400);
  assert.strictEqual(d.cutoffSec('standard', 'day', now), null, 'daily values are kept');
  assert.strictEqual(d.cutoffSec('all', 'raw', now), null, '"all" never prunes');
  // An unknown name must not disable retention by accident.
  assert.strictEqual(d.cutoffSec('tippfehler', 'raw', now), now - 7 * 86400);

  for (const [name, hours] of [['tier1m', 60], ['tier6m', 210]]) {
    assert.deepStrictEqual(['raw', 'hour', 'day'].map((t) => d.cutoffSec(name, t, now)), [now - 30 * 86400, now - hours * 86400, null], name);
  }

  // The raw-only presets: for something like a valve position or a heating
  // channel, an hourly or daily average is not a meaningful summary, so all
  // three tiers share the same cutoff -- nothing survives past it at any
  // resolution, unlike every preset above where hour/day exist specifically
  // to outlive raw's own pruning.
  for (const [name, days] of [['raw3', 3], ['raw7', 7], ['raw14', 14], ['raw30', 30]]) {
    assert.strictEqual(d.cutoffSec(name, 'raw', now), now - days * 86400, `${name} raw`);
    assert.strictEqual(d.cutoffSec(name, 'hour', now), now - days * 86400, `${name} hour`);
    assert.strictEqual(d.cutoffSec(name, 'day', now), now - days * 86400, `${name} day`);
  }
}

// --- pickResolution ----------------------------------------------------------
{
  assert.strictEqual(d.pickResolution(0, 3600), 'raw', '1 h -> raw');
  assert.strictEqual(d.pickResolution(0, 24 * 3600), 'hour', '24 h -> hour');
  assert.strictEqual(d.pickResolution(0, 7 * 86400), 'hour', '7 d -> hour');
  assert.strictEqual(d.pickResolution(0, 365 * 86400), 'day', '1 year -> day');
  assert.strictEqual(d.pickResolution(5, 5), 'raw', 'degenerate window must not divide by zero');
}

// --- parseCustomRange --------------------------------------------------------
{
  const tz = 'Europe/Berlin';
  const now = d.localDayStart(Math.floor(Date.UTC(2026, 8, 20, 12) / 1000), tz) + 12 * 3600; // 2026-09-20 noon

  const r = d.parseCustomRange('2026-08-01', '2026-08-15', tz, now);
  assert.ok(r, 'a valid multi-day range parses');
  assert.strictEqual(r.fromSec, d.localDayStart(Date.UTC(2026, 7, 1, 12) / 1000, tz));
  assert.strictEqual(r.toSec, d.localDayStart(Date.UTC(2026, 7, 15, 12) / 1000, tz) + d.DAY_SEC);

  // `to` is today: clamp to `now`, not that day's midnight+1.
  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(now * 1000));
  const clamped = d.parseCustomRange(todayStr, todayStr, tz, now);
  assert.ok(clamped);
  assert.strictEqual(clamped.toSec, now, 'a range ending today reaches all the way to now');

  assert.strictEqual(d.parseCustomRange('2026-09-10', '2026-09-01', tz, now), null, 'from after to');
  assert.strictEqual(d.parseCustomRange('not-a-date', '2026-09-01', tz, now), null, 'unparseable from');
  assert.strictEqual(d.parseCustomRange('2026-09-01', 'not-a-date', tz, now), null, 'unparseable to');
  assert.strictEqual(d.parseCustomRange('', '', tz, now), null, 'empty strings');
  assert.strictEqual(d.parseCustomRange('2099-01-01', '2099-01-02', tz, now), null, 'wholly future range clamps to <= now');
}

// wind direction: circular mean (350 and 10 -> north, not 180)
{
  const near0 = (x) => Math.min(x, 360 - x) < 1e-9;
  assert.ok(near0(d.circularMean([350, 10])));
  assert.strictEqual(d.circularMean([]), null);
  assert.strictEqual(d.circularMean([NaN, 'x']), null);
  assert.ok(Math.abs(d.circularMean([90, NaN, 90]) - 90) < 1e-9);
  const key = () => 0;
  const S = [{ t: 1, v: 350 }, { t: 2, v: 10 }];
  const [c] = d.bucketize(S, key, { circular: true });
  assert.ok(near0(c.av) && c.mn === c.av && c.mx === c.av && c.n === 2 && c.fv === 350 && c.lv === 10);
  assert.strictEqual(d.bucketize(S, key)[0].av, 180, 'non-circular stays linear');
  // merge weights by n: 3 samples at 90 outweigh 1 at 180
  const m = d.mergeBuckets([{ t: 0, mn: 90, av: 90, mx: 90, n: 3, fv: 90, lv: 90 }, { t: 1, mn: 180, av: 180, mx: 180, n: 1, fv: 180, lv: 180 }], key, { circular: true })[0];
  assert.ok(Math.abs(m.av - 108.43494882292201) < 1e-6 && m.mn === m.av && m.mx === m.av && m.n === 4);
  const mn = d.mergeBuckets([{ t: 0, mn: 350, av: 350, mx: 350, n: 1, fv: 350, lv: 350 }, { t: 1, mn: 10, av: 10, mx: 10, n: 1, fv: 10, lv: 10 }], key)[0];
  assert.strictEqual(mn.av, 180);
}

console.log('downsample-test: ok');
