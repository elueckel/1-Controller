'use strict';
// /lighting page and /api/v1/lighting: admin port only, save never sets `live`, going live needs a confirmed POST,
// preview saves and sends nothing, locks/shutters/non-lamps are refused, auth gate. Fakes only, loopback only.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Groups } = require('../lib/core/variables');
const { createAdminServer } = require('../lib/web/admin');
const { createAuth } = require('../lib/web/auth');
const { Lighting } = require('../lib/lighting/controller');
const { createLightingRoutes } = require('../lib/lighting/routes');
const i18n = require('../lib/core/i18n');

(async () => {
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const e = (deviceId, field, capability, value, name = deviceId, extra = {}) => ({ deviceId, channelIndex: 1, field, capability, name, room: 'Garten', value, available: true, attrs: {}, ...extra });
  registry.sync('hm', [e('C1', 'light', 'colour', 0, 'Farblampe', { attrs: { hue: 0, saturationLevel: 0 } }), e('D1', 'dim', 'dimmer', 0, 'Dimmer'), e('S1', 'on', 'switch', false, 'Schalter'),
    e('LOCK', 'lockState', 'lock', 'LOCKED', 'Haustuer'), e('SH', 'shutterLevel', 'shutter', 0, 'Rollo'), e('B1', 'keypress', 'button', null, 'Taster'), e('T1', 'temp', 'temperature', 5, 'Temp'),
    e('M1', 'motion', 'motion', false, 'Melder'), e('X1', 'illumination', 'illumination', 5, 'Lux')]);
  const id = (d, f) => registry.idFor('hm', d, 1, f);
  const [col, dim, sw, lock, sh, btn, temp, mot, lux] = [['C1', 'light'], ['D1', 'dim'], ['S1', 'on'], ['LOCK', 'lockState'], ['SH', 'shutterLevel'], ['B1', 'keypress'], ['T1', 'temp'], ['M1', 'motion'], ['X1', 'illumination']].map(([d, f]) => id(d, f));
  const groups = new Groups({ db, registry });
  groups.save({ id: 'g-lock', name: 'Schloesser', kind: 'lock', members: [lock] });
  let sends = 0;
  const arbiter = new Arbiter({ db, bus, registry, send: async () => { sends += 1; return { path: '/x' }; } });
  const calendar = new Calendar({ db });
  calendar.setHome({ latitude: 52.52, longitude: 13.405, timeZoneId: 'Europe/Berlin' });
  const lighting = new Lighting({ db, bus, registry, calendar, groups, arbiter });
  const auth = createAuth({ db });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, routes: [createLightingRoutes({ lighting })] });
  await new Promise((r) => admin.listen(0, '127.0.0.1', r));
  const adm = (method, p, obj, raw) => new Promise((resolve, reject) => {
    const body = raw !== undefined ? raw : obj === undefined ? undefined : JSON.stringify(obj);
    const r = http.request({ host: '127.0.0.1', port: admin.address().port, method, path: p, headers: body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(body);
  });
  const stored = () => getSetting(db, 'lighting', { areas: [] }).areas;
  const area = (o = {}) => ({ name: 'Garten', lamps: [{ entityId: col }, { entityId: dim }], motionIds: [mot], ...o });

  // page: both languages, module, no inline script or handler, every card has data-help, words not codes
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const pg = await adm('GET', '/lighting');
    assert.strictEqual(pg.status, 200, lang);
    assert.ok(pg.text.includes(`lang="${lang}"`) && pg.text.includes('/static/lighting.mjs') && pg.text.includes(i18n.t(lang, 'lighting.title')));
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(pg.text), 'no inline script');
    const hit = /\s(on\w+|style)="[^"]*"/.exec(pg.text.slice(pg.text.indexOf('<main'))); // the shell's own rail is not this page
    assert.ok(!hit, `inline handler or style: ${hit && hit[0]}`);
    const cards = pg.text.split('<section class="card"').slice(1).map((c) => c.split('</section>')[0]);
    assert.deepStrictEqual(cards.map((c) => /id="([^"]+)"/.exec(c)[1]), ['l-areas', 'l-edit', 'l-log']);
    assert.ok(cards.every((c) => /data-help="[\w.]+"/.test(c)));
    assert.ok(pg.text.includes(require('../lib/web/adminShell').esc(i18n.t(lang, 'lighting.f.sunBelow.hint'))), 'sun limit has its hint');
    assert.ok(!pg.text.includes(lock) && !pg.text.includes('Haustuer'));
  }
  i18n.setHousehold('de');
  const navHrefs = require('../lib/web/adminShell').NAV.flatMap((g) => g.items.map((i) => i[0]));
  assert.strictEqual(navHrefs.indexOf('/lighting'), navHrefs.indexOf('/quick') + 1, 'NAV: right after /quick');

  // candidates: no lock, lock group, shutter, button, temperature, scene in the lamp list
  const g0 = await adm('GET', '/api/v1/lighting');
  assert.strictEqual(g0.status, 200);
  assert.deepStrictEqual(g0.body.candidates.lamps.map((c) => c.id).sort(), [col, dim, sw].sort());
  assert.deepStrictEqual(g0.body.candidates.motion.map((c) => c.id), [mot]);
  assert.deepStrictEqual(g0.body.candidates.lux.map((c) => c.id), [lux]);
  for (const bad of [lock, 'g-lock', sh, btn, temp, 'Haustuer']) assert.ok(!JSON.stringify(g0.body.candidates).includes(bad), `candidate leak ${bad}`);
  assert.deepStrictEqual(g0.body.areas, []);
  // triggers are a separate list (button, lock, contact); the lock is offered there but never as a lamp
  assert.deepStrictEqual(g0.body.triggers.map((c) => c.id).sort(), [btn, lock].sort());
  assert.ok(g0.body.triggers.every((c) => ['button', 'lock', 'contact'].includes(c.capability) && typeof c.text === 'string' && 'available' in c));
  assert.ok(!g0.body.candidates.lamps.some((c) => c.id === lock || c.id === btn), 'candidates.lamps never contains a lock');

  // POST with live:true is stored dry run; an id in the body does not update
  const c1 = await adm('POST', '/api/v1/lighting/areas', area({ live: true }));
  assert.strictEqual(c1.status, 201);
  assert.strictEqual(c1.body.live, false);
  const aid = c1.body.id;
  assert.strictEqual(stored()[0].live, false);
  // PUT with live:true is ignored; PUT keeps the stored value (live area stays live, dry stays dry)
  const p1 = await adm('PUT', `/api/v1/lighting/areas/${aid}`, area({ live: true, name: 'Garten neu' }));
  assert.strictEqual(p1.status, 200);
  assert.strictEqual(p1.body.live, false);
  assert.strictEqual(stored()[0].name, 'Garten neu');

  // sun mode stores no lux sensor, also when the browser still sends one that is gone
  const luxPut = await adm('PUT', `/api/v1/lighting/areas/${aid}`, area({ name: 'Garten neu', dark: { mode: 'lux', luxEntityId: lux } }));
  assert.strictEqual(luxPut.body.dark.luxEntityId, lux);
  const sunPut = await adm('PUT', `/api/v1/lighting/areas/${aid}`, area({ name: 'Garten neu', dark: { mode: 'sun', luxEntityId: 'gone' } }));
  assert.strictEqual(sunPut.status, 200);
  assert.strictEqual(stored()[0].dark.luxEntityId, null);

  // /live: boolean, confirm, 404; no command from it while the lamps already match
  assert.strictEqual((await adm('POST', `/api/v1/lighting/areas/${aid}/live`, {})).status, 400);
  assert.strictEqual((await adm('POST', `/api/v1/lighting/areas/${aid}/live`, { live: 'true', confirm: true })).status, 400);
  assert.strictEqual((await adm('POST', `/api/v1/lighting/areas/${aid}/live`, { live: true })).status, 400, 'live needs confirm');
  assert.strictEqual((await adm('POST', `/api/v1/lighting/areas/${aid}/live`, { live: true, confirm: 'yes' })).status, 400);
  assert.strictEqual((await adm('GET', `/api/v1/lighting/areas/${aid}/live`)).status === 200, false, 'GET never switches');
  assert.strictEqual(stored()[0].live, false, 'refused calls changed nothing');
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas/nope/live', { live: true, confirm: true })).status, 404);
  const lv = await adm('POST', `/api/v1/lighting/areas/${aid}/live`, { live: true, confirm: true });
  assert.strictEqual(lv.status, 200);
  assert.strictEqual(stored()[0].live, true);
  // a live area stays live on PUT, even with live:false in the body
  assert.strictEqual((await adm('PUT', `/api/v1/lighting/areas/${aid}`, area({ live: false }))).body.live, true);
  assert.strictEqual((await adm('POST', `/api/v1/lighting/areas/${aid}/live`, { live: false })).status, 200, 'back to dry run needs no confirm');
  assert.strictEqual(stored()[0].live, false);

  // deny cases: 400 and nothing saved
  const before = JSON.stringify(stored());
  const proto = '{"name":"x","lamps":[{"entityId":"' + col + '"}],"__proto__":{"a":1}}';
  const cases = [
    area({ lamps: [{ entityId: lock }] }), area({ lamps: [{ entityId: 'g-lock' }] }), area({ lamps: [{ entityId: sh }] }), area({ lamps: [{ entityId: btn }] }), area({ lamps: [{ entityId: temp }] }),
    area({ lamps: [{ entityId: 'does-not-exist' }] }), area({ lamps: [] }), area({ motionIds: [lux] }), area({ dark: { mode: 'lux', luxEntityId: temp } }),
    area({ lamps: [{ entityId: col }] }), // already used in the first area
    area({ lamps: [{ entityId: sw }], motion: { holdMin: 0 } }), area({ lamps: [{ entityId: sw }], motion: { holdMin: 61 } }),
    area({ lamps: [{ entityId: sw }], curfew: { from: '25:00' } }), area({ lamps: [{ entityId: sw }], events: [{ name: 'a', from: '13-01', to: '01-02' }] }),
    area({ lamps: [{ entityId: sw }], events: [{ name: 'a', from: '02-30', to: '03-02' }] }), area({ lamps: [{ entityId: sw }], dark: { luxBelow: 50, luxAbove: 50 } }),
    area({ lamps: [{ entityId: sw }], name: 'x'.repeat(201) }),
  ];
  for (const c of cases) {
    const r = await adm('POST', '/api/v1/lighting/areas', c);
    assert.strictEqual(r.status, 400, JSON.stringify(c).slice(0, 90));
    assert.ok(typeof r.body.error === 'string');
  }
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas', undefined, proto)).status, 400, '__proto__ key');
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas', undefined, 'not json')).status, 400);
  assert.strictEqual((await adm('PUT', `/api/v1/lighting/areas/${aid}`, area({ lamps: [{ entityId: lock }] }))).status, 400);
  assert.strictEqual((await adm('PUT', '/api/v1/lighting/areas/unknown', area())).status, 404);
  assert.strictEqual((await adm('DELETE', '/api/v1/lighting/areas/unknown', {})).status, 404);
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas/unknown/resume', {})).status, 404);
  assert.strictEqual(JSON.stringify(stored()), before, 'every refused request saved nothing');
  // lux mode without a sensor: 400 and the server names the field; preview says the same
  const lx = await adm('POST', '/api/v1/lighting/areas', area({ lamps: [{ entityId: sw }], dark: { mode: 'lux' } }));
  assert.strictEqual(lx.status, 400);
  assert.strictEqual(lx.body.field, 'dark.luxEntityId');
  const lxp = await adm('POST', '/api/v1/lighting/preview', { area: area({ lamps: [{ entityId: sw }], dark: { mode: 'lux' } }) });
  assert.strictEqual(lxp.status, 400);
  assert.strictEqual(lxp.body.field, 'dark.luxEntityId');
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas', area({ lamps: [{ entityId: sw }], triggerIds: [dim] }))).status, 400, 'a lamp is no trigger');
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas', area({ lamps: [{ entityId: sw }], motionIds: [], motion: { enabled: true } }))).body.field, 'motionIds');
  // a lock as trigger is saved, and nothing writes to it
  const sendsT = sends;
  const lt = await adm('POST', '/api/v1/lighting/areas', area({ lamps: [{ entityId: sw }], motionIds: [], triggerIds: [lock, btn], motion: { enabled: true } }));
  assert.strictEqual(lt.status, 201);
  assert.deepStrictEqual(lt.body.triggerIds, [lock, btn]);
  assert.strictEqual((await adm('DELETE', `/api/v1/lighting/areas/${lt.body.id}`, {})).status, 200);
  assert.strictEqual(sends, sendsT, 'no write at all');
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM command_log WHERE entity_id = ?').get(lock).n, 0, 'no write touched the lock');

  // preview: validates, saves nothing, commands nothing
  const sendsBefore = sends;
  const pv = await adm('POST', '/api/v1/lighting/preview', { area: area({ lamps: [{ entityId: col }, { entityId: dim }, { entityId: sw }], id: aid }), date: '2026-10-25', motion: true, at: Date.UTC(2026, 10, 28, 18, 0) });
  assert.strictEqual(pv.status, 200);
  assert.strictEqual(pv.body.decision.kind, 'baseline');
  assert.ok(pv.body.lamps.length === 3 && pv.body.lamps.every((l) => /\S/.test(l.text)));
  assert.ok(pv.body.timeline.segments.length >= 3 && pv.body.timeline.text.length > 5);
  const span = pv.body.timeline.segments[pv.body.timeline.segments.length - 1].toMs - pv.body.timeline.segments[0].fromMs;
  assert.strictEqual(span, 25 * 3600000, '2026-10-25 has 25 hours (Europe/Berlin)');
  assert.ok(pv.body.outcomes.some((o) => o.id === 'noon' && o.kind === 'off') && pv.body.outcomes.some((o) => o.id === 'curfewMotion'));
  assert.strictEqual(JSON.stringify(stored()), before, 'preview saved nothing');
  assert.strictEqual(sends, sendsBefore, 'preview sent nothing');
  for (const bad of [{ area: area({ lamps: [{ entityId: lock }] }) }, { area: area(), date: '2026-02-30' }, { area: area(), lux: 'x' }, { area: area(), motion: 'yes' }, { area: 'x' }, {}]) {
    assert.strictEqual((await adm('POST', '/api/v1/lighting/preview', bad)).status, 400, JSON.stringify(bad).slice(0, 60));
  }

  // dry run and resume: no Arbiter call from the routes; delete reverts nothing
  const cmds = () => db.prepare('SELECT COUNT(*) AS n FROM command_log').get().n;
  const c0 = cmds();
  assert.strictEqual((await adm('POST', `/api/v1/lighting/areas/${aid}/resume`, {})).status, 200);
  assert.strictEqual((await adm('DELETE', `/api/v1/lighting/areas/${aid}`, {})).status, 200);
  assert.deepStrictEqual(stored(), []);
  assert.strictEqual(cmds(), c0);
  assert.strictEqual(sends, sendsBefore, 'nothing was sent to a device');

  // source guards: `live` is only ever set in the /live handler; the module has no innerHTML; the user port knows nothing of it
  const rsrc = fs.readFileSync(path.join(__dirname, '../lib/lighting/routes.js'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.ok(!/live\s*[:=]\s*true/.test(rsrc.replace(/b\.live\s*[!=]==?\s*true/g, '')), 'routes.js assigns live:true nowhere');
  assert.ok(!/arbiter|\.command\(|\.send\(/i.test(rsrc), 'routes.js has no way to command a device');
  const mjs = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/lighting.mjs'), 'utf8');
  assert.ok(!/innerHTML/.test(mjs));
  // link-up with /quick: #new and #edit=<id> open the editor; the id is matched against the loaded areas, never used as a selector
  assert.ok(/h === 'new'\) openEditor\(null\)/.test(mjs) && /\^edit=/.test(mjs) && /data\.areas\.find/.test(mjs) && !/querySelector\w*\([^)]*hash/.test(mjs));
  assert.ok((await adm('GET', '/lighting')).text.includes('href="/quick"'), 'the page links back to /quick');
  const saveBody = /async function save\(\)[\s\S]*?\n}/.exec(mjs)[0] + /function collect\(\)[\s\S]*?\n}/.exec(mjs)[0];
  assert.ok(/delete a\.live/.test(saveBody) && !/live:\s*true/.test(saveBody), 'the browser never sends live with a save');
  for (const f of ['lib/web/user.js', 'lib/web/userApi.js', 'lib/web/appStatic.js']) assert.ok(!/lighting/i.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')), `${f} must not serve the lighting page`);
  assert.strictEqual(fs.readFileSync(path.join(__dirname, '../index.js'), 'utf8').split('createLightingRoutes(').length - 1, 1, 'mounted once, on the admin server');

  // S2: a Hue scene in an event look: picker list, validation (only a Hue scene), preview warnings, nothing is sent
  registry.sync('hue', [{ deviceId: 'SC1', channelIndex: 0, field: 'scene', capability: 'scene', name: 'Weihnacht (Garten)', room: 'Garten', value: 'inactive', available: true, attrs: {} }]);
  const scn = registry.idFor('hue', 'SC1', 0, 'scene');
  const sendsS = sends;
  const gs = await adm('GET', '/api/v1/lighting');
  assert.deepStrictEqual(gs.body.candidates.scenes.map((c) => c.id), [scn]);
  assert.ok(!gs.body.candidates.lamps.some((c) => c.id === scn), 'a scene is never offered as a lamp');
  const ev = (sceneEntityId) => [{ name: 'Weihnacht', from: '01-01', to: '12-31', look: { level: 60, ctK: 2200, sceneEntityId } }];
  for (const bad of [col, lock, 'nope']) assert.strictEqual((await adm('POST', '/api/v1/lighting/areas', area({ events: ev(bad) }))).status, 400, `scene id ${bad}`);
  assert.deepStrictEqual(stored(), []);
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas', area({ lamps: [{ entityId: scn }] }))).status, 400, 'a scene is no lamp');
  arbiter.expandEcho = (e) => (e.capability === 'scene' ? [col, dim, sw] : []);
  const night = Date.UTC(2026, 10, 28, 20, 0);
  const pvS = await adm('POST', '/api/v1/lighting/preview', { area: area({ events: ev(scn) }), at: night });
  assert.strictEqual(pvS.status, 200);
  assert.strictEqual(pvS.body.decision.kind, 'event');
  assert.deepStrictEqual(pvS.body.warnings.filter((w) => w.code.startsWith('scene')), [{ code: 'sceneOutside', params: { scene: 'Weihnacht (Garten)', n: 1 } }]);
  assert.deepStrictEqual(pvS.body.lamps.map((l) => l.kind), ['scene', 'scene']);
  arbiter.expandEcho = () => [];
  const pm = await adm('POST', '/api/v1/lighting/preview', { area: area({ events: ev(scn) }), at: night });
  assert.deepStrictEqual(pm.body.warnings.filter((w) => w.code.startsWith('scene')).map((w) => w.code), ['sceneMissing']);
  assert.ok(pm.body.lamps.every((l) => l.kind !== 'scene'), 'a scene that matches nothing falls back to per-lamp values');
  assert.strictEqual(sends, sendsS, 'preview sends nothing');
  assert.deepStrictEqual(stored(), []);

  // deny: password on, no session
  assert.strictEqual((await adm('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' })).status, 200);
  await adm('POST', '/api/v1/auth/confirm', {});
  assert.strictEqual((await adm('GET', '/api/v1/lighting')).status, 401);
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas', area())).status, 401);
  assert.strictEqual((await adm('PUT', '/api/v1/lighting/areas/x', area())).status, 401);
  assert.strictEqual((await adm('DELETE', '/api/v1/lighting/areas/x', {})).status, 401);
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas/x/live', { live: true, confirm: true })).status, 401);
  assert.strictEqual((await adm('POST', '/api/v1/lighting/areas/x/resume', {})).status, 401);
  assert.strictEqual((await adm('POST', '/api/v1/lighting/preview', { area: area() })).status, 401);
  const login = await adm('GET', '/lighting');
  assert.ok(!login.text.includes('/static/lighting.mjs') && !login.text.includes('l-areas'), 'the page shows the login, not the lighting page');
  assert.deepStrictEqual(stored(), []);

  admin.close();
  console.log('lighting-routes-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
