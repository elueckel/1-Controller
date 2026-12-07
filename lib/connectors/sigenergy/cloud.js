'use strict';

// Sigenergy cloud (official OpenAPI), READ-ONLY toward the house: no send method, GET only plus ONE login POST.
// Owner opt-in (settings row 'sigencloud', enabled=false by default). Runs in the core, not in the module host.
// Only four fixed endpoints exist (EP); nothing else can be requested. No command endpoint and no app API exist here.
// Secrets: username + password (login body only), the bearer token lives in memory only. Every text that leaves this file passes scrub().
// Limits of the cloud (docs/flows.md section 11): 1 call per 5 min per system and endpoint; 5 failed logins per hour lock the account.

const { getSetting, setSetting } = require('../../core/db');
const { req } = require('../../core/acme');

const KEY = 'sigencloud';
const BLOCK_KEY = 'sigencloud.block';
const DEFAULTS = { enabled: false, username: '', password: '', systemId: '', intervalSec: 300 };
const BASE = 'https://openapi-eu.sigencloud.com';
const HOSTS = new Set(['openapi-eu.sigencloud.com']);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MIN_INTERVAL_SEC = 300;
const MIN_CALL_MS = 300 * 1000;       // hard local guard per endpoint (and system)
const MIN_LOGIN_MS = 60 * 1000;
const TOKEN_FALLBACK_MS = 11 * 3600 * 1000;
const TOKEN_MARGIN_MS = 5 * 60 * 1000;
const HOUR = 3600 * 1000;
const TICK_MS = 30 * 1000;
const STALE_INTERVALS = 3;
const DEVICES_EVERY_MS = 24 * HOUR;
const SYSTEMS_CACHE_MS = 5 * 60 * 1000;
const MAX_FAILED_LOGINS = 3;          // "Erneut versuchen" is refused from this many in the last hour

// the whole surface: key -> [method, path builder, needs system id]
const EP = Object.freeze({
  login: Object.freeze(['POST', () => '/openapi/auth/login/password', false]),
  systems: Object.freeze(['GET', () => '/openapi/system', false]),
  flow: Object.freeze(['GET', (id) => `/openapi/systems/${id}/energyFlow`, true]),
  devices: Object.freeze(['GET', (id) => `/openapi/system/${id}/devices`, true]), // singular "system" (cloud quirk)
});

class CloudError extends Error { constructor(code, msg = '') { super(code); this.code = code; this.msg = msg; } }

// number-ish -> number | null ('' and null are "no value", strings like "12.5" are numbers)
const num = (v) => (v === '' || v === null || v === undefined ? null : Number.isFinite(Number(v)) ? Number(v) : null);

// Pure: parsed JSON of the cloud -> the data payload. `data` arrives as a JSON string (second parse). Throws CloudError('cloud.parse'|'cloud.http').
function parseData(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new CloudError('cloud.parse');
  if (Number(json.code) !== 0) throw new CloudError('cloud.http', typeof json.msg === 'string' ? json.msg : '');
  if (typeof json.data !== 'string') return json.data;
  try { return JSON.parse(json.data); } catch { throw new CloudError('cloud.parse'); }
}

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const flat = (s, n = 64) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, n);

class SigenCloud {
  constructor({ db, publish, log = () => {}, now = Date.now, fetchImpl = fetch, rand = Math.random, setIntervalFn = setInterval, clearIntervalFn = clearInterval, getRoom = () => '' }) {
    this.id = 'sigencloud';
    this.db = db; this.publish = publish; this.log = log; this.now = now; this.fetchImpl = fetchImpl; this.rand = rand;
    this.setIntervalFn = setIntervalFn; this.clearIntervalFn = clearIntervalFn; this.getRoom = getRoom;
    this.timer = null; this.busy = false;
    this.token = null; this.expiresAt = 0;
    this.lastCall = {};
    this.errCode = ''; this.nextAt = 0; this.backoffMs = 0;
    this.fetchedAt = 0; this.values = null; this.raw = []; this.published = false; this.stale = false;
    this.devices = []; this.wallbox = null; this.devAt = 0;
    this.systems = []; this.systemsAt = 0;
  }

