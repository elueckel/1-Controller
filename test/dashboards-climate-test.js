'use strict';
// Dashboards, stage 3 (climate): read-only group readings, rooms, history, warnings, heat sources, kWh per degree day, 3 day outlook,
// admin routes and the user port (zone visibility, guests, euro, no entity id, no write).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const i18n = require('../lib/core/i18n');
const { extractEntities, isGroupReading } = require('../lib/connectors/homematic/mapping');
const { starterPanels } = require('../lib/panels/starter');
const { Arbiter } = require('../lib/core/arbiter');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer } = require('../lib/web/user');
const { createEnergyView } = require('../lib/dashboards/energy');
const { createDashboardRoutes } = require('../lib/dashboards/routes');
const { createClimateView, hdd, kwhPerHdd } = require('../lib/dashboards/climate');
const { NOW, fixture, filled } = require('./fixtures/dashboards');

const ROOT = path.join(__dirname, '..');
const STATE = {
  devices: {},
  groups: {
    M: { id: 'M', type: 'META', label: '<Kid>' },
    H: { id: 'H', type: 'HEATING', label: 'Kid heating', metaGroupId: 'M', setPointTemperature: 22, actualTemperature: 19, valvePosition: 0.95, windowState: 'CLOSED' },
    N: { id: 'N', type: 'HEATING', label: 'Bare', setPointTemperature: 18, actualTemperature: null },
  },
};

