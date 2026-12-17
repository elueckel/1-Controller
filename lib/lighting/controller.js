'use strict';

// Outdoor lighting controller: one pass per area decides (pure model.decide) and then sends what differs.
// Level-triggered, so a restart, an unavailable lamp or a lease ending is picked up on the next pass. A lamp that something
// external switched off while it should be on is switched on again (settle 20 s, at most every 10 min); other drift is ignored.
// Every device write goes through Arbiter.command (source 'lighting'); areas are dry run until the owner
// switches one live: a dry-run area only records the decision and never calls the Arbiter.
const { getSetting, setSetting } = require('../core/db');
const i18n = require('../core/i18n');
const M = require('./model');

const KEY = 'lighting';
const STATE_KEY = 'lighting.state';
const TICK_MS = 20000;
const DEBOUNCE_MS = 150;
const MIN_GAP_MS = 2000; // between two commands to one lamp
const SETTLE_MS = 20000; // after our own command a lamp may still report the old state
const REASSERT_MS = 600000; // at most one re-set per lamp in this time
const LOG_MAX = 50;
const LAMP_CAPS = new Set(['switch', 'dimmer', 'colour']);
const TRIGGER_CAPS = new Set(M.TRIGGER_CAPS);
// lamp statuses that mean "this lamp is not following the area right now" (hint lampsNotSet)
const NOT_SET = new Set(['manual', 'unavailable', 'failed', 'drift', 'wrongType']);
// a lock or door that just became reachable/open: UNLOCKED or OPEN (lock), OPEN or TILTED (contact)
const opens = (cap, v) => (cap === 'lock' ? v === 'UNLOCKED' || v === 'OPEN' : v === 'OPEN' || v === 'TILTED');
const WHY_EN = { day: 'daylight, off', baseline: 'dark, base light', event: 'event light', motion: 'motion light', trigger: 'trigger light', curfewOff: 'quiet hours, off' };

class Lighting {
  constructor({ db, bus, registry, calendar, groups = { get: () => null }, arbiter, log = () => {}, now = Date.now }) {
    Object.assign(this, { db, bus, registry, calendar, groups, arbiter, log, now });
    this.state = getSetting(db, STATE_KEY, {}); // areaId -> {dark: {active, since}}; written on transitions only
    this.rt = new Map(); // areaId -> runtime (memory only)
    this.view = new Map(); // areaId -> last pass result for the page
    this.dlog = []; // decision log, newest first, max LOG_MAX; memory only
    this.watch = new Set();
    this.isReady = false; // no commands before the first full HCU state
    this.inflight = Promise.resolve();
    this.timer = this.debounce = this.wake = null;
    this.onState = this.onLease = this.onEvent = null;
    this.presses = new Map(); // button entityId -> time of its last press (memory only)
  }

  ready() { this.isReady = true; this.safeTick(); }

  settle() { return this.inflight; }

  // --- storage ------------------------------------------------------------------------

  areas() { return structuredClone(getSetting(this.db, KEY, { areas: [] }).areas || []); }

  _write(areas) { setSetting(this.db, KEY, { areas }); }

  _ctx(otherAreas) { return { registry: this.registry, groups: this.groups, otherAreas }; }

  // Save never touches `live`: a new area is dry run, an update keeps the stored value even if the body says otherwise.
  saveArea(body) {
    const areas = this.areas();
    const old = body && areas.find((a) => a.id === body.id);
    const a = M.validateArea({ ...body, live: old ? old.live : false }, this._ctx(areas.filter((x) => !old || x.id !== old.id)));
    this._write(old ? areas.map((x) => (x.id === a.id ? a : x)) : [...areas, a]);
    this.safeTick();
    return a;
  }

  deleteArea(id) { // reverts nothing: lamps stay as they are
    const areas = this.areas();
    if (!areas.some((a) => a.id === id)) return false;
    this._write(areas.filter((a) => a.id !== id));
    delete this.state[id];
    setSetting(this.db, STATE_KEY, this.state);
    this.rt.delete(id);
    this.view.delete(id);
    return true;
  }

