// Shared device picker dialog (<dialog id="ac-picker" class="ac-pk">, built here, appended inside the .ac root) and the chip field built on it.
// Search, group by, live values, in-use marks, 500-row cap, arrow keys. Single mode resolves with the picked id, multi mode with an array
// (only after "Übernehmen"); both resolve null when closed otherwise. Text only through textContent.
import { pickList } from './rules-model.mjs';
import { icon, emptyState } from './ui.mjs';
import { t, tn } from '../app/i18n.mjs'; // the catalogue is set by the page module (loadLang) before a picker opens

// ponytail: DOM wird pro Tastendruck neu gebaut; bei mehr als 500 Treffern debouncen/virtualisieren
export const PICKER_LIMIT = 500;

// icon by capability; state word translated from the catalogue (the registry text is English), anything else shown as is
const ICON = { switch: 'light', dimmer: 'light', colour: 'light', shutter: 'blind', setpoint: 'heat', temperature: 'thermo', lock: 'lock', scene: 'scene', variable: 'value', contact: 'window', door: 'window', battery: 'battery', button: 'bell', alarm: 'bell', power: 'power', energy: 'energy' };
const word = (txt) => { const k = `val.${String(txt).toLowerCase()}`; const v = t(k); return v === k ? txt : v; };
const stateBadge = (it) => {
  if (!it.available) return h('span', { class: 'pk-badge na' }, t('rules.ui.pk.unavailable'));
  if (!it.text || it.text === '—') return null;
  if (['switch', 'dimmer', 'colour'].includes(it.cap)) {
    const off = /^off$/i.test(it.text);
    return h('span', { class: `pk-badge ${off ? 'off' : 'on'}` }, off || /^on$/i.test(it.text) ? word(it.text) : it.text.replace(/(\d) %/, '$1%'));
  }
  return h('span', { class: 'pk-badge' }, it.text);
};
// brand names are not translated; only the Hue group has its own heading ("Hue-Lampen und -Geräte")
const BRAND = { hm: 'Homematic', hue: 'Hue', shelly: 'Shelly', sigenergy: 'Sigenergy', ecowitt: 'Ecowitt', wunderground: 'Wunderground' };
export const connName = (c) => (c === 'hue-scenes' ? t('rules.ui.pk.conn.hueScenes') : c === 'hue' ? t('rules.ui.pk.conn.hue') : ['derived', 'climate', 'forecast'].includes(c) ? t(`rules.ui.pk.conn.${c}`) : BRAND[c] || c);
const connTag = (c) => (c && c !== 'hm' ? BRAND[c] || null : null);
// capability names come from cap.*, the room sentinel 'No room' of the model is shown translated
// device type as text: catalogue entry for the type key, else the raw model, else nothing (never invented)
export const typeName = (e) => { const k = e.typeKey ? `devtype.${e.typeKey}` : ''; const v = k ? t(k) : ''; return v && v !== k ? v : e.model || ''; };
export const capName = (c) => { const k = `cap.${c}`; const v = t(k); return v === k ? c : v; };
const h = (tag, attrs = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  el.append(...kids.flat().filter((x) => x != null && x !== false));
  return el;
};


const root = () => document.querySelector('.ac') || document.body;
let dlg = null;
const q = (sel) => dlg.querySelector(sel);

function ensureDialog() {
  if (dlg && dlg.isConnected) return dlg;
  dlg = h('dialog', { id: 'ac-picker', class: 'ac-pk', 'aria-labelledby': 'ac-pk-h' },
    h('div', { class: 'rd-pk-head' }, h('h3', { id: 'ac-pk-h' }, t('rules.ui.pickDevice')), h('button', { type: 'button', class: 'pk-close' }, t('rules.ui.close'))),
    h('div', { class: 'rd-pk-tools' },
      h('div', { class: 'pk-f grow' }, h('label', { class: 'sr-only', for: 'ac-pk-q' }, t('rules.ui.pkSearch')), h('input', { type: 'search', id: 'ac-pk-q', class: 'pk-q', placeholder: t('rules.ui.pkPlaceholder') })),
      h('div', { class: 'pk-f' }, h('label', { for: 'ac-pk-by' }, t('rules.ui.groupBy')), h('select', { id: 'ac-pk-by', class: 'pk-by' },
        h('option', { value: 'room' }, t('rules.ui.byRoom')), h('option', { value: 'type' }, t('rules.ui.byType')), h('option', { value: 'connector' }, t('rules.ui.byConnector')))),
      h('label', { class: 'pk-opt pk-hintall' }, h('input', { type: 'checkbox', class: 'pk-all' }), ' ', t('rules.ui.showAll')),
      h('label', { class: 'pk-opt' }, h('input', { type: 'checkbox', class: 'pk-avail' }), ' ', t('rules.ui.pk.onlyAvailable')),
      h('label', { class: 'pk-opt pk-hidebox', hidden: true }, h('input', { type: 'checkbox', class: 'pk-showhid' }), ' ', h('span', { class: 'pk-hidelabel' }))),
    h('div', { class: 'rd-pk-meta' }, h('p', { class: 'pk-note' }), h('p', { class: 'pk-count', role: 'status' })),
    h('div', { class: 'pk-list' }),
    h('div', { class: 'pk-foot' }, h('span', { class: 'pk-sel', role: 'status' }), h('span', { class: 'pk-grow' }),
      h('button', { type: 'button', class: 'pk-cancel' }, t('rules.ui.pk.cancel')), h('button', { type: 'button', class: 'primary pk-done' }, t('rules.ui.pk.done', { n: 0 }))));
  root().append(dlg);
  return dlg;
}

