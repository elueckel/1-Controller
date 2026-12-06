'use strict';
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-reg-'));
const file = path.join(dir, 'r.db');
const db = openDb(file);
const bus = new EventEmitter();
const ev = { added: [], updated: [], state: [] };
bus.on('entity.added', (e) => ev.added.push(e));
bus.on('entity.updated', (e) => ev.updated.push(e));
bus.on('state.changed', (e) => ev.state.push(e));
const reg = new Registry({ db, bus });

const r1 = reg.sync('hm', extractEntities(systemState()), { full: true });
assert.strictEqual(r1.added, 16);
assert.strictEqual(ev.added.length, 16);
ev.state.length = 0;

const r2 = reg.sync('hm', extractEntities(systemState()), { full: true });
assert.deepStrictEqual(r2, { added: 0, updated: 0, missing: 0 });
assert.strictEqual(ev.added.length, 16);
assert.strictEqual(ev.updated.length, 0);
assert.strictEqual(ev.state.length, 0, 'identical sync emits nothing');

// list order: "No room" last
const rooms = reg.list().map((e) => e.room);
assert.strictEqual(rooms[rooms.length - 1], 'No room');
assert.strictEqual(rooms[0], 'Bad');

// flip LAMP
const lamp = reg.list().find((e) => e.deviceId === 'LAMP');
let s = systemState();
s.devices.LAMP.functionalChannels[1].on = true;
reg.sync('hm', extractEntities(s), { full: false });
assert.strictEqual(ev.state.length, 1);
assert.strictEqual(ev.state[0].entityId, lamp.id);
assert.strictEqual(ev.state[0].value, true);
assert.strictEqual(ev.state[0].prev.value, false);
assert.strictEqual(reg.getState(lamp.id).value, true);

// rename persists
s.devices.LAMP.label = 'Stehlampe';
reg.sync('hm', extractEntities(s), { full: false });
assert.strictEqual(ev.updated.length, 1);
assert.strictEqual(reg.get(lamp.id).name, 'Stehlampe');
assert.strictEqual(db.prepare('SELECT name FROM entities WHERE id=?').get(lamp.id).name, 'Stehlampe');

// missing: partial sync keeps present, full marks it
const shutter = reg.list().find((e) => e.deviceId === 'SHUTTER');
delete s.devices.SHUTTER;
reg.sync('hm', extractEntities(s), { full: false });
assert.strictEqual(reg.get(shutter.id).present, true);
const r3 = reg.sync('hm', extractEntities(s), { full: true });
assert.strictEqual(r3.missing, 1);
assert.strictEqual(reg.get(shutter.id).present, false);
assert.strictEqual(reg.getState(shutter.id).available, false);
assert.strictEqual(reg.snapshot().length, 16, 'never deleted');

// reappears
reg.sync('hm', extractEntities(systemState()), { full: true });
assert.strictEqual(reg.get(shutter.id).present, true);
assert.strictEqual(reg.getState(shutter.id).available, true);

// same ids after reload
const ids = (r) => r.list().map((e) => `${e.deviceId}|${e.field}|${e.id}`).sort();
const reg2 = new Registry({ db: openDb(file), bus: new EventEmitter() });
assert.deepStrictEqual(ids(reg2), ids(reg));
assert.strictEqual(reg2.get(shutter.id).present, true);

db.close();
fs.rmSync(dir, { recursive: true, force: true });
console.log('registry-test: ok');
