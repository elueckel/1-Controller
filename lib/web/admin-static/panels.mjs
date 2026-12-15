// /panels (and /people, same module): page strip, page editor (lists, add-tile form, drag and drop, inert phone preview), people. textContent only (el() builds DOM), texts from the catalogue.
// Server stays the authority (validatePanel strict). The editor never publishes by itself and never changes draft.rooms.
import { el, icon, loadLang, markField, clearFields, field as uiField } from './ui.mjs';
import * as PM from './panels-model.mjs';

const I = await loadLang();
const { t, tn } = I;
let tz = 'UTC';
await fetch('/api/v1/status').then((r) => r.json()).then((x) => { if (x && x.timeZone) tz = x.timeZone; }).catch(() => {});
const $ = (s) => document.querySelector(s);
const D = JSON.parse($('#data').textContent);
const say = (text) => { $('#msg').textContent = text; };
const button = (text, label, fn, extra) => {
  const b = el('button', { type: 'button', 'aria-label': label, ...extra }, text);
  b.addEventListener('click', fn);
  return b;
};
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return null; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
}

const userUrl = (D.userHttps ? 'https://' : 'http://') + location.hostname + ':' + D.userPort + '/';
$('#userapp').href = userUrl;
$('#userurl').textContent = userUrl;

const maps = {
  entities: new Map(D.entities.map((e) => [e.id, e])),
  rules: new Map(D.rules.map((r) => [r.id, r])),
  automations: new Map(D.automations.map((r) => [r.id, r])),
  variables: new Map(D.variables.map((v) => [v.id, v])),
};
const capWord = (cap) => t('cap.' + cap);
let panels = [];
let cur = null; // {id, draft, published, dirty, changed}
let choices = []; // what #ttarget offers; option values are indexes into this list, never ids
let viewRole = 'user';

// ---- app pages: the chip strip (renderTabs) is the only page list; this keeps the empty state and the publish-all button in sync
function renderPanels() {
  $('#panels-empty').hidden = panels.length > 0;
  $('#publishall').hidden = !panels.some((p) => !p.published || p.dirty);
}

// ---- editor: lists
const who = (v) => t('shell.who.' + v);
const guestOf = (tile) => PM.guestBlocked(tile.link, maps.entities.get(tile.link.entityId), maps.rules.get(tile.link.ruleId));
let sel = null; // {list, i}: the tile the toolbar and Alt+arrows act on
let ed = null; // {list, i, tile}: working copy of the tile in the edit drawer; applied only with "Apply"
const BOX = { values: '#vlist', tiles: '#tlist' };
const announce = (text) => { $('#plive').textContent = text; say(text); };
const focusRow = (list, i) => { const n = $(BOX[list] + ' li[data-i="' + i + '"]'); if (n) n.focus(); };
const flt = () => ({ q: $('#tfq').value, room: $('#tfroom').value, kind: $('#tfkind').value });
const filtering = () => { const f = flt(); return Boolean(f.q.trim() || f.room || f.kind); };
function renderLists() {
  const f = flt();
  const on = filtering();
  const total = cur.draft.values.length + cur.draft.tiles.length;
  let shown = 0;
  for (const [key, id] of Object.entries(BOX)) {
    const ol = $(id);
    ol.textContent = '';
    const list = cur.draft[key];
    const rows = PM.filterTiles(list, maps, f);
    shown += rows.length;
    // i stays the ORIGINAL index (moves, edits and data-i address the unfiltered list)
    rows.forEach(({ tile, i }) => {
      const go = (j) => { cur.draft[key] = PM.moveTo(list, i, j); sel = { list: key, i: j }; cur.changed = true; closeEdit(); render(); focusRow(key, j); announce(t('panels.movedPos', { name: tile.label, pos: j + 1, n: list.length })); };
      const swap = (d) => () => go(i + d);
      const kids = [
        el('span', { class: 'grip', 'aria-hidden': 'true' }, '⋮⋮'), icon(tile.icon, 18),
        el('span', { class: 'tmain', title: PM.describe(tile, maps, t) }, el('span', { class: 'tl' }, tile.label + (tile.sub ? ' - ' + tile.sub : '')), el('span', { class: 'td' }, PM.describe(tile, maps, t))),
        el('span', { class: 'badge' }, who(tile.visibleTo)),
      ];
      if (tile.size) kids.push(el('span', { class: 'badge' }, t('panels.size.' + tile.size)));
      if (guestOf(tile)) kids.push(el('span', { class: 'badge lock' }, t('panels.noGuests')));
      const ent = maps.entities.get(tile.link.entityId);
      const across = () => {
        const r = PM.moveAcross(cur.draft, key, i, maps);
        if (r.error) { announce(t(r.error === 'max' ? 'panels.err.maxTiles' : 'panels.cannotValue', { n: PM.MAX_TILES, name: tile.label })); return; }
        cur.draft = r.draft; sel = { list: r.to, i: r.j }; cur.changed = true; closeEdit(); render(); focusRow(r.to, r.j);
        announce(t(r.to === 'tiles' ? 'panels.movedToTiles' : 'panels.movedToValues', { name: tile.label }));
      };
      if (key === 'values' && ent && ent.capability === 'lock') kids.push(el('span', { class: 'hint' }, t('panels.lockValueHint')));
      if (tile.link.type !== 'spacer') kids.push(button(t(key === 'values' ? 'panels.toTiles' : 'panels.toValues'), t(key === 'values' ? 'panels.toTilesLabel' : 'panels.toValuesLabel', { name: tile.label }), across));
      kids.push(
        button(t('panels.editBtn'), t('panels.editLabel', { name: tile.label }), () => openEdit(key, i)),
        button('↑', t('panels.upLabel', { name: tile.label }), swap(-1), { disabled: on || i === 0 }),
        button('↓', t('panels.downLabel', { name: tile.label }), swap(1), { disabled: on || i === list.length - 1 }),
        button('×', t('panels.removeLabel', { name: tile.label }), () => { list.splice(i, 1); sel = null; cur.changed = true; closeEdit(); render(); }));
      const li = el('li', { 'data-list': key, 'data-i': i, draggable: on ? null : 'true', tabindex: 0, class: sel && sel.list === key && sel.i === i ? 'sel' : null, 'aria-label': tile.label + ', ' + t('panels.rowHint') }, ...kids);
      li.addEventListener('click', (ev) => { if (ev.target.closest('button')) return; sel = { list: key, i }; renderLists(); renderTool(); focusRow(key, i); });
      li.addEventListener('keydown', (ev) => {
        if (ev.target !== li) return;
        if (ev.key === 'Enter') { ev.preventDefault(); openEdit(key, i); return; }
        if (!ev.altKey || !ev.key.startsWith('Arrow')) return;
        ev.preventDefault();
        if (on) { announce(t('panels.filter.noMove')); return; }
        const j = PM.moveTarget(i, list.length, ev.key);
        if (j < 0) announce(t('panels.cannotMove', { name: tile.label })); else go(j);
      });
      ol.append(li);
    });
    if (!list.length) ol.append(el('li', { class: 'empty', 'data-empty': key }, t('panels.noTiles')));
    else if (!rows.length) ol.append(el('li', { class: 'empty' }, t('panels.filter.none')));
  }
  $('#tfilter').hidden = total <= 8 && !on;
  $('#tcount').textContent = on ? t('panels.filter.count', { shown, total }) : '';
}
for (const id of ['#tfq', '#tfroom', '#tfkind']) $(id).addEventListener('input', () => { if (cur) { renderLists(); renderTool(); } });

