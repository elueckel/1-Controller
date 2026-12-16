'use strict';

/**
 * hcuPublish.js -- opt-in: report chosen devices to the HCU as virtual plugin devices (owner decision 2026-12-15).
 *
 * Setting `hcu.publish` (not secret): { on: {<connector>: true}, devices: {<connector>: [key]}, em: {<shelly uuid>: 'phases'} }.
 * Nothing is reported unless the connector's main switch is on AND the device key is chosen. Only the four connectors in
 * CONNECTORS can ever be reported (never hm, sigencloud, ecowitt, x-*). The HCU is reached only through the HcuConnector
 * (announce / statusEvent); commands from the HCU app go to Arbiter.command and nowhere else. Built from the older plugins'
 * live-proven shapes; never run against a real HCU. Never lock, scene, shutter, wallbox, charge current or EMS.
 */

const crypto = require('crypto');
const { getSetting, setSetting } = require('./db');
const { BAD_CHARS } = require('./registry');

const CONNECTORS = ['shelly', 'hue', 'sigenergy', 'presence'];
const KEY_RE = /^[A-Za-z0-9:_.-]{1,100}$/;
const MAX_DEVICES = 500;
const BAD_G = new RegExp(BAD_CHARS.source, 'g');
const MODEL = { shelly: 'Shelly (1 Controller)', hue: 'Hue (1 Controller)', sigenergy: 'Sigenergy (1 Controller)', presence: 'Fritzbox (1 Controller)' };
const KEY_FIELDS = { // value key(s) each feature carries
  switchState: ['on'], currentPower: ['currentPower'], energyCounter: ['in', 'out'], batteryState: ['batteryLevel'],
  actualTemperature: ['actualTemperature'], illumination: ['illumination'],
};
const TYPES = {
  SWITCH: { req: ['switchState'] },
  ENERGY_METER: { req: ['currentPower'], opt: ['energyCounter'] },
  GRID_CONNECTION_POINT: { req: ['currentPower'], opt: ['energyCounter'] },
  INVERTER: { req: ['currentPower'] },
  BATTERY: { req: ['batteryState', 'currentPower'] },
  CLIMATE_SENSOR: { opt: ['actualTemperature', 'illumination'], atLeastOne: true },
};
const fin = (x) => typeof x === 'number' && Number.isFinite(x);

const hcuIdFor = (connector, deviceId, channel, role) =>
  `ac_${crypto.createHash('sha256').update(`${connector}|${deviceId}|${channel}|${role}`).digest('hex').slice(0, 24)}`;

// Pure check of one device as it goes on the wire. Returns English error texts, [] = valid.
function validateDevice(d) {
  const err = [];
  if (!d || typeof d !== 'object') return ['device must be an object'];
  if (typeof d.deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(d.deviceId)) err.push('deviceId must be 1 to 64 letters, digits, _ or -');
  if (typeof d.friendlyName !== 'string' || !d.friendlyName.trim() || d.friendlyName.length > 60 || BAD_CHARS.test(d.friendlyName)) err.push('friendlyName must be 1 to 60 characters without control characters');
  if (typeof d.modelType !== 'string') err.push('modelType must be a string');
  if (typeof d.firmwareVersion !== 'string') err.push('firmwareVersion must be a string');
  const def = TYPES[d.deviceType];
  if (!def) err.push(`unknown deviceType ${String(d.deviceType).slice(0, 40)}`);
  if (!Array.isArray(d.features)) { err.push('features must be an array'); return err; }
  const seen = new Set();
  for (const f of d.features) {
    if (!f || typeof f !== 'object' || !KEY_FIELDS[f.type]) { err.push('unknown feature'); continue; }
    if (seen.has(f.type)) err.push(`duplicate feature ${f.type}`);
    seen.add(f.type);
    for (const k of Object.keys(f)) if (k !== 'type' && !KEY_FIELDS[f.type].includes(k)) err.push(`unexpected field ${k} on ${f.type}`);
    const has = (k) => f[k] !== undefined;
    if (f.type === 'switchState' && has('on') && typeof f.on !== 'boolean') err.push('switchState.on must be a boolean');
    if (f.type === 'currentPower' && has('currentPower') && !fin(f.currentPower)) err.push('currentPower must be a finite number');
    if (f.type === 'energyCounter') {
      if (has('in') !== has('out')) err.push('energyCounter needs in and out together');
      else if (has('in') && !(fin(f.in) && fin(f.out) && f.in >= 0 && f.out >= 0)) err.push('energyCounter in and out must be finite and not negative');
    }
    if (f.type === 'batteryState' && has('batteryLevel') && !(fin(f.batteryLevel) && f.batteryLevel >= 0 && f.batteryLevel <= 1)) err.push('batteryLevel must be 0 to 1');
    if (f.type === 'actualTemperature' && has('actualTemperature') && !(fin(f.actualTemperature) && f.actualTemperature >= -50 && f.actualTemperature <= 60)) err.push('actualTemperature must be -50 to 60');
    if (f.type === 'illumination' && has('illumination') && !(fin(f.illumination) && f.illumination >= 0 && f.illumination <= 20000)) err.push('illumination must be 0 to 20000');
  }
  if (def) {
    for (const r of def.req || []) if (!seen.has(r)) err.push(`missing feature ${r}`);
    for (const t of seen) if (KEY_FIELDS[t] && !(def.req || []).includes(t) && !(def.opt || []).includes(t)) err.push(`feature ${t} not allowed on ${d.deviceType}`);
    if (def.atLeastOne && !seen.size) err.push('at least one feature is required');
  }
  return err;
}

