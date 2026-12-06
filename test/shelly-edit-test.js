'use strict';
// Edit flow of /shelly: page has an edit button per device; PUT keeps the stored password (checked via the store only).
const assert = require('node:assert');
const { openDb } = require('../lib/core/db');
const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
const { createShellyRoutes } = require('../lib/connectors/shelly/routes');

const shelly = new ShellyConnector({ db: openDb(':memory:'), publish: () => {} });
const route = createShellyRoutes({ shelly });

async function call(method, url, body) {
  let out; let html;
  const res = { writeHead() {}, end(t) { html = t; } };
  const json = (o, status = 200) => { out = { status, o }; };
  await route({ method }, res, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json });
  return { out, html };
}

(async () => {
  const P = '/api/v1/shelly/devices';
  const mk = (n) => call('POST', P, { name: n, kind: 'switch', host: '10.0.0.5', channels: 1, password: 'fake-pw', room: 'Hall' });
  const id = (await mk('One')).out.o.id;
  await mk('Two');
  const { html } = await call('GET', '/shelly');
  assert.strictEqual(html.split('data-act="edit"').length - 1, 2, 'one edit button per device');
  assert.ok(html.includes('id="cancel"') && html.includes('id="clearPw"'));

  let r = await call('PUT', `${P}/${id}`, { name: 'Renamed', kind: 'switch', host: '10.0.0.5', channels: 3, room: 'Kitchen' });
  assert.strictEqual(r.out.status, 200);
  assert.strictEqual(r.out.o.name, 'Renamed');
  assert.strictEqual(r.out.o.channels, 3);
  assert.strictEqual(r.out.o.room, 'Kitchen');
  assert.ok(!('password' in r.out.o));
  assert.strictEqual(shelly._raw(id).password, 'fake-pw', 'blank password keeps the stored one');

  r = await call('PUT', `${P}/${id}`, { name: 'Renamed', kind: 'switch', host: '10.0.0.9' });
  assert.strictEqual(r.out.status, 400);
  assert.strictEqual(r.out.o.code, 'shelly.reentry');
  assert.strictEqual(shelly._raw(id).host, '10.0.0.5');

  r = await call('PUT', `${P}/${id}`, { name: 'Renamed', kind: 'switch', host: 'bad host' });
  assert.strictEqual(r.out.status, 400);

  r = await call('PUT', `${P}/${id}`, { name: 'Renamed', kind: 'switch', host: '10.0.0.5', clearPassword: true });
  assert.strictEqual(r.out.status, 200);
  assert.strictEqual(shelly._raw(id).password, '');
  console.log('shelly-edit: ok');
})().catch((e) => { console.error(e); process.exit(1); });
