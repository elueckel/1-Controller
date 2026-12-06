// /sunvent and /ventilation (one module, two pages: the page shows which half runs by its #sv-areas or #sv-vents). One folding card per area (stage chip, reason, values now, form, test, rules that use it), a header card and the
// starter-rule dialog. textContent/createElement only; texts from the catalogue.
// API: POST .../sunvent/simulate (day simulator card, sunvent-sim.mjs; a calculation only), GET/PUT /api/v1/climate/sunvent, GET .../sunvent/log (decision log, loaded when the fold opens), POST .../sunvent/test (display only), POST .../sunvent/areas/<id>/rules (rules are created switched off).
// Ventilation areas: PUT /api/v1/climate/sunvent/vents, POST .../vents/test (display only), POST .../vents/simulate (sunvent-sim.mjs), GET .../vents/log (decision log), POST .../vents/<id>/rules (switched off).
// This page never moves anything: no device call of any kind is made from here.
import { loadLang, explain, el, api, say, icon, field } from './ui.mjs';
import { pickField } from './device-picker.mjs';
import { initSim } from './sunvent-sim.mjs';

const SUN = !!document.querySelector('#sv-areas');
const VENT = !!document.querySelector('#sv-vents');
if (SUN && /^#(vent|sv-v)/.test(location.hash)) location.replace('/ventilation'); // old links to the ventilation part of the former joint page

const { t, fmtNumber, fmtTime } = await loadLang();
const REFRESH_MS = 15000;
const $ = (s, r = document) => r.querySelector(s);
// [key, min, max, step] of the numeric area fields; the first one is always shown, the rest sits in the fold
const NUM = [['coolAboveC', 15, 35, 0.5], ['warmMarginK', 0, 10, 0.5], ['useSunMaxK', 0, 10, 0.5], ['closeAboveWm2', 0, 1500, 10], ['openBelowWm2', 0, 1500, 10], ['closeDwellMin', 0, 240, 1], ['openDwellMin', 0, 240, 1], ['leadMin', 0, 180, 1], ['cloudyPct', 0, 100, 1], ['glareMaxElevDeg', 5, 45, 1]];
const TEST = ['beamWm2', 'elevDeg', 'R_heat', 'R_cool', 'S', 'maxTodayC', 'cloudPct'];
const STAGES = ['none', 'light', 'medium', 'full'];
// chip: [css class, icon]; the text always says it too (never colour alone)
const CHIP = { none: ['off', 'check'], useSun: ['watching', 'sun'], light: ['light', 'sun'], medium: ['medium', 'warn'], full: ['full', 'error'], noData: ['noData', 'info'] };
const MISSING_LINK = { radiation: '/climate', location: '/calendar', forecast: '/forecast', facades: '/shading' };
const SEASONS = ['spring', 'summer', 'autumn', 'winter'];
const POSITIONS = { rollo: ['open', 'shade'], raffstore: ['open', 'shade', 'tiltHalf', 'tiltClosed'], markise: ['retracted', 'extended'] };

let data = null;
let variables = [];
let ventDrafts = 0;
let entities = [];
let groups = [];
let tz = 'UTC';
let drafts = 0;
const cards = new Map(); // key (area id or 'new-N') -> { root, area, id, pk, draft }; declared BEFORE initSim, which calls the getter once at once (a later const would be in its temporal dead zone and stop the whole module)
const ventCards = new Map(); // vent id or 'vnew-N' -> { root, vent, id, pk, draft, read }; also BEFORE initSim (the module-order test pins the cards map; this one follows the same rule)
const sim = initSim(document.querySelector('#sv-sim-body'), SUN ? () => [...cards.values()].map((c) => ({ key: c.key, id: c.id, name: (c.read ? c.read().name : '') || c.area.name, read: c.read })) : null,
  VENT ? () => [...ventCards.values()].map((c) => ({ key: c.key, id: c.id, name: (c.read ? c.read().name : '') || c.vent.name, read: c.read })) : undefined);

// remembered open/closed state is only a convenience: storage may be blocked
const openKey = (k) => `ac.sunvent.open.${k}`;
const savedOpen = (k) => { try { const v = localStorage.getItem(openKey(k)); return v === '1' ? true : v === '0' ? false : null; } catch { return null; } };
const saveOpen = (k, on) => { try { localStorage.setItem(openKey(k), on ? '1' : '0'); } catch { /* ignore */ } };

const num = (v, d = 1) => (typeof v === 'number' && Number.isFinite(v) ? fmtNumber(v, d) : '');
const link = (href, text) => el('a', { href }, text);
// the room of the thermostat or sensor, shown beside the area name so a card says which room it is about
const roomOf = (id) => (entities.find((e) => e.id === id) || {}).room || '';
// ui.field drops the hint of a checkbox, so the hint is added beside it
const check = (label, input, hint, cls = 'span-all') => el('div', { class: cls }, field(label, input), hint ? el('span', { class: 'hint' }, hint) : null);
const stageKey = (v) => (!v.available ? 'noData' : v.useSun && v.stage === 0 ? 'useSun' : STAGES[v.stage] || 'none');

function chipOf(card, v) {
  const key = stageKey(v);
  const [cls, ic] = CHIP[key];
  const chip = $('[data-chip]', card.root);
  chip.className = `badge ${cls}`;
  chip.replaceChildren(icon(ic, 16), el('span', {}, t(`sunvent.chip.${key}`)));
  const pend = $('[data-pending]', card.root);
  const at = v.pending && typeof v.pending.atMs === 'number' ? v.pending.atMs : null;
  pend.hidden = at === null;
  pend.replaceChildren(...(at === null ? [] : [icon('info', 16), el('span', {}, t('sunvent.chip.changes', { time: fmtTime(at, tz) }))]));
}

function valuesOf(card, v) {
  const lines = [];
  if (typeof v.beam === 'number') lines.push(t('sunvent.now.beam', { value: num(v.beam, 0) }));
  if (typeof v.elevDeg === 'number') lines.push(t('sunvent.now.sun', { elev: num(v.elevDeg), azim: num(v.azimDeg, 0) }));
  if (typeof v.rHeat === 'number') lines.push(t('sunvent.now.room', { value: num(v.rHeat) }));
  if (typeof v.S === 'number') lines.push(t('sunvent.now.target', { value: num(v.S) }));
  if (card.area.temperatureEntityId && typeof v.rCool === 'number') lines.push(t('sunvent.now.sensor', { value: num(v.rCool) }));
  if (typeof v.lage === 'number') lines.push(t('sunvent.now.lage', { name: t(`sunvent.lage.${v.lage}`) }));
  if (typeof v.cloudPct === 'number') lines.push(t('sunvent.now.cloud', { value: num(v.cloudPct, 0) }));
  $('[data-vals]', card.root).replaceChildren(...(lines.length ? lines : [t('sunvent.now.empty')]).map((x) => el('li', {}, x)));
}

function rulesOf(card, v) {
  const list = $('[data-rules]', card.root);
  const rules = v.rules || [];
  list.replaceChildren(...rules.map((r) => el('li', {}, link(`/rules#rule=${encodeURIComponent(r.id)}`, r.name), ' (', t(r.enabled ? 'sunvent.rules.on' : 'sunvent.rules.off'), ')')));
  $('[data-rules-empty]', card.root).hidden = rules.length > 0;
}

// ---- decision log: fold, 24 h timeline (SVG via createElementNS, tooltips as <title>), filter chips, newest first
const FILTERS = [['all', null], ['change', 'decision'], ['wait', 'wait,waitEnd,hold'], ['data', 'data,dataBack,room,roomBack'], ['config', 'config,restore']];
const SVG = 'http://www.w3.org/2000/svg';
const svg = (name, attrs = {}, ...kids) => {
  const n = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  n.append(...kids.filter(Boolean));
  return n;
};
const tip = (text) => { const x = svg('title'); x.textContent = text; return x; };

function timeline(curve, entries, now) {
  const W = 600;
  const H = 110;
  const t0 = now - 24 * 3600000;
  const X = (ms) => Math.max(0, Math.min(W, ((ms - t0) / (24 * 3600000)) * W));
  const Y = (stage) => H - 10 - (stage / 3) * (H - 20);
  const pts = curve.filter((p) => p.t >= t0);
  const maxBeam = Math.max(200, ...pts.map((p) => p.beam || 0));
  let d = '';
  pts.forEach((p, i) => { d += `${i ? `H${X(p.t).toFixed(1)}V` : `M${X(p.t).toFixed(1)} `}${Y(p.stage).toFixed(1)}`; });
  let b = '';
  for (const p of pts) if (typeof p.beam === 'number') b += `${b ? 'L' : 'M'}${X(p.t).toFixed(1)} ${(H - 10 - (p.beam / maxBeam) * (H - 20)).toFixed(1)}`;
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'sv-chart', role: 'img', 'aria-label': t('sunvent.log.chart') });
  for (let s = 0; s <= 3; s++) root.append(svg('line', { x1: 0, x2: W, y1: Y(s), y2: Y(s), stroke: 'currentColor', 'stroke-opacity': 0.15 }));
  if (b) root.append(svg('path', { d: b, fill: 'none', stroke: 'currentColor', 'stroke-opacity': 0.45, 'stroke-dasharray': '3 2' }));
  if (d) root.append(svg('path', { d, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }));
  for (const p of pts) root.append(svg('circle', { cx: X(p.t), cy: Y(p.stage), r: 3, fill: 'transparent' }, tip(t('sunvent.log.point', { time: fmtTime(p.t, tz), stage: p.stage, beam: typeof p.beam === 'number' ? num(p.beam, 0) : t('sunvent.log.noBeam') }))));
  for (const e of entries) if (e.kind === 'decision' && e.at >= t0) root.append(svg('circle', { cx: X(e.at), cy: Y(e.stage), r: 4, fill: 'currentColor' }, tip(`${fmtTime(e.at, tz)} ${e.text}`)));
  return root;
}

