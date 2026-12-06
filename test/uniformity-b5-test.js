'use strict';
// Uniformity batch 5: danger on delete buttons, aria-labels per zone row, one `?` per help key (data-help on the section), actions after the fold.
const assert = require('node:assert');
const { heatingPage } = require('../lib/climate/pages');
const { DEFAULTS } = require('../lib/climate/signals');
const { aiPage } = require('../lib/web/aiApi');
const i18n = require('../lib/core/i18n');

const settings = JSON.parse(JSON.stringify({ ...DEFAULTS, enabled: false, mode: 'comfort' }));
const zones = [{ id: 'z1', name: 'Wohnzimmer', target: 21, statusText: '', reasonText: '' }];
for (const lang of ['de', 'en']) {
  const h = heatingPage({ settings, signals: [], zones, inputInfo: {} }, lang);
  assert.ok(/<button type="button" class="danger" data-del="z1" aria-label="[^"]+: Wohnzimmer">/.test(h), `${lang}: zone delete is danger with a row label`);
  assert.ok(/data-edit="z1" aria-label="[^"]+: Wohnzimmer"/.test(h) && /data-resume="z1" aria-label="[^"]+: Wohnzimmer"/.test(h), `${lang}: edit/resume row labels`);
  assert.ok(/<section class="card" id="c-zones" data-help="page.climate.heating"><h2>[^<]*<\/h2>\s*<p class="hint">/.test(h), `${lang}: zones card carries the page key on the section, no second ?`);
  const meaning = h.split('id="c-meaning"')[1].split('</section>')[0];
  assert.ok(meaning.indexOf('id="save-th"') > meaning.indexOf('<details'), `${lang}: save sits after the Erweitert fold`);
  assert.ok(/id="g-note" class="ac-status info"><svg/.test(h), `${lang}: status line has an icon`);
  const ai = aiPage({ entities: [], groups: [], variables: [] }, lang, { enabled: false, ready: false }, '/ai-settings');
  assert.ok(/id="aistatus" class="ac-status info" role="status"><svg[\s\S]*?<\/svg><span>/.test(ai), `${lang}: ai status icon + span`);
  assert.ok(/id="usage-card" data-help="page.system.ai"/.test(ai), `${lang}: ai usage card dedupe`);
}
assert.ok(i18n.t('de', 'aria.resume', { name: 'X' }) !== i18n.t('en', 'aria.resume', { name: 'X' }));
console.log('uniformity-b5: ok');
