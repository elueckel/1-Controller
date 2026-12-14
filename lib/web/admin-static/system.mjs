// System page: backup, restore, upload and schedule. The page is server-rendered; this module only wires the buttons.
// createElement/textContent only; texts come from the catalogue.
import { loadLang, explain } from './ui.mjs';

const { t } = await loadLang();
const $ = (sel) => document.querySelector(sel);
const say = (text) => { $('#msg').textContent = text; };
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return null; }
  return { ok: r.ok, data: await r.json().catch(() => ({})) };
}
// success: reload (or show text), failure: what happened, why, what to do next
const done = (r, text) => { if (!r) return; if (r.ok) { if (text) say(text); else location.reload(); } else say(explain(r.data)); };

async function backupNow() {
  say(t('system.backingUp'));
  done(await api('POST', '/api/v1/system/backups', { includeHistory: $('#b-history').checked, includeSecrets: $('#b-secrets').checked }));
}
for (const id of ['#backup', '#backup-empty']) { const b = $(id); if (b) b.addEventListener('click', backupNow); }

// the upload field sits in the folded "advanced" box: open it and keep it clear of the sticky top bar
const toUpload = $('a[href="#upload"]');
if (toUpload) toUpload.addEventListener('click', (e) => {
  e.preventDefault();
  const field = $('#upload');
  const box = field.closest('details');
  if (box) box.open = true;
  field.scrollIntoView({ block: 'center' });
  field.focus();
});

$('#upload-go').addEventListener('click', async () => {
  const f = $('#upload').files[0];
  if (!f) { say(t('system.upload.choose')); return; }
  say(t('system.uploading'));
  const r = await fetch('/api/v1/system/backups/upload', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: f });
  if (r.status === 401) { location.reload(); return; }
  const d = await r.json().catch(() => ({}));
  if (r.ok) location.reload(); else say(explain(d));
});

document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const name = b.closest('tr').dataset.name;
  const u = '/api/v1/system/backups/' + encodeURIComponent(name);
  if (b.dataset.act === 'delete') { if (confirm(t('system.deleteConfirm'))) done(await api('DELETE', u)); }
  if (b.dataset.act === 'check') {
    const r = await api('POST', u + '/inspect');
    if (r && r.ok) say(t('system.checkOk', { counts: Object.entries(r.data.counts).map(([k, v]) => v + ' ' + t('system.count.' + k)).join(', ') }));
    else if (r) say(t('system.checkBad') + ' ' + explain(r.data));
  }
  if (b.dataset.act === 'restore' && confirm(t('system.restoreConfirm'))) {
    done(await api('POST', '/api/v1/system/restore', { name, restoreHistory: $('#r-history').checked }));
  }
});

const on = (s, fn) => { const e = $(s); if (e) e.addEventListener('click', fn); };
on('#cancel-restore', async () => done(await api('DELETE', '/api/v1/system/restore')));
on('#restart', async () => { say(t('system.restarting')); await api('POST', '/api/v1/system/restart'); setTimeout(() => location.reload(), 8000); });
on('#dismiss', async () => done(await api('POST', '/api/v1/system/needs-reentry/dismiss')));

$('#sched').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const f = ev.target;
  done(await api('PUT', '/api/v1/settings/backup', { enabled: f.enabled.checked, at: f.at.value, retentionDays: Number(f.retentionDays.value), includeHistory: f.includeHistory.checked, includeSecrets: f.includeSecrets.checked }), t('system.sched.saved'));
});

// Network drive copy. The password is never filled in by the page (placeholder only), only sent when typed, and cleared after every save.
const smb = $('#ac-smb-form');
const result = (text) => { $('#ac-smb-result').textContent = text; };
async function saveSmb() {
  const f = smb;
  const body = { enabled: f.enabled.checked, onShutdown: f.onShutdown.checked, host: f.host.value, share: f.share.value, username: f.username.value, domain: f.domain.value, remoteDir: f.remoteDir.value };
  if (f.password.value) body.password = f.password.value;
  const r = await api('PUT', '/api/v1/settings/backup/smb', body);
  f.password.value = '';
  if (!r) return false;
  if (!r.ok) { result(explain(r.data)); return false; }
  if (r.data.hasPassword) f.password.placeholder = t('smb.passwordSaved');
  result(t('smb.saved'));
  return true;
}
smb.addEventListener('submit', async (ev) => { ev.preventDefault(); result(''); await saveSmb(); });
$('#ac-smb-test').addEventListener('click', async () => {
  result('');
  if (!(await saveSmb())) return;
  result(t('smb.testing'));
  const r = await api('POST', '/api/v1/system/smb/test', {});
  if (!r) return;
  if (r.ok && r.data.ok) result(t('smb.testOk', { n: r.data.fileCount }));
  else result(explain(r.data));
});
