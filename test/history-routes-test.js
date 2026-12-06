'use strict';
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
const i18n = require('../lib/core/i18n');
const ds = require('../lib/history/downsample');

const T0 = Date.UTC(2026, 10, 21, 10, 0, 0);
const clock = { t: T0 };
const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus, now: () => clock.t });
const it = (deviceId, o) => ({ deviceId, channelIndex: 0, field: 'v', capability: 'power', name: deviceId, unit: 'W', value: 100, attrs: {}, available: true, ...o });
registry.sync('hm', [it('P1', { name: '<i>Plug</i>' }), it('E1', { capability: 'energy', unit: 'Wh', value: 5 }), it('T1', { capability: 'text', value: 'x', unit: '' }),
  it('P2', { name: 'Grid' }), it('E2', { capability: 'energy', unit: 'kWh', value: 1 }), it('S1', { capability: 'soc', unit: '%', value: 80 }), it('N1', { capability: 'temperature', unit: '°C', value: 20 })]);
registry.sync('reports', [it('R0', {})]);
const id = (d) => registry.list().find((e) => e.deviceId === d).id;
const [pid, eid, tid, rid] = ['P1', 'E1', 'T1', 'R0'].map(id);

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-hr-'));
const rec = new Recorder({ db, bus, registry, file: path.join(dir, 'timeseries.db'), now: () => clock.t, flushMs: 1e9 });
rec.start();
const aggregates = new Aggregates({ db, registry, recorder: rec, publish: (i, o) => registry.sync('reports', i, o), now: () => clock.t });
const energy = createEnergy({ db, recorder: rec, registry, now: () => clock.t });
const route = createHistoryRoutes({ recorder: rec, aggregates, registry, db, energy, now: () => clock.t });

async function call(method, url, body) {
  let out; let html;
  const res = { writeHead() {}, end(t) { html = t; } };
  const json = (o, status = 200) => { out = { status, o }; };
  const [u, q = ''] = url.split('?');
  const handled = await route({ method }, res, { url: u, params: new URLSearchParams(q), rawBody: body === undefined ? '' : JSON.stringify(body), json });
  return { handled, out, html };
}

