'use strict';
const assert = require('node:assert');
const { openDb, setSetting } = require('../lib/core/db');
const { ExtGuard, validate, load, parseCidr, allowed, DEFAULTS, MAX_ROWS } = require('../lib/core/extGuard');
const { Notify } = require('../lib/core/notify');

const MIN = 60000;
const lines = [];
const realLog = console.log;
console.log = (...a) => { const t = a.join(' '); if (/AC-AUTH/.test(t)) lines.push(t); else realLog(...a); };

const clock = { t: Date.UTC(2026, 0, 1) };
const mk = (db, over = {}, alerts = []) => new ExtGuard({ db, now: () => clock.t, settings: () => ({ ...load(db), ...over }), onAlert: (e, r) => alerts.push([e, r]) });

// settings: defaults, validation rejects bad values
assert.strictEqual(DEFAULTS.enabled, false);
assert.strictEqual(DEFAULTS.unlock, 'passkey');
assert.strictEqual(validate({ maxFails: 3 }).maxFails, 3);
for (const bad of [{ maxFails: 2 }, { maxFails: 21 }, { maxFails: 5.5 }, { windowMin: 0 }, { port: 9001 }, { port: 8821 }, { port: 10000 }, { port: '9821' },
  { banMinutes: [] }, { banMinutes: [1, 2, 3, 4, 5, 6, 7] }, { banMinutes: [60, 15] }, { banMinutes: [0] }, { banMinutes: [10081] },
  { resetHours: 721 }, { globalMax: 4 }, { globalMax: 1001 }, { globalWindowMin: 61 }, { globalBlockMin: 0 }, { devicePinFails: 2 }, { devicePinFails: 11 },
  { deviceDays: 366 }, { sessionHours: 169 }, { logDays: 6 }, { logDays: 366 }, { unlock: 'always' }, { unlock: true }, { hsts: 'yes' }, { enabled: 1 },
  { allowlist: ['0.0.0.0/0'] }, { allowlist: ['10.0.0.0/7'] }, { allowlist: ['10.0.0.1/33'] }, { allowlist: ['300.1.1.1'] }, { allowlist: ['::1'] }, { allowlist: new Array(21).fill('10.0.0.1') },
  { nope: 1 }, null, []]) {
  assert.throws(() => validate(bad), /invalid|unknown/, JSON.stringify(bad));
}
assert.deepStrictEqual(validate({ allowlist: ['203.0.113.5', '198.51.100.0/24'] }).allowlist, ['203.0.113.5', '198.51.100.0/24']);
const db0 = openDb(':memory:');
setSetting(db0, 'external', { maxFails: 1 }); // bad stored value: safe defaults, listener off
assert.strictEqual(load(db0).enabled, false);
assert.strictEqual(load(db0).maxFails, 5);
assert.ok(Object.keys(DEFAULTS).every((k) => !/(pin|pass|token)$/i.test(k)), 'no key name the backup redaction would treat as a secret');
assert.ok(parseCidr('1.2.3.4') && parseCidr('1.2.3.0/24') && !parseCidr('1.2.3.4/7') && !parseCidr('x'));
assert.ok(allowed('::ffff:198.51.100.9', ['198.51.100.0/24']) && !allowed('198.51.101.9', ['198.51.100.0/24']));

