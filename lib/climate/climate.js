'use strict';

// Climate: derived signals and the warners ported from Advanced Climate. The SINGLE publisher for connector
// 'climate' (8c extends this class). Settings are the row 'climate'; the hysteresis states of summerMode /
// heatExpected / coldAhead live in 'climate.signalState' (written on transitions only). Warner states stay
// in memory.
//
// FALLBACK RULE: a missing or stale input publishes value null + available false, never the last value.
// Sun & ventilation areas (lib/climate/sunvent.js) deliberately differ: with radiation or the location missing an area
// keeps its LAST stage and publishes available false (rules then see "unreachable", no edge when the same value returns).
// The ventilation areas (lib/climate/sunventVent.js) differ the other way: their entities stay available and CLOSE when in
// doubt: missing data means allowed=false, level 0 (rain unknown, nobody home or presence unknown, no room or outdoor value).
// The one exception is the storm warning: a dead wind input forces it ON (triggerKind 'staleData'), the
// original Climate's deliberate fail-safe. After a start an input that has not delivered yet waits up to
// watchdogThresholdMin (storm) / thresholdMin (stale) before it counts as dead; real triggers are never held back.

const { eventMsg } = require('../core/notify');
const { getSetting, setSetting } = require('../core/db');
const hysteresis = require('../core/hysteresis');
const astro = require('../core/astro');
const { HEAT_EXPECTED, DEFAULTS, INPUTS, facadeGain, validateSettings, suggestInputs, needs } = require('./signals');
const HeatWarning = require('./weather/HeatWarning');
const FrostWarning = require('./weather/FrostWarning');
const StormWarning = require('./weather/StormWarning');
const SunshineAccumulator = require('./weather/SunshineAccumulator');
const RollingAverage = require('./weather/RollingAverage');
const { ZoneStore, validateZone, desired, compStep, levelAt, coldBoost, effectiveLeadMs } = require('./zones');
const learn = require('./learn');
const { hhmm } = require('../core/time');
const { validateRule } = require('../rules/schema');
const shading = require('./shading');
const sunvent = require('./sunvent');
const sunventText = require('./sunventText');
const sunventSim = require('./sunventSim');
const { SvLog } = require('./sunventLog');
const sunventRules = require('./sunventRules');
const sunventVent = require('./sunventVent');
const i18n = require('../core/i18n');
const { seasonOf } = require('../core/calendar');
const { isPublicHoliday, schoolHolidayOn } = require('../core/holidays');
const { climateText, statusText } = require('./text');
const { warnRules } = require('./warnings');

const KEY = 'climate';
const STATE_KEY = 'climate.signalState';
const SV_KEY = 'climate.sunvent';
const SV_KINDS = ['decision', 'wait', 'waitEnd', 'hold', 'lage', 'data', 'dataBack', 'room', 'roomBack', 'restore', 'config'];
const SV_STATE_KEY = 'climate.sunvent.state'; // {areas: {[id]: {stage, ep, heat, hot, warm, cap}}, warmDay} each {on}; written on transitions only
const VT_KEY = 'climate.sunvent.vent'; // {vents: [...]}
const VT_STATE_KEY = 'climate.sunvent.ventState'; // {vents: {[id]: persistVent()}}; NOT in SV_STATE_KEY (sunventStep rewrites that one on its early return)
const VT_KINDS = ['decision', 'wait', 'waitEnd', 'safety', 'safetyBack', 'pause', 'pauseEnd', 'cooling', 'config'];
const VENT_EXTRA = { rainEntityId: null, homeVarId: null, presenceEntityId: null };
const LEARN_KEY = 'climate.learn'; // {zones: {[zoneId]: {phases:[{at, band, rateKh, dT, min}], latch:{forMs, leadMs}|null}}}
const DEBOUNCE_MS = 2000;
const LOG_MAX = 50;
const CURVE_STEP_MS = 5 * 60000;
const CURVE_MAX = 288; // 24 h
const CHANGED_GRACE_MS = 120000; // a setpoint that differs from what was sent is a device change only after this
const PROBLEM = new Set(['HCU not reachable', 'unavailable']);
const pauseId = (zoneId) => `climate-pause-${zoneId}`;
const ventPauseId = (id) => `climate-pause-vent-${id}`;
const f1 = (n) => String(Math.round(n * 10) / 10).replace('-', '−');
const partly = (target, n, of) => ({ status: `partly set ${f1(target)} °C (${n} of ${of} thermostats)`, statusWhy: { key: 'partly', p: { target, n, of } } });
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

const merge = (d, s) => {
  if (!isObj(d) || !isObj(s)) return s === undefined ? d : s;
  const out = { ...d };
  for (const [k, v] of Object.entries(s)) out[k] = k in d ? merge(d[k], v) : v;
  return out;
};

// Pure: what the owner should look at, as language-neutral {key, p} (rendered by pages.js from climate.dash.hint.*).
// view: {zones: zonesView() rows, outdoorSet: boolean}
function hints(view) {
  const out = [];
  if (!view.outdoorSet) out.push({ key: 'noOutdoor', p: {} });
  for (const z of view.zones || []) {
    const p = { name: z.name };
    if ((z.warnings || []).length) out.push({ key: 'auto', p });
    if (z.decision === 'unavailable') out.push({ key: 'unavailable', p });
    if (z.stove && z.stove.suspected) out.push({ key: 'stove', p: { ...p, k: z.refInfo && z.refInfo.diffK !== null ? z.refInfo.diffK : 0 } });
    const ld = z.lead;
    if (z.learnLead && ld) {
      if (ld.needOutdoor) out.push({ key: 'learnOutdoor', p });
      else if (ld.source === 'manual' && ld.n < ld.need) out.push({ key: 'learning', p: { ...p, n: ld.n, need: ld.need } });
      if (z.leadMin === 0) out.push({ key: 'leadCap0', p });
    }
  }
  return out;
}

class Climate {
  constructor({ db, bus, registry, calendar, variables, ruleStore, arbiter, groups = { get: () => null }, notify = null, publish, log = () => {}, now = Date.now }) {
    Object.assign(this, { db, bus, registry, calendar, variables, ruleStore, arbiter, groups, notify, publish, log, now });
    this.problemZones = new Set();
    this.signalState = getSetting(db, STATE_KEY, {}); // name -> {active, since}
    this.warn = { heat: null, frost: null, storm: null, stale: null };
    this.avg = null; // RollingAverage state
    this.sun = null; // SunshineAccumulator state
    this.staleSince = null;
    this.warnSeen = {}; // ponytail: kind -> last alarm value, memory only; a restart sees an active warning as 'already active' (no alert)
    // ponytail: in memory only, a restart starts the start-up wait again
    this.firstTickAt = null;
    this.seenInputs = new Set();
    this.itemList = [];
    this.lastTickAt = null;
    this.timer = null;
    this.debounce = null;
    this.onState = null;
    this.onLease = null;
    this.onVar = null;
    this.zoneStore = new ZoneStore({ db, now });
    this.isReady = false; // no commands before the first full HCU state
    this.zview = new Map(); // zoneId -> {target, level, status, reason, detail, nextMs}
    this.zoneItems = [];
    this.sunItems = [];
    this.svState = getSetting(db, SV_STATE_KEY, { areas: {}, warmDay: { on: false } });
    this.svRt = new Map(); // areaId -> {st (latches incl. in-memory dwell), dec (frozen decision), j (journal memory), cause}
    this.svEntries = [];
    this.svLog = new SvLog(); // decision log: ring + curve, memory only (a restart starts with 'restore')
    this.svBooted = false;
    this.svSaved = JSON.stringify(this.svState);
    this.ventItems = [];
    this.vtState = getSetting(db, VT_STATE_KEY, { vents: {} });
    this.vtSaved = JSON.stringify(this.vtState);
    this.vtRt = new Map(); // ventId -> {st (latches incl. in-memory dwell), dec (frozen attributes), j (journal memory)}
    this.vtLog = new SvLog(); // ring + curve of the ventilation areas, memory only
    this.vtView = new Map();
    this.vtBooted = false;
    this.varWatch = new Set(); // variable ids (the 'someone is home' switches) whose change re-evaluates the ventilation
    this.zsig = '';
    this.backoff = new Map(); // zoneId -> {fails, nextTryAt}, in memory only
    this.busy = new Set(); // zones with a command in flight
    // zoneId -> {target, ids}: thermostats of a partly reachable zone that already got this target. ponytail: memory only, a restart sends once more
    this.sent = new Map();
    this.watch = new Set(); // entity ids whose change re-evaluates the zones
    this.inflight = Promise.resolve();
    this.shadingSkipped = null;
    this.compRt = new Map(); // zoneId -> reference compensation state (EMA, applied A, 30 min diff ring); memory only, a restart starts at 0
    this.learnRt = new Map(); // zoneId -> {open phase, prevSp}; memory only, a restart drops the open phase
    this.dlog = []; // dashboard decision log, newest first, max LOG_MAX; memory only (the persistent trail is the climate.status rows in /log)
    this.dsig = new Map(); // zoneId -> last logged "target|status key"
    this.curves = new Map(); // zoneId -> [{t, thermo, ref, target}], one sample per CURVE_STEP_MS, max CURVE_MAX; memory only
  }

  ready() {
    this.isReady = true;
    this.safeTick();
  }

  // resolves when the commands of the last tick are done (tests, evaluate route)
  settle() { return this.inflight; }

  settings() {
    return merge(DEFAULTS, getSetting(this.db, KEY, {}));
  }

  // Input entity ids for the per-state-change filter; dropped whenever the 'climate' setting is written below.
  _inputIds() {
    if (!this._inputSet) this._inputSet = new Set(Object.values(this.settings().inputs));
    return this._inputSet;
  }

  saveSettings(body) {
    const cur = this.settings();
    const next = validateSettings(isObj(body) ? merge(cur, body) : body, this.registry); // deep: a partial body (mode switch, one warner, one input) keeps its siblings
    setSetting(this.db, KEY, next);
    this._inputSet = null;
    this.tick();
    // an awning's protect rule exists only with the storm/frost entity: follow a warner being switched on or off
    const wc = (k) => cur.warners[k].enabled !== next.warners[k].enabled;
    if ((wc('storm') || wc('frost')) && this.shading().length > 0) {
      try { this.regenerateShading(); } catch (err) { this.log(`Climate shading regeneration failed: ${err.message}`, 'err'); }
    }
    // renamed/removed facades: managed shading rules follow (converted rules are never touched)
    if (JSON.stringify(cur.facades) !== JSON.stringify(next.facades) && this.shading().length > 0) {
      try {
        // entries of removed facades are dropped from the stored setting too (a user-supplied unknown facade still throws in saveShading)
        setSetting(this.db, 'climate.shading', this.shading().filter((e) => next.facades.some((f) => f.id === e.facadeId)));
        this.regenerateShading();
      } catch (err) { this.log(`Climate shading regeneration failed: ${err.message}`, 'err'); }
    }
    return Object.defineProperty(this.settings(), 'clamped', { value: next.clamped, enumerable: false });
  }

  // heat/frost/storm: clear a triggered warner; it may trigger again at once while the condition holds
  resetWarner(kind) {
    const st = ['heat', 'frost', 'storm'].includes(kind) && this.warn[kind];
    if (!st || !(st.triggered || st.active)) return { ok: false };
    this.warn[kind] = null;
    this.tick();
    const it = this.itemList.find((i) => i.field === `warning.${kind}`);
    return { ok: true, active: !!(it && it.value) };
  }

