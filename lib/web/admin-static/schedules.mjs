// /schedules: named time profiles (list, editor at #new / #edit=<id>). textContent only; texts from the catalogue; API: /api/v1/time-profiles, /api/v1/usage.
// Modes: daily (clock or sunrise/sunset +- minutes, weekdays), interval, yearly, monthly (day of month or nth weekday). Legacy 'once' rows are listed read-only.
import { el, icon, loadLang, explain, api, say, field, emptyState } from './ui.mjs';

const MODES = ['daily', 'interval', 'yearly', 'monthly'];
const WEEK = [1, 2, 3, 4, 5, 6, 0]; // Monday first; 0 = Sunday as in the rule engine
const $ = (s) => document.querySelector(s);


const I = await loadLang();
const { t, tn } = I;
let profiles = [];
let usage = {};
let appRows = {}; // profile id -> {visibleTo, eligible, blockedBy, override} from /api/v1/schedule-app
let region = ''; // calendar settings holidays.region ('' = public holidays off)
let schoolEnd = ''; // last imported school-holiday day ('' = none)
let draft = null;
let prefill = false;

const links = (rows) => rows.filter((u) => typeof u.href === 'string' && u.href.startsWith('/')).map((u) => el('a', { href: u.href }, u.name));
const joined = (rows) => links(rows).flatMap((a, i) => (i ? [', ', a] : [a]));
const used = (id) => usage[id] || [];
const pad = (n) => String(n).padStart(2, '0');

// "07:00" or "sunrise+30" -> {tk, clock, off}
function parseAt(at) {
  const c = /^(\d{1,2}):(\d{2})$/.exec(at || '');
  if (c) return { tk: 'clock', clock: `${pad(c[1])}:${c[2]}`, off: 0 };
  const s = /^(sunrise|sunset)([+-]\d+)?$/.exec(at || '');
  return s ? { tk: s[1], clock: '07:00', off: Number(s[2] || 0) } : { tk: 'clock', clock: '07:00', off: 0 };
}
const atOf = (d) => { const o = Math.trunc(Number(d.off)) || 0; return d.tk === 'clock' ? d.clock : `${d.tk}${o ? (o > 0 ? '+' : '') + o : ''}`; };
const atText = (at) => {
  const a = parseAt(at);
  return a.tk === 'clock' ? a.clock : `${t(`schedules.${a.tk}`)}${a.off ? ` ${a.off > 0 ? '+' : ''}${a.off} min` : ''}`;
};

// onHoliday suffix, shared wording with the phone app (vm.mjs scheduleWhen)
function holSuffix(p) {
  const h = p.onHoliday;
  if (!h || !(h.school || h.public)) return '';
  const which = t(`schedules.hol.which.${h.school && h.public ? 'both' : h.school ? 'school' : 'public'}`);
  return ` ${h.at && p.mode !== 'interval' ? t('schedules.sum.hol.at', { which, at: h.at }) : t('schedules.sum.hol.skip', { which })}`;
}

function summary(p) {
  return summaryBase(p) + holSuffix(p);
}

function summaryBase(p) {
  const at = atText(p.at);
  if (p.mode === 'interval') return t('schedules.sum.interval', { n: p.everyMin });
  if (p.mode === 'yearly') return t('schedules.sum.yearly', { day: p.day, month: p.month, at });
  if (p.mode === 'monthly') return p.dayMode === 'nthWeekday' ? t('schedules.sum.monthlyNth', { ord: t(`schedules.ord.${p.ordinal}`), weekday: t(`app.day.${p.weekday}`), at }) : t('schedules.sum.monthly', { day: p.day, at });
  const days = Array.isArray(p.days) && p.days.length && p.days.length < 7 ? WEEK.filter((d) => p.days.includes(d)).map((d) => t(`app.day.${d}`)).join(', ') : '';
  return days ? t('schedules.sum.dailyDays', { days, at }) : t('schedules.sum.daily', { at });
}

async function load() {
  const [p, u, a, cs, ev] = await Promise.all([api('GET', '/api/v1/time-profiles'), api('GET', '/api/v1/usage?kind=timeProfile'), api('GET', '/api/v1/schedule-app'), api('GET', '/api/v1/settings/calendar'), api('GET', '/api/v1/calendar-events')]);
  if (!p.ok) { say(t('schedules.loadFailed')); return false; }
  profiles = p.data;
  usage = u.ok ? u.data : {};
  region = cs.ok && cs.data.holidays ? cs.data.holidays.region || '' : '';
  // same rule as lib/core/holidays.js schoolHolidayOn
  schoolEnd = ev.ok ? ev.data.filter((e) => e.source === 'schoolHolidays' || String(e.category || '').trim().toLowerCase() === 'schulferien').reduce((m, e) => (e.endDate > m ? e.endDate : m), '') : '';
  appRows = a.ok ? Object.fromEntries(a.data.items.map((x) => [x.id, x])) : {};
  const st = document.querySelector('.ac-status span');
  if (st) st.textContent = tn('schedules.count', profiles.length);
  return true;
}

