'use strict';

// Pure request building for controllable entities; sendHm is the only I/O.

function buildRequest(entity, { value, tilt, hue, saturationLevel, colorTemperature }, state, { lockPin = '' } = {}) {
  const base = { deviceId: entity.deviceId, channelIndex: Number(entity.channelIndex) };
  switch (entity.capability) {
    case 'switch':
      return { path: '/hmip/device/control/setSwitchState', body: { ...base, on: value } };
    case 'colour':
      if (hue !== undefined) return { path: '/hmip/device/control/setHueSaturationDimLevel', body: { ...base, hue, saturationLevel, dimLevel: value } };
      if (colorTemperature !== undefined) return { path: '/hmip/device/control/setColorTemperatureDimLevel', body: { ...base, colorTemperature, dimLevel: value } };
      return { path: '/hmip/device/control/setDimLevel', body: { ...base, dimLevel: value } };
    case 'dimmer':
      return { path: '/hmip/device/control/setDimLevel', body: { ...base, dimLevel: value } };
    case 'shutter':
      if (tilt == null) return { path: '/hmip/device/control/setShutterLevel', body: { ...base, shutterLevel: value } };
      // setSlatsLevel needs BOTH values at once (Connect-API doc 6.8.1.28)
      return {
        path: '/hmip/device/control/setSlatsLevel',
        body: { ...base, shutterLevel: value ?? (state && state.value), slatsLevel: tilt },
      };
    case 'lock':
      // authorizationPin must be present even when empty: the HCU answers 400 otherwise
      return { path: '/hmip/device/control/setLockState', body: { ...base, targetLockState: value, authorizationPin: lockPin || '' } };
    case 'setpoint':
      return { path: '/hmip/group/heating/setSetPointTemperature', body: { groupId: entity.deviceId, setPointTemperature: value } };
    default:
      throw new Error(`capability ${entity.capability} not controllable yet`);
  }
}

async function sendHm(connector, entity, target, state, opts) {
  if (!connector || !connector.connected) throw new Error('HCU not connected');
  const { path, body } = buildRequest(entity, target, state, opts);
  await connector.systemRequest(path, body); // rejects on code >= 300
  return { path };
}

module.exports = { buildRequest, sendHm };
