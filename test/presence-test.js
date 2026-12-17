'use strict';
// Presence through the Fritzbox against a fake one on loopback (digest challenge, the two allowed requests):
// state logic (arrival, delayed departure, unknown is never "gone", restart), allowlist, password, routes, and the
// deny cases of "presence never unlocks" on every path that runs a rule.
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { openDb, getSetting, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Alerts } = require('../lib/core/alerts');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { Users } = require('../lib/core/users');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { PresenceConnector, validSettings } = require('../lib/connectors/presence/PresenceConnector');
const { createPresenceRoutes } = require('../lib/connectors/presence/routes');
const { parseHosts } = require('../lib/connectors/presence/fritzbox');
const { createPanelsRoutes } = require('../lib/web/panelsApi');
const { Panels } = require('../lib/panels/store');

const PASSWORD = 'FAKE-fritz-pw-7731';
const MIN = 60000;
const PHONE = 'AA:BB:CC:00:00:01';
const PHONE2 = 'AA:BB:CC:00:00:02';
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const tick = () => new Promise((r) => setImmediate(r));

// --- fake Fritzbox -----------------------------------------------------------------------------
const PHONE3 = 'AA:BB:CC:00:00:03';
const box = { active: new Set(), mode: 'ok', seen: [], extra: [] }; // extra: [mac, escaped name] pairs appended to the list
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    box.seen.push(`${req.method} ${req.url.split('?')[0]} ${req.headers.soapaction || ''}`.trim());
    if (box.mode === 'down') { req.socket.destroy(); return; }
    const a = {};
    for (const m of String(req.headers.authorization || '').matchAll(/(\w+)="?([^",]*)"?/g)) a[m[1]] = m[2];
    const good = a.response && a.uri === req.url && a.response === md5(`${md5(`presence:F!Box:${PASSWORD}`)}:N1:${a.nc}:${a.cnonce}:auth:${md5(`${req.method}:${a.uri}`)}`);
    if (!good) { res.writeHead(401, { 'WWW-Authenticate': 'Digest realm="F!Box", nonce="N1", algorithm=MD5, qop="auth"' }); res.end(); return; }
    if (req.method === 'POST' && req.url === '/upnp/control/hosts') {
      const path = box.mode === 'badpath' ? '/login_sid.lua?sid=1' : '/devicehostlist.lua?sid=0123abc';
      res.end(`<s:Envelope><s:Body><u:R><NewX_AVM-DE_HostListPath>${path}</NewX_AVM-DE_HostListPath></u:R></s:Body></s:Envelope>`);
    } else if (req.method === 'GET' && req.url.startsWith('/devicehostlist.lua?sid=')) {
      const item = (mac, name) => `<Item><MACAddress>${mac.toLowerCase()}</MACAddress><Active>${box.active.has(mac) ? 1 : 0}</Active><HostName>${name}</HostName><InterfaceType>802.11</InterfaceType></Item>`;
      res.end(box.mode === 'huge' ? 'x'.repeat(2 * 1024 * 1024) : box.mode === 'empty' ? '<List></List>' : `<List>${item(PHONE, 'Anna&amp;Phone')}${item(PHONE2, 'Ben')}${box.extra.map(([m, n]) => item(m, n)).join('')}</List>`);
    } else { res.statusCode = 404; res.end(); }
  });
});

