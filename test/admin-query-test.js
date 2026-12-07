'use strict';
// Query strings must reach the routes through the real admin server: it splits the url and hands the query over as params.
// Calling a route directly with "path?query" hid that three modules never saw their query.
const assert = require('node:assert');
const http = require('node:http');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { Arbiter } = require('../lib/core/arbiter');
const { createDashboardRoutes } = require('../lib/dashboards/routes');
const { createCostsRoutes } = require('../lib/history/costsRoutes');
const { createMailReportsRoutes } = require('../lib/web/mailReportsRoutes');
const i18n = require('../lib/core/i18n');
const { NOW, fixture } = require('./fixtures/dashboards');

(async () => {
  const f = fixture();
  const { db, registry, bus, costs } = f;
  i18n.init(db);
  // a second room, so that choosing one is visible
  registry.sync('hm', [{ deviceId: 'G2', channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name: 'Office heating', roomId: 'r2', room: 'Office', unit: '°C', value: 20 }]);
  const second = registry.idFor('hm', 'G2', 0, 'setPointTemperature');
  const built = [];
  const mailReports = { build: (kind) => { built.push(kind); return { subject: `s ${kind}`, text: 't' }; } };
  const auth = createAuth({ db });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({}) });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null,
    routes: [createDashboardRoutes({ ...f, now: () => NOW }), createCostsRoutes({ costs }), createMailReportsRoutes({ mailReports })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, path, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: body ? { 'Content-Type': 'application/json' } : {} }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const get = (path) => req('GET', path);

  assert.strictEqual(JSON.parse((await get('/api/v1/dashboards/energy/live?range=month')).body).range, 'month');
  assert.match((await get('/dashboards/energy?range=7d')).body, /href="\/dashboards\/energy\?range=7d" class="on"/);
  assert.ok((await get('/dashboards/weather?range=7d')).body.includes(i18n.t('de', 'dboard.w.history7')));
  const climate = (await get(`/dashboards/climate?room=${encodeURIComponent(second)}`)).body;
  assert.match(climate, /aria-current="true">Office</);
  assert.ok(!/aria-current="true">Bad</.test(climate));
  assert.strictEqual((await get('/api/v1/costs/report?from=2026-12-04&to=2026-12-04')).status, 200);
  assert.strictEqual((await get('/api/v1/mail-reports/preview?kind=daily')).status, 200);
  assert.deepStrictEqual(built, ['daily']);

  // deny: a bad value, and no session once the password is on
  assert.strictEqual((await get('/api/v1/mail-reports/preview?kind=x')).status, 400);
  await req('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', '{}');
  assert.strictEqual((await get('/api/v1/dashboards/energy/live?range=month')).status, 401);

  server.close();
  console.log('admin-query-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
