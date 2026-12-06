'use strict';

const assert = require('assert');
const StormWarning = require('../../lib/climate/weather/StormWarning');

const config = {
  thresholdFrontalSpeed: 30, thresholdShadowSpeed: 45,
  frontalFromDeg: 73, frontalToDeg: 250,
  cooldownMinutes: 10, cooldownMaxSpeed: 15,
  watchdogThresholdMin: 30,
  instantGustThresholdKmh: 90,
  forecastMode: 'off',
};

// 180° sits inside the fixed frontal sector (73-250), 0° sits in the shadow
// sector (251-72, wraps through 0).
// Args: update(config, windGustKmh, windSpeedAvgKmh, windDirDeg, forecastWindSpeedKmh, sourceStale, nowMs, state)
let t = 0;
let r = StormWarning.update(config, 20, 20, 180, null, false, t, null);
assert.strictEqual(r.active, false, 'below frontal threshold does not trigger');

r = StormWarning.update(config, 35, 35, 180, null, false, t, r.state);
assert.strictEqual(r.active, true, 'average above frontal threshold triggers');
assert.strictEqual(r.state.triggerKind, 'live');
assert.strictEqual(r.state.triggerValue, 35);
assert.strictEqual(r.state.triggerSector, 'frontal');
assert.strictEqual(r.state.triggeredAtMs, t);

t += 5 * 60000;
r = StormWarning.update(config, 10, 10, 180, null, false, t, r.state); // belowSince starts now
assert.strictEqual(r.active, true, 'stays active before cooldown duration elapses');

t += 6 * 60000; // only 6 min below cooldownMaxSpeed so far — not enough yet
r = StormWarning.update(config, 10, 10, 180, null, false, t, r.state);
assert.strictEqual(r.active, true, 'still active before the full cooldown window elapses');

t += 5 * 60000; // now 11 min continuously below cooldownMaxSpeed
r = StormWarning.update(config, 10, 10, 180, null, false, t, r.state);
assert.strictEqual(r.active, false, 'clears after sustained calm period');

// A gust above cooldownMaxSpeed mid-cooldown resets the timer. Cooldown/clear
// logic is keyed on windGustKmh, not the average — verified explicitly here.
r = StormWarning.update(config, 35, 35, 180, null, false, 0, null);
assert.strictEqual(r.active, true);
r = StormWarning.update(config, 10, 10, 180, null, false, 5 * 60000, r.state);
r = StormWarning.update(config, 20, 5, 180, null, false, 8 * 60000, r.state); // gust resets belowSince, average stays low
assert.strictEqual(r.state.belowSince, null, 'the gust (not the low average) is what reset the cooldown clock');
r = StormWarning.update(config, 10, 5, 180, null, false, 8 * 60000 + 10 * 60000, r.state);
assert.strictEqual(r.active, true, 'cooldown timer restarted after mid-cooldown gust');

// --- fixed sectors -----------------------------------------------------
assert.strictEqual(StormWarning.inDirectionRange(180, 73, 250), true, 'south is inside the frontal sector');
assert.strictEqual(StormWarning.inDirectionRange(0, 73, 250), false, '0 deg is outside the frontal sector (shadow)');
assert.strictEqual(StormWarning.inDirectionRange(73, 73, 250), true, 'lower boundary is inclusive');
assert.strictEqual(StormWarning.inDirectionRange(250, 73, 250), true, 'upper boundary is inclusive');
assert.strictEqual(StormWarning.inDirectionRange(72, 73, 250), false, 'just below the frontal sector is shadow');
assert.strictEqual(StormWarning.inDirectionRange(251, 73, 250), false, 'just above the frontal sector is shadow');

// Shadow sector (0 deg) trips at thresholdShadowSpeed (45), not the lower
// frontal threshold (30) — a speed between the two must not trigger.
r = StormWarning.update(config, 35, 35, 0, null, false, 0, null);
assert.strictEqual(r.active, false, 'shadow sector does not trip between the frontal and shadow thresholds');
r = StormWarning.update(config, 45, 45, 0, null, false, 0, null);
assert.strictEqual(r.active, true, 'shadow sector trips at its own (higher) threshold');
assert.strictEqual(r.state.triggerSector, 'shadow');
assert.strictEqual(r.state.triggerValue, 45);

