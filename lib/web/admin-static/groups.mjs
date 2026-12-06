// /groups: list, editor (#new, #edit=<id>). textContent only; texts from the catalogue (t/tn); API: /api/v1/groups, /api/v1/entities, /api/v1/usage.
// No lock kind is offered here on purpose: a group never unlocks anything.
// The editor repaints members and picker separately (paintMembers/paintPicker) so search focus and picker scroll survive every click.
import { el, icon, loadLang, explain, api, say, field, emptyState } from './ui.mjs';
import { offer, addIds, memberRows, dropForKind, removedIds, useRows, NO_ROOM } from './groups-model.mjs';

const KINDS = ['switch', 'dimmer', 'colour', 'shutter', 'setpoint'];
const KIND_ICON = { switch: 'power', dimmer: 'light', colour: 'light', shutter: 'blind', setpoint: 'thermo' };
const $ = (s) => document.querySelector(s);

const I = await loadLang();
const { t, tn } = I;
let groups = [];
let entities = [];
let usage = {};
let draft = null; // {id|null, name, kind, members}
let snap = '';
let prefill = '';
let f = { q: '', room: '', avail: false };
let curHash = location.hash;
let revert = false;

const chan = (n) => t('groups.channel', { n });
const used = (id) => usage[id] || [];
const kindIcon = (k, size = 16) => icon(KIND_ICON[k] || 'value', size);
const roomName = (r) => (r === NO_ROOM ? t('groups.noRoom') : r);
const isDirty = () => !!draft && JSON.stringify({ n: draft.name, k: draft.kind, m: draft.members }) !== snap;
const typed = (rows) => useRows(rows).flatMap((u, i) => [i ? ', ' : '', `${t(`groups.useType.${u.type}`)} `, el('a', { href: u.href }, u.name)]);

async function load() {
  const [g, e, u] = await Promise.all([api('GET', '/api/v1/groups'), api('GET', '/api/v1/entities'), api('GET', '/api/v1/usage?kind=group')]);
  if (!g.ok || !e.ok) { say(t('groups.loadFailed')); return false; }
  groups = g.data;
  entities = e.data;
  usage = u.ok ? u.data : {};
  const st = document.querySelector('.ac-status span');
  if (st) st.textContent = tn('groups.count', groups.length);
  return true;
}

function useCell(g) {
  const rows = useRows(used(g.id));
  if (!rows.length) return t('groups.notUsed');
  const more = rows.length - 3;
  return [rows.slice(0, 3).flatMap((u, i) => [i ? ', ' : '', `${t(`groups.useType.${u.type}`)} `, el('a', { href: u.href }, u.name)]), more > 0 ? ` ${tn('groups.useMore', more)}` : ''];
}

function autoMembers(g) {
  const rows = memberRows(entities, g.members, chan);
  return el('details', {}, el('summary', {}, tn('groups.members', g.members.length)),
    el('ul', {}, rows.map((r) => el('li', {}, r.status === 'removed' ? t('groups.missing') : r.label, r.suffix ? ` ${r.suffix}` : '', r.room ? ` (${r.room})` : ''))));
}

function renderList() {
  const root = $('#groups-root');
  if (!groups.length) {
    root.replaceChildren(emptyState(t('groups.none'), { label: t('groups.example'), onClick: () => { prefill = t('groups.exampleName'); location.hash = '#new'; } }));
    return;
  }
  const rows = groups.map((g) => {
    const bad = memberRows(entities, g.members, chan).filter((r) => r.status !== 'ok').length;
    const auto = !!g.source; // mirrored from the Hue bridge: no editor, delete only when empty
    return el('tr', { 'data-id': g.id },
      el('td', {}, auto ? [g.name, ' ', el('span', { class: 'badge', 'data-src': g.source }, t(`groups.src.${g.source}`)), el('p', { class: 'hint' }, t('groups.autoHint')), autoMembers(g)] : el('a', { href: `#edit=${encodeURIComponent(g.id)}` }, g.name)),
      el('td', {}, kindIcon(g.kind), ' ', t(`cap.${g.kind}`)),
      el('td', {}, tn('groups.members', g.members.length), g.members.length ? '' : [' ', el('span', { class: 'badge warn', 'data-empty': '1' }, t('groups.emptyWarn'))], bad ? [' ', el('span', { class: 'badge warn' }, tn('groups.offline', bad))] : ''),
      el('td', {}, useCell(g)),
      el('td', {}, el('div', { class: 'row-actions' },
        auto ? '' : el('button', { type: 'button', 'data-act': 'edit', 'aria-label': t('aria.edit', { name: g.name }) }, t('groups.edit')),
        auto && g.members.length ? '' : el('button', { type: 'button', class: 'danger', 'data-act': 'delete', 'aria-label': t('aria.delete', { name: g.name }) }, icon('trash', 16), ' ', t('common.delete')))));
  });
  root.replaceChildren(
    el('div', { class: 'gtoolbar' }, el('button', { type: 'button', class: 'primary', 'data-act': 'new' }, icon('plus', 16), ' ', t('groups.new'))),
    el('table', {}, el('thead', {}, el('tr', {}, ...['colName', 'colKind', 'colMembers', 'colUse'].map((k) => el('th', {}, t(`groups.${k}`))), el('th'))), el('tbody', {}, rows)));
}

