'use strict';

// Data of the Climate dashboard. Read only: registry, recorder, climate view, cost days and the forecast cache are queried; nothing is
// fetched or switched. A value without a source is null, never 0. No answer of data() or charts() carries an entity id or rule id
// (room keys are zone ids; only a heating group without a zone, which the user port never lists, is keyed by its entity id).

const { getSetting, setSetting } = require('../core/db');
const { zonedMs, localMinutes } = require('../core/time');
const { localDate } = require('../core/astro');
const { addDays } = require('../core/holidays');
const { isGroupReading } = require('../connectors/homematic/mapping');
const { createWeatherView, resolveSources } = require('./weather');
const { spread, around, expectedUse, netRange, bestDay } = require('./outlook');

const SOURCE_KINDS = ['heatPump', 'electric', 'other'];
const MAX_SOURCES = 8;
const DEFAULT_ON_W = 20;
const HDD_BASE_C = 20;
const HEATING_LIMIT_C = 15;
const MIN_HEATING_DAYS = 10;
const MAX_HEATING_DAYS = 30;
const LOOKBACK_DAYS = 60;
const USE_DAYS = 28;
const VALVE_OPEN = 0.05;
const VALVE_STUCK = 0.9;
const VALVE_STUCK_H = 6;
const TARGET_MISS_H = 2;
const TARGET_MISS_K = 1;

const pad = (n) => String(n).padStart(2, '0');
const str = (d) => `${d.year}-${pad(d.month)}-${pad(d.day)}`;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
// heating degree days (HGT 20/15): a day colder than 15 °C counts with 20 minus its mean
const hdd = (tAvg) => (tAvg < HEATING_LIMIT_C ? HDD_BASE_C - tAvg : 0);

// pairs [{hdd, kWh}] of heating days -> kWh per degree day
// ponytail: least squares through the origin; hot water is not separated out (a heat meter would be needed for that)
function kwhPerHdd(pairs) {
  const used = pairs.filter((p) => p.hdd > 0).slice(-MAX_HEATING_DAYS);
  if (used.length < MIN_HEATING_DAYS) return { state: 'tooFew', days: used.length, value: null };
  return { state: 'ok', days: used.length, value: used.reduce((a, p) => a + p.hdd * p.kWh, 0) / used.reduce((a, p) => a + p.hdd * p.hdd, 0) };
}

// hourly rows of the last complete hours: all `hours` of them, or null
function lastHours(recorder, id, hours, nowSec) {
  if (!id || !recorder.get(id)) return null;
  const end = Math.floor(nowSec / 3600) * 3600;
  const rows = recorder.range(id, end - hours * 3600, end - 1, 'hour').filter((r) => r.t >= end - hours * 3600 && r.t < end);
  return rows.length >= hours ? rows : null;
}