// ---- editor: inert phone preview (div/span only; no ids, no commands)
function previewDraft() {
  if (!ed) return cur.draft;
  const c = PM.cleanTile(ed.tile).tile;
  return { ...cur.draft, [ed.list]: cur.draft[ed.list].map((x, k) => (k === ed.i ? c : x)) };
}
function renderPreview() {
  const vm = PM.previewVM(previewDraft(), maps, viewRole, t);
  const box = $('#ppreview');
  box.textContent = '';
  const at = (x) => ({ 'data-list': x.list, 'data-i': x.i, draggable: 'true' });
  const orb = (x) => el('span', { class: 'orb' }, icon(x.icon, 18));
  box.append(el('div', { class: 'ptitle' }, vm.name));
  if (vm.empty) { box.append(el('div', { class: 'pempty' }, t('panels.previewEmpty'))); return; }
  if (vm.hero) box.append(el('div', { class: 'hero', ...at(vm.hero) }, orb(vm.hero), el('span', { class: 'tl' }, vm.hero.label), el('span', { class: 'ts' }, vm.hero.state)));
  if (vm.pills.length) box.append(el('div', { class: 'pills' }, vm.pills.map((x) => el('span', { class: 'pill', ...at(x) }, x.label, ' · ', x.state))));
  if (vm.tiles.length) {
    box.append(el('div', { class: 'pgrid' }, vm.tiles.map((x) => (x.kind === 'spacer' ? el('div', { class: 'ptile pspacer span-' + x.span, ...at(x) }) : el('div', { class: 'ptile' + (x.span > 1 ? ' span-2' : '') + (ed && ed.list === x.list && ed.i === x.i ? ' editing' : ''), ...at(x) },
      orb(x), el('span', { class: 'tl' }, x.label), el('span', { class: 'ts' }, x.state), x.sub ? el('span', { class: 'tsub' }, x.sub) : null,
      x.big ? el('span', { class: 'pbig' }, t('panels.show.actual')) : null,
      x.extras.length ? el('span', { class: 'pextras' }, x.extras.map((e) => el('span', { class: 'pextra' }, e))) : null,
      x.acts.length ? el('span', { class: 'pacts' }, x.acts.map((a) => el('span', { class: 'pact' }, a))) : null,
      x.lock ? el('span', { class: 'lockbadge' }, icon('lock', 14)) : null)))));
  }
}

function renderState() {
  const p = $('#pstate');
  p.textContent = '';
  const live = Boolean(cur.published);
  p.append(live ? el('span', { class: 'badge live' }, t(cur.dirty ? 'panels.state.dirty' : 'panels.state.live')) : el('span', { class: 'badge draft' }, t('panels.badge.draft')), ' ');
  if (!live) p.append(t('panels.state.draft'));
  if (cur.changed || !cur.id) p.append(' · ', el('span', { class: 'unsaved' }, t('panels.unsaved')));
  $('#unpublish').hidden = !live;
  $('#publishhint').textContent = t(cur.id ? 'panels.publishHint' : 'panels.publishHintNew');
  const at = panels.findIndex((x) => x.id === cur.id);
  $('#pearlier').disabled = !cur.id || at <= 0;
  $('#plater').disabled = !cur.id || at < 0 || at >= panels.length - 1;
}
function render() { renderLists(); renderPreview(); renderState(); renderTabs(); renderTool(); renderPool(); }

// ---- editor: drag and drop (HTML5 DnD; the buttons, the move-to select and Alt+arrows are the keyboard and touch path)
// A drag is a pool entity (add) or a tile row/preview tile (reorder; onto a page tab = move to that page).
let drag = null;
const rowOf = (n) => (n && n.closest ? n.closest('[data-list][data-i]') : null);
const clearDrop = () => document.querySelectorAll('.drop').forEach((n) => n.classList.remove('drop'));
function addEntity(e, list, index) {
  if (!cur) return;
  const next = PM.dropInto(cur.draft, list, index, PM.tileForEntity(e, list, D.actions, t('panels.shutter.defaultLabel')));
  if (!next) { announce(t('panels.err.maxTiles', { n: PM.MAX_TILES })); return; }
  cur.draft = next;
  cur.changed = true;
  sel = { list, i: Math.min(Number.isInteger(index) ? index : Infinity, next[list].length - 1) };
  closeEdit();
  render();
  announce(t('panels.added', { name: e.name, page: cur.draft.name || t('panels.thisPage') }));
}
for (const [sel0, own] of [['#vlist', 'values'], ['#tlist', 'tiles'], ['#ppreview', null]]) {
  const box = $(sel0);
  const target = (ev) => { const row = rowOf(ev.target); const list = row ? row.dataset.list : own; return list ? { list, row } : null; };
  box.addEventListener('dragstart', (ev) => {
    const row = rowOf(ev.target);
    if (!row || !cur || filtering()) return;
    drag = { kind: 'tile', list: row.dataset.list, i: Number(row.dataset.i) };
    ev.dataTransfer.setData('text/plain', 'tile');
    ev.dataTransfer.effectAllowed = 'move';
    row.classList.add('dragging');
  });
  box.addEventListener('dragover', (ev) => {
    const to = target(ev);
    if (!drag || !to || (drag.kind === 'tile' && drag.list !== to.list)) return;
    ev.preventDefault();
    clearDrop();
    (to.row || box).classList.add('drop');
  });
  box.addEventListener('drop', (ev) => {
    const to = target(ev);
    const d = drag;
    drag = null;
    clearDrop();
    if (!d || !to || !cur || (d.kind === 'tile' && d.list !== to.list)) return;
    ev.preventDefault();
    const at = to.row ? Number(to.row.dataset.i) : undefined;
    if (d.kind === 'pool') { addEntity(d.ent, to.list, at); return; }
    const j = at === undefined ? cur.draft[d.list].length - 1 : at;
    if (j === d.i) return;
    cur.draft[d.list] = PM.moveTo(cur.draft[d.list], d.i, j);
    sel = { list: d.list, i: j };
    cur.changed = true;
    closeEdit();
    render();
    announce(t('panels.movedPos', { name: cur.draft[d.list][j].label, pos: j + 1, n: cur.draft[d.list].length }));
  });
  box.addEventListener('dragend', () => { drag = null; clearDrop(); document.querySelectorAll('.dragging').forEach((n) => n.classList.remove('dragging')); });
}

// ---- editor: page tabs (drop target for a tile = move to that page), move-to select
function renderTabs() {
  const box = $('#ptabs');
  box.textContent = '';
  const chip = (p, here, name, state, n) => {
    const kind = !state.published ? 'draft' : state.dirty ? 'dirty' : 'live';
    const label = t(kind === 'draft' ? 'panels.badge.draft' : kind === 'dirty' ? 'panels.badge.dirty' : 'panels.state.live');
    return el('button', { type: 'button', class: 'chip tab', 'data-page': p ? p.id : null, 'aria-pressed': String(here) },
      el('span', { class: 'tname' }, name), ' ', el('span', { class: 'badge ' + kind }, label), ' ', el('span', { class: 'tcount' }, tn('panels.nTiles', n)));
  };
  const count = (d) => (d.tiles || []).length + (d.values || []).length;
  for (const p of panels) {
    const here = Boolean(cur) && p.id === cur.id;
    const b = chip(p, here, here && cur.draft.name ? cur.draft.name : p.name, p, count(here ? cur.draft : p.draft));
    b.addEventListener('click', () => { if (!here) edit(p, { focus: false }); });
    b.addEventListener('dragover', (ev) => { if (drag && drag.kind === 'tile' && !here) { ev.preventDefault(); b.classList.add('drop'); } });
    b.addEventListener('dragleave', () => b.classList.remove('drop'));
    b.addEventListener('drop', (ev) => { ev.preventDefault(); const d = drag; drag = null; clearDrop(); if (d && d.kind === 'tile' && !here) moveToPage(d.list, d.i, p.id); });
    box.append(b);
  }
  // a page that is not saved yet has no entry in `panels`: show it as a draft chip so the strip never loses the current page
  if (cur && !cur.id) box.append(chip(null, true, cur.draft.name || t('panels.new'), { published: null }, count(cur.draft)));
}
function renderTool() {
  const tile = sel && cur && cur.draft[sel.list][sel.i];
  const targets = cur ? PM.pageTargets(panels, cur.id) : [];
  $('#ttool').hidden = !tile;
  $('#twho').textContent = tile ? t('panels.selected', { name: tile.label }) : '';
  const m = $('#mvto');
  m.textContent = '';
  for (const p of targets) m.append(el('option', { value: p.id }, p.name));
  $('#mvto').disabled = $('#mvgo').disabled = !tile || !targets.length;
}
// Cross-page move: the server moves by tile id, so unsaved work is saved first (as draft, never published).
async function moveToPage(list, i, toId) {
  const dest = panels.find((p) => p.id === toId);
  if (!cur || !dest || toId === cur.id || !cur.draft[list][i]) return;
  closeEdit();
  if (cur.changed || !cur.id || !cur.draft[list][i].id) {
    if (!(await saveDraft())) { announce(t('panels.moveSaveFirst')); return; }
  }
  const tile = cur.draft[list][i];
  const r = await api('POST', '/api/v1/panels-move', { tileId: tile.id, toPanelId: toId, list });
  if (!r) return;
  if (!r.ok) { announce(errText({ code: r.data.code, message: r.data.error || '' }) || t('panels.errFailed')); return; }
  cur.draft = r.data.from.draft;
  sel = null;
  await load();
  render();
  announce(t('panels.moved', { name: tile.label, page: dest.name }));
}
$('#mvgo').addEventListener('click', () => { if (sel && $('#mvto').value) moveToPage(sel.list, sel.i, $('#mvto').value); });

