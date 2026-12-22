'use strict';

const crypto = require('crypto');
const { schoolHolidayOn } = require('../core/holidays');
const { validateRule, rowOfPath } = require('../rules/schema');
const { createLegacyImporter } = require('../rules/legacyImport');
const { mockFields, checkSimInput, dryRun, resolveWhen, describeAction, describeTrigger } = require('../rules/simulator');
const { expressionOfBranch, conditionText, branchLabel } = require('../rules/engine');
const { unlocks, unlocksExternal, untrustedKeySource, touchesLock, sendsOut } = require('../panels/model');
const { localDate } = require('../core/astro');
const { hhmm } = require('../core/time');

const RULES = '/api/v1/rules';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const pad = (n) => String(n).padStart(2, '0');

// Describe, simulate and run saved tests. Shared with the AI assistant, which gets exactly these and nothing that can run a rule.
// Lazy: nothing touches the store while this is being built.
function createRuleTools({ store, registry, calendar, variables, groups, notify, runtime }) {
  const deps = { registry, variables, groups, calendar, notify };

  const liveValue = (key) => {
    if (key.startsWith('var:')) { const v = variables.get(key.slice(4)); return v ? v.value : undefined; }
    const [id, attr] = key.split('.');
    const s = registry.getState(id);
    return s ? (attr ? (s.attrs || {})[attr] : s.value) : undefined;
  };

  // a field without a declared datapoint type (rules written by the form editor carry no dp) takes the type of its live value
  const kindOf = (f) => { const v = liveValue(f.key); return f.kind === 'number' && (typeof v === 'boolean' || typeof v === 'string') ? typeof v : f.kind; };

  // mockFields plus the live value; an unlabelled field is named after the entity.
  const mockFieldsOf = (rule) => mockFields(rule).map((f) => {
    const [id, attr] = f.key.split('.');
    const e = f.variable ? null : registry.get(id);
    const unlabelled = f.label === (attr || id);
    return { ...f, label: e && unlabelled ? `${e.alias || e.name}${attr ? ` ${attr}` : ''}` : f.label, kind: kindOf(f), value: liveValue(f.key) };
  });

  // A deep copy with missing labels filled from live names, so texts say "Kitchen light" instead of an id. Never stored.
  const withLabels = (rule) => {
    const name = (x) => x && (x.alias || x.name);
    const fill = (o, nm) => { if (isObj(o) && !o.label && nm) o.label = String(nm); };
    const entityName = (o) => {
      const id = o.entityId;
      if (typeof id !== 'string') return undefined;
      if (id.startsWith('var:')) return name(variables.get(id.slice(4)));
      const n = name(registry.get(id)) || name(groups.get(id));
      return n && o.attr ? `${n} ${o.attr}` : n;
    };
    const item = (o) => {
      if (!isObj(o)) return;
      if (o.entityId !== undefined) fill(o, entityName(o));
      if (typeof o.varId === 'string') fill(o, name(variables.get(o.varId)));
      if (typeof o.eventId === 'string') fill(o, name(calendar.getCalendarEvent(o.eventId)));
      if (typeof o.recipientId === 'string') fill(o, name(o.recipientType === 'user' ? notify.getPushUser(o.recipientId) : notify.getPushGroup(o.recipientId)));
      if (isObj(o.ref)) fill(o.ref, entityName(o.ref));
      if (isObj(o.recheck)) item(o.recheck); // follow-up check of a switch action (one sensor, or a group of them): names instead of raw ids in the text
      if (Array.isArray(o.conditions)) o.conditions.forEach(item);
    };
    const copy = JSON.parse(JSON.stringify(rule));
    if (Array.isArray(copy.triggers)) copy.triggers.forEach(item);
    if (Array.isArray(copy.branches)) for (const b of copy.branches) if (isObj(b)) { (Array.isArray(b.conditions) ? b.conditions : []).forEach(item); (Array.isArray(b.actions) ? b.actions : []).forEach(item); }
    return copy;
  };

  // list badge: {count, code}; only a count and a fixed code leave the server (no message, path or id). Rows = validator errors plus attention import notes, one per row.
  const issues = (rule) => {
    const rows = new Map();
    for (const e of validateRule(rule, deps).errors) { const r = rowOfPath(e.path); if (!rows.has(r)) rows.set(r, e.message); }
    if (isObj(rule) && Array.isArray(rule.importNotes)) {
      for (const x of rule.importNotes.slice(0, 100)) {
        if (!isObj(x) || x.level !== 'attention' || typeof x.message !== 'string') continue;
        const r = rowOfPath(typeof x.path === 'string' ? x.path : '');
        if (!rows.has(r)) rows.set(r, x.message);
      }
    }
    // soft hints (device without value, empty group): counted apart so the red issue count and its tests stay as they are
    let notes = 0;
    try { notes = describe(rule).warnings.filter((w) => w.code === 'noValue' || w.code === 'emptyGroup').length; } catch { /* a broken draft has no hints */ }
    if (!rows.size) return notes ? { count: 0, code: '', notes } : { count: 0, code: '' };
    const only = rows.size === 1 ? [...rows.values()][0] : '';
    return { count: rows.size, ...(notes ? { notes } : {}), code: /^unknown entity/.test(only) ? 'device' : /^unknown variable/.test(only) ? 'variable' : 'open' };
  };

  // readable texts and warnings for the designer; never throws, never stores
  const describe = (input) => {
    const v = validateRule(input, deps);
    const safe = (fn, x) => { try { return fn(x); } catch { return '?'; } };
    const rule = withLabels(v.rule);
    const warnings = v.warnings.slice();
    if (isObj(input) && Array.isArray(input.importNotes)) {
      for (const x of input.importNotes.slice(0, 100)) {
        if (!isObj(x) || typeof x.message !== 'string') continue;
        const w = { path: typeof x.path === 'string' ? x.path : '', code: 'import', params: { msg: x.message.slice(0, 300) }, message: `Import: ${x.message.slice(0, 300)}` };
        // the coded note lets the editor show the catalogue text; stored data is untrusted, so only plain scalars pass
        if (typeof x.code === 'string' && /^[A-Za-z]{1,40}$/.test(x.code) && isObj(x.params) && Object.values(x.params).every((v) => ['string', 'number', 'boolean'].includes(typeof v))) {
          w.note = { code: x.code, params: Object.fromEntries(Object.entries(x.params).slice(0, 10).map(([k, v]) => [k.slice(0, 20), typeof v === 'string' ? v.slice(0, 300) : v])) };
        }
        warnings.push(w);
      }
    }
    // a Shelly (or other unauthenticated) button never unlocks: say so when the rule would need it
    if (rule.triggers.some((t) => isObj(t) && t.type === 'keypress' && registry.get(t.entityId) && untrustedKeySource(registry.get(t.entityId)))) {
      const draft = { ...rule, id: rule.id || 'draft' };
      if (safe((x) => unlocksExternal(x, [...store.cachedList().filter((r) => r.id !== draft.id), draft]), draft) === true) warnings.push({ path: 'triggers', code: 'shellyKeyNoUnlock', message: 'A button press reported by a Shelly webhook never unlocks a door: this rule is skipped for that button.' });
    }
    const branches = rule.branches.map((b, i) => {
      if (i + 1 < rule.branches.length && !b.conditions.length) warnings.push({ path: `branches[${i + 1}]`, code: 'neverRuns', params: { n: i + 1 }, message: `never runs: branch ${i + 1} above has no conditions` });
      return { label: branchLabel(b, i, rule.branches.length), when: safe(expressionOfBranch, b),
        conditions: b.conditions.map((c) => safe(conditionText, c)), actions: b.actions.map((a) => safe(describeAction, a)) };
    });
    if (rule.branches.some((b) => b.actions.some((a) => isObj(a))) && safe(unlocks, rule) === true) {
      warnings.push({ path: 'branches', code: 'unlocksDoor', message: 'This rule unlocks a door.' });
      if (rule.triggers.some((t) => isObj(t) && t.type === 'webhook') && !runtime.webhookSettings().allowUnlock) warnings.push({ path: 'triggers', code: 'webhookNoUnlock', message: 'Webhook calls cannot unlock while webhook unlocking is off in the settings.' });
    }
    // a required choice that exists but does nothing: empty group in an action, entity without a value in a trigger/condition
    const noValue = (id) => { if (typeof id !== 'string' || !registry.get(id)) return false; const s = registry.getState(id); return !s || s.available === false || s.value === undefined; };
    const refWarn = (o, path) => {
      if (!isObj(o)) return;
      for (const id of [o.entityId, isObj(o.ref) ? o.ref.entityId : undefined]) if (noValue(id)) { warnings.push({ path, code: 'noValue', message: 'A referenced device has no value or is unreachable.' }); break; }
      if (Array.isArray(o.conditions)) o.conditions.forEach((c, k) => refWarn(c, `${path}.conditions[${k}]`));
    };
    rule.triggers.forEach((t, k) => refWarn(t, `triggers[${k}]`));
    rule.branches.forEach((b, i) => {
      b.conditions.forEach((c, k) => refWarn(c, `branches[${i}].conditions[${k}]`));
      b.actions.forEach((a, k) => { if (isObj(a) && typeof a.entityId === 'string' && !registry.get(a.entityId)) { const g = groups.get(a.entityId); if (g && !g.members.length) warnings.push({ path: `branches[${i}].actions[${k}]`, code: 'emptyGroup', message: 'The group is empty.' }); } });
    });
    // school-holiday data missing for today: a school check or a profile with onHoliday.school then counts every day as a school day
    const usesSchool = (c) => isObj(c) && ((c.kind === 'holiday' && /^(not)?[sS]chool/.test(c.check || '')) || (Array.isArray(c.conditions) && c.conditions.some(usesSchool)));
    const trigSchool = (t) => isObj(t) && t.type === 'time' && t.profileId && safe((x) => { const p = calendar.getTimeProfile(x); return !!(p && p.onHoliday && p.onHoliday.school); }, t.profileId) === true;
    if (rule.triggers.some(trigSchool) || rule.branches.some((b) => b.conditions.some(usesSchool))) {
      const known = safe((x) => schoolHolidayOn(x, calendar.calendarEventsById()).known, calendar.context());
      if (known !== true) warnings.push({ path: 'branches', code: 'noSchoolData', message: 'No school holidays are imported for today: every day counts as a school day.' });
    }
    const triggers = rule.triggers.map((t) => safe((x) => describeTrigger(x, isObj(x) && x.profileId ? calendar.getTimeProfile(x.profileId) : null), t));
    return { triggers, branches, warnings };
  };

  // log:false for AI scenarios and saved tests: no rule_log row
  const simulate = (body, { log = true } = {}) => {
    const rule = withLabels(validateRule(body.rule, deps).rule); // lenient: a draft is simulated as far as it goes
    const input = body.input || {};
    const tz = calendar.timeZone();
    const t = localDate(new Date(), tz);
    const date = input.date || `${t.year}-${pad(t.month)}-${pad(t.day)}`;
    const time = input.time || hhmm(Date.now(), tz);
    const ms = resolveWhen(date, time, tz).getTime();
    const full = calendar.context(ms);
    // same safety rule as the runtime: lock and message rules read the stored schedule, not an app override
    const ctx = full.timeProfiles !== full.baseTimeProfiles && (touchesLock(rule) || sendsOut(rule)) ? { ...full, timeProfiles: full.baseTimeProfiles } : full;
    const values = input.values || {};
    const unreach = {};
    for (const id of Array.isArray(input.unavailable) ? input.unavailable : []) if (typeof id === 'string') unreach[id] = true;
    const res = dryRun(rule, {
      ...ctx, fields: mockFields(rule).filter((f) => f.key in values).map((f) => ({ ...f, kind: kindOf(f), value: values[f.key] })),
      time, prev: input.prev, variables: variables.values(), keypress: input.keypress, webhook: input.webhook, nowMs: ms, unreach,
    });
    // hold is a flag only: the simulator has no leases, so it says what the arbiter would skip
    const held = input.hold === true && res.fired && rule.respectOverride !== false && res.actions.some((a) => a && typeof a.entityId === 'string');
    const out = { fired: res.fired, triggered: res.triggered, branchIndex: res.branchIndex, actions: res.actions, trace: res.trace, held };
    if (log && body.rule && body.rule.id) {
      store.append({ verdict: 'dryrun', ruleId: body.rule.id, ruleName: rule.name,
        message: out.fired ? 'Simulation: würde auslösen' : 'Simulation: löst nicht aus', trace: out.trace });
    }
    return out;
  };

  const firstDenied = (trace) => { const t = (trace || []).find((x) => x && x.verdict === 'DENIED'); return t ? `${t.scope}: ${t.text}${t.fact ? ` (${t.fact})` : ''}` : ''; };

  // Saved cases against the stored rule, no AI, no log rows. Cooldown, dwell time and real manual holds are not simulated.
  const runTests = (rule, tests) => {
    const results = tests.map((t) => {
      const bad = checkSimInput(t.input, rule, { complete: true });
      if (bad.length) return { id: t.id, name: t.name, pass: false, expect: t.expect, actual: null, reason: `no longer matches the rule: ${bad[0].path ? `${bad[0].path}: ` : ''}${bad[0].message}` };
      const r = simulate({ rule, input: t.input }, { log: false });
      const pass = r.fired === t.expect.fired && (t.expect.branchIndex == null || !r.fired || r.branchIndex === t.expect.branchIndex);
      return { id: t.id, name: t.name, pass, expect: t.expect, actual: { fired: r.fired, branchIndex: r.branchIndex, held: r.held }, reason: r.fired ? '' : firstDenied(r.trace) };
    });
    return { total: results.length, passed: results.filter((r) => r.pass).length, results };
  };

  return { deps, issues, describe, simulate, mockFieldsOf, withLabels, runTests };
}

