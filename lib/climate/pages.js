'use strict';

// Climate pages: heatingPage (/climate) and shadingPage (/shading). Server skeletons only: the dynamic parts (pickers, zone form,
// facade editor) are built by /static/climate.mjs. All visible text comes from the catalogue (climate.page.*, climate.zone.*, climate.shade.*).
// JSON for the advanced textareas travels in data-json (set by the module), so no raw JSON key sits in the page text.

const i18n = require('../core/i18n');
const { shell, esc, icon, helpButton, fold } = require('../web/adminShell');
const { formatValue } = require('../core/format');
const { INPUTS, FORECAST_FALLBACK, needs } = require('./signals');
const chart = require('../history/chart');
const shadingMod = require('./shading');

const ctxOf = (lang) => {
  const T = (k, p) => i18n.t(lang, k, p);
  return { T, E: (k, p) => esc(T(k, p)), num: (n, d = 1) => i18n.fmtNumber(lang, n, d) };
};
const json = (v) => esc(JSON.stringify(v, null, 2));
const SIGNAL_NAME = (T, settings, g) => {
  const f = String(g.field || '');
  if (f.startsWith('solarGain.')) {
    const fac = (settings.facades || []).find((x) => `solarGain.${x.id}` === f);
    return T('climate.sig.solarGain', { facade: fac ? fac.name : f.slice(10) });
  }
  const k = `climate.sig.${f}`;
  return T(k) === k ? g.name : T(k);
};

function signalsTable({ T, E }, lang, settings, signals) {
  if (!signals.length) return `<p class="empty">${E('climate.page.sig.empty')}</p>`;
  const rows = signals.map((g) => `<tr><td>${esc(SIGNAL_NAME(T, settings, g))}</td><td><code>${esc(g.field)}</code></td><td>${esc(formatValue({ capability: g.capability, unit: g.unit }, { value: g.value, available: g.available }, lang))}</td><td>${E(g.available ? 'climate.page.sig.avail' : 'climate.page.sig.unavail')}</td><td><code>${esc(Object.entries(g.attrs || {}).map(([k, v]) => `${k}: ${v !== null && typeof v === 'object' ? JSON.stringify(v) : v}`).join(', '))}</code></td></tr>`).join('\n');
  return `<table><thead><tr><th>${E('climate.page.sig.colName')}</th><th>${E('climate.page.sig.colField')}</th><th>${E('climate.page.sig.colValue')}</th><th>${E('climate.page.sig.colState')}</th><th>${E('climate.page.sig.colAttrs')}</th></tr></thead><tbody>
${rows}
</tbody></table>`;
}


// Status chip of a zone card: window, manual, unavailable, saving (eco-like decisions), heating up, or in target.
const SAVING = ['eco', 'away', 'presence', 'ecoSchedule', 'summer', 'summerPlain', 'paused', 'pausedRule'];
function zoneChip(z) {
  const k = (z.why || {}).key;
  if (z.decision === 'unavailable' || k === 'unavailable') return { key: 'unavailable', tone: 'warn' };
  if (z.decision === 'manual' || k === 'manual' || k === 'manualOpen') return { key: 'manual', tone: 'info' };
  if (k === 'window') return { key: 'window', tone: 'warn' };
  if (SAVING.includes(k)) return { key: 'eco', tone: 'info' };
  if (typeof z.actualC === 'number' && typeof z.target === 'number' && z.actualC < z.target - 0.3) return { key: 'heating', tone: 'warn' };
  return { key: 'inTarget', tone: 'ok' };
}

