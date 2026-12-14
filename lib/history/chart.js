'use strict';

// Server-rendered SVG charts. No client JavaScript, so no charting library --
// and none is wanted: a chart of a few hundred points is a polyline, two axes
// and some text. The SVG scales with the page, prints, and survives the
// browser's own zoom.
//
// Four things this has to do that a single-series line chart does not:
//
//   * **Two value axes.** Temperature in °C and power in W on one shared axis
//     flattens whichever has the smaller numbers into a straight line at the
//     bottom. Each side gets its own scale.
//   * **A separate band for 0/1 series.** A valve that is only ever open or
//     closed is not a measurement on a value axis; drawn there it compresses
//     everything else. It gets a short strip under the plot, labelled
//     "On"/"Off" instead of 1/0.
//   * **Gaps stay gaps.** A break longer than the series' own sampling interval
//     is an outage, and drawing straight through it invents data. The line is
//     split instead.
//   * **Downsampling that keeps extremes.** Thinning by dropping points loses
//     exactly the peaks a graph is opened for; neighbouring buckets are merged
//     with their true min and max preserved.

const MAX_POINTS = 360;

const W = 720;
const PAD = { top: 12, right: 52, bottom: 26, left: 50 };
const PLOT_H = 182;
const BAND_H = 26;
const BAND_GAP = 16;

// Literal colours, not var(--s1) references into the app's stylesheet. This
// SVG is also embedded standalone in an email, which
// carries no stylesheet at all -- a var() with nothing to resolve it against
// is an invalid paint value, and what that renders as is up to the mail
// client (several were observed falling back to plain black, which is the
// "chart lost all its colour" bug). Values match the admin design system palette.
const SERIES_COLORS = { s1: '#00ADD7', s2: '#6B4EFF', s3: '#00495A', s4: '#C2185B', s5: '#E07A00', s6: '#2E7D32' };
const LINE_COLOR = 'rgba(11,21,32,.12)';
const MUTED_COLOR = '#63707B';
const FONT_MONO = "'IBM Plex Mono',ui-monospace,'SF Mono',Consolas,monospace";

function esc(value) {
  return String(value === undefined || value === null ? '' : value).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function colorVar(name) {
  return SERIES_COLORS[name] || SERIES_COLORS.s1;
}

// Averages neighbouring buckets down to `limit`, keeping the true min and max
// of everything that went into each group.
function downsample(points, limit = MAX_POINTS) {
  if (points.length <= limit) return points;
  const groupSize = Math.ceil(points.length / limit);
  const out = [];
  for (let i = 0; i < points.length; i += groupSize) {
    const group = points.slice(i, i + groupSize);
    let sum = 0; let mn = Infinity; let mx = -Infinity;
    for (const p of group) {
      sum += p.av;
      if (p.mn < mn) mn = p.mn;
      if (p.mx > mx) mx = p.mx;
    }
    out.push({
      t: group[Math.floor(group.length / 2)].t,
      av: sum / group.length,
      mn,
      mx,
    });
  }
  return out;
}

// A gap wider than this is an outage rather than a sampling interval.
//
// The spacing is taken from the data, not from a fixed bucket width, because
// downsampling widens it. The 25th percentile rather than the median: a series
// that is mostly outage has a median sitting *on* one of the holes, which would
// make every gap look normal and bridge them all.
function gapThresholdSec(points) {
  if (points.length < 3) return Infinity;
  const deltas = [];
  for (let i = 1; i < points.length; i++) deltas.push(points[i].t - points[i - 1].t);
  deltas.sort((a, b) => a - b);
  return deltas[Math.floor(deltas.length * 0.25)] * 2.5;
}

// Round numbers for axis ticks. An axis labelled 6.837 / 11.229 / 15.621 is
// technically correct and unreadable.
function niceScale(lo, hi) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { lo: 0, hi: 1, step: 1 };
  if (lo === hi) { lo -= 1; hi += 1; }
  const span = hi - lo;
  const rawStep = span / 4;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const normalized = rawStep / magnitude;
  const stepMultiple = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  const step = stepMultiple * magnitude;
  return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step) * step, step };
}

