'use strict';
const assert = require('assert');
const { AUTHOR, LICENSE_NAME, LICENSE_URL, LICENSE_FULL_TEXT } = require('../lib/tools/legal');

assert.strictEqual(AUTHOR, 'Enno Lueckel');
assert.strictEqual(LICENSE_NAME, 'PolyForm Noncommercial License 1.0.0');
assert.strictEqual(LICENSE_URL, 'https://polyformproject.org/licenses/noncommercial/1.0.0');

assert.strictEqual(typeof LICENSE_FULL_TEXT, 'string');
assert.ok(LICENSE_FULL_TEXT.length > 1000, 'the full license text, not a stub');
// Anchor phrases against corruption during the copy.
assert.ok(LICENSE_FULL_TEXT.includes('Noncommercial Purposes'));
assert.ok(LICENSE_FULL_TEXT.includes('https://polyformproject.org/licenses/noncommercial/1.0.0'));
assert.ok(LICENSE_FULL_TEXT.includes('As far as the law allows, the software comes as is'));
assert.ok(LICENSE_FULL_TEXT.startsWith('# Polyform Noncommercial License 1.0.0'));

console.log('tools-legal: ok');
