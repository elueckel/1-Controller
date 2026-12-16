'use strict';
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
const { sendHm } = require('../lib/connectors/homematic/commands');

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const HA2 = sha('dummy_method:dummy_uri');

// Fake Shelly: Gen2 digest (SHA-256) on POST /rpc, Gen1 Basic auth on GET /status
function fakeShelly(password) {
  const f = {
    password, requests: 0, port: 0, server: null,
    sw: [{ output: true, apower: 12.5, aenergy: { total: 3500 } }, { output: false, apower: 0, aenergy: { total: 1000 } }],
  };
  const realm = 'shellyplus-test';
  const nonce = 'abc123';
  f.server = http.createServer((req, res) => {
    f.requests++;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const send = (code, o, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
      if (req.method === 'GET' && req.url === '/status') {
        if (password && req.headers.authorization !== `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`) return send(401, {});
        return send(200, { total_power: 600, emeters: [{ power: 100, total: 60000, total_returned: 120000 }, { power: 200, total: 60000, total_returned: 0 }, { power: 300, total: 60000, total_returned: 0, is_valid: false }] });
      }
      if (req.method !== 'POST' || req.url !== '/rpc') return send(404, {});
      const p = JSON.parse(body);
      const a = p.auth;
      const ok = !password || (a && a.nonce === nonce && a.realm === realm && a.response === sha(`${sha(`admin:${realm}:${password}`)}:${a.nonce}:${a.nc}:${a.cnonce}:auth:${HA2}`));
      if (!ok) return send(401, {}, { 'WWW-Authenticate': `Digest qop="auth", realm="${realm}", nonce="${nonce}", algorithm=SHA-256` });
      const ans = (result) => send(200, { id: p.id, result });
      if (p.method === 'Switch.GetStatus') return ans({ id: p.params.id, ...f.sw[p.params.id] });
      if (p.method === 'Switch.Set') { f.sw[p.params.id].output = p.params.on; f.lastSet = p.params; return ans({ was_on: !p.params.on }); }
      if (p.method === 'EM.GetStatus') return ans({ total_act_power: 450, a_act_power: 100, b_act_power: 200 });
      if (p.method === 'EMData.GetStatus') return ans({ total_act: 5000, total_act_ret: 2000, a_total_act_energy: 3000, a_total_act_ret_energy: 1000, b_total_act_energy: 2000, b_total_act_ret_energy: 0 });
      return send(200, { id: p.id, error: { code: 404, message: 'no handler' } });
    });
  });
  f.listen = () => new Promise((r) => f.server.listen(f.port, '127.0.0.1', () => { f.port = f.server.address().port; r(); }));
  f.close = () => new Promise((r) => { f.server.close(r); f.server.closeAllConnections(); });
  return f;
}

const hmCalls = [];

