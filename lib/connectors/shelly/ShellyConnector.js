'use strict';

const crypto = require('node:crypto');
const net = require('node:net');
const ShellyClient = require('./ShellyClient');
const { getSetting, setSetting } = require('../../core/db');
const { privateIPv4 } = require('../../core/tls');
const { selfPeer } = require('../../web/admin');
const { itemsFor, extraItems, BUTTON_EVENTS, detect, uncalibrated, commandFor, isMoving } = require('./mapping');
const WRITES = require('../../modules/builtin/shelly/manifest.json').writes; // the same capabilities the module may write (router check)

const KINDS = ['switch', 'em3', 'em3gen1', 'switchgen1', 'rollergen1', 'cover', 'input'];
const HOOK_KINDS = ['switch', 'input']; // Gen2+ kinds with webhooks, inputs and add-on sensors
const PRESS_DEBOUNCE_MS = 300;
const PRESS_PER_MIN = 30; // button presses per device
const GEN1_STATUS = ['switchgen1', 'rollergen1'];
const hostPort = (h) => { const m = /^(.+?)(?::(\d+))?$/.exec(h); return { host: m[1], port: Number(m[2]) || 80 }; };
const MAX_BACKOFF_MS = 600000;
const FAILS_TO_OPEN = 3;
const HOOK_ROW = 'shelly.hooks'; // {deviceId: {token, hub, at, error, auth, inputs:[{id,type,mode}], temps:[id]}}; the full URL is never stored. 'token' is redacted in backups.
const HOOK_PREFIX = ShellyClient.HOOK_PREFIX; // only webhooks with this name prefix are ever changed or deleted
const MAX_HOOKS = 20; // Gen2+ limit per device
const fail = (message, code, status) => Object.assign(new Error(message), { code, status });
const hookMatches = (h, w) => h.cid === w.cid && h.enable === true && h.event === w.event && Array.isArray(h.urls) && h.urls.length === 1 && h.urls[0] === w.urls[0];

// What a module's hookProbe says, reduced to the shapes _probe returns. `auth` is deliberately not read from it.
function cleanProbe(res) {
  const inputs = [];
  for (const i of res && Array.isArray(res.inputs) ? res.inputs : []) {
    if (!i || !Number.isInteger(i.id) || i.id < 0 || i.id > 3 || inputs.some((x) => x.id === i.id)) continue;
    inputs.push({ id: i.id, type: i.type === 'button' || i.type === 'switch' ? i.type : 'other', mode: typeof i.mode === 'string' && /^[a-z_]{1,20}$/.test(i.mode) ? i.mode : null });
  }
  const temps = [...new Set((res && Array.isArray(res.temps) ? res.temps : []).filter((n) => Number.isInteger(n) && n >= 100 && n <= 199))].sort((a, b) => a - b);
  return { inputs, temps };
}

class ShellyConnector {
  constructor({ db, publish, log = () => {}, now = Date.now, pollMs = Number(process.env.SHELLY_POLL_MS) || 10000, backoffMs = 60000, followMs = 2000, followMaxMs = 90000, verifyMs = 500, hookGapMs = 2000, makeClient = (pw) => new ShellyClient({ password: pw, log }), onButton = () => {} }) {
    Object.assign(this, { db, publish, log, now, pollMs, backoffMs, followMs, followMaxMs, verifyMs, hookGapMs, makeClient, onButton });
    // webhooks (opt-in per device): a hit asks for a poll and carries no state; the one exception is a button press (it cannot be read back)
    this.presses = new Map();   // id -> [{at, key}] accepted button presses of the last minute
    this.dropped = new Map();   // id -> button hits not passed on (rate limit, unknown input, no device password)
    this.dropLogAt = new Map();
    this.hitAt = new Map();     // id -> ms of the last accepted hit
    this.refused = new Map();   // id -> hits with a known token from a wrong address
    this.hookPollAt = new Map(); // id -> wall-clock ms of the last hook poll (debounce)
    this.hookTimers = new Map(); // id -> trailing timer
    this.id = 'shelly';
    this.writes = [...WRITES]; // router check (createRouter): no other capability reaches send()
    // Optional delegate (lib/modules/host.js remote()): when set, the bundled Shelly module does the I/O in a sandboxed child.
    // null = this in-process code (the default). Switched hot by PUT /api/v1/modules/builtin; the connector id (entity ids) stays.
    this.remote = null;
    this.started = false;
    this.moving = new Map();  // id -> the last reading showed a moving shutter
    this.follow = new Map();  // id -> follow-up timer
    this.timer = null;
    this.clients = new Map();  // id -> {pw, client}
    this.cache = new Map();    // id -> items (last good read)
    this.readAt = new Map(); // device id -> ms of the last successful read
    this.health = new Map();   // id -> {status, message, failures, nextAt}
    this.inflight = new Map(); // id -> Promise
    this.cmdSeq = new Map();   // `id|channel` -> number of the latest command
    this.gen = 0;              // bumped by start() and stop(): a poll of an older generation does not write anything
  }

