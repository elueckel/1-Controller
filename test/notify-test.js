'use strict';
// Push and email via Notify's copied sendPush/sendEmail, against injected
// transports so nothing touches the network or a mail server.
const assert = require('node:assert');
const { openDb } = require('../lib/core/db');
const { Notify, sendPush, sendEmail } = require('../lib/core/notify');

async function push() {
  const store = new Notify({ db: openDb(':memory:') });
  const config = { push: { serverUrl: 'https://ntfy.sh' } };

  const alice = store.savePushUser({ id: 'u1', name: 'Alice', key: 'hm-alice-abc' });
  const bob = store.savePushUser({ id: 'u2', name: 'Bob', key: 'hm-bob-def' });
  const group = store.savePushGroup({ id: 'g1', name: 'Familie', members: [alice.id, bob.id] });

  // --- single user: exact URL, method, body and Title header ---
  const calls1 = [];
  const result1 = await sendPush({
    store, config, recipientType: 'user', recipientId: alice.id,
    title: 'Titel', body: 'Text', fetchImpl: async (url, opts) => { calls1.push({ url, opts }); return {}; },
  });
  assert.strictEqual(calls1.length, 1);
  assert.strictEqual(calls1[0].url, 'https://ntfy.sh/hm-alice-abc');
  assert.strictEqual(calls1[0].opts.method, 'POST');
  assert.strictEqual(calls1[0].opts.body, 'Text');
  assert.strictEqual(calls1[0].opts.headers.Title, 'Titel');
  assert.strictEqual(result1.sent, 1);
  assert.strictEqual(result1.total, 1);

  // --- a self-hosted server URL is honoured ---
  const calls1b = [];
  await sendPush({
    store, config: { push: { serverUrl: 'https://push.example.com' } },
    recipientType: 'user', recipientId: alice.id, title: 't', body: 'b',
    fetchImpl: async (url) => { calls1b.push(url); return {}; },
  });
  assert.strictEqual(calls1b[0], 'https://push.example.com/hm-alice-abc');

  // --- group: fans out to every member, one request each ---
  const calls2 = [];
  const result2 = await sendPush({
    store, config, recipientType: 'group', recipientId: group.id,
    title: 'Titel', body: 'Text', fetchImpl: async (url) => { calls2.push(url); return {}; },
  });
  assert.strictEqual(calls2.length, 2, 'jedes Gruppenmitglied bekommt eine eigene Anfrage');
  assert.ok(calls2.includes('https://ntfy.sh/hm-alice-abc'));
  assert.ok(calls2.includes('https://ntfy.sh/hm-bob-def'));
  assert.strictEqual(result2.sent, 2);
  assert.strictEqual(result2.total, 2);

  // --- one member's fetch failing does not block delivery to the rest ---
  const calls3 = [];
  const result3 = await sendPush({
    store, config, recipientType: 'group', recipientId: group.id,
    title: 't', body: 'b',
    fetchImpl: async (url) => {
      calls3.push(url);
      if (url.endsWith('hm-alice-abc')) throw new Error('network down');
      return {};
    },
  });
  assert.strictEqual(calls3.length, 2, 'beide Mitglieder werden trotz eines Fehlers versucht');
  assert.strictEqual(result3.sent, 1, 'der erreichbare Empfaenger bekommt seine Nachricht trotzdem');
  assert.strictEqual(result3.failures.length, 1);
  assert.ok(result3.failures[0].includes('Alice'));

  // --- every member failing still surfaces as an error, not a silent no-op ---
  await assert.rejects(
    () => sendPush({
      store, config, recipientType: 'group', recipientId: group.id, title: 't', body: 'b',
      fetchImpl: async () => { throw new Error('network down'); },
    }),
    /Zustellung fehlgeschlagen/,
  );

  // --- deleted/empty recipient degrades gracefully (throws a clear error,
  // never crashes with e.g. a TypeError on a null user) ---
  await assert.rejects(
    () => sendPush({ store, config, recipientType: 'user', recipientId: 'does-not-exist', title: 't', body: 'b' }),
    /No recipient left/,
  );
  await assert.rejects(
    () => sendPush({ store, config, recipientType: 'group', recipientId: 'does-not-exist', title: 't', body: 'b' }),
    /No recipient left/,
  );
  store.deletePushUser(alice.id);
  store.deletePushUser(bob.id);
  await assert.rejects(
    () => sendPush({ store, config, recipientType: 'group', recipientId: group.id, title: 't', body: 'b' }),
    /No recipient left/,
    'eine Gruppe ohne (noch) vorhandene Mitglieder verhaelt sich wie ein geloeschter Empfaenger',
  );

}

