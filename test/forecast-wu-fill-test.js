'use strict';
// Wunderground forecast: carry-forward of empty fields (no extra call), min6h only at night, unsupported rows, entity names de+en.
// Only fixtures and an injected fake fetch: nothing leaves this process.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { zonedMs } = require('../lib/core/time');
const { ForecastConnector } = require('../lib/connectors/forecast/ForecastConnector');
const { WundergroundConnector } = require('../lib/connectors/wunderground/WundergroundConnector');
const wuf = require('../lib/connectors/forecast/wunderground');
const i18n = require('../lib/core/i18n');

const TZ = 'Europe/Berlin';
const KEY = '00112233445566778899aabbccddeeff'; // fake
const at = (day, h) => zonedMs({ year: 2026, month: 6, day }, h * 60, TZ); // local time on 2026-06-<day>, ms
const HOUR = 3600 * 1000;
// 5-day answer starting at local day `d0`; segments Day/Night per day. over = per-array overrides.
const body = (d0, over = {}) => ({
  validTimeUtc: [0, 1, 2, 3, 4].map((n) => at(d0 + n, 7) / 1000),
  calendarDayTemperatureMax: [24, 26, 22, 20, 18], calendarDayTemperatureMin: [12, 13, 11, 10, 9], qpf: [0, 1.5, 0.3, 0.2, 4],
  daypart: [{
    temperature: [24, 14, 26, 15, 22, 12, 20, 11, 18, 10], precipChance: [10, 20, 30, 40, 50, 60, 5, 6, 70, 80],
    windSpeed: [11, 7, 13, 8, 9, 6, 5, 4, 4, 3], cloudCover: [40, 20, 50, 60, 70, 80, 10, 9, 5, 6], qpf: [0, 0, 1, 0.5, 0, 0, 0.1, 0, 3, 1], ...over,
  }],
});
const parse = (b) => wuf.parseForecast(b, { tz: TZ });
const rows = (fc, nowMs) => Object.fromEntries(wuf.rowsFrom(fc, { nowMs, tz: TZ }).map(([f, , , v, a]) => [f, { v, a }]));

