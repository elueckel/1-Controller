// Page /keys: learned panels (wizard), live key presses, all wall buttons with room/channel, "used by", hints, name and note. textContent only.
// Pressing a button lights up its row (the learn mode of this page). Only GET /api/v1/keys, PUT /api/v1/keys/:id, /api/v1/keys/devices[/:id] and the admin event stream are used.
import { loadLang, api, say, el, field, emptyState, explain } from './ui.mjs';
import { createWizard, groupPanelKeys, groupChannels } from './keys-wizard.mjs';

const { t } = await loadLang();
const evText = (type) => { const k = `rules.key.${type}`; const v = t(k); return v === k ? type : v; };
const evList = (a) => (a || []).map(evText).join(', ');
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const stamp = (ms) => (ms ? new Date(ms).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '');
const keyName = (k) => (k.connector === 'hm' && k.channelIndex != null ? `${k.name} (${t('keys.channel', { n: k.channelIndex })})` : k.name);

const listBody = document.querySelector('#keys-list tbody');
const recentBody = document.querySelector('#keys-recent tbody');
const recentEmpty = document.querySelector('#keys-recent-empty');
const filterBox = document.querySelector('[data-filter]');
let keys = [];
let devices = [];
let since = null;
let wiz = null; // the running wizard { w, ... }
const rows = new Map(); // entityId -> { tr, last }

const q = el('input', { type: 'search', 'aria-label': t('keys.search') });
filterBox.append(field(t('keys.search'), q));

function users(k) {
  if (!k.users.length) return el('span', {}, '–');
  return el('span', {}, k.users.map((u, i) => {
    if (u.kind === 'lighting') return el('span', {}, i ? ', ' : '', el('a', { href: '/lighting' }, `${t('keys.user.lighting')}: ${u.name}`));
    return el('span', {}, i ? ', ' : '', el('a', { href: `/rules#rule=${encodeURIComponent(u.id)}` }, u.name), u.enabled ? '' : ` ${t('keys.user.off')}`, ` (${evList(u.events)})`);
  }));
}

function chips(k) {
  return el('span', {}, k.warnings.map((w) => {
    const p = { ...w.params, want: evList(w.params.want), got: evList(w.params.got), since: stamp(w.params.since) };
    const key = `keys.${w.level === 'info' ? 'info' : 'warn'}.${w.code}`;
    return el('span', { class: `badge ${w.level === 'info' ? 'off' : 'warn'}` }, t(key, p));
  }));
}

function editRow(k, tr) {
  const name = el('input', { type: 'text', maxlength: 60, value: k.alias || '' });
  const note = el('input', { type: 'text', maxlength: 200, value: k.note || '' });
  const save = el('button', { type: 'button', class: 'primary' }, t('common.save'));
  const cancel = el('button', { type: 'button' }, t('common.cancel'));
  const row = el('tr', { 'data-edit': k.entityId }, el('td', { colspan: 7 },
    el('div', { class: 'fgrid' }, field(t('keys.f.name'), name, '', t('keys.f.nameHint')), field(t('keys.f.note'), note)),
    el('div', { class: 'actions' }, save, cancel)));
  cancel.addEventListener('click', () => { row.remove(); tr.querySelector('button').focus(); });
  save.addEventListener('click', async () => {
    const r = await api('PUT', `/api/v1/keys/${encodeURIComponent(k.entityId)}`, { name: name.value, note: note.value });
    if (!r.ok) { say(explain(r.data)); return; }
    say(t('keys.saved'));
    await load();
  });
  tr.after(row);
  name.focus();
}

function keyRow(k) {
  const last = el('td', {}, k.seen ? stamp(k.seen.last) : t('keys.never'));
  const edit = el('button', { type: 'button', 'aria-label': t('keys.editAria', { name: keyName(k) }) }, t('keys.edit'));
  const tr = el('tr', { 'data-key': k.entityId },
    el('td', {}, el('strong', {}, keyName(k)), k.note ? el('div', { class: 'hint' }, k.note) : null),
    el('td', {}, k.room), last,
    el('td', {}, k.seen ? k.seen.events.map((e) => evText(e.type)).join(', ') : ''),
    el('td', {}, users(k)), el('td', {}, chips(k)), el('td', {}, edit));
  edit.addEventListener('click', () => { const open = tr.nextElementSibling; if (open && open.dataset.edit) { open.remove(); return; } editRow(k, tr); });
  rows.set(k.entityId, { tr, last });
  return tr;
}

