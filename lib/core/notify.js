'use strict';

const { smtp } = require('homematic-tools');
const { randomUUID } = require('crypto');
const { getSetting, setSetting } = require('./db');
const { WebPushError, clean, inboxTempHours } = require('./webpush');
const i18n = require('./i18n');

// Events a user can opt in to. Every event owns the push group `event:<key>`, created lazily.
const EVENTS = [
  { key: 'door.unlocked', label: 'Door unlocked', roles: ['admin', 'user'], template: 'lock' },
  { key: 'window.openHeating', label: 'Window open while heating', roles: ['admin', 'user'], template: 'window' },
  { key: 'appliance.finished', label: 'Appliance finished', roles: ['admin', 'user'], template: 'appliance' },
  { key: 'weather.warning', label: 'Weather warning', roles: ['admin', 'user'], template: 'weather' },
  { key: 'climate.problem', label: 'Climate problem', roles: ['admin', 'user'] },
  { key: 'backup.failed', label: 'Backup failed', roles: ['admin'] },
  { key: 'battery.low', label: 'Battery low', roles: ['admin'] },
  { key: 'hcu.offline', label: 'Home controller offline', roles: ['admin'] },
  { key: 'tls.problem', label: 'HTTPS certificate problem', roles: ['admin'] },
  { key: 'dyndns.problem', label: 'Dynamic DNS update failing', roles: ['admin'] },
  { key: 'tunnel.problem', label: 'Cloudflare tunnel failing', roles: ['admin'] },
  { key: 'presence.problem', label: 'Fritzbox (presence) unreachable', roles: ['admin'] },
  { key: 'login.attack', label: 'Sign-in attack from outside', roles: ['admin'] },
  { key: 'ai.insights', label: 'AI weekly insights ready', roles: ['admin'] },
];
const ALERT_COOLDOWN_MS = 30 * 60e3;
const MSG_KEEP = 100; // inbox rows per user, cut on insert
// ponytail: fixed retention (hidden at read, deleted on the 6 h timer); a setting only if the household asks
const MSG_DAYS = 30;

const DEFAULTS = {
  push: { serverUrl: 'https://ntfy.sh' },
  smtp: { provider: 'custom', host: '', port: 587, secure: false, user: '', pass: '', from: '' },
};

// title/body may be strings or functions of the recipient's language, so one alert reads right for every recipient.
const text = (v, lang) => (typeof v === 'function' ? v(lang) : v);
// ntfy decodes RFC 2047 headers; a raw umlaut-free ASCII title stays as is
const hdr = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
// Catalogue-backed message for an event: notify.<key>.title and notify.<key>.<bodyKey>. Texts never carry ids, PINs or tokens.
const eventMsg = (key, params = {}, bodyKey = 'body') => ({
  title: (l) => i18n.t(l, `notify.${key}.title`, params),
  body: (l) => i18n.t(l, `notify.${key}.${bodyKey}`, params),
});

// A group is an array of push_users ids; a deleted member resolves to nothing.
function resolveRecipients(store, recipientType, recipientId) {
  if (recipientType === 'group') {
    const group = store.getPushGroup(recipientId);
    if (!group) return [];
    return group.members.map((id) => store.getPushUser(id)).filter(Boolean);
  }
  const user = store.getPushUser(recipientId);
  return user ? [user] : [];
}

// Delivery error text for logs: class/code and host only. err.message of a fetch failure can carry the full URL
// (topic key, userinfo), which would end up in rule_log, events, CSV and backups (audit M3).
function ntfyError(err, serverUrl, key) {
  let host = '?';
  try { host = new URL(serverUrl).host; } catch { /* malformed url: no host to show */ }
  const code = (err && (err.code || (err.cause && err.cause.code))) || '';
  let t = `ntfy ${(err && err.name) || 'Error'}${code ? ` ${code}` : ''} (${host})`;
  for (const secret of [serverUrl, key]) if (secret) t = t.split(String(secret)).join('***');
  return t.slice(0, 200);
}

