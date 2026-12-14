// /energy-costs: "prices by time of day" rows (from, to, price) <-> the stored tou shape (zones, defaultZone, windows). Pure, no DOM, no t().
// The server and tariff.js stay the authority; the stored shape is unchanged: one zone per distinct price, one window per row (order = priority).
const MAX_ZONES = 8;
const DAYS = [1, 2, 3, 4, 5, 6, 7];
const minOf = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const timeOk = (s) => typeof s === 'string' && /^\d\d:\d\d$/.test(s);
const fin = (v) => typeof v === 'number' && Number.isFinite(v);

// stored period -> { rows, restCt }; lossless for old data
export function toRows(p) {
  const ct = new Map((p.zones || []).map((z) => [z.id, z.ct]));
  return {
    rows: (p.windows || []).map((w) => ({ from: w.from, to: w.to, ct: ct.has(w.zone) ? ct.get(w.zone) : null, days: [...w.days], ...(w.months ? { months: [...w.months] } : {}) })),
    restCt: ct.has(p.defaultZone) ? ct.get(p.defaultZone) : null,
  };
}

// 7 ISO weekdays x 96 slots, hit test exactly like tariff.js dayPrices (a row over midnight: evening on the listed day, morning on the day after)
export function coverage(rows) {
  const hits = (r, d, s) => {
    const m = s * 15;
    const f = minOf(r.from);
    const to = minOf(r.to);
    const y = d === 1 ? 7 : d - 1;
    return f < to ? m >= f && m < to && r.days.includes(d) : (m >= f && r.days.includes(d)) || (m < to && r.days.includes(y));
  };
  const grid = DAYS.map((d) => Array.from({ length: 96 }, (_, s) => rows.map((r, i) => (hits(r, d, s) ? i : -1)).filter((i) => i >= 0)));
  const hm = (s) => (s === 96 ? '24:00' : `${String(Math.floor(s / 4)).padStart(2, '0')}:${String((s % 4) * 15).padStart(2, '0')}`);
  const perDay = grid.map((slots) => {
    const runs = [];
    for (let s = 0; s < 96; s += 1) {
      if (slots[s].length) continue;
      const last = runs[runs.length - 1];
      if (last && last.end === s) { last.end = s + 1; last.to = hm(s + 1); } else runs.push({ from: hm(s), to: hm(s + 1), end: s + 1 });
    }
    return runs.map(({ from, to }) => ({ from, to }));
  });
  const gaps = [];
  perDay.forEach((runs, i) => {
    if (!runs.length) return;
    const key = JSON.stringify(runs);
    const g = gaps.find((x) => x.key === key);
    if (g) g.days.push(i + 1); else gaps.push({ key, days: [i + 1], runs });
  });
  const overlaps = [];
  for (let a = 0; a < rows.length; a += 1) {
    for (let b = a + 1; b < rows.length; b += 1) {
      const A = rows[a].months;
      const B = rows[b].months;
      if (A && B && !A.some((m) => B.includes(m))) continue;
      if (grid.some((slots) => slots.some((h) => h.includes(a) && h.includes(b)))) overlaps.push([a, b]);
    }
  }
  const covered = Math.min(...grid.map((slots) => slots.filter((h) => h.length).length));
  const byMonth = rows.some((r) => r.months);
  return { full: !gaps.length && !byMonth, hours: covered / 4, gaps: gaps.map(({ days, runs }) => ({ days, runs })), overlaps, byMonth };
}

// rows -> { zones, defaultZone, windows } or { error, vars }; prevZones: ids and names are reused per price so history keeps its zone shares
export function fromRows(rows, restCt, prevZones = [], label = (c) => `${c} ct`) {
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i];
    const n = i + 1;
    if (!timeOk(r.from) || !timeOk(r.to) || r.from === r.to) return { error: 'costs.rows.err.time', vars: { n } };
    if (!fin(r.ct)) return { error: 'costs.rows.err.price', vars: { n } };
    if (!Array.isArray(r.days) || !r.days.length) return { error: 'costs.rows.err.days', vars: { n } };
  }
  const needRest = rows.length === 0 || !coverage(rows).full;
  if (needRest && !fin(restCt)) return { error: 'costs.rows.err.rest', vars: {} };
  const prices = [...new Set([...rows.map((r) => r.ct), ...(needRest ? [restCt] : [])])];
  if (prices.length > MAX_ZONES) return { error: 'costs.rows.err.tooMany', vars: { n: prices.length, max: MAX_ZONES } };
  const used = new Set();
  const ids = new Map();
  for (const c of prices) {
    const z = (prevZones || []).find((q) => q.ct === c && !used.has(q.id));
    if (z) { used.add(z.id); ids.set(c, { id: z.id, name: z.name }); }
  }
  const taken = (id) => used.has(id) || (prevZones || []).some((q) => q.id === id);
  let k = 1;
  for (const c of prices) {
    if (ids.has(c)) continue;
    while (taken(`Z${k}`)) k += 1;
    used.add(`Z${k}`);
    ids.set(c, { id: `Z${k}`, name: label(c) });
  }
  const sorted = (a) => [...a].sort((x, y) => x - y);
  const windows = rows.map((r) => ({ zone: ids.get(r.ct).id, days: sorted(r.days), from: r.from, to: r.to, ...(r.months && r.months.length >= 1 && r.months.length <= 11 ? { months: sorted(r.months) } : {}) }));
  const def = needRest || ids.has(restCt) ? ids.get(restCt) : ids.get(rows[0].ct);
  return { zones: prices.map((c) => ({ ...ids.get(c), ct: c })), defaultZone: def.id, windows };
}

// ---- tariff periods (strings YYYY-MM-DD; `to` is exclusive, null = open). Pure helpers for the period editor; tariff.js stays the authority.
const byFrom = (list) => [...list].sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
const dayMs = (s) => Date.parse(`${s}T12:00:00Z`); // noon UTC: no DST or zone shift
const shift = (s, d) => new Date(dayMs(s) + d * 86400000).toISOString().slice(0, 10);
// days without a price between two periods: [[firstDay, lastDay]] (both inclusive)
export function periodGaps(list) {
  const s = byFrom(list);
  const out = [];
  for (let i = 1; i < s.length; i += 1) if (s[i - 1].to && s[i - 1].to < s[i].from) out.push([s[i - 1].to, shift(s[i].from, -1)]);
  return out;
}
// first pair [earlier, later] that overlaps (same rule as tariff.js), else null
export function firstOverlap(list) {
  const s = byFrom(list);
  for (let i = 1; i < s.length; i += 1) if (s[i - 1].to === null || s[i - 1].to > s[i].from) return [s[i - 1], s[i]];
  return null;
}
