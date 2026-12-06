'use strict';

// Read-only AI helpers for rules: testing, explain, review, weekly insights. The model proposes; the simulator decides; a human approves.
// Deliberately nothing that can command a device, run a rule or write a rule or panel in here: the only side effects are the provider call (through
// AiDrafts.call, which audits and rate-limits it), the simulator with log:false, a pending draft through AiDrafts.ingest (review "apply") and
// the one setting ai.insightsLast.
const { eventMsg } = require('../core/notify');
const { validateRule } = require('../rules/schema');
const { checkSimInput, keypressOptions } = require('../rules/simulator');
const { localDate } = require('../core/astro');
const { hhmm } = require('../core/time');
const { getSetting, setSetting } = require('../core/db');
const { AiError } = require('./drafts');
const { levelAllows, MAX_SCENARIOS } = require('./policy');
const { sanitize, aliasSalt, buildCatalogue, buildRedactor, toAliases } = require('./catalogue');
const { TASKS, buildAssistMessages } = require('./prompt');
const { scenarioSchema, textSchema, findingsSchema, parseAnswer, checkText, checkFindings, patchError } = require('./schemas');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const pad = (n) => String(n).padStart(2, '0');
const EXPECT = ['fire', 'no-fire', 'unsure'];
const SCENARIO_KEYS = ['name', 'why', 'expect', 'date', 'time', 'values', 'unavailable', 'hold', 'keypress', 'webhook'];
const WEEK = 7 * 86400000;
const MAX_REVIEW_BLOCK = 48 * 1024;
const withoutId = ({ id, ...rest }) => rest;
const firstDenied = (trace) => { const t = (trace || []).find((x) => x && x.verdict === 'DENIED'); return t ? `${t.scope}: ${t.text}${t.fact ? ` (${t.fact})` : ''}` : ''; };

// JSON Patch (add, replace, remove) on a copy. The caller has already run patchError (allowlisted first segment, no __proto__).
function applyPatch(doc, ops) {
  const bad = (m) => { throw new AiError(422, `the suggested fix does not fit this rule: ${m}`); };
  const root = JSON.parse(JSON.stringify(doc));
  for (const { op, path, value } of ops) {
    const segs = path.split('/').slice(1).map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
    let parent = root;
    for (const s of segs.slice(0, -1)) {
      if (Array.isArray(parent)) { if (!/^\d+$/.test(s) || Number(s) >= parent.length) bad(`nothing at ${path}`); parent = parent[Number(s)]; }
      else if (isObj(parent) && Object.hasOwn(parent, s)) parent = parent[s];
      else bad(`nothing at ${path}`);
    }
    const last = segs[segs.length - 1];
    const val = value === undefined ? undefined : JSON.parse(JSON.stringify(value));
    if (Array.isArray(parent)) {
      const i = last === '-' && op === 'add' ? parent.length : /^\d+$/.test(last) ? Number(last) : -1;
      if (i < 0 || i > parent.length || (op !== 'add' && i >= parent.length)) bad(`no item at ${path}`);
      if (op === 'add') parent.splice(i, 0, val); else if (op === 'replace') parent[i] = val; else parent.splice(i, 1);
    } else if (isObj(parent)) {
      if (op !== 'add' && !Object.hasOwn(parent, last)) bad(`nothing at ${path}`);
      if (op === 'remove') delete parent[last]; else parent[last] = val;
    } else bad(`nothing at ${path}`);
  }
  return root;
}

class AiAssist {
  constructor({ drafts, tools, db, registry, groups, variables, ruleStore, calendar, notify, aggregates = null, log = () => {}, now = Date.now }) {
    Object.assign(this, { drafts, tools, db, registry, groups, variables, ruleStore, calendar, notify, aggregates, log, now });
  }

  _gate(feature) {
    const c = this.drafts.config();
    if (!this.drafts.ready(c)) throw new AiError(409, 'the AI provider is off or not fully set up');
    if (!levelAllows(c, feature)) throw new AiError(409, 'raise the data level on the AI settings page to use this');
  }

  _aliases() {
    return buildCatalogue({ registry: this.registry, groups: this.groups, variables: this.variables, ruleStore: this.ruleStore, notify: this.notify, calendar: this.calendar, salt: aliasSalt(this.db) }).aliases;
  }

