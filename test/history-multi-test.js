'use strict';
// /history with up to 6 values: axes per unit, limits, escaping, form fields, bars, colours, catalogues.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Recorder } = require('../lib/history/recorder');
const { Aggregates } = require('../lib/history/aggregates');
const { createHistoryRoutes } = require('../lib/history/routes');
const { createEnergy } = require('../lib/history/energy');
const { NAV } = require('../lib/web/adminShell');
const chart = require('../lib/history/chart');
const i18n = require('../lib/core/i18n');

const T0 = Date.UTC(2026, 10, 21, 10, 0, 0);
const clock = { t: T0 };
const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus, now: () => clock.t });
const it = (deviceId, o) => ({ deviceId, channelIndex: 0, field: 'v', capability: 'power', name: deviceId, unit: 'W', value: 100, attrs: {}, available: true, ...o });
registry.sync('hm', [it('P1', {}), it('P2', {}), it('N1', { capability: 'temperature', unit: '°C', value: 20 }), it('H1', { capability: 'humidity', unit: '%', value: 50 }),
  it('E1', { capability: 'energy', unit: 'kWh', value: 1 }), it('E2', { capability: 'energy', unit: 'kWh', value: 1 }), it('B1', { capability: 'contact', unit: '', value: 1 }),
  it('X1', { name: 'Unrecorded <b>', value: 3 }), it('Z1', {}), it('Z2', {}), it('Z3', {})]);
const id = (d) => registry.list().find((e) => e.deviceId === d).id;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-hm-'));
const rec = new Recorder({ db, bus, registry, file: path.join(dir, 'timeseries.db'), now: () => clock.t, flushMs: 1e9 });
rec.start();
const aggregates = new Aggregates({ db, registry, recorder: rec, publish: (i, o) => registry.sync('reports', i, o), now: () => clock.t });
const energy = createEnergy({ db, recorder: rec, registry, now: () => clock.t });
const route = createHistoryRoutes({ recorder: rec, aggregates, registry, db, energy, now: () => clock.t });
async function get(url) {
  let html;
  const [u, q = ''] = url.split('?');
  await route({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: u, params: new URLSearchParams(q), rawBody: '', json() {} });
  return html;
}
const nowSec = Math.floor(T0 / 1000);
const ids = {};
for (const d of ['P1', 'P2', 'N1', 'H1', 'E1', 'E2', 'B1', 'Z1', 'Z2', 'Z3']) {
  ids[d] = id(d);
  rec.save({ entityId: ids[d] });
}
for (let i = 0; i < 12; i++) {
  const t = nowSec - 12 * 3600 + i * 3600;
  for (const d of ['P1', 'P2', 'N1', 'H1', 'Z1', 'Z2', 'Z3']) rec.buffer.add(ids[d], t, 10 + i);
  rec.buffer.add(ids.E1, t, 100 + 5 * i);
  rec.buffer.add(ids.E2, t, 200 + 3 * i);
  rec.buffer.add(ids.B1, t, i % 2);
}
rec.flush('t');
const q = (...d) => `/history?${d.map((x) => `entity=${encodeURIComponent(ids[x] || x)}`).join('&')}&range=24h`;
const count = (h, re) => (h.match(re) || []).length;

