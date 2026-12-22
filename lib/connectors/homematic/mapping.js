'use strict';

// Pure: HCU systemState in, flat entity items out. No I/O, no registry.

const NO_ROOM = { roomId: null, room: 'No room' };

const SENSORS = [
  ['actualTemperature', 'temperature', '°C'],
  ['humidity', 'humidity', '%'],
  ['setPointTemperature', 'thermostatSetpoint', '°C'],
  ['currentPowerConsumption', 'power', 'W'],
  ['energyCounter', 'energy', 'kWh'],
  ['windowState', 'contact', ''],
  ['illumination', 'illumination', 'lx'],
  ['currentIllumination', 'illumination', 'lx'],
  ['motionDetected', 'motion', ''],
  ['presenceDetected', 'presence', ''],
  ['moistureDetected', 'moisture', ''],
  ['waterlevelDetected', 'water', ''],
  ['raining', 'rain', ''],
  ['windSpeed', 'wind', 'km/h'],
  ['valvePosition', 'valve', ''],
  ['doorState', 'door', ''],
];

// HmIP-STE2: two external probes and their difference. Field names not checked against a real HCU.
const EXT_DELTA = [['temperatureExternalOne','temperature','°C','T1'],['temperatureExternalTwo','temperature','°C','T2'],['temperatureExternalDelta','measurement','K','ΔT']];

const GROUP_READINGS = [['actualTemperature', 'temperature', '°C'], ['valvePosition', 'valve', '']];

// true for one of those readings of a heating group. Decided from ids (the group's setpoint is its sibling on channel 0), so it holds after a restart too.
function isGroupReading(e, registry) {
  return Boolean(e) && e.connector === 'hm' && e.channelIndex === 0 && GROUP_READINGS.some(([field]) => field === e.field) && Boolean(registry.idFor('hm', e.deviceId, 0, 'setPointTemperature'));
}

function isScalar(v) {
  return typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string';
}

// Room of one channel: its own META group, or the META group a HEATING (etc.)
// group points to via metaGroupId. Null when it has none.
function roomOf(state, channel) {
  for (const id of channel.groups || []) {
    const g = state.groups && state.groups[id];
    if (g && g.type === 'META') return { roomId: g.id || id, room: g.label || 'No room' };
    if (g && g.metaGroupId) {
      const meta = state.groups[g.metaGroupId];
      if (meta) return { roomId: meta.id || g.metaGroupId, room: meta.label || 'No room' };
    }
  }
  return null;
}

function channelName(device, channel) {
  const dev = device.label || device.modelType || device.id;
  const ch = channel.label && channel.label !== dev ? channel.label : '';
  return ch ? `${dev} · ${ch}` : dev;
}

function actuator(ch) {
  if (isScalar(ch.shutterLevel)) {
    const attrs = isScalar(ch.slatsLevel) ? { tilt: ch.slatsLevel } : {};
    return { field: 'shutterLevel', capability: 'shutter', value: ch.shutterLevel, attrs };
  }
  if (isScalar(ch.dimLevel)) {
    // HCU reports hue:null while a light is off, so test for presence, not null
    if (ch.hue !== undefined || ch.colorTemperature !== undefined) {
      const attrs = {};
      for (const k of ['hue', 'saturationLevel', 'colorTemperature', 'minimalColorTemperature', 'maximumColorTemperature', 'on']) if (isScalar(ch[k])) attrs[k] = ch[k];
      return { field: 'dimLevel', capability: 'colour', value: ch.dimLevel, attrs };
    }
    return { field: 'dimLevel', capability: 'dimmer', value: ch.dimLevel, attrs: {} };
  }
  if (isScalar(ch.on)) return { field: 'on', capability: 'switch', value: ch.on, attrs: {} };
  if (isScalar(ch.lockState)) return { field: 'lockState', capability: 'lock', value: ch.lockState, attrs: {} };
  return null;
}