(async () => {
  const fake = fakeShelly('secret');
  await fake.listen();
  const host = `127.0.0.1:${fake.port}`;

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const clock = { t: Date.UTC(2026, 10, 21, 10, 0) };
  const registry = new Registry({ db, bus });
  const shelly = new ShellyConnector({ db, publish: (i, o) => registry.sync('shelly', i, o), now: () => clock.t, pollMs: 3600000, backoffMs: 1000 });
  const hm = { id: 'hm', send: (e, t, s) => sendHm({ connected: true, systemRequest: async (p) => hmCalls.push(p) }, e, t, s), status: () => ({ connected: true }) };
  const send = createRouter([hm, shelly]);
  const arbiter = new Arbiter({ db, bus, registry, send });
  const ents = (field) => registry.list().filter((e) => e.connector === 'shelly' && e.field === field);
  const st = (e) => registry.getState(e.id);

  // 1: two-channel switch device with password
  const dev = shelly.save({ id: 'd1', name: 'Plug', host, kind: 'switch', channels: 2, password: 'secret', room: 'Kitchen' });
  assert.strictEqual(dev.hasPassword, true);
  assert.ok(!('password' in dev));
  await shelly.pollDevice('d1');
  assert.strictEqual(ents('output').length, 2);
  assert.strictEqual(ents('power').length, 2);
  assert.strictEqual(ents('energy').length, 2);
  const out0 = ents('output').find((e) => e.channelIndex === 0);
  const out1 = ents('output').find((e) => e.channelIndex === 1);
  assert.ok(ents('output').every((e) => e.capability === 'switch' && st(e).available && e.room === 'Kitchen' && e.roomId === null));
  assert.strictEqual(st(out0).value, true);
  assert.strictEqual(st(out1).value, false);
  assert.strictEqual(st(ents('power').find((e) => e.channelIndex === 0)).value, 12.5);
  assert.strictEqual(st(ents('energy').find((e) => e.channelIndex === 0)).value, 3.5);
  assert.strictEqual(ents('energy')[0].unit, 'kWh');
  assert.strictEqual(shelly.list()[0].health.status, 'ok');

  // 2: command -> Switch.Set {id:1,on:true}, echoed, no lease
  const r = await arbiter.command({ entityId: out1.id, value: true, source: 'rule' });
  assert.deepStrictEqual(fake.lastSet, { id: 1, on: true }, JSON.stringify(r));
  assert.strictEqual(r.status, 'echoed');
  assert.strictEqual(arbiter.getLease(out1.id), null);
  assert.strictEqual(arbiter.history({ entityId: out1.id })[0].path, 'Switch.Set');

  // 3: a toggle on the device is a manual change after the next poll
  fake.sw[0].output = false;
  await shelly.pollDevice('d1');
  const lease = arbiter.getLease(out0.id);
  assert.strictEqual(lease.source, 'manual');
  assert.strictEqual(lease.actor, 'device');

  // blank password on update keeps it, clearPassword empties it
  shelly.save({ id: 'd1', name: 'Plug', host, kind: 'switch', channels: 2, room: 'Kitchen' });
  assert.strictEqual(db.prepare('SELECT password FROM shelly_devices').get().password, 'secret');
  await shelly.pollDevice('d1');
  assert.strictEqual(st(out0).available, true);

  // 4: wrong password
  assert.strictEqual((await shelly.test({ host, kind: 'switch', password: 'wrong' })).status, 'yellow');
  assert.match((await shelly.test({ host, kind: 'switch', password: 'wrong' })).message, /Authentifizierung fehlgeschlagen/);
  assert.strictEqual((await shelly.test({ host, kind: 'switch', id: 'd1' })).status, 'green');
  shelly.save({ id: 'd1', name: 'Plug', host, kind: 'switch', channels: 2, password: 'wrong', room: 'Kitchen' });
  await shelly.pollDevice('d1');
  assert.strictEqual(shelly.list()[0].health.status, 'auth');
  assert.ok(ents('output').every((e) => st(e).available === false));
  assert.strictEqual(shelly.status().connected, false);
  shelly.save({ id: 'd1', name: 'Plug', host, kind: 'switch', channels: 2, password: 'secret', room: 'Kitchen' });
  await shelly.pollDevice('d1');
  assert.ok(ents('output').every((e) => st(e).available === true));

  // 6: 3EM Gen2 and Gen1 totals
  const f2 = fakeShelly('');
  await f2.listen();
  shelly.save({ id: 'e1', name: 'Grid', host: `127.0.0.1:${f2.port}`, kind: 'em3' });
  shelly.save({ id: 'g1', name: 'Old', host: `127.0.0.1:${f2.port}`, kind: 'em3gen1' });
  await Promise.all([shelly.pollDevice('e1'), shelly.pollDevice('g1')]);
  const val = (dev, field) => { const e = registry.list().find((x) => x.deviceId === dev && x.field === field); assert.ok(e, `${dev} ${field}`); return st(e).value; };
  assert.strictEqual(val('e1', 'power'), 450);
  assert.strictEqual(val('e1', 'energyImport'), 5);   // total_act / 1000
  assert.strictEqual(val('e1', 'energyExport'), 2);
  assert.strictEqual(val('g1', 'power'), 600);
  assert.strictEqual(val('g1', 'energyImport'), 3);   // Wmin / 60000
  assert.strictEqual(val('g1', 'energyExport'), 2);
  assert.strictEqual(registry.list().find((x) => x.deviceId === 'g1' && x.field === 'power').room, 'No room');
  // phases L1-L3: reported value, or unavailable (Gen2: c missing; Gen1: is_valid false); sums keep their ids
  const ph = (dev, field, ch) => { const e = registry.list().find((x) => x.deviceId === dev && x.field === field && x.channelIndex === ch); assert.ok(e, `${dev} ${field} ${ch}`); return st(e); };
  assert.strictEqual(ph('e1', 'power', 1).value, 100);
  assert.strictEqual(ph('e1', 'energyImport', 1).value, 3);
  assert.strictEqual(ph('e1', 'power', 3).available, false);
  assert.strictEqual(ph('g1', 'power', 3).available, false);
  assert.strictEqual(ph('g1', 'power', 1).value, 100);
  assert.strictEqual(val('g1', 'power'), 600);
  assert.strictEqual(val('g1', 'energyImport'), 3);
  assert.strictEqual(val('g1', 'energyExport'), 2);
  const sumIds = () => ['e1', 'g1'].map((d) => registry.idFor('shelly', d, 0, 'power'));
  const idsBefore = sumIds();
  await Promise.all([shelly.pollDevice('e1'), shelly.pollDevice('g1')]);
  assert.deepStrictEqual(sumIds(), idsBefore);
  assert.ok(ents('output').every((e) => st(e).available === true), 'other devices stay present');
  shelly.delete('e1');
  shelly.delete('g1');
  await f2.close();

  // phase edge cases, straight on the client with stubbed reads (no network)
  {
    const ShellyClient = require('../lib/connectors/shelly/ShellyClient');
    const cl = Object.create(ShellyClient.prototype);
    // Gen1: an invalid phase AND no total_power: the sum is the sum of the raw values, the phase itself is null
    cl._getGen1 = async () => ({ emeters: [{ power: 100, total: 60000, total_returned: 0 }, { power: 50, total: 0, total_returned: 0, is_valid: false }, { power: 10, total: 60000, total_returned: 0 }] });
    const g = await cl.readEm3MeteringGen1('x');
    assert.strictEqual(g.aggregate.powerW, 160);
    assert.strictEqual(g.aggregate.energyOutKWh, 2);
    assert.strictEqual(g.phases[1].powerW, null);
    // Gen2: explicit null or a string on a phase is "no value", never 0 or a number
    cl.getEmStatus = async () => ({ total_act_power: 7, a_act_power: null, b_act_power: '5', c_act_power: 3 });
    cl.getEmDataStatus = async () => ({ total_act: 0, total_act_ret: 0, a_total_act_energy: null, b_total_act_energy: '9', c_total_act_energy: 1000 });
    const e = await cl.readEm3Metering('x');
    assert.deepStrictEqual(e.phases.map((x) => x.powerW), [null, null, 3]);
    assert.deepStrictEqual(e.phases.map((x) => x.energyOutKWh), [null, null, 1]);
    assert.strictEqual(e.aggregate.powerW, 7);
  }

  // 5: server down -> breaker opens after 3 failures, request count flat in backoff
  await fake.close();
  for (let i = 0; i < 3; i++) await shelly.pollDevice('d1');
  assert.strictEqual(shelly.list()[0].health.status, 'unreachable');
  assert.strictEqual(shelly.list()[0].health.failures, 3);
  assert.ok(ents('output').every((e) => st(e).available === false));
  const n = fake.requests;
  await shelly.pollDevice('d1');
  await shelly.pollDevice('d1');
  assert.strictEqual(fake.requests, n);
  assert.strictEqual(shelly.list()[0].health.failures, 3, 'skipped polls are no failures');
  clock.t += 1001; // backoff over: one half-open attempt, still down -> backoff doubles
  await shelly.pollDevice('d1');
  assert.strictEqual(shelly.list()[0].health.failures, 4);
  clock.t += 1500;
  await shelly.pollDevice('d1');
  assert.strictEqual(shelly.list()[0].health.failures, 4, 'doubled backoff not over yet');
  await fake.listen();
  clock.t += 1000;
  await shelly.pollDevice('d1');
  assert.strictEqual(shelly.list()[0].health.status, 'ok');
  assert.ok(ents('output').every((e) => st(e).available === true));

  // 7: delete leaves entities present:false; the password never shows
  shelly.delete('d1');
  assert.ok(ents('output').length === 2 && ents('output').every((e) => e.present === false && st(e).available === false));
  assert.deepStrictEqual(shelly.list(), []);
  shelly.save({ id: 'p', name: 'P', host: 'x.local', kind: 'switch', password: 'topsecret' });
  assert.ok(!JSON.stringify([shelly.list(), shelly.get('p')]).includes('topsecret'));
  shelly.delete('p');

  // 8: router
  const hmEnt = { connector: 'hm', capability: 'switch', deviceId: 'LAMP', channelIndex: 1 };
  assert.deepStrictEqual(await send(hmEnt, { value: true }, null), { path: '/hmip/device/control/setSwitchState' });
  assert.strictEqual(hmCalls.length, 1);
  await assert.rejects(async () => send({ connector: 'zigbee' }, {}, null), /no connector zigbee/);
  assert.throws(() => createRouter([{ id: 'ro' }])({ connector: 'ro' }), /connector ro accepts no commands/);
  await assert.rejects(shelly.send({ capability: 'power', deviceId: 'x' }, { value: 1 }), /not controllable/);

  shelly.stop();
  await fake.close();
  console.log('shelly-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
