'use strict';

// Energy costs per consumer (P0): which measured devices to evaluate (settings `costs`), tariffs with validity (settings `tariffs`),
// 15-minute energy slots from the recorded rows (tables energy_slot / energy_day in config.db, so they survive raw retention and ride in every backup)
// and the money at the tariff of that moment. Read only: this module never touches a device.
// P1: model A per slot (house first: PV, battery, grid) gives the real cost with the solar share (valued at the lost feed-in price), the benefit of PV + battery and a balance check.
// P2: imported energy rows (import_slot) fill the gaps of a series (or win, when the import says so) and imported exchange prices feed tariffs of kind spot; both live in their own tables (lib/history/importStore.js).
// P4: the battery is a pool (flows.poolDay): a discharge is valued at what went in (extra columns ct_pool / ct_pool_pv, state per day in energy_pool), and one comparison tariff (settings `tariffs.compare`) is priced on the same energy (ct_cmp / ct_cmp_pool).
// ponytail: model A (ct, ct_real, benefit) stays as it was, the pool values sit beside it; the standing charge (Grundpreis, tariff.baseFeeCt) is added at query time only (`base`, `gridFullEur`, `netFullEur`; `net` stays energy only), no re-scheduling of the battery for the comparison tariff. P3: the automatic exchange price call is lib/history/spot.js (opt-in, off by default).
// Euro values are for the app (admins and users, never guests) and the admin page; they never go into energy.payload(), the AI context or the mail reports.

const crypto = require('crypto');
const { getSetting, setSetting } = require('../core/db');
const { zonedMs } = require('../core/time');
const { localDate } = require('../core/astro');
const { addDays, weekdayOf, isHoliday } = require('../core/holidays');
const { canSee } = require('../panels/model');
const flows = require('./flows');
const tariff = require('./tariff');
const agg = require('./aggregate');
const { createImportStore } = require('./importStore');
const { createSpot } = require('./spot');

const { SLOT, Q } = flows;
const KEY = 'costs';
const TARIFFS = 'tariffs';
const COMPARE = 'tariffs.compare';
const MODEL_V = 4; // raise to recompute all stored days once (2 = pool and comparison columns, 3 = discharge split by origin, 4 = time shift against the day's average buy price)
const SOLAR_VALUES = ['feed', 'zero'];
// unweighted mean of the priced slots, null without any
const meanCt = (ct) => { const list = [...ct].filter((v) => !Number.isNaN(v)); return list.length ? list.reduce((a, v) => a + v, 0) / list.length : null; };
const STATE = 'costs.state';
const MAX_CONSUMERS = 40;
const SKIP_CONNECTORS = new Set(['reports', 'forecast', 'climate', 'derived']);
// the plant itself: it feeds the flows, it is not a consumer to pick
const PLANT_FIELDS = new Set(['pvPower', 'gridPower', 'homePower', 'homeExclCarPower', 'batteryPower']);
const PLANT_CONNECTORS = new Set(['sigenergy', 'sigencloud']);
const ENERGY_FIELDS = new Set(['energyCounter', 'energy', 'energyImport']);
const VISIBLE = ['household', 'admins']; // never everyone, never guests
// billing period of the cost page: month starts on `day`, the year is the calendar year (yearStartMonth is kept for old settings and backups, no effect); prepayEur = monthly instalment or null
const BILLING = { day: [1, 28], yearStartMonth: [1, 12], prepayEur: [0, 10000] };
const billingOk = (k, v) => (k === 'prepayEur' ? v === null || (typeof v === 'number' && Number.isFinite(v)) : Number.isInteger(v)) && (v === null || (v >= BILLING[k][0] && v <= BILLING[k][1]));
// stored values may come from a restored backup: anything out of range falls back to the default
const billingOf = (b) => Object.fromEntries(Object.entries({ day: 1, yearStartMonth: 1, prepayEur: null }).map(([k, d]) => [k, b && billingOk(k, b[k]) ? b[k] : d]));
// "car vs. petrol" card: consumption of the car and of the compared combustion car, price per litre (null = no comparison)
const CAR = { kwhPer100: [5, 60], lPer100: [2, 30], fuelEur: [0.5, 5] };
const FUELS = ['petrol', 'diesel'];
const carOk = (k, v) => (k === 'fuel' ? FUELS.includes(v) : (k === 'fuelEur' && v === null) || (typeof v === 'number' && v >= CAR[k][0] && v <= CAR[k][1]));
const carOf = (c) => Object.fromEntries(Object.entries({ kwhPer100: 18, lPer100: 7, fuelEur: null, fuel: 'petrol' }).map(([k, d]) => [k, c && carOk(k, c[k]) ? c[k] : d]));
const LATE_S = 2 * 3600;       // slots this far back are recomputed on every run (late rows, flush lag)
const SETTLE_S = 6 * 60;       // the newest slots wait for the recorder flush
const MAX_BACKFILL_S = 800 * 86400;
const PRICE_STEP = 900;

