'use strict';
// Regression (0.2.26): sunvent.mjs called initSim() before `const cards` was declared; initSim calls the getter once during init, so the browser
// stopped the whole module with a temporal-dead-zone error and /sunvent stayed empty. Node cannot run the module (no DOM), so pin the order.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'web', 'admin-static', 'sunvent.mjs'), 'utf8');
const iCards = src.search(/^const cards = new Map\(/m);
const iInit = src.search(/^const sim = initSim\(/m);
assert.ok(iCards >= 0 && iInit >= 0, 'both declarations exist');
assert.ok(iCards < iInit, 'cards is declared before initSim() runs');
// every top-level const/let used by the getter passed to initSim must be declared above it
for (const name of ['cards']) assert.ok(src.slice(0, iInit).includes(`const ${name} `), `${name} declared above initSim`);
console.log('sunvent-module-order-test: ok');
