'use strict';
// Dashboards, stage 4: 7 day outlook. Pure model, ranges that widen, energy card (admin and user port: euro only with money, never for guests,
// no entity id), 7 weather day cards from the cache without a fetch, and the short cost card of the app.
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const i18n = require('../lib/core/i18n');
const { setSetting } = require('../lib/core/db');
const { ForecastConnector } = require('../lib/connectors/forecast/ForecastConnector');
const { spread, expectedUse, netRange, bestDay, sky } = require('../lib/dashboards/outlook');
const { createClimateView } = require('../lib/dashboards/climate');
const { createEnergyView } = require('../lib/dashboards/energy');
const { createWeatherView } = require('../lib/dashboards/weather');
const { createDashboardRoutes, userPage } = require('../lib/dashboards/routes');
const { NOW, fixture, filled } = require('./fixtures/dashboards');

const TZ = 'Europe/Berlin';
const MIDNIGHT = Date.UTC(2026, 11, 3, 23) / 1000; // 2026-12-04 00:00 local

(async () => {
  // ---- pure model
  assert.deepStrictEqual([spread(0), spread(1), spread(3), spread(6), spread(20)], [0.15, 0.2, 0.3, 0.45, 0.45]);
  const hist = Array.from({ length: 14 }, (_, i) => ({ date: `2026-11-${String(20 + i).padStart(2, '0')}`, kWh: 10, heatKWh: 4 })).filter((h) => h.date <= '2026-11-30');
  assert.strictEqual(expectedUse(hist.slice(0, 6), { date: '2026-12-04', hdd: 10 }), null, 'too little history: nothing');
  assert.strictEqual(expectedUse(hist, { date: '2026-12-04', hdd: 10 }), 10);
  assert.strictEqual(expectedUse(hist, { date: '2026-12-04', hdd: 10 }, 0.5), 11, '6 base + 0.5 x 10 degree days');
  assert.strictEqual(expectedUse(hist, { date: '2026-12-04', hdd: null }, 0.5), 10, 'no temperature: the plain mean');
  const weekly = Array.from({ length: 14 }, (_, i) => { const d = new Date(Date.UTC(2026, 10, 20 + i)); return { date: d.toISOString().slice(0, 10), kWh: d.getUTCDay() === 6 ? 30 : 10 }; });
  assert.strictEqual(expectedUse(weekly, { date: '2026-12-05', hdd: null }), 30, 'the same weekday');
  assert.deepStrictEqual(netRange(10, 20, 0.2), [7, 13]);
  assert.deepStrictEqual([bestDay([{ ahead: 0, pv: 9, use: 1 }, { ahead: 1, pv: 5, use: 1 }, { ahead: 4, pv: 50, use: 1 }]), bestDay([{ ahead: 0, pv: 9, use: 1 }, { ahead: 1, pv: 5, use: 1 }], true), bestDay([{ ahead: 0, pv: null, use: 1 }])], [0, 1, -1]);
  assert.deepStrictEqual([sky({ precip: 2 }), sky({ cloud: 10 }), sky({ cloud: 50 }), sky({ cloud: 90 }), sky({})], ['rain', 'sun', 'mixed', 'cloud', null]);

  // ---- a real connector with 7 days in the cache; no fetch
  const f = await filled(fixture());
  const { db, registry, recorder, energy, costs, ids } = f;
  i18n.init(db);
  const time = Array.from({ length: 168 }, (_, i) => MIDNIGHT + i * 3600);
  const arr = (fn) => time.map((t, i) => fn(i));
  setSetting(db, 'forecast', { enabled: true, pv: { kWp: 10, performanceRatio: 0.8 } });
  setSetting(db, 'forecast.cache', { provider: 'open-meteo', fetchedAt: NOW - 60000, fc: { time, temp: arr(() => 5), precip: arr(() => 0), cloud: arr(() => 10), rad: arr((i) => (i % 24 >= 9 && i % 24 <= 16 ? 200 : 0)), wind: arr(() => 10), gust: arr(() => 20) } });
  let fetches = 0;
  const forecast = new ForecastConnector({ db, publish() {}, getLocation: () => ({ latitude: 52, longitude: 13, timeZoneId: TZ }), now: () => NOW, fetchImpl: async () => { fetches += 1; throw new Error('no network'); } });
  assert.strictEqual(forecast.daily().length, 7);
  assert.ok(Math.abs(forecast.pvDay('2026-12-10') - 12.8) < 1e-9, 'the last forecast day has a PV figure too');
  assert.strictEqual(forecast.pvDay('2026-12-11'), null);

  // house history: 14 days of 20 kWh
  const days = Array.from({ length: 14 }, (_, i) => ({ t: MIDNIGHT - (i + 1) * 86400, kWh: 20, ct: 30 }));
  const withHistory = { ...costs, chartData: (key) => ({ key, points: key === 'flow:home' ? days : [] }) };
  const deps = { db, registry, recorder, energy, costs: withHistory, forecast, now: () => NOW };
  const view = createClimateView(deps);
  const o = view.energyOutlook();
  assert.strictEqual(o.days.length, 7);
  assert.deepStrictEqual([o.days[0].use, o.days[0].useRange, o.days[6].useRange, o.pvKnown, o.heat, o.best], [20, [17, 23], [11, 29], true, false, '2026-12-04']);
  assert.ok(o.days.every((d) => d.net[0] < d.net[1] && d.eur[0] <= d.eur[1] && d.eur[1] > 0));
  assert.ok(view.energyOutlook({ money: false }).days.every((d) => d.eur === null), 'no money: no euro');
  const few = createClimateView({ ...deps, costs }).energyOutlook();
  assert.ok(few.days.every((d) => d.use === null && d.net === null && d.eur === null), 'too little history: no invented consumption');
  assert.strictEqual(fetches, 0);

  // ---- layout: 7 days in one row, fewer by the width of the card
  const css = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/admin-static/admin.css'), 'utf8');
  assert.ok(/\.ddays \{[^}]*repeat\(7,/.test(css) && /:has\(> \.ddays\) \{ container-type:inline-size/.test(css));

  // ---- pages
  const energyViewObj = createEnergyView({ energy, costs: withHistory, registry, recorder, now: () => NOW });
  const user = (over) => userPage({ view: energyViewObj, climateView: view, tabs: ['energy'], range: 'today', lang: 'de', money: true, guest: false, ...over });
  const member = user({});
  assert.strictEqual((member.split('id="d-outlook"')[1].split('</section>')[0].match(/class="dday[ "]/g) || []).length, 7);
  assert.ok(member.includes('dfar') && member.includes('Netzkosten') && member.includes('ca. ') && member.includes(i18n.t('de', 'dboard.o.sub')));
  for (const id of Object.values(ids)) assert.ok(!member.includes(id), `no entity id: ${id}`);
  assert.ok(!/ style="|<style/.test(member), 'CSP');
  const noMoney = user({ money: false });
  assert.ok(noMoney.includes('id="d-outlook"') && !noMoney.includes('Netzkosten') && !noMoney.includes('€'), 'no euro without costs.allowed');
  assert.ok(!user({ guest: true, money: false }).includes('d-outlook'), 'guests get no outlook');

  const routes = createDashboardRoutes(deps);
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    let html;
    const get = async (url) => { await routes({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: '', json() {} }); return html; };
    const e = await get('/dashboards/energy');
    assert.ok(e.includes(i18n.t(lang, 'dboard.o.title')) && e.includes('class="dsym"') && !e.includes('dboard.o.'), `${lang} energy outlook`);
    const w = await get('/dashboards/weather');
    const cards = w.split('id="d-wdays"')[1].split('</section>')[0];
    assert.strictEqual((cards.match(/class="dday[ "]/g) || []).length, 7, `${lang} weather days`);
    assert.strictEqual((cards.match(/class="dday dfar"/g) || []).length, 4, 'from day 4 a tendency');
  }
  // an old 3 day cache says so, with the last day and the next fetch
  i18n.setHousehold('de');
  assert.ok(!member.includes('Die Vorhersage reicht nur bis'));
  const full = require('../lib/core/db').getSetting(db, 'forecast.cache', null);
  setSetting(db, 'forecast.cache', { ...full, fc: Object.fromEntries(Object.entries(full.fc).map(([key, a]) => [key, a.slice(0, 72)])) });
  const three = new ForecastConnector({ db, publish() {}, getLocation: () => ({ latitude: 52, longitude: 13, timeZoneId: TZ }), now: () => NOW });
  const shortPage = user({ climateView: createClimateView({ ...deps, forecast: three }) });
  assert.match(shortPage, /Die Vorhersage reicht nur bis So\.?, 06\.12\. \(3 Tage\)\. Nächster Abruf \d\d:\d\d\./);
  setSetting(db, 'forecast.cache', full);
  const off = createClimateView({ ...deps, forecast: null }).energyOutlook();
  assert.deepStrictEqual([off.state, off.days], ['disabled', []]);
  assert.strictEqual(createWeatherView({ db, registry, recorder, forecast, tz: () => TZ, now: () => NOW }).forecast().days[6].ahead, 6);
  assert.strictEqual(fetches, 0);

  // ---- app cost card: one big figure, its lines, 3 consumers, the rest behind "show all"
  const vm = await import(pathToFileURL(path.join(__dirname, '../lib/web/app/vm.mjs')).href);
  const v = await import(pathToFileURL(path.join(__dirname, '../lib/web/app/views.mjs')).href);
  const web = await import(pathToFileURL(path.join(__dirname, '../lib/web/app/i18n.mjs')).href);
  web.setMessages('de', i18n.readModuleJson('i18n-de.mjs'));
  const consumers = ['a', 'b', 'c', 'd'].map((h, i) => ({ handle: h, name: h, room: '', kWh: 8 - i, eur: 4 - i }));
  const payload = { configured: true, range: 'month', grid: { kWh: 100, eur: 30 }, feed: { kWh: 10, eur: 1 }, net: 29, base: { eur: 12 }, netFullEur: 41, avgCtFull: 42, solar: { eur: 9, direct: 5, battery: 3, feed: 1 }, consumers, rest: { kWh: 2, eur: 1 } };
  const card = vm.costsVM(payload, 'month');
  assert.deepStrictEqual([card.hero.text, card.hero.avg, card.hero.lines.map((l) => l.text), card.hero.saved], ['41,00 €', 'Ø 42,0 ct/kWh inkl. Grundpreis', ['30,00 €', '12,00 €', '+1,00 €'], 'Durch PV und Speicher gespart: 8,00 €']);
  assert.deepStrictEqual(card.top.map((x) => x.pct), [100, 75, 50, 25]);
  assert.strictEqual(vm.costsVM({ ...payload, net: null, netFullEur: null }, 'month').hero, null);
  const walk = (d, out = []) => { if (typeof d === 'string') return out; out.push(d); d.children.forEach((k) => walk(k, out)); return out; };
  const screen = (all) => walk(v.energyScreen({ ...vm.energyVM({ configured: false }), sections: [], empty: false, costs: vm.costsVM(payload, 'month', all), chrome: { theme: 'dark', user: { name: 'Anna', role: 'user' }, lights: 0, groups: ['energy'] } }));
  const handles = (nodes) => nodes.filter((d) => d.attrs['data-act'] === 'costdetail').length;
  assert.deepStrictEqual([handles(screen(false)), handles(screen(true))], [3, 4]);
  assert.ok(screen(false).some((d) => d.attrs['data-act'] === 'costall' && d.attrs['aria-expanded'] === 'false'));

  console.log('dashboards-outlook-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
