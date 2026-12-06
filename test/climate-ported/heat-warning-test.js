'use strict';

const assert = require('assert');
const HeatWarning = require('../../lib/climate/weather/HeatWarning');

const TZ = 'Europe/Berlin';
// currentTriggerFromTime/forecastEligibleFromTime are '00:00' here so the
// existing scenarios below (unrelated to the time gates themselves) trigger
// at whatever hour they already use — the time-gate behavior gets its own
// dedicated cases further down.
const config = {
  currentThresholdC: 25, currentTriggerFromTime: '00:00',
  useForecastHigh: true, forecastHighThresholdC: 28,
  resetTime: '23:00',
};
const ALWAYS_ELIGIBLE = '00:00';

function atLocal(y, mo, d, h, mi) {
  // Europe/Berlin in August is UTC+2 (CEST); building the UTC instant directly
  // keeps this independent of the host machine's own timezone.
  return Date.UTC(y, mo - 1, d, h - 2, mi);
}

// --- the plain current-value trigger ---------------------------------------
let r = HeatWarning.update(config, 20, null, atLocal(2026, 8, 22, 12, 0), TZ, ALWAYS_ELIGIBLE, null);
assert.strictEqual(r.active, false, 'below the current-value threshold does not trigger');

r = HeatWarning.update(config, 26, null, atLocal(2026, 8, 22, 15, 0), TZ, ALWAYS_ELIGIBLE, r.state);
assert.strictEqual(r.active, true, 'exceeding the current-value threshold triggers');
assert.strictEqual(r.state.triggerKind, 'current');
assert.strictEqual(r.state.triggerValue, 26);
assert.strictEqual(r.state.triggeredAtMs, atLocal(2026, 8, 22, 15, 0));

// --- latching: does not clear when the reading drops back down, and the
// original trigger reason stays frozen rather than tracking the live value -
r = HeatWarning.update(config, 18, null, atLocal(2026, 8, 22, 20, 0), TZ, ALWAYS_ELIGIBLE, r.state);
assert.strictEqual(r.active, true, 'stays active for the rest of the day even once the reading cools');
assert.strictEqual(r.state.triggerValue, 26, 'the reason stays frozen at the original trigger value, not the live reading');

// --- resets at 23:00 local, not at midnight ---------------------------------
r = HeatWarning.update(config, 18, null, atLocal(2026, 8, 22, 22, 59), TZ, ALWAYS_ELIGIBLE, r.state);
assert.strictEqual(r.active, true, 'still active one minute before the reset');
r = HeatWarning.update(config, 18, null, atLocal(2026, 8, 22, 23, 0), TZ, ALWAYS_ELIGIBLE, r.state);
assert.strictEqual(r.active, false, 'resets at 23:00 local time');
assert.strictEqual(r.state.triggerKind, null, 'the reason is cleared on reset, not left stale');

// --- resetTime is configurable -----------------------------------------------
{
  const earlyReset = { ...config, resetTime: '21:00' };
  let er = HeatWarning.update(earlyReset, 26, null, atLocal(2026, 8, 22, 15, 0), TZ, ALWAYS_ELIGIBLE, null);
  assert.strictEqual(er.active, true);
  er = HeatWarning.update(earlyReset, 18, null, atLocal(2026, 8, 22, 20, 59), TZ, ALWAYS_ELIGIBLE, er.state);
  assert.strictEqual(er.active, true, 'still active one minute before a custom reset time');
  er = HeatWarning.update(earlyReset, 18, null, atLocal(2026, 8, 22, 21, 0), TZ, ALWAYS_ELIGIBLE, er.state);
  assert.strictEqual(er.active, false, 'resets at the configured custom time');
}

// --- the forecast-high trigger ----------------------------------------------
r = HeatWarning.update(config, 18, { value: 30, date: '2026-08-23' }, atLocal(2026, 8, 23, 8, 0), TZ, ALWAYS_ELIGIBLE, null);
assert.strictEqual(r.active, true, "today's forecast high above threshold triggers on its own");
assert.strictEqual(r.state.triggerKind, 'forecastHigh');
assert.strictEqual(r.state.triggerValue, 30);

