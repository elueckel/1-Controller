'use strict';

const assert = require('assert');
const { WriteBuffer } = require('../lib/history/writeBuffer');

// --- same series, same second: last value wins, no duplicate row -------------
{
  const b = new WriteBuffer();
  b.add('a', 100, 5);
  b.add('a', 100, 7);
  assert.strictEqual(b.size, 1, 'duplicate second must collapse');
  assert.strictEqual(b.drain()[0].v, 7, 'the later value wins');
}

// --- different series in the same second stay separate -----------------------
{
  const b = new WriteBuffer();
  b.add('a', 100, 1);
  b.add('b', 100, 2);
  assert.strictEqual(b.size, 2);
}

// --- fractional timestamps are floored to whole seconds ----------------------
{
  const b = new WriteBuffer();
  b.add('a', 100.9, 1);
  b.add('a', 100.1, 2);
  assert.strictEqual(b.size, 1, 'same second after flooring');
  assert.strictEqual(b.drain()[0].t, 100);
}

// --- drain empties -----------------------------------------------------------
{
  const b = new WriteBuffer();
  b.add('a', 1, 1);
  assert.strictEqual(b.drain().length, 1);
  assert.strictEqual(b.size, 0, 'drain must empty the buffer');
  assert.strictEqual(b.drain().length, 0, 'draining twice yields nothing');
}

// --- overflow drops the oldest, never grows without bound --------------------
{
  const b = new WriteBuffer({ maxEntries: 3 });
  for (let t = 1; t <= 5; t++) b.add('a', t, t);
  assert.strictEqual(b.size, 3, 'buffer must stay at its cap');
  assert.strictEqual(b.droppedTotal, 2, 'drops must be counted, not silent');
  assert.deepStrictEqual(b.drain().map((r) => r.t), [3, 4, 5], 'the newest survive');
}

// --- a failed write must not lose the rows -----------------------------------
{
  const b = new WriteBuffer();
  b.add('a', 1, 10);
  b.add('a', 2, 20);
  const rows = b.drain();
  // ... pretend the database write threw here ...
  b.add('a', 3, 30); // new values keep arriving meanwhile
  b.restore(rows);
  assert.strictEqual(b.size, 3, 'restored rows come back alongside new ones');
  const byT = new Map(b.drain().map((r) => [r.t, r.v]));
  assert.deepStrictEqual([byT.get(1), byT.get(2), byT.get(3)], [10, 20, 30]);
}

// --- restore must not overwrite a newer reading for the same second ----------
{
  const b = new WriteBuffer();
  b.add('a', 1, 10);
  const rows = b.drain();
  b.add('a', 1, 99); // a fresher value for that same second arrived
  b.restore(rows);
  assert.strictEqual(b.size, 1);
  assert.strictEqual(b.drain()[0].v, 99, 'the newer value must survive a restore');
}

// --- the key separator is a real NUL escape and keys round-trip --------------
{
  const b = new WriteBuffer();
  b.add('a', 1, 1);
  b.add('a\u0000', 1, 2); // a series key that merely starts like another must not collide
  b.add('a', 1, 3);
  assert.strictEqual(b.size, 2);
  const rows = b.drain();
  assert.deepStrictEqual(rows.map((r) => [r.seriesKey, r.t, r.v]), [['a\u0000', 1, 2], ['a', 1, 3]]);
  b.restore(rows);
  assert.strictEqual(b.size, 2);
  assert.ok(!require('fs').readFileSync(require.resolve('../lib/history/writeBuffer')).includes(0), 'no literal NUL bytes in the source');
  assert.ok(require('fs').readFileSync(require.resolve('../lib/history/writeBuffer'), 'utf8').includes('\\u0000'), 'separator written as an escape');
}

console.log('write-buffer-test: ok');
