'use strict';
// Dimmer / colour condition "is on" / "is off" in the rules form: stored as op > 0 / = 0, the engine and stored format are unchanged.
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const url = (p) => pathToFileURL(path.join(__dirname, p)).href;

(async () => {
  const m = await import(url('../lib/web/admin-static/rules-model.mjs'));
  const i18n = await import(url('../lib/web/app/i18n.mjs'));
  i18n.setMessages('en', (await import(url('../lib/web/app/i18n-en.mjs'))).default);
  i18n.setMessages('de', (await import(url('../lib/web/app/i18n-de.mjs'))).default);
  const caps = { d: 'dimmer', c: 'colour', s: 'switch', sh: 'shutter' };
  const ctx = { isPct: (id) => ['dimmer', 'colour', 'shutter'].includes(caps[id]), isDim: (id) => ['dimmer', 'colour'].includes(caps[id]) };
  const opField = (item, c) => m.fieldsOf('conditions', item, c).find((x) => x.key === 'op');
  const hasValue = (item, c) => m.fieldsOf('conditions', item, c).some((x) => x.key === 'value');

  for (const id of ['d', 'c']) {
    const base = { kind: 'device', entityId: id };
    const f = m.fieldsOf('conditions', { ...base, op: '=' }, ctx).find((x) => x.key === 'op');
    assert.ok(f.options.some(([v]) => v === 'on') && f.options.some(([v]) => v === 'off'), 'on/off offered');
    const on = m.applyField({ ...base, op: '=' }, f, 'on');
    assert.deepStrictEqual(on, { ...base, op: '>', value: 0 });
    const off = m.applyField(on, f, 'off');
    assert.deepStrictEqual(off, { ...base, op: '=', value: 0 });
    assert.strictEqual(opField(on, ctx).value, 'on');
    assert.strictEqual(opField(off, ctx).value, 'off');
    assert.strictEqual(hasValue(on, ctx), false, 'value field hidden');
    // edge: 0.5 stays a percent comparison
    const half = { ...base, op: '>', value: 0.5 };
    assert.strictEqual(opField(half, ctx).value, '>');
    assert.strictEqual(hasValue(half, ctx), true);
    // other ops with 0 keep their meaning
    assert.strictEqual(opField({ ...base, op: '>=', value: 0 }, ctx).value, '>=');
    // a comparison with another value is never shown as on/off
    assert.strictEqual(opField({ ...base, op: '>', value: 0, ref: { entityId: 'x' } }, ctx).value, '>');
    // round trip through the rule shape
    const rule = { name: 'r', triggers: [{ type: 'manual' }], branches: [{ conditions: [on], actions: [] }] };
    const back = m.fromForm(m.toForm(rule));
    assert.deepStrictEqual(back.branches[0].conditions[0], on);
  }
  // switch, shutter, no ctx and non-dimmer values: unchanged
  for (const id of ['s', 'sh']) {
    const f = opField({ kind: 'device', entityId: id, op: '>', value: 0 }, ctx);
    assert.strictEqual(f.options.length, 6);
    assert.strictEqual(f.value, '>');
    assert.strictEqual(hasValue({ kind: 'device', entityId: id, op: '>', value: 0 }, ctx), true);
  }
  assert.strictEqual(opField({ kind: 'device', entityId: 'd', op: '>', value: 0 }).options.length, 6, 'no ctx');
  // other raw ops are untouched
  const f = opField({ kind: 'device', entityId: 'd', op: '=' }, ctx);
  assert.deepStrictEqual(m.applyField({ kind: 'device', entityId: 'd', op: '=', value: 0.3 }, f, '<'), { kind: 'device', entityId: 'd', op: '<', value: 0.3 });
  assert.notStrictEqual(i18n.t('rules.op.on'), 'rules.op.on');
  console.log('rules-dimmer-onoff: ok');
})().catch((e) => { console.error(e); process.exit(1); });
