// /channels: ntfy server and recipients, recipient groups, SMTP. textContent only; texts from the catalogue.
// API: /api/v1/settings/notify, /api/v1/push-users, /api/v1/push-groups, /api/v1/users, /api/v1/notify/smtp/test.
// Secrets (SMTP password, ntfy keys) are never returned by the API: only hasPass / hasKey. A blank field keeps the stored value.
import { el, icon, loadLang, explain, api, say as sayMsg, emptyState } from './ui.mjs';

const $ = (s) => document.querySelector(s);

const I = await loadLang();
const { t, tn } = I;
let cfg = null;
let recipients = [];
let groups = [];
let appUsers = [];
let editRecipient = null; // {id|null}
let editGroup = null; // {id|null, members}

// one status line (#msg after the page header) for all three cards; the section letter is kept so call sites read as before
const say = (_which, ...kids) => sayMsg(...kids);
const links = (rows) => rows.filter((u) => typeof u.href === 'string' && u.href.startsWith('/')).map((u) => el('a', { href: u.href }, u.name)).flatMap((a, i) => (i ? [', ', a] : [a]));
const isEvent = (g) => g.id.startsWith('event:');
const groupName = (g) => { if (!isEvent(g)) return g.name; const k = `channels.event.${g.id.slice(6)}`; const v = t(k); return v === k ? g.name : v; };

async function load() {
  const [c, r, g, u] = await Promise.all([api('GET', '/api/v1/settings/notify'), api('GET', '/api/v1/push-users'), api('GET', '/api/v1/push-groups'), api('GET', '/api/v1/users')]);
  if (!c.ok || !r.ok || !g.ok) { say('n', t('channels.loadFailed')); return false; }
  cfg = c.data;
  recipients = r.data;
  groups = g.data;
  appUsers = u.ok ? u.data : [];
  return true;
}

// --- ntfy -------------------------------------------------------------------------
function paintNtfy() {
  $('#n-url').value = cfg.push.serverUrl;
  const root = $('#recipients-root');
  if (!recipients.length) {
    root.replaceChildren(emptyState(t('channels.recipients.none'), { label: t('channels.recipients.example'), onClick: () => openRecipient(null) }));
    return;
  }
  const rows = recipients.map((u) => {
    const app = u.userId && appUsers.find((a) => a.id === u.userId);
    return el('tr', { 'data-id': u.id },
      el('td', {}, u.name),
      el('td', {}, u.hasKey ? el('span', { class: 'rd-tag' }, t('channels.recipient.keySaved')) : el('span', { class: 'hint' }, t('channels.recipient.noKey'))),
      el('td', {}, u.userId ? t('channels.recipient.linked', { name: app ? app.name : t('channels.recipient.unknownUser') }) : ''),
      el('td', {}, el('div', { class: 'row-actions' },
        el('button', { type: 'button', 'data-act': 'test-recipient', 'aria-label': t('aria.test', { name: u.name }) }, t('channels.recipient.test')),
        el('button', { type: 'button', 'data-act': 'edit-recipient', 'aria-label': t('aria.edit', { name: u.name }) }, t('channels.edit')),
        el('button', { type: 'button', class: 'danger', 'data-act': 'delete-recipient', 'aria-label': t('aria.delete', { name: u.name }) }, icon('trash', 16), ' ', t('common.delete')))));
  });
  root.replaceChildren(
    el('table', {}, el('thead', {}, el('tr', {}, ...['colName', 'colKey', 'colLinked'].map((k) => el('th', {}, t(`channels.recipient.${k}`))), el('th'))), el('tbody', {}, rows)),
    el('div', { class: 'actions' }, el('button', { type: 'button', class: 'primary', 'data-act': 'new-recipient' }, icon('plus', 16), ' ', t('channels.recipient.new'))));
}

function openRecipient(u) {
  editRecipient = { id: u ? u.id : null };
  $('#r-name').value = u ? u.name : '';
  $('#r-key').value = '';
  $('#r-key').placeholder = u && u.hasKey ? t('channels.stored') : '';
  $('#recipient-editor').hidden = false;
  $('#r-name').focus();
}

async function saveRecipient() {
  const body = { name: $('#r-name').value.trim() };
  const key = $('#r-key').value.trim();
  if (key) body.key = key;
  const r = await (editRecipient.id ? api('PUT', `/api/v1/push-users/${encodeURIComponent(editRecipient.id)}`, body) : api('POST', '/api/v1/push-users', body));
  if (!r.ok) { say('n', explain(r.data)); return; }
  $('#recipient-editor').hidden = true;
  editRecipient = null;
  await refresh();
  say('n', t('channels.saved'));
}