  needs() { return needs(this.settings()); }

  suggestions() { return suggestInputs(this.registry); }

  // --- shading preset ---------------------------------------------------------------

  shading() { return getSetting(this.db, 'climate.shading', []); }

  saveShading(body) {
    const clean = shading.validateShading(body, { facades: this.settings().facades, registry: this.registry, groups: this.groups });
    setSetting(this.db, 'climate.shading', clean);
    return this.regenerateShading();
  }

  // Facades + their shading in one atomic save (the facade editor). Both validators run before anything is written,
  // then both settings are written and the managed rules regenerated once (a removed facade loses its shading row and rules).
  // list: [{id?, name, azimuthDeg, shading: null | {shutterEntityIds, ...}}] -> {facades, shading, rules, skipped}
  saveFacades(list) {
    if (!Array.isArray(list) || list.length > 16) throw new Error('facades must be a list of at most 16');
    const ids = sunvent.slugIds(list); // shared with the sunvent areas; throws for a non-object or a missing name
    const facades = [];
    const rows = [];
    list.forEach((f, i) => {
      const id = ids[i];
      facades.push({ id, name: f.name, azimuthDeg: f.azimuthDeg, ...(f.slopeDeg !== undefined && f.slopeDeg !== null ? { slopeDeg: f.slopeDeg } : {}) });
      if (f.shading !== undefined && f.shading !== null) {
        if (!isObj(f.shading)) throw new Error(`facades[${i}].shading must be an object or null`);
        rows.push({ ...f.shading, facadeId: id });
      }
    });
    const next = validateSettings(merge(this.settings(), { facades }), this.registry);
    const clean = shading.validateShading(rows, { facades: next.facades, registry: this.registry, groups: this.groups });
    setSetting(this.db, KEY, next);
    this._inputSet = null;
    setSetting(this.db, 'climate.shading', clean);
    this.tick();
    this.regenerateShading();
    return { facades: this.settings().facades, ...this.shadingView() };
  }

  // Rules generated from the shading setting. Idempotent: an existing managed rule keeps its enabled state, a managed
  // rule that is no longer generated is deleted, a rule of that id WITHOUT managedBy (converted) is never touched.
  // -> {rules: [id], skipped: [{id, reason}]}
  regenerateShading() {
    const sig = (field) => this.registry.idFor('climate', 'signals', 0, field);
    const facades = this.settings().facades;
    const ids = { gain: Object.fromEntries(facades.map((f) => [f.id, sig(`solarGain.${f.id}`)])), summerMode: sig('summerMode'), heatExpected: sig('heatExpected'), storm: sig('warning.storm'), frost: sig('warning.frost'), heat: sig('warning.heat') };
    // first actuator of an awning row (the protect rule only checks that one); a group resolves to its first member
    ids.first = Object.fromEntries(this.shading().map((e) => [e.facadeId, typeof e.shutterEntityIds === 'string' ? (this.groups.get(e.shutterEntityIds) || { members: [] }).members[0] || null : e.shutterEntityIds[0]]));
    const built = shading.buildRules(this.shading(), facades, ids);
    const skipped = [...built.skipped];
    const keep = [];
    const deps = { registry: this.registry, variables: this.variables, groups: this.groups, calendar: this.calendar, notify: this.notify || { getPushUser: () => null, getPushGroup: () => null } };
    for (const draft of built.rules) {
      const existing = this.ruleStore.get(draft.id);
      if (existing && !existing.managedBy) { skipped.push({ id: draft.id, reason: 'converted to a normal rule' }); continue; }
      const v = validateRule(draft, deps);
      if (!v.ok) { skipped.push({ id: draft.id, reason: v.errors.map((e) => `${e.path}: ${e.message}`).join('; ') }); continue; }
      this.ruleStore.save({ ...v.rule, id: draft.id, managedBy: 'climate', enabled: existing ? existing.enabled : false }); // new generated rules start OFF (dry run first, hard rule 3)
      keep.push(draft.id);
    }
    for (const r of this.ruleStore.list()) if (r.managedBy === 'climate' && r.id.startsWith('climate-shade-') && !keep.includes(r.id)) this.ruleStore.delete(r.id);
    this.shadingSkipped = skipped;
    return { rules: keep, skipped };
  }

  // switch "Automatisch fahren" of one facade: only that facade's managed rules, never a converted one. -> number changed, or null (unknown facade)
  setShadingEnabled(facadeId, enabled) {
    if (!this.settings().facades.some((f) => f.id === facadeId)) return null;
    let n = 0;
    const aw = this.shading().some((e) => e.facadeId === facadeId && shading.isObj(e.markise));
    for (const kind of shading.KINDS) {
      if (aw && kind === 'protect' && !enabled) continue; // wind protection of an awning stays on; ON switches all three
      const r = this.ruleStore.get(shading.ruleId(facadeId, kind));
      if (r && r.managedBy === 'climate') { this.ruleStore.setEnabled(r.id, enabled); n++; }
    }
    return n;
  }

  // setting + the generated rules now in the store + what the last regeneration skipped (memory only)
  shadingView() {
    const rules = (this.ruleStore ? this.ruleStore.list() : []).filter((r) => r.managedBy === 'climate').map((r) => ({ id: r.id, name: r.name, enabled: r.enabled }));
    return { shading: this.shading(), rules, skipped: this.shadingSkipped || [] };
  }

  // fills EMPTY inputs once, ever (flag 'climate.autoFilled'; a user who clears them later is not refilled)
  fillIfEmpty() {
    if (getSetting(this.db, 'climate.autoFilled', false)) return false;
    const cur = this.settings();
    if (Object.values(cur.inputs).some(Boolean)) return false;
    const inputs = this.suggestions();
    if (!Object.values(inputs).some(Boolean)) return false; // nothing published yet, try again later
    setSetting(this.db, KEY, validateSettings({ ...cur, inputs }, this.registry));
    this._inputSet = null;
    setSetting(this.db, 'climate.autoFilled', true);
    return true;
  }

  // number or null (entity missing, not present, unavailable or not numeric)
  read(id) {
    const e = id && this.registry.get(id);
    const st = e && e.present ? this.registry.getState(id) : null;
    return st && st.available !== false && typeof st.value === 'number' && Number.isFinite(st.value) ? st.value : null;
  }

  fc(field) {
    const id = this.registry.idFor('forecast', 'open-meteo', 0, field);
    return { id, value: this.read(id), attrs: (id && (this.registry.getState(id) || {}).attrs) || {} };
  }

  // hysteresis step for a persisted signal; value null leaves the state alone
  step(name, value, holds, released, dwellMs, now) {
    if (value === null) return null;
    const prev = this.signalState[name] || null;
    const { state } = hysteresis.step(prev, { holds: holds(value), released: released(value), now, dwellMs });
    this.signalState[name] = state;
    if (!!(prev && prev.active) !== state.active) setSetting(this.db, STATE_KEY, this.signalState); // transitions only; a pending dwell stays in memory
    return state.active;
  }

  tick() {
    const now = this.now();
    const s = this.settings();
    const inp = s.inputs;
    const val = Object.fromEntries(Object.keys(INPUTS).map((k) => [k, this.read(inp[k])]));
    if (this.firstTickAt === null) this.firstTickAt = now;
    for (const [k, v] of Object.entries(val)) if (v !== null) this.seenInputs.add(inp[k]);
    // an input that has not delivered since the start waits up to `min` minutes before it counts as dead
    const waiting = (k, min) => val[k] === null && !this.seenInputs.has(inp[k]) && now - this.firstTickAt < min * 60000;
    const items = [];
    const add = (field, name, capability, unit, value, attrs) => items.push({
      deviceId: 'signals', channelIndex: 0, field, name, capability, unit, room: 'Climate',
      value: value === null || value === undefined ? null : value, available: value !== null && value !== undefined, attrs: attrs || {},
    });
    const tz = this.calendar.timeZone();
    const L = (k, p) => i18n.t(i18n.household(), `climate.sig.${k}`, p); // entity names follow the household language

    // summer mode
    if (inp.outdoorTemperature) {
      const t = val.outdoorTemperature;
      add('summerMode', L('summerMode'), 'signal', '', this.step('summerMode', t, (v) => v > s.summer.onC, (v) => v < s.summer.offC, s.summer.dwellMin * 60000, now));
    }

    // forecast based signals
    const max = this.fc('temperature.maxToday');
    if (max.id) {
      const h = s.heatExpected;
      const hx = HEAT_EXPECTED(h);
      add('heatExpected', L('heatExpected'), 'signal', '', this.step('heatExpected', max.value, hx.holds, hx.released, 0, now));
    }
    const min12 = this.fc('temperature.min12h');
    if (min12.id) {
      const c = s.coldAhead;
      add('coldAhead', L('coldAhead'), 'signal', '', this.step('coldAhead', min12.value, (v) => v < c.minC, (v) => v > c.minC + c.hysteresisK, 0, now), { forecastMinC: min12.value });
    }

    // sun: facade gain, sunshine
    if (inp.solarRadiation) {
      const ghi = val.solarRadiation;
      const loc = this.calendar.location();
      const usable = ghi !== null && loc.fallback !== true;
      const pos = usable ? astro.sunPosition(new Date(now), loc.latitude, loc.longitude) : null;
      for (const f of s.facades) {
        add(`solarGain.${f.id}`, L('solarGain', { facade: f.name }), 'solarRadiation', 'W/m²', pos ? Math.round(facadeGain(ghi, pos.elevation, pos.azimuth, f.azimuthDeg, f.slopeDeg)) : null,
          pos ? { elevation: Math.round(pos.elevation * 10) / 10, azimuth: Math.round(pos.azimuth * 10) / 10 } : {});
      }
      if (ghi !== null) {
        const r = SunshineAccumulator.update(SunshineAccumulator.isSunshineActive(ghi), now, tz, this.sun);
        this.sun = r.state;
        add('sunshine', L('sunshine'), 'signal', '', SunshineAccumulator.isSunshineActive(ghi));
        add('sunshineHours', L('sunshineHours'), 'measurement', 'h', Math.round(r.hours * 100) / 100);
      } else {
        add('sunshine', L('sunshine'), 'signal', '', null);
        add('sunshineHours', L('sunshineHours'), 'measurement', 'h', null);
      }
    }

    // warners
    const w = s.warners;
    const alarm = (field, name, active, st, kind, value, at) => add(field, name, 'alarm', '', active,
      active === null ? {} : { triggerKind: active ? kind : null, triggerValue: active ? value : null, triggeredAtMs: active ? at : null, ...st });
    if (w.heat.enabled && (inp.outdoorTemperature || w.heat.useForecastHigh)) {
      const fcOk = w.heat.useForecastHigh && max.value !== null;
      if (val.outdoorTemperature === null && !fcOk) alarm('warning.heat', L('warning.heat'), null);
      else {
        const r = HeatWarning.update(w.heat, val.outdoorTemperature, fcOk ? { value: max.value, date: max.attrs.date } : null, now, tz, w.heat.forecastTriggerFromTime, this.warn.heat);
        this.warn.heat = r.state;
        alarm('warning.heat', L('warning.heat'), r.active, {}, r.state.triggerKind, r.state.triggerValue, r.state.triggeredAtMs);
      }
    }
    if (w.frost.enabled && inp.outdoorTemperature) {
      if (val.outdoorTemperature === null) alarm('warning.frost', L('warning.frost'), null);
      else {
        const r = FrostWarning.update(w.frost, val.outdoorTemperature, val.outdoorHumidity, now, this.warn.frost);
        this.warn.frost = r.state;
        alarm('warning.frost', L('warning.frost'), r.active, { triggerHumidityPct: r.active ? r.state.triggerHumidityPct : null }, 'frost', r.state.triggerTempC, r.state.triggeredAtMs);
      }
    }
    const windKeys = ['windSpeed', 'windGust', 'windDirection'].filter((k) => inp[k]);
    if (w.storm.enabled && (inp.windSpeed || inp.windGust)) {
      const was = Boolean(this.warn.storm && this.warn.storm.active);
      const pending = windKeys.filter((k) => waiting(k, w.storm.watchdogThresholdMin));
      const sourceStale = windKeys.some((k) => val[k] === null && !pending.includes(k));
      const a = RollingAverage.update(w.storm.averageWindowMinutes, val.windSpeed, now, this.avg);
      this.avg = a.state;
      const r = StormWarning.update(w.storm, val.windGust ?? val.windSpeed, a.average, val.windDirection, this.fc('windSpeed.now').value, sourceStale, now, this.warn.storm);
      this.warn.storm = r.state;
      if (!was && r.active) this.svSay('climate.storm', { kind: r.state.triggerKind, value: r.state.triggerValue ?? '-', missing: windKeys.filter((k) => val[k] === null).join(', ') || '-' });
      if (pending.length && !r.active) alarm('warning.storm', L('warning.storm'), null);
      else alarm('warning.storm', L('warning.storm'), r.active, { triggerSector: r.active ? r.state.triggerSector : null }, r.state.triggerKind, r.state.triggerValue, r.state.triggeredAtMs);
    }
    let staleProvisional = false;
    if (w.stale.enabled) {
      const dead = [];
      for (const [k, id] of Object.entries(inp)) {
        if (!id) continue;
        // no fetchedAt age check (Owner 2026-12-01): forecasts are fetched hourly; a forecast entity goes unavailable by its own staleAfterMin
        if (val[k] === null && !waiting(k, w.stale.thresholdMin)) dead.push(k);
      }
      // a pending start-up wait means 'not dead yet', not 'fine': that false must not arm the alert
      staleProvisional = !dead.length && Object.entries(inp).some(([k, id]) => id && waiting(k, w.stale.thresholdMin));
      if (dead.length && this.staleSince === null) this.staleSince = now;
      if (!dead.length) this.staleSince = null;
      if (Object.values(inp).some(Boolean)) {
        alarm('warning.stale', L('warning.stale'), dead.length > 0, { staleInputs: dead }, 'staleInputs', dead.join(','), this.staleSince);
      }
    }

    const zi = this.zonesStep(items, val, now, s);
    this.itemList = items;
    this.zoneItems = zi.items;
    this.sunItems = this.sunventStep(items, val, now);
    try { this.ventItems = this.ventStep(items, val, now); } catch (err) { this.log(`Climate ventilation failed: ${err.message}`, 'err'); } // the last items stay
    this.lastTickAt = now;
    this._publish();
    this._emitChanged();
    this._warnNotify(items, s, { staleProvisional });
    if (zi.jobs.length) {
      this.inflight = Promise.all(zi.jobs.map((j) => j())).then(() => { this._publish(); this._emitChanged(); })
        .catch((err) => this.log(`Climate command failed: ${err.message}`, 'err'));
    }
    return items;
  }

