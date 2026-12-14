'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { openDb } = require('../lib/core/db');
const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
const { createShellyRoutes } = require('../lib/connectors/shelly/routes');
const i18n = require('../lib/core/i18n');

const db = openDb(':memory:');
const shelly = new ShellyConnector({ db, publish: () => {} });
const route = createShellyRoutes({ shelly });

async function call(method, url, body) {
  let out; let html;
  const res = { writeHead() {}, end(t) { html = t; } };
  const json = (o, status = 200) => { out = { status, o }; };
  const handled = await route({ method }, res, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json });
  return { handled, out, html };
}

(async () => {
  const P = '/api/v1/shelly/devices';
  let r = await call('POST', P, { name: '<b>Plug</b>', kind: 'switch', host: '10.0.0.5:8080', channels: 2, password: 'pw', room: 'Hall' });
  assert.strictEqual(r.out.status, 201);
  const id = r.out.o.id;
  assert.strictEqual(r.out.o.hasPassword, true);
  r = await call('GET', P);
  assert.strictEqual(r.out.o.length, 1);
  assert.ok(!JSON.stringify(r.out.o).includes('"pw"') && !('password' in r.out.o[0]));
  assert.ok(r.out.o[0].health);
  for (const bad of [{ kind: 'x' }, { host: 'a b' }, { host: 'a:1:2' }, { channels: 5 }, { channels: 0 }, { name: '' }]) {
    assert.strictEqual((await call('POST', P, { name: 'N', kind: 'switch', host: 'h', ...bad })).out.status, 400, JSON.stringify(bad));
  }
  assert.strictEqual((await call('PUT', `${P}/nope`, { name: 'N', kind: 'switch', host: 'h' })).out.status, 404);

  // F3: host change needs the password again; test never sends the stored one to another host
  const dev = { name: '<b>Plug</b>', kind: 'switch', host: '10.0.0.6' };
  r = await call('PUT', `${P}/${id}`, dev);
  assert.strictEqual(r.out.status, 400);
  assert.strictEqual(r.out.o.code, 'shelly.reentry', 'the page shows what/why/next for it');
  assert.strictEqual((await call('PUT', `${P}/${id}`, { ...dev, host: '10.0.0.5:8080', kind: 'nope' })).out.o.code, 'shelly.invalid');
  assert.strictEqual((await call('PUT', `${P}/${id}`, { ...dev, host: '10.0.0.5:8080' })).out.status, 200, 'same host keeps the password');
  assert.strictEqual((await call('PUT', `${P}/${id}`, { ...dev, password: 'new' })).out.status, 200);
  assert.strictEqual(shelly._raw(id).password, 'new');
  const seen = [];
  const real = shelly.makeClient;
  shelly.makeClient = (pw) => ({ checkConnectivity: async (host) => { seen.push([host, pw]); return { status: 'green', message: '' }; } });
  await call('POST', '/api/v1/shelly/test', { host: 'evil.example', kind: 'switch', id });
  await call('POST', '/api/v1/shelly/test', { host: '10.0.0.6', kind: 'switch', id });
  shelly.makeClient = real;
  assert.deepStrictEqual(seen, [['evil.example', ''], ['10.0.0.6', 'new']]);

  // test endpoint against a tiny open fake
  const srv = http.createServer((q, s) => { s.setHeader('Content-Type', 'application/json'); s.end(JSON.stringify({ id: 1, result: { output: false } })); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  r = await call('POST', '/api/v1/shelly/test', { host: `127.0.0.1:${srv.address().port}`, kind: 'switch' });
  assert.strictEqual(r.out.o.status, 'green');
  assert.strictEqual((await call('POST', '/api/v1/shelly/test', { host: '', kind: 'switch' })).out.status, 400);
  srv.close();

  // the enable switch of the page: a PUT without password and with the same host keeps the stored password
  assert.strictEqual((await call('PUT', `${P}/${id}`, { name: '<b>Plug</b>', kind: 'switch', host: '10.0.0.6', enabled: false })).out.status, 200);
  assert.strictEqual(shelly._raw(id).password, 'new');
  assert.strictEqual(shelly.get(id).enabled, false);

  r = await call('GET', '/shelly');
  assert.ok(r.html.includes('&lt;b&gt;Plug'));
  assert.ok(!r.html.includes('<b>Plug'));
  assert.ok(!r.html.includes('pw</'));
  // German is the default; texts come from the catalogue. No password in the page, in either language
  assert.ok(r.html.includes('lang="de"') && r.html.includes(i18n.t('de', 'shelly.title')) && r.html.includes(i18n.t('de', 'shelly.health.disabled')) && r.html.includes(i18n.t('de', 'shelly.pw.stored')));
  assert.ok(r.html.includes('data-help="page.devices.add"') && r.html.includes('data-help="shelly.password"'));
  assert.ok(r.html.includes(JSON.stringify(i18n.t('de', 'shelly.removeConfirm'))), 'confirm text (names the consequences) is passed to the page script');
  const empty = createShellyRoutes({ shelly: new ShellyConnector({ db: openDb(':memory:'), publish: () => {} }) });
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const h = (await call('GET', '/shelly')).html;
    assert.ok(h.includes(`lang="${lang}"`) && h.includes(i18n.t(lang, 'shelly.pw.stored')), lang);
    assert.ok(!h.includes('>new<') && !h.includes('"new"') && !/value="new"/.test(h), `password in the ${lang} page`);
    let eh = ''; await empty({ method: 'GET' }, { writeHead() {}, end(t) { eh = t; } }, { url: '/shelly', rawBody: '', json() {} });
    assert.ok(eh.includes(i18n.t(lang, 'shelly.empty').replace(/"/g, '&quot;')), `${lang} empty state`);
  }
  // supported-devices table: only the plug and the 3EM rows say "tested", in both languages
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const h = (await call('GET', '/shelly')).html;
    assert.ok(h.includes(i18n.t(lang, 'shelly.support.title')) && h.includes(i18n.t(lang, 'shelly.support.legend')), lang);
    const cells = [...h.matchAll(/<tr data-support="(\w+)">.*?<td data-status="(\w+)">([^<]*)<\/td>/g)];
    assert.strictEqual(cells.length, 15);
    assert.deepStrictEqual(cells.filter((m) => m[3] === (lang === 'de' ? 'geprüft' : 'tested')).map((m) => m[1]), ['plug', 'em3'], lang);
    assert.ok(cells.every((m) => m[3] === i18n.t(lang, `shelly.support.status.${m[2]}`)), lang);
  }
  i18n.setHousehold('de');

  // wrong type: a Gen3 plug saved as Gen1. The test names the right type (no password hint); the table row follows polls and tests
  const gen3 = http.createServer((q, s) => {
    const send = (code, o) => { s.statusCode = code; s.end(JSON.stringify(o)); };
    if (q.url === '/shelly') return send(200, { gen: 3, model: 'S3PL-30110EU' });
    if (q.url !== '/rpc') return send(404, {});
    let body = ''; q.on('data', (c) => { body += c; });
    return q.on('end', () => send(200, { id: 1, result: JSON.parse(body).method === 'Shelly.GetStatus' ? { 'switch:0': {} } : { output: true } }));
  });
  await new Promise((ok) => gen3.listen(0, '127.0.0.1', ok));
  const at = `127.0.0.1:${gen3.address().port}`;
  const row = async (devId) => (await call('GET', '/shelly')).html.split(`<tr data-id="${devId}">`)[1].split('</tr>')[0];
  shelly.save({ id: 'w', name: 'Stecker1', kind: 'switchgen1', host: at });
  assert.ok((await row('w')).includes('data-health="unknown"'));
  await shelly.pollDevice('w');
  assert.ok((await row('w')).includes('data-health="mismatch"') && (await row('w')).includes(i18n.t('de', 'shelly.health.mismatch')), 'HTTP 404 is a wrong type');
  const right = i18n.t('de', 'shelly.wrongKind', { kind: i18n.t('de', 'shelly.kind.switch') });
  r = await call('POST', '/api/v1/shelly/test', { host: at, kind: 'switchgen1', id: 'w' });
  assert.strictEqual(r.out.o.status, 'yellow');
  assert.ok(r.out.o.text.includes(right) && r.out.o.text.includes(i18n.t('de', 'shelly.wrongKind.row')), r.out.o.text);
  assert.ok(!r.out.o.text.includes(i18n.t('de', 'shelly.testResult.yellow').split('{')[0]), 'no password hint');
  r = await call('POST', '/api/v1/shelly/test', { host: at, kind: 'cover' });
  assert.ok(r.out.o.text.includes(right) && r.out.o.text.includes(i18n.t('de', 'shelly.wrongKind.form')), 'form test');
  assert.strictEqual(r.out.o.health, 'mismatch');
  shelly.save({ id: 'w', name: 'Stecker1', kind: 'switch', host: at });
  r = await call('POST', '/api/v1/shelly/test', { host: at, kind: 'switch', id: 'w' });
  assert.ok(r.out.o.status === 'green' && r.out.o.health === 'ok' && !r.out.o.text.includes(right));
  await shelly.pollDevice('w');
  assert.ok((await row('w')).includes('data-health="ok"'), 'successful poll');
  await new Promise((ok) => { gen3.close(ok); gen3.closeAllConnections(); });
  await shelly.pollDevice('w');
  assert.ok((await row('w')).includes('data-health="unreachable"'), 'failed poll');
  shelly.delete('w');

  assert.strictEqual((await call('DELETE', `${P}/${id}`)).out.o.deleted, true);
  console.log('shelly-routes-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
