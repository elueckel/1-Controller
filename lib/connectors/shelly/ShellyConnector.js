'use strict';

const ShellyClient = require('./ShellyClient');
const { itemsFor, detect, uncalibrated, commandFor, isMoving } = require('./mapping');
const WRITES = require('../../modules/builtin/shelly/manifest.json').writes; // the same capabilities the module may write (router check)

const KINDS = ['switch', 'em3', 'em3gen1', 'switchgen1', 'rollergen1', 'cover'];
const GEN1_STATUS = ['switchgen1', 'rollergen1'];
const hostPort = (h) => { const m = /^(.+?)(?::(\d+))?$/.exec(h); return { host: m[1], port: Number(m[2]) || 80 }; };
const MAX_BACKOFF_MS = 600000;
const FAILS_TO_OPEN = 3;

class ShellyConnector {
  constructor({ db, publish, log = () => {}, now = Date.now, pollMs = Number(process.env.SHELLY_POLL_MS) || 30000, backoffMs = 60000, followMs = 2000, followMaxMs = 90000, makeClient = (pw) => new ShellyClient({ password: pw, log }) }) {
    Object.assign(this, { db, publish, log, now, pollMs, backoffMs, followMs, followMaxMs, makeClient });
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
    this.gen = 0;              // bumped by start() and stop(): a poll of an older generation does not write anything
  }

  // --- store ------------------------------------------------------------------

  _row(r) {
    const h = this.remote ? (this.remote.running() ? this.remote.health(r.id) : { status: 'unreachable', message: 'module not running', failures: 0 }) : this.health.get(r.id);
    return {
      id: r.id, name: r.name, host: r.host, kind: r.kind, channels: r.channels, enabled: r.enabled === 1, room: r.room,
      hasPassword: r.password !== '',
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
    if (this.remote) Promise.resolve(this.remote.reconfigure()).catch(() => {}); // the module re-reads the list and polls what changed
    else if (this.timer) this.pollDevice(d.id);
    return this.get(d.id);
  }

  delete(id) {
    this.db.prepare('DELETE FROM shelly_devices WHERE id = ?').run(id);
    this.cache.delete(id);
    this.health.delete(id);
    this.clients.delete(id);
    clearTimeout(this.follow.get(id));
    this.follow.delete(id);
    // Module mode: this cache is EMPTY, so a full sync from it would mark every Shelly entity missing. The module prunes its own list and syncs it.
    if (this.remote) { Promise.resolve(this.remote.reconfigure()).catch(() => {}); return; }
    this._publish();
  }

  // What the bundled module gets as its settings (host:port split for its allowlist; passwords go only to the module). SHELLY_POLL_MS is read here: the child has no env.
  moduleSettings() {
    const devices = this.db.prepare('SELECT * FROM shelly_devices ORDER BY created_at, id').all()
      .map((r) => ({ id: r.id, name: r.name, kind: r.kind, channels: r.channels, enabled: r.enabled === 1, room: r.room, password: r.password, ...hostPort(r.host) }));
    return { devices, pollMs: this.pollMs };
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
    return r.kind === 'em3gen1' ? client.readEm3MeteringGen1(r.host) : client.readEm3Metering(r.host);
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

  // Never throws. One poll per device at a time.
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
      const reading = await this._read(this._client(r), r);
      if (stale()) return;
      const items = itemsFor(r, reading);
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
      const status = /not in (roller|relay) mode/.test(err.message) ? 'mismatch' : /Authentifizierung/.test(err.message) ? 'auth' : 'unreachable';
      this.moving.set(id, false);
      this.health.set(id, { status, message: err.message, failures, nextAt });
      this.log(`Shelly ${r.name}: ${err.message}`, 'warn');
      const items = this.cache.get(id);
      if (items) this.cache.set(id, items.map((it) => ({ ...it, available: false })));
    }
    this._publish();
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
    const probe = GEN1_STATUS.includes(kind) ? 'gen1' : kind === 'cover' ? 'cover' : kind === 'switch' ? 'plug' : 'em3';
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

  // Only through Arbiter.command (the router). switch: relay/plug on or off; shutter: Gen1 roller and Gen2 cover level. No tilt, no stop, no calibration, never lock.
  async send(entity, target) {
    const cap = entity.capability;
    if (cap !== 'switch' && cap !== 'shutter') throw new Error(`capability ${cap} not controllable`);
    if (this.remote) return this.remote.command(entity, target);
    const r = this._raw(entity.deviceId);
    if (!r) throw new Error('unknown Shelly device');
    const cmd = commandFor(r, entity, target);
    const client = this._client(r);
    if (cmd.get) { // Gen1: a relay command must never reach a roller-mode device (and the other way round): check the mode before EVERY write
      const roller = (await client.getSettingsGen1(r.host)).mode === 'roller';
      if (r.kind === 'switchgen1' && roller) throw new Error('device is in roller mode');
      if (r.kind === 'rollergen1' && !roller) throw new Error('device is not in roller mode');
      await client.gen1Write(r.host, cmd.get);
    } else await client.rpcWrite(r.host, cmd.rpc, cmd.params);
    // re-read now: otherwise the echo arrives with the next poll, after the echo window, and looks like a manual change
    const running = this.inflight.get(r.id);
    if (running) await running;
    await this.pollDevice(r.id);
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

module.exports = { ShellyConnector, itemsFor };
