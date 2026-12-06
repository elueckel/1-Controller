'use strict';
// Slice 5c: API tokens, PIN change, automation tiles, Energy/Climate groups, TLS, service worker pre-cache.
const assert = require('node:assert');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { webAuth } = require('homematic-tools');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { Users } = require('../lib/core/users');
const i18n = require('../lib/core/i18n');
const { Panels, validatePanel } = require('../lib/panels/store');
const { createUserServer } = require('../lib/web/user');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const item = (deviceId, capability, value, extra = {}) => ({ deviceId, channelIndex: 1, field: 'f', capability, name: deviceId, room: 'Wohnzimmer', value, ...extra });
  registry.sync('hm', [item('LAMP', 'switch', false), item('PLUG', 'switch', false), item('TEMP', 'temperature', 21.5, { unit: '°C' }), item('HUM', 'humidity', 50, { unit: '%' })]);
  const eid = (d) => registry.idFor('hm', d, 1, 'f');
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const deps = { registry, variables, groups: new Groups({ db, registry }), calendar: new Calendar({ db }), notify: new Notify({ db }) };
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, ...deps, store: ruleStore, sleep: async () => {} });
  const v = validateRule({ name: 'Night mode', enabled: true, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: eid('LAMP'), on: true, label: 'Lamp' }] }] }, deps);
  assert.ok(v.ok, JSON.stringify(v.errors));
  const rule = ruleStore.save(v.rule);

  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const bob = users.save({ name: 'Bob', role: 'admin', pin: '4321' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const t = (label, link, extra) => ({ label, icon: 'light', visibleTo: 'everyone', link, ...extra });
  const main = panels.save({ name: 'Main', values: [t('Temp', { type: 'entity', entityId: eid('TEMP'), action: 'none' }, { icon: 'value' }), t('Humidity', { type: 'entity', entityId: eid('HUM'), action: 'none' }, { icon: 'value' })], tiles: [
    t('Lamp', { type: 'entity', entityId: eid('LAMP'), action: 'toggle' }),
    t('Plug', { type: 'entity', entityId: eid('PLUG'), action: 'toggle' }, { icon: 'power' }),
    t('Night', { type: 'automation', ruleId: rule.id }, { visibleTo: 'household', icon: 'scene' }),
  ] });
  assert.ok(panels.publish(main.id).ok);
  const tid = (label) => main.draft.tiles.concat(main.draft.values).find((x) => x.label === label).id;

  // validation: an automation tile needs a rule and may not be visible to everyone
  const mkPanel = (link, visibleTo) => ({ name: 'P', tiles: [t('A', link, { visibleTo })] });
  const errs = (p, strict = true) => validatePanel(p, { registry, ruleStore, variables }, { strict }).errors.map((e) => e.path);
  assert.deepStrictEqual(errs(mkPanel({ type: 'automation', ruleId: rule.id }, 'everyone')), ['tiles[0].visibleTo']);
  assert.deepStrictEqual(errs(mkPanel({ type: 'automation', ruleId: 'nope' }, 'admins')), ['tiles[0].link.ruleId']);
  assert.deepStrictEqual(errs(mkPanel({ type: 'automation' }, 'admins'), false), ['tiles[0].link.ruleId']);
  assert.deepStrictEqual(errs(mkPanel({ type: 'automation', ruleId: rule.id }, 'household')), []);

  const mkServer = (tls) => {
    const s = createUserServer({ users, panels, registry, variables, ruleStore, arbiter, runtime, bus, log: () => {}, ...(tls ? { tls } : {}) });
    return new Promise((r) => s.listen(0, '127.0.0.1', () => r(s)));
  };
  const server = await mkServer();
  const A = '/api/v1/app';
  const call = (method, p, { body, headers = {}, srv = server, mod = http } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : JSON.stringify(body);
    // Content-Length explicitly: node sends a DELETE body without any framing otherwise
    const r = mod.request({ host: '127.0.0.1', port: srv.address().port, method, path: p, rejectUnauthorized: false, headers: { ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw || '') }), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, headers: res.headers, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(raw);
  });
  const login = async (u, pin) => (await call('POST', `${A}/login`, { body: { userId: u.id, pin, bearer: true } }));
  const bearer = (tok) => ({ Authorization: `Bearer ${tok}` });
  const H = bearer((await login(anna, '1234')).body.token);
  const newTok = (label, scopes, h = H) => call('POST', `${A}/tokens`, { headers: h, body: { label, scopes } });

  // API tokens: shown once, stored only as a hash, scoped
  const made = await newTok('Grafana', ['read']);
  assert.strictEqual(made.status, 201, made.text);
  assert.ok(/^[0-9a-f]{20,}$/.test(made.body.token), 'token is returned');
  const listed = await call('GET', `${A}/tokens`, { headers: H });
  assert.strictEqual(listed.body.tokens.length, 1);
  assert.deepStrictEqual(Object.keys(listed.body.tokens[0]).sort(), ['createdAt', 'id', 'label', 'lastUsed', 'scopes']);
  assert.ok(!listed.text.includes(made.body.token), 'never shown again');
  const rows = db.prepare('SELECT token_hash, kind, scopes FROM user_tokens WHERE id = ?').all(made.body.id);
  assert.strictEqual(rows[0].token_hash, webAuth.hashToken(made.body.token));
  assert.notStrictEqual(rows[0].token_hash, made.body.token);
  assert.strictEqual(rows[0].kind, 'api');
  const RO = bearer(made.body.token);
  assert.deepStrictEqual((await call('GET', `${A}/me`, { headers: RO })).body.scopes, ['read']);
  assert.strictEqual((await call('GET', `${A}/model`, { headers: RO })).status, 200);
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Lamp')}/press`, { headers: RO, body: {} })).status, 403, 'read-only token cannot press');
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Night')}/press`, { headers: RO, body: {} })).status, 403);
  const rw = await newTok('Home Assistant', ['read', 'control']);
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Lamp')}/press`, { headers: bearer(rw.body.token), body: {} })).status, 200);
  const tr = await newTok('Siri', ['trigger']);
  assert.strictEqual(tr.status, 201, tr.text);
  assert.deepStrictEqual((await call('GET', `${A}/me`, { headers: bearer(tr.body.token) })).body.scopes, ['trigger']);
  assert.strictEqual((await call('GET', `${A}/model`, { headers: bearer(tr.body.token) })).status, 403, 'trigger token cannot read');
  assert.strictEqual((await newTok('x', ['trigger'], bearer(tr.body.token))).status, 403, 'trigger token cannot create tokens');
  assert.strictEqual((await newTok('x', ['trigger', 'read'])).status, 400, 'only the offered scope sets');
  assert.strictEqual((await call('DELETE', `${A}/tokens/${tr.body.id}`, { headers: H, body: {} })).status, 200);
  // an API token cannot manage tokens or the PIN, and cannot reach the personal view
  for (const h of [RO, bearer(rw.body.token)]) {
    assert.strictEqual((await newTok('x', ['read'], h)).status, 403);
    assert.strictEqual((await call('GET', `${A}/tokens`, { headers: h })).status, 403);
    assert.strictEqual((await call('DELETE', `${A}/tokens/${made.body.id}`, { headers: h, body: {} })).status, 403);
    assert.strictEqual((await call('PUT', `${A}/pin`, { headers: h, body: { oldPin: '1234', newPin: '5555' } })).status, 403);
    assert.strictEqual((await call('GET', `${A}/view`, { headers: h })).status, 403);
  }
  // bad input
  for (const bad of [{ label: '', scopes: ['read'] }, { label: 'x', scopes: ['control'] }, { label: 'x', scopes: ['read', 'view'] }, { label: 'x', scopes: ['read', 'control', 'account'] }, { label: 'x'.repeat(41), scopes: ['read'] }, { scopes: ['read'] }]) {
    assert.strictEqual((await newTok(bad.label, bad.scopes)).status, 400, JSON.stringify(bad));
  }
  // guests cannot create tokens; tokens belong to their user
  const GH = bearer((await login(gast, '')).body.token);
  assert.strictEqual((await newTok('x', ['read'], GH)).status, 403);
  assert.strictEqual((await call('GET', `${A}/tokens`, { headers: GH })).status, 403);
  const BH = bearer((await login(bob, '4321')).body.token);
  assert.strictEqual((await call('DELETE', `${A}/tokens/${made.body.id}`, { headers: BH, body: {} })).status, 404, 'not Bob\'s token');
  assert.strictEqual((await call('GET', `${A}/tokens`, { headers: BH })).body.tokens.length, 0);
  const sessionId = db.prepare("SELECT id FROM user_tokens WHERE kind = 'session' LIMIT 1").get().id;
  assert.strictEqual((await call('DELETE', `${A}/tokens/${sessionId}`, { headers: H, body: {} })).status, 404, 'sessions are not API tokens');
  // at most 10 per user
  for (let i = 2; i < 10; i++) assert.strictEqual((await newTok(`t${i}`, ['read'])).status, 201);
  assert.strictEqual((await call('GET', `${A}/tokens`, { headers: H })).body.tokens.length, 10);
  assert.strictEqual((await newTok('eleventh', ['read'])).status, 409);
  assert.strictEqual((await newTok('bob 1', ['read'], BH)).status, 201, 'the limit is per user');
  // revoke
  assert.strictEqual((await call('DELETE', `${A}/tokens/${made.body.id}`, { headers: H, body: {} })).status, 200);
  assert.strictEqual((await call('GET', `${A}/me`, { headers: RO })).status, 401, 'revoked token is dead');
  assert.strictEqual((await newTok('again', ['read'])).status, 201);

  // PIN change: shares the lockout, ends the other sessions, replaces the PIN
  const s2 = bearer((await login(anna, '1234')).body.token);
  const put = (oldPin, newPin, h = H) => call('PUT', `${A}/pin`, { headers: h, body: { oldPin, newPin } });
  assert.strictEqual((await put('0000', '5555')).status, 403, 'wrong old PIN');
  assert.strictEqual((await put('1234', '12')).status, 400);
  assert.strictEqual((await put('1234', 'abcd')).status, 400);
  assert.strictEqual((await put('1234', '123456789')).status, 400);
  assert.strictEqual((await call('PUT', `${A}/pin`, { headers: H, body: { oldPin: 1234, newPin: '5555' } })).status, 400);
  for (let i = 0; i < 4; i++) await put('0000', '5555'); // 5 failures in total
  const locked = await put('1234', '5555');
  assert.strictEqual(locked.status, 429, 'wrong old PINs count toward the lockout');
  assert.ok(locked.body.retryAfterSec > 0);
  assert.strictEqual((await login(anna, '1234')).status, 429, 'the login is locked too');
  users.locks.clear();
  assert.strictEqual((await put('1234', '5555')).status, 200);
  assert.strictEqual((await call('GET', `${A}/me`, { headers: H })).status, 200, 'the session that changed it stays');
  assert.strictEqual((await call('GET', `${A}/me`, { headers: s2 })).status, 401, 'other sessions are revoked');
  assert.strictEqual((await call('GET', `${A}/tokens`, { headers: H })).body.tokens.length, 10, 'API tokens survive');
  assert.strictEqual((await login(anna, '1234')).status, 401, 'old PIN is dead');
  assert.strictEqual((await login(anna, '5555')).status, 200);
  assert.strictEqual((await put('5555', '1234')).status, 200);
  users.locks.clear();

  // model: group field without ids
  const model = await call('GET', `${A}/model`, { headers: H });
  const mt = (l) => model.body.panels[0].tiles.concat(model.body.panels[0].values).find((x) => x.label === l);
  assert.strictEqual(mt('Plug').group, 'energy');
  assert.strictEqual(mt('Temp').group, 'climate');
  assert.strictEqual(mt('Humidity').group, 'climate');
  assert.ok(!('group' in mt('Lamp')));
  assert.strictEqual(mt('Night').kind, 'automation');
  assert.deepStrictEqual(model.body.automations.map((x) => x.label), ['Night']);
  for (const e of registry.list()) assert.ok(!model.text.includes(e.id), `entity id ${e.id} leaked`);
  assert.ok(!model.text.includes(rule.id), 'rule id leaked');
  const gm = (await call('GET', `${A}/model`, { headers: GH })).body;
  assert.ok(!JSON.stringify(gm).includes('Night') && gm.automations.length === 0, 'guests do not see automations');
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Night')}/press`, { headers: GH, body: {} })).status, 403);

  // automation tile: press toggles enabled, live tile event, tilesFor
  const changed = [];
  bus.on('rule.changed', (e) => changed.push(e));
  assert.deepStrictEqual(panels.tilesFor(`rule:${rule.id}`).map((x) => x.tile.label), ['Night']);
  const events = [];
  const em = new EventEmitter();
  const sse = http.get({ host: '127.0.0.1', port: server.address().port, path: `${A}/events`, headers: H }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i); buf = buf.slice(i + 2);
        const ev = /^event: (.*)$/m.exec(block); const d = /^data: (.*)$/m.exec(block);
        if (ev && d) { const e = { event: ev[1], data: JSON.parse(d[1]) }; events.push(e); em.emit('e', e); }
      }
    });
  });
  const until = (pred, what) => new Promise((resolve, reject) => {
    const hit = events.find(pred);
    if (hit) { resolve(hit); return; }
    const to = setTimeout(() => reject(new Error(`no ${what}`)), 2000);
    const h = (e) => { if (pred(e)) { clearTimeout(to); em.off('e', h); resolve(e); } };
    em.on('e', h);
  });
  const snap = await until((e) => e.event === 'snapshot', 'snapshot');
  const night = snap.data.tiles.find((x) => x.id === tid('Night'));
  assert.deepStrictEqual([night.on, night.text, night.available], [true, i18n.t('de', 'val.on'), true]); // German by default
  const p1 = await call('POST', `${A}/tiles/${tid('Night')}/press`, { headers: H, body: {} });
  assert.strictEqual(p1.status, 200, p1.text);
  assert.strictEqual(p1.body.tile.on, false);
  assert.strictEqual(ruleStore.get(rule.id).enabled, false);
  assert.ok(!p1.text.includes(rule.id));
  const ev1 = await until((e) => e.event === 'tile' && e.data.id === tid('Night') && e.data.on === false, 'tile event after press');
  assert.strictEqual(ev1.data.text, i18n.t('de', 'val.off'));
  assert.strictEqual(changed.length, 1);
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Night')}/press`, { headers: H, body: { value: false } })).body.tile.on, false, 'explicit value');
  ruleStore.setEnabled(rule.id, true); // e.g. from the admin rules page
  await until((e) => e.event === 'tile' && e.data.id === tid('Night') && e.data.on === true, 'tile event after setEnabled');
  assert.strictEqual(changed.length, 3);
  ruleStore.save({ ...ruleStore.get(rule.id), enabled: false });
  await until((e) => e.event === 'tile' && e.data.id === tid('Night') && e.data.on === false && events.filter((x) => x.event === 'tile').length >= 4, 'tile event after save');
  assert.strictEqual(changed.length, 4);
  assert.ok(!JSON.stringify(events).includes(rule.id), 'no rule id in events');
  sse.destroy();

  // service worker: served properly, and every pre-cached URL exists
  const sw = await call('GET', '/sw.js');
  assert.strictEqual(sw.status, 200);
  assert.strictEqual(sw.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.strictEqual(sw.headers['service-worker-allowed'], '/');
  assert.ok(!sw.headers.location);
  // the build id: same 12 hex in the snapshot, in sw.js and in app.mjs (placeholder fully replaced)
  assert.match(snap.data.app, /^[0-9a-f]{12}$/);
  assert.strictEqual(/const VERSION = '([^']*)';/.exec(sw.text)[1], snap.data.app);
  const appJs = await call('GET', '/app.mjs');
  assert.ok(appJs.text.includes(`const BUILD = '${snap.data.app}';`) && !appJs.text.includes('__VERSION__'), 'app.mjs carries its build');
  const shell = JSON.parse(/const SHELL = (\[[^\]]*\]);/.exec(sw.text)[1].replace(/'/g, '"'));
  assert.ok(shell.length >= 5 && shell.includes('/') && !shell.some((u) => u.startsWith('/api/')));
  for (const u of shell) assert.strictEqual((await call('GET', u)).status, 200, `pre-cached ${u}`);
  for (const f of ['/i18n.mjs', '/i18n-de.mjs', '/i18n-en.mjs', '/icons.mjs', '/help-index.mjs']) assert.ok(shell.includes(f), `SHELL pre-caches ${f} (language, icons and help work offline)`);
  assert.match(sw.text, /const CACHE = `ac-v2-/, 'cache name bumped so old caches are dropped');
  for (const l of ['de', 'en']) assert.strictEqual((await call('GET', `/i18n-${l}.mjs`)).headers['content-type'], 'text/javascript; charset=utf-8');
  assert.ok(/^export default \{/.test((await call('GET', '/i18n-de.mjs')).text), 'catalogue is served as a module');
  assert.ok((await call('GET', '/')).text.includes('<html lang="de">'), 'the page starts in German');
  assert.match(sw.text, /Promise\.all\(SHELL\.map\(\(u\) => c\.add\(u\)\.catch/, 'install tolerates a failing URL');

  // TLS: the user port over https with a self-signed certificate; cookies are Secure
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-tls-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
    const tlsServer = await mkServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert: fs.readFileSync(path.join(dir, 'c.pem')) });
    const li = await call('POST', `${A}/login`, { srv: tlsServer, mod: https, body: { userId: anna.id, pin: '1234' } });
    assert.strictEqual(li.status, 200);
    assert.match(li.headers['set-cookie'][0], /; Secure$/);
    assert.strictEqual((await call('GET', '/health', { srv: tlsServer, mod: https })).text, 'ok');
    const plain = await call('POST', `${A}/login`, { body: { userId: anna.id, pin: '1234' } });
    assert.ok(!/Secure/.test(plain.headers['set-cookie'][0]), 'plain http: no Secure');
    tlsServer.closeAllConnections(); tlsServer.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  // L7: managed and not-yet-valid imported rules cannot be switched on or run from the user port
  {
    const okRule = (name, extra = {}) => ruleStore.save({ ...validateRule({ name, enabled: true, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: eid('LAMP'), on: true }] }] }, deps).rule, ...extra });
    const managed = okRule('Managed', { managedBy: 'climate' });
    const badImp = ruleStore.save({ ...okRule('Imported bad', { enabled: false }), importNotes: [], branches: [{ label: '', conditions: [], actions: [{ type: 'switch', entityId: 'nope', on: true }] }] });
    const goodImp = okRule('Imported ok', { enabled: false, importNotes: [] });
    const link = (label, type, r) => t(label, { type, ruleId: r.id }, { visibleTo: 'household', icon: 'scene' });
    const gp = panels.save({ name: 'Guards', values: [], tiles: [link('AutoManaged', 'automation', managed), link('AutoBad', 'automation', badImp), link('AutoGood', 'automation', goodImp), link('SceneBad', 'scene', badImp), link('SceneManaged', 'scene', managed)] });
    assert.ok(panels.publish(gp.id).ok);
    const gid = (label) => gp.draft.tiles.find((x) => x.label === label).id;
    const press = (label, value, h = H) => call('POST', `${A}/tiles/${gid(label)}/press`, { headers: h, body: value === undefined ? {} : { value } });
    const reason = i18n.t('de', 'reply.ruleNeedsAdmin');
    const calls = [];
    const orig = arbiter.command.bind(arbiter);
    arbiter.command = (c) => { calls.push(c); return orig(c); };
    for (const v of [true, false]) {
      const r = await press('AutoManaged', v);
      assert.strictEqual(r.status, 409, r.text);
      assert.strictEqual(r.body.reason, reason);
      assert.ok(!r.text.includes(managed.id), 'no rule id');
    }
    assert.strictEqual(ruleStore.get(managed.id).enabled, true, 'managed rule unchanged');
    assert.strictEqual((await press('AutoBad', true)).status, 409, 'enabling an invalid import');
    assert.strictEqual(ruleStore.get(badImp.id).enabled, false);
    ruleStore.setEnabled(badImp.id, true);
    assert.strictEqual((await press('AutoBad', false)).status, 200, 'switching off is always fine');
    assert.strictEqual(ruleStore.get(badImp.id).enabled, false);
    assert.strictEqual((await press('AutoGood', true)).status, 200, 'a valid import may be enabled');
    assert.strictEqual(ruleStore.get(goodImp.id).enabled, true);
    const sb = await press('SceneBad');
    assert.strictEqual(sb.status, 409, sb.text);
    assert.strictEqual(sb.body.reason, reason);
    assert.strictEqual(calls.length, 0, 'no device command for the blocked scene');
    for (const tk of (await call('GET', `${A}/tokens`, { headers: H })).body.tokens) await call('DELETE', `${A}/tokens/${tk.id}`, { headers: H, body: {} }); // stay under the 10-token cap
    const trig2 = await newTok('Siri2', ['trigger']);
    assert.strictEqual(trig2.status, 201, trig2.text);
    const run = (label) => call('POST', `${A}/scenes/${encodeURIComponent(gid(label))}/run`, { headers: bearer(trig2.body.token), body: {} });
    const rb = await run('SceneBad');
    assert.strictEqual(rb.status, 409);
    assert.strictEqual(calls.length, 0);
    const sm = await press('SceneManaged');
    assert.strictEqual(sm.status, 200, 'a scene on a managed rule still runs');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(calls.length >= 1, 'managed scene reached the arbiter');
    arbiter.command = orig;
  }

  server.closeAllConnections();
  server.close();
  console.log('app-account-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
