'use strict';

// Energy per 15-minute slot from recorded rows, pure. A slot is 900 s aligned to the epoch (= local quarter hours in DE; a DST day has 92 or 100).
// Result of every function: { n, wh: Float64Array, has: Uint8Array (0 = no data for the slot), q: Uint8Array (quality bits) }.
// modelA() below splits PV / battery / grid per slot (P1); the battery is simplified (no pool of solar energy inside the store, that is P4).

const agg = require('./aggregate');

const SLOT = 900;
const Q = { GAP: 1, APPROX: 2, RESET: 4, PRICE_EST: 8, NO_TARIFF: 16, IMPORTED: 32, BALANCE: 64 };
const GAP_BELOW = 0.9;        // covered share of a slot below which it is flagged GAP
const LONG_SEGMENT_S = 6 * 3600; // a counter step interpolated over more than this is flagged APPROX

const blank = (from, to) => {
  const n = Math.max(0, Math.round((to - from) / SLOT));
  return { n, wh: new Float64Array(n), has: new Uint8Array(n), q: new Uint8Array(n), cov: new Float64Array(n) };
};

// calls fn(slotIndex, overlapSeconds) for every slot the span [t0, t1) touches inside [from, to)
function overlaps(from, to, t0, t1, fn) {
  const a = Math.max(t0, from);
  const b = Math.min(t1, to);
  if (!(b > a)) return;
  for (let i = Math.floor((a - from) / SLOT); i * SLOT + from < b; i += 1) {
    const s = from + i * SLOT;
    const o = Math.min(b, s + SLOT) - Math.max(a, s);
    if (o > 0) fn(i, o);
  }
}

// Power samples [{t, w}] (t in seconds, ascending). A value holds until the next sample but at most holdS (longer = a gap, not zero).
// f maps the signed watts to the part that counts (identity, import = max(0, w), export = max(0, -w)): applied per sample, so a sign change inside an hour is not averaged away.
function powerSlots(samples, from, to, { holdS = 180, f = (w) => w } = {}) {
  const r = blank(from, to);
  for (let k = 0; k < samples.length; k += 1) {
    const s = samples[k];
    const end = Math.min(k + 1 < samples.length ? samples[k + 1].t : Infinity, s.t + holdS);
    const w = f(s.w);
    overlaps(from, to, s.t, end, (i, sec) => { r.wh[i] += (w * sec) / 3600; r.cov[i] += sec; });
  }
  for (let i = 0; i < r.n; i += 1) {
    if (r.cov[i] > 0) { r.has[i] = 1; if (r.cov[i] < GAP_BELOW * SLOT) r.q[i] |= Q.GAP; }
  }
  return r;
}

// Counter samples [{t, v}] (ascending). Between two samples the counter is interpolated linearly; scale converts the counter unit to Wh.
// A step down is a reset: it counts 0 and flags RESET (same stance as aggregate.steps).
function counterSlots(samples, from, to, { scale = 1000 } = {}) {
  const r = blank(from, to);
  for (let k = 1; k < samples.length; k += 1) {
    const a = samples[k - 1];
    const b = samples[k];
    const span = b.t - a.t;
    if (!(span > 0)) continue;
    const dv = b.v - a.v;
    overlaps(from, to, a.t, b.t, (i, sec) => {
      r.has[i] = 1;
      if (dv < 0) r.q[i] |= Q.RESET;
      else r.wh[i] += (dv * scale * sec) / span;
      if (span > LONG_SEGMENT_S) r.q[i] |= Q.APPROX;
    });
  }
  return r;
}

// Fallback from hour rows ({t, av, n, fv, lv}) when the raw rows are gone: spreads an hour evenly over its 4 slots, always flagged APPROX.
// kind 'power': f(av) watts for the hour, reduced by the recorded share of the hour (intervalS, null = on-change = full). kind 'counter': the step of the hour (needs baseline = lv before the first row).
function hourSlots(rows, from, to, { kind = 'power', f = (w) => w, scale = 1000, intervalS = null, baseline = null } = {}) {
  const r = blank(from, to);
  const steps = kind === 'counter' ? agg.hourlySteps(rows, baseline) : null;
  rows.forEach((row, k) => {
    let wh;
    let reset = false;
    if (kind === 'counter') {
      if (steps[k].delta === null) { wh = 0; reset = true; } else wh = steps[k].delta * scale;
    } else {
      const cover = intervalS ? Math.min(1, (row.n * intervalS) / 3600) : 1;
      wh = f(row.av) * cover;
    }
    overlaps(from, to, row.t, row.t + 3600, (i, sec) => {
      r.has[i] = 1;
      r.wh[i] += (wh * sec) / 3600;
      r.q[i] |= Q.APPROX | (reset ? Q.RESET : 0);
    });
  });
  return r;
}

// slots of `fill` for the places where `main` has no data (e.g. raw rows are gone, hour rows are not)
function fillGaps(main, fill) {
  for (let i = 0; i < main.n; i += 1) {
    if (!main.has[i] && fill.has[i]) { main.has[i] = 1; main.wh[i] = fill.wh[i]; main.q[i] = fill.q[i]; }
  }
  return main;
}

// Model A (P1), one slot, all in Wh: the house is served first (PV, then battery, then grid), the battery takes the PV surplus before it is fed in.
// P pv, I grid import, X feed-in, C battery charge, D battery discharge, H home (incl. car). H null/undefined = derived from the balance.
// Returns the split plus g = share of the home that came from the grid (all consumers of the slot get the same share) and r = balance residual.
function modelA({ P = 0, I = 0, X = 0, C = 0, D = 0, H }) {
  const home = Number.isFinite(H) ? H : Math.max(0, P + I + D - X - C);
  const pvSelf = Math.max(0, P - X);
  const pvToHome = Math.min(pvSelf, home);
  const pvToBat = Math.min(pvSelf - pvToHome, C);
  const gridToBat = Math.max(0, C - pvToBat);
  const batToHome = Math.min(D, home - pvToHome);
  const gridToHome = Math.max(0, home - pvToHome - batToHome);
  return { H: home, pvToHome, pvToBat, gridToBat, batToHome, gridToHome, g: home > 0 ? gridToHome / home : 1, r: P + I + D - X - C - home };
}
// a slot whose balance is off by more than 10 % of max(P, H) (min. 2 Wh): wrong battery sign, mixed Modbus/cloud sources
const unbalanced = (m, P) => Math.abs(m.r) > Math.max(2, 0.1 * Math.max(P, m.H));

module.exports = { SLOT, Q, powerSlots, counterSlots, hourSlots, fillGaps, blank, modelA, unbalanced };
