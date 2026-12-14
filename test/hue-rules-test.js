'use strict';

// Rules drive Hue (owner: on/off, colour, brightness, scenes): action runner -> real Arbiter -> router -> HueConnector -> fake bridge.
// Also the schema/describe/AI-schema side of the new hueScene action and the transitionS field. Fake bridge on 127.0.0.1 only.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { HueConnector } = require('../lib/connectors/hue/HueConnector');
const { runAction } = require('../lib/rules/actions');
const { sceneTarget } = require('../lib/connectors/hue/mapping');
const { validateRule, ACTION_TYPES, ACTION_CAPS } = require('../lib/rules/schema');
const { describeAction } = require('../lib/rules/simulator');
const { ruleSchema: buildSchema } = require('../lib/ai/schemas');
const { createFakeHue, KEY } = require('./fixtures/fake-hue');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 4000) {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(10); }
}

(async () => {
  const fake = await createFakeHue();
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const hue = new HueConnector({ db, log: () => {}, publish: (i, o) => registry.sync('hue', i, o), coalesceMs: 20, backoffBaseMs: 20, backoffMaxMs: 80, syncMs: 3600000, retryMs: 20 });
  const router = createRouter([hue, { id: 'hm', send: async () => { throw new Error('hm must not be reached'); } }]);
  const arbiter = new Arbiter({ db, bus, registry, send: router });
  const probe = await hue.probe(fake.host);
  setSetting(db, 'hue', { enabled: true, host: fake.host, bridgeId: probe.bridgeId, certPem: probe.certPem, certSha256: probe.certSha256, apiKey: KEY, pairedAt: 1, readSensors: true });
  hue.idFor = (rid) => registry.idFor('hue', rid, 0, 'light');
  arbiter.expandEcho = (e) => (e.connector === 'hue' ? hue.sceneMemberIds(e) : []);
  await hue.start();
  await until(() => hue.status().stream, 'stream open');
  const lamp = (rid) => registry.idFor('hue', rid, 0, 'light');
  const col = lamp('light-col');
  const ct = lamp('light-ct');
  const scene = registry.idFor('hue', 'scene-1', 0, 'scene');
  assert.ok(registry.get(scene), 'scene entity exists');

  const rule = { id: 'r1', name: 'Hue', respectOverride: true };
  const ctx = (extra = {}) => ({ values: {}, ...extra });
  const run = (a, c = ctx(), r = rule) => runAction(a, r, c, { arbiter, registry, groups: { get: () => null }, variables: {}, notify: {}, connector: null, store: null });
  const lastPut = () => fake.puts()[fake.puts().length - 1];
  const putsBefore = () => fake.puts().length;

  // --- schema / describe / AI schema (no bridge) ---
  assert.ok(ACTION_TYPES.includes('hueScene') && ACTION_TYPES.includes('colorTemperature'));
  assert.deepStrictEqual(ACTION_CAPS.hueScene, ['scene']);
  const deps = { registry, variables: { get: () => null }, groups: { get: () => null }, calendar: {}, notify: {} };
  const base = { name: 'R', triggers: [{ type: 'manual' }] };
  const val = (a) => validateRule({ ...base, branches: [{ conditions: [], actions: [a] }] }, deps);
  const errs = (a) => val(a).errors.map((e) => e.path.replace('branches[0].actions[0].', ''));
  assert.deepStrictEqual(errs({ type: 'hueScene', entityId: scene }), []);
  assert.deepStrictEqual(errs({ type: 'hueScene', entityId: scene, transitionS: 2.5 }), []);
  assert.deepStrictEqual(errs({ type: 'hueScene', entityId: col }), ['entityId'], 'a lamp is not a scene');
  assert.deepStrictEqual(errs({ type: 'switch', entityId: scene, on: true }), ['entityId'], 'a scene is not a switch target');
  assert.deepStrictEqual(errs({ type: 'hueScene', entityId: 'nope' }), ['entityId']);
  for (const bad of [-1, 60.1, 61, 0.05, 1.23, 'x', {}, [1], true, NaN]) assert.deepStrictEqual(errs({ type: 'hueScene', entityId: scene, transitionS: bad }), ['transitionS'], `transitionS ${String(bad)}`);
  for (const a of [{ type: 'switch', entityId: col, on: true }, { type: 'dim', entityId: col, level: 50 }, { type: 'color', entityId: col, hue: 10, saturationLevel: 1 }, { type: 'colorTemperature', entityId: ct, value: 2700 }]) {
    assert.deepStrictEqual(errs({ ...a, transitionS: 60 }), [], `${a.type} accepts 60`);
    assert.deepStrictEqual(errs({ ...a, transitionS: 61 }), ['transitionS'], `${a.type} rejects 61`);
    assert.strictEqual(val({ ...a, transitionS: '1.5' }).rule.branches[0].actions[0].transitionS, '1.5', `${a.type} keeps transitionS`);
  }
  assert.ok(!('transitionS' in val({ type: 'wait', delayS: 1, transitionS: 3 }).rule.branches[0].actions[0]), 'other types drop transitionS');
  assert.strictEqual(describeAction({ type: 'hueScene', entityId: scene }), 'Hue-Szene aktivieren');
  assert.strictEqual(describeAction({ type: 'hueScene', label: 'Abend', transitionS: 3 }), 'Abend aktivieren, Übergang 3 s');
  assert.match(describeAction({ type: 'dim', label: 'Spot', level: 40, transitionS: 1.5 }), /Spot → 40%, Übergang 1.5 s$/);
  assert.match(describeAction({ type: 'color', hue: 10, saturationLevel: 1, transitionS: 2 }), /Übergang 2 s$/);
  assert.doesNotMatch(describeAction({ type: 'switch', on: true }), /Übergang/);
  for (const forDraft of [false, true]) {
    const s = buildSchema({ forDraft });
    assert.ok(s.$defs.action_hueScene.properties.transitionS, 'AI schema has hueScene with transitionS');
    assert.ok(s.$defs.action_dim.properties.transitionS && s.$defs.action_color.properties.transitionS);
    assert.ok(forDraft ? !s.$defs.action_lock : s.$defs.action_lock, 'lock stays out of drafts');
  }

  // --- switch on / off / toggle on a white lamp, dim, with and without transition ---
  let n = putsBefore();
  let line = await run({ type: 'switch', entityId: ct, on: false });
  assert.match(line, /Flur Ambiance: (acked|echoed)/);
  assert.strictEqual(fake.puts().length, n + 1);
  assert.deepStrictEqual([lastPut().path, lastPut().body], ['/clip/v2/resource/light/light-ct', { on: { on: false } }]);
  await until(() => registry.getState(ct).value === 0, 'ct off');
  await run({ type: 'switch', entityId: ct, on: true });
  assert.deepStrictEqual(lastPut().body, { on: { on: true }, dimming: { brightness: 100 } });
  await until(() => registry.getState(ct).value === 1, 'ct on');
  await run({ type: 'switch', entityId: ct, on: 'toggle' }, ctx({ values: { [ct]: 1 } }));
  assert.deepStrictEqual(lastPut().body, { on: { on: false } }, 'toggle of an on lamp switches off');
  await until(() => registry.getState(ct).value === 0, 'ct off again');
  await run({ type: 'switch', entityId: ct, on: 'toggle' }, ctx({ values: { [ct]: 0 } }));
  assert.strictEqual(lastPut().body.on.on, true, 'toggle of an off lamp switches on');
  await run({ type: 'dim', entityId: ct, level: 30, transitionS: 2.5 });
  assert.deepStrictEqual(lastPut().body, { on: { on: true }, dimming: { brightness: 30 }, dynamics: { duration: 2500 } });
  await run({ type: 'dim', entityId: ct, level: 0 });
  assert.deepStrictEqual(lastPut().body, { on: { on: false } }, 'dim 0 is off');
  await run({ type: 'switch', entityId: col, on: true, transitionS: 0 });
  assert.strictEqual(lastPut().body.dynamics.duration, 0, 'transitionS 0 is passed as 0');

  // --- colour (hue/saturation -> xy) on the colour lamp, with and without dimLevel ---
  await until(() => registry.getState(col).value > 0, 'col on');
  await run({ type: 'color', entityId: col, hue: 0, saturationLevel: 1, dimLevel: 60, transitionS: 1 });
  let b = lastPut().body;
  assert.ok(b.color.xy.x > 0.6 && b.color.xy.y < 0.35, `red xy ${JSON.stringify(b.color)}`);
  assert.deepStrictEqual([b.dimming.brightness, b.dynamics.duration], [60, 1000]);
  await run({ type: 'color', entityId: col, hue: 240, saturationLevel: 1 });
  b = lastPut().body;
  assert.ok(b.color.xy.x < 0.2, `blue xy ${JSON.stringify(b.color)}`);
  assert.ok(b.dimming.brightness > 0 && !b.dynamics, 'keeps the lamp brightness, no transition');

  // --- colour temperature (kelvin -> mirek) on both lamps ---
  await run({ type: 'colorTemperature', entityId: ct, value: 2700, dimLevel: 40 });
  assert.deepStrictEqual(lastPut().body, { on: { on: true }, dimming: { brightness: 40 }, color_temperature: { mirek: 370 } });
  await until(() => registry.getState(ct).value === 0.4, 'ct 40 %');
  line = await run({ type: 'colorTemperature', entityId: col, value: 2700.4, transitionS: 0.5 });
  assert.strictEqual(lastPut().body.color_temperature.mirek, 370);
  assert.strictEqual(lastPut().body.dynamics.duration, 500);
  assert.match(line, /2700.4 K|2700\.4/);

  // --- refused: colour on a lamp without colour (clear line, nothing sent) ---
  n = putsBefore();
  line = await run({ type: 'color', entityId: ct, hue: 10, saturationLevel: 1 });
  assert.match(line, /Flur Ambiance: failed \(lamp has no colour\)/);
  assert.strictEqual(putsBefore(), n, 'refused colour never reached the bridge');
  line = await run({ type: 'dim', entityId: ct, level: 10, transitionS: 99 }).catch((e) => e.message); // never passes the validator; the arbiter refuses 99 s anyway
  assert.match(line, /failed \(transitionMs must be an integer from 0 to 60000\)/);
  assert.strictEqual(putsBefore(), n);
  // a hue scene recall on something that is not a scene never goes out as a scene
  line = await run({ type: 'hueScene', entityId: ct });
  assert.match(line, /failed/);
  assert.strictEqual(putsBefore(), n);

  // --- restart pass: a scene recall is muted like other sends ---
  line = await run({ type: 'hueScene', entityId: scene }, ctx({ restartPass: true }));
  assert.match(line, /Hue-Szene aktivieren \[.*: skipped: restart pass\]/);
  assert.strictEqual(putsBefore(), n, 'restart pass sent nothing');

  // --- scene recall: one PUT scene/<id>, value active, transition ---
  line = await run({ type: 'hueScene', entityId: scene, transitionS: 4 });
  assert.match(line, /Abend \(Hof\): (acked|echoed)/);
  assert.strictEqual(putsBefore(), n + 1, 'exactly one PUT for the recall');
  assert.deepStrictEqual([lastPut().path, lastPut().body], ['/clip/v2/resource/scene/scene-1', { recall: { action: 'active', duration: 4000 } }]);
  await until(() => registry.getState(scene).value === 'active', 'scene active');
  // member lamp moves were explained by the recall: no manual lease appeared
  await sleep(100);
  assert.strictEqual(arbiter.getLease(col), null, 'recall echo makes no lease on a member');
  assert.strictEqual(arbiter.getLease(ct), null);

  // --- scene recall skipped while a member lamp is under a manual lease ---
  await arbiter.command({ entityId: col, value: 0.2, source: 'manual', actor: 'test' });
  assert.ok(arbiter.getLease(col));
  n = putsBefore();
  line = await run({ type: 'hueScene', entityId: scene });
  assert.match(line, /Abend \(Hof\): skipped \(skipped: manual override on Hof Spot/);
  assert.strictEqual(putsBefore(), n, 'skipped recall never reached the bridge');
  // ... unless the rule does not respect manual changes
  line = await run({ type: 'hueScene', entityId: scene }, ctx(), { ...rule, respectOverride: false });
  assert.match(line, /Abend \(Hof\): (acked|echoed)/);
  assert.strictEqual(putsBefore(), n + 1);

  // --- hueScene perLamp: values from the cache, one arbiter.command per zone member lamp, never a scene/grouped_light PUT ---
  fake.resources.push(
    { id: 'zone-s', type: 'zone', metadata: { name: 'Zone S' }, children: [{ rid: 'light-col', rtype: 'light' }, { rid: 'dev-ct', rtype: 'device' }, { rid: 'dev-plug', rtype: 'device' }] },
    { id: 'scene-z', type: 'scene', metadata: { name: 'Pro Lampe' }, group: { rid: 'zone-s', rtype: 'zone' }, status: { active: 'inactive' }, actions: [
      { target: { rid: 'light-col', rtype: 'light' }, action: { on: { on: true }, dimming: { brightness: 34 }, color: { xy: { x: 0.6915, y: 0.3083 } } } },
      { target: { rid: 'light-ct', rtype: 'light' }, action: { on: { on: true }, dimming: { brightness: 80 }, color_temperature: { mirek: 370 } } },
      { target: { rid: 'light-plug', rtype: 'light' }, action: { on: { on: false } } },
      { target: { rid: 'light-dim', rtype: 'light' }, action: { on: { on: true }, dimming: { brightness: 10 } } },
      { target: { rid: 'motion-1', rtype: 'light' }, action: { on: { on: true } } },
    ] },
  );
  await hue.resync();
  const sceneZ = registry.idFor('hue', 'scene-z', 0, 'scene');
  const plug = lamp('light-plug');
  assert.ok(registry.get(sceneZ), 'zone scene entity exists');
  const lampsDeps = { arbiter, registry, groups: { get: () => null }, variables: {}, notify: {}, connector: null, store: null, sceneLamps: (e) => hue.sceneLamps(e) };
  const runPL = (a, c = ctx(), r = rule) => runAction(a, r, c, lampsDeps);
  const PL = { type: 'hueScene', entityId: sceneZ, perLamp: true };
  assert.deepStrictEqual(errs(PL), []);
  assert.deepStrictEqual(errs({ ...PL, perLamp: 'yes' }), ['perLamp']);
  assert.strictEqual(val(PL).rule.branches[0].actions[0].perLamp, true, 'pick keeps perLamp on hueScene');
  assert.ok(!('perLamp' in val({ type: 'switch', entityId: col, on: true, perLamp: true }).rule.branches[0].actions[0]), 'pick drops perLamp elsewhere');
  assert.deepStrictEqual(errs({ type: 'hueScene', entityId: col, perLamp: true }), ['entityId'], 'perLamp on a lamp is refused');
  assert.match(describeAction(PL), /\(pro Lampe\)$/);
  assert.strictEqual(describeAction({ type: 'hueScene', entityId: scene }), 'Hue-Szene aktivieren');
  const rulePut = () => arbiter.history({ limit: 500 }).filter((h) => h.source === 'rule').length;
  n = putsBefore();
  line = await runPL(PL, ctx({ restartPass: true }));
  assert.match(line, /skipped: restart pass/);
  assert.strictEqual(putsBefore(), n, 'restart pass sent nothing per lamp either');
  // a lamp instead of a scene fails before anything goes out
  line = await runPL({ type: 'hueScene', entityId: col, perLamp: true }).catch((e) => e.message);
  assert.match(String(line), /Hue-Szene unbekannt/);
  assert.strictEqual(putsBefore(), n);
  // values (col is under a manual hold from above: this rule does not respect it)
  const h0 = rulePut();
  await runPL(PL, ctx(), { ...rule, respectOverride: false });
  const sent = fake.puts().slice(n);
  assert.deepStrictEqual(sent.map((x) => x.path), ['light-col', 'light-ct', 'light-plug'].map((x) => `/clip/v2/resource/light/${x}`), 'exactly the three member lamps, in order');
  assert.ok(sent.every((x) => !/scene|grouped_light/.test(x.path)), 'no scene or grouped_light path');
  assert.strictEqual(sent[0].body.dimming.brightness, 34);
  assert.ok(Math.abs(sent[0].body.color.xy.x - 0.6915) < 0.01 && Math.abs(sent[0].body.color.xy.y - 0.3083) < 0.01, `col xy ${JSON.stringify(sent[0].body.color)}`);
  assert.deepStrictEqual(sent[1].body, { on: { on: true }, dimming: { brightness: 80 }, color_temperature: { mirek: 370 } });
  assert.deepStrictEqual(sent[2].body, { on: { on: false } });
  assert.strictEqual(rulePut() - h0, sent.length, 'every PUT went through arbiter.command (one history row each)');
  assert.ok(!JSON.stringify(sent).includes('light-dim') && !JSON.stringify(sent).includes('motion-1'), 'non-members never sent');
  // manual pause per lamp: only the held lamp is skipped
  n = putsBefore();
  assert.ok(arbiter.getLease(col), 'col still held');
  line = await runPL(PL);
  assert.match(line, /Hof Spot: skipped/);
  assert.match(line, /Flur Ambiance: (acked|echoed)/);
  assert.ok(fake.puts().slice(n).every((x) => !x.path.endsWith('light-col')), 'held lamp not sent');
  assert.ok(fake.puts().slice(n).some((x) => x.path.endsWith('light-ct')), 'other lamps still sent');
  assert.ok(fake.puts().slice(n).some((x) => x.path.endsWith('light-plug')), 'plug still sent');
  // unknown scene / no dependency: nothing reaches the arbiter
  n = putsBefore();
  let called = 0;
  const spy = { command: async () => { called++; return { status: 'acked' }; } };
  for (const sl of [() => null, undefined]) {
    const d = { ...lampsDeps, arbiter: spy };
    if (sl) d.sceneLamps = sl; else delete d.sceneLamps;
    await assert.rejects(runAction(PL, rule, ctx(), d), /Hue-Szene unbekannt/);
  }
  assert.strictEqual(called, 0);
  assert.strictEqual(putsBefore(), n);
  // sceneTarget (pure)
  assert.deepStrictEqual(sceneTarget('switch', {}, { on: { on: true } }), { value: true });
  assert.deepStrictEqual(sceneTarget('switch', {}, { on: { on: false } }), { value: false });
  assert.deepStrictEqual(sceneTarget('colour', { colorSupported: false }, { on: { on: true }, dimming: { brightness: 50 }, color: { xy: { x: 0.3, y: 0.3 } } }), { value: 0.5 }, 'no hue on a lamp without colour');
  assert.strictEqual(sceneTarget('colour', { minimalColorTemperature: 2000, maximumColorTemperature: 6500 }, { on: { on: true }, color_temperature: { mirek: 600 } }).colorTemperature, 2000, 'mirek 600 clamps to the lamp minimum');
  assert.strictEqual(sceneTarget('dimmer', {}, { on: { on: true } }).value, 1, 'no brightness = 100 %');
  assert.deepStrictEqual(sceneTarget('colour', { colorSupported: true }, { on: { on: false }, color: { xy: { x: 0.3, y: 0.3 } } }), { value: 0 }, 'off has no colour');
  assert.ok(hue.sceneLamps(registry.get(sceneZ)).every((t) => ['switch', 'dimmer', 'colour'].includes(registry.get(t.entityId).capability)), 'targets are lamps only');
  assert.strictEqual(hue.sceneLamps(registry.get(col)), null, 'not a scene');

  // --- perLamp keeps effect and gradient (only what the lamp declares) ---
  const pts = [[0.6, 0.35], [0.3, 0.5], [0.2, 0.2]].map(([x, y]) => ({ color: { xy: { x, y } } }));
  fake.resources.push(
    { id: 'dev-fx', type: 'device', metadata: { name: 'FX', archetype: 'hue_lightstrip' }, services: [] },
    { id: 'zb-dev-fx', type: 'zigbee_connectivity', owner: { rid: 'dev-fx', rtype: 'device' }, status: 'connected' },
    { id: 'light-fx', type: 'light', owner: { rid: 'dev-fx', rtype: 'device' }, metadata: { name: 'FX' }, on: { on: true }, dimming: { brightness: 50 },
      color: { xy: { x: 0.3, y: 0.3 } }, color_temperature: { mirek: 300, mirek_valid: false, mirek_schema: { mirek_minimum: 153, mirek_maximum: 500 } },
      effects_v2: { action: { effect_values: ['no_effect', 'sparkle'] }, status: { effect: 'no_effect' } },
      gradient: { points_capable: 5, mode_values: ['interpolated_palette'], points: [] } },
    { id: 'zone-fx', type: 'zone', metadata: { name: 'Zone FX' }, children: [{ rid: 'light-fx', rtype: 'light' }, { rid: 'light-col', rtype: 'light' }] },
    { id: 'scene-fx', type: 'scene', metadata: { name: 'Funkeln' }, group: { rid: 'zone-fx', rtype: 'zone' }, status: { active: 'inactive' }, actions: [
      { target: { rid: 'light-fx', rtype: 'light' }, action: { on: { on: true }, dimming: { brightness: 60 }, color: { xy: { x: 0.5, y: 0.4 } },
        effects_v2: { action: { effect: 'sparkle', parameters: { color: { xy: { x: 0.5, y: 0.4 } }, speed: 0.6 } } }, gradient: { points: pts, mode: 'interpolated_palette' } } },
      { target: { rid: 'light-col', rtype: 'light' }, action: { on: { on: true }, dimming: { brightness: 20 }, effects: { effect: 'sparkle' } } },
    ] },
  );
  await hue.resync();
  const fx = lamp('light-fx');
  n = putsBefore();
  await runPL({ type: 'hueScene', entityId: registry.idFor('hue', 'scene-fx', 0, 'scene'), perLamp: true }, ctx(), { ...rule, respectOverride: false });
  const put = (rid) => fake.puts().slice(n).find((x) => x.path.endsWith(rid)).body;
  assert.strictEqual(put('light-fx').effects_v2.action.effect, 'sparkle');
  assert.deepStrictEqual(put('light-fx').gradient, { points: pts, mode: 'interpolated_palette' });
  assert.ok(!put('light-fx').color);
  assert.ok(!put('light-col').effects && !put('light-col').effects_v2, 'undeclared effect is not sent');
  const row = arbiter.history({ entityId: fx })[0];
  assert.ok(row.target.effect && row.target.gradient);
  await sleep(100);
  assert.strictEqual(arbiter.getLease(fx), null);
  fake.update('light-fx', { effects_v2: { status: { effect: 'sparkle' } } });
  await until(() => hue.cache.get('light-fx').effects_v2.status.effect === 'sparkle', 'effect running in cache');
  await run({ type: 'color', entityId: fx, hue: 10, saturationLevel: 1 }, ctx(), { ...rule, respectOverride: false });
  assert.deepStrictEqual(lastPut().body.effects_v2, { action: { effect: 'no_effect' } });
  n = putsBefore();
  for (const source of ['manual', 'ai']) await assert.rejects(arbiter.command({ entityId: fx, value: 1, effect: { name: 'sparkle' }, source }), /only come from Hue scene rules/);
  assert.strictEqual(putsBefore(), n);

  // --- no lock reachable: a lock-capability entity is not a hueScene/colour target and the hue connector refuses it ---
  const lockish = { connector: 'hue', field: 'light', capability: 'lock', deviceId: 'light-col' };
  await assert.rejects(hue.send(lockish, { value: 'UNLOCKED' }, { attrs: {} }), /not a Hue light/);
  assert.ok(registry.list().filter((e) => e.connector === 'hue').every((e) => e.capability !== 'lock'), 'the Hue connector never produces a lock');
  assert.ok(fake.requests.every((x) => x.method !== 'POST' && x.method !== 'DELETE'), 'no POST/DELETE');

  hue.stop();
  await fake.close();
  console.log('hue-rules-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
