// /recording (Aufzeichnung): tabs, filter bar, dirty tracking with one save bar, picker for new values, Kennwert source and energy pickers.
// The server renders every panel and row (no JS = one long page); this module only adds behaviour. textContent only, texts from the catalogue.
// Recording never writes to a device: every call here goes to /api/v1/recording, /history, /aggregates, /settings/energy or /recorder.
import { api, say, loadLang, explain, editAlias } from './ui.mjs';
import { openPicker, capName, connName, typeName } from './device-picker.mjs';
import * as RM from './recording-model.mjs';

const I = await loadLang();
const { t, tn } = I;
const $ = (s, r) => (r || document).querySelector(s);
const $$ = (s, r) => [...(r || document).querySelectorAll(s)];
const enc = encodeURIComponent;
const REC = '/api/v1/recording';
let leaving = false; // set right before a reload that follows a successful save, so the unsaved-changes prompt stays quiet

// ---- tabs: #tab=rec|summaries|energy|storage, or an element id (#energy-screen, #agg-<id>, #e-pvPower); the id only goes to getElementById
const tabBtns = $$('#rtabs [role=tab]');
function showTab(name) {
  for (const b of tabBtns) { const on = b.dataset.tab === name; b.setAttribute('aria-selected', String(on)); b.tabIndex = on ? 0 : -1; }
  for (const pn of $$('[data-panel]')) pn.hidden = pn.dataset.panel !== name;
}
function applyRoute(r) {
  if (r.anchor) {
    const n = document.getElementById(r.anchor);
    const pn = n && n.closest('[data-panel]');
    if (pn) { showTab(pn.dataset.panel); n.scrollIntoView(); return; }
    showTab(RM.TABS[0]);
    return;
  }
  showTab(r.tab);
}
if (tabBtns.length) {
  $('#rtabs').hidden = false;
  for (const b of tabBtns) b.addEventListener('click', () => { history.replaceState(null, '', `#tab=${b.dataset.tab}`); showTab(b.dataset.tab); });
  $('#rtabs').addEventListener('keydown', (ev) => {
    const i = tabBtns.indexOf(document.activeElement);
    if (i < 0 || !['ArrowLeft', 'ArrowRight'].includes(ev.key)) return;
    const nb = tabBtns[(i + (ev.key === 'ArrowRight' ? 1 : tabBtns.length - 1)) % tabBtns.length];
    nb.focus(); nb.click();
  });
  addEventListener('hashchange', () => applyRoute(RM.parseRoute(location.hash)));
  applyRoute(RM.parseRoute(location.hash));
}

// ---- filter bar (state kept in sessionStorage for this tab only)
const FILTERS = { q: '#rf-q', room: '#rf-room', cap: '#rf-cap', conn: '#rf-conn', avail: '#rf-avail' };
const bodyRows = () => $$('#rec-body tr[data-id]');
const rowData = (tr) => ({ tr, name: $('.rec-label', tr).textContent, unit: $('.rec-sub', tr).textContent, room: tr.dataset.room, capability: tr.dataset.cap, connector: tr.dataset.conn, available: tr.dataset.avail === '1' });
function applyFilter() {
  const f = Object.fromEntries(Object.entries(FILTERS).map(([k, sel]) => [k, $(sel).value]));
  try { sessionStorage.setItem('rec-filter', JSON.stringify(f)); } catch { /* storage off: the filter just does not survive a reload */ }
  const rows = bodyRows();
  const ok = new Set(RM.filterRows(rows.map(rowData), f).map((r) => r.tr));
  for (const tr of rows) tr.hidden = !ok.has(tr);
  for (const g of $$('#rec-body tr.rec-grp')) {
    let n = g.nextElementSibling;
    let any = false;
    while (n && !n.classList.contains('rec-grp')) { if (!n.hidden) any = true; n = n.nextElementSibling; }
    g.hidden = !any;
  }
  $('#rf-count').textContent = t('recording.filter.count', { shown: ok.size, total: rows.length });
  $('#rec-none').hidden = !(rows.length && !ok.size);
}
if ($('#rec-filter')) {
  try {
    const saved = JSON.parse(sessionStorage.getItem('rec-filter') || '{}');
    for (const [k, sel] of Object.entries(FILTERS)) if (typeof saved[k] === 'string') $(sel).value = saved[k];
  } catch { /* unreadable: start unfiltered */ }
  $('#rec-filter').addEventListener('input', applyFilter);
  $('#rf-reset').addEventListener('click', () => { for (const sel of Object.values(FILTERS)) $(sel).value = ''; applyFilter(); });
  applyFilter();
}

