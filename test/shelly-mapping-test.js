'use strict';
const assert = require('node:assert');
const { itemsFor, extraItems, detect, commandFor } = require('../lib/connectors/shelly/mapping');
const { itemsFor: reexport } = require('../lib/connectors/shelly/ShellyConnector');

assert.strictEqual(reexport, itemsFor);
const dev = (kind, channels = 1) => ({ id: 'd', name: 'X', kind, channels, room: 'R' });
const by = (items, f, c = 0) => items.find((i) => i.field === f && i.channelIndex === c);
const CAPS = new Set(['switch', 'power', 'energy', 'shutter']);

// existing kinds unchanged
let it = itemsFor(dev('switch', 2), [{ output: true, apower: 5, aenergy: { total: 2000 } }, { output: false }]);
assert.deepStrictEqual(it.map((i) => `${i.channelIndex}|${i.field}`), ['0|output', '0|power', '0|energy', '1|output']);
assert.strictEqual(by(it, 'energy').value, 2);
assert.strictEqual(by(it, 'output', 1).name, 'X 2');
it = itemsFor(dev('em3'), { aggregate: { powerW: 1, energyOutKWh: 2, energyInKWh: 3 } });
assert.strictEqual(by(it, 'energyImport').value, 2);
assert.strictEqual(by(it, 'energyExport').value, 3);
assert.strictEqual(itemsFor(dev('em3gen1'), { aggregate: { powerW: 1, energyOutKWh: 2, energyInKWh: 3 } }).length, 3);

// em3 phases L1-L3: extra read-only items on channels 1-3, sums on channel 0 unchanged
const ph3 = { aggregate: { powerW: 1, energyOutKWh: 2, energyInKWh: 3 }, phases: [{ powerW: 10, energyOutKWh: 4, energyInKWh: 5 }, { powerW: null, energyOutKWh: null, energyInKWh: null }, { powerW: 30, energyOutKWh: 6, energyInKWh: 7 }] };
it = itemsFor(dev('em3'), ph3);
assert.strictEqual(it.length, 12);
assert.strictEqual(by(it, 'power', 1).value, 10);
assert.strictEqual(by(it, 'energyImport', 1).value, 4);
assert.strictEqual(by(it, 'power', 2).available, false);
assert.strictEqual(by(it, 'power', 2).value, null);
assert.strictEqual(by(it, 'power').value, 1);
assert.strictEqual(by(it, 'energyImport').value, 2);
assert.ok(by(it, 'power', 1).name.endsWith(' L1'));
assert.ok(it.filter((i) => i.channelIndex > 0).every((i) => i.capability === 'power' || i.capability === 'energy'));
assert.strictEqual(itemsFor(dev('em3gen1'), ph3).length, 12);
assert.throws(() => commandFor(dev('em3'), by(it, 'power', 1), { value: true }), /not controllable/);

// Gen1 relay (2.5 relay mode, two channels; Plug S / Shelly 1PM one)
const relay25 = { relays: [{ ison: true }, { ison: false }], meters: [{ power: 10, total: 120000, is_valid: true }, { power: 0, total: 60000 }], rollers: [] };
it = itemsFor(dev('switchgen1', 2), relay25);
assert.strictEqual(by(it, 'output').value, true);
assert.strictEqual(by(it, 'output').capability, 'switch');
assert.strictEqual(by(it, 'energy').value, 2);
assert.strictEqual(by(it, 'power', 0).value, 10);
// Shelly 1 without meters, and a meter flagged invalid / SHSW-1 hint
assert.strictEqual(itemsFor(dev('switchgen1'), { relays: [{ ison: false }] }).length, 1);
assert.strictEqual(itemsFor(dev('switchgen1'), { relays: [{ ison: false }], meters: [{ power: 0, total: 0, is_valid: false }] }).length, 1);
assert.strictEqual(itemsFor(dev('switchgen1'), { model: 'SHSW-1', relays: [{ ison: false }], meters: [{ power: 0, total: 0 }] }).length, 1);
assert.throws(() => itemsFor(dev('switchgen1'), { relays: [{ ison: true }], rollers: [{ state: 'stop' }] }), /not in relay mode/);

// Gen1 roller: Shelly 100 = open -> project 0 = open
const roller = (o) => ({ relays: [{}, {}], rollers: [{ state: 'stop', power: 3, current_pos: 100, positioning: true, ...o }] });
const lvl = (o) => by(itemsFor(dev('rollergen1'), roller(o)), 'shutterLevel');
assert.strictEqual(lvl({ current_pos: 100 }).value, 0);
assert.strictEqual(lvl({ current_pos: 0 }).value, 1);
assert.strictEqual(lvl({ current_pos: 30 }).value, 0.7);
assert.strictEqual(lvl({}).capability, 'shutter');
assert.deepStrictEqual(lvl({}).attrs, {});
assert.strictEqual(lvl({ positioning: false }).available, false);
it = itemsFor(dev('rollergen1'), roller({ positioning: false }));
assert.strictEqual(by(it, 'power').value, 3);
assert.notStrictEqual(by(it, 'power').available, false, 'power stays available');
assert.throws(() => itemsFor(dev('rollergen1'), relay25.relays && { relays: [{}, {}], rollers: [] }), /not in roller mode/);
assert.throws(() => itemsFor(dev('rollergen1'), { relays: [{}] }), /not in roller mode/);

