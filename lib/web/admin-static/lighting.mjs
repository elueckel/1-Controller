// /lighting: area table (dry run / live), area editor as a wizard (5 steps like /quick, one shown at a time) with chip pickers, look editors, events, preview. textContent only.
// API: GET /api/v1/lighting, POST /api/v1/lighting/areas, PUT|DELETE /api/v1/lighting/areas/:id,
//      POST /api/v1/lighting/areas/:id/{live,resume}, POST /api/v1/lighting/preview.
// Going live is only ever the confirmed POST .../live; saving never sends `live`.
import { el, api, say, field, emptyState, explain, loadLang, icon, markField, clearFields } from './ui.mjs';
import { pickField } from './device-picker.mjs';
import { STEPS, stepsDone, stepOfError, stepOfPath, errKey, lampError, issues, toPick } from './lighting-model.mjs';

const $ = (s, r = document) => r.querySelector(s);
const I = await loadLang();
const { t, fmtTime, fmtDateTime } = I;
const de = document.documentElement.lang !== 'en';
let data = null;
let editing = null; // { id|null, base, uses: Map(entityId -> use), events: [{id?, name, from, to, enabled, lookHost}] }
let pk = null; // { lamps, motionIds, triggerIds, luxEntityId } pickField handles, built once
let previewKey = ''; // JSON of the area that was last previewed
let errSteps = new Set(); // step names with an API error
let step = STEPS[0]; // the wizard step on screen
const readers = new WeakMap(); // look editor host -> () => look

// --- small converters --------------------------------------------------------------

const getPath = (o, p) => p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);
function setPath(o, p, v) {
  const ks = p.split('.');
  const last = ks.pop();
  const host = ks.reduce((x, k) => { if (typeof x[k] !== 'object' || x[k] === null) x[k] = {}; return x[k]; }, o);
  host[last] = v;
}

// hue 0-360 / saturation 0-100 at full brightness <-> #rrggbb for the native colour input
function hsToHex(c) {
  const h = (c ? c.hue : 30) / 60;
  const s = (c ? c.sat : 60) / 100;
  const f = (n) => { const k = (n + h) % 6; return Math.round(255 * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)))); };
  return `#${[f(5), f(3), f(1)].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}
function hexToHs(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { hue: Math.round(h * 60) % 360, sat: Math.round(max ? (d / max) * 100 : 0) };
}

const toDisp = (s) => (de && /^\d\d-\d\d$/.test(s) ? `${s.slice(3)}.${s.slice(0, 2)}.` : s);
function fromDisp(s) {
  const v = String(s).trim();
  const m = de && /^(\d{1,2})\.(\d{1,2})\.?$/.exec(v);
  return m ? `${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : v;
}

const chip = (key) => el('span', { class: 'chip' }, t(key));
const warnText = (w) => t(`lighting.warn.${w.code}`, w.params);

// --- area list ---------------------------------------------------------------------

const first3 = (names) => (names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', '));

function areaRow(a) {
  const v = data.view.find((x) => x.id === a.id) || { lamps: [], hints: [] };
  const now = v.decision ? t('lighting.now', { text: v.decision.text }) : t('lighting.now.none');
  const notes = [...(v.hints || []).map((h) => t(`lighting.hint.${h}`)), ...(data.warnings[a.id] || []).map(warnText)];
  const fold = (label, kids, open = false) => el('details', { class: 'ac-adv', open }, el('summary', {}, label), kids);
  return el('tr', { 'data-area': a.id },
    el('td', { class: 'q-ic' }, icon('moon', 20)),
    el('td', {}, el('strong', {}, a.name), el('span', { class: 'hint' }, now),
      v.senseText ? el('span', { class: 'hint' }, v.senseText) : null,
      v.lamps.length ? fold(t('lighting.list.lamps', { n: v.lamps.length }), el('ul', {}, v.lamps.map((l) => el('li', {}, l.name, ' ', l.kind ? chip(`lighting.kind.${l.kind}`) : null, ': ', l.text))), (v.hints || []).includes('lampsNotSet')) : null,
      notes.length ? el('p', { class: 'hint' }, el('span', { class: 'chip chip-warn' }, t('lighting.warn.chip')), notes[0]) : null,
      notes.length > 1 ? fold(t('lighting.list.hints', { n: notes.length - 1 }), notes.slice(1).map((x) => el('p', { class: 'hint' }, x))) : null),
    el('td', {}, first3(v.lamps.map((l) => l.name))),
    el('td', {}, el('span', { class: `q-state ${a.live ? 'on' : 'off'}` }, t(a.live ? 'lighting.chip.live' : 'lighting.chip.dry'))),
    el('td', {}, el('div', { class: 'actions plain' },
      el('button', { type: 'button', 'data-act': 'edit' }, t('lighting.btn.edit')),
      el('button', { type: 'button', 'data-act': 'live' }, t(a.live ? 'lighting.btn.dry' : 'lighting.btn.live')),
      el('button', { type: 'button', 'data-act': 'resume' }, t('lighting.btn.resume')),
      el('button', { type: 'button', class: 'danger', 'data-act': 'delete' }, t('lighting.btn.delete')))));
}

