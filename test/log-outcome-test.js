'use strict';
// Rule-run outcome icon/text on /log: pure outcomeOf logic, the row markup in log.mjs and DE/EN catalogue parity.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const i18n = require('../lib/core/i18n');
(async () => {
  const { commandLine, outcomeOf, outcomeTitle, GLYPH } = await import('../lib/web/admin-static/log-outcome.mjs');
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
  // command rows: plain text with device and source
  const KNOWN = new Set(['log.cmd.echoed', 'log.cmd.skipped', 'log.by', 'log.by.rule', 'log.by.device', 'log.by.chat', 'log.by.app', 'log.by.admin', 'source.rule', 'source.lighting', 'source.manual', 'cmd.hint.scene']);
  const ct = (k, p) => (KNOWN.has(k) ? k + JSON.stringify(p || {}) : k);
  const cmd = (o) => commandLine({ src: 'command', verdict: 'echoed', entityId: 'u1', entityName: 'Flurlicht', ...o }, ct);
  const who = (w) => `log.by${JSON.stringify({ who: w })}`;
  const ruled = cmd({ source: 'rule', actor: 'r-uuid', ruleName: 'Abend', code: 'reason.admin', title: 'set in admin' });
  assert.strictEqual(ruled.main, 'log.cmd.echoed{"device":"Flurlicht"}');
  assert.deepStrictEqual(ruled.sub, [who('log.by.rule{"name":"Abend"}')]);
  assert.deepStrictEqual(cmd({ source: 'rule', actor: 'r-uuid', title: '' }).sub, [who('source.rule{}')]);
  assert.deepStrictEqual(cmd({ source: 'manual', actor: 'device', code: 'reason.device', title: 'changed at the device', hint: { kind: 'scene', name: 'S' } }).sub,
    [who('log.by.device{"name":"device"}'), 'cmd.hint.scene{"name":"S"}']);
  for (const [actor, code, k] of [['Anna (chat)', 'reason.chat', 'chat'], ['Anna', 'reason.app', 'app'], ['Anna', 'reason.admin', 'admin']]) {
    assert.deepStrictEqual(cmd({ source: 'manual', actor, code, title: 'x' }).sub, [who(`log.by.${k}{"name":"Anna"}`)]);
  }
  assert.deepStrictEqual(cmd({ source: 'lighting', actor: 'lighting:a1', title: 'dark' }).sub, [who('source.lighting{}'), 'dark']);
  assert.deepStrictEqual(cmd({ source: 'manual', actor: 'Anna', verdict: 'skipped', title: 'skipped: why' }).sub, [who('source.manual{} (Anna)'), 'skipped: why']);
  assert.strictEqual(cmd({ entityName: undefined }).main, 'log.cmd.echoed{"device":"u1"}');
  assert.strictEqual(cmd({ verdict: 'odd' }).main, 'Flurlicht: odd');
  assert.ok(src.includes('commandLine(r, t)'));
  const statuses = ['pending', 'acked', 'echoed', 'failed', 'manual', 'skipped', 'superseded', 'unconfirmed'].map((s) => `log.cmd.${s}`);
  for (const k of [...statuses, 'log.by', 'log.by.rule', 'log.by.app', 'log.by.chat', 'log.by.admin', 'log.by.device', 'log.code.reason.app']) {
    assert.ok(cat.de[k] && cat.en[k] && cat.de[k] !== cat.en[k], k);
    if (statuses.includes(k)) assert.ok(cat.de[k].includes('{device}') && cat.en[k].includes('{device}'), k);
  }
  console.log('log-outcome-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
