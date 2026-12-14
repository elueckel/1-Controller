'use strict';

// Hue connector: full sync + SSE event stream -> registry. Lamps are commanded only through send(), which the
// router calls for Arbiter.command (lights and scene recalls only: sensors and anything lock-like are never written).
// Bridge writes: pair() (admin click) and send(). Off by default: it does nothing until the `hue` settings row is
// enabled, pinned and holds a key.

const { getSetting, setSetting } = require('../../core/db');
const { HueClient, hueError } = require('./HueClient');
const { sceneMembers, sceneLampTargets, zoneLights, extractHue, deepMerge, buttonEvent, lightBody, automationsTouching } = require('./mapping');

const DEFAULTS = { enabled: false, host: '', bridgeId: '', certPem: '', certSha256: '', apiKey: '', pairedAt: null, readSensors: true };

// Private IPv4 (or loopback for tests) or a *.local name, optional :port. Keeps the request target on the LAN
// (no public address, no userinfo, no path).
function validHost(h) {
  const m = /^([A-Za-z0-9.-]+)(?::(\d{1,5}))?$/.exec(typeof h === 'string' ? h : '');
  if (!m || (m[2] && Number(m[2]) > 65535)) return false;
  const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(m[1]);
  if (ip) {
    const o = ip.slice(1).map(Number);
    if (o.some((n) => n > 255)) return false;
    return o[0] === 10 || o[0] === 127 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168);
  }
  return /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.local$/i.test(m[1]);
}

class HueConnector {
  constructor({
    db, publish, log = () => {}, now = Date.now, onButton = () => {}, onZones = () => {}, roomNames = () => [],
    syncMs = 15 * 60000, coalesceMs = 300, backoffBaseMs = 1000, backoffMaxMs = 60000,
    putGapMs = 100, sceneGapMs = 1000, idFor = () => null, retryMs = 1000, maxQueue = 64, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    makeClient = (c) => new HueClient({ host: c.host, pin: { certPem: c.certPem, certSha256: c.certSha256, bridgeId: c.bridgeId }, key: c.apiKey }),
  }) {
    this.id = 'hue';
    Object.assign(this, { db, publish, log, now, onButton, onZones, roomNames, syncMs, coalesceMs, backoffBaseMs, backoffMaxMs, makeClient, putGapMs, sceneGapMs, idFor, retryMs, maxQueue, sleep });
    this.queue = []; // pending PUTs {type: light|scene, rid, body, waiters}; one worker, one request at a time
    this.working = false;
    this.lastPutAt = 0;
    this.cache = new Map(); // resource id -> resource, kept current by sync + stream patches
    this.running = false;
    this.client = null;
    this.stream = null;
    this.streaming = false;
    this.error = null;
    this.down = false; // last HTTP contact failed: entities are published unavailable
    this.lastSyncAt = null;
    this.lastEventAt = null;
    this.attempt = 0;
    this.needSync = false;
    this.timers = { sync: null, reconnect: null, publish: null };
  }

  // Admin room assignment {light rid: room name}; plain object only.
  _rooms() { const r = getSetting(this.db, 'hue.rooms', {}); return r && typeof r === 'object' && !Array.isArray(r) ? r : {}; }

  lightIds() { return new Set([...this.cache.values()].filter((r) => r.type === 'light').map((r) => r.id)); }

  setRooms(map) {
    setSetting(this.db, 'hue.rooms', map);
    if (this.running && this.cache.size) this._publishNow(); // re-publish from the cache: no bridge request
  }

  _cfg() { return { ...DEFAULTS, ...getSetting(this.db, 'hue', {}) }; }

  // Masked: the key is never part of any output (hasKey only).
  settings() {
    const { apiKey, certPem, ...rest } = this._cfg();
    return { ...rest, hasKey: Boolean(apiKey), hasCert: Boolean(certPem) };
  }

  _ready(c) { return Boolean(c.enabled && c.host && c.certPem && c.certSha256 && c.bridgeId && c.apiKey); }

  // --- lifecycle ----------------------------------------------------------------

  start() {
    if (this.running) return Promise.resolve();
    const c = this._cfg();
    if (!this._ready(c)) return Promise.resolve();
    this.running = true;
    this.readSensors = c.readSensors !== false;
    this.client = this.makeClient(c);
    this.timers.sync = setInterval(() => this.sync(), this.syncMs);
    this.timers.sync.unref();
    // sync first so entities exist even if the stream cannot open; the stream then keeps them current
    return this.sync().then(() => this._openStream());
  }