  // deep-maps every string through sanitize + redact (ids, PINs, people, addresses), so nothing identifying reaches a prompt
  _scrubber(aliases = this._aliases()) {
    const redact = buildRedactor({ db: this.db, registry: this.registry, groups: this.groups, variables: this.variables, ruleStore: this.ruleStore, notify: this.notify, aliases });
    // the catalogue never names a lock, so neither do these texts
    const lockNames = [...new Set(this.registry.list().filter((e) => e.capability === 'lock').flatMap((e) => [e.alias, e.name]).map((n) => String(n || '').trim()).filter((n) => n.length >= 3))]
      .sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const locks = lockNames.length ? new RegExp(lockNames.join('|'), 'gi') : null;
    const scrub = (v, max = 300) => {
      if (typeof v === 'string') { const t = redact(sanitize(v, max)); return locks ? t.replace(locks, 'a lock') : t; }
      if (Array.isArray(v)) return v.map((x) => scrub(x, max));
      if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, max)]));
      return v;
    };
    return scrub;
  }

  // check(obj) -> { value } | { errors: [string] }. A wrong-shaped answer is stored as audit result 'format' and never used.
  async _ask({ feature, actor, task, schema, blocks, maxTokens, check }) {
    const { messages, promptHash } = buildAssistMessages({ task, schema, blocks, lang: require('../core/i18n').household() });
    const r = await this.drafts.call({ feature, actor, messages, maxTokens, json: true, meta: { promptHash } });
    const fail = (errors) => {
      this.drafts.setAuditResult(r.auditId, 'format', `${feature}: ${errors[0]}`);
      throw new AiError(422, 'the AI answer did not match the expected format', errors.slice(0, 20).map((message) => ({ path: '', message })));
    };
    const p = parseAnswer(r.content, r.finishReason);
    if (p.error) fail([p.error]);
    let c;
    try { c = check(p.obj); } catch (err) { c = { errors: [err.message] }; }
    if (c.errors) fail(c.errors);
    return { ...c.value, model: r.model, usage: r.usage };
  }

  _rule(rule) {
    if (!isObj(rule)) throw new AiError(400, 'rule must be an object');
    const v = validateRule(rule, this.tools.deps);
    if (!Array.isArray(v.rule.triggers) || !v.rule.triggers.length) throw new AiError(400, 'the rule needs at least one trigger');
    return v.rule;
  }

  async scenarios({ rule: ruleIn, n = 6, actor }) {
    if (!Number.isInteger(n) || n < 1 || n > MAX_SCENARIOS) throw new AiError(400, `n must be 1 to ${MAX_SCENARIOS}`);
    this._gate('test');
    const rule = this._rule(ruleIn);
    const { tools } = this;
    const states = levelAllows(this.drafts.config(), 'explainSim');
    const fields = tools.mockFieldsOf(rule).map((f, i) => ({ ...f, h: `f${i + 1}` }));
    const keys = keypressOptions(rule).map((k, i) => ({ ...k, h: `k${i + 1}` }));
    const hooks = [...new Set(rule.triggers.filter((t) => t && t.type === 'webhook' && t.name).map((t) => t.name))].map((name, i) => ({ name, h: `w${i + 1}` }));
    const d = tools.describe(rule);
    const tz = this.calendar.timeZone();
    const t = localDate(new Date(this.now()), tz);
    const today = `${t.year}-${pad(t.month)}-${pad(t.day)}`;
    const nowTime = hhmm(this.now(), tz);
    const scrub = this._scrubber();
    const blocks = [
      ['RULE', scrub({ name: rule.name, cooldownSeconds: rule.cooldownSeconds, respectOverride: rule.respectOverride, triggers: d.triggers, branches: d.branches.map(({ label, when, actions }) => ({ label, when, actions })) })],
      ['FIELDS', scrub({
        fields: fields.map((f) => ({ h: f.h, label: f.label, kind: f.kind, unit: f.unit, options: f.options ? f.options.slice(0, 20) : undefined, trigger: f.isTrigger || undefined, op: f.op, to: f.to, ...(states ? { live: f.value } : {}) })),
        buttons: keys.map((k) => ({ h: k.h, label: k.label, events: k.events })), webhooks: hooks.map((w) => ({ h: w.h, name: w.name })), timeZone: tz, today,
      })],
    ];
    const out = await this._ask({
      feature: 'test', actor, task: TASKS.scenarios(n), blocks,
      schema: scenarioSchema({ n, fields: fields.map((f) => f.h), keys: keys.map((k) => k.h), hooks: hooks.map((w) => w.h) }),
      check: (obj) => {
        const extra = Object.keys(obj).filter((k) => k !== 'scenarios');
        if (extra.length) return { errors: [`unexpected key "${extra[0].slice(0, 40)}"`] };
        if (!Array.isArray(obj.scenarios) || !obj.scenarios.length) return { errors: ['scenarios must be a non-empty list'] };
        if (obj.scenarios.length > n) return { errors: [`more than ${n} scenarios`] };
        const scenarios = [];
        const rejected = [];
        obj.scenarios.forEach((sc, index) => {
          const errors = this._scenario(sc, { rule, fields, keys, hooks, today, nowTime });
          if (errors.length) { rejected.push({ index, errors: errors.slice(0, 5) }); return; }
          scenarios.push({ index, ...this._run(sc, rule, { fields, keys, hooks, today, nowTime }) });
        });
        return scenarios.length ? { value: { scenarios, rejected } } : { errors: rejected.flatMap((r) => r.errors).slice(0, 10) };
      },
    });
    return out;
  }

  // strict type/handle checks, then the shared checkSimInput. -> [message]
  _scenario(sc, ctx) {
    if (!isObj(sc)) return ['a scenario must be an object'];
    const errors = [];
    for (const k of Object.keys(sc)) if (!SCENARIO_KEYS.includes(k)) errors.push(`unexpected key "${k.slice(0, 40)}"`);
    if (errors.length) return errors;
    if (typeof sc.name !== 'string' || !sanitize(sc.name, 80)) errors.push('name must be text');
    if (sc.why !== undefined && typeof sc.why !== 'string') errors.push('why must be text');
    if (!EXPECT.includes(sc.expect)) errors.push('expect must be fire, no-fire or unsure');
    if (sc.hold !== undefined && typeof sc.hold !== 'boolean') errors.push('hold must be true or false');
    for (const k of ['date', 'time']) if (sc[k] !== undefined && typeof sc[k] !== 'string') errors.push(`${k} must be text`);
    if (sc.values !== undefined) {
      if (!isObj(sc.values)) errors.push('values must be an object');
      else for (const [h, v] of Object.entries(sc.values)) {
        const f = ctx.fields.find((x) => x.h === h);
        if (!f) { errors.push(`unknown input "${h.slice(0, 20)}"`); continue; }
        const ok = f.kind === 'boolean' ? typeof v === 'boolean' : f.kind === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeof v === 'string';
        if (!ok) errors.push(`${h}: wrong type for a ${f.kind} input`);
      }
    }
    if (sc.unavailable !== undefined && (!Array.isArray(sc.unavailable) || sc.unavailable.length > 10 || !sc.unavailable.every((h) => ctx.fields.some((f) => f.h === h && !f.variable)))) errors.push('unavailable must list input handles of devices');
    if (sc.keypress !== undefined && !(isObj(sc.keypress) && Object.keys(sc.keypress).every((k) => k === 'k' || k === 'event') && ctx.keys.some((k) => k.h === sc.keypress.k && k.events.includes(sc.keypress.event)))) errors.push('keypress must name a button handle and one of its events');
    if (sc.webhook !== undefined && !ctx.hooks.some((w) => w.h === sc.webhook)) errors.push('unknown webhook handle');
    if (errors.length) return errors;
    const input = this._input(sc, ctx);
    return checkSimInput(input, ctx.rule, { complete: true }).map((e) => `${e.path ? `${e.path}: ` : ''}${e.message}`);
  }

  // handles -> a complete simulator input: missing values come from the live ones, missing date/time from now
  _input(sc, { fields, keys, hooks, today, nowTime }) {
    const values = {};
    for (const f of fields) {
      const own = sc.values && Object.entries(sc.values).find(([h]) => h === f.h);
      if (own) values[f.key] = f.options && f.options.length ? (f.options.find((o) => String(o) === String(own[1])) ?? own[1]) : own[1];
      else if (f.value !== undefined) values[f.key] = f.value;
    }
    const input = { values, date: sc.date || today, time: sc.time || nowTime };
    if (sc.unavailable) input.unavailable = [...new Set(sc.unavailable.map((h) => fields.find((f) => f.h === h).key.split('.')[0]))];
    if (sc.hold !== undefined) input.hold = sc.hold;
    if (sc.keypress) { const k = keys.find((x) => x.h === sc.keypress.k); input.keypress = { index: k.index, channelEventType: sc.keypress.event }; }
    if (sc.webhook) input.webhook = hooks.find((w) => w.h === sc.webhook).name;
    return input;
  }

  // The simulator decides: this is the only place an outcome comes from. log:false, so no rule_log row.
  _run(sc, rule, ctx) {
    const input = this._input(sc, ctx);
    const res = this.tools.simulate({ rule: withoutId(rule), input }, { log: false });
    const label = (key) => ctx.fields.find((f) => f.key === key).label;
    return {
      name: sanitize(sc.name, 80), why: sanitize(sc.why || '', 200), expect: sc.expect, input,
      shown: {
        when: `${input.date} ${input.time}`, values: ctx.fields.filter((f) => f.key in input.values).map((f) => ({ label: f.label, value: input.values[f.key] })),
        unavailable: (input.unavailable || []).map((id) => ctx.fields.filter((f) => f.key.split('.')[0] === id).map((f) => f.label)[0] || id), hold: input.hold === true,
        keypress: input.keypress ? ctx.keys.find((k) => k.index === input.keypress.index).label : null, webhook: input.webhook || null,
      },
      result: { fired: res.fired, branchIndex: res.branchIndex, held: res.held, trace: res.trace, actions: res.actions },
    };
  }

  // Never trusts the results sent by the client: each input is re-checked and re-run here.
  async summarise({ rule: ruleIn, scenarios, actor }) {
    if (!Array.isArray(scenarios) || !scenarios.length || scenarios.length > MAX_SCENARIOS) throw new AiError(400, `scenarios must be a list of 1 to ${MAX_SCENARIOS}`);
    this._gate('summary');
    const rule = this._rule(ruleIn);
    const results = scenarios.map((s, i) => {
      if (!isObj(s) || typeof s.name !== 'string' || !EXPECT.includes(s.expect)) throw new AiError(400, `scenarios[${i}] needs a name and an expect`);
      const bad = checkSimInput(s.input, rule, { complete: true });
      if (bad.length) throw new AiError(400, `scenarios[${i}].input: ${bad[0].message}`);
      const r = this.tools.simulate({ rule: withoutId(rule), input: s.input }, { log: false });
      return { name: s.name, expect: s.expect, fired: r.fired, branch: r.fired ? r.branchIndex + 1 : null, held: r.held, reason: r.fired ? '' : firstDenied(r.trace) };
    });
    const scrub = this._scrubber();
    return this._ask({ feature: 'summary', actor, task: TASKS.summary, schema: textSchema(), blocks: [['RESULTS', scrub(results, 200)]], maxTokens: 400, check: (obj) => ({ value: checkText(obj) }) });
  }

  // ---- explain: one rule log row (level log) or a fresh simulator run (level states). The trace is never taken from the client. ----------
  async explain({ logId, rule: ruleIn, input, actor }) {
    let rule = null;
    let trace;
    let feature;
    if (logId !== undefined) {
      if (!Number.isInteger(logId) || logId < 1) throw new AiError(400, 'logId must be a whole number');
      feature = 'explainLog';
      this._gate(feature);
      const row = this.ruleStore.getLog(logId);
      if (!row) throw new AiError(404, 'log entry not found');
      const stored = row.ruleId && this.ruleStore.get(row.ruleId);
      rule = stored ? validateRule(stored, this.tools.deps).rule : null;
      trace = { source: 'rule log', rule: row.ruleName, verdict: row.verdict, message: row.message, detail: row.detail, trace: row.trace };
    } else {
      feature = 'explainSim';
      this._gate(feature);
      rule = this._rule(ruleIn);
      const inp = input === undefined ? {} : input;
      const bad = checkSimInput(inp, rule);
      if (bad.length) throw new AiError(400, `input: ${bad[0].path ? `${bad[0].path}: ` : ''}${bad[0].message}`);
      const res = this.tools.simulate({ rule: withoutId(rule), input: inp }, { log: false });
      trace = { source: 'simulator', rule: rule.name, verdict: res.fired ? 'would fire' : 'would not fire', message: '', detail: '', trace: res.trace };
    }
    const d = rule ? this.tools.describe(rule) : null;
    const scrub = this._scrubber();
    const blocks = [
      ['RULE', scrub(rule ? { name: rule.name, triggers: d.triggers, branches: d.branches.map(({ label, when, actions }) => ({ label, when, actions })) } : { name: trace.rule || '' })],
      ['TRACE', scrub({ ...trace, trace: (trace.trace || []).slice(0, 60).map(({ verdict, scope, text, fact }) => ({ verdict, scope, text, fact })) }, 200)],
    ];
    return this._ask({ feature, actor, task: TASKS.explain, schema: textSchema(), blocks, maxTokens: 400, check: (obj) => ({ value: checkText(obj) }) });
  }

  // ---- review: text findings; a finding may carry a patch that applySuggestion turns into a DISABLED DRAFT (never into the rule) ----------
  async review({ rule: ruleIn, actor }) {
    this._gate('review');
    const rule = this._rule(ruleIn);
    const aliases = this._aliases();
    const { json } = toAliases(rule, aliases);
    const d = this.tools.describe(rule);
    const scrub = this._scrubber(aliases);
    const ruleAlias = new Map([...aliases].filter(([, v]) => v.kind === 'rule').map(([a, v]) => [v.id, a]));
    const members = new Map(this.groups.list().map((g) => [g.id, g.members]));
    // what a rule touches: ids it acts on (act) and ids that start it (trg); groups count as their members, variables as var:<id>
    const refs = (r) => {
      const act = new Set();
      const trg = new Set();
      const add = (set, id) => { if (typeof id !== 'string') return; set.add(id); for (const m of members.get(id) || []) set.add(m); };
      for (const t of r.triggers || []) if (t) add(trg, t.entityId);
      for (const b of r.branches || []) for (const a of (b && b.actions) || []) if (a) { add(act, a.entityId); if (typeof a.varId === 'string') add(act, `var:${a.varId}`); }
      return { act, trg };
    };
    const me = refs(rule);
    const meets = (x, y) => [...x].some((v) => y.has(v));
    const others = this.ruleStore.list().filter((r) => r.id !== rule.id).filter((r) => { const o = refs(r); return meets(o.act, me.act) || meets(o.act, me.trg) || meets(o.trg, me.act); }).slice(0, 10).map((r, i) => {
      const od = this.tools.describe(r);
      return { a: ruleAlias.get(r.id) || `r${i + 1}`, name: r.name, enabled: r.enabled !== false, triggers: od.triggers, branches: od.branches.map(({ when, actions }) => ({ when, actions })) };
    });
    const main = scrub({ json, knownWarnings: d.warnings.map((w) => w.message), texts: { triggers: d.triggers, branches: d.branches.map(({ label, when, actions }) => ({ label, when, actions })) } });
    while (others.length && Buffer.byteLength(JSON.stringify([main, others])) > MAX_REVIEW_BLOCK) others.pop();
    const out = await this._ask({
      feature: 'review', actor, task: TASKS.review, schema: findingsSchema(), blocks: [['RULE', main], ['OTHER_RULES', scrub(others)]],
      check: (obj) => {
        const r = checkFindings(obj);
        for (const f of r.findings) if (f.patch) { try { applyPatch(json, f.patch); } catch (err) { f.patch = null; f.patchError = err.message; } } // only offer a fix that fits
        return { value: r };
      },
    });
    return out;
  }

  // No provider call. The patch is applied to the rule as the model saw it (aliases), then goes through the normal ingest pipeline:
  // resolve aliases, validateRule, policy. Result: a pending (or invalid/denied) draft. Approving it on /ai creates a switched-off copy.
  applySuggestion({ rule: ruleIn, patch, actor }) {
    this._gate('review');
    const e = patchError(patch);
    if (e) throw new AiError(422, e);
    const rule = this._rule(ruleIn);
    const { json, restore } = toAliases(rule, this._aliases());
    const patched = restore(applyPatch(json, patch));
    const draft = this.drafts.ingest({ kind: 'rule', source: 'provider', text: JSON.stringify(patched), prompt: 'review suggestion', actor });
    this.drafts.audit({ draftId: draft.id, event: 'review-apply', actor, result: draft.status === 'pending' ? 'ok' : draft.status, feature: 'review', detail: `${patch.length} operation${patch.length === 1 ? '' : 's'}` });
    return draft;
  }

  // ---- weekly insights: counts only ---------------------------------------------------------------------------------------------
  insightsData(since, aliases = this._aliases()) {
    const scrub = this._scrubber(aliases);
    const ruleAlias = new Map([...aliases].filter(([, v]) => v.kind === 'rule').map(([a, v]) => [v.id, a]));
    const rules = this.ruleStore.list();
    const byId = new Map();
    for (const r of this.db.prepare("SELECT rule_id, rule_name, verdict, COUNT(*) AS n FROM rule_log WHERE ts > ? AND rule_id IS NOT NULL AND verdict IN ('fired','denied','error') GROUP BY rule_id, verdict").all(since)) {
      const cur = byId.get(r.rule_id) || { name: r.rule_name, fired: 0, denied: 0, errors: 0 };
      cur[r.verdict === 'error' ? 'errors' : r.verdict] = r.n;
      byId.set(r.rule_id, cur);
    }
    const mk = (id, c) => ({ a: ruleAlias.get(id) || '', name: (rules.find((x) => x.id === id) || {}).name || c.name, fired: c.fired, denied: c.denied, errors: c.errors });
    const active = [...byId].map(([id, c]) => mk(id, c)).sort((a, b) => b.fired + b.denied + b.errors - (a.fired + a.denied + a.errors)).slice(0, 12);
    const idle = rules.filter((r) => r.enabled && !byId.has(r.id)).slice(0, 20 - active.length).map((r) => mk(r.id, { name: r.name, fired: 0, denied: 0, errors: 0 }));
    const overrides = this.db.prepare("SELECT entity_id, SUM(status = 'manual') AS manual, SUM(status = 'skipped') AS skipped FROM command_log WHERE created_at > ? GROUP BY entity_id HAVING manual > 0 OR skipped > 0").all(since)
      .map((r) => ({ e: this.registry.get(r.entity_id), manual: r.manual, skipped: r.skipped })).filter((x) => x.e && x.e.capability !== 'lock')
      .sort((a, b) => b.manual + b.skipped - (a.manual + a.skipped)).slice(0, 15).map((x) => ({ name: x.e.alias || x.e.name, manual: x.manual, skipped: x.skipped }));
    // ponytail: the Energy screen numbers are not included; add them when the aggregates fall short
    const aggregates = (this.aggregates ? this.aggregates.list() : []).filter((x) => x.available && x.value != null).slice(0, 20).map((x) => ({ name: x.name, stat: x.stat, windowH: x.windowH, value: x.value, unit: x.unit }));
    return scrub({ rules: [...active, ...idle], overrides, aggregates });
  }

  lastInsights() { return getSetting(this.db, 'ai.insightsLast', null); }

  async insights({ actor }) {
    this._gate('insights');
    const to = this.now();
    const from = to - WEEK;
    const out = await this._ask({ feature: 'insights', actor, task: TASKS.insights, schema: textSchema(), blocks: [['STATS', this.insightsData(from)]], maxTokens: 600, check: (obj) => ({ value: checkText(obj) }) });
    const last = { ts: to, period: { from, to }, summary: out.summary, points: out.points, model: out.model };
    setSetting(this.db, 'ai.insightsLast', last);
    // generic body on purpose: the push server is a third party, so no content goes through it
    if (this.drafts.config().insightsPush) Promise.resolve(this.notify.alert('ai.insights', eventMsg('ai.insights'))).catch(() => {});
    return last;
  }

  // called by the 6-hourly timer: off unless switched on, ready, at level log, and at least 7 days after the last run. Never throws.
  async insightsTick() {
    const c = this.drafts.config();
    if (c.insights !== true || !this.drafts.ready(c) || !levelAllows(c, 'insights')) return;
    const last = this.lastInsights();
    if (last && this.now() - last.ts < WEEK) return;
    try { await this.insights({ actor: 'system:insights' }); } catch (err) { this.log(`AI insights failed: ${err.message}`, 'warn'); }
  }
}

module.exports = { AiAssist, applyPatch };
