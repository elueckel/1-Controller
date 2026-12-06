'use strict';
// Boolean entities in the rule editor: words instead of raw true/false (pure helpers of rules-model.mjs), old values and the catalogue.
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const dir = path.join(__dirname, '../lib/web/admin-static');
(async () => {
  const m = await import(pathToFileURL(path.join(dir, 'rules-model.mjs')).href);
  const DE = (await import(pathToFileURL(path.join(dir, '../app/i18n-de.mjs')).href)).default;
  const EN = (await import(pathToFileURL(path.join(dir, '../app/i18n-en.mjs')).href)).default;

  const warn = m.boolWords({ capability: 'alarm', state: { value: false } });
  assert.deepStrictEqual(warn, { on: 'rules.bool.warn.on', off: 'rules.bool.warn.off' });
  assert.strictEqual(m.boolWords({ capability: 'switch' }).on, 'rules.bool.onoff.on');
  assert.strictEqual(m.boolWords({ capability: 'battery' }).on, 'rules.bool.low.on');
  assert.strictEqual(m.boolWords({ capability: 'signal', state: { value: true } }).on, 'rules.bool.yesno.on');
  assert.strictEqual(m.boolWords({ capability: 'temperature', state: { value: 3 } }), null);
  assert.strictEqual(m.boolWords(null), null);

  // stored true/false (boolean or string) select the matching entry; unknown values stay visible
  for (const [cur, value, extra] of [[true, 'true', null], ['true', 'true', null], [false, 'false', null], ['false', 'false', null], [undefined, '', null], ['', '', null], ['maybe', 'maybe', 'maybe'], [3, '3', '3']]) {
    const c = m.boolChoices(warn, cur);
    assert.deepStrictEqual([c.value, c.extra], [value, extra], String(cur));
    assert.deepStrictEqual(c.options.map((o) => o[0]), ['true', 'false']);
  }
  // the chip uses the same words; non-booleans fall back to the plain text
  assert.strictEqual(m.boolNowKey(warn, false), 'rules.bool.warn.off');
  assert.strictEqual(m.boolNowKey(warn, true), 'rules.bool.warn.on');
  assert.strictEqual(m.boolNowKey(warn, 5), null);
  assert.strictEqual(m.boolNowKey(null, true), null);

  // applying the select keeps the stored shape: true/false booleans, an untouched unknown value is kept
  const f = m.fieldsOf('conditions', { kind: 'device', entityId: 'x', op: '=', value: false }).find((x) => x.key === 'value');
  assert.strictEqual(m.applyField({ kind: 'device', entityId: 'x', op: '=', value: false }, f, 'true').value, true);
  assert.strictEqual(m.applyField({ kind: 'device', entityId: 'x', op: '=', value: 'maybe' }, f, 'maybe').value, 'maybe');

  for (const k of Object.values(warn).concat(['rules.bool.low.on', 'rules.bool.low.off', 'rules.bool.onoff.on', 'rules.bool.onoff.off', 'rules.bool.yesno.on', 'rules.bool.yesno.off'])) {
    assert.ok(DE[k] && EN[k] && DE[k] !== EN[k], `catalogue ${k}`);
  }
  console.log('rules-bool-words-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