function formatTick(value, step) {
  const decimals = step >= 10 ? 0 : step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
  const s = value.toFixed(decimals);
  return /^-0(\.0+)?$/.test(s) ? s.slice(1) : s; // no "-0.0" from float drift
}

function formatTime(sec, spanSec, timeZone) {
  const opts = spanSec <= 2 * 86400
    ? { hour: '2-digit', minute: '2-digit' }
    : { day: '2-digit', month: '2-digit' };
  try {
    return new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: timeZone || 'UTC' }).format(new Date(sec * 1000));
  } catch (_) {
    return new Intl.DateTimeFormat('en-GB', opts).format(new Date(sec * 1000));
  }
}

// Builds the polyline point strings for one series, split at outages.
function segmentsFor(points, xOf, yOf) {
  const threshold = gapThresholdSec(points);
  const segments = [];
  let current = [];
  for (let i = 0; i < points.length; i++) {
    if (i > 0 && points[i].t - points[i - 1].t > threshold) {
      if (current.length) segments.push(current);
      current = [];
    }
    current.push(`${xOf(points[i].t)},${yOf(points[i].av)}`);
  }
  if (current.length) segments.push(current);
  return segments;
}

// A step series draws horizontally to the next timestamp, then jumps. Drawing
// it as a straight line between samples would show a valve gliding from closed
// to open over twenty minutes, which is not what happened.
function stepPoints(points, xOf, yOf) {
  const out = [];
  for (let i = 0; i < points.length; i++) {
    if (i > 0) out.push(`${xOf(points[i].t)},${yOf(points[i - 1].av)}`);
    out.push(`${xOf(points[i].t)},${yOf(points[i].av)}`);
  }
  return out;
}

// Formats one number for display.
function fmt(value) {
  if (!Number.isFinite(value)) return '—';
  const decimals = Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2;
  return value.toFixed(decimals);
}

// Builds the hover tooltip text for each x position: the time, then every
// series' value at (or nearest to) that moment.
//
// Capped at MAX_HOVER_COLUMNS. One rectangle per raw sample would put hundreds
// of extra nodes in every chart on every dashboard, which costs more page
// weight than the feature is worth; at this density the columns are still only
// a couple of pixels wide.
const MAX_HOVER_COLUMNS = 120;

function buildHoverColumns(series, { fromSec, span, timeZone, on = 'On', off = 'Off' }) {
  const drawn = series.filter((s) => s.points && s.points.length);
  if (!drawn.length) return [];

  // A shared set of x positions, taken from the densest series so the columns
  // line up with where readings actually are.
  const densest = drawn.reduce((a, b) => (b.points.length > a.points.length ? b : a), drawn[0]);
  const step = Math.max(1, Math.ceil(densest.points.length / MAX_HOVER_COLUMNS));
  const columns = [];
  for (let i = 0; i < densest.points.length; i += step) {
    const t = densest.points[i].t;
    const lines = [formatTime(t, span, timeZone)];
    for (const s of drawn) {
      const point = nearestPoint(s.points, t, span);
      if (!point) continue;
      const unit = s.unit ? ` ${s.unit}` : '';
      // A 0/1 series reads as a state, not as a number -- "1 " next to a
      // temperature says nothing about whether the valve was open.
      const value = s.axis === 'band' || s.style === 'step'
        ? (point.av > 0.5 ? on : off)
        : `${fmt(point.av)}${unit}`;
      lines.push(`${s.label}: ${value}`);
    }
    columns.push({ t, title: lines.join('\n') });
  }
  return columns;
}

// How far a tooltip may reach for a reading, as a fraction of the visible
// window. Beyond this the tooltip stays silent for that series rather than
// quoting a value from the other end of the chart.
const HOVER_REACH = 0.05;