(async () => {
  // recording CRUD
  let r = await call('POST', '/api/v1/recording', { entityId: pid });
  assert.strictEqual(r.out.status, 201, JSON.stringify(r.out));
  assert.strictEqual((await call('POST', '/api/v1/recording', { entityId: eid, mode: 'interval', intervalS: 30 })).out.status, 201);
  assert.strictEqual((await call('POST', '/api/v1/recording', { entityId: tid })).out.status, 400, 'text value');
  assert.strictEqual((await call('POST', '/api/v1/recording', { entityId: rid })).out.status, 400, 'reports connector');
  assert.strictEqual((await call('POST', '/api/v1/recording', { entityId: 'nope' })).out.status, 400);
  assert.strictEqual((await call('POST', '/api/v1/recording', { entityId: pid, mode: 'bogus' })).out.status, 400);
  r = await call('GET', '/api/v1/recording');
  const row = r.out.o.find((x) => x.entityId === pid);
  assert.ok(row.recorded && row.mode === 'on-change');
  assert.ok(!r.out.o.some((x) => x.entityId === tid || x.entityId === rid), 'only numeric non-reports entities');
  r = await call('PUT', `/api/v1/recording/${encodeURIComponent(pid)}`, { entityId: pid, mode: 'interval', intervalS: 20, retention: 'lean' });
  assert.strictEqual(r.out.status, 200);
  assert.strictEqual(rec.get(pid).intervalS, 20);
  assert.strictEqual((await call('PUT', '/api/v1/recording/nope', { entityId: pid })).out.status, 404);

  // energy settings: capability checks, then auto-recording of what was chosen
  const [p2, e2, s1, n1] = ['P2', 'E2', 'S1', 'N1'].map(id);
  const ES = '/api/v1/settings/energy';
  r = await call('GET', ES);
  assert.deepStrictEqual([r.out.o.pvPower, r.out.o.visibleTo], [null, 'household']);
  assert.strictEqual((await call('PUT', ES, { pvPower: e2 })).out.status, 400, 'energy entity as power');
  assert.strictEqual((await call('PUT', ES, { pvEnergy: p2 })).out.status, 400, 'power entity as counter');
  assert.strictEqual((await call('PUT', ES, { batterySoc: tid })).out.status, 400, 'non-numeric soc');
  assert.strictEqual((await call('PUT', ES, { pvPower: 'nope' })).out.status, 400);
  assert.strictEqual((await call('PUT', ES, { visibleTo: 'nobody' })).out.status, 400);
  assert.strictEqual(rec.get(p2), null, 'a rejected save records nothing');
  assert.strictEqual(r.out.o.pvPower, null);
  r = await call('PUT', ES, { gridPower: p2, pvEnergy: e2, batterySoc: s1, homePower: pid });
  assert.strictEqual(r.out.status, 200, JSON.stringify(r.out));
  assert.strictEqual(r.out.o.gridPower, p2);
  assert.strictEqual(r.out.o.visibleTo, 'household');
  assert.deepStrictEqual([rec.get(p2).mode, rec.get(p2).intervalS, rec.get(p2).retention], ['interval', 60, 'long']);
  assert.deepStrictEqual([rec.get(e2).mode, rec.get(e2).retention], ['on-change', 'long']);
  assert.strictEqual(rec.get(s1), null, 'soc is not auto-recorded');
  assert.strictEqual(rec.get(pid).retention, 'lean', 'already recorded entities are left alone');
  assert.strictEqual((await call('PUT', ES, { batterySoc: n1 })).out.status, 200, 'any numeric entity as soc');
  assert.ok((await call('GET', '/recording')).html.includes('id="e-gridPower"'));

  // history data: 3 h of 10 min samples + a 60 d old hour
  const nowSec = Math.floor(T0 / 1000);
  for (let i = 0; i < 18; i++) rec.buffer.add(pid, nowSec - 3 * 3600 + i * 600, 100 + i);
  rec.buffer.add(pid, nowSec - 60 * 86400, 7);
  for (let i = 0; i < 6; i++) rec.buffer.add(eid, nowSec - 5 * 3600 + i * 3600, 1000 + 10 * i);
  rec.flush('t');
  const q = (path, from, to, extra = '') => call('GET', `${path}?from=${from}&to=${to}${extra}`);
  const P = `/api/v1/history/${encodeURIComponent(pid)}`;
  r = await q(P, T0 - 3 * 3600e3, T0);
  assert.strictEqual(r.out.status, 200);
  assert.strictEqual(r.out.o.resolution, 'raw');
  assert.strictEqual(r.out.o.points.length, 18);
  assert.deepStrictEqual(Object.keys(r.out.o.points[0]), ['t', 'mn', 'av', 'mx']);
  r = await q(P, T0 - 3 * 86400e3, T0);
  assert.strictEqual(r.out.o.resolution, 'hour');
  r = await q(P, T0 - 60 * 86400e3, T0);
  assert.strictEqual(r.out.o.resolution, 'day');
  r = await q(P, T0 - 3 * 86400e3, T0, '&resolution=raw');
  assert.strictEqual(r.out.o.resolution, 'raw');
  assert.strictEqual((await call('GET', P)).out.status, 200, 'default last 24 h');

  r = await q(`${P}/aggregate`, T0 - 3 * 3600e3, T0, '&stat=max');
  assert.deepStrictEqual([r.out.status, r.out.o.stat, r.out.o.value, r.out.o.unit], [200, 'max', 117, 'W']);
  assert.strictEqual((await q(`${P}/aggregate`, T0 - 3600e3, T0, '&stat=integral')).out.o.unit, 'Wh');
  assert.strictEqual((await q(`${P}/aggregate`, T0 - 3600e3, T0, '&stat=sum')).out.status, 400);

  // errors
  assert.strictEqual((await q('/api/v1/history/unknown', T0 - 3600e3, T0)).out.status, 404);
  assert.strictEqual((await q(P, 'x', T0)).out.status, 400);
  assert.strictEqual((await q(P, T0, T0 - 1)).out.status, 400);
  assert.strictEqual((await q(P, T0 - 11 * 366 * 86400e3, T0)).out.status, 400, '> 10 years');
  assert.strictEqual((await q(P, T0 - 3600e3, T0, '&resolution=week')).out.status, 400);
  r = await call('GET', '/api/v1/history/series');
  assert.ok(r.out.o.some((s) => s.entityId === pid && s.recorded));

  // recorder endpoints
  assert.strictEqual((await call('GET', '/api/v1/recorder/status')).out.o.state, 'ok');
  assert.strictEqual((await call('POST', '/api/v1/recorder/maintenance', { action: 'nuke' })).out.status, 400);
  assert.strictEqual((await call('POST', '/api/v1/recorder/maintenance', { action: 'run' })).out.status, 200);

  // aggregates crud
  r = await call('POST', '/api/v1/aggregates', { name: 'Peak', sourceEntityId: pid, stat: 'max', windowH: 6 });
  assert.strictEqual(r.out.status, 201, JSON.stringify(r.out));
  const aid = r.out.o.id;
  assert.strictEqual((await call('POST', '/api/v1/aggregates', { name: 'x', sourceEntityId: rid, stat: 'max' })).out.status, 400);
  assert.strictEqual((await call('GET', '/api/v1/aggregates')).out.o.length, 1);

  // pages
  r = await call('GET', '/recording');
  assert.ok(r.html.includes('&lt;i&gt;Plug'), 'page escapes names');
  assert.ok(!r.html.includes('<i>Plug'));
  assert.ok(r.html.includes('Peak'), 'aggregate name is user data and is shown as typed in every language');
  // German is the default; every retention preset shows its plain description (numbers pinned to the real RETENTION table)
  assert.ok(r.html.includes('lang="de"') && r.html.includes(i18n.t('de', 'retention.standard.desc')));
  assert.deepStrictEqual([ds.RETENTION.standard.rawDays, ds.RETENTION.standard.hourDays, ds.RETENTION.standard.dayDays], [7, 90, null]);
  assert.ok(i18n.t('de', 'retention.standard.desc').startsWith('Rohdaten 7 Tage, stündlich 90 Tage, täglich unbegrenzt'));
  for (const k of Object.keys(ds.RETENTION)) { assert.ok(r.html.includes(i18n.t('de', `retention.${k}.desc`)), k); assert.ok(!r.html.includes(`>${k}</option>`), 'no raw preset keys'); }
  assert.ok(r.html.includes(i18n.t('de', 'recording.align.today')) && r.html.includes(i18n.t('de', 'recording.stat.avg')));
  assert.ok(r.html.includes('class="ac-adv"') && r.html.includes(i18n.t('de', 'recording.reset')) && r.html.includes('data-action="flush"'), 'destructive buttons folded, flush kept');
  r = await call('GET', `/history?entity=${encodeURIComponent(pid)}&range=7d`);
  assert.ok(r.html.includes('<svg'));
  assert.ok(r.html.includes(i18n.t('de', 'history.legendLine')) && r.html.includes('Linie = Mittelwert, Fläche = Minimum bis Maximum, Lücke = keine Daten'), 'chart legend');
  i18n.setHousehold('en');
  try {
    r = await call('GET', `/history?entity=${encodeURIComponent(pid)}&range=7d`);
    assert.ok(r.html.includes('lang="en"') && r.html.includes(i18n.t('en', 'history.legendLine')) && !r.html.includes(i18n.t('de', 'history.legendLine')));
    r = await call('GET', '/recording');
    assert.ok(r.html.includes(i18n.t('en', 'retention.standard.desc')) && r.html.includes('Peak'), 'English render');
  } finally { i18n.setHousehold('de'); }
  assert.ok(!r.html.includes('<i>Plug'));
  assert.ok((await call('GET', `/history?entity=${encodeURIComponent(eid)}&range=30d`)).html.includes('<svg'));

  // stop recording / delete history
  assert.strictEqual((await call('DELETE', `/api/v1/recording/${encodeURIComponent(pid)}`)).out.o.deleted, true);
  assert.strictEqual((await call('DELETE', `${P}`)).out.o.deleted, true);
  assert.strictEqual((await q(P, T0 - 3600e3, T0)).out.status, 404);
  assert.strictEqual((await call('DELETE', `/api/v1/aggregates/${aid}`)).out.o.deleted, true);

  // recorder not usable -> 503
  rec.stateName = 'failed';
  assert.strictEqual((await q(`/api/v1/history/${encodeURIComponent(eid)}`, T0 - 3600e3, T0)).out.status, 503);
  rec.stateName = 'ok';
  rec.stop();
  console.log('history-routes-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