async function email() {
  const config = { smtp: { host: 'smtp.example.com', port: 587, secure: false, user: 'u', pass: 'p', from: 'rules@example.com' } };

  // --- successful send calls sendMailImpl with the right to/subject/body ---
  const calls = [];
  const result = await sendEmail({
    config, to: 'ziel@example.com', subject: 'Betreff', body: 'Text',
    sendMailImpl: async (cfg, msg) => { calls.push({ cfg, msg }); return { ok: true, reply: '250 ok' }; },
  });
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].cfg, config.smtp);
  assert.strictEqual(calls[0].msg.to, 'ziel@example.com');
  assert.strictEqual(calls[0].msg.subject, 'Betreff');
  assert.strictEqual(calls[0].msg.text, 'Text');
  assert.strictEqual(calls[0].msg.html, 'Text');
  assert.strictEqual(result.ok, true);

  // --- a send failure propagates as a rejection (runActions() catches it) ---
  await assert.rejects(
    () => sendEmail({
      config, to: 'ziel@example.com', subject: 's', body: 'b',
      sendMailImpl: async () => { throw new Error('Mailserver lehnte ab'); },
    }),
    /Mailserver lehnte ab/,
  );

  // --- missing SMTP host degrades gracefully instead of throwing something
  // opaque (e.g. a TypeError reaching into the real smtp client) ---
  await assert.rejects(
    () => sendEmail({ config: { smtp: { host: '' } }, to: 'ziel@example.com', subject: 's', body: 'b' }),
    /Kein SMTP-Server/,
  );

}

