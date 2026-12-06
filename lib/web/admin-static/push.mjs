// /push: people and their devices, event list with rule templates, settings. textContent only; texts from the catalogue.
// API: GET /api/v1/webpush, PUT /api/v1/settings/webpush, POST /api/v1/webpush/test, POST /api/v1/webpush/templates/<event>.
// The API never returns the VAPID private key or device endpoints. Rules created here are always saved disabled.
import { el, loadLang, explain, api, say, field, emptyState } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const I = await loadLang();
const { t, fmtDateTime } = I;
let tz = 'UTC';
await fetch('/api/v1/status').then((r) => r.json()).then((s) => { if (s && s.timeZone) tz = s.timeZone; }).catch(() => {});
const when = (ms) => (ms ? fmtDateTime(ms, tz) : t('push.never'));
// event label from the catalogue; the English label from the server is the fallback for a key without an entry
const eventLabel = (e) => { const k = `event.${e.key}`; const v = t(k); return v === k ? e.label : v; };

function paintSettings(v) {
  $('#p-min').value = v.hcuOfflineMin;
  $('#p-temp-h').value = v.inboxTempHours;
  $('#p-subject').value = v.subject;
  $('#p-hosts').value = v.hosts.join('\n');
  $('#p-key').textContent = v.publicKey;
}

function paintPeople(v) {
  const root = $('#people-root');
  if (!v.users.length) { root.replaceChildren(emptyState(t('push.people.none'), { label: t('push.people.manage'), href: '/people' })); return; }
  const rows = v.users.map((u) => {
    const test = el('button', { type: 'button', disabled: !u.devices, 'aria-label': t('aria.test', { name: u.name }) }, t('push.test'));
    test.addEventListener('click', async () => {
      const r = await api('POST', '/api/v1/webpush/test', { userId: u.id });
      if (!r) return;
      say(r.ok ? t('push.test.done', { sent: r.data.sent, total: r.data.total })
        : r.status === 409 ? t('err.push.noDevice') : r.status === 404 ? t('err.push.unknownUser') : explain(r.data));
    });
    return el('tr', {}, el('td', {}, u.name), el('td', {}, String(u.devices)), el('td', {}, when(u.lastOk)), el('td', {}, String(u.errors)), el('td', {}, String(u.messages || 0)), el('td', {}, el('div', { class: 'row-actions' }, test)));
  });
  root.replaceChildren(el('table', {}, el('thead', {}, el('tr', {}, ...['name', 'devices', 'lastOk', 'errors', 'messages'].map((k) => el('th', {}, t(`push.col.${k}`))), el('th'))), el('tbody', {}, rows)), el('p', { class: 'hint' }, t('push.inbox.hint')));
}

function paintEvents(v) {
  const pick = (cands, label) => el('select', { 'aria-label': label }, cands.map((c) => el('option', { value: c.id }, c.room ? `${c.name} (${c.room})` : c.name)));
  const rows = v.events.map((e) => {
    const cell = el('td', {});
    if (e.template) {
      const main = pick(v.candidates[e.template], t(`push.pick.${e.template}`));
      const sp = e.template === 'window' ? pick(v.candidates.setpoint, t('push.form.heating')) : null;
      const none = !main.options.length || (sp && !sp.options.length);
      const go = el('button', { type: 'button', disabled: none }, t('push.tpl.create'));
      go.addEventListener('click', async () => {
        const r = await api('POST', `/api/v1/webpush/templates/${encodeURIComponent(e.key)}`, { entityId: main.value, ...(sp ? { setpointEntityId: sp.value } : {}) });
        if (!r) return;
        if (r.ok) say(t('push.tpl.done'), ' ', el('a', { href: '/rules' }, t('push.tpl.open')));
        else say(r.status === 400 && r.data.error === 'pick a matching device' ? t('err.push.pickDevice') : explain(r.data));
      });
      cell.append(el('p', { class: 'hint' }, none ? t('push.tpl.noDevice') : t(`push.tpl.${e.template}`)), main, sp ? field(t('push.form.heating'), sp) : null, ' ', go);
    }
    return el('tr', {}, el('td', {}, eventLabel(e)), el('td', {}, e.roles.map((r) => t(`push.role.${r}`)).join(', ')), el('td', {}, String(e.members)), cell);
  });
  $('#events-root').replaceChildren(el('table', {}, el('thead', {}, el('tr', {}, ...['event', 'roles', 'optedIn', 'template'].map((k) => el('th', {}, t(`push.col.${k}`))))), el('tbody', {}, rows)));
}

$('#p-save').addEventListener('click', async () => {
  const r = await api('PUT', '/api/v1/settings/webpush', { subject: $('#p-subject').value.trim(), hosts: $('#p-hosts').value.split(/[\s,]+/).filter(Boolean), hcuOfflineMin: Number($('#p-min').value), inboxTempHours: Number($('#p-temp-h').value) });
  if (r) say(r.ok ? t('push.saved') : explain(r.data));
});

const r = await api('GET', '/api/v1/webpush');
if (r && r.ok) { paintSettings(r.data); paintPeople(r.data); paintEvents(r.data); } else if (r) say(t('push.loadFailed'));