// ---- rows: dirty tracking, save bar
const num = (v) => (v === '' || v === undefined ? null : Number(v));
const policyOf = (tr, key) => { const o = $$('.retention option', tr).find((x) => x.value === key); return o && { rawDays: num(o.dataset.raw), hourDays: num(o.dataset.hour), dayDays: num(o.dataset.day) }; };
const current = (tr) => ({ mode: $('.mode', tr).value, intervalS: Number($('.interval', tr).value), retention: $('.retention', tr).value });
const nameOf = (tr) => $('.rec-label', tr).textContent;
const isNew = (tr) => tr.dataset.new === '1';
function isDirty(tr) {
  if (isNew(tr)) return true;
  if (tr.dataset.recorded !== '1') return false; // a stopped value has no saved settings; "Wieder aufzeichnen" takes the controls as they are
  const c = current(tr);
  return c.mode !== tr.dataset.mode || c.retention !== tr.dataset.retention || (c.mode === 'interval' && c.intervalS !== Number(tr.dataset.interval));
}
const dirtyRows = () => $$('#rec-new tr[data-id], #rec-body tr[data-id]').filter(isDirty);
function updateBar() {
  const n = dirtyRows().length;
  $('#rec-savebar').hidden = !n;
  $('#rec-dirty').textContent = n ? tn('recording.dirty', n) : '';
  $('#rec-new').hidden = !$$('#rec-new tr[data-id]').length;
}
function wireRows(host) {
  host.addEventListener('change', (ev) => {
    const tr = ev.target.closest('tr[data-id]');
    if (!tr) return;
    $('.rec-int', tr).hidden = $('.mode', tr).value !== 'interval';
    updateBar();
  });
  host.addEventListener('input', updateBar);
}
wireRows($('#rec-body'));
wireRows($('#rec-new'));
addEventListener('beforeunload', (ev) => { if (!leaving && dirtyRows().length) { ev.preventDefault(); ev.returnValue = ''; } });

function discard() {
  for (const tr of $$('#rec-new tr[data-id]')) tr.remove();
  for (const tr of bodyRows()) {
    $('.mode', tr).value = tr.dataset.mode;
    $('.interval', tr).value = tr.dataset.interval;
    $('.retention', tr).value = tr.dataset.retention;
    $('.rec-int', tr).hidden = tr.dataset.mode !== 'interval';
  }
  updateBar();
}
$('#rec-discard').addEventListener('click', discard);

// A shorter retention deletes the older rows for good at the next maintenance run, so it is confirmed before anything is sent.
async function saveAll() {
  const rows = dirtyRows();
  if (!rows.length) return;
  const shorter = rows.filter((tr) => !isNew(tr) && RM.shortens(policyOf(tr, tr.dataset.retention), policyOf(tr, current(tr).retention))).map(nameOf);
  if (shorter.length && !confirm(t('recording.shortenConfirm', { names: shorter.join(', ') }))) return;
  for (const tr of rows) {
    const body = { entityId: tr.dataset.id, ...current(tr) };
    const r = isNew(tr) || tr.dataset.recorded !== '1' ? await api('POST', REC, body) : await api('PUT', `${REC}/${enc(tr.dataset.id)}`, body);
    if (!r.ok) { say(explain(r.data)); return; }
  }
  leaving = true;
  location.reload();
}

// ---- candidates for the pickers: every entity with a number or a recording (same list the API offers)
let recMap = new Map();
let entities = [];
let loaded = null;
function loadCandidates() {
  loaded = loaded || Promise.all([api('GET', '/api/v1/entities'), api('GET', REC)]).then(([e, r]) => {
    if (!e.ok || !r.ok) { loaded = null; say(explain(e.ok ? r.data : e.data)); return false; }
    recMap = new Map(r.data.map((x) => [x.entityId, x]));
    entities = e.data.filter((x) => recMap.has(x.id)).map((x) => ({ id: x.id, name: x.name, alias: x.alias, model: x.model, typeKey: x.typeKey, room: x.room, capability: x.capability, connector: x.connector, text: x.text, state: { available: !x.state || x.state.available !== false } }));
    for (const k of $$('[data-pick]').map((b) => b.dataset.pick)) energyStatus(k);
    return true;
  });
  return loaded;
}

