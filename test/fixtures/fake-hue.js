'use strict';

// Fake Hue bridge for tests: HTTPS on 127.0.0.1 (random port), certificates from openssl in os.tmpdir().
// Records every request (method, path, body, key header, time). Helper, not a test (lives in fixtures/).
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { deepMerge } = require('../../lib/connectors/hue/mapping');

const KEY = 'FAKE-HUE-KEY-0000';
const BRIDGE_ID = '001788FFFE123456';

const dev = (id, name) => ({ id, type: 'device', metadata: { name, archetype: 'sultan_bulb' }, services: [] });
const zb = (owner, status = 'connected') => ({ id: `zb-${owner}`, type: 'zigbee_connectivity', owner: { rid: owner, rtype: 'device' }, status });
const light = (id, owner, name, extra) => ({ id, type: 'light', owner: { rid: owner, rtype: 'device' }, metadata: { name, archetype: 'sultan_bulb' }, on: { on: true }, ...extra });
const ctSchema = { mirek_minimum: 153, mirek_maximum: 500 };

function fixtures() {
  return [
    dev('dev-col', 'Hof Spot'), zb('dev-col'),
    light('light-col', 'dev-col', 'Hof Spot', {
      dimming: { brightness: 50, min_dim_level: 1 },
      color_temperature: { mirek: null, mirek_valid: false, mirek_schema: ctSchema },
      color: { xy: { x: 0.6915, y: 0.3083 }, gamut_type: 'C' },
    }),
    dev('dev-ct', 'Flur Ambiance'), zb('dev-ct'),
    light('light-ct', 'dev-ct', 'Flur Ambiance', { dimming: { brightness: 80 }, color_temperature: { mirek: 370, mirek_valid: true, mirek_schema: ctSchema } }),
    dev('dev-dim', 'Dimmer'), zb('dev-dim', 'connectivity_issue'),
    light('light-dim', 'dev-dim', 'Dimmer', { dimming: { brightness: 100 }, on: { on: false } }),
    dev('dev-plug', 'Steckdose'), zb('dev-plug'),
    light('light-plug', 'dev-plug', 'Steckdose', {}),
    dev('dev-sens', 'Hof Sensor'), zb('dev-sens'),
    { id: 'motion-1', type: 'motion', owner: { rid: 'dev-sens', rtype: 'device' }, motion: { motion: false, motion_valid: true } },
    { id: 'lux-1', type: 'light_level', owner: { rid: 'dev-sens', rtype: 'device' }, light: { light_level: 30001, light_level_valid: true } },
    { id: 'temp-1', type: 'temperature', owner: { rid: 'dev-sens', rtype: 'device' }, temperature: { temperature: 12.5, temperature_valid: true } },
    dev('dev-btn', 'Schalter'), zb('dev-btn'),
    { id: 'btn-1', type: 'button', owner: { rid: 'dev-btn', rtype: 'device' }, metadata: { control_id: 1 }, button: { last_event: 'initial_press' } },
    { id: 'room-1', type: 'room', metadata: { name: 'Hof', archetype: 'terrace' }, children: [{ rid: 'dev-col', rtype: 'device' }, { rid: 'dev-sens', rtype: 'device' }] },
    { id: 'scene-1', type: 'scene', metadata: { name: 'Abend' }, group: { rid: 'room-1', rtype: 'room' }, status: { active: 'inactive' },
      actions: [{ target: { rid: 'light-col', rtype: 'light' }, action: { on: { on: true }, dimming: { brightness: 40 } } }, { target: { rid: 'light-ct', rtype: 'light' }, action: { on: { on: true }, dimming: { brightness: 40 } } }] },
    { id: 'beh-1', type: 'behavior_instance', enabled: true, metadata: { name: 'Sonnenuntergang' }, configuration: { where: [{ group: { rid: 'room-1', rtype: 'room' } }] } },
    { id: 'bridge-1', type: 'bridge', bridge_id: BRIDGE_ID.toLowerCase() },
  ];
}

function openssl(args, cwd) { execFileSync('openssl', args, { cwd, stdio: 'ignore' }); }

