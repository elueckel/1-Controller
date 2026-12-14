'use strict';

const assert = require('assert');
const c = require('../lib/history/chart');

const pt = (t, v) => ({ t, av: v, mn: v, mx: v });

// --- downsampling keeps the extremes, which is its whole justification -------
{
  const points = [];
  for (let i = 0; i < 1000; i++) points.push(pt(i * 60, 100));
  points[500] = pt(500 * 60, 2500); // one spike

  const out = c.downsample(points, 100);
  assert.ok(out.length <= 100, 'must actually thin the series');
  assert.strictEqual(Math.max(...out.map((p) => p.mx)), 2500,
    'the peak must survive downsampling -- dropping points would lose it');
  assert.ok(Math.max(...out.map((p) => p.av)) < 2500, 'the average must not be the peak');

  // A short series is returned untouched.
  const few = [pt(0, 1), pt(60, 2)];
  assert.strictEqual(c.downsample(few, 100), few);
}

// --- gaps are detected from the data's own spacing ---------------------------
{
  // One point a minute, then a two-hour hole.
  const points = [];
  for (let i = 0; i < 20; i++) points.push(pt(i * 60, 10));
  for (let i = 0; i < 20; i++) points.push(pt(7200 + i * 60, 10));

  const segs = c.segmentsFor(points, (t) => t, (v) => v);
  assert.strictEqual(segs.length, 2, 'an outage must split the line, not be drawn through');
  assert.strictEqual(segs[0].length, 20);

  // A series that is *mostly* outage. Deltas are 60, 60, ~200000, 200000,
  // 200000: the median sits at 200 000 -- on a hole -- so a median-based
  // threshold would declare every hole normal and bridge all of them. The 25th
  // percentile lands on the 60 s the source actually reports at.
  const sparse = [pt(0, 1), pt(60, 1), pt(120, 1), pt(200000, 1), pt(400000, 1), pt(600000, 1)];
  const deltas = [60, 60, 199880, 200000, 200000].sort((a, b) => a - b);
  assert.strictEqual(deltas[Math.floor(deltas.length / 2)], 199880, 'the median really does sit on a hole');
  assert.strictEqual(c.gapThresholdSec(sparse), 150, 'the threshold comes from the real sampling interval');
  assert.strictEqual(c.segmentsFor(sparse, (t) => t, (v) => v).length, 4,
    'every hole in a mostly-empty series must still split the line');

  // Too few points to judge spacing: never invent a gap.
  assert.strictEqual(c.gapThresholdSec([pt(0, 1), pt(999999, 1)]), Infinity);
}

// --- axis ticks are round numbers --------------------------------------------
{
  const s = c.niceScale(6.837, 15.621);
  assert.strictEqual(s.lo % s.step, 0, 'the axis must start on a multiple of the step');
  assert.ok(s.lo <= 6.837 && s.hi >= 15.621, 'the range must contain the data');
  assert.ok([1, 2, 5, 10].includes(s.step / Math.pow(10, Math.floor(Math.log10(s.step)))));

  // A flat series must still produce a usable axis rather than dividing by zero.
  const flat = c.niceScale(20, 20);
  assert.ok(flat.hi > flat.lo);
  const broken = c.niceScale(NaN, NaN);
  assert.ok(Number.isFinite(broken.lo) && Number.isFinite(broken.hi));
}

// --- step series draw as steps, not as diagonals -----------------------------
{
  const pts = [pt(0, 0), pt(100, 1), pt(200, 0)];
  const out = c.stepPoints(pts, (t) => t, (v) => (v > 0.5 ? 10 : 20));
  // Between two samples there must be a corner at the old height, otherwise the
  // valve appears to glide open over the whole interval.
  assert.deepStrictEqual(out, ['0,20', '100,20', '100,10', '200,10', '200,20']);
}

