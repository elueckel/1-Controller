'use strict';
// A simulated Home Control Unit: self-signed TLS plus a WebSocket server, the
// same message exchange the real HCU performs. The real HCU silently discards
// invalid outgoing messages, so only a harness like this notices them.
//   KEEP=1  keep running after a pass and toggle LAMP every 3 s (local demo).
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { execFileSync, spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');
const { systemState } = require('./fixtures/system-state');
const i18n = require('../lib/core/i18n');

const HCU_PORT = 19101;
const ADMIN_PORT = 18820;
const USER_PORT = 18821;
const PLUGIN_ID = 'de.test.plugin';
const KEEP = process.env.KEEP === '1';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-hcu-'));
const keyFile = path.join(dir, 'k.pem');
const certFile = path.join(dir, 'c.pem');
const tokenFile = path.join(dir, 'TOKEN');
const dataDir = path.join(dir, 'data');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
  '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
fs.writeFileSync(tokenFile, 'TESTTOKEN\n');

const server = https.createServer({ key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) });
const wss = new WebSocketServer({ server });
const inbox = new EventEmitter(); // 'msg' (msg, receivedAtMs)
const stateRequestTimes = [];
const commands = []; // {path, body} of every /hmip/device/control/ request
let fixture = systemState();
let ws = null;
let child = null;
let expectedExit = false;
let finished = false;

function finish(code, err) {
  if (finished) return;
  finished = true;
  expectedExit = true;
  if (child) child.kill('SIGKILL');
  try { wss.close(); server.close(); } catch { /* going away anyway */ }
  fs.rmSync(dir, { recursive: true, force: true });
  if (err) { console.error(err); process.exit(1); }
  process.exit(code);
}

