'use strict';

// Admin page /channels (ntfy recipients, groups, SMTP) and the admin-triggered test sends.
// Settings, recipients and groups themselves go through coreApi.js (/api/v1/settings/notify, push-users, push-groups).
// Secrets (SMTP password, ntfy keys) never appear in a response or in the page: the page only learns hasPass / hasKey.
const { smtp: smtpLib } = require('homematic-tools');
const i18n = require('../core/i18n');
const { shell, esc, helpButton, field } = require('./adminShell');

const ADDRESS = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/; // one plain address; no whitespace also rules out CR/LF header injection

function channelsPage({ notify }, lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const s = notify.settings();
  const ntfyOk = notify.listPushUsers().some((u) => u.key);
  const smtpOk = Boolean(s.smtp.host);
  const status = { level: ntfyOk && smtpOk ? 'ok' : 'warn', text: T(ntfyOk && smtpOk ? 'channels.status.ok' : !ntfyOk && !smtpOk ? 'channels.status.none' : ntfyOk ? 'channels.status.smtpOff' : 'channels.status.ntfyOff') };
  const opt = (id, label, p) => `<option value="${esc(id)}" data-host="${esc(p.host)}" data-port="${esc(p.port)}" data-secure="${p.secure}">${esc(label)}</option>`;
  const providers = Object.entries(smtpLib.PROVIDERS).map(([id, p]) => opt(id, id === 'custom' ? T('channels.smtp.provider.custom') : p.label, p)).join('');
  return shell({
    title: T('channels.title'), lede: T('channels.lede'), lang, active: '/channels', status,
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="ntfy"><h2>${esc(T('channels.ntfy.heading'))}</h2>${hb('channels.ntfy')}
<p class="hint">${esc(T('channels.ntfy.intro'))}</p>
<div class="fgrid">${field(T('channels.ntfy.server'), '<input type="url" id="n-url" maxlength="200" placeholder="https://ntfy.sh">', T('channels.ntfy.serverHint'))}</div>
<div class="actions"><button type="button" class="primary" data-act="save-url">${esc(T('common.save'))}</button></div>
<h3>${esc(T('channels.recipients'))}</h3>
<div id="recipients-root"></div>
<div id="recipient-editor" hidden><div class="fgrid">${field(T('channels.recipient.name'), '<input type="text" id="r-name" maxlength="80">')}
${field(T('channels.recipient.key'), `<input type="password" id="r-key" maxlength="200" autocomplete="off">`, T('channels.recipient.keyHint'))}</div>
<div class="actions"><button type="button" class="primary" data-act="save-recipient">${esc(T('common.save'))}</button><button type="button" data-act="cancel-recipient">${esc(T('common.cancel'))}</button></div></div></section>
<section class="card" id="groups"><h2>${esc(T('channels.groups.heading'))}</h2>${hb('channels.ntfy')}
<p class="hint">${esc(T('channels.groups.intro'))}</p>
<div id="groups-root"></div>
<div id="group-editor" hidden><div class="fgrid">${field(T('channels.group.name'), '<input type="text" id="g-name" maxlength="80">')}
<fieldset class="field span-all"><legend>${esc(T('channels.group.members'))}</legend><div id="g-members"></div></fieldset></div>
<div class="actions"><button type="button" class="primary" data-act="save-group">${esc(T('common.save'))}</button><button type="button" data-act="cancel-group">${esc(T('common.cancel'))}</button></div></div></section>
<section class="card" id="smtp"><h2>${esc(T('channels.smtp.heading'))}</h2>${hb('channels.smtp')}
<p class="hint">${esc(T('channels.smtp.intro'))}</p>
<div class="fgrid">${field(T('channels.smtp.provider'), `<select id="s-provider">${providers}</select>`)}
<p class="hint span-all" id="s-provider-hint"></p>
${field(T('channels.smtp.host'), '<input type="text" id="s-host" maxlength="200" autocomplete="off">')}
${field(T('channels.smtp.port'), '<input type="number" id="s-port" min="1" max="65535" step="1">')}
<span class="field field-inline"><input type="checkbox" id="s-secure"> <label for="s-secure">${esc(T('channels.smtp.secure'))}</label></span>
${field(T('channels.smtp.user'), '<input type="text" id="s-user" maxlength="200" autocomplete="off">')}
${field(T('channels.smtp.pass'), '<input type="password" id="s-pass" autocomplete="new-password">', T('channels.smtp.passHint'))}
${field(T('channels.smtp.from'), '<input type="text" id="s-from" maxlength="200" autocomplete="off">', T('channels.smtp.fromHint'))}</div>
<p id="s-reenter" class="ac-needs" hidden></p>
<div class="actions"><button type="button" class="primary" data-act="save-smtp">${esc(T('common.save'))}</button><button type="button" data-act="test-conn">${esc(T('channels.smtp.testConn'))}</button></div>
<div class="fgrid">${field(T('channels.smtp.to'), '<input type="email" id="s-to" maxlength="200" autocomplete="off">', T('channels.smtp.toHint'))}</div>
<div class="actions"><button type="button" data-act="test-mail">${esc(T('channels.smtp.testMail'))}</button></div></section>
<script type="module" src="/static/channels.mjs"></script>`,
  });
}

function createChannelsRoutes({ notify, smtpTest = (cfg) => smtpLib.testConnection(cfg), now = Date.now }) {
  const scrub = (msg, secret) => { const m = String(msg || 'failed'); return (secret ? m.split(secret).join('***') : m).slice(0, 500); };
  const fail = (json, err, secret) => json({ error: scrub(err && err.message, secret), code: 'smtp.failed' }, 502);

  return async (req, res, { url, rawBody, json }) => {
    if (req.method === 'GET' && url === '/channels') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(channelsPage({ notify }, i18n.household()));
      return true;
    }
    if (req.method === 'GET' && url === '/api/v1/notify/smtp-providers') {
      json(Object.entries(smtpLib.PROVIDERS).map(([id, p]) => ({ id, label: p.label, host: p.host, port: p.port, secure: p.secure })));
      return true;
    }
    const lang = i18n.household();
    if (req.method === 'POST' && url === '/api/v1/notify/smtp/test') {
      let b;
      try { b = rawBody ? JSON.parse(rawBody) : {}; } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || typeof b !== 'object' || Array.isArray(b)) { json({ error: 'body must be an object' }, 400); return true; }
      const cfg = notify.settings().smtp;
      if (!cfg.host) { json({ error: 'no SMTP server set up', code: 'smtp.noHost' }, 400); return true; }
      if (b.to === undefined || b.to === null || b.to === '') {
        try { await smtpTest(cfg); json({ ok: true }); } catch (err) { fail(json, err, cfg.pass); }
        return true;
      }
      if (typeof b.to !== 'string' || b.to.length > 200 || !ADDRESS.test(b.to)) { json({ error: 'to must be one e-mail address', code: 'smtp.address' }, 400); return true; }
      try {
        await notify.email({ to: b.to, subject: i18n.t(lang, 'channels.testMail.subject'), body: i18n.t(lang, 'channels.testMail.body', { at: new Date(now()).toISOString() }) });
        json({ ok: true });
      } catch (err) { fail(json, err, cfg.pass); }
      return true;
    }
    const m = req.method === 'POST' && /^\/api\/v1\/push-users\/([^/]+)\/test$/.exec(url);
    if (m) {
      const u = notify.getPushUser(decodeURIComponent(m[1]));
      if (!u) { json({ error: 'not found' }, 404); return true; }
      const hasDevice = Boolean(u.userId && notify.webPush && notify.webPush.count(u.userId));
      if (!u.key && !hasDevice) { json({ error: 'recipient has neither an ntfy key nor a registered device' }, 409); return true; }
      try {
        const r = await notify.push({ recipientType: 'user', recipientId: u.id, title: i18n.t(lang, 'channels.testPush.title'), body: i18n.t(lang, 'channels.testPush.body'), tag: 'channels-test' });
        json({ sent: r.sent, total: r.total });
      } catch { json({ error: 'delivery failed' }, 502); } // the failure list names recipients and server errors: not returned
      return true;
    }
    return false;
  };
}

module.exports = { createChannelsRoutes, channelsPage, ADDRESS };
