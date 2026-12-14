'use strict';
// Sun protection (/sunvent) and ventilation (/ventilation) are two pages with one browser module. Pages in de/en, the split (deny: no
// ventilation parts on /sunvent), the login page without a session, NAV, catalogue and help, the module guards. Fake clock, in-memory DB.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const i18n = require('../lib/core/i18n');
const { NAV, esc } = require('../lib/web/adminShell');
const { Climate } = require('../lib/climate/climate');
const { createClimateRoutes } = require('../lib/climate/routes');
const { ventilationPage } = require('../lib/climate/pages');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const bare = (h) => h.replace(/<style>[\s\S]*?<\/style>/, '');

(async () => {
  const now = () => Date.UTC(2026, 5, 21, 10);
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now });
  const calendar = new Calendar({ db, now });
  calendar.setHome({ latitude: 52.52, longitude: 13.4, timeZoneId: 'Europe/Berlin' });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const ruleStore = new RuleStore({ db, bus, now });
  const arbiter = new Proxy({}, { get() { throw new Error('a page must never touch the arbiter'); } });
  const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, groups, notify: new Notify({ db }), publish: (i, o) => registry.sync('climate', i, o), now });
  const cr = createClimateRoutes({ climate });
  const call = async (url) => {
    const out = {};
    out.handled = await cr({ method: 'GET' }, { writeHead() {}, end(t) { out.html = t; } }, { url, rawBody: '', json() {} });
    return out;
  };
  const index = i18n.readModuleJson('help-index.mjs');
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };

  // ---------------------------------------------------------------- /ventilation, de and en
  const pages = {};
  for (const l of ['de', 'en']) {
    i18n.setHousehold(l);
    const r = await call('/ventilation');
    const h = r.html;
    assert.ok(r.handled && h.includes(`lang="${l}"`), `${l}: 200`);
    assert.ok(h.includes(esc(i18n.t(l, 'climate.page.title.ventilation'))), `${l}: title`);
    assert.ok(/aria-current="page"[^>]*href="\/ventilation"|href="\/ventilation"[^>]*aria-current="page"/.test(h), `${l}: current in the navigation`);
    for (const x of ['id="sv-vent-head"', 'data-help="sunvent.vent"', 'id="sv-vent-add"', 'id="sv-vent-missing"', 'id="sv-vents"', 'id="sv-sim"', 'id="sv-sim-body"', 'src="/static/sunvent.mjs"']) assert.ok(h.includes(x), `${l}: ${x}`);
    assert.ok(h.indexOf('id="sv-vents"') < h.indexOf('id="sv-sim"'), `${l}: vents before the simulator`);
    assert.ok(!h.includes('id="sv-areas"'), `${l}: no sun areas on the ventilation page`);
    assert.ok(!/<script(?![^>]*src=)[^>]*>/.test(h), `${l}: no inline script`);
    assert.ok(!/Sturm|Frost|storm|frost/i.test(bare(h)), `${l}: no storm or frost`);
    for (const c of h.split('<section class="card"').slice(1)) { const m = /data-help="([^"]*)"/.exec(c.split('</section>')[0]); assert.ok(m && index[m[1]], `${l}: card with a known help id`); }
    // /sunvent: deny, the ventilation part is gone, a link points over
    const s = (await call('/sunvent')).html;
    assert.ok(!s.includes('id="sv-vents"') && !s.includes('sv-vent-head'), `${l}: /sunvent has no ventilation part`);
    assert.ok(s.includes('href="/ventilation"'), `${l}: /sunvent links to /ventilation`);
    pages[l] = h;
  }
  i18n.setHousehold('de');
  assert.notStrictEqual(pages.de, pages.en);
  assert.ok(typeof ventilationPage({ settings: {}, sunvent: { settings: {}, areas: [], vent: { items: [] } } }) === 'string');

  // ---------------------------------------------------------------- login page without a session
  {
    const { createAuth } = require('../lib/web/auth');
    const { createAdminServer } = require('../lib/web/admin');
    const adb = openDb(':memory:');
    const abus = new EventEmitter();
    const server = createAdminServer({ registry: new Registry({ db: adb, bus: abus }), bus: abus, getStatus: () => ({}), arbiter: { command: async () => ({}) }, auth: createAuth({ db: adb }), captureFile: null, routes: [cr] });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const hreq = (method, p, body) => new Promise((resolve, reject) => { const q = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => { let d = ''; res.on('data', (x) => { d += x; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); }); q.on('error', reject); q.end(body); });
    assert.ok((await hreq('GET', '/ventilation')).body.includes('id="sv-vents"'), 'page without a password');
    await hreq('POST', '/api/v1/auth/password', JSON.stringify({ password: 'longenough', password2: 'longenough' }));
    await hreq('POST', '/api/v1/auth/confirm', '{}');
    assert.ok(!(await hreq('GET', '/ventilation')).body.includes('id="sv-vents"'), 'with a password and no session: the login page');
    server.close();
  }

  // ---------------------------------------------------------------- NAV, catalogue, help
  const climateNav = NAV.find((g) => g.group === 'climate').items;
  assert.deepStrictEqual(climateNav.map((x) => x[0]), ['/climate', '/shading', '/sunvent', '/ventilation', '/warnings']);
  assert.strictEqual(climateNav[3][1], 'nav.climate.ventilation');
  assert.strictEqual(cats.de['nav.climate.ventilation'], 'Lüften');
  assert.strictEqual(cats.en['nav.climate.ventilation'], 'Ventilation');
  assert.strictEqual(index['page.climate.ventilation'].page, '/ventilation');
  for (const k of ['nav.climate.ventilation', 'climate.page.title.ventilation', 'climate.page.lede.ventilation', 'help.page.climate.ventilation.title', 'help.page.climate.ventilation.short', 'help.page.climate.ventilation.long', 'sunvent.ventMoved', 'sunvent.rulesCategory']) {
    for (const l of ['de', 'en']) assert.ok(typeof cats[l][k] === 'string' && cats[l][k].trim(), `${l} ${k}`);
    assert.notStrictEqual(cats.de[k], cats.en[k], `${k}: de differs from en`);
  }
  for (const l of ['de', 'en']) {
    const n = cats[l]['help.page.climate.ventilation.long'].split('\n').length;
    assert.ok(n >= 3 && n <= 6, `${l}: long help has 3 to 6 lines`);
    assert.ok(!/\{/.test(cats[l]['help.page.climate.ventilation.long'] + cats[l]['help.page.climate.ventilation.short']), `${l}: no placeholder in the help text`);
  }

  // ---------------------------------------------------------------- source: one module, two guards, the old link, the API stays
  const mjs = read('lib/web/admin-static/sunvent.mjs');
  assert.ok(mjs.includes("location.replace('/ventilation')"), 'old #vent links are forwarded');
  assert.ok(mjs.includes("const SUN = !!document.querySelector('#sv-areas')") && mjs.includes("const VENT = !!document.querySelector('#sv-vents')"), 'both page guards');
  assert.ok(/api\('GET', '\/api\/v1\/climate\/sunvent'\)/.test(mjs) && mjs.includes('/api/v1/climate/sunvent/vents'), 'API paths unchanged');
  assert.ok(/choices\s*=\s*null|choices \? /.test(read('lib/web/admin-static/sunvent-sim.mjs')), 'the simulator accepts choices = null');
  console.log('sunvent-pages: ok');
})().catch((e) => { console.error(e); process.exit(1); });
