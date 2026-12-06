// ported from Advanced Climate 2.15, keep in sync
'use strict';

// Pure state machine, no I/O. Speed threshold with a cooldown: once triggered,
// stays active until wind speed has remained continuously below cooldownMaxSpeed
// for cooldownMinutes — that period, not a single reading below the limit, is
// what "cooldown" means here. Two fixed wind-direction sectors (see below)
// select which threshold applies, handling the wrap through 0/360. All speeds
// are km/h.
//
// `forecastMode` controls how the Wunderground forecast for the currently
// running Day/Night segment (7-19h / 19-7h local — the finest resolution the
// free Wunderground tier's daily forecast actually offers, there is no hourly
// data on that tier) is used, if at all:
//
//  - 'off': the forecast is ignored entirely — only the live wind reading
//    matters, exactly as before this option existed.
//  - 'proactive': the forecast ALONE can bring the warning on, ahead of any
//    live reading — "there will be a storm today". A real early warning, but
//    it can also trigger on a forecast that never actually materialises.
//  - 'reactive': the forecast never triggers anything by itself. Once the
//    LIVE wind sensor has triggered the warning normally, it then stays on
//    for as long as the forecast still predicts wind at or above the
//    threshold — the sensor decides when the warning starts, the forecast
//    decides how long it is allowed to run, so a lull between gusts during an
//    ongoing storm does not clear the warning early via the plain cooldown.
//
// Either way, clearing the warning always needs the LIVE reading to actually
// calm down — a forecast that has since dropped below the threshold never
// clears anything by itself; it just stops holding the cooldown open.
// The forecast has no direction filter applied: the daily API only reports
// wind direction as compass text (N/NE/...), not a degree, so it is always
// compared against thresholdFrontalSpeed (the lower/more conservative of the
// two) — a proactive early-warning erring toward triggering is the safer
// failure mode.
//
// Sector boundaries (config.frontalFromDeg/frontalToDeg) — configurable again
// as of 2.12. 2.11 made these fixed constants ("physical geometry, no reason
// to change"), but the user wants to tune them from real recorded wind-
// direction data (see the frequency table in history.js), so they moved back
// into config; see lib/config.js for the fuller reasoning.
// shadow sector = everything else (wraps through 0) — never computed
// separately, just "not frontal", so the two sectors can never drift apart or
// leave a gap.

function inDirectionRange(deg, fromDeg, toDeg) {
  if (fromDeg <= toDeg) return deg >= fromDeg && deg <= toDeg;
  return deg >= fromDeg || deg <= toDeg; // wraps through 0/360
}

// Returns null when the direction is unknown — ambiguous, cannot trigger the
// live path this tick, same treatment as a missing speed reading.
function sectorThreshold(config, windDirDeg) {
  if (windDirDeg === null || windDirDeg === undefined) return null;
  return inDirectionRange(windDirDeg, config.frontalFromDeg, config.frontalToDeg)
    ? config.thresholdFrontalSpeed
    : config.thresholdShadowSpeed;
}

function initialState() {
  return {
    active: false, belowSince: null,
    triggerKind: null, triggerValue: null, triggerSector: null, triggeredAtMs: null,
  };
}