// ban after N failures, 429 (blockedFor) while banned, escalation 15/60/240/1440, level reset
const db = openDb(':memory:');
const alerts = [];
let g = mk(db, { resetHours: 72 }, alerts); // a 24 h ban would otherwise age out of a 24 h level window
const IP = '203.0.113.9';
assert.strictEqual(g.blockedFor(IP), 0);
for (let i = 0; i < 4; i++) g.fail(IP, 'bad_password');
assert.strictEqual(g.blockedFor(IP), 0, 'four failures: not yet');
g.fail(IP, 'bad_password');
assert.strictEqual(g.blockedFor(IP), 15 * 60, 'fifth failure: 15 minutes');
assert.strictEqual(g.blockedFor(IP, { password: false }), 15 * 60, 'device-less PIN step is held back too');
assert.ok(g.refused >= 2, 'refused requests are counted');
assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE event='fail'").get().n, 5, 'refused requests are not logged');
assert.deepStrictEqual(alerts, [['ban', 'threshold']]);
assert.strictEqual(g.blockedFor('203.0.113.10'), 0, 'other addresses are free');
const ban = (expectMin) => {
  clock.t += 1; // ban over
  for (let i = 0; i < 5; i++) g.fail(IP, 'bad_password');
  assert.strictEqual(g.blockedFor(IP), expectMin * 60);
  clock.t += expectMin * MIN;
  assert.strictEqual(g.blockedFor(IP), 0, 'ban expires');
};
clock.t += 15 * MIN; assert.strictEqual(g.blockedFor(IP), 0);
ban(60); ban(240); ban(1440); ban(1440); // the last step repeats
clock.t += 73 * 3600 * 1000; // past resetHours: level back to 0
for (let i = 0; i < 5; i++) g.fail(IP, 'bad_password');
assert.strictEqual(g.blockedFor(IP), 15 * 60, 'level reset after resetHours');
assert.ok(lines.some((l) => /event=ban ip=203\.0\.113\.9 port=9821 reason=threshold until=/.test(l)), 'stdout line for fail2ban');
assert.ok(lines.every((l) => /^\S+ AC-AUTH event=\w+ ip=\S+ port=\d+ reason=\S+/.test(l)));

// window: failures older than windowMin do not add up
const dbW = openDb(':memory:');
const gw = mk(dbW);
for (let i = 0; i < 4; i++) { gw.fail('198.51.100.1', 'bad_pin'); clock.t += 5 * MIN; }
gw.fail('198.51.100.1', 'bad_pin');
assert.strictEqual(gw.blockedFor('198.51.100.1'), 0, 'spread over more than 15 minutes: no ban');

