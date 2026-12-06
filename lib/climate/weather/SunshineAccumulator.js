// ported from Advanced Climate 2.15, keep in sync
'use strict';

// Pure accumulator for the HmIP `SunshineDuration` feature (doc 6.7.34):
// hours of sunshine so far today. Homematic IP has no native way to derive
// this from a solar-radiation reading — this module integrates an "is the sun
// judged to be out" boolean over wall-clock time between calls, resetting
// when the local calendar day changes. Runs in the home's local timezone, not
// the container's (UTC) — see HeatWarning.js's localDateKey for why.

const { localDateKey } = require('./HeatWarning');

// The WMO's own definition of "sunshine" is direct solar irradiance above
// 120 W/m². Wunderground and Ecowitt only report GLOBAL (not direct-beam)
// radiation, so this is an approximation widely used by hobbyist weather
// software when no dedicated sunshine sensor exists — not a precise
// meteorological measurement, but the same standard threshold value.
const SUNSHINE_THRESHOLD_WM2 = 120;

// A gap between calls larger than this (container restart, a long outage)
// must not be credited as sunshine — caps each increment at a few times the
// plugin's 20 s warner tick, the interval this is actually called on.
const MAX_TICK_HOURS = 2 / 60;

function isSunshineActive(solarRadiationWm2) {
  return typeof solarRadiationWm2 === 'number' && Number.isFinite(solarRadiationWm2)
    && solarRadiationWm2 > SUNSHINE_THRESHOLD_WM2;
}

function initialState() {
  return { hours: 0, lastMs: null, dayKey: null };
}

/**
 * @param {boolean} sunshineActive whether the sun is judged to be out right now
 * @param {number} nowMs
 * @param {string|null} timeZone the home's IANA timezone, from the HCU
 * @param {object|null} state
 * @returns {{hours: number, state: object}} hours accumulated today; state to
 *   pass back in on the next call
 */
function update(sunshineActive, nowMs, timeZone, state) {
  state = state || initialState();
  const dayKey = localDateKey(nowMs, timeZone);
  const dayChanged = state.dayKey !== null && state.dayKey !== dayKey;
  let hours = dayChanged ? 0 : state.hours;

  // On the tick where the day changes, `lastMs` belongs to yesterday — crediting
  // the gap since then would attribute some of yesterday's elapsed time to
  // today's fresh total. Treat it the same as the very first call: no credit
  // this tick, just start the clock for the next one.
  if (!dayChanged && state.lastMs !== null && sunshineActive) {
    const elapsedHours = (nowMs - state.lastMs) / 3600000;
    if (elapsedHours > 0) hours += Math.min(elapsedHours, MAX_TICK_HOURS);
  }

  return { hours, state: { hours, lastMs: nowMs, dayKey } };
}

module.exports = { update, initialState, isSunshineActive, SUNSHINE_THRESHOLD_WM2 };
