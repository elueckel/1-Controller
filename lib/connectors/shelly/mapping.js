'use strict';

// Pure Shelly mapping: device row + one reading -> entity items, and model detection.
// No I/O. Output capabilities are only switch, power, energy, shutter (never lock).

const num = (v) => typeof v === 'number' && Number.isFinite(v);
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
// Project convention 0 = open .. 1 = closed (as hm shutterLevel); Shelly reports 100 = open.
const level = (pos) => Math.round((1 - Math.min(100, Math.max(0, pos)) / 100) * 1e6) / 1e6;

function modeError() { return new Error('device not in roller mode'); }

// switch: reading = [Switch.GetStatus per channel]; switchgen1: reading = Gen1 /status;
// rollergen1: Gen1 /status in roller mode; cover: [Cover.GetStatus per channel]; em3*: {aggregate}
function itemsFor(device, reading) {
  const room = device.room || 'No room';
  const base = { deviceId: device.id, roomId: null, room };
  const out = [];
  if (device.kind === 'switch') {
    reading.forEach((st, c) => {
      const name = device.channels > 1 ? `${device.name} ${c + 1}` : device.name;
      out.push({ ...base, channelIndex: c, field: 'output', capability: 'switch', name, value: !!st.output });
      if (typeof st.apower === 'number') out.push({ ...base, channelIndex: c, field: 'power', capability: 'power', name: `${name} power`, unit: 'W', value: st.apower });
      if (st.aenergy && typeof st.aenergy.total === 'number') out.push({ ...base, channelIndex: c, field: 'energy', capability: 'energy', name: `${name} energy`, unit: 'kWh', value: st.aenergy.total / 1000 });
    });
  } else if (device.kind === 'switchgen1') {
    const st = obj(reading);
    if (!Array.isArray(st.relays) || !st.relays.length) throw new Error('device not in relay mode');
    if (Array.isArray(st.rollers) && st.rollers.length) throw new Error('device not in relay mode');
    const meters = Array.isArray(st.meters) && st.model !== 'SHSW-1' ? st.meters : []; // ponytail: SHSW-1 fake meter only caught if the caller passes model
    st.relays.slice(0, device.channels || 1).forEach((rl, c) => {
      const name = device.channels > 1 ? `${device.name} ${c + 1}` : device.name;
      out.push({ ...base, channelIndex: c, field: 'output', capability: 'switch', name, value: !!obj(rl).ison });
      const m = obj(meters[c]);
      if (m.is_valid === false) return;
      if (num(m.power)) out.push({ ...base, channelIndex: c, field: 'power', capability: 'power', name: `${name} power`, unit: 'W', value: m.power });
      if (num(m.total)) out.push({ ...base, channelIndex: c, field: 'energy', capability: 'energy', name: `${name} energy`, unit: 'kWh', value: m.total / 60000 });
    });
  } else if (device.kind === 'rollergen1') {
    const st = obj(reading);
    const r = Array.isArray(st.rollers) ? obj(st.rollers[0]) : {};
    if (!Array.isArray(st.rollers) || !st.rollers.length) throw modeError();
    const ok = r.positioning === true && num(r.current_pos);
    out.push({ ...base, channelIndex: 0, field: 'shutterLevel', capability: 'shutter', name: device.name, value: ok ? level(r.current_pos) : null, attrs: {}, available: ok });
    if (num(r.power)) out.push({ ...base, channelIndex: 0, field: 'power', capability: 'power', name: `${device.name} power`, unit: 'W', value: r.power });
  } else if (device.kind === 'cover') {
    (Array.isArray(reading) ? reading : []).forEach((st0, c) => {
      const st = obj(st0);
      const name = device.channels > 1 ? `${device.name} ${c + 1}` : device.name;
      const ok = st.pos_control !== false && num(st.current_pos);
      out.push({ ...base, channelIndex: c, field: 'shutterLevel', capability: 'shutter', name, value: ok ? level(st.current_pos) : null, attrs: {}, available: ok });
      if (num(st.apower)) out.push({ ...base, channelIndex: c, field: 'power', capability: 'power', name: `${name} power`, unit: 'W', value: st.apower });
      if (st.aenergy && num(st.aenergy.total)) out.push({ ...base, channelIndex: c, field: 'energy', capability: 'energy', name: `${name} energy`, unit: 'kWh', value: st.aenergy.total / 1000 });
    });
  } else {
    const a = reading.aggregate;
    // import/export swap is intentional: follows the HmIP grid-connection semantics of the client
    out.push({ ...base, channelIndex: 0, field: 'power', capability: 'power', name: `${device.name} power`, unit: 'W', value: a.powerW });
    out.push({ ...base, channelIndex: 0, field: 'energyImport', capability: 'energy', name: `${device.name} energy import`, unit: 'kWh', value: a.energyOutKWh });
    out.push({ ...base, channelIndex: 0, field: 'energyExport', capability: 'energy', name: `${device.name} energy export`, unit: 'kWh', value: a.energyInKWh });
  }
  return out;
}

