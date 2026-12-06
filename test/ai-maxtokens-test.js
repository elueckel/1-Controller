'use strict';
// AI answer limit setting, cut-off detection, <think> stripping and robust JSON extraction. Fake provider on 127.0.0.1 only.
const assert = require('node:assert');
const { chatComplete } = require('../lib/ai/provider');
const { parseAnswer, extractJson } = require('../lib/ai/schemas');
const { getSetting } = require('../lib/core/db');
const { build, fakeProvider } = require('./ai-fixture');

(async () => {
  const fp = await fakeProvider();
  const ans = (content, finish = 'stop') => ({ json: { model: 'fake-1', choices: [{ finish_reason: finish, message: { role: 'assistant', content } }] } });
  const ask = (opts = {}) => chatComplete({ url: fp.base, apiKey: 'sk-fake-123456', model: 'm', messages: [{ role: 'user', content: 'x' }], ...opts });

  // think tags removed, also an unclosed one; nothing left + length -> clear hint
  fp.next = () => ans('<think>hmm {"a":1}</think>\n{"ok":true}');
  assert.strictEqual((await ask()).content, '{"ok":true}');
  fp.next = () => ans('<think>still thinking', 'length');
  await assert.rejects(ask(), (e) => e.code === 'length' && /raise the token limit/.test(e.message));

  // extraction: fence, text around the object, cut-off wording
  assert.deepStrictEqual(extractJson('Here:\n```json\n{"a":1}\n```\nbye'), { a: 1 });
  assert.deepStrictEqual(extractJson('Sure! {"a":{"b":2}} done'), { a: { b: 2 } });
  assert.strictEqual(extractJson('{"a":'), undefined);
  assert.match(parseAnswer('{"findings":[{"sev', 'length').error, /cut off.*raise the token limit/);
  assert.strictEqual(parseAnswer('nope', 'stop').error, 'the answer is not valid JSON');

  // setting: default, validation (deny), persisted, redaction untouched
  const { db, drafts } = build();
  assert.strictEqual(drafts.config().maxTokens, 6000);
  for (const v of [255, 16001, 'x', 1.5, null]) assert.throws(() => drafts.saveSettings({ maxTokens: v }, 'a'), (e) => e.status === 400 && /maxTokens/.test(e.message));
  assert.strictEqual(drafts.saveSettings({ maxTokens: 9000 }, 'a').maxTokens, 9000);
  assert.strictEqual(getSetting(db, 'ai', {}).maxTokens, 9000);
  assert.ok(!('apiKey' in drafts.settingsView() && drafts.settingsView().apiKey));

  // call(): structured = full setting, short = at least half, never above the setting
  drafts.auth = { isOn: () => true };
  drafts.saveSettings({ url: fp.base, model: 'm', apiKey: 'sk-fake-123456', enabled: true, maxTokens: 8000 }, 'a');
  const sent = async (maxTokens) => { fp.hits.length = 0; fp.next = () => ans('{}'); await drafts.call({ feature: 'x', actor: 'a', messages: [{ role: 'user', content: 'x' }], maxTokens }); return JSON.parse(fp.hits[0].body).max_tokens; };
  assert.strictEqual(await sent(undefined), 8000);
  assert.strictEqual(await sent(400), 4000);
  assert.strictEqual(await sent(5000), 5000);

  // generate: cut-off answer -> clear draft error
  fp.next = () => ans('{"name":"x","trig', 'length');
  const d = await drafts.generate({ kind: 'rule', prompt: 'turn on light', actor: 'a' });
  assert.match(d.errors[0].message, /cut off/);

  fp.close();
  console.log('ai-maxtokens-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
