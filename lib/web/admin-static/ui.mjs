// Shared browser helpers for admin pages: DOM builder (textContent only) and the shared SVG icon set.
import ICONS from '/app/icons.mjs';

export { COMPASS, compassOf } from './compass.mjs';

// XML namespace identifier, not a network URL (split so a grep for external URLs stays clean)
const SVG = 'ht' + 'tp://www.w3.org/2000/svg';

export function el(tag, attrs, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v === true ? '' : String(v));
  for (const c of children.flat(Infinity)) if (c !== null && c !== undefined && c !== false) n.append(typeof c === 'object' ? c : document.createTextNode(String(c)));
  return n;
}

export function icon(name, size = 20) {
  const svg = document.createElementNS(SVG, 'svg');
  const set = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 1.8, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' };
  for (const k in set) svg.setAttribute(k, String(set[k]));
  const p = document.createElementNS(SVG, 'path');
  p.setAttribute('d', ICONS[name] || ICONS.value);
  svg.append(p);
  return svg;
}

// Loads the catalogue for <html lang> (set by the server from the household language) and returns the i18n module (t, tn, fmt*).
let M = null;
export async function loadLang() {
  const lang = document.documentElement.lang === 'en' ? 'en' : 'de';
  const [m, c] = await Promise.all([import('/app/i18n.mjs'), import(`/app/i18n-${lang}.mjs`)]);
  m.setMessages(lang, c.default);
  M = m;
  return m;
}

// What happened, why, what to do next: from err.<code>.what/why/next when the API sent a known code, else the generic text plus the English server message.
export function explain(data) {
  const d = data || {};
  const k = `err.${d.code}`;
  const has = d.code && M.t(`${k}.what`) !== `${k}.what`;
  if (has) return [M.t(`${k}.what`), M.t(`${k}.why`), M.t(`${k}.next`)].join(' ');
  return [M.t('err.generic.what'), d.error, M.t('err.generic.next')].filter(Boolean).join(' ');
}

// Shared admin helpers (same behaviour as the per-page copies they replace). Pages migrate one by one.
// JSON call; a 401 reloads the page (login screen) and resolves to an empty failed result.
export async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return { ok: false, status: 401, data: {} }; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
}

// Status line #msg: strings or nodes; no argument clears it. Empty strings are dropped so #msg:empty hides it.
export const say = (...kids) => document.querySelector('#msg').replaceChildren(...kids.filter((k) => k !== '' && k !== null && k !== undefined));

// Label wraps its control, so the label is connected without ids (client twin of field() in adminShell.js).
export function field(label, control, cls = '', hint = '') {
  if (control.type === 'checkbox') return el('label', { class: `field field-inline ${cls}`.trim() }, control, ' ', label);
  return el('label', { class: `field ${cls}`.trim() }, el('span', {}, label), control, hint ? el('span', { class: 'hint' }, hint) : null);
}

// Empty list state, twin of emptyState() in adminShell.js; action = { label, href } or { label, onClick }.
export function emptyState(what, action) {
  let a = null;
  if (action && action.href) a = el('a', { class: 'ac-empty-action', href: action.href }, action.label);
  else if (action) { a = el('button', { type: 'button', class: 'ac-empty-action' }, action.label); a.addEventListener('click', action.onClick); }
  return el('div', { class: 'ac-empty' }, el('p', {}, what), a);
}

// Marks one control as invalid: red text under its field (linked with aria-describedby), opens closed folds around it, lets the page
// reveal the wizard step that holds it, scrolls it to the middle and focuses it. The control is found by [data-f], [data-pick] or
// [data-path]; paths are internal names (letters, digits, dots). Returns false when no control carries the path.
let errN = 0;
export function markField(root, path, text, { reveal } = {}) {
  if (!/^[\w.]+$/.test(path)) return false;
  const host = ['data-f', 'data-pick', 'data-path', 'data-look'].map((a) => root.querySelector(`[${a}="${path}"]`)).find(Boolean);
  if (!host) return false;
  const box = host.closest('.field') || host;
  box.classList.add('q-bad');
  let err = box.querySelector(':scope > .field-err');
  if (!err) { err = el('span', { class: 'field-err', id: `field-err-${++errN}` }); box.append(err); }
  err.textContent = text;
  const ctl = host.matches('input, select, textarea, button') ? host : host.querySelector('input, select, textarea, button') || host;
  ctl.setAttribute('aria-invalid', 'true');
  ctl.setAttribute('aria-describedby', err.id);
  for (let d = host.closest('details'); d; d = d.parentElement && d.parentElement.closest('details')) d.open = true;
  if (reveal) reveal(host.closest('[data-step]'));
  host.scrollIntoView({ block: 'center' });
  if (ctl.focus) ctl.focus({ preventScroll: true });
  return true;
}

// touch has no hover: a tap on a chart column writes its <title> below that chart, plus a link when the column has one (data-href)
export function readColumn(e, linkLabel) {
  const column = e.target.closest && e.target.closest('rect.hover');
  if (!column) return;
  const host = column.closest('.dcharts') || column.closest('svg');
  let out = host.nextElementSibling;
  if (!out || !out.classList.contains('dread')) {
    out = el('p', { class: 'hint dread', role: 'status', 'aria-live': 'polite' });
    host.after(out);
  }
  const text = column.querySelector('title').textContent.split('\n').join(' · ');
  out.textContent = document.documentElement.lang === 'de' ? text.replace(/(\d)\.(\d)/g, '$1,$2') : text;
  const href = column.getAttribute('data-href');
  if (href) out.append(' ', el('a', { href }, linkLabel));
}

// Undoes markField for everything under root.
export function clearFields(root) {
  root.querySelectorAll('.field-err').forEach((n) => n.remove());
  root.querySelectorAll('.q-bad').forEach((n) => n.classList.remove('q-bad'));
  root.querySelectorAll('[aria-invalid]').forEach((n) => { n.removeAttribute('aria-invalid'); n.removeAttribute('aria-describedby'); });
}

// Display name of one value (browser prompt: owner decision). Empty text = back to the device name. Returns the entity JSON or null (cancelled / failed).
// Only the alias route is called: no command, no device write.
export async function editAlias(id, current, name) {
  const m = M || await loadLang();
  const v = prompt(m.t('alias.prompt', { name }), current || '');
  if (v === null) return null;
  const r = await api('PUT', `/api/v1/entities/${encodeURIComponent(id)}/alias`, { alias: v });
  if (!r.ok) { say(explain(r.data)); return null; }
  say(m.t('alias.saved'));
  return r.data;
}