const sig = (list) => JSON.stringify(list.map((d) => [d.deviceId, d.deviceType, d.friendlyName, d.features.map((f) => f.type)]));
const fail = (code, message) => ({ success: false, error: { code, message } });

class HcuPublisher {
  constructor({ db, bus, registry, arbiter, log = () => {}, getConnector = () => null, shellyDevices = () => [], onActiveChanged = () => {}, announceMs = 2000, flushMs = 1000, validate = validateDevice }) {
    Object.assign(this, { db, bus, registry, arbiter, log, getConnector, shellyDevices, onActiveChanged, announceMs, flushMs, validate });
    this._cfg = null;
    this.specs = new Map();    // hcuId -> { connector, type, entities, control, ... }
    this.byEntity = new Map(); // entityId -> Set(hcuId)
    this.skipped = [];
    this.lastLevel = new Map(); // entityId -> last non-zero dimmer level
    this.lastSent = new Map();  // hcuId -> JSON of the last status sent
    this.dirty = new Set();
    this.sentSig = sig([]);
    this.skipSig = '';
    this.announceTimer = null;
    this.flushTimer = null;
    this.devices(); // maps for state.changed; never calls onActiveChanged here
    const relevant = (e) => this.active() && e && CONNECTORS.includes(e.connector);
    bus.on('entity.added', (e) => { if (relevant(e)) this.announceSoon(); });
    bus.on('entity.updated', (e) => { if (relevant(e)) this.announceSoon(); });
    bus.on('state.changed', (s) => {
      const ids = this.byEntity.get(s.entityId);
      if (!ids) return;
      const sp = [...ids].map((i) => this.specs.get(i)).find((x) => x && x.control && x.control.mode === 'level');
      if (sp && typeof s.value === 'number' && s.value > 0) this.lastLevel.set(s.entityId, s.value); // ponytail: after a restart "on" from the HCU means 100 %
      for (const i of ids) this.dirty.add(i);
      if (!this.flushTimer) {
        this.flushTimer = setTimeout(() => { this.flushTimer = null; this._flush(); }, this.flushMs);
        if (this.flushTimer.unref) this.flushTimer.unref();
      }
    });
  }

  // --- setting -------------------------------------------------------------

  config() {
    if (this._cfg) return this._cfg;
    let raw = {};
    try { raw = getSetting(this.db, 'hcu.publish', {}); } catch { raw = {}; } // broken JSON: everything off
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {};
    const on = {};
    const devices = {};
    const rawOn = raw.on && typeof raw.on === 'object' ? raw.on : {};
    const rawDev = raw.devices && typeof raw.devices === 'object' ? raw.devices : {};
    for (const c of CONNECTORS) {
      if (rawOn[c] === true) on[c] = true;
      const l = Array.isArray(rawDev[c]) ? rawDev[c] : [];
      devices[c] = [...new Set(l.filter((k) => typeof k === 'string' && KEY_RE.test(k)))].slice(0, MAX_DEVICES);
    }
    const em = {};
    const rawEm = raw.em && typeof raw.em === 'object' ? raw.em : {};
    for (const k of Object.keys(rawEm)) if (KEY_RE.test(k) && rawEm[k] === 'phases') em[k] = 'phases';
    this._cfg = { on, devices, em };
    return this._cfg;
  }

