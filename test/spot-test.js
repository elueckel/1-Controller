'use strict';
// P3: optional automatic exchange price (lib/history/spot.js). Fake fetchImpl only, no network. Deny cases: switch off = zero calls, 1/h, 24/day, wrong zone 400,
// 401 without a session, no route on the user port, redirect / foreign host / oversized / wrong answers are dropped, the request carries only zone and dates, restore keeps the switch off.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createEnergy } = require('../lib/history/energy');
const { createCosts } = require('../lib/history/costs');
const { createCostsRoutes } = require('../lib/history/costsRoutes');
const { createSpot, ZONES, HOST } = require('../lib/history/spot');
const { zonedMs } = require('../lib/core/time');
const { Backups, applyStagedRestore } = require('../lib/core/backup');
const { TimeSeriesStore } = require('../lib/history/store');
const i18n = require('../lib/core/i18n');

const TZ = 'Europe/Berlin';
const NOW = Date.UTC(2026, 11, 6, 13, 0); // 14:00 in Berlin: tomorrow's prices are out
const sec = (ymd) => { const [y, m, d] = ymd.split('-').map(Number); return Math.round(zonedMs({ year: y, month: m, day: d }, 0, TZ) / 1000); };
const nextDay = (ymd) => new Date(Date.parse(`${ymd}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

// what the real API returns for start..end (both days included): 15-minute steps, UTC seconds
function answer(start, end, o = {}) {
  const t0 = sec(start);
  const n = (sec(nextDay(end)) - t0) / 900;
  return { license_info: 'CC BY 4.0 (creativecommons.org/licenses/by/4.0) from Bundesnetzagentur | SMARD.de', unix_seconds: Array.from({ length: n }, (_, k) => t0 + k * 900), price: Array.from({ length: n }, (_, k) => (k % 10 === 3 ? null : 100 + (k % 7) - (k % 11 === 0 ? 150 : 0))), unit: 'EUR / MWh', deprecated: false, ...o };
}
const reply = (body, o = {}) => {
  const h = { 'content-type': o.type === undefined ? 'application/json; charset=utf-8' : o.type, ...(o.len ? { 'content-length': String(o.len) } : {}) };
  return { status: o.status === undefined ? 200 : o.status, url: o.url, headers: { get: (k) => h[k.toLowerCase()] }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) };
};
const parseUrl = (u) => { const x = new URL(u); return { host: x.hostname, path: x.pathname, q: Object.fromEntries(x.searchParams), keys: [...x.searchParams.keys()] }; };

function rig({ tariff = true, start = NOW, enabled = true, respond } = {}) {
  const db = openDb(':memory:');
  const clock = { t: start };
  const calls = [];
  const changes = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, opts }); const p = parseUrl(url); return (respond || ((q) => reply(answer(q.start, q.end))))(p.q, url, opts); };
  const spot = createSpot({ db, now: () => clock.t, fetchImpl, getTimeZone: () => TZ, hasSpotTariff: () => tariff, onChange: (t) => changes.push(t) });
  if (enabled) spot.saveSettings({ enabled: true });
  return { db, clock, calls, changes, spot, rows: () => db.prepare('SELECT COUNT(*) AS n FROM price_slot').get().n };
}

(async () => {
  // ---- off by default: not a single call
  {
    const r = rig({ enabled: false });
    assert.deepStrictEqual(r.spot.settings(), { enabled: false, zone: 'DE-LU' });
    assert.deepStrictEqual(await r.spot.fetchNow(), { performed: false, code: 'off' });
    assert.deepStrictEqual(await r.spot.fetchNow({ manual: true }), { performed: false, code: 'off' });
    const sleeps = [];
    const s = createSpot({ db: r.db, now: () => NOW, fetchImpl: async () => { throw new Error('must not be called'); }, sleep: (ms) => { sleeps.push(ms); return Promise.resolve(); }, getTimeZone: () => TZ, hasSpotTariff: () => true });
    s.start();
    await new Promise((ok) => setImmediate(ok));
    assert.deepStrictEqual(sleeps, [5 * 60000], 'the first look is delayed after a start');
    s.stop();
    assert.strictEqual(r.calls.length, 0);
    // on, but no tariff of kind spot: nothing either
    const n = rig({ tariff: false });
    assert.deepStrictEqual(await n.spot.fetchNow(), { performed: false, code: 'noTariff' });
    assert.strictEqual(n.calls.length, 0);
  }

  // ---- a call: exactly the URL and the options we mean, rows stored, days recalculated
  {
    const r = rig();
    const out = await r.spot.fetchNow();
    assert.deepStrictEqual(out, { performed: true, ok: true, code: null });
    assert.strictEqual(r.calls.length, 1);
    assert.strictEqual(r.calls[0].url, `https://${HOST}/price?bzn=DE-LU&start=2026-11-29&end=2026-12-07`, 'zone and dates only: 7 days back, tomorrow after 13:30');
    const o = r.calls[0].opts;
    assert.deepStrictEqual(Object.keys(o).sort(), ['credentials', 'headers', 'method', 'redirect', 'referrerPolicy', 'signal']);
    assert.strictEqual(o.redirect, 'error');
    assert.strictEqual(o.method, 'GET');
    assert.ok(!('body' in o) && !('referrer' in o));
    assert.deepStrictEqual(Object.keys(o.headers).sort(), ['Accept', 'User-Agent']);
    assert.ok(!/@|http|\./.test(o.headers['User-Agent']), 'generic user agent, no contact data');
    assert.ok(r.rows() > 700, 'nulls are skipped, the rest is stored');
    assert.strictEqual(r.db.prepare('SELECT COUNT(*) AS n FROM price_slot WHERE imp IS NOT NULL').get().n, 0, 'fetched rows have imp NULL');
    assert.deepStrictEqual(r.changes, [sec('2026-11-29')], 'the days from the first new row are recalculated');
    const st = r.spot.status();
    assert.deepStrictEqual([st.ok, st.fails, st.callsToday, st.coverage.today, st.coverage.tomorrow], [true, 0, 1, true, true]);
    assert.ok(st.license === 'CC BY 4.0' && st.source === HOST);
    // 1 per hour, also for the button
    assert.strictEqual((await r.spot.fetchNow({ manual: true })).code, 'rate.hour');
    assert.strictEqual((await r.spot.fetchNow()).code, 'rate.hour');
    assert.strictEqual(r.calls.length, 1);
    // an hour later everything is covered: no call
    r.clock.t += 61 * 60000;
    assert.deepStrictEqual(await r.spot.fetchNow(), { performed: false, code: 'covered' });
    assert.strictEqual(r.calls.length, 1);
    // the next day only the new day is asked for; a price that exists is never overwritten
    r.db.prepare('UPDATE price_slot SET ct = 777 WHERE t = ?').run(sec('2026-12-07'));
    r.clock.t += 24 * 3600000;
    assert.strictEqual((await r.spot.fetchNow()).ok, true);
    assert.strictEqual(r.calls[1].url, `https://${HOST}/price?bzn=DE-LU&start=2026-12-08&end=2026-12-08`);
    assert.strictEqual(r.db.prepare('SELECT ct FROM price_slot WHERE t = ?').get(sec('2026-12-07')).ct, 777);
    // before 13:30 local tomorrow is not wanted yet
    const e = rig({ start: Date.UTC(2026, 11, 6, 11, 0) });
    await e.spot.fetchNow();
    assert.strictEqual(e.calls[0].url, `https://${HOST}/price?bzn=DE-LU&start=2026-11-29&end=2026-12-06`);
  }

  // ---- an imported price (any import row) is never overwritten, undo of the import stays intact
  {
    const r = rig();
    r.db.prepare("INSERT INTO energy_import (kind, target, name, state, prefer, opts, created_at) VALUES ('price', 'price', '', 'done', 0, '{}', 1)").run();
    const id = r.db.prepare('SELECT id FROM energy_import').get().id;
    r.db.prepare('INSERT INTO price_slot (t, ct, imp) VALUES (?, 5, ?)').run(sec('2026-12-03'), id);
    await r.spot.fetchNow();
    assert.deepStrictEqual({ ...r.db.prepare('SELECT ct, imp FROM price_slot WHERE t = ?').get(sec('2026-12-03')) }, { ct: 5, imp: id });
  }

  // ---- zone: allowlist only
  {
    const r = rig();
    for (const bad of ['XX', 'de-lu', '', 'DE-LU&start=1', 5, null]) assert.throws(() => r.spot.saveSettings({ zone: bad }), /zone must be one of/, String(bad));
    assert.throws(() => r.spot.saveSettings({ url: 'https://x' }), /unknown key/);
    assert.throws(() => r.spot.saveSettings({ enabled: 'yes' }), /true or false/);
    assert.throws(() => r.spot.saveSettings([]), /object/);
    assert.deepStrictEqual(r.spot.settings(), { enabled: true, zone: 'DE-LU' });
    assert.ok(ZONES.includes('DE-LU') && ZONES.length < 20);
    r.spot.saveSettings({ zone: 'AT' });
    await r.spot.fetchNow();
    assert.ok(r.calls[0].url.includes('bzn=AT&'));
    // a hand-edited setting with an unknown zone falls back to the default, never reaches a URL
    setSetting(r.db, 'costs.spot', { enabled: true, zone: 'evil/../x' });
    assert.strictEqual(r.spot.settings().zone, 'DE-LU');
  }

  // ---- wrong, oversized, foreign and failing answers: dropped, no throw, nothing stored, fallback price stays
  {
    const good = (q) => answer(q.start, q.end);
    const big = JSON.stringify({ ...good({ start: '2026-11-29', end: '2026-12-07' }), pad: 'x'.repeat(520 * 1024) });
    const cases = [
      ['http 500', () => reply('{}', { status: 500 }), 'http'],
      ['redirect status', () => reply('{}', { status: 302 }), 'http'],
      ['redirect refused by fetch', () => { throw new TypeError('redirect mode is set to error'); }, 'network'],
      ['timeout', () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); }, 'timeout'],
      ['foreign host after redirect', (q) => reply(good(q), { url: 'https://evil.example/price' }), 'host'],
      ['html', () => reply('<html></html>', { type: 'text/html' }), 'type'],
      ['no content type', () => reply('{}', { type: '' }), 'type'],
      ['content-length too big', (q) => reply(good(q), { len: 600 * 1024 }), 'size'],
      ['body too big', () => reply(big), 'size'],
      ['not json', () => reply('{nope'), 'format'],
      ['array', () => reply([]), 'format'],
      ['wrong unit', (q) => reply({ ...good(q), unit: 'USD / MWh' }), 'format'],
      ['no unit', (q) => { const g = good(q); delete g.unit; return reply(g); }, 'format'],
      ['arrays differ', (q) => { const g = good(q); g.price.pop(); return reply(g); }, 'format'],
      ['irregular grid', (q) => { const g = good(q); g.unix_seconds[10] += 60; return reply(g); }, 'format'],
      ['too many values', () => reply({ unix_seconds: Array.from({ length: 3600 }, (_, k) => 1764000000 + k * 900), price: Array.from({ length: 3600 }, () => 1), unit: 'EUR / MWh' }), 'format'],
      ['implausible window', () => reply({ unix_seconds: [1500000000, 1500000900], price: [1, 2], unit: 'EUR / MWh' }), 'format'],
      ['only nulls', (q) => { const g = good(q); g.price = g.price.map(() => null); return reply(g); }, 'empty'],
      ['out of range', (q) => { const g = good(q); g.price = g.price.map(() => 99999); return reply(g); }, 'empty'],
      ['strings', (q) => { const g = good(q); g.price = g.price.map(() => '12'); return reply(g); }, 'empty'],
    ];
    for (const [name, respond, code] of cases) {
      const r = rig({ respond });
      let out;
      await assert.doesNotReject(async () => { out = await r.spot.fetchNow(); }, name);
      assert.deepStrictEqual(out, { performed: true, ok: false, code }, name);
      assert.strictEqual(r.rows(), 0, `${name}: nothing stored`);
      assert.deepStrictEqual(r.changes, [], `${name}: no recalculation`);
      const st = r.spot.status();
      assert.deepStrictEqual([st.ok, st.code, st.fails, st.callsToday], [false, code, 1, 1], name);
      assert.ok(!JSON.stringify(st).includes('evil.example'), 'nothing from the answer is quoted');
      // after a failure the automatic retry waits (back-off), the button is only bound by 1 per hour
      r.clock.t += 61 * 60000;
      assert.strictEqual((await r.spot.fetchNow()).code, 'backoff', name);
      assert.strictEqual(r.calls.length, 1, name);
      assert.ok((await r.spot.fetchNow({ manual: true })).performed, name);
      assert.strictEqual(r.calls.length, 2, name);
    }
    // failure then success: the failed state is cleared and rows arrive
    let bad = true;
    const r = rig({ respond: (q) => (bad ? reply('{}', { status: 503 }) : reply(good(q))) });
    await r.spot.fetchNow();
    bad = false;
    r.clock.t += 3 * 3600000;
    assert.strictEqual((await r.spot.fetchNow()).ok, true);
    assert.deepStrictEqual([r.spot.status().ok, r.spot.status().fails, r.spot.status().nextAt], [true, 0, null]);
    assert.ok(r.rows() > 700 && r.changes.length === 1);
  }

  // ---- limits: 24 per day, counted before the call; the next local day starts again
  {
    const r = rig({ respond: () => reply('{}', { status: 500 }) });
    setSetting(r.db, 'costs.spot.state', { lastAt: NOW - 2 * 3600000, ok: false, code: 'http', fails: 1, nextAt: null, day: '2026-12-06', calls: 24, rows: 0 });
    assert.deepStrictEqual(await r.spot.fetchNow({ manual: true }), { performed: false, code: 'rate.day' });
    assert.strictEqual(r.calls.length, 0);
    r.clock.t += 24 * 3600000;
    assert.strictEqual((await r.spot.fetchNow({ manual: true })).performed, true);
    assert.strictEqual(r.spot.status().callsToday, 1);
    // a hang counts too: the counter is saved before the call
    let release;
    const h = rig({ respond: () => new Promise((ok) => { release = () => ok(reply('{}', { status: 500 })); }) });
    const p = h.spot.fetchNow();
    await new Promise((ok) => setImmediate(ok));
    assert.strictEqual(getSetting(h.db, 'costs.spot.state').calls, 1);
    assert.strictEqual((await h.spot.fetchNow({ manual: true })).code, 'busy');
    release();
    await p;
  }

  // ---- timer: the delayed first look makes one call when on
  {
    const r = rig();
    const s = createSpot({ db: r.db, now: () => NOW, fetchImpl: async (u) => { r.calls.push({ url: u }); return reply(answer('2026-11-29', '2026-12-07')); }, sleep: () => Promise.resolve(), getTimeZone: () => TZ, hasSpotTariff: () => true });
    s.start();
    s.start();
    await new Promise((ok) => setTimeout(ok, 20));
    s.stop();
    assert.strictEqual(r.calls.length, 1);
  }

  // ---- with createCosts: the routes (admin), a spot tariff, recalculation marker
  const bus = new EventEmitter();
  const db = openDb(':memory:');
  i18n.init(db);
  const registry = new Registry({ db, bus });
  const recorder = { state: 'ok', get: () => null, save() {}, series: () => [], range: () => [] };
  const energy = createEnergy({ db, registry, recorder });
  const urls = [];
  const costs = createCosts({ db, recorder, registry, energy, getTimeZone: () => TZ, now: () => NOW, fetchImpl: async (u) => { urls.push(u); const q = parseUrl(u).q; return reply(answer(q.start, q.end)); } });
  const routes = createCostsRoutes({ costs });
  const call = async (method, url, body) => {
    let out;
    const handled = await routes({ method }, { writeHead() {}, end() {} }, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json: (o, status = 200) => { out = { status, o }; } });
    return { handled, out };
  };
  let r = await call('GET', '/api/v1/costs/spot');
  assert.strictEqual(r.out.status, 200);
  assert.deepStrictEqual([r.out.o.enabled, r.out.o.zone, r.out.o.hasSpotTariff], [false, 'DE-LU', false]);
  assert.strictEqual((await call('PUT', '/api/v1/costs/spot', { zone: 'XX' })).out.status, 400, 'wrong zone');
  assert.strictEqual((await call('PUT', '/api/v1/costs/spot', { enabled: 1 })).out.status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/costs/spot', { host: 'evil' })).out.status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/costs/spot', 'x')).out.status, 400);
  assert.strictEqual((await call('POST', '/api/v1/costs/spot/fetch', {})).out.status, 409, 'switch off: no call');
  assert.strictEqual((await call('POST', '/api/v1/costs/spot/fetch', { x: 1 })).out.status, 400);
  assert.strictEqual(urls.length, 0);
  assert.strictEqual((await call('PUT', '/api/v1/costs/spot', { enabled: true })).out.status, 200);
  assert.strictEqual((await call('POST', '/api/v1/costs/spot/fetch', {})).out.status, 409, 'no spot tariff: no call');
  costs.saveTariffs({ buy: [{ id: 's', name: 'Boerse', from: '2026-01-01', to: null, kind: 'spot', spot: { adderNetCt: 2, vatPct: 19, fallbackCt: 33 } }], feed: [] });
  assert.strictEqual(urls.length, 0, 'saving a tariff makes no call');
  r = await call('POST', '/api/v1/costs/spot/fetch', {});
  assert.strictEqual(r.out.status, 200);
  assert.strictEqual(r.out.o.ok, true);
  assert.strictEqual(urls.length, 1);
  assert.strictEqual(r.out.o.status.coverage.tomorrow, true);
  assert.strictEqual(getSetting(db, 'costs.state').dirtyFrom !== null, true, 'days are marked for recalculation');
  assert.ok(costs.imports.hasPrices() && costs.imports.priceMap(sec('2026-12-05'), sec('2026-12-06')).size >= 80, 'tariff of kind spot reads the fetched prices');
  r = await call('POST', '/api/v1/costs/spot/fetch', {});
  assert.strictEqual(r.out.status, 429, '1 per hour');
  assert.strictEqual(r.out.o.code, 'costs.spot.rate.hour');
  assert.strictEqual(urls.length, 1);
  assert.ok(costs.status() && JSON.stringify(costs.spot.status()).length < 2000);
  // the page: card with license notice and no inline script, both languages
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    let html;
    await routes({ method: 'GET' }, { writeHead() {}, end(t) { html = t; } }, { url: '/energy-costs', rawBody: '', json() {} });
    assert.ok(html.includes('id="c-spot"') && html.includes('id="s-enabled"') && html.includes('data-act="spot-fetch"'));
    assert.ok(html.includes(i18n.t(lang, 'costs.spot.license')) && /CC BY 4\.0/.test(html) && /SMARD\.de/.test(html), `${lang}: attribution on the card`);
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(html));
    assert.ok(!html.includes('title="costs.spot') && !html.includes('>costs.spot.'), `${lang}: no missing text`);
  }
  i18n.setHousehold('de');

  // ---- DENY: 401 without a session (password on); user port has no such route
  const auth = createAuth({ db });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({ version: 't', timeZone: TZ, hm: { connected: false }, entities: 0, users: 0, climateLive: false }), arbiter, auth, captureFile: null, userPort: 8821, rawRoutes: [], routes: [routes] });
  await new Promise((ok) => admin.listen(0, '127.0.0.1', ok));
  const reqA = (m, p, b) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: admin.address().port, method: m, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    q.on('error', reject); q.end(b);
  });
  assert.strictEqual(await reqA('GET', '/api/v1/costs/spot'), 200, 'password off: reachable');
  await reqA('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await reqA('POST', '/api/v1/auth/confirm', '{}');
  const before = urls.length;
  for (const [m, p, b] of [['GET', '/api/v1/costs/spot'], ['PUT', '/api/v1/costs/spot', '{"enabled":false}'], ['POST', '/api/v1/costs/spot/fetch', '{}']]) assert.strictEqual(await reqA(m, p, b), 401, `${m} ${p}`);
  assert.strictEqual(urls.length, before, 'no call without a session');
  assert.strictEqual(costs.spot.settings().enabled, true, 'nothing changed');
  admin.close();
  const lib = path.join(__dirname, '..', 'lib');
  for (const f of ['web/user.js', 'web/userApi.js', 'web/external.js']) {
    const p = path.join(lib, f);
    if (fs.existsSync(p)) assert.ok(!/costs\/spot|spot\.js|fetchNow/.test(fs.readFileSync(p, 'utf8')), `${f}: no spot route on the user port`);
  }
  // static: read only, one fixed host, no way to command a device
  const src = fs.readFileSync(path.join(lib, 'history', 'spot.js'), 'utf8').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/arbiter|\.command\(|\.send\(|\beval\b|new Function|require\('child_process'\)/i.test(src));
  assert.deepStrictEqual(src.match(/https?:\/\/[^\s'`/]+/g), ['https://${HOST}'], 'one URL literal');
  assert.strictEqual((src.match(/energy-charts\.info/g) || []).length, 1, 'the host is written once');
  assert.ok(/redirect: 'error'/.test(src));

  // ---- restore keeps the switch off (full backup, switch on in the backup)
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-spot-'));
    const NAMES = { config: 'advanced-controller.db', timeseries: 'timeseries.db' };
    const cdb = openDb(path.join(dir, NAMES.config));
    const store = new TimeSeriesStore(path.join(dir, NAMES.timeseries)).open();
    const rec = { state: 'ok', file: store.filePath, store, flush() {}, status: () => ({ state: 'ok', bytes: 0, walBytes: 0, series: 1, lastError: null }) };
    const b = new Backups({ db: cdb, dataDir: dir, configFile: path.join(dir, NAMES.config), recorder: rec, auth: { isOn: () => true }, calendar: { timeZone: () => TZ } });
    setSetting(cdb, 'costs.spot', { enabled: true, zone: 'AT' });
    const full = await b.create({ kind: 'manual', includeHistory: false, includeSecrets: true });
    const red = await b.create({ kind: 'manual', includeHistory: false });
    for (const bk of [full, red]) {
      await b.stageRestore(bk.name, { restoreHistory: false });
      const applied = applyStagedRestore({ dataDir: dir, names: NAMES });
      assert.ok(applied.applied.includes(NAMES.config));
      const after = openDb(path.join(dir, NAMES.config));
      assert.deepStrictEqual(getSetting(after, 'costs.spot'), { enabled: false, zone: 'AT' }, 'the switch is off after a restore, the zone stays');
      after.close();
    }
    store.close(); try { cdb.close(); } catch { /* closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }

  console.log('spot: ok');
})().catch((e) => { console.error(e); process.exit(1); });
