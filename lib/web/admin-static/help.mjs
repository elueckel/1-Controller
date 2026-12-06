// Admin help: a click on any [data-help] element opens a small popover (title + short text); "More" opens the drawer with the long text.
// Texts come from the catalogue (help.<id>.title/short/long), placeholders from /api/v1/admin/help-context (non-secret values only). textContent only.
import INDEX from '/app/help-index.mjs';
import { el, loadLang } from './ui.mjs';

export const index = INDEX;
const PLACEHOLDERS = ['userAppUrl', 'backupAt', 'retentionDays', 'smbTarget', 'timeZone', 'version'];
let M = null;
let ctx = {};

// refresh=true re-reads the context (drawer and help page); the popover only needs the catalogue
export async function ready(refresh = false) {
  if (!M) M = await loadLang();
  if (refresh || !ready.done) {
    ready.done = true;
    try { const r = await fetch('/api/v1/admin/help-context'); ctx = r.ok ? await r.json() : {}; } catch { ctx = {}; }
  }
}

const val = (k) => {
  const v = ctx[k];
  if (k === 'backupAt' && v) return M.fmtDateTime(v, ctx.timeZone || 'Europe/Berlin');
  return v === undefined || v === null || v === '' ? M.t('help.none') : String(v);
};
const fill = (s) => s.replace(/\{(\w+)\}/g, (m, k) => (PLACEHOLDERS.includes(k) ? val(k) : m));

// Unknown ids fall back to the generic page entry.
export const known = (id) => (Object.hasOwn(INDEX, id) ? id : 'page.unknown');
export function entryText(id) {
  const k = known(id);
  const g = (p) => M.t(`help.${k}.${p}`);
  return { id: k, title: g('title'), short: fill(g('short')), long: fill(g('long')), related: (INDEX[k].related || []).filter((r) => Object.hasOwn(INDEX, r)) };
}

// title, long text and related-topic buttons as DOM nodes (drawer and help page share it)
export function renderEntry(id, onPick) {
  const e = entryText(id);
  const rel = e.related.map((r) => el('button', { type: 'button', class: 'ac-help-rel', 'data-topic': r }, M.t(`help.${r}.title`)));
  for (const b of rel) b.addEventListener('click', () => onPick(b.dataset.topic));
  // a flat array of nodes, never null: callers spread it into replaceChildren (an array passed as one argument is stringified)
  return [el('h2', { tabindex: '-1' }, e.title), el('p', { class: 'ac-help-long' }, e.long), ...(rel.length ? [el('div', { class: 'ac-help-related' }, el('h3', {}, M.t('help.related')), rel)] : [])];
}

// --- popover ---
const native = typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';
let pop = null;
const hidePop = () => { if (!pop) return; if (native) { try { pop.hidePopover(); } catch { /* already closed */ } } else pop.hidden = true; };

function openPop(id, anchor) {
  const e = entryText(id);
  if (!pop) {
    pop = el('div', { id: 'ac-pop', class: 'ac-pop', role: 'dialog', popover: native ? 'auto' : false, hidden: native ? false : true });
    document.body.append(pop);
  }
  const more = el('button', { type: 'button', class: 'ac-pop-more' }, M.t('help.more'));
  more.addEventListener('click', () => { hidePop(); openDrawer(e.id, anchor); });
  pop.setAttribute('aria-label', e.title);
  pop.replaceChildren(el('strong', {}, e.title), el('p', {}, e.short), more);
  if (native) pop.showPopover(); else pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  pop.style.top = `${Math.min(r.bottom + 6, innerHeight - pop.offsetHeight - 8)}px`;
  pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8))}px`;
  more.focus();
}

// --- drawer ---
let drawer = null;
let opener = null;
const drawerOpen = () => drawer && !drawer.hidden;
export function closeDrawer() {
  if (!drawerOpen()) return;
  drawer.hidden = true;
  if (opener && opener.isConnected) opener.focus();
  opener = null;
}

export async function openDrawer(id, from) {
  await ready(true);
  if (!drawerOpen()) opener = from || document.activeElement;
  if (!drawer) {
    drawer = el('aside', { id: 'ac-help', class: 'ac-drawer', hidden: true, 'aria-label': M.t('help.drawer') });
    document.body.append(drawer);
  }
  const close = el('button', { type: 'button', class: 'ac-drawer-close', 'aria-label': M.t('help.close') }, '×');
  close.addEventListener('click', closeDrawer);
  const body = renderEntry(id, (r) => openDrawer(r));
  const full = el('a', { class: 'ac-help-all', href: `/help#${known(id)}` }, M.t('help.fullPage'));
  drawer.replaceChildren(close, ...body, full);
  drawer.hidden = false;
  body[0].focus();
}

document.addEventListener('click', async (e) => {
  // only the "?" buttons open help: cards (section[data-help]) carry the id as page context, so a click on a field inside one must not open the popover and steal focus
  const b = e.target instanceof Element && e.target.closest('button[data-help], a[data-help], summary[data-help]');
  if (!b) return;
  e.preventDefault();
  await ready();
  openPop(known(b.dataset.help), b);
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (pop && !native && !pop.hidden) pop.hidden = true; // native popovers close themselves
  else if (drawerOpen()) closeDrawer();
});