// ---- editor: device pool (type and room chips, search); drag onto a list, or press +
function renderPool() {
  const ul = $('#pool');
  ul.textContent = '';
  const pressed = (box, k) => { const b = $(box + ' [aria-pressed=true]'); return b ? b.dataset[k] : ''; };
  const items = PM.filterPool(D.entities, { room: pressed('#proom', 'room'), kind: pressed('#pkind', 'kind'), q: $('#poolq').value });
  const used = new Set(cur ? [...cur.draft.values, ...cur.draft.tiles].map((x) => x.link.entityId).filter(Boolean) : []);
  items.slice(0, 100).forEach((e, k) => {
    const add = () => {
      addEntity(e, PM.defaultsFor({ type: 'entity', capability: e.capability, name: e.name }, D.actions).place);
      // render() rebuilt the pool with the same filter, so the same index is the same device: keep keyboard focus on its button
      const r = $('#pool').children[k];
      if (r) { const b = r.querySelector('.padd'); if (b) b.focus(); }
    };
    const li = el('li', { draggable: 'true' }, el('span', { class: 'grip', 'aria-hidden': 'true' }, '⋮⋮'),
      el('span', { class: 'tmain' }, el('span', { class: 'tl' }, e.name), el('span', { class: 'td' }, [e.room, t('cap.' + e.capability), used.has(e.id) ? t('panels.placed') : ''].filter(Boolean).join(' · '))),
      button(t('panels.addRow'), t('panels.addLabel', { name: e.name }), add, { class: 'padd' }));
    li.addEventListener('dragstart', (ev) => { drag = { kind: 'pool', ent: e }; ev.dataTransfer.setData('text/plain', 'pool'); ev.dataTransfer.effectAllowed = 'copy'; });
    li.addEventListener('dragend', () => { drag = null; clearDrop(); });
    ul.append(li);
  });
  if (!items.length) ul.append(el('li', { class: 'empty' }, t('panels.poolEmpty')));
  else if (items.length > 100) ul.append(el('li', { class: 'empty' }, t('panels.poolMore', { n: items.length - 100 })));
}
for (const id of ['#proom', '#pkind']) $(id).addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (b) { pressOnly($(id), b); renderPool(); if (id === '#proom') fillTargets(); } });
$('#poolq').addEventListener('input', renderPool);

