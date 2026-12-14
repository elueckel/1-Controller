'use strict';

/**
 * Minimal Modbus TCP client (node:net), no dependencies. READ-ONLY except ONE owner-approved write
 * (2026-12-09, CLAUDE.md rule 4): writeSingleRegister, wallbox start/stop (register 42000, 0x06). Add no other write primitive.
 *
 * Sigenergy swaps the usual function codes:
 *   0x03 reads READ-ONLY registers, 0x04 reads READ-WRITE registers.
 */

const net = require('net');

const FUNCTION = { READ_RO: 0x03, READ_RW: 0x04, WRITE_SINGLE: 0x06 };
const WALLBOX_START_STOP = 42000; // AC charger: 0 = start, 1 = stop (the only register this client may write)

const MAX_DEBUG_CALLS = 10;
const REQUEST_TIMEOUT_MS = 5000;
// Device wants >= 1000 ms between requests: one request in flight, sequential queue.
const REQUEST_GAP_MS = 1000;

function buildMbapFrame(transactionId, unitId, pdu) {
	const header = Buffer.alloc(7);
	header.writeUInt16BE(transactionId, 0);
	header.writeUInt16BE(0, 2); // protocol id, always 0
	header.writeUInt16BE(pdu.length + 1, 4); // length = PDU + unit byte
	header.writeUInt8(unitId, 6);
	return Buffer.concat([header, pdu]);
}

function buildReadPdu(functionCode, addr, count) {
	const pdu = Buffer.alloc(5);
	pdu.writeUInt8(functionCode, 0);
	pdu.writeUInt16BE(addr, 1);
	pdu.writeUInt16BE(count, 3);
	return pdu;
}

// Splits one complete MBAP+PDU frame; payload = PDU without the function code
// (exception: the code byte, read: register bytes, write: echo).
function parseFrame(buffer) {
	if (buffer.length < 8) throw new Error('Modbus response too short (incomplete MBAP header)');
	const transactionId = buffer.readUInt16BE(0);
	const length = buffer.readUInt16BE(4);
	const unitId = buffer.readUInt8(6);
	const functionCode = buffer.readUInt8(7);
	const payload = buffer.subarray(8, 6 + length); // 6 = header bytes before the unit id
	return { transactionId, unitId, functionCode, payload };
}

// Exception response: function code has bit 0x80, the only payload byte is the exception code.
function isExceptionFunctionCode(functionCode) {
	return (functionCode & 0x80) !== 0;
}

function decodeReadResponsePayload(payload) {
	const byteCount = payload.readUInt8(0);
	const data = payload.subarray(1, 1 + byteCount);
	const registers = [];
	for (let i = 0; i < byteCount; i += 2) registers.push(data.readUInt16BE(i));
	return registers;
}

// --- decode helpers: registers[] is 0-indexed from the block start ---

function decodeU16(registers, index, gain = 1) {
	return registers[index] / gain;
}

function decodeS16(registers, index, gain = 1) {
	const raw = registers[index];
	const signed = raw >= 0x8000 ? raw - 0x10000 : raw;
	return signed / gain;
}

// Two registers, high word first.
function decodeU32(registers, index, gain = 1) {
	const value = (registers[index] << 16 >>> 0) + registers[index + 1];
	return value / gain;
}

function decodeS32(registers, index, gain = 1) {
	const raw = (registers[index] << 16 >>> 0) + registers[index + 1];
	const signed = raw >= 0x80000000 ? raw - 0x100000000 : raw;
	return signed / gain;
}

class ModbusClient {
	constructor({ host, port, gapMs = REQUEST_GAP_MS, timeoutMs = REQUEST_TIMEOUT_MS }) {
		this.host = host;
		this.port = port;
		this.gapMs = gapMs;
		this.timeoutMs = timeoutMs;
		this.socket = null;
		this.connected = false;
		this.nextTransactionId = 1;
		this.lastRequestAt = 0;
		this.queue = Promise.resolve();
		// Debug trail for the web page: request/response hex per call, capped.
		this.lastCalls = [];
	}

	_recordCall(entry) {
		this.lastCalls.push(entry);
		if (this.lastCalls.length > MAX_DEBUG_CALLS) this.lastCalls.shift();
	}

