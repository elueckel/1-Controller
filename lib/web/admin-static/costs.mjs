// /energy-costs (evaluation) and /tariffs (consumers, tariffs, import). textContent only (el() builds nodes); every text comes from the catalogue.
// API: GET/PUT /api/v1/costs/settings, GET/PUT /api/v1/costs/tariffs, GET/PUT /api/v1/costs/compare, GET /api/v1/costs/report?from=&to=&group=, /api/v1/costs/imports (import of old data in pieces).
import { loadLang, explain, el, api, say, emptyState, field, readColumn } from './ui.mjs';
import { toRows, fromRows, coverage, periodGaps, firstOverlap } from './costs-tou.mjs';

const $ = (s) => document.querySelector(s);
const report = $('#c-report'); // ponytail: one module for both pages; split when they stop sharing the period editor and helpers
const { t, fmtNumber } = await loadLang();
const money = (v) => (v === null || v === undefined ? '-' : `${fmtNumber(v, 2)} €`);
const kwh = (v) => `${fmtNumber(v, v < 10 ? 2 : 1)} kWh`;
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const DAYS = [1, 2, 3, 4, 5, 6, 7];

// cbuy / cfeed = the comparison tariff, edited with the same period editor
let tariffs = { buy: [], feed: [], cbuy: [], cfeed: [] };
const SIDES = ['buy', 'feed', 'cbuy', 'cfeed'];
const isFeed = (side) => side.endsWith('feed');
let settings = { consumers: [], visibleTo: 'household' };
let cands = { consumers: [], plant: [] };
const chosen = new Set();
const dirty = new Set(); // card ids of /tariffs with unsaved edits
const touched = new Set(); // edited since the running save started: stays dirty and is not redrawn over
const edited = new Set(); // period ids with unsaved edits (their summary chip, and they start open)
const periodOpen = new Map(); // period id -> open state of its fold; survives redraws

// ---- evaluation
const FLOW = Object.fromEntries(['import', 'export', 'home', 'pv', 'charge', 'discharge', 'pvToHome', 'batToHome', 'gridToBat', 'gridToHome'].map((k) => [`flow:${k}`, `costs.flow.${k}`]));
function badges(r) {
  const out = [];
  if (r.noTariff) out.push(t('costs.q.noTariff'));
  if (r.partial) out.push(t('costs.q.partial'));
  if (r.imported) out.push(t('costs.q.imported'));
  if (r.balance) out.push(t('costs.q.balance'));
  return out.join(', ');
}
function reportRow(name, r) {
  const q = new URLSearchParams({ detail: r.key, from: $('#c-from').value, to: $('#c-to').value });
  return el('tr', {}, el('th', { scope: 'row' }, name, ' ', el('a', { href: `/energy-costs?${q}#c-detail`, class: 'hint' }, t('costs.detail.link'))), el('td', {}, kwh(r.kWh)), el('td', {}, money(r.eur)), el('td', {}, money(r.realEur)), el('td', {}, money(r.poolEur)),
    el('td', {}, r.avgCt === null ? '-' : `${fmtNumber(r.avgCt, 1)} ct`),
    el('td', {}, r.zones.map((z) => `${z.zone} ${kwh(z.kWh)}`).join(' · ')), el('td', {}, badges(r)));
}
// ct values per kWh and money differences
const perKwh = (v) => (v === null || v === undefined ? '-' : `${fmtNumber(v, 1)} ct`);
const signed = (v) => (v === null || v === undefined ? '-' : `${v > 0 ? '+' : ''}${money(v)}`);
const item = (k, v) => el('li', {}, `${t(k)}: `, el('b', {}, v));
const table = (cols, rows) => el('table', { class: 'rec-table' }, el('thead', {}, el('tr', {}, cols.map((k) => el('th', { scope: 'col' }, t(k))))), el('tbody', {}, rows.map(([name, ...cells]) => el('tr', {}, el('th', { scope: 'row' }, name), cells.map((c) => el('td', {}, c))))));
const stored = (v) => (v ? t('costs.pool.now', { kwh: fmtNumber(v.kWh, 2), pv: v.pvPct, grid: v.gridPct, unk: v.unkPct, ct: v.gridCt === null ? '-' : fmtNumber(v.gridCt, 1) }) : '-');

function poolNodes(p) {
  if (!p) return [];
  return [el('h3', {}, t('costs.benefit.pool.title')),
    el('ul', {}, item('costs.benefit.pool.battery', money(p.battery)), item('costs.benefit.pool.solarLost', money(p.batteryPv)),
      el('li', {}, t('costs.benefit.pool.avg', { pool: perKwh(p.avgPoolCt), buy: perKwh(p.avgBuyCt) })), el('li', {}, t('costs.benefit.pool.stored', { a: stored(p.start), b: stored(p.end) }))),
    p.partial ? el('p', { class: 'hint' }, t('costs.benefit.pool.est')) : null,
    p.balance ? el('p', { class: 'hint' }, t('costs.benefit.unbalanced')) : null];
}

function compareNodes(c) {
  if (!c) return [];
  const cols = (first) => [first, 'costs.cmp.cur', 'costs.cmp.alt', 'costs.cmp.diff'];
  const mark = (name, flag) => (flag ? `${name} (${t('costs.q.partial')})` : name);
  const people = c.consumers.map((x) => [mark([x.room ? `${x.room} / ` : '', x.name].join(''), x.partial), money(x.cur), money(x.cmp), signed(x.diff)]);
  if (c.home) people.push([mark(t('costs.flow.home'), c.home.partial), money(c.home.cur), money(c.home.cmp), signed(c.home.diff)]);
  const b = c.battery.batToHome;
  return [el('h3', {}, t('costs.cmp.title', { name: c.name })),
    el('ul', {}, item('costs.cmp.cur', money(c.total.cur)), item('costs.cmp.alt', money(c.total.cmp)), item('costs.cmp.diff', signed(c.total.diff))),
    c.buckets.length ? table(cols('costs.cmp.col.period'), c.buckets.map((x) => [mark(x.key, x.est || x.missing), money(x.cur), money(x.cmp), signed(x.diff)])) : null,
    people.length ? [el('h4', {}, t('costs.cmp.consumers')), table(cols('costs.col.name'), people)] : null,
    b ? el('p', {}, t('costs.cmp.battery', { kwh: kwh(b.kWh), cur: money(b.poolCur), alt: money(b.poolCmp) })) : null,
    c.total.estDays ? el('p', { class: 'hint' }, t('costs.cmp.est', { n: c.total.estDays, days: c.total.days })) : null,
    c.total.missingDays ? el('p', { class: 'hint' }, t('costs.cmp.missing', { n: c.total.missingDays })) : null,
    c.spot ? el('p', { class: 'hint' }, t('costs.spot.license')) : null].flat().filter(Boolean);
}

