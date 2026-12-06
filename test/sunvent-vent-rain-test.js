'use strict';
// Ventilation: an area without a rain detector is listed as missing (a hint, never a requirement), the browser asks once
// before starter rules are made without one, and a single detector is pre-selected in a NEW draft. Fake clock, in-memory DB, no device.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const i18n = require('../lib/core/i18n');
const { mkVentWorld } = require('./fixtures/vent-world');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const missing = (w) => w.climate.sunventView().vent.missing;

{
  const w = mkVentWorld({ max24h: 22 }).setup({});
  assert.ok(missing(w).includes('rain'), 'no rain detector in the area');
  const w2 = mkVentWorld({ max24h: 22 });
  w2.set({ max24h: 22 });
  w2.setup({ rainEntityId: w2.ids().rain });
  assert.ok(w2.ids().rain && !missing(w2).includes('rain'), 'detector chosen');
  assert.deepStrictEqual(missing(mkVentWorld({ max24h: 22 }).setup(null)), ['room'], 'no area: only the room');
}

{ // starter rules without a rain detector still work (3 rules)
  const rw = mkVentWorld();
  const { climate, registry, db, bus, clock } = rw;
  i18n.init(db);
  Object.assign(climate, { ruleStore: new RuleStore({ db, bus, now: () => clock.t }), groups: new Groups({ db, registry }), notify: new Notify({ db }) });
  const shutter = (d, name) => ({ deviceId: d, channelIndex: 1, field: 'level', capability: 'shutter', name, unit: '', room: 'Wintergarten', value: 0, available: true, attrs: {} });
  registry.sync('hmx', [shutter('S1', 'Fenster oben'), shutter('B1', 'Fenster unten')]);
  rw.setup({}, { max24h: 31 });
  const made = climate.createVentRules('v', { topEntityIds: [registry.idFor('hmx', 'S1', 1, 'level')], bottomEntityIds: [registry.idFor('hmx', 'B1', 1, 'level')], positions: { topClosed: 100, topHalf: 40, topOpen: 0, bottomClosed: 100, bottomOpen: 0 } });
  assert.strictEqual(made.rules.length, 3);
  assert.ok(made.rules.every((r) => r.enabled === false), 'all created switched off');
}

for (const k of ['missing.rain', 'dlg.noRain', 'dlg.noRainOk', 'dlg.needNoRainOk', 'f.rainEntityIdHint']) {
  const key = `sunvent.vent.${k}`;
  const de = i18n.t('de', key);
  const en = i18n.t('en', key);
  assert.ok(de !== key && en !== key && de !== en, key);
  assert.ok(!/Entity|Release|Override/.test(de + en), key);
}
assert.ok(/offen/.test(i18n.t('de', 'sunvent.vent.missing.rain')) && /open/.test(i18n.t('en', 'sunvent.vent.missing.rain')));
assert.ok(/^Empfohlen/.test(i18n.t('de', 'sunvent.vent.f.rainEntityIdHint')) && /^Recommended/.test(i18n.t('en', 'sunvent.vent.f.rainEntityIdHint')));

const src = read('lib/web/admin-static/sunvent.mjs');
assert.ok(src.includes('rains.length === 1') && src.includes("'noRain'") && src.includes('needNoRainOk'));
console.log('sunvent-vent-rain-test: ok');
