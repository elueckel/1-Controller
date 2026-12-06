// /variables: list with inline value edit, editor (#new, #edit=<id>). textContent only; texts from the catalogue; API: /api/v1/variables, /api/v1/usage.
// Setting a value goes through POST /api/v1/variables/:id/value, which emits variable.changed (rules watching the variable react).
import { el, icon, loadLang, explain, api, say, field, emptyState } from './ui.mjs';

const TYPES = ['number', 'boolean', 'string'];
const MANAGED = 'climate-pause-'; // zone pause variables: Climate makes and updates them
const $ = (s) => document.querySelector(s);


const I = await loadLang();
const { t, tn } = I;
let vars = [];
let usage = {};
let draft = null; // {id|null, name, type, value (text), origType}
let prefill = '';

const links = (rows) => rows.filter((u) => typeof u.href === 'string' && u.href.startsWith('/')).map((u) => el('a', { href: u.href }, u.name));
const joined = (rows) => links(rows).flatMap((a, i) => (i ? [', ', a] : [a]));
const used = (id) => usage[id] || [];
const managed = (v) => v.id.startsWith(MANAGED);
const rawOf = (v) => (v.type === 'boolean' ? String(v.value === true) : String(v.value));

async function load() {
  const [v, u] = await Promise.all([api('GET', '/api/v1/variables'), api('GET', '/api/v1/usage?kind=variable')]);
  if (!v.ok) { say(t('variables.loadFailed')); return false; }
  vars = v.data;
  usage = u.ok ? u.data : {};
  const st = document.querySelector('.ac-status span');
  if (st) st.textContent = tn('variables.count', vars.length);
  return true;
}

// a typed control: Yes/No select for booleans, text input otherwise (numbers accept a decimal comma)
function control(type, value, id) {
  if (type === 'boolean') return el('select', { id }, ['true', 'false'].map((o) => el('option', { value: o, selected: o === String(value === true || value === 'true' || value === '1') }, t(o === 'true' ? 'common.yes' : 'common.no'))));
  return el('input', { type: 'text', id, value: String(value ?? ''), inputmode: type === 'number' ? 'decimal' : 'text', maxlength: 1000 });
}

function renderList() {
  const root = $('#variables-root');
  if (!vars.length) {
    root.replaceChildren(emptyState(t('variables.none'), { label: t('variables.example'), onClick: () => { prefill = t('variables.exampleName'); location.hash = '#new'; } }));
    return;
  }
  const now = Date.now();
  const rows = vars.map((v) => {
    const u = used(v.id);
    return el('tr', { 'data-id': v.id },
      el('td', {}, v.name), el('td', {}, t(`variables.type.${v.type}`)),
      el('td', {}, control(v.type, v.value, `val-${v.id}`), ' ', el('button', { type: 'button', 'data-act': 'set', 'aria-label': t('aria.set', { name: v.name }) }, t('variables.set'))),
      el('td', {}, v.updated ? t('variables.changed', { ago: I.fmtAgo(v.updated, now) }) : ''),
      el('td', {}, u.length ? [tn('variables.usedIn', u.length), ': ', joined(u)] : t('variables.notUsed')),
      el('td', {}, el('div', { class: 'row-actions' }, managed(v) ? el('span', { class: 'hint' }, t('variables.managed')) : [
        el('button', { type: 'button', 'data-act': 'edit', 'aria-label': t('aria.edit', { name: v.name }) }, t('variables.edit')),
        el('button', { type: 'button', class: 'danger', 'data-act': 'delete', 'aria-label': t('aria.delete', { name: v.name }) }, icon('trash', 16), ' ', t('common.delete'))])));
  });
  root.replaceChildren(
    el('table', {}, el('thead', {}, el('tr', {}, ...['colName', 'colType', 'colValue', 'colChanged', 'colUse'].map((k) => el('th', {}, t(`variables.${k}`))), el('th'))), el('tbody', {}, rows)),
    el('div', { class: 'actions' }, el('button', { type: 'button', class: 'primary', 'data-act': 'new' }, icon('plus', 16), ' ', t('variables.new'))));
}