// the chart above the table is server-rendered: take it from the page for the same period
async function loadMoney(from, to) {
  const res = await fetch(`/energy-costs?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
  if (!res.ok) return;
  const next = new DOMParser().parseFromString(await res.text(), 'text/html').querySelector('#c-money');
  if (!next) return;
  $('#c-money').replaceChildren(...next.childNodes);
  for (const c of $('#c-money').querySelectorAll('.dcharts')) c.scrollLeft = c.scrollWidth; // phones: newest first
}

async function loadReport() {
  if (!report) return;
  const from = $('#c-from').value;
  const to = $('#c-to').value;
  const group = $('#c-group').value;
  const r = await api('GET', `/api/v1/costs/report?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}${group ? `&group=${group}` : ''}`);
  const out = $('#c-out');
  if (!r.ok) { out.replaceChildren(); $('#c-money').replaceChildren(); say(explain(r.data)); return; }
  loadMoney(from, to);
  const rows = [];
  if (!r.data.hasTariff) rows.push(emptyState(t('costs.empty.noTariff'), { label: t('costs.empty.toTariffs'), href: '/tariffs#c-tariffs' }));
  const head = el('tr', {}, ['costs.col.name', 'costs.col.kwh', 'costs.col.eur', 'costs.col.real', 'costs.col.pool', 'costs.col.avg', 'costs.col.zones', 'costs.col.quality'].map((k) => el('th', { scope: 'col' }, t(k))));
  const body = [...r.data.flows.filter((f) => f.kWh > 0 || f.eur !== null).map((f) => reportRow(t(FLOW[f.key]), f)), ...r.data.consumers.map((c) => reportRow([c.room ? `${c.room} / ` : '', c.name].join(''), c))];
  if (!body.length) rows.push(el('p', { class: 'hint' }, t('costs.empty.noData')));
  else {
    rows.push(el('table', { class: 'rec-table' }, el('thead', {}, head), el('tbody', {}, body)));
    rows.push(el('p', { class: 'hint' }, t('costs.hint.real')), el('p', { class: 'hint' }, t(`costs.hint.pool.${r.data.solarValue}`)));
  }
  const d = r.data;
  const un = Object.entries(d.unpriced || {}).filter(([, v]) => v.runs.length).map(([k, v]) => `${t(`costs.flow.${k}`)} ${v.runs.slice(0, 3).map(([a, b]) => `${a}\u2013${b}`).join(', ')}${v.runs.length > 3 ? ' \u2026' : ''}`);
  if (un.length) rows.push(el('p', { class: 'hint' }, t('costs.hint.unpriced', { list: un.join('; ') })));
  if (d.base) {
    rows.push(el('h3', {}, t('costs.base.title')), el('ul', {}, item('costs.base.sum', money(d.base.eur)), item('costs.base.net', money(d.netFullEur)), item('costs.base.avg', perKwh(d.avgCtFull))),
      el('p', { class: 'hint' }, t('costs.base.report', { days: d.base.days })));
  }
  const b = r.data.benefit;
  if (b) {
    const line = (k, v) => el('li', {}, `${t(k)}: `, el('b', {}, money(v)));
    rows.push(el('h3', {}, t('costs.benefit.title')), el('ul', {}, line('costs.benefit.total', b.eur), line('costs.benefit.direct', b.direct), line('costs.benefit.battery', b.battery), line('costs.benefit.feed', b.feed)),
      el('p', { class: 'hint' }, t(b.balance ? 'costs.benefit.unbalanced' : 'costs.benefit.hint')));
  }
  rows.push(...poolNodes(r.data.pool).filter(Boolean), ...compareNodes(r.data.compare));
  out.replaceChildren(...rows);
}

// ---- consumers
const ACC = { counter: 'costs.acc.counter', power: 'costs.acc.power', powerChange: 'costs.acc.powerChange', cloud: 'costs.acc.cloud', none: 'costs.acc.none' };
function drawConsumers() {
  const list = $('#c-list');
  if (!cands.consumers.length) { list.replaceChildren(emptyState(t('costs.empty.noCandidates'))); return; }
  const byRoom = new Map();
  for (const c of cands.consumers) byRoom.set(c.room || t('costs.noRoom'), [...(byRoom.get(c.room || t('costs.noRoom')) || []), c]);
  const groups = [...byRoom.entries()].map(([room, items]) => el('div', { class: 'fsec' }, el('h3', {}, room),
    items.map((c) => {
      const box = el('input', { type: 'checkbox', 'data-id': c.id });
      box.checked = chosen.has(c.id);
      box.addEventListener('change', () => { if (box.checked) chosen.add(c.id); else chosen.delete(c.id); });
      return el('p', { class: 'field field-inline' }, box, ' ', el('span', {}, `${c.name} - ${t(ACC[c.accuracy])}`));
    })));
  const plant = cands.plant.length ? el('details', { class: 'ac-adv' }, el('summary', {}, t('costs.plant')), el('p', { class: 'hint' }, t('costs.plant.hint')), el('ul', {}, cands.plant.map((p) => el('li', {}, p.name)))) : null;
  list.replaceChildren(...groups, plant);
}
async function saveConsumers() {
  const r = await api('PUT', '/api/v1/costs/settings', { consumers: [...chosen].map((id) => ({ id })), visibleTo: $('#c-visible').value, ...($('#c-hp') ? { heatPumpInHome: $('#c-hp').checked } : {}) });
  if (!r.ok) return explain(r.data);
  settings = r.data.settings; cands = r.data.candidates; drawConsumers();
  return null;
}

// ---- battery pool
function drawPool(s, info) {
  $('#p-eff').value = s.battery.efficiencyPct;
  $('#p-cap').value = s.battery.capacityKWh ?? '';
  $('#p-solar').value = s.solarValue;
  const lines = [info.measuredPct === null ? null : t('costs.pool.measured', { pct: info.measuredPct }), info.now ? stored(info.now) : null];
  $('#p-info').replaceChildren(...lines.filter(Boolean).map((x) => el('li', {}, x)));
}
async function savePool() {
  const cap = $('#p-cap').value;
  const r = await api('PUT', '/api/v1/costs/settings', { battery: { efficiencyPct: Number($('#p-eff').value), capacityKWh: cap === '' ? null : Number(cap) }, solarValue: $('#p-solar').value });
  if (!r.ok) return explain(r.data);
  settings = r.data.settings;
  const s = await api('GET', '/api/v1/costs/settings');
  if (s.ok && !touched.has('c-pool')) drawPool(s.data.settings, s.data.pool);
  return null;
}

// ---- billing period of the cost page
function drawBilling(b) {
  $('#b-day').value = b.day;
  $('#b-prepay').value = b.prepayEur ?? '';
}
async function saveBilling() {
  const prepay = $('#b-prepay').value;
  const r = await api('PUT', '/api/v1/costs/settings', { billing: { day: Number($('#b-day').value), prepayEur: prepay === '' ? null : Number(prepay) } });
  if (!r.ok) return explain(r.data);
  settings = r.data.settings;
  if (!touched.has('c-billing')) drawBilling(settings.billing);
  return null;
}

// ---- car vs. petrol
function drawCar(c) {
  $('#car-ev').value = c.kwhPer100;
  $('#car-fuel').value = c.fuel;
  $('#car-l').value = c.lPer100;
  $('#car-price').value = c.fuelEur ?? '';
}
async function saveCar() {
  const price = $('#car-price').value;
  const r = await api('PUT', '/api/v1/costs/settings', { car: { kwhPer100: Number($('#car-ev').value), fuel: $('#car-fuel').value, lPer100: Number($('#car-l').value), fuelEur: price === '' ? null : Number(price) } });
  if (!r.ok) return explain(r.data);
  settings = r.data.settings;
  if (!touched.has('c-car')) drawCar(settings.car);
  return null;
}

// ---- tariffs
const inp = (type, value, on, attrs = {}) => { const i = el('input', { type, ...attrs }); i.value = value ?? ''; i.addEventListener('change', () => on(i.value)); return i; };
const nameOf = (side, i) => `${t(`costs.side.${side}`)} ${i + 1}`;

// tou periods are edited as rows (costs-tou.mjs); touRows holds the editor state per period id, p.zones/defaultZone/windows follow only after an edit
const touRows = new Map();
const rowsOf = (p) => { if (!touRows.has(p.id)) touRows.set(p.id, toRows(p)); return touRows.get(p.id); };
function applyRows(p) {
  const st = rowsOf(p);
  const r = fromRows(st.rows, st.restCt, p.zones);
  if (r.error) { st.error = r; return; }
  st.error = null;
  p.zones = r.zones; p.defaultZone = r.defaultZone; p.windows = r.windows;
}
const showRest = (st, cov) => !st.rows.length || !cov.full;
const dayName = (days) => (days.length === 7 ? t('costs.rows.allDays') : days.map((d) => t(`costs.day.${d}`)).join(' '));
function covNodes(st) {
  const cov = coverage(st.rows);
  const out = [];
  if (cov.full) out.push(el('p', { class: 'hint' }, t('costs.rows.full')));
  else if (st.rows.length) {
    const list = cov.gaps.map((g) => `${cov.gaps.length === 1 && g.days.length === 7 ? '' : `${dayName(g.days)}: `}${g.runs.map((x) => `${x.from}-${x.to}`).join(', ')}`).join('; ');
    out.push(el('p', { class: 'hint' }, t('costs.rows.gaps', { h: fmtNumber(cov.hours, 2), list })));
  }
  if (cov.byMonth) out.push(el('p', { class: 'hint' }, t('costs.rows.byMonth')));
  for (const [a, b] of cov.overlaps) out.push(el('p', { class: 'hint' }, t('costs.rows.overlap', { a: a + 1, b: b + 1 })));
  if (st.error) out.push(el('p', { role: 'alert' }, t(st.error.error, st.error.vars)));
  return out;
}
// a value changed: recompute; only the status line is redrawn (focus stays), a different rest-price visibility needs the whole card
function changed(p) {
  const st = rowsOf(p);
  applyRows(p);
  if (showRest(st, coverage(st.rows)) !== st.shown) { drawTariffs(); return; }
  const box = document.querySelector(`[data-cov="${p.id}"]`);
  if (box) box.replaceChildren(...covNodes(st));
  const names = document.querySelector(`[data-levels="${p.id}"]`);
  if (names) names.replaceChildren(...levelFields(p));
}
// one name per price level (Niedrig / Standard / Hoch ...); empty = the price. fromRows keeps a name as long as its price stays.
function levelFields(p) {
  return (p.zones || []).map((z) => {
    const auto = `${z.ct} ct`;
    return field(t('costs.rows.level', { ct: fmtNumber(z.ct, 2) }), inp('text', z.name === auto ? '' : z.name, (v) => { z.name = v.trim() || auto; }, { maxlength: 60, placeholder: auto }));
  });
}

function rowsEditor(p) {
  const st = rowsOf(p);
  const cov = coverage(st.rows);
  st.shown = showRest(st, cov);
  const lines = st.rows.map((r, k) => {
    const sum = el('summary', {}, '');
    const label = () => { const mo = r.months ? ` · ${r.months.map((m) => t(`app.month.${m - 1}`)).join(' ')}` : ''; sum.replaceChildren(`${dayName(r.days)}${mo}`); };
    label();
    const days = DAYS.map((d) => { const c = el('input', { type: 'checkbox' }); c.checked = r.days.includes(d); c.addEventListener('change', () => { r.days = DAYS.filter((x) => (x === d ? c.checked : r.days.includes(x))); label(); changed(p); }); return el('label', { class: 'field-inline' }, c, ' ', t(`costs.day.${d}`)); });
    const months = Array.from({ length: 12 }, (_, i) => i + 1).map((m) => {
      const c = el('input', { type: 'checkbox' });
      c.checked = Boolean(r.months && r.months.includes(m));
      c.addEventListener('change', () => {
        const list = Array.from({ length: 12 }, (_, i) => i + 1).filter((x) => (x === m ? c.checked : Boolean(r.months && r.months.includes(x))));
        if (list.length === 0 || list.length === 12) delete r.months; else r.months = list;
        label(); changed(p);
      });
      return el('label', { class: 'field-inline' }, c, ' ', t(`app.month.${m - 1}`));
    });
    return el('div', { class: 'tou-row' },
      field(t('costs.win.from'), inp('time', r.from, (v) => { r.from = v; changed(p); }, { step: 900 })),
      field(t('costs.win.to'), inp('time', r.to, (v) => { r.to = v; changed(p); }, { step: 900 })),
      field(t('costs.zone.ct'), inp('number', r.ct, (v) => { r.ct = v === '' ? null : Number(v); changed(p); }, { step: '0.01' }), '', ''),
      el('details', { class: 'ac-adv tou-days' }, sum, el('div', { class: 'actions' }, days), el('div', { class: 'actions' }, months), el('p', { class: 'hint' }, t('costs.rows.monthsHint'))),
      el('button', { type: 'button', class: 'tou-del', 'data-act': 'row-del', 'data-p': p.id, 'data-k': k, 'aria-label': t('costs.rows.remove'), title: t('costs.rows.remove') }, '\u2715'));
  });
  const rest = st.shown ? el('div', { class: 'fgrid' }, field(t('costs.rows.rest'), inp('number', st.restCt, (v) => { st.restCt = v === '' ? null : Number(v); changed(p); }, { step: '0.01' }), '', t('costs.rows.restHint'))) : null;
  const holi = el('input', { type: 'checkbox' });
  holi.checked = Boolean(p.holidaysAsSunday);
  holi.addEventListener('change', () => { p.holidaysAsSunday = holi.checked; });
  return el('div', {}, el('h4', {}, t('costs.rows.title')), el('p', { class: 'hint' }, t('costs.rows.hint')), el('div', { class: 'tou-rows' }, lines),
    el('div', { class: 'actions' }, el('button', { type: 'button', 'data-act': 'row-add', 'data-p': p.id, disabled: st.rows.length >= 48 }, t('costs.rows.add'))),
    rest, el('div', { class: 'tou-status', 'data-cov': p.id }, covNodes(st)),
    el('p', { class: 'hint' }, t('costs.rows.levelsHint')), el('div', { class: 'fgrid', 'data-levels': p.id }, levelFields(p)),
    el('p', { class: 'field field-inline' }, holi, ' ', t('costs.holidays')));
}

// exchange price kind: net price per slot comes from imported price series; no call to the outside
function spotFields(side, p) {
  const num = (key, label, hint) => field(t(label), inp('number', p.spot[key], (v) => { p.spot[key] = Number(v); }, { step: '0.01' }), '', hint ? t(hint) : '');
  return [num('adderNetCt', 'costs.spot.adder', 'costs.spot.adderHint'), !isFeed(side) ? num('vatPct', 'costs.spot.vat') : num('factor', 'costs.spot.factor'), num('fallbackCt', 'costs.spot.fallback', 'costs.spot.fallbackHint'), el('p', { class: 'hint span-all' }, t('costs.spot.hint'))];
}
function zeroNeg(p) {
  const c = el('input', { type: 'checkbox' });
  c.checked = Boolean(p.zeroWhenNegative);
  c.addEventListener('change', () => { if (c.checked) p.zeroWhenNegative = true; else delete p.zeroWhenNegative; });
  return el('label', { class: 'field field-inline span-all' }, c, ' ', t('costs.spot.zeroNeg'));
}

// standing charge (Grundpreis), buy side only; stored in euro, "ct per day" is converted on input
function baseFields(p) {
  const unit = el('select', {}, ['ctDay', 'month', 'year'].map((k) => el('option', { value: k }, t(`costs.base.per.${k}`))));
  unit.value = p.base ? (p.base.per === 'day' ? 'ctDay' : p.base.per) : p.basePer || 'month';
  const amount = el('input', { type: 'number', min: 0, step: '0.01' });
  amount.value = p.base ? (p.base.per === 'day' ? Math.round(p.base.eur * 10000) / 100 : p.base.eur) : '';
  const apply = () => {
    p.basePer = unit.value; // remembered while the amount is still empty; not sent (savePeriods)
    if (amount.value === '') delete p.base;
    else p.base = unit.value === 'ctDay' ? { eur: Number(amount.value) / 100, per: 'day' } : { eur: Number(amount.value), per: unit.value };
  };
  amount.addEventListener('change', apply);
  unit.addEventListener('change', apply);
  return [field(t('costs.base.amount'), amount, '', t('costs.base.hint')), field(t('costs.base.unit'), unit)];
}

function periodEditor(side, p, i) {
  const kind = el('select', {}, ['fixed', 'tou', 'spot'].map((k) => el('option', { value: k, selected: p.kind === k }, t(`costs.kind.${k}`))));
  kind.addEventListener('change', () => {
    p.kind = kind.value;
    touRows.delete(p.id);
    for (const k of ['zones', 'defaultZone', 'windows', 'holidaysAsSunday', 'spot']) delete p[k];
    if (p.kind === 'fixed') p.ct = p.ct ?? 0;
    else if (p.kind === 'spot') { delete p.ct; p.spot = !isFeed(side) ? { adderNetCt: 0, vatPct: 19, fallbackCt: 30 } : { adderNetCt: 0, factor: 1, fallbackCt: 0 }; } else { delete p.ct; p.zones = [{ id: 'Z1', name: t('costs.zone.default.name'), ct: 0 }]; p.defaultZone = 'Z1'; p.windows = []; }
    if (p.kind === 'tou') delete p.zeroWhenNegative;
    drawTariffs();
  });
  const title = el('h3', {}, p.name || nameOf(side, i));
  const info = el('span', { class: 'hint' }, periodInfo(p));
  const sum = el('summary', {}, title, info, el('span', { class: 'badge unsaved', 'data-pdirty': true, hidden: !edited.has(p.id) }, t('costs.fold.unsaved')));
  const today = ymd(new Date());
  const node = el('details', { class: 'fsec c-period', 'data-period': p.id, open: periodOpen.has(p.id) ? periodOpen.get(p.id) : !p.to || (p.from <= today && today < p.to) || edited.has(p.id) }, sum,
    el('div', { class: 'fgrid' },
      field(t('costs.field.name'), inp('text', p.name, (v) => { p.name = v; }, { maxlength: 60 })),
      field(t('costs.field.validFrom'), inp('date', p.from, (v) => { p.from = v; follow(side, p); })),
      field(t('costs.field.validTo'), inp('date', p.to, (v) => { p.to = v || null; }, { 'data-to': true }), '', t('costs.hint.validTo')),
      field(t('costs.field.kind'), kind),
      p.kind === 'fixed' ? field(t('costs.field.ct'), inp('number', p.ct, (v) => { p.ct = Number(v); }, { step: '0.01' }), '', t('costs.hint.ct')) : null,
      p.kind === 'spot' ? spotFields(side, p) : null,
      isFeed(side) ? null : baseFields(p),
      isFeed(side) && p.kind !== 'tou' ? zeroNeg(p) : null),
    p.kind === 'tou' ? rowsEditor(p) : null,
    el('div', { class: 'actions' }, el('button', { type: 'button', 'data-act': 'period-del', 'data-p': p.id, 'data-side': side }, t('costs.tariff.remove'))));
  node.addEventListener('toggle', () => periodOpen.set(p.id, node.open));
  node.addEventListener('change', () => { title.textContent = p.name || nameOf(side, i); info.textContent = periodInfo(p); paintGaps(side); });
  return node;
}
// summary line of a closed period: range, kind, price
function periodInfo(p) {
  const range = t(p.to ? 'costs.period.range' : 'costs.period.rangeOpen', { from: p.from || '?', to: p.to });
  const price = p.kind === 'fixed' ? `${fmtNumber(p.ct ?? 0, 2)} ct` : p.kind === 'tou' ? t('costs.period.levels', { n: (p.zones || []).length }) : '';
  return [range, t(`costs.kind.${p.kind}`), price].filter(Boolean).join(' \u00b7 ');
}
// the end of the previous period follows the start of the one added after it; a period dated back gives the old one its open end again
function follow(side, p) {
  const prev = p.endsPrev && tariffs[side].find((x) => x.id === p.endsPrev);
  if (!prev || !p.from) return;
  prev.to = p.from > prev.from ? p.from : null;
  const box = document.querySelector(`[data-period="${prev.id}"] [data-to]`);
  if (box) { box.value = prev.to || ''; box.dispatchEvent(new Event('change', { bubbles: true })); } // marks it dirty; no redraw here: date parts fire change while typing
}
const gapText = (side) => periodGaps(tariffs[side]).map(([a, b]) => (a === b ? a : `${a} \u2013 ${b}`)).join(', ');
function paintGaps(side) {
  const box = document.querySelector(`[data-gaps="${side}"]`);
  if (!box) return;
  const g = gapText(side);
  box.textContent = g ? t('costs.tariff.gaps', { list: g }) : '';
  box.hidden = !g;
}
const openPeriod = (id) => { periodOpen.set(id, true); const d = document.querySelector(`[data-period="${id}"]`); if (d) d.open = true; };

function drawTariffs(sides = SIDES) {
  for (const side of sides) {
    const box = $(`#c-${side}`);
    box.replaceChildren(...(tariffs[side].length ? tariffs[side].map((p, i) => periodEditor(side, p, i)) : [emptyState(t(side === 'cfeed' ? 'costs.empty.cfeed' : 'costs.empty.noPeriods'))]), el('p', { class: 'hint', 'data-gaps': side }));
    paintGaps(side);
  }
}
const find = (id) => { for (const side of SIDES) { const p = tariffs[side].find((x) => x.id === id); if (p) return p; } return null; };

