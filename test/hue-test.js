'use strict';

// Hue connector, read path (H1): mapping, pinned TLS, sync, SSE stream. Fake bridge only (127.0.0.1, own certificates).
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { HueConnector, validHost } = require('../lib/connectors/hue/HueConnector');
const { extractHue, hueSatToXy, xyToHueSat, buttonEvent, deepMerge } = require('../lib/connectors/hue/mapping');
const { createFakeHue, KEY } = require('./fixtures/fake-hue');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 4000) {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(10);
  }
}

function mappingTests(fake) {
  const items = extractHue(new Map(fake.resources.map((r) => [r.id, r])));
  const by = (id) => items.find((i) => i.deviceId === id);
  const col = by('light-col');
  assert.strictEqual(col.capability, 'colour');
  assert.strictEqual(col.attrs.colorSupported, true);
  assert.strictEqual(col.value, 0.5);
  assert.strictEqual(col.room, 'Hof');
  assert.strictEqual(col.name, 'Hof Spot');
  assert.strictEqual(col.attrs.minimalColorTemperature, 2000); // 1e6/500
  assert.strictEqual(col.attrs.maximumColorTemperature, 6536); // 1e6/153
  assert.ok(col.attrs.hue >= 0 && col.attrs.hue < 360 && col.attrs.saturationLevel > 0.5);
  const ct = by('light-ct');
  assert.strictEqual(ct.capability, 'colour');
  assert.strictEqual(ct.attrs.colorSupported, false, 'white ambience is colour capability without colour');
  assert.strictEqual(ct.attrs.colorTemperature, 2703);
  assert.strictEqual(ct.room, 'No room');
  assert.strictEqual(by('light-dim').capability, 'dimmer');
  assert.strictEqual(by('light-dim').value, 0, 'off lamp reads 0');
  assert.strictEqual(by('light-dim').available, false, 'zigbee connectivity issue = unavailable');
  assert.strictEqual(by('light-col').available, true);
  const plug = by('light-plug');
  assert.strictEqual(plug.capability, 'switch');
  assert.strictEqual(plug.value, true);
  // sensors
  assert.strictEqual(by('motion-1').capability, 'motion');
  assert.strictEqual(by('lux-1').value, 1000);
  assert.strictEqual(by('temp-1').value, 12.5);
  assert.strictEqual(by('btn-1').capability, 'button');
  assert.strictEqual(by('btn-1').attrs.longPress, true);
  assert.strictEqual(extractHue(new Map(fake.resources.map((r) => [r.id, r])), { readSensors: false }).length, 4, 'readSensors:false = lights only');
}

// lux formula: light_level 30001 -> 10^3 = 1000 lx
function luxTest() {
  const items = extractHue(new Map([['l', { id: 'l', type: 'light_level', owner: { rid: 'd' }, light: { light_level: 30001 } }]]));
  assert.strictEqual(items[0].value, 1000);
  assert.strictEqual(items[0].unit, 'lx');
}

function colourTests() {
  for (const [h, s] of [[0, 1], [120, 1], [240, 1], [30, 0.8], [300, 0.5], [200, 0.3], [60, 0.9]]) {
    const r = xyToHueSat(hueSatToXy(h, s));
    assert.ok(Math.abs(r.hue - h) <= 2 || Math.abs(Math.abs(r.hue - h) - 360) <= 2, `hue ${h} -> ${r.hue}`);
    assert.ok(Math.abs(r.saturation - s) <= 0.03, `sat ${s} -> ${r.saturation}`);
  }
  assert.strictEqual(xyToHueSat({ x: 0.3, y: 0 }).saturation, 0);
}

function neverLock() {
  const odd = new Map([
    ['a', { id: 'a', type: 'device', metadata: { name: 'Haustuer', archetype: 'door_lock' } }],
    ['b', { id: 'b', type: 'lock', owner: { rid: 'a' }, on: { on: true }, lock: { locked: true } }],
    ['c', { id: 'c', type: 'contact', owner: { rid: 'a' }, contact_report: { state: 'no_contact' } }],
    ['d', { id: 'd', type: 'grouped_light', on: { on: true } }],
  ]);
  assert.deepStrictEqual(extractHue(odd), [], 'unknown archetypes/types never become entities');
}