const allBox = el('div', { id: 'keys-groups' });
document.querySelector('#keys-list').after(allBox);
const chanOpen = new Set(); // group ids the user opened; a search opens the matching ones
function render() {
  const needle = q.value.trim();
  rows.clear();
  const groups = groupChannels(keys, needle);
  allBox.replaceChildren(...groups.map((g) => {
    const body = el('tbody', {}, g.items.map(keyRow));
    const d = el('details', { class: 'keys-grp', 'data-group': g.id }, el('summary', {}, el('strong', {}, g.label), ' ', el('span', { class: 'hint' }, t('keys.all.channels', { n: g.items.length }))),
      el('table', {}, el('thead', {}, el('tr', {}, ...['keys.col.key', 'keys.col.room', 'keys.col.last', 'keys.col.sent', 'keys.col.users', 'keys.col.hints', 'keys.col.actions'].map((c) => el('th', {}, t(c))))), body));
    d.open = g.match || chanOpen.has(g.id);
    d.addEventListener('toggle', () => { if (!g.match) { if (d.open) chanOpen.add(g.id); else chanOpen.delete(g.id); } });
    return d;
  }));
  document.querySelector('#keys-all .ac-empty')?.remove();
  if (!groups.length) document.querySelector('#keys-all').append(emptyState(t('keys.all.empty'), keys.length ? null : { label: t('nav.system.hcu'), href: '/hcu' }));
}
q.addEventListener('input', render);

function recentRow(x) {
  const label = x.known ? (x.channelIndex != null && x.connector === 'hm' ? `${x.name} (${t('keys.channel', { n: x.channelIndex })})` : x.name) : t('keys.unknown', { device: x.device, n: x.channelIndex == null ? '?' : x.channelIndex });
  return el('tr', { 'data-seq': x.seq }, el('td', {}, clock(x.lastTs)), el('td', {}, label), el('td', {}, x.room), el('td', {}, evText(x.eventType)), el('td', {}, x.count));
}
function showRecent(x) {
  const old = recentBody.querySelector(`[data-seq="${x.seq}"]`);
  if (old) old.remove();
  recentBody.prepend(recentRow(x));
  while (recentBody.children.length > 100) recentBody.lastChild.remove();
  recentEmpty.hidden = true;
}

async function load() {
  const r = await api('GET', '/api/v1/keys');
  if (!r.ok) { say(explain(r.data)); return; }
  keys = r.data.keys;
  devices = r.data.devices || [];
  renderDevices();
  since = r.data.since;
  render();
  recentBody.replaceChildren(...r.data.recent.map(recentRow));
  recentEmpty.hidden = r.data.recent.length > 0;
}

const es = new EventSource('/api/v1/events');
es.addEventListener('keypress', (m) => {
  let x;
  try { x = JSON.parse(m.data); } catch { return; }
  showRecent(x);
  const k = keys.find((y) => y.entityId === x.entityId);
  const row = k && rows.get(k.entityId);
  if (!row) return;
  row.last.textContent = stamp(x.lastTs);
  const grpEl = row.tr.closest('details'); if (grpEl) grpEl.open = true;
  document.querySelectorAll('#keys-groups .hit').forEach((n) => n.classList.remove('hit'));
  row.tr.classList.add('hit');
  row.tr.scrollIntoView({ block: 'nearest' });
});

// ---- panels ("Taster") and the wizard ---------------------------------------------------------------------------------------
const devList = document.querySelector('#keys-dev-list');
const wizCard = document.querySelector('#keys-wizard');
const wizBody = document.querySelector('#keys-wizard-body');
const kindWord = (k) => t(`keys.kind.${k}`);
const btn = (label, cls = '') => el('button', { type: 'button', class: cls }, label);
const chan = (r) => (r ? [r.device || r.name, r.channelIndex != null ? t('keys.channel', { n: r.channelIndex }) : '', r.room].filter(Boolean).join(' · ') : '');
const slotChan = (s) => [s.deviceName, s.channelIndex != null ? t('keys.channel', { n: s.channelIndex }) : '', s.room].filter(Boolean).join(' · ');

const devOpen = new Map(); // panel id -> opened by the user; default: open up to 2 panels, closed beyond
function renderDevices() {
  devList.replaceChildren(...(devices.length ? devices.map(deviceEl) : [emptyState(t('keys.dev.empty'), { label: t('keys.dev.add'), onClick: () => startWizard(null) })]));
}