  settings() { return { ...DEFAULTS, ...getSetting(this.db, KEY, {}) }; }
  _ready(s) { return Boolean(s.enabled && s.username && s.password && s.systemId); }
  _blockRow() { const b = getSetting(this.db, BLOCK_KEY, {}); return { at: Number(b.at) || 0, failures: Array.isArray(b.failures) ? b.failures.filter((x) => Number.isFinite(x)) : [] }; }
  _blocked() { return this._blockRow().at > 0; }
  _failed1h() { const t = this.now(); return this._blockRow().failures.filter((x) => t - x < HOUR).length; }

  // clean = full validated row. New credentials drop the lock and the token; a new system or a switch-on polls at the next tick.
  saveSettings(clean) {
    const old = this.settings();
    setSetting(this.db, KEY, { ...DEFAULTS, ...clean });
    if (old.username !== clean.username || old.password !== clean.password) {
      this.token = null; this.expiresAt = 0; this.systems = []; this.systemsAt = 0;
      setSetting(this.db, BLOCK_KEY, { at: 0, failures: [] });
    }
    if (old.systemId !== clean.systemId) { this.devAt = 0; this.devices = []; this.wallbox = null; }
    this.nextAt = 0; this.backoffMs = 0; this.errCode = '';
    if (!this._ready(clean) && this.published) this._publish(false); // off: keep the entities, flagged unavailable
    return { settings: this.settings(), status: this.status() };
  }

  // owner's "try again": clears the lock unless 3 or more logins failed in the last hour -> false
  unblock() {
    if (this._failed1h() >= MAX_FAILED_LOGINS) return false;
    setSetting(this.db, BLOCK_KEY, { at: 0, failures: this._blockRow().failures });
    this.token = null; this.nextAt = 0; this.errCode = '';
    return true;
  }

  // every text leaving this file: credentials removed (raw and URL-encoded), control characters stripped, 120 chars
  _scrub(text) {
    let t = flat(text, 2000);
    const s = this.settings();
    for (const secret of [s.username, s.password]) {
      if (!secret || secret.length < 3) continue;
      for (const v of [secret, encodeURIComponent(secret)]) t = t.split(v).join('***');
    }
    return t.slice(0, 120);
  }

  // The only fetch of this file. -> { status, text }; throws CloudError (tooSoon|timeout|network)
  async _call(key, systemId, body) {
    if (!Object.prototype.hasOwnProperty.call(EP, key)) throw new Error('endpoint not allowed');
    const [method, path, needsId] = EP[key];
    if (needsId && !ID_RE.test(String(systemId))) throw new Error('bad system id');
    const slot = needsId ? `${key}:${systemId}` : key;
    const t = this.now();
    if (t - (this.lastCall[slot] === undefined ? -Infinity : this.lastCall[slot]) < (key === 'login' ? MIN_LOGIN_MS : MIN_CALL_MS)) throw new CloudError('cloud.tooSoon');
    this.lastCall[slot] = t; // counted before the call: a failed call also uses up the cloud's budget
    const headers = { Accept: 'application/json' };
    if (key === 'login') headers['Content-Type'] = 'application/json'; else headers.Authorization = `Bearer ${this.token}`;
    let r;
    try { r = await req(this.fetchImpl, BASE + path(systemId), { hosts: HOSTS, method, headers, ...(body ? { body } : {}) }); } catch (e) {
      throw new CloudError(e && e.code === 'acme.timeout' ? 'cloud.timeout' : 'cloud.network'); // the cause may quote the request: dropped
    }
    return r;
  }

  _reject() {
    const t = this.now();
    setSetting(this.db, BLOCK_KEY, { at: t, failures: [...this._blockRow().failures.filter((x) => t - x < HOUR), t] });
    this.token = null; this.expiresAt = 0;
    return new CloudError('cloud.auth');
  }

