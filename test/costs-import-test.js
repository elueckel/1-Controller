'use strict';
// Costs P2: import of old energy data and exchange prices. Parser (CSV, units, time zones, double hour), chunked store (limits, order, one open import,
// preview, apply, undo), merge rules (fill gaps by default, prefer on request, recording never overwritten), spot tariff from imported prices, and the deny cases.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createEnergy } = require('../lib/history/energy');
const { createCosts } = require('../lib/history/costs');
const { createCostsRoutes } = require('../lib/history/costsRoutes');
const imp = require('../lib/history/costsImport');
const tariff = require('../lib/history/tariff');

const TZ = 'Europe/Berlin';
const NOW = Date.UTC(2026, 11, 4, 11, 0);
const NOWS = NOW / 1000;
const FROM = NOWS - 2 * 86400;
const st = () => ({ lines: 0, amb: [], prev: null, first: true });
const cfg = (o) => ({ kind: 'energy', format: 'csv', delimiter: ';', timeCol: 0, valueCol: 1, header: false, stamp: 'start', interval: 15, unit: 'kwh', ...o });
const parse = (text, o, state = st(), deps = {}) => imp.parseLines(text.split('\n'), cfg(o), state, { tz: TZ, now: () => NOW, ...deps });
const iso = (s) => Date.parse(s) / 1000;

