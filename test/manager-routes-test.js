'use strict';
// Manager tab and API: admin port only (401 with the password on and no session), escaped names, nothing on the user port, and the browser module.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const i18n = require('../lib/core/i18n');
const { Arbiter } = require('../lib/core/arbiter');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Panels } = require('../lib/panels/store');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createUserServer } = require('../lib/web/user');
const { createEnergyView } = require('../lib/dashboards/energy');
const { createDashboardRoutes } = require('../lib/dashboards/routes');
const { createManagerRoutes } = require('../lib/manager/routes');
const { managerFixture } = require('./fixtures/manager');

const ROOT = path.join(__dirname, '..');

(async () => {
  const f = await managerFixture();
  const { db, bus, registry, recorder, energy, costs, forecast, manager, notify, users, ids, at } = f;
  i18n.init(db);
  registry.setAlias(ids.dryer, '<img>"Dryer"');
  notify.savePushUser({ id: 'ntfy', name: 'Handy', key: 'fake-topic' });
  manager.saveSettings({ consumers: [{ id: ids.dryer, mode: 'notify', onKW: 1 }] });
  const usage = { usedBy: () => [] };
  const dash = createDashboardRoutes({ db, registry, recorder, energy, costs, forecast, manager, now: () => at.ms });
  const routes = [dash, createManagerRoutes({ manager, usage })];
  const arbiter = new Arbiter({ db, bus, registry, send: async () => { throw new Error('the manager never commands'); } });

  const servers = [];
  const listen = async (s) => { await new Promise((ok) => s.listen(0, '127.0.0.1', ok)); servers.push(s); return s.address().port; };
  const request = (port, method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body || ''), ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = null; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    q.on('error', reject); q.end(body);
  });
  const auth = createAuth({ db });
  const admin = await listen(createAdminServer({ registry, bus, getStatus: () => ({ version: 't', timeZone: 'Europe/Berlin', hm: { connected: false }, entities: 0, users: 0, climateLive: false }), arbiter, auth, captureFile: null, userPort: 8821, rawRoutes: [], routes }));

  // API
  let r = await request(admin, 'GET', '/api/v1/manager');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.body.settings.learn.enabled, r.body.recipients, r.body.consumers[0].mode, r.body.plan.battery.state], [true, [{ id: 'ntfy', name: 'Handy' }], 'notify', 'ok']);
  assert.ok(!r.text.includes('fake-topic'), 'push keys never leave notify');
  const before = JSON.stringify(manager.settings());
  for (const body of ['{"live":true}', '{"battery":{"mode":"charge"}}', 'not json', '[]']) assert.strictEqual((await request(admin, 'PUT', '/api/v1/manager', body)).status, 400, body);
  assert.strictEqual(JSON.stringify(manager.settings()), before);
  r = await request(admin, 'PUT', '/api/v1/manager', '{"battery":{"mode":"notify"}}');
  assert.deepStrictEqual([r.status, r.body.settings.battery.mode], [200, 'notify']);

  // the page, German and English
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    r = await request(admin, 'GET', '/dashboards/manager');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes(`lang="${lang}"`) && r.text.includes('src="/static/manager.mjs"') && !r.text.includes('dashboards.mjs') && !/<script(?![^>]*\bsrc=)/.test(r.text));
    assert.ok(r.text.includes('id="m-plan"') && r.text.includes('<svg class="chart"') && r.text.includes(i18n.t(lang, 'mgr.plan.title')) && r.text.includes('href="/dashboards/manager"'));
    assert.ok(r.text.includes('&lt;img&gt;') && !r.text.includes('<img>'), 'names are escaped');
    assert.ok(!r.text.includes('id="d-rec"') && !/mgr\./.test(r.text), 'no recording bar, no missing text');
    assert.ok(r.text.indexOf('id="m-plan"') < r.text.indexOf('id="m-live"') && r.text.indexOf('id="m-consumers"') < r.text.indexOf('id="m-battery"'), 'plan first');
    assert.ok(/<details class="ac-adv"><summary>[^<]+<\/summary><div id="m-learned">/.test(r.text) && r.text.includes('data-help="dboard.managerCons"'));
    for (const c of r.text.split('<section class="card').slice(1)) assert.ok(c.split('</section>')[0].includes('data-help="dboard.manager"'));
  }
  i18n.setHousehold('de');
  assert.ok((await request(admin, 'GET', '/dashboards/energy')).text.includes('href="/dashboards/manager"'));
  assert.strictEqual((await request(admin, 'GET', '/static/manager.mjs')).status, 200);

  // the browser module against a minimal DOM, talking to the real routes
  await browser(admin, request, manager, ids);

  // user port: nothing of the manager
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const anna = users.save({ name: 'Anna', role: 'admin', pin: '1234' });
  const user = await listen(createUserServer({ dashboards: createEnergyView({ energy, costs, registry, recorder, now: () => at.ms }), users, panels: new Panels({ db, bus, registry, ruleStore, variables }), registry, variables, ruleStore, arbiter, runtime: {}, bus, energy, costs, log: () => {} }));
  const cookie = { Cookie: `ac_user=${users.createToken(anna.id, { kind: 'session', scopes: ['read', 'control', 'view', 'account'] }).token}` };
  for (const p of ['/api/v1/app/dash/manager', '/api/v1/manager', '/dashboards/manager', '/dashboard/manager.mjs']) assert.strictEqual((await request(user, 'GET', p, '', cookie)).status, 404, p);
  assert.notStrictEqual((await request(user, 'PUT', '/api/v1/manager', '{}', cookie)).status, 200);
  r = await request(user, 'GET', '/dashboard?tab=manager', '', cookie);
  assert.ok(r.status === 200 && r.text.includes('data-api="/api/v1/app/dash/energy"') && !r.text.includes('manager'));

  // DENY: password on, no session
  await request(admin, 'POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await request(admin, 'POST', '/api/v1/auth/confirm', '{}');
  const stored = JSON.stringify(manager.settings());
  assert.strictEqual((await request(admin, 'GET', '/api/v1/manager')).status, 401);
  assert.strictEqual((await request(admin, 'PUT', '/api/v1/manager', '{"battery":{"mode":"off"}}')).status, 401);
  assert.strictEqual(JSON.stringify(manager.settings()), stored);

  for (const s of servers) { s.closeAllConnections(); s.close(); }
  console.log('manager-routes-test: ok');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

// Minimal DOM: just what manager.mjs and ui.mjs touch.
class Node_ {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this.listeners = {}; this.disabled = false; this.checked = false; this.value = ''; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'disabled') this.disabled = true; if (k === 'type') this.type = String(v); }
  append(...kids) { for (const k of kids) this.children.push(typeof k === 'string' ? { text: k } : k); }
  replaceChildren(...kids) { this.children = []; this.append(...kids.filter((k) => k !== null && k !== undefined)); }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  set textContent(v) { this.children = [{ text: String(v) }]; }
  get textContent() { return this.children.map((c) => (c.text !== undefined ? c.text : c.textContent)).join(''); }
  all(pred, out = []) { for (const c of this.children) { if (c.text !== undefined) continue; if (pred(c)) out.push(c); c.all(pred, out); } return out; }
}

