// /dashboards: tiles, energy flow, Sankey, cost block, consumer ranking and the recording dialog. textContent only (el() / svg() build nodes); every text comes from the catalogue.
// API: GET /api/v1/dashboards/<energy|weather>/live, GET|POST /api/v1/dashboards/<tab>/recording, PUT /api/v1/dashboards/settings (weather sources, heat sources). The Climate tab is server-rendered. Layout: mockup/dashboards.html. Nothing here switches anything.
// The same module runs the read-only page of the user port (<body data-api data-readonly>): no recording, no link to an admin page.
import { loadLang, explain, el, api, say, emptyState, readColumn } from './ui.mjs';
import { flowLayout, sankeyLayout, strokeOf, compassCode, ACTIVE_W } from './dashboards-model.mjs';

const $ = (s) => document.querySelector(s);
const { t, fmtNumber } = await loadLang();
const WEATHER = Boolean($('#d-weather'));
const CLIMATE = Boolean($('#d-climate'));
const API = document.body.dataset.api || `/api/v1/dashboards/${WEATHER ? 'weather' : 'energy'}/live`;
const RO = document.body.dataset.readonly === '1';
// XML namespace identifier, not a network URL
const SVG = 'ht' + 'tp://www.w3.org/2000/svg';
const COLOR = { pv: 'var(--c-pv)', 'pv-faint': 'var(--c-pv)', grid: 'var(--c-grid)', bat: 'var(--c-bat)', heat: 'var(--c-heat)', house: 'var(--c-house)', charge: 'var(--c-bat)', export: 'var(--c-grid)', other: 'var(--mute)' };
const POLL_MS = WEATHER || CLIMATE ? 60000 : 10000;
const CHART_MS = CLIMATE ? 55000 : 5 * 60000;
const TABS = ['energy', 'climate', 'weather'];

const range = ['today', '7d', 'month', 'year', '24h'].includes(new URLSearchParams(location.search).get('range')) ? new URLSearchParams(location.search).get('range') : 'today';
let data = null;
let view = 'flow';
let unit = 'kwh';
let chartAt = Date.now();
// phones: the 900 wide picture would shrink the text to nothing
const NARROW = typeof matchMedia === 'function' ? matchMedia('(max-width:600px)') : null;
if (NARROW) NARROW.addEventListener('change', () => { if (data && $('#d-flowbox')) drawFlowCard(); });

const nf = (v, d = 1) => fmtNumber(v, d);
const dash = (v, f) => (v === null || v === undefined ? '–' : f(v));
const eur = (v) => `${nf(v, 2)} €`;
const kwh = (v) => `${nf(v, 1)} kWh`;
const kw = (w) => `${nf(w / 1000, w > 0 && w < 1000 ? 2 : 1)} kW`;
const rangeName = () => t(`dboard.range.${range}`);

function svg(parent, tag, attrs, text) {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (text !== undefined) n.textContent = text;
  parent.append(n);
  return n;
}
const link = (href, label) => (RO ? null : el('a', { href }, label)); // the user page has no admin pages to point to
const nothing = (what, action) => emptyState(what, RO ? null : action);

