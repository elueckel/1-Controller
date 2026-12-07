'use strict';
// Energy manager, stage 5a: learned profiles, 36 h simulation, battery target, suggestions, settings and push messages. Nothing is switched.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const m = require('../lib/manager/model');
const { Manager } = require('../lib/manager/manager');
const { createUsage } = require('../lib/core/usage');
const { slots, managerFixture } = require('./fixtures/manager');

const TZ = 'Europe/Berlin';
const near = (a, b, d = 1e-6) => assert.ok(Math.abs(a - b) <= d, `${a} != ${b}`);
const rowsFor = (today, days, whOf) => {
  const out = [];
  for (let i = days; i >= 1; i -= 1) {
    const date = m.shift(today, -i);
    const d = m.dayInfo(date, TZ);
    d.idx.forEach((q, k) => { const wh = whOf(date, q); if (wh > 0) out.push({ t: d.t0 + k * 900, wh }); });
  }
  return out;
};
const weekday = (d) => new Date(`${d}T12:00:00Z`).getUTCDay();

(async () => {
  // ---- learning: weekday means, fallback, quality
  const today = '2026-12-04';
  const sat = rowsFor(today, 28, (date, q) => (q === 40 ? (weekday(date) === 6 ? 2000 : 1000) : 0));
  let model = m.learn(sat, { tz: TZ, today });
  assert.deepStrictEqual([model.days, model.quality, model.dependency], [28, 'good', 'weekday']);
  near(model.slots[6][40], 2);
  near(model.slots[1][40], 1);
  near(model.runKW, 4);
  near(m.expectedDayKWh(model, '2026-12-05'), 2);
  model = m.learn(rowsFor(today, 8, (date, q) => (q === 0 ? (weekday(date) === 6 ? 900 : 100) : 0)), { tz: TZ, today });
  near(model.slots[6][0], model.all[0], 1e-9); // one Saturday only: the mean of all days
  assert.strictEqual(m.learn(rowsFor(today, 6, () => 10), { tz: TZ, today }).quality, 'learning');
  // a covered day without a row counts as zero use
  const covered = new Set(Array.from({ length: 10 }, (_, i) => m.shift(today, -(i + 1))));
  const rare = m.learn(rowsFor(today, 1, (d, q) => (q === 0 ? 1000 : 0)), { tz: TZ, today, covered });
  assert.deepStrictEqual([rare.days, Math.round(rare.dayKWh * 100)], [10, 10]);

  // ---- DST: 92 and 100 slots, and a constant load stays constant in the profile
  assert.deepStrictEqual([m.dayInfo('2026-03-29', TZ).n, m.dayInfo('2026-10-25', TZ).n], [92, 100]);
  model = m.learn(rowsFor('2026-11-05', 20, () => 100), { tz: TZ, today: '2026-11-05' });
  model.all.forEach((v) => near(v, 0.1));
  assert.strictEqual(m.expectedSlots(model, '2026-03-29', null, TZ).length, 92);
  assert.strictEqual(m.expectedSlots(model, '2026-10-25', null, TZ).length, 100);

  // ---- temperature dependency: 5 kWh + 2 per degree day
  const outdoorDays = new Map(Array.from({ length: 30 }, (_, i) => [m.shift(today, -(i + 1)), (i % 10)]));
  const warm = rowsFor(today, 30, (date, q) => (q === 0 ? (5 + 2 * (20 - outdoorDays.get(date))) * 1000 : 0));
  model = m.learn(warm, { tz: TZ, today, outdoorDays });
  assert.strictEqual(model.dependency, 'temperature');
  near(model.a, 5);
  near(model.b, 2);
  near(m.expectedDayKWh(model, today, 20), 45);
  near(m.expectedSlots(model, today, 0, TZ).reduce((a, v) => a + v, 0), 45);

  // ---- simulation stays between reserve and capacity
  const flat = (v, n = 144) => new Array(n).fill(v);
  const base = { eff: 0.9, capKWh: 10, reserveKWh: 1, maxChargeKW: 3, maxDischargeKW: 3 };
  const drain = m.simulate({ ...base, pv: flat(0), use: flat(0.5), soc0KWh: 5 });
  near(Math.min(...drain.soc), 1);
  near(drain.grid[143], 0.5);
  const fill = m.simulate({ ...base, pv: flat(2), use: flat(0), soc0KWh: 5 });
  near(Math.max(...fill.soc), 10);
  assert.ok(fill.grid[143] === -2);

  // ---- battery target, shaped like the mockup: now 14:00, cheap until 16:00 and again from 22:00, 20 kWh, 10 % reserve
  const house = [3.4, 4.4, 3.0, 3.6, 4.2, 3.6, 3.0, 2.2, 1.4, 1.0];
  const sun = [5.8, 5.0, 3.8, 2.4, 0.9, 0.1, 0, 0, 0, 0];
  const quarters = (a) => a.flatMap((v) => [v, v, v, v]);
  const pv = quarters(sun).map((v) => v / 4);
  const use = quarters(house).map((v) => v / 4);
  const buy = quarters([23.9, 23.9, 30.9, 30.9, 36, 36, 36, 36, 23.9, 23.9]);
  const input = { pv, use, soc0KWh: 6, capKWh: 20, reserveKWh: 2, eff: 1, maxChargeKW: 3 };
  const sim = m.simulate({ ...input, maxDischargeKW: 5 });
  const t = m.batteryTarget({ ...input, sim, buy });
  assert.deepStrictEqual([t.from, t.to], [12, 32], 'the sun covers the house until 17:00; cheap again from 22:00');
  near(t.needKWh, [2, 3, 4, 5, 6, 7].reduce((a, i) => a + Math.max(house[i] - sun[i], 0), 0));
  near(t.missingKWh, t.needKWh - t.haveKWh);
  assert.ok(t.window.to <= t.deficitFrom && Math.abs(t.window.ct - 23.9) < 1e-9 && t.saveEur > 0);
  near(t.saveEur, (t.missingKWh * (36 - 23.9)) / 100);
  const flatPrice = m.batteryTarget({ ...input, sim, buy: flat(30, 40) });
  assert.deepStrictEqual([flatPrice.window, flatPrice.saveEur], [null, null], 'a flat price: nothing to gain');
  assert.ok(flatPrice.missingKWh > 0);

  // ---- suggestions: inside the window, before the deadline, surplus counts the feed-in price
  const minutes = Array.from({ length: 144 }, (_, i) => (i * 15) % 1440); // from midnight
  const prices = minutes.map((min) => (min >= 120 && min < 360 ? 20 : 30));
  const s = { kW: 2, runMin: 60, buy: prices, feed: flat(8), surplus: flat(0), minutes };
  assert.deepStrictEqual(m.suggest(s), { from: 8, to: 12, ct: 20, why: 'cheap' });
  assert.deepStrictEqual(m.suggest({ ...s, from: 480, to: 600 }), { from: 32, to: 36, ct: 30, why: 'cheap' });
  assert.ok(m.suggest({ ...s, readyBy: 7 * 60 }).to <= 28);
  assert.strictEqual(m.suggest({ ...s, from: 23 * 60, to: 30 }).from, 92, 'a window over midnight');
  assert.deepStrictEqual(m.suggest({ ...s, surplus: flat(0).map((v, i) => (i >= 48 && i < 56 ? 1 : v)) }), { from: 48, to: 52, ct: 8, why: 'surplus' });
  assert.strictEqual(m.suggest({ ...s, buy: flat(null) }), null);

  // ---- quiet time over midnight
  const q = { from: '22:00', to: '07:00' };
  assert.deepStrictEqual([m.inQuiet(q, 23 * 60), m.inQuiet(q, 6 * 60), m.inQuiet(q, 7 * 60), m.inQuiet(q, 12 * 60), m.inQuiet(undefined, 0)], [true, true, false, false, false]);

  // ======== runtime
  const f = await managerFixture();
  const { manager, notify, users, pushes, at, registry, ids, db } = f;
  const dryer = ids.dryer;

  // defaults: learning on, every message off
  assert.deepStrictEqual([manager.settings().learn.enabled, manager.settings().battery.mode, Object.values(manager.settings().notify.events).flat()], [true, 'off', []]);
  await manager.tick();
  assert.strictEqual(pushes.length, 0, 'no recipient, no push');

  const ben = users.save({ name: 'Ben', role: 'user', pin: '4321' });
  const gast = users.save({ name: 'Gast', role: 'guest' });
  notify.savePushUser({ id: 'ntfy', name: 'Handy', key: 'fake-topic' });
  notify.savePushUser({ id: 'ben', name: 'Ben', key: 'fake-ben', userId: ben.id });
  notify.savePushUser({ id: 'gast', name: 'Gast', key: 'fake-gast', userId: gast.id });
  assert.deepStrictEqual(manager.recipients().map((r) => r.id).sort(), ['ben', 'ntfy']);

  // deny: guest, live, auto, charging, unknown keys, wrong switch, foreign consumer; nothing is stored
  const before = JSON.stringify(manager.settings());
  for (const [body, re] of [
    [{ notify: { events: { cheap: ['gast'] } } }, /guest/], [{ notify: { quiet: { gast: { from: '22:00', to: '07:00' } } } }, /guest/],
    [{ notify: { events: { finished: [] } } }, /unknown key/], [{ live: true }, /unknown key/], [{ consumers: [{ id: dryer, mode: 'auto' }] }, /off or notify/],
    [{ battery: { mode: 'charge' } }, /only read/], [{ consumers: [{ id: dryer, switchEntityId: ids.grid }] }, /not a switch/], [{ consumers: [{ id: ids.grid }] }, /not a chosen/],
    [{ learn: { enabled: true }, battery: { reservePct: 200 } }, /reservePct/], [{ learn: { skip: ['flow:pv'] } }, /unknown series/],
  ]) assert.throws(() => manager.saveSettings(body), re, JSON.stringify(body));
  assert.strictEqual(JSON.stringify(manager.settings()), before);

  // learned profiles and the outlook hook
  const learned = Object.fromEntries(manager.learned().map((r) => [r.key, r]));
  assert.deepStrictEqual([learned['flow:home'].days, learned['flow:home'].quality, learned[`c:${dryer}`].quality], [40, 'good', 'good']);
  near(learned['flow:home'].dayKWh, 24);
  near(learned.base.dayKWh, 23);
  near(manager.expectedDayKWh('2026-12-05', null), 24);
  manager.saveSettings({ learn: { enabled: false } });
  assert.strictEqual(manager.expectedDayKWh('2026-12-05', null), null);
  assert.ok(manager.plan().hints.includes('learnOff'));
  manager.saveSettings({ learn: { enabled: true, skip: ['flow:home'] } });
  assert.strictEqual(manager.expectedDayKWh('2026-12-05', null), null);
  manager.saveSettings({ learn: { skip: [] } });

  // plan: 144 slots, battery target from the live charge level (20 %)
  at.ms = Date.UTC(2026, 11, 4, 13, 0); // 14:00, inside the cheap window
  registry.sync('sigenergy', [{ deviceId: 'plant', channelIndex: 0, field: 'batterySoc', capability: 'soc', name: 'SoC', room: '', unit: '%', value: 20 }]);
  const plan = manager.plan();
  assert.deepStrictEqual([plan.slots.length, plan.battery.state], [144, 'ok']);
  assert.ok(plan.battery.window && Math.abs(plan.battery.window.ct - 20) < 1e-9 && plan.battery.missingKWh >= 1 && plan.battery.saveEur > 0);

  // battery message: needs the mode and a recipient; once, also after a restart
  manager.saveSettings({ notify: { events: { battery: ['ntfy'] } } });
  await manager.tick();
  assert.strictEqual(pushes.length, 0, 'battery mode is off');
  manager.saveSettings({ battery: { mode: 'notify', minSaveEur: 5 } });
  await manager.tick();
  assert.strictEqual(pushes.length, 0, 'saving below the limit');
  manager.saveSettings({ battery: { minSaveEur: 0.1 } });
  await manager.tick();
  at.ms += 60000;
  await manager.tick();
  await new Manager(f.deps).tick();
  assert.strictEqual(pushes.length, 1);
  assert.ok(pushes[0].url.endsWith('/fake-topic') && /kWh/.test(pushes[0].body) && !pushes[0].body.includes(dryer) && !/\{/.test(pushes[0].body), pushes[0].body);

  // cheap window: announced in the quarter hour before 13:00, quiet time drops it for good
  pushes.length = 0;
  manager.saveSettings({ notify: { events: { cheap: ['ntfy'] }, quiet: { ntfy: { from: '12:00', to: '12:55' } } } });
  at.ms = Date.UTC(2026, 11, 4, 11, 20); // 12:20
  await manager.tick();
  assert.strictEqual(pushes.length, 0, 'nothing starts yet');
  at.ms = Date.UTC(2026, 11, 4, 11, 50); // 12:50
  await manager.tick();
  at.ms = Date.UTC(2026, 11, 4, 11, 56);
  await manager.tick();
  assert.strictEqual(pushes.length, 0, 'quiet time: dropped, not caught up');
  at.ms = Date.UTC(2026, 11, 5, 11, 50); // next day, without quiet time
  manager.saveSettings({ notify: { quiet: {} } });
  await manager.tick();
  await manager.tick();
  assert.strictEqual(pushes.length, 1);

  // a user turned into a guest gets nothing (real Notify, no request at all)
  pushes.length = 0;
  manager.saveSettings({ notify: { events: { cheap: ['ben'] } } });
  db.prepare("UPDATE users SET role='guest' WHERE id=?").run(ben.id);
  at.ms = Date.UTC(2026, 11, 6, 11, 50);
  await manager.tick();
  assert.strictEqual(pushes.length, 0);

  // surplus: 10 minutes of export, consumer off, readings fresh; again at most every 2 h
  const sync = (grid, socket = 0) => {
    registry.sync('sigenergy', [{ deviceId: 'plant', channelIndex: 0, field: 'gridPower', capability: 'power', name: 'Grid', room: '', unit: 'W', value: grid }]);
    registry.sync('shelly', [{ deviceId: 'plug', channelIndex: 0, field: 'power', capability: 'power', name: 'Dryer', room: 'Keller', unit: 'W', value: socket }]);
  };
  manager.saveSettings({ consumers: [{ id: dryer, mode: 'notify', onKW: 1.5 }], notify: { events: { surplus: ['ntfy'] } } });
  const step = async (min, grid, socket) => { at.ms += min * 60000; if (grid !== null) sync(grid, socket); await manager.tick(); };
  at.ms = Date.UTC(2026, 11, 7, 9, 0);
  await step(0, -2000);
  await step(5, -2100);
  assert.strictEqual(pushes.length, 0, 'not long enough');
  await step(5, -2000);
  assert.strictEqual(pushes.length, 1);
  assert.ok(pushes[0].body.includes('Keller / Dryer'));
  await step(60, -2100);
  await step(10, -2000);
  assert.strictEqual(pushes.length, 1, 'not again within 2 h');
  await step(60, null); // stale reading
  await step(11, null);
  assert.strictEqual(pushes.length, 1, 'stale: no message');
  await step(1, -2100, 900); // it already runs
  await step(11, -2000, 900);
  assert.strictEqual(pushes.length, 1);
  assert.strictEqual(manager.plan().suggestions.length, 1);

  // unusual use of the day before, once a day after 07:00
  pushes.length = 0;
  manager.saveSettings({ notify: { events: { unusual: ['ntfy'] } } });
  slots(db, `c:${dryer}`, (d, k) => (k >= 40 && k < 44 ? (d === 1 ? 1500 : 250) : 0)); // 6 kWh instead of 1
  at.ms = Date.UTC(2026, 11, 4, 4, 0); // 05:00
  db.prepare("DELETE FROM settings WHERE key='manager.state'").run();
  await manager.tick();
  assert.strictEqual(pushes.length, 0);
  at.ms = Date.UTC(2026, 11, 4, 6, 30);
  await manager.tick();
  await new Manager(f.deps).tick();
  assert.strictEqual(pushes.length, 1);

  // the chosen switch shows up in "where used"
  registry.sync('shelly', [{ deviceId: 'plug', channelIndex: 0, field: 'on', capability: 'switch', name: 'Dryer', room: 'Keller', value: false }], { full: false });
  const sw = registry.idFor('shelly', 'plug', 0, 'on');
  manager.saveSettings({ consumers: [{ id: dryer, mode: 'off', switchEntityId: sw }] });
  const usage = createUsage({ ruleStore: { cachedList: () => [] }, panels: { list: () => [] }, climate: { zoneStore: { list: () => [] } }, notify, manager });
  assert.deepStrictEqual(usage.usedBy('entity', sw).map((u) => u.type), ['manager']);
  assert.strictEqual(usage.counts('entity')[sw], 1);

  // ---- static guard: only manager.js knows the arbiter (manager-control-test pins its single command), nothing else can reach a device
  const root = path.join(__dirname, '..');
  for (const file of [...fs.readdirSync(path.join(root, 'lib/manager')).map((n) => `lib/manager/${n}`), 'lib/web/admin-static/manager.mjs']) {
    assert.ok(!(file.endsWith('/manager.js') ? /\.send\(|systemRequest|innerHTML/i : /arbiter|\.command\(|\.send\(|systemRequest|innerHTML/i).test(fs.readFileSync(path.join(root, file), 'utf8')), `${file}: no device write path, no innerHTML`);
  }
  console.log('manager-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