// ---- editor: tile edit drawer (label, sub, icon, who; quick actions for shutters; display for heating/entities)
const eerr = (text) => { $('#eerr').textContent = text || ''; };
const sec = () => PM.editSections(ed.tile, ed.list, maps.entities.get(ed.tile.link.entityId));
const field = (id, label, control) => el('div', { class: 'field' }, el('label', { for: id }, label), control);
function openEdit(list, i) {
  ed = { list, i, tile: JSON.parse(JSON.stringify(cur.draft[list][i])) };
  sel = { list, i };
  const tile = ed.tile;
  $('#tedit').hidden = false;
  $('#tedit-h').textContent = t('panels.editTile', { name: tile.label });
  $('#elabel').value = tile.label;
  $('#esub').value = tile.sub || '';
  $('#eicon').value = tile.icon;
  $('#evis').value = tile.visibleTo;
  const spacer = tile.link.type === 'spacer';
  $('#esize').value = tile.size || (spacer ? 'half' : '');
  $('#esize').options[0].disabled = spacer; // a spacer is never "automatic"
  $('#esize').closest('.field').hidden = list === 'values';
  for (const id of ['#esub', '#eicon']) $(id).closest('.field').hidden = spacer; // nothing shows
  const blocked = guestOf(tile);
  [...$('#evis').options].find((o) => o.value === 'everyone').disabled = blocked;
  $('#evishint').hidden = !blocked;
  eerr('');
  renderPasskey();
  renderEdit();
  renderLists();
  renderPreview();
  $('#elabel').focus();
  $('#tedit').scrollIntoView({ block: 'nearest' });
}
// Face ID flag sits on the lock itself (PUT at once, not publish-gated); scene/automation tiles only show a note
const flagged = new Set(D.passkeyLocks || []);
function renderPasskey() {
  const l = ed.tile.link;
  const ent = maps.entities.get(l.entityId);
  const isLock = (l.type === 'entity' || l.type === 'fixed') && Boolean(ent && ent.capability === 'lock');
  const rule = (l.type === 'scene' || l.type === 'automation') ? maps.rules.get(l.ruleId) : null;
  $('#epasskey').hidden = !isLock;
  $('#epasskeyon').checked = isLock && flagged.has(l.entityId);
  $('#elockact').hidden = !(isLock && ed.list === 'tiles');
  $('#elockactsel').value = l.action === 'toggle' ? 'toggle' : 'none';
  $('#elockhint').hidden = $('#elockactsel').value !== 'toggle';
  const latchOk = isLock && ed.list === 'tiles' && l.type === 'entity' && $('#elockactsel').value === 'toggle';
  $('#elatch').hidden = !latchOk;
  $('#elatchon').checked = latchOk && ed.tile.latch === true;
  const forced = Boolean(rule && (rule.unlockIds || []).some((id) => flagged.has(id)));
  $('#epasskeynote').hidden = !(rule && forced);
  // scene buttons: own confirm / Face ID flags (saved with the draft); a flagged lock in the rule forces Face ID anyway
  const scene = l.type === 'scene';
  $('#escene').hidden = !scene;
  $('#esceneconfirm').checked = scene && ed.tile.confirm === true;
  $('#escenepk').checked = scene && (ed.tile.passkey === true || forced);
  $('#escenepk').disabled = forced;
  $('#escenepkforced').hidden = !(scene && forced);
  $('#epasskeyhost').hidden = D.passkeyReady === true || !(isLock || (scene && ed.tile.passkey === true) || forced);
  syncPkWho();
}
// Face ID buttons can never be visible to everyone (guests cannot pass it); mirrors the server rule passkeyVisibility
function syncPkWho() {
  const blocked = guestOf(ed.tile) || ed.tile.passkey === true;
  [...$('#evis').options].find((o) => o.value === 'everyone').disabled = blocked;
  $('#evishint').hidden = !guestOf(ed.tile);
  if (blocked && $('#evis').value === 'everyone') { $('#evis').value = 'household'; ed.tile.visibleTo = 'household'; }
}
for (const [id, key] of [['#esceneconfirm', 'confirm'], ['#escenepk', 'passkey']]) {
  $(id).addEventListener('change', () => {
    if (!ed) return;
    if ($(id).checked) ed.tile[key] = true; else delete ed.tile[key];
    syncPkWho();
    renderPasskey();
    renderPreview();
  });
}
$('#epasskeyon').addEventListener('change', async () => {
  if (!ed) return;
  const box = $('#epasskeyon');
  const id = ed.tile.link.entityId;
  const r = await api('PUT', '/api/v1/locks/passkey', { entityId: id, on: box.checked });
  if (!r || !r.ok) { box.checked = !box.checked; say(t('panels.errFailed')); return; }
  if (box.checked) flagged.add(id); else flagged.delete(id);
  say(t(box.checked ? 'panels.passkey.saved' : 'panels.passkey.cleared'));
});
$('#elatchon').addEventListener('change', () => {
  if (!ed) return;
  if ($('#elatchon').checked) ed.tile.latch = true; else delete ed.tile.latch;
});
$('#elockactsel').addEventListener('change', () => {
  if (!ed || ed.tile.link.type !== 'entity') return;
  ed.tile.link.action = $('#elockactsel').value;
  $('#elockhint').hidden = ed.tile.link.action !== 'toggle';
  $('#elatch').hidden = ed.tile.link.action !== 'toggle';
  if (ed.tile.link.action !== 'toggle') { delete ed.tile.latch; $('#elatchon').checked = false; }
  renderPreview();
});
function closeEdit() {
  ed = null;
  $('#tedit').hidden = true;
  if (cur) renderPreview();
}
function renderEdit() {
  const s = sec();
  renderShutter(s);
  renderShow(s);
}
const shut = () => ed.tile.shutter || (ed.tile.shutter = { updown: false, presets: [] });
function renderShutter(s) {
  const box = $('#eshutter');
  box.textContent = '';
  box.hidden = !s.shutter;
  if (!s.shutter) return;
  const sh = ed.tile.shutter || { updown: false, presets: [] };
  const hasTilt = Boolean(maps.entities.get(ed.tile.link.entityId).hasTilt);
  const ud = el('input', { type: 'checkbox', id: 'eud' });
  ud.checked = sh.updown;
  ud.addEventListener('change', () => { shut().updown = ud.checked; renderPreview(); });
  const kindSel = el('select', { id: 'ekind' }, [['', t('panels.shutter.kind.auto')], ['rollo', t('panels.shutter.kind.rollo')], ...(hasTilt || sh.kind === 'raffstore' ? [['raffstore', t('panels.shutter.kind.raffstore')]] : []), ['markise', t('panels.shutter.kind.markise')]]
    .map(([v, label]) => el('option', { value: v }, label)));
  kindSel.value = sh.kind || '';
  kindSel.addEventListener('change', () => { if (kindSel.value) shut().kind = kindSel.value; else delete shut().kind; renderShutter(sec()); renderPreview(); });
  box.append(el('h3', {}, t('panels.shutter.heading')),
    el('div', { class: 'fgrid' }, field('ekind', t('panels.shutter.kind'), kindSel), el('p', { class: 'hint span-all' }, t('panels.shutter.kindHint')),
      sh.kind === 'markise' ? null : el('div', { class: 'field field-inline span-all' }, ud, el('label', { for: 'eud' }, t('panels.shutter.updown')), el('span', { class: 'hint' }, t('panels.shutter.updownHint')))));
  sh.presets.forEach((q, k) => {
    const name = el('input', { id: 'pn' + k, type: 'text', maxlength: PM.LABEL_MAX });
    const range = el('input', { id: 'ps' + k, type: 'range', min: 0, max: 100 });
    const num = el('input', { id: 'pp' + k, type: 'number', min: 0, max: 100 });
    name.value = q.label;
    range.value = num.value = q.pct;
    name.addEventListener('input', () => { q.label = name.value; renderPreview(); });
    range.addEventListener('input', () => { q.pct = Number(range.value); num.value = range.value; renderPreview(); });
    num.addEventListener('input', () => { q.pct = Math.max(0, Math.min(100, Math.round(Number(num.value) || 0))); range.value = q.pct; renderPreview(); });
    const row = [field('pn' + k, t('panels.shutter.presetName'), name), field('ps' + k, t('panels.shutter.closedPct'), range), field('pp' + k, t('panels.shutter.pct'), num)];
    if (hasTilt || q.tilt !== undefined) {
      const lam = el('input', { type: 'checkbox', id: 'pl' + k });
      const tn = el('input', { type: 'number', min: 0, max: 100, id: 'pt' + k, 'aria-label': t('panels.shutter.tiltPct') });
      lam.checked = q.tilt !== undefined;
      tn.value = q.tilt !== undefined ? Math.round(q.tilt * 100) : 0;
      tn.disabled = !lam.checked;
      lam.addEventListener('change', () => { tn.disabled = !lam.checked; if (lam.checked) q.tilt = Math.max(0, Math.min(100, Number(tn.value) || 0)) / 100; else delete q.tilt; renderPreview(); });
      tn.addEventListener('input', () => { q.tilt = Math.max(0, Math.min(100, Number(tn.value) || 0)) / 100; renderPreview(); });
      row.push(el('div', { class: 'field field-inline span-all' }, lam, el('label', { for: 'pl' + k }, t('panels.shutter.tilt')), tn, el('span', { class: 'hint' }, t('panels.optional'))));
    }
    row.push(el('div', { class: 'actions plain' }, button(t('panels.shutter.remove'), t('panels.shutter.removeLabel', { name: q.label }), () => { shut().presets.splice(k, 1); renderShutter(sec()); renderPreview(); })));
    box.append(el('div', { class: 'fgrid prow' }, row));
  });
  if (!sh.presets.length) box.append(el('p', { class: 'empty' }, t('panels.shutter.none')));
  const add = button(t('panels.shutter.add'), t('panels.shutter.add'), () => {
    if (shut().presets.length >= PM.MAX_PRESETS) return;
    shut().presets.push({ label: t('panels.shutter.newLabel'), pct: 50 });
    renderShutter(sec());
    renderPreview();
    $('#pn' + (ed.tile.shutter.presets.length - 1)).focus();
  }, { disabled: sh.presets.length >= PM.MAX_PRESETS });
  box.append(el('div', { class: 'actions plain' }, add, el('span', { class: 'hint' }, t('panels.shutter.count', { n: sh.presets.length, max: PM.MAX_PRESETS }))),
    el('p', { class: 'note', role: 'note' }, t('panels.shutter.humanOnly')));
}
function renderShow(s) {
  const box = $('#eshow');
  box.textContent = '';
  box.hidden = !s.show;
  if (!s.show) return;
  const show = ed.tile.show || { extra: [] };
  const set = (next) => { if (next === null) { eerr(t('panels.show.max', { n: PM.MAX_EXTRA })); return false; } eerr(''); if (next) ed.tile.show = next; else delete ed.tile.show; renderPreview(); return true; };
  box.append(el('h3', {}, t('panels.show.heading')));
  if (s.primary) {
    const radio = (v, label) => { const r = el('input', { type: 'radio', name: 'eprim', id: 'eprim-' + v, value: v }); r.checked = (v === 'actual') === Boolean(show.primary); r.addEventListener('change', () => set(PM.setPrimary(ed.tile.show, v === 'actual'))); return el('div', { class: 'field field-inline' }, r, el('label', { for: 'eprim-' + v }, label)); };
    box.append(el('fieldset', { class: 'fsec' }, el('legend', {}, t('panels.show.big')), radio('setpoint', t('panels.show.bigSet')), radio('actual', t('panels.show.bigActual')), el('p', { class: 'hint' }, t('panels.show.bigHint'))));
  }
  const extras = el('fieldset', { class: 'fsec' }, el('legend', {}, t('panels.show.extras', { n: PM.MAX_EXTRA })));
  for (const a of s.attrs) {
    const c = el('input', { type: 'checkbox', id: 'ex-' + a });
    c.checked = show.extra.some((x) => x.attr === a);
    c.addEventListener('change', () => { if (!set(PM.setExtraAttr(ed.tile.show, a, c.checked))) c.checked = false; else { renderShow(sec()); $('#ex-' + a).focus(); } });
    extras.append(el('div', { class: 'field field-inline' }, c, el('label', { for: 'ex-' + a }, t('panels.show.' + a))));
  }
  const own = ed.tile.link.entityId;
  const pool = PM.extraEntities(D.entities, own);
  show.extra.forEach((x, k) => {
    if (!x.entityId) return;
    const pick = el('select', { id: 'exe' + k }, pool.map((e) => el('option', { value: e.id }, e.name + (e.room ? ' (' + e.room + ')' : ''))));
    pick.value = x.entityId;
    pick.addEventListener('change', () => { x.entityId = pick.value; renderPreview(); });
    const lbl = el('input', { id: 'exl' + k, type: 'text', maxlength: PM.LABEL_MAX });
    lbl.value = x.label || '';
    lbl.addEventListener('input', () => { if (lbl.value.trim()) x.label = lbl.value; else delete x.label; renderPreview(); });
    extras.append(el('div', { class: 'fgrid prow' }, field('exe' + k, t('panels.show.other'), pick), field('exl' + k, t('panels.show.otherLabel'), lbl),
      el('div', { class: 'actions plain' }, button(t('panels.shutter.remove'), t('panels.show.removeLabel'), () => { if (set(PM.dropExtra(ed.tile.show, k))) renderShow(sec()); }))));
  });
  extras.append(el('div', { class: 'actions plain' }, button(t('panels.show.addOther'), t('panels.show.addOther'), () => { if (pool.length && set(PM.addExtraEntity(ed.tile.show, pool[0].id))) renderShow(sec()); }, { disabled: !pool.length || show.extra.length >= PM.MAX_EXTRA }),
    el('span', { class: 'hint' }, t('panels.show.count', { n: show.extra.length, max: PM.MAX_EXTRA }))));
  box.append(extras);
}
function editField(id, key) {
  $(id).addEventListener('input', () => {
    if (!ed) return;
    ed.tile[key] = $(id).value;
    renderPreview();
  });
}
editField('#elabel', 'label');
editField('#esub', 'sub');
editField('#eicon', 'icon');
editField('#evis', 'visibleTo');
$('#esize').addEventListener('input', () => {
  if (!ed) return;
  if ($('#esize').value) ed.tile.size = $('#esize').value; else delete ed.tile.size;
  renderPreview();
});
$('#ecancel').addEventListener('click', () => { const l = ed && ed.list; const i = ed && ed.i; closeEdit(); renderLists(); if (l) focusRow(l, i); });
$('#eapply').addEventListener('click', () => {
  if (!ed) return;
  const { tile, ok } = PM.cleanTile(ed.tile);
  if (!ok) { eerr(!tile.label ? t('panels.err.tileLabel') : tile.shutter && !tile.shutter.presets.every((q) => q.label && q.label.length <= PM.LABEL_MAX) ? t('panels.err.shutterShape') : t('panels.err.showShape')); return; }
  const { list, i } = ed;
  cur.draft[list][i] = tile;
  cur.changed = true;
  closeEdit();
  render();
  focusRow(list, i);
  announce(t('panels.applied', { name: tile.label }));
});

