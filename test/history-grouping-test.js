'use strict';
// Long value lists on /history are grouped by room (optgroup), sorted, ungrouped labels stay on top; the selection survives.
const assert = require('node:assert');
const { groupedOptions } = require('../lib/history/routes');

const list = [['a', 'Küche / Wandthermostat'], ['b', 'Heizungskeller / Sigenergy PV power'], ['c', 'Sonneneinstrahlung jetzt'], ['d', 'Heizungskeller / Sigenergy grid power'], ['e', 'No room / <b>x</b>']];
const h = groupedOptions(list, 'd');
assert.ok(h.startsWith('<option value="c">Sonneneinstrahlung jetzt</option>'), 'ungrouped first');
assert.ok(h.indexOf('label="Heizungskeller"') < h.indexOf('label="Küche"'), 'rooms sorted');
assert.ok(h.indexOf('grid power') < h.indexOf('PV power'), 'values sorted inside a room');
assert.ok(h.includes('<option value="d" selected>Sigenergy grid power</option>'), 'selection kept, room prefix stripped');
assert.ok(!h.includes('<b>'), 'escaped');
assert.strictEqual((h.match(/<option/g) || []).length, 5, 'nothing lost');
console.log('history-grouping: ok');
