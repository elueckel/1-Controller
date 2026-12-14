'use strict';

// Sigenergy via Modbus TCP, READ-ONLY except ONE owner-approved write (2026-12-09, CLAUDE.md rule 4): start/stop of the AC wallbox
// (register 42000, 0x06) in send(), reached only through Arbiter.command on sigenergy|wallbox|0|charging, only while settings.wallboxControl is on.
// Config is one settings row (key 'sigenergy').

const { getSetting, setSetting } = require('../../core/db');
const { ModbusClient, WALLBOX_START_STOP } = require('./modbusClient');
const WRITES = require('../../modules/builtin/sigenergy/manifest.json').writes; // the same capabilities the module may write (router check)

const KEY = 'sigenergy';
const DEFAULTS = { host: '', port: 502, inverterSlaveId: 1, wallboxSlaveId: null, pollIntervalSec: 15, room: '', wallboxControl: false };
// Remote EMS control mode, indexed by the value of register 40031
const MODES = ['pcs_remote_control', 'standby', 'max_self_consumption', 'charge_grid_first', 'charge_pv_first', 'discharge_pv_first', 'discharge_battery_first'];
const ENERGY_FIELDS = {
  gridPower: ['plant', 'gridPower'],
  pvPower: ['plant', 'pvPower'],
  homePower: ['plant', 'homePower'],
  batteryPower: ['inverter', 'batteryPower'],
  batterySoc: ['inverter', 'batterySoc'],
};

// ponytail: 42000 cannot be read back, so "charging" = wallbox power above this; unverified, calibrate from real reads (OWNER-NOTES)
const CHARGING_W = 50;
const MIN_WRITE_GAP_MS = 10000; // between any two 42000 writes
// ponytail: 5 min between starts is a guess (protects the car/contactor); lower or raise after real tests
const MIN_START_GAP_MS = 300000;

// The one entity that may be written: single predicate for send(), panels, AI, rules, lighting and the user API.
const isWallboxCharge = (e) => Boolean(e) && e.connector === 'sigenergy' && e.deviceId === 'wallbox' && e.channelIndex === 0 && e.field === 'charging' && e.capability === 'switch';

// Wait until the next poll: 0/1 failures = base interval, then doubling, capped at 60 s.
function nextPollDelayMs(failures, baseMs) {
  if (!failures || failures < 1) return baseMs;
  return Math.max(baseMs, Math.min(60000, baseMs * 2 ** (failures - 1)));
}

const W = (kw) => Math.round(kw * 1000);

// Pure: readings -> entity items. wallbox may be null.
function itemsFor({ plant, inverter, wallbox }, settings) {
  const base = { roomId: null, room: settings.room || 'No room', channelIndex: 0 };
  const item = (deviceId, field, capability, name, unit, value, attrs) => ({ ...base, deviceId, field, capability, name, unit, value, ...(attrs ? { attrs } : {}) });
  const pv = W(plant.pvPowerKw);
  const grid = W(plant.gridPowerKw);
  const bat = W(inverter.batteryPowerKw);
  const out = [
    item('plant', 'gridPower', 'power', 'Sigenergy grid power', 'W', grid),
    item('plant', 'pvPower', 'power', 'Sigenergy PV power', 'W', pv),
    // ponytail: reads are ~2 s apart, so clamp the jitter
    item('plant', 'homePower', 'power', 'Sigenergy home power', 'W', Math.max(0, pv + grid - bat)),
    item('plant', 'emsMode', 'mode', 'Sigenergy EMS mode', '', MODES[plant.operatingMode] || `unknown_${plant.operatingMode}`, { remoteEms: plant.remoteEmsEnable === 1 }),
    item('plant', 'alarm', 'alarm', 'Sigenergy alarm', '', plant.alarms.some((a) => a !== 0), { codes: plant.alarms }),
    item('inverter', 'batteryPower', 'power', 'Sigenergy battery power', 'W', bat),
    item('inverter', 'batterySoc', 'soc', 'Sigenergy battery SOC', '%', inverter.batterySoc),
  ];
  if (wallbox) {
    out.push(item('wallbox', 'chargingPower', 'power', 'Sigenergy wallbox power', 'W', W(wallbox.chargingPowerKw)));
    out.push(item('wallbox', 'charging', 'switch', 'Sigenergy wallbox charging', '', W(wallbox.chargingPowerKw) > CHARGING_W, { systemState: wallbox.systemState === undefined ? null : wallbox.systemState }));
    out.push(item('wallbox', 'chargeCurrent', 'current', 'Sigenergy wallbox charge current', 'A', wallbox.chargeCurrentA, { maxA: wallbox.maxChargeCurrentA }));
  }
  return out;
}

