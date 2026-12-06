'use strict';
// Performance pass, group 4 (per-event costs on the admin SSE, user SSE, energy, panels, arbiter, climate).
// Every cache must return what the uncached code returned and be dropped by its writer.
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Panels } = require('../lib/panels/store');
const { Climate } = require('../lib/climate/climate');
const { createEnergy, energyToday } = require('../lib/history/energy');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createUserServer } = require('../lib/web/user');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const mkBus = () => { const b = new EventEmitter(); b.setMaxListeners(50); return b; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const bench = (label, before, after, n = 2000) => {
  const t = (f) => { const s = process.hrtime.bigint(); for (let i = 0; i < n; i++) f(); return Number(process.hrtime.bigint() - s) / 1e6 / n; };
  console.log(`  bench ${label}: ${t(before).toFixed(4)} -> ${t(after).toFixed(4)} ms/call`);
};

(async () => {
  const db = openDb(':memory:');
  const bus = mkBus();
  bus.setMaxListeners(50);
  const registry = new Registry({ db, bus });
  registry.sync('hm', extractEntities(systemState()));
  const lampId = registry.list().find((e) => e.deviceId === 'LAMP' && e.field === 'on').id;

  // --- admin SSE: no clients = no work; a stalled client is dropped
  {
    const arbiter = new Arbiter({ db, bus: mkBus(), registry, send: async () => ({ path: '/x' }) }); // own bus: its state handler must not count as a registry lookup
    const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null });
    const resList = [];
    server.prependListener('request', (req, res) => { if (req.url === '/api/v1/events') resList.push(res); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    let gets = 0;
    const realGet = registry.get.bind(registry);
    registry.get = (id) => { gets++; return realGet(id); };
    bus.emit('state.changed', { entityId: lampId, value: true, attrs: {}, available: true, prev: null });
    assert.strictEqual(gets, 0, 'no SSE client: the state handler does no lookup');

    const events = [];
    const client = await new Promise((resolve) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/v1/events', headers: { Host: `127.0.0.1:${port}` } }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (d) => events.push(d));
        resolve({ req, res });
      });
    });
    await wait(50);
    bus.emit('state.changed', { entityId: lampId, value: false, attrs: {}, available: true, prev: null });
    await wait(50);
    assert.ok(gets > 0, 'with a client the handler runs');
    assert.ok(events.join('').includes('event: state'), 'and the client gets the event');
    // a client that stopped reading (1 MB queued) is dropped, the others are untouched
    const srvRes = resList[0];
    Object.defineProperty(srvRes, 'writableLength', { value: 2 * 1024 * 1024 });
    const closed = new Promise((r) => client.res.on('close', r));
    bus.emit('state.changed', { entityId: lampId, value: true, attrs: {}, available: true, prev: null });
    await Promise.race([closed, wait(2000).then(() => { throw new Error('stalled admin client was not dropped'); })]);
    assert.ok(srvRes.destroyed);
    gets = 0;
    bus.emit('state.changed', { entityId: lampId, value: false, attrs: {}, available: true, prev: null });
    assert.strictEqual(gets, 0, 'dropped client no longer costs anything');
    registry.get = realGet;
    client.req.destroy();
    server.close();
    server.closeAllConnections && server.closeAllConnections();
  }

  // --- user SSE hub: client cap, backpressure drop, energy ids cache
  {
    // the hub is internal to createUserServer; drive it through the module's own factory via a tiny shim
    const userMod = require('../lib/web/user');
    assert.ok(userMod.createHub, 'createHub exported for tests');
    const mk = (extra = {}) => {
      const ubus = mkBus();
      const hub = userMod.createHub({ users: {}, panels: { published: () => [], tilesFor: () => [], version: () => 'v' }, registry, variables: {}, ruleStore: {}, bus: ubus, log: () => {}, ...extra });
      return { hub, ubus };
    };
    const fakeRes = () => {
      const r = mkBus();
      Object.assign(r, { head: null, body: '', ended: false, destroyed: false, writableLength: 0,
        writeHead(s, h) { this.head = [s, h]; }, write(d) { this.body += d; return true; }, end(d) { this.ended = true; if (d) this.body += d; }, destroy() { this.destroyed = true; } });
      return r;
    };
    const auth = { user: { id: 'u', role: 'admin' }, tokenId: null, scopes: ['read'] };
    let idsCalls = 0;
    const { hub, ubus } = mk({ maxClients: 2, energy: { allowed: () => true, payload: () => ({ ok: 1 }), ids: () => { idsCalls++; return new Set(); } } });
    const rs = [fakeRes(), fakeRes(), fakeRes()];
    for (const r of rs) hub.connect(mkBus(), r, auth);
    assert.strictEqual(rs[0].head[0], 200);
    assert.strictEqual(rs[1].head[0], 200);
    assert.strictEqual(rs[2].head[0], 503, 'third client over the cap is refused');
    assert.ok(rs[2].ended && !rs[2].body.includes('snapshot'));
    assert.strictEqual(rs[2].head[1]['Retry-After'], '30');
    // an existing client is dropped once it has 1 MB queued; the other keeps receiving
    ubus.emit('panels.changed', { version: 'a' });
    assert.ok(rs[0].body.includes('event: model') && rs[1].body.includes('event: model'));
    rs[0].writableLength = 2 * 1024 * 1024;
    ubus.emit('panels.changed', { version: 'b' });
    assert.ok(rs[0].destroyed && !rs[0].body.includes('"b"'));
    assert.ok(rs[1].body.includes('"version":"b"'));
    // the freed slot can be used again
    const r4 = fakeRes(); hub.connect(mkBus(), r4, auth);
    assert.strictEqual(r4.head[0], 200);
    ubus.emit('state.changed', { entityId: 'x' });
    assert.ok(idsCalls >= 1);
    hub.close();
  }

  // --- energy: settings/ids cache, gridPower read once, payload memo
  {
    const edb = openDb(':memory:');
    const ebus = mkBus();
    const ereg = new Registry({ db: edb, bus: ebus });
    ereg.sync('hm', [
      { deviceId: 'G', channelIndex: 1, field: 'p', capability: 'power', name: 'Grid', unit: 'W', value: -500, available: true },
      { deviceId: 'P', channelIndex: 1, field: 'p', capability: 'power', name: 'PV', unit: 'W', value: 800, available: true },
    ]);
    const gridId = ereg.idFor('hm', 'G', 1, 'p');
    const pvId = ereg.idFor('hm', 'P', 1, 'p');
    let ranges = [];
    let t = Date.UTC(2026, 10, 21, 11, 30);
    const recorder = { state: 'ok', bus: ebus, get: () => ({}), save: () => {}, range: (id) => { ranges.push(id); return [{ t: Date.UTC(2026, 10, 21, 8) / 1000, mn: 1, av: 500, mx: 900, n: 2, fv: 1, lv: 2 }]; } };
    const mkE = () => createEnergy({ db: edb, recorder, registry: ereg, getTimeZone: () => 'Europe/Berlin', now: () => t });
    const e = mkE();
    assert.deepStrictEqual(e.settings(), mkE().settings());
    assert.strictEqual(e.configured(), false);
    assert.deepStrictEqual(e.payload(), { configured: false });
    e.save({ gridPower: gridId, pvPower: pvId, visibleTo: 'admins' });
    assert.deepStrictEqual(e.settings(), mkE().settings(), 'save drops the settings cache');
    assert.deepStrictEqual([...e.ids()].sort(), [gridId, pvId].sort());
    assert.strictEqual(e.allowed('admin'), true);
    assert.strictEqual(e.allowed('guest'), false);
    e.settings().gridPower = 'hacked'; assert.strictEqual(e.settings().gridPower, gridId, 'settings() returns a copy');
    ranges = [];
    const p1 = e.payload();
    assert.strictEqual(ranges.filter((id) => id === gridId).length, 1, 'gridPower history read once (import and export share it)');
    const ref = energyToday({ recorder, registry: ereg, settings: mkE().settings(), tz: 'Europe/Berlin', nowMs: t });
    assert.deepStrictEqual(p1, ref, 'payload identical to the unmemoised function');
    const n = ranges.length;
    t += 5000;
    assert.deepStrictEqual(e.payload(), p1); // same 10 s bucket: memo (history not read again)
    assert.strictEqual(ranges.length, n);
    ereg.sync('hm', [{ deviceId: 'P', channelIndex: 1, field: 'p', capability: 'power', name: 'PV', unit: 'W', value: 1234, available: true }]);
    const live = e.payload();
    assert.strictEqual(ranges.length, n, 'still memoised');
    assert.strictEqual(live.now.pvW, 1234, 'the live values are never stale');
    assert.deepStrictEqual({ ...live, now: null }, { ...p1, now: null });
    assert.deepStrictEqual(live, energyToday({ recorder, registry: ereg, settings: mkE().settings(), tz: 'Europe/Berlin', nowMs: t }));
    t = Math.ceil((t + 1) / 10000) * 10000 + 1; // next bucket
    e.payload(); assert.ok(ranges.length > n, 'next bucket recomputes');
    let r0 = ranges.length;
    e.payload(); assert.strictEqual(ranges.length, r0);
    e.save({ gridPower: gridId, visibleTo: 'admins' });
    e.payload(); assert.ok(ranges.length > r0, 'save drops the memo');
    r0 = ranges.length; e.payload(); assert.strictEqual(ranges.length, r0);
    ebus.emit('history.maintenance', { hours: 1 });
    e.payload(); assert.ok(ranges.length > r0, 'maintenance drops the memo');
    bench('energy.payload (memo vs recompute)', () => energyToday({ recorder, registry: ereg, settings: e.settings(), tz: 'Europe/Berlin', nowMs: t }), () => e.payload(), 300);
  }

  // --- panels: tilesFor index and version memo equal the old walk / hash
  {
    const pdb = openDb(':memory:');
    const pbus = mkBus();
    const pvars = new Variables({ db: pdb, bus: pbus });
    const prules = new RuleStore({ db: pdb, bus: pbus });
    const panels = new Panels({ db: pdb, bus: pbus, registry, ruleStore: prules, variables: pvars });
    pvars.save({ id: 'v1', name: 'V', type: 'number', value: 1 });
    const tile = (label, link) => ({ label, icon: 'light', visibleTo: 'household', link });
    const oldTilesFor = (key) => {
      const out = [];
      for (const panel of panels.published()) for (const tl of [...panel.values, ...panel.tiles]) {
        const l = tl.link;
        if (l.entityId === key || (l.varId && `var:${l.varId}` === key) || (l.ruleId && `rule:${l.ruleId}` === key)) out.push({ panel, tile: tl });
      }
      return out;
    };
    const oldVersion = () => { const h = crypto.createHash('sha1'); for (const r of pdb.prepare('SELECT id, published FROM panels WHERE published IS NOT NULL ORDER BY id').all()) h.update(`${r.id}\n${r.published}\n`); return h.digest('hex').slice(0, 12); };
    const keys = [lampId, 'var:v1', 'rule:none', 'nope'];
    const check = (label) => {
      for (const k of keys) assert.deepStrictEqual(panels.tilesFor(k), oldTilesFor(k), `${label}: ${k}`);
      assert.strictEqual(panels.version(), oldVersion(), `${label}: version`);
    };
    check('empty');
    const a = panels.save({ name: 'A', rooms: [], values: [tile('V', { type: 'variable', varId: 'v1' })], tiles: [tile('L', { type: 'entity', entityId: lampId, action: 'toggle' }), tile('L2', { type: 'entity', entityId: lampId, action: 'none' })] });
    check('draft only');
    assert.ok(panels.publish(a.id).ok); check('published');
    assert.strictEqual(panels.tilesFor(lampId).length, 2);
    const v1 = panels.version();
    panels.save({ id: a.id, name: 'A', rooms: [], values: [], tiles: [tile('L', { type: 'entity', entityId: lampId, action: 'toggle' })] });
    check('edited draft (published unchanged)'); assert.strictEqual(panels.version(), v1);
    assert.ok(panels.publish(a.id).ok); check('republished'); assert.notStrictEqual(panels.version(), v1);
    const b = panels.save({ name: 'B', rooms: [], values: [], tiles: [tile('M', { type: 'entity', entityId: lampId, action: 'none' })] });
    assert.ok(panels.publish(b.id).ok); check('second panel'); assert.strictEqual(panels.tilesFor(lampId).length, 2);
    panels.unpublish(a.id); check('unpublished'); assert.strictEqual(panels.tilesFor(lampId).length, 1);
    panels.delete(b.id); check('deleted'); assert.strictEqual(panels.tilesFor(lampId).length, 0);
    panels.tilesFor(lampId).push('x'); // copy
    bench('panels.tilesFor', () => oldTilesFor(lampId), () => panels.tilesFor(lampId));
  }

  // --- arbiter settings cache
  {
    const adb = openDb(':memory:');
    const abus = mkBus();
    const areg = new Registry({ db: adb, bus: abus });
    const arb = new Arbiter({ db: adb, bus: abus, registry: areg, send: async () => ({}) });
    const fresh = () => new Arbiter({ db: adb, bus: abus, registry: areg, send: async () => ({}) }).settings();
    assert.deepStrictEqual(arb.settings(), fresh());
    arb.setSettings({ detectManual: false, manualHold: { minutes: 5 } });
    assert.deepStrictEqual(arb.settings(), fresh());
    assert.strictEqual(arb.settings().detectManual, false);
    arb.settings().manualHold.minutes = 999; assert.strictEqual(arb.settings().manualHold.minutes, 5, 'copy');
    bench('arbiter.settings (SQL read only vs cached)', () => getSetting(adb, 'arbiter', {}), () => arb.settings());
  }

  // --- climate input ids cache
  {
    const cdb = openDb(':memory:');
    const cbus = mkBus();
    const creg = new Registry({ db: cdb, bus: cbus });
    creg.sync('hm', [{ deviceId: 'T', channelIndex: 1, field: 'actualTemperature', capability: 'temperature', name: 'Out', unit: '°C', value: 5, available: true }]);
    const out = creg.idFor('hm', 'T', 1, 'actualTemperature');
    const cal = new Calendar({ db: cdb });
    const vars = new Variables({ db: cdb, bus: cbus });
    const arb = new Arbiter({ db: cdb, bus: cbus, registry: creg, send: async () => ({}) });
    const c = new Climate({ db: cdb, bus: cbus, registry: creg, calendar: cal, variables: vars, ruleStore: new RuleStore({ db: cdb, bus: cbus }), arbiter: arb, notify: { alert() {}, getPushUser: () => null, getPushGroup: () => null }, publish: () => {} });
    const ref = () => new Set(Object.values(c.settings().inputs));
    assert.deepStrictEqual(c._inputIds(), ref());
    assert.ok(!c._inputIds().has(out));
    c.saveSettings({ inputs: { ...c.settings().inputs, outdoorTemperature: out } });
    assert.ok(c._inputIds().has(out), 'saveSettings drops the cache');
    assert.deepStrictEqual(c._inputIds(), ref());
    c.saveSettings({ inputs: { ...c.settings().inputs, outdoorTemperature: null } });
    assert.ok(!c._inputIds().has(out));
    c.stop && c.stop();
  }
  console.log('perf-sse: ok');
})().catch((e) => { console.error(e); process.exit(1); });