// The reading nearest a given time, or null when the series has nothing close
// enough -- a series with a gap here must not borrow a value from the far side
// of it and imply a measurement that never happened.
//
// Two bounds, because either alone leaves a hole. The series' own sampling
// interval is the natural one, but a series with fewer than three readings has
// no interval to infer and would then borrow across the entire chart; the
// window fraction covers exactly that case, and caps the dense case too.
function nearestPoint(points, t, spanSec) {
  if (!points.length) return null;
  let best = null;
  let bestDistance = Infinity;
  for (const p of points) {
    const distance = Math.abs(p.t - t);
    if (distance < bestDistance) { bestDistance = distance; best = p; }
    else if (p.t > t) break; // points are sorted; distance only grows from here
  }
  const byInterval = gapThresholdSec(points);
  const byWindow = Number.isFinite(spanSec) && spanSec > 0 ? spanSec * HOVER_REACH : Infinity;
  const tolerance = Math.min(byInterval, byWindow);
  return Number.isFinite(tolerance) && bestDistance > tolerance ? null : best;
}

/**
 * series: [{ label, unit, color, style, axis, points: [{t, av, mn, mx}] }]
 *   style: line | area | bar | step
 *   axis:  left | right | band
 *   minTop (optional): the axis reaches at least this value, so tiny amounts do not fill the plot
 *   dash (optional): dashed line; zero (optional): an area is filled from 0, not from the bottom of the axis
 * options linkOf(t) -> href or null: kept as data-href on the hover column (tap-to-read adds the link)
 * options stack: bar series are stacked per timestamp (positive and negative apart), full slot width, never downsampled
 * options width/plotH: size of the viewBox and plot; marks [{t, label}]: dashed vertical lines; timeAxis: false hides the time labels
 */
