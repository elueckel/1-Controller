'use strict';
// S5.1 mail reports core: validation, formatting, schedule, routes (incl. deny). Fake SMTP only, in-memory db.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, setSetting, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { Notify } = require('../lib/core/notify');
const i18n = require('../lib/core/i18n');
const { DEFAULTS, validate, formatReport, MailReports } = require('../lib/history/mailReports');
const { createMailReportsRoutes } = require('../lib/web/mailReportsRoutes');

(async () => {
  assert.strictEqual(DEFAULTS.enabled, false);
  assert.strictEqual(validate({}).enabled, false);
  for (const bad of [{ to: 'a@example.test\r\nBcc: x@example.test' }, { to: 'a@example.test, b@example.test' }, { to: `${'a'.repeat(200)}@example.test` }, { at: '24:00' }, { weekday: 7 }, { weekday: '1' }, { nope: 1 }, { enabled: 'yes' }, []]) {
    assert.throws(() => validate(bad));
  }
  assert.strictEqual(validate({ to: 'a@example.test', at: '23:59', weekday: 0 }).weekday, 0);

  // formatting
  const data = {
    fromMs: Date.UTC(2026, 10, 22, 23), toMs: Date.UTC(2026, 10, 23, 23),
    energy: { state: 'ok', days: [{ ms: Date.UTC(2026, 10, 22, 23), p: 12.5, u: 8, i: 1, e: null }] },
    heating: { testMode: true, zones: [{ name: '<b>x</b>', status: 'ok', min: 19.5, avg: 21, max: 23 }] },
  };
  const de = formatReport(data, { kind: 'daily', lang: 'de', tz: 'Europe/Berlin' });
  assert.ok(de.subject.startsWith('Tagesübersicht 23.11.2026'), de.subject);
  assert.ok(de.text.includes('12,5') && de.text.includes('19,5 bis 23,0 °C, im Mittel 21,0 °C') && de.text.includes('<b>x</b>'));
  assert.ok(de.html.includes('&lt;b&gt;x&lt;/b&gt;') && !de.html.includes('<b>'));
  assert.ok(de.text.includes('Testmodus: es wurde nichts geschaltet'));
  const en = formatReport(data, { kind: 'weekly', lang: 'en', tz: 'Europe/Berlin', test: true });
  assert.ok(en.subject.startsWith('[Test] Weekly summary'), en.subject);
  assert.ok(formatReport(data, { kind: 'daily', lang: 'en', tz: 'Europe/Berlin' }).subject.startsWith('Daily summary'));
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
  for (const r of [de, en]) assert.ok(!uuid.test(r.text) && !uuid.test(r.subject));

  // fixtures
  const FAKE_PW = 'FAKE-SMTP-PW-5151';
  const sent = [];
  let boom = null;
  const sendMailImpl = async (cfg, mail) => { sent.push({ cfg, mail }); if (boom) throw new Error(`${boom} ${cfg.pass}`); };
  const db = openDb(':memory:');
  i18n.init(db);
  i18n.setHousehold('de');
  setSetting(db, 'notify', { smtp: { host: 'mail.invalid', pass: FAKE_PW } });
  const logs = [];
  const notify = new Notify({ db, sendMailImpl });
  let nowMs = Date.parse('2026-11-23T06:03:00Z'); // Monday 07:03 Berlin
  const aggCalls = [];
  const mk = (d = db) => new MailReports({
    db: d, notify, now: () => nowMs, log: (...a) => logs.push(a),
    energy: { settings: () => ({}) },
    recorder: { state: 'ok', get: () => true, aggregate: (id, st, f, t) => { aggCalls.push([id, st, f, t]); return { min: 19.5, avg: 21, max: 23 }[st]; } },
    registry: { get: () => null },
    climate: { zonesView: () => [{ name: '<b>x</b>', statusText: 'ok', temperatureEntityId: 'e1' }], settings: () => ({ enabled: false }) },
    calendar: { timeZone: () => 'Europe/Berlin' },
  });
  const mr = mk();

  // period across DST (Berlin falls back on 2026-10-25): the previous day is 25 h long
  const p = mr.period('daily', Date.parse('2026-10-26T06:00:00Z'));
  assert.strictEqual((p.toMs - p.fromMs) / 3600e3, 25);
  assert.strictEqual((mr.period('weekly', nowMs).toMs - mr.period('weekly', nowMs).fromMs) / 86400e3, 7);
  const prev = mr.build('daily');
  assert.ok(prev.text.includes('nicht eingerichtet') && prev.text.includes('Testmodus'));
  assert.ok(aggCalls.length === 3);
  assert.strictEqual(sent.length, 0);

  // schedule
  await mr.tick(); assert.strictEqual(sent.length, 0, 'disabled');
  mr.save({ enabled: true, to: 'me@example.test', at: '07:00', daily: true, weekly: true, weekday: 1 });
  nowMs = Date.parse('2026-11-23T05:30:00Z'); // 06:30
  await mr.tick(); assert.strictEqual(sent.length, 0, 'before at');
  nowMs = Date.parse('2026-11-23T06:03:00Z');
  await mr.tick();
  assert.strictEqual(sent.length, 2, 'daily + weekly on Monday');
  assert.ok(sent.every((s) => s.mail.to === 'me@example.test' && s.mail.text && s.mail.html.startsWith('<pre>')));
  assert.strictEqual(mr.last().ok, true);
  await mr.tick(); assert.strictEqual(sent.length, 2, 'same day');
  await mk().tick(); assert.strictEqual(sent.length, 2, 'restart');
  assert.ok(mr.status().next.startsWith('2026-11-24 07:00'));
  nowMs = Date.parse('2026-11-24T06:03:00Z'); // Tuesday
  await mr.tick(); assert.strictEqual(sent.length, 3, 'only daily on Tuesday');
  assert.ok(/^\[|Tages/.test(sent[2].mail.subject));
  mr.save({ ...mr.settings(), daily: false });
  nowMs = Date.parse('2026-11-25T06:03:00Z'); // Wednesday
  await mr.tick(); assert.strictEqual(sent.length, 3, 'weekly only on its weekday');

  // failure: logged without error text, scrubbed, not retried
  mr.save({ ...mr.settings(), daily: true });
  boom = 'smtp down';
  await mr.tick();
  assert.strictEqual(sent.length, 4);
  assert.deepStrictEqual(logs.at(-1), ['Mail report failed', 'warn', { code: 'mailreports.failed' }]);
  assert.ok(mr.last().error.includes('smtp down') && !mr.last().error.includes(FAKE_PW) && mr.last().error.length <= 200);
  assert.strictEqual(mr.last().ok, false);
  await mr.tick(); assert.strictEqual(sent.length, 4, 'no retry');
  boom = null;

  // routes
  const routes = createMailReportsRoutes({ mailReports: mr });
  const call = async (method, url, body) => {
    let out = null;
    const handled = await routes({ method }, {}, { url: url.split('?')[0], params: new URLSearchParams(url.split('?')[1]), rawBody: body === undefined ? '' : JSON.stringify(body), json: (o, s = 200) => { out = { status: s, body: o }; } });
    assert.ok(handled);
    return out;
  };
  const before = JSON.stringify(mr.settings());
  assert.strictEqual((await call('PUT', '/api/v1/mail-reports', { at: '99:00' })).status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/mail-reports', { to: 'a@example.test\r\nb' })).body.code, 'mailReports.invalid');
  assert.strictEqual(JSON.stringify(mr.settings()), before);
  assert.strictEqual((await call('GET', '/api/v1/mail-reports')).body.settings.to, 'me@example.test');
  const n0 = sent.length;
  const pv = await call('GET', '/api/v1/mail-reports/preview?kind=weekly');
  assert.ok(pv.body.subject && pv.body.text);
  assert.strictEqual((await call('GET', '/api/v1/mail-reports/preview?kind=x')).status, 400);
  assert.strictEqual(sent.length, n0, 'preview sends nothing');
  assert.strictEqual((await call('POST', '/api/v1/mail-reports/test', { kind: 'daily', to: 'evil@example.test' })).status, 400);
  assert.strictEqual((await call('POST', '/api/v1/mail-reports/test', { kind: 'monthly' })).status, 400);
  assert.strictEqual(sent.length, n0, 'no send on bad test body');
  mr.save({ ...mr.settings(), enabled: false });
  assert.strictEqual((await call('POST', '/api/v1/mail-reports/test', { kind: 'daily' })).status, 200);
  assert.strictEqual(sent.length, n0 + 1);
  assert.strictEqual(sent.at(-1).mail.to, 'me@example.test');
  assert.ok(sent.at(-1).mail.subject.startsWith('[Testmail] '));
  boom = 'smtp down';
  const f = await call('POST', '/api/v1/mail-reports/test', { kind: 'daily' });
  assert.strictEqual(f.status, 502);
  assert.ok(!JSON.stringify(f.body).includes(FAKE_PW));
  boom = null;
  mr.save({ ...mr.settings(), to: '' });
  assert.strictEqual((await call('POST', '/api/v1/mail-reports/test', { kind: 'daily' })).status, 409);
  mr.save({ ...mr.settings(), to: 'me@example.test' });
  setSetting(db, 'notify', { smtp: { host: '' } });
  const nh = await call('POST', '/api/v1/mail-reports/test', { kind: 'daily' });
  assert.strictEqual(nh.status, 400);
  assert.strictEqual(nh.body.code, 'smtp.noHost');

  // page: no address in the HTML (the module fills the form through the API), no inline script, status in words
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    for (const smtpHost of ['mail.invalid', '']) {
      setSetting(db, 'notify', { smtp: { host: smtpHost, pass: FAKE_PW } });
      let html = '';
      assert.ok(await routes({ method: 'GET' }, { writeHead() {}, end: (h) => { html = h; } }, { url: '/mail-reports', rawBody: '', json() {} }));
      assert.ok(!html.includes('me@example.test') && !html.includes(FAKE_PW), `${lang}: address or secret in the page`);
      assert.ok(!/<script(?![^>]*\bsrc=)/.test(html) && html.includes('src="/static/mail-reports.mjs"'), `${lang}: inline script`);
      assert.ok(html.includes('id="mr-out"') && html.includes('data-help="mailreports.send"') && html.includes('<details class="ac-adv">'));
      assert.strictEqual(html.includes('class="ac-needs"'), smtpHost === '', `${lang}: setup helper only without SMTP host`);
    }
  }
  i18n.setHousehold('de');
  setSetting(db, 'notify', { smtp: { host: 'mail.invalid', pass: FAKE_PW } });
  assert.ok(!/innerHTML/.test(require('node:fs').readFileSync(require('node:path').join(__dirname, '../lib/web/admin-static/mail-reports.mjs'), 'utf8')), 'module uses innerHTML');

  // DENY: a real admin server with the password on answers 401 without a session
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const getStatus = () => ({ version: '9.9.9', timeZone: 'Europe/Berlin', hm: { connected: false }, entities: 0, users: 0, climateLive: false });
  const server = createAdminServer({ registry, bus, getStatus, arbiter, auth, captureFile: null, userPort: 8821, rawRoutes: [], routes: [routes] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const J = JSON.stringify;
  const reqJ = (m, p, b) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method: m, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject); r.end(b);
  });
  assert.strictEqual(await reqJ('GET', '/api/v1/mail-reports'), 200, 'password off: reachable');
  await reqJ('POST', '/api/v1/auth/password', J({ password: 'longenough', password2: 'longenough' }));
  await reqJ('POST', '/api/v1/auth/confirm', '{}');
  const n1 = sent.length;
  assert.strictEqual(await reqJ('GET', '/api/v1/mail-reports'), 401);
  assert.strictEqual(await reqJ('PUT', '/api/v1/mail-reports', J({ enabled: true })), 401);
  assert.strictEqual(await reqJ('POST', '/api/v1/mail-reports/test', J({ kind: 'daily' })), 401);
  assert.strictEqual(sent.length, n1);
  assert.strictEqual(getSetting(db, 'mailReports', {}).enabled, false);
  server.close();
  console.log('mail-reports: ok');
})().catch((e) => { console.error(e); process.exit(1); });
