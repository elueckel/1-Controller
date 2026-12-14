// /presence: Fritzbox connection and who is home. textContent only; texts from the catalogue.
// API: GET/PUT /api/v1/presence/settings, POST /api/v1/presence/test, GET /api/v1/presence/status. The password never comes back.
import { el, loadLang, api, say, emptyState } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const I = await loadLang();
const { t, fmtDateTime } = I;
let tz = 'UTC';
await api('GET', '/api/v1/status').then((r) => { if (r.data.timeZone) tz = r.data.timeZone; }).catch(() => {});

const errText = (code) => { const k = `presence.error.${code}`; return t(k) === k ? t('presence.error.presence.unreachable') : t(k); };

function paintSettings(s) {
  $('#pr-enabled').checked = s.enabled;
  $('#pr-host').value = s.host || '192.168.178.1';
  $('#pr-port').value = s.port;
  $('#pr-user').value = s.username;
  $('#pr-pass').value = '';
  $('#pr-pass').placeholder = s.hasPassword ? '•'.repeat(12) : '';
  $('#pr-depart').value = s.departMin;
}

function paintStatus(d) {
  const box = $('#pr-status');
  const head = !d.enabled ? t('presence.conn.off') : d.connected === null ? t('presence.conn.waiting') : d.connected ? t('presence.conn.ok') : errText(d.error);
  const row = (name, devices, s) => el('tr', {}, el('td', {}, name), el('td', {}, devices), el('td', {}, t(`presence.state.${s.state}`)), el('td', {}, s.since ? fmtDateTime(s.since, tz) : '-'));
  const people = d.people.filter((p) => p.devices);
  box.replaceChildren(el('p', {}, head), people.length
    ? el('table', {},
      el('thead', {}, el('tr', {}, ['person', 'devices', 'state', 'since'].map((k) => el('th', {}, t(`presence.col.${k}`))))),
      el('tbody', {}, people.map((p) => row(p.name, p.devices, p)), row(t('presence.entity.any'), '', d.anyone)))
    : emptyState(t('presence.empty'), { href: '/people', label: t('nav.people.users') }));
}

const loadStatus = async () => { const r = await api('GET', '/api/v1/presence/status'); if (r.ok) paintStatus(r.data); };

$('#pr-save').addEventListener('click', async () => {
  const r = await api('PUT', '/api/v1/presence/settings', { enabled: $('#pr-enabled').checked, host: $('#pr-host').value, port: $('#pr-port').value, username: $('#pr-user').value, password: $('#pr-pass').value, departMin: $('#pr-depart').value });
  if (!r.ok) { say(`${t('presence.failed')} (${r.data.error})`); return; }
  paintSettings(r.data);
  say(t('presence.saved'));
  loadStatus();
});
$('#pr-test').addEventListener('click', async () => {
  say(t('presence.testing'));
  const r = await api('POST', '/api/v1/presence/test', {});
  say(r.data.ok ? t('presence.testOk', { n: r.data.hosts }) : errText(r.data.error));
});

const s = await api('GET', '/api/v1/presence/settings');
if (s.ok) paintSettings(s.data);
await loadStatus();
setInterval(loadStatus, 30000);
