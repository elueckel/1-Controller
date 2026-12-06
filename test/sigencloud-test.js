'use strict';
// Sigenergy cloud connector (read-only, opt-in): parsing, allowlist, rate limits, token, lock, publish, secrets, routes. Injected fetch/now/rand, no network.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { req } = require('../lib/core/acme');
const { createRouter } = require('../lib/connectors/contract');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { SigenCloud, parseData, num, DEFAULTS, HOSTS, CloudError } = require('../lib/connectors/sigenergy/cloud');
const { createSigenergyRoutes, validCloud } = require('../lib/connectors/sigenergy/routes');

const USER = 'fake-user-77';
const PASS = 'fake-pass-9921';
const T0 = 1700000000000;
const ok = (data) => ({ code: 0, msg: 'success', data: JSON.stringify(data) });
const FLOW = { pvPower: '2.5', gridPower: -0.4, loadPower: 3, batteryPower: 0.5, batterySoc: '80', acPower: 1.2, evPower: 0, heatPumpPower: 0 };
const DEVICES = [{ deviceType: 'ACCharger', serialNumber: 'WB123', model: 'EVAC' }, { deviceType: 'Inverter', serialNumber: 'INV9' }];

// fake cloud: handler(call) may return a response spec { status, body } or throw (network error); default answers are fine
function mk(over = {}) {
  const st = { t: T0, calls: [], logs: [], pubs: [], flow: FLOW, expiresIn: 43200, ...over };
  const respond = (c) => {
    if (st.handler) { const r = st.handler(c); if (r) return r; }
    if (c.path === '/openapi/auth/login/password') return { body: ok({ accessToken: 'tok-secret-1', expiresIn: st.expiresIn }) };
    if (c.path === '/openapi/system') return { body: ok([{ systemId: 'SYS1', systemName: 'Home' }]) };
    if (/\/energyFlow$/.test(c.path)) return { body: ok(st.flow) };
    if (/\/devices$/.test(c.path)) return { body: ok(DEVICES) };
    return { status: 404, body: '{}' };
  };
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    const c = { url, host: u.host, path: u.pathname, method: opts.method, opts, body: opts.body };
    st.calls.push(c);
    const r = respond(c);
    const text = typeof r.body === 'string' ? r.body : JSON.stringify(r.body);
    return { status: r.status || 200, headers: { get: () => null }, text: async () => text };
  };
  const db = st.db || openDb(':memory:');
  const cloud = new SigenCloud({ db, publish: (i, o) => st.pubs.push({ items: i, o }), log: (m) => st.logs.push(m), now: () => st.t, fetchImpl, rand: () => 0, getRoom: () => 'Cellar' });
  st.db = db; st.cloud = cloud; st.fetchImpl = fetchImpl;
  st.n = (re) => st.calls.filter((c) => re.test(c.path)).length;
  st.enable = (extra = {}) => cloud.saveSettings(validCloud({ enabled: true, username: USER, password: PASS, systemId: 'SYS1', ...extra }, cloud.settings()));
  return st;
}
const mkOn = (over) => { const s = mk(over); s.enable(); return s; };
const last = (s) => s.pubs[s.pubs.length - 1].items;
const val = (items, f) => items.find((i) => i.field === f);

