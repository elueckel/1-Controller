'use strict';

const { randomBytes } = require('node:crypto');

const { getSetting, setSetting } = require('../core/db');
const { localMinutes, hhmm } = require('../core/time');
const { evaluate, evaluateConditionsOnly, evalCondition, conditionSummary, branchLabel, keyOf } = require('./engine');
const { MAX, validateRule } = require('./schema');
const { keyLabel, keyUsers, logHint } = require('./keys');
const simulator = require('./simulator');
const { ACTIONS, runAction } = require('./actions');
const { runDueJobs } = require('./jobs');
const { unlocks, unlocksExternal, unlocksAny, touchesLock, sendsOut, untrustedKeySource, readsPresence, presenceTainted } = require('../panels/model');
const i18n = require('../core/i18n');

const PCT_CAPS = new Set(['dimmer', 'shutter', 'colour']); // same as isPct in rules-model.mjs

// a 'keypress' condition anywhere in the rule (also inside a group): such a rule runs "because of the press" too
const hasKeyCondition = (list) => (list || []).some((c) => c && (c.kind === 'keypress' || hasKeyCondition(c.conditions)));

const DEFAULTS = { cooldownSeconds: 1, logRetentionDays: 30, catchUpMinutes: 15 };
const COALESCE_MS = 200;

class RulesRuntime {
  constructor({ db, bus, registry, arbiter, calendar, variables, groups, notify, store, getConnector = () => null, sceneLamps = () => null,
    log = () => {}, keyAreas = () => [], now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    Object.assign(this, { db, bus, registry, arbiter, calendar, variables, groups, notify, store, getConnector, sceneLamps, log, keyAreas, now, sleep });
    this.isReady = false;
    this.prevMinute = null;
    this.lastEvalMs = null;
    this.prevValues = {};
    this.triggerState = {};
    this.seen = new Set(); // value keys that had a non-null value in a finished pass since start
    this.cooldown = new Map(); // ruleId -> until (ms)
    this.edits = new Map(); // ruleId -> saves/switches/deletes since start (memory only)
    this.timer = null;
    this.tickTimer = null;
    // fresh start for a rule's hysteresis/dwell state after save/enable/disable/delete
    const clear = ({ id }) => {
      this.edits.set(id, (this.edits.get(id) || 0) + 1); // running sequences of this rule stop (runActions)
      for (const k of Object.keys(this.triggerState)) if (k.startsWith(`${id}:`)) delete this.triggerState[k];
    };
    if (bus) { bus.on('rule.changed', clear); bus.on('rule.deleted', clear); }
  }

  settings() { return { ...DEFAULTS, ...getSetting(this.db, 'rules', {}) }; }

  // webhooks.allowUnlock (default false): a bearer token alone may not open a door through a webhook rule
  webhookSettings() { return { allowUnlock: false, ...getSetting(this.db, 'webhooks', {}) }; }

  setWebhookSettings(patch) {
    const next = { ...this.webhookSettings(), ...patch };
    setSetting(this.db, 'webhooks', next);
    return next;
  }

  setSettings(patch) {
    const next = { ...this.settings(), ...patch };
    setSetting(this.db, 'rules', next);
    return next;
  }

  // --- exceptions (settings row rules.skips) -------------------------------------
  // Skip automatic triggers of a rule or category for a window. Rules that lock or message people are never skippable.
  // runNow, webhooks and pending jobs ignore skips. Cached: skipFor runs in the hot rules pass.
  _skipRows() {
    return this._skips || (this._skips = getSetting(this.db, 'rules.skips', []));
  }

  skips(ms = this.now()) { return this._skipRows().filter((s) => s.until > ms); }

  addSkip({ ruleId = null, category = null, from, until, by } = {}) {
    if (Boolean(ruleId) === Boolean(category)) throw new Error('exactly one of ruleId or category');
    const ms = this.now();
    if (!Number.isInteger(from) || !Number.isInteger(until) || from >= until) throw new Error('from must be before until');
    if (until > ms + 31 * 86400000) throw new Error('until must be within 31 days');
    const live = this.skips(ms);
    if (live.length >= 100) throw new Error('too many exceptions');
    const skip = { id: randomBytes(6).toString('hex'), ruleId: ruleId || null, category: category || null, from, until, by: String(by || ''), createdAt: ms };
    this._save([...live, skip]);
    return skip;
  }

  removeSkips({ id, ruleId, category } = {}) {
    const all = this.skips();
    const keep = all.filter((s) => !((id && s.id === id) || (ruleId && s.ruleId === ruleId) || (category && s.category === category)));
    if (keep.length !== all.length) this._save(keep);
    return all.length - keep.length;
  }

  _save(rows) {
    setSetting(this.db, 'rules.skips', rows);
    this._skips = rows;
  }

  skipFor(rule, ms = this.now()) {
    const rows = this._skipRows();
    if (!rows.length || touchesLock(rule) || sendsOut(rule)) return null;
    return rows.find((s) => s.from <= ms && ms < s.until && (s.ruleId ? s.ruleId === rule.id : s.category === rule.category)) || null;
  }

  // --- wiring ------------------------------------------------------------------

  _safe(fn) {
    try { Promise.resolve(fn()).catch((err) => this.log(`Rules: ${err.message}`, 'err')); } catch (err) { this.log(`Rules: ${err.message}`, 'err'); }
  }

  _coalesce() {
    if (!this.isReady || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this._safe(() => this.evaluateAll()); }, COALESCE_MS);
    this.timer.unref();
  }