function addPeriod(side) {
  const today = ymd(new Date());
  const open = tariffs[side].find((p) => p.to === null && p.from < today);
  if (open) open.to = today; // the previous open period ends where the new one starts; visible before saving
  const id = `p${Date.now().toString(36)}`;
  tariffs[side].push({ id, name: '', from: today, to: null, kind: 'fixed', ct: 0, ...(open ? { endsPrev: open.id } : {}) });
  for (const x of [open && open.id, id]) if (x) { edited.add(x); periodOpen.set(x, true); }
  drawTariffs();
}
// saves the two editor lists `sides` as {buy, feed} to url; the other card keeps its unsaved state
async function savePeriods(card, url, sides) {
  for (const side of sides) for (const p of tariffs[side]) { const st = p.kind === 'tou' ? touRows.get(p.id) : null; if (st && st.error) { openPeriod(p.id); return t(st.error.error, st.error.vars); } }
  for (const side of sides) {
    const o = firstOverlap(tariffs[side]);
    if (!o) continue;
    for (const x of o) openPeriod(x.id);
    const nm = (x) => x.name || nameOf(side, tariffs[side].indexOf(x));
    return t('costs.tariff.overlap', { a: nm(o[0]), b: nm(o[1]) });
  }
  const clean = ({ basePer, endsPrev, ...p }) => ({ ...p, name: p.name || t('costs.tariff.unnamed') });
  const r = await api('PUT', url, { buy: tariffs[sides[0]].map(clean), feed: tariffs[sides[1]].map(clean) });
  if (!r.ok) return explain(r.data);
  if (touched.has(card)) return null;
  for (const side of sides) for (const p of tariffs[side]) { touRows.delete(p.id); edited.delete(p.id); }
  setPeriods(sides, r.data.tariffs);
  return null;
}
function setPeriods([a, b], data) { tariffs[a] = data.buy; tariffs[b] = data.feed; drawTariffs([a, b]); }
const saveTariffs = () => savePeriods('c-tariffs', '/api/v1/costs/tariffs', ['buy', 'feed']);
const saveCompare = () => savePeriods('c-compare', '/api/v1/costs/compare', ['cbuy', 'cfeed']);