// Missing direction is ambiguous — cannot trigger the average-live path even
// far above both thresholds.
assert.strictEqual(StormWarning.sectorThreshold(config, null), null, 'sectorThreshold is null for a missing direction');
r = StormWarning.update(config, 30, 100, null, null, false, 0, null);
assert.strictEqual(r.active, false, 'a missing direction never trips the average-live trigger');
r = StormWarning.update(config, 30, 100, undefined, null, false, 0, null);
assert.strictEqual(r.active, false, 'a missing direction (undefined) never trips the average-live trigger either');

// --- 2.15 behaviour change: average below sector threshold AND gust below
// the instant-gust threshold -> no trigger. This is the regression test for
// the actual behaviour change — under the OLD (pre-2.15) logic, a lone 70
// km/h gust with a calm average would have tripped the frontal threshold (30)
// on the gust alone. ------------------------------------------------------
r = StormWarning.update(config, 70, 10, 180, null, false, 0, null);
assert.strictEqual(r.active, false, 'a gust below the instant threshold with a calm average does not trigger');

// --- average at/above sector threshold, gust unremarkable -> 'live', value
// is the average, sector set correctly -------------------------------------
r = StormWarning.update(config, 20, 32, 180, null, false, 0, null);
assert.strictEqual(r.active, true, 'the average alone, above the frontal threshold, triggers');
assert.strictEqual(r.state.triggerKind, 'live');
assert.strictEqual(r.state.triggerValue, 32, 'triggerValue is the average, not the unremarkable gust');
assert.strictEqual(r.state.triggerSector, 'frontal');

// --- a single extreme gust with the average still low -> immediate
// 'instantGust', fires regardless of windDirDeg (including a direction
// outside both defined sectors is nonsensical here since sectors cover the
// whole circle by construction — tested instead with directions in BOTH
// sectors, proving sector-independence). ------------------------------------
r = StormWarning.update(config, 95, 10, 180, null, false, 0, null); // frontal direction
assert.strictEqual(r.active, true, 'an extreme gust triggers immediately even with a calm average');
assert.strictEqual(r.state.triggerKind, 'instantGust');
assert.strictEqual(r.state.triggerValue, 95);
assert.strictEqual(r.state.triggerSector, null, 'sector-independent — no sector is recorded');

r = StormWarning.update(config, 95, 10, 0, null, false, 0, null); // shadow direction
assert.strictEqual(r.active, true, 'the instant-gust bypass fires from the shadow direction too');
assert.strictEqual(r.state.triggerKind, 'instantGust');

r = StormWarning.update(config, 95, 10, null, null, false, 0, null); // unknown direction
assert.strictEqual(r.active, true, 'the instant-gust bypass fires even with an unknown direction — truly sector-independent');
assert.strictEqual(r.state.triggerKind, 'instantGust');

// --- same-tick tie: instantGust vs. average-live -> instantGust wins -------
r = StormWarning.update(config, 95, 32, 180, null, false, 0, null);
assert.strictEqual(r.active, true);
assert.strictEqual(r.state.triggerKind, 'instantGust', 'instantGust wins a same-tick tie against the average-live trigger');
assert.strictEqual(r.state.triggerValue, 95);

// --- same-tick tie: instantGust vs. forecastProactive -> instantGust wins --
const proactive = { ...config, forecastMode: 'proactive' };
r = StormWarning.update(proactive, 95, 10, 180, 40, false, 0, null);
assert.strictEqual(r.active, true);
assert.strictEqual(r.state.triggerKind, 'instantGust', 'instantGust wins a same-tick tie against forecastProactive');
assert.strictEqual(r.state.triggerValue, 95);

