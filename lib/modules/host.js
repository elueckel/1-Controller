'use strict';

// Module host (docs/modules.md). One sandboxed child per module (lib/modules/runner.js); the child sees only the API v1 messages.
// Everything a child says is untrusted: validated here. The real sockets and HTTP live here, behind the allowlist and the guards.
// Rule 4: a module has no command API; commands reach it only through proxyConnector(), which only the Arbiter router calls.
// The one Modbus write (Sigenergy wallbox start/stop, owner-approved 2026-12-09) is forwarded by the sigenergy-wallbox guard only inside such a command.
// No send call anywhere in lib/modules (device-write-guard-test): commands only go through proxyConnector().

const { spawn } = require('child_process');
const net = require('net');
const http = require('http');
const dns = require('dns');
const fs = require('fs');
const os = require('os');
const { loadBuiltin, allowlist, permissions, sha256, NEVER, HOST_RE, SECRET_KEY } = require('./package');
const { hookParamsOk, HOOK_PREFIX } = require('../connectors/shelly/ShellyClient');

const RUNNER = require('path').join(__dirname, 'runner.js');
const MAX_LINE = 512 * 1024;
const MAX_ITEMS = 500;
const MIN = 60000;
const RESERVED_PORTS = [8820, 8821, 9001, 9821];
const HEALTH = ['ok', 'unconfigured', 'unreachable', 'auth', 'error', 'mismatch', 'unknown']; // mismatch: per-device (Shelly kind does not match the device mode)
const SECRETISH = /token|bearer\s|password|passkey|secret|:\/\/[^\s/@]*@/i;
// Shelly webhook tokens in log and status text (the host does not know them, so by shape; {8,} also catches a cut-off one).
// Honest mistakes only (a device echoing the URL in an error): a compromised child could encode the token.
const HOOK_TOKEN = /\/hook\/shelly\/[0-9a-f]{8,}/gi;
const noHookToken = (s) => s.replace(HOOK_TOKEN, '/hook/shelly/***');
const MAX_ENTITIES = 2000;          // distinct entities one module may ever publish
const MAX_NEW_PER_MIN = 1000;       // distinct NEW entities per minute (uploaded modules; a bundled one is only capped by MAX_ENTITIES)
const MAX_HTTP_INFLIGHT = 4;
const HTTP_BYTES_PER_MIN = 4 * 1024 * 1024;
const HTTP_DEADLINE_MS = 15000;     // total, including a trickling answer (the request timeout is only an idle timeout)
const VIOLATION_WINDOW_MS = 10 * MIN;
const WRITE_GRACE_MS = 60000;       // a Shelly write refused this soon after its command window closed is a late retry, not an attack
// control and bidi control characters: never in a name, room, unit, value or log line (they reorder or hide text in the UI)
const CTRL_G = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;
const strip = (s) => String(s).replace(CTRL_G, '');
const ITEM_KEYS = ['deviceId', 'channelIndex', 'field', 'capability', 'name', 'roomId', 'room', 'unit', 'value', 'attrs', 'available'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const scalar = (v) => v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'string';
const text = (v, max) => typeof v === 'string' && v.length <= max;

// -> clean item or throws (one bad item drops the whole message)
function cleanItem(it, allowedCaps) {
  if (!isObj(it)) throw new Error('item is not an object');
  for (const k of Object.keys(it)) if (!ITEM_KEYS.includes(k)) throw new Error(`unknown item key ${k}`);
  if (typeof it.deviceId !== 'string' || !/^[\w.:-]{1,64}$/.test(it.deviceId)) throw new Error('bad deviceId');
  if (!Number.isInteger(it.channelIndex) || it.channelIndex < 0 || it.channelIndex > 99) throw new Error('bad channelIndex');
  if (typeof it.field !== 'string' || !/^[a-zA-Z]\w{0,31}$/.test(it.field)) throw new Error('bad field');
  if (typeof it.capability !== 'string' || NEVER.includes(it.capability) || !allowedCaps.has(it.capability)) throw new Error('capability not allowed');
  if (it.roomId !== undefined && it.roomId !== null) throw new Error('roomId must be null');
  if (!text(it.name, 80) || !strip(it.name)) throw new Error('bad name');
  if (it.room !== undefined && !text(it.room, 60)) throw new Error('bad room');
  if (it.unit !== undefined && !text(it.unit, 8)) throw new Error('bad unit');
  if (!scalar(it.value) || (typeof it.value === 'string' && it.value.length > 64)) throw new Error('bad value');
  if (it.available !== undefined && typeof it.available !== 'boolean') throw new Error('bad available');
  if (it.attrs !== undefined && (!isObj(it.attrs) || JSON.stringify(it.attrs).length > 1024)) throw new Error('bad attrs');
  const out = { ...it, name: strip(it.name) };
  for (const k of ['room', 'unit']) if (out[k] !== undefined) out[k] = strip(out[k]);
  if (typeof out.value === 'string') out.value = strip(out.value);
  if (out.attrs !== undefined) out.attrs = JSON.parse(JSON.stringify(out.attrs), (k, v) => (typeof v === 'string' ? strip(v) : v));
  return out;
}

// -> clean status or null
function cleanStatus(s) {
  try {
    if (!isObj(s)) return null;
    const json = JSON.stringify(s);
    if (json.length > 64 * 1024) return null;
    s = JSON.parse(noHookToken(json));
    const out = { health: HEALTH.includes(s.health) ? s.health : 'unknown', message: text(s.message, 300) ? s.message : '', details: {}, table: null, items: Object.create(null) }; // items: no prototype, so a device id like 'constructor' is just a missing key
    if (isObj(s.details)) for (const [k, v] of Object.entries(s.details).slice(0, 20)) if (k !== '__proto__' && scalar(v) && (typeof v !== 'string' || v.length <= 200)) out.details[k.slice(0, 40)] = v;
    if (isObj(s.table) && Array.isArray(s.table.columns) && Array.isArray(s.table.rows)) {
      const cols = s.table.columns.slice(0, 6).map((c) => String(c).slice(0, 40));
      out.table = { columns: cols, rows: s.table.rows.slice(0, 20).map((r) => (Array.isArray(r) ? r.slice(0, 6).map((c) => (scalar(c) ? (typeof c === 'string' ? c.slice(0, 300) : c) : '')) : [])) };
    }
    if (isObj(s.items)) for (const [k, v] of Object.entries(s.items).slice(0, MAX_ITEMS)) if (k !== '__proto__' && isObj(v)) out.items[k.slice(0, 64)] = { status: HEALTH.includes(v.status) ? v.status : 'unknown', message: text(v.message, 300) ? v.message : '', failures: Number.isInteger(v.failures) ? v.failures : 0 };
    return out;
  } catch { return null; }
}

// MBAP frames the child wants to send: only function codes 0x01-0x04 (reads) may pass, and only with the length of a read request (6):
// a longer frame would carry a write behind a read header. Returns { frames: [Buffer], rest, bad, why }.
// writeOk(frame) (sigenergy-wallbox guard only): fc 0x06 passes when it returns null, else its reason; every other write code stays bad.
function modbusReadGuard(pending, writeOk = null) {
  const frames = [];
  let buf = pending;
  while (buf.length >= 8) {
    const len = buf.readUInt16BE(4);
    const fc = buf[7];
    const write = writeOk && fc === 0x06;
    if (buf.readUInt16BE(2) !== 0 || len !== 6 || ((fc < 1 || fc > 4) && !write)) return { frames, rest: Buffer.alloc(0), bad: true, why: 'only read function codes 0x01-0x04 may be sent' };
    if (buf.length < 6 + len) break;
    if (write) {
      const why = writeOk(buf.subarray(0, 6 + len));
      if (why) return { frames, rest: Buffer.alloc(0), bad: true, why };
    }
    frames.push(buf.subarray(0, 6 + len));
    buf = buf.subarray(6 + len);
  }
  return { frames, rest: buf, bad: buf.length > 300, why: 'frame too long' };
}

// sigenergy-wallbox guard: the one write frame the host forwards. window = { expect, used } of the Arbiter command in flight (or null).
// -> null when allowed (the window is used up), else the reason.
function wallboxWriteGuard(frame, settings, window) {
  if (!window || window.used) return 'write without an Arbiter command in flight';
  if (!isObj(settings) || settings.wallboxControl !== true) return 'wallbox control is off';
  const unit = frame[6];
  const wb = settings.wallboxSlaveId;
  if (!Number.isInteger(wb) || unit !== wb || unit === settings.inverterSlaveId || unit === 247 || unit < 1 || unit > 246) return 'write to another unit';
  if (frame.readUInt16BE(8) !== 42000) return 'write to another register';
  if (frame.readUInt16BE(10) !== window.expect) return 'value differs from the command';
  window.used = true;
  return null;
}

// shelly-rpc guard for http grants: reads always; writes only while an Arbiter command for that device is in flight (`writeOpen`);
// Webhook.* only inside the window of one webhook setup for that device (`hookWin`: { want, ownIds }, want = null while probing).
// Gen2: POST /rpc with a known method and only the params that method takes. Gen1: GET /shelly /status /settings, and the exact relay/roller write URLs.
// -> null when allowed, else the reason.
const SHELLY_READ = { 'Shelly.GetDeviceInfo': [], 'Shelly.GetStatus': [], 'Switch.GetStatus': ['id'], 'Cover.GetStatus': ['id'], 'EM.GetStatus': ['id'], 'EMData.GetStatus': ['id'],
  'Input.GetStatus': ['id'], 'Input.GetConfig': ['id'], 'Switch.GetConfig': ['id'], 'Temperature.GetStatus': ['id'] };
const SHELLY_WRITE = { 'Switch.Set': ['id', 'on'], 'Cover.GoToPosition': ['id', 'pos'], 'Cover.Open': ['id'], 'Cover.Close': ['id'], 'Cover.Stop': ['id'] };
const SHELLY_GEN1_WRITE = /^\/(relay\/[0-3]\?turn=(on|off)|roller\/0\?go=(open|close|stop|to_pos&roller_pos=(\d|[1-9]\d|100)))$/;
const NO_CMD = 'write without an Arbiter command in flight for this device';
const NO_HOOK = 'webhook call outside the webhook setup for this device';
// The parent computed `want`; Create/Update must equal one entry exactly (a button URL on a relay event would fake keypresses),
// Update/Delete only reach ids the filtered Webhook.List showed as own.
function hookGuard(method, p, win) {
  if (!isObj(p) || !hookParamsOk(method, p)) return 'webhook call not allowed';
  if (!win || win.want === null) return NO_HOOK;
  if (method === 'Webhook.List') return null;
  if (method === 'Webhook.Delete') return win.ownIds.has(p.id) ? null : 'webhook id is not listed as own';
  const w = win.want.find((x) => x.name === p.name);
  if (!w || w.cid !== p.cid || w.event !== p.event || w.urls[0] !== p.urls[0]) return 'webhook differs from the computed setup';
  if (method === 'Webhook.Update' && !win.ownIds.has(p.id)) return 'webhook id is not listed as own';
  return null;
}
function shellyRpcGuard(r, writeOpen, hookWin = null) {
  const noCmd = NO_CMD;
  if (!isObj(r)) return 'request not allowed';
  if (r.method === 'GET') {
    if (r.path === '/shelly' || r.path === '/status' || r.path === '/settings') return null;
    if (SHELLY_GEN1_WRITE.test(r.path)) return writeOpen ? null : noCmd;
    return 'path not allowed';
  }
  if (r.method !== 'POST' || r.path !== '/rpc' || typeof r.body !== 'string') return 'request not allowed';
  let b;
  try { b = JSON.parse(r.body); } catch { return 'body is not JSON'; }
  if (!isObj(b) || Object.keys(b).some((k) => !['id', 'method', 'params', 'auth'].includes(k)) || typeof b.method !== 'string') return 'bad rpc body';
  if (JSON.stringify(b) !== r.body) return 'rpc body is not in canonical form'; // also rejects duplicate keys (the device and JSON.parse may disagree on which one wins)
  if (b.method.startsWith('Webhook.')) return hookGuard(b.method, b.params, hookWin);
  const write = Object.hasOwn(SHELLY_WRITE, b.method);
  const keys = write ? SHELLY_WRITE[b.method] : Object.hasOwn(SHELLY_READ, b.method) ? SHELLY_READ[b.method] : null;
  if (!keys) return `rpc method ${b.method.slice(0, 40)} not allowed`;
  const p = b.params === undefined ? {} : b.params;
  if (!isObj(p) || Object.keys(p).some((k) => !keys.includes(k))) return 'rpc params not allowed';
  const int = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
  const [lo, hi] = b.method === 'Temperature.GetStatus' ? [100, 199] : [0, 3]; // add-on sensor ids start at 100
  if ((p.id !== undefined && !(int(p.id, hi) && p.id >= lo)) || (p.pos !== undefined && !int(p.pos, 100)) || (p.on !== undefined && typeof p.on !== 'boolean')) return 'rpc params not allowed';
  if (write && (keys.some((k) => p[k] === undefined))) return 'rpc params not allowed';
  return write && !writeOpen ? noCmd : null;
}

// The device's Webhook.List answer as the child may see it: own hooks only, known fields only, URLs only when all of them are wanted
// ones (else [], the child then updates), plus the number of foreign hooks for the room check. Remembers the own ids for Update/Delete.
function ownHookList(body, win) {
  let res = null;
  try { res = JSON.parse(body); } catch { /* not JSON */ }
  const hooks = isObj(res) && isObj(res.result) ? res.result.hooks : null;
  win.ownIds = new Set();
  if (!Array.isArray(hooks)) return JSON.stringify({ error: { code: -1, message: 'unexpected Webhook.List answer' } });
  const urls = new Set((win.want || []).map((w) => w.urls[0]));
  const own = [];
  let foreign = 0;
  for (const h of hooks) {
    if (!h || typeof h !== 'object') continue;
    if (!String(h.name).startsWith(HOOK_PREFIX)) { foreign += 1; continue; }
    const id = Number.isInteger(h.id) ? h.id : null;
    if (id !== null) win.ownIds.add(id);
    own.push({ id, cid: Number.isInteger(h.cid) ? h.cid : null, enable: h.enable === true, event: String(h.event).slice(0, 40),
      urls: Array.isArray(h.urls) && h.urls.every((u) => urls.has(u)) ? h.urls : [], name: String(h.name).slice(0, 64) });
  }
  return JSON.stringify({ id: Number.isInteger(res.id) ? res.id : null, result: { hooks: own, foreign } });
}

// reply only to the child that asked: a restarted child must not receive a stale reply under a colliding rid
const replyTo = (inst, child, rid, ok, extra) => { if (inst.child === child) inst._res(rid, ok, extra); };

class ModuleInstance {
  constructor(host, { pkg, connectorId, settings, grantSettings, publish, afterPublish, onFallback, onDisable }) {
    this.host = host;
    this.pkg = pkg;
    this.manifest = pkg.manifest;
    this.id = pkg.manifest.id;
    this.bundled = Boolean(pkg.bundled);
    this.connectorId = connectorId;
    this.settingsFn = settings;
    this.grantFn = grantSettings || null; // what the allowlist is computed from; default: the same settings the module sees
    this.publishFn = publish;
    this.afterPublish = afterPublish || null;
    this.onFallback = onFallback || null;
    this.onDisable = onDisable || null; // uploaded modules: the owner of the package records that it is off now
    this.allowedCaps = new Set([...this.manifest.reads, ...this.manifest.writes]);
    this.writes = [...this.manifest.writes];
    this.state = 'stopped';
    this.reason = '';
    this.wanted = false;
    this.child = null;
    this.crashes = [];
    this.violations = 0;      // violations inside the last 10 minutes (3 disable the module); they decay, a slow honest module is not doomed
    this.vTimes = [];
    this.status = null;
    this.logs = [];
    this.rssMb = null;
    this.pending = new Map();
    this.sockets = new Map();
    this.rid = 0;
    this.sid = 0;
    this.oneShot = [];        // grants for ONE action (Shelly test of a host that is not saved yet)
    this.wbWindow = null;     // sigenergy-wallbox guard: { expect, used } while a wallbox command is in flight
    this.writing = new Map(); // host:port -> commands in flight (the shelly-rpc guard allows writes only then)
    this.closedAt = new Map(); // host:port -> when its last command or webhook window closed
    this.hooking = new Map();  // host:port -> webhook window of the action in flight (shelly-rpc guard, bundled only)
    this.connecting = new Set(); // sockets whose connect is still pending (counted in the 8-socket cap, destroyed with the child)
    this.httpReqs = new Set(); // http requests on the wire, destroyed with the child (their answers have nowhere to go)
    this.opening = 0;
    this.httpActive = 0;
    this.httpWin = { at: 0, n: 0 };
    this.logWin = { at: 0, n: 0, dropped: 0 };
    this.known = new Set();   // distinct entities published so far
    this.newWin = { at: 0, n: 0 };
    this.capWarnAt = -Infinity;
  }

  settings() { try { return this.settingsFn() || {}; } catch { return {}; } }
  grantSettings() { if (!this.grantFn) return this.settings(); try { return this.grantFn() || {}; } catch { return {}; } }

  // log text without secrets: the module's own secret values and anything that looks like one
  scrub(s) {
    let out = noHookToken(String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ')).slice(0, 300);
    const st = this.settings();
    const secrets = this.manifest.settings.fields.filter((f) => f.type === 'secret').map((f) => st[f.key]);
    for (const v of Object.values(st)) if (Array.isArray(v)) for (const o of v) if (isObj(o)) for (const [k, x] of Object.entries(o)) if (SECRET_KEY.test(k)) secrets.push(x); // e.g. devices[].password
    for (const x of secrets) if (typeof x === 'string' && x.length >= 4) out = out.split(x).join('***');
    return SECRETISH.test(out) ? '[hidden: looks like a secret]' : out;
  }

  note(level, msg, ev = null, consoleOnly = false) {
    const line = this.scrub(msg);
    if (!consoleOnly) { this.logs.push({ ts: this.host.now(), level, text: line }); if (this.logs.length > 50) this.logs.shift(); }
    this.host.log(`module ${this.id}: ${line}`, level, ev);
  }

  start() {
    if (this.state === 'disabled') return false;
    this.wanted = true;
    if (this.child) return true;
    return this._spawn();
  }

  // an explicit owner start of a bundled module: a disabled state from earlier crashes or violations must not make the switch a no-op
  reset() {
    this.crashes = [];
    this.vTimes = [];
    this.violations = 0;
    this.reason = '';
    if (this.state === 'disabled') this.state = 'stopped';
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.restartTimer);
    this._detach();
    if (this.state !== 'disabled') this.state = 'stopped';
  }

  // deliberate end: the child is forgotten first, so its exit event is not counted as a crash
  _detach() {
    const c = this.child;
    this.child = null;
    clearInterval(this.pingTimer);
    this._closeSockets();
    this.status = null; // a stopped module reports nothing: the last answer would read as healthy
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('module stopped')); }
    this.pending.clear();
    if (c) { try { c.kill('SIGKILL'); } catch { /* gone */ } }
  }

  _closeSockets() {
    for (const e of this.sockets.values()) e.sock.destroy();
    this.sockets.clear();
    for (const s of this.connecting) s.destroy();
    this.connecting.clear();
    for (const r of this.httpReqs) r.destroy(new Error('module stopped'));
    this.httpReqs.clear();
  }

  _spawn() {
    if (!this.host.permissionSupported()) {
      this.disable('node --permission is not available in this Node version'); // a bundled module falls back to its in-process code
      return false;
    }
    const opts = { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: {}, cwd: '/' };
    if (typeof process.getuid === 'function' && process.getuid() === 0) { opts.uid = 65534; opts.gid = 65534; } // unprivileged, like cloudflared
    let child;
    try {
      child = spawn(process.execPath, this.host.args(), opts);
    } catch (err) { this.note('err', `spawn failed: ${err.message}`); return false; }
    this.child = child;
    this.state = 'starting';
    this.killReason = '';
    this.exited = false;
    const pipe = child.stdio[3];
    this.lastPong = this.host.clock();
    this.bucket = { tokens: 100, at: this.host.clock() };
    this.outLines = { at: 0, n: 0 };
    try { os.setPriority(child.pid, 19); } catch { /* not allowed: only the CPU share suffers */ }
    let buf = '';
    pipe.setEncoding('utf8');
    pipe.on('error', () => {});
    pipe.on('data', (chunk) => {
      buf += chunk;
      let i;
      while (this.child === child && !this.killReason && (i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        this._line(line, child);
      }
      if (buf.length > MAX_LINE) { buf = ''; this._abuse('line over 512 KB'); }
    });
    for (const s of [child.stdout, child.stderr]) {
      s.setEncoding('utf8');
      s.on('error', () => {});
      s.on('data', (d) => {
        const t = this.host.clock();
        if (t - this.outLines.at > 1000) this.outLines = { at: t, n: 0 };
        if (++this.outLines.n > 20) return;
        for (const l of String(d).split('\n').slice(0, 5)) if (l.trim()) this.note('info', `stdout: ${l}`, null, true); // console only
      });
    }
    child.on('error', (err) => { if (this.child === child) this.note('err', `child error: ${err.message}`); });
    child.on('exit', (code, signal) => this._exited(child, code, signal));
    this._post({ type: 'init', apiVersion: 1, id: this.id, code: this.pkg.code, settings: this.settings(), testing: this.host.testing });
    clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this._tick(), this.host.timings.pingMs);
    this.pingTimer.unref();
    return true;
  }

  _post(msg) {
    const p = this.child && this.child.stdio[3];
    if (!p || p.destroyed || !p.writable) return false;
    try { p.write(`${JSON.stringify(msg)}\n`); } catch { return false; }
    return true;
  }

  _tick() {
    if (!this.child) return;
    // uploaded code runs only while the admin password and the uploads switch are on: checked at every ping
    let allowed = false; // fail closed: a throwing gate is "not allowed"
    if (this.bundled) allowed = true; else { try { allowed = this.host.uploadAllowed() === true; } catch { allowed = false; } }
    if (!allowed) { this.disable('the admin password or the uploads switch is off'); return; }
    const now = this.host.clock();
    if (now - this.lastPong > this.host.timings.pongTimeoutMs) { this._abuse('no answer to ping (hang)'); return; }
    if (process.platform === 'linux') {
      try {
        const pages = Number(fs.readFileSync(`/proc/${this.child.pid}/statm`, 'utf8').split(' ')[1]);
        this.rssMb = Math.round((pages * 4096) / 1048576);
        if (pages * 4096 > this.host.timings.rssLimitBytes) { this._abuse(`memory ${this.rssMb} MB over the limit`); return; }
      } catch { /* process just exited */ }
    }
    this._post({ type: 'ping', n: now });
  }

  // abuse = a crash, counted
  _abuse(why) {
    if (this.killReason || !this.child) return;
    this.killReason = why;
    this.note('err', `stopped: ${why}`);
    this._closeSockets();
    try { this.child.kill('SIGKILL'); } catch { /* gone */ }
  }

  _exited(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    this.exited = true;
    clearInterval(this.pingTimer);
    this._closeSockets();
    this.status = null;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('module stopped')); }
    this.pending.clear();
    if (!this.wanted) return;
    const now = this.host.now();
    this.crashes = this.crashes.filter((t) => now - t < this.host.timings.crashWindowMs);
    this.crashes.push(now);
    this.note('warn', `exited (${signal || code})${this.killReason ? `: ${this.killReason}` : ''}`);
    if (!this.bundled) this.host.log(`module ${this.id}: crashed`, 'warn', this.audit('module.crashed'));
    if (this.connectorId && this.host.registry) { try { this.host.registry.markUnavailable(this.connectorId); } catch { /* ignore */ } }
    if (this.crashes.length >= this.host.timings.maxCrashes) { this.disable(`${this.crashes.length} crashes in ${Math.round(this.host.timings.crashWindowMs / MIN)} minutes`); return; }
    const delay = Math.min(this.host.timings.backoffMaxMs, this.host.timings.backoffBaseMs * 2 ** (this.crashes.length - 1));
    this.state = 'backoff';
    this.restartTimer = setTimeout(() => { if (this.wanted && !this.child && this.state === 'backoff') this._spawn(); }, delay);
    this.restartTimer.unref();
  }

  disable(reason) {
    this.wanted = false;
    this.state = 'disabled';
    this.reason = reason;
    clearTimeout(this.restartTimer);
    this._detach();
    this.note('err', `disabled: ${reason}`, this.audit('module.disabled'));
    if (this.onDisable) { try { this.onDisable(reason); } catch { /* the owner's bookkeeping must not stop the disable */ } }
    if (this.bundled && this.onFallback) {
      this.host.log(`module ${this.id}: falling back to the built-in code`, 'warn', { code: 'module.fallback', params: { id: this.id } });
      try { this.onFallback(); } catch (err) { this.note('err', `fallback failed: ${err.message}`); }
    }
  }

  // structured event (docs/modules.md audit): id, version and the first 8 hex digits of the package hash, never more
  audit(code) { return { code, params: { id: this.id, version: this.manifest.version, sha8: String(this.pkg.sha256 || '').slice(0, 8) } }; }

  _violation(why) {
    const t = this.host.clock();
    if (this.violations === 0) this.vTimes = []; // reset from outside
    this.vTimes = this.vTimes.filter((x) => t - x < VIOLATION_WINDOW_MS);
    this.vTimes.push(t);
    this.violations = this.vTimes.length;
    this.note('warn', `rule violation: ${why}`);
    if (this.violations >= 3) this.disable('3 rule violations');
  }

  // --- messages from the child -----------------------------------------------

  _line(line, child) {
    if (this.child !== child || this.killReason) return;
    const t = this.host.clock();
    this.bucket.tokens = Math.min(100, this.bucket.tokens + ((t - this.bucket.at) / 1000) * 50);
    this.bucket.at = t;
    if (this.bucket.tokens < 1) { this._abuse('message flood'); return; }
    this.bucket.tokens -= 1;
    if (line.length > MAX_LINE) { this._abuse('line over 512 KB'); return; }
    let m;
    try { m = JSON.parse(line); } catch { this.note('warn', 'dropped a message that is not JSON'); return; }
    if (!isObj(m)) return;
    try { this._msg(m); } catch (err) { this.note('warn', `message ${String(m.type).slice(0, 20)} refused: ${err.message}`); }
  }

  _msg(m) {
    switch (m.type) {
      case 'pong': this.lastPong = this.host.clock(); break;
      case 'ready': this.state = 'running'; break;
      case 'log': this._log(m); break;
      case 'status': { const s = cleanStatus(m.status); if (s) this.status = s; else this.note('warn', 'dropped an invalid status'); break; }
      case 'publish': this._publish(m); break;
      case 'tcp.open': this._tcpOpen(m); break;
      case 'tcp.data': this._tcpData(m); break;
      case 'tcp.close': { const e = this.sockets.get(m.sid); if (e) { this.sockets.delete(m.sid); e.sock.destroy(); } break; }
      case 'http': this._httpReq(m); break;
      case 'res': { const p = this.pending.get(m.rid); if (p) { this.pending.delete(m.rid); clearTimeout(p.timer); if (m.ok) p.resolve(m.result); else p.reject(new Error(text(m.error, 300) ? m.error : 'failed')); } break; }
      default: break;
    }
  }

  // host-side log cap: 30 lines per minute whatever the runner does (a hostile child does not run the runner's counter)
  _log(m) {
    const t = this.host.clock();
    if (t - this.logWin.at >= MIN) {
      const dropped = this.logWin.dropped;
      this.logWin = { at: t, n: 0, dropped: 0 };
      if (dropped) this.note('warn', `${dropped} log lines dropped (30 per minute)`);
    }
    if (++this.logWin.n > 30) { this.logWin.dropped += 1; return; }
    this.note(['info', 'warn', 'err'].includes(m.level) ? m.level : 'info', strip(String(m.text).slice(0, 300)));
  }

  _publish(m) {
    const items = m.items;
    if (!Array.isArray(items) || items.length > MAX_ITEMS) throw new Error(`items must be a list of at most ${MAX_ITEMS}`);
    let clean;
    try { clean = items.map((it) => cleanItem(it, this.allowedCaps)); } catch (err) { throw new Error(`message dropped: ${err.message}`); }
    // entity cap and creation rate: a module that invents entities forever would fill the registry. The whole message is dropped, one warning a minute.
    const t = this.host.clock();
    const fresh = new Set(clean.map((it) => `${it.deviceId}|${it.channelIndex}|${it.field}`).filter((k) => !this.known.has(k)));
    if (fresh.size) {
      if (t - this.newWin.at >= MIN) this.newWin = { at: t, n: 0 };
      const over = this.known.size + fresh.size > MAX_ENTITIES ? `more than ${MAX_ENTITIES} entities` : !this.bundled && this.newWin.n + fresh.size > MAX_NEW_PER_MIN ? `more than ${MAX_NEW_PER_MIN} new entities per minute` : '';
      if (over) {
        if (t - this.capWarnAt >= MIN) { this.capWarnAt = t; this.note('warn', `publish dropped: ${over}`); }
        return;
      }
      this.newWin.n += fresh.size;
    }
    this.publishFn(clean, { full: m.full === true });
    for (const k of fresh) this.known.add(k);
    if (this.afterPublish) { try { this.afterPublish(); } catch { /* optional hook */ } }
  }

  // --- requests to the child ---------------------------------------------------

  _request(type, body, timeoutMs) {
    if (!this.child) return Promise.reject(new Error('module is not running'));
    return new Promise((resolve, reject) => {
      const rid = ++this.rid;
      const timer = setTimeout(() => { this.pending.delete(rid); reject(new Error('module did not answer in time')); }, timeoutMs);
      timer.unref();
      this.pending.set(rid, { resolve, reject, timer });
      if (!this._post({ type, rid, ...body })) { clearTimeout(timer); this.pending.delete(rid); reject(new Error('module is not running')); }
    });
  }

  // new settings: the module re-reads them and (Sigenergy) polls once before answering, at most 10 s
  async pushSettings() {
    for (const [sid, e] of [...this.sockets]) if (!this._grant('tcp', e.host, e.port)) this._drop(sid, e);
    if (!this.child) return; // a child that is still starting reads this message right after its init (same pipe, in order)
    await this._request('settings', { settings: this.settings() }, this.host.timings.settingsTimeoutMs).catch((err) => this.note('warn', `settings push: ${err.message}`));
  }

  _deviceKey(deviceId) {
    const dev = (this.settings().devices || []).find((d) => isObj(d) && d.id === deviceId);
    return dev && typeof dev.host === 'string' ? `${dev.host.toLowerCase()}:${Number(dev.port)}` : null;
  }

  // opens the webhook window of one device for one action; the guard reads `ownIds`, the host fills `authEn` from the device's answer
  _openHookWindow(win) {
    if (!this.bundled || !this.manifest.net.some((n) => n.guard === 'shelly-rpc')) throw new Error('no webhook window for this module');
    const key = this._deviceKey(win.deviceId);
    if (!key) throw new Error('unknown device');
    if (this.hooking.has(key)) throw new Error('a webhook setup for this device is already running');
    const { want } = win;
    if (want !== null && !(Array.isArray(want) && want.length <= 20 && want.every((w) => hookParamsOk('Webhook.Create', w)) && new Set(want.map((w) => w.name)).size === want.length)) throw new Error('bad webhook list');
    win.ownIds = new Set();
    win.authEn = null;
    this.hooking.set(key, win);
    return key;
  }

  // allowHosts: [{host, port}] reachable for THIS action only (the Shelly "Test" of a host that is not saved yet), with the manifest's grants and guards
  // hookWindow: { deviceId, want } lets THIS action manage that device's webhooks (shelly-rpc guard; bundled only)
  async action(name, args, { allowHosts = [], hookWindow = null } = {}) {
    if (typeof name !== 'string' || !(this.manifest.actions || []).some((a) => a.id === name)) throw new Error('unknown action');
    const key = hookWindow ? this._openHookWindow(hookWindow) : null;
    const grants = allowHosts.filter((h) => isObj(h) && typeof h.host === 'string' && HOST_RE.test(h.host) && Number.isInteger(h.port) && h.port >= 1 && h.port <= 65535)
      .flatMap((h) => this.manifest.net.map((n) => ({ proto: n.proto, host: h.host.toLowerCase(), port: h.port, guard: n.guard || null })));
    this.oneShot.push(...grants);
    try { return await this._request('action', { name, args: args === undefined ? null : args }, this.host.timings[hookWindow ? 'commandTimeoutMs' : 'requestTimeoutMs']); } finally {
      this.oneShot = this.oneShot.filter((g) => !grants.includes(g));
      if (hookWindow && this.hooking.get(key) === hookWindow) { this.hooking.delete(key); this.closedAt.set(key, this.host.clock()); }
    }
  }

  // only the proxy connector calls this, and only after the Arbiter policy
  command(entity, target) {
    if (!this.writes.length) throw new Error(`connector ${this.connectorId} accepts no commands`);
    if (NEVER.includes(entity.capability) || !this.writes.includes(entity.capability)) throw new Error(`capability ${entity.capability} not allowed for module ${this.id}`);
    const args = { deviceId: entity.deviceId, channelIndex: entity.channelIndex, field: entity.field, capability: entity.capability, value: target.value, target: JSON.parse(JSON.stringify(target)) };
    // shelly-rpc guard: this command opens the write window for its device's host until it is answered
    const wbGuard = this.manifest.net.some((n) => n.guard === 'sigenergy-wallbox');
    if (wbGuard) {
      const st = this.settings();
      if (entity.deviceId !== 'wallbox' || entity.channelIndex !== 0 || entity.field !== 'charging' || entity.capability !== 'switch') throw new Error('not controllable');
      if (typeof target.value !== 'boolean') throw new Error('wallbox: value must be true or false');
      if (st.wallboxControl !== true) throw new Error('wallbox: control is off');
      if (this.wbWindow) throw new Error('wallbox: another command is running');
      this.wbWindow = { expect: target.value ? 0 : 1, used: false };
    }
    const key = this._deviceKey(entity.deviceId);
    if (key) this.writing.set(key, (this.writing.get(key) || 0) + 1);
    // the child's worst case is a queued poll plus write retries plus the re-read: longer than an admin action, so a slow success is not reported as a failure
    return this._request('command', { args }, this.host.timings.commandTimeoutMs).then(
      // the child's answer is untrusted: the Arbiter binds `path` into SQLite, so it is always a short clean string
      (r) => ({ path: (r && typeof r.path === 'string' && strip(r.path).slice(0, 64)) || 'module' }),
      (e) => { throw new Error(strip((e && e.message) || 'failed').slice(0, 200)); },
    ).finally(() => {
      if (wbGuard) this.wbWindow = null;
      if (!key) return;
      const n = (this.writing.get(key) || 1) - 1;
      if (n > 0) this.writing.set(key, n); else { this.writing.delete(key); this.closedAt.set(key, this.host.clock()); }
    });
  }

  // --- network proxy -----------------------------------------------------------

  _grant(proto, host, port) {
    const h = String(host).toLowerCase();
    const is = (g) => g.proto === proto && g.host === h && g.port === port;
    return allowlist(this.manifest, this.grantSettings()).find(is) || this.oneShot.find(is) || null;
  }

  async _target(proto, host, port) {
    if (typeof host !== 'string' || !HOST_RE.test(host)) throw Object.assign(new Error('bad host'), { code: 'EDENIED' });
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('bad port'), { code: 'EDENIED' });
    const grant = this._grant(proto, host, port);
    if (!grant) throw Object.assign(new Error('host and port are not in the module settings'), { code: 'EDENIED' });
    if ([...RESERVED_PORTS, ...this.host.reservedPorts()].includes(port)) throw Object.assign(new Error('port is reserved'), { code: 'EDENIED' });
    const { address } = await this.host.lookup(host); // resolved once: the connection goes to this IP, not to the name (DNS rebinding)
    if (!this.host.allowLoopback && !(await this.host.addressAllowed(address))) throw Object.assign(new Error('address is not a private LAN address of another device'), { code: 'EDENIED' });
    return { ip: address, grant };
  }

  _res(rid, ok, extra) {
    const p = this.child && this.child.stdio[3];
    if (p && p.writableLength > 1024 * 1024) { // the module does not read its replies: answer small, do not pile up more in our memory
      this.note('warn', 'reply replaced: the module does not read its messages');
      this._post({ type: 'res', rid, ok: false, error: 'reply backlog', code: 'EBACKLOG' });
      return;
    }
    this._post({ type: 'res', rid, ok, ...extra });
  }

  async _tcpOpen(m) {
    const child = this.child; // taken BEFORE the first await: a stop or crash in between must not let this open land on the next child
    let held = false;
    const release = () => { if (held) { held = false; this.opening -= 1; } };
    const answer = (ok, extra) => { if (this.child === child) this._res(m.rid, ok, extra); };
    try {
      if (this.sockets.size + this.opening >= 8) throw Object.assign(new Error('too many sockets'), { code: 'ELIMIT' });
      this.opening += 1; // counted until the connect has finished: pending connects are sockets too
      held = true;
      const t = await this._target('tcp', m.host, m.port);
      if (this.child !== child) { release(); return; }
      const wait = Math.min(10000, Number.isInteger(m.timeoutMs) && m.timeoutMs > 0 ? m.timeoutMs : 10000);
      const sock = net.connect({ host: t.ip, port: m.port });
      this.connecting.add(sock);
      const timer = setTimeout(() => sock.destroy(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })), wait);
      const settled = () => { clearTimeout(timer); this.connecting.delete(sock); release(); };
      sock.once('close', settled);
      sock.once('error', (err) => { settled(); sock.destroy(); answer(false, { error: `connect failed: ${err.message}`.slice(0, 200), code: err.code || 'ECONNECT' }); });
      sock.once('connect', () => {
        settled();
        sock.removeAllListeners('error');
        sock.on('error', () => {});
        if (this.child !== child) { sock.destroy(); return; }
        if (this.sockets.size >= 8) { sock.destroy(); answer(false, { error: 'too many sockets', code: 'ELIMIT' }); return; }
        sock.setNoDelay(true);
        sock.setKeepAlive(true, 10000);
        const sid = ++this.sid;
        const e = { sock, host: m.host.toLowerCase(), port: m.port, guard: t.grant.guard, pending: Buffer.alloc(0), win: { at: this.host.clock(), inb: 0, outb: 0 } };
        this.sockets.set(sid, e);
        sock.on('data', (d) => this._fromDevice(sid, e, d));
        sock.on('close', () => { if (this.sockets.get(sid) === e) { this.sockets.delete(sid); this._post({ type: 'tcp.close', sid }); } });
        this._res(m.rid, true, { result: { sid } });
      });
    } catch (err) { release(); answer(false, { error: String(err.message).slice(0, 200), code: err.code || 'EDENIED' }); }
  }

  // the host ends a socket (guard, limits, revoked allowlist): the module is told, so its onClose fires
  _drop(sid, e) {
    if (this.sockets.get(sid) !== e) return;
    this.sockets.delete(sid);
    e.sock.destroy();
    this._post({ type: 'tcp.close', sid });
  }

  _rate(e, dir, n) {
    const t = this.host.clock();
    if (t - e.win.at > MIN) e.win = { at: t, inb: 0, outb: 0 };
    e.win[dir] += n;
    return e.win[dir] <= 4 * 1024 * 1024;
  }

  _fromDevice(sid, e, d) {
    if (!this._rate(e, 'inb', d.length)) { this._drop(sid, e); this._violation('more than 4 MB per minute from a device'); return; }
    const p = this.child && this.child.stdio[3];
    if (p && p.writableLength > 1024 * 1024) { this._drop(sid, e); this.note('warn', 'device socket closed: the module does not read its data'); return; }
    for (let i = 0; i < d.length; i += 16384) this._post({ type: 'tcp.data', sid, b64: d.subarray(i, i + 16384).toString('base64') });
  }

  _tcpData(m) {
    const e = this.sockets.get(m.sid);
    if (!e) return;
    const b = Buffer.from(String(m.b64), 'base64');
    if (b.length > 16384) throw new Error('data message over 16 KB');
    if (!this._rate(e, 'outb', b.length)) { this._drop(m.sid, e); this._violation('more than 4 MB per minute to a device'); return; }
    if (e.guard === 'modbus-read' || e.guard === 'sigenergy-wallbox') {
      const wb = e.guard === 'sigenergy-wallbox';
      const g = modbusReadGuard(Buffer.concat([e.pending, b]), wb ? (f) => wallboxWriteGuard(f, this.settings(), this.wbWindow) : null);
      for (const f of g.frames) e.sock.write(f);
      e.pending = g.rest;
      if (g.bad) { this._drop(m.sid, e); this._violation(`modbus guard: ${g.why}`); }
      return;
    }
    e.sock.write(b);
  }

  async _httpReq(m) {
    const child = this.child;
    let counted = false;
    try {
      const r = m.req;
      if (!isObj(r)) throw new Error('bad request');
      if (!['GET', 'POST', 'PUT'].includes(r.method)) throw new Error('method not allowed');
      if (typeof r.path !== 'string' || !r.path.startsWith('/') || r.path.length > 512 || /[\u0000- \u007f]/.test(r.path)) throw new Error('bad path');
      const headers = {};
      let hsize = 0;
      for (const [k, v] of Object.entries(isObj(r.headers) ? r.headers : {})) {
        const key = k.toLowerCase();
        if (!['content-type', 'authorization', 'accept'].includes(key) || typeof v !== 'string' || /[\r\n]/.test(v)) throw new Error('header not allowed');
        hsize += key.length + v.length + 4;
        headers[key] = v;
      }
      if (hsize > 2048) throw new Error('headers over 2 KB');
      const body = r.body === undefined || r.body === null ? null : r.body;
      if (body !== null && (typeof body !== 'string' || Buffer.byteLength(body) > 64 * 1024)) throw new Error('body must be a text of at most 64 KB');
      // per-module limits: 4 requests in flight, 4 MB per minute (request and answer bytes). A refusal is not a violation: a slow device is not an attack.
      const clock = this.host.clock();
      if (clock - this.httpWin.at >= MIN) this.httpWin = { at: clock, n: 0 };
      if (this.httpActive >= MAX_HTTP_INFLIGHT) throw Object.assign(new Error('too many requests in flight'), { code: 'ELIMIT' });
      if (this.httpWin.n >= this.host.timings.httpBytesPerMin) throw Object.assign(new Error('http budget of 4 MB per minute used up'), { code: 'ELIMIT' });
      this.httpActive += 1;
      counted = true;
      const t = await this._target('http', r.host, r.port);
      if (this.child !== child) throw new Error('module stopped');
      const key = `${r.host.toLowerCase()}:${r.port}`;
      const win = this.hooking.get(key) || null; // taken before sending: the answer is judged by the window the request passed
      let method = ''; // rpc method of a guarded POST
      if (t.grant.guard) {
        if (t.grant.guard !== 'shelly-rpc') throw new Error(`guard ${t.grant.guard} is not available in this version`);
        const why = shellyRpcGuard(r, (this.writing.get(key) || 0) > 0, win);
        if (!why && r.method === 'POST') method = JSON.parse(r.body).method;
        if (why) {
          // a valid write or webhook call that arrives just after its window closed (timed out, the child kept retrying) is a late retry, not an attack
          const late = (why === NO_CMD || why === NO_HOOK) && this.host.clock() - (this.closedAt.get(key) || -Infinity) < WRITE_GRACE_MS;
          if (!late) this._violation(`shelly-rpc guard: ${why}`);
          throw Object.assign(new Error(`shelly-rpc guard: ${why}`), { code: 'EDENIED' });
        }
      }
      const timeoutMs = Math.min(10000, Number.isInteger(r.timeoutMs) && r.timeoutMs > 0 ? r.timeoutMs : 5000);
      this.httpWin.n += (body === null ? 0 : Buffer.byteLength(body)) + r.path.length + 200;
      const out = await new Promise((resolve, reject) => {
        const req = http.request({ host: t.ip, port: r.port, method: r.method, path: r.path, headers: { ...headers, host: r.port === 80 ? r.host : `${r.host}:${r.port}`, ...(body !== null ? { 'content-length': Buffer.byteLength(body) } : {}) }, timeout: timeoutMs }, (res) => {
          const chunks = [];
          let n = 0;
          res.on('data', (c) => { n += c.length; if (n > 256 * 1024) { req.destroy(new Error('response over 256 KB')); return; } chunks.push(c); });
          res.on('end', () => resolve({ status: res.statusCode, headers: Object.fromEntries(Object.entries(res.headers).filter(([, v]) => typeof v === 'string').slice(0, 30).map(([k, v]) => [k, v.slice(0, 512)])), body: Buffer.concat(chunks).toString('utf8') }));
          res.on('error', reject);
          res.on('close', () => reject(new Error('connection closed'))); // no-op after 'end'
        });
        this.httpReqs.add(req);
        const deadline = setTimeout(() => req.destroy(new Error('request deadline')), this.host.timings.httpDeadlineMs); // the timeout option is idle-only: a trickling answer would hold a slot
        deadline.unref();
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', reject);
        req.on('close', () => { clearTimeout(deadline); this.httpReqs.delete(req); });
        req.end(body);
      });
      this.httpWin.n += Buffer.byteLength(out.body);
      // the child never sees foreign webhooks, also when the window has closed meanwhile (401 = the digest challenge)
      if (method === 'Webhook.List' && out.status !== 401) Object.assign(out, { headers: {}, body: ownHookList(out.body, win) });
      // the device's own word on its password, not the child's
      if (method === 'Shelly.GetDeviceInfo' && out.status === 200 && win && this.hooking.get(key) === win) {
        try { win.authEn = JSON.parse(out.body).result.auth_en === true; } catch { win.authEn = false; }
      }
      replyTo(this, child, m.rid, true, { result: out });
    } catch (err) { replyTo(this, child, m.rid, false, { error: String(err.message).slice(0, 200), code: err.code || 'EHTTP' }); } finally { if (counted) this.httpActive -= 1; }
  }

  // --- views ---------------------------------------------------------------------

  health() {
    const s = this.status;
    if (this.state === 'disabled') return { status: 'error', message: this.reason, failures: 0 };
    if (!s && this.state === 'backoff') return { status: 'unreachable', message: 'module not running', failures: 0 };
    if (!s) return { status: 'unknown', message: '', failures: 0 };
    return { status: s.health, message: s.message, failures: Number(s.details.failures) || 0 };
  }

  view() {
    const m = this.manifest;
    const st = this.settings();
    return {
      id: this.id, connectorId: this.connectorId, bundled: this.bundled, version: m.version, sha256: this.pkg.sha256, name: m.name, description: m.description, icon: m.icon || null,
      state: this.state, reason: this.reason, pid: this.child ? this.child.pid : null, rssMb: this.rssMb, crashes: this.crashes.length, violations: this.violations,
      health: this.health(), details: this.status ? this.status.details : {}, logs: this.logs.slice(-20),
      permissions: { ...(({ reads, writes, secrets }) => ({ reads, writes, secrets }))(permissions(m)), hosts: allowlist(m, this.grantSettings()).map(({ proto, host, port, guard }) => ({ proto, host, port, guard })) },
    };
  }
}