function createClimateView({ db, registry, recorder, climate = null, costs, energy, forecast = null, tz = () => costs.timeZone(), now = Date.now, learnedUse = () => null }) {
  const weather = createWeatherView({ db, registry, recorder, climate, forecast, tz, now });
  const live = (id) => { const st = id && registry.getState(id); return st && st.available !== false ? st.value : null; };
  const liveNum = (id) => num(live(id));
  const present = (id) => { const e = id && registry.get(id); return e && e.present !== false ? e : null; };
  const nameOf = (e) => `${e.room && e.room !== 'No room' ? `${e.room} / ` : ''}${e.alias || e.name}`;
  const outdoorId = () => {
    const own = climate && climate.settings().inputs.outdoorTemperature;
    return present(own) ? own : resolveSources({ db, registry, climate }).temperature;
  };

  // ---- rooms
  // zones = null (admin): every zone plus every heating group without one; else exactly the given zones (the caller filtered them)
  function roomList(zones) {
    const all = zones === null ? (climate ? climate.zonesView() : []) : zones;
    const out = all.map((z) => ({ key: z.id, name: z.name, zone: z, setpointIds: z.setpointEntityIds }));
    if (zones !== null) return out;
    const claimed = new Set(all.flatMap((z) => z.setpointEntityIds));
    for (const e of registry.list()) {
      if (e.capability === 'setpoint' && e.present !== false && !claimed.has(e.id)) out.push({ key: e.id, name: e.room && e.room !== 'No room' ? e.room : e.alias || e.name, zone: null, setpointIds: [e.id] });
    }
    return out;
  }

  // which entities describe one room (ids stay inside this module)
  function wiring(room) {
    const sps = room.setpointIds.map(present).filter(Boolean);
    const sp = sps[0] || null;
    const list = registry.list().filter((e) => e.present !== false);
    const inRoom = sp && sp.roomId ? list.filter((e) => e.roomId === sp.roomId && e.connector === sp.connector) : [];
    const groupIds = (field) => sps.map((e) => registry.idFor(e.connector, e.deviceId, 0, field)).filter((id) => present(id));
    const wall = inRoom.find((e) => e.capability === 'temperature' && e.field === 'actualTemperature' && !isGroupReading(e, registry));
    const temps = [room.zone && room.zone.temperatureEntityId, groupIds('actualTemperature')[0], wall && wall.id].filter((id) => present(id));
    const groupValves = groupIds('valvePosition');
    const valveIds = groupValves.length ? groupValves : inRoom.filter((e) => e.capability === 'valve' && !isGroupReading(e, registry)).map((e) => e.id);
    const zoneWindows = room.zone ? room.zone.windowEntityIds || [] : [];
    const windowIds = zoneWindows.length ? zoneWindows : inRoom.filter((e) => e.capability === 'contact').map((e) => e.id);
    return {
      sp: sp && sp.id,
      // a recorded reading wins, so that the history has something to show
      temp: temps.find((id) => recorder.get(id)) || temps[0] || null,
      tempNow: temps.map(liveNum).find((v) => v !== null),
      valveIds, windowIds,
    };
  }

  function roomRow(room) {
    const w = wiring(room);
    const st = w.sp && registry.getState(w.sp);
    const attrs = (st && st.attrs) || {};
    const current = w.tempNow ?? num(attrs.actualTemperature);
    const target = liveNum(w.sp);
    const valves = w.valveIds.map(liveNum).filter((v) => v !== null);
    const valve = valves.length ? mean(valves) : num(attrs.valvePosition);
    const states = [...w.windowIds.map(live), ...(w.windowIds.length ? [] : [attrs.windowState])].filter((v) => typeof v === 'string').map((v) => v.toUpperCase());
    const window = states.includes('OPEN') ? 'open' : states.includes('TILTED') ? 'tilted' : states.length ? 'closed' : null;
    const status = target === null ? 'unavailable'
      : window === 'open' || window === 'tilted' ? 'window'
        : valve !== null && valve > VALVE_OPEN ? 'heating'
          : current === null ? 'unknown' : current >= target - 0.5 ? 'reached' : 'below';
    return { w, row: { key: room.key, name: room.name, current, target, valvePct: valve === null ? null : Math.round(valve * 100), window, status } };
  }

  // display only; nothing is sent to anyone
  function warningsFor(rooms, nowSec) {
    const out = [];
    for (const { w, row } of rooms) {
      const stuck = w.valveIds.some((id) => {
        const hours = lastHours(recorder, id, VALVE_STUCK_H, nowSec);
        return hours && liveNum(id) >= VALVE_STUCK && hours.every((r) => r.av >= VALVE_STUCK);
      });
      if (stuck) out.push({ type: 'valve', room: row.name, hours: VALVE_STUCK_H, valvePct: row.valvePct });
      if (row.current === null || row.target === null || !(row.current < row.target - TARGET_MISS_K)) continue;
      const actual = lastHours(recorder, w.temp, TARGET_MISS_H, nowSec);
      const target = lastHours(recorder, w.sp, TARGET_MISS_H, nowSec);
      if (!actual || !target || !actual.every((r, i) => r.mx < target[i].mn - TARGET_MISS_K)) continue;
      // with recorded valves: only while the room asks for heat
      const open = w.valveIds.map((id) => lastHours(recorder, id, TARGET_MISS_H, nowSec)).filter(Boolean);
      if (open.length && !open.some((rows) => rows.every((r) => r.av > 0.5))) continue;
      out.push({ type: 'target', room: row.name, hours: TARGET_MISS_H, current: row.current, target: row.target, valvePct: row.valvePct });
    }
    return out;
  }

  // ---- heat sources
  const stored = () => {
    const list = ((getSetting(db, 'dashboards', {}).climate) || {}).heatSources;
    return Array.isArray(list) ? list : [];
  };
  const fitsSource = (e) => e && e.present !== false && (e.capability === 'power' || e.capability === 'switch') && !['reports', 'forecast', 'climate'].includes(e.connector);

  // the cost series of a source (a chosen cost consumer, or the heat pump flow outside the home) and its power value
  function costKey(e) {
    const cands = costs.candidates().consumers;
    const same = (id) => { const x = id && registry.get(id); return x && x.connector === e.connector && x.deviceId === e.deviceId && x.channelIndex === e.channelIndex; };
    const device = cands.filter((c) => { const x = registry.get(c.id); return x && x.connector === e.connector && x.deviceId === e.deviceId; });
    const c = cands.find((x) => x.id === e.id || x.powerId === e.id || x.energyId === e.id) || cands.find((x) => same(x.powerId || x.energyId)) || (device.length === 1 ? device[0] : null);
    const powerId = e.capability === 'power' ? e.id : (c && c.powerId) || null;
    if (c && c.selected) return { key: `c:${c.id}`, powerId };
    if (e.id === energy.settings().heatPumpPower && !costs.settings().heatPumpInHome) return { key: 'flow:heatpump', powerId };
    return { key: null, powerId };
  }

  // {kWh, eur} of one cost series over local days, or null without a row
  function period(key, from, to) {
    if (!key) return null;
    if (key.startsWith('c:')) {
      const row = costs.report(from, to).consumers.find((c) => `c:${c.id}` === key);
      return row ? { kWh: row.kWh, eur: row.poolEur ?? row.eur } : null;
    }
    const d = costs.chartData(key, from, to);
    if (!d || !d.points.length) return null;
    const priced = d.points.every((p) => p.ct !== null || !(p.kWh > 0));
    return { kWh: d.points.reduce((a, p) => a + p.kWh, 0), eur: priced ? d.points.reduce((a, p) => a + (p.kWh * (p.ct || 0)) / 100, 0) : null };
  }

  function sourceRows(money, today) {
    const zone = tz();
    const t = localDate(new Date(now()), zone);
    return stored().map((s) => {
      const e = registry.get(s.entityId);
      if (!fitsSource(e)) return null;
      const { key, powerId } = costKey(e);
      const p = present(powerId);
      const w = p && liveNum(powerId) !== null ? liveNum(powerId) * (p.unit === 'kW' ? 1000 : 1) : null;
      const on = e.capability === 'switch' ? (typeof live(e.id) === 'boolean' ? live(e.id) : null) : w === null ? null : w > s.onW;
      const cut = (v) => (v && !money ? { ...v, eur: null } : v);
      return { name: nameOf(e), kind: s.kind, w, on, counted: Boolean(key), today: cut(period(key, today, today)), month: cut(period(key, str({ ...t, day: 1 }), today)), key };
    }).filter(Boolean);
  }

  // kWh per local day of the given cost series, summed
  function dailyKwh(keys, first, last) {
    const out = new Map();
    for (const key of keys) {
      const d = costs.chartData(key, str(first), str(last));
      for (const p of d ? d.points : []) {
        const date = str(localDate(new Date(p.t * 1000), tz()));
        out.set(date, (out.get(date) || 0) + p.kWh);
      }
    }
    return out;
  }

  // Map local date -> mean outdoor temperature of the recorded days [first, last] ({year, month, day}); empty without a recorded sensor
  function outdoorDays(first, last) {
    const id = outdoorId();
    if (!id || !recorder.get(id)) return new Map();
    const zone = tz();
    const to = Math.round(zonedMs(addDays(last.year, last.month, last.day, 1), 0, zone) / 1000) - 1;
    const rows = recorder.range(id, Math.round(zonedMs(first, 0, zone) / 1000), to, 'day').filter((r) => Number.isFinite(r.av)).sort((a, b) => a.t - b.t);
    return new Map(rows.map((r) => [str(localDate(new Date(r.t * 1000), zone)), r.av]));
  }

  // kWh per heating degree day over the last heating days (today is not complete and stays out)
  function efficiency(sources, nowSec) {
    const keys = [...new Set(sources.map((s) => s.key).filter(Boolean))];
    if (!keys.length) return { state: 'noSources', days: 0, value: null };
    const id = outdoorId();
    if (!id || !recorder.get(id)) return { state: 'noOutdoor', days: 0, value: null };
    const zone = tz();
    const t = localDate(new Date(nowSec * 1000), zone);
    const first = addDays(t.year, t.month, t.day, -LOOKBACK_DAYS);
    const last = addDays(t.year, t.month, t.day, -1);
    const kWh = dailyKwh(keys, first, last);
    const pairs = [...outdoorDays(first, last)].filter(([date]) => kWh.has(date)).map(([date, av]) => ({ hdd: hdd(av), kWh: kWh.get(date) }));
    return kwhPerHdd(pairs);
  }

  // average price of the heat sources' energy over the last 30 days, EUR per kWh
  function price(sources, today, nowSec) {
    const t = localDate(new Date(nowSec * 1000), tz());
    const from = str(addDays(t.year, t.month, t.day, -29));
    let kWh = 0; let eur = 0;
    for (const key of new Set(sources.map((s) => s.key).filter(Boolean))) {
      const p = period(key, from, today);
      if (p && p.eur !== null) { kWh += p.kWh; eur += p.eur; }
    }
    return kWh > 0 ? eur / kWh : null;
  }

  // the cached forecast days with their mean temperature: mean of the hours (Open-Meteo), else (min + max) / 2, else null
  function forecastDays() {
    const fc = weather.forecast();
    const zone = tz();
    const nowSec = Math.floor(now() / 1000);
    const start = Math.round(zonedMs(localDate(new Date(nowSec * 1000), zone), 0, zone) / 1000);
    const hours = new Map();
    for (const h of (forecast && forecast.hourly(start, start + 8 * 86400)) || []) {
      if (num(h.temp) === null) continue;
      const d = str(localDate(new Date(h.t * 1000), zone));
      if (!hours.has(d)) hours.set(d, []);
      hours.get(d).push(h.temp);
    }
    return {
      ...fc,
      days: fc.days.map((d) => {
        const list = hours.get(d.date);
        return { ...d, tAvg: list && list.length >= 23 ? mean(list) : num(d.min) !== null && num(d.max) !== null ? (d.min + d.max) / 2 : null };
      }),
    };
  }

  // heating outlook: up to 7 days, each figure with a range that widens with the distance
  function outlook(model, eurPerKwh) {
    const fc = forecastDays();
    const days = fc.days.map((d) => {
      const degrees = d.tAvg === null ? null : hdd(d.tAvg); // a day without temperatures stays in the list
      const kWh = model.value === null || degrees === null ? null : model.value * degrees;
      const eur = kWh === null || eurPerKwh === null ? null : kWh * eurPerKwh;
      const u = spread(d.ahead);
      return { date: d.date, ahead: d.ahead, sky: d.sky, min: d.min, max: d.max, tAvg: d.tAvg, hdd: degrees, kWh, eur,
        kWhRange: kWh === null ? null : around(kWh, u), eurRange: eur === null ? null : around(eur, u) };
    });
    return { state: fc.state, provider: fc.provider, until: fc.until, nextFetchAt: fc.nextFetchAt, days };
  }

  // energy outlook of the next days: PV, expected consumption, balance, grid cost. money: euro allowed. No entity ids.
  function energyOutlook({ money = true } = {}) {
    const fc = forecastDays();
    const out = { state: fc.state, provider: fc.provider, until: fc.until, nextFetchAt: fc.nextFetchAt, days: [], pvKnown: false, heat: false, historyDays: 0 };
    if (!fc.days.length) return out;
    const nowSec = Math.floor(now() / 1000);
    const zone = tz();
    const t = localDate(new Date(nowSec * 1000), zone);
    const keys = [...new Set(stored().map((s) => registry.get(s.entityId)).filter(fitsSource).map((e) => costKey(e).key).filter(Boolean))];
    const model = efficiency(keys.map((key) => ({ key })), nowSec);
    const first = addDays(t.year, t.month, t.day, -USE_DAYS);
    const last = addDays(t.year, t.month, t.day, -1);
    let home = dailyKwh(['flow:home'], first, last);
    if (!home.size) home = dailyKwh(['flow:pvToHome', 'flow:batToHome', 'flow:gridToHome'], first, last);
    const heat = dailyKwh(keys, first, last);
    const history = [...home].map(([date, kWh]) => ({ date, kWh, heatKWh: heat.get(date) || 0 }));
    const noPlant = !energy.settings().pvPower && !energy.settings().pvEnergy;
    out.heat = model.value !== null;
    out.historyDays = history.filter((h) => h.kWh > 0).length;
    out.days = fc.days.map((d) => {
      const u = spread(d.ahead);
      const forecastPv = forecast && forecast.pvDay ? forecast.pvDay(d.date) : null;
      if (forecastPv !== null) out.pvKnown = true;
      const pv = forecastPv === null && noPlant ? 0 : forecastPv; // a home without PV buys everything
      const heatDegrees = d.tAvg === null ? null : hdd(d.tAvg);
      const use = learnedUse(d.date, heatDegrees) ?? expectedUse(history, { date: d.date, hdd: heatDegrees }, model.value);
      const net = pv === null || use === null ? null : netRange(pv, use, u);
      const ct = money && net ? costs.buyCt(d.date) : null;
      const buy = (v) => (Math.min(Math.max(v, 0), use * (1 + u)) * ct) / 100;
      return { date: d.date, ahead: d.ahead, sky: d.sky, min: d.min, max: d.max,
        pv: forecastPv, pvRange: forecastPv === null ? null : around(forecastPv, u), use, useRange: use === null ? null : around(use, u),
        net, eur: ct === null ? null : [buy(net[0]), buy(net[1])] };
    });
    const best = bestDay(out.days, localMinutes(new Date(nowSec * 1000), zone) >= 15 * 60);
    out.best = best < 0 ? null : out.days[best].date;
    return out;
  }

  // opts: zones (null = admin view of everything), money (euro allowed), sources (heat sources, kWh and forecast allowed)
  function data({ zones = null, money = true, sources = true } = {}) {
    const nowSec = Math.floor(now() / 1000);
    const today = str(localDate(new Date(nowSec * 1000), tz()));
    const list = roomList(zones);
    const rooms = list.map(roomRow);
    const rows = rooms.map((r) => r.row);
    const valves = rows.map((r) => r.valvePct).filter((v) => v !== null);
    const out = {
      asOf: nowSec * 1000,
      rooms: rows,
      outdoorC: liveNum(outdoorId()),
      demandPct: valves.length ? Math.round(mean(valves)) : null,
      heating: rows.filter((r) => r.valvePct > VALVE_OPEN * 100).length,
      recorded: rooms.some((r) => r.w.temp && recorder.get(r.w.temp)),
      warnings: warningsFor(rooms, nowSec),
      lead: list.filter((r) => r.zone && r.zone.lead).map((r) => ({ name: r.name, min: r.zone.lead.min, source: r.zone.lead.source, rateKh: r.zone.lead.rateKh, n: r.zone.lead.n, need: r.zone.lead.need, preheatFromMs: r.zone.lead.preheatFromMs })),
      sources: null, efficiency: null, forecast: null,
    };
    if (!sources) return out;
    const src = sourceRows(money, today);
    const model = efficiency(src, nowSec);
    out.efficiency = model;
    out.forecast = outlook(model, money ? price(src, today, nowSec) : null);
    out.sources = src.map(({ key, ...s }) => s);
    return out;
  }

  // series of one room for lib/history/chart.js; roomKey outside the allowed list falls back to the first room
  function charts(range, roomKey, zones = null) {
    const nowSec = Math.floor(now() / 1000);
    const fromSec = nowSec - (range === '7d' ? 7 : 1) * 86400;
    const list = roomList(zones);
    const room = list.find((r) => r.key === roomKey) || list[0];
    if (!room) return { room: null, fromSec, toSec: nowSec, series: [] };
    const w = wiring(room);
    const rows = (id) => (id && recorder.get(id) ? recorder.range(id, fromSec, nowSec, range === '7d' ? 'hour' : 'raw').filter((r) => Number.isFinite(r.av)) : []);
    const series = [['actual', w.temp, 's5'], ['target', w.sp, 's1'], ['outdoor', outdoorId(), 's3']].flatMap(([key, id, color]) => {
      const points = rows(id).map((r) => ({ t: r.t, av: r.av, mn: r.mn, mx: r.mx }));
      return points.length ? [{ key, unit: '°C', color, axis: 'left', style: 'line', points }] : [];
    });
    // heating phase: any valve of the room open
    const open = new Map();
    for (const id of w.valveIds) for (const r of rows(id)) open.set(r.t, Math.max(open.get(r.t) || 0, r.av > VALVE_OPEN ? 1 : 0));
    if (open.size) series.push({ key: 'heating', unit: '', color: 's4', axis: 'band', style: 'step', points: [...open].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, av: v, mn: v, mx: v })) });
    return { room: { key: room.key, name: room.name }, fromSec, toSec: nowSec, series };
  }

  // ---- settings (admin only, carries ids)
  const settings = () => ({ climate: { heatSources: stored() } });
  const sourceChoices = () => registry.list().filter(fitsSource).map((e) => ({ id: e.id, name: nameOf(e), capability: e.capability, unit: e.unit || 'W' }));

  // body {climate:{heatSources:[{entityId, kind, onW}]}}; everything is checked before anything is stored
  function saveSettings(body) {
    const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
    if (!isObj(body) || Object.keys(body).length !== 1 || !isObj(body.climate) || Object.keys(body.climate).some((k) => k !== 'heatSources')) throw new Error('body must be {climate:{heatSources}}');
    const list = body.climate.heatSources;
    if (!Array.isArray(list) || list.length > MAX_SOURCES) throw new Error(`heatSources must be a list of at most ${MAX_SOURCES}`);
    const seen = new Set();
    const heatSources = list.map((s, i) => {
      if (!isObj(s) || Object.keys(s).some((k) => !['entityId', 'kind', 'onW'].includes(k))) throw new Error(`heatSources[${i}] must be {entityId, kind, onW}`);
      if (typeof s.entityId !== 'string' || !fitsSource(registry.get(s.entityId))) throw new Error(`heatSources[${i}].entityId: not a power or switch value`);
      if (seen.has(s.entityId)) throw new Error(`heatSources[${i}].entityId: duplicate`);
      seen.add(s.entityId);
      if (!SOURCE_KINDS.includes(s.kind)) throw new Error(`heatSources[${i}].kind must be ${SOURCE_KINDS.join(', ')}`);
      const onW = s.onW === undefined || s.onW === null ? DEFAULT_ON_W : s.onW;
      if (num(onW) === null || onW < 0 || onW > 20000) throw new Error(`heatSources[${i}].onW must be a number from 0 to 20000`);
      return { entityId: s.entityId, kind: s.kind, onW };
    });
    const row = getSetting(db, 'dashboards', {});
    setSetting(db, 'dashboards', { ...row, climate: { ...row.climate, heatSources } });
    return settings();
  }

  return { data, charts, energyOutlook, settings, saveSettings, sourceChoices, outdoorDays, outdoorId, forecastDays, tz };
}

module.exports = { SOURCE_KINDS, MAX_SOURCES, DEFAULT_ON_W, hdd, kwhPerHdd, createClimateView };
