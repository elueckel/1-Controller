'use strict';

// Pure Hue CLIP v2 mapping: resources -> registry items, colour maths, event helpers.
// Nothing in this file talks to the bridge; lightBody() only builds the PUT body the connector sends.

// Button events the rules already know from the HCU (keypress rules then work with Hue buttons unchanged).
const BUTTON_EVENTS = {
  short_release: 'KEY_PRESS_SHORT',
  long_press: 'KEY_PRESS_LONG_START',
  repeat: 'KEY_PRESS_LONG',
  long_release: 'KEY_PRESS_LONG_STOP',
};

const NO_ROOM = 'No room';

// --- colour maths -----------------------------------------------------------------
// Hue's documented wide-gamut RGB <-> XYZ matrices. Gamut clipping is ignored on purpose (ponytail:
// the lamp clips itself); the round trip is exact enough for hue/saturation display (+-2 degrees, tested).

const gammaDecode = (c) => (c > 0.04045 ? ((c + 0.055) / 1.055) ** 2.4 : c / 12.92);
const gammaEncode = (c) => (c > 0.0031308 ? 1.055 * c ** (1 / 2.4) - 0.055 : 12.92 * c);

// hue 0..360, saturation 0..1 (brightness is the light's own dimming, so v = 1) -> {x, y}
function hueSatToXy(hue, sat) {
  const h = (((Number(hue) % 360) + 360) % 360) / 60;
  const s = Math.min(1, Math.max(0, Number(sat)));
  const c = s; // v = 1
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = 1 - c;
  const [r1, g1, b1] = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.min(5, Math.floor(h))];
  const r = gammaDecode(r1 + m);
  const g = gammaDecode(g1 + m);
  const b = gammaDecode(b1 + m);
  const X = r * 0.664511 + g * 0.154324 + b * 0.162028;
  const Y = r * 0.283881 + g * 0.668433 + b * 0.047685;
  const Z = r * 0.000088 + g * 0.07231 + b * 0.986039;
  const sum = X + Y + Z;
  return { x: X / sum, y: Y / sum };
}