// ignorePluginDevices (default true): skip virtual devices other Connect-API plugins publish.
// While a HCU publish main switch is on (hcu.publish), index.js forces ignorePluginDevices via hcuPublisher.active():
// our own virtual devices cannot be told from foreign ones in the system state (unverified on a real HCU).
//
// deviceIds (optional array): delta pass. Only those devices are extracted (same relative order as the
// full pass) and the group-derived entities are skipped; a caller passes it only when nothing but
// those devices changed (a group or home change needs the full pass: rooms and heating entities derive from it).
function extractEntities(state, { ignorePluginDevices = true, deviceIds = null } = {}) {
  const out = [];
  if (!state || !state.devices) return out;
  const only = deviceIds ? new Set(deviceIds) : null;
  for (const device of Object.values(state.devices)) {
    if (only && !only.has(device.id)) continue;
    if (ignorePluginDevices && device.type === 'PLUGIN_EXTERNAL') continue;
    const channels = Object.values(device.functionalChannels || {})
      .sort((a, b) => Number(a.index) - Number(b.index));
    // Device room: first room found by channel index (e.g. battery on ch0 has no groups).
    let deviceRoom = null;
    for (const ch of channels) { deviceRoom = roomOf(state, ch); if (deviceRoom) break; }
    const model = typeof device.modelType === 'string' ? device.modelType.slice(0, 40) : '';
    const unreach = channels.some((ch) => Number(ch.index) === 0 && ch.unreach === true);
    // the HCU's own record of when the device last reported; a state refresh repeats cached values, so the sync time would prove nothing
    const heardAt = typeof device.lastStatusUpdate === 'number' && device.lastStatusUpdate > 0 ? device.lastStatusUpdate : null;

    for (const ch of channels) {
      const channelIndex = Number(ch.index);
      const { roomId, room } = roomOf(state, ch) || deviceRoom || NO_ROOM;
      const name = channelName(device, ch);
      const add = (field, capability, unit, value, attrs = {}) =>
        out.push({ deviceId: device.id, channelIndex, field, capability, name, model, roomId, room, unit, value, attrs, available: !unreach, heardAt });

      const act = actuator(ch);
      if (act) add(act.field, act.capability, '', act.value, act.attrs);
      for (const [field, capability, unit] of SENSORS) {
        if (isScalar(ch[field])) add(field, capability, unit, ch[field]);
      }
      if (ch.functionalChannelType === 'TEMPERATURE_SENSOR_2_EXTERNAL_DELTA_CHANNEL') {
        // a missing probe keeps its entity, only unavailable
        for (const [field, capability, unit, tag] of EXT_DELTA) {
          const value = Number.isFinite(ch[field]) ? ch[field] : null;
          out.push({ deviceId: device.id, channelIndex, field, capability, name: `${name} · ${tag}`, model, roomId, room, unit, value, attrs: {}, available: !unreach && value !== null, heardAt });
        }
      }
      if (ch.functionalChannelType === 'SINGLE_KEY_CHANNEL') {
        const f = ch.supportedOptionalFeatures;
        add('keypress', 'button', '', null, { longPress: Boolean(f && f.IOptionalFeatureLongPressSupported) });
      }
      if (channelIndex === 0 && typeof ch.lowBat === 'boolean') add('lowBat', 'battery', '', ch.lowBat);
    }
  }
  for (const g of only ? [] : Object.values(state.groups || {})) {
    if (g.type !== 'HEATING' || !isScalar(g.setPointTemperature)) continue;
    const meta = g.metaGroupId && state.groups[g.metaGroupId];
    const { roomId, room } = meta ? { roomId: meta.id || g.metaGroupId, room: meta.label || 'No room' } : NO_ROOM;
    const attrs = {};
    for (const k of ['minTemperature', 'maxTemperature', 'controlMode', 'actualTemperature', 'humidity', 'valvePosition', 'windowState']) if (isScalar(g[k])) attrs[k] = g[k];
    const add = (field, capability, unit, value, extra = {}) => out.push({ deviceId: g.id, channelIndex: 0, field, capability, name: g.label || g.id, model: 'HEATING', roomId, room, unit, value, attrs: extra, available: true, heardAt: null });
    add('setPointTemperature', 'setpoint', '°C', g.setPointTemperature, attrs);
    // read-only readings of the room, so that they can be recorded (the recorder stores values, not attributes)
    for (const [field, capability, unit] of GROUP_READINGS) if (typeof g[field] === 'number') add(field, capability, unit, g[field]);
  }
  return out;
}

module.exports = { extractEntities, isGroupReading };
