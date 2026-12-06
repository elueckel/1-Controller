'use strict';
// Lighting: a queued job never reaches the Arbiter once its area is dry run or gone (re-read at send time), and look errors carry
// a field so the wizard can jump to the right step (server field + browser stepOfPath/errKey).
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const M = require('../lib/lighting/model');
const { Lighting } = require('../lib/lighting/controller');
const i18n = require('../lib/core/i18n');

(async () => {
  const clock = { t: Date.UTC(2026, 10, 28, 17, 0) };
  const db = openDb(':memory:');
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus, now: () => clock.t });
  const calendar = new Calendar({ db, now: () => clock.t });
  calendar.setHome({ latitude: 52.52, longitude: 13.405, timeZoneId: 'Europe/Berlin' });
  registry.sync('hm', [{ deviceId: 'D1', channelIndex: 1, field: 'dim', capability: 'dimmer', name: 'Dimmer', value: 0, available: true, attrs: {} },
    { deviceId: 'X1', channelIndex: 1, field: 'illumination', capability: 'illumination', name: 'Lux', unit: 'lx', value: 5, available: true, attrs: {} }]);
  const d1 = registry.idFor('hm', 'D1', 1, 'dim');
  const lux = registry.idFor('hm', 'X1', 1, 'illumination');
  const sends = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (e, t) => { sends.push({ id: e.id, ...t }); return { path: '/p' }; }, getTimeZone: () => 'Europe/Berlin', now: () => clock.t });
  const L = new Lighting({ db, bus, registry, calendar, groups: { get: () => null }, arbiter, now: () => clock.t });
  L.saveArea({ id: 'a1', name: 'Garden', lamps: [{ entityId: d1 }], dark: { mode: 'lux', luxEntityId: lux }, baseline: { level: 30 }, curfew: { enabled: false } });
  L.ready();
  L.tick(); await L.settle(); // dry run: nothing sent
  assert.strictEqual(sends.length, 0);
  const job = () => ({ areaId: 'a1', area: L.areas()[0], lampId: d1, target: { value: 0.5 }, key: 'k1', reason: { key: 'baseline' } });
  const rt = () => L.rt.get('a1');

  // deny: queued job, area switched back to dry run before _send
  await L._send(rt(), [job()]);
  assert.strictEqual(sends.length, 0, 'dry-run area: no Arbiter call');
  // deny: area deleted before _send
  const j = job();
  const r = rt();
  L.deleteArea('a1');
  L.saveArea({ id: 'a1', name: 'Garden', lamps: [{ entityId: d1 }], dark: { mode: 'lux', luxEntityId: lux }, baseline: { level: 30 }, curfew: { enabled: false } });
  L.deleteArea('a1');
  await L._send(r, [j]);
  assert.strictEqual(sends.length, 0, 'deleted area: no Arbiter call');
  // control: the same job for a live area is sent (the test is not vacuous), and a mid-run switch to dry run stops the rest
  L.saveArea({ id: 'a1', name: 'Garden', lamps: [{ entityId: d1 }], dark: { mode: 'lux', luxEntityId: lux }, baseline: { level: 30 }, curfew: { enabled: false } });
  L.setLive('a1', true);
  await L.settle(); // going live lets the controller send its own baseline
  sends.length = 0;
  await L._send(rt(), [job()]);
  assert.strictEqual(sends.length, 1, 'live area: sent');
  const two = [job(), { ...job(), target: { value: 0.7 }, key: 'k2' }];
  const orig = arbiter.command.bind(arbiter);
  arbiter.command = async (c) => { const out = await orig(c); L.setLive('a1', false); return out; };
  sends.length = 0;
  await L._send(rt(), two);
  assert.strictEqual(sends.length, 1, 'switched to dry run during the first job: the second is skipped');
  arbiter.command = orig;

  // look errors carry the field of the look they belong to
  const ctx = { registry, groups: { get: () => null }, otherAreas: [] };
  const field = (b) => { try { M.validateArea({ id: 'x', name: 'A', lamps: [{ entityId: d1 }], ...b }, ctx); } catch (e) { return e.field; } return 'none'; };
  assert.strictEqual(field({ baseline: { level: 500 } }), 'baseline');
  assert.strictEqual(field({ motion: { look: { level: 500 } } }), 'motion.look');
  assert.strictEqual(field({ events: [{ name: 'E', from: '01-01', to: '01-02', look: { level: 1 } }, { name: 'F', from: '01-01', to: '01-02', look: { ctK: 99999 } }] }), 'events.1.look');
  assert.strictEqual(field({ baseline: { sceneEntityId: 'nope' } }), 'baseline.sceneEntityId', 'a scene error keeps its own field');
  const S = path.join(__dirname, '../lib/web/admin-static');
  const { stepOfPath, errKey } = await import(pathToFileURL(path.join(S, 'lighting-model.mjs')).href);
  assert.deepStrictEqual(['baseline', 'motion.look', 'events.1.look'].map(stepOfPath), ['light', 'light', 'times']);
  for (const p of ['baseline', 'motion.look', 'events.1.look']) assert.strictEqual(errKey(p), 'lighting.err.look');
  assert.notStrictEqual(i18n.t('de', 'lighting.err.look'), i18n.t('en', 'lighting.err.look'));
  assert.ok(!/^lighting\.err\.look$/.test(i18n.t('en', 'lighting.err.look')), 'the catalogue has the key');
  console.log('lighting-guard: ok');
})().catch((err) => { console.error(err); process.exit(1); });
