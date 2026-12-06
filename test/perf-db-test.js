'use strict';
// Performance pass, group 5: migration 12 (rule_log indexes), queryLog without COUNT(*), climate.pauseInfo.
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { openDb, MIGRATIONS } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Calendar } = require('../lib/core/calendar');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Climate } = require('../lib/climate/climate');

assert.ok(MIGRATIONS.length >= 12, 'migration 12 exists');
const db = openDb(':memory:');
assert.ok(db.prepare('PRAGMA user_version').get().user_version >= 12);
const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='rule_log'").all().map((r) => r.name);
for (const n of ['rule_log_ts', 'rule_log_rule', 'rule_log_rule_verdict', 'rule_log_verdict']) assert.ok(idx.includes(n), n); // older indexes untouched
const plan = (sql) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(' | ');
assert.match(plan("SELECT * FROM rule_log WHERE rule_id = 'x' AND verdict = 'fired' ORDER BY ts DESC LIMIT 1"), /rule_log_rule_verdict/);
assert.match(plan("SELECT * FROM rule_log WHERE verdict = 'error' ORDER BY ts DESC LIMIT 100"), /rule_log_verdict/);

const bus = new EventEmitter();
let t = 1000;
const store = new RuleStore({ db, bus, now: () => t });
for (let i = 0; i < 300; i++) { t++; store.append({ verdict: i % 7 === 0 ? 'error' : i % 3 === 0 ? 'fired' : 'info', ruleId: `r${i % 5}`, ruleName: 'n', message: 'm' }); }
for (const q of [{}, { verdict: 'error', limit: 100 }, { ruleId: 'r1', verdict: 'fired', limit: 1 }, { ruleId: 'r2', limit: 10, offset: 5 }]) {
  const a = store.queryLog(q); const b = store.queryLog({ ...q, count: false });
  assert.deepStrictEqual(b.rows, a.rows);
  assert.strictEqual(b.total, null);
  assert.strictEqual(typeof a.total, 'number');
}
assert.strictEqual(store.queryLog({ verdict: 'error' }).total, 43);

// pauseInfo: same answer as the old implementation (list() + counted queryLog)
const registry = new Registry({ db, bus });
const calendar = new Calendar({ db });
const variables = new Variables({ db, bus });
const arbiter = new Arbiter({ db, bus: new EventEmitter(), registry, send: async () => ({}) });
const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore: store, arbiter, notify: { alert() {}, getPushUser: () => null, getPushGroup: () => null }, publish: () => {} });
const zone = 'z1';
const pid = `climate-pause-${zone}`;
const ref = (pv) => {
  let best = null;
  for (const r of store.list()) {
    const acts = (r.branches || []).flatMap((b) => b.actions || []).concat(r.actions || []);
    if (!acts.some((a) => a.type === 'variable' && a.varId === pid && String(a.value) === 'true')) continue;
    const row = store.queryLog({ ruleId: r.id, verdict: 'fired', limit: 1 }).rows[0];
    if (row && (!best || row.ts > best.row.ts)) best = { r, row };
  }
  if (!best) return { ruleName: null, sinceMs: pv.updated, why: '', note: '' };
  const why = best.r.note || (best.row.trace || []).filter((x) => x.verdict === 'OK' && x.scope !== 'Ergebnis').map((x) => `${x.text} — ${x.fact}`).join('; ');
  return { ruleName: best.r.name, sinceMs: best.row.ts, why, note: best.r.note || '' };
};
const pv = { updated: 42 };
assert.deepStrictEqual(climate.pauseInfo(zone, pv), ref(pv), 'no rule yet');
const mk = (name, extra = {}) => store.save({ name, enabled: true, triggers: [], branches: [{ conditions: [], actions: [{ type: 'variable', varId: pid, value: 'true' }] }], ...extra });
const r1 = mk('Urlaub', { note: 'weg' });
const r2 = mk('Gaeste');
t += 10; store.append({ verdict: 'fired', ruleId: r1.id, ruleName: 'Urlaub', message: 'm' });
assert.deepStrictEqual(climate.pauseInfo(zone, pv), ref(pv));
t += 10; store.append({ verdict: 'fired', ruleId: r2.id, ruleName: 'Gaeste', message: 'm', trace: [{ verdict: 'OK', scope: 'Bedingungen', text: 'a', fact: 'b' }] });
assert.deepStrictEqual(climate.pauseInfo(zone, pv), ref(pv));
assert.strictEqual(climate.pauseInfo(zone, pv).ruleName, 'Gaeste');
store.save({ ...store.get(r2.id), enabled: false, name: 'Gaeste2' }); // rule edit: the cached list follows
assert.deepStrictEqual(climate.pauseInfo(zone, pv), ref(pv));
assert.strictEqual(climate.pauseInfo(zone, pv).ruleName, 'Gaeste2');
store.delete(r2.id);
assert.deepStrictEqual(climate.pauseInfo(zone, pv), ref(pv));
assert.strictEqual(climate.pauseInfo(zone, pv).ruleName, 'Urlaub');

// timing: COUNT(*) over a large log vs not (printed only)
const big = openDb(':memory:');
big.exec('BEGIN');
const ins = big.prepare('INSERT INTO rule_log (ts, rule_id, rule_name, verdict, message) VALUES (?, ?, ?, ?, ?)');
for (let i = 0; i < 100000; i++) ins.run(i, `r${i % 50}`, 'n', i % 20 === 0 ? 'fired' : 'info', 'm');
big.exec('COMMIT');
const bs = new RuleStore({ db: big, bus });
const time = (f, n = 50) => { const s = process.hrtime.bigint(); for (let i = 0; i < n; i++) f(); return Number(process.hrtime.bigint() - s) / 1e6 / n; };
console.log(`  bench queryLog(rule,fired,limit 1) on 100k rows: ${time(() => bs.queryLog({ ruleId: 'r0', verdict: 'fired', limit: 1 })).toFixed(3)} -> ${time(() => bs.queryLog({ ruleId: 'r0', verdict: 'fired', limit: 1, count: false })).toFixed(3)} ms/call`);
console.log('perf-db: ok');