  active() { return CONNECTORS.some((c) => this.config().on[c] === true); }

  // --- devices -------------------------------------------------------------

  _state(id) {
    const s = id ? this.registry.getState(id) : null;
    return s && s.available !== false ? s : null;
  }

  _name(e) { return String((e && (e.alias || e.name)) || '').replace(BAD_G, '').trim().slice(0, 60) || '1 Controller'; }

  // feature value factories: each returns the value fields, or null when there is no usable value
  _vOn(id, level) {
    return () => {
      const s = this._state(id);
      if (!s) return null;
      if (level) return { on: (s.attrs && s.attrs.on === true) || Number(s.value) > 0 };
      return typeof s.value === 'boolean' ? { on: s.value } : null;
    };
  }

  _vNum(id, key, ok = fin) {
    return () => {
      const s = this._state(id);
      return s && ok(s.value) ? { [key]: s.value } : null;
    };
  }

  _build() {
    const cfg = this.config();
    const specs = new Map();
    const add = (connector, key, channel, role, type, primary, feats, control = null, entities = []) => {
      const id = hcuIdFor(connector, key, channel, role);
      const ex = specs.get(id);
      if (ex) { ex.feats.push(...feats); ex.entities.push(...entities); return; }
      specs.set(id, { id, connector, type, name: this._name(primary), feats, control, entities: [...entities] });
    };
    const byDev = new Map(); // connector -> deviceId -> entities
    for (const e of this.registry.list()) {
      if (!e.present || !CONNECTORS.includes(e.connector)) continue;
      if (!byDev.has(e.connector)) byDev.set(e.connector, new Map());
      const m = byDev.get(e.connector);
      if (!m.has(e.deviceId)) m.set(e.deviceId, []);
      m.get(e.deviceId).push(e);
    }
    const counter = (inE, outE) => (inE && outE ? [{ type: 'energyCounter', get: () => {
      const a = this._state(inE.id);
      const b = this._state(outE.id);
      return a && b && fin(a.value) && fin(b.value) && a.value >= 0 && b.value >= 0 ? { in: a.value, out: b.value } : null;
    }, ids: [inE.id, outE.id] }] : []);
    const F = (type, get, ids) => ({ type, get, ids });

    for (const connector of CONNECTORS) {
      if (cfg.on[connector] !== true) continue;
      const devs = byDev.get(connector) || new Map();
      for (const key of cfg.devices[connector]) {
        const ents = devs.get(key) || [];
        const at = (field, ch) => ents.find((e) => e.field === field && e.channelIndex === ch);
        if (connector === 'shelly') {
          const em3 = ents.some((e) => e.field === 'energyImport');
          for (const e of ents) {
            const ch = e.channelIndex;
            if (e.field === 'output' && e.capability === 'switch') {
              add(connector, key, ch, 'switch', 'SWITCH', e, [F('switchState', this._vOn(e.id), [e.id])], { entityId: e.id, mode: 'bool' }, [e.id]);
            } else if (e.field === 'power' && !em3 && !ents.some((x) => x.channelIndex === ch && x.capability === 'shutter')) {
              const en = at('energy', ch);
              add(connector, key, ch, 'meter', 'ENERGY_METER', e, [F('currentPower', this._vNum(e.id, 'currentPower'), [e.id]),
                ...(en ? [F('energyCounter', () => { const s = this._state(en.id); return s && fin(s.value) && s.value >= 0 ? { in: s.value, out: 0 } : null; }, [en.id])] : [])], null, [e.id]);
            } else if (e.field === 'temperature') {
              add(connector, key, ch, 'temp', 'CLIMATE_SENSOR', e, [F('actualTemperature', this._vNum(e.id, 'actualTemperature', (v) => fin(v) && v >= -50 && v <= 60), [e.id])], null, [e.id]);
            } else if (e.field === 'input' && e.capability === 'signal') {
              add(connector, key, ch, 'signal', 'SWITCH', e, [F('switchState', this._vOn(e.id), [e.id])], null, [e.id]);
            }
          }
          if (em3) {
            const meter = (ch, role, type) => {
              const p = at('power', ch);
              if (!p) return;
              const cn = counter(at('energyExport', ch), at('energyImport', ch)); // in = export, out = import (HmIP grid semantics)
              add(connector, key, ch, role, type, p, [F('currentPower', this._vNum(p.id, 'currentPower'), [p.id]), ...cn.map((c) => F(c.type, c.get, c.ids))], null, [p.id, ...cn.flatMap((c) => c.ids)]);
            };
            if (cfg.em[key] === 'phases') for (const ch of [1, 2, 3]) meter(ch, 'meter', 'ENERGY_METER');
            else meter(0, 'grid', 'GRID_CONNECTION_POINT');
          }
        } else if (connector === 'hue') {
          for (const e of ents) {
            if (e.field === 'light' && ['switch', 'dimmer', 'colour'].includes(e.capability)) {
              const level = e.capability !== 'switch';
              add(connector, key, 0, 'switch', 'SWITCH', e, [F('switchState', this._vOn(e.id, level), [e.id])], { entityId: e.id, mode: level ? 'level' : 'bool' }, [e.id]);
            } else if (e.field === 'motion') {
              add(connector, key, 0, 'motion', 'SWITCH', e, [F('switchState', this._vOn(e.id), [e.id])], null, [e.id]);
            } else if (e.field === 'illumination') {
              add(connector, key, 0, 'climate', 'CLIMATE_SENSOR', e, [F('illumination', () => { const s = this._state(e.id); return s && fin(s.value) && s.value >= 0 ? { illumination: Math.min(20000, Math.round(s.value)) } : null; }, [e.id])], null, [e.id]); // ponytail: per Hue resource; group by owner.rid (hue cache) if the app shows single-feature sensors badly
            } else if (e.field === 'temperature') {
              add(connector, key, 0, 'climate', 'CLIMATE_SENSOR', e, [F('actualTemperature', this._vNum(e.id, 'actualTemperature', (v) => fin(v) && v >= -50 && v <= 60), [e.id])], null, [e.id]);
            }
          }
        } else if (connector === 'presence') {
          const e = at('home', 0);
          if (e && e.capability === 'presence') add(connector, key, 0, 'presence', 'SWITCH', e, [F('switchState', this._vOn(e.id), [e.id])], null, [e.id]);
        } else if (connector === 'sigenergy' && key === 'plant') {
          const E = (d, f) => devs.get(d) && devs.get(d).find((e) => e.field === f && e.channelIndex === 0);
          const [pv, grid, home, bp, soc] = [E('plant', 'pvPower'), E('plant', 'gridPower'), E('plant', 'homePower'), E('inverter', 'batteryPower'), E('inverter', 'batterySoc')];
          const P = (e) => F('currentPower', this._vNum(e.id, 'currentPower'), [e.id]);
          if (pv) add(connector, key, 0, 'inverter', 'INVERTER', pv, [P(pv)], null, [pv.id]);
          if (soc && bp) {
            add(connector, key, 0, 'battery', 'BATTERY', soc, [F('batteryState', () => { const s = this._state(soc.id); return s && fin(s.value) && s.value >= 0 && s.value <= 100 ? { batteryLevel: Math.round(s.value) / 100 } : null; }, [soc.id]), P(bp)], null, [soc.id, bp.id]);
          }
          if (grid) add(connector, key, 0, 'grid', 'GRID_CONNECTION_POINT', grid, [P(grid)], null, [grid.id]);
          if (home) add(connector, key, 0, 'home', 'ENERGY_METER', home, [P(home)], null, [home.id]);
        }
      }
    }
    return specs;
  }

