'use strict';
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { createRouter } = require('../lib/connectors/contract');
const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
const ShellyClient = require('../lib/connectors/shelly/ShellyClient');

const sha = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const HA2 = sha('dummy_method:dummy_uri');
const PW = 'pw-secret-xyz';

// One fake for Gen1 (Basic on GET) and Gen2 (digest on POST /rpc). Counts every non-read request.
function fake(password) {
  const f = {
    port: 0, writes: 0, auths: 0, mode: 'relay', model: 'SHSW-25', rollerPos: 100, positioning: true, cover: [{ current_pos: 25, pos_control: true, apower: 4, aenergy: { total: 2000 } }],
    server: null,
  };
  f.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.headers.authorization) f.auths++;
      const send = (code, o, h = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(typeof o === 'string' ? o : JSON.stringify(o)); };
      if (req.method === 'GET') {
        if (/^\/(relay|roller|settings\/)/.test(req.url) && /[?&]/.test(req.url)) { f.writes++; return send(200, {}); }
        if (req.url === '/shelly') return send(200, f.gen2 ? { gen: 2, model: 'SNSW-102P16EU', id: 'shellyplus2pm-test' } : { type: f.model, mac: 'AA', auth: true });
        const ok = !password || req.headers.authorization === `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`;
        if (!ok) return send(401, {});
        if (req.url === '/settings') return send(200, { mode: f.mode, relays: [{}, {}], wifi_sta: { ssid: 'HomeNet-SSID' }, login: { username: 'bob-login' } });
        if (req.url === '/status') {
          if (f.bad === '500') return send(500, { x: 1 });
          if (f.bad === 'json') return send(200, '{not json');
          if (f.bad === 'big') return send(200, 'x'.repeat(300 * 1024));
          const st = { relays: [{ ison: true }, { ison: false }], meters: [{ power: 5, total: 60000 }, { power: 0, total: 0 }] };
          st.rollers = f.mode === 'roller' ? [{ state: 'stop', power: 2, current_pos: f.rollerPos, positioning: f.positioning }] : [];
          return send(200, st);
        }
        return send(404, {});
      }
      if (req.url !== '/rpc') return send(404, {});
      const p = JSON.parse(body);
      if (/\.(Set|Open|Close|Stop|GoToPosition|Calibrate)/.test(p.method)) { f.writes++; return send(200, { id: p.id, result: {} }); }
      const realm = 'shellyplus-test';
      const a = p.auth;
      const ok = !password || (a && a.realm === realm && a.response === sha(`${sha(`admin:${realm}:${password}`)}:${a.nonce}:${a.nc}:${a.cnonce}:auth:${HA2}`));
      if (!ok) return send(401, {}, { 'WWW-Authenticate': `Digest qop="auth", realm="${realm}", nonce="n1", algorithm=SHA-256` });
      if (p.method === 'Cover.GetStatus') return send(200, { id: p.id, result: { id: p.params.id, ...f.cover[p.params.id] } });
      if (p.method === 'Shelly.GetStatus') return send(200, { id: p.id, result: { 'cover:0': {}, sys: {} } });
      return send(200, { id: p.id, error: { code: 404, message: 'no handler' } });
    });
  });
  f.listen = () => new Promise((r) => f.server.listen(0, '127.0.0.1', () => { f.port = f.server.address().port; r(); }));
  f.close = () => new Promise((r) => { f.server.close(r); f.server.closeAllConnections(); });
  return f;
}

