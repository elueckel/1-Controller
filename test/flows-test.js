'use strict';
const assert = require('node:assert');
const { powerSlots, counterSlots, hourSlots, fillGaps, Q, SLOT } = require('../lib/history/flows');

const FROM = 900 * 1000; // aligned
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg || ''} ${a} != ${b}`);
const row = (t, w) => ({ t: FROM + t, w });

// constant 1000 W sampled every 60 s over one slot = 250 Wh, split exactly at the slot boundary
let samples = [];
for (let t = 0; t < 2 * SLOT; t += 60) samples.push(row(t, 1000));
let r = powerSlots(samples, FROM, FROM + 2 * SLOT, { holdS: 180 });
assert.strictEqual(r.n, 2);
close(r.wh[0], 250); close(r.wh[1], 250);
assert.deepStrictEqual([...r.has], [1, 1]);
assert.deepStrictEqual([...r.q], [0, 0]);

// a value is held across the slot boundary: one sample 100 s before the end of slot 0 holds up to holdS
r = powerSlots([row(800, 600)], FROM, FROM + 2 * SLOT, { holdS: 180 });
close(r.wh[0], (600 * 100) / 3600); close(r.wh[1], (600 * 80) / 3600);
assert.ok(r.q[0] & Q.GAP && r.q[1] & Q.GAP, 'mostly uncovered slots are flagged GAP');

// longer than holdS is a gap, not zero: no data in slot 1 at all
r = powerSlots([row(0, 500)], FROM, FROM + 2 * SLOT, { holdS: 180 });
assert.strictEqual(r.has[1], 0);
assert.ok(r.q[0] & Q.GAP);

// on-change with a 900 s heartbeat: hold 960 covers the slot
r = powerSlots([row(0, 400), row(900, 400)], FROM, FROM + 2 * SLOT, { holdS: 960 });
close(r.wh[0], 100); assert.strictEqual(r.q[0], 0);

// the sign is split per sample: import and export of the same grid power inside one hour do not cancel
const grid = []; for (let t = 0; t < SLOT; t += 60) grid.push(row(t, t < 450 ? 2000 : -2000));
const imp = powerSlots(grid, FROM, FROM + SLOT, { f: (w) => Math.max(0, w) });
const exp = powerSlots(grid, FROM, FROM + SLOT, { f: (w) => Math.max(0, -w) });
assert.ok(imp.wh[0] > 200 && exp.wh[0] > 200, 'both directions are counted');
close(imp.wh[0] + exp.wh[0], (2000 * SLOT) / 3600);

// counter: linear interpolation across slots; kWh -> Wh
r = counterSlots([{ t: FROM + 450, v: 10 }, { t: FROM + 1350, v: 10.9 }], FROM, FROM + 2 * SLOT, { scale: 1000 });
close(r.wh[0], 450); close(r.wh[1], 450);
assert.deepStrictEqual([...r.has], [1, 1]);
// Wh counter
r = counterSlots([{ t: FROM, v: 100 }, { t: FROM + 900, v: 160 }], FROM, FROM + SLOT, { scale: 1 });
close(r.wh[0], 60);
// reset: counts nothing and is flagged; the step after the reset counts again
r = counterSlots([{ t: FROM, v: 50 }, { t: FROM + 300, v: 2 }, { t: FROM + 900, v: 3 }], FROM, FROM + SLOT, { scale: 1000 });
close(r.wh[0], 1000 * (600 / 600));
assert.ok(r.q[0] & Q.RESET);
// a very long interpolation is approximate
r = counterSlots([{ t: FROM - 8 * 3600, v: 0 }, { t: FROM + SLOT, v: 9 }], FROM, FROM + SLOT, { scale: 1000 });
assert.ok(r.q[0] & Q.APPROX);
// slot without any segment has no data
r = counterSlots([{ t: FROM, v: 1 }, { t: FROM + 100, v: 1.1 }], FROM, FROM + 2 * SLOT);
assert.strictEqual(r.has[1], 0);

// fallback from hour rows: 4 slots, always APPROX; interval coverage lowers the power
const hr = [{ t: FROM, mn: 0, av: 400, mx: 800, n: 30, fv: 400, lv: 400 }];
r = hourSlots(hr, FROM, FROM + 4 * SLOT, { kind: 'power', intervalS: 60 });
close(r.wh[0], (400 * 0.5) / 4);
assert.ok([...r.q].every((x) => x & Q.APPROX));
// grid hour mixing signs: the import part is the average clipped at 0 (documented as rough)
r = hourSlots([{ t: FROM, mn: -500, av: -100, mx: 300, n: 60, fv: 0, lv: 0 }], FROM, FROM + 4 * SLOT, { kind: 'power', f: (w) => Math.max(0, w), intervalS: 60 });
assert.strictEqual(r.wh[0], 0);
// counter hours with baseline
r = hourSlots([{ t: FROM, mn: 11, av: 11.5, mx: 12, n: 2, fv: 11, lv: 12 }], FROM, FROM + 4 * SLOT, { kind: 'counter', scale: 1000, baseline: 10 });
close(r.wh[0], 500); close(r.wh[3], 500);
// reset hour counts 0 and says so
r = hourSlots([{ t: FROM, mn: 1, av: 1, mx: 1, n: 2, fv: 1, lv: 1 }], FROM, FROM + SLOT, { kind: 'counter', baseline: 500 });
assert.strictEqual(r.wh[0], 0); assert.ok(r.q[0] & Q.RESET);

// fillGaps only fills slots without data
const main = powerSlots([row(0, 1000)], FROM, FROM + 2 * SLOT, { holdS: 900 });
const fill = hourSlots([{ t: FROM, mn: 0, av: 100, mx: 100, n: 60, fv: 0, lv: 0 }], FROM, FROM + 2 * SLOT, { kind: 'power', intervalS: 60 });
const before = main.wh[0];
fillGaps(main, fill);
assert.strictEqual(main.wh[0], before);
assert.strictEqual(main.has[1], 1);
close(main.wh[1], 25);
assert.ok(main.q[1] & Q.APPROX);
console.log('flows: ok');
