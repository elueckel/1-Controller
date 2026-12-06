'use strict';
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Panels } = require('../lib/panels/store');
const { tileState, tileView, appModel } = require('../lib/panels/model');

const db = openDb(':memory:');
const bus = new EventEmitter();
const registry = new Registry({ db, bus });
const variables = new Variables({ db, bus });
const ruleStore = new RuleStore({ db, bus });
const deps = { registry, ruleStore, variables };
const item = (deviceId, capability, roomId, value, extra = {}) => ({ deviceId, channelIndex: 0, field: capability, capability, name: deviceId, model: capability === 'setpoint' ? 'HEATING' : 'FALMOT', roomId, room: roomId ? 'R' : 'No room', value, attrs: {}, available: true, ...extra });
const idOf = (d) => registry.list().find((e) => e.deviceId === d).id;
registry.sync('hm', [
  item('GRP', 'setpoint', 'room-1', 21, { attrs: { valvePosition: 0 } }),
  item('GRP2', 'setpoint', 'room-1', 21, { attrs: { valvePosition: 0.4 } }),
  item('V-OPEN', 'valve', 'room-1', 0.9), item('V-ZERO', 'valve', 'room-2', 0), item('V-TRV', 'valve', 'room-3', 0.01),
  item('V-OTHER', 'valve', 'room-9', 0.9), item('V-NOROOM', 'valve', null, 0.9),
  item('V-GONE', 'valve', 'room-5', 0.9), item('V-OFF', 'valve', 'room-6', 0.9, { available: false }),
]);
registry.sync('shelly', [item('V-SH', 'valve', 'room-7', 0.9)]);
const sp = (d, room) => registry.sync('hm', [item(d, 'setpoint', room, 21, { attrs: { valvePosition: 0 } })]);
['S1', 'S2', 'S3', 'S4', 'S5', 'S6', 'S7'].forEach((d, i) => sp(d, [null, 'room-1', 'room-2', 'room-3', 'room-4', 'room-5', 'room-6'][i]));
sp('S8', 'room-7');
registry.get(idOf('V-GONE')).present = false;

const heat = (d) => tileState({ id: 't', label: 'H', icon: 'heat', link: { type: 'entity', entityId: idOf(d), action: 'setpoint' } }, deps).heating;
assert.strictEqual(heat('S2'), true, 'open valve, same room');
assert.strictEqual(heat('S3'), false, 'valve 0');
assert.strictEqual(heat('S4'), false, 'residual 0.01');
assert.strictEqual(heat('S5'), false, 'valve only in another room');
assert.strictEqual(heat('S1'), false, 'no roomId: no match');
assert.strictEqual(heat('S6'), false, 'valve not present');
assert.strictEqual(heat('S7'), false, 'valve not available');
assert.strictEqual(heat('S8'), false, 'other connector');
assert.strictEqual(heat('GRP2'), true, 'group valvePosition > 0 unchanged');
assert.strictEqual(heat('GRP'), true, 'GRP shares room-1 with the open valve');

const t = { id: 'tile-1', label: 'H', icon: 'heat', visibleTo: 'everyone', link: { type: 'entity', entityId: idOf('S2'), action: 'setpoint' } };
const out = JSON.stringify(tileState(t, deps));
for (const e of registry.list()) assert.ok(!out.includes(e.id), 'no entity id');
assert.ok(!out.includes('room-1') && !out.includes('roomId'), 'no room id');
const guest = appModel([{ id: 'p', name: 'P', rooms: [], values: [], tiles: [t] }], 'guest', deps);
assert.ok(guest.panels.length === 1 && !JSON.stringify(guest).includes(idOf('S2')), 'guest view has no ids');
assert.strictEqual(tileState(t, deps, 'de').heating, true, 'guest/lang view same result');
assert.ok(tileView(t, deps));

// SSE index: a valve change reaches the setpoint tile
{
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const p = panels.save({ name: 'P', rooms: [], values: [], tiles: [t] });
  panels.publish(p.id);
  assert.ok(panels.tilesFor(idOf('V-OPEN')).length >= 1, 'valve indexed to setpoint tile');
  assert.strictEqual(panels.tilesFor(idOf('V-OTHER')).length, 0, 'valve of another room not indexed');
}
console.log('heating-valves: ok');
