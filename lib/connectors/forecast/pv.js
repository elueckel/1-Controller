'use strict';

// PV forecast from module fields (tilt, azimuth, kWp, shading). PURE: no fetch, no I/O. Input is the hourly global
// horizontal radiation (GHI) the forecast already has; per field it is transposed to the plane of the modules
// (Erbs split + Hay-Davies), so a south roof, a north roof and a garage roof get their own curve. Everything runs on
// the household's own location and settings: nothing about the house geometry leaves the plugin.
// ponytail: one beamPct per window all year (no leaf season), no sky-view loss for the isotropic diffuse part; upgrade path is a per-field skyLossPct / month range

const astro = require('../../core/astro');

const RAD = Math.PI / 180;
const ALBEDO = 0.2;
const RB_MAX = 5;
const MIN_ELEV = 2; // below this the beam ratio is meaningless (grazing sun)
const SAMPLE_MIN = [7.5, 22.5, 37.5, 52.5];

const arraysOf = (pv) => (pv && Array.isArray(pv.arrays) ? pv.arrays : []);
const totalKWp = (pv) => (arraysOf(pv).length ? arraysOf(pv).reduce((s, a) => s + a.kWp, 0) : (pv && pv.kWp) || 0);
const pvConfigured = (pv) => arraysOf(pv).length > 0 || Boolean(pv && pv.kWp > 0);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Haurwitz clear-sky GHI (W/m2) from sin(elevation); only used by the preview
const clearSkyGhi = (sinH) => (sinH > 0 ? 1098 * sinH * Math.exp(-0.057 / sinH) : 0);

// az inside the window [from, to] clockwise; from > to wraps over north (330 -> 30)
const inWindow = (az, w) => (w.fromAzDeg <= w.toAzDeg ? az >= w.fromAzDeg && az <= w.toAzDeg : az >= w.fromAzDeg || az <= w.toAzDeg);
// ponytail: a clock-time window is fixed while the sun path moves over the year (winter: shade starts earlier and lasts longer);
// for seasonally exact windows use the azimuth/elevation window; upgrade path is a month range per time window.
const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));
// share of the direct beam that gets through (1 = open, 0 = full shade); the smallest beamPct of all matching windows wins
const light = (a, az, h, min) => {
  let f = 1;
  for (const w of a.shade || []) if (inWindow(az, w) && h < w.belowElevDeg) f = Math.min(f, (w.beamPct || 0) / 100);
  for (const w of a.shadeTimes || []) if (min >= toMin(w.from) && min < toMin(w.to)) f = Math.min(f, (w.beamPct || 0) / 100);
  return f;
};
// local wall-clock minute of the day in the plant's zone (right on 23/25 hour DST days); UTC without a zone
const clocks = new Map();
const localMin = (sec, tz) => {
  if (!tz) { const d = new Date(sec * 1000); return d.getUTCHours() * 60 + d.getUTCMinutes(); }
  if (!clocks.has(tz)) clocks.set(tz, new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }));
  const p = clocks.get(tz).formatToParts(new Date(sec * 1000));
  return Number(p.find((x) => x.type === 'hour').value) * 60 + Number(p.find((x) => x.type === 'minute').value);
};

// ghiAt(i) -> W/m2 (null = 0) for slot i, undefined = the data does not cover it -> whole result null.
// -> { perArray: [[kWh per slot]], total: [kWh per slot], sun: [{az, elev}] (slot middle), shaded: [[bool per slot]] (a sample lost its beam) }
function hourly({ ghiAt, dayStartSec, n, pv, loc }) {
  const arrays = arraysOf(pv);
  const perArray = arrays.map(() => []);
  const shadedOut = arrays.map(() => []);
  const total = [];
  const sun = [];
  const pr = pv.performanceRatio;
  for (let i = 0; i < n; i++) {
    const t0 = dayStartSec + i * 3600;
    const ghiRaw = ghiAt(i);
    if (ghiRaw === undefined) return null;
    const ghi = ghiRaw === null ? 0 : ghiRaw;
    const mid = astro.sunPosition(new Date((t0 + 1800) * 1000), loc.latitude, loc.longitude);
    sun.push({ az: mid.azimuth, elev: mid.elevation });
    const pts = SAMPLE_MIN.map((m) => astro.sunPosition(new Date((t0 + m * 60) * 1000), loc.latitude, loc.longitude));
    const meanSin = pts.reduce((s, p) => s + Math.max(0, Math.sin(p.elevation * RAD)), 0) / pts.length;
    const d = new Date((t0 + 1800) * 1000);
    const doy = Math.round((Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - Date.UTC(d.getUTCFullYear(), 0, 0)) / 86400000);
    const g0h = 1361 * (1 + 0.033 * Math.cos(2 * Math.PI * doy / 365)) * meanSin;
    const mins = SAMPLE_MIN.map((m) => localMin(t0 + m * 60, loc.timeZoneId));
    if (!(g0h > 0) || !(ghi > 0)) { arrays.forEach((_, k) => { perArray[k].push(0); shadedOut[k].push(false); }); total.push(0); continue; }
    const kt = clamp(ghi / g0h, 0, 1);
    const dhi = ghi * astro.diffuseFraction(kt);
    const bh = ghi - dhi;
    const ai = clamp(bh / g0h, 0, 1);
    const upIdx = pts.map((p, j) => j).filter((j) => pts[j].elevation >= MIN_ELEV);
    const up = upIdx.map((j) => pts[j]);
    const sinSum = up.reduce((s, p) => s + Math.sin(p.elevation * RAD), 0);
    let sum = 0;
    arrays.forEach((a, k) => {
      const b = a.tiltDeg * RAD;
      // cosAOI as in climate/signals facadeGain; a shaded sample loses (part of) its beam but stays in the denominator
      let cos = 0;
      let anyShade = false;
      for (const [u, p] of up.entries()) {
        const f = light(a, p.azimuth, p.elevation, mins[upIdx[u]]);
        if (f < 1) anyShade = true;
        if (f === 0) continue;
        const h = p.elevation * RAD;
        cos += f * Math.max(0, Math.sin(h) * Math.cos(b) + Math.cos(h) * Math.sin(b) * Math.cos((p.azimuth - a.azimuthDeg) * RAD));
      }
      const rb = sinSum > 0 ? Math.min(RB_MAX, cos / sinSum) : 0;
      const poa = bh * rb + dhi * ((1 - ai) * (1 + Math.cos(b)) / 2 + ai * rb) + ghi * ALBEDO * (1 - Math.cos(b)) / 2;
      const kwh = poa / 1000 * a.kWp * pr;
      perArray[k].push(kwh);
      shadedOut[k].push(anyShade);
      sum += kwh;
    });
    total.push(pv.inverterKw > 0 ? Math.min(sum, pv.inverterKw) : sum);
  }
  return { perArray, total, sun, shaded: shadedOut };
}

module.exports = { totalKWp, pvConfigured, hourly, clearSkyGhi };
