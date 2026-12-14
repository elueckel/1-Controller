'use strict';
// System-wide log query: one merged, paged view over rule_log, command_log,
// events and ai_audit. Pure (takes a db handle); only clear() writes.
//
// Row shape (absent optional fields are omitted):
//   { ts, src:'rule'|'command'|'system'|'ai', level:'info'|'warn'|'err',
//     title, detail, code?, params?, verdict?, ruleId?, ruleName?, entityId?,
//     entityName?, why?, trigger?, actor?, source?, hint? }
//  - rule:    title=message, verdict=rule verdict; level err for 'error', warn for
//             'denied', else info. why = first DENIED trace entry (not 'Ergebnis')
//             as 'scope: text (fact)'; trigger = first OK trace entry.
//  - command: title=reason (may be empty), verdict=status, source/actor as logged;
//             ruleId = actor and ruleName from rules when source is 'rule'; entityName =
//             device alias or name. level err=failed, warn=unconfirmed.
//             hint = {kind:'scene',name}|{kind:'group'} (display-only guess on manual rows).
//             The target (value, may hold a lock PIN) is never returned.
//  - system:  events row; code+params (object) for UI translation, title=English text.
//  - ai:      title=event, verdict=result (ok->info, failed->err, else warn),
//             detail=audit detail. No prompt/hash/host columns are exposed.
// Order: ts DESC, then source (rule, command, system, ai), then id DESC: a total
// order, so offset paging is complete and duplicate-free even on equal timestamps.
// All text is untrusted data: nothing is evaluated, the UI must use textContent.

const { localDate } = require('../core/astro');
const { zonedMs } = require('../core/time');
const { addDays } = require('../core/holidays');

const MAX_LIMIT = 200;
const COLS = 'ts, src, so, id, level, code, params, title, detail, verdict, rule_id, rule_name, entity_id, entity_name, trace, actor, source, hint';
const BRANCH = {
  rule: (w) => `SELECT ts, 'rule' AS src, 0 AS so, id, CASE verdict WHEN 'error' THEN 'err' WHEN 'denied' THEN 'warn' ELSE 'info' END AS level,
    NULL AS code, NULL AS params, message AS title, detail, verdict, rule_id, rule_name, NULL AS entity_id, NULL AS entity_name, trace, NULL AS actor, NULL AS source, NULL AS hint
    FROM rule_log WHERE ${w('ts')}`,
  command: (w) => `SELECT created_at AS ts, 'command' AS src, 1 AS so, rowid AS id, CASE status WHEN 'failed' THEN 'err' WHEN 'unconfirmed' THEN 'warn' ELSE 'info' END AS level,
    CASE reason WHEN 'changed at the device' THEN 'reason.device' WHEN 'set in admin' THEN 'reason.admin' WHEN 'via chat' THEN 'reason.chat' WHEN 'set in app' THEN 'reason.app' END AS code, NULL AS params, reason AS title, '' AS detail, status AS verdict,
    CASE WHEN source = 'rule' THEN actor END AS rule_id, CASE WHEN source = 'rule' THEN (SELECT r.name FROM rules r WHERE r.id = command_log.actor) END AS rule_name, entity_id,
    (SELECT COALESCE(NULLIF(en.alias, ''), en.name) FROM entities en WHERE en.id = command_log.entity_id) AS entity_name, NULL AS trace, actor, source, hint
    FROM command_log WHERE ${w('created_at')}`,
  system: (w) => `SELECT ts, 'system' AS src, 2 AS so, id, level, code, params, text AS title, '' AS detail, NULL AS verdict,
    NULL AS rule_id, NULL AS rule_name, NULL AS entity_id, NULL AS entity_name, NULL AS trace, NULL AS actor, NULL AS source, NULL AS hint
    FROM events WHERE ${w('ts')}`,
  ai: (w) => `SELECT ts, 'ai' AS src, 3 AS so, id, CASE result WHEN 'ok' THEN 'info' WHEN 'failed' THEN 'err' ELSE 'warn' END AS level,
    NULL AS code, NULL AS params, event AS title, COALESCE(detail, '') AS detail, result AS verdict,
    NULL AS rule_id, NULL AS rule_name, NULL AS entity_id, NULL AS entity_name, NULL AS trace, actor, NULL AS source, NULL AS hint
    FROM ai_audit WHERE ${w('ts')}`,
};

function dayBounds(day, tz, now) {
  let d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day || '');
  d = d ? { year: +d[1], month: +d[2], day: +d[3] } : localDate(new Date(now), tz);
  return [zonedMs(d, 0, tz), zonedMs(addDays(d.year, d.month, d.day, 1), 0, tz)]; // [start, end)
}

