// /quick: the list of quick automations (landing), a chooser ("what is it for?") and a stepped wizard per kind. Everything is saved
// switched off; switching on is a separate click and uses the normal rules route. The hash only selects a view (quick-model.mjs
// parseRoute, regex only); it never becomes a selector. textContent only; texts from the catalogue.
// API: GET /api/v1/quick, POST /api/v1/quick/preview, POST /api/v1/quick, PUT /api/v1/quick/:id,
//      POST /api/v1/rules/:id/enabled, DELETE /api/v1/rules/:id, POST /api/v1/webpush/templates/appliance.finished.
import { loadLang, explain, el, api, say, icon, emptyState, markField, clearFields } from './ui.mjs';
import { FIELDS, toParams, toForm, parseRoute, routeHash, stepsDone, stepOf, hasDim, PURPOSES, STEPS } from './quick-model.mjs';
import { pickField } from './device-picker.mjs';

const $ = (s, r = document) => r.querySelector(s);
const { t, fmtAgo } = await loadLang();
const KINDS = ['stairs', 'button', 'brightness'];
const cardOf = (kind) => [...document.querySelectorAll('section[data-kind]')].find((c) => c.dataset.kind === kind);
const fieldEls = (c, name) => [...c.querySelectorAll('[data-f]')].filter((e) => e.dataset.f === name);
const SRC = { sensorIds: 'sensors', buttonIds: 'buttons', buttonId: 'buttons', sensorId: 'lux', lampIds: 'lamps' };

let data = { items: [], candidates: { sensors: [], buttons: [], lux: [], lamps: [] }, appliances: [], lighting: [] };
let editing = null; // { id, kind }
const pk = {}; // kind -> field name -> pickField handle
const defaults = {}; // kind -> flat form as rendered by the server
const previewKey = {}; // kind -> JSON of the params that passed the preview
const errSteps = {}; // kind -> Set of step names with an API error

// ---- form <-> picker state ----------------------------------------------------------------------------------------------
const pickData = (name) => {
  const rows = data.candidates[SRC[name]] || [];
  return {
    entities: rows.filter((r) => !r.group).map((r) => ({ id: r.id, name: r.name, room: r.room, capability: r.capability, connector: r.connector, text: r.text, state: { available: r.available } })),
    extra: rows.filter((r) => r.group).map((g) => ({ id: g.id, label: g.name, room: t('rules.ui.groups'), capability: g.capability, text: '' })),
  };
};

function read(kind) {
  const c = cardOf(kind);
  const f = {};
  for (const [name, ty] of Object.entries(FIELDS[kind])) {
    const p = (pk[kind] || {})[name];
    if (p) { const ids = p.get(); f[name] = ty === 'l' ? ids : ids[0] || ''; continue; }
    const els = fieldEls(c, name);
    if (!els.length) continue;
    if (ty === 'b') f[name] = els[0].checked;
    else if (ty === 'n') f[name] = els[0].value === '' ? undefined : Number(els[0].value);
    else f[name] = els[0].value;
  }
  return f;
}

function fill(kind, f) {
  const c = cardOf(kind);
  for (const [name, ty] of Object.entries(FIELDS[kind])) {
    const p = (pk[kind] || {})[name];
    if (p) { p.set(ty === 'l' ? f[name] || [] : f[name] ? [f[name]] : [], true); continue; }
    const els = fieldEls(c, name);
    if (!els.length || f[name] === undefined || f[name] === null) continue;
    if (ty === 'b') els[0].checked = Boolean(f[name]);
    else els[0].value = String(f[name]);
  }
}

// luxEntityId / luxBelow only matter for darkness by lux, the sun degrees only for darkness by sun
function syncDark(c) {
  const sel = fieldEls(c, 'darkMode')[0];
  if (sel) for (const n of c.querySelectorAll('[data-dark]')) n.hidden = n.dataset.dark !== sel.value;
}