  _publish() { this.publish([...this.itemList, ...this.zoneItems, ...this.sunItems, ...this.ventItems], { full: true }); }

  _emitChanged() {
    const sig = JSON.stringify([...this.zview].map(([id, v]) => [id, v.status, v.reason]));
    if (sig === this.zsig) return;
    this.zsig = sig;
    this.bus.emit('climate.changed', { zones: this.zonesView() });
  }

  // --- heating zones ------------------------------------------------------------

  zrow(id) {
    return this.db.prepare('SELECT * FROM climate_zone_state WHERE zone_id = ?').get(id)
      || { zone_id: id, last_target: null, last_sent_at: null, status: '', reason: '', updated_at: 0 };
  }

  zsave(id, patch) {
    const r = { ...this.zrow(id), ...patch, updated_at: this.now() };
    this.db.prepare(`INSERT INTO climate_zone_state (zone_id, last_target, last_sent_at, status, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(zone_id) DO UPDATE SET last_target = excluded.last_target, last_sent_at = excluded.last_sent_at, status = excluded.status, reason = excluded.reason, updated_at = excluded.updated_at`)
      .run(id, r.last_target, r.last_sent_at, r.status, r.reason, r.updated_at);
  }

  validateZone(body) { return validateZone(body, { registry: this.registry, calendar: this.calendar }); }

  // store adapter for crud(): save also makes the pause variable (once, never deleted with the zone)
  zoneApi() {
    return {
      list: () => this.zoneStore.list(),
      get: (id) => this.zoneStore.get(id),
      save: (z) => {
        const saved = this.zoneStore.save(z);
        const pid = pauseId(saved.id);
        const v = this.variables.get(pid);
        const name = `Climate pause: ${saved.name}`;
        if (!v) this.variables.save({ id: pid, name, type: 'boolean', value: false });
        else if (v.name !== name) this.variables.save({ ...v, name, value: v.raw });
        this.tick();
        return saved;
      },
      delete: (id) => { this.zoneStore.delete(id); this.backoff.delete(id); this.sent.delete(id); this._learnDrop(id); this.tick(); },
    };
  }

  zonesView() {
    return this.zoneStore.list().map((z) => {
      const v = this.zview.get(z.id) || {};
      const warnings = [];
      for (const id of z.setpointEntityIds) {
        const st = this.registry.getState(id);
        if (st && st.attrs && st.attrs.controlMode === 'AUTOMATIC') warnings.push(`${(this.registry.get(id) || {}).alias || (this.registry.get(id) || {}).name || id}: the HCU's own heating profile (AUTOMATIC) also changes the setpoint`);
      }
      const lang = i18n.household();
      const tz = this.calendar.timeZone();
      return { ...z, entityId: this.registry.idFor('climate', `zone:${z.id}`, 0, 'state'), target: v.target ?? null, level: v.level ?? null,
        status: v.status || '', reason: v.reason || '', detail: v.detail || '', actualC: v.actualC ?? null, lead: v.lead || null, stove: v.stove || null, refInfo: v.refInfo || null, nextMs: v.nextMs ?? null, decision: v.decision || '', pause: v.pause || null, warnings,
        why: v.why || null, statusWhy: v.statusWhy || null, reasonText: climateText(v.why, lang, tz), statusText: statusText(v.statusWhy, lang, tz) };
    });
  }

  // --- learned lead time (lib/climate/learn.js) ----------------------------------------

  _learnDrop(id) {
    this.learnRt.delete(id);
    const st = getSetting(this.db, LEARN_KEY, { zones: {} });
    if (st.zones && st.zones[id]) { delete st.zones[id]; setSetting(this.db, LEARN_KEY, st); }
  }

  // forget what this zone learned (phases and latch); false = unknown zone
  learnReset(id) {
    if (!this.zoneStore.get(id)) return false;
    this._learnDrop(id);
    this.tick();
    return true;
  }

  // Conditions under which a heat-up says nothing about the room (c.comp = this tick's compStep result).
  disturbances(z, c) {
    const r = [];
    if (c.windowOpenSinceMs != null) r.push('window');
    if (c.lease) r.push('manual');
    if (c.pause) r.push('pause');
    if (c.summerMode === true) r.push('summer');
    if (c.mode === 'away') r.push('away');
    if (c.comp && c.comp.suspected) r.push('stove'); // a stove heats the thermostat's room unevenly
    if (c.comp && (c.comp.active || c.comp.compK > 0)) r.push('compensation');
    return r;
  }

  // Steps the phase tracker with the live states and works out the lead. -> {leadMs: number|undefined (undefined = today's manual lead), view}
  // c: {now, tz, region, profiles, dayOf, live, attrs, lease, pause, windowOpenSinceMs, summerMode, outdoorC, mode, fminC}
  _lead(z, c) {
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const sp = c.live.length ? num(c.live[0].st.value) : null;
    const tc = num(c.attrs.actualTemperature) ?? this.read(z.temperatureEntityId);
    const store = getSetting(this.db, LEARN_KEY, { zones: {} });
    const ent = (store.zones || {})[z.id] || { phases: [], latch: null };
    let dirty = false;
    const rt = this.learnRt.get(z.id) || { open: null, prevSp: null };
    const r = learn.step(rt.open, { now: c.now, tc, sp, prevSp: rt.prevSp, outdoorC: num(c.outdoorC), disturbed: this.disturbances(z, c).length > 0 });
    this.learnRt.set(z.id, { open: r.open, prevSp: sp });
    if (r.phase) { ent.phases = learn.addPhase(ent.phases, r.phase); dirty = true; }
    const b = learn.band(num(c.outdoorC));
    const rr = learn.robustRate(ent.phases, b);
    const boost = coldBoost(z.coldBoost, c.fminC);
    const L = rr ? learn.leadMin({ comfortC: z.setpoints.comfort + boost, tempC: tc ?? z.setpoints.eco, rateKh: rr.rateKh, capMin: z.leadMin }) : null;
    const next = levelAt(z, c.profiles, c.now, c.tz, c.region, 0, c.dayOf).nextComfortMs;
    let leadMs;
    if (z.learnLead && rr && tc !== null && L) {
      if (ent.latch && c.now > ent.latch.forMs) { ent.latch = null; dirty = true; }
      leadMs = Math.round(L.applied * 60000);
      // latch: once pre-heating began, the lead for this comfort switch never shrinks (the room warming up would shorten L and flap the switch)
      if (ent.latch && ent.latch.forMs === next) leadMs = Math.max(leadMs, ent.latch.leadMs);
      if (next !== null && c.now >= next - leadMs && !(ent.latch && ent.latch.forMs === next && ent.latch.leadMs === leadMs)) { ent.latch = { forMs: next, leadMs }; dirty = true; }
    }
    if (dirty) { store.zones = { ...store.zones, [z.id]: ent }; setSetting(this.db, LEARN_KEY, store); }
    const appliedMs = leadMs !== undefined ? leadMs : effectiveLeadMs(z, boost);
    const view = {
      source: leadMs !== undefined ? 'learned' : 'manual', min: Math.round(appliedMs / 60000), rateKh: rr ? Math.round(rr.rateKh * 100) / 100 : null,
      n: rr ? rr.n : learn.countIn(ent.phases, b), need: learn.NEED, band: b, learnedMin: L ? Math.round(L.raw) : null, capMin: z.leadMin,
      needOutdoor: num(c.outdoorC) === null, preheatFromMs: next !== null && appliedMs > 0 ? next - appliedMs : null,
    };
    return { leadMs, view };
  }

  // Manual hold ends at once: release the leases and forget last_target so the next tick commands.
  resume(id) {
    const z = this.zoneStore.get(id);
    if (!z) return false;
    for (const e of z.setpointEntityIds) this.arbiter.release(e);
    this.zsave(id, { last_target: null });
    this.backoff.delete(id);
    this.sent.delete(id);
    this.tick();
    return true;
  }