// ---- /climate: overview cards (status bar, zone cards, decision log, hints)
function overviewHtml({ T, E, num }, lang, view, dash) {
  const { settings: s, zones } = view;
  const tz = dash.tz || 'UTC';
  const time = (ms) => i18n.fmtTime(lang, ms, tz);
  const deg = (v) => `${num(v)} °C`;
  const card = (z) => {
    const chip = zoneChip(z);
    const sp = z.setpoints || {};
    const samples = (dash.curves[z.id] || []);
    let curve = `<p class="hint">${E('climate.dash.curve.empty')}</p>`;
    if (samples.length >= 2) {
      const from = samples[0].t / 1000;
      const to = Math.max(samples[samples.length - 1].t / 1000, from + 60);
      const ser = (field, label) => ({ label, unit: '°C', points: samples.filter((x) => typeof x[field] === 'number').map((x) => ({ t: x.t / 1000, av: x[field], mn: x[field], mx: x[field] })) });
      const series = [ser('thermo', T('climate.dash.curve.actual')), ser('target', T('climate.dash.curve.target')), ser('ref', T('climate.dash.curve.ref'))].filter((x) => x.points.length);
      if (series.length) curve = chart.chart(series, { fromSec: from, toSec: to, timeZone: tz, fallbackLabel: T('climate.dash.curve.actual') });
    }
    const ref = samples.length ? samples[samples.length - 1].ref : null;
    const prog = z.level === 'comfort' && typeof z.actualC === 'number' && sp.comfort > sp.eco
      ? `<progress max="1" value="${Math.min(1, Math.max(0, (z.actualC - sp.eco) / (sp.comfort - sp.eco))).toFixed(2)}" aria-label="${E('climate.dash.progress')}"></progress>` : '';
    const ld = z.lead;
    const lead = [z.nextMs ? T('climate.dash.next', { time: time(z.nextMs) }) : '',
      ld && ld.preheatFromMs ? T('climate.dash.preheat', { time: time(ld.preheatFromMs), source: T(`climate.dash.source.${ld.source}`, { min: ld.min, n: ld.n }) }) : ''].filter(Boolean).join(' · ');
    return `<article class="zcard" data-zcard="${esc(z.id)}"><header><h3>${esc(z.name)}</h3><span class="zchip ${chip.tone}">${E(`climate.dash.chip.${chip.key}`)}</span></header>
<p class="zvals"><span>${E('climate.dash.actual')} ${typeof z.actualC === 'number' ? esc(deg(z.actualC)) : '-'}</span> <span>${E('climate.dash.target')} ${typeof z.target === 'number' ? esc(deg(z.target)) : '-'}</span>${typeof ref === 'number' ? ` <span>${E('climate.dash.reference')} ${esc(deg(ref))}</span>` : ''}</p>
${prog}
<div class="zcurve">${curve}</div>
<p class="hint">${esc(z.reasonText || '')}</p>${lead ? `\n<p class="hint">${esc(lead)}</p>` : ''}
</article>`;
  };
  const overview = `<section class="card" id="c-overview" data-help="climate.overview"><h2>${E('climate.dash.overview.title')}</h2>${helpButton('climate.overview', T('shell.help'))}
${zones.length ? `<div class="zgrid">\n${zones.map(card).join('\n')}\n</div>` : `<p class="empty">${E('climate.dash.overview.empty')}</p>`}
</section>`;
  const log = dash.log.map((e) => `<li>${esc(time(e.at))} ${esc(e.name)}: ${e.target === null ? '-' : esc(deg(e.target))} - ${esc(e.reasonText)} (${esc(e.statusText)})</li>`).join('\n');
  const hintList = dash.hints.map((h) => `<li>${E(`climate.dash.hint.${h.key}`, h.p)}</li>`).join('');
  const logCard = `<section class="card" id="c-log" data-help="climate.log"><h2>${E('climate.dash.log.title')}</h2>${helpButton('climate.log', T('shell.help'))}
<p class="hint">${E('climate.dash.log.intro')} <a href="/log">${E('nav.home.log')}</a></p>
${log ? `<ol id="dash-log">\n${log}\n</ol>` : `<p class="empty">${E('climate.dash.log.empty')}</p>`}
${hintList ? `<ul id="dash-hints">${hintList}</ul>` : ''}
</section>`;
  const modes = [['comfort', 'climate.dash.mode.schedule'], ['eco', 'climate.page.mode.eco'], ['away', 'climate.page.mode.away']];
  const bar = `<div class="zbar" id="statusbar">
<div class="chips" id="mode-chips">${modes.map(([m, k]) => `<button type="button" class="chip" data-mode="${m}" aria-pressed="${s.mode === m}">${E(k)}</button>`).join('')}</div>
<div class="chips"><span class="zchip info">${E(`climate.dash.season.${dash.season}`)}</span>${typeof dash.outdoorC === 'number' ? `<span class="zchip info">${E('climate.dash.outdoor', { value: num(dash.outdoorC) })}</span>` : ''}<span class="zchip ${s.enabled ? 'warn' : 'info'}" id="live-chip">${E(s.enabled ? 'climate.dash.live' : 'climate.dash.test')}</span>${s.enabled ? '' : `<a href="#tab=settings" id="go-live">${E('climate.dash.goLive')}</a>`}</div>
<p class="hint">${E('climate.mode.explain')}</p>
</div>`;
  return { overview, logCard, bar };
}

