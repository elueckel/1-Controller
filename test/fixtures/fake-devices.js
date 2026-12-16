'use strict';
// Loopback fakes for the module tests (a private copy: test/sigenergy-test.js and test/shelly-test.js keep their own).
const net = require('node:net');
const http = require('node:http');
const crypto = require('node:crypto');
const { buildMbapFrame } = require('../../lib/connectors/sigenergy/modbusClient');

// Fake Modbus TCP server. regs[`${unit}:${fc}:${addr}`] = value. `writes` counts every function-code 0x05/0x06/0x0f/0x10 frame that arrives;
// writeLog keeps unit/fc/addr/value of each. 0x06 is answered per f.writeReply: 'echo' (default), 'exception' (0x86 02), 'mismatch', 'silent'. f.onWrite(unit, addr, value) is an optional hook.
function fakeModbus() {
  const f = { mode: 'ok', requests: 0, writes: 0, port: 0, socks: new Set(), regs: {}, frames: [], writeLog: [], writeReply: 'echo', onWrite: null };
  const set = (unit, fc, addr, vals) => vals.forEach((v, i) => { f.regs[`${unit}:${fc}:${addr + i}`] = v; });
  set(247, 3, 30005, [0xffff, 0xfa24]); // -1500 W
  set(247, 3, 30027, [0, 0, 0, 0, 0, 0, 0, 0, 0, 4200]); // alarms, PV at offset 8
  set(247, 3, 30072, [0]);
  set(247, 4, 40029, [0, 0, 2]);
  set(1, 3, 30599, [0, 2000, 875]);
  set(2, 3, 32003, [0, 11000, 0, 0, 0, 3200, 0, 0, 0, 1600, 0].slice(0, 9));
  set(2, 3, 32010, [0, 1600]);
  set(2, 3, 32000, [3]);
  set(2, 4, 42001, [0, 1600]);
  f.set = set;
  const handle = (sock, fr) => {
    f.requests++;
    f.frames.push(fr.toString('hex'));
    const unit = fr[6]; const fc = fr[7];
    if ([0x05, 0x06, 0x0f, 0x10].includes(fc)) {
      f.writes++;
      const wa = fr.length >= 12 ? fr.readUInt16BE(8) : null; const wv = fr.length >= 12 ? fr.readUInt16BE(10) : null;
      f.writeLog.push({ unit, fc, addr: wa, value: wv });
      if (fc !== 0x06) return;
      if (f.onWrite) f.onWrite(unit, wa, wv);
      if (f.writeReply === 'silent') return;
      if (f.writeReply === 'exception') { sock.write(buildMbapFrame(fr.readUInt16BE(0), unit, Buffer.from([0x86, 2]))); return; }
      const echo = Buffer.from([0x06, 0, 0, 0, 0]);
      echo.writeUInt16BE(wa, 1); echo.writeUInt16BE(f.writeReply === 'mismatch' ? (wv ^ 1) : wv, 3);
      sock.write(buildMbapFrame(fr.readUInt16BE(0), unit, echo));
      return;
    }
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
      while (buf.length >= 6 && buf.length >= 6 + buf.readUInt16BE(4)) {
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

// Fake HTTP device: answers every request with { path, method } as JSON and records them.
function fakeHttp() {
  const f = { seen: [], port: 0 };
  f.server = http.createServer((req, res) => {
    f.seen.push({ method: req.method, url: req.url, host: req.headers.host, auth: req.headers.authorization || null });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, method: req.method }));
  });
  f.listen = () => new Promise((r) => f.server.listen(0, '127.0.0.1', () => { f.port = f.server.address().port; r(); }));
  f.close = () => new Promise((r) => { f.server.closeAllConnections(); f.server.close(r); });
  return f;
}