  // the only way to change `live`
  setLive(id, live) {
    if (typeof live !== 'boolean') throw new M.LightingError('live must be true or false');
    const areas = this.areas();
    const a = areas.find((x) => x.id === id);
    if (!a) return null;
    a.live = live;
    this._write(areas);
    const rt = this.rt.get(id);
    if (rt) for (const l of rt.lamps.values()) { l.lastKey = null; l.backoff = null; } // going live re-asserts (a matching lamp gets no command)
    this.safeTick();
    return a;
  }

  // like Climate.resume: release the leases of the area's lamps and forget what was sent
  resume(id) {
    const a = this.areas().find((x) => x.id === id);
    if (!a) return null;
    let n = 0;
    for (const l of M.expandLamps(a.lamps, this._ctx([]), { strict: false })) {
      if (this.arbiter.release(l.entityId)) n++;
      const s = this._lamp(this._rt(id), l.entityId);
      s.lastKey = null; s.backoff = null;
    }
    this.safeTick();
    return n;
  }

  // counts only (getStatus)
  status() {
    const areas = this.areas();
    return { areas: areas.length, live: areas.filter((a) => a.live).length, lastTickAt: this.lastTickAt || null };
  }

  // --- evaluation ---------------------------------------------------------------------

  _rt(id) {
    let r = this.rt.get(id);
    if (!r) {
      const saved = (this.state[id] || {}).dark;
      r = { dark: saved ? { active: saved.active, since: saved.since, pend: null } : null, lamps: new Map(), sensors: new Map(), trig: new Map(), pressSeen: new Map(), via: 'motion', viaName: null, ignored: new Set(), lastSeenAt: null, lastOwnAt: null, busy: false, sig: null };
      this.rt.set(id, r);
    }
    return r;
  }

  _lamp(rt, id) {
    let l = rt.lamps.get(id);
    if (!l) { l = { lastKey: null, lastSentAt: 0, reassertAt: 0, offSince: null, offLogged: false, backoff: null, status: null }; rt.lamps.set(id, l); }
    return l;
  }

  _readNumber(id) {
    const s = id && this.registry.getState(id);
    return s && s.available !== false && typeof s.value === 'number' && Number.isFinite(s.value) ? s.value : null;
  }

  // Motion sensors: counted-true = true and not an own-light false trigger. Triggers (button, lock, contact) fire once per
  // real change; the first value after a restart or after the device was unavailable never fires (a lock left unlocked must
  // not hold the light on). Both start the same hold window. Triggers are only read, never commanded.
  // ponytail: a lock flipping twice inside the 150 ms debounce is missed.
  _motion(a, rt, now) {
    let any = false;
    const seen = [];
    for (const id of a.motionIds) {
      const s = this.registry.getState(id);
      const v = Boolean(s && s.available !== false && s.value === true);
      const was = rt.sensors.get(id) === true;
      rt.sensors.set(id, v);
      if (!v) { rt.ignored.delete(id); continue; }
      if (!was && rt.lastOwnAt != null && now - rt.lastOwnAt <= a.motion.ignoreAfterOwnS * 1000) rt.ignored.add(id);
      if (!rt.ignored.has(id)) {
        any = true;
        const e = this.registry.get(id);
        if (e) seen.push(e.alias || e.name);
      }
    }
    if (any) { rt.lastSeenAt = now; rt.via = 'motion'; }
    for (const id of a.triggerIds || []) {
      const e = this.registry.get(id);
      const s = this.registry.getState(id);
      if (!e || e.present === false || !TRIGGER_CAPS.has(e.capability) || !s || s.available === false) { rt.trig.delete(id); rt.pressSeen.delete(id); continue; }
      let fired = false;
      if (e.capability === 'button') {
        const p = this.presses.get(id) || 0;
        if (!rt.pressSeen.has(id)) rt.pressSeen.set(id, p);
        else if (p > rt.pressSeen.get(id)) { rt.pressSeen.set(id, p); fired = true; }
      } else {
        fired = rt.trig.has(id) && rt.trig.get(id) !== s.value && opens(e.capability, s.value);
        rt.trig.set(id, s.value);
      }
      if (fired) { rt.lastSeenAt = now; rt.via = 'trigger'; rt.viaName = e.alias || e.name; }
    }
    const holdMs = a.motion.holdMin * 60000;
    const until = rt.lastSeenAt == null ? null : rt.lastSeenAt + holdMs;
    return { active: any || (until != null && now < until), until, via: rt.via, name: rt.viaName, seen };
  }

