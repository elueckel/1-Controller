'use strict';
// Core admin pages (corePages.js): /groups renders in de and en, its module is served, locks are never offered, the page needs the admin login.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Groups, Variables } = require('../lib/core/variables');
const { Calendar } = require('../lib/core/calendar');
const { Notify } = require('../lib/core/notify');
const { createCoreRoutes } = require('../lib/web/coreApi');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createCorePages } = require('../lib/web/corePages');
const i18n = require('../lib/core/i18n');

(async () => {
  const { pickList } = await import('../lib/web/admin-static/rules-model.mjs');
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', [
    { deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', value: false },
    { deviceId: 'L', channelIndex: 1, field: 'lockState', capability: 'lock', name: 'Door', value: 'LOCKED' },
  ]);
  const groups = new Groups({ db, registry });
  groups.save({ id: 'g1', name: 'Alle Lampen', kind: 'switch', members: [registry.idFor('hm', 'A', 1, 'on')] });
  const variables = new Variables({ db, bus });
  const calendar = new Calendar({ db });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createCoreRoutes({ calendar, variables, groups, notify: new Notify({ db }), fetchJson: async () => [{ startDate: '2026-07-27', endDate: '2026-09-07', name: [{ language: 'DE', text: 'Sommerferien' }] }] }), createCorePages({ registry, groups, variables, calendar })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, p, headers, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });

  const de = await req('GET', '/groups');
  i18n.setHousehold('en');
  const en = await req('GET', '/groups');
  i18n.setHousehold('de');
  assert.strictEqual(de.status, 200);
  assert.ok(de.body.includes('lang="de"') && de.body.includes('<h1>Gruppen</h1>') && de.body.includes('1 Gruppe'));
  assert.ok(en.body.includes('lang="en"') && en.body.includes('<h1>Groups</h1>') && en.body.includes('1 group'));
  for (const b of [de.body, en.body]) assert.ok(b.includes('href="/groups" aria-current="page"') && b.includes('/static/groups.mjs') && b.includes('data-help="page.devices.groups"'));
  assert.strictEqual((await req('POST', '/groups')).status, 404);

  const mod = await req('GET', '/static/groups.mjs');
  assert.strictEqual(mod.status, 200);
  assert.ok(!mod.body.includes('innerHTML'));
  // no lock kind in the UI: the module's kind list and the picker never offer locks
  const kinds = /const KINDS = \[([^\]]*)\]/.exec(mod.body)[1];
  assert.ok(kinds.includes('shutter') && !/lock/i.test(kinds), 'kind list has no lock');
  const entities = registry.list().map((e) => ({ id: e.id, name: e.name, room: e.room, capability: e.capability }));
  for (const k of [...kinds.matchAll(/'(\w+)'/g)].map((m) => m[1])) for (const g of pickList(entities, { caps: [k] }).groups) for (const it of g.items) assert.notStrictEqual(it.cap, 'lock', `picker for ${k} offers a lock`);
  // the API still refuses a mixed group (capability mismatch)
  assert.throws(() => groups.save({ id: 'g2', name: 'x', kind: 'switch', members: [registry.idFor('hm', 'L', 1, 'lockState')] }), /not switch/);

  // --- /variables ---
  const J0 = { 'Content-Type': 'application/json' };
  variables.save({ id: 'vn', name: 'Zähler', type: 'number', value: 1 });
  variables.save({ id: 'vb', name: 'Urlaub', type: 'boolean', value: false });
  variables.save({ id: 'vt', name: 'Notiz', type: 'string', value: 'x' });
  const vde = await req('GET', '/variables');
  i18n.setHousehold('en');
  const ven = await req('GET', '/variables');
  i18n.setHousehold('de');
  assert.ok(vde.body.includes('<h1>Variablen</h1>') && vde.body.includes('3 Variablen') && ven.body.includes('<h1>Variables</h1>') && ven.body.includes('3 variables'));
  for (const b of [vde.body, ven.body]) assert.ok(b.includes('href="/variables" aria-current="page"') && b.includes('/static/variables.mjs') && b.includes('data-help="variables.how"'));
  const vmod = await req('GET', '/static/variables.mjs');
  assert.strictEqual(vmod.status, 200);
  assert.ok(!vmod.body.includes('innerHTML'));
  assert.ok(vmod.body.includes("'climate-pause-'"), 'the page knows the managed pause variables');
  // typed value route: allowed, wrong type (400), unknown id (404), bad JSON (400); the change event fires with prev and value
  const seen = [];
  bus.on('variable.changed', (e) => seen.push(e));
  const setv = (id, body) => req('POST', `/api/v1/variables/${id}/value`, J0, typeof body === 'string' ? body : JSON.stringify(body));
  assert.strictEqual((await setv('vn', { value: 4.5 })).status, 200);
  assert.strictEqual((await setv('vn', { value: '2,5' })).status, 200);
  assert.strictEqual((await setv('vb', { value: true })).status, 200);
  assert.strictEqual((await setv('vt', { value: 'hallo' })).status, 200);
  assert.strictEqual(variables.get('vn').value, 2.5);
  assert.deepStrictEqual(seen[0], { id: 'vn', value: 4.5, prev: 1 });
  assert.strictEqual(seen.length, 4);
  for (const [id, body] of [['vn', { value: 'abc' }], ['vn', { value: '' }], ['vn', {}], ['vb', { value: 'true' }], ['vb', { value: 1 }], ['vt', { value: 5 }], ['vt', { value: null }], ['vn', '{nope'], ['vn', '[]']]) assert.strictEqual((await setv(id, body)).status, 400, `${id} ${JSON.stringify(body)}`);
  assert.strictEqual((await setv('missing', { value: 1 })).status, 404);
  assert.strictEqual(seen.length, 4, 'refused values emit nothing');
  assert.strictEqual(variables.get('vb').value, true);

  // --- /schedules ---
  calendar.saveTimeProfile({ id: 'tp1', name: 'Morgens', mode: 'daily', at: '07:00' });
  calendar.saveTimeProfile({ id: 'tp0', name: 'Alt', mode: 'once', at: '07:00', date: '2026-01-01' }); // legacy row: still listed
  const sde = await req('GET', '/schedules');
  i18n.setHousehold('en');
  const sen = await req('GET', '/schedules');
  i18n.setHousehold('de');
  assert.ok(sde.body.includes('<h1>Zeitpläne</h1>') && sde.body.includes('2 Zeitpläne') && sen.body.includes('<h1>Schedules</h1>') && sen.body.includes('2 schedules'));
  for (const b of [sde.body, sen.body]) assert.ok(b.includes('href="/schedules" aria-current="page"') && b.includes('/static/schedules.mjs') && b.includes('data-help="schedules.how"'));
  const smod = await req('GET', '/static/schedules.mjs');
  assert.strictEqual(smod.status, 200);
  assert.ok(!smod.body.includes('innerHTML') && smod.body.includes("'once'"), 'no innerHTML; the legacy once mode is handled');
  assert.ok(/const MODES = \['daily', 'interval', 'yearly', 'monthly'\]/.test(smod.body), 'once is not offered for new schedules');
  assert.strictEqual((await req('POST', '/api/v1/time-profiles', J0, JSON.stringify({ name: 'O', mode: 'once', at: '06:00', date: '2026-12-01' }))).status, 400);
  assert.strictEqual((await req('POST', '/api/v1/time-profiles', J0, JSON.stringify({ name: 'M', mode: 'monthly', dayMode: 'nthWeekday', ordinal: 2, weekday: 1, at: 'sunrise-15' }))).status, 201);
  assert.strictEqual((await req('POST', '/api/v1/time-profiles', J0, JSON.stringify({ name: 'M', mode: 'monthly', dayMode: 'nthWeekday', ordinal: 6, weekday: 1, at: '07:00' }))).status, 400);

  // --- /calendar ---
  const cde = await req('GET', '/calendar');
  i18n.setHousehold('en');
  const cen = await req('GET', '/calendar');
  i18n.setHousehold('de');
  assert.ok(cde.body.includes('<h1>Kalender und Feiertage</h1>') && cen.body.includes('<h1>Calendar and holidays</h1>'));
  for (const b of [cde.body, cen.body]) {
    assert.ok(b.includes('href="/calendar" aria-current="page"') && b.includes('/static/calendar.mjs') && b.includes('data-help="calendar.school"'));
    assert.ok(b.includes('<optgroup') && b.includes('value="DE-BY"') && b.includes('value="AT"') && b.includes('value="CH-ZH"') && b.includes('class="ac-adv"'), 'region select grouped by country, seasons in a fold');
    assert.ok(b.includes('id="school-needs"><p class="ac-needs"'), 'no region yet: needs-setup hint');
  }
  const cmod = await req('GET', '/static/calendar.mjs');
  assert.strictEqual(cmod.status, 200);
  assert.ok(!cmod.body.includes('innerHTML'));
  // no home from the HCU: the page's warning shows what the code assumes (Berlin)
  const today = JSON.parse((await req('GET', '/api/v1/calendar/today')).body);
  assert.deepStrictEqual([today.location.fallback, today.location.latitude, today.location.longitude], [true, 52.52, 13.405]);
  // settings: bad region and bad source are refused, a good region is saved and the hint disappears
  const put = (b) => req('PUT', '/api/v1/settings/calendar', J0, JSON.stringify(b));
  assert.strictEqual((await put({ holidays: { region: 'XX-YY', includeChristmasEveAndNewYearsEve: false } })).status, 400);
  assert.strictEqual((await put({ location: { source: 'moon' } })).status, 400);
  assert.strictEqual((await put({ seasons: { springStartMonth: 13, summerStartMonth: 6, autumnStartMonth: 9, winterStartMonth: 12 } })).status, 400);
  assert.strictEqual((await put({ holidays: { region: 'DE-HE', includeChristmasEveAndNewYearsEve: true } })).status, 200);
  const cset = await req('GET', '/calendar');
  assert.ok(cset.body.includes('id="school-needs"></div>') && cset.body.includes('value="DE-HE" selected') && /id="c-xmas" checked/.test(cset.body));
  // school holidays: refresh (faked fetch) adds locked rows; PUT and DELETE on one answer 409
  const ref = JSON.parse((await req('POST', '/api/v1/calendar-events/school-holidays/refresh', J0, '{}')).body);
  assert.deepStrictEqual([ref.ok, ref.imported], [true, 1]);
  const school = calendar.listCalendarEvents().find((e) => e.source === 'schoolHolidays');
  assert.ok(school);
  assert.strictEqual((await req('PUT', `/api/v1/calendar-events/${school.id}`, J0, JSON.stringify({ name: 'x', startDate: '2026-07-27', endDate: '2026-09-07' }))).status, 409);
  assert.strictEqual((await req('DELETE', `/api/v1/calendar-events/${school.id}`, J0)).status, 409);
  assert.strictEqual((await req('POST', '/api/v1/calendar-events', J0, JSON.stringify({ name: 'Frei', startDate: '2026-10-12', endDate: '2026-10-19' }))).status, 201);
  assert.strictEqual((await req('POST', '/api/v1/calendar-events', J0, JSON.stringify({ name: 'Frei', startDate: '2026-10-12', endDate: '2026-10-01' }))).status, 400);
  assert.ok(/lock/.test(cmod.body) && cmod.body.includes("'schoolHolidays'"), 'school rows show the lock icon and have no edit buttons');

  // --- /migrate ---
  const mde = await req('GET', '/migrate');
  i18n.setHousehold('en');
  const men = await req('GET', '/migrate');
  i18n.setHousehold('de');
  assert.strictEqual(mde.status, 200);
  assert.ok(men.status === 200 && men.body.includes('Import old rules') && mde.body.includes('Alte Regeln importieren') && men.body.includes('id="import-legacy"'));
  assert.ok(mde.body.includes('id="import-legacy"') && mde.body.includes('id="import-legacy-file"') && mde.body.includes('/static/migrate.mjs') && mde.body.includes('data-help="page.system.migrate"'));
  assert.ok(mde.body.includes('id="import-progress"') && mde.body.includes('id="legacy-settings"') && /id="import-legacy-file" accept="\.db,\.sqlite,\.json,[^"]*application\/x-sqlite3" multiple/.test(mde.body), 'upload progress, settings box and the .db accept list');
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(mde.body), 'no inline script');
  const mmod = await req('GET', '/static/migrate.mjs');
  assert.ok(mmod.status === 200 && !mmod.body.includes('innerHTML'), 'migrate.mjs: no innerHTML');
  assert.ok(!fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/rules-editor.mjs'), 'utf8').includes('legacyBatches'), 'import logic left rules-editor.mjs');
  // deny case: password on, no session -> login page, no page content
  const J = { 'Content-Type': 'application/json' };
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  const denied = await req('GET', '/groups');
  assert.ok(denied.body.includes('type="password"') && !denied.body.includes('groups-root') && !denied.body.includes('Alle Lampen'));
  const vdenied = await req('GET', '/variables');
  assert.ok(vdenied.body.includes('type="password"') && !vdenied.body.includes('variables-root') && !vdenied.body.includes('Zähler'));
  const sdenied = await req('GET', '/schedules');
  assert.ok(sdenied.body.includes('type="password"') && !sdenied.body.includes('schedules-root') && !sdenied.body.includes('Morgens'));
  assert.strictEqual((await req('POST', '/api/v1/time-profiles', J0, JSON.stringify({ name: 'X', mode: 'daily', at: '07:00' }))).status, 401);
  const cdenied = await req('GET', '/calendar');
  assert.ok(cdenied.body.includes('type="password"') && !cdenied.body.includes('calendar-events') && !cdenied.body.includes('Sommerferien'));
  assert.strictEqual((await req('PUT', '/api/v1/settings/calendar', J0, JSON.stringify({ holidays: { region: '', includeChristmasEveAndNewYearsEve: false } }))).status, 401);
  assert.strictEqual((await req('POST', '/api/v1/calendar-events/school-holidays/refresh', J0, '{}')).status, 401);
  assert.strictEqual(calendar.settings().holidays.region, 'DE-HE');
  const vpost = await setv('vn', { value: 9 });
  assert.strictEqual(vpost.status, 401);
  assert.strictEqual(variables.get('vn').value, 2.5);
  server.close();
  console.log('core-pages-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