// --- two axes get their own scales -------------------------------------------
{
  const svg = c.chart([
    { label: 'Temperatur', unit: '°C', color: 's1', style: 'line', axis: 'left', points: [pt(0, 8), pt(3600, 21)] },
    { label: 'Leistung', unit: 'W', color: 's2', style: 'line', axis: 'right', points: [pt(0, 120), pt(3600, 2100)] },
  ], { fromSec: 0, toSec: 3600, timeZone: 'Europe/Berlin' });

  assert.ok(svg.startsWith('<svg'), 'must produce an SVG element');
  // Literal colours, not var(--s1) references -- this SVG is also embedded
  // standalone in an email with no stylesheet to resolve a var() against.
  assert.ok(svg.includes('#00ADD7') && svg.includes('#6B4EFF'), 'both series must be drawn');
  // A shared axis would put the 21 °C line flat on the floor next to 2100 W.
  // Two scales means tick labels from both ranges appear.
  assert.ok(/>2[01]</.test(svg), 'the temperature axis must be labelled in its own range');
  assert.ok(/>(1500|2000|2100|2500)</.test(svg), 'the power axis must be labelled in its own range');
  assert.ok(svg.includes('aria-label'), 'the chart must be described for screen readers');
}

// --- a 0/1 series lands in the band, labelled in words -----------------------
{
  const svg = c.chart([
    { label: 'Temperatur', unit: '°C', color: 's1', style: 'line', axis: 'left', points: [pt(0, 8), pt(3600, 21)] },
    { label: 'Ventil', unit: '', color: 's4', style: 'step', axis: 'band', points: [pt(0, 0), pt(1800, 1), pt(3600, 0)] },
  ], { fromSec: 0, toSec: 3600 });

  assert.ok(svg.includes('>On<') && svg.includes('>Off<'),
    'a binary series is labelled in words, not as 1 and 0');
  assert.ok(svg.includes('stroke-width="1.75"'), 'the band series must draw at its own, thinner stroke width');

  // The band series must not drag the value axis down to 0. With the valve on
  // the shared axis, the scale would have to span 0..21 and the temperature
  // curve would lose most of its height.
  const withoutBand = c.chart([
    { label: 'Temperatur', unit: '°C', color: 's1', style: 'line', axis: 'left', points: [pt(0, 8), pt(3600, 21)] },
  ], { fromSec: 0, toSec: 3600 });
  // Compare the value-axis ticks themselves -- label text and y position --
  // ignoring the band's own "On"/"Off" markers.
  const valueTicks = (s) => (s.match(/text-anchor="end" x="[\d.-]+" y="([\d.]+)">([^<]+)</g) || [])
    .map((m) => /y="([\d.]+)">([^<]+)</.exec(m).slice(1, 3).join('@'))
    .filter((entry) => /@[\d,.]+$/.test(entry));
  assert.deepStrictEqual(valueTicks(svg), valueTicks(withoutBand),
    'adding a 0/1 band must not move or rescale the value axis');
  assert.ok(valueTicks(svg).length >= 3, 'the comparison must actually be looking at ticks');
}

// --- a style that draws nothing is not silently accepted ---------------------
{
  const bars = c.chart([
    { label: 'Verbrauch', unit: 'kWh', color: 's1', style: 'bar', axis: 'left', points: [pt(0, 8), pt(86400, 11), pt(172800, 9)] },
  ], { fromSec: 0, toSec: 172800 });
  assert.ok(bars.includes('<rect'), 'a bar series must produce rectangles');
  assert.ok(!bars.includes('<polyline'), 'a bar series must not also draw a line');
}

// --- bar axes start at 0, no negative or "-0" ticks ---------------------------
{
  for (const vals of [[0.8, 1.6, 1.1], [0.5, 0.5, 0.5], [0, 0, 0]]) {
    const svg = c.chart([{ label: 'V', unit: 'kWh', color: 's1', style: 'bar', axis: 'left', points: vals.map((v, i) => pt(i * 3600, v)) }], { fromSec: 0, toSec: 10800 });
    const ticks = (svg.match(/text-anchor="end"[^>]*>([^<]+)</g) || []).map((m) => parseFloat(/>([^<]+)</.exec(m)[1]));
    assert.strictEqual(Math.min(...ticks), 0, `bars ${vals}: lowest tick is 0`);
    assert.ok(!/>-\d/.test(svg.replace(/<[^>]*stroke[^>]*>/g, '')) , `bars ${vals}: no negative tick`);
  }
  assert.strictEqual(c.formatTick(-1e-17, 0.2), '0.0');
}

