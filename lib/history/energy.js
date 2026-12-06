'use strict';

// The Energy screen: which entities mean what (settings key 'energy') and today's numbers.
// Today's figures come from recorded hour buckets, so they lag by up to the recorder's flush
// interval (5 min by default); the `now` values are read live from the registry.
// Sign conventions: gridPower + = import; batteryPower + = charging.

const { getSetting, setSetting } = require('../core/db');
const { zonedMs, hhmm } = require('../core/time');
const { localDate } = require('../core/astro');
const { addDays } = require('../core/holidays');
const { canSee, REQUIRED } = require('../panels/model');
const agg = require('./aggregate');
const ds = require('./downsample');

// settings field -> required capability ('soc': capability soc or any numeric entity)
const FIELDS = {
  pvPower: 'power', homePower: 'power', gridPower: 'power', batteryPower: 'power', batterySoc: 'soc',
  pvEnergy: 'energy', homeEnergy: 'energy', gridImportEnergy: 'energy', gridExportEnergy: 'energy',
  heatPumpPower: 'power', carPower: 'power',
};
const empty = () => ({ ...Object.fromEntries(Object.keys(FIELDS).map((k) => [k, null])), visibleTo: 'household' });
const KEY = 'energy';
const round3 = (v) => Math.round(v * 1000) / 1000;
const kind = (cap) => (cap === 'power' ? { mode: 'interval', intervalS: 60 } : { mode: 'on-change' });

// body -> clean settings, or throws
function validate(b, registry) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('body must be an object');
  const out = empty();
  for (const [k, cap] of Object.entries(FIELDS)) {
    const id = b[k];
    if (id === undefined || id === null || id === '') continue;
    const e = typeof id === 'string' && registry.get(id);
    if (!e) throw new Error(`${k}: unknown entity`);
    const numeric = typeof (registry.getState(id) || {}).value === 'number';
    if (cap === 'soc' ? e.capability !== 'soc' && !numeric : e.capability !== cap) throw new Error(`${k} must be an entity with capability ${cap === 'soc' ? 'soc (or a numeric value)' : cap}`);
    out[k] = id;
  }
  if (b.visibleTo !== undefined && !Object.prototype.hasOwnProperty.call(REQUIRED, b.visibleTo)) throw new Error('visibleTo must be everyone, household or admins');
  out.visibleTo = b.visibleTo || 'household';
  return out;
}

const idsOf = (s) => new Set(Object.keys(FIELDS).map((k) => s && s[k]).filter(Boolean));

const unitW = (e) => (e && e.unit === 'kW' ? 1000 : 1);
const unitKWh = (e) => (e && e.unit === 'Wh' ? 0.001 : 1);

// The live part of the payload: read from the registry on every call, never memoised.
// twin(id) -> id of the same value on the other source or null: used only when the chosen entity has no usable state (live values only; history stays on the chosen one).
function liveNow(registry, s, twin = () => null) {
  const read = (id) => {
    const st = id && registry.get(id) && registry.getState(id);
    return st && st.available !== false && typeof st.value === 'number' ? st.value : null;
  };
  const live = (k, power) => {
    if (!s[k]) return null;
    for (const id of [s[k], twin(s[k])]) {
      const v = read(id);
      if (v !== null) return power ? v * unitW(registry.get(id)) : v;
    }
    return null;
  };
  return {
    pvW: live('pvPower', true), homeW: live('homePower', true), batteryW: live('batteryPower', true), gridW: live('gridPower', true), socPct: live('batterySoc', false),
    // only when chosen: the payload of a plant without them keeps its old shape
    ...(s.heatPumpPower ? { heatPumpW: live('heatPumpPower', true) } : {}),
    ...(s.carPower ? { carW: live('carPower', true) } : {}),
  };
}

