'use strict';
// AI provider flexibility: profiles, auth styles, validation, Test connection, usage, rate limits. Only a fake server on 127.0.0.1 is contacted.
const assert = require('node:assert');
const http = require('node:http');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createAiRoutes } = require('../lib/web/aiApi');
const { Arbiter } = require('../lib/core/arbiter');
const { AiDrafts } = require('../lib/ai/drafts');
const { chatComplete, isLocalHost, DEFAULT_PROFILE } = require('../lib/ai/provider');
const { levelAllows } = require('../lib/ai/policy');
const { build, fakeProvider } = require('./ai-fixture');

const KEY = 'sk-test-SECRET-key-987654';
const ok = (content, extra) => ({ json: { model: 'fake-1', choices: [{ message: { role: 'assistant', content } }], ...extra } });

(async () => {
  const fp = await fakeProvider();
  const fetchImpl = (u, o) => { assert.ok(String(u).startsWith(`http://127.0.0.1:${fp.port}/`), `loopback only, got ${u}`); return fetch(u, o); };

  // ---- provider.js profiles
  const direct = (o = {}) => chatComplete({ url: fp.base, apiKey: KEY, model: 'm', messages: [{ role: 'user', content: 'hi' }], fetchImpl, ...o });
  const last = () => fp.hits[fp.hits.length - 1];
  fp.next = () => ok('x');
  await direct({ profile: { ...DEFAULT_PROFILE, tokenParam: 'max_completion_tokens', temperature: false } });
  let b = JSON.parse(last().body);
  assert.ok(b.max_completion_tokens === 1500 && !('max_tokens' in b) && !('temperature' in b) && !('response_format' in b));
  await direct({ profile: { ...DEFAULT_PROFILE, json: true }, json: true });
  assert.deepStrictEqual(JSON.parse(last().body).response_format, { type: 'json_object' });
  await direct({ json: true }); // profile flag off
  assert.ok(!('response_format' in JSON.parse(last().body)));
  await direct({ profile: { ...DEFAULT_PROFILE, json: true } }); // call without json
  assert.ok(!('response_format' in JSON.parse(last().body)));
  await direct({ profile: { ...DEFAULT_PROFILE, auth: 'api-key' } });
  assert.ok(last().headers['api-key'] === KEY && !last().headers.authorization);
  await direct({ profile: { ...DEFAULT_PROFILE, auth: 'none', extraHeaders: { 'X-Org': 'acme' } } });
  assert.ok(!last().headers.authorization && !last().headers['api-key'] && last().headers['x-org'] === 'acme');
  fp.next = () => ok('x', { usage: { prompt_tokens: 12, completion_tokens: 3.9 } });
  assert.deepStrictEqual((await direct()).usage, { prompt: 12, completion: 3 });
  fp.next = () => ok('x', { usage: { prompt_tokens: 'many' } });
  assert.strictEqual((await direct()).usage, null);
  fp.next = () => ok('x');
  assert.strictEqual((await direct()).usage, null);
  for (const [h, want] of [['127.0.0.1', true], ['10.1.2.3', true], ['192.168.0.9', true], ['172.20.0.1', true], ['172.32.0.1', false], ['169.254.1.1', true], ['8.8.8.8', false],
    ['[::1]', true], ['fd12::1', true], ['fe80::1', true], ['2001:db8::1', false], ['nas.local', true], ['box.lan', true], ['x.home.arpa', true], ['ollama', true], ['api.example.com', false]]) {
    assert.strictEqual(isLocalHost(h), want, h);
  }
  assert.ok(levelAllows({ minimise: 'log' }, 'explainSim') && !levelAllows({ minimise: 'names' }, 'explainSim') && levelAllows({}, 'generate'));

  // ---- wiring
  const f = build();
  const { db, bus, registry, ruleStore, panels } = f;
  const logs = [];
  let passwordOn = true;
  let clock = Date.now();
  const drafts = new AiDrafts({ db, registry, groups: f.groups, variables: f.variables, calendar: f.calendar, notify: f.notify, ruleStore, panels, auth: { isOn: () => passwordOn }, fetchImpl, log: (t) => logs.push(t), now: () => clock });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null,
    routes: [createAiRoutes({ drafts, clientIp: (req) => req.headers['x-test-ip'] || '127.0.0.1' })] });
  const aport = await new Promise((r) => admin.listen(0, '127.0.0.1', () => r(admin.address().port)));
  const A = (method, p, obj, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: aport, method, path: p, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let body = d; try { body = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body, text: d }); });
    });
    r.on('error', reject);
    r.end(obj === undefined ? undefined : JSON.stringify(obj));
  });
  const S = '/api/v1/settings/ai';
  const put = (o) => A('PUT', S, o);

  // ---- deny cases
  const GOOD = { url: fp.base, model: 'fake-1', apiKey: KEY };
  for (const [what, o] of [
    ['keyless public host', { auth: 'none', url: 'https://api.example.com' }],
    ['Authorization header', { extraHeaders: { Authorization: 'x' } }],
    ['X-Api-Key header', { extraHeaders: { 'X-Api-Key': 'x' } }],
    ['bad header name', { extraHeaders: { 'bad name': 'x' } }],
    ['5 headers', { extraHeaders: { A: '1', B: '1', C: '1', D: '1', E: '1' } }],
    ['CRLF value', { extraHeaders: { 'X-A': 'a\nb' } }],
    ['timeout', { timeoutMs: 1000 }], ['perHour', { limits: { perHour: 999 } }], ['level', { minimise: 'all' }], ['preset', { preset: 'nope' }],
    ['auth', { auth: 'basic' }], ['tokenParam', { tokenParam: 'tokens' }], ['price', { price: { in: -1 } }], ['currency', { price: { currency: 'euro' } }],
    ['insights at names', { insights: true }],
  ]) {
    const r = await put({ ...GOOD, ...o });
    assert.strictEqual(r.status, 400, `${what}: ${r.text}`);
  }
  assert.strictEqual(drafts.config().apiKey, '', 'nothing stored by the rejected saves');

  // a long provider token (IONOS issues JWTs well over 500 characters) is accepted and stored; over 4096 is refused
  assert.strictEqual((await put({ ...GOOD, apiKey: 'a.'.repeat(4097) })).status, 400, 'key over 4096 refused');
  assert.strictEqual((await put({ ...GOOD, apiKey: 'a.'.repeat(600) })).status, 200, 'long key accepted');
  assert.strictEqual(drafts.config().apiKey.length, 1200, 'long key stored whole');

  // ---- keyless on the LAN
  const keyless = `http://192.168.1.5:11434/v1`;
  let r = await put({ ...GOOD, auth: 'none', url: keyless, preset: 'local', enabled: true });
  assert.strictEqual(r.status, 200, r.text);
  assert.ok(r.body.enabled && r.body.ready && !r.body.hasKey && r.body.apiKey === '' && r.body.presets.ionos.note.includes('UNVERIFIED'));
  assert.strictEqual(drafts.config().apiKey, '', 'the key is cleared for a keyless server');
  assert.strictEqual((await put({ enabled: false, ...GOOD })).status, 200);

  // ---- the full profile round trip
  r = await put({ ...GOOD, preset: 'openai', auth: 'bearer', temperature: false, json: true, tokenParam: 'max_completion_tokens', extraHeaders: { 'X-Org': 'acme' }, timeoutMs: 20000, minimise: 'log',
    limits: { perHour: 10, perDay: 40, perActorHour: 10 }, price: { in: 2, out: 10, currency: 'EUR' }, insights: true });
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual([r.body.temperature, r.body.tokenParam, r.body.extraHeaders, r.body.minimise, r.body.hasKey], [false, 'max_completion_tokens', { 'X-Org': 'acme' }, 'log', true]);
  assert.strictEqual((await put({ minimise: 'names' })).status, 400, 'insights stay on only with level log');
  assert.strictEqual((await put({ insights: false, minimise: 'names', temperature: true, json: false, tokenParam: 'max_tokens', extraHeaders: {}, preset: 'custom' })).status, 200);

  // ---- Test connection: works while disabled, password on
  assert.strictEqual(drafts.config().enabled, false);
  fp.next = (body) => { assert.deepStrictEqual(Object.keys(JSON.parse(body)).sort(), ['max_tokens', 'messages', 'model', 'stream', 'temperature']); return ok('{"ok":true}', { usage: { prompt_tokens: 20, completion_tokens: 5 } }); };
  r = await A('POST', '/api/v1/ai/test-connection', {});
  assert.strictEqual(r.status, 200);
  assert.ok(r.body.ok && r.body.status === 'ok' && r.body.httpStatus === 200 && r.body.model === 'fake-1' && r.body.jsonOk === true && r.body.usage.prompt === 20, r.text);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM ai_audit WHERE feature = 'ping' AND result = 'ok'").get().n, 1);
  // 401, and a provider that echoes the key in its error body
  fp.next = () => ({ status: 401, json: { error: { message: `bad key ${KEY}` } } });
  r = await A('POST', '/api/v1/ai/test-connection', {});
  assert.deepStrictEqual([r.status, r.body.ok, r.body.status, r.body.httpStatus], [200, false, 'http', 401]);
  assert.ok(r.body.error.includes('bad key') && !r.text.includes(KEY));
  fp.next = () => ({ status: 500, raw: `plain ${KEY}` });
  r = await A('POST', '/api/v1/ai/test-connection', {});
  assert.ok(!r.text.includes(KEY) && r.body.httpStatus === 500);
  fp.next = () => ok('not json');
  assert.strictEqual((await A('POST', '/api/v1/ai/test-connection', {})).body.jsonOk, false);
  // password off -> 409, no call
  passwordOn = false;
  const hits = fp.hits.length;
  assert.strictEqual((await A('POST', '/api/v1/ai/test-connection', {})).status, 409);
  assert.strictEqual(fp.hits.length, hits);
  passwordOn = true;
  assert.strictEqual((await A('POST', '/api/v1/ai/test-connection', [])).status, 400);

  // ---- key hygiene
  for (const [what, text] of [['logs', logs.join('\n')], ['audit', JSON.stringify(db.prepare('SELECT * FROM ai_audit').all())], ['settings', (await A('GET', S)).text], ['page', (await A('GET', '/ai')).text], ['settings page', (await A('GET', '/ai-settings')).text]]) {
    assert.ok(!text.includes(KEY), `the key leaked into ${what}`);
  }
  // was English ('Test connection'): the page is catalogue text now (German default), so the pin is a catalogue lookup; the English render is checked too
  const i18n = require('../lib/core/i18n');
  assert.ok((await A('GET', '/ai-settings')).text.includes(i18n.t('de', 'ai.prov.test'))); // owner-approved re-pointing: the provider form moved to /ai-settings
  assert.strictEqual((await A('GET', S)).body.hasKey, true);
  assert.ok((await A('GET', '/ai')).text.includes(i18n.t('de', 'ai.status.off')), 'stored key, provider off: status in words');
  i18n.setHousehold('en');
  const pageEn = (await A('GET', '/ai')).text;
  const setEn = (await A('GET', '/ai-settings')).text;
  i18n.setHousehold('de');
  assert.ok(setEn.includes(i18n.t('en', 'ai.prov.test')) && pageEn.includes(i18n.t('en', 'ai.status.off')));
  for (const [lang, html, set] of [['de', (await A('GET', '/ai')).text, (await A('GET', '/ai-settings')).text], ['en', pageEn, setEn]]) {
    for (const k of ['ai.what.h', 'ai.what.1', 'ai.what.2', 'ai.what.3', 'ai.what.sent', 'ai.setup.h', 'ai.setup.1', 'ai.setup.2', 'ai.setup.3', 'ai.setup.4', 'ai.setup.5']) {
      assert.ok(html.includes(i18n.t(lang, k).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')), `${lang} page has ${k}`);
    }
    assert.ok(set.includes(i18n.t(lang, 'ai.key.where')), `${lang} settings page has ai.key.where`);
    assert.ok(html.includes('id="what-card"') && html.includes('href="/ai-settings#provider"') && set.includes('id="provider"'));
  }
  for (const [lang, html] of [['de', (await A('GET', '/ai')).text], ['en', pageEn], ['de', (await A('GET', '/ai-settings')).text], ['en', setEn]]) assert.ok(!Buffer.from(html).includes(Buffer.from(KEY)) && !html.includes('SECRET-key'), `the key is not in the ${lang} page HTML`);

  // ---- usage
  clock += 25 * 3600000; // the earlier calls drop out of the 24 h window and the hourly limits
  fp.next = () => ok('{"ok":true}', { usage: { prompt_tokens: 1000000, completion_tokens: 500000 } });
  assert.strictEqual((await put({ price: { in: 2, out: 10, currency: 'EUR' } })).status, 200);
  assert.strictEqual((await A('POST', '/api/v1/ai/test-connection', {})).body.ok, true);
  r = await A('GET', '/api/v1/ai/usage');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual([r.body.last24h.calls, r.body.last24h.promptTokens, r.body.last24h.completionTokens, r.body.last24h.cost], [1, 1000000, 500000, 7]);
  assert.ok(r.body.last30d.calls >= 5 && r.body.byFeature.some((x) => x.feature === 'ping'));
  assert.deepStrictEqual(r.body.limits, { perHour: 10, perDay: 40, perActorHour: 10 });
  assert.strictEqual(r.body.used.hour, 1);

  // ---- rate limits (fresh clock window)
  clock += 25 * 3600000;
  assert.strictEqual((await put({ limits: { perHour: 10, perDay: 40, perActorHour: 1 } })).status, 200);
  fp.next = () => ok('{"ok":true}');
  const as = (ip) => A('POST', '/api/v1/ai/test-connection', {}, { 'x-test-ip': ip });
  assert.strictEqual((await as('10.0.0.1')).status, 200);
  assert.strictEqual((await as('10.0.0.1')).status, 429);
  assert.strictEqual((await as('10.0.0.2')).status, 200);
  assert.strictEqual((await put({ limits: { perHour: 2, perDay: 40, perActorHour: 10 } })).status, 200);
  assert.strictEqual((await as('10.0.0.3')).status, 429, 'global hourly limit (2 calls already in the hour)');
  assert.strictEqual((await A('GET', '/api/v1/ai/usage')).body.limits.perHour, 2);

  admin.closeAllConnections(); admin.close(); fp.close();
  console.log('ai-settings-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