  // rule that set the pause variable: newest fired writer rule, with its note or the passing trace entries
  pauseInfo(zoneId, pv) {
    let best = null;
    if (this.ruleStore) {
      const pid = pauseId(zoneId);
      for (const r of this.ruleStore.cachedList()) { // read-only here
        const acts = (r.branches || []).flatMap((b) => b.actions || []).concat(r.actions || []);
        if (!acts.some((a) => a.type === 'variable' && a.varId === pid && String(a.value) === 'true')) continue;
        const row = this.ruleStore.queryLog({ ruleId: r.id, verdict: 'fired', limit: 1, count: false }).rows[0];
        if (row && (!best || row.ts > best.row.ts)) best = { r, row };
      }
    }
    if (!best) return { ruleName: null, sinceMs: pv.updated, why: '', note: '' };
    const why = best.r.note || (best.row.trace || []).filter((t) => t.verdict === 'OK' && t.scope !== 'Ergebnis').map((t) => `${t.text} — ${t.fact}`).join('; ');
    return { ruleName: best.r.name, sinceMs: best.row.ts, why, note: best.r.note || '' };
  }

  presenceAbsentSince(id) {
    if (!id) return null;
    let present;
    let since;
    if (id.startsWith('var:')) {
      const v = this.variables && this.variables.get(id.slice(4));
      if (!v) return null;
      present = v.value === true || v.value === 1 || v.value === 'true';
      since = v.updated;
    } else {
      const st = this.registry.getState(id);
      if (!st || st.available === false) return null;
      present = st.value === true || st.value === 'PRESENT' || (typeof st.value === 'number' && st.value > 0);
      since = st.ts;
    }
    return present ? null : since;
  }

  zonesStep(items, val, now, s) {
    const zones = this.zoneStore.list();
    const out = { items: [], jobs: [] };
    this.watch = new Set();
    const prevView = this.zview;
    this.zview = new Map();
    if (!zones.length) return out;
    const tz = this.calendar.timeZone();
    const region = s.holidayAs === 'sunday' ? this.calendar.settings().holidays.region : '';
    const profiles = this.calendar.timeProfilesById();
    const cs = this.calendar.settings().holidays;
    const evs = this.calendar.calendarEventsById();
    const dayOf = (d) => ({ public: isPublicHoliday(d, cs.region, cs.includeChristmasEveAndNewYearsEve), school: schoolHolidayOn(d, evs).on });
    const summer = items.find((i) => i.field === 'summerMode');
    const summerMode = summer && summer.available ? summer.value : null;
    const fminC = this.fc('temperature.min12h').value;
    const valves = [];
    const L = (k, p) => i18n.t(i18n.household(), `climate.sig.${k}`, p);
    const time = (ms) => hhmm(ms, tz);
    const resumeText = (d) => (d.nextMs ? `Climate resumes at ${time(d.nextMs)}` : 'Climate resumes at its next change');

    for (const z of zones) {
      for (const id of [...z.setpointEntityIds, ...z.windowEntityIds, z.temperatureEntityId, z.presenceEntityId]) if (id && !id.startsWith('var:')) this.watch.add(id);
      const ents = z.setpointEntityIds.map((id) => ({ id, e: this.registry.get(id), st: this.registry.getState(id) }));
      const live = ents.filter((x) => x.e && x.e.present && x.st && x.st.available !== false);
      const attrs = live.length ? live[0].st.attrs || {} : {};
      for (const x of live) if (typeof (x.st.attrs || {}).valvePosition === 'number') valves.push(x.st.attrs.valvePosition);
      const lease = (this.arbiter && ents.map((x) => this.arbiter.getLease(x.id)).find(Boolean)) || null;
      const pv = this.variables && this.variables.get(pauseId(z.id));
      const pause = pv && pv.value === true ? this.pauseInfo(z.id, pv) : null;
      const open = z.windowEntityIds.map((id) => this.registry.getState(id))
        .filter((st) => st && st.available !== false && ['OPEN', 'TILTED'].includes(String(st.value).toUpperCase())).map((st) => st.ts);
      const openSince = open.length ? Math.min(...open) : null;
      let comp = null;
      if (z.reference) {
        const st = this.compRt.get(z.id) || {};
        this.compRt.set(z.id, st);
        comp = compStep(st, { now, cfg: z.reference, thermo: typeof attrs.actualTemperature === 'number' ? attrs.actualTemperature : null, ref: this.read(z.reference.entityId), summerMode });
        this.watch.add(z.reference.entityId);
      } else this.compRt.delete(z.id);
      const ld = this._lead(z, { comp, now, tz, region, profiles, dayOf, live, attrs, lease, pause, windowOpenSinceMs: openSince, summerMode, outdoorC: val.outdoorTemperature, mode: z.mode || s.mode, fminC });
      const d = desired(z, {
        nowMs: now, tz, region, profiles, dayOf, mode: s.mode, leadMs: ld.leadMs, compK: comp ? comp.compK : 0,
        setpoint: { available: live.length > 0, value: live.length ? live[0].st.value : null, min: attrs.minTemperature, max: attrs.maxTemperature },
        lease, pause, summerMode, outdoorC: val.outdoorTemperature,
        windowOpenSinceMs: openSince,
        presenceAbsentSinceMs: this.presenceAbsentSince(z.presenceEntityId), fminC,
      });
      const row = this.zrow(z.id);
      const prev = prevView.get(z.id);
      let status;
      let statusWhy; // language-neutral twin of `status`: {key, p}, keys wouldSet set manual starting sending hcu unavailable partly changedByRule changedAtDevice
      const detail = pause ? pause.why : '';
      if (d.status === 'unavailable') { status = 'unavailable'; statusWhy = { key: 'unavailable', p: {} }; }
      else if (d.status === 'manual') {
        status = 'manual hold';
        statusWhy = { key: 'manual', p: {} };
        this.sent.delete(z.id);
        if (row.last_target !== null) this.zsave(z.id, { last_target: null }); // re-assert once the hold ends
      } else if (!s.enabled) { status = `would set ${f1(d.target)} °C`; statusWhy = { key: 'wouldSet', p: { target: d.target } }; }
      else if (!this.isReady) { status = 'starting'; statusWhy = { key: 'starting', p: {} }; }
      else if (row.last_target === d.target) {
        status = `set ${f1(d.target)} °C`;
        statusWhy = { key: 'set', p: { target: d.target } };
        const differs = live.some((x) => typeof x.st.value === 'number' && Math.abs(x.st.value - row.last_target) > 0.01);
        if (differs && row.last_sent_at !== null && now - row.last_sent_at > CHANGED_GRACE_MS) {
          const newer = this.arbiter.history({ entityId: live[0].id, limit: 5 })
            .filter((r) => r.source !== 'climate' && r.createdAt > row.last_sent_at && r.status !== 'skipped' && r.status !== 'failed');
          const byRule = newer.find((r) => r.source === 'rule' || r.source === 'scene');
          if (byRule) {
            const rule = byRule.source === 'rule' ? this.ruleStore && this.ruleStore.get(byRule.actor) : null;
            status = `Changed by ${byRule.source} “${rule ? rule.name : byRule.actor}”; ${resumeText(d)}`;
            statusWhy = { key: 'changedByRule', p: { source: byRule.source, name: rule ? rule.name : byRule.actor, nextMs: d.nextMs } };
          } else if (!newer.length) { status = `Changed at the thermostat; ${resumeText(d)}`; statusWhy = { key: 'changedAtDevice', p: { nextMs: d.nextMs } }; }
        }
      } else if (this.busy.has(z.id)) { status = prev ? prev.status : 'sending'; statusWhy = prev ? prev.statusWhy : { key: 'sending', p: {} }; }
      else if ((this.backoff.get(z.id) || { nextTryAt: 0 }).nextTryAt > now) { status = 'HCU not reachable'; statusWhy = { key: 'hcu', p: {} }; }
      else {
        const p = this.sent.get(z.id);
        const done = p && p.target === d.target ? p.ids : new Set();
        const todo = live.map((x) => x.id).filter((id) => !done.has(id));
        const got = z.setpointEntityIds.filter((id) => done.has(id)).length;
        // all covered with nothing left to send (the missing thermostat was removed from the zone): sendZone closes it
        if (!todo.length && got < z.setpointEntityIds.length) ({ status, statusWhy } = partly(d.target, got, z.setpointEntityIds.length));
        else {
          status = 'sending'; statusWhy = { key: 'sending', p: {} };
          out.jobs.push(() => this.sendZone(z, d, todo));
        }
      }
      this.zview.set(z.id, { target: d.target, level: d.level, status, statusWhy, reason: d.reason, why: d.why, detail, nextMs: d.nextMs, decision: d.status, lead: ld.view, stove: comp ? { suspected: comp.suspected, untilMs: comp.suspectUntilMs } : null,
        refInfo: comp ? { available: comp.diffK !== null, diffK: comp.diffK === null ? null : Math.round(comp.diffK * 10) / 10, compK: comp.compK, active: comp.active, always: z.reference.always } : null, pause: pause ? { ruleName: pause.ruleName, sinceMs: pause.sinceMs, note: pause.note } : null });
      this.zview.get(z.id).actualC = this._dash(z, d, statusWhy, attrs, comp, now);
      if (row.status !== status && this.isReady) this._problem(z, status); // before the first HCU snapshot every zone looks unavailable: no false alert
      if (row.status !== status || row.reason !== d.reason) this.zsave(z.id, { status, reason: d.reason });
      const cur = this.read(z.temperatureEntityId) ?? (typeof attrs.actualTemperature === 'number' ? attrs.actualTemperature : null);
      out.items.push({
        deviceId: `zone:${z.id}`, channelIndex: 0, field: 'state', name: `Climate ${z.name}`, capability: 'mode', unit: '', room: 'Climate',
        value: d.level || d.status, available: true, attrs: { target: d.target, reason: d.reason, status, currentTemperature: cur },
      });
    }
    for (const m of [this.curves, this.dsig]) for (const id of [...m.keys()]) if (!zones.some((z) => z.id === id)) m.delete(id);
    const demand = valves.length ? Math.round(valves.reduce((a, b) => a + b, 0) / valves.length * 100) : null;
    items.push({ deviceId: 'signals', channelIndex: 0, field: 'heatingDemand', name: L('heatingDemand'), capability: 'measurement', unit: '%', room: 'Climate',
      value: demand, available: demand !== null, attrs: {} });
    return out;
  }

  // Dashboard bookkeeping (memory only): a log entry when a zone's (target, status key) changes, one curve sample per 5 min.
  _dash(z, d, statusWhy, attrs, comp, now) {
    const key = `${d.target}|${statusWhy.key}`;
    if (!['sending', 'starting'].includes(statusWhy.key) && this.dsig.get(z.id) !== key) {
      this.dsig.set(z.id, key);
      this.dlog.unshift({ at: now, zoneId: z.id, name: z.name, target: d.target, why: d.why, statusWhy });
      if (this.dlog.length > LOG_MAX) this.dlog.length = LOG_MAX;
    }
    const thermo = this.read(z.temperatureEntityId) ?? (typeof attrs.actualTemperature === 'number' ? attrs.actualTemperature : null);
    const arr = this.curves.get(z.id) || [];
    if (!arr.length || now - arr[arr.length - 1].t >= CURVE_STEP_MS) {
      arr.push({ t: now, thermo: thermo ?? null, ref: z.reference ? this.read(z.reference.entityId) : null, target: d.target ?? null });
      if (arr.length > CURVE_MAX) arr.shift();
      this.curves.set(z.id, arr);
    }
    return thermo;
  }

