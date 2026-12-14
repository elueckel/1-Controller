'use strict';

const { shell: adminShell, whoCanSee, helpButton, fold } = require('../web/adminShell');
const i18n = require('../core/i18n');
const { esc } = require('../web/admin');
const { crud } = require('../web/coreApi');
const ds = require('./downsample');
const agg = require('./aggregate');
const { unitFor } = require('./aggregates');
const chart = require('./chart');
const { FIELDS } = require('./energy');
const { typeKey, typeText } = require('../core/deviceType');

const REC = '/api/v1/recording';
const TEN_YEARS_MS = 10 * 366 * 86400 * 1000;
const RANGES = { '24h': 86400, '7d': 7 * 86400, '30d': 30 * 86400, '365d': 365 * 86400 };
const MAX_SERIES = 6; // values per /history chart; each costs one range query
const RESOLUTIONS = ['auto', 'raw', 'hour', 'day'];
const MAX_RAW_ROWS = 50000; // one raw response above this is refused (413): every row becomes a JSON object on the main thread
const ACTIONS = ['run', 'flush', 'vacuum'];

const isNumeric = (v) => typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
const label = (e) => `${e.room ? `${e.room} / ` : ''}${e.alias || e.name}`;
const trim2 = (v) => (Number.isFinite(v) ? String(Number(v.toFixed(2))) : '-');

const tt = (lang) => (k, p) => i18n.t(lang, k, p);

function shell({ title, active, lede, lang, body, status = null, css = '' }) {
  return adminShell({ title, active, lede, lang, css, status, body });
}

const options = (list, selected) => list.map(([v, t]) => `<option value="${esc(v)}"${v === selected ? ' selected' : ''}>${esc(t)}</option>`).join('');
// Long value lists: labels are "Room / Name · Model"; group by the room (optgroup) and sort, so ~100 values stay findable. Labels without a room stay on top, ungrouped.
const groupedOptions = (list, selected) => {
  const byRoom = new Map();
  const plain = [];
  for (const [v, t] of list) {
    const i = typeof t === 'string' ? t.indexOf(' / ') : -1;
    if (i > 0) { const room = t.slice(0, i); if (!byRoom.has(room)) byRoom.set(room, []); byRoom.get(room).push([v, t.slice(i + 3)]); } else plain.push([v, t]);
  }
  const by = (x, y) => x[1].localeCompare(y[1], 'de', { numeric: true });
  return options(plain.sort(by), selected) + [...byRoom.keys()].sort((x, y) => x.localeCompare(y, 'de', { numeric: true })).map((room) => `<optgroup label="${esc(room)}">${options(byRoom.get(room).sort(by), selected)}</optgroup>`).join('');
};

const enc = encodeURIComponent;
const BRANDS = { hm: 'Homematic', shelly: 'Shelly', sigenergy: 'Sigenergy', ecowitt: 'Ecowitt', wunderground: 'Wunderground' };
const connLabel = (c, T) => BRANDS[c] || (['hue', 'derived', 'climate', 'forecast'].includes(c) ? T(`rules.ui.pk.conn.${c}`) : c || '');
const capLabel = (c, T) => { const k = `cap.${c}`; const v = T(k); return v === k ? c || '' : v; };

// Where does one recorded value show up? Pure: everything comes in through ctx
// ctx: {T, recorded, hasData, energy (settings), aggregates [{id, name, sourceEntityId}], mail (settings or null), zones [{name, temperatureEntityId}]}
// -> [{kind, text, href, tone}] ('' = normal, 'muted', 'warn'). Hrefs are fixed paths or #anchors built from our own ids.
function usesOf(id, ctx) {
  const T = ctx.T;
  const out = [];
  if (ctx.recorded || ctx.hasData) out.push({ kind: 'history', text: T(ctx.hasData ? 'recording.use.history' : 'recording.use.historySoon'), href: `/history?entity=${enc(id)}`, tone: ctx.hasData ? '' : 'muted' });
  const mapped = Object.keys(FIELDS).filter((k) => ctx.energy && ctx.energy[k] === id);
  for (const k of mapped) out.push({ kind: 'energy', text: T('recording.use.energy', { field: T(`energy.field.${k}`) }), href: `#e-${k}`, tone: '' });
  for (const a of (ctx.aggregates || []).filter((x) => x.sourceEntityId === id)) {
    out.push(ctx.recorded
      ? { kind: 'aggregate', text: T('recording.use.aggregate', { name: a.name }), href: `#agg-${a.id}`, tone: '' }
      : { kind: 'notRecorded', text: T('recording.use.notRecorded', { name: a.name }), href: `#agg-${a.id}`, tone: 'warn' });
  }
  const m = ctx.mail && ctx.mail.enabled ? ctx.mail : null;
  if (m && m.energy && mapped.length) out.push({ kind: 'mailEnergy', text: T('recording.use.mailEnergy'), href: '/mail-reports', tone: '' });
  if (m && m.heating && ctx.recorded) for (const z of (ctx.zones || []).filter((x) => x.temperatureEntityId === id)) out.push({ kind: 'mailHeating', text: T('recording.use.mailHeating', { zone: z.name }), href: '/mail-reports', tone: '' });
  return out;
}