  _evaluate(a, now) {
    const rt = this._rt(a.id);
    const tz = this.calendar.timeZone();
    const ctx = this.calendar.context(now);
    const lux = a.dark.mode === 'lux' ? this._readNumber(a.dark.luxEntityId) : null;
    const ds = M.darkStep(rt.dark, { dark: a.dark, lux, sunElevationDeg: ctx.sunElevationDeg, now });
    if (!rt.dark || rt.dark.active !== ds.state.active) {
      this.state[a.id] = { dark: { active: ds.state.active, since: ds.state.since } };
      setSetting(this.db, STATE_KEY, this.state);
    }
    rt.dark = ds.state;
    const cf = M.curfewActive(a.curfew, now, tz);
    const motion = this._motion(a, rt, now);
    const d = M.decide(a, { dark: ds.dark, curfew: cf ? a.curfew : null, event: M.eventFor(a, now, tz), motion });
    const hints = [];
    if (ds.hint) hints.push(ds.hint);
    if (this.calendar.location().fallback) hints.push('location');
    const sense = {
      lux, luxAt: lux === null ? null : this.registry.heardAt(a.dark.luxEntityId), sunDeg: ctx.sunElevationDeg,
      since: ds.state.since, switchAt: ds.state.pend == null ? null : ds.state.pend + a.dark.dwellMin * 60000, seen: motion.seen,
    };
    return { rt, d, dark: ds.dark, curfew: cf, motion, hints, sense };
  }

  // one pass over all areas; commands run afterwards, sequentially
  tick() {
    const now = this.now();
    this.lastTickAt = now;
    const watch = new Set();
    let wakeAt = Infinity;
    const jobs = [];
    const areas = this.areas();
    for (const a of areas) {
      let r;
      try { r = this._evaluate(a, now); } catch (err) { this.log(`Lighting area "${a.name}" failed: ${err.message}`, 'err'); continue; }
      const lamps = [];
      const flat = M.expandLamps(a.lamps, this._ctx([]), { strict: false });
      a.motionIds.forEach((id) => watch.add(id));
      (a.triggerIds || []).forEach((id) => watch.add(id));
      if (a.dark.luxEntityId) watch.add(a.dark.luxEntityId);
      for (const lk of [a.baseline, a.motion.look, ...a.events.map((x) => x.look)]) if (lk.sceneEntityId) watch.add(lk.sceneEntityId);
      const sc = this._scene(r, flat, watch);
      for (const l of flat) {
        watch.add(l.entityId);
        const info = this._plan(a, r, l, now, sc);
        lamps.push(info.view);
        if (info.job) jobs.push(info.job);
        if (info.wakeAt) wakeAt = Math.min(wakeAt, info.wakeAt);
      }
      if (r.motion.until != null && r.motion.until > now) wakeAt = Math.min(wakeAt, r.motion.until + 50);
      if (a.live && lamps.some((l) => l.status && NOT_SET.has(l.status.key))) r.hints.push('lampsNotSet');
      this._log(a, r);
      this.view.set(a.id, { id: a.id, d: r.d, dark: r.dark, curfew: r.curfew, motion: r.motion, hints: r.hints, sense: r.sense, lamps });
    }
    for (const id of [...this.view.keys()]) if (!areas.some((a) => a.id === id)) this.view.delete(id);
    this.watch = watch;
    clearTimeout(this.wake);
    this.wake = null;
    if (Number.isFinite(wakeAt)) { this.wake = setTimeout(() => this.safeTick(), Math.max(wakeAt - now, 50)); this.wake.unref(); }
    this._dispatch(areas, jobs);
  }

  // registry ids of the lamps a Hue scene recalls (the Arbiter's expandEcho: the same list it checks leases on)
  sceneMembers(sceneEntity) { return this.arbiter.expandEcho(sceneEntity) || []; }