function paintList() {
  const box = $('#l-list');
  if (!data.areas.length) { box.replaceChildren(emptyState(t('lighting.empty'), { label: t('lighting.btn.add'), onClick: () => { location.hash = 'new'; } })); return; }
  box.replaceChildren(el('div', { class: 'tablewrap' }, el('table', { class: 'q-table' },
    el('caption', { class: 'sr-only' }, t('lighting.areas.heading')),
    el('thead', {}, el('tr', {}, el('th', {}, ''), ...['name', 'lamps', 'state', 'actions'].map((k) => el('th', {}, t(`lighting.col.${k}`))))),
    el('tbody', {}, data.areas.map(areaRow)))));
}

function paintLog() {
  const box = $('#l-log-body');
  if (!data.log.length) { box.replaceChildren(el('p', { class: 'empty' }, t('lighting.log.empty'))); return; }
  box.replaceChildren(el('table', {},
    el('thead', {}, el('tr', {}, ['time', 'area', 'state', 'reason'].map((k) => el('th', {}, t(`lighting.col.${k}`))))),
    el('tbody', {}, data.log.map((x) => el('tr', {}, el('td', {}, fmtDateTime(x.at, data.timeZone)), el('td', {}, x.area), el('td', {}, t(`lighting.tl.${x.kind}`)), el('td', {}, x.live === false ? `${x.text} (${t('lighting.chip.dry')})` : x.text))))));
}

async function load() {
  const r = await api('GET', '/api/v1/lighting');
  if (!r.ok) { say(explain(r.data)); return; }
  data = r.data;
  if (pk) for (const [k, p] of Object.entries(pk)) p.setData(pickRows(k));
  paintList();
  paintLog();
}

async function onAct(ev) {
  const b = ev.target.closest('button[data-act]');
  const box = b && b.closest('[data-area]');
  if (!b || !box) return;
  const a = data.areas.find((x) => x.id === box.dataset.area);
  if (!a) return;
  if (b.dataset.act === 'edit') { location.hash = `edit=${a.id}`; return; }
  let r;
  if (b.dataset.act === 'live') {
    if (!a.live && !confirm(t('lighting.confirm.live', { name: a.name }))) return;
    r = await api('POST', `/api/v1/lighting/areas/${encodeURIComponent(a.id)}/live`, a.live ? { live: false } : { live: true, confirm: true });
  } else if (b.dataset.act === 'resume') {
    r = await api('POST', `/api/v1/lighting/areas/${encodeURIComponent(a.id)}/resume`, {});
  } else if (b.dataset.act === 'delete') {
    if (!confirm(t('lighting.confirm.delete', { name: a.name }))) return;
    r = await api('DELETE', `/api/v1/lighting/areas/${encodeURIComponent(a.id)}`);
  }
  if (!r) return;
  if (!r.ok) { say(explain(r.data)); return; }
  say(t(`lighting.done.${b.dataset.act}`));
  await load();
}

// --- editor ------------------------------------------------------------------------