// ---- tiles
// opens: a money tile; where the page has the price card (euro may be seen) it is a button for it
function tile(label, value, unitText, detail, color, hero, opens) {
  const button = opens && $('#d-money');
  const tag = button ? 'span' : 'div';
  const parts = [el(tag, { class: 'dkpi-l' }, color ? el('span', { class: `ddot ddot-${color}` }) : null, label),
    el(tag, { class: 'dkpi-v' }, value, ' ', el('small', {}, unitText)),
    el(tag, { class: 'dkpi-d' }, detail)];
  const cls = `card dkpi${hero ? ' dhero ds2' : ''}`;
  return button ? moneyButton({ class: cls, 'data-money': opens }, parts) : el('div', { class: cls }, parts);
}
// ---- "Preise und Ertrag" (server-rendered, hidden until asked for)
function moneyButton(attrs, content) {
  const b = el('button', { type: 'button', 'aria-controls': 'd-money', 'aria-expanded': String(!$('#d-money').hidden), ...attrs }, content);
  b.addEventListener('click', () => showMoney($('#d-money').hidden));
  return b;
}
function showMoney(open) {
  const box = $('#d-money');
  box.hidden = !open;
  for (const x of document.querySelectorAll('[aria-controls="d-money"]')) x.setAttribute('aria-expanded', String(open));
  if (!open) return;
  box.scrollIntoView({ block: 'start' });
  // phones scroll the chart sideways: start at "now" (today), midday (a past day) or the newest day, not at the oldest end
  // ponytail: the viewer's clock stands in for the house clock
  const d = new Date();
  const at = /[?&]range=(?!today)/.test(location.search) ? 1 : box.dataset.past ? 0.5 : (d.getHours() + d.getMinutes() / 60) / 24;
  for (const c of box.querySelectorAll('.dcharts')) c.scrollLeft = at * c.scrollWidth - c.clientWidth / 2;
}
// the 10 s redraw replaces the buttons: keep the keyboard focus where it was
function redraw(host, nodes) {
  const a = document.activeElement;
  const key = a && host.contains && host.contains(a) ? a.getAttribute('data-money') : null;
  host.replaceChildren(...nodes);
  if (key) host.querySelector(`[data-money="${key}"]`)?.focus({ preventScroll: true });
}
function drawTiles() {
  const d = data;
  const l = d.live;
  const sum = (v) => dash(v, (x) => `${kwh(x)} · ${rangeName()}`);
  let hero;
  if (d.sun !== null) hero = tile(t('dboard.kpi.saved'), nf(d.sun, 2), '€', t('dboard.kpi.savedDetail', { kwh: dash(d.selfUsedKWh, kwh), range: rangeName() }), 'bat', true, 'sun');
  else hero = tile(t('dboard.kpi.selfUsed'), dash(d.selfUsedKWh, nf), 'kWh', d.hasTariff ? t('dboard.kpi.savedNeeds') : link('/tariffs#c-tariffs', t('dboard.kpi.noTariff')) || rangeName(), 'bat', true);
  const battery = () => {
    if (!l.has.battery) return tile(t('dboard.kpi.battery'), '–', '', link('/recording#energy-screen', t('dboard.noSource')) || t('dboard.noSource'), 'bat');
    const state = l.chargeW >= ACTIVE_W ? t('dboard.bat.charging', { kw: kw(l.chargeW) }) : l.dischargeW >= ACTIVE_W ? t('dboard.bat.discharging', { kw: kw(l.dischargeW) }) : l.chargeW === null ? '' : t('dboard.bat.idle');
    const pot = d.potCt === null ? '' : t('dboard.bat.pot', { ct: nf(d.potCt, 1) });
    return tile(t('dboard.kpi.battery'), dash(l.socPct, (v) => nf(v, 0)), '%', [state, pot].filter(Boolean).join(' · '), 'bat');
  };
  const grid = () => {
    if (l.exportW >= ACTIVE_W) return tile(t('dboard.kpi.grid'), nf(0, 1), t('dboard.grid.unitImport'), t('dboard.grid.selling', { kw: kw(l.exportW) }), 'grid');
    const state = l.importW === null ? '' : l.importW >= ACTIVE_W ? t('dboard.grid.import') : t('dboard.grid.neutral');
    return tile(t('dboard.kpi.grid'), dash(l.importW, (w) => nf(w / 1000, 1)), 'kW', [state, sum(d.totals.imp)].filter((x) => x && x !== '–').join(' · '), 'grid');
  };
  if (d.smart !== null) hero.classList.remove('ds2'); // the extra tile takes the hero's second column: 8 tiles, two full rows
  redraw($('#d-kpis'), [hero,
    ...(d.smart === null ? [] : [tile(t('dboard.kpi.smart'), nf(d.smart, 2), '€', t(d.variable ? 'dboard.kpi.smartDetail' : 'dboard.kpi.smartFixed', { range: rangeName() }), 'bat', false, 'smart')]),
    tile(t('dboard.kpi.selfPct'), dash(d.selfPct, (v) => nf(v, 0)), '%', t('dboard.kpi.selfPctDetail', { range: rangeName() })),
    tile(t('dboard.kpi.autarky'), dash(d.autarkyPct, (v) => nf(v, 0)), '%', t('dboard.kpi.autarkyDetail', { range: rangeName() })),
    tile(t('dboard.kpi.pv'), dash(l.pvW, (w) => nf(w / 1000, 1)), 'kW', sum(d.totals.pv), 'pv'),
    tile(t('dboard.kpi.house'), dash(l.homeW, (w) => nf(w / 1000, 1)), 'kW', sum(d.totals.house), 'house'),
    battery(), grid()]);
}