  // Everything the /climate overview needs beyond zonesView(): season, outside temperature, log (text in the household language), curves, hints.
  dashboard() {
    const lang = i18n.household();
    const tz = this.calendar.timeZone();
    const s = this.settings();
    const sm = this.itemList.find((i) => i.field === 'summerMode');
    const outdoorSet = Boolean(s.inputs.outdoorTemperature);
    return {
      season: sm && sm.available ? (sm.value ? 'summer' : 'heating') : 'unknown',
      outdoorC: this.read(s.inputs.outdoorTemperature),
      log: this.dlog.map((e) => ({ at: e.at, zoneId: e.zoneId, name: e.name, target: e.target, reasonText: climateText(e.why, lang, tz), statusText: statusText(e.statusWhy, lang, tz) })),
      tz,
      curves: Object.fromEntries(this.curves),
      hints: hints({ zones: this.zonesView(), outdoorSet }),
    };
  }

  // One command per setpoint entity. Stored (last_target) only when every thermostat of the zone got the target; a failure backs off 1, 2, 4 .. 15 min.
  async sendZone(z, d, entityIds) {
    this.busy.add(z.id);
    let ok = true;
    let skipped = false;
    const sentNow = [];
    try {
      for (const entityId of entityIds) {
        let r;
        try { r = await this.arbiter.command({ entityId, value: d.target, source: 'climate', actor: z.name, reason: d.reason }); } catch (err) { r = { status: 'failed', reason: err.message }; }
        if (r.status === 'skipped') skipped = true;
        else if (r.status === 'failed') ok = false;
        else sentNow.push(entityId);
      }
      const v = this.zview.get(z.id);
      if (skipped) { if (v) { v.status = 'manual hold'; v.statusWhy = { key: 'manual', p: {} }; } return; }
      const p = this.sent.get(z.id);
      const done = new Set(p && p.target === d.target ? p.ids : []);
      sentNow.forEach((id) => done.add(id));
      const got = z.setpointEntityIds.filter((id) => done.has(id)).length;
      if (!ok || got < z.setpointEntityIds.length) {
        this.sent.set(z.id, { target: d.target, ids: done });
        // some got the new target, so an older full send no longer holds: when the target goes back to it, it must be sent again
        if (sentNow.length) this.zsave(z.id, { last_target: null });
      }
      if (!ok) {
        const fails = ((this.backoff.get(z.id) || {}).fails || 0) + 1;
        this.backoff.set(z.id, { fails, nextTryAt: this.now() + Math.min(2 ** (fails - 1), 15) * 60000 });
        if (v) { v.status = 'HCU not reachable'; v.statusWhy = { key: 'hcu', p: {} }; }
      } else if (got < z.setpointEntityIds.length) {
        // Partial zone (some thermostats unavailable): last_target stays unset so the missing one is sent when it is back,
        // and never claim a full send (the "Changed at the thermostat" check needs last_target).
        this.backoff.delete(z.id);
        if (v) Object.assign(v, partly(d.target, got, z.setpointEntityIds.length));
      } else {
        this.sent.delete(z.id);
        this.backoff.delete(z.id);
        this.zsave(z.id, { last_target: d.target, last_sent_at: this.now() });
        if (v) { v.status = `set ${f1(d.target)} °C`; v.statusWhy = { key: 'set', p: { target: d.target } }; }
      }
      if (v) { this._problem(z, v.status); this.zsave(z.id, { status: v.status, reason: v.reason }); }
    } finally { this.busy.delete(z.id); }
  }

  // Opt-in push (warners.<kind>.notify) on a false -> true edge of the alarm. null (no data) neither arms nor fires, so
  // active -> null -> active is no new edge; the first tick only records. Skipped while an enabled rule already pushes this warning.
  _warnNotify(items, s, { staleProvisional }) {
    for (const kind of ['heat', 'frost', 'storm', 'stale']) {
      const item = items.find((x) => x.field === `warning.${kind}`);
      if (!item) { delete this.warnSeen[kind]; continue; }
      const value = item.value;
      if (value === null) continue;
      if (kind === 'stale' && staleProvisional && value === false) continue;
      const was = this.warnSeen[kind];
      this.warnSeen[kind] = value;
      if (was !== false || value !== true) continue;
      if (s.warners[kind].notify !== true || !this.notify || typeof this.notify.alert !== 'function') continue;
      if (this.ruleStore && warnRules(this.ruleStore, this.warnerEntity(kind)).some((r) => r.enabled === true)) continue;
      const bodyKey = kind === 'storm' ? (item.attrs && item.attrs.triggerKind === 'staleData' ? 'bodyStormStale' : 'bodyStorm') : kind === 'heat' ? 'bodyHeat' : kind === 'frost' ? 'bodyFrost' : 'bodyStale';
      this.notify.alert('weather.warning', { ...eventMsg('weather.warning', {}, bodyKey), cooldownKey: `weather.warning.${kind}` });
    }
  }

  // Alert once per problem episode: a retry goes problem -> 'sending' -> problem, which is the same episode.
  // ponytail: episodes and the alert cooldown are in memory (a restart may repeat one alert); the cooldown is per key, so a second zone failing within 30 minutes stays silent.
  _problem(z, after) {
    if (!PROBLEM.has(after)) { if (after !== 'sending') this.problemZones.delete(z.id); return; }
    if (this.problemZones.has(z.id) || !this.notify || typeof this.notify.alert !== 'function') return;
    this.problemZones.add(z.id);
    this.notify.alert('climate.problem', { ...eventMsg('climate.problem', { zone: z.name }, after === 'unavailable' ? 'bodyUnavailable' : 'bodyHcu'), url: '/#/climate' });
  }

  // --- sun & ventilation (lib/climate/sunvent.js, docs/automation.md) ---------------------

  sunvent() {
    const c = { ...sunvent.DEFAULTS, ...getSetting(this.db, SV_KEY, {}) };
    c.areas = (c.areas || []).map((a) => ({ ...sunvent.AREA_DEFAULTS, ...a }));
    return c;
  }

  // whole list, atomic (400 writes nothing). A saved area keeps its latches (resetting them would open the shutters);
  // a removed area loses its state at the next step.
  saveSunvent(body) {
    const clean = sunvent.validateSunvent(body, { facades: this.settings().facades, registry: this.registry });
    const before = this.sunvent().areas;
    setSetting(this.db, SV_KEY, clean);
    this.svConfigLog(before, this.sunvent().areas);
    this.tick();
    return this.sunventView();
  }

  // Runs after zonesStep (which empties this.watch). Returns the area items for the same full publish.
  sunventStep(items, val, now) {
    const cfg = this.sunvent();
    for (const id of [...this.svRt.keys()]) if (!cfg.areas.some((a) => a.id === id)) this.svRt.delete(id);
    for (const id of [...this.svLog.ring.keys(), ...this.svLog.curve.keys()]) if (!cfg.areas.some((a) => a.id === id)) this.svLog.drop(id); // a removed area loses ring and curve
    this.svView = new Map();
    this.svEntries = []; // this tick's journal entries (also in the ring of this.svLog)
    const first = !this.svBooted;
    this.svBooted = true;
    this.svLage = null;
    if (!cfg.areas.length) {
      if (Object.keys(this.svState.areas || {}).length) { // the last area was removed: its state goes with it
        this.svState = { areas: {}, warmDay: this.svState.warmDay || { on: false } };
        this.svSaved = JSON.stringify(this.svState);
        setSetting(this.db, SV_STATE_KEY, this.svState);
      }
      return [];
    }
    const s = this.settings();
    const loc = this.calendar.location();
    const ghi = val.solarRadiation;
    const date = astro.localDate(new Date(now), loc.timeZoneId);
    const he = items.find((i) => i.field === 'heatExpected');
    const L = (k, p) => i18n.t(i18n.household(), `climate.sig.${k}`, p);
    const lg = sunvent.lage({
      maxToday: this.fc('temperature.maxToday').value, heatExpected: Boolean(he && he.available && he.value === true),
      summer: seasonOf(date.month, this.calendar.settings().seasons) === 'summer', warmDay: this.svState.warmDay, warmDayC: cfg.warmDayC, now,
    });
    const cloud = this.fc('cloudCover.now').value;
    const maxToday = this.fc('temperature.maxToday').value;
    const lage = { W: lg.W, maxToday, src: maxToday === null || maxToday === undefined ? 'calendar' : 'forecast' };
    const out = [];
    const areas = {};
    const hl = i18n.household();
    const tz = this.calendar.timeZone();
    const dayKey = `${date.year}-${date.month}-${date.day}`;
    const agg = { data: new Map(), dataBack: new Map() }; // cause -> area names: one line per cause and tick
    const restored = [];
    for (const a of cfg.areas) {
      for (const id of [a.roomEntityId, a.temperatureEntityId]) if (id) this.watch.add(id);
      let rt = this.svRt.get(a.id);
      if (!rt) {
        const saved = (this.svState.areas || {})[a.id];
        rt = { st: { ...sunvent.newState(), ...saved }, dec: null };
        this.svRt.set(a.id, rt);
        if (first && saved) { // a start: the ring begins with what was taken over
          this.svLog.add(a.id, { at: now, area: a.id, kind: 'restore', stage: rt.st.stage || 0, useSun: Boolean(rt.st.useSun), key: null, facts: [] });
          restored.push(a.name);
        }
      }
      const fac = s.facades.find((f) => f.id === a.facadeId);
      const S = this.read(a.roomEntityId);
      const rHeat = S === null ? null : (this.registry.getState(a.roomEntityId).attrs || {}).actualTemperature;
      const rCool = a.temperatureEntityId ? this.read(a.temperatureEntityId) : (typeof rHeat === 'number' ? rHeat : null);
      const ev = sunvent.evaluateArea(rt, a, { now, pos: sunvent.posAt(loc), doy: sunvent.dayOfYear(date), facAz: fac ? fac.azimuthDeg : null, ghi, fallback: loc.fallback === true, cloudPct: cloud, lage, rHeat, rCool, S });
      const r = ev.r;
      this.svLog.point(a.id, now, rt.st.stage, r.beam);
      for (const e of ev.entries) {
        this.svEntries.push({ area: a.id, ...e });
        this.svLog.add(a.id, { area: a.id, ...e });
        // the lasting trace: events only, texts in the household language, never an id (docs/sunvent-explain-sim-spec.md section 3)
        if (e.kind === 'decision') {
          const v = this.svLog.allow(a.id, dayKey);
          if (v === 'ok') this.svSay('sunvent.decision', { area: a.name, from: e.from, to: e.to, why: e.key, text: sunventText.render(e, hl, tz).slice(0, 400) });
          else if (v === 'cap') this.svSay('sunvent.capped', { area: a.name });
        } else if (e.kind === 'data') {
          const cause = r.p && r.p.cause === 'location' ? 'location' : 'radiation';
          rt.cause = cause;
          agg.data.set(cause, [...(agg.data.get(cause) || []), a.name]);
        } else if (e.kind === 'dataBack') {
          const cause = rt.cause || 'radiation';
          agg.dataBack.set(cause, [...(agg.dataBack.get(cause) || []), a.name]);
        } else if (e.kind === 'room') this.svSay('sunvent.room', { area: a.name });
      }
      this.svView.set(a.id, { ...ev.view, expl: ev.expl });
      const attrs = ev.attrs;
      const room = (this.registry.get(a.roomEntityId) || {}).room || 'Climate';
      const base = { channelIndex: 0, unit: '', room, available: r.available, attrs };
      out.push({ ...base, deviceId: `area:${a.id}`, field: 'stage', name: L('sunvent.stage', { area: a.name }), capability: 'measurement', value: rt.st.stage });
      out.push({ ...base, deviceId: `area:${a.id}`, field: 'useSun', name: L('sunvent.useSun', { area: a.name }), capability: 'signal', value: Boolean(rt.st.useSun) });
      areas[a.id] = sunvent.persist(rt.st);
    }
    for (const kind of ['data', 'dataBack']) {
      for (const [cause, names] of agg[kind]) {
        const areasText = names.join(', ');
        this.svSay(`sunvent.${kind}`, { cause, areas: areasText, text: i18n.t(hl, `sunvent.log.${kind}.${cause}`, { areas: areasText }).slice(0, 400) });
      }
    }
    if (restored.length) this.svSay('sunvent.restored', { areas: restored.join(', ') });
    this.svLage = lg.W;
    this.svState = { areas, warmDay: { on: lg.warmDay.on } };
    const j = JSON.stringify(this.svState);
    if (j !== this.svSaved) { setSetting(this.db, SV_STATE_KEY, this.svState); this.svSaved = j; } // transitions only
    return out;
  }

