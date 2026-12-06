'use strict';

const assert = require('assert');
const FrostWarning = require('../../lib/climate/weather/FrostWarning');

const config = { thresholdTempC: -1, thresholdHumidityPct: 90, resetTempC: 2 };
const T0 = 1_700_000_000_000;

// --- plain trigger -----------------------------------------------------
let r = FrostWarning.update(config, -4, 92, T0, null);
assert.strictEqual(r.active, true, 'cold and humid triggers');
assert.strictEqual(r.state.triggerTempC, -4);
assert.strictEqual(r.state.triggerHumidityPct, 92);
assert.strictEqual(r.state.triggeredAtMs, T0);

r = FrostWarning.update(config, -4, 80, T0, null);
assert.strictEqual(r.active, false, 'cold but dry does not trigger');

r = FrostWarning.update(config, 5, 95, T0, null);
assert.strictEqual(r.active, false, 'humid but not cold does not trigger');

r = FrostWarning.update(config, -1, 90, T0, null);
assert.strictEqual(r.active, true, 'exactly at both thresholds triggers');

r = FrostWarning.update(config, null, 95, T0, null);
assert.strictEqual(r.active, false, 'missing temperature never triggers from a cold start');

// --- hysteresis: stays active until resetTempC, humidity irrelevant once
// active — and the frozen trigger reason does not track the live reading --
r = FrostWarning.update(config, -2, 95, T0, null);
assert.strictEqual(r.active, true);
assert.strictEqual(r.state.triggerTempC, -2);
r = FrostWarning.update(config, 0, 10, T0 + 1000, r.state); // above threshold, bone dry — still below resetTempC
assert.strictEqual(r.active, true, 'stays active between thresholdTempC and resetTempC regardless of humidity');
assert.strictEqual(r.state.triggerTempC, -2, 'the reason stays frozen at the original trigger reading, not the live one');
assert.strictEqual(r.state.triggeredAtMs, T0, 'triggeredAtMs is not re-stamped while already latched');
r = FrostWarning.update(config, 1.9, 10, T0 + 2000, r.state);
assert.strictEqual(r.active, true, 'still active just under resetTempC');
r = FrostWarning.update(config, 2, 10, T0 + 3000, r.state);
assert.strictEqual(r.active, false, 'clears once temperature reaches resetTempC');
assert.strictEqual(r.state.triggerTempC, null, 'the reason is cleared once the warning resets');

// --- a missing reading holds the current state rather than clearing it -----
r = FrostWarning.update(config, -3, 95, T0, null);
assert.strictEqual(r.active, true);
r = FrostWarning.update(config, null, 95, T0 + 1000, r.state);
assert.strictEqual(r.active, true, 'a missing reading does not clear an active warning');
assert.strictEqual(r.state.triggerTempC, -3, 'the frozen reason survives a tick with a missing reading too');

// --- initialState() (#5, per-warner reset button) — produces identical
// behaviour to passing undefined/null into update() ------------------------
assert.deepStrictEqual(FrostWarning.initialState(), { active: false, triggerTempC: null, triggerHumidityPct: null, triggeredAtMs: null });

const viaUndefined = FrostWarning.update(config, -4, 92, T0, undefined);
const viaNull = FrostWarning.update(config, -4, 92, T0, null);
const viaInitialState = FrostWarning.update(config, -4, 92, T0, FrostWarning.initialState());
assert.deepStrictEqual(viaUndefined, viaNull, 'initialState()-equivalent: undefined and null behave identically');
assert.deepStrictEqual(viaInitialState, viaNull, 'passing FrostWarning.initialState() explicitly behaves identically to null/undefined');

console.log('FrostWarning: all assertions passed');
