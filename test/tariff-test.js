'use strict';
const assert = require('node:assert');
const { validateTariffs, dayPrices, priceAt, periodFor } = require('../lib/history/tariff');

const TZ = 'Europe/Berlin';
const fixed = (id, from, to, ct) => ({ id, name: id, from, to, kind: 'fixed', ct });
// fictitious zones and prices (not real tariffs)
const tou = (id, from, to) => ({
  id, name: id, from, to, kind: 'tou', holidaysAsSunday: true,
  zones: [{ id: 'A', name: 'Zone A', ct: 11 }, { id: 'B', name: 'Zone B', ct: 22 }, { id: 'C', name: 'Zone C', ct: 33 }],
  defaultZone: 'A',
  windows: [
    { zone: 'B', days: [1, 2, 3, 4, 5], from: '06:00', to: '22:00' },
    { zone: 'C', days: [1, 2, 3, 4, 5], from: '22:00', to: '02:00' }, // over midnight: evening on the listed day, morning on the day after
  ],
});
const bad = (body, re) => assert.throws(() => validateTariffs(body), re);

// --- validation
assert.deepStrictEqual(validateTariffs({}), { buy: [], feed: [] });
const ok = validateTariffs({ buy: [fixed('b2', '2027-01-01', null, 30), fixed('b1', '2026-01-01', '2027-01-01', 28)] });
assert.deepStrictEqual(ok.buy.map((p) => p.id), ['b1', 'b2'], 'sorted by start');
bad({ buy: [fixed('a', '2026-01-01', '2026-06-01', 30), fixed('b', '2026-05-01', null, 31)] }, /buy\[1\]\.from: overlaps buy\[0\]/);
bad({ buy: [fixed('a', '2026-01-01', null, 30), fixed('b', '2027-01-01', null, 31)] }, /overlaps buy\[0\]/, 'two open periods');
bad({ buy: [fixed('a', '2026-01-01', '2026-01-01', 30)] }, /buy\[0\]\.to: must be after from/);
bad({ buy: [fixed('a', '2026-02-30', null, 30)] }, /from: must be a date/);
bad({ buy: [{ ...fixed('a', '2026-01-01', null, 30), extra: 1 }] }, /extra: unknown key/);
bad({ buy: [fixed('a', '2026-01-01', null, 501)] }, /ct: must be a number/);
bad({ buy: [fixed('a', '2026-01-01', null, 'x')] }, /ct: must be a number/);
bad({ buy: [{ ...fixed('a', '2026-01-01', null, 30), kind: 'spot' }] }, /not available yet/);
bad({ buy: [fixed('a', '2026-01-01', null, 30), fixed('a', '2027-01-01', null, 30)] }, /duplicate id/);
bad({ other: [] }, /other: unknown key/);
bad({ buy: Array.from({ length: 51 }, (_, i) => fixed(`p${i}`, `${2000 + i}-01-01`, `${2000 + i}-02-01`, 1)) }, /at most 50/);
bad({ buy: [{ ...tou('t', '2026-01-01', null), defaultZone: 'Z' }] }, /defaultZone/);
bad({ buy: [{ ...tou('t', '2026-01-01', null), windows: [{ zone: 'A', days: [8], from: '06:00', to: '07:00' }] }] }, /days/);
bad({ buy: [{ ...tou('t', '2026-01-01', null), windows: [{ zone: 'A', days: [1], from: '25:00', to: '07:00' }] }] }, /from: must be HH:MM/);
bad({ buy: [{ ...tou('t', '2026-01-01', null), windows: [{ zone: 'A', days: [1], from: '06:00', to: '06:00' }] }] }, /must differ/);
bad({ buy: [{ ...fixed('a', '2026-01-01', null, 30), zones: [] }] }, /only for kind tou/);
bad({ buy: [{ ...fixed('a\u0000', '2026-01-01', null, 30) }] }, /id/);
bad({ buy: [{ ...fixed('a', '2026-01-01', null, 30), name: 'x\u0007y' }] }, /name/);
bad({ buy: [{ ...tou('t', '2026-01-01', null), zones: Array.from({ length: 9 }, (_, i) => ({ id: `z${i}`, name: 'z', ct: 1 })), defaultZone: 'z0', windows: [] }] }, /at most|1 to 8/);
// a gap between two periods is fine
validateTariffs({ buy: [fixed('a', '2026-01-01', '2026-02-01', 30), fixed('b', '2026-03-01', null, 31)] });
assert.strictEqual(periodFor(ok.buy, '2026-12-31').id, 'b1');
assert.strictEqual(periodFor(ok.buy, '2027-01-01').id, 'b2', 'to is exclusive');
assert.strictEqual(periodFor(ok.buy, '2025-12-31'), null);

