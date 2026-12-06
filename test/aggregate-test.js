'use strict';
const assert = require('node:assert');
const { fold, hourlySteps, split } = require('../lib/history/aggregate');

const row = (t, o) => ({ t, mn: o.av, mx: o.av, n: 1, fv: o.av, lv: o.av, ...o });

// weighted avg, min, max; empty -> null
{
  const rows = [row(0, { av: 10, n: 1, mn: 5, mx: 12 }), row(3600, { av: 20, n: 3, mn: 18, mx: 30 })];
  assert.strictEqual(fold(rows, 'avg', {}), 17.5);
  assert.strictEqual(fold(rows, 'min', {}), 5);
  assert.strictEqual(fold(rows, 'max', {}), 30);
  assert.strictEqual(fold([], 'avg', {}), null);
  assert.throws(() => fold(rows, 'sum', {}), /unknown stat/);
}

// delta includes the step between buckets, and the baseline
{
  const rows = [row(0, { fv: 10, lv: 12 }), row(3600, { fv: 15, lv: 16 })];
  assert.strictEqual(fold(rows, 'delta', {}), 2 + 3 + 1, 'lv -> next fv is counted');
  assert.strictEqual(fold(rows, 'delta', { baseline: 9 }), 1 + 2 + 3 + 1);
  assert.deepStrictEqual(hourlySteps(rows, 9), [{ t: 0, delta: 3 }, { t: 3600, delta: 4 }]);
}

// counter reset: nothing added, the value after becomes the new baseline
{
  const rows = [row(0, { fv: 100, lv: 110 }), row(3600, { fv: 2, lv: 5 })];
  assert.strictEqual(fold(rows, 'delta', {}), 10 + 3);
  assert.deepStrictEqual(hourlySteps(rows, null), [{ t: 0, delta: 10 }, { t: 3600, delta: null }], 'a reset bucket is a gap');
  const inBucket = [row(0, { fv: 50, lv: 3 })];
  assert.strictEqual(hourlySteps(inBucket, null)[0].delta, null);
}

// integral over partial buckets: 1000 W for 30 min (window starts mid-bucket) + 2000 W for 1 h + 500 W for 15 min (now)
{
  const rows = [row(0, { av: 1000 }), row(3600, { av: 2000 }), row(7200, { av: 500 })];
  const v = fold(rows, 'integral', { fromSec: 1800, toSec: 99999, nowSec: 7200 + 900, bucketSec: 3600 });
  assert.strictEqual(v, 500 + 2000 + 125);
}

// split: baseline from the bucket that ended before the window
{
  const rows = [row(0, { lv: 7 }), row(3600, { lv: 8 }), row(7200, { lv: 9 })];
  const s = split(rows, 3600, 3600);
  assert.strictEqual(s.baseline, 7);
  assert.strictEqual(s.rows.length, 2);
}
console.log('aggregate-test: ok');
