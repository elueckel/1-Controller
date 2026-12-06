'use strict';
const assert = require('node:assert');
const { step, releaseValue } = require('../lib/core/hysteresis');

// temperature > 25, hysteresis 2 -> re-arm only at or below 23; dwell 1000 ms
const to = 25;
const rel = releaseValue('>', to, 2);
assert.strictEqual(rel, 23);
assert.strictEqual(releaseValue('>=', to, 2), 23);
assert.strictEqual(releaseValue('<', to, 2), 27);
assert.strictEqual(releaseValue('<=', to, 2), 27);

const run = (s, v, now) => step(s, { holds: v > to, released: v <= rel, now, dwellMs: 1000 });
let r = run(null, 26, 0);
assert.strictEqual(r.fired, false, 'no fire before dwell');
r = run(r.state, 26, 999);
assert.strictEqual(r.fired, false);
r = run(r.state, 26, 1000);
assert.strictEqual(r.fired, true, 'fire at dwell');
assert.strictEqual(r.state.active, true);
r = run(r.state, 26, 5000);
assert.strictEqual(r.fired, false, 'no re-fire while active');
r = run(r.state, 24, 6000);
assert.strictEqual(r.state.active, true, 'still active inside the band');
r = run(r.state, 26, 7000);
assert.strictEqual(r.fired, false);
r = run(r.state, 23, 8000);
assert.strictEqual(r.state.active, false, 're-arm only at to-h');
r = run(r.state, 26, 9000);
assert.strictEqual(r.fired, false);
r = run(r.state, 26, 10000);
assert.strictEqual(r.fired, true);

// condition dropping before dwell resets the timer
r = step(null, { holds: true, now: 0, dwellMs: 1000 });
r = step(r.state, { holds: false, now: 500, dwellMs: 1000 });
assert.strictEqual(r.state.since, null);
// no dwell: fires immediately
assert.strictEqual(step(null, { holds: true, now: 0 }).fired, true);
console.log('hysteresis-test: ok');
