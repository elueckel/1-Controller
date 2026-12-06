'use strict';
// Dynamic DNS (lib/core/dyndns.js + the /api/v1/dyndns routes): off by default with zero fetches, only the trace hosts and the
// Cloudflare API, one PATCH with exactly {content, ttl, proxied:false}, refusals without a write, backoff, no secret anywhere.
// Fake fetch only; nothing here talks to Cloudflare.
const assert = require('node:assert');
const http = require('node:http');
const { openDb, setSetting, getSetting } = require('../lib/core/db');
const i18n = require('../lib/core/i18n');
const { createDynDns } = require('../lib/core/dyndns');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createExternalRoutes } = require('../lib/web/externalRoutes');
const { ExtGuard } = require('../lib/core/extGuard');
const { redactConfig } = require('../lib/core/backup');
const { EVENTS, eventMsg } = require('../lib/core/notify');
const { Alerts } = require('../lib/core/alerts');

const TOKEN = 'FAKE-CF-TOKEN-NOT-REAL';
const HOST = 'home.example.com';
const ZID = 'a'.repeat(32);
const RID = 'b'.repeat(32);
const MIN = 60000;
const DAY = 86400000;

function rig({ cfg = {}, acme = {}, ip = '203.0.114.7', records = null, zones = null } = {}) {
  const db = openDb(':memory:');
  setSetting(db, 'tls.acme', { hostname: HOST, cfApiToken: TOKEN, staging: true, autoRenew: false, last: null, ...acme });
  if (cfg) setSetting(db, 'dyndns', { enabled: true, ...cfg });
  const R = { db, calls: [], logs: [], problems: 0, t: 1e12, ip, traceFail: false };
  R.records = records || [{ id: RID, type: 'A', name: HOST, content: '198.51.101.1', ttl: 300, proxied: false }];
  R.zones = zones || [{ id: ZID, name: 'example.com' }];
  R.fetch = async (url, o = {}) => {
    const method = o.method || 'GET';
    R.calls.push({ url: String(url), method, body: o.body, auth: o.headers && o.headers.Authorization });
    const reply = (obj, status = 200, text = null) => ({ status, headers: { get: () => null }, text: async () => (text === null ? JSON.stringify(obj) : text) });
    const u = new URL(url);
    if (u.hostname === '1.1.1.1' || u.hostname === '1.0.0.1') return R.traceFail ? reply({}, 500) : reply(null, 200, `fl=1\nip=${R.ip}\nts=1\n`);
    if (u.hostname !== 'api.cloudflare.com') throw new Error(`unexpected host ${u.hostname}`);
    const p = u.pathname.replace('/client/v4', '');
    if (p === '/zones') return reply({ success: true, result: R.zones });
    if (p === `/zones/${ZID}/dns_records` && method === 'GET') return reply({ success: true, result: R.records.filter((r) => r.type === u.searchParams.get('type') && r.name === u.searchParams.get('name')) });
    if (p === `/zones/${ZID}/dns_records` && method === 'POST') { const b = JSON.parse(o.body); const r = { id: 'c'.repeat(32), ...b }; R.records.push(r); return reply({ success: true, result: r }); }
    if (p.startsWith(`/zones/${ZID}/dns_records/`) && method === 'PATCH') { const r = R.records.find((x) => p.endsWith(x.id)); Object.assign(r, JSON.parse(o.body)); return reply({ success: true, result: { ...r } }); }
    return reply({ success: false, errors: [{ message: 'no route' }] }, 404);
  };
  R.dyn = createDynDns({ db, log: (m, l, x) => R.logs.push(JSON.stringify([m, l, x])), onProblem: () => { R.problems += 1; }, fetchImpl: R.fetch, now: () => R.t });
  R.cf = () => R.calls.filter((c) => c.url.includes('api.cloudflare.com'));
  R.writes = () => R.cf().filter((c) => c.method !== 'GET');
  R.state = () => getSetting(db, 'dyndns.state', null);
  return R;
}

