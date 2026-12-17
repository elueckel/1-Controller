'use strict';
// Chat intents: strict parsing, time windows, tile ops and every deny case of authorize() (pure, no network).
const assert = require('node:assert');
const { build } = require('./ai-fixture');
const { validateRule } = require('../lib/rules/schema');
const { INTENT_TYPES, parseReply, resolveWhen, window: win, tileOps, tileBody, resolve, authorize, execute, IntentError } = require('../lib/ai/intents');

const tz = 'Europe/Berlin';
const NOW = Date.UTC(2026, 2, 28, 20, 0); // Sat 28 Mar 2026 21:00 Berlin, the day before DST starts

// ---- parseReply
const ok = (o) => parseReply(JSON.stringify(o));
const bad = (o, why) => assert.strictEqual((typeof o === 'string' ? parseReply(o) : ok(o)).ok, false, why || JSON.stringify(o).slice(0, 60));
const tile = { type: 'tile', ref: 't1', op: 'on' };
assert.deepStrictEqual(ok({ reply: 'Hi' }), { ok: true, reply: 'Hi', intents: [], choices: [] });
assert.strictEqual(parseReply('```json\n{"reply":"Hi","intents":[{"type":"tile","ref":"t1","op":"on"}]}\n```').ok, true, 'fenced answer');
assert.strictEqual(ok({ reply: 'x', intents: [tile], choices: ['t2', 'z1', 'r1', 'k1', 'v1'] }).ok, true);
bad({ reply: 'x', extra: 1 }, 'extra top-level key');
bad({ reply: 'x', intents: [{ ...tile, extra: 1 }] }, 'extra intent key');
bad({ reply: 'x', intents: Array(6).fill(tile) }, '6 intents');
bad({ reply: 'x', intents: [{ type: 'lock', ref: 't1', op: 'on' }] }, 'unknown type');
bad({ reply: 'x', intents: [{ ...tile, op: 'unlock' }] }, 'op unlock');
bad({ reply: 'x', intents: [{ type: 'tile', ref: 't1', op: 'set', percent: 150 }] }, 'percent 150');
bad({ reply: 'x', intents: [{ type: 'tile', ref: 't1', op: 'set', percent: 5.5 }] }, 'fractional percent');
bad({ reply: 'x', intents: [{ type: 'tile', ref: 't1', op: 'set' }] }, 'set needs percent or value');
bad({ reply: 'x', intents: [{ type: 'tile', ref: 't1', op: 'set', percent: 5, value: 3 }] }, 'set needs exactly one');
bad({ reply: 'x', intents: [{ type: 'tile', ref: 't1', op: 'on', percent: 5 }] }, 'percent only with set');
bad({ reply: 'x', intents: [{ ...tile, ref: 'x1' }] }, 'ref x1');
bad({ reply: 'x', intents: [{ ...tile, ref: 'z1' }] }, 'wrong ref kind for the type');
bad({ reply: 'x', intents: [{ type: 'skip', ref: 'r1', until: { minutes: 5, date: 'today' } }] }, 'minutes and date together');
bad({ reply: 'x', intents: [{ type: 'skip', ref: 'r1', until: { date: '2026-02-30' } }] }, 'not a real date');
bad({ reply: 'x', intents: [{ type: 'skip', ref: 'r1', until: { minutes: 50000 } }] }, 'minutes too large');
bad({ reply: 'x', intents: [{ type: 'skip', ref: 'r1' }] }, 'skip needs until');
bad({ reply: 'x', intents: [{ type: 'climate', ref: 'z1', op: 'pause' }] }, 'pause needs until');
bad({ reply: 'x', intents: [{ type: 'climate', ref: 'z1', op: 'set' }] }, 'set needs value');
bad({ reply: 'x', intents: [{ type: 'climateMode', mode: 'boost' }] }, 'unknown mode');
bad({ reply: 'x'.repeat(401) }, 'long reply');
bad('not json');
bad('[]');
bad(JSON.stringify({ reply: 'x'.repeat(17000) }), 'over 16 KB');
assert.strictEqual(ok({ reply: 'a\u0000b\n c' }).reply, 'a b c', 'reply is sanitized');

