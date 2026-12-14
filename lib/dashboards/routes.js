'use strict';

// Admin page /dashboards (tabs energy, costs, climate, weather) and /api/v1/dashboards/* (login and Host check come from the admin server),
// and the read-only Energy page of the user port (userPage; served by lib/web/user.js to the local network only, data and auth in lib/web/userApi.js).
// Charts are server-rendered (lib/history/chart.js); tiles, energy flow and Sankey are built by /static/dashboards.mjs from the live route.

const i18n = require('../core/i18n');
const chart = require('../history/chart');
const { shell, esc, helpButton, fold, emptyState, ADMIN_CSS } = require('../web/adminShell');
const { RANGES, createEnergyView } = require('./energy');
const { TABS, createDashboardRecording } = require('./record');
const { WEATHER_RANGES, createWeatherView } = require('./weather');
const { SOURCE_KINDS, MAX_SOURCES, createClimateView } = require('./climate');
const { hhmm, zonedMs } = require('../core/time');
const { localDate } = require('../core/astro');
const { pickPeriod, createBillingView } = require('./billing');
const { DAYS, TREND_FROM, tempSpread, spread, around } = require('./outlook');

const isoDay = (sec, tz) => { const d = localDate(new Date(sec * 1000), tz); return `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`; };
const parse = (rawBody) => { try { return rawBody ? JSON.parse(rawBody) : {}; } catch { return null; } };

function chartSection(view, range, T, hb, readOnly = false) {
  const c = view.chart(range);
  const day = range === 'today';
  // only today and year are drawn (energyMain)
  const title = T(day ? 'dboard.chart.day' : 'dboard.chart.months');
  // today: the main picture, below it the narrow strips (grid, battery); the time labels stand under the last one only
  // with a recorded charge state the battery strip shows only that, 0 to 100 %; the kW line stays the fallback without it
  const strips = (c.strips || []).map((g) => (g.some((s) => s.key === 'soc') ? g.filter((s) => s.key !== 'battery').map((s) => ({ ...s, axis: 'left', style: 'area', zero: true, minBottom: 0, minTop: 100 })) : g));
  const groups = [c.series, ...strips].map((g) => g.map((s) => ({ ...s, label: T(`dboard.series.${s.key}`) }))).filter((g) => g.length);
  const draw = (g, i) => chart.chart(g, { fromSec: c.fromSec, toSec: c.toSec, timeZone: view.tz(), fallbackLabel: title, ...(day ? {
    width: 1100, marks: [{ t: c.nowSec, label: i ? '' : T('dboard.chart.now') }], timeAxis: i === groups.length - 1,
    ...(strips.some((x) => x.length && x[0].key === g[0].key) ? { plotH: 70 } : {}),
  } : {}) });
  const body = groups.length
    ? `<div class="dcharts">${groups.map(draw).join('')}</div>
<ul class="dlegend">${groups.flat().map((s) => `<li class="dleg-${esc(s.color)}${s.dash ? ' ddash' : ''}">${esc(s.label)} (${esc(s.unit)})</li>`).join('')}</ul>`
    : emptyState({ what: T(day ? 'dboard.chart.emptyDay' : 'dboard.chart.emptyRange'), action: readOnly ? null : { href: '#d-rec', label: T('dboard.chart.toRecording') } });
  const noSoc = day && c.battery && !c.hasSoc ? ` ${esc(T('dboard.chart.noSoc'))}${readOnly ? '' : ` <a href="/recording#energy-screen">${esc(T('dboard.chart.toRecording'))}</a>`}` : '';
  const hint = `${esc(T(day ? 'dboard.chart.hintDay' : 'dboard.chart.hintRange'))}${day && c.hasSoc ? ` ${esc(T('dboard.chart.hintSoc'))}` : ''}${noSoc}`;
  return `<section class="card ds4" id="d-chart" data-help="page.home.dashboards"><h2>${esc(title)}</h2>${hb('page.home.dashboards')}
<p class="hint">${hint}</p>${body}</section>`;
}

const rangeNav = (T, range, base, list = RANGES) => `<nav class="dseg dright" aria-label="${esc(T('dboard.range.aria'))}">${list.map((r) => `<a href="${esc(`${base}${base.includes('?') ? '&' : '?'}range=${r}`)}"${r === range ? ' class="on" aria-current="true"' : ''}>${esc(T(`dboard.range.${r}`))}</a>`).join('')}</nav>`;

// ---- day cards of the 7 day outlooks (energy, climate, weather): server-rendered, classes only (the user port's CSP forbids inline styles)
const dayName = (lang, s) => new Intl.DateTimeFormat(lang === 'de' ? 'de-DE' : 'en-GB', { weekday: 'short', day: '2-digit', month: '2-digit', timeZone: 'UTC' }).format(new Date(`${s}T12:00:00Z`));
// never a single precise number: "12–18", or "12" when both ends round to it
const span = (lang, [a, b]) => { const x = Math.round(a); const z = Math.round(b); return x === z ? nf(lang, x, 0) : `${nf(lang, x, 0)}–${nf(lang, z, 0)}`; };
const CLOUD = '<path class="dsym-cloud" d="M9 24a5 5 0 0 1 1-10a7 7 0 0 1 13 1a4.5 4.5 0 0 1 0 9z"/>';
const sun = (c) => `<circle class="dsym-sun" cx="${c}" cy="${c}" r="6"/>${[0, 45, 90, 135, 180, 225, 270, 315].map((d) => `<line class="dsym-ray" x1="${c}" x2="${c}" y1="${c - 8.5}" y2="${c - 11}" transform="rotate(${d} ${c} ${c})"/>`).join('')}`;
const SKY = { sun: sun(16), mixed: sun(11) + CLOUD, cloud: CLOUD, rain: `${CLOUD}<path class="dsym-drop" d="M11 26l-2 5M17 26l-2 5M23 26l-2 5"/>` };
const dayCard = (d, lang, T, inner, cls = '') => `<div class="dday${d.ahead >= TREND_FROM ? ' dfar' : ''}${cls}"><b>${esc(dayName(lang, d.date))}</b>${SKY[d.sky] ? `<svg class="dsym" viewBox="0 0 32 32" role="img" aria-label="${esc(T(`dboard.o.sky.${d.sky}`))}">${SKY[d.sky]}</svg>` : ''}${d.ahead >= TREND_FROM ? line(T('dboard.o.trend'), 'dday-l') : ''}${inner}</div>`;
const line = (s, cls) => `<span${cls ? ` class="${cls}"` : ''}>${esc(s)}</span>`;

// says why fewer than 7 days are shown (Wunderground has its own note: 5 days at most)
const shortHint = (fc, lang, T, tz) => (fc.provider !== 'wunderground' && fc.days.length && fc.days.length < DAYS && fc.nextFetchAt
  ? `<p class="hint">${esc(T('dboard.o.short', { date: dayName(lang, fc.until), n: fc.days.length, time: hhmm(fc.nextFetchAt, tz) }))}</p>` : '');

