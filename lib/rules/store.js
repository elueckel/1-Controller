'use strict';

const crypto = require('crypto');
const { SCHEMA_VERSION } = require('./schema');

// The whole rule lives in `json`; the columns only carry what is queried or sorted.
function rowToRule(row) {
  return { ...JSON.parse(row.json), id: row.id, name: row.name, enabled: row.enabled === 1,
    position: row.position, lastFired: row.last_fired };
}

function rowToLog(r) {
  return { id: r.id, ts: r.ts, ruleId: r.rule_id, ruleName: r.rule_name, verdict: r.verdict,
    message: r.message, detail: r.detail, trace: r.trace ? JSON.parse(r.trace) : null };
}

class RuleStore {
  constructor({ db, bus, now = Date.now }) {
    this.db = db;
    this.bus = bus;
    this.now = now;
    this._rules = null; // cachedList(); dropped by every write below
    this._once = null;
  }

  // --- rules -----------------------------------------------------------------
  list() {
    return this.db.prepare('SELECT * FROM rules ORDER BY position, name').all().map(rowToRule);
  }

  // Shared, read-only snapshot for the per-state-change evaluation pass (no SQL, no JSON.parse).
  // list() still returns fresh objects for routes that edit them.
  cachedList() {
    if (!this._rules) this._rules = this.list();
    return this._rules;
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM rules WHERE id = ?').get(id);
    return row ? rowToRule(row) : null;
  }