// opts.scene: also offer a Hue scene for this look. A stored scene that is no longer offered stays selectable as "gone" so a save does not drop it silently.
function lookEditor(host, look, opts = {}) {
  const mode = look.colour ? 'colour' : look.ctK ? 'ct' : 'level';
  const level = el('input', { type: 'number', min: 0, max: 100, step: 1, value: look.level });
  const kind = el('select', {}, ['ct', 'colour', 'level'].map((k) => el('option', { value: k, selected: k === mode }, t(`lighting.lk.${k}`))));
  const ct = el('input', { type: 'number', min: 1500, max: 7000, step: 100, value: look.ctK || 2700 });
  const col = el('input', { type: 'color', value: hsToHex(look.colour) });
  const ctF = field(t('lighting.look.ctK'), ct);
  const colF = field(t('lighting.look.colour'), col);
  const sync = () => { ctF.hidden = kind.value !== 'ct'; colF.hidden = kind.value !== 'colour'; };
  kind.addEventListener('change', sync);
  sync();
  const have = look.sceneEntityId;
  const scenes = data.candidates.scenes || [];
  const scene = opts.scene && (scenes.length || have) ? el('select', {}, el('option', { value: '' }, t('lighting.ev.scene.none')),
    ...scenes.map((x) => el('option', { value: x.id, selected: x.id === have }, nm(x))),
    have && !scenes.some((x) => x.id === have) ? el('option', { value: have, selected: true }, t('lighting.ev.scene.gone')) : null) : null;
  host.replaceChildren(el('div', { class: 'fgrid' }, field(t('lighting.look.level'), level), field(t('lighting.look.kind'), kind), ctF, colF, scene ? field(t('lighting.ev.scene'), scene, 'span-all', t('lighting.ev.scene.hint')) : null));
  readers.set(host, () => ({
    level: Number(level.value), transitionS: look.transitionS || 0,
    colour: kind.value === 'colour' ? hexToHs(col.value) : null,
    ctK: kind.value === 'ct' ? Number(ct.value) : null,
    ...(scene && scene.value ? { sceneEntityId: scene.value } : {}),
  }));
}

const nm = (x) => (x.room ? `${x.room} / ${x.name}` : x.name) + (x.group ? ` (${t('lighting.group')})` : '');

function paintEvents() {
  const box = $('#l-events');
  if (!editing.events.length) { box.replaceChildren(el('p', { class: 'empty' }, t('lighting.ev.empty'))); return; }
  box.replaceChildren(...editing.events.map((e, i) => {
    const name = el('input', { type: 'text', maxlength: 80, value: e.name, 'data-path': `events.${i}.name` });
    const from = el('input', { type: 'text', maxlength: 10, value: toDisp(e.from), placeholder: t('lighting.ev.placeholder'), 'data-path': `events.${i}.from` });
    const to = el('input', { type: 'text', maxlength: 10, value: toDisp(e.to), placeholder: t('lighting.ev.placeholder'), 'data-path': `events.${i}.to` });
    const on = el('input', { type: 'checkbox', checked: e.enabled });
    const host = el('div', { 'data-path': `events.${i}.look` });
    lookEditor(host, e.look, { scene: true });
    e.read = () => ({ ...(e.id ? { id: e.id } : {}), name: name.value, from: fromDisp(from.value), to: fromDisp(to.value), enabled: on.checked, look: readers.get(host)() });
    const rm = el('button', { type: 'button', class: 'danger' }, t('lighting.ev.remove'));
    rm.addEventListener('click', () => { editing.events = editing.events.filter((_, j) => j !== i); paintEvents(); touched(); });
    const open = e.isNew === true; // a new event shows its light, a stored one keeps it folded
    delete e.isNew;
    return el('div', { class: 'ev-row' }, el('div', { class: 'fgrid' }, field(t('lighting.ev.name'), name), field(t('lighting.ev.from'), from), field(t('lighting.ev.to'), to), field(t('lighting.ev.enabled'), on), el('div', { class: 'actions plain' }, rm)),
      el('details', { class: 'ac-adv', open }, el('summary', {}, t('lighting.ev.look')), host));
  }));
}