  // The decided look's Hue scene, if it is usable: {id, name, ids (member lamps in this area), blocked, active}.
  // null = per-lamp values (hint sceneMissing when the look names a scene we cannot use). `blocked`: a member lamp (even
  // outside the area) holds a manual lease, so the Arbiter would refuse the recall; the free lamps then get their own values.
  _scene(r, flat, watch) {
    const sid = r.d.look && r.d.look.sceneEntityId;
    if (!sid) return null;
    const e = this.registry.get(sid);
    const st = this.registry.getState(sid);
    const all = e && e.present && e.capability === 'scene' && e.connector === 'hue' ? this.sceneMembers(e) : [];
    const ids = new Set(flat.map((l) => l.entityId).filter((id) => all.includes(id)));
    if (!st || st.available === false || !ids.size) { r.hints.push('sceneMissing'); return null; }
    all.forEach((id) => watch.add(id));
    return { id: sid, name: e.alias || e.name, ids, blocked: all.some((id) => this.arbiter.getLease(id)), active: st.value === 'active', jobMade: false };
  }

  // what one lamp should show and whether a command is due now
  _plan(a, r, lamp, now, sc = null) {
    const e = this.registry.get(lamp.entityId);
    const state = this.registry.getState(lamp.entityId);
    const s = this._lamp(r.rt, lamp.entityId);
    const view = { entityId: lamp.entityId, name: e ? e.alias || e.name : lamp.entityId, capability: e ? e.capability : null, status: null, target: null };
    const done = (status, extra = {}) => { s.status = status; view.status = status; return { view, ...extra }; };
    if (!e || !e.present || !LAMP_CAPS.has(e.capability)) return done({ key: 'wrongType', p: {} });
    if (!state || state.available === false) { s.lastKey = null; s.offSince = null; return done({ key: 'unavailable', p: {} }); }
    const kind = M.lampKind(e, state.attrs || {}, lamp.use);
    const target = M.lampTarget(r.d.look, kind, state.attrs || {});
    const key = M.targetKey(target);
    view.target = target;
    view.kind = kind;
    const lease = this.arbiter.getLease(lamp.entityId);
    if (lease) { s.lastKey = null; s.offSince = null; return done({ key: 'manual', p: { until: lease.until } }); }
    // ponytail: scene lamps are not re-set on external off; the scene state per lamp says too little
    if (sc && !sc.blocked && sc.ids.has(lamp.entityId)) return this._planScene(a, r, lamp, now, sc, s, view, done);
    let reassert = false;
    const a2 = state.attrs || {};
    const off = state.value === false || state.value === 0 || a2.on === false;
    if (!off) s.offLogged = false; // one log line per off: only a lamp seen on again counts as a new one
    if (s.lastKey !== key) s.offSince = null;
    else {
      // ponytail: only "should be on, reports off"; brightness/colour drift is ignored (Hue gamut and rounding would loop)
      const on = target.value === true || (typeof target.value === 'number' && target.value > 0);
      if (!(on && off && !M.matchesTarget(target, state))) { s.offSince = null; return done({ key: 'set', p: { target } }); }
      // quiet time counts from the moment the lamp was seen off (and from our last command), not from the last command alone
      if (s.offSince == null) s.offSince = now;
      const wait = SETTLE_MS + (target.transitionMs || 0);
      // inside the settle time of our own command an "off" is only a late echo, not someone else
      if (!s.offLogged && now - s.lastSentAt >= wait) this._logOffOutside(a, r, view.name, s);
      if (now - s.offSince < wait || now - s.lastSentAt < wait) return done({ key: 'set', p: { target } }, { wakeAt: Math.max(s.offSince, s.lastSentAt) + wait + 10 });
      if (now - s.reassertAt < REASSERT_MS) return done({ key: 'drift', p: { until: s.reassertAt + REASSERT_MS } }, { wakeAt: s.reassertAt + REASSERT_MS });
      reassert = true;
    }
    if (s.lastKey == null && M.matchesTarget(target, state)) { s.lastKey = key; return done({ key: 'set', p: { target } }); }
    if (!a.live) return done({ key: 'wouldSet', p: { target } });
    if (!this.isReady) return done({ key: 'starting', p: {} });
    if (s.backoff && now < s.backoff.nextTryAt) return done({ key: 'failed', p: {} }, { wakeAt: s.backoff.nextTryAt });
    if (now - s.lastSentAt < MIN_GAP_MS) return done({ key: 'wait', p: {} }, { wakeAt: s.lastSentAt + MIN_GAP_MS + 10 });
    if (reassert) { s.reassertAt = now; s.offSince = null; s.lastKey = null; }
    return done({ key: 'wouldSet', p: { target } }, { job: { areaId: a.id, area: a, lampId: lamp.entityId, target, key, reason: r.d.reason } });
  }