// ---- review step state: stale preview, step strip, error marks ----------------------------------------------------------
function refresh(kind) {
  const c = cardOf(kind);
  const f = read(kind);
  syncDark(c);
  const lamps = data.candidates.lamps;
  for (const n of c.querySelectorAll('[data-needs]')) n.hidden = n.dataset.needs === 'dim' && !hasDim(f.lampIds, lamps);
  const nl = $('[data-nolong]', c);
  if (nl) { const b = data.candidates.buttons.find((x) => x.id === f.buttonId); nl.hidden = !(b && b.longPress === false && f.mode === 'shortLong'); }
  const ok = previewKey[kind] === JSON.stringify(toParams(kind, f));
  if (!ok) $('[data-preview]', c).replaceChildren(); // a preview of other inputs must not stay on screen
  for (const b of c.querySelectorAll('[data-act="create"], [data-act="save"]')) b.disabled = !ok;
  $('[data-preview-needed]', c).hidden = ok;
  const done = stepsDone(kind, f, ok);
  const bad = errSteps[kind] || new Set();
  c.querySelectorAll('.q-steps button').forEach((b, i) => {
    b.dataset.base = b.dataset.base || b.textContent;
    const state = bad.has(b.dataset.go) ? 'error' : done[i] ? 'done' : '';
    if (state) b.dataset.state = state; else delete b.dataset.state;
    if (state) b.setAttribute('aria-label', `${b.dataset.base} (${t(`quick.step.${state}`)})`); else b.removeAttribute('aria-label');
  });
}

// user edited something: old API errors no longer apply
function touched(kind) {
  errSteps[kind] = new Set();
  clearFields(cardOf(kind));
  refresh(kind);
}

function markErrors(kind, errors) {
  const c = cardOf(kind);
  errSteps[kind] = new Set(errors.map((e) => stepOf(e.path)));
  const NAME = { dark: 'darkMode', window: 'useWindow' };
  clearFields(c);
  const done = new Set();
  for (const e of errors) {
    if (e.path === 'dark.luxEntityId' && markField(c, 'luxEntityId', t('quick.err.luxSensor'))) { done.add('luxEntityId'); continue; } // no sensor picked: say so at the field
    const head = String(e.path || '').split(/[.[]/)[0];
    const key = NAME[head] || head;
    if (done.has(key)) continue; // one text per field
    if (markField(c, key, errText(e))) done.add(key);
  }
  refresh(kind);
  const first = STEPS.find((s) => errSteps[kind].has(s));
  const target = first && [...c.querySelectorAll('[data-step]')].find((x) => x.dataset.step === first);
  if (target) target.scrollIntoView({ block: 'start' });
}

function ensurePickers(kind) {
  if (pk[kind]) return;
  const c = cardOf(kind);
  pk[kind] = {};
  for (const host of c.querySelectorAll('[data-pick]')) {
    const name = host.dataset.pick;
    const d = pickData(name);
    const title = $('.lbl', host).textContent;
    pk[kind][name] = pickField($('.pk-host', host), { ...d, caps: host.dataset.caps.split(','), min: Number(host.dataset.min), max: Number(host.dataset.max), title, addLabel: t('quick.pick.add'), missingLabel: t('quick.pick.missing'), onChange: () => touched(kind) });
  }
  defaults[kind] = read(kind);
  c.addEventListener('input', () => touched(kind));
  c.addEventListener('change', () => touched(kind));
}

// ---- preview, create, save -----------------------------------------------------------------------------------------------
// the API sends English messages; the page shows a localized text by kind of problem (the field itself carries it via markField)
function errText(e) {
  const m = String(e.message || '');
  let r = /^needs (\d+) to (\d+) entries$/.exec(m);
  if (r) return t('quick.err.count', { min: r[1], max: r[2] });
  r = /^must be (?:a whole number|a number) from (-?\d+) to (-?\d+)$/.exec(m);
  if (r) return t('quick.err.range', { min: r[1], max: r[2] });
  if (m === 'required') return t('quick.err.required');
  if (/^unknown /.test(m)) return t('quick.err.unknown');
  return t('quick.err.invalid');
}
const errList = (d) => (Array.isArray(d.errors) && d.errors.length ? el('ul', {}, d.errors.slice(0, 8).map((e) => el('li', {}, errText(e)))) : null);
const fail = (d) => say(explain(d), errList(d));

const warnText = (w) => {
  const key = `quick.warn.${w.code}`;
  const s = t(key, w.params);
  return s === key ? w.code : s;
};

function renderPreview(kind, d) {
  const box = $('[data-preview]', cardOf(kind));
  const bad = d.sims.some((s) => !s.ok);
  const rules = d.rules.map((r) => el('div', { class: 'stack' },
    el('h4', {}, r.name),
    el('p', {}, el('strong', {}, t('quick.preview.trigger')), ': ', (r.describe.triggers || []).map(String).join('; ')),
    (r.describe.branches || []).map((b) => el('p', {}, [b.when, ...(b.actions || [])].filter(Boolean).map(String).join(' / ')))));
  const rows = d.sims.map((s) => el('tr', {},
    el('td', {}, s.name),
    el('td', {}, t(s.expect.fired ? 'quick.sim.fired' : 'quick.sim.idle')),
    el('td', { class: s.ok ? '' : 'err' }, t(s.ok ? 'quick.sim.ok' : 'quick.sim.bad'))));
  box.replaceChildren(...[
    el('h3', {}, t('quick.preview.heading')),
    el('p', { class: 'hint' }, t('quick.preview.hint')),
    ...rules,
    d.warnings.length ? el('ul', {}, d.warnings.map((w) => el('li', {}, warnText(w)))) : null,
    el('h4', {}, t('quick.preview.sims')),
    el('div', { class: 'tablewrap' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, t('quick.sim.case')), el('th', {}, t('quick.sim.expected')), el('th', {}, t('quick.sim.result')))),
      el('tbody', {}, rows))),
    el('p', { class: bad ? 'err' : 'hint' }, t(bad ? 'quick.preview.mismatch' : 'quick.preview.allOk'))].filter(Boolean)); // a null child would print the text "null"
  return !bad;
}