// add a value: the picker hides what is already in the table; the new row is a clone of <template id="rec-tpl">
function addNew(id) {
  const r = recMap.get(id);
  if (!r) return;
  const have = $$('#rec-new tr[data-id], #rec-body tr[data-id]').find((x) => x.dataset.id === id);
  if (have) { have.hidden = false; have.scrollIntoView(); return; }
  const s = RM.suggest(r.capability);
  const tr = $('#rec-tpl').content.firstElementChild.cloneNode(true);
  Object.assign(tr.dataset, { id, room: r.room, cap: r.capability, conn: r.connector, avail: r.available ? '1' : '0' });
  $('.rec-label', tr).textContent = r.label;
  const ra = document.createElement('button'); // the template has no rename button (only values that exist get one)
  Object.assign(ra, { type: 'button', className: 'rec-alias', textContent: t('alias.edit') });
  ra.dataset.act = 'rec-alias'; ra.dataset.alias = r.alias || ''; ra.dataset.name = r.deviceName || r.name;
  ra.setAttribute('aria-label', t('alias.editOf', { name: r.label }));
  $('.rec-label', tr).after(ra);
  $('.rec-sub', tr).textContent = [r.alias && r.alias !== r.deviceName ? t('alias.original', { name: r.deviceName }) : '', typeName(r), capName(r.capability), r.unit, connName(r.connector)].filter(Boolean).join(' · ');
  $('.mode', tr).value = s.mode;
  $('.interval', tr).value = s.intervalS;
  $('.retention', tr).value = s.retention;
  $('.rec-int', tr).hidden = s.mode !== 'interval';
  $('.mode', tr).setAttribute('aria-label', t('recording.modeOf', { name: r.name }));
  $('.interval', tr).setAttribute('aria-label', t('recording.intervalOf', { name: r.name }));
  $('.retention', tr).setAttribute('aria-label', t('recording.retentionOf', { name: r.name }));
  $('.rec-also', tr).textContent = t(RM.previewFor(r.capability).also.includes('energy') ? 'recording.previewEnergy' : 'recording.previewSummary');
  $('#rec-new').append(tr);
  updateBar();
  tr.scrollIntoView();
}
$('#rec-add').addEventListener('click', async () => {
  if (!(await loadCandidates())) return;
  const inTable = new Set($$('#rec-new tr[data-id], #rec-body tr[data-id]').map((x) => x.dataset.id));
  const id = await openPicker({ title: t('recording.pick.title'), entities, note: t('recording.pick.note'), hide: inTable, hideLabel: t('recording.pick.showRecorded'), used: inTable, usedLabel: t('recording.pick.already') });
  if (id) addNew(id);
});

// ---- Kennwert: source through the picker; the record-source box is offered while the source is not recorded
const sourceCap = () => { const r = recMap.get($('#asource').value); return r && r.capability; };
function summaryPreview() {
  const src = $('#asource').value;
  const box = $('#arec-field');
  box.hidden = !src || Boolean(recMap.get(src) && recMap.get(src).recorded);
  if (!src) { $('#apreview').textContent = ''; return; }
  const align = $('#aalign').value;
  $('#apreview').textContent = t('recording.summaryPreview', { stat: t(`recording.stat.${$('#astat').value}`), source: $('#asource-pick').textContent, window: align === 'rolling' ? t('recording.window.rollingOf', { hours: $('#awindow').value }) : t(`recording.align.${align}`) });
}
$('#asource-pick').addEventListener('click', async () => {
  if (!(await loadCandidates())) return;
  const id = await openPicker({ title: t('recording.pick.sourceTitle'), entities, note: t('recording.pick.sourceNote'), current: $('#asource').value });
  if (!id) return;
  const e = entities.find((x) => x.id === id);
  $('#asource').value = id;
  $('#asource-pick').textContent = e ? e.alias || e.name : id;
  $('#arec').checked = !(recMap.get(id) && recMap.get(id).recorded); // ticked by default while the source is not recorded
  summaryPreview();
});
for (const sel of ['#astat', '#awindow', '#aalign']) $(sel).addEventListener('input', summaryPreview);
async function addSummary() {
  const src = $('#asource').value;
  if (!src) { say(t('recording.needSource')); $('#asource-pick').focus(); return; }
  const body = { name: $('#aname').value, sourceEntityId: src, stat: $('#astat').value, windowH: Number($('#awindow').value), align: $('#aalign').value };
  const r = await api('POST', '/api/v1/aggregates', body);
  if (!r.ok) { say(explain(r.data)); return; }
  if (!$('#arec-field').hidden && $('#arec').checked) {
    const second = await api('POST', REC, { entityId: src, ...RM.suggest(sourceCap()) });
    if (!second.ok) { say(explain(second.data)); return; } // the Kennwert exists, but has no data until the source is recorded
  }
  location.reload();
}

