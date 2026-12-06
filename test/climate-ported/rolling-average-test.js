'use strict';

const assert = require('assert');
const RollingAverage = require('../../lib/climate/weather/RollingAverage');

// --- empty state -> null ----------------------------------------------------
let r = RollingAverage.update(15, null, 0, null);
assert.strictEqual(r.average, null, 'no numeric sample yet -> null average');

// --- a single sample equals itself ------------------------------------------
r = RollingAverage.update(15, 42, 0, null);
assert.strictEqual(r.average, 42);

// --- old samples get pruned past the window ---------------------------------
r = RollingAverage.update(10, 10, 0, null);
r = RollingAverage.update(10, 30, 5 * 60000, r.state);
assert.strictEqual(r.average, 20, 'both samples within the 10-minute window average to 20');
r = RollingAverage.update(10, 30, 11 * 60000, r.state); // first sample (t=0) now 11 min old
assert.strictEqual(r.average, 30, 'the sample older than the window is pruned, leaving only the fresh one');

// --- non-numeric / null / undefined values are skipped without crashing ----
r = RollingAverage.update(15, 50, 0, null);
r = RollingAverage.update(15, null, 1000, r.state);
r = RollingAverage.update(15, undefined, 2000, r.state);
r = RollingAverage.update(15, NaN, 3000, r.state);
r = RollingAverage.update(15, 'not a number', 4000, r.state);
assert.strictEqual(r.average, 50, 'non-numeric readings are skipped, not counted, and never crash');

// --- shrinking windowMinutes between calls prunes immediately ---------------
r = RollingAverage.update(30, 10, 0, null);
r = RollingAverage.update(30, 20, 10 * 60000, r.state);
assert.strictEqual(r.average, 15, 'both samples are within the original 30-minute window');
r = RollingAverage.update(5, 20, 10 * 60000, r.state); // window shrunk to 5 min, same instant, no new sample
assert.strictEqual(r.average, 20, 'shrinking the window prunes the now-too-old first sample immediately');

console.log('RollingAverage: all assertions passed');