async function remove(id) {
  if (!confirm(t('groups.deleteConfirm'))) return;
  const r = await api('DELETE', `/api/v1/groups/${encodeURIComponent(id)}`);
  if (r.ok) { await load(); renderList(); say(t('groups.deleted')); return; }
  say(explain(r.data), ' ', r.data.usedBy ? [t('groups.usedBy'), ' ', typed(r.data.usedBy)] : '');
}

function updateDirty() {
  const d = isDirty();
  for (const s of ['#g-state', '#g-dirty']) { const n = $(s); if (n) n.hidden = !d; }
}

function paintUse() {
  const lockedKind = draft.id && used(draft.id).length > 0;
  $('#g-use').replaceChildren(...(lockedKind ? [t('groups.kindFixedUse'), ' ', typed(used(draft.id))] : [t('groups.kindHint')]));
  $('#g-kind').disabled = !!lockedKind;
}

function renderEditor() {
  const g = draft;
  const name = el('input', { type: 'text', id: 'g-name', value: g.name, maxlength: 80 });
  name.addEventListener('input', () => { g.name = name.value; updateDirty(); });
  const kind = el('select', { id: 'g-kind' }, KINDS.map((k) => el('option', { value: k, selected: k === g.kind }, t(`cap.${k}`))));
  kind.addEventListener('change', () => {
    const { keep, drop } = dropForKind(entities, g.members, kind.value);
    if (drop.length && !confirm(tn('groups.kindDrop', drop.length))) { kind.value = g.kind; return; }
    g.kind = kind.value;
    g.members = keep;
    f.room = '';
    paintMembers();
    paintRooms();
    paintPicker();
    updateDirty();
  });
  const search = el('input', { type: 'search', id: 'g-q', value: f.q, placeholder: t('groups.search'), 'aria-label': t('groups.search') });
  search.addEventListener('input', () => { f.q = search.value; paintPicker(); });
  const room = el('select', { id: 'g-room', 'aria-label': t('groups.filter.room') });
  room.addEventListener('change', () => { f.room = room.value; paintPicker(); });
  const avail = el('input', { type: 'checkbox', id: 'g-avail', checked: f.avail });
  avail.addEventListener('change', () => { f.avail = avail.checked; paintPicker(); });
  $('#groups-editor-h').textContent = t(g.id ? 'groups.editorEdit' : 'groups.editorNew');
  $('#groups-editor-root').replaceChildren(
    el('div', { class: 'ghead' }, field(t('groups.name'), name, 'ghead-name'), field(t('groups.kind'), kind, 'ghead-kind'), el('span', { class: 'badge draft', id: 'g-state', hidden: true }, t('groups.dirty'))),
    el('p', { class: 'hint', id: 'g-use' }),
    el('div', { class: 'gedit' },
      el('section', { class: 'fsec' }, el('h3', { id: 'g-mh' }), el('div', { id: 'g-prune' }), el('ul', { class: 'tlist', id: 'g-members' })),
      el('section', { class: 'fsec' }, el('h3', {}, t('groups.pick')),
        el('div', { class: 'tfilter' }, field(t('groups.search'), search), field(t('groups.filter.room'), room), field(t('groups.filter.avail'), avail), el('span', { id: 'g-count', role: 'status', class: 'hint' })),
        el('div', { id: 'g-shown' }), el('div', { id: 'g-picker' }))),
    el('div', { class: 'savebar' }, el('div', { class: 'actions' },
      el('button', { type: 'button', class: 'primary', 'data-act': 'save' }, t('common.save')),
      el('button', { type: 'button', 'data-act': 'cancel' }, t('common.cancel')),
      el('span', { id: 'g-dirty', class: 'hint', hidden: true }, t('groups.dirty')))));
  paintUse();
  paintMembers();
  paintRooms();
  paintPicker();
  updateDirty();
}