async function saveUrl() {
  const serverUrl = $('#n-url').value.trim();
  const body = { push: { serverUrl } };
  if (serverUrl !== cfg.push.serverUrl && recipients.some((u) => u.hasKey)) {
    if (!confirm(t('channels.ntfy.clearConfirm'))) return;
    body.push.clearKeys = true;
  }
  const r = await api('PUT', '/api/v1/settings/notify', body);
  if (!r.ok) { say('n', explain(r.data)); return; }
  await refresh();
  say('n', t(body.push.clearKeys ? 'channels.ntfy.urlSavedCleared' : 'channels.saved'));
}

async function testRecipient(id) {
  say('n', t('channels.testing'));
  const r = await api('POST', `/api/v1/push-users/${encodeURIComponent(id)}/test`, {});
  say('n', r.ok ? t('channels.recipient.testResult', { sent: r.data.sent, total: r.data.total }) : t(r.status === 409 ? 'channels.recipient.testNoWay' : 'channels.recipient.testFailed'));
}

async function removeRecipient(id) {
  if (!confirm(t('channels.recipient.deleteConfirm'))) return;
  const r = await api('DELETE', `/api/v1/push-users/${encodeURIComponent(id)}`);
  if (r.ok) { await refresh(); say('n', t('channels.deleted')); return; }
  say('n', explain(r.data), ' ', r.data.usedBy ? [t('channels.usedBy'), ' ', links(r.data.usedBy)] : '');
}

// --- groups -----------------------------------------------------------------------
function paintGroups() {
  const root = $('#groups-root');
  if (!groups.length) {
    root.replaceChildren(emptyState(t('channels.groups.none'), { label: t('channels.groups.example'), onClick: () => openGroup(null) }));
    return;
  }
  const names = (g) => g.members.map((m) => (recipients.find((u) => u.id === m) || {}).name).filter(Boolean).join(', ');
  const rows = groups.map((g) => el('tr', { 'data-id': g.id },
    el('td', {}, groupName(g)), el('td', {}, names(g) || tn('channels.group.members.count', g.members.length)),
    el('td', {}, el('div', { class: 'row-actions' }, isEvent(g) ? el('span', { class: 'hint' }, t('channels.group.auto')) : [
      el('button', { type: 'button', 'data-act': 'edit-group', 'aria-label': t('aria.edit', { name: groupName(g) }) }, t('channels.edit')),
      el('button', { type: 'button', class: 'danger', 'data-act': 'delete-group', 'aria-label': t('aria.delete', { name: groupName(g) }) }, icon('trash', 16), ' ', t('common.delete'))]))));
  root.replaceChildren(
    el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, t('channels.group.name')), el('th', {}, t('channels.group.members')), el('th'))), el('tbody', {}, rows)),
    el('div', { class: 'actions' }, el('button', { type: 'button', class: 'primary', 'data-act': 'new-group' }, icon('plus', 16), ' ', t('channels.group.new'))));
}

function openGroup(g) {
  editGroup = { id: g ? g.id : null };
  $('#g-name').value = g ? g.name : '';
  const boxes = recipients.map((u, i) => el('span', { class: 'field field-inline' }, el('input', { type: 'checkbox', id: `g-m-${i}`, 'data-id': u.id, checked: Boolean(g && g.members.includes(u.id)) }), ' ', el('label', { for: `g-m-${i}` }, u.name)));
  $('#g-members').replaceChildren(...(boxes.length ? boxes : [el('p', { class: 'empty' }, t('channels.group.noRecipients'))]));
  $('#group-editor').hidden = false;
  $('#g-name').focus();
}

async function saveGroup() {
  const body = { name: $('#g-name').value.trim(), members: [...document.querySelectorAll('#g-members input:checked')].map((i) => i.dataset.id) };
  const r = await (editGroup.id ? api('PUT', `/api/v1/push-groups/${encodeURIComponent(editGroup.id)}`, body) : api('POST', '/api/v1/push-groups', body));
  if (!r.ok) { say('g', explain(r.data)); return; }
  $('#group-editor').hidden = true;
  editGroup = null;
  await refresh();
  say('g', t('channels.saved'));
}

async function removeGroup(id) {
  if (!confirm(t('channels.group.deleteConfirm'))) return;
  const r = await api('DELETE', `/api/v1/push-groups/${encodeURIComponent(id)}`);
  if (r.ok) { await refresh(); say('g', t('channels.deleted')); return; }
  say('g', explain(r.data), ' ', r.data.usedBy ? [t('channels.usedBy'), ' ', links(r.data.usedBy)] : '');
}