function outlookCard(o, lang, T, hb, readOnly, tz) {
  const card = (inner) => `<section class="card ds4" id="d-outlook" data-help="page.home.dashboards"><h2>${esc(T('dboard.o.title'))}</h2>${hb('page.home.dashboards')}${inner}</section>`;
  if (!o.days.length) return card(emptyState({ what: T(o.state === 'ok' ? 'dboard.w.fc.noDays' : `dboard.w.fc.${o.state}`), action: readOnly ? null : { href: '/forecast', label: T('dboard.weather.toForecast') } }));
  const approx = (v) => T('dboard.o.approx', { value: v });
  const kwh = (r) => (r ? approx(`${span(lang, r)} kWh`) : '–');
  const row = (label, value) => `<span class="dday-l">${esc(label)}</span><b>${esc(value)}</b>`;
  const balance = ([lo, hi]) => (lo >= 0 ? row(T('dboard.o.import'), kwh([lo, hi]))
    : hi <= 0 ? row(T('dboard.o.surplus'), kwh([-hi, -lo]))
      : row(T('dboard.o.even'), T('dboard.o.evenRange', { imp: nf(lang, hi, 0), sur: nf(lang, -lo, 0) })));
  const cards = o.days.map((d) => dayCard(d, lang, T,
    `${row(T('dboard.o.pv'), kwh(d.pvRange))}${row(T('dboard.o.use'), kwh(d.useRange))}${d.net ? balance(d.net) : ''}${d.eur ? row(T('dboard.o.cost'), approx(`${span(lang, d.eur)} €`)) : ''}`,
    d.date === o.best ? ' dbest' : '')).join('');
  const hint = (key, p) => `<p class="hint">${esc(T(key, p))}</p>`;
  return card(`<p class="hint">${esc(T('dboard.o.sub'))}</p>${o.best ? `<p class="dnote">${esc(T('dboard.o.best', { day: dayName(lang, o.best) }))}</p>` : ''}
<div class="ddays">${cards}</div>
${o.days.every((d) => d.use === null) ? hint('dboard.o.tooFew', { n: o.historyDays }) : ''}${!o.pvKnown && o.days.every((d) => d.pv === null) ? hint('dboard.o.noPv') : ''}${o.provider === 'wunderground' ? hint('dboard.o.fiveDays') : ''}${shortHint(o, lang, T, tz)}
${hint('dboard.o.hint')}${o.heat ? hint('dboard.o.hintHeat') : ''}${o.days.some((d) => d.eur) ? hint('dboard.o.hintCost') : ''}`);
}

// price card and /energy-costs: charts of one block share the time axis (labels under the last one); never two units on one chart
function moneyBlock(T, tz, key, list) {
  const shown = list.filter((x) => x.series.length).map((x) => ({ ...x, series: x.series.map((s) => ({ ...s, label: T(`dboard.money.series.${s.key}`) })) }));
  if (!shown.length) return '';
  const title = T(`dboard.money.${key}`);
  const draw = ({ series, ...o }, i) => chart.chart(series, { ...o, timeZone: tz, fallbackLabel: title, width: 1100, timeAxis: i === shown.length - 1 });
  return `<h3>${esc(title)}</h3><div class="dcharts">${shown.map(draw).join('')}</div><p class="hint dread" role="status" aria-live="polite"></p>
<ul class="dlegend">${shown.flatMap((x) => x.series).map((s) => `<li class="dleg-${esc(s.color)}${s.dash ? ' ddash' : ''}">${esc(s.label)} (${esc(s.unit)})</li>`).join('')}</ul>`;
}

// m = euroSeries(); dayHref(YYYY-MM-DD) -> where a tapped day leads, or null. Months lead nowhere.
function euroBlocks(m, T, tz, dayHref) {
  const o = { fromSec: m.fromSec, toSec: m.toSec, ...(m.mode === 'days' ? { linkOf: (t) => dayHref(isoDay(t, tz)) } : {}) };
  return `${moneyBlock(T, tz, m.mode === 'months' ? 'euroMonths' : 'euroDays', [{ series: m.money, ...o }])}${moneyBlock(T, tz, 'paidPrice', [{ series: m.avg, ...o, plotH: 110 }])}${m.unpriced ? `<p class="hint">${esc(T('dboard.costs.noPrice'))}</p>` : ''}`;
}

