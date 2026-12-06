'use strict';
// S3b: Overview, /devices, login/recovery pages and formatValue(lang) in German (default) and English.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { NAV } = require('../lib/web/adminShell');
const { formatValue } = require('../lib/core/format');
const i18n = require('../lib/core/i18n');
const t = i18n.t;

assert.strictEqual(NAV.find((g) => g.group === 'devices').items[0][0], '/devices');
const f = (cap, value, lang) => formatValue({ capability: cap }, { value, available: true }, lang);
assert.deepStrictEqual([f('switch', true, 'de'), f('shutter', 1, 'de'), f('shutter', 0.25, 'de'), f('lock', 'LOCKED', 'de'), f('contact', 'TILTED', 'de'), f('motion', false, 'de')], ['An', 'Geschlossen', '25 % geschlossen', 'Abgeschlossen', 'Gekippt', 'Nein']);
assert.deepStrictEqual([f('switch', true, 'en'), f('lock', 'LOCKED', 'en'), f('shutter', 0.25, 'en')], ['On', 'Locked', '25 % closed']);
assert.strictEqual(f('lock', 'LOCKED'), 'Locked', 'no lang: English stays (user port, panels)');
assert.strictEqual(formatValue({ capability: 'switch' }, null, 'de'), 'Unbekannt');

(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', [
    { deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: '<b>Lamp</b>', room: 'Bad', value: false },
    { deviceId: 'B', channelIndex: 1, field: 'shutterLevel', capability: 'shutter', name: 'Rollo', room: 'Bad', value: 1 },
  ]);
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({ hm: { connected: true }, entities: 2 }), arbiter, auth, captureFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };

  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const home = (await req('GET', '/')).body;
    const dev = (await req('GET', '/devices')).body;
    assert.ok(home.includes(`lang="${lang}"`) && home.includes(t(lang, 'dash.attention')) && home.includes(t(lang, 'dash.seeDevices')), `overview ${lang}`);
    assert.ok(home.includes(t(lang, 'dash.kpi.rooms')) && home.includes(t(lang, 'dash.allReachable')), `kpis ${lang}`);
    for (const k of ['devices.title', 'devices.colHold', 'cap.shutter', 'cap.switch', 'devices.logTitle', 'devices.noCommands', 'devices.countAll']) assert.ok(dev.includes(t(lang, k).replace(/'/g, '&#39;')), `${lang} /devices lacks ${k}`);
    for (const k of ['devices.release', 'devices.holdIndef', 'cmd.failed', 'source.rule']) assert.ok(dev.includes(JSON.stringify(t(lang, k))), `${lang} script lacks ${k}`);
    assert.ok(dev.includes(t(lang, 'val.closed')), `${lang} value word`);
    assert.ok(dev.includes('&lt;b&gt;Lamp') && !dev.includes('<b>Lamp'), 'device names stay escaped');
    assert.ok(!/<\/script>[^]*<\/script>[^]*<\/script>/.test(dev.replace(/<script[^>]*><\/script>/g, '')), 'no stray script tags');
  }
  assert.strictEqual(t('de', 'devices.release'), 'Automatik wieder übernehmen');
  assert.strictEqual(t('en', 'devices.release'), 'Let automations take over');

  // login / recovery / locked pages
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const l = await req('GET', '/');
    assert.ok(l.body.includes(`lang="${lang}"`) && l.body.includes(`<span>${t(lang, 'auth.password')}</span>`) && l.body.includes(`>${t(lang, 'auth.signIn')}</button>`) && l.body.includes('type="password"'), `login ${lang}`);
    const bad = await req('POST', '/login', form, 'password=nopenope');
    assert.strictEqual(bad.status, 401);
    assert.ok(bad.body.includes(t(lang, 'auth.wrong')), `wrong ${lang}`);
  }
  i18n.setHousehold('de');
  const bad = await req('POST', '/login', form, 'password=nopenope');
  assert.ok(bad.body.includes('Falsches Passwort.'));
  const re = await req('GET', `/reset/${'0'.repeat(64)}`);
  assert.ok(re.body.includes(t('de', 'auth.recoveryBad')));

  // password errors keep the English text and carry a code (the page maps it to err.<code>)
  server.close();

  const db2 = openDb(':memory:');
  const auth2 = createAuth({ db: db2 });
  const call = async (body) => {
    let out;
    const res = { writeHead: (s) => { out = { status: s }; }, end: (b) => { out.body = JSON.parse(b); } };
    await auth2.handle({ method: 'POST', headers: { host: 'h' }, socket: { remoteAddress: 'x' } }, res, '/api/v1/auth/password', JSON.stringify(body));
    return out;
  };
  let r = await call({ password: 'longenough', password2: 'different!' });
  assert.deepStrictEqual([r.status, r.body.code, r.body.error], [400, 'auth.mismatch', 'The two passwords do not match.']);
  r = await call({ password: 'short', password2: 'short' });
  assert.deepStrictEqual([r.status, r.body.code, r.body.error], [400, 'auth.short', 'The password needs at least 8 characters.']);
  for (const l of ['de', 'en']) for (const c of ['auth.mismatch', 'auth.short']) assert.notStrictEqual(t(l, `err.${c}`), `err.${c}`);
  console.log('admin-home-i18n-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