function renderList() {
  const root = $('#schedules-root');
  if (!profiles.length) {
    root.replaceChildren(emptyState(t('schedules.none'), { label: t('schedules.example'), onClick: () => { prefill = true; location.hash = '#new'; } }));
    return;
  }
  const rows = profiles.map((p) => {
    const legacy = p.mode === 'once';
    const u = used(p.id);
    return el('tr', { 'data-id': p.id },
      el('td', {}, p.name, overrideLine(p)), el('td', {}, p.category || ''),
      el('td', {}, legacy ? t('schedules.onceLegacy') : summary(p)),
      el('td', {}, u.length ? [tn('schedules.usedIn', u.length), ': ', joined(u)] : t('schedules.notUsed')),
      el('td', {}, legacy ? '' : appCell(p)),
      el('td', {}, el('div', { class: 'row-actions' },
        legacy ? '' : el('button', { type: 'button', 'data-act': 'edit', 'aria-label': t('aria.edit', { name: p.name }) }, t('schedules.edit')),
        el('button', { type: 'button', class: 'danger', 'data-act': 'delete', 'aria-label': t('aria.delete', { name: p.name }) }, icon('trash', 16), ' ', t('common.delete')))));
  });
  root.replaceChildren(
    el('table', {}, el('thead', {}, el('tr', {}, ...['colName', 'colCategory', 'colWhen', 'colUse', 'colApp'].map((k) => el('th', {}, t(`schedules.${k}`))), el('th'))), el('tbody', {}, rows)),
    el('p', { class: 'hint' }, t('schedules.heatingHint')),
    el('p', { class: 'hint' }, t('schedules.app.hint')),
    el('div', { class: 'actions' }, el('button', { type: 'button', class: 'primary', 'data-act': 'new' }, icon('plus', 16), ' ', t('schedules.new'))));
}

function appCell(p) {
  const a = appRows[p.id];
  if (!a) return '';
  const sel = el('select', { 'data-act': 'app', 'aria-label': t('schedules.appAria', { name: p.name }), disabled: !a.eligible && !a.visibleTo },
    [['', t('schedules.app.off')], ['household', t('schedules.app.household')], ['admins', t('schedules.app.admins')]]
      .map(([v, label]) => el('option', { value: v, selected: v === (a.visibleTo || '') }, label)));
  return el('div', {}, sel, a.eligible ? '' : el('p', { class: 'hint' }, t('schedules.app.blocked'), ' ', joined(a.blockedBy || [])));
}

function overrideLine(p) {
  const o = appRows[p.id] && appRows[p.id].override;
  if (!o) return '';
  return el('p', { class: 'hint' }, t('schedules.ov.status', { what: t(`schedules.ov.${o.mode}`, { min: o.shiftMin || 0 }), from: o.from, until: o.until, by: o.by }), ' ',
    el('button', { type: 'button', 'data-act': 'clearov' }, t('schedules.ov.clear')));
}

async function setApp(id, v) {
  const r = await api('PUT', `/api/v1/schedule-app/${encodeURIComponent(id)}`, { visibleTo: v || null });
  if (!r.ok) say(explain(r.data), ' ', r.data.usedBy ? joined(r.data.usedBy) : '');
  else say(t('schedules.app.saved'));
  await load();
  renderList();
}

async function clearOverride(id) {
  const r = await api('DELETE', `/api/v1/schedule-app/${encodeURIComponent(id)}/override`);
  say(r.ok ? t('schedules.ov.cleared') : explain(r.data));
  await load();
  renderList();
}

async function remove(id) {
  if (!confirm(t('schedules.deleteConfirm'))) return;
  const r = await api('DELETE', `/api/v1/time-profiles/${encodeURIComponent(id)}`);
  if (r.ok) { await load(); renderList(); say(t('schedules.deleted')); return; }
  say(explain(r.data), ' ', r.data.usedBy ? [t('schedules.usedBy'), ' ', joined(r.data.usedBy)] : '');
}

