'use strict';
// Slice 9b: webhook trigger (schema, engine, simulator, runtime) and the Siri/Shortcuts routes on the user port.
const assert = require('node:assert');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables, Groups } = require('../lib/core/variables');
const { Notify } = require('../lib/core/notify');
const { RuleStore } = require('../lib/rules/store');
const { RulesRuntime } = require('../lib/rules/runtime');
const { validateRule } = require('../lib/rules/schema');
const { evalTrigger, evaluate } = require('../lib/rules/engine');
const sim = require('../lib/rules/simulator');
const { Users } = require('../lib/core/users');
const { Panels } = require('../lib/panels/store');
const { createUserServer } = require('../lib/web/user');

(async () => {
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const item = (deviceId, capability, value, extra = {}) => ({ deviceId, channelIndex: 1, field: 'f', capability, name: deviceId, room: 'Wohnzimmer', value, ...extra });
  registry.sync('hm', [item('LAMP', 'switch', false), item('TEMP', 'temperature', 21.5, { unit: '°C' })]);
  const eid = (d) => registry.idFor('hm', d, 1, 'f');
  const sent = [];
  const arbiter = new Arbiter({ db, bus, registry, send: async (c) => { sent.push(c); return { path: '/x' }; } });
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const deps = { registry, variables, groups: new Groups({ db, registry }), calendar: new Calendar({ db }), notify: new Notify({ db }) };
  const runtime = new RulesRuntime({ db, bus, registry, arbiter, ...deps, store: ruleStore, sleep: async () => {} });
  const lamp = { type: 'switch', entityId: eid('LAMP'), on: true, label: 'Lamp' };
  const hook = (name, extra = {}) => ({ type: 'webhook', name, ...extra });
  const mk = (name, triggers, extra = {}) => {
    const v = validateRule({ name, enabled: true, triggers, branches: [{ conditions: extra.conditions || [], actions: [lamp] }], ...(extra.rule || {}) }, deps);
    assert.ok(v.ok, JSON.stringify(v.errors));
    return ruleStore.save({ ...v.rule, enabled: extra.enabled !== false });
  };

  // schema
  const errs = (t) => validateRule({ name: 'x', triggers: [t], branches: [{ conditions: [], actions: [lamp] }] }, deps).errors.map((e) => e.path);
  assert.deepStrictEqual(errs(hook('good-name_1', { reply: 'ok' })), []);
  for (const bad of ['', 'Bad', '-x', 'a b', 'x'.repeat(41), 5, undefined]) assert.deepStrictEqual(errs(hook(bad)), ['triggers[0].name'], String(bad));
  assert.deepStrictEqual(errs(hook('x'.repeat(40))), []);
  assert.deepStrictEqual(errs(hook('a', { reply: 'y'.repeat(121) })), ['triggers[0].reply']);
  assert.deepStrictEqual(errs(hook('a', { reply: 5 })), ['triggers[0].reply']);

  // engine: only ctx.webhook with the same name fires
  assert.strictEqual(evalTrigger(hook('a'), {}, 0, 'r').fired, false);
  assert.strictEqual(evalTrigger(hook('a'), { webhook: { name: 'b' } }, 0, 'r').fired, false);
  assert.strictEqual(evalTrigger(hook('a'), { webhook: { name: 'a' } }, 0, 'r').fired, true);

  // simulator
  const wr = { triggers: [hook('a')], branches: [{ conditions: [], actions: [lamp] }] };
  assert.strictEqual(sim.dryRun(wr, {}).fired, false);
  assert.strictEqual(sim.dryRun(wr, { webhook: 'a' }).fired, true);
  assert.strictEqual(sim.describeTrigger(hook('a')), 'Webhook „a"');
  assert.ok(evaluate(wr, { ...sim.buildContext({}), webhook: { name: 'a' } }).fired);

  // runtime
  assert.deepStrictEqual(runtime.webhook('a', { actor: 'Anna' }), { status: 503, reply: 'Starting, try again shortly.' });
  await runtime.ready();
  assert.strictEqual(runtime.webhook('nope', { actor: 'Anna' }).status, 404);
  const hot = mk('Hot', [hook('hot', { reply: 'Fan is on' })], { conditions: [{ kind: 'device', entityId: eid('TEMP'), op: '>', value: 100 }] });
  assert.deepStrictEqual(runtime.webhook('hot', { actor: 'Anna' }), { status: 200, reply: 'Not run: condition not met' });
  mk('Off', [hook('off')], { enabled: false });
  assert.deepStrictEqual(runtime.webhook('off', { actor: 'Anna' }), { status: 200, reply: 'This automation is switched off.' });
  // a time trigger in the same rule is not fired by the webhook pass; the audit line carries the caller
  const both = mk('Both', [{ type: 'time', mode: 'daily', at: '03:00' }, hook('lights', { reply: 'Lights on' })]);
  assert.deepStrictEqual(runtime.webhook('lights', { actor: 'Anna' }), { status: 200, reply: 'Lights on' });
  await new Promise((r) => setTimeout(r, 20));
  const log = ruleStore.queryLog({ limit: 100 }).rows;
  assert.ok(log.some((e) => e.verdict === 'info' && e.message === 'Webhook lights' && e.detail === 'von Anna'));
  const fired = log.filter((e) => e.verdict === 'fired' && e.ruleId === both.id);
  assert.strictEqual(fired.length, 1);
  assert.match(fired[0].detail, /^Auslöser: Webhook lights \(Anna\)/);
  assert.ok(sent.length >= 1, 'the action was sent');
  assert.deepStrictEqual(runtime.webhook('lights', { actor: 'Anna' }), { status: 200, reply: 'Not run: cooling down' });
  // the normal cycle never fires a webhook trigger
  const before = ruleStore.queryLog({ verdict: 'fired', limit: 100 }).rows.length;
  runtime.cooldown.clear();
  await runtime.evaluateAll();
  assert.strictEqual(ruleStore.queryLog({ verdict: 'fired', limit: 100 }).rows.length, before);
  assert.ok(hot.id);

  // webhooks.allowUnlock (default off): a webhook rule that unlocks a door is skipped
  {
    registry.sync('hm', [item('DOOR', 'lock', 'LOCKED')]);
    const door = ruleStore.save({ name: 'Door', enabled: true, triggers: [hook('door')], branches: [{ conditions: [], actions: [{ type: 'lock', entityId: eid('DOOR'), targetLockState: 'UNLOCKED', label: 'Door' }] }] });
    const before = sent.length;
    const r = runtime.webhook('door', { actor: 'Anna' });
    assert.strictEqual(r.status, 200);
    assert.match(r.reply, /^Not run: skipped/);
    await new Promise((x) => setTimeout(x, 20));
    assert.strictEqual(sent.length, before, 'nothing sent');
    assert.deepStrictEqual(runtime.webhookSettings(), { allowUnlock: false });
    runtime.setWebhookSettings({ allowUnlock: true });
    assert.strictEqual(runtime.webhook('door', { actor: 'Anna' }).reply, 'Done.');
    runtime.setWebhookSettings({ allowUnlock: false });
    ruleStore.delete(door.id);
  }

  // a variable chain counts too: allowUnlock off and Face ID locks
  {
    variables.save({ id: 'arrive', name: 'Arrive', type: 'boolean', value: 'false' });
    const setter = ruleStore.save({ name: 'Arrive', enabled: true, triggers: [hook('arrive')], branches: [{ conditions: [], actions: [{ type: 'variable', varId: 'arrive', value: 'true' }] }] });
    const opener = ruleStore.save({ name: 'Open on arrive', enabled: true, triggers: [{ type: 'event', entityId: 'var:arrive', op: '=', to: 'true' }], branches: [{ conditions: [], actions: [{ type: 'lock', entityId: eid('DOOR'), targetLockState: 'UNLOCKED', label: 'Door' }] }] });
    assert.match(runtime.webhook('arrive', { actor: 'Anna' }).reply, /^Not run: skipped/);
    runtime.setWebhookSettings({ allowUnlock: true });
    setSetting(db, 'hm.passkeyLocks', [eid('DOOR')]);
    assert.match(runtime.webhook('arrive', { actor: 'Anna' }).reply, /Face ID/);
    await new Promise((x) => setTimeout(x, 20));
    assert.strictEqual(variables.get('arrive').value, false, 'nothing wrote the variable');
    setSetting(db, 'hm.passkeyLocks', []);
    assert.strictEqual(runtime.webhook('arrive', { actor: 'Anna' }).reply, 'Done.');
    runtime.setWebhookSettings({ allowUnlock: false });
    ruleStore.delete(setter.id);
    ruleStore.delete(opener.id);
  }

  // HTTP
  const users = new Users({ db, bus });
  const panels = new Panels({ db, bus, registry, ruleStore, variables });
  const anna = users.save({ name: 'Anna', role: 'user', pin: '1234' });
  const scene = mk('Scene', [{ type: 'manual' }]);
  const t = (label, link, extra) => ({ label, icon: 'light', visibleTo: 'everyone', link, ...extra });
  const main = panels.save({ name: 'Main', values: [], tiles: [
    t('Lamp', { type: 'entity', entityId: eid('LAMP'), action: 'toggle' }),
    t('Scene', { type: 'scene', ruleId: scene.id }, { icon: 'scene' }),
    t('Secret scene', { type: 'scene', ruleId: scene.id }, { icon: 'scene', visibleTo: 'admins' }),
  ] });
  assert.ok(panels.publish(main.id).ok);
  const tid = (label) => main.draft.tiles.find((x) => x.label === label).id;
  const server = createUserServer({ users, panels, registry, variables, ruleStore, arbiter, runtime, bus, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const A = '/api/v1/app';
  const call = (method, p, { body, headers = {}, ct = true } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers: { ...(method === 'GET' || !ct ? {} : { 'Content-Type': 'application/json' }), 'Content-Length': Buffer.byteLength(raw || ''), ...headers } }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => { let b = d; try { b = JSON.parse(d); } catch { /* text */ } resolve({ status: res.statusCode, headers: res.headers, body: b, text: d }); });
    });
    r.on('error', reject);
    r.end(raw);
  });
  const session = (await call('POST', `${A}/login`, { body: { userId: anna.id, pin: '1234', bearer: true } })).body.token;
  const H = { Authorization: `Bearer ${session}` };
  const mkTok = async (label, scopes) => {
    const r = await call('POST', `${A}/tokens`, { headers: H, body: { label, scopes } });
    assert.strictEqual(r.status, 201, r.text);
    return { id: r.body.id, h: { Authorization: `Bearer ${r.body.token}` } };
  };
  const trig = await mkTok('Siri', ['trigger']);
  const read = await mkTok('R', ['read']);
  const ctl = await mkTok('C', ['read', 'control']);
  const W = `${A}/webhook/lights`;
  const post = (p, h, o = {}) => call('POST', p, { headers: h, ct: false, ...o });
  runtime.cooldown.clear();

  assert.strictEqual((await post(W, {})).status, 401, 'no auth');
  assert.strictEqual((await post(W, { Authorization: 'Bearer nope' })).status, 401);
  assert.strictEqual((await post(W, { Cookie: `ac_user=${session}` })).status, 401, 'cookie ignored');
  assert.strictEqual((await post(W, H)).status, 401, 'a session token is not an API token');
  assert.strictEqual((await post(W, read.h)).status, 403);
  assert.strictEqual((await post(W, ctl.h)).status, 403);
  const ok = await post(W, trig.h);
  assert.strictEqual(ok.status, 200);
  assert.match(ok.headers['content-type'], /^text\/plain; charset=utf-8/);
  assert.strictEqual(ok.text, 'Lights on');
  assert.strictEqual((await post(`${A}/webhook/unknown`, trig.h)).status, 404);
  assert.strictEqual((await call('POST', W, { headers: trig.h, body: { source: 'siri' } })).status, 200, 'JSON body ignored');
  assert.strictEqual((await post(W, trig.h, { body: 'x'.repeat(70000) })).status, 413);
  // empty body without content type: webhook yes, ordinary routes no
  assert.strictEqual((await post(`${A}/tiles/${tid('Lamp')}/press`, ctl.h)).status, 415);
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Lamp')}/press`, { headers: ctl.h, body: {} })).status, 200);

  // scenes
  const run = (id, h) => post(`${A}/scenes/${encodeURIComponent(id)}/run`, h);
  runtime.cooldown.clear();
  const sc = await run(tid('Scene'), trig.h);
  assert.strictEqual(sc.status, 200);
  assert.match(sc.headers['content-type'], /^text\/plain/);
  assert.strictEqual((await run(tid('Lamp'), trig.h)).status, 404, 'not a scene tile');
  assert.strictEqual((await run('nope', trig.h)).status, 404);
  assert.strictEqual((await run(tid('Secret scene'), trig.h)).status, 403, 'invisible tile');
  assert.strictEqual((await run(tid('Scene'), read.h)).status, 403);
  assert.strictEqual((await run(tid('Scene'), { Cookie: `ac_user=${session}` })).status, 401);
  assert.strictEqual((await run(tid('Scene'), ctl.h)).status, 200, 'control token may run a scene');
  assert.strictEqual((await call('POST', `${A}/tiles/${tid('Lamp')}/press`, { headers: trig.h, body: {} })).status, 403, 'trigger token cannot press');
  for (const r of [ok, sc]) for (const id of [scene.id, both.id, hot.id]) assert.ok(!r.text.includes(id));

  // account scope: a trigger token cannot manage tokens or the PIN
  assert.strictEqual((await call('POST', `${A}/tokens`, { headers: trig.h, body: { label: 'x', scopes: ['trigger'] } })).status, 403);
  assert.strictEqual((await call('PUT', `${A}/pin`, { headers: trig.h, body: { oldPin: '1234', newPin: '5555' } })).status, 403);
  assert.strictEqual((await call('GET', `${A}/shortcuts`, { headers: trig.h })).status, 403);

  // shortcuts listing: no ids
  const sh = await call('GET', `${A}/shortcuts`, { headers: H });
  assert.strictEqual(sh.status, 200);
  assert.deepStrictEqual(sh.body.webhooks.map((w) => w.name).sort(), ['hot', 'lights', 'off']);
  assert.deepStrictEqual(sh.body.scenes.map((s) => s.label), ['Scene'], 'invisible scene tile is not listed');
  assert.strictEqual(sh.body.https, false);
  assert.ok(!sh.text.includes(scene.id) && !sh.text.includes(both.id));

  // rate limit: 10 per minute per token, then 429 with Retry-After; revoked token is 401
  const lim = await mkTok('Limit', ['trigger']);
  for (let i = 0; i < 10; i++) assert.strictEqual((await post(W, lim.h)).status, 200, `call ${i + 1}`);
  const limited = await post(W, lim.h);
  assert.strictEqual(limited.status, 429);
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  assert.strictEqual((await post(W, trig.h)).status, 200, 'other tokens are unaffected');
  // calls refused by the per-token limit must not eat the shared budget (per token is checked first)
  for (let i = 0; i < 70; i++) assert.strictEqual((await post(W, lim.h)).status, 429);
  assert.strictEqual((await post(W, trig.h)).status, 200, 'shared bucket not drained by a refused token');
  assert.strictEqual((await call('DELETE', `${A}/tokens/${trig.id}`, { headers: H, body: {} })).status, 200);
  assert.strictEqual((await post(W, trig.h)).status, 401, 'revoked');

  // G6a: with a language the replies come from the catalogue (German first); without it they stay English (pinned above)
  const i18n = require('../lib/core/i18n');
  assert.strictEqual(runtime.webhook('nope', { actor: 'Anna', lang: 'de' }).reply, i18n.t('de', 'reply.hook.unknown'));
  assert.strictEqual(runtime.webhook('nope', { actor: 'Anna', lang: 'en' }).reply, 'Unknown shortcut.');
  assert.strictEqual(runtime.webhook('hot', { actor: 'Anna', lang: 'de' }).reply, `${i18n.t('de', 'reply.hook.notRun')}: ${i18n.t('de', 'reply.hook.whyCondition')}`);
  assert.strictEqual(runtime.webhook('off', { actor: 'Anna', lang: 'en' }).reply, 'This automation is switched off.');
  assert.strictEqual(runtime.webhook('off', { actor: 'Anna', lang: 'de' }).reply, i18n.t('de', 'reply.hook.off'));

  server.closeAllConnections();
  server.close();
  console.log('webhook-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
