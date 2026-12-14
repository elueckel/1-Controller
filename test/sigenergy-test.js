'use strict';
const assert = require('node:assert');
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter, ArbiterError } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { createEnergy } = require('../lib/history/energy');
const { ModbusClient, buildMbapFrame } = require('../lib/connectors/sigenergy/modbusClient');
const { SigenergyConnector, suggestEnergy, nextPollDelayMs } = require('../lib/connectors/sigenergy/SigenergyConnector');
const { createSigenergyRoutes } = require('../lib/connectors/sigenergy/routes');
const i18n = require('../lib/core/i18n');

// Fake Modbus TCP server. regs[`${unit}:${fc}:${addr}`] = value; reads answered per register.
function fakeModbus() {
  const f = { mode: 'ok', requests: 0, writes: 0, port: 0, socks: new Set(), regs: {} };
  const set = (unit, fc, addr, vals) => vals.forEach((v, i) => { f.regs[`${unit}:${fc}:${addr + i}`] = v; });
  set(247, 3, 30005, [0xffff, 0xfa24]); // -1500 W
  set(247, 3, 30027, [0, 0, 0, 0, 0, 0, 0, 0, 0, 4200]); // alarms, PV at offset 8
  set(247, 3, 30072, [0]);
  set(247, 4, 40029, [0, 0, 2]);
  set(1, 3, 30599, [0, 2000, 875]);
  set(2, 3, 32003, [0, 11000, 0, 0, 0, 3200, 0, 0, 0, 1600, 0].slice(0, 9)); // power, rated at +4, breaker at +7
  set(2, 3, 32010, [0, 1600]);
  set(2, 4, 42001, [0, 1600]);
  f.set = set;
  const handle = (sock, fr) => {
    f.requests++;
    const unit = fr[6]; const fc = fr[7];
    if (fc === 0x06 || fc === 0x10) { f.writes++; return; }
    if (f.mode === 'silent') return;
    if (f.mode === 'close') { sock.destroy(); return; }
    const addr = fr.readUInt16BE(8); const n = fr.readUInt16BE(10);
    const vals = [];
    for (let i = 0; i < n; i++) vals.push(f.regs[`${unit}:${fc}:${addr + i}`]);
    let pdu;
    if (vals.some((v) => v === undefined)) pdu = Buffer.from([fc | 0x80, 2]);
    else { pdu = Buffer.alloc(2 + n * 2); pdu[0] = fc; pdu[1] = n * 2; vals.forEach((v, i) => pdu.writeUInt16BE(v, 2 + i * 2)); }
    sock.write(buildMbapFrame(fr.readUInt16BE(0), unit, pdu));
  };
  f.server = net.createServer((sock) => {
    f.socks.add(sock);
    sock.on('close', () => f.socks.delete(sock));
    sock.on('error', () => {});
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 6 && buf.length >= 6 + buf.readUInt16BE(4)) { // frames may arrive together
        const len = 6 + buf.readUInt16BE(4);
        handle(sock, buf.subarray(0, len));
        buf = buf.subarray(len);
      }
    });
  });
  f.listen = (port = 0) => new Promise((r) => f.server.listen(port, '127.0.0.1', () => { f.port = f.server.address().port; r(); }));
  f.close = () => new Promise((r) => { f.server.close(r); for (const s of f.socks) s.destroy(); });
  return f;
}

async function call(route, method, url, body) {
  let out; let html;
  const res = { writeHead() {}, end(t) { html = t; } };
  const json = (o, status = 200) => { out = { status, o }; };
  const handled = await route({ method }, res, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json });
  return { handled, out, html };
}

