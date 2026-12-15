// /presence: Fritzbox connection and who is home. textContent only; texts from the catalogue.
// API: GET/PUT /api/v1/presence/settings, POST /api/v1/presence/test, GET /api/v1/presence/status. The password never comes back.
import { el, loadLang, api, say, emptyState, field } from './ui.mjs';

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
  $('#pr-alert').value = s.alertMin;
}

function paintStatus(d) {
  const box = $('#pr-status');
  const head = !d.enabled ? t('presence.conn.off') : d.connected === null ? t('presence.conn.waiting') : d.connected ? t('presence.conn.ok') : errText(d.error);
  const row = (name, devices, s) => el('tr', {}, el('td', {}, name), el('td', {}, devices), el('td', {}, t(`presence.state.${s.state}`)), el('td', {}, s.since ? fmtDateTime(s.since, tz) : '-'));
  const people = d.people.filter((p) => p.devices);
  box.replaceChildren(el('p', {}, head), people.length
    ? el('table', {},
      el('thead', {}, el('tr', {}, ['person', 'devices', 'state', 'since'].map((k) => el('th', {}, t(`presence.col.${k}`))))),
      el('tbody', {}, people.map((p) => row(p.name, p.devices, p)), (d.groups || []).map((g) => row(g.name, '', g)), row(t('presence.entity.any'), '', d.anyone)))
    : emptyState(t('presence.empty'), { href: '/people', label: t('nav.people.users') }));
}

let groups = [];
let people = [];
// painted on first load and after a save only: the 30 s refresh must not throw away what is being typed
function paintGroups() {
  const box = $('#pr-groups');
  box.replaceChildren(...groups.map((g, i) => {
    const name = el('input', { type: 'text', maxlength: 40, value: g.name });
    name.addEventListener('input', () => { g.name = name.value; });
    const members = people.filter((p) => p.devices > 0 || g.userIds.includes(p.id)).map((p) => {
      const c = el('input', { type: 'checkbox' });
      c.checked = g.userIds.includes(p.id);
      c.addEventListener('change', () => { g.userIds = c.checked ? [...g.userIds, p.id] : g.userIds.filter((x) => x !== p.id); });
      return field(p.name, c);
    });
    const rm = el('button', { type: 'button', 'aria-label': t('presence.groups.removeLabel', { name: g.name }) }, t('presence.groups.remove'));
    rm.addEventListener('click', () => { groups.splice(i, 1); paintGroups(); });
    return el('div', { class: 'fsec' }, el('div', { class: 'fgrid' }, field(t('presence.groups.name'), name), el('div', { class: 'field' }, el('span', {}, t('presence.groups.members')), members)), el('div', { class: 'actions' }, rm));
  }));
  if (!groups.length) box.append(el('p', { class: 'hint' }, t('presence.groups.none')));
}
const loadStatus = async (first) => {
  const r = await api('GET', '/api/v1/presence/status');
  if (!r.ok) return;
  paintStatus(r.data);
  people = r.data.people;
  if (first === true) { groups = r.data.groups.map((g) => ({ id: g.id, name: g.name, userIds: [...g.userIds] })); paintGroups(); }
};
$('#pr-group-add').addEventListener('click', () => { groups.push({ name: '', userIds: [] }); paintGroups(); });
$('#pr-groups-save').addEventListener('click', async () => {
  const r = await api('PUT', '/api/v1/presence/groups', { groups: groups.map((g) => ({ id: g.id, name: g.name, userIds: g.userIds })) });
  if (!r.ok) { say(`${t('presence.failed')} (${r.data.error})`); return; }
  groups = r.data.groups;
  paintGroups();
  say(t('presence.groups.saved'));
  loadStatus();
});

$('#pr-save').addEventListener('click', async () => {
  const r = await api('PUT', '/api/v1/presence/settings', { enabled: $('#pr-enabled').checked, host: $('#pr-host').value, port: $('#pr-port').value, username: $('#pr-user').value, password: $('#pr-pass').value, departMin: $('#pr-depart').value, alertMin: $('#pr-alert').value });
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
await loadStatus(true);
setInterval(loadStatus, 30000);
