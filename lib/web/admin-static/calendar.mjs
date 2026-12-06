// /calendar: entries (list, editor at #new / #edit=<id>), school-holiday refresh, location, holiday region, seasons. textContent only; texts from the catalogue.
// API: /api/v1/calendar-events, /api/v1/calendar-events/school-holidays/refresh, /api/v1/calendar/today, /api/v1/settings/calendar, /api/v1/usage.
// School-holiday rows (source 'schoolHolidays') come from the refresh and are locked: the server answers 409 to PUT/DELETE.
import { el, icon, loadLang, explain, api, say as sayMsg, field, emptyState } from './ui.mjs';

const AUTO = 'schoolHolidays';
const $ = (s) => document.querySelector(s);


const I = await loadLang();
const { t, tn } = I;
let events = [];
let usage = {};
let draft = null; // {id|null, name, category, startDate, endDate}

// one status line (#msg after the page header) for every card; the first argument is kept so call sites read as before
const M = { list: '#msg', school: '#msg', location: '#msg', holidays: '#msg', seasons: '#msg' };
const say = (_id, ...kids) => sayMsg(...kids);
const links = (rows) => rows.filter((u) => typeof u.href === 'string' && u.href.startsWith('/')).map((u) => el('a', { href: u.href }, u.name));
const joined = (rows) => links(rows).flatMap((a, i) => (i ? [', ', a] : [a]));
const used = (id) => usage[id] || [];
const pad = (n) => String(n).padStart(2, '0');
const day = (iso) => { const [y, m, d] = String(iso).split('-').map(Number); return Number.isFinite(y + m + d) ? I.fmtDate(Date.UTC(y, m - 1, d), 'UTC') : String(iso); };
const hhmm = (min) => (Number.isFinite(min) ? `${pad(Math.floor(min / 60))}:${pad(min % 60)}` : '-');

async function loadEvents() {
  const [e, u] = await Promise.all([api('GET', '/api/v1/calendar-events'), api('GET', '/api/v1/usage?kind=calendarEvent')]);
  if (!e.ok) { say(M.list, t('calendar.loadFailed')); return false; }
  events = e.data;
  usage = u.ok ? u.data : {};
  const st = document.querySelector('.ac-status span');
  if (st) st.textContent = tn('calendar.count', events.length);
  return true;
}

function renderList() {
  const root = $('#cal-root');
  if (!events.length) {
    root.replaceChildren(emptyState(t('calendar.none'), { label: t('calendar.example'), onClick: () => { location.hash = '#new'; } }));
    return;
  }
  const rows = events.map((e) => {
    const auto = e.source === AUTO;
    const u = used(e.id);
    return el('tr', { 'data-id': e.id },
      el('td', {}, e.name), el('td', {}, e.category || ''),
      el('td', {}, e.startDate === e.endDate ? day(e.startDate) : `${day(e.startDate)} - ${day(e.endDate)}`),
      el('td', {}, u.length ? [tn('calendar.usedIn', u.length), ': ', joined(u)] : t('calendar.notUsed')),
      el('td', {}, el('div', { class: 'row-actions' }, auto
        ? el('span', { class: 'hint', title: t('calendar.autoHint') }, icon('lock', 16), ' ', t('calendar.auto'))
        : [el('button', { type: 'button', 'data-act': 'edit', 'aria-label': t('aria.edit', { name: e.name }) }, t('calendar.edit')),
          el('button', { type: 'button', class: 'danger', 'data-act': 'delete', 'aria-label': t('aria.delete', { name: e.name }) }, icon('trash', 16), ' ', t('common.delete'))])));
  });
  root.replaceChildren(
    el('table', {}, el('thead', {}, el('tr', {}, ...['colName', 'colCategory', 'colDate', 'colUse'].map((k) => el('th', {}, t(`calendar.${k}`))), el('th'))), el('tbody', {}, rows)),
    el('div', { class: 'actions' }, el('button', { type: 'button', class: 'primary', 'data-act': 'new' }, icon('plus', 16), ' ', t('calendar.new'))));
}

async function remove(id) {
  if (!confirm(t('calendar.deleteConfirm'))) return;
  const r = await api('DELETE', `/api/v1/calendar-events/${encodeURIComponent(id)}`);
  if (r.ok) { await loadEvents(); renderList(); say(M.list, t('calendar.deleted')); return; }
  say(M.list, explain(r.data), ' ', r.data.usedBy ? [t('calendar.usedBy'), ' ', joined(r.data.usedBy)] : '');
}