  svSay(code, params) {
    const hl = i18n.household();
    this.log(i18n.t(hl, `log.code.${code}`, params), 'info', { code, params });
  }

  // GET /api/v1/climate/sunvent/log?area=&kind=&since=&limit= -> {status, body}; bad input is 400 with a path, an unknown area 404
  sunventLog(q) {
    const lang = i18n.household();
    const tz = this.calendar.timeZone();
    return this.logQuery(q, {
      param: 'area', known: this.sunvent().areas, kinds: SV_KINDS, log: this.svLog,
      row: (e) => ({ at: e.at, kind: e.kind, from: e.from ?? null, to: e.to ?? null, stage: e.stage, key: e.key, text: sunventText.render(e, lang, tz) }),
    });
  }

  // GET /api/v1/climate/sunvent/vents/log?vent=&kind=&since=&limit= (same rules, the ventilation ring)
  ventLog(q) {
    const lang = i18n.household();
    const tz = this.calendar.timeZone();
    return this.logQuery(q, {
      param: 'vent', known: this.vents().vents, kinds: VT_KINDS, log: this.vtLog,
      row: (e) => ({ at: e.at, kind: e.kind, from: e.from ?? null, to: e.to ?? null, level: e.level, key: e.key, text: sunventText.renderVent(e, lang, tz) }),
    });
  }

  // the shared part of both log routes (param = the id parameter, known = the saved areas, row = one API entry)
  logQuery(q, { param, known, kinds: allowed, log, row }) {
    const bad = (path) => ({ status: 400, body: { error: `invalid ${path}`, path } });
    const area = q.get(param);
    if (!area || !known.some((a) => a.id === area)) return { status: 404, body: { error: 'unknown area' } };
    let kinds = null;
    if (q.get('kind')) {
      kinds = new Set(q.get('kind').split(','));
      if (![...kinds].every((k) => allowed.includes(k))) return bad('kind');
    }
    let since = 0;
    if (q.get('since') !== null) { since = Number(q.get('since')); if (q.get('since') === '' || !Number.isFinite(since) || since < 0) return bad('since'); }
    let limit = 200;
    if (q.get('limit') !== null) { limit = Number(q.get('limit')); if (!Number.isInteger(limit) || limit < 1 || limit > 200) return bad('limit'); }
    const entries = log.list(area, { kinds, since, limit }).map(row);
    return { status: 200, body: { entries, curve: log.curve.get(area) || [], tz: this.calendar.timeZone() } };
  }

  // saving writes a 'config' entry per changed area: 'old -> new', entities by name (never by id)
  svConfigLog(before, after) {
    const hl = i18n.household();
    const now = this.now();
    const nameOf = (id) => (id ? (() => { const e = this.registry.get(id); return e ? e.alias || e.name : '?'; })() : '-');
    const show = (k, v) => (k === 'roomEntityId' || k === 'temperatureEntityId' ? nameOf(v) : v === null || v === undefined || v === '' ? '-' : typeof v === 'boolean' ? (v ? '✓' : '✗') : String(v).slice(0, 40));
    for (const a of after) {
      const old = before.find((x) => x.id === a.id);
      if (!old) continue; // a new area has nothing to compare; its ring starts with its first event
      const changes = Object.keys(a).filter((k) => k !== 'id' && JSON.stringify(a[k]) !== JSON.stringify(old[k])).map((k) => `${i18n.t(hl, `sunvent.f.${k}`)}: ${show(k, old[k])} -> ${show(k, a[k])}`);
      if (!changes.length) continue;
      this.svLog.add(a.id, { at: now, area: a.id, kind: 'config', stage: 0, key: null, facts: [], changes });
      this.svSay('sunvent.config', { area: a.name, changes: changes.join('; ').slice(0, 300) });
    }
  }

  // GET view: the setting, per area the frozen decision plus live numbers (API only), entity ids
  sunventView() {
    const lang = i18n.household();
    const n = (v) => (typeof v === 'number' ? i18n.fmtNumber(lang, Math.round(v * 10) / 10) : '?');
    const cfg = this.sunvent();
    const tz = this.calendar.timeZone();
    return {
      settings: cfg, defaults: { ...sunvent.AREA_DEFAULTS }, timeZone: this.calendar.timeZone(),
      areas: cfg.areas.map((a) => {
        const { expl, ...v } = (this.svView && this.svView.get(a.id)) || {};
        const w = v.why;
        return {
          id: a.id, name: a.name, entityIds: { stage: this.registry.idFor('climate', `area:${a.id}`, 0, 'stage'), useSun: this.registry.idFor('climate', `area:${a.id}`, 0, 'useSun') },
          ...(expl ? v : { stage: 0, available: false, useSun: false, why: { key: 'noData', p: {} }, beam: null, elevDeg: null, azimDeg: null, rHeat: null, rCool: null, S: null, lage: null, cloudPct: null, pending: null }),
          whyText: w ? i18n.t(lang, `climate.sig.sunvent.why.${w.key}`, { c: n(w.p.c), s: n(w.p.s), r: n(w.p.r) }) : '',
          explainText: expl ? sunventText.render(expl, lang, tz) : '', // the current state incl. why not (whyText stays: the frozen main sentence)
          rules: this.sunventUsers([this.registry.idFor('climate', `area:${a.id}`, 0, 'stage'), this.registry.idFor('climate', `area:${a.id}`, 0, 'useSun')]),
        };
      }),
      facades: this.settings().facades.map((f) => ({ id: f.id, name: f.name })),
      conflicts: this.sunventConflicts(),
      missing: this.sunventMissing(cfg),
      vent: this.ventView(cfg),
      warners: { storm: Boolean(this.warnerEntity('storm')), frost: Boolean(this.warnerEntity('frost')) }, // only for the starter-rule dialog
    };
  }

  // the ventilation part of the GET view: settings, per area the frozen decision plus live numbers (API only), entity ids
  ventView() {
    const lang = i18n.household();
    const tz = this.calendar.timeZone();
    const n = (v) => (typeof v === 'number' ? i18n.fmtNumber(lang, Math.round(v * 10) / 10) : '?');
    const vc = this.vents();
    return {
      settings: vc, defaults: { ...sunventVent.VENT_DEFAULTS, ...VENT_EXTRA }, missing: this.ventMissing(vc),
      items: vc.vents.map((a) => {
        const { expl, ...v } = this.vtView.get(a.id) || {};
        const w = v.why;
        const eid = (f) => this.registry.idFor('climate', `vent:${a.id}`, 0, f);
        return {
          id: a.id, name: a.name, entityIds: { top: eid('top'), bottom: eid('bottom'), allowed: eid('allowed') },
          ...(expl ? v : { level: 0, top: 0, bottom: 0, allowed: false, why: { key: 'restored', p: {} }, key: 'restored', rIn: null, rOut: null, base: null, presence: 'unknown', cooling: false, rain: null, night: false, pause: false, pending: null }),
          whyText: w ? i18n.t(lang, `sunvent.vent.why.${w.key}`, { r: n(w.p.r), o: n(w.p.o), base: n(w.p.base) }) : '',
          explainText: expl ? sunventText.renderVent(expl, lang, tz) : '',
          pauseVarId: ventPauseId(a.id),
          rules: this.sunventUsers([eid('top'), eid('bottom'), eid('allowed')]),
          ruleGap: this.ventRuleGap(a, eid('bottom')),
        };
      }),
    };
  }

  // 'bottom50' when a table puts the lower windows at half but the saved lower-window rule has no branch for 50 (an older starter rule)
  ventRuleGap(a, bottomId) {
    if (!this.ruleStore || !sunventVent.tablesOf(a).some((t) => t.bottom.includes(50))) return null;
    const rule = this.ruleStore.get(`sunvent-vent-${a.id}-bottom`);
    if (!rule) return null;
    const has = (b) => (b.conditions || []).some((c) => c && c.entityId === bottomId && c.op === '=' && c.value === 50);
    return (rule.branches || []).some(has) ? null : 'bottom50';
  }

  // what the stage needs and does not have yet (never storm or frost: the decider does not read them)
  sunventMissing(cfg) {
    const out = [];
    if (this.read(this.settings().inputs.solarRadiation) === null) out.push('radiation');
    if (this.calendar.location().fallback === true) out.push('location');
    if (this.fc('temperature.maxToday').value === null) out.push('forecast');
    if (!cfg.areas.length) out.push('room');
    if (!this.settings().facades.length) out.push('facades');
    return out;
  }

  // rules (id, name, enabled) that read one of these entities in a trigger or condition
  sunventUsers(entityIds) {
    return this.sunventRulesReading(entityIds).map((r) => ({ id: r.id, name: r.name, enabled: r.enabled === true }));
  }

  // the rule objects behind sunventUsers (read only; the simulator evaluates them without changing anything)
  sunventRulesReading(entityIds) {
    const ids = entityIds.filter(Boolean);
    const hit = (o) => o && typeof o === 'object' && (ids.includes(o.entityId) || (Array.isArray(o.conditions) && o.conditions.some(hit)));
    return (this.ruleStore ? this.ruleStore.cachedList() : [])
      .filter((r) => (r.triggers || []).some(hit) || (r.branches || []).some((b) => (b.conditions || []).some(hit)));
  }