// --- prices of a day
const t = validateTariffs({ buy: [fixed('old', '2026-01-01', '2026-06-01', 30), tou('new', '2026-06-01', null)], feed: [fixed('f', '2026-01-01', null, 8)] });
let d = dayPrices(t, 'buy', { year: 2026, month: 3, day: 10 }, TZ);
assert.strictEqual(d.n, 96);
assert.ok(d.ct.every((c) => c === 30));
assert.strictEqual(d.periodId, 'old');
// change at midnight: the day before the new period is still the old one, the first day is the new one
assert.strictEqual(dayPrices(t, 'buy', { year: 2026, month: 5, day: 31 }, TZ).ct[0], 30);
assert.strictEqual(dayPrices(t, 'buy', { year: 2026, month: 6, day: 1 }, TZ).periodId, 'new');
// a gap gives NaN (no tariff), not 0
d = dayPrices(t, 'buy', { year: 2025, month: 12, day: 31 }, TZ);
assert.ok(d.ct.every((c) => Number.isNaN(c)) && d.periodId === null);
assert.strictEqual(priceAt(t, 'buy', Date.UTC(2025, 11, 31, 12) / 1000, TZ), null);
// time of use: 2026-06-03 is a Wednesday (CEST = UTC+2)
const at = (y, m, dd, h, mi, side = 'buy', tar = t) => priceAt(tar, side, Date.UTC(y, m - 1, dd, h - 2, mi) / 1000, TZ);
assert.deepStrictEqual(at(2026, 6, 3, 5, 45), { ct: 11, zone: 'A' }, 'default zone before 06:00 (Wednesday morning, Tuesday evening window ends 02:00)');
assert.deepStrictEqual(at(2026, 6, 3, 6, 0), { ct: 22, zone: 'B' });
assert.deepStrictEqual(at(2026, 6, 3, 21, 45), { ct: 22, zone: 'B' });
assert.deepStrictEqual(at(2026, 6, 3, 22, 0), { ct: 33, zone: 'C' }, 'window over midnight, evening part');
assert.deepStrictEqual(at(2026, 6, 4, 1, 45), { ct: 33, zone: 'C' }, 'window over midnight, morning part belongs to the day before');
assert.deepStrictEqual(at(2026, 6, 4, 2, 0), { ct: 11, zone: 'A' });
// Saturday: no window; Saturday 01:00 is the morning part of Friday 22:00 (Friday is listed)
assert.deepStrictEqual(at(2026, 6, 6, 1, 0), { ct: 33, zone: 'C' });
assert.deepStrictEqual(at(2026, 6, 6, 12, 0), { ct: 11, zone: 'A' });
// Monday 01:00 follows Sunday: not listed -> default
assert.deepStrictEqual(at(2026, 6, 8, 1, 0), { ct: 11, zone: 'A' });
// holiday counts as Sunday (Corpus Christi 2026-06-04 in DE-BY, a Thursday)
const holiday = (x) => x.month === 6 && x.day === 4;
assert.deepStrictEqual(priceAt(t, 'buy', Date.UTC(2026, 5, 4, 10) / 1000, TZ, { holiday }), { ct: 11, zone: 'A' });
assert.deepStrictEqual(priceAt(t, 'buy', Date.UTC(2026, 5, 4, 10) / 1000, TZ), { ct: 22, zone: 'B' }, 'without the holiday it is a normal Thursday');
// the evening of the holiday does not start window C, and the morning after the holiday follows a "Sunday"
assert.deepStrictEqual(priceAt(t, 'buy', Date.UTC(2026, 5, 4, 21) / 1000, TZ, { holiday }), { ct: 11, zone: 'A' });
assert.deepStrictEqual(priceAt(t, 'buy', Date.UTC(2026, 5, 4, 23) / 1000 + 3600, TZ, { holiday }), { ct: 11, zone: 'A' }, 'Friday 01:00 after a holiday evening: that evening was Sunday-like');
// months restrict a window
const mt = validateTariffs({ buy: [{ ...tou('m', '2026-01-01', null), windows: [{ zone: 'C', days: [1, 2, 3, 4, 5, 6, 7], from: '00:00', to: '12:00', months: [12] }] }] });
assert.strictEqual(at(2026, 12, 2, 9, 0, 'buy', mt).zone, 'C');
assert.strictEqual(at(2026, 11, 2, 9, 0, 'buy', mt).zone, 'A');
// feed side is separate
assert.deepStrictEqual(at(2026, 6, 3, 12, 0, 'feed'), { ct: 8, zone: null });

// DST days have 92 / 100 slots, prices follow the wall clock
const spring = dayPrices(t, 'buy', { year: 2026, month: 3, day: 29 }, TZ);
const autumn = dayPrices(t, 'buy', { year: 2026, month: 10, day: 25 }, TZ);
assert.strictEqual(spring.n, 92);
assert.strictEqual(autumn.n, 100);
const wd = validateTariffs({ buy: [tou('w', '2026-01-01', null)] });
const sp = dayPrices(wd, 'buy', { year: 2026, month: 3, day: 30 }, TZ); // Monday after the change, 96 slots
assert.strictEqual(sp.n, 96);
assert.strictEqual(sp.zone[24], 'B', 'slot 24 = 06:00');
const sundaySpring = dayPrices(wd, 'buy', { year: 2026, month: 3, day: 29 }, TZ);
assert.strictEqual(sundaySpring.zone.filter((z) => z === 'C').length, 0, 'Sunday after an unlisted Saturday: no window at all');
const fridaySlots = dayPrices(wd, 'buy', { year: 2026, month: 3, day: 27 }, TZ);
assert.strictEqual(fridaySlots.zone.filter((z) => z === 'C').length, 8 + 8, 'Friday: 00:00-02:00 (Thursday evening) and 22:00-24:00');
console.log('tariff: ok');
