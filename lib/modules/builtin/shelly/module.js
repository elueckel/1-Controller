'use strict';

// Shelly (Gen1 REST + Gen2 RPC) as a module. Port of lib/connectors/shelly/ShellyClient.js + ShellyConnector polling + mapping.js to module API v1.
// Plain CommonJS, no require: the only I/O is api.http (the host enforces the allowlist and the shelly-rpc guard: reads always,
// writes only while an Arbiter command for that device is in flight, Webhook.* only inside one webhook setup action). SHA-256 comes from the global WebCrypto.
// Writes: switch on/off, shutter open/close/position/stop, only from onCommand; own `advctl-*` webhooks, only from the action `hooks`, exactly the list the
// parent computed. Never calibration, tilt, settings or lock.

module.exports = function start(api) {
  const T = api.testing || {}; // tests only (host constructor option)
  const RETRY_MS = Number.isFinite(T.retryMs) ? T.retryMs : 400;
  const BACKOFF_MS = Number.isFinite(T.backoffMs) ? T.backoffMs : 60000;
  const FOLLOW_MS = Number.isFinite(T.followMs) ? T.followMs : 2000;
  const FOLLOW_MAX_MS = Number.isFinite(T.followMaxMs) ? T.followMaxMs : 90000;
  const VERIFY_MS = Number.isFinite(T.verifyMs) ? T.verifyMs : 500;
  const MAX_BACKOFF_MS = 600000;
  const FAILS_TO_OPEN = 3;
  const MAX_INFLIGHT = 4; // the host's MAX_HTTP_INFLIGHT (lib/modules/host.js): more is refused with ELIMIT
  const KINDS = ['switch', 'em3', 'em3gen1', 'switchgen1', 'rollergen1', 'cover', 'input'];
  const GEN1_STATUS = ['switchgen1', 'rollergen1'];
  const READ_METHODS = new Set(['Shelly.GetDeviceInfo', 'Shelly.GetStatus', 'Switch.GetStatus', 'Cover.GetStatus', 'EM.GetStatus', 'EMData.GetStatus']);
  // inputs and add-on sensors (never Shelly.GetConfig)
  for (const m of ['Input.GetStatus', 'Input.GetConfig', 'Switch.GetConfig', 'Temperature.GetStatus']) READ_METHODS.add(m);
  const WRITE_METHODS = new Set(['Switch.Set', 'Cover.GoToPosition', 'Cover.Open', 'Cover.Close', 'Cover.Stop']);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const unref = (t) => { if (t && typeof t.unref === 'function') t.unref(); return t; };

  // --- mapping (copy of lib/connectors/shelly/mapping.js; parity is tested) ---
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  // Project convention 0 = open .. 1 = closed (as hm shutterLevel); Shelly reports 100 = open.
  const level = (pos) => Math.round((1 - Math.min(100, Math.max(0, pos)) / 100) * 1e6) / 1e6;

  function modeError() { return new Error('device not in roller mode'); }

  // switch: reading = [Switch.GetStatus per channel]; switchgen1: reading = Gen1 /status;
  // rollergen1: Gen1 /status in roller mode; cover: [Cover.GetStatus per channel]; em3*: {aggregate, phases?}
  function itemsFor(device, reading) {
    const room = device.room || 'No room';
    const base = { deviceId: device.id, roomId: null, room };
    const out = [];
    if (device.kind === 'switch') {
      reading.forEach((st, c) => {
        const name = device.channels > 1 ? `${device.name} ${c + 1}` : device.name;
        out.push({ ...base, channelIndex: c, field: 'output', capability: 'switch', name, value: !!st.output });
        if (typeof st.apower === 'number') out.push({ ...base, channelIndex: c, field: 'power', capability: 'power', name: `${name} power`, unit: 'W', value: st.apower });
        if (st.aenergy && typeof st.aenergy.total === 'number') out.push({ ...base, channelIndex: c, field: 'energy', capability: 'energy', name: `${name} energy`, unit: 'kWh', value: st.aenergy.total / 1000 });
      });
    } else if (device.kind === 'switchgen1') {
      const st = obj(reading);
      if (!Array.isArray(st.relays) || !st.relays.length) throw new Error('device not in relay mode');
      if (Array.isArray(st.rollers) && st.rollers.length) throw new Error('device not in relay mode');
      const meters = Array.isArray(st.meters) && st.model !== 'SHSW-1' ? st.meters : []; // ponytail: SHSW-1 fake meter only caught if the caller passes model
      st.relays.slice(0, device.channels || 1).forEach((rl, c) => {
        const name = device.channels > 1 ? `${device.name} ${c + 1}` : device.name;
        out.push({ ...base, channelIndex: c, field: 'output', capability: 'switch', name, value: !!obj(rl).ison });
        const m = obj(meters[c]);
        if (m.is_valid === false) return;
        if (num(m.power)) out.push({ ...base, channelIndex: c, field: 'power', capability: 'power', name: `${name} power`, unit: 'W', value: m.power });
        if (num(m.total)) out.push({ ...base, channelIndex: c, field: 'energy', capability: 'energy', name: `${name} energy`, unit: 'kWh', value: m.total / 60000 });
      });
    } else if (device.kind === 'rollergen1') {
      const st = obj(reading);
      const r = Array.isArray(st.rollers) ? obj(st.rollers[0]) : {};
      if (!Array.isArray(st.rollers) || !st.rollers.length) throw modeError();
      const ok = r.positioning === true && num(r.current_pos);
      out.push({ ...base, channelIndex: 0, field: 'shutterLevel', capability: 'shutter', name: device.name, value: ok ? level(r.current_pos) : null, attrs: {}, available: ok });
      if (num(r.power)) out.push({ ...base, channelIndex: 0, field: 'power', capability: 'power', name: `${device.name} power`, unit: 'W', value: r.power });
    } else if (device.kind === 'cover') {
      (Array.isArray(reading) ? reading : []).forEach((st0, c) => {
        const st = obj(st0);
        const name = device.channels > 1 ? `${device.name} ${c + 1}` : device.name;
        const ok = st.pos_control !== false && num(st.current_pos);
        out.push({ ...base, channelIndex: c, field: 'shutterLevel', capability: 'shutter', name, value: ok ? level(st.current_pos) : null, attrs: {}, available: ok });
        if (num(st.apower)) out.push({ ...base, channelIndex: c, field: 'power', capability: 'power', name: `${name} power`, unit: 'W', value: st.apower });
        if (st.aenergy && num(st.aenergy.total)) out.push({ ...base, channelIndex: c, field: 'energy', capability: 'energy', name: `${name} energy`, unit: 'kWh', value: st.aenergy.total / 1000 });
      });
    } else if (device.kind === 'input') {
      // inputs only (Plus i4): everything comes from extraItems
    } else {
      const a = reading.aggregate;
      // import/export swap is intentional: follows the HmIP grid-connection semantics of the client
      out.push({ ...base, channelIndex: 0, field: 'power', capability: 'power', name: `${device.name} power`, unit: 'W', value: a.powerW });
      out.push({ ...base, channelIndex: 0, field: 'energyImport', capability: 'energy', name: `${device.name} energy import`, unit: 'kWh', value: a.energyOutKWh });
      out.push({ ...base, channelIndex: 0, field: 'energyExport', capability: 'energy', name: `${device.name} energy export`, unit: 'kWh', value: a.energyInKWh });
      // ponytail: phases L1-L3 are read-only items on channels 1-3 (the sums keep channel 0 and their ids); a phase the device does not report is unavailable, not 0
      if (Array.isArray(reading.phases)) {
        reading.phases.slice(0, 3).forEach((ph, i) => {
          const p = obj(ph);
          const L = `L${i + 1}`;
          const item = (field, capability, label, unit, x) => out.push({ ...base, channelIndex: i + 1, field, capability, name: `${device.name} ${label} ${L}`, unit, value: num(x) ? x : null, available: num(x) });
          item('power', 'power', 'power', 'W', p.powerW);
          item('energyImport', 'energy', 'energy import', 'kWh', p.energyOutKWh);
          item('energyExport', 'energy', 'energy export', 'kWh', p.energyInKWh);
        });
      }
    }
    return out;
  }

  // Inputs and add-on sensors of a Gen2+ switch or input device. entry = the settings row shelly.hooks[id] (what the last
  // webhook setup found); extras = { temps: {id: Temperature.GetStatus|null}, inputs: {n: Input.GetStatus|null} }.
  // Names come from our own device row only. Button entities only when the device has its own password (entry.auth).
  function extraItems(device, entry, extras) {
    if (!entry || (device.kind !== 'switch' && device.kind !== 'input')) return [];
    const base = { deviceId: device.id, roomId: null, room: device.room || 'No room' };
    const x = obj(extras);
    const out = [];
    for (const id of Array.isArray(entry.temps) ? entry.temps : []) {
      if (!Number.isInteger(id) || id < 100 || id > 199) continue;
      const st = obj(obj(x.temps)[id]);
      const ok = num(st.tC) && !(Array.isArray(st.errors) && st.errors.length);
      out.push({ ...base, channelIndex: id - 100, field: 'temperature', capability: 'temperature', name: `${device.name} temperature ${id - 99}`, unit: '°C', value: ok ? st.tC : null, available: ok });
    }
    for (const i of Array.isArray(entry.inputs) ? entry.inputs : []) {
      if (!i || !Number.isInteger(i.id) || i.id < 0 || i.id > 3) continue;
      const name = `${device.name} input ${i.id + 1}`;
      if (i.type === 'button' && entry.auth === true) out.push({ ...base, channelIndex: i.id, field: 'keypress', capability: 'button', name, value: null, attrs: { longPress: true } });
      else if (i.type === 'switch') {
        const state = obj(obj(x.inputs)[i.id]).state;
        const ok = typeof state === 'boolean';
        out.push({ ...base, channelIndex: i.id, field: 'input', capability: 'signal', name, value: ok ? state : null, available: ok });
      }
    }
    return out;
  }

  // Uncalibrated shutter present in a reading (for the health message).
  function uncalibrated(device, reading) {
    try { return itemsFor(device, reading).some((i) => i.capability === 'shutter' && i.available === false); } catch { return false; }
  }

  // info = GET /shelly; extra = { settings } (Gen1 GET /settings) or { status } (Gen2 Shelly.GetStatus).
  // Returns whitelisted fields only (settings hold SSID / login / MQTT user: never copied).
  function detect(info, extra) {
    const res = { gen: null, model: '', mode: '', kind: null, channels: 0, supported: false, note: '' };
    try {
      const i = obj(info);
      const x = obj(extra);
      if (num(i.gen) && i.gen >= 2) {
        res.gen = i.gen;
        res.model = String(i.model || i.app || '').slice(0, 40);
        const keys = Object.keys(obj(x.status));
        const count = (p) => keys.filter((k) => new RegExp(`^${p}:\\d+$`).test(k)).length;
        if (count('cover')) Object.assign(res, { mode: 'cover', kind: 'cover', channels: count('cover') });
        else if (count('switch')) Object.assign(res, { mode: 'switch', kind: 'switch', channels: count('switch') });
        else if (keys.includes('em:0')) Object.assign(res, { mode: 'em', kind: 'em3', channels: 1 });
        else if (count('input')) Object.assign(res, { mode: 'input', kind: 'input', channels: Math.min(4, count('input')) });
      } else if (typeof i.type === 'string') {
        res.gen = 1;
        res.model = i.type.slice(0, 40);
        const s = obj(x.settings);
        const mode = typeof s.mode === 'string' ? s.mode : '';
        if (/^SHEM-3/.test(res.model)) Object.assign(res, { mode: 'em', kind: 'em3gen1', channels: 1 });
        else if (/^(SHSW|SHPLG|SHUNI)/.test(res.model)) {
          if (mode === 'roller') Object.assign(res, { mode: 'roller', kind: 'rollergen1', channels: 1 });
          else if (Array.isArray(s.relays) && s.relays.length) Object.assign(res, { mode: 'relay', kind: 'switchgen1', channels: Math.min(4, s.relays.length) });
        }
      }
      res.supported = !!res.kind;
      if (!res.supported) res.note = res.gen ? 'unsupported device' : 'unrecognised answer';
    } catch { res.note = 'unrecognised answer'; }
    return res;
  }

  // True while a shutter reports that it is moving (Gen1 roller state open/close, Gen2 cover opening/closing): drives the follow-up poll.
  function isMoving(device, reading) {
    try {
      if (device.kind === 'rollergen1') return (Array.isArray(obj(reading).rollers) ? reading.rollers : []).some((r) => /^(open|close)$/.test(obj(r).state));
      if (device.kind === 'cover') return (Array.isArray(reading) ? reading : []).some((c) => /^(opening|closing)$/.test(obj(c).state));
    } catch { /* unreadable: not moving */ }
    return false;
  }

  // Pure request builder (the module has its own copy, test/modules-shelly-test.js checks parity).
  // -> { get: path } (Gen1) or { rpc, params } (Gen2), plus `path` for the command log. Writes exactly: switch on/off, shutter open / close / to position.
  // Throws 'capability X not controllable' for anything else. URLs and params are built only from validated integers.
  // Shutter value follows the project convention 0 = open .. 1 = closed; Shelly pos 100 = open.
  function commandFor(device, entity, target) {
    const cap = entity && entity.capability;
    const ch = entity && entity.channelIndex;
    const { value, tilt, stop } = target || {};
    const kind = device && device.kind;
    const no = () => new Error(`capability ${cap} not controllable`);
    if (!Number.isInteger(ch) || ch < 0 || ch > 3) throw new Error('bad channel');
    if (cap === 'switch') {
      if (!(kind === 'switch' || kind === 'switchgen1') || ch >= (device.channels || 1)) throw no();
      if (typeof value !== 'boolean') throw new Error('value must be true or false');
      return kind === 'switch' ? { rpc: 'Switch.Set', params: { id: ch, on: value }, path: 'Switch.Set' } : { get: `/relay/${ch}?turn=${value ? 'on' : 'off'}`, path: '/relay' };
    }
    if (cap === 'shutter') {
      if (!(kind === 'rollergen1' || kind === 'cover') || (kind === 'rollergen1' ? ch !== 0 : ch >= (device.channels || 1))) throw no();
      if (tilt !== undefined) throw new Error('tilt not supported');
      if (stop === true && value === undefined) return kind === 'rollergen1' ? { get: '/roller/0?go=stop', path: '/roller' } : { rpc: 'Cover.Stop', params: { id: ch }, path: 'Cover.Stop' };
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('value must be a number from 0 to 1');
      const pos = Math.round((1 - value) * 100);
      if (kind === 'rollergen1') return { get: value === 0 ? '/roller/0?go=open' : value === 1 ? '/roller/0?go=close' : `/roller/0?go=to_pos&roller_pos=${pos}`, path: '/roller' };
      if (value === 0) return { rpc: 'Cover.Open', params: { id: ch }, path: 'Cover.Open' };
      if (value === 1) return { rpc: 'Cover.Close', params: { id: ch }, path: 'Cover.Close' };
      return { rpc: 'Cover.GoToPosition', params: { id: ch, pos }, path: 'Cover.GoToPosition' };
    }
    throw no();
  }

  // --- module-wide request limit: the queues below are per device, the host's limit is per module ---
  let inFlight = 0;
  const waiting = []; // FIFO; a waiter whose device has a command pending goes first
  // ponytail: a command still waits for one slot (worst case the 5 s timeout of a hanging poll), reserve a slot if that hurts
  async function limited(urgent, fn) {
    if (inFlight < MAX_INFLIGHT) inFlight += 1;
    else await new Promise((go) => waiting.push({ go, urgent }));
    try { return await fn(); } finally {
      if (!waiting.length) inFlight -= 1;
      else waiting.splice(Math.max(0, waiting.findIndex((w) => w.urgent())), 1)[0].go(); // the slot passes on
    }
  }

  // --- client ---
  const sha256 = async (s) => Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(String(s), 'utf8'))).toString('hex');
  const cnonce = () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64');
  let HA2 = null; // SHA256("dummy_method:dummy_uri"): Shelly's fixed digest constant (see ShellyClient.js for why)

  function challengeOf(headers, bodyText) {
    const h = headers && headers['www-authenticate'];
    if (h) {
      const realm = /realm="([^"]+)"/.exec(h);
      const nonce = /nonce="([^"]+)"/.exec(h);
      if (realm && nonce) return { realm: realm[1], nonce: nonce[1] };
    }
    try {
      const b = JSON.parse(bodyText);
      if (b.error && b.error.code === 401 && b.error.message) { const c = JSON.parse(b.error.message); if (c.realm && c.nonce) return { realm: c.realm, nonce: c.nonce }; }
    } catch { /* no usable body */ }
    return null;
  }

  class Client {
    constructor(password) {
      this.password = password || '';
      this.auth = new Map(); // host:port -> { realm, nonce, ha1, cnonce, nc }
      this.queues = new Map(); // host:port -> tail of the per-device FIFO (never two requests at once to one device)
      this.nextId = 1;
    }

    // per device one request at a time. A command (`prio`) jumps ahead of queued polls (commands keep their order), so no poll but the one on the wire delays it.
    enqueue(key, fn, prio = false) {
      let q = this.queues.get(key);
      if (!q) { q = { busy: false, jobs: [] }; this.queues.set(key, q); }
      return new Promise((resolve, reject) => {
        const job = { fn, resolve, reject, prio };
        if (prio) { const i = q.jobs.findIndex((j) => !j.prio); q.jobs.splice(i < 0 ? q.jobs.length : i, 0, job); } else q.jobs.push(job);
        this.pump(q);
      });
    }

    pump(q) {
      if (q.busy) return;
      const job = q.jobs.shift();
      if (!job) return;
      q.busy = true;
      q.prio = job.prio;
      Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => { q.busy = false; this.pump(q); });
    }

    // transport errors (the device was not reached) are retried, content errors (wrong password, RPC error) are not.
    // `key`: a poll gives up its retries as soon as a command is waiting for the same device.
    async withRetry(label, fn, attempts = 3, key = null) {
      for (let i = 0; i < attempts; i++) {
        try { return await fn(); } catch (err) {
          const q = key && this.queues.get(key);
          if (!err.transportError || i === attempts - 1 || (q && q.jobs.some((j) => j.prio))) throw err;
          api.log('warn', `${label}: ${err.message}, attempt ${i + 1}/${attempts}`);
          await sleep(RETRY_MS);
        }
      }
      return undefined;
    }

    async http(dev, method, path, headers, body) {
      const urgent = () => { const q = this.queues.get(`${dev.host}:${dev.port}`); return !!q && (q.prio || q.jobs.some((j) => j.prio)); };
      try {
        return await limited(urgent, () => api.http({ method, host: dev.host, port: dev.port, path, headers, body, timeoutMs: 5000 }));
      } catch (e) {
        const err = new Error(`Shelly ${dev.host}:${dev.port}: ${e.message}`);
        err.transportError = e.code !== 'EDENIED' && !/over 256 KB/.test(String(e.message)); // a refusal by the host or a too big answer is not retried
        throw err;
      }
    }

    rpcCall(dev, method, params, prio = false) {
      const key = `${dev.host}:${dev.port}`;
      return this.enqueue(key, () => this.withRetry(`${method} ${dev.host}`, () => this.rpcOnce(dev, method, params), prio ? 2 : 3, prio ? null : key), prio);
    }

    async post(dev, method, params, entry) {
      const payload = { id: this.nextId++, method, params };
      if (entry) {
        if (!HA2) HA2 = await sha256('dummy_method:dummy_uri');
        const nc = entry.nc;
        entry.nc += 1;
        payload.auth = { realm: entry.realm, username: 'admin', nonce: entry.nonce, cnonce: entry.cnonce, nc, response: await sha256(`${entry.ha1}:${entry.nonce}:${nc}:${entry.cnonce}:auth:${HA2}`), algorithm: 'SHA-256' };
      }
      const res = await this.http(dev, 'POST', '/rpc', { 'content-type': 'application/json' }, JSON.stringify(payload));
      return { status: res.status, headers: res.headers, bodyText: res.body };
    }

    unwrap(dev, res) {
      let b;
      try { b = JSON.parse(res.bodyText); } catch { throw new Error(`Shelly ${dev.host}:${dev.port}: ungueltige Antwort (${res.status})`); }
      if (b.error) throw new Error(`Shelly ${dev.host}:${dev.port}: RPC error ${b.error.code}: ${b.error.message}`);
      return b.result;
    }

    async rpcOnce(dev, method, params) {
      const key = `${dev.host}:${dev.port}`;
      const first = await this.post(dev, method, params, this.auth.get(key));
      if (first.status !== 401) return this.unwrap(dev, first);
      const ch = challengeOf(first.headers, first.bodyText);
      if (!ch) throw new Error(`Shelly ${key}: 401-Antwort ohne verwertbare Digest-Challenge`);
      const entry = { realm: ch.realm, nonce: ch.nonce, ha1: await sha256(`admin:${ch.realm}:${this.password}`), cnonce: cnonce(), nc: 1 };
      this.auth.set(key, entry);
      const second = await this.post(dev, method, params, entry);
      if (second.status === 401) { this.auth.delete(key); throw new Error(`Shelly ${key}: Authentifizierung fehlgeschlagen (Passwort pruefen)`); }
      return this.unwrap(dev, second);
    }

    gen1(dev, path, auth = true, prio = false) {
      const key = `${dev.host}:${dev.port}`;
      return this.enqueue(key, () => this.withRetry(`GET ${path} ${dev.host}`, () => this.gen1Once(dev, path, auth), prio ? 2 : 3, prio ? null : key), prio);
    }

    async gen1Once(dev, path, auth) {
      const key = `${dev.host}:${dev.port}`;
      const headers = auth && this.password ? { authorization: `Basic ${Buffer.from(`admin:${this.password}`).toString('base64')}` } : {};
      const res = await this.http(dev, 'GET', path, headers, null);
      if (res.status === 401) throw new Error(`Shelly ${key}: Authentifizierung fehlgeschlagen (Passwort pruefen)`);
      if (res.status >= 400) throw new Error(`Shelly ${key}: HTTP ${res.status}`);
      try { return JSON.parse(res.body); } catch { throw new Error(`Shelly ${key}: ungueltige Antwort (${res.status})`); }
    }

    rpc(dev, method, params = {}) {
      if (!READ_METHODS.has(method)) return Promise.reject(new Error(`Shelly RPC method ${String(method)} is not an allowed read`));
      return this.rpcCall(dev, method, params);
    }

    rpcWrite(dev, method, params) {
      if (!WRITE_METHODS.has(method)) return Promise.reject(new Error(`Shelly RPC method ${String(method)} is not an allowed write`));
      return this.rpcCall(dev, method, params, true); // writes only come from onCommand: first in line, one retry
    }

    async read(dev) {
      const each = async (method) => { const out = []; for (let c = 0; c < dev.channels; c++) out.push(await this.rpc(dev, method, { id: c })); return out; };
      if (dev.kind === 'switch') return each('Switch.GetStatus');
      if (dev.kind === 'cover') return each('Cover.GetStatus');
      if (dev.kind === 'input') return each('Input.GetStatus');
      if (GEN1_STATUS.includes(dev.kind)) return this.gen1(dev, '/status');
      if (dev.kind === 'em3gen1') {
        const s = await this.gen1(dev, '/status');
        const em = Array.isArray(s.emeters) ? s.emeters : [];
        const ph = [0, 1, 2].map((i) => ({ p: em[i] && em[i].power ? em[i].power : 0, i: (em[i] && em[i].total_returned ? em[i].total_returned : 0) / 60000, o: (em[i] && em[i].total ? em[i].total : 0) / 60000 }));
        // phases: null when missing or is_valid === false; the sum stays on the raw values above
        const pv = (i, v, div) => (em[i] && em[i].is_valid !== false && Number.isFinite(v) ? v / div : null);
        const phases = [0, 1, 2].map((i) => ({ powerW: pv(i, em[i] && em[i].power, 1), energyInKWh: pv(i, em[i] && em[i].total_returned, 60000), energyOutKWh: pv(i, em[i] && em[i].total, 60000) }));
        return { aggregate: { powerW: s.total_power ?? ph.reduce((a, p) => a + p.p, 0), energyInKWh: ph.reduce((a, p) => a + p.i, 0), energyOutKWh: ph.reduce((a, p) => a + p.o, 0) }, phases };
      }
      const [em, d] = await Promise.all([this.rpc(dev, 'EM.GetStatus', { id: 0 }), this.rpc(dev, 'EMData.GetStatus', { id: 0 })]);
      const k = (v) => (Number.isFinite(v) ? v / 1000 : null);
      const phases = ['a', 'b', 'c'].map((x) => ({ powerW: Number.isFinite(em[`${x}_act_power`]) ? em[`${x}_act_power`] : null, energyInKWh: k(d[`${x}_total_act_ret_energy`]), energyOutKWh: k(d[`${x}_total_act_energy`]) }));
      return { aggregate: { powerW: em.total_act_power ?? 0, energyInKWh: (d.total_act_ret ?? 0) / 1000, energyOutKWh: (d.total_act ?? 0) / 1000 }, phases };
    }

    // Add-on sensors and switch inputs found by the last webhook setup (copy of ShellyConnector._readExtras). A failed one is only unavailable.
    async readExtras(dev, reading) {
      const extras = { temps: {}, inputs: {} };
      const entry = dev.hook;
      if (!entry || (dev.kind !== 'switch' && dev.kind !== 'input')) return extras;
      const one = (method, id) => this.rpc(dev, method, { id }).catch(() => null);
      for (const id of entry.temps || []) extras.temps[id] = await one('Temperature.GetStatus', id);
      for (const i of entry.inputs || []) if (i.type === 'switch') extras.inputs[i.id] = (dev.kind === 'input' && reading[i.id]) || await one('Input.GetStatus', i.id);
      return extras;
    }

    // best effort, null on any failure
    async detectDevice(dev) {
      try {
        const info = await this.gen1(dev, '/shelly', false);
        if (info && info.gen >= 2) return detect(info, { status: await this.rpc(dev, 'Shelly.GetStatus') });
        return detect(info, { settings: await this.gen1(dev, '/settings') });
      } catch { return null; }
    }
  }

  // --- state: one entry per device ---
  let list = []; // valid device rows from the settings (with passwords: never logged, never published)
  let pollMs = 10000;
  let timer = null;
  let pruned = false; // a device was deleted or disabled by the module itself: the next complete sync may mark its entities missing
  let lastStatus = ''; // identical status / publish messages are not sent again: the host allows 50 messages per second, and a scene can command many shutters at once
  let lastPub = '';
  const st = new Map(); // id -> { dev, sig, client, cache, moving, health, inflight, follow }
  const fresh = () => ({ status: 'unknown', message: '', failures: 0, nextAt: 0 });
  const clip = (it) => ({ ...it, name: it.name.slice(0, 80), room: it.room.slice(0, 60) });
  const validDev = (d) => d && typeof d === 'object' && typeof d.id === 'string' && typeof d.host === 'string' && Number.isInteger(d.port) && KINDS.includes(d.kind);

  function applySettings() {
    const s = api.settings() || {};
    list = (Array.isArray(s.devices) ? s.devices : []).filter(validDev).map((d) => ({ ...d, channels: Number.isInteger(d.channels) && d.channels >= 1 && d.channels <= 4 ? d.channels : 1, enabled: d.enabled !== false, room: typeof d.room === 'string' ? d.room : '', name: String(d.name || ''), hook: d.hook && typeof d.hook === 'object' && !Array.isArray(d.hook) ? d.hook : null }));
    pollMs = Number.isFinite(s.pollMs) && s.pollMs >= 1000 ? s.pollMs : 10000;
    const ids = new Set(list.map((d) => d.id));
    for (const [id, e] of [...st]) if (!ids.has(id)) { clearTimeout(e.follow); st.delete(id); pruned = true; } // deleted in the parent: this list is the module's own
    const changed = [];
    for (const d of list) {
      const sig = JSON.stringify([d.host, d.port, d.kind, d.channels, d.password, d.name, d.room, d.enabled, d.hook]); // hook: a webhook setup or removal makes the device poll again
      const e = st.get(d.id);
      if (!e) { st.set(d.id, { dev: d, sig, client: null, cache: null, moving: false, health: fresh(), inflight: null, follow: null, seq: {} }); changed.push(d); continue; }
      e.dev = d;
      if (e.sig !== sig) { e.sig = sig; e.health = fresh(); changed.push(d); } // a changed host/password deserves a fresh try, not the old backoff
      if (!d.enabled && e.cache) { e.cache = null; pruned = true; }
    }
    return changed.filter((d) => d.enabled);
  }

  const clientOf = (e) => { if (!e.client || e.client.password !== e.dev.password) e.client = new Client(e.dev.password); return e.client; };

  function report() {
    const items = {};
    const failing = [];
    for (const d of list) {
      const e = st.get(d.id);
      if (!e) continue;
      items[d.id] = { status: e.health.status, message: e.health.message.slice(0, 300), failures: e.health.failures };
      if (d.enabled && ['unreachable', 'auth', 'mismatch'].includes(e.health.status)) failing.push(e.health.status);
    }
    const enabled = list.filter((d) => d.enabled).length;
    const health = !enabled ? 'unconfigured' : !failing.length ? 'ok' : failing.includes('auth') ? 'auth' : failing.includes('unreachable') ? 'unreachable' : 'error';
    const body = { health, message: '', details: { failures: failing.length, configured: list.length > 0, devices: list.length }, table: null, items };
    const j = JSON.stringify(body);
    if (j === lastStatus) return;
    lastStatus = j;
    api.status(body);
  }

  // Never a full sync from an empty cache: a full sync with fewer items than the registry knows marks the rest missing.
  // Full only when every enabled device has a cache (this list is complete); then `pruned` entities go missing, which is wanted.
  function publishAll() {
    const items = [];
    let have = 0;
    const enabled = list.filter((d) => d.enabled);
    for (const d of enabled) { const e = st.get(d.id); if (e && e.cache) { items.push(...e.cache); have += 1; } }
    const complete = have === enabled.length;
    if (!items.length && (!complete || !pruned)) return;
    const j = JSON.stringify([items, complete]);
    if (complete) pruned = false;
    if (j === lastPub) return;
    lastPub = j;
    api.publish(items, { full: complete });
  }

  async function poll(e) {
    const d = e.dev;
    if (!d.enabled) return;
    const h = e.health;
    if (api.now() < h.nextAt) return; // circuit breaker open
    try {
      const client = clientOf(e);
      const reading = await client.read(d);
      const extras = await client.readExtras(d, reading);
      e.cache = [...itemsFor(d, reading), ...extraItems(d, d.hook, extras)].map(clip);
      e.moving = isMoving(d, reading);
      e.health = { status: 'ok', message: uncalibrated(d, reading) ? 'not calibrated, calibrate in the Shelly app' : '', failures: 0, nextAt: 0 };
      if (h.failures) api.log('info', `Shelly ${d.name.slice(0, 40)} reachable again`);
    } catch (err) {
      const failures = h.failures + 1;
      const nextAt = failures >= FAILS_TO_OPEN ? api.now() + Math.min(BACKOFF_MS * 2 ** (failures - FAILS_TO_OPEN), MAX_BACKOFF_MS) : 0;
      const status = /not in (roller|relay) mode|HTTP 404|\(404\)/.test(err.message) ? 'mismatch' : /Authentifizierung/.test(err.message) ? 'auth' : 'unreachable'; // 404: this type has no such call
      e.health = { status, message: err.message, failures, nextAt };
      e.moving = false;
      api.log('warn', `Shelly ${d.name.slice(0, 40)}: ${err.message}`);
      if (e.cache) e.cache = e.cache.map((it) => ({ ...it, available: false }));
      report();
      publishAll();
      return undefined;
    }
    report();
    publishAll();
    return e.cache; // freshly read
  }

  function pollDevice(id) {
    const e = st.get(id);
    if (!e) return Promise.resolve();
    if (!e.inflight) e.inflight = poll(e).catch((err) => api.log('err', `Shelly poll failed: ${err.message}`)).finally(() => { e.inflight = null; });
    return e.inflight;
  }

  // read now: a read already in flight may have started before the change, and the device just talked or was set up, so no back-off
  async function repoll(id) {
    const e = st.get(id);
    if (!e) return;
    await e.inflight;
    e.health.nextAt = 0;
    await pollDevice(id);
  }

  const arm = () => { clearInterval(timer); timer = unref(setInterval(() => { for (const d of list) pollDevice(d.id); }, pollMs)); };

  // ponytail: bounded follow-up poll after a shutter command, this device only: every FOLLOW_MS while it reports moving, at most FOLLOW_MAX_MS, timer unref'd
  function follow(id) {
    const e = st.get(id);
    if (!e) return;
    clearTimeout(e.follow);
    let left = Math.ceil(FOLLOW_MAX_MS / FOLLOW_MS);
    const tick = () => {
      if (!e.moving || left-- <= 0 || st.get(id) !== e) { e.follow = null; return; }
      e.follow = unref(setTimeout(async () => { await pollDevice(id); tick(); }, FOLLOW_MS));
    };
    tick();
  }

  // --- commands (the host only forwards what an Arbiter command sent) ---
  api.onCommand(async (a) => {
    if (!a || (a.capability !== 'switch' && a.capability !== 'shutter')) throw new Error(`capability ${a && a.capability} not controllable`);
    const e = st.get(a.deviceId);
    if (!e || !e.dev.enabled) throw new Error('unknown Shelly device');
    const d = e.dev;
    const target = a.target && typeof a.target === 'object' ? a.target : { value: a.value };
    const cmd = commandFor(d, a, target);
    const client = clientOf(e);
    // a newer command for this output takes over: the older one must not resend over it
    const mine = e.seq[a.channelIndex] = (e.seq[a.channelIndex] || 0) + 1;
    const newest = () => e.seq[a.channelIndex] === mine;
    let timed = true; // Gen1: auto-off/auto-on of this relay, from the /settings read before the write; unknown = timer
    const write = async () => {
      if (cmd.get) { // Gen1: the mode is checked before EVERY write, a relay command must never reach a roller-mode device
        const s = await client.gen1(d, '/settings', true, true);
        const roller = s.mode === 'roller';
        const rl = Array.isArray(s.relays) ? s.relays[a.channelIndex] : null;
        timed = !(rl && rl.auto_on === 0 && rl.auto_off === 0 && rl.has_timer !== true);
        if (d.kind === 'switchgen1' && roller) throw new Error('device is in roller mode');
        if (d.kind === 'rollergen1' && !roller) throw new Error('device is not in roller mode');
        await client.gen1(d, cmd.get, true, true);
      } else await client.rpcWrite(d, cmd.rpc, cmd.params);
    };
    // re-read now: otherwise the echo arrives with the next poll, after the echo window, and looks like a manual change
    const reread = async () => {
      if (e.inflight) await e.inflight;
      return pollDevice(d.id);
    };
    // true/false: the output does / does not show the target; null: unknown (nothing read)
    const same = (items) => {
      const it = (items || []).find((i) => i.capability === 'switch' && i.channelIndex === a.channelIndex);
      return it ? it.value === target.value : null;
    };
    const autoTimer = async () => {
      if (cmd.get) return timed;
      try { const c = await client.rpc(d, 'Switch.GetConfig', { id: a.channelIndex }); return !(c && c.auto_on === false && c.auto_off === false); } catch { return true; }
    };
    await write();
    const items = await reread();
    // ponytail: switches only, one resend; a button press at the device inside this short window gets overridden
    // ponytail: an impulse relay (gate/garage, auto-off/auto-on) has already fallen back at the read-back; a resend would be a second pulse. A failed or unclear config read counts as a timer.
    if (a.capability === 'switch' && same(items) === false && newest() && !(await autoTimer())) {
      api.log('warn', `Shelly ${d.name.slice(0, 40)}: output did not change, sending again`);
      await sleep(VERIFY_MS);
      if (!newest()) return { path: cmd.path };
      await write();
      if (same(await reread()) === false && newest()) throw new Error(`output still ${target.value ? 'off' : 'on'} after 2 writes`);
    }
    if (a.capability === 'shutter') follow(d.id);
    return { path: cmd.path };
  });

  // --- "Test" button: one-shot host allowance (the host adds {host, port} for this action only), the password goes to that host only ---
  api.onAction('test', async (a) => {
    if (!a || typeof a.host !== 'string' || !Number.isInteger(a.port) || !KINDS.includes(a.kind) || (a.password !== undefined && typeof a.password !== 'string')) throw new Error('bad test request');
    const client = new Client(a.password || '');
    const dev = { host: a.host, port: a.port };
    let res;
    try {
      if (GEN1_STATUS.includes(a.kind) || a.kind === 'em3gen1') await client.gen1(dev, '/status');
      else await client.rpc(dev, a.kind === 'cover' ? 'Cover.GetStatus' : a.kind === 'em3' ? 'EM.GetStatus' : a.kind === 'input' ? 'Input.GetStatus' : 'Switch.GetStatus', { id: 0 });
      res = { status: 'green', message: 'Erreichbar und konfiguriert.' };
    } catch (err) {
      res = { status: err.transportError ? 'red' : 'yellow', message: err.message };
    }
    return { ...res, detected: await client.detectDevice(dev) };
  });

  // --- webhooks: only inside the host's window for this device (opened by the parent for one click) ---
  const entryOf = (a) => { const e = a && st.get(a.deviceId); if (!e) throw new Error('unknown Shelly device'); return e; };

  // read-only (copy of ShellyConnector._probe). GetDeviceInfo must be asked: the host takes `auth_en` from that answer.
  api.onAction('hookProbe', async (a) => {
    const e = entryOf(a);
    const d = e.dev;
    const client = clientOf(e);
    await client.rpc(d, 'Shelly.GetDeviceInfo');
    const status = await client.rpc(d, 'Shelly.GetStatus');
    const ids = (prefix, lo, hi) => Object.keys(status || {}).map((k) => new RegExp(`^${prefix}:(\\d+)$`).exec(k)).filter(Boolean).map((m) => Number(m[1])).filter((n) => n >= lo && n <= hi).sort((x, y) => x - y);
    const inputs = [];
    for (const n of ids('input', 0, 3)) {
      const cfg = await client.rpc(d, 'Input.GetConfig', { id: n });
      const type = cfg && (cfg.type === 'button' || cfg.type === 'switch') ? cfg.type : 'other';
      let mode = null;
      if (d.kind === 'switch' && n < d.channels) {
        const sw = await client.rpc(d, 'Switch.GetConfig', { id: n }).catch(() => null); // hint only
        if (sw && /^[a-z_]{1,20}$/.test(sw.in_mode)) mode = sw.in_mode;
      }
      inputs.push({ id: n, type, mode });
    }
    return { inputs, temps: ids('temperature', 100, 199) };
  });

  // make the device's own (advctl-*) webhooks equal to `want` (copy of ShellyConnector._apply; [] removes them).
  // rpcCall without an allowlist here: the host's shelly-rpc guard is the boundary (exactly `want`, only listed own ids).
  api.onAction('hooks', async (a) => {
    const e = entryOf(a);
    const d = e.dev;
    const client = clientOf(e);
    const want = Array.isArray(a.want) ? a.want : [];
    const own = (h) => String(h.name).startsWith('advctl-');
    const matches = (h, w) => h.cid === w.cid && h.enable === true && h.event === w.event && Array.isArray(h.urls) && h.urls.length === 1 && h.urls[0] === w.urls[0];
    const list = async () => {
      const res = await client.rpcCall(d, 'Webhook.List', {});
      if (!res || !Array.isArray(res.hooks)) throw new Error('unexpected Webhook.List answer');
      return res;
    };
    const first = await list();
    const spare = first.hooks.filter(own);
    if (want.length && (first.foreign || 0) + want.length > 20) return { full: true }; // Gen2+ limit per device, before any write
    const todo = [];
    for (const w of want) {
      const i = spare.findIndex((h) => h.name === w.name);
      if (i < 0) { todo.push(['Webhook.Create', w]); continue; }
      const [h] = spare.splice(i, 1);
      if (!matches(h, w)) todo.push(['Webhook.Update', { id: h.id, ...w }]);
    }
    for (const h of spare) await client.rpcCall(d, 'Webhook.Delete', { id: h.id }); // surplus first: room for the creates
    for (const [method, params] of todo) await client.rpcCall(d, method, params);
    const after = (await list()).hooks.filter(own);
    if (after.length !== want.length || !want.every((w) => after.some((h) => h.name === w.name && matches(h, w)))) throw new Error('the device did not keep the webhooks');
    return { ok: true };
  });

  // a device's webhook hint: read it now
  api.onAction('poll', async (a) => { await repoll(entryOf(a).dev.id); return null; });

  api.onSettings(async () => {
    const changed = applySettings();
    arm();
    report();
    publishAll(); // deleted devices go missing here, from the module's own list
    await Promise.race([Promise.all(changed.map((d) => repoll(d.id))), sleep(8000)]);
  });

  applySettings();
  arm();
  report();
  for (const d of list) pollDevice(d.id);
};
