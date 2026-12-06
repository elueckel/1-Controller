'use strict';

// Admin API for the scheduled reports. The test send goes ONLY to the stored address: the body may carry nothing but {kind}.
const i18n = require('../core/i18n');
const { shell, esc, helpButton, fold, needsSetup, field } = require('./adminShell');
const KINDS = ['daily', 'weekly'];

// The page never carries the stored address: the browser module fills the form through the API.
function mailReportsPage({ mailReports }, lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const s = mailReports.settings();
  const hasHost = Boolean(mailReports.notify.settings().smtp.host);
  const missing = [...(s.to ? [] : [T('mailReports.missing.address')]), ...(hasHost ? [] : [T('mailReports.missing.smtp')])];
  const parts = [...(s.daily ? [T('mailReports.status.daily', { at: s.at })] : []), ...(s.weekly ? [T('mailReports.status.weekly', { day: T(`rules.o.weekday.${s.weekday}`), at: s.at })] : [])];
  let status;
  if (!s.enabled) status = { level: 'info', text: T('mailReports.status.off') };
  else if (missing.length) status = { level: 'warn', text: T('mailReports.status.missing', { what: missing.join(T('mailReports.status.and')) }) };
  else if (!parts.length) status = { level: 'warn', text: T('mailReports.status.none') };
  else status = { level: 'ok', text: T('mailReports.status.on', { what: parts.join(T('mailReports.status.and')) }) };
  const last = mailReports.last();
  const tz = mailReports.calendar.timeZone();
  const lastLine = last.at && last.ok === true ? T('mailReports.lastSent', { at: i18n.fmtDateTime(lang, last.at, tz) })
    : last.at && last.ok === false ? T('mailReports.lastFailed', { at: i18n.fmtDateTime(lang, last.at, tz) }) : '';
  const chk = (id, key) => `<p class="field field-inline"><input type="checkbox" id="${id}"> <label for="${id}">${esc(T(key))}</label></p>`;
  const days = [0, 1, 2, 3, 4, 5, 6].map((d) => `<option value="${d}">${esc(T(`rules.o.weekday.${d}`))}</option>`).join('');
  const adv = `<div class="fgrid">${field(T('mailReports.field.at'), '<input type="time" id="mr-at" required>', T('mailReports.hint.at'))}
${field(T('mailReports.field.weekday'), `<select id="mr-weekday">${days}</select>`)}
${chk('mr-energy', 'mailReports.field.energy')}
${chk('mr-heating', 'mailReports.field.heating')}</div>`;
  return shell({
    title: T('mailReports.title'), lede: T('mailReports.lede'), lang, active: '/mail-reports', status,
    body: `${needsSetup({ ok: hasHost, what: T('mailReports.setup.what'), href: '/channels', lang })}
<section class="card" id="mr-main"><h2>${esc(T('mailReports.heading.main'))}</h2>${hb('page.energy.reports')}
${lastLine ? `<p class="hint" id="mr-last">${esc(lastLine)}</p>` : ''}
<div class="fgrid">${field(T('mailReports.field.to'), '<input type="email" id="mr-to" maxlength="200" autocomplete="off">', T('mailReports.hint.to'))}</div>
<div class="fgrid">${chk('mr-enabled', 'mailReports.field.enabled')}
${chk('mr-daily', 'mailReports.field.daily')}
${chk('mr-weekly', 'mailReports.field.weekly')}</div>
<div class="actions"><button type="button" data-act="save">${esc(T('common.save'))}</button>
<button type="button" data-act="test-daily">${esc(T('mailReports.test.daily'))}</button>
<button type="button" data-act="test-weekly">${esc(T('mailReports.test.weekly'))}</button></div>
<p class="hint">${esc(T('mailReports.hint.test'))}</p>
${fold('shell.advanced', adv, lang)}</section>
<section class="card" id="mr-preview"><h2>${esc(T('mailReports.heading.preview'))}</h2>${hb('mailreports.send')}
<p class="hint">${esc(T('mailReports.hint.preview'))}</p>
<div class="actions"><button type="button" data-act="preview-daily">${esc(T('mailReports.preview.daily'))}</button>
<button type="button" data-act="preview-weekly">${esc(T('mailReports.preview.weekly'))}</button></div>
<pre id="mr-out"></pre></section>
<p id="msg" role="status" aria-live="polite"></p>
<script type="module" src="/static/mail-reports.mjs"></script>`,
  });
}

function createMailReportsRoutes({ mailReports }) {
  const scrub = (msg, secret) => { const m = String(msg || 'failed'); return (secret ? m.split(secret).join('***') : m).slice(0, 500); };
  const parse = (rawBody) => { try { const b = rawBody ? JSON.parse(rawBody) : {}; return b && typeof b === 'object' && !Array.isArray(b) ? b : null; } catch { return null; } };

  return async (req, res, { url, rawBody, json }) => {
    const path = url.split('?')[0];
    if (req.method === 'GET' && path === '/mail-reports') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(mailReportsPage({ mailReports }, i18n.household()));
      return true;
    }
    if (req.method === 'GET' && path === '/api/v1/mail-reports') { json({ settings: mailReports.settings(), status: mailReports.status() }); return true; }
    if (req.method === 'PUT' && path === '/api/v1/mail-reports') {
      try { mailReports.save(parse(rawBody)); } catch (err) { json({ error: err.message, code: 'mailReports.invalid' }, 400); return true; }
      json({ settings: mailReports.settings(), status: mailReports.status() });
      return true;
    }
    if (req.method === 'GET' && path === '/api/v1/mail-reports/preview') {
      const kind = new URL(url, 'http://x').searchParams.get('kind');
      if (!KINDS.includes(kind)) { json({ error: 'kind must be daily or weekly', code: 'mailReports.invalid' }, 400); return true; }
      const { subject, text } = mailReports.build(kind);
      json({ subject, text });
      return true;
    }
    if (req.method === 'POST' && path === '/api/v1/mail-reports/test') {
      const b = parse(rawBody);
      if (!b || Object.keys(b).length !== 1 || !KINDS.includes(b.kind)) { json({ error: 'body must be exactly {kind: daily|weekly}', code: 'mailReports.invalid' }, 400); return true; }
      try {
        await mailReports.send(b.kind, { test: true });
        json({ ok: true });
      } catch (err) {
        if (err.code === 'mailReports.noAddress') json({ error: 'no recipient address saved', code: err.code }, 409);
        else if (err.code === 'smtp.noHost') json({ error: 'no SMTP server set up', code: err.code }, 400);
        else json({ error: scrub(err.message, mailReports.notify.settings().smtp.pass), code: 'smtp.failed' }, 502);
      }
      return true;
    }
    return false;
  };
}

module.exports = { createMailReportsRoutes, mailReportsPage };