// entities: registry list; extra: [{id,label,room,capability,text}] (groups, variables); caps: hard filter; hint: soft capability filter;
// note: where the pick will land; used: Set of ids already in the rule; current: id to mark;
// multi: toggle several, selected: ids preset, max: upper bound of the selection, onlyAvailable: start with "Nur erreichbare" ticked,
// hide: Set of ids left out of the list until the box labelled hideLabel is ticked, usedLabel: text of the in-use tag (default "in Verwendung")
export function openPicker({ title, entities, extra = [], caps, hint, note = '', link, used = new Set(), current = '', multi = false, selected = [], max = Infinity, onlyAvailable = false, hide = new Set(), hideLabel = '', usedLabel = '' }) {
  ensureDialog();
  entities = entities.map((e) => (e.typeText === undefined ? { ...e, typeText: typeName(e) } : e));
  const list = q('.pk-list');
  return new Promise((resolve) => {
    const ac = new AbortController();
    const on = (el, type, fn) => el.addEventListener(type, fn, { signal: ac.signal });
    let picked = null;
    const sel = new Set(selected);
    q('#ac-pk-h').textContent = title;
    q('.pk-note').textContent = note;
    if (link) q('.pk-note').append(note ? ' ' : '', h('a', { href: link.href }, link.text)); // set-up link when e.g. there are no groups yet
    q('.pk-hintall').hidden = !(hint && hint.length);
    q('.pk-all').checked = false;
    q('.pk-avail').checked = onlyAvailable;
    q('.pk-hidebox').hidden = !hide.size;
    q('.pk-showhid').checked = false;
    q('.pk-hidelabel').textContent = hideLabel;
    q('.pk-q').value = '';
    q('.pk-foot').hidden = !multi;
    const items = () => [...list.querySelectorAll('button')];
    const groupName = (n) => { const by = q('.pk-by').value; return by === 'connector' ? connName(n) : n === 'No room' ? t('rules.ui.noRoom') : by === 'type' ? capName(n) : n; };
    const foot = () => {
      q('.pk-sel').textContent = Number.isFinite(max) && sel.size >= max ? `${t('rules.ui.pk.selected', { n: sel.size })} · ${t('rules.ui.pk.max', { n: max })}` : t('rules.ui.pk.selected', { n: sel.size });
      q('.pk-done').textContent = t('rules.ui.pk.done', { n: sel.size });
    };
    const paint = () => {
      const keep = (x) => !hide.has(x.id) || q('.pk-showhid').checked;
      const r = pickList(entities.filter(keep), { q: q('.pk-q').value, caps, hint, all: q('.pk-all').checked, by: q('.pk-by').value, used, limit: PICKER_LIMIT, extra: extra.filter(keep), onlyAvailable: q('.pk-avail').checked });
      q('.pk-count').textContent = !r.total ? t('rules.ui.pk.none') : r.total > r.shown ? t('rules.ui.pk.some', { shown: r.shown, total: r.total }) : tn('rules.ui.pk.match', r.total);
      if (!r.groups.length) { list.replaceChildren(emptyState(t('rules.ui.pk.none'))); return; }
      list.replaceChildren(...r.groups.map((g) => h('section', { 'aria-label': groupName(g.name) }, h('h4', { class: 'rd-pk-g' }, groupName(g.name), ' ', h('span', { class: 'n' }, `· ${g.items.length}`)),
        g.items.map((it) => h('button', { type: 'button', class: `pickitem${!multi && it.id === current ? ' cur' : ''}`, 'data-id': it.id, 'aria-current': !multi && it.id === current ? 'true' : null, 'aria-pressed': multi ? String(sel.has(it.id)) : null, disabled: multi && !sel.has(it.id) && sel.size >= max },
          h('span', { class: 'pk-ic' }, icon(ICON[it.cap] || 'value', 18)),
          h('span', { class: 'pk-main' }, h('span', { class: 'pk-name' }, it.label),
            h('span', { class: 'pk-sub' }, [it.label !== it.name ? t('alias.original', { name: it.name }) : '', it.room === 'No room' ? t('rules.ui.noRoom') : it.room, capName(it.cat || it.cap), it.type].filter(Boolean).join(' · '))),
          h('span', { class: 'pk-side' }, connTag(it.connector) && h('span', { class: 'pk-conn' }, connTag(it.connector)), it.used && h('span', { class: 'rd-tag' }, usedLabel || t('rules.ui.pk.inUse')), stateBadge(it)))))));
    };
    on(q('.pk-q'), 'input', paint);
    on(q('.pk-by'), 'change', paint);
    on(q('.pk-all'), 'change', paint);
    on(q('.pk-avail'), 'change', paint);
    on(q('.pk-showhid'), 'change', paint);
    on(q('.pk-close'), 'click', () => dlg.close());
    on(q('.pk-cancel'), 'click', () => dlg.close());
    on(q('.pk-done'), 'click', () => { picked = [...sel]; dlg.close(); });
    on(list, 'click', (ev) => {
      const b = ev.target.closest('button[data-id]');
      if (!b) return;
      if (!multi) { picked = b.dataset.id; dlg.close(); return; }
      const id = b.dataset.id;
      if (sel.has(id)) sel.delete(id); else if (sel.size < max) sel.add(id);
      const keep = id; // repaint changes the disabled state of the others; keep the focus on the toggled row
      paint(); foot();
      const again = items().find((x) => x.dataset.id === keep);
      if (again) again.focus();
    });
    on(dlg, 'click', (ev) => { if (ev.target === dlg) dlg.close(); });
    on(dlg, 'keydown', (ev) => {
      const all = items().filter((x) => !x.disabled);
      const at = all.indexOf(document.activeElement);
      const to = { ArrowDown: at < 0 ? 0 : Math.min(at + 1, all.length - 1), ArrowUp: at - 1, Home: at >= 0 ? 0 : undefined, End: at >= 0 ? all.length - 1 : undefined }[ev.key];
      if (to === undefined || !all.length) return;
      ev.preventDefault();
      if (to < 0) q('.pk-q').focus(); else all[to].focus();
    });
    on(dlg, 'close', () => { ac.abort(); resolve(picked); }); // Esc fires close as well
    paint(); foot();
    dlg.showModal();
    q('.pk-q').focus();
  });
}