async function act(kind, what) {
  const params = toParams(kind, read(kind));
  const key = JSON.stringify(params);
  const body = { kind, params };
  if (what !== 'preview' && previewKey[kind] !== key) { refresh(kind); return; } // the buttons are disabled then; belt and braces
  const r = what === 'preview' ? await api('POST', '/api/v1/quick/preview', body)
    : what === 'save' ? await api('PUT', `/api/v1/quick/${encodeURIComponent(editing.id)}`, body)
      : await api('POST', '/api/v1/quick', body);
  if (!r.ok) {
    previewKey[kind] = '';
    fail(r.data);
    if (Array.isArray(r.data.errors)) markErrors(kind, r.data.errors); else refresh(kind);
    return;
  }
  if (what === 'preview') {
    const ok = renderPreview(kind, r.data);
    previewKey[kind] = ok ? key : '';
    errSteps[kind] = new Set();
    say();
    refresh(kind);
    return;
  }
  const id = what === 'save' ? editing.id : r.data.id;
  previewKey[kind] = '';
  await load();
  go('list');
  say(t(what === 'save' ? 'quick.saved' : 'quick.created'));
  highlight(id);
}

// ---- switching on/off (list only; creating and saving never switch anything on) -------------------------------------------
const enable = (ruleId, on) => api('POST', `/api/v1/rules/${encodeURIComponent(ruleId)}/enabled`, { enabled: on });

async function toggleItem(it, on) {
  for (const p of it.parts) {
    if (p.enabled === on) continue;
    const r = await enable(p.ruleId, on);
    if (!r.ok) { fail(r.data); await load(); return; }
  }
  say(t(on ? 'quick.enabled' : 'quick.disabled', { name: it.name }));
  await load();
  focusRow(it.id, 'toggle');
}

async function togglePart(it, p) {
  const r = await enable(p.ruleId, !p.enabled);
  if (!r.ok) { fail(r.data); return; }
  say(t(!p.enabled ? 'quick.enabled' : 'quick.disabled', { name: p.name }));
  await load();
}

async function remove(it) {
  const msg = it.kind === 'stairs' ? `${t('quick.deleteConfirm', { name: it.name })} ${t('quick.warn.deleteRunning')}` : t('quick.deleteConfirm', { name: it.name });
  if (!confirm(msg)) return;
  for (const p of it.parts) {
    const r = await api('DELETE', `/api/v1/rules/${encodeURIComponent(p.ruleId)}`);
    if (!r.ok) { fail(r.data); await load(); return; }
  }
  say(t('quick.deleted', { name: it.name }));
  await load();
}

// appliance finished-alert: create the (disabled) rule, or switch it on, with the existing routes
async function applAct(b) {
  const create = b.dataset.act === 'appl-create';
  const r = create ? await api('POST', '/api/v1/webpush/templates/appliance.finished', { entityId: b.dataset.entity }) : await enable(b.dataset.rule, true);
  if (!r.ok) { fail(r.data); return; }
  b.disabled = true;
  say(t(create ? 'quick.appl.created' : 'quick.appl.enabled'));
  await load();
}

// ---- the list ------------------------------------------------------------------------------------------------------------
const btn = (label, fn, cls = '', act = '') => { const b = el('button', { type: 'button', class: cls || false, 'data-act': act || false }, label); b.addEventListener('click', fn); return b; };
const devs = (list) => (list.length > 3 ? `${list.slice(0, 3).join(', ')} +${list.length - 3}` : list.join(', '));
const when = (ms) => (ms ? fmtAgo(ms, Date.now()) : t('quick.never'));
const chip = (cls, text) => el('span', { class: `q-state ${cls}` }, text);

