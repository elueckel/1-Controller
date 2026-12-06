'use strict';
// "Expected offline": a device the owner knows is off raises no alert and no count, survives a restart and an HCU outage,
// and is cleared by the first reachable state. Nothing here commands a device.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Alerts } = require('../lib/core/alerts');
const { createAlertsRoutes } = require('../lib/web/alertsRoutes');
const { createHmRoutes } = require('../lib/connectors/homematic/routes');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const i18n = require('../lib/core/i18n');

const MIN = 60000;
const J = { 'Content-Type': 'application/json' };

(async () => {
  i18n.setHousehold('en');
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const hmItem = (deviceId, channelIndex, extra = {}) => ({ deviceId, channelIndex, field: 'on', capability: 'switch', name: `Dev ${deviceId}`, room: 'Bad', value: false, ...extra });
  registry.sync('hm', [hmItem('D1', 1, { available: false }), hmItem('D1', 2, { available: false }), hmItem('D2', 1)]);
  registry.sync('hue', [{ deviceId: 'H1', channelIndex: 0, field: 'on', capability: 'switch', name: 'Lamp', room: 'Bad', value: false }]);
  const ent = (deviceId, conn = 'hm') => registry.list().find((e) => e.connector === conn && e.deviceId === deviceId);
  const commands = [];
  const arbiter = { leases: () => [], command: () => commands.push('command'), release: () => commands.push('release'), history: () => [], getLease: () => null };
  let t = 1e9;
  const mkA = () => new Alerts({ db, registry, arbiter, bus, getStatus: () => ({ hm: { connected: true } }), climate: { signals: () => [], zonesView: () => [] }, panels: { tilesFor: () => [] }, now: () => t, setting: () => ({}) });
  const A = mkA();
  const kinds = () => A.list().map((a) => a.kind);

  A.tick(); t += 16 * MIN; A.tick();
  assert.deepStrictEqual(kinds(), ['unreach'], 'a two-channel device that is gone alerts after 15 minutes');
  assert.strictEqual(db.prepare('SELECT count(*) c FROM alert_state').get().c, 1);

  // refusals
  const refuse = (id, on, status) => assert.throws(() => A.setExpected(id, on), (e) => e.status === status, `${id} -> ${status}`);
  refuse('nope', true, 404);
  refuse(ent('H1', 'hue').id, true, 409);
  refuse(ent('D2').id, true, 409);
  refuse(7, true, 404);

  A.setExpected(ent('D1').id, true);
  assert.deepStrictEqual(kinds(), [], 'no alert');
  assert.deepStrictEqual(A.forRole('admin'), []);
  assert.strictEqual(db.prepare('SELECT count(*) c FROM alert_state').get().c, 0, 'the alert row is gone, the mark is kept elsewhere');
  assert.ok(A.expected().has('hm|D1'));

  // restart: a new instance on the same db keeps the mark
  const B = mkA();
  assert.ok(B.expected().has('hm|D1'));
  B.tick(); t += 20 * MIN; B.tick();
  assert.deepStrictEqual(B.list(), []);

  // HCU outage: markUnavailable keeps it
  A.start();
  registry.markUnavailable('hm');
  assert.ok(A.expected().has('hm|D1'), 'an outage does not clear the mark');
  // first reachable state clears it
  registry.sync('hm', [hmItem('D1', 1), hmItem('D1', 2, { available: false }), hmItem('D2', 1)]);
  assert.ok(!A.expected().has('hm|D1'), 'reachable again: mark removed');
  assert.ok(!mkA().expected().has('hm|D1'), 'and stored');
  A.stop();
  assert.strictEqual(bus.listenerCount('state.changed'), 0, 'stop detaches the listener');

  // routes, counters and pages
  registry.sync('hm', [hmItem('D1', 1, { available: false }), hmItem('D1', 2, { available: false }), hmItem('D2', 1)]);
  const C = mkA();
  const server = createAdminServer({ registry, bus, getStatus: () => ({ entities: 0 }), arbiter, auth: createAuth({ db }), captureFile: null, alerts: C, routes: [createAlertsRoutes({ alerts: C, db })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (method, p, body, headers = J) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d, json: () => JSON.parse(d) }));
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
  });
  const unavail = async () => (await call('GET', '/api/v1/admin/health')).body;
  assert.ok((await unavail()).includes('2 devices unavailable'), 'counted before');
  const page0 = (await call('GET', '/devices')).body;
  assert.ok(page0.includes('data-act="expect"') && page0.includes('data-expected="false"'));
  assert.strictEqual((page0.match(/data-act="expect"/g) || []).length, 1, 'one button per device');
  const hm = createHmRoutes({ db, registry, getStatus: () => ({ hm: { connected: true } }), expected: () => C.expected() });
  const hcu = async () => { let out = ''; await hm({ method: 'GET' }, { writeHead() {}, end(x) { out = x; } }, { url: '/hcu', rawBody: '', json() {} }); return out; };
  const cell = (h) => new RegExp(`${i18n.t('en', 'hcu.unreachable')}</th><td>(\\d+)`).exec(h)[1];
  assert.strictEqual(cell(await hcu()), '2');

  const post = (b, h) => call('POST', '/api/v1/alerts/expected', b, h);
  assert.strictEqual((await post({ entityId: ent('D1').id, expected: 'yes' })).status, 400);
  assert.strictEqual((await post({ expected: true })).status, 400);
  assert.strictEqual((await post('not json')).status, 400);
  assert.strictEqual((await post({ entityId: 'x'.repeat(201), expected: true })).status, 400);
  assert.strictEqual((await post({ entityId: 'nope', expected: true })).status, 404);
  assert.strictEqual((await post({ entityId: ent('H1', 'hue').id, expected: true })).status, 409);
  assert.strictEqual((await post({ entityId: ent('D2').id, expected: true })).status, 409);
  assert.strictEqual((await post('x=1', { 'Content-Type': 'text/plain' })).status, 415);
  assert.strictEqual((await post({ entityId: ent('D1').id, expected: true })).status, 200);

  const page1 = (await call('GET', '/devices')).body;
  assert.ok(page1.includes('data-expected="true"') && page1.includes('data-act="unexpect"') && !page1.includes('data-act="expect"'));
  assert.ok(page1.includes(i18n.t('en', 'devices.expected')));
  assert.strictEqual(cell(await hcu()), '0', 'the /hcu count leaves the device out');
  const home = (await call('GET', '/')).body;
  assert.ok(!(await unavail()).includes('unavailable'), 'no chip or item for the expected device');
  assert.ok(home.includes(i18n.t('en', 'dash.allReachable')), 'Home tile');
  assert.strictEqual((await post({ entityId: ent('D1').id, expected: false })).status, 200);
  assert.ok(!C.expected().has('hm|D1'));
  server.close();

  // password on, no session
  const dbp = openDb(':memory:');
  const reg2 = new Registry({ db: dbp, bus: new EventEmitter() });
  const A2 = new Alerts({ db: dbp, registry: reg2, arbiter, getStatus: () => ({}), now: () => t });
  const s2 = createAdminServer({ registry: reg2, bus: new EventEmitter(), getStatus: () => ({}), arbiter, auth: createAuth({ db: dbp }), captureFile: null, alerts: A2, routes: [createAlertsRoutes({ alerts: A2, db: dbp })] });
  await new Promise((r) => s2.listen(0, '127.0.0.1', r));
  const c2 = (m, p, b) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: s2.address().port, method: m, path: p, headers: J }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.end(b === undefined ? undefined : JSON.stringify(b));
  });
  await c2('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await c2('POST', '/api/v1/auth/confirm', {});
  assert.strictEqual(await c2('POST', '/api/v1/alerts/expected', { entityId: 'x', expected: true }), 401);
  s2.close();

  assert.deepStrictEqual(commands, [], 'no command and no release reached the arbiter');
  console.log('alerts-expected-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
