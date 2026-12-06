'use strict';

const assert = require('assert');
const SunshineAccumulator = require('../../lib/climate/weather/SunshineAccumulator');

const TZ = 'UTC';
const HOUR = 3600000;
const TICK_MS = 20000; // the plugin's real warner-tick interval

// --- isSunshineActive: the WMO 120 W/m² threshold ---------------------------
assert.strictEqual(SunshineAccumulator.isSunshineActive(0), false);
assert.strictEqual(SunshineAccumulator.isSunshineActive(120), false, 'exactly at the threshold does not count');
assert.strictEqual(SunshineAccumulator.isSunshineActive(121), true);
assert.strictEqual(SunshineAccumulator.isSunshineActive(NaN), false, 'a non-finite reading is never sunshine');
assert.strictEqual(SunshineAccumulator.isSunshineActive(undefined), false, 'a missing reading is never sunshine');

// --- basic accumulation, at the plugin's real 20s tick interval -------------
const t0 = Date.UTC(2026, 7, 24, 10, 0);
let r = SunshineAccumulator.update(true, t0, TZ, null);
assert.strictEqual(r.hours, 0, 'the first call has no elapsed time to integrate over yet');

// 180 ticks of 20s = exactly one hour, well under the per-tick cap each time.
let now = t0;
for (let i = 0; i < 180; i++) {
  now += TICK_MS;
  r = SunshineAccumulator.update(true, now, TZ, r.state);
}
assert.ok(Math.abs(r.hours - 1) < 0.001, '180 real-cadence active ticks accumulate one hour');

// --- inactive periods do not accumulate -------------------------------------
r = SunshineAccumulator.update(false, now + TICK_MS, TZ, r.state);
assert.ok(Math.abs(r.hours - 1) < 0.001, 'a tick with the sun judged out does not add to the total');

// --- a large gap (restart, outage) must not be credited wholesale ----------
r = SunshineAccumulator.update(true, t0 + HOUR * 2.5, TZ, null); // fresh state, as after a restart
r = SunshineAccumulator.update(true, t0 + HOUR * 8.5, TZ, r.state); // 6h gap, all reported "active"
assert.ok(r.hours < 1, 'a multi-hour gap credited as sunshine is capped, not taken at face value');

// --- resets at the local calendar day boundary ------------------------------
const dayOne = Date.UTC(2026, 7, 24, 20, 0);
const dayTwo = Date.UTC(2026, 7, 25, 6, 0);
r = SunshineAccumulator.update(true, dayOne, TZ, null);
r = SunshineAccumulator.update(true, dayOne + HOUR, TZ, r.state);
assert.ok(r.hours > 0, 'accumulated some hours on day one');
r = SunshineAccumulator.update(true, dayTwo, TZ, r.state);
assert.strictEqual(r.hours, 0, 'crossing into a new local day resets the accumulator to zero');

console.log('SunshineAccumulator: all assertions passed');
