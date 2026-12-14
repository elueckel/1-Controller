'use strict';

// Shelly (Gen1 REST + Gen2 RPC) as a module. Port of lib/connectors/shelly/ShellyClient.js + ShellyConnector polling + mapping.js to module API v1.
// Plain CommonJS, no require: the only I/O is api.http (the host enforces the allowlist and the shelly-rpc guard: reads always,
// writes only while an Arbiter command for that device is in flight). SHA-256 comes from the global WebCrypto.
// Writes: switch on/off, shutter open/close/position/stop, only from onCommand. Never calibration, tilt, settings or lock.

module.exports = function start(api) {
  const T = api.testing || {}; // tests only (host constructor option)
  const RETRY_MS = Number.isFinite(T.retryMs) ? T.retryMs : 400;
  const BACKOFF_MS = Number.isFinite(T.backoffMs) ? T.backoffMs : 60000;
  const FOLLOW_MS = Number.isFinite(T.followMs) ? T.followMs : 2000;
  const FOLLOW_MAX_MS = Number.isFinite(T.followMaxMs) ? T.followMaxMs : 90000;
  const VERIFY_MS = Number.isFinite(T.verifyMs) ? T.verifyMs : 500;
  const MAX_BACKOFF_MS = 600000;
  const FAILS_TO_OPEN = 3;
  const KINDS = ['switch', 'em3', 'em3gen1', 'switchgen1', 'rollergen1', 'cover'];
  const GEN1_STATUS = ['switchgen1', 'rollergen1'];
  const READ_METHODS = new Set(['Shelly.GetDeviceInfo', 'Shelly.GetStatus', 'Switch.GetStatus', 'Cover.GetStatus', 'EM.GetStatus', 'EMData.GetStatus']);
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
  // rollergen1: Gen1 /status in roller mode; cover: [Cover.GetStatus per channel]; em3*: {aggregate}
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
    } else {
      const a = reading.aggregate;
      // import/export swap is intentional: follows the HmIP grid-connection semantics of the client
      out.push({ ...base, channelIndex: 0, field: 'power', capability: 'power', name: `${device.name} power`, unit: 'W', value: a.powerW });
      out.push({ ...base, channelIndex: 0, field: 'energyImport', capability: 'energy', name: `${device.name} energy import`, unit: 'kWh', value: a.energyOutKWh });
      out.push({ ...base, channelIndex: 0, field: 'energyExport', capability: 'energy', name: `${device.name} energy export`, unit: 'kWh', value: a.energyInKWh });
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

    // per device one request at a time. A command (`prio`) jumps ahead of queued polls, so it waits at most for the request on the wire.
    enqueue(key, fn, prio = false) {
      let q = this.queues.get(key);
      if (!q) { q = { busy: false, jobs: [] }; this.queues.set(key, q); }
      return new Promise((resolve, reject) => {
        const job = { fn, resolve, reject, prio };
        if (prio) q.jobs.unshift(job); else q.jobs.push(job);
        this.pump(q);
      });
    }

    pump(q) {
      if (q.busy) return;
      const job = q.jobs.shift();
      if (!job) return;
      q.busy = true;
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
      try {
        return await api.http({ method, host: dev.host, port: dev.port, path, headers, body, timeoutMs: 5000 });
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
      if (GEN1_STATUS.includes(dev.kind)) return this.gen1(dev, '/status');
      if (dev.kind === 'em3gen1') {
        const s = await this.gen1(dev, '/status');
        const em = Array.isArray(s.emeters) ? s.emeters : [];
        const ph = [0, 1, 2].map((i) => ({ p: em[i] && em[i].power ? em[i].power : 0, i: (em[i] && em[i].total_returned ? em[i].total_returned : 0) / 60000, o: (em[i] && em[i].total ? em[i].total : 0) / 60000 }));
        return { aggregate: { powerW: s.total_power ?? ph.reduce((a, p) => a + p.p, 0), energyInKWh: ph.reduce((a, p) => a + p.i, 0), energyOutKWh: ph.reduce((a, p) => a + p.o, 0) } };
      }
      const [em, d] = await Promise.all([this.rpc(dev, 'EM.GetStatus', { id: 0 }), this.rpc(dev, 'EMData.GetStatus', { id: 0 })]);
      return { aggregate: { powerW: em.total_act_power ?? 0, energyInKWh: (d.total_act_ret ?? 0) / 1000, energyOutKWh: (d.total_act ?? 0) / 1000 } };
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
    list = (Array.isArray(s.devices) ? s.devices : []).filter(validDev).map((d) => ({ ...d, channels: Number.isInteger(d.channels) && d.channels >= 1 && d.channels <= 4 ? d.channels : 1, enabled: d.enabled !== false, room: typeof d.room === 'string' ? d.room : '', name: String(d.name || '') }));
    pollMs = Number.isFinite(s.pollMs) && s.pollMs >= 1000 ? s.pollMs : 10000;
    const ids = new Set(list.map((d) => d.id));
    for (const [id, e] of [...st]) if (!ids.has(id)) { clearTimeout(e.follow); st.delete(id); pruned = true; } // deleted in the parent: this list is the module's own
    const changed = [];
    for (const d of list) {
      const sig = JSON.stringify([d.host, d.port, d.kind, d.channels, d.password, d.name, d.room, d.enabled]);
      const e = st.get(d.id);
      if (!e) { st.set(d.id, { dev: d, sig, client: null, cache: null, moving: false, health: fresh(), inflight: null, follow: null }); changed.push(d); continue; }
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
      const reading = await clientOf(e).read(d);
      e.cache = itemsFor(d, reading).map(clip);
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
    const write = async () => {
      if (cmd.get) { // Gen1: the mode is checked before EVERY write, a relay command must never reach a roller-mode device
        const roller = (await client.gen1(d, '/settings', true, true)).mode === 'roller';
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
    await write();
    const items = await reread();
    // ponytail: switches only, one resend; a button press at the device inside this short window gets overridden
    if (a.capability === 'switch' && same(items) === false) {
      api.log('warn', `Shelly ${d.name.slice(0, 40)}: output did not change, sending again`);
      await sleep(VERIFY_MS);
      await write();
      if (same(await reread()) === false) throw new Error(`output still ${target.value ? 'off' : 'on'} after 2 writes`);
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
      else await client.rpc(dev, a.kind === 'cover' ? 'Cover.GetStatus' : a.kind === 'em3' ? 'EM.GetStatus' : 'Switch.GetStatus', { id: 0 });
      res = { status: 'green', message: 'Erreichbar und konfiguriert.' };
    } catch (err) {
      res = { status: err.transportError ? 'red' : 'yellow', message: err.message };
    }
    return { ...res, detected: await client.detectDevice(dev) };
  });

  api.onSettings(async () => {
    const changed = applySettings();
    arm();
    report();
    publishAll(); // deleted devices go missing here, from the module's own list
    await Promise.race([Promise.all(changed.map((d) => pollDevice(d.id))), sleep(8000)]);
  });

  applySettings();
  arm();
  report();
  for (const d of list) pollDevice(d.id);
};