function build(f, { tz = 'UTC', now = Date.now(), noDay = false, srcs } = {}) {
  const args = [];
  const [from, to] = noDay ? [0, 0] : dayBounds(f.day, tz, now);
  const src = String(f.src || 'all');
  const [srcName, srcSub] = src.split(':');
  const want = (n) => (srcs ? srcs.includes(n) : true) && (src === 'all' || srcName === n) && (!srcSub || n === 'command');
  const parts = [];
  for (const n of ['rule', 'command', 'system', 'ai']) {
    if (!want(n)) continue;
    parts.push(BRANCH[n]((c) => { if (noDay) return '1'; args.push(from, to); return `${c} >= ? AND ${c} < ?`; }));
  }
  if (!parts.length) parts.push(BRANCH.system(() => '0'));
  const where = [];
  if (srcSub) { where.push("(src <> 'command' OR source = ?)"); args.push(srcSub); }
  if (f.ruleId) { where.push('rule_id = ?'); args.push(String(f.ruleId)); }
  if (f.entityId) { where.push('entity_id = ?'); args.push(String(f.entityId)); }
  if (f.verdict) { where.push('verdict = ?'); args.push(String(f.verdict)); }
  if (f.level) { where.push('level = ?'); args.push(f.level); }
  if (f.errors) where.push("level IN ('err','warn')");
  if (f.q) {
    where.push('(instr(lower(title), lower(?)) > 0 OR instr(lower(detail), lower(?)) > 0 OR instr(lower(rule_name), lower(?)) > 0 OR instr(lower(entity_id), lower(?)) > 0 OR instr(lower(entity_name), lower(?)) > 0)');
    args.push(f.q, f.q, f.q, f.q, f.q);
  }
  return { from: `FROM (${parts.join(' UNION ALL ')}) ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`, args };
}

const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const fmtEntry = (t) => `${t.scope}: ${t.text}${t.fact !== undefined && t.fact !== null && t.fact !== '' ? ` (${t.fact})` : ''}`;
const str = (v) => (v === undefined || v === null ? '' : String(v));

function explain(traceJson) {
  const t = traceJson ? parse(traceJson) : null;
  if (!Array.isArray(t)) return {};
  const ok = (e, v) => e && typeof e === 'object' && e.verdict === v;
  const d = t.find((e) => ok(e, 'DENIED') && e.scope !== 'Ergebnis');
  const o = t.find((e) => ok(e, 'OK'));
  const out = {};
  if (d) out.why = fmtEntry({ scope: str(d.scope), text: str(d.text), fact: d.fact });
  if (o) out.trigger = fmtEntry({ scope: str(o.scope), text: str(o.text), fact: o.fact });
  return out;
}

function toRow(r) {
  const row = { ts: r.ts, src: r.src, level: r.level, title: str(r.title), detail: str(r.detail) };
  if (r.code) row.code = r.code;
  if (r.params) { const p = parse(r.params); if (p !== null) row.params = p; }
  if (r.verdict) row.verdict = r.verdict;
  if (r.rule_id) row.ruleId = r.rule_id;
  if (r.rule_name) row.ruleName = r.rule_name;
  if (r.entity_id) row.entityId = r.entity_id;
  if (r.entity_name) row.entityName = r.entity_name;
  if (r.actor) row.actor = r.actor;
  if (r.source) row.source = r.source;
  if (r.hint) { const h = parse(r.hint); if (h && typeof h === 'object') row.hint = h; }
  if (r.src === 'rule') Object.assign(row, explain(r.trace));
  return row;
}

function queryLog(db, f = {}, opts = {}) {
  const { from, args } = build(f, opts);
  const limit = Math.min(opts.max || MAX_LIMIT, Math.max(1, Math.floor(Number(f.limit)) || 50));
  const offset = Math.max(0, Math.floor(Number(f.offset)) || 0);
  const rows = db.prepare(`SELECT ${COLS} ${from} ORDER BY ts DESC, so ASC, id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset).map(toRow);
  const total = Number(db.prepare(`SELECT COUNT(*) AS n ${from}`).get(...args).n);
  return { rows, total };
}

// Newest error across rule_log, command_log and events (not ai), or null.
function lastError(db) {
  const { from, args } = build({ level: 'err' }, { noDay: true, srcs: ['rule', 'command', 'system'] });
  const r = db.prepare(`SELECT ${COLS} ${from} ORDER BY ts DESC, so ASC, id DESC LIMIT 1`).get(...args);
  return r ? toRow(r) : null;
}

const HEAD = ['ts', 'src', 'level', 'code', 'title', 'detail', 'verdict', 'ruleName', 'ruleId', 'entityId', 'entityName', 'why', 'trigger', 'actor', 'source'];
function cell(v) {
  let s = v === undefined || v === null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection guard
  return /[;"\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function toCsv(rows) {
  const lines = [HEAD.join(';')];
  for (const r of rows) lines.push(HEAD.map((k) => cell(k === 'ts' && Number.isFinite(r.ts) ? new Date(r.ts).toISOString() : r[k])).join(';'));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

// command_log and ai_audit stay: they are the lock/AI audit trail.
function clear(db) {
  return {
    rules: Number(db.prepare('DELETE FROM rule_log').run().changes || 0),
    events: Number(db.prepare('DELETE FROM events').run().changes || 0),
  };
}

module.exports = { queryLog, lastError, toCsv, clear, dayBounds };
