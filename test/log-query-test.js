'use strict';
const assert = require('node:assert');
const { openDb } = require('../lib/core/db');
const { evaluate } = require('../lib/rules/engine');
const { queryLog, lastError, toCsv, clear } = require('../lib/web/logQuery');
const { zonedMs } = require('../lib/core/time');

const tz = 'Europe/Berlin';
const T = (y, m, d, h = 0, mi = 0) => zonedMs({ year: y, month: m, day: d }, h * 60 + mi, tz);
const db = openDb(':memory:');
const rl = (ts, verdict, message, o = {}) => db.prepare('INSERT INTO rule_log (ts, rule_id, rule_name, verdict, message, detail, trace) VALUES (?,?,?,?,?,?,?)')
  .run(ts, o.ruleId ?? null, o.ruleName ?? null, verdict, message, o.detail ?? null, o.trace ?? null);
let n = 0;
const cl = (ts, source, actor, status, reason, entity = 'e1') => db.prepare('INSERT INTO command_log (id, entity_id, source, actor, priority, target, status, reason, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
  .run('c' + (n++), entity, source, actor, 50, '{"value":1,"pin":"fakepin-xyz"}', status, reason, ts);
const ev = (ts, level, code, text, params) => db.prepare('INSERT INTO events (ts, level, code, params, text) VALUES (?,?,?,?,?)').run(ts, level, code, params ?? null, text);
const ai = (ts, event, result, detail) => db.prepare('INSERT INTO ai_audit (ts, event, actor, result, detail) VALUES (?,?,?,?,?)').run(ts, event, 'anna', result, detail ?? null);
const q = (f) => queryLog(db, f, { tz });

// real engine trace: trigger fires, second condition fails
const rule = { id: 'r1', name: 'Fenster', triggers: [{ type: 'time', at: '06:30', days: [1, 2, 3, 4, 5] }],
  conditions: [{ kind: 'device', entityId: 'd2:1:windowState', op: '=', value: 'CLOSED' }], actions: [{ type: 'message', text: 'x' }] };
const res = evaluate(rule, { nowMinute: 390, prevMinute: 389, weekday: 2, values: { 'd2:1:windowState': 'OPEN' }, prevValues: {}, unreach: {} });
assert.strictEqual(res.fired, false);
const trace = JSON.stringify(res.trace);

const D = T(2026, 5, 10, 12);
rl(D, 'denied', 'Bedingung nicht erfuellt', { ruleId: 'r1', ruleName: 'Fenster', detail: 'x', trace });
rl(D + 1, 'fired', 'Regel ausgefuehrt', { ruleId: 'r2', ruleName: 'Licht' });
rl(D + 2, 'error', 'Boom 100% sicher', { ruleId: 'r1', ruleName: 'Fenster' });
cl(D + 3, 'rule', 'r1', 'acked', 'Fenster zu');
cl(D + 4, 'rule', 'r2', 'failed', 'Licht kaputt', 'e2');
cl(D + 5, 'manual', 'admin', 'acked', 'set in admin', 'e1');
cl(D + 6, 'scene', 'Abend', 'unconfirmed', 'scene', 'e3');
ev(D + 7, 'err', 'hcu.lost', 'HCU lost', '{"host":"h"}');
ev(D + 8, 'info', 'hcu.up', 'a_b under');
ai(D + 9, 'provider-call', 'failed', 'timeout');
ai(D + 10, 'approved', 'ok');
// other day
rl(T(2026, 5, 9, 12), 'fired', 'gestern');
rl(T(2026, 5, 11, 0, 0), 'fired', 'morgen 00:00');

const day = { day: '2026-05-10', limit: 200 };
let r = q(day);
assert.strictEqual(r.total, 11);
assert.deepStrictEqual(r.rows.map((x) => x.ts), r.rows.map((x) => x.ts).sort((a, b) => b - a));
assert.ok(!r.rows.some((x) => /gestern|morgen/.test(x.title)), 'day bounds');
assert.ok(q({ day: '2026-05-11' }).rows.some((x) => x.title === 'morgen 00:00'), 'start of day inclusive');
const today = queryLog(db, {}, { tz, now: D }); assert.strictEqual(today.total, 11, 'default day = today');

// shapes
const d = r.rows.find((x) => x.verdict === 'denied');
assert.strictEqual(d.src, 'rule'); assert.strictEqual(d.level, 'warn');
const dn = res.trace.find((t) => t.verdict === 'DENIED' && t.scope !== 'Ergebnis');
assert.ok(dn && d.why.startsWith(`${dn.scope}: ${dn.text}`) && /OPEN/.test(d.why), d.why);
const okE = res.trace.find((t) => t.verdict === 'OK');
assert.ok(okE && d.trigger.startsWith(`${okE.scope}: ${okE.text}`), d.trigger);
assert.ok(!d.why.includes('Ergebnis'));
const sys = r.rows.find((x) => x.code === 'hcu.lost');
assert.deepStrictEqual([sys.src, sys.level, sys.title, sys.params], ['system', 'err', 'HCU lost', { host: 'h' }]);
assert.ok(!JSON.stringify(r.rows).includes('fakepin-xyz'), 'command target/pin never returned');

// src
assert.strictEqual(q({ ...day, src: 'rule' }).total, 3);
assert.strictEqual(q({ ...day, src: 'command' }).total, 4);
assert.strictEqual(q({ ...day, src: 'command:rule' }).total, 2);
assert.strictEqual(q({ ...day, src: 'command:manual' }).total, 1);
assert.strictEqual(q({ ...day, src: 'system' }).total, 2);
assert.strictEqual(q({ ...day, src: 'ai' }).total, 2);
assert.strictEqual(q({ ...day, src: 'all' }).total, 11);
assert.strictEqual(q({ ...day, src: 'bogus' }).total, 0);
// ruleId incl. linked commands
r = q({ ...day, ruleId: 'r1' });
assert.deepStrictEqual(r.rows.map((x) => x.src).sort(), ['command', 'rule', 'rule']);
assert.ok(r.rows.find((x) => x.src === 'command').ruleId === 'r1');
// entity / verdict / errors / q
assert.strictEqual(q({ ...day, entityId: 'e1' }).total, 2);
assert.strictEqual(q({ ...day, verdict: 'failed' }).total, 2);
assert.strictEqual(q({ ...day, verdict: 'fired' }).total, 1);
assert.strictEqual(q({ ...day, errors: true }).total, 6); // denied,error,failed,unconfirmed,sys err,ai failed
assert.ok(q({ ...day, errors: true }).rows.every((x) => x.level !== 'info'));
assert.strictEqual(q({ ...day, q: '%' }).total, 1);
assert.strictEqual(q({ ...day, q: '_' }).total, 1);
assert.strictEqual(q({ ...day, q: 'A_B' }).total, 1);
assert.strictEqual(q({ ...day, q: 'FENSTER' }).total, 3, 'rule name or title, any case');
assert.strictEqual(q({ ...day, q: 'e3' }).total, 1, 'entity id');
assert.strictEqual(q({ ...day, q: "x' OR 1=1 --" }).total, 0);

// DST days
for (const [dd, hours, y, m, dnum] of [['2026-03-29', 23, 2026, 3, 29], ['2026-10-25', 25, 2026, 10, 25]]) {
  const s = T(y, m, dnum);
  assert.strictEqual((T(y, m, dnum + 1) - s) / 3600000, hours);
  const base = db.prepare('SELECT COUNT(*) n FROM events').get().n;
  ev(s - 1, 'info', null, 'before'); ev(s, 'info', null, `${dd} first`); ev(T(y, m, dnum + 1) - 1, 'info', null, `${dd} last`); ev(T(y, m, dnum + 1), 'info', null, 'after');
  const rr = q({ day: dd, src: 'system' });
  assert.deepStrictEqual(rr.rows.map((x) => x.title).sort(), [`${dd} first`, `${dd} last`], dd);
  assert.ok(base >= 0);
}

// paging with equal timestamps
const P = T(2026, 6, 1, 8);
for (let i = 0; i < 7; i++) { rl(P, 'info', 'p' + i); cl(P, 'manual', 'a', 'acked', 'c' + i); ev(P, 'info', null, 'e' + i); ai(P, 'ai' + i, 'ok'); }
const all = q({ day: '2026-06-01', limit: 200 });
assert.strictEqual(all.total, 28);
const seen = [];
for (let off = 0; off < 30; off += 5) seen.push(...q({ day: '2026-06-01', limit: 5, offset: off }).rows.map((x) => x.src + x.title));
assert.deepStrictEqual(seen, all.rows.map((x) => x.src + x.title));
assert.strictEqual(new Set(seen).size, 28);
assert.strictEqual(q({ day: '2026-06-01', limit: 9999 }).rows.length, 28);
assert.strictEqual(q({ day: '2026-06-01', limit: 5 }).rows.length, 5);

// malformed traces never throw
const M = T(2026, 7, 1, 8);
for (const t of ['{bad', 'null', '"s"', '{"a":1}', '[null,1,{"verdict":"DENIED"}]', '[]']) rl(M, 'denied', 'm', { trace: t });
const mr = q({ day: '2026-07-01' });
assert.strictEqual(mr.total, 6);
assert.ok(mr.rows.every((x) => x.trigger === undefined));
assert.strictEqual(mr.rows.filter((x) => x.why !== undefined).length, 1);

// csv
const csv = toCsv([{ ts: 0, src: 'rule', level: 'info', title: '=1+1', detail: 'a;b "q"\nz', verdict: '-x', why: '@s', trigger: '\tt', source: '+1' }]);
assert.ok(csv.startsWith('﻿ts;src;level'));
const lines = csv.split('\r\n');
assert.strictEqual(lines.length, 3);
assert.ok(csv.includes(`'=1+1`) && csv.includes(`'-x`) && csv.includes(`'@s`) && csv.includes(`'\tt`) && csv.includes(`'+1`));
assert.ok(csv.includes('"a;b ""q""\nz"'));
assert.ok(csv.endsWith('\r\n') && csv.includes('1970-01-01T00:00:00.000Z'));

// lastError: newest across rule/command/events
const E = T(2027, 1, 1);
assert.strictEqual(lastError(openDb(':memory:')), null);
rl(E, 'error', 'rule err'); cl(E + 5, 'rule', 'r1', 'failed', 'cmd failed'); ev(E + 3, 'err', null, 'ev err');
ai(E + 99, 'x', 'failed');
assert.strictEqual(lastError(db).title, 'cmd failed');
ev(E + 6, 'err', null, 'newest ev'); assert.strictEqual(lastError(db).title, 'newest ev');

// read functions never write
const real = db.prepare.bind(db);
const sql = [];
db.prepare = (s) => { sql.push(s); return real(s); };
q(day); lastError(db); toCsv(all.rows);
assert.ok(!sql.some((s) => /\b(INSERT|UPDATE|DELETE)\b/i.test(s)), 'read paths are read-only');
db.prepare = real;

// clear keeps audit trail
const before = { c: db.prepare('SELECT COUNT(*) n FROM command_log').get().n, a: db.prepare('SELECT COUNT(*) n FROM ai_audit').get().n,
  r: db.prepare('SELECT COUNT(*) n FROM rule_log').get().n, e: db.prepare('SELECT COUNT(*) n FROM events').get().n };
assert.deepStrictEqual(clear(db), { rules: before.r, events: before.e });
assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM command_log').get().n, before.c);
assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM ai_audit').get().n, before.a);
assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM rule_log').get().n + db.prepare('SELECT COUNT(*) n FROM events').get().n, 0);

// command rows carry device and rule names, never the target
{
  const d2 = openDb(':memory:');
  const en = d2.prepare("INSERT INTO entities (id, connector, device_id, channel_index, field, capability, name, alias, created_at, updated_at) VALUES (?,'hm',?,1,'on','switch',?,?,0,0)");
  en.run('u1', 'd1', 'HmIP-DLD', 'Haustür'); en.run('u2', 'd2', 'Flurlicht', null);
  d2.prepare("INSERT INTO rules (id, name, schema_version, json, created_at, updated_at) VALUES ('r9','Abendlicht',1,'{}',0,0)").run();
  const c = d2.prepare('INSERT INTO command_log (id, entity_id, source, actor, priority, target, status, reason, created_at) VALUES (?,?,?,?,50,?,?,?,?)');
  c.run('a', 'u2', 'rule', 'r9', '{"value":true}', 'echoed', '', 3);
  c.run('b', 'u1', 'manual', 'Anna', '{"value":"UNLOCKED","pin":"fakepin-777"}', 'acked', 'set in app', 2);
  c.run('c', 'u2', 'rule', 'gone', '{"value":true}', 'acked', 'x', 1);
  const rows = queryLog(d2, {}, { tz, now: 0 }).rows;
  assert.deepStrictEqual(rows.map((x) => [x.entityName, x.ruleName]), [['Flurlicht', 'Abendlicht'], ['Haustür', undefined], ['Flurlicht', undefined]]);
  assert.deepStrictEqual([rows[0].title, rows[0].verdict, rows[1].code], ['', 'echoed', 'reason.app']);
  assert.strictEqual(queryLog(d2, { q: 'haustür' }, { tz, now: 0 }).total, 1);
  assert.ok(toCsv(rows).split('\r\n')[0].includes(';entityName;'));
  assert.ok(!JSON.stringify(rows).includes('fakepin') && !toCsv(rows).includes('fakepin'), 'no command target');
}

console.log('log-query-test: ok');