function addEvent(name, from, to, look) {
  editing.events.push({ name, from, to, enabled: true, isNew: true, look: { transitionS: 0, ...look } });
  paintEvents();
  touched();
}

// pickers read their rows from the latest GET; one data source per field
const pickRows = (name) => toPick(name === 'triggerIds' ? data.triggers : data.candidates[{ lamps: 'lamps', motionIds: 'motion', luxEntityId: 'lux' }[name]], t('rules.ui.groups'));

function ensurePickers() {
  if (pk) return;
  pk = {};
  for (const host of document.querySelectorAll('#l-edit [data-pick]')) {
    const name = host.dataset.pick.split('.').pop(); // 'dark.luxEntityId' -> luxEntityId
    pk[name] = pickField($('.pk-host', host), { ...pickRows(name), caps: host.dataset.caps.split(','), min: Number(host.dataset.min), max: Number(host.dataset.max), title: $('.lbl', host).textContent, addLabel: t('quick.pick.add'), missingLabel: t('quick.pick.missing'), onChange: () => { if (name === 'lamps') paintUses(); touched(); } });
  }
}

// one use select per picked lamp; the chosen values live in editing.uses so a rebuild keeps them
function paintUses() {
  const ids = pk.lamps.get();
  const box = $('#l-uses');
  if (!ids.length) { box.replaceChildren(el('p', { class: 'empty' }, t('lighting.uses.none'))); return; }
  box.replaceChildren(...ids.map((id) => {
    const x = data.candidates.lamps.find((r) => r.id === id);
    const s = el('select', { 'data-use': id }, ['auto', 'colour', 'ct', 'level'].map((k) => el('option', { value: k, selected: k === (editing.uses.get(id) || 'auto') }, t(`lighting.use.${k}`))));
    s.addEventListener('change', () => editing.uses.set(id, s.value));
    return field(x ? nm(x) : id, s);
  }));
}

// lux fields only matter for darkness by lux, the motion / curfew blocks only when ticked; hidden values are still collected
function syncDark() {
  const sel = $('#l-edit [data-f="dark.mode"]');
  for (const n of document.querySelectorAll('#l-edit [data-dark]')) n.hidden = n.dataset.dark !== sel.value;
}
function syncWhen() {
  for (const n of document.querySelectorAll('#l-edit [data-when]')) n.hidden = !$(`#l-edit [data-f="${n.dataset.when}"]`).checked;
}

function refresh() {
  if (!editing) return;
  syncDark();
  syncWhen();
  const area = collect();
  const ok = previewKey === JSON.stringify(area);
  if (!ok) for (const id of ['l-warn', 'l-timeline', 'l-outcome']) $(`#${id}`).replaceChildren(); // a preview of other inputs must not stay on screen
  // a trigger counts as a source of the motion light, like a sensor; a step with an issue is never "done"
  const done = stepsDone({ ...area, motionIds: [...area.motionIds, ...area.triggerIds] }, ok);
  const bad = new Set(issues(area).map((x) => stepOfPath(x.path)));
  STEPS.forEach((s, i) => { if (bad.has(s)) done[i] = false; });
  document.querySelectorAll('#l-edit .q-steps button').forEach((b, i) => {
    b.dataset.base = b.dataset.base || b.textContent;
    const state = errSteps.has(b.dataset.go) ? 'error' : done[i] ? 'done' : '';
    b.classList.toggle('cur', b.dataset.go === step); // the CSS hook; aria-current is the accessible one
    if (b.dataset.go === step) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current');
    if (state) b.dataset.state = state; else delete b.dataset.state;
    if (state) b.setAttribute('aria-label', `${b.dataset.base} (${t(`quick.step.${state}`)})`); else b.removeAttribute('aria-label');
  });
}

// the user edited something: old API errors no longer apply
function touched() {
  errSteps = new Set();
  clearFields($('#l-edit'));
  refresh();
}

// wizard: one step on screen; the strip, Back and Next follow
function showStep(name) {
  step = STEPS.includes(name) ? name : STEPS[0];
  for (const n of document.querySelectorAll('#l-edit [data-step]')) n.hidden = n.dataset.step !== step;
  const i = STEPS.indexOf(step);
  $('#l-back').disabled = i === 0;
  $('#l-next').hidden = i === STEPS.length - 1;
  refresh();
}