const MAX_TESTS = 20;

function createRulesRoutes({ store, registry, calendar, variables, groups, notify, runtime, tools = createRuleTools({ store, registry, calendar, variables, groups, notify, runtime }) }) {
  const { deps, describe, simulate, mockFieldsOf } = tools;
  const legacy = createLegacyImporter({ registry, variables, groups, calendar, notify, store });

  // once triggers whose date/at changed must be able to fire again
  const clearChangedOnce = (old, rule) => rule.triggers.forEach((t, i) => {
    if (t.mode !== 'once') return;
    const o = old.triggers[i];
    if (!o || o.date !== t.date || o.at !== t.at) store.clearOnceFired(rule.id, i);
  });

  return async (req, res, { url, params, rawBody, json }) => {
    const m = req.method;
    if (url === '/api/v1/rule-log' && m === 'GET') {
      json(store.queryLog({ ruleId: params.get('ruleId') || '', limit: Number(params.get('limit')) || 100, offset: Number(params.get('offset')) || 0 }));
      return true;
    }
    if (url === '/api/v1/settings/rules' && (m === 'GET' || m === 'PUT')) {
      if (m === 'GET') { json(runtime.settings()); return true; }
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      const rules = { cooldownSeconds: (n) => n >= 0, logRetentionDays: (n) => Number.isInteger(n) && n >= 1, catchUpMinutes: (n) => n >= 0 };
      const keys = b && typeof b === 'object' ? Object.keys(b) : [''];
      if (!keys.length || !keys.every((k) => rules[k] && typeof b[k] === 'number' && Number.isFinite(b[k]) && rules[k](b[k]))) { json({ error: 'invalid settings' }, 400); return true; }
      json(runtime.setSettings(b));
      return true;
    }
    if (url === '/api/v1/settings/webhooks' && (m === 'GET' || m === 'PUT')) {
      if (m === 'GET') { json(runtime.webhookSettings()); return true; }
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => k !== 'allowUnlock') || typeof b.allowUnlock !== 'boolean') { json({ error: 'invalid settings' }, 400); return true; }
      json(runtime.setWebhookSettings(b));
      return true;
    }
    if (url !== RULES && !url.startsWith(`${RULES}/`)) return false;
    const [id, sub, third] = url.slice(RULES.length + 1).split('/').map((s) => decodeURIComponent(s));
    const body = () => { try { const b = JSON.parse(rawBody); return b && typeof b === 'object' && !Array.isArray(b) ? b : undefined; } catch { return undefined; } };

    if (!id) {
      if (m === 'GET') { json(store.list().map((r) => ({ ...r, issues: tools.issues(r) }))); return true; } // ponytail: validates every rule per list call; cache per rule.changed if lists get large
      if (m !== 'POST') return false;
    } else if ((id === 'validate' || id === 'mock-fields' || id === 'describe') && !sub) {
      if (m !== 'POST') return false;
      const b = body();
      if (!b || (id === 'mock-fields' && !b.rule)) { json({ error: id === 'validate' ? 'body must be a JSON object' : 'body must contain a rule' }, 400); return true; }
      if (id === 'describe') { json(describe(b.rule || b)); return true; }
      if (id === 'mock-fields') { json(mockFieldsOf(validateRule(b.rule, deps).rule)); return true; }
      const v = validateRule(b.rule || b, deps);
      json({ ok: v.ok, errors: v.errors });
      return true;
    } else if (id === 'import-legacy' && !sub) {
      if (m !== 'POST') return false;
      const b = body();
      if (!b) { json({ error: 'body must be a JSON object' }, 400); return true; }
      try { json(legacy.importLegacy(Array.isArray(b.triggers) ? { rules: [b] } : b)); } catch (err) {
        if (!err.status) throw err;
        json({ error: err.message }, err.status);
      }
      return true;
    } else if (id === 'simulate' && !sub) {
      if (m !== 'POST') return false;
      const b = body();
      if (!b || !b.rule) { json({ error: 'body must contain a rule' }, 400); return true; }
      json(simulate(b));
      return true;
    } else if (!sub && !['GET', 'PUT', 'DELETE'].includes(m)) return false;
    else if (sub === 'enabled' && m !== 'POST') return false;
    else if (sub === 'mock-fields' && m !== 'GET') return false;
    else if ((sub === 'run' || sub === 'convert') && m !== 'POST') return false;
    else if (sub === 'tests' && !(third === undefined ? ['GET', 'POST'].includes(m) : third === 'run' ? m === 'POST' : m === 'DELETE')) return false;
    else if (sub && !['enabled', 'mock-fields', 'run', 'convert', 'tests'].includes(sub)) return false;

    if (id) {
      const existing = store.get(id);
      if (!existing) { json({ error: 'not found' }, 404); return true; }
      // one guard for both ports (runtime.blocked): managed rules are read-only, imported rules must validate before they run or switch on
      const op = sub === 'run' ? 'run' : sub === 'enabled' ? ((body() || {}).enabled === true ? 'enable' : 'disable') : null;
      const g = op && runtime.blocked(existing, op);
      if (g) { json({ error: g.message, ...(g.errors ? { errors: g.errors } : {}) }, 409); return true; }
      if (sub === 'tests') {
        // managed (Climate) rules may have tests too: they only read the rule
        if (m === 'GET') { json(store.listTests(id)); return true; }
        if (m === 'DELETE') { if (store.deleteTest(id, third)) json({ deleted: true }); else json({ error: 'not found' }, 404); return true; }
        if (third === 'run') { json(tools.runTests(existing, store.listTests(id))); return true; }
        const b = body();
        if (!b || !Array.isArray(b.tests) || b.tests.length < 1 || b.tests.length > 10) { json({ error: 'tests must be a list of 1 to 10 cases' }, 400); return true; }
        const errors = [];
        const clean = b.tests.map((t, i) => {
          const at = (path, message) => errors.push({ path: `tests[${i}]${path}`, message });
          if (!isObj(t)) { at('', 'must be an object'); return null; }
          const e = isObj(t.expect) ? t.expect : {};
          if (typeof t.name !== 'string' || !t.name.trim() || t.name.length > 80) at('.name', 'name must be 1 to 80 characters');
          if (typeof e.fired !== 'boolean') at('.expect.fired', 'must be true or false');
          if (e.branchIndex != null && !(Number.isInteger(e.branchIndex) && e.branchIndex >= 0)) at('.expect.branchIndex', 'must be a whole number or null');
          if (t.source !== undefined && !['ai', 'manual'].includes(t.source)) at('.source', 'must be ai or manual');
          for (const x of checkSimInput(t.input, existing, { complete: true })) at(`.input${x.path ? `.${x.path}` : ''}`, x.message);
          return { name: String(t.name || '').trim(), input: t.input, expect: { fired: e.fired, ...(e.branchIndex != null ? { branchIndex: e.branchIndex } : {}) }, source: t.source || 'manual' };
        });
        if (errors.length) { json({ error: 'invalid test case', errors }, 400); return true; }
        if (store.listTests(id).length + clean.length > MAX_TESTS) { json({ error: `at most ${MAX_TESTS} test cases per rule` }, 409); return true; }
        json(store.addTests(id, clean), 201);
        return true;
      }
      if (sub === 'run') {
        const r = runtime.runNow(id);
        json({ ok: r.ok, message: r.message }, r.ok ? 200 : 409);
        return true;
      }
      if (sub === 'convert') {
        json(store.save({ ...existing, managedBy: null }));
        return true;
      }
      if (existing.managedBy && (m === 'PUT' || m === 'DELETE')) {
        json({ error: 'managed by Climate; convert it first' }, 409);
        return true;
      }
      if (m === 'GET' && !sub) { json(existing); return true; }
      if (m === 'GET') { json(mockFieldsOf(existing)); return true; }
      if (m === 'DELETE') { store.delete(id); json({ deleted: true }); return true; }
      if (sub === 'enabled') {
        const b = body();
        if (!b || typeof b.enabled !== 'boolean') { json({ error: 'enabled must be a boolean' }, 400); return true; }
        store.setEnabled(id, b.enabled);
        json(store.get(id));
        return true;
      }
    }

    const b = body();
    if (!b) { json({ error: 'body must be a JSON object' }, 400); return true; }
    const v = validateRule({ ...b, id: id || crypto.randomUUID() }, deps);
    if (!v.ok) { json({ error: 'invalid rule', errors: v.errors }, 400); return true; }
    if (id) clearChangedOnce(store.get(id), v.rule);
    json(store.save(v.rule), id ? 200 : 201);
    return true;
  };
}

module.exports = { createRulesRoutes, createRuleTools };