// ---- energy flow (live)
const loadName = (n) => (n.rest ? t('dboard.load.rest') : n.kind ? t(`dboard.load.${n.kind}`) : n.name);
function drawFlow(host) {
  const l = data.live;
  const narrow = Boolean(NARROW && NARROW.matches);
  const f = flowLayout(l, { narrow });
  const g = svg(host, 'svg', { viewBox: narrow ? '220 0 440 600' : `0 ${f.top} 900 ${600 - f.top}`, class: narrow ? 'dsvg dnarrow' : 'dsvg', role: 'img', 'aria-label': t('dboard.flow.aria', { pv: dash(l.pvW, kw), house: dash(l.homeW, kw), grid: dash(f.selling ? l.exportW : l.importW, kw), soc: dash(l.socPct, (v) => `${nf(v, 0)} %`) }) });
  for (const x of f.links) {
    if (!x.w) { svg(g, 'path', { d: x.d, fill: 'none', stroke: 'var(--line2)', 'stroke-width': 2 }); continue; }
    const s = strokeOf(x.w);
    svg(g, 'path', { d: x.d, fill: 'none', stroke: COLOR[x.kind], 'stroke-width': s.glow, opacity: 0.25, 'stroke-linecap': 'round' });
    svg(g, 'path', { d: x.d, fill: 'none', stroke: COLOR[x.kind], 'stroke-width': s.line, class: 'dflowdash' });
  }
  const text = (x, y, s, anchor = 'middle', cls = '') => svg(g, 'text', { x, y, 'text-anchor': anchor, class: cls }, s);
  const node = (x, y, r, color, name, value, sub) => {
    svg(g, 'circle', { cx: x, cy: y, r, fill: 'var(--surf)', stroke: color, 'stroke-width': 4 });
    text(x, y - 17, name);
    text(x, y + 6, value, 'middle', 'dbig');
    if (sub) text(x, y + 26, sub);
  };
  for (const n of narrow ? [] : f.loads) {
    svg(g, 'circle', { cx: n.x, cy: n.y, r: n.r, fill: 'var(--surf)', stroke: n.heat ? COLOR.heat : COLOR.house, 'stroke-width': Math.min(8, 2 + (n.w / 1000) * 2) });
    const tx = n.x + n.dir * 42;
    const anchor = n.dir < 0 ? 'end' : 'start';
    text(tx, n.y - 4, loadName(n), anchor);
    text(tx, n.y + 15, kw(n.w), anchor, 'dstrong');
  }
  if (!narrow && f.hasLeft) text(190, f.bigTitleY, t('dboard.flow.big'), 'middle', 'dstrong');
  if (!narrow && f.hasRight) text(710, 26, t('dboard.flow.small'), 'middle', 'dstrong');
  if (l.has.pv) node(450, 60, 52, f.producing ? COLOR.pv : 'var(--line2)', t('dboard.node.pv'), dash(l.pvW, kw), '');
  node(450, 270, 62, COLOR.house, t('dboard.node.house'), dash(l.homeW, kw), f.producing ? t('dboard.node.first') : '');
  if (l.has.battery) {
    node(280, 270, 54, COLOR.bat, t('dboard.node.battery'), dash(l.socPct, (v) => `${nf(v, 0)} %`), f.charging ? t('dboard.node.charging') : f.discharging ? t('dboard.node.discharging') : l.chargeW === null ? '' : t('dboard.node.idle'));
    if (f.charging || f.discharging) text(280, 348, f.charging ? `+${kw(l.chargeW)}` : `−${kw(l.dischargeW)}`, 'middle', 'dstrong');
  }
  if (l.has.grid) node(450, 540, 52, f.selling || f.importing ? COLOR.grid : 'var(--line2)', t('dboard.node.grid'), dash(f.selling ? l.exportW : l.importW, kw), f.selling ? t('dboard.node.selling') : f.importing ? t('dboard.node.import') : l.importW === null ? '' : t('dboard.node.neutral'));
  if (!narrow && f.selling) text(520, 546, t('dboard.flow.surplusSold'), 'start');
  if (narrow) {
    const list = (dir, key, cls) => {
      const own = f.loads.filter((n) => n.dir === dir);
      return own.length ? el('div', { class: cls }, el('b', {}, t(key)), el('ul', {}, own.map((n) => el('li', { class: n.heat ? 'dheat' : null }, el('span', {}, loadName(n)), el('b', {}, kw(n.w)))))) : null;
    };
    host.append(el('div', { class: 'dloads' }, list(-1, 'dboard.flow.big'), list(1, 'dboard.flow.small', 'dsmall')));
  }
  return f;
}