  stop() {
    this.running = false;
    clearInterval(this.timers.sync);
    clearTimeout(this.timers.reconnect);
    clearTimeout(this.timers.publish);
    this.timers = { sync: null, reconnect: null, publish: null };
    for (const j of this.queue.splice(0)) for (const w of j.waiters) w.reject(new Error('Hue connector stopped'));
    if (this.stream) this.stream.close();
    this.stream = null;
    this.streaming = false;
  }

  resync() { return this.running ? this.sync() : Promise.resolve(); }

  status() {
    const c = this._cfg();
    return {
      enabled: Boolean(c.enabled), configured: Boolean(c.host && c.certSha256), paired: Boolean(c.apiKey),
      connected: this.running && !this.error && this.lastSyncAt !== null, stream: this.streaming,
      lastSyncAt: this.lastSyncAt, lastEventAt: this.lastEventAt, counts: this._counts(),
      error: this.error, badEvents: this.client ? this.client.badEvents : 0,
    };
  }

  _counts() {
    let lights = 0; let sensors = 0;
    for (const r of this.cache.values()) { if (r.type === 'light') lights++; else if (['motion', 'light_level', 'temperature', 'button'].includes(r.type)) sensors++; }
    return { lights, sensors };
  }

  // --- reading ------------------------------------------------------------------

  sync() {
    if (!this.syncing) this.syncing = this._sync().finally(() => { this.syncing = null; });
    return this.syncing;
  }

  async _sync() {
    if (!this.running) return;
    try {
      const body = await this.client.get('/clip/v2/resource');
      if (!body || !Array.isArray(body.data)) throw hueError('hue.invalid', 'unexpected resource list');
      this.cache = new Map(body.data.filter((r) => r && typeof r.id === 'string' && typeof r.type === 'string').map((r) => [r.id, r]));
      this.lastSyncAt = this.now();
      if (this.error) this.log('Hue bridge reachable again', 'ok', { code: 'hue.connected' });
      else if (this.lastSyncAt && !this.announced) this.log('Hue bridge connected', 'ok', { code: 'hue.connected' });
      this.announced = true;
      this.error = null;
      this.down = false;
      this._publishNow();
    } catch (err) { this._fail(err, true); }
  }

  // One state change per burst: on + dimming + colour from one bridge PUT must reach the registry together, otherwise
  // an intermediate "on with the old brightness" looks like a manual change to the arbiter's echo matcher.
  _schedulePublish() {
    if (this.timers.publish) return;
    this.timers.publish = setTimeout(() => { this.timers.publish = null; this._publishNow(); }, this.coalesceMs);
    this.timers.publish.unref();
  }

  _publishNow() {
    clearTimeout(this.timers.publish);
    this.timers.publish = null;
    let items = extractHue(this.cache, { readSensors: this.readSensors, scenes: true });
    // ponytail: one settings read per publish; cache it if publishes ever get hot
    const rm = this._rooms();
    items = items.map((i) => (i.field === 'light' && typeof rm[i.deviceId] === 'string' ? { ...i, room: rm[i.deviceId] } : i));
    if (this.down) items = items.map((i) => ({ ...i, available: false }));
    try { this.publish(items, { full: true }); this.onZones(zoneLights(this.cache)); } catch (err) { this.log(`Hue publish failed: ${err.message}`, 'err'); }
  }

  // err.message is ours (never carries the key); the code decides what the admin sees.
  _fail(err, unavailable) {
    const code = (err && err.hueCode) || 'hue.unreachable';
    const first = !this.error || this.error.code !== code;
    this.error = { code };
    if (first) {
      if (code === 'hue.cert') this.log('Hue bridge certificate changed: no request is sent until it is confirmed again', 'warn', { code: 'hue.certChanged' });
      else this.log(`Hue bridge problem (${code})`, 'warn', { code: 'hue.lost', params: { code } });
    }
    if (unavailable) { this.down = true; if (this.cache.size) this._publishNow(); }
  }

  _openStream() {
    if (!this.running) return;
    this.stream = this.client.stream({
      onOpen: () => {
        this.streaming = true;
        this.attempt = 0;
        if (this.needSync) { this.needSync = false; this.sync(); } // full sync after every reconnect: the outage's changes
      },
      onEvents: (containers) => this._onEvents(containers),
      onClose: (err, wasOpen) => {
        this.streaming = false;
        this.needSync = true;
        if (!this.running) return;
        // while the stream is down commands still work; only a failure to even connect counts as unavailable
        if (err) this._fail(err, !wasOpen);
        const delay = Math.min(this.backoffBaseMs * 2 ** this.attempt, this.backoffMaxMs);
        this.attempt++;
        this.timers.reconnect = setTimeout(() => this._openStream(), delay);
        this.timers.reconnect.unref();
      },
    });
  }

