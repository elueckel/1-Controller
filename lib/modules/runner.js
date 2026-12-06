'use strict';

// Module runner: the ONLY place module code is compiled and run (CLAUDE.md: the parent never evaluates it).
// Started by lib/modules/host.js as `node --permission --allow-fs-read=<this file> ... runner.js` with env {}, stdio fd 3 = message pipe.
// Builtins only: no requires from lib/. Protocol: newline-delimited JSON on fd 3 (docs/modules.md).
// The hardening below is a speed bump, not a boundary (Node 22 has no network permission); the boundary is --permission + the host's proxy rules.

const net = require('node:net');
const vm = require('node:vm');

const pipe = new net.Socket({ fd: 3, readable: true, writable: true });
pipe.on('error', () => process.exit(1));
pipe.on('close', () => process.exit(0)); // parent gone or restarted (EOF): no orphans
const out = (msg) => { try { pipe.write(`${JSON.stringify(msg)}\n`); } catch { process.exit(1); } };
const errText = (e) => String((e && e.message) || e).slice(0, 300);

process.on('uncaughtException', (e) => { out({ type: 'log', level: 'err', text: `uncaught: ${errText(e)}` }); setTimeout(() => process.exit(1), 20); });
process.on('unhandledRejection', (e) => { out({ type: 'log', level: 'err', text: `unhandled rejection: ${errText(e)}` }); setTimeout(() => process.exit(1), 20); });

function harden() {
  // kill/_kill/abort: a speed bump against signalling other processes of the same uid (process.reallyExit stays: process.exit needs it)
  for (const k of ['binding', '_linkedBinding', 'dlopen', 'getBuiltinModule', 'mainModule', 'openStdin', 'kill', '_kill', 'abort']) {
    try { delete process[k]; } catch { /* kept */ }
    if (k in process) { try { Object.defineProperty(process, k, { value: undefined, configurable: true }); } catch { /* kept */ } }
  }
  for (const k of ['fetch', 'WebSocket', 'EventSource']) { try { Object.defineProperty(globalThis, k, { value: undefined, configurable: true, writable: true }); } catch { /* kept */ } }
}

// Self-check probe (POST /api/v1/modules/selfcheck): booleans only, never file contents.
function probe(paths) {
  const fs = require('node:fs');
  const denied = (fn) => { try { fn(); return false; } catch (e) { return Boolean(e) && e.code === 'ERR_ACCESS_DENIED'; } };
  const perm = typeof process.permission === 'object' && process.permission !== null;
  const has = (p) => { try { return perm && process.permission.has('fs.read', p); } catch { return true; } };
  const worker = require('node:worker_threads');
  harden();
  return {
    permission: perm,
    tokenReadDenied: perm && paths.every((p) => !has(p) && denied(() => fs.statSync(p))),
    runnerReadAllowed: has(__filename),
    childProcessDenied: perm && denied(() => require('node:child_process').spawnSync('true')),
    workerDenied: perm && denied(() => new worker.Worker('0', { eval: true })),
    fsWriteDenied: perm && denied(() => fs.writeFileSync('/ac-probe-no-such-dir/x', 'x')),
    builtinModuleAbsent: typeof process.getBuiltinModule !== 'function' && typeof process.binding !== 'function',
    heapLimited: require('node:v8').getHeapStatistics().heap_size_limit < 400 * 1024 * 1024,
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    node: process.version,
  };
}

