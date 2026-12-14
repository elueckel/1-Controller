'use strict';
// Fixes from the three reviews of the module runtime, Shelly and alerts code. Deny / failure cases first in every block.
// Most blocks drive the host's internals directly with a fake child pipe (no process); only the runner hardening and the self-check binding
// start the real runner (skipped without --permission). After an interrupted run: `pgrep -fl modules/runner.js` and kill leftovers.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { createModuleHost, cleanItem, cleanStatus, modbusReadGuard, shellyRpcGuard } = require('../lib/modules/host');
const { validatePackage, loadBuiltin, permissions } = require('../lib/modules/package');
const { createUploads, UploadError, MAX_STORE } = require('../lib/modules/uploads');
const { createGate, createModulesRoutes, readState } = require('../lib/web/modulesRoutes');
const { ShellyClient } = { ShellyClient: require('../lib/connectors/shelly/ShellyClient') };
const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
const { SigenergyConnector } = require('../lib/connectors/sigenergy/SigenergyConnector');
const { Alerts } = require('../lib/core/alerts');

const PERMISSION = process.allowedNodeEnvironmentFlags.has('--permission');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, what, ms = 8000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) assert.fail(`timeout waiting for ${what}`); await sleep(20); } };
const field = (key, type, extra = {}) => ({ key, type, label: { de: key, en: key }, ...extra });
const MIN = 60000;

const mk = (id, { writes = [], reads = ['power'], bundled = false, guard, fields } = {}) => ({
  ...validatePackage({
    format: 'ac-module', apiVersion: 1,
    manifest: {
      id, version: '1.0.0', apiVersion: 1, name: { de: id, en: id }, description: { de: 'Test', en: 'Test' }, reads, writes,
      net: [{ proto: 'tcp', host: 'host', port: 'port' }, { proto: 'http', host: 'host', port: 'httpPort', ...(guard ? { guard } : {}) }],
      settings: { fields: fields || [field('host', 'host'), field('port', 'port'), field('httpPort', 'port')] },
    },
    code: "'use strict'; module.exports = () => {};",
  }, { bundled }),
  bundled,
});

// a child that is only a pipe: what the host posts to it is recorded
const fakeChild = () => {
  const posted = [];
  const pipe = { destroyed: false, writable: true, writableLength: 0, write(s) { posted.push(JSON.parse(s)); return true; } };
  return { stdio: [null, null, null, pipe], pid: 1, killed: false, kill() { this.killed = true; }, posted, pipe };
};
let T = 1000000; // injected host clock
const hosts = [];
const mkHost = (o = {}) => { const h = createModuleHost({ log: () => {}, clock: () => T, now: () => T, allowLoopback: true, lookup: async () => ({ address: '127.0.0.1' }), ...o, timings: { backoffBaseMs: 1e7, backoffMaxMs: 1e7, ...(o.timings || {}) } }); hosts.push(h); return h; };
const addInst = (h, pkg, settings = { host: '127.0.0.1', port: 5020, httpPort: 5080 }, extra = {}) => h.add({ pkg, connectorId: pkg.bundled ? pkg.manifest.id : `x-${pkg.manifest.id}`, settings: () => settings, publish: () => {}, ...extra });
const withChild = (inst) => { const c = fakeChild(); inst.child = c; return c; };