// --- degenerate input must not produce a broken document ---------------------
{
  const empty = c.chart([], { fromSec: 0, toSec: 3600 });
  assert.ok(empty.startsWith('<svg') && empty.endsWith('</svg>'));

  const noPoints = c.chart([
    { label: 'x', unit: '', color: 's1', style: 'line', axis: 'left', points: [] },
  ], { fromSec: 0, toSec: 3600 });
  assert.ok(noPoints.startsWith('<svg'));

  // A single point cannot be a line; it must still be visible.
  const single = c.chart([
    { label: 'x', unit: '', color: 's1', style: 'line', axis: 'left', points: [pt(1800, 5)] },
  ], { fromSec: 0, toSec: 3600 });
  assert.ok(single.includes('<circle'), 'a lone reading must be drawn as a point');

  assert.ok(c.emptyChart('Noch nichts aufgezeichnet').includes('Noch nichts aufgezeichnet'));
}

// --- labels are escaped, not injected ----------------------------------------
{
  const svg = c.chart([
    { label: '<script>alert(1)</script>', unit: '"&"', color: 's1', style: 'line', axis: 'left', points: [pt(0, 1), pt(60, 2)] },
  ], { fromSec: 0, toSec: 60 });
  assert.ok(!svg.includes('<script>'), 'a series label must never reach the document as markup');
  assert.ok(svg.includes('&lt;script&gt;'));
}

// --- stats -------------------------------------------------------------------
{
  const s = c.seriesStats([{ t: 0, av: 10, mn: 5, mx: 15 }, { t: 60, av: 20, mn: 18, mx: 30 }]);
  assert.strictEqual(s.min, 5);
  assert.strictEqual(s.max, 30);
  assert.strictEqual(s.avg, 15);
  assert.strictEqual(s.last, 20, 'the last value is the newest, not the largest');
  assert.strictEqual(c.seriesStats([]), null);
  assert.strictEqual(c.seriesStats(null), null);
}

// --- hover readout: native SVG tooltips, no script ---------------------------
{
  const svg = c.chart([
    { label: 'Temperatur', unit: '°C', color: 's1', style: 'line', axis: 'left',
      points: [pt(0, 8), pt(1800, 14), pt(3600, 21)] },
    { label: 'Leistung', unit: 'W', color: 's2', style: 'line', axis: 'right',
      points: [pt(0, 120), pt(1800, 900), pt(3600, 2100)] },
  ], { fromSec: 0, toSec: 3600, timeZone: 'UTC' });

  assert.ok(svg.includes('<title>'), 'hover values ride on SVG <title>, which needs no JavaScript');
  assert.ok(svg.includes('class="hover"'));
  assert.ok(!/<script/i.test(svg), 'and still no script anywhere');

  // One tooltip must carry *every* series at that moment -- the actual
  // question is "what was the temperature when consumption spiked", which
  // hovering a single curve cannot answer.
  const titles = svg.match(/<title>([\s\S]*?)<\/title>/g) || [];
  assert.ok(titles.length >= 3, 'one hover column per reading');
  assert.ok(titles.some((x) => x.includes('Temperatur') && x.includes('Leistung')),
    'a single tooltip lists both series');
  assert.ok(titles.some((x) => x.includes('°C') && x.includes('W')), 'with their units');
}

// --- a 0/1 series reads as a state in the tooltip, not as a number ----------
{
  const columns = c.buildHoverColumns([
    { label: 'Ventil', unit: '', color: 's4', style: 'step', axis: 'band',
      points: [pt(0, 0), pt(1800, 1)] },
  ], { fromSec: 0, span: 3600, timeZone: 'UTC' });
  assert.ok(columns[0].title.includes('Ventil: Off'));
  assert.ok(columns[1].title.includes('Ventil: On'), '"1" next to a temperature says nothing useful');
}

// --- a series with a gap must not borrow a value across it ------------------
{
  const dense = [];
  for (let i = 0; i < 20; i++) dense.push(pt(i * 60, 10));
  const sparse = [pt(0, 5)]; // one reading at the very start, then nothing

  const columns = c.buildHoverColumns([
    { label: 'Dicht', unit: '', color: 's1', style: 'line', axis: 'left', points: dense },
    { label: 'Lueckig', unit: '', color: 's2', style: 'line', axis: 'left', points: sparse },
  ], { fromSec: 0, span: 1200, timeZone: 'UTC' });

  const last = columns[columns.length - 1];
  assert.ok(last.title.includes('Dicht'));
  assert.ok(!last.title.includes('Lueckig'),
    'a tooltip 19 minutes later must not report a reading that only exists at minute 0');
}