// Fake Shelly, Gen1 (Basic auth on GET) and Gen2 (SHA-256 digest on POST /rpc) in one server (f.gen2 picks what /shelly says).
// Every request is recorded in f.seen; f.writes holds only the write requests (relay/roller GET with a query, Switch.Set/Cover.Open/Close/GoToPosition/Stop/Calibrate).
// Writes change the state like a device would (f.ignoreWrites = N: the next N writes answer OK and are recorded but change nothing); f.moveReads = N makes the next N status reads report "moving" (follow-up poll).
// f.autoOff: every relay reports an auto-off timer (Gen1 /settings, Gen2 Switch.GetConfig); f.cfgFail: Switch.GetConfig answers an error.
function fakeShellyDevice(password = '') {
  const sha = (x) => crypto.createHash('sha256').update(x, 'utf8').digest('hex');
  const HA2 = sha('dummy_method:dummy_uri');
  const f = {
    port: 0, gen2: false, delayMs: 0, active: 0, maxActive: 0, mode: 'relay', model: 'SHSW-25', seen: [], writes: [], auths: 0, moveReads: 0, moving: 0, ignoreWrites: 0, hooks: [], hookCalls: [], maxHooks: 20,
    relays: [{ ison: true }, { ison: false }], meters: [{ power: 5, total: 60000 }, { power: 0, total: 0 }],
    roller: { state: 'stop', power: 2, current_pos: 100, positioning: true },
    sw: [{ output: true, apower: 12.5, aenergy: { total: 3500 } }, { output: false, apower: 0, aenergy: { total: 1000 } }],
    cover: [{ state: 'stopped', current_pos: 25, pos_control: true, apower: 4, aenergy: { total: 2000 } }],
    emeters: [{ power: 100, total: 60000, total_returned: 120000 }, { power: 200, total: 60000, total_returned: 0 }, { power: 300, total: 60000, total_returned: 0, is_valid: false }],
    em: { total_act_power: 450, a_act_power: 100, b_act_power: 200 }, emData: { total_act: 5000, total_act_ret: 2000, a_total_act_energy: 3000, a_total_act_ret_energy: 1000, b_total_act_energy: 2000, b_total_act_ret_energy: 0 }, // phase c is not reported
    inputs: [], temps: {}, authEn: Boolean(password), inMode: 'follow', autoOff: false, cfgFail: false, // inputs: [{type, state}] by id; temps: {100: {tC}}
  };
  const realm = 'shellyplus-test';
  const startMove = () => { f.moving = f.moveReads; };
  const ignored = () => f.ignoreWrites > 0 && f.ignoreWrites-- > 0;
  f.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      f.active++;
      f.maxActive = Math.max(f.maxActive, f.active);
      const out = (code, o, h = {}) => setTimeout(() => { f.active--; res.writeHead(code, { 'Content-Type': 'application/json', ...h }); res.end(typeof o === 'string' ? o : JSON.stringify(o)); }, f.delayMs); // f.delayMs: overlap detection (maxActive)
      const rec = { method: req.method, url: req.url, auth: Boolean(req.headers.authorization) };
      f.seen.push(rec);
      if (rec.auth) f.auths++;
      if (req.method === 'GET') {
        if (req.url === '/shelly') return out(200, f.gen2 ? { gen: 2, model: 'SNSW-102P16EU', id: 'shellyplus2pm-test' } : { type: f.model, mac: 'AA', auth: true });
        const write = /^\/(relay|roller)\//.test(req.url) && req.url.includes('?');
        if (password && req.headers.authorization !== `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`) return out(401, {});
        if (write) {
          f.writes.push(req.url);
          if (ignored()) return out(200, { ok: true });
          let m;
          if ((m = /^\/relay\/(\d)\?turn=(on|off)$/.exec(req.url))) f.relays[Number(m[1])].ison = m[2] === 'on';
          else if ((m = /^\/roller\/0\?go=(open|close|stop|to_pos)(?:&roller_pos=(\d+))?$/.exec(req.url))) {
            if (m[1] === 'stop') f.moving = 0;
            else {
              f.roller.current_pos = m[1] === 'open' ? 100 : m[1] === 'close' ? 0 : Number(m[2]);
              startMove();
            }
          }
          return out(200, { ok: true });
        }
        if (req.url === '/settings') return out(200, { mode: f.mode, relays: [0, 1].map(() => ({ auto_on: 0, auto_off: f.autoOff ? 1 : 0, has_timer: false })), wifi_sta: { ssid: 'HomeNet-SSID' }, login: { username: 'bob-login' } });
        if (req.url === '/status') {
          if (f.bad === '500') return out(500, { x: 1 });
          if (f.bad === 'json') return out(200, '{not json');
          if (f.bad === 'big') return out(200, 'x'.repeat(300 * 1024));
          const moving = f.moving > 0;
          if (moving) f.moving--;
          const rollers = f.mode === 'roller' ? [{ ...f.roller, state: moving ? (f.roller.current_pos === 100 ? 'open' : 'close') : 'stop' }] : [];
          if (f.model.startsWith('SHEM')) return out(200, { total_power: 600, emeters: f.emeters });
          return out(200, { relays: f.relays, meters: f.meters, rollers, model: undefined });
        }
        return out(404, {});
      }
      if (req.url !== '/rpc') return out(404, {});
      const p = JSON.parse(body);
      const a = p.auth;
      const ok = !password || (a && a.realm === realm && a.response === sha(`${sha(`admin:${realm}:${password}`)}:${a.nonce}:${a.nc}:${a.cnonce}:auth:${HA2}`));
      rec.rpc = p.method;
      if (a) f.auths++; // digest credentials sent
      if (!ok) return out(401, {}, { 'WWW-Authenticate': `Digest qop="auth", realm="${realm}", nonce="n1", algorithm=SHA-256` });
      const ans = (result) => out(200, { id: p.id, result });
      if (/^(Switch\.Set|Cover\.(Open|Close|GoToPosition|Stop|Calibrate))$/.test(p.method)) {
        f.writes.push({ method: p.method, params: p.params });
        if (ignored()) return ans({});
        if (p.method === 'Switch.Set') f.sw[p.params.id].output = p.params.on;
        else if (p.method === 'Cover.Open') { f.cover[p.params.id].current_pos = 100; startMove(); } else if (p.method === 'Cover.Close') { f.cover[p.params.id].current_pos = 0; startMove(); } else if (p.method === 'Cover.GoToPosition') { f.cover[p.params.id].current_pos = p.params.pos; startMove(); } else if (p.method === 'Cover.Stop') f.moving = 0;
        return ans({});
      }
      if (p.method.startsWith('Webhook.')) {
        f.hookCalls.push({ method: p.method, params: p.params });
        if (p.method === 'Webhook.List') return ans({ hooks: f.hooks, rev: 1 });
        const i = f.hooks.findIndex((h) => h.id === p.params.id);
        const err = (message) => out(200, { id: p.id, error: { code: -103, message } });
        if (p.method === 'Webhook.Create') {
          if (f.hooks.length >= f.maxHooks) return err('too many webhooks');
          const id = f.hooks.reduce((m, h) => Math.max(m, h.id), 0) + 1;
          f.hooks.push({ id, ...p.params });
          return ans({ id, rev: 1 });
        }
        if (i < 0) return err('no such webhook');
        if (p.method === 'Webhook.Update') f.hooks[i] = { ...p.params }; else if (p.method === 'Webhook.Delete') f.hooks.splice(i, 1); else return err('unknown');
        return ans({ rev: 1 });
      }
      if (p.method === 'Switch.GetStatus') return ans({ id: p.params.id, ...f.sw[p.params.id] });
      if (p.method === 'Cover.GetStatus') {
        const moving = f.moving > 0;
        if (moving) f.moving--;
        const c = f.cover[p.params.id];
        return ans({ id: p.params.id, ...c, ...(moving ? { state: c.current_pos === 100 ? 'opening' : 'closing' } : {}) });
      }
      if (p.method === 'Shelly.GetStatus') {
        const keys = Object.fromEntries([...f.inputs.map((_, i) => [`input:${i}`, {}]), ...Object.keys(f.temps).map((i) => [`temperature:${i}`, {}])]);
        return ans({ ...(f.cover.length && f.coverProfile !== false ? { 'cover:0': {} } : { 'switch:0': {} }), ...keys, sys: {} });
      }
      if (p.method === 'Shelly.GetDeviceInfo') return ans({ id: 'shelly-test', gen: 2, auth_en: f.authEn });
      if (p.method === 'Input.GetConfig') return ans({ id: p.params.id, type: f.inputs[p.params.id].type });
      if (p.method === 'Input.GetStatus') { const i = f.inputs[p.params.id]; return ans({ id: p.params.id, state: i.type === 'button' ? null : i.state }); }
      if (p.method === 'Switch.GetConfig') {
        if (f.cfgFail) return out(200, { id: p.id, error: { code: -1, message: 'fail' } });
        return ans({ id: p.params.id, in_mode: f.inMode, auto_on: false, auto_off: f.autoOff, auto_off_delay: 1 });
      }
      if (p.method === 'Temperature.GetStatus') { const t = f.temps[p.params.id]; return ans({ id: p.params.id, ...(t.tC === null ? { tC: null, errors: ['read'] } : t) }); }
      if (p.method === 'EM.GetStatus') return ans(f.em);
      if (p.method === 'EMData.GetStatus') return ans(f.emData);
      return out(200, { id: p.id, error: { code: 404, message: 'no handler' } });
    });
  });
  f.listen = (port = 0) => new Promise((r) => f.server.listen(port, '127.0.0.1', () => { f.port = f.server.address().port; r(); }));
  f.close = () => new Promise((r) => { f.server.close(r); f.server.closeAllConnections(); });
  return f;
}

module.exports = { fakeModbus, fakeHttp, fakeShellyDevice };