// ---- /climate: Heizung
function heatingPage(view, lang = i18n.household()) {
  const { settings: s, signals, zones, inputInfo = {}, sources: srcGroups = {} } = view;
  const dash = { season: 'unknown', outdoorC: null, log: [], curves: {}, hints: [], tz: 'UTC', ...(view.dash || {}) };
  const { T, E, num } = ctxOf(lang);
  const H = (id) => helpButton(id, T('shell.help'));
  const featuresOf = needs({ inputs: {} }); // with nothing chosen, `missing` lists every input a feature uses
  const usedBy = (k) => featuresOf.filter((f) => f.missing.includes(k)).map((f) => T(`climate.page.feature.${f.feature}`));

  // 1. Wetterquellen
  const row = (k) => {
    const info = inputInfo[k] || {};
    const state = !s.inputs[k] ? 'unset' : info.available ? 'ok' : 'none';
    const live = state === 'ok' && info.text ? `${T('climate.page.src.live', { value: info.text })} · ` : '';
    return `<div class="field" data-src="${esc(k)}"><label for="in-${esc(k)}">${E(`warnings.input.${k}`)}</label><select id="in-${esc(k)}" data-input="${esc(k)}" data-cap="${esc(INPUTS[k])}" data-groups="${esc(JSON.stringify(srcGroups[k] || []))}" data-value="${esc(s.inputs[k] || '')}"></select>`
      + `<span class="hint">${E('climate.page.src.usedFor', { list: usedBy(k).join(', ') })}</span>`
      + `<span class="hint" data-state="${state}">${esc(live + T(`climate.page.src.state.${state}`))}</span>`
      + `${FORECAST_FALLBACK[k] && !s.inputs[k] ? `<span class="hint">${E('climate.page.src.forecastHint')}</span>` : ''}</div>`;
  };
  const missing = (view.needs || needs(s)).filter((n) => n.missing.length);
  const sources = `<section class="card" id="c-sources"><h2>${E('climate.page.src.title')}</h2>${H('climate.inputs')}
<p class="hint">${E('climate.page.src.intro')}</p>
<div class="fgrid cols2">
${Object.keys(INPUTS).map(row).join('\n')}
</div>
${missing.length ? `<ul class="hint" id="src-missing">${missing.map((n) => `<li>${E('climate.page.src.missing', { feature: T(`climate.page.feature.${n.feature}`), inputs: n.missing.map((k) => T(`warnings.input.${k}`)).join(', ') })}</li>`).join('')}</ul>` : ''}
<p class="hint">${E('climate.page.src.links')} <a href="/ecowitt">${E('nav.weather.stations')}</a> · <a href="/wunderground">${E('nav.weather.wunderground')}</a> · <a href="/forecast">${E('nav.weather.forecast')}</a></p>
<p class="hint">${E('climate.page.src.warningsNote')} <a href="/warnings">${E('nav.weather.warnings')}</a></p>
<div class="actions"><button type="button" id="save">${E('common.save')}</button></div>
</section>`;

  // 2. Was das Wetter bedeutet
  const sig = (f) => signals.find((x) => x.field === f);
  const state = (g) => (!g || g.value === null || g.available === false ? 'none' : g.value ? 'on' : 'off');
  const sentences = [
    T(`climate.page.mean.summer.${state(sig('summerMode'))}`, { on: num(s.summer.onC, 0), off: num(s.summer.offC, 0), dwell: num(s.summer.dwellMin, 0) }),
    T(`climate.page.mean.heat.${state(sig('heatExpected'))}`, { max: num(s.heatExpected.maxC, 0) }),
    T(`climate.page.mean.cold.${state(sig('coldAhead'))}`, { limit: num(s.coldAhead.minC, 0) }),
  ];
  const th = (path, step) => {
    const [a, b] = path.split('.');
    return `<div class="field"><label for="th-${a}-${b}">${E(`climate.page.th.${path}.label`)}</label><input type="number" id="th-${a}-${b}" data-th="${path}" step="${step}" value="${esc(s[a][b])}"><span class="hint">${E(`climate.page.th.${path}.hint`)}</span></div>`;
  };
  const rest = { summer: s.summer, heatExpected: s.heatExpected, coldAhead: s.coldAhead };
  const meaning = `<section class="card" id="c-meaning"><h2>${E('climate.page.mean.title')}</h2>${H('climate.meaning')}
<p class="hint">${E('climate.page.mean.intro')}</p>
<ul id="mean-list">${sentences.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
<div class="fgrid">
${th('summer.onC', 0.5)}${th('summer.offC', 0.5)}${th('summer.dwellMin', 1)}${th('heatExpected.maxC', 0.5)}${th('coldAhead.minC', 0.5)}
</div>
${fold('common.advanced', `<div class="fgrid">${th('heatExpected.hysteresisK', 0.5)}${th('coldAhead.hysteresisK', 0.5)}</div>
<p class="hint"><label for="rest">${E('climate.page.adv.restLabel')}</label></p>
<p class="fsec"><textarea id="rest" rows="14" cols="80" spellcheck="false" data-json="${json(rest)}"></textarea></p>
<h3>${E('climate.page.adv.signals')}</h3>
${signalsTable({ T, E }, lang, s, signals)}`, lang)}
<div class="actions"><button type="button" id="save-th" class="primary">${E('common.save')}</button></div>
</section>`;

  // 3. Testmodus
  const modes = ['comfort', 'eco', 'away'];
  const modeCard = `<section class="card" id="c-mode"><h2>${E('climate.page.mode.title')}</h2>${H('climate.testmode')}
<p id="g-note" class="ac-status ${s.enabled ? 'warn' : 'info'}">${icon(s.enabled ? 'warn' : 'info')}<span>${E(s.enabled ? 'climate.page.mode.statusLive' : 'climate.page.mode.statusTest')}</span></p>
<div class="fgrid">
<label class="field field-inline span2"><input type="checkbox" id="g-enabled" role="switch" data-confirm="${E('climate.page.mode.live.confirm')}"${s.enabled ? ' checked' : ''}> ${E('climate.page.mode.live.label')}<span class="hint">${E('climate.page.mode.live.hint')}</span></label>
<div class="field"><label for="g-mode">${E('climate.page.mode.label')}</label><select id="g-mode">${modes.map((m) => `<option value="${m}"${s.mode === m ? ' selected' : ''}>${E(`climate.page.mode.${m}`)}</option>`).join('')}</select></div>
</div>
<p class="hint">${E('climate.page.mode.hint')}</p>
<div class="actions"><button type="button" id="g-save" class="primary">${E('climate.page.mode.save')}</button> <button type="button" id="evaluate">${E('climate.page.mode.eval')}</button></div>
</section>`;

  // 4. Heizzonen
  const zoneRows = zones.map((z) => `<tr data-zone="${esc(z.id)}"><td>${esc(z.name)}</td><td>${z.target === null ? '' : esc(`${num(z.target)} °C`)}</td><td>${esc(z.statusText || '')}</td><td>${esc(z.reasonText || '')}${(z.autoWarn || []).map((n) => `<br><strong role="alert">${E('climate.zone.autoWarn', { name: n })}</strong>`).join('')}</td><td><div class="row-actions"><button type="button" data-edit="${esc(z.id)}" aria-label="${E('aria.edit', { name: z.name })}">${E('climate.page.zones.edit')}</button> <button type="button" data-resume="${esc(z.id)}" aria-label="${E('aria.resume', { name: z.name })}">${E('climate.page.zones.resume')}</button> <button type="button" class="danger" data-del="${esc(z.id)}" aria-label="${E('aria.delete', { name: z.name })}">${E('climate.page.zones.delete')}</button></div></td></tr>`).join('\n');
  const example = { name: T('climate.zone.exampleName'), setpointEntityIds: [], setpoints: { comfort: 21, eco: 18, away: 16 }, switchPoints: [{ at: '06:00', level: 'comfort' }, { at: '22:00', level: 'eco' }] };
  const zonesCard = `<section class="card" id="c-zones" data-help="page.climate.heating"><h2>${E('climate.page.zones.title')}</h2>
<p class="hint">${E('climate.page.zones.intro')}</p>
${zones.length ? `<table><thead><tr><th>${E('climate.page.zones.colZone')}</th><th>${E('climate.page.zones.colTarget')}</th><th>${E('climate.page.zones.colStatus')}</th><th>${E('climate.page.zones.colReason')}</th><th></th></tr></thead><tbody>
${zoneRows}
</tbody></table>` : `<p class="empty">${E('climate.page.zones.empty')}</p>`}
<h3 class="zone-title">${E('climate.zone.formTitle')}</h3>
<div id="zone-form"></div>
${fold('common.advanced', `<p class="hint"><label for="zone-json">${E('climate.zone.jsonLabel')}</label></p>
<p class="fsec"><textarea id="zone-json" rows="18" cols="80" spellcheck="false" data-json="${json(example)}"></textarea></p>`, lang)}
<div class="actions"><button type="button" id="zone-save" class="primary">${E('climate.zone.save')}</button> <span id="zone-id" class="hint"></span></div>
</section>`;

  const ov = overviewHtml({ T, E, num }, lang, view, dash);
  // the zones fold is not the first "ac-adv" on the page: the Wetterquellen/Wetter card keeps that spot (pinned by tests)
  const zonesTab = zonesCard.replace('<details class="ac-adv">', '<details class="ac-adv" id="zone-adv">');
  const tabs = ['overview', 'zones', 'weather', 'settings'];
  const tablist = `<div role="tablist" class="chips" id="ctabs" aria-label="${E('climate.dash.tabsAria')}" hidden>${tabs.map((k, i) => `<button type="button" class="chip" role="tab" id="tab-${k}" data-tab="${k}" aria-selected="${i === 0}" aria-controls="panel-${k}"${i ? ' tabindex="-1"' : ''}>${E(`climate.dash.tab.${k}`)}</button>`).join('')}</div>`;
  const panel = (k, html) => `<div role="tabpanel" id="panel-${k}" data-panel="${k}" aria-labelledby="tab-${k}">\n${html}\n</div>`;
  return shell({
    title: T('climate.page.title.heating'), lede: T('climate.page.lede.heating'), lang, active: '/climate',
    body: `<p id="msg" role="status" aria-live="polite"></p>
${ov.bar}
${tablist}
${panel('overview', `${ov.overview}\n${ov.logCard}`)}
${panel('zones', zonesTab)}
${panel('weather', `${sources}\n${meaning}`)}
${panel('settings', modeCard)}
<script type="module" src="/static/climate.mjs"></script>`,
  });
}

