'use strict';
// Shelly feedback webhooks (opt-in poll hints), loopback fakes only. Deny cases first-class.
const assert = require('node:assert');
const { openDb, getSetting } = require('../lib/core/db');
const { ShellyConnector, cleanProbe } = require('../lib/connectors/shelly/ShellyConnector');
const ShellyClient = require('../lib/connectors/shelly/ShellyClient');
const { createShellyRoutes } = require('../lib/connectors/shelly/routes');
const { fakeShellyDevice } = require('./fixtures/fake-devices');

const PW = 'pw-fake-hook-1';
const HUB = '192.168.1.5:8820';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  delete process.env.SHELLY_POLL_MS;
  assert.strictEqual(new ShellyConnector({ db: openDb(':memory:'), publish() {} }).pollMs, 10000, 'default poll interval');

  const f = fakeShellyDevice(PW);
  f.gen2 = true;
  await f.listen();
  const host = `127.0.0.1:${f.port}`;
  const db = openDb(':memory:');
  const shelly = new ShellyConnector({ db, publish: () => {}, hookGapMs: 60, log: () => {} });
  const token = (id) => getSetting(db, 'shelly.hooks', {})[id].token;
  const writes = () => f.hookCalls.filter((c) => c.method !== 'Webhook.List');
  const foreign = { id: 1, cid: 0, enable: true, event: 'switch.on', urls: ['http://other.lan/x'], name: 'mine' };
  f.hooks.push({ ...foreign });
  shelly.save({ id: 'd1', name: 'Plug', host, kind: 'switch', channels: 2, password: PW });

  // ---- setup: created per channel and direction, foreign untouched, idempotent ----
  await shelly.hookSetup('d1', HUB);
  assert.match(token('d1'), /^[0-9a-f]{32}$/);
  assert.strictEqual(writes().length, 4);
  assert.deepStrictEqual(f.hooks[0], foreign);
  assert.deepStrictEqual(f.hooks.slice(1).map((h) => [h.name, h.cid, h.event]), [['advctl-0-on', 0, 'switch.on'], ['advctl-0-off', 0, 'switch.off'], ['advctl-1-on', 1, 'switch.on'], ['advctl-1-off', 1, 'switch.off']]);
  for (const h of f.hooks.slice(1)) assert.deepStrictEqual(h.urls, [`http://${HUB}/hook/shelly/${token('d1')}`]);
  assert.strictEqual(shelly.get('d1').hook.on, true);
  assert.ok(!JSON.stringify(getSetting(db, 'shelly.hooks')).includes('http://'), 'the URL is not stored');
  f.hookCalls.length = 0;
  await shelly.hookSetup('d1', HUB);
  assert.deepStrictEqual(writes(), [], 'second setup writes nothing');
  await shelly.hookSetup('d1', '192.168.1.6:8820');
  assert.deepStrictEqual(writes().map((c) => c.method), Array(4).fill('Webhook.Update'));
  assert.deepStrictEqual(f.hooks[0], foreign);

  // ---- deny: no room, wrong kind ----
  const own = f.hooks.slice(1);
  f.hooks = Array.from({ length: 19 }, (_, i) => ({ ...foreign, id: i + 1, name: `f${i}` }));
  f.hookCalls.length = 0;
  await assert.rejects(shelly.hookSetup('d1', HUB), { code: 'shelly.hookFull' });
  assert.deepStrictEqual(writes(), [], 'refused before any write');
  f.hooks = [{ ...foreign }, ...own];
  shelly.save({ id: 'g1', name: 'Old', host, kind: 'switchgen1', password: PW });
  let n = f.seen.length;
  await assert.rejects(shelly.hookSetup('g1', HUB), { code: 'shelly.hookKind' });
  assert.strictEqual(f.seen.length, n, 'no request to the device');

  // ---- module mode: the parent computes, the module does the I/O inside a webhook window; the parent never talks to the device ----
  {
    const calls = [];
    let answer = async () => ({ ok: true });
    shelly.save({ id: 'd2', name: 'Mod', host, kind: 'switch', channels: 2, password: PW });
    shelly.remote = {
      running: () => true, health: () => undefined, reconfigure() { calls.push({ name: 'reconfigure' }); },
      action: async (name, args, opts) => {
        calls.push({ name, args, win: opts && opts.hookWindow && { ...opts.hookWindow } });
        if (name === 'hookProbe') { opts.hookWindow.authEn = true; return { auth: false, inputs: [{ id: 0, type: 'button', mode: 'follow' }, { id: 1, type: 'switch' }], temps: [100] }; }
        return answer(args);
      },
    };
    await shelly.hookSetup('d2', HUB);
    assert.deepStrictEqual(calls.map((c) => c.name), ['hookProbe', 'hooks', 'reconfigure']);
    assert.deepStrictEqual(calls[0].win, { deviceId: 'd2', want: null }, 'the probe window is read-only');
    const url = `http://${HUB}/hook/shelly/${token('d2')}`;
    const w = (cid, event, name, to = url) => ({ cid, enable: true, event, urls: [to], name });
    const want = [w(0, 'switch.on', 'advctl-0-on'), w(0, 'switch.off', 'advctl-0-off'), w(1, 'switch.on', 'advctl-1-on'), w(1, 'switch.off', 'advctl-1-off'),
      w(0, 'input.button_push', 'advctl-i0-push', `${url}/b/0/push`), w(0, 'input.button_longpush', 'advctl-i0-long', `${url}/b/0/long`), w(1, 'input.toggle_on', 'advctl-i1-on'), w(1, 'input.toggle_off', 'advctl-i1-off')];
    assert.deepStrictEqual([calls[1].args, calls[1].win], [{ deviceId: 'd2', want }, { deviceId: 'd2', want }]);
    assert.deepStrictEqual([shelly.get('d2').hook.auth, shelly.get('d2').hook.on], [true, true], 'auth from the window, not from the module');
    assert.deepStrictEqual(shelly.moduleSettings().devices.find((d) => d.id === 'd2').hook, { auth: true, inputs: getSetting(db, 'shelly.hooks').d2.inputs, temps: [100] });
    assert.ok(!JSON.stringify(shelly.moduleSettings()).includes(token('d2')), 'no token in the module settings');
    answer = async () => ({ full: true });
    await assert.rejects(shelly.hookSetup('d2', HUB), { code: 'shelly.hookFull' });
    answer = async () => ({});
    await assert.rejects(shelly.hookSetup('d2', HUB), { code: 'shelly.hookFailed' });
    answer = async () => { throw new Error(`echo ${token('d2')}`); };
    await assert.rejects(shelly.hookSetup('d2', HUB), { code: 'shelly.hookFailed' });
    await assert.rejects(shelly.hookRemove('d2'), { code: 'shelly.hookFailed' });
    assert.strictEqual(getSetting(db, 'shelly.hooks').d2.error, 'echo ***', 'stored scrubbed');
    answer = async () => ({ ok: true });
    calls.length = 0;
    await shelly.hookRemove('d2');
    assert.deepStrictEqual([calls[0].name, calls[0].args, calls[0].win], ['hooks', { deviceId: 'd2', want: [] }, { deviceId: 'd2', want: [] }]);
    assert.strictEqual(getSetting(db, 'shelly.hooks').d2, undefined);
    assert.strictEqual(f.seen.length, n, 'no request from the parent to the device');
    shelly.delete('d2');
    shelly.remote = null;
  }
  assert.deepStrictEqual(cleanProbe({ auth: true, inputs: [{ id: 0, type: 'button', mode: 'x y' }, { id: 0, type: 'switch' }, { id: 4, type: 'button' }, { id: '1' }, null, { id: 1, type: 'evil', mode: 'follow', url: 'x' }], temps: [101, 100, 100, 99, 200, '102', 1.5] }),
    { inputs: [{ id: 0, type: 'button', mode: null }, { id: 1, type: 'other', mode: 'follow' }], temps: [100, 101] });
  assert.deepStrictEqual(cleanProbe(null), { inputs: [], temps: [] });

  // ---- the client refuses everything else before any request ----
  const client = new ShellyClient({ password: PW, log: () => {} });
  const good = { cid: 0, enable: true, event: 'switch.on', urls: ['http://x/'], name: 'advctl-0-on' };
  for (const [m, p] of [['Webhook.Create', { ...good, name: 'mine' }], ['Webhook.Create', { ...good, urls: ['https://x/'] }], ['Webhook.Create', { ...good, ssl_ca: '*' }],
    ['Webhook.Update', good], ['Webhook.DeleteAll', {}], ['Sys.SetConfig', { config: {} }], ['Webhook.Delete', { id: '1' }]]) {
    await assert.rejects(client.rpcHook(host, m, p), /not an allowed webhook call/, m);
  }
  assert.strictEqual(f.seen.length, n);

  // ---- routes: the hub address is never free input ----
  const call = async (route, method, url, hostHeader) => {
    let out; let html = '';
    await route({ method, headers: { host: hostHeader } }, { writeHead() {}, end(t) { html = t; } }, { url, rawBody: '', json: (o, status = 200) => { out = { status, o }; } });
    return { out, html };
  };
  const P = '/api/v1/shelly/hooks/d1';
  const bare = createShellyRoutes({ shelly });
  for (const h of ['hcu.local:8820', '8.8.8.8:8820']) assert.strictEqual((await call(bare, 'POST', P, h)).out.o.code, 'shelly.hookHost', h);
  let r = await call(bare, 'POST', P, '10.0.0.2:9999');
  assert.strictEqual(r.out.o.hook.hub, '10.0.0.2:8820', 'port is always the admin port');
  const lan = createShellyRoutes({ shelly, getLanHost: () => '192.168.1.5' });
  r = await call(lan, 'POST', P, 'hcu.local');
  assert.strictEqual(r.out.o.hook.hub, HUB);
  const answers = [JSON.stringify(r.out), JSON.stringify(shelly.list()), JSON.stringify(shelly.get('d1')), (await call(lan, 'GET', '/api/v1/shelly/devices', HUB)).out, (await call(lan, 'GET', '/shelly', HUB)).html];
  for (const a of answers) assert.ok(!JSON.stringify(a).includes(token('d1')), 'token never leaves the connector');
  assert.ok(answers[4].includes('data-act="hook-on"'));

  // ---- hits ----
  let polls = 0;
  const realPoll = shelly.pollDevice.bind(shelly);
  shelly.pollDevice = (id) => { polls++; return realPoll(id); };
  const hit = (tok, { peer = '127.0.0.1', method = 'GET' } = {}) => {
    const got = [];
    const handled = shelly.route({ method, socket: { remoteAddress: peer }, on() { assert.fail('the body is never read'); } }, { writeHead: (...a) => got.push(a), end: (t) => got.push(t) }, `/hook/shelly/${tok}`);
    assert.strictEqual(handled, true);
    assert.strictEqual(got[0][0], 200);
    assert.strictEqual(got[1], 'OK');
    return got[0][1];
  };
  assert.strictEqual(shelly.route({ method: 'GET' }, {}, '/ecowitt'), false);
  hit('0'.repeat(32)); hit('nope'); hit(`${token('d1')}/x`); hit(token('d1'), { peer: '192.168.1.99' });
  assert.strictEqual(hit(token('d1'), { method: 'POST' }).Connection, 'close');
  const acts = [];
  shelly.remote = { running: () => true, health: () => undefined, action: async (...a) => { acts.push(a); } };
  hit(token('d1'));
  shelly.remote = null;
  assert.deepStrictEqual(acts, [['poll', { deviceId: 'd1' }]], 'module mode: the module reads, the parent does not poll');
  await sleep(100);
  assert.strictEqual(polls, 0);
  assert.strictEqual(shelly.get('d1').hook.refused, 1);
  shelly.health.set('d1', { status: 'unreachable', message: 'x', failures: 5, nextAt: Date.now() + 3600000 });
  hit(token('d1'), { peer: '::ffff:127.0.0.1' });
  await sleep(30);
  assert.strictEqual(polls, 1);
  assert.strictEqual(shelly.get('d1').health.status, 'ok', 'a hit ends the breaker back-off');
  assert.ok(shelly.get('d1').hook.lastHitAt);
  await sleep(100);
  polls = 0;
  for (let i = 0; i < 5; i++) hit(token('d1'));
  await sleep(200);
  assert.strictEqual(polls, 2, 'one at once, one trailing');
  // a device saved by host name: any other LAN machine, never this one or a public address
  db.prepare("UPDATE shelly_devices SET host = 'plug.lan' WHERE id = 'd1'").run();
  await sleep(100);
  polls = 0;
  hit(token('d1'), { peer: '127.0.0.1' }); hit(token('d1'), { peer: '8.8.8.8' });
  assert.strictEqual(polls, 0);
  db.prepare("UPDATE shelly_devices SET host = ? WHERE id = 'd1'").run(host);

  // ---- a new address asks for a new setup ----
  shelly.save({ id: 'd1', name: 'Plug', host: `localhost:${f.port}`, kind: 'switch', channels: 2, password: PW });
  assert.strictEqual(shelly.get('d1').hook.needsSetup, true);
  shelly.save({ id: 'd1', name: 'Plug', host, kind: 'switch', channels: 2, password: PW });

  // ---- remove and delete take away own webhooks only ----
  await shelly.hookRemove('d1');
  assert.deepStrictEqual(f.hooks, [foreign]);
  assert.strictEqual(getSetting(db, 'shelly.hooks').d1, undefined);
  await shelly.hookSetup('d1', HUB);
  assert.strictEqual(f.hooks.length, 5);
  shelly.delete('d1');
  assert.strictEqual(getSetting(db, 'shelly.hooks').d1, undefined);
  for (let i = 0; i < 100 && f.hooks.length > 1; i++) await sleep(20);
  assert.deepStrictEqual(f.hooks, [foreign]);

  // ---- inputs and add-on sensors: probe, wanted webhooks, button presses ----
  const g = fakeShellyDevice(PW);
  g.gen2 = true;
  g.inputs = [{ type: 'button' }, { type: 'switch', state: true }, { type: 'analog' }];
  g.temps = { 100: { tC: 20.5 }, 101: { tC: null } };
  await g.listen();
  const ghost = `127.0.0.1:${g.port}`;
  const db2 = openDb(':memory:');
  const pressed = []; const published = []; const lines = [];
  const clock = { t: 1e12 };
  const s2 = new ShellyConnector({ db: db2, publish: (items) => published.push(items), hookGapMs: 1, now: () => clock.t, log: (m) => lines.push(m), onButton: (e) => pressed.push(e) });
  g.hooks.push({ ...foreign });
  s2.save({ id: 'i1', name: 'Wand', host: ghost, kind: 'switch', channels: 2, password: PW });
  const tok = () => getSetting(db2, 'shelly.hooks').i1.token;
  const names = () => g.hooks.map((h) => h.name);
  const own2 = () => g.hooks.filter((h) => h.name.startsWith('advctl-'));
  const send = async (path, peer = '127.0.0.1') => {
    const got = [];
    s2.route({ method: 'GET', socket: { remoteAddress: peer } }, { writeHead: (...a) => got.push(a), end: (b) => got.push(b) }, `/hook/shelly/${path}`);
    assert.deepStrictEqual([got[0][0], got[1]], [200, 'OK']);
    await sleep(5);
  };
  const last = () => published.at(-1).map((i) => [i.channelIndex, i.field, i.capability, i.value]);
  const view = () => s2.get('i1').hook;

  // no device password: no button webhooks, no button entity, no press
  g.authEn = false;
  await s2.hookSetup('i1', HUB);
  assert.deepStrictEqual(names(), ['mine', 'advctl-0-on', 'advctl-0-off', 'advctl-1-on', 'advctl-1-off', 'advctl-i1-on', 'advctl-i1-off']);
  assert.ok(!last().some((i) => i[2] === 'button'), 'no button entity without a device password');
  assert.deepStrictEqual([view().auth, view().temps], [false, 2]);
  await send(`${tok()}/b/0/push`);
  assert.deepStrictEqual(pressed, []);
  assert.strictEqual(view().dropped, 1);
  assert.match(await (async () => { let t = ''; await createShellyRoutes({ shelly: s2 })({ method: 'GET', headers: { host: HUB } }, { writeHead() {}, end(b) { t = b; } }, { url: '/shelly', rawBody: '', json() {} }); return t; })(), /Kein Gerätepasswort|No device password/);

  const open = tok(); // readable by anyone while the device had no password
  g.authEn = true;
  g.hookCalls.length = 0;
  await s2.hookSetup('i1', HUB);
  assert.deepStrictEqual(g.hooks[0], foreign);
  assert.notStrictEqual(tok(), open, 'new token once the device has a password');
  await send(`${open}/b/0/push`);
  assert.deepStrictEqual(pressed, [], 'old token is dead');
  assert.strictEqual(g.hookCalls.filter((c) => c.method === 'Webhook.Update').length, 6, 'existing webhooks get the new URL');
  assert.ok(!JSON.stringify(g.hooks).includes(open));
  assert.deepStrictEqual(g.hookCalls.filter((c) => !['Webhook.List', 'Webhook.Update'].includes(c.method)).map((c) => [c.method, c.params.name, c.params.event]), [['Webhook.Create', 'advctl-i0-push', 'input.button_push'], ['Webhook.Create', 'advctl-i0-long', 'input.button_longpush']]);
  const base = `http://${HUB}/hook/shelly/${tok()}`;
  assert.deepStrictEqual(own2().filter((h) => h.name.startsWith('advctl-i')).map((h) => [h.name, h.cid, h.event, h.urls[0]]), [
    ['advctl-i1-on', 1, 'input.toggle_on', base], ['advctl-i1-off', 1, 'input.toggle_off', base],
    ['advctl-i0-push', 0, 'input.button_push', `${base}/b/0/push`], ['advctl-i0-long', 0, 'input.button_longpush', `${base}/b/0/long`]]);
  g.hookCalls.length = 0;
  await s2.hookSetup('i1', HUB);
  assert.deepStrictEqual(g.hookCalls.filter((c) => c.method !== 'Webhook.List'), [], 'second setup writes nothing');
  assert.deepStrictEqual(last().filter((i) => ['button', 'signal', 'temperature'].includes(i[2])), [[0, 'temperature', 'temperature', 20.5], [1, 'temperature', 'temperature', null], [0, 'keypress', 'button', null], [1, 'input', 'signal', true]]);
  assert.strictEqual(published.at(-1).find((i) => i.field === 'temperature' && i.channelIndex === 1).available, false);
  assert.ok(!g.seen.some((x) => /SetConfig|Shelly\.GetConfig/.test(x.rpc || '')), 'reads and own webhooks only');
  assert.ok(!JSON.stringify([s2.list(), view(), published, lines]).includes(tok()), 'token never leaves the connector');
  const html = await (async () => { let t = ''; await createShellyRoutes({ shelly: s2 })({ method: 'GET', headers: { host: HUB } }, { writeHead() {}, end(b) { t = b; } }, { url: '/shelly', rawBody: '', json() {} }); return t; })();
  assert.ok(!html.includes(tok()), 'token not on the page');
  for (const re of [/Taster: Eingang 1 · Schalter: Eingang 2 · Temperaturfühler: 2|Buttons: input 1 · Switches: input 2 · Temperature sensors: 2/, /Eingang 3: Eingangsart|Input 3: this input type/, /Verworfen|Dropped/]) assert.match(html, re);

  // presses
  await send(`${tok()}/b/0/push`);
  clock.t += 1000;
  await send(`${tok()}/b/0/long`);
  assert.deepStrictEqual(pressed, [{ deviceId: 'i1', channelIndex: 0, eventType: 'KEY_PRESS_SHORT' }, { deviceId: 'i1', channelIndex: 0, eventType: 'KEY_PRESS_LONG_START' }]);
  assert.ok(view().lastHitAt);
  // module mode: a press is decided in the parent just the same
  pressed.length = 0; clock.t += 1000;
  s2.remote = { running: () => true, health: () => undefined }; await send(`${tok()}/b/0/push`); s2.remote = null;
  assert.deepStrictEqual(pressed, [{ deviceId: 'i1', channelIndex: 0, eventType: 'KEY_PRESS_SHORT' }]);
  // deny: switch input, unknown input, unknown event, wrong address, disabled
  pressed.length = 0; clock.t += 61000;
  for (const bad of ['b/1/push', 'b/2/push', 'b/3/push', 'b/4/push', 'b/0/double', 'b/0', 'b/0/push/x']) await send(`${tok()}/${bad}`);
  await send(`${tok()}/b/0/push`, '192.168.1.99');
  db2.prepare("UPDATE shelly_devices SET enabled = 0 WHERE id = 'i1'").run();
  await send(`${tok()}/b/0/push`);
  db2.prepare("UPDATE shelly_devices SET enabled = 1 WHERE id = 'i1'").run();
  assert.deepStrictEqual(pressed, []);
  assert.strictEqual(view().refused, 1);
  // the same press within 300 ms is dropped; at most 30 a minute
  await send(`${tok()}/b/0/push`); clock.t += 299; await send(`${tok()}/b/0/push`);
  assert.strictEqual(pressed.length, 1);
  clock.t += 1; await send(`${tok()}/b/0/push`);
  assert.strictEqual(pressed.length, 2);
  for (let i = 0; i < 40; i++) { clock.t += 500; await send(`${tok()}/b/0/push`); }
  assert.strictEqual(pressed.length, 30);
  assert.ok(view().dropped > 10);
  clock.t += 60000; await send(`${tok()}/b/0/push`);
  assert.strictEqual(pressed.length, 31);
  assert.ok(lines.filter((l) => /button webhook dropped/.test(l)).length <= 3, 'one line a minute');
  // a switch input hint reads the device
  const reads = () => g.seen.filter((x) => x.rpc === 'Switch.GetStatus').length;
  const before = reads();
  g.inputs[1].state = false;
  await send(tok()); await sleep(60);
  assert.ok(reads() > before);
  assert.strictEqual(last().find((i) => i[2] === 'signal')[3], false);
  // another address: no button trust until set up again
  s2.save({ id: 'i1', name: 'Wand', host: `localhost:${g.port}`, kind: 'switch', channels: 2, password: PW });
  pressed.length = 0; clock.t += 61000; await send(`${tok()}/b/0/push`);
  assert.deepStrictEqual(pressed, []);
  s2.save({ id: 'i1', name: 'Wand', host: ghost, kind: 'switch', channels: 2, password: PW });

  // password switched off again: the next setup removes the button webhooks
  await s2.hookSetup('i1', HUB);
  g.authEn = false;
  await s2.hookSetup('i1', HUB);
  assert.ok(!names().some((n) => /-(push|long)$/.test(n)));
  assert.ok(!last().some((i) => i[2] === 'button'));
  await s2.hookRemove('i1');
  assert.deepStrictEqual(g.hooks, [foreign]);
  assert.ok(!last().some((i) => ['button', 'signal', 'temperature'].includes(i[2])), 'removed with the webhooks');

  // an input device (i4): the inputs are its only entities
  g.authEn = true;
  g.inputs = [{ type: 'button' }, { type: 'button' }];
  g.temps = {};
  s2.save({ id: 'i4', name: 'I4', host: ghost, kind: 'input', channels: 2, password: PW });
  db2.prepare("DELETE FROM shelly_devices WHERE id = 'i1'").run();
  await s2.hookSetup('i4', HUB);
  assert.deepStrictEqual(own2().map((h) => h.name), ['advctl-i0-push', 'advctl-i0-long', 'advctl-i1-push', 'advctl-i1-long']);
  assert.deepStrictEqual(published.at(-1).filter((i) => i.deviceId === 'i4').map((i) => [i.channelIndex, i.capability]), [[0, 'button'], [1, 'button']]);
  assert.strictEqual(s2.get('i4').health.status, 'ok');

  // the client: exactly our events and our URL shape
  const ok = { cid: 0, enable: true, event: 'input.button_push', urls: [`http://${HUB}/hook/shelly/${'a'.repeat(32)}/b/0/push`], name: 'advctl-i0-push' };
  const seen = g.seen.length;
  for (const p of [{ ...ok, event: 'temperature.change' }, { ...ok, cid: 4 }, { ...ok, name: 'mine' }, { ...ok, urls: [`http://${HUB}/rpc/Switch.Set?id=0`] },
    { ...ok, urls: [`https://${HUB}/hook/shelly/${'a'.repeat(32)}`] }, { ...ok, urls: [`http://evil.example:80/hook/shelly/${'a'.repeat(32)}`] }, { ...ok, urls: [`${ok.urls[0]}?x=1`] }]) {
    await assert.rejects(client.rpcHook(ghost, 'Webhook.Create', p), /not an allowed webhook call/);
  }
  await assert.rejects(client.rpc(ghost, 'Input.SetConfig', {}), /not an allowed read/);
  assert.strictEqual(g.seen.length, seen);
  s2.stop();
  await g.close();

  shelly.stop();
  await f.close();
  console.log('shelly-hook-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