(async () => {
  i18n.init(openDb(':memory:'));

  // 1 default settings: 20 ticks, zero fetches
  {
    const R = rig({ cfg: null });
    for (let i = 0; i < 20; i += 1) { R.t += MIN; assert.strictEqual(await R.dyn.tick(), 'off'); }
    assert.strictEqual(R.calls.length, 0);
    assert.deepStrictEqual(R.dyn.view().settings, { enabled: false, intervalMin: 5, ttl: 120, createIfMissing: false, source: 'cloudflare' });
  }

  // 2 + 3 changed IP: exactly one PATCH with the exact body; unchanged IP: no Cloudflare call until 24 h passed
  {
    const R = rig({ cfg: { ttl: 180 } });
    assert.strictEqual(await R.dyn.tick(), 'updated');
    const w = R.writes();
    assert.strictEqual(w.length, 1);
    assert.strictEqual(w[0].method, 'PATCH');
    assert.deepStrictEqual(JSON.parse(w[0].body), { content: '203.0.114.7', ttl: 180, proxied: false });
    assert.deepStrictEqual(Object.keys(JSON.parse(w[0].body)), ['content', 'ttl', 'proxied']);
    assert.ok(w[0].url.endsWith(`/zones/${ZID}/dns_records/${RID}`));
    assert.strictEqual(R.state().lastIp, '203.0.114.7');
    const before = R.cf().length;
    for (let i = 0; i < 30; i += 1) { R.t += 6 * MIN; await R.dyn.tick(); } // 3 h
    assert.strictEqual(R.cf().length, before, 'no Cloudflare call while the IP is unchanged');
    assert.ok(R.calls.filter((c) => c.url.includes('1.1.1.1')).length > 20, 'one trace call per run');
    R.t += DAY;
    assert.strictEqual(await R.dyn.tick(), 'ok');
    assert.ok(R.cf().length > before, 'verified after 24 h');
    assert.strictEqual(R.writes().length, 1, 'still one write');
    assert.ok(R.logs.some((l) => l.includes('dyndns.updated')));
  }

  // 4 non-public / garbage trace answers: no Cloudflare call at all
  for (const bad of ['10.1.2.3', '192.168.1.5', '100.64.3.4', '127.0.0.1', '169.254.1.1', '172.20.0.1', '0.1.2.3', '224.0.0.5', 'garbage', '2001:db8::1', '1.2.3']) {
    const R = rig({ ip: bad });
    assert.strictEqual(await R.dyn.tick(), 'failed', bad);
    assert.strictEqual(R.cf().length, 0, bad);
    assert.ok(/^dyndns\.(notPublic|cgnat|ip)$/.test(R.state().code), bad);
  }

  // 5 proxied record refused; created records are never proxied
  {
    const R = rig({ records: [{ id: RID, type: 'A', name: HOST, content: '198.51.101.1', ttl: 1, proxied: true }] });
    await R.dyn.tick();
    assert.strictEqual(R.state().code, 'dyndns.proxied');
    assert.strictEqual(R.writes().length, 0);
    const C = rig({ cfg: { createIfMissing: true }, records: [] });
    assert.strictEqual(await C.dyn.tick(), 'updated');
    assert.strictEqual(C.writes().length, 1);
    const b = JSON.parse(C.writes()[0].body);
    assert.deepStrictEqual(b, { type: 'A', name: HOST, content: '203.0.114.7', ttl: 120, proxied: false });
  }

  // 6 host outside the zones, apex, wildcard, IP literal, several A records: no write
  for (const [name, o, code] of [
    ['outside', { zones: [{ id: ZID, name: 'other.org' }] }, 'dyndns.zone'],
    ['apex', { acme: { hostname: 'example.com' } }, 'dyndns.apex'],
    ['wildcard', { acme: { hostname: '*.example.com' } }, 'dyndns.noHost'],
    ['ip', { acme: { hostname: '192.168.1.2' } }, 'dyndns.noHost'],
    ['multiple', { records: [{ id: RID, type: 'A', name: HOST, content: '198.51.101.1', proxied: false }, { id: 'd'.repeat(32), type: 'A', name: HOST, content: '198.51.101.2', proxied: false }] }, 'dyndns.multiple'],
  ]) {
    const R = rig(o);
    await R.dyn.tick();
    assert.strictEqual(R.state().code, code, name);
    assert.strictEqual(R.writes().length, 0, name);
  }

  // 7 no record, createIfMissing off: no POST
  {
    const R = rig({ records: [] });
    await R.dyn.tick();
    assert.strictEqual(R.state().code, 'dyndns.noRecord');
    assert.strictEqual(R.writes().length, 0);
  }

  // 8 LAN address in the record: refused without confirm, PATCH with confirm
  {
    const R = rig({ records: [{ id: RID, type: 'A', name: HOST, content: '192.168.1.20', ttl: 300, proxied: false }] });
    await R.dyn.tick();
    assert.strictEqual(R.state().code, 'dyndns.lanRecord');
    assert.strictEqual(R.writes().length, 0);
    R.t += DAY;
    const a = await R.dyn.update({});
    assert.strictEqual(a.code, 'dyndns.lanRecord');
    assert.strictEqual(R.writes().length, 0);
    R.t += 20000;
    const b = await R.dyn.update({ confirm: true });
    assert.strictEqual(b.ok, true);
    assert.strictEqual(R.writes().length, 1);
    assert.strictEqual(R.state().fails, 0);
  }

  // 9 dry run: GET only, works while disabled
  {
    const R = rig({ cfg: null });
    const r = await R.dyn.check();
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.action, 'update');
    assert.strictEqual(r.ip, '203.0.114.7');
    assert.ok(R.cf().length >= 3 && R.calls.every((c) => c.method === 'GET'));
    assert.strictEqual(R.state(), null);
    // 12 (core): second click within 10 s is rate limited, later it passes
    await assert.rejects(() => R.dyn.check(), (e) => e.code === 'dyndns.rate' && e.status === 429);
    R.t += 11000;
    assert.strictEqual((await R.dyn.check()).ok, true);
  }

  // 10 backoff 2x, 4x, capped at 60 min; onProblem once at the third failure; reset after success
  {
    const R = rig({ cfg: { intervalMin: 20 } });
    R.traceFail = true;
    const run = async () => { const r = await R.dyn.tick(); return r; };
    assert.strictEqual(await run(), 'failed'); // fails 1 -> next in 40 min
    R.t += 39 * MIN; assert.strictEqual(await run(), 'wait');
    R.t += 1 * MIN; assert.strictEqual(await run(), 'failed'); // fails 2 -> 60 min (cap, 80 would be)
    R.t += 59 * MIN; assert.strictEqual(await run(), 'wait');
    assert.strictEqual(R.problems, 0);
    R.t += 1 * MIN; assert.strictEqual(await run(), 'failed'); // fails 3
    assert.strictEqual(R.problems, 1);
    R.t += 60 * MIN; assert.strictEqual(await run(), 'failed');
    assert.strictEqual(R.problems, 1, 'once per streak');
    assert.strictEqual(R.dyn.flags().failing, true);
    R.traceFail = false;
    R.t += 60 * MIN; assert.strictEqual(await run(), 'updated');
    assert.strictEqual(R.state().fails, 0);
    assert.strictEqual(R.dyn.flags().failing, false);
    const A = new Alerts({ db: R.db, registry: { list: () => [], get: () => null, getState: () => null }, arbiter: { leases: () => [] }, getStatus: () => ({ dyndns: R.dyn.flags() }), climate: { signals: () => [], zonesView: () => [] }, panels: { tilesFor: () => [] }, notify: { alert() {} }, bus: { emit() {} } });
    A.tick(); assert.deepStrictEqual(A.list().map((a) => a.kind), []);
    R.traceFail = true; for (let i = 0; i < 3; i += 1) { R.t += 61 * MIN; await R.dyn.tick(); }
    A.tick(); assert.ok(A.list().some((a) => a.kind === 'dyndns' && a.fix.href === '/external'));
    R.traceFail = false;
    const ev = EVENTS.find((e) => e.key === 'dyndns.problem');
    assert.deepStrictEqual(ev.roles, ['admin']);
    for (const l of ['de', 'en']) { const m = eventMsg('dyndns.problem'); assert.ok(m.title(l) && m.body(l)); }
  }

  // 11 the token is never in logs, view, route answers, state row or a redacted snapshot
  {
    const R = rig({ records: [{ id: RID, type: 'A', name: HOST, content: '198.51.101.1', proxied: true }] });
    R.zones = [{ id: ZID, name: 'example.com' }];
    await R.dyn.tick();
    R.t += DAY; await R.dyn.check();
    const auth = createAuth({ db: R.db });
    const server = createAdminServer({ registry: { list: () => [], get: () => null }, bus: new (require('node:events'))(), getStatus: () => ({}), arbiter: {}, auth, captureFile: null, routes: [createExternalRoutes({ db: R.db, guard: new ExtGuard({ db: R.db }), listener: { status: () => ({}) }, auth, dyndns: R.dyn })] });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const rq = (method, p, body, ct = 'application/json') => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: method === 'GET' ? {} : { 'Content-Type': ct } }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
      r.on('error', reject);
      r.end(body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body));
    });
    const seen = [];
    let r = await rq('GET', '/api/v1/dyndns'); seen.push(r.body); assert.strictEqual(r.status, 200);
    r = await rq('PUT', '/api/v1/dyndns', { enabled: true, intervalMin: 61 }); assert.strictEqual(r.status, 400); assert.ok(r.body.includes('invalid intervalMin'));
    r = await rq('PUT', '/api/v1/dyndns', { source: 'x' }); assert.strictEqual(r.status, 400);
    r = await rq('PUT', '/api/v1/dyndns', { enabled: 'yes' }); assert.strictEqual(r.status, 400);
    r = await rq('PUT', '/api/v1/dyndns', { ttl: 90, evil: 1 }); seen.push(r.body); assert.strictEqual(r.status, 200); assert.strictEqual(getSetting(R.db, 'dyndns', {}).evil, undefined);
    // 12 routes: non-JSON refused, rate limit
    r = await rq('PUT', '/api/v1/dyndns', '{}', 'text/plain'); assert.strictEqual(r.status, 415);
    R.t += 11000;
    r = await rq('POST', '/api/v1/dyndns/check', {}); seen.push(r.body); assert.strictEqual(r.status, 200);
    r = await rq('POST', '/api/v1/dyndns/check', {}); assert.strictEqual(r.status, 429); assert.ok(r.body.includes('dyndns.rate'));
    r = await rq('POST', '/api/v1/dyndns/update', {}); seen.push(r.body); assert.strictEqual(r.status, 200);
    r = await rq('POST', '/api/v1/dyndns/update', {}); assert.strictEqual(r.status, 429);
    server.close();
    const blob = [...seen, ...R.logs, JSON.stringify(R.dyn.view()), JSON.stringify(R.state()), JSON.stringify(R.db.prepare('SELECT key, value FROM settings').all())].join('\n');
    assert.ok(blob.includes(TOKEN) === true, 'the stored acme row still holds it (sanity)');
    redactConfig(R.db); // a backup snapshot copy is redacted like this
    assert.ok(!JSON.stringify(R.db.prepare('SELECT key, value FROM settings').all()).includes(TOKEN), 'token in a redacted snapshot');
    assert.ok(!getSetting(R.db, 'dyndns.state', '').toString().includes(TOKEN));
    assert.ok(![...seen, ...R.logs, JSON.stringify(R.dyn.view()), JSON.stringify(R.state())].join('\n').includes(TOKEN), 'token leaked');
    assert.ok(R.cf().every((c) => c.auth === `Bearer ${TOKEN}`), 'token only in the header');
  }

  // 12 (cont.) 401 without a session when the admin password is on
  {
    const R = rig({ cfg: null });
    setSetting(R.db, 'auth', { mode: 'on', hash: 'scrypt$x', recoveryTokenHash: 'y' });
    const auth = createAuth({ db: R.db });
    const server = createAdminServer({ registry: { list: () => [], get: () => null }, bus: new (require('node:events'))(), getStatus: () => ({}), arbiter: {}, auth, captureFile: null, routes: [createExternalRoutes({ db: R.db, guard: new ExtGuard({ db: R.db }), listener: { status: () => ({}) }, auth, dyndns: R.dyn })] });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const st = await new Promise((resolve, reject) => { const q = http.request({ host: '127.0.0.1', port: server.address().port, method: 'GET', path: '/api/v1/dyndns' }, (res) => { res.resume(); resolve(res.statusCode); }); q.on('error', reject); q.end(); });
    server.close();
    assert.strictEqual(st, 401);
    assert.strictEqual(R.calls.length, 0);
  }

  // 13 only the trace hosts and the Cloudflare API were ever fetched
  {
    const R = rig();
    await R.dyn.tick(); await R.dyn.check();
    for (const c of R.calls) assert.ok(/^https:\/\/(1\.1\.1\.1\/cdn-cgi\/trace|1\.0\.0\.1\/cdn-cgi\/trace|api\.cloudflare\.com\/client\/v4\/)/.test(c.url), c.url);
    R.traceFail = true; R.t += DAY;
    const before = R.calls.length;
    await R.dyn.tick();
    assert.deepStrictEqual(R.calls.slice(before).map((c) => c.url), ['https://1.1.1.1/cdn-cgi/trace', 'https://1.0.0.1/cdn-cgi/trace'], 'fallback host, nothing else');
  }

  console.log('dyndns: ok');
})().catch((e) => { console.error(e); process.exit(1); });