// One fetch per recipient, wrapped individually - one bad key must not stop the rest.
async function sendPush({ store, config, recipientType, recipientId, title: titleIn, body: bodyIn, fetchImpl = fetch, webPush = null, tag, url, temporary = false, skipGuests = false }) {
  let recipients = resolveRecipients(store, recipientType, recipientId);
  // linked guests never get weather alerts; unlinked ntfy users (no userId) stay
  if (skipGuests) recipients = recipients.filter((u) => !(u.userId && typeof store.roleOf === 'function' && store.roleOf(u.userId) === 'guest'));
  if (!recipients.length) throw new Error('No recipient left');

  const serverUrl = (config.push && config.push.serverUrl) || 'https://ntfy.sh';
  const failures = [];
  const stored = new Set(); // one inbox row per app user and call, even for duplicate group members
  let sent = 0;
  for (const user of recipients) {
    const lang = typeof store.langOfPushUser === 'function' ? store.langOfPushUser(user) : i18n.household();
    const title = text(titleIn, lang);
    const body = text(bodyIn, lang);
    // inbox copy (duck-typed: custom stores without addMessage keep working); the tap then opens the inbox with the badge count
    let pushUrl = url;
    let unread;
    if (user.userId && !stored.has(user.userId) && typeof store.addMessage === 'function') {
      stored.add(user.userId);
      const m = /^\/#\/(\w+)$/.exec(String(url || ''));
      if (store.addMessage(user.userId, { kind: EVENTS.some((e) => e.key === tag) ? tag : 'message', title, body, link: m ? m[1] : null, temporary })) {
        pushUrl = '/#/inbox';
        unread = store.unread(user.userId);
      }
    }
    // a linked app user with devices gets Web Push; ntfy only when that fails and a key exists
    if (webPush && user.userId && webPush.count(user.userId)) {
      const r = await webPush.sendToUser(user.userId, { title, body, tag, url: pushUrl, unread });
      if (r.sent) { sent += 1; continue; }
      failures.push(`${user.name}: web push ${r.failures.join(', ')}`);
      if (!user.key) continue;
    }
    if (!user.key) { failures.push(`${user.name}: key missing`); continue; }
    try {
      // timeout + no redirects: a hostile or typo'd server must not hang the rule or bounce the key elsewhere
      const r = await fetchImpl(`${serverUrl.replace(/\/+$/, '')}/${encodeURIComponent(user.key)}`, { method: 'POST', body, headers: { Title: hdr(title) }, redirect: 'error', signal: AbortSignal.timeout(10000) });
      if (r && r.ok === false) { failures.push(`${user.name}: ${ntfyError({ name: 'HTTP', code: String(r.status) }, serverUrl, user.key)}`); continue; } // 4xx/5xx is not delivered
      sent += 1;
    } catch (err) {
      failures.push(`${user.name}: ${ntfyError(err, serverUrl, user.key)}`);
    }
  }
  if (!sent) throw new Error(`Zustellung fehlgeschlagen: ${failures.join('; ')}`);
  return { sent, total: recipients.length, failures };
}

async function sendEmail({ config, to, subject, body, text: plain, sendMailImpl = smtp.sendMail }) {
  const cfg = (config && config.smtp) || {};
  if (!cfg.host) throw new Error('Kein SMTP-Server eingerichtet (System → E-Mail).');
  return sendMailImpl(cfg, { to, subject, html: body, text: plain ?? body });
}

class Notify {
  constructor({ db, bus = null, fetchImpl = fetch, sendMailImpl = smtp.sendMail, webPush = null, log = () => {}, now = Date.now }) {
    Object.assign(this, { db, bus, fetchImpl, sendMailImpl, webPush, log, now });
    this.cooldown = new Map();
  }

  settings() {
    const s = getSetting(this.db, 'notify', {});
    return { push: { ...DEFAULTS.push, ...s.push }, smtp: { ...DEFAULTS.smtp, ...s.smtp } };
  }

  setSettings(s) {
    setSetting(this.db, 'notify', s);
    return this.settings();
  }