// ---- editor: picker drawer (device pool + add form); stays open after adding, so several tiles can be added in a row
const pickopen = $('#pickopen');
function setPicker(open, { focus = true } = {}) {
  $('#picker').hidden = !open;
  pickopen.setAttribute('aria-expanded', String(open));
  pickopen.textContent = t(open ? 'panels.picker.close' : 'panels.picker.open');
  if (focus) (open ? $('#poolq') : pickopen).focus();
}
pickopen.addEventListener('click', () => setPicker($('#picker').hidden));
$('#addspacer').addEventListener('click', () => {
  const at = sel && sel.list === 'tiles' ? sel.i + 1 : undefined;
  const next = PM.dropInto(cur.draft, 'tiles', at, PM.spacerTile(t('panels.spacer')));
  if (!next) { announce(t('panels.err.maxTiles', { n: PM.MAX_TILES })); return; }
  cur.draft = next; cur.changed = true; sel = { list: 'tiles', i: at === undefined ? next.tiles.length - 1 : at };
  render();
  announce(t('panels.added', { name: t('panels.spacer'), page: cur.draft.name || t('panels.thisPage') }));
});
$('#picker').addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.stopPropagation(); setPicker(false); } });

// ---- editor: add-tile form
const pressedRoom = () => { const b = $('#proom [aria-pressed=true]'); return b ? b.dataset.room : ''; };
function pressOnly(box, btn) { for (const b of box.querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === btn)); }
const current = () => choices[Number($('#ttarget').value)] || null;

function fillTargets() {
  const room = pressedRoom();
  const sel = $('#ttarget');
  sel.textContent = '';
  choices = [];
  const group = (key, items) => {
    if (!items.length) return;
    sel.append(el('optgroup', { label: t(key) }, items.map((c) => el('option', { value: choices.push(c) - 1 }, c.text))));
  };
  const here = D.entities.filter((e) => !room || e.room === room);
  const dev = (e, show) => ({ type: 'entity', id: e.id, cap: e.capability, name: e.name, text: e.name + ' (' + capWord(e.capability) + ')', show });
  group('panels.link.entity', here.filter((e) => D.actions[e.capability]).map((e) => dev(e, false)));
  group('panels.link.show', here.filter((e) => !D.actions[e.capability]).map((e) => dev(e, true)));
  group('panels.link.scene', D.rules.map((r) => ({ type: 'scene', id: r.id, name: r.name, text: r.name + (r.manual ? '' : ' ' + t('panels.noManual')) })));
  group('panels.link.automation', D.automations.map((r) => ({ type: 'automation', id: r.id, name: r.name, text: r.name })));
  group('panels.link.variable', D.variables.map((v) => ({ type: 'variable', id: v.id, name: v.name, text: v.name })));
  applyDefaults();
}

// ponytail: server-side stays the authority (validatePanel strict); this only keeps the UI from offering the denied choice.
function syncWho(c) {
  const blocked = Boolean(c) && PM.guestBlocked({ type: c.type }, maps.entities.get(c.id), maps.rules.get(c.id));
  const opt = [...$('#tvis').options].find((o) => o.value === 'everyone');
  opt.disabled = blocked;
  if (blocked && $('#tvis').value === 'everyone') $('#tvis').value = 'household';
  $('#tvishint').hidden = !blocked;
}
function syncAction() {
  const act = $('#taction').value;
  $('#fixrow').hidden = act !== 'fixed';
  const values = [...$('#tplace').options].find((o) => o.value === 'values');
  values.disabled = act !== 'none';
  if (act !== 'none') $('#tplace').value = 'tiles';
}
// Link object of the form, or null when nothing is chosen. Same shapes as before; ids stay in the object only.
const parseValue = (s) => (['true', 'on', 'an', 'ein'].includes(s.toLowerCase()) ? true : ['false', 'off', 'aus'].includes(s.toLowerCase()) ? false : /^[A-Za-z]+$/.test(s) ? s.toUpperCase() : Number(s.replace(',', '.')));
function buildTile() {
  const c = current();
  if (!c) return null;
  let link;
  const act = $('#taction').value;
  if (c.type === 'scene' || c.type === 'automation') link = { type: c.type, ruleId: c.id };
  else if (c.type === 'variable') link = { type: 'variable', varId: c.id };
  else if (act === 'fixed') {
    link = { type: 'fixed', entityId: c.id, value: parseValue($('#tvalue').value.trim()) };
    if ($('#ttilt').value.trim() !== '') link.tilt = Number($('#ttilt').value.replace(',', '.')) / 100; // typed as percent, stored 0..1
  } else link = { type: 'entity', entityId: c.id, action: act };
  // visibleTo is always sent: the server treats a missing value as "everyone"
  return { label: $('#tlabel').value || c.name, sub: $('#tsub').value, icon: $('#ticon').value, visibleTo: $('#tvis').value, link };
}
function updateSummary() {
  const tile = buildTile();
  $('#tsummary').textContent = tile ? t('panels.willAdd', { what: PM.describe(tile, maps, t), who: who(tile.visibleTo) }) : '';
}
function applyDefaults() {
  const c = current();
  const act = $('#taction');
  act.textContent = '';
  if (!c) { $('#actrow').hidden = true; $('#fixrow').hidden = true; syncWho(null); updateSummary(); return; }
  const d = PM.defaultsFor({ type: c.type, capability: c.cap, name: c.name }, D.actions);
  const own = c.type === 'entity' ? D.actions[c.cap] : null;
  const acts = own ? [...own, 'fixed'] : ['none'];
  for (const a of acts) act.append(el('option', { value: a }, t(a === 'fixed' ? 'panels.link.fixed' : 'panels.act.' + a)));
  act.value = acts.includes(d.action) ? d.action : acts[0];
  $('#actrow').hidden = !own;
  $('#tlabel').value = d.label;
  $('#ticon').value = d.icon;
  $('#tplace').value = d.place;
  $('#tvis').value = 'household';
  syncWho(c);
  syncAction();
  updateSummary();
}

// ---- editor: open, close, save
const blank = () => ({ name: '', rooms: [], values: [], tiles: [] });
const confirmLeave = () => !cur || !cur.changed || confirm(t('panels.confirmDiscard'));
function edit(p, { focus = true } = {}) {
  if (!confirmLeave()) { setHash(); return; }
  sel = null;
  ed = null;
  $('#tedit').hidden = true;
  cur = { id: p ? p.id : null, draft: p ? JSON.parse(JSON.stringify(p.draft)) : blank(), published: p ? p.published : null, dirty: p ? p.dirty : false, changed: false };
  $('#editor').hidden = false;
  $('#pname').value = cur.draft.name;
  const first = cur.draft.rooms[0];
  pressOnly($('#proom'), [...$('#proom').querySelectorAll('button')].find((b) => first && b.dataset.room === first) || $('#proom button'));
  $('#tfq').value = $('#tfroom').value = $('#tfkind').value = '';
  $('#errors').textContent = '';
  fillTargets();
  // ?addRule=<id> (link from the rules page): open the picker with that rule chosen; the id stays on the admin port
  if (wantRule) {
    const k = choices.findIndex((c) => c.type === 'scene' && c.id === wantRule);
    wantRule = null;
    if (k >= 0) { $('#ttarget').value = String(k); applyDefaults(); setPicker(true, { focus: false }); }
  }
  render();
  setHash();
  if (focus) $('#pname').focus();
}
function deselect() {
  cur = null;
  sel = null;
  ed = null;
  $('#editor').hidden = true;
  renderTabs();
  setHash();
}

