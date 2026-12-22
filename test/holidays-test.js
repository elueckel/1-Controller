'use strict';
const assert = require('node:assert');
const { easterSunday, addDays, isHoliday, isBridgeDay, isPublicHoliday, schoolHolidayOn, holidayAtFor, REGIONS } = require('../lib/core/holidays');

// Easter Sunday, verified against public reference dates.
assert.deepStrictEqual(easterSunday(2026), { month: 4, day: 5 });
assert.deepStrictEqual(easterSunday(2027), { month: 3, day: 28 });

function countHolidays(region, year) {
  const dim = [31, (year % 4 === 0 ? 29 : 28), 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  let n = 0;
  for (let m = 1; m <= 12; m++) {
    for (let d = 1; d <= dim[m - 1]; d++) if (isHoliday({ year, month: m, day: d }, region)) n++;
  }
  return n;
}

// Bayern (many regional extras) vs Berlin (almost none): full-year counts.
assert.strictEqual(countHolidays('DE-BY', 2026), 12, 'Bayern 2026 sollte 12 Feiertage haben');
assert.strictEqual(countHolidays('DE-BE', 2026), 10, 'Berlin 2026 sollte 10 Feiertage haben');

// Karfreitag: holiday in Bavaria, NOT a holiday in Austria (removed 2019).
const karfreitag2026 = addDays(2026, easterSunday(2026).month, easterSunday(2026).day, -2);
assert.strictEqual(isHoliday(karfreitag2026, 'DE-BY'), true);
assert.strictEqual(isHoliday(karfreitag2026, 'AT'), false);

// Switzerland: Wallis (VS) lacks Ostermontag/Pfingstmontag, Zuerich has them.
// Genf (GE) has neither of VS's exceptions but has its own Jeune genevois.
const ostermontag2026 = addDays(2026, easterSunday(2026).month, easterSunday(2026).day, 1);
assert.strictEqual(isHoliday(ostermontag2026, 'CH-VS'), false);
assert.strictEqual(isHoliday(ostermontag2026, 'CH-ZH'), true);
assert.strictEqual(isHoliday(ostermontag2026, 'CH-GE'), true);

// Jeune genevois 2026: first Sunday of September is the 6th, so the Thursday
// after it is the 10th - and it only applies to Geneva.
assert.strictEqual(isHoliday({ year: 2026, month: 9, day: 10 }, 'CH-GE'), true);
assert.strictEqual(isHoliday({ year: 2026, month: 9, day: 10 }, 'CH-ZH'), false);

// Bridge days: 6.1.2026 (Heilige Drei Koenige, DE-BY) is a Tuesday, so the
// preceding Monday is a bridge day. 14.5.2026 (Christi Himmelfahrt,
// nationwide) is a Thursday, so the following Friday is a bridge day.
assert.strictEqual(isHoliday({ year: 2026, month: 1, day: 6 }, 'DE-BY'), true);
assert.strictEqual(isBridgeDay({ year: 2026, month: 1, day: 5 }, 'DE-BY'), true);
assert.strictEqual(isHoliday({ year: 2026, month: 5, day: 14 }, 'DE-BY'), true);
assert.strictEqual(isBridgeDay({ year: 2026, month: 5, day: 15 }, 'DE-BY'), true);
// A Monday/Friday next to an ordinary day is not a bridge day.
assert.strictEqual(isBridgeDay({ year: 2026, month: 1, day: 12 }, 'DE-BY'), false);

// Disabled region: always false, never throws.
assert.strictEqual(isHoliday({ year: 2026, month: 12, day: 25 }, ''), false);
assert.strictEqual(isHoliday({ year: 2026, month: 12, day: 25 }, null), false);
assert.strictEqual(isBridgeDay({ year: 2026, month: 1, day: 5 }, ''), false);

// REGIONS covers all 16+1+26 codes for the settings <select>.
assert.strictEqual(REGIONS.DE.length, 16);
assert.strictEqual(REGIONS.AT.length, 1);
assert.strictEqual(REGIONS.CH.length, 26);

// School holidays: first/last day inclusive, day before/after outside, unknown without rows or after the last end.
{
  const ev = { a: { source: 'schoolHolidays', category: '', startDate: '2026-12-21', endDate: '2027-01-02' },
               b: { source: 'manual', category: ' schulFERIEN ', startDate: '2027-02-01', endDate: '2027-02-05' },
               c: { source: 'manual', category: 'Urlaub', startDate: '2027-03-01', endDate: '2027-03-31' } };
  const d = (y, m, dd) => ({ year: y, month: m, day: dd });
  assert.deepStrictEqual(schoolHolidayOn(d(2026, 12, 21), ev), { on: true, known: true }, 'first day');
  assert.deepStrictEqual(schoolHolidayOn(d(2027, 1, 2), ev), { on: true, known: true }, 'last day');
  assert.deepStrictEqual(schoolHolidayOn(d(2026, 12, 20), ev), { on: false, known: true }, 'day before');
  assert.deepStrictEqual(schoolHolidayOn(d(2027, 1, 3), ev), { on: false, known: true }, 'day after');
  assert.strictEqual(schoolHolidayOn(d(2027, 2, 3), ev).on, true, 'manual Schulferien category counts');
  assert.strictEqual(schoolHolidayOn(d(2027, 3, 10), ev).on, false, 'other category does not count');
  assert.deepStrictEqual(schoolHolidayOn(d(2027, 2, 5), ev), { on: true, known: true }, 'last day of the last entry');
  assert.deepStrictEqual(schoolHolidayOn(d(2027, 1, 20), ev), { on: false, known: true }, 'gap between entries is known');
  assert.deepStrictEqual(schoolHolidayOn(d(2027, 2, 7), ev), { on: false, known: false }, 'after the max end: unknown');
  assert.deepStrictEqual(schoolHolidayOn(d(2026, 6, 1), {}), { on: false, known: false }, 'no rows: unknown');
  assert.deepStrictEqual(schoolHolidayOn(d(2026, 6, 1), { c: ev.c }), { on: false, known: false }, 'only non-school rows: unknown');
  assert.deepStrictEqual(schoolHolidayOn(d(2026, 6, 1), undefined), { on: false, known: false });
}
// Public holiday incl. the opt-in eves.
assert.strictEqual(isPublicHoliday({ year: 2026, month: 12, day: 25 }, 'DE-HE', false), true);
assert.strictEqual(isPublicHoliday({ year: 2026, month: 12, day: 25 }, '', false), false, 'no region');
assert.strictEqual(isPublicHoliday({ year: 2026, month: 12, day: 24 }, 'DE-HE', false), false);
assert.strictEqual(isPublicHoliday({ year: 2026, month: 12, day: 24 }, 'DE-HE', true), true, 'eves option');
assert.strictEqual(isPublicHoliday({ year: 2026, month: 12, day: 31 }, '', true), true);
// holidayAtFor: undefined normal, null skip, 'HH:MM' replacement.
assert.strictEqual(holidayAtFor({}, { school: true, public: true }), undefined);
assert.strictEqual(holidayAtFor({ onHoliday: { school: true, public: false } }, { school: false, public: true }), undefined);
assert.strictEqual(holidayAtFor({ onHoliday: { school: true, public: false } }, { school: true, public: false }), null);
assert.strictEqual(holidayAtFor({ onHoliday: { school: false, public: true, at: '09:00' } }, { school: false, public: true }), '09:00');

console.log('holidays-test: alle Pruefungen bestanden');