function deviceEl(d) {
  const slots = d.keys.flatMap((k) => [k.short, k.long]).filter(Boolean);
  const nDev = new Set(slots.map((s) => s.deviceName)).size;
  const rename = btn(t('keys.dev.rename'));
  const relearn = btn(t('keys.dev.relearn'));
  const del = btn(t('keys.dev.delete'));
  const head = el('div', { class: 'actions' }, rename, relearn, del);
  const groups = groupPanelKeys(d.keys);
  const rowOf = (k, i) => ['short', 'long'].map((kind) => {
    const s = k[kind];
    const again = btn(t('keys.dev.relearnOne'));
    again.addEventListener('click', () => startWizard(d, [{ key: i, kind }]));
    if (!s) return el('tr', { 'data-key-index': i }, el('td', {}, k.name), el('td', {}, kindWord(kind)), el('td', { colspan: 5 }, el('span', { class: 'hint' }, t('keys.dev.notLearned')), ' ', again));
    return el('tr', { 'data-key-index': i }, el('td', {}, k.name), el('td', {}, kindWord(kind)), el('td', {}, slotChan(s)),
      el('td', {}, s.last ? stamp(s.last) : t('keys.never')), el('td', {}, users(s)), el('td', {}, chips(s)), el('td', {}, again));
  });
  const rows = groups.flatMap((g) => [groups.length > 1 && g.label ? el('tr', { class: 'keys-sep' }, el('th', { colspan: 7 }, g.label)) : null, ...g.keys.flatMap((i) => rowOf(d.keys[i], i))].filter(Boolean));
  const warns = slots.reduce((n, s) => n + s.warnings.filter((w) => w.level !== 'info').length, 0);
  const sum = el('summary', {}, el('strong', {}, d.name), ' ', el('span', { class: 'hint' }, t('keys.dev.summary', { devices: nDev, keys: d.keys.length })), warns ? el('span', { class: 'badge warn' }, t('keys.dev.warns', { n: warns })) : null);
  const box = el('details', { class: 'keys-dev', 'data-dev': d.id }, sum, head,
    el('table', {}, el('thead', {}, el('tr', {}, ...['keys.col.key', 'keys.col.kind', 'keys.col.channel', 'keys.col.last', 'keys.col.users', 'keys.col.hints', 'keys.col.actions'].map((c) => el('th', {}, t(c))))), el('tbody', {}, rows)));
  box.open = devOpen.has(d.id) ? devOpen.get(d.id) : devices.length <= 2;
  box.addEventListener('toggle', () => devOpen.set(d.id, box.open));
  rename.addEventListener('click', () => renameEl(d, box, head));
  relearn.addEventListener('click', () => startWizard(d, null));
  del.addEventListener('click', async () => {
    if (!confirm(t('keys.dev.confirmDelete', { name: d.name }))) return;
    const r = await api('DELETE', `/api/v1/keys/devices/${encodeURIComponent(d.id)}`, { confirm: true });
    if (!r.ok) { say(explain(r.data)); return; }
    say(t('keys.dev.deleted'));
    await load();
  });
  return box;
}

const bodyOf = (d, name, names) => ({ name, aliases: d.aliases, keys: d.keys.map((k, i) => ({ name: names[i], short: k.short && { entityId: k.short.entityId, events: k.short.events }, long: k.long && { entityId: k.long.entityId, events: k.long.events } })) });

function renameEl(d, box, head) {
  if (box.querySelector('[data-rename]')) return;
  const name = el('input', { type: 'text', maxlength: 30, value: d.name });
  const ks = d.keys.map((k) => el('input', { type: 'text', maxlength: 24, value: k.name }));
  const save = btn(t('common.save'), 'primary');
  const cancel = btn(t('common.cancel'));
  const form = el('div', { 'data-rename': d.id }, el('div', { class: 'fgrid' }, field(t('keys.dev.name'), name), ks.map((i, n) => field(t('keys.wiz.keyName', { n: n + 1 }), i))), el('div', { class: 'actions' }, save, cancel));
  cancel.addEventListener('click', () => form.remove());
  save.addEventListener('click', async () => {
    const r = await api('PUT', `/api/v1/keys/devices/${encodeURIComponent(d.id)}`, bodyOf(d, name.value, ks.map((i) => i.value)));
    if (!r.ok) { say(explain(r.data)); return; }
    say(t('keys.dev.saved'));
    await load();
  });
  head.after(form);
  name.focus();
}