function makeApi(init, send) {
  let settings = init.settings;
  const handlers = { settings: null, command: null, actions: new Map() };
  const sockets = new Map(); // sid -> { onData, onClose, queue, closed }
  const pending = new Map(); // rid -> { resolve, reject }
  let rid = 0;
  const ask = (type, body) => new Promise((resolve, reject) => { rid += 1; pending.set(rid, { resolve, reject }); send({ type, rid, ...body }); });
  let logWindow = Date.now();
  let logCount = 0;
  const api = {
    apiVersion: 1,
    id: init.id,
    testing: Object.freeze({ ...(init.testing || {}) }), // set only by tests through the host constructor
    now: () => Date.now(),
    settings: () => settings,
    onSettings: (fn) => { handlers.settings = fn; },
    publish: (items, opts) => send({ type: 'publish', items, full: Boolean(opts && opts.full) }),
    status: (obj) => send({ type: 'status', status: obj }),
    onCommand: (fn) => { handlers.command = fn; },
    onAction: (name, fn) => { handlers.actions.set(String(name), fn); },
    http: (req) => ask('http', { req }),
    log: (level, text) => {
      const now = Date.now();
      if (now - logWindow > 60000) { logWindow = now; logCount = 0; }
      if (++logCount > 30) return;
      send({ type: 'log', level: ['info', 'warn', 'err'].includes(level) ? level : 'info', text: String(text).slice(0, 300) });
    },
    tcp: {
      async connect({ host, port, timeoutMs }) {
        const { sid } = await ask('tcp.open', { host, port, timeoutMs });
        const entry = { onData: null, onClose: null, queue: [], closed: false };
        sockets.set(sid, entry);
        return {
          write(buf) {
            if (entry.closed) throw new Error('socket closed');
            const b = Buffer.from(buf);
            for (let i = 0; i < b.length; i += 16384) send({ type: 'tcp.data', sid, b64: b.subarray(i, i + 16384).toString('base64') });
          },
          onData(cb) { entry.onData = cb; for (const c of entry.queue.splice(0)) cb(c); },
          onClose(cb) { entry.onClose = cb; if (entry.closed) cb(); },
          close() { if (!entry.closed) { entry.closed = true; send({ type: 'tcp.close', sid }); sockets.delete(sid); } },
        };
      },
    },
  };
  const reply = (m, run) => Promise.resolve().then(run).then(
    (result) => send({ type: 'res', rid: m.rid, ok: true, result: result === undefined ? null : result }),
    (e) => send({ type: 'res', rid: m.rid, ok: false, error: errText(e) }));
  const onMessage = (m) => {
    switch (m.type) {
      case 'ping': send({ type: 'pong', n: m.n }); break;
      case 'settings': settings = m.settings; reply(m, () => handlers.settings && handlers.settings(settings)); break;
      case 'command': reply(m, () => { if (!handlers.command) throw new Error('module accepts no commands'); return handlers.command(m.args); }); break;
      case 'action': reply(m, () => { const f = handlers.actions.get(m.name); if (!f) throw new Error('unknown action'); return f(m.args); }); break;
      case 'res': { const p = pending.get(m.rid); if (p) { pending.delete(m.rid); if (m.ok) p.resolve(m.result); else p.reject(Object.assign(new Error(String(m.error || 'failed')), { code: m.code })); } break; }
      case 'tcp.data': { const s = sockets.get(m.sid); if (s) { const b = Buffer.from(String(m.b64), 'base64'); if (s.onData) s.onData(b); else s.queue.push(b); } break; }
      case 'tcp.close': { const s = sockets.get(m.sid); if (s) { s.closed = true; sockets.delete(m.sid); if (s.onClose) s.onClose(); } break; }
      case 'stop': process.exit(0); break;
      default: break;
    }
  };
  return { api, onMessage };
}

let state = null;
function onLine(line) {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (state) { state.onMessage(m); return; }
  if (m.type === 'probe') { out({ type: 'probe.result', result: probe(Array.isArray(m.paths) ? m.paths.map(String) : []) }); return; }
  if (m.type !== 'init') return;
  harden();
  state = makeApi(m, out);
  const { api } = state;
  const realLog = (lv) => (...a) => api.log(lv, a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  globalThis.console = { log: realLog('info'), info: realLog('info'), warn: realLog('warn'), error: realLog('err'), debug: () => {} };
  try {
    const mod = { exports: {} };
    vm.compileFunction(String(m.code), ['module', 'exports'], { filename: 'module.js' })(mod, mod.exports);
    if (typeof mod.exports !== 'function') throw new Error('module.exports must be a function (api) => {}');
    Promise.resolve(mod.exports(api)).then(() => out({ type: 'ready' }), (e) => { out({ type: 'log', level: 'err', text: `start failed: ${errText(e)}` }); setTimeout(() => process.exit(1), 20); });
  } catch (e) {
    out({ type: 'log', level: 'err', text: `load failed: ${errText(e)}` });
    setTimeout(() => process.exit(1), 20);
  }
}

let buf = '';
pipe.setEncoding('utf8');
pipe.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line) onLine(line); }
});
