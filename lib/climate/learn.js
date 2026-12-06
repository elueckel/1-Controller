'use strict';

// Learned pre-heat lead time. Pure: every function takes its inputs (incl. `now`), nothing touches the DB or a device.
// A "phase" is one observed heat-up: the setpoint stepped up, the room was >= 1 K below it, and the room reached it
// again. Its mean rate (K/h) per outdoor band gives the lead time for the next comfort switch.
// ponytail: dead time (valve and radiator lag) is lumped into the rate; add a dead-time term if leads come out short for small dT.

const EDGES = [-5, 0, 5, 10]; // outdoor deg C -> bands 0..4
const NEED = 5; // phases before a rate is trusted
const KEEP = 12; // newest phases kept per band
const HOUR = 3600000;
const MIN = 60000;
const LIMITS = { minStepK: 1, minGapK: 1, doneK: 0.2, minDT: 0.5, minMs: 15 * MIN, maxMs: 8 * HOUR, minRate: 0.05, maxRate: 5, lostMs: 15 * MIN };

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const band = (outdoorC) => (isNum(outdoorC) ? EDGES.filter((e) => outdoorC >= e).length : null);

function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// phases of this band, else with its neighbours when that reaches NEED; outliers beyond 3 * max(MAD, 5 % of the median) dropped
// -> {rateKh, n (phases pooled), band} | null
function robustRate(phases, b) {
  if (b === null || !Array.isArray(phases)) return null;
  const pool = (bs) => phases.filter((p) => bs.includes(p.band));
  let rs = pool([b]);
  if (rs.length < NEED) rs = pool([b - 1, b, b + 1]);
  if (rs.length < NEED) return null;
  const rates = rs.map((p) => p.rateKh);
  const m = median(rates);
  const mad = median(rates.map((r) => Math.abs(r - m)));
  const kept = rates.filter((r) => Math.abs(r - m) <= 3 * Math.max(mad, 0.05 * m));
  return { rateKh: median(kept), n: rs.length, band: b };
}

// phases in the band itself (for "learning: n of 5")
const countIn = (phases, b) => (Array.isArray(phases) ? phases.filter((p) => b === null || p.band === b).length : 0);

// minutes of pre-heat for the gap to the comfort target. capMin = the manual lead (0 = learned value is shown, never applied).
function leadMin({ comfortC, tempC, rateKh, capMin }) {
  if (!isNum(rateKh) || rateKh <= 0 || !isNum(comfortC) || !isNum(tempC)) return null;
  const raw = 60 * Math.max(0, comfortC - tempC) / rateKh;
  return { raw, applied: Math.min(Math.max(raw, 0), capMin) };
}

// newest KEEP per band, oldest first
function addPhase(phases, ph) {
  const all = [...(phases || []), ph].sort((a, b) => a.at - b.at);
  const out = [];
  for (let b = 0; b <= EDGES.length; b++) out.push(...all.filter((p) => p.band === b).slice(-KEEP));
  return out.sort((a, b) => a.at - b.at);
}

// One tick of the phase tracker. open: null | {startMs, T0, sp, outdoorC, lostAt}.
// s: {now, tc (number|null), sp (live setpoint|null), prevSp (setpoint at the previous tick|null), outdoorC, disturbed (truthy = a disturbance is active)}
// -> {open, phase|null}. Abort = open becomes null without a phase. The caller keeps `open` in memory only (a restart drops it).
function step(open, s) {
  const { now, tc, sp, prevSp, outdoorC } = s;
  if (open) {
    if (s.disturbed || !isNum(sp) || sp !== open.sp || now - open.startMs > LIMITS.maxMs) return { open: null, phase: null };
    if (!isNum(tc)) {
      const lostAt = open.lostAt ?? now;
      return now - lostAt > LIMITS.lostMs ? { open: null, phase: null } : { open: { ...open, lostAt }, phase: null };
    }
    if (tc < sp - LIMITS.doneK) return { open: open.lostAt == null ? open : { ...open, lostAt: null }, phase: null };
    const dur = now - open.startMs;
    const dT = tc - open.T0;
    const r = dT / (dur / HOUR);
    const b = band(open.outdoorC);
    const ok = b !== null && dT >= LIMITS.minDT && dur >= LIMITS.minMs && dur <= LIMITS.maxMs && r >= LIMITS.minRate && r <= LIMITS.maxRate;
    return { open: null, phase: ok ? { at: now, band: b, rateKh: Math.round(r * 1000) / 1000, dT: Math.round(dT * 100) / 100, min: Math.round(dur / MIN) } : null };
  }
  if (!s.disturbed && isNum(sp) && isNum(prevSp) && isNum(tc) && sp - prevSp >= LIMITS.minStepK && tc <= sp - LIMITS.minGapK) {
    return { open: { startMs: now, T0: tc, sp, outdoorC: isNum(outdoorC) ? outdoorC : null, lostAt: null }, phase: null };
  }
  return { open: null, phase: null };
}

module.exports = { EDGES, NEED, KEEP, LIMITS, band, median, robustRate, countIn, leadMin, addPhase, step };