async function loadLog(card, filter) {
  const box = $('[data-log-body]', card.root);
  const kind = (FILTERS.find((f) => f[0] === filter) || FILTERS[0])[1];
  const r = await api('GET', `/api/v1/climate/sunvent/log?area=${encodeURIComponent(card.id)}${kind ? `&kind=${kind}` : ''}`);
  if (!r.ok) { box.replaceChildren(el('p', { class: 'hint' }, t('sunvent.log.loadFailed'))); return; }
  tz = r.data.tz || tz;
  const all = filter === 'all' || filter === 'change' ? r.data.entries : (await api('GET', `/api/v1/climate/sunvent/log?area=${encodeURIComponent(card.id)}&kind=decision`)).data?.entries || [];
  const list = r.data.entries.length
    ? el('ul', { class: 'sv-log' }, r.data.entries.map((e) => el('li', {}, el('time', {}, `${fmtTime(e.at, tz)} `), e.text)))
    : el('p', { class: 'empty' }, t('sunvent.log.empty'));
  box.replaceChildren(timeline(r.data.curve, all, Date.now()), list);
}

function logBlock(card) {
  let filter = 'all';
  const chips = el('div', { class: 'actions', role: 'group' }, FILTERS.map(([k]) => {
    const b = el('button', { type: 'button', 'data-filter': k, 'aria-pressed': k === filter ? 'true' : 'false' }, t(`sunvent.log.filter.${k}`));
    b.addEventListener('click', () => { filter = k; for (const x of chips.children) x.setAttribute('aria-pressed', x.dataset.filter === k ? 'true' : 'false'); loadLog(card, filter); });
    return b;
  }));
  const det = el('details', { 'data-log': '', class: 'w-fold' }, el('summary', {}, el('h3', {}, t('sunvent.log.title'))),
    el('button', { type: 'button', class: 'ac-help', 'data-help': 'sunvent.log', 'aria-label': t('shell.help') }, '?'),
    el('p', { class: 'hint' }, t('sunvent.log.intro')), chips, el('div', { 'data-log-body': '' }));
  det.addEventListener('toggle', () => { if (det.open) loadLog(card, filter); }); // loaded only when opened
  card.reloadLog = () => { if (det.open) loadLog(card, filter); };
  return det;
}

function paint(card, v) {
  $('[data-why]', card.root).textContent = v.explainText || v.whyText || '';
  chipOf(card, v);
  valuesOf(card, v);
  rulesOf(card, v);
  if (card.reloadLog) card.reloadLog();
}

const msg = (card, ...kids) => $('[data-msg]', card.root).replaceChildren(...kids);

// ---- the form of one card
function formOf(card) {
  const a = card.area;
  const f = (key) => $(`[data-f="${key}"]`, card.root);
  const facade = el('select', { 'data-f': 'facadeId' }, (data.facades || []).map((x) => el('option', { value: x.id }, x.name)));
  facade.value = a.facadeId || '';
  const roomHost = el('div', { 'data-pick': 'room' });
  const sensorHost = el('div', { 'data-pick': 'sensor' });
  const numInput = ([key, lo, hi, step]) => field(t(`sunvent.f.${key}`), el('input', { type: 'number', 'data-f': key, min: lo, max: hi, step, value: a[key] }), '', t(`sunvent.f.${key}Hint`));
  const nameInput = el('input', { type: 'text', 'data-f': 'name', maxlength: 80, value: a.name });
  const glare = el('input', { type: 'checkbox', 'data-f': 'glareGuard' });
  glare.checked = a.glareGuard === true;
  const facadeNote = (data.facades || []).length ? t('sunvent.f.facadeHint') : null;
  const form = el('div', { class: 'fgrid' },
    field(t('sunvent.f.name'), nameInput),
    field(t('sunvent.f.facade'), facade, '', facadeNote),
    (data.facades || []).length ? null : el('p', { class: 'hint span-all' }, t('sunvent.f.noFacade'), ' ', link('/shading', t('sunvent.f.facadeLink'))),
    field(t('sunvent.f.room'), roomHost, 'span2', t('sunvent.f.roomHint')),
    field(t('sunvent.f.sensor'), sensorHost, 'span2', t('sunvent.f.sensorHint')),
    numInput(NUM[0]));
  const more = el('details', { class: 'ac-adv' }, el('summary', {}, t('sunvent.advanced')),
    el('div', { class: 'fgrid' }, NUM.slice(1).map(numInput), check(t('sunvent.f.glareGuard'), glare, t('sunvent.f.glareGuardHint'))));
  const mk = (host, caps, title, ids) => pickField(host, { entities, caps, max: 1, title, addLabel: t('sunvent.pick.add'), missingLabel: t('sunvent.pick.missing'), ids });
  card.pk = { room: mk(roomHost, ['setpoint'], t('sunvent.pick.room'), a.roomEntityId ? [a.roomEntityId] : []), sensor: mk(sensorHost, ['temperature'], t('sunvent.pick.sensor'), a.temperatureEntityId ? [a.temperatureEntityId] : []) };
  card.read = () => {
    const out = { name: f('name').value.trim(), facadeId: f('facadeId').value, roomEntityId: card.pk.room.get()[0] || '', temperatureEntityId: card.pk.sensor.get()[0] || null, glareGuard: f('glareGuard').checked };
    if (card.id) out.id = card.id;
    for (const [key] of NUM) { const n = f(key).valueAsNumber; out[key] = Number.isFinite(n) ? n : f(key).value; }
    return out;
  };
  return [form, more];
}