  async _login() {
    if (this._blocked()) throw new CloudError('cloud.locked');
    const s = this.settings();
    const r = await this._call('login', null, JSON.stringify({ username: s.username, password: s.password }));
    if (/Access restriction/i.test(r.text.slice(0, 2000))) throw new CloudError('cloud.rate');
    if (r.status === 429) throw new CloudError('cloud.rate');
    if (r.status >= 500) throw new CloudError('cloud.http');
    if (r.status < 200 || r.status >= 300) throw this._reject(); // 400/401/403: refused
    let d;
    try { d = parseData(JSON.parse(r.text)); } catch { throw this._reject(); } // code != 0 or an answer we do not know: in doubt it is a refusal
    const token = isObj(d) ? d.accessToken || d.access_token || d.token : null;
    if (typeof token !== 'string' || !token || token.length > 4096) throw this._reject();
    const sec = num(isObj(d) ? d.expiresIn : null);
    this.token = token;
    this.expiresAt = this.now() + (sec && sec > 0 ? Math.min(sec * 1000, 24 * HOUR) : TOKEN_FALLBACK_MS);
  }

  // key: systems | flow | devices -> data payload. Logs in when needed; never retries.
  async _request(key, systemId) {
    if (!this.token || this.expiresAt - TOKEN_MARGIN_MS < this.now()) await this._login();
    const r = await this._call(key, systemId);
    if (/Access restriction/i.test(r.text.slice(0, 2000)) || r.status === 429) throw new CloudError('cloud.rate');
    if (r.status === 401) { this.token = null; this.expiresAt = 0; throw new CloudError('cloud.http'); } // next tick logs in once
    if (r.status < 200 || r.status >= 300) throw new CloudError('cloud.http');
    let j;
    try { j = JSON.parse(r.text); } catch { throw new CloudError('cloud.parse'); }
    return parseData(j);
  }

  _fail(what, e) {
    const code = e && /^cloud\./.test(e.code || '') ? e.code : 'cloud.http';
    this.errCode = code;
    this.log(`Sigenergy cloud ${what}: ${code}${e && e.msg ? ` (${this._scrub(e.msg)})` : ''}`, 'warn');
    return code;
  }

  _intervalMs(s) { return Math.max(MIN_INTERVAL_SEC, s.intervalSec) * 1000; }

  async _pollFlow(s) {
    const t = this.now();
    try {
      const d = await this._request('flow', s.systemId);
      if (!isObj(d)) throw new CloudError('cloud.parse');
      const v = { pvPower: num(d.pvPower), gridPower: num(d.gridPower), loadPower: num(d.loadPower), batteryPower: num(d.batteryPower), batterySoc: num(d.batterySoc), acPower: num(d.acPower), heatPumpPower: num(d.heatPumpPower) };
      if (Object.values(v).every((x) => x === null)) throw new CloudError('cloud.parse');
      this.raw = Object.entries(d).filter(([, x]) => num(x) !== null && typeof x !== 'boolean').slice(0, 40).map(([name, x]) => ({ name: flat(name), value: num(x) }));
      this.values = v; this.fetchedAt = t; this.errCode = ''; this.backoffMs = 0; this.stale = false;
      this.nextAt = t + this._intervalMs(s) + Math.floor(this.rand() * 30000);
      this._publish(true);
      return true;
    } catch (e) {
      const code = this._fail('energyFlow', e);
      if (code === 'cloud.rate') { this.backoffMs = Math.min(HOUR, Math.max(600000, 2 * this.backoffMs)); this.nextAt = t + this.backoffMs; } else this.nextAt = t + this._intervalMs(s) + Math.floor(this.rand() * 30000);
      return false;
    }
  }

