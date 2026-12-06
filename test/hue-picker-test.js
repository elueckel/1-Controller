'use strict';

// Hue lamps/scenes must reach the rules device picker even with hundreds of Homematic entities (the picker limit, not the default 80).
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { extractHue } = require('../lib/connectors/hue/mapping');
const { createRouter } = require('../lib/connectors/contract');
const { validateRule, ACTION_CAPS } = require('../lib/rules/schema');

const staticDir = path.join(__dirname, '../lib/web/admin-static');

(async () => {
  const m = await import(pathToFileURL(path.join(staticDir, 'rules-model.mjs')).href);
  const src = fs.readFileSync(path.join(staticDir, 'device-picker.mjs'), 'utf8');
  assert.ok(/PICKER_LIMIT\s*=\s*500/.test(src) && /limit:\s*PICKER_LIMIT/.test(src), 'picker passes limit 500');
  const LIMIT = 500;

  const registry = new Registry({ db: openDb(':memory:'), bus: new EventEmitter() });
  const rooms = ['Bad', 'Diele', 'Esszimmer', 'Flur', 'Kueche'];
  const hm = [];
  for (let i = 0; i < 150; i++) {
    const room = rooms[i % rooms.length];
    hm.push({ deviceId: `HM${i}`, roomId: null, room, channelIndex: 1, field: 'switch', capability: 'switch', name: `Schalter ${i}`, value: false, available: true });
    hm.push({ deviceId: `HS${i}`, roomId: null, room, channelIndex: 1, field: 'shutter', capability: 'shutter', name: `Rollladen ${i}`, value: 0, available: true });
  }
  registry.sync('hm', hm, { full: true });

  const byId = new Map([
    ['dc', { id: 'dc', type: 'device', metadata: { name: 'Farblampe', archetype: 'sultan_bulb' } }],
    ['da', { id: 'da', type: 'device', metadata: { name: 'Ambiancelampe', archetype: 'hue_lightstrip' } }],
    ['dm', { id: 'dm', type: 'device', metadata: { name: 'Bewegung', archetype: 'unknown_archetype' } }],
    ['room', { id: 'room', type: 'room', metadata: { name: 'Wohnzimmer' }, children: [{ rid: 'dc', rtype: 'device' }] }],
    ['lc', { id: 'lc', type: 'light', owner: { rid: 'dc' }, on: { on: true }, dimming: { brightness: 50 }, color: { xy: { x: 0.3, y: 0.3 } }, color_temperature: { mirek_valid: false } }],
    ['la', { id: 'la', type: 'light', owner: { rid: 'da' }, on: { on: false }, dimming: { brightness: 50 }, color_temperature: { mirek: 300, mirek_valid: true, mirek_schema: { mirek_minimum: 153, mirek_maximum: 500 } } }],
    ['mo', { id: 'mo', type: 'motion', owner: { rid: 'dm' }, motion: { motion: false } }],
    ['sc', { id: 'sc', type: 'scene', metadata: { name: 'Abend' }, group: { rid: 'room' }, status: { active: 'inactive' }, actions: [{ target: { rid: 'lc', rtype: 'light' } }] }],
  ]);
  registry.sync('hue', extractHue(byId, { scenes: true }), { full: true });
  registry.sync('sigenergy', [{ deviceId: 'plant', roomId: null, room: '', channelIndex: 0, field: 'power', capability: 'power', name: 'Plant power', value: 1, available: true }], { full: true });

  const rows = registry.snapshot();
  const idOf = (conn, cap, dev) => rows.find((e) => e.connector === conn && e.capability === cap && (!dev || e.deviceId === dev)).id;
  const lampC = idOf('hue', 'colour', 'lc');
  const lampA = idOf('hue', 'colour', 'la');
  const scene = idOf('hue', 'scene');
  const motion = idOf('hue', 'motion');
  const sig = idOf('sigenergy', 'power');
  const ids = (r) => new Set(r.groups.flatMap((g) => g.items).map((i) => i.id));

  const caps = [...new Set(Object.values(ACTION_CAPS).flat())];
  const act = ids(m.pickList(rows, { caps, limit: LIMIT }));
  for (const id of [lampC, lampA, scene]) assert.ok(act.has(id), 'action picker has hue entity');
  assert.ok(!act.has(motion) && !act.has(sig), 'deny: motion and sigenergy power not in action picker');
  const all = ids(m.pickList(rows, { limit: LIMIT }));
  for (const id of [lampC, lampA, scene]) assert.ok(all.has(id), 'trigger/condition picker has hue entity');
  assert.ok(m.pickList(rows, { caps, by: 'connector', limit: LIMIT }).groups.some((g) => g.name === 'hue'), 'group hue');
  const found = ids(m.pickList(rows, { q: 'hue', limit: LIMIT }));
  assert.ok(found.has(lampC) && found.has(lampA), 'search hue');

  // regression: the old default cut hue off after the 80 rows of Bad..Esszimmer
  const old = ids(m.pickList(rows, { caps, limit: 80 }));
  assert.ok(!old.has(lampC) && !old.has(lampA), 'limit 80 loses the hue lamps');

  const deps = { registry, variables: { get: () => null }, groups: { get: () => null }, calendar: {}, notify: {} };
  const errs = (a) => validateRule({ name: 'R', triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions: [a] }] }, deps).errors.map((e) => e.path.replace('branches[0].actions[0].', ''));
  assert.deepStrictEqual(errs({ type: 'switch', entityId: motion, on: true }), ['entityId']);
  assert.deepStrictEqual(errs({ type: 'switch', entityId: 'nope', on: true }), ['entityId']);
  assert.throws(() => createRouter([{ id: 'sigenergy' }])({ connector: 'sigenergy' }, {}, {}), /accepts no commands/);
  console.log('hue-picker-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
