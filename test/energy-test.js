'use strict';
const assert = require('node:assert');
const { energyToday } = require('../lib/history/energy');

const TZ = 'Europe/Berlin';
// 2026-11-21 12:30 local (UTC+1); the local day starts 2026-11-20 23:00 UTC
const NOW = Date.UTC(2026, 10, 21, 11, 30);
const DAY0 = Date.UTC(2026, 10, 20, 23) / 1000;

const ents = {
  pvE: { id: 'pvE', unit: 'kWh' }, pvP: { id: 'pvP', unit: 'W' }, pvKW: { id: 'pvKW', unit: 'kW' }, gridP: { id: 'gridP', unit: 'W' },
  impE: { id: 'impE', unit: 'kWh' }, expE: { id: 'expE', unit: 'kWh' }, homeP: { id: 'homeP', unit: 'W' }, batP: { id: 'batP', unit: 'kW' }, soc: { id: 'soc', unit: '%' },
};
const states = { pvKW: 3.2, pvP: 800, gridP: -1200, homeP: 650, batP: 0.9, soc: 78 };
const registry = { get: (id) => ents[id] || null, getState: (id) => (id in states ? { value: states[id], available: true } : null) };
const row = (t, fv, lv, av = lv) => ({ t, mn: Math.min(fv, lv), av, mx: Math.max(fv, lv), n: 2, fv, lv });
const mkRecorder = (data, state = 'ok') => ({ state, range: (id, from, to) => (data[id] || []).filter((r) => r.t >= from && r.t <= to) });
const run = (o) => energyToday({ tz: TZ, nowMs: NOW, registry, ...o });
const hr = (h) => DAY0 + h * 3600;

// not configured
assert.deepStrictEqual(run({ recorder: mkRecorder({}), settings: null }), { configured: false });
assert.deepStrictEqual(run({ recorder: mkRecorder({}), settings: { pvEnergy: null } }), { configured: false });

// counter deltas, including the step from the hour before the day (baseline) and reset handling
const counters = mkRecorder({
  pvE: [row(hr(-1), 99.8, 100), row(hr(8), 100, 100.5), row(hr(9), 100.5, 101.7), row(hr(10), 5, 6.3)], // 10: reset to 5, then +1.3 in the hour
  impE: [row(hr(8), 10, 10.4), row(hr(9), 10.4, 10.4)],
  expE: [row(hr(9), 3000, 3500)].map((r) => r), // Wh counter below
});
ents.expE.unit = 'Wh';
let p = run({ recorder: counters, settings: { pvEnergy: 'pvE', gridImportEnergy: 'impE', gridExportEnergy: 'expE' } });
assert.strictEqual(p.configured, true);
assert.strictEqual(p.history, 'ok');
assert.strictEqual(p.hours.length, 24);
assert.deepStrictEqual(p.hours.slice(8, 11).map((h) => h.kWh), [0.5, 1.2, 0]); // an hour with a counter reset counts nothing (hourlySteps gives null)
assert.strictEqual(p.hours[0].kWh, 0);
assert.strictEqual(p.today.producedKWh, 1.7);
assert.strictEqual(p.today.importedKWh, 0.4);
assert.strictEqual(p.today.exportedKWh, 0.5, 'Wh counter -> kWh');
assert.strictEqual(p.today.usedKWh, null);
assert.strictEqual(p.nowIndex, 12);
assert.strictEqual(p.hours[12].label, '12:00');