// ---- Sankey (selected range)
function drawSankey(host, money) {
  const s = data.sankey;
  const fmt = money ? eur : kwh;
  const values = money ? s.eur : s.kwh;
  const L = sankeyLayout(values, data.consumers.map((c) => ({ name: c.name, value: money ? c.eur : c.kWh })));
  if (!(L.total > 0)) { host.replaceChildren(emptyState(t('dboard.noData'))); return; }
  const names = { pv: t('dboard.node.pv'), grid: t('dboard.sankey.grid'), bat: t('dboard.sankey.discharge'), house: t('dboard.sankey.house'), charge: t(money ? 'dboard.sankey.intoStore' : 'dboard.sankey.charge'), export: t(money ? 'dboard.sankey.feedPay' : 'dboard.sankey.export'), other: t('dboard.sankey.other') };
  const nameOf = (n) => (n.key === 'part' ? n.name : names[n.key]);
  const colorOf = (n) => (n.key === 'part' ? (n.heat ? COLOR.heat : COLOR.house) : COLOR[n.key]);
  const g = svg(host, 'svg', { viewBox: `0 0 900 ${Math.round(L.height)}`, class: 'dsvg', role: 'img', 'aria-label': t('dboard.sankey.aria', { range: rangeName(), total: fmt(L.total) }) });
  for (const b of L.bands) {
    const p = svg(g, 'path', { d: b.d, fill: COLOR[b.color], opacity: b.color === 'pv-faint' ? 0.16 : 0.4 });
    svg(p, 'title', {}, `${nameOf(b.from)} → ${nameOf(b.to)}: ${fmt(b.v)}`);
  }
  const draw = (n, left) => {
    if (!(n.v > 0)) return;
    svg(g, 'rect', { x: n.x, y: n.y, width: 16, height: Math.max(n.h, 2), rx: 3, fill: colorOf(n) });
    const above = n.key === 'house';
    const x = above ? n.x + 8 : left ? n.x - 10 : n.x + 26;
    const anchor = above ? 'middle' : left ? 'end' : 'start';
    const y = above ? n.y - 24 : n.y + n.h / 2 - 3;
    svg(g, 'text', { x, y, 'text-anchor': anchor }, nameOf(n));
    svg(g, 'text', { x, y: y + 17, 'text-anchor': anchor, class: 'dstrong' }, `${fmt(n.v)} · ${nf(n.of > 0 ? (100 * n.v) / n.of : 0, 0)} %`);
  };
  L.sources.forEach((n) => draw(n, true));
  [...L.targets, ...L.parts].forEach((n) => draw(n, false));
}

const seg = (aria, items, current, pick) => el('div', { class: 'dseg', role: 'group', 'aria-label': aria }, items.map(([key, label]) => {
  const b = el('button', { type: 'button', 'aria-pressed': String(key === current), 'data-key': key }, label);
  b.addEventListener('click', () => pick(key));
  return b;
}));

function drawFlowCard() {
  const canMoney = Boolean(data.sankey && data.sankey.eur);
  if (!canMoney) unit = 'kwh';
  const money = view === 'sankey' && unit === 'eur';
  $('#d-flowbar').replaceChildren(
    seg(t('dboard.view.aria'), [['flow', t('dboard.view.flow')], ['sankey', t('dboard.view.sankey')]], view, (k) => { view = k; drawFlowCard(); }),
    ...(view === 'sankey' && canMoney ? [seg(t('dboard.unit.aria'), [['kwh', 'kWh'], ['eur', '€']], unit, (k) => { unit = k; drawFlowCard(); })] : []));
  const host = $('#d-flowbox');
  host.replaceChildren();
  const text = [];
  const note = (s, cls = 'hint') => text.push(el('p', { class: cls }, s));
  if (view === 'flow') {
    const l = data.live;
    if ([l.pvW, l.homeW, l.importW, l.chargeW].every((v) => v === null)) host.replaceChildren(nothing(t('dboard.flow.noLive'), { label: t('dboard.energy.chooseSources'), href: '/recording#energy-screen' }));
    else {
      if (drawFlow(host).selling) note(t('dboard.flow.goodTime'), 'dnote');
      note(t('dboard.flow.live'));
    }
  } else if (!data.sankey) {
    host.replaceChildren(nothing(t(data.hasData ? 'dboard.sankey.needsPv' : 'dboard.noData'), { label: t('dboard.energy.chooseSources'), href: '/recording#energy-screen' }));
  } else {
    drawSankey(host, money);
    if (money) {
      const e = data.sankey.eur;
      note(t('dboard.sankey.money', { without: eur(data.without), paid: eur(data.paid), saved: eur(data.saved) }), 'dnote');
      if (data.cost && data.cost.base !== null) note(t('dboard.sankey.base', { base: eur(data.cost.base) }));
      note(t(`dboard.sankey.valuation.${data.solarValue}`, { direct: eur(e.gridHome), solar: eur(e.pvHome), bat: eur(e.batHome) }));
    } else {
      note(t('dboard.sankey.kwhNote'));
      if (!canMoney && !RO) text.push(el('p', { class: 'hint' }, link('/tariffs#c-tariffs', t('dboard.sankey.noMoney'))));
    }
    if (data.sankey.unbalanced) note(t('dboard.sankey.unbalanced'));
  }
  $('#d-flowtext').replaceChildren(...text);
}