function energyToday({ recorder, registry, settings, tz, nowMs, forecast = () => null, twin }) {
  const s = settings || empty();
  if (!idsOf(s).size) return { configured: false };
  const nowSec = Math.floor(nowMs / 1000);
  const t = localDate(new Date(nowMs), tz);
  const dayStart = Math.round(zonedMs(t, 0, tz) / 1000);
  const dayEnd = Math.round(zonedMs(addDays(t.year, t.month, t.day, 1), 0, tz) / 1000);
  const n = Math.round((dayEnd - dayStart) / 3600); // 23 / 24 / 25 on DST days
  const usable = recorder.state !== 'off' && recorder.state !== 'failed';
  const ent = (k) => (s[k] ? registry.get(s[k]) : null);


  // per-hour kWh arrays (length n) or null when the source is missing / has no rows today
  // once per source: gridPower feeds both import and export
  const seenRows = new Map();
  const rowsOf = (k) => {
    if (seenRows.has(k)) return seenRows.get(k);
    const e = ent(k);
    let out = null;
    if (e && usable) {
      const { rows, baseline } = agg.split(recorder.range(e.id, dayStart - 3600, dayEnd, 'hour'), dayStart, 3600);
      out = rows.length ? { e, rows, baseline } : null;
    }
    seenRows.set(k, out);
    return out;
  };
  const slot = (tSec) => Math.min(n - 1, Math.max(0, Math.floor((tSec - dayStart) / 3600)));
  const counter = (k) => {
    const r = rowsOf(k);
    if (!r) return null;
    const out = new Array(n).fill(0);
    for (const st of agg.hourlySteps(r.rows, r.baseline)) if (st.delta) out[slot(st.t)] += st.delta * unitKWh(r.e);
    return out;
  };
  const integral = (k, f = (w) => w) => {
    const r = rowsOf(k);
    if (!r) return null;
    const out = new Array(n).fill(0);
    for (const row of r.rows) out[slot(row.t)] += (f(row.av * unitW(r.e)) * Math.max(0, Math.min(row.t + 3600, nowSec) - row.t)) / 3600 / 1000;
    return out;
  };
  const pv = counter('pvEnergy') || integral('pvPower');
  const home = counter('homeEnergy') || integral('homePower');
  const imp = counter('gridImportEnergy') || integral('gridPower', (w) => Math.max(0, w));
  const exp = counter('gridExportEnergy') || integral('gridPower', (w) => Math.max(0, -w));
  const total = (a) => (a ? round3(a.reduce((x, y) => x + y, 0)) : null);

  const nowIndex = Math.min(n - 1, Math.max(0, Math.floor((nowSec - dayStart) / 3600)));
  const fc = forecast(dayStart, n);
  const hours = Array.from({ length: n }, (_, i) => {
    const f = Array.isArray(fc) && i > nowIndex && typeof fc[i] === 'number' ? fc[i] : null;
    return { t: (dayStart + i * 3600) * 1000, label: hhmm((dayStart + i * 3600) * 1000, tz), kWh: pv ? round3(pv[i]) : null, forecastKWh: f };
  });
  return {
    configured: true,
    history: usable ? 'ok' : 'unavailable',
    now: liveNow(registry, s, twin),
    today: { producedKWh: total(pv), usedKWh: total(home), importedKWh: total(imp), exportedKWh: total(exp), ...(Array.isArray(fc) ? { forecastKWh: round3(fc.reduce((x, y) => x + (typeof y === 'number' ? y : 0), 0)) } : {}) }, // forecastKWh only with a forecast
    hours,
    nowIndex,
  };
}

// Today's consumption (homePower) in slotSec bars, from the raw rows. No entity ids in the result.
function homeDay({ recorder, registry, settings, tz, nowMs, slotSec = 900 }) {
  const s = settings || empty();
  const id = s.homePower;
  if (!id) return { configured: false };
  if (recorder.state === 'off' || recorder.state === 'failed') return { configured: true, history: 'unavailable', recorded: false, slots: [], peak: null, avgW: null };
  const recorded = Boolean(recorder.get(id));
  const base = { configured: true, history: 'ok', recorded, slotMin: slotSec / 60 };
  if (!recorded) return { ...base, slots: [], peak: null, avgW: null };
  const nowSec = Math.floor(nowMs / 1000);
  const t = localDate(new Date(nowMs), tz);
  const dayStart = Math.round(zonedMs(t, 0, tz) / 1000);
  const dayEnd = Math.round(zonedMs(addDays(t.year, t.month, t.day, 1), 0, tz) / 1000);
  const n = Math.round((dayEnd - dayStart) / slotSec); // 96, 92 or 100
  const f = unitW(registry.get(id));
  const rows = recorder.range(id, dayStart, nowSec, 'raw').map((r) => ({ t: r.t, w: r.av * f })).filter((r) => Number.isFinite(r.w));
  const by = new Map(ds.bucketize(rows.map((r) => ({ t: r.t, v: r.w })), (x) => dayStart + Math.floor((x - dayStart) / slotSec) * slotSec).map((b) => [b.t, b]));
  const slots = Array.from({ length: n }, (_, i) => {
    const at = dayStart + i * slotSec;
    const b = by.get(at);
    return { label: hhmm(at * 1000, tz), avgW: b ? Math.round(b.av) : null, maxW: b ? Math.round(b.mx) : null };
  });
  let top = null;
  for (const r of rows) if (!top || r.w > top.w) top = r;
  return {
    ...base,
    nowIndex: Math.min(n - 1, Math.max(0, Math.floor((nowSec - dayStart) / slotSec))),
    slots,
    peak: top ? { w: Math.round(top.w), label: hhmm(top.t * 1000, tz) } : null,
    avgW: rows.length ? Math.round(rows.reduce((a, r) => a + r.w, 0) / rows.length) : null,
  };
}

