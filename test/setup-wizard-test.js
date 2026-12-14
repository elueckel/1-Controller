'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { setupSteps, currentStep, nextSteps, STEP_IDS } = require('../lib/web/adminHealth');
const i18n = require('../lib/core/i18n');

// --- setupSteps: detail and skipped ---
const st = { hm: { connected: true }, entities: 7, users: 1, backupSchedule: true, backupAt: '03:30', backup: { smb: { enabled: true } }, ideas: 2, householdSet: true, forecast: { enabled: false }, ecowitt: { hasStation: true } };
const by = (a) => Object.fromEntries(a.map((s) => [s.id, s]));
const s1 = by(setupSteps({ status: st, passwordOn: true, skipped: ['weather', 'user', 'notify'], lang: 'de' }));
assert.deepStrictEqual(Object.keys(s1), STEP_IDS);
assert.strictEqual(s1.import.detail, '7 Geräte übernommen');
assert.ok(s1.backup.detail.includes('03:30') && s1.backup.detail.includes('Netzlaufwerk an'));
assert.strictEqual(s1.ideas.detail, '2 von 4 Ideen angelegt (ausgeschaltet)');
assert.ok(s1.weather.done && !s1.weather.skipped, 'done is the real state: skipping a done step changes nothing');
assert.ok(s1.user.done && !s1.user.skipped);
assert.ok(!s1.notify.done && s1.notify.skipped && s1.notify.extra && !s1.password.extra);
assert.ok(setupSteps({ status: {}, lang: 'en' }).find((s) => s.id === 'hcu').detail === 'HCU not connected.');
// ideas: own rules count too, so the Home card does not ask an owner with rules of his own forever
const ideasStep = (status) => by(setupSteps({ status, lang: 'de' })).ideas;
assert.deepStrictEqual([ideasStep({ ideas: 0, ownRules: 3 }).done, ideasStep({ ideas: 0, ownRules: 3 }).detail], [true, 'Eigene Regeln vorhanden: 3']);
assert.strictEqual(ideasStep({ ideas: 0, ownRules: 0 }).done, false);
const allDone = (extra) => nextSteps(setupSteps({ status: { ...st, ideas: 0, ownRules: 1, notifyReady: true, ...extra }, passwordOn: true, lang: 'de' })).map((s) => s.id);
assert.deepStrictEqual(allDone(), []);
assert.deepStrictEqual(allDone({ ownRules: 0 }), ['ideas']);
// current step skips skipped steps
const s2 = setupSteps({ status: { hm: { connected: false } }, passwordOn: false, skipped: ['password'], lang: 'en' });
assert.strictEqual(currentStep(s2), 'hcu');
assert.strictEqual(currentStep(setupSteps({ status: {}, passwordOn: false, lang: 'en' })), 'password');

// --- static guards on the browser module ---
const src = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/setup.mjs'), 'utf8');
assert.ok(!/\/api\/v1\/forecast/.test(src) && !/enabled: true/.test(src), 'wizard never switches the forecast or anything else on');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const server = createAdminServer({ db, registry, bus, getStatus: () => ({ users: 1, hm: { connected: true }, ideas: 1 }), arbiter, auth, captureFile: null });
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
  const put = (b) => req('PUT', '/api/v1/settings/setup', J, typeof b === 'string' ? b : JSON.stringify(b));

  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const r = await req('GET', '/setup');
    assert.strictEqual(r.status, 200);
    for (const id of STEP_IDS) assert.ok(r.body.includes(`<li id="${id}"`), `${lang} ${id}`);
    assert.strictEqual((r.body.match(/<ol class="ac-steps">/g) || []).length, 2, 'two lists');
    assert.ok(r.body.includes(i18n.t(lang, 'setup.groupCore')) && r.body.includes(i18n.t(lang, 'setup.groupMore')));
    assert.ok(r.body.includes(i18n.t(lang, 'setup.more.ideas.title')) && /data-skipped="false"/.test(r.body));
    assert.ok(!r.body.includes('href="/setup#password"'));
  }
  assert.ok(/Pflicht/.test(i18n.t('de', 'setup.progress', { done: 1, total: 2 })) && /required/.test(i18n.t('en', 'setup.progress', { done: 1, total: 2 })));
  i18n.setHousehold('de');

  assert.deepStrictEqual(JSON.parse((await req('GET', '/api/v1/settings/setup')).body), { skipped: [] });
  const ok = await put({ skipped: ['weather', 'weather', 'notify'] });
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(JSON.parse(ok.body).skipped, ['weather', 'notify']);
  assert.deepStrictEqual(getSetting(db, 'setup', {}).skipped, ['weather', 'notify']);
  assert.ok(/<li id="weather" data-done="false" data-skipped="true"/.test((await req('GET', '/setup')).body));
  assert.deepStrictEqual(JSON.parse((await req('GET', '/api/v1/admin/health')).body).steps.filter((s) => s.skipped).map((s) => s.id), ['weather', 'notify']);
  assert.strictEqual((await put({ skipped: ['nope'] })).status, 400);
  assert.strictEqual((await put({ skipped: 'weather' })).status, 400);
  assert.strictEqual((await put({})).status, 400);
  assert.strictEqual((await put('{bad')).status, 400);
  assert.strictEqual((await put({ skipped: Array(11).fill('weather') })).status, 400);
  assert.deepStrictEqual(getSetting(db, 'setup', {}).skipped, ['weather', 'notify'], 'rejected bodies change nothing');
  assert.strictEqual((await put({ skipped: [] })).status, 200);

  // legacy: the removed 'remote' step may still sit in an old row; it is filtered on read, and the strict PUT rejects it
  setSetting(db, 'setup', { skipped: ['remote', 'weather'] });
  assert.deepStrictEqual(JSON.parse((await req('GET', '/api/v1/settings/setup')).body), { skipped: ['weather'] });
  assert.ok(!(await req('GET', '/setup')).body.includes('<li id="remote"'));
  assert.ok(!JSON.parse((await req('GET', '/api/v1/admin/health')).body).steps.some((s) => s.id === 'remote'));
  assert.strictEqual((await put({ skipped: ['remote'] })).status, 400);
  assert.strictEqual((await put({ skipped: [] })).status, 200);

  // deny: no JSON content type, then password on and no session
  assert.strictEqual((await req('PUT', '/api/v1/settings/setup', { 'Content-Type': 'text/plain' }, '{"skipped":[]}')).status, 415);
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  assert.strictEqual((await put({ skipped: ['weather'] })).status, 401);
  assert.strictEqual((await req('GET', '/api/v1/settings/setup')).status, 401);
  assert.deepStrictEqual(getSetting(db, 'setup', {}).skipped, [], 'denied PUT changed nothing');
  server.close();
  console.log('setup-wizard: ok');
})().catch((e) => { console.error(e); process.exit(1); });
