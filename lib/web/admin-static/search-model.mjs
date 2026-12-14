// Quick search model: pure, no DOM, no imports. Entries come from the rail links and the help index; texts from the catalogue.
// ponytail: 'ae' typed for 'ä' is not handled (only the accent itself is stripped); add an alias in keywords if users need it.
export const norm = (s) => String(s || '').toLowerCase().replace(/ß/g, 'ss').normalize('NFD').replace(/[̀-ͯ]/g, '');

// pages [{href,label,group}] in rail order; index = help-index; t(key) returns '' if missing; helpLabel = label of /help
export function buildEntries({ pages, index, t, helpLabel }) {
  const txt = (id) => ({ title: t(`help.${id}.title`), kw: t(`help.${id}.keywords`), short: t(`help.${id}.short`), long: t(`help.${id}.long`) });
  const mk = (kind, href, title, where, e) => ({ kind, href, title, where, f: { title: norm(title), words: norm(e.words || ''), kw: norm(e.kw), short: norm(e.short), long: norm(e.long) } });
  const byHref = new Map(pages.map((p) => [p.href, { p, words: [], kw: [], short: [], long: [] }]));
  const out = [];
  for (const [id, e] of Object.entries(index)) {
    if (id === 'page.unknown' || id === 'page.help') continue;
    const x = txt(id);
    const own = id.startsWith('page.') && byHref.get(e.page);
    if (own) { own.words.push(x.title); own.kw.push(x.kw); own.short.push(x.short); own.long.push(x.long); continue; }
    const rail = byHref.get(e.page);
    const href = e.page === '/help' ? `/help#${id}` : e.page + (e.anchor ? `#${e.anchor}` : '');
    out.push(mk('setting', href, x.title, rail ? rail.p.label : helpLabel, x));
  }
  const pageEntries = pages.map((p) => { const a = byHref.get(p.href); return mk('page', p.href, p.label, p.group, { words: a.words.join(' '), kw: a.kw.join(' '), short: a.short.join(' '), long: a.long.join(' ') }); });
  return [...pageEntries, ...out];
}

const words = (s) => s.split(/[^a-z0-9]+/).filter(Boolean);
function score(f, term) {
  const tw = words(`${f.title} ${f.words}`);
  if (tw.includes(term)) return 8;
  if (tw.some((w) => w.startsWith(term))) return 6;
  if (f.kw.includes(term)) return 5;
  if (f.title.includes(term)) return 4;
  if (f.short.includes(term)) return 2;
  return f.long.includes(term) ? 1 : 0;
}

export function find(entries, q, max = 8) {
  const terms = norm(q).split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const hits = [];
  entries.forEach((e, i) => {
    let s = 0;
    for (const t of terms) { const v = score(e.f, t); if (!v) return; s += v; }
    hits.push({ e, s: s + (e.kind === 'page' ? 0.5 : 0), i });
  });
  return hits.sort((a, b) => b.s - a.s || a.i - b.i).slice(0, max).map((h) => h.e);
}
