'use strict';
// Fixture of the manager tests: the dashboard plant plus six weeks of stored quarter hours (house, one measured socket), a time-of-use tariff,
// a battery of 10 kWh and a forecast stub without sun. The clock is movable (at.ms); the registry uses it for its state times.
const { fixture, filled, NOW } = require('./dashboards');
const { Notify } = require('../../lib/core/notify');
const { Users } = require('../../lib/core/users');
const { Manager } = require('../../lib/manager/manager');

const TOU = {
  buy: [{ id: 'b', name: 'Strom', from: '2026-01-01', to: null, kind: 'tou', zones: [{ id: 'n', name: 'Normal', ct: 30 }, { id: 'c', name: 'Cheap', ct: 20 }, { id: 'h', name: 'High', ct: 36 }], defaultZone: 'n',
    windows: [{ zone: 'c', days: [1, 2, 3, 4, 5, 6, 7], from: '13:00', to: '15:00' }, { zone: 'h', days: [1, 2, 3, 4, 5, 6, 7], from: '18:00', to: '22:00' }] }],
  feed: [{ id: 'f', name: 'Feed', from: '2026-01-01', to: null, kind: 'fixed', ct: 8 }],
};

// wh per quarter hour of a series over the 40 days before today; whOf(daysAgo, quarter) -> Wh
function slots(db, key, whOf) {
  db.prepare('INSERT OR IGNORE INTO energy_series (key, created_at) VALUES (?, 0)').run(key);
  const sid = db.prepare('SELECT id FROM energy_series WHERE key = ?').get(key).id;
  db.prepare('DELETE FROM energy_slot WHERE series_id = ?').run(sid);
  const midnight = Date.UTC(2026, 11, 3, 23, 0) / 1000; // 2026-12-04 00:00 Europe/Berlin
  const ins = db.prepare('INSERT INTO energy_slot (series_id, t, wh, q) VALUES (?, ?, ?, 0)');
  for (let d = 1; d <= 40; d += 1) for (let k = 0; k < 96; k += 1) { const wh = whOf(d, k); if (wh > 0) ins.run(sid, midnight - d * 86400 + k * 900, wh); }
}

async function managerFixture() {
  const at = { ms: NOW };
  const f = await filled(fixture({ now: () => at.ms }));
  f.registry.now = () => at.ms;
  f.costs.saveSettings({ consumers: [{ id: f.ids.dryer }], battery: { capacityKWh: 10 } });
  f.costs.saveTariffs(TOU);
  slots(f.db, 'flow:home', () => 250); // 1 kW around the clock
  slots(f.db, `c:${f.ids.dryer}`, (d, k) => (k >= 40 && k < 44 ? 250 : 0)); // 1 kWh from 10 to 11
  const pushes = [];
  const notify = new Notify({ db: f.db, now: () => at.ms, fetchImpl: async (url, o) => { pushes.push({ url, title: o.headers.Title, body: o.body }); return { ok: true }; } });
  const users = new Users({ db: f.db, bus: f.bus });
  const forecast = { status: () => ({ hasData: false }), daily: () => [], hourly: () => null, pvHours: (start, n) => new Array(n).fill(0) };
  const deps = { db: f.db, registry: f.registry, recorder: f.recorder, costs: f.costs, energy: f.energy, forecast, notify, now: () => at.ms };
  return { ...f, at, notify, users, pushes, forecast, deps, manager: new Manager(deps) };
}

module.exports = { TOU, slots, managerFixture };
