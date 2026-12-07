'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const i18n = require('../lib/core/i18n');

const ALLOW_SAME = new Set(['common.ok', 'nav.system', 'lang.de', 'lang.en', 'cap.setpoint', 'glossary.connector.term', 'glossary.variable.term', 'app.nav.home']); // brands, acronyms, endonyms
ALLOW_SAME.add('dboard.tab.manager').add('help.dboard.manager.title'); // the same word in both languages
const ph = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');

(async () => {
  const app = (f) => pathToFileURL(path.join(__dirname, '..', 'lib', 'web', 'app', f)).href;
  const mod = await import(app('i18n.mjs'));
  const cats = {};
  for (const l of ['de', 'en']) {
    cats[l] = (await import(app(`i18n-${l}.mjs`))).default;
    assert.deepStrictEqual(i18n.readModuleJson(`i18n-${l}.mjs`), cats[l], `loader == import (${l})`);
  }
  assert.deepStrictEqual(Object.keys(cats.de).sort(), Object.keys(cats.en).sort(), 'same keys');
  for (const k of Object.keys(cats.de)) {
    for (const l of ['de', 'en']) assert.ok(typeof cats[l][k] === 'string' && cats[l][k].trim(), `${l}.${k} empty`);
    assert.strictEqual(ph(cats.de[k]), ph(cats.en[k]), `placeholders ${k}`);
    if (!ALLOW_SAME.has(k)) assert.notStrictEqual(cats.de[k], cats.en[k], `${k} is untranslated`);
  }

  // parity CommonJS vs ESM, and the German/English specifics
  const ts = Date.UTC(2026, 0, 12, 14, 15); // Berlin: 15:15
  const tz = 'Europe/Berlin';
  for (const l of ['de', 'en']) {
    mod.setMessages(l, cats[l]);
    assert.strictEqual(mod.lang(), l);
    const same = (a, b, what) => assert.strictEqual(a, b, `${what} ${l}`);
    for (const n of [0, 1, -1234.5, 1234567.891, 0.5, -0.0004, 12]) for (const d of [undefined, 0, 1, 2]) same(mod.fmtNumber(n, d), i18n.fmtNumber(l, n, d), `num ${n} ${d}`);
    same(mod.fmtTime(ts, tz), i18n.fmtTime(l, ts, tz), 'time');
    same(mod.fmtDate(ts, tz), i18n.fmtDate(l, ts, tz), 'date');
    same(mod.fmtDateTime(ts, tz), i18n.fmtDateTime(l, ts, tz), 'datetime');
    for (const d of [0, 10e3, 60e3, 5 * 60e3, 3600e3, 3 * 3600e3, 30 * 3600e3, 5 * 86400e3, -5000]) same(mod.fmtAgo(ts, ts + d), i18n.fmtAgo(l, ts, ts + d), `ago ${d}`);
    same(mod.t('common.save'), i18n.t(l, 'common.save'), 't');
    same(mod.tn('ago.minutes', 1), i18n.tn(l, 'ago.minutes', 1), 'tn1');
    same(mod.tn('ago.minutes', 3), i18n.tn(l, 'ago.minutes', 3), 'tn3');
    same(mod.t('nope.key'), 'nope.key', 'missing key');
  }
  assert.strictEqual(i18n.fmtNumber('de', 1234.5, 1), '1.234,5');
  assert.strictEqual(i18n.fmtNumber('en', 1234.5, 1), '1,234.5');
  assert.strictEqual(i18n.fmtNumber('de', 1234.5), '1.234,5');
  assert.strictEqual(i18n.fmtNumber('de', -0.0004, 1), '0,0');
  assert.strictEqual(i18n.fmtTime('de', ts, tz), '15:15');
  assert.strictEqual(i18n.fmtTime('en', Date.UTC(2026, 0, 12, 23, 5), 'UTC'), '23:05');
  assert.strictEqual(i18n.fmtTime('en', Date.UTC(2026, 0, 12, 0, 5), 'UTC'), '00:05');
  assert.strictEqual(i18n.fmtDate('de', ts, tz), '12.01.2026');
  assert.strictEqual(i18n.fmtDate('en', ts, tz), '12/01/2026');
  assert.strictEqual(i18n.fmtDateTime('de', Date.UTC(2026, 0, 12, 2, 15), tz), '12.01.2026, 03:15');
  assert.strictEqual(i18n.fmtAgo('de', ts, ts + 5 * 60e3), 'vor 5 Minuten');
  assert.strictEqual(i18n.fmtAgo('de', ts, ts + 3600e3), 'vor 1 Stunde');
  assert.strictEqual(i18n.fmtAgo('en', ts, ts + 2 * 86400e3), '2 days ago');
  assert.strictEqual(i18n.fmtAgo('en', ts, ts + 1000), 'just now');
  assert.strictEqual(i18n.t('de', 'x.{y}'), 'x.{y}');

  // household setting, per-user override
  const db = openDb(':memory:');
  i18n.init(db);
  assert.strictEqual(i18n.household(), 'de');
  assert.strictEqual(i18n.langFor({ lang: null }), 'de');
  assert.strictEqual(i18n.langFor({ lang: 'en' }), 'en');
  assert.throws(() => i18n.setHousehold('fr'));
  i18n.setHousehold('en');
  assert.deepStrictEqual(getSetting(db, 'ui', null), { lang: 'en' });
  i18n.init(db);
  assert.strictEqual(i18n.household(), 'en', 'persisted');
  i18n.setHousehold('de');

  // admin routes: settings/ui and /app/<name>
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  assert.deepStrictEqual(JSON.parse((await req('GET', '/api/v1/settings/ui')).body), { lang: 'de' });
  assert.strictEqual((await req('PUT', '/api/v1/settings/ui', J, '{"lang":"en"}')).status, 200);
  assert.deepStrictEqual(JSON.parse((await req('GET', '/api/v1/settings/ui')).body), { lang: 'en' });
  for (const bad of ['{"lang":"fr"}', '{}', '{"lang":null}', 'nope', 'null']) assert.strictEqual((await req('PUT', '/api/v1/settings/ui', J, bad)).status, 400, bad);
  assert.strictEqual((await req('PUT', '/api/v1/settings/ui', {}, '{"lang":"de"}')).status, 415, 'JSON only');
  assert.strictEqual(i18n.household(), 'en');
  const m = await req('GET', '/app/i18n.mjs');
  assert.strictEqual(m.status, 200);
  assert.match(m.headers['content-type'], /^text\/javascript/);
  assert.strictEqual((await req('GET', '/app/i18n-de.mjs')).status, 200);
  for (const p of ['/app/app.mjs', '/app/sw.js', '/app/nope.mjs', '/app/../index.js']) assert.strictEqual((await req('GET', p)).status, 404, p);
  assert.strictEqual((await req('GET', '/app/icons.mjs')).status, 200); // allowlisted, now shipped

  // password on, no session: 401 for the API, no module leak
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  assert.strictEqual((await req('GET', '/api/v1/settings/ui')).status, 401);
  assert.strictEqual((await req('PUT', '/api/v1/settings/ui', J, '{"lang":"de"}')).status, 401);
  assert.strictEqual(i18n.household(), 'en', 'unchanged');
  const gated = await req('GET', '/app/i18n.mjs');
  assert.ok(!/text\/javascript/.test(gated.headers['content-type']) && !gated.body.includes('setMessages'), 'gated');
  const login = await req('POST', '/login', { 'Content-Type': 'application/x-www-form-urlencoded' }, 'password=longenough');
  const cookie = /ac_session=[0-9a-f]+/.exec(login.headers['set-cookie'][0])[0];
  assert.strictEqual((await req('GET', '/app/i18n.mjs', { Cookie: cookie })).status, 200);
  assert.strictEqual((await req('PUT', '/api/v1/settings/ui', { ...J, Cookie: cookie }, '{"lang":"de"}')).status, 200);
  server.close();
  console.log('i18n-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
