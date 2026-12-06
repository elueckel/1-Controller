// Weather source picker shared by /climate and /warnings. No imports and no DOM work at load (tests import climate.mjs under node).
// inp = {groups:[{source, options:[{id,name,value,unit,unsupported}]}], selected}; I = {t, fmtNumber}.
export function sourceOptions(inp, { t, fmtNumber }) {
  const groups = [];
  const missing = [];
  for (const g of inp.groups) {
    if (!g.options.length) { missing.push(g.source); continue; }
    groups.push({
      source: g.source,
      label: t(`warnings.source.${g.source}`),
      options: g.options.map((o) => ({
        value: o.id,
        text: g.source === 'forecast' && (o.value === null || o.unsupported) ? `${o.name} ${t('warnings.source.unsupported')}`
          : o.value === null ? o.name : `${o.name} (${fmtNumber(o.value)}${o.unit ? ` ${o.unit}` : ''})`,
      })),
    });
  }
  // a chosen source that is not offered right now stays selectable, so a save does not silently drop it
  const offered = groups.some((g) => g.options.some((o) => o.value === inp.selected));
  return { groups, missing, gone: inp.selected && !offered ? { value: inp.selected, text: t('warnings.source.gone') } : null };
}

// fills a <select>; returns the sources without options
export function fillSourceSelect(sel, inp, I) {
  const { groups, missing, gone } = sourceOptions(inp, I);
  sel.replaceChildren(new Option(I.t('warnings.source.none'), ''), ...groups.map((g) => {
    const og = document.createElement('optgroup');
    og.label = g.label;
    og.append(...g.options.map((o) => new Option(o.text, o.value)));
    return og;
  }));
  if (gone) sel.append(new Option(gone.text, gone.value));
  sel.value = inp.selected || '';
  return missing;
}