function world(port) {
  const clock = { t: Date.UTC(2026, 10, 21, 10, 0, 0) };
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const users = new Users({ db, bus, now: () => clock.t });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '4711' });
  const ben = users.save({ name: 'Ben', role: 'guest' }); // guests count too
  users.setPresenceMacs(anna.id, [PHONE]);
  users.setPresenceMacs(ben.id, [PHONE2]);
  const logs = [];
  const problems = [];
  const presence = new PresenceConnector({ db, log: (m) => logs.push(m), now: () => clock.t, publish: (i, o) => registry.sync('presence', i, o), people: () => users.presencePeople(), pollMs: 1e9, onProblem: (m) => problems.push(m) });
  const eid = (d) => registry.idFor('presence', d, 0, 'home');
  const st = (d) => { const s = registry.getState(eid(d)); return [s.value, s.available]; };
  // polls every 30 s, as in the plugin, for the given time
  const run = async (ms) => { for (let t = 0; t < ms; t += 30000) { clock.t += 30000; await presence.poll(); } };
  const save = (patch = {}) => presence.saveSettings({ enabled: true, host: '127.0.0.1', port, username: 'presence', password: PASSWORD, ...patch });
  return { db, bus, registry, users, anna, ben, clock, presence, logs, problems, eid, st, run, save };
}

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = fake.address().port;
  const anyUser = (w, p) => w.st(`user:${p.id}`);

  // off by default: nothing is requested
  let w = world(port);
  await w.presence.start();
  assert.strictEqual(w.presence.settings().enabled, false);
  assert.strictEqual(box.seen.length, 0);
  assert.strictEqual(w.presence.flags().down, false, 'off: never down');

  // first poll: arrival is immediate, the absent one is unknown for one departure delay after the start
  box.active = new Set([PHONE]);
  await w.save();
  assert.deepStrictEqual(anyUser(w, w.anna), [true, true]);
  assert.deepStrictEqual(anyUser(w, w.ben), [null, false]);
  assert.deepStrictEqual(w.st('any'), [true, true]);
  assert.strictEqual(w.registry.get(w.eid(`user:${w.anna.id}`)).name, 'Anna zuhause');
  await w.run(19 * MIN);
  assert.deepStrictEqual(anyUser(w, w.ben), [null, false], 'still inside the delay');
  await w.run(MIN);
  assert.deepStrictEqual(anyUser(w, w.ben), [false, true]);

  // departure only after the delay
  box.active = new Set();
  await w.run(19 * MIN);
  assert.deepStrictEqual(anyUser(w, w.anna), [true, true], 'a sleeping phone is still home');
  await w.run(2 * MIN);
  assert.deepStrictEqual(anyUser(w, w.anna), [false, true]);
  assert.deepStrictEqual(w.st('any'), [false, true]);

  // unreachable = unknown: the value stays, nothing changes, "everyone left" never appears
  box.active = new Set([PHONE]);
  await w.run(MIN);
  const changes = [];
  w.bus.on('state.changed', (s) => changes.push([s.value, s.available]));
  box.mode = 'down';
  await w.run(60 * MIN);
  assert.deepStrictEqual(anyUser(w, w.anna), [true, false]);
  assert.deepStrictEqual(w.st('any'), [true, false]);
  assert.ok(changes.every(([v, a]) => a === false && v !== null) && changes.length > 0);
  // back again, phone asleep: a full delay has to pass with the Fritzbox reachable
  box.mode = 'ok';
  box.active = new Set();
  await w.run(19 * MIN);
  assert.deepStrictEqual(anyUser(w, w.anna), [true, false]);
  await w.run(2 * MIN);
  assert.deepStrictEqual(anyUser(w, w.anna), [false, true]);

  // any broken answer counts as unreachable: empty list, oversize, another path, wrong password
  box.active = new Set([PHONE]);
  await w.run(MIN);
  box.active = new Set();
  for (const mode of ['empty', 'huge', 'badpath']) {
    box.mode = mode;
    await w.run(30 * MIN);
    assert.deepStrictEqual(anyUser(w, w.anna), [true, false], mode);
    assert.strictEqual(w.presence.status().error, 'presence.protocol', mode);
  }
  box.mode = 'ok';
  await w.save({ password: 'wrong' });
  assert.strictEqual(w.presence.status().error, 'presence.auth');
  assert.deepStrictEqual(anyUser(w, w.anna), [true, false]);

  // a long gap between polls (stalled process, clock jump) starts the delay again
  await w.save();
  await w.run(MIN);
  w.clock.t += 6 * 3600 * 1000;
  await w.presence.poll();
  assert.deepStrictEqual(anyUser(w, w.anna), [true, false]);

  // restart: no last value, unknown for one delay
  const w2 = world(port);
  box.active = new Set();
  await w2.save();
  assert.deepStrictEqual(w2.st('any'), [null, false]);
  await w2.run(21 * MIN);
  assert.deepStrictEqual(w2.st('any'), [false, true]);

  // a deleted person goes to not-present; nobody with a device means no "anyone home" at all
  w2.users.delete(w2.ben.id);
  await w2.run(MIN);
  assert.strictEqual(w2.registry.get(w2.eid(`user:${w2.ben.id}`)).present, false);
  w2.users.setPresenceMacs(w2.anna.id, []);
  await w2.run(MIN);
  assert.strictEqual(w2.registry.get(w2.eid('any')).present, false);
  w2.presence.stop();

  // the allowlist: nothing but the one action and the one list path ever reaches the box
  assert.deepStrictEqual([...new Set(box.seen)].sort(), ['GET /devicehostlist.lua', 'POST /upnp/control/hosts "urn:dslforum-org:service:Hosts:1#X_AVM-DE_GetHostListPath"']);
  assert.deepStrictEqual(parseHosts('<List><Item><MACAddress>nonsense</MACAddress><Active>1</Active></Item></List>'), []);

  // password: stored, never returned, never logged; a blank one keeps it
  await w.save({ password: '' });
  assert.strictEqual(getSetting(w.db, 'presence').password, PASSWORD);
  assert.strictEqual(w.presence.settings().hasPassword, true);
  for (const out of [w.presence.settings(), w.presence.status(), w.presence.hosts(), w.logs]) assert.ok(!JSON.stringify(out).includes(PASSWORD) && !JSON.stringify(out).includes('sid='));
  assert.ok(!w.logs.join(' ').includes('AA:BB') && !w.logs.join(' ').includes('Anna'), 'no addresses, names or movements in the log');
  assert.strictEqual(w.presence.hosts()[0].name, 'Anna&Phone');

  // routes: validation, masked settings, per-person MACs
  const call = async (route, method, url, body) => {
    const out = { status: 200 };
    const res = { writeHead: (s) => { out.status = s; }, end: (b) => { out.body = b; } };
    await route({ method }, res, { url, rawBody: body === undefined ? '' : JSON.stringify(body), json: (b, s = 200) => { out.body = b; out.status = s; } });
    return out;
  };
  const routes = createPresenceRoutes({ presence: w.presence });
  for (const bad of [{ host: '8.8.8.8' }, { host: 'fritz.local' }, { departMin: 4 }, { departMin: 121 }, { alertMin: -1 }, { alertMin: 1441 }, { port: 0 }, { enabled: 'yes' }]) assert.strictEqual((await call(routes, 'PUT', '/api/v1/presence/settings', bad)).status, 400, JSON.stringify(bad));
  const got = await call(routes, 'GET', '/api/v1/presence/settings');
  assert.ok(got.body.hasPassword && !JSON.stringify(got.body).includes(PASSWORD));
  assert.deepStrictEqual((await call(routes, 'POST', '/api/v1/presence/test', {})).body, { ok: true, hosts: 2 });
  assert.ok((await call(routes, 'GET', '/presence')).body.includes('id="pr-pass"'));
  // the stored password is bound to host and port: a change needs it again, and nothing is sent
  const seenBefore = box.seen.length;
  const hostBefore = getSetting(w.db, 'presence').host;
  for (const moved of [{ host: '192.168.178.66' }, { port: port === 49000 ? 49001 : 49000 }, { host: '192.168.178.66', password: '' }]) {
    const out = await call(routes, 'PUT', '/api/v1/presence/settings', moved);
    assert.strictEqual(out.status, 400, JSON.stringify(moved));
    assert.match(JSON.stringify(out.body), /password again/);
  }
  assert.strictEqual(getSetting(w.db, 'presence').host, hostBefore);
  assert.strictEqual(box.seen.length, seenBefore, 'no request');
  assert.strictEqual((await call(routes, 'PUT', '/api/v1/presence/settings', { host: hostBefore, port: String(port), password: '' })).status, 200, 'as the UI sends it');
  assert.strictEqual(validSettings({ host: '192.168.178.66', password: 'FAKE-new-pw' }, getSetting(w.db, 'presence')).host, '192.168.178.66');
  const ruleStore = new RuleStore({ db: w.db, bus: w.bus });
  const variables = new Variables({ db: w.db, bus: w.bus });
  const people = createPanelsRoutes({ users: w.users, panels: new Panels({ db: w.db, bus: w.bus, registry: w.registry, ruleStore, variables }), registry: w.registry, ruleStore, variables });
  assert.deepStrictEqual((await call(people, 'GET', `/api/v1/users/${w.anna.id}/presence`)).body, { macs: [PHONE] });
  assert.strictEqual((await call(people, 'PUT', `/api/v1/users/${w.anna.id}/presence`, { macs: [PHONE2] })).status, 400);
  assert.strictEqual((await call(people, 'GET', '/api/v1/users/nobody/presence')).status, 404);
  // per-person departure delay over the route
  const pr = `/api/v1/users/${w.anna.id}/presence`;
  assert.deepStrictEqual((await call(people, 'PUT', pr, { departMin: 30 })).body, { macs: [PHONE], departMin: 30 });
  assert.deepStrictEqual((await call(people, 'GET', pr)).body, { macs: [PHONE], departMin: 30 });
  for (const bad of [300, 4, 'x', 2.5]) assert.strictEqual((await call(people, 'PUT', pr, { departMin: bad })).status, 400, String(bad));
  assert.strictEqual((await call(people, 'PUT', pr, { macs: [], departMin: 30 })).status, 400, 'macs and departMin together');
  assert.deepStrictEqual((await call(people, 'GET', pr)).body, { macs: [PHONE], departMin: 30 }, 'a refused request changes nothing');
  assert.deepStrictEqual((await call(people, 'PUT', pr, { departMin: null })).body, { macs: [PHONE] });
  // device names over the route
  assert.deepStrictEqual((await call(people, 'PUT', pr, { names: ['Anna-Handy'] })).body, { macs: [PHONE], names: ['Anna-Handy'] });
  assert.deepStrictEqual((await call(people, 'GET', pr)).body, { macs: [PHONE], names: ['Anna-Handy'] });
  for (const bad of [{ names: [], macs: [] }, { names: [], departMin: 30 }]) assert.strictEqual((await call(people, 'PUT', pr, bad)).status, 400, JSON.stringify(bad));
  assert.strictEqual((await call(people, 'PUT', `/api/v1/users/${w.ben.id}/presence`, { names: ['anna-handy'] })).status, 400, 'a name Anna holds');
  assert.deepStrictEqual((await call(people, 'GET', pr)).body, { macs: [PHONE], names: ['Anna-Handy'] }, 'refused requests change nothing');
  assert.deepStrictEqual((await call(people, 'GET', `/api/v1/users/${w.ben.id}/presence`)).body, { macs: [PHONE2] });
  assert.deepStrictEqual((await call(people, 'PUT', pr, { names: [] })).body, { macs: [PHONE] }, 'empty names are omitted');
  // switching it off leaves the values unknown, never the last answer
  await w.save({ enabled: false });
  assert.strictEqual(w.st('any')[1], false);
  w.presence.stop();

  // --- groups, per-person delay, alert ----------------------------------------------------------------
  {
    box.mode = 'ok';
    box.active = new Set([PHONE]);
    const g = world(port);
    const gr = createPresenceRoutes({ presence: g.presence });
    await g.save();
    const kid = (n) => [{ id: n, name: 'Kinder', userIds: [g.anna.id, g.ben.id] }];
    const saved = (await call(gr, 'PUT', '/api/v1/presence/groups', { groups: kid('evil') })).body.groups;
    assert.strictEqual(saved.length, 1);
    const gid = saved[0].id;
    assert.notStrictEqual(gid, 'evil', 'a client id is never stored');
    const ge = g.registry.get(g.eid(`group:${gid}`));
    assert.strictEqual(ge.connector, 'presence');
    assert.strictEqual(ge.capability, 'presence');
    assert.strictEqual(ge.name, 'Kinder zuhause');
    assert.deepStrictEqual(g.st(`group:${gid}`), [true, true], 'Anna home, Ben unknown');
    await g.run(25 * MIN);
    assert.deepStrictEqual(g.st(`group:${gid}`), [true, true], 'Ben away, Anna home');
    box.active = new Set();
    await g.run(25 * MIN);
    assert.deepStrictEqual(g.st(`group:${gid}`), [false, true], 'false only when all are away');
    box.active = new Set([PHONE]);
    await g.run(MIN);
    box.mode = 'down';
    await g.run(10 * MIN);
    assert.deepStrictEqual(g.st(`group:${gid}`), [true, false], 'unreachable: last value, unavailable');
    box.mode = 'ok';
    await g.run(MIN);
    // rename keeps the id; deleting a person drops them from the group
    const again = g.presence.saveGroups({ groups: [{ id: gid, name: 'Kids', userIds: [g.anna.id, g.ben.id] }] }).groups;
    assert.strictEqual(again[0].id, gid);
    g.users.delete(g.ben.id);
    assert.deepStrictEqual(g.presence.status().groups[0].userIds, [g.anna.id]);
    // deny: invalid bodies change nothing
    const U = [g.anna.id];
    const bads = [{ groups: 'x' }, { groups: Array.from({ length: 11 }, (_, i) => ({ name: `g${i}`, userIds: [] })) },
      { groups: [{ name: '', userIds: [] }] }, { groups: [{ name: 'x'.repeat(41), userIds: [] }] }, { groups: [{ name: 'a\u202eb', userIds: [] }] },
      { groups: [{ name: 'Kids', userIds: [] }, { name: 'kIDS', userIds: [] }] }, { groups: [{ name: 'K', userIds: ['nobody'] }] }, { groups: [{ name: 'K', userIds: 'x' }] }];
    for (const bad of bads) assert.strictEqual((await call(gr, 'PUT', '/api/v1/presence/groups', bad)).status, 400, JSON.stringify(bad).slice(0, 60));
    assert.strictEqual((await call(gr, 'PUT', '/api/v1/presence/groups', { groups: [{ name: 'K', userIds: U }] })).status, 200);
    assert.ok((await call(gr, 'GET', '/presence')).body.includes('id="pr-groups"'));
    // deleting the group: the entity goes not-present (rules on it never fire)
    g.presence.saveGroups({ groups: [] });
    assert.strictEqual(g.registry.get(g.eid(`group:${gid}`)).present, false);
    g.presence.stop();

    // per-person delay: Ben 5 minutes, Anna the global 20
    box.active = new Set([PHONE, PHONE2]);
    const d = world(port);
    d.users.setPresenceDepartMin(d.ben.id, 5);
    await d.save();
    box.active = new Set();
    await d.run(6 * MIN);
    assert.deepStrictEqual(d.st(`user:${d.ben.id}`), [false, true]);
    assert.deepStrictEqual(d.st(`user:${d.anna.id}`), [true, true]);
    await d.run(15 * MIN);
    assert.deepStrictEqual(d.st(`user:${d.anna.id}`), [false, true]);
    d.presence.stop();

    // device names: matched exactly (ignoring case and outer spaces) against the Fritzbox host name
    {
      box.mode = 'ok';
      box.extra = [[PHONE3, 'Anna&amp;Phone']];
      box.active = new Set([PHONE3]);
      const n = world(port);
      n.users.setPresenceMacs(n.anna.id, []);
      n.users.setPresenceNames(n.anna.id, ['anna&phone ']); // matches the XML-escaped Anna&amp;Phone
      await n.save();
      assert.deepStrictEqual(anyUser(n, n.anna), [true, true], 'home at once by name');
      box.active = new Set();
      await n.run(19 * MIN);
      assert.deepStrictEqual(anyUser(n, n.anna), [true, true], 'still inside the delay');
      await n.run(2 * MIN);
      assert.deepStrictEqual(anyUser(n, n.anna), [false, true]);
      box.active = new Set([PHONE3]);
      await n.run(MIN);
      assert.deepStrictEqual(anyUser(n, n.anna), [true, true]);
      box.mode = 'down';
      box.active = new Set();
      await n.run(60 * MIN);
      assert.deepStrictEqual(anyUser(n, n.anna), [true, false], 'unknown while the Fritzbox is down, never away');
      assert.strictEqual(n.presence.status().people.find((p) => p.id === n.anna.id).devices, 1);
      assert.ok(!n.logs.join(' ').includes('Phone') && !n.logs.join(' ').includes('phone'), 'no host name in the log');
      n.presence.stop();
      // the shorter name does not match
      box.mode = 'ok';
      box.active = new Set([PHONE3]);
      const s = world(port);
      s.users.setPresenceMacs(s.anna.id, []);
      s.users.setPresenceNames(s.anna.id, ['Anna']);
      await s.save();
      await s.run(21 * MIN);
      assert.deepStrictEqual(anyUser(s, s.anna), [false, true], 'no partial match');
      s.presence.stop();
      // MAC and name together: either one active is home
      const m = world(port);
      m.users.setPresenceNames(m.anna.id, ['Anna&Phone']);
      box.active = new Set([PHONE3]);
      await m.save();
      assert.deepStrictEqual(anyUser(m, m.anna), [true, true], 'name active, MAC not');
      box.active = new Set([PHONE]);
      await m.run(MIN);
      assert.deepStrictEqual(anyUser(m, m.anna), [true, true], 'MAC active');
      m.presence.stop();
      // two hosts with the same name: either one active is home
      const t2 = world(port);
      t2.users.setPresenceMacs(t2.anna.id, []);
      t2.users.setPresenceNames(t2.anna.id, ['Anna&Phone']);
      box.active = new Set([PHONE]);
      await t2.save();
      assert.deepStrictEqual(anyUser(t2, t2.anna), [true, true]);
      t2.presence.stop();
      box.extra = [];
      box.active = new Set();
    }

    // alert: one per outage, after alertMin
    box.mode = 'ok';
    box.active = new Set([PHONE]);
    const a = world(port);
    await a.save();
    const A = new Alerts({ db: a.db, registry: a.registry, arbiter: { leases: () => [] }, bus: a.bus, getStatus: () => ({ presence: a.presence.flags() }), climate: { signals: () => [], zonesView: () => [] }, panels: { tilesFor: () => [] }, now: () => a.clock.t, setting: () => ({}) });
    box.mode = 'down';
    await a.run(14 * MIN);
    assert.strictEqual(a.presence.flags().failing, false);
    assert.deepStrictEqual(a.presence.flags(), { failing: false, down: true }, 'down shows at once, before the alert');
    assert.deepStrictEqual(a.problems, []);
    A.tick();
    assert.ok(!A.list().some((x) => x.kind === 'presence'));
    await a.run(2 * MIN);
    assert.strictEqual(a.presence.flags().failing, true);
    assert.deepStrictEqual(a.problems, [15]);
    A.tick();
    const row = A.list().find((x) => x.kind === 'presence');
    assert.ok(row && row.fix.href === '/presence');
    assert.deepStrictEqual(A.forRole('user'), [], 'users never see it');
    await a.run(30 * MIN);
    assert.deepStrictEqual(a.problems, [15], 'exactly one per outage');
    box.mode = 'ok';
    await a.run(MIN);
    assert.strictEqual(a.presence.flags().failing, false);
    A.tick();
    assert.ok(!A.list().some((x) => x.kind === 'presence'), 'row gone after recovery');
    assert.strictEqual(a.presence.flags().down, false, 'answering again');
    box.mode = 'down';
    await a.run(16 * MIN);
    assert.deepStrictEqual(a.problems, [15, 15], 'a second outage fires again');
    // deny: off means off
    for (const patch of [{ alertMin: 0 }, { enabled: false }]) {
      box.mode = 'ok';
      const o = world(port);
      await o.save(patch);
      box.mode = 'down';
      await o.run(60 * MIN);
      assert.strictEqual(o.presence.flags().failing, false, JSON.stringify(patch));
      assert.strictEqual(o.presence.flags().down, patch.enabled === false ? false : true, JSON.stringify(patch));
      assert.deepStrictEqual(o.problems, []);
      o.presence.stop();
    }
    a.presence.stop();
    box.mode = 'ok';
  }

  // --- presence never unlocks ----------------------------------------------------------------------
  {
    const t = { now: Date.UTC(2026, 10, 21, 10, 0, 0) };
    const db = openDb(':memory:');
    const bus = new EventEmitter();
    const registry = new Registry({ db, bus, now: () => t.now });
    registry.sync('hm', [
      { deviceId: 'LOCK', channelIndex: 1, field: 'lockState', capability: 'lock', name: 'Tür', value: 'LOCKED' },
      { deviceId: 'LAMP', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lampe', value: false },
      { deviceId: 'LAMP', channelIndex: 1, field: 'power', capability: 'power', name: 'Lampe W', value: 0 },
    ]);
    const home = (value, available = true) => registry.sync('presence', [{ deviceId: 'any', channelIndex: 0, field: 'home', capability: 'presence', name: 'Jemand zuhause', value, available }], { full: true });
    home(true);
    registry.sync('presence', [
      { deviceId: 'any', channelIndex: 0, field: 'home', capability: 'presence', name: 'Jemand zuhause', value: true, available: true },
      { deviceId: 'group:kids', channelIndex: 0, field: 'home', capability: 'presence', name: 'Kinder zuhause', value: true, available: true },
    ], { full: true });
    const who = registry.idFor('presence', 'any', 0, 'home');
    const kids = registry.idFor('presence', 'group:kids', 0, 'home');
    const lock = registry.idFor('hm', 'LOCK', 1, 'lockState');
    const lamp = registry.idFor('hm', 'LAMP', 1, 'on');
    const watt = registry.idFor('hm', 'LAMP', 1, 'power');
    const sent = [];
    const arbiter = new Arbiter({ db, bus, registry, now: () => t.now, send: async (e, target) => { sent.push([e.deviceId, target.value]); return { path: '/p' }; } });
    const calendar = new Calendar({ db, now: () => t.now });
    const variables = new Variables({ db, bus });
    const groups = new Groups({ db, registry });
    const notify = new Notify({ db });
    const store = new RuleStore({ db, bus, now: () => t.now });
    const rt = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store, now: () => t.now, sleep: async () => {} });
    const deps = { registry, variables, groups, calendar, notify };
    const unlock = { type: 'lock', entityId: lock, targetLockState: 'UNLOCKED' };
    const lockIt = { type: 'lock', entityId: lock, targetLockState: 'LOCKED' };
    const draft = (name, triggers, actions, conditions = []) => ({ name, enabled: true, cooldownSeconds: 0, triggers, branches: [{ conditions, actions }] });
    const refused = (r) => validateRule(r, deps).errors.some((e) => /presence never unlocks/.test(e.message));
    const cameHome = [{ type: 'event', entityId: who, op: '=', to: 'true' }];
    const manual = [{ type: 'manual' }];
    const isHome = [{ kind: 'device', entityId: who, op: '=', value: 'true' }];

    // saving: trigger, condition, nested group, recheck and a copied placeholder are all refused; locking is fine
    assert.ok(refused(draft('a', cameHome, [unlock])));
    assert.ok(refused(draft('b', manual, [unlock], isHome)));
    assert.ok(refused(draft('c', manual, [unlock], [{ kind: 'group', conditions: isHome }])));
    assert.ok(refused(draft('d', manual, [unlock, { type: 'switch', entityId: lamp, on: true, onForMin: 1, recheck: { entityId: who, op: '=', value: 'true' } }])));
    const v = variables.save({ id: 'v', name: 'v', type: 'string', value: '' });
    assert.ok(refused(draft('e', manual, [{ type: 'variable', varId: v.id, value: `{{${who}}}` }, unlock])));
    assert.ok(!refused(draft('f', cameHome, [lockIt])));
    // a group entity is presence too
    const kidsHome = [{ type: 'event', entityId: kids, op: '=', to: 'true' }];
    assert.ok(refused(draft('g', kidsHome, [unlock])));
    assert.ok(!refused(draft('h', kidsHome, [lockIt])));

    // running: a rule that got past the save check (stored directly, as an old row or an import would be)
    const save = (r) => store.save(validateRule({ ...r }, { ...deps, registry: { get: (i) => { const e = registry.get(i); return e && { ...e, connector: 'hm' }; } } }).rule);
    const direct = save(draft('direct', [...cameHome, { type: 'webhook', name: 'auf' }], [unlock]));
    home(false); await rt.ready();
    t.now += MIN; home(true); await rt.evaluateAll(); await tick();
    assert.deepStrictEqual(sent, [], 'automatic');
    assert.ok(store.queryLog({ limit: 20 }).rows.some((r) => r.message === 'Übersprungen: Anwesenheit entsperrt nie'));
    assert.strictEqual(rt.runNow(direct.id, { source: 'scene', actor: 'x' }).ok, false, 'runNow (admin, scene tile, chat)');
    const hook = rt.webhook('auf', { actor: 'x' });
    assert.ok(/presence never unlocks/.test(hook.reply), hook.reply);
    await tick();
    assert.deepStrictEqual(sent, []);
    store.delete(direct.id);
    const viaGroup = save(draft('viaGroup', kidsHome, [unlock]));
    assert.strictEqual(rt.presenceBlocked(viaGroup), true, 'stored copy on a group entity');
    assert.strictEqual(rt.runNow(viaGroup.id).ok, false);
    store.delete(viaGroup.id);

    // through a variable, and on through a second variable copied from the first
    const a = variables.save({ id: 'va', name: 'a', type: 'string', value: '' });
    const b = variables.save({ id: 'vb', name: 'b', type: 'string', value: '' });
    const writer = save(draft('writer', cameHome, [{ type: 'variable', varId: a.id, value: 'x' }]));
    const copy = save(draft('copy', manual, [{ type: 'variable', varId: b.id, value: `{{var:${a.id}}}` }]));
    const open = save(draft('open', [{ type: 'manual' }, { type: 'webhook', name: 'b' }], [unlock], [{ kind: 'variable', varId: b.id, op: '=', value: 'x' }]));
    variables.setValue(b.id, 'x');
    assert.strictEqual(rt.presenceBlocked(writer), true, 'the writer is skipped');
    assert.strictEqual(rt.presenceBlocked(open), true, 'and so is the unlocking rule');
    assert.strictEqual(rt.runNow(open.id).ok, false);
    assert.ok(/presence never unlocks/.test(rt.webhook('b', { actor: 'x' }).reply));
    for (const r of [writer, copy, open]) store.delete(r.id);

    // through another rule: presence switches a lamp, an unlocking rule reads the lamp or its power reading
    save(draft('lamp', cameHome, [{ type: 'switch', entityId: lamp, on: true }, lockIt]));
    for (const read of [lamp, watt]) {
      const r = save(draft('viaLamp', [{ type: 'event', entityId: read, op: '=', to: read === lamp ? 'true' : '9' }], [unlock]));
      assert.strictEqual(rt.presenceBlocked(r), true, read);
      store.delete(r.id);
    }
    // the locking rule itself is never stopped, also while something unlocks on the lock state
    const onLock = save(draft('onLock', [{ type: 'event', entityId: lock, op: '=', to: 'LOCKED' }], [unlock]));
    assert.strictEqual(rt.presenceBlocked(onLock), true);
    assert.strictEqual(rt.presenceBlocked(store.list().find((r) => r.name === 'lamp')), false, 'locking still runs');
    store.delete(onLock.id);
    sent.length = 0;
    t.now += MIN; home(false); await rt.evaluateAll(); await tick();
    t.now += MIN; home(true); await rt.evaluateAll(); await tick();
    assert.deepStrictEqual(sent.filter(([d]) => d === 'LOCK'), [['LOCK', 'LOCKED']]);
    // an unlocking rule with no link to presence still works
    const free = save(draft('free', manual, [unlock]));
    assert.strictEqual(rt.runNow(free.id).ok, true);

    // "nobody home" never holds while unknown
    store.delete(free.id);
    const empty = save(draft('empty', [{ type: 'event', entityId: who, op: '=', to: 'false' }], [lockIt]));
    for (const r of store.list()) if (r.id !== empty.id) store.delete(r.id);
    sent.length = 0;
    t.now += MIN; home(true); await rt.evaluateAll(); await tick();
    t.now += MIN; home(true, false); await rt.evaluateAll(); await tick();
    assert.strictEqual(rt.runNow(empty.id).ok, true, 'a manual run skips triggers');
    sent.length = 0;
    t.now += MIN; await rt.evaluateAll(); await tick();
    assert.deepStrictEqual(sent, [], 'unreachable fires nothing');
  }

  // saving settings that do not touch the connection keeps the waiting time and the outage count
  {
    const k = world(port);
    box.mode = 'ok';
    box.active = new Set([PHONE]);
    await k.save();
    await k.run(MIN);
    box.active = new Set();
    await k.run(25 * MIN);
    assert.deepStrictEqual(anyUser(k, k.anna), [false, true]);
    await k.save({ alertMin: 10 });
    assert.deepStrictEqual(anyUser(k, k.anna), [false, true], 'away person stays away after an unrelated save');
    assert.ok(k.presence.timer, 'polling keeps running');
    box.mode = 'down';
    await k.run(11 * MIN);
    assert.strictEqual(k.presence.failing(), true);
    assert.strictEqual(k.problems.length, 1);
    await k.save({ alertMin: 5 });
    assert.strictEqual(k.presence.failing(), true, 'outage count survives an unrelated save');
    await k.run(5 * MIN);
    assert.strictEqual(k.problems.length, 1, 'no second push');
    // a changed connection starts over
    await k.save({ password: 'FAKE-other-pw-1' });
    assert.strictEqual(k.presence.downSince, k.clock.t, 'outage count restarted');
    assert.strictEqual(k.presence.failing(), false);
    assert.strictEqual(anyUser(k, k.anna)[1], false);
    // switching off resets too
    await k.save({ enabled: false });
    assert.strictEqual(k.presence.downSince, null);
    assert.strictEqual(k.presence.timer, null);
    assert.strictEqual(anyUser(k, k.anna)[1], false);
    k.presence.stop();
    box.mode = 'ok';
  }

  // corrupt stored data never breaks publishing
  {
    const k = world(port);
    box.active = new Set([PHONE]);
    await k.save();
    for (const bad of ['"x"', '{"a":1}', '[{"id":"g1","name":"G"},null,7]']) {
      setSetting(k.db, 'presence.groups', JSON.parse(bad));
      await k.run(30000);
      assert.deepStrictEqual(k.presence.status().groups, [], bad);
    }
    k.db.prepare('UPDATE users SET presence_macs=?, presence_names=? WHERE id=?').run('{oops', '5', k.anna.id);
    const ppl = k.users.presencePeople().find((p) => p.id === k.anna.id);
    assert.deepStrictEqual([ppl.macs, ppl.names], [[], []]);
    await k.run(30000);
    k.presence.stop();
  }

  // people edits on the admin port republish at once
  {
    const k = world(port);
    box.active = new Set([PHONE]);
    await k.save();
    const calls = [];
    const route = createPanelsRoutes({ users: k.users, panels: new Panels({ db: k.db, registry: k.registry }), registry: k.registry, onPresenceChange: () => calls.push(1) });
    let out;
    const ctx = (body) => ({ url: `/api/v1/users/${k.anna.id}/presence`, rawBody: JSON.stringify(body), json: (o, c) => { out = [o, c]; } });
    assert.strictEqual(await route({ method: 'PUT' }, {}, ctx({ names: ['Annas Handy'] })), true);
    assert.strictEqual(calls.length, 1);
    await route({ method: 'PUT' }, {}, ctx({ names: 'bad' }));
    assert.strictEqual(calls.length, 1, 'a refused edit republishes nothing');
    k.presence.stop();
  }

  fake.closeAllConnections();
  fake.close();
  console.log('presence-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