// ---- the whole-list save (the API replaces the list atomically)
async function putAll(next, warmDayC) {
  const r = await api('PUT', '/api/v1/climate/sunvent', { warmDayC: warmDayC ?? data.settings.warmDayC, areas: next });
  if (r.ok) { data = r.data; }
  return r;
}
const savedAreas = () => data.settings.areas;
const failText = (r) => [explain(r.data), r.data && r.data.path ? ` (${r.data.path})` : ''].join('');

async function saveCard(card) {
  const mine = card.read();
  const next = card.id ? savedAreas().map((x) => (x.id === card.id ? mine : x)) : [...savedAreas(), mine];
  const r = await putAll(next);
  if (!r.ok) { msg(card, failText(r)); return; }
  if (card.draft) { card.root.remove(); cards.delete(card.key); }
  await refresh(true);
  const c = cards.get(card.id || (data.areas[data.areas.length - 1] || {}).id);
  if (c) msg(c, t('sunvent.saved'));
}

async function removeCard(card) {
  if (!card.id) { card.root.remove(); cards.delete(card.key); return; }
  if (!confirm(t('sunvent.remove.confirm'))) return;
  const r = await putAll(savedAreas().filter((x) => x.id !== card.id));
  if (!r.ok) { msg(card, failText(r)); return; }
  card.root.remove();
  cards.delete(card.key);
  await refresh(true);
  say(t('sunvent.removed'));
}

// ---- test with values: display only
function testBlock(card) {
  const inputs = {};
  const nums = TEST.map((k) => { inputs[k] = el('input', { type: 'number', step: 'any', 'data-t': k }); return field(t(`sunvent.test.${k}`), inputs[k]); });
  const flags = ['sunOnWall', 'soon'].map((k) => { inputs[k] = el('input', { type: 'checkbox', 'data-t': k }); return check(t(`sunvent.test.${k}`), inputs[k], null, ''); });
  inputs.season = el('select', { 'data-t': 'season' }, el('option', { value: '' }, t('sunvent.season.none')), SEASONS.map((s) => el('option', { value: s }, t(`rules.o.season.${s}`))));
  const out = el('p', { 'data-test-result': '', role: 'status', 'aria-live': 'polite' });
  const run = el('button', { type: 'button' }, t('sunvent.test.run'));
  run.addEventListener('click', async () => {
    const body = { area: card.id || '' };
    for (const k of TEST) if (Number.isFinite(inputs[k].valueAsNumber)) body[k] = inputs[k].valueAsNumber;
    for (const k of ['sunOnWall', 'soon']) body[k] = inputs[k].checked;
    if (inputs.season.value) body.season = inputs.season.value;
    const r = await api('POST', '/api/v1/climate/sunvent/test', body);
    if (!r.ok) { out.textContent = failText(r); return; }
    const d = r.data;
    out.textContent = t('sunvent.test.result', { stage: d.stage, name: t(`sunvent.chip.${stageKey({ available: true, stage: d.stage, useSun: d.useSun })}`), lage: t(`sunvent.lage.${d.lage}`) });
  });
  return el('div', { class: 'fsec' }, el('h3', {}, t('sunvent.test.title')), el('p', { class: 'hint' }, t('sunvent.test.intro')),
    el('div', { class: 'fgrid' }, nums, flags, field(t('sunvent.test.season'), inputs.season)), el('div', { class: 'actions' }, run), out);
}

// ---- one card
function build(key, area, id, draft) {
  const card = { key, id, area, draft, root: null };
  const det = el('details', { 'data-fold': '', class: 'w-fold' },
    el('summary', {}, el('h2', {}, area.name), el('span', { class: 'hint', 'data-room': '' }, roomOf(area.roomEntityId)), el('span', { class: 'badge off', 'data-chip': '' }), el('span', { class: 'badge', 'data-pending': '', hidden: true })));
  const [form, more] = formOf(card);
  const save = el('button', { type: 'button', class: 'primary' }, t('sunvent.save'));
  const remove = el('button', { type: 'button', class: 'danger' }, t('sunvent.remove'));
  save.addEventListener('click', () => saveCard(card));
  remove.addEventListener('click', () => removeCard(card));
  const make = el('button', { type: 'button', 'data-make': '' }, t('sunvent.rules.make'));
  make.disabled = !id;
  make.addEventListener('click', () => openDialog(card));
  const simBtn = el('button', { type: 'button', 'data-sim-this': '' }, t('sunvent.sim.this'));
  simBtn.addEventListener('click', () => sim.prefill(key));
  det.append(
    el('p', {}, el('button', { type: 'button', class: 'ac-help', 'data-help': 'sunvent.stages', 'aria-label': t('shell.help') }, '?')),
    el('p', { 'data-why': '' }),
    el('div', { class: 'fsec' }, el('h3', {}, t('sunvent.now.title')), el('ul', { class: 'sv-vals', 'data-vals': '' })),
    ...(id ? [logBlock(card)] : []),
    form, more,
    el('div', { class: 'actions' }, save, remove, simBtn),
    el('p', { 'data-msg': '', role: 'status', 'aria-live': 'polite' }),
    testBlock(card),
    el('div', { class: 'fsec' }, el('h3', {}, t('sunvent.rules.title')), el('button', { type: 'button', class: 'ac-help', 'data-help': 'sunvent.rules', 'aria-label': t('shell.help') }, '?'),
      el('p', { class: 'hint' }, t('sunvent.rules.intro')), el('ul', { class: 'sv-rules', 'data-rules': '' }), el('p', { class: 'empty', 'data-rules-empty': '' }, t('sunvent.rules.empty')),
      el('div', { class: 'actions' }, make)));
  card.root = el('section', { class: 'card', id: `sv-a-${key}`, 'data-area': id || '', 'data-help': 'sunvent.stages' }, det);
  const sv = savedOpen(key);
  det.open = draft || (sv === null ? (data.areas || []).length === 1 : sv);
  det.addEventListener('toggle', () => { if (!draft) saveOpen(key, det.open); });
  $('#sv-areas').append(card.root);
  cards.set(key, card);
  sim.sync();
  return card;
}

