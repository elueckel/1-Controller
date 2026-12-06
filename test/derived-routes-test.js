'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Appliances } = require('../lib/connectors/derived/appliances');
const { createDerivedRoutes } = require('../lib/connectors/derived/routes');

const db = openDb(':memory:');
const registry = new Registry({ db, bus: new EventEmitter() });
registry.sync('hm', [{ deviceId: 'PLUG', channelIndex: 0, field: 'power', capability: 'power', name: 'Plug', unit: 'W', value: 0 }]);
const plug = registry.idFor('hm', 'PLUG', 0, 'power');
const appliances = new Appliances({ db, registry, publish: (items, o) => registry.sync('derived', items, o) });
const i18n = require('../lib/core/i18n');
const route = createDerivedRoutes({ appliances, tz: () => 'Europe/Berlin' });

async function call(method, url, body) {
  let out; let html; let status;
  const res = { writeHead(s) { status = s; }, end(t) { html = t; } };
  const json = (o, st = 200) => { out = { status: st, o }; };
  const [path, query] = url.split('?');
  const handled = await route({ method }, res, { url: path, params: new URLSearchParams(query || ''), rawBody: body === undefined ? '' : JSON.stringify(body), json });
  return { handled, out, html, status };
}

(async () => {
  let r = await call('POST', '/api/v1/appliances', { name: '<b>Washer</b>', powerEntityId: plug });
  assert.strictEqual(r.out.status, 201);
  const id = r.out.o.id;
  assert.strictEqual((await call('GET', '/api/v1/appliances')).out.o.length, 1);
  assert.strictEqual((await call('POST', '/api/v1/appliances', { name: '', powerEntityId: plug })).out.status, 400);
  assert.strictEqual((await call('POST', '/api/v1/appliances', { name: 'X', powerEntityId: 'nope' })).out.status, 400);

  const base = `/api/v1/appliances/${id}`;
  r = await call('POST', `${base}/calibration/start`);
  assert.strictEqual(r.out.o.status, 'calibrating');
  assert.ok(r.out.o.calibration);
  r = await call('POST', `${base}/calibration/evaluate`);
  assert.strictEqual(r.out.o.calibration.hasResult, true);
  r = await call('POST', `${base}/calibration/apply`, { powerThresholdW: 10, minRuntimeMinutes: 3, finishDelayMinutes: 6 });
  assert.strictEqual(r.out.o.status, 'active');
  assert.strictEqual(r.out.o.powerThresholdW, 10);
  assert.strictEqual((await call('POST', `${base}/calibration/cancel`)).out.status, 200);
  assert.strictEqual((await call('POST', `${base}/reset`)).out.status, 200);
  assert.strictEqual((await call('POST', '/api/v1/appliances/nope/reset')).out.status, 404);

  r = await call('GET', '/appliances');
  assert.ok(r.html.includes('&lt;b&gt;Washer'), 'page escapes names');
  assert.ok(!r.html.includes('<b>Washer'));

  // apply: a non-number is a 400 and the row stays as it was
  const before = JSON.stringify(appliances.get(id));
  r = await call('POST', `${base}/calibration/apply`, { powerThresholdW: 'abc' });
  assert.strictEqual(r.out.status, 400);
  assert.strictEqual(JSON.stringify(appliances.get(id)), before);

  // list and wizard, both languages
  const page = async (lang, url) => { i18n.setHousehold(lang); return call('GET', url); };
  const wiz = `/appliances?id=${id}`;
  const html = { de: {}, en: {} };
  for (const l of ['de', 'en']) {
    html[l].list = (await page(l, '/appliances')).html;
    html[l].start = (await page(l, wiz)).html;
    for (const h of [html[l].list, html[l].start]) {
      assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(h), `${l}: inline script`);
      assert.ok(h.includes('<script type="module" src="/static/appliances.mjs"></script>'));
      for (const c of h.split('<section class="card"').slice(1)) assert.ok(/data-help="[^"]+"/.test(c.split('</section>')[0]), `${l}: card without data-help`);
    }
    assert.ok(html[l].list.includes(i18n.t(l, 'appliances.lede')) && html[l].list.includes('id="list"') && html[l].list.includes('id="add-card"') && html[l].list.includes('href="/push"'));
    assert.ok(html[l].start.includes(i18n.t(l, 'appliances.wiz.start')) && html[l].start.includes(i18n.t(l, 'appliances.wiz.defaults')) && html[l].start.includes(i18n.t(l, 'appliances.wiz.hint')));
    assert.ok(!html[l].start.includes('data-recording'));
  }
  assert.ok(html.de.list.includes('Wasch- und Trockner-Hinweise') && html.en.list.includes('Washer and dryer alerts'));
  assert.notStrictEqual(html.de.start, html.en.start);
  for (const l of ['de', 'en']) {
    assert.ok(html[l].list.indexOf('id="add-card"') < html[l].list.indexOf('id="list"'), 'add card above list');
    assert.ok(!/<strong>(\w+)[^<]*<\/strong> \1/.test(html[l].list), 'no doubled status');
    if (html[l].list.includes('href="/push"')) assert.ok(/class="actions plain">[^]*?href="\/push"/.test(html[l].list), 'links in actions plain');
  }
  assert.ok(html.de.list.includes('Neu kalibrieren') || html.de.list.includes('Einrichten'));

  // unknown id: 404 in words, the value is never echoed
  i18n.setHousehold('de');
  r = await call('GET', '/appliances?id=nope');
  assert.strictEqual(r.status, 404);
  assert.ok(r.html.includes(i18n.t('de', 'appliances.notFound')) && !r.html.includes('nope'));
  r = await call('GET', `/appliances?id=${encodeURIComponent('<script>alert(1)</script>')}`);
  assert.strictEqual(r.status, 404);
  assert.ok(!r.html.includes('alert(1)') && !r.html.includes('<script>alert'));

  // wizard states
  const T = (k, p) => i18n.t('de', k, p);
  const at = async () => (await call('GET', wiz)).html;
  appliances.startCalibration(id);
  let h = await at();
  assert.ok(h.includes('data-recording') && h.includes(T('appliances.wiz.waiting', { w: 20 })) && h.includes(T('appliances.wiz.cancel')));
  registry.sync('hm', [{ deviceId: 'PLUG', channelIndex: 0, field: 'power', capability: 'power', name: 'Plug', unit: 'W', value: 5 }]);
  let t0 = Date.now();
  const feed = (w, min) => { registry.sync('hm', [{ deviceId: 'PLUG', channelIndex: 0, field: 'power', capability: 'power', name: 'Plug', unit: 'W', value: w }]); appliances.tick(t0 + min * 60000); };
  feed(5, 0); feed(150, 1); feed(2, 20); feed(2, 25);
  h = await at();
  assert.ok(h.includes('data-recording') && h.includes(T('appliances.wiz.recording')) && h.includes(T('appliances.wiz.evaluate')) && h.includes('<svg'), 'recording state');
  appliances.evaluateCalibration(id);
  h = await at();
  assert.ok(!h.includes('data-recording') && h.includes(T('appliances.wiz.suggestion')) && h.includes(T('appliances.wiz.apply')));
  const sug = appliances.get(id).calibration.result.suggestion;
  assert.ok(h.includes(`id="w-thr" min="0.5" max="3000" step="0.5" value="${sug.powerThresholdW}"`) && h.includes(`id="w-delay"`) && h.includes(`value="${sug.finishDelayMinutes}"`), 'fields prefilled');
  appliances.cancelCalibration(id);
  appliances.startCalibration(id);
  appliances.tick(Date.now() + 1000);
  appliances.evaluateCalibration(id);
  h = await at();
  assert.ok(h.includes(T('appliances.wiz.nothing')) && h.includes(T('appliances.cal.reason.manual')) && h.includes(T('appliances.wiz.restart')), 'no run detected');
  appliances.cancelCalibration(id);
  i18n.setHousehold('de');

  assert.strictEqual((await call('DELETE', base)).out.o.deleted, true);
  console.log('derived-routes-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