(async () => {
  await push();
  await email();
  const n = new Notify({ db: openDb(':memory:'), fetchImpl: async () => ({}), sendMailImpl: async () => ({ ok: true }) });
  assert.strictEqual(n.settings().push.serverUrl, 'https://ntfy.sh');
  assert.strictEqual(n.settings().smtp.port, 587);
  n.savePushUser({ id: 'u', name: 'U', key: 'k' });
  assert.strictEqual((await n.push({ recipientType: 'user', recipientId: 'u', title: 't', body: 'b' })).sent, 1);
  await assert.rejects(() => n.email({ to: 'a@b.c', subject: 's', body: 'b' }), /Kein SMTP-Server/);
  n.setSettings({ ...n.settings(), smtp: { ...n.settings().smtp, host: 'h' } });
  assert.strictEqual((await n.email({ to: 'a@b.c', subject: 's', body: 'b' })).ok, true);
  // M3/L24: a failing fetch whose message carries the URL and key leaks neither; timeout/redirect options are passed
  {
    const KEY = 'FAKE-NTFY-KEY';
    const st = new Notify({ db: openDb(':memory:') });
    st.savePushUser({ id: 'k1', name: 'Kim', key: KEY });
    const seen = [];
    const cfg = { push: { serverUrl: 'https://user:pw@ntfy.example.test/' } };
    const url = `${cfg.push.serverUrl}/${KEY}`;
    await assert.rejects(() => sendPush({ store: st, config: cfg, recipientType: 'user', recipientId: 'k1', title: 't', body: 'b',
      fetchImpl: async (u, o) => { seen.push(o); throw Object.assign(new TypeError(`fetch failed: ${url} Request cannot be constructed from a URL that includes credentials`), { cause: { code: 'ERR_X' } }); } }),
    (e) => /Zustellung fehlgeschlagen/.test(e.message) && !e.message.includes(KEY) && !e.message.includes('ntfy.example.test/') && !e.message.includes('pw@') && e.message.includes('ntfy.example.test'));
    assert.strictEqual(seen[0].redirect, 'error');
    assert.ok(seen[0].signal instanceof AbortSignal);
    // one ok recipient + one failing: returned failures are scrubbed as well, key is URL-encoded
    st.savePushUser({ id: 'k2', name: 'Lee', key: 'a b/c' });
    const urls = [];
    const r = await sendPush({ store: st, config: { push: { serverUrl: 'https://ntfy.example.test/' } }, recipientType: 'group', recipientId: st.savePushGroup({ id: 'gg', name: 'G', members: ['k1', 'k2'] }).id, title: 't', body: 'b',
      fetchImpl: async (u) => { urls.push(u); if (u.endsWith(KEY)) throw new Error(`boom ${u} ${KEY}`); return {}; } });
    assert.deepStrictEqual(urls, [`https://ntfy.example.test/${KEY}`, 'https://ntfy.example.test/a%20b%2Fc']);
    assert.ok(r.failures.length === 1 && !JSON.stringify(r).includes(KEY) && !JSON.stringify(r).includes('boom'));
    // M5: a resolved 4xx/5xx response is a failed delivery; {} / undefined stay successes
    const cfg2 = { push: { serverUrl: 'https://ntfy.example.test' } };
    await assert.rejects(() => sendPush({ store: st, config: cfg2, recipientType: 'user', recipientId: 'k1', title: 't', body: 'b', fetchImpl: async () => ({ ok: false, status: 403 }) }),
      (e) => /HTTP 403/.test(e.message) && !e.message.includes(KEY) && !e.message.includes('https://ntfy.example.test'));
    const gid2 = st.savePushGroup({ id: 'g2', name: 'G2', members: ['k1', 'k2'] }).id;
    const r2 = await sendPush({ store: st, config: cfg2, recipientType: 'group', recipientId: gid2, title: 't', body: 'b', fetchImpl: async (u) => (u.endsWith(KEY) ? { ok: false, status: 500 } : { ok: true, status: 200 }) });
    assert.strictEqual(r2.sent, 1); assert.strictEqual(r2.failures.length, 1);
    assert.strictEqual((await sendPush({ store: st, config: cfg2, recipientType: 'user', recipientId: 'k1', title: 't', body: 'b', fetchImpl: async () => undefined })).sent, 1);
  }
  // --- message inbox (migration 16) ---
  {
    const { MIGRATIONS } = require('../lib/core/db');
    const db = openDb(':memory:');
    assert.ok(MIGRATIONS.length >= 16 && db.prepare('PRAGMA user_version').get().user_version >= 16);
    const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
    assert.ok(idx.includes('messages_user_ts') && idx.includes('messages_ts'));
    const clock = { t: Date.UTC(2026, 10, 28) };
    const logs = [];
    const bus = new (require('node:events').EventEmitter)();
    const evs = [];
    bus.on('messages.changed', (e) => evs.push(e));
    const sentTo = [];
    const webPush = { count: (u) => (u === 'a1' || u === 'g1' ? 1 : 0), sendToUser: async (u, m) => { sentTo.push([u, m]); return { sent: 1, total: 1, failures: [] }; } };
    const n = new Notify({ db, bus, webPush, now: () => clock.t, log: (m) => logs.push(m) });
    const user = (id, role) => db.prepare('INSERT INTO users (id,name,role,created_at,updated_at) VALUES (?,?,?,1,1)').run(id, id, role);
    ['a1', 'a2', 'b1'].forEach((id) => user(id, 'user')); user('g1', 'guest');
    const pu = (id, name, userId, key = '') => n.savePushUser({ id, name, key, userId });
    pu('p1', 'A1', 'a1'); pu('p2', 'A2', 'a2'); pu('p3', 'Ntfy', null, 'k-ntfy'); pu('p4', 'G', 'g1');
    const grp = n.savePushGroup({ id: 'gx', name: 'X', members: ['p1', 'p2', 'p3', 'p4', 'p1'] });
    const MARK = 'BODYMARK-123';
    const r = await n.push({ recipientType: 'group', recipientId: grp.id, title: 'Titel', body: `${MARK} {{unfilled}}`, tag: 'door.unlocked', url: '/#/climate' }).catch((e) => e);
    // delivery semantics unchanged: A1 web push ok, A2 has no device and no key, ntfy user key fails to fetch (no network in test: ntfy goes through this.fetchImpl)
    assert.ok(r.sent >= 1 || /Zustellung/.test(r.message));
    assert.strictEqual(n.messages('a1').length, 1, 'once for a duplicate group member');
    assert.strictEqual(n.messages('a2').length, 1, 'user without device: stored');
    assert.strictEqual(n.messages('g1').length, 0, 'guest: nothing stored');
    assert.strictEqual(db.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 2, 'ntfy-only user stores nothing');
    const m1 = n.messages('a1')[0];
    assert.deepStrictEqual([m1.kind, m1.link, m1.read, m1.title], ['door.unlocked', 'climate', false, 'Titel']);
    assert.ok(m1.body.includes('?') && !m1.body.includes('{{') && m1.body.includes(MARK));
    assert.ok(!Object.keys(m1).includes('tag'));
    const [, pl] = sentTo.find(([u]) => u === 'a1');
    assert.deepStrictEqual([pl.url, pl.unread], ['/#/inbox', 1], 'tap opens the inbox with the badge count');
    assert.deepStrictEqual(sentTo.filter(([u]) => u === 'g1').map(([, m]) => [m.url, m.unread]), [['/#/climate', undefined]], 'guest delivery unchanged, no inbox url or badge');
    assert.deepStrictEqual(evs.map((e) => Object.keys(e)), [['userId'], ['userId']], 'bus carries only the user id');
    assert.ok(![...logs].join('\n').includes(MARK), 'content never logged');
    // unknown tag -> kind message, unlinkable url -> no link; PIN scrubbed before storing
    db.prepare("INSERT INTO settings (key,value) VALUES ('hm.lockPins','{\"D1\":\"9876\"}')").run();
    await n.push({ recipientType: 'user', recipientId: 'p1', title: 'T 9876', body: 'B 9876', tag: 'rule-xyz', url: 'https://evil.example/' });
    const m2 = n.messages('a1')[0];
    assert.deepStrictEqual([m2.kind, m2.link], ['message', null]);
    assert.ok(!m2.title.includes('9876') && !m2.body.includes('9876'));
    // direct sendToUser (test push) is not stored
    await webPush.sendToUser('a1', { title: 't', body: 'b' });
    assert.strictEqual(n.messages('a1').length, 2);
    // retention: 100 per user, 30 days
    for (let i = 0; i < 105; i += 1) { clock.t += 1000; n.addMessage('b1', { title: `t${i}`, body: 'b' }); }
    assert.strictEqual(n.messages('b1').length, 100);
    assert.strictEqual(n.messages('b1')[0].title, 't104');
    assert.strictEqual(n.messages('b1').at(-1).title, 't5');
    db.prepare("INSERT INTO messages (user_id,ts,title,body) VALUES ('b1',?,'old','b')").run(clock.t - 31 * 86400e3);
    assert.ok(!n.messages('b1').some((x) => x.title === 'old') && n.unread('b1') === 100, '31-day row hidden');
    assert.strictEqual(n.purgeMessages(), 1);
    assert.strictEqual(db.prepare("SELECT COUNT(*) AS c FROM messages WHERE title='old'").get().c, 0);
    // read one / all (reads do not emit), delete: another user's id is refused
    const before = evs.length;
    const first = n.messages('b1')[0];
    assert.strictEqual(n.readMessages('b1', first.id), true);
    assert.strictEqual(n.unread('b1'), 99);
    assert.strictEqual(n.readMessages('a1', first.id), false, 'foreign id');
    n.readMessages('b1');
    assert.strictEqual(n.unread('b1'), 0);
    assert.strictEqual(evs.length, before);
    assert.strictEqual(n.deleteMessages('a1', first.id), false);
    assert.strictEqual(n.messages('b1').length, 100);
    assert.strictEqual(n.deleteMessages('b1', first.id), true);
    assert.strictEqual(n.deleteMessages('b1'), true);
    assert.strictEqual(n.messages('b1').length, 0);
    assert.strictEqual(n.addMessage('g1', { title: 't', body: 'b' }), false);
    assert.strictEqual(n.addMessage('nobody', { title: 't', body: 'b' }), false);
    // a failed insert logs generically, never the content or the error text
    db.exec('DROP TABLE messages');
    const L = logs.length;
    assert.strictEqual(n.addMessage('b1', { title: 't', body: 'LEAKCHECK' }), false);
    assert.ok(logs.slice(L).length === 1 && !logs.slice(L)[0].includes('LEAKCHECK') && !/no such table/.test(logs[L]));
    // a store without addMessage (custom/test stores) still delivers
    const plain = await sendPush({ store: { getPushUser: () => ({ id: 'x', name: 'X', key: 'kk', userId: 'a1' }), getPushGroup: () => null }, config: { push: {} }, recipientType: 'user', recipientId: 'x', title: 't', body: 'b', fetchImpl: async () => ({}) });
    assert.strictEqual(plain.sent, 1);
  }
  { // temporary inbox rows: expires_at is fixed on insert, hidden at the boundary, purged on the timer
    const { MIGRATIONS } = require('../lib/core/db');
    const { setSetting } = require('../lib/core/db');
    const mdb = openDb(':memory:');
    assert.ok(MIGRATIONS.length >= 22 && mdb.prepare('PRAGMA table_info(messages)').all().some((c) => c.name === 'expires_at'), 'migration 22 adds expires_at');
    const ts = Date.UTC(2026, 9, 25, 0, 30); // night of the EU clock change
    const clock = { t: ts };
    const bus = { events: [], emit(...a) { this.events.push(a); } };
    const n = new Notify({ db: mdb, bus, now: () => clock.t });
    mdb.prepare("INSERT INTO users (id,name,role,created_at,updated_at) VALUES ('t1','T','user',1,1),('tg','G','guest',1,1)").run();
    assert.ok(n.addMessage('t1', { title: 'tmp', body: 'b', temporary: true }));
    assert.ok(n.addMessage('t1', { title: 'norm', body: 'b' }));
    const rows = mdb.prepare('SELECT title,expires_at FROM messages ORDER BY id').all();
    assert.strictEqual(rows[0].expires_at - ts, 86400000, 'default 24 h, absolute ms (no DST effect)');
    assert.strictEqual(rows[1].expires_at, null);
    const got = n.messages('t1');
    const tmp = got.find((m) => m.title === 'tmp'); const norm = got.find((m) => m.title === 'norm');
    assert.deepStrictEqual([tmp.temporary, tmp.expiresAt], [true, ts + 86400000]);
    assert.ok(!('temporary' in norm) && !('expiresAt' in norm), 'normal rows keep their shape');
    // a changed setting only affects new rows
    setSetting(mdb, 'webpush', { inboxTempHours: 2 });
    n.addMessage('t1', { title: 'tmp2', body: 'b', temporary: true });
    assert.strictEqual(mdb.prepare("SELECT expires_at FROM messages WHERE title='tmp2'").get().expires_at - ts, 2 * 3600e3);
    assert.strictEqual(mdb.prepare("SELECT expires_at FROM messages WHERE title='tmp'").get().expires_at - ts, 86400000);
    setSetting(mdb, 'webpush', { inboxTempHours: 500 });
    n.addMessage('t1', { title: 'tmp3', body: 'b', temporary: true });
    assert.strictEqual(mdb.prepare("SELECT expires_at FROM messages WHERE title='tmp3'").get().expires_at - ts, 86400000, 'invalid stored value falls back to 24 h');
    // boundary: one ms before it is visible and counted, at it it is gone
    clock.t = ts + 86400000 - 1;
    assert.ok(n.messages('t1').some((m) => m.title === 'tmp') && n.unread('t1') === 3, 'tmp2 (2 h) is already gone');
    clock.t = ts + 86400000;
    assert.ok(!n.messages('t1').some((m) => m.title === 'tmp') && n.unread('t1') === 1 && n.messages('t1').some((m) => m.title === 'norm'));
    assert.strictEqual(n.purgeMessages(), 3, 'purge removes the expired temporary rows only');
    assert.strictEqual(mdb.prepare('SELECT COUNT(*) AS c FROM messages').get().c, 1);
    // opening the inbox only clears the counter
    clock.t = ts;
    n.addMessage('t1', { title: 'tmpA', body: 'b', temporary: true });
    n.readMessages('t1');
    assert.strictEqual(n.unread('t1'), 0);
    assert.ok(n.messages('t1').some((m) => m.title === 'tmpA' && m.temporary && m.read), 'still visible after read');
    const idA = n.messages('t1').find((m) => m.title === 'tmpA').id;
    const ev = bus.events.length;
    assert.ok(n.deleteMessages('t1', idA));
    assert.ok(!n.messages('t1').some((m) => m.title === 'tmpA') && bus.events.length === ev + 1, 'tap = delete + event');
    assert.strictEqual(n.addMessage('tg', { title: 'g', body: 'b', temporary: true }), false, 'guests get nothing');
    // the appliance template creates new rules as temporary, others stay normal
    const { templateRule } = require('../lib/core/notify');
    assert.strictEqual(templateRule('appliance.finished', { entityId: 'e' }).branches[0].actions[0].temporary, true);
    assert.ok(!('temporary' in templateRule('door.unlocked', { entityId: 'e' }).branches[0].actions[0]));
  }
  console.log('notify-test: ok');
})().catch((err) => { console.error(err); process.exit(1); });