// ---- starter-rule dialog
function openDialog(card) {
  const dlg = el('dialog', { class: 'sv-dlg', 'aria-labelledby': 'sv-dlg-h' });
  const kind = el('select', { 'data-d': 'kind' }, Object.keys(POSITIONS).map((k) => el('option', { value: k }, t(`sunvent.dlg.kind.${k}`))));
  const shutHost = el('div', { 'data-pick': 'shutters' });
  const extra = groups.filter((g) => g.kind === 'shutter').map((g) => ({ id: g.id, label: g.name, room: t('rules.ui.groups'), capability: 'shutter', text: '' }));
  const pk = pickField(shutHost, { entities, extra, caps: ['shutter'], max: 20, title: t('sunvent.pick.shutters'), addLabel: t('sunvent.pick.add'), missingLabel: t('sunvent.pick.missing'), ids: [] });
  const pos = {};
  const posFields = Object.values(POSITIONS).flat().filter((k, i, all) => all.indexOf(k) === i).map((k) => {
    pos[k] = el('input', { type: 'number', min: 0, max: 100, step: 1, 'data-d': k });
    return { k, node: field(t(`sunvent.dlg.pos.${k}`), pos[k]) };
  });
  const opt = {
    dayFrom: el('input', { type: 'time', value: '07:00', 'data-d': 'dayFrom' }),
    morning: el('input', { type: 'checkbox', 'data-d': 'morning' }),
    earlyProtect: el('input', { type: 'checkbox', 'data-d': 'earlyProtect' }),
    winterOff: el('input', { type: 'checkbox', 'data-d': 'winterOff' }),
    storm: el('input', { type: 'checkbox', 'data-d': 'storm' }),
    frost: el('input', { type: 'checkbox', 'data-d': 'frost' }),
  };
  opt.earlyProtect.checked = true;
  const warnField = (k) => {
    const exists = Boolean((data.warners || {})[k]);
    opt[k].disabled = !exists;
    return check(t(`sunvent.dlg.opt.${k}`), opt[k], exists ? t('sunvent.dlg.opt.warnHint') : t('sunvent.dlg.opt.warnMissing'));
  };
  const optFields = {
    dayFrom: field(t('sunvent.dlg.opt.dayFrom'), opt.dayFrom, '', t('sunvent.dlg.opt.dayFromHint')),
    morning: check(t('sunvent.dlg.opt.morning'), opt.morning, t('sunvent.dlg.opt.morningHint')),
    earlyProtect: check(t('sunvent.dlg.opt.earlyProtect'), opt.earlyProtect),
    winterOff: check(t('sunvent.dlg.opt.winterOff'), opt.winterOff, t('sunvent.dlg.opt.winterOffHint')),
    storm: warnField('storm'),
    frost: warnField('frost'),
  };
  const status = el('p', { role: 'status', 'aria-live': 'polite' });
  const sync = () => {
    const k = kind.value;
    for (const { k: p, node } of posFields) node.hidden = !POSITIONS[k].includes(p);
    optFields.earlyProtect.hidden = k !== 'raffstore';
    optFields.winterOff.hidden = k !== 'markise';
    optFields.frost.hidden = k !== 'raffstore';
    opt.storm.checked = k === 'markise' && opt.storm.disabled === false; // the awning suggestion: on, but only when the warning exists
  };
  kind.addEventListener('change', sync);
  const create = el('button', { type: 'button', class: 'primary' }, t('sunvent.dlg.create'));
  const cancel = el('button', { type: 'button' }, t('common.cancel'));
  cancel.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => { pk.set([], true); dlg.remove(); });
  create.addEventListener('click', async () => {
    const k = kind.value;
    const ids = pk.get();
    if (!ids.length) { status.textContent = t('sunvent.dlg.needShutters'); return; }
    const positions = {};
    for (const p of POSITIONS[k]) positions[p] = pos[p].valueAsNumber;
    if (POSITIONS[k].some((p) => !Number.isFinite(positions[p]))) { status.textContent = t('sunvent.dlg.needPositions'); return; }
    const options = { dayFrom: opt.dayFrom.value || '07:00', morning: opt.morning.checked, storm: opt.storm.checked };
    if (k === 'raffstore') { options.earlyProtect = opt.earlyProtect.checked; options.frost = opt.frost.checked; }
    if (k === 'markise') options.winterOff = opt.winterOff.checked;
    const r = await api('POST', `/api/v1/climate/sunvent/areas/${encodeURIComponent(card.id)}/rules`, { kind: k, entityIds: ids, positions, options });
    if (r.status === 409) { status.textContent = t('sunvent.dlg.exists'); return; }
    if (!r.ok) { status.textContent = failText(r); return; }
    const notes = (r.data.notes || []).map((n) => t(`sunvent.dlg.${n}`));
    status.textContent = [t('sunvent.dlg.done', { names: r.data.rules.map((x) => x.name).join(', ') }), ...notes].join(' ');
    create.disabled = true;
    await refresh(true);
  });
  dlg.append(el('h3', { id: 'sv-dlg-h' }, t('sunvent.dlg.title')), el('button', { type: 'button', class: 'ac-help', 'data-help': 'sunvent.rules', 'aria-label': t('shell.help') }, '?'),
    el('p', { class: 'hint' }, t('sunvent.dlg.intro')), el('p', { class: 'hint' }, t('sunvent.dlg.positions')),
    el('div', { class: 'fgrid' }, field(t('sunvent.dlg.kind'), kind), field(t('sunvent.dlg.shutters'), shutHost, 'span2', t('sunvent.dlg.shuttersHint')),
      posFields.map((x) => x.node), optFields.dayFrom, optFields.morning, optFields.earlyProtect, optFields.winterOff, optFields.storm, optFields.frost),
    el('div', { class: 'actions' }, create, cancel), status);
  sync();
  ($('#main') || document.body).append(dlg);
  dlg.showModal();
}

// ---- header card: what is missing, conflicts, warm day
function paintHead() {
  const miss = data.missing || [];
  $('#sv-missing').replaceChildren(...(miss.length ? miss.map((k) => el('li', {}, t(`sunvent.missing.${k}`), MISSING_LINK[k] ? [' ', link(MISSING_LINK[k], '→')] : null)) : [el('li', {}, t('sunvent.missing.none'))]));
  const c = data.conflicts || [];
  const rl = (ids) => ids.map((id, i) => [i ? ', ' : '', link(`/rules#rule=${encodeURIComponent(id)}`, id)]);
  $('#sv-conflicts').replaceChildren(...(c.length ? [el('div', { class: 'fsec' }, el('h3', {}, t('sunvent.conflicts.title')), el('p', { class: 'ac-status warn' }, icon('warn'), el('span', {}, t('sunvent.conflicts.intro'))),
    el('ul', {}, c.map((x) => el('li', {}, x.name, ': ', rl(x.shadeRules), ' + ', rl(x.sunventRules))))) ] : []));
  const w = $('#sv-warmday');
  if (document.activeElement !== w && !w.dataset.touched) w.value = data.settings.warmDayC;
}


// ================= ventilation areas ==========================================================================================
// [key, min, max, step]; the first is always shown, the rest sits in the fold
const VNUM = [['hotC', 20, 35, 0.5], ['bigHeatC', 20, 40, 0.5], ['nightTargetC', 18, 28, 0.5], ['minOutdoorC', 0, 25, 0.5], ['deltaK', 0.5, 10, 0.5], ['coolForecastC', 18, 40, 0.5],
  ['presenceHoldMin', 0, 240, 1], ['rainHoldMin', 0, 240, 1], ['openDwellMin', 0, 120, 1], ['closeDwellMin', 0, 120, 1], ['bottomMinOutdoorC', 0, 30, 1]];
// level table: [key, allowed values]; upper windows 50/100, lower 0/50/100 (the server checks the same). Columns: main top, main bottom, mild top, mild bottom
const VTABLE = [1, 2, 3].map((n) => [`top${n}`, `bottom${n}`, `mildTop${n}`, `mildBottom${n}`]);
const VTOP = [50, 100];
const VBOTTOM = [0, 50, 100];
const NEW_BOTTOM_MIN_C = 16; // a NEW area starts with the draught guard on; saved areas keep what they have (0 = off)
// does a table of this area put the lower windows at half (then the lower-window rule needs a 50 branch)
const usesBottomHalf = (a) => [1, 2, 3].some((n) => Number(a[`bottom${n}`]) === 50 || (a.mildWhen && a.mildWhen !== 'off' && Number(a[`mildBottom${n}`]) === 50));
const VCHIP = { closed: ['off', 'check'], half: ['light', 'sun'], open: ['medium', 'warn'], both: ['full', 'error'], locked: ['noData', 'warn'], pause: ['watching', 'info'] };
const VMISSING_LINK = { outdoor: '/climate', forecast: '/forecast', location: '/calendar' };
const ventChipKey = (v) => (v.key === 'pause' ? 'pause' : !v.allowed ? 'locked' : v.bottom > 0 ? 'both' : v.top >= 100 ? 'open' : v.top > 0 ? 'half' : 'closed');
const ventSaved = () => data.vent.settings.vents;