  _wire(spec) {
    const features = [];
    for (const f of spec.feats) {
      const v = f.get();
      features.push(v ? { type: f.type, ...v } : { type: f.type });
    }
    return { deviceId: spec.id, deviceType: spec.type, modelType: MODEL[spec.connector], firmwareVersion: '1.0.0', friendlyName: spec.name, features };
  }

  // The list for DISCOVER (sent=true remembers what went out). Rebuilds the lookup maps; invalid devices are skipped.
  devices(sent = false) {
    const built = this._build();
    const out = [];
    const specs = new Map();
    const skipped = [];
    for (const spec of [...built.values()].sort((a, b) => a.connector.localeCompare(b.connector) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
      const d = this._wire(spec);
      const errors = this.validate(d);
      if (errors.length) { skipped.push({ connector: spec.connector, name: spec.name, errors }); continue; }
      specs.set(spec.id, spec);
      out.push(d);
    }
    this.specs = specs;
    this.byEntity = new Map();
    for (const s of specs.values()) for (const eid of [...new Set([...s.entities, ...s.feats.flatMap((f) => f.ids || [])])]) {
      if (!this.byEntity.has(eid)) this.byEntity.set(eid, new Set());
      this.byEntity.get(eid).add(s.id);
    }
    this.skipped = skipped;
    const ss = JSON.stringify(skipped.map((s) => [s.connector, s.name, s.errors]));
    if (ss !== this.skipSig) {
      this.skipSig = ss;
      if (skipped.length) this.log(`HCU publish: ${skipped.length} device(s) not reported because invalid: ${skipped.map((s) => `${s.name} (${s.errors[0]})`).join('; ').slice(0, 300)}`, 'warn');
    }
    if (sent === true) { this.sentSig = sig(out); this._remember(out); } // DISCOVER_RESPONSE: the HCU now has exactly this
    return out;
  }

  // STATUS_REQUEST answer. ponytail: never sets sentSig, a pending announceSoon must still send its DISCOVER for a new device.
  statusDevices(ids) {
    const out = this.devices().filter((d) => !ids || ids.includes(d.deviceId));
    this._remember(out);
    return out;
  }

  // ponytail: whatever went to the HCU as a full list is what it shows, so the dedupe cache must say the same; otherwise a
  // change lost while offline and then reverted would equal the stale cache and never be sent.
  _remember(list) {
    for (const d of list) {
      const f = d.features.filter((x) => Object.keys(x).length > 1);
      if (f.length) this.lastSent.set(d.deviceId, JSON.stringify(f)); else this.lastSent.delete(d.deviceId);
    }
  }

  announceSoon() {
    if (this.announceTimer) clearTimeout(this.announceTimer);
    this.announceTimer = setTimeout(() => {
      this.announceTimer = null;
      const list = this.devices();
      const s = sig(list);
      if (s === this.sentSig) return;
      if (!list.length) { this.sentSig = s; return; } // nothing to report; a device once reported cannot be withdrawn
      const c = this.getConnector();
      if (!c || !c.connected) return;
      c.announce();
    }, this.announceMs);
    if (this.announceTimer.unref) this.announceTimer.unref();
  }

  // --- status to the HCU ---------------------------------------------------

  _flush(ids = [...this.dirty], force = false) {
    for (const i of ids) this.dirty.delete(i);
    const c = this.getConnector();
    if (!c || !c.connected) { this.lastSent.clear(); return; } // ponytail: dirty is dropped while offline, so the cache cannot be trusted; DISCOVER after reconnect refills it
    for (const id of ids) {
      const spec = this.specs.get(id);
      if (!spec) continue;
      const features = this._wire(spec).features.filter((f) => Object.keys(f).length > 1);
      if (!features.length) continue;
      const j = JSON.stringify(features);
      if (force) this.lastSent.delete(id);
      if (this.lastSent.get(id) === j) continue;
      this.lastSent.set(id, j);
      c.statusEvent(id, features);
    }
  }

  // --- commands from the HCU app ---------------------------------------------

  async control({ deviceId, features } = {}) {
    this.devices(); // current setting and entities
    const spec = this.specs.get(deviceId);
    if (!spec) return fail('UNKNOWN_DEVICE', 'unknown device');
    const back = (code, message) => { this._flush([deviceId], true); return fail(code, message); };
    if (!spec.control) return back('CONTROL_FAILED', 'read-only device');
    const sws = Array.isArray(features) ? features.filter((f) => f && f.type === 'switchState') : [];
    const sw = sws.length === 1 ? sws[0] : null; // ponytail: two switchState entries are ambiguous, refuse instead of picking the first
    if (!sw || typeof sw.on !== 'boolean') return back('CONTROL_FAILED', 'unsupported request');
    const { entityId, mode } = spec.control;
    let value = sw.on;
    if (mode === 'level') {
      const s = this.registry.getState(entityId);
      const cur = s && Number(s.value) > 0 ? Number(s.value) : 0;
      value = sw.on ? (cur > 0 ? cur : this.lastLevel.get(entityId) || 1) : 0;
    }
    let r;
    try {
      r = await this.arbiter.command({ entityId, value, source: 'manual', actor: 'hcu', reason: 'set in the HCU app' });
    } catch (err) {
      return back('CONTROL_FAILED', String(err && err.message ? err.message : err).slice(0, 120));
    }
    if (!r || r.status === 'failed' || r.status === 'skipped') return back('CONTROL_FAILED', String((r && r.reason) || 'command failed').slice(0, 120));
    // ponytail: no push on success (avoids flicker); the state change of the device follows on its own
    return { success: true };
  }

  // --- setting API -----------------------------------------------------------

  _candidates(connector) {
    if (connector === 'shelly') return this.shellyDevices().map((d) => ({ key: d.id, name: d.name, kind: d.kind }));
    const seen = new Map();
    const keep = {
      hue: (e) => ['light', 'motion', 'illumination', 'temperature'].includes(e.field),
      presence: (e) => e.field === 'home',
      sigenergy: () => false,
    }[connector];
    for (const e of this.registry.list()) {
      if (e.connector === connector && e.present && keep(e) && !seen.has(e.deviceId)) seen.set(e.deviceId, { key: e.deviceId, name: e.alias || e.name });
    }
    if (connector === 'sigenergy' && this.registry.list().some((e) => e.connector === 'sigenergy' && e.present && ['pvPower', 'gridPower', 'homePower', 'batteryPower', 'batterySoc'].includes(e.field))) {
      seen.set('plant', { key: 'plant', name: '' });
    }
    return [...seen.values()];
  }

  view(connector) {
    this.devices();
    const cfg = this.config();
    const c = this.getConnector();
    return {
      connector,
      on: cfg.on[connector] === true,
      connected: Boolean(c && c.connected),
      published: [...this.specs.values()].filter((s) => s.connector === connector).length,
      devices: this._candidates(connector).map((d) => ({
        key: d.key, name: d.name, selected: cfg.devices[connector].includes(d.key),
        ...(d.kind === 'em3' || d.kind === 'em3gen1' ? { em: cfg.em[d.key] === 'phases' ? 'phases' : 'sum' } : {}),
      })),
      skipped: this.skipped.filter((s) => s.connector === connector).map((s) => ({ name: s.name, errors: s.errors })),
    };
  }

  save(body) {
    const bad = (m, status = 400) => Object.assign(new Error(m), { status });
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('body must be an object');
    for (const k of Object.keys(body)) if (!['connector', 'device', 'on', 'em'].includes(k)) throw bad(`unknown field ${k}`);
    const c = body.connector;
    if (!CONNECTORS.includes(c)) throw bad('connector must be one of shelly, hue, sigenergy, presence');
    if (typeof body.on !== 'boolean') throw bad('on must be a boolean');
    const dev = body.device;
    if (dev === undefined && body.em !== undefined) throw bad('unknown field em');
    if (dev !== undefined && !(typeof dev === 'string' && KEY_RE.test(dev))) throw bad('device must be 1 to 100 letters, digits, : _ . or -');
    if (body.em !== undefined && !['sum', 'phases'].includes(body.em)) throw bad('em must be sum or phases');
    const cur = this.config();
    const next = { on: { ...cur.on }, devices: Object.fromEntries(CONNECTORS.map((k) => [k, [...cur.devices[k]]])), em: { ...cur.em } };
    const before = this.active();
    if (dev === undefined) {
      if (body.on) next.on[c] = true; else delete next.on[c];
    } else {
      const cand = this._candidates(c).find((d) => d.key === dev);
      if (body.on && !cand) throw bad('unknown device', 404);
      if (body.em !== undefined) {
        if (!cand || !(cand.kind === 'em3' || cand.kind === 'em3gen1')) throw bad('em only applies to a Shelly 3EM');
        if (body.em === 'phases') next.em[dev] = 'phases'; else delete next.em[dev];
      }
      const l = next.devices[c].filter((k) => k !== dev);
      if (body.on) l.push(dev);
      if (l.length > MAX_DEVICES) throw bad('too many devices');
      next.devices[c] = l;
    }
    setSetting(this.db, 'hcu.publish', next);
    this._cfg = null;
    const v = this.view(c);
    if (this.active() !== before) this.onActiveChanged();
    this.announceSoon();
    return v;
  }
}

module.exports = { HcuPublisher, validateDevice, hcuIdFor, CONNECTORS };