const chipList = (chips) => `<ul class="rec-chips">${chips.map((c) => `<li class="rec-chip${c.tone ? ` ${c.tone}` : ''}">${c.href ? `<a href="${esc(c.href)}">${esc(c.text)}</a>` : esc(c.text)}</li>`).join('')}</ul>`;
const USE_TYPES = ['rule', 'scene', 'panel', 'zone', 'lighting', 'manager'];

const retentionPolicies = () => Object.entries(ds.RETENTION);

function recordingPage({ rows, aggregates, status, tz, energy }, lang = i18n.household()) {
  const T = tt(lang);
  const hb = (id) => helpButton(id, T('shell.help'));
  const when = (ms) => (ms ? i18n.fmtDateTime(lang, ms, tz) : '');
  const pol = (v) => (v === null ? '' : String(v));
  const retOptions = (sel) => retentionPolicies().map(([k, p]) => `<option value="${esc(k)}" data-raw="${pol(p.rawDays)}" data-hour="${pol(p.hourDays)}" data-day="${pol(p.dayDays)}"${k === sel ? ' selected' : ''}>${esc(T(`retention.${k}.label`))}</option>`).join('');
  const shown = rows.filter((r) => r.recorded || r.lastSeen).sort((a, b) => (a.room || '￿').localeCompare(b.room || '￿') || a.label.localeCompare(b.label));
  const sub = (r) => [r.alias && r.alias !== r.deviceName ? T('alias.original', { name: r.deviceName }) : '', typeText(T, r.model), capLabel(r.capability, T), r.unit, connLabel(r.connector, T), r.lastSeen ? T('recording.lastAt', { time: when(r.lastSeen) }) : ''].filter(Boolean).join(' · ');
  // one row; tpl = the blank row of <template id="rec-tpl"> that recording.mjs fills for a value added through the picker
  const row = (r, tpl) => `<tr data-id="${esc(r.entityId)}" data-recorded="${r.recorded ? 1 : 0}" data-room="${esc(r.room)}" data-cap="${esc(r.capability)}" data-conn="${esc(r.connector)}" data-avail="${r.available ? 1 : 0}" data-mode="${esc(r.mode)}" data-interval="${esc(r.intervalS)}" data-retention="${esc(r.retention)}"${tpl ? ' data-new="1"' : ''}>
<td class="rec-name"><strong class="rec-label">${esc(r.label)}</strong>${tpl ? '' : `<button type="button" class="rec-alias" data-act="rec-alias" data-alias="${esc(r.alias || '')}" data-name="${esc(r.deviceName)}" aria-label="${esc(T('alias.editOf', { name: r.label }))}">${esc(T('alias.edit'))}</button>`}${r.available ? '' : ` <span class="rec-badge warn">${esc(T('rules.ui.pk.unavailable'))}</span>`}${!tpl && !r.recorded ? ` <span class="rec-badge">${esc(T('recording.state.stopped'))}</span>` : ''}<span class="hint rec-sub">${esc(tpl ? '' : sub(r))}</span></td>
<td><div class="rec-mode"><select class="mode" aria-label="${esc(T('recording.modeOf', { name: r.name }))}">${options([['on-change', T('recording.mode.onChange')], ['interval', T('recording.mode.interval')]], r.mode)}</select>
<span class="rec-int"${r.mode === 'interval' ? '' : ' hidden'}><input class="interval" type="number" min="10" max="3600" value="${esc(r.intervalS)}" aria-label="${esc(T('recording.intervalOf', { name: r.name }))}"> <span>${esc(T('recording.seconds'))}</span></span></div></td>
<td><select class="retention" aria-label="${esc(T('recording.retentionOf', { name: r.name }))}">${retOptions(r.retention)}</select></td>
<td class="rec-uses">${tpl ? `<ul class="rec-chips"><li class="rec-chip muted">${esc(T('recording.preview'))}</li></ul><p class="hint rec-also"></p>` : chipList(r.uses)}</td>
<td><div class="row-actions">${tpl ? `<button type="button" data-act="rec-remove-new">${esc(T('recording.removeNew'))}</button>` : `${r.recorded ? `<button type="button" data-act="rec-stop" aria-label="${esc(T('recording.stopOf', { name: r.name }))}">${esc(T('recording.stop'))}</button>` : `<button type="button" data-act="rec-resume" aria-label="${esc(T('recording.resumeOf', { name: r.name }))}">${esc(T('recording.resume'))}</button>`}
${r.lastSeen ? `<button type="button" class="danger" data-act="hist-delete" aria-label="${esc(T('recording.deleteHistoryOf', { name: r.name }))}">${esc(T('recording.deleteHistory'))}</button>` : ''}`}</div></td></tr>`;
  const blank = { entityId: '', label: '', name: '', alias: '', deviceName: '', model: '', room: '', capability: '', connector: '', available: true, recorded: false, mode: 'on-change', intervalS: 60, retention: ds.DEFAULT_RETENTION, lastSeen: null, uses: [] };
  let body = '';
  let group = null;
  for (const r of shown) {
    if (r.room !== group) { group = r.room; body += `<tr class="rec-grp"><th colspan="5" scope="colgroup">${esc(group || T('rules.ui.noRoom'))}</th></tr>\n`; }
    body += `${row(r)}\n`;
  }
  const uniq = (f) => [...new Set(shown.map(f).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const filter = `<div class="rec-filter" id="rec-filter" role="search" aria-label="${esc(T('recording.filter.q'))}">
<div class="field"><label for="rf-q">${esc(T('recording.filter.q'))}</label><input type="search" id="rf-q" placeholder="${esc(T('recording.filter.qPh'))}"></div>
<div class="field"><label for="rf-room">${esc(T('recording.filter.room'))}</label><select id="rf-room"><option value="">${esc(T('panels.allRooms'))}</option>${uniq((r) => r.room).map((x) => `<option value="${esc(x)}">${esc(x)}</option>`).join('')}${shown.some((r) => !r.room) ? `<option value="__none__">${esc(T('rules.ui.noRoom'))}</option>` : ''}</select></div>
<div class="field"><label for="rf-cap">${esc(T('recording.filter.kind'))}</label><select id="rf-cap"><option value="">${esc(T('panels.allKinds'))}</option>${uniq((r) => r.capability).map((x) => `<option value="${esc(x)}">${esc(capLabel(x, T))}</option>`).join('')}</select></div>
<div class="field"><label for="rf-conn">${esc(T('recording.filter.conn'))}</label><select id="rf-conn"><option value="">${esc(T('recording.filter.allConns'))}</option>${uniq((r) => r.connector).map((x) => `<option value="${esc(x)}">${esc(connLabel(x, T))}</option>`).join('')}</select></div>
<div class="field"><label for="rf-avail">${esc(T('recording.filter.avail'))}</label><select id="rf-avail">${options([['', T('recording.filter.availAll')], ['yes', T('recording.filter.availYes')], ['no', T('recording.filter.availNo')]], '')}</select></div>
<div class="rec-filter-end"><span id="rf-count" role="status">${esc(T('recording.filter.count', { shown: shown.length, total: shown.length }))}</span> <button type="button" id="rf-reset">${esc(T('recording.filter.reset'))}</button></div>
</div>`;
  const legend = `<dl class="rec-legend">${Object.keys(ds.RETENTION).map((k) => `<dt>${esc(T(`retention.${k}.label`))}</dt><dd>${esc(T(`retention.${k}.desc`))}</dd>`).join('')}</dl>`;
  const recTab = `<section class="card" id="recording-entities" data-help="recording.where"><div class="card-head"><h2>${esc(T('recording.entities'))}</h2>${hb('recording.where')}<div class="actions"><button type="button" id="rec-add">${esc(T('recording.addValue'))}</button></div></div>
<p class="hint">${esc(T('recording.whereHint'))}</p>
<details class="ac-adv" open><summary>${esc(T('recording.retentionLegend'))}</summary>${legend}</details>
${filter}
<p class="empty" id="rec-empty"${shown.length ? ' hidden' : ''}>${esc(T('recording.noRecorded'))}</p>
<p class="empty" id="rec-none" hidden>${esc(T('recording.filter.none'))}</p>
<div class="tablewrap"><table id="rec-table" class="rec-table"><thead><tr><th>${esc(T('recording.colName'))}</th><th>${esc(T('recording.colMode'))}</th><th>${esc(T('recording.colRetention'))}</th><th>${esc(T('recording.colWhere'))}</th><th>${esc(T('recording.colActions'))}</th></tr></thead>
<tbody id="rec-new" hidden><tr class="rec-grp"><th colspan="5" scope="colgroup">${esc(T('recording.new'))}</th></tr></tbody>
<tbody id="rec-body">
${body}</tbody></table></div>
<template id="rec-tpl">${row(blank, true)}</template>
<div class="savebar rec-savebar" id="rec-savebar" hidden><span id="rec-dirty" role="status"></span><div class="actions"><button type="button" id="rec-discard">${esc(T('recording.discard'))}</button><button type="button" class="primary" data-act="rec-save-all">${esc(T('common.save'))}</button></div></div></section>`;

  const aggUses = (a) => (a.uses && a.uses.length ? chipList(a.uses.map((u) => ({ text: T(`recording.use.${USE_TYPES.includes(u.type) ? u.type : 'rule'}`, { name: u.name }), href: u.href, tone: '' }))) : `<span class="hint">${esc(T('recording.use.none'))}</span>`);
  const aggs = aggregates.map((a) => `<tr id="agg-${esc(a.id)}" data-id="${esc(a.id)}"><td>${esc(a.name)}</td><td>${esc(a.sourceName)}${a.sourceRecorded === false ? ` <span class="rec-badge warn">${esc(T('recording.use.notRecordedShort'))}</span>` : ''}</td><td>${esc(T(`recording.stat.${a.stat}`))}</td>
<td>${esc(a.align === 'rolling' ? T('recording.window.rollingOf', { hours: a.windowH }) : T(`recording.align.${a.align}`))}</td><td>${a.available ? esc(`${a.value} ${a.unit}`) : esc(T('recording.unavailable'))}</td><td>${aggUses(a)}</td>
<td><button type="button" class="danger" data-act="agg-delete" aria-label="${esc(T('recording.deleteSummaryOf', { name: a.name }))}">${esc(T('common.delete'))}</button></td></tr>`).join('\n');
  const sumTab = `<section class="card" id="recording-summaries" data-help="page.energy.storage"><h2>${esc(T('recording.summaries'))}</h2>
<p class="hint">${esc(T('recording.summariesHint'))}</p>
${aggregates.length ? `<div class="tablewrap"><table><thead><tr><th>${esc(T('recording.colName'))}</th><th>${esc(T('recording.colSource'))}</th><th>${esc(T('recording.colCalc'))}</th><th>${esc(T('recording.colWindow'))}</th><th>${esc(T('recording.colValue'))}</th><th>${esc(T('recording.colWhere'))}</th><th>${esc(T('recording.colActions'))}</th></tr></thead><tbody>
${aggs}
</tbody></table></div>` : `<p class="empty">${esc(T('recording.noSummaries'))}</p>`}
<div class="fgrid">
<div class="field"><label for="aname">${esc(T('recording.colName'))}</label><input type="text" id="aname" maxlength="80"></div>
<div class="field"><label for="asource-pick">${esc(T('recording.colSource'))}</label><button type="button" id="asource-pick" class="pk-add">${esc(T('recording.sourceNone'))}</button><input type="hidden" id="asource"></div>
<div class="field"><label for="astat">${esc(T('recording.colCalc'))}</label><select id="astat">${options(agg.STATS.map((s) => [s, T(`recording.stat.${s}`)]), 'avg')}</select></div>
<div class="field"><label for="awindow">${esc(T('recording.windowHours'))}</label><input type="number" id="awindow" min="1" max="8760" value="24"><span class="hint">${esc(T('recording.windowHint'))}</span></div>
<div class="field"><label for="aalign">${esc(T('recording.colWindow'))}</label><select id="aalign">${options([['rolling', T('recording.align.rolling')], ['today', T('recording.align.today')], ['yesterday', T('recording.align.yesterday')]], 'rolling')}</select></div>
<label class="field field-inline" id="arec-field" hidden><input type="checkbox" id="arec"> ${esc(T('recording.recordSource'))}</label>
</div>
<p class="hint" id="apreview" role="status"></p>
<p class="hint">${esc(T('recording.summariesAi'))}</p>
<div class="actions"><button type="button" data-act="agg-add" class="primary">${esc(T('recording.add'))}</button></div></section>`;

  const st = status;
  const eSelect = ([k, cap]) => `<div class="field"><label for="e-${k}">${esc(T(`energy.field.${k}`))}</label><select id="e-${k}" data-field="${k}">${options([['', T('energy.notSet')], ...energy.options[cap]], energy.settings[k] || '')}</select>
<button type="button" class="pk-add" data-pick="${k}" data-cap="${cap}">${esc(T('recording.pick.open'))}</button>
<span class="hint">${esc(T(`energy.where.${k}`))}</span><span class="hint" id="e-${k}-rec" role="status"></span></div>`;
  const energyTab = `<section class="card" id="energy-screen" data-help="energy.screen"><h2>${esc(T('energy.heading'))}</h2>${hb('energy.screen')}
<p class="hint">${esc(T('energy.hint'))}</p>
<div class="fgrid cols2">
${Object.entries(FIELDS).map(eSelect).join('\n')}
<div class="field"><label for="e-visibleTo">${esc(T('who.label'))}</label>${whoCanSee({ id: 'e-visibleTo', value: energy.settings.visibleTo, lang })}</div>
</div>
<div class="actions"><button type="button" data-act="energy-save" class="primary">${esc(T('common.save'))}</button></div></section>`;

  const stateText = ['off', 'ok', 'failed', 'full', 'degraded'].includes(st.state) ? T(`recording.state.${st.state}`) : st.state;
  const storageTab = `<section class="card" id="recording-state" data-help="page.energy.storage"><h2>${esc(T('recording.recorder'))}</h2>
<p class="hint">${esc(T('recording.stateLine'))} <strong>${esc(stateText)}</strong>${st.lastError ? ` (${esc(st.lastError)})` : ''}. ${esc(T('recording.statsLine', { series: st.series, raw: st.raw, hour: st.hour, day: st.day, kib: Math.round(st.bytes / 1024), buffered: st.buffered, dropped: st.dropped }))}</p>
${fold('recording.advanced', `<p class="hint">${esc(T('recording.advancedHint'))}</p>
<div class="actions"><button type="button" data-act="maint" data-action="vacuum">${esc(T('recording.vacuum'))}</button> <button type="button" class="danger" data-act="reset">${esc(T('recording.reset'))}</button></div>`, lang)}
<div class="actions"><button type="button" class="primary" data-act="maint" data-action="run">${esc(T('recording.run'))}</button> <button type="button" data-act="maint" data-action="flush">${esc(T('recording.flush'))}</button></div></section>`;

  const tabs = [['rec', `${T('recording.tab.rec')} (${shown.length})`, recTab], ['summaries', `${T('recording.summaries')} (${aggregates.length})`, sumTab], ['energy', T('recording.tab.energy'), energyTab], ['storage', T('recording.recorder'), storageTab]];
  const tablist = `<div role="tablist" class="chips" id="rtabs" aria-label="${esc(T('recording.tabs.aria'))}" hidden>${tabs.map(([k, text], i) => `<button type="button" class="chip" role="tab" id="tab-${k}" data-tab="${k}" aria-selected="${i === 0}" aria-controls="panel-${k}"${i ? ' tabindex="-1"' : ''}>${esc(text)}</button>`).join('')}</div>`;
  const panels = tabs.map(([k, , html]) => `<div role="tabpanel" id="panel-${k}" data-panel="${k}" aria-labelledby="tab-${k}">\n${html}\n</div>`).join('\n');
  const stText = T('recording.statusShort', { state: stateText, series: st.series, mb: i18n.fmtNumber(lang, st.bytes / 1048576, 1) });
  return shell({ title: T('recording.title'), active: '/recording', lede: T('recording.lede'), lang, status: { level: st.state === 'ok' ? 'ok' : 'warn', text: stText }, body: `<p id="msg" role="status" aria-live="polite"></p>
${tablist}
${panels}
<script type="module" src="/static/recording.mjs"></script>` });
}

function historyPage({ seriesList, ids, items, missing, truncated, range, tz, fromSec, toSec, bucketSec }, lang = i18n.household()) {
  const T = tt(lang);
  const head = { title: T('history.title'), active: '/history', lede: T('history.lede'), lang, css: chart.CHART_STYLE };
  const link = `<a href="/recording">${esc(T('history.recordingLink'))}</a>`;
  if (!seriesList.length) return shell({ ...head, body: `<section class="card" id="history-empty" data-help="page.energy.history"><h2>${esc(T('history.heading'))}</h2><p class="empty">${T('history.nothing', { link })}</p></section>` });
  const picks = Array.from({ length: Math.min(MAX_SERIES, ids.length + 1) }, (_, i) => `<div class="field"><label for="entity-${i + 1}">${esc(T('history.entityN', { n: i + 1 }))}</label><select id="entity-${i + 1}" name="entity">${options([['', T('history.none')]], ids[i] || '')}${groupedOptions(seriesList, ids[i] || '')}</select></div>`).join('\n');
  const form = `<section class="card" id="history-pick" data-help="page.energy.history"><h2>${esc(T('history.pick'))}</h2><form method="get" action="/history"><div class="fgrid cols2">${picks}
<div class="field"><label for="range">${esc(T('history.range'))}</label><select id="range" name="range">${options(Object.keys(RANGES).map((k) => [k, T(`history.range.${k}`)]), range)}</select></div>
<div class="actions plain"><button type="submit" class="primary">${esc(T('history.show'))}</button></div></div></form>
<p class="hint">${esc(T('history.addHint', { max: MAX_SERIES }))}</p>${truncated ? `<p class="hint">${esc(T('history.tooMany', { max: MAX_SERIES }))}</p>` : ''}
<p class="hint">${esc(T('history.missingHint'))} ${link}</p></section>`;

  // per value: points, style, stats and legend text; units get axes in selection order (first left, second right, a third is not drawn)
  const units = [];
  const dropped = [];
  const drawn = [];
  const rowsOut = items.map((it, i) => {
    const color = `s${i + 1}`;
    let points; let style; let axis; let stats; let kind = it.kind;
    if (kind === 'energy') {
      points = agg.hourlySteps(it.rows, it.baseline).filter((x) => x.delta !== null).map((x) => ({ t: x.t, av: x.delta, mn: x.delta, mx: x.delta }));
      style = 'bar';
      stats = T(bucketSec === 3600 ? 'history.statsEnergyHour' : 'history.statsEnergyDay', { total: trim2(points.reduce((a, p) => a + p.av, 0)), unit: it.unit, n: points.length });
    } else {
      points = it.rows.map((r) => ({ t: r.t, av: r.av, mn: r.mn, mx: r.mx }));
      const st = chart.seriesStats(points);
      if (kind === 'band') {
        style = 'step';
        stats = st ? T('history.statsBand', { pct: trim2(st.avg * 100), now: T(st.last > 0.5 ? 'history.on' : 'history.off') }) : '';
      } else {
        style = 'line';
        stats = st ? T('history.statsLine', { min: trim2(st.min), avg: trim2(st.avg), max: trim2(st.max), last: trim2(st.last), unit: it.unit }) : '';
      }
    }
    if (!points.length) stats = T('history.noData');
    let axisText = '';
    if (kind === 'band') axis = 'band';
    else if (points.length) {
      if (!units.includes(it.unit)) units.push(it.unit);
      const n = units.indexOf(it.unit);
      if (n < 2) { axis = n ? 'right' : 'left'; axisText = T(n ? 'history.axisRight' : 'history.axisLeft'); } else { dropped.push(it.name); points = []; }
    }
    if (points.length) drawn.push({ label: it.name, unit: kind === 'band' ? '' : it.unit, points, style, axis, color });
    return { it, color, kind, points, stats, axisText, shown: points.length > 0 };
  });
  const lines = drawn.filter((x) => x.style === 'line');
  for (const x of lines) x.band = lines.length === 1;
  const svg = drawn.length ? chart.chart(drawn, { fromSec, toSec, timeZone: tz, on: T('history.on'), off: T('history.off'), fallbackLabel: T('history.chart') }) : chart.emptyChart(T('history.noData'));
  const li = rowsOut.map((r) => `<li><span class="hist-sw ${r.color}" aria-hidden="true"></span><strong>${esc(r.it.name)}</strong>${r.it.recorded ? '' : ` <span class="rec-badge">${esc(T('recording.state.stopped'))}</span>`} <span class="hint">${esc([r.kind === 'band' ? '' : r.it.unit, r.axisText].filter(Boolean).join(' · '))}</span> <span class="hint">${esc(r.stats)}</span></li>`).join('\n');
  const kinds = new Set(rowsOut.filter((r) => r.shown).map((r) => r.kind));
  const legends = [['line', lines.length > 1 ? 'history.legendLineMulti' : 'history.legendLine'], ['energy', 'history.legendEnergy'], ['band', 'history.legendBand']].filter(([k]) => kinds.has(k)).map(([, k]) => `<p class="hint">${esc(T(k))}</p>`).join('');
  const notes = (missing.length ? `<p class="hint">${esc(T('history.notRecorded', { names: missing.join(', ') }))} ${link}</p>` : '')
    + (dropped.length ? `<p class="hint">${esc(T('history.tooManyUnits', { names: dropped.join(', ') }))}</p>` : '');
  const title = ids.length === 1 ? (items[0] ? items[0].name : missing[0]) : T('history.chart');
  return shell({ ...head, body: `${form}<section class="card" id="history-chart" data-help="page.energy.history"><h2>${esc(title)}</h2>${svg}${items.length ? `<ul class="hist-legend">${li}</ul>` : ''}${legends}${notes}</section>` });
}

// climate / mailReports / usage are optional (null in tests of other pages): without them the "shown in" chips just have fewer entries
function createHistoryRoutes({ recorder, aggregates, registry, db, energy, climate = null, mailReports = null, usage = null, now = Date.now }) {
  const tz = () => recorder.getTimeZone();
  const findSeries = (id) => recorder.series().find((s) => s.entityId === id);
  const unusable = () => recorder.state === 'off' || recorder.state === 'failed';

  const candidates = () => registry.list().filter((e) => e.connector !== 'reports' && e.connector !== 'presence' && e.present !== false && (recorder.get(e.id) || isNumeric((registry.getState(e.id) || {}).value)));
  const useBase = () => {
    let zones = [];
    try { zones = climate && climate.zonesView ? climate.zonesView() : []; } catch { zones = []; }
    return { T: tt(i18n.household()), energy: energy.settings(), aggregates: aggregates.list(), mail: mailReports ? mailReports.settings() : null, zones };
  };
  const optLabel = (e) => { const ty = typeText(tt(i18n.household()), e.model); return ty ? `${label(e)} · ${ty}` : label(e); };
  const recRow = (e, seen, base) => {
    const c = recorder.get(e.id);
    const s = seen.get(e.id);
    const st = registry.getState(e.id) || {};
    return {
      entityId: e.id, name: label(e), label: e.alias || e.name, alias: e.alias || '', deviceName: e.name, model: e.model || '', typeKey: typeKey(e.model), unit: e.unit || '', capability: e.capability, recorded: Boolean(c),
      mode: c ? c.mode : 'on-change', intervalS: c ? c.intervalS : 60, retention: c ? c.retention : ds.DEFAULT_RETENTION,
      lastSeen: s ? s.lastSeen : null,
      room: e.room || '', connector: e.connector || '', available: st.available !== false,
      uses: usesOf(e.id, { ...base, recorded: Boolean(c), hasData: Boolean(s && s.lastSeen) }),
    };
  };
  const recRows = () => { const seen = new Map(recorder.series().map((s) => [s.entityId, s])); const base = useBase(); return candidates().map((e) => recRow(e, seen, base)); };

  const recStore = {
    list: recRows,
    get: (id) => recRows().find((r) => r.entityId === id && r.recorded) || null,
    // PUT: x.id is the entity id from the URL; POST: x.id is a fresh uuid, the entity comes from the body
    save: (x) => recorder.save({ ...x, entityId: registry.get(x.id) ? x.id : x.entityId }),
    delete: (id) => recorder.delete(id),
  };
  const validRecording = (b) => {
    const entityId = b.entityId;
    const e = typeof entityId === 'string' && registry.get(entityId);
    if (!e) throw new Error('unknown entity');
    if (e.connector === 'reports') throw new Error('entities of the reports connector cannot be recorded');
    if (!recorder.get(entityId) && !isNumeric((registry.getState(entityId) || {}).value)) throw new Error('entity has no numeric or boolean value');
    return { entityId, mode: b.mode, intervalS: b.intervalS, retention: b.retention };
  };
  const recCrud = crud(REC, recStore, validRecording);

  const aggStore = {
    // ponytail: one usage scan per Kennwert, fine at this size
    list: () => aggregates.list().map((a) => ({
      ...a, sourceName: (registry.get(a.sourceEntityId) ? label(registry.get(a.sourceEntityId)) : a.sourceEntityId),
      sourceRecorded: Boolean(recorder.get(a.sourceEntityId)),
      uses: usage ? usage.usedBy('entity', a.entityId).map(({ type, name, href }) => ({ type, name, href })) : [],
    })),
    get: (id) => aggregates.get(id),
    save: (x) => aggregates.save(x),
    delete: (id) => aggregates.delete(id),
  };
  const validAggregate = (b) => {
    if (typeof b.name !== 'string' || !b.name.trim()) throw new Error('name is required');
    if (typeof b.sourceEntityId !== 'string' || !b.sourceEntityId) throw new Error('sourceEntityId is required');
    return { name: b.name.trim(), sourceEntityId: b.sourceEntityId, stat: b.stat, windowH: b.windowH, align: b.align };
  };
  const aggCrud = crud('/api/v1/aggregates', aggStore, validAggregate);

  // ?from&to in ms, default the last 24 h; throws for anything else
  const timeWindow = (params) => {
    const read = (k, d) => {
      const s = params.get(k);
      if (s === null || s === '') return d;
      const n = Number(s);
      if (!Number.isFinite(n)) throw new Error(`${k} must be a number (ms)`);
      return n;
    };
    const to = read('to', now());
    const from = read('from', to - 86400 * 1000);
    if (from >= to) throw new Error('from must be before to');
    if (to - from > TEN_YEARS_MS) throw new Error('range is longer than 10 years');
    return { from, to };
  };

  function historyView(params) {
    const all = recorder.series();
    const byId = new Map(all.map((x) => [x.entityId, x]));
    // the registry label (current alias, room, type) when the value still exists; the label stored with the series is only a fallback
    const seriesList = all.map((x) => { const e = registry.get(x.entityId); return [x.entityId, e ? optLabel(e) : x.label || x.entityId]; });
    // cap before any query: every id costs one database read
    const asked = [...new Set(params.getAll('entity').filter(Boolean))];
    const ids = (asked.length ? asked : seriesList.slice(0, 1).map((x) => x[0])).slice(0, MAX_SERIES);
    const range = RANGES[params.get('range')] ? params.get('range') : '24h';
    const toSec = Math.floor(now() / 1000);
    const fromSec = toSec - RANGES[range];
    const bucketSec = ds.pickResolution(fromSec, toSec) === 'day' ? 86400 : 3600;
    const items = [];
    const missing = [];
    for (const id of ids) {
      const s = byId.get(id);
      const e = registry.get(id);
      if (!s) { missing.push(e ? label(e) : id); continue; }
      const { rows, baseline } = !unusable()
        ? agg.split(recorder.range(id, fromSec - bucketSec, toSec, bucketSec === 86400 ? 'day' : 'hour'), fromSec, bucketSec)
        : { rows: [], baseline: null };
      const unit = s.unit || (e && e.unit) || '';
      const energy = (e && e.capability === 'energy') || unit === 'kWh' || unit === 'Wh';
      const binary = rows.length > 0 && !unit && rows.every((r) => (r.mn === 0 || r.mn === 1) && (r.mx === 0 || r.mx === 1));
      items.push({ id, name: e ? e.alias || e.name : s.label || id, unit, rows, baseline, recorded: s.recorded !== false, kind: energy ? 'energy' : binary ? 'band' : 'line' });
    }
    return historyPage({ seriesList, ids, items, missing, truncated: asked.length > MAX_SERIES, range, tz: tz(), fromSec, toSec, bucketSec }, i18n.household());
  }

  return async (req, res, ctx) => {
    const { url, params, json } = ctx;
    const m = req.method;
    const html = (t) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(t); return true; };

    if (m === 'GET' && url === '/recording') {
      const rows = recRows().sort((a, b) => (b.recorded - a.recorded) || a.name.localeCompare(b.name));
      const all = registry.list().filter((e) => e.connector !== 'reports' && e.connector !== 'presence' && e.present !== false);
      const opt = (f) => all.filter(f).map((e) => [e.id, optLabel(e)]);
      const eOptions = {
        power: opt((e) => e.capability === 'power'), energy: opt((e) => e.capability === 'energy'),
        soc: opt((e) => e.capability === 'soc' || typeof (registry.getState(e.id) || {}).value === 'number'),
      };
      return html(recordingPage({ rows, aggregates: aggStore.list(), status: recorder.status(), tz: tz(), energy: { settings: energy.settings(), options: eOptions } }, i18n.household()));
    }
    if (url === '/api/v1/settings/energy' && (m === 'GET' || m === 'PUT')) {
      if (m === 'GET') { json(energy.settings()); return true; }
      try { json(energy.save(JSON.parse(ctx.rawBody))); } catch (err) { json({ error: err instanceof SyntaxError ? 'invalid JSON' : err.message }, 400); }
      return true;
    }
    if (m === 'GET' && url === '/history') return html(historyView(params));

    if (m === 'GET' && url === '/api/v1/recorder/status') { json(recorder.status()); return true; }
    if (m === 'POST' && url === '/api/v1/recorder/maintenance') {
      let b = {};
      try { b = ctx.rawBody ? JSON.parse(ctx.rawBody) : {}; } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!ACTIONS.includes(b && b.action)) { json({ error: `action must be one of ${ACTIONS.join(', ')}` }, 400); return true; }
      const r = recorder.maintenance(b.action);
      json(r, r.error ? 503 : 200);
      return true;
    }
    if (m === 'POST' && url === '/api/v1/recorder/reset') {
      const st = recorder.reset();
      aggregates.refresh();
      json(st);
      return true;
    }

    if (m === 'GET' && url === '/api/v1/history/series') { json(recorder.series()); return true; }
    const h = /^\/api\/v1\/history\/([^/]+)(\/aggregate)?$/.exec(url);
    if (h) {
      const id = decodeURIComponent(h[1]);
      if (m === 'DELETE' && !h[2]) {
        if (unusable()) { json({ error: `history is ${recorder.state}` }, 503); return true; }
        if (!findSeries(id)) { json({ error: 'no history for this entity' }, 404); return true; }
        recorder.deleteHistory(id);
        json({ deleted: true });
        return true;
      }
      if (m !== 'GET') return false;
      let w; let resolution; let stat;
      try {
        w = timeWindow(params);
        resolution = params.get('resolution') || 'auto';
        if (!RESOLUTIONS.includes(resolution)) throw new Error(`resolution must be one of ${RESOLUTIONS.join(', ')}`);
        stat = params.get('stat');
        if (h[2] && !agg.STATS.includes(stat)) throw new Error(`stat must be one of ${agg.STATS.join(', ')}`);
      } catch (err) { json({ error: err.message }, 400); return true; }
      if (unusable()) { json({ error: `history is ${recorder.state}` }, 503); return true; }
      const s = findSeries(id);
      if (!s) { json({ error: 'no history for this entity' }, 404); return true; }
      const fromSec = Math.floor(w.from / 1000);
      const toSec = Math.floor(w.to / 1000);
      if (h[2]) {
        const value = recorder.aggregate(id, stat, fromSec, toSec);
        json({ stat, value, unit: unitFor(stat, s.unit || ''), from: w.from, to: w.to });
        return true;
      }
      if (resolution === 'auto') resolution = ds.pickResolution(fromSec, toSec);
      if (resolution === 'raw' && recorder.rawExceeds(id, fromSec, toSec, MAX_RAW_ROWS)) {
        json({ error: `more than ${MAX_RAW_ROWS} raw samples in this range; use resolution=hour or day, or a shorter range` }, 413);
        return true;
      }
      json({
        entityId: id, unit: s.unit || '', resolution,
        points: recorder.range(id, fromSec, toSec, resolution).map((r) => ({ t: r.t * 1000, mn: r.mn, av: r.av, mx: r.mx })),
      });
      return true;
    }

    return (await recCrud(req, res, ctx)) || aggCrud(req, res, ctx);
  };
}

module.exports = { createHistoryRoutes, usesOf, groupedOptions };