  push({ recipientType, recipientId, title, body, tag, url, temporary = false, skipGuests = false }) {
    // ponytail: defensive scrub; payloads never reference lock PINs by construction
    const pins = Object.values(getSetting(this.db, 'hm.lockPins', {})).filter((v) => typeof v === 'string' && v.length >= 4);
    const scrub1 = (t) => pins.reduce((acc, pin) => String(acc).split(pin).join('\u2022\u2022\u2022\u2022'), t);
    const scrub = (v) => (typeof v === 'function' ? (l) => scrub1(v(l)) : scrub1(v));
    return sendPush({ store: this, config: this.settings(), recipientType, recipientId, title: scrub(title), body: scrub(body), fetchImpl: this.fetchImpl, webPush: this.webPush, tag, url, temporary: temporary === true, skipGuests: skipGuests === true });
  }

  // Built-in alert to the opted-in members of an event group. Never rejects; one per key per 30 minutes (in memory).
  async alert(key, { title, body, url, cooldownKey }) {
    const ck = cooldownKey || key;
    try {
      const now = this.now();
      if (now - (this.cooldown.get(ck) || -Infinity) < ALERT_COOLDOWN_MS) return;
      if (!this.getPushGroup(`event:${key}`)) return;
      this.cooldown.set(ck, now);
      await this.push({ recipientType: 'group', recipientId: `event:${key}`, title, body, url, tag: key, skipGuests: true });
    } catch (err) {
      if (!/No recipient left/.test(err.message)) this.log(`alert ${key} failed: ${err.message}`, 'warn');
    }
  }

  roleOf(userId) {
    const u = this.db.prepare('SELECT role FROM users WHERE id=?').get(userId);
    return u ? u.role : null;
  }