// {x, y} -> {hue 0..360, saturation 0..1}
function xyToHueSat(xy) {
  const { x, y } = xy;
  if (!(y > 0)) return { hue: 0, saturation: 0 };
  const Y = 1;
  const X = (Y / y) * x;
  const Z = (Y / y) * (1 - x - y);
  const lin = [
    X * 1.656492 - Y * 0.354851 - Z * 0.255038,
    -X * 0.707196 + Y * 1.655397 + Z * 0.036152,
    X * 0.051713 - Y * 0.121364 + Z * 1.01153,
  ].map((c) => Math.max(0, c));
  const mx = Math.max(...lin);
  if (mx <= 0) return { hue: 0, saturation: 0 };
  const [r, g, b] = lin.map((c) => gammaEncode(c / mx));
  const hi = Math.max(r, g, b);
  const d = hi - Math.min(r, g, b);
  let h = 0;
  if (d > 0) {
    if (hi === r) h = ((g - b) / d) % 6;
    else if (hi === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return { hue: (h * 60 + 360) % 360, saturation: hi > 0 ? d / hi : 0 };
}

const kelvinToMirek = (k) => Math.round(1e6 / k);
const mirekToKelvin = (m) => Math.round(1e6 / m);

// light_level (Hue: 10000*log10(lux)+1) -> lux
const luxFromLightLevel = (ll) => Math.round(10 ** ((ll - 1) / 10000));

// --- helpers ------------------------------------------------------------------------

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Event patches carry only the changed branches. Arrays (e.g. children) are replaced, as the bridge sends them whole.
function deepMerge(target, patch) {
  for (const k of Object.keys(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue; // the stream is untrusted input
    if (isObj(patch[k]) && isObj(target[k])) deepMerge(target[k], patch[k]);
    else target[k] = patch[k];
  }
  return target;
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const name = (r, dev, fallback) => String((r.metadata && r.metadata.name) || (dev && dev.metadata && dev.metadata.name) || fallback);

function lightItem(l, ctx) {
  const dev = ctx.devices.get(l.owner && l.owner.rid);
  const colour = isObj(l.color) && isObj(l.color.xy);
  const dim = isObj(l.dimming) && num(l.dimming.brightness) !== null;
  const on = Boolean(l.on && l.on.on);
  const attrs = { on, colorSupported: colour };
  // colour or white-ambience (ct) lamps are 'colour' (white-ambience with colorSupported:false, as in the HCU mapping),
  // dimmable-only ones 'dimmer', everything else a plain switch
  let capability = 'switch';
  let value = on;
  if (dim) {
    capability = colour || isObj(l.color_temperature) ? 'colour' : 'dimmer';
    value = on ? l.dimming.brightness / 100 : 0;
  }
  const ct = l.color_temperature;
  if (isObj(ct)) {
    if (ct.mirek_valid && num(ct.mirek) > 0) attrs.colorTemperature = mirekToKelvin(ct.mirek);
    const sch = ct.mirek_schema;
    if (isObj(sch) && num(sch.mirek_minimum) > 0 && num(sch.mirek_maximum) > 0) {
      attrs.minimalColorTemperature = mirekToKelvin(sch.mirek_maximum);
      attrs.maximumColorTemperature = mirekToKelvin(sch.mirek_minimum);
    }
  }
  if (colour) {
    attrs.colorMode = ct && ct.mirek_valid ? 'ct' : 'xy';
    attrs.xy = [l.color.xy.x, l.color.xy.y];
    const hs = xyToHueSat(l.color.xy);
    attrs.hue = Math.round(hs.hue * 10) / 10;
    attrs.saturationLevel = Math.round(hs.saturation * 1000) / 1000;
    if (l.color.gamut_type) attrs.gamut = String(l.color.gamut_type);
  }
  return { ...ctx.where(l), channelIndex: 0, field: 'light', capability, name: name(l, dev, l.id), value, attrs, available: ctx.available(l) };
}

// Light rids a scene recalls (actions[].target). Cache only, no bridge call.
function sceneMembers(scene) {
  const out = [];
  for (const a of Array.isArray(scene.actions) ? scene.actions : []) {
    const t = isObj(a) && isObj(a.target) ? a.target : null;
    if (t && t.rtype === 'light' && typeof t.rid === 'string' && !out.includes(t.rid)) out.push(t.rid);
  }
  return out;
}

// Scene -> read-only-looking entity with capability 'scene' (commandable through the Arbiter only: recall).
// value: active (static or dynamic palette) | inactive. The group (room or zone) names it and puts it in the room list.
function sceneItem(r, byId) {
  const grp = r.group && byId.get(r.group.rid);
  const groupName = grp ? name(grp, null, NO_ROOM) : NO_ROOM;
  const act = r.status && r.status.active;
  return {
    deviceId: r.id, roomId: null, room: groupName, channelIndex: 0, field: 'scene', capability: 'scene',
    name: `${name(r, null, r.id)} (${groupName})`, value: typeof act === 'string' && act !== 'inactive' ? 'active' : 'inactive',
    attrs: { groupName, lightCount: sceneMembers(r).length }, available: true,
  };
}

// byId: Map id -> resource (the bridge's own resource objects, as cached by the connector).
// Never produces a lock: only light, motion, light_level, temperature and button resources are looked at.
// scenes: opt-in (the connector asks for them); a plain call still returns lamps and sensors only.
function extractHue(byId, { readSensors = true, scenes = false } = {}) {
  const devices = new Map();
  const conn = new Map(); // owner device id -> zigbee status
  const roomOf = new Map(); // device id -> room name
  for (const r of byId.values()) {
    if (r.type === 'device') devices.set(r.id, r);
    else if (r.type === 'zigbee_connectivity' && r.owner) conn.set(r.owner.rid, r.status);
  }
  for (const r of byId.values()) {
    if (r.type !== 'room') continue;
    for (const c of r.children || []) roomOf.set(c.rid, name(r, null, NO_ROOM));
  }
  const ctx = {
    devices,
    where: (r) => ({ deviceId: r.id, roomId: null, room: roomOf.get(r.owner && r.owner.rid) || NO_ROOM }),
    // no connectivity resource (bridge-internal device): nothing says it is away
    available: (r) => { const s = conn.get(r.owner && r.owner.rid); return s === undefined || s === 'connected'; },
  };
  const out = [];
  for (const r of byId.values()) {
    if (!isObj(r) || typeof r.id !== 'string') continue;
    if (r.type === 'scene') { if (scenes) out.push(sceneItem(r, byId)); continue; } // not a sensor: independent of readSensors
    const dev = devices.get(r.owner && r.owner.rid);
    const base = { ...ctx.where(r), channelIndex: 0, available: ctx.available(r) };
    if (r.type === 'light') out.push(lightItem(r, ctx));
    else if (!readSensors) continue;
    else if (r.type === 'motion' && isObj(r.motion)) {
      const m = r.motion.motion !== undefined ? r.motion.motion : r.motion.motion_report && r.motion.motion_report.motion;
      out.push({ ...base, field: 'motion', capability: 'motion', name: `${name(r, dev, r.id)} motion`, unit: '', value: Boolean(m) });
    } else if (r.type === 'light_level' && isObj(r.light)) {
      const ll = num(r.light.light_level !== undefined ? r.light.light_level : r.light.light_level_report && r.light.light_level_report.light_level);
      if (ll !== null) out.push({ ...base, field: 'illumination', capability: 'illumination', name: `${name(r, dev, r.id)} illumination`, unit: 'lx', value: luxFromLightLevel(ll) });
    } else if (r.type === 'temperature' && isObj(r.temperature)) {
      const t = num(r.temperature.temperature !== undefined ? r.temperature.temperature : r.temperature.temperature_report && r.temperature.temperature_report.temperature);
      if (t !== null) out.push({ ...base, field: 'temperature', capability: 'temperature', name: `${name(r, dev, r.id)} temperature`, unit: '°C', value: t });
    } else if (r.type === 'button') {
      const id = r.metadata && num(r.metadata.control_id);
      out.push({ ...base, field: 'keypress', capability: 'button', name: `${name(r, dev, r.id)}${id ? ` button ${id}` : ''}`, unit: '', value: null, attrs: { longPress: true } });
    }
  }
  return out;
}

// event_type from a button resource patch -> the HCU-style event name, or null
function buttonEvent(patch) {
  const rep = patch && isObj(patch.button) && patch.button.button_report;
  return rep && BUTTON_EVENTS[rep.event] ? BUTTON_EVENTS[rep.event] : null;
}

// Effect/gradient support of a raw light resource (untrusted: only strings and a capped integer come out).
const NAME = /^[a-z_]{1,32}$/;
const MODE = /^[a-z_]{1,40}$/;
const strings = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []);
const xyOk = (p) => isObj(p) && [p.x, p.y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1);
const round4 = (n) => Math.round(n * 10000) / 10000;
function lampFx(light) {
  const l = isObj(light) ? light : {};
  const e1 = isObj(l.effects) ? l.effects : {};
  const e2 = isObj(l.effects_v2) ? l.effects_v2 : {};
  const g = isObj(l.gradient) ? l.gradient : {};
  const runs = (s) => typeof s === 'string' && s !== 'no_effect';
  return {
    v1: strings(e1.effect_values),
    v2: strings(isObj(e2.action) ? e2.action.effect_values : null),
    running: runs(e1.status) || runs(isObj(e2.status) ? e2.status.effect : null),
    points: Number.isInteger(g.points_capable) ? Math.min(5, g.points_capable) : 0,
    modes: strings(g.mode_values).filter((m) => MODE.test(m)),
  };
}

// Arbiter target -> CLIP v2 light PUT body. attrs = the entity's current state attrs (colour/ct capability, Kelvin range).
// light = the raw cached light resource (effects, gradient). Throws (-> command status failed) when the lamp cannot do what is asked.
function lightBody(capability, target, attrs = {}, light) {
  const { value, hue, saturationLevel, colorTemperature, transitionMs } = target;
  const wantsColour = hue !== undefined || saturationLevel !== undefined;
  if (wantsColour && !attrs.colorSupported) throw new Error('lamp has no colour');
  if (colorTemperature !== undefined && !(attrs.minimalColorTemperature > 0 && attrs.maximumColorTemperature > 0)) throw new Error('lamp has no colour temperature');
  const off = value === false || value === 0;
  const body = { on: { on: !off } };
  if (!off && capability !== 'switch') {
    body.dimming = { brightness: Math.round(Math.max(1, Number(value) * 100) * 100) / 100 };
    if (wantsColour) {
      const xy = hueSatToXy(hue !== undefined ? hue : attrs.hue || 0, saturationLevel !== undefined ? saturationLevel : 1);
      body.color = { xy: { x: Math.round(xy.x * 10000) / 10000, y: Math.round(xy.y * 10000) / 10000 } };
    } else if (colorTemperature !== undefined) {
      // Kelvin range -> mirek range; the bridge rejects anything outside its schema
      const lo = kelvinToMirek(attrs.maximumColorTemperature);
      const hi = kelvinToMirek(attrs.minimalColorTemperature);
      body.color_temperature = { mirek: Math.min(hi, Math.max(lo, kelvinToMirek(colorTemperature))) };
    }
    const fx = lampFx(light);
    const { effect, gradient } = target;
    if (effect) {
      if (fx.v2.includes(effect.name)) {
        const parameters = {};
        if (effect.xy && attrs.colorSupported) parameters.color = { xy: { x: effect.xy[0], y: effect.xy[1] } };
        if (effect.mirek !== undefined && attrs.minimalColorTemperature > 0 && attrs.maximumColorTemperature > 0) {
          const lo = kelvinToMirek(attrs.maximumColorTemperature);
          const hi = kelvinToMirek(attrs.minimalColorTemperature);
          parameters.color_temperature = { mirek: Math.min(hi, Math.max(lo, effect.mirek)) };
        }
        if (effect.speed !== undefined) parameters.speed = effect.speed;
        body.effects_v2 = { action: { effect: effect.name, ...(Object.keys(parameters).length ? { parameters } : {}) } };
      } else if (fx.v1.includes(effect.name)) body.effects = { effect: effect.name };
      else throw new Error('lamp has no effect');
    } else if (fx.running) {
      // a normal command ends a running effect
      if (fx.v2.includes('no_effect')) body.effects_v2 = { action: { effect: 'no_effect' } };
      else if (fx.v1.includes('no_effect')) body.effects = { effect: 'no_effect' };
    }
    if (gradient) {
      if (fx.points < gradient.points.length) throw new Error('lamp has no gradient');
      body.gradient = { points: gradient.points.map(([x, y]) => ({ color: { xy: { x, y } } })), ...(fx.modes.includes(gradient.mode) ? { mode: gradient.mode } : {}) };
      delete body.color; // ponytail: the gradient carries the colour; whether the bridge takes both is unverified
    }
  }
  if (transitionMs !== undefined) body.dynamics = { duration: transitionMs };
  return body;
}

// Enabled Hue-app automations (behavior_instance) whose configuration mentions the light, its owner device, its room
// or its grouped_light: those can fight our commands. Deep walk, names only.
function automationsTouching(byId, lightRid) {
  const light = byId.get(lightRid);
  if (!light) return [];
  const ids = new Set([lightRid]);
  if (light.owner) {
    ids.add(light.owner.rid);
    for (const r of byId.values()) {
      if ((r.type === 'room' || r.type === 'zone') && (r.children || []).some((c) => c.rid === light.owner.rid)) {
        ids.add(r.id);
        for (const sv of r.services || []) ids.add(sv.rid); // the room's grouped_light
      }
    }
  }
  const hits = (v) => (Array.isArray(v) ? v.some(hits) : isObj(v) ? (typeof v.rid === 'string' && ids.has(v.rid)) || Object.values(v).some(hits) : false);
  const out = [];
  for (const r of byId.values()) {
    if (r.type !== 'behavior_instance' || r.enabled === false) continue;
    if (hits(r.configuration) || hits(r.dependees)) out.push(String((r.metadata && r.metadata.name) || r.id.slice(0, 8)));
  }
  return out;
}

// Hue zones from the cache -> [{rid, type:'zone', name, lights:[light rid]}]. Rooms are not mirrored (zones only).
// A child is a light, or a device (all lights it owns); anything else (grouped_light, scene, broken entries) is ignored.
function ownedLights(byId) {
  const owned = new Map(); // device rid -> [light rid]
  for (const r of byId.values()) {
    if (r && r.type === 'light' && isObj(r.owner) && typeof r.owner.rid === 'string' && typeof r.id === 'string') {
      if (!owned.has(r.owner.rid)) owned.set(r.owner.rid, []);
      owned.get(r.owner.rid).push(r.id);
    }
  }
  return owned;
}

// Light rids of a zone/room resource: a child is a light, or a device (all lights it owns); anything else is ignored.
function childLights(group, owned) {
  const lights = [];
  for (const c of Array.isArray(group.children) ? group.children : []) {
    if (!isObj(c) || typeof c.rid !== 'string') continue;
    const ids = c.rtype === 'light' ? [c.rid] : c.rtype === 'device' ? owned.get(c.rid) || [] : [];
    for (const id of ids) if (!lights.includes(id)) lights.push(id);
  }
  return lights;
}

function zoneLights(byId) {
  const owned = ownedLights(byId);
  const out = [];
  for (const z of byId.values()) {
    if (!z || z.type !== 'zone' || typeof z.id !== 'string') continue;
    const lights = childLights(z, owned);
    const n = isObj(z.metadata) && z.metadata.name !== undefined ? String(z.metadata.name).trim().slice(0, 80) : '';
    out.push({ rid: z.id, type: 'zone', name: n || z.id.slice(0, 8), lights });
  }
  return out;
}

// One scene action + the lamp's capability/attrs -> Arbiter command fields {value, colorTemperature?, hue?, saturationLevel?, effect?, gradient?}.
// effect and gradient need the raw light resource (4th arg): only what the lamp declares is passed on.
// ponytail: scene without brightness = 100 % (the bridge would keep the lamp's own level; we cannot know it per lamp).
// ponytail: colour comes back as xy -> hue/sat (about +-2 deg, no gamut clipping); the exact way would be an xy parameter in the Arbiter.
function sceneTarget(capability, attrs, act, light) {
  const a = isObj(act) ? act : {};
  const on = isObj(a.on) ? a.on.on !== false : true;
  if (capability === 'switch') return { value: on };
  if (!on) return { value: 0 };
  const b = isObj(a.dimming) ? num(a.dimming.brightness) : null;
  const out = { value: b === null ? 1 : Math.min(1, Math.max(0.01, b / 100)) };
  if (capability !== 'colour') return out;
  const at = attrs || {};
  const mirek = isObj(a.color_temperature) ? num(a.color_temperature.mirek) : null;
  if (mirek > 0 && at.minimalColorTemperature > 0 && at.maximumColorTemperature > 0) {
    out.colorTemperature = Math.round(Math.min(at.maximumColorTemperature, Math.max(at.minimalColorTemperature, mirekToKelvin(mirek))));
  } else if (isObj(a.color) && isObj(a.color.xy) && at.colorSupported) {
    const hs = xyToHueSat(a.color.xy);
    out.hue = Math.round(hs.hue * 10) / 10;
    out.saturationLevel = Math.round(hs.saturation * 1000) / 1000;
  }
  const fx = lampFx(light);
  const v2 = isObj(a.effects_v2) && isObj(a.effects_v2.action) ? a.effects_v2.action : {};
  const name = v2.effect !== undefined ? v2.effect : isObj(a.effects) ? a.effects.effect : undefined;
  if (typeof name === 'string' && NAME.test(name) && name !== 'no_effect' && (fx.v1.includes(name) || fx.v2.includes(name))) {
    out.effect = { name };
    const p = isObj(v2.parameters) ? v2.parameters : {};
    const xy = isObj(p.color) ? p.color.xy : null;
    if (at.colorSupported && xyOk(xy)) out.effect.xy = [round4(xy.x), round4(xy.y)];
    const m = isObj(p.color_temperature) ? p.color_temperature.mirek : null;
    if (Number.isInteger(m) && m >= 50 && m <= 1000) out.effect.mirek = m;
    if (Number.isFinite(p.speed) && p.speed >= 0 && p.speed <= 1) out.effect.speed = p.speed;
  }
  const g = isObj(a.gradient) ? a.gradient : null;
  if (g && fx.points >= 2 && at.colorSupported && Array.isArray(g.points)) {
    const xys = g.points.slice(0, fx.points).map((pt) => (isObj(pt) && isObj(pt.color) ? pt.color.xy : null));
    if (xys.length >= 2 && xys.every(xyOk)) {
      out.gradient = { points: xys.map((xy) => [xy.x, xy.y]), ...(fx.modes.includes(g.mode) ? { mode: g.mode } : {}) };
    }
  }
  return out;
}

// Scene rid -> [{rid, value, ...}] per member lamp from the cache, or null (no such scene). Members = lights of the
// scene's zone/room; actions on other lights or non-light resources are dropped.
function sceneLampTargets(byId, sceneRid) {
  const sc = byId.get(sceneRid);
  if (!sc || sc.type !== 'scene') return null;
  const grp = isObj(sc.group) ? byId.get(sc.group.rid) : null;
  if (!grp || (grp.type !== 'zone' && grp.type !== 'room')) return null;
  const members = new Set(childLights(grp, ownedLights(byId)));
  const items = new Map(extractHue(byId, { readSensors: false }).filter((i) => i.field === 'light').map((i) => [i.deviceId, i]));
  const out = [];
  for (const a of Array.isArray(sc.actions) ? sc.actions : []) {
    const t = isObj(a) && isObj(a.target) ? a.target : null;
    if (!t || t.rtype !== 'light' || !members.has(t.rid) || !items.has(t.rid) || out.some((o) => o.rid === t.rid)) continue;
    const it = items.get(t.rid);
    out.push({ rid: t.rid, ...sceneTarget(it.capability, it.attrs, a.action, byId.get(t.rid)) });
  }
  return out;
}

module.exports = { ownedLights, childLights, sceneTarget, sceneLampTargets, zoneLights, sceneMembers, lightBody, automationsTouching, extractHue, hueSatToXy, xyToHueSat, kelvinToMirek, mirekToKelvin, luxFromLightLevel, deepMerge, buttonEvent, BUTTON_EVENTS };
