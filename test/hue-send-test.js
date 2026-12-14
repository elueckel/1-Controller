'use strict';

// Hue writes (H3): Arbiter -> router -> HueConnector.send -> queue -> PUT light/<id>. Fake bridge on 127.0.0.1 only.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { createRouter } = require('../lib/connectors/contract');
const { HueConnector } = require('../lib/connectors/hue/HueConnector');
const { lightBody, automationsTouching } = require('../lib/connectors/hue/mapping');
const { createFakeHue, KEY } = require('./fixtures/fake-hue');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 4000) {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(10); }
}

// source guard: only the router/Arbiter reach HueConnector.send, only send() reaches the PUT
function sourceGuard() {
  const root = path.join(__dirname, '..');
  const files = [path.join(root, 'index.js')];
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.(js|mjs)$/.test(e.name) && files.push(path.join(d, e.name))));
  walk(path.join(root, 'lib'));
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(root, f);
    assert.ok(!/\bhue\.send\(/.test(src), `${rel}: calls hue.send directly`);
    if (!rel.endsWith('HueConnector.js')) assert.ok(!/\.put\(\s*[`'"]\/clip/.test(src) && !(rel.includes('hue') && /_enqueue\(/.test(src)), `${rel}: reaches the Hue PUT outside HueConnector`);
  }
  const idx = fs.readFileSync(path.join(root, 'index.js'), 'utf8');
  assert.ok(/send: createRouter\(\[[^\]]*\bhue\b/.test(idx), 'hue is in the Arbiter router');
  assert.strictEqual((idx.match(/\bhue\b\.\w+\(/g) || []).filter((m) => /send|_enqueue|_put/.test(m)).length, 0);
}

function bodyTests() {
  const col = { colorSupported: true, minimalColorTemperature: 2000, maximumColorTemperature: 6536, hue: 10 };
  assert.deepStrictEqual(lightBody('colour', { value: 0 }, col), { on: { on: false } });
  assert.deepStrictEqual(lightBody('switch', { value: true }, {}), { on: { on: true } });
  assert.deepStrictEqual(lightBody('dimmer', { value: 0.004 }, {}).dimming, { brightness: 1 }, 'never below 1 %');
  assert.strictEqual(lightBody('colour', { value: 1, colorTemperature: 2000 }, col).color_temperature.mirek, 500);
  assert.strictEqual(lightBody('colour', { value: 1, colorTemperature: 6536 }, col).color_temperature.mirek, 153);
  assert.throws(() => lightBody('colour', { value: 1, hue: 5 }, { colorSupported: false }), /no colour$/);
  assert.throws(() => lightBody('colour', { value: 1, colorTemperature: 3000 }, { colorSupported: true }), /no colour temperature/);
  const xy = lightBody('colour', { value: 1, hue: 0, saturationLevel: 1, transitionMs: 400 }, col);
  assert.ok(xy.color.xy.x > 0.6 && xy.color.xy.y < 0.35, 'red-ish xy');
  assert.strictEqual(xy.dynamics.duration, 400);
  // effects and gradient: only what the raw lamp declares
  const raw = { effects: { effect_values: ['no_effect', 'sparkle'] }, effects_v2: { action: { effect_values: ['no_effect', 'sparkle', 'candle'] } }, gradient: { points_capable: 5, mode_values: ['interpolated_palette'] } };
  const fxT = { value: 1, effect: { name: 'sparkle', xy: [0.4, 0.4], speed: 0.5 } };
  assert.deepStrictEqual(lightBody('colour', fxT, col, raw), { on: { on: true }, dimming: { brightness: 100 }, effects_v2: { action: { effect: 'sparkle', parameters: { color: { xy: { x: 0.4, y: 0.4 } }, speed: 0.5 } } } });
  assert.deepStrictEqual(lightBody('colour', fxT, col, { effects: raw.effects }).effects, { effect: 'sparkle' });
  assert.throws(() => lightBody('colour', { value: 1, effect: { name: 'fire' } }, col, raw), /lamp has no effect/);
  assert.throws(() => lightBody('colour', fxT, col), /lamp has no effect/);
  const grad = { points: [[0.1, 0.2], [0.3, 0.4], [0.5, 0.3]], mode: 'random_pixelated' };
  assert.throws(() => lightBody('colour', { value: 1, gradient: grad }, col, {}), /lamp has no gradient/);
  assert.throws(() => lightBody('colour', { value: 1, gradient: grad }, col, { gradient: { points_capable: 2 } }), /lamp has no gradient/);
  const gb = lightBody('colour', { value: 1, hue: 0, gradient: grad }, col, raw);
  assert.deepStrictEqual(gb.gradient, { points: grad.points.map(([x, y]) => ({ color: { xy: { x, y } } })) }, 'undeclared mode dropped');
  assert.ok(!gb.color, 'gradient replaces colour');
  const running = { effects_v2: { ...raw.effects_v2, status: { effect: 'sparkle' } } };
  assert.deepStrictEqual(lightBody('colour', { value: 1 }, col, running).effects_v2, { action: { effect: 'no_effect' } });
  assert.deepStrictEqual(lightBody('colour', { value: 0 }, col, running), { on: { on: false } });
  assert.ok(!lightBody('colour', { value: 1 }, col, raw).effects_v2, 'nothing running');
  assert.ok(!lightBody('colour', { value: 1 }, col, { effects_v2: { status: { effect: 'sparkle' } } }).effects_v2, 'no_effect undeclared');
  // conflict info: enabled automation touching the light's room is named, a disabled one is not
  const m = new Map([
    ['l', { id: 'l', type: 'light', owner: { rid: 'd' } }], ['r', { id: 'r', type: 'room', children: [{ rid: 'd' }], services: [{ rid: 'g' }] }],
    ['b1', { id: 'b1', type: 'behavior_instance', enabled: true, metadata: { name: 'Sonnenuntergang' }, configuration: { where: [{ group: { rid: 'g' } }] } }],
    ['b2', { id: 'b2', type: 'behavior_instance', enabled: false, metadata: { name: 'Aus' }, configuration: { where: [{ group: { rid: 'r' } }] } }],
    ['b3', { id: 'b3', type: 'behavior_instance', enabled: true, metadata: { name: 'Fremd' }, configuration: { where: [{ group: { rid: 'other' } }] } }],
  ]);
  assert.deepStrictEqual(automationsTouching(m, 'l'), ['Sonnenuntergang']);
  assert.deepStrictEqual(automationsTouching(m, 'nope'), []);
}

(async () => {
  sourceGuard();
  bodyTests();

  const fake = await createFakeHue();
  // extra dimmer lamps (distinct ids: no coalescing between them)
  for (let i = 1; i <= 24; i++) {
    fake.resources.push({ id: `dev-x${i}`, type: 'device', metadata: { name: `X${i}`, archetype: 'sultan_bulb' }, services: [] });
    fake.resources.push({ id: `zb-dev-x${i}`, type: 'zigbee_connectivity', owner: { rid: `dev-x${i}`, rtype: 'device' }, status: 'connected' });
    fake.resources.push({ id: `x${i}`, type: 'light', owner: { rid: `dev-x${i}`, rtype: 'device' }, metadata: { name: `X${i}` }, on: { on: false }, dimming: { brightness: 10 } });
  }
  const db = openDb(':memory:');
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  const logs = [];
  const hue = new HueConnector({
    db, log: (t, l, ev) => logs.push(`${l} ${t} ${JSON.stringify(ev || {})}`), publish: (i, o) => registry.sync('hue', i, o),
    coalesceMs: 60, backoffBaseMs: 20, backoffMaxMs: 80, syncMs: 3600000, retryMs: 20,
  });
  const hmSeen = [];
  registry.sync('hm', [{ deviceId: 'HM1', channelIndex: 0, field: 'on', capability: 'switch', name: 'HM lamp', value: false, available: true }]);
  const router = createRouter([{ id: 'hm', send: async (e, t) => { hmSeen.push([e.deviceId, t]); return { path: '/hm' }; } }, hue, { id: 'ecowitt' }]);
  const arbiter = new Arbiter({ db, bus, registry, send: router });
  const cmd = (rid, o) => arbiter.command({ entityId: registry.idFor('hue', rid, 0, 'light'), source: 'rule', ...o });
  const hm = registry.list().find((e) => e.connector === 'hm').id;

  // 1. disabled / unpinned: nothing is sent, command fails, zero requests
  const probe = await hue.probe(fake.host);
  assert.strictEqual(fake.requests.length, 1);
  const ent = { connector: 'hue', field: 'light', capability: 'switch', deviceId: 'light-plug' };
  await assert.rejects(hue.send(ent, { value: true }, { attrs: {} }), /not connected/);
  assert.strictEqual(fake.requests.length, 1, 'disabled connector: no request at all');

  setSetting(db, 'hue', { enabled: true, host: fake.host, bridgeId: probe.bridgeId, certPem: probe.certPem, certSha256: probe.certSha256, apiKey: KEY, pairedAt: 1, readSensors: true });
  fake.requests.length = 0;
  await hue.start();
  await until(() => hue.status().stream, 'stream open');
  const sync = fake.requests.length;
  assert.ok(fake.puts().length === 0, 'start and sync never PUT');

  // 2. deny: a non-hue entity never reaches hue.send; direct sends for non-lights are refused without a request
  const r0 = await arbiter.command({ entityId: hm, value: true, source: 'rule' });
  assert.strictEqual(r0.status, 'acked');
  assert.deepStrictEqual(hmSeen, [['HM1', { value: true }]]);
  assert.strictEqual(fake.puts().length, 0, 'hm command did not touch the bridge');
  for (const e of [{ ...ent, connector: 'hm' }, { ...ent, field: 'motion' }, { ...ent, capability: 'lock' }, { ...ent, capability: 'scene' }, { ...ent, capability: 'motion' }]) {
    await assert.rejects(hue.send(e, { value: true }, { attrs: {} }), /not a Hue light/);
  }
  assert.strictEqual(fake.puts().length, 0);
  const motion = registry.idFor('hue', 'motion-1', 0, 'motion');
  assert.match((await arbiter.command({ entityId: motion, value: true, source: 'rule' }).catch((e) => e)).message, /not controllable/, 'sensors are read-only');
  assert.strictEqual(fake.puts().length, 0);

  // 3. bodies through the Arbiter, echo and no manual lease
  let r = await cmd('light-plug', { value: false });
  assert.strictEqual(r.status, 'acked');
  assert.deepStrictEqual(fake.puts()[0].body, { on: { on: false } });
  assert.strictEqual(fake.puts()[0].path, '/clip/v2/resource/light/light-plug');
  assert.strictEqual(fake.puts()[0].key, KEY);
  await until(() => arbiter.history({ entityId: registry.idFor('hue', 'light-plug', 0, 'light') })[0].status === 'echoed', 'echo of own PUT');
  assert.strictEqual(arbiter.leases().length, 0, 'own echo is no manual change');

  await cmd('light-col', { value: 0.8, hue: 120, saturationLevel: 0.5, transitionMs: 2000 });
  let b = fake.puts().at(-1).body;
  assert.deepStrictEqual([b.on, b.dimming], [{ on: true }, { brightness: 80 }]);
  assert.ok(b.color.xy.x > 0 && b.color.xy.y > 0 && b.dynamics.duration === 2000);
  await cmd('light-ct', { value: 0.5, colorTemperature: 3000 });
  assert.deepStrictEqual(fake.puts().at(-1).body.color_temperature, { mirek: 333 });
  await cmd('light-col', { value: 0.3 });
  assert.deepStrictEqual(fake.puts().at(-1).body, { on: { on: true }, dimming: { brightness: 30 } });
  // a colour argument on a white-ambience lamp fails and sends nothing
  const n = fake.puts().length;
  r = await cmd('light-ct', { value: 0.5, hue: 100 });
  assert.strictEqual(r.status, 'failed');
  assert.match(r.reason, /no colour/);
  assert.strictEqual(fake.puts().length, n);
  // unavailable lamp: refused by the Arbiter, no request
  await assert.rejects(cmd('light-dim', { value: 1 }), /not available/);
  // unknown resource id on the bridge -> failed
  fake.resources.splice(fake.resources.findIndex((x) => x.id === 'x24'), 1);
  r = await cmd('x24', { value: 0.5 });
  assert.strictEqual(r.status, 'failed');
  assert.match(r.reason, /unknown Hue resource/);

  // 4. rate limit: 20 lamps at once, PUTs spaced >= ~100 ms
  const before = fake.puts().length;
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => cmd(`x${i + 1}`, { value: 0.5 })));
  assert.ok(rs.every((x) => x.status !== 'failed'), JSON.stringify(rs.map((x) => x.reason)));
  const ts = fake.puts().slice(before).map((x) => x.at);
  assert.strictEqual(ts.length, 20);
  for (let i = 1; i < ts.length; i++) assert.ok(ts[i] - ts[i - 1] >= 90, `gap ${i}: ${ts[i] - ts[i - 1]} ms`);

  // 5. coalescing: three rapid updates for one lamp behind a busy queue = one PUT with the last value
  await sleep(500);
  const c0 = fake.puts().length;
  const rr = await Promise.all([cmd('x1', { value: 0.9 }), cmd('x2', { value: 0.2 }), cmd('x2', { value: 0.4 }), cmd('x2', { value: 0.6 })]);
  assert.ok(rr.every((x) => x.status !== 'failed'));
  const x2 = fake.puts().slice(c0).filter((p) => p.path.endsWith('/x2'));
  assert.strictEqual(x2.length, 1, 'collapsed into one PUT');
  assert.strictEqual(x2[0].body.dimming.brightness, 60);

  // 6. bounded queue
  await sleep(500);
  hue.maxQueue = 3;
  const flood = await Promise.all(Array.from({ length: 12 }, (_, i) => cmd(`x${i + 1}`, { value: 0.7 })));
  assert.ok(flood.some((x) => x.status === 'failed' && /queue full/.test(x.reason)), 'overflow fails');
  assert.ok(flood.some((x) => x.status !== 'failed'), 'the queued ones still go out');
  hue.maxQueue = 64;
  await sleep(300);

  // 7. retries: 429 twice then ok; 429 three times fails; 503 once then ok; 503 twice fails; others are not retried
  const count = async (fn) => { const k = fake.puts().length; const out = await fn(); return [out, fake.puts().length - k]; };
  fake.inject.status429 = 2;
  let [o, k] = await count(() => cmd('x3', { value: 0.5 }));
  assert.ok(o.status !== 'failed' && k === 3, `429 x2 retried (${k})`);
  fake.inject.status429 = 3;
  [o, k] = await count(() => cmd('x3', { value: 0.6 }));
  assert.ok(o.status === 'failed' && k === 3, `429 x3 fails after 2 retries (${k})`);
  assert.strictEqual(hue.status().error.code, 'hue.rate');
  fake.inject.status429 = 0;
  await hue.resync();
  assert.strictEqual(hue.status().error, null, 'next sync clears the rate error');
  fake.inject.status503 = 1;
  [o, k] = await count(() => cmd('x4', { value: 0.5 }));
  assert.ok(o.status !== 'failed' && k === 2, `503 retried once (${k})`);
  fake.inject.status503 = 2;
  [o, k] = await count(() => cmd('x4', { value: 0.6 }));
  assert.ok(o.status === 'failed' && k === 2, `503 twice fails (${k})`);
  fake.inject.status503 = 0;
  fake.inject.putError = 'device is soft locked';
  [o, k] = await count(() => cmd('x5', { value: 0.5 }));
  assert.ok(o.status === 'failed' && k === 1 && /soft locked/.test(o.reason), 'bridge error[] fails without retry');
  assert.strictEqual(arbiter.history({ entityId: registry.idFor('hue', 'x5', 0, 'light') })[0].status, 'failed', 'a failed PUT marks the command failed');
  fake.inject.putError = '';

  // 8. stream down: PUT is followed by one GET of the light so the echo lands inside the window
  hue.streaming = false;
  const g0 = fake.requests.length;
  await cmd('x6', { value: 0.5 });
  const after = fake.requests.slice(g0);
  assert.deepStrictEqual(after.map((x) => `${x.method} ${x.path}`), ['PUT /clip/v2/resource/light/x6', 'GET /clip/v2/resource/light/x6']);
  hue.streaming = true;

  // 9. conflict info from the cache
  assert.deepStrictEqual(hue.automationsTouching('light-col'), ['Sonnenuntergang']);
  assert.deepStrictEqual(hue.automationsTouching('light-plug'), []);

  // 10. stop: queued commands fail, later commands send nothing
  hue.stop();
  const s0 = fake.requests.length;
  r = await cmd('x7', { value: 0.5 });
  assert.ok(r.status === 'failed' && /not connected/.test(r.reason));
  assert.strictEqual(fake.requests.length, s0, 'stopped connector sends nothing');

  // S1: scene entity, recall body, 1/s spacing, member ids, refusal while a member lamp holds a lease (restart the stopped connector)
  hue.idFor = (rid) => registry.idFor('hue', rid, 0, 'light');
  arbiter.expandEcho = (e) => (e.connector === 'hue' ? hue.sceneMemberIds(e) : []);
  fake.resources.push({ id: 'scene-2', type: 'scene', metadata: { name: 'Nacht' }, group: { rid: 'room-1', rtype: 'room' }, status: { active: 'inactive' }, actions: [{ target: { rid: 'light-col', rtype: 'light' }, action: { on: { on: false } } }] });
  await hue.start();
  await until(() => hue.status().stream, 'stream reopened');
  const sceneId = registry.idFor('hue', 'scene-1', 0, 'scene');
  const sc = registry.get(sceneId);
  assert.deepStrictEqual([sc.capability, sc.name, sc.room], ['scene', 'Abend (Hof)', 'Hof']);
  assert.deepStrictEqual(registry.getState(sceneId).attrs, { groupName: 'Hof', lightCount: 2 });
  assert.strictEqual(registry.getState(sceneId).value, 'inactive');
  assert.deepStrictEqual(hue.sceneMemberIds(sc).sort(), [registry.idFor('hue', 'light-col', 0, 'light'), registry.idFor('hue', 'light-ct', 0, 'light')].sort());
  assert.deepStrictEqual(hue.sceneMemberIds({ deviceId: 'light-col' }), [], 'only scenes have members');
  const p0 = fake.puts().length;
  await assert.rejects(arbiter.command({ entityId: sceneId, value: true, source: 'rule' }), /must be active/);
  await assert.rejects(hue.send(sc, { value: 'inactive' }, { attrs: {} }), /can only be recalled/);
  assert.strictEqual(fake.puts().length, p0, 'refused values send nothing');
  r = await arbiter.command({ entityId: sceneId, value: 'active', source: 'rule', transitionMs: 1500 });
  assert.strictEqual(r.status, 'acked');
  const rp = fake.puts().at(-1);
  assert.deepStrictEqual([rp.path, rp.body], ['/clip/v2/resource/scene/scene-1', { recall: { action: 'active', duration: 1500 } }]);
  await until(() => registry.getState(sceneId).value === 'active', 'scene active');
  await until(() => arbiter.history({ entityId: sceneId })[0].status === 'echoed', 'scene echo');
  await sleep(500);
  assert.strictEqual(arbiter.leases().length, 0, 'the member lamps\' own changes are no manual change');
  // static recall only: no dynamic palette in the body
  assert.ok(!JSON.stringify(rp.body).includes('dynamic'));
  // two scenes: PUTs at least ~1 s apart; a light PUT behind a scene only waits the light gap
  await sleep(1100);
  const q0 = fake.puts().length;
  await Promise.all([arbiter.command({ entityId: registry.idFor('hue', 'scene-1', 0, 'scene'), value: 'active', source: 'rule' }), arbiter.command({ entityId: registry.idFor('hue', 'scene-2', 0, 'scene'), value: 'active', source: 'rule' })]);
  const st = fake.puts().slice(q0).map((x) => x.at);
  assert.strictEqual(st.length, 2);
  assert.ok(st[1] - st[0] >= 950, `scene gap ${st[1] - st[0]} ms`);
  // deny: a manual lease on a member lamp refuses the recall, nothing is PUT
  await sleep(1100);
  await cmd('light-col', { value: 0.2, source: 'manual', actor: 'test' });
  assert.ok(arbiter.getLease(registry.idFor('hue', 'light-col', 0, 'light')), 'member lamp under a manual lease');
  const q1 = fake.puts().length;
  r = await arbiter.command({ entityId: sceneId, value: 'active', source: 'lighting' });
  assert.strictEqual(r.status, 'skipped');
  assert.match(r.reason, /^skipped: manual override on Hof Spot/);
  assert.strictEqual(fake.puts().length, q1, 'refused recall never reached the bridge');
  hue.stop();

  // 11. the key never shows up in logs, events, command log, reasons or URLs
  const dump = JSON.stringify([logs, db.prepare('SELECT * FROM events').all(), db.prepare('SELECT * FROM command_log').all()]);
  assert.ok(!dump.includes(KEY), 'key leaked into logs/events/command_log');
  assert.ok(!fake.requests.some((x) => x.path.includes(KEY)), 'key in a URL');
  assert.ok(fake.requests.every((x) => x.method !== 'POST' && x.method !== 'DELETE'), 'no POST/DELETE');
  assert.ok(sync > 0);

  await fake.close();
  console.log('hue-send-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