function createModuleHost({ registry = null, log = () => {}, now = Date.now, clock = Date.now, allowLoopback = false, testing = null, timings = {}, runner = RUNNER, reservedPorts = () => [], uploadAllowed = () => true, hcuHost = '', lookup = (h) => dns.promises.lookup(h), isLan = null, selfPeer = null } = {}) {
  const host = {
    registry, log, now, clock, allowLoopback: allowLoopback === true, testing: testing || {}, runner, reservedPorts, lookup, uploadAllowed,
    timings: { pingMs: 5000, pongTimeoutMs: 10000, rssLimitBytes: 128 * 1024 * 1024, backoffBaseMs: 1000, backoffMaxMs: 60000, crashWindowMs: 10 * MIN, maxCrashes: 5, settingsTimeoutMs: 10000, requestTimeoutMs: 20000, commandTimeoutMs: 45000, httpDeadlineMs: HTTP_DEADLINE_MS, httpBytesPerMin: HTTP_BYTES_PER_MIN, ...timings },
    // --permission is stable from Node 22.13; older Node (flag missing) cannot sandbox, so no module starts there
    permissionSupported: () => process.allowedNodeEnvironmentFlags.has('--permission'),
    // what a self-check pass is bound to: the runner file, the exact spawn arguments and whether the parent is root. A pass for another binding proves nothing.
    binding: () => {
      let runnerHash = '';
      try { runnerHash = sha256(fs.readFileSync(host.runner)); } catch { /* unreadable runner: a binding that never matches a stored one */ }
      return sha256([runnerHash, JSON.stringify(host.args()), String(typeof process.getuid === 'function' && process.getuid() === 0)].join('\n'));
    },
    args: () => ['--permission', `--allow-fs-read=${runner}`, '--max-old-space-size=64', '--disallow-code-generation-from-strings', '--no-addons', runner],
    async addressAllowed(ip) {
      const lan = isLan || require('../web/user').isLanAddress;
      const self = selfPeer || require('../web/admin').selfPeer;
      const a = String(ip).replace(/^::ffff:/i, '');
      if (!lan(a) || self(a) || a === '::1' || /^127\./.test(a) || a === '0.0.0.0') return false;
      if (hcuHost) { try { if ((await lookup(hcuHost)).address === a) return false; } catch { /* unknown HCU address: nothing to compare */ } }
      return true;
    },
  };
  const mods = new Map();

  const add = (opts) => {
    const old = mods.get(opts.pkg.manifest.id);
    if (old) old.stop();
    const inst = new ModuleInstance(host, opts);
    mods.set(inst.id, inst);
    return inst;
  };

  // The delegate a connector keeps in `remote` (SigenergyConnector). Entity ids stay the same: the connector id is kept.
  function remote(id, hooks) {
    const inst = add({ pkg: loadBuiltin(id), connectorId: id, ...hooks });
    return {
      start: () => inst.start(),
      stop: () => inst.stop(),
      health: (deviceId) => (deviceId === undefined ? inst.health() : (inst.status && inst.status.items[deviceId]) || (inst.state === 'backoff' ? { status: 'unreachable', message: 'module not running', failures: 0 } : { status: 'unknown', message: '', failures: 0 })), // no id: the module; with an id: that device
      running: () => inst.state === 'running',
      reset: () => inst.reset(), // an explicit owner start (switchBuiltin) clears an earlier disable
      calls: () => {
        const t = inst.status && inst.status.table;
        return t ? t.rows.map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i]]))) : [];
      },
      detail: (k) => (inst.status ? inst.status.details[k] : undefined),
      reconfigure: () => inst.pushSettings(),
      action: (name, args, opts) => inst.action(name, args, opts),
      command: (entity, target) => inst.command(entity, target), // the Arbiter router only (ShellyConnector.send)
      instance: inst,
    };
  }

  // { id, writes, status, send } only when the manifest has writes: a read-only module still answers "accepts no commands"
  const proxyConnector = (id) => {
    const inst = mods.get(id);
    if (!inst) return null;
    const c = { id: inst.connectorId, status: () => ({ connected: inst.state === 'running' }) };
    if (inst.writes.length) { c.writes = [...inst.writes]; c.send = (entity, target) => inst.command(entity, target); }
    return c;
  };

  // Self-check: a probe child with the production flags; booleans and the Node version only, never file contents.
  async function selfcheck({ paths = ['/TOKEN'] } = {}) {
    const base = { at: now(), node: process.version, permissionFlag: host.permissionSupported(), binding: host.binding() };
    if (!base.permissionFlag) return { ...base, passed: false, checks: {} };
    const opts = { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: {}, cwd: '/' };
    const root = typeof process.getuid === 'function' && process.getuid() === 0;
    if (root) { opts.uid = 65534; opts.gid = 65534; }
    const child = spawn(process.execPath, host.args(), opts);
    child.stdout.resume(); child.stderr.resume();
    let prio = false;
    try { os.setPriority(child.pid, 19); prio = true; } catch { /* not allowed */ }
    const exited = new Promise((r) => child.on('exit', (code, signal) => r(signal)));
    let result = null;
    try {
      result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('probe timeout')), 8000);
        child.stdio[3].setEncoding('utf8');
        child.stdio[3].on('data', (d) => { try { const m = JSON.parse(String(d).split('\n')[0]); if (m.type === 'probe.result') { clearTimeout(timer); resolve(m.result); } } catch { /* partial */ } });
        child.stdio[3].on('error', () => {});
        child.on('exit', () => { clearTimeout(timer); reject(new Error('probe child exited')); });
        child.stdio[3].write(`${JSON.stringify({ type: 'probe', paths })}\n`);
      });
    } catch { /* result stays null: the check fails */ }
    child.kill('SIGKILL');
    const signal = await Promise.race([exited, new Promise((r) => setTimeout(() => r(null), 3000))]);
    const checks = result ? {
      permissionActive: result.permission, tokenAndDataReadDenied: result.tokenReadDenied, runnerReadAllowed: result.runnerReadAllowed, childProcessDenied: result.childProcessDenied,
      workerDenied: result.workerDenied, fsWriteDenied: result.fsWriteDenied, builtinModuleAbsent: result.builtinModuleAbsent, heapLimited: result.heapLimited,
      childUnprivileged: root ? result.uid === 65534 : null, killObserved: signal === 'SIGKILL', priorityLowered: prio,
    } : { probeRan: false };
    const required = ['permissionActive', 'tokenAndDataReadDenied', 'runnerReadAllowed', 'childProcessDenied', 'workerDenied', 'fsWriteDenied', 'builtinModuleAbsent', 'heapLimited', 'killObserved'];
    // childUnprivileged: false = the child runs with the plugin's own uid (the parent is not root): shown as a warning, it does not fail the check
    return { ...base, parentRoot: root, childUnprivileged: root ? checks.childUnprivileged === true : false, passed: Boolean(result) && required.every((k) => checks[k] === true) && checks.childUnprivileged !== false, checks };
  }

  return {
    host, add, remote, proxyConnector, selfcheck,
    get: (id) => mods.get(id) || null,
    list: () => [...mods.values()].map((i) => i.view()),
    stopAll: () => { for (const i of mods.values()) i.stop(); },
    remove: (id) => { const i = mods.get(id); if (i && !i.bundled) { i.stop(); mods.delete(id); } },
    // an uploaded module is meant to run (starting, running or waiting to restart): 8820/8821 then refuse self peers
    uploadedRunning: () => [...mods.values()].some((i) => !i.bundled && i.wanted && i.state !== 'disabled' && i.state !== 'stopped'),
  };
}

module.exports = { createModuleHost, cleanItem, cleanStatus, modbusReadGuard, wallboxWriteGuard, shellyRpcGuard, ownHookList, RUNNER };