async function browser(port, request, manager, ids) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-mgrdom-'));
  const app = `${pathToFileURL(path.join(ROOT, 'lib/web/app')).href}/`;
  for (const n of ['manager.mjs', 'compass.mjs']) fs.copyFileSync(path.join(ROOT, 'lib/web/admin-static', n), path.join(dir, n));
  fs.writeFileSync(path.join(dir, 'ui.mjs'), fs.readFileSync(path.join(ROOT, 'lib/web/admin-static/ui.mjs'), 'utf8').replace(/(['`])\/app\//g, `$1${app}`));
  const nodes = Object.fromEntries(['msg', 'm-control', 'm-learned', 'm-calc', 'm-batform', 'm-cons', 'm-notify', 'm-plan'].map((n) => [`#${n}`, new Node_('div')]));
  global.document = { documentElement: { lang: 'de' }, createElement: (t) => new Node_(t), createElementNS: (ns, t) => new Node_(t), createTextNode: (t) => ({ text: t }), querySelector: (s) => nodes[s] || null };
  const realFetch = global.fetch;
  global.fetch = async (url, opts = {}) => {
    const r = await request(port, opts.method || 'GET', url, opts.body);
    return { ok: r.status < 300, status: r.status, json: async () => r.body };
  };
  try {
    await import(pathToFileURL(path.join(dir, 'manager.mjs')).href);
    const text = (n) => nodes[`#${n}`].textContent;
    const find = (n, pred) => nodes[`#${n}`].all(pred);
    assert.ok(text('m-learned').includes(i18n.t('de', 'mgr.learned.home')) && text('m-learned').includes('<img>"Dryer"'), 'names are text, never markup');
    assert.strictEqual(find('m-learned', (n) => n.tag === 'svg').length, 3, 'one sparkline per profile');
    assert.strictEqual(find('m-calc', (n) => (n.attrs.class || '').startsWith('mcell')).length, 4);
    const radios = find('m-batform', (n) => n.attrs.type === 'radio');
    assert.deepStrictEqual(radios.map((x) => x.disabled), [false, false, true], 'charging cannot be chosen');
    for (const n of ['m-learned', 'm-calc', 'm-batform', 'm-cons', 'm-notify']) assert.ok(!/undefined|NaN|null|mgr\./.test(text(n)), `${n}: ${text(n)}`);
    // going live needs the confirmation dialog; back to dry run does not
    const toggle = () => find('m-control', (n) => n.tag === 'button')[0].listeners.click();
    let asked = 0;
    global.confirm = () => { asked += 1; return false; };
    await toggle();
    assert.deepStrictEqual([asked, manager.settings().live], [1, false]);
    global.confirm = () => true;
    await toggle();
    assert.strictEqual(manager.settings().live, true);
    global.confirm = () => { throw new Error('no dialog for the dry run'); };
    await toggle();
    assert.strictEqual(manager.settings().live, false);
    delete global.confirm;
    assert.ok(!/undefined|NaN|null|mgr\./.test(text('m-control')), text('m-control'));
    // tick a message and save
    find('m-notify', (n) => n.attrs.type === 'checkbox')[0].checked = true;
    await find('m-notify', (n) => n.tag === 'button')[0].listeners.click();
    await new Promise((ok) => setTimeout(ok, 100));
    assert.deepStrictEqual(manager.settings().notify.events.battery, ['ntfy']);
    await find('m-cons', (n) => n.tag === 'button' && n.attrs.class === 'primary')[0].listeners.click();
    await new Promise((ok) => setTimeout(ok, 100));
    assert.deepStrictEqual(manager.settings().consumers.map((c) => [c.id, c.mode, c.onKW]), [[ids.dryer, 'notify', 1]]);
    assert.ok(text('msg').includes(i18n.t('de', 'mgr.saved')));
  } finally {
    global.fetch = realFetch;
    delete global.document;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
