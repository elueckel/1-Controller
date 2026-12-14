'use strict';

// Sigenergy via Modbus TCP, READ ONLY except wallbox start/stop (owner-approved 2026-12-09). Port of lib/connectors/sigenergy/modbusClient.js + SigenergyConnector.itemsFor to module API v1.
// Plain CommonJS, no require: the only I/O is api.tcp (the host enforces allowlist and the sigenergy-wallbox guard: any frame but reads
// and the one start/stop frame, only inside an Arbiter command, is dropped). Intervals (10 s / 5 min) are kept by SigenergyConnector.send, not here.
// Sigenergy swaps the usual function codes: 0x03 reads READ-ONLY registers, 0x04 reads READ-WRITE registers.

module.exports = function start(api) {
  const T = api.testing || {}; // tests only (host constructor option): short gap and timeout
  const GAP_MS = Number.isFinite(T.gapMs) ? T.gapMs : 1000; // the device wants >= 1000 ms between requests
  const TIMEOUT_MS = Number.isFinite(T.timeoutMs) ? T.timeoutMs : 5000;
  const READ_RO = 0x03;
  const READ_RW = 0x04;
  const SET_ONE = 0x06; // the only write function code (single register)
  const PLANT = 247;
  const CHARGING_W = 50; // ponytail: unverified, same value as SigenergyConnector (calibrate from real reads)
  const MODES = ['pcs_remote_control', 'standby', 'max_self_consumption', 'charge_grid_first', 'charge_pv_first', 'discharge_pv_first', 'discharge_battery_first'];

  const nextPollDelayMs = (failures, baseMs) => (!failures || failures < 1 ? baseMs : Math.max(baseMs, Math.min(60000, baseMs * 2 ** (failures - 1))));

  // --- decoding (registers[] is 0-indexed from the block start) ---
  const u16 = (r, i, gain = 1) => r[i] / gain;
  const s32 = (r, i, gain = 1) => {
    const raw = (r[i] << 16 >>> 0) + r[i + 1];
    return (raw >= 0x80000000 ? raw - 0x100000000 : raw) / gain;
  };
  const u32 = (r, i, gain = 1) => ((r[i] << 16 >>> 0) + r[i + 1]) / gain;

  // count = the register count of a read, or the value of the one write (the single-register write echoes address and value)
  const readFrame = (id, unit, fc, addr, count) => {
    const f = Buffer.alloc(12);
    f.writeUInt16BE(id, 0);
    f.writeUInt16BE(0, 2);
    f.writeUInt16BE(6, 4); // PDU 5 + unit byte
    f.writeUInt8(unit, 6);
    f.writeUInt8(fc, 7);
    f.writeUInt16BE(addr, 8);
    f.writeUInt16BE(count, 10);
    return f;
  };

  class Client {
    constructor(host, port) {
      Object.assign(this, { host, port, sock: null, connected: false, nextId: 1, lastAt: 0, queue: Promise.resolve(), lastCalls: [], abort: null, onChunk: null });
    }

    async connect() {
      try {
        this.sock = await api.tcp.connect({ host: this.host, port: this.port, timeoutMs: TIMEOUT_MS });
      } catch (err) {
        const e = new Error(`Modbus connection to ${this.host}:${this.port} failed: ${err.message}`);
        e.connectionFailed = true;
        throw e;
      }
      const sock = this.sock;
      this.connected = true;
      sock.onData((d) => { if (this.onChunk) this.onChunk(d); });
      sock.onClose(() => {
        if (this.sock !== sock) return;
        this.connected = false;
        this.sock = null;
        if (this.abort) this.abort();
      });
    }

    disconnect() {
      const s = this.sock;
      this.sock = null;
      this.connected = false;
      if (s) s.close();
    }

    // one request at a time (REQUEST_GAP)
    request(unit, fc, addr, count, describe) {
      this.queue = this.queue.then(() => this._now(unit, fc, addr, count, describe), () => this._now(unit, fc, addr, count, describe));
      return this.queue;
    }

    async _now(unit, fc, addr, count, describe) {
      const gone = (m) => Object.assign(new Error(m), { connectionFailed: true });
      if (!this.sock || !this.connected) throw gone('No Modbus connection');
      const wait = GAP_MS - (api.now() - this.lastAt);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (!this.sock || !this.connected) throw gone('Modbus connection closed by peer');
      const id = (this.nextId = (this.nextId % 0xffff) + 1);
      const frame = readFrame(id, unit, fc, addr, count);
      return new Promise((resolve, reject) => {
        let done = false;
        let buf = Buffer.alloc(0);
        const finish = (fn, arg) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          this.abort = null;
          this.onChunk = null;
          fn(arg);
        };
        const timer = setTimeout(() => {
          finish(reject, gone(`Modbus request to ${this.host}:${this.port} (${describe}) timed out after ${TIMEOUT_MS} ms`));
          this.disconnect(); // a late answer would be read as the next request's
        }, TIMEOUT_MS);
        this.abort = () => finish(reject, gone('Modbus connection closed by peer'));
        this.onChunk = (chunk) => {
          buf = Buffer.concat([buf, chunk]);
          if (buf.length < 6) return;
          const length = buf.readUInt16BE(4);
          if (buf.length < 6 + length) return;
          this.lastAt = api.now();
          try {
            if (buf.length < 8) throw new Error('Modbus response too short (incomplete MBAP header)');
            this.lastCalls.push({ describe, request: frame.toString('hex'), response: buf.subarray(0, 6 + length).toString('hex') });
            if (this.lastCalls.length > 10) this.lastCalls.shift();
            const code = buf.readUInt8(7);
            const payload = buf.subarray(8, 6 + length);
            if ((code & 0x80) !== 0) throw new Error(`Modbus exception ${payload.readUInt8(0)} for ${describe} (function 0x${(code & 0x7f).toString(16)})`);
            if (fc === SET_ONE) { // the write answer is an echo of address and value, not registers
              if (code !== SET_ONE || buf[6] !== unit || payload.length !== 4 || payload.readUInt16BE(0) !== addr || payload.readUInt16BE(2) !== count) throw new Error('unexpected answer to the wallbox start/stop write');
              finish(resolve, []);
              return;
            }
            const n = payload.readUInt8(0);
            const regs = [];
            for (let i = 0; i < n; i += 2) regs.push(payload.readUInt16BE(1 + i));
            finish(resolve, regs);
          } catch (err) { finish(reject, err); }
        };
        try { this.sock.write(frame); } catch (err) { finish(reject, gone(`Modbus connection lost: ${err.message}`)); }
      });
    }

    // the only write: wallbox start (0) / stop (1), register 42000; the host guard forwards it only inside a command
    startStop(unit, start) {
      if (!Number.isInteger(unit) || unit < 1 || unit > 246 || typeof start !== 'boolean') throw new Error('write refused');
      return this.request(unit, SET_ONE, 42000, start ? 0 : 1, `Wallbox ${start ? 'start' : 'stop'}`);
    }

    ro(unit, addr, count, d) { return this.request(unit, READ_RO, addr, count, d); }
    rw(unit, addr, count, d) { return this.request(unit, READ_RW, addr, count, d); }

    async readPlant() {
      const [grid, pv, alarm5, control] = await Promise.all([
        this.ro(PLANT, 30005, 2, 'Plant Active Power (Grid)'),
        this.ro(PLANT, 30027, 10, 'Plant Alarms 1-4 + PV Power'),
        this.ro(PLANT, 30072, 1, 'Plant Alarm 5'),
        this.rw(PLANT, 40029, 3, 'Plant Remote EMS enable + control mode'),
      ]);
      return {
        gridPowerKw: s32(grid, 0, 1000), // + = import, - = export
        pvPowerKw: s32(pv, 8, 1000),
        alarms: [u16(pv, 0), u16(pv, 1), u16(pv, 2), u16(pv, 3), u16(alarm5, 0)],
        remoteEmsEnable: u16(control, 0),
        operatingMode: u16(control, 2),
      };
    }

    async readInverter(slaveId) {
      const r = await this.ro(slaveId, 30599, 3, 'Inverter ESS power + SOC');
      return { batteryPowerKw: s32(r, 0, 1000), batterySoc: u16(r, 2, 10) }; // + = charging
    }

    async readWallbox(slaveId) {
      const [r, cur, st] = await Promise.all([
        this.ro(slaveId, 32003, 9, 'Wallbox charging power + rated currents'),
        this.rw(slaveId, 42001, 2, 'Wallbox charger output current'),
        this.ro(slaveId, 32000, 1, 'Wallbox system state').catch(() => null), // raw, meaning not verified; never fails the poll
      ]);
      const rated = s32(r, 4, 100);
      const breaker = s32(r, 7, 100);
      return { chargingPowerKw: s32(r, 0, 1000), maxChargeCurrentA: rated && breaker ? Math.min(rated, breaker) : 32, chargeCurrentA: u32(cur, 0, 100), systemState: st ? st[0] : null };
    }
  }

  const W = (kw) => Math.round(kw * 1000);
  // pure: readings -> entity items (same as SigenergyConnector.itemsFor)
  function itemsFor({ plant, inverter, wallbox }, s) {
    const base = { roomId: null, room: s.room || 'No room', channelIndex: 0 };
    const item = (deviceId, field, capability, name, unit, value, attrs) => ({ ...base, deviceId, field, capability, name, unit, value, ...(attrs ? { attrs } : {}) });
    const pv = W(plant.pvPowerKw);
    const grid = W(plant.gridPowerKw);
    const bat = W(inverter.batteryPowerKw);
    const out = [
      item('plant', 'gridPower', 'power', 'Sigenergy grid power', 'W', grid),
      item('plant', 'pvPower', 'power', 'Sigenergy PV power', 'W', pv),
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

  // --- poll loop (chained, never overlapping) ---
  let client = null;
  let cache = [];
  let health = { status: 'unknown', message: '', failures: 0 };
  let lastPollAt = null;
  let inflight = null;
  let timer = null;
  let running = true;

  const report = (s) => api.status({
    health: health.status,
    message: health.message,
    details: { failures: health.failures, lastPollAt, configured: Boolean(s.host) },
    table: { columns: ['describe', 'request', 'response'], rows: (client ? client.lastCalls : []).map((c) => [c.describe, c.request, c.response]) },
  });

  async function poll() {
    const s = api.settings();
    lastPollAt = api.now();
    let publish = true;
    if (!s.host) {
      health = { status: 'unconfigured', message: '', failures: 0 };
      cache = [];
    } else {
      try {
        if (!client || !client.connected) {
          if (client) client.disconnect();
          client = new Client(s.host, s.port);
          await client.connect();
        }
        const [inverter, plant] = await Promise.all([client.readInverter(s.inverterSlaveId), client.readPlant()]);
        let wallbox = null;
        let wbErr = null;
        if (s.wallboxSlaveId) { try { wallbox = await client.readWallbox(s.wallboxSlaveId); } catch (err) { wbErr = err; } }
        if (wbErr) {
          const zero = { chargingPowerKw: 0, chargeCurrentA: 0, maxChargeCurrentA: 0 };
          cache = itemsFor({ plant, inverter, wallbox: zero }, s).map((it) => (it.deviceId === 'wallbox' ? { ...it, available: false } : it));
          health = { status: 'ok', message: `wallbox: ${wbErr.message}`, failures: 0 };
          api.log('warn', `Sigenergy wallbox: ${wbErr.message}`);
        } else {
          cache = itemsFor({ plant, inverter, wallbox }, s);
          health = { status: 'ok', message: '', failures: 0 };
        }
      } catch (err) {
        health = { status: err.connectionFailed ? 'unreachable' : 'error', message: err.message, failures: health.failures + 1 };
        api.log('warn', `Sigenergy: ${err.message}`);
        if (err.connectionFailed && client) { client.disconnect(); client = null; }
        // a restarted module has no cache: never publish a full sync from an empty cache (the host marked the entities unavailable)
        publish = cache.length > 0;
        cache = cache.map((it) => ({ ...it, available: false }));
      }
    }
    report(s);
    if (publish) api.publish(cache, { full: true });
  }

  function pollNow() {
    if (!inflight) inflight = poll().catch((err) => api.log('err', `Sigenergy poll failed: ${err.message}`)).finally(() => { inflight = null; });
    return inflight;
  }

  function schedule() {
    clearTimeout(timer);
    if (!running) return;
    timer = setTimeout(async () => { await pollNow(); schedule(); }, nextPollDelayMs(health.failures, api.settings().pollIntervalSec * 1000));
  }

  api.onSettings(async () => {
    clearTimeout(timer);
    if (client) client.disconnect();
    client = null;
    health = { status: 'unknown', message: '', failures: 0 };
    await pollNow();
    schedule();
  });

  // Arbiter -> SigenergyConnector.send (checks the intervals) -> host.command (guard window) -> here. One frame, no retry.
  api.onCommand(async (a) => {
    const s = api.settings();
    if (!a || a.deviceId !== 'wallbox' || a.channelIndex !== 0 || a.field !== 'charging' || a.capability !== 'switch' || typeof a.value !== 'boolean') throw new Error('not controllable');
    if (s.wallboxControl !== true) throw new Error('wallbox: control is off');
    if (!Number.isInteger(s.wallboxSlaveId) || s.wallboxSlaveId === s.inverterSlaveId) throw new Error('wallbox: no wallbox configured');
    if (!client || !client.connected) throw new Error('No Modbus connection');
    await client.startStop(s.wallboxSlaveId, a.value);
    if (inflight) await inflight;
    await pollNow();
    return { path: a.value ? 'start' : 'stop' };
  });

  pollNow().then(schedule);
};