function paintMembers() {
  const rows = memberRows(entities, draft.members, chan);
  const gone = rows.filter((r) => r.status === 'removed').length;
  $('#g-mh').textContent = t('groups.membersHeading', { n: rows.length });
  $('#g-prune').replaceChildren(...(gone ? [el('button', { type: 'button', 'data-act': 'prune' }, tn('groups.prune', gone))] : []));
  $('#g-members').replaceChildren(...(rows.length ? rows.map((r) => {
    const nm = r.status === 'removed' ? t('groups.missing') : r.label;
    return el('li', { 'data-id': r.id },
      kindIcon(r.cap || draft.kind),
      el('span', { class: 'tmain' }, el('span', {}, nm, r.suffix ? el('span', { class: 'gid' }, ` ${r.suffix}`) : ''), r.room ? el('span', { class: 'td' }, r.room) : ''),
      r.status === 'ok' ? '' : el('span', { class: 'badge warn' }, t(r.status === 'removed' ? 'groups.missing' : 'groups.status.offline')),
      el('button', { type: 'button', 'data-act': 'remove', 'data-id': r.id, 'aria-label': t('aria.remove', { name: nm }), title: t('aria.remove', { name: nm }) }, icon('close', 16)));
  }) : [el('li', { class: 'empty' }, t('groups.noMembers'))]));
}

function paintRooms() {
  const sel = $('#g-room');
  const names = offer(entities, { kind: draft.kind }).roomNames;
  if (f.room && !names.includes(f.room)) f.room = '';
  sel.replaceChildren(el('option', { value: '' }, t('panels.allRooms')), ...names.map((n) => el('option', { value: n, selected: n === f.room }, roomName(n))));
}

const offerNow = () => offer(entities, { kind: draft.kind, members: draft.members, q: f.q, room: f.room, onlyAvailable: f.avail, chan });

function paintPicker() {
  const box = $('#g-picker');
  if (!box) return;
  const top = box.scrollTop;
  const kept = document.activeElement && box.contains(document.activeElement) ? document.activeElement.dataset.id : null;
  const r = offerNow();
  $('#g-count').textContent = t('panels.filter.count', { shown: r.shown, total: r.total });
  const addable = r.rooms.reduce((n, x) => n + x.addable, 0);
  $('#g-shown').replaceChildren(...((f.q.trim() || f.room) && addable ? [el('button', { type: 'button', 'data-act': 'addshown' }, tn('groups.addShown', addable))] : []));
  box.replaceChildren(...(r.rooms.length ? r.rooms.map((x) => el('section', {},
    el('div', { class: 'rhead' }, el('h4', {}, roomName(x.name)),
      x.addable ? el('button', { type: 'button', 'data-act': 'addroom', 'data-room': x.name, 'aria-label': t('groups.addRoomAria', { room: roomName(x.name) }) }, tn('groups.addRoom', x.addable)) : el('span', { class: 'hint' }, t('groups.roomAllIn'))),
    el('div', { class: 'chips' }, x.items.map((it) => el('button', { type: 'button', class: 'pickitem', 'data-act': 'add', 'data-id': it.id, 'aria-disabled': it.member ? 'true' : null, title: it.member ? t('groups.inGroup') : null },
      it.label, it.suffix ? el('span', { class: 'gid' }, ` ${it.suffix}`) : '',
      it.available ? '' : el('span', { role: 'img', 'aria-label': t('groups.status.offline'), title: t('groups.status.offline') }, icon('offline', 14)),
      it.member ? el('span', { class: 'rd-tag' }, ' ✓') : '')))))
    : [el('p', { class: 'empty' }, t(r.total ? 'groups.noMatches' : 'groups.nothingShown'))]));
  box.scrollTop = top;
  if (kept) { const b = Array.from(box.querySelectorAll('.pickitem')).find((x) => x.dataset.id === kept); if (b) b.focus({ preventScroll: true }); }
}