(async () => {
  // ---------------------------------------------------------------- L1 modbus: a write hidden behind a read header
  {
    const frame = (fc, len = 6, total = 6 + len) => { const b = Buffer.alloc(total); b.writeUInt16BE(1, 0); b.writeUInt16BE(len, 4); b[6] = 1; b[7] = fc; return b; };
    // 24 bytes: MBAP length 18, FC03 header, then a complete FC06 write frame (12 bytes) as the "payload"
    const smuggle = frame(3, 18, 24);
    const tail = frame(6); tail.writeUInt16BE(0x1234, 8); tail.writeUInt16BE(0x0001, 10);
    tail.copy(smuggle, 12);
    assert.strictEqual(smuggle.length, 24);
    const g = modbusReadGuard(smuggle);
    assert.strictEqual(g.bad, true, 'a read header with length 18 is refused');
    assert.strictEqual(g.frames.length, 0, 'nothing of it is forwarded');
    for (const len of [2, 7, 254]) assert.strictEqual(modbusReadGuard(frame(3, len)).bad, true, `length ${len}`);
    assert.strictEqual(modbusReadGuard(frame(3)).frames.length, 1, 'a normal read request (length 6) passes');
  }

  // ---------------------------------------------------------------- L2 shelly-rpc guard: canonical bodies, no throw
  {
    for (const bad of [null, undefined, 'x', 5, [], true]) assert.strictEqual(typeof shellyRpcGuard(bad, true), 'string', `refusal for ${String(bad)}`);
    const body = (s) => ({ method: 'POST', path: '/rpc', body: s });
    const ok = '{"id":1,"method":"Switch.GetStatus","params":{"id":0}}';
    assert.strictEqual(shellyRpcGuard(body(ok), false), null);
    assert.match(shellyRpcGuard(body('{"id":1, "method":"Switch.GetStatus","params":{"id":0}}'), false), /canonical/, 'whitespace');
    assert.match(shellyRpcGuard(body('{"id":1,"method":"Switch.GetStatus","params":{"id":0},"params":{"id":1}}'), false), /canonical/, 'duplicate key');
    assert.match(shellyRpcGuard(body('{"id":1,"method":"Switch.Set","params":{"id":0,"on":true},"method":"Switch.GetStatus"}'), true), /canonical/, 'duplicate method');
    assert.strictEqual(shellyRpcGuard(body('{"id":1,"method":"Switch.Set","params":{"id":0,"on":true}}'), true), null, 'the canonical write inside a window');
  }

  // ---------------------------------------------------------------- L9 boundary text: control and bidi characters, __proto__
  {
    const caps = new Set(['power']);
    const it = { deviceId: 'a', channelIndex: 0, field: 'f', capability: 'power', name: 'N', value: 1 };
    assert.throws(() => cleanItem({ ...it, name: '‮​' }, caps), /bad name/, 'a name of only invisible characters');
    const c = cleanItem({ ...it, name: 'Ke‮ttle\u0007', room: 'R⁦oom', unit: 'k‏W', value: 'on\u0000', attrs: { x: 'a‮b' } }, caps);
    assert.deepStrictEqual([c.name, c.room, c.unit, c.value, c.attrs.x], ['Kettle', 'Room', 'kW', 'on', 'ab']);
    const st = cleanStatus(JSON.parse('{"health":"ok","items":{"__proto__":{"status":"ok"},"constructor":{"status":"auth"},"a":{"status":"ok"}},"details":{"__proto__":1,"k":2}}'));
    assert.strictEqual(Object.getPrototypeOf(st.items), null);
    assert.ok(!Object.hasOwn(st.items, '__proto__'), '__proto__ is not a key');
    assert.deepStrictEqual(Object.keys(st.items).sort(), ['a', 'constructor']);
    assert.deepStrictEqual(Object.keys(st.details), ['k']);
    const h = mkHost();
    const inst = addInst(h, mk('protoitem'));
    inst.status = cleanStatus({ health: 'ok', items: {} });
    assert.strictEqual(inst.status.items.constructor, undefined, 'a device id like constructor is a missing key, not a function');
    // the gate that reads the upload permission throwing: the module is switched off (fail closed)
    const c1 = withChild(inst);
    h.host.uploadAllowed = () => { throw new Error('boom'); };
    inst._tick();
    assert.strictEqual(inst.state, 'disabled');
    assert.strictEqual(c1.killed, true);
    const inst2 = addInst(h, mk('gateok'));
    const c2 = withChild(inst2);
    h.host.uploadAllowed = () => true;
    inst2._tick();
    assert.notStrictEqual(inst2.state, 'disabled');
    assert.ok(c2.posted.some((m) => m.type === 'ping'));
    inst2.stop();
  }

  // ---------------------------------------------------------------- M3 host-side caps: log 30/min, entities, creation rate
  {
    const h = mkHost();
    const inst = addInst(h, mk('chatty'));
    for (let i = 0; i < 100; i++) inst._msg({ type: 'log', level: 'info', text: `line ${i}` });
    assert.strictEqual(inst.logs.length, 30, 'only 30 lines in the first minute, whatever the child sends');
    inst._msg({ type: 'log', level: 'info', text: `ctrl‮\u0007${'z'.repeat(1000)}` });
    assert.strictEqual(inst.logs.length, 30);
    T += 61 * 1000;
    inst._msg({ type: 'log', level: 'info', text: 'a‮b' });
    const texts = inst.logs.map((l) => l.text);
    assert.ok(texts.some((x) => /71 log lines dropped/.test(x)), `the drop is counted: ${texts.slice(-3)}`);
    assert.strictEqual(texts[texts.length - 1], 'ab', 'bidi control removed');
    assert.ok(texts.every((x) => x.length <= 320));
  }
  {
    const pubs = [];
    const h = mkHost();
    const inst = addInst(h, mk('flooder'), undefined, { publish: (items) => pubs.push(items.length) });
    const batch = (prefix) => ({ type: 'publish', items: Array.from({ length: 500 }, (_, i) => ({ deviceId: `${prefix}${i}`, channelIndex: 0, field: 'f', capability: 'power', name: 'n', value: 1 })) });
    inst._msg(batch('a')); inst._msg(batch('b'));
    assert.deepStrictEqual(pubs, [500, 500]);
    inst._msg(batch('c')); inst._msg(batch('d')); inst._msg(batch('e'));
    assert.deepStrictEqual(pubs, [500, 500], 'more than 1000 NEW entities in a minute: the whole message is dropped');
    assert.strictEqual(inst.logs.filter((l) => /publish dropped/.test(l.text)).length, 1, 'one warning a minute');
    inst._msg(batch('a'));
    assert.deepStrictEqual(pubs, [500, 500, 500], 'known entities are not "new": an update passes');
    T += 61 * 1000; inst._msg(batch('c')); inst._msg(batch('d'));
    assert.strictEqual(pubs.length, 5, 'the next minute allows 1000 more (2000 in total)');
    T += 61 * 1000; inst._msg(batch('e'));
    assert.strictEqual(pubs.length, 5, 'but never more than 2000 entities for one module');
    assert.strictEqual(inst.logs.filter((l) => /more than 2000/.test(l.text)).length, 1);
    // a bundled module is capped by the entity cap only, not by the creation rate
    const pubs2 = [];
    const inst2 = addInst(mkHost(), mk('bundledbig', { bundled: true }), undefined, { publish: (items) => pubs2.push(items.length) });
    inst2._msg(batch('a')); inst2._msg(batch('b')); inst2._msg(batch('c'));
    assert.deepStrictEqual(pubs2, [500, 500, 500]);
  }

  // ---------------------------------------------------------------- M4 the child's command answer is untrusted
  {
    const db = openDb(':memory:');
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus });
    const h = mkHost({ registry });
    const inst = addInst(h, mk('cmdmod', { writes: ['switch'] }));
    registry.sync('x-cmdmod', [{ deviceId: 'd', channelIndex: 0, field: 'relay', capability: 'switch', name: 'R', value: false }]);
    const ent = registry.list()[0];
    const arbiter = new Arbiter({ db, bus, registry, send: createRouter([h.proxyConnector('cmdmod')]) });
    const answers = [undefined, null, {}, { path: {} }, { path: 5 }, { path: ['a'] }, { path: 'x'.repeat(5000) }, { path: 'o\u0007k‮' }];
    const want = ['module', 'module', 'module', 'module', 'module', 'module', 'x'.repeat(64), 'ok'];
    for (let i = 0; i < answers.length; i++) {
      inst._request = async () => answers[i];
      const r = await arbiter.command({ entityId: ent.id, value: i % 2 === 0, source: 'manual', actor: 'test' });
      assert.strictEqual(r.status, 'acked', `answer ${i} does not fail an executed command`);
      assert.strictEqual(arbiter.history({ entityId: ent.id })[0].path, want[i], `path ${i}`);
    }
    inst._request = async () => { throw new Error(`bad\u0007‮${'e'.repeat(600)}`); };
    await assert.rejects(inst.command(ent, { value: true }), (e) => e.message.length <= 200 && !/[\u0000-\u001f‮]/.test(e.message));
    assert.strictEqual(h.host.timings.commandTimeoutMs, 45000, 'a command may wait for a queued poll and its retries');
    assert.ok(h.host.timings.commandTimeoutMs > h.host.timings.requestTimeoutMs);
  }

  // ---------------------------------------------------------------- M2 sockets: pending connects count, a stop in between leaves nothing behind
  {
    const realConnect = net.connect;
    const socks = [];
    net.connect = () => {
      const s = new EventEmitter();
      s.destroy = (e) => { s.destroyed = true; setImmediate(() => { if (e) s.emit('error', e); s.emit('close'); }); };
      s.setNoDelay = () => {}; s.setKeepAlive = () => {}; s.write = () => true;
      socks.push(s);
      return s;
    };
    try {
      const h = mkHost();
      const inst = addInst(h, mk('socky'));
      const child = withChild(inst);
      const replies = () => child.posted.filter((m) => m.type === 'res');
      for (let i = 1; i <= 10; i++) inst._tcpOpen({ type: 'tcp.open', rid: i, host: '127.0.0.1', port: 5020 });
      await sleep(50);
      assert.strictEqual(socks.length, 8, 'eight connects pending, no more');
      assert.deepStrictEqual(replies().map((m) => [m.rid, m.ok, m.code]), [[9, false, 'ELIMIT'], [10, false, 'ELIMIT']]);
      assert.strictEqual(inst.opening, 8);
      for (const s of socks) s.emit('connect');
      assert.strictEqual(inst.sockets.size, 8);
      assert.strictEqual(inst.opening, 0);
      inst._tcpOpen({ type: 'tcp.open', rid: 11, host: '127.0.0.1', port: 5020 });
      await sleep(30);
      assert.strictEqual(replies().pop().code, 'ELIMIT', 'a ninth socket is refused');
      assert.strictEqual(socks.length, 8);
      inst.stop();
      assert.strictEqual(inst.sockets.size, 0);

      // a pending connect is destroyed with the child; a stop while the name is still resolving connects nothing
      socks.length = 0;
      let release;
      const slow = mkHost({ lookup: () => new Promise((r) => { release = () => r({ address: '127.0.0.1' }); }) });
      const sinst = addInst(slow, mk('sleepy'));
      const c1 = withChild(sinst);
      sinst._tcpOpen({ type: 'tcp.open', rid: 1, host: '127.0.0.1', port: 5020 });
      await sleep(20);
      assert.strictEqual(sinst.opening, 1);
      sinst._detach();
      const c2 = withChild(sinst); // a restarted child must not receive the old answer
      release();
      await sleep(30);
      assert.strictEqual(socks.length, 0, 'no connection is made for a child that is gone');
      assert.strictEqual(sinst.opening, 0, 'the pending count is released');
      assert.strictEqual(sinst.sockets.size, 0);
      assert.deepStrictEqual([c1.posted.length, c2.posted.length], [0, 0], 'neither child hears about it');
      sinst.stop();

      const minst = addInst(mkHost(), mk('midway'));
      withChild(minst);
      minst._tcpOpen({ type: 'tcp.open', rid: 1, host: '127.0.0.1', port: 5020 });
      await sleep(30);
      assert.strictEqual(socks.length, 1);
      minst._detach();
      await sleep(30);
      assert.strictEqual(socks[0].destroyed, true, 'the pending socket dies with the child');
      assert.strictEqual(minst.opening, 0);
      assert.strictEqual(minst.connecting.size, 0);
    } finally { net.connect = realConnect; }
  }

  // ---------------------------------------------------------------- M2 http: 4 in flight, byte budget, total deadline, reply backlog
  {
    const held = [];
    const server = http.createServer((req, res) => {
      if (req.url === '/big') { res.writeHead(200); res.end('b'.repeat(400)); return; }
      held.push(res); res.writeHead(200); res.write('x'); // headers and one byte, then silence
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const h = mkHost({ timings: { httpDeadlineMs: 400 } });
      const inst = addInst(h, mk('webby'), { host: '127.0.0.1', port: 1, httpPort: port });
      const child = withChild(inst);
      const reply = (rid) => child.posted.find((m) => m.type === 'res' && m.rid === rid);
      const t0 = Date.now();
      for (let i = 1; i <= 5; i++) inst._httpReq({ type: 'http', rid: i, req: { method: 'GET', host: '127.0.0.1', port, path: '/hold', timeoutMs: 10000 } });
      await sleep(100);
      assert.strictEqual(reply(5).code, 'ELIMIT', 'a fifth request in flight is refused');
      assert.strictEqual(inst.httpActive, 4);
      assert.strictEqual(inst.violations, 0, 'a limit is not a violation');
      await waitFor(() => inst.httpActive === 0, 'the total deadline ends the trickling answers', 3000);
      assert.ok(Date.now() - t0 < 2500);
      for (let i = 1; i <= 4; i++) assert.strictEqual(reply(i).ok, false);
      assert.match(reply(1).error, /deadline|closed/);
      for (const r of held) r.destroy();

      // a dead or stopped child takes its requests with it: the next child gets all four slots
      const dinst = addInst(mkHost(), mk('dying'), { host: '127.0.0.1', port: 1, httpPort: port });
      const d1 = withChild(dinst);
      const n0 = held.length;
      const hold = (rid) => dinst._httpReq({ type: 'http', rid, req: { method: 'GET', host: '127.0.0.1', port, path: '/hold', timeoutMs: 10000 } });
      for (let i = 1; i <= 4; i++) hold(i);
      await waitFor(() => held.length === n0 + 4, 'four requests on the wire', 2000);
      assert.strictEqual(dinst.httpActive, 4);
      dinst._exited(d1, null, 'SIGKILL');
      const d2 = withChild(dinst);
      await waitFor(() => dinst.httpActive === 0, 'slots freed with the dead child', 500);
      for (let i = 11; i <= 14; i++) hold(i);
      await waitFor(() => held.length === n0 + 8, 'four requests of the new child on the wire', 2000);
      assert.ok(!d2.posted.some((m) => m.code === 'ELIMIT'), 'the new child gets all four slots');
      assert.ok(!d2.posted.some((m) => m.type === 'res' && m.rid <= 4), 'the new child hears nothing of the old requests');
      await hold(20);
      assert.strictEqual(d2.posted.find((m) => m.rid === 20).code, 'ELIMIT', 'still four per module');
      dinst._detach();
      await waitFor(() => dinst.httpActive === 0, 'a stop frees the slots too', 500);

      // a stop while the name is still resolving sends nothing
      let release;
      const s = addInst(mkHost({ lookup: () => new Promise((r) => { release = () => r({ address: '127.0.0.1' }); }) }), mk('resolving'), { host: '127.0.0.1', port: 1, httpPort: port });
      const s1 = withChild(s);
      const n1 = held.length;
      s._httpReq({ type: 'http', rid: 1, req: { method: 'GET', host: '127.0.0.1', port, path: '/hold' } });
      await sleep(20);
      s._detach();
      const s2 = withChild(s);
      release();
      await sleep(30);
      assert.strictEqual(held.length, n1, 'nothing is sent for a child that is gone');
      assert.strictEqual(s.httpActive, 0);
      assert.strictEqual(s.violations, 0);
      assert.deepStrictEqual([s1.posted.length, s2.posted.length], [0, 0]);

      // byte budget: the answers count
      const b = mkHost({ timings: { httpBytesPerMin: 1500 } });
      const binst = addInst(b, mk('budget'), { host: '127.0.0.1', port: 1, httpPort: port });
      const bchild = withChild(binst);
      let refused = 0;
      for (let i = 1; i <= 6; i++) {
        await binst._httpReq({ type: 'http', rid: i, req: { method: 'GET', host: '127.0.0.1', port, path: '/big' } });
        if (bchild.posted.find((m) => m.rid === i).code === 'ELIMIT') refused += 1;
      }
      assert.ok(refused >= 1 && refused < 6, `the budget cuts in after a few answers (${refused} refused)`);
      T += 61 * 1000;
      await binst._httpReq({ type: 'http', rid: 99, req: { method: 'GET', host: '127.0.0.1', port, path: '/big' } });
      assert.strictEqual(bchild.posted.find((m) => m.rid === 99).ok, true, 'the next minute has a fresh budget');

      // the pipe to the child is backed up: the reply is replaced by a tiny error
      bchild.pipe.writableLength = 2 * 1024 * 1024;
      binst._res(7, true, { result: { body: 'x'.repeat(1000) } });
      const last = bchild.posted[bchild.posted.length - 1];
      assert.deepStrictEqual([last.rid, last.ok, last.error], [7, false, 'reply backlog']);
    } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  }

  // ---------------------------------------------------------------- C5 violations decay; a late write after a command window is not an attack
  {
    const h = mkHost();
    const inst = addInst(h, mk('slowpoke'));
    for (let i = 0; i < 5; i++) { T += 11 * MIN; inst._violation('x'); assert.strictEqual(inst.violations, 1, 'spaced out over more than 10 minutes'); }
    assert.notStrictEqual(inst.state, 'disabled');
    T += 11 * MIN; inst._violation('x'); T += 1000; inst._violation('x');
    assert.strictEqual(inst.violations, 2);
    T += 1000; inst._violation('x');
    assert.strictEqual(inst.state, 'disabled', 'three inside ten minutes still disable');
  }
  {
    const server = http.createServer((req, res) => { res.writeHead(200); res.end('{}'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    try {
      const mkShelly = () => {
        const h = mkHost();
        const inst = h.add({ pkg: loadBuiltin('shelly'), connectorId: 'shelly', settings: () => ({ devices: [{ id: 'd', host: '127.0.0.1', port, kind: 'switchgen1', channels: 1, enabled: true, password: '' }] }), publish() {} });
        const child = withChild(inst);
        return { inst, child, key: `127.0.0.1:${port}` };
      };
      const write = { method: 'GET', host: '127.0.0.1', port, path: '/relay/0?turn=on' };
      const { inst, child, key } = mkShelly();
      await inst._httpReq({ type: 'http', rid: 1, req: write });
      assert.strictEqual(child.posted[0].code, 'EDENIED');
      assert.strictEqual(inst.violations, 1, 'a write with no window and no recent window is counted');
      const l = mkShelly();
      l.inst.closedAt.set(l.key, T - 5000);
      await l.inst._httpReq({ type: 'http', rid: 1, req: write });
      assert.strictEqual(l.child.posted[0].code, 'EDENIED', 'still refused');
      assert.strictEqual(l.inst.violations, 0, 'but a retry after a command window that just closed is not counted');
      l.inst.closedAt.set(l.key, T - 5 * MIN);
      await l.inst._httpReq({ type: 'http', rid: 2, req: write });
      assert.strictEqual(l.inst.violations, 1, 'a long-closed window gives no excuse');
      await l.inst._httpReq({ type: 'http', rid: 3, req: { ...write, path: '/reboot' } });
      assert.strictEqual(l.inst.violations, 2, 'a forbidden path is always counted');
      // a real command opens and closes the window and remembers when
      const w = mkShelly();
      w.inst._request = async () => ({ path: 'ok' });
      await w.inst.command({ capability: 'switch', deviceId: 'd', channelIndex: 0, field: 'output' }, { value: true });
      assert.ok(w.inst.closedAt.has(w.key), 'the close of the window is recorded');
    } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  }

  // ---------------------------------------------------------------- C2 an explicit owner start clears a disabled state; the route says so when it fails
  {
    const h = mkHost();
    const inst = addInst(h, mk('revive', { bundled: true }));
    inst.disable('3 rule violations');
    assert.strictEqual(inst.start(), false, 'disabled stays disabled for an ordinary start');
    inst._spawn = () => 'spawned';
    inst.reset();
    assert.deepStrictEqual([inst.state, inst.reason, inst.crashes.length, inst.violations], ['stopped', '', 0, 0]);
    assert.strictEqual(inst.start(), 'spawned', 'after the reset the start goes through');
  }
  if (h0Supported()) {
    const db = openDb(':memory:');
    const marked = [];
    const modules = createModuleHost({ registry: { markUnavailable: (c) => marked.push(c) } });
    let applied = false;
    const route = createModulesRoutes({ db, modules, apply: () => applied, available: ['sigenergy'], log: () => {} });
    const put = async (mode) => { const out = {}; await route({ method: 'PUT', headers: {} }, {}, { url: '/api/v1/modules/builtin', rawBody: JSON.stringify({ id: 'sigenergy', mode }), json: (o, s = 200) => { out.body = o; out.status = s; } }); return out; };
    const bad = await put('module');
    assert.deepStrictEqual([bad.status, bad.body.code], [409, 'modules.startFailed']);
    assert.deepStrictEqual(marked, ['sigenergy'], 'the entities are marked unavailable, not left looking live');
    assert.strictEqual((await put('inproc')).status, 200, 'switching back is never refused');
    applied = true;
    assert.strictEqual((await put('module')).status, 200);
    applied = undefined;
    assert.strictEqual((await put('module')).status, 200, 'an apply that does not report (older callers) is not a failure');
  }

  // ---------------------------------------------------------------- C6 a module that is not running does not look healthy
  {
    const marked = [];
    const h = mkHost({ registry: { markUnavailable: (c) => marked.push(c) } });
    const inst = addInst(h, mk('wentaway'));
    const child = withChild(inst);
    inst.wanted = true;
    inst.state = 'running';
    inst.status = cleanStatus({ health: 'ok', message: 'fine', items: { d1: { status: 'ok' } } });
    assert.strictEqual(inst.health().status, 'ok');
    inst._exited(child, 1, null);
    assert.strictEqual(inst.status, null, 'the last answer is dropped with the child');
    assert.strictEqual(inst.state, 'backoff');
    assert.deepStrictEqual(inst.health(), { status: 'unreachable', message: 'module not running', failures: 0 });
    inst.stop();
    inst.status = cleanStatus({ health: 'ok' });
    inst.disable('test');
    assert.strictEqual(inst.status, null);
    assert.strictEqual(inst.health().status, 'error');
    // the bundled delegates and the connectors that read them
    const db = openDb(':memory:');
    const shelly = new ShellyConnector({ db, publish: () => {}, log: () => {} });
    shelly.save({ id: 'a', name: 'A', host: '127.0.0.1', kind: 'switchgen1' });
    let running = false;
    shelly.remote = { start: () => false, stop() {}, running: () => running, health: () => ({ status: 'ok', message: '', failures: 0 }), reconfigure: async () => {} };
    assert.strictEqual(shelly.start(), false, 'a module that did not start is reported');
    assert.strictEqual(shelly.started, false, 'and the next start tries again');
    assert.deepStrictEqual([shelly.status().connected, shelly.status().failing], [false, 1], 'not running: not connected');
    assert.strictEqual(shelly.get('a').health.status, 'unreachable');
    running = true;
    assert.strictEqual(shelly.status().connected, true);
    assert.strictEqual(shelly.get('a').health.status, 'ok');
  }

  // ---------------------------------------------------------------- C1 Sigenergy: a poll that began before stop()/start() changes nothing
  {
    const db = openDb(':memory:');
    setSetting(db, 'sigenergy', { host: 'sig.local' });
    const pubs = [];
    const clients = [];
    let openFirst;
    const makeClient = () => {
      const n = clients.length;
      const c = {
        n, connected: false, lastCalls: [],
        async connect() { if (n === 0) await new Promise((r) => { openFirst = r; }); this.connected = true; },
        disconnect() { this.connected = false; },
        async readInverter() { return { batteryPowerKw: 0, batterySoc: 50 }; },
        async readPlant() { return { pvPowerKw: 0, gridPowerKw: 0, operatingMode: 2, remoteEmsEnable: 0, alarms: [] }; },
      };
      clients.push(c);
      return c;
    };
    const sig = new SigenergyConnector({ db, publish: (items) => pubs.push(items.length), log: () => {}, makeClient });
    sig.start();
    await sleep(20);
    assert.strictEqual(clients.length, 1, 'the first poll waits for its connect');
    sig.stop(); sig.start();
    await sleep(40);
    assert.strictEqual(pubs.length, 1, 'the second generation polled and published once');
    openFirst();
    await sleep(60);
    assert.strictEqual(pubs.length, 1, 'the poll of the first generation is abandoned, it publishes nothing');
    assert.strictEqual(sig.timer !== null, true);
    sig.stop();
    assert.strictEqual(sig.timer, null);
    // with a delegate the in-process poll never runs
    sig.remote = { start: () => true, stop() {}, health: () => ({ status: 'ok', message: '', failures: 0 }), detail: () => null };
    const made = clients.length;
    await sig.pollNow();
    assert.strictEqual(clients.length, made, 'pollNow does nothing while a module polls');
    assert.strictEqual(sig.start(), true);
    sig.stop();
    sig.remote = { start: () => false, stop() {}, health: () => ({ status: 'ok', message: '', failures: 0 }), detail: () => null };
    assert.strictEqual(sig.start(), false, 'a failed module start is reported');
    assert.strictEqual(sig.running, false);
  }

  // ---------------------------------------------------------------- C4 Shelly in-process: delete during a poll, partial caches are never full
  {
    const db = openDb(':memory:');
    const pubs = [];
    const waits = new Map();
    const reading = { relays: [{ ison: true }], meters: [{ power: 5, total: 60000 }] };
    const makeClient = () => ({ getStatusGen1: (host) => new Promise((resolve) => waits.set(host, () => resolve(reading))) });
    const shelly = new ShellyConnector({ db, publish: (items, o) => pubs.push({ n: items.length, full: o.full }), log: () => {}, makeClient });
    shelly.save({ id: 'd1', name: 'One', host: 'h1', kind: 'switchgen1', channels: 1 });
    shelly.save({ id: 'd2', name: 'Two', host: 'h2', kind: 'switchgen1', channels: 1 });
    const p1 = shelly.pollDevice('d1');
    await sleep(10);
    waits.get('h1')();
    await p1;
    assert.deepStrictEqual(pubs[pubs.length - 1], { n: 3, full: false }, 'd2 has never answered: the first sync is not full (its entities must not go missing)');
    const p2 = shelly.pollDevice('d2');
    await sleep(10);
    waits.get('h2')();
    await p2;
    assert.strictEqual(pubs[pubs.length - 1].full, true, 'every enabled device has a cache: full, as before');
    // delete while the device is being read: no resurrection
    const p3 = shelly.pollDevice('d1');
    await sleep(10);
    const before = pubs.length;
    shelly.delete('d1');
    const afterDelete = pubs.length;
    waits.get('h1')();
    await p3;
    assert.strictEqual(shelly.cache.has('d1'), false, 'the deleted device is not back in the cache');
    assert.strictEqual(pubs.length, afterDelete, 'and the stale answer published nothing');
    assert.ok(afterDelete > before);
    // hot switch to a module while a poll is in flight: the answer is dropped (a full sync from an empty cache would wipe every entity)
    const p4 = shelly.pollDevice('d2');
    await sleep(10);
    const n0 = pubs.length;
    shelly.stop();
    shelly.remote = { start: () => true, stop() {}, running: () => true, health: () => ({ status: 'ok', message: '', failures: 0 }), reconfigure: async () => {} };
    shelly.start();
    waits.get('h2')();
    await p4;
    assert.strictEqual(pubs.length, n0, 'nothing is published from the in-process poll after the switch');
    shelly.stop();
  }

  // ---------------------------------------------------------------- C3 Shelly client: a connection that dies after the headers frees the queue
  {
    let n = 0;
    const server = http.createServer((req, res) => {
      n += 1;
      if (req.url === '/hang') { res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' }); res.write('{'); return; }
      if (n <= 3) { res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' }); res.write('{'); setTimeout(() => req.socket.destroy(), 20); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const ip = `127.0.0.1:${server.address().port}`;
    try {
      const c = new ShellyClient({ password: '', log: () => {} });
      const first = c.getStatusGen1(ip);
      const second = c.getStatusGen1(ip); // queued behind the first on the same device
      await assert.rejects(first, (e) => e.transportError === true, 'the reset after the headers is a (retried) transport error');
      assert.deepStrictEqual(await Promise.race([second, sleep(4000).then(() => 'deadlocked')]), { ok: true }, 'the queue is not stuck behind the dead connection');
      // a device that sends headers and then stalls: the overall deadline ends it
      const slow = new ShellyClient({ password: '', log: () => {}, deadlineMs: 250 });
      const t0 = Date.now();
      await assert.rejects(slow._getGen1Once(ip, '/hang'), (e) => e.transportError === true && /deadline/.test(e.message));
      assert.ok(Date.now() - t0 < 2000);
    } finally { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
  }

  // ---------------------------------------------------------------- C5 the bundled Shelly module: a command does not wait for a poll's retries
  {
    const start = require('../lib/modules/builtin/shelly/module.js');
    const calls = [];
    let fail;
    let cmd;
    const dev = { id: 'd1', host: 'h', port: 80, kind: 'switchgen1', channels: 1, enabled: true, name: 'D', room: '', password: '' };
    const json = (o) => Promise.resolve({ status: 200, headers: {}, body: JSON.stringify(o) });
    start({
      testing: { retryMs: 5 }, now: Date.now, log() {}, publish() {}, status() {}, onSettings() {}, onAction() {}, onCommand(fn) { cmd = fn; },
      settings: () => ({ devices: [dev], pollMs: 3600000 }),
      http(req) {
        calls.push(req.path);
        if (calls.length === 1) return new Promise((_, rej) => { fail = () => rej(Object.assign(new Error('reset'), { code: 'ECONNRESET' })); });
        if (req.path === '/settings') return json({ mode: 'relay' });
        if (req.path.startsWith('/relay')) return json({});
        return json({ relays: [{ ison: true }], meters: [] });
      },
    });
    await sleep(20);
    assert.deepStrictEqual(calls, ['/status'], 'the first poll is on the wire');
    const p = cmd({ capability: 'switch', deviceId: 'd1', channelIndex: 0, field: 'output', value: true, target: { value: true } });
    await sleep(10);
    fail(); // the poll's request dies: without a waiting command it would retry /status first
    assert.deepStrictEqual(await p, { path: '/relay' });
    assert.deepStrictEqual(calls.slice(0, 3), ['/status', '/settings', '/relay/0?turn=on'], `the command went next: ${calls}`);
  }

  // ---------------------------------------------------------------- C7 / L3 / L4 / L9 gate, self-check binding, runner hardening
  {
    const db = openDb(':memory:');
    const logs = [];
    const req = { method: 'POST', headers: { host: 'h' }, socket: { remoteAddress: '192.168.1.5' } };
    const auth = { isOn: () => true, allowed: () => true };
    const peer = { isLan: () => true, self: () => false };
    let binding = 'B1';
    const gate = createGate({ db, auth, peer, binding: () => binding, log: (t, l, ev) => logs.push({ t, l, ev }) });
    const checkWith = (c) => { setSetting(db, 'modules', { uploads: true, selfcheck: c }); return gate.full(req); };
    // switch off: refused and audited, without any body or address
    setSetting(db, 'modules', { uploads: false });
    assert.strictEqual(gate.full(req).body.code, 'modules.uploadsOff');
    assert.strictEqual(gate.full(req).body.code, 'modules.uploadsOff');
    const denied = logs.filter((l) => l.ev && l.ev.code === 'module.denied');
    assert.strictEqual(denied.length, 1, 'the same refusal is logged once per 10 s');
    assert.deepStrictEqual(denied[0].ev.params, { reason: 'modules.uploadsOff' });
    assert.ok(!JSON.stringify(logs).includes('192.168'), 'no address in the event');
    // a pass for another binding proves nothing
    assert.strictEqual(checkWith({ passed: true, node: process.version, binding: 'B0' }).status, 409, 'other binding');
    assert.strictEqual(checkWith({ passed: true, node: process.version }).status, 409, 'a pass without a binding (older stored result)');
    assert.strictEqual(checkWith({ passed: true, node: 'v1.0.0', binding: 'B1' }).status, 409, 'other node');
    assert.strictEqual(checkWith({ passed: false, node: process.version, binding: 'B1' }).status, 409, 'failed');
    assert.strictEqual(checkWith({ passed: true, node: process.version, binding: 'B1' }), null, 'matching binding passes');
    binding = 'B2'; // the runner file or the spawn arguments changed since the check
    assert.strictEqual(gate.full(req).status, 409, 'the stored pass is void once the binding moves');
    assert.ok(logs.some((l) => l.ev && l.ev.params && l.ev.params.reason === 'modules.sandboxUnverified'));
  }
  if (PERMISSION) {
    const h = mkHost({ allowLoopback: false });
    const r = await h.selfcheck({ paths: ['/TOKEN'] });
    assert.strictEqual(r.passed, true, JSON.stringify(r));
    assert.strictEqual(r.binding, h.host.binding(), 'the result carries its binding');
    assert.match(r.binding, /^[0-9a-f]{64}$/);
    assert.strictEqual(typeof r.childUnprivileged, 'boolean');
    if (process.getuid && process.getuid() !== 0) assert.strictEqual(r.childUnprivileged, false, 'not root: the child shares the uid, shown as a warning, the check still passes');
    const before = h.host.binding();
    h.host.args = () => ['--permission', '--allow-fs-read=/nonexistent', 'x'];
    assert.notStrictEqual(h.host.binding(), before, 'other spawn arguments, other binding');
    const h2 = mkHost({ runner: path.join(os.tmpdir(), 'no-such-runner.js') });
    assert.notStrictEqual(h2.host.binding(), before, 'another runner file, another binding');

    // L4: the signalling calls are gone in the module sandbox
    const inst = addInst(mkHost({ lookup: undefined, allowLoopback: false, timings: { pingMs: 200, pongTimeoutMs: 3000 } }), { ...mk('killer'), code: fs.readFileSync(path.join(__dirname, 'fixtures/modules/evil-kill.js'), 'utf8') });
    inst.start();
    await waitFor(() => inst.logs.length >= 3, 'three log lines');
    const t = inst.logs.map((l) => l.text).join('\n');
    for (const k of ['kill', '_kill', 'abort']) assert.ok(t.includes(`${k} undefined`), `${k}\n${t}`);
    inst.stop();
  } else console.log(`modules-fixes: SKIP the runner checks: Node ${process.version} has no --permission flag`);

  // ---------------------------------------------------------------- package validator: ids, versions, the approval summary
  {
    const manifest = (over) => ({ id: 'okid', version: '1.0.0', apiVersion: 1, name: { de: 'a', en: 'a' }, description: { de: 'a', en: 'a' }, reads: ['power'], writes: [], net: [{ proto: 'tcp', host: 'host', port: 'port' }], settings: { fields: [field('host', 'host'), field('port', 'port')] }, ...over });
    const pkg = (m) => ({ format: 'ac-module', apiVersion: 1, manifest: m, code: 'module.exports = () => {};' });
    for (const version of ['01.0.0', '1.00.0', '1.0.00', '00.0.0', '1.0.0 ', '+1.0.0']) assert.throws(() => validatePackage(pkg(manifest({ version }))), /version/, `version ${version}`);
    for (const version of ['0.0.0', '1.10.0', '10.0.1', '1234.0.0']) validatePackage(pkg(manifest({ version })));
    for (const id of ['constructor', 'prototype']) assert.throws(() => validatePackage(pkg(manifest({ id }))), /reserved/, id);
    assert.throws(() => validatePackage(pkg(manifest({ id: '__proto__' }))), /manifest.id/);
    assert.throws(() => validatePackage(pkg(manifest({ id: 'valueOf' }))), /manifest.id/);
    // a fixed port and the field names a host grant refers to are part of what the admin approves
    const p = permissions(validatePackage(pkg(manifest({ net: [{ proto: 'tcp', host: 'host', port: 502 }] }))).manifest);
    assert.deepStrictEqual(p.net, [{ proto: 'tcp', host: 'host', port: 502, guard: null }]);
    const q = permissions(validatePackage(pkg(manifest({ net: [{ proto: 'tcp', host: 'host', port: 503 }] }))).manifest);
    assert.notStrictEqual(p.hash, q.hash, 'another fixed port is another permission hash');
    const page = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/modules.mjs'), 'utf8');
    assert.ok(page.includes("t('modules.perm.hostsNote')") && page.includes("t('modules.selfcheck.childShared')"), 'the approval screen says where the hosts come from; the self-check shows the warning');
    for (const l of ['de', 'en']) {
      const cat = fs.readFileSync(path.join(__dirname, `../lib/web/app/i18n-${l}.mjs`), 'utf8');
      for (const k of ['modules.perm.hostsNote', 'modules.selfcheck.childShared', 'log.code.module.denied', 'log.code.module.settingsSaved', 'log.code.module.needsSettings', 'err.modules.startFailed.what', 'err.modules.startFailed.why', 'err.modules.startFailed.next']) assert.ok(cat.includes(`"${k}"`), `${l} ${k}`);
    }
  }

  // ---------------------------------------------------------------- uploads: ids, versions, settings, store
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-modfixes-'));
    const mkUploads = (sub) => {
      const db = openDb(':memory:');
      const bus = new EventEmitter();
      const registry = new Registry({ db, bus });
      const logs = [];
      const modules = createModuleHost({ registry, log: () => {} });
      hosts.push(modules);
      const uploads = createUploads({ db, modules, registry, dir: path.join(dir, sub), log: (t, l, ev) => logs.push({ t, l, ev }), allowed: () => true, sandboxOk: () => true });
      return { db, uploads, modules, logs };
    };
    const code = "'use strict'; module.exports = (api) => { api.publish([{ deviceId: 'd', channelIndex: 0, field: 'f', capability: 'power', name: 'P', value: 1 }], { full: true }); };";
    const man = (over = {}) => ({
      id: 'demo', version: '1.0.0', apiVersion: 1, name: { de: 'Demo', en: 'Demo' }, description: { de: 'Test', en: 'Test' }, reads: ['power'], writes: [],
      net: [{ proto: 'http', host: 'host', port: 'port' }], settings: { fields: [field('host', 'host', { default: '10.0.0.7' }), field('port', 'port', { default: 80 }), field('apiKey', 'secret')] }, ...over,
    });
    const buf = (m, c = code) => Buffer.from(JSON.stringify({ format: 'ac-module', apiVersion: 1, manifest: m, code: c }));
    const status = (fn) => { try { fn(); } catch (e) { return e instanceof UploadError ? [e.status, e.code] : `NOT AN UploadError: ${e && e.constructor && e.constructor.name}: ${e && e.message}`; } return null; };

    // ids that are Object.prototype members
    const u = mkUploads('a');
    for (const id of ['constructor', '__proto__', 'prototype', 'valueOf', 'toString', 'hasOwnProperty']) {
      assert.deepStrictEqual(status(() => u.uploads.ingest(buf(man({ id })))), [400, 'modules.badPackage'], `upload of id ${id}`);
      assert.strictEqual(u.uploads.has(id), false, `has ${id}`);
      assert.strictEqual(u.uploads.view(id), null, `view ${id}`);
      assert.deepStrictEqual(status(() => u.uploads.disable(id)), [404, 'modules.notFound'], `disable ${id}`);
      assert.deepStrictEqual(status(() => u.uploads.detail(id)), [404, 'modules.notFound'], `detail ${id}`);
      assert.deepStrictEqual(status(() => u.uploads.remove(id)), [404, 'modules.notFound'], `remove ${id}`);
      assert.deepStrictEqual(status(() => u.uploads.approve(id, { version: '1.0.0', sha256: 'x' })), [404, 'modules.notFound'], `approve ${id}`);
      await assert.rejects(u.uploads.saveSettings(id, {}), (e) => e instanceof UploadError && e.status === 404);
      assert.strictEqual(u.uploads.resolve(`x-${id}`), null);
    }
    assert.strictEqual(u.logs.filter((l) => l.ev && l.ev.code === 'module.uploaded').length, 0, 'nothing was stored');
    assert.strictEqual(fs.existsSync(path.join(dir, 'a')), false);

    // versions: leading zeros, same version other bytes, older, identical bytes
    assert.deepStrictEqual(status(() => u.uploads.ingest(buf(man({ version: '1.01.0' })))), [400, 'modules.badPackage']);
    const first = u.uploads.ingest(buf(man()));
    assert.strictEqual(first.idempotent, false);
    assert.deepStrictEqual(status(() => u.uploads.ingest(buf(man(), `${code} // other bytes`))), [409, 'modules.versionConflict'], 'same version, other bytes');
    u.uploads.ingest(buf(man({ version: '1.1.0' })));
    assert.deepStrictEqual(status(() => u.uploads.ingest(buf(man({ version: '1.0.5' })))), [409, 'modules.versionOld'], 'older than the stored 1.1.0');
    assert.strictEqual(u.uploads.ingest(buf(man({ version: '1.1.0' }))).idempotent, true, 'identical bytes are idempotent');
    assert.deepStrictEqual(status(() => u.uploads.approve('demo', { version: 'constructor', sha256: 'x' })), [404, 'modules.notFound'], 'a version named like a prototype member');
    assert.deepStrictEqual(status(() => u.uploads.approve('demo', { version: '__proto__', sha256: 'x' })), [404, 'modules.notFound']);

    // only the newest unapproved version is kept
    u.uploads.ingest(buf(man({ version: '1.2.0' })));
    u.uploads.ingest(buf(man({ version: '1.3.0' })));
    assert.deepStrictEqual(Object.keys(readState(u.db).installed.demo.versions).sort(), ['1.3.0'], 'older unapproved versions are pruned');
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'a', 'demo')).sort(), ['1.3.0.json']);
    const sha13 = readState(u.db).installed.demo.versions['1.3.0'].sha256;
    // approve: no host saved yet - the author's defaults are not an allowlist, nothing starts and nothing connects
    let r = u.uploads.approve('demo', { version: '1.3.0', sha256: sha13 });
    assert.strictEqual(r.started, false, 'defaults for host and port do not start the module');
    assert.strictEqual(u.modules.get('demo'), null, 'no instance exists');
    assert.ok(u.logs.some((l) => l.ev && l.ev.code === 'module.needsSettings'));
    assert.strictEqual(readState(u.db).installed.demo.enabled, true, 'it is approved and on, it only waits for its host');
    u.uploads.ingest(buf(man({ version: '1.4.0' })));
    u.uploads.ingest(buf(man({ version: '1.5.0' })));
    assert.deepStrictEqual(Object.keys(readState(u.db).installed.demo.versions).sort(), ['1.3.0', '1.5.0'], 'the active version and the newest waiting one');

    // settings: unknown stored keys are dropped, a host alone is not enough, the save is audited without values
    setSetting(u.db, 'module.demo', { host: '192.168.1.9', evil: 'x', port: 80 });
    const d = await u.uploads.detail('demo');
    assert.deepStrictEqual(Object.keys(d.settings.values).sort(), ['apiKey'.replace('apiKey', 'hasApiKey'), 'host', 'port'].sort());
    await u.uploads.saveSettings('demo', { host: '192.168.1.8' });
    assert.deepStrictEqual(Object.keys(getSetting(u.db, 'module.demo', {})).sort(), ['host', 'port'], 'the stored row keeps only declared keys');
    const saved = u.logs.filter((l) => l.ev && l.ev.code === 'module.settingsSaved');
    assert.strictEqual(saved.length, 1);
    assert.deepStrictEqual(saved[0].ev.params, { id: 'demo' });
    await u.uploads.saveSettings('demo', { apiKey: 'sekrit-fake-value-1' });
    assert.ok(!JSON.stringify(u.logs).includes('sekrit-fake-value-1'), 'no value in any event');
    if (PERMISSION) {
      // host and port both saved by the admin: now it starts, and the allowlist is exactly what was saved
      await u.uploads.saveSettings('demo', { host: '192.168.1.8', port: 8080 });
      const inst = u.modules.get('demo');
      assert.ok(inst && inst.wanted, 'saving the settings starts the waiting module');
      assert.deepStrictEqual(inst.view().permissions.hosts, [{ proto: 'http', host: '192.168.1.8', port: 8080, guard: null }]);
      inst.stop();
    }
    // a restore: the switch and the self-check from another machine are not trusted
    setSetting(u.db, 'modules', { ...readState(u.db), uploads: true, selfcheck: { passed: true, node: process.version } });
    u.uploads.distrustRestore();
    assert.deepStrictEqual([readState(u.db).uploads, readState(u.db).selfcheck], [false, null]);

    // the store: approved files are never pruned to make room (deny), unapproved ones are (allow)
    const big = (id, i) => buf(man({ id, net: [], settings: { fields: [] } }), `'use strict'; module.exports = () => {}; // ${'x'.repeat(190000)}${i}`);
    const full = mkUploads('b');
    let n = 0;
    const slot = () => `fill-${String(n).padStart(2, '0')}`;
    for (; full.uploads.storeBytes() + 195000 <= MAX_STORE; n++) {
      const res = full.uploads.ingest(big(slot(), n));
      full.uploads.approve(slot(), { version: '1.0.0', sha256: res.sha256 });
    }
    assert.deepStrictEqual(status(() => full.uploads.ingest(big('over-it', 0))), [413, 'modules.storeFull'], 'a store full of approved modules refuses the upload');
    assert.strictEqual(full.uploads.has('fill-00'), true);
    const waiting = mkUploads('c');
    for (n = 0; waiting.uploads.storeBytes() + 195000 <= MAX_STORE; n++) waiting.uploads.ingest(big(slot(), n));
    const before = waiting.uploads.storeBytes();
    assert.ok(before + 195000 > MAX_STORE, 'the store is full of unapproved uploads');
    assert.strictEqual(waiting.uploads.ingest(big('newcomer', 0)).state, 'uploaded', 'old unapproved packages make room');
    assert.ok(waiting.uploads.storeBytes() < before);
    assert.strictEqual(waiting.uploads.has('newcomer'), true);
  }

  // ---------------------------------------------------------------- alerts: a clock that steps back gives age 0, not a negative one
  {
    const db = openDb(':memory:');
    let t = 1e9;
    const ents = new Map([['E', { id: 'E', connector: 'hm', deviceId: 'D', present: true, name: 'Dev', alias: null, room: 'Kitchen', capability: 'battery' }]]);
    const states = new Map([['E', { value: true, attrs: {}, available: true }]]);
    const A = new Alerts({
      db, registry: { list: () => [...ents.values()], get: (id) => ents.get(id) || null, getState: (id) => states.get(id) || null }, arbiter: { leases: () => [] },
      getStatus: () => ({ hm: { connected: true }, backup: { lastBackup: { ok: true } } }), climate: { signals: () => [], zonesView: () => [] }, panels: { tilesFor: () => [] },
      notify: { alert: () => {} }, bus: { emit: () => {} }, now: () => t, setting: () => ({}),
    });
    A.tick();
    t += 5 * MIN;
    assert.strictEqual(A.list()[0].sinceMs, 5 * MIN);
    t -= 30 * MIN; // the clock steps back
    const [a] = A.list();
    assert.strictEqual(a.sinceMs, 0, 'clamped to 0');
    assert.deepStrictEqual(Object.keys(a).sort(), ['fix', 'key', 'kind', 'level', 'name', 'params', 'room', 'show', 'sinceMs'], 'the key set is unchanged');
  }

  for (const h of hosts) h.stopAll();
  console.log('modules-fixes: ok');
})().catch((e) => { console.error(e); for (const h of hosts) h.stopAll(); process.exit(1); }).finally(() => { for (const h of hosts) h.stopAll(); setTimeout(() => process.exit(process.exitCode || 0), 100); });

function h0Supported() { return process.allowedNodeEnvironmentFlags.has('--permission'); }