// --- forecastMode: 'proactive' — the forecast alone can trigger --------
r = StormWarning.update(proactive, 10, 10, 180, 35, false, 0, null);
assert.strictEqual(r.active, true, 'a forecast above the frontal threshold triggers on its own, live wind still calm');
assert.strictEqual(r.state.triggerKind, 'forecastProactive');
assert.strictEqual(r.state.triggerValue, 35);
assert.strictEqual(r.state.triggerSector, null, 'the forecast has no direction, so no sector is frozen');
assert.strictEqual(r.forecastAboveThreshold, true, 'forecastAboveThreshold is surfaced on the return value');

r = StormWarning.update(config, 10, 10, 180, 35, false, 0, null);
assert.strictEqual(r.active, false, "the forecast is ignored when forecastMode is 'off'");

r = StormWarning.update(proactive, 10, 10, 180, 20, false, 0, null);
assert.strictEqual(r.active, false, 'a forecast below the frontal threshold does not trigger');

// The forecast only brings it on early; clearing always goes through the
// live-reading (gust) cooldown, never a forecast that has since dropped.
r = StormWarning.update(proactive, 10, 10, 180, 35, false, 0, null);
assert.strictEqual(r.active, true);
r = StormWarning.update(proactive, 5, 5, 180, 5, false, 5 * 60000, r.state);
r = StormWarning.update(proactive, 5, 5, 180, 5, false, 5 * 60000 + 10 * 60000, r.state);
assert.strictEqual(r.active, false, 'a forecast-triggered warning still clears via the live-wind cooldown');

// --- forecastMode: 'reactive' — sensor triggers, forecast holds it open ---
const reactive = { ...config, forecastMode: 'reactive' };
r = StormWarning.update(reactive, 10, 10, 180, 35, false, 0, null);
assert.strictEqual(r.active, false, "in reactive mode the forecast alone never triggers — only the sensor does");

r = StormWarning.update(reactive, 35, 35, 180, 35, false, 0, null);
assert.strictEqual(r.active, true, 'the live sensor triggers normally');
// Calm live wind for well over the cooldown, but the forecast still says
// storm — the warning must stay on the whole time.
r = StormWarning.update(reactive, 5, 5, 180, 35, false, 5 * 60000, r.state);
r = StormWarning.update(reactive, 5, 5, 180, 35, false, 5 * 60000 + 20 * 60000, r.state);
assert.strictEqual(r.active, true, 'a forecast still above threshold holds the warning open past the plain cooldown');

// Once the forecast itself drops below the threshold, the ordinary
// live-reading cooldown takes back over and can clear it.
r = StormWarning.update(reactive, 5, 5, 180, 20, false, 5 * 60000 + 20 * 60000 + 1 * 60000, r.state);
r = StormWarning.update(reactive, 5, 5, 180, 20, false, 5 * 60000 + 20 * 60000 + 11 * 60000, r.state);
assert.strictEqual(r.active, false, 'once the forecast drops too, the normal cooldown can finally clear it');

// A missing live (gust) reading holds the cooldown clock rather than
// advancing it — same treatment as a gust above cooldownMaxSpeed.
r = StormWarning.update(config, 35, 35, 180, null, false, 0, null);
assert.strictEqual(r.active, true);
r = StormWarning.update(config, 10, 10, 180, null, false, 5 * 60000, r.state);
r = StormWarning.update(config, null, 10, 180, null, false, 6 * 60000, r.state); // missing gust reading
r = StormWarning.update(config, 10, 10, 180, null, false, 6 * 60000 + 10 * 60000, r.state);
assert.strictEqual(r.active, true, 'a gap in gust readings does not let the cooldown complete on its own');

// --- the trigger reason is cleared once the warning actually resets --------
r = StormWarning.update(config, 35, 35, 180, null, false, 0, null);
assert.strictEqual(r.active, true);
r = StormWarning.update(config, 10, 10, 180, null, false, 5 * 60000, r.state);
r = StormWarning.update(config, 10, 10, 180, null, false, 5 * 60000 + 11 * 60000, r.state);
assert.strictEqual(r.active, false);
assert.strictEqual(r.state.triggerKind, null, 'the reason is cleared once the cooldown actually clears the warning');
assert.strictEqual(r.state.triggerSector, null, 'triggerSector is cleared too');