const handleOf = (id) => crypto.createHash('sha256').update(`cost:${id}`).digest('base64url').slice(0, 12);
const dayInt = (d) => d.year * 10000 + d.month * 100 + d.day;
const dayDate = (n) => ({ year: Math.floor(n / 10000), month: Math.floor(n / 100) % 100, day: n % 100 });
const dayStr = (n) => { const d = dayDate(n); return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`; };
const eur = (ct) => (typeof ct === 'number' ? ct / 100 : null);
const tick = () => new Promise((r) => setImmediate(r));

function createCosts({ db, recorder, registry, energy, getTimeZone = () => 'UTC', holidayRegion = () => '', location = () => null, log = () => {}, now = Date.now, fetchImpl = fetch, sleep }) {
  let started = false;
  let running = null;
  const timers = [];
  let version = 0;
  const memo = new Map(); // `${version}|${what}|${minute}` -> value
  let lastRebuildAt = 0;

  const settings = () => {
    const s = getSetting(db, KEY, {});
    return { consumers: Array.isArray(s.consumers) ? s.consumers.filter((c) => c && typeof c.id === 'string') : [], visibleTo: VISIBLE.includes(s.visibleTo) ? s.visibleTo : 'household', heatPumpInHome: s.heatPumpInHome !== false,
      battery: { efficiencyPct: (s.battery && s.battery.efficiencyPct) || 90, capacityKWh: (s.battery && s.battery.capacityKWh) || null }, solarValue: SOLAR_VALUES.includes(s.solarValue) ? s.solarValue : 'feed', billing: billingOf(s.billing), car: carOf(s.car) };
  };
  const tariffs = () => { const t = getSetting(db, TARIFFS, null); return t && Array.isArray(t.buy) && Array.isArray(t.feed) ? t : tariff.empty(); };
  const hasTariff = () => { const t = tariffs(); return t.buy.length + t.feed.length > 0; };
  const compareTariffs = () => { const t = getSetting(db, COMPARE, null); return t && Array.isArray(t.buy) && Array.isArray(t.feed) ? t : tariff.empty(); };
  const hasCompare = () => compareTariffs().buy.length > 0;
  const loadState = () => ({ done: {}, dirtyFrom: null, lastRunAt: null, lastRunMs: null, ...getSetting(db, STATE, {}) });
  const saveState = (s) => setSetting(db, STATE, s);
  const usable = () => recorder.state !== 'off' && recorder.state !== 'failed';
  const bump = () => { version += 1; memo.clear(); };
  const markDirty = (sec) => { const st = loadState(); st.dirtyFrom = st.dirtyFrom === null ? sec : Math.min(st.dirtyFrom, sec); saveState(st); bump(); kick(); };
  const imports = createImportStore({ db, now, getTimeZone: () => getTimeZone(), location, seriesId: (k) => seriesId(k), consumerIds: () => settings().consumers.map((c) => c.id), onChange: (sec, undo) => { if (undo) dropImported(undo.target, sec, undo.lastT); markDirty(sec); } });

  // undo of an energy import into a series without a source: drop its day rows (the recompute from sec restores what other imports still feed); a source or measured slots keep their history
  function dropImported(key, sec, lastT) {
    if (specs().some((x) => x.key === key && (x.counter || x.power))) return;
    const sid = db.prepare('SELECT id FROM energy_series WHERE key = ?').get(key);
    if (!sid || db.prepare('SELECT 1 AS x FROM energy_slot WHERE series_id = ? AND t >= ? AND t <= ?').get(sid.id, sec, lastT)) return;
    const tz = getTimeZone();
    db.prepare('DELETE FROM energy_day WHERE series_id = ? AND day BETWEEN ? AND ?').run(sid.id, dayInt(localDate(new Date(sec * 1000), tz)), dayInt(localDate(new Date(lastT * 1000), tz)));
  }

  // P3: the optional automatic exchange price (off by default; no call at all while off or without a tariff of kind spot)
  const spot = createSpot({ db, now, fetchImpl, sleep, getTimeZone: () => getTimeZone(), hasSpotTariff: () => { const t = tariffs(); return [...t.buy, ...t.feed].some((p) => p.kind === 'spot'); }, onChange: markDirty, log });

  // ---- candidates and selection

  const unitW = (e) => (e && e.unit === 'kW' ? 1000 : 1);
  const whPerUnit = (e) => (e && e.unit === 'Wh' ? 1 : 1000);

  // Measured devices grouped per channel. id = power entity (else the counter) is the public key of the consumer.
  function candidates() {
    const groups = new Map();
    const plant = [];
    for (const e of registry.list()) {
      if (e.present === false || SKIP_CONNECTORS.has(e.connector)) continue;
      const power = e.capability === 'power';
      if (!power && !(e.capability === 'energy' && ENERGY_FIELDS.has(e.field))) continue;
      if (PLANT_CONNECTORS.has(e.connector) && PLANT_FIELDS.has(e.field)) { plant.push({ id: e.id, name: e.alias || e.name, field: e.field }); continue; }
      const k = `${e.connector}|${e.deviceId}|${e.channelIndex}`;
      const g = groups.get(k) || { connector: e.connector, room: e.room && e.room !== 'No room' ? e.room : '', name: e.alias || e.name, powerId: null, energyId: null };
      if (power && !g.powerId) { g.powerId = e.id; g.name = e.alias || e.name; } else if (!power && !g.energyId) g.energyId = e.id;
      groups.set(k, g);
    }
    const chosen = new Set(settings().consumers.map((c) => c.id));
    const consumers = [...groups.values()].map((g) => {
      const id = g.powerId || g.energyId;
      const rec = (x) => (x ? recorder.get(x) : null);
      let accuracy = 'none';
      if (rec(g.energyId)) accuracy = 'counter';
      else if (rec(g.powerId)) accuracy = g.connector === 'sigencloud' ? 'cloud' : rec(g.powerId).mode === 'interval' && rec(g.powerId).intervalS <= 60 ? 'power' : 'powerChange';
      return { id, name: g.name, room: g.room, connector: g.connector, powerId: g.powerId, energyId: g.energyId, accuracy, selected: chosen.has(id) };
    });
    return { consumers, plant };
  }

  // body {consumers:[{id}], visibleTo, heatPumpInHome, battery:{efficiencyPct, capacityKWh}, solarValue, billing:{day, yearStartMonth, prepayEur}, car:{kwhPer100, lPer100, fuelEur, fuel}} -> clean settings, or throws
  function validateSettings(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('body must be an object');
    for (const k of Object.keys(body)) if (!['consumers', 'visibleTo', 'heatPumpInHome', 'battery', 'solarValue', 'billing', 'car'].includes(k)) throw new Error(`${k}: unknown key`);
    if (body.visibleTo !== undefined && !VISIBLE.includes(body.visibleTo)) throw new Error('visibleTo must be household or admins');
    if (body.heatPumpInHome !== undefined && typeof body.heatPumpInHome !== 'boolean') throw new Error('heatPumpInHome must be true or false');
    if (body.solarValue !== undefined && !SOLAR_VALUES.includes(body.solarValue)) throw new Error('solarValue must be feed or zero');
    const battery = { ...settings().battery };
    if (body.battery !== undefined) {
      const b = body.battery;
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('battery must be an object');
      for (const k of Object.keys(b)) if (!['efficiencyPct', 'capacityKWh'].includes(k)) throw new Error(`battery.${k}: unknown key`);
      const within = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi;
      if (b.efficiencyPct !== undefined) { if (!within(b.efficiencyPct, 50, 100)) throw new Error('battery.efficiencyPct must be a number from 50 to 100'); battery.efficiencyPct = b.efficiencyPct; }
      if (b.capacityKWh !== undefined) { if (b.capacityKWh !== null && !within(b.capacityKWh, 0.5, 1000)) throw new Error('battery.capacityKWh must be empty or a number from 0.5 to 1000'); battery.capacityKWh = b.capacityKWh; }
    }
    const billing = { ...settings().billing };
    if (body.billing !== undefined) {
      const b = body.billing;
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('billing must be an object');
      for (const [k, v] of Object.entries(b)) {
        if (!Object.hasOwn(BILLING, k)) throw new Error(`billing.${k}: unknown key`);
        if (!billingOk(k, v)) throw new Error(`billing.${k} must be ${k === 'prepayEur' ? 'empty or a number' : 'a whole number'} from ${BILLING[k][0]} to ${BILLING[k][1]}`);
        billing[k] = v;
      }
    }
    const car = { ...settings().car };
    if (body.car !== undefined) {
      const c = body.car;
      if (!c || typeof c !== 'object' || Array.isArray(c)) throw new Error('car must be an object');
      for (const [k, v] of Object.entries(c)) {
        if (k !== 'fuel' && !Object.hasOwn(CAR, k)) throw new Error(`car.${k}: unknown key`);
        if (!carOk(k, v)) throw new Error(`car.${k} must be ${k === 'fuel' ? FUELS.join(' or ') : `${k === 'fuelEur' ? 'empty or ' : ''}a number from ${CAR[k][0]} to ${CAR[k][1]}`}`);
        car[k] = v;
      }
    }
    const list = body.consumers === undefined ? settings().consumers : body.consumers;
    if (!Array.isArray(list) || list.length > MAX_CONSUMERS) throw new Error(`consumers must be a list of at most ${MAX_CONSUMERS}`);
    const known = new Map(candidates().consumers.map((c) => [c.id, c]));
    const seen = new Set();
    const out = list.map((c, i) => {
      if (!c || typeof c !== 'object' || Object.keys(c).some((k) => k !== 'id') || typeof c.id !== 'string') throw new Error(`consumers[${i}] must be {id}`);
      if (!known.has(c.id)) throw new Error(`consumers[${i}].id: not a measured device`);
      if (seen.has(c.id)) throw new Error(`consumers[${i}].id: duplicate`);
      seen.add(c.id);
      return { id: c.id };
    });
    return { consumers: out, visibleTo: body.visibleTo || settings().visibleTo, heatPumpInHome: body.heatPumpInHome === undefined ? settings().heatPumpInHome : body.heatPumpInHome, battery, solarValue: body.solarValue || settings().solarValue, billing, car };
  }

  // validates, starts the recording of what is not recorded yet (counter on-change, power every 60 s, long retention; no device write), then stores
  function saveSettings(body) {
    const next = validateSettings(body);
    const known = new Map(candidates().consumers.map((c) => [c.id, c]));
    for (const { id } of next.consumers) {
      const c = known.get(id);
      const src = c.energyId || c.powerId;
      if (src && !recorder.get(src)) recorder.save(c.energyId ? { entityId: src, mode: 'on-change', retention: 'long' } : { entityId: src, mode: 'interval', intervalS: 60, retention: 'long' });
    }
    // solarValue needs no recompute: both parts are stored
    const modelChanged = next.heatPumpInHome !== settings().heatPumpInHome || JSON.stringify(next.battery) !== JSON.stringify(settings().battery);
    setSetting(db, KEY, next);
    if (modelChanged) { // the home total or the pool of every past day changes: recompute the days from the oldest data
      const st = loadState();
      const sec = Math.floor(now() / 1000) - MAX_BACKFILL_S;
      st.dirtyFrom = st.dirtyFrom === null ? sec : Math.min(st.dirtyFrom, sec);
      saveState(st);
    }
    bump();
    kick();
    return settings();
  }

  // ---- tariffs

  // earliest start of a period that differs between two tariff sets, or null
  const changedFrom = (old, next) => {
    let from = null;
    // ponytail: period and zone names never reach energy_day (it stores zone ids), so a rename recomputes nothing
    const sig = ({ name, zones, ...p }) => JSON.stringify({ ...p, zones: zones && zones.map(({ name: n, ...z }) => z) });
    for (const side of ['buy', 'feed']) {
      const was = new Map(old[side].map((p) => [p.id, sig(p)]));
      const is = new Map(next[side].map((p) => [p.id, sig(p)]));
      const changed = [...old[side].filter((p) => is.get(p.id) !== was.get(p.id)), ...next[side].filter((p) => is.get(p.id) !== was.get(p.id))];
      for (const p of changed) if (from === null || p.from < from) from = p.from;
    }
    return from;
  };
  const markFromDate = (str) => {
    if (str === null) return;
    const [y, m, d] = str.split('-').map(Number);
    const st = loadState();
    const sec = Math.round(zonedMs({ year: y, month: m, day: d }, 0, getTimeZone()) / 1000);
    st.dirtyFrom = st.dirtyFrom === null ? sec : Math.min(st.dirtyFrom, sec);
    saveState(st);
  };
  const storeTariffs = (key, old, body) => {
    const next = tariff.validateTariffs(body);
    setSetting(db, key, next);
    markFromDate(changedFrom(old, next));
    bump();
    kick();
  };
  function saveTariffs(body) { storeTariffs(TARIFFS, tariffs(), body); return tariffs(); }
  function saveCompare(body) { storeTariffs(COMPARE, compareTariffs(), body); return compareTariffs(); }

  // ---- series and slots

  const seriesId = (key) => {
    db.prepare('INSERT OR IGNORE INTO energy_series (key, created_at) VALUES (?, ?)').run(key, now());
    return db.prepare('SELECT id FROM energy_series WHERE key = ?').get(key).id;
  };

  // what to read for each series; sources fall back counter -> power
  function specs() {
    const s = energy.settings();
    const out = [
      { key: 'flow:pv', counter: s.pvEnergy, power: s.pvPower, f: (w) => Math.max(0, w), side: null },
      { key: 'flow:import', counter: s.gridImportEnergy, power: s.gridPower, f: (w) => Math.max(0, w), side: 'buy' },
      { key: 'flow:export', counter: s.gridExportEnergy, power: s.gridPower, f: (w) => Math.max(0, -w), side: 'feed' },
      { key: 'flow:home', counter: s.homeEnergy, power: s.homePower, f: (w) => Math.max(0, w), side: 'buy' },
      // battery: + = charging (energy.js); the sign is split per sample like the grid
      { key: 'flow:charge', counter: null, power: s.batteryPower, f: (w) => Math.max(0, w), side: null },
      { key: 'flow:discharge', counter: null, power: s.batteryPower, f: (w) => Math.max(0, -w), side: null },
    ];
    // a heat pump that is NOT part of the home power is added to the home (owner switch, default: included, so nothing is counted twice)
    if (!settings().heatPumpInHome && s.heatPumpPower) out.push({ key: 'flow:heatpump', counter: null, power: s.heatPumpPower, f: (w) => Math.max(0, w), side: 'buy' });
    // the car is already part of the home power (Sigenergy Modbus homePower, cloud loadPower + acPower): never added to the home, feeds no total
    if (s.carPower) out.push({ key: 'flow:car', counter: null, power: s.carPower, f: (w) => Math.max(0, w), side: 'buy' });
    const cands = new Map(candidates().consumers.map((c) => [c.id, c]));
    for (const { id } of settings().consumers) {
      const c = cands.get(id);
      if (c) out.push({ key: `c:${id}`, counter: c.energyId, power: c.powerId, f: (w) => Math.max(0, w), side: 'buy', id });
    }
    return out.filter((x) => (x.counter && registry.get(x.counter)) || (x.power && registry.get(x.power)));
  }

  const holdOf = (id) => { const r = recorder.get(id); return r && r.mode === 'interval' ? Math.max(180, 3 * r.intervalS) : 960; };

  // slots [from, to) of one source (counter or power); raw rows first, hour rows where the raw rows are gone
  function readSource(id, kind, spec, from, to) {
    const e = registry.get(id);
    const nowSec = Math.floor(now() / 1000);
    let main;
    if (kind === 'counter') {
      const rows = recorder.range(id, from - 6 * 3600, to + 3600, 'raw').map((r) => ({ t: r.t, v: r.av })).filter((r) => Number.isFinite(r.v));
      main = flows.counterSlots(rows, from, to, { scale: whPerUnit(e) });
    } else {
      const rows = recorder.range(id, from - 960, to, 'raw').map((r) => ({ t: r.t, w: r.av * unitW(e) })).filter((r) => Number.isFinite(r.w));
      main = flows.powerSlots(rows, from, to, { holdS: holdOf(id), f: spec.f });
    }
    const missing = (() => { for (let i = 0; i < main.n; i += 1) if (!main.has[i] && from + i * SLOT < nowSec) return true; return false; })();
    if (missing) {
      const { rows, baseline } = agg.split(recorder.range(id, from - 3600, to, 'hour'), from, 3600);
      const rec = recorder.get(id);
      flows.fillGaps(main, flows.hourSlots(rows, from, to, kind === 'counter' ? { kind, scale: whPerUnit(e), baseline } : { kind, f: spec.f, intervalS: rec && rec.mode === 'interval' ? rec.intervalS : null }));
    }
    return main;
  }

  function slotsFor(spec, from, to) {
    let res = null;
    if (spec.counter && registry.get(spec.counter) && recorder.get(spec.counter)) res = readSource(spec.counter, 'counter', spec, from, to);
    if ((!res || !res.has.some(Boolean)) && spec.power && registry.get(spec.power) && recorder.get(spec.power)) res = readSource(spec.power, 'power', spec, from, to);
    return res;
  }

  function writeSlots(sid, from, to, res) {
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM energy_slot WHERE series_id = ? AND t >= ? AND t < ?').run(sid, from, to);
      const ins = db.prepare('INSERT INTO energy_slot (series_id, t, wh, q) VALUES (?, ?, ?, ?)');
      for (let i = 0; i < res.n; i += 1) if (res.has[i] && (res.wh[i] > 1e-9 || res.q[i])) ins.run(sid, from + i * SLOT, res.wh[i], res.q[i]);
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* nothing open */ }
      throw err;
    }
  }

  const earliest = (spec) => {
    let first = null;
    const list = typeof recorder.series === 'function' ? recorder.series() : [];
    for (const id of [spec.counter, spec.power]) {
      const s = id && list.find((x) => x.entityId === id);
      if (s && s.firstSeen !== null && (first === null || s.firstSeen < first)) first = s.firstSeen;
    }
    return first === null ? null : Math.floor(first / 1000);
  };

  // ---- days

  // rows of two series of one day summed per slot (heat pump added to the home)
  const mergeRows = (a, b) => {
    const m = new Map(a.map((r) => [r.t, { ...r }]));
    for (const r of b) { const o = m.get(r.t); if (o) { o.wh += r.wh; o.q |= r.q; } else m.set(r.t, { ...r }); }
    return [...m.values()].sort((x, y) => x.t - y.t);
  };

  // Model A for one day: per slot the split of the home (PV / battery / grid). Needs the PV series and at least one of grid / home.
  // -> { g: share from the grid per slot, h: home, pvToBat, D: discharge (Wh per slot), rows: {key: Float64Array wh per slot}, q, balance } or null
  function modelDay(data, len, t0) {
    if (!data.has('flow:pv') || !['flow:import', 'flow:export', 'flow:home'].some((k) => data.has(k))) return null;
    const arr = (key) => { const a = new Float64Array(len); const d = data.get(key); if (d) for (const r of d.rows) a[Math.min(len - 1, Math.floor((r.t - t0) / SLOT))] += r.wh; return a; };
    const A = { P: arr('flow:pv'), I: arr('flow:import'), X: arr('flow:export'), C: arr('flow:charge'), D: arr('flow:discharge'), H: arr('flow:home') };
    const measured = data.has('flow:home');
    let q = 0; let any = false;
    for (const k of ['flow:pv', 'flow:import', 'flow:export', 'flow:home']) { const d = data.get(k); if (d && d.rows.length) { any = true; for (const r of d.rows) q |= r.q & (Q.GAP | Q.APPROX | Q.RESET); } }
    if (!any) return null;
    const out = { g: new Float64Array(len).fill(1), h: new Float64Array(len), pvToBat: new Float64Array(len), D: A.D, rows: { 'flow:pvToHome': new Float64Array(len), 'flow:batToHome': new Float64Array(len), 'flow:gridToBat': new Float64Array(len), 'flow:gridToHome': new Float64Array(len) }, q, balance: false };
    let bad = 0; let all = 0;
    for (let k = 0; k < len; k += 1) {
      const m = flows.modelA({ P: A.P[k], I: A.I[k], X: A.X[k], C: A.C[k], D: A.D[k], H: measured ? A.H[k] : undefined });
      out.g[k] = m.g;
      out.h[k] = m.H; out.pvToBat[k] = m.pvToBat;
      out.rows['flow:pvToHome'][k] = m.pvToHome; out.rows['flow:batToHome'][k] = m.batToHome; out.rows['flow:gridToBat'][k] = m.gridToBat; out.rows['flow:gridToHome'][k] = m.gridToHome;
      const w = Math.max(A.P[k], m.H);
      all += w;
      if (flows.unbalanced(m, A.P[k])) bad += w;
    }
    // the day is flagged when the slots that do not add up carry more than a tenth of the energy
    if (all > 0 && bad > 0.1 * all) { out.balance = true; out.q |= Q.BALANCE; }
    return out;
  }

  // dayPrices dependencies: holidays, and the exchange prices of the day (applied imports), read only when a spot tariff asks
  function priceDeps(date, tz) {
    let spotMap = null;
    return {
      holiday: (d) => isHoliday(d, holidayRegion()),
      spot: (t) => {
        if (!spotMap) spotMap = imports.priceMap(Math.round(zonedMs(date, 0, tz) / 1000), Math.round(zonedMs(addDays(date.year, date.month, date.day, 1), 0, tz) / 1000));
        return spotMap.has(t) ? spotMap.get(t) : null;
      },
    };
  }

  // series that only exist through an applied import (no source in the energy settings): they still get their day rows
  const sideOf = (key) => (key === 'flow:export' ? 'feed' : key === 'flow:import' || key === 'flow:home' || key === 'flow:car' || key.startsWith('c:') ? 'buy' : null);
  function withImports(active, info) {
    const have = new Set(active.map((x) => x.key));
    return active.concat(info.keys.filter((k) => !have.has(k)).map((key) => ({ key, counter: null, power: null, side: sideOf(key) })));
  }
  // measured slots of a day plus applied import rows: an import fills slots without a stored measurement, or wins where it was applied with mode prefer
  function mergeImport(sid, rows, info, t0, t1) {
    if (!info.map.size) return rows;
    const extra = imports.slots(sid, t0, t1);
    if (!extra.length) return rows;
    const by = new Map(rows.map((r) => [r.t, r]));
    // ponytail: a day value in fill mode only tops up the measured day to its total: its slots without a measurement share what is missing (factor 0..1; no measured slot = 1).
    // Zero slots are not stored, so a sparse series (the car) counts almost twice; the window is the household-tz day.
    let measured = 0;
    for (const r of rows) measured += r.wh;
    const top = new Map();
    for (const x of extra) {
      const i = info.map.get(x.import_id);
      if (!i || !i.day || i.prefer) continue;
      const s = top.get(x.import_id) || top.set(x.import_id, [0, 0]).get(x.import_id);
      s[0] += x.v;
      if (!by.has(x.t)) s[1] += x.v;
    }
    for (const x of extra) {
      const i = info.map.get(x.import_id);
      if (!i || (by.has(x.t) && !i.prefer)) continue;
      const s = top.get(x.import_id);
      const v = s ? x.v * (s[1] > 0 ? Math.max(0, s[0] - measured) / s[1] : 0) : x.v;
      if (!(v > 1e-9)) continue;
      by.set(x.t, { t: x.t, wh: v, q: Q.IMPORTED | (i.approx ? Q.APPROX : 0) });
    }
    return [...by.values()].sort((a, b) => a.t - b.t);
  }

  function computeDay(date, active, info = imports.energyInfo()) {
    const tz = getTimeZone();
    const deps = priceDeps(date, tz);
    const t = tariffs();
    const prices = { buy: tariff.dayPrices(t, 'buy', date, tz, deps), feed: tariff.dayPrices(t, 'feed', date, tz, deps) };
    const avgBuy = meanCt(prices.buy.ct); // whole local day
    const t0 = prices.buy.t0;
    const t1 = t0 + prices.buy.n * SLOT;
    const len = prices.buy.n;
    const n = dayInt(date);
    const sel = db.prepare('SELECT t, wh, q FROM energy_slot WHERE series_id = ? AND t >= ? AND t < ?');
    const up = db.prepare(`INSERT INTO energy_day (series_id, day, wh, ct, ct_real, z, q, ct_pool, ct_pool_pv, ct_cmp, ct_cmp_pool, ct_bat_sun, ct_bat_grid, ct_shift) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(series_id, day) DO UPDATE SET wh = excluded.wh, ct = excluded.ct, ct_real = excluded.ct_real, z = excluded.z, q = excluded.q, ct_pool = excluded.ct_pool, ct_pool_pv = excluded.ct_pool_pv, ct_cmp = excluded.ct_cmp, ct_cmp_pool = excluded.ct_cmp_pool, ct_bat_sun = excluded.ct_bat_sun, ct_bat_grid = excluded.ct_bat_grid, ct_shift = excluded.ct_shift`);
    const write = (sid, r, ctReal, q) => up.run(sid, n, r.wh, r.ct, ctReal, r.z, q, r.ctPool, r.ctPoolPv, r.ctCmp, r.ctCmpPool, r.ctBatSun, r.ctBatGrid, r.ctShift);
    const del = db.prepare('DELETE FROM energy_day WHERE series_id = ? AND day = ?');
    const data = new Map();
    for (const spec of active) { const sid = seriesId(spec.key); data.set(spec.key, { sid, rows: mergeImport(sid, sel.all(sid, t0, t1), info, t0, t1) }); }
    const hp = data.get('flow:heatpump');
    const hm = data.get('flow:home');
    if (hp && hm && hp.rows.length) hm.rows = mergeRows(hm.rows, hp.rows);
    const A = modelDay(data, len, t0);
    // comparison tariff on the same slots; without own feed-in periods the current feed-in applies
    const C = compareTariffs();
    const cmp = C.buy.length ? { buy: tariff.dayPrices(C, 'buy', date, tz, deps), feed: C.feed.length ? tariff.dayPrices(C, 'feed', date, tz, deps) : prices.feed } : null;
    // the pool starts with the state at the end of the day before (empty without one); a new comparison starts from the current basis
    const sets = (cmp ? [prices, cmp] : [prices]).map((p) => ({ buy: p.buy.ct, feed: p.feed.ct }));
    const prev = db.prepare('SELECT * FROM energy_pool WHERE day = ?').get(dayInt(addDays(date.year, date.month, date.day, -1)));
    const start = prev ? { pv: prev.pv, grid: prev.grid, unk: prev.unk, ct: [prev.ct, prev.ct_cmp ?? prev.ct], pvCt: [prev.pv_ct, prev.pv_ct_cmp ?? prev.pv_ct] } : flows.poolEmpty(sets.length);
    const settingsNow = settings();
    const pool = A ? flows.poolDay(start, { pvToBat: A.pvToBat, gridToBat: A.rows['flow:gridToBat'], D: A.D }, sets, { eff: settingsNow.battery.efficiencyPct / 100, capWh: settingsNow.battery.capacityKWh ? settingsNow.battery.capacityKWh * 1000 : null }) : null;
    const st = pool ? pool.state : start;
    db.prepare('INSERT OR REPLACE INTO energy_pool (day, pv, grid, unk, ct, pv_ct, ct_cmp, pv_ct_cmp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(n, st.pv, st.grid, st.unk, st.ct[0], st.pvCt[0], cmp ? st.ct[1] : null, cmp ? st.pvCt[1] : null);
    // where the energy of a slot came from: [grid, battery, solar]
    const ofHome = A ? (k) => (A.h[k] > 0 ? [A.g[k], A.rows['flow:batToHome'][k] / A.h[k], A.rows['flow:pvToHome'][k] / A.h[k]] : [1, 0, 0]) : null;
    const shares = { 'flow:pvToHome': () => [0, 0, 1], 'flow:batToHome': () => [0, 1, 0], 'flow:gridToHome': () => [1, 0, 0] };
    // one day row from per-slot Wh: price side, optional model-A real cost, pool values (share) and comparison tariff
    const fold1 = (rows, side, real, share) => {
      const price = side ? prices[side] : null;
      const other = side && cmp ? cmp[side] : null;
      let wh = 0; let ct = 0; let priced = false; let q = 0; let ctReal = 0; const z = {};
      let ctPool = 0; let ctPoolPv = 0; let ctCmp = 0; let ctCmpPool = 0; let cmpPriced = false;
      let ctBatSun = 0; let ctBatGrid = 0; // the battery part at the buy price of the slot, by origin
      let ctShift = 0; // time shift; only flow:gridToHome is read: flow:import includes grid charging and must never be added to the battery part
      for (const r of rows) {
        wh += r.wh; q |= r.q;
        if (!price) continue;
        const k = Math.min(price.n - 1, Math.floor((r.t - t0) / PRICE_STEP));
        const kWhs = r.wh / 1000;
        const sh = share ? share(k) : null;
        // comparison first, so that a missing current price changes nothing about it and it changes nothing about the current values
        if (other) {
          const pc = other.ct[k];
          if (Number.isNaN(pc)) { if (r.wh > 0) q |= Q.CMP_NO_TARIFF; } else {
            cmpPriced = true;
            if (other.est[k]) q |= Q.CMP_EST;
            ctCmp += kWhs * pc;
            if (sh) ctCmpPool += kWhs * (sh[0] * pc + sh[1] * pool.mix[1][k]);
          }
        }
        const p = price.ct[k];
        if (Number.isNaN(p)) { if (r.wh > 0) q |= Q.NO_TARIFF; continue; }
        priced = true;
        if (price.est[k]) q |= Q.PRICE_EST;
        const c = kWhs * p;
        ct += c;
        if (side === 'buy') ctShift += kWhs * (avgBuy - p);
        const pf = prices.feed.ct[k];
        const pf0 = Number.isNaN(pf) ? 0 : pf;
        if (real) ctReal += kWhs * (A.g[k] * p + (1 - A.g[k]) * pf0);
        if (sh) {
          ctPool += kWhs * (sh[0] * p + sh[1] * pool.mix[0][k]);
          ctPoolPv += kWhs * (sh[2] * pf0 + sh[1] * pool.mixPv[0][k]);
          if (sh[1] > 0 && pool.est[k]) q |= Q.POOL_EST;
          ctBatSun += kWhs * sh[1] * pool.share.pv[k] * p;
          ctBatGrid += kWhs * sh[1] * pool.share.grid[k] * p;
        }
        const zone = price.zone[k];
        if (zone) { z[zone] = z[zone] || [0, 0]; z[zone][0] += r.wh; z[zone][1] += c; }
      }
      return { wh, ct: priced ? ct : null, ctReal: priced && real ? ctReal : null, z: Object.keys(z).length ? JSON.stringify(z) : null, q,
        ctPool: priced && share ? ctPool : null, ctPoolPv: priced && share ? ctPoolPv : null, ctCmp: cmpPriced ? ctCmp : null, ctCmpPool: cmpPriced && share ? ctCmpPool : null,
        ctBatSun: priced && share ? ctBatSun : null, ctBatGrid: priced && share ? ctBatGrid : null,
        ctShift: priced && side === 'buy' ? ctShift : null };
    };
    for (const spec of active) {
      const { sid, rows } = data.get(spec.key);
      if (!rows.length) { del.run(sid, n); continue; }
      const real = Boolean(A) && (spec.key.startsWith('c:') || spec.key === 'flow:home' || spec.key === 'flow:car');
      const r = fold1(rows, spec.side, real, real ? ofHome : null);
      write(sid, r, r.ctReal, r.q | (real ? A.q & Q.BALANCE : 0));
    }
    for (const key of Object.keys(A ? A.rows : { 'flow:pvToHome': 1, 'flow:batToHome': 1, 'flow:gridToBat': 1, 'flow:gridToHome': 1 })) {
      const sid = seriesId(key);
      const rows = A ? Array.from(A.rows[key], (wh, k) => ({ t: t0 + k * SLOT, wh, q: 0 })).filter((r) => r.wh > 1e-9) : [];
      if (!rows.length) { del.run(sid, n); continue; }
      const r = fold1(rows, 'buy', false, shares[key] || null);
      write(sid, r, null, r.q | A.q);
    }
    // solar / battery part of the car charging (kWh only), by the shares of the home in each slot
    const carRows = (A && data.has('flow:car') && data.get('flow:car').rows) || [];
    for (const [key, i] of [['flow:carPv', 2], ['flow:carBat', 1]]) {
      const sid = seriesId(key);
      const rows = carRows.map((r) => ({ ...r, wh: r.wh * ofHome(Math.min(len - 1, Math.floor((r.t - t0) / SLOT)))[i] })).filter((r) => r.wh > 1e-9);
      if (!rows.length) { del.run(sid, n); continue; }
      const r = fold1(rows, null, false, null);
      write(sid, r, null, r.q | A.q);
    }
  }

  // ---- the job

  // one run at a time: callers during a run get the running promise
  function run() {
    if (!running) running = runOnce().finally(() => { running = null; });
    return running;
  }

  async function runOnce() {
    if (!usable()) return { ok: false, reason: 'recorder' };
    const st = loadState();
    const nowSec = Math.floor(now() / 1000);
    const to = Math.floor((nowSec - SETTLE_S) / SLOT) * SLOT;
    imports.purgeStale();
    const active = specs();
    const info = imports.energyInfo();
    const days = withImports(active, info);
    let dirty = st.dirtyFrom;
    if (st.modelV !== MODEL_V) { dirty = dirty === null ? nowSec - MAX_BACKFILL_S : Math.min(dirty, nowSec - MAX_BACKFILL_S); st.modelV = MODEL_V; } // days stored by an older model get the new values
    let work = 0;
    let t0 = Date.now();
    const pause = async () => { work += 1; if (work % 10 === 0 || Date.now() - t0 > 30) { await tick(); t0 = Date.now(); } };
    for (const spec of active) {
      let from = st.done[spec.key];
      if (from === undefined) {
        const first = earliest(spec);
        from = first === null ? to - 7 * 86400 : Math.max(first, nowSec - MAX_BACKFILL_S);
      } else from -= LATE_S;
      from = Math.floor(from / SLOT) * SLOT;
      if (from >= to) continue;
      const sid = seriesId(spec.key);
      for (let c = from; c < to; c += 86400) {
        const ce = Math.min(to, c + 86400);
        const res = slotsFor(spec, c, ce);
        if (res) writeSlots(sid, c, ce, res);
        await pause();
      }
      st.done[spec.key] = to;
      dirty = dirty === null ? from : Math.min(dirty, from);
    }
    if (dirty !== null) {
      const tz = getTimeZone();
      const today = localDate(new Date(now()), tz);
      let d = localDate(new Date(dirty * 1000), tz);
      for (let guard = 0; dayInt(d) <= dayInt(today) && guard < 4000; guard += 1) {
        computeDay(d, days, info);
        d = addDays(d.year, d.month, d.day, 1);
        await pause();
      }
    }
    st.dirtyFrom = null;
    st.lastRunAt = now();
    saveState(st);
    bump();
    return { ok: true };
  }

  function kick() {
    if (!started) return;
    const t = setTimeout(() => { run().catch((err) => log(`costs: run failed: ${err.message}`, 'warn', { code: 'costs.failed' })); }, 50);
    t.unref();
  }

  // forget everything from `from` (YYYY-MM-DD) on and recompute (after a source change in the energy settings). Rebuilt older slots may be rougher (raw rows may be gone).
  function rebuild(from) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(from))) throw Object.assign(new Error('from must be a date YYYY-MM-DD'), { status: 400 });
    if (running) throw Object.assign(new Error('a run is active'), { status: 409 });
    if (now() - lastRebuildAt < 60000) throw Object.assign(new Error('at most one rebuild per minute'), { status: 429 });
    lastRebuildAt = now();
    const [y, m, d] = from.split('-').map(Number);
    const sec = Math.round(zonedMs({ year: y, month: m, day: d }, 0, getTimeZone()) / 1000);
    const st = loadState();
    for (const k of Object.keys(st.done)) st.done[k] = Math.min(st.done[k], sec);
    st.dirtyFrom = sec;
    saveState(st);
    kick();
  }

  // ---- queries (energy_day only)

  function rangeDays(range) {
    const tz = getTimeZone();
    const t = localDate(new Date(now()), tz);
    if (range === 'today') return [dayInt(t), dayInt(t)];
    if (range === 'month') return [dayInt({ ...t, day: 1 }), dayInt(t)];
    if (range === 'year') return [dayInt({ year: t.year, month: 1, day: 1 }), dayInt(t)];
    return null;
  }

  const add = (o, k, v) => { if (v !== null) o[k] = (o[k] || 0) + v; };
  // series key -> {wh, ct (null without any priced slot), ctReal (consumers and home, model A), q, z:{zone:[wh,ct]},
  //   ctPool, ctPoolPv, ctCmp, ctCmpPool, pc / pa (current / comparison cost of the days that have both, pool values where there are any), cmpMissing (days without)}, folded over [from, to] (day ints)
  // energy_day rows (joined with the series key) summed per series
  function foldRows(rows) {
    const out = new Map();
    for (const r of rows) {
      const o = out.get(r.key) || { wh: 0, ct: null, ctReal: null, q: 0, z: {}, ctPool: null, ctPoolPv: null, ctCmp: null, ctCmpPool: null, ctBatSun: null, ctBatGrid: null, ctShift: null, pc: null, pa: null, cmpMissing: 0 };
      o.wh += r.wh; o.q |= r.q;
      if (r.ct !== null) o.ct = (o.ct || 0) + r.ct;
      if (r.ct_real !== null) o.ctReal = (o.ctReal || 0) + r.ct_real;
      add(o, 'ctPool', r.ct_pool); add(o, 'ctPoolPv', r.ct_pool_pv); add(o, 'ctCmp', r.ct_cmp); add(o, 'ctCmpPool', r.ct_cmp_pool); add(o, 'ctBatSun', r.ct_bat_sun); add(o, 'ctBatGrid', r.ct_bat_grid); add(o, 'ctShift', r.ct_shift);
      const pooled = r.ct_pool !== null && r.ct_cmp_pool !== null;
      const cur = pooled ? r.ct_pool : r.ct;
      const alt = pooled ? r.ct_cmp_pool : r.ct_cmp;
      if (cur !== null && alt !== null) { add(o, 'pc', cur); add(o, 'pa', alt); } else o.cmpMissing += 1;
      if (r.z) for (const [zone, [w, c]] of Object.entries(JSON.parse(r.z))) { o.z[zone] = o.z[zone] || [0, 0]; o.z[zone][0] += w; o.z[zone][1] += c; }
      out.set(r.key, o);
    }
    return out;
  }
  const DAY_ROWS = 'SELECT s.key, d.day, d.wh, d.ct, d.ct_real, d.z, d.q, d.ct_pool, d.ct_pool_pv, d.ct_cmp, d.ct_cmp_pool, d.ct_bat_sun, d.ct_bat_grid, d.ct_shift FROM energy_day d JOIN energy_series s ON s.id = d.series_id WHERE d.day >= ? AND d.day <= ?';
  function fold(from, to) {
    const key = `${version}|fold|${from}|${to}|${Math.floor(now() / 60000)}`;
    if (memo.has(key)) return memo.get(key);
    const out = foldRows(db.prepare(DAY_ROWS).all(from, to));
    if (memo.size > 40) memo.clear();
    memo.set(key, out);
    return out;
  }

  const label = (id) => { const e = registry.get(id); return e ? { name: e.alias || e.name, room: e.room && e.room !== 'No room' ? e.room : '' } : { name: '', room: '' }; };
  const kWh = (wh) => Math.round(wh) / 1000;
  const partial = (q) => Boolean(q & (Q.GAP | Q.APPROX | Q.RESET | Q.NO_TARIFF | Q.PRICE_EST));

  // Benefit of PV + battery = R - K + E, split into direct (PV used in the house at the buy price), battery (discharge at the buy price minus grid charging) and feed-in.
  // R = home at the buy price, K = grid import cost, E = feed-in revenue. null without model-A rows or without a buy price. eur values in EUR.
  function benefit(f) {
    const present = ['flow:pvToHome', 'flow:batToHome', 'flow:gridToBat', 'flow:gridToHome'].map((k) => f.get(k)).filter(Boolean);
    if (!present.length || present.some((o) => o.ct === null)) return null;
    const ct = (k) => { const o = f.get(k); return o && o.ct !== null ? o.ct : 0; };
    const direct = ct('flow:pvToHome');
    const battery = ct('flow:batToHome') - ct('flow:gridToBat');
    const feed = ct('flow:export');
    const parts = direct + battery + feed;
    const home = f.get('flow:home');
    const imp = f.get('flow:import');
    const total = home && home.ct !== null && imp && imp.ct !== null ? home.ct - imp.ct + feed : parts; // identical while the balance holds
    let q = 0;
    for (const o of present) q |= o.q;
    return { eur: eur(total), direct: eur(direct), battery: eur(battery), feed: eur(feed), residual: eur(total - parts), balance: Boolean(q & Q.BALANCE), partial: partial(q) };
  }

  // ---- battery pool and comparison tariff (P4)

  const feedValued = () => settings().solarValue === 'feed';
  const poolEur = (o) => (o && o.ctPool !== null ? eur(o.ctPool + (feedValued() ? o.ctPoolPv || 0 : 0)) : null);
  const cmpPartial = (q) => Boolean(q & (Q.CMP_EST | Q.CMP_NO_TARIFF));

  // stored content of one energy_pool row: share by origin and the average value per stored kWh
  function poolView(r) {
    if (!r) return null;
    const tot = r.pv + r.grid + r.unk;
    const pct = (v) => (tot > 0 ? Math.round((v / tot) * 100) : 0);
    return { kWh: kWh(tot), pvPct: pct(r.pv), gridPct: pct(r.grid), unkPct: pct(r.unk), gridCt: tot > 0 ? r.ct / (tot / 1000) : null, pvValueCt: tot > 0 ? r.pv_ct / (tot / 1000) : null };
  }
  const poolRow = (where, day) => db.prepare(`SELECT * FROM energy_pool WHERE ${where} ORDER BY day DESC LIMIT 1`).get(...(day === undefined ? [] : [day]));

  // what the battery saved when a discharge is valued at what went into it; null without a priced discharge
  function benefitPool(f, from, to) {
    const o = f.get('flow:batToHome');
    if (!o || !(o.wh > 0) || o.ct === null || o.ctPool === null) return null;
    const pv = o.ctPoolPv || 0;
    const cost = o.ctPool + (feedValued() ? pv : 0);
    return { battery: eur(o.ct - cost), batteryPv: eur(pv), avgPoolCt: cost / (o.wh / 1000), avgBuyCt: o.ct / (o.wh / 1000), start: poolView(poolRow('day < ?', from)), end: poolView(poolRow('day <= ?', to)), partial: Boolean(o.q & Q.POOL_EST), balance: Boolean(o.q & Q.BALANCE) };
  }

  // household money per day (import minus feed-in) with the current and the comparison tariff, in cents
  function compareDays(from, to) {
    const key = `${version}|cmp|${from}|${to}|${Math.floor(now() / 60000)}`;
    if (memo.has(key)) return memo.get(key);
    const days = new Map();
    for (const r of db.prepare("SELECT s.key, d.day, d.ct, d.ct_cmp, d.q FROM energy_day d JOIN energy_series s ON s.id = d.series_id WHERE s.key IN ('flow:import', 'flow:export') AND d.day >= ? AND d.day <= ? ORDER BY d.day").all(from, to)) {
      const d = days.get(r.day) || {};
      d[r.key === 'flow:import' ? 'imp' : 'exp'] = r;
      days.set(r.day, d);
    }
    const out = [...days.entries()].map(([day, { imp, exp }]) => {
      const ok = Boolean(imp) && imp.ct !== null && imp.ct_cmp !== null;
      return { day, cur: ok ? imp.ct - ((exp && exp.ct) ?? 0) : null, alt: ok ? imp.ct_cmp - ((exp && exp.ct_cmp) ?? 0) : null, est: Boolean(((imp ? imp.q : 0) | (exp ? exp.q : 0)) & Q.CMP_EST) };
    });
    if (memo.size > 40) memo.clear();
    memo.set(key, out);
    return out;
  }

  const sumDays = (list) => {
    const ok = list.filter((d) => d.cur !== null);
    const cur = ok.length ? eur(ok.reduce((a, d) => a + d.cur, 0)) : null;
    const cmp = ok.length ? eur(ok.reduce((a, d) => a + d.alt, 0)) : null;
    return { cur, cmp, diff: ok.length ? cmp - cur : null, days: ok.length, estDays: ok.filter((d) => d.est).length, missingDays: list.length - ok.length };
  };

  // name of the comparison buy period that applies at the end of the range, else the last one
  const compareName = (to) => { const list = compareTariffs().buy; const p = tariff.periodFor(list, dayStr(to)) || list[list.length - 1]; return p ? p.name : ''; };

  const bucketKey = (day, group) => {
    if (group === 'week') {
      const d = dayDate(day);
      return dayStr(dayInt(addDays(d.year, d.month, d.day, -((weekdayOf(d.year, d.month, d.day) + 6) % 7)))); // the Monday
    }
    return dayStr(day).slice(0, group === 'month' ? 7 : group === 'year' ? 4 : 10);
  };

  // comparison of a range (day ints); consumers on the "paid" basis (solar 0, battery at its grid charge price). cmp - cur = diff: positive means the other tariff is dearer
  function compareReport(from, to, group = 'day', f = fold(from, to)) {
    const days = compareDays(from, to);
    const buckets = new Map();
    for (const d of days) { const k = bucketKey(d.day, group); buckets.set(k, [...(buckets.get(k) || []), d]); }
    const series = (o) => (o ? { kWh: kWh(o.wh), cur: eur(o.pc), cmp: eur(o.pa), diff: o.pc !== null ? eur(o.pa - o.pc) : null, partial: partial(o.q) || cmpPartial(o.q) || Boolean(o.q & Q.POOL_EST) || o.cmpMissing > 0 } : null);
    const C = compareTariffs();
    const gb = f.get('flow:gridToBat');
    const bh = f.get('flow:batToHome');
    return {
      name: compareName(to), spot: [...C.buy, ...C.feed].some((p) => p.kind === 'spot'), total: sumDays(days),
      buckets: [...buckets.entries()].map(([k, list]) => { const s = sumDays(list); return { key: k, cur: s.cur, cmp: s.cmp, diff: s.diff, est: s.estDays > 0, missing: s.missingDays > 0 }; }),
      consumers: settings().consumers.map((c) => ({ id: c.id, ...label(c.id), ...series(f.get(`c:${c.id}`)) })).filter((c) => c.kWh !== undefined),
      home: series(f.get('flow:home')),
      battery: { gridToBat: gb ? { kWh: kWh(gb.wh), cur: eur(gb.ct), cmp: eur(gb.ctCmp) } : null, batToHome: bh ? { kWh: kWh(bh.wh), poolCur: eur(bh.ctPool), poolCmp: eur(bh.ctCmpPool) } : null },
    };
  }

  // battery settings, the measured round trip and the content now
  function poolInfo() {
    const t = localDate(new Date(now()), getTimeZone());
    const since = dayInt(addDays(t.year, t.month, t.day, -365));
    const sum = (k) => db.prepare('SELECT SUM(d.wh) AS wh FROM energy_day d JOIN energy_series s ON s.id = d.series_id WHERE s.key = ? AND d.day >= ?').get(k, since).wh || 0;
    const charged = sum('flow:charge');
    const s = settings();
    return { battery: s.battery, solarValue: s.solarValue, measuredPct: charged > 1000 ? Math.round((sum('flow:discharge') / charged) * 100) : null, now: poolView(poolRow('1')) };
  }

  // ---- standing charge (Grundpreis): calendar days of the range up to today (today counts in full), independent of recorded data

  // -> { eur, days } or null when no day of the range has a base fee; ahead = also count the days after today (projection)
  function baseFee(from, to, set = tariffs(), ahead = false) {
    if (!set.buy.some((p) => p.base)) return null;
    const today = dayInt(localDate(new Date(now()), getTimeZone()));
    let ct = 0; let days = 0; let d = dayDate(from);
    for (let guard = 0; dayInt(d) <= (ahead ? to : Math.min(to, today)) && guard < 4000; guard += 1) {
      const v = tariff.baseFeeCt(set, d);
      if (!Number.isNaN(v)) { ct += v; days += 1; }
      d = addDays(d.year, d.month, d.day, 1);
    }
    return days ? { eur: eur(ct), days } : null;
  }

  // the fields that only exist with a base fee; imp / feed = the folds of flow:import / flow:export
  function fullCosts(from, to, imp, feed) {
    const base = baseFee(from, to);
    if (!base) return {};
    const work = imp ? eur(imp.ct) : null;
    const full = work === null ? null : work + base.eur;
    const perKwh = (v) => (v !== null && imp.wh > 0 ? (v * 100) / (imp.wh / 1000) : null);
    return { base, gridFullEur: full, netFullEur: full === null ? null : full - ((feed && eur(feed.ct)) || 0), avgCtWork: perKwh(work), avgCtFull: perKwh(full) };
  }

  // app overview. No entity ids: consumers carry a handle.
  function summary(range) {
    const days = rangeDays(range);
    if (!days || !hasTariff()) return days ? { configured: false, range } : null;
    const f = fold(days[0], days[1]);
    const st = loadState();
    const one = (k) => { const o = f.get(k); return o ? { kWh: kWh(o.wh), eur: eur(o.ct) } : null; };
    const grid = one('flow:import');
    const feed = one('flow:export');
    let q = 0;
    for (const k of ['flow:import', 'flow:export']) if (f.get(k)) q |= f.get(k).q;
    const list = settings().consumers.map((c) => ({ c, o: f.get(`c:${c.id}`) })).filter((x) => x.o);
    const rows = list.map(({ c, o }) => ({ handle: handleOf(c.id), ...label(c.id), kWh: kWh(o.wh), eur: eur(o.ct), realEur: eur(o.ctReal), avgCt: o.ct !== null && o.wh > 0 ? o.ct / (o.wh / 1000) : null, partial: partial(o.q) }))
      .sort((a, b) => (b.eur || 0) - (a.eur || 0) || b.kWh - a.kWh);
    const home = f.get('flow:home');
    const sumWh = list.reduce((a, x) => a + x.o.wh, 0);
    const sumCt = list.reduce((a, x) => a + (x.o.ct || 0), 0);
    const tail = rows.slice(5);
    // "Rest": what the home used beyond the listed consumers (when the home is measured) plus the consumers below the top five
    const homeRest = home && list.length && home.wh >= sumWh ? { kWh: kWh(home.wh - sumWh), eur: home.ct !== null ? eur(home.ct - sumCt) : null } : null;
    const rest = tail.length || homeRest ? {
      kWh: Math.round((tail.reduce((a, r) => a + r.kWh, 0) + (homeRest ? homeRest.kWh : 0)) * 1000) / 1000,
      eur: tail.some((r) => r.eur !== null) || (homeRest && homeRest.eur !== null) ? tail.reduce((a, r) => a + (r.eur || 0), 0) + (homeRest && homeRest.eur !== null ? homeRest.eur : 0) : null,
    } : null;
    const pooled = benefitPool(f, days[0], days[1]);
    const cmpSum = hasCompare() ? sumDays(compareDays(days[0], days[1])) : null;
    return {
      ...(pooled ? { battery: { eur: pooled.battery } } : {}),
      ...(cmpSum && cmpSum.days ? { compare: { name: compareName(days[1]), eur: cmpSum.cmp, base: cmpSum.cur, diff: cmpSum.diff, partial: cmpSum.estDays > 0 || cmpSum.missingDays > 0 } } : {}),
      configured: true, range, from: dayStr(days[0]), to: dayStr(days[1]), asOf: st.lastRunAt,
      grid, feed, net: grid && grid.eur !== null ? grid.eur - (feed && feed.eur !== null ? feed.eur : 0) : null, solar: benefit(f),
      consumers: rows.slice(0, 5), rest,
      ...fullCosts(days[0], days[1], f.get('flow:import'), f.get('flow:export')),
      partial: partial(q) || rows.some((r) => r.partial),
    };
  }

  // one consumer, month (per day) or year (per month). null = unknown handle / range
  function detail(handle, range) {
    if (range !== 'month' && range !== 'year') return null;
    const c = settings().consumers.find((x) => handleOf(x.id) === handle);
    if (!c) return null;
    const days = rangeDays(range);
    const sid = db.prepare('SELECT id FROM energy_series WHERE key = ?').get(`c:${c.id}`);
    const rows = sid ? db.prepare('SELECT day, wh, ct, ct_real, z, q, ct_pool, ct_pool_pv, ct_cmp, ct_cmp_pool FROM energy_day WHERE series_id = ? AND day >= ? AND day <= ? ORDER BY day').all(sid.id, days[0], days[1]) : [];
    const buckets = new Map();
    const zones = {};
    let q = 0; let wh = 0; let ct = null; let ctReal = null;
    const sums = { ctPool: null, ctPoolPv: null, pc: null, pa: null };
    for (const r of rows) {
      const k = range === 'month' ? dayStr(r.day) : dayStr(r.day).slice(0, 7);
      const b = buckets.get(k) || { label: k, kWh: 0, ct: null };
      b.kWh += r.wh / 1000;
      if (r.ct !== null) b.ct = (b.ct || 0) + r.ct;
      buckets.set(k, b);
      wh += r.wh; q |= r.q;
      if (r.ct !== null) ct = (ct || 0) + r.ct;
      if (r.ct_real !== null) ctReal = (ctReal || 0) + r.ct_real;
      add(sums, 'ctPool', r.ct_pool); add(sums, 'ctPoolPv', r.ct_pool_pv);
      const pooled = r.ct_pool !== null && r.ct_cmp_pool !== null;
      const cur = pooled ? r.ct_pool : r.ct;
      const alt = pooled ? r.ct_cmp_pool : r.ct_cmp;
      if (cur !== null && alt !== null) { add(sums, 'pc', cur); add(sums, 'pa', alt); }
      if (r.z) for (const [zone, v] of Object.entries(JSON.parse(r.z))) zones[zone] = (zones[zone] || 0) + v[0];
    }
    const zoneName = (id) => { const t = tariffs(); for (const p of t.buy) for (const z of p.zones || []) if (z.id === id) return z.name; return id; };
    const zsum = Object.values(zones).reduce((a, v) => a + v, 0);
    return {
      configured: true, range, ...label(c.id), from: dayStr(days[0]), to: dayStr(days[1]),
      items: [...buckets.values()].map((b) => ({ label: b.label, kWh: Math.round(b.kWh * 1000) / 1000, eur: eur(b.ct) })),
      total: { kWh: kWh(wh), eur: eur(ct), realEur: eur(ctReal), avgCt: ct !== null && wh > 0 ? ct / (wh / 1000) : null,
        poolEur: poolEur(sums), solarValue: settings().solarValue,
        ...(hasCompare() && sums.pa !== null ? { cmpEur: eur(sums.pa), cmpBaseEur: eur(sums.pc), compareName: compareName(days[1]) } : {}) },
      zones: zsum > 0 ? Object.entries(zones).map(([id, v]) => ({ name: zoneName(id), pct: Math.round((v / zsum) * 100) })) : [],
      partial: partial(q), ...(spot.settings().enabled ? { spot: true } : {}),
    };
  }

  const FLOW_KEYS = ['import', 'export', 'home', 'pv', 'charge', 'discharge', 'pvToHome', 'batToHome', 'gridToBat', 'gridToHome'];
  // one report row of a folded series (o may be undefined)
  const extra = (o) => ({ poolEur: poolEur(o), poolSolarEur: o ? eur(o.ctPoolPv) : null, cmpEur: o ? eur(o.ctCmp) : null, batSunEur: o ? eur(o.ctBatSun) : null, batGridEur: o ? eur(o.ctBatGrid) : null, poolGridEur: o ? eur(o.ctPool) : null, shiftEur: o ? eur(o.ctShift) : null, poolPartial: o ? partial(o.q) || Boolean(o.q & (Q.POOL_EST | Q.BALANCE)) : false, cmpPartial: o ? partial(o.q) || cmpPartial(o.q) : false });
  const flowRow = (key, o) => ({ ...extra(o), key, kWh: o ? kWh(o.wh) : 0, eur: o ? eur(o.ct) : null, realEur: o ? eur(o.ctReal) : null, avgCt: o && o.ct !== null && o.wh > 0 ? o.ct / (o.wh / 1000) : null, partial: o ? partial(o.q) : false, noTariff: o ? Boolean(o.q & Q.NO_TARIFF) : false, imported: o ? Boolean(o.q & Q.IMPORTED) : false, zones: o ? Object.entries(o.z).map(([zone, v]) => ({ zone, kWh: kWh(v[0]), eur: eur(v[1]), pct: o.wh > 0 ? Math.round((v[0] / o.wh) * 100) : 0 })) : [] });

  // admin table for any date range; ids are fine here (admin port)
  function report(fromStr, toStr, group) {
    const num = (s) => Number(String(s).replace(/-/g, ''));
    const from = num(fromStr);
    const to = num(toStr);
    const f = fold(from, to);
    const span = (Date.parse(toStr) - Date.parse(fromStr)) / 86400000 + 1;
    const by = group || (span <= 62 ? 'day' : span <= 731 ? 'month' : 'year');
    const flowRows = FLOW_KEYS.map((k) => flowRow(`flow:${k}`, f.get(`flow:${k}`)));
    const cons = settings().consumers.map((c) => ({ id: c.id, ...label(c.id), ...flowRow(`c:${c.id}`, f.get(`c:${c.id}`)) }));
    return { from: fromStr, to: toStr, hasTariff: hasTariff(), flows: flowRows, consumers: cons, benefit: benefit(f), solarValue: settings().solarValue, pool: benefitPool(f, from, to), compare: hasCompare() ? { ...compareReport(from, to, by, f), ...(baseFee(from, to, compareTariffs()) ? { base: baseFee(from, to, compareTariffs()) } : {}) } : null,
      ...fullCosts(from, to, f.get('flow:import'), f.get('flow:export')) };
  }

  // the grid import of one day row by price level NAME (zone ids differ between periods); '' = unpriced
  function levelsOf(r, buy) {
    if (r.ct === null) return { '': [r.wh, 0] };
    const p = tariff.periodFor(buy, dayStr(r.day));
    if (!r.z) return { [p ? p.name : '']: [r.wh, r.ct] };
    const out = new Map();
    const put = (k, wh, ct) => { const v = out.get(k) || [0, 0]; out.set(k, [v[0] + wh, v[1] + ct]); };
    let rest = r.wh;
    for (const [id, [wh, ct]] of Object.entries(JSON.parse(r.z))) {
      const zone = p && (p.zones || []).find((x) => x.id === id);
      put(zone ? zone.name : id, wh, ct);
      rest -= wh;
    }
    if (rest > 0.5) put('', rest, 0);
    return Object.fromEntries(out);
  }

  // standing charge of a whole period, days still to come included; and the first day of a range with grid import data (YYYY-MM-DD or null)
  const dayNum = (s) => Number(s.replace(/-/g, ''));
  const periodBase = (from, to) => baseFee(dayNum(from), dayNum(to), tariffs(), true);
  function firstImportDay(from, to) {
    const r = db.prepare("SELECT MIN(d.day) AS day FROM energy_day d JOIN energy_series s ON s.id = d.series_id WHERE s.key = 'flow:import' AND d.day >= ? AND d.day <= ?").get(dayNum(from), dayNum(to));
    return r.day === null ? null : dayStr(r.day);
  }

  // grid import / export days with energy but no price (ct IS NULL): {kWh, runs: [[from, to]]} of contiguous days; why 'ohne Tarif' shows up and from when
  function unpriced(fromStr, toStr) {
    const out = { import: { kWh: 0, runs: [] }, export: { kWh: 0, runs: [] } };
    const rows = db.prepare("SELECT s.key, d.day, d.wh FROM energy_day d JOIN energy_series s ON s.id = d.series_id WHERE s.key IN ('flow:import', 'flow:export') AND d.ct IS NULL AND d.wh > 0 AND d.day >= ? AND d.day <= ? ORDER BY d.day").all(dayNum(fromStr), dayNum(toStr));
    for (const r of rows) {
      const o = out[r.key.slice(5)];
      const day = dayStr(r.day);
      const last = o.runs[o.runs.length - 1];
      o.kWh += r.wh / 1000;
      if (last && Date.parse(day) - Date.parse(last[1]) === 86400000) last[1] = day; else o.runs.push([day, day]);
    }
    return out;
  }

  // home charging of the car in [fromStr, toStr]; null without a wallbox power in the energy settings and without an applied flow:car import
  function car(fromStr, toStr) {
    const id = energy.settings().carPower;
    const imported = imports.energyInfo().keys.includes('flow:car');
    if (!id && !imported) return null;
    const f = fold(dayNum(fromStr), dayNum(toStr));
    const o = f.get('flow:car');
    const wh = o ? o.wh : 0;
    const model = ['flow:pvToHome', 'flow:batToHome', 'flow:gridToHome'].some((k) => f.has(k));
    const pct = (k) => (model && wh > 0 ? Math.round((((f.get(k) || {}).wh || 0) / wh) * 100) : null);
    const pvPct = pct('flow:carPv');
    let first = id ? earliest({ power: id }) : null;
    if (imported) {
      const m = db.prepare("SELECT MIN(d.day) AS day FROM energy_day d JOIN energy_series s ON s.id = d.series_id WHERE s.key = 'flow:car'").get();
      if (m.day !== null) { const sec = Math.round(zonedMs(dayDate(m.day), 0, getTimeZone()) / 1000); first = first === null ? sec : Math.min(first, sec); }
    }
    // cost and compared kWh come from the same days: a day without a (complete) tariff is left out of both, a day without the solar split counts at the buy price
    let ct = null; let ctBuy = 0; let compared = 0; let unsplit = false;
    for (const r of db.prepare(DAY_ROWS).all(dayNum(fromStr), dayNum(toStr))) {
      if (r.key !== 'flow:car' || r.ct === null || r.q & Q.NO_TARIFF) continue;
      compared += r.wh; ctBuy += r.ct;
      if (r.ct_pool === null) unsplit = true;
      ct = (ct || 0) + (r.ct_pool === null ? r.ct : r.ct_pool + (feedValued() ? r.ct_pool_pv || 0 : 0));
    }
    return {
      configured: Boolean(id), recorded: Boolean(id && recorder.get(id)),
      since: first === null ? null : dayStr(dayInt(localDate(new Date(Math.max(first, Math.floor(now() / 1000) - MAX_BACKFILL_S) * 1000), getTimeZone()))),
      kWh: kWh(wh), comparedKWh: kWh(compared), eur: eur(ct), eurBuy: ct === null ? null : eur(ctBuy), // all compared kWh at the buy price (no solar split)
      pooled: Boolean(o) && o.ctPool !== null, solarValue: settings().solarValue,
      pvPct, batPct: pvPct === null ? null : Math.min(pct('flow:carBat'), 100 - pvPct), // rounding must not exceed 100
      partial: Boolean(o) && (partial(o.q) || Boolean(o.q & (Q.POOL_EST | Q.BALANCE)) || (unsplit && o.ctPool !== null)),
    };
  }

  // billing buckets: sorted, contiguous [fromStr, toStr] ranges (those that have started) -> [{from, to, base, flows: {import, export, ...}}]; import zones are price level names
  function billing(ranges) {
    const num = (s) => Number(s.replace(/-/g, ''));
    const today = dayInt(localDate(new Date(now()), getTimeZone()));
    const list = ranges.filter(([from]) => num(from) <= today);
    if (!list.length) return [];
    const buy = tariffs().buy;
    const rows = db.prepare(DAY_ROWS).all(num(list[0][0]), num(list[list.length - 1][1]));
    return list.map(([from, to]) => {
      const a = num(from);
      const b = num(to);
      const f = foldRows(rows.filter((r) => r.day >= a && r.day <= b).map((r) => (r.key === 'flow:import' ? { ...r, z: JSON.stringify(levelsOf(r, buy)) } : r)));
      return { from, to, base: baseFee(a, b), flows: Object.fromEntries(FLOW_KEYS.map((k) => [k, flowRow(`flow:${k}`, f.get(`flow:${k}`))])) };
    });
  }

  // Points for the admin detail chart of one series: one day = its 15-minute slots with the price of each slot, several days = one point per day with the average price.
  // key: flow:* or a chosen consumer c:<id>. -> { key, mode, points: [{t, kWh, ct}] } (ct = ct/kWh or null) | null for an unknown key
  function chartData(key, fromStr, toStr) {
    const consumer = /^c:(.+)$/.exec(key);
    if (!(consumer ? settings().consumers.some((c) => c.id === consumer[1]) : /^flow:(pv|import|export|home|charge|discharge|heatpump|pvToHome|batToHome|gridToBat|gridToHome)$/.test(key))) return null;
    const sid = db.prepare('SELECT id FROM energy_series WHERE key = ?').get(key);
    const tz = getTimeZone();
    const [y, m, d] = fromStr.split('-').map(Number);
    const side = key === 'flow:export' ? 'feed' : /^flow:(pv|charge|discharge)$/.test(key) ? null : 'buy';
    if (fromStr === toStr) {
      const date = { year: y, month: m, day: d };
      const price = side ? tariff.dayPrices(tariffs(), side, date, tz, priceDeps(date, tz)) : null;
      const t0 = Math.round(zonedMs(date, 0, tz) / 1000);
      const n = price ? price.n : Math.round((Math.round(zonedMs(addDays(y, m, d, 1), 0, tz) / 1000) - t0) / SLOT);
      const rows = sid ? db.prepare('SELECT t, wh FROM energy_slot WHERE series_id = ? AND t >= ? AND t < ?').all(sid.id, t0, t0 + n * SLOT) : [];
      const by = new Map(rows.map((r) => [r.t, r.wh]));
      return { key, name: consumer ? label(consumer[1]).name : '', mode: 'slots', points: rows.length ? Array.from({ length: n }, (_, k) => ({ t: t0 + k * SLOT, kWh: (by.get(t0 + k * SLOT) || 0) / 1000, ct: price && !Number.isNaN(price.ct[k]) ? price.ct[k] : null })) : [] };
    }
    const rows = sid ? db.prepare('SELECT day, wh, ct FROM energy_day WHERE series_id = ? AND day >= ? AND day <= ? ORDER BY day').all(sid.id, Number(fromStr.replace(/-/g, '')), Number(toStr.replace(/-/g, ''))) : [];
    return { key, name: consumer ? label(consumer[1]).name : '', mode: 'days', points: rows.map((r) => { const dd = dayDate(r.day); return { t: Math.round(zonedMs(dd, 0, tz) / 1000), kWh: r.wh / 1000, ct: r.ct !== null && r.wh > 0 ? r.ct / (r.wh / 1000) : null }; }) };
  }

  // mean buy price of one local day (YYYY-MM-DD) in ct/kWh, null without a tariff: the grid cost estimate of the dashboard outlook
  function buyCt(dateStr) {
    const [year, month, day] = dateStr.split('-').map(Number);
    const date = { year, month, day };
    const tz = getTimeZone();
    return meanCt(tariff.dayPrices(tariffs(), 'buy', date, tz, priceDeps(date, tz)).ct);
  }

  // ---- readers for the energy manager (stored slots and slot prices, no ids of devices)
  const slotRows = (key, fromSec, toSec) => db.prepare('SELECT e.t, e.wh FROM energy_slot e JOIN energy_series s ON s.id = e.series_id WHERE s.key = ? AND e.t >= ? AND e.t < ? ORDER BY e.t').all(key, fromSec, toSec);
  const firstSlot = (key) => db.prepare('SELECT MIN(e.t) AS t FROM energy_slot e JOIN energy_series s ON s.id = e.series_id WHERE s.key = ?').get(key).t;
  // price of every 15-minute slot of one local day, null without a tariff; est = exchange price missing, fallback used
  function slotPrices(dateStr) {
    const [year, month, day] = dateStr.split('-').map(Number);
    const date = { year, month, day };
    const tz = getTimeZone();
    const deps = priceDeps(date, tz);
    const buy = tariff.dayPrices(tariffs(), 'buy', date, tz, deps);
    const feed = tariff.dayPrices(tariffs(), 'feed', date, tz, deps);
    const num = (v) => (Number.isNaN(v) ? null : v);
    return { t0: buy.t0, n: buy.n, buy: Array.from(buy.ct, num), feed: Array.from(feed.ct, num), zone: buy.zone, est: Array.from(buy.est) };
  }

  function status() {
    const st = loadState();
    return { recorder: recorder.state, running: Boolean(running), lastRunAt: st.lastRunAt, dirtyFrom: st.dirtyFrom, hasTariff: hasTariff(), consumers: settings().consumers.length, heatPump: { configured: Boolean(energy.settings().heatPumpPower), inHome: settings().heatPumpInHome }, car: { configured: Boolean(energy.settings().carPower), recorded: Boolean(energy.settings().carPower && recorder.get(energy.settings().carPower)) } };
  }

  function start() {
    if (started) return;
    started = true;
    const first = setTimeout(() => { run().catch(() => {}); }, 60000);
    first.unref();
    const every = setInterval(() => { run().catch((err) => log(`costs: run failed: ${err.message}`, 'warn', { code: 'costs.failed' })); }, 15 * 60000);
    every.unref();
    timers.push(first, every);
    spot.start();
  }
  function stop() { spot.stop(); started = false; for (const t of timers) { clearTimeout(t); clearInterval(t); } timers.length = 0; }

  // Euro values: admins and users (visibleTo household) or admins only; never guests, never everyone.
  const allowed = (role) => role !== 'guest' && canSee(role, settings().visibleTo);

  return { imports, spot, settings, saveSettings, tariffs, saveTariffs, compareTariffs, saveCompare, poolInfo, compareReport, hasTariff, candidates, run, rebuild, summary, detail, report, billing, periodBase, firstImportDay, unpriced, car, chartData, buyCt, slotRows, firstSlot, slotPrices, timeZone: () => getTimeZone(), status, start, stop, allowed, handleOf };
}

module.exports = { createCosts, handleOf, VISIBLE, MAX_CONSUMERS };
