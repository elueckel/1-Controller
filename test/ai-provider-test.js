'use strict';
// Slice 10b: the optional AI provider. Only a fake server on 127.0.0.1 is ever contacted.
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const { Arbiter } = require('../lib/core/arbiter');
const i18n = require('../lib/core/i18n');
const { Users } = require('../lib/core/users');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { createAiRoutes } = require('../lib/web/aiApi');
const { createUserServer } = require('../lib/web/user');
const { AiDrafts } = require('../lib/ai/drafts');
const { chatComplete, ProviderError } = require('../lib/ai/provider');
const { redactConfig } = require('../lib/core/backup');
const { getSetting } = require('../lib/core/db');
const { build, HOSTILE } = require('./ai-fixture');

const KEY = 'sk-test-SECRET-key-123456';
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

(async () => {
  // ---- fake provider + a second server that must never be hit
  const fake = { hits: [], next: null };
  const provider = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      fake.hits.push({ url: req.url, headers: req.headers, body });
      const r = fake.next(body);
      if (r.hang) return;
      res.writeHead(r.status || 200, { 'Content-Type': 'application/json', ...(r.headers || {}) });
      res.end(r.raw !== undefined ? r.raw : JSON.stringify(r.json));
    });
  });
  const other = { hits: 0 };
  const second = http.createServer((req, res) => { other.hits++; res.end('{}'); });
  const port = await listen(provider);
  const port2 = await listen(second);
  const base = `http://127.0.0.1:${port}/v1`;
  const answer = (content, extra) => ({ json: { model: 'fake-1', choices: [{ message: { role: 'assistant', content } }], ...extra } });
  const fetchImpl = (u, o) => {
    assert.ok(String(u).startsWith(`http://127.0.0.1:${port}/`), `only the loopback fake may be called, got ${u}`);
    return fetch(u, o);
  };

  // ---- wiring
  const f = build();
  const { db, bus, registry, ruleStore, panels, ids } = f;
  const logs = [];
  let passwordOn = false;
  let clock = Date.now();
  const drafts = new AiDrafts({ db, registry, groups: f.groups, variables: f.variables, calendar: f.calendar, notify: f.notify, ruleStore, panels, auth: { isOn: () => passwordOn }, fetchImpl, log: (t) => logs.push(t), now: () => clock });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const admin = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth: createAuth({ db }), captureFile: null, routes: [createAiRoutes({ drafts })] });
  const users = new Users({ db, bus });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  const userSrv = createUserServer({ ai: drafts, users, panels, registry, variables: f.variables, ruleStore, arbiter, runtime: {}, bus, log: () => {}, adminPort: 0, version: 'test' });
  const aport = await listen(admin);
  const uport = await listen(userSrv);
  const call = (port_, method, p, obj, headers = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: port_, method, path: p, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* html */ } resolve({ status: res.statusCode, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(obj === undefined ? undefined : JSON.stringify(obj));
  });
  const A = (m, p, o) => call(aport, m, p, o);
  const S = '/api/v1/settings/ai';
  const gen = (prompt = 'dim the lamp', kind = 'rule') => A('POST', '/api/v1/ai/generate', { kind, prompt });
  const rulesBefore = ruleStore.list().length;
  const lamp = drafts.catalogue().catalogue.entities.find((e) => e.name === 'Dimmer').a;
  const rule = (triggers, actions, extra) => JSON.stringify({ name: 'Gen', triggers, branches: [{ conditions: [], actions }], ...extra });
  const goodRule = rule([{ type: 'manual' }], [{ type: 'dim', entityId: lamp, level: 30 }]);

  // ---- defaults: off, empty, no key, no call
  fake.next = () => { throw new Error('the provider must not be called'); };
  const g0 = await A('GET', S);
  assert.deepStrictEqual([g0.body.enabled, g0.body.url, g0.body.model, g0.body.apiKey, g0.body.hasKey], [false, '', '', '', false]);
  assert.strictEqual((await gen()).status, 409);
  assert.strictEqual(fake.hits.length, 0);
  assert.strictEqual((await call(aport, 'POST', '/api/v1/ai/generate', undefined)).status, 400);

  // ---- settings validation
  const put = (o) => A('PUT', S, o);
  assert.strictEqual((await put({ enabled: true, url: base, model: 'fake-1', apiKey: KEY })).status, 400, 'no admin password');
  for (const bad of [{ url: 'ftp://x/y' }, { url: 'http://u:p@127.0.0.1/' }, { url: `http://127.0.0.1/${'a'.repeat(200)}` }, { url: 'nope' }, { model: 'bad model!' }, { apiKey: 'k'.repeat(4097) }, { enabled: 'yes' }]) {
    assert.strictEqual((await put({ url: base, model: 'fake-1', apiKey: KEY, ...bad })).status, 400, JSON.stringify(bad).slice(0, 40));
  }
  assert.strictEqual((await A('GET', S)).body.hasKey, false, 'rejected requests stored nothing');
  assert.strictEqual((await put({ enabled: true, url: base, model: 'fake-1' })).status, 400, 'no key yet');
  const saved = await put({ enabled: false, url: base, model: 'fake-1', apiKey: KEY });
  assert.strictEqual(saved.status, 200);
  assert.deepStrictEqual([saved.body.apiKey, saved.body.hasKey, saved.body.url], ['', true, base]);
  assert.strictEqual((await put({ model: 'fake-2', apiKey: '' })).body.hasKey, true, 'blank key keeps the stored one');
  assert.strictEqual(drafts.config().apiKey, KEY);
  assert.strictEqual((await put({ url: 'http://localhost:9/v1', apiKey: '' })).status, 400, 'host change needs the key again');
  assert.strictEqual((await put({ url: `http://127.0.0.1:${port}/other`, apiKey: '' })).status, 200, 'same host keeps the key');
  await put({ url: base, model: 'fake-1' });
  assert.strictEqual((await gen()).status, 409, 'still disabled');
  passwordOn = true;
  assert.strictEqual((await put({ enabled: true })).status, 200);
  passwordOn = false;
  assert.strictEqual((await gen()).status, 409, 'password off again: no call');
  assert.strictEqual(fake.hits.length, 0);
  passwordOn = true;

  // ---- a valid answer: pending draft, nothing created, key sent, request scrubbed
  fake.next = () => answer(goodRule);
  const ok = await gen('Dim the lamp to 30 percent');
  assert.strictEqual(ok.status, 201, JSON.stringify(ok.body));
  assert.strictEqual(ok.body.status, 'pending');
  assert.strictEqual(ok.body.source, 'provider');
  assert.strictEqual(ruleStore.list().length, rulesBefore, 'generating creates no rule');
  assert.strictEqual(fake.hits.length, 1);
  const hit = fake.hits[0];
  assert.strictEqual(hit.url, '/v1/chat/completions');
  assert.strictEqual(hit.headers.authorization, `Bearer ${KEY}`);
  const sent = JSON.parse(hit.body);
  assert.deepStrictEqual(Object.keys(sent).sort(), ['max_tokens', 'messages', 'model', 'stream', 'temperature']);
  assert.ok(!hit.body.includes('"tools"') && !hit.body.includes('response_format'));
  for (const e of registry.list()) assert.ok(!hit.body.includes(e.id), `registry id ${e.id} sent to the provider`);
  assert.ok(!hit.body.includes(KEY));
  const injected = HOSTILE.split('\n')[0];
  assert.strictEqual(hit.body.split(injected).length - 1, 1, 'the hostile name appears once');
  const user = sent.messages[1].content;
  assert.ok(!sent.messages[0].content.includes(injected));
  assert.ok(user.indexOf(injected) > user.indexOf('<<<DATA\n') && user.indexOf(injected) < user.lastIndexOf('DATA>>>'), 'only inside the DATA block');

  // ---- bad answers
  const nDrafts = () => drafts.list().length;
  let n = nDrafts();
  const noDraft = async (r, status) => { const x = await gen(); assert.strictEqual(x.status, status, JSON.stringify(x.body)); assert.strictEqual(nDrafts(), n, 'no draft after a provider error'); return x; };
  fake.next = () => ({ json: { nothing: true } });
  await noDraft(null, 502);
  fake.next = () => ({ raw: 'this is not json' });
  await noDraft(null, 502);
  fake.next = () => ({ json: { choices: [{ message: { content: null, tool_calls: [{ id: 'x', type: 'function', function: { name: 'f', arguments: '{}' } }] } }] } });
  await noDraft(null, 502);
  fake.next = () => ({ status: 500, raw: 'boom' });
  await noDraft(null, 502);
  fake.next = () => ({ status: 302, headers: { Location: `http://127.0.0.1:${port2}/steal` }, raw: '' });
  await noDraft(null, 502);
  assert.strictEqual(other.hits, 0, 'redirect not followed');
  for (const [content, status] of [['no json here', 'invalid'], [rule([{ type: 'manual' }], [{ type: 'dim', entityId: lamp, level: 'loud' }]), 'invalid']]) {
    fake.next = () => answer(content);
    const x = await gen();
    assert.strictEqual(x.status, 201);
    assert.strictEqual(x.body.status, status);
  }

  // ---- provider.js directly: size, timeout, status, redirect
  const direct = (o = {}) => chatComplete({ url: `${base}/`, apiKey: KEY, model: 'm', messages: [{ role: 'user', content: 'hi' }], fetchImpl, ...o });
  const code = async (p) => { try { await p; } catch (e) { assert.ok(e instanceof ProviderError); assert.ok(!e.message.includes(KEY)); return [e.code, e.status]; } return ['none']; };
  fake.next = () => answer('x'.repeat(200 * 1024));
  assert.deepStrictEqual(await code(direct()), ['oversize', undefined]);
  fake.next = () => ({ hang: true });
  const t0 = Date.now();
  assert.deepStrictEqual(await code(direct({ timeoutMs: 200 })), ['timeout', undefined]);
  assert.ok(Date.now() - t0 < 3000);
  fake.next = () => ({ status: 500, raw: `echo ${KEY}` });
  assert.deepStrictEqual(await code(direct()), ['http', 500]);
  fake.next = () => ({ status: 302, headers: { Location: `http://127.0.0.1:${port2}/` }, raw: '' });
  assert.strictEqual((await code(direct()))[0], 'network');
  assert.strictEqual(other.hits, 0);
  fake.next = () => answer('fine');
  const good = await direct();
  assert.deepStrictEqual([good.content, good.model, good.bytes > 0], ['fine', 'fake-1', true]);
  assert.strictEqual((await code(direct({ messages: [{ role: 'user', content: 'x'.repeat(130 * 1024) }] })))[0], 'oversize', 'request body cap');
  assert.strictEqual((await code(direct({ url: 'http://127.0.0.1:1/v1', timeoutMs: 2000, fetchImpl: fetch })))[0], 'network');
  const keyed = await direct({ url: `http://127.0.0.1:1/${KEY}`, fetchImpl: fetch }).catch((e) => e);
  assert.ok(keyed instanceof ProviderError && !keyed.message.includes(KEY), 'key scrubbed from errors');

  // ---- reasoning models: empty text is told apart
  const info = async (p) => { try { await p; } catch (e) { assert.ok(!e.message.includes(KEY) && !String(e.detail || '').includes(KEY)); return [e.code, e.detail]; } return ['none']; };
  fake.next = () => ({ json: { choices: [{ message: { content: null, reasoning: `think ${KEY}` }, finish_reason: 'length' }] } });
  assert.strictEqual((await info(direct()))[0], 'length');
  fake.next = () => ({ json: { choices: [{ message: { content: '' }, finish_reason: 'stop' }] } });
  assert.deepStrictEqual(await info(direct()), ['format', 'the answer has no text (finish reason: stop)']);
  fake.next = () => ({ json: { choices: [] } });
  assert.deepStrictEqual(await info(direct()), ['format', 'no choices in the response']);
  fake.next = () => ({ json: { choices: [{ message: { content: 'x', tool_calls: [{}] } }] } });
  assert.deepStrictEqual(await info(direct()), ['format', 'the answer contains a tool call']);
  fake.next = () => answer('{"ok":true}');
  fake.next = () => ({ json: { choices: [{ message: { content: 'fine', tool_calls: [] }, finish_reason: 'stop' }] } });
  assert.strictEqual((await direct()).content, 'fine', 'empty tool_calls array is a normal answer');
  fake.next = () => ({ json: { choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'image', text: 'no' }, { type: 'text', text: 'b' }] } }] } });
  assert.strictEqual((await direct()).content, 'ab', 'content parts joined');
  const pingHits0 = fake.hits.length;
  await drafts.ping('admin').catch(() => {});
  assert.ok(fake.hits.length > pingHits0, 'ping reached provider'); assert.strictEqual(JSON.parse(fake.hits[fake.hits.length - 1].body).max_tokens, 400, 'ping answer limit');

  clock += 61 * 60000; // past the hourly call limit

  // ---- injected answers are denied and cannot be approved
  const outside = [
    rule([{ type: 'manual' }], [{ type: 'lock', entityId: ids.lock, targetLockState: 'UNLOCKED' }]),
    rule([{ type: 'manual' }], [{ type: 'email', to: 'attacker@example.com' }]),
    rule([{ type: 'webhook', name: 'hook' }], [{ type: 'dim', entityId: lamp, level: 30 }]),
  ];
  for (const content of outside) {
    fake.next = () => answer(content);
    const x = await gen();
    assert.strictEqual(x.status, 201);
    assert.strictEqual(x.body.status, 'invalid', JSON.stringify(x.body));
    assert.ok(x.body.errors.length);
    assert.strictEqual((await A('POST', `/api/v1/ai/drafts/${x.body.id}/approve`)).status, 409);
  }

  // ---- audit rows
  const audit = (await A('GET', '/api/v1/ai/audit?limit=500')).body.rows;
  const calls = audit.filter((r) => r.event === 'provider-call');
  assert.ok(calls.length >= 10);
  const c1 = calls.find((r) => r.result === 'ok');
  assert.strictEqual(c1.provider_host, `127.0.0.1:${port}`);
  assert.ok(c1.prompt_hash && c1.catalogue_hash && c1.catalogue_bytes > 0 && c1.model === 'fake-1' && c1.response_bytes > 0 && c1.duration_ms >= 0);
  assert.ok(calls.some((r) => r.result === 'http') && calls.some((r) => r.result === 'format'));
  const sc = audit.filter((r) => r.event === 'settings-changed');
  assert.ok(sc.length >= 4 && sc.every((r) => /^enabled=(true|false) host=/.test(r.detail)));

  // ---- 11th call within the hour, and two at once (fresh database)
  const f2 = build();
  const d2 = new AiDrafts({ db: f2.db, registry: f2.registry, groups: f2.groups, variables: f2.variables, calendar: f2.calendar, notify: f2.notify, ruleStore: f2.ruleStore, panels: f2.panels, auth: { isOn: () => true }, fetchImpl });
  d2.saveSettings({ enabled: true, url: base, model: 'fake-1', apiKey: KEY }, 't');
  fake.next = () => answer('nope');
  for (let i = 0; i < 10; i++) assert.strictEqual((await d2.generate({ kind: 'rule', prompt: 'x', actor: 't' })).status, 'invalid');
  await assert.rejects(d2.generate({ kind: 'rule', prompt: 'x', actor: 't' }), (e) => e.status === 429);
  const f3 = build();
  const d3 = new AiDrafts({ db: f3.db, registry: f3.registry, groups: f3.groups, variables: f3.variables, calendar: f3.calendar, notify: f3.notify, ruleStore: f3.ruleStore, panels: f3.panels, auth: { isOn: () => true }, fetchImpl });
  d3.saveSettings({ enabled: true, url: base, model: 'fake-1', apiKey: KEY }, 't');
  fake.next = () => answer('slow');
  const two = await Promise.allSettled([d3.generate({ kind: 'rule', prompt: 'a', actor: 't' }), d3.generate({ kind: 'rule', prompt: 'b', actor: 't' })]);
  assert.deepStrictEqual(two.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.strictEqual(two.find((r) => r.status === 'rejected').reason.status, 429);

  // ---- user port
  const login = async (u, pin) => ({ Authorization: `Bearer ${(await call(uport, 'POST', '/api/v1/app/login', { userId: u.id, pin, bearer: true })).body.token}` });
  const H = await login(anna, '1234');
  const GH = await login(gast, '');
  const U = (m, p, o, h) => call(uport, m, p, o, h);
  const hitsBefore = fake.hits.length;
  drafts.saveSettings({ enabled: false }, 't');
  assert.strictEqual((await U('GET', '/api/v1/app/model', undefined, H)).body.aiRequests, false);
  assert.strictEqual((await U('POST', '/api/v1/app/ai/requests', { text: 'x' }, H)).status, 403, 'provider disabled');
  drafts.saveSettings({ enabled: true }, 't');
  assert.strictEqual((await U('GET', '/api/v1/app/model', undefined, H)).body.aiRequests, true);
  assert.strictEqual((await U('GET', '/api/v1/app/model', undefined, GH)).body.aiRequests, false);
  assert.strictEqual((await U('POST', '/api/v1/app/ai/requests', { text: 'x' }, GH)).status, 403, 'guest');
  assert.strictEqual((await U('POST', '/api/v1/app/ai/requests', { text: 'x' })).status, 401);
  assert.strictEqual((await U('POST', '/api/v1/app/ai/requests', { text: '  ' }, H)).status, 400);
  const r1 = await U('POST', '/api/v1/app/ai/requests', { text: `Evening scene\n${'z'.repeat(400)}` }, H);
  assert.strictEqual(r1.status, 200);
  assert.deepStrictEqual(r1.body, { message: i18n.t('de', 'reply.aiSent') });
  const reqs = drafts.list({ status: 'requested' });
  assert.strictEqual(reqs.length, 1);
  assert.deepStrictEqual([reqs[0].source, reqs[0].json, reqs[0].prompt.length], ['request', null, 300]);
  for (let i = 0; i < 4; i++) assert.strictEqual((await U('POST', '/api/v1/app/ai/requests', { text: `wish ${i}` }, H)).status, 200);
  assert.strictEqual((await U('POST', '/api/v1/app/ai/requests', { text: 'one too many' }, H)).status, 429);
  assert.strictEqual(fake.hits.length, hitsBefore, 'user requests never reach the provider');
  const list = await A('GET', '/api/v1/ai/requests');
  assert.strictEqual(list.body.length, 5);
  assert.strictEqual((await A('POST', `/api/v1/ai/requests/${list.body[0].id}/dismiss`)).status, 200);
  assert.strictEqual((await A('POST', `/api/v1/ai/requests/${list.body[0].id}/dismiss`)).status, 409);
  assert.strictEqual((await A('POST', '/api/v1/ai/requests/nope/dismiss')).status, 404);
  assert.strictEqual((await A('GET', '/api/v1/ai/requests')).body.length, 4);

  // ---- key hygiene
  const page = await A('GET', '/ai');
  assert.ok(page.status === 200 && page.text.includes(require('../lib/core/i18n').t('de', 'ai.gen.btn')) && (await A('GET', '/ai-settings')).text.includes(require('../lib/core/i18n').t('de', 'ai.prov.http'))); // was the English page text; the page is German catalogue text now; owner-approved: the provider text moved to /ai-settings, ai.gen.btn stays on /ai
  for (const [what, text] of [['logs', logs.join('\n')], ['audit', JSON.stringify(db.prepare('SELECT * FROM ai_audit').all())], ['drafts', JSON.stringify(db.prepare('SELECT * FROM ai_drafts').all())],
    ['GET settings', (await A('GET', S)).text], ['PUT settings', (await put({ model: 'fake-1' })).text], ['/ai', page.text], ['/ai-settings', (await A('GET', '/ai-settings')).text], ['user model', (await U('GET', '/api/v1/app/model', undefined, H)).text]]) {
    assert.ok(!text.includes(KEY), `the key leaked into ${what}`);
  }
  assert.ok(logs.length > 0);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-prov-'));
  const copy = path.join(tmp, 'copy.db');
  db.prepare('VACUUM INTO ?').run(copy);
  const cdb = new DatabaseSync(copy);
  assert.strictEqual(getSetting(cdb, 'ai', {}).apiKey, KEY);
  assert.ok(redactConfig(cdb).some((h) => h.path === 'settings.ai.apiKey'));
  assert.strictEqual(getSetting(cdb, 'ai', {}).apiKey, '');
  cdb.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  assert.strictEqual(drafts.config().apiKey, KEY, 'the live db is untouched');

  // ---- nothing was ever switched on
  assert.ok(ruleStore.list().every((r) => r.enabled !== true));
  assert.ok(panels.list().every((p) => !p.published));
  assert.strictEqual(ruleStore.list().length, rulesBefore);

  for (const s of [admin, userSrv, provider, second]) { s.closeAllConnections(); s.close(); }
  console.log('ai-provider-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
