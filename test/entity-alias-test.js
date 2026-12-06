'use strict';
// Display name (alias) of a value and device type text: helper, mapping, registry, admin route and pages, source guards, catalogue.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { typeKey, typeText } = require('../lib/core/deviceType');
const { Recorder } = require('../lib/history/recorder');
const { Aggregates } = require('../lib/history/aggregates');
const { createHistoryRoutes } = require('../lib/history/routes');
const { createEnergy } = require('../lib/history/energy');
const i18n = require('../lib/core/i18n');
const { systemState } = require('./fixtures/system-state');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const tmp = [];

(async () => {
  // ---- deviceType
  assert.deepStrictEqual(['HmIP-WTH-2', 'HMIP-eTRV-B', 'HmIPW-DRS8', 'HmIP-STHD', 'HEATING'].map(typeKey), ['WTH', 'ETRV', 'DRS8', 'STHD', 'HEATING']);
  for (const bad of ['', null, undefined, 42, {}]) assert.strictEqual(typeKey(bad), '', String(bad));
  const Tde = (k, p) => i18n.t('de', k, p);
  const Ten = (k, p) => i18n.t('en', k, p);
  assert.strictEqual(typeText(Tde, 'HmIP-WTH-2'), 'Wandthermostat');
  assert.strictEqual(typeText(Ten, 'HmIP-WTH-2'), 'Wall thermostat');
  assert.strictEqual(typeText(Tde, 'HEATING'), 'Heizgruppe des Raums (HCU)');
  assert.strictEqual(typeText(Tde, 'ZZ-1'), 'ZZ-1', 'unknown model: raw text, nothing invented');
  assert.strictEqual(typeText(Tde, ''), '');
  assert.strictEqual(typeText(Tde, null), '');

  // ---- mapping
  const items = extractEntities(systemState());
  assert.strictEqual(items.length, 16);
  assert.ok(items.filter((i) => i.deviceId === 'THERMO').every((i) => i.model === 'HmIP-WTH'));
  assert.strictEqual(items.find((i) => i.deviceId === 'H1').model, 'HEATING');

  // ---- registry
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ea-'));
  tmp.push(dir);
  const file = path.join(dir, 'a.db');
  const db = openDb(file);
  const bus = new EventEmitter();
  const reg = new Registry({ db, bus });
  const updates = [];
  bus.on('entity.updated', (e) => updates.push(e.id));
  reg.sync('hm', items);
  const th = reg.list().find((e) => e.deviceId === 'THERMO' && e.field === 'actualTemperature');
  const hs = reg.list().find((e) => e.deviceId === 'H1');
  assert.strictEqual(th.model, 'HmIP-WTH');
  assert.strictEqual(hs.model, 'HEATING');
  assert.strictEqual(updates.length, 0, 'model alone is no change');
  assert.strictEqual(reg.setAlias(hs.id, '  Wintergarten Heizung  ').alias, 'Wintergarten Heizung');
  assert.deepStrictEqual(updates, [hs.id], 'exactly one entity.updated');
  reg.setAlias(hs.id, 'Wintergarten Heizung');
  assert.strictEqual(updates.length, 1, 'same value: no event');
  assert.strictEqual(new Registry({ db: openDb(file), bus: new EventEmitter() }).get(hs.id).alias, 'Wintergarten Heizung', 'stored');
  assert.strictEqual(new Registry({ db: openDb(file), bus: new EventEmitter() }).get(hs.id).model, undefined, 'model is memory only');
  reg.setAlias(hs.id, 'AAA');
  assert.strictEqual(reg.list().filter((e) => e.room === 'Bad')[0].id, hs.id, 'list sorts by the alias');
  reg.setAlias(hs.id, 'Wintergarten Heizung');
  updates.length = 0;
  const renamed = systemState();
  renamed.groups.H1.label = 'Neuer Name';
  reg.sync('hm', extractEntities(renamed));
  assert.strictEqual(reg.get(hs.id).name, 'Neuer Name');
  assert.strictEqual(reg.get(hs.id).alias, 'Wintergarten Heizung', 'sync keeps the alias, id stays');
  assert.strictEqual(reg.idFor('hm', 'H1', 0, 'setPointTemperature'), hs.id);
  updates.length = 0;
  const reg2 = new Registry({ db: openDb(file), bus: new EventEmitter() });
  const bus3 = new EventEmitter();
  const reg3 = new Registry({ db: openDb(file), bus: bus3 });
  let n3 = 0;
  bus3.on('entity.updated', () => { n3++; });
  reg3.sync('hm', extractEntities(renamed));
  assert.strictEqual(n3, 0, 'after a restart the first sync with a model is no update');
  assert.strictEqual(reg3.get(hs.id).model, 'HEATING');
  assert.ok(reg2);
  for (const v of [5, {}, [], 'x'.repeat(61), 'a‮b', 'a\nb', '\n', 'a‏b', undefined]) assert.throws(() => reg.setAlias(hs.id, v), String(JSON.stringify(v)));
  assert.strictEqual(reg.get(hs.id).alias, 'Wintergarten Heizung', 'denied values change nothing');
  assert.strictEqual(reg.setAlias('nope', 'x'), null);
  assert.strictEqual(reg.setAlias(hs.id, 'x'.repeat(60)).alias.length, 60);
  assert.strictEqual(reg.setAlias(hs.id, '').alias, null);
  assert.strictEqual(reg.setAlias(hs.id, null).alias, null);

  // ---- admin HTTP
  const arbiter = new Arbiter({ db, bus, registry: reg, send: async () => { throw new Error('no device write expected'); } });
  const auth = createAuth({ db });
  const server = createAdminServer({ registry: reg, bus, getStatus: () => ({}), arbiter, auth, captureFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  const put = (id, body, headers = J) => req('PUT', `/api/v1/entities/${encodeURIComponent(id)}/alias`, headers, typeof body === 'string' ? body : JSON.stringify(body));
  const alias = () => reg.get(hs.id).alias;
  let r = await put(hs.id, { alias: '0 Wintergarten' });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(JSON.parse(r.body).alias, '0 Wintergarten');
  const all = JSON.parse((await req('GET', '/api/v1/entities')).body);
  const one = all.find((e) => e.id === hs.id);
  assert.deepStrictEqual([one.alias, one.model, one.typeKey], ['0 Wintergarten', 'HEATING', 'HEATING']);
  let page = (await req('GET', '/devices')).body;
  assert.ok(page.includes('0 Wintergarten') && page.includes('Gerätename: Neuer Name') && page.includes('Heizgruppe des Raums (HCU)'), 'devices page: alias, original name, type');
  assert.ok(page.includes('Wandthermostat'), 'devices page: type text of a device');
  assert.ok(page.includes('data-act="alias"'));
  r = await put(hs.id, { alias: '<img src=x>' });
  assert.strictEqual(r.status, 200);
  page = (await req('GET', '/devices')).body;
  assert.ok(page.includes('&lt;img src=x&gt;') && !page.includes('<img src=x>'), 'alias escaped');
  assert.strictEqual((await put(hs.id, { alias: '' })).status, 200);
  assert.strictEqual(alias(), null);
  assert.ok((await req('GET', '/devices')).body.includes('Neuer Name'), 'empty alias: HCU name again');
  await put(hs.id, { alias: 'Fest' });
  const deny = async (what, res, status) => { assert.strictEqual(res.status, status, what); assert.strictEqual(alias(), 'Fest', `${what}: unchanged`); };
  await deny('unknown id', await put('nope', { alias: 'x' }), 404);
  await deny('61 chars', await put(hs.id, { alias: 'x'.repeat(61) }), 400);
  await deny('number', await put(hs.id, { alias: 5 }), 400);
  await deny('no alias key', await put(hs.id, {}), 400);
  await deny('broken JSON', await put(hs.id, '{nope'), 400);
  await deny('bad % encoding', await req('PUT', '/api/v1/entities/%E0%A4%A/alias', J, '{"alias":"x"}'), 400);
  await deny('text/plain', await put(hs.id, { alias: 'x' }, { 'Content-Type': 'text/plain' }), 415);
  await deny('evil host', await put(hs.id, { alias: 'x' }, { ...J, Host: 'evil.example' }), 421);
  await deny('proxy header', await put(hs.id, { alias: 'x' }, { ...J, 'X-Forwarded-For': '1.2.3.4' }), 403);
  assert.strictEqual(arbiter.history({ limit: 10 }).length, 0, 'no command was created');
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  await deny('password on, no session', await put(hs.id, { alias: 'x' }), 401);
  server.close();

  // ---- /recording and /history
  const rdir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-ea-'));
  tmp.push(rdir);
  const T0 = Date.UTC(2026, 10, 21, 10, 0, 0);
  const bus2 = new EventEmitter();
  const reg4 = new Registry({ db: openDb(':memory:'), bus: bus2, now: () => T0 });
  reg4.sync('hm', extractEntities(systemState()));
  const t4 = reg4.list().find((e) => e.deviceId === 'THERMO' && e.field === 'actualTemperature');
  const rec = new Recorder({ db: openDb(':memory:'), bus: bus2, registry: reg4, file: path.join(rdir, 'timeseries.db'), now: () => T0, flushMs: 1e9 });
  rec.start();
  rec.save({ entityId: t4.id });
  rec.buffer.add(t4.id, Math.floor(T0 / 1000) - 600, 5);
  rec.flush('t');
  const db4 = openDb(':memory:');
  const aggregates = new Aggregates({ db: db4, registry: reg4, recorder: rec, publish: () => {}, now: () => T0 });
  const energy = createEnergy({ db: db4, recorder: rec, registry: reg4, now: () => T0 });
  const route = createHistoryRoutes({ recorder: rec, aggregates, registry: reg4, db: db4, energy, now: () => T0 });
  const get = async (url) => { let html; const [u, q = ''] = url.split('?'); await route({ method: 'GET' }, { writeHead() {}, end(x) { html = x; } }, { url: u, params: new URLSearchParams(q), rawBody: '', json() {} }); return html; };
  reg4.setAlias(t4.id, 'Bad warm');
  const rp = await get('/recording');
  assert.ok(rp.includes('Bad warm') && rp.includes('Gerätename: Thermostat') && rp.includes('Wandthermostat') && rp.includes('data-act="rec-alias"'), 'recording row: alias, original name, type');
  assert.ok(/<tr data-id="[^"]+" data-recorded="1" data-room="Bad" data-cap="temperature" data-conn="hm" data-avail="1" data-mode="on-change" data-interval="60" data-retention="standard">/.test(rp), 'row attributes unchanged');
  const tplStart = rp.indexOf('<template id="rec-tpl">');
  assert.ok(tplStart > 0 && !rp.slice(tplStart, rp.indexOf('</template>', tplStart)).includes('rec-alias'), 'template has no rename button');
  let hp = await get('/history');
  assert.ok(hp.includes('Bad warm') && hp.includes('Wandthermostat'), 'history picker: alias and type');
  reg4.setAlias(t4.id, 'Bad kalt');
  hp = await get('/history');
  assert.ok(hp.includes('Bad kalt') && !hp.includes('Bad warm'), 'history picker follows the alias without a restart');

  // ---- source guards
  for (const f of ['ui.mjs', 'devices.mjs', 'recording.mjs', 'device-picker.mjs']) assert.ok(!/innerHTML|insertAdjacentHTML/.test(read('lib/web/admin-static', f)), `${f}: no innerHTML`);
  const ui = read('lib/web/admin-static/ui.mjs');
  const fn = ui.slice(ui.indexOf('export async function editAlias'));
  assert.ok(fn.includes('/alias') && !fn.includes('/api/v1/commands'), 'editAlias only calls the alias route');
  assert.ok(!read('lib/web/userApi.js').includes('/alias'), 'no alias route on the user port');
  assert.ok(!/\.send\(|arbiter/i.test(read('lib/core/deviceType.js')));

  // ---- catalogue
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  const keys = Object.keys(cats.de).filter((k) => /^(alias|devtype)\./.test(k));
  assert.ok(keys.length >= 30);
  const ph = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
  for (const k of keys) {
    assert.ok(cats.en[k], `en ${k}`);
    assert.notStrictEqual(cats.de[k], cats.en[k], `${k} translated`);
    assert.strictEqual(ph(cats.de[k]), ph(cats.en[k]), `${k} placeholders`);
  }
  console.log('entity-alias-test: ok');
})().catch((e) => { console.error(e); process.exit(1); }).finally(() => { for (const d of tmp) fs.rmSync(d, { recursive: true, force: true }); });