// Uncalibrated shutter present in a reading (for the health message).
function uncalibrated(device, reading) {
  try { return itemsFor(device, reading).some((i) => i.capability === 'shutter' && i.available === false); } catch { return false; }
}

// info = GET /shelly; extra = { settings } (Gen1 GET /settings) or { status } (Gen2 Shelly.GetStatus).
// Returns whitelisted fields only (settings hold SSID / login / MQTT user: never copied).
function detect(info, extra) {
  const res = { gen: null, model: '', mode: '', kind: null, channels: 0, supported: false, note: '' };
  try {
    const i = obj(info);
    const x = obj(extra);
    if (num(i.gen) && i.gen >= 2) {
      res.gen = i.gen;
      res.model = String(i.model || i.app || '').slice(0, 40);
      const keys = Object.keys(obj(x.status));
      const count = (p) => keys.filter((k) => new RegExp(`^${p}:\\d+$`).test(k)).length;
      if (count('cover')) Object.assign(res, { mode: 'cover', kind: 'cover', channels: count('cover') });
      else if (count('switch')) Object.assign(res, { mode: 'switch', kind: 'switch', channels: count('switch') });
      else if (keys.includes('em:0')) Object.assign(res, { mode: 'em', kind: 'em3', channels: 1 });
    } else if (typeof i.type === 'string') {
      res.gen = 1;
      res.model = i.type.slice(0, 40);
      const s = obj(x.settings);
      const mode = typeof s.mode === 'string' ? s.mode : '';
      if (/^SHEM-3/.test(res.model)) Object.assign(res, { mode: 'em', kind: 'em3gen1', channels: 1 });
      else if (/^(SHSW|SHPLG|SHUNI)/.test(res.model)) {
        if (mode === 'roller') Object.assign(res, { mode: 'roller', kind: 'rollergen1', channels: 1 });
        else if (Array.isArray(s.relays) && s.relays.length) Object.assign(res, { mode: 'relay', kind: 'switchgen1', channels: Math.min(4, s.relays.length) });
      }
    }
    res.supported = !!res.kind;
    if (!res.supported) res.note = res.gen ? 'unsupported device' : 'unrecognised answer';
  } catch { res.note = 'unrecognised answer'; }
  return res;
}

// True while a shutter reports that it is moving (Gen1 roller state open/close, Gen2 cover opening/closing): drives the follow-up poll.
function isMoving(device, reading) {
  try {
    if (device.kind === 'rollergen1') return (Array.isArray(obj(reading).rollers) ? reading.rollers : []).some((r) => /^(open|close)$/.test(obj(r).state));
    if (device.kind === 'cover') return (Array.isArray(reading) ? reading : []).some((c) => /^(opening|closing)$/.test(obj(c).state));
  } catch { /* unreadable: not moving */ }
  return false;
}

// Pure request builder (the module has its own copy, test/modules-shelly-test.js checks parity).
// -> { get: path } (Gen1) or { rpc, params } (Gen2), plus `path` for the command log. Writes exactly: switch on/off, shutter open / close / to position.
// Throws 'capability X not controllable' for anything else. URLs and params are built only from validated integers.
// Shutter value follows the project convention 0 = open .. 1 = closed; Shelly pos 100 = open.
function commandFor(device, entity, target) {
  const cap = entity && entity.capability;
  const ch = entity && entity.channelIndex;
  const { value, tilt } = target || {};
  const kind = device && device.kind;
  const no = () => new Error(`capability ${cap} not controllable`);
  if (!Number.isInteger(ch) || ch < 0 || ch > 3) throw new Error('bad channel');
  if (cap === 'switch') {
    if (!(kind === 'switch' || kind === 'switchgen1') || ch >= (device.channels || 1)) throw no();
    if (typeof value !== 'boolean') throw new Error('value must be true or false');
    return kind === 'switch' ? { rpc: 'Switch.Set', params: { id: ch, on: value }, path: 'Switch.Set' } : { get: `/relay/${ch}?turn=${value ? 'on' : 'off'}`, path: '/relay' };
  }
  if (cap === 'shutter') {
    if (!(kind === 'rollergen1' || kind === 'cover') || (kind === 'rollergen1' ? ch !== 0 : ch >= (device.channels || 1))) throw no();
    if (tilt !== undefined) throw new Error('tilt not supported');
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('value must be a number from 0 to 1');
    const pos = Math.round((1 - value) * 100);
    if (kind === 'rollergen1') return { get: value === 0 ? '/roller/0?go=open' : value === 1 ? '/roller/0?go=close' : `/roller/0?go=to_pos&roller_pos=${pos}`, path: '/roller' };
    if (value === 0) return { rpc: 'Cover.Open', params: { id: ch }, path: 'Cover.Open' };
    if (value === 1) return { rpc: 'Cover.Close', params: { id: ch }, path: 'Cover.Close' };
    return { rpc: 'Cover.GoToPosition', params: { id: ch, pos }, path: 'Cover.GoToPosition' };
  }
  throw no();
}

module.exports = { itemsFor, detect, uncalibrated, commandFor, isMoving };
