'use strict';
// Every test/*-test.js must be in the package.json test chain (a script missing from it never runs).
// The chain is `a && b && ...`: it stops at the first failing script, by design (a red script must not be buried).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const chain = require('../package.json').scripts.test.split('&&').map((s) => s.trim());
assert.ok(chain.every((c) => /^node test\/[\w-]+-test\.js$/.test(c)), 'chain is only `node test/<name>-test.js` steps joined by &&');
const inChain = new Set(chain.map((c) => c.replace('node test/', '')));
assert.strictEqual(inChain.size, chain.length, 'no script listed twice');
const onDisk = fs.readdirSync(__dirname).filter((f) => /-test\.js$/.test(f));
for (const f of onDisk) assert.ok(inChain.has(f), `${f} is not in the package.json test chain`);
for (const f of inChain) assert.ok(fs.existsSync(path.join(__dirname, f)), `${f} is in the chain but missing on disk`);
console.log(`chain-test: ok (${chain.length} scripts)`);