// ---- time (Europe/Berlin, DST starts on the next day)
assert.strictEqual(new Date(resolveWhen({ date: 'tomorrow' }, 'until', { now: NOW, tz })).toISOString(), '2026-03-29T21:59:59.999Z');
assert.strictEqual(new Date(resolveWhen({ date: 'tomorrow', time: '00:00' }, 'from', { now: NOW, tz })).toISOString(), '2026-03-28T23:00:00.000Z');
assert.strictEqual(resolveWhen({ minutes: 90 }, 'until', { now: NOW, tz }), NOW + 90 * 60000);
const w = win({ from: { date: 'tomorrow', time: '00:00' }, until: { date: 'tomorrow' } }, { now: NOW, tz });
assert.deepStrictEqual([w.from, w.until], [Date.UTC(2026, 2, 28, 23), Date.UTC(2026, 2, 29, 21, 59, 59, 999)]);
assert.strictEqual(win({ from: { date: 'today', time: '00:00' }, until: { minutes: 60 } }, { now: NOW, tz }).from, NOW, 'a start in the past moves to now');
assert.throws(() => win({ until: { date: 'today', time: '10:00' } }, { now: NOW, tz }), /already passed/);
assert.strictEqual(win({ until: { minutes: 43200 } }, { now: NOW, tz }).until, NOW + 43200 * 60000);
assert.throws(() => win({ until: { date: '2026-04-28' } }, { now: NOW, tz }), /30 days/, 'a date 31 days ahead');
assert.throws(() => win({ from: { minutes: 120 }, until: { minutes: 60 } }, { now: NOW, tz }), /before/);
assert.throws(() => resolveWhen({ date: '2026-02-30' }, 'until', { now: NOW, tz }), IntentError);