  // shutters moved by an enabled climate-shade-* rule AND an enabled sunvent-* rule (groups resolved): two controllers on one shutter
  sunventConflicts() {
    if (!this.ruleStore) return [];
    const by = (prefix) => {
      const m = new Map();
      for (const r of this.ruleStore.cachedList()) {
        if (!r.enabled || !r.id.startsWith(prefix)) continue;
        for (const b of r.branches || []) for (const a of b.actions || []) {
          if (!a || !['shutter', 'slats'].includes(a.type)) continue;
          const g = this.groups.get(a.entityId);
          for (const id of g ? g.members : [a.entityId]) { if (!m.has(id)) m.set(id, new Set()); m.get(id).add(r.id); }
        }
      }
      return m;
    };
    const shade = by('climate-shade-');
    const sun = by('sunvent-');
    return [...sun.keys()].filter((id) => shade.has(id)).map((id) => {
      const e = this.registry.get(id) || {};
      return { entityId: id, name: e.alias || e.name || id, shadeRules: [...shade.get(id)], sunventRules: [...sun.get(id)] };
    });
  }

  // Pure what-if for the page: no dwell, no ratchet, no entity, no publish, no command.
  sunventTest(b) {
    if (!isObj(b)) throw new Error('body must be an object');
    const cfg = this.sunvent();
    const a = { ...sunvent.AREA_DEFAULTS, ...(cfg.areas.find((x) => x.id === b.area) || {}) };
    for (const k of ['beamWm2', 'ghiWm2', 'elevDeg', 'R_heat', 'R_cool', 'S', 'maxTodayC', 'cloudPct']) {
      if (b[k] !== undefined && b[k] !== null && !(typeof b[k] === 'number' && Number.isFinite(b[k]))) throw Object.assign(new Error(`${k}: must be a number`), { path: k });
    }
    for (const k of ['sunOnWall', 'soon']) if (b[k] !== undefined && typeof b[k] !== 'boolean') throw Object.assign(new Error(`${k}: must be true or false`), { path: k });
    if (b.season !== undefined && !['spring', 'summer', 'autumn', 'winter'].includes(b.season)) throw Object.assign(new Error('season: must be spring, summer, autumn or winter'), { path: 'season' });
    const date = astro.localDate(new Date(this.now()), this.calendar.timeZone());
    const { expl, ...out } = sunvent.probe(a, { b, doy: sunvent.dayOfYear(date), heatExpected: this.settings().heatExpected, warmDayC: cfg.warmDayC });
    return { ...out, text: sunventText.render(expl, i18n.household(), this.calendar.timeZone()) };
  }

  // POST .../sunvent/simulate -> {status, body}: the day simulator. Reads copies of the configuration, house sides, location,
  // seasons and heat-expected thresholds; writes, publishes and commands nothing. One run at a time (429), 3 s budget (503).
  async sunventSimulate(b, o = {}) {
    const ctx = {
      cfg: this.sunvent(), facades: this.settings().facades, registry: this.registry, loc: this.calendar.location(), seasons: this.calendar.settings().seasons,
      heatExpected: this.settings().heatExpected, lang: i18n.household(), wall: o.wall, budgetMs: o.budgetMs,
      groups: this.groups, calendarContext: (ms) => this.calendar.context(ms),
      idsOf: (a) => ({ stage: this.registry.idFor('climate', `area:${a.id}`, 0, 'stage'), useSun: this.registry.idFor('climate', `area:${a.id}`, 0, 'useSun') }),
      rulesFor: (ids) => structuredClone(this.sunventRulesReading(ids)),
    };
    let plan;
    try { plan = sunventSim.parse(b, ctx); } catch (err) { return { status: 400, body: { error: err.message, path: err.path || '' } }; }
    if (this.svSimBusy) return { status: 429, body: { error: 'a simulation is already running', code: 'busy' } };
    this.svSimBusy = true;
    try { return { status: 200, body: await sunventSim.run(plan, ctx) }; } catch (err) {
      if (err.status === 503) return { status: 503, body: { error: err.message, code: 'timeout' } };
      throw err;
    } finally { this.svSimBusy = false; }
  }

  // POST .../sunvent/vents/simulate -> {status, body}: the ventilation day. Same limits and the same busy flag as the sun simulator.
  async ventSimulate(b, o = {}) {
    const eid = (a, f) => this.registry.idFor('climate', `vent:${a.id}`, 0, f);
    const ctx = {
      cfg: this.vents(), registry: this.registry, variables: this.variables, loc: this.calendar.location(), lang: i18n.household(), wall: o.wall, budgetMs: o.budgetMs,
      groups: this.groups, calendarContext: (ms) => this.calendar.context(ms),
      idsOf: (a) => ({ top: eid(a, 'top'), bottom: eid(a, 'bottom'), allowed: eid(a, 'allowed') }),
      rulesFor: (ids) => structuredClone(this.sunventRulesReading(ids)),
    };
    let plan;
    try { plan = sunventSim.parseVent(b, ctx); } catch (err) { return { status: 400, body: { error: err.message, path: err.path || '' } }; }
    if (this.svSimBusy) return { status: 429, body: { error: 'a simulation is already running', code: 'busy' } };
    this.svSimBusy = true;
    try { return { status: 200, body: await sunventSim.runVent(plan, ctx) }; } catch (err) {
      if (err.status === 503) return { status: 503, body: { error: err.message, code: 'timeout' } };
      throw err;
    } finally { this.svSimBusy = false; }
  }

  // --- ventilation (lib/climate/sunventVent.js, docs/sunvent-vent-plan.md) -----------------

  vents() {
    const c = getSetting(this.db, VT_KEY, {});
    return { vents: (c.vents || []).map((a) => ({ ...sunventVent.VENT_DEFAULTS, ...VENT_EXTRA, ...a })) };
  }

  // whole list, atomic (400 writes nothing). Saving keeps the latches and the level; the pause variable is made once, never deleted.
  saveVents(body) {
    const clean = sunventVent.validateVents(body, { registry: this.registry, variables: this.variables });
    const before = this.vents().vents;
    setSetting(this.db, VT_KEY, clean);
    const hl = i18n.household();
    for (const a of clean.vents) {
      if (!this.variables) break;
      const pid = ventPauseId(a.id);
      const v = this.variables.get(pid);
      const name = i18n.t(hl, 'sunvent.vent.pauseName', { area: a.name });
      if (!v) this.variables.save({ id: pid, name, type: 'boolean', value: false });
      else if (v.name !== name) this.variables.save({ ...v, name, value: v.raw });
    }
    this.ventConfigLog(before, this.vents().vents);
    this.tick();
    return this.sunventView();
  }

  // boolean of a rain or presence entity, null while it is not reachable
  ventBool(id) {
    const e = this.registry.get(id);
    const st = e && e.present ? this.registry.getState(id) : null;
    if (!st || st.available === false) return null;
    const v = st.value;
    return v === true || (typeof v === 'string' && ['TRUE', 'RAINING', 'PRESENT', '1'].includes(v.toUpperCase())) || (typeof v === 'number' && v > 0);
  }

  // Runs after zonesStep (which empties this.watch). Returns the ventilation items for the same full publish.
  ventStep(items, val, now) {
    const cfg = this.vents();
    for (const id of [...this.vtRt.keys()]) if (!cfg.vents.some((a) => a.id === id)) this.vtRt.delete(id);
    for (const id of [...this.vtLog.ring.keys(), ...this.vtLog.curve.keys()]) if (!cfg.vents.some((a) => a.id === id)) this.vtLog.drop(id); // a removed area loses ring and curve
    this.vtView = new Map();
    const first = !this.vtBooted;
    this.vtBooted = true;
    this.varWatch = new Set();
    if (!cfg.vents.length) {
      if (Object.keys(this.vtState.vents || {}).length) { // the last area was removed: its state goes with it
        this.vtState = { vents: {} };
        this.vtSaved = JSON.stringify(this.vtState);
        setSetting(this.db, VT_STATE_KEY, this.vtState);
      }
      return [];
    }
    const s = this.settings();
    const loc = this.calendar.location();
    const hl = i18n.household();
    const tz = this.calendar.timeZone();
    const L = (k, p) => i18n.t(hl, `climate.sig.${k}`, p);
    const date = astro.localDate(new Date(now), loc.timeZoneId);
    const dayKey = `${date.year}-${date.month}-${date.day}`;
    const night = loc.fallback !== true && sunvent.posAt(loc)(now).elevation < 0; // a stand-in location counts as day
    const max24h = this.fc('temperature.max24h').value;
    const season = cfg.vents.some((a) => a.mildWhen === 'season') ? seasonOf(date.month, this.calendar.settings().seasons) : undefined; // once per tick
    const out = [];
    const vents = {};
    const restored = [];
    const r1 = (v) => (typeof v === 'number' ? Math.round(v * 10) / 10 : null);
    for (const a of cfg.vents) {
      for (const id of [a.roomEntityId, a.rainEntityId, a.presenceEntityId]) if (id) this.watch.add(id);
      if (a.homeVarId) this.varWatch.add(a.homeVarId);
      let rt = this.vtRt.get(a.id);
      if (!rt) {
        const saved = (this.vtState.vents || {})[a.id];
        rt = { st: { ...sunventVent.newVentState(), ...saved }, dec: null };
        this.vtRt.set(a.id, rt);
        if (first && saved) restored.push(a.name);
      }
      const room = (this.registry.get(a.roomEntityId) || {}).room || 'Climate';
      const base = { channelIndex: 0, room, available: true };
      const put = (level, allowed, attrs, mild) => {
        const pos = sunventVent.posOf(a, mild);
        out.push({ ...base, deviceId: `vent:${a.id}`, field: 'top', unit: '%', name: L('vent.top', { area: a.name }), capability: 'measurement', value: pos.top[level], attrs });
        out.push({ ...base, deviceId: `vent:${a.id}`, field: 'bottom', unit: '%', name: L('vent.bottom', { area: a.name }), capability: 'measurement', value: pos.bottom[level], attrs });
        out.push({ ...base, deviceId: `vent:${a.id}`, field: 'allowed', unit: '', name: L('vent.allowed', { area: a.name }), capability: 'signal', value: allowed, attrs });
      };
      if (!this.isReady) { // before the first full HCU state nothing is decided: only the stored state is published
        put(rt.st.level || 0, Boolean(rt.st.allowed), { why: { key: 'restored', p: {} } }, Boolean(rt.st.mild)); // the stored table: nothing moves on a restart
        vents[a.id] = sunventVent.persistVent(rt.st);
        continue;
      }
      const hv = a.homeVarId && this.variables ? this.variables.get(a.homeVarId) : null;
      const pv = this.variables ? this.variables.get(ventPauseId(a.id)) : null;
      const detState = a.presenceEntityId ? this.registry.getState(a.presenceEntityId) : null;
      const rIn = this.read(a.roomEntityId);
      const w = {
        now, rIn, rOut: val.outdoorTemperature, night, max24h, season, fallback: loc.fallback === true, pause: Boolean(pv && pv.value === true),
        rain: a.rainEntityId ? this.ventBool(a.rainEntityId) : undefined,
        presence: sunventVent.presenceOf({
          mode: s.mode,
          homeVar: hv && hv.type === 'boolean' && hv.raw !== '' ? hv.value : null,
          det: a.presenceEntityId ? sunventVent.detectorOf(detState, now, a.presenceHoldMin * 60000) : null,
        }),
      };
      const ev = sunventVent.evaluateVent(rt, a, w);
      this.vtLog.point(a.id, now, ev.r.level, null, { r: r1(rIn), o: r1(val.outdoorTemperature) });
      for (const e of ev.entries) {
        this.vtLog.add(a.id, { area: a.id, ...e });
        // the lasting trace: events only, texts in the household language, never an id
        if (e.kind === 'decision') {
          const v = this.vtLog.allow(a.id, dayKey);
          if (v === 'ok') this.svSay('vent.decision', { area: a.name, from: e.from, to: e.to, why: e.key, text: sunventText.renderVent(e, hl, tz).slice(0, 400) });
          else if (v === 'cap') this.svSay('vent.capped', { area: a.name });
        } else if (e.kind === 'safety') this.svSay('vent.safety', { area: a.name, why: e.key, text: sunventText.renderVent(e, hl, tz).slice(0, 400) });
      }
      this.vtView.set(a.id, { ...ev.view, expl: ev.expl });
      put(ev.r.level, ev.r.allowed, ev.attrs, ev.r.mild);
      vents[a.id] = sunventVent.persistVent(rt.st);
    }
    if (restored.length) this.svSay('vent.restored', { areas: restored.join(', ') });
    this.vtState = { vents };
    const j = JSON.stringify(this.vtState);
    if (j !== this.vtSaved) { setSetting(this.db, VT_STATE_KEY, this.vtState); this.vtSaved = j; } // transitions only
    return out;
  }