// --- the hover layer stays bounded on a long series -------------------------
{
  const many = [];
  for (let i = 0; i < 5000; i++) many.push(pt(i * 60, i % 30));
  const columns = c.buildHoverColumns([
    { label: 'X', unit: '', color: 's1', style: 'line', axis: 'left', points: many },
  ], { fromSec: 0, span: 300000, timeZone: 'UTC' });
  assert.ok(columns.length <= c.MAX_HOVER_COLUMNS,
    'one rectangle per sample would put thousands of nodes into every dashboard');
  assert.ok(columns.length > 10, 'but there must still be enough to be useful');
}

// --- an empty chart produces no hover layer at all --------------------------
{
  assert.deepStrictEqual(c.buildHoverColumns([], { fromSec: 0, span: 60, timeZone: 'UTC' }), []);
  assert.deepStrictEqual(
    c.buildHoverColumns([{ label: 'x', unit: '', color: 's1', style: 'line', axis: 'left', points: [] }],
      { fromSec: 0, span: 60, timeZone: 'UTC' }), []);
  assert.strictEqual(c.nearestPoint([], 0), null);
}

// the On/Off words of a 0/1 band are caller-supplied (German pages pass An/Aus); default stays English
{
  const band = [{ label: 'v', unit: '', color: 's4', style: 'step', axis: 'band', points: [{ t: 0, av: 1, mn: 1, mx: 1 }, { t: 60, av: 0, mn: 0, mx: 0 }] }];
  const o = { fromSec: 0, toSec: 120, timeZone: 'UTC' };
  assert.ok(c.chart(band, o).includes('>On</text>') && c.chart(band, o).includes('>Off</text>'));
  const de = c.chart(band, { ...o, on: 'An', off: 'Aus' });
  assert.ok(de.includes('>An</text>') && de.includes('>Aus</text>') && de.includes('v: An'));
}

// minTop: a drizzle does not fill the plot
{
  const top = (minTop) => Math.max(...[...c.chart([{ label: 'r', unit: 'mm', color: 's1', style: 'bar', axis: 'left', minTop, points: [pt(0, 0.1), pt(60, 0.2)] }], { fromSec: 0, toSec: 120, timeZone: 'UTC' })
    .matchAll(/text-anchor="end"[^>]*>([^<]+)</g)].map((m) => parseFloat(m[1].replace(',', '.'))));
  assert.ok(top(2) >= 2);
  assert.ok(top(undefined) < 1);
}

// optional size, dashed line, time mark, no time axis; the default stays 720 wide
{
  const s = [{ label: 'x', unit: '', color: 's1', style: 'line', axis: 'left', points: [pt(0, 1), pt(60, 2)] }];
  const o = { fromSec: 0, toSec: 120, timeZone: 'UTC' };
  const plain = c.chart(s, o);
  assert.ok(plain.includes('viewBox="0 0 720 ') && !plain.includes('stroke-dasharray="6 4"') && !plain.includes('class="mark"'));
  const wide = c.chart([{ ...s[0], dash: true }], { ...o, width: 1100, plotH: 70, marks: [{ t: 60, label: 'now' }, { t: 500, label: 'out' }] });
  assert.ok(wide.includes('viewBox="0 0 1100 108"') && wide.includes('stroke-dasharray="6 4"'));
  const x = (50 + (1100 - 52 - 50) / 2).toString();
  assert.ok(wide.includes(`class="mark" x1="${x}"`) && wide.includes('>now</text>') && !wide.includes('>out</text>'));
  assert.ok(!c.chart(s, { ...o, timeAxis: false }).includes('00:00</text>') && plain.includes('00:00</text>'));
}

// stack: bars of one timestamp sit on top of each other at full width; tooltips keep each part
{
  const bar = (label, v) => ({ label, unit: '€', color: 's1', style: 'bar', axis: 'left', points: [pt(0, v), pt(60, v)] });
  const o = { fromSec: -30, toSec: 90, timeZone: 'UTC' };
  const rects = (svg) => [...svg.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)].map((m) => m.slice(1).map(Number));
  const svg = c.chart([bar('a', 2), bar('b', 3)], { ...o, stack: true });
  const [a, , b] = rects(svg);
  assert.ok(a[0] === b[0] && a[2] === b[2] && Math.abs(b[1] + b[3] - a[1]) < 0.05, 'b stands on a');
  assert.ok(svg.includes('a: 2.00 €') && svg.includes('b: 3.00 €') && rects(c.chart([bar('a', 2), bar('b', 3)], o))[0][0] !== rects(c.chart([bar('a', 2), bar('b', 3)], o))[2][0]);
}

console.log('chart-test: ok');