const timeout = setTimeout(() => finish(1, new Error('timeout: the simulated HCU did not see everything within 30 s')), 30000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (type, body, id = `srv-${Math.random()}`) => ws.send(JSON.stringify({ pluginId: PLUGIN_ID, id, type, body }));
const waitFor = (pred, ms, what) => new Promise((resolve, reject) => {
  const t = setTimeout(() => { inbox.off('msg', h); reject(new Error(`timeout waiting for ${what}`)); }, ms);
  const h = (msg, at) => { if (pred(msg)) { clearTimeout(t); inbox.off('msg', h); resolve({ msg, at }); } };
  inbox.on('msg', h);
});

wss.on('connection', (socket, req) => {
  try {
    assert.strictEqual(req.headers.authtoken, 'TESTTOKEN', 'authtoken header');
    assert.strictEqual(req.headers['plugin-id'], PLUGIN_ID, 'plugin-id header');
    assert.strictEqual(req.headers['hmip-system-events'], 'true', 'hmip-system-events header');
  } catch (err) { clearTimeout(timeout); finish(1, err); return; }
  ws = socket;
  let first = true;
  socket.on('message', (raw) => {
    const msg = JSON.parse(raw.toString());
    const at = Date.now();
    if (first) {
      first = false;
      try {
        assert.strictEqual(msg.type, 'PLUGIN_STATE_RESPONSE', 'the first message must be the READY answer');
        assert.strictEqual(msg.body.pluginReadinessStatus, 'READY');
        assert.strictEqual(msg.body.friendlyName.de, '1 Controller');
      } catch (err) { clearTimeout(timeout); finish(1, err); return; }
    }
    if (msg.type === 'HMIP_SYSTEM_REQUEST' && msg.body.path === '/hmip/home/getSystemState') {
      stateRequestTimes.push(at);
      socket.send(JSON.stringify({ pluginId: PLUGIN_ID, id: msg.id, type: 'HMIP_SYSTEM_RESPONSE',
        body: { code: 200, body: fixture } }));
    }
    if (msg.type === 'HMIP_SYSTEM_REQUEST' && msg.body.path.startsWith('/hmip/device/control/')) {
      const { path: p, body } = msg.body;
      commands.push({ path: p, body });
      socket.send(JSON.stringify({ pluginId: PLUGIN_ID, id: msg.id, type: 'HMIP_SYSTEM_RESPONSE', body: { code: 200, body: {} } }));
      setTimeout(() => applyControl(p, body), 50);
    }
    if (msg.type === 'HMIP_SYSTEM_REQUEST' && msg.body.path === '/hmip/group/heating/setSetPointTemperature') {
      commands.push({ path: msg.body.path, body: msg.body.body });
      socket.send(JSON.stringify({ pluginId: PLUGIN_ID, id: msg.id, type: 'HMIP_SYSTEM_RESPONSE', body: { code: 200, body: {} } }));
      setTimeout(() => applyHeating(msg.body.body), 50);
    }
    inbox.emit('msg', msg, at);
  });
});

// The simulated heating group and its thermostat channels follow the new target.
function applyHeating(body) {
  const g = fixture.groups[body.groupId];
  if (!g || !ws) return;
  g.setPointTemperature = body.setPointTemperature;
  for (const dev of Object.values(fixture.devices)) {
    for (const ch of Object.values(dev.functionalChannels)) {
      if (ch.groups && ch.groups.includes(g.id) && 'setPointTemperature' in ch) { ch.setPointTemperature = body.setPointTemperature; pushDevice(dev); }
    }
  }
  send('HMIP_SYSTEM_EVENT', { eventTransaction: { events: { 1: { pushEventType: 'GROUP_CHANGED', group: g } } } });
}

// The simulated device reports the new value shortly after the command.
function applyControl(p, body) {
  const dev = fixture.devices[body.deviceId];
  if (!dev || !ws) return;
  const ch = dev.functionalChannels[body.channelIndex];
  const set = (field, v) => { ch[field] = v; pushDevice(dev); };
  if (p.endsWith('setSwitchState')) set('on', body.on);
  else if (p.endsWith('setDimLevel')) {
    set('dimLevel', (ch.dimLevel + body.dimLevel) / 2); // midpoint first, like a real dimmer ramp
    setTimeout(() => set('dimLevel', body.dimLevel), 30);
  } else if (p.endsWith('setShutterLevel')) set('shutterLevel', body.shutterLevel);
  else if (p.endsWith('setSlatsLevel')) { ch.shutterLevel = body.shutterLevel; set('slatsLevel', body.slatsLevel); }
}

function spawnChild() {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js'), PLUGIN_ID, '127.0.0.1', tokenFile], {
    env: { ...process.env, HCU_PORT: String(HCU_PORT), ADMIN_PORT: String(ADMIN_PORT), USER_PORT: String(USER_PORT),
      DATA_DIR: dataDir, HM_RESYNC_MS: '2000', ...(KEEP ? { RECORDER_FLUSH_S: '5' } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { if (process.env.VERBOSE) process.stdout.write(`[plugin] ${d}`); });
  child.stderr.on('data', (d) => process.stderr.write(`[plugin] ${d}`));
  // J: the plugin must never exit on its own
  const me = child;
  child.on('exit', (code) => { if (!expectedExit && !finished) finish(1, new Error(`the plugin exited (code ${code}); it must never exit`)); void me; });
}

const get = (port, p) => new Promise((resolve, reject) => {
  http.get(`http://127.0.0.1:${port}${p}`, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, body }));
  }).on('error', reject);
});
const call = (method, p, obj) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: ADMIN_PORT, method, path: p, headers: { 'Content-Type': 'application/json' } }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, json: body ? JSON.parse(body) : null }));
  });
  r.on('error', reject);
  r.end(obj === undefined ? undefined : JSON.stringify(obj));
});
const entities = async () => JSON.parse((await get(ADMIN_PORT, '/api/v1/entities')).body);
const pushDevice = (device) => send('HMIP_SYSTEM_EVENT', { eventTransaction: { events: {
  1: { pushEventType: 'DEVICE_CHANGED', device } } } });

// Reads SSE events: resolves a parser that records {event, data}.
function openSse() {
  const events = [];
  const emitter = new EventEmitter();
  const req = http.get(`http://127.0.0.1:${ADMIN_PORT}/api/v1/events`, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(block);
        const data = /^data: (.*)$/m.exec(block);
        if (ev && data) { const e = { event: ev[1], data: JSON.parse(data[1]) }; events.push(e); emitter.emit('event', e); }
      }
    });
  });
  return { events, emitter, close: () => req.destroy() };
}

