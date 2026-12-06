'use strict';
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
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/devices.mjs'), 'utf8');
  assert.ok(!/innerHTML/.test(src));
  const row = { text: 'Lamp', room: 'Bad', cap: 'switch', available: true };
  assert.ok(matches(row, {}));
  assert.ok(matches(row, { q: ' LAM ' }) && matches(row, { q: 'bad' }));
  assert.ok(!matches(row, { q: 'zzz' }));
  assert.ok(!matches(row, { cap: 'dimmer' }) && matches(row, { cap: 'switch' }));
  assert.ok(!matches(row, { unavailable: true }) && matches({ ...row, available: false }, { unavailable: true }));

  const mk = () => {
    const db = openDb(':memory:');
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus });
    const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
    return { registry, server: createAdminServer({ registry, bus, getStatus: () => ({ entities: 0 }), arbiter, auth: createAuth({ db }), captureFile: null }) };
  };
  const get = (server, p = '/') => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: p }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    }).on('error', reject);
  });

  const empty = mk();
  await new Promise((r) => empty.server.listen(0, '127.0.0.1', r));
  const e = await get(empty.server);
  assert.ok(e.body.includes('id="attention"') && e.body.includes('lang="de"'));
  assert.ok(!e.body.includes('id="devices"') && !e.body.includes('id="log-card"'), 'the device table moved to /devices');
  const ed = await get(empty.server, '/devices');
  assert.ok(ed.body.includes(t('de', 'devices.none')) && ed.body.includes(t('de', 'devices.noCommands')));
  assert.ok(!ed.body.includes('id="dev-q"'));
  empty.server.close();

  const { registry, server } = mk();
  registry.sync('hm', [
    { deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', room: 'Wohnzimmer', value: false, available: false },
    { deviceId: 'B', channelIndex: 1, field: 'on', capability: 'switch', name: '<img src=x onerror=1>', room: '"><b>Bad', value: false },
    { deviceId: 'C', channelIndex: 1, field: 'lock', capability: 'lock', name: 'Door', room: 'Wohnzimmer', value: 'LOCKED' },
  ]);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const home = await get(server);
  const p = await get(server, '/devices');
  assert.strictEqual(p.status, 200);
  assert.ok(home.body.includes('id="attention"') && home.body.includes('href="/devices"'));
  for (const s of ['id="devices"', 'data-avail="false"', 'data-avail="true"', `confirm(${JSON.stringify(t('de', 'devices.unlockConfirm'))})`, '/static/devices.mjs', 'id="dev-q"', '&lt;img', '&quot;&gt;&lt;b&gt;Bad']) assert.ok(p.body.includes(s), `lacks ${s}`);
  assert.ok(!p.body.includes('<img src=x') && !p.body.includes('"><b>Bad'));
  assert.ok(!home.body.includes('<img src=x') && !home.body.includes('&lt;img'), 'device names are not on the overview');

  // German by default: plain words for types, values, hold button; no jargon
  for (const s of [t('de', 'devices.title'), t('de', 'cap.lock'), t('de', 'cap.switch'), t('de', 'val.locked'), JSON.stringify(t('de', 'devices.release')), JSON.stringify(t('de', 'cmd.failed')), JSON.stringify(t('de', 'source.manual')), t('de', 'devices.colHold')]) assert.ok(p.body.includes(s), `de lacks ${s}`);
  assert.ok(!/Override|Release|Entity/.test(p.body.replace(/<script[\s\S]*?<\/script>/g, '')), 'no jargon in the German page');
  assert.ok(p.body.includes('href="/devices" aria-current="page"') && p.body.includes(t('de', 'nav.devices.all')));
  assert.strictEqual(t('de', 'devices.release'), 'Automatik wieder übernehmen');

  // English when the household language is en
  i18n.setHousehold('en');
  const pe = await get(server, '/devices');
  const he = await get(server, '/');
  i18n.setHousehold('de');
  server.close();
  for (const s of [t('en', 'devices.title'), t('en', 'cap.lock'), t('en', 'val.locked'), JSON.stringify(t('en', 'devices.release')), `confirm(${JSON.stringify(t('en', 'devices.unlockConfirm'))})`]) assert.ok(pe.body.includes(s), `en lacks ${s}`);
  assert.ok(pe.body.includes('lang="en"') && he.body.includes(t('en', 'dash.attention')));
  assert.ok(pe.body.includes('Let automations take over'));
  assert.ok(!pe.body.includes('<img src=x') && pe.body.includes('&lt;img'));
  console.log('admin-dashboard-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