r = HeatWarning.update(config, 18, { value: 27, date: '2026-08-23' }, atLocal(2026, 8, 23, 8, 0), TZ, ALWAYS_ELIGIBLE, null);
assert.strictEqual(r.active, false, 'forecast high below threshold does not trigger');

// --- the conflict the feature was explicitly asked to avoid: a forecast that
// still carries YESTERDAY's date must never be read as "today's" forecast,
// e.g. in the window between the reset and the next scheduled poll. ---------
r = HeatWarning.update(config, 18, { value: 35, date: '2026-08-22' }, atLocal(2026, 8, 23, 0, 30), TZ, ALWAYS_ELIGIBLE, null);
assert.strictEqual(r.active, false, "a forecast dated for a different day than 'today' is not used");

// --- useForecastHigh off: the forecast trigger is disabled entirely --------
const noForecast = { ...config, useForecastHigh: false };
r = HeatWarning.update(noForecast, 18, { value: 40, date: '2026-08-23' }, atLocal(2026, 8, 23, 8, 0), TZ, ALWAYS_ELIGIBLE, null);
assert.strictEqual(r.active, false, 'the forecast trigger is off when useForecastHigh is false');

// --- a missing reading neither triggers nor clears --------------------------
r = HeatWarning.update(config, 26, null, atLocal(2026, 8, 23, 10, 0), TZ, ALWAYS_ELIGIBLE, null);
assert.strictEqual(r.active, true);
r = HeatWarning.update(config, null, null, atLocal(2026, 8, 23, 11, 0), TZ, ALWAYS_ELIGIBLE, r.state);
assert.strictEqual(r.active, true, 'a missing current reading does not clear an active warning');

// --- the current-value trigger's own time gate ------------------------------
{
  const gated = { ...config, currentTriggerFromTime: '11:00' };
  let gr = HeatWarning.update(gated, 30, null, atLocal(2026, 8, 22, 10, 59), TZ, ALWAYS_ELIGIBLE, null);
  assert.strictEqual(gr.active, false, 'the current-value trigger does not fire before its configured time, even above threshold');
  gr = HeatWarning.update(gated, 30, null, atLocal(2026, 8, 22, 11, 0), TZ, ALWAYS_ELIGIBLE, gr.state);
  assert.strictEqual(gr.active, true, 'fires right at the configured time');
  assert.strictEqual(gr.state.triggerKind, 'current');
}

// --- the forecast trigger's own time gate (the caller-supplied, already-
// clamped effective time) ----------------------------------------------------
{
  let gr = HeatWarning.update(config, 18, { value: 35, date: '2026-08-22' }, atLocal(2026, 8, 22, 7, 59), TZ, '08:00', null);
  assert.strictEqual(gr.active, false, 'the forecast trigger does not fire before its effective eligible time');
  gr = HeatWarning.update(config, 18, { value: 35, date: '2026-08-22' }, atLocal(2026, 8, 22, 8, 0), TZ, '08:00', gr.state);
  assert.strictEqual(gr.active, true, 'fires right at the effective eligible time');
  assert.strictEqual(gr.state.triggerKind, 'forecastHigh');
}

// --- a same-tick tie is attributed to the live reading, deterministically --
{
  let gr = HeatWarning.update(config, 26, { value: 35, date: '2026-08-22' }, atLocal(2026, 8, 22, 12, 0), TZ, ALWAYS_ELIGIBLE, null);
  assert.strictEqual(gr.active, true);
  assert.strictEqual(gr.state.triggerKind, 'current', 'live and forecast tripping on the same tick attributes to the live reading');
  assert.strictEqual(gr.state.triggerValue, 26);
}

// --- effectiveForecastFromTime: whichever is later of the user's own
// setting and pollTime + 5 minutes -------------------------------------------
assert.strictEqual(HeatWarning.effectiveForecastFromTime('06:00', '07:05'), '07:10',
  "the poll-time-derived floor wins when the user's own time is earlier");
assert.strictEqual(HeatWarning.effectiveForecastFromTime('09:00', '07:05'), '09:00',
  "the user's own later time wins over the poll-time-derived floor");

console.log('HeatWarning: all assertions passed');