// ---- /shading: Beschattung
const RULE_ID = /^climate-shade-(.+)-(close|open|protect)$/;
const SKIP_KEYS = {
  'no solar gain signal for this facade': 'noGain',
  'no summer mode or heat expected signal': 'noWarm',
  'converted to a normal rule': 'converted',
  'no storm or frost warning': 'noWarn',
  'no storm warning: an awning never extends without wind protection': 'noStormAw',
  'no wind protection': 'noWindProt',
  'unknown awning position': 'unknownAw',
};

function shadingPage(view, lang = i18n.household()) {
  const { settings: s, signals, shading } = view;
  const { T, E, num } = ctxOf(lang);
  const H = (id) => helpButton(id, T('shell.help'));
  const facades = s.facades || [];
  const rows = shading.shading || [];
  const name = (facadeId) => (facades.find((f) => f.id === facadeId) || { name: facadeId }).name;

  const editor = `<section class="card" id="c-facades"><h2>${E('climate.shade.fac.title')}</h2>${H('climate.facades')}
<p class="hint">${E('climate.shade.fac.intro')}</p>
<p class="hint">${E('climate.shade.fac.liveNote')}</p>
<div id="shading-form" data-facades="${json({ facades, shading: rows })}"></div>
${facades.length ? '' : `<div id="shading-empty" class="empty"><p>${E('climate.shade.fac.empty')}</p><button type="button" id="facade-first" class="primary">${E('climate.shade.add')}</button></div>`}
<div id="facade-actions" class="actions"${facades.length ? '' : ' hidden'}><button type="button" id="facade-add">${E('climate.shade.add')}</button> <button type="button" id="facade-save" class="primary">${E('climate.shade.save')}</button></div>
</section>`;
  if (!facades.length) {
    return shell({ title: T('climate.page.title.shading'), lede: T('climate.page.lede.shading'), lang, active: '/shading', body: `<p id="msg" role="status" aria-live="polite"></p>
${editor}
<script type="module" src="/static/climate.mjs"></script>` });
  }

  // 2. Sonne an der Wand jetzt
  let noData = false;
  const sun = facades.map((f) => {
    const g = signals.find((x) => x.field === `solarGain.${f.id}`);
    const row = rows.find((r) => r.facadeId === f.id);
    if (!g || g.value === null || g.available === false) { noData = true; return T('climate.shade.sun.none', { facade: f.name }); }
    const key = !row ? 'plain' : g.value >= row.closeAboveWm2 ? 'strong' : 'weak';
    return T(`climate.shade.sun.${key}`, { facade: f.name, value: num(g.value, 0) });
  });
  const sunCard = `<section class="card" id="c-sun"><h2>${E('climate.shade.sun.title')}</h2>${H('climate.meaning')}
<p class="hint">${E('climate.shade.sun.intro')}</p>
<ul id="sun-list">${sun.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>
${noData && !s.inputs.solarRadiation ? `<p class="hint" id="sun-need">${E('climate.shade.sun.needInput')} <a href="/climate">${E('climate.page.src.title')}</a>.</p>` : ''}
</section>`;

  // 3. Erzeugte Regeln
  const ruleName = (id) => {
    const m = RULE_ID.exec(id);
    const aw = m && rows.some((r) => r.facadeId === m[1] && r.markise);
    return m ? T(`climate.shade.${aw ? 'aw' + m[2][0].toUpperCase() + m[2].slice(1) : m[2]}Name`, { facade: name(m[1]) }) : id;
  };
  const skippedText = (k) => (SKIP_KEYS[k.reason] ? T(`climate.shade.skip.${SKIP_KEYS[k.reason]}`) : T('climate.shade.skip.other', { reason: k.reason }));
  const example = rows.length ? rows : [{ facadeId: facades[0].id, shutterEntityIds: [], closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true, closedTilt: null, openTilt: null }];
  // one switch per facade with generated rules; on = all of them enabled (a converted rule is not in shading.rules)
  const autoRows = rows.map((r) => {
    const mineIds = shadingMod.KINDS.map((k) => shadingMod.ruleId(r.facadeId, k));
    const mine = shading.rules.filter((x) => mineIds.includes(x.id));
    if (!mine.length) return '';
    // an awning's protect rule stays on even when the facade is switched off, so it does not count for on/partly
    const sw = r.markise ? mine.filter((x) => !x.id.endsWith('-protect')) : mine;
    const on = sw.every((x) => x.enabled);
    const partly = !on && sw.some((x) => x.enabled);
    return `<div class="fgrid"><label class="field field-inline span2"><input type="checkbox" role="switch" data-auto="${esc(r.facadeId)}"${on ? ' checked' : ''}> ${E('climate.shade.auto.label', { facade: name(r.facadeId) })}<span class="hint">${E(partly ? 'climate.shade.auto.partly' : on ? 'climate.shade.auto.on' : 'climate.shade.auto.off')}</span></label></div>`;
  }).join('');
  const awOff = rows.some((r) => r.markise) && !(s.warners && s.warners.storm && s.warners.storm.enabled);
  const rulesCard = `<section class="card" id="c-rules" data-help="page.climate.shading"><h2>${E('climate.shade.rules.title')}</h2>
<p class="hint">${E('climate.shade.rules.intro')}</p>
${awOff ? `<p class="ac-status warn" id="aw-storm-off">${icon('warn')}<span>${E('climate.shade.aw.stormOff')} <a href="/warnings">→</a></span></p>` : ''}
${autoRows}
${shading.rules.length ? `<ul id="shading-rules">${shading.rules.map((r) => `<li><a href="/rules#rule=${encodeURIComponent(r.id)}">${esc(r.name)}</a> (${E(r.enabled ? 'climate.shade.rules.on' : 'climate.shade.rules.off')})</li>`).join('')}</ul>` : `<p class="empty">${E('climate.shade.rules.empty')}</p>`}
${shading.skipped.length ? `<p>${E('climate.shade.rules.skipped')}</p><ul id="shading-skipped">${shading.skipped.map((k) => `<li>${esc(ruleName(k.id))}: ${esc(skippedText(k))}</li>`).join('')}</ul>` : ''}
${fold('common.advanced', `<p class="hint"><label for="shading-json">${E('climate.shade.adv.jsonLabel')}</label></p>
<p class="fsec"><textarea id="shading-json" rows="14" cols="80" spellcheck="false" data-json="${json(example)}"></textarea></p>
<div class="actions"><button type="button" id="shading-save" class="primary">${E('climate.shade.adv.save')}</button> <button type="button" id="shading-regen">${E('climate.shade.adv.regen')}</button></div>
<div id="shading-errors" role="alert"></div>`, lang)}
</section>`;

  return shell({
    title: T('climate.page.title.shading'), lede: T('climate.page.lede.shading'), lang, active: '/shading',
    body: `<p id="msg" role="status" aria-live="polite"></p>
${editor}
${sunCard}
${rulesCard}
<script type="module" src="/static/climate.mjs"></script>`,
  });
}

