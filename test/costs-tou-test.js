'use strict';
// Tariff editor row model (lib/web/admin-static/costs-tou.mjs) against tariff.js, the authority for prices.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { validateTariffs, dayPrices, priceAt } = require('../lib/history/tariff');

const TZ = 'Europe/Berlin';
const ALL = [1, 2, 3, 4, 5, 6, 7];
const row = (from, to, ct, days = ALL, extra = {}) => ({ from, to, ct, days: [...days], ...extra });
const period = (o) => ({ id: 'p', name: 'p', from: '2026-01-01', to: null, kind: 'tou', ...o });
const ymd = (d) => `${d.year}-${d.month}-${d.day}`;

(async () => {
  const { toRows, fromRows, coverage, periodGaps, firstOverlap } = await import(pathToFileURL(path.join(__dirname, '..', 'lib/web/admin-static/costs-tou.mjs')).href);

  // Octopus style, over midnight
  const octo = [row('02:00', '06:00', 23), row('06:00', '12:00', 30), row('12:00', '16:00', 23), row('16:00', '18:00', 30), row('18:00', '22:00', 36), row('22:00', '02:00', 30)];
  const cov = coverage(octo);
  assert.ok(cov.full && !cov.gaps.length && !cov.overlaps.length && cov.hours === 24);
  const r = fromRows(octo, null);
  assert.ok(!r.error, JSON.stringify(r));
  assert.strictEqual(r.zones.length, 3);
  assert.strictEqual(r.windows.length, 6);
  assert.strictEqual(r.defaultZone, r.windows[0].zone);
  const t = validateTariffs({ buy: [period(r)] });
  const at = (d, h, m) => priceAt(t, 'buy', Date.UTC(2026, 5, d, h - 2, m) / 1000, TZ).ct; // June: CEST = UTC+2
  for (const [h, m, ct] of [[1, 0, 30], [2, 0, 23], [5, 45, 23], [6, 0, 30], [12, 0, 23], [16, 0, 30], [18, 0, 36], [21, 45, 36], [22, 0, 30], [23, 45, 30]]) assert.strictEqual(at(3, h, m), ct, `${h}:${m}`);
  assert.strictEqual(at(1, 1, 0), 30, 'Monday 01:00');
  const spring = dayPrices(t, 'buy', { year: 2026, month: 3, day: 29 }, TZ);
  assert.strictEqual(spring.ct[12], 23, 'DST day: 03:00 local is slot 8 + 4 = 12');
  assert.strictEqual(spring.n, 92);

  // round trip is byte-identical
  const back = toRows(period(r));
  assert.strictEqual(JSON.stringify(fromRows(back.rows, back.restCt, r.zones)), JSON.stringify(r));

  // old data survives: same prices, ids and names
  const old = period({
    holidaysAsSunday: true,
    zones: [{ id: 'A', name: 'Zone A', ct: 11 }, { id: 'B', name: 'Zone B', ct: 22 }, { id: 'C', name: 'Zone C', ct: 33 }], defaultZone: 'A',
    windows: [{ zone: 'B', days: [1, 2, 3, 4, 5], from: '06:00', to: '22:00' }, { zone: 'C', days: [1, 2, 3, 4, 5], from: '22:00', to: '02:00' }],
  });
  const oldMonth = { ...old, windows: [...old.windows, { zone: 'C', days: ALL, from: '00:00', to: '12:00', months: [12] }] };
  for (const o of [old, oldMonth]) {
    const tr = toRows(o);
    const n = fromRows(tr.rows, tr.restCt, o.zones);
    assert.ok(!n.error, JSON.stringify(n));
    assert.deepStrictEqual(n.zones.map((z) => [z.id, z.name]).sort(), o.zones.map((z) => [z.id, z.name]).sort());
    const a = validateTariffs({ buy: [o] });
    const b = validateTariffs({ buy: [{ ...o, ...n }] });
    const days = [];
    for (let k = 0; k < 8; k += 1) days.push({ year: 2026, month: 3, day: 23 + k });
    days.push({ year: 2026, month: 6, day: 10 }, { year: 2026, month: 12, day: 2 }, { year: 2026, month: 12, day: 5 });
    for (const d of days) {
      const x = dayPrices(a, 'buy', d, TZ, { holiday: () => false });
      const y = dayPrices(b, 'buy', d, TZ, { holiday: () => false });
      assert.deepStrictEqual([...y.ct], [...x.ct], ymd(d));
      assert.deepStrictEqual(y.zone, x.zone, ymd(d));
    }
  }

  // gaps
  const gap = coverage([row('06:00', '22:00', 30)]);
  assert.ok(!gap.full);
  assert.deepStrictEqual(gap.gaps, [{ days: ALL, runs: [{ from: '00:00', to: '06:00' }, { from: '22:00', to: '24:00' }] }]);
  assert.strictEqual(gap.hours, 16);
  assert.strictEqual(fromRows([row('06:00', '22:00', 30)], null).error, 'costs.rows.err.rest');
  const withRest = fromRows([row('06:00', '22:00', 30)], 20);
  assert.strictEqual(withRest.zones.length, 2);
  assert.strictEqual(withRest.zones.find((z) => z.id === withRest.defaultZone).ct, 20);
  assert.strictEqual(fromRows([], null).error, 'costs.rows.err.rest');

  // overlap: the upper row wins
  assert.deepStrictEqual(coverage([row('00:00', '12:00', 20), row('06:00', '18:00', 30)]).overlaps, [[0, 1]]);

  // deny cases
  const nine = Array.from({ length: 9 }, (_, i) => row(`${String(i).padStart(2, '0')}:00`, `${String(i + 1).padStart(2, '0')}:00`, 10 + i));
  assert.deepStrictEqual(fromRows(nine, 10), { error: 'costs.rows.err.tooMany', vars: { n: 9, max: 8 } });
  const eight = nine.slice(0, 8);
  assert.ok(!fromRows(eight, 10).error, '8 prices + rest equal to one of them');
  assert.strictEqual(fromRows(eight, 99).error, 'costs.rows.err.tooMany');
  assert.deepStrictEqual(fromRows([row('06:00', '06:00', 5)], 1), { error: 'costs.rows.err.time', vars: { n: 1 } });
  assert.deepStrictEqual(fromRows([row('00:00', '06:00', 5), row('', '07:00', 5)], 1), { error: 'costs.rows.err.time', vars: { n: 2 } });
  assert.deepStrictEqual(fromRows([row('06:00', '07:00', null)], 1), { error: 'costs.rows.err.price', vars: { n: 1 } });
  assert.deepStrictEqual(fromRows([row('06:00', '07:00', 5, [])], 1), { error: 'costs.rows.err.days', vars: { n: 1 } });

  // 22-02 only on Friday: Saturday until 02:00 is covered, Friday 00-02 is not
  const fri = coverage([row('22:00', '02:00', 30, [5])]);
  const sat = fri.gaps.find((g) => g.days.includes(6));
  assert.ok(!sat || sat.runs[0].from !== '00:00', 'Saturday 00:00-02:00 covered');
  const frig = fri.gaps.find((g) => g.days.includes(5));
  assert.strictEqual(frig.runs[0].from, '00:00');
  assert.strictEqual(frig.runs[0].to, '22:00');
  assert.strictEqual(fri.gaps.find((g) => g.days.includes(6)).runs[0].from, '02:00');

  // months
  const m12 = fromRows([row('00:00', '12:00', 30, ALL, { months: [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] })], 20);
  assert.ok(!('months' in m12.windows[0]), 'all 12 months = all year');
  const m1 = fromRows([row('00:00', '12:00', 30, ALL, { months: [12] })], 20);
  assert.deepStrictEqual(m1.windows[0].months, [12]);
  const bm = [row('00:00', '23:45', 30, ALL, { months: [12] }), row('23:45', '00:00', 30, ALL, { months: [12] })];
  assert.ok(coverage(bm).byMonth && !coverage(bm).full);
  assert.strictEqual(fromRows(bm, null).error, 'costs.rows.err.rest');
  assert.ok(!fromRows(bm, 20).error);

  // tariff periods: gaps (end day exclusive) and overlaps, unsorted input
  const per = (from, to) => ({ from, to });
  assert.deepStrictEqual(periodGaps([per('2026-12-01', null), per('2026-01-01', '2026-11-30')]), [['2026-11-30', '2026-11-30']], '30.11. is not covered when the first ends on 30.11.');
  assert.deepStrictEqual(periodGaps([per('2026-01-01', '2026-06-01'), per('2026-06-01', null)]), [], 'equal bounds: no gap');
  assert.deepStrictEqual(periodGaps([per('2026-01-01', '2026-03-01'), per('2026-03-05', null)]), [['2026-03-01', '2026-03-04']]);
  assert.deepStrictEqual(periodGaps([per('2026-01-01', null)]), []);
  assert.strictEqual(firstOverlap([per('2026-01-01', '2026-06-01'), per('2026-06-01', null)]), null, 'equal bounds: no overlap');
  assert.strictEqual(firstOverlap([per('2026-01-01', '2026-06-02'), per('2026-06-01', null)]).length, 2);
  const open = per('2026-01-01', null);
  const later = per('2026-06-01', null);
  const ov = firstOverlap([later, open]);
  assert.ok(ov[0] === open && ov[1] === later, 'an open period followed by a later one overlaps (unsorted input)');
  assert.strictEqual(firstOverlap([]), null);

  // catalogue: every literal key in costs.mjs exists in DE and EN
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib/web/admin-static/costs.mjs'), 'utf8');
  const keys = new Set([...src.matchAll(/\bt\('((?:costs|help\.costs)\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]));
  for (const k of ['costs.rows.err.time', 'costs.rows.err.price', 'costs.rows.err.days', 'costs.rows.err.rest', 'costs.rows.err.tooMany']) keys.add(k);
  for (const lang of ['de', 'en']) {
    const cat = fs.readFileSync(path.join(__dirname, '..', `lib/web/app/i18n-${lang}.mjs`), 'utf8');
    for (const k of keys) assert.ok(cat.includes(`"${k}":`), `${lang}: ${k}`);
  }
  console.log('costs-tou: ok');
})().catch((e) => { console.error(e); process.exit(1); });
