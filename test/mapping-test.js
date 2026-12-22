'use strict';
const assert = require('node:assert');
const { extractEntities } = require('../lib/connectors/homematic/mapping');
const { systemState } = require('./fixtures/system-state');

const items = extractEntities(systemState());
assert.strictEqual(items.length, 16);
const find = (deviceId, field) => items.find((i) => i.deviceId === deviceId && (!field || i.field === field));

assert.strictEqual(find('DIMMER').capability, 'dimmer');
assert.strictEqual(find('HUE').capability, 'colour');
assert.strictEqual(find('LAMP').capability, 'switch');
assert.strictEqual(find('LOCK').capability, 'lock');
assert.strictEqual(find('SHUTTER').attrs.tilt, 0.1);

const temp = find('THERMO', 'actualTemperature');
assert.strictEqual(find('THERMO', 'setPointTemperature').capability, 'thermostatSetpoint');
const hs = find('H1');
assert.deepStrictEqual([hs.capability, hs.room, hs.roomId, hs.value, hs.attrs.maxTemperature], ['setpoint', 'Bad', 'R2', 21, 30]);
const off = systemState();
Object.assign(off.devices.HUE.functionalChannels[1], { hue: null, saturationLevel: null });
assert.strictEqual(extractEntities(off).find((i) => i.deviceId === 'HUE').capability, 'colour');
assert.strictEqual(temp.capability, 'temperature');
assert.strictEqual(temp.unit, '°C');
assert.strictEqual(temp.room, 'Bad');
assert.strictEqual(temp.roomId, 'R2');
const bat = find('THERMO', 'lowBat');
assert.strictEqual(bat.capability, 'battery');
assert.strictEqual(bat.channelIndex, 0);
assert.strictEqual(bat.room, 'Bad');

assert.strictEqual(find('CONTACT').room, 'No room');
assert.strictEqual(find('CONTACT').roomId, null);
assert.strictEqual(find('OFFLINE').available, false);
assert.strictEqual(find('LAMP').available, true);
assert.strictEqual(find('PSM', 'currentPowerConsumption').unit, 'W');

// lowBat:null is skipped, not turned into an entity
const s = systemState();
s.devices.THERMO.functionalChannels[0].lowBat = null;
assert.strictEqual(extractEntities(s).length, 15);

// new sensors and the keypress entity; counts above are unaffected
const n = systemState();
n.devices.MOTION = { id: 'MOTION', label: 'Melder', modelType: 'HmIP-SMI', functionalChannels: {
  0: { index: 0, deviceId: 'MOTION', groups: [], unreach: false },
  1: { index: 1, deviceId: 'MOTION', groups: [], motionDetected: true, illumination: 12.5 } } };
n.devices.REMOTE = { id: 'REMOTE', label: 'Taster', modelType: 'HmIP-WRC2', functionalChannels: {
  0: { index: 0, deviceId: 'REMOTE', groups: [], unreach: false },
  1: { index: 1, deviceId: 'REMOTE', groups: [], functionalChannelType: 'SINGLE_KEY_CHANNEL', supportedOptionalFeatures: { IOptionalFeatureLongPressSupported: true } },
  2: { index: 2, deviceId: 'REMOTE', groups: [], functionalChannelType: 'SINGLE_KEY_CHANNEL' } } };
const ext = extractEntities(n);
assert.strictEqual(ext.length, 16 + 2 + 2);
const mot = ext.find((i) => i.field === 'motionDetected');
assert.strictEqual(mot.capability, 'motion');
assert.strictEqual(mot.value, true);
const ill = ext.find((i) => i.field === 'illumination');
assert.deepStrictEqual([ill.capability, ill.unit], ['illumination', 'lx']);
const keys = ext.filter((i) => i.field === 'keypress');
assert.strictEqual(keys.length, 2);
assert.strictEqual(keys[0].capability, 'button');
assert.strictEqual(keys[0].value, null);
assert.deepStrictEqual(keys.map((k) => k.attrs.longPress), [true, false]);

assert.ok(!extractEntities(systemState()).some((e) => e.deviceId === 'PLUGIN'), 'PLUGIN_EXTERNAL skipped by default');
assert.ok(extractEntities(systemState(), { ignorePluginDevices: false }).some((e) => e.deviceId === 'PLUGIN' && e.capability === 'dimmer'));
assert.deepStrictEqual(extractEntities({}), []);
assert.deepStrictEqual(extractEntities(null), []);
// HmIP-STE2: T1, T2 and the difference, only on its channel type
const ste = (type, two = 38.1, unreach = false) => {
  const st = systemState();
  st.devices.STE = { id: 'STE', label: 'Heizung', modelType: 'HmIP-STE2-PCB', functionalChannels: {
    0: { index: 0, deviceId: 'STE', groups: [], unreach },
    1: { index: 1, deviceId: 'STE', groups: [], functionalChannelType: type, label: 'Heizung', temperatureExternalOne: 45.2, temperatureExternalTwo: two, temperatureExternalDelta: 7.1 } } };
  return extractEntities(st).filter((i) => i.deviceId === 'STE');
};
const DELTA = 'TEMPERATURE_SENSOR_2_EXTERNAL_DELTA_CHANNEL';
const row = (i) => [i.field, i.capability, i.unit, i.name, i.value, i.available];
assert.deepStrictEqual(ste(DELTA).map(row), [
  ['temperatureExternalOne', 'temperature', '°C', 'Heizung · T1', 45.2, true],
  ['temperatureExternalTwo', 'temperature', '°C', 'Heizung · T2', 38.1, true],
  ['temperatureExternalDelta', 'measurement', 'K', 'Heizung · ΔT', 7.1, true]]);
assert.deepStrictEqual(row(ste(DELTA, null)[1]), ['temperatureExternalTwo', 'temperature', '°C', 'Heizung · T2', null, false]);
assert.deepStrictEqual(ste(DELTA, 38.1, true).map((i) => i.available), [false, false, false]);
assert.deepStrictEqual(ste('CLIMATE_SENSOR_CHANNEL'), []);
console.log('mapping-test: ok');