// ---- /sunvent (sun protection) and /ventilation: two pages, one browser module (/static/sunvent.mjs runs the half whose #sv-areas or #sv-vents it finds).
// Skeletons only; the area cards, the form, the test and the starter-rule dialog are built by the module.
// The pages move nothing: the starter rules they create are saved switched off, and they never read or show storm or frost.
function simCard({ T, E }) {
  return `<section class="card" id="sv-sim" data-help="sunvent.sim"><h2>${E('sunvent.sim.title')}</h2>${helpButton('sunvent.sim', T('shell.help'))}
<div id="sv-sim-body"></div></section>`;
}

function sunventPage(view, lang = i18n.household()) {
  const { sunvent: sv } = view;
  const c = ctxOf(lang);
  const { T, E } = c;
  const head = `<section class="card" id="sv-head" data-help="page.climate.sunvent"><h2>${E('sunvent.head.title')}</h2>
<p class="ac-status info">${icon('info')}<span>${E('sunvent.note')}</span></p>
<p class="hint">${T('sunvent.ventMoved')}</p>
<p class="hint">${E('sunvent.rulesCategory', { name: T('climate.sunvent.rule.category') })}</p>
<div class="fgrid">
<div class="field"><label for="sv-warmday">${E('sunvent.warmDay.label')}</label><input type="number" id="sv-warmday" min="10" max="30" step="0.5" value="${esc(sv.settings.warmDayC)}"><span class="hint">${E('sunvent.warmDay.hint')}</span></div>
</div>
<div class="actions"><button type="button" id="sv-head-save" class="primary">${E('common.save')}</button> <button type="button" id="sv-add">${E('sunvent.add')}</button></div>
<div class="fsec"><h3>${E('sunvent.missing.title')}</h3><ul id="sv-missing" class="hint"></ul></div>
<div id="sv-conflicts" role="status" aria-live="polite"></div>
</section>`;
  return shell({
    title: T('climate.page.title.sunvent'), lede: T('climate.page.lede.sunvent'), lang, active: '/sunvent',
    body: `<p id="msg" role="status" aria-live="polite"></p>
${head}
<div id="sv-areas">${sv.areas.length ? '' : `<p class="empty" id="sv-empty">${E('sunvent.empty')}</p>`}</div>
${simCard(c)}
<script type="module" src="/static/sunvent.mjs"></script>`,
  });
}