// --- SMTP -------------------------------------------------------------------------
const hostChanged = () => cfg.smtp.hasPass && ($('#s-host').value.trim() !== cfg.smtp.host || Number($('#s-port').value) !== cfg.smtp.port);

function paintSmtp() {
  const s = cfg.smtp;
  $('#s-provider').value = [...$('#s-provider').options].some((o) => o.value === s.provider) ? s.provider : 'custom';
  $('#s-host').value = s.host;
  $('#s-port').value = s.port;
  $('#s-secure').checked = s.secure;
  $('#s-user').value = s.user;
  $('#s-from').value = s.from;
  $('#s-pass').value = '';
  $('#s-pass').placeholder = s.hasPass ? t('channels.stored') : '';
  showHint();
  showReenter();
}
const showHint = () => { $('#s-provider-hint').textContent = t(`channels.smtp.hint.${$('#s-provider').value}`); };
function showReenter() {
  const need = hostChanged() && !$('#s-pass').value;
  const p = $('#s-reenter');
  p.hidden = !need;
  p.replaceChildren(need ? [icon('info'), ' ', t('channels.smtp.reenter')] : '');
}

async function saveSmtp() {
  if (hostChanged() && !$('#s-pass').value) { showReenter(); $('#s-pass').focus(); return; }
  const smtp = { provider: $('#s-provider').value, host: $('#s-host').value.trim(), port: Number($('#s-port').value), secure: $('#s-secure').checked, user: $('#s-user').value.trim(), from: $('#s-from').value.trim() };
  if ($('#s-pass').value) smtp.pass = $('#s-pass').value;
  const r = await api('PUT', '/api/v1/settings/notify', { smtp });
  if (!r.ok) { say('s', explain(r.data)); return; }
  await refresh();
  say('s', t('channels.saved'));
}

async function testSmtp(withMail) {
  const to = $('#s-to').value.trim();
  if (withMail && !to) { say('s', t('channels.smtp.needTo')); return; }
  say('s', t('channels.testing'));
  const r = await api('POST', '/api/v1/notify/smtp/test', withMail ? { to } : {});
  if (r.ok) { say('s', t(withMail ? 'channels.smtp.mailSent' : 'channels.smtp.connOk')); return; }
  say('s', explain(r.data), r.data.code === 'smtp.failed' && r.data.error ? [' ', r.data.error] : '');
}

function paintStatus() {
  const ntfy = recipients.some((u) => u.hasKey);
  const smtp = Boolean(cfg.smtp.host);
  const st = document.querySelector('.ac-status span');
  if (st) st.textContent = t(ntfy && smtp ? 'channels.status.ok' : !ntfy && !smtp ? 'channels.status.none' : ntfy ? 'channels.status.smtpOff' : 'channels.status.ntfyOff');
}

async function refresh() {
  if (await load()) { paintNtfy(); paintGroups(); paintSmtp(); paintStatus(); }
}

document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const row = b.closest('tr[data-id]');
  const id = row && row.dataset.id;
  const act = b.dataset.act;
  if (act === 'save-url') saveUrl();
  else if (act === 'new-recipient') openRecipient(null);
  else if (act === 'edit-recipient') openRecipient(recipients.find((u) => u.id === id));
  else if (act === 'save-recipient') saveRecipient();
  else if (act === 'cancel-recipient') $('#recipient-editor').hidden = true;
  else if (act === 'test-recipient') testRecipient(id);
  else if (act === 'delete-recipient') removeRecipient(id);
  else if (act === 'new-group') openGroup(null);
  else if (act === 'edit-group') openGroup(groups.find((g) => g.id === id));
  else if (act === 'save-group') saveGroup();
  else if (act === 'cancel-group') $('#group-editor').hidden = true;
  else if (act === 'delete-group') removeGroup(id);
  else if (act === 'save-smtp') saveSmtp();
  else if (act === 'test-conn') testSmtp(false);
  else if (act === 'test-mail') testSmtp(true);
});
$('#s-provider').addEventListener('change', () => {
  const o = $('#s-provider').selectedOptions[0];
  if ($('#s-provider').value !== 'custom') { $('#s-host').value = o.dataset.host; $('#s-port').value = o.dataset.port; $('#s-secure').checked = o.dataset.secure === 'true'; }
  showHint();
  showReenter();
});
for (const id of ['#s-host', '#s-port', '#s-pass']) $(id).addEventListener('input', showReenter);
await refresh();