// ---- parser: delimiters, decimal comma, units, offsets
{
  let d = imp.detect('Zeit;Wert (kWh)\n2026-11-01 00:00;1,5\n2026-11-01 00:15;2,25\n', TZ);
  assert.deepStrictEqual([d.delimiter, d.header, d.timeCol, d.valueCol, d.unit], [';', true, 0, 1, 'kwh']);
  d = imp.detect('time,price EUR/MWh\n2026-11-01T00:00:00+01:00,85.5\n2026-11-01T00:15:00+01:00,80.1\n', TZ);
  assert.deepStrictEqual([d.delimiter, d.header, d.timeCol, d.valueCol, d.unit], [',', true, 0, 1, 'eur_mwh']);
  d = imp.detect('01.11.2026\t00:00\t5\n01.11.2026\t00:15\t6\n', TZ);
  assert.deepStrictEqual([d.delimiter, d.header, d.timeCol, d.timeCol2, d.valueCol], ['\t', false, 0, 1, 2], 'date and time in two columns');
  assert.throws(() => imp.detect('   ', TZ), /empty/);
  assert.strictEqual(imp.num('1.234,5'), 1234.5);
  assert.strictEqual(imp.num('1,234.5'), 1234.5);
  assert.strictEqual(imp.num('12,5'), 12.5);
  assert.ok(Number.isNaN(imp.num('1e5')) && Number.isNaN(imp.num('abc')) && Number.isNaN(imp.num('')));

  let r = parse('2026-11-01 00:00;1,5\n2026-11-01T00:15:00+01:00;2\n2026-11-01T00:30:00Z;3', {});
  assert.strictEqual(r.rejected.length, 0);
  assert.deepStrictEqual(r.rows.map((x) => [x.t, x.v]), [[iso('2026-10-31T23:00:00Z'), 1500], [iso('2026-10-31T23:15:00Z'), 2000], [iso('2026-11-01T00:30:00Z'), 3000]]);
  // end stamp: the energy belongs to the quarter before the stamp
  r = parse('2026-11-01 00:15;4', { stamp: 'end' });
  assert.strictEqual(r.rows[0].t, iso('2026-10-31T23:00:00Z'));
  // units
  assert.strictEqual(parse('2026-11-01 00:00;250', { unit: 'wh' }).rows[0].v, 250);
  assert.strictEqual(parse('2026-11-01 00:00;2', { unit: 'kw' }).rows[0].v, 500, 'mean kW over 15 min');
  assert.strictEqual(parse('2026-11-01 00:00;800', { unit: 'w' }).rows[0].v, 200);
  r = parse('2026-11-01 00:00;1,2', { interval: 60 });
  assert.deepStrictEqual(r.rows.map((x) => x.v), [300, 300, 300, 300], 'an hour is spread over four quarters');
  // counter: differences, the first reading gives nothing, a reset is rejected and the next interval counts again
  const cs = st();
  r = parse('2026-11-01 00:00;100\n2026-11-01 00:15;100,5\n2026-11-01 00:30;100,7\n2026-11-01 00:45;5\n2026-11-01 01:00;6', { unit: 'counter_kwh' }, cs);
  assert.deepStrictEqual(r.rows.map((x) => Math.round(x.v)), [500, 200, 1000]);
  assert.strictEqual(r.rejected.length, 1);
  assert.match(r.rejected[0].reason, /reset/);
  // rejections, with reasons
  r = parse('2026-11-01 00:07;1\n2026-11-01 00:00;-1\n2026-11-01 00:00;abc\nnonsense;1\n2026-02-30 00:00;1\n1999-01-01 00:00;1\n2027-06-01 00:00;1\n2026-11-01 00:00', {});
  assert.strictEqual(r.rows.length, 0);
  assert.deepStrictEqual(r.rejected.map((x) => x.line), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.strictEqual(parse('2026-11-01 00:00;9999999999', {}).rejected.length, 1, 'absurd energy');
  // header skipped once, comments and blank lines ignored
  r = parse('Zeit;kWh\n# note\n\n2026-11-01 00:00;1', { header: true });
  assert.strictEqual(r.rows.length, 1);
  // line limit: more lines than allowed -> 413
  const full = st(); full.lines = imp.LIMITS.lines - 1;
  assert.throws(() => parse('2026-11-01 00:00;1\n2026-11-01 00:15;1', {}, full), (e) => e.status === 413);
  // quoted cells and a tab separator
  assert.strictEqual(parse('"2026-11-01 00:00";"1,5"', {}).rows[0].v, 1500);
  assert.strictEqual(parse('2026-11-01 00:00\t1', { delimiter: '\t' }).rows[0].v, 1000);
}

// ---- parser: clock changes (Europe/Berlin)
{
  // 2026-10-25: 02:00-02:59 happens twice. File order decides: first +02:00, second +01:00
  const s = st();
  const r = parse('2026-10-25 01:45;1\n2026-10-25 02:00;1\n2026-10-25 02:45;1\n2026-10-25 02:00;1\n2026-10-25 02:45;1\n2026-10-25 03:00;1', { stamp: 'start' }, s);
  assert.strictEqual(r.rejected.length, 0);
  assert.deepStrictEqual(r.rows.map((x) => x.t), [iso('2026-10-24T23:45:00Z'), iso('2026-10-25T00:00:00Z'), iso('2026-10-25T00:45:00Z'), iso('2026-10-25T01:00:00Z'), iso('2026-10-25T01:45:00Z'), iso('2026-10-25T02:00:00Z')]);
  const third = parse('2026-10-25 02:00;1', {}, s);
  assert.match(third.rejected[0].reason, /more than twice/, 'a third 02:00 is refused');
  // the state survives a chunk border (it lives in the import)
  const s2 = JSON.parse(JSON.stringify(st()));
  parse('2026-10-25 02:15;1', {}, s2);
  const again = parse('2026-10-25 02:15;1', {}, JSON.parse(JSON.stringify(s2)));
  assert.strictEqual(again.rows[0].t, iso('2026-10-25T01:15:00Z'));
  // 2026-03-29: 02:00-02:59 does not exist
  const g = parse('2026-03-29 01:45;1\n2026-03-29 02:00;1\n2026-03-29 02:30;1\n2026-03-29 03:00;1', {});
  assert.deepStrictEqual(g.rows.map((x) => x.t), [iso('2026-03-29T00:45:00Z'), iso('2026-03-29T01:00:00Z')]);
  assert.deepStrictEqual(g.rejected.map((x) => x.line), [2, 3]);
  assert.match(g.rejected[0].reason, /does not exist/);
  // a day value on the 25 hour day spreads over 100 quarters
  const day = parse('25.10.2026;100', { interval: 'day' });
  assert.strictEqual(day.rows.length, 100);
  assert.ok(Math.abs(day.rows.reduce((a, x) => a + x.v, 0) - 100000) < 1e-6);
  // PV day value: only between sunrise and sunset
  const sun = [iso('2026-06-01T04:00:00Z'), iso('2026-06-01T19:00:00Z')];
  const pvDay = parse('01.06.2026;30', { interval: 'day' }, st(), { pv: true, daylight: () => sun });
  assert.ok(pvDay.rows.filter((x) => x.v > 0).every((x) => x.t + 900 > sun[0] && x.t < sun[1]) && Math.abs(pvDay.rows.reduce((a, x) => a + x.v, 0) - 30000) < 1e-6);
  assert.ok(pvDay.rows.some((x) => x.v === 0), 'night quarters get nothing');
}

// ---- parser: prices and Energy-Charts JSON
{
  const p = (text, o) => parse(text, { kind: 'price', unit: 'eur_mwh', ...o });
  assert.strictEqual(p('2026-11-01 00:00;85,5', {}).rows[0].v, 8.55);
  assert.strictEqual(p('2026-11-01 00:00;8,55', { unit: 'ct_kwh' }).rows[0].v, 8.55);
  assert.ok(Math.abs(p('2026-11-01 00:00;0,0855', { unit: 'eur_kwh' }).rows[0].v - 8.55) < 1e-9);
  assert.strictEqual(p('2026-11-01 00:00;-20', {}).rows[0].v, -2, 'negative prices stay');
  assert.strictEqual(p('2026-11-01 00:00;99999', {}).rejected.length, 1);
  assert.strictEqual(p('2026-11-01 00:00;50', { interval: 60 }).rows.length, 4);
  const ec = imp.parseEnergyCharts({ license_info: 'x', unix_seconds: [iso('2026-11-01T00:00:00Z'), iso('2026-11-01T00:15:00Z'), iso('2026-11-01T00:30:00Z'), 1.5, iso('2026-11-01T01:00:00Z')], price: [100, null, -50, 5, 99999], unit: 'EUR/MWh' }, { now: () => NOW });
  assert.deepStrictEqual(ec.rows.map((x) => x.v), [10, -5]);
  assert.deepStrictEqual(ec.rejected.map((x) => x.line), [2, 4, 5]);
  assert.throws(() => imp.parseEnergyCharts({ unix_seconds: [1], price: [1, 2] }), /same length/);
  assert.throws(() => imp.parseEnergyCharts({ unix_seconds: [], price: [], unit: 'USD' }), /EUR\/MWh/);
  assert.throws(() => imp.parseEnergyCharts([]), /object/);
}

// ---- spot tariff (pure)
{
  const buy = { buy: [{ id: 's', name: 'S', from: '2026-01-01', to: null, kind: 'spot', spot: { adderNetCt: 2, vatPct: 19, fallbackCt: 33 } }], feed: [] };
  const date = { year: 2026, month: 12, day: 3 };
  const t0 = tariff.dayPrices(buy, 'buy', date, TZ, {}).t0;
  const day = tariff.dayPrices(buy, 'buy', date, TZ, { spot: (t) => (t === t0 ? 10 : t === t0 + 900 ? -5 : null) });
  assert.ok(Math.abs(day.ct[0] - 14.28) < 1e-9, '(10 + 2) x 1.19');
  assert.ok(Math.abs(day.ct[1] - (-3 * 1.19)) < 1e-9, 'negative exchange price');
  assert.strictEqual(day.ct[2], 33); assert.strictEqual(day.est[2], 1); assert.strictEqual(day.est[0], 0);
  const feed = tariff.validateTariffs({ feed: [{ id: 'f', name: 'F', from: '2026-01-01', to: null, kind: 'spot', zeroWhenNegative: true, spot: { adderNetCt: 0.5, factor: 0.9, fallbackCt: 6 } }] });
  const fd = tariff.dayPrices(feed, 'feed', date, TZ, { spot: (t) => (t === t0 ? 10 : t === t0 + 900 ? -5 : null) });
  assert.ok(Math.abs(fd.ct[0] - 9.5) < 1e-9 && fd.ct[1] === 0 && fd.ct[2] === 6 && fd.est[2] === 1);
  const fx = tariff.validateTariffs({ feed: [{ id: 'g', name: 'G', from: '2026-01-01', to: null, kind: 'fixed', ct: 8, zeroWhenNegative: true }] });
  const fxd = tariff.dayPrices(fx, 'feed', date, TZ, { spot: (t) => (t === t0 ? -1 : t === t0 + 900 ? 3 : null) });
  assert.deepStrictEqual([fxd.ct[0], fxd.ct[1], fxd.ct[2], fxd.est[2]], [0, 8, 8, 1], 'fixed feed-in: nothing below zero, paid but estimated without a price');
  for (const bad of [
    { buy: [{ ...buy.buy[0], spot: { adderNetCt: 2, fallbackCt: 33 } }] },
    { buy: [{ ...buy.buy[0], spot: { adderNetCt: 2, vatPct: 19, fallbackCt: 33, factor: 1 } }] },
    { buy: [{ ...buy.buy[0], spot: { adderNetCt: 200, vatPct: 19, fallbackCt: 33 } }] },
    { buy: [{ ...buy.buy[0], zeroWhenNegative: true }] },
    { buy: [{ id: 'x', name: 'x', from: '2026-01-01', to: null, kind: 'fixed', ct: 1, spot: {} }] },
  ]) assert.throws(() => tariff.validateTariffs(bad));
}

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('shelly', [
    { deviceId: 'plug', channelIndex: 0, field: 'power', capability: 'power', name: 'Plug power', room: 'Keller', unit: 'W', value: 0 },
  ]);
  const plugP = registry.idFor('shelly', 'plug', 0, 'power');
  const rec = new Map();
  const recorder = {
    state: 'ok',
    get: (e) => rec.get(e) || null,
    save: (o) => { rec.set(o.entityId, { mode: o.mode, intervalS: o.intervalS || 60 }); },
    series: () => [],
    range: (e, from, to, res) => {
      const out = [];
      if (e !== plugP || res !== 'raw') return out;
      for (let t = Math.max(from, FROM); t <= Math.min(to, NOWS); t += 60) out.push({ t, av: 500, mn: 500, mx: 500, n: 1, fv: 500, lv: 500 });
      return out;
    },
  };
  const energy = createEnergy({ db, registry, recorder });
  const costs = createCosts({ db, recorder, registry, energy, getTimeZone: () => TZ, location: () => ({ latitude: 50.1, longitude: 8.7 }), now: () => NOW });
  const routes = createCostsRoutes({ costs });
  const call = async (method, url, body) => {
    let out;
    const json = (o, status = 200) => { out = { status, o }; };
    const handled = await routes({ method }, { writeHead() {}, end() {} }, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json });
    return { handled, ...out };
  };
  const I = '/api/v1/costs/imports';
  const lines = (day, step, value) => Array.from({ length: 96 }, (_, k) => `${day} ${String(Math.floor((k * 15) / 60)).padStart(2, '0')}:${String((k * 15) % 60).padStart(2, '0')};${value}`).join('\n');
  const base = { kind: 'energy', unit: 'wh', interval: 15, timeCol: 0, valueCol: 1, header: false, delimiter: ';' };
  const energyDay = (key, day) => { const r = db.prepare('SELECT d.wh, d.q FROM energy_day d JOIN energy_series s ON s.id = d.series_id WHERE s.key = ? AND d.day = ?').get(key, day); return r || null; };
  const nSlots = () => db.prepare('SELECT COUNT(*) AS n FROM energy_slot').get().n;

  costs.saveSettings({ consumers: [{ id: plugP }] });
  costs.saveTariffs({ buy: [{ id: 'a', name: 'A', from: '2026-01-01', to: null, kind: 'fixed', ct: 30 }], feed: [] });
  await costs.run();
  const measuredSlots = nSlots();
  assert.ok(measuredSlots > 100);
  const measured = energyDay(`c:${plugP}`, 20261203);
  assert.ok(measured && Math.abs(measured.wh - 12000) < 1, '500 W for a day = 12 kWh');

  // ---- create: validation
  assert.strictEqual((await call('POST', I, { ...base, target: 'flow:pv', surprise: 1 })).status, 400, 'unknown key');
  assert.strictEqual((await call('POST', I, { ...base, kind: 'weird', target: 'flow:pv' })).status, 400, 'wrong kind');
  assert.strictEqual((await call('POST', I, { ...base, target: 'c:unknown' })).status, 400, 'consumer not chosen');
  assert.strictEqual((await call('POST', I, { ...base, target: '../../etc/passwd' })).status, 400, 'no paths as targets');
  assert.strictEqual((await call('POST', I, { ...base, target: 'flow:pv', unit: 'eur_mwh' })).status, 400, 'price unit for energy');
  assert.strictEqual((await call('POST', I, { ...base, kind: 'price', target: 'price', unit: 'kwh' })).status, 400, 'energy unit for prices');
  assert.strictEqual((await call('POST', I, { ...base, kind: 'price', target: 'price', unit: 'eur_mwh', interval: 'day' })).status, 400, 'no day prices');
  assert.strictEqual((await call('POST', I, { ...base, target: 'flow:pv', delimiter: 'x' })).status, 400, 'delimiter');
  assert.strictEqual((await call('POST', I, { ...base, target: 'flow:pv', timeCol: 1 })).status, 400, 'same column');
  assert.strictEqual((await call('POST', I, { ...base, target: 'flow:pv', mode: 'overwrite' })).status, 400, 'mode');
  assert.strictEqual((await call('POST', I, { ...base, target: 'flow:pv', sha256: 'xyz' })).status, 400, 'hash');
  assert.strictEqual((await call('POST', I, 'x')).status, 400, 'not an object');
  assert.strictEqual((await call('POST', I, { ...base, target: 'flow:pv', format: 'energycharts' })).status, 400, 'energycharts is for prices');
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM energy_import').get().n, 0, 'nothing stored on error');

  // ---- a consumer import in two pieces, default mode: only gaps
  const hash = 'a'.repeat(64);
  let r = await call('POST', I, { ...base, target: `c:${plugP}`, name: 'Plug 2026', sha256: hash });
  assert.strictEqual(r.status, 201);
  const id1 = r.o.id;
  assert.strictEqual(r.o.alreadyImportedAt, null);
  assert.strictEqual((await call('POST', I, { ...base, target: 'flow:pv' })).status, 409, 'a second open import');
  const nov = lines('2026-11-20', 15, 100);       // far before the recording: pure gap fill
  const dec = lines('2026-12-03', 15, 1000);       // inside the recording: measured values stay
  assert.strictEqual((await call('POST', `${I}/${id1}/chunk`, { seq: 1, text: nov })).status, 400, 'seq must start at 0');
  r = await call('POST', `${I}/${id1}/chunk`, { seq: 0, text: nov });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await call('POST', `${I}/${id1}/chunk`, { seq: 0, text: nov })).status, 400, 'no repeat');
  assert.strictEqual((await call('POST', `${I}/${id1}/chunk`, { seq: 2, text: dec })).status, 400, 'no gap in seq');
  assert.strictEqual((await call('POST', `${I}/${id1}/chunk`, { seq: 1, text: dec + '\nbroken line' })).status, 200);
  assert.strictEqual((await call('POST', `${I}/${id1}/chunk`, { seq: 2, data: {} })).status, 400, 'csv takes text');
  r = await call('GET', `${I}/${id1}`);
  assert.strictEqual(r.o.lines, 192);
  assert.strictEqual(r.o.rejected, 1);
  assert.strictEqual(r.o.reasons[0].line, 193);
  assert.strictEqual(r.o.overlap, 96, 'the preview names the overlap with the recording');
  assert.strictEqual(r.o.mode, 'fill');
  assert.strictEqual(r.o.state, 'open');
  assert.ok(Math.abs(r.o.sumKWh - (9.6 + 96)) < 1e-6);
  await costs.run();
  assert.strictEqual(energyDay(`c:${plugP}`, 20261120), null, 'an open import is not used');
  // apply
  assert.strictEqual((await call('POST', `${I}/${id1}/chunk`, { seq: 2, text: '' })).status, 200, 'an empty piece is fine');
  r = await call('POST', `${I}/${id1}/finish`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.o.state, 'done');
  assert.strictEqual((await call('POST', `${I}/${id1}/finish`)).status, 409, 'applied once');
  assert.strictEqual((await call('POST', `${I}/${id1}/chunk`, { seq: 4, text: '' })).status, 409);
  await costs.run();
  const novDay = energyDay(`c:${plugP}`, 20261120);
  assert.ok(novDay && Math.abs(novDay.wh - 9600) < 1e-6);
  assert.ok(novDay.q & 32, 'flagged as imported');
  assert.ok(!(novDay.q & 2), '15 minute data is not an estimate');
  const decDay = energyDay(`c:${plugP}`, 20261203);
  assert.ok(Math.abs(decDay.wh - measured.wh) < 1e-6, 'the recording is not overwritten in fill mode');
  assert.strictEqual(nSlots(), measuredSlots, 'measured slots untouched');
  const rep = costs.report('2026-11-20', '2026-11-20').consumers[0];
  assert.ok(rep.imported && rep.kWh === 9.6 && rep.eur === 2.88, 'euro value at the tariff of that day');

  // idempotence: the same file again gives the same rows; the hash warns
  r = await call('POST', I, { ...base, target: `c:${plugP}`, sha256: hash });
  assert.ok(r.o.alreadyImportedAt > 0, 'already imported on ...');
  const id2 = r.o.id;
  await call('POST', `${I}/${id2}/chunk`, { seq: 0, text: nov });
  await call('POST', `${I}/${id2}/finish`);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM import_slot').get().n, 192, 'same primary keys, no duplicates');
  await costs.run();
  assert.ok(Math.abs(energyDay(`c:${plugP}`, 20261120).wh - 9600) < 1e-6);
  assert.strictEqual((await call('DELETE', `${I}/${id2}`, {})).status, 400, 'undo of an applied import needs confirm');
  assert.strictEqual((await call('DELETE', `${I}/${id2}`, { confirm: true })).status, 200);
  assert.strictEqual((await call('DELETE', `${I}/9999`, { confirm: true })).status, 404);

  // undo of the first: only its rows go, never the recording
  assert.strictEqual((await call('DELETE', `${I}/${id1}`, { confirm: 'yes' })).status, 400, 'confirm must be true');
  assert.strictEqual((await call('DELETE', `${I}/${id1}`, { confirm: true })).status, 200);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM import_slot').get().n, 0);
  assert.strictEqual(nSlots(), measuredSlots, 'undo leaves the recording alone');
  await costs.run();
  assert.strictEqual(energyDay(`c:${plugP}`, 20261120), null, 'the imported day is gone again');
  assert.ok(Math.abs(energyDay(`c:${plugP}`, 20261203).wh - measured.wh) < 1e-6);

  // ---- mode prefer: the import wins where it has values (the covered day), the rest of the recording stays
  r = await call('POST', I, { ...base, target: `c:${plugP}`, mode: 'prefer', name: 'Lastgang' });
  const id3 = r.o.id;
  await call('POST', `${I}/${id3}/chunk`, { seq: 0, text: lines('2026-12-03', 15, 1000) });
  assert.strictEqual((await call('GET', `${I}/${id3}`)).o.mode, 'prefer');
  await call('POST', `${I}/${id3}/finish`);
  await costs.run();
  assert.ok(Math.abs(energyDay(`c:${plugP}`, 20261203).wh - 96000) < 1e-6, 'prefer: 96 x 1 kWh');
  assert.strictEqual(nSlots(), measuredSlots);
  await call('DELETE', `${I}/${id3}`, { confirm: true });
  await costs.run();
  assert.ok(Math.abs(energyDay(`c:${plugP}`, 20261203).wh - measured.wh) < 1e-6);

  // ---- a flow without any source (no PV configured): an applied import still gets its day rows
  r = await call('POST', I, { ...base, target: 'flow:pv', interval: 'day', unit: 'kwh', timeCol: 0, valueCol: 1 });
  const id4 = r.o.id;
  await call('POST', `${I}/${id4}/chunk`, { seq: 0, text: '01.06.2026;30,5' });
  await call('POST', `${I}/${id4}/finish`);
  await costs.run();
  const pvDay = energyDay('flow:pv', 20260601);
  assert.ok(pvDay && Math.abs(pvDay.wh - 30500) < 1e-6 && (pvDay.q & 2), 'day values are flagged as estimated');
  // the preview/list shows the target; discard of an open import needs no confirm
  r = await call('POST', I, { ...base, target: 'flow:home' });
  assert.strictEqual((await call('DELETE', `${I}/${r.o.id}`)).status, 200, 'discard an open import');
  await call('DELETE', `${I}/${id4}`, { confirm: true });
  assert.strictEqual(energyDay('flow:pv', 20260601), null, 'undo drops the day rows of a series without a source');

  // ---- flow:car: only the car sub-series and derived flows are refused; an import-only car shows up in costs.car
  for (const t of ['flow:carPv', 'flow:carBat', 'flow:heatpump', 'flow:gridToHome']) assert.strictEqual((await call('POST', I, { ...base, target: t })).status, 400, `${t} is no import target`);
  assert.strictEqual(costs.car('2026-06-01', '2026-06-01'), null, 'no wallbox, no import: no car');
  r = await call('POST', I, { ...base, target: 'flow:car', interval: 'day', unit: 'kwh' });
  const idc = r.o.id;
  await call('POST', `${I}/${idc}/chunk`, { seq: 0, text: '01.06.2026;20' });
  await call('POST', `${I}/${idc}/finish`);
  await costs.run();
  const carDay = energyDay('flow:car', 20260601);
  assert.ok(carDay && Math.abs(carDay.wh - 20000) < 1e-6 && (carDay.q & 32) && (carDay.q & 2));
  const carRow = costs.car('2026-06-01', '2026-06-01');
  assert.ok(carRow.configured === false && carRow.recorded === false && carRow.kWh === 20 && carRow.eur === 6 && carRow.pooled === false && carRow.pvPct === null && carRow.partial === true && carRow.since === '2026-06-01', 'import-only car');
  assert.strictEqual(energyDay('flow:home', 20260601), null, 'the car is never added to the home');
  assert.ok(!costs.report('2026-06-01', '2026-06-01').flows.some((f) => f.key === 'flow:car'), 'no car in the report flows');
  assert.strictEqual((await call('DELETE', `${I}/${idc}`, { confirm: true })).status, 200);
  await costs.run();
  assert.strictEqual(energyDay('flow:car', 20260601), null);
  assert.strictEqual(costs.car('2026-06-01', '2026-06-01'), null, 'undo: no car again');

  // ---- cap rule: a day value in fill mode only tops up a partly measured day up to its total
  const capDay = async (kwh, extra = {}) => {
    const c = (await call('POST', I, { ...base, target: `c:${plugP}`, interval: 'day', unit: 'kwh', ...extra })).o.id;
    await call('POST', `${I}/${c}/chunk`, { seq: 0, text: `02.12.2026;${kwh}` });
    await call('POST', `${I}/${c}/finish`);
    await costs.run();
    return c;
  };
  const m = energyDay(`c:${plugP}`, 20261202).wh;
  assert.ok(m > 0 && m < 12000, 'a partly measured day');
  let cid = await capDay(10);
  const capped = energyDay(`c:${plugP}`, 20261202);
  assert.ok(Math.abs(capped.wh - 10000) < 1, 'topped up to the day total');
  assert.ok((capped.q & 32) && (capped.q & 2));
  await call('DELETE', `${I}/${cid}`, { confirm: true });
  cid = await capDay(m / 1000 - 1);
  assert.strictEqual(energyDay(`c:${plugP}`, 20261202).wh, m, 'a total below the measurement adds nothing');
  await call('DELETE', `${I}/${cid}`, { confirm: true });
  cid = await capDay(10, { mode: 'prefer' });
  assert.ok(Math.abs(energyDay(`c:${plugP}`, 20261202).wh - 10000) < 1, 'prefer: the day value as it is');
  await call('DELETE', `${I}/${cid}`, { confirm: true });
  await costs.run();

  // ---- prices: chunks, exchange tariff, estimated flag, undo
  costs.saveTariffs({ buy: [{ id: 's', name: 'Börse', from: '2026-01-01', to: null, kind: 'spot', spot: { adderNetCt: 2, vatPct: 19, fallbackCt: 33 } }], feed: [] });
  await costs.run();
  const flat = (key, day) => costs.chartData(key, day, day).points.find((p) => p.kWh > 0).ct;
  assert.strictEqual(flat(`c:${plugP}`, '2026-12-03'), 33, 'no prices: fallback');
  assert.ok(costs.report('2026-12-03', '2026-12-03').consumers[0].partial, 'estimated');
  const t03 = iso('2026-12-02T23:00:00Z');
  const body = (n) => Array.from({ length: n }, (_, k) => `${new Date((t03 + k * 900) * 1000).toISOString()};${k < 48 ? 100 : -50}`).join('\n');
  r = await call('POST', I, { kind: 'price', target: 'price', unit: 'eur_mwh', interval: 15, timeCol: 0, valueCol: 1, header: false, delimiter: ';' });
  const id5 = r.o.id;
  await call('POST', `${I}/${id5}/chunk`, { seq: 0, text: body(96) });
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM price_slot').get().n, 96);
  await costs.run();
  assert.strictEqual(flat(`c:${plugP}`, '2026-12-03'), 33, 'open price rows are not used');
  r = await call('POST', `${I}/${id5}/finish`);
  assert.strictEqual(r.o.avgCt, 2.5, 'preview: mean of 10 and -5 ct');
  await costs.run();
  const pts = costs.chartData(`c:${plugP}`, '2026-12-03', '2026-12-03').points;
  assert.ok(Math.abs(pts[0].ct - 14.28) < 1e-9 && Math.abs(pts[60].ct - (-3 * 1.19)) < 1e-9, '(B + 2) x 1.19, negative stays');
  assert.ok(!costs.report('2026-12-03', '2026-12-03').consumers[0].partial, 'complete prices: no longer estimated');
  assert.strictEqual(flat(`c:${plugP}`, '2026-12-04'), 33, 'a day without prices falls back');
  // a second price file does not replace existing prices in fill mode
  r = await call('POST', I, { kind: 'price', target: 'price', unit: 'ct_kwh', interval: 15, timeCol: 0, valueCol: 1, header: false, delimiter: ';' });
  await call('POST', `${I}/${r.o.id}/chunk`, { seq: 0, text: `${new Date(t03 * 1000).toISOString()};99\n${new Date((t03 + 96 * 900) * 1000).toISOString()};7` });
  assert.strictEqual((await call('GET', `${I}/${r.o.id}`)).o.overlap, 1);
  await call('POST', `${I}/${r.o.id}/finish`);
  assert.strictEqual(db.prepare('SELECT ct FROM price_slot WHERE t = ?').get(t03).ct, 10, 'fill keeps the existing price');
  assert.strictEqual(db.prepare('SELECT ct FROM price_slot WHERE t = ?').get(t03 + 96 * 900).ct, 7);
  await call('DELETE', `${I}/${r.o.id}`, { confirm: true });
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM price_slot WHERE t = ?').get(t03).n, 1, 'undo removes only its own rows');
  await call('DELETE', `${I}/${id5}`, { confirm: true });
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM price_slot').get().n, 0);
  await costs.run();
  assert.strictEqual(flat(`c:${plugP}`, '2026-12-03'), 33, 'undo: the estimate is back');

  // Energy-Charts JSON in pieces
  r = await call('POST', I, { kind: 'price', format: 'energycharts', interval: 60 });
  const id6 = r.o.id;
  const ts = Array.from({ length: 24 }, (_, k) => t03 + k * 3600);
  assert.strictEqual((await call('POST', `${I}/${id6}/chunk`, { seq: 0, data: { unix_seconds: ts, price: ts.map(() => 80) } })).o.slots, 96);
  assert.strictEqual((await call('POST', `${I}/${id6}/chunk`, { seq: 1, data: { unix_seconds: new Array(2001).fill(t03), price: [] } })).status, 413, 'at most 2000 values per piece');
  assert.strictEqual((await call('POST', `${I}/${id6}/chunk`, { seq: 1, data: { unix_seconds: [1], price: [1, 2] } })).status, 400);
  await call('DELETE', `${I}/${id6}`);

  // ---- limits: piece size (route), file size and line count, stale open import
  r = await call('POST', I, { ...base, target: 'flow:home' });
  const id7 = r.o.id;
  const big = `${'2026-11-01 00:00;1\n'.repeat(Math.ceil(imp.LIMITS.chunkBytes / 19) + 5)}`;
  assert.strictEqual((await call('POST', `${I}/${id7}/chunk`, { seq: 0, text: big })).status, 413, 'a piece above 48 KB');
  const before = imp.LIMITS.lines; imp.LIMITS.lines = 3;
  assert.strictEqual((await call('POST', `${I}/${id7}/chunk`, { seq: 0, text: lines('2026-11-01', 15, 1) })).status, 413, 'line limit');
  imp.LIMITS.lines = before;
  const beforeB = imp.LIMITS.bytes; imp.LIMITS.bytes = 100;
  assert.strictEqual((await call('POST', `${I}/${id7}/chunk`, { seq: 0, text: lines('2026-11-01', 15, 1) })).status, 413, 'file size limit');
  imp.LIMITS.bytes = beforeB;
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM import_slot').get().n, 0, 'a refused piece writes nothing');
  assert.strictEqual((await call('POST', `${I}/${id7}/finish`)).status, 400, 'nothing usable to apply');
  db.prepare('UPDATE energy_import SET created_at = ? WHERE id = ?').run(NOW - 25 * 3600 * 1000, id7);
  r = await call('POST', I, { ...base, target: 'flow:home' });
  assert.strictEqual(r.status, 201, 'an open import older than 24 h is cleaned up');
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM energy_import WHERE id = ?').get(id7).n, 0);
  await call('DELETE', `${I}/${r.o.id}`);
  assert.deepStrictEqual((await call('GET', I)).o.imports.map((x) => x.state), ['done', 'done'].slice(0, (await call('GET', I)).o.imports.length));
  assert.strictEqual((await call('POST', `${I}/detect`, { text: 'x'.repeat(9000) })).status, 413);
  assert.strictEqual((await call('POST', `${I}/detect`, {})).status, 400);
  assert.strictEqual((await call('POST', `${I}/abc`, {})).handled, false, 'not an import route');

  // ---- DENY on the real admin server: 401 without a session, 413 above 64 KB, 415 without JSON
  const auth = createAuth({ db });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({ version: 't', timeZone: TZ, hm: { connected: false }, entities: 0, users: 0, climateLive: false }), arbiter, auth, captureFile: null, userPort: 8821, rawRoutes: [], routes: [routes] });
  await new Promise((ok) => admin.listen(0, '127.0.0.1', ok));
  const reqA = (m, p, b, headers = { 'Content-Type': 'application/json' }) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: admin.address().port, method: m, path: p, headers: b === undefined ? headers : { ...headers, 'Content-Length': Buffer.byteLength(b) } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => { resolve(res.statusCode); }); });
    q.on('error', () => resolve('closed')); q.end(b);
  });
  assert.strictEqual(await reqA('GET', I), 200, 'password off: reachable');
  r = await call('POST', I, { ...base, target: 'flow:home' });
  const id8 = r.o.id;
  const bigBody = JSON.stringify({ seq: 0, text: 'x'.repeat(70000) });
  const s413 = await reqA('POST', `${I}/${id8}/chunk`, bigBody);
  assert.ok(s413 === 413 || s413 === 'closed', `a body above 64 KB is refused (${s413})`);
  assert.strictEqual(await reqA('POST', `${I}/${id8}/chunk`, 'seq=0', { 'Content-Type': 'text/plain' }), 415, 'JSON only');
  await call('DELETE', `${I}/${id8}`);
  await reqA('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await reqA('POST', '/api/v1/auth/confirm', '{}');
  for (const [m, p, b] of [['GET', I], ['GET', `${I}/1`], ['POST', I, '{}'], ['POST', `${I}/detect`, '{}'], ['POST', `${I}/1/chunk`, '{}'], ['POST', `${I}/1/finish`, '{}'], ['DELETE', `${I}/1`, '{"confirm":true}']]) {
    assert.strictEqual(await reqA(m, p, b), 401, `${m} ${p} without a session`);
  }
  admin.close();

  // ---- the other doors: no import route in the user port, the AI or the mail reports; the parser has no way out
  const root = path.join(__dirname, '..');
  const src = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  for (const f of ['lib/web/userApi.js', 'lib/web/user.js', 'lib/web/external.js']) if (fs.existsSync(path.join(root, f))) assert.ok(!/costs\/imports|importStore|costsImport/.test(src(f)), `${f}: no import route on the user port`);
  for (const f of fs.readdirSync(path.join(root, 'lib/ai'))) assert.ok(!/import_slot|price_slot|energy_import/.test(src(`lib/ai/${f}`)), `lib/ai/${f}`);
  assert.ok(!/import_slot|price_slot|energy_import/.test(src('lib/history/energy.js')) && !/import_slot|price_slot|energy_import/.test(src('lib/history/mailReports.js')), 'no import data in the energy payload or the mail reports');
  for (const f of ['lib/history/costsImport.js', 'lib/history/importStore.js']) {
    const code = src(f).replace(/\/\/.*$/gm, '');
    assert.ok(!/require\('(node:)?(http|https|net|tls|dgram|dns|child_process|fs|worker_threads|vm)'\)|fetch\(|\beval\(|new Function|\.send\(|arbiter|\.command\(/.test(code), `${f}: no network, files, eval or device writes`);
  }
  console.log('costs-import: ok');
})().catch((e) => { console.error(e); process.exit(1); });