  // --- store ------------------------------------------------------------------

  _row(r) {
    const h = this.remote ? (this.remote.running() ? this.remote.health(r.id) : { status: 'unreachable', message: 'module not running', failures: 0 }) : this.health.get(r.id);
    return {
      id: r.id, name: r.name, host: r.host, kind: r.kind, channels: r.channels, enabled: r.enabled === 1, room: r.room,
      hasPassword: r.password !== '',
      hook: this._hookView(r.id), // never the token
      health: h ? { status: h.status, message: h.message, failures: h.failures } : { status: 'unknown', message: '', failures: 0 },
    };
  }

  list() { return this.db.prepare('SELECT * FROM shelly_devices ORDER BY created_at, id').all().map((r) => this._row(r)); }

  get(id) {
    const r = this.db.prepare('SELECT * FROM shelly_devices WHERE id = ?').get(id);
    return r ? this._row(r) : null;
  }

  _raw(id) { return this.db.prepare('SELECT * FROM shelly_devices WHERE id = ?').get(id); }

  save(d) {
    if (!KINDS.includes(d.kind)) throw new Error('kind must be one of ' + KINDS.join(', '));
    const cur = this._raw(d.id);
    if (cur && cur.password && d.host !== cur.host && !d.password && !d.clearPassword) throw new Error('enter the password again when changing the host');
    // blank password on update = unchanged; clearPassword empties it
    const password = d.clearPassword ? '' : (typeof d.password === 'string' && d.password !== '' ? d.password : (cur ? cur.password : ''));
    const ts = this.now();
    const v = [d.name, d.host, d.kind, d.channels || 1, password, d.enabled === false ? 0 : 1, d.room || ''];
    if (cur) {
      this.db.prepare('UPDATE shelly_devices SET name=?, host=?, kind=?, channels=?, password=?, enabled=?, room=?, updated_at=? WHERE id=?').run(...v, ts, d.id);
    } else {
      this.db.prepare('INSERT INTO shelly_devices (name, host, kind, channels, password, enabled, room, created_at, updated_at, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(...v, ts, ts, d.id);
    }
    this.health.delete(d.id); // a changed host/password deserves a fresh try, not the old backoff
    const hook = this._hooks()[d.id];
    if (cur && cur.host !== d.host && hook) this._setHook(d.id, { ...hook, at: null, error: '', auth: false }); // another address: the webhooks have to be set up again (no button trust for an unchecked device)
    if (this.remote) Promise.resolve(this.remote.reconfigure()).catch(() => {}); // the module re-reads the list and polls what changed
    else if (this.timer) this.pollDevice(d.id);
    return this.get(d.id);
  }

  delete(id) {
    const r = this._raw(id);
    const hook = this._hooks()[id];
    this.db.prepare('DELETE FROM shelly_devices WHERE id = ?').run(id);
    this.cache.delete(id);
    this.health.delete(id);
    this.clients.delete(id);
    clearTimeout(this.follow.get(id));
    this.follow.delete(id);
    clearTimeout(this.hookTimers.get(id));
    for (const m of [this.hookTimers, this.hitAt, this.refused, this.hookPollAt, this.presses, this.dropped, this.dropLogAt]) m.delete(id);
    if (hook) {
      // ponytail: in module mode the device's own webhooks stay (the row and with it the module's allowlist entry are gone; their hits carry
      // an unknown token and are ignored). A one-shot `allowHosts` removal if leftovers matter.
      // best effort: the device may be gone; its leftover webhooks then only get an unused 'OK' from the admin port
      if (r && !this.remote) this._deleteOwnHooks(this.makeClient(r.password), r.host).catch((err) => this.log(`Shelly ${r.name}: webhooks not removed: ${String(err.message).split(hook.token || '\n').join('***')}`, 'warn'));
      this._setHook(id, null);
    }
    // Module mode: this cache is EMPTY, so a full sync from it would mark every Shelly entity missing. The module prunes its own list and syncs it.
    if (this.remote) { Promise.resolve(this.remote.reconfigure()).catch(() => {}); return; }
    this._publish();
  }

  // What the bundled module gets as its settings (host:port split for its allowlist; passwords go only to the module). SHELLY_POLL_MS is read here: the child has no env.
  moduleSettings() {
    const hooks = this._hooks(); // of it only what the module reads by: never the token or the hub
    const hookOf = (id) => { const e = hooks[id]; return e ? { auth: e.auth === true, inputs: e.inputs || [], temps: e.temps || [] } : null; };
    const devices = this.db.prepare('SELECT * FROM shelly_devices ORDER BY created_at, id').all()
      .map((r) => ({ id: r.id, name: r.name, kind: r.kind, channels: r.channels, enabled: r.enabled === 1, room: r.room, password: r.password, hook: hookOf(r.id), ...hostPort(r.host) }));
    return { devices, pollMs: this.pollMs };
  }

  // --- webhooks (poll hints and button presses) -------------------------------
  // The device calls GET /hook/shelly/<token> on the admin port when an output or switch input changes; that only triggers a read of this device.
  // GET /hook/shelly/<token>/b/<input>/<push|long> is a button press: it is believed (and therefore never unlocks, lib/rules/runtime.js).

  _hooks() { return getSetting(this.db, HOOK_ROW, {}) || {}; }

  _setHook(id, entry) {
    const all = this._hooks();
    if (entry === null) delete all[id];
    else if (this._raw(id)) all[id] = entry; // not for a device deleted while it was being set up
    setSetting(this.db, HOOK_ROW, all);
  }

  _hookView(id) {
    const e = this._hooks()[id];
    const on = Boolean(e && e.token && e.at);
    return {
      on, hub: e ? e.hub : '', error: e ? e.error : '', needsSetup: Boolean(e && !e.error && !on), lastHitAt: this.hitAt.get(id) ?? null, refused: this.refused.get(id) || 0,
      auth: e && e.auth !== undefined ? e.auth : null, inputs: (e && e.inputs) || [], temps: ((e && e.temps) || []).length, dropped: this.dropped.get(id) || 0,
    };
  }

  _hookDevice(id) {
    const r = this._raw(id);
    if (!r) throw fail('unknown Shelly device', 'shelly.hookUnknown', 404);
    return r;
  }

  async _listHooks(client, host) {
    const res = await client.rpcHook(host, 'Webhook.List', {});
    if (!res || !Array.isArray(res.hooks)) throw new Error('unexpected Webhook.List answer');
    return res.hooks.filter((h) => h && typeof h === 'object');
  }

  async _deleteOwnHooks(client, host) {
    for (const h of await this._listHooks(client, host)) if (String(h.name).startsWith(HOOK_PREFIX)) await client.rpcHook(host, 'Webhook.Delete', { id: h.id });
  }

  // Read-only look at the device: own password on?, inputs (type, and the relay mode for the hint) and add-on sensors.
  async _probe(client, r) {
    const info = await client.rpc(r.host, 'Shelly.GetDeviceInfo');
    const status = await client.rpc(r.host, 'Shelly.GetStatus');
    const ids = (prefix, lo, hi) => Object.keys(status || {}).map((k) => new RegExp(`^${prefix}:(\\d+)$`).exec(k)).filter(Boolean).map((m) => Number(m[1])).filter((n) => n >= lo && n <= hi).sort((a, b) => a - b);
    const inputs = [];
    for (const n of ids('input', 0, 3)) {
      const cfg = await client.rpc(r.host, 'Input.GetConfig', { id: n });
      const type = cfg && (cfg.type === 'button' || cfg.type === 'switch') ? cfg.type : 'other';
      let mode = null;
      if (r.kind === 'switch' && n < r.channels) {
        const sw = await client.rpc(r.host, 'Switch.GetConfig', { id: n }).catch(() => null); // hint only
        if (sw && /^[a-z_]{1,20}$/.test(sw.in_mode)) mode = sw.in_mode;
      }
      inputs.push({ id: n, type, mode });
    }
    return { auth: Boolean(info && info.auth_en === true), inputs, temps: ids('temperature', 100, 199) };
  }

  // the webhooks this device should have (name, cid, event, URL): the same list in both modes
  _want(r, entry, url) {
    const want = [];
    const hook = (cid, event, name, to = url) => want.push({ cid, enable: true, event, urls: [to], name: `${HOOK_PREFIX}${name}` });
    if (r.kind === 'switch') for (let cid = 0; cid < r.channels; cid++) for (const s of ['on', 'off']) hook(cid, `switch.${s}`, `${cid}-${s}`);
    for (const i of entry.inputs) {
      if (i.type === 'button' && entry.auth) { // ponytail: auth_en is only re-checked on the next setup
        hook(i.id, 'input.button_push', `i${i.id}-push`, `${url}/b/${i.id}/push`);
        hook(i.id, 'input.button_longpush', `i${i.id}-long`, `${url}/b/${i.id}/long`);
      } else if (i.type === 'switch') for (const s of ['on', 'off']) hook(i.id, `input.toggle_${s}`, `i${i.id}-${s}`);
    }
    return want;
  }

  // make the device's own webhooks equal to `want` (module.js has a copy for module mode)
  async _apply(client, r, want) {
    const own = (h) => String(h.name).startsWith(HOOK_PREFIX);
    const list = await this._listHooks(client, r.host);
    const spare = list.filter(own);
    if (list.length - spare.length + want.length > MAX_HOOKS) throw fail('the device has no room for more webhooks', 'shelly.hookFull', 409);
    const todo = [];
    for (const w of want) {
      const i = spare.findIndex((h) => h.name === w.name);
      if (i < 0) { todo.push(['Webhook.Create', w]); continue; }
      const [h] = spare.splice(i, 1);
      if (!hookMatches(h, w)) todo.push(['Webhook.Update', { id: h.id, ...w }]);
    }
    for (const h of spare) await client.rpcHook(r.host, 'Webhook.Delete', { id: h.id }); // surplus first: room for the creates
    for (const [method, params] of todo) await client.rpcHook(r.host, method, params);
    const after = (await this._listHooks(client, r.host)).filter(own);
    if (after.length !== want.length || !want.every((w) => after.some((h) => h.name === w.name && hookMatches(h, w)))) throw new Error('the device did not keep the webhooks');
  }

  // module mode: the module does the I/O inside the host's webhook window; what it returns is untrusted
  async _remoteProbe(remote, r) {
    const win = { deviceId: r.id, want: null }; // read-only window: the host notes `auth_en` from the device's own answer
    const res = await remote.action('hookProbe', { deviceId: r.id }, { hookWindow: win });
    return { ...cleanProbe(res), auth: win.authEn === true };
  }

  async _remoteApply(remote, r, want) {
    const res = await remote.action('hooks', { deviceId: r.id, want }, { hookWindow: { deviceId: r.id, want } });
    if (res && res.full === true) throw fail('the device has no room for more webhooks', 'shelly.hookFull', 409);
    if (!res || res.ok !== true) throw new Error('the device did not keep the webhooks');
  }

  // read now (new or removed entities show at once)
  async _repoll(id) {
    if (this.remote) return this.remote.reconfigure(); // the module gets the new hook entry and polls what changed
    await this.inflight.get(id);
    const h = this.health.get(id);
    if (h) h.nextAt = 0;
    await this.pollDevice(id);
  }

  // hub = 'ip:port' of the admin port (chosen by the route, never free input). Idempotent: a second run writes nothing.
  async hookSetup(id, hub) {
    const r = this._hookDevice(id);
    if (!HOOK_KINDS.includes(r.kind)) throw fail('webhooks need a Gen2+ switch or input device', 'shelly.hookKind', 400);
    const cur = this._hooks()[id];
    const fresh = () => crypto.randomBytes(16).toString('hex');
    let token = (cur && cur.token) || fresh();
    let entry = { token, hub, at: cur ? cur.at : null, error: '', auth: Boolean(cur && cur.auth), inputs: (cur && cur.inputs) || [], temps: (cur && cur.temps) || [] };
    this._setHook(id, entry); // first: a hit that arrives during setup is already known, and removal still works after a failure
    const remote = this.remote; // one side for the whole setup, also if the module is switched off meanwhile
    const client = remote ? null : this._client(r);
    try {
      entry = { ...entry, ...(remote ? await this._remoteProbe(remote, r) : await this._probe(client, r)) };
      // without a device password anyone on the LAN could read the token (Webhook.List): it must not become a trusted one
      if (entry.auth && cur && cur.auth !== true) entry.token = token = fresh();
      this._setHook(id, entry); // at once: a device whose password was switched off loses its button trust before any write
      const want = this._want(r, entry, `http://${hub}/hook/shelly/${token}`);
      if (remote) await this._remoteApply(remote, r, want); else await this._apply(client, r, want);
      this._setHook(id, { ...entry, at: this.now() });
    } catch (err) {
      let message = String(err.message).split(token).join('***'); // a device may echo the URL
      if (cur && cur.token) message = message.split(cur.token).join('***');
      this._setHook(id, { ...entry, error: message });
      await this._repoll(id); // sensors are read even when the webhooks failed
      throw err.code === 'shelly.hookFull' ? err : fail(message, 'shelly.hookFailed', 502);
    }
    await this._repoll(id);
    return this.get(id);
  }

  async hookRemove(id) {
    const r = this._hookDevice(id);
    const cur = this._hooks()[id];
    try {
      if (this.remote) await this._remoteApply(this.remote, r, []);
      else await this._deleteOwnHooks(this._client(r), r.host);
    } catch (err) {
      const message = String(err.message).split((cur && cur.token) || '\n').join('***');
      if (cur) this._setHook(id, { ...cur, error: message });
      throw fail(message, 'shelly.hookFailed', 502);
    }
    this._setHook(id, null);
    await this._repoll(id);
    return this.get(id);
  }

  // It must carry a known token and come from the device's address (a host name: any other LAN machine).
  // path = <token> (hint: read the device) or <token>/b/<input>/<push|long> (button press).
  hookHit(path, peer) {
    const hit = typeof path === 'string' && /^([0-9a-f]{32})(?:\/b\/([0-3])\/(push|long))?$/.exec(path);
    if (!hit) return;
    const [, token, input, press] = hit;
    const found = Object.entries(this._hooks()).find(([, e]) => e.token === token);
    const r = found && this._raw(found[0]);
    if (!r) return;
    const from = String(peer || '').replace(/^::ffff:/i, '');
    const { host } = hostPort(r.host);
    if (net.isIPv4(host) ? from !== host : privateIPv4(from) !== true || selfPeer(from)) {
      this.refused.set(r.id, (this.refused.get(r.id) || 0) + 1);
      return;
    }
    if (press) { this._press(r, found[1], Number(input), press); return; } // nothing to read back
    this.hitAt.set(r.id, this.now());
    if (this.hookTimers.has(r.id)) return; // the trailing poll covers this hit
    const wait = (this.hookPollAt.get(r.id) ?? -Infinity) + this.hookGapMs - Date.now();
    if (wait <= 0) { this._hookPoll(r.id); return; }
    const t = setTimeout(() => { this.hookTimers.delete(r.id); this._hookPoll(r.id); }, wait);
    t.unref();
    this.hookTimers.set(r.id, t);
  }

  _press(r, entry, n, press) {
    const at = this.now();
    const input = (entry.inputs || []).find((i) => i.id === n);
    const key = `${n}/${press}`;
    const recent = (this.presses.get(r.id) || []).filter((p) => at - p.at < 60000);
    if (r.enabled !== 1 || !HOOK_KINDS.includes(r.kind) || entry.auth !== true || !input || input.type !== 'button'
      || recent.length >= PRESS_PER_MIN || recent.some((p) => p.key === key && at - p.at < PRESS_DEBOUNCE_MS)) {
      this.dropped.set(r.id, (this.dropped.get(r.id) || 0) + 1);
      if (at - (this.dropLogAt.get(r.id) ?? -Infinity) >= 60000) {
        this.dropLogAt.set(r.id, at);
        this.log(`Shelly ${r.name}: button webhook dropped (${this.dropped.get(r.id)} so far)`, 'warn');
      }
      return;
    }
    this.presses.set(r.id, [...recent, { at, key }]);
    this.hitAt.set(r.id, at);
    this.onButton({ deviceId: r.id, channelIndex: n, eventType: BUTTON_EVENTS[press] });
  }

  async _hookPoll(id) {
    this.hookPollAt.set(id, Date.now());
    if (this.remote) { this.remote.action('poll', { deviceId: id }).catch(() => {}); return; } // the module reads it
    const gen = this.gen;
    await this.inflight.get(id); // a running read may have started before the change
    if (gen !== this.gen) return;
    const h = this.health.get(id);
    if (h) h.nextAt = 0; // the device just talked to us: no reason to keep the breaker open
    await this.pollDevice(id);
  }

  // Raw route of the ADMIN port, without login (a Shelly cannot sign in). Always the same answer, the body is never read.
  route(req, res, url) {
    if (!url.startsWith('/hook/shelly/')) return false;
    res.writeHead(200, { 'Content-Type': 'text/plain', ...(req.method === 'GET' ? {} : { Connection: 'close' }) });
    res.end('OK');
    if (req.method === 'GET') {
      try { this.hookHit(url.slice('/hook/shelly/'.length), req.socket && req.socket.remoteAddress); } catch (err) { this.log(`Shelly webhook: ${err.message}`, 'err'); }
    }
    return true;
  }

  // --- polling ----------------------------------------------------------------

  _client(r) {
    let c = this.clients.get(r.id);
    if (!c || c.pw !== r.password) {
      c = { pw: r.password, client: this.makeClient(r.password) };
      this.clients.set(r.id, c);
    }
    return c.client;
  }

  async _read(client, r) {
    if (r.kind === 'switch') {
      const out = [];
      for (let c = 0; c < r.channels; c++) out.push(await client.getSwitchStatus(r.host, c));
      return out;
    }
    if (GEN1_STATUS.includes(r.kind)) return client.getStatusGen1(r.host);
    if (r.kind === 'cover') {
      const out = [];
      for (let c = 0; c < r.channels; c++) out.push(await client.getCoverStatus(r.host, c));
      return out;
    }
    if (r.kind === 'input') {
      const out = [];
      for (let c = 0; c < r.channels; c++) out.push(await client.rpc(r.host, 'Input.GetStatus', { id: c }));
      return out;
    }
    return r.kind === 'em3gen1' ? client.readEm3MeteringGen1(r.host) : client.readEm3Metering(r.host);
  }

  // Add-on sensors and switch inputs found by the last webhook setup. A failed one is only unavailable, it does not fail the device.
  // ponytail: per-id reads; one Shelly.GetStatus per poll if this ever gets slow
  async _readExtras(client, r, entry, reading) {
    const extras = { temps: {}, inputs: {} };
    if (!entry || !HOOK_KINDS.includes(r.kind)) return extras;
    const one = (method, id) => client.rpc(r.host, method, { id }).catch(() => null);
    for (const id of entry.temps || []) extras.temps[id] = await one('Temperature.GetStatus', id);
    for (const i of entry.inputs || []) if (i.type === 'switch') extras.inputs[i.id] = (r.kind === 'input' && reading[i.id]) || await one('Input.GetStatus', i.id);
    return extras;
  }

  // Full (entities of other devices go missing) only when every enabled device has been read at least once. A partial or empty cache -
  // first answers after a start or a hot switch, a device that is down - must not make the rest missing.
  // ponytail: a deleted device is pruned by the next complete publish; while another enabled device never answers that does not happen.
  _publish() {
    const items = [];
    // heardAt per device: one device's poll republishes the cached values of all others
    for (const [id, list] of this.cache) items.push(...list.map((it) => ({ ...it, heardAt: this.readAt.get(id) ?? null })));
    const full = this.db.prepare('SELECT id FROM shelly_devices WHERE enabled = 1').all().every((r) => this.cache.has(r.id));
    try { this.publish(items, { full }); } catch (err) { this.log(`Shelly publish failed: ${err.message}`, 'err'); }
  }

  // Never throws. One poll per device at a time. Resolves to the freshly read items, undefined when nothing was read.
  pollDevice(id) {
    if (this.remote) return Promise.resolve(); // the module polls
    if (this.inflight.has(id)) return this.inflight.get(id);
    const p = this._poll(id).catch((err) => this.log(`Shelly poll failed: ${err.message}`, 'err')).finally(() => { if (this.inflight.get(id) === p) this.inflight.delete(id); });
    this.inflight.set(id, p);
    return p;
  }

  async _poll(id) {
    const gen = this.gen;
    const stale = () => gen !== this.gen || Boolean(this.remote) || !this._raw(id); // stopped, switched to the module, or deleted while the device answered
    const r = this._raw(id);
    if (!r || r.enabled !== 1) {
      if (this.cache.delete(id)) this._publish();
      return;
    }
    const h = this.health.get(id) || { status: 'unknown', message: '', failures: 0, nextAt: 0 };
    if (this.now() < h.nextAt) return; // circuit breaker open
    try {
      const client = this._client(r);
      const reading = await this._read(client, r);
      const extras = await this._readExtras(client, r, this._hooks()[id], reading);
      if (stale()) return;
      const items = [...itemsFor(r, reading), ...extraItems(r, this._hooks()[id], extras)];
      this.cache.set(id, items);
      this.readAt.set(id, this.now());
      this.moving.set(id, isMoving(r, reading));
      const msg = uncalibrated(r, reading) ? 'not calibrated, calibrate in the Shelly app' : '';
      this.health.set(id, { status: 'ok', message: msg, failures: 0, nextAt: 0 });
      if (h.failures) this.log(`Shelly ${r.name} reachable again`, 'ok');
    } catch (err) {
      if (stale()) return;
      const failures = h.failures + 1;
      const nextAt = failures >= FAILS_TO_OPEN ? this.now() + Math.min(this.backoffMs * 2 ** (failures - FAILS_TO_OPEN), MAX_BACKOFF_MS) : 0;
      const status = /not in (roller|relay) mode|HTTP 404|\(404\)/.test(err.message) ? 'mismatch' : /Authentifizierung/.test(err.message) ? 'auth' : 'unreachable'; // 404: this type has no such call
      this.moving.set(id, false);
      this.health.set(id, { status, message: err.message, failures, nextAt });
      this.log(`Shelly ${r.name}: ${err.message}`, 'warn');
      const items = this.cache.get(id);
      if (items) this.cache.set(id, items.map((it) => ({ ...it, available: false })));
      this._publish();
      return;
    }
    this._publish();
    return this.cache.get(id);
  }

  pollAll() {
    return Promise.all(this.db.prepare('SELECT id FROM shelly_devices').all().map((r) => this.pollDevice(r.id)));
  }

  start() {
    if (this.timer || this.started) return true;
    this.gen += 1;
    this.cache.clear(); // a hot switch must not publish what the other side read earlier
    this.moving.clear();
    if (this.remote) { const ok = this.remote.start(); this.started = ok !== false; return this.started; }
    this.timer = setInterval(() => this.pollAll(), this.pollMs);
    this.timer.unref();
    this.pollAll();
    return true;
  }

  stop() {
    if (this.remote) this.remote.stop();
    this.gen += 1;
    this.inflight.clear(); // older polls finish on their own and are ignored; a new start polls right away
    this.started = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.follow.values()) clearTimeout(t);
    this.follow.clear();
    for (const t of this.hookTimers.values()) clearTimeout(t);
    this.hookTimers.clear();
  }