function fromProfile(p) {
  const base = { id: p.id, name: p.name, category: p.category || '', mode: p.mode || 'daily', ...parseAt(p.at), days: [...(p.days || [])], everyMin: p.everyMin || 15, day: p.day || 1, month: p.month || 1, dayMode: p.dayMode === 'nthWeekday' ? 'nthWeekday' : 'day', ordinal: p.ordinal || 1, weekday: p.weekday ?? 1, everyMonth: p.everyMonth,
    holSchool: !!(p.onHoliday && p.onHoliday.school), holPublic: !!(p.onHoliday && p.onHoliday.public), holAct: p.onHoliday && p.onHoliday.at ? 'at' : 'skip', holAt: (p.onHoliday && p.onHoliday.at) || '07:00' };
  return base;
}
const blank = () => ({ id: null, name: prefill ? t('schedules.exampleName') : '', category: '', mode: 'daily', tk: 'clock', clock: '07:00', off: 0, days: [], everyMin: 15, day: 1, month: 1, dayMode: 'day', ordinal: 1, weekday: 1, holSchool: false, holPublic: false, holAct: 'skip', holAt: '07:00' });

function body(d) {
  const b = { name: d.name.trim(), category: d.category.trim(), mode: d.mode };
  if (d.holSchool || d.holPublic) b.onHoliday = { school: d.holSchool, public: d.holPublic, ...(d.mode !== 'interval' && d.holAct === 'at' && d.holAt ? { at: d.holAt } : {}) };
  if (d.mode === 'interval') return { ...b, everyMin: Number(d.everyMin) };
  b.at = atOf(d);
  if (d.mode === 'daily' && d.days.length && d.days.length < 7) b.days = [...d.days].sort();
  if (d.mode === 'yearly') Object.assign(b, { month: Number(d.month), day: Number(d.day) });
  if (d.mode === 'monthly') {
    Object.assign(b, d.dayMode === 'nthWeekday' ? { dayMode: 'nthWeekday', ordinal: Number(d.ordinal), weekday: Number(d.weekday) } : { day: Number(d.day) });
    if (d.everyMonth) b.everyMonth = d.everyMonth; // set by an imported profile; kept as it was
  }
  return b;
}

// an input/select bound to draft[key]; redraw re-renders the editor (for fields that change which other fields exist)
function bound(node, key, redraw) {
  node.addEventListener(redraw ? 'change' : 'input', () => { draft[key] = node.value; if (redraw) renderEditor(); });
  return node;
}
const num = (id, key, min, max) => bound(el('input', { type: 'number', id, min, max, step: 1, value: draft[key] }), key);
const select = (id, key, opts, redraw) => bound(el('select', { id }, opts.map(([v, label]) => el('option', { value: v, selected: String(v) === String(draft[key]) }, label))), key, redraw);

function timeFields() {
  const d = draft;
  return [
    field(t('schedules.time'), select('s-tk', 'tk', [['clock', t('schedules.clock')], ['sunrise', t('schedules.sunrise')], ['sunset', t('schedules.sunset')]], true)),
    d.tk === 'clock'
      ? field(t('schedules.clockTime'), bound(el('input', { type: 'time', id: 's-clock', value: d.clock }), 'clock'))
      : field(t('schedules.offset'), num('s-off', 'off', -300, 300), '', t('schedules.offsetHint')),
  ];
}

const checkbox = (id, key, label, redraw) => {
  const cb = el('input', { type: 'checkbox', id, checked: draft[key] });
  cb.addEventListener('change', () => { draft[key] = cb.checked; if (redraw) renderEditor(); });
  return field(label, cb);
};

function holidaySection() {
  const d = draft;
  const on = d.holSchool || d.holPublic;
  const acts = d.mode === 'interval' ? [['skip', t('schedules.hol.skip')]] : [['skip', t('schedules.hol.skip')], ['at', t('schedules.hol.at')]];
  return el('div', { class: 'fsec' }, el('h3', {}, t('schedules.hol.title')),
    el('div', { class: 'fgrid' },
      checkbox('s-hol-school', 'holSchool', t('schedules.hol.school'), true),
      checkbox('s-hol-public', 'holPublic', t('schedules.hol.public'), true),
      on ? field(t('schedules.hol.act'), select('s-hol-act', 'holAct', acts, true)) : '',
      on && d.mode !== 'interval' && d.holAct === 'at' ? field(t('schedules.hol.atTime'), bound(el('input', { type: 'time', id: 's-hol-at', value: d.holAt }), 'holAt')) : ''),
    el('p', { class: 'hint' }, t('schedules.hol.hint')),
    el('p', { class: 'hint', id: 's-hol-status' },
      region ? '' : [t('schedules.hol.noRegion'), ' ', el('a', { href: '/calendar' }, t('schedules.hol.toCalendar')), ' '],
      schoolEnd ? t('schedules.hol.known', { date: schoolEnd }) : t('schedules.hol.noSchool')));
}