document.querySelector('#keys-wiz-start').addEventListener('click', () => startWizard(null));

const guard = (ev) => { ev.preventDefault(); };
function closeWizard() {
  const cur = wiz;
  wiz = null; // first: cancel() redraws, and the redraw of a cancelled wizard calls closeWizard again
  if (cur) { clearInterval(cur.tick); cur.w.cancel(); }
  window.removeEventListener('beforeunload', guard);
  wizCard.hidden = true;
  wizBody.replaceChildren();
}

// dev = a stored panel (learn again), only = [{key, kind}] to learn just those; without dev a new panel is started with the entry form
function startWizard(dev, only = null) {
  if (wiz) { say(t('keys.wiz.running')); return; }
  wizCard.hidden = false;
  wizCard.scrollIntoView({ block: 'nearest' });
  if (dev) { runWizard({ dev, only, name: dev.name, names: dev.keys.map((k) => k.name), lang: true, aliases: dev.aliases }); return; }
  const name = el('input', { type: 'text', maxlength: 30 });
  const count = el('input', { type: 'number', min: 1, max: 12, value: 4 });
  const lang = el('input', { type: 'checkbox', checked: true });
  const aliases = el('input', { type: 'checkbox', checked: true });
  const go = btn(t('keys.wiz.start'), 'primary');
  const cancel = btn(t('common.cancel'));
  wizBody.replaceChildren(el('div', { class: 'fgrid' }, field(t('keys.dev.name'), name), field(t('keys.wiz.count'), count), field(t('keys.wiz.long'), lang), field(t('keys.wiz.aliases'), aliases)), el('div', { class: 'actions' }, go, cancel));
  cancel.addEventListener('click', closeWizard);
  go.addEventListener('click', () => {
    const n = Number(count.value);
    if (!name.value.trim() || !Number.isInteger(n) || n < 1 || n > 12) { say(t('keys.wiz.entryInvalid')); return; }
    say();
    runWizard({ dev: null, only: null, name: name.value.trim(), names: Array.from({ length: n }, (_, i) => t('keys.wiz.defaultKey', { n: i + 1 })), lang: lang.checked, aliases: aliases.checked });
  });
  name.focus();
}