// path: the control that holds the problem (server `field` or a browser issue); text: the server's English message as a fallback
function markError(path, msg) {
  clearFields($('#l-edit'));
  const lamps = path === 'lamps';
  const hit = lamps ? lampError(msg) : null;
  const key = lamps ? hit && hit.key : path && errKey(path);
  const text = key ? t(key, hit ? hit.params : undefined) : msg;
  if (lamps) say(text); // the status line would otherwise carry the server's English text
  const s = path ? stepOfPath(path) : stepOfError(msg);
  errSteps = new Set([s]);
  showStep(s);
  if (path) markField($('#l-edit'), path, text, { reveal: (st) => { if (st) showStep(st.dataset.step); } });
}

// browser-side check before any request; true = stopped on the first issue
function blocked() {
  const [first] = issues(collect());
  if (!first) return false;
  const text = first.key ? t(first.key) : '';
  say(text);
  markError(first.path, text);
  return true;
}
function showView(editor) {
  $('#l-areas').hidden = editor;
  $('#l-log').hidden = editor;
  $('#l-edit').hidden = !editor;
}

function closeEditor() {
  editing = null;
  showView(false);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
}

function openEditor(area) {
  ensurePickers();
  const base = structuredClone(area || data.defaults);
  editing = { id: area ? area.id : null, base, uses: new Map((base.lamps || []).map((l) => [l.entityId, l.use || 'auto'])), events: structuredClone(base.events || []) };
  const form = $('#l-edit');
  for (const n of form.querySelectorAll('[data-f]')) {
    const v = getPath(base, n.dataset.f);
    if (n.type === 'checkbox') n.checked = Boolean(v);
    else n.value = v === null || v === undefined ? '' : String(v);
  }
  pk.lamps.set((base.lamps || []).map((l) => l.entityId), true);
  pk.motionIds.set(base.motionIds || [], true);
  pk.triggerIds.set(base.triggerIds || [], true);
  pk.luxEntityId.set(base.dark && base.dark.luxEntityId ? [base.dark.luxEntityId] : [], true);
  paintUses();
  lookEditor($('[data-look="baseline"]'), base.baseline, { scene: true });
  lookEditor($('[data-look="motion.look"]'), base.motion.look, { scene: true });
  paintEvents();
  $('#l-date').value = '';
  previewKey = '';
  errSteps = new Set();
  clearFields(form);
  showView(true);
  showStep(STEPS[0]);
  const h = $('h2', form);
  h.textContent = t(area ? 'lighting.edit.heading' : 'lighting.edit.new');
  h.focus();
}

function collect() {
  const a = structuredClone(editing.base);
  delete a.live; // never part of a save: only the confirmed POST .../live changes it
  if (editing.id) a.id = editing.id; else delete a.id;
  const form = $('#l-edit');
  for (const n of form.querySelectorAll('[data-f]')) {
    const p = n.dataset.f;
    if (n.type === 'checkbox') setPath(a, p, n.checked);
    else if (n.type === 'number') setPath(a, p, n.value === '' ? undefined : Number(n.value));
    else setPath(a, p, n.value);
  }
  a.lamps = pk.lamps.get().map((id) => ({ entityId: id, use: editing.uses.get(id) || 'auto' }));
  a.motionIds = pk.motionIds.get();
  a.triggerIds = pk.triggerIds.get();
  setPath(a, 'dark.luxEntityId', pk.luxEntityId.get()[0] || null);
  a.baseline = readers.get($('[data-look="baseline"]'))();
  a.motion.look = readers.get($('[data-look="motion.look"]'))();
  a.events = editing.events.map((e) => e.read());
  return a;
}