  save(rule) {
    const ts = this.now();
    const id = rule.id || crypto.randomUUID();
    const { position, lastFired, ...rest } = rule; // operational columns, not part of the body
    const body = JSON.stringify({ ...rest, id, schemaVersion: SCHEMA_VERSION });
    if (this.db.prepare('SELECT 1 FROM rules WHERE id = ?').get(id)) {
      this.db.prepare('UPDATE rules SET name=?, enabled=?, schema_version=?, json=?, updated_at=? WHERE id=?')
        .run(rule.name, rule.enabled ? 1 : 0, SCHEMA_VERSION, body, ts, id);
    } else {
      const next = this.db.prepare('SELECT COALESCE(MAX(position),0)+1 AS p FROM rules').get().p;
      this.db.prepare('INSERT INTO rules (id,name,enabled,position,schema_version,json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, rule.name, rule.enabled ? 1 : 0, next, SCHEMA_VERSION, body, ts, ts);
    }
    this._rules = null;
    if (this.bus) this.bus.emit('rule.changed', { id });
    return this.get(id);
  }

  setEnabled(id, enabled) {
    const row = this.db.prepare('SELECT json FROM rules WHERE id = ?').get(id);
    if (!row) return;
    const body = JSON.stringify({ ...JSON.parse(row.json), enabled: Boolean(enabled) });
    this.db.prepare('UPDATE rules SET enabled=?, json=?, updated_at=? WHERE id=?').run(enabled ? 1 : 0, body, this.now(), id);
    this._rules = null;
    if (this.bus) this.bus.emit('rule.changed', { id });
  }

  markFired(id, ts) {
    this.db.prepare('UPDATE rules SET last_fired=? WHERE id=?').run(ts, id);
    this._rules = null;
  }

  delete(id) {
    this.db.prepare('DELETE FROM rules WHERE id=?').run(id);
    this.db.prepare('DELETE FROM once_fired WHERE rule_id=?').run(id);
    this.db.prepare('DELETE FROM pending_jobs WHERE rule_id=?').run(id);
    this.db.prepare('DELETE FROM rule_tests WHERE rule_id=?').run(id);
    this._rules = this._once = null;
    if (this.bus) this.bus.emit('rule.deleted', { id });
  }

  // --- saved test cases (rule_tests): inputs for the simulator plus what the rule should do ----------------------
  listTests(ruleId) {
    return this.db.prepare('SELECT * FROM rule_tests WHERE rule_id = ? ORDER BY created_at, rowid').all(ruleId)
      .map((r) => ({ id: r.id, name: r.name, input: JSON.parse(r.input), expect: JSON.parse(r.expect), source: r.source, createdAt: r.created_at }));
  }

  // tests: [{ name, input, expect, source }]; the caller validated them
  addTests(ruleId, tests) {
    const ins = this.db.prepare('INSERT INTO rule_tests (id,rule_id,name,input,expect,source,created_at) VALUES (?,?,?,?,?,?,?)');
    for (const t of tests) ins.run(crypto.randomUUID(), ruleId, t.name, JSON.stringify(t.input), JSON.stringify(t.expect), t.source === 'ai' ? 'ai' : 'manual', this.now());
    return this.listTests(ruleId);
  }

  deleteTest(ruleId, testId) {
    return Number(this.db.prepare('DELETE FROM rule_tests WHERE rule_id = ? AND id = ?').run(ruleId, testId).changes) > 0;
  }

  // --- once-mode triggers ------------------------------------------------------
  onceFiredKeys() {
    if (!this._once) {
      this._once = new Set(this.db.prepare('SELECT rule_id, trigger_index FROM once_fired').all()
        .map((r) => `${r.rule_id}:${r.trigger_index}`));
    }
    return new Set(this._once); // a copy: callers may add to it
  }

  markOnceFired(ruleId, triggerIndex) {
    this.db.prepare('INSERT OR REPLACE INTO once_fired (rule_id, trigger_index, fired_at) VALUES (?,?,?)')
      .run(ruleId, triggerIndex, this.now());
    this._once = null;
  }

  // An edited once trigger must be able to fire again.
  clearOnceFired(ruleId, triggerIndex) {
    this.db.prepare('DELETE FROM once_fired WHERE rule_id = ? AND trigger_index = ?').run(ruleId, triggerIndex);
    this._once = null;
  }

  // --- pending jobs ------------------------------------------------------------
  scheduleJob({ ruleId, dueAt, action, recheck }) {
    const id = crypto.randomUUID();
    this.db.prepare('INSERT INTO pending_jobs (id,rule_id,due_at,action,recheck,created_at) VALUES (?,?,?,?,?,?)')
      .run(id, ruleId, dueAt, JSON.stringify(action || {}), recheck ? JSON.stringify(recheck) : null, this.now());
    return id;
  }

  dueJobs(now = this.now()) {
    return this.db.prepare('SELECT * FROM pending_jobs WHERE due_at <= ? ORDER BY due_at').all(now)
      .map((r) => ({ id: r.id, ruleId: r.rule_id, dueAt: r.due_at,
        action: JSON.parse(r.action), recheck: r.recheck ? JSON.parse(r.recheck) : null }));
  }

  rescheduleJob(id, newDueAt) {
    this.db.prepare('UPDATE pending_jobs SET due_at=? WHERE id=?').run(newDueAt, id);
  }

  // A re-trigger replaces the earlier pending follow-up for the same rule + target.
  cancelJobs(ruleId, action) {
    for (const r of this.db.prepare('SELECT id, action FROM pending_jobs WHERE rule_id = ?').all(ruleId)) {
      const a = JSON.parse(r.action);
      if (a.entityId === action.entityId) this.deleteJob(r.id);
    }
  }

  deleteJob(id) {
    this.db.prepare('DELETE FROM pending_jobs WHERE id=?').run(id);
  }

  // --- log ---------------------------------------------------------------------
  append({ verdict, ruleId, ruleName, message, detail, trace, ts }) {
    const t = ts || this.now();
    const info = this.db.prepare('INSERT INTO rule_log (ts,rule_id,rule_name,verdict,message,detail,trace) VALUES (?,?,?,?,?,?,?)')
      .run(t, ruleId || null, ruleName || null, verdict, message, detail || null, trace ? JSON.stringify(trace) : null);
    const entry = { id: Number(info.lastInsertRowid), ts: t, ruleId: ruleId || null, ruleName: ruleName || null,
      verdict, message, detail: detail || null, trace: trace || null };
    if (this.bus) this.bus.emit('rule.logged', entry);
    return entry;
  }

  // Newest first. count:false skips the COUNT(*) (total is null) for callers that only read rows.
  queryLog({ ruleId = '', verdict = '', limit = 100, offset = 0, count = true } = {}) {
    const where = [];
    const args = [];
    if (ruleId) { where.push('rule_id = ?'); args.push(ruleId); }
    if (verdict) { where.push('verdict = ?'); args.push(verdict); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const rows = this.db.prepare(`SELECT * FROM rule_log ${clause} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset).map(rowToLog);
    const total = count ? this.db.prepare(`SELECT COUNT(*) AS n FROM rule_log ${clause}`).get(...args).n : null;
    return { rows, total };
  }

  getLog(id) {
    const r = this.db.prepare('SELECT * FROM rule_log WHERE id = ?').get(id);
    return r ? rowToLog(r) : null;
  }

  purgeLog(retentionDays) {
    const info = this.db.prepare('DELETE FROM rule_log WHERE ts < ?').run(this.now() - retentionDays * 86400000);
    return Number(info.changes || 0);
  }
}

module.exports = { RuleStore };
