'use strict';
const assert = require('node:assert');
const { buildRequest, sendHm } = require('../lib/connectors/homematic/commands');

const ent = (capability, deviceId) => ({ capability, deviceId, channelIndex: '1' });
const P = '/hmip/device/control/';
assert.deepStrictEqual(buildRequest(ent('switch', 'LAMP'), { value: true }),
  { path: `${P}setSwitchState`, body: { deviceId: 'LAMP', channelIndex: 1, on: true } });
assert.deepStrictEqual(buildRequest(ent('dimmer', 'DIMMER'), { value: 0.8 }),
  { path: `${P}setDimLevel`, body: { deviceId: 'DIMMER', channelIndex: 1, dimLevel: 0.8 } });
assert.deepStrictEqual(buildRequest(ent('colour', 'HUE'), { value: 0.3 }),
  { path: `${P}setDimLevel`, body: { deviceId: 'HUE', channelIndex: 1, dimLevel: 0.3 } });
assert.deepStrictEqual(buildRequest(ent('shutter', 'SHUTTER'), { value: 1 }),
  { path: `${P}setShutterLevel`, body: { deviceId: 'SHUTTER', channelIndex: 1, shutterLevel: 1 } });
assert.deepStrictEqual(buildRequest(ent('shutter', 'SHUTTER'), { tilt: 0.5 }, { value: 0.25 }),
  { path: `${P}setSlatsLevel`, body: { deviceId: 'SHUTTER', channelIndex: 1, shutterLevel: 0.25, slatsLevel: 0.5 } });
assert.deepStrictEqual(buildRequest(ent('lock', 'LOCK'), { value: 'LOCKED' }),
  { path: `${P}setLockState`, body: { deviceId: 'LOCK', channelIndex: 1, targetLockState: 'LOCKED', authorizationPin: '' } });
assert.strictEqual(buildRequest(ent('lock', 'LOCK'), { value: 'UNLOCKED' }, null, { lockPin: '1234' }).body.authorizationPin, '1234');
assert.deepStrictEqual(buildRequest(ent('lock', 'LOCK'), { value: 'OPEN' }, null, { lockPin: '1234' }),
  { path: `${P}setLockState`, body: { deviceId: 'LOCK', channelIndex: 1, targetLockState: 'OPEN', authorizationPin: '1234' } });
assert.deepStrictEqual(buildRequest(ent('setpoint', 'H1'), { value: 21.5 }),
  { path: '/hmip/group/heating/setSetPointTemperature', body: { groupId: 'H1', setPointTemperature: 21.5 } });
assert.deepStrictEqual(buildRequest(ent('colour', 'HUE'), { value: 0.5, hue: 120, saturationLevel: 0.4 }),
  { path: `${P}setHueSaturationDimLevel`, body: { deviceId: 'HUE', channelIndex: 1, hue: 120, saturationLevel: 0.4, dimLevel: 0.5 } });
assert.deepStrictEqual(buildRequest(ent('colour', 'HUE'), { value: 0.5, colorTemperature: 2700 }),
  { path: `${P}setColorTemperatureDimLevel`, body: { deviceId: 'HUE', channelIndex: 1, colorTemperature: 2700, dimLevel: 0.5 } });
assert.throws(() => buildRequest(ent('thermostatSetpoint', 'THERMO'), { value: 20 }), /not controllable/);

(async () => {
  await assert.rejects(sendHm(null, ent('switch', 'LAMP'), { value: true }), /not connected/);
  await assert.rejects(sendHm({ connected: false }, ent('switch', 'LAMP'), { value: true }), /not connected/);
  const calls = [];
  const r = await sendHm({ connected: true, systemRequest: async (p, b) => calls.push([p, b]) }, ent('switch', 'LAMP'), { value: false });
  assert.deepStrictEqual(r, { path: `${P}setSwitchState` });
  assert.strictEqual(calls.length, 1);
  console.log('commands-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