function ventChip(card, v) {
  const key = ventChipKey(v);
  const [cls, ic] = VCHIP[key];
  const chip = $('[data-chip]', card.root);
  chip.className = `badge ${cls}`;
  chip.replaceChildren(icon(ic, 16), el('span', {}, t(`sunvent.vent.chip.${key}`)));
  const pend = $('[data-pending]', card.root);
  const at = v.pending && typeof v.pending.atMs === 'number' ? v.pending.atMs : null;
  pend.hidden = at === null;
  pend.replaceChildren(...(at === null ? [] : [icon('info', 16), el('span', {}, t('sunvent.vent.chip.changes', { time: fmtTime(at, tz) }))]));
}

function ventValues(card, v) {
  const lines = [];
  if (typeof v.rIn === 'number') lines.push(t('sunvent.vent.now.room', { value: num(v.rIn) }));
  if (typeof v.rOut === 'number') lines.push(t('sunvent.vent.now.outdoor', { value: num(v.rOut) }));
  lines.push(t('sunvent.vent.now.windows', { top: num(v.top, 0), bottom: num(v.bottom, 0) }));
  lines.push(t(`sunvent.vent.now.presence.${v.presence}`));
  if (v.cooling) lines.push(t('sunvent.vent.now.cooling'));
  if (card.vent.mildWhen && card.vent.mildWhen !== 'off') lines.push(t(`sunvent.vent.now.table.${v.mild ? 'mild' : 'main'}`));
  $('[data-vals]', card.root).replaceChildren(...lines.map((x) => el('li', {}, x)));
}

function ventRulesOf(card, v) {
  const rules = v.rules || [];
  $('[data-rules]', card.root).replaceChildren(...rules.map((r) => el('li', {}, link(`/rules#rule=${encodeURIComponent(r.id)}`, r.name), ' (', t(r.enabled ? 'sunvent.rules.on' : 'sunvent.rules.off'), ')')));
  $('[data-rules-empty]', card.root).hidden = rules.length > 0;
  $('[data-rule-gap]', card.root).hidden = v.ruleGap !== 'bottom50';
}

// ---- decision log of a ventilation area: fold, 24 h timeline (levels as a stair, room and outdoor temperature), filter chips, newest first
const VFILTERS = [['all', null], ['change', 'decision'], ['safety', 'safety,safetyBack'], ['wait', 'wait,waitEnd'], ['config', 'config']];

function ventTimeline(curve, entries, now) {
  const W = 600;
  const H = 150;
  const t0 = now - 24 * 3600000;
  const X = (ms) => Math.max(0, Math.min(W, ((ms - t0) / (24 * 3600000)) * W));
  const Y = (level) => 70 - (level / 3) * 60;
  const pts = curve.filter((p) => p.t >= t0);
  const temps = pts.flatMap((p) => [p.r, p.o]).filter((x) => typeof x === 'number');
  const lo = temps.length ? Math.min(...temps) : 0;
  const hi = temps.length ? Math.max(...temps, lo + 1) : 1;
  const YT = (c) => 140 - ((c - lo) / (hi - lo)) * 55;
  const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'sv-chart', role: 'img', 'aria-label': t('sunvent.vent.log.chart') });
  for (let k = 0; k <= 3; k++) root.append(svg('line', { x1: 0, x2: W, y1: Y(k), y2: Y(k), stroke: 'currentColor', 'stroke-opacity': 0.15 }));
  const line = (key, attrs) => {
    let d = '';
    for (const p of pts) if (typeof p[key] === 'number') d += `${d ? 'L' : 'M'}${X(p.t).toFixed(1)} ${YT(p[key]).toFixed(1)}`;
    if (d) root.append(svg('path', { d, fill: 'none', ...attrs }));
  };
  line('o', { stroke: 'currentColor', 'stroke-opacity': 0.5, 'stroke-dasharray': '3 2' });
  line('r', { class: 'sv-room', stroke: 'var(--warn, currentColor)', 'stroke-width': 1.5 });
  let d = '';
  pts.forEach((p, i) => { d += `${i ? `H${X(p.t).toFixed(1)}V` : `M${X(p.t).toFixed(1)} `}${Y(p.stage).toFixed(1)}`; });
  if (d) root.append(svg('path', { d, fill: 'none', stroke: 'currentColor', 'stroke-width': 2 }));
  for (const p of pts) root.append(svg('circle', { cx: X(p.t), cy: Y(p.stage), r: 3, fill: 'transparent' }, tip(t('sunvent.vent.log.point', { time: fmtTime(p.t, tz), level: p.stage, r: num(p.r), o: num(p.o) }))));
  for (const e of entries) if (e.kind === 'decision' && e.at >= t0) root.append(svg('circle', { cx: X(e.at), cy: Y(e.level), r: 4, fill: 'currentColor' }, tip(`${fmtTime(e.at, tz)} ${e.text}`)));
  return root;
}

async function ventLoadLog(card, filter) {
  const box = $('[data-log-body]', card.root);
  const url = (kind) => `/api/v1/climate/sunvent/vents/log?vent=${encodeURIComponent(card.id)}${kind ? `&kind=${kind}` : ''}`;
  const r = await api('GET', url((VFILTERS.find((f) => f[0] === filter) || VFILTERS[0])[1]));
  if (!r.ok) { box.replaceChildren(el('p', { class: 'hint' }, t('sunvent.log.loadFailed'))); return; }
  tz = r.data.tz || tz;
  const all = filter === 'all' || filter === 'change' ? r.data.entries : (await api('GET', url('decision'))).data?.entries || [];
  const list = r.data.entries.length
    ? el('ul', { class: 'sv-log' }, r.data.entries.map((e) => el('li', {}, el('time', {}, `${fmtTime(e.at, tz)} `), e.text)))
    : el('p', { class: 'empty' }, t('sunvent.log.empty'));
  box.replaceChildren(ventTimeline(r.data.curve, all, Date.now()), list);
}

function ventLogBlock(card) {
  let filter = 'all';
  const chips = el('div', { class: 'actions', role: 'group' }, VFILTERS.map(([k]) => {
    const b = el('button', { type: 'button', 'data-filter': k, 'aria-pressed': k === filter ? 'true' : 'false' }, t(`sunvent.vent.log.filter.${k}`));
    b.addEventListener('click', () => { filter = k; for (const x of chips.children) x.setAttribute('aria-pressed', x.dataset.filter === k ? 'true' : 'false'); ventLoadLog(card, filter); });
    return b;
  }));
  const det = el('details', { 'data-log': '', class: 'w-fold' }, el('summary', {}, el('h3', {}, t('sunvent.log.title'))),
    el('p', { class: 'hint' }, t('sunvent.vent.log.intro')), chips, el('div', { 'data-log-body': '' }));
  det.addEventListener('toggle', () => { if (det.open && card.id) ventLoadLog(card, filter); }); // loaded only when opened, a draft has no log
  card.reloadLog = () => { if (det.open && card.id) ventLoadLog(card, filter); };
  return det;
}

function ventPaint(card, v) {
  $('[data-why]', card.root).textContent = v.explainText || v.whyText || '';
  ventChip(card, v);
  ventValues(card, v);
  ventRulesOf(card, v);
  if (card.reloadLog) card.reloadLog();
}

