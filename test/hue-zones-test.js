'use strict';

// Hue zones as read-only groups: zoneLights (cache -> zones), Groups.syncHue, the CRUD guard, rule validation,
// runAction over a zone with the real Arbiter, and the live path through the fake bridge (127.0.0.1 only).
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { HueConnector } = require('../lib/connectors/hue/HueConnector');
const { zoneLights } = require('../lib/connectors/hue/mapping');
const { Groups } = require('../lib/core/variables');
const { validateRule } = require('../lib/rules/schema');
const { runAction } = require('../lib/rules/actions');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createCoreRoutes } = require('../lib/web/coreApi');
const { createUsage } = require('../lib/core/usage');
const { Calendar } = require('../lib/core/calendar');
const { Notify } = require('../lib/core/notify');
const { Variables } = require('../lib/core/variables');
const { createFakeHue, KEY } = require('./fixtures/fake-hue');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 4000) {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(10); }
}

// (1) zoneLights: pure
{
  const m = new Map(Object.entries({
    r1: { id: 'r1', type: 'room', metadata: { name: 'Raum' }, children: [{ rid: 'l1', rtype: 'light' }] },
    z1: { id: 'z1', type: 'zone', metadata: { name: 'Garten' }, children: [
      { rid: 'l2', rtype: 'light' }, { rid: 'd1', rtype: 'device' }, { rid: 'd-sensor', rtype: 'device' }, { rid: 'gl', rtype: 'grouped_light' },
      { rid: 's1', rtype: 'scene' }, null, 'x', { rtype: 'light' }, { rid: 7, rtype: 'light' }, { rid: 'l2', rtype: 'light' }, { rid: 'l1', rtype: 'light' }] },
    l1: { id: 'l1', type: 'light', owner: { rid: 'd0' } }, l2: { id: 'l2', type: 'light', owner: { rid: 'd2' } },
    l3: { id: 'l3', type: 'light', owner: { rid: 'd1' } }, l4: { id: 'l4', type: 'light', owner: { rid: 'd1' } },
    z2: { id: 'z2-long-id-xyz', type: 'zone', metadata: { name: 'N'.repeat(200) }, children: [] },
    z3: { id: 'z3-abcdefghij', type: 'zone', children: 'kaputt' },
  }));
  const z = zoneLights(m);
  assert.deepStrictEqual(z.map((x) => x.rid), ['z1', 'z2-long-id-xyz', 'z3-abcdefghij'], 'rooms are ignored');
  assert.deepStrictEqual(z[0], { rid: 'z1', type: 'zone', name: 'Garten', lights: ['l2', 'l3', 'l4', 'l1'] }, 'order kept, device -> its lights, sensor device and non-lights dropped, no duplicates');
  assert.strictEqual(z[1].name.length, 80);
  assert.deepStrictEqual([z[2].name, z[2].lights], ['z3-abcde', []], 'fallback name, broken children');
  assert.deepStrictEqual(zoneLights(new Map()), []);
}

const hmLamp = (d, f, cap) => ({ deviceId: d, channelIndex: 0, field: f, capability: cap, name: d, value: cap === 'lock' ? 'LOCKED' : 0, available: true });
const hueItem = (rid, cap, extra = {}) => ({ deviceId: rid, roomId: null, room: 'R', channelIndex: 0, field: 'light', capability: cap, name: rid, value: 0, available: true, ...extra });

