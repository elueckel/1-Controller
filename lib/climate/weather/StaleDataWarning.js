// ported from Advanced Climate 2.15, keep in sync
'use strict';

// Pure function, no I/O. Applies to cloud-sourced stations (Ecowitt, Wunderground)
// where a silently offline station would otherwise go unnoticed — a locally
// coupled Homematic device already reports its own reachability via `unreach`.
function update(config, lastUpdateMs, nowMs) {
  if (lastUpdateMs === null || lastUpdateMs === undefined) return { active: false };
  const active = (nowMs - lastUpdateMs) >= config.thresholdMin * 60000;
  return { active };
}

module.exports = { update };