  status() {
    const devices = this.list();
    if (this.remote && !this.remote.running()) return { connected: false, devices: devices.length, failing: devices.filter((d) => d.enabled).length }; // module not running
    const failing = devices.filter((d) => d.enabled && ['unreachable', 'auth', 'mismatch'].includes(d.health.status)).length;
    return { connected: failing === 0, devices: devices.length, failing };
  }

  async test({ host, kind, password, id }) {
    let pw = password || '';
    if (!pw && id) { const r = this._raw(id); if (r && r.host === host) pw = r.password; } // never send a stored password to another host
    if (this.remote) { const hp = hostPort(host); return this.remote.action('test', { ...hp, kind, password: pw }, { allowHosts: [hp] }); } // the password goes to this host only
    const client = this.makeClient(pw);
    const probe = GEN1_STATUS.includes(kind) ? 'gen1' : kind === 'cover' ? 'cover' : kind === 'switch' ? 'plug' : kind === 'input' ? 'input' : 'em3';
    const res = await client.checkConnectivity(host, probe, kind === 'em3gen1');
    return { ...res, detected: await this._detect(client, host).catch(() => null) };
  }

  // Best effort: never throws out of test(); the stored password goes only to `host` like the test itself.
  async _detect(client, host) {
    const info = await client.getInfo(host);
    if (info && info.gen >= 2) return detect(info, { status: await client.rpc(host, 'Shelly.GetStatus') });
    return detect(info, { settings: await client.getSettingsGen1(host) });
  }

