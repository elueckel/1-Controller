'use strict';
// Sanity check only -- this module is a CSS string, nothing to render or
// execute. Confirms the key tokens and component classes survived the copy
// from Advanced Rules' render.js intact.

const assert = require('assert');
const { DESIGN_SYSTEM_CSS } = require('../lib/tools/designSystem');

assert.strictEqual(typeof DESIGN_SYSTEM_CSS, 'string');
assert.ok(DESIGN_SYSTEM_CSS.length > 1000, 'the full stylesheet, not just a token stub');

// --- design tokens (:root custom properties) --------------------------------
for (const token of ['--ink', '--paper', '--surface', '--accent', '--accent-ink', '--muted', '--ok', '--warn', '--err', '--radius', '--shadow', '--font-display', '--font-body', '--font-mono']) {
  assert.ok(DESIGN_SYSTEM_CSS.includes(token), `missing design token ${token}`);
}

// --- component classes -------------------------------------------------------
for (const cls of ['.card', '.btn', '.btn-primary', '.badge', '.chip', '.kpi', '.rail', '.navitem', '.itemrow', '.rulerow', '.fieldset', '.input', '.branch', '.savebar', '.lockrow']) {
  assert.ok(DESIGN_SYSTEM_CSS.includes(cls), `missing component class ${cls}`);
}

console.log('tools-design-system: ok');