function chart(series, { fromSec, toSec, timeZone, height = null, showBand = true, on = 'On', off = 'Off', fallbackLabel = 'Chart', width: viewW = W, plotH = PLOT_H, marks = [], timeAxis = true, linkOf = null, stack = false } = {}) {
  const bandSeries = series.filter((s) => s.axis === 'band' || s.style === 'step');
  const valueSeries = series.filter((s) => !bandSeries.includes(s));
  const hasBand = showBand && bandSeries.length > 0;

  const plotTop = PAD.top;
  const plotBottom = plotTop + plotH;
  const bandTop = plotBottom + BAND_GAP;
  const bandBottom = bandTop + BAND_H;
  const axisBottom = hasBand ? bandBottom : plotBottom;
  const totalH = height || axisBottom + (timeAxis ? PAD.bottom : 6);

  const x0 = PAD.left;
  const x1 = viewW - PAD.right;
  const span = Math.max(1, toSec - fromSec);
  const xOf = (t) => +(x0 + ((x1 - x0) * (t - fromSec)) / span).toFixed(2);

  // Each axis is scaled over the series that actually sit on it.
  const scaleFor = (side) => {
    const own = valueSeries.filter((s) => (s.axis === 'right' ? 'right' : 'left') === side);
    if (!own.length) return null;
    let lo = Infinity; let hi = -Infinity;
    for (const s of own) {
      for (const p of s.points) {
        if (p.mn < lo) lo = p.mn;
        if (p.mx > hi) hi = p.mx;
      }
    }
    if (!Number.isFinite(lo)) return null;
    if (stack) {
      const up = new Map(); const down = new Map();
      for (const s of own) if (s.style === 'bar') for (const p of s.points) { const m = p.av < 0 ? down : up; m.set(p.t, (m.get(p.t) || 0) + p.av); }
      hi = Math.max(hi, ...up.values());
      lo = Math.min(lo, ...down.values());
    }
    for (const s of own) if (Number.isFinite(s.minTop)) hi = Math.max(hi, s.minTop);
    for (const s of own) if (Number.isFinite(s.minBottom)) lo = Math.min(lo, s.minBottom);
    // bars encode magnitude, so their axis must include 0
    if (own.some((s) => s.style === 'bar')) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); if (lo === hi) hi = 1; }
    const nice = niceScale(lo, hi);
    return {
      ...nice,
      yOf: (v) => +(plotBottom - ((plotBottom - plotTop) * (v - nice.lo)) / (nice.hi - nice.lo || 1)).toFixed(2),
    };
  };
  const left = scaleFor('left');
  const right = scaleFor('right');

  const parts = [];

  // Every element below carries its own paint, stroke-width and font as
  // attributes rather than a CSS class: this SVG is also embedded standalone
  // in an email, which carries no stylesheet, and an
  // attribute needs none to take effect.
  const lblAttrs = `font-family="${FONT_MONO}" font-size="10" fill="${MUTED_COLOR}"`;

  // Grid and value-axis ticks, from whichever axis exists.
  const gridScale = left || right;
  if (gridScale) {
    for (let v = gridScale.lo; v <= gridScale.hi + 1e-9; v += gridScale.step) {
      const y = gridScale.yOf(v);
      parts.push(`<line x1="${x0}" y1="${y}" x2="${x1}" y2="${y}" stroke="${LINE_COLOR}" stroke-dasharray="2 4"></line>`);
    }
  }
  parts.push(`<line x1="${x0}" y1="${plotBottom}" x2="${x1}" y2="${plotBottom}" stroke="${LINE_COLOR}"></line>`);
  if (left) {
    for (let v = left.lo; v <= left.hi + 1e-9; v += left.step) {
      parts.push(`<text ${lblAttrs} text-anchor="end" x="${x0 - 6}" y="${left.yOf(v) + 3}">${esc(formatTick(v, left.step))}</text>`);
    }
  }
  if (right) {
    for (let v = right.lo; v <= right.hi + 1e-9; v += right.step) {
      parts.push(`<text ${lblAttrs} x="${x1 + 6}" y="${right.yOf(v) + 3}">${esc(formatTick(v, right.step))}</text>`);
    }
  }

  // Several bar series sit side by side inside one slot; one bar series fills it (output unchanged).
  const bars = valueSeries.filter((s) => s.style === 'bar' && s.points.length);

  // stacked bars: one shared slot width from the closest timestamps, and the running top of each column
  const times = stack ? [...new Set(bars.flatMap((s) => s.points.map((p) => p.t)))].sort((a, b) => a - b) : [];
  const gap = times.length > 1 ? Math.min(...times.slice(1).map((t, i) => xOf(t) - xOf(times[i]))) : (x1 - x0) / 8;
  const stacked = new Map(); // `${axis}|${sign}|${t}` -> sum so far

  // Value series.
  for (const s of valueSeries) {
    const scale = s.axis === 'right' ? right : left;
    if (!scale || !s.points.length) continue;
    const pts = downsample(s.points);
    const stroke = colorVar(s.color);

    if (s.style === 'bar' && stack) {
      const width = Math.max(1, Math.min(48, gap * 0.7));
      for (const p of s.points) {
        if (!p.av) continue;
        const key = `${s.axis}|${p.av < 0}|${p.t}`;
        const from = stacked.get(key) || 0;
        stacked.set(key, from + p.av);
        const a = scale.yOf(from);
        const b = scale.yOf(from + p.av);
        parts.push(`<rect x="${(xOf(p.t) - width / 2).toFixed(2)}" y="${Math.min(a, b)}" width="${width.toFixed(2)}" height="${Math.abs(a - b).toFixed(2)}" fill="${stroke}"></rect>`);
      }
      continue;
    }

    if (s.style === 'bar') {
      // Bars are placed by their own timestamp and sized from the spacing, so a
      // gap in the data leaves a gap in the bars rather than widening them.
      const step = pts.length > 1 ? (xOf(pts[1].t) - xOf(pts[0].t)) : (x1 - x0) / 8;
      const slot = Math.max(2, Math.min(48, step * 0.7));
      const width = Math.max(1, slot / bars.length);
      const shift = bars.indexOf(s) * width;
      for (const p of pts) {
        const y = scale.yOf(p.av);
        const base = scale.yOf(Math.max(scale.lo, 0));
        const top = Math.min(y, base);
        const h = Math.max(1, Math.abs(base - y));
        parts.push(`<rect x="${(xOf(p.t) - slot / 2 + shift).toFixed(2)}" y="${top}" width="${width.toFixed(2)}" height="${h.toFixed(2)}" rx="2" fill="${stroke}"></rect>`);
      }
      continue;
    }

    // The min/max band goes behind the line, so the line stays the thing you read.
    if (s.band && pts.length > 1) {
      const upper = pts.map((p) => `${xOf(p.t)},${scale.yOf(p.mx)}`);
      const lower = pts.slice().reverse().map((p) => `${xOf(p.t)},${scale.yOf(p.mn)}`);
      parts.push(`<polygon fill="${stroke}" stroke="none" opacity="0.14" points="${upper.concat(lower).join(' ')}"></polygon>`);
    }

    if (s.style === 'area') {
      const base = scale.yOf(s.zero ? Math.min(scale.hi, Math.max(scale.lo, 0)) : scale.lo);
      for (const seg of segmentsFor(pts, xOf, scale.yOf)) {
        if (seg.length < 2) continue;
        const first = seg[0].split(',')[0];
        const last = seg[seg.length - 1].split(',')[0];
        parts.push(`<polygon fill="${stroke}" stroke="none" opacity="0.12" points="${first},${base} ${seg.join(' ')} ${last},${base}"></polygon>`);
      }
    }
    for (const seg of segmentsFor(pts, xOf, scale.yOf)) {
      if (seg.length === 1) {
        const [px, py] = seg[0].split(',');
        parts.push(`<circle cx="${px}" cy="${py}" r="2" fill="${stroke}"></circle>`);
        continue;
      }
      parts.push(`<polyline fill="none" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"${s.dash ? ' stroke-dasharray="6 4"' : ''} points="${seg.join(' ')}"></polyline>`);
    }
  }

  // The 0/1 band.
  if (hasBand) {
    const yOf = (v) => (v > 0.5 ? bandTop : bandBottom);
    parts.push(`<line x1="${x0}" y1="${bandBottom}" x2="${x1}" y2="${bandBottom}" stroke="${LINE_COLOR}" stroke-dasharray="2 4"></line>`);
    parts.push(`<text ${lblAttrs} text-anchor="end" x="${x0 - 6}" y="${bandTop + 4}">${esc(on)}</text>`);
    parts.push(`<text ${lblAttrs} text-anchor="end" x="${x0 - 6}" y="${bandBottom + 4}">${esc(off)}</text>`);
    for (const s of bandSeries) {
      if (!s.points.length) continue;
      const pts = downsample(s.points);
      parts.push(`<polyline fill="none" stroke="${colorVar(s.color)}" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round" points="${stepPoints(pts, xOf, yOf).join(' ')}"></polyline>`);
    }
  }

  // Time axis: five labels, first and last pinned to the window's real edges so
  // the chart states the period it covers rather than implying one.
  for (let i = 0; timeAxis && i <= 4; i++) {
    const t = fromSec + (span * i) / 4;
    const anchor = i === 0 ? 'start' : i === 4 ? 'end' : 'middle';
    const x = i === 0 ? x0 : i === 4 ? x1 : xOf(t);
    parts.push(`<text ${lblAttrs} text-anchor="${anchor}" x="${x}" y="${axisBottom + 20}">${esc(formatTime(t, span, timeZone))}</text>`);
  }

  for (const m of marks) {
    if (m.t < fromSec || m.t > toSec) continue;
    const x = xOf(m.t);
    parts.push(`<line class="mark" x1="${x}" y1="${plotTop}" x2="${x}" y2="${axisBottom}" stroke="${MUTED_COLOR}" stroke-dasharray="3 3"></line>`);
    if (m.label) parts.push(`<text ${lblAttrs} x="${x + 4}" y="${plotTop + 8}">${esc(m.label)}</text>`);
  }

  // Hover readout, without a line of JavaScript.
  //
  // A column of invisible rectangles covers the plot; each carries an SVG
  // <title>, which every browser renders as its own native tooltip on hover.
  // That is genuinely all it takes, and it degrades honestly: on a touch panel
  // there is no hover, and the value is still readable from the min/avg/max
  // line under the chart.
  //
  // One band per x position rather than one per point, so the tooltip lists
  // every series at that moment -- which is the actual question ("what was the
  // temperature when consumption spiked?") and not answerable by hovering a
  // single curve.
  const hoverColumns = buildHoverColumns(series, { fromSec, span, timeZone, on, off });
  for (const column of hoverColumns) {
    const width = Math.max(2, (x1 - x0) / Math.max(1, hoverColumns.length));
    const cx = xOf(column.t);
    const href = linkOf && linkOf(column.t);
    parts.push(`<rect class="hover"${href ? ` data-href="${esc(href)}"` : ''} fill="transparent" x="${(cx - width / 2).toFixed(2)}" y="${plotTop}" `
      + `width="${width.toFixed(2)}" height="${(axisBottom - plotTop).toFixed(2)}">`
      + `<title>${esc(column.title)}</title></rect>`);
  }

  const labels = series.map((s) => `${s.label}${s.unit ? ` (${s.unit})` : ''}`).join(', ');
  return `<svg class="chart" viewBox="0 0 ${viewW} ${totalH}" width="100%" role="img" aria-label="${esc(labels || fallbackLabel)}">${parts.join('')}</svg>`;
}

