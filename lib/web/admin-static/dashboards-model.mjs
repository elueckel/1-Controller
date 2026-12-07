// Pure geometry and numbers of the energy flow and the Sankey on /dashboards (no DOM, no text; testable in Node). Layout follows mockup/dashboards.html.
import { COMPASS } from './compass.mjs';

export const ACTIVE_W = 20; // below this a line is idle (sensor noise): in particular no "selling" without a real surplus
export const BIG_W = 1000; // consumers from 1 kW sit left of the house, smaller ones right
const MAX_LEFT = 5;
const MAX_RIGHT = 6;
const HUB = { x: 450, y: 270 };
// big consumers keep clear of the battery (y 216..324, its +/- figure down to 352): they alternate above and below it, 70 apart
const bigY = (i) => (i % 2 ? 392 + 70 * Math.floor(i / 2) : 170 - 70 * Math.floor(i / 2));

export const strokeOf = (w) => ({ glow: Math.min(24, 2 + (w / 1000) * 4), line: Math.min(6, 1.5 + (w / 1000) * 0.6) });

// loads [{name, w, heat}] + restW -> {left, right}: sorted by power, "rest" last on the right, small ones beyond the limit merged into it
export function splitLoads(loads, restW) {
  const sorted = [...loads].sort((a, b) => b.w - a.w);
  const left = sorted.filter((l) => l.w >= BIG_W).slice(0, MAX_LEFT);
  const others = sorted.filter((l) => !left.includes(l));
  const right = others.slice(0, MAX_RIGHT);
  const rest = others.slice(MAX_RIGHT).reduce((a, l) => a + l.w, restW || 0);
  if (rest >= ACTIVE_W) right.push({ rest: true, w: rest, heat: false });
  return { left, right };
}

// live = liveFlows() of the server -> nodes and links of the picture (viewBox 900 x 600, taller upwards with many big consumers: top)
// narrow: no consumer links, the page lists the consumers below the picture
export function flowLayout(live, { narrow = false } = {}) {
  const on = (w) => w !== null && w >= ACTIVE_W;
  const links = [];
  const link = (kind, d, w) => links.push({ kind, d, w: on(w) ? w : 0 });
  const selling = on(live.exportW);
  const charging = on(live.chargeW);
  const { left, right } = splitLoads(live.loads, live.restW);
  const step = Math.min(98, 500 / Math.max(1, right.length));
  const place = (l, y, dir) => {
    const x = HUB.x + dir * 260;
    const r = Math.min(30, 10 + 20 * Math.sqrt(l.w / 2000));
    // left: the line leaves the house at 10:30 or 7:30 and is level before it passes the battery
    const d = dir > 0 ? `M${HUB.x + 62} ${HUB.y} C${HUB.x + 150} ${HUB.y} ${HUB.x + 150} ${y} ${x - r} ${y}`
      : `M406 ${y < HUB.y ? 226 : 314} C370 ${y} 340 ${y} ${x + r} ${y}`;
    if (!narrow) link(l.heat ? 'heat' : 'house', d, l.w);
    return { ...l, x, y, r, dir };
  };
  const loads = [...left.map((l, i) => place(l, bigY(i), -1)), ...right.map((l, i) => place(l, HUB.y + (i - (right.length - 1) / 2) * step, 1))];
  // the heading over the big ones moves up with them; top = upper edge of the viewBox
  const bigTitleY = Math.min(26, ...loads.filter((l) => l.dir < 0).map((l) => l.y - 44));
  if (live.has.pv) link('pv', 'M450 112 L450 208', live.pvW);
  if (live.has.battery) link('bat', charging ? 'M388 270 L334 270' : 'M334 270 L388 270', charging ? live.chargeW : live.dischargeW);
  if (live.has.grid) link('grid', selling ? 'M450 332 L450 488' : 'M450 488 L450 332', selling ? live.exportW : live.importW);
  return {
    links, loads, selling, charging, discharging: on(live.dischargeW), importing: on(live.importW), producing: on(live.pvW),
    hasLeft: left.length > 0, hasRight: right.length > 0, bigTitleY, top: Math.min(0, bigTitleY - 20),
  };
}

// links = {pvHome, pvBat, pvExport, gridHome, gridBat, batHome} (kWh or euro), consumers [{name, value, heat}] ->
// {sources, targets, parts, bands, total}: 3 columns, both main columns add up to total
export function sankeyLayout(links, consumers = []) {
  const v = (x) => Math.max(0, x || 0);
  const L = Object.fromEntries(['pvHome', 'pvBat', 'pvExport', 'gridHome', 'gridBat', 'batHome'].map((k) => [k, v(links[k])]));
  const sources = [{ key: 'pv', v: L.pvHome + L.pvBat + L.pvExport }, { key: 'grid', v: L.gridHome + L.gridBat }, { key: 'bat', v: L.batHome }];
  const targets = [{ key: 'house', v: L.pvHome + L.gridHome + L.batHome }, { key: 'charge', v: L.pvBat + L.gridBat }, { key: 'export', v: L.pvExport }];
  const total = sources.reduce((a, n) => a + n.v, 0);
  const house = targets[0].v;
  const parts = consumers.filter((c) => c.value > 0).sort((a, b) => b.value - a.value).slice(0, 3).map((c) => ({ key: 'part', name: c.name, heat: c.heat, v: c.value }));
  const used = parts.reduce((a, n) => a + n.v, 0);
  if (used > house && used > 0) for (const p of parts) p.v = (p.v / used) * house; // rounding between the two valuations
  if (parts.length && house - used > house * 0.005) parts.push({ key: 'other', v: house - used });
  const k = total > 0 ? 310 / total : 0;
  const column = (x, nodes, gap, of) => {
    let y = 52;
    for (const n of nodes) { Object.assign(n, { x, y, h: n.v * k, in: y, out: y, of }); y += n.h + gap + (n.key === 'house' ? 84 : 0); }
  };
  column(190, sources, 46, total);
  column(440, targets, 46, total);
  column(690, parts, 38, house);
  const bands = [];
  const band = (a, b, value, color) => {
    if (!(value > 0)) return;
    const x0 = a.x + 16;
    const x1 = b.x;
    const m = (x0 + x1) / 2;
    const h = value * k;
    const y0 = a.out;
    const y1 = b.in;
    a.out += h;
    b.in += h;
    bands.push({ from: a, to: b, v: value, color, d: `M${x0} ${y0}C${m} ${y0} ${m} ${y1} ${x1} ${y1}V${y1 + h}C${m} ${y1 + h} ${m} ${y0 + h} ${x0} ${y0 + h}Z` });
  };
  const [pv, grid, bat] = sources;
  const [home, charge, exp] = targets;
  band(pv, home, L.pvHome, 'pv'); band(pv, charge, L.pvBat, 'pv'); band(pv, exp, L.pvExport, 'pv-faint');
  band(grid, home, L.gridHome, 'grid'); band(grid, charge, L.gridBat, 'grid');
  band(bat, home, L.batHome, 'bat');
  for (const p of parts) band(home, p, p.v, p.heat ? 'heat' : p.key === 'other' ? 'other' : 'house');
  return { sources, targets, parts, bands, total, height: Math.max(564, ...[...targets, ...parts].map((n) => n.y + n.h + 40)) };
}

// wind direction in degrees -> the nearest of the 8 compass codes
export const compassCode = (deg) => Object.keys(COMPASS)[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