function renderEditor() {
  const d = draft;
  const cats = [...new Set(profiles.map((p) => p.category).filter(Boolean))].sort();
  const extra = [];
  if (d.mode === 'daily') {
    extra.push(...timeFields(), el('div', { class: 'field span-all' }, el('span', {}, t('schedules.weekdays')),
      el('div', { class: 'row-actions' }, WEEK.map((n) => {
        const cb = el('input', { type: 'checkbox', 'data-day': n, checked: d.days.includes(n) });
        cb.addEventListener('change', () => { d.days = cb.checked ? [...d.days, n] : d.days.filter((x) => x !== n); });
        return el('label', { class: 'field-inline' }, cb, el('span', {}, t(`app.day.${n}`)));
      })), el('span', { class: 'hint' }, t('schedules.weekdaysHint'))));
  } else if (d.mode === 'interval') {
    extra.push(field(t('schedules.everyMin'), num('s-every', 'everyMin', 1, 1440), '', t('schedules.everyHint')));
  } else if (d.mode === 'yearly') {
    extra.push(field(t('schedules.day'), num('s-day', 'day', 1, 31)), field(t('schedules.month'), num('s-month', 'month', 1, 12)), ...timeFields());
  } else {
    extra.push(field(t('schedules.dayMode'), select('s-daymode', 'dayMode', [['day', t('schedules.dayOfMonth')], ['nthWeekday', t('schedules.nthWeekday')]], true)));
    if (d.dayMode === 'nthWeekday') {
      extra.push(field(t('schedules.ordinal'), select('s-ord', 'ordinal', [1, 2, 3, 4, 5].map((n) => [n, t(`schedules.ord.${n}`)]))), field(t('schedules.weekday'), select('s-weekday', 'weekday', WEEK.map((n) => [n, t(`app.day.${n}`)]))));
    } else extra.push(field(t('schedules.day'), num('s-day', 'day', 1, 31)));
    extra.push(...timeFields());
  }
  $('#schedules-editor-h').textContent = t(d.id ? 'schedules.editorEdit' : 'schedules.editorNew');
  $('#schedules-editor-root').replaceChildren(
    el('div', { class: 'fgrid' },
      field(t('schedules.name'), bound(el('input', { type: 'text', id: 's-name', value: d.name, maxlength: 80 }), 'name')),
      field(t('schedules.category'), bound(el('input', { type: 'text', id: 's-cat', value: d.category, maxlength: 40, list: 's-cats' }), 'category'), '', t('schedules.categoryHint')),
      el('datalist', { id: 's-cats' }, cats.map((c) => el('option', { value: c }))),
      field(t('schedules.mode'), select('s-mode', 'mode', MODES.map((m) => [m, t(`schedules.mode.${m}`)]), true), '', t('schedules.heatingHint')),
      ...extra),
    holidaySection(),
    el('div', { class: 'savebar' }, el('div', { class: 'actions' },
      el('button', { type: 'button', class: 'primary', 'data-act': 'save' }, t('common.save')),
      el('button', { type: 'button', 'data-act': 'cancel' }, t('common.cancel')))));
}

async function save() {
  const b = body(draft);
  const r = await (draft.id ? api('PUT', `/api/v1/time-profiles/${encodeURIComponent(draft.id)}`, b) : api('POST', '/api/v1/time-profiles', b));
  if (!r.ok) { say(explain(r.data), ' ', r.data.usedBy ? [t('schedules.usedBy'), ' ', joined(r.data.usedBy)] : ''); return; }
  location.hash = '';
  await load();
  route();
  say(t('schedules.saved'));
}

function route() {
  const h = location.hash;
  const id = h.startsWith('#edit=') ? decodeURIComponent(h.slice(6)) : null;
  const p = id && profiles.find((x) => x.id === id && x.mode !== 'once');
  if (h === '#new' || p) {
    draft = p ? fromProfile(p) : blank();
    prefill = false;
    $('#schedules-list').hidden = true;
    $('#schedules-editor').hidden = false;
    renderEditor();
  } else {
    draft = null;
    $('#schedules-editor').hidden = true;
    $('#schedules-list').hidden = false;
    renderList();
  }
}

document.addEventListener('change', (ev) => {
  const sel = ev.target.closest('select[data-act="app"]');
  const tr = sel && sel.closest('tr[data-id]');
  if (tr) { say(); setApp(tr.dataset.id, sel.value); }
});
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const tr = b.closest('tr[data-id]');
  const id = tr && tr.dataset.id;
  const act = b.dataset.act;
  say();
  if (act === 'new') location.hash = '#new';
  else if (act === 'example') { prefill = true; location.hash = '#new'; }
  else if (act === 'edit') location.hash = `#edit=${encodeURIComponent(id)}`;
  else if (act === 'delete') remove(id);
  else if (act === 'cancel') location.hash = '';
  else if (act === 'save') save();
  else if (act === 'clearov') clearOverride(id);
});
window.addEventListener('hashchange', route);
if (await load()) route();
