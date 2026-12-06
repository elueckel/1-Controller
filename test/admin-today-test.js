'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { todayLines, nextSteps } = require('../lib/web/adminHealth');
const i18n = require('../lib/core/i18n');

(async () => {
  const now = Date.UTC(2026, 5, 10, 12, 0, 0); // noon UTC; Berlin day starts 2026-06-09T22:00Z
  const tz = 'Europe/Berlin';
  const c = (source, status, ageH) => ({ source, status: status || 'ok', createdAt: now - ageH * 3600000 });
  assert.deepStrictEqual(todayLines({ now, tz, lang: 'de' }), ['Keine offenen Hinweise']);

  const mixed = [c('manual', 'ok', 1), c('rule', 'ok', 2), c('scene', 'failed', 3), c('climate', 'ok', 4), c('ai', 'ok', 5), c('rule', 'ok', 30)];
  const energy = { configured: () => true, payload: () => ({ today: { producedKWh: 12.34, usedKWh: 8 } }) };
  const l = todayLines({ commands: mixed, alerts: 2, appliances: { running: 1, done: 3 }, energy, now, tz, lang: 'de' });
  assert.strictEqual(l.length, 4);
  assert.strictEqual(l[0], '5 Schaltvorgänge heute, davon 3 automatisch, 1 fehlgeschlagen'); // yesterday's rule command excluded
  assert.strictEqual(l[1], '2 offene Hinweise');
  assert.strictEqual(l[2], 'Heute erzeugt 12,3 kWh, verbraucht 8,0 kWh');
  assert.strictEqual(l[3], '1 Gerät läuft gerade');
  assert.ok(todayLines({ commands: [c('manual', 'ok', 1)], now, tz, lang: 'en' })[0].startsWith('1 switching action today, 0 of them'));
  assert.deepStrictEqual(todayLines({ commands: [c('rule', 'ok', 30)], now, tz, lang: 'en' }), ['No open notices']);
  assert.strictEqual(todayLines({ alerts: 1, appliances: { done: 2 }, now, tz, lang: 'en' }).join('|'), '1 open notice|2 appliances have finished');
  for (const e of [null, { configured: () => false, payload: () => { throw new Error('no'); } }]) assert.ok(!todayLines({ energy: e, now, tz, lang: 'en' }).some((x) => /kWh/.test(x)));

  const st = (id, done, optional, skipped) => ({ id, done: Boolean(done), optional: Boolean(optional), skipped: Boolean(skipped) });
  const steps = [st('a', 1), st('b', 0, 1), st('c', 0), st('d', 0, 0, 1), st('e', 0, 1), st('f', 0), st('g', 0)];
  assert.deepStrictEqual(nextSteps(steps).map((s) => s.id), ['c', 'f', 'g']);
  assert.deepStrictEqual(nextSteps([st('x', 0, 1), st('y', 0), st('z', 0, 1, 1)]).map((s) => s.id), ['y', 'x']);
  assert.deepStrictEqual(nextSteps([st('a', 1)]), []);
  assert.deepStrictEqual(nextSteps(steps, new Set(['c'])).map((s) => s.id), ['f', 'g', 'b']);

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const server = createAdminServer({ registry, bus, getStatus: () => ({ entities: 0 }), arbiter, auth: createAuth({ db }), captureFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = () => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: server.address().port, path: '/' }, (res) => {
    let d = ''; res.on('data', (x) => { d += x; }); res.on('end', () => resolve(d));
  }).on('error', reject));
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const body = await get();
    assert.ok(body.includes('id="today"') && body.includes('id="next-steps"') && body.includes(i18n.t(lang, 'today.heading')), lang);
    assert.ok(/href="\/setup#\w+"/.test(body), `${lang}: next-step links go to /setup#id`);
    const nextSec = body.slice(body.indexOf('id="next-steps"'), body.indexOf('id="today"'));
    assert.ok(body.includes('href="/setup#password"') && !nextSec.includes('/setup#password'), `${lang}: password is in attention, not repeated in next steps`);
    assert.ok(!body.includes(i18n.t(lang, 'setup.detail.password.off')), `${lang}: no stray step detail`);
    assert.ok(!body.includes('<img src=x') && !body.includes('&lt;img'), lang);
  }
  i18n.setHousehold('de');
  server.close();
  console.log('admin-today-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
