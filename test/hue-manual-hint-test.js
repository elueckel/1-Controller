'use strict';

// Display-only origin note on Hue 'manual' command rows (scene / group). In-memory DB, fake clock, no bridge.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { extractHue, sceneMembers } = require('../lib/connectors/hue/mapping');
const { createHueManualHint } = require('../lib/connectors/hue/manualHint');
const { queryLog, toCsv } = require('../lib/web/logQuery');

const tick = () => new Promise((r) => setImmediate(r));

function build({ sceneName = 'Abend', membersOf } = {}) {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const clock = { t: 1700000000000 };
  const now = () => clock.t;
  const registry = new Registry({ db, bus, now });
  const arbiter = new Arbiter({ db, bus, registry, now, send: async () => ({ path: 'test' }) });
  const byId = new Map([['room', { id: 'room', type: 'room', metadata: { name: 'Wohnzimmer' }, children: [] }]]);
  for (const n of [1, 2, 3, 4]) {
    byId.set(`d${n}`, { id: `d${n}`, type: 'device', metadata: { name: `Lampe ${n}`, archetype: 'sultan_bulb' } });
    byId.set(`L${n}`, { id: `L${n}`, type: 'light', owner: { rid: `d${n}` }, on: { on: false }, dimming: { brightness: 50 } });
    byId.get('room').children.push({ rid: `d${n}`, rtype: 'device' });
  }
  byId.set('sc', { id: 'sc', type: 'scene', metadata: { name: sceneName }, group: { rid: 'room' }, status: { active: 'inactive' }, actions: ['L1', 'L2', 'L3'].map((rid) => ({ target: { rid, rtype: 'light' } })) });
  const publish = (lights, scene) => {
    for (const [id, on] of Object.entries(lights)) byId.get(id).on.on = on;
    if (scene !== undefined) byId.get('sc').status.active = scene;
    registry.sync('hue', extractHue(byId, { scenes: true }), { full: true });
  };
  const members = membersOf || ((e) => sceneMembers(byId.get(e.deviceId)).map((rid) => registry.idFor('hue', rid, 0, 'light')).filter(Boolean));
  createHueManualHint({ bus, registry, arbiter, membersOf: members, now, windowMs: 3000, groupMin: 3 });
  const id = (dev) => registry.idFor('hue', dev, 0, 'light');
  const sceneId = () => registry.idFor('hue', 'sc', 0, 'scene');
  const manual = () => arbiter.history({ limit: 100 }).filter((r) => r.status === 'manual');
  return { db, bus, clock, registry, arbiter, publish, id, sceneId, manual, byId };
}

