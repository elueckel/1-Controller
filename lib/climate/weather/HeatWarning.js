// ported from Advanced Climate 2.15, keep in sync
'use strict';

// Pure state machine, no I/O.
//
// Two independent triggers, either one is enough to switch the warning on:
//  - the CURRENT reading (from whichever source is configured) exceeds a
//    threshold — but only from `config.currentTriggerFromTime` onward, so a
//    morning spike doesn't trip it before midday;
//  - today's WUNDERGROUND FORECAST high exceeds a threshold — only from
//    whichever is later of `config.forecastTriggerFromTime` and the
//    forecast poll's own time plus a short buffer (see
//    effectiveForecastFromTime below), evaluated as soon as a forecast poll
//    delivers a fresh value for today.
//
// Once triggered, the warning LATCHES on for the rest of the day and only
// resets at `config.resetTime` (local). A plain "on above threshold, off
// below it" check would flap — and fire a push notification on every flap —
// as a reading hovers right around the threshold on a hot afternoon.
//
// All of this runs in the HOME's local time, not the container's (UTC): the
// container has no meaningful timezone of its own, and "resets at 23:00"
// means 23:00 where the house is, not in the data centre running the plugin.

const { localMinutesOfDay, parseTimeToMinutes, addMinutes, laterTime } = require('./timeOfDay');

const DEFAULT_RESET_MINUTES = 23 * 60;
// The forecast poll needs time to actually complete and save before the
// forecast trigger can plausibly have fresh data — this buffer is added to
// the configured forecast.pollTime, and the LATER of that and the user's own
// forecastTriggerFromTime wins. See effectiveForecastFromTime.
const POLL_BUFFER_MIN = 5;

function localDateKey(ms, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}

function initialState() {
  return { cycle: null, triggered: false, triggerKind: null, triggerValue: null, triggeredAtMs: null };
}

// The forecast trigger's effective eligible-from time: whichever is LATER of
// the user's own configured `forecastTriggerFromTime` and the forecast
// poll's own `pollTime` plus a small buffer. Exported so index.js and
// server.js's test route derive the identical value the caller must pass
// into update() below, and so render.js can show the same computed time as
// a hint next to the raw setting.
function effectiveForecastFromTime(forecastTriggerFromTime, pollTime) {
  return laterTime(forecastTriggerFromTime, addMinutes(pollTime, POLL_BUFFER_MIN));
}

/**
 * @param {object} config { currentThresholdC, currentTriggerFromTime,
 *   useForecastHigh, forecastHighThresholdC, resetTime }
 * @param {number|null} tempC current reading from the configured source
 * @param {{value: number, date: string}|null} forecastHigh today's Wunderground
 *   forecast high and the LOCAL date it was computed for — the caller must
 *   supply `date` from the forecast poll's own timestamp, not from "now", so a
 *   forecast still cached from yesterday (between the reset and the next
 *   poll) is never mistaken for today's number.
 * @param {number} nowMs
 * @param {string|null} timeZone the home's IANA timezone, from the HCU
 * @param {string} forecastEligibleFromTime the ALREADY-CLAMPED effective time
 *   from effectiveForecastFromTime() above — this module does not know about
 *   forecast.pollTime itself, that cross-section coupling belongs to the caller.
 * @param {object|null} state
 */
function update(config, tempC, forecastHigh, nowMs, timeZone, forecastEligibleFromTime, state) {
  state = state || initialState();
  const today = localDateKey(nowMs, timeZone);
  const minutesNow = localMinutesOfDay(nowMs, timeZone);
  const resetMinutes = parseTimeToMinutes(config.resetTime) ?? DEFAULT_RESET_MINUTES;
  // From the reset time the cycle key changes for the rest of that calendar
  // day, giving exactly one reset; it changes again at midnight (a no-op,
  // since the state is already reset) and then holds steady until the next
  // reset time.
  const cycle = minutesNow >= resetMinutes ? `${today}#late` : today;

  if (state.cycle !== cycle) state = { cycle, triggered: false, triggerKind: null, triggerValue: null, triggeredAtMs: null };

  const currentFromMinutes = parseTimeToMinutes(config.currentTriggerFromTime) ?? 0;
  // ponytail: Abweichung von Advanced Climate 2.15, Owner 2026-12-01: from the reset time until midnight nothing
  // may trigger again (2.15 re-latched at once while it was still hot or the forecast date was today).
  const quiet = minutesNow >= resetMinutes;
  const liveEligible = !quiet && minutesNow >= currentFromMinutes;
  const liveTrips = liveEligible && tempC !== null && tempC !== undefined && tempC > config.currentThresholdC;

  const forecastFromMinutes = parseTimeToMinutes(forecastEligibleFromTime) ?? 0;
  const forecastEligible = !quiet && minutesNow >= forecastFromMinutes;
  const forecastTrips = forecastEligible && config.useForecastHigh && forecastHigh && forecastHigh.date === today
    && forecastHigh.value !== null && forecastHigh.value !== undefined
    && forecastHigh.value > config.forecastHighThresholdC;

  // Attribution only happens on the transition into "triggered" — once
  // latched, later ticks don't overwrite triggerKind/triggerValue, so the
  // displayed reason stays "why this originally turned on" for the whole
  // latched period rather than flickering with momentary conditions. A
  // same-tick tie is attributed to the live reading (checked first).
  if (!state.triggered && (liveTrips || forecastTrips)) {
    state.triggered = true;
    state.triggeredAtMs = nowMs;
    if (liveTrips) {
      state.triggerKind = 'current';
      state.triggerValue = tempC;
    } else {
      state.triggerKind = 'forecastHigh';
      state.triggerValue = forecastHigh.value;
    }
  } else if (liveTrips || forecastTrips) {
    state.triggered = true;
  }

  return { active: state.triggered, state };
}

module.exports = { update, initialState, localDateKey, effectiveForecastFromTime };