async function save() {
  const body = { name: draft.name.trim(), kind: draft.kind, members: draft.members };
  const r = await (draft.id ? api('PUT', `/api/v1/groups/${encodeURIComponent(draft.id)}`, body) : api('POST', '/api/v1/groups', body));
  if (!r.ok) { say(explain(r.data)); return; }
  snap = JSON.stringify({ n: draft.name, k: draft.kind, m: draft.members }); // saved: leaving is not a loss
  location.hash = '';
  await load();
  route();
  say(t('groups.saved'));
}

function route() {
  const h = location.hash;
  curHash = h;
  const id = h.startsWith('#edit=') ? decodeURIComponent(h.slice(6)) : null;
  const g = id && groups.find((x) => x.id === id && !x.source); // automatic groups have no editor
  if (h === '#new' || g) {
    draft = g ? { id: g.id, name: g.name, kind: g.kind, members: [...g.members] } : { id: null, name: prefill, kind: 'switch', members: [] };
    snap = JSON.stringify({ n: draft.name, k: draft.kind, m: draft.members });
    prefill = '';
    f = { q: '', room: '', avail: false };
    $('#groups-list').hidden = true;
    $('#groups-editor').hidden = false;
    renderEditor();
  } else {
    draft = null;
    $('#groups-editor').hidden = true;
    $('#groups-list').hidden = false;
    renderList();
  }
}

// members of one repaint: focus goes to the next row's remove button, else the search box
function afterRemove(idx) {
  const btns = Array.from($('#g-members').querySelectorAll('button[data-act=remove]'));
  const b = btns[Math.min(idx, btns.length - 1)];
  (b || $('#g-q')).focus();
}

document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const id = b.dataset.id || (b.closest('tr[data-id]') && b.closest('tr[data-id]').dataset.id);
  const act = b.dataset.act;
  say();
  if (act === 'new') location.hash = '#new';
  else if (act === 'example') { prefill = t('groups.exampleName'); location.hash = '#new'; }
  else if (act === 'edit') location.hash = `#edit=${encodeURIComponent(id)}`;
  else if (act === 'delete') remove(id);
  else if (act === 'cancel') location.hash = ''; // the hashchange guard asks before discarding
  else if (act === 'save') save();
  else if (act === 'remove') {
    const idx = draft.members.indexOf(id);
    draft.members = draft.members.filter((m) => m !== id);
    paintMembers(); paintPicker(); updateDirty();
    afterRemove(idx);
  } else if (act === 'prune') {
    const gone = new Set(removedIds(entities, draft.members));
    draft.members = draft.members.filter((m) => !gone.has(m));
    paintMembers(); updateDirty();
    $('#g-q').focus();
  } else if (act === 'add') {
    if (b.getAttribute('aria-disabled') === 'true') return;
    draft.members = addIds(draft.members, [id]);
    paintMembers(); paintPicker(); updateDirty();
  } else if (act === 'addroom') {
    const r = offerNow().rooms.find((x) => x.name === b.dataset.room);
    if (r) draft.members = addIds(draft.members, r.items.filter((i) => !i.member).map((i) => i.id));
    paintMembers(); paintPicker(); updateDirty();
  } else if (act === 'addshown') {
    draft.members = addIds(draft.members, offerNow().rooms.flatMap((x) => x.items.filter((i) => !i.member).map((i) => i.id)));
    paintMembers(); paintPicker(); updateDirty();
  }
});
window.addEventListener('hashchange', () => {
  if (revert) { revert = false; return; }
  if (draft && isDirty() && location.hash !== curHash && !confirm(t('groups.discard'))) { revert = true; location.hash = curHash; return; }
  route();
});
window.addEventListener('beforeunload', (ev) => { if (isDirty()) { ev.preventDefault(); ev.returnValue = ''; } });
if (await load()) route();