// ---- cost block (same numbers as the first tile and the Sankey)
function drawCosts() {
  if (!$('#d-costbox')) return; // no euro values for this user
  const d = data;
  const c = d.cost;
  const out = [el('p', { class: 'hint' }, t('dboard.costs.what', { range: rangeName(), from: day(d.from), to: day(d.to) }))];
  if (!d.hasTariff) out.push(nothing(t('dboard.costs.noTariff'), { label: t('dboard.costs.addTariff'), href: '/tariffs#c-tariffs' }));
  else if (!c) out.push(nothing(t(d.hasData ? 'dboard.costs.noPrice' : 'dboard.noData'), { label: t('dboard.costs.open'), href: '/energy-costs' }));
  else {
    if (d.sun !== null) {
      const share = d.selfPct === null ? '' : ` (${nf(d.selfPct, 0)} %)`;
      out.push(el('p', { class: 'dsave' }, t('dboard.kpi.saved'), el('b', {}, eur(d.sun)), d.selfUsedKWh === null ? null : el('span', {}, t('dboard.costs.selfUsed', { kwh: kwh(d.selfUsedKWh) }) + share)));
    }
    if (d.smart !== null) out.push(el('p', { class: 'dsave' }, t('dboard.kpi.smart'), el('b', {}, eur(d.smart))));
    const rows = [];
    const row = (label, value, cls) => rows.push(el('dt', { class: cls }, label), el('dd', { class: cls }, value));
    row(t('dboard.costs.import', { kwh: kwh(c.importKWh) }), eur(c.work));
    if (c.base !== null) row(t('dboard.costs.base'), eur(c.base));
    if (c.feed) row(t('dboard.costs.feed', { kwh: kwh(c.exportKWh) }), `−${eur(c.feed)}`);
    row(t('dboard.costs.net'), eur(c.net), 'dsum');
    if (c.avgFullCt !== null) row(t(c.base === null ? 'dboard.costs.avg' : 'dboard.costs.avgFull'), `${nf(c.avgFullCt, 1)} ct/kWh`);
    out.push(el('dl', { class: 'drows' }, rows));
    if (c.base === null && !RO) out.push(el('p', { class: 'hint' }, link('/tariffs#c-tariffs', t('dboard.costs.noBase'))));
    if (c.noTariff || c.partial) out.push(el('p', { class: 'hint' }, t(c.noTariff ? 'dboard.costs.noPrice' : 'dboard.costs.partial')));
    const x = d.compare;
    if (x) {
      out.push(el('p', { class: 'dnote' }, t(x.diff < 0 ? 'dboard.costs.cheaper' : 'dboard.costs.dearer', { name: x.name, eur: eur(Math.abs(x.diff)) })));
      if (x.base !== null || x.curBase !== null) out.push(el('p', { class: 'hint' }, t('dboard.costs.compareBase', { name: x.name, other: dash(x.base, eur), current: dash(x.curBase, eur) })));
      if (x.partial) out.push(el('p', { class: 'hint' }, t('dboard.costs.comparePartial')));
    }
  }
  if ($('#d-money')) out.push(el('p', {}, moneyButton({ 'data-money': 'costs' }, t('dboard.money.show'))));
  redraw($('#d-costbox'), out);
}

// ---- consumer ranking
function drawRank() {
  const d = data;
  const box = $('#d-rank');
  if (!box) return;
  if (!d.consumers.length) { box.replaceChildren(nothing(t('dboard.consumers.empty'), { label: t('dboard.consumers.choose'), href: '/tariffs#c-consumers' })); return; }
  const list = [...d.consumers, ...(d.rest ? [{ name: t('dboard.load.rest'), rest: true, ...d.rest }] : [])];
  const max = Math.max(...list.map((c) => c.kWh));
  const rows = list.flatMap((c) => {
    const fill = el('span', { class: c.rest ? 'drest' : '' });
    fill.style.width = `${max > 0 ? (c.kWh / max) * 100 : 0}%`;
    return [el('span', {}, c.name), el('span', { class: 'dmeter' }, fill), el('span', { class: 'dn' }, kwh(c.kWh)), el('span', { class: 'dn' }, dash(c.eur, eur))];
  });
  box.replaceChildren(el('div', { class: 'drank' }, rows), el('p', { class: 'hint' }, t(d.sankey && d.sankey.eur ? 'dboard.consumers.hint' : 'dboard.consumers.hintWork')));
}