function ventForm(card) {
  const a = card.vent;
  const f = (key) => $(`[data-f="${key}"]`, card.root);
  const hosts = { room: el('div', { 'data-pick': 'room' }), rain: el('div', { 'data-pick': 'rain' }), presence: el('div', { 'data-pick': 'presence' }) };
  const homeVar = el('select', { 'data-f': 'homeVarId' }, el('option', { value: '' }, t('sunvent.vent.f.homeVarNone')), variables.filter((x) => x.type === 'boolean').map((x) => el('option', { value: x.id }, x.name)));
  homeVar.value = a.homeVarId || '';
  const coolMode = el('select', { 'data-f': 'coolMode' }, ['auto', 'on', 'off'].map((m) => el('option', { value: m }, t(`sunvent.vent.coolMode.${m}`))));
  coolMode.value = a.coolMode;
  const numInput = ([key, lo, hi, step]) => field(t(`sunvent.vent.f.${key}`), el('input', { type: 'number', 'data-f': key, min: lo, max: hi, step, value: a[key] }), '', key === 'bottomMinOutdoorC' ? t('sunvent.vent.f.bottomMinOutdoorCHint') : '');
  const num = (k) => numInput(VNUM.find((x) => x[0] === k));
  const sec = (k, ...kids) => el('div', { class: 'fsec' }, el('h3', {}, t(`sunvent.vent.sec.${k}`)), ...kids);
  const basic = sec('basic', el('div', { class: 'fgrid' },
    field(t('sunvent.vent.f.name'), el('input', { type: 'text', 'data-f': 'name', maxlength: 80, value: a.name })),
    field(t('sunvent.vent.f.roomEntityId'), hosts.room, 'span2', t('sunvent.vent.f.roomEntityIdHint')),
    num('hotC')));
  // level table: which window position each level gets; the mild table (other columns) applies by season or forecast
  const mildWhen = el('select', { 'data-f': 'mildWhen' }, ['off', 'season', 'forecast'].map((m) => el('option', { value: m }, t(`sunvent.vent.stages.mildWhen.${m}`))));
  mildWhen.value = a.mildWhen || 'off';
  const cells = {};
  const cell = (key, vals) => {
    const sel = el('select', { 'data-f': key, 'aria-label': t(`sunvent.vent.f.${key}`) }, vals.map((v) => el('option', { value: String(v) }, t(`sunvent.vent.stages.opt.${v}`))));
    sel.value = String(a[key] ?? '');
    cells[key] = sel;
    return sel;
  };
  const draft = el('p', { class: 'ac-status', 'data-draft': '', hidden: true });
  const mildNodes = [];
  const col = (txt, mild) => { const th = el('th', { scope: 'col' }, t(`sunvent.vent.stages.col.${txt}`)); if (mild) { th.dataset.mild = ''; mildNodes.push(th); } return th; };
  const rows = VTABLE.map(([tk, bk, mtk, mbk], i) => {
    const td = (sel, mild) => { const c = el('td', {}, sel); if (mild) { c.dataset.mild = ''; mildNodes.push(c); } return c; };
    return el('tr', {}, el('th', { scope: 'row' }, t(`sunvent.vent.stages.row.${i + 1}`)), td(cell(tk, VTOP)), td(cell(bk, VBOTTOM)), td(cell(mtk, VTOP), true), td(cell(mbk, VBOTTOM), true));
  });
  const syncStages = () => {
    const off = mildWhen.value === 'off';
    for (const n of mildNodes) n.hidden = off;
    const lower = (n) => [`bottom${n}`, `mildBottom${n}`].filter((k) => !(off && k.startsWith('mild'))).some((k) => Number(cells[k].value) > 0);
    const early = lower(1) || lower(2);
    draft.hidden = !(early || lower(3));
    draft.className = `ac-status ${early ? 'warn' : 'info'}`;
    draft.replaceChildren(icon(early ? 'warn' : 'info', 16), el('span', {}, t(early ? 'sunvent.vent.stages.draftWarn' : 'sunvent.vent.stages.draftInfo')));
  };
  const stages = el('div', { class: 'fsec', 'data-stages': '' }, el('h3', {}, t('sunvent.vent.sec.stages')), el('p', { class: 'hint' }, t('sunvent.vent.stages.intro')),
    el('div', { class: 'fgrid' }, field(t('sunvent.vent.f.mildWhen'), mildWhen, 'span2', t('sunvent.vent.stages.mildWhenHint'))),
    el('div', { class: 'tablewrap' }, el('table', {}, el('thead', {}, el('tr', {}, el('th', {}), col('mainTop'), col('mainBottom'), col('mildTop', true), col('mildBottom', true))), el('tbody', {}, rows))),
    draft);
  mildWhen.addEventListener('change', syncStages);
  stages.addEventListener('change', syncStages);
  syncStages();
  const safety = sec('safety', el('div', { class: 'fgrid' },
    field(t('sunvent.vent.f.rainEntityId'), hosts.rain, 'span2', t('sunvent.vent.f.rainEntityIdHint')),
    field(t('sunvent.vent.f.homeVarId'), homeVar, '', t('sunvent.vent.f.homeVarHint')),
    field(t('sunvent.vent.f.presenceEntityId'), hosts.presence, 'span2', t('sunvent.vent.f.presenceHint'))));
  const more = el('details', { class: 'ac-adv' }, el('summary', {}, t('sunvent.advanced')),
    sec('temps', el('div', { class: 'fgrid' }, ['bigHeatC', 'minOutdoorC', 'deltaK', 'bottomMinOutdoorC'].map(num))),
    sec('night', el('div', { class: 'fgrid' }, field(t('sunvent.vent.f.coolMode'), coolMode), field(t('sunvent.vent.f.coolForecastC'), el('input', { type: 'number', 'data-f': 'coolForecastC', min: 18, max: 40, step: 0.5, value: a.coolForecastC }), '', t('sunvent.vent.f.coolForecastCHint')), num('nightTargetC'))),
    sec('waits', el('div', { class: 'fgrid' }, ['presenceHoldMin', 'rainHoldMin', 'openDwellMin', 'closeDwellMin'].map(num))));
  const mk = (host, caps, title, ids) => pickField(host, { entities, caps, max: 1, title, addLabel: t('sunvent.pick.add'), missingLabel: t('sunvent.pick.missing'), ids });
  card.pk = {
    room: mk(hosts.room, ['temperature'], t('sunvent.vent.pick.room'), a.roomEntityId ? [a.roomEntityId] : []),
    rain: mk(hosts.rain, ['rain'], t('sunvent.vent.pick.rain'), a.rainEntityId ? [a.rainEntityId] : []),
    presence: mk(hosts.presence, ['presence', 'motion'], t('sunvent.vent.pick.presence'), a.presenceEntityId ? [a.presenceEntityId] : []),
  };
  card.read = () => {
    const out = { name: f('name').value.trim(), roomEntityId: card.pk.room.get()[0] || '', rainEntityId: card.pk.rain.get()[0] || null, presenceEntityId: card.pk.presence.get()[0] || null, homeVarId: f('homeVarId').value || null, coolMode: f('coolMode').value, mildWhen: f('mildWhen').value };
    if (card.id) out.id = card.id;
    for (const [key] of VNUM) { const n = f(key).valueAsNumber; out[key] = Number.isFinite(n) ? n : f(key).value; }
    for (const key of VTABLE.flat()) out[key] = Number(f(key).value);
    return out;
  };
  return [basic, stages, safety, more];
}

async function ventPutAll(next) {
  const r = await api('PUT', '/api/v1/climate/sunvent/vents', { vents: next });
  if (r.ok) data = r.data;
  return r;
}

async function ventSave(card) {
  const mine = card.read();
  const r = await ventPutAll(card.id ? ventSaved().map((x) => (x.id === card.id ? mine : x)) : [...ventSaved(), mine]);
  if (!r.ok) { msg(card, failText(r)); return; }
  if (card.draft) { card.root.remove(); ventCards.delete(card.key); }
  await refresh(true);
  const c = ventCards.get(card.id || (data.vent.items[data.vent.items.length - 1] || {}).id);
  if (c) msg(c, t('sunvent.saved'));
}

