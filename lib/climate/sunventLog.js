'use strict';

// Decision log of the sun & ventilation areas (docs/sunvent-explain-sim-spec.md section 3), MEMORY ONLY: a ring of at most
// 200 entries per area, a curve point every 5 minutes (288 = 24 h) and the per-day cap of the persistent lines. PURE: no I/O,
// no log(); the caller (climate.js) writes the system-log lines. A restart starts empty (with a 'restore' entry).

const RING_MAX = 200;
const CURVE_MAX = 288;
const CURVE_MS = 5 * 60000;
const THROTTLE_MS = 2 * 60000;
const THROTTLED = new Set(['wait', 'waitEnd', 'hold']); // noisy kinds: replace the last one of the same kind if younger than 2 min
const DAY_CAP = 50; // persistent decision lines per area and local day

class SvLog {
  constructor() {
    this.ring = new Map(); // areaId -> entries, oldest first
    this.curve = new Map(); // areaId -> [{t, stage, beam}]
    this.days = new Map(); // areaId -> {day, n, capped}
  }

  add(id, e) {
    let r = this.ring.get(id);
    if (!r) this.ring.set(id, (r = []));
    if (THROTTLED.has(e.kind)) {
      for (let i = r.length - 1; i >= 0; i--) {
        if (e.at - r[i].at >= THROTTLE_MS) break;
        if (r[i].kind === e.kind) { r.splice(i, 1); break; }
      }
    }
    r.push(e);
    if (r.length > RING_MAX) r.splice(0, r.length - RING_MAX);
  }

  // extra: more numbers on the point (the ventilation adds the room and outdoor temperature)
  point(id, now, stage, beam, extra) {
    let c = this.curve.get(id);
    if (!c) this.curve.set(id, (c = []));
    while (c.length && c[c.length - 1].t > now) c.pop(); // the clock went back (NTP, DST test): the curve stays ordered
    if (c.length && now - c[c.length - 1].t < CURVE_MS) return;
    c.push({ t: now, stage, beam: typeof beam === 'number' ? Math.round(beam) : null, ...extra });
    if (c.length > CURVE_MAX) c.splice(0, c.length - CURVE_MAX);
  }

  // 'ok' = write the decision line, 'cap' = write the one 'capped' line now, 'skip' = nothing
  allow(id, day) {
    let d = this.days.get(id);
    if (!d || d.day !== day) this.days.set(id, (d = { day, n: 0, capped: false }));
    if (d.n < DAY_CAP) { d.n++; return 'ok'; }
    if (!d.capped) { d.capped = true; return 'cap'; }
    return 'skip';
  }

  drop(id) { this.ring.delete(id); this.curve.delete(id); this.days.delete(id); }

  // newest first; opts {kinds:Set|null, since, limit}
  list(id, { kinds = null, since = 0, limit = RING_MAX } = {}) {
    const out = [];
    const r = this.ring.get(id) || [];
    for (let i = r.length - 1; i >= 0 && out.length < limit; i--) if (r[i].at >= since && (!kinds || kinds.has(r[i].kind))) out.push(r[i]);
    return out;
  }
}

module.exports = { SvLog, RING_MAX, CURVE_MAX, DAY_CAP };