  // --- commands ---------------------------------------------------------------

  // Only through Arbiter.command (the router). switch: relay/plug on or off; shutter: Gen1 roller and Gen2 cover level and stop. No tilt, no calibration, never lock.
  async send(entity, target) {
    const cap = entity.capability;
    if (cap !== 'switch' && cap !== 'shutter') throw new Error(`capability ${cap} not controllable`);
    if (this.remote) return this.remote.command(entity, target);
    const r = this._raw(entity.deviceId);
    if (!r) throw new Error('unknown Shelly device');
    const cmd = commandFor(r, entity, target);
    const client = this._client(r);
    // a newer command for this output takes over: the older one must not resend over it
    const key = `${r.id}|${entity.channelIndex}`;
    const mine = (this.cmdSeq.get(key) || 0) + 1;
    this.cmdSeq.set(key, mine);
    const newest = () => this.cmdSeq.get(key) === mine;
    let timed = true; // Gen1: auto-off/auto-on of this relay, from the /settings read before the write; unknown = timer
    const write = async () => {
      if (cmd.get) { // Gen1: a relay command must never reach a roller-mode device (and the other way round): check the mode before EVERY write
        const s = await client.getSettingsGen1(r.host);
        const roller = s.mode === 'roller';
        const rl = Array.isArray(s.relays) ? s.relays[entity.channelIndex] : null;
        timed = !(rl && rl.auto_on === 0 && rl.auto_off === 0 && rl.has_timer !== true);
        if (r.kind === 'switchgen1' && roller) throw new Error('device is in roller mode');
        if (r.kind === 'rollergen1' && !roller) throw new Error('device is not in roller mode');
        await client.gen1Write(r.host, cmd.get);
      } else await client.rpcWrite(r.host, cmd.rpc, cmd.params);
    };
    // re-read now: otherwise the echo arrives with the next poll, after the echo window, and looks like a manual change
    const reread = async () => {
      const running = this.inflight.get(r.id);
      if (running) await running;
      return await this.pollDevice(r.id);
    };
    // true/false: the output does / does not show the target; null: unknown (nothing read)
    const same = (items) => {
      const it = (items || []).find((i) => i.capability === 'switch' && i.channelIndex === entity.channelIndex);
      return it ? it.value === target.value : null;
    };
    const autoTimer = async () => {
      if (cmd.get) return timed;
      try { const c = await client.rpc(r.host, 'Switch.GetConfig', { id: entity.channelIndex }); return !(c && c.auto_on === false && c.auto_off === false); } catch { return true; }
    };
    await write();
    const items = await reread();
    // ponytail: switches only, one resend; a button press at the device inside this short window gets overridden
    // ponytail: an impulse relay (gate/garage, auto-off/auto-on) has already fallen back at the read-back; a resend would be a second pulse. A failed or unclear config read counts as a timer.
    if (cap === 'switch' && same(items) === false && newest() && !(await autoTimer())) {
      this.log(`Shelly ${r.name}: output did not change, sending again`, 'warn');
      await new Promise((res) => setTimeout(res, this.verifyMs));
      if (!newest()) return { path: cmd.path };
      await write();
      if (same(await reread()) === false && newest()) throw new Error(`output still ${target.value ? 'off' : 'on'} after 2 writes`);
    }
    if (cap === 'shutter') this._follow(r.id);
    return { path: cmd.path };
  }

  // ponytail: bounded follow-up poll after a shutter command, this device only: every followMs while it reports moving, at most followMaxMs, timer unref'd. No scheduler of its own.
  _follow(id) {
    clearTimeout(this.follow.get(id));
    let left = Math.ceil(this.followMaxMs / this.followMs);
    const tick = () => {
      if (!this.moving.get(id) || left-- <= 0) { this.follow.delete(id); return; }
      const t = setTimeout(async () => { await this.pollDevice(id); tick(); }, this.followMs);
      t.unref();
      this.follow.set(id, t);
    };
    tick();
  }
}

module.exports = { ShellyConnector, itemsFor, cleanProbe };