async function ventRemove(card) {
  if (!card.id) { card.root.remove(); ventCards.delete(card.key); return; }
  if (!confirm(t('sunvent.vent.remove.confirm'))) return;
  const r = await ventPutAll(ventSaved().filter((x) => x.id !== card.id));
  if (!r.ok) { msg(card, failText(r)); return; }
  card.root.remove();
  ventCards.delete(card.key);
  await refresh(true);
  say(t('sunvent.removed'));
}

// test with values: display only
function ventTest(card) {
  const num2 = (k) => el('input', { type: 'number', step: 'any', 'data-t': k });
  const rIn = num2('rIn');
  const rOut = num2('rOut');
  const rain = el('select', { 'data-t': 'rain' }, ['none', 'no', 'yes', 'unknown'].map((k) => el('option', { value: k }, t(`sunvent.vent.test.rain.${k}`))));
  const presence = el('select', { 'data-t': 'presence' }, ['home', 'away', 'unknown'].map((k) => el('option', { value: k }, t(`sunvent.vent.test.presence.${k}`))));
  const flags = Object.fromEntries(['pause', 'night', 'cooling', 'mild'].map((k) => [k, el('input', { type: 'checkbox', 'data-t': k })]));
  const out = el('p', { 'data-test-result': '', role: 'status', 'aria-live': 'polite' });
  const run = el('button', { type: 'button' }, t('sunvent.test.run'));
  run.addEventListener('click', async () => {
    const body = { presence: presence.value, ...Object.fromEntries(Object.entries(flags).map(([k, n]) => [k, n.checked])) };
    if (card.id) body.vent = card.id;
    if (Number.isFinite(rIn.valueAsNumber)) body.rIn = rIn.valueAsNumber;
    if (Number.isFinite(rOut.valueAsNumber)) body.rOut = rOut.valueAsNumber;
    if (rain.value !== 'none') body.rain = rain.value === 'unknown' ? null : rain.value === 'yes';
    const r = await api('POST', '/api/v1/climate/sunvent/vents/test', body);
    out.textContent = r.ok ? r.data.text : failText(r);
  });
  return el('details', { class: 'w-fold' }, el('summary', {}, el('h3', {}, t('sunvent.vent.test.title'))), el('p', { class: 'hint' }, t('sunvent.vent.test.intro')),
    el('div', { class: 'fgrid' }, field(t('sunvent.vent.test.rIn'), rIn), field(t('sunvent.vent.test.rOut'), rOut), field(t('sunvent.vent.test.rain'), rain), field(t('sunvent.vent.test.presence'), presence),
      ['pause', 'night', 'cooling', 'mild'].map((k) => check(t(`sunvent.vent.test.${k}`), flags[k], null, ''))),
    el('div', { class: 'actions' }, run), out);
}

function ventBuild(key, vent, id, draft) {
  const card = { key, id, vent, draft, root: null };
  const det = el('details', { 'data-fold': '', class: 'w-fold' },
    el('summary', {}, el('h2', {}, vent.name), el('span', { class: 'hint', 'data-room': '' }, roomOf(vent.roomEntityId)), el('span', { class: 'badge off', 'data-chip': '' }), el('span', { class: 'badge', 'data-pending': '', hidden: true })));
  const forms = ventForm(card);
  const save = el('button', { type: 'button', class: 'primary' }, t('sunvent.save'));
  const remove = el('button', { type: 'button', class: 'danger' }, t('sunvent.remove'));
  save.addEventListener('click', () => ventSave(card));
  remove.addEventListener('click', () => ventRemove(card));
  const make = el('button', { type: 'button', 'data-make': '' }, t('sunvent.rules.make'));
  make.disabled = !id;
  make.addEventListener('click', () => ventDialog(card));
  const simBtn = el('button', { type: 'button', 'data-sim-this': '' }, t('sunvent.sim.this'));
  simBtn.addEventListener('click', () => sim.prefillVent(key));
  det.append(
    el('p', { 'data-why': '' }),
    el('div', { class: 'fsec' }, el('h3', {}, t('sunvent.now.title')), el('ul', { class: 'sv-vals', 'data-vals': '' })),
    ...forms,
    el('div', { class: 'actions' }, save, remove, simBtn),
    el('p', { 'data-msg': '', role: 'status', 'aria-live': 'polite' }),
    ventLogBlock(card),
    ventTest(card),
    el('div', { class: 'fsec' }, el('h3', {}, t('sunvent.rules.title')), el('button', { type: 'button', class: 'ac-help', 'data-help': 'sunvent.ventRules', 'aria-label': t('shell.help') }, '?'),
      el('p', { class: 'hint' }, t('sunvent.vent.rules.intro')),
      el('p', { class: 'ac-status warn', 'data-rule-gap': '', hidden: true }, icon('warn', 16), el('span', {}, t('sunvent.vent.rules.gapBottom50'))),
      el('ul', { class: 'sv-rules', 'data-rules': '' }), el('p', { class: 'empty', 'data-rules-empty': '' }, t('sunvent.vent.rules.empty')),
      el('div', { class: 'actions' }, make)));
  card.root = el('section', { class: 'card', id: `sv-v-${key}`, 'data-vent': id || '', 'data-help': 'sunvent.vent' }, det);
  const sv = savedOpen(`v-${key}`);
  det.open = draft || (sv === null ? (data.vent.items || []).length === 1 : sv);
  det.addEventListener('toggle', () => { if (!draft) saveOpen(`v-${key}`, det.open); });
  $('#sv-vents').append(card.root);
  ventCards.set(key, card);
  sim.sync();
  return card;
}

