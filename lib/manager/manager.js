'use strict';

// Runtime of the energy manager: settings, learned profiles, the 36 h plan, the battery target, push messages and the switching of consumers.
// Dry run unless `live`; the only command path is _send(), only switches, only through the arbiter. The battery is only read.
// Stale or unclear readings: no command, neither on nor off.
// Settings rows: `manager` (configuration) and `manager.state` (message cooldowns, per consumer what the manager last switched).
// The learned model is recomputed from energy_slot.

const { getSetting, setSetting } = require('../core/db');
const { hhmm, localMinutes, zonedMs, endOfDay } = require('../core/time');
const { localDate } = require('../core/astro');
const i18n = require('../core/i18n');
const { createClimateView } = require('../dashboards/climate');
const m = require('./model');

const KEY = 'manager';
const STATE = 'manager.state';
const EVENTS = ['battery', 'cheap', 'surplus', 'unusual', 'switched'];
const MODES = ['off', 'notify'];
const CONSUMER_MODES = [...MODES, 'auto'];
const MAX_CONSUMERS = 12;
const SLOTS = 144; // 36 h
const SWELL_S = 600; // surplus must last this long
const AGAIN_S = 2 * 3600;
const KEEP_S = 2 * 86400;
const GRACE_S = 300; // after the start: no decision yet
const SETTLE_S = 120; // after an own command: the measurement and the switch state must catch up
const FOREIGN_S = 30 * 60; // a rule, scene, climate ... that used the switch keeps it that long
const LOG_KEEP = 50;
// these recompute or republish values: their delivery time proves nothing about the age of a reading
const UNPROVEN = new Set(['hue', 'forecast', 'climate', 'reports', 'derived']);
// sources that only report; their switches are never offered
const NO_SWITCH = new Set(['sigenergy', 'sigencloud', 'ecowitt', 'forecast', 'wunderground', 'climate', 'reports', 'derived']);

const DEFAULT_BATTERY = { mode: 'off', reservePct: 10, maxChargeKW: 3, cheapCt: null, minSaveEur: 0.3, batteryFirstPct: 90 };
const DEFAULT_CONSUMER = { mode: 'off', switchEntityId: null, onKW: null, maxCt: null, from: null, to: null, readyBy: null, runMin: 60, belowC: null, hystKW: 0.3, minRunMin: 15, minPauseMin: 15 };
const BATTERY_RANGE = { reservePct: [0, 80], maxChargeKW: [0.1, 100], minSaveEur: [0, 100], batteryFirstPct: [0, 100] };

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const only = (o, keys, path) => {
  if (!isObj(o)) throw new Error(`${path} must be an object`);
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Error(`${path}.${k}: unknown key`);
  return o;
};
const within = (v, [lo, hi], path) => { if (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi) throw new Error(`${path} must be a number from ${lo} to ${hi}`); return v; };
const optional = (v, range, path) => (v === null || v === undefined ? null : within(v, range, path));
const time = (v, path) => { if (v === null || v === undefined || v === '') return null; if (typeof v !== 'string' || !HHMM.test(v)) throw new Error(`${path} must be HH:MM`); return v; };
const list = (v, path) => { if (!Array.isArray(v)) throw new Error(`${path} must be a list`); return v; };

class Manager {
  constructor({ db, registry, recorder, costs, energy, climate = null, forecast = null, notify, arbiter = null, log = () => {}, now = Date.now }) {
    Object.assign(this, { db, registry, costs, energy, forecast, notify, arbiter, log, now });
    this.view_ = createClimateView({ db, registry, recorder, climate, costs, energy, forecast, now });
    this.memo = null;
    this.since = new Map(); // consumer id -> second since which the surplus holds
    this.timer = null;
    this.busy = false;
    // control, memory only: a restart starts the dwell times, the dry run and the backoff again
    this.readyAt = null;
    this.hold = new Map(); // consumer id -> {above, below}
    this.dry = new Map(); // consumer id -> what the dry run pretends to have switched
    this.fail = new Map(); // consumer id -> {n, until}
    this.status = new Map(); // consumer id -> status key
    this.decisions = [];
  }

  // the host has its first full state: the start grace begins
  ready() { if (this.readyAt === null) this.readyAt = Math.floor(this.now() / 1000); }

  _graceOver(nowSec) { return this.readyAt !== null && nowSec - this.readyAt >= GRACE_S; }