// Gen2 cover
const cv = [{ current_pos: 40, pos_control: true, apower: 7, aenergy: { total: 3000 } }, { current_pos: null, pos_control: true }, { pos_control: false, current_pos: 50 }];
it = itemsFor(dev('cover', 3), cv);
assert.strictEqual(by(it, 'shutterLevel', 0).value, 0.6);
assert.strictEqual(by(it, 'shutterLevel', 0).available, true);
assert.strictEqual(by(it, 'energy', 0).value, 3);
assert.strictEqual(by(it, 'shutterLevel', 1).available, false);
assert.strictEqual(by(it, 'shutterLevel', 2).available, false);

// capabilities never beyond the four
for (const i of [...itemsFor(dev('cover', 3), cv), ...itemsFor(dev('rollergen1'), roller({})), ...itemsFor(dev('switchgen1', 2), relay25)]) assert.ok(CAPS.has(i.capability), i.capability);

// detect
const g1 = (type, settings) => detect({ type, mac: 'AA', auth: false }, { settings });
let d = g1('SHSW-25', { mode: 'relay', relays: [{}, {}] });
assert.deepStrictEqual([d.gen, d.kind, d.channels, d.mode, d.supported], [1, 'switchgen1', 2, 'relay', true]);
d = g1('SHSW-25', { mode: 'roller', relays: [{}, {}], rollers: [{}] });
assert.deepStrictEqual([d.kind, d.channels, d.mode], ['rollergen1', 1, 'roller']);
for (const t of ['SHSW-1', 'SHSW-PM', 'SHPLG-S']) assert.strictEqual(g1(t, { relays: [{}] }).kind, 'switchgen1');
assert.strictEqual(g1('SHEM-3', { mode: 'em' }).kind, 'em3gen1');
for (const t of ['SHDM-2', 'SHIX3-1', 'SHEM']) assert.strictEqual(g1(t, { relays: [{}] }).supported, false);
const g2 = (model, keys) => detect({ gen: 2, model }, { status: Object.fromEntries(keys.map((k) => [k, {}])) });
d = g2('SNSW-102P16EU', ['cover:0', 'sys']);
assert.deepStrictEqual([d.kind, d.channels, d.mode], ['cover', 1, 'cover']);
d = g2('SNSW-102P16EU', ['switch:0', 'switch:1']);
assert.deepStrictEqual([d.kind, d.channels], ['switch', 2]);
d = g2('SPSW-003XE16EU', ['switch:0', 'switch:1', 'switch:2']);
assert.deepStrictEqual([d.kind, d.channels], ['switch', 3]);
assert.strictEqual(g2('SPEM-003CEBEU', ['em:0', 'emdata:0']).kind, 'em3');
assert.strictEqual(g2('SNDM-0013US', ['light:0']).supported, false);

// garbage never throws
for (const bad of [null, undefined, 5, 'x', [], { gen: 'two' }, { type: 5 }, { gen: 2, model: {} }]) {
  for (const ex of [null, 5, { settings: 'x', status: [] }, {}]) {
    const r = detect(bad, ex);
    assert.strictEqual(r.supported, false);
  }
}
assert.doesNotThrow(() => itemsFor(dev('cover', 2), null));
assert.throws(() => itemsFor(dev('rollergen1'), null), /roller mode/);

// whitelisted output only: SSID / login / mqtt never copied
const secret = detect({ type: 'SHSW-25', mac: 'AA' }, { settings: { mode: 'relay', relays: [{}], wifi_sta: { ssid: 'HomeNet-SSID' }, login: { username: 'bob-login' }, mqtt: { user: 'mq-user' }, name: 'Kitchen-name' } });
assert.ok(!/HomeNet-SSID|bob-login|mq-user|Kitchen-name/.test(JSON.stringify(secret)));
assert.deepStrictEqual(Object.keys(secret).sort(), ['channels', 'gen', 'kind', 'mode', 'model', 'note', 'supported']);
// ---- input devices, add-on sensors, inputs ----
const i4 = g2('SNSN-0024X', ['input:0', 'input:1', 'input:2', 'input:3', 'sys']);
assert.deepStrictEqual([i4.kind, i4.channels, i4.mode], ['input', 4, 'input']);
assert.strictEqual(g2('SNSW-001X16EU', ['switch:0', 'input:0']).kind, 'switch', 'a switch with an input stays a switch');
assert.deepStrictEqual(itemsFor(dev('input', 4), [{}, {}]), []);
const entry = { auth: true, temps: [100, 101, 99], inputs: [{ id: 0, type: 'button' }, { id: 1, type: 'switch' }, { id: 2, type: 'other' }] };
let ex = extraItems(dev('switch'), entry, { temps: { 100: { tC: 21.5 }, 101: { tC: null, errors: ['read'] } }, inputs: { 1: { state: true } } });
assert.deepStrictEqual(ex.map((i) => [i.channelIndex, i.field, i.capability, i.value, i.available]),
  [[0, 'temperature', 'temperature', 21.5, true], [1, 'temperature', 'temperature', null, false], [0, 'keypress', 'button', null, undefined], [1, 'input', 'signal', true, true]]);
assert.strictEqual(ex[0].unit, '°C');
assert.ok(!extraItems(dev('switch'), { ...entry, auth: false }, {}).some((i) => i.capability === 'button'), 'no device password, no button entity');
assert.strictEqual(extraItems(dev('switch'), entry, {}).find((i) => i.capability === 'signal').available, false);
for (const k of ['cover', 'em3', 'switchgen1']) assert.deepStrictEqual(extraItems(dev(k), entry, {}), []);
assert.deepStrictEqual(extraItems(dev('switch'), undefined, {}), []);
console.log('shelly-mapping-test: ok');