// ---- import of old data: the file is read here, cut at line ends into pieces below the 64 KB body limit and sent one by one; the server parses every piece again
const PIECE = 30000;
const UNITS = { energy: ['kwh', 'wh', 'w', 'kw', 'counter_kwh'], price: ['eur_mwh', 'ct_kwh', 'eur_kwh'] };
const FLOWS = ['pv', 'import', 'export', 'charge', 'discharge', 'home', 'car'];
let picked = null; // { text, format: 'csv'|'energycharts', ec }
const sel = (id) => $(`#${id}`);
const fillSelect = (box, items, keep) => { const old = keep ? box.value : ''; box.replaceChildren(...items.map(([v, label]) => el('option', { value: v }, label))); if (old && items.some(([v]) => v === old)) box.value = old; };

function importForm() {
  const kind = sel('i-kind').value;
  const csv = !picked || picked.format === 'csv';
  fillSelect(sel('i-unit'), UNITS[kind].map((u) => [u, t(`costs.unit.${u}`)]), true);
  fillSelect(sel('i-target'), kind === 'price' ? [['price', t('costs.imp.target.price')]] : [...FLOWS.map((f) => [`flow:${f}`, t(`costs.flow.${f}`)]), ...settings.consumers.map((c) => { const x = cands.consumers.find((k) => k.id === c.id); return [`c:${c.id}`, x ? `${x.room ? `${x.room} / ` : ''}${x.name}` : c.id]; })], true);
  const day = sel('i-interval').querySelector('option[value="day"]');
  day.disabled = kind === 'price';
  if (kind === 'price' && sel('i-interval').value === 'day') sel('i-interval').value = '60';
  for (const id of ['i-timecol', 'i-valuecol', 'i-header', 'i-unit']) sel(id).closest('label').hidden = !csv && id !== 'i-unit';
  sel('i-unit').disabled = !csv;
  sel('i-upload').disabled = !picked || (csv && (sel('i-timecol').value === '' || sel('i-valuecol').value === ''));
}