async function setValue(id, tr) {
  const v = vars.find((x) => x.id === id);
  const c = tr.querySelector('select, input');
  const value = v.type === 'boolean' ? c.value === 'true' : c.value;
  const r = await api('POST', `/api/v1/variables/${encodeURIComponent(id)}/value`, { value });
  if (!r.ok) { say(explain(r.data)); return; }
  await load();
  renderList();
  say(t('variables.valueSet'));
}

async function remove(id) {
  if (!confirm(t('variables.deleteConfirm'))) return;
  const r = await api('DELETE', `/api/v1/variables/${encodeURIComponent(id)}`);
  if (r.ok) { await load(); renderList(); say(t('variables.deleted')); return; }
  say(explain(r.data), ' ', r.data.usedBy ? [t('variables.usedBy'), ' ', joined(r.data.usedBy)] : '');
}

function renderEditor() {
  const g = draft;
  const inUse = g.id && used(g.id).length > 0;
  const name = el('input', { type: 'text', id: 'v-name', value: g.name, maxlength: 80 });
  name.addEventListener('input', () => { g.name = name.value; });
  const type = el('select', { id: 'v-type' }, TYPES.map((k) => el('option', { value: k, selected: k === g.type }, t(`variables.type.${k}`))));
  type.addEventListener('change', () => { g.type = type.value; g.value = ''; renderEditor(); });
  const val = control(g.type, g.value, 'v-value');
  val.addEventListener('input', () => { g.value = val.value; });
  val.addEventListener('change', () => { g.value = val.value; });
  if (g.type === 'boolean') g.value = val.value;
  const warn = inUse && g.type !== g.origType;
  $('#variables-editor-h').textContent = t(g.id ? 'variables.editorEdit' : 'variables.editorNew');
  $('#variables-editor-root').replaceChildren(
    el('div', { class: 'fgrid' },
      field(t('variables.name'), name),
      field(t('variables.type'), type, '', warn ? t('variables.typeChanged') : ''),
      field(t(g.id ? 'variables.value' : 'variables.initial'), val, '', t('variables.valueHint'))),
    el('div', { class: 'savebar' }, el('div', { class: 'actions' },
      el('button', { type: 'button', class: 'primary', 'data-act': 'save' }, t('common.save')),
      el('button', { type: 'button', 'data-act': 'cancel' }, t('common.cancel')))));
}

async function save() {
  if (draft.id && draft.type !== draft.origType && used(draft.id).length && !confirm(`${t('variables.typeChanged')} ${t('variables.typeConfirm')}`)) return;
  const body = { name: draft.name.trim(), type: draft.type, value: draft.value };
  const r = await (draft.id ? api('PUT', `/api/v1/variables/${encodeURIComponent(draft.id)}`, body) : api('POST', '/api/v1/variables', body));
  if (!r.ok) { say(explain(r.data)); return; }
  location.hash = '';
  await load();
  route();
  say(t('variables.saved'));
}

function route() {
  const h = location.hash;
  const id = h.startsWith('#edit=') ? decodeURIComponent(h.slice(6)) : null;
  const v = id && vars.find((x) => x.id === id && !managed(x));
  if (h === '#new' || v) {
    draft = v ? { id: v.id, name: v.name, type: v.type, origType: v.type, value: rawOf(v) } : { id: null, name: prefill, type: 'boolean', origType: 'boolean', value: 'false' };
    prefill = '';
    $('#variables-list').hidden = true;
    $('#variables-editor').hidden = false;
    renderEditor();
  } else {
    draft = null;
    $('#variables-editor').hidden = true;
    $('#variables-list').hidden = false;
    renderList();
  }
}

document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const tr = b.closest('tr[data-id]');
  const id = tr && tr.dataset.id;
  const act = b.dataset.act;
  say();
  if (act === 'new') location.hash = '#new';
  else if (act === 'example') { prefill = t('variables.exampleName'); location.hash = '#new'; }
  else if (act === 'edit') location.hash = `#edit=${encodeURIComponent(id)}`;
  else if (act === 'delete') remove(id);
  else if (act === 'set') setValue(id, tr);
  else if (act === 'cancel') location.hash = '';
  else if (act === 'save') save();
});
window.addEventListener('hashchange', route);
if (await load()) route();