function runWizard({ dev, only, name, names, lang, aliases }) {
  const entities = new Map(keys.map((k) => [k.entityId, { name: k.name, deviceName: k.deviceName, channelIndex: k.channelIndex, room: k.room, longPress: k.longPress }]));
  const taken = new Map();
  for (const d of devices) if (!dev || d.id !== dev.id) for (const k of d.keys) for (const kind of ['short', 'long']) if (k[kind]) taken.set(`${k[kind].entityId}|${kind}`, `${d.name} · ${k.name}`);
  const done = new Set();
  let note = '';
  const w = createWizard({ count: names.length, names, lang, existing: dev && dev.keys, only, taken, entities, onChange: () => { track(); draw(); } });
  wiz = { w, tick: null };
  window.addEventListener('beforeunload', guard);
  const track = () => { // one line for the step that was just taken
    for (const s of w.state().steps) {
      const id = `${s.key}|${s.kind}`;
      if (s.status !== 'done' || done.has(id)) continue;
      done.add(id);
      if (!s.result.seen.length && !s.info) continue;
      const types = s.result.seen.map(evText).join(', ');
      note = [t('keys.wiz.took', { key: names[s.key], kind: kindWord(s.kind), channel: chan(s.result) }), types ? t('keys.wiz.reported', { types }) : '', s.info && s.info.hint ? t('keys.wiz.err.otherDevice') : ''].filter(Boolean).join(' ');
    }
  };
  const status = el('p', { role: 'status', 'aria-live': 'polite', class: 'hint' });
  const countdown = el('span', { id: 'kw-count' });
  const tick = () => { const left = Math.max(0, Math.ceil((w.state().deadline - Date.now()) / 1000)); countdown.textContent = t('keys.wiz.left', { n: left }); };
  const errParams = (st) => {
    const i = st.info || {};
    return { device: i.device, n: i.channel == null ? '?' : i.channel, names: (i.names || []).join(', '), label: i.label, key: i.key != null ? names[i.key] : '', kind: i.kind ? kindWord(i.kind) : '', short: i.short, long: i.long };
  };

  function draw() {
    const st = w.state();
    clearInterval(wiz && wiz.tick);
    if (st.phase === 'cancelled') { const off = st.code === 'offline'; closeWizard(); say(t(off ? 'keys.wiz.err.offline' : 'keys.wiz.cancelled')); return; }
    const cancel = btn(t('common.cancel'));
    cancel.addEventListener('click', () => { w.cancel(); });
    if (st.phase === 'review') { drawReview(st, cancel); return; }
    const s = st.steps[st.cur];
    const actions = el('div', { class: 'actions' });
    const add = (label, fn, cls) => { const b = btn(label, cls); b.addEventListener('click', fn); actions.append(b); };
    const blocked = st.phase === 'blocked' || st.phase === 'confirm';
    if (st.phase === 'confirm') add(t('keys.wiz.accept'), () => w.accept(), 'primary');
    if (blocked) add(t('keys.wiz.retry'), () => w.retry(), 'primary');
    add(t('keys.wiz.skip'), () => w.skip());
    if (st.canShortOnly) add(t('keys.wiz.shortOnly'), () => w.shortOnly());
    actions.append(cancel);
    let msg = '';
    if (st.phase === 'blocked' || st.phase === 'confirm') msg = t(st.code === 'wrongKind' ? `keys.wiz.err.wrongKind${st.info.want === 'long' ? 'Long' : 'Short'}` : `keys.wiz.err.${st.code}`, errParams(st));
    else if (st.phase !== 'listen') msg = t('keys.wiz.heard');
    status.textContent = msg;
    wizBody.replaceChildren(
      el('p', { class: 'kw-step' }, t(`keys.wiz.press.${s.kind}`, { key: names[s.key] })),
      el('p', { class: 'hint' }, t('keys.wiz.stepOf', { n: st.cur + 1, total: st.total }), ' ', blocked ? '' : countdown),
      status, note ? el('p', { class: 'hint' }, note) : null, actions);
    if (!blocked) { tick(); wiz.tick = setInterval(tick, 1000); }
  }

  function drawReview(st, cancel) {
    const inputs = names.map((n) => el('input', { type: 'text', maxlength: 24, value: n }));
    const rows = names.map((n, i) => {
      const cell = (kind) => {
        const s = st.steps.find((x) => x.key === i && x.kind === kind);
        const again = btn(t('keys.dev.relearnOne'));
        again.addEventListener('click', () => { names.forEach((_, j) => w.setName(j, inputs[j].value)); w.relearn(i, kind); });
        const what = !s ? t('keys.wiz.notAsked') : s.status === 'done' ? chan(s.result) : s.info && s.info.reason === 'shortOnly' ? t('keys.wiz.err.shortOnly') : t('keys.wiz.skipped');
        return el('td', {}, what, ' ', s ? again : null);
      };
      return el('tr', { 'data-key-index': i }, el('td', {}, inputs[i]), cell('short'), cell('long'));
    });
    const save = btn(t('common.save'), 'primary');
    save.disabled = !st.canSave;
    save.addEventListener('click', async () => {
      names.forEach((_, j) => w.setName(j, inputs[j].value));
      const body = { name, aliases, keys: w.result() };
      const r = dev ? await api('PUT', `/api/v1/keys/devices/${encodeURIComponent(dev.id)}`, body) : await api('POST', '/api/v1/keys/devices', body);
      if (!r.ok) { say(explain(r.data)); return; }
      closeWizard();
      say(t('keys.dev.saved'), r.data.aliasKept && r.data.aliasKept.length ? ` ${t('keys.dev.aliasKept', { names: r.data.aliasKept.join(', ') })}` : '');
      await load();
    });
    wizBody.replaceChildren(el('p', {}, t('keys.wiz.review', { name })),
      el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, t('keys.col.key')), el('th', {}, kindWord('short')), el('th', {}, kindWord('long')))), el('tbody', {}, rows)),
      note ? el('p', { class: 'hint' }, note) : null, el('div', { class: 'actions' }, save, cancel));
  }

  es.addEventListener('keypress', (m) => { let x; try { x = JSON.parse(m.data); } catch { return; } if (wiz && wiz.w === w) w.event(x); });
  es.addEventListener('error', () => { if (es.readyState === 2 && wiz && wiz.w === w) w.offline(); });
  w.start();
}

await load();