// Fill empty Energy settings once, never overwrite. Never throws.
// connector 'sigencloud' uses the same fields; its battery device is called 'battery', and the cloud also knows the heat pump and the wallbox (optional extras).
function suggestEnergy(energy, registry, log = () => {}, connector = 'sigenergy') {
  try {
    const dev = (d) => (connector === 'sigencloud' && d === 'inverter' ? 'battery' : d);
    const ids = {};
    for (const [k, [d, f]] of Object.entries(ENERGY_FIELDS)) {
      const id = registry.idFor(connector, dev(d), 0, f);
      if (!id) return;
      ids[k] = id;
    }
    if (connector === 'sigencloud') {
      const hp = registry.idFor(connector, 'plant', 0, 'heatPumpPower');
      const car = registry.idFor(connector, 'wallbox', 0, 'chargingPower');
      if (hp) ids.heatPumpPower = hp;
      if (car) ids.carPower = car;
    }
    energy.fillIfEmpty(ids);
  } catch (err) { log(`Sigenergy energy suggestion failed: ${err.message}`, 'err'); }
}

// The same value on the other source (Modbus <-> cloud), or null: only sigenergy/sigencloud, same field, channel 0.
// The cloud has no heat pump on Modbus, so heatPumpPower has no counterpart.
function twinOf(registry, id) {
  const e = registry.get(id);
  if (!e || e.channelIndex !== 0 || e.field === 'heatPumpPower') return null;
  if (e.connector !== 'sigenergy' && e.connector !== 'sigencloud') return null;
  const toCloud = e.connector === 'sigenergy';
  const d = toCloud && e.deviceId === 'inverter' ? 'battery' : !toCloud && e.deviceId === 'battery' ? 'inverter' : e.deviceId;
  const to = toCloud ? 'sigencloud' : 'sigenergy';
  return registry.idFor(to, d, 0, e.field) || null;
}

class SigenergyConnector {
  constructor({ db, publish, log = () => {}, now = Date.now, makeClient = (o) => new ModbusClient(o) }) {
    this.id = 'sigenergy';
    this.db = db; this.publish = publish; this.log = log; this.now = now; this.makeClient = makeClient;
    this.client = null;
    this.cache = [];
    this.health = { status: 'unknown', message: '', failures: 0 };
    this.lastPollAt = null;
    this.inflight = null;
    this.timer = null;
    this.running = false;
    this.gen = 0; // bumped by every start() and stop(): a poll that began under an older generation must not touch the state any more
    // Optional delegate (lib/modules/host.js remote()): when set, the bundled Sigenergy module does the I/O in a sandboxed child.
    // null = this in-process code (the default). Switched hot by PUT /api/v1/modules/builtin; entity ids are the same (connector id is kept).
    this.remote = null;
    this.writes = [...WRITES]; // router check (createRouter): no other capability reaches send()
    // write intervals at the device boundary, in memory (a restart forgets them; the device itself is the last guard)
    this.lastWriteAt = -Infinity;
    this.lastStartAt = -Infinity;
  }

  settings() { return { ...DEFAULTS, ...getSetting(this.db, KEY, {}) }; }

  saveSettings(clean) {
    setSetting(this.db, KEY, { ...DEFAULTS, ...clean });
    if (this.remote) return this.remote.reconfigure().then(() => ({ settings: this.settings(), status: this.status() }));
    if (this.client) this.client.disconnect();
    this.client = null;
    this.health = { status: 'unknown', message: '', failures: 0 };
    return this.pollNow().then(() => ({ settings: this.settings(), status: this.status() }));
  }

  // Never throws; one poll at a time.
  pollNow() {
    if (this.remote) return Promise.resolve(); // the module polls
    if (this.inflight) return this.inflight;
    const gen = this.gen;
    const p = this._poll(gen).catch((err) => this.log(`Sigenergy poll failed: ${err.message}`, 'err')).finally(() => { if (this.inflight === p) this.inflight = null; });
    this.inflight = p;
    return p;
  }