// German first via the stable code; unknown or missing code falls back to the English server message.
const errText = (e) => { const k = 'panels.err.' + e.code; const s = e.code ? t(k, e.params) : k; return s === k ? e.message : s; };
// tiles[3].label -> the tile and the editor control it names; null for panel-level paths
const TILE_PATH = /^(values|tiles)\[(\d+)\](?:\.(label|icon|visibleTo))?/;
const tileOf = (e) => { const m = TILE_PATH.exec(String(e.path || '')); const tile = m && cur && cur.draft[m[1]] && cur.draft[m[1]][Number(m[2])]; return tile ? { list: m[1], i: Number(m[2]), tile, field: m[3] } : null; };
const EFIELD = { label: '#elabel', icon: '#eicon', visibleTo: '#evis' };
function showErrors(data) {
  const box = $('#errors');
  box.textContent = '';
  clearFields($('#tedit'));
  if (!data.errors) { box.textContent = data.error ? t('panels.errPrefix') + ' ' + data.error : t('panels.errFailed'); return; }
  // the tile's name instead of the raw path; the first tile error opens the tile, and its own field gets the text
  let jumped = false;
  for (const e of data.errors) {
    const at = tileOf(e);
    box.append(el('div', {}, t('panels.errPrefix') + ' ' + (at ? at.tile.label + ': ' : e.path ? e.path + ': ' : '') + errText(e)));
    if (at && !jumped) {
      jumped = true;
      openEdit(at.list, at.i);
      if (at.field) { $(EFIELD[at.field]).dataset.path = at.field; markField($('#tedit'), at.field, errText(e)); }
    }
  }
}
async function saveDraft() {
  cur.draft.name = $('#pname').value; // draft.rooms stays exactly as loaded
  const r = cur.id ? await api('PUT', '/api/v1/panels/' + cur.id, cur.draft) : await api('POST', '/api/v1/panels', cur.draft);
  if (!r) return false;
  if (!r.ok) { showErrors(r.data); return false; }
  cur.id = r.data.id;
  cur.draft = r.data.draft;
  cur.changed = false;
  $('#errors').textContent = '';
  setHash();
  await load(); // refreshes cur.published / cur.dirty from the list
  render();
  return true;
}
$('#save').addEventListener('click', async () => { if (cur && await saveDraft()) say(t('panels.saved')); });
$('#publish').addEventListener('click', async () => {
  if (!cur || !(await saveDraft())) return;
  const r = await api('POST', '/api/v1/panels/' + cur.id + '/publish');
  if (r && !r.ok) showErrors(r.data); else if (r) say(t('panels.published'));
  await load();
});
$('#unpublish').addEventListener('click', async () => {
  if (!cur || !cur.id) return;
  await api('POST', '/api/v1/panels/' + cur.id + '/unpublish');
  say(t('panels.unpublished'));
  await load();
});
$('#publishall').addEventListener('click', async () => {
  const todo = panels.filter((p) => !p.published || p.dirty);
  if (!todo.length) return;
  const whoSet = [...new Set(todo.flatMap((p) => (p.draft.tiles || []).map((x) => x.visibleTo || 'household')))];
  if (!confirm(t('panels.publishAllConfirm', { n: todo.length, who: whoSet.map((v) => t('shell.who.' + v)).join(', ') || t('panels.publishAllNobody') }))) return;
  const r = await api('POST', '/api/v1/panels/publish-all');
  if (!r) return;
  if (!r.ok) say(t('panels.errFailed'));
  else {
    const f = r.data.failed;
    say(t('panels.publishAllDone', { n: r.data.published.length }) + (f.length ? ' ' + t('panels.publishAllFailed', { m: f.length, list: f.map((x) => x.name + ': ' + errText({ code: x.code, params: x.params, message: x.error })).join('; ') }) : ''));
  }
  await load();
});
$('#newpanel').addEventListener('click', () => edit(null));

// page menu: earlier/later (panels-order, as the old table buttons did), delete (confirm kept)
const pmenu = $('#pmenu');
pmenu.addEventListener('click', (ev) => { if (ev.target.closest('.rd-menu-list button')) pmenu.open = false; });
async function movePage(d) {
  const i = panels.findIndex((x) => x.id === (cur && cur.id));
  if (i < 0 || i + d < 0 || i + d >= panels.length) return;
  const ids = panels.map((x) => x.id);
  [ids[i], ids[i + d]] = [ids[i + d], ids[i]];
  await api('PUT', '/api/v1/panels-order', { ids });
  await load();
}
$('#pearlier').addEventListener('click', () => movePage(-1));
$('#plater').addEventListener('click', () => movePage(1));
$('#pdelete').addEventListener('click', async () => {
  if (!cur) return;
  if (!cur.id) { if (confirmLeave()) { deselect(); await load(); } return; }
  const p = panels.find((x) => x.id === cur.id);
  if (!confirm(t('panels.confirmPanel', { name: p ? p.name : cur.draft.name }))) return;
  await api('DELETE', '/api/v1/panels/' + cur.id);
  deselect();
  await load();
});

$('#pname').addEventListener('input', () => { if (!cur) return; cur.draft.name = $('#pname').value; cur.changed = true; renderPreview(); renderState(); });
$('#pview').addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (b) { viewRole = b.dataset.role; pressOnly($('#pview'), b); if (cur) renderPreview(); } });
$('#ttarget').addEventListener('change', applyDefaults);
$('#taction').addEventListener('change', () => { syncAction(); updateSummary(); });
for (const id of ['#tvis', '#tvalue', '#ttilt']) $(id).addEventListener('input', updateSummary);
$('#addtile').addEventListener('click', () => {
  const built = buildTile();
  if (!cur || !built) return;
  const tile = PM.withPowerExtra(built, built.link.entityId && maps.entities.get(built.link.entityId), $('#tplace').value);
  cur.draft[$('#tplace').value].push(tile);
  cur.changed = true;
  $('#tsub').value = '';
  $('#tvalue').value = '';
  $('#ttilt').value = '';
  applyDefaults();
  render();
});