// The trigger reason (triggerKind/triggerValue/triggerSector/triggeredAtMs) is
// frozen at the moment the warning first trips, not re-derived every tick —
// same rationale as HeatWarning/FrostWarning. The SEPARATE "is the
// reactive-mode forecast currently holding this open" fact is deliberately
// NOT stored in state: it's live and returned fresh every call
// (forecastAboveThreshold), since storing it would go stale the instant the
// forecast poll updates without an intervening tick.
//
// `sourceStale` is a pre-computed boolean (index.js's job to compute it,
// keeping this module pure/decoupled from runtime freshness bookkeeping,
// matching how `effectiveForecastFrom` is already pre-computed for
// HeatWarning) — a dead-man watchdog: no fresh data from the configured
// source for too long forces the warning on, on the assumption that a silent
// sensor during a storm is a worse failure mode than a false alarm.
//
// As of 2.15, `windSpeedAvgKmh` (a rolling average over
// config.averageWindowMinutes, computed by index.js via lib/RollingAverage.js
// from the PLAIN wind speed, never the gust) is the ORDINARY trigger against
// the sector threshold — a single gust used to be the trigger by itself,
// which fired on brief, non-representative spikes. `windGustKmh` KEEPS its
// original role for the cooldown/clear logic unchanged (clearing still needs
// the live gust reading to calm down) and additionally now serves as a
// sector-INDEPENDENT emergency bypass (`config.instantGustThresholdKmh`,
// default 90 km/h): a single extreme gust still trips the warning
// immediately, from any direction, regardless of what the rolling average
// says.
function update(config, windGustKmh, windSpeedAvgKmh, windDirDeg, forecastWindSpeedKmh, sourceStale, nowMs, state) {
  state = state || initialState();
  const mode = config.forecastMode || 'off';

  const forecastAboveThreshold = forecastWindSpeedKmh !== null && forecastWindSpeedKmh !== undefined
    && forecastWindSpeedKmh >= config.thresholdFrontalSpeed;

  // Watchdog, evaluated first, before any trigger/cooldown logic: while the
  // source is stale, never let the cooldown clock progress (there is no live
  // reading to confirm calm), and force the warning active. Don't reclassify
  // an already-active live/forecast trigger as staleData — only take over the
  // reason when staleness is what's actually keeping (or newly bringing) the
  // alarm on, so the original cause stays visible.
  if (sourceStale) {
    state.belowSince = null;
    if (!state.active || state.triggerKind === 'staleData' || state.triggerKind === null) {
      if (state.triggerKind !== 'staleData') state.triggeredAtMs = nowMs;
      state.triggerKind = 'staleData';
      state.triggerValue = null;
      state.triggerSector = null;
    }
    state.active = true;
    return { active: true, state, forecastAboveThreshold };
  }

  if (!state.active) {
    // Sector-independent emergency bypass: a single extreme gust trips the
    // warning immediately, from any direction, ahead of the ordinary
    // average-vs-sector-threshold path below.
    const instantTrips = windGustKmh !== null && windGustKmh !== undefined && windGustKmh >= config.instantGustThresholdKmh;
    const threshold = sectorThreshold(config, windDirDeg);
    const sector = threshold === null
      ? null
      : (inDirectionRange(windDirDeg, config.frontalFromDeg, config.frontalToDeg) ? 'frontal' : 'shadow');
    // The ORDINARY trigger, as of 2.15: the rolling average against the
    // sector threshold, replacing the old direct-gust-vs-threshold check —
    // average is now the ordinary path, instant gust is purely the emergency
    // bypass above.
    const averageTrips = threshold !== null
      && windSpeedAvgKmh !== null && windSpeedAvgKmh !== undefined
      && windSpeedAvgKmh >= threshold;
    const liveTrips = instantTrips || averageTrips;
    const forecastTrips = mode === 'proactive' && forecastAboveThreshold;
    // A same-tick tie is attributed, in priority order, to instantGust, then
    // the average-live trigger, then forecastProactive — checked first wins,
    // same deterministic tie-break convention as every other warner.
    if (liveTrips || forecastTrips) {
      state.active = true;
      state.belowSince = null;
      state.triggeredAtMs = nowMs;
      if (instantTrips) {
        state.triggerKind = 'instantGust';
        state.triggerValue = windGustKmh;
        state.triggerSector = null; // sector-independent, so none recorded
      } else if (averageTrips) {
        state.triggerKind = 'live'; // still "the live reading crossed the sector threshold", now the average
        state.triggerValue = windSpeedAvgKmh;
        state.triggerSector = sector;
      } else {
        state.triggerKind = 'forecastProactive';
        state.triggerValue = forecastWindSpeedKmh;
        state.triggerSector = null;
      }
    }
    return { active: state.active, state, forecastAboveThreshold };
  }

  // Currently active. In 'reactive' mode a forecast still predicting wind
  // above the threshold holds the cooldown open indefinitely — the warning
  // runs for the length of the predicted storm, not just until a momentary
  // lull satisfies the plain cooldown.
  if (mode === 'reactive' && forecastAboveThreshold) {
    state.belowSince = null;
    return { active: state.active, state, forecastAboveThreshold };
  }

  // Watch for a sustained calm period in the live reading to clear it. A
  // missing reading cannot confirm calm, so it holds the cooldown clock
  // rather than advancing it — same as a gust above cooldownMaxSpeed would.
  // Reached uniformly whether the currently-active reason is 'live',
  // 'forecastProactive', or a since-resolved 'staleData'.
  if (windGustKmh === null || windGustKmh === undefined || windGustKmh >= config.cooldownMaxSpeed) {
    state.belowSince = null;
  } else {
    if (state.belowSince === null) state.belowSince = nowMs;
    if (nowMs - state.belowSince >= config.cooldownMinutes * 60000) {
      state.active = false;
      state.belowSince = null;
      state.triggerKind = null;
      state.triggerValue = null;
      state.triggerSector = null;
      state.triggeredAtMs = null;
    }
  }
  return { active: state.active, state, forecastAboveThreshold };
}

module.exports = { update, initialState, inDirectionRange, sectorThreshold };