  // Pure what-if for the page: nothing stored, no dwell, no publish, no command. b: {vent?, rIn, rOut, rain, presence, pause, night, cooling}
  ventTest(b) {
    const bad = (path, msg) => Object.assign(new Error(`${path}: ${msg}`), { path });
    if (!isObj(b)) throw bad('', 'body must be an object');
    for (const k of Object.keys(b)) if (!['vent', 'rIn', 'rOut', 'rain', 'presence', 'pause', 'night', 'cooling', 'mild'].includes(k)) throw bad(k, 'unknown field');
    for (const k of ['rIn', 'rOut']) if (b[k] !== undefined && b[k] !== null && !(typeof b[k] === 'number' && Number.isFinite(b[k]))) throw bad(k, 'must be a number');
    if (b.rain !== undefined && b.rain !== null && typeof b.rain !== 'boolean') throw bad('rain', 'must be true, false or null');
    if (b.presence !== undefined && !['home', 'away', 'unknown'].includes(b.presence)) throw bad('presence', 'must be home, away or unknown');
    for (const k of ['pause', 'night', 'cooling', 'mild']) if (b[k] !== undefined && typeof b[k] !== 'boolean') throw bad(k, 'must be true or false');
    const found = b.vent === undefined ? null : this.vents().vents.find((x) => x.id === b.vent);
    if (b.vent !== undefined && !found) throw bad('vent', 'unknown area');
    const a = found || { ...sunventVent.VENT_DEFAULTS, ...VENT_EXTRA, name: '' };
    const { expl, ...out } = sunventVent.probeVent(a, { ...b, rIn: b.rIn ?? undefined, rOut: b.rOut ?? undefined });
    return { ...out, text: sunventText.renderVent(expl, i18n.household(), this.calendar.timeZone()) };
  }

  // POST .../vents/:id/rules: three starter rules (upper windows, lower windows, safety), saved SWITCHED OFF. null = unknown area; throws (.path, .status 409) otherwise.
  createVentRules(id, body) {
    const a = this.vents().vents.find((x) => x.id === id);
    if (!a) return null;
    const req = sunventRules.parseVent(body, { registry: this.registry, groups: this.groups });
    const eid = (f) => this.registry.idFor('climate', `vent:${a.id}`, 0, f);
    const ids = { top: eid('top'), bottom: eid('bottom'), allowed: eid('allowed'), storm: this.warnerEntity('storm') };
    if (!ids.top || !ids.allowed) throw Object.assign(new Error('the area has no ventilation entities yet'), { path: '' });
    if (req.bottomEntityIds.length && req.positions.bottomHalf === undefined && sunventVent.tablesOf(a).some((t) => t.bottom.includes(50))) {
      throw Object.assign(new Error('bottomHalf: the lower windows open half in a level table, give the half position'), { path: 'positions.bottomHalf' }); // nothing saved
    }
    const windows = [];
    for (const [list, bottom] of [[req.topEntityIds, false], [req.bottomEntityIds, true]]) {
      for (const id of list) for (const m of (this.groups.get(id) || { members: [id] }).members) if (!windows.some((x) => x.entityId === m)) windows.push({ entityId: m, bottom });
    }
    const T = (k, p) => i18n.t(i18n.household(), `climate.sunvent.vent.rule.${k}`, p);
    const built = sunventRules.buildVent({ vent: a, ids, windows, T, req });
    const deps = { registry: this.registry, variables: this.variables, groups: this.groups, calendar: this.calendar, notify: this.notify || { getPushUser: () => null, getPushGroup: () => null } };
    const checked = built.rules.map((d) => {
      const v = validateRule(d, deps);
      if (!v.ok) throw Object.assign(new Error(v.errors.map((e) => `${e.path}: ${e.message}`).join('; ')), { path: '' });
      return { ...v.rule, id: d.id, enabled: false };
    });
    if (checked.some((r) => this.ruleStore.get(r.id))) throw Object.assign(new Error('these rules already exist'), { status: 409 });
    for (const r of checked) this.ruleStore.save(r);
    return { rules: checked.map((r) => ({ id: r.id, name: r.name, enabled: false })), notes: built.notes };
  }

  // what the ventilation needs and does not have yet (never storm or frost: the decider does not read them)
  ventMissing(cfg) {
    const out = [];
    if (!cfg.vents.length) { out.push('room'); return out; }
    if (cfg.vents.some((a) => !a.rainEntityId)) out.push('rain'); // not required, but without a detector the windows may stay open in the rain
    if (this.read(this.settings().inputs.outdoorTemperature) === null) out.push('outdoor');
    if (cfg.vents.some((a) => a.coolMode === 'auto' || a.mildWhen === 'forecast') && this.fc('temperature.max24h').value === null) out.push('forecast');
    if (this.calendar.location().fallback === true) out.push('location');
    if (cfg.vents.some((a) => !a.homeVarId && !a.presenceEntityId)) out.push('presence');
    return out;
  }

  // saving writes a 'config' entry per changed area: 'old -> new', entities and variables by name (never by id)
  ventConfigLog(before, after) {
    const hl = i18n.household();
    const now = this.now();
    const nameOf = (id) => { const e = id && this.registry.get(id); return e ? e.alias || e.name : '?'; };
    const varName = (id) => { const v = this.variables && this.variables.get(id); return v ? v.name : '?'; };
    const show = (k, v) => (v === null || v === undefined || v === '' ? '-' : k.endsWith('EntityId') ? nameOf(v) : k === 'homeVarId' ? varName(v) : String(v).slice(0, 40));
    for (const a of after) {
      const old = before.find((x) => x.id === a.id);
      if (!old) continue; // a new area has nothing to compare
      const changes = Object.keys(a).filter((k) => k !== 'id' && JSON.stringify(a[k]) !== JSON.stringify(old[k])).map((k) => `${i18n.t(hl, `sunvent.vent.f.${k}`)}: ${show(k, old[k])} -> ${show(k, a[k])}`);
      if (!changes.length) continue;
      this.vtLog.add(a.id, { at: now, area: a.id, kind: 'config', level: 0, key: null, facts: [], changes });
      this.svSay('vent.config', { area: a.name, changes: changes.join('; ').slice(0, 300) });
    }
  }

  items() { return this.itemList; }

  // id of a published warning entity, null while it does not exist (a warner that is off publishes nothing). Only the starter-rule dialog uses it.
  warnerEntity(kind) {
    const id = this.registry.idFor('climate', 'signals', 0, `warning.${kind}`);
    const e = id && this.registry.get(id);
    return e && e.present ? id : null;
  }

  // POST .../areas/:id/rules: starter rules for one covering type, saved SWITCHED OFF. null = unknown area; throws (.path, .status 409) otherwise.
  createSunventRules(areaId, body) {
    const a = this.sunvent().areas.find((x) => x.id === areaId);
    if (!a) return null;
    const req = sunventRules.parse(body, { registry: this.registry, groups: this.groups });
    const stage = this.registry.idFor('climate', `area:${a.id}`, 0, 'stage');
    if (!stage) throw Object.assign(new Error('the area has no stage entity yet'), { path: '' });
    const g = this.groups.get(req.entityIds[0]);
    const first = g ? g.members[0] : req.entityIds[0];
    const T = (k, p) => i18n.t(i18n.household(), `climate.sunvent.rule.${k}`, p);
    const built = sunventRules.build({ area: a, ids: { stage, storm: this.warnerEntity('storm'), frost: this.warnerEntity('frost') }, first, T, req });
    const deps = { registry: this.registry, variables: this.variables, groups: this.groups, calendar: this.calendar, notify: this.notify || { getPushUser: () => null, getPushGroup: () => null } };
    const checked = built.rules.map((d) => {
      const v = validateRule(d, deps);
      if (!v.ok) throw Object.assign(new Error(v.errors.map((e) => `${e.path}: ${e.message}`).join('; ')), { path: '' });
      return { ...v.rule, id: d.id, enabled: false };
    });
    if (checked.some((r) => this.ruleStore.get(r.id))) throw Object.assign(new Error('these rules already exist'), { status: 409 });
    for (const r of checked) this.ruleStore.save(r);
    return { rules: checked.map((r) => ({ id: r.id, name: r.name, enabled: false })), notes: built.notes };
  }

  // items with their entity ids, for the page and the API
  signals() {
    return this.itemList.map((i) => ({
      entityId: this.registry.idFor('climate', 'signals', 0, i.field), field: i.field, name: i.name, capability: i.capability,
      unit: i.unit, value: i.value, available: i.available, attrs: i.attrs,
    }));
  }

  status() { return { signals: this.itemList.length, zones: this.zoneStore.list().length, lastTickAt: this.lastTickAt, autoFilled: getSetting(this.db, 'climate.autoFilled', false) }; }

  safeTick() {
    try { this.fillIfEmpty(); this.tick(); } catch (err) { this.log(`Climate tick failed: ${err.message}`, 'err'); }
  }

  start() {
    this.safeTick();
    const loop = () => {
      this.timer = setTimeout(() => { this.safeTick(); loop(); }, this.settings().tickS * 1000);
      this.timer.unref();
    };
    loop();
    // an input, zone entity, lease or pause variable changing re-evaluates ~2 s later (debounced), not only on the next tick
    const later = () => {
      if (this.debounce) return;
      this.debounce = setTimeout(() => { this.debounce = null; this.safeTick(); }, DEBOUNCE_MS);
      this.debounce.unref();
    };
    this.onState = (s) => { if (this._inputIds().has(s.entityId) || this.watch.has(s.entityId)) later(); };
    this.onLease = (e) => { if (this.watch.has(e.entityId)) later(); };
    this.onVar = (e) => { if (String(e.id).startsWith('climate-pause-') || this.varWatch.has(e.id)) later(); };
    this.bus.on('state.changed', this.onState);
    this.bus.on('lease.changed', this.onLease);
    this.bus.on('variable.changed', this.onVar);
  }

  stop() {
    clearTimeout(this.timer);
    clearTimeout(this.debounce);
    this.debounce = null;
    if (this.onState) this.bus.off('state.changed', this.onState);
    if (this.onLease) this.bus.off('lease.changed', this.onLease);
    if (this.onVar) this.bus.off('variable.changed', this.onVar);
    this.onState = this.onLease = this.onVar = null;
  }
}

module.exports = { Climate, pauseId, PROBLEM, hints };