(async () => {
  const f = build();
  const { registry, ruleStore, panels, variables, ids } = f;
  registry.sync('hm', [
    { deviceId: 'SH', channelIndex: 1, field: 's', capability: 'shutter', name: 'Blind', room: 'Bad', value: 1 },
    { deviceId: 'CO', channelIndex: 1, field: 'c', capability: 'colour', name: 'Colour', room: 'Bad', value: 0 },
  ]);
  const shut = registry.idFor('hm', 'SH', 1, 's');
  const rule = (name, actions, extra = {}) => {
    const v = validateRule({ name, enabled: true, triggers: [{ type: 'manual' }], branches: [{ conditions: [], actions }], ...extra }, f);
    assert.ok(v.ok, JSON.stringify(v.errors));
    return ruleStore.save(v.rule);
  };
  const sceneOk = rule('Movie', [{ type: 'switch', entityId: ids.sw, on: true }]);
  const sceneLock = rule('Night', [{ type: 'lock', entityId: ids.lock, targetLockState: 'LOCKED', label: 'Door' }]);
  const sceneMsg = rule('Alert', [{ type: 'message', text: 'hi' }], { category: 'Alerts' });
  const timed = rule('Blinds', [{ type: 'shutter', entityId: shut, level: 50 }], { category: 'Comfort' });
  let n = 0;
  const publish = (link, extra = {}) => {
    const p = panels.save({ name: `P${++n}`, tiles: [{ label: 'T', icon: 'light', visibleTo: 'everyone', link, ...extra }] });
    assert.ok(panels.publish(p.id).ok, JSON.stringify(panels.publish(p.id).errors));
    return panels.tile(p.draft.tiles[0].id).tile;
  };
  const link = {
    sw: { type: 'entity', entityId: ids.sw, action: 'toggle' }, dim: { type: 'entity', entityId: ids.dim, action: 'level' },
    shut: { type: 'entity', entityId: shut, action: 'level' }, shutT: { type: 'entity', entityId: shut, action: 'toggle' }, heat: { type: 'entity', entityId: ids.heat, action: 'setpoint' },
    scene: { type: 'scene', ruleId: sceneOk.id }, sceneLock: { type: 'scene', ruleId: sceneLock.id }, auto: { type: 'automation', ruleId: timed.id }, autoLock: { type: 'automation', ruleId: sceneLock.id },
    fixed: { type: 'fixed', entityId: shut, value: 0.3, tilt: 0.5 }, val: { type: 'entity', entityId: ids.temp, action: 'none' }, vr: { type: 'variable', varId: 'var-1', action: 'none' },
  };
  const T = Object.fromEntries(Object.entries(link).map(([k, l]) => [k, publish(l, l.type === 'automation' ? { visibleTo: 'household' } : {})]));
  const ent = (id) => registry.get(id);
  const ops = (k) => tileOps(T[k], T[k].link.entityId ? ent(T[k].link.entityId) : null, T[k].link.ruleId ? ruleStore.get(T[k].link.ruleId) : null);
  assert.deepStrictEqual([ops('sw'), ops('dim'), ops('shut'), ops('shutT'), ops('heat'), ops('scene'), ops('auto'), ops('fixed')],
    [['on', 'off'], ['on', 'off', 'set'], ['open', 'close', 'set'], ['open', 'close'], ['set'], ['run'], ['on', 'off'], ['run']]);
  assert.deepStrictEqual([ops('val'), ops('vr'), ops('sceneLock'), ops('autoLock')], [null, null, null, null], 'read-only and lock-touching tiles have no ops');
  const pkTile = { ...T.scene, passkey: true };
  assert.strictEqual(tileOps(pkTile, null, ruleStore.get(pkTile.link.ruleId)), null, 'a Face ID button is never offered to chat');
  const body = (k, op, o) => tileBody(op, T[k], T[k].link.entityId ? ent(T[k].link.entityId) : null, o);
  assert.deepStrictEqual([body('shut', 'set', { percent: 30 }), body('shut', 'open'), body('shut', 'close'), body('dim', 'set', { percent: 40 }), body('dim', 'on'), body('dim', 'off')],
    [{ value: 0.7 }, { value: 0 }, { value: 1 }, { value: 0.4 }, { value: 1 }, { value: 0 }]);
  assert.deepStrictEqual([body('sw', 'on'), body('shutT', 'open'), body('heat', 'set', { value: 21 }), body('scene', 'run'), body('auto', 'off')], [{ value: true }, { value: true }, { value: 21 }, {}, { value: false }]);
  assert.throws(() => body('dim', 'set', {}), IntentError);

  // ---- authorize
  const settings = { intents: [...INTENT_TYPES], variables: [{ id: 'var-1', values: [true, false] }], skipRules: [], skipCategories: ['Comfort'] };
  const zone = { id: 'z-1', name: 'Kids', setpoints: { comfort: 21, eco: 18.2, away: 16 }, visibleTo: 'everyone' };
  const capp = { MODES: ['comfort', 'eco', 'away'], allowed: (r) => r !== 'guest', zonesFor: () => [zone], checkTarget: (z, v) => (typeof v === 'number' && v >= 5 && v <= 30 && Math.abs(v * 2 - Math.round(v * 2)) < 1e-9 ? null : 'bad') };
  const deps = (o = {}) => ({ panels, ruleStore, registry, variables, capp, settings, tz, lang: 'en', skippable: (id) => id === timed.id || id === sceneMsg.id || id === sceneLock.id, ...o }); // lang 'en': the English assertions below stay verbatim
  const anna = { user: { id: 'u1', name: 'Anna', role: 'user' }, scopes: ['read', 'control', 'view', 'account'], tokenId: 'tk1' };
  const refs = new Map([['t1', { kind: 'tile' }]]);
  const act = (k, op, o = {}) => ({ type: 'tile', tileId: T[k].id, linkSig: JSON.stringify(T[k].link), op, ...o });
  const auth1 = (a, d = deps(), who = anna) => authorize(a, d, who, NOW);
  const good = auth1(act('shut', 'set', { percent: 30 }));
  assert.ok(good.ok && good.line === 'Open “T” to 30 %' && good.action.body.value === 0.7, JSON.stringify(good));
  assert.ok(auth1(act('scene', 'run')).ok);
  assert.strictEqual(auth1(act('heat', 'set', { value: 22 })).line, 'Set “T” to 22 °C');
  assert.ok(!auth1(act('heat', 'set', { value: 99 })).ok, 'setpoint outside the thermostat range');
  const denied = (a, d, who, why) => { const r = auth1(a, d, who); assert.strictEqual(r.ok, false, why); return r; };
  denied(act('sceneLock', 'run'), undefined, undefined, 'scene with a lock action');
  denied(act('autoLock', 'on'), undefined, undefined, 'automation with a lock action');
  denied(act('val', 'on'), undefined, undefined, 'read-only value tile');
  denied(act('sw', 'run'), undefined, undefined, 'op not offered for the tile');
  // a lock entity tile and a fixed tile on a lock cannot even be published for everyone; admins-only ones are still refused
  const lockTile = publish({ type: 'entity', entityId: ids.lock, action: 'toggle' }, { visibleTo: 'admins', icon: 'lock' });
  const admin = { user: { id: 'u2', name: 'Bob', role: 'admin' }, scopes: anna.scopes, tokenId: 'tk2' };
  denied({ type: 'tile', tileId: lockTile.id, linkSig: JSON.stringify(lockTile.link), op: 'on' }, undefined, admin, 'lock tile, even for an admin');
  const fixedLock = publish({ type: 'fixed', entityId: ids.lock, value: 'UNLOCKED' }, { visibleTo: 'admins', icon: 'lock' });
  denied({ type: 'tile', tileId: fixedLock.id, linkSig: JSON.stringify(fixedLock.link), op: 'run' }, undefined, admin, 'fixed tile on a lock');
  const adminsOnly = publish(link.sw, { visibleTo: 'admins' });
  denied({ type: 'tile', tileId: adminsOnly.id, linkSig: JSON.stringify(adminsOnly.link), op: 'on' }, undefined, anna, 'admins tile for role user');
  assert.ok(auth1({ type: 'tile', tileId: adminsOnly.id, linkSig: JSON.stringify(adminsOnly.link), op: 'on' }, undefined, admin).ok);
  denied(act('sw', 'on'), undefined, { ...anna, user: { ...anna.user, role: 'guest' } }, 'guest');
  denied(act('sw', 'on'), undefined, { ...anna, scopes: ['read', 'account'] }, 'no control scope');
  denied(act('sw', 'on'), undefined, { ...anna, scopes: ['read', 'control'] }, 'no account scope (API token)');
  denied(act('sw', 'on'), deps({ settings: { ...settings, intents: ['variable'] } }), undefined, 'intent group switched off');
  denied({ ...act('sw', 'on'), linkSig: '{}' }, undefined, undefined, 'link changed between plan and confirm');
  denied({ ...act('sw', 'on'), tileId: 'nope' }, undefined, undefined, 'unknown tile');

  // variables
  const v = (value, varId = 'var-1') => ({ type: 'variable', varId, value });
  assert.ok(auth1(v(true)).ok);
  denied(v('maybe'), undefined, undefined, 'value outside the closed set');
  denied(v(1), undefined, undefined, 'strict equality: 1 is not true');
  denied(v(true, 'var-2'), undefined, undefined, 'not on the allowlist');
  variables.save({ id: 'climate-pause-x', name: 'Pause', type: 'boolean', value: 'false' });
  denied(v(true, 'climate-pause-x'), deps({ settings: { ...settings, variables: [{ id: 'climate-pause-x', values: [true] }] } }), undefined, 'climate pause variable');

  // skips: the rule must be skippable, enabled, and neither lock-touching nor alert-sending
  const sk = (ruleId, extra = {}) => ({ type: 'skip', ruleId, from: NOW, until: NOW + 3600000, ...extra });
  assert.ok(auth1(sk(timed.id)).ok);
  assert.ok(auth1({ type: 'skip', category: 'Comfort', from: NOW, until: NOW + 3600000 }).ok);
  denied({ type: 'skip', category: 'Other', from: NOW, until: NOW + 3600000 }, undefined, undefined, 'category not allowed');
  denied(sk(sceneMsg.id), undefined, undefined, 'rule that sends a message');
  denied(sk(sceneLock.id), undefined, undefined, 'rule that touches a lock');
  denied(sk(sceneOk.id), undefined, undefined, 'not on the skippable list');
  denied(sk(timed.id, { until: NOW - 1 }), undefined, undefined, 'window in the past');
  denied(sk(timed.id, { until: NOW + 31 * 86400000 }), undefined, undefined, 'window too far ahead');
  assert.ok(auth1({ type: 'unskip', ruleId: timed.id }).ok);
  denied({ type: 'unskip', ruleId: sceneMsg.id }, undefined, undefined, 'unskip is checked the same way');

  // climate
  const c1 = auth1({ type: 'climate', zoneId: 'z-1', op: 'pause', until: NOW + 7200000 });
  assert.ok(c1.ok && c1.action.value === 18 && /^Pause heating in “Kids” \(18 °C\) until /.test(c1.line), JSON.stringify(c1));
  assert.ok(auth1({ type: 'climate', zoneId: 'z-1', op: 'resume' }).ok);
  denied({ type: 'climate', zoneId: 'z-1', op: 'set', value: 21.3 }, undefined, undefined, 'not on the 0.5 step');
  denied({ type: 'climate', zoneId: 'z-9', op: 'resume' }, undefined, undefined, 'unknown zone');
  denied({ type: 'climate', zoneId: 'z-1', op: 'pause', until: NOW - 5 }, undefined, undefined, 'pause window passed');
  denied({ type: 'climate', zoneId: 'z-1', op: 'resume' }, deps({ capp: null }), undefined, 'no climate');
  assert.ok(auth1({ type: 'climateMode', mode: 'away' }).ok);
  denied({ type: 'climateMode', mode: 'boost' }, undefined, undefined, 'unknown mode');

  // card lines in German (default household language) and English, one per intent type; no id/token/PIN in any line
  const i18n = require('../lib/core/i18n');
  const C = (l, k, p) => i18n.t(l, `chat.card.${k}`, p);
  const Lq = { de: '\u201eT\u201c', en: '\u201cT\u201d' };
  const cardsFor = (l) => {
    const d = deps({ lang: l });
    const line = (a) => { const r = authorize(a, d, anna, NOW); assert.ok(r.ok, JSON.stringify(r)); return r.line; };
    return [
      line(act('sw', 'on')), line(act('sw', 'off')), line(act('shut', 'open')), line(act('shutT', 'close')), line(act('dim', 'set', { percent: 40 })),
      line(act('shut', 'set', { percent: 30 })), line(act('scene', 'run')), line(act('heat', 'set', { value: 21.5 })), line(act('auto', 'off')),
      line(v(true)), line(v(false)), line(sk(timed.id)), line({ type: 'unskip', ruleId: timed.id }),
      line({ type: 'climate', zoneId: 'z-1', op: 'pause', until: NOW + 7200000 }), line({ type: 'climate', zoneId: 'z-1', op: 'resume' }),
      line({ type: 'climate', zoneId: 'z-1', op: 'set', value: 21 }), line({ type: 'climate', zoneId: 'z-1', op: 'set', value: 21, until: NOW + 7200000 }),
      line({ type: 'climateMode', mode: 'away' }),
    ];
  };
  const de = cardsFor('de');
  const en = cardsFor('en');
  assert.strictEqual(de[0], `${Lq.de} einschalten`);
  assert.strictEqual(de[2], `${Lq.de} \u00f6ffnen`);
  assert.strictEqual(de[5], `${Lq.de} auf 30 % \u00f6ffnen`);
  assert.strictEqual(de[7], `${Lq.de} auf 21,5 \u00b0C stellen`);
  assert.strictEqual(de[9], '\u201eVacation\u201c auf an setzen'.replace('Vacation', variables.get('var-1').name));
  assert.strictEqual(de[12], 'Ausnahme f\u00fcr \u201eBlinds\u201c aufheben');
  assert.match(de[11], /^\u201eBlinds\u201c von \d\d\.\d\d\.2026, \d\d:\d\d bis \d\d\.\d\d\.2026, \d\d:\d\d \u00fcberspringen$/);
  assert.match(de[13], /^Heizung in \u201eKids\u201c pausieren \(18 \u00b0C\), bis /);
  assert.strictEqual(de[14], 'Zeitplan in \u201eKids\u201c fortsetzen');
  assert.strictEqual(de[17], 'Heizmodus auf Abwesend umschalten');
  assert.strictEqual(en[0], `Switch on ${Lq.en}`);
  assert.strictEqual(en[7], `Set ${Lq.en} to 21.5 \u00b0C`);
  assert.strictEqual(en[17], 'Switch heating mode to Away');
  for (let k = 0; k < de.length; k++) assert.notStrictEqual(de[k], en[k], `card line ${k} differs between languages`);
  assert.strictEqual(authorize(act('sw', 'on'), (({ lang, ...x }) => x)(deps()), anna, NOW).line, de[0], 'no deps.lang: the household language (German)');
  for (const l of [...de, ...en]) {
    for (const bad of [T.sw.id, T.sw.link.entityId, timed.id, sceneOk.id, 'z-1', 'var-1', 'tk1', 'u1']) assert.ok(!l.includes(bad), `card line leaks ${bad}: ${l}`);
  }
  for (const k of ['run', 'on', 'off', 'open', 'close', 'setTo', 'openTo', 'setTemp', 'setTempUntil', 'variable', 'valueOn', 'valueOff', 'unskip', 'skip', 'resume', 'pause', 'mode', 'mode.comfort', 'mode.eco', 'mode.away']) {
    for (const l of ['de', 'en']) assert.notStrictEqual(C(l, k), `chat.card.${k}`, `${l} chat.card.${k} missing`);
  }
  // locks never produce a card, in either language
  for (const l of ['de', 'en']) assert.strictEqual(authorize(act('sceneLock', 'run'), deps({ lang: l }), anna, NOW).ok, false);

  // ---- resolve: refs of another kind or unknown ones do not exist
  const rf = new Map([['t1', { kind: 'tile', id: 'x', sig: 's' }], ['z1', { kind: 'zone', id: 'z-1' }], ['r1', { kind: 'rule', id: 'rr' }], ['k1', { kind: 'cat', id: 'Comfort' }], ['v1', { kind: 'var', id: 'var-1' }]]);
  const rs = (i) => resolve(i, rf, { now: NOW, tz });
  assert.strictEqual(rs({ type: 'tile', ref: 't999', op: 'on' }).error, "I can't find that.");
  assert.strictEqual(rs({ type: 'tile', ref: 'z1', op: 'on' }).error, "I can't find that.");
  assert.strictEqual(rs({ type: 'variable', ref: 't1', value: true }).error, "I can't find that.");
  assert.strictEqual(rs({ type: 'skip', ref: 'z1', until: { minutes: 5 } }).error, "I can't find that.");
  assert.strictEqual(rs({ type: 'skip', ref: 'r1', until: { date: 'today', time: '10:00' } }).error, 'That time has already passed.');
  const r1 = rs({ type: 'skip', ref: 'k1', until: { minutes: 60 } });
  assert.deepStrictEqual([r1.category, r1.from, r1.until], ['Comfort', NOW, NOW + 3600000]);
  assert.strictEqual(rs({ type: 'tile', ref: 't1', op: 'on' }).tileId, 'x');

  // ---- execute: server-written outcomes, nothing thrown
  const pressRes = (status, b = {}) => ({ press: async () => ({ status, body: b }) });
  const run = (a, o) => execute(a, o);
  assert.deepStrictEqual(await run({ type: 'tile', op: 'on' }, pressRes(200, { status: 'ok' })), { ok: true, detail: 'Done' });
  assert.deepStrictEqual(await run({ type: 'tile' }, pressRes(200, { status: 'started' })), { ok: true, detail: 'Started' });
  assert.strictEqual((await run({ type: 'tile' }, pressRes(409, { reason: 'Cooldown' }))).detail, 'Cooldown');
  assert.strictEqual((await run({ type: 'tile' }, pressRes(502))).detail, 'Device did not respond');
  assert.strictEqual((await run({ type: 'tile' }, pressRes(429))).detail, 'Too many presses, try again later');
  assert.strictEqual((await run({ type: 'tile' }, pressRes(403))).detail, 'Not allowed any more');
  assert.deepStrictEqual(await run({ type: 'variable', varId: 'a', value: 1 }, { setVariable: () => { throw new Error('secret internal 10.0.0.1'); } }), { ok: false, detail: 'Failed' });
  assert.strictEqual((await run({ type: 'skip' }, { skip: () => { throw new Error('too many exceptions'); } })).detail, 'Too many exceptions are active');
  // ---- external port: nothing that feeds an unlocking rule (deny), the same deps on the LAN are unchanged
  variables.save({ id: 'gate', name: 'Gate', type: 'boolean', value: 'false' });
  rule('Unlock on gate', null, { branches: [{ conditions: [{ kind: 'variable', varId: 'gate', op: '=', value: 'true' }], actions: [{ type: 'lock', entityId: ids.lock, targetLockState: 'UNLOCKED', label: 'Door' }] }] });
  const setGate = rule('Set gate', [{ type: 'variable', varId: 'gate', value: 'true' }], { category: 'Gate' });
  const gScene = publish({ type: 'scene', ruleId: setGate.id });
  const gAuto = publish({ type: 'automation', ruleId: setGate.id }, { visibleTo: 'household' });
  const gAct = (t, op) => ({ type: 'tile', tileId: t.id, linkSig: JSON.stringify(t.link), op });
  const gs = { ...settings, variables: [...settings.variables, { id: 'gate', values: [true] }], skipCategories: ['Comfort', 'Gate'] };
  const gDeps = (external) => deps({ external, settings: gs, skippable: (id) => id === setGate.id || id === timed.id });
  const gCat = { type: 'skip', category: 'Gate', from: NOW, until: NOW + 3600000 };
  const gDenied = [v(true, 'gate'), gAct(gScene, 'run'), gAct(gAuto, 'on'), sk(setGate.id), { type: 'unskip', ruleId: setGate.id }, gCat, { ...gCat, type: 'unskip' }];
  for (const a of gDenied) {
    denied(a, gDeps(true), undefined, `from outside: ${JSON.stringify(a)}`);
    assert.ok(auth1(a, gDeps(false)).ok, `LAN unchanged: ${JSON.stringify(a)}`);
  }
  for (const a of [gAct(gAuto, 'off'), v(true), sk(timed.id)]) assert.ok(auth1(a, gDeps(true)).ok, `still allowed from outside: ${JSON.stringify(a)}`);
  // a Face ID lock: chat is refused on every port for anything that reaches its unlock through variables
  for (const external of [false, true]) {
    const flagged = new Set([ids.lock]);
    for (const a of [v(true, 'gate'), gAct(gScene, 'run'), gAct(gAuto, 'on'), gAct(gAuto, 'off')]) denied(a, { ...gDeps(external), flagged }, undefined, `Face ID, external=${external}: ${JSON.stringify(a)}`);
  }
  assert.ok(auth1(v(true), { ...gDeps(false), flagged: new Set([ids.lock]) }).ok, 'other values stay possible');
  console.log('ai-intents: ok');
})().catch((err) => { console.error(err); process.exit(1); });
