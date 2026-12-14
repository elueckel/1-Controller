'use strict';

// System page and API: backup, download, upload, restore (staged, applied at the next boot). Admin port only.

const fs = require('fs');
const { shell, fold, needsSetup, emptyState, helpButton } = require('./adminShell');
const i18n = require('../core/i18n');
const { esc } = require('./admin');
const { NAME_RE, BackupError } = require('../core/backup');

const NAME = /^\/api\/v1\/system\/backups\/([^/]+)(\/inspect)?$/;

// Server renders the page in the household language; times are HOME time (tz comes from the calendar). Interactions live in /static/system.mjs.
function page(st, list, s, { lang = i18n.household(), tz = 'UTC' } = {}) {
  const T = (k, p) => esc(i18n.t(lang, k, p));
  const mb = (n) => (n == null ? '-' : `${i18n.fmtNumber(lang, n / 1048576, 1)} MB`);
  const when = (ms) => (ms ? esc(i18n.fmtDateTime(lang, ms, tz)) : '-');
  const h = st.history;
  const last = st.lastBackup;
  const next = st.nextRun ? esc(st.nextRun.replace(/^(\d{4})-(\d\d)-(\d\d) /, (m, y, mo, d) => `${i18n.fmtDate(lang, Date.UTC(+y, mo - 1, +d), 'UTC')}, `)) : T('system.off');
  const secretsNeed = needsSetup({ ok: st.hasPassword, what: i18n.t(lang, 'system.needsPassword'), href: '/password', lang });
  const copied = new Set(st.smbCopied || []);
  const where = (b) => T(b.full ? 'system.where.localOnly' : copied.has(b.name) ? 'system.where.both' : 'system.where.local');
  const rows = list.map((b) => `<tr data-name="${esc(b.name)}"><td>${esc(b.name)}</td><td>${T(`system.kind.${b.kind}`)}${b.full ? ` (${T('system.withSecrets')})` : ''}</td><td>${esc(mb(b.bytes))}</td><td>${when(b.createdAt)}</td><td><span class="chip-tag">${where(b)}</span></td>
<td><div class="row-actions"><a href="/api/v1/system/backups/${encodeURIComponent(b.name)}" download>${T('system.download')}</a> <button type="button" data-act="check">${T('system.check')}</button> <button type="button" data-act="restore">${T('system.restore')}</button> <button type="button" class="danger" data-act="delete" aria-label="${T('aria.delete', { name: b.name })}">${T('common.delete')}</button></div></td></tr>`).join('\n');
  const sm = st.smb;
  const sl = sm.last;
  const errText = (code) => { const k = `err.${i18n.t(lang, `err.${code}.what`) === `err.${code}.what` ? 'smb.failed' : code}`; return ['what', 'why', 'next'].map((p) => T(`${k}.${p}`)).join(' '); };
  const smbStatus = sl && sl.ok === false ? `${T('smb.status.failed', { when: i18n.fmtDateTime(lang, sl.at, tz) })} ${errText(sl.code || 'smb.failed')}`
    : sl && sl.ok ? T('smb.status.ok', { when: i18n.fmtDateTime(lang, sl.at, tz) })
      : T(sm.enabled ? 'smb.status.none' : sm.host ? 'smb.status.off' : 'smb.status.notSet');
  const sd = st.shutdown;
  // 'running' can only be seen while the process is stopping; start() turns a leftover into 'aborted'
  const sdState = !sd ? 'none' : sd.state === 'skipped' ? `skipped.${sd.reason}` : sd.state === 'running' ? 'aborted' : sd.state;
  const shutdownStatus = `${T(`smb.shutdown.${sdState}`, sd ? { when: i18n.fmtDateTime(lang, sd.at, tz), s: i18n.fmtNumber(lang, (sd.durationMs || 0) / 1000, 1) } : {})}${sd && sd.state === 'failed' ? ` ${errText(sd.code || 'smb.failed')}` : ''}`;
  const target = sm.host && !sm.enabled ? T('system.target.off')
    : sm.enabled ? T('system.target.both', { where: `${sm.host}/${sm.share}${sm.remoteDir ? `/${sm.remoteDir}` : ''}` }) : T('system.target.local');
  const nowBtn = `<button type="button" id="backup" class="primary">${T('system.now.title')}</button>`;
  const lastOnShare = last && last.ok && sl && sl.ok && sl.name === last.name;
  const lastLine = last ? `${when(last.at)} ${last.ok ? esc(last.name) : T('system.failed', { error: last.error })}${last.note ? ` (${esc(last.note)})` : ''}${last.ok ? ` · ${T(lastOnShare ? 'system.where.both' : 'system.where.local')}` : ''}` : T('system.never');
  const hb = (id) => helpButton(id, i18n.t(lang, 'shell.help'));
  return shell({ title: i18n.t(lang, 'nav.system.backups'), active: '/system', lang, lede: i18n.t(lang, 'system.lede'), body: `
<p id="msg" role="status" aria-live="polite"></p>
<p class="hint"><a href="/setup">${T('system.setupHint')}</a></p>
${st.staged ? `<section class="card" role="alert"><p><strong>${T('system.staged.title')}</strong> ${hb('page.system.backups')} ${T('system.staged.body', { name: st.staged.name })}</p>
<div class="actions plain"><button type="button" id="cancel-restore">${T('system.cancelRestore')}</button>${st.canRestart ? ` <button type="button" id="restart">${T('system.restartNow')}</button>` : ''}</div></section>` : ''}
${st.needsReentry.length ? `<section class="card" role="alert"><p><strong>${T('system.reentry.title')}</strong> ${hb('page.system.backups')}</p>
<ul>${st.needsReentry.map((f) => `<li>${esc(f.path)} (${esc(f.count)})</li>`).join('')}</ul>
<div class="actions plain"><button type="button" id="dismiss">${T('system.dismiss')}</button></div></section>` : ''}
<section class="card" data-help="page.system.backups"><h2>${T('system.status.title')}</h2>
<ul>
<li>${T('system.last')}: ${lastLine}</li>
<li>${T('system.target.label')}: ${target}</li>
<li>${T('system.next')}: ${next}</li>
<li>${T('system.stored')}: ${esc(st.backups.count)} (${esc(mb(st.backups.bytes))})</li>
</ul>
${fold('common.advanced', `<ul>
<li>${T('system.db.config', { state: i18n.t(lang, st.dbOk ? 'system.db.ok' : 'system.db.bad'), size: mb(st.config.bytes), wal: mb(st.config.walBytes) })}</li>
<li>${T('system.db.history', { state: h.state, size: mb(h.bytes), wal: mb(h.walBytes), series: h.series })}${h.lastError ? `, ${T('system.db.lastError', { error: h.lastError })}` : ''}</li>
<li>${T('system.disk', { count: st.backups.count, size: mb(st.backups.bytes), free: mb(st.freeBytes) })}</li>
</ul>
<div class="fgrid"><div class="field"><label for="upload">${T('system.upload.label')}</label><input type="file" id="upload" accept=".gz,.tar.gz"></div>
<div class="actions plain"><button type="button" id="upload-go" class="primary">${T('system.upload.button')}</button></div></div>`, lang)}</section>
<section class="card" data-help="page.system.backups"><h2>${T('system.now.title')}</h2>
${secretsNeed}
<div class="fgrid">
<label class="field field-inline"><input type="checkbox" id="b-history" checked> ${T('system.now.history')}</label>
<label class="field field-inline"><input type="checkbox" id="b-secrets"${st.hasPassword ? '' : ' disabled'}> ${T('system.now.secrets')}</label>
</div>
<p class="hint">${T('system.now.hint')}</p>
<div class="actions">${nowBtn}</div></section>
<section class="card" data-help="page.system.backups"><h2>${T('system.list.title')}</h2>
<p class="hint"><strong>${T('system.list.hint')}</strong></p>
<div class="fgrid"><label class="field field-inline"><input type="checkbox" id="r-history"> ${T('system.restoreHistory')}</label></div>
${list.length ? `<table><thead><tr><th>${T('system.col.name')}</th><th>${T('system.col.kind')}</th><th>${T('system.col.size')}</th><th>${T('system.col.created')}</th><th>${T('system.col.where')}</th><th></th></tr></thead><tbody>
${rows}
</tbody></table>` : emptyState({ what: i18n.t(lang, 'system.empty') }).replace(/<\/div>$/, `${nowBtn.replace('id="backup"', 'id="backup-empty"')}</div>`)}</section>
<section class="card" id="ac-smb"><h2>${T('smb.title')}</h2>${hb('backup.smb')}
<p id="ac-smb-status" class="hint" role="status">${smbStatus}</p>
<p id="ac-smb-shutdown" class="hint">${shutdownStatus}</p>
<form id="ac-smb-form">
<div class="fgrid">
<label class="field field-inline span-all"><input type="checkbox" name="enabled"${sm.enabled ? ' checked' : ''}> ${T('smb.enabled')}</label>
<div class="field"><label for="ac-smb-host">${T('smb.host')}</label><input type="text" id="ac-smb-host" name="host" value="${esc(sm.host)}" autocomplete="off"></div>
<div class="field"><label for="ac-smb-share">${T('smb.share')}</label><input type="text" id="ac-smb-share" name="share" value="${esc(sm.share)}" autocomplete="off"></div>
<div class="field"><label for="ac-smb-user">${T('smb.username')}</label><input type="text" id="ac-smb-user" name="username" value="${esc(sm.username)}" autocomplete="off"></div>
<div class="field"><label for="ac-smb-pass">${T('smb.password')}</label><input type="password" id="ac-smb-pass" name="password" autocomplete="new-password"${sm.hasPassword ? ` placeholder="${T('smb.passwordSaved')}"` : ''}><span class="hint">${T('smb.passwordHint')}</span></div>
<div class="field"><label for="ac-smb-domain">${T('smb.domain')}</label><input type="text" id="ac-smb-domain" name="domain" value="${esc(sm.domain)}" autocomplete="off"></div>
<div class="field"><label for="ac-smb-dir">${T('smb.remoteDir')}</label><input type="text" id="ac-smb-dir" name="remoteDir" value="${esc(sm.remoteDir)}" autocomplete="off"></div>
</div>
<div class="fgrid"><label class="field field-inline span-all"><input type="checkbox" name="onShutdown"${sm.onShutdown ? ' checked' : ''}> ${T('smb.onShutdown')}</label></div>
<p class="hint">${T('smb.hint')}</p>
<p class="hint">${T('smb.onShutdown.hint')}</p>
<p class="hint">${T('smb.redactedHint')}</p>
<p class="hint">${T('smb.restoreHowto')} <a href="#upload">${T('system.upload.label')}</a></p>
<div class="actions"><button type="submit" id="ac-smb-save" class="primary">${T('common.save')}</button> <button type="button" id="ac-smb-test">${T('smb.saveTest')}</button></div>
<p id="ac-smb-result" class="hint" role="status"></p></form></section>
<section class="card"><h2>${T('system.sched.title')}</h2>${hb('backup.schedule')}
<form id="sched">
<div class="fgrid">
<div class="field"><label for="sched-at">${T('system.sched.at')}</label><input type="time" id="sched-at" name="at" value="${esc(s.at)}" required></div>
<div class="field"><label for="sched-days">${T('system.sched.retention')}</label><input type="number" id="sched-days" name="retentionDays" min="1" max="365" value="${esc(s.retentionDays)}"></div>
<label class="field field-inline"><input type="checkbox" name="enabled"${s.enabled ? ' checked' : ''}> ${T('system.sched.enabled')}</label>
<label class="field field-inline"><input type="checkbox" name="includeHistory"${s.includeHistory ? ' checked' : ''}> ${T('system.now.history')}</label>
<label class="field field-inline"><input type="checkbox" name="includeSecrets"${s.includeSecrets ? ' checked' : ''}${st.hasPassword ? '' : ' disabled'}> ${T('system.sched.secrets')}</label>
</div>
${secretsNeed}
<div class="actions"><button type="submit" class="primary">${T('system.sched.save')}</button></div></form></section>
<script type="module" src="/static/system.mjs"></script>` });
}