// starter-rule dialog: upper windows, lower windows, safety rule; all saved switched off
function ventDialog(card) {
  const dlg = el('dialog', { class: 'sv-dlg', 'aria-labelledby': 'sv-vdlg-h' });
  const extra = groups.filter((g) => g.kind === 'shutter').map((g) => ({ id: g.id, label: g.name, room: t('rules.ui.groups'), capability: 'shutter', text: '' }));
  const mk = (title) => { const host = el('div', { 'data-pick': title }); return { host, pk: pickField(host, { entities, extra, caps: ['shutter'], max: 20, title: t(`sunvent.vent.dlg.pick.${title}`), addLabel: t('sunvent.pick.add'), missingLabel: t('sunvent.pick.missing'), ids: [] }) }; };
  const top = mk('top');
  const bottom = mk('bottom');
  const keys = ['topClosed', 'topHalf', 'topOpen', 'bottomClosed', 'bottomOpen', 'bottomHalf'];
  const needHalf = usesBottomHalf(card.vent); // an active table opens the lower windows half: the rule needs that position
  const pos = Object.fromEntries(keys.map((k) => [k, el('input', { type: 'number', min: 0, max: 100, step: 1, 'data-d': k })]));
  const recheck = el('input', { type: 'checkbox', 'data-d': 'recheck' });
  recheck.checked = true;
  const storm = el('input', { type: 'checkbox', 'data-d': 'storm' });
  const stormExists = Boolean((data.warners || {}).storm);
  storm.disabled = !stormExists;
  const status = el('p', { role: 'status', 'aria-live': 'polite' });
  const noRain = card.vent.rainEntityId ? null : el('input', { type: 'checkbox', 'data-d': 'noRain' }); // no detector: the owner must confirm once
  const create = el('button', { type: 'button', class: 'primary' }, t('sunvent.dlg.create'));
  const cancel = el('button', { type: 'button' }, t('common.cancel'));
  cancel.addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => { top.pk.set([], true); bottom.pk.set([], true); dlg.remove(); });
  create.addEventListener('click', async () => {
    const tops = top.pk.get();
    const bottoms = bottom.pk.get();
    if (!tops.length) { status.textContent = t('sunvent.vent.dlg.needTop'); return; }
    if (noRain && !noRain.checked) { status.textContent = t('sunvent.vent.dlg.needNoRainOk'); return; }
    const need = bottoms.length ? (needHalf ? keys : keys.slice(0, 5)) : keys.slice(0, 3);
    if (need.some((k) => !Number.isFinite(pos[k].valueAsNumber))) { status.textContent = t('sunvent.dlg.needPositions'); return; }
    const optional = bottoms.length && !needHalf && Number.isFinite(pos.bottomHalf.valueAsNumber) ? ['bottomHalf'] : [];
    const body = { topEntityIds: tops, positions: Object.fromEntries([...need, ...optional].map((k) => [k, pos[k].valueAsNumber])), options: { recheck: recheck.checked, storm: storm.checked } };
    if (bottoms.length) body.bottomEntityIds = bottoms;
    const r = await api('POST', `/api/v1/climate/sunvent/vents/${encodeURIComponent(card.id)}/rules`, body);
    if (r.status === 409) { status.textContent = t('sunvent.dlg.exists'); return; }
    if (!r.ok) { status.textContent = failText(r); return; }
    const notes = (r.data.notes || []).map((n) => t(`sunvent.vent.dlg.${n}`));
    status.textContent = [t('sunvent.dlg.done', { names: r.data.rules.map((x) => x.name).join(', ') }), ...notes].join(' ');
    create.disabled = true;
    await refresh(true);
  });
  dlg.append(el('h3', { id: 'sv-vdlg-h' }, t('sunvent.vent.dlg.title')), el('button', { type: 'button', class: 'ac-help', 'data-help': 'sunvent.ventRules', 'aria-label': t('shell.help') }, '?'),
    el('p', { class: 'hint' }, t('sunvent.vent.dlg.intro')), el('p', { class: 'hint' }, t('sunvent.dlg.positions')),
    noRain ? el('p', { class: 'ac-status warn' }, icon('warn'), el('span', {}, t('sunvent.vent.dlg.noRain'))) : null,
    el('div', { class: 'fgrid' },
      field(t('sunvent.vent.dlg.top'), top.host, 'span2', t('sunvent.vent.dlg.topHint')), field(t('sunvent.vent.dlg.bottom'), bottom.host, 'span2', t('sunvent.vent.dlg.bottomHint')),
      keys.map((k) => field(t(`sunvent.vent.dlg.pos.${k}`), pos[k], '', k === 'bottomHalf' ? t(needHalf ? 'sunvent.vent.dlg.bottomHalfNeeded' : 'sunvent.vent.dlg.bottomHalfOptional') : '')),
      check(t('sunvent.vent.dlg.opt.recheck'), recheck, t('sunvent.vent.dlg.opt.recheckHint')),
      check(t('sunvent.vent.dlg.opt.storm'), storm, stormExists ? t('sunvent.vent.dlg.opt.stormHint') : t('sunvent.dlg.opt.warnMissing')),
      noRain ? check(t('sunvent.vent.dlg.noRainOk'), noRain) : null),
    el('div', { class: 'actions' }, create, cancel), status);
  ($('#main') || document.body).append(dlg);
  dlg.showModal();
}

function ventHead() {
  const miss = data.vent.missing || [];
  $('#sv-vent-missing').replaceChildren(...(miss.length ? miss.map((k) => el('li', {}, k === 'rain' ? icon('warn', 16) : null, t(`sunvent.vent.missing.${k}`), VMISSING_LINK[k] ? [' ', link(VMISSING_LINK[k], '→')] : null)) : [el('li', {}, t('sunvent.vent.missing.none'))]));
}

function ventRefresh() {
  const ids = new Set(data.vent.items.map((a) => a.id));
  for (const [k, c] of ventCards) if (!c.draft && !ids.has(k)) { c.root.remove(); ventCards.delete(k); }
  for (const v of data.vent.items) {
    const vent = data.vent.settings.vents.find((x) => x.id === v.id) || { ...data.vent.defaults, name: v.name };
    const card = ventCards.get(v.id) || ventBuild(v.id, vent, v.id, false);
    card.vent = vent;
    ventPaint(card, v);
  }
  $('#sv-vent-empty')?.toggleAttribute('hidden', ventCards.size > 0);
  sim.sync();
  ventHead();
}

if (VENT) $('#sv-vent-add').addEventListener('click', () => {
  if (!data) return;
  ventDrafts += 1;
  const rains = entities.filter((e) => e.capability === 'rain'); // exactly one detector: use it; a saved area is never changed silently
  const card = ventBuild(`vnew-${ventDrafts}`, { ...data.vent.defaults, name: t('sunvent.vent.newName'), roomEntityId: '', rainEntityId: rains.length === 1 ? rains[0].id : null, bottomMinOutdoorC: NEW_BOTTOM_MIN_C }, '', true);
  card.root.scrollIntoView({ block: 'nearest' });
  $('#sv-vent-empty')?.toggleAttribute('hidden', true);
});

let last = 0;
async function refresh(force) {
  if (!force && Date.now() - last < 1000) return;
  last = Date.now();
  const r = await api('GET', '/api/v1/climate/sunvent');
  if (!r.ok) { say(t('sunvent.loadFailed')); return; }
  data = r.data;
  tz = data.timeZone || tz;
  if (SUN) {
    const ids = new Set(data.areas.map((a) => a.id));
    for (const [k, c] of cards) if (!c.draft && !ids.has(k)) { c.root.remove(); cards.delete(k); }
    for (const v of data.areas) {
      const area = data.settings.areas.find((x) => x.id === v.id) || { ...data.defaults, name: v.name };
      const card = cards.get(v.id) || build(v.id, area, v.id, false);
      card.area = area;
      paint(card, v);
    }
    $('#sv-empty')?.toggleAttribute('hidden', cards.size > 0);
    sim.sync();
    paintHead();
  }
  if (VENT) ventRefresh();
}

if (SUN) $('#sv-warmday').addEventListener('input', (ev) => { ev.target.dataset.touched = '1'; });
if (SUN) $('#sv-head-save').addEventListener('click', async () => {
  const w = $('#sv-warmday').valueAsNumber;
  const r = await putAll(savedAreas(), Number.isFinite(w) ? w : $('#sv-warmday').value);
  if (!r.ok) { say(failText(r)); return; }
  delete $('#sv-warmday').dataset.touched;
  say(t('sunvent.saved'));
  await refresh(true);
});
if (SUN) $('#sv-add').addEventListener('click', () => {
  if (!data) return;
  const area = { ...data.defaults, name: t('sunvent.newName'), facadeId: (data.facades[0] || {}).id || '', roomEntityId: '' };
  drafts += 1;
  const card = build(`new-${drafts}`, area, '', true);
  card.root.scrollIntoView({ block: 'nearest' });
  $('#sv-empty')?.toggleAttribute('hidden', true);
});

{
  const [e, g, v] = await Promise.all([api('GET', '/api/v1/entities'), api('GET', '/api/v1/groups'), api('GET', '/api/v1/variables')]);
  entities = ((e && e.data) || []).filter((x) => x.present);
  groups = Array.isArray(g && g.data) ? g.data : [];
  variables = Array.isArray(v && v.data) ? v.data : [];
}
await refresh(true);
setInterval(() => refresh(false), REFRESH_MS);