async function createFakeHue({ selfSigned = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-hue-'));
  let n = 0;
  // CA once, then a fresh leaf per call (rotateCert)
  openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '1', '-subj', '/CN=Fake Signify Root'], dir);
  const makeLeaf = () => {
    const k = `leaf${++n}`;
    if (selfSigned) openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${k}.key`, '-out', `${k}.pem`, '-days', '1', '-subj', `/CN=${BRIDGE_ID}`], dir);
    else {
      openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${k}.key`, '-out', `${k}.csr`, '-subj', `/CN=${BRIDGE_ID}`], dir);
      openssl(['x509', '-req', '-in', `${k}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `${k}.pem`, '-days', '1'], dir);
    }
    return { key: fs.readFileSync(path.join(dir, `${k}.key`)), cert: fs.readFileSync(path.join(dir, `${k}.pem`)) };
  };

  const bridge = {
    key: KEY, bridgeId: BRIDGE_ID, linkButton: false,
    resources: fixtures(),
    requests: [], // {method, path, body, key, at}
    streams: new Set(),
    inject: { status429: 0, malformed: false, status503: 0, putError: '' }, // status503/putError apply to PUTs only
    port: 0,
  };
  const byId = (id) => bridge.resources.find((r) => r.id === id);
  const sseWrite = (s) => { for (const res of bridge.streams) res.write(s); };

  const server = https.createServer(makeLeaf(), (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const rec = { method: req.method, path: req.url, body: raw ? (() => { try { return JSON.parse(raw); } catch { return raw; } })() : null, key: req.headers['hue-application-key'] || null, at: Date.now() };
      bridge.requests.push(rec);
      const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method === 'GET' && req.url === '/api/0/config') return json(200, { name: 'Fake Bridge', bridgeid: BRIDGE_ID, modelid: 'BSB002', swversion: '1970000000' });
      if (req.method === 'POST' && req.url === '/api') {
        return json(200, bridge.linkButton ? [{ success: { username: KEY } }] : [{ error: { type: 101, description: 'link button not pressed' } }]);
      }
      if (rec.key !== KEY) return json(403, { errors: [{ description: 'forbidden' }] });
      if (bridge.inject.status429 > 0) { bridge.inject.status429--; return json(429, { errors: [{ description: 'rate' }] }); }
      let m;
      if (req.method === 'GET' && req.url === '/eventstream/clip/v2') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
        res.write(': hi\n\n');
        bridge.streams.add(res);
        res.on('close', () => bridge.streams.delete(res));
        return undefined;
      }
      if (req.method === 'GET' && (m = /^\/clip\/v2\/resource(?:\/([a-z_]+))?(?:\/([\w-]+))?$/.exec(req.url))) {
        if (bridge.inject.malformed) { res.writeHead(200); return res.end('{not json'); }
        const data = bridge.resources.filter((r) => (!m[1] || r.type === m[1]) && (!m[2] || r.id === m[2]));
        if (m[2] && !data.length) return json(404, { errors: [{ description: 'not found' }] });
        return json(200, { errors: [], data });
      }
      if (req.method === 'PUT' && (m = /^\/clip\/v2\/resource\/(light|scene)\/([\w-]+)$/.exec(req.url))) {
        if (bridge.inject.status503 > 0) { bridge.inject.status503--; return json(503, { errors: [{ description: 'busy' }] }); }
        if (bridge.inject.putError) return json(200, { errors: [{ description: bridge.inject.putError }], data: [] });
        const r = byId(m[2]);
        if (!r) return json(404, { errors: [{ description: 'not found' }] });
        if (m[1] === 'light') bridge.update(r.id, rec.body);
        else if (rec.body && rec.body.recall) { // recall: members take the scene's action, the scene turns active (one event each)
          for (const a of r.actions || []) bridge.update(a.target.rid, a.action);
          bridge.update(r.id, { status: { active: 'static' } });
        }
        return json(200, { errors: [], data: [{ rid: r.id, rtype: m[1] }] });
      }
      return json(404, { errors: [{ description: 'unknown' }] });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  bridge.port = server.address().port;
  bridge.host = `127.0.0.1:${bridge.port}`;
  bridge.caPem = fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8');

  // Change a resource AND tell stream listeners (one CLIP v2 'update' container)
  bridge.update = (id, patch) => {
    const r = byId(id);
    deepMerge(r, patch);
    bridge.push([{ id: `ev-${Date.now()}`, creationtime: new Date().toISOString(), type: 'update', data: [{ id, type: r.type, ...patch }] }]);
  };
  bridge.push = (containers) => sseWrite(`id: ${Date.now()}:0\ndata: ${JSON.stringify(containers)}\n\n`);
  bridge.pushRaw = (text) => sseWrite(text);
  bridge.pushOversized = () => sseWrite(`data: ${JSON.stringify([{ type: 'update', data: [{ id: 'x', pad: 'x'.repeat(300 * 1024) }] }])}\n\n`);
  bridge.drop = () => { for (const res of bridge.streams) res.destroy(); bridge.streams.clear(); };
  // change a resource without telling the stream (an event missed during an outage)
  bridge.silentUpdate = (id, patch) => deepMerge(byId(id), patch);
  bridge.rotateCert = () => server.setSecureContext(makeLeaf());
  bridge.puts = () => bridge.requests.filter((r) => r.method === 'PUT');
  bridge.close = async () => {
    bridge.drop();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return bridge;
}

module.exports = { createFakeHue, KEY, BRIDGE_ID };