function row(ic, id, main, sub, dev, state, last, actions) {
  return el('tr', { 'data-id': id },
    el('td', { class: 'q-ic' }, icon(ic, 20)),
    el('td', {}, el('strong', {}, main), sub),
    el('td', {}, dev), el('td', {}, state), el('td', {}, last), el('td', {}, el('div', { class: 'actions plain' }, actions)));
}

function itemRow(it) {
  const on = it.parts.filter((p) => p.enabled).length;
  const detached = it.parts.some((p) => p.detached);
  const st = on === it.parts.length ? 'on' : on > 0 ? 'partial' : it.lastFired ? 'off' : 'notActivated';
  const acts = [];
  if (it.params && !detached) acts.push(btn(t('quick.edit'), () => go('edit', { id: it.id }), '', 'edit'));
  acts.push(btn(on === it.parts.length ? t('quick.disable') : it.parts.length > 1 ? t('quick.enableAll') : t('quick.enable'), () => toggleItem(it, on !== it.parts.length), '', 'toggle'));
  if (it.parts.length > 1) {
    acts.push(el('details', { class: 'ac-adv q-parts' }, el('summary', {}, t('quick.parts', { n: it.parts.length })),
      el('ul', {}, it.parts.map((p) => el('li', {}, `${p.name}: ${t(p.enabled ? 'quick.status.on' : 'quick.status.off')} `, btn(t(p.enabled ? 'quick.disable' : 'quick.enable'), () => togglePart(it, p)))))));
  }
  acts.push(btn(t('quick.delete'), () => remove(it), 'danger'), el('a', { href: `/rules#rule=${encodeURIComponent(it.parts[0].ruleId)}` }, t('quick.openRules')));
  return row(PURPOSES.find((p) => p.key === it.kind)?.icon || 'light', it.id, it.name,
    [el('span', { class: 'hint q-sum' }, [t(`quick.kind.${it.kind || 'stairs'}`), it.summary].filter(Boolean).join(': ')), detached ? el('span', { class: 'hint' }, t('quick.status.detached')) : null],
    devs(it.devices || []), chip(st, t(`quick.status.${st}`)), when(it.lastFired), acts);
}

function applRow(a) {
  const st = a.rule.exists ? (a.rule.enabled ? 'on' : 'off') : 'none';
  const acts = [];
  if (!a.rule.exists) acts.push(btn(t('quick.appl.create'), (ev) => applAct(ev.currentTarget), '', 'appl-create')); // data-entity below
  else if (!a.rule.enabled) acts.push(btn(t('quick.appl.enable'), (ev) => applAct(ev.currentTarget), '', 'appl-enable'));
  for (const b of acts) { b.dataset.entity = a.entityId; b.dataset.rule = a.rule.ruleId || ''; }
  acts.push(el('a', { href: `/appliances?id=${encodeURIComponent(a.id)}` }, t('quick.appl.setup')));
  if (a.rule.exists) acts.push(el('a', { href: `/rules#rule=${encodeURIComponent(a.rule.ruleId)}` }, t('quick.openRules')));
  return row('washer', `appl-${a.id}`, a.name, el('span', { class: 'hint q-sum' }, [t('quick.kind.appliance'), a.statusText].filter(Boolean).join(': ')), '', chip(st === 'on' ? 'on' : 'off', t(`quick.appl.state.${st}`)), a.rule.lastFired ? when(a.rule.lastFired) : '', acts);
}

function lightRow(a) {
  return row('moon', `light-${a.id}`, a.name, [el('span', { class: 'hint q-sum' }, t('quick.kind.lighting')), a.now ? el('span', { class: 'hint' }, t('quick.lighting.now', { text: a.now })) : null],
    devs(a.devices), chip(a.live ? 'on' : 'off', t(a.live ? 'lighting.chip.live' : 'lighting.chip.dry')), '', [el('a', { href: `/lighting#edit=${encodeURIComponent(a.id)}` }, t('quick.lighting.open'))]);
}

function paintList() {
  const items = data.items.slice().sort((a, b) => String(a.kind).localeCompare(String(b.kind)) || a.name.localeCompare(b.name));
  const rows = [...items.map(itemRow), ...data.appliances.map(applRow), ...data.lighting.map(lightRow)];
  $('#q-items').replaceChildren(rows.length
    ? el('div', { class: 'tablewrap' }, el('table', { class: 'q-table' },
      el('caption', { class: 'sr-only' }, t('quick.list.heading')),
      el('thead', {}, el('tr', {}, el('th', {}, ''), ...['name', 'devices', 'state', 'last', 'actions'].map((k) => el('th', {}, t(`quick.th.${k}`))))),
      el('tbody', {}, rows)))
    : emptyState(t('quick.list.empty'), { label: t('quick.new'), onClick: () => go('new') }));
}

