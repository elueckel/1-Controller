'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createCoreRoutes } = require('../lib/web/coreApi');
const { createUsage } = require('../lib/core/usage');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', [{ deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: 'A', value: false }]);
  const eid = registry.idFor('hm', 'A', 1, 'on');
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const calendar = new Calendar({ db });
  const notify = new Notify({ db });
  const rulesList = [];
  const zonesList = [];
  const usage = createUsage({ ruleStore: { cachedList: () => rulesList }, panels: { list: () => [] }, climate: { zoneStore: { list: () => zonesList } }, notify });
  // offline: the school-holiday refresh never reaches the real API
  const SCHOOL = [{ startDate: '2026-07-27', endDate: '2026-09-07', name: [{ language: 'DE', text: 'Sommerferien' }] }];
  const fetchJson = async () => SCHOOL;
  const routes = [createCoreRoutes({ calendar, variables: new Variables({ db, bus }), groups: new Groups({ db, registry }), notify, usage, fetchJson })];
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, path, obj, raw) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d.startsWith('{') || d.startsWith('[') ? JSON.parse(d) : d }));
    });
    r.on('error', reject);
    r.end(raw !== undefined ? raw : obj === undefined ? undefined : JSON.stringify(obj));
  });

  // [prefix, valid body, updated body, invalid bodies]
  const cases = [
    ['/api/v1/variables', { name: 'T', type: 'number', value: '1,5' }, { name: 'T', type: 'number', value: '2' }, [{ name: 'T', type: 'x' }, { name: '', type: 'string' }, { name: 'T', type: 'number', value: 'abc' }]],
    ['/api/v1/groups', { name: 'G', kind: 'switch', members: [eid] }, { name: 'G2', kind: 'switch', members: [] }, [{ name: 'G', kind: 'dimmer', members: [eid] }, { name: 'G', kind: 'switch', members: ['nope'] }, { name: 'G', kind: 'switch' }]],
    ['/api/v1/time-profiles', { name: 'P', mode: 'daily', at: '20:00', days: [1, 2] }, { name: 'P', mode: 'daily', at: '21:00' }, [{ name: 'P', mode: 'daily', at: '25:00' }, { mode: 'daily' }, { name: 'P', mode: 'every', everyMin: 0 }]],
    ['/api/v1/calendar-events', { name: 'E', category: 'c', startDate: '2026-10-12', endDate: '2026-10-19' }, { name: 'E', startDate: '2026-10-12', endDate: '2026-10-20' }, [{ name: 'E', startDate: '12.10.2026', endDate: '2026-10-19' }, { name: 'E', startDate: '2026-10-12', endDate: '2026-10-01' }]],
    ['/api/v1/push-users', { name: 'U', key: 'k1' }, { name: 'U', key: 'k2' }, [{ name: 'U' }, { key: 'k' }]],
    ['/api/v1/push-groups', { name: 'PG', members: [] }, { name: 'PG', members: ['u'] }, [{ name: 'PG', members: 'x' }]],
  ];
  for (const [prefix, ok, upd, invalid] of cases) {
    assert.deepStrictEqual((await call('GET', prefix)).body, [], prefix);
    const created = await call('POST', prefix, ok);
    assert.strictEqual(created.status, 201, prefix);
    const { id } = created.body;
    assert.ok(id, prefix);
    assert.strictEqual((await call('GET', prefix)).body.length, 1);
    const put = await call('PUT', `${prefix}/${id}`, upd);
    assert.strictEqual(put.status, 200, prefix);
    assert.strictEqual(put.body.id, id);
    assert.strictEqual((await call('GET', prefix)).body.length, 1, 'update, not duplicate');
    for (const b of invalid) {
      const r = await call('POST', prefix, b);
      assert.strictEqual(r.status, 400, `${prefix} ${JSON.stringify(b)}`);
      assert.ok(r.body.error);
    }
    assert.strictEqual((await call('POST', prefix, undefined, '{nope')).status, 400);
    assert.strictEqual((await call('PUT', `${prefix}/missing`, ok)).status, 404);
    assert.strictEqual((await call('PUT', `${prefix}/${id}`, invalid[invalid.length - 1])).status, 400);
    assert.strictEqual((await call('DELETE', `${prefix}/${id}`)).status, 200);
    assert.deepStrictEqual((await call('GET', prefix)).body, []);
    assert.strictEqual((await call('DELETE', `${prefix}/${id}`)).status, 404);
  }

  // F12: push user keys are never returned; a blank key on update keeps the stored one
  const pu = await call('POST', '/api/v1/push-users', { name: 'K', key: 'topic-secret' });
  assert.deepStrictEqual(pu.body, { id: pu.body.id, name: 'K', hasKey: true });
  assert.ok(!JSON.stringify((await call('GET', '/api/v1/push-users')).body).includes('topic-secret'));
  assert.strictEqual((await call('PUT', `/api/v1/push-users/${pu.body.id}`, { name: 'K2', key: '' })).body.name, 'K2');
  assert.strictEqual(notify.getPushUser(pu.body.id).key, 'topic-secret');
  assert.strictEqual((await call('POST', '/api/v1/push-users', { name: 'NoKey', key: '' })).status, 400);
  await call('PUT', `/api/v1/push-users/${pu.body.id}`, { name: 'K2', key: 'rotated' });
  assert.strictEqual(notify.getPushUser(pu.body.id).key, 'rotated');
  await call('DELETE', `/api/v1/push-users/${pu.body.id}`);

  // settings/calendar and calendar/today
  assert.strictEqual((await call('GET', '/api/v1/settings/calendar')).body.seasons.springStartMonth, 3);
  const put = await call('PUT', '/api/v1/settings/calendar', { holidays: { region: 'DE-BY', includeChristmasEveAndNewYearsEve: true } });
  assert.strictEqual(put.body.holidays.region, 'DE-BY');
  assert.strictEqual((await call('PUT', '/api/v1/settings/calendar', { location: { source: 'moon' } })).status, 400);
  const today = (await call('GET', '/api/v1/calendar/today')).body;
  assert.ok(['spring', 'summer', 'autumn', 'winter'].includes(today.season));
  assert.strictEqual(today.holidayRegion, 'DE-BY');
  assert.ok(Number.isInteger(today.nowMinute));
  assert.strictEqual((await call('POST', '/api/v1/calendar-events/school-holidays/refresh', {})).status, 200);

  // settings/notify: pass is never returned, an empty pass keeps the stored one
  let n = (await call('GET', '/api/v1/settings/notify')).body;
  assert.strictEqual(n.push.serverUrl, 'https://ntfy.sh');
  assert.strictEqual(n.smtp.hasPass, false);
  n = (await call('PUT', '/api/v1/settings/notify', { smtp: { host: 'smtp.example.com', port: 587, user: 'u', pass: 'secret' } })).body;
  assert.strictEqual(n.smtp.pass, '');
  assert.strictEqual(n.smtp.hasPass, true);
  assert.strictEqual(notify.settings().smtp.pass, 'secret');
  // F3: a stored password is not reused for another server
  assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { smtp: { host: 'smtp2.example.com', pass: '' } })).status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { smtp: { port: 25, pass: '' } })).status, 400);
  assert.strictEqual(notify.settings().smtp.host, 'smtp.example.com');
  n = (await call('PUT', '/api/v1/settings/notify', { smtp: { host: 'smtp2.example.com', pass: 'secret' } })).body;
  assert.strictEqual(n.smtp.host, 'smtp2.example.com');
  assert.strictEqual(n.smtp.hasPass, true);
  assert.strictEqual(notify.settings().smtp.pass, 'secret');
  assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { smtp: { port: 'x' } })).status, 400);
  // a stored ntfy key is not sent to another server: the keys must be re-entered
  notify.savePushUser({ id: 'nk', name: 'Phone', key: 'topic-fake' });
  assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { push: { serverUrl: 'https://ntfy.example.com' } })).status, 400);
  assert.strictEqual(notify.settings().push.serverUrl, 'https://ntfy.sh');
  assert.strictEqual(notify.getPushUser('nk').key, 'topic-fake');
  assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { push: { serverUrl: 'https://ntfy.example.com', clearKeys: true } })).status, 200);
  assert.strictEqual(notify.getPushUser('nk').key, '');
  assert.strictEqual(notify.settings().push.clearKeys, undefined);
  notify.deletePushUser('nk');
  notify.setSettings({ ...notify.settings(), push: { serverUrl: 'https://ntfy.sh' } });
  assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { push: { serverUrl: 'ftp://x' } })).status, 400);
  // M3: userinfo, whitespace, query, fragment are refused and the stored server stays; a trailing slash is normalised
  for (const u of ['https://user:pw@ntfy.example.com', 'https://ntfy.example.com/a b', 'https://ntfy.example.com/?k=FAKE-NTFY-KEY', 'https://ntfy.example.com/#x', 'https://ntfy.example.com?', 'javascript:alert(1)']) {
    assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { push: { serverUrl: u } })).status, 400, u);
    assert.strictEqual(notify.settings().push.serverUrl, 'https://ntfy.sh');
  }
  assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { push: { serverUrl: 'http://192.168.1.5:8080/' } })).status, 200);
  assert.strictEqual(notify.settings().push.serverUrl, 'http://192.168.1.5:8080');
  notify.setSettings({ ...notify.settings(), push: { serverUrl: 'https://ntfy.sh' } });
  // M4: a stored URL that is not in normal form must not count as a server change on an SMTP-only save
  notify.setSettings({ ...notify.settings(), push: { serverUrl: 'https://NTFY.example.com:443/' } });
  notify.savePushUser({ id: 'nk2', name: 'Tab', key: 'topic-fake-2' });
  assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { smtp: { from: 'home@example.com' } })).status, 200);
  assert.strictEqual(notify.getPushUser('nk2').key, 'topic-fake-2');
  assert.strictEqual((await call('PUT', '/api/v1/settings/notify', { push: { serverUrl: 'https://other.example.com' } })).status, 400);
  assert.strictEqual(notify.getPushUser('nk2').key, 'topic-fake-2');
  notify.deletePushUser('nk2');
  notify.setSettings({ ...notify.settings(), push: { serverUrl: 'https://ntfy.sh' } });

  // in-use protection: deny cases (nothing is deleted or changed)
  const gid = (await call('POST', '/api/v1/groups', { name: 'G', kind: 'switch', members: [eid] })).body.id;
  rulesList.push({ id: 'r1', name: 'Rule One', triggers: [{ type: 'time' }], branches: [{ conditions: [{ kind: 'device', entityId: gid }], actions: [] }] });
  let r = await call('DELETE', `/api/v1/groups/${gid}`);
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.code, 'inUse');
  assert.deepStrictEqual(r.body.usedBy, [{ type: 'rule', name: 'Rule One', href: '/rules#rule=r1' }]);
  assert.ok((await call('GET', '/api/v1/groups')).body.some((g) => g.id === gid), 'group still exists');
  r = await call('PUT', `/api/v1/groups/${gid}`, { name: 'G', kind: 'dimmer', members: [] });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.code, 'inUse.kind');
  assert.strictEqual((await call('PUT', `/api/v1/groups/${gid}`, { name: 'G renamed', kind: 'switch', members: [eid] })).status, 200);
  // L12: lock groups are refused on create and on update
  assert.strictEqual((await call('POST', '/api/v1/groups', { name: 'Doors', kind: 'lock', members: [] })).status, 400);
  assert.strictEqual((await call('POST', '/api/v1/groups', { name: 'Doors', kind: 'lock', members: [eid] })).status, 400);
  assert.strictEqual((await call('PUT', `/api/v1/groups/${gid}`, { name: 'G', kind: 'lock', members: [] })).status, 400);
  // kind allow-list, member dedupe, scene-only use blocks a kind change
  for (const kind of ['contact', 'button', '', '__proto__']) {
    r = await call('POST', '/api/v1/groups', { name: 'Odd', kind, members: [] });
    assert.strictEqual(r.status, 400, `kind ${kind}`);
  }
  assert.match((await call('POST', '/api/v1/groups', { name: 'Odd', kind: 'contact', members: [] })).body.error, /kind must be switch, dimmer, colour, shutter or setpoint/);
  const nGroups = (await call('GET', '/api/v1/groups')).body.length;
  registry.sync('hm', [{ deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: 'A', value: false }, { deviceId: 'LK', channelIndex: 1, field: 'lockState', capability: 'lock', name: 'Door', value: 'LOCKED' }]);
  const lockEid = registry.idFor('hm', 'LK', 1, 'lockState');
  assert.ok(lockEid);
  assert.strictEqual((await call('POST', '/api/v1/groups', { name: 'Mixed', kind: 'switch', members: [eid, lockEid] })).status, 400);
  assert.strictEqual((await call('GET', '/api/v1/groups')).body.length, nGroups, 'nothing saved');
  const dd = (await call('POST', '/api/v1/groups', { name: 'Dup', kind: 'switch', members: [eid, eid] })).body;
  assert.deepStrictEqual(dd.members, [eid]);
  rulesList.push({ id: 'r2', name: 'Scene Two', triggers: [{ type: 'manual' }], branches: [{ actions: [{ type: 'set', entityId: dd.id }] }] });
  r = await call('PUT', `/api/v1/groups/${dd.id}`, { name: 'Dup', kind: 'dimmer', members: [] });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.code, 'inUse.kind');
  const un = (await call('POST', '/api/v1/groups', { name: 'Unused', kind: 'switch', members: [] })).body.id;
  assert.strictEqual((await call('DELETE', `/api/v1/groups/${un}`)).status, 200);

  const vid = (await call('POST', '/api/v1/variables', { name: 'V', type: 'number', value: '1' })).body.id;
  rulesList.push({ id: 'r2', name: 'Var rule', triggers: [{ type: 'event', entityId: `var:${vid}` }], branches: [] });
  assert.strictEqual((await call('DELETE', `/api/v1/variables/${vid}`)).status, 409);
  assert.strictEqual((await call('GET', '/api/v1/variables')).body.length, 1);

  const tp = (await call('POST', '/api/v1/time-profiles', { name: 'TP', mode: 'daily', at: '06:00' })).body.id;
  zonesList.push({ id: 'z1', name: 'Zone', switchPoints: [{ profileId: tp }] });
  assert.strictEqual((await call('DELETE', `/api/v1/time-profiles/${tp}`)).status, 409);
  r = await call('PUT', `/api/v1/time-profiles/${tp}`, { name: 'TP', mode: 'interval', everyMin: 5 });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.code, 'inUse.mode');
  assert.strictEqual((await call('GET', `/api/v1/time-profiles`)).body[0].mode, 'daily');
  // new profiles: once and unknown modes are refused, the other rule modes work
  assert.strictEqual((await call('POST', '/api/v1/time-profiles', { name: 'O', mode: 'once', at: '06:00', date: '2026-12-01' })).status, 400);
  assert.strictEqual((await call('POST', '/api/v1/time-profiles', { name: 'O', mode: 'weekly', at: '06:00' })).status, 400);
  assert.strictEqual((await call('POST', '/api/v1/time-profiles', { name: 'Y', mode: 'yearly', at: '06:00', month: 12, day: 24 })).status, 201);
  assert.strictEqual((await call('POST', '/api/v1/time-profiles', { name: 'Y', mode: 'yearly', at: '06:00', month: 13, day: 24 })).status, 400);
  // onHoliday: stored trimmed; absent/null/both false -> dropped; everything else refused
  {
    const P = (extra, o = {}) => call('POST', '/api/v1/time-profiles', { name: 'H', mode: 'daily', at: '06:00', ...o, ...extra });
    let h = await P({ onHoliday: { school: true, public: false, at: '09:30' } });
    assert.strictEqual(h.status, 201);
    assert.deepStrictEqual(h.body.onHoliday, { school: true, public: false, at: '09:30' });
    h = await P({ onHoliday: { public: true, at: '' } });
    assert.deepStrictEqual(h.body.onHoliday, { school: false, public: true }, 'empty at = skip');
    for (const ok of [undefined, null, { school: false, public: false }, { school: false, public: false, at: '09:00' }]) {
      const r = await P(ok === undefined ? {} : { onHoliday: ok });
      assert.strictEqual(r.status, 201);
      assert.ok(!('onHoliday' in r.body), 'dropped');
    }
    assert.strictEqual((await P({ onHoliday: { school: true }, }, { mode: 'interval', everyMin: 5, at: undefined })).status, 201, 'interval skip is fine');
    for (const bad of [{ school: true, at: '25:00' }, { school: true, at: '9' }, { school: 'yes' }, { school: true, extra: 1 }, [], 'x', { school: true, at: 5 }]) {
      assert.strictEqual((await P({ onHoliday: bad })).status, 400, JSON.stringify(bad));
    }
    assert.strictEqual((await P({ onHoliday: { school: true, at: '09:00' } }, { mode: 'interval', everyMin: 5, at: undefined })).status, 400, 'at with interval refused');
  }

  const pu1 = (await call('POST', '/api/v1/push-users', { name: 'PU', key: 'k' })).body.id;
  const pg1 = (await call('POST', '/api/v1/push-groups', { name: 'PG1', members: [pu1] })).body.id;
  r = await call('DELETE', `/api/v1/push-users/${pu1}`);
  assert.strictEqual(r.status, 409);
  assert.deepStrictEqual(r.body.usedBy.map((u) => u.type), ['pushGroup']);
  assert.ok(notify.getPushUser(pu1));
  assert.strictEqual((await call('DELETE', `/api/v1/push-groups/${pg1}`)).status, 200);
  assert.strictEqual((await call('DELETE', `/api/v1/push-users/${pu1}`)).status, 200);

  // school-holiday rows are automatic; manual rows stay editable
  assert.strictEqual((await call('POST', '/api/v1/calendar-events/school-holidays/refresh', {})).body.imported, 1);
  const auto = (await call('GET', '/api/v1/calendar-events')).body.find((e) => e.source === 'schoolHolidays');
  assert.ok(/^school-[0-9a-f]{16}$/.test(auto.id));
  r = await call('PUT', `/api/v1/calendar-events/${auto.id}`, { name: 'X', startDate: auto.startDate, endDate: auto.endDate });
  assert.strictEqual(r.status, 409);
  assert.strictEqual(r.body.code, 'calendar.auto');
  assert.strictEqual((await call('DELETE', `/api/v1/calendar-events/${auto.id}`)).status, 409);
  assert.ok(calendar.getCalendarEvent(auto.id), 'school row untouched');
  const man = (await call('POST', '/api/v1/calendar-events', { name: 'M', startDate: '2026-10-12', endDate: '2026-10-13' })).body.id;
  rulesList.push({ id: 'r3', name: 'Event rule', triggers: [{ type: 'manual' }], branches: [{ conditions: [{ kind: 'calendarEvent', eventId: man }], actions: [] }] });
  assert.strictEqual((await call('DELETE', `/api/v1/calendar-events/${man}`)).status, 409);
  rulesList.pop();
  assert.strictEqual((await call('PUT', `/api/v1/calendar-events/${man}`, { name: 'M2', startDate: '2026-10-12', endDate: '2026-10-14' })).status, 200);
  assert.strictEqual((await call('DELETE', `/api/v1/calendar-events/${man}`)).status, 200);

  // region must be a known code
  assert.strictEqual((await call('PUT', '/api/v1/settings/calendar', { holidays: { region: 'XX', includeChristmasEveAndNewYearsEve: true } })).status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/settings/calendar', { holidays: { region: '', includeChristmasEveAndNewYearsEve: true } })).status, 200);
  assert.strictEqual((await call('PUT', '/api/v1/settings/calendar', { holidays: { region: 'DE-BY', includeChristmasEveAndNewYearsEve: true } })).status, 200);
  const loc = (await call('GET', '/api/v1/calendar/today')).body.location;
  assert.deepStrictEqual(Object.keys(loc).sort(), ['fallback', 'latitude', 'longitude', 'timeZoneId']);

  // GET /usage
  const u = (await call('GET', '/api/v1/usage?kind=group')).body;
  assert.ok(Object.keys(u).includes(gid)); // usage.counts also lists non-group entity ids (var:..); harmless, the UI looks up by id
  assert.strictEqual(u[gid][0].name, 'Rule One');
  assert.ok(Object.keys((await call('GET', '/api/v1/usage?kind=variable')).body).includes(vid));
  assert.strictEqual((await call('GET', '/api/v1/usage?kind=bogus')).status, 400);
  assert.strictEqual((await call('GET', '/api/v1/usage')).status, 400);

  // password on and no session: both routes answer 401 and nothing is deleted
  {
    const pdb = openDb(':memory:');
    const pcal = new Calendar({ db: pdb });
    const pgroups = new Groups({ db: pdb, registry });
    pgroups.save({ id: 'pg', name: 'G', kind: 'switch', members: [] });
    const psrv = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db: pdb }), captureFile: null, routes: [createCoreRoutes({ calendar: pcal, variables: new Variables({ db: pdb, bus }), groups: pgroups, notify: new Notify({ db: pdb }), usage })] });
    await new Promise((res) => psrv.listen(0, '127.0.0.1', res));
    const pcall = (method, path, body) => new Promise((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port: psrv.address().port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      q.on('error', reject);
      q.end(body);
    });
    await pcall('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await pcall('POST', '/api/v1/auth/confirm', '{}');
    assert.strictEqual(await pcall('DELETE', '/api/v1/groups/pg'), 401);
    assert.strictEqual(await pcall('GET', '/api/v1/usage?kind=group'), 401);
    assert.ok(pgroups.get('pg'));
    psrv.close();
  }

  assert.strictEqual((await call('GET', '/api/v1/nothing')).status, 404);
  server.close();
  console.log('core-api-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