  // --- message inbox ----------------------------------------------------------------
  // Private per user: never logged, bus event carries only the user id. Guests and unknown users get nothing.
  addMessage(userId, { kind = 'message', title, body, link = null, temporary = false }) {
    try {
      const u = this.db.prepare('SELECT role FROM users WHERE id=?').get(userId);
      if (!u || u.role === 'guest') return false;
      const unfilled = (s) => String(s == null ? '' : s).replace(/\{\{[^}]*\}\}/g, '?');
      const ts = this.now();
      const exp = temporary === true ? ts + inboxTempHours(this.db) * 3600e3 : null;
      this.db.prepare('INSERT INTO messages (user_id,ts,kind,title,body,link,expires_at) VALUES (?,?,?,?,?,?,?)')
        .run(userId, ts, kind, clean(unfilled(title), 120), clean(unfilled(body), 1000), link, exp);
      this.db.prepare('DELETE FROM messages WHERE user_id=? AND id NOT IN (SELECT id FROM messages WHERE user_id=? ORDER BY id DESC LIMIT ?)').run(userId, userId, MSG_KEEP);
      if (this.bus) this.bus.emit('messages.changed', { userId });
      return true;
    } catch {
      this.log('inbox message could not be stored', 'warn'); // no content, no error text
      return false;
    }
  }

  _cutoff() { return this.now() - MSG_DAYS * 86400e3; }

  messages(userId) {
    return this.db.prepare('SELECT id,ts,kind,title,body,link,read_at,expires_at FROM messages WHERE user_id=? AND ts>=? AND (expires_at IS NULL OR expires_at>?) ORDER BY ts DESC, id DESC LIMIT ?').all(userId, this._cutoff(), this.now(), MSG_KEEP)
      .map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, title: r.title, body: r.body, link: r.link, read: r.read_at != null, ...(r.expires_at != null ? { temporary: true, expiresAt: r.expires_at } : {}) }));
  }

  unread(userId) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE user_id=? AND ts>=? AND read_at IS NULL AND (expires_at IS NULL OR expires_at>?)').get(userId, this._cutoff(), this.now()).n;
  }

  // one id or (id omitted) all; returns whether a row of this user matched. Reading does not emit.
  readMessages(userId, id) {
    const q = id == null ? this.db.prepare('UPDATE messages SET read_at=? WHERE user_id=? AND read_at IS NULL').run(this.now(), userId)
      : this.db.prepare('UPDATE messages SET read_at=COALESCE(read_at,?) WHERE user_id=? AND id=?').run(this.now(), userId, id);
    return Number(q.changes) > 0;
  }

  deleteMessages(userId, id) {
    const q = id == null ? this.db.prepare('DELETE FROM messages WHERE user_id=?').run(userId)
      : this.db.prepare('DELETE FROM messages WHERE user_id=? AND id=?').run(userId, id);
    const ok = Number(q.changes) > 0;
    if (ok && this.bus) this.bus.emit('messages.changed', { userId });
    return ok;
  }

  purgeMessages() { return Number(this.db.prepare('DELETE FROM messages WHERE ts<? OR (expires_at IS NOT NULL AND expires_at<=?)').run(this._cutoff(), this.now()).changes); }

  // a push user linked to an app user reads that user's language, anyone else the household's
  langOfAppUser(userId) {
    const r = userId ? this.db.prepare('SELECT lang FROM users WHERE id=?').get(userId) : null;
    return i18n.langFor(r);
  }

  langOfPushUser(u) { return this.langOfAppUser(u && u.userId); }

  // --- app users as recipients ------------------------------------------------------
  ensureAppPushUser(user) {
    const row = this.db.prepare('SELECT id FROM push_users WHERE user_id=?').get(user.id);
    if (row) return row.id;
    const id = randomUUID();
    this.db.prepare("INSERT INTO push_users (id,name,key,user_id) VALUES (?,?,'',?)").run(id, user.name, user.id);
    return id;
  }

  eventGroup(key) {
    const e = EVENTS.find((x) => x.key === key);
    this.db.prepare("INSERT OR IGNORE INTO push_groups (id,name,members) VALUES (?,?,'[]')").run(`event:${key}`, `Notify: ${e.label}`);
    return `event:${key}`;
  }

  optIns(user) {
    const row = this.db.prepare('SELECT id FROM push_users WHERE user_id=?').get(user.id);
    // a leftover membership the role no longer allows is listed too, so it can be switched off
    return EVENTS.map((e) => {
      const g = this.getPushGroup(`event:${e.key}`);
      return { key: e.key, label: e.label, on: Boolean(row && g && g.members.includes(row.id)) };
    }).filter((x, i) => x.on || EVENTS[i].roles.includes(user.role));
  }

  setOptIn(user, key, on) {
    const e = EVENTS.find((x) => x.key === key);
    if (!e) throw new WebPushError('unknown event', 400);
    if (!e.roles.includes(user.role) && (on || !this.optIns(user).some((x) => x.key === key))) throw new WebPushError('not allowed', 403); // off stays possible
    const pu = this.ensureAppPushUser(user);
    const g = this.getPushGroup(this.eventGroup(key));
    const members = g.members.filter((m) => m !== pu);
    if (on) members.push(pu);
    this.savePushGroup({ id: g.id, name: g.name, members });
    return this.optIns(user);
  }

  email({ to, subject, body, text }) {
    return sendEmail({ config: this.settings(), to, subject, body, text, sendMailImpl: this.sendMailImpl });
  }

  // --- push users / groups ----------------------------------------------------
  listPushUsers() {
    return this.db.prepare('SELECT * FROM push_users ORDER BY name').all()
      .map((r) => ({ id: r.id, name: r.name, key: r.key, userId: r.user_id || null }));
  }

  getPushUser(id) { return this.listPushUsers().find((u) => u.id === id) || null; }

  savePushUser(u) {
    const exists = this.db.prepare('SELECT 1 FROM push_users WHERE id=?').get(u.id);
    let link; // undefined keeps the current link, null or '' unlinks
    if (u.userId !== undefined) {
      link = u.userId || null;
      if (link && !this.db.prepare('SELECT 1 FROM users WHERE id=?').get(link)) throw new Error('unknown app user');
    }
    if (!u.key && !exists && !link) throw new Error('key is required');
    try {
      // blank key on update keeps the stored one (the API never returns it)
      if (exists) {
        this.db.prepare('UPDATE push_users SET name=?, key=COALESCE(NULLIF(?, \'\'), key) WHERE id=?').run(u.name, u.key || '', u.id);
        if (link !== undefined) this.db.prepare('UPDATE push_users SET user_id=? WHERE id=?').run(link, u.id);
      } else this.db.prepare('INSERT INTO push_users (id,name,key,user_id) VALUES (?,?,?,?)').run(u.id, u.name, u.key || '', link || null);
    } catch (err) {
      if (/UNIQUE/.test(err.message)) throw new Error('app user is already linked');
      throw err;
    }
    return this.getPushUser(u.id);
  }

  clearPushKeys() { this.db.prepare("UPDATE push_users SET key=''").run(); }

  deletePushUser(id) { this.db.prepare('DELETE FROM push_users WHERE id=?').run(id); }

  listPushGroups() {
    return this.db.prepare('SELECT * FROM push_groups ORDER BY name').all()
      .map((r) => ({ id: r.id, name: r.name, members: JSON.parse(r.members) || [] }));
  }

  getPushGroup(id) { return this.listPushGroups().find((g) => g.id === id) || null; }

  savePushGroup(group) {
    const body = JSON.stringify(group.members || []);
    const exists = this.db.prepare('SELECT 1 FROM push_groups WHERE id=?').get(group.id);
    if (exists) this.db.prepare('UPDATE push_groups SET name=?, members=? WHERE id=?').run(group.name, body, group.id);
    else this.db.prepare('INSERT INTO push_groups (id,name,members) VALUES (?,?,?)').run(group.id, group.name, body);
    return this.getPushGroup(group.id);
  }

  deletePushGroup(id) { this.db.prepare('DELETE FROM push_groups WHERE id=?').run(id); }
}