function patchTests() {
  assert.strictEqual(buttonEvent({ type: 'button', button: { button_report: { event: 'long_release' } } }), 'KEY_PRESS_LONG_STOP');
  assert.strictEqual(buttonEvent({ type: 'button', button: { button_report: { event: 'weird' } } }), null);
  const t = { a: { b: 1, c: 2 } };
  deepMerge(t, JSON.parse('{"a":{"b":5},"__proto__":{"x":1}}'));
  assert.deepStrictEqual(t, { a: { b: 5, c: 2 } });
  assert.strictEqual({}.x, undefined, 'prototype pollution blocked');
}

function hostTests() {
  for (const h of ['192.168.1.20', '10.0.0.5:8443', '172.16.0.1', '127.0.0.1:1', 'hue.local', 'philips-hue.local:443']) assert.ok(validHost(h), h);
  for (const h of ['8.8.8.8', '172.32.0.1', 'example.com', 'user@192.168.1.1', '192.168.1.1/path', '999.1.1.1', '', null, '192.168.1.1:99999']) assert.ok(!validHost(h), String(h));
}

async function run(selfSigned) {
  const fake = await createFakeHue({ selfSigned });
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const logs = [];
  const buttons = [];
  const make = () => new HueConnector({
    db, log: (t, l, ev) => logs.push(`${l} ${t} ${ev ? ev.code : ''}`), onButton: (b) => buttons.push(b), publish: (i, o) => registry.sync('hue', i, o),
    coalesceMs: 80, backoffBaseMs: 20, backoffMaxMs: 80, syncMs: 3600000,
  });
  let hue = make();

  // disabled by default: nothing happens, nothing is sent
  await hue.start();
  assert.strictEqual(fake.requests.length, 0);
  assert.strictEqual(hue.status().enabled, false);
  assert.strictEqual(registry.list().length, 0);

  // probe: GET only, no key, TOFU result matches the bridge
  const p = await hue.probe(fake.host);
  assert.strictEqual(p.bridgeId, fake.bridgeId);
  assert.strictEqual(p.selfSigned, selfSigned);
  assert.ok(p.certSha256.includes(':') && p.certPem.includes('BEGIN CERTIFICATE'));
  assert.ok(fake.requests.length === 1 && fake.requests[0].method === 'GET' && fake.requests[0].key === null, 'probe sends one keyless GET');
  await assert.rejects(() => hue.probe('8.8.8.8'), /private IPv4/);

  setSetting(db, 'hue', { enabled: true, host: fake.host, bridgeId: p.bridgeId, certPem: p.certPem, certSha256: p.certSha256, apiKey: KEY, pairedAt: 1, readSensors: true });
  assert.strictEqual(hue.settings().hasKey, true);
  assert.ok(!JSON.stringify(hue.settings()).includes(KEY), 'masked settings');

  fake.requests.length = 0;
  await hue.start();
  await until(() => hue.status().stream, 'stream open');
  assert.strictEqual(hue.status().connected, true);
  assert.ok(fake.requests.length >= 2 && fake.requests.every((r) => r.method === 'GET' && r.key === KEY), 'start + sync make GETs only, all with the key');
  assert.ok(!fake.requests.some((r) => /[?&](key|apiKey)=/i.test(r.path) || r.path.includes(KEY)), 'key never in a URL');
  assert.deepStrictEqual(hue.status().counts, { lights: 4, sensors: 4 });
  const idOf = (rid, field) => registry.idFor('hue', rid, 0, field);
  const col = idOf('light-col', 'light');
  assert.ok(col && registry.get(col).capability === 'colour' && registry.getState(col).available === true);
  assert.strictEqual(registry.getState(idOf('lux-1', 'illumination')).value, 1000);

  // SSE: on + dimming as two events inside the coalescing window -> one registry state change
  const changes = [];
  bus.on('state.changed', (e) => { if (e.entityId === col) changes.push(e); });
  fake.update('light-col', { on: { on: false } });
  fake.update('light-col', { on: { on: true }, dimming: { brightness: 20 } });
  await until(() => changes.length >= 1, 'coalesced publish');
  await sleep(150);
  assert.strictEqual(changes.length, 1, 'one state change for the burst');
  assert.strictEqual(changes[0].value, 0.2);
  assert.strictEqual(changes[0].attrs.on, true);

  // unknown rid ignored; malformed data ignored and counted
  const before = hue.status().counts;
  fake.push([{ type: 'update', data: [{ id: 'nope', type: 'light', on: { on: false } }] }]);
  fake.pushRaw('data: {broken\n\n');
  fake.pushRaw(': keep-alive comment\n\n');
  await until(() => hue.status().badEvents === 1, 'bad event counted');
  assert.deepStrictEqual(hue.status().counts, before);

  // buttons
  fake.push([{ type: 'update', data: [{ id: 'btn-1', type: 'button', button: { button_report: { updated: 'now', event: 'short_release' } } }] }]);
  await until(() => buttons.length === 1, 'button event');
  assert.deepStrictEqual(buttons[0], { deviceId: 'btn-1', eventType: 'KEY_PRESS_SHORT' });

  // motion sensor value through the stream
  const mot = idOf('motion-1', 'motion');
  fake.update('motion-1', { motion: { motion: true } });
  await until(() => registry.getState(mot).value === true, 'motion true');

  // delete removes the entity (marked missing)
  fake.push([{ type: 'delete', data: [{ id: 'light-plug', type: 'light' }] }]);
  await until(() => registry.get(idOf('light-plug', 'light')).present === false, 'delete');

  // drop -> reconnect -> full sync; a change made during the outage is published
  const reconnects = fake.requests.filter((r) => r.path === '/eventstream/clip/v2').length;
  fake.silentUpdate('light-ct', { dimming: { brightness: 10 } });
  fake.drop();
  await until(() => fake.requests.filter((r) => r.path === '/eventstream/clip/v2').length > reconnects, 'reconnect');
  await until(() => registry.getState(idOf('light-ct', 'light')).value === 0.1, 'missed change published after sync');
  assert.ok(hue.status().stream || (await until(() => hue.status().stream, 'stream again'), true));

  // an add triggers a sync (the re-added plug comes back)
  fake.requests.length = 0;
  fake.push([{ type: 'add', data: [{ id: 'light-plug', type: 'light' }] }]);
  await until(() => fake.requests.some((r) => r.path === '/clip/v2/resource'), 'sync after add');

  // oversized event drops the connection, then it comes back
  const n = fake.requests.filter((r) => r.path === '/eventstream/clip/v2').length;
  fake.pushOversized();
  await until(() => fake.requests.filter((r) => r.path === '/eventstream/clip/v2').length > n, 'reconnect after oversized event');
  await until(() => hue.status().stream, 'stream after oversize');

  // 15-min style resync with a malformed body: entities go unavailable, then recover
  fake.inject.malformed = true;
  await hue.resync();
  await hue.resync(); // the first call may join a sync that started before the change
  assert.strictEqual(hue.status().error.code, 'hue.invalid');
  assert.strictEqual(registry.getState(col).available, false);
  fake.inject.malformed = false;
  await hue.resync();
  await hue.resync(); // the first call may join a sync that started before the change
  assert.strictEqual(hue.status().error, null);
  assert.strictEqual(registry.getState(col).available, true);

  // certificate change: fail closed, entities unavailable, no request carries the key afterwards
  fake.rotateCert();
  const seen = fake.requests.length;
  await hue.resync();
  await hue.resync(); // the first call may join a sync that started before the change
  assert.strictEqual(hue.status().error.code, 'hue.cert');
  assert.strictEqual(registry.getState(col).available, false);
  await sleep(200); // stream reconnect attempts fail in the handshake as well
  assert.strictEqual(fake.requests.length, seen, 'after the rotation the bridge saw no request at all (so no key)');
  assert.ok(logs.some((l) => l.endsWith('hue.certChanged')));

  // GET-only the whole time
  assert.ok(fake.requests.every((r) => r.method === 'GET'), 'no PUT/POST/DELETE ever');

  // no key leak in anything we printed or exposed
  assert.ok(!logs.join('\n').includes(KEY));
  assert.ok(!JSON.stringify(hue.status()).includes(KEY) && !JSON.stringify(hue.settings()).includes(KEY));
  assert.ok(!JSON.stringify(registry.snapshot()).includes(KEY));

  hue.stop();
  hue = null;
  await fake.close();
}

(async () => {
  const fake = await createFakeHue();
  mappingTests(fake);
  await fake.close();
  luxTest();
  colourTests();
  neverLock();
  patchTests();
  hostTests();
  await run(false); // CA-signed leaf pinned alone (allowPartialTrustChain)
  await run(true); // self-signed leaf
  console.log('hue-test: ok');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