async function preview() {
  if (blocked()) return;
  showStep('review');
  const d = $('#l-date').value;
  const area = collect();
  const r = await api('POST', '/api/v1/lighting/preview', { area, ...(d ? { date: d } : {}) });
  if (!r.ok) { previewKey = ''; say(explain(r.data)); markError(r.data.field, r.data.error); return; }
  previewKey = JSON.stringify(area);
  errSteps = new Set();
  say();
  const p = r.data;
  const tz = data.timeZone;
  $('#l-warn').replaceChildren(...p.warnings.map((w) => el('p', { class: 'hint' }, warnText(w))));
  $('#l-timeline').replaceChildren(
    el('h4', {}, t('lighting.preview.timeline')),
    el('p', {}, p.timeline.text),
    p.timeline.viaSun ? el('p', { class: 'hint' }, t('lighting.preview.viaSun')) : null,
    el('ol', {}, p.timeline.segments.filter((s) => s.kind !== 'off').map((s) => el('li', {}, `${fmtTime(s.fromMs, tz)} - ${fmtTime(s.toMs, tz)}: ${s.text} (${s.what})`))));
  $('#l-outcome').replaceChildren(
    el('h4', {}, t('lighting.preview.outcome')),
    el('table', {},
      el('thead', {}, el('tr', {}, ['situation', 'time', 'result', 'reason'].map((k) => el('th', {}, t(`lighting.col.${k}`))))),
      el('tbody', {}, p.outcomes.map((o) => el('tr', {}, el('td', {}, t(`lighting.sit.${o.id}`)), el('td', {}, fmtDateTime(o.at, tz)), el('td', {}, `${t(`lighting.tl.${o.kind}`)}: ${o.what}`), el('td', {}, o.reason))))),
    el('h4', {}, t('lighting.preview.lamps')),
    el('ul', {}, p.lamps.map((l) => el('li', {}, l.name, ' ', chip(`lighting.kind.${l.kind}`), ': ', l.text))));
  refresh();
}

async function save() {
  if (blocked()) return;
  const a = collect();
  const r = editing.id
    ? await api('PUT', `/api/v1/lighting/areas/${encodeURIComponent(editing.id)}`, a)
    : await api('POST', '/api/v1/lighting/areas', a);
  if (!r.ok) { say(explain(r.data)); markError(r.data.field, r.data.error); return; }
  closeEditor();
  say(t(r.data.live ? 'lighting.savedActive' : 'lighting.saved'));
  await load();
}

$('#l-list').addEventListener('click', onAct);
$('#l-add').addEventListener('click', () => { location.hash = 'new'; });
$('#l-preview').addEventListener('click', preview);
$('#l-save').addEventListener('click', save);
$('#l-cancel').addEventListener('click', closeEditor);
$('#l-edit').addEventListener('input', touched);
$('#l-edit').addEventListener('change', touched);
$('#l-edit').addEventListener('click', (ev) => {
  const g = ev.target.closest('[data-go]');
  if (!g) return;
  showStep(g.dataset.go);
});
$('#l-back').addEventListener('click', () => showStep(STEPS[STEPS.indexOf(step) - 1]));
$('#l-next').addEventListener('click', () => showStep(STEPS[STEPS.indexOf(step) + 1]));
$('#l-ev-halloween').addEventListener('click', () => addEvent(t('lighting.ev.halloween'), '10-25', '11-02', { level: 60, colour: { hue: 28, sat: 100 }, ctK: null }));
$('#l-ev-christmas').addEventListener('click', () => addEvent(t('lighting.ev.christmas'), '12-01', '01-06', { level: 60, colour: null, ctK: 2200 }));
$('#l-ev-custom').addEventListener('click', () => addEvent('', '01-01', '01-01', { level: 60, colour: null, ctK: 2700 }));

await load();
// #new opens the editor for a new area, #edit=<id> the one with that id (the id is only compared, never used as a selector)
function fromHash() {
  const h = location.hash.replace(/^#/, '');
  if (h === 'new') openEditor(null);
  else if (/^edit=[\w.-]{1,64}$/.test(h)) { const a = data.areas.find((x) => x.id === h.slice(5)); if (a) openEditor(a); else closeEditor(); }
  else closeEditor();
}
fromHash();
window.addEventListener('hashchange', fromHash);
setInterval(() => { if (!document.hidden) load(); }, 20000);