	connect() {
		return new Promise((resolve, reject) => {
			const socket = net.createConnection({ host: this.host, port: this.port });
			const onError = (err) => {
				clearTimeout(connectTimer);
				socket.destroy();
				const wrapped = new Error(`Modbus connection to ${this.host}:${this.port} failed: ${err.message}`);
				wrapped.connectionFailed = true;
				reject(wrapped);
			};
			const connectTimer = setTimeout(() => onError(new Error('connect timeout')), this.timeoutMs);
			socket.once('error', onError);
			socket.once('connect', () => {
				clearTimeout(connectTimer);
				socket.removeListener('error', onError);
				socket.on('error', () => {}); // later errors show up as the next request's timeout
				socket.setKeepAlive(true, 10000);
				socket.setNoDelay(true);
				// Peer closed the connection: mark disconnected and abort the waiting request at once.
				const onClosed = () => {
					if (this.socket !== socket) return;
					this.connected = false;
					this.socket = null;
					if (this._pendingAbort) this._pendingAbort();
				};
				socket.on('close', onClosed);
				socket.on('end', onClosed);
				this.socket = socket;
				this.connected = true;
				resolve();
			});
		});
	}

	disconnect() {
		if (this.socket) this.socket.destroy();
		this.socket = null;
		this.connected = false;
	}

	// One request at a time through a queue (see REQUEST_GAP_MS).
	_send(unitId, pdu, describe) {
		this.queue = this.queue.then(() => this._sendNow(unitId, pdu, describe), () => this._sendNow(unitId, pdu, describe));
		return this.queue;
	}