  async _poll(gen) {
    const stale = () => gen !== this.gen || Boolean(this.remote);
    const s = this.settings();
    this.lastPollAt = this.now();
    if (!s.host) {
      this.health = { status: 'unconfigured', message: '', failures: 0 };
      this.cache = [];
    } else {
      try {
        if (!this.client || !this.client.connected) {
          if (this.client) this.client.disconnect();
          this.client = this.makeClient({ host: s.host, port: s.port });
          await this.client.connect();
          if (stale()) return;
        }
        // inverter first so battery, grid and PV are read close together
        const [inverter, plant] = await Promise.all([this.client.readInverter(s.inverterSlaveId), this.client.readPlant()]);
        let wallbox = null;
        let wbErr = null;
        if (s.wallboxSlaveId) {
          try { wallbox = await this.client.readWallbox(s.wallboxSlaveId); } catch (err) { wbErr = err; }
        }
        if (stale()) return;
        if (wbErr) {
          const zero = { chargingPowerKw: 0, chargeCurrentA: 0, maxChargeCurrentA: 0 };
          this.cache = itemsFor({ plant, inverter, wallbox: zero }, s).map((it) => (it.deviceId === 'wallbox' ? { ...it, available: false } : it));
          this.health = { status: 'ok', message: `wallbox: ${wbErr.message}`, failures: 0 };
          this.log(`Sigenergy wallbox: ${wbErr.message}`, 'warn');
        } else {
          this.cache = itemsFor({ plant, inverter, wallbox }, s);
          this.health = { status: 'ok', message: '', failures: 0 };
        }
      } catch (err) {
        if (stale()) return;
        this.health = { status: err.connectionFailed ? 'unreachable' : 'error', message: err.message, failures: this.health.failures + 1 };
        this.log(`Sigenergy: ${err.message}`, 'warn');
        if (err.connectionFailed && this.client) { this.client.disconnect(); this.client = null; }
        this.cache = this.cache.map((it) => ({ ...it, available: false }));
      }
    }
    if (stale()) return;
    try { this.publish(this.cache, { full: true }); } catch (err) { this.log(`Sigenergy publish failed: ${err.message}`, 'err'); }
  }

  // Polls are chained after each finishes, never overlapping.
  start() {
    if (this.running) return true;
    this.running = true;
    this.gen += 1;
    if (this.remote) { const ok = this.remote.start(); if (ok === false) this.running = false; return ok !== false; }
    const gen = this.gen;
    const loop = async () => {
      await this.pollNow();
      if (!this.running || gen !== this.gen || this.remote) return;
      this.timer = setTimeout(loop, nextPollDelayMs(this.health.failures, this.settings().pollIntervalSec * 1000));
      this.timer.unref();
    };
    loop();
    return true;
  }

  stop() {
    this.running = false;
    this.gen += 1;
    clearTimeout(this.timer);
    this.timer = null;
    this.inflight = null; // an older poll finishes on its own and is ignored; a new start polls right away
    if (this.remote) { this.remote.stop(); return; }
    if (this.client) this.client.disconnect();
  }

  status() {
    if (this.remote) {
      const { status, message, failures } = this.remote.health();
      return { configured: Boolean(this.settings().host), connected: status === 'ok', health: { status, message, failures }, lastPollAt: this.remote.detail('lastPollAt') || null };
    }
    const { status, message, failures } = this.health;
    return { configured: Boolean(this.settings().host), connected: status === 'ok', health: { status, message, failures }, lastPollAt: this.lastPollAt };
  }

  // Wallbox start (true) / stop (false). Only through Arbiter.command; checks in this order, nothing is written before all hold.
  async send(entity, target) {
    if (!isWallboxCharge(entity)) throw new Error(`capability ${entity && entity.capability} not controllable`);
    if (!target || typeof target.value !== 'boolean') throw new Error('wallbox: value must be true or false');
    const s = this.settings();
    if (s.wallboxControl !== true) throw new Error('wallbox: control is off');
    if (!Number.isInteger(s.wallboxSlaveId) || s.wallboxSlaveId === s.inverterSlaveId) throw new Error('wallbox: no wallbox configured');
    if (!this.remote && !(this.client && this.client.connected)) throw new Error('No Modbus connection');
    const now = this.now();
    if (now - this.lastWriteAt < MIN_WRITE_GAP_MS) throw new Error('wallbox: wait a few seconds after the last start/stop');
    if (target.value && now - this.lastStartAt < MIN_START_GAP_MS) throw new Error('wallbox: start at most every 5 min');
    // recorded before the write: a failed write still counts (the device may have acted)
    this.lastWriteAt = now;
    if (target.value) this.lastStartAt = now;
    if (this.remote) return this.remote.command(entity, target);
    await this.client.writeSingleRegister(s.wallboxSlaveId, WALLBOX_START_STOP, target.value ? 0 : 1, `Wallbox ${target.value ? 'start' : 'stop'}`);
    if (this.inflight) await this.inflight;
    await this.pollNow();
    return { path: target.value ? 'start' : 'stop' };
  }

  calls() { return this.remote ? this.remote.calls() : this.client ? this.client.lastCalls : []; }
}

module.exports = { SigenergyConnector, isWallboxCharge, CHARGING_W, MIN_WRITE_GAP_MS, MIN_START_GAP_MS, itemsFor, suggestEnergy, twinOf, nextPollDelayMs, DEFAULTS, MODES, ENERGY_FIELDS };