// Disabled-by-default rule JSON for an event; the admin reviews and enables it on the Rules page.
function templateRule(key, { entityId, setpointEntityId, name = null }, lang = i18n.household()) {
  const e = EVENTS.find((x) => x.key === key);
  const T = (k, p) => i18n.t(lang, k, p);
  const label = i18n.t(lang, `event.${key}`);
  const nm = name || T('notify.tpl.device');
  const base = { enabled: false, category: T('notify.tpl.category') };
  const action = (body) => ({ type: 'push', recipientType: 'group', recipientId: `event:${key}`, label, title: label, body, // an appliance is done once: a temporary inbox row, not history
    ...(key === 'appliance.finished' ? { temporary: true } : {}) });
  const mk = (rule, body, { conditions = [], ...extra } = {}) => ({ ...base, ...rule, ...extra, branches: [{ conditions, actions: [action(body)] }] });
  if (!e) throw new WebPushError('no template for this event', 400);
  if (key === 'door.unlocked') return mk({ name: T('notify.tpl.door.name', { name: nm }), triggers: [{ type: 'event', entityId, op: '=', to: 'UNLOCKED' }] }, T('notify.tpl.door.body', { name: nm }), { cooldownSeconds: 60 });
  if (key === 'window.openHeating') {
    return mk({ name: T('notify.tpl.window.name', { name: nm }), triggers: [{ type: 'event', entityId, op: '!=', to: 'CLOSED', dwellS: 600 }] },
      T('notify.tpl.window.body', { name: nm }),
      { cooldownSeconds: 1800, conditions: [{ kind: 'device', entityId: setpointEntityId, op: '>', value: '17' }] });
  }
  if (key === 'appliance.finished') return mk({ name: T('notify.tpl.appliance.name', { name: nm }), triggers: [{ type: 'event', entityId, op: '=', to: 'finished' }] }, T('notify.tpl.appliance.body', { name: nm }), { cooldownSeconds: 300 });
  // the alarm entity of one weather warning (warning.heat/frost/storm/stale) turning true; Climate keeps it true while the warning lasts
  if (key === 'weather.warning') return mk({ name: T('notify.tpl.weather.name', { name: nm }), triggers: [{ type: 'event', entityId, op: '=', to: 'true' }] }, T('notify.tpl.weather.body', { name: nm }), { cooldownSeconds: 1800 });
  throw new WebPushError('no template for this event', 400);
}

module.exports = { Notify, sendPush, sendEmail, resolveRecipients, EVENTS, templateRule, eventMsg };