function renderEditor() {
  const d = draft;
  const bind = (node, key) => { node.addEventListener('input', () => { d[key] = node.value; }); return node; };
  $('#calendar-editor-h').textContent = t(d.id ? 'calendar.editorEdit' : 'calendar.editorNew');
  $('#cal-editor-root').replaceChildren(
    el('div', { class: 'fgrid' },
      field(t('calendar.name'), bind(el('input', { type: 'text', id: 'e-name', value: d.name, maxlength: 80 }), 'name')),
      field(t('calendar.category'), bind(el('input', { type: 'text', id: 'e-cat', value: d.category, maxlength: 40 }), 'category')),
      field(t('calendar.start'), bind(el('input', { type: 'date', id: 'e-start', value: d.startDate }), 'startDate')),
      field(t('calendar.end'), bind(el('input', { type: 'date', id: 'e-end', value: d.endDate }), 'endDate')),
      el('p', { class: 'hint span-all' }, t('calendar.noRepeat'))),
    el('div', { class: 'savebar' }, el('div', { class: 'actions' },
      el('button', { type: 'button', class: 'primary', 'data-act': 'save' }, t('common.save')),
      el('button', { type: 'button', 'data-act': 'cancel' }, t('common.cancel')))));
}

async function saveEvent() {
  const body = { name: draft.name.trim(), category: draft.category.trim(), startDate: draft.startDate, endDate: draft.endDate || draft.startDate };
  const r = await (draft.id ? api('PUT', `/api/v1/calendar-events/${encodeURIComponent(draft.id)}`, body) : api('POST', '/api/v1/calendar-events', body));
  if (!r.ok) { say(M.list, explain(r.data)); return; }
  location.hash = '';
  await loadEvents();
  route();
  say(M.list, t('calendar.saved'));
}

function route() {
  const h = location.hash;
  const id = h.startsWith('#edit=') ? decodeURIComponent(h.slice(6)) : null;
  const e = id && events.find((x) => x.id === id && x.source !== AUTO);
  if (h === '#new' || e) {
    const today = new Date().toISOString().slice(0, 10);
    draft = e ? { id: e.id, name: e.name, category: e.category || '', startDate: e.startDate, endDate: e.endDate } : { id: null, name: '', category: '', startDate: today, endDate: today };
    $('#calendar-events').hidden = true;
    $('#calendar-editor').hidden = false;
    renderEditor();
  } else {
    draft = null;
    $('#calendar-editor').hidden = true;
    $('#calendar-events').hidden = false;
    renderList();
  }
}

// settings sections are saved one at a time: PUT merges per section
async function putSettings(section, value, msg) {
  const r = await api('PUT', '/api/v1/settings/calendar', { [section]: value });
  say(msg, r.ok ? t('calendar.saved') : explain(r.data));
  return r.ok;
}

async function showToday() {
  const r = await api('GET', '/api/v1/calendar/today');
  if (!r.ok) return;
  const l = r.data.location || {};
  $('#cal-today').textContent = t('calendar.today', { rise: hhmm(r.data.sunriseMin), set: hhmm(r.data.sunsetMin), zone: l.timeZoneId || '', lat: l.latitude, lon: l.longitude });
  const w = $('#cal-fallback');
  w.hidden = !l.fallback;
  w.textContent = l.fallback ? t('calendar.fallback') : '';
}

const syncCoords = () => { for (const id of ['#c-lat', '#c-lon']) $(id).disabled = $('#c-source').value !== 'manual'; };
const coord = (id) => { const v = $(id).value.trim(); return v === '' ? null : Number(v.replace(',', '.')); };

async function refreshSchool() {
  const r = await api('POST', '/api/v1/calendar-events/school-holidays/refresh');
  const d = r.data;
  if (!r.ok || !d.ok) { say(M.school, explain(r.ok ? { error: d.error } : d)); return; }
  if (d.skipped) { say(M.school, t('calendar.schoolSkipped')); return; }
  say(M.school, tn('calendar.schoolImported', d.imported));
  await loadEvents();
  if (!draft) renderList();
}

document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const tr = b.closest('tr[data-id]');
  const id = tr && tr.dataset.id;
  const act = b.dataset.act;
  if (['new', 'example', 'edit', 'delete', 'cancel', 'save'].includes(act)) say(M.list);
  if (act === 'new' || act === 'example') location.hash = '#new';
  else if (act === 'edit') location.hash = `#edit=${encodeURIComponent(id)}`;
  else if (act === 'delete') remove(id);
  else if (act === 'cancel') location.hash = '';
  else if (act === 'save') saveEvent();
  else if (act === 'refresh') refreshSchool();
  else if (act === 'save-location') {
    const manual = $('#c-source').value === 'manual';
    putSettings('location', { source: manual ? 'manual' : 'hcu', latitude: manual ? coord('#c-lat') : null, longitude: manual ? coord('#c-lon') : null }, M.location).then((ok) => ok && showToday());
  } else if (act === 'save-holidays') {
    putSettings('holidays', { region: $('#c-region').value, includeChristmasEveAndNewYearsEve: $('#c-xmas').checked }, M.holidays).then((ok) => { if (ok) $('#school-needs').hidden = $('#c-region').value !== ''; });
  } else if (act === 'save-seasons') {
    putSettings('seasons', Object.fromEntries(['spring', 'summer', 'autumn', 'winter'].map((k) => [`${k}StartMonth`, Number($(`#c-${k}`).value)])), M.seasons);
  }
});
$('#c-source').addEventListener('change', syncCoords);
window.addEventListener('hashchange', route);
syncCoords();
showToday();
if (await loadEvents()) route();