// "Nothing recorded yet" must look different from "recorded, and it was flat".
function emptyChart(message) {
  return `<svg class="chart" viewBox="0 0 ${W} 120" width="100%" role="img" aria-label="${esc(message)}">`
    + `<text font-family="${FONT_MONO}" font-size="10" fill="${MUTED_COLOR}" text-anchor="middle" x="${W / 2}" y="64">${esc(message)}</text></svg>`;
}

// Min/avg/max plus the latest value, for the line under a chart.
function seriesStats(points) {
  if (!points || !points.length) return null;
  let mn = Infinity; let mx = -Infinity; let sum = 0; let n = 0;
  for (const p of points) {
    if (p.mn < mn) mn = p.mn;
    if (p.mx > mx) mx = p.mx;
    sum += p.av; n += 1;
  }
  return { min: mn, max: mx, avg: sum / n, last: points[points.length - 1].av, count: n };
}

// Everything that actually paints the chart is now inlined on each element
// (see the comment by SERIES_COLORS above) so the SVG stands on its own in an
// email with no stylesheet at all. What is left here is purely a browser
// enhancement that degrades safely to nothing without it: :hover has no
// presentation-attribute equivalent, and height:auto is a fallback for the
// (rare) client that ignores the width="100%" already on the <svg> itself.
const CHART_STYLE = `
  svg.chart{height:auto; display:block}
  /* The hover target's resting state (fill:transparent) is inlined so it
     still receives pointer events without this stylesheet; only the tint
     that shows which column is under the pointer needs CSS. */
  .hover:hover{fill:var(--accent); fill-opacity:.07}
`;

module.exports = {
  W, PAD, MAX_POINTS, MAX_HOVER_COLUMNS, CHART_STYLE,
  esc, colorVar, downsample, gapThresholdSec, niceScale, formatTick,
  segmentsFor, stepPoints, chart, emptyChart, seriesStats,
  buildHoverColumns, nearestPoint,
};