const rowOf = (id) => [...document.querySelectorAll('#q-items tr[data-id]')].find((r) => r.dataset.id === id);
function highlight(id) {
  const r = rowOf(id);
  if (!r) return;
  r.classList.add('q-new');
  r.tabIndex = -1;
  r.scrollIntoView({ block: 'center' });
  r.focus();
}
function focusRow(id, act) {
  const r = rowOf(id);
  const b = r && [...r.querySelectorAll('button[data-act]')].find((x) => x.dataset.act === act);
  if (b) b.focus();
}

async function load() {
  const r = await api('GET', '/api/v1/quick');
  if (!r.ok) { fail(r.data); return; }
  data = r.data;
  for (const kind of Object.keys(pk)) for (const [name, p] of Object.entries(pk[kind])) p.setData(pickData(name));
  paintList();
}

// ---- views ---------------------------------------------------------------------------------------------------------------
function go(view, o) {
  const h = routeHash(view, o);
  history.pushState(null, '', `${location.pathname}${location.search}${h}`);
  route();
}

function openWizard(kind, it) {
  const c = cardOf(kind);
  c.hidden = false;
  if (kind !== 'appliances' && $('[data-form]', c)) {
    ensurePickers(kind);
    fill(kind, defaults[kind]);
    if (it) fill(kind, toForm(it.params));
    editing = it ? { id: it.id, kind } : null;
    for (const b of c.querySelectorAll('[data-act="create"]')) b.hidden = Boolean(it);
    for (const b of c.querySelectorAll('[data-act="save"]')) b.hidden = !it;
    $('[data-edit-hint]', c).hidden = !it;
    previewKey[kind] = '';
    errSteps[kind] = new Set();
    for (const n of c.querySelectorAll('.q-bad')) n.classList.remove('q-bad');
    refresh(kind);
  }
  const h = $('h2', c);
  h.tabIndex = -1;
  h.focus();
}

function route() {
  const r = parseRoute(location.hash);
  for (const c of document.querySelectorAll('section[data-kind]')) c.hidden = true;
  editing = null;
  const list = $('#q-list');
  list.hidden = false;
  $('#q-new').hidden = r.view !== 'new';
  $('#q-items').hidden = r.view === 'new';
  $('#q-add').hidden = r.view === 'new';
  say();
  if (r.view === 'wizard') { list.hidden = true; openWizard(r.kind, null); return; }
  if (r.view === 'edit') {
    const it = data.items.find((x) => x.id === r.id);
    if (it && it.kind && it.params && !it.parts.some((p) => p.detached)) { list.hidden = true; openWizard(it.kind, it); say(t('quick.editing', { name: it.name })); return; }
    history.replaceState(null, '', location.pathname + location.search);
    $('#q-new').hidden = true; $('#q-items').hidden = false; $('#q-add').hidden = false;
    say(t('quick.edit.gone'));
    return;
  }
  if (r.view === 'new') { const h = $('h3', $('#q-new')); h.tabIndex = -1; h.focus(); }
}

// ---- wiring ---------------------------------------------------------------------------------------------------------------
for (const b of document.querySelectorAll('#q-new [data-purpose]')) {
  const p = PURPOSES.find((x) => x.key === b.dataset.purpose);
  if (p) $('.q-ic', b).replaceChildren(icon(p.icon, 24));
}
$('#q-add').addEventListener('click', () => go('new'));
$('#q-new').addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-purpose]');
  if (b) { const p = PURPOSES.find((x) => x.key === b.dataset.purpose); if (p && p.kind) go('wizard', { kind: p.kind }); return; }
  if (ev.target.closest('[data-act="new-cancel"]')) go('list');
});
for (const c of document.querySelectorAll('section[data-kind]')) c.addEventListener('click', (ev) => {
  const kind = c.dataset.kind;
  const g = ev.target.closest('[data-go]');
  if (g) {
    if (g.dataset.go === 'purpose') { go('new'); return; }
    const s = [...c.querySelectorAll('[data-step]')].find((x) => x.dataset.step === g.dataset.go);
    if (s) s.scrollIntoView({ block: 'start' });
    return;
  }
  const b = ev.target.closest('[data-act]');
  if (!b) return;
  const a = b.dataset.act;
  if (a === 'purpose-change') go('new');
  else if (a === 'cancel') { go('list'); }
  else if (a === 'appl-create' || a === 'appl-enable') applAct(b);
  else if (KINDS.includes(kind) && (a === 'preview' || a === 'create' || a === 'save')) act(kind, a);
});
window.addEventListener('hashchange', route);

await load();
route();