const dayHref = (d) => `?range=today&day=${d}#d-money`;
const fullDay = (lang, s) => new Intl.DateTimeFormat(lang === 'de' ? 'de-DE' : 'en-GB', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${s}T12:00:00Z`));

// "Preise und Ertrag", hidden until a money tile or the button of the cost block opens it (or a day is asked for); only ever rendered where euro values may be seen
function moneyCard(view, range, lang, T, hb, readOnly, day) {
  const m = view.moneyChart(range, day);
  const title = m.past ? T('dboard.money.titleDay', { date: fullDay(lang, m.date) }) : T('dboard.money.title');
  const card = (inner) => `<section class="card" id="d-money" data-help="page.home.dashboards"${m.past ? ' data-past="1"' : ''}${m.day ? '' : ' hidden'}><h2>${esc(title)}</h2>${hb('page.home.dashboards')}${inner}</section>`;
  if (!m.hasTariff) return card(emptyState({ what: T('dboard.costs.noTariff'), action: readOnly ? null : { href: '/tariffs#c-tariffs', label: T('dboard.costs.addTariff') } }));
  const tz = view.tz();
  const hint = (key) => `<p class="hint">${esc(T(key))}</p>`;
  let nav = '';
  let body;
  if (m.mode === 'today') {
    const link = (href, label) => `<a href="${esc(href)}">${esc(label)}</a>`;
    const now = '?range=today#d-money';
    nav = `<nav class="dseg" aria-label="${esc(T('dboard.money.nav'))}">${m.prev ? link(dayHref(m.prev), `‹ ${T('dboard.money.prev')}`) : ''}${m.past ? `${link(m.next === m.today ? now : dayHref(m.next), `${T('dboard.money.next')} ›`)}${link(now, T('dboard.range.today'))}` : ''}</nav>`;
    const o = { fromSec: m.fromSec, toSec: m.toSec };
    const mark = (label) => (m.past ? [] : [{ t: m.nowSec, label }]);
    const ct = (v) => nf(lang, v, 1);
    const sum = [m.paidCt === null ? '' : T(m.past ? 'dboard.money.paidDay' : 'dboard.money.paid', { ct: ct(m.paidCt) }), m.avgCt === null ? '' : T('dboard.money.average', { ct: ct(m.avgCt) }),
      m.cheapest ? T('dboard.money.cheapest', { from: hhmm(m.cheapest.t * 1000, tz), to: hhmm((m.cheapest.t + 3600) * 1000, tz), ct: ct(m.cheapest.ct) }) : ''].filter(Boolean).join(' · ');
    const main = moneyBlock(T, tz, m.past ? 'day' : 'today', [{ series: m.price, ...o, marks: mark(T('dboard.chart.now')) }, { series: m.energy, ...o, marks: mark(''), plotH: 110 }]);
    body = `${sum ? `<p class="dnote">${esc(sum)}</p>` : ''}${main}${m.estimated ? hint('dboard.costs.partial') : ''}${m.tomorrow ? moneyBlock(T, tz, 'tomorrow', [{ ...m.tomorrow, plotH: 70 }]) : ''}`;
  } else {
    body = euroBlocks(m, T, tz, dayHref);
  }
  return card(`${nav}${body.includes('<svg') ? `${hint('dboard.money.hint')}${body}` : `${body}${emptyState({ what: T('dboard.chart.emptyRange') })}`}`);
}

// the containers /static/dashboards.mjs fills; admin and user page share them
function energyMain(view, range, T, hb, { readOnly = false, costs = true, history = true, outlook = null, lang = 'de', day = null } = {}) {
  const card = (id, cls, key, title, inner) => `<section class="card${cls}" id="${id}" data-help="${key}"><h2>${esc(title)}</h2>${hb(key)}${inner}</section>`;
  return `<div class="dgrid" id="d-kpis"></div>
${costs ? moneyCard(view, range, lang, T, hb, readOnly, day) : ''}
<div class="dgrid">
${card('d-flow', costs ? ' ds3' : ' ds4', 'dboard.flow', T('dboard.flow.title'), '<div id="d-flowbar" class="dflowbar"></div><div id="d-flowbox"></div><div id="d-flowtext" class="dtext"></div>')}
${costs ? card('d-costs', '', 'dboard.costs', T('dboard.costs.title'), '<div id="d-costbox"></div>') : ''}
${history && (range === 'today' || range === 'year') ? chartSection(view, range, T, hb, readOnly) : ''}
${outlook ? outlookCard(outlook, lang, T, hb, readOnly, view.tz()) : ''}
${history ? card('d-consumers', ' ds4', 'page.home.dashboards', T('dboard.consumers.title'), '<div id="d-rank"></div>') : ''}
</div>`;
}

// ---- Costs tab: one billing month or year, all server-rendered, classes only (user port CSP); nothing is polled
const STACK_COLORS = ['s1', 's2', 's5', 's4', 's3', 's6'];
const SAVING_COLORS = { direct: 's5', batSun: 's6', batGrid: 's2', shift: 's1' };

function billingMain(billingView, { period, offset, base, lang, T, hb, readOnly = false }) {
  const d = billingView.data(period, offset);
  const tz = billingView.tz();
  const money = (v) => (v === null || v === undefined ? '–' : `${new Intl.NumberFormat(lang === 'de' ? 'de-DE' : 'en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v)} €`);
  const kwh = (v) => `${nf(lang, v, 1)} kWh`;
  const ct = (v) => (v === null || v === undefined ? '–' : `${nf(lang, v, 1)} ct`);
  const hint = (key, p) => `<p class="hint">${esc(T(key, p))}</p>`;
  const shortDay = (s) => new Intl.DateTimeFormat(lang === 'de' ? 'de-DE' : 'en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${s}T12:00:00Z`));
  const runs = (list) => `${list.slice(0, 3).map(([a, b]) => (a === b ? shortDay(a) : `${shortDay(a)}–${shortDay(b)}`)).join(', ')}${list.length > 3 ? ' …' : ''}`;
  const link = (q, label, on) => `<a href="${esc(`${base}${q}`)}"${on ? ' class="on" aria-current="true"' : ''}>${esc(label)}</a>`;
  const nav = `<div class="dbar"><nav class="dseg" aria-label="${esc(T('dboard.bill.period'))}">${['month', 'year'].map((p) => link(`period=${p}`, T(`dboard.bill.${p}`), p === d.period)).join('')}</nav>
<nav class="dseg" aria-label="${esc(T('dboard.bill.nav'))}">${d.prev === null ? '' : link(`period=${d.period}&offset=${d.prev}`, `‹ ${T('dboard.bill.prev')}`)}${d.next === null ? '' : link(`period=${d.period}&offset=${d.next}`, `${T('dboard.bill.next')} ›`)}</nav>
<span class="hint">${esc(`${fullDay(lang, d.from)} – ${fullDay(lang, d.to)} · ${d.running ? T('dboard.bill.dayOf', { x: d.dayX, y: d.days }) : T('dboard.bill.closed')}`)}</span></div>`;
  const card = (id, cls, title, inner) => `<section class="card${cls}" id="${id}" data-help="dboard.bill"><h2>${esc(title)}</h2>${hb('dboard.bill')}${inner}</section>`;
  const empty = (what, action) => `${nav}<section class="card" id="b-empty" data-help="dboard.bill">${hb('dboard.bill')}${emptyState({ what: T(what), action: readOnly || !action ? null : action })}</section>`;
  if (!d.configured) return empty(readOnly ? 'dboard.energy.noSourcesUser' : 'dboard.energy.noSources', { href: '/recording#energy-screen', label: T('dboard.energy.chooseSources') });
  if (!d.hasTariff) return empty('dboard.costs.noTariff', { href: '/tariffs#c-tariffs', label: T('dboard.costs.addTariff') });
  if (d.net === undefined) return empty('dboard.chart.emptyRange');

  const tile = (label, value, detail) => `<div class="card dkpi"><div class="dkpi-l">${esc(label)}</div><div class="dkpi-v">${esc(value)}</div><div class="dkpi-d">${esc(detail)}</div></div>`;
  const tiles = tile(T('dboard.bill.net'), money(d.net), T('dboard.bill.netDetail'))
    + tile(T('dboard.bill.import'), kwh(d.importKWh), d.gapFrom ? '' : T('dboard.bill.avg', { ct: ct(d.avgCt) }))
    + tile(T('dboard.bill.export'), kwh(d.exportKWh), '') // the feed-in money is in the table and in the PV card
    + tile(T('dboard.bill.saved'), money(d.saved), T('dboard.bill.savedDetail'));

  const tr = (name, a, b, c) => `<tr><th scope="row">${esc(name)}</th><td class="dn">${esc(a)}</td><td class="dn">${esc(b)}</td><td class="dn">${esc(c)}</td></tr>`;
  const rows = d.levels.map((l) => (l.name ? tr(l.name, kwh(l.kWh), ct(l.ct), money(l.eur)) : tr(T('dboard.bill.unpriced'), kwh(l.kWh), '', ''))).join('')
    + tr(T('dboard.costs.base'), '', '', money(d.base))
    + tr(T('dboard.bill.expenses'), kwh(d.importKWh), d.gapFrom ? '' : ct(d.avgCt), money(d.expenses))
    + tr(T('dboard.bill.feed'), kwh(d.exportKWh), '', money(d.feed))
    + (d.unpriced.export.kWh > 0 ? tr(T('dboard.bill.feedUnpriced'), kwh(d.unpriced.export.kWh), '', '') : '')
    + tr(T('dboard.bill.result'), '', '', money(d.net));
  const p = d.prepay;
  const table = `<div class="dtable dbill"><table><thead><tr>${[T('dboard.bill.col.level'), 'kWh', 'ct/kWh', T('dboard.bill.col.eur')].map((h) => `<th scope="col">${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div>
${hint('dboard.bill.resultHint')}${d.projection ? `<p class="dnote">${esc(T(d.gapFrom ? 'dboard.bill.projectionGap' : 'dboard.bill.projection', { net: money(d.projection.net), expenses: money(d.projection.expenses) }))}</p>` : ''}
${p ? `<p class="dnote">${esc([T('dboard.bill.paid', { paid: money(p.paid), monthly: money(p.monthly) }), p.projected === null ? '' : T(d.running ? 'dboard.bill.projected' : 'dboard.bill.actual', { eur: money(p.projected) }), p.settle === null ? '' : T(p.settle >= 0 ? 'dboard.bill.credit' : 'dboard.bill.due', { eur: money(Math.abs(p.settle)) })].filter(Boolean).join(' · '))}</p>${hint('dboard.bill.prepayHint')}` : ''}
${d.noTariff ? `${hint('dboard.bill.noTariff')}${d.unpriced.import.runs.length ? hint('dboard.bill.noTariffDays', { days: runs(d.unpriced.import.runs) }) : ''}` : d.partial ? hint('dboard.costs.partial') : ''}${d.unpriced.export.runs.length ? hint('dboard.bill.noFeedTariff', { days: runs(d.unpriced.export.runs) }) : ''}${readOnly ? '' : `<p class="hint"><a href="/tariffs#c-billing">${esc(T('dboard.bill.toBilling'))}</a> · <a href="/tariffs#c-tariffs">${esc(T('dboard.bill.toTariffs'))}</a></p>`}`;

  const savings = d.savings
    ? `<dl class="drows">${d.savings.rows.map((r) => `<dt>${esc(T(`dboard.bill.save.${r.key}`))}<span class="hint">${esc(T(`dboard.bill.saveHint.${r.key}`))}</span></dt><dd>${esc(money(r.eur))}</dd>`).join('')}<dt class="dsum">${esc(T('dboard.bill.saved'))}</dt><dd class="dsum">${esc(money(d.savings.total))}</dd></dl>${hint('dboard.bill.savingsNote')}`
    : hint('dboard.kpi.savedNeeds');

  const carCard = () => {
    const c = d.car;
    const row = (label, value, h, cls = '') => `<dt${cls}>${esc(label)}${h ? `<span class="hint">${esc(h)}</span>` : ''}</dt><dd${cls}>${esc(value)}</dd>`;
    const toAdmin = (href, key) => (readOnly ? '' : `<p class="hint"><a href="${href}">${esc(T(key))}</a></p>`);
    const rows = row(T('dboard.bill.carKwh'), kwh(c.kWh))
      + row(T('dboard.bill.carCost'), money(c.eur), c.eur === null ? '' : T(`dboard.bill.carCostHint.${c.pooled ? c.solarValue : 'grid'}`))
      + (c.pvPct === null ? '' : row(T('dboard.bill.carShare'), T('dboard.bill.carShareValue', { pv: `${c.pvPct} %`, bat: `${c.batPct} %`, grid: `${Math.max(0, 100 - c.pvPct - c.batPct)} %` }), T('dboard.bill.carShareHint')))
      + row(T('dboard.bill.carKm'), `≈ ${nf(lang, c.km, 0)} km`, T('dboard.bill.carKmHint', { kwh: nf(lang, c.kwhPer100, 1) }))
      + (c.fuelEur === null ? '' : row(T(`dboard.bill.carFuel.${c.fuel}`), money(c.fuelEur), T('dboard.bill.carFuelHint', { l: nf(lang, c.lPer100, 1), price: nf(lang, c.fuelPrice, 3) })))
      + (c.saved === null ? '' : row(T(c.saved < 0 ? 'dboard.bill.carExtra' : 'dboard.bill.carSaved'), money(Math.abs(c.saved)), '', ' class="dsum"'));
    return `<dl class="drows">${rows}</dl>${c.fuelPrice === null ? `${hint('dboard.bill.carNoPrice')}${toAdmin('/tariffs#c-car', 'dboard.bill.carSetPrice')}` : ''}${hint('dboard.bill.carHomeOnly')}${c.comparedKWh < c.kWh ? hint('dboard.bill.carCompared', { kwh: kwh(c.comparedKWh) }) : ''}${c.since && c.since > d.from ? hint('dboard.bill.carSince', { date: fullDay(lang, c.since) }) : ''}${c.recorded ? '' : `${hint(c.configured ? 'dboard.bill.carNotRecorded' : 'dboard.bill.carImportOnly')}${toAdmin('/recording#energy-screen', c.configured ? 'dboard.bill.carRecord' : 'costs.car.toSources')}`}${c.partial ? hint('dboard.costs.partial') : ''}`;
  };

  // PV yield: feed-in, own use, battery use, EV vs. petrol; the other saving lines stay in the savings card
  const pvRow = (label, h, v) => `<dt>${esc(T(label))}${h ? `<span class="hint">${esc(h)}</span>` : ''}</dt><dd>${esc(money(v))}</dd>`;
  const pvCard = () => `<dl class="drows">${pvRow('dboard.bill.feed', kwh(d.pv.feedKWh), d.pv.feed)}${pvRow('dboard.bill.pvSun', d.pv.sunKWh === null ? '' : T('dboard.costs.selfUsed', { kwh: kwh(d.pv.sunKWh) }), d.pv.sun)}${pvRow('dboard.bill.pvBat', T('dboard.bill.pvBatHint'), d.pv.bat)}${d.pv.ev === null || d.pv.ev === undefined ? '' : pvRow('dboard.bill.pvEv', T('dboard.bill.pvEvHint'), d.pv.ev)}<dt class="dsum">${esc(T('dboard.bill.pvTotal'))}${d.pv.total !== null && d.pv.partial ? `<span class="hint">${esc(T('costs.q.partial'))}</span>` : ''}</dt><dd class="dsum">${esc(money(d.pv.total))}</dd></dl>${d.pv.total === null ? hint('dboard.bill.pvNoFeed') : ''}${hint('dboard.bill.pvNote')}`;

  const sec = (s, add = 0) => { const [year, month, day] = s.split('-').map(Number); return Math.round(zonedMs({ year, month, day: day + add }, 0, tz) / 1000); };
  const mids = d.buckets.map(([a, b]) => Math.round((sec(a) + sec(b, 1)) / 2));
  const series = (label, color, style, values, extra = {}) => ({ label, color, style, unit: '€', axis: 'left', points: values.map((v, i) => ({ t: mids[i], av: v, mn: v, mx: v })), ...extra });
  const plot = (id, title, list, o = {}) => card(id, ' ds4', title, list.some((s) => s.points.length)
    ? `<div class="dcharts">${chart.chart(list, { fromSec: sec(d.from), toSec: sec(d.to, 1), timeZone: tz, fallbackLabel: title, width: 1100, ...o })}</div>
<ul class="dlegend">${list.map((s) => `<li class="dleg-${esc(s.color)}${s.dash ? ' ddash' : ''}">${esc(s.label)} (${esc(s.unit)})</li>`).join('')}</ul>`
    : emptyState({ what: T('dboard.chart.emptyRange') }));
  const levels = d.levels.filter((l) => l.name).map((l, i) => series(l.name, STACK_COLORS[i % STACK_COLORS.length], 'bar', l.values));
  const sums = [series(T('dboard.bill.current'), 's4', 'line', d.cumulative.current), series(T('dboard.bill.previous'), 's5', 'line', d.cumulative.previous, { dash: true })].filter((s) => s.points.length);
  const saved = d.savings ? d.savings.values.map((v) => series(T(`dboard.bill.save.${v.key}`), SAVING_COLORS[v.key], 'bar', v.values)) : [];

  return `${nav}${d.gapFrom ? `<p class="dnote" id="b-gap">${esc(T('dboard.bill.gap', { date: fullDay(lang, d.gapFrom) }))}</p>` : ''}<div class="dgrid">${tiles}</div>
<div class="dgrid">
${card('b-table', ' ds2', T('dboard.bill.table'), table)}
${card('b-savings', ' ds2', T('dboard.bill.savings'), savings)}
${d.car ? card('b-car', ' ds2', T('costs.heading.car'), carCard()) : ''}
${d.pv ? card('b-pv', ' ds2', T('dboard.bill.pv'), pvCard()) : ''}
${plot('b-levels', T(`dboard.bill.chart.levels.${d.period}`), levels, { stack: true })}
${plot('b-sum', T('dboard.bill.chart.sum'), sums)}
${plot('b-saved', T(`dboard.bill.chart.saved.${d.period}`), saved, { stack: true })}
</div>`;
}

// ---- Weather tab: charts and day cards are server-rendered, tiles, compass and rain sums come from /static/dashboards.mjs
const nf = (lang, v, d = 1) => new Intl.NumberFormat(lang === 'de' ? 'de-DE' : 'en-GB', { maximumFractionDigits: d }).format(v);

function plot(list, T, tz, { fromSec, toSec }, title) {
  if (!list.length) return '';
  const series = list.map((s) => ({ ...s, label: T(`dboard.w.series.${s.key}`) }));
  return `${chart.chart(series, { fromSec, toSec, timeZone: tz, fallbackLabel: title })}
<ul class="dlegend">${series.map((s) => `<li class="dleg-${esc(s.color)}">${esc(s.label)}${s.unit ? ` (${esc(s.unit)})` : ''}</li>`).join('')}</ul>`;
}

const group = (T, key) => `<h2 class="dgroup">${esc(T(`dboard.w.group.${key}`))}</h2>`;

function weatherCharts(weather, range, lang, T, hb, readOnly) {
  const c = weather.charts(range);
  const fc = weather.forecast();
  const tz = weather.tz();
  const step = (what, href, label) => emptyState({ what: T(what), action: readOnly || !href ? null : { href, label: T(label) } });
  const card = (id, title, inner) => `<section class="card ds4" id="${id}" data-help="dboard.weather"><h2>${esc(title)}</h2>${hb('dboard.weather')}${inner}</section>`;
  const recorded = weather.data().recorded;
  const noHistory = recorded ? step('dboard.w.noValues') : step('dboard.w.noRecording', '#d-rec', 'dboard.chart.toRecording');
  const history = c.air.length || c.wind.length ? plot(c.air, T, tz, c, T('dboard.w.history')) + plot(c.wind, T, tz, c, T('dboard.w.history')) : noHistory;
  const rainBars = plot(c.rain.series, T, tz, c.rain, T('dboard.w.rainDays')) || noHistory;
  const off = () => step(`dboard.w.fc.${fc.state}`, '/forecast', fc.state === 'disabled' ? 'dboard.w.fc.enable' : 'dboard.weather.toForecast');
  const hourly = c.forecast.air.length || c.forecast.wind.length
    ? plot(c.forecast.air, T, tz, c.forecast, T('dboard.w.fc.hours')) + plot(c.forecast.wind, T, tz, c.forecast, T('dboard.w.fc.hours'))
    : fc.state === 'ok' ? step('dboard.w.fc.noHourly') : off();
  const val = (v, unit) => (v === null || v === undefined ? '–' : `${nf(lang, v, 0)} ${unit}`);
  const temp = (d, v, text, far, cls) => (d.ahead < TREND_FROM || v === null ? line(text, cls)
    : line(T(far, { from: nf(lang, v - tempSpread(d.ahead), 0), to: nf(lang, v + tempSpread(d.ahead), 0) })));
  const rain = (d) => (d.precip === null ? '–' : T('dboard.o.approx', { value: `${span(lang, around(d.precip, spread(d.ahead)))} mm` }));
  const days = fc.days.length
    ? `<p class="hint">${esc(T('dboard.o.far'))}${fc.provider === 'wunderground' ? ` ${esc(T('dboard.o.fiveDays'))}` : ''}</p><div class="ddays">${fc.days.map((d) => dayCard(d, lang, T,
      `${temp(d, d.max, val(d.max, '°C'), 'dboard.w.fc.maxRange', 'dday-t')}${temp(d, d.min, T('dboard.w.fc.min', { value: val(d.min, '°C') }), 'dboard.w.fc.minRange')}${line(T('dboard.w.fc.rain', { value: rain(d) }))}${d.chance === null ? '' : line(T('dboard.w.fc.chance', { value: val(d.chance, '%') }))}`)).join('')}</div>`
    : fc.state === 'ok' ? step('dboard.w.fc.noDays') : off();
  return `<div class="dgrid" id="d-chart">
${group(T, 'history')}
${card('d-whistory', T(range === '7d' ? 'dboard.w.history7' : 'dboard.w.history'), history)}
${card('d-wraindays', T('dboard.w.rainDays'), rainBars)}
${group(T, 'forecast')}
${card('d-wdays', T('dboard.w.fc.days'), days)}
${card('d-wforecast', T('dboard.w.fc.hours'), hourly)}
</div>`;
}

// admin: which value feeds which quantity (the user page has no picker)
function sourcePicker(weather, T, hb) {
  const label = (o) => `${T(o.source === 'other' ? 'dboard.w.src.other' : `warnings.source.${o.source}`)}: ${o.name}`;
  const fields = weather.sourceChoices().filter((c) => c.options.length).map((c) => {
    const auto = c.options.find((o) => o.id === c.auto);
    return `<label class="field"><span>${esc(T(`dboard.w.q.${c.key}`))}</span><select data-q="${esc(c.key)}"><option value="">${esc(auto ? T('dboard.w.src.auto', { name: label(auto) }) : T('dboard.w.src.autoNone'))}</option>${c.options.map((o) => `<option value="${esc(o.id)}"${o.id === c.chosen ? ' selected' : ''}>${esc(label(o))}</option>`).join('')}</select></label>`;
  }).join('');
  if (!fields) return '';
  return `<section class="card" id="d-wsources" data-help="dboard.weather">${hb('dboard.weather')}<details><summary>${esc(T('dboard.w.src.title'))}</summary>
<p class="hint">${esc(T('dboard.w.src.hint'))}</p><div class="fgrid">${fields}</div><div class="actions"><button type="button" id="d-wsave" class="primary">${esc(T('dboard.w.src.save'))}</button></div></details></section>`;
}

function weatherMain(weather, range, lang, T, hb, { readOnly = false } = {}) {
  const d = weather.data();
  const link = (href, key) => (readOnly ? '' : ` <a class="ac-empty-action" href="${href}">${esc(T(key))}</a>`);
  const station = d.station ? '' : `<section class="card" id="d-wnostation"><div class="ac-empty"><p>${esc(T(readOnly ? 'dboard.w.noStationUser' : 'dboard.w.noStation'))}</p>${link('/ecowitt', 'dboard.w.setupStation')}${d.forecast.state === 'disabled' ? link('/forecast', 'dboard.w.fc.enable') : ''}</div></section>`;
  if (!d.configured && !d.station) return `${station}${readOnly ? '' : sourcePicker(weather, T, hb)}`;
  const card = (id, cls, title) => `<section class="card${cls}" data-help="dboard.weather"><h2>${esc(title)}</h2>${hb('dboard.weather')}<div id="${id}"></div></section>`;
  return `${station}<div id="d-weather">${group(T, 'now')}<div class="dgrid" id="d-wtiles"></div>
${group(T, 'windRain')}<div class="dgrid">${card('d-compass', ' ds2', T('dboard.w.compass'))}${card('d-wrain', ' ds2', T('dboard.w.rain'))}</div>
${weatherCharts(weather, range, lang, T, hb, readOnly)}
<p class="hint" id="d-wsource"></p></div>
${readOnly ? '' : sourcePicker(weather, T, hb)}`;
}

// ---- Climate tab: all server-rendered; /static/dashboards.mjs only reloads #d-chart once a minute
function climateMain(climateView, { range, roomKey, lang, T, hb, readOnly = false, zones = null, money = true, sources = true }) {
  const d = climateView.data({ zones, money, sources });
  const base = readOnly ? '/dashboard?tab=climate' : '/dashboards/climate';
  if (!d.rooms.length) return `<section class="card" id="d-cnone" data-help="dboard.climate">${hb('dboard.climate')}${emptyState({ what: T('dboard.c.noRooms'), action: readOnly ? null : { href: '/climate', label: T('dboard.c.addZone') } })}</section>`;
  const c = climateView.charts(range, roomKey, zones);
  const tz = climateView.tz();
  const dash = (v, f) => (v === null || v === undefined ? '–' : f(v));
  const deg = (v) => dash(v, (x) => `${nf(lang, x)} °C`);
  const kwh = (v) => dash(v, (x) => `${nf(lang, x)} kWh`);
  const eur = (v) => `${new Intl.NumberFormat(lang === 'de' ? 'de-DE' : 'en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v)} €`;
  const card = (id, cls, title, inner) => `<section class="card${cls}" id="${id}" data-help="dboard.climate"><h2>${esc(title)}</h2>${hb('dboard.climate')}${inner}</section>`;
  const hint = (key, p) => `<p class="hint">${esc(T(key, p))}</p>`;
  const tile = (label, value, detail) => `<div class="card dkpi"><div class="dkpi-l">${esc(label)}</div><div class="dkpi-v">${esc(value)}</div><div class="dkpi-d">${esc(detail)}</div></div>`;
  const table = (head, rows) => `<div class="dtable"><table><thead><tr>${head.map((k) => `<th scope="col">${esc(T(k))}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
  const row = (first, cells, cls = '') => `<tr${cls}><th scope="row">${first}</th>${cells.map((v) => `<td>${v}</td>`).join('')}</tr>`;

  const rooms = table(['dboard.c.col.room', 'dboard.c.col.actual', 'dboard.c.col.target', 'dboard.c.col.valve', 'dboard.c.col.window', 'dboard.c.col.status'], d.rooms.map((r) => {
    const on = c.room && r.key === c.room.key;
    return row(`<a href="${esc(`${base}${base.includes('?') ? '&' : '?'}range=${range}&room=${encodeURIComponent(r.key)}`)}"${on ? ' aria-current="true"' : ''}>${esc(r.name)}</a>`, [
      esc(deg(r.current)), esc(deg(r.target)),
      r.valvePct === null ? '–' : `<meter min="0" max="100" value="${r.valvePct}" aria-label="${esc(T('dboard.c.col.valve'))}"></meter> ${r.valvePct} %`,
      r.window ? esc(T(`dboard.c.window.${r.window}`)) : '–', esc(T(`dboard.c.status.${r.status}`)),
    ], on ? ' class="on"' : '');
  }));
  const warnings = d.warnings.length
    ? `<ul class="dwarn">${d.warnings.map((w) => `<li>${esc(T(`dboard.c.warn.${w.type}`, { room: w.room, hours: w.hours }))}<small>${esc(w.type === 'target' ? T('dboard.c.warn.targetDetail', { current: deg(w.current), target: deg(w.target) }) : T('dboard.c.warn.valveDetail', { pct: w.valvePct }))}</small></li>`).join('')}</ul>`
    : hint(d.recorded ? 'dboard.c.warn.none' : 'dboard.c.warn.needsRecording');

  const series = c.series.map((s) => ({ ...s, label: T(`dboard.c.series.${s.key}`) }));
  const history = series.length
    ? `${chart.chart(series, { fromSec: c.fromSec, toSec: c.toSec, timeZone: tz, on: T('dboard.c.on'), off: T('dboard.c.off'), fallbackLabel: c.room.name })}
<ul class="dlegend">${series.map((s) => `<li class="dleg-${esc(s.color)}">${esc(s.label)}${s.unit ? ` (${esc(s.unit)})` : ''}</li>`).join('')}</ul>`
    : emptyState({ what: T('dboard.c.noHistory'), action: readOnly ? null : { href: '#d-rec', label: T('dboard.chart.toRecording') } });

  let heat = '';
  let effTile = '';
  if (d.sources) {
    const use = (v) => (!v ? '–' : `${kwh(v.kWh)}${money && v.eur !== null ? ` · ${eur(v.eur)}` : ''}`);
    const list = d.sources.length
      ? table(['dboard.c.col.source', 'dboard.c.col.kind', 'dboard.c.col.now', 'dboard.range.today', 'dboard.range.month'], d.sources.map((s) => row(esc(s.name), [
        esc(T(`dboard.c.kind.${s.kind}`)),
        esc([s.on === null ? '' : T(s.on ? 'dboard.c.on' : 'dboard.c.off'), s.w === null ? '' : `${nf(lang, s.w, 0)} W`].filter(Boolean).join(' · ') || '–'),
        esc(use(s.today)), esc(use(s.month)),
      ]))) + (d.sources.some((s) => !s.counted) ? `<p class="hint">${esc(T('dboard.c.notCounted'))}${readOnly ? '' : ` <a href="/tariffs#c-consumers">${esc(T('dboard.consumers.choose'))}</a>`}</p>` : '')
      : emptyState({ what: T('dboard.c.noSources'), action: readOnly ? null : { href: '#d-hsources', label: T('dboard.c.chooseSources') } });
    const m = d.efficiency;
    if (m.state === 'ok') effTile = tile(T('dboard.c.eff.tile'), `${nf(lang, m.value, 2)} kWh`, T('dboard.c.eff.explain', { n: m.days }));
    const fc = d.forecast;
    const outlook = !fc.days.length
      ? emptyState({ what: T(fc.state === 'ok' ? 'dboard.w.fc.noDays' : `dboard.w.fc.${fc.state}`), action: readOnly ? null : { href: '/forecast', label: T('dboard.weather.toForecast') } })
      : `<p class="hint">${esc(T('dboard.c.fc.sub'))}</p><div class="ddays">${fc.days.map((x) => {
        const k = tempSpread(x.ahead);
        const t = x.tAvg === null || x.ahead < TREND_FROM ? deg(x.tAvg === null ? null : Math.round(x.tAvg)) : T('dboard.o.degRange', { from: nf(lang, x.tAvg - k, 0), to: nf(lang, x.tAvg + k, 0) });
        const approx = (r, unit) => T('dboard.o.approx', { value: `${span(lang, r)} ${unit}` });
        return dayCard(x, lang, T, `${line(t, x.ahead < TREND_FROM ? 'dday-t' : '')}${x.hdd === null ? '' : line(T('dboard.c.fc.hdd', { value: nf(lang, x.hdd, 0) }))}${x.kWhRange ? line(approx(x.kWhRange, 'kWh')) : ''}${money && x.eurRange ? line(approx(x.eurRange, '€')) : ''}`);
      }).join('')}</div>
${fc.provider === 'wunderground' ? hint('dboard.o.fiveDays') : ''}${shortHint(fc, lang, T, tz)}${hint(d.efficiency.state === 'ok' ? 'dboard.c.fc.hint' : `dboard.c.eff.${d.efficiency.state}`, { n: d.efficiency.days })}`;
    heat = `${card('d-csources', ' ds4', T('dboard.c.sources'), list)}
${card('d-cforecast', ' ds4', T('dboard.c.fc.title'), `${outlook}${hint('dboard.c.eff.cop')}`)}`;
  }

  const lead = d.lead.length
    ? table(['dboard.c.col.room', 'dboard.c.col.lead', 'dboard.c.col.basis', 'dboard.c.col.next'], d.lead.map((l) => row(esc(l.name), [
      esc(T('dboard.c.lead.min', { n: l.min })),
      esc(l.source === 'learned' ? T('dboard.c.lead.learned', { rate: dash(l.rateKh, (v) => nf(lang, v, 2)) }) : T('dboard.c.lead.manual', { n: l.n, need: l.need })),
      esc(l.preheatFromMs ? hhmm(l.preheatFromMs, tz) : '–'),
    ])))
    : hint('dboard.c.lead.none');

  return `<div id="d-climate"><div id="d-chart">
<div class="dgrid">${tile(T('dboard.c.outdoor'), deg(d.outdoorC), '')}
${tile(T('dboard.c.demand'), dash(d.demandPct, (v) => `${v} %`), T('dboard.c.demandDetail', { n: d.heating, of: d.rooms.length }))}${effTile}</div>
<div class="dgrid">
${card('d-crooms', ' ds3', T('dboard.c.rooms'), rooms)}
${card('d-cwarn', '', T('dboard.c.warnings'), warnings)}
${card('d-chistory', ' ds4', T('dboard.c.history', { room: c.room.name }), history)}
${heat}
${card('d-clead', ' ds4', T('dboard.c.lead.title'), lead)}
</div></div></div>`;
}

// admin: which values are heat sources (the user page has no picker). Empty rows add a source, an empty choice removes one.
function heatSourcePicker(climateView, T, hb) {
  const options = climateView.sourceChoices();
  const chosen = climateView.settings().climate.heatSources;
  const rows = Math.min(MAX_SOURCES, Math.max(3, chosen.length + 1));
  const fields = Array.from({ length: rows }, (_, i) => {
    const s = chosen[i] || { entityId: '', kind: SOURCE_KINDS[Math.min(i, SOURCE_KINDS.length - 1)], onW: 20 };
    return `<div class="fgrid dhsource"><label class="field"><span>${esc(T('dboard.c.src.value'))}</span><select data-src="entityId"><option value="">${esc(T('dboard.c.src.none'))}</option>${options.map((o) => `<option value="${esc(o.id)}"${o.id === s.entityId ? ' selected' : ''}>${esc(`${o.name} (${o.capability === 'switch' ? T('dboard.c.src.switch') : o.unit})`)}</option>`).join('')}</select></label>
<label class="field"><span>${esc(T('dboard.c.col.kind'))}</span><select data-src="kind">${SOURCE_KINDS.map((k) => `<option value="${k}"${k === s.kind ? ' selected' : ''}>${esc(T(`dboard.c.kind.${k}`))}</option>`).join('')}</select></label>
<label class="field"><span>${esc(T('dboard.c.src.onW'))}</span><input type="number" data-src="onW" min="0" max="20000" step="1" value="${esc(s.onW)}"><span class="hint">${esc(T('dboard.c.src.onWHint'))}</span></label></div>`;
  }).join('');
  return `<section class="card" id="d-hsources" data-help="dboard.climate"><h2>${esc(T('dboard.c.src.title'))}</h2>${hb('dboard.climate')}
<p class="hint">${esc(T('dboard.c.src.hint'))}</p>${fields}<div class="actions"><button type="button" id="d-hsave" class="primary">${esc(T('dboard.c.src.save'))}</button></div></section>`;
}

// ---- Manager tab (admin only): the plan chart and the suggestion table are server-rendered, the other cards are built by /static/manager.mjs
const HINT_LINKS = { noBattery: '/tariffs#c-pool', noTariff: '/tariffs#c-tariffs', noPv: '/forecast', noSoc: '/recording#energy-screen' };

function managerMain(manager, lang, T, hb) {
  const plan = manager.plan();
  const card = (id, title, inner, help = 'dboard.manager') => `<section class="card ds4" id="${id}" data-help="dboard.manager"><h2>${esc(title)}</h2>${hb(help)}${inner}</section>`;
  const line = (key, label, color, axis, unit, value) => ({ key, label: T(label), color, axis, unit, style: 'line', points: plan.slots.filter((x) => value(x) !== null).map((x) => { const v = value(x); return { t: x.t, av: v, mn: v, mx: v }; }) });
  const series = [
    line('pv', 'mgr.plan.pv', 's3', 'left', 'kW', (x) => (x.pv === null ? null : x.pv * 4)),
    line('use', 'mgr.plan.use', 's5', 'left', 'kW', (x) => (x.use === null ? null : x.use * 4)),
    line('soc', 'mgr.plan.soc', 's4', 'right', '%', (x) => x.soc),
    line('cheap', 'mgr.plan.cheap', 's1', 'band', '', (x) => (x.buy === null ? null : x.cheap ? 1 : 0)),
  ].filter((s) => s.points.length);
  const graph = series.length
    ? `${chart.chart(series, { fromSec: plan.from, toSec: plan.to, timeZone: plan.tz, on: T('mgr.plan.yes'), off: T('mgr.plan.no'), fallbackLabel: T('mgr.plan.title') })}
<ul class="dlegend">${series.map((s) => `<li class="dleg-${esc(s.color)}">${esc(s.label)}${s.unit ? ` (${esc(s.unit)})` : ''}</li>`).join('')}</ul>`
    : '';
  const hints = plan.hints.map((h) => `<p class="hint">${esc(T(`mgr.hint.${h}`))}${HINT_LINKS[h] ? ` <a href="${HINT_LINKS[h]}">${esc(T('mgr.hint.fix'))}</a>` : ''}</p>`).join('');
  const when = (r) => `${dayName(lang, isoDay(r.from, plan.tz))} ${hhmm(r.from * 1000, plan.tz)}–${hhmm(r.to * 1000, plan.tz)}`;
  const table = plan.suggestions.length
    ? `<div class="dtable"><table><thead><tr>${['mgr.sugg.consumer', 'mgr.sugg.when', 'mgr.sugg.ct', 'mgr.sugg.why'].map((k) => `<th scope="col">${esc(T(k))}</th>`).join('')}</tr></thead><tbody>${plan.suggestions.map((r) => `<tr><th scope="row">${esc(r.name)}</th><td>${esc(when(r))}</td><td>${esc(nf(lang, r.ct))}</td><td>${esc(T(`mgr.sugg.${r.why}`))}</td></tr>`).join('')}</tbody></table></div>`
    : `<p class="hint">${esc(T('mgr.sugg.none'))}</p>`;
  return `<p class="hint">${esc(T('mgr.note'))}</p>
<div class="dgrid" id="d-manager">
${card('m-plan', T('mgr.plan.title'), `${graph}${hints}<h3>${esc(T('mgr.sugg.title'))}</h3>${table}`)}
${card('m-live', T('mgr.control.title'), `<p class="hint">${esc(T('mode.explain'))}</p><div id="m-control"></div>`)}
${card('m-consumers', T('mgr.cons.title'), '<div id="m-cons"></div>', 'dboard.managerCons')}
${card('m-battery', T('mgr.bat.title'), '<div id="m-calc"></div><div id="m-batform"></div>')}
${card('m-learn', T('mgr.learned.title'), fold('mgr.learned.fold', '<div id="m-learned"></div>', lang))}
${card('m-messages', T('mgr.msg.title'), fold('mgr.msg.fold', '<div id="m-notify"></div>', lang))}
</div>`;
}

// Dashboard rules of the user page, between app.css and dashboard/glass.css (web/user.js; the user port's CSP forbids inline styles).
// ponytail: one copy of the admin dashboard rules; the markers are pinned by test
const [CSS_FROM, CSS_TO] = ['/* dashboards (', '/* energy manager tab'].map((m) => {
  const i = ADMIN_CSS.indexOf(m);
  if (i < 0) throw new Error(`admin.css marker missing: ${m}`);
  return i;
});
const USER_CSS = `${ADMIN_CSS.slice(CSS_FROM, CSS_TO)}${chart.CHART_STYLE}`;

// the app's theme and glass defaults; /dashboard/theme.js replaces them with the stored choice before first paint
const userHead = (lang, title, theme = true) => `<!doctype html><html lang="${esc(lang)}" data-theme="dark" data-glass="on"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0A121A"><title>${title}</title><link rel="icon" type="image/svg+xml" href="/icons/icon.svg">${theme ? '<link rel="stylesheet" href="/dashboard/style.css"><script src="/dashboard/theme.js"></script>' : ''}</head>`;
const BACK = { energy: '/#/energy', costs: '/#/energy', climate: '/#/climate', weather: '/#/home' };

// The user port's page: no admin rail, no help buttons, no write control, no link to an admin page.
function userPage({ view, weather = null, climateView = null, climateOpts = {}, billingView = null, billing = null, tab = 'energy', tabs = ['energy'], range, lang, money, guest, theme = true, day = null }) {
  const T = (k, p) => i18n.t(lang, k, p);
  const body = tab === 'weather' ? weatherMain(weather, range, lang, T, () => '', { readOnly: true })
    : tab === 'costs' ? billingMain(billingView, { ...billing, base: '/dashboard?tab=costs&', lang, T, hb: () => '', readOnly: true })
    : tab === 'climate' ? climateMain(climateView, { ...climateOpts, range, lang, T, hb: () => '', readOnly: true, money })
    : view.configured()
      ? energyMain(view, range, T, () => '', { readOnly: true, costs: money, history: !guest, lang, day, outlook: !guest && climateView ? climateView.energyOutlook({ money }) : null })
      : `<section class="card">${emptyState({ what: T('dboard.energy.noSourcesUser') })}</section>`;
  const nav = tabs.length < 2 ? '' : `<nav class="dseg" aria-label="${esc(T('dboard.tabs.aria'))}">${tabs.map((t) => `<a href="/dashboard${t === 'energy' ? '?tab=energy' : `?tab=${t}`}"${t === tab ? ' aria-current="page" class="on"' : ''}>${esc(T(`dboard.tab.${t}`))}</a>`).join('')}</nav>`;
  const ranges = tab === 'costs' ? '' : tab === 'energy' ? rangeNav(T, range, '/dashboard', guest ? ['today'] : RANGES)
    : rangeNav(T, range, `/dashboard?tab=${tab}${climateOpts.roomKey ? `&room=${encodeURIComponent(climateOpts.roomKey)}` : ''}`, WEATHER_RANGES);
  return `${userHead(lang, `${esc(T('dboard.title'))} - 1 Controller`, theme)}
<body class="dash" data-api="/api/v1/app/dash/${tab}" data-readonly="1">
<header class="top"><a class="chip" id="d-back" href="${BACK[tab]}">${esc(T('dboard.toApp'))}</a><h1 class="top-greet">${esc(T('dboard.title'))}</h1></header>
<main id="main" class="ac-main">
<p id="msg" role="status" aria-live="polite"></p>
<div class="dbar">${nav}<span class="hint" id="d-stamp"></span>${ranges}</div>
${body}
</main><script type="module" src="/dashboard/dashboards.mjs"></script></body></html>`;
}

// shown without a session (401): a way to the sign-in of the app
const userSignInPage = (lang) => `${userHead(lang, '1 Controller')}<body><main class="login"><h1>${esc(i18n.t(lang, 'dboard.title'))}</h1><a class="chip" href="/">${esc(i18n.t(lang, 'dboard.signIn'))}</a></main></body></html>`;

function dashboardPage({ view, weather, climateView, billingView, manager = null }, tab, range, lang = i18n.household(), roomKey = null, day = null, billing = { period: 'month', offset: 0 }) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const tabs = `<nav class="dseg" aria-label="${esc(T('dboard.tabs.aria'))}">${['energy', 'costs', ...TABS.slice(1), ...(manager ? ['manager'] : [])].map((t) => `<a href="/dashboards/${t}"${t === tab ? ' aria-current="page"' : ''}>${esc(T(`dboard.tab.${t}`))}</a>`).join('')}</nav>`;
  const ranges = rangeNav(T, range, `/dashboards/${tab}${tab === 'climate' && roomKey ? `?room=${encodeURIComponent(roomKey)}` : ''}`, tab === 'energy' ? RANGES : WEATHER_RANGES);
  if (tab === 'manager') {
    return shell({
      title: T('nav.automation.manager'), lang, active: '/dashboards/manager', css: chart.CHART_STYLE,
      body: `<p id="msg" role="status" aria-live="polite"></p>
<div class="dbar">${tabs}</div>
${managerMain(manager, lang, T, hb)}
<script type="module" src="/static/manager.mjs"></script>`,
    });
  }
  if (tab === 'costs') {
    return shell({
      title: T('dboard.title'), lede: T('dboard.bill.lede'), lang, active: '/dashboards/costs', css: chart.CHART_STYLE,
      body: `<p id="msg" role="status" aria-live="polite"></p>
<div class="dbar">${tabs}</div>
${billingMain(billingView, { ...billing, base: '/dashboards/costs?', lang, T, hb })}
<script type="module" src="/static/dashboards.mjs"></script>`,
    });
  }
  let main;
  if (tab === 'energy') {
    if (!view.configured()) {
      main = `<section class="card" id="d-setup" data-help="page.home.dashboards">${hb('page.home.dashboards')}${emptyState({ what: T('dboard.energy.noSources'), action: { href: '/recording#energy-screen', label: T('dboard.energy.chooseSources') } })}</section>`;
    } else {
      main = energyMain(view, range, T, hb, { lang, day, outlook: climateView.energyOutlook() });
    }
  } else if (tab === 'weather') {
    main = `${weatherMain(weather, range, lang, T, hb)}<p><a href="/ecowitt">${esc(T('dboard.weather.toStations'))}</a> · <a href="/forecast">${esc(T('dboard.weather.toForecast'))}</a> · <a href="/history">${esc(T('dboard.toHistory'))}</a></p>`;
  } else {
    main = `${climateMain(climateView, { range, roomKey, lang, T, hb })}${heatSourcePicker(climateView, T, hb)}<p><a href="/climate">${esc(T('dboard.climate.toClimate'))}</a> · <a href="/history">${esc(T('dboard.toHistory'))}</a></p>`;
  }
  const recCard = `<section class="card drec" id="d-rec" data-help="dboard.record"><p id="d-rectext" role="status">${esc(T('dboard.rec.loading'))}</p>${hb('dboard.record')}
<div class="drec-right"><button type="button" id="d-recopen" class="primary">${esc(T('dboard.rec.enable'))}</button><a href="/recording">${esc(T('dboard.rec.manage'))}</a></div></section>`;
  // the weather tab shows the offer to record above its content
  if (tab === 'weather') main = `${recCard}${main}`; else main += recCard;
  return shell({
    title: T('dboard.title'), lede: T('dboard.lede'), lang, active: `/dashboards/${tab}`, css: chart.CHART_STYLE,
    body: `<p id="msg" role="status" aria-live="polite"></p>
<div class="dbar">${tabs}<span class="hint" id="d-stamp"></span>${ranges}</div>
${main}
<dialog id="d-dlg" class="ddlg" aria-labelledby="d-dlg-h"><h2 id="d-dlg-h">${esc(T('dboard.rec.enable'))}</h2>
<p class="hint">${esc(T('dboard.rec.dialogHint'))}</p><div id="d-dlgrows" class="ddlg-rows"></div><p class="hint" id="d-dlgsum" role="status"></p>
<div class="actions end"><button type="button" id="d-cancel">${esc(T('dboard.rec.cancel'))}</button><button type="button" id="d-confirm" class="primary">${esc(T('dboard.rec.confirm'))}</button></div></dialog>
<script type="module" src="/static/dashboards.mjs"></script>`,
  });
}

function createDashboardRoutes({ db, registry, recorder, energy, costs, climate = null, forecast = null, manager = null, now = Date.now }) {
  const view = createEnergyView({ energy, costs, registry, recorder, forecast, now });
  const weather = createWeatherView({ db, registry, recorder, climate, forecast, tz: () => costs.timeZone(), now });
  const rec = createDashboardRecording({ db, registry, recorder, energy, costs, climate });
  const climateView = createClimateView({ db, registry, recorder, climate, costs, energy, forecast, now, learnedUse: manager ? (d, h) => manager.expectedDayKWh(d, h) : undefined });
  const billingView = createBillingView({ costs, energy, recorder, now });
  // url is the path only: the admin server hands the query over as params
  return async (req, res, { url: path, params: q = new URLSearchParams(), rawBody, json }) => {
    const pick = (list) => (list.includes(q.get('range')) ? q.get('range') : list[0]);
    const range = pick(RANGES);
    const page = /^\/dashboards(?:\/(energy|costs|climate|weather|manager))?$/.exec(path);
    if (page) {
      if (req.method !== 'GET' || (page[1] === 'manager' && !manager)) return false;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const tab = page[1] || 'energy';
      res.end(dashboardPage({ view, weather, climateView, billingView, manager }, tab, tab === 'energy' ? range : pick(WEATHER_RANGES), i18n.household(), q.get('room'), q.get('day'), pickPeriod(q)));
      return true;
    }
    if (req.method === 'GET' && path === '/api/v1/dashboards/energy/live') { json(view.data(range)); return true; }
    if (req.method === 'GET' && path === '/api/v1/dashboards/weather/live') { json(weather.data()); return true; }
    if (req.method === 'GET' && path === '/api/v1/dashboards/climate/live') { json(climateView.data()); return true; }
    if (path === '/api/v1/dashboards/settings') {
      const heat = () => climateView.settings().climate.heatSources.length > 0;
      if (req.method === 'GET') { json({ ...weather.settings(), ...(heat() ? climateView.settings() : {}) }); return true; }
      if (req.method !== 'PUT') return false;
      const body = parse(rawBody);
      try { json(body && body.climate ? climateView.saveSettings(body) : weather.saveSettings(body)); } catch (err) { json({ error: err.message, code: 'dboard.sources' }, 400); }
      return true;
    }
    const m = /^\/api\/v1\/dashboards\/(energy|climate|weather)\/recording$/.exec(path);
    if (!m) return false;
    if (req.method === 'GET') { json(rec.needs(m[1])); return true; }
    if (req.method === 'POST') {
      try { json(rec.activate(m[1], parse(rawBody))); } catch (err) { json({ error: err.message, code: 'dboard.invalid' }, 400); }
      return true;
    }
    return false;
  };
}

module.exports = { createDashboardRoutes, dashboardPage, userPage, userSignInPage, euroBlocks, USER_CSS };
