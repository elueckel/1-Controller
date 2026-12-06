'use strict';
// App default: detectManual off (Arbiter `defaults`), explicit manual commands still lease, opt-in restores detection, PUT validates boolean.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const T0 = Date.UTC(2026, 10, 21, 10, 0);
const items = extractEntities(systemState());
function setup(defaults) {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const clock = { t: T0 };
  const registry = new Registry({ db, bus, now: () => clock.t });
  registry.sync('hm', items);
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/p' }), now: () => clock.t, defaults });
  const lamp = registry.list().find((e) => e.deviceId === 'LAMP').id;
  const it = items.find((i) => i.deviceId === 'LAMP' && i.capability === 'switch');
  const report = (value) => registry.sync('hm', [{ ...it, value }]);
  return { arbiter, lamp, report, clock };
}

(async () => {
  // off by default: an unexplained change makes no manual row and no lease
  let c = setup({ detectManual: false });
  assert.strictEqual(c.arbiter.settings().detectManual, false);
  c.report(true);
  assert.deepStrictEqual(c.arbiter.leases(), []);
  assert.strictEqual(c.arbiter.history({ entityId: c.lamp }).filter((h) => h.source === 'manual').length, 0);

  // an explicit manual command still takes a lease
  await c.arbiter.command({ entityId: c.lamp, value: false, source: 'manual', actor: 'anna' });
  assert.strictEqual(c.arbiter.getLease(c.lamp).source, 'manual');
  c.arbiter.release(c.lamp);

  // opt-in switches detection on again
  c.arbiter.setSettings({ detectManual: true });
  c.clock.t += 60000;
  c.report(false);
  assert.strictEqual(c.arbiter.getLease(c.lamp).actor, 'device');

  // a saved opt-in beats the app default
  const db = c.arbiter.db;
  const again = new Arbiter({ db, bus: new EventEmitter(), registry: c.arbiter.registry, send: async () => ({}), defaults: { detectManual: false } });
  assert.strictEqual(again.settings().detectManual, true);

  // without defaults: unchanged behaviour (on)
  c = setup();
  assert.strictEqual(c.arbiter.settings().detectManual, true);
  c.report(true);
  assert.strictEqual(c.arbiter.getLease(c.lamp).source, 'manual');

  // the admin route refuses non-boolean values and saves booleans (password off: no login in this setup)
  const http = require('node:http');
  const { createAuth } = require('../lib/web/auth');
  const { createAdminServer } = require('../lib/web/admin');
  c = setup({ detectManual: false });
  const server = createAdminServer({ registry: c.arbiter.registry, bus: c.arbiter.bus, getStatus: () => ({}), arbiter: c.arbiter, auth: createAuth({ db: c.arbiter.db }), captureFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const put = (body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method: 'PUT', path: '/api/v1/settings/arbiter', headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject);
    r.end(body);
  });
  assert.strictEqual(await put('{"detectManual":"yes"}'), 400);
  assert.strictEqual(c.arbiter.settings().detectManual, false);
  assert.strictEqual(await put('{"detectManual":true}'), 200);
  assert.strictEqual(c.arbiter.settings().detectManual, true);
  server.close();
  console.log('arbiter-detect-default: ok');
})().catch((e) => { console.error(e); process.exit(1); });