// (2) syncHue
{
  const db = openDb(':memory:');
  const registry = new Registry({ db, bus: new EventEmitter() });
  const items = [hueItem('c1', 'colour'), hueItem('c2', 'colour'), hueItem('d1', 'dimmer'), hueItem('p1', 'switch'), { ...hueItem('scene-9', 'scene'), field: 'scene', value: 'inactive' }];
  registry.sync('hue', items, { full: true });
  registry.sync('hm', [hmLamp('c1', 'lockState', 'lock'), hmLamp('H1', 'on', 'switch')], { full: true });
  const groups = new Groups({ db, registry });
  const manual = groups.save({ id: 'man', name: 'Hand', kind: 'switch', members: [registry.idFor('hm', 'H1', 0, 'on')] });
  const id = (rid) => registry.idFor('hue', rid, 0, 'light');
  const writes = () => db.prepare('SELECT total_changes() AS n').get().n;

  groups.syncHue([
    { rid: 'za', type: 'zone', name: 'Farbe', lights: ['c1', 'c2'] },
    { rid: 'zb', type: 'zone', name: 'Dimm', lights: ['d1', 'c1', 'scene-9', 'nope'] },
    { rid: 'zc', type: 'zone', name: 'Steckdose', lights: ['p1', 'c2'] },
    { rid: 'zd', type: 'zone', name: 'Leer', lights: ['nope'] },
  ]);
  const by = (gid) => groups.get(gid);
  assert.deepStrictEqual(by('hue-za'), { id: 'hue-za', name: 'Farbe', kind: 'colour', members: [id('c1'), id('c2')], source: 'hueZone' });
  assert.deepStrictEqual([by('hue-zb').kind, by('hue-zb').members], ['dimmer', [id('d1'), id('c1')]], 'scene id never a member');
  assert.strictEqual(by('hue-zc').kind, 'switch', 'a plain switch among them: switch');
  assert.strictEqual(by('hue-zd'), null, 'a zone without a resolvable lamp is not created');
  assert.deepStrictEqual(by('hue-za').members.map((m) => registry.get(m).connector), ['hue', 'hue'], 'the hm lock with the same device id is no member');
  assert.deepStrictEqual(groups.list().find((g) => g.id === 'man'), { id: 'man', name: 'Hand', kind: 'switch', members: manual.members }, 'manual rows keep their exact shape (no source)');

  const n = writes();
  groups.syncHue([
    { rid: 'za', type: 'zone', name: 'Farbe', lights: ['c1', 'c2'] }, { rid: 'zb', type: 'zone', name: 'Dimm', lights: ['d1', 'c1', 'scene-9', 'nope'] },
    { rid: 'zc', type: 'zone', name: 'Steckdose', lights: ['p1', 'c2'] }, { rid: 'zd', type: 'zone', name: 'Leer', lights: ['nope'] },
  ]);
  assert.strictEqual(writes(), n, 'unchanged result writes nothing');

  // a zone that vanished empties its group; name and kind stay, the manual row is untouched
  groups.syncHue([{ rid: 'za', type: 'zone', name: 'Farbe neu', lights: ['c1', 'c2'] }, { rid: 'zb', type: 'zone', name: 'Dimm', lights: ['d1', 'c1'] }]);
  assert.deepStrictEqual([by('hue-zc').name, by('hue-zc').kind, by('hue-zc').members], ['Steckdose', 'switch', []]);
  assert.strictEqual(by('hue-za').name, 'Farbe neu');
  // present:false drops a lamp
  registry.sync('hue', items.filter((i) => i.deviceId !== 'c2'), { full: true });
  groups.syncHue([{ rid: 'za', type: 'zone', name: 'Farbe neu', lights: ['c1', 'c2'] }, { rid: 'zb', type: 'zone', name: 'Dimm', lights: ['d1', 'c1'] }]);
  assert.deepStrictEqual(by('hue-za').members, [id('c1')]);
  // a zone whose lamps are all gone keeps name and kind, members []
  registry.sync('hue', [], { full: true });
  groups.syncHue([{ rid: 'za', type: 'zone', name: 'X', lights: ['c1'] }]);
  assert.deepStrictEqual([by('hue-za').name, by('hue-za').members], ['Farbe neu', []]);
  groups.syncHue([]);
  assert.ok(groups.list().filter((g) => g.source).every((g) => g.members.length === 0), 'syncHue([]) empties every automatic group');
  assert.deepStrictEqual(by('man').members, manual.members, 'manual group untouched throughout');
  assert.throws(() => groups.save({ id: 'hue-za', name: 'x', kind: 'colour', members: [] }), /automatic group/);
  groups.save({ id: 'man', name: 'Hand2', kind: 'switch', members: [] });
  assert.strictEqual(by('man').name, 'Hand2', 'manual save still works');
}