// ---- energy fields: picker button plus a status line saying what happens to the chosen value
function energyStatus(k) {
  const out = document.getElementById(`e-${k}-rec`);
  const id = document.getElementById(`e-${k}`).value;
  const cap = $(`[data-pick="${k}"]`).dataset.cap;
  const r = id && recMap.get(id);
  const text = !id || !recMap.size ? '' : r && r.recorded ? t('recording.energy.recorded', { retention: t(`retention.${r.retention}.label`) })
    : cap === 'soc' ? t('recording.energy.live') : t(cap === 'power' ? 'recording.energy.willPower' : 'recording.energy.willCounter', { retention: t('retention.long.label') });
  out.textContent = text;
}
for (const b of $$('[data-pick]')) {
  const k = b.dataset.pick;
  document.getElementById(`e-${k}`).addEventListener('change', () => energyStatus(k));
  b.addEventListener('click', async () => {
    if (!(await loadCandidates())) return;
    const select = document.getElementById(`e-${k}`);
    const soc = b.dataset.cap === 'soc';
    const id = await openPicker({ title: t('recording.pick.energyTitle'), entities, caps: soc ? undefined : [b.dataset.cap], hint: soc ? ['soc'] : undefined, note: t('recording.pick.energyNote'), current: select.value });
    if (!id) return;
    if (!$$('option', select).some((o) => o.value === id)) {
      const e = entities.find((x) => x.id === id);
      const o = document.createElement('option');
      o.value = id;
      o.textContent = e ? e.alias || e.name : id;
      select.append(o);
    }
    select.value = id;
    energyStatus(k);
  });
}

// ---- row and button actions (stop, resume, delete act at once; delete asks first)
async function act(method, url, body) {
  const r = await api(method, url, body);
  if (r.ok) location.reload(); else say(explain(r.data));
}
// rename one value: the label updates in place (the server sends its SSE event to other open pages only)
async function aliasRow(b, tr) {
  const e = await editAlias(tr.dataset.id, b.dataset.alias, b.dataset.name);
  if (!e) return;
  b.dataset.alias = e.alias || '';
  $('.rec-label', tr).textContent = e.alias || e.name;
  b.setAttribute('aria-label', t('alias.editOf', { name: e.alias || e.name }));
}
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const tr = b.closest('tr');
  const id = tr && tr.dataset.id;
  switch (b.dataset.act) {
    case 'rec-save-all': saveAll(); break;
    case 'rec-remove-new': tr.remove(); updateBar(); break;
    case 'rec-alias': aliasRow(b, tr); break;
    case 'rec-stop': act('DELETE', `${REC}/${enc(id)}`); break;
    case 'rec-resume': act('POST', REC, { entityId: id, ...current(tr) }); break;
    case 'hist-delete': if (confirm(t('recording.deleteHistoryConfirm'))) act('DELETE', `/api/v1/history/${enc(id)}`); break;
    case 'agg-delete': if (confirm(t('recording.deleteSummaryConfirm'))) act('DELETE', `/api/v1/aggregates/${enc(id)}`); break;
    case 'energy-save': {
      const body = { visibleTo: $('#e-visibleTo').value };
      for (const sel of $$('select[data-field]')) body[sel.dataset.field] = sel.value || null;
      act('PUT', '/api/v1/settings/energy', body);
      break;
    }
    case 'maint': if (b.dataset.action !== 'vacuum' || confirm(t('recording.vacuumConfirm'))) act('POST', '/api/v1/recorder/maintenance', { action: b.dataset.action }); break;
    case 'reset': if (confirm(t('recording.resetConfirm'))) act('POST', '/api/v1/recorder/reset', {}); break;
    case 'agg-add': addSummary(); break;
  }
});

updateBar();
loadCandidates(); // fills the energy status lines; a failure shows its message and the pickers retry on click
