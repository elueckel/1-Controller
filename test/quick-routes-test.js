'use strict';
// Quick automations, API part: candidates never contain a lock, preview saves nothing, create/update always save
// DISABLED, every deny case refuses and saves nothing, a part edited in the rule editor is never overwritten, auth gate.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { createRuleTools } = require('../lib/web/rulesApi');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { createQuickRoutes } = require('../lib/web/quickRoutes');
const { touchesLock, sendsOut } = require('../lib/panels/model');
const i18n = require('../lib/core/i18n');

(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const e = (deviceId, field, capability, value, name = deviceId, extra = {}) => ({ deviceId, channelIndex: 1, field, capability, name, room: 'Flur', value, ...extra });
  registry.sync('hm', [e('LOCK', 'lockState', 'lock', 'LOCKED', 'Haustuer'), e('M1', 'motion', 'motion', false, 'Bewegung'), e('M2', 'motion', 'motion', false), e('B1', 'keypress', 'button', null, 'Taster', { attrs: { longPress: true } }),
    e('L', 'on', 'switch', false, 'Flurlicht'), e('D', 'level', 'dimmer', 0, 'Dimmer'), e('LUX', 'illumination', 'illumination', 500), e('TEMP', 'temp', 'temperature', 20), e('SH', 'shutterLevel', 'shutter', 0)]);
  const id = (d, f) => registry.idFor('hm', d, 1, f);
  const [lock, m1, m2, b1, lamp, dim, lux, temp, sh] = [['LOCK', 'lockState'], ['M1', 'motion'], ['M2', 'motion'], ['B1', 'keypress'], ['L', 'on'], ['D', 'level'], ['LUX', 'illumination'], ['TEMP', 'temp'], ['SH', 'shutterLevel']].map(([d, f]) => id(d, f));
  const groups = new Groups({ db, registry });
  groups.save({ id: 'g-lock', name: 'Schloesser', kind: 'lock', members: [lock] });
  groups.save({ id: 'g-lamps', name: 'Alle Lichter', kind: 'switch', members: [lamp] });
  const variables = new Variables({ db, bus });
  const calendar = new Calendar({ db });
  const ruleStore = new RuleStore({ db, bus });
  const notify = new Notify({ db });
  const tools = createRuleTools({ store: ruleStore, registry, calendar, variables, groups, notify, runtime: { webhookSettings: () => ({ allowUnlock: false }) } });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const appliances = { list: () => [{ id: 'w1', name: 'Waschmaschine', entityId: 'appl-entity', stage: 'idle', reason: 'waiting', finishInMin: null, durationMin: 0 }] };
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null,
    routes: [createQuickRoutes({ ruleStore, registry, groups, variables, calendar, notify, appliances, tools })] });
  await new Promise((r) => admin.listen(0, '127.0.0.1', r));
  const adm = (method, p, obj, raw) => new Promise((resolve, reject) => {
    const body = raw !== undefined ? raw : obj === undefined ? undefined : JSON.stringify(obj);
    const r = http.request({ host: '127.0.0.1', port: admin.address().port, method, path: p, headers: body === undefined ? {} : { 'Content-Type': 'application/json' } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(body);
  });
  const quickRules = () => ruleStore.list().filter((r) => r.id.startsWith('quick-'));
  const logRows = () => db.prepare('SELECT COUNT(*) AS n FROM rule_log').get().n;

  const stairs = (o = {}) => ({ kind: 'stairs', params: { name: 'Flur', sensorIds: [m1], lampIds: [lamp], minutes: 3, ...o } });
  const button = (o = {}) => ({ kind: 'button', params: { name: 'Taster', buttonId: b1, lampIds: [lamp], mode: 'shortLong', ...o } });
  const bright = (o = {}) => ({ kind: 'brightness', params: { name: 'Dämmerung', sensorId: lux, onBelow: 50, offAbove: 400, dwellMin: 5, lampIds: [lamp], ...o } });

  // GET: candidates by capability, no lock anywhere, groups only of lamp kinds
  const list = await adm('GET', '/api/v1/quick');
  assert.strictEqual(list.status, 200);
  assert.ok(!list.text.includes(lock) && !list.text.includes('Haustuer') && !list.text.includes('g-lock') && !list.text.includes(sh), 'no lock or shutter offered');
  assert.deepStrictEqual(list.body.candidates.sensors.map((c) => c.id).sort(), [m1, m2].sort());
  assert.deepStrictEqual(list.body.candidates.buttons.map((c) => [c.id, c.longPress]), [[b1, true]]);
  assert.deepStrictEqual(list.body.candidates.lux.map((c) => c.id), [lux]);
  assert.deepStrictEqual(list.body.candidates.lamps.map((c) => c.id).sort(), [lamp, dim, 'g-lamps'].sort());
  assert.ok(!list.text.includes(temp));
  assert.deepStrictEqual(list.body.items, []);
  assert.deepStrictEqual(list.body.appliances.map((a) => [a.id, a.rule.exists, a.recipients]), [['w1', false, 0]]);
  assert.ok(list.body.appliances[0].statusText.length > 5);

  // preview: saves nothing, writes no log rows, every scenario ok, rule texts and warnings
  const rowsBefore = logRows();
  for (const body of [stairs(), stairs({ buttonIds: [b1], dark: { mode: 'lux', luxEntityId: lux, luxBelow: 30 }, window: { from: '06:00', to: '23:00' }, keepOn: true }), button(), button({ mode: 'toggle', lampIds: [lamp, dim] }), bright(), bright({ window: { from: '17:00', to: '23:00' } })]) {
    const p = await adm('POST', '/api/v1/quick/preview', body);
    assert.strictEqual(p.status, 200, p.text);
    assert.ok(p.body.rules.length >= 1 && p.body.rules.every((r) => r.name && r.describe.triggers.length && r.describe.branches.length));
    assert.ok(p.body.sims.length >= 3 && p.body.sims.every((s) => s.ok && s.name && !s.name.startsWith('quick.')), JSON.stringify(p.body.sims.filter((s) => !s.ok)));
    assert.ok(Array.isArray(p.body.warnings));
  }
  assert.strictEqual(quickRules().length, 0, 'preview saved nothing');
  assert.strictEqual(logRows(), rowsBefore, 'preview wrote no log rows');
  assert.ok((await adm('POST', '/api/v1/quick/preview', stairs({ dark: { mode: 'sun' } }))).body.warnings.some((x) => x.code === 'location'));

  // deny: nothing is saved
  const deny = async (method, p, body, status, raw) => { const r = await adm(method, p, body, raw); assert.strictEqual(r.status, status, `${method} ${p} ${JSON.stringify(body)} -> ${r.status} ${r.text}`); assert.strictEqual(quickRules().length, 0, 'refused request saved nothing'); return r; };
  await deny('POST', '/api/v1/quick', undefined, 400, '{bad');
  await deny('POST', '/api/v1/quick', undefined, 400, '[]');
  await deny('POST', '/api/v1/quick/preview', undefined, 400, '{bad');
  await deny('POST', '/api/v1/quick', { kind: 'nope', params: {} }, 404);
  await deny('POST', '/api/v1/quick', { kind: '__proto__', params: {} }, 404);
  await deny('POST', '/api/v1/quick', { kind: 'constructor', params: {} }, 404);
  await deny('POST', '/api/v1/quick', { params: {} }, 404);
  await deny('POST', '/api/v1/quick/preview', { kind: 'toString', params: {} }, 404);
  const denied = [stairs({ lampIds: [lock] }), stairs({ lampIds: ['g-lock'] }), stairs({ lampIds: [sh] }), stairs({ sensorIds: [lock] }), stairs({ buttonIds: [lock] }), stairs({ minutes: 0 }), stairs({ minutes: 'abc' }),
    stairs({ window: { from: '25:00', to: '06:00' } }), stairs({ dark: { mode: 'lux', luxEntityId: temp, luxBelow: 30 } }), stairs({ sensorIds: [] }), stairs({ sensorIds: 'x' }), stairs({ sensorIds: ['nope'] }),
    button({ buttonId: lamp }), button({ lampIds: [lock] }), button({ mode: 'x' }),
    bright({ lampIds: [lock] }), bright({ lampIds: [sh] }), bright({ lampIds: ['g-lock'] }), bright({ sensorId: temp }), bright({ offAbove: 50 }), bright({ onBelow: 400 }), bright({ dwellMin: 121 }), bright({ lampIds: [] }),
    bright({ lampIds: Array.from({ length: 9 }, (_, i) => `x${i}`) }),
    { kind: 'stairs', params: [] }, { kind: 'stairs' }];
  for (const body of denied) {
    const r = await deny('POST', '/api/v1/quick', body, 400);
    assert.ok(r.body.error);
    await deny('POST', '/api/v1/quick/preview', body, 400);
  }

  // create: 201, disabled even when the body asks for enabled, marker, ids, no lock, no message
  const c1 = await adm('POST', '/api/v1/quick', { ...stairs({ buttonIds: [b1], enabled: true }), enabled: true });
  assert.strictEqual(c1.status, 201, c1.text);
  assert.match(c1.body.id, /^[a-f0-9]{8}$/);
  assert.deepStrictEqual(c1.body.rules, [`quick-${c1.body.id}-main`]);
  const r1 = ruleStore.get(c1.body.rules[0]);
  assert.strictEqual(r1.enabled, false);
  assert.deepStrictEqual([r1.quick.id, r1.quick.kind, r1.quick.part, r1.quick.v, r1.quick.params.minutes], [c1.body.id, 'stairs', 'main', 1, 3]);
  assert.ok(!('enabled' in r1.quick.params) && !touchesLock(r1) && !sendsOut(r1));
  const c2 = await adm('POST', '/api/v1/quick', button());
  assert.deepStrictEqual(c2.body.rules, [`quick-${c2.body.id}-on`, `quick-${c2.body.id}-off`]);
  const c3 = await adm('POST', '/api/v1/quick', bright({ window: { from: '17:00', to: '23:00' } }));
  assert.strictEqual(c3.status, 201);
  assert.deepStrictEqual(c3.body.rules, [`quick-${c3.body.id}-on`, `quick-${c3.body.id}-off`]);
  assert.ok(quickRules().every((r) => r.enabled === false && !r.managedBy && r.quick));
  assert.strictEqual(quickRules().length, 5);

  // GET groups the parts
  const l2 = await adm('GET', '/api/v1/quick');
  assert.strictEqual(l2.body.items.length, 3);
  const it2 = l2.body.items.find((i) => i.id === c2.body.id);
  assert.deepStrictEqual([it2.kind, it2.name, it2.parts.map((p) => p.part).sort()], ['button', 'Taster', ['off', 'on']]);
  assert.ok(it2.parts.every((p) => p.enabled === false && p.detached === false));
  assert.strictEqual(it2.params.mode, 'shortLong');

  // PUT: bad qid 404, unknown 404, change variant (shortLong -> toggle), disabled again, stale part deleted
  assert.strictEqual((await adm('PUT', '/api/v1/quick/zzzzzzzz', button())).status, 404);
  assert.strictEqual((await adm('PUT', '/api/v1/quick/__proto__', button())).status, 404);
  assert.strictEqual((await adm('PUT', '/api/v1/quick/00000000', button())).status, 404);
  assert.strictEqual((await adm('PUT', `/api/v1/quick/${c2.body.id}`, undefined, '{bad')).status, 400);
  assert.strictEqual((await adm('PUT', `/api/v1/quick/${c2.body.id}`, { ...button(), kind: 'nope' })).status, 404);
  assert.strictEqual((await adm('PUT', `/api/v1/quick/${c2.body.id}`, stairs())).status, 400, 'kind cannot change');
  assert.strictEqual((await adm('PUT', `/api/v1/quick/${c2.body.id}`, button({ lampIds: [lock] }))).status, 400);
  assert.strictEqual(ruleStore.get(`quick-${c2.body.id}-on`).quick.params.mode, 'shortLong', 'refused update changed nothing');
  ruleStore.setEnabled(`quick-${c2.body.id}-on`, true); // what the owner does on /rules
  const u1 = await adm('PUT', `/api/v1/quick/${c2.body.id}`, button({ mode: 'toggle' }));
  assert.strictEqual(u1.status, 200, u1.text);
  assert.deepStrictEqual(u1.body.rules, [`quick-${c2.body.id}-main`]);
  assert.strictEqual(ruleStore.get(`quick-${c2.body.id}-on`), null);
  assert.strictEqual(ruleStore.get(`quick-${c2.body.id}-off`), null);
  assert.strictEqual(ruleStore.get(`quick-${c2.body.id}-main`).enabled, false);
  // same variant again: stays disabled even if it had been enabled
  ruleStore.setEnabled(`quick-${c2.body.id}-main`, true);
  assert.strictEqual((await adm('PUT', `/api/v1/quick/${c2.body.id}`, button({ mode: 'toggle', level: 50 }))).status, 200);
  assert.strictEqual(ruleStore.get(`quick-${c2.body.id}-main`).enabled, false);
  assert.strictEqual(ruleStore.get(`quick-${c2.body.id}-main`).quick.params.level, 50);

  // PUT: a part edited in the rule editor lost its marker: 409 and unchanged
  const mainId = `quick-${c1.body.id}-main`;
  const { quick, ...detached } = ruleStore.get(mainId);
  ruleStore.save({ ...detached, name: 'von Hand geaendert' });
  const l3 = await adm('GET', '/api/v1/quick');
  assert.strictEqual(l3.body.items.find((i) => i.id === c1.body.id).parts[0].detached, true);
  const conflict = await adm('PUT', `/api/v1/quick/${c1.body.id}`, stairs({ minutes: 9 }));
  assert.strictEqual(conflict.status, 409);
  assert.strictEqual(ruleStore.get(mainId).name, 'von Hand geaendert');
  assert.ok(!ruleStore.get(mainId).quick);
  // a planted marker whose id does not match the rule id is not trusted
  ruleStore.save({ ...ruleStore.get(mainId), quick: { id: '11111111', kind: 'stairs', part: 'main', v: 1, params: {} } });
  assert.strictEqual((await adm('PUT', `/api/v1/quick/${c1.body.id}`, stairs())).status, 409);

  // unknown routes and methods create nothing
  for (const [m, p] of [['DELETE', '/api/v1/quick'], ['PUT', '/api/v1/quick'], ['POST', '/api/v1/quick/enable'], ['POST', `/api/v1/quick/${c3.body.id}`], ['GET', '/api/v1/quick/preview']]) assert.notStrictEqual((await adm(m, p, {})).status, 201, `${m} ${p}`);
  assert.strictEqual(quickRules().length, 4);

  // source guards: this module never enables anything
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/quickRoutes.js'), 'utf8');
  assert.ok(!/enabled: true|setEnabled/.test(src));
  assert.ok(!/arbiter|\.command\(|\.send\(|systemRequest/i.test(src.replace(/\/\/.*$/gm, '')), 'the API writes rules only, never devices');

  // page: DE/EN 200 with lang, module, no inline script, five cards each with data-help, /appliances stays reachable
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const pg = await adm('GET', '/quick');
    assert.strictEqual(pg.status, 200, lang);
    assert.ok(pg.text.includes(`lang="${lang}"`) && pg.text.includes('/static/quick.mjs'), lang);
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(pg.text), 'no inline script');
    assert.ok(!/\son\w+="/.test(pg.text), 'no inline handler');
    const cards = pg.text.split('<section class="card"').slice(1).map((c) => c.split('</section>')[0]);
    assert.deepStrictEqual(cards.map((c) => /id="([^"]+)"/.exec(c)[1]), ['q-list', 'q-stairs', 'q-button', 'q-brightness', 'q-appliances']);
    assert.ok(cards.every((c) => /data-help="[\w.]+"/.test(c)));
    assert.ok(pg.text.includes('href="/appliances"') && pg.text.includes('href="/shading"') && pg.text.includes('id="q-items"') && pg.text.includes('id="msg"'));
    assert.ok(pg.text.includes('data-pick="sensorIds"') && pg.text.includes('data-pick="lampIds"') && !pg.text.includes(lock) && !pg.text.includes('Haustuer') && !pg.text.includes(sh), 'candidates in the form, no lock or shutter');
    assert.ok(pg.text.includes('data-act="appl-create"') && pg.text.includes('/appliances?id=w1'));
    assert.ok(pg.text.includes(i18n.t(lang, 'quick.title')));
  }
  i18n.setHousehold('de');
  assert.notStrictEqual((await adm('GET', '/quick')).text, (await adm('GET', '/quick')).text.replace('lang="de"', 'lang="en"'));
  const nav = require('../lib/web/adminShell').NAV.flatMap((g) => g.items.map((i) => i[0]));
  assert.ok(nav.indexOf('/quick') === nav.indexOf('/rules') + 1 && !nav.includes('/appliances'), 'quick follows rules in the nav; appliances has no entry of its own');
  assert.strictEqual((await adm('POST', '/quick', {})).status === 200, false, 'the page answers GET only');

  // source guards: the browser module never uses innerHTML; the user port and its modules know nothing of /quick
  const mjs = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/quick.mjs'), 'utf8');
  assert.ok(!/innerHTML|replaceChildren\(\s*null/.test(mjs));
  for (const f of ['lib/web/user.js', 'lib/web/userApi.js', 'lib/web/appStatic.js']) assert.ok(!/quick/i.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')), `${f} must not serve quick automations`);
  assert.strictEqual(fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8').split('createQuickRoutes(').length - 1, 1, 'mounted once, on the admin server');

  // additive API fields: candidate rows (capability, connector, text), items (summary, devices, lastFired), lighting rows
  {
    const l2 = await adm('GET', '/api/v1/quick');
    for (const c of [...l2.body.candidates.sensors, ...l2.body.candidates.buttons, ...l2.body.candidates.lux, ...l2.body.candidates.lamps]) assert.ok(typeof c.capability === 'string' && typeof c.connector === 'string' && typeof c.text === 'string', JSON.stringify(c));
    assert.strictEqual(l2.body.candidates.lamps.find((c) => c.id === lamp).capability, 'switch');
    assert.strictEqual(l2.body.candidates.lamps.find((c) => c.id === lamp).connector, 'hm');
    assert.ok(l2.body.candidates.lamps.find((c) => c.id === lamp).text.length > 0, 'formatted value');
    assert.strictEqual(l2.body.candidates.lamps.find((c) => c.id === 'g-lamps').capability, 'switch', 'group row capability = group kind');
    const item = l2.body.items.find((i) => i.id === c3.body.id);
    assert.ok(item.summary.length > 10 && !item.summary.includes(lux) && Array.isArray(item.devices) && item.devices.includes('Flurlicht'), item.summary);
    assert.strictEqual(item.lastFired, null, 'never fired');
    ruleStore.markFired(`quick-${c3.body.id}-on`, 1700000000000);
    ruleStore.markFired(`quick-${c3.body.id}-off`, 1700000500000);
    assert.strictEqual((await adm('GET', '/api/v1/quick')).body.items.find((i) => i.id === c3.body.id).lastFired, 1700000500000, 'latest of the parts');
    assert.strictEqual(l2.body.appliances[0].rule.exists, false);
    assert.deepStrictEqual(l2.body.lighting, [], 'no lighting dependency: empty list');
    // lighting stub: rows carry names only, a lock lamp is dropped, no entity id appears
    const stub = { areas: () => [{ id: 'garten', name: 'Garten', live: true, lamps: [{ entityId: lamp }, { entityId: lock }, { entityId: 'g-lamps' }] }, { id: 'weg', name: 'Weg', live: false, lamps: [] }],
      areasView: () => [{ id: 'garten', decision: { text: 'Grundlicht 30 %' } }] };
    let out = null;
    const handler = createQuickRoutes({ ruleStore, registry, groups, variables, calendar, notify, appliances, tools, lighting: stub });
    await handler({ method: 'GET' }, {}, { url: '/api/v1/quick', json: (o) => { out = o; } });
    assert.deepStrictEqual(out.lighting, [{ id: 'garten', name: 'Garten', live: true, now: 'Grundlicht 30 %', devices: ['Flurlicht', 'Alle Lichter'] }, { id: 'weg', name: 'Weg', live: false, now: '', devices: [] }]);
    assert.ok(!JSON.stringify(out.lighting).includes(lock) && !JSON.stringify(out.lighting).includes('Haustuer'), 'no lock in the lighting rows');
    assert.ok(fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8').includes('tools: ruleTools, lighting })'), 'index passes lighting');
    // colour lamps are offered and accepted for stairs and brightness; a lock or shutter as lamp is refused
    for (const body of [stairs({ lampIds: [lamp, lock] }), stairs({ lampIds: [sh] }), bright({ lampIds: [lock] }), bright({ lampIds: [lamp, sh] })]) assert.strictEqual((await adm('POST', '/api/v1/quick/preview', body)).status, 400);
  }

  // deny: password on, no session
  assert.strictEqual((await adm('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' })).status, 200);
  await adm('POST', '/api/v1/auth/confirm', {});
  assert.strictEqual((await adm('GET', '/api/v1/quick')).status, 401);
  assert.strictEqual((await adm('POST', '/api/v1/quick', stairs())).status, 401);
  assert.strictEqual((await adm('POST', '/api/v1/quick/preview', stairs())).status, 401);
  assert.strictEqual((await adm('PUT', `/api/v1/quick/${c3.body.id}`, bright())).status, 401);
  const gate = await adm('GET', '/quick');
  assert.ok(!gate.text.includes('q-stairs') && !gate.text.includes(m1), 'login page, not the wizard');
  assert.strictEqual(quickRules().length, 4);

  admin.close();
  console.log('quick-routes-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