(async () => {
  // --- parsing
  assert.deepStrictEqual(parseData({ code: 0, data: '{"a":1}' }), { a: 1 }, 'data as JSON string');
  assert.deepStrictEqual(parseData({ code: 0, data: { a: 1 } }), { a: 1 }, 'data as object');
  assert.deepStrictEqual(parseData({ code: '0', data: '[1,2]' }), [1, 2]);
  for (const bad of [null, 'x', [], { code: 0, data: '{oops' }]) assert.throws(() => parseData(bad), (e) => e.code === 'cloud.parse');
  assert.throws(() => parseData({ code: 1, msg: 'nope' }), (e) => e.code === 'cloud.http');
  assert.strictEqual(num('12.5'), 12.5); assert.strictEqual(num(''), null); assert.strictEqual(num(null), null); assert.strictEqual(num('abc'), null); assert.strictEqual(num(0), 0);

  // --- off by default: no fetch at all
  { const s = mk(); await s.cloud.tick(); assert.strictEqual(s.calls.length, 0); assert.strictEqual(s.cloud.status().state, 'off'); assert.strictEqual(s.cloud.settings().enabled, false); assert.strictEqual(s.pubs.length, 0); }

  // --- allowlist, scheduling, rate guard (one full scenario)
  const s = mkOn();
  await s.cloud.tick();
  assert.deepStrictEqual(s.calls.map((c) => `${c.method} ${c.path}`), ['POST /openapi/auth/login/password', 'GET /openapi/systems/SYS1/energyFlow', 'GET /openapi/system/SYS1/devices']);
  for (const c of s.calls) { assert.ok(c.url.startsWith('https://openapi-eu.sigencloud.com/openapi/')); assert.strictEqual(c.opts.redirect, 'error'); }
  assert.ok(s.calls[1].opts.headers.Authorization === 'Bearer tok-secret-1' && !s.calls[0].opts.headers.Authorization);
  s.t = T0 + 299000; await s.cloud.tick();
  assert.strictEqual(s.n(/energyFlow/), 1, '299 s: no second flow call');
  s.t = T0 + 331000; await s.cloud.tick();
  assert.strictEqual(s.n(/energyFlow/), 2, '331 s: second flow call');
  assert.strictEqual(s.n(/login/), 1, 'token reused across ticks');
  assert.strictEqual(s.n(/devices/), 1, 'devices only once a day');
  s.t = T0 + 25 * 3600000; await s.cloud.tick();
  assert.strictEqual(s.n(/devices/), 2, 'devices again after 24 h');
  assert.ok(s.calls.every((c) => c.host === 'openapi-eu.sigencloud.com'));
  // direct guard: the local limit applies to every caller, also the admin test
  await assert.rejects(s.cloud._call('flow', 'SYS1'), (e) => e.code === 'cloud.tooSoon');
  // closed endpoint list and system id check
  for (const k of ['instruction', 'v1', 'constructor', '__proto__', '']) await assert.rejects(s.cloud._call(k, 'SYS1'), /endpoint not allowed/);
  for (const id of ['a/b', '..', 'x?y', '', 'a b', 'x'.repeat(65), 'é']) await assert.rejects(s.cloud._call('flow', id), /bad system id/);
  assert.throws(() => validCloud({ systemId: '../x' }, DEFAULTS), /systemId/);
  // acme req(): http, explicit port, foreign host, userinfo are refused before any fetch
  let hits = 0;
  const f = async () => { hits++; return { status: 200, headers: { get: () => null }, text: async () => '{}' }; };
  for (const u of ['http://openapi-eu.sigencloud.com/openapi/system', 'https://openapi-eu.sigencloud.com:8443/openapi/system', 'https://evil.example/openapi/system', 'https://openapi-eu.sigencloud.com@evil.example/', 'https://u:p@openapi-eu.sigencloud.com/x']) await assert.rejects(req(f, u, { hosts: HOSTS, method: 'GET' }), u);
  assert.strictEqual(hits, 0);
  // static check of the source
  const src = fs.readFileSync(path.join(__dirname, '../lib/connectors/sigenergy/cloud.js'), 'utf8');
  assert.ok(!/instruction/i.test(src) && !/\/\/api-eu\./.test(src) && !/rejectUnauthorized|NODE_TLS_REJECT|dispatcher/.test(src) && !/\.send\(/.test(src) && !/\bsend\s*\(/.test(src));
  assert.strictEqual((src.match(/fetchImpl\(/g) || []).length, 0, 'fetchImpl is only handed to req()');
  assert.ok(src.includes("method: 'POST'") === false && /'POST', \(\) => '\/openapi\/auth\/login\/password'/.test(src));
  assert.ok(!new SigenCloud({ db: openDb(':memory:'), publish() {} }).send, 'no send method');
  // router: a command to a sigencloud entity is refused
  assert.throws(() => createRouter([{ id: 'sigencloud' }])({ connector: 'sigencloud' }, {}, {}), /accepts no commands/);

  // --- rate: "Access restriction" backs off, the backoff grows, nothing in between
  {
    const r = mkOn({ handler: (c) => (/energyFlow/.test(c.path) ? { body: { code: 1, msg: 'Access restriction' } } : null) });
    await r.cloud.tick();
    let n = r.n(/energyFlow/);
    assert.strictEqual(r.cloud.status().state, 'rate'); assert.strictEqual(r.cloud.status().errorCode, 'cloud.rate');
    assert.ok(r.cloud.status().nextAt >= r.t + 600000);
    const first = r.cloud.status().nextAt - r.t;
    r.t += 300000; await r.cloud.tick(); assert.strictEqual(r.n(/energyFlow/), n, 'nothing during the backoff');
    r.t = r.cloud.status().nextAt; await r.cloud.tick();
    assert.ok(r.cloud.status().nextAt - r.t > first, 'backoff grows');
    assert.ok(r.cloud.status().nextAt - r.t <= 3600000);
    assert.strictEqual(r.pubs.length, 0, 'nothing published before a first success');
  }
  // admin test: cached 5 minutes, then the guard
  {
    const r = mkOn();
    const a = await r.cloud.test();
    assert.ok(a.ok && a.systems[0].systemId === 'SYS1' && a.systems[0].name === 'Home');
    const b = await r.cloud.test();
    assert.ok(b.ok); assert.strictEqual(r.n(/^\/openapi\/system$/), 1, 'two tests, one call');
    r.cloud.systemsAt = 0;
    const c = await r.cloud.test();
    assert.ok(!c.ok && c.error === 'cloud.tooSoon'); assert.strictEqual(r.n(/^\/openapi\/system$/), 1);
  }

  // --- token: re-login before it expires; 401 drops it without a second flow call
  {
    const r = mkOn({ expiresIn: 3600 });
    await r.cloud.tick();
    r.t = T0 + 3301000; await r.cloud.tick();
    assert.strictEqual(r.n(/login/), 2, 'new login 5 min before expiry'); assert.strictEqual(r.n(/energyFlow/), 2);
  }
  {
    let deny = true;
    const r = mkOn({ handler: (c) => (deny && /energyFlow/.test(c.path) ? { status: 401, body: '{}' } : null) });
    await r.cloud.tick();
    assert.strictEqual(r.n(/energyFlow/), 1, 'no retry in the same tick'); assert.strictEqual(r.n(/login/), 1); assert.strictEqual(r.cloud.status().state, 'error');
    assert.strictEqual(r.cloud.token, null);
    deny = false;
    r.t = r.cloud.status().nextAt; await r.cloud.tick();
    assert.strictEqual(r.n(/login/), 2, 'exactly one new login'); assert.strictEqual(r.n(/energyFlow/), 2); assert.strictEqual(r.cloud.status().state, 'ok');
    assert.strictEqual(getSetting(r.db, 'sigencloud.block', {}).at || 0, 0, 'a 401 on data does not lock');
  }

  // --- lock after a rejected login (persistent)
  {
    let reject = true;
    const r = mkOn({ handler: (c) => (reject && /login/.test(c.path) ? { status: 401, body: { code: 1, msg: `bad ${PASS}` } } : null) });
    await r.cloud.tick();
    assert.strictEqual(r.cloud.status().state, 'locked'); assert.strictEqual(r.calls.length, 1);
    for (let i = 1; i <= 3; i++) { r.t += 3600000; await r.cloud.tick(); }
    assert.strictEqual(r.calls.length, 1, 'zero fetches while locked');
    const again = new SigenCloud({ db: r.db, publish() {}, log() {}, now: () => r.t, fetchImpl: r.fetchImpl, rand: () => 0 });
    await again.tick(); await again.start(); again.stop();
    assert.strictEqual(r.calls.length, 1, 'a new instance on the same db stays locked'); assert.strictEqual(again.status().state, 'locked');
    assert.deepStrictEqual(await r.cloud.test(), { ok: false, error: 'cloud.locked', systems: [] }, 'no unblock: 409 case');
    assert.strictEqual(r.calls.length, 1);
    // unblock: one more login (rejected again) -> locked again; at 3 failures in an hour it is refused
    r.t += 61000; const u1 = await r.cloud.test({ unblock: true });
    assert.ok(!u1.ok && u1.error === 'cloud.auth'); assert.strictEqual(r.calls.length, 2);
    r.t += 61000; const u2 = await r.cloud.test({ unblock: true });
    assert.strictEqual(r.calls.length, 3); assert.ok(!u2.ok);
    r.t += 61000; const u3 = await r.cloud.test({ unblock: true });
    assert.ok(!u3.ok && r.calls.length === 4, 'the first failure is older than an hour by now: this one still logs in');
    r.t += 61000; const u4 = await r.cloud.test({ unblock: true });
    assert.ok(u4.tooMany && r.calls.length === 4, 'refused after 3 failed logins in the last hour');
    assert.strictEqual(r.cloud.status().failedLogins1h, 3);
    // new credentials lift the lock; the next tick logs in again
    reject = false;
    r.cloud.saveSettings(validCloud({ password: 'another-fake-pw' }, r.cloud.settings()));
    assert.notStrictEqual(r.cloud.status().state, 'locked');
    r.t += 61000; await r.cloud.tick();
    assert.strictEqual(r.cloud.status().state, 'ok');
    assert.ok(r.calls.length > 3);
  }
  // unblock works after an hour without failures
  {
    const r = mkOn({ handler: (c) => (/login/.test(c.path) ? { status: 403, body: '{}' } : null) });
    await r.cloud.tick(); assert.strictEqual(r.cloud.status().state, 'locked');
    r.t += 3700000; assert.strictEqual(r.cloud.status().failedLogins1h, 0);
    assert.strictEqual(r.cloud.unblock(), true); assert.notStrictEqual(r.cloud.status().state, 'locked');
  }
  // network error / timeout at login does not lock
  {
    let down = true;
    const r = mkOn({ handler: (c) => { if (down && /login/.test(c.path)) throw new Error(`boom ${PASS}`); return null; } });
    await r.cloud.tick();
    assert.notStrictEqual(r.cloud.status().state, 'locked'); assert.strictEqual(r.cloud.status().errorCode, 'cloud.network');
    assert.strictEqual(getSetting(r.db, 'sigencloud.block', {}).at || 0, 0);
    assert.strictEqual(r.pubs.length, 0, 'no publish, not even an empty full sync, before a first success');
    down = false; r.t = r.cloud.status().nextAt; await r.cloud.tick();
    assert.strictEqual(r.cloud.status().state, 'ok');
  }
  // unknown login answer: in doubt a refusal (no token field)
  { const r = mkOn({ handler: (c) => (/login/.test(c.path) ? { body: ok({ hello: 1 }) } : null) }); await r.cloud.tick(); assert.strictEqual(r.cloud.status().state, 'locked'); }
  { const r = mkOn({ handler: (c) => (/login/.test(c.path) ? { body: 'not json' } : null) }); await r.cloud.tick(); assert.strictEqual(r.cloud.status().state, 'locked'); }

  // --- publish
  {
    const r = mkOn();
    await r.cloud.tick();
    assert.ok(r.pubs.length >= 1 && r.pubs.every((p) => p.o.full === true));
    const it = last(r);
    assert.strictEqual(val(it, 'pvPower').value, 2500);
    assert.strictEqual(val(it, 'gridPower').value, 400, 'cloud + = feed-in, here + = draw: flipped');
    assert.strictEqual(val(it, 'homePower').value, 4200, 'load + wallbox (confirmed 2026-12-04)');
    assert.strictEqual(val(it, 'homeExclCarPower').value, 3000);
    assert.strictEqual(val(it, 'batteryPower').value, 500);
    assert.strictEqual(val(it, 'batterySoc').value, 80); assert.strictEqual(val(it, 'batterySoc').capability, 'soc');
    assert.strictEqual(val(it, 'chargingPower').value, 1200);
    assert.deepStrictEqual([val(it, 'chargingPower').attrs.serial, val(it, 'chargingPower').attrs.model], ['WB123', 'EVAC'], 'wallbox attrs from the device list');
    assert.ok(!it.some((i) => i.field === 'evPower'));
    assert.ok(it.every((i) => i.attrs.fetchedAt === T0 && i.available === true && i.channelIndex === 0 && i.room === 'Cellar'));
    // feed-in 0 gives +0 (no -0)
    const z = mkOn({ flow: { ...FLOW, gridPower: 0, batteryPower: '' } }); await z.cloud.tick();
    assert.ok(Object.is(val(last(z), 'gridPower').value, 0));
    assert.strictEqual(val(last(z), 'batteryPower').value, null); assert.strictEqual(val(last(z), 'batteryPower').available, false);
    // stale after 3 intervals without a success: values kept, flagged
    r.handler = (c) => { if (/energyFlow/.test(c.path)) throw new Error('down'); return null; };
    const n = r.pubs.length;
    r.t = T0 + 700000; await r.cloud.tick();
    assert.strictEqual(r.pubs.length, n, 'errors alone publish nothing');
    r.t = T0 + 1000000; await r.cloud.tick();
    assert.strictEqual(r.cloud.status().state, 'stale' );
    assert.ok(last(r).every((i) => i.available === false) && val(last(r), 'pvPower').value === 2500);
    // switching off: entities stay, flagged unavailable; no more fetches
    r.handler = null; r.cloud.saveSettings({ ...r.cloud.settings(), enabled: false });
    assert.ok(last(r).every((i) => i.available === false) && last(r).length > 0);
    const calls = r.calls.length; r.t += 3600000; await r.cloud.tick(); assert.strictEqual(r.calls.length, calls); assert.strictEqual(r.cloud.status().state, 'off');
  }

  // --- secrets: never in status, view, logs, errors, a scrubbed cloud msg
  {
    const r = mkOn({ handler: (c) => (/energyFlow/.test(c.path) ? { body: { code: 7, msg: `oops ${PASS} \u0007 for ${USER} ${'x'.repeat(300)}` } } : null) });
    await r.cloud.tick();
    r.t += 1000; await r.cloud.test();
    const dump = JSON.stringify([r.cloud.status(), r.cloud.view(), r.logs]);
    for (const secret of [PASS, USER, 'tok-secret-1', encodeURIComponent(PASS)]) assert.ok(!dump.includes(secret), `leak: ${secret}`);
    assert.ok(r.logs.some((l) => l.includes('***')) && r.logs.every((l) => l.length < 260 && !/[\u0000-\u001f]/.test(l)), 'msg scrubbed, short, no control characters');
    assert.strictEqual(r.cloud.status().errorCode, 'cloud.http');
    assert.strictEqual(r.cloud.status().hasPassword, true);
    assert.ok(Object.keys(r.cloud.status()).every((k) => ['enabled', 'state', 'errorCode', 'fetchedAt', 'nextAt', 'blockedAt', 'failedLogins1h', 'hasPassword', 'systemId'].includes(k)));
  }

  // --- routes
  {
    const r = mk();
    const sig = { settings: () => ({ room: '' }), status: () => ({ health: { status: 'ok', message: '' } }), calls: () => [] };
    const route = createSigenergyRoutes({ sigenergy: sig, cloud: r.cloud });
    const call = async (method, url, body, raw) => {
      let out; let html;
      const res = { writeHead() {}, end(t) { html = t; } };
      const handled = await route({ method }, res, { url, rawBody: raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body), json: (o, status = 200) => { out = { status, o }; } });
      return { handled, out, html };
    };
    // defaults: off
    let g = await call('GET', '/api/v1/sigenergy/cloud');
    assert.strictEqual(g.out.o.settings.enabled, false); assert.strictEqual(g.out.o.settings.hasPassword, false); assert.strictEqual(g.out.o.settings.intervalSec, 300);
    // enabling without a system: 400
    let p = await call('PUT', '/api/v1/sigenergy/cloud/settings', { enabled: true, username: USER, password: PASS });
    assert.strictEqual(p.out.status, 400); assert.strictEqual(p.out.o.code, 'cloud.body'); assert.strictEqual(r.cloud.settings().enabled, false);
    assert.strictEqual((await call('PUT', '/api/v1/sigenergy/cloud/settings', { intervalSec: 299 })).out.status, 400);
    assert.strictEqual((await call('PUT', '/api/v1/sigenergy/cloud/settings', { intervalSec: 3601 })).out.status, 400);
    assert.strictEqual((await call('PUT', '/api/v1/sigenergy/cloud/settings', undefined, '{nope')).out.status, 400);
    assert.strictEqual((await call('PUT', '/api/v1/sigenergy/cloud/settings', [])).out.status, 400);
    assert.strictEqual((await call('PUT', '/api/v1/sigenergy/cloud/settings', { enabled: 'yes' })).out.status, 400);
    assert.strictEqual((await call('PUT', '/api/v1/sigenergy/cloud/settings', { systemId: 'a/b' })).out.status, 400);
    // credentials without enabling are fine; the password never comes back, the user name does
    p = await call('PUT', '/api/v1/sigenergy/cloud/settings', { username: USER, password: PASS });
    assert.strictEqual(p.out.status, 200);
    assert.strictEqual(p.out.o.settings.username, USER); assert.strictEqual(p.out.o.settings.hasPassword, true);
    assert.ok(!JSON.stringify(p.out.o).includes(PASS));
    // blank password keeps the stored one
    p = await call('PUT', '/api/v1/sigenergy/cloud/settings', { password: '', systemId: 'SYS1', enabled: true, intervalSec: '600' });
    assert.strictEqual(p.out.status, 200); assert.strictEqual(r.cloud.settings().password, PASS); assert.strictEqual(r.cloud.settings().intervalSec, 600); assert.strictEqual(r.cloud.settings().enabled, true);
    // test route: login + one system list; result without secrets
    const tt = await call('POST', '/api/v1/sigenergy/cloud/test', {});
    assert.strictEqual(tt.out.status, 200); assert.ok(tt.out.o.ok && tt.out.o.systems[0].systemId === 'SYS1'); assert.ok(!JSON.stringify(tt.out.o).includes(PASS));
    assert.strictEqual(r.n(/^\/openapi\/system$/), 1);
    // lock: 409 without unblock, 429 after 3 failures
    const lk = mkOn({ handler: (c) => (/login/.test(c.path) ? { status: 401, body: '{}' } : null) });
    const route2 = createSigenergyRoutes({ sigenergy: sig, cloud: lk.cloud });
    const call2 = async (method, url, body) => { let out; await route2({ method }, { writeHead() {}, end() {} }, { url, rawBody: JSON.stringify(body || {}), json: (o, status = 200) => { out = { status, o }; } }); return out; };
    await lk.cloud.tick();
    assert.strictEqual((await call2('POST', '/api/v1/sigenergy/cloud/test')).status, 409);
    for (let i = 0; i < 2; i++) { lk.t += 61000; assert.strictEqual((await call2('POST', '/api/v1/sigenergy/cloud/test', { unblock: true })).status, 200); }
    lk.t += 61000; const refused = await call2('POST', '/api/v1/sigenergy/cloud/test', { unblock: true });
    assert.strictEqual(refused.status, 429); assert.strictEqual(refused.o.code, 'cloud.rate');
    // clearCredentials wipes name and password and switches off
    p = await call('PUT', '/api/v1/sigenergy/cloud/settings', { clearCredentials: true });
    assert.deepStrictEqual([r.cloud.settings().username, r.cloud.settings().password, r.cloud.settings().enabled], ['', '', false]);
    // page: card and module only with the cloud; the page never carries the secrets
    await call('PUT', '/api/v1/sigenergy/cloud/settings', { username: USER, password: PASS });
    const pg = (await call('GET', '/sigenergy')).html;
    assert.ok(pg.includes('id="cloud"') && pg.includes('/static/sigenergy-cloud.mjs') && !pg.includes(PASS) && !pg.includes(USER));
    const plain = (await (async () => { let h; await createSigenergyRoutes({ sigenergy: sig })({ method: 'GET' }, { writeHead() {}, end(t) { h = t; } }, { url: '/sigenergy', rawBody: '', json() {} }); return h; })());
    assert.ok(!plain.includes('id="cloud"'));
  }

  // --- admin session required (password on, no session): 401
  {
    const db = openDb(':memory:');
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus });
    const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
    const auth = createAuth({ db });
    const cloud = new SigenCloud({ db, publish() {}, fetchImpl: async () => { throw new Error('no network in this test'); } });
    const sig = { settings: () => ({ room: '' }), status: () => ({ health: { status: 'ok', message: '' } }), calls: () => [] };
    const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, userPort: 8821, routes: [createSigenergyRoutes({ sigenergy: sig, cloud })] });
    await new Promise((res) => server.listen(0, '127.0.0.1', res));
    const rq = (method, p, body) => new Promise((resolve, reject) => {
      const x = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
      x.on('error', reject); x.end(body);
    });
    const J = JSON.stringify({ password: 'longenough', password2: 'longenough' });
    await rq('POST', '/api/v1/auth/password', J); await rq('POST', '/api/v1/auth/confirm', '{}');
    for (const [m, p] of [['GET', '/api/v1/sigenergy/cloud'], ['PUT', '/api/v1/sigenergy/cloud/settings'], ['POST', '/api/v1/sigenergy/cloud/test']]) assert.strictEqual((await rq(m, p, m === 'GET' ? undefined : '{}')).status, 401, `${m} ${p}`);
    assert.strictEqual((await rq('POST', '/api/v1/sigenergy/cloud/poll', '{}')).status, 401, 'poll needs a session');
    server.close();
  }

  // --- real values of the owner's account (kW, 2026-12-04, wallbox charging)
  {
    const r = mkOn({ flow: { pvPower: 0.4, gridPower: -13.63, evPower: 0, acPower: 10.54, loadPower: 3.49, heatPumpPower: 0, batteryPower: 0, batterySoc: 100 } });
    await r.cloud.tick();
    const it = last(r);
    assert.deepStrictEqual(['pvPower', 'gridPower', 'homePower', 'homeExclCarPower', 'chargingPower', 'heatPumpPower', 'batteryPower', 'batterySoc'].map((f) => val(it, f).value), [400, 13630, 14030, 3490, 10540, 0, 0, 100]);
  }

  // --- "Jetzt abfragen" (pollNow): same guards as the scheduler
  {
    const r = mkOn();
    const a = await r.cloud.pollNow();
    assert.strictEqual(a.ok, true);
    assert.strictEqual(val(last(r), 'pvPower').value, 2500); assert.strictEqual(r.n(/energyFlow$/), 1); assert.strictEqual(r.n(/devices$/), 1, 'devices fetched when never done');
    assert.ok(r.cloud.view().raw.length > 0 && r.cloud.status().nextAt >= T0 + 300000, 'nextAt set like a normal poll');
    r.t = T0 + 100000;
    const b = await r.cloud.pollNow();
    assert.deepStrictEqual([b.ok, b.error, b.retryAfterSec], [false, 'cloud.tooSoon', 200]);
    assert.strictEqual(r.n(/energyFlow$/), 1, 'no second fetch');
    r.t = T0 + 301000;
    assert.strictEqual((await r.cloud.pollNow()).ok, true); assert.strictEqual(r.n(/energyFlow$/), 2); assert.strictEqual(r.n(/devices$/), 1, 'devices not again');
    // disabled / locked: zero fetches
    const d = mk(); d.cloud.saveSettings(validCloud({ enabled: false, username: USER, password: PASS, systemId: 'SYS1' }, d.cloud.settings()));
    assert.strictEqual((await d.cloud.pollNow()).error, 'cloud.disabled'); assert.strictEqual(d.calls.length, 0);
    const l = mkOn({ handler: (c) => (/login/.test(c.path) ? { status: 401, body: '{}' } : null) });
    await l.cloud.tick(); const n0 = l.calls.length;
    assert.strictEqual((await l.cloud.pollNow()).error, 'cloud.locked'); assert.strictEqual(l.calls.length, n0);
  }

  assert.ok(CloudError);
  console.log('sigencloud-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
