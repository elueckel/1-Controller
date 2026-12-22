'use strict';
const assert = require('node:assert');
const { openDb } = require('../lib/core/db');
const { Calendar, seasonOf } = require('../lib/core/calendar');
const { endOfDay, zonedMs, hhmm, localMinutes } = require('../lib/core/time');

const cal = new Calendar({ db: openDb(':memory:') });

// --- time profiles CRUD ---
assert.deepStrictEqual(cal.listTimeProfiles(), []);
assert.strictEqual(cal.saveTimeProfile({ id: 'p-crud', name: 'Abendroutine', mode: 'daily', at: '20:00', days: [1, 2, 3, 4, 5] }).name, 'Abendroutine');
assert.strictEqual(cal.getTimeProfile('p-crud').at, '20:00');
assert.deepStrictEqual(cal.timeProfilesById()['p-crud'].days, [1, 2, 3, 4, 5]);
cal.saveTimeProfile({ id: 'p-crud', name: 'Abendroutine', mode: 'daily', at: '21:00', days: [1, 2, 3, 4, 5] });
assert.strictEqual(cal.getTimeProfile('p-crud').at, '21:00', 'update, not duplicate');
cal.deleteTimeProfile('p-crud');
assert.strictEqual(cal.getTimeProfile('p-crud'), null);

// --- calendar events CRUD ---
assert.deepStrictEqual(cal.listCalendarEvents(), []);
const ev = cal.saveCalendarEvent({ id: 'e-crud', name: 'Urlaub', category: 'Reisen', startDate: '2026-10-12', endDate: '2026-10-19' });
assert.strictEqual(ev.name, 'Urlaub');
assert.strictEqual(ev.source, 'manual');
assert.strictEqual(cal.getCalendarEvent('e-crud').endDate, '2026-10-19');
assert.deepStrictEqual(cal.calendarEventCategories(), ['Reisen']);
assert.deepStrictEqual(Object.keys(cal.calendarEventsById()), ['e-crud']);
cal.saveCalendarEvent({ id: 'e-crud', name: 'Urlaub', category: 'Reisen', startDate: '2026-10-12', endDate: '2026-10-20' });
assert.strictEqual(cal.getCalendarEvent('e-crud').endDate, '2026-10-20');
cal.deleteCalendarEvent('e-crud');
assert.strictEqual(cal.getCalendarEvent('e-crud'), null);

// --- settings ---
assert.strictEqual(cal.settings().seasons.winterStartMonth, 12);
assert.strictEqual(cal.setSettings({ holidays: { region: 'DE-BY' } }).holidays.region, 'DE-BY');
assert.strictEqual(cal.settings().holidays.includeChristmasEveAndNewYearsEve, false);
assert.strictEqual(seasonOf(1), 'winter');
assert.strictEqual(seasonOf(7), 'summer');

// --- context at a fixed Berlin instant: 2026-06-15 14:30 CEST ---
cal.setHome({ latitude: 52.52, longitude: 13.405, timeZoneId: 'Europe/Berlin' });
const at = Date.parse('2026-06-15T12:30:00Z');
const ctx = cal.context(at);
assert.strictEqual(ctx.nowMs, at);
assert.strictEqual(ctx.nowMinute, 14 * 60 + 30);
assert.strictEqual(ctx.weekday, 1);
assert.deepStrictEqual([ctx.year, ctx.month, ctx.day], [2026, 6, 15]);
assert.ok(ctx.sunriseMin > 3 * 60 && ctx.sunriseMin < 6 * 60, `sunrise ${ctx.sunriseMin}`);
assert.ok(ctx.sunsetMin > 20 * 60 && ctx.sunsetMin < 23 * 60, `sunset ${ctx.sunsetMin}`);
assert.ok(ctx.sunElevationDeg > 40);
assert.strictEqual(ctx.holidayRegion, 'DE-BY');
assert.strictEqual(ctx.seasonStarts.springStartMonth, 3);
assert.deepStrictEqual(ctx.timeProfiles, {});
assert.strictEqual(cal.location().fallback, false);
assert.strictEqual(new Calendar({ db: openDb(':memory:') }).location().latitude, 52.52);

// --- endOfDay across DST (Berlin): 23-hour and 25-hour days ---
const tz = 'Europe/Berlin';
for (const [iso, nextDay] of [['2026-03-29T10:00:00Z', '2026-03-30'], ['2026-10-25T10:00:00Z', '2026-10-26']]) {
  const end = endOfDay(Date.parse(iso), tz);
  assert.strictEqual(hhmm(end, tz), '23:59', iso);
  assert.strictEqual(new Date(end + 1).toLocaleDateString('en-CA', { timeZone: tz }), nextDay);
  assert.strictEqual(hhmm(end + 1, tz), '00:00');
}
assert.strictEqual(endOfDay(Date.parse('2026-06-15T12:30:00Z'), tz), Date.parse('2026-06-15T22:00:00Z') - 1);

// --- zonedMs round trip ---
for (const [d, m] of [[{ year: 2026, month: 3, day: 29 }, 0], [{ year: 2026, month: 3, day: 29 }, 180], [{ year: 2026, month: 10, day: 25 }, 0], [{ year: 2026, month: 6, day: 15 }, 870]]) {
  const ms = zonedMs(d, m, tz);
  assert.strictEqual(localMinutes(new Date(ms), tz), m);
  assert.strictEqual(new Date(ms).toLocaleDateString('en-CA', { timeZone: tz }), `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`);
}
assert.strictEqual(zonedMs({ year: 2026, month: 6, day: 15 }, 870, tz), at);
// applyOverride shifts the holiday time with the normal one
{
  const { applyOverride } = require('../lib/core/calendar');
  const p = { mode: 'daily', at: '06:00', onHoliday: { school: true, public: false, at: '09:00' } };
  const s = applyOverride(p, { mode: 'shift', shiftMin: 30 });
  assert.deepStrictEqual([s.at, s.onHoliday.at], ['06:30', '09:30']);
  assert.strictEqual(p.onHoliday.at, '09:00', 'stored profile untouched');
  assert.strictEqual(applyOverride({ ...p, onHoliday: { school: true, public: false } }, { mode: 'shift', shiftMin: 30 }).onHoliday.at, undefined);
  assert.strictEqual(applyOverride(p, { mode: 'skip', until: '2026-12-31' }).onHoliday.at, '09:00');
}
console.log('calendar-test: ok');
