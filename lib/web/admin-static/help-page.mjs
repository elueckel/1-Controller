// /help: searchable topic list, full text of the selected topic (#<id> deep link). textContent only.
import { el, loadLang } from './ui.mjs';
import { index, ready, entryText, known, renderEntry } from './help.mjs';

await ready(true);
const q = document.querySelector('#ac-help-q');
const list = document.querySelector('#ac-help-list');
const detail = document.querySelector('#ac-help-detail');
const t = await loadLang();

// group = the nav group of the page the entry belongs to (from the page.<group>.<page> entries)
const groupOfPage = {};
for (const id of Object.keys(index)) { const m = /^page\.(\w+)\.\w+$/.exec(id); if (m) groupOfPage[index[id].page] = m[1]; }
const groupOf = (id) => groupOfPage[index[id].page] || 'help';
const groupLabel = (g) => t.t(g === 'help' ? 'help.group.help' : `nav.${g}`);

function show(id) {
  const body = renderEntry(id, (r) => { location.hash = r; });
  detail.replaceChildren(...body);
}
function draw() {
  const needle = q.value.trim().toLowerCase();
  const groups = new Map();
  for (const id of Object.keys(index)) {
    if (id === 'page.unknown') continue;
    const e = entryText(id);
    if (needle && !`${e.title} ${e.short} ${e.long}`.toLowerCase().includes(needle)) continue;
    const g = groupOf(id);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(e);
  }
  list.replaceChildren();
  if (!groups.size) { list.append(el('li', { class: 'empty' }, t.t('help.noResults'))); return; }
  for (const [g, items] of groups) {
    list.append(el('li', { class: 'ac-help-grp' }, el('strong', {}, groupLabel(g)), el('ul', {}, items.map((e) => el('li', {}, el('a', { href: `#${e.id}` }, e.title), el('span', { class: 'hint' }, e.short))))));
  }
}
const fromHash = () => { const id = decodeURIComponent(location.hash.slice(1)); if (id) show(known(id)); };
q.addEventListener('input', draw);
addEventListener('hashchange', fromHash);
draw();
fromHash();