// allowlist: never banned, not counted globally, but the failures are logged
const dbA = openDb(':memory:');
const ga = mk(dbA, { allowlist: ['192.0.2.0/24'], globalMax: 5 });
for (let i = 0; i < 40; i++) ga.fail('192.0.2.7', 'bad_password');
assert.strictEqual(ga.blockedFor('192.0.2.7'), 0);
assert.strictEqual(ga.blockedFor('203.0.113.50'), 0, 'allowlisted failures do not trip the global block');
assert.strictEqual(dbA.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE event='fail'").get().n, 40);
assert.strictEqual(dbA.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE event IN ('ban','global_block')").get().n, 0);

// global block: many addresses, one failure each; blocks the password step only for everybody but the allowlist
const dbG = openDb(':memory:');
const galerts = [];
const gg = mk(dbG, { globalMax: 5, allowlist: ['192.0.2.0/24'] }, galerts);
for (let i = 0; i < 6; i++) gg.fail(`198.51.100.${i + 1}`, 'unknown_user');
assert.ok(gg.blockedFor('203.0.113.200') > 0, 'global block on the password step');
assert.strictEqual(gg.blockedFor('203.0.113.200', { password: false }), 0, 'device cookie steps pass');
assert.strictEqual(gg.blockedFor('192.0.2.1'), 0, 'allowlisted address passes');
assert.deepStrictEqual(galerts, [['global_block', 'global']]);
clock.t += 16 * MIN;
assert.strictEqual(gg.blockedFor('203.0.113.200'), 0, 'block ends');

// bans and the global block survive a restart (reload from auth_log); an unban row cancels
const dbR = openDb(':memory:');
const g1 = mk(dbR, { globalMax: 5 });
for (let i = 0; i < 5; i++) g1.fail('203.0.113.31', 'bad_pin');
for (let i = 0; i < 5; i++) g1.fail('203.0.113.32', 'bad_pin');
for (let i = 0; i < 3; i++) g1.fail('203.0.113.33', 'bad_pin');
const g2 = mk(dbR, { globalMax: 5 });
assert.ok(g2.blockedFor('203.0.113.31') > 0 && g2.blockedFor('203.0.113.32') > 0, 'bans survive');
assert.ok(g2.blockedFor('203.0.113.99') > 0, 'global block survives');
assert.strictEqual(g2.blockedFor('203.0.113.33', { password: false }), 0, 'fail windows are lost (documented)');
g2.unban('203.0.113.31');
g2.unban('*');
const g3 = mk(dbR, { globalMax: 5 });
assert.strictEqual(g3.blockedFor('203.0.113.31'), 0, 'unban survives a restart');
assert.ok(g3.blockedFor('203.0.113.32') > 0);
assert.strictEqual(g3.blockedFor('203.0.113.99'), 0);
clock.t += 30 * MIN;
assert.strictEqual(mk(dbR).blockedFor('203.0.113.32'), 0, 'expired bans are not reloaded');

// log rows: verified identity only, no free text; retention
const dbL = openDb(':memory:');
const gl = mk(dbL);
gl.fail('203.0.113.1', 'unknown_user');
gl.fail('203.0.113.1', 'bad_password', 'user-id-1');
gl.success('203.0.113.1', 'user-id-1');
assert.deepStrictEqual(dbL.prepare('SELECT event, reason, user_id FROM auth_log ORDER BY id').all().map((r) => [r.event, r.reason, r.user_id]),
  [['fail', 'unknown_user', null], ['fail', 'bad_password', 'user-id-1'], ['login', null, 'user-id-1']]);
clock.t += 100 * 86400000;
gl.fail('203.0.113.2', 'malformed');
assert.strictEqual(gl.purge() >= 3, true);
assert.strictEqual(dbL.prepare('SELECT COUNT(*) AS n FROM auth_log').get().n, 1, 'older than logDays purged');
const ins = dbL.prepare("INSERT INTO auth_log (ts,ip,port,event) VALUES (?,'x',1,'fail')");
for (let i = 0; i < MAX_ROWS + 50; i++) ins.run(clock.t);
gl.purge();
assert.strictEqual(dbL.prepare('SELECT COUNT(*) AS n FROM auth_log').get().n, MAX_ROWS, 'row cap');

// notify: the event exists for admins only
const n = new Notify({ db: dbL });
assert.ok(n.optIns({ id: 'a', role: 'admin' }).some((e) => e.key === 'login.attack'));
assert.ok(!n.optIns({ id: 'a', role: 'user' }).some((e) => e.key === 'login.attack'));

// shared internal address (Docker NAT / port forward): never banned, no allowlist bypass, capped log, global brake stays
const { sharedAddress } = require('../lib/core/extGuard');
const SH = '10.88.0.46';
const dbS = openDb(':memory:');
const gs = mk(dbS, { globalMax: 100 });
for (let i = 0; i < 20; i++) gs.fail(SH, i % 2 ? 'bad_password' : 'no_device');
assert.strictEqual(gs.blockedFor(SH), 0); assert.strictEqual(gs.blockedFor(SH, { password: false }), 0);
const gb = mk(openDb(':memory:'), { globalMax: 5 });
for (let i = 0; i < 6; i++) gb.fail(SH, 'bad_password');
assert.ok(gb.blockedFor(SH) > 0, 'password failures still trip the global brake');
assert.strictEqual(gb.blockedFor(SH, { password: false }), 0);
const gd = mk(openDb(':memory:'), { globalMax: 5, allowlist: ['10.88.0.0/16'] }); // DENY: an allowlist cannot exempt a shared address
for (let i = 0; i < 6; i++) gd.fail(SH, 'bad_password');
assert.ok(gd.blockedFor(SH) > 0, 'allowlist does not bypass the global block');
const dbO = openDb(':memory:');
dbO.prepare("INSERT INTO auth_log (ts,ip,port,event,reason,until) VALUES (?,?,9821,'ban','threshold',?)").run(clock.t, SH, clock.t + 60 * MIN);
dbO.prepare("INSERT INTO auth_log (ts,ip,port,event,reason,until) VALUES (?,?,9821,'ban','threshold',?)").run(clock.t, '203.0.113.77', clock.t + 60 * MIN);
const go = mk(dbO);
assert.strictEqual(go.blockedFor(SH), 0, 'old ban row of a shared address is not loaded');
assert.ok(go.blockedFor('203.0.113.77') > 0);
const dbQ = openDb(':memory:');
const gq = mk(dbQ, { globalMax: 1000 });
for (let i = 0; i < 100; i++) gq.fail(SH, 'bad_password');
assert.strictEqual(dbQ.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE event='fail'").get().n, 60);
assert.strictEqual(gq.quiet, 40);
clock.t += MIN;
gq.fail(SH, 'bad_password');
assert.strictEqual(dbQ.prepare("SELECT COUNT(*) AS n FROM auth_log WHERE event='fail'").get().n, 61, 'next minute logs again');
assert.ok(sharedAddress('unknown') && sharedAddress('::ffff:10.88.0.46') && !sharedAddress('127.0.0.1') && !sharedAddress('203.0.113.5'));
const gr = mk(openDb(':memory:'), { maxFails: 5 });
for (let i = 0; i < 5; i++) { gr.fail('203.0.113.8', 'bad_password'); gr.fail('127.0.0.1', 'bad_password'); }
assert.ok(gr.blockedFor('203.0.113.8') > 0 && gr.blockedFor('127.0.0.1') > 0, 'public and loopback stay banable');
const gu = mk(openDb(':memory:'), { globalMax: 1000 });
for (let i = 0; i < 30; i++) gu.fail('unknown', 'bad_password');
assert.strictEqual(gu.blockedFor('unknown', { password: false }), 0, "'unknown' is shared: no ban");

// per-account wait (password step only, RAM, keyed by a hash)
const gn = mk(openDb(':memory:'), { resetHours: 24 });
const seq = (name, ws) => {
  ws.forEach((w, i) => {
    assert.strictEqual(gn.nameWait(name), 0, `${name} free before attempt ${i + 1}`);
    gn.nameFail(name);
    assert.strictEqual(gn.nameWait(name), w, `${name} wait after failure ${i + 1}`);
    clock.t += w * 1000;
  });
};
seq('Anna', [0, 0, 2, 4]);
assert.strictEqual(gn.nameWait(' ANNA '), 0);
gn.nameFail('anna'); // 5th: 8 s; ' ANNA ' and 'anna' are one counter
assert.strictEqual(gn.nameWait(' ANNA '), 8);
assert.strictEqual(gn.nameWaits(), 1);
clock.t += 8000;
seq('Nobody', [0, 0, 2, 4]); // unknown names: same sequence
for (let i = 5; i <= 14; i++) { gn.nameFail('Anna'); const w = gn.nameWait('Anna'); assert.ok(w <= 900); if (i >= 12) assert.strictEqual(w, 900); clock.t += w * 1000; }
gn.nameOk('Anna'); assert.strictEqual(gn.nameWait('Anna'), 0, 'success resets');
gn.nameFail('Anna'); gn.nameFail('Anna'); gn.nameFail('Anna'); assert.strictEqual(gn.nameWait('Anna'), 2, 'counter restarted at 1');
clock.t += 25 * 3600000;
gn.nameFail('Anna'); gn.nameFail('Anna'); assert.strictEqual(gn.nameWait('Anna'), 0, 'after resetHours the count restarts at 1');
for (let i = 0; i < 2001; i++) gn.nameFail(`name${i}`);
assert.ok(gn.names.size <= 2000);
assert.ok(![...gn.names.keys()].some((k) => /anna|name\d|nobody/i.test(k)), 'no key is a plain name');
assert.ok(gn.clearNames() > 0 && gn.nameWaits() === 0);

console.log = realLog;
console.log('ext-guard: ok');