  _onEvents(containers) {
    let changed = false;
    let needSync = false;
    for (const c of containers) {
      if (!c || !Array.isArray(c.data)) continue;
      for (const item of c.data) {
        if (!item || typeof item.id !== 'string') continue;
        if (c.type === 'add') needSync = true;
        else if (c.type === 'delete') changed = this.cache.delete(item.id) || changed;
        else if (c.type === 'update') {
          const cur = this.cache.get(item.id); // an id we never synced waits for the next sync
          if (!cur) continue;
          const ev = this.readSensors && item.type === 'button' ? buttonEvent(item) : null;
          if (ev) this.onButton({ deviceId: item.id, eventType: ev });
          deepMerge(cur, item);
          changed = true;
        }
      }
    }
    this.lastEventAt = this.now();
    if (needSync) this.sync();
    else if (changed) this._schedulePublish();
  }

  // --- commands (Arbiter.command -> router -> here; nothing else may call send) --------------------

  async send(entity, target, state) {
    const isScene = entity && entity.connector === 'hue' && entity.field === 'scene' && entity.capability === 'scene';
    if (!isScene && (!entity || entity.connector !== 'hue' || entity.field !== 'light' || !['switch', 'dimmer', 'colour'].includes(entity.capability))) throw new Error('not a Hue light');
    if (!this.running || !this.client) throw new Error('Hue bridge not connected');
    let type = 'light';
    let body;
    if (isScene) {
      // static recall only (owner decision S4): no dynamic palette, nothing but 'active'
      if (target.value !== 'active') throw new Error('a scene can only be recalled');
      type = 'scene';
      body = { recall: { action: 'active', ...(target.transitionMs !== undefined ? { duration: target.transitionMs } : {}) } };
    } else body = lightBody(entity.capability, target, (state && state.attrs) || {}, this.cache.get(entity.deviceId)); // throws before anything is queued
    await this._enqueue(type, entity.deviceId, body);
    // stream down: the echo would only arrive with the next sync, after the echo window, and look manual -> re-read now
    if (!this.streaming && this.running) {
      try {
        const r = await this.client.get(`/clip/v2/resource/${type}/${encodeURIComponent(entity.deviceId)}`, { timeoutMs: 5000 });
        const l = r && r.data && r.data[0];
        const cur = this.cache.get(entity.deviceId);
        if (l && cur) { deepMerge(cur, l); this._publishNow(); }
      } catch { /* best effort: the next sync catches up */ }
    }
    return { path: `PUT ${type}/${entity.deviceId}` };
  }

  // Registry ids of the lamps a scene recalls (the Arbiter's expandEcho and the lighting controller use it). Cache only.
  sceneMemberIds(entity) {
    const sc = entity && entity.deviceId ? this.cache.get(entity.deviceId) : null;
    if (!sc || sc.type !== 'scene') return [];
    return sceneMembers(sc).map((rid) => this.idFor(rid)).filter(Boolean);
  }

  // Per-lamp targets of a Hue scene for the rules' perLamp recall: [{entityId, value, ...}] or null. Cache only, no bridge call.
  sceneLamps(entity) {
    if (!entity || entity.connector !== 'hue' || entity.field !== 'scene') return null;
    const t = sceneLampTargets(this.cache, entity.deviceId);
    if (!t) return null;
    return t.map(({ rid, ...rest }) => ({ entityId: this.idFor(rid), ...rest })).filter((x) => x.entityId);
  }

  // Bounded serial queue. A newer command for a light that is still waiting replaces the older body (rapid dim
  // updates collapse into the last one); both callers get the outcome of the one PUT.
  _enqueue(type, rid, body) {
    return new Promise((resolve, reject) => {
      const waiting = this.queue.find((j) => j.type === type && j.rid === rid);
      if (waiting) { waiting.body = body; waiting.waiters.push({ resolve, reject }); return; }
      if (this.queue.length >= this.maxQueue) { reject(new Error('Hue command queue full')); return; }
      this.queue.push({ type, rid, body, waiters: [{ resolve, reject }] });
      if (!this.working) this._work();
    });
  }

  async _work() {
    this.working = true;
    while (this.queue.length) {
      const next = this.queue[0];
      const wait = next ? this.lastPutAt + (next.type === 'scene' ? this.sceneGapMs : this.putGapMs) - this.now() : 0; // scenes are group-type PUTs: 1/s
      if (wait > 0) await this.sleep(wait);
      const job = this.queue.shift();
      if (!job) break; // stop() emptied the queue while we slept
      try {
        if (!this.running || !this.client) throw new Error('Hue bridge not connected');
        await this._put(job);
        for (const w of job.waiters) w.resolve();
      } catch (err) {
        for (const w of job.waiters) w.reject(err);
      }
      this.lastPutAt = this.now();
    }
    this.working = false;
  }