(async () => {
  // nextPollDelayMs (copied from the Sigenergy plugin)
  assert.strictEqual(nextPollDelayMs(0, 15000), 15000);
  assert.strictEqual(nextPollDelayMs(1, 15000), 15000);
  assert.strictEqual(nextPollDelayMs(2, 15000), 30000);
  assert.strictEqual(nextPollDelayMs(3, 15000), 60000);
  assert.strictEqual(nextPollDelayMs(10, 15000), 60000);
  assert.strictEqual(nextPollDelayMs(5, 120000), 120000);

  // loopback: read works, server-side close is noticed at once (ported)
  {
    let serverSock;
    const server = net.createServer((sock) => {
      serverSock = sock;
      sock.on('data', (d) => sock.write(buildMbapFrame(d.readUInt16BE(0), d[6], Buffer.from([0x03, 0x04, 0x00, 0x01, 0x00, 0x02]))));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const client = new ModbusClient({ host: '127.0.0.1', port: server.address().port });
    await client.connect();
    assert.deepStrictEqual(await client.readReadOnly(1, 30000, 2, 't'), [1, 2]);
    serverSock.destroy();
    await new Promise((r) => setTimeout(r, 100));
    assert.strictEqual(client.connected, false);
    const t0 = Date.now();
    await assert.rejects(client.readReadOnly(1, 30000, 2, 't'), (e) => e.connectionFailed === true);
    assert(Date.now() - t0 < 1500);
    client.disconnect();
    server.close();
  }

  const fake = fakeModbus();
  await fake.listen();
  const db = openDb(':memory:');
  const registry = new Registry({ db, bus: new EventEmitter() });
  const sig = new SigenergyConnector({
    db, publish: (i, o) => registry.sync('sigenergy', i, o),
    makeClient: (o) => new ModbusClient({ ...o, gapMs: 0, timeoutMs: 300 }),
  });
  const ent = (d, f) => registry.list().find((e) => e.connector === 'sigenergy' && e.deviceId === d && e.field === f);
  const st = (d, f) => registry.getState(ent(d, f).id);
  const base = { host: '127.0.0.1', port: fake.port, inverterSlaveId: 1, wallboxSlaveId: null, pollIntervalSec: 15, room: '' };

  // 1: plant + inverter
  await sig.saveSettings(base);
  assert.strictEqual(sig.status().health.status, 'ok');
  assert.strictEqual(st('plant', 'gridPower').value, -1500);
  assert.strictEqual(st('plant', 'pvPower').value, 4200);
  assert.strictEqual(st('inverter', 'batteryPower').value, 2000);
  assert.strictEqual(st('inverter', 'batterySoc').value, 87.5);
  assert.strictEqual(ent('inverter', 'batterySoc').capability, 'soc');
  assert.strictEqual(ent('inverter', 'batterySoc').unit, '%');
  assert.strictEqual(st('plant', 'homePower').value, 700);
  assert.strictEqual(st('plant', 'emsMode').value, 'max_self_consumption');
  assert.strictEqual(st('plant', 'alarm').value, false);
  assert.strictEqual(ent('plant', 'gridPower').room, 'No room');
  assert.ok(!ent('wallbox', 'chargingPower'));

  // 2: wallbox, then removed again
  await sig.saveSettings({ ...base, wallboxSlaveId: 2 });
  assert.strictEqual(st('wallbox', 'chargingPower').value, 11000);
  assert.strictEqual(st('wallbox', 'chargeCurrent').value, 16);
  assert.strictEqual(st('wallbox', 'chargeCurrent').attrs.maxA, 16);
  await sig.saveSettings(base);
  assert.strictEqual(ent('wallbox', 'chargingPower').present, false);

  // 3: wrong wallbox id leaves the rest ok
  await sig.saveSettings({ ...base, wallboxSlaveId: 9 });
  assert.strictEqual(sig.status().health.status, 'ok');
  assert.match(sig.status().health.message, /wallbox/);
  assert.strictEqual(st('wallbox', 'chargingPower').available, false);
  assert.strictEqual(st('plant', 'gridPower').available, true);
  assert.strictEqual(st('inverter', 'batterySoc').available, true);
  await sig.saveSettings(base);

  // 4: server closed -> unreachable, recovers when reopened
  const port = fake.port;
  await fake.close();
  await sig.pollNow();
  assert.strictEqual(sig.status().health.status, 'unreachable');
  assert.strictEqual(st('plant', 'gridPower').available, false);
  await sig.pollNow();
  assert.ok(nextPollDelayMs(sig.status().health.failures, 15000) > 15000);
  await fake.listen(port);
  await sig.pollNow();
  assert.strictEqual(sig.status().health.status, 'ok');
  assert.strictEqual(st('plant', 'gridPower').available, true);

  // 5: silent server -> one fast failure, socket dropped
  fake.mode = 'silent';
  const t0 = Date.now();
  await sig.pollNow();
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  assert.strictEqual(sig.status().health.status, 'unreachable');
  assert.strictEqual(sig.client === null || sig.client.connected === false, true);
  fake.mode = 'ok';
  await sig.pollNow();
  assert.strictEqual(sig.status().health.status, 'ok');

  // 6: never a write frame
  assert.strictEqual(fake.writes, 0);

  // 7: no commands except the wallbox switch (test/sigenergy-wallbox-test.js)
  assert.throws(() => createRouter([sig])({ connector: 'sigenergy', capability: 'soc' }, {}, {}), /does not accept soc/);
  const arbiter = new Arbiter({ db, bus: new EventEmitter(), registry, send: createRouter([sig]) });
  await assert.rejects(arbiter.command({ entityId: ent('inverter', 'batterySoc').id, value: 50, source: 'rule' }), (e) => e instanceof ArbiterError && e.httpStatus === 400 && /not controllable/.test(e.message));
  assert.strictEqual(fake.writes, 0);

  // 8: Energy auto-fill, once
  const mk = () => createEnergy({ db: openDb(':memory:'), recorder: { get: () => null, save() {} }, registry });
  const e1 = mk();
  suggestEnergy(e1, registry);
  assert.strictEqual(e1.settings().batterySoc, registry.idFor('sigenergy', 'inverter', 0, 'batterySoc'));
  assert.strictEqual(e1.settings().homePower, registry.idFor('sigenergy', 'plant', 0, 'homePower'));
  const e2 = mk();
  e2.save({ pvPower: registry.idFor('sigenergy', 'plant', 0, 'pvPower') });
  suggestEnergy(e2, registry);
  assert.strictEqual(e2.settings().gridPower, null);
  // one-time: clearing the settings later does not refill them
  e1.save({});
  assert.strictEqual(e1.settings().batterySoc, null);
  suggestEnergy(e1, registry);
  assert.strictEqual(e1.settings().batterySoc, null);
  assert.strictEqual(suggestEnergy({ fillIfEmpty() { throw new Error('x'); } }, registry), undefined);

  // 9: routes
  const route = createSigenergyRoutes({ sigenergy: sig });
  const P = '/api/v1/sigenergy/settings';
  for (const bad of [{ host: 'a b' }, { port: 0 }, { inverterSlaveId: 247 }, { wallboxSlaveId: 247 }, { pollIntervalSec: 4 }]) {
    assert.strictEqual((await call(route, 'PUT', P, { ...base, ...bad })).out.status, 400, JSON.stringify(bad));
  }
  let rr = await call(route, 'PUT', P, { ...base, wallboxSlaveId: '', room: '<b>Cellar</b>' });
  assert.strictEqual(rr.out.status, 200);
  assert.strictEqual(sig.settings().wallboxSlaveId, null);
  rr = await call(route, 'GET', '/sigenergy');
  assert.ok(rr.html.includes('&lt;b&gt;Cellar') && !rr.html.includes('<b>Cellar'));
  // German is the default (catalogue lookups, not hard-coded); the English render differs; read-only wording and the pinned facts are on the page
  assert.ok(rr.html.includes('lang="de"') && rr.html.includes(i18n.t('de', 'sigenergy.title')) && rr.html.includes(i18n.t('de', 'sigenergy.prep.readonly')) && rr.html.includes(i18n.t('de', 'sigenergy.signs.home')));
  assert.ok(rr.html.includes(i18n.t('de', 'sigenergy.status.ok')), 'status in words');
  assert.ok(/<details class="ac-adv">[\s\S]*<table>/.test(rr.html), 'debug table sits in the Erweitert fold');
  assert.ok(!/<form|<input[^>]*type="password"/.test(rr.html), 'no credential fields: Modbus TCP has no login');
  i18n.setHousehold('en');
  const en = (await call(route, 'GET', '/sigenergy')).html;
  i18n.setHousehold('de');
  assert.ok(en.includes('lang="en"') && en.includes(i18n.t('en', 'sigenergy.title')) && en.includes(i18n.t('en', 'sigenergy.prep.readonly')) && !en.includes(i18n.t('de', 'sigenergy.prep.readonly')));
  // pinned facts behind help.sigenergy.signs / help.sigenergy.modbus
  {
    const { itemsFor, DEFAULTS } = require('../lib/connectors/sigenergy/SigenergyConnector');
    const v = (items, f) => items.find((i) => i.field === f).value;
    const items = itemsFor({ plant: { pvPowerKw: 4.2, gridPowerKw: 1, operatingMode: 2, remoteEmsEnable: 0, alarms: [0] }, inverter: { batteryPowerKw: 2, batterySoc: 50 }, wallbox: null }, base);
    assert.strictEqual(v(items, 'gridPower'), 1000, 'grid: plus = import, passed through unchanged');
    assert.strictEqual(v(items, 'homePower'), 4200 + 1000 - 2000, 'house load = solar + grid - battery');
    assert.strictEqual(v(itemsFor({ plant: { pvPowerKw: 0, gridPowerKw: 0, operatingMode: 2, remoteEmsEnable: 0, alarms: [0] }, inverter: { batteryPowerKw: 3, batterySoc: 50 }, wallbox: null }, base), 'homePower'), 0, 'never below 0');
    assert.strictEqual(DEFAULTS.port, 502);
    const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '../lib/connectors/sigenergy/modbusClient.js'), 'utf8');
    assert.ok(/REQUEST_GAP_MS = 1000/.test(src), 'at least one second between requests');
    assert.ok(/\+ = charging, - = discharging/.test(src), 'battery: plus = charging');
  }
  assert.ok((await call(route, 'GET', '/api/v1/sigenergy')).out.o.calls.length > 0);
  assert.strictEqual(fake.writes, 0);

  // 10: cloud card (only when a cloud connector is given): fields, module, no secret in the page
  {
    const { SigenCloud } = require('../lib/connectors/sigenergy/cloud');
    const cdb = openDb(':memory:');
    const cloud = new SigenCloud({ db: cdb, publish: () => {}, fetchImpl: async () => { throw new Error('no network'); } });
    cloud.saveSettings({ enabled: false, username: 'fake-card-user', password: 'fake-card-pw-77', systemId: 'SYSX', intervalSec: 300 });
    const withCloud = createSigenergyRoutes({ sigenergy: sig, cloud });
    for (const l of ['de', 'en']) {
      i18n.setHousehold(l);
      const h = (await call(withCloud, 'GET', '/sigenergy')).html;
      assert.ok(h.includes('<section class="card" id="cloud">') && h.includes('/static/sigenergy-cloud.mjs') && h.includes(i18n.t(l, 'sigenergy.cloud.heading')), `cloud card ${l}`);
      assert.ok(!h.includes('fake-card-pw-77') && !h.includes('fake-card-user'), 'no cloud credential in the page');
      assert.ok(/<input type="password" id="cloud-pass"/.test(h) && h.includes('id="cloud-msg"') && !/<script>[^<]*cloud/.test(h.replace(/const L =[^\n]*/, '')));
    }
    i18n.setHousehold('de');
    assert.ok(!(await call(route, 'GET', '/sigenergy')).html.includes('id="cloud"'), 'no cloud card without the connector');
    assert.ok((await call(withCloud, 'GET', '/sigenergy')).html.includes('id="cloud-poll"'), 'poll button');
    assert.ok(require('node:fs').existsSync(require('node:path').join(__dirname, '../lib/web/admin-static/sigenergy-cloud.mjs')));
  }

  sig.stop();
  await fake.close();
  console.log('sigenergy-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
