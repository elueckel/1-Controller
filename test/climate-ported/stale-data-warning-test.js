'use strict';

const assert = require('assert');
const StaleDataWarning = require('../../lib/climate/weather/StaleDataWarning');

const config = { thresholdMin: 10 };

assert.strictEqual(StaleDataWarning.update(config, Date.now(), Date.now()).active, false, 'fresh data is not stale');
assert.strictEqual(StaleDataWarning.update(config, Date.now() - 5 * 60000, Date.now()).active, false, 'below threshold is not stale');
assert.strictEqual(StaleDataWarning.update(config, Date.now() - 15 * 60000, Date.now()).active, true, 'past threshold is stale');
assert.strictEqual(StaleDataWarning.update(config, null, Date.now()).active, false, 'no data yet is not treated as stale');

console.log('StaleDataWarning: all assertions passed');