  // 429: up to 2 retries after retryMs; 5xx: one retry; nothing else is retried. err.message never carries the key.
  async _put(job) {
    for (let tries = 0; ; tries++) {
      try {
        await this.client.put(`/clip/v2/resource/${job.type}/${encodeURIComponent(job.rid)}`, job.body);
        return;
      } catch (err) {
        const st = err.httpStatus;
        if ((st === 429 && tries < 2) || (st >= 500 && tries < 1)) { await this.sleep(this.retryMs * (tries + 1)); continue; }
        if (err.hueCode === 'hue.auth' || err.hueCode === 'hue.cert') this._fail(err, true);
        else if (err.hueCode === 'hue.rate') this._fail(err, false);
        throw err;
      }
    }
  }

  // Names of enabled Hue-app automations that also act on this light (conflict hint). Cache only, no bridge call.
  automationsTouching(entityRid) { return automationsTouching(this.cache, entityRid); }

  // --- admin: settings, pairing, unpair ----------------------------------------------

  // patch = already validated by the routes. Restarts the connector so a change takes effect.
  saveSettings(patch) {
    setSetting(this.db, 'hue', { ...this._cfg(), ...patch });
    this.stop();
    this.client = null;
    this.error = null;
    this.lastSyncAt = null;
    this.announced = false;
    return this._ready(this._cfg()) ? this.start() : Promise.resolve();
  }

  // One POST per call (HueClient.pair). Stores the key, does NOT enable. Errors carry hueCode, never the key.
  async pair() {
    const c = this._cfg();
    if (!c.host || !c.certPem || !c.certSha256) throw hueError('hue.cert', 'pin the bridge certificate first');
    const key = await this.makeClient({ ...c, apiKey: '' }).pair();
    setSetting(this.db, 'hue', { ...c, apiKey: key, pairedAt: this.now() });
    this.log('Hue bridge paired', 'ok', { code: 'hue.paired' });
    return { paired: true };
  }

  // Deletes the local key only (the app entry stays on the bridge). Entities go missing via publish([]).
  unpair() {
    this.stop();
    setSetting(this.db, 'hue', { ...this._cfg(), apiKey: '', pairedAt: null, enabled: false });
    this.client = null;
    this.cache = new Map();
    this.error = null;
    this.lastSyncAt = null;
    this.announced = false;
    try { this.publish([], { full: true }); this.onZones([]); } catch (err) { this.log(`Hue publish failed: ${err.message}`, 'err'); }
  }

  // From the cache, no bridge call.
  resources() {
    const all = [...this.cache.values()];
    const items = extractHue(this.cache, { readSensors: this.readSensors !== false }); // lights and sensors; scenes are listed by name below
    const rm = this._rooms();
    const slim = (i) => ({ name: i.name, room: i.room, capability: i.capability, available: i.available });
    const lamp = (i) => ({ ...slim(i), id: i.deviceId, hueRoom: i.room, room: rm[i.deviceId] || i.room, assigned: Boolean(rm[i.deviceId]) });
    const named = (type) => all.filter((r) => r.type === type).map((r) => ({ name: String((r.metadata && r.metadata.name) || r.id.slice(0, 8)) }));
    return {
      lights: items.filter((i) => i.field === 'light').map(lamp),
      sensors: items.filter((i) => i.field !== 'light').map(slim),
      scenes: named('scene'), automations: named('behavior_instance'), rooms: this.roomNames(),
    };
  }

  // --- admin helpers (read-only: nothing is stored, no key is sent) ------------------

  async probe(host) {
    if (!validHost(host)) throw hueError('hue.invalid', 'host must be a private IPv4 address or a *.local name');
    return new HueClient({ host }).probe();
  }

  async test() {
    if (!this.client) {
      const c = this._cfg();
      if (!this._ready({ ...c, enabled: true })) throw hueError('hue.auth', 'not configured');
      this.client = this.makeClient(c);
    }
    const body = await this.client.get('/clip/v2/resource/bridge', { timeoutMs: 5000 });
    const b = body && body.data && body.data[0];
    if (!b || String(b.bridge_id || '').toLowerCase() !== String(this._cfg().bridgeId).toLowerCase()) throw hueError('hue.invalid', 'bridge id does not match');
    return { ok: true, bridgeId: String(b.bridge_id).toUpperCase() };
  }
}

module.exports = { HueConnector, validHost };