// ---- people
const userError = (d) => (d && d.error ? t('panels.errPrefix') + ' ' + d.error : t('panels.errFailed'));
// External access of one person (fold under the row): password status, generate/set/remove, remembered devices. A generated password
// sits in one readonly field until the next action; it is never put in the status line and the server never returns it again.
function extBox(u) {
  let has = u.hasPassword;
  const state = el('p', { class: 'hint' });
  const shown = el('div');
  const devs = el('div');
  const note = el('p', { class: 'hint', role: 'status' });
  const draw = () => { state.textContent = t(has ? 'ext.person.hasPw' : 'ext.person.noPw'); pw.placeholder = has ? '\u2022'.repeat(20) : ''; }; // dots only show that one is set; the password itself is never kept or shown again
  const loadDevs = async () => {
    const r = await api('GET', '/api/v1/users/' + u.id + '/devices');
    if (!r || !r.ok) return;
    devs.replaceChildren(r.data.length ? el('ul', {}, r.data.map((d) => el('li', {}, t('ext.person.device', { label: d.label, created: I.fmtDateTime(d.createdAt, tz), used: d.lastUsed ? I.fmtDateTime(d.lastUsed, tz) : t('ext.person.never'), until: I.fmtDateTime(d.expiresAt, tz) }), ' ',
      button(t('ext.person.revoke'), t('ext.person.revokeLabel', { name: u.name, label: d.label }), async () => { await api('DELETE', '/api/v1/users/' + u.id + '/devices/' + encodeURIComponent(d.id)); loadDevs(); })))) : el('p', { class: 'hint' }, t('ext.person.noDevices')));
  };
  const pw = el('input', { type: 'password', autocomplete: 'new-password', size: 24, 'aria-label': t('ext.person.newPwLabel', { name: u.name }) });
  const after = (msg) => { note.textContent = msg; draw(); loadDevs(); };
  const gen = button(t('ext.person.generate'), t('ext.person.generateLabel', { name: u.name }), async () => {
    const r = await api('POST', '/api/v1/users/' + u.id + '/password', { generate: true });
    if (!r || !r.ok) { note.textContent = userError(r && r.data); return; }
    has = true;
    const out = el('input', { type: 'text', readonly: true, size: 24, 'aria-label': t('ext.person.generatedLabel', { name: u.name }), value: r.data.password });
    shown.replaceChildren(el('p', { class: 'hint' }, t('ext.person.generatedOnce')), out);
    after('');
  });
  const set = button(t('ext.person.set'), t('ext.person.setLabel', { name: u.name }), async () => {
    if (!pw.value) { note.textContent = t('ext.person.pwFirst'); return; }
    const r = await api('POST', '/api/v1/users/' + u.id + '/password', { password: pw.value });
    if (!r || !r.ok) { note.textContent = userError(r && r.data); return; }
    pw.value = '';
    has = true;
    shown.replaceChildren();
    after(t('ext.person.pwSet'));
  });
  const rem = button(t('ext.person.remove'), t('ext.person.removeLabel', { name: u.name }), async () => {
    if (!confirm(t('ext.person.confirmRemove', { name: u.name }))) return;
    await api('DELETE', '/api/v1/users/' + u.id + '/password');
    has = false;
    shown.replaceChildren();
    after(t('ext.person.pwRemoved'));
  }, { class: 'danger' });
  draw();
  // Face ID sign-in from outside: per person, off by default. Off ends that person's Face ID sessions.
  const pkBox = el('input', { type: 'checkbox' });
  pkBox.checked = u.extPasskey === true;
  pkBox.addEventListener('change', async () => {
    const want = pkBox.checked;
    const r = await api('PUT', '/api/v1/users/' + u.id + '/external', { passkey: want });
    if (!r || !r.ok) { pkBox.checked = !want; note.textContent = userError(r && r.data); }
  });
  const pkField = el('label', { class: 'field field-inline' }, pkBox, ' ' + t('ext.person.passkey'));
  // Face ID set-up code (10 minutes, 5 tries): shown once in a readonly field, never in the status line; later only "active until"
  const codeOut = el('div');
  const codeInfo = el('p', { class: 'hint' });
  const needSw = el('p', { class: 'hint' }, t('ext.person.code.needSwitch'));
  const faceIds = el('div');
  const drawSwitch = () => { needSw.hidden = pkBox.checked; };
  const loadFace = async (keepCode) => {
    const r = await api('GET', '/api/v1/users/' + u.id + '/passkeys');
    if (!r || !r.ok) return;
    const c = r.data.code;
    codeInfo.textContent = c ? t('ext.person.code.active', { time: I.fmtDateTime(c.expiresAt, tz), left: c.left }) : '';
    if (!keepCode) codeOut.replaceChildren();
    faceIds.replaceChildren(r.data.items.length ? el('ul', {}, r.data.items.map((f) => el('li', {}, t('ext.person.faceId', { label: f.label, host: f.host, via: t('ext.person.via.' + f.via), created: I.fmtDateTime(f.createdAt, tz), used: f.lastUsed ? I.fmtDateTime(f.lastUsed, tz) : t('ext.person.never') })))) : el('p', { class: 'hint' }, t('ext.person.noFaceIds')));
  };
  const mkCode = button(t('ext.person.code.make'), t('ext.person.code.makeLabel', { name: u.name }), async () => {
    const r = await api('POST', '/api/v1/users/' + u.id + '/face-code', {});
    if (!r || !r.ok) { note.textContent = userError(r && r.data); return; }
    codeOut.replaceChildren(el('p', { class: 'hint' }, t('ext.person.code.once', { name: u.name, time: I.fmtDateTime(r.data.expiresAt, tz) })),
      el('input', { type: 'text', readonly: true, class: 'once-code', size: 12, autocomplete: 'off', spellcheck: false, 'aria-label': t('ext.person.code.makeLabel', { name: u.name }), value: r.data.code }),
      el('p', { class: 'hint' }, t('ext.person.code.where', { name: u.name })));
    loadFace(true);
  });
  const dropCode = button(t('ext.person.code.cancel'), t('ext.person.code.cancelLabel', { name: u.name }), async () => { await api('DELETE', '/api/v1/users/' + u.id + '/face-code'); loadFace(false); });
  pkBox.addEventListener('change', () => { drawSwitch(); loadFace(false); }); // off drops a pending code on the server
  drawSwitch();
  const d = el('details', { class: 'ac-adv' }, el('summary', {}, t('ext.person.title')), pkField, el('p', { class: 'hint' }, t('ext.person.passkey.hint')),
    el('h4', {}, t('ext.person.code.title')), needSw, el('div', { class: 'row-actions' }, mkCode, dropCode), codeOut, codeInfo, el('h4', {}, t('ext.person.faceIds')), faceIds, el('p', { class: 'hint' }, t('ext.person.pwLegacy')), state, el('div', { class: 'row-actions' }, gen, pw, set, rem), shown, note, el('h4', {}, t('ext.person.devices')), devs);
  let loaded = false;
  d.addEventListener('toggle', () => { if (d.open && !loaded) { loaded = true; loadDevs(); loadFace(false); } });
  return d;
}
// Devices of one person for presence detection: up to 5 MAC addresses, picked from what the Fritzbox sees now or typed.
function presenceBox(u) {
  let macs = [];
  let names = [];
  let hosts = [];
  const list = el('div');
  const note = el('p', { class: 'hint', role: 'status' });
  const pick = el('select', {});
  const typed = el('input', { type: 'text', maxlength: 17, size: 18, placeholder: 'AA:BB:CC:DD:EE:FF', autocomplete: 'off' });
  const typedName = el('input', { type: 'text', maxlength: 60, size: 24, autocomplete: 'off', 'aria-label': t('presence.person.typeName') });
  const hostText = (h) => [h.name, h.mac, h.iface].filter(Boolean).join(' \u00b7 ');
  const draw = () => {
    const same = (n) => hosts.filter((h) => (h.name || '').trim().toLowerCase() === n.toLowerCase()).length;
    list.replaceChildren(macs.length || names.length ? el('ul', {}, [
      ...macs.map((mac) => el('li', {}, hostText(hosts.find((h) => h.mac === mac) || { mac }), ' ',
        button(t('presence.person.remove'), t('presence.person.removeLabel', { name: u.name, mac }), () => save(macs.filter((x) => x !== mac))))),
      ...names.map((host) => el('li', {}, t('presence.person.byName', { host }), ' ',
        button(t('presence.person.remove'), t('presence.person.removeNameLabel', { name: u.name, host }), () => saveNames(names.filter((x) => x !== host))),
        same(host) > 1 ? el('span', { class: 'hint' }, ' ' + t('presence.person.nameShared', { n: same(host) })) : '')),
    ]) : el('p', { class: 'hint' }, t('presence.person.none')));
    pick.replaceChildren(el('option', { value: '' }, t(hosts.length ? 'presence.person.pickNone' : 'presence.person.noHosts')),
      ...hosts.filter((h) => !macs.includes(h.mac)).map((h) => el('option', { value: h.mac }, hostText(h))));
  };
  const save = async (next) => {
    const r = await api('PUT', '/api/v1/users/' + u.id + '/presence', { macs: next });
    if (!r || !r.ok) { note.textContent = userError(r && r.data); return; }
    macs = r.data.macs;
    typed.value = '';
    note.textContent = t('presence.person.saved');
    draw();
  };
  const saveNames = async (next) => {
    const r = await api('PUT', '/api/v1/users/' + u.id + '/presence', { names: next });
    if (!r || !r.ok) { note.textContent = userError(r && r.data); return; }
    names = r.data.names || [];
    typedName.value = '';
    note.textContent = t('presence.person.saved');
    draw();
  };
  const addName = button(t('presence.person.addName'), t('presence.person.addNameLabel', { name: u.name }), () => {
    const n = typedName.value.trim() || ((hosts.find((h) => h.mac === pick.value) || {}).name || '').trim();
    if (n) saveNames([...names, n]);
  });
  const add = button(t('presence.person.add'), t('presence.person.addLabel', { name: u.name }), () => {
    const mac = typed.value.trim() || pick.value;
    if (mac) save([...macs, mac]);
  });
  const dep = el('input', { type: 'number', min: 5, max: 240, step: 1 });
  const saveDepart = async () => {
    const r = await api('PUT', '/api/v1/users/' + u.id + '/presence', { departMin: dep.value === '' ? null : dep.value });
    if (!r || !r.ok) { note.textContent = userError(r && r.data); return; }
    dep.value = r.data.departMin ?? '';
    note.textContent = t('presence.person.saved');
  };
  const d = el('details', { class: 'ac-adv' }, el('summary', {}, t('presence.person.title')), el('p', { class: 'hint' }, t('presence.person.hint')), list,
    el('div', { class: 'fgrid' }, uiField(t('presence.person.depart'), dep, '', t('presence.person.departHint'))),
    el('div', { class: 'row-actions' }, button(t('presence.person.departSave'), t('presence.person.departSaveLabel', { name: u.name }), saveDepart)),
    el('div', { class: 'fgrid' }, el('label', { class: 'field' }, el('span', {}, t('presence.person.pick')), pick), el('label', { class: 'field' }, el('span', {}, t('presence.person.type')), typed)),
    el('div', { class: 'row-actions' }, add),
    el('div', { class: 'fgrid' }, el('label', { class: 'field' }, el('span', {}, t('presence.person.typeName')), typedName)),
    el('div', { class: 'row-actions' }, addName), note);
  let loaded = false;
  d.addEventListener('toggle', async () => {
    if (!d.open || loaded) return;
    loaded = true;
    const [a, b] = await Promise.all([api('GET', '/api/v1/users/' + u.id + '/presence'), api('GET', '/api/v1/presence/status')]);
    if (!a || !a.ok) { loaded = false; return; }
    macs = a.data.macs;
    names = a.data.names || [];
    dep.value = a.data.departMin ?? '';
    hosts = b && b.ok ? b.data.hosts : [];
    draw();
  });
  return d;
}
function renderUsers(users) {
  const list = $('#users');
  list.textContent = '';
  $('#users-empty').hidden = users.length > 0;
  list.hidden = users.length === 0;
  for (const u of users) {
    const pin = el('input', { type: 'password', inputmode: 'numeric', autocomplete: 'new-password', size: 8, 'aria-label': t('panels.newPinLabel', { name: u.name }) });
    const head = el('div', { class: 'person-head' }, el('strong', { class: 'person-name' }, u.name), el('span', { class: 'chip-tag person-role' }, t('panels.role.' + u.role)));
    if (u.role !== 'guest') head.append(el('span', { class: 'chip-tag' + (u.hasPin ? '' : ' chip-warn') }, t(u.hasPin ? 'panels.chip.pinSet' : 'panels.chip.pinNone')));
    head.append(el('span', { class: 'chip-tag' }, t('panels.chip.sessions', { n: u.sessions })), el('span', { class: 'chip-tag' }, t('panels.chip.tiles', { n: u.viewTiles })));
    if (u.hasPassword || u.extPasskey) head.append(el('span', { class: 'chip-tag' }, t('ext.person.title')));
    if (u.role !== 'guest') head.append(el('div', { class: 'row-actions person-pin' }, pin, button(t('panels.setPin'), t('panels.setPinLabel', { name: u.name }), async () => {
      if (!pin.value) { $('#usererrors').textContent = t('panels.pinFirst'); return; }
      const r = await api('PUT', '/api/v1/users/' + u.id, { name: u.name, role: u.role, pin: pin.value });
      if (r && !r.ok) $('#usererrors').textContent = userError(r.data); else { $('#usererrors').textContent = ''; say(t('panels.pinChanged')); loadUsers(); }
    })));
    const body = el('div', { class: 'person-body' });
    if (u.role !== 'guest') body.append(extBox(u));
    body.append(presenceBox(u), el('details', { class: 'ac-adv' }, el('summary', {}, t('panels.moreActions')), el('div', { class: 'row-actions' }, button(t('panels.revoke'), t('panels.revokeLabel', { name: u.name }), async () => {
      const r = await api('POST', '/api/v1/users/' + u.id + '/revoke');
      if (r) say(t('panels.revoked', { n: r.data.revoked }));
      loadUsers();
    }), button(t('panels.revokePasskeys'), t('panels.revokePasskeysLabel', { name: u.name }), async () => {
      const r = await api('POST', '/api/v1/users/' + u.id + '/revoke-passkeys');
      if (r) say(t('panels.passkeysRevoked', { n: r.data.revoked }));
    }), button(t('panels.delete'), t('panels.deleteLabel', { name: u.name }), async () => { if (!confirm(t('panels.confirmUser', { name: u.name }))) return; await api('DELETE', '/api/v1/users/' + u.id); loadUsers(); }, { class: 'danger' }))));
    list.append(el('div', { class: 'person' }, head, body));
  }
}
async function loadUsers() { const r = await api('GET', '/api/v1/users'); if (r) renderUsers(r.data); }
$('#adduser').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const body = { name: $('#uname').value, role: $('#urole').value };
  if ($('#upin').value) body.pin = $('#upin').value;
  const r = await api('POST', '/api/v1/users', body);
  if (!r) return;
  if (!r.ok) { $('#usererrors').textContent = userError(r.data); return; }
  $('#usererrors').textContent = '';
  $('#uname').value = '';
  $('#upin').value = '';
  loadUsers();
});