// --- dead-man watchdog ---------------------------------------------------

// Forces active=true from a calm state, with triggerKind 'staleData';
// triggeredAtMs freezes on the false->true transition, not on every stale tick.
r = StormWarning.update(config, 10, 10, 180, null, true, 1000, null);
assert.strictEqual(r.active, true, 'sourceStale forces the warning on even with a calm reading');
assert.strictEqual(r.state.triggerKind, 'staleData');
assert.strictEqual(r.state.triggerValue, null);
assert.strictEqual(r.state.triggerSector, null);
assert.strictEqual(r.state.triggeredAtMs, 1000);
r = StormWarning.update(config, 10, 10, 180, null, true, 5000, r.state);
assert.strictEqual(r.state.triggeredAtMs, 1000, 'triggeredAtMs does not move on subsequent stale ticks');

// Does not overwrite an already-active live trigger's reason when the source
// additionally goes stale mid-storm.
r = StormWarning.update(config, 35, 35, 180, null, false, 0, null);
assert.strictEqual(r.active, true);
assert.strictEqual(r.state.triggerKind, 'live');
r = StormWarning.update(config, 35, 35, 180, null, true, 1000, r.state);
assert.strictEqual(r.active, true);
assert.strictEqual(r.state.triggerKind, 'live', 'a live trigger keeps its own reason when the source goes stale too');
assert.strictEqual(r.state.triggerValue, 35);

// belowSince does not advance while sourceStale is true, even if the last-
// known gust was already below cooldownMaxSpeed.
r = StormWarning.update(config, 35, 35, 180, null, false, 0, null);
assert.strictEqual(r.active, true);
r = StormWarning.update(config, 5, 5, 180, null, false, 5 * 60000, r.state); // belowSince starts
assert.notStrictEqual(r.state.belowSince, null);
r = StormWarning.update(config, 5, 5, 180, null, true, 6 * 60000, r.state); // goes stale mid-cooldown
assert.strictEqual(r.state.belowSince, null, 'belowSince is reset while the source is stale');

// Data resumes mid-gust: warning stays active; only clears after the normal
// cooldown from that point, not immediately on resuming.
r = StormWarning.update(config, 10, 10, 180, null, true, 0, null); // calm reading, but source is stale
assert.strictEqual(r.active, true);
assert.strictEqual(r.state.triggerKind, 'staleData');
r = StormWarning.update(config, 5, 5, 180, null, false, 10 * 60000, r.state); // data resumes, calm reading
assert.strictEqual(r.active, true, 'still active right after data resumes — cooldown has not run yet');
r = StormWarning.update(config, 5, 5, 180, null, false, 10 * 60000 + 11 * 60000, r.state);
assert.strictEqual(r.active, false, 'clears only after the normal cooldown once data has resumed');

// --- configurable sector angles (2.12) — proves sectorThreshold/update
// actually read config.frontalFromDeg/frontalToDeg, not a leftover hardcoded
// 73/250 fallback.
const shiftedSectors = { ...config, frontalFromDeg: 100, frontalToDeg: 200 };
assert.strictEqual(StormWarning.sectorThreshold(shiftedSectors, 180), 30, '180 deg is frontal under the shifted sector');
assert.strictEqual(StormWarning.sectorThreshold(shiftedSectors, 80), 45, '80 deg is shadow under the shifted sector, though it was frontal under the default 73-250');
r = StormWarning.update(shiftedSectors, 20, 32, 80, null, false, 0, null);
assert.strictEqual(r.active, false, '80 deg at an average of 32 km/h does not trip the shadow threshold (45) under the shifted sector');
r = StormWarning.update(shiftedSectors, 20, 32, 180, null, false, 0, null);
assert.strictEqual(r.active, true, '180 deg at an average of 32 km/h trips the frontal threshold (30) under the shifted sector');
assert.strictEqual(r.state.triggerSector, 'frontal');

console.log('StormWarning: all assertions passed');