function ventilationPage(view, lang = i18n.household()) {
  const { sunvent: sv } = view;
  const c = ctxOf(lang);
  const { T, E } = c;
  const vent = sv.vent || { items: [] };
  const ventHead = `<section class="card" id="sv-vent-head" data-help="sunvent.vent"><h2>${E('sunvent.vent.head.title')}</h2>${helpButton('sunvent.vent', T('shell.help'))}
<p class="hint">${E('sunvent.vent.intro')}</p>
<p class="hint">${E('sunvent.rulesCategory', { name: T('climate.sunvent.vent.rule.category') })}</p>
<div class="actions"><button type="button" id="sv-vent-add">${E('sunvent.vent.add')}</button></div>
<div class="fsec"><h3>${E('sunvent.vent.missing.title')}</h3><ul id="sv-vent-missing" class="hint"></ul></div>
</section>`;
  return shell({
    title: T('climate.page.title.ventilation'), lede: T('climate.page.lede.ventilation'), lang, active: '/ventilation',
    body: `<p id="msg" role="status" aria-live="polite"></p>
${ventHead}
<div id="sv-vents">${vent.items.length ? '' : `<p class="empty" id="sv-vent-empty">${E('sunvent.vent.empty')}</p>`}</div>
${simCard(c)}
<script type="module" src="/static/sunvent.mjs"></script>`,
  });
}

module.exports = { zoneChip, heatingPage, shadingPage, sunventPage, ventilationPage, signalsTable, ctxOf, json };
