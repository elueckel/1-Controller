'use strict';
// /lighting stepped editor: pure model (lighting-model.mjs), server markup in both languages, candidate rows for the picker
// (deny: no lock, no lock group), and source guards on lighting.mjs. Fakes only, loopback only.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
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

const STATIC = path.join(__dirname, '../lib/web/admin-static');

(async () => {
  // (a) model
  const { STEPS, stepsDone, stepOfError, toPick, issues, stepOfPath } = await import(pathToFileURL(path.join(STATIC, 'lighting-model.mjs')).href);
  assert.deepStrictEqual(STEPS, ['lamps', 'dark', 'light', 'times', 'review']);
  const good = { name: 'Garten', lamps: [{ entityId: 'a' }], dark: { mode: 'sun', sunBelowDeg: 0, luxBelow: 10, luxAbove: 50 }, motion: { enabled: false }, motionIds: [], curfew: { enabled: false, from: '23:00', to: '05:00' }, events: [{ name: 'X', from: '10-25', to: '11-02' }] };
  assert.deepStrictEqual(stepsDone(good, true), [true, true, true, true, true]);
  assert.deepStrictEqual(stepsDone(good, false), [true, true, true, true, false]);
  const no = (o, i) => assert.strictEqual(stepsDone({ ...good, ...o }, true)[i], false, JSON.stringify(o));
  no({ lamps: [] }, 0);
  no({ name: '  ' }, 0);
  no({ lamps: Array.from({ length: 9 }, (_, i) => ({ entityId: `l${i}` })) }, 0);
  no({ dark: { mode: 'sun', sunBelowDeg: 30 } }, 1);
  no({ dark: { mode: 'lux', luxBelow: 50, luxAbove: 50 } }, 1);
  no({ dark: { mode: 'lux', luxBelow: 50, luxAbove: 20 } }, 1);
  assert.strictEqual(stepsDone({ ...good, dark: { mode: 'lux', luxBelow: 10, luxAbove: 50 } }, true)[1], true);
  no({ motion: { enabled: true }, motionIds: [] }, 2);
  no({ curfew: { enabled: true, from: '22:00', to: '22:00' } }, 3);
  no({ events: [{ name: '', from: '10-25', to: '11-02' }] }, 3);
  no({ events: [{ name: 'X', from: '13-01', to: '11-02' }] }, 3);
  for (const [m, s] of [['lamps must list 1 to 8 entries', 'lamps'], ['luxAbove must be greater than luxBelow', 'dark'], ['dark must be an object', 'dark'], ['sunBelowDeg must be a number from -18 to 10', 'dark'], ['motionIds must list at most 8 entities', 'light'], ['curfew.from and curfew.to must differ', 'times'], ['event id must be unique', 'times'], ['strings are limited', 'review'], [undefined, 'review']]) assert.strictEqual(stepOfError(m), s, String(m));
  const pd = toPick([{ id: 'x', name: 'N', room: 'R', capability: 'dimmer', connector: 'hue', text: '5 %', available: false }, { id: 'g', name: 'G', capability: 'switch', group: true }], 'Gruppen');
  assert.deepStrictEqual(pd.entities.map((r) => [r.id, r.connector, r.state.available]), [['x', 'hue', false]]);
  assert.deepStrictEqual(pd.extra.map((r) => [r.id, r.label, r.room, r.capability]), [['g', 'G', 'Gruppen', 'switch']]);

  // issues(): what the browser can see before any request (the server stays the authority)
  const paths = (o) => issues({ ...good, ...o }).map((x) => [x.path, x.key]);
  assert.deepStrictEqual(paths({}), []);
  assert.deepStrictEqual(paths({ dark: { mode: 'lux', luxBelow: 10, luxAbove: 50, luxEntityId: null } }), [['dark.luxEntityId', 'lighting.err.luxSensor']]);
  assert.deepStrictEqual(paths({ motion: { enabled: true }, motionIds: [], triggerIds: [] }), [['motionIds', 'lighting.err.motionSource']]);
  assert.deepStrictEqual(paths({ motion: { enabled: true }, motionIds: [], triggerIds: ['lock'] }), [], 'a trigger is a source');
  assert.deepStrictEqual(paths({ lamps: [], name: ' ' }).map((x) => x[0]), ['name', 'lamps']);
  assert.deepStrictEqual(paths({ curfew: { enabled: true, from: '22:00', to: '22:00' } }), [['curfew.from', 'lighting.err.curfew']]);
  assert.deepStrictEqual(paths({ events: [{ name: '', from: '13-01', to: '11-02' }] }), [['events.0.name', 'lighting.err.eventName'], ['events.0.from', 'lighting.err.eventDate']]);
  assert.deepStrictEqual(['name', 'dark.luxEntityId', 'triggerIds', 'baseline.sceneEntityId', 'curfew.to', 'events.2.from'].map(stepOfPath), ['lamps', 'dark', 'light', 'light', 'times', 'times']);
  for (const k of ['luxSensor', 'motionSource', 'lamps', 'name', 'eventDate', 'eventName', 'curfew']) assert.notStrictEqual(i18n.t('de', `lighting.err.${k}`), i18n.t('en', `lighting.err.${k}`), k);

  // (b)+(c) page markup and candidates
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const e = (deviceId, field, capability, value, name = deviceId) => ({ deviceId, channelIndex: 1, field, capability, name, room: 'Garten', value, available: true, attrs: {} });
  registry.sync('hm', [e('D1', 'dim', 'dimmer', 0, 'Dimmer'), e('LOCK', 'lockState', 'lock', 'LOCKED', 'Haustuer'), e('M1', 'motion', 'motion', false, 'Melder'), e('X1', 'illumination', 'illumination', 5, 'Lux')]);
  registry.sync('hue', [e('H1', 'dim', 'dimmer', 0, 'Hue Lampe')]);
  const lock = registry.idFor('hm', 'LOCK', 1, 'lockState');
  const hueId = registry.idFor('hue', 'H1', 1, 'dim');
  const groups = new Groups({ db, registry });
  groups.save({ id: 'g-lock', name: 'Schloesser', kind: 'lock', members: [lock] });
  let sends = 0;
  const arbiter = new Arbiter({ db, bus, registry, send: async () => { sends += 1; return { path: '/x' }; } });
  const calendar = new Calendar({ db });
  calendar.setHome({ latitude: 52.52, longitude: 13.405, timeZoneId: 'Europe/Berlin' });
  const lighting = new Lighting({ db, bus, registry, calendar, groups, arbiter });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes: [createLightingRoutes({ lighting })] });
  await new Promise((r) => admin.listen(0, '127.0.0.1', r));
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: admin.address().port, path: p }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, text: d })); }).on('error', reject);
  });
  const before = JSON.stringify(getSetting(db, 'lighting', { areas: [] }));

  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    const pg = (await get('/lighting')).text;
    const main = pg.slice(pg.indexOf('<main'));
    assert.deepStrictEqual([...main.matchAll(/data-go="(\w+)"/g)].map((m) => m[1]), STEPS, lang);
    assert.deepStrictEqual([...main.matchAll(/data-step="(\w+)"/g)].map((m) => m[1]), STEPS, lang);
    const shell = (f) => new RegExp(`data-pick="${f}" data-caps="([^"]+)" data-min="(\\d+)" data-max="(\\d+)"`).exec(main).slice(1);
    assert.deepStrictEqual(shell('lamps'), ['switch,dimmer,colour', '1', '8']);
    assert.deepStrictEqual(shell('motionIds'), ['motion,presence', '0', '8']);
    assert.deepStrictEqual(shell('dark.luxEntityId'), ['illumination', '0', '1']);
    assert.deepStrictEqual(shell('triggerIds'), ['button,lock,contact', '0', '8']);
    // the save bar is the last child of the editor, outside every step
    const edit = main.slice(main.indexOf('id="l-edit"'), main.indexOf('id="l-log"'));
    const reviewAt = edit.indexOf('data-step="review"');
    assert.ok(edit.indexOf('id="l-preview"') > edit.indexOf('id="l-outcome"') && edit.indexOf('id="l-save"') > reviewAt, 'save bar after the steps');
    assert.ok(/id="l-cancel">[^<]*<\/button><\/div><\/section>/.test(edit), 'save bar closes the editor card');
    assert.ok(edit.includes('id="l-back"') && edit.includes('id="l-next"') && !/data-go="(back|next)"/.test(edit));
    assert.ok(!/name="(lamp|motion)"/.test(main), 'no checkbox lists');
    assert.ok(/data-dark="lux" hidden/.test(main), 'lux block hidden by default');
    assert.ok(/data-when="motion.enabled" hidden/.test(main) && /data-when="curfew.enabled" hidden/.test(main));
    assert.ok(!/<script(?![^>]*\bsrc=)/.test(pg) && !/\s(on\w+|style)="/.test(main));
    assert.ok(main.includes(i18n.t(lang, 'lighting.step.review')) && main.includes('href="/quick"') && main.includes('q-steps'));
    assert.ok(!main.includes('Haustuer') && !main.includes(lock));
  }
  assert.notStrictEqual(i18n.t('de', 'lighting.step.lamps'), i18n.t('en', 'lighting.step.lamps'));

  const api = JSON.parse((await get('/api/v1/lighting')).text);
  assert.ok(Array.isArray(api.triggers) && api.triggers.some((r) => r.id === lock && r.capability === 'lock'), 'the lock is a trigger candidate only');
  assert.ok(!JSON.stringify(api.candidates).includes(lock) && !JSON.stringify(api.candidates).includes('g-lock'), 'no lock in candidates');
  const hue = api.candidates.lamps.find((r) => r.id === hueId);
  assert.ok(hue && hue.connector === 'hue' && hue.capability === 'dimmer' && typeof hue.text === 'string');
  assert.strictEqual(sends, 0, 'GET sends nothing');
  assert.strictEqual(JSON.stringify(getSetting(db, 'lighting', { areas: [] })), before, 'GET writes no setting');
  admin.close();

  // (d) source guards
  const mjs = fs.readFileSync(path.join(STATIC, 'lighting.mjs'), 'utf8');
  assert.ok(/from '\.\/device-picker\.mjs'/.test(mjs) && /from '\.\/lighting-model\.mjs'/.test(mjs));
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(mjs));
  assert.ok(!/arbiter|\.command\(|\.send\(|systemRequest/i.test(mjs), 'the page has no way to command a device');
  const onAct = /async function onAct\(ev\)[\s\S]*?\n}/.exec(mjs)[0];
  assert.strictEqual((onAct.match(/\/live`/g) || []).length, 1, 'one /live call');
  assert.ok(!/areas\/\$\{[^}]+\}\/live/.test(mjs.replace(onAct, '')), '/live only in onAct');
  console.log('lighting-page-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