// Chip field: host is the server-rendered div[data-pick]; it gets chips (icon, name, room, tag, warn state, remove button) and an add button.
// opts: {entities, extra, caps, hint, min, max, title, addLabel, missingLabel, ids, onChange(ids)}; returns {get, set, setData}.
export function pickField(host, opts) {
  let ids = [...(opts.ids || [])];
  let data = { entities: opts.entities || [], extra: opts.extra || [] };
  const lookup = () => new Map(pickList(data.entities, { extra: data.extra, limit: Infinity }).groups.flatMap((g) => g.items).map((r) => [r.id, r]));
  const chips = h('ul', { class: 'chips pk-chips' });
  const add = h('button', { type: 'button', class: 'pk-add' }, opts.addLabel || t('rules.ui.pickDevice'));
  const set = (next, quiet) => { ids = [...next]; paint(); if (!quiet && opts.onChange) opts.onChange([...ids]); };
  function paint() {
    const m = lookup();
    chips.replaceChildren(...ids.map((id) => {
      const r = m.get(id);
      const warn = !r ? opts.missingLabel || t('rules.ui.pk.unavailable') : !r.available ? t('rules.ui.pk.unavailable') : '';
      const name = r ? r.label : id;
      return h('li', { class: `pk-chip${warn ? ' warn' : ''}`, 'data-id': id }, icon(ICON[r && r.cap] || 'value', 16), h('span', { class: 'pk-name' }, name),
        r && r.room && r.room !== 'No room' && h('span', { class: 'pk-sub' }, r.room), r && connTag(r.connector) && h('span', { class: 'pk-conn' }, connTag(r.connector)), warn && h('span', { class: 'pk-badge na' }, warn),
        h('button', { type: 'button', class: 'pk-x', 'aria-label': t('aria.remove', { name }) }, '×'));
    }));
    add.disabled = ids.length >= (opts.max || Infinity) && opts.max > 1;
  }
  chips.addEventListener('click', (ev) => { const b = ev.target.closest('.pk-x'); if (b) set(ids.filter((x) => x !== b.closest('li').dataset.id)); });
  add.addEventListener('click', async () => {
    const multi = (opts.max || 1) > 1;
    const r = await openPicker({ title: opts.title || add.textContent, entities: data.entities, extra: data.extra, caps: opts.caps, hint: opts.hint, multi, selected: ids, max: opts.max, current: ids[0] || '', onlyAvailable: true });
    if (r === null) return;
    set(multi ? r : [r]);
  });
  host.replaceChildren(chips, add);
  paint();
  return { get: () => [...ids], set, setData: (d) => { data = { entities: d.entities || [], extra: d.extra || [] }; paint(); } };
}