// Settings + payload bound to the stack. forecast(dayStartSec, n) -> n kWh values or null (the Forecast connector).
function createEnergy({ db, recorder, registry, getTimeZone = () => 'UTC', now = Date.now, forecast, twin = () => null }) {
  // Caches, all dropped by save() (the only writer of KEY) and, for the payload's history part, by history maintenance:
  // settings and ids are read on every state change, the hours/today numbers are shared by every SSE client and route hit.
  const PAYLOAD_MS = 10000;
  let cached = null;
  let idSet = null;
  let version = 0;
  let payloadMemo = null; // {version, bucket, value}
  const daysMemo = new Map(); // `${version}|${n}|${minute}` -> value
  const settings = () => {
    if (!cached) cached = { ...empty(), ...getSetting(db, KEY, {}) };
    return { ...cached };
  };
  const invalidate = () => { payloadMemo = null; daysMemo.clear(); };
  if (recorder.bus && typeof recorder.bus.on === 'function') recorder.bus.on('history.maintenance', invalidate);
  return {
    settings,
    // chosen entities plus their counterparts on the other source (the live fallback must reach the SSE filter).
    // ponytail: rebuilt on every call (twinOf is a map lookup per field); cache it if the state.changed path ever shows up in a profile
    ids: () => {
      if (!idSet) idSet = idsOf(settings());
      const out = new Set(idSet);
      for (const id of idSet) { const t = twin(id); if (t) out.add(t); }
      return out;
    },
    configured: () => idsOf(settings()).size > 0,
    allowed: (role) => canSee(role, settings().visibleTo),
    invalidate,
    payload: () => {
      const nowMs = now();
      const bucket = Math.floor(nowMs / PAYLOAD_MS);
      // memo hit: the history-derived part is up to 10 s old, the `now` values are always read live (SSE trailing events rely on it)
      if (payloadMemo && payloadMemo.version === version && payloadMemo.bucket === bucket) {
        return payloadMemo.value.configured ? { ...payloadMemo.value, now: liveNow(registry, settings(), twin) } : payloadMemo.value;
      }
      const value = energyToday({ recorder, registry, settings: settings(), tz: getTimeZone(), nowMs, forecast, twin });
      payloadMemo = { version, bucket, value };
      return value;
    },
    // Daily totals of the last n local days (today last), for the app's report view. No entity ids; recorded[x] = at least one day has a value.
    // ponytail: one energyToday per day, memoised for a minute (shared by all clients); a daily-totals cache would be the upgrade for n > 30.
    days(n) {
      const nowMs = now();
      const key = `${version}|${n}|${Math.floor(nowMs / 60000)}`;
      if (daysMemo.has(key)) return daysMemo.get(key);
      const s = settings();
      const tz = getTimeZone();
      const t = localDate(new Date(nowMs), tz);
      const days = [];
      let configured = true;
      let history = 'ok';
      for (let i = -(n - 1); i <= 0 && configured && history === 'ok'; i += 1) {
        const d = addDays(t.year, t.month, t.day, i);
        const r = energyToday({ recorder, registry, settings: s, tz, nowMs: i === 0 ? nowMs : zonedMs(addDays(t.year, t.month, t.day, i + 1), 0, tz) - 1 });
        if (!r.configured) configured = false;
        else if (r.history !== 'ok') history = 'unavailable';
        else days.push({ date: `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`, today: i === 0, producedKWh: r.today.producedKWh, usedKWh: r.today.usedKWh, importedKWh: r.today.importedKWh, exportedKWh: r.today.exportedKWh });
      }
      const has = (f) => days.some((d) => d[f] !== null);
      const out = !configured ? { configured: false }
        : history !== 'ok' ? { configured: true, history, recorded: { produced: false, used: false, imported: false, exported: false }, days: [] }
          : { configured: true, history, recorded: { produced: has('producedKWh'), used: has('usedKWh'), imported: has('importedKWh'), exported: has('exportedKWh') }, days };
      if (daysMemo.size > 8) daysMemo.clear();
      daysMemo.set(key, out);
      return out;
    },
    homeDay() {
      const nowMs = now();
      const key = `h|${version}|${Math.floor(nowMs / 60000)}`;
      if (daysMemo.has(key)) return daysMemo.get(key);
      const out = homeDay({ recorder, registry, settings: settings(), tz: getTimeZone(), nowMs });
      if (daysMemo.size > 8) daysMemo.clear();
      daysMemo.set(key, out);
      return out;
    },
    // validates, starts recording what is not recorded yet, then stores
    save(body) {
      const next = validate(body, registry);
      for (const [k, cap] of Object.entries(FIELDS)) {
        const id = next[k];
        if (id && cap !== 'soc' && !recorder.get(id)) recorder.save({ entityId: id, ...kind(cap), retention: 'long' });
      }
      setSetting(db, KEY, next);
      cached = null; idSet = null; version += 1; payloadMemo = null;
      return settings();
    },
    // fills EMPTY settings once, ever (flag 'energy.autoFilled'; a user who clears them later is not refilled)
    fillIfEmpty(ids) {
      if (getSetting(db, 'energy.autoFilled', false) || idsOf(settings()).size) return false;
      this.save(ids);
      setSetting(db, 'energy.autoFilled', true);
      return true;
    },
  };
}

module.exports = { FIELDS, energyToday, homeDay, createEnergy, validate, idsOf };