  // The 20 s tick would run a short follow-up (seconds) late: evaluate once more right after its due time.
  wakeAt(dueMs) {
    this.wakes = this.wakes || new Map();
    if (this.wakes.has(dueMs)) return;
    const t = setTimeout(() => { this.wakes.delete(dueMs); this._safe(() => this.evaluateAll()); }, Math.max(0, dueMs - this.now()) + 50);
    t.unref();
    this.wakes.set(dueMs, t);
  }

  stop() {
    for (const t of (this.wakes || new Map()).values()) clearTimeout(t);
    if (this.wakes) this.wakes.clear();
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.timer) clearTimeout(this.timer);
    this.tickTimer = this.timer = null;
  }

  start() {
    this.bus.on('state.changed', () => this._coalesce());
    this.bus.on('variable.changed', () => this._coalesce());
    this.bus.on('device.event', (e) => {
      if (!this.isReady || !e.entityId) return;
      this.store.append({ verdict: 'info', message: `Tastendruck ${e.eventType}`, detail: this._keyDetail(e) });
      // trust comes from the registry entry of the button, never from what the sender of the event says
      const untrusted = untrustedKeySource(this.registry.get(e.entityId));
      this._safe(() => this.evaluateAll({ keypress: { entityId: e.entityId, channelEventType: e.eventType, untrusted } }));
    });
    const tickS = Number(process.env.RULES_TICK_S) || 20;
    this.tickTimer = setInterval(() => { if (this.isReady) this._safe(() => this.evaluateAll()); }, tickS * 1000);
    this.tickTimer.unref();
  }

  // log detail of a key press: name (+ channel), room, why nobody listens, then the id (admin port only; unique when names repeat)
  _keyDetail(e) {
    try {
      const ent = this.registry.get(e.entityId);
      const users = keyUsers(e.entityId, { rules: this.store.cachedList(), areas: this.keyAreas() });
      const hint = { none: 'keine Regel hört auf diese Taste', disabledOnly: 'nur ausgeschaltete Regeln hören auf diese Taste', otherEvent: `keine Regel hört auf ${e.eventType} bei dieser Taste` }[logHint(users, e.eventType)];
      return [keyLabel(ent) || e.entityId, ent && ent.room, hint, e.entityId].filter(Boolean).join(' · ');
    } catch { return e.entityId; }
  }

  // The restart pass: first full state is in. Time triggers missed while down are caught up
  // only within catchUpMinutes; comparison triggers that already hold fire (prevValues is empty).
  ready() {
    const running = getSetting(this.db, 'rules.running', {});
    for (const ruleId of Object.keys(running)) {
      const rule = this.store.get(ruleId);
      this.store.append({ verdict: 'info', ruleId, ruleName: rule ? rule.name : null, message: 'Ablauf durch Neustart unterbrochen' });
    }
    setSetting(this.db, 'rules.running', {});
    const ms = this.now();
    const tz = this.calendar.timeZone();
    const last = getSetting(this.db, 'rules.lastEval', null);
    const gapOk = last != null && ms - last <= this.settings().catchUpMinutes * 60000;
    this.prevValues = {};
    this.prevMinute = localMinutes(new Date(gapOk ? last : ms), tz);
    this.lastEvalMs = gapOk ? last : ms;
    this.isReady = true;
    return this.evaluateAll({ restartPass: true });
  }

  // --- context -----------------------------------------------------------------

  buildContext(ms = this.now(), overrides = {}) {
    const values = {};
    const unreach = {};
    // Map order is irrelevant here (keys are unique ids), so no sorted list() copy per pass.
    for (const e of this.registry.entities.values()) {
      const s = this.registry.getState(e.id);
      if (!s) continue;
      values[e.id] = s.value;
      for (const [k, v] of Object.entries(s.attrs || {})) values[`${e.id}.${k}`] = v;
      if (s.available === false) unreach[e.id] = true;
    }
    const variables = this.variables.values();
    for (const [id, v] of Object.entries(variables)) values[`var:${id}`] = v;
    return {
      ...this.calendar.context(ms), values, unreach, variables, prevValues: this.prevValues,
      prevMinute: this.prevMinute === null ? localMinutes(new Date(ms), this.calendar.timeZone()) : this.prevMinute,
      elapsedMs: this.lastEvalMs == null ? undefined : ms - this.lastEvalMs,
      onceFired: this.store.onceFiredKeys(), triggerState: this.triggerState,
      // device name, unit/percent for the log line only (engine shown, showDp)
      nameOf: (id) => { const e = this.registry.entities.get(id); return e ? e.alias || e.name : null; },
      dpOf: (id) => { const e = this.registry.entities.get(id); return !e ? null : PCT_CAPS.has(e.capability) ? { percent: true, unit: '%' } : e.unit ? { unit: e.unit } : null; },
      ...overrides,
    };
  }

  _act(action, rule, ctx) {
    return runAction(action, rule, ctx, {
      arbiter: this.arbiter, registry: this.registry, groups: this.groups, variables: this.variables,
      notify: this.notify, connector: this.getConnector(), store: this.store, now: this.now,
      wakeAt: (ms) => this.wakeAt(ms), sceneLamps: this.sceneLamps,
    });
  }

  _arm(rule, ms) {
    const s = rule.cooldownSeconds;
    const sec = s !== null && s !== undefined && Number.isFinite(Number(s)) ? Number(s) : this.settings().cooldownSeconds;
    this.cooldown.set(rule.id, ms + sec * 1000);
    this.store.markFired(rule.id, ms);
  }

  _deniedConditions(rule, message, result) {
    const s = conditionSummary(result.trace, false);
    this._denied(rule, message, s ? `[DENIED] ${s}` : '', result.trace);
  }

  _denied(rule, message, detail, trace) {
    this.store.append({ verdict: 'denied', ruleId: rule.id, ruleName: rule.name, message, detail, trace });
  }

  // Presence never unlocks, asked on every path that runs a rule (automatic, runNow, webhook): a rule that reads presence and
  // opens a lock, also through variables, or an unlocking rule that presence reaches through other rules. Fails closed.
  presenceBlocked(rule) {
    const rules = this.store.cachedList();
    if (!unlocksExternal(rule, rules)) return false;
    return readsPresence(rule, this.registry) || (unlocks(rule) && presenceTainted(rules, this).has(rule.id));
  }

  _deniedPresence(rule) {
    this._denied(rule, 'Übersprungen: Anwesenheit entsperrt nie', 'Anwesenheit ist kein Ausweis: sie entsperrt nie, auch nicht über Variablen oder andere Regeln');
  }

  // --- evaluation --------------------------------------------------------------

  // Returns a promise for the actions started by this cycle; callers on timers ignore it.
  evaluateAll(overrides = {}) {
    if (process.env.PERF_PROFILE !== '1') return this._evaluateAll(overrides);
    const t0 = process.hrtime.bigint();
    try { return this._evaluateAll(overrides); } finally { this._perf(Number(process.hrtime.bigint() - t0) / 1e6); }
  }

  // PERF_PROFILE=1: one debug line a minute with the synchronous cost of evaluateAll (count, mean, max).
  _perf(durMs) {
    const p = this._perfAcc || (this._perfAcc = { n: 0, sum: 0, max: 0, since: Date.now() });
    p.n++; p.sum += durMs; if (durMs > p.max) p.max = durMs;
    if (Date.now() - p.since < 60000) return;
    this.log(`PERF evaluateAll: ${p.n} passes, mean ${(p.sum / p.n).toFixed(2)} ms, max ${p.max.toFixed(2)} ms`, 'debug');
    this._perfAcc = null;
  }

  _evaluateAll(overrides) {
    const ms = this.now();
    runDueJobs({
      store: this.store, buildContext: () => this.buildContext(ms), runAction: (a, r, c) => this._act(a, r, c),
      evalCondition: (c, ctx, label) => evalCondition({ kind: 'device', ...c }, ctx, label), now: ms,
    });
    const ctx = this.buildContext(ms, overrides);
    const pending = [];
    const rules = this.store.cachedList().filter((r) => r.enabled && r.triggers.length && r.branches.some((b) => b.actions.length));

    for (const rule of rules) {
      let result;
      // lock and outgoing-message rules always read the stored schedule: an app override must never move or hide them
      const rctx = ctx.timeProfiles !== ctx.baseTimeProfiles && (touchesLock(rule) || sendsOut(rule)) ? { ...ctx, timeProfiles: ctx.baseTimeProfiles } : ctx;
      try { result = evaluate(rule, rctx); } catch (err) {
        this.log(`Regel "${rule.name}" nicht auswertbar: ${err.message}`, 'err');
        this.store.append({ verdict: 'error', ruleId: rule.id, ruleName: rule.name, message: 'Regel konnte nicht ausgewertet werden', detail: err.message });
        continue;
      }
      Object.assign(this.triggerState, result.triggerState);
      if (!result.triggered) continue;
      const skip = this.skipFor(rule, ms);
      if (skip) { this._denied(rule, 'Übersprungen (Ausnahme)', `bis ${hhmm(skip.until, this.calendar.timeZone())} (${skip.by})`); continue; }

      const until = this.cooldown.get(rule.id) || 0;
      if (ms < until) {
        this._denied(rule, 'Auslöser eingetreten, aber Sperrzeit läuft noch', `noch ${Math.ceil((until - ms) / 1000)} s`);
        continue;
      }
      if (!result.fired) {
        this._deniedConditions(rule, 'Bedingung nicht erfüllt', result);
        continue;
      }

      // A press reported without login (Shelly webhook) never opens a door, also not through variables. Only rules that run because
      // of the press: skipping the whole pass would lose the edges of other rules. Checked before _arm: no cooldown, nothing runs.
      const viaKey = Boolean(ctx.keypress && ctx.keypress.untrusted) && ((result.firedTriggerIndexes || []).some((i) => rule.triggers[i] && rule.triggers[i].type === 'keypress')
        || (rule.branches || []).some((b) => hasKeyCondition(b.conditions)));
      if (viaKey && unlocksExternal(rule, this.store.cachedList())) { this._denied(rule, 'Übersprungen: Taster per Webhook öffnet keine Tür', 'Ein Tastendruck ohne Anmeldung entsperrt nie, auch nicht über Variablen'); continue; }

      if (this.presenceBlocked(rule)) { this._deniedPresence(rule); continue; }

      this._arm(rule, ms);
      (result.firedTriggerIndexes || []).forEach((i) => {
        const t = rule.triggers[i];
        if (t && t.type === 'time' && t.mode === 'once') this.store.markOnceFired(rule.id, i);
      });
      const triggerText = (result.firedTriggerIndexes || []).map((i) => rule.triggers[i]).filter(Boolean)
        .map((t) => simulator.describeTrigger(t, t.profileId ? this.calendar.getTimeProfile(t.profileId) : null)).join(' · ');
      const firedT = (result.firedTriggerIndexes || []).map((i) => rule.triggers[i]).find((t) => t && t.entityId);
      const edge = this._noEdge(rule, result.firedTriggerIndexes || []);
      const why = ctx.restartPass ? null : edge;
      // noEdge also mutes 'heating' (actions.js): after a restart a state trigger that merely still holds must not re-regulate
      const actCtx = { ...ctx, ...(firedT ? { triggerEntityId: firedT.entityId } : {}), ...(why ? { restartPass: why } : {}), ...(edge ? { noEdge: edge } : {}), ...(viaKey ? { untrustedKey: true } : {}) };
      // consume the marks so a `repeat` trigger is muted only for the pass that began without an edge
      (result.firedTriggerIndexes || []).forEach((i) => { const st = this.triggerState[`${rule.id}:${i}`]; if (st && st.noEdge) st.noEdge = false; });
      // Quick "Helligkeit schalten" on-rule with restartGuard (default): a hold that began without a real crossing
      // (restart while already dark) does nothing, so a restart never switches a light on by itself.
      if (why && rule.quick && rule.quick.kind === 'brightness' && rule.quick.part === 'on' && !(rule.quick.params && rule.quick.params.restartGuard === false)) { this.log(`Regel "${rule.name}": kein neuer Übergang, übersprungen`, 'debug'); continue; }
      pending.push(this.runActions(rule, result, actCtx, triggerText)
        .catch((err) => this.log(`Aktionen von "${rule.name}" fehlgeschlagen: ${err.message}`, 'err')));
    }

    this.prevMinute = ctx.nowMinute;
    this.lastEvalMs = ms;
    this.prevValues = ctx.values;
    for (const k in ctx.values) if (ctx.values[k] != null) this.seen.add(k);
    this._persistLastEval(ms, ctx.nowMinute);
    return Promise.all(pending);
  }

  // null | 'first value' | 'no new crossing'. First value: every fired trigger did so only because its value
  // appeared for the first time since start (no history yet). No new crossing: a hysteresis/dwell hold began
  // without a real edge (restart, save/enable while it already held). Either way sending/unlock/colour-on is muted.
  _noEdge(rule, idx) {
    if (!idx.length) return null;
    const first = idx.every((i) => {
      const t = rule.triggers[i];
      return t && t.type === 'event' && (!this.seen.has(keyOf(t)) || (t.ref && !this.seen.has(keyOf(t.ref))));
    });
    if (first) return 'first value';
    return idx.some((i) => { const st = this.triggerState[`${rule.id}:${i}`]; return st && st.noEdge; }) ? 'no new crossing' : null;
  }

  // Why a rule may not run / be switched on or off right now, or null. Shared by both ports.
  blocked(rule, op /* 'run' | 'enable' | 'disable' */) {
    if (op !== 'run' && rule.managedBy) return { code: 'managed', message: 'managed by Climate; convert it first' };
    if (op !== 'disable' && Array.isArray(rule.importNotes)) {
      const v = validateRule(rule, this);
      if (!v.ok) return { code: 'needsAttention', message: 'This imported rule needs attention: open it, fix the marked steps and save.', errors: v.errors };
    }
    return null;
  }

  // rules.lastEval only matters for the catch-up pass after a restart, which derives prevMinute from it:
  // so it is written when the local minute changes (at most once a minute, same prevMinute after a crash
  // as before) and flushed on shutdown. Elapsed time after a crash is off by under a minute, inside
  // the 1.5 min tolerance of wrapPlausible().
  _persistLastEval(ms, minute) {
    if (this._lastEvalMinute === minute && this._lastEvalWrittenMs !== undefined && ms - this._lastEvalWrittenMs < 60000) return;
    this._lastEvalMinute = minute;
    this._lastEvalWrittenMs = ms;
    setSetting(this.db, 'rules.lastEval', ms);
  }

  // Shutdown: persist the exact last evaluation time.
  flush() {
    if (this.lastEvalMs != null && this.isReady) setSetting(this.db, 'rules.lastEval', this.lastEvalMs);
  }

  async runActions(rule, result, ctx, triggerText) {
    const actions = result.actions || [];
    const done = [];
    const track = actions.some((a) => a.type === 'wait' || Number(a.delayS) > 0);
    const mark = (on) => {
      const running = getSetting(this.db, 'rules.running', {});
      if (on) running[rule.id] = this.now(); else delete running[rule.id];
      setSetting(this.db, 'rules.running', running);
    };
    if (track) mark(true);
    const edits = this.edits.get(rule.id);
    try {
      for (const action of actions) {
        // a huge delay would make Node fire the timer at once (clamped to 1 ms) and run the next action, e.g. an unlock, immediately
        if (Number(action.delayS) > MAX.delayS) {
          this.store.append({ verdict: 'error', ruleId: rule.id, ruleName: rule.name, message: 'Ablauf abgebrochen: Wartezeit über 24 h', detail: simulator.describeAction(action) });
          break;
        }
        if (action.delayS) await this.sleep(action.delayS * 1000);
        // not "is it enabled": a scene runs a switched-off rule on purpose
        if (this.edits.get(rule.id) !== edits) {
          this.store.append({ verdict: 'info', ruleId: rule.id, ruleName: rule.name, message: 'Ablauf abgebrochen: Regel geändert, ausgeschaltet oder gelöscht', detail: simulator.describeAction(action) });
          break;
        }
        if (ctx.restartPass && ACTIONS[action.type] && ACTIONS[action.type].sends) {
          done.push(`${simulator.describeAction(action)}: skipped: ${ctx.restartPass === true ? 'restart pass' : ctx.restartPass}`);
          continue;
        }
        try {
          done.push(await this._act(action, rule, ctx));
        } catch (err) {
          // One failing action must not stop the rest: the log says which failed.
          this.store.append({ verdict: 'error', ruleId: rule.id, ruleName: rule.name,
            message: `Aktion fehlgeschlagen: ${simulator.describeAction(action)}`, detail: err.message });
          this.log(`Aktion fehlgeschlagen (${rule.name}): ${err.message}`, 'warn');
        }
      }
    } finally {
      if (track) mark(false);
    }
    const branchName = rule.branches.length > 1 ? ` (${branchLabel(rule.branches[result.branchIndex] || {}, result.branchIndex, rule.branches.length)})` : '';
    const conds = conditionSummary(result.trace, true);
    this.store.append({ verdict: 'fired', ruleId: rule.id, ruleName: rule.name,
      message: `Ausgeführt${branchName}, ${done.length} von ${actions.length} Aktionen`,
      detail: `Auslöser: ${triggerText || '?'}${done.length ? ' · ' + done.join(' · ') : ''}${conds ? ' · Bedingungen: ' + conds : ''}`, trace: result.trace });
  }

  // Manual "Jetzt auslösen": conditions are evaluated for real, triggers are skipped, a disabled
  // rule works too, and a running cooldown does not block it (but a fresh one is armed).
  // `done` resolves once the actions have run.
  runNow(id, { source, actor } = {}) {
    const rule = this.store.get(id);
    if (!rule) return { ok: false, message: 'Regel nicht gefunden.' };
    if (!rule.branches.some((b) => b.actions.length)) return { ok: false, message: 'Regel hat keine Aktionen.' };
    const g = this.blocked(rule, 'run');
    if (g) return { ok: false, code: g.code, message: g.message };
    if (this.presenceBlocked(rule)) { this._deniedPresence(rule); return { ok: false, message: 'Anwesenheit entsperrt nie — nichts ausgeführt.' }; }
    const ms = this.now();
    const ctx = this.buildContext(ms, { cmdSource: source, cmdActor: actor });
    let result;
    try { result = evaluateConditionsOnly(rule, ctx); } catch (err) {
      this.store.append({ verdict: 'error', ruleId: rule.id, ruleName: rule.name, message: 'Regel konnte nicht ausgewertet werden', detail: err.message });
      return { ok: false, message: 'Regel konnte nicht ausgewertet werden.' };
    }
    if (!result.fired) {
      this._deniedConditions(rule, 'Bedingung nicht erfüllt (manuell ausgelöst)', result);
      return { ok: false, message: 'Keine Bedingung erfüllt — nichts ausgeführt.' };
    }
    this._arm(rule, ms);
    const done = this.runActions(rule, result, ctx, `Manuell ausgelöst${actor ? ' von ' + actor : ''}`)
      .catch((err) => this.log(`Aktionen von "${rule.name}" fehlgeschlagen: ${err.message}`, 'err'));
    return { ok: true, message: 'Ausgelöst — Ergebnis im Logbuch.', done };
  }

  // Siri/Shortcuts call: runs every rule with a matching webhook trigger. Conditions are checked for real,
  // triggers are skipped (a time trigger in the same rule must not fire). Actions are not awaited.
  // Returns {status, reply}; never an id.
  // lang (user port): replies come from the catalogue; without it they stay English (tests, other callers).
  webhook(name, { actor, lang, external = false } = {}) {
    const w = (key, en) => (lang ? i18n.t(lang, `reply.hook.${key}`) : en);
    if (!this.isReady) return { status: 503, reply: w('starting', 'Starting, try again shortly.') };
    const rules = this.store.cachedList().filter((r) => r.triggers.some((t) => t.type === 'webhook' && t.name === name));
    if (!rules.length) return { status: 404, reply: w('unknown', 'Unknown shortcut.') };
    this.store.append({ verdict: 'info', message: `Webhook ${name}`, detail: `von ${actor}` });
    const ms = this.now();
    const ctx = this.buildContext(ms, { cmdSource: 'rule' });
    let reply = null;
    let denied = null;
    let enabled = 0;
    const allowUnlock = this.webhookSettings().allowUnlock === true;
    const protectedLocks = new Set([].concat(getSetting(this.db, 'hm.passkeyLocks', []))); // Face ID doors: never opened by a webhook, whatever allowUnlock says
    for (const rule of rules) {
      if (!rule.enabled) continue;
      enabled++;
      if (unlocksAny(rule, protectedLocks, this.store.cachedList())) {
        this.store.append({ verdict: 'info', ruleId: rule.id, ruleName: rule.name, message: 'Webhook übersprungen: Regel entsperrt eine Tür mit Face ID', detail: 'Geschützte Türen öffnen nur in der App' });
        denied = denied || w('whyFaceId', 'skipped, it unlocks a door that needs Face ID');
        continue;
      }
      if (this.presenceBlocked(rule)) {
        this._deniedPresence(rule);
        denied = denied || w('whyPresence', 'skipped, presence never unlocks a door');
        continue;
      }
      // from outside never, whatever allowUnlock says; unlocksExternal also follows variables (owner decision 2026-12-10)
      if (external && unlocksExternal(rule, this.store.cachedList())) {
        this.store.append({ verdict: 'info', ruleId: rule.id, ruleName: rule.name, message: 'Webhook übersprungen: Regel entsperrt eine Tür (Aufruf von außen)', detail: 'Türen öffnen von außen nie per Webhook' });
        denied = denied || w('whyOutside', 'skipped, doors do not open from outside');
        continue;
      }
      if (!allowUnlock && unlocksExternal(rule, this.store.cachedList())) {
        this.store.append({ verdict: 'info', ruleId: rule.id, ruleName: rule.name, message: 'Webhook übersprungen: Regel entsperrt eine Tür', detail: 'Einstellung webhooks.allowUnlock ist aus' });
        denied = denied || w('whyUnlock', 'skipped, it unlocks a door (webhooks.allowUnlock is off)');
        continue;
      }
      const until = this.cooldown.get(rule.id) || 0;
      if (ms < until) {
        this._denied(rule, 'Auslöser eingetreten, aber Sperrzeit läuft noch', `noch ${Math.ceil((until - ms) / 1000)} s`);
        denied = denied || w('whyCooling', 'cooling down');
        continue;
      }
      let result;
      try { result = evaluateConditionsOnly(rule, ctx); } catch (err) {
        this.store.append({ verdict: 'error', ruleId: rule.id, ruleName: rule.name, message: 'Regel konnte nicht ausgewertet werden', detail: err.message });
        denied = denied || w('whyEval', 'could not be evaluated');
        continue;
      }
      if (!result.fired) {
        this._deniedConditions(rule, 'Bedingung nicht erfüllt', result);
        denied = denied || w('whyCondition', 'condition not met'); // ponytail: not the trace text, it can fall back to an entity id
        continue;
      }
      this._arm(rule, ms);
      this.runActions(rule, result, ctx, `Webhook ${name} (${actor})`)
        .catch((err) => this.log(`Aktionen von "${rule.name}" fehlgeschlagen: ${err.message}`, 'err'));
      if (reply === null) reply = rule.triggers.find((t) => t.type === 'webhook' && t.name === name).reply || w('done', 'Done.');
    }
    if (reply !== null) return { status: 200, reply };
    if (!enabled) return { status: 200, reply: w('off', 'This automation is switched off.') };
    return { status: 200, reply: `${w('notRun', 'Not run')}: ${denied || w('whyCooling', 'cooling down')}` };
  }

  dryRun(rule, contextInput) { return simulator.dryRun(rule, contextInput); }
}

module.exports = { RulesRuntime, DEFAULTS };