  // the only way to switch from dry run to live (own route); everything that was observed starts over
  setLive(body) {
    only(body, ['live'], 'body');
    if (typeof body.live !== 'boolean') throw new Error('live must be true or false');
    if (body.live === this.settings().live) return this.settings();
    const st = this._state();
    // what was switched before is not ours any more; the pause times stay
    for (const r of Object.values(st.rt)) { delete r.lastCmdValue; delete r.pausedUntil; }
    setSetting(this.db, STATE, st);
    setSetting(this.db, KEY, { ...this.settings(), live: body.live });
    this.hold.clear();
    this.dry.clear();
    this.fail.clear();
    this.log(`manager: ${body.live ? 'live' : 'dry run'}`, 'info');
    return this.settings();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch((err) => this.log(`manager: ${err.message}`, 'warn')); }, 60000);
    this.timer.unref();
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  // ---- settings

  settings() {
    const s = getSetting(this.db, KEY, {});
    const learn = isObj(s.learn) ? s.learn : {};
    const notify = isObj(s.notify) ? s.notify : {};
    return {
      learn: { enabled: learn.enabled !== false, skip: Array.isArray(learn.skip) ? learn.skip : [] },
      battery: { ...DEFAULT_BATTERY, ...s.battery },
      consumers: (Array.isArray(s.consumers) ? s.consumers : []).filter((c) => c && typeof c.id === 'string').map((c) => ({ ...DEFAULT_CONSUMER, ...c })),
      notify: { events: Object.fromEntries(EVENTS.map((e) => [e, (notify.events && notify.events[e]) || []])), quiet: notify.quiet || {} },
      staleS: s.staleS || 300,
      live: s.live === true,
    };
  }

  _chosen() { return this.costs.settings().consumers.map((c) => c.id); }

  _fitsSwitch(e) { return Boolean(e) && e.present !== false && e.capability === 'switch' && !NO_SWITCH.has(e.connector); }

  // push users that may receive: unlinked ones and those linked to an admin or user; never a guest
  recipients() {
    return this.notify.listPushUsers().filter((u) => !u.userId || ['admin', 'user'].includes(this.notify.roleOf(u.userId))).map((u) => ({ id: u.id, name: u.name }));
  }

  // body: any of {learn, battery, consumers, notify, staleS}; everything is checked before anything is stored
  saveSettings(body) {
    only(body, ['learn', 'battery', 'consumers', 'notify', 'staleS'], 'body');
    const next = this.settings();
    if (body.learn !== undefined) {
      const l = only(body.learn, ['enabled', 'skip'], 'learn');
      if (l.enabled !== undefined) { if (typeof l.enabled !== 'boolean') throw new Error('learn.enabled must be true or false'); next.learn.enabled = l.enabled; }
      if (l.skip !== undefined) {
        const keys = new Set(['flow:home', ...this._chosen().map((id) => `c:${id}`)]);
        if (list(l.skip, 'learn.skip').some((k) => !keys.has(k))) throw new Error('learn.skip: unknown series');
        next.learn.skip = [...new Set(l.skip)];
      }
    }
    if (body.battery !== undefined) {
      const b = only(body.battery, Object.keys(DEFAULT_BATTERY), 'battery');
      if (b.mode !== undefined && !MODES.includes(b.mode)) throw new Error('battery.mode must be off or notify (the battery is only read)');
      for (const [k, range] of Object.entries(BATTERY_RANGE)) if (b[k] !== undefined) within(b[k], range, `battery.${k}`);
      if (b.cheapCt !== undefined) optional(b.cheapCt, [-100, 500], 'battery.cheapCt');
      next.battery = { ...next.battery, ...b };
    }
    if (body.consumers !== undefined) {
      const chosen = new Set(this._chosen());
      const seen = new Set();
      if (list(body.consumers, 'consumers').length > MAX_CONSUMERS) throw new Error(`consumers: at most ${MAX_CONSUMERS}`);
      next.consumers = body.consumers.map((c, i) => {
        const p = `consumers[${i}]`;
        only(c, ['id', ...Object.keys(DEFAULT_CONSUMER)], p);
        if (typeof c.id !== 'string' || !chosen.has(c.id)) throw new Error(`${p}.id: not a chosen cost consumer`);
        if (seen.has(c.id)) throw new Error(`${p}.id: duplicate`);
        seen.add(c.id);
        const v = { ...DEFAULT_CONSUMER, ...c };
        if (!CONSUMER_MODES.includes(v.mode)) throw new Error(`${p}.mode must be off, notify or auto`);
        if (v.switchEntityId !== null && !(typeof v.switchEntityId === 'string' && this._fitsSwitch(this.registry.get(v.switchEntityId)))) throw new Error(`${p}.switchEntityId: not a switch`);
        if (v.mode === 'auto') {
          if (!v.switchEntityId) throw new Error(`${p}.mode: auto needs a switch (otherwise off or notify)`);
          if (body.consumers.some((o, k) => k !== i && o && o.mode === 'auto' && o.switchEntityId === v.switchEntityId)) throw new Error(`${p}.switchEntityId: already switched by another consumer`);
          // without its own power the manager could switch it on by surplus and never tell when to switch it off
          if (v.onKW !== null && (this.registry.get(v.id) || {}).capability !== 'power') throw new Error(`${p}.onKW: switching by surplus needs a consumer that reports power`);
        }
        return {
          hystKW: within(v.hystKW, [0, 100], `${p}.hystKW`), minRunMin: within(v.minRunMin, [1, 720], `${p}.minRunMin`), minPauseMin: within(v.minPauseMin, [1, 720], `${p}.minPauseMin`),
          id: v.id, mode: v.mode, switchEntityId: v.switchEntityId, onKW: optional(v.onKW, [0.05, 100], `${p}.onKW`), maxCt: optional(v.maxCt, [-100, 500], `${p}.maxCt`),
          from: time(v.from, `${p}.from`), to: time(v.to, `${p}.to`), readyBy: time(v.readyBy, `${p}.readyBy`), runMin: within(v.runMin, [15, 720], `${p}.runMin`), belowC: optional(v.belowC, [-40, 40], `${p}.belowC`),
        };
      });
    }
    if (body.notify !== undefined) {
      const n = only(body.notify, ['events', 'quiet'], 'notify');
      const known = new Set(this.recipients().map((u) => u.id));
      const check = (id, path) => { if (!known.has(id)) throw new Error(`${path}: unknown recipient or a guest`); };
      if (n.events !== undefined) {
        only(n.events, EVENTS, 'notify.events');
        next.notify.events = Object.fromEntries(EVENTS.map((e) => {
          const ids = [...new Set(list(n.events[e] || [], `notify.events.${e}`))];
          ids.forEach((id) => check(id, `notify.events.${e}`));
          return [e, ids];
        }));
      }
      if (n.quiet !== undefined) {
        if (!isObj(n.quiet)) throw new Error('notify.quiet must be an object');
        next.notify.quiet = Object.fromEntries(Object.entries(n.quiet).map(([id, q]) => {
          check(id, 'notify.quiet');
          only(q, ['from', 'to'], 'notify.quiet');
          const from = time(q.from, 'notify.quiet.from');
          const to = time(q.to, 'notify.quiet.to');
          if (!from || !to || from === to) throw new Error('notify.quiet needs two different times');
          return [id, { from, to }];
        }));
      }
    }
    if (body.staleS !== undefined) next.staleS = within(body.staleS, [60, 3600], 'staleS');
    setSetting(this.db, KEY, next);
    this.memo = null;
    return this.settings();
  }

  // ---- learning

  _name(id) {
    const e = this.registry.get(id);
    if (!e) return '';
    return `${e.room && e.room !== 'No room' ? `${e.room} / ` : ''}${e.alias || e.name}`;
  }

  _today() { return m.str(localDate(new Date(this.now()), this.costs.timeZone())); }

  _rows(key, today) {
    const tz = this.costs.timeZone();
    return this.costs.slotRows(key, m.dayInfo(m.shift(today, -m.WINDOW_DAYS), tz).t0, m.dayInfo(today, tz).t0);
  }

  _home(today) {
    const rows = this._rows('flow:home', today);
    if (this.costs.settings().heatPumpInHome) return rows;
    const by = new Map(rows.map((r) => [r.t, r.wh]));
    for (const r of this._rows('flow:heatpump', today)) by.set(r.t, (by.get(r.t) || 0) + r.wh);
    return [...by].map(([t, wh]) => ({ t, wh }));
  }

  // key -> model of the series that are learned; recomputed once an hour
  // ponytail: synchronous read of 56 days per series; cache per day in a table if an install with 40 consumers feels it
  models() {
    const s = this.settings();
    const chosen = this._chosen();
    const stamp = `${Math.floor(this.now() / 3600000)}|${JSON.stringify([s.learn, chosen])}`;
    if (this.memo && this.memo.stamp === stamp) return this.memo.map;
    const map = new Map();
    if (s.learn.enabled) {
      const tz = this.costs.timeZone();
      const today = this._today();
      const home = this._home(today);
      const covered = m.coveredDays(home, { tz, today });
      const outdoorDays = this.view_.outdoorDays(m.parse(m.shift(today, -m.WINDOW_DAYS)), m.parse(m.shift(today, -1)));
      const opts = (key) => ({ tz, today, covered: covered.size ? covered : null, firstSec: this.costs.firstSlot(key), outdoorDays });
      const add = (key, rows, first = key) => { if (!s.learn.skip.includes(key) && rows.length) map.set(key, m.learn(rows, opts(first))); };
      add('flow:home', home);
      const base = new Map(home.map((r) => [r.t, r.wh]));
      for (const id of chosen) {
        const rows = this._rows(`c:${id}`, today);
        add(`c:${id}`, rows);
        for (const r of rows) if (base.has(r.t)) base.set(r.t, Math.max(0, base.get(r.t) - r.wh));
      }
      if (chosen.length) add('base', [...base].map(([t, wh]) => ({ t, wh })), 'flow:home');
    }
    this.memo = { stamp, map };
    return map;
  }

  // the learned house consumption of one day for the dashboard outlook, or null (learning off, too young or too uncertain)
  expectedDayKWh(date, heatDegrees) {
    try {
      const model = this.models().get('flow:home');
      return model && (model.quality === 'good' || model.quality === 'medium') ? m.expectedDayKWh(model, date, heatDegrees) : null;
    } catch (err) {
      this.log(`manager: ${err.message}`, 'warn');
      return null;
    }
  }

  learned() {
    const s = this.settings();
    const map = this.models();
    const chosen = this._chosen();
    const rows = [{ key: 'flow:home', kind: 'home' }, ...chosen.map((id) => ({ key: `c:${id}`, kind: 'consumer', name: this._name(id) })), ...(chosen.length ? [{ key: 'base', kind: 'base' }] : [])];
    return rows.map((r) => {
      const model = map.get(r.key);
      const out = { ...r, skip: s.learn.skip.includes(r.key), days: 0, quality: 'learning', dayKWh: null, dependency: null, profile: null };
      if (!model) return out;
      // 24 hourly kW values of the typical day
      return { ...out, days: model.days, quality: model.quality, dayKWh: model.dayKWh, dependency: model.dependency, profile: Array.from({ length: 24 }, (_, h) => model.all.slice(h * 4, h * 4 + 4).reduce((a, v) => a + v, 0)) };
    });
  }

  // ---- plan

  _live(id) {
    const st = id && this.registry.get(id) && this.registry.getState(id);
    return st && st.available !== false && typeof st.value === 'number' ? st : null;
  }

  _watts(id) {
    const st = this._live(id);
    return st ? st.value * (this.registry.get(id).unit === 'kW' ? 1000 : 1) : null;
  }

  // -> {slots:[{t, minute, buy, feed, est, use, pv, soc, cheap}], battery, suggestions, hints[]} for the next 36 h
  plan() {
    const s = this.settings();
    const tz = this.costs.timeZone();
    const nowSec = Math.floor(this.now() / 1000);
    const start = Math.floor(nowSec / m.SLOT) * m.SLOT;
    const end = start + SLOTS * m.SLOT;
    const today = this._today();
    const model = this.models().get('flow:home');
    const usable = model && model.quality !== 'learning' ? model : null;
    const es = this.energy.settings();
    const noPlant = !es.pvPower && !es.pvEnergy;
    const days = this.view_.forecastDays().days;
    const slots = [];
    for (let i = 0; i < 3; i += 1) {
      const date = m.shift(today, i);
      const info = m.dayInfo(date, tz);
      const price = this.costs.slotPrices(date);
      const day = days.find((d) => d.date === date);
      const use = usable ? m.expectedSlots(usable, date, day ? day.tAvg : null, tz) : null;
      const hours = Math.round(info.n / 4);
      // the last forecast day lacks the dark hour 23-24
      const pv = this.forecast && this.forecast.pvHours ? this.forecast.pvHours(info.t0, hours) || this.forecast.pvHours(info.t0, hours - 1) : null;
      for (let k = 0; k < info.n; k += 1) {
        const t = info.t0 + k * m.SLOT;
        if (t < start || t >= end) continue;
        slots.push({ t, date, minute: info.idx[k] * 15, buy: price.buy[k], feed: price.feed[k], est: Boolean(price.est[k]), use: use ? use[k] : null, pv: pv ? (pv[Math.floor(k / 4)] || 0) / 4 : noPlant ? 0 : null, soc: null });
      }
    }
    const hints = [];
    if (!s.learn.enabled || s.learn.skip.includes('flow:home')) hints.push('learnOff');
    else if (!usable) hints.push('noUse');
    const pvKnown = slots.every((x) => x.pv !== null);
    const useKnown = Boolean(usable);
    if (!pvKnown) hints.push('noPv');
    if (slots.every((x) => x.buy === null)) hints.push('noTariff');
    else if (slots.some((x) => x.est)) hints.push('est');

    const buy = slots.map((x) => x.buy);
    const cheap = m.cheapMask(buy, s.battery.cheapCt);
    slots.forEach((x, i) => { x.cheap = cheap[i]; });

    const cb = this.costs.settings().battery;
    const soc = this._live(es.batterySoc);
    const battery = { state: !cb.capacityKWh ? 'noBattery' : !soc ? 'noSoc' : !useKnown ? 'noUse' : !pvKnown ? 'noPv' : 'ok', socPct: soc ? soc.value : null, reservePct: s.battery.reservePct };
    if (battery.state === 'ok') {
      const input = { pv: slots.map((x) => x.pv), use: slots.map((x) => x.use), soc0KWh: (soc.value / 100) * cb.capacityKWh, capKWh: cb.capacityKWh, reserveKWh: (s.battery.reservePct / 100) * cb.capacityKWh, eff: cb.efficiencyPct / 100, maxChargeKW: s.battery.maxChargeKW };
      // ponytail: discharge limit = charge limit; an own setting once someone's battery differs
      const sim = m.simulate({ ...input, maxDischargeKW: input.maxChargeKW });
      sim.soc.forEach((v, i) => { slots[i].soc = (v / cb.capacityKWh) * 100; });
      const t = m.batteryTarget({ ...input, sim, buy, cheapCt: s.battery.cheapCt });
      const at = (i) => (i === null ? null : start + i * m.SLOT);
      Object.assign(battery, { needKWh: t.needKWh, haveKWh: t.haveKWh, missingKWh: t.missingKWh, saveEur: t.saveEur, from: at(t.from), to: at(t.to), deficitFrom: at(t.deficitFrom), deficitTo: at(t.deficitTo), window: t.window ? { from: at(t.window.from), to: at(t.window.to), ct: t.window.ct } : null });
    } else if (battery.state === 'noBattery' || battery.state === 'noSoc') hints.push(battery.state);

    const surplus = slots.map((x) => (x.pv !== null && x.use !== null ? Math.max(0, x.pv - x.use) : 0));
    const chosen = new Set(this._chosen());
    const suggestions = [];
    for (const c of s.consumers) {
      if (c.mode === 'off' || !chosen.has(c.id)) continue;
      const learnedKW = this.models().get(`c:${c.id}`);
      const kW = (learnedKW && learnedKW.runKW) || c.onKW;
      if (!kW) continue;
      const cold = c.belowC === null ? null : slots.map((x) => { const d = days.find((y) => y.date === x.date); return !d || typeof d.min !== 'number' || d.min < c.belowC; });
      const mins = (v) => (v ? m.minutesOf(v) : null);
      // a price limit excludes slots that would be bought above it
      const ok = slots.map((x, i) => (!cold || cold[i]) && (c.maxCt === null || surplus[i] * 4 >= kW || (x.buy !== null && x.buy <= c.maxCt)));
      const hit = m.suggest({ kW, runMin: c.runMin, from: mins(c.from), to: mins(c.to), readyBy: mins(c.readyBy), buy, feed: slots.map((x) => x.feed), surplus, minutes: slots.map((x) => x.minute), ok });
      if (hit) suggestions.push({ name: this._name(c.id), from: start + hit.from * m.SLOT, to: start + hit.to * m.SLOT, ct: hit.ct, why: hit.why });
    }
    return { from: start, to: end, tz, slots, battery, suggestions, hints };
  }

  // what the admin tab needs (ids are fine on the admin port; push keys never leave notify)
  view() {
    const s = this.settings();
    const chosen = this._chosen();
    const order = [...s.consumers.map((c) => c.id).filter((id) => chosen.includes(id)), ...chosen.filter((id) => !s.consumers.some((c) => c.id === id))];
    const deviceOf = (id) => { const e = this.registry.get(id); return e ? `${e.connector}|${e.deviceId}` : null; };
    const switches = this.registry.list().filter((e) => this._fitsSwitch(e)).map((e) => ({ id: e.id, name: this._name(e.id) }));
    const plan = this.plan();
    return {
      settings: s,
      consumers: order.map((id) => ({ ...DEFAULT_CONSUMER, ...s.consumers.find((c) => c.id === id), id, name: this._name(id), sameDevice: switches.filter((w) => deviceOf(w.id) === deviceOf(id)).map((w) => w.id)[0] || null })),
      maxConsumers: MAX_CONSUMERS,
      switches,
      recipients: this.recipients(),
      learned: this.learned(),
      plan: { from: plan.from, to: plan.to, tz: plan.tz, hints: plan.hints, battery: plan.battery, suggestions: plan.suggestions },
      control: {
        live: s.live,
        starting: !this._graceOver(Math.floor(this.now() / 1000)),
        consumers: s.consumers.filter((c) => c.mode === 'auto' && chosen.includes(c.id)).map((c) => ({ id: c.id, name: this._name(c.id), status: this.status.get(c.id) || 'starting' })),
        log: this.decisions.map((d) => ({ ...d, name: this._name(d.id) })),
      },
    };
  }

  // ---- messages

  _state() { const st = getSetting(this.db, STATE, {}); return { sent: isObj(st.sent) ? st.sent : {}, rt: isObj(st.rt) ? st.rt : {} }; }

  _quiet(key, nowSec) { return this._state().sent[key] > nowSec; }

  _mark(key, until, nowSec) {
    const sent = Object.fromEntries(Object.entries({ ...this._state().sent, [key]: until }).filter(([, v]) => v > nowSec - KEEP_S));
    setSetting(this.db, STATE, { ...this._state(), sent });
  }

  // one push per recipient; during the quiet time the message is dropped, never caught up
  async _deliver(event, params, s) {
    const minute = localMinutes(new Date(this.now()), this.costs.timeZone());
    for (const id of s.notify.events[event]) {
      if (m.inQuiet(s.notify.quiet[id], minute)) continue;
      const fill = (l) => Object.fromEntries(Object.entries(params).map(([k, v]) => [k, typeof v === 'function' ? v(l) : v]));
      try {
        await this.notify.push({ recipientType: 'user', recipientId: id, title: (l) => i18n.t(l, `notify.manager.${event}.title`, fill(l)), body: (l) => i18n.t(l, `notify.manager.${event}.body`, fill(l)), tag: `manager.${event}`, skipGuests: true });
      } catch (err) {
        if (!/No recipient left/.test(err.message)) this.log(`manager: message ${event} failed: ${err.message}`, 'warn');
      }
    }
  }

  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const s = this.settings();
      await this._control(s);
      const wants = (e) => s.notify.events[e].length > 0;
      if (!EVENTS.some(wants)) return;
      const tz = this.costs.timeZone();
      const nowSec = Math.floor(this.now() / 1000);
      const clock = (sec) => hhmm(sec * 1000, tz);
      const num = (v, d) => (l) => i18n.fmtNumber(l, v, d);
      const battery = wants('battery') && s.battery.mode === 'notify';
      if (battery || wants('cheap')) {
        const plan = this.plan();
        const b = plan.battery;
        if (battery && b.state === 'ok' && b.window && b.missingKWh >= 1 && b.saveEur >= s.battery.minSaveEur && !this._quiet('battery', nowSec)) {
          this._mark('battery', Math.max(b.window.to, b.deficitTo), nowSec);
          await this._deliver('battery', { kwh: num(b.missingKWh, 1), from: clock(b.window.from), to: clock(b.window.to), ct: num(b.window.ct, 1), eur: num(b.saveEur, 2) }, s);
        }
        // slot 1 starts within the next 15 minutes
        const slots = plan.slots;
        if (wants('cheap') && slots.length > 1 && !slots[0].cheap && slots[1].cheap && !this._quiet('cheap', nowSec)) {
          let k = 1;
          while (k < slots.length && slots[k].cheap) k += 1;
          const until = slots[1].t + (k - 1) * m.SLOT;
          this._mark('cheap', until, nowSec);
          await this._deliver('cheap', { from: clock(slots[1].t), to: clock(until), ct: num(slots[1].buy, 1) }, s);
        }
      }
      if (wants('surplus')) await this._surplus(s, nowSec, num);
      if (wants('unusual') && localMinutes(new Date(nowSec * 1000), tz) >= 7 * 60 && !this._quiet('unusual', nowSec)) await this._unusual(s, nowSec, num);
    } finally { this.busy = false; }
  }

  // ---- control

  // the value is live AND its source delivered it within staleS; unknown delivery time = not fresh
  _fresh(id, nowSec, staleS) {
    if (!this._live(id) || UNPROVEN.has(this.registry.get(id).connector)) return false;
    const heard = this.registry.heardAt(id);
    // a time from the future (the clock jumped back) is as unclear as an old one
    return heard !== null && Math.abs(nowSec * 1000 - heard) <= staleS * 1000;
  }

  // what the house has to spare in kW (negative = drawn from grid or battery), or null when any reading is missing or stale
  _net(s, nowSec) {
    const es = this.energy.settings();
    const fresh = (id) => this._fresh(id, nowSec, s.staleS);
    if (!es.gridPower || !fresh(es.gridPower)) return null;
    let watts = -this._watts(es.gridPower);
    if (es.batteryPower) {
      if (!fresh(es.batteryPower)) return null;
      const bat = this._watts(es.batteryPower); // + = charging
      if (bat < 0) watts += bat;
      else if (bat > 0 && es.batterySoc) {
        if (!fresh(es.batterySoc)) return null;
        if (this._live(es.batterySoc).value >= s.battery.batteryFirstPct) watts += bat;
      }
    }
    return watts / 1000;
  }

  // next local HH:MM after nowSec, in seconds
  _nextAt(hm, nowSec) {
    const tz = this.costs.timeZone();
    const today = this._today();
    const at = (date) => Math.round(zonedMs(m.parse(date), m.minutesOf(hm), tz) / 1000);
    return at(today) > nowSec ? at(today) : at(m.shift(today, 1));
  }

  // seconds the manager has run this consumer towards the next readyBy
  _ran(r, due, running, nowSec) {
    return (r.due === due ? r.ranS || 0 : 0) + (running && r.lastOnAt ? Math.max(0, nowSec - Math.max(r.lastOnAt, due - 86400)) : 0);
  }

  // the consumer's runtime record after a switch (real or pretended)
  _switched(c, r, value, nowSec) {
    const next = { ...r, sw: c.switchEntityId, lastCmdValue: value, lastCmdAt: nowSec };
    if (value) next.lastOnAt = nowSec;
    else {
      next.lastOffAt = nowSec;
      if (c.readyBy) { const due = this._nextAt(c.readyBy, nowSec); next.due = due; next.ranS = this._ran(r, due, true, nowSec); }
    }
    return next;
  }

  _note(id, action, reason, result, nowSec) {
    this.decisions.unshift({ at: nowSec, id, action, reason, result });
    this.decisions.length = Math.min(this.decisions.length, LOG_KEEP);
  }

  // decides for every consumer in mode auto, then switches at most ONE (off before on; off from the lowest priority, on from the highest)
  async _control(s) {
    const nowSec = Math.floor(this.now() / 1000);
    const chosen = new Set(this._chosen());
    const auto = s.consumers.filter((c) => c.mode === 'auto' && chosen.has(c.id) && c.switchEntityId);
    const st = this._state();
    // no longer auto, or another switch: what was switched before is not ours any more
    let dirty = false;
    for (const [id, r] of Object.entries(st.rt)) {
      if (auto.some((c) => c.id === id && c.switchEntityId === r.sw) || (r.lastCmdValue === undefined && r.pausedUntil === undefined)) continue;
      delete r.lastCmdValue; delete r.pausedUntil; dirty = true;
    }
    for (const id of [...this.dry.keys()]) if (!auto.some((c) => c.id === id && c.switchEntityId === this.dry.get(id).sw)) this.dry.delete(id);
    this.status.clear();
    if (!auto.length || !this._graceOver(nowSec)) { this.hold.clear(); if (dirty) setSetting(this.db, STATE, st); return; }

    const net = this._net(s, nowSec);
    const minute = localMinutes(new Date(nowSec * 1000), this.costs.timeZone());
    const outdoorId = this.view_.outdoorId();
    let price;
    const priceNow = () => {
      if (price === undefined) {
        const day = this.costs.slotPrices(this._today());
        const k = Math.floor((nowSec - day.t0) / m.SLOT);
        price = day.est[k] || typeof day.buy[k] !== 'number' ? null : day.buy[k]; // an estimate is not a price
      }
      return price;
    };
    const ons = [];
    const offs = [];
    for (const c of auto) {
      const skip = (status) => { this.status.set(c.id, status); this.hold.delete(c.id); };
      const sw = c.switchEntityId;
      if (!this._fitsSwitch(this.registry.get(sw))) { skip('noSwitch'); continue; }
      const state = this.registry.getState(sw);
      if (!state || state.available === false || typeof state.value !== 'boolean') { skip('unavailable'); continue; }
      const r = (s.live ? st.rt[c.id] : this.dry.get(c.id)) || {};
      const keep = (next) => { if (s.live) { st.rt[c.id] = next; dirty = true; } else this.dry.set(c.id, next); };
      // a hand on the switch: pause until the end of the time window, else of the day
      const pause = () => {
        keep({ ...r, sw, pausedUntil: c.from && c.to ? this._nextAt(c.to, nowSec) : Math.floor(endOfDay(this.now(), this.costs.timeZone()) / 1000) });
        skip('paused');
      };
      if (r.pausedUntil !== undefined) {
        if (r.pausedUntil > nowSec) { skip('paused'); continue; }
        delete r.pausedUntil; delete r.lastCmdValue; keep(r);
      }
      if (this.arbiter && this.arbiter.getLease(sw)) { pause(); continue; }
      if (s.live && r.lastCmdValue !== undefined && state.value !== r.lastCmdValue && nowSec - r.lastCmdAt >= SETTLE_S) { pause(); continue; }
      const foreign = this.arbiter && this.arbiter.history({ entityId: sw, limit: 20 }).some((h) => h.source !== 'manager' && h.source !== 'manual' && this.now() - h.createdAt < FOREIGN_S * 1000);
      if (foreign) { skip('otherControl'); continue; }
      const on = s.live ? state.value : state.value || r.lastCmdValue === true; // the dry run pretends its own switching
      if (on && r.lastCmdValue !== true) { skip('external'); continue; } // someone else's run is never ended
      if (net === null || (c.belowC !== null && !this._fresh(outdoorId, nowSec, s.staleS))) { skip('stale'); continue; }
      if (this.fail.has(c.id) && this.fail.get(c.id).until > nowSec) { skip('backoff'); continue; }
      const due = c.readyBy ? this._nextAt(c.readyBy, nowSec) : null;
      const left = due === null ? 0 : c.runMin * 60 - this._ran(r, due, on, nowSec);
      const x = {
        on,
        kW: net,
        // really off: it takes nothing (also in the dry run); really on: only a fresh reading counts
        ownKW: !state.value ? 0 : this._fresh(c.id, nowSec, s.staleS) && this.registry.get(c.id).capability === 'power' ? Math.max(0, this._watts(c.id)) / 1000 : null,
        price: c.maxCt === null ? null : priceNow(),
        inWindow: !c.from || !c.to || m.inRange(minute, m.minutesOf(c.from), m.minutesOf(c.to)),
        coldOk: c.belowC === null || this._live(outdoorId).value < c.belowC,
        forced: left > 0 && due - nowSec <= left + 60,
      };
      const d = m.decide(c, x, this.hold.get(c.id) || {}, r, nowSec);
      this.hold.set(c.id, d.hold);
      this.status.set(c.id, d.status);
      if (d.action) (d.action === 'on' ? ons : offs).push({ c, r, action: d.action, reason: d.reason });
    }
    if (dirty) setSetting(this.db, STATE, st);
    const records = s.live ? Object.values(st.rt) : [...this.dry.values()];
    if (records.some((r) => r.lastCmdAt !== undefined && nowSec - r.lastCmdAt < SETTLE_S)) return;
    const pick = offs.length ? offs[offs.length - 1] : ons[0];
    if (!pick) return;
    this.hold.delete(pick.c.id);
    if (!s.live) {
      this.dry.set(pick.c.id, this._switched(pick.c, pick.r, pick.action === 'on', nowSec));
      this._note(pick.c.id, pick.action, pick.reason, 'would', nowSec);
      return;
    }
    await this._send(pick.c.id, pick.c.switchEntityId, pick.action === 'on', pick.reason);
  }

  // THE command path of the manager. Everything is read again right before sending.
  async _send(id, entityId, value, reason) {
    const nowSec = Math.floor(this.now() / 1000);
    const s = this.settings();
    const c = s.consumers.find((x) => x.id === id);
    if (!s.live || !this.arbiter || !this._graceOver(nowSec) || !c || c.mode !== 'auto' || c.switchEntityId !== entityId
      || !this._chosen().includes(id) || !this._fitsSwitch(this.registry.get(entityId))) return;
    const why = { surplus: () => `surplus ${reason.v.toFixed(1)} kW`, price: () => `price ${reason.v} ct`, deadline: () => 'deadline', noSurplus: () => 'surplus gone', done: () => 'run finished', window: () => 'outside the time window', cold: () => 'temperature' }[reason.k]();
    let res;
    try {
      res = await this.arbiter.command({ entityId, value: value === true, source: 'manager', actor: `manager:${id}`, reason: why, respectOverride: true });
    } catch (err) { res = { status: 'failed', reason: err.message }; }
    const action = value ? 'on' : 'off';
    const st = this._state();
    const r = st.rt[id] || {};
    if (res.status === 'failed') {
      const n = (this.fail.has(id) ? this.fail.get(id).n : 0) + 1;
      this.fail.set(id, { n, until: nowSec + Math.min(15, 2 ** (n - 1)) * 60 });
      this.log(`manager: switching failed: ${res.reason}`, 'warn');
      this._note(id, action, reason, 'failed', nowSec);
      return;
    }
    this.fail.delete(id);
    if (res.status === 'skipped') {
      st.rt[id] = { ...r, sw: entityId, pausedUntil: c.from && c.to ? this._nextAt(c.to, nowSec) : Math.floor(endOfDay(this.now(), this.costs.timeZone()) / 1000) };
      setSetting(this.db, STATE, st);
      this._note(id, action, reason, 'skipped', nowSec);
      return;
    }
    st.rt[id] = this._switched(c, r, value, nowSec);
    setSetting(this.db, STATE, st);
    this._note(id, action, reason, 'sent', nowSec);
    const num = reason.v === undefined ? 0 : reason.v;
    await this._deliver('switched', { name: this._name(id), state: (l) => i18n.t(l, `mgr.done.${action}`), reason: (l) => i18n.t(l, `mgr.reason.${reason.k}`, { v: i18n.fmtNumber(l, num, 1) }) }, s);
  }

  // surplus in kW, or null when the readings are missing or stale
  _surplusKW(s, nowSec) {
    const es = this.energy.settings();
    const grid = this._live(es.gridPower);
    // messages only: the age of the grid value is enough here; switching checks every value (_net)
    if (!grid || !this._fresh(es.gridPower, nowSec, s.staleS)) return null;
    let watts = Math.max(0, -this._watts(es.gridPower));
    if (es.batteryPower) {
      const bat = this._watts(es.batteryPower);
      if (bat === null) return null;
      const soc = this._live(es.batterySoc);
      if (bat > 0 && soc && soc.value >= s.battery.batteryFirstPct) watts += bat;
    }
    return watts / 1000;
  }

  async _surplus(s, nowSec, num) {
    const kW = this._surplusKW(s, nowSec);
    const minute = localMinutes(new Date(nowSec * 1000), this.costs.timeZone());
    const chosen = new Set(this._chosen());
    const outdoor = this._live(this.view_.outdoorId());
    for (const c of s.consumers) {
      const e = this.registry.get(c.id);
      const running = e && e.capability === 'power' && this._watts(c.id) > 100;
      const ok = c.mode === 'notify' && chosen.has(c.id) && c.onKW !== null && kW !== null && kW >= c.onKW && !running
        && (!c.from || !c.to || m.inRange(minute, m.minutesOf(c.from), m.minutesOf(c.to)))
        && (c.belowC === null || (outdoor !== null && outdoor.value < c.belowC));
      if (!ok) { this.since.delete(c.id); continue; }
      if (!this.since.has(c.id)) this.since.set(c.id, nowSec);
      if (nowSec - this.since.get(c.id) < SWELL_S || this._quiet(`surplus:${c.id}`, nowSec)) continue;
      this._mark(`surplus:${c.id}`, nowSec + AGAIN_S, nowSec);
      await this._deliver('surplus', { name: this._name(c.id), kw: num(kW, 1) }, s);
    }
  }

  // once a day: a consumer used more than twice what the days before led to expect, and more than 1 kWh
  async _unusual(s, nowSec, num) {
    const tz = this.costs.timeZone();
    const today = this._today();
    const yesterday = m.shift(today, -1);
    this._mark('unusual', m.dayInfo(m.shift(today, 1), tz).t0, nowSec);
    if (!s.learn.enabled) return;
    const y = m.dayInfo(yesterday, tz);
    const home = this._home(yesterday);
    const covered = m.coveredDays(home, { tz, today: yesterday });
    for (const id of this._chosen()) {
      const key = `c:${id}`;
      if (s.learn.skip.includes(key)) continue;
      const actual = this.costs.slotRows(key, y.t0, y.t0 + y.n * m.SLOT).reduce((a, r) => a + r.wh / 1000, 0);
      if (!(actual > 1)) continue;
      const model = m.learn(this._rows(key, yesterday), { tz, today: yesterday, covered: covered.size ? covered : null, firstSec: this.costs.firstSlot(key) });
      const expected = m.expectedDayKWh(model, yesterday, null);
      if (model.days >= m.MIN_DAYS && actual > 2 * expected) await this._deliver('unusual', { name: this._name(id), kwh: num(actual, 1), usual: num(expected, 1) }, s);
    }
  }
}

module.exports = { Manager, EVENTS, MAX_CONSUMERS };
