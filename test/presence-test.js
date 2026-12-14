'use strict';
// Presence through the Fritzbox against a fake one on loopback (digest challenge, the two allowed requests):
// state logic (arrival, delayed departure, unknown is never "gone", restart), allowlist, password, routes, and the
// deny cases of "presence never unlocks" on every path that runs a rule.
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { Users } = require('../lib/core/users');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { PresenceConnector } = require('../lib/connectors/presence/PresenceConnector');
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
const box = { active: new Set(), mode: 'ok', seen: [] };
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
      res.end(box.mode === 'huge' ? 'x'.repeat(2 * 1024 * 1024) : box.mode === 'empty' ? '<List></List>' : `<List>${item(PHONE, 'Anna&amp;Phone')}${item(PHONE2, 'Ben')}</List>`);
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
  const presence = new PresenceConnector({ db, log: (m) => logs.push(m), now: () => clock.t, publish: (i, o) => registry.sync('presence', i, o), people: () => users.presencePeople(), pollMs: 1e9 });
  const eid = (d) => registry.idFor('presence', d, 0, 'home');
  const st = (d) => { const s = registry.getState(eid(d)); return [s.value, s.available]; };
  // polls every 30 s, as in the plugin, for the given time
  const run = async (ms) => { for (let t = 0; t < ms; t += 30000) { clock.t += 30000; await presence.poll(); } };
  const save = (patch = {}) => presence.saveSettings({ enabled: true, host: '127.0.0.1', port, username: 'presence', password: PASSWORD, ...patch });
  return { db, bus, registry, users, anna, ben, clock, presence, logs, eid, st, run, save };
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
  for (const bad of [{ host: '8.8.8.8' }, { host: 'fritz.local' }, { departMin: 4 }, { departMin: 121 }, { port: 0 }, { enabled: 'yes' }]) assert.strictEqual((await call(routes, 'PUT', '/api/v1/presence/settings', bad)).status, 400, JSON.stringify(bad));
  const got = await call(routes, 'GET', '/api/v1/presence/settings');
  assert.ok(got.body.hasPassword && !JSON.stringify(got.body).includes(PASSWORD));
  assert.deepStrictEqual((await call(routes, 'POST', '/api/v1/presence/test', {})).body, { ok: true, hosts: 2 });
  assert.ok((await call(routes, 'GET', '/presence')).body.includes('id="pr-pass"'));
  const ruleStore = new RuleStore({ db: w.db, bus: w.bus });
  const variables = new Variables({ db: w.db, bus: w.bus });
  const people = createPanelsRoutes({ users: w.users, panels: new Panels({ db: w.db, bus: w.bus, registry: w.registry, ruleStore, variables }), registry: w.registry, ruleStore, variables });
  assert.deepStrictEqual((await call(people, 'GET', `/api/v1/users/${w.anna.id}/presence`)).body, { macs: [PHONE] });
  assert.strictEqual((await call(people, 'PUT', `/api/v1/users/${w.anna.id}/presence`, { macs: [PHONE2] })).status, 400);
  assert.strictEqual((await call(people, 'GET', '/api/v1/users/nobody/presence')).status, 404);
  // switching it off leaves the values unknown, never the last answer
  await w.save({ enabled: false });
  assert.strictEqual(w.st('any')[1], false);
  w.presence.stop();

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
    const who = registry.idFor('presence', 'any', 0, 'home');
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

  fake.closeAllConnections();
  fake.close();
  console.log('presence-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