  async _pollDevices(s) {
    const t = this.now();
    try {
      const d = await this._request('devices', s.systemId);
      const list = (Array.isArray(d) ? d : isObj(d) && Array.isArray(d.devices) ? d.devices : null);
      if (!list) throw new CloudError('cloud.parse');
      this.devices = list.filter(isObj).slice(0, 20).map((x) => Object.fromEntries(Object.entries(x).filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v) && String(v).length <= 64).slice(0, 12).map(([k, v]) => [flat(k), typeof v === 'string' ? this._scrub(flat(v)) : v])));
      const wb = this.devices.find((x) => /(charg|wallbox|evac)/i.test(String(x.deviceType || x.type || x.productType || '')));
      const pick = (...ks) => { for (const k of ks) if (wb && typeof wb[k] === 'string' && wb[k]) return wb[k]; return ''; };
      this.wallbox = wb ? { serial: pick('serialNumber', 'serial', 'sn'), model: pick('model', 'deviceModel', 'productModel') } : null;
      this.devAt = t + DEVICES_EVERY_MS;
      if (this.published) this._publish(!this.stale);
    } catch (e) { this._fail('devices', e); this.devAt = t + HOUR; }
  }

  // kW -> W; entities of connector 'sigencloud' (own ids: the Modbus ones of 'sigenergy' stay untouched)
  _items(avail) {
    const v = this.values;
    const w = (kw) => (kw === null ? null : Math.round(kw * 1000));
    const load = w(v.loadPower);
    const ac = w(v.acPower);
    const base = { roomId: null, room: this.getRoom() || 'No room', channelIndex: 0 };
    const item = (deviceId, field, capability, name, unit, value, attrs = {}) => ({ ...base, deviceId, field, capability, name, unit, value, available: avail && value !== null, attrs: { fetchedAt: this.fetchedAt, ...attrs }, heardAt: this.fetchedAt });
    return [
      item('plant', 'pvPower', 'power', 'Sigenergy cloud PV power', 'W', w(v.pvPower)),
      // the cloud sends - = draw from the grid; here + = draw from the grid (lib/history/energy.js), so the sign flips ("0 -" avoids -0); confirmed on the real account 2026-12-04
      item('plant', 'gridPower', 'power', 'Sigenergy cloud grid power', 'W', w(v.gridPower) === null ? null : 0 - w(v.gridPower)),
      // confirmed on the real account 2026-12-04: loadPower does NOT contain the car (pv 0.4 + draw 13.63 = load 3.49 + ac 10.54)
      item('plant', 'homePower', 'power', 'Sigenergy cloud home power', 'W', load === null || ac === null ? null : load + ac),
      item('plant', 'homeExclCarPower', 'power', 'Sigenergy cloud home power without car', 'W', load),
      item('plant', 'heatPumpPower', 'power', 'Sigenergy cloud heat pump power', 'W', w(v.heatPumpPower)),
      // assumed + = charging like the Modbus entity (LEARNINGS: target convention + = charges); to confirm against the app
      item('battery', 'batteryPower', 'power', 'Sigenergy cloud battery power', 'W', w(v.batteryPower)),
      item('battery', 'batterySoc', 'soc', 'Sigenergy cloud battery SOC', '%', v.batterySoc),
      item('wallbox', 'chargingPower', 'power', 'Sigenergy cloud wallbox power', 'W', ac, this.wallbox ? { serial: this.wallbox.serial, model: this.wallbox.model } : {}),
      // ponytail: evPower is the DC wallbox and always 0 on this plant, not published; add when a DC wallbox shows up
    ];
  }

  _publish(avail) {
    if (!this.values) return;
    try { this.publish(this._items(avail), { full: true }); this.published = true; } catch (err) { this.log(`Sigenergy cloud publish failed: ${this._scrub(err.message)}`, 'err'); }
  }

  // not-fresh values go unavailable after 3 intervals without a success (kept, flagged)
  _sweep(s) {
    if (this.stale || !this.published || !this.fetchedAt) return;
    if (this.now() - this.fetchedAt <= STALE_INTERVALS * this._intervalMs(s)) return;
    this.stale = true;
    this._publish(false);
  }

  // Idle (no fetch at all) unless the switch is on, credentials and system are set and the account is not locked
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const s = this.settings();
      if (!this._ready(s)) return;
      this._sweep(s);
      if (this._blocked()) return;
      const t = this.now();
      let ok = true;
      if (t >= this.nextAt) ok = await this._pollFlow(s);
      if (ok && !this._blocked() && t >= this.devAt) await this._pollDevices(s);
    } finally { this.busy = false; }
  }

  start() {
    if (this.timer) return;
    this.timer = this.setIntervalFn(() => { this.tick().catch((err) => this.log(`Sigenergy cloud tick failed: ${this._scrub(err.message)}`, 'err')); }, TICK_MS);
    if (this.timer && this.timer.unref) this.timer.unref();
  }

  stop() { if (this.timer) this.clearIntervalFn(this.timer); this.timer = null; }

  // Admin "test": one read of the system list with the stored credentials (cached 5 min). -> { ok, error, systems }
  async test({ unblock = false } = {}) {
    const s = this.settings();
    if (!s.username || !s.password) return { ok: false, error: 'cloud.notConfigured', systems: [] };
    if (this._blocked()) {
      if (!unblock) return { ok: false, error: 'cloud.locked', systems: [] };
      if (!this.unblock()) return { ok: false, error: 'cloud.rate', systems: [], tooMany: true };
    }
    if (this.systems.length && this.now() - this.systemsAt < SYSTEMS_CACHE_MS) return { ok: true, error: '', systems: this.systems };
    try {
      const d = await this._request('systems');
      const list = Array.isArray(d) ? d : isObj(d) && Array.isArray(d.systems) ? d.systems : null;
      if (!list) throw new CloudError('cloud.parse');
      this.systems = list.filter(isObj).filter((x) => ID_RE.test(String(x.systemId))).slice(0, 20).map((x) => ({ systemId: String(x.systemId), name: this._scrub(flat(x.systemName || x.name || '')) }));
      this.systemsAt = this.now();
      return { ok: true, error: '', systems: this.systems };
    } catch (e) { return { ok: false, error: this._fail('system list', e), systems: [] }; }
  }

  // Admin "Jetzt abfragen": the scheduler's own energyFlow (+ devices when never fetched) with the same lock and 300 s guard, no bypass.
  // -> { ok, error, retryAfterSec? }
  async pollNow() {
    const s = this.settings();
    if (!s.enabled) return { ok: false, error: 'cloud.disabled' };
    if (!this._ready(s)) return { ok: false, error: 'cloud.notConfigured' };
    if (this._blocked()) return { ok: false, error: 'cloud.locked' };
    const last = this.lastCall[`flow:${s.systemId}`];
    const left = last === undefined ? 0 : MIN_CALL_MS - (this.now() - last);
    if (left > 0) return { ok: false, error: 'cloud.tooSoon', retryAfterSec: Math.ceil(left / 1000) };
    if (this.busy) return { ok: false, error: 'cloud.busy' };
    this.busy = true;
    try {
      const ok = await this._pollFlow(s);
      if (ok && !this._blocked() && this.now() >= this.devAt) await this._pollDevices(s);
      return { ok, error: ok ? '' : this.errCode };
    } finally { this.busy = false; }
  }

  // off | unset | waiting | ok | stale | rate | locked | error. No credential and no token in here.
  status() {
    const s = this.settings();
    let state;
    if (!s.enabled) state = 'off';
    else if (!this._ready(s)) state = 'unset';
    else if (this._blocked()) state = 'locked';
    else if (this.errCode === 'cloud.rate' && this.backoffMs) state = 'rate';
    else if (this.stale) state = 'stale';
    else if (this.errCode) state = 'error';
    else state = this.fetchedAt ? 'ok' : 'waiting';
    const b = this._blockRow();
    return {
      enabled: s.enabled, state, errorCode: state === 'locked' ? 'cloud.locked' : this.errCode,
      fetchedAt: this.fetchedAt || null, nextAt: s.enabled && this.nextAt ? this.nextAt : null, blockedAt: b.at || null,
      failedLogins1h: this._failed1h(), hasPassword: Boolean(s.password), systemId: s.systemId,
    };
  }

  // for the admin page: sanitized lists and the raw numbers of the last energyFlow (field names to confirm on the real account)
  view() {
    return { systems: this.systems, devices: this.devices, raw: this.raw, values: this.values };
  }
}

module.exports = { SigenCloud, CloudError, parseData, num, EP, BASE, HOSTS, DEFAULTS, MIN_INTERVAL_SEC };
