'use strict';

// Pure schmitt-trigger with optional dwell. `holds`: condition true now;
// `released`: condition has cleared past the hysteresis band.
function step(prev, { holds, released, now, dwellMs = 0 }) {
  const p = prev || { active: false, since: null };
  if (p.active) return { state: released ? { active: false, since: null } : p, fired: false };
  if (!holds) return { state: { active: false, since: null }, fired: false };
  const since = p.since ?? now;
  if (now - since >= dwellMs) return { state: { active: true, since }, fired: true };
  return { state: { active: false, since }, fired: false };
}

// Value the reading must cross back over to re-arm.
function releaseValue(op, to, h) {
  return op === '>' || op === '>=' ? to - h : to + h;
}

module.exports = { step, releaseValue };
