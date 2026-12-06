'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { createHmRoutes } = require('../lib/connectors/homematic/routes');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');
const i18n = require('../lib/core/i18n');

const db = openDb(':memory:');
const registry = new Registry({ db, bus: new EventEmitter() });
registry.sync('hm', extractEntities(systemState()));
const route = createHmRoutes({ db, registry });

async function call(method, url, body) {
  let out;
  const res = { writeHead() {}, end(t) { out = t; } };
  const json = (o, status = 200) => { out = { status, o }; };
  const handled = await route({ method }, res, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json });
  return { handled, out };
}

(async () => {
  let r = await call('GET', '/api/v1/hm/locks');
  assert.strictEqual(r.out.o.length, 1);
  assert.strictEqual(r.out.o[0].deviceId, 'LOCK');
  assert.strictEqual(r.out.o[0].pinSet, false);

  await call('PUT', '/api/v1/hm/locks/LOCK', { pin: '1234' });
  assert.strictEqual(getSetting(db, 'hm.lockPins', {}).LOCK, '1234');
  r = await call('GET', '/api/v1/hm/locks');
  assert.strictEqual(r.out.o[0].pinSet, true);
  assert.ok(!JSON.stringify(r.out).includes('1234'), 'PIN is never returned');

  await call('PUT', '/api/v1/hm/locks/LOCK', { pin: '' });
  assert.strictEqual(getSetting(db, 'hm.lockPins', {}).LOCK, '1234', 'blank keeps the stored PIN');
  await call('PUT', '/api/v1/hm/locks/LOCK', { clear: true });
  assert.strictEqual(getSetting(db, 'hm.lockPins', {}).LOCK, undefined);

  assert.strictEqual((await call('PUT', '/api/v1/hm/locks/LOCK', { pin: 'x'.repeat(33) })).out.status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/hm/locks/NOPE', { pin: '1' })).out.status, 404);
  r = await call('GET', '/hm');
  assert.ok(r.handled && r.out.includes('type="password"') && !r.out.includes('1234'));
  // German is the default language (migrated page); the catalogue text is looked up, not hard-coded
  assert.ok(r.out.includes('id="ignore" checked') && r.out.includes(i18n.t('de', 'hm.ignore.hint')) && r.out.includes(i18n.t('de', 'hm.title')));
  assert.ok(r.out.includes(i18n.t('de', 'hm.pin.none')) && r.out.includes('lang="de"'));
  // a stored PIN is never in the page, in either language; the page says so in words
  await call('PUT', '/api/v1/hm/locks/LOCK', { pin: 'fake-pin-9371' });
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const page = (await call('GET', '/hm')).out;
    assert.ok(!page.includes('fake-pin-9371'), `PIN in the ${lang} page`);
    assert.ok(page.includes(`lang="${lang}"`) && page.includes(i18n.t(lang, 'hm.pin.set')) && page.includes(i18n.t(lang, 'hm.locks.intro')), lang);
    assert.ok(page.includes('data-help="hm.pins"') && page.includes('data-help="page.devices.locks"'));
  }
  i18n.setHousehold('de');
  await call('PUT', '/api/v1/hm/locks/LOCK', { clear: true });
  const ids = () => registry.list().filter((e) => e.deviceId === 'PLUGIN');
  assert.strictEqual(ids().length, 0, 'default skips PLUGIN_EXTERNAL');
  let resyncs = 0;
  const route2 = createHmRoutes({ db, registry, onSettingsChanged: () => {
    resyncs++;
    registry.sync('hm', extractEntities(systemState(), { ignorePluginDevices: getSetting(db, 'hm.ignorePluginDevices', true) }), { full: true });
  } });
  const put = async (b) => { let o; await route2({ method: 'PUT' }, {}, { url: '/api/v1/hm/settings', rawBody: JSON.stringify(b), json: (x, s = 200) => { o = { status: s, x }; } }); return o; };
  assert.strictEqual((await put({ ignorePluginDevices: 'no' })).status, 400);
  assert.strictEqual((await put({})).status, 400);
  assert.strictEqual((await put({ ignorePluginDevices: true })).status, 200);
  assert.strictEqual(resyncs, 0, 'unchanged value does not resync');
  await put({ ignorePluginDevices: false });
  assert.strictEqual(resyncs, 1);
  assert.ok(ids().length >= 1 && ids().every((e) => e.present), 'imported when off');
  assert.strictEqual((await call('GET', '/api/v1/hm/settings')).out.o.ignorePluginDevices, false);
  assert.ok(!(await call('GET', '/hm')).out.includes('id="ignore" checked'));
  await put({ ignorePluginDevices: true });
  assert.ok(ids().length >= 1 && ids().every((e) => !e.present), 'flipped back: present:false, not deleted');
  assert.strictEqual((await call('GET', '/elsewhere')).handled, false);

  // /hcu: read-only status page, an allow-list of fields
  {
    const now = Date.now();
    const ents = [
      { id: 'a', connector: 'hm', present: true, name: '<img src=x onerror=alert(1)>' },
      { id: 'b', connector: 'hm', present: true, name: 'B' },
      { id: 'c', connector: 'hm', present: false, name: 'C' },
      { id: 'd', connector: 'shelly', present: true, name: 'D' },
    ];
    const reg = { list: () => ents, getState: (id) => (id === 'b' ? { available: false } : { available: true }) };
    let hm;
    const mk = () => createHmRoutes({ db, registry: reg, getStatus: () => ({ version: '1.2.3', buildDate: '2026-01-02', hm }) });
    const hcu = async (route2, method, lang) => {
      i18n.setHousehold(lang || 'de');
      let out; let head;
      const handled = await route2({ method }, { writeHead(c) { head = c; }, end(t) { out = t; } }, { url: '/hcu', rawBody: '', json() {} });
      return { handled, out, head };
    };
    const r2 = mk();
    hm = { connected: true, pushRequested: true, pushActive: true, fellBackToPolling: false, eventsSeen: 1234, lastEventAtMs: now - 5 * 60000, lastStateAtMs: 0, deviceCount: 7, token: 'fake-hcu-token-5521', host: 'fake-host.invalid' };
    for (const lang of ['de', 'en']) {
      const T = (k) => i18n.t(lang, k);
      const p = (await hcu(r2, 'GET', lang)).out;
      assert.ok(p.includes(T('hcu.state.connected.title')) && p.includes(T('hcu.mode.push')), `connected ${lang}`);
      assert.ok(p.includes(i18n.fmtAgo(lang, now - 5 * 60000, now)), 'last event age');
      assert.ok(p.includes(T('hcu.never')), 'last sync 0 = never');
      assert.ok(p.includes(`<td>${i18n.fmtNumber(lang, 7)}</td>`) && p.includes(`<td>${i18n.fmtNumber(lang, 1234)}</td>`), 'device and event counts');
      assert.ok(p.includes('<td>2</td>'), 'hm entities present: 2');
      assert.ok(p.includes('<td>1</td>'), 'one unreachable');
      assert.ok(p.includes('<td>3</td>'), 'all present entities: 3');
      assert.ok(p.includes('1.2.3') && p.includes('2026-01-02'), 'version and build date');
      assert.ok(p.includes('data-help="page.system.hcu"'));
      assert.ok(!/<script(?![^>]*\ssrc=)/i.test(p) && !/<form|method=/i.test(p), 'no inline script, no form');
      assert.ok(!p.includes('fake-hcu-token-5521') && !p.includes('fake-host.invalid') && !p.includes('<img'), 'no token, host or raw markup');
    }
    hm = { connected: false, pushRequested: true, pushActive: false, fellBackToPolling: true, eventsSeen: 0, lastEventAtMs: 0, lastStateAtMs: 0, deviceCount: 0 };
    for (const lang of ['de', 'en']) {
      const p = (await hcu(mk(), 'GET', lang)).out;
      assert.ok(p.includes(i18n.t(lang, 'hcu.state.offline.title')) && p.includes(i18n.t(lang, 'hcu.mode.fallback')), `offline ${lang}`);
      assert.ok(!p.includes(i18n.t(lang, 'hcu.state.waiting.title')));
    }
    hm = { connected: false, waitingForToken: true };
    for (const lang of ['de', 'en']) assert.ok((await hcu(mk(), 'GET', lang)).out.includes(i18n.t(lang, 'hcu.state.waiting.title')), `waiting ${lang}`);
    assert.ok((await hcu(mk(), 'GET', 'de')).out.includes('Wartet auf'));
    assert.ok((await hcu(mk(), 'GET', 'en')).out.includes('Waiting for'));
    for (const m of ['POST', 'PUT', 'DELETE']) assert.strictEqual((await hcu(r2, m)).handled, false, `${m} /hcu is not handled`);
    assert.strictEqual((await hcu(route, 'GET')).handled, false, 'without getStatus /hcu is not handled');
    i18n.setHousehold('de');
  }
  console.log('hm-routes-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