  // lamp that the event's scene covers: one recall for all of them (key scene:<id>); a restart with the scene already active sends nothing
  _planScene(a, r, lamp, now, sc, s, view, done) {
    const key = `scene:${sc.id}`;
    view.target = { scene: sc.name };
    view.kind = 'scene';
    const p = { name: sc.name };
    if (s.lastKey === key) return done({ key: 'setScene', p });
    if (s.lastKey == null && sc.active) { s.lastKey = key; return done({ key: 'setScene', p }); }
    if (!a.live) return done({ key: 'wouldScene', p });
    if (!this.isReady) return done({ key: 'starting', p: {} });
    if (s.backoff && now < s.backoff.nextTryAt) return done({ key: 'failed', p: {} }, { wakeAt: s.backoff.nextTryAt });
    if (now - s.lastSentAt < MIN_GAP_MS) return done({ key: 'wait', p: {} }, { wakeAt: s.lastSentAt + MIN_GAP_MS + 10 });
    if (sc.jobMade) return done({ key: 'wouldScene', p });
    sc.jobMade = true;
    const look = r.d.look;
    const target = { value: 'active', ...(look.transitionS > 0 ? { transitionMs: Math.round(look.transitionS * 1000) } : {}) };
    return done({ key: 'wouldScene', p }, { job: { areaId: a.id, area: a, lampId: lamp.entityId, scene: { id: sc.id, name: sc.name, lampIds: [...sc.ids] }, target, key, reason: r.d.reason } });
  }

  _dispatch(areas, jobs) {
    const by = new Map();
    for (const j of jobs) { if (!by.has(j.areaId)) by.set(j.areaId, []); by.get(j.areaId).push(j); }
    for (const [id, list] of by) {
      const rt = this.rt.get(id);
      if (!rt || rt.busy) continue; // one run per area in flight; the echo or the next tick re-evaluates
      rt.busy = true;
      this.inflight = this.inflight.then(() => this._send(rt, list)).catch((err) => this.log(`Lighting send failed: ${err.message}`, 'err')).then(() => { rt.busy = false; });
    }
  }

  async _send(rt, list) {
    for (const j of list) {
      // the area may have gone dry run or been deleted since the job was planned (earlier jobs await the Arbiter): re-read, never send for a dry-run area
      const cur = this.areas().find((a) => a.id === j.areaId);
      if (!cur || cur.live !== true) continue;
      const flat = M.expandLamps(cur.lamps, this._ctx([]), { strict: false });
      // checked again at send time: a tampered settings row can only ever reach switch/dimmer/colour entities of its own area
      // (and, for a scene job, a Hue scene entity whose member lamps are all in the area's own list)
      const e = this.registry.get(j.scene ? j.scene.id : j.lampId);
      const ids = j.scene ? j.scene.lampIds : [j.lampId];
      if (!e || !ids.every((id) => flat.some((l) => l.entityId === id))) continue;
      if (j.scene ? e.capability !== 'scene' || e.connector !== 'hue' : !LAMP_CAPS.has(e.capability)) continue;
      const at = this.now();
      rt.lastOwnAt = at;
      let r;
      try {
        r = await this.arbiter.command({ entityId: e.id, ...j.target, source: 'lighting', actor: `lighting:${j.areaId}`, reason: `${WHY_EN[j.reason.key] || j.reason.key} (${cur.name})`, respectOverride: true });
      } catch (err) { r = { status: 'failed', reason: err.message }; }
      for (const id of ids) {
        const lamp = this._lamp(rt, id);
        lamp.lastSentAt = at;
        if (r.status === 'failed') {
          const fails = (lamp.backoff ? lamp.backoff.fails : 0) + 1;
          lamp.backoff = { fails, nextTryAt: this.now() + Math.min(2 ** (fails - 1), 15) * 60000 };
          lamp.status = { key: 'failed', p: {} };
        } else if (r.status === 'skipped') {
          lamp.lastKey = null;
          lamp.status = { key: 'manual', p: { until: r.lease ? r.lease.until : null } };
        } else {
          lamp.lastKey = j.key; lamp.backoff = null;
          lamp.status = j.scene ? { key: 'setScene', p: { name: j.scene.name } } : { key: 'set', p: { target: j.target } };
        }
        const v = this.view.get(j.areaId);
        const lv = v && v.lamps.find((x) => x.entityId === id);
        if (lv) lv.status = lamp.status;
      }
    }
  }

