'use strict';
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { Climate } = require('../lib/climate/climate');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer } = require('../lib/web/user');
const { createEnergy } = require('../lib/history/energy');
const { AiDrafts } = require('../lib/ai/drafts');
const i18n = require('../lib/core/i18n');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const item = (deviceId, capability, value, extra = {}) => ({ deviceId, channelIndex: 1, field: 'f', capability, name: deviceId, room: 'Wohnzimmer', value, ...extra });
  registry.sync('hm', [item('LAMP', 'switch', false), item('LAMP2', 'switch', false), item('DIM', 'dimmer', 0), item('TEMP', 'temperature', 21.5, { unit: '°C' }),
    item('LOCK', 'lock', 'LOCKED'), item('SHUT', 'shutter', 1, { attrs: { tilt: 0.1 } }), item('DRAFT', 'switch', false), item('PV', 'power', 3.2, { unit: 'kW' })]);
  const eid = (d) => registry.idFor('hm', d, 1, 'f');
  const sent = [];
  let failNext = false;
  let echoNext = false;
  const arbiter = new Arbiter({ db, bus, registry, send: async (e, target) => { if (failNext) { failNext = false; throw new Error('internal detail 10.9.9.9:1234'); } sent.push({ deviceId: e.deviceId, target }); if (echoNext) { echoNext = false; registry.sync('hm', [item(e.deviceId, e.capability, target.value)]); } return { path: '/x' }; } });
  const calendar = new Calendar({ db });
  const variables = new Variables({ db, bus });
  const groups = new Groups({ db, registry });
  const notify = new Notify({ db });
  const ruleStore = new RuleStore({ db, bus });
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, sleep: async () => {} });
  const v = validateRule({ name: 'Szene Abend', enabled: true, triggers: [{ type: 'manual' }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: eid('LAMP2'), on: true, label: 'Lampe 2' }] }] }, { registry, variables, groups, calendar, notify });
  assert.ok(v.ok, JSON.stringify(v.errors));
  const rule = ruleStore.save(v.rule);

  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const bob = users.save({ name: 'Bob', role: 'admin', pin: '4321' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const t = (label, link, extra) => ({ label, icon: 'light', visibleTo: 'everyone', link, ...extra });
  const living = panels.save({ name: 'Living', rooms: ['Wohnzimmer'], values: [t('Temp', { type: 'entity', entityId: eid('TEMP'), action: 'none' })], tiles: [
    t('Lamp', { type: 'entity', entityId: eid('LAMP'), action: 'toggle' }),
    t('Dimmer', { type: 'entity', entityId: eid('DIM'), action: 'level' }),
    t('Shutter', { type: 'fixed', entityId: eid('SHUT'), value: 0.3, tilt: 0.5 }),
    t('Evening', { type: 'scene', ruleId: rule.id }),
    t('Door', { type: 'entity', entityId: eid('LOCK'), action: 'toggle' }, { visibleTo: 'admins', icon: 'lock' }),
  ] });
  const draftOnly = panels.save({ name: 'Draft', tiles: [t('Draft lamp', { type: 'entity', entityId: eid('DRAFT'), action: 'toggle' })] });
  assert.ok(panels.publish(living.id).ok);
  const tid = (label, p = living) => p.draft.tiles.concat(p.draft.values).find((x) => x.label === label).id;

  const energy = createEnergy({ db, registry, recorder: { state: 'ok', range: () => [], get: () => null, save() {} } });
  const mk = () => {
    const server = createUserServer({ ai: new AiDrafts({ db, registry, groups, variables, calendar, notify, ruleStore, panels }), users, panels, registry, variables, ruleStore, arbiter, runtime, bus, energy, energyThrottleMs: 400, log: () => {}, adminPort: 0, version: 'test' });
    return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server)));
  };
  let server = await mk();
  const call = (method, path, { body, headers = {}, raw, ct = 'application/json' } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path, headers: { ...(method === 'GET' ? {} : { 'Content-Type': ct }), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, headers: res.headers, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body));
  });
  const A = '/api/v1/app';
  const login = async (user, pin, bearer = true) => (await call('POST', `${A}/login`, { body: { userId: user.id, pin, bearer } }));
  const bearer = (token) => ({ Authorization: `Bearer ${token}` });

  // 401 before login, public options, user port exposes nothing else
  assert.strictEqual((await call('GET', `${A}/model`)).status, 401);
  assert.strictEqual((await call('GET', `${A}/me`)).status, 401);
  assert.strictEqual((await call('GET', `${A}/view`)).status, 401);
  const opts = (await call('GET', `${A}/login-options`)).body;
  assert.deepStrictEqual(opts.users.map((u) => u.name).sort(), ['Anna', 'Bob', 'Gast']);
  assert.strictEqual(opts.hasGuest, true);
  assert.ok(!JSON.stringify(opts).includes('pin'));
  assert.strictEqual((await call('GET', '/api/v1/entities')).status, 404);
  assert.strictEqual((await call('GET', '/api/v1/rules')).status, 404);
  assert.strictEqual((await call('GET', '/health')).text, 'ok');
  assert.ok((await call('GET', '/')).text.includes('1 Controller'));

  // static app: security headers, ETag, exact-name lookup, computed service worker version, icons
  const page = await call('GET', '/');
  assert.strictEqual(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html/);
  assert.match(page.headers['content-security-policy'], /^default-src 'self'; script-src 'self'; style-src 'self'; /);
  assert.ok(page.headers['content-security-policy'].includes("object-src 'none'") && page.headers['content-security-policy'].includes("frame-ancestors 'none'"));
  assert.strictEqual(page.headers['x-content-type-options'], 'nosniff');
  assert.strictEqual(page.headers['referrer-policy'], 'no-referrer');
  assert.strictEqual(page.headers['cache-control'], 'no-cache');
  assert.ok(!/<script(?![^>]*\bsrc=)|style=|<style/.test(page.text), 'no inline script or style');
  assert.strictEqual((await call('GET', '/', { headers: { 'If-None-Match': page.headers.etag } })).status, 304);
  assert.strictEqual((await call('GET', '/', { headers: { 'If-None-Match': '"other"' } })).status, 200);
  for (const bad of ['/..%2Fdb', '/../db', '/%2e%2e/index.js', '/app/app.mjs', '/index.html', '/icons/', '/icons/../app.css', '/app.mjs%00', '//app.css', '/APP.CSS', '/lib/web/app/app.mjs', '/app.css/']) {
    assert.strictEqual((await call('GET', bad)).status, 404, bad);
  }
  assert.strictEqual((await call('POST', '/', { body: {} })).status, 404);
  assert.strictEqual((await call('GET', '/nope')).headers['x-content-type-options'], 'nosniff', 'on 404s too');
  assert.strictEqual((await call('GET', '/health')).headers['referrer-policy'], 'no-referrer');
  const sw = await call('GET', '/sw.js');
  assert.match(sw.text, /const VERSION = '[0-9a-f]{12}';/);
  assert.ok(!sw.text.includes('__VERSION__'));
  assert.strictEqual((await call('GET', '/app.mjs')).headers['content-type'], 'text/javascript; charset=utf-8');
  assert.strictEqual((await call('GET', '/vm.mjs')).headers['content-type'], 'text/javascript; charset=utf-8');
  assert.strictEqual((await call('GET', '/app.css')).headers['content-type'], 'text/css; charset=utf-8');
  const man = await call('GET', '/manifest.webmanifest');
  assert.strictEqual(man.headers['content-type'], 'application/manifest+json');
  assert.ok(man.body.icons.length >= 3 && man.body.display === 'standalone');
  for (const f of ['icon-32', 'icon-180', 'icon-192', 'icon-512', 'icon-maskable-512']) {
    const icon = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: server.address().port, path: `/icons/${f}.png` }, (res) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => resolve({ res, body: Buffer.concat(b) })); }));
    assert.strictEqual(icon.res.headers['content-type'], 'image/png', f);
    assert.strictEqual(icon.body.subarray(1, 4).toString(), 'PNG', f);
  }
  const fav = await new Promise((resolve) => http.get({ host: '127.0.0.1', port: server.address().port, path: '/favicon.ico' }, (res) => { const b = []; res.on('data', (c) => b.push(c)); res.on('end', () => resolve({ res, body: Buffer.concat(b) })); }));
  assert.strictEqual(fav.res.headers['content-type'], 'image/png');
  assert.strictEqual(fav.body.readUInt32BE(16), 32); // PNG IHDR width
  assert.strictEqual((await call('GET', `${A}/model`)).headers['cache-control'], 'no-store');
  assert.strictEqual((await call('POST', `${A}/login`, { raw: '{}', ct: 'text/plain' })).status, 415);

  // wrong PIN, lockout even with the right PIN
  const wrong = await login(bob, '0000');
  assert.strictEqual(wrong.status, 401);
  assert.deepStrictEqual(wrong.body, { error: 'Wrong PIN.' });
  for (let i = 0; i < 4; i++) await login(bob, '0000');
  const locked = await login(bob, '4321');
  assert.strictEqual(locked.status, 429);
  assert.ok(Number(locked.headers['retry-after']) > 0 && locked.body.retryAfterSec > 0);
  users.locks.clear();

  // cookie and Bearer both work; ac_session is ignored
  const li = await call('POST', `${A}/login`, { body: { userId: anna.id, pin: '1234' } });
  assert.strictEqual(li.status, 200);
  const setCookie = li.headers['set-cookie'][0];
  assert.match(setCookie, /^ac_user=[0-9a-f]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=7776000$/);
  assert.strictEqual(li.body.token, undefined);
  const cookie = { Cookie: setCookie.split(';')[0] };
  assert.strictEqual((await call('GET', `${A}/me`, { headers: cookie })).body.user.name, 'Anna');
  const tokenA = (await login(anna, '1234')).body.token;
  assert.ok(tokenA);
  const meB = (await call('GET', `${A}/me`, { headers: bearer(tokenA) })).body;
  assert.deepStrictEqual(meB.scopes, ['read', 'control', 'view', 'account']);
  assert.strictEqual((await call('GET', `${A}/me`, { headers: { Cookie: `ac_session=${tokenA}` } })).status, 401);
  assert.strictEqual((await call('GET', `${A}/me`, { headers: { Cookie: `ac_user=%E0%A4%A` } })).status, 401, 'malformed cookie');

  // model: only published, only visible, no ids anywhere
  const H = bearer(tokenA);
  const model = await call('GET', `${A}/model`, { headers: H });
  assert.strictEqual(model.status, 200);
  assert.deepStrictEqual(model.body.panels[0].tiles.map((x) => x.label), ['Lamp', 'Dimmer', 'Shutter', 'Evening']);
  assert.deepStrictEqual(model.body.panels[0].values.map((x) => x.label), ['Temp']);
  assert.deepStrictEqual(model.body.scenes.map((x) => x.label), ['Evening']);
  assert.ok(!model.text.includes('Draft lamp'), 'draft-only tile absent');
  for (const e of registry.list()) assert.ok(!model.text.includes(e.id), `entity id ${e.id} leaked`);
  assert.ok(!model.text.includes(rule.id), 'rule id leaked');
  assert.ok(!model.text.includes('Door'), 'admin tile hidden from a user');
  assert.ok(model.body.panels[0].tiles.every((x) => Object.keys(x).join() === 'id,label,sub,icon,kind,tone'));

  // press
  const lampTile = tid('Lamp');
  const p1 = await call('POST', `${A}/tiles/${lampTile}/press`, { headers: H, body: {} });
  assert.strictEqual(p1.status, 200, p1.text);
  assert.strictEqual(p1.body.tile.id, lampTile);
  assert.deepStrictEqual(sent[sent.length - 1], { deviceId: 'LAMP', target: { value: true } });
  const rec = arbiter.history({ entityId: eid('LAMP'), limit: 1 })[0];
  assert.strictEqual(rec.source, 'manual');
  assert.strictEqual(rec.actor, 'Anna');
  assert.strictEqual(arbiter.getLease(eid('LAMP')).reason, 'set in app');
  assert.ok(!p1.text.includes(eid('LAMP')));
  // acked = no echo yet: the tile shows the target, flagged pending; the registry itself stays untouched
  assert.strictEqual(p1.body.status, 'acked');
  assert.strictEqual(p1.body.tile.on, true);
  assert.strictEqual(p1.body.tile.pending, true);
  assert.strictEqual(registry.getState(eid('LAMP')).value, false);
  assert.ok(registry.list().every((e) => !p1.text.includes(e.id)));
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Temp')}/press`, { headers: H, body: {} })).status, 403, 'read-only');
  // a failed command: the user port says something generic, the command log keeps the real reason
  failNext = true;
  const failed = await call('POST', `${A}/tiles/${tid('Dimmer')}/press`, { headers: H, body: { value: 0.4 } });
  assert.strictEqual(failed.status, 502, failed.text);
  assert.strictEqual(failed.body.reason, i18n.t('de', 'reply.deviceNoResponse')); // user texts are German by default
  assert.ok(!failed.text.includes('10.9.9.9'));
  assert.strictEqual(failed.body.tile.pending, undefined, 'failed: no pending');
  assert.strictEqual(failed.body.tile.value, 0);
  assert.ok(arbiter.history({ entityId: eid('DIM'), limit: 1 })[0].reason.includes('10.9.9.9'));
  assert.strictEqual((await call('POST', `${A}/tiles/nope/press`, { headers: H, body: {} })).status, 404);
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Dimmer')}/press`, { headers: H, body: { value: 2 } })).status, 400);
  const dim6 = await call('POST', `${A}/tiles/${tid('Dimmer')}/press`, { headers: H, body: { value: 0.6 } });
  assert.strictEqual(dim6.status, 200);
  assert.strictEqual(dim6.body.tile.value, 0.6);
  assert.strictEqual(dim6.body.tile.on, true);
  assert.strictEqual(dim6.body.tile.pending, true);
  assert.deepStrictEqual(sent[sent.length - 1].target, { value: 0.6 });
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Shutter')}/press`, { headers: H, body: { value: 0.9, tilt: 0.9 } })).status, 200);
  assert.deepStrictEqual(sent[sent.length - 1].target, { value: 0.3, tilt: 0.5 }, 'fixed ignores the body');
  const shutP = await call('POST', `${A}/tiles/${tid('Shutter')}/press`, { headers: H, body: {} });
  assert.strictEqual(shutP.body.tile.pending, undefined, 'shutter: no pending');
  assert.strictEqual(shutP.body.tile.value, 1);
  // wallbox start/stop tile (owner exception 2026-12-09): users press it, the tile shows only what was read (no pending target), a refusal has its own text, guests cannot see it
  {
    registry.sync('sigenergy', [{ deviceId: 'wallbox', channelIndex: 0, field: 'charging', capability: 'switch', name: 'Wallbox', room: 'Wohnzimmer', value: false }]);
    const wbId = registry.idFor('sigenergy', 'wallbox', 0, 'charging');
    const wbLink = { type: 'entity', entityId: wbId, action: 'toggle' };
    const wbBad = panels.save({ name: 'WB', tiles: [t('Wallbox', wbLink)] });
    const pubBad = panels.publish(wbBad.id);
    assert.strictEqual(pubBad.ok, false, 'not visible to everyone');
    assert.ok(pubBad.errors.some((e) => e.code === 'wallboxVisibility'));
    panels.delete(wbBad.id);
    const wbPanel = panels.save({ name: 'Wallbox', tiles: [t('Wallbox', wbLink, { visibleTo: 'household' })] });
    assert.ok(panels.publish(wbPanel.id).ok);
    const wbTile = tid('Wallbox', wbPanel);
    const wp = await call('POST', `${A}/tiles/${wbTile}/press`, { headers: H, body: {} });
    assert.strictEqual(wp.status, 200, wp.text);
    assert.strictEqual(wp.body.status, 'acked');
    assert.deepStrictEqual(sent[sent.length - 1], { deviceId: 'wallbox', target: { value: true } });
    assert.strictEqual(wp.body.tile.pending, undefined, 'no optimistic echo for the wallbox');
    assert.strictEqual(wp.body.tile.on, false, 'the tile shows the read value');
    const realSend = arbiter.send;
    arbiter.send = async () => { throw new Error('wallbox: start at most every 5 min'); };
    const wr = await call('POST', `${A}/tiles/${wbTile}/press`, { headers: H, body: {} });
    arbiter.send = realSend;
    assert.strictEqual(wr.status, 502);
    assert.strictEqual(wr.body.reason, i18n.t('de', 'reply.wallboxRefused'));
    assert.ok(!wr.text.includes('5 min') && !wr.text.includes(wbId));
    const guestTok = (await login(gast, undefined)).body.token;
    assert.strictEqual((await call('POST', `${A}/tiles/${wbTile}/press`, { headers: bearer(guestTok), body: {} })).status, 403, 'a guest cannot press it');
    panels.delete(wbPanel.id);
  }
  // echoed: the registry already has the new value, so no pending flag
  echoNext = true;
  const echoed = await call('POST', `${A}/tiles/${tid('Dimmer')}/press`, { headers: H, body: { value: 0.2 } });
  assert.strictEqual(echoed.body.status, 'echoed', echoed.text);
  assert.strictEqual(echoed.body.tile.pending, undefined);
  registry.sync('hm', [item('DIM', 'dimmer', 0)]);
  assert.strictEqual((await call('POST', `${A}/tiles/${lampTile}/press`, { headers: H, raw: 'x' })).status, 400);
  assert.strictEqual((await call('POST', `${A}/tiles/${lampTile}/press`, { headers: H, raw: '{}', ct: 'text/plain' })).status, 415);
  assert.strictEqual((await call('POST', `${A}/tiles/${lampTile}/press`, { body: {} })).status, 401);

  // admin-only tile
  const doorTile = tid('Door');
  assert.strictEqual((await call('POST', `${A}/tiles/${doorTile}/press`, { headers: H, body: {} })).status, 403);
  const tokenB = (await login(bob, '4321')).body.token;
  assert.ok((await call('GET', `${A}/model`, { headers: bearer(tokenB) })).body.panels[0].tiles.some((x) => x.label === 'Door'));
  const dr = await call('POST', `${A}/tiles/${doorTile}/press`, { headers: bearer(tokenB), body: {} });
  assert.strictEqual(dr.status, 200, dr.text);
  assert.deepStrictEqual(sent[sent.length - 1].target, { value: 'UNLOCKED' });
  assert.strictEqual(dr.body.tile.pending, undefined, 'lock: no pending');
  assert.strictEqual(dr.body.tile.on, true);

  // guest: no PIN, no view
  const g = await login(gast);
  assert.strictEqual(g.status, 200);
  const GH = bearer(g.body.token);
  assert.deepStrictEqual((await call('GET', `${A}/me`, { headers: GH })).body.scopes, ['read', 'control']);
  assert.strictEqual((await call('GET', `${A}/view`, { headers: GH })).status, 403);
  const gd = await call('POST', `${A}/tiles/${doorTile}/press`, { headers: GH, body: {} });
  assert.strictEqual(gd.status, 403);
  assert.strictEqual(gd.body.tile, undefined);
  // language: per-user override needs the account scope (no guests, no API tokens)
  assert.strictEqual((await call('GET', `${A}/me`, { headers: GH })).body.lang, 'de', 'household default');
  assert.strictEqual((await call('PUT', `${A}/lang`, { headers: GH, body: { lang: 'en' } })).status, 403, 'guest lang');
  const langApi = users.createToken(anna.id, { kind: 'api', scopes: ['read', 'control'] });
  assert.strictEqual((await call('PUT', `${A}/lang`, { headers: bearer(langApi.token), body: { lang: 'en' } })).status, 403, 'api token lang');
  assert.strictEqual((await call('PUT', `${A}/lang`, { body: { lang: 'en' } })).status, 401);
  assert.strictEqual((await call('PUT', `${A}/lang`, { headers: bearer(tokenA), body: { lang: 'fr' } })).status, 400);
  assert.strictEqual((await call('PUT', `${A}/lang`, { headers: bearer(tokenA), body: {} })).status, 400);
  assert.strictEqual((await call('PUT', `${A}/lang`, { headers: bearer(tokenA), body: { lang: 'en' } })).status, 200);
  assert.strictEqual((await call('GET', `${A}/me`, { headers: bearer(tokenA) })).body.lang, 'en');
  assert.strictEqual((await call('GET', `${A}/me`, { headers: GH })).body.lang, 'de', 'others unaffected');
  assert.strictEqual((await call('PUT', `${A}/lang`, { headers: bearer(tokenA), body: { lang: null } })).status, 200);
  assert.strictEqual((await call('GET', `${A}/me`, { headers: bearer(tokenA) })).body.lang, 'de', 'null = household');
  assert.strictEqual((await call('GET', `${A}/login-options`)).body.lang, 'de');
  assert.strictEqual((await call('PUT', `${A}/view`, { headers: GH, body: { items: [] } })).status, 403);
  assert.strictEqual((await call('GET', `${A}/model`, { headers: GH })).body.panels[0].tiles.length, 4);
  // start screen: per person, sessions only (no guests, no API tokens)
  assert.strictEqual((await call('PUT', `${A}/view/start`, { body: { start: 'me' } })).status, 401);
  assert.strictEqual((await call('PUT', `${A}/view/start`, { headers: GH, body: { start: 'me' } })).status, 403, 'guest start');
  assert.strictEqual((await call('PUT', `${A}/view/start`, { headers: bearer(langApi.token), body: { start: 'me' } })).status, 403, 'api token start');
  for (const bad of [{ start: 'x' }, {}, { start: null }]) assert.strictEqual((await call('PUT', `${A}/view/start`, { headers: bearer(tokenA), body: bad })).status, 400);
  assert.strictEqual((await call('GET', `${A}/view`, { headers: bearer(tokenA) })).body.start, 'home');
  const st = await call('PUT', `${A}/view/start`, { headers: bearer(tokenA), body: { start: 'me' } });
  assert.deepStrictEqual([st.status, st.body], [200, { start: 'me' }]);
  assert.strictEqual((await call('GET', `${A}/view`, { headers: bearer(tokenA) })).body.start, 'me');
  assert.strictEqual((await call('GET', `${A}/view`, { headers: bearer(tokenB) })).body.start, 'home', 'others unaffected');
  assert.strictEqual((await call('PUT', `${A}/view`, { headers: bearer(tokenA), body: { items: [] } })).status, 200);
  assert.strictEqual((await call('GET', `${A}/view`, { headers: bearer(tokenA) })).body.start, 'me', 'saving the view keeps the start');
  assert.strictEqual((await call('GET', `${A}/view/start`, { headers: bearer(tokenA) })).status, 404);
  assert.strictEqual((await call('PUT', `${A}/view/start`, { headers: bearer(tokenA), body: { start: 'home' } })).body.start, 'home');

  // AI request box flag: off by default, on only when the provider is enabled and the role is not guest
  assert.strictEqual(model.body.aiRequests, false);
  setSetting(db, 'ai', { enabled: true });
  assert.strictEqual((await call('GET', `${A}/model`, { headers: H })).body.aiRequests, true);
  assert.strictEqual((await call('GET', `${A}/model`, { headers: GH })).body.aiRequests, false, 'guest');
  setSetting(db, 'ai', { enabled: false });
  assert.strictEqual((await call('GET', `${A}/model`, { headers: H })).body.aiRequests, false);

  // energy: login required, unset -> {configured:false}, role check, no entity ids
  assert.strictEqual((await call('GET', `${A}/energy`)).status, 401);
  assert.deepStrictEqual((await call('GET', `${A}/energy`, { headers: H })).body, { configured: false });
  assert.strictEqual((await call('GET', `${A}/model`, { headers: H })).body.energy, false);
  energy.save({ pvPower: eid('PV') });
  assert.strictEqual((await call('GET', `${A}/energy`, { headers: GH })).status, 403, 'guest');
  const en = await call('GET', `${A}/energy`, { headers: H });
  assert.strictEqual(en.status, 200);
  assert.strictEqual(en.body.configured, true);
  assert.strictEqual(en.body.now.pvW, 3200);
  assert.ok(!en.text.includes(eid('PV')), 'no entity id in the energy payload');
  assert.strictEqual((await call('GET', `${A}/model`, { headers: H })).body.energy, true);
  assert.strictEqual((await call('GET', `${A}/model`, { headers: GH })).body.energy, false);
  const bobH = bearer((await login(bob, '4321')).body.token);
  assert.strictEqual((await call('GET', `${A}/energy`, { headers: bobH })).status, 200, 'admin');
  energy.save({ pvPower: eid('PV'), visibleTo: 'everyone' });
  assert.strictEqual((await call('GET', `${A}/energy`, { headers: GH })).status, 200, 'everyone');
  energy.save({ pvPower: eid('PV'), visibleTo: 'admins' });
  assert.strictEqual((await call('GET', `${A}/energy`, { headers: H })).status, 403, 'admins only');
  assert.strictEqual((await call('GET', `${A}/model`, { headers: H })).body.energy, false);
  energy.save({ pvPower: eid('PV') });

  // energy report (daily totals): read scope, never for guests, same visibility as the screen, 7/30 only, no entity ids
  assert.strictEqual((await call('GET', `${A}/energy/days/7`)).status, 401, 'report: login required');
  assert.strictEqual((await call('GET', `${A}/energy/days/7`, { headers: GH })).status, 403, 'report: guest');
  energy.save({ pvPower: eid('PV'), visibleTo: 'everyone' });
  assert.strictEqual((await call('GET', `${A}/energy/days/7`, { headers: GH })).status, 403, 'report: guest even when visible to everyone');
  energy.save({ pvPower: eid('PV'), visibleTo: 'admins' });
  assert.strictEqual((await call('GET', `${A}/energy/days/7`, { headers: H })).status, 403, 'report: user on admins-only');
  assert.strictEqual((await call('GET', `${A}/energy/days/7`, { headers: bobH })).status, 200, 'report: admin');
  energy.save({ pvPower: eid('PV') });
  const rep = await call('GET', `${A}/energy/days/7`, { headers: H });
  assert.strictEqual(rep.status, 200);
  assert.strictEqual((await call('GET', `${A}/energy/days/30`, { headers: H })).status, 200);
  assert.strictEqual((await call('GET', `${A}/energy/days/8`, { headers: H })).status, 404, 'report: only 7 or 30');
  assert.ok(!rep.text.includes(eid('PV')), 'no entity id in the report');
  {
    const rt = users.createToken(anna.id, { kind: 'api', label: 'rep', scopes: ['trigger'] }).token;
    assert.strictEqual((await call('GET', `${A}/energy/days/7`, { headers: { Authorization: `Bearer ${rt}` } })).status, 403, 'report: trigger token has no read scope');
  }

  // consumption card (energy/home): same gates as the report, no entity ids
  {
    assert.strictEqual((await call('GET', `${A}/energy/home`)).status, 401, 'home: login required');
    assert.strictEqual((await call('GET', `${A}/energy/home`, { headers: GH })).status, 403, 'home: guest');
    energy.save({ pvPower: eid('PV'), visibleTo: 'everyone' });
    assert.strictEqual((await call('GET', `${A}/energy/home`, { headers: GH })).status, 403, 'home: guest even when visible to everyone');
    energy.save({ pvPower: eid('PV'), visibleTo: 'admins' });
    assert.strictEqual((await call('GET', `${A}/energy/home`, { headers: H })).status, 403, 'home: user on admins-only');
    assert.strictEqual((await call('GET', `${A}/energy/home`, { headers: bobH })).status, 200, 'home: admin');
    energy.save({ pvPower: eid('PV') });
    const hm = await call('GET', `${A}/energy/home`, { headers: H });
    assert.strictEqual(hm.status, 200, 'home: user');
    assert.ok(!hm.text.includes(eid('PV')), 'no entity id in the consumption card');
    const ht = users.createToken(anna.id, { kind: 'api', label: 'home-t', scopes: ['trigger'] }).token;
    assert.strictEqual((await call('GET', `${A}/energy/home`, { headers: { Authorization: `Bearer ${ht}` } })).status, 403, 'home: trigger token');
    const hr = users.createToken(anna.id, { kind: 'api', label: 'home-r', scopes: ['read'] }).token;
    assert.strictEqual((await call('GET', `${A}/energy/home`, { headers: { Authorization: `Bearer ${hr}` } })).status, 200, 'home: read token');
  }

  // view round trip, surviving new Users and server instances
  assert.deepStrictEqual((await call('GET', `${A}/view`, { headers: H })).body, { items: [], start: 'home' });
  assert.strictEqual((await call('PUT', `${A}/view`, { headers: H, body: { items: [{ tileId: doorTile }] } })).status, 400, 'invisible tile');
  assert.strictEqual((await call('PUT', `${A}/view`, { headers: H, body: { items: [{ tileId: 'nope' }] } })).status, 400);
  assert.strictEqual((await call('PUT', `${A}/view`, { headers: H, body: { items: [{ tileId: lampTile }, { tileId: tid('Dimmer') }] } })).status, 200);
  await new Promise((r) => { server.closeAllConnections(); server.close(r); });
  const users2 = new Users({ db, bus });
  server = await new Promise((r) => { const s = createUserServer({ users: users2, panels, registry, variables, ruleStore, arbiter, runtime, bus, energy, energyThrottleMs: 400, log: () => {} }); s.listen(0, '127.0.0.1', () => r(s)); });
  assert.deepStrictEqual((await call('GET', `${A}/view`, { headers: H })).body.items.map((i) => i.tileId), [lampTile, tid('Dimmer')]);

  // SSE
  const events = [];
  const em = new EventEmitter();
  let sseRes;
  const sse = http.get({ host: '127.0.0.1', port: server.address().port, path: `${A}/events`, headers: cookie }, (res) => {
    assert.strictEqual(res.headers['cache-control'], 'no-store');
    sseRes = res;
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
  assert.deepStrictEqual(snap.data.tiles.map((x) => x.id).sort(), [lampTile, tid('Dimmer'), tid('Shutter'), tid('Evening'), tid('Temp')].sort());
  assert.ok(!JSON.stringify(snap.data).includes(doorTile));
  registry.sync('hm', [item('LOCK', 'lock', 'UNLOCKED')]); // hidden from Anna
  registry.sync('hm', [item('DRAFT', 'switch', true)]); // not published
  await sleep(150);
  assert.strictEqual(events.filter((e) => e.event === 'tile').length, 0, 'nothing for hidden or unpublished entities');
  registry.sync('hm', [item('LAMP', 'switch', true)]);
  const tileEv = await until((e) => e.event === 'tile', 'tile event');
  assert.strictEqual(tileEv.data.id, lampTile);
  assert.strictEqual(tileEv.data.text, i18n.t('de', 'val.on')); // the user port speaks the household language
  assert.strictEqual(tileEv.data.on, true);
  assert.ok(panels.publish(draftOnly.id).ok);
  assert.ok((await until((e) => e.event === 'model', 'model event')).data.version);
  assert.ok(!JSON.stringify(events).includes(eid('LAMP')), 'no entity id in events');

  // energy SSE: first change goes out at once, the burst after it is merged into one event after the throttle window
  registry.sync('hm', [item('PV', 'power', 3.0, { unit: 'kW' })]);
  const e1 = await until((e) => e.event === 'energy', 'energy event');
  assert.strictEqual(e1.data.now.pvW, 3000);
  registry.sync('hm', [item('PV', 'power', 2.5, { unit: 'kW' })]);
  registry.sync('hm', [item('PV', 'power', 2.0, { unit: 'kW' })]);
  await sleep(150);
  assert.strictEqual(events.filter((e) => e.event === 'energy').length, 1, 'throttled');
  await until((e) => e.event === 'energy' && e.data.now.pvW === 2000, 'trailing energy event');
  assert.strictEqual(events.filter((e) => e.event === 'energy').length, 2);
  assert.ok(!JSON.stringify(events).includes(eid('PV')), 'no entity id in energy events');
  energy.save({ pvPower: eid('PV'), visibleTo: 'admins' }); // Anna may not get it any more
  await sleep(450);
  registry.sync('hm', [item('PV', 'power', 1.0, { unit: 'kW' })]);
  await sleep(200);
  assert.strictEqual(events.filter((e) => e.event === 'energy').length, 2, 'not sent to a role that may not see it');
  energy.save({ pvPower: eid('PV') });

  // scene press: source scene, actor Anna
  const sc = await call('POST', `${A}/tiles/${tid('Evening')}/press`, { headers: H, body: {} });
  assert.strictEqual(sc.status, 200, sc.text);
  assert.strictEqual(sc.body.status, 'started');
  assert.ok(!sc.text.includes(rule.id));
  let srec;
  for (let i = 0; i < 40 && !srec; i++) { await sleep(25); srec = arbiter.history({ entityId: eid('LAMP2') })[0]; }
  assert.strictEqual(srec.source, 'scene');
  assert.strictEqual(srec.actor, 'Anna');
  assert.deepStrictEqual(sent[sent.length - 1], { deviceId: 'LAMP2', target: { value: true } });

  // F8: scene presses share the webhook limiter (10 per minute per token); a toggle tile is not limited
  const HB = bobH;
  const scenePress = () => call('POST', `${A}/tiles/${tid('Evening')}/press`, { headers: HB, body: {} });
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await scenePress()).status);
  assert.ok(codes.slice(0, 10).every((c) => c === 200 || c === 409), JSON.stringify(codes));
  const limited = await scenePress();
  assert.strictEqual(limited.status, 429, JSON.stringify(codes));
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  for (let i = 0; i < 12; i++) assert.notStrictEqual((await call('POST', `${A}/tiles/${tid('Lamp')}/press`, { headers: HB, body: {} })).status, 429, 'toggle presses are not limited');

  // F1: a guest may not run a scene that unlocks; publish refuses it, and press time re-checks after a rule edit
  const vu = validateRule({ name: 'Open door', enabled: true, triggers: [{ type: 'manual' }],
    branches: [{ conditions: [], actions: [{ type: 'lock', entityId: eid('LOCK'), targetLockState: 'UNLOCKED', label: 'Door' }] }] }, { registry, variables, groups, calendar, notify });
  assert.ok(vu.ok, JSON.stringify(vu.errors));
  const urule = ruleStore.save(vu.rule);
  const bad = panels.save({ name: 'Bad', tiles: [t('Open', { type: 'scene', ruleId: urule.id })] });
  const pr = panels.publish(bad.id);
  assert.ok(!pr.ok && /unlocks/.test(JSON.stringify(pr.errors)), 'everyone-visible unlocking scene refused');
  const okp = panels.save({ id: bad.id, name: 'Bad', tiles: [t('Open', { type: 'scene', ruleId: urule.id }, { visibleTo: 'household' })] });
  assert.ok(panels.publish(okp.id).ok);
  const sentBefore = sent.length;
  const openId = tid('Open', okp);
  assert.strictEqual((await call('POST', `${A}/tiles/${openId}/press`, { headers: GH, body: {} })).status, 403, 'guest cannot see household tile');
  const ev = validateRule({ name: 'Light', enabled: true, triggers: [{ type: 'manual' }],
    branches: [{ conditions: [], actions: [{ type: 'switch', entityId: eid('LAMP2'), on: true, label: 'L' }] }] }, { registry, variables, groups, calendar, notify });
  const erule = ruleStore.save(ev.rule);
  const late = panels.save({ name: 'Late', tiles: [t('Late', { type: 'scene', ruleId: erule.id })] });
  assert.ok(panels.publish(late.id).ok);
  const lateId = tid('Late', late);
  ruleStore.save({ ...vu.rule, id: erule.id }); // edited after publishing: now unlocks
  assert.strictEqual((await call('POST', `${A}/tiles/${lateId}/press`, { headers: GH, body: {} })).status, 403, 'guest blocked at press time');
  await sleep(100);
  assert.strictEqual(sent.length, sentBefore, 'no command reached the arbiter');
  assert.strictEqual((await call('POST', `${A}/tiles/${lateId}/press`, { headers: H, body: {} })).status, 200, 'household may run it');

  // guests: the unlock check follows variables, and a wallbox scene is refused at press time and at publish
  {
    variables.save({ id: 'arrive', name: 'Arrive', type: 'boolean', value: 'false' });
    const save = (name, actions, triggers = [{ type: 'manual' }]) => { const vr = validateRule({ name, enabled: true, triggers, branches: [{ conditions: [], actions }] }, { registry, variables, groups, calendar, notify }); assert.ok(vr.ok, JSON.stringify(vr.errors)); return ruleStore.save(vr.rule); };
    const setArrive = save('Set arrive', [{ type: 'variable', varId: 'arrive', value: 'true' }]);
    const boxRule = save('Box', [{ type: 'switch', entityId: eid('LAMP2'), on: true, label: 'L' }]);
    const p = panels.save({ name: 'Guests', tiles: [t('Arrive', { type: 'scene', ruleId: setArrive.id }), t('Box', { type: 'scene', ruleId: boxRule.id })] });
    assert.ok(panels.publish(p.id).ok);
    save('Unlock on arrive', [{ type: 'lock', entityId: eid('LOCK'), targetLockState: 'UNLOCKED', label: 'Door' }], [{ type: 'event', entityId: 'var:arrive', op: '=', to: 'true' }]);
    registry.sync('sigenergy', [{ deviceId: 'wallbox', channelIndex: 0, field: 'charging', capability: 'switch', name: 'Wallbox', value: false }]);
    ruleStore.save({ ...boxRule, branches: [{ conditions: [], actions: [{ type: 'switch', entityId: registry.idFor('sigenergy', 'wallbox', 0, 'charging'), on: true }] }] }); // edited after publishing
    const n = sent.length;
    for (const l of ['Arrive', 'Box']) assert.strictEqual((await call('POST', `${A}/tiles/${tid(l, p)}/press`, { headers: GH, body: {} })).status, 403, `guest: ${l}`);
    await sleep(100);
    assert.strictEqual(sent.length, n, 'nothing sent');
    assert.strictEqual(variables.get('arrive').value, false);
    assert.ok(panels.publish(p.id).errors.some((e) => e.code === 'wallboxVisibility'), 'republish refused');
  }

  // per-tile flags: a Face ID button is app-only, a button runs a rule that is switched off, a deleted rule dangles
  {
    const mkRuleG = (name, enabled) => { const vr = validateRule({ name, enabled, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: eid('LAMP2'), on: true, label: 'L' }] }] }, { registry, variables, groups, calendar, notify }); assert.ok(vr.ok, JSON.stringify(vr.errors)); return ruleStore.save(vr.rule); };
    const pkRule = mkRuleG('PK button', true);
    const offRule = mkRuleG('Switched off', false);
    const goneRule = mkRuleG('Soon gone', true);
    const fp = panels.save({ name: 'Flags', tiles: [
      t('Pk', { type: 'scene', ruleId: pkRule.id }, { visibleTo: 'household', passkey: true }),
      t('Off', { type: 'scene', ruleId: offRule.id }, { visibleTo: 'household', confirm: true }),
      t('Gone', { type: 'scene', ruleId: goneRule.id }, { visibleTo: 'household' }),
    ] });
    assert.ok(panels.publish(fp.id).ok);
    const trg = users.createToken(anna.id, { kind: 'api', label: 'flags', scopes: ['trigger', 'account'] }).token;
    const TH = { Authorization: `Bearer ${trg}` };
    const lampsBefore = sent.length;
    assert.strictEqual((await call('POST', `${A}/scenes/${tid('Pk', fp)}/run`, { headers: TH, raw: '', ct: 'text/plain' })).status, 403, 'bearer scene run of a Face ID button');
    const shortcuts = await call('GET', `${A}/shortcuts`, { headers: TH });
    assert.strictEqual(shortcuts.status, 200);
    assert.ok(!shortcuts.body.scenes.some((x) => x.label === 'Pk') && shortcuts.body.scenes.some((x) => x.label === 'Off'), 'Face ID button not offered as a shortcut');
    await sleep(100);
    assert.strictEqual(sent.length, lampsBefore, 'nothing ran');
    // a scene button on a switched-off rule still runs (conditions still apply)
    const off = await call('POST', `${A}/tiles/${tid('Off', fp)}/press`, { headers: H, body: {} });
    assert.strictEqual(off.status, 200, off.text); assert.strictEqual(off.body.status, 'started');
    // deleting the rule after publishing: press 404, tile unavailable
    ruleStore.delete(goneRule.id);
    assert.strictEqual((await call('POST', `${A}/tiles/${tid('Gone', fp)}/press`, { headers: H, body: {} })).status, 404);
    assert.strictEqual(require('../lib/panels/model').tileState(panels.tile(tid('Gone', fp)).tile, { registry, variables, ruleStore }).available, false);
    // the shared limiter still applies to flagged-free buttons
    const codes2 = [];
    for (let i = 0; i < 12; i++) codes2.push((await call('POST', `${A}/tiles/${tid('Off', fp)}/press`, { headers: H, body: {} })).status);
    assert.ok(codes2.includes(429), JSON.stringify(codes2));
  }

  // logout ends the session and its stream
  const closed = new Promise((r) => sseRes.on('close', r));
  assert.strictEqual((await call('POST', `${A}/logout`, { headers: cookie, body: {} })).body.ok, true);
  await closed;
  assert.strictEqual((await call('GET', `${A}/me`, { headers: cookie })).status, 401);
  assert.strictEqual((await call('GET', `${A}/me`, { headers: H })).status, 200, 'the other session lives on');
  // revoking all sessions of a user ends every stream
  users2.revokeUser(anna.id);
  assert.strictEqual((await call('GET', `${A}/me`, { headers: H })).status, 401);

  // F11: a role change closes the open stream of an API token (it reconnects with the new role)
  const carl = users2.save({ name: 'Carl', role: 'user', pin: '1357' });
  const ctoken = users2.createToken(carl.id, { kind: 'api', scopes: ['read'] });
  const cres = await new Promise((resolve) => { http.get({ host: '127.0.0.1', port: server.address().port, path: `${A}/events`, headers: bearer(ctoken.token) }, resolve); });
  assert.strictEqual(cres.statusCode, 200);
  const cclosed = new Promise((r) => cres.on('close', r));
  cres.resume();
  users2.save({ id: carl.id, name: 'Carl', role: 'admin' });
  await cclosed;
  assert.strictEqual((await call('GET', `${A}/me`, { headers: bearer(ctoken.token) })).body.user.role, 'admin', 'the token itself lives on, with the new role');

  // F3: alerts in the app. Read-only GET, non-guests only, rows carry no entity id / alert key / href.
  sse.destroy();
  await new Promise((r) => { server.closeAllConnections(); server.close(r); });
  const seenRoles = [];
  const rowsFor = { user: [{ kind: 'battery', level: 'warn', name: 'Lampe', room: 'Wohnzimmer', sinceMs: 1700000000000, tileId: lampTile }, { kind: 'weather.heat', level: 'warn', name: '', room: '', sinceMs: 1700000000000, tileId: null }],
    admin: [{ kind: 'battery', level: 'warn', name: 'Lampe', room: 'Wohnzimmer', sinceMs: 1700000000000, tileId: lampTile }, { kind: 'backup', level: 'err', name: '', room: '', sinceMs: 1700000000000, tileId: null }] };
  const fakeAlerts = { forRole: (role) => { seenRoles.push(role); return rowsFor[role] || []; } };
  const withAlerts = (extra) => new Promise((r) => { const s = createUserServer({ users: users2, panels, registry, variables, ruleStore, arbiter, runtime, bus, energy, log: () => {}, ...extra }); s.listen(0, '127.0.0.1', () => r(s)); });
  server = await withAlerts({});
  const tA = (await login(anna, '1234')).body.token;
  assert.strictEqual((await call('GET', `${A}/alerts`, { headers: bearer(tA) })).status, 404, 'no alerts instance passed: the route does not exist');
  await new Promise((r) => { server.closeAllConnections(); server.close(r); });
  server = await withAlerts({ alerts: fakeAlerts });
  const tAn = (await login(anna, '1234')).body.token;
  const tBo = (await login(bob, '4321')).body.token;
  const tGa = (await login(gast)).body.token;
  assert.strictEqual((await call('GET', `${A}/alerts`)).status, 401, 'login required');
  assert.strictEqual((await call('GET', `${A}/alerts`, { headers: bearer(tGa) })).status, 403, 'guest has the read scope but gets nothing');
  assert.deepStrictEqual(seenRoles, [], 'the guest never reaches the alert list');
  const trig = users2.createToken(anna.id, { kind: 'api', scopes: ['trigger'] });
  assert.strictEqual((await call('GET', `${A}/alerts`, { headers: bearer(trig.token) })).status, 403, 'token without read scope');
  const ra = await call('GET', `${A}/alerts`, { headers: bearer(tAn) });
  assert.strictEqual(ra.status, 200, ra.text);
  assert.deepStrictEqual(Object.keys(ra.body), ['alerts']);
  assert.deepStrictEqual(ra.body.alerts.map((x) => x.kind), ['battery', 'weather.heat'], 'user: device alert on a visible tile plus weather');
  assert.deepStrictEqual((await call('GET', `${A}/alerts`, { headers: bearer(tBo) })).body.alerts.map((x) => x.kind), ['battery', 'backup'], 'admin: system alerts too');
  assert.deepStrictEqual(seenRoles, ['user', 'admin'], 'the role comes from the session');
  const everything = ra.text + (await call('GET', `${A}/alerts`, { headers: bearer(tBo) })).text;
  for (const secret of [eid('LAMP'), eid('LOCK'), eid('TEMP'), 'LAMP', 'href', 'battery:', 'entityIds', 'key"']) assert.ok(!everything.includes(secret), `alerts response leaks ${secret}`);
  { const w = await call('POST', `${A}/alerts`, { headers: bearer(tAn), body: {} }); assert.ok([400, 404].includes(w.status) && !w.text.includes('alerts'), 'no write route'); }
  { const w = await call('DELETE', `${A}/alerts`, { headers: bearer(tAn), body: {} }); assert.ok([400, 404].includes(w.status) && !w.text.includes('alerts'), 'no write route'); }
  // SSE: a payload-free `alerts` event reaches a user, never a guest
  const stream = (token) => {
    const got = [];
    const r = http.get({ host: '127.0.0.1', port: server.address().port, path: `${A}/events`, headers: bearer(token) }, (res) => { res.setEncoding('utf8'); res.on('data', (c) => got.push(c)); });
    return { got: () => got.join(''), end: () => r.destroy() };
  };
  const su = stream(tAn);
  const sg = stream(tGa);
  await sleep(200);
  bus.emit('alerts.changed', { count: 2 });
  await sleep(200);
  assert.ok(/event: alerts\ndata: \{\}\n\n/.test(su.got()), 'user gets the alerts event');
  assert.ok(!sg.got().includes('event: alerts') && sg.got().includes('event: snapshot'), 'guest gets no alerts event');
  assert.ok(!su.got().includes('count'), 'the event carries no payload');
  su.end(); sg.end();
  // wiring guard: index.js really hands the alerts instance to the user server (a unit test alone once hid a missing mount)
  const idx = require('node:fs').readFileSync(path.join(__dirname, '../index.js'), 'utf8');
  assert.ok(/createUserServer\(\{[^\n]*\bclimate, alerts, log, tls: userTls/.test(idx), 'index.js passes alerts to createUserServer');
  assert.ok(/const alerts = new Alerts\(/.test(idx));
  const uapi = require('node:fs').readFileSync(path.join(__dirname, '../lib/web/userApi.js'), 'utf8');
  assert.ok(/m === 'GET' && path === 'alerts' && alerts/.test(uapi) && !/path === 'alerts'[^\n]*(POST|PUT|DELETE)|(POST|PUT|DELETE)[^\n]*path === 'alerts'/.test(uapi), 'userApi: one GET alerts route');

  // ---- G6a: server-written texts come in the signed-in user's language (user override, else household; guests: household)
  users.setLang(bob.id, 'en');
  const tBoEn = (await login(bob, '4321')).body.token;
  const snapOf = async (token) => { const st = stream(token); await sleep(200); const m = /event: snapshot\ndata: (.*)\n/.exec(st.got()); st.end(); return JSON.parse(m[1]).tiles; };
  const textOf = (tiles, label) => tiles.find((x) => x.id === tid(label)).text;
  const [tsAn, tsEn, tsGa] = [await snapOf(tAn), await snapOf(tBoEn), await snapOf(tGa)];
  assert.strictEqual(textOf(tsAn, 'Temp'), '21,5 °C', 'German decimal comma for the household language');
  assert.strictEqual(textOf(tsEn, 'Temp'), '21.5 °C');
  assert.strictEqual(textOf(tsGa, 'Temp'), '21,5 °C', 'a guest gets the household language');
  assert.deepStrictEqual([textOf(tsAn, 'Shutter'), textOf(tsEn, 'Shutter')], [i18n.t('de', 'val.closed'), i18n.t('en', 'val.closed')]);
  assert.notStrictEqual(i18n.t('de', 'val.closed'), i18n.t('en', 'val.closed'));
  // the same tile in both languages through the model-less pure function: without lang it stays English
  const { tileState } = require('../lib/panels/model');
  const lampT = panels.tile(lampTile).tile;
  const dps = { registry, variables, ruleStore };
  assert.deepStrictEqual([tileState(lampT, dps).text, tileState(lampT, dps, 'en').text, tileState(lampT, dps, 'de').text], [i18n.t('en', 'val.on'), i18n.t('en', 'val.on'), i18n.t('de', 'val.on')]);
  assert.strictEqual(tileState(lampT, dps).text, 'On');
  // presses: scene reason and webhook-style texts per language
  const press = (token) => call('POST', `${A}/tiles/${tid('Evening')}/press`, { headers: bearer(token), body: {} });
  const [pAn, pEn, pGa] = [await press(tAn), await press(tBoEn), await press(tGa)];
  assert.deepStrictEqual([pAn.body.reason, pEn.body.reason, pGa.body.reason], [i18n.t('de', 'reply.sceneStarted'), i18n.t('en', 'reply.sceneStarted'), i18n.t('de', 'reply.sceneStarted')]);
  const hook = (user) => users.createToken(user.id, { kind: 'api', label: 'g6a', scopes: ['trigger'] }).token;
  const runUnknown = (token) => call('POST', `${A}/scenes/nope/run`, { headers: bearer(token), raw: '', ct: 'text/plain' });
  const [hAn, hEn, hNo] = [await runUnknown(hook(anna)), await runUnknown(hook(bob)), await call('POST', `${A}/scenes/nope/run`, { raw: '', ct: 'text/plain' })];
  assert.deepStrictEqual([hAn.status, hAn.text, hEn.text, hNo.status, hNo.text], [404, i18n.t('de', 'reply.unknownScene'), i18n.t('en', 'reply.unknownScene'), 401, i18n.t('de', 'reply.loginRequired')]);
  // errors stay English
  assert.strictEqual((await call('POST', `${A}/tiles/nope/press`, { headers: bearer(tAn), body: {} })).body.error, 'unknown tile');
  // the hub computes a tile once per language in use, not once per client
  const calls = (n) => { const orig = registry.getState.bind(registry); let c = 0; registry.getState = (id) => { if (id === eid('LAMP')) c++; return orig(id); }; return async () => { await sleep(150); registry.getState = orig; return c; }; };
  const flip = (() => { let on = registry.getState(eid('LAMP')).value === true; return () => { on = !on; registry.sync('hm', [item('LAMP', 'switch', on)]); }; })();
  const streams = [stream(tAn), stream(tBoEn)];
  await sleep(200);
  let done = calls(); flip(); const twoLangs = await done();
  streams.push(stream(tAn), stream(tAn), stream(tGa), stream(tBoEn));
  await sleep(200);
  done = calls(); flip(); const sixClients = await done();
  assert.ok(twoLangs >= 2, 'both languages computed');
  assert.strictEqual(sixClients, twoLangs, 'cost stays flat with more clients');
  const lampTexts = streams.map((x) => [...x.got().matchAll(/event: tile\ndata: (.*)\n/g)].map((m) => JSON.parse(m[1])).filter((e) => e.id === lampTile).map((e) => e.text));
  assert.ok(lampTexts[0].every((x) => x === i18n.t('de', 'val.on') || x === i18n.t('de', 'val.off')) && lampTexts[1].every((x) => x === 'On' || x === 'Off') && lampTexts[1].length > 0, 'each client got its own language');
  // no entity id, rule id or token in the new texts
  const blob = JSON.stringify([tsAn, tsEn, tsGa, pAn.body, pEn.body, pGa.body, hAn.text, hEn.text, hNo.text, lampTexts]);
  for (const secret of [...registry.list().map((e) => e.id), rule.id, tAn, tBoEn, tGa]) assert.ok(!blob.includes(secret), 'no id or token in server texts');
  streams.forEach((x) => x.end());

  // ---- slice H: climate text, push test text and opt-in labels follow the signed-in user's language (Anna: household de, Bob: en)
  registry.sync('hm', [{ deviceId: 'H1', channelIndex: 0, field: 'setPointTemperature', capability: 'setpoint', name: 'Heating Living', unit: '°C', value: 20, available: true, attrs: { minTemperature: 5, maxTemperature: 30, valvePosition: 0.4, actualTemperature: 20.5 } }]);
  const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, groups, notify, publish: (i, o) => registry.sync('climate', i, o) });
  climate.zoneApi().save({ ...climate.validateZone({ name: 'Living area', setpointEntityIds: [registry.idFor('hm', 'H1', 0, 'setPointTemperature')] }), id: 'z1' });
  climate.ready();
  await climate.settle();
  const pushed = [];
  const webPush = { publicKey: () => 'k', list: () => [], count: () => 1, sendToUser: async (uid, msg) => { pushed.push(msg); return { sent: 1, total: 1 }; } };
  const old = server;
  old.closeAllConnections(); old.close();
  server = await new Promise((r) => { const s = createUserServer({ users, panels, registry, variables, ruleStore, arbiter, runtime, bus, climate, webPush, notify, log: () => {}, adminPort: 0, version: 'test' }); s.listen(0, '127.0.0.1', () => r(s)); });
  const zoneTexts = async (token) => (await call('GET', `${A}/climate`, { headers: bearer(token) })).body;
  const [cDe, cEn] = [await zoneTexts(tAn), await zoneTexts(tBoEn)];
  assert.strictEqual(cDe.zones[0].nowText, '20,5 °C');
  assert.strictEqual(cEn.zones[0].nowText, '20.5 °C');
  assert.notStrictEqual(cDe.summary, cEn.summary, 'summary per language');
  const badTarget = (token) => call('POST', `${A}/climate/zones/z1/target`, { headers: bearer(token), body: { value: 99 } });
  const [bDe, bEn] = [await badTarget(tAn), await badTarget(tBoEn)];
  assert.deepStrictEqual([bDe.status, bEn.status], [400, 400]);
  assert.strictEqual(bDe.body.error, i18n.t('de', 'climate.app.checkTarget', { min: '5', max: '30', step: '0,5' }));
  assert.strictEqual(bEn.body.error, i18n.t('en', 'climate.app.checkTarget', { min: '5', max: '30', step: '0.5' }));
  for (const [token, lang] of [[tAn, 'de'], [tBoEn, 'en']]) {
    const r = await call('POST', `${A}/push/test`, { headers: bearer(token), body: {} });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual([pushed.at(-1).title, pushed.at(-1).body], [i18n.t(lang, 'notify.test.title'), i18n.t(lang, 'notify.test.body')]);
    const ev = (await call('GET', `${A}/push/status`, { headers: bearer(token) })).body.events;
    assert.ok(ev.length > 0 && ev.every((e) => e.label === i18n.t(lang, `event.${e.key}`)), `opt-in labels in ${lang}`);
    const put = await call('PUT', `${A}/push/events`, { headers: bearer(token), body: { key: 'door.unlocked', on: true } });
    assert.strictEqual(put.body.events.find((e) => e.key === 'door.unlocked').label, i18n.t(lang, 'event.door.unlocked'));
  }
  assert.strictEqual(i18n.t('de', 'event.door.unlocked'), 'Tür entriegelt');

  // panel tiles phase 1: shutter presets and extras on the user port
  {
    const rolls = panels.save({ name: 'Rollos', tiles: [
      t('Rollo', { type: 'entity', entityId: eid('SHUT'), action: 'level' }, { visibleTo: 'household', shutter: { updown: true, presets: [{ label: 'Halb', pct: 50, tilt: 0.5 }, { label: 'Zu', pct: 100 }] }, show: { extra: [{ entityId: eid('TEMP'), label: 'Raum' }, { attr: 'tilt' }] } }),
      t('Lampe', { type: 'entity', entityId: eid('LAMP'), action: 'toggle' }, { visibleTo: 'household' }),
    ] });
    assert.ok(panels.publish(rolls.id).ok);
    const rId = tid('Rollo', rolls);
    const lampId = tid('Lampe', rolls);
    const tokAnna = (await login(anna, '1234')).body.token;
    const tokGuest = (await call('POST', `${A}/login`, { body: { userId: gast.id, bearer: true } })).body.token;
    const model = await call('GET', `${A}/model`, { headers: bearer(tokAnna) });
    const rv = model.body.panels.find((p) => p.name === 'Rollos').tiles.find((x) => x.id === rId);
    assert.deepStrictEqual(rv.shutter, { updown: true, presets: [{ i: 0, label: 'Halb', pct: 50 }, { i: 1, label: 'Zu', pct: 100 }] });
    for (const bad of [eid('SHUT'), eid('TEMP'), 'entityId', 'ruleId']) assert.ok(!JSON.stringify(model.body).includes(bad), `no id leaked: ${bad}`);
    // preset press goes through the arbiter as a manual command
    sent.length = 0;
    const pr = await call('POST', `${A}/tiles/${rId}/press`, { headers: bearer(tokAnna), body: { preset: 0 } });
    assert.strictEqual(pr.status, 200, pr.text);
    assert.deepStrictEqual(sent.map((x) => [x.deviceId, x.target.value, x.target.tilt]), [['SHUT', 0.5, 0.5]]);
    assert.ok(!JSON.stringify(pr.body).includes(eid('TEMP')));
    assert.ok(Array.isArray(pr.body.tile.extra) && pr.body.tile.extra[0].label === 'Raum' && /21[.,]5 °C/.test(pr.body.tile.extra[0].text));
    // deny cases: unknown preset, preset on a non-shutter tile, guest cannot see household tiles
    assert.strictEqual((await call('POST', `${A}/tiles/${rId}/press`, { headers: bearer(tokAnna), body: { preset: 5 } })).status, 400);
    assert.strictEqual((await call('POST', `${A}/tiles/${lampId}/press`, { headers: bearer(tokAnna), body: { preset: 0 } })).status, 400);
    assert.strictEqual((await call('POST', `${A}/tiles/${rId}/press`, { headers: bearer(tokGuest), body: { preset: 1 } })).status, 403);
    assert.strictEqual(sent.length, 1, 'refused presses sent nothing');
    panels.delete(rolls.id);
  }
  // quick positions on the user port: default positions without any config, safety path unchanged
  {
    const q = panels.save({ name: 'Positionen', tiles: [
      t('Std', { type: 'entity', entityId: eid('SHUT'), action: 'level' }, { visibleTo: 'everyone' }),
      t('Nur Admin', { type: 'entity', entityId: eid('SHUT'), action: 'level' }, { visibleTo: 'admins' }),
    ] });
    assert.ok(panels.publish(q.id).ok);
    const sId = tid('Std', q);
    const adminOnly = tid('Nur Admin', q);
    const tokAnna = (await login(anna, '1234')).body.token;
    const tokRead = users.createToken(anna.id, { kind: 'api', label: 'pos-read', scopes: ['read'] }).token;
    const tokGuest = (await call('POST', `${A}/login`, { body: { userId: gast.id, bearer: true } })).body.token;
    const model = await call('GET', `${A}/model`, { headers: bearer(tokAnna) });
    const sv = model.body.panels.find((p) => p.name === 'Positionen').tiles.find((x) => x.id === sId);
    // the fixture shutter reports tilt, so it is a venetian blind by default
    assert.strictEqual(sv.shutter.kind, 'raffstore');
    assert.deepStrictEqual(sv.shutter.presets.map((x) => x.pos), ['downOpen', 'downClosed', 'downTilt']);
    for (const bad of [eid('SHUT'), 'entityId', 'ruleId', 'tilt']) assert.ok(!JSON.stringify(model.body.panels.find((p) => p.name === 'Positionen')).includes(bad), `no leak: ${bad}`);
    assert.ok(!model.body.panels.find((p) => p.name === 'Positionen').tiles.some((x) => x.id === adminOnly), 'admin-only tile is not in the user model');
    // the press lands at the arbiter with the tilt of that position
    sent.length = 0;
    const ok = await call('POST', `${A}/tiles/${sId}/press`, { headers: bearer(tokAnna), body: { preset: 2, pos: 'downTilt' } });
    assert.strictEqual(ok.status, 200, ok.text);
    assert.deepStrictEqual(sent.map((x) => [x.deviceId, x.target.value, x.target.tilt]), [['SHUT', 1, 0.5]]);
    // deny cases: nothing is sent for any of them
    sent.length = 0;
    const press = (token, body, id = sId) => call('POST', `${A}/tiles/${id}/press`, { headers: bearer(token), body });
    assert.strictEqual((await press(tokRead, { preset: 2, pos: 'downTilt' })).status, 403, 'read-only token');
    const roLamp = await press(tokRead, {}, lampTile);
    assert.strictEqual(roLamp.status, 403, 'read-only token on a lamp');
    assert.strictEqual(roLamp.body.tile, undefined);
    assert.strictEqual(sent.length, 0);
    assert.strictEqual((await press(tokAnna, { preset: 0, pos: 'downOpen' }, adminOnly)).status, 403, 'tile for admins only');
    assert.strictEqual((await press(tokAnna, { value: 1.5 })).status, 400, 'level value out of range');
    assert.strictEqual((await press(tokAnna, { preset: 7, pos: 'shade' })).status, 400, 'unknown position');
    assert.strictEqual((await press(tokAnna, { preset: 2, pos: 'downOpen' })).status, 409, 'wrong pos');
    assert.strictEqual((await press(tokAnna, { preset: 2 })).status, 409, 'missing pos');
    assert.strictEqual(sent.length, 0, 'refused presses sent nothing');
    // guest: same path as the slider (same scope, same canSee): whatever a level press does, a position does too
    const slider = await press(tokGuest, { value: 0.5 });
    sent.length = 0;
    const gpos = await press(tokGuest, { preset: 1, pos: 'downClosed' });
    assert.strictEqual(gpos.status, slider.status, 'guest position = guest slider');
    assert.strictEqual(sent.length, slider.status === 200 ? 1 : 0);
    panels.delete(q.id);
  }

  // stop on a Shelly shutter tile: same gates as moving it
  {
    registry.sync('shelly', [{ deviceId: 'RO', channelIndex: 0, field: 'shutterLevel', capability: 'shutter', name: 'RO', room: 'Wohnzimmer', value: 0.5, attrs: {}, available: true }]);
    const st = panels.save({ name: 'Stopp', tiles: [
      t('Shelly', { type: 'entity', entityId: registry.idFor('shelly', 'RO', 0, 'shutterLevel'), action: 'level' }, { visibleTo: 'household' }),
      t('Zentrale', { type: 'entity', entityId: eid('SHUT'), action: 'level' }, { visibleTo: 'household' }),
    ] });
    assert.ok(panels.publish(st.id).ok);
    const tokAnna = (await login(anna, '1234')).body.token;
    const tokRead = users.createToken(anna.id, { kind: 'api', label: 'stop-read', scopes: ['read'] }).token;
    const tokGuest = (await call('POST', `${A}/login`, { body: { userId: gast.id, bearer: true } })).body.token;
    const press = (token, label) => call('POST', `${A}/tiles/${tid(label, st)}/press`, { headers: bearer(token), body: { stop: true } });
    sent.length = 0;
    assert.strictEqual((await press(tokAnna, 'Zentrale')).status, 400, 'HCU shutter cannot stop');
    assert.strictEqual((await press(tokRead, 'Shelly')).status, 403, 'read-only token');
    assert.strictEqual((await press(tokGuest, 'Shelly')).status, 403, 'guest on a household tile');
    assert.strictEqual(sent.length, 0, 'refused stops sent nothing');
    const ok = await press(tokAnna, 'Shelly');
    assert.strictEqual(ok.status, 200, ok.text);
    assert.deepStrictEqual(sent.map((x) => [x.deviceId, x.target]), [['RO', { stop: true }]]);
    assert.strictEqual(ok.body.tile.pending, undefined);
    assert.strictEqual(ok.body.tile.value, 0.5, 'the tile keeps the read position');
    panels.delete(st.id);
  }

  // per-tile power use extra: text only, no ids, guests never see a household tile
  {
    registry.sync('hm', [item('PLUG', 'switch', true), { ...item('PLUG', 'power', 1234), field: 'currentPowerConsumption', unit: 'W' }]);
    const pp = panels.save({ name: 'Strom', tiles: [t('Plug', { type: 'entity', entityId: eid('PLUG'), action: 'toggle' }, { visibleTo: 'household', show: { extra: [{ attr: 'power' }] } })] });
    assert.ok(panels.publish(pp.id).ok);
    const pId = tid('Plug', pp);
    const tokA = (await login(anna, '1234')).body.token;
    const tokG = (await call('POST', `${A}/login`, { body: { userId: gast.id, bearer: true } })).body.token;
    const mdl = await call('GET', `${A}/model`, { headers: bearer(tokA) });
    const snapA = await snapOf(tokA);
    assert.deepStrictEqual(snapA.find((x) => x.id === pId).extra, [{ attr: 'power', text: '1,23 kW' }]);
    const snapG = await snapOf(tokG);
    assert.ok(!snapG.some((x) => x.id === pId), 'guest gets no state');
    const mdlG = await call('GET', `${A}/model`, { headers: bearer(tokG) });
    assert.ok(!JSON.stringify(mdlG.body).includes('Plug'), 'guest gets no tile');
    for (const body of [mdl.body, snapA]) for (const bad of [eid('PLUG'), registry.idFor('hm', 'PLUG', 1, 'currentPowerConsumption')]) assert.ok(!JSON.stringify(body).includes(bad), 'no id leaked');
    panels.delete(pp.id);
  }

  // ---- message inbox: own rows only, sessions of non-guests only, SSE without payload
  {
    notify.bus = bus;
    const cl = (h) => ({ ...h, 'Content-Length': '2' }); // node's client sends no length for DELETE with a body
    const tokOf = async (u, pin) => (await login(u, pin)).body.token;
    const [mA, mB, mG] = [await tokOf(anna, '1234'), await tokOf(bob, '4321'), (await call('POST', `${A}/login`, { body: { userId: gast.id, bearer: true } })).body.token];
    const apiTok = users.createToken(anna.id, { kind: 'api', label: 'inbox', scopes: ['read', 'control', 'account'] }).token;
    const MARK = 'SECRETMARK-4711';
    for (const u of [anna, bob]) notify.ensureAppPushUser(u);
    const pu = (u) => db.prepare('SELECT id FROM push_users WHERE user_id=?').get(u.id).id;
    const g = notify.savePushGroup({ id: 'ginbox', name: 'G', members: [pu(anna), pu(bob)] }).id;
    const ssePath = `${A}/events`;
    // live SSE streams for Anna and Bob: collect event names
    const open = (token) => new Promise((resolve) => {
      const got = [];
      const r = http.request({ host: '127.0.0.1', port: server.address().port, method: 'GET', path: ssePath, headers: bearer(token) }, (res) => {
        let d = '';
        res.on('data', (c) => { d += c; for (const x of d.matchAll(/event: (\w+)\ndata: (.*)\n/g)) got.push(`${x[1]}|${x[2]}`); d = d.slice(d.lastIndexOf('\n\n') + 1); });
        resolve({ got, close: () => r.destroy() });
      });
      r.on('error', () => {});
      r.end();
    });
    const [sA, sB, sG] = [await open(mA), await open(mB), await open(mG)];
    await sleep(100);
    const evs = (s) => s.got.filter((x) => x.startsWith('messages|'));
    await notify.push({ recipientType: 'group', recipientId: g, title: 'Titel', body: `Text ${MARK} {{x}}`, tag: 'climate.problem', url: '/#/climate' }).catch(() => {}); // no device and no ntfy key: delivery fails, the inbox copy stays
    await sleep(150);
    assert.deepStrictEqual(evs(sA), ['messages|{}'], 'owner gets the payload-free SSE event');
    assert.deepStrictEqual(evs(sB), ['messages|{}']);
    assert.strictEqual(evs(sG).length, 0, 'guest stream gets nothing');
    const list = await call('GET', `${A}/messages`, { headers: bearer(mA) });
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.body.unread, 1);
    assert.strictEqual(list.body.messages.length, 1);
    assert.deepStrictEqual([list.body.messages[0].kind, list.body.messages[0].link, list.body.messages[0].read], ['climate.problem', 'climate', false]);
    assert.ok(list.body.messages[0].body.includes('?') && !list.body.messages[0].body.includes('{{'));
    assert.ok(!/entityId|ruleId|"tag"/.test(list.text), 'no entity id, rule id or tag');
    const idA = list.body.messages[0].id;
    // Bob never sees Anna's row; a foreign and a missing id answer the same
    assert.strictEqual((await call('GET', `${A}/messages`, { headers: bearer(mB) })).body.messages.length, 1);
    const idB = (await call('GET', `${A}/messages`, { headers: bearer(mB) })).body.messages[0].id;
    const foreign = await call('DELETE', `${A}/messages/${idB}`, { headers: cl(bearer(mA)), body: {} });
    const missing = await call('DELETE', `${A}/messages/99999`, { headers: cl(bearer(mA)), body: {} });
    assert.deepStrictEqual([foreign.status, missing.status, foreign.text], [404, 404, missing.text]);
    assert.strictEqual((await call('POST', `${A}/messages/read`, { headers: bearer(mA), body: { id: String(idB) } })).status, 404);
    assert.strictEqual((await call('GET', `${A}/messages`, { headers: bearer(mB) })).body.messages.length, 1, 'foreign delete changed nothing');
    // read shape validation
    for (const bad of [{ id: 5 }, { id: 'abc' }, { x: 1 }, { id: '1', y: 2 }]) assert.strictEqual((await call('POST', `${A}/messages/read`, { headers: bearer(mA), body: bad })).status, 400, JSON.stringify(bad));
    assert.strictEqual((await call('POST', `${A}/messages/read`, { headers: bearer(mA), raw: '[]' })).status, 400);
    const before = evs(sA).length;
    assert.deepStrictEqual((await call('POST', `${A}/messages/read`, { headers: bearer(mA), body: { id: String(idA) } })).body, { unread: 0 });
    assert.deepStrictEqual((await call('POST', `${A}/messages/read`, { headers: bearer(mA), body: {} })).body, { unread: 0 });
    await sleep(100);
    assert.strictEqual(evs(sA).length, before, 'reads do not emit');
    // deny: no auth, guest, API token (even with account scope)
    for (const [method, p] of [['GET', 'messages'], ['POST', 'messages/read'], ['DELETE', 'messages'], ['DELETE', `messages/${idA}`]]) {
      const opt = (h) => ({ headers: cl(h), body: {} });
      assert.strictEqual((await call(method, `${A}/${p}`, opt({}))).status, 401, `${method} ${p} anon`);
      assert.strictEqual((await call(method, `${A}/${p}`, opt(bearer(mG)))).status, 403, `${method} ${p} guest`);
      assert.strictEqual((await call(method, `${A}/${p}`, opt(bearer(apiTok)))).status, 403, `${method} ${p} api token`);
    }
    assert.strictEqual((await call('GET', `${A}/messages`, { headers: bearer(mA) })).body.messages.length, 1, 'denied calls deleted nothing');
    // delete own row, then all
    const del = await call('DELETE', `${A}/messages/${idA}`, { headers: cl(bearer(mA)), body: {} });
    assert.deepStrictEqual([del.status, del.body], [200, { unread: 0 }]);
    await notify.push({ recipientType: 'user', recipientId: pu(anna), title: 'T2', body: 'B2', tag: 'x' }).catch(() => {});
    assert.strictEqual((await call('DELETE', `${A}/messages`, { headers: cl(bearer(mA)), body: {} })).status, 200);
    assert.strictEqual((await call('GET', `${A}/messages`, { headers: bearer(mA) })).body.messages.length, 0);
    assert.strictEqual((await call('GET', `${A}/messages`, { headers: bearer(mB) })).body.messages.length, 1, 'Bob keeps his row');
    // rate limit: 60 mutations per minute and user, then 429 with Retry-After
    let last;
    for (let i = 0; i < 70; i += 1) { last = await call('POST', `${A}/messages/read`, { headers: bearer(mB), body: {} }); if (last.status === 429) break; }
    assert.strictEqual(last.status, 429);
    assert.ok(Number(last.headers['retry-after']) >= 1);
    assert.strictEqual((await call('GET', `${A}/messages`, { headers: bearer(mB) })).status, 200, 'reads are not limited');
    { // temporary rows: only the documented keys, owner-only delete, deny cases
      await notify.push({ recipientType: 'group', recipientId: g, title: 'TmpT', body: 'TmpB', tag: 'x', temporary: true }).catch(() => {});
      const lt = await call('GET', `${A}/messages`, { headers: bearer(mA) });
      const tm = lt.body.messages.find((x) => x.title === 'TmpT');
      assert.deepStrictEqual(Object.keys(tm).sort(), ['body', 'expiresAt', 'id', 'kind', 'link', 'read', 'temporary', 'title', 'ts'], 'documented keys only');
      assert.ok(tm.temporary === true && Number.isFinite(tm.expiresAt));
      const bm = (await call('GET', `${A}/messages`, { headers: bearer(mB) })).body.messages.find((x) => x.title === 'TmpT');
      assert.strictEqual((await call('DELETE', `${A}/messages/${bm.id}`, { headers: cl(bearer(mA)), body: {} })).status, 404, 'foreign temporary row: 404');
      assert.ok((await call('GET', `${A}/messages`, { headers: bearer(mB) })).body.messages.some((x) => x.title === 'TmpT'), 'foreign delete changed nothing');
      assert.strictEqual((await call('GET', `${A}/messages`, { headers: bearer(mG) })).status, 403, 'guest');
      assert.strictEqual((await call('GET', `${A}/messages`, { headers: bearer(apiTok) })).status, 403, 'api token');
      assert.strictEqual((await call('DELETE', `${A}/messages/${tm.id}`, { headers: cl(bearer(mA)), body: {} })).status, 200, 'tap removes the own row');
      assert.ok(!(await call('GET', `${A}/messages`, { headers: bearer(mA) })).body.messages.some((x) => x.title === 'TmpT'));
    }
    for (const s of [sA, sB, sG]) s.close();
  }

  // ---- alerts/seen: real Alerts instance, global acknowledge shared with the admin centre; deny cases first
  {
    const { Alerts } = require('../lib/core/alerts');
    let batt = true;
    const ents = [{ id: eid('LAMP'), present: true, connector: 'hm', deviceId: 'LAMP', capability: 'battery', name: 'Lampe', alias: null, room: 'WZ' }];
    const aReg = { list: () => ents, get: (id) => ents.find((e) => e.id === id) || null, getState: () => ({ value: batt }) };
    const real = new Alerts({ db: openDb(':memory:'), registry: aReg, arbiter: { leases: () => [] }, panels, bus: new EventEmitter(), now: () => 1e9 });
    real.tick();
    await new Promise((r) => { server.closeAllConnections(); server.close(r); });
    server = await withAlerts({ alerts: real });
    const uA = (await login(anna, '1234')).body.token, uB = (await login(bob, '4321')).body.token, uG = (await login(gast)).body.token;
    const rows = (await call('GET', `${A}/alerts`, { headers: bearer(uA) })).body.alerts;
    assert.strictEqual(rows.length, 1);
    const ref = rows[0].ref;
    assert.ok(/^[0-9a-f]{16}$/.test(ref) && !ref.includes('LAMP') && ref !== eid('LAMP'));
    const seen = (tok, id, extra = {}) => call('POST', `${A}/alerts/seen`, { headers: tok ? bearer(tok) : {}, body: { id, ...extra } });
    assert.strictEqual((await seen(null, ref)).status, 401, 'login required');
    assert.strictEqual((await seen(uG, ref)).status, 403, 'guest');
    assert.strictEqual((await seen(trig.token, ref)).status, 403, 'token without the scope');
    assert.strictEqual((await seen(users2.createToken(anna.id, { kind: 'api', scopes: ['read', 'control'] }).token, ref)).status, 403, 'read+control token has no account scope');
    assert.strictEqual((await seen(uA, '0123456789abcdef')).status, 404, 'unknown ref');
    assert.strictEqual((await seen(uA, eid('LAMP'))).status, 400, 'an entity id is not a ref');
    assert.strictEqual((await seen(uA, `battery:${eid('LAMP')}`)).status, 400, 'an alert key is not a ref');
    assert.strictEqual((await seen(uA, ref, { key: 'x' })).status, 400, 'extra body fields');
    assert.strictEqual((await call('GET', `${A}/alerts`, { headers: bearer(uA) })).body.alerts.length, 1, 'denied calls change nothing');
    const ok = await seen(uA, ref);
    assert.strictEqual(ok.status, 200);
    assert.deepStrictEqual(ok.body, { ok: true });
    assert.ok(![eid('LAMP'), 'battery:', 'entityIds'].some((x) => ok.text.includes(x)), 'no ids in the answer');
    assert.deepStrictEqual((await call('GET', `${A}/alerts`, { headers: bearer(uA) })).body.alerts, [], 'hidden for the user');
    assert.deepStrictEqual((await call('GET', `${A}/alerts`, { headers: bearer(uB) })).body.alerts, [], 'global: hidden for the admin too');
    assert.strictEqual(real.list({ all: true })[0].hidden, 'acked', 'admin centre shows it as seen');
    batt = false; real.tick(); batt = true; real.tick();
    assert.strictEqual((await call('GET', `${A}/alerts`, { headers: bearer(uA) })).body.alerts.length, 1, 'recurrence shows again');
  }

  // ---- spacer tiles: layout only. No id in the model, never pressable, never in a view, never in the SSE snapshot
  {
    const gaps = panels.save({ name: 'Gaps', tiles: [t('Gap lamp', { type: 'entity', entityId: eid('LAMP'), action: 'toggle' }, { size: 'full' }),
      t('Gap', { type: 'spacer' }, { size: 'half' }), t('Gap lamp 2', { type: 'entity', entityId: eid('LAMP2'), action: 'toggle' })] });
    assert.ok(panels.publish(gaps.id).ok);
    const gid = tid('Gap', panels.get(gaps.id));
    const H = bearer(tAn);
    const gm = await call('GET', `${A}/model`, { headers: H });
    const gp = gm.body.panels.find((x) => x.name === 'Gaps');
    assert.deepStrictEqual(gp.tiles.map((x) => x.kind), ['toggle', 'spacer', 'toggle']);
    assert.deepStrictEqual(Object.keys(gp.tiles[1]), ['kind', 'size']);
    assert.ok(!gm.text.includes(gid), 'the spacer id never leaves');
    assert.strictEqual((await call('POST', `${A}/tiles/${gid}/press`, { headers: H, body: {} })).status, 404);
    assert.strictEqual((await call('POST', `${A}/tiles/${gid}/challenge`, { headers: { Cookie: (await login(anna, '1234', false)).headers['set-cookie'][0].split(';')[0] }, body: {} })).status, 404);
    assert.strictEqual((await call('POST', `${A}/scenes/${gid}/run`, { headers: bearer(hook(anna)), raw: '', ct: 'text/plain' })).status, 404);
    assert.strictEqual((await call('PUT', `${A}/view`, { headers: H, body: { items: [{ tileId: gid }] } })).status, 400);
    assert.ok(!(await snapOf(tAn)).some((x) => x.id === gid), 'not in the SSE snapshot');
    panels.delete(gaps.id);
  }

  server.closeAllConnections();
  server.close();
  console.log('user-api-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
