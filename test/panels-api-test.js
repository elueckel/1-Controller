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
const { Panels } = require('../lib/panels/store');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createPanelsRoutes } = require('../lib/web/panelsApi');
const { panelsPage } = require('../lib/web/panelsPage');
const { esc } = require('../lib/web/adminShell');
const i18n = require('../lib/core/i18n');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', [{ deviceId: 'S', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', room: 'Bad', value: false }]);
  const sw = registry.idFor('hm', 'S', 1, 'on');
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes: [createPanelsRoutes({ users, panels, registry, ruleStore, variables })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const call = (method, path, obj, raw) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path, headers: { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d.startsWith('{') || d.startsWith('[') ? JSON.parse(d) : d }));
    });
    r.on('error', reject);
    r.end(raw !== undefined ? raw : obj === undefined ? undefined : JSON.stringify(obj));
  });
  const tile = (link, extra) => ({ label: 'Lamp', icon: 'light', visibleTo: 'everyone', link, ...extra });

  // rules handed to the page carry unlocks; the store still rejects everyone on an unlocking scene
  const mk = (name, action) => ruleStore.save({ name, enabled: false, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [action] }] });
  const openRule = mk('Open door', { type: 'lock', entityId: sw, targetLockState: 'UNLOCKED' });
  const plainRule = mk('Plain', { type: 'switch', entityId: sw, on: true });
  const pageData = JSON.parse((await call('GET', '/panels')).body.match(/id="data">([\s\S]*?)<\/script>/)[1]);
  assert.strictEqual(pageData.rules.find((r) => r.id === openRule.id).unlocks, true);
  assert.strictEqual(pageData.rules.find((r) => r.id === plainRule.id).unlocks, false);
  const sceneTile = (r, v) => tile({ type: 'scene', ruleId: r.id }, { visibleTo: v });
  const denied = await call('POST', '/api/v1/panels', { name: 'Door', tiles: [sceneTile(openRule, 'everyone')] });
  // owner decision 2026-11-27: create publishes; the strict check still refuses a lock/unlocking scene for everyone (DENY: stays draft, guests see nothing)
  assert.strictEqual(denied.status, 201);
  assert.strictEqual(denied.body.publishError, 'invalid');
  assert.strictEqual(denied.body.published, null);
  assert.strictEqual(panels.published().length, 0, 'nothing live after the refused create');
  const dp = await call('POST', `/api/v1/panels/${denied.body.id}/publish`);
  assert.strictEqual(dp.status, 400, 'unlocking scene may not be visible to everyone');
  assert.strictEqual(dp.body.errors[0].path, 'tiles[0].visibleTo');
  assert.strictEqual((await call('PUT', `/api/v1/panels/${denied.body.id}`, { name: 'Door', tiles: [sceneTile(openRule, 'household')] })).status, 200);
  assert.strictEqual((await call('POST', `/api/v1/panels/${denied.body.id}/publish`)).status, 200);
  await call('DELETE', `/api/v1/panels/${denied.body.id}`);

  // users
  const u = await call('POST', '/api/v1/users', { name: 'Anna', role: 'user', pin: '1234' });
  assert.strictEqual(u.status, 201, JSON.stringify(u.body));
  assert.ok(!JSON.stringify(u.body).includes('scrypt') && u.body.hasPin);
  assert.strictEqual((await call('POST', '/api/v1/users', { name: 'anna', role: 'user', pin: '1234' })).status, 400);
  assert.strictEqual((await call('POST', '/api/v1/users', { name: 'B', role: 'user', pin: 'abc' })).status, 400);
  assert.strictEqual((await call('PUT', `/api/v1/users/${u.body.id}`, { name: 'Anna', role: 'admin' })).body.role, 'admin');
  const s = users.createToken(u.body.id, { scopes: [] });
  assert.strictEqual((await call('POST', `/api/v1/users/${u.body.id}/revoke`)).body.revoked, 1);
  assert.strictEqual(users.resolve(s.token), null);
  assert.strictEqual((await call('POST', '/api/v1/users/nope/revoke')).status, 404);

  // panel round trip
  const created = await call('POST', '/api/v1/panels', { name: 'Living', rooms: ['Bad'], tiles: [tile({ type: 'entity', entityId: sw, action: 'toggle' })] });
  assert.strictEqual(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  assert.ok(created.body.draft.tiles[0].id, 'server assigns tile ids');
  assert.strictEqual((await call('GET', '/api/v1/panels')).body.length, 1);
  assert.strictEqual((await call('PUT', `/api/v1/panels/${id}`, { ...created.body.draft, name: 'Living 2' })).body.draft.name, 'Living 2');
  assert.strictEqual((await call('GET', '/api/v1/panels')).body.length, 1, 'update, not duplicate');
  // create published it; the PUT edit above stays a draft (dirty) and the live snapshot is the old one
  assert.strictEqual(created.body.published.name, 'Living');
  assert.ok(!('publishError' in created.body));
  const afterPut = (await call('GET', '/api/v1/panels')).body[0];
  assert.strictEqual(afterPut.published.name, 'Living', 'PUT keeps the published snapshot');
  assert.strictEqual(afterPut.dirty, true);
  assert.strictEqual(panels.published()[0].name, 'Living');
  assert.ok(panels.published()[0].tiles.every((t) => !t.link.type || t.link.type === 'entity'));
  const pub = await call('POST', `/api/v1/panels/${id}/publish`);
  assert.strictEqual(pub.status, 200, JSON.stringify(pub.body));
  assert.strictEqual(pub.body.published.name, 'Living 2');
  assert.strictEqual((await call('POST', `/api/v1/panels/${id}/unpublish`)).body.published, null);

  // publish errors
  const bad = await call('POST', '/api/v1/panels', { name: 'Bad', tiles: [tile({ type: 'entity', entityId: sw, action: 'level' })] });
  assert.strictEqual(bad.status, 201, 'drafts may be incomplete');
  assert.strictEqual(bad.body.publishError, 'invalid');
  assert.strictEqual(bad.body.published, null, 'invalid page stays a draft');
  const pb = await call('POST', `/api/v1/panels/${bad.body.id}/publish`);
  assert.strictEqual(pb.status, 400);
  assert.strictEqual(pb.body.error, 'invalid panel');
  assert.strictEqual(pb.body.errors[0].path, 'tiles[0].link.action');
  assert.ok(pb.body.errors[0].code && pb.body.errors[0].message, 'API errors carry the stable code and the English message');
  assert.strictEqual((await call('POST', '/api/v1/panels', { name: '' })).status, 400);
  assert.strictEqual((await call('POST', '/api/v1/panels/nope/publish')).status, 404);

  // reorder
  assert.deepStrictEqual((await call('PUT', '/api/v1/panels-order', { ids: [bad.body.id, id] })).body.map((p) => p.id), [bad.body.id, id]);
  assert.strictEqual((await call('PUT', '/api/v1/panels-order', { ids: 'x' })).status, 400);

  // page
  const page = await call('GET', '/panels');
  assert.strictEqual(page.status, 200);
  assert.ok(page.body.includes(i18n.t('de', 'panels.title')) && page.body.includes('role="alert"') && page.body.includes('Lamp'));
  // intended change (G1): German by default; English renders on request and the status line counts pages
  assert.ok(page.body.includes('Noch keine App-Seite') && !page.body.includes('Panels and users'));
  const enPage = panelsPage({ entities: [], rules: [], variables: [], actions: {}, userPort: 8821, lang: 'en' }, esc);
  assert.ok(enPage.includes(i18n.t('en', 'panels.title')) && enPage.includes('lang="en"') && enPage.includes('Make visible'));
  assert.ok((await call('GET', '/')).body.includes('href="/panels"'));
  // one Who-can-see control: same three labels (German by default), Family preselected, hint via catalogue
  assert.ok(/<select id="tvis"><option value="household" selected>Familie<\/option><option value="everyone">Familie und Gäste<\/option><option value="admins">Nur Admins<\/option><\/select>/.test(page.body));
  assert.ok(page.body.includes('id="tvishint"') && page.body.includes('Wer sieht das'));

  // panels-move (draft only, id kept, live tile refused)
  {
    const lamp = { label: 'Mv', icon: 'light', visibleTo: 'household', link: { type: 'entity', entityId: sw, action: 'toggle' } };
    const pa = (await call('POST', '/api/v1/panels', { name: 'MoveA', tiles: [lamp] })).body;
    const pb2 = (await call('POST', '/api/v1/panels', { name: 'MoveB', tiles: [] })).body;
    const tid = pa.draft.tiles[0].id;
    assert.strictEqual((await call('POST', '/api/v1/panels-move', { tileId: tid, toPanelId: pb2.id, list: 'bogus', index: 0 })).status, 400);
    assert.strictEqual((await call('POST', '/api/v1/panels-move', {}, '{nope')).status, 400);
    assert.strictEqual((await call('POST', '/api/v1/panels-move', { tileId: 'x', toPanelId: pb2.id, list: 'tiles', index: 0 })).status, 404);
    assert.strictEqual((await call('POST', `/api/v1/panels/${pa.id}/publish`)).status, 200);
    const live = await call('POST', '/api/v1/panels-move', { tileId: tid, toPanelId: pb2.id, list: 'tiles', index: 0 });
    assert.deepStrictEqual([live.status, live.body.code], [409, 'tileLiveElsewhere']);
    assert.strictEqual((await call('POST', `/api/v1/panels/${pa.id}/unpublish`)).status, 200);
    const ok = await call('POST', '/api/v1/panels-move', { tileId: tid, toPanelId: pb2.id, list: 'tiles', index: 0 });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.body.to.draft.tiles[0].id, tid);
    assert.strictEqual(ok.body.from.draft.tiles.length, 0);
    // show/shutter shapes go through the API; a lock extra is refused on publish with its code
    const lockless = { label: 'Ex', icon: 'light', visibleTo: 'household', link: { type: 'entity', entityId: sw, action: 'toggle' }, show: { extra: [{ entityId: sw }] } };
    const sv = await call('POST', '/api/v1/panels', { name: 'MoveC', tiles: [{ ...lockless, shutter: { updown: true, presets: [] } }] });
    assert.strictEqual(sv.status, 201);
    const pubBad = await call('POST', `/api/v1/panels/${sv.body.id}/publish`);
    assert.strictEqual(pubBad.status, 400);
    assert.deepStrictEqual(pubBad.body.errors.map((e) => e.code), ['shutterFit']);
    for (const pid of [pa.id, pb2.id, sv.body.id]) await call('DELETE', `/api/v1/panels/${pid}`);
  }

  // Face ID flag on a lock entity: admin port only, locks only, immediate, page data and revoke route
  {
    registry.sync('hm', [{ deviceId: 'DOOR', channelIndex: 1, field: 'lockState', capability: 'lock', name: 'Door', room: 'Flur', value: 'LOCKED' }]);
    const door = registry.idFor('hm', 'DOOR', 1, 'lockState');
    assert.strictEqual((await call('PUT', '/api/v1/locks/passkey', { entityId: sw, on: true })).status, 400, 'not a lock');
    assert.strictEqual((await call('PUT', '/api/v1/locks/passkey', { entityId: 'nope', on: true })).status, 404);
    assert.strictEqual((await call('PUT', '/api/v1/locks/passkey', { entityId: door })).status, 400);
    assert.strictEqual((await call('PUT', '/api/v1/locks/passkey', undefined, 'not json')).status, 400);
    assert.deepStrictEqual((await call('PUT', '/api/v1/locks/passkey', { entityId: door, on: true })).body, { entityId: door, on: true });
    assert.deepStrictEqual(JSON.parse(db.prepare("SELECT value FROM settings WHERE key = 'hm.passkeyLocks'").get().value), [door]);
    const flagRule = mk('Open flagged', { type: 'lock', entityId: door, targetLockState: 'UNLOCKED' });
    const pd = JSON.parse((await call('GET', '/panels')).body.match(/id="data">([\s\S]*?)<\/script>/)[1]);
    assert.deepStrictEqual(pd.passkeyLocks, [door]);
    assert.deepStrictEqual(pd.rules.find((r) => r.id === flagRule.id).unlockIds, [door]);
    assert.strictEqual(pd.passkeyReady, false);
    // tileView: a boolean only, no ids
    const { tileView } = require('../lib/panels/model');
    const v = tileView({ id: 't', label: 'Door', icon: 'lock', link: { type: 'entity', entityId: door, action: 'toggle' } }, { registry, ruleStore, passkeyIds: new Set([door]) });
    assert.strictEqual(v.passkey, true);
    assert.ok(!JSON.stringify(v).includes(door));
    const sv = tileView({ id: 's', label: 'S', icon: 'light', link: { type: 'scene', ruleId: flagRule.id } }, { registry, ruleStore, passkeyIds: new Set([door]) });
    assert.strictEqual(sv.passkey, true); assert.ok(!JSON.stringify(sv).includes(flagRule.id));
    // revoke route
    const uu = await call('POST', '/api/v1/users', { name: 'Pk', role: 'user', pin: '1234' });
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('passkeys', ?)").run(JSON.stringify([{ id: 'c', userId: uu.body.id, label: 'x', publicKey: 'k', alg: -7, rpId: 'h', signCount: 0, createdAt: 1, lastUsed: null }]));
    assert.strictEqual((await call('POST', '/api/v1/users/nope/revoke-passkeys')).status, 404);
    assert.deepStrictEqual((await call('POST', `/api/v1/users/${uu.body.id}/revoke-passkeys`)).body, { revoked: 1 });
    assert.strictEqual((await call('POST', `/api/v1/panels/${uu.body.id}/revoke-passkeys`)).status === 200, false, 'not a panel action');
    await call('DELETE', `/api/v1/users/${uu.body.id}`);
    assert.deepStrictEqual((await call('PUT', '/api/v1/locks/passkey', { entityId: door, on: false })).body.on, false);
  }

  assert.strictEqual((await call('DELETE', `/api/v1/panels/${id}`)).status, 200);
  assert.strictEqual((await call('DELETE', `/api/v1/users/${u.body.id}`)).status, 200);
  assert.strictEqual((await call('GET', '/api/v1/users')).body.length, 0);
  // starter card: "do not show again" is stored; wrong body is refused
  assert.strictEqual((await call('PUT', '/api/v1/panels/starter/hidden', { hidden: 'yes' })).status, 400);
  assert.strictEqual((await call('PUT', '/api/v1/panels/starter/hidden', { hidden: true })).status, 200);
  // publish-all: valid drafts and dirty pages go live, the lock-for-everyone page stays a draft with its error, second call changes nothing
  for (const pg of panels.list()) panels.delete(pg.id);
  const okA = panels.save({ name: 'AllA', tiles: [tile({ type: 'entity', entityId: sw, action: 'toggle' }, { visibleTo: 'household' })] });
  const okB = panels.save({ name: 'AllB', tiles: [tile({ type: 'entity', entityId: sw, action: 'toggle' }, { visibleTo: 'household' })] });
  const badDoor = panels.save({ name: 'AllDoor', tiles: [sceneTile(openRule, 'everyone')] });
  const dirtyP = panels.save({ name: 'AllDirty', tiles: [tile({ type: 'entity', entityId: sw, action: 'toggle' }, { visibleTo: 'household' })] });
  assert.ok(panels.publish(dirtyP.id).ok);
  panels.save({ id: dirtyP.id, name: 'AllDirty2', tiles: [tile({ type: 'entity', entityId: sw, action: 'toggle' }, { visibleTo: 'household' })] });
  assert.ok(panels.list().find((p) => p.id === dirtyP.id).dirty);
  assert.strictEqual((await call('GET', '/api/v1/panels/publish-all')).status, 404, 'GET not served');
  assert.strictEqual((await call('PUT', '/api/v1/panels/publish-all', {})).status, 404, 'PUT not served');
  const pa = await call('POST', '/api/v1/panels/publish-all', { ignored: true });
  assert.strictEqual(pa.status, 200);
  assert.deepStrictEqual(pa.body.published.map((p) => p.name).sort(), ['AllA', 'AllB', 'AllDirty2']);
  assert.strictEqual(pa.body.failed.length, 1);
  assert.strictEqual(pa.body.failed[0].name, 'AllDoor');
  assert.ok(pa.body.failed[0].error && pa.body.failed[0].path === 'tiles[0].visibleTo');
  assert.strictEqual(pa.body.unchanged, 0);
  assert.strictEqual(panels.get(badDoor.id).published, null, 'lock-for-everyone page stays a draft');
  assert.deepStrictEqual(panels.published().map((p) => p.name).sort(), ['AllA', 'AllB', 'AllDirty2']);
  const pa2 = await call('POST', '/api/v1/panels/publish-all');
  assert.deepStrictEqual([pa2.body.published.length, pa2.body.failed.length, pa2.body.unchanged], [0, 1, 3], 'second call: nothing new, refused page refused again');
  // user port has no such route
  assert.ok(!require('fs').readFileSync(require('path').join(__dirname, '../lib/web/userApi.js'), 'utf8').includes('publish-all'));
  // deny: password on, no session
  await call('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await call('POST', '/api/v1/auth/confirm', {});
  panels.unpublish(okA.id);
  assert.strictEqual((await call('POST', '/api/v1/panels/publish-all')).status, 401);
  assert.strictEqual(panels.get(okA.id).published, null, 'denied call published nothing');
  server.close();
  console.log('panels-api-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