// (3) CRUD over the admin API
(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hue', [hueItem('c1', 'colour')], { full: true });
  const groups = new Groups({ db, registry });
  groups.syncHue([{ rid: 'z1', type: 'zone', name: 'Z1', lights: ['c1'] }, { rid: 'z2', type: 'zone', name: 'Z2', lights: ['c1'] }]);
  groups.syncHue([{ rid: 'z1', type: 'zone', name: 'Z1', lights: ['c1'] }, { rid: 'z2', type: 'zone', name: 'Z2', lights: [] }]);
  const rulesList = [{ id: 'r1', name: 'R', triggers: [{ type: 'time' }], branches: [{ conditions: [{ kind: 'device', entityId: 'hue-z2' }], actions: [] }] }];
  const usage = createUsage({ ruleStore: { cachedList: () => rulesList }, panels: { list: () => [] }, climate: { zoneStore: { list: () => [] } }, notify: new Notify({ db }) });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null,
    routes: [createCoreRoutes({ calendar: new Calendar({ db }), variables: new Variables({ db, bus }), groups, notify: new Notify({ db }), usage })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const call = (method, path, obj) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d ? JSON.parse(d) : null }));
    });
    r.on('error', reject);
    r.end(obj === undefined ? undefined : JSON.stringify(obj));
  });
  const eid = registry.idFor('hue', 'c1', 0, 'light');
  const list = (await call('GET', '/api/v1/groups')).body;
  assert.strictEqual(list.find((g) => g.id === 'hue-z1').source, 'hueZone', 'list delivers source');
  let r = await call('PUT', '/api/v1/groups/hue-z1', { name: 'x', kind: 'colour', members: [eid] });
  assert.deepStrictEqual([r.status, r.body.code], [409, 'groups.auto']);
  r = await call('PUT', '/api/v1/groups/hue-z2', { name: 'x', kind: 'colour', members: [] });
  assert.deepStrictEqual([r.status, r.body.code], [409, 'groups.auto'], 'even an empty automatic group is not editable');
  r = await call('DELETE', '/api/v1/groups/hue-z1');
  assert.deepStrictEqual([r.status, r.body.code], [409, 'groups.auto']);
  assert.ok(groups.get('hue-z1'), 'nothing deleted');
  r = await call('DELETE', '/api/v1/groups/hue-z2');
  assert.deepStrictEqual([r.status, r.body.code], [409, 'inUse'], 'empty but used');
  rulesList.length = 0;
  r = await call('DELETE', '/api/v1/groups/hue-z2');
  assert.strictEqual(r.status, 200, 'empty and unused');
  r = await call('POST', '/api/v1/groups', { name: 'Hand', kind: 'colour', members: [eid], source: 'hueZone' });
  assert.strictEqual(r.status, 201);
  assert.strictEqual(r.body.source, undefined, 'a posted source is ignored: a manual group');
  assert.strictEqual((await call('PUT', `/api/v1/groups/${r.body.id}`, { name: 'Hand2', kind: 'colour', members: [] })).status, 200, 'manual stays editable');
  server.close();

  // (4) validateRule on a zone
  const gdb = openDb(':memory:');
  const reg3 = new Registry({ db: gdb, bus: new EventEmitter() });
  reg3.sync('hue', [hueItem('c1', 'colour'), hueItem('d1', 'dimmer'), hueItem('p1', 'switch')], { full: true });
  const g3 = new Groups({ db: gdb, registry: reg3 });
  g3.syncHue([{ rid: 'zc', type: 'zone', name: 'C', lights: ['c1'] }, { rid: 'zd', type: 'zone', name: 'D', lights: ['d1'] }, { rid: 'zs', type: 'zone', name: 'S', lights: ['p1', 'd1'] }]);
  const deps = { registry: reg3, variables: { get: () => null }, groups: g3, calendar: {}, notify: {} };
  const errs = (a) => validateRule({ name: 'R', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [a] }] }, deps).errors.map((e) => e.path.replace('branches[0].actions[0].', ''));
  assert.deepStrictEqual(errs({ type: 'switch', entityId: 'hue-zs', on: true }), [], 'switch on a zone');
  assert.deepStrictEqual(errs({ type: 'dim', entityId: 'hue-zd', level: 50 }), [], 'dim on a dimmer zone');
  assert.deepStrictEqual(errs({ type: 'dim', entityId: 'hue-zs', level: 50 }), ['entityId'], 'dim on a switch zone');
  assert.deepStrictEqual(errs({ type: 'color', entityId: 'hue-zd', hue: 10, saturationLevel: 1 }), ['entityId'], 'colour on a dimmer zone');
  assert.deepStrictEqual(errs({ type: 'color', entityId: 'hue-zc', hue: 10, saturationLevel: 1 }), [], 'colour on a colour zone');
  assert.deepStrictEqual(errs({ type: 'lock', entityId: 'hue-zc', targetLockState: 'UNLOCKED' }), ['entityId'], 'lock on a zone');

  // (5) runAction over a zone: real Arbiter, router stub
  const sent = [];
  const router = createRouter([{ id: 'hue', send: async (e, t) => { sent.push([e.deviceId, t.value]); return { path: '/hue' }; } }]);
  const arb = new Arbiter({ db: gdb, bus: new EventEmitter(), registry: reg3, send: router });
  g3.syncHue([{ rid: 'zm', type: 'zone', name: 'M', lights: ['p1', 'd1', 'c1'] }]);
  const lamp = (rid) => reg3.idFor('hue', rid, 0, 'light');
  assert.deepStrictEqual(g3.get('hue-zm').members, [lamp('p1'), lamp('d1'), lamp('c1')]);
  const run = (a, rule) => runAction(a, rule, { values: {} }, { arbiter: arb, registry: reg3, groups: g3, variables: {}, notify: {}, connector: null, store: null });
  await run({ type: 'switch', entityId: 'hue-zm', on: true }, { id: 'r', name: 'R', respectOverride: true });
  assert.deepStrictEqual(sent.map((s) => s[0]), ['p1', 'd1', 'c1'], 'one send per lamp, in member order');
  sent.length = 0;
  await arb.command({ entityId: lamp('d1'), value: 0.2, source: 'manual', actor: 'test' });
  sent.length = 0;
  assert.ok(arb.getLease(lamp('d1')), 'manual lease on one lamp');
  const out = await run({ type: 'switch', entityId: 'hue-zm', on: false }, { id: 'r', name: 'R', respectOverride: true });
  assert.deepStrictEqual(sent.map((s) => s[0]), ['p1', 'c1'], 'the lamp under a manual hold is skipped, the others are sent');
  assert.ok(/d1: skipped/.test(out), out);
  sent.length = 0;
  await run({ type: 'switch', entityId: 'hue-zm', on: true }, { id: 'r', name: 'R', respectOverride: false });
  assert.deepStrictEqual(sent.map((s) => s[0]), ['p1', 'd1', 'c1'], 'respectOverride false: all sent');

  // (6) live: fake bridge, zone from the cache, no extra GETs, PUTs only to light/<rid>
  const fake = await createFakeHue();
  fake.resources.push({ id: 'zone-1', type: 'zone', metadata: { name: 'Hof Zone', archetype: 'terrace' }, children: [{ rid: 'light-col', rtype: 'light' }, { rid: 'dev-ct', rtype: 'device' }], services: [{ rid: 'gl-1', rtype: 'grouped_light' }] });
  const ldb = openDb(':memory:');
  const lbus = new EventEmitter();
  const lreg = new Registry({ db: ldb, bus: lbus });
  const lgroups = new Groups({ db: ldb, registry: lreg });
  const hue = new HueConnector({ db: ldb, log: () => {}, publish: (i, o) => lreg.sync('hue', i, o), onZones: (z) => lgroups.syncHue(z), idFor: (rid) => lreg.idFor('hue', rid, 0, 'light'), coalesceMs: 20, backoffBaseMs: 20, backoffMaxMs: 80, syncMs: 3600000, retryMs: 20, putGapMs: 0 });
  const larb = new Arbiter({ db: ldb, bus: lbus, registry: lreg, send: createRouter([hue]) });
  const probe = await hue.probe(fake.host);
  setSetting(ldb, 'hue', { enabled: true, host: fake.host, bridgeId: probe.bridgeId, certPem: probe.certPem, certSha256: probe.certSha256, apiKey: KEY, pairedAt: 1, readSensors: true });
  await hue.start();
  await until(() => hue.status().stream && lgroups.get('hue-zone-1'), 'zone group');
  const llamp = (rid) => lreg.idFor('hue', rid, 0, 'light');
  assert.deepStrictEqual(lgroups.get('hue-zone-1').members, [llamp('light-col'), llamp('light-ct')]);
  assert.strictEqual(lgroups.get('hue-zone-1').kind, 'colour');
  const gets = () => fake.requests.filter((x) => x.method === 'GET').length;
  const g0 = gets();
  fake.update('zone-1', { children: [{ rid: 'light-ct', rtype: 'light' }, { rid: 'light-plug', rtype: 'light' }] });
  await until(() => lgroups.get('hue-zone-1').members.length === 2 && lgroups.get('hue-zone-1').members[1] === llamp('light-plug'), 'members follow the stream');
  assert.strictEqual(lgroups.get('hue-zone-1').kind, 'switch');
  assert.strictEqual(gets(), g0, 'a membership change needs no extra GET');
  await runAction({ type: 'switch', entityId: 'hue-zone-1', on: false }, { id: 'r', name: 'R', respectOverride: true }, { values: {} }, { arbiter: larb, registry: lreg, groups: lgroups, variables: {}, notify: {}, connector: null, store: null });
  assert.deepStrictEqual(fake.puts().map((x) => x.path), ['/clip/v2/resource/light/light-ct', '/clip/v2/resource/light/light-plug'], 'PUTs go to lights only, never grouped_light');
  hue.stop();
  await fake.close();
  console.log('hue-zones-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
