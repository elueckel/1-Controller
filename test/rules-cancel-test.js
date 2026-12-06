'use strict';
// Rule editor: a visible Cancel button next to Save (discard with confirm, back to the list).
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const page = fs.readFileSync(path.join(root, 'lib/web/rulesPage.js'), 'utf8');
const mjs = fs.readFileSync(path.join(root, 'lib/web/admin-static/rules-editor.mjs'), 'utf8');
assert.ok(/id="save"[^>]*>.*?<\/button><button type="button" id="cancel">\$\{E\('rules\.ui\.cancel'\)\}<\/button>/s.test(page), 'cancel button follows save');
assert.ok(mjs.includes("$('#cancel').addEventListener('click'") && /#cancel'[^\n]*discardOk\(\)/.test(mjs), 'cancel asks before discarding');
(async () => {
  const de = (await import('../lib/web/app/i18n-de.mjs')).default || (await import('../lib/web/app/i18n-de.mjs'));
  const en = (await import('../lib/web/app/i18n-en.mjs')).default || (await import('../lib/web/app/i18n-en.mjs'));
  const get = (m) => (m.default || m)['rules.ui.cancel'] || (m.CAT || m.cat || {})['rules.ui.cancel'];
  assert.ok(get(de) && get(en) && get(de) !== get(en), 'catalogue de/en');
  console.log('rules-cancel-test: ok');
})();