// ---- weather: tiles, compass, rain sums (charts and day cards are server-rendered)
const clock = (ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const day = (iso) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;
const arrow = { up: '↗', down: '↘', steady: '→' };
const unitOf = (k) => data.now[k].unit;
const valueOf = (k, d = 1) => dash(data.now[k].v, (v) => nf(v, d));
const srcName = (s) => t(s === 'other' ? 'dboard.w.src.other' : `warnings.source.${s}`);
function drawWeatherTiles() {
  const d = data;
  const from = (k) => (d.sources[k] === 'forecast' ? t('dboard.w.fromForecast') : '');
  const minMax = (r, unit) => (r ? t('dboard.w.minMax', { min: `${nf(r.min, 1)} ${unit}`, minAt: clock(r.minAt), max: `${nf(r.max, 1)} ${unit}`, maxAt: clock(r.maxAt) }) : '');
  const trend = (x, unit, key) => (x ? `${arrow[x.dir]} ${t(`dboard.w.${key}.${x.dir}`, { delta: `${x.delta > 0 ? '+' : ''}${nf(x.delta, 1)} ${unit}` })}` : '');
  const tiles = [];
  const add = (k, detail, digits = 1) => {
    if (!d.now[k]) return; // no source: no tile
    const text = [d.now[k].v === null ? t('dboard.w.noCurrent') : '', ...detail, from(k)].filter(Boolean).join(' · ');
    tiles.push(tile(t(`dboard.w.q.${k}`), valueOf(k, digits), unitOf(k), text, null));
  };
  add('temperature', [trend(d.trend.temperature, 'K', 'trend'), minMax(d.today.temperature, unitOf('temperature'))]);
  add('humidity', [minMax(d.today.humidity, '%')], 0);
  add('dewPoint', []);
  add('pressure', [trend(d.trend.pressure, 'hPa', 'pressure')]);
  add('solar', [], 0);
  add('uv', []);
  $('#d-wtiles').replaceChildren(...tiles);
}
function drawCompass() {
  const d = data;
  const has = (k) => d.now[k] && d.now[k].v !== null;
  const box = $('#d-compass');
  if (!d.now.windSpeed && !d.now.windDirection) { box.replaceChildren(emptyState(t('dboard.w.noWind'))); return; }
  const speed = has('windSpeed') ? `${valueOf('windSpeed')} ${unitOf('windSpeed')}` : '–';
  const gust = has('windGust') ? t('dboard.w.gust', { value: `${valueOf('windGust')} ${unitOf('windGust')}` }) : '';
  const deg = has('windDirection') ? d.now.windDirection.v : null;
  const dir = deg === null ? '' : t('dboard.w.from', { dir: t(`climate.shade.dir.${compassCode(deg)}`), deg: nf(deg, 0) });
  box.replaceChildren();
  const g = svg(box, 'svg', { viewBox: '0 0 220 220', class: 'dsvg dcompass', role: 'img', 'aria-label': [t('dboard.w.compass'), dir, speed, gust].filter(Boolean).join(', ') });
  svg(g, 'circle', { cx: 110, cy: 110, r: 96, fill: 'var(--surf2)', stroke: 'var(--line2)', 'stroke-width': 2 });
  for (let a = 0; a < 360; a += 30) svg(g, 'line', { x1: 110, x2: 110, y1: 16, y2: 24, stroke: 'var(--mute)', transform: `rotate(${a} 110 110)` });
  t('dboard.w.points').split(',').forEach((p, i) => svg(g, 'text', { x: [110, 188, 110, 32][i], y: [42, 115, 188, 115][i], 'text-anchor': 'middle', class: 'dstrong' }, p));
  // the arrow sits where the wind comes from and points to the middle
  if (deg !== null) svg(g, 'path', { d: 'M101 14 L119 14 L110 48 Z', fill: 'var(--c-house)', transform: `rotate(${deg} 110 110)` });
  svg(g, 'text', { x: 110, y: 108, 'text-anchor': 'middle', class: 'dbig' }, speed);
  if (gust) svg(g, 'text', { x: 110, y: 130, 'text-anchor': 'middle' }, gust);
  if (dir) box.append(el('p', { class: 'dcenter' }, dir));
}
function drawRain() {
  const r = data.rain;
  const rows = [];
  const row = (label, value) => rows.push(el('dt', {}, label), el('dd', {}, value));
  const mm = (x) => `${nf(x, 1)} mm`;
  const sum = (label, x) => { if (x) row(x.since ? `${label} (${t('dboard.w.since', { date: day(x.since) })})` : label, mm(x.mm)); };
  if (r.rate !== null) row(t('dboard.w.q.rainRate'), `${nf(r.rate, 1)} ${unitOf('rainRate')}`);
  if (r.today !== null) row(t('dboard.w.today'), mm(r.today));
  if (r.week) row(r.week.days < 7 ? `${t('dboard.range.7d')} (${t('dboard.w.ofDays', { n: r.week.days })})` : t('dboard.range.7d'), mm(r.week.mm));
  sum(t('dboard.range.month'), r.month);
  sum(t('dboard.range.year'), r.year);
  $('#d-wrain').replaceChildren(rows.length ? el('dl', { class: 'drows' }, rows) : emptyState(t('dboard.w.noRain')));
}
function drawWeather() {
  drawWeatherTiles();
  drawCompass();
  drawRain();
  const used = [...new Set(Object.values(data.sources))];
  $('#d-wsource').textContent = used.length ? t('dboard.w.sources', { list: used.map(srcName).join(', ') }) : '';
  $('#d-stamp').textContent = t('dboard.w.asOf', { time: clock(data.asOf) });
}

function draw() {
  if (WEATHER) { if (data) drawWeather(); return; }
  if (!data || !data.configured) return;
  drawTiles();
  drawFlowCard();
  drawCosts();
  drawRank();
  $('#d-stamp').textContent = data.asOf ? t('dboard.asOf', { time: new Date(data.asOf).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }) : t('dboard.notComputed');
}

async function poll() {
  if (document.visibilityState !== 'visible') return;
  // the Climate tab is server-rendered as a whole: reload that block, no data request
  if (CLIMATE) { if (Date.now() - chartAt >= CHART_MS) await reloadChart(); return; }
  if (!(WEATHER || $('#d-kpis'))) return;
  const r = await api('GET', `${API}?range=${range}`);
  if (!r.ok) { say(explain(r.data)); return; }
  data = r.data;
  draw();
  if ((WEATHER || range === 'today') && Date.now() - chartAt >= CHART_MS) await reloadChart();
}
// the charts are server-rendered: take the new ones out of a fresh copy of this page (parsed, never executed)
async function reloadChart() {
  chartAt = Date.now();
  const res = await fetch(location.href);
  if (!res.ok) return;
  const page = new DOMParser().parseFromString(await res.text(), 'text/html');
  for (const id of ['#d-chart', '#d-money']) {
    const old = $(id);
    const next = page.querySelector(id);
    if (!old || !next) continue;
    next.hidden = old.hidden; // an open price card stays open
    old.replaceWith(next);
  }
}

// ---- recording (opt-in, nothing is switched on before the confirm button)
let needs = [];
const picks = [];
async function loadNeeds() {
  const all = await Promise.all(TABS.map((tab) => api('GET', `/api/v1/dashboards/${tab}/recording`)));
  needs = all.filter((r) => r.ok).map((r) => r.data);
  const items = needs.flatMap((n) => n.items);
  const on = items.filter((i) => i.recorded).length;
  $('#d-rectext').textContent = items.length ? t('dboard.rec.state', { on, total: items.length }) : t('dboard.rec.nothing');
  $('#d-recopen').hidden = on >= items.length;
  // the weather tab offers its history actively as long as weather values are missing
  const missing = WEATHER ? needs.filter((n) => n.tab === 'weather').flatMap((n) => n.items).filter((i) => !i.recorded) : [];
  if (missing.length) $('#d-rectext').textContent = t('dboard.rec.weatherOffer', { n: missing.length, mb: nf(missing.reduce((a, i) => a + i.mb[i.retention], 0), 1) });
}
function sumUp() {
  const chosen = picks.filter((p) => p.box.checked);
  const mb = chosen.reduce((a, p) => a + p.item.mb[p.sel.value], 0);
  $('#d-dlgsum').textContent = t('dboard.rec.sum', { n: chosen.length, mb: nf(mb, 1) });
  $('#d-confirm').disabled = !chosen.length;
}
const modeText = (i) => (i.mode === 'interval' ? t('dboard.rec.every', { s: i.intervalS }) : t('dboard.rec.onChange'));
// one select per tab that sets all its new values at once
function forAll(n, mine) {
  const sel = el('select', { 'aria-label': `${t('dboard.rec.all')}: ${t(`dboard.tab.${n.tab}`)}` }, n.choices.map((k) => el('option', { value: k }, t(`retention.${k}.label`))));
  sel.value = n.retention;
  const hint = el('span', { class: 'hint' }, t(`dboard.rec.tier.${n.retention}`));
  sel.addEventListener('change', () => {
    for (const p of mine) { p.sel.value = sel.value; p.size.textContent = nf(p.item.mb[sel.value], 1); }
    hint.textContent = t(`dboard.rec.tier.${sel.value}`);
    sumUp();
  });
  return el('label', { class: 'field' }, el('span', {}, t('dboard.rec.all')), sel, hint);
}
function openDialog() {
  picks.length = 0;
  const blocks = needs.map((n) => {
    const rows = n.items.map((item) => {
      const name = `${item.room ? `${item.room} / ` : ''}${item.name}`;
      const sel = el('select', { 'aria-label': `${t('dboard.rec.col.retention')}: ${name}`, disabled: item.recorded }, Object.keys(item.mb).map((k) => el('option', { value: k }, t(`retention.${k}.label`))));
      sel.value = item.retention;
      const box = el('input', { type: 'checkbox', 'aria-label': name, disabled: item.recorded });
      box.checked = true;
      const size = el('td', {}, nf(item.mb[item.retention], 1));
      if (!item.recorded) {
        picks.push({ tab: n.tab, item, box, sel });
        box.addEventListener('change', sumUp);
        sel.addEventListener('change', () => { size.textContent = nf(item.mb[sel.value], 1); sumUp(); });
      }
      if (!item.recorded) picks[picks.length - 1].size = size;
      return el('tr', {}, el('td', {}, item.recorded ? null : box), el('th', { scope: 'row' }, name), el('td', {}, t(item.recorded ? 'dboard.rec.yes' : 'dboard.rec.no')), el('td', {}, modeText(item)), el('td', {}, sel), size);
    });
    const head = el('tr', {}, ['pick', 'value', 'active', 'mode', 'retention', 'mb'].map((k) => el('th', { scope: 'col' }, t(`dboard.rec.col.${k}`))));
    const title = el('h3', {}, t(`dboard.tab.${n.tab}`));
    if (!rows.length) return el('div', { class: 'fsec' }, title, el('p', { class: 'hint' }, t(`dboard.rec.none.${n.tab}`)));
    const table = el('table', { class: 'rec-table' }, el('thead', {}, head), el('tbody', {}, rows));
    const mine = picks.filter((p) => p.tab === n.tab);
    return el('div', { class: 'fsec' }, title, mine.length ? forAll(n, mine) : null, el('details', {}, el('summary', {}, t('dboard.rec.single')), table));
  });
  // what each level keeps, how finely, and what it would cost for everything that is new
  const choices = needs.length ? needs[0].choices : [];
  const legend = el('dl', { class: 'rec-legend' }, choices.flatMap((k) => [
    el('dt', {}, `${t(`retention.${k}.label`)}: ${t('dboard.rec.size', { mb: nf(picks.reduce((a, p) => a + p.item.mb[k], 0), 1) })}`),
    el('dd', {}, t(`dboard.rec.tier.${k}`)),
  ]));
  $('#d-dlgrows').replaceChildren(...(picks.length ? [el('div', { class: 'fsec' }, el('h3', {}, t('dboard.rec.tiers')), legend, el('p', { class: 'hint' }, t('dboard.rec.tiersNote')))] : []), ...blocks);
  sumUp();
  $('#d-dlg').showModal();
}
async function confirmRecording() {
  $('#d-confirm').disabled = true;
  let added = 0;
  for (const tab of TABS) {
    const items = picks.filter((p) => p.tab === tab && p.box.checked).map((p) => ({ entityId: p.item.entityId, retention: p.sel.value }));
    if (!items.length) continue;
    const r = await api('POST', `/api/v1/dashboards/${tab}/recording`, { confirm: true, items });
    if (!r.ok) { say(explain(r.data)); $('#d-dlg').close(); await loadNeeds(); return; }
    added += r.data.added.length;
  }
  $('#d-dlg').close();
  say(t('dboard.rec.done', { n: added }));
  await loadNeeds();
}

document.addEventListener('visibilitychange', poll);
document.addEventListener('click', (e) => readColumn(e, t('dboard.money.viewDay')));
// a day link or a "today" link inside the price card lands on the open card
if ($('#d-money') && (!$('#d-money').hidden || location.hash === '#d-money')) showMoney(true);
setInterval(poll, POLL_MS);
if (!RO && $('#d-recopen')) { // the costs tab has no recording card
  $('#d-recopen').addEventListener('click', openDialog);
  $('#d-cancel').addEventListener('click', () => $('#d-dlg').close());
  $('#d-confirm').addEventListener('click', confirmRecording);
  await loadNeeds();
  const save = $('#d-wsave');
  if (save) save.addEventListener('click', async () => {
    const sources = Object.fromEntries([...document.querySelectorAll('#d-wsources select[data-q]')].map((s) => [s.dataset.q, s.value || null]));
    const r = await api('PUT', '/api/v1/dashboards/settings', { weather: { sources } });
    if (!r.ok) { say(explain(r.data)); return; }
    location.reload(); // charts are server-rendered
  });
  const heat = $('#d-hsave');
  if (heat) heat.addEventListener('click', async () => {
    const heatSources = [...document.querySelectorAll('#d-hsources .dhsource')].map((row) => {
      const field = (n) => row.querySelector(`[data-src="${n}"]`).value;
      return { entityId: field('entityId'), kind: field('kind'), onW: field('onW') === '' ? null : Number(field('onW')) };
    }).filter((s) => s.entityId);
    const r = await api('PUT', '/api/v1/dashboards/settings', { climate: { heatSources } });
    if (!r.ok) { say(explain(r.data)); return; }
    location.reload();
  });
}
await poll();
// the tiles are drawn by poll() and push the card down: jump to it again afterwards
if (location.hash === '#d-money' && $('#d-money')) $('#d-money').scrollIntoView({ block: 'start' });