(async () => {
  // (1) first sync: no prev, no rows
  let h = build();
  h.publish({});
  await tick();
  assert.strictEqual(h.manual().length, 0);

  // (2) foreign scene recall: lights and scene in one publish
  const leasesOf = () => JSON.stringify(h.db.prepare('SELECT * FROM leases ORDER BY entity_id').all().map((r) => ({ ...r, created_at: 0 })));
  const before = leasesOf();
  h.publish({ L1: true, L2: true, L3: true }, 'static');
  const leasesRaw = leasesOf();
  await tick();
  let rows = h.manual();
  assert.strictEqual(rows.length, 3);
  for (const r of rows) {
    assert.deepStrictEqual(r.hint, { kind: 'scene', name: 'Abend (Wohnzimmer)' });
    assert.strictEqual(r.status, 'manual');
    assert.strictEqual(r.reason, 'changed at the device');
  }
  assert.strictEqual(leasesOf(), leasesRaw, 'leases untouched by annotate');
  assert.notStrictEqual(before, leasesRaw, 'the lamps did take their (unchanged) manual leases');

  // (3) dynamic palette -> scene hint
  h = build();
  h.publish({});
  h.publish({ L1: true, L2: true }, 'dynamic_palette');
  await tick();
  assert.ok(h.manual().length === 2 && h.manual().every((r) => r.hint && r.hint.kind === 'scene'));

  // (4) scene 2 s after the lamps: group -> scene
  h = build();
  h.publish({});
  h.publish({ L1: true, L2: true, L3: true });
  await tick();
  assert.ok(h.manual().every((r) => r.hint && r.hint.kind === 'group'));
  h.clock.t += 2000;
  h.publish({}, 'static');
  await tick();
  assert.ok(h.manual().every((r) => r.hint && r.hint.kind === 'scene'), 'upgraded');

  // (5) four lamps without a scene: group
  h = build();
  h.publish({});
  h.publish({ L1: true, L2: true, L3: true, L4: true });
  await tick();
  assert.strictEqual(h.manual().length, 4);
  assert.ok(h.manual().every((r) => r.hint && r.hint.kind === 'group' && r.hint.name === undefined));

  // (6) deny cases
  h = build();
  h.publish({});
  h.publish({ L1: true, L2: true });
  await tick();
  assert.ok(h.manual().length === 2 && h.manual().every((r) => !('hint' in r)), 'two lamps: no hint');
  for (const on of [true, false, true]) { h.clock.t += 10000; h.publish({ L3: on }); await tick(); }
  assert.ok(h.manual().every((r) => !('hint' in r)), 'one lamp three times: no group');
  h.clock.t += 4000;
  h.publish({}, 'static');
  await tick();
  assert.ok(h.manual().every((r) => !r.hint || r.hint.kind !== 'scene'), 'scene 4 s later: no scene hint');

  h = build();
  h.publish({});
  h.publish({ L4: true }, 'static');
  await tick();
  assert.ok(h.manual().length === 1 && !('hint' in h.manual()[0]), 'non-member lamp: no scene hint');

  h = build();
  h.publish({}, 'static');
  h.publish({ L1: true }, 'inactive');
  await tick();
  assert.ok(h.manual().every((r) => !('hint' in r)), 'active -> inactive is no recall');

  h = build();
  h.publish({});
  h.registry.sync('hue', [{ deviceId: 'sc', roomId: null, room: 'Wohnzimmer', channelIndex: 0, field: 'scene', capability: 'scene', name: 'Abend (Wohnzimmer)', value: 'inactive', attrs: {}, available: false }], { full: false });
  h.publish({ L1: true }, 'static'); // prev.available was false -> no scene note
  await tick();
  assert.ok(h.manual().every((r) => !r.hint || r.hint.kind !== 'scene'), 'prev unavailable: no scene hint');

  // hm switch manual row never gets a hint
  h = build();
  const swItem = (v) => [{ deviceId: 'S1', roomId: null, room: 'X', channelIndex: 1, field: 'switch', capability: 'switch', name: 'S', value: v, available: true }];
  for (const n of ['A', 'B', 'C']) { h.registry.sync('hm', [{ ...swItem(false)[0], deviceId: n }], { full: false }); }
  for (const n of ['A', 'B', 'C']) { h.registry.sync('hm', [{ ...swItem(true)[0], deviceId: n }], { full: false }); }
  await tick();
  assert.ok(h.manual().length >= 3 && h.manual().every((r) => !('hint' in r)), 'hm rows never hinted');

  // annotate on a non-manual row is refused and leaves it unchanged
  h = build();
  h.publish({});
  await h.arbiter.command({ entityId: h.id('L1'), value: 1, source: 'rule', actor: 'r1', reason: 'x' });
  const cmdRow = h.arbiter.history({ limit: 5 }).find((r) => r.source === 'rule');
  assert.strictEqual(h.arbiter.annotate(cmdRow.correlationId, { kind: 'group' }), false);
  assert.strictEqual(h.arbiter.annotate('nope', { kind: 'group' }), false);
  assert.ok(!('hint' in h.arbiter.history({ limit: 5 }).find((r) => r.source === 'rule')));

  // membersOf throws: no crash, no scene hint
  h = build({ membersOf: () => { throw new Error('boom'); } });
  h.publish({});
  h.publish({ L1: true, L2: true }, 'static');
  await tick();
  assert.ok(h.manual().length === 2 && h.manual().every((r) => !('hint' in r)));

  // (7) own recall through the Arbiter: member echoes are not manual
  h = build();
  h.publish({});
  const ex = h.arbiter.expandEcho;
  h.arbiter.expandEcho = (e) => (e.field === 'scene' ? ['L1', 'L2', 'L3'].map(h.id) : ex(e));
  await h.arbiter.command({ entityId: h.sceneId(), value: 'active', source: 'rule', actor: 'r1', reason: 'x' });
  h.publish({ L1: true, L2: true, L3: true }, 'static');
  await tick();
  assert.strictEqual(h.manual().length, 0, 'own recall: no manual rows, no hints');

  // (8) history / queryLog / csv
  h = build({});
  h.byId.get('sc').metadata.name = '<b>$&';
  h.publish({});
  h.publish({ L1: true, L2: true, L3: true }, 'static');
  await tick();
  const hist = h.arbiter.history({ limit: 10 });
  assert.ok(hist.every((r) => r.hint && r.hint.kind === 'scene'));
  assert.strictEqual(hist[0].hint.name, '<b>$& (Wohnzimmer)');
  const q = queryLog(h.db, {}, { noDay: true, srcs: ['command'] });
  const withHint = (q.rows || q.items || []).filter((r) => r.hint);
  assert.strictEqual(withHint.length, 3);
  assert.ok(withHint.every((r) => r.code === 'reason.device' && r.hint.name === '<b>$& (Wohnzimmer)'));
  assert.ok(!toCsv(q.rows || q.items).split('\n')[0].includes('hint'), 'csv head unchanged');

  // (9) catalogue
  const de = (await import('../lib/web/app/i18n-de.mjs')).default;
  const en = (await import('../lib/web/app/i18n-en.mjs')).default;
  for (const k of ['cmd.hint.scene', 'cmd.hint.group']) assert.ok(de[k] && en[k] && de[k] !== en[k], k);
  assert.ok(de['cmd.hint.scene'].includes('{name}') && en['cmd.hint.scene'].includes('{name}'));

  console.log('hue-manual-hint-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
