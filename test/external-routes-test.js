'use strict';
// /external admin page and API (externalRoutes.js) plus the per-person external-access routes of the People tab: settings validation
// and deny cases, live apply, enable refused while the admin password is off, bans and the unban row, attack log filters and counts,
// generated password shown once, guests refused, password change revokes devices, 401 without a session, no inline script.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createExternalRoutes } = require('../lib/web/externalRoutes');
const { createPanelsRoutes } = require('../lib/web/panelsApi');
const { ExtGuard, load } = require('../lib/core/extGuard');
const i18n = require('../lib/core/i18n');

const realLog = console.log;
console.log = (...a) => { if (!String(a[0]).includes('AC-AUTH')) realLog(...a); }; // the guard prints one line per event
(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '482915' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const auth = createAuth({ db });
  const guard = new ExtGuard({ db });
  let applied = 0;
  let status = { running: false, reason: 'disabled', port: 9821 };
  const listener = { status: () => ({ ...status }), apply: async () => { applied += 1; const c = load(db); status = c.enabled ? { running: true, reason: null, port: c.port } : { running: false, reason: 'disabled', port: c.port }; return status; } };
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [
    createExternalRoutes({ db, guard, listener, auth, users, tlsDir: path.join(__dirname, 'no-such-tls'), reservedPorts: [8820, 8821, 9001, 9555] }),
    createPanelsRoutes({ users, panels, registry, ruleStore, variables, extGuard: guard })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  let cookie = '';
  const req = (method, p, body, ct = 'application/json') => new Promise((resolve, reject) => {
    const headers = { ...(method === 'GET' ? {} : { 'Content-Type': ct }), ...(cookie ? { Cookie: cookie } : {}) };
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject);
    r.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
  });
  const S = '/api/v1/settings/external';
  const stored = () => getSetting(db, 'external', null);
  const rows = (where = '1=1', ...a) => db.prepare(`SELECT * FROM auth_log WHERE ${where} ORDER BY id`).all(...a);

  // page: both languages, shell layout, no inline script, the Face ID warning, no log clear button
  const de = await req('GET', '/external');
  i18n.setHousehold('en');
  const en = await req('GET', '/external');
  i18n.setHousehold('de');
  assert.strictEqual(de.status, 200);
  assert.ok(de.body.includes('lang="de"') && en.body.includes('lang="en"') && de.body.includes('Zugang von außen') && en.body.includes('External access'));
  assert.ok(de.body.includes('nur mit Face ID') && !/<script(?![^>]*\ssrc=)/.test(de.body), 'Face ID warning, no inline script');
  assert.ok(de.body.includes('/static/external.mjs') && de.body.includes('class="fgrid"') && !/<label>/.test(de.body));
  for (const id of ['ext-enabled', 'ext-port', 'ext-unlock', 'ext-banMinutes', 'ext-allowlist', 'ext-hsts', 'ext-internalLanOnly', 'ext-save', 'ext-f-event', 'ext-f-ip', 'ext-f-day']) assert.ok(de.body.includes(`id="${id}"`), id);
  assert.ok(!de.body.includes('clear') && !de.body.includes('ext-log-clear'), 'no log clear control');
  assert.strictEqual((await req('GET', '/static/external.mjs')).status, 200);
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/external.mjs'), 'utf8');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML|eval\(/.test(src), 'textContent only');

  // settings: defaults, address as the server sees it, off by default
  const g = JSON.parse((await req('GET', S)).body);
  assert.strictEqual(g.settings.enabled, false);
  assert.strictEqual(g.settings.port, 9821);
  assert.strictEqual(g.adminPasswordOn, false);
  assert.ok(/127\.0\.0\.1/.test(g.address), 'own address');
  assert.deepStrictEqual(g.reserved, [8820, 8821, 9001, 9555]);

  // deny: enabling while the admin password is off (nothing stored, nothing applied)
  const off = await req('PUT', S, { enabled: true });
  assert.strictEqual(off.status, 409);
  assert.strictEqual(JSON.parse(off.body).code, 'external.adminPasswordOff');
  assert.strictEqual(stored(), null);
  assert.strictEqual(applied, 0);

  // admin password on, then sign in
  await req('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await req('POST', '/api/v1/auth/confirm', {});
  const anon = cookie;
  for (const [m, p, b] of [['GET', '/external'], ['GET', '/people'], ['GET', S], ['PUT', S, { enabled: true }], ['GET', '/api/v1/external/stats'], ['GET', '/api/v1/external/log'], ['POST', '/api/v1/external/bans/clear', { all: true }], ['POST', `/api/v1/users/${anna.id}/password`, { generate: true }], ['GET', `/api/v1/users/${anna.id}/devices`]]) {
    const r = await req(m, p, b);
    if (p === '/people') assert.ok(r.body.includes('type="password"') && !r.body.includes('users-card'), 'people page is the login screen'); else if (p === '/external') assert.ok(r.body.includes('type="password"') && !r.body.includes('ext-save'), 'page is the login screen'); else assert.strictEqual(r.status, 401, `${m} ${p}`);
  }
  assert.strictEqual(stored(), null, 'unauthenticated PUT did nothing');
  const li = await new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/login', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }, (res) => { res.resume(); res.on('end', () => resolve(res)); });
    r.on('error', reject);
    r.end('password=longenough');
  });
  assert.strictEqual(li.statusCode, 303);
  cookie = /ac_session=[0-9a-f]+/.exec(li.headers['set-cookie'][0])[0];
  assert.notStrictEqual(cookie, anon);
  assert.strictEqual(JSON.parse((await req('GET', S)).body).adminPasswordOn, true);

  // deny: validation. Every bad value is a 400 and leaves the stored row and the listener alone
  const bad = [{ port: 8821 }, { port: 8820 }, { port: 8000 }, { port: 8999 }, { port: 9001 }, { port: 9555 }, { port: 10000 }, { port: 9.5 }, { port: '9821' }, { port: null },
    { maxFails: 2 }, { maxFails: 21 }, { windowMin: 0 }, { resetHours: 721 }, { globalMax: 4 }, { globalWindowMin: 61 }, { globalBlockMin: 0 }, { devicePinFails: 2 }, { devicePinFails: 11 }, { deviceDays: 366 }, { sessionHours: 0 }, { logDays: 6 },
    { banMinutes: [60, 15] }, { banMinutes: [] }, { banMinutes: [0] }, { banMinutes: 'x' }, { allowlist: ['0.0.0.0/0'] }, { allowlist: ['10.0.0.0/7'] }, { allowlist: ['abc'] }, { allowlist: ['1.2.3.4/33'] }, { allowlist: 'x' },
    { unlock: 'always' }, { hsts: 'yes' }, { enabled: 1 }, { internalLanOnly: null }, { nope: 1 }];
  for (const b of bad) assert.strictEqual((await req('PUT', S, b)).status, 400, JSON.stringify(b));
  for (const raw of ['[]', 'null', '"x"', 'not json']) assert.strictEqual((await req('PUT', S, raw)).status, 400, raw);
  assert.strictEqual((await req('PUT', S, '{"port":9777}', 'text/plain')).status, 415, 'JSON only');
  assert.strictEqual(stored(), null);
  assert.strictEqual(applied, 0);

  // a valid change is stored whole, applied live and answered with the new status
  const ok = await req('PUT', S, { enabled: true, port: 9777, maxFails: 6, banMinutes: [10, 20], allowlist: ['203.0.113.0/24'], unlock: 'never', hsts: false, internalLanOnly: false });
  assert.strictEqual(ok.status, 200);
  const o = JSON.parse(ok.body);
  assert.strictEqual(applied, 1, 'applied live');
  assert.deepStrictEqual(o.status, { running: true, reason: null, port: 9777 });
  assert.strictEqual(o.settings.maxFails, 6);
  assert.deepStrictEqual(load(db), { ...load(db), enabled: true, port: 9777, maxFails: 6, banMinutes: [10, 20], allowlist: ['203.0.113.0/24'], unlock: 'never', hsts: false, internalLanOnly: false });
  assert.strictEqual((await req('PUT', S, { enabled: false })).status, 200, 'switching off is always possible');
  assert.strictEqual(applied, 2);
  assert.strictEqual(JSON.parse((await req('GET', S)).body).status.reason, 'disabled');
  await req('PUT', S, { enabled: false, maxFails: 3, banMinutes: [15, 60], allowlist: [], unlock: 'passkey', hsts: true, internalLanOnly: true, port: 9821 });

  // bans: three fails are enough now; the page API lists, clears one, clears all; clearing writes 'unban' reason 'admin'
  const ban = (ip) => { for (let i = 0; i < 3; i += 1) guard.fail(ip, 'bad_password', i === 0 ? anna.id : null); };
  ban('203.0.113.9');
  let st = JSON.parse((await req('GET', '/api/v1/external/stats')).body);
  assert.deepStrictEqual([st.fails24h, st.bans24h, st.activeBans], [3, 1, 1]);
  assert.deepStrictEqual(st.top, [{ ip: '203.0.113.9', n: 3 }]);
  assert.strictEqual(st.bans[0].ip, '203.0.113.9');
  assert.ok(guard.blockedFor('203.0.113.9') > 0);
  for (const b of [{}, { ip: '<script>' }, { ip: 5 }, [], { all: 'yes' }]) assert.strictEqual((await req('POST', '/api/v1/external/bans/clear', b)).status, 400, JSON.stringify(b));
  assert.strictEqual((await req('POST', '/api/v1/external/bans/clear', { ip: '198.51.100.1' })).status, 404, 'not banned');
  assert.strictEqual(rows("event = 'unban'").length, 0);
  assert.strictEqual((await req('POST', '/api/v1/external/bans/clear', { ip: '203.0.113.9' })).status, 200);
  const un = rows("event = 'unban'");
  assert.strictEqual(un.length, 1);
  assert.strictEqual(un[0].reason, 'admin');
  assert.strictEqual(un[0].ip, '203.0.113.9');
  assert.strictEqual(guard.blockedFor('203.0.113.9'), 0);
  ban('203.0.113.10');
  ban('203.0.113.11');
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/external/stats')).body).activeBans, 2);
  assert.deepStrictEqual(JSON.parse((await req('POST', '/api/v1/external/bans/clear', { all: true })).body), { cleared: 2 });
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/external/stats')).body).activeBans, 0);
  assert.strictEqual(rows("event = 'unban'").length, 3);

  // log: filters, counts, paging; the verified person is named, a bad filter is refused, there is no way to clear it
  const all = JSON.parse((await req('GET', '/api/v1/external/log')).body);
  assert.strictEqual(all.total, db.prepare('SELECT COUNT(*) n FROM auth_log').get().n);
  assert.strictEqual(all.rows[0].event, 'unban');
  assert.ok(all.rows.some((r) => r.person === 'Anna'), 'verified id resolves to the name');
  const bans = JSON.parse((await req('GET', '/api/v1/external/log?event=ban')).body);
  assert.strictEqual(bans.total, 3);
  assert.ok(bans.rows.every((r) => r.event === 'ban'));
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/external/log?ip=203.0.113.10')).body).total, 5, '3 fails + ban + unban');
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/external/log?ip=%3A%3Affff%3A203.0.113.10')).body).total, 5, 'mapped form');
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/external/log?event=fail&ip=203.0.113.10')).body).total, 3);
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(JSON.parse((await req('GET', `/api/v1/external/log?day=${today}`)).body).total >= 1 || new Date().getUTCHours() < 2);
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/external/log?day=2000-01-01')).body).total, 0);
  const p1 = JSON.parse((await req('GET', '/api/v1/external/log?limit=2&offset=0')).body);
  const p2 = JSON.parse((await req('GET', '/api/v1/external/log?limit=2&offset=2')).body);
  assert.strictEqual(p1.rows.length, 2);
  assert.ok(p1.rows[1].id > p2.rows[0].id, 'newest first, no overlap');
  for (const q of ['event=nope', 'ip=%3Cb%3E', 'day=yesterday', 'day=2026-1-1']) assert.strictEqual((await req('GET', `/api/v1/external/log?${q}`)).status, 400, q);
  const before = db.prepare('SELECT COUNT(*) n FROM auth_log').get().n;
  for (const [m, p] of [['POST', '/api/v1/external/log/clear'], ['DELETE', '/api/v1/external/log'], ['POST', '/api/v1/external/log']]) assert.ok((await req(m, p, m === 'POST' ? {} : undefined)).status >= 400, `${m} ${p}`);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM auth_log').get().n, before, 'log cannot be cleared from the page');

  // People tab backend: generated password is returned once and never again; devices and sessions go with a password change
  const P = `/api/v1/users/${anna.id}/password`;
  const gen = await req('POST', P, { generate: true });
  assert.strictEqual(gen.status, 200);
  const pw = JSON.parse(gen.body).password;
  assert.strictEqual(pw.length, 20);
  for (const [m, p] of [['GET', '/api/v1/users'], ['GET', `/api/v1/users/${anna.id}`], ['GET', `/api/v1/users/${anna.id}/devices`], ['GET', '/panels'], ['GET', '/people'], ['GET', S], ['GET', '/api/v1/external/log'], ['GET', '/external']]) {
    const r = await req(m, p);
    assert.ok(!r.body.includes(pw), `${p} returns the generated password`);
    assert.ok(!/password_hash|scrypt/i.test(r.body), `${p} leaks a hash`);
  }
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/users')).body).find((u) => u.id === anna.id).hasPassword, true);
  assert.ok(!(await req('POST', P, { password: 'x' })).body.includes('"password"'), 'a chosen password is not echoed');
  const d1 = users.createDevice(anna.id, { label: 'iPhone', days: 90 });
  users.createDevice(anna.id, { label: 'iPad', days: 90 });
  assert.strictEqual(JSON.parse((await req('GET', `/api/v1/users/${anna.id}/devices`)).body).length, 2);
  assert.strictEqual((await req('DELETE', `/api/v1/users/${anna.id}/devices/${d1.id}`)).status, 200);
  assert.strictEqual(users.devicesOf(anna.id).length, 1, 'per-device revoke');
  assert.strictEqual((await req('POST', P, { generate: true })).status, 200);
  assert.strictEqual(users.devicesOf(anna.id).length, 0, 'new password revokes all devices');
  assert.ok(rows("event = 'device_revoked' AND reason = 'password_changed'").length >= 1);
  assert.strictEqual((await req('DELETE', P)).status, 200);
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/users')).body).find((u) => u.id === anna.id).hasPassword, false);
  // guests have no external access
  const gp = await req('POST', `/api/v1/users/${gast.id}/password`, { generate: true });
  assert.strictEqual(gp.status, 400);
  assert.ok(!('password' in JSON.parse(gp.body)));
  assert.strictEqual((await req('POST', `/api/v1/users/${gast.id}/password`, { password: 'Correct-Horse-Battery-9' })).status, 400);
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/users')).body).find((u) => u.id === gast.id).hasPassword, false);

  // browser module and People tab: textContent only, no password through the status line, guests get no controls
  const pm = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/panels.mjs'), 'utf8');
  const box = pm.slice(pm.indexOf('function extBox'), pm.indexOf('function renderUsers'));
  assert.ok(box.length > 500 && !/innerHTML|insertAdjacentHTML/.test(box), 'extBox exists and uses el()');
  assert.ok(!/say\(/.test(box) && /readonly: true/.test(box) && /r\.data\.password/.test(box), 'password only in the readonly field');
  assert.ok(/u\.role !== 'guest'\) body\.append\([^\n]*extBox/.test(pm), 'guest rows get no external-access fold');
  // shared internal addresses: no allowlist entry (DENY), shown in the stats, clear-all also ends account waits
  for (const al of [['10.88.0.0/16'], ['192.168.1.5']]) assert.strictEqual((await req('PUT', S, { allowlist: al })).status, 400, JSON.stringify(al));
  guard.fail('10.88.0.46', 'bad_password');
  assert.ok(JSON.parse((await req('GET', '/api/v1/external/stats')).body).shared.includes('10.88.0.46'));
  for (let i = 0; i < 3; i += 1) guard.nameFail('Anna');
  assert.ok(guard.nameWait('Anna') > 0);
  assert.strictEqual(JSON.parse((await req('GET', '/api/v1/external/stats')).body).nameWaits, 1);
  await req('POST', '/api/v1/external/bans/clear', { all: true });
  assert.strictEqual(guard.nameWait('Anna'), 0);
  server.close();
  console.log('external-routes: ok');
})().catch((e) => { console.error(e); process.exit(1); });
