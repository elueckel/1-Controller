'use strict';
// /keys panel wizard ("Taster anlernen"): validation, keys.devices routes (incl. deny cases), alias handling, engine facts for "long",
// the wizard state machine with a fake clock, rule-editor helpers, no device write, no user port, backup, catalogue.
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, getSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { RuleStore } = require('../lib/rules/store');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { redactConfig } = require('../lib/core/backup');
const { evalTrigger } = require('../lib/rules/engine');
const { KeyLog, validateKeyDevice, MAX_DEVICES } = require('../lib/rules/keys');
const { createKeysRoutes } = require('../lib/web/keysRoutes');
const i18n = require('../lib/core/i18n');

const root = path.join(__dirname, '..');
const SHORT = 'KEY_PRESS_SHORT';
const LONG = 'KEY_PRESS_LONG';
const START = 'KEY_PRESS_LONG_START';
const STOP = 'KEY_PRESS_LONG_STOP';

(async () => {
  const { createWizard, tasterOptions, matchTrigger, pickLongEvent } = await import('../lib/web/admin-static/keys-wizard.mjs');
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const chans = [];
  for (const d of ['BTN', 'BTN2']) for (let c = 1; c <= (d === 'BTN' ? 4 : 2); c++) chans.push({ deviceId: d, channelIndex: c, field: 'keypress', capability: 'button', name: d === 'BTN' ? 'Wandtaster' : 'Fernbedienung', room: 'Flur', value: null });
  chans.push({ deviceId: 'LAMP', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lampe', room: 'Flur', value: false });
  registry.sync('hm', chans);
  const b = (d, c) => registry.idFor('hm', d, c, 'keypress');
  const [B1, B2, B3, B4, R1, R2] = [b('BTN', 1), b('BTN', 2), b('BTN', 3), b('BTN', 4), b('BTN2', 1), b('BTN2', 2)];
  const lamp = registry.idFor('hm', 'LAMP', 1, 'on');
  const slot = (id, kind = 'short') => ({ entityId: id, events: kind === 'short' ? [SHORT] : [STOP] });
  const good = () => ({ name: 'Flur 6-fach', keys: [{ name: 'Taste 1', short: slot(B1), long: slot(B1, 'long') }, { name: 'Taste 2', short: slot(B2), long: null }] });

  // ---- A: validateKeyDevice
  const val = (body, o = {}) => validateKeyDevice(body, { registry, devices: [], selfId: null, ...o });
  const v0 = val(good());
  assert.ok(v0.ok);
  assert.deepStrictEqual([v0.value.name, v0.value.aliases, v0.value.keys.length], ['Flur 6-fach', true, 2]);
  assert.ok(val({ ...good(), keys: [{ name: 'T', short: null, long: { entityId: B1, events: [START] } }] }).ok, 'long START is allowed');
  const mut = (f) => { const g = good(); f(g); return g; };
  const bad = (what, body, status = 400, o) => { const r = val(body, o); assert.ok(!r.ok && r.status === status, `${what}: ${JSON.stringify(r)}`); return r; };
  bad('empty name', mut((g) => { g.name = ' '; }));
  bad('31 chars', mut((g) => { g.name = 'x'.repeat(31); }));
  bad('newline', mut((g) => { g.name = 'a\nb'; }));
  bad('RLO', mut((g) => { g.name = 'a‮b'; }));
  bad('name number', mut((g) => { g.name = 5; }));
  bad('no keys', mut((g) => { g.keys = []; }));
  bad('13 keys', mut((g) => { g.keys = Array.from({ length: 13 }, (_, i) => ({ name: `T${i}`, short: slot(B1) })); }));
  bad('key name 25 chars', mut((g) => { g.keys[0].name = 'k'.repeat(25); }));
  bad('key name control', mut((g) => { g.keys[0].name = 'k\u0007'; }));
  bad('unknown top field', mut((g) => { g.color = 1; }));
  bad('unknown key field', mut((g) => { g.keys[0].color = 1; }));
  bad('unknown slot field', mut((g) => { g.keys[0].short.color = 1; }));
  bad('aliases not boolean', mut((g) => { g.aliases = 'yes'; }));
  bad('long [LONG]', mut((g) => { g.keys[0].long.events = [LONG]; }));
  bad('long both', mut((g) => { g.keys[0].long.events = [START, STOP]; }));
  bad('long SHORT', mut((g) => { g.keys[0].long.events = [SHORT]; }));
  bad('short STOP', mut((g) => { g.keys[0].short.events = [STOP]; }));
  bad('unknown entity', mut((g) => { g.keys[0].short.entityId = 'nope'; }));
  bad('lamp is no button', mut((g) => { g.keys[0].short.entityId = lamp; }));
  bad('same pair twice', mut((g) => { g.keys[1].short = slot(B1); }));
  bad('nothing learned', { name: 'X', keys: [{ name: 'T', short: null, long: null }] });
  bad('not an object', []);
  const stored = [{ id: 'kd-00000001', name: 'FLUR 6-FACH', keys: [{ name: 'A', short: slot(B3), long: null }] }];
  assert.strictEqual(bad('name taken (case-insensitive)', good(), 409, { devices: stored }).code, 'nameTaken');
  assert.strictEqual(bad('pair in another panel', { name: 'Anders', keys: [{ name: 'A', short: slot(B3) }] }, 409, { devices: stored }).code, 'taken');
  assert.ok(val({ name: 'Anders', keys: [{ name: 'A', short: slot(B4), long: slot(B3, 'long') }] }, { devices: stored }).ok, 'the same channel as long is a different pair');
  assert.ok(val({ name: 'FLUR 6-FACH', keys: [{ name: 'A', short: slot(B3) }] }, { devices: stored, selfId: 'kd-00000001' }).ok, 'a panel does not collide with itself');
  const many = Array.from({ length: MAX_DEVICES }, (_, i) => ({ id: `kd-${String(i).padStart(8, '0')}`, name: `P${i}`, keys: [] }));
  assert.strictEqual(bad('51st panel', good(), 409, { devices: many }).code, 'limit');

  // ---- B: HTTP
  const ruleStore = new RuleStore({ db, bus });
  const keyLog = new KeyLog({ db, bus, registry });
  const arbiter = new Arbiter({ db, bus, registry, send: async () => { throw new Error('no device write expected'); } });
  const lighting = { areas: () => [{ id: 'a1', name: 'Garten', triggerIds: [B2] }] };
  const auth = createAuth({ db });
  const server = createAdminServer({ registry, bus, getStatus: () => ({}), arbiter, auth, captureFile: null, ruleStore, routes: [createKeysRoutes({ keyLog, registry, ruleStore, lighting })] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const req = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: body === undefined ? headers : { ...headers, 'Content-Length': Buffer.byteLength(body) }, agent: false }, (res) => { let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => resolve({ status: res.statusCode, body: d })); });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };
  const send = (method, p, body, headers = J) => req(method, p, headers, typeof body === 'string' || body === undefined ? body : JSON.stringify(body));
  const snap = () => JSON.stringify([getSetting(db, 'keys.devices', null), chans.map((c, i) => registry.list()[i].alias)]);
  // rules: one with SHORT only, one with the default events, both on B1
  const mkRule = (name, events) => ruleStore.save({ enabled: true, name, triggers: [{ type: 'keypress', entityId: B1, ...(events ? { events } : {}) }], branches: [{ conditions: [], actions: [{ type: 'switch', entityId: lamp, on: true }] }] });
  const rShort = mkRule('Nur kurz', [SHORT]);
  const rDefault = mkRule('Standard');
  // an own alias on B2 must survive
  registry.setAlias(B2, 'Mein Name');
  let r = await send('POST', '/api/v1/keys/devices', good());
  assert.strictEqual(r.status, 201, r.body);
  const created = JSON.parse(r.body);
  assert.ok(/^kd-[0-9a-f]{8}$/.test(created.id));
  assert.deepStrictEqual(created.aliasKept, ['Flur 6-fach · Taste 2'], 'the own alias is reported as kept');
  assert.strictEqual(registry.get(B1).alias, 'Flur 6-fach · Taste 1');
  assert.strictEqual(registry.get(B2).alias, 'Mein Name');
  const row = getSetting(db, 'keys.devices', null);
  assert.deepStrictEqual([row.length, row[0].name, row[0].aliases, row[0].keys[0].long], [1, 'Flur 6-fach', true, slot(B1, 'long')]);
  let api = JSON.parse((await send('GET', '/api/v1/keys')).body);
  const dv = api.devices[0];
  const names = (s) => s.users.map((u) => u.name).sort();
  assert.deepStrictEqual(names(dv.keys[0].short), ['Nur kurz', 'Standard'], 'short: the SHORT rule and the default rule');
  assert.deepStrictEqual(names(dv.keys[0].long), ['Standard'], 'long: only the default rule (it holds LONG_STOP)');
  assert.deepStrictEqual(dv.keys[1].short.users.map((u) => u.kind), ['lighting'], 'lighting reacts to every press');
  assert.deepStrictEqual(dv.keys[1].long, null);
  assert.deepStrictEqual([dv.keys[0].short.present, dv.keys[0].short.room, dv.keys[0].short.deviceName], [true, 'Flur', 'Wandtaster']);
  // rename: aliases follow
  r = await send('PUT', `/api/v1/keys/devices/${created.id}`, { ...good(), name: 'Diele' });
  assert.strictEqual(r.status, 200, r.body);
  assert.strictEqual(registry.get(B1).alias, 'Diele · Taste 1');
  assert.strictEqual(registry.get(B2).alias, 'Mein Name');
  // switching aliases off resets only the computed one
  r = await send('PUT', `/api/v1/keys/devices/${created.id}`, { ...good(), name: 'Diele', aliases: false });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(registry.get(B1).alias, null);
  assert.strictEqual(registry.get(B2).alias, 'Mein Name');
  await send('PUT', `/api/v1/keys/devices/${created.id}`, { ...good(), name: 'Diele' });
  assert.strictEqual(registry.get(B1).alias, 'Diele · Taste 1');
  // a gone channel shows the warning
  registry.sync('hm', chans.filter((c) => !(c.deviceId === 'BTN' && c.channelIndex === 2)), { full: true });
  api = JSON.parse((await send('GET', '/api/v1/keys')).body);
  assert.deepStrictEqual([api.devices[0].keys[1].short.present, api.devices[0].keys[1].short.warnings.map((w) => w.code)], [false, ['gone']]);
  registry.sync('hm', chans);
  // deny cases leave everything as it is (GET, POST, PUT, DELETE)
  let before = snap();
  const same = async (what, res, status) => { assert.strictEqual(res.status, status, `${what}: ${res.body}`); assert.strictEqual(snap(), before, `${what}: unchanged`); };
  const url = `/api/v1/keys/devices/${created.id}`;
  await same('DELETE without confirm', await send('DELETE', url, {}), 400);
  await same('DELETE confirm false', await send('DELETE', url, { confirm: false }), 400);
  await same('DELETE no body', await send('DELETE', url, '{nope'), 400);
  await same('unknown id', await send('DELETE', '/api/v1/keys/devices/kd-ffffffff', { confirm: true }), 404);
  await same('malformed id', await send('PUT', '/api/v1/keys/devices/nope', good()), 404);
  await same('PUT unknown id', await send('PUT', '/api/v1/keys/devices/kd-ffffffff', good()), 404);
  await same('POST unknown field', await send('POST', '/api/v1/keys/devices', { ...good(), name: 'Z', x: 1 }), 400);
  await same('POST duplicate name', await send('POST', '/api/v1/keys/devices', good()), 409);
  await same('PUT taken by nobody but bad events', await send('PUT', url, mut((g) => { g.keys[0].long.events = [LONG]; })), 400);
  for (const [method, p, body] of [['POST', '/api/v1/keys/devices', { ...good(), name: 'Neu' }], ['PUT', url, { ...good(), name: 'Neu' }], ['DELETE', url, { confirm: true }]]) {
    await same(`${method} text/plain`, await send(method, p, JSON.stringify(body), { 'Content-Type': 'text/plain' }), 415);
    await same(`${method} over 64 KB`, await send(method, p, JSON.stringify({ ...body, pad: 'n'.repeat(70000) })), 413);
    await same(`${method} evil host`, await send(method, p, body, { ...J, Host: 'evil.example' }), 421);
    await same(`${method} proxy header`, await send(method, p, body, { ...J, 'X-Forwarded-For': '1.2.3.4' }), 403);
  }
  for (const p of ['/api/v1/keys', '/keys']) await same(`GET ${p} evil host`, await send('GET', p, undefined, { Host: 'evil.example' }), 421);
  await same('GET proxy header', await send('GET', '/api/v1/keys', undefined, { 'X-Forwarded-For': '1.2.3.4' }), 403);
  // delete with confirm: computed alias reset, own alias kept, rules untouched
  r = await send('DELETE', url, { confirm: true });
  assert.strictEqual(r.status, 200, r.body);
  assert.deepStrictEqual(JSON.parse(r.body), { ok: true });
  assert.deepStrictEqual(getSetting(db, 'keys.devices', null), []);
  assert.strictEqual(registry.get(B1).alias, null);
  assert.strictEqual(registry.get(B2).alias, 'Mein Name');
  assert.strictEqual(ruleStore.cachedList().length, 2, 'rules unchanged');
  assert.ok(ruleStore.get ? ruleStore.get(rShort.id) : true);
  // a restored row that is not an array reads as []
  db.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run('keys.devices', JSON.stringify({ broken: true }));
  assert.deepStrictEqual(JSON.parse((await send('GET', '/api/v1/keys')).body).devices, []);
  db.prepare('DELETE FROM settings WHERE key = ?').run('keys.devices');
  // page markup
  const page = (await send('GET', '/keys')).body;
  for (const id of ['keys-devices', 'keys-wizard', 'keys-live', 'keys-all', 'keys-list', 'keys-recent']) assert.ok(page.includes(`id="${id}"`), id);
  assert.strictEqual([...page.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>/g)].length, 0, 'no inline script');
  assert.ok(/<details class="ac-adv"><summary>[^<]+<\/summary>[\s\S]*id="keys-list"/.test(page), 'the old list is folded');
  // password on, no session: 401 for every method
  before = snap();
  await send('POST', '/api/v1/auth/password', { password: 'longenough', password2: 'longenough' });
  await send('POST', '/api/v1/auth/confirm', {});
  await same('401 GET', await send('GET', '/api/v1/keys'), 401);
  await same('401 POST', await send('POST', '/api/v1/keys/devices', good()), 401);
  await same('401 PUT', await send('PUT', url, good()), 401);
  await same('401 DELETE', await send('DELETE', url, { confirm: true }), 401);
  assert.strictEqual(arbiter.history({ limit: 10 }).length, 0, 'no command was created');
  server.close();
  keyLog.stop();

  // ---- C: the engine fires "long" (STOP only) exactly once per long press, "short" never on it
  const trig = (events) => ({ type: 'keypress', entityId: B1, events });
  const fires = (t, seq) => seq.filter((e) => evalTrigger(t, { keypress: { entityId: B1, channelEventType: e } }, 0, 'r').fired).length;
  const longPress = [START, LONG, LONG, LONG, STOP];
  assert.strictEqual(fires(trig([STOP]), longPress), 1);
  assert.strictEqual(fires(trig([SHORT]), longPress), 0);
  assert.strictEqual(fires(trig([SHORT]), [SHORT]), 1);
  assert.strictEqual(fires(trig(undefined), longPress), 1, 'the default events also fire once on a long press');

  // ---- D: wizard
  const clock = () => {
    let t = 0;
    let n = 0;
    const timers = new Map();
    return {
      now: () => t, setTimer: (f, ms) => { timers.set(++n, { at: t + ms, f }); return n; }, clearTimer: (id) => timers.delete(id), pending: () => timers.size,
      advance(ms) { const end = t + ms; for (;;) { const nx = [...timers.entries()].filter(([, x]) => x.at <= end).sort((a, c) => a[1].at - c[1].at)[0]; if (!nx) break; timers.delete(nx[0]); t = nx[1].at; nx[1].f(); } t = end; },
    };
  };
  const ents = new Map([[B1, { name: 'Wandtaster', deviceName: 'Wandtaster', channelIndex: 1, room: 'Flur', longPress: true }], [B2, { name: 'Wandtaster', deviceName: 'Wandtaster', channelIndex: 2, room: 'Flur', longPress: true }],
    [B3, { name: 'Wandtaster', deviceName: 'Wandtaster', channelIndex: 3, room: 'Flur', longPress: false }], [R1, { name: 'Fernbedienung', deviceName: 'Fernbedienung', channelIndex: 1, room: 'Flur', longPress: true }]]);
  const press = (id, type) => ({ entityId: id, eventType: type, name: id === null ? '' : ents.get(id).name, device: id === null ? 'DEVX' : ents.get(id).deviceName, channelIndex: id === null ? 9 : ents.get(id).channelIndex, room: 'Flur' });
  const mk = (cfg = {}) => {
    const c = clock();
    const w = createWizard({ count: 2, names: ['Taste 1', 'Taste 2'], entities: ents, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, ...cfg });
    w.start();
    return { c, w, ev: (id, type) => w.event(press(id, type)), st: () => w.state() };
  };
  // normal run: short 1, long 1 (START, LONG, LONG, STOP), short 2, long 2
  let h = mk();
  assert.deepStrictEqual([h.st().phase, h.st().steps.map((s) => `${s.key}${s.kind}`)], ['listen', ['0short', '0long', '1short', '1long']]);
  h.ev(B1, SHORT); assert.strictEqual(h.st().phase, 'settle');
  h.ev(B1, SHORT); assert.strictEqual(h.st().phase, 'settle', 'a double press is ignored');
  h.c.advance(1200); assert.deepStrictEqual([h.st().phase, h.st().cur], ['listen', 1]);
  for (const t of [START, LONG, LONG]) { h.ev(B1, t); h.c.advance(300); }
  assert.strictEqual(h.st().phase, 'settleLong');
  h.ev(B1, STOP);
  assert.deepStrictEqual([h.st().phase, h.st().cur], ['listen', 2], 'STOP ends the long step at once');
  assert.deepStrictEqual(h.st().steps[1].result.seen, [START, LONG, STOP]);
  h.ev(B1, LONG); h.ev(B1, STOP); assert.strictEqual(h.st().cur, 2, 'late long events of the step just taken are swallowed');
  h.c.advance(2100);
  h.ev(B2, SHORT); h.c.advance(1200);
  h.ev(B2, LONG); h.ev(B2, STOP);
  assert.strictEqual(h.st().phase, 'review');
  assert.strictEqual(h.st().steps[3].status, 'done');
  assert.deepStrictEqual(h.w.result()[0], { name: 'Taste 1', short: slot(B1), long: slot(B1, 'long') });
  assert.ok(h.w.canSave());
  assert.strictEqual(h.c.pending(), 0, 'no timer left in review');
  // only LONG reported (no START, no STOP): unusable
  h = mk({ count: 1, names: ['T'] });
  h.ev(B1, SHORT); h.c.advance(1200);
  h.ev(B1, LONG); h.ev(B1, LONG); h.c.advance(1500);
  assert.deepStrictEqual([h.st().phase, h.st().code], ['blocked', 'longUnusable']);
  // only START (no release): START is used
  h.w.retry(); h.ev(B1, START); h.c.advance(1500);
  assert.strictEqual(h.st().phase, 'review');
  assert.deepStrictEqual(h.w.result()[0].long, { entityId: B1, events: [START] });
  assert.deepStrictEqual([pickLongEvent([LONG, STOP, START]), pickLongEvent([LONG, START]), pickLongEvent([LONG]), pickLongEvent([])], [[STOP], [START], null, null]);
  // wrong kind both ways, ignoring while blocked
  h = mk({ count: 1, names: ['T'] });
  h.ev(B1, STOP); assert.deepStrictEqual([h.st().phase, h.st().code, h.st().info.want], ['blocked', 'wrongKind', 'short']);
  h.ev(B1, SHORT); assert.strictEqual(h.st().phase, 'blocked', 'presses are ignored while blocked');
  h.w.retry(); h.ev(B1, SHORT); h.c.advance(1200);
  h.ev(B1, SHORT); assert.deepStrictEqual([h.st().code, h.st().info.want, h.st().canShortOnly], ['wrongKind', 'long', true]);
  h.w.shortOnly();
  assert.deepStrictEqual([h.st().phase, h.st().steps[1].status, h.st().steps[1].info.reason], ['review', 'skipped', 'shortOnly']);
  assert.deepStrictEqual(h.w.result()[0].long, null);
  // multiple, unknown, timeout then retry then success, skip
  h = mk({ count: 1, names: ['T'], lang: false });
  h.ev(B1, SHORT); h.ev(B2, SHORT);
  assert.deepStrictEqual([h.st().code, h.st().info.names], ['multiple', ['Wandtaster', 'Wandtaster']]);
  h.w.retry(); h.ev(null, SHORT);
  assert.deepStrictEqual([h.st().code, h.st().info.device, h.st().info.channel], ['unknown', 'DEVX', 9]);
  h.w.retry(); h.c.advance(60001);
  assert.deepStrictEqual([h.st().phase, h.st().code], ['blocked', 'timeout']);
  h.w.retry(); h.ev(B1, SHORT); h.c.advance(1200);
  assert.deepStrictEqual([h.st().phase, h.st().steps.length], ['review', 1], 'lang=false: one step per key');
  h = mk({ count: 1, names: ['T'], lang: false });
  h.w.skip(); assert.deepStrictEqual([h.st().phase, h.w.canSave()], ['review', false]);
  h.w.relearn(0, 'short'); assert.strictEqual(h.st().phase, 'listen');
  h.ev(B2, SHORT); h.c.advance(1200); assert.ok(h.w.canSave());
  assert.deepStrictEqual(h.w.result()[0].short, slot(B2));
  // duplicate within the run, taken by another panel
  h = mk();
  h.ev(B1, SHORT); h.c.advance(1200); h.w.shortOnly();
  h.ev(B1, SHORT); h.c.advance(1200);
  assert.deepStrictEqual([h.st().code, h.st().info.key, h.st().info.kind], ['duplicate', 0, 'short'], 'the same key pressed twice is no silent reassignment');
  h = mk({ taken: new Map([[`${B1}|short`, 'Flur · Taste 9']]), count: 1, names: ['T'] });
  h.ev(B1, SHORT); assert.strictEqual(h.st().phase, 'settle');
  h.c.advance(1200); assert.deepStrictEqual([h.st().code, h.st().info.label], ['taken', 'Flur · Taste 9']);
  // automatic shortOnly for a channel without long press; otherDevice hint
  h = mk({ names: ['A', 'B'] });
  h.ev(B3, SHORT); h.c.advance(1200);
  assert.deepStrictEqual([h.st().steps[1].status, h.st().steps[1].info.reason, h.st().cur], ['skipped', 'shortOnly', 2]);
  h.ev(R1, SHORT); h.c.advance(1200);
  assert.strictEqual(h.st().steps[2].result.hint, 'otherDevice');
  // long on another channel than short: confirm -> accept / retry
  h = mk({ count: 1, names: ['T'] });
  h.ev(B1, SHORT); h.c.advance(1200);
  h.ev(B2, STOP);
  assert.deepStrictEqual([h.st().phase, h.st().code], ['confirm', 'otherEntity']);
  h.w.accept();
  assert.deepStrictEqual([h.st().phase, h.w.result()[0].long], ['review', slot(B2, 'long')]);
  h = mk({ count: 1, names: ['T'] });
  h.ev(B1, SHORT); h.c.advance(1200); h.ev(B2, STOP);
  h.w.retry(); assert.strictEqual(h.st().phase, 'listen'); h.ev(B1, STOP);
  assert.deepStrictEqual([h.st().phase, h.w.result()[0].long], ['review', slot(B1, 'long')]);
  // cancel and offline: no result, nothing pending
  h = mk(); h.w.cancel(); assert.deepStrictEqual([h.st().phase, h.c.pending()], ['cancelled', 0]); h.ev(B1, SHORT); assert.strictEqual(h.st().phase, 'cancelled');
  h = mk(); h.w.offline(); assert.deepStrictEqual([h.st().phase, h.st().code], ['cancelled', 'offline']);
  // relearn one step of a stored panel: only that step is asked
  const existing = [{ short: slot(B1), long: slot(B1, 'long') }, { short: slot(B2), long: null }];
  h = mk({ existing, only: [{ key: 1, kind: 'long' }] });
  assert.deepStrictEqual([h.st().cur, h.st().steps.map((s) => s.status)], [3, ['done', 'done', 'done', 'todo']]);
  h.ev(B2, STOP);
  assert.deepStrictEqual([h.st().phase, h.w.result()[1].long, h.w.result()[0].short], ['review', slot(B2, 'long'), slot(B1)]);
  h.w.setName(1, 'Neu'); assert.strictEqual(h.w.result()[1].name, 'Neu');
  // helpers of the rule editor
  const devs = [{ id: 'kd-00000001', name: 'Flur', keys: [{ name: 'T1', short: slot(B1), long: slot(B1, 'long') }, { name: 'T2', short: slot(B2), long: null }] }];
  const opts = tasterOptions(devs, { short: 'kurz', long: 'lang' });
  assert.deepStrictEqual(opts.map((x) => x.label), ['Flur · T1 · kurz', 'Flur · T1 · lang', 'Flur · T2 · kurz']);
  assert.strictEqual(new Set(opts.map((x) => x.value)).size, 3);
  const mt = (t) => matchTrigger(devs, t);
  assert.strictEqual(mt({ entityId: B1, events: [SHORT] }).value, opts[0].value);
  assert.strictEqual(mt({ entityId: B1, events: [STOP] }).value, opts[1].value);
  assert.deepStrictEqual([mt({ entityId: B1 }).both, mt({ entityId: B1 }).value], [true, opts[0].value], 'default events on a channel with short and long = both');
  assert.deepStrictEqual(mt({ entityId: B2 }), { value: '', both: false, other: true }, 'default events on a short-only channel: not the same');
  assert.deepStrictEqual(mt({ entityId: B1, events: [LONG] }), { value: '', both: false, other: true });
  assert.deepStrictEqual(mt({ entityId: B4, events: [SHORT] }), { value: '', both: false, other: false });
  assert.deepStrictEqual(matchTrigger([], { entityId: B1 }), { value: '', both: false, other: false });

  // ---- E: the user port knows nothing about it
  for (const f of ['lib/web/userApi.js', 'lib/web/user.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(!src.includes('/api/v1/keys') && !src.includes('keys.devices'), `${f} must not touch /keys`);
  }

  // ---- F: backup redaction leaves keys.devices alone
  const rdb = openDb(':memory:');
  const rows = [{ id: 'kd-00000001', name: 'Flur', aliases: true, created: 1, updated: 1, keys: [{ name: 'T1', short: slot(B1), long: null }] }];
  rdb.prepare('INSERT INTO settings(key, value) VALUES (?, ?)').run('keys.devices', JSON.stringify(rows));
  const hits = redactConfig(rdb.db || rdb);
  assert.ok(!JSON.stringify(hits).includes('keys.'), 'no redaction hit');
  assert.deepStrictEqual(getSetting(rdb, 'keys.devices'), rows);

  // ---- G: source guard: reading and settings only
  for (const f of ['lib/rules/keys.js', 'lib/web/keysRoutes.js', 'lib/web/admin-static/keys-wizard.mjs']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
    for (const w of ['arbiter', '.command(', 'sendHm', '.send(', 'connector.']) assert.ok(!src.includes(w), `${f} must not contain ${w}`);
  }

  // ---- H: catalogue
  const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
  const want = ['keys.dev.', 'keys.wiz.', 'keys.kind.', 'keys.pick.', 'help.keys.devices.', 'keys.warn.gone', 'keys.all.fold', 'keys.col.channel'];
  const ks = Object.keys(cats.de).filter((k) => want.some((p) => k.startsWith(p)));
  assert.ok(ks.length > 50, `found ${ks.length} keys`);
  for (const k of ks) {
    assert.ok(typeof cats.en[k] === 'string' && cats.en[k], `en ${k} missing`);
    assert.notStrictEqual(cats.de[k], cats.en[k], `${k}: de equals en`);
  }
  assert.ok(!cats.de['help.page.automation.keys.long'].includes('nur Name und Notiz') && !cats.en['help.page.automation.keys.long'].includes('Only the name and the note'));
  // every t('keys.…') key used by the browser modules exists
  for (const f of ['keys.mjs', 'rules-editor.mjs']) {
    const src = fs.readFileSync(path.join(root, 'lib/web/admin-static', f), 'utf8');
    for (const m of src.matchAll(/\bT?\bt?\(\s*'(keys\.[\w.]+)'/g)) assert.ok(cats.de[m[1]] && cats.en[m[1]], `${f}: ${m[1]} not in the catalogue`);
  }

  // grouping helpers of the /keys page (appended)
  {
    const { groupPanelKeys, groupChannels } = await import('../lib/web/admin-static/keys-wizard.mjs');
    const sl = (deviceName, room) => ({ deviceName, room });
    const g = groupPanelKeys([{ short: sl('A', 'Flur') }, { short: null, long: null }, { short: sl('B', 'Flur') }, { long: sl('A', 'Flur') }]);
    assert.deepStrictEqual(g.map((x) => [x.label, x.keys]), [['A · Flur', [0, 1, 3]], ['B · Flur', [2]]]);
    const ch = [{ name: 'T1', deviceName: 'A', room: 'Flur' }, { name: 'T2', deviceName: 'A', room: 'Flur' }, { name: 'T1', deviceName: 'A', room: 'Bad' }];
    assert.deepStrictEqual(groupChannels(ch).map((x) => [x.label, x.items.length, x.match]), [['A · Flur', 2, false], ['A · Bad', 1, false]]);
    assert.deepStrictEqual(groupChannels(ch, ' bad ').map((x) => [x.label, x.match]), [['A · Bad', true]]);
    for (const l of ['de', 'en']) { const c = i18n.readModuleJson(`i18n-${l}.mjs`); assert.ok(c['keys.all.channels'] && c['keys.dev.warns']); }
    assert.notStrictEqual(i18n.readModuleJson('i18n-de.mjs')['keys.all.channels'], i18n.readModuleJson('i18n-en.mjs')['keys.all.channels']);
  }
  console.log('keys-wizard-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