  _logOffOutside(a, r, name, s) {
    s.offLogged = true;
    this._push({ at: s.offSince, areaId: a.id, area: a.name, kind: r.d.kind, look: r.d.look, reason: { key: 'offOutside', p: { name } }, live: a.live, note: true });
    const params = { name, area: a.name };
    this.log(i18n.t(i18n.household(), 'log.code.lighting.offOutside', params), 'info', { code: 'lighting.offOutside', params });
  }

  _push(row) {
    this.dlog.unshift(row);
    if (this.dlog.length > LOG_MAX) this.dlog.length = LOG_MAX;
  }

  _log(a, r) {
    const sig = `${r.d.kind}|${r.d.reason.key}|${JSON.stringify(r.d.look)}`;
    if (r.rt.sig === sig) {
      // a running motion light moves "until": keep the newest decision row true, without a new row
      const row = r.d.reason.p.until !== undefined && this.dlog.find((x) => x.areaId === a.id && !x.note);
      if (row) row.reason = r.d.reason;
      return;
    }
    const first = r.rt.sig === null;
    r.rt.sig = sig;
    if (first && r.d.kind === 'off') return; // nothing to tell at the first quiet pass
    this._push({ at: this.now(), areaId: a.id, area: a.name, kind: r.d.kind, look: r.d.look, reason: r.d.reason, live: a.live });
  }

  // --- views (for the page) -------------------------------------------------------------

  decisionLog(lang = i18n.household()) {
    const tz = this.calendar.timeZone();
    return this.dlog.map((x) => ({ ...x, text: M.reasonText(x.reason, lang, tz) }));
  }

  areasView(lang = i18n.household()) {
    const tz = this.calendar.timeZone();
    return this.areas().map((a) => {
      const v = this.view.get(a.id);
      if (!v) return { id: a.id, name: a.name, live: a.live, decision: null, lamps: [], hints: [] };
      return {
        id: a.id, name: a.name, live: a.live, dark: v.dark, curfew: v.curfew, hints: v.hints,
        decision: { kind: v.d.kind, look: v.d.look, reason: v.d.reason, text: M.reasonText(v.d.reason, lang, tz) },
        lamps: v.lamps.map((l) => ({ ...l, text: l.status ? M.statusText(l.status, lang, tz) : '' })),
        senseText: M.senseText(v.sense, a.dark, v.dark, lang, tz, this.now()),
      };
    });
  }

  // --- lifecycle ------------------------------------------------------------------------

  safeTick() {
    try { this.tick(); } catch (err) { this.log(`Lighting tick failed: ${err.message}`, 'err'); }
  }

  start() {
    this.safeTick();
    const loop = () => { this.timer = setTimeout(() => { this.safeTick(); loop(); }, TICK_MS); this.timer.unref(); };
    loop();
    // a lamp, sensor or lease change re-evaluates 150 ms later, so motion reacts fast; bursts collapse into one pass
    const later = () => {
      if (this.debounce) return;
      this.debounce = setTimeout(() => { this.debounce = null; this.safeTick(); }, DEBOUNCE_MS);
      this.debounce.unref();
    };
    this.onState = (s) => { if (this.watch.has(s.entityId)) later(); };
    this.onLease = (e) => { if (this.watch.has(e.entityId)) later(); };
    // a button press is an event, not a state: remember when it came (only while ready and only for watched buttons)
    this.onEvent = (e) => { if (this.isReady && this.watch.has(e.entityId)) { this.presses.set(e.entityId, this.now()); later(); } };
    this.bus.on('state.changed', this.onState);
    this.bus.on('device.event', this.onEvent);
    this.bus.on('lease.changed', this.onLease);
  }

  stop() {
    clearTimeout(this.timer);
    clearTimeout(this.debounce);
    clearTimeout(this.wake);
    this.debounce = this.wake = null;
    if (this.onState) this.bus.off('state.changed', this.onState);
    if (this.onLease) this.bus.off('lease.changed', this.onLease);
    if (this.onEvent) this.bus.off('device.event', this.onEvent);
    this.onState = this.onLease = this.onEvent = null;
  }
}

module.exports = { Lighting };