async function main() {
  // A: first message + headers are asserted in the connection handler.
  const readyAt = await new Promise((resolve) => {
    const t = setInterval(() => { if (ws) { clearInterval(t); resolve(); } }, 20);
  });
  void readyAt;

  // B: DISCOVER_REQUEST answered synchronously with an empty list
  const sentAt = Date.now();
  send('DISCOVER_REQUEST', {}, 'd1');
  const d = await waitFor((m) => m.type === 'DISCOVER_RESPONSE' && m.id === 'd1', 200, 'DISCOVER_RESPONSE within 200 ms');
  assert.strictEqual(d.msg.body.success, true);
  assert.deepStrictEqual(d.msg.body.devices, []);
  assert.ok(d.at - sentAt <= 200);

  // wait for the first state to land in the registry
  let list;
  for (let i = 0; i < 50; i++) { list = await entities(); if (list.length === 16) break; await sleep(100); }

  // C: gear icon WEBLINK
  send('CONFIG_TEMPLATE_REQUEST', {}, 't1');
  const t = await waitFor((m) => m.type === 'CONFIG_TEMPLATE_RESPONSE' && m.id === 't1', 2000, 'CONFIG_TEMPLATE_RESPONSE');
  assert.strictEqual(t.msg.body.properties.webUi.dataType, 'WEBLINK');
  assert.ok(t.msg.body.properties.webUi.currentValue.endsWith(`:${ADMIN_PORT}/`), t.msg.body.properties.webUi.currentValue);

  // D: entities
  assert.strictEqual(list.length, 16);
  const lamp = list.find((e) => e.deviceId === 'LAMP');
  assert.strictEqual(lamp.capability, 'switch');
  assert.strictEqual(lamp.room, 'Wohnzimmer');
  assert.strictEqual(lamp.state.value, false);
  assert.strictEqual(list.find((e) => e.deviceId === 'OFFLINE').state.available, false);
  const temp = list.find((e) => e.deviceId === 'THERMO' && e.field === 'actualTemperature');
  assert.strictEqual(temp.state.value, 21.5);
  assert.strictEqual(temp.unit, '°C');
  assert.strictEqual(temp.text, '21.5 °C');

  // E: SSE snapshot first, then exactly one state event for LAMP after a push
  const sse = openSse();
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('no SSE snapshot')), 2000);
    sse.emitter.once('event', () => { clearTimeout(to); resolve(); });
  });
  assert.strictEqual(sse.events[0].event, 'snapshot');
  assert.strictEqual(sse.events[0].data.length, 16);
  assert.strictEqual((await call('PUT', '/api/v1/settings/arbiter', { detectManual: true })).status, 200); // detection is off by default now
  fixture.devices.LAMP.functionalChannels[1].on = true;
  pushDevice(fixture.devices.LAMP);
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('no SSE state event for LAMP within 2 s')), 2000);
    const h = (e) => { if (e.event === 'state' && e.data.entityId === lamp.id) { clearTimeout(to); sse.emitter.off('event', h); resolve(); } };
    sse.emitter.on('event', h);
  });
  await sleep(300);
  const states = sse.events.filter((e) => e.event === 'state');
  assert.strictEqual(states.length, 1, 'exactly one state event');
  assert.strictEqual(states[0].data.entityId, lamp.id);
  assert.strictEqual(states[0].data.text, 'On');

  // K: E's unsolicited push made a manual lease; a rule command on another entity is echoed
  const leases = (await call('GET', '/api/v1/leases')).json;
  const lampLease = leases.find((l) => l.entityId === lamp.id);
  assert.ok(lampLease && lampLease.actor === 'device', 'LAMP lease from the device');
  const dimmer = list.find((e) => e.deviceId === 'DIMMER');
  const k = await call('POST', '/api/v1/commands', { entityId: dimmer.id, value: 0.8, source: 'rule' });
  assert.strictEqual(k.status, 200, JSON.stringify(k.json));
  assert.deepStrictEqual(commands.find((c) => c.path.endsWith('setDimLevel')).body, { deviceId: 'DIMMER', channelIndex: 1, dimLevel: 0.8 });
  let echoed = false;
  for (let i = 0; i < 40 && !echoed; i++) {
    await sleep(50);
    echoed = (await call('GET', `/api/v1/commands?entityId=${dimmer.id}`)).json.some((r) => r.status === 'echoed');
  }
  assert.ok(echoed, 'DIMMER command echoed within 2 s');
  assert.ok(!(await call('GET', '/api/v1/leases')).json.some((l) => l.entityId === dimmer.id), 'no DIMMER lease');
  assert.ok(sse.events.some((e) => e.event === 'command'), 'SSE command event');
  assert.ok(sse.events.some((e) => e.event === 'lease'), 'SSE lease event');
  assert.ok(sse.events.some((e) => e.event === 'leases'), 'SSE leases event');
  sse.close();

  // L: a rule must not override the manual change
  const before = commands.length;
  const l = await call('POST', '/api/v1/commands', { entityId: lamp.id, value: false, source: 'rule' });
  assert.strictEqual(l.status, 409);
  assert.match(l.json.reason, /manual override by device/);
  assert.strictEqual(commands.length, before);

  // M: a manual command goes through and takes the lease over
  const m = await call('POST', '/api/v1/commands', { entityId: lamp.id, value: false });
  assert.strictEqual(m.status, 200, JSON.stringify(m.json));
  assert.deepStrictEqual(commands[commands.length - 1], { path: '/hmip/device/control/setSwitchState', body: { deviceId: 'LAMP', channelIndex: 1, on: false } });
  assert.strictEqual((await call('GET', '/api/v1/leases')).json.find((x) => x.entityId === lamp.id).actor, 'admin');
  await sleep(200);

  // R: a rule posted through the API and run by hand reaches the HCU through the arbiter
  const rulePost = await call('POST', '/api/v1/rules', { name: 'Lampe per Hand', enabled: true, respectOverride: false,
    triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: lamp.id, on: true, label: 'Lampe' }] }] });
  assert.strictEqual(rulePost.status, 201, JSON.stringify(rulePost.json));
  const beforeRun = commands.length;
  const run = await call('POST', `/api/v1/rules/${rulePost.json.id}/run`);
  assert.strictEqual(run.status, 200, JSON.stringify(run.json));
  for (let i = 0; i < 40 && commands.length === beforeRun; i++) await sleep(50);
  assert.deepStrictEqual(commands[commands.length - 1], { path: '/hmip/device/control/setSwitchState', body: { deviceId: 'LAMP', channelIndex: 1, on: true } });
  const rulesPage = await get(ADMIN_PORT, '/rules');
  assert.strictEqual(rulesPage.status, 200);
  assert.ok(rulesPage.body.includes('Lampe per Hand'));
  await sleep(200);

  // F: admin page, HCU strings escaped
  const page = await get(ADMIN_PORT, '/devices');
  assert.strictEqual(page.status, 200);
  for (const s of ['Wohnzimmer', 'Bad', 'No room', '&lt;img']) assert.ok(page.body.includes(s), `admin page lacks ${s}`);
  assert.ok(!page.body.includes('<img src=x'), 'unescaped HCU label in the page');

  // G: user app + health on both
  const user = await get(USER_PORT, '/');
  assert.strictEqual(user.status, 200);
  assert.ok(user.body.includes('1 Controller'));
  assert.strictEqual((await get(ADMIN_PORT, '/health')).body, 'ok');
  assert.strictEqual((await get(USER_PORT, '/health')).body, 'ok');

  // S: user + panel through the admin API, then the user port: login, press, live tile event
  const anna = await call('POST', '/api/v1/users', { name: 'Anna', role: 'user', pin: '1234' });
  assert.strictEqual(anna.status, 201, JSON.stringify(anna.json));
  const panel = await call('POST', '/api/v1/panels', { name: 'Living', rooms: ['Wohnzimmer'], tiles: [{ label: 'Lamp', icon: 'light', visibleTo: 'everyone', link: { type: 'entity', entityId: lamp.id, action: 'toggle' } }] });
  assert.strictEqual(panel.status, 201, JSON.stringify(panel.json));
  const pub = await call('POST', `/api/v1/panels/${panel.json.id}/publish`);
  assert.strictEqual(pub.status, 200, JSON.stringify(pub.json));
  const ucall = (method, p, obj, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: USER_PORT, method, path: p, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: body ? JSON.parse(body) : null }));
    });
    r.on('error', reject);
    r.end(obj === undefined ? undefined : JSON.stringify(obj));
  });
  const li = await ucall('POST', '/api/v1/app/login', { userId: anna.json.id, pin: '1234', bearer: true });
  assert.strictEqual(li.status, 200, JSON.stringify(li.json));
  const auth = { Authorization: `Bearer ${li.json.token}` };
  const appModel = await ucall('GET', '/api/v1/app/model', undefined, auth);
  const lampTile = appModel.json.panels[0].tiles[0];
  assert.ok(!JSON.stringify(appModel.json).includes(lamp.id), 'no entity id on the user port');
  const lampOn = fixture.devices.LAMP.functionalChannels[1].on;
  const beforePress = commands.length;
  const pressed = await ucall('POST', `/api/v1/app/tiles/${lampTile.id}/press`, {}, auth);
  assert.strictEqual(pressed.status, 200, JSON.stringify(pressed.json));
  for (let i = 0; i < 40 && commands.length === beforePress; i++) await sleep(50);
  assert.deepStrictEqual(commands[commands.length - 1], { path: '/hmip/device/control/setSwitchState', body: { deviceId: 'LAMP', channelIndex: 1, on: !lampOn } });
  await sleep(300);
  const userSse = await new Promise((resolve, reject) => {
    const events = [];
    const emitter = new EventEmitter();
    const req = http.get({ host: '127.0.0.1', port: USER_PORT, path: '/api/v1/app/events', headers: auth }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block);
          const data = /^data: (.*)$/m.exec(block);
          if (ev && data) { const e = { event: ev[1], data: JSON.parse(data[1]) }; events.push(e); emitter.emit('event', e); }
        }
      });
      resolve({ events, emitter, close: () => req.destroy() });
    });
    req.on('error', reject);
  });
  for (let i = 0; i < 40 && !userSse.events.length; i++) await sleep(50);
  assert.strictEqual(userSse.events[0].event, 'snapshot');
  const nowOn = fixture.devices.LAMP.functionalChannels[1].on;
  fixture.devices.LAMP.functionalChannels[1].on = !nowOn;
  pushDevice(fixture.devices.LAMP);
  await new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('no user SSE tile event within 2 s')), 2000);
    const h = (e) => { if (e.event === 'tile' && e.data.id === lampTile.id && e.data.text === i18n.t('de', nowOn ? 'val.off' : 'val.on')) { clearTimeout(to); userSse.emitter.off('event', h); resolve(); } };
    userSse.emitter.on('event', h);
  });
  userSse.close();

  // T: energy settings through the admin API (auto-recording), then the user port serves the screen's data
  const lampPower = list.find((e) => e.deviceId === 'PSM' && e.capability === 'power');
  const lampEnergy = list.find((e) => e.deviceId === 'PSM' && e.capability === 'energy');
  assert.strictEqual((await call('PUT', '/api/v1/settings/energy', { pvEnergy: lampPower.id })).status, 400, 'wrong capability');
  const es = await call('PUT', '/api/v1/settings/energy', { pvPower: lampPower.id, homePower: lampPower.id, pvEnergy: lampEnergy.id });
  assert.strictEqual(es.status, 200, JSON.stringify(es.json));
  const rec = (await call('GET', '/api/v1/recording')).json;
  assert.deepStrictEqual([lampPower, lampEnergy].map((e) => rec.find((r) => r.entityId === e.id).recorded), [true, true], 'chosen entities are recorded');
  const energyRes = await ucall('GET', '/api/v1/app/energy', undefined, auth);
  assert.strictEqual(energyRes.status, 200, JSON.stringify(energyRes.json));
  assert.strictEqual(energyRes.json.now.pvW, 12.3);
  assert.ok(!JSON.stringify(energyRes.json).includes(lampPower.id), 'no entity id in the energy payload');

  // C2: Climate end to end: manual target on a zone -> setSetPointTemperature -> echo, manual lease, Resume
  {
    const heat0 = list.find((e) => e.capability === 'setpoint' && e.deviceId === 'H1');
    assert.ok(heat0, 'fixture heating group entity');
    const z = await call('POST', '/api/v1/climate/zones', { name: 'E2E', setpointEntityIds: [heat0.id], switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }] });
    assert.strictEqual(z.status, 201, JSON.stringify(z.json));
    const nCmd = commands.length;
    const tg = await ucall('POST', `/api/v1/app/climate/zones/${z.json.id}/target`, { value: 23 }, auth);
    assert.strictEqual(tg.status, 200, JSON.stringify(tg.json));
    for (let i = 0; i < 40 && commands.length === nCmd; i++) await sleep(50);
    assert.deepStrictEqual(commands[commands.length - 1], { path: '/hmip/group/heating/setSetPointTemperature', body: { groupId: 'H1', setPointTemperature: 23 } });
    let st = null;
    for (let i = 0; i < 40; i++) {
      st = (await call('GET', `/api/v1/commands?entityId=${heat0.id}`)).json[0];
      if (st && (st.status === 'echoed' || st.status === 'acked')) break;
      await sleep(50);
    }
    assert.ok(st && (st.status === 'echoed' || st.status === 'acked'), `heating command ${st && st.status}`);
    assert.ok((await call('GET', '/api/v1/leases')).json.some((x) => x.entityId === heat0.id && x.actor === 'Anna'), 'manual lease by Anna');
    const zoneOf = async () => (await ucall('GET', '/api/v1/app/climate', undefined, auth)).json.zones.find((x) => x.name === 'E2E');
    const zm = await zoneOf();
    assert.ok(zm && zm.canResume === true && zm.status === 'manual' && /manuell|manual/i.test(zm.statusText), JSON.stringify(zm));
    const rs = await ucall('POST', `/api/v1/app/climate/zones/${z.json.id}/resume`, {}, auth);
    assert.strictEqual(rs.status, 200, JSON.stringify(rs.json));
    assert.strictEqual((await zoneOf()).canResume, false);
    assert.ok(!(await call('GET', '/api/v1/leases')).json.some((x) => x.entityId === heat0.id), 'lease released');
    await call('DELETE', `/api/v1/climate/zones/${z.json.id}`);
  }

  if (KEEP) { // demo content for the user app: a few more tiles, published; sign in as Anna / 1234
    const ACTION = { switch: 'toggle', dimmer: 'level', shutter: 'toggle', lock: 'toggle', temperature: 'none', setpoint: 'setpoint' };
    const ICON = { switch: 'light', dimmer: 'light', shutter: 'blind', lock: 'lock', temperature: 'value', setpoint: 'heat' };
    const pick = list.filter((e) => ACTION[e.capability] && e.present !== false).slice(0, 12).map((e) => ({ label: e.name || e.deviceId, icon: ICON[e.capability], visibleTo: e.capability === 'lock' ? 'household' : 'everyone', link: { type: 'entity', entityId: e.id, action: ACTION[e.capability] } }));
    // an automation tile (rule switch) and a power tile so Scenes shows an automation and the Energy screen appears
    pick.push({ label: 'Lampe per Hand (Automation)', icon: 'scene', visibleTo: 'household', link: { type: 'automation', ruleId: rulePost.json.id } });
    pick.push({ label: 'Steckdose (Energie)', icon: 'power', visibleTo: 'everyone', link: { type: 'entity', entityId: lamp.id, action: 'toggle' } });
    const demo = await call('POST', '/api/v1/panels', { name: 'Demo', rooms: [], values: pick.filter((t) => t.icon === 'value'), tiles: pick.filter((t) => t.icon !== 'value') });
    const shown = demo.status === 201 ? await call('POST', `/api/v1/panels/${demo.json.id}/publish`) : demo;
    if (shown.status !== 200) console.log('demo panel not published:', JSON.stringify(shown.json));
    // a Climate zone on the demo heating group with the window contact, so the Climate screen (#/climate) has content (dry run: nothing is sent)
    const heat = list.find((e) => e.capability === 'setpoint' && e.present !== false);
    const contact = list.find((e) => e.deviceId === 'CONTACT' && e.capability === 'contact');
    if (heat) {
      const zone = await call('POST', '/api/v1/climate/zones', { name: 'Bad', setpointEntityIds: [heat.id], ...(contact ? { windowEntityIds: [contact.id] } : {}), switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }] });
      assert.strictEqual(zone.status, 201, JSON.stringify(zone.json));
      const cl = await ucall('GET', '/api/v1/app/climate', undefined, auth);
      assert.strictEqual(cl.status, 200, JSON.stringify(cl.json));
      assert.strictEqual(cl.json.zones.length, 1);
      console.log('demo climate: zone "Bad" on the demo heating group (the window contact CONTACT is open, so Climate drops to eco after 2 min); dry run is on, so the Climate screen (#/climate) shows the preview note and nothing is sent');
      console.log(`try it: user app http://127.0.0.1:${USER_PORT}/#/climate as Anna (PIN 1234), tap + on the zone; the fake HCU applies the new target`);
    }
  }

  // H: an unrequested second getSystemState from the resync timer
  for (let i = 0; i < 40 && stateRequestTimes.length < 2; i++) await sleep(100);
  assert.ok(stateRequestTimes.length >= 2, 'no resync request arrived');
  assert.ok(stateRequestTimes[1] - stateRequestTimes[0] >= 1500, `resync too early: ${stateRequestTimes[1] - stateRequestTimes[0]} ms`);

  // I: restart with the same DATA_DIR; ids are stable, a removed device is marked not present
  const shutter = list.find((e) => e.deviceId === 'SHUTTER');
  expectedExit = true;
  const old = child;
  old.kill('SIGKILL');
  await new Promise((resolve) => old.once('exit', resolve));
  expectedExit = false;
  delete fixture.devices.SHUTTER;
  ws = null;
  stateRequestTimes.length = 0;
  spawnChild();
  let after = [];
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    if (!stateRequestTimes.length) continue;
    try { after = await entities(); } catch { continue; }
    const s = after.find((e) => e.id === shutter.id);
    if (s && s.present === false) break;
  }
  assert.strictEqual(after.find((e) => e.deviceId === 'LAMP').id, lamp.id, 'LAMP id must survive a restart');
  const sAfter = after.find((e) => e.id === shutter.id);
  assert.ok(sAfter && sAfter.present === false, 'SHUTTER must be listed as not present');
  const leasesAfter = (await call('GET', '/api/v1/leases')).json;
  assert.ok(leasesAfter.some((x) => x.entityId === lamp.id), 'LAMP lease must survive a restart');

  // J: still running
  assert.ok(!finished && child.exitCode === null);

  // F3: the REAL started app serves the alerts route on the user port (a missing index.js wiring would answer 404 here)
  const alertsRes = await ucall('GET', '/api/v1/app/alerts', undefined, auth);
  assert.strictEqual(alertsRes.status, 200, `user-port alerts route: ${JSON.stringify(alertsRes.json)}`);
  assert.ok(Array.isArray(alertsRes.json.alerts) && Object.keys(alertsRes.json).length === 1);
  assert.ok(!JSON.stringify(alertsRes.json).includes(lamp.id), 'no entity id in alerts');

  // G3: the removed tunnel page is gone (404), nothing answers on the old route
  assert.strictEqual((await get(ADMIN_PORT, '/remote')).status, 404, '/remote is gone');

  // H: wiring guard on the real started admin app: every NAV page answers 200 html, the core API routes answer 200 json
  const hget = (p) => new Promise((resolve, reject) => {
    http.get(`http://127.0.0.1:${ADMIN_PORT}${p}`, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] || '', body }));
    }).on('error', reject);
  });
  const { NAV } = require('../lib/web/adminShell');
  const pages = new Set([...NAV.flatMap((g) => g.items.map((i) => i[0])), '/help']);
  assert.ok(pages.size >= 25, 'NAV pages found');
  for (const pg of pages) {
    const r = await hget(pg);
    assert.strictEqual(r.status, 200, `admin page ${pg}`);
    assert.ok(/text\/html/.test(r.type), `admin page ${pg} is html`);
  }
  assert.ok(!fs.existsSync(path.join(dataDir, 'tls')), 'visiting /tls creates nothing in the data dir');
  // H: /ecowitt on the real started admin app is German and its copy field carries the real admin port (the host is the resolved HCU address or the Host header, so only the field is pinned)
  const eco = await hget('/ecowitt');
  assert.ok(eco.body.includes('Station einrichten') && eco.body.includes('id="eco-host" readonly value="'), '/ecowitt is German with a host copy field');
  assert.ok(eco.body.includes(`id="eco-port" readonly value="${ADMIN_PORT}"`) && eco.body.includes('id="eco-path" readonly value="/ecowitt"'), '/ecowitt copy fields show the real admin port');
  // H: /wunderground is mounted on the real started app, idle (nothing enabled, so no outbound call), and German; no secret field in the API
  const wuPage = await hget('/wunderground');
  assert.strictEqual(wuPage.status, 200); assert.ok(wuPage.body.includes('Eigene Station'), '/wunderground is German');
  const wuApi = await hget('/api/v1/wunderground');
  assert.strictEqual(wuApi.status, 200);
  const wuState = JSON.parse(wuApi.body);
  assert.strictEqual(wuState.status.source.state, 'unset'); assert.strictEqual(wuState.settings.hasApiKey, false);
  assert.ok(!('apiKey' in wuState.settings) && !('stationPassword' in wuState.settings.upload));
  // H: /forecast on the real started app: German, forecast off and Open-Meteo by default (so no outbound call), the key is never in the API
  const fcPage = await hget('/forecast');
  assert.strictEqual(fcPage.status, 200); assert.ok(fcPage.body.includes('Anbieter und Einstellungen') && fcPage.body.includes('Wetterdaten von'), '/forecast is German');
  const fcApi = await hget('/api/v1/forecast');
  assert.strictEqual(fcApi.status, 200);
  const fcState = JSON.parse(fcApi.body);
  assert.strictEqual(fcState.settings.provider, 'open-meteo'); assert.strictEqual(fcState.settings.enabled, false); assert.strictEqual(fcState.status.state, 'unset');
  assert.ok(!('apiKey' in fcState.settings));
  // H: /warnings is mounted on the real started app: all four warnings are off by default (nothing to trigger), the page is German
  const warnApi = await hget('/api/v1/weather/warnings');
  assert.strictEqual(warnApi.status, 200);
  assert.deepStrictEqual(JSON.parse(warnApi.body).warnings.map((w) => [w.kind, w.state]), [['heat', 'off'], ['frost', 'off'], ['storm', 'off'], ['stale', 'off']]);
  const warnPage = await hget('/warnings');
  assert.strictEqual(warnPage.status, 200); assert.ok(warnPage.body.includes('<html lang="de"') && warnPage.body.includes('Ohne Gewähr'), '/warnings is German');
  // H: /climate (Heizung) is mounted on the real started app, German, and Climate is in test mode by default (nothing is sent to the thermostats)
  const clPage = await hget('/climate');
  assert.strictEqual(clPage.status, 200); assert.ok(clPage.body.includes('<html lang="de"') && clPage.body.includes('Wetterquellen') && clPage.body.includes('Testmodus'), '/climate is German');
  const clApi = await hget('/api/v1/climate');
  assert.strictEqual(clApi.status, 200); assert.ok(/application\/json/.test(clApi.type)); assert.strictEqual(JSON.parse(clApi.body).settings.enabled, false, 'Climate is in test mode by default');
  // H: /shading (Beschattung) is mounted too, German, and with no facade it only offers the editor (it creates nothing by itself)
  const shPage = await hget('/shading');
  assert.strictEqual(shPage.status, 200); assert.ok(shPage.body.includes('<html lang="de"') && shPage.body.includes('Hausseite hinzufügen') && shPage.body.includes('id="facade-first"'), '/shading is German');
  for (const api of ['/api/v1/alerts','/api/v1/log', '/api/v1/groups', '/api/v1/variables', '/api/v1/time-profiles', '/api/v1/calendar-events', '/api/v1/settings/alerts', '/api/v1/admin/help-context']) {
    const r = await hget(api);
    assert.strictEqual(r.status, 200, `admin api ${api}`);
    assert.ok(/application\/json/.test(r.type), `admin api ${api} is json`);
    JSON.parse(r.body);
  }
  // J: opt-in HCU publishing on the real started app. Default off; a main switch forces the foreign-plugin filter even while the owner's setting lets them in (nothing is reported: no device chosen)
  const pubGet = await get(ADMIN_PORT, '/api/v1/hcu/publish?connector=presence');
  assert.strictEqual(pubGet.status, 200); assert.strictEqual(JSON.parse(pubGet.body).on, false, 'publishing is off by default');
  assert.strictEqual((await get(ADMIN_PORT, '/api/v1/hcu/publish?connector=hm')).status, 400);
  const pluginPresent = async () => { const p = (await entities()).find((e) => e.deviceId === 'PLUGIN'); return Boolean(p) && p.present !== false; };
  const until = async (pred, what) => { for (let i = 0; i < 50; i++) { if (await pred()) return; await sleep(100); } throw new Error(`timeout waiting for ${what}`); };
  assert.strictEqual((await call('PUT', '/api/v1/hm/settings', { ignorePluginDevices: false })).status, 200);
  await until(pluginPresent, 'the foreign plugin device to appear');
  assert.strictEqual((await call('PUT', '/api/v1/hcu/publish', { connector: 'presence', on: true })).status, 200);
  await until(async () => !(await pluginPresent()), 'the foreign plugin device to be filtered while publishing is on');
  assert.strictEqual((await call('PUT', '/api/v1/hcu/publish', { connector: 'presence', on: false })).status, 200);
  await until(pluginPresent, 'the foreign plugin device to return');
  assert.strictEqual((await call('PUT', '/api/v1/hm/settings', { ignorePluginDevices: true })).status, 200);
}

server.listen(HCU_PORT, '127.0.0.1', () => {
  spawnChild();
  main().then(() => {
    clearTimeout(timeout);
    console.log('fake-hcu-test: ok');
    if (!KEEP) { finish(0); return; }
    console.log('demo energy: the socket\'s power and energy counter stand in for solar; they change every 3 s and the recorder flushes every 5 s, so the Energy screen (#/energy) fills only the current hour at first');
    console.log(`demo running: http://127.0.0.1:${ADMIN_PORT}/  (user app http://127.0.0.1:${USER_PORT}/, sign in as Anna with PIN 1234)  Ctrl-C to stop`);
    let on = true;
    setInterval(() => {
      on = !on;
      fixture.devices.LAMP.functionalChannels[1].on = on;
      const psm = fixture.devices.PSM.functionalChannels[1];
      psm.currentPowerConsumption = Math.round(800 + Math.random() * 1500);
      psm.energyCounter = Math.round((psm.energyCounter + 0.05) * 1000) / 1000;
      if (ws) { pushDevice(fixture.devices.LAMP); pushDevice(fixture.devices.PSM); }
    }, 3000);
    process.on('SIGINT', () => finish(0));
  }).catch((err) => { clearTimeout(timeout); finish(1, err); });
});