async function pickFile() {
  const f = sel('i-file').files[0];
  picked = null;
  sel('i-detected').textContent = '';
  if (!f) { importForm(); return; }
  if (f.size > 8 * 1024 * 1024) { say(t('costs.imp.tooBig')); importForm(); return; }
  const text = await f.text();
  if (/\.json$/i.test(f.name) || /^\s*[{[]/.test(text)) {
    let j = null;
    try { j = JSON.parse(text); } catch { /* shown below */ }
    if (!j || !Array.isArray(j.unix_seconds) || !Array.isArray(j.price)) { say(t('costs.imp.badJson')); importForm(); return; }
    picked = { text, format: 'energycharts', ec: j };
    sel('i-kind').value = 'price';
    sel('i-unit').value = 'eur_mwh';
    sel('i-interval').value = j.unix_seconds.length > 1 && j.unix_seconds[1] - j.unix_seconds[0] >= 3600 ? '60' : '15';
    sel('i-detected').textContent = t('costs.imp.detectedJson', { n: j.unix_seconds.length });
  } else {
    const head = text.slice(0, 6000).replace(/[^\n]*$/, '') || text.slice(0, 6000);
    const r = await api('POST', '/api/v1/costs/imports/detect', { text: head });
    if (!r.ok) { say(explain(r.data)); importForm(); return; }
    picked = { text, format: 'csv', det: r.data };
    const cols = r.data.columns.map((c, i) => [String(i), `${i + 1}: ${c}`]);
    fillSelect(sel('i-timecol'), [['', '-'], ...cols]);
    fillSelect(sel('i-valuecol'), [['', '-'], ...cols]);
    if (r.data.timeCol !== null) sel('i-timecol').value = String(r.data.timeCol);
    if (r.data.valueCol !== null) sel('i-valuecol').value = String(r.data.valueCol);
    sel('i-header').checked = r.data.header;
    const guess = r.data.unit;
    if (guess) { sel('i-kind').value = UNITS.price.includes(guess) ? 'price' : 'energy'; importForm(); sel('i-unit').value = guess; }
    sel('i-detected').textContent = t('costs.imp.detected', { delim: r.data.delimiter === '\t' ? 'Tab' : r.data.delimiter, sample: r.data.sample.slice(0, 2).map((x) => x.join(' | ')).join('  //  ') });
  }
  importForm();
}

async function sha256(text) {
  if (!globalThis.crypto || !crypto.subtle) return undefined; // plain http: no hash, no duplicate hint
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// pieces of whole lines, each at most PIECE bytes
function pieces(text) {
  const enc = new TextEncoder();
  const out = [];
  let cur = []; let size = 0;
  for (const line of text.split(/\r?\n/)) {
    const n = enc.encode(line).length + 1;
    if (size + n > PIECE && cur.length) { out.push(cur.join('\n')); cur = []; size = 0; }
    cur.push(line); size += n;
  }
  if (cur.length) out.push(cur.join('\n'));
  return out;
}

async function upload() {
  const kind = sel('i-kind').value;
  const ec = picked.format === 'energycharts';
  const body = { kind, target: sel('i-target').value, format: ec ? 'energycharts' : 'csv', unit: sel('i-unit').value, interval: sel('i-interval').value === 'day' ? 'day' : Number(sel('i-interval').value), stamp: sel('i-stamp').value, mode: sel('i-mode').value, name: sel('i-name').value };
  if (!ec) Object.assign(body, { delimiter: picked.det.delimiter, timeCol: Number(sel('i-timecol').value), valueCol: Number(sel('i-valuecol').value), header: sel('i-header').checked, ...(picked.det.timeCol2 !== null && Number(sel('i-timecol').value) === picked.det.timeCol ? { timeCol2: picked.det.timeCol2 } : {}) });
  const hash = await sha256(picked.text);
  if (hash) body.sha256 = hash;
  sel('i-upload').disabled = true;
  const c = await api('POST', '/api/v1/costs/imports', body);
  if (!c.ok) { say(explain(c.data)); importForm(); return; }
  const id = c.data.id;
  if (c.data.alreadyImportedAt) say(t('costs.imp.dup', { when: new Date(c.data.alreadyImportedAt).toLocaleString() }));
  const list = ec ? Array.from({ length: Math.ceil(picked.ec.unix_seconds.length / 2000) }, (_, k) => ({ data: { unix_seconds: picked.ec.unix_seconds.slice(k * 2000, k * 2000 + 2000), price: picked.ec.price.slice(k * 2000, k * 2000 + 2000) } })) : pieces(picked.text).map((text) => ({ text }));
  let last = null;
  for (let seq = 0; seq < list.length; seq += 1) {
    sel('i-progress').textContent = t('costs.imp.progress', { n: seq + 1, of: list.length });
    const r = await api('POST', `/api/v1/costs/imports/${id}/chunk`, { seq, ...list[seq] });
    if (!r.ok) { say(explain(r.data)); await api('DELETE', `/api/v1/costs/imports/${id}`); sel('i-progress').textContent = ''; loadImports(); importForm(); return; }
    last = r.data;
  }
  sel('i-progress').textContent = '';
  say(t('costs.imp.ready'));
  showPreview(last || (await api('GET', `/api/v1/costs/imports/${id}`)).data);
  loadImports();
  importForm();
}

const when = (ms) => (ms ? new Date(ms).toLocaleString() : '-');
const day = (sec) => (sec === null || sec === undefined ? '-' : new Date(sec * 1000).toLocaleDateString());
function summary(p) {
  const rows = [[t('costs.imp.lines'), `${p.lines}`], [t('costs.imp.rejected'), `${p.rejected}`], [t('costs.imp.range'), `${day(p.from)} - ${day(p.to)}`],
    p.kind === 'energy' ? [t('costs.imp.sum'), kwh(p.sumKWh || 0)] : [t('costs.imp.avg'), p.avgCt === null ? '-' : `${fmtNumber(p.avgCt, 2)} ct/kWh`],
    [t('costs.imp.overlap'), `${p.overlap}`], [t('costs.imp.mode'), t(`costs.imp.mode.${p.mode}`)]];
  return [el('ul', {}, rows.map(([k, v]) => el('li', {}, `${k}: `, el('b', {}, v)))), p.approx && p.kind === 'energy' ? el('p', { class: 'hint' }, t('costs.imp.approx')) : null,
    p.reasons.length ? el('details', { class: 'ac-adv' }, el('summary', {}, t('costs.imp.reasons', { n: p.rejected })), el('ul', {}, p.reasons.map((x) => el('li', {}, `${t('costs.imp.line', { n: x.line })}: ${x.reason}`)))) : null];
}
function showPreview(p) {
  if (!p || p.state !== 'open') { sel('i-preview').replaceChildren(); return; }
  sel('i-preview').replaceChildren(el('div', { class: 'fsec' }, el('h3', {}, t('costs.imp.preview')), summary(p),
    el('div', { class: 'actions' }, el('button', { type: 'button', 'data-act': 'imp-apply', 'data-id': p.id }, t('costs.imp.apply')), el('button', { type: 'button', 'data-act': 'imp-discard', 'data-id': p.id }, t('costs.imp.discard')))));
}
async function loadImports() {
  const r = await api('GET', '/api/v1/costs/imports');
  if (!r.ok) { say(explain(r.data)); return; }
  const open = r.data.imports.find((x) => x.state === 'open');
  if (open && !sel('i-preview').firstChild) showPreview(open);
  const card = (p) => {
    const title = p.name || t(`costs.imp.kind.${p.kind}`);
    const info = [p.target, `${day(p.from)} - ${day(p.to)}`, `${p.lines} ${t('costs.imp.lines')}`, when(p.doneAt || p.createdAt)].join(' · ');
    const btn = p.state === 'done' ? el('button', { type: 'button', 'data-act': 'imp-undo', 'data-id': p.id }, t('costs.imp.undo')) : el('button', { type: 'button', 'data-act': 'imp-discard', 'data-id': p.id }, t('costs.imp.discard'));
    return el('div', { class: 'fsec' }, el('h4', {}, title, ' - ', t(`costs.imp.state.${p.state}`)), el('p', { class: 'hint' }, info), el('div', { class: 'actions' }, btn));
  };
  sel('i-list').replaceChildren(...(r.data.imports.length ? r.data.imports.map(card) : [emptyState(t('costs.imp.empty'))]));
}
async function impAct(act, id) {
  if (act === 'imp-apply') {
    const r = await api('POST', `/api/v1/costs/imports/${id}/finish`);
    if (r.ok) { say(t('costs.imp.applied')); sel('i-preview').replaceChildren(); loadReport(); } else say(explain(r.data));
  } else {
    if (!window.confirm(t(act === 'imp-undo' ? 'costs.imp.confirmUndo' : 'costs.imp.confirmDiscard'))) return;
    const r = await api('DELETE', `/api/v1/costs/imports/${id}`, act === 'imp-undo' ? { confirm: true } : {});
    if (r.ok) { say(t(act === 'imp-undo' ? 'costs.imp.undone' : 'costs.imp.discarded')); sel('i-preview').replaceChildren(); loadReport(); } else say(explain(r.data));
  }
  loadImports();
}
sel('i-file')?.addEventListener('change', pickFile);
for (const id of ['i-kind', 'i-timecol', 'i-valuecol']) sel(id)?.addEventListener('change', importForm);

// ---- automatic exchange price (opt-in, off by default)
async function loadSpot() {
  const r = await api('GET', '/api/v1/costs/spot');
  if (!r.ok) { say(explain(r.data)); return; }
  const d = r.data;
  const keep = touched.has('c-spot');
  fillSelect(sel('s-zone'), d.zones.map((z) => [z, z]), keep);
  if (!keep) { sel('s-enabled').checked = d.enabled; sel('s-zone').value = d.zone; }
  const cov = (b) => t(b ? 'costs.spot.yes' : 'costs.spot.no');
  const rows = [
    [t('costs.spot.state'), !d.enabled ? t('costs.spot.state.off') : !d.hasSpotTariff ? t('costs.spot.state.noTariff') : d.ok === false ? t('costs.spot.state.failed', { code: t(`costs.spot.err.${d.code}`) }) : d.ok ? t('costs.spot.state.ok') : t('costs.spot.state.waiting')],
    [t('costs.spot.last'), when(d.lastAt)], [t('costs.spot.next'), d.ok === false ? when(d.nextAt) : '-'],
    [t('costs.spot.today'), cov(d.coverage.today)], [t('costs.spot.tomorrow'), cov(d.coverage.tomorrow)],
    [t('costs.spot.until'), day(d.coverage.until)], [t('costs.spot.calls'), `${d.callsToday} / ${d.maxPerDay}`]];
  sel('s-status').replaceChildren(...rows.map(([k, v]) => el('li', {}, `${k}: `, el('b', {}, v))));
}
async function saveSpot() {
  const r = await api('PUT', '/api/v1/costs/spot', { enabled: sel('s-enabled').checked, zone: sel('s-zone').value });
  if (!r.ok) return explain(r.data);
  await loadSpot();
  return null;
}
async function spotFetch() {
  if (dirty.has('c-spot')) { say(t('costs.spot.saveFirst')); return; } // the call would use the stored switch and zone
  touched.delete('c-spot');
  const r = await api('POST', '/api/v1/costs/spot/fetch', {});
  if (!r.ok) say(String(r.data.code || '').startsWith('costs.spot.') ? t(`costs.spot.no.${r.data.code.slice(11)}`) : explain(r.data));
  else say(r.data.ok ? t('costs.spot.fetched') : t('costs.spot.fetchFailed', { code: t(`costs.spot.err.${r.data.code}`) }));
  loadSpot();
}

// ---- folding cards of /tariffs: open when it needs attention, the URL hash points at it, or it was left open (localStorage, per card); else the server default
const FOLD = 'ac.tariffs.fold.';
const store = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch { /* private mode: no memory */ } return null; };
const hashCard = () => (/^#c-[a-z]+$/.test(location.hash) ? location.hash.slice(1) : '');
function initFolds() {
  for (const d of document.querySelectorAll('section.card > details[data-fold]')) {
    const id = d.parentElement.id;
    const saved = store(FOLD + id);
    d.open = d.hasAttribute('data-attn') || id === hashCard() || (saved === null ? d.open : saved === '1');
    d.addEventListener('toggle', () => store(FOLD + id, d.open ? '1' : '0'));
  }
  const goto = () => { const d = document.querySelector(`#${hashCard() || 'none'} > details[data-fold]`); if (d) { d.open = true; d.parentElement.scrollIntoView(); } };
  addEventListener('hashchange', goto);
  if (hashCard()) goto();
}

// ---- one save bar for /tariffs: only the edited cards are saved, in page order
const SAVERS = { 'c-consumers': saveConsumers, 'c-pool': savePool, 'c-tariffs': saveTariffs, 'c-billing': saveBilling, 'c-car': saveCar, 'c-compare': saveCompare, 'c-spot': saveSpot };
const heading = (id) => $(`#${id} h2`).textContent;
const unsaved = () => Object.keys(SAVERS).filter((id) => dirty.has(id));
function updateBar() {
  $('#c-savebar').hidden = !dirty.size;
  const text = dirty.size ? t('costs.unsaved', { list: unsaved().map(heading).join(', ') }) : '';
  if ($('#c-dirty').textContent !== text) $('#c-dirty').textContent = text;
  for (const id of Object.keys(SAVERS)) { const chip = $(`#${id} [data-dirty]`); if (chip) chip.hidden = !dirty.has(id); }
}
function mark(node) {
  const id = node.closest('section.card')?.id;
  if (!SAVERS[id]) return;
  dirty.add(id);
  touched.add(id);
  const per = node.closest('[data-period]');
  if (per) { edited.add(per.dataset.period); per.querySelector('[data-pdirty]').hidden = false; }
  updateBar();
}
// capture phase: the kind select redraws its card and detaches itself before the event could bubble up
for (const type of ['input', 'change']) document.addEventListener(type, (e) => mark(e.target), true);
addEventListener('beforeunload', (ev) => { if (dirty.size) { ev.preventDefault(); ev.returnValue = ''; } });
async function saveAll(button) {
  button.disabled = true;
  touched.clear();
  const failed = [];
  for (const id of unsaved()) {
    const error = await SAVERS[id]().catch((e) => e.message);
    if (error) { failed.push(`${heading(id)}: ${error}`); const f = $(`#${id} details[data-fold]`); if (f) f.open = true; }
    else if (!touched.has(id)) dirty.delete(id);
    updateBar();
  }
  button.disabled = false;
  say(failed.length ? t('costs.saveFailed', { list: failed.join(' · ').replace(/\.$/, '') }) : t('costs.saved'));
  if (failed.length) $('#msg').scrollIntoView({ block: 'nearest' }); // the bar is sticky, the message is at the end of the page
}

document.addEventListener('click', (e) => readColumn(e, t('dboard.money.viewDay')));
document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  const p = b.dataset.p ? find(b.dataset.p) : null;
  if (/^(add-|row-|period-del$)/.test(act)) mark(b); // edits made by button; before acting, the redraw detaches b
  if (act === 'show') loadReport();
  else if (act === 'save-all') saveAll(b);
  else if (act === 'spot-fetch') spotFetch();
  else if (act === 'imp-upload') upload();
  else if (act.startsWith('imp-') && b.dataset.id) impAct(act, Number(b.dataset.id));
  else if (act === 'month' || act === 'year') {
    const n = new Date();
    $('#c-from').value = ymd(new Date(n.getFullYear(), act === 'month' ? n.getMonth() : 0, 1));
    $('#c-to').value = ymd(n);
    loadReport();
  } else if (act.startsWith('add-')) addPeriod(act.slice(4));
  else if (act === 'period-del') {
    const list = tariffs[b.dataset.side];
    const gone = list.find((x) => x.id === b.dataset.p);
    const prev = gone && gone.endsPrev && list.find((x) => x.id === gone.endsPrev);
    if (prev && prev.to === gone.from) prev.to = null; // the period that was ended for it is open again
    tariffs[b.dataset.side] = list.filter((x) => x.id !== b.dataset.p);
    drawTariffs();
  }
  else if (p && act === 'row-add') {
    const rows = rowsOf(p).rows;
    const from = rows.length ? rows[rows.length - 1].to : '00:00';
    rows.push({ from, to: from === '00:00' ? '06:00' : '00:00', ct: null, days: [...DAYS] });
    applyRows(p); drawTariffs();
  } else if (p && act === 'row-del') { rowsOf(p).rows.splice(Number(b.dataset.k), 1); applyRows(p); drawTariffs(); }
});

async function load() {
  if (report) {
    const n = new Date();
    const qs = new URLSearchParams(location.search); // a detail link keeps the evaluated period
    $('#c-from').value = /^\d{4}-\d{2}-\d{2}$/.test(qs.get('from') || '') ? qs.get('from') : ymd(new Date(n.getFullYear(), n.getMonth(), 1));
    $('#c-to').value = /^\d{4}-\d{2}-\d{2}$/.test(qs.get('to') || '') ? qs.get('to') : ymd(n);
    loadReport();
    return;
  }
  initFolds();
  const [s, tr, cm] = await Promise.all([api('GET', '/api/v1/costs/settings'), api('GET', '/api/v1/costs/tariffs'), api('GET', '/api/v1/costs/compare')]);
  if (s.ok) { settings = s.data.settings; cands = s.data.candidates; for (const c of settings.consumers) chosen.add(c.id); $('#c-visible').value = settings.visibleTo; drawConsumers(); drawPool(s.data.settings, s.data.pool); drawBilling(settings.billing); drawCar(settings.car); } else say(explain(s.data));
  touRows.clear();
  if (tr.ok) setPeriods(['buy', 'feed'], tr.data.tariffs); else say(explain(tr.data));
  if (cm.ok) setPeriods(['cbuy', 'cfeed'], cm.data.tariffs); else say(explain(cm.data));
  importForm();
  loadImports();
  loadSpot();
}
load();