(async () => {
  const g1 = fake(PW);
  const g2 = fake(PW);
  const other = fake('');
  g2.gen2 = true;
  await Promise.all([g1.listen(), g2.listen(), other.listen()]);
  const h1 = `127.0.0.1:${g1.port}`;
  const h2 = `127.0.0.1:${g2.port}`;
  const ho = `127.0.0.1:${other.port}`;

  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const shelly = new ShellyConnector({ db, publish: (i, o) => registry.sync('shelly', i, o), pollMs: 3600000, backoffMs: 1000, log: () => {} });
  const route = createRouter([shelly]);
  const ents = (dev, field) => registry.list().filter((e) => e.connector === 'shelly' && e.deviceId === dev && (!field || e.field === field));
  const st = (e) => registry.getState(e.id);
  const health = (id) => shelly.get(id).health;

  // Gen1 relay (2.5 in relay mode)
  shelly.save({ id: 'r', name: 'Relay', host: h1, kind: 'switchgen1', channels: 2, password: PW });
  await shelly.pollDevice('r');
  assert.strictEqual(health('r').status, 'ok');
  assert.strictEqual(ents('r').length, 6);
  assert.strictEqual(st(ents('r', 'energy')[0]).value, 1);

  // mode switched to roller -> mismatch, entities unavailable, counted as failing
  g1.mode = 'roller';
  await shelly.pollDevice('r');
  assert.strictEqual(health('r').status, 'mismatch');
  assert.ok(ents('r').every((e) => st(e).available === false));
  assert.strictEqual(shelly.status().failing, 1);
  shelly.delete('r');

  // Gen1 roller
  shelly.save({ id: 'ro', name: 'Blind', host: h1, kind: 'rollergen1', password: PW });
  await shelly.pollDevice('ro');
  const sh = ents('ro', 'shutterLevel')[0];
  assert.strictEqual(sh.capability, 'shutter');
  assert.strictEqual(st(sh).value, 0);
  assert.strictEqual(health('ro').status, 'ok');
  g1.rollerPos = 30;
  await shelly.pollDevice('ro');
  assert.strictEqual(st(sh).value, 0.7);
  g1.positioning = false;
  await shelly.pollDevice('ro');
  assert.strictEqual(st(sh).available, false);
  assert.strictEqual(st(ents('ro', 'power')[0]).available, true);
  assert.match(health('ro').message, /not calibrated/);
  assert.strictEqual(health('ro').status, 'ok');

  // send is refused for the new kinds, no write reaches the device
  await assert.rejects(() => route(sh, { value: 0.5, tilt: 0.1 }, {}), /tilt not supported/);
  await assert.rejects(() => shelly.send(ents('ro', 'power')[0], { value: 1 }), /not controllable/);

  // roller device switched back to relay mode
  g1.mode = 'relay';
  await shelly.pollDevice('ro');
  assert.strictEqual(health('ro').status, 'mismatch');
  assert.strictEqual(st(sh).available, false);

  // Gen2 cover (digest)
  shelly.save({ id: 'cv', name: 'Cover', host: h2, kind: 'cover', password: PW });
  await shelly.pollDevice('cv');
  const cs = ents('cv', 'shutterLevel')[0];
  assert.strictEqual(st(cs).value, 0.75);
  assert.strictEqual(st(ents('cv', 'energy')[0]).value, 2);
  await assert.rejects(() => route(cs, { value: 1, tilt: 0.1 }, {}), /tilt not supported/);
  g2.cover = [{ current_pos: null, pos_control: false }];
  await shelly.pollDevice('cv');
  assert.strictEqual(st(cs).available, false);

  // broken answers: not ok, nothing thrown
  const bad = new ShellyClient({ password: PW, log: () => {} });
  for (const mode of ['500', 'json', 'big']) {
    g1.bad = mode;
    await assert.rejects(() => bad.getStatusGen1(h1), mode === 'big' ? /zu gross/ : /HTTP 500|ungueltige/);
    shelly.save({ id: 'b', name: 'B', host: h1, kind: 'switchgen1', channels: 1, password: PW });
    await shelly.pollDevice('b');
    assert.notStrictEqual(health('b').status, 'ok');
    assert.strictEqual(health('b').status, 'unreachable');
  }
  g1.bad = '';
  // read-only rpc allowlist
  await assert.rejects(() => bad.rpc(h2, 'Cover.GoToPosition', { id: 0, pos: 10 }), /not an allowed read/);
  await assert.rejects(() => bad.rpc(h2, 'Switch.Set', { id: 0, on: true }), /not an allowed read/);

  // detection
  const t1 = await shelly.test({ host: h1, kind: 'switchgen1', password: PW });
  assert.strictEqual(t1.status, 'green');
  assert.deepStrictEqual([t1.detected.kind, t1.detected.supported], ['switchgen1', true]);
  g1.mode = 'roller';
  assert.strictEqual((await shelly.test({ host: h1, kind: 'rollergen1', password: PW })).detected.kind, 'rollergen1');
  g1.mode = 'relay';
  const t2 = await shelly.test({ host: h2, kind: 'cover', password: PW });
  assert.strictEqual(t2.status, 'green');
  assert.strictEqual(t2.detected.kind, 'cover');
  // detection failure is swallowed
  const real = shelly.makeClient;
  shelly.makeClient = () => ({ checkConnectivity: async () => ({ status: 'green', message: '' }) });
  assert.strictEqual((await shelly.test({ host: h1, kind: 'switch', password: 'a' })).detected, null);
  shelly.makeClient = real;

  // stored password never goes to another host (test + detection); never in outputs
  other.auths = 0;
  const t3 = await shelly.test({ host: ho, kind: 'switchgen1', id: 'ro' });
  assert.strictEqual(other.auths, 0, 'stored password not sent elsewhere');
  assert.strictEqual(typeof t3.status, 'string');
  const dump = JSON.stringify([shelly.list(), shelly.get('ro'), t1, t2, t3, t1.detected]);
  assert.ok(!dump.includes(PW));
  assert.ok(!/HomeNet-SSID|bob-login/.test(dump));

  await Promise.all([g1.close(), g2.close(), other.close()]);
  console.log('shelly-cover-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });

