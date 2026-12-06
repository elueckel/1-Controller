'use strict';
// Hue devices can be marked "expected offline"; long manual holds are info and never count in the status chip.
// Nothing here commands a device.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Alerts } = require('../lib/core/alerts');
const { createAlertsRoutes } = require('../lib/web/alertsRoutes');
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
  const item = (deviceId, extra = {}) => ({ deviceId, channelIndex: 0, field: 'on', capability: 'switch', name: `Lamp ${deviceId}`, room: 'Bad', value: false, ...extra });
  registry.sync('hue', [item('L1', { available: false }), item('L2')]);
  const ent = (deviceId, conn = 'hue') => registry.list().find((e) => e.connector === conn && e.deviceId === deviceId);
  const commands = [];
  let leases = [];
  const arbiter = { leases: () => leases, command: () => commands.push('command'), release: () => commands.push('release'), history: () => [], getLease: () => null };
  let t = 1e9;
  const mkA = () => new Alerts({ db, registry, arbiter, bus, getStatus: () => ({ hm: { connected: true } }), climate: { signals: () => [], zonesView: () => [] }, panels: { tilesFor: () => [] }, now: () => t, setting: () => ({}) });
  const A = mkA();

  const server = createAdminServer({ registry, bus, getStatus: () => ({ entities: 0 }), arbiter, auth: createAuth({ db }), captureFile: null, alerts: A, routes: [createAlertsRoutes({ alerts: A, db })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (method, p, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: J }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const health = async () => (await call('GET', '/api/v1/admin/health')).body;
  const count = (s, re) => (s.match(re) || []).length;

  // (1) unreachable Hue lamp is counted and offers one button
  assert.ok((await health()).includes('unavailable'), 'counted');
  assert.strictEqual(count((await call('GET', '/devices')).body, /data-act="expect"/g), 1);

  // (2) mark it
  A.setExpected(ent('L1').id, true);
  assert.ok(A.expected().has('hue|L1'));
  assert.ok(!(await health()).includes('unavailable'), 'no longer counted');
  const page = (await call('GET', '/devices')).body;
  assert.ok(page.includes('data-act="unexpect"') && page.includes('data-expected="true"'));
  registry.sync('ecowitt', [item('E1', { available: false })]);
  const refuse = (id, status) => assert.throws(() => A.setExpected(id, true), (e) => e.status === status);
  refuse(ent('L2').id, 409);
  refuse(ent('E1', 'ecowitt').id, 400);
  refuse('nope', 404);
  assert.strictEqual((await call('POST', '/api/v1/alerts/expected', { entityId: ent('E1', 'ecowitt').id, expected: true })).status, 400);
  assert.strictEqual((await call('POST', '/api/v1/alerts/expected', { entityId: ent('L2').id, expected: true })).status, 409);
  assert.strictEqual((await call('POST', '/api/v1/alerts/expected', { entityId: 'nope', expected: true })).status, 404);

  // (3) bridge outage keeps the mark, a reachable state ends it (also on a new instance)
  A.start();
  registry.markUnavailable('hue');
  assert.ok(A.expected().has('hue|L1'), 'outage keeps the mark');
  registry.sync('hue', [item('L1'), item('L2')]);
  assert.ok(!A.expected().has('hue|L1'));
  assert.ok(!mkA().expected().has('hue|L1'));
  A.stop();

  // (4) no unreachable alert for Hue
  registry.sync('hue', [item('L1', { available: false }), item('L2')]);
  A.tick(); t += 30 * MIN; A.tick();
  assert.ok(!A.list().some((a) => a.kind === 'unreach'), 'Hue raises no unreach alert');

  // (5) holds are info and do not count
  const before = JSON.parse(await health());
  assert.ok(!before.bar.some((b) => b.key === 'alerts'));
  leases = [{ entityId: ent('L2').id, source: 'manual', until: null, createdAt: t }];
  A.tick();
  assert.ok(A.list().some((a) => a.kind === 'hold' && a.level === 'info'));
  const after = JSON.parse(await health());
  assert.ok(!after.bar.some((b) => b.key === 'alerts'), 'a hold is no chip');
  assert.strictEqual(after.problems, before.problems, 'problems unchanged');
  registry.sync('hue', [item('L1', { available: false }), item('L2'), item('B1', { capability: 'battery', field: 'low', value: true })]);
  A.tick();
  const chip = JSON.parse(await health()).bar.find((b) => b.key === 'alerts');
  assert.ok(chip && /\b1\b/.test(chip.text), 'only the warning counts');

  server.close();
  assert.deepStrictEqual(commands, [], 'no command and no release reached the arbiter');
  console.log('alerts-hold-hue-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
