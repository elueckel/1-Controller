// ported from Advanced Climate 2.15, keep in sync
'use strict';

// Pure function, no I/O. Frost/ice risk for raising blinds: a plain threshold
// combination (low temperature AND high humidity) is the right precision for
// this use case — a full dew-point/psychrometric model would be over-engineered
// here and gains no practical accuracy for a Raffstore control decision.
//
// Hysteresis on the way out: once triggered, stays active until the
// temperature climbs to `resetTempC`, ignoring humidity at that point — a
// plain "off the instant tempC > thresholdTempC" would flap (and fire a push
// notification on every flap) as an overnight reading hovers right around the
// threshold.
//
// The trigger reason (triggerTempC/triggerHumidityPct) is frozen at the
// moment it first trips, not re-read from the live values on every tick —
// hysteresis means the live temperature can climb back up while still
// latched, and showing that live value next to "still triggered" would read
// as self-contradictory.

// Same shape update() already falls back to when called with `null`/`undefined`
// state — exported explicitly so callers (the per-warner reset button,
// index.js#resetWarner) don't have to know or reconstruct that shape by hand.
function initialState() {
  return { active: false, triggerTempC: null, triggerHumidityPct: null, triggeredAtMs: null };
}

function update(config, tempC, humidityPct, nowMs, state) {
  const wasActive = !!(state && state.active);
  const prevReason = state && wasActive
    ? { triggerTempC: state.triggerTempC, triggerHumidityPct: state.triggerHumidityPct, triggeredAtMs: state.triggeredAtMs }
    : { triggerTempC: null, triggerHumidityPct: null, triggeredAtMs: null };
  if (tempC === null || tempC === undefined) return { active: wasActive, state: { active: wasActive, ...prevReason } };

  let active;
  let reason = prevReason;
  if (!wasActive) {
    const humidityOk = humidityPct !== null && humidityPct !== undefined && humidityPct >= config.thresholdHumidityPct;
    active = tempC <= config.thresholdTempC && humidityOk;
    if (active) reason = { triggerTempC: tempC, triggerHumidityPct: humidityPct, triggeredAtMs: nowMs };
  } else {
    active = tempC < config.resetTempC;
    if (!active) reason = { triggerTempC: null, triggerHumidityPct: null, triggeredAtMs: null };
  }
  return { active, state: { active, ...reason } };
}

module.exports = { update, initialState };