	async _sendNow(unitId, pdu, describe) {
		if (!this.socket || !this.connected) {
			const err = new Error('No Modbus connection');
			err.connectionFailed = true;
			throw err;
		}
		const wait = this.gapMs - (Date.now() - this.lastRequestAt);
		if (wait > 0) await new Promise((r) => setTimeout(r, wait));
		if (!this.socket || !this.connected) {
			const err = new Error('Modbus connection closed by peer');
			err.connectionFailed = true;
			throw err;
		}

		const transactionId = (this.nextTransactionId = (this.nextTransactionId % 0xffff) + 1);
		const frame = buildMbapFrame(transactionId, unitId, pdu);

		return new Promise((resolve, reject) => {
			let settled = false;
			let responseBuffer = Buffer.alloc(0);

			const finish = (fn, arg) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				this._pendingAbort = null;
				// socket is null if disconnect() ran while this request was waiting
				if (this.socket) {
					this.socket.removeListener('data', onData);
					this.socket.removeListener('error', onSocketError);
				}
				fn(arg);
			};

			const timer = setTimeout(() => {
				const err = new Error(`Modbus request to ${this.host}:${this.port} (${describe}) timed out after ${this.timeoutMs} ms`);
				err.connectionFailed = true;
				finish(reject, err);
				// ponytail: a late answer would be read as the next request's; drop the socket instead of matching transaction ids
				this.disconnect();
			}, this.timeoutMs);

			const onSocketError = (err) => {
				const wrapped = new Error(`Modbus connection to ${this.host}:${this.port} lost: ${err.message}`);
				wrapped.connectionFailed = true;
				finish(reject, wrapped);
			};

			const onData = (chunk) => {
				responseBuffer = Buffer.concat([responseBuffer, chunk]);
				if (responseBuffer.length < 6) return; // MBAP length field incomplete
				const length = responseBuffer.readUInt16BE(4);
				if (responseBuffer.length < 6 + length) return; // wait for the rest of the frame
				this.lastRequestAt = Date.now();
				try {
					const frameResult = parseFrame(responseBuffer);
					this._recordCall({
						describe,
						request: frame.toString('hex'),
						response: responseBuffer.subarray(0, 6 + length).toString('hex')
					});
					if (isExceptionFunctionCode(frameResult.functionCode)) {
						const exceptionCode = frameResult.payload.readUInt8(0);
						throw new Error(`Modbus exception ${exceptionCode} for ${describe} (function 0x${(frameResult.functionCode & 0x7f).toString(16)})`);
					}
					finish(resolve, frameResult);
				} catch (err) {
					finish(reject, err);
				}
			};

			this._pendingAbort = () => {
				const err = new Error('Modbus connection closed by peer');
				err.connectionFailed = true;
				finish(reject, err);
			};
			this.socket.on('data', onData);
			this.socket.on('error', onSocketError);
			this.socket.write(frame);
		});
	}

	async readRegisters(functionCode, unitId, addr, count, describe) {
		const pdu = buildReadPdu(functionCode, addr, count);
		const { payload } = await this._send(unitId, pdu, describe || `read ${addr}x${count}`);
		return decodeReadResponsePayload(payload);
	}

	// The ONLY write primitive. Everything but the wallbox start/stop frame throws before a frame is built. No retry: a failed write is reported, never repeated.
	async writeSingleRegister(unitId, addr, value, describe) {
		if (!Number.isInteger(unitId) || unitId < 1 || unitId > 246) throw new Error('write refused: unit id');
		if (addr !== WALLBOX_START_STOP) throw new Error('write refused: register');
		if (value !== 0 && value !== 1) throw new Error('write refused: value');
		const pdu = Buffer.alloc(5);
		pdu.writeUInt8(FUNCTION.WRITE_SINGLE, 0);
		pdu.writeUInt16BE(addr, 1);
		pdu.writeUInt16BE(value, 3);
		const r = await this._send(unitId, pdu, describe || `write ${addr}=${value}`);
		if (r.functionCode !== FUNCTION.WRITE_SINGLE || r.unitId !== unitId || r.payload.length !== 4 || r.payload.readUInt16BE(0) !== addr || r.payload.readUInt16BE(2) !== value) throw new Error('unexpected answer to the wallbox start/stop write');
		return { echoed: true };
	}

	readReadOnly(unitId, addr, count, describe) {
		return this.readRegisters(FUNCTION.READ_RO, unitId, addr, count, describe);
	}

	readReadWrite(unitId, addr, count, describe) {
		return this.readRegisters(FUNCTION.READ_RW, unitId, addr, count, describe);
	}

	// --- register blocks per device ---

	// Plant slave id is fixed (247); inverter and wallbox ids are configured.
	async readPlant() {
		const PLANT_SLAVE_ID = 247;
		const [grid, alarmsAndPv, alarm5, control] = await Promise.all([
			this.readReadOnly(PLANT_SLAVE_ID, 30005, 2, 'Plant Active Power (Grid)'),
			this.readReadOnly(PLANT_SLAVE_ID, 30027, 10, 'Plant Alarms 1-4 + PV Power'),
			this.readReadOnly(PLANT_SLAVE_ID, 30072, 1, 'Plant Alarm 5'),
			this.readReadWrite(PLANT_SLAVE_ID, 40029, 3, 'Plant Remote EMS enable + control mode')
		]);
		return {
			// + = import, - = export (already the target convention)
			gridPowerKw: decodeS32(grid, 0, 1000),
			pvPowerKw: decodeS32(alarmsAndPv, 8, 1000), // 30035-30036, offset 8 in the 30027 block
			alarms: [
				decodeU16(alarmsAndPv, 0), // 30027
				decodeU16(alarmsAndPv, 1), // 30028
				decodeU16(alarmsAndPv, 2), // 30029
				decodeU16(alarmsAndPv, 3), // 30030
				decodeU16(alarm5, 0) // 30072
			],
			remoteEmsEnable: decodeU16(control, 0), // 40029
			operatingMode: decodeU16(control, 2) // 40031
		};
	}

	async readInverter(slaveId) {
		const regs = await this.readReadOnly(slaveId, 30599, 3, 'Inverter ESS power + SOC');
		return {
			// + = charging, - = discharging
			batteryPowerKw: decodeS32(regs, 0, 1000), // 30599-30600
			batterySoc: decodeU16(regs, 2, 10) // 30601
		};
	}

	async readWallbox(slaveId) {
		const [regs, currentRegs, stateRegs] = await Promise.all([
			// 32003-04 charging power S32/1000, 32007-08 rated current S32/100,
			// 32010-11 input breaker rated current S32/100 (9 registers in total)
			this.readReadOnly(slaveId, 32003, 9, 'Wallbox charging power + rated currents'),
			// 42001 is read-write: returns the currently set charge current
			this.readReadWrite(slaveId, 42001, 2, 'Wallbox charger output current'),
			// 32000 charger system state, kept raw (meaning not verified on a device); optional, never fails the poll
			this.readReadOnly(slaveId, 32000, 1, 'Wallbox system state').catch(() => null)
		]);
		const ratedCurrentA = decodeS32(regs, 4, 100); // 32007-32008
		const breakerRatedCurrentA = decodeS32(regs, 7, 100); // 32010-32011
		return {
			chargingPowerKw: decodeS32(regs, 0, 1000), // 32003-32004
			ratedCurrentA,
			breakerRatedCurrentA,
			// Max current = the smaller of the two rated currents (32 A if either is 0).
			maxChargeCurrentA: ratedCurrentA && breakerRatedCurrentA ? Math.min(ratedCurrentA, breakerRatedCurrentA) : 32,
			chargeCurrentA: decodeU32(currentRegs, 0, 100), // 42001-42002
			systemState: stateRegs ? stateRegs[0] : null
		};
	}
}

module.exports = {
	ModbusClient,
	FUNCTION,
	WALLBOX_START_STOP,
	buildMbapFrame,
	buildReadPdu,
	parseFrame,
	isExceptionFunctionCode,
	decodeReadResponsePayload,
	decodeU16,
	decodeS16,
	decodeU32,
	decodeS32
};
