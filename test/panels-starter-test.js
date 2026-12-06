'use strict';
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Users } = require('../lib/core/users');
const { Panels, validatePanel, MAX_TILES } = require('../lib/panels/store');
const { starterPanels } = require('../lib/panels/starter');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createPanelsRoutes } = require('../lib/web/panelsApi');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const it = (d, f, capability, name, room, extra) => ({ deviceId: d, channelIndex: 1, field: f, capability, name, room, value: false, ...extra });
  registry.sync('hm', [
    it('L1', 'on', 'switch', 'Lamp', 'Kitchen'), it('L2', 'level', 'dimmer', 'Dimmer', 'Kitchen'), it('L3', 'level', 'colour', 'Colour', 'Kitchen'),
    it('S1', 'level', 'shutter', 'Blind', 'Kitchen'), it('T1', 'set', 'setpoint', 'Heat', 'Kitchen'),
    it('T2', 'temp', 'temperature', 'Temp', 'Kitchen'), it('T3', 'hum', 'humidity', 'Hum', 'Kitchen'), it('A1', 'state', 'appliance', 'Washer', 'Kitchen'),
    it('K1', 'lock', 'lock', 'Front door', 'Kitchen'),
    it('K2', 'lock', 'lock', 'Back door', 'Hall'), // a room holding only a lock gets no page
    it('N1', 'on', 'switch', 'Nowhere', 'No room'), it('N2', 'on', 'switch', 'Empty room', ''),
    it('B1', 'on', 'switch', 'Bath lamp', 'Bath'),
  ]);
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });

  // pure part
  const out = starterPanels(registry, { existingNames: [], lang: 'en' });
  assert.deepStrictEqual(out.map((p) => p.name).sort(), ['Bath', 'Kitchen']);
  const k = out.find((p) => p.name === 'Kitchen');
  assert.deepStrictEqual(k.counts, { lights: 3, shutters: 1, heating: 1, values: 3 });
  const byIcon = (list, icon) => list.filter((t) => t.icon === icon).map((t) => `${t.link.action}`);
  assert.deepStrictEqual(byIcon(k.tiles, 'light'), ['toggle', 'toggle', 'toggle']);
  assert.deepStrictEqual(byIcon(k.tiles, 'blind'), ['level']);
  assert.deepStrictEqual(byIcon(k.tiles, 'heat'), ['setpoint']);
  assert.deepStrictEqual(k.values.map((t) => [t.icon, t.link.action]), [['value', 'none'], ['value', 'none'], ['value', 'none']]);
  for (const p of out) {
    for (const t of [...p.tiles, ...p.values]) {
      assert.strictEqual(t.visibleTo, 'household');
      assert.notStrictEqual(registry.get(t.link.entityId).capability, 'lock', 'a lock is never listed');
      assert.ok(['entity'].includes(t.link.type), 'no scene/automation tiles');
    }
    const v = validatePanel(p, { registry, ruleStore, variables }, { strict: true });
    assert.ok(v.ok, JSON.stringify(v.errors));
  }
  assert.ok(!out.some((p) => p.name === 'Hall'), 'a lock-only room is skipped');
  assert.ok(![...k.tiles, ...k.values].some((t) => t.show), 'no power sibling, no humidity: nothing pre-ticked');
  { // power sibling and thermostat humidity are pre-ticked and pass strict validation
    const db2 = openDb(':memory:');
    const reg2 = new Registry({ db: db2, bus: new EventEmitter() });
    const mk = (d, f, capability, name) => ({ deviceId: d, channelIndex: 1, field: f, capability, name, room: 'Garage', value: false });
    reg2.sync('hm', [mk('P1', 'on', 'switch', 'Plug'), mk('P1', 'currentPowerConsumption', 'power', 'Plug W'), mk('P2', 'on', 'switch', 'Plain'), mk('H1', 'set', 'setpoint', 'Heat')]);
    reg2.states.set(reg2.idFor('hm', 'H1', 1, 'set'), { attrs: { humidity: 50 } });
    const g = starterPanels(reg2)[0];
    const by = (n) => g.tiles.find((t) => t.label === n);
    assert.deepStrictEqual(by('Plug').show, { extra: [{ attr: 'power' }] });
    assert.strictEqual(by('Plain').show, undefined);
    assert.deepStrictEqual(by('Heat').show, { extra: [{ attr: 'humidity' }] });
    const v2 = validatePanel(g, { registry: reg2, ruleStore: new RuleStore({ db: db2, bus: new EventEmitter() }), variables: new Variables({ db: db2, bus: new EventEmitter() }) }, { strict: true });
    assert.ok(v2.ok, JSON.stringify(v2.errors));
  }
  assert.deepStrictEqual(starterPanels(registry, { existingNames: ['kitchen '] }).map((p) => p.name), ['Bath'], 'existing names are skipped');
  // cap
  const many = Array.from({ length: MAX_TILES + 5 }, (_, i) => it(`X${i}`, 'on', 'switch', `Lamp ${i}`, 'Big'));
  registry.sync('hm2', many);
  const big = starterPanels(registry).find((p) => p.name === 'Big');
  assert.strictEqual(big.tiles.length + big.values.length, MAX_TILES);
  assert.ok(validatePanel(big, { registry, ruleStore, variables }, { strict: true }).ok);
  for (const e of many.map((m, i) => registry.idFor('hm2', `X${i}`, 1, 'on'))) registry.get(e).present = false;
  assert.ok(!starterPanels(registry).some((p) => p.name === 'Big'), 'absent entities are skipped');

  // routes
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter: new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) }), auth, captureFile: null, routes: [createPanelsRoutes({ users: new Users({ db, bus }), panels, registry, ruleStore, variables })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, path, obj) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d.startsWith('{') || d.startsWith('[') ? JSON.parse(d) : d }));
    });
    r.on('error', reject);
    r.end(obj === undefined ? undefined : JSON.stringify(obj));
  });
  const prev = await call('GET', '/api/v1/panels/starter');
  assert.deepStrictEqual(prev.body.map((p) => p.name).sort(), ['Bath', 'Kitchen']);
  assert.ok(prev.body.every((p) => p.exists === false) && prev.body[0].counts);
  assert.ok((await call('GET', '/panels')).body.includes('id="panels-starter"'), 'card shown while nothing is published');
  const first = await call('POST', '/api/v1/panels/starter', { ignored: true });
  assert.strictEqual(first.status, 200);
  assert.deepStrictEqual(first.body.created.map((c) => c.name).sort(), ['Bath', 'Kitchen']);
  assert.ok(first.body.created.every((c) => c.id) && first.body.skipped.length === 0);
  // approved change (owner 2026-11-27): starter pages are published right away (was: 'drafts only')
  assert.strictEqual(panels.published().length, 2, 'published on creation');
  assert.ok(first.body.created.every((c) => c.published === true));
  const { canSee } = require('../lib/panels/model');
  for (const pp of panels.published()) {
    assert.ok([...pp.tiles, ...pp.values].every((t) => t.link.type === 'entity' && registry.get(t.link.entityId).capability !== 'lock' && canSee('user', t.visibleTo) && !canSee('guest', t.visibleTo)), 'household only, no lock/scene/automation, hidden from guests');
  }
  assert.strictEqual(panels.list().length, 2);
  const second = await call('POST', '/api/v1/panels/starter', {});
  assert.deepStrictEqual(second.body.created, []);
  assert.deepStrictEqual(second.body.skipped.sort(), ['Bath', 'Kitchen']);
  assert.strictEqual(panels.list().length, 2, 'idempotent');
  assert.ok((await call('GET', '/api/v1/panels/starter')).body.every((p) => p.exists));
  assert.ok(!(await call('GET', '/panels')).body.includes('id="panels-starter"'), 'nothing left to create: card hidden');
  panels.delete(panels.list()[0].id);
  panels.unpublish(panels.list()[0].id); // the rest is live now; the card only shows while nothing is published
  assert.ok((await call('GET', '/panels')).body.includes('id="panels-starter"'));
  assert.strictEqual(panels.publish(panels.list()[0].id).ok, true);
  assert.ok(!(await call('GET', '/panels')).body.includes('id="panels-starter"'), 'hidden once something is published');

  // a failing publish leaves the page a draft and says so
  for (const pg of panels.list()) panels.delete(pg.id);
  const realPublish = panels.publish.bind(panels);
  panels.publish = () => ({ ok: false, errors: [] });
  const failed = await call('POST', '/api/v1/panels/starter', {});
  assert.ok(failed.body.created.length === 2 && failed.body.created.every((c) => c.published === false));
  assert.strictEqual(panels.published().length, 0);
  assert.strictEqual(panels.list().length, 2);
  panels.publish = () => { throw new Error('boom'); };
  for (const pg of panels.list()) panels.delete(pg.id);
  assert.ok((await call('POST', '/api/v1/panels/starter', {})).body.created.every((c) => c.published === false), 'a throwing publish is a draft too');
  panels.publish = realPublish;
  for (const pg of panels.list()) panels.delete(pg.id);

  // deny: password on, no session
  await call('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await call('POST', '/api/v1/auth/confirm', {});
  const n = panels.list().length;
  assert.strictEqual((await call('GET', '/api/v1/panels/starter')).status, 401);
  assert.strictEqual((await call('POST', '/api/v1/panels/starter', {})).status, 401);
  assert.strictEqual(panels.list().length, n, 'denied POST created nothing');
  server.close();
  console.log('panels-starter: ok');
})().catch((e) => { console.error(e); process.exit(1); });
