'use strict';
// /devices: the "manual hold" tile is a filter, the hold column text, and the cmd.manual wording.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const i18n = require('../lib/core/i18n');
const t = i18n.t;

(async () => {
  const { matches } = await import('../lib/web/admin-static/devices.mjs');
  const row = { text: 'Lamp', room: 'Bad', cap: 'switch', available: true };
  assert.ok(!matches(row, { holds: true }), 'no hold: hidden by the holds filter');
  assert.ok(matches({ ...row, hold: true }, { holds: true }));
  assert.ok(matches(row, {}) && matches(row, { holds: false }));
  assert.ok(!matches({ ...row, hold: true }, { holds: true, q: 'zzz' }));

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  registry.sync('hm', [
    { deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', room: 'Wohnzimmer', value: false },
    { deviceId: 'B', channelIndex: 1, field: 'on', capability: 'switch', name: 'Fan', room: 'Wohnzimmer', value: false },
  ]);
  const held = registry.list().find((e) => e.name === 'Lamp');
  arbiter.leases = () => [{ entityId: held.id, source: 'manual', until: null, createdAt: 1 }]; // a hold without sending anything
  const server = createAdminServer({ registry, bus, getStatus: () => ({ entities: 2 }), arbiter, auth: createAuth({ db }), captureFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: p }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve(d));
    }).on('error', reject);
  });
  const de = await get('/devices');
  i18n.setHousehold('en');
  const en = await get('/devices');
  i18n.setHousehold('de');
  server.close();
  for (const s of ['id="dev-holds"', 'id="dev-holds-kpi"', 'href="/devices?holds=1"', 'data-hold="true"', 'data-hold="false"', t('de', 'devices.onlyHolds'), t('de', 'devices.holdsSub')]) assert.ok(de.includes(s), s);
  assert.strictEqual((de.match(/data-hold="true"/g) || []).length, 1);
  assert.ok(en.includes(t('en', 'devices.onlyHolds')) && en.includes(t('en', 'devices.holdsSub')));
  assert.notStrictEqual(t('de', 'devices.holdsSub'), t('en', 'devices.holdsSub'));

  // wording of the status for a change the controller did not make
  assert.strictEqual(t('de', 'cmd.manual'), 'Nicht vom Controller geändert');
  assert.strictEqual(t('en', 'cmd.manual'), 'Not changed by the controller');
  assert.ok(de.includes(JSON.stringify(t('de', 'cmd.manual')).replace(/</g, '\\u003c')) || de.includes('Nicht vom Controller ge'), 'in the page L json');

  const src = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/devices.mjs'), 'utf8');
  assert.ok(!/innerHTML/.test(src) && src.includes("'holds'") && src.includes('ac-dev-hold'));
  console.log('devices-page-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
