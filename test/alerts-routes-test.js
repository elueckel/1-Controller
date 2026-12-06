'use strict';
// Alerts centre: API routes, the Home card (no alert rows or device names in the server HTML), the status chip and the browser module.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Alerts } = require('../lib/core/alerts');
const { createAlertsRoutes } = require('../lib/web/alertsRoutes');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { attention } = require('../lib/web/adminHealth');
const i18n = require('../lib/core/i18n');

const NAME = 'Zebra-Sensor-4711';
const J = { 'Content-Type': 'application/json' };

(async () => {
  i18n.setHousehold('en');
  const mk = () => {
    const db = openDb(':memory:');
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus });
    const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
    // fake registry for the alerts only: one battery entity with a recognisable name
    const ents = [{ id: 'e1', connector: 'hm', deviceId: 'd1', present: true, name: NAME, alias: null, room: 'Bad', capability: 'battery' }];
    const alerts = new Alerts({ db, registry: { list: () => ents, get: (id) => ents.find((e) => e.id === id), getState: () => ({ value: true, attrs: {}, available: true }) }, arbiter, bus, getStatus: () => ({}), setting: () => getSetting(db, 'alerts', {}) });
    alerts.tick();
    const server = createAdminServer({ registry, bus, getStatus: () => ({ entities: 0 }), arbiter, auth: createAuth({ db }), captureFile: null, alerts, routes: [createAlertsRoutes({ alerts, db })] });
    return { db, alerts, server };
  };
  const call = (server, method, p, body, headers = J) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d, json: () => JSON.parse(d) }));
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
  });

  const { db, alerts, server } = mk();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  // list
  let r = await call(server, 'GET', '/api/v1/alerts');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.json().alerts.length, 1);
  const key = r.json().alerts[0].key;
  assert.strictEqual(r.json().alerts[0].name, NAME);

  // Home: card and module script, but no alert row and no device name in the server HTML
  const home = (await call(server, 'GET', '/')).body;
  assert.ok(home.includes('id="alerts"') && home.includes('src="/static/alerts.mjs"'));
  assert.ok(!home.includes(NAME) && !home.includes(key), 'device names / alert keys stay out of the server HTML');

  // snooze: bad hours -> 400, unknown key -> 404, good -> hidden (and listed with all=1)
  assert.strictEqual((await call(server, 'POST', '/api/v1/alerts/snooze', { key, hours: 5 })).status, 400);
  assert.strictEqual((await call(server, 'POST', '/api/v1/alerts/snooze', { key: 'nope', hours: 1 })).status, 404);
  assert.strictEqual((await call(server, 'POST', '/api/v1/alerts/ack', { key: 'nope' })).status, 404);
  assert.strictEqual((await call(server, 'POST', '/api/v1/alerts/ack', {})).status, 400);
  assert.strictEqual((await call(server, 'POST', '/api/v1/alerts/snooze', { key, hours: 24 })).status, 200);
  assert.strictEqual((await call(server, 'GET', '/api/v1/alerts')).json().alerts.length, 0);
  assert.strictEqual((await call(server, 'GET', '/api/v1/alerts?all=1')).json().alerts[0].hidden, 'snoozed');
  assert.strictEqual((await call(server, 'POST', '/api/v1/alerts/ack', { key })).status, 200);
  assert.strictEqual((await call(server, 'GET', '/api/v1/alerts?all=1')).json().alerts[0].hidden, 'acked');

  // settings: defaults, a valid PUT, validation
  assert.strictEqual((await call(server, 'GET', '/api/v1/settings/alerts')).json().unreachableMin, 15);
  r = await call(server, 'PUT', '/api/v1/settings/alerts', { windowMin: 20, enabled: false });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([getSetting(db, 'alerts', {}).windowMin, getSetting(db, 'alerts', {}).enabled, getSetting(db, 'alerts', {}).hcuOfflineMin], [20, false, 5]);
  for (const bad of [{ enabled: 'yes' }, { unreachableMin: 0 }, { windowMin: 1441 }, { hcuOfflineMin: 1.5 }, { overrideHours: 721 }, { nonsense: 1 }, [1]]) {
    assert.strictEqual((await call(server, 'PUT', '/api/v1/settings/alerts', bad)).status, 400, JSON.stringify(bad));
  }
  assert.strictEqual(getSetting(db, 'alerts', {}).windowMin, 20); // refused values changed nothing
  assert.strictEqual((await call(server, 'PUT', '/api/v1/settings/alerts', '{oops')).status, 400);

  // window ignore / quiet hours: valid, shape-checked deny cases, names read-only
  r = await call(server, 'PUT', '/api/v1/settings/alerts', { windowIgnore: ['e1', 'e1'], windowQuiet: { from: '22:00', to: '07:00' } });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(getSetting(db, 'alerts', {}).windowIgnore, ['e1']);
  r = await call(server, 'GET', '/api/v1/settings/alerts');
  assert.deepStrictEqual(r.json().windowIgnoreNames, [{ id: 'e1', name: NAME, room: 'Bad' }]);
  const before = JSON.stringify(getSetting(db, 'alerts', {}));
  for (const bad of [{ windowIgnore: 'x' }, { windowIgnore: [1] }, { windowIgnore: Array.from({ length: 101 }, (_, i) => `i${i}`) }, { windowIgnore: [''] }, { windowQuiet: { from: '25:00', to: '07:00' } }, { windowQuiet: { from: '22:00', to: '22:00' } }, { windowQuiet: { from: '22:00', to: '07:00', x: 1 } }, { windowQuiet: 'x' }, { windowIgnoreNames: [] }]) {
    assert.strictEqual((await call(server, 'PUT', '/api/v1/settings/alerts', bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }
  assert.strictEqual(JSON.stringify(getSetting(db, 'alerts', {})), before, 'refused values changed nothing');
  assert.strictEqual((await call(server, 'PUT', '/api/v1/settings/alerts', { windowQuiet: null })).status, 200);

  // non-JSON -> 415
  for (const [m, p] of [['POST', '/api/v1/alerts/ack'], ['POST', '/api/v1/alerts/snooze'], ['PUT', '/api/v1/settings/alerts']]) {
    assert.strictEqual((await call(server, m, p, 'x=1', { 'Content-Type': 'text/plain' })).status, 415, p);
  }

  // the chip: only when n > 0 (existing chip bar of n = 0 is unchanged)
  const bar = (alertsN) => attention({ passwordOn: true, lang: 'en', alerts: alertsN }).bar;
  assert.ok(!bar(0).some((c) => c.key === 'alerts') && bar(0).length === attention({ passwordOn: true, lang: 'en' }).bar.length);
  assert.deepStrictEqual(bar(1).find((c) => c.key === 'alerts'), { key: 'alerts', text: '1 alert', level: 'warn', href: '/#alerts' });
  assert.strictEqual(bar(3).find((c) => c.key === 'alerts').text, '3 alerts');
  assert.strictEqual(attention({ passwordOn: true, lang: 'de', alerts: 2 }).bar.find((c) => c.key === 'alerts').text, '2 Meldungen');
  // admin health passes the live count (all alerts are hidden now, so none): un-hide by a recurrence
  assert.ok(!(await call(server, 'GET', '/api/v1/admin/health')).json().bar.some((c) => c.key === 'alerts'));

  // browser module: served, no innerHTML, no hard-coded text
  const mod = await call(server, 'GET', '/static/alerts.mjs');
  assert.strictEqual(mod.status, 200);
  assert.ok(!/innerHTML/.test(mod.body));
  assert.ok(!/\.command\(|\.release\(/.test(mod.body));
  assert.ok(/\/api\/v1\/alerts\/ack/.test(fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/alerts.mjs'), 'utf8')));
  server.close();

  // the same db with a live alert: the chip shows on the health route
  const m2 = mk();
  await new Promise((rs) => m2.server.listen(0, '127.0.0.1', rs));
  assert.strictEqual((await call(m2.server, 'GET', '/api/v1/admin/health')).json().bar.find((c) => c.key === 'alerts').text, '1 alert');
  m2.server.close();

  // password on, no session -> 401 on every route
  const m3 = mk();
  await new Promise((rs) => m3.server.listen(0, '127.0.0.1', rs));
  await call(m3.server, 'POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await call(m3.server, 'POST', '/api/v1/auth/confirm', {});
  for (const [m, p, b] of [['GET', '/api/v1/alerts'], ['GET', '/api/v1/alerts?all=1'], ['POST', '/api/v1/alerts/ack', { key: 'x' }], ['POST', '/api/v1/alerts/snooze', { key: 'x', hours: 1 }], ['GET', '/api/v1/settings/alerts'], ['PUT', '/api/v1/settings/alerts', { enabled: false }], ['PUT', '/api/v1/settings/alerts', { windowIgnore: ['x'] }]]) {
    assert.strictEqual((await call(m3.server, m, p, b)).status, 401, `${m} ${p}`);
  }
  m3.server.close();

  // an alert never commands: the core module has no command/release/send call
  const core = fs.readFileSync(path.join(__dirname, '../lib/core/alerts.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '../lib/web/alertsRoutes.js'), 'utf8');
  for (const bad of ['.command(', '.release(', 'send(']) assert.ok(!core.includes(bad), bad);
  // wiring guard: the routes and the alert count must be wired in index.js (a missed edit once left /api/v1/alerts a 404 on the live app while every unit test passed)
  const idx = fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  assert.ok(idx.includes('createAlertsRoutes({ alerts, db })'), 'index.js mounts the alerts routes');
  assert.ok(/energy,\s*alerts,\s*rawRoutes/.test(idx), 'index.js passes alerts to createAdminServer');
  console.log('alerts-routes-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
