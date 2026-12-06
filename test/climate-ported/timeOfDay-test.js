'use strict';

const assert = require('assert');
const { parseTimeToMinutes, minutesToTime, localMinutesOfDay, addMinutes, laterTime } = require('../../lib/climate/weather/timeOfDay');

assert.strictEqual(parseTimeToMinutes('11:00'), 660);
assert.strictEqual(parseTimeToMinutes('00:00'), 0);
assert.strictEqual(parseTimeToMinutes('23:59'), 1439);
assert.strictEqual(parseTimeToMinutes('7:05'), 425, 'single-digit hour is accepted');
assert.strictEqual(parseTimeToMinutes(''), null, 'empty string is invalid');
assert.strictEqual(parseTimeToMinutes(null), null, 'non-string is invalid, not a crash');
assert.strictEqual(parseTimeToMinutes(undefined), null);
assert.strictEqual(parseTimeToMinutes('25:00'), null, 'out-of-range hour is rejected');
assert.strictEqual(parseTimeToMinutes('11:70'), null, 'out-of-range minute is rejected');
assert.strictEqual(parseTimeToMinutes('nonsense'), null);

assert.strictEqual(minutesToTime(660), '11:00');
assert.strictEqual(minutesToTime(0), '00:00');
assert.strictEqual(minutesToTime(1439), '23:59');

// addMinutes wraps past midnight — this is the exact case
// HeatWarning#effectiveForecastFromTime relies on (pollTime + 5min near
// midnight must not silently become an invalid or negative time).
assert.strictEqual(addMinutes('23:58', 5), '00:03', 'wraps past midnight');
assert.strictEqual(addMinutes('07:05', 5), '07:10');
assert.strictEqual(addMinutes('00:00', -5), '23:55', 'negative minutes wrap backwards too');
assert.strictEqual(addMinutes('bogus', 5), 'bogus', 'an unparseable input is returned unchanged, not crashed on');

assert.strictEqual(laterTime('08:00', '07:10'), '08:00');
assert.strictEqual(laterTime('06:00', '07:10'), '07:10');
assert.strictEqual(laterTime('09:00', '09:00'), '09:00', 'a tie keeps the first argument');
assert.strictEqual(laterTime('bogus', '07:10'), '07:10', 'an invalid first argument defers to the valid second');
assert.strictEqual(laterTime('07:10', 'bogus'), '07:10', 'an invalid second argument defers to the valid first');

// localMinutesOfDay: spot-check against a known instant in a known zone
// rather than the container's own clock, so this test is not itself
// timezone-dependent.
{
  // 2024-06-01T11:30:00Z is 13:30 in Europe/Berlin (CEST, UTC+2).
  const ms = Date.parse('2024-06-01T11:30:00Z');
  assert.strictEqual(localMinutesOfDay(ms, 'Europe/Berlin'), 13 * 60 + 30);
  assert.strictEqual(localMinutesOfDay(ms, 'UTC'), 11 * 60 + 30);
  assert.strictEqual(localMinutesOfDay(ms, null), 11 * 60 + 30, 'a missing timezone falls back to UTC, not a crash');
}

console.log('timeOfDay: all assertions passed');