(async () => {
  const lines = [];
  // --- mergeForecast: 16:00, the API emptied today's Day segment; the earlier fetch (10:30) had it
  const full = parse(body(15));
  const emptyDay = parse(body(15, { temperature: [null, 14, 26, 15, 22, 12, 20, 11, 18, 10], windSpeed: [null, 7, 13, 8, 9, 6, 5, 4, 4, 3], cloudCover: [null, 20, 50, 60, 70, 80, 10, 9, 5, 6] }));
  const t16 = at(15, 16);
  assert.strictEqual(rows(emptyDay, t16)['windSpeed.now'].v, null, 'unmerged: empty');
  const m16 = wuf.mergeForecast(full, emptyDay, t16 / 1000, at(15, 10.5));
  assert.strictEqual(rows(m16, t16)['windSpeed.now'].v, 11); assert.strictEqual(rows(m16, t16)['cloudCover.now'].v, 40);
  assert.strictEqual(m16.segs[0].temp, 24);
  assert.strictEqual(emptyDay.segs[0].wind, null, 'inputs are not mutated');
  // a newer non-null value always wins over the old one
  assert.strictEqual(wuf.mergeForecast(full, parse(body(15, { windSpeed: [99, 7, 13, 8, 9, 6, 5, 4, 4, 3] })), t16 / 1000, at(15, 10.5)).segs[0].wind, 99);

  // --- before 07:00 the API drops yesterday's Night segment: it is put in front while it still runs
  const t5 = at(16, 5);
  const next16 = parse(body(16)); // starts with Day of the 16th
  const m5 = wuf.mergeForecast(full, next16, t5 / 1000, at(15, 22));
  assert.strictEqual(m5.segs.length, next16.segs.length + 1); assert.strictEqual(m5.segs[0].startSec, at(15, 19) / 1000);
  assert.strictEqual(rows(next16, t5)['windSpeed.now'].v, null, 'unmerged: no running segment');
  assert.strictEqual(rows(m5, t5)['windSpeed.now'].v, 7); assert.strictEqual(rows(m5, t5)['cloudCover.now'].v, 20);
  // 05:00 -> 11:00 touches that Night segment: min6h = min(14, Day 16th 26) = 14
  assert.strictEqual(rows(m5, t5)['temperature.min6h'].v, 14);
  // an old segment that has already ended is not brought back
  assert.strictEqual(wuf.mergeForecast(full, next16, at(16, 8) / 1000, at(15, 22)).segs.length, next16.segs.length);

  // --- nothing is invented
  assert.strictEqual(wuf.mergeForecast(null, emptyDay, t16 / 1000, 0), emptyDay, 'no earlier value');
  assert.strictEqual(rows(wuf.mergeForecast(null, emptyDay, t16 / 1000, 0), t16)['windSpeed.now'].v, null);
  const never = parse(body(15, { windSpeed: [null, 7, 13, 8, 9, 6, 5, 4, 4, 3] }));
  assert.strictEqual(rows(wuf.mergeForecast(never, emptyDay, t16 / 1000, at(15, 10.5)), t16)['windSpeed.now'].v, null, 'old value was null too: stays null');
  // deny: a cache older than 24 h is never used
  const old = wuf.mergeForecast(full, emptyDay, t16 / 1000, t16 - 25 * HOUR);
  assert.strictEqual(old, emptyDay); assert.strictEqual(rows(old, t16)['windSpeed.now'].v, null);
  assert.strictEqual(wuf.mergeForecast(full, emptyDay, t16 / 1000, 0), emptyDay, 'no timestamp: not used');
  assert.notStrictEqual(wuf.mergeForecast(full, emptyDay, t16 / 1000, t16 - 23 * HOUR), emptyDay, '23 h is still used');

  // --- min6h: empty by day, set by night; unsupported rows
  const t1030 = at(15, 10.5);
  const day = rows(full, t1030);
  assert.strictEqual(day['temperature.min6h'].v, null); assert.ok(!day['temperature.min6h'].a || !day['temperature.min6h'].a.unsupported, 'by day it is just unavailable');
  assert.strictEqual(rows(full, at(15, 21))['temperature.min6h'].v, 14, 'at night the Night value');
  assert.strictEqual(rows(full, at(15, 14))['temperature.min6h'].v, 14, 'window 14:00-20:00 touches the Night segment');
  const UNS = ['temperature.now', 'precipitation.next6h', 'solarRadiation.now', 'windGust.max12h'];
  for (const [f, { v, a }] of Object.entries(day)) assert.strictEqual(Boolean(a && a.unsupported), UNS.includes(f), f);
  for (const f of UNS) assert.strictEqual(day[f].v, null);

  // --- names in the household language, ids unchanged; the key never reaches logs, items or status
  const db = openDb(':memory:');
  setSetting(db, 'wunderground', { apiKey: KEY });
  const reg = new Registry({ db: openDb(':memory:'), bus: new EventEmitter() });
  const loc = { latitude: 50, longitude: 8, timeZoneId: TZ, fallback: false };
  let calls = 0;
  const fc = new ForecastConnector({ db, now: () => t1030, getLocation: () => loc, getWuKey: () => KEY, log: (m) => lines.push(m), publish: (i, o) => reg.sync('forecast', i, o),
    fetchImpl: async () => { calls++; return { ok: true, status: 200, text: async () => JSON.stringify(body(15)) }; } });
  setSetting(db, 'forecast', { ...fc.settings(), enabled: true, provider: 'wunderground' });
  await fc.refresh();
  assert.strictEqual(calls, 1, 'one call per refresh');
  const ids = fc.items.map((i) => `${i.deviceId}|${i.channelIndex}|${i.field}`);
  assert.ok(ids.includes('open-meteo|0|temperature.now') && ids.includes('open-meteo|0|day1.precipChance'));
  const nm = (f) => { fc.recompute(); return fc.items.find((i) => i.field === f).name; };
  i18n.setHousehold('de');
  assert.strictEqual(nm('temperature.now'), 'Temperatur jetzt'); assert.strictEqual(nm('day1.temperatureMax'), 'Höchstwert Tag +1'); assert.strictEqual(nm('day4.precipChance'), 'Regenwahrscheinlichkeit Tag +4');
  i18n.setHousehold('en');
  assert.strictEqual(nm('temperature.now'), 'Temperature now'); assert.strictEqual(nm('day2.precipitation'), 'Precipitation day +2'); assert.strictEqual(nm('windSpeed.now'), 'Wind speed now');
  for (const l of ['de', 'en']) for (const i of fc.items) { const k = /^day/.test(i.field) ? `forecast.field.day.${i.field.split('.')[1]}` : `forecast.field.${i.field}`; assert.notStrictEqual(i18n.t(l, k, { n: 1 }), k, `${l} ${k}`); }
  assert.notStrictEqual(i18n.t('de', 'forecast.values.unsupported'), 'forecast.values.unsupported');
  assert.notStrictEqual(i18n.t('en', 'forecast.values.unsupported'), i18n.t('de', 'forecast.values.unsupported'));
  assert.ok(fc.items.filter((i) => i.attrs.unsupported).map((i) => i.field).sort().join() === [...UNS].sort().join());
  assert.ok(fs.readFileSync(path.join(__dirname, '..', 'lib/web/admin-static/forecast.mjs'), 'utf8').includes("'forecast.values.unsupported'"), 'the page shows the unsupported wording');
  // station entities use the catalogue too
  const wc = new WundergroundConnector({ db: openDb(':memory:'), publish: () => {}, fetchImpl: async () => { throw new Error('no network'); } });
  wc._setItems({}, false);
  assert.strictEqual(wc.items.find((i) => i.field === 'windGust').name, 'Wunderground Wind gusts');
  i18n.setHousehold('de');
  wc._setItems({}, false);
  assert.strictEqual(wc.items.find((i) => i.field === 'windGust').name, 'Wunderground Windböen');
  // merge in the refresh path: the second answer (16:00, Day emptied) keeps the wind of the first, with no extra call
  let now = t1030;
  let ans = body(15);
  const fc2 = new ForecastConnector({ db: openDb(':memory:'), now: () => now, getLocation: () => loc, getWuKey: () => KEY, log: (m) => lines.push(m), publish: () => {},
    fetchImpl: async () => { calls++; return { ok: true, status: 200, text: async () => JSON.stringify(ans) }; } });
  setSetting(fc2.db, 'forecast', { ...fc2.settings(), enabled: true, provider: 'wunderground' });
  await fc2.refresh();
  now = t16; ans = body(15, { windSpeed: [null, 7, 13, 8, 9, 6, 5, 4, 4, 3] });
  await fc2.refresh();
  assert.strictEqual(calls, 3);
  assert.strictEqual(fc2.items.find((i) => i.field === 'windSpeed.now').value, 11);
  const all = JSON.stringify([lines, fc.items, fc.status(), fc2.items]);
  assert.ok(!all.includes(KEY), 'the key never reaches logs, items or status');

  console.log('forecast-wu-fill: ok');
})().catch((e) => { console.error(e); process.exit(1); });