function createSystemRoutes({ backups, auth, maxUploadMb = Number(process.env.BACKUP_MAX_UPLOAD_MB) || 600 }) {
  const maxBytes = maxUploadMb * 1024 * 1024;
  const jsonOf = (rawBody) => { try { const b = rawBody ? JSON.parse(rawBody) : {}; return b && typeof b === 'object' ? b : {}; } catch { throw new BackupError('invalid JSON', 400, 'backup.invalid'); } };

  async function uploadRoute(req, res, url) {
    if (req.method !== 'POST' || url !== '/api/v1/system/backups/upload') return false;
    const send = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json', ...(status === 413 || status === 415 || status === 401 ? { Connection: 'close' } : {}) }); res.end(JSON.stringify(obj)); };
    if (!auth.allowed(req)) { send(401, { error: 'login required' }); return true; }
    if (!/^application\/octet-stream\b/i.test(req.headers['content-type'] || '')) { send(415, { error: 'Content-Type must be application/octet-stream' }); return true; }
    if (Number(req.headers['content-length']) > maxBytes) { send(413, { error: `upload larger than ${maxUploadMb} MB`, code: 'backup.tooLarge' }); return true; }
    try { send(200, await backups.ingest(req, maxBytes)); } catch (err) {
      send(err.status || 500, { error: err.status ? err.message : 'upload failed', ...(err.code ? { code: err.code } : {}) });
    }
    return true;
  }

  async function routes(req, res, { url, rawBody, json }) {
    try {
      if (req.method === 'GET' && url === '/system') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(page(backups.status(), backups.list(), backups.settings(), { lang: i18n.household(), tz: backups.calendar.timeZone() }));
        return true;
      }
      if (req.method === 'GET' && url === '/api/v1/system/status') { json(backups.status()); return true; }
      if (req.method === 'GET' && url === '/api/v1/system/backups') { json(backups.list()); return true; }
      if (req.method === 'POST' && url === '/api/v1/system/backups') {
        const b = jsonOf(rawBody);
        json(await backups.create({ kind: 'manual', includeHistory: b.includeHistory === true, includeSecrets: b.includeSecrets === true }));
        return true;
      }
      const m = NAME.exec(url);
      if (m) {
        let name = '';
        try { name = decodeURIComponent(m[1]); } catch { /* 404 below */ }
        const file = NAME_RE.test(name) ? backups.file(name) : null;
        if (!file) { json({ error: 'not found', code: 'backup.notFound' }, 404); return true; }
        if (m[2]) {
          if (req.method !== 'POST') return false;
          json(await backups.inspect(name));
          return true;
        }
        if (req.method === 'GET') {
          if (NAME_RE.exec(name)[2] && !auth.isOn()) { json({ error: 'a backup with secrets can only be downloaded while the admin password is on', code: 'backup.secrets' }, 403); return true; }
          res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': fs.statSync(file).size, 'Content-Disposition': `attachment; filename="${name}"` });
          fs.createReadStream(file).pipe(res);
          return true;
        }
        if (req.method === 'DELETE') { backups.remove(name); json({ deleted: true }); return true; }
        return false;
      }
      if (req.method === 'POST' && url === '/api/v1/system/restore') {
        const b = jsonOf(rawBody);
        if (typeof b.name !== 'string') throw new BackupError('name is required', 400, 'backup.invalid');
        await backups.stageRestore(b.name, { restoreHistory: b.restoreHistory === true });
        json(backups.status());
        return true;
      }
      if (req.method === 'DELETE' && url === '/api/v1/system/restore') { backups.cancelStaged(); json(backups.status()); return true; }
      if (req.method === 'POST' && url === '/api/v1/system/restart') {
        if (!backups.canRestart()) { json({ error: 'not found' }, 404); return true; }
        json({ restarting: true });
        setTimeout(() => backups.restartToApply(), 200);
        return true;
      }
      if (req.method === 'POST' && url === '/api/v1/system/needs-reentry/dismiss') { backups.dismissReentry(); json({ dismissed: true }); return true; }
      if (url === '/api/v1/settings/backup/smb') { // no body logging: it carries the share password
        if (req.method === 'GET') { json(backups.smbView()); return true; }
        if (req.method === 'PUT') { json(backups.setSmb(jsonOf(rawBody))); return true; }
      }
      if (req.method === 'POST' && url === '/api/v1/system/smb/test') { json(await backups.testSmb(jsonOf(rawBody))); return true; }
      if (url === '/api/v1/settings/backup') {
        if (req.method === 'GET') { json(backups.settings()); return true; }
        if (req.method === 'PUT') {
          const b = jsonOf(rawBody);
          if (b.includeSecrets === true && !auth.isOn()) throw new BackupError('secrets need the admin password to be switched on', 403, 'backup.secrets');
          json(backups.setSettings(b));
          return true;
        }
      }
    } catch (err) {
      if (err instanceof BackupError) { json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status); return true; }
      throw err;
    }
    return false;
  }

  return { routes, uploadRoute };
}

module.exports = { createSystemRoutes };