const sh = $('#starter-hide');
if (sh) sh.addEventListener('change', async () => {
  const r = await api('PUT', '/api/v1/panels/starter/hidden', { hidden: sh.checked });
  if (r && r.ok) sh.closest('section').hidden = true; else sh.checked = false;
});
const sc = $('#starter-create');
if (sc) sc.addEventListener('click', async () => {
  sc.disabled = true;
  const r = await api('POST', '/api/v1/panels/starter', {});
  if (r && r.ok) say(r.data.created.length ? t('panels.starter.created', { n: r.data.created.length }) : t('panels.starter.allExist'));
  else if (r) say(t('panels.starter.none'));
  await load();
  sc.closest('section').hidden = true;
});

async function load() {
  const r = await api('GET', '/api/v1/panels');
  if (!r) return;
  panels = r.data;
  renderPanels();
  const p = cur && cur.id ? panels.find((x) => x.id === cur.id) : null;
  if (p) { cur.published = p.published; cur.dirty = p.dirty; renderState(); }
  // master/detail: the editor always shows a page; the one from the hash, else the first
  if (!cur && panels.length) { const want = panels.find((x) => x.id === wantPage) || panels[0]; wantPage = null; edit(want, { focus: false }); return; }
  renderTabs();
  renderTool();
}

// ---- deep links. Hash: #tab=pages&page=<id> or an element id (#panels-starter); the old #tab=people link goes to /people.
// Only the admin port renders this page, so panel ids in the URL never reach the user app. Element ids are looked up with getElementById, never as a selector.
const onPeople = !!document.querySelector('[data-panel=pages][hidden]');
let wantPage = null;
let wantRule = /^[\w-]{1,64}$/.test(new URLSearchParams(location.search).get('addRule') || '') ? new URLSearchParams(location.search).get('addRule') : null;
function setHash() { if (!onPeople) history.replaceState(null, '', PM.routeHash({ tab: 'pages', page: cur && cur.id })); }
// ponytail: kept as a function because panels-page-test pins `function showTab(`; the server already renders the right panel, this only enforces it
function showTab(name) { for (const pn of document.querySelectorAll('[data-panel]')) pn.hidden = pn.dataset.panel !== name; }
function applyRoute(r) {
  if (onPeople) return;
  if (r.tab === 'people' && !r.anchor) { location.replace('/people'); return; }
  if (r.anchor) {
    const n = document.getElementById(r.anchor);
    if (n && n.closest('[data-panel=pages]')) n.scrollIntoView();
    return;
  }
  if (r.page && (!cur || cur.id !== r.page)) {
    const p = panels.find((x) => x.id === r.page);
    if (p) edit(p, { focus: false }); else wantPage = r.page;
  }
}
showTab(onPeople ? 'people' : 'pages');
addEventListener('hashchange', () => applyRoute(PM.parseRoute(location.hash)));
applyRoute(PM.parseRoute(location.hash));
load();
loadUsers();
