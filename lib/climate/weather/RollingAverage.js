// ported from Advanced Climate 2.15, keep in sync
'use strict';

// Pure, no I/O. Same style as lib/SunshineAccumulator.js: a time-windowed
// sample list, ticked once per warner-evaluation cycle (20s cadence) with the
// latest reading rather than a second timer of its own.
//
// This is a LINEAR mean — never use it for a circular quantity (wind
// DIRECTION) without the sin/cos treatment lib/history.js already had to
// retrofit for exactly that bug (see CLAUDE.md, "Wind direction needs
// circular averaging, not linear"). Fine for illumination, wind SPEED,
// temperature, etc. — anything where the plain numeric average is meaningful.
//
// In-memory only, no persistence — same "cosmetic reset on restart"
// trade-off as SunshineAccumulator/windSectorStats.

function createState() { return { samples: [] }; }

// `windowMinutes` is read live on every call (not captured once at setup), so
// shrinking the window in config takes effect on the very next tick, not just
// for samples recorded from then on.
function update(windowMinutes, value, nowMs, state) {
  state = state || createState();
  const cutoff = nowMs - windowMinutes * 60000;
  const samples = state.samples.filter((s) => s.atMs > cutoff);
  if (typeof value === 'number' && Number.isFinite(value)) samples.push({ atMs: nowMs, value });
  const average = samples.length ? samples.reduce((sum, s) => sum + s.value, 0) / samples.length : null;
  return { average, state: { samples } };
}

module.exports = { createState, update };
