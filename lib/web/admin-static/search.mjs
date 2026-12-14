// Quick search in the rail: finds pages and settings by title, keyword and help text. Browser only, no request, navigation only. textContent only.
import { index } from './help.mjs';
import { el, loadLang } from './ui.mjs';
import { buildEntries, find } from './search-model.mjs';

const input = document.getElementById('ac-search');
const list = document.getElementById('ac-search-list');
if (input && list) {
  let M = null;
  let entries = null;
  let opts = [];
  let cur = -1;
  const box = input.closest('.ac-search');

  async function load() {
    if (entries) return;
    M = await loadLang();
    const pages = [...document.querySelectorAll('#ac-rail nav a.navitem')].map((a) => ({ href: a.getAttribute('href'), label: a.textContent, group: a.closest('.grpbox').querySelector('.grp').textContent }));
    entries = buildEntries({ pages, index, t: (k) => { const v = M.t(k); return v === k ? '' : v; }, helpLabel: M.t('shell.help') });
  }

  const open = (on) => { list.hidden = !on; input.setAttribute('aria-expanded', String(on)); if (!on) { cur = -1; input.removeAttribute('aria-activedescendant'); } };
  const mark = (i) => {
    opts.forEach((o, n) => o.setAttribute('aria-selected', String(n === i)));
    cur = i;
    if (i >= 0) { input.setAttribute('aria-activedescendant', opts[i].id); opts[i].scrollIntoView({ block: 'nearest' }); } else input.removeAttribute('aria-activedescendant');
  };
  const go = (href) => location.assign(href); // ponytail: the same hash on the same page does nothing

  function render() {
    const hits = find(entries, input.value);
    opts = [];
    if (!input.value.trim()) { list.replaceChildren(); open(false); return; }
    if (!hits.length) {
      list.replaceChildren(el('div', { class: 'sr-none', role: 'presentation' }, M.t('shell.searchNone'), ' ', el('a', { href: '/help' }, M.t('shell.help'))));
      open(true);
      return;
    }
    const nodes = [];
    for (const [kind, label] of [['page', 'shell.searchPages'], ['setting', 'shell.searchSettings']]) {
      const g = hits.filter((h) => h.kind === kind);
      if (!g.length) continue;
      const hid = `ac-sr-h-${kind}`;
      const rows = g.map((h) => {
        const o = el('div', { role: 'option', id: `ac-sr-${opts.length}`, 'aria-selected': 'false', 'data-href': h.href }, h.title, el('span', { class: 'sr-where hint' }, h.where));
        opts.push(o);
        return o;
      });
      nodes.push(el('div', { role: 'group', 'aria-labelledby': hid }, el('div', { id: hid, class: 'sr-grp', role: 'presentation' }, M.t(label)), rows));
    }
    list.replaceChildren(...nodes);
    open(true);
    mark(0);
  }

  input.addEventListener('input', async () => { await load(); render(); });
  input.addEventListener('focus', load);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!opts.length || list.hidden) return;
      e.preventDefault();
      mark((cur + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length);
    } else if (e.key === 'Enter') {
      const o = opts[cur >= 0 ? cur : 0];
      if (o && !list.hidden) { e.preventDefault(); go(o.dataset.href); }
    } else if (e.key === 'Escape') {
      if (!list.hidden) { open(false); e.stopPropagation(); } else if (input.value) { input.value = ''; e.stopPropagation(); }
    }
  });
  list.addEventListener('mousedown', (e) => { if (e.target.closest('[role=option]')) e.preventDefault(); });
  list.addEventListener('click', (e) => { const o = e.target.closest('[role=option]'); if (o) go(o.dataset.href); });
  box.addEventListener('focusout', (e) => { if (!box.contains(e.relatedTarget)) open(false); });
  input.addEventListener('focus', () => { if (opts.length) open(true); });

  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input, textarea, select, [contenteditable]')) return;
    e.preventDefault();
    const rail = document.getElementById('ac-rail');
    if (rail && getComputedStyle(rail).visibility === 'hidden') document.querySelector('[data-shell=menu]').click();
    input.focus();
  });
}