// power integral (W and kW), grid split by sign
const pw = mkRecorder({
  pvP: [row(hr(8), 1000, 1000), row(hr(9), 2000, 2000), row(hr(12), 500, 500)], // 12: only the elapsed half hour counts
  gridP: [row(hr(8), -500, -500), row(hr(9), 300, 300)],
  homeP: [row(hr(8), 1000, 1000)],
});
p = run({ recorder: pw, settings: { pvPower: 'pvP', gridPower: 'gridP', homePower: 'homeP' } });
assert.deepStrictEqual(p.hours.slice(8, 10).map((h) => h.kWh), [1, 2]);
assert.strictEqual(p.hours[12].kWh, 0.25);
assert.strictEqual(p.today.producedKWh, 3.25);
assert.strictEqual(p.today.exportedKWh, 0.5);
assert.strictEqual(p.today.importedKWh, 0.3);
assert.strictEqual(p.today.usedKWh, 1);
p = run({ recorder: mkRecorder({ pvKW: [row(hr(8), 2, 2)] }), settings: { pvPower: 'pvKW' } });
assert.strictEqual(p.hours[8].kWh, 2, 'a kW series is converted');

// now values: kW -> W, others as they are
p = run({ recorder: pw, settings: { pvPower: 'pvKW', gridPower: 'gridP', homePower: 'homeP', batteryPower: 'batP', batterySoc: 'soc' } });
assert.deepStrictEqual(p.now, { pvW: 3200, homeW: 650, batteryW: 900, gridW: -1200, socPct: 78 });

// missing sources -> null everywhere
p = run({ recorder: mkRecorder({}), settings: { batterySoc: 'soc', pvPower: 'gone' } });
assert.deepStrictEqual(p.now, { pvW: null, homeW: null, batteryW: null, gridW: null, socPct: 78 });
assert.deepStrictEqual(p.today, { producedKWh: null, usedKWh: null, importedKWh: null, exportedKWh: null });
assert.ok(p.hours.every((h) => h.kWh === null && h.forecastKWh === null));
p = run({ recorder: mkRecorder({ pvP: [row(hr(8), 1000, 1000)] }, 'failed'), settings: { pvPower: 'pvP' } });
assert.strictEqual(p.history, 'unavailable');
assert.strictEqual(p.today.producedKWh, null);

// forecast: only through the hook, only for hours after now
const set = { pvPower: 'pvP' };
assert.ok(run({ recorder: pw, settings: set }).hours.every((h) => h.forecastKWh === null), 'no hook, no forecast');
assert.ok(run({ recorder: pw, settings: set, forecast: () => null }).hours.every((h) => h.forecastKWh === null));
let askedFor = null; let askedN = null;
p = run({ recorder: pw, settings: set, forecast: (d, n) => { askedFor = d; askedN = n; return Array.from({ length: 24 }, (_, i) => i / 2); } });
assert.strictEqual(askedFor, DAY0);
assert.strictEqual(askedN, 24);
assert.ok(p.hours.slice(0, p.nowIndex + 1).every((h) => h.forecastKWh === null));
assert.deepStrictEqual(p.hours.slice(p.nowIndex + 1).map((h) => h.forecastKWh), Array.from({ length: 11 }, (_, i) => (i + 13) / 2));

// DST day: 23 hours (Europe/Berlin, 2026-03-29), 25 in autumn
p = energyToday({ tz: TZ, nowMs: Date.UTC(2026, 2, 29, 10), registry, recorder: mkRecorder({}), settings: set });
assert.strictEqual(p.hours.length, 23);
assert.deepStrictEqual(p.hours.slice(0, 4).map((h) => h.label), ['00:00', '01:00', '03:00', '04:00']);
assert.strictEqual(p.hours[p.nowIndex].label, '12:00');
assert.strictEqual(energyToday({ tz: TZ, nowMs: Date.UTC(2026, 9, 25, 10), registry, recorder: mkRecorder({}), settings: set }).hours.length, 25);

// no entity id in anything that goes to the app
const all = JSON.stringify(run({ recorder: counters, settings: { pvEnergy: 'pvE', pvPower: 'pvKW', gridPower: 'gridP', batterySoc: 'soc' } }));
for (const id of Object.keys(ents)) assert.ok(!all.includes(`"${id}"`), `payload leaks ${id}`);

console.log('energy-test: ok');
