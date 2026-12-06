// /integrations/<id>: settings form generated from the manifest fields, status card, last 50 log lines (docs/modules.md).
// API: GET /api/v1/modules/<id>, PUT /api/v1/modules/<id>/settings.
// Everything a module supplies (labels, hints, status text, log lines) is DATA: textContent only, never HTML, never a link.
import { el, loadLang, explain, api, field } from './ui.mjs';

const I = await loadLang();
const { t } = I;
const $ = (s) => document.querySelector(s);
const lang = document.documentElement.lang === 'en' ? 'en' : 'de';
const say = (text) => { $('#msg').textContent = text; };
const pick = (o) => (o && (o[lang] || o.en)) || '';
const id = location.pathname.split('/').filter(Boolean).pop();
const URL_ = `/api/v1/modules/${id}`;
const cap = (k) => k[0].toUpperCase() + k.slice(1);
let fields = [];

function control(f, v, has) {
  let c;
  if (f.type === 'boolean') { c = el('input', { type: 'checkbox', 'data-key': f.key }); c.checked = v === true; } else if (f.type === 'select') {
    c = el('select', { 'data-key': f.key }, ...f.options.map((o) => el('option', { value: o }, o)));
    c.value = v === null || v === undefined ? (f.options[0] || '') : v;
  } else if (f.type === 'secret') c = el('input', { type: 'password', 'data-key': f.key, autocomplete: 'new-password', placeholder: has ? t('modules.secret.set') : '' });
  else {
    c = el('input', { type: f.type === 'number' || f.type === 'port' ? 'number' : 'text', 'data-key': f.key });
    if (f.min !== undefined) c.min = f.min;
    if (f.max !== undefined) c.max = f.max;
    if (f.type === 'port') { c.min = 1; c.max = 65535; }
    c.value = v === null || v === undefined ? '' : v;
  }
  return c;
}

function paintSettings(d) {
  fields = d.settings.fields;
  const rows = fields.map((f) => {
    const has = f.type === 'secret' && d.settings.values[`has${cap(f.key)}`] === true;
    const c = control(f, f.type === 'secret' ? null : d.settings.values[f.key], has);
    const clear = f.type === 'secret' && has ? el('label', { class: 'field field-inline' }, el('input', { type: 'checkbox', 'data-clear': f.key }), ' ', t('modules.secret.clear')) : null;
    return el('div', {}, field(`${pick(f.label)}${f.required ? ' *' : ''}`, c, '', f.hint ? pick(f.hint) : ''), clear);
  });
  $('#md-form').replaceChildren(...(rows.length ? rows : [el('p', { class: 'empty' }, t('modules.detail.noSettings'))]));
  $('#md-save').hidden = !rows.length;
}

function paintStatus(d) {
  const s = d.status;
  const kids = [el('p', {}, `${t('modules.health')}: ${t(`modules.health.${d.health.status}`)}${d.health.message ? ` - ${d.health.message}` : ''}`)];
  if (s && Object.keys(s.details).length) kids.push(el('ul', {}, ...Object.entries(s.details).map(([k, v]) => el('li', {}, `${k}: ${String(v)}`))));
  if (s && s.table) {
    kids.push(el('table', {}, el('thead', {}, el('tr', {}, ...s.table.columns.map((c) => el('th', {}, c)))), el('tbody', {}, ...s.table.rows.map((r) => el('tr', {}, ...r.map((c) => el('td', {}, String(c))))))));
  }
  $('#md-status-body').replaceChildren(...kids);
  $('#md-log-text').textContent = d.logs.length ? d.logs.map((l) => `${l.level} ${l.text}`).join('\n') : t('modules.log.none');
}

function paintHead(d) {
  $('#md-name').textContent = `${pick(d.name)} v${d.version}`;
  $('#md-desc').textContent = pick(d.description);
  const facts = [`${t('modules.source')}: ${d.bundled ? t('modules.source.bundled') : t('modules.source.uploaded')}`, `${t('modules.runtime')}: ${t(`modules.state.${d.state}`)}${d.reason ? ` - ${d.reason}` : ''}`, `${t('modules.sha')}: ${d.sha256}`];
  $('#md-facts').replaceChildren(el('ul', {}, ...facts.map((x) => el('li', {}, x))));
}

async function load(withForm) {
  const r = await api('GET', URL_);
  if (!r.ok) { say(t('modules.detail.missing')); return; }
  paintHead(r.data);
  paintStatus(r.data);
  if (withForm) { if (r.data.settings) paintSettings(r.data); else { $('#md-settings').hidden = true; } }
}

$('#md-form').addEventListener('submit', (e) => e.preventDefault()); // Enter in a text field must not reload the page
$('#md-save').addEventListener('click', async () => {
  const body = {};
  for (const f of fields) {
    const c = document.querySelector(`#md-form [data-key="${f.key}"]`);
    if (!c) continue;
    if (f.type === 'boolean') body[f.key] = c.checked;
    else if (f.type === 'number' || f.type === 'port') { if (c.value !== '') body[f.key] = Number(c.value); } else if (f.type === 'secret') { if (c.value !== '') body[f.key] = c.value; } else body[f.key] = c.value;
    const clear = document.querySelector(`#md-form [data-clear="${f.key}"]`);
    if (clear && clear.checked) body[`clear${cap(f.key)}`] = true;
  }
  const r = await api('PUT', `${URL_}/settings`, body);
  say(r.ok ? t('modules.settings.saved') : explain(r.data));
  if (r.ok) paintSettings(r.data);
});

await load(true);
setInterval(() => load(false), 5000);