(async () => {
  // two units: one chart, two colours, right tick labels, two legend rows
  let h = await get(q('P1', 'N1'));
  assert.strictEqual(count(h, /<svg class="chart"/g), 1);
  assert.ok(h.includes(chart.colorVar('s1')) && h.includes(chart.colorVar('s2')));
  assert.ok(/<text [^>]*fill="[^"]*"\s+x="\d+/.test(h) || h.includes('text-anchor="end"'), 'ticks');
  assert.ok(/<text (?![^>]*text-anchor)[^>]*x="67[0-9]/.test(h), 'right axis tick labels');
  const legend = h.slice(h.indexOf('<ul class="hist-legend">'), h.indexOf('</ul>', h.indexOf('<ul class="hist-legend">')));
  assert.strictEqual(count(legend, /<li>/g), 2);
  assert.ok(h.includes('linke Achse') && h.includes('rechte Achse'));
  assert.ok(h.includes('Linie = Mittelwert, Lücke = keine Daten') && !h.includes('Fläche = Minimum'), 'no min/max area legend with 2 lines');
  assert.ok(!h.includes('opacity="0.14"'), 'no min/max area with two lines');
  // same unit: left axis only
  h = await get(q('P1', 'P2'));
  assert.ok(!h.includes('rechte Achse') && h.includes('linke Achse'));
  assert.ok(!/<text (?![^>]*text-anchor)[^>]*x="67[0-9]/.test(h), 'no right ticks');
  // one line keeps the area
  assert.ok((await get(q('P1'))).includes('opacity="0.14"'));
  // third unit
  h = await get(q('P1', 'N1', 'H1'));
  assert.ok(h.includes('Nicht gezeigt, höchstens zwei Einheiten je Diagramm: H1.'), 'tooManyUnits names H1');
  assert.ok(!h.includes(chart.colorVar('s3') + '"'), 'third series not drawn');
  // cap: 7 distinct ids, at most 6 range queries
  const orig = rec.range.bind(rec);
  let calls = 0;
  rec.range = (...a) => { calls += 1; return orig(...a); };
  const seven = ['P1', 'P2', 'N1', 'H1', 'E1', 'E2', 'B1'];
  h = await get(q(...seven));
  assert.ok(calls <= 6 && calls > 0, `range calls ${calls}`);
  assert.ok(h.includes('Höchstens 6 Werte'));
  // duplicates and empty values
  calls = 0;
  h = await get(`${q('P1', 'P1', 'P1')}&entity=`);
  assert.strictEqual(calls, 1);
  assert.strictEqual(count(h, /name="entity"/g), 2, 'one chosen + one empty field');
  assert.ok(!h.includes('Höchstens'));
  calls = 0;
  h = await get('/history?range=7d');
  assert.strictEqual(calls, 1, 'first series when nothing is chosen');
  rec.range = orig;
  // escaping and the not-recorded hint
  h = await get('/history?entity=%3Cimg%20src%3Dx%20onerror%3D1%3E&entity=' + encodeURIComponent(ids.P1));
  assert.ok(!h.includes('<img src=x onerror=1>') && h.includes('&lt;img src=x onerror=1&gt;'));
  assert.ok(h.includes('href="/recording"') && h.includes('Nicht gezeigt, weil es keinen Verlauf gibt'));
  h = await get('/history?entity=' + encodeURIComponent(id('X1')));
  assert.ok(h.includes('Unrecorded &lt;b&gt;') && !h.includes('Unrecorded <b>'), 'registry label escaped');
  assert.ok(h.includes('Ein Wert fehlt in der Liste?'));
  // form fields
  h = await get(q('P1', 'N1'));
  assert.strictEqual(count(h, /<select id="entity-\d" name="entity"/g), 3);
  assert.ok(h.includes('<form method="get" action="/history">') && h.includes('(kein Wert)'));
  h = await get(q(...seven.slice(0, 6)));
  assert.strictEqual(count(h, /<select id="entity-\d" name="entity"/g), 6);
  // bars: two groups, narrower than one alone; one-series output pinned
  const bw = (u) => [...u.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)" height="[\d.]+" rx="2"/g)].map((m) => [+m[1], +m[2]]);
  const one = bw(await get(q('E1')));
  const two = bw(await get(q('E1', 'E2')));
  assert.ok(one.length > 0 && two.length === 2 * one.length);
  assert.ok(two[0][1] < one[0][1], 'bars narrower side by side');
  const pts = [0, 3600, 7200].map((t, i) => ({ t: 1000 + t, av: i + 1, mn: i + 1, mx: i + 1 }));
  const svg = chart.chart([{ label: 'a', unit: 'kWh', style: 'bar', axis: 'left', color: 's1', points: pts }], { fromSec: 1000, toSec: 8200, timeZone: 'UTC' });
  assert.deepStrictEqual([...svg.matchAll(/<rect x="([\d.]+)" y="[\d.]+" width="([\d.]+)"/g)].map((m) => `${m[1]}/${m[2]}`), ['26.00/48.00', '335.00/48.00', '644.00/48.00']);
  // colours
  const css = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/admin.css'), 'utf8');
  for (let n = 1; n <= 6; n++) assert.ok(css.includes(`.hist-sw.s${n} { background:${chart.colorVar(`s${n}`)}; }`), `s${n}`);
  assert.notStrictEqual(chart.colorVar('s5'), chart.colorVar('s1'));
  // recorder failed
  rec.stateName = 'failed';
  calls = 0;
  rec.range = (...a) => { calls += 1; return orig(...a); };
  h = await get(q('P1', 'N1'));
  assert.ok(h.includes('Keine Daten') && calls === 0);
  rec.range = orig;
  rec.stateName = 'ok';
  // catalogues + nav
  const keys = ['entityN', 'none', 'addHint', 'missingHint', 'notRecorded', 'tooMany', 'tooManyUnits', 'axisLeft', 'axisRight', 'legendLineMulti'].map((k) => `history.${k}`);
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  const ph = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const k of keys) {
    assert.ok(cats.de[k] && cats.en[k], k);
    assert.notStrictEqual(cats.de[k], cats.en[k], k);
    assert.strictEqual(ph(cats.de[k]), ph(cats.en[k]), k);
  }
  assert.deepStrictEqual(NAV.find((g) => g.group === 'energy').items.map((x) => x[0]), ['/dashboards/energy', '/dashboards/costs', '/dashboards/climate', '/dashboards/weather', '/history', '/energy-costs', '/mail-reports']);
  assert.ok(!NAV.some((g) => g.group === 'advanced'));
  assert.strictEqual(i18n.t('de', 'nav.energy'), 'Dashboards');
  rec.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('history-multi-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