(async () => {
  // ---- mapping: two read-only readings per heating group, only when the HCU reports numbers
  const items = extractEntities(STATE);
  assert.deepStrictEqual(items.map((i) => [i.deviceId, i.field, i.capability]), [
    ['H', 'setPointTemperature', 'setpoint'], ['H', 'actualTemperature', 'temperature'], ['H', 'valvePosition', 'valve'], ['N', 'setPointTemperature', 'setpoint']]);
  assert.deepStrictEqual(extractEntities(STATE, { deviceIds: ['H'] }), [], 'the device delta pass still skips groups');

  const f = fixture();
  const { db, bus, registry, recorder, recorded, energy, costs, ids } = f;
  await filled(f);
  registry.sync('hm', items);
  const id = (d, field) => registry.idFor('hm', d, 0, field);
  const kid = { sp: id('H', 'setPointTemperature'), temp: id('H', 'actualTemperature'), valve: id('H', 'valvePosition') };
  assert.ok(isGroupReading(registry.get(kid.temp), registry) && isGroupReading(registry.get(kid.valve), registry));
  assert.ok(!isGroupReading(registry.get(kid.sp), registry) && !isGroupReading(registry.get(ids.wall), registry));
  // never writable
  const sent = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (...a) => { sent.push(a); } });
  for (const entityId of [kid.temp, kid.valve]) {
    const r = await arbiter.command({ entityId, value: 1, source: 'user', actor: 't' }).catch((e) => ({ status: 'failed', reason: e.message }));
    assert.ok(r.status !== 'sent' && r.status !== 'confirmed', `${r.status}`);
  }
  assert.strictEqual(sent.length, 0);
  // never an automatic app tile
  const linked = starterPanels(registry).flatMap((p) => [...p.tiles, ...p.values]).map((t) => t.link.entityId);
  assert.ok(linked.includes(kid.sp) && !linked.includes(kid.temp) && !linked.includes(kid.valve));

  // ---- degree days
  assert.deepStrictEqual([hdd(5), hdd(14.9) > 0, hdd(15), hdd(22)], [15, true, 0, 0]);
  assert.deepStrictEqual(kwhPerHdd(Array(9).fill({ hdd: 10, kWh: 5 })), { state: 'tooFew', days: 9, value: null });
  assert.strictEqual(kwhPerHdd(Array(12).fill({ hdd: 10, kWh: 5 })).value, 0.5);
  assert.strictEqual(kwhPerHdd([...Array(12).fill({ hdd: 10, kWh: 5 }), ...Array(30).fill({ hdd: 10, kWh: 10 })]).value, 1, 'the last 30 heating days');

  // ---- view: own recorder rows per value on top of the fixture's
  const flat = new Map([[kid.temp, 19], [kid.sp, 22], [kid.valve, 0.95], [ids.outdoor, 5]]);
  for (const e of flat.keys()) recorded.set(e, { mode: 'on-change', intervalS: 60, retention: 'long' });
  const range = recorder.range.bind(recorder);
  recorder.range = (e, from, to, res) => {
    if (!flat.has(e)) return range(e, from, to, res);
    const step = res === 'day' ? 86400 : 3600;
    const out = [];
    for (let t = Math.ceil(from / step) * step; t <= to; t += step) { const v = flat.get(e); out.push({ t, av: v, mn: v, mx: v }); }
    return out;
  };
  // cost days of the dryer: 14 days with 15 kWh at 30 ct (standing in for the heating tape)
  const days = Array.from({ length: 14 }, (_, i) => ({ t: NOW / 1000 - (i + 1) * 86400, kWh: 15, ct: 30 }));
  const costsWith = (n) => ({ ...costs, chartData: (key) => ({ key, points: key === `c:${ids.dryer}` ? days.slice(0, n) : [] }) });
  const zone = (zid, name, visibleTo, sp) => ({ id: zid, name, visibleTo, setpointEntityIds: [sp], windowEntityIds: [], lead: { source: 'learned', min: 45, rateKh: 1.2, n: 5, need: 5, preheatFromMs: NOW + 3600000 } });
  const zones = [zone('z-kid', '<Kid>', 'household', kid.sp), zone('z-secret', 'Office', 'admin', ids.heating)];
  const climate = { settings: () => ({ visibleTo: 'household', inputs: { outdoorTemperature: ids.outdoor }, enabled: false }), zonesView: () => zones, zoneStore: { list: () => zones } };
  const day = (d, min, max) => ({ date: d, min, max, precip: 0 });
  let fetches = 0;
  const forecast = { status: () => ({ hasData: true, provider: 'wunderground' }), daily: () => [day('2026-12-04', 0, 10), day('2026-12-05', 14, 18), day('2026-12-06', -5, 5), day('2026-12-07', 0, 0)], hourly: () => null, refresh: () => { fetches++; } };
  const deps = { db, registry, recorder, energy, costs: costsWith(14), climate, forecast, now: () => NOW };
  const view = createClimateView(deps);

  // heat sources: validation, all or nothing
  const save = (heatSources) => view.saveSettings({ climate: { heatSources } });
  for (const [bad, re] of [[[{ entityId: kid.temp, kind: 'other' }], /not a power or switch/], [[{ entityId: 'nope', kind: 'other' }], /not a power/],
    [[{ entityId: ids.dryer, kind: 'boiler' }], /kind/], [[{ entityId: ids.dryer, kind: 'electric', onW: -1 }], /onW/], [[{ entityId: ids.dryer, kind: 'electric', x: 1 }], /must be/],
    [[{ entityId: ids.dryer, kind: 'electric' }, { entityId: ids.dryer, kind: 'other' }], /duplicate/]]) assert.throws(() => save(bad), re);
  assert.throws(() => view.saveSettings({ climate: { heatSources: [], other: 1 } }), /body must be/);
  assert.deepStrictEqual(view.settings().climate.heatSources, []);
  assert.deepStrictEqual([view.data().efficiency.state, view.data().sources], ['noSources', []]);
  assert.deepStrictEqual(save([{ entityId: ids.dryer, kind: 'electric' }]).climate.heatSources, [{ entityId: ids.dryer, kind: 'electric', onW: 20 }]);

  let d = view.data();
  const k = d.rooms.find((r) => r.key === 'z-kid');
  assert.deepStrictEqual([k.current, k.target, k.valvePct, k.window, k.status], [19, 22, 95, 'closed', 'heating']);
  assert.ok(d.rooms.some((r) => r.name === 'Bare' && r.current === null && r.valvePct === null), 'a group without zone is listed, nothing invented');
  assert.deepStrictEqual(d.warnings.map((w) => [w.type, w.room]), [['valve', '<Kid>'], ['target', '<Kid>']]);
  flat.set(kid.temp, 21.5);
  registry.sync('hm', extractEntities({ ...STATE, groups: { ...STATE.groups, H: { ...STATE.groups.H, actualTemperature: 21.5, valvePosition: 0.4 } } }));
  assert.deepStrictEqual(view.data().warnings, [], 'half a kelvin below and a half open valve: no warning');
  registry.sync('hm', items);
  flat.set(kid.temp, 19);
  assert.deepStrictEqual([d.sources[0].kind, d.sources[0].w, d.sources[0].on, d.sources[0].counted, 'key' in d.sources[0]], ['electric', 1200, true, true, false]);
  assert.strictEqual(d.efficiency.state, 'ok');
  assert.ok(Math.abs(d.efficiency.value - 1) < 1e-9, '15 kWh on 15 degree days');
  assert.deepStrictEqual(d.forecast.days.map((x) => [x.date, x.hdd, Math.round(x.kWh)]), [['2026-12-04', 15, 15], ['2026-12-05', 0, 0], ['2026-12-06', 20, 20], ['2026-12-07', 20, 20]], 'every day the forecast has (up to seven)');
  assert.ok(d.forecast.days[0].eur > 0);
  assert.deepStrictEqual(d.lead.map((l) => [l.name, l.min]), [['<Kid>', 45], ['Office', 45]]);
  const few = createClimateView({ ...deps, costs: costsWith(9) }).data();
  assert.deepStrictEqual([few.efficiency.state, few.efficiency.days, few.forecast.days[0].kWh], ['tooFew', 9, null]);
  const noEur = view.data({ money: false });
  assert.deepStrictEqual([noEur.forecast.days[0].eur, noEur.sources[0].today && noEur.sources[0].today.eur, noEur.sources[0].month && noEur.sources[0].month.eur], [null, null, null]);
  const chart = view.charts('24h', 'z-kid');
  assert.deepStrictEqual(chart.series.map((s) => [s.key, s.axis]), [['actual', 'left'], ['target', 'left'], ['outdoor', 'left'], ['heating', 'band']]);
  assert.ok(chart.series[3].points.every((p) => p.av === 1));
  assert.strictEqual(view.charts('24h', 'z-secret', [zones[0]]).room.key, 'z-kid', 'a room outside the allowed list is never drawn');

  // Wunderground without today's high: the day stays, without a figure
  const wuDays = [day('2026-12-04', 0, null), day('2026-12-05', 0, 10), day('2026-12-06', 0, 10), day('2026-12-07', 0, 10), day('2026-12-08', 0, 10)];
  const noHigh = { ...deps, forecast: { ...forecast, daily: () => wuDays } };
  assert.deepStrictEqual(createClimateView(noHigh).data().forecast.days.map((x) => x.hdd), [null, 15, 15, 15, 15]);
  let wuPage;
  await createDashboardRoutes(noHigh)({ method: 'GET' }, { writeHead() {}, end(t) { wuPage = t; } }, { url: '/dashboards/climate', rawBody: '', json() {} });
  const wuCards = wuPage.split('id="d-cforecast"')[1].split('</section>')[0];
  assert.strictEqual((wuCards.match(/class="dday[ "]/g) || []).length, 5);
  assert.ok(!/NaN|null/.test(wuCards));

  // ---- admin routes
  i18n.init(db);
  const routes = createDashboardRoutes(deps);
  const call = async (method, url, body) => {
    let out; let html;
    const handled = await routes({ method }, { writeHead() {}, end(t) { html = t; } }, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: body === undefined ? '' : JSON.stringify(body), json: (o, status = 200) => { out = { status, o }; } });
    return { handled, out, html };
  };
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const p = (await call('GET', '/dashboards/climate?room=z-kid&range=7d')).html;
    for (const part of ['id="d-climate"', 'id="d-crooms"', '<svg class="chart"', 'id="d-csources"', 'id="d-cforecast"', 'id="d-clead"', 'id="d-hsave"', '<meter ', 'src="/static/dashboards.mjs"']) assert.ok(p.includes(part), `${lang}: ${part}`);
    assert.ok(p.includes('&lt;Kid&gt;') && !p.includes('<Kid>') && !/dboard\.|<script(?![^>]*\bsrc=)/.test(p.replace(/data-help="dboard\.[a-z]+"|data-help-id="dboard\.[a-z]+"|help[a-z-]*="dboard\.[a-z]+"/g, '')), `${lang}: escaped, translated`);
    assert.ok(p.includes(i18n.t(lang, 'dboard.c.eff.cop')));
  }
  i18n.setHousehold('de');
  assert.strictEqual((await call('GET', '/api/v1/dashboards/climate/live')).out.o.rooms.length, d.rooms.length);
  assert.strictEqual((await call('PUT', '/api/v1/dashboards/settings', { climate: { heatSources: [{ entityId: kid.sp, kind: 'other' }] } })).out.status, 400);
  assert.strictEqual((await call('GET', '/api/v1/dashboards/settings')).out.o.climate.heatSources.length, 1);
  assert.strictEqual((await call('POST', '/api/v1/dashboards/climate/live')).handled, false);
  let page;
  const bare = fixture();
  bare.registry.sync('hm', [], { full: true });
  await createDashboardRoutes({ ...bare, now: () => NOW })({ method: 'GET' }, { writeHead() {}, end(t) { page = t; } }, { url: '/dashboards/climate', rawBody: '', json() {} });
  assert.ok(page.includes('id="d-cnone"') && page.includes('href="/climate"'), 'no rooms: next step');
  assert.ok((await call('GET', '/api/v1/dashboards/climate/recording')).out.o.items.some((i) => i.entityId === kid.temp && i.retention === 'long'), 'the room temperature can be recorded');

  // ---- user port
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const userDeps = { dashboards: createEnergyView({ energy, costs, registry, recorder, now: () => NOW }), climateView: view, climate: { ...climate, calendar: { timeZone: () => 'Europe/Berlin' } }, users, panels, registry, variables, ruleStore, arbiter, runtime: {}, bus, energy, costs, log: () => {} };
  const cookie = (u, scopes) => ({ Cookie: `ac_user=${users.createToken(u.id, { kind: 'session', scopes }).token}` });
  const A = cookie(anna, ['read', 'control', 'view', 'account']);
  const G = cookie(gast, ['read', 'control']);
  const server = createUserServer(userDeps);
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const request = (method, p, headers = {}) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Content-Length': 2 }), ...headers } }, (res) => {
      let t = ''; res.on('data', (x) => { t += x; });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    q.on('error', reject); q.end(method === 'GET' ? undefined : '{}');
  });
  const API = '/api/v1/app/dash/climate';
  const noIds = (text, what) => { for (const x of [...Object.values(ids), ...Object.values(kid), 'z-secret', 'Office']) assert.ok(!text.includes(x), `${what}: ${x}`); };
  assert.strictEqual((await request('GET', API)).status, 401);
  let r = await request('GET', API, A);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(JSON.parse(r.text).rooms.map((x) => x.key), ['z-kid'], 'only the zones this user sees; no group without zone');
  noIds(r.text, 'data');
  r = await request('GET', '/dashboard?tab=climate&room=z-secret', A);
  assert.ok(r.status === 200 && r.text.includes('id="d-climate"') && r.text.includes('data-readonly="1"'));
  assert.ok(r.text.includes('id="d-back" href="/#/climate"'));
  assert.ok(!/ style="|<style|<script(?![^>]*\bsrc=)|d-hsave|d-recopen|<select|href="\/(recording|climate|energy-costs|tariffs|forecast|dashboards)|href="#d-/.test(r.text), 'nothing the CSP blocks, no write control, no admin link');
  noIds(r.text, 'page');
  assert.ok(JSON.parse((await request('GET', '/api/v1/app/model', A)).text).dashboard);
  // DENY: guests (also with energy visible to everyone), writes, proxies
  assert.strictEqual((await request('GET', API, G)).status, 403);
  assert.strictEqual((await request('GET', '/dashboard?tab=climate', G)).status, 403);
  assert.strictEqual((await request('GET', '/dashboard', G)).status, 403, 'no tab at all');
  assert.ok(!('dashboard' in JSON.parse((await request('GET', '/api/v1/app/model', G)).text)));
  for (const m of ['POST', 'PUT', 'DELETE']) assert.strictEqual((await request(m, API, A)).status, 404, m);
  assert.strictEqual((await request('PUT', '/api/v1/dashboards/settings', A)).status, 404);
  assert.strictEqual((await request('GET', API, { ...A, 'x-forwarded-for': '203.0.113.7' })).status, 404);
  assert.ok(!('dashboard' in JSON.parse((await request('GET', '/api/v1/app/model', { ...A, 'x-forwarded-for': '203.0.113.7' })).text)), 'no link where the page is not served');
  // members without the Energy screen: the first allowed tab instead of a refusal, no heat sources
  energy.save({ ...energy.settings(), visibleTo: 'admins' });
  r = await request('GET', '/dashboard', A);
  assert.ok(r.status === 200 && r.text.includes('id="d-climate"') && !r.text.includes('tab=energy') && !r.text.includes('id="d-csources"') && !r.text.includes('Dryer'));
  assert.strictEqual(JSON.parse((await request('GET', API, A)).text).sources, null);
  assert.strictEqual((await request('GET', '/dashboard?tab=energy', A)).status, 403);
  assert.ok(JSON.parse((await request('GET', '/api/v1/app/model', A)).text).dashboard);
  // costs hidden from members: no euro
  energy.save({ ...energy.settings(), visibleTo: 'household' });
  costs.saveSettings({ visibleTo: 'admins' });
  const hidden = JSON.parse((await request('GET', API, A)).text);
  assert.ok(hidden.sources.length === 1 && hidden.forecast.days.every((x) => x.eur === null));
  assert.ok(!(await request('GET', '/dashboard?tab=climate', A)).text.includes('€'));
  server.closeAllConnections(); server.close();

  const idx = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.strictEqual((idx.match(/climateView:/g) || []).length, 1);
  assert.ok(!/createUserServer\(\{ external[^}]*climateView/.test(idx));
  assert.strictEqual(fetches, 0);
  console.log('dashboards-climate-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
