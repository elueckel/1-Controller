'use strict';
// Rule-run outcome icon/text on /log: pure outcomeOf logic, the row markup in log.mjs and DE/EN catalogue parity.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const i18n = require('../lib/core/i18n');
(async () => {
  const { outcomeOf, outcomeTitle, GLYPH } = await import('../lib/web/admin-static/log-outcome.mjs');
  const row = (n, m, detail, verdict = 'fired') => ({ verdict, title: `Ausgeführt, ${n} von ${m} Aktionen`, detail });
  const t = (k) => ({ 'log.outcome.partial': 'Teilweise', 'log.outcome.failed': 'Fehlgeschlagen' })[k];
  assert.strictEqual(outcomeOf(row(2, 2, 'Auslöser: Zeit 06:00 · Licht → ein [A: acked; B: echoed] · Meldung: hi · Bedingungen: x')), 'ok');
  const bad = row(1, 1, 'Auslöser: Zeit 06:00 · Hue-Szene aktivieren [Funkeln Gold (WiGa und WZ): failed (unknown entity)] · Bedingungen: x');
  assert.strictEqual(outcomeOf(bad), 'failed');
  assert.strictEqual(outcomeTitle(bad, t), 'Fehlgeschlagen, 0 von 1 Aktionen');
  const mixed = row(2, 2, 'Auslöser: Zeit · Licht → ein [A: acked] · Rollo → 0% [B: failed (x)]');
  assert.strictEqual(outcomeOf(mixed), 'partial');
  assert.strictEqual(outcomeTitle(mixed, t), 'Teilweise, 1 von 2 Aktionen');
  assert.strictEqual(outcomeOf(row(1, 1, 'Auslöser: Zeit · Licht [A: acked; B: failed (x)]')), 'partial'); // one lamp of a group
  assert.strictEqual(outcomeOf(row(1, 1, 'Auslöser: Zeit · Licht [A: skipped: restart pass]')), 'partial'); // muted
  assert.strictEqual(outcomeOf(row(0, 1, 'Auslöser: Zeit')), 'failed'); // threw: own error row
  assert.strictEqual(outcomeOf(row(0, 0, 'Auslöser: Zeit')), 'ok'); // no action is no error
  assert.strictEqual(outcomeOf({ verdict: 'denied', title: 'Bedingung nicht erfüllt' }), null);
  assert.strictEqual(outcomeTitle(row(1, 1, 'Auslöser: Zeit · Licht [A: acked]'), t), 'Ausgeführt, 1 von 1 Aktionen');
  assert.deepStrictEqual(Object.keys(GLYPH).sort(), ['failed', 'ok', 'partial']);
  const src = fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/log.mjs'), 'utf8');
  assert.ok(/aria-label/.test(src) && /GLYPH\[o\.state\]/.test(src) && /title: name/.test(src) && !src.includes('innerHTML'));
  const cat = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  for (const k of ['ok', 'partial', 'failed']) { assert.ok(cat.de[`log.outcome.${k}`] && cat.en[`log.outcome.${k}`]); assert.notStrictEqual(cat.de[`log.outcome.${k}`], cat.en[`log.outcome.${k}`]); }
  assert.ok(fs.readFileSync(path.join(__dirname, '../lib/web/admin-static/admin.css'), 'utf8').includes('.outcome.partial'));
  console.log('log-outcome-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
