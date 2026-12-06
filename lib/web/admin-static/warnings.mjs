// /warnings: heat, frost, storm and stale-data warnings. textContent only; texts from the catalogue.
// API: GET /api/v1/weather/warnings, PUT/POST /api/v1/weather/warnings/<kind>[/test|/reset], PUT /api/v1/climate/settings (shared weather sources),
// POST /api/v1/webpush/templates/weather.warning (rule, always created switched off). Nothing here switches a device.
import { el, icon, loadLang, explain } from './ui.mjs';
import { fillSourceSelect } from './weather-source.mjs';

const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return { ok: false, status: 401, data: {} }; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
};

const I = await loadLang();
const { t, fmtNumber, fmtTime } = I;
const REFRESH_MS = 15000;
// editable fields per warning in display order: [name, type]; `notify` (default off) = built-in push to the weather-warning group
const FIELDS = {
  heat: [['enabled', 'bool'], ['notify', 'bool'], ['currentThresholdC', 'num'], ['currentTriggerFromTime', 'time'], ['resetTime', 'time'], ['useForecastHigh', 'bool'], ['forecastHighThresholdC', 'num'], ['forecastTriggerFromTime', 'time']],
  frost: [['enabled', 'bool'], ['notify', 'bool'], ['thresholdTempC', 'num'], ['thresholdHumidityPct', 'num'], ['resetTempC', 'num']],
  storm: [['enabled', 'bool'], ['notify', 'bool'], ['thresholdFrontalSpeed', 'num'], ['thresholdShadowSpeed', 'num'], ['frontalFromDeg', 'num'], ['frontalToDeg', 'num'], ['instantGustThresholdKmh', 'num'], ['averageWindowMinutes', 'num'], ['cooldownMinutes', 'num'], ['cooldownMaxSpeed', 'num'], ['forecastMode', 'mode']],
  stale: [['enabled', 'bool'], ['notify', 'bool']], // the stale threshold stays in the API and settings, the form no longer offers it (forecasts are fetched hourly)
};
const TEST_FIELDS = { heat: ['tempC', 'forecastHighC'], frost: ['tempC', 'humidityPct'], storm: ['gustKmh', 'speedAvgKmh', 'dirDeg', 'forecastKmh'], stale: [] };
const SOURCE_PAGE = { ecowitt: '/ecowitt', wunderground: '/wunderground', forecast: '/forecast' };
const LEVEL = { off: ['info', 'info'], watching: ['ok', 'check'], triggered: ['warn', 'warn'] };
// folded-card status chip: [css class, icon]; the text always says it too
const CHIP = { off: ['off', 'info'], watching: ['watching', 'check'], noData: ['off', 'info'], triggered: ['triggered', 'warn'] };
const prevState = {};
// remembered open/closed state is only a convenience: storage may be blocked
const openKey = (kind) => `ac.warnings.fold.${kind}`;
const savedOpen = (kind) => { try { const v = localStorage.getItem(openKey(kind)); return v === '1' ? true : v === '0' ? false : null; } catch { return null; } };
const saveOpen = (kind, on) => { try { localStorage.setItem(openKey(kind), on ? '1' : '0'); } catch { /* ignore */ } };
const MODES = ['off', 'proactive', 'reactive'];
const KINDS = Object.keys(FIELDS);
let tz = 'UTC';
const forms = {}; // kind -> { name: input }
const tests = {};
const card = (kind) => document.querySelector(`#w-${kind}`);
const part = (kind, sel) => card(kind).querySelector(sel);
const note = (kind, ...kids) => part(kind, '[data-msg]').replaceChildren(...kids);

const timeOf = (ms) => (typeof ms === 'number' ? fmtTime(ms, tz) : '-');

// {key, p} from the server -> one plain sentence
function reasonText(r) {
  if (!r) return '';
  const p = r.p || {};
  const val = typeof p.value === 'number' ? fmtNumber(p.value) : '-';
  let key = `warnings.reason.${r.key}`;
  const params = { value: val, since: timeOf(p.since), reset: typeof p.reset === 'number' ? fmtNumber(p.reset) : p.reset };
  if (r.key === 'frost.temp') {
    if (typeof p.humidity === 'number') params.humidity = fmtNumber(p.humidity); else key = 'warnings.reason.frost.tempOnly';
  }
  if (r.key === 'storm.sector') params.sector = t(`warnings.sector.${p.sector === 'shadow' ? 'shadow' : 'frontal'}`);
  if (r.key === 'stale.noData' && typeof p.since !== 'number') key = 'warnings.reason.stale.noDataNow';
  const out = t(key, params);
  const inputs = Array.isArray(p.inputs) ? p.inputs.map((k) => t(`warnings.input.${k}`)) : [];
  return inputs.length ? `${out}. ${t('warnings.reason.affected', { inputs: inputs.join(', ') })}` : out;
}

const labelOf = (name) => t(`warnings.field.${name}.label`);
const hintOf = (name) => t(`warnings.field.${name}.hint`);

function fieldEl(kind, name, type, w) {
  const id = `f-${kind}-${name}`;
  const hint = el('span', { class: 'hint' }, hintOf(name));
  if (type === 'bool') {
    const input = el('input', { type: 'checkbox', id });
    forms[kind][name] = input;
    return el('span', { class: 'field field-inline span-all' }, input, el('label', { for: id }, labelOf(name)));
  }
  let input;
  if (type === 'mode') {
    input = el('select', { id }, MODES.map((m) => el('option', { value: m }, t(`warnings.mode.${m}`))));
  } else if (type === 'time') {
    input = el('input', { type: 'time', id });
  } else {
    const r = (w.ranges || {})[name] || [];
    input = el('input', { type: 'number', id, step: 'any', min: r[0], max: r[1] });
  }
  forms[kind][name] = input;
  return el('label', { class: 'field' }, el('span', {}, labelOf(name)), input, hint);
}

function fillForm(kind, cfg) {
  for (const [name, type] of FIELDS[kind]) {
    const input = forms[kind][name];
    if (type === 'bool') input.checked = cfg[name] === true; else input.value = cfg[name] ?? '';
  }
}

let forecastActive = true;
// heat form: forecast fields follow their checkbox, a hint says when the forecast itself is off, and a reset time at or before a from-time is flagged (not blocked)
function syncHeat() {
  const f = forms.heat;
  if (!f) return;
  for (const n of ['forecastHighThresholdC', 'forecastTriggerFromTime']) f[n].disabled = !f.useForecastHigh.checked;
  const hint = part('heat', '[data-fc-hint]');
  hint.replaceChildren(...(forecastActive ? [] : [t('warnings.forecast.off'), ' ', el('a', { href: '/forecast' }, t('warnings.source.setup')), '.']));
  const r = f.resetTime.value;
  part('heat', '[data-reset-early]').hidden = !(r && (r <= f.currentTriggerFromTime.value || r <= f.forecastTriggerFromTime.value));
}

function build(w) {
  const kind = w.kind;
  forms[kind] = {};
  const hints = [];
  const nodes = FIELDS[kind].map(([name, type]) => {
    const node = fieldEl(kind, name, type, w);
    if (type === 'bool') hints.push(el('span', { class: 'hint span-all' }, hintOf(name)));
    return node;
  });
  // checkboxes keep their hint under the grid cell: interleave so each hint follows its checkbox
  const grid = [];
  nodes.forEach((n) => { grid.push(n); if (n.classList.contains('field-inline')) grid.push(hints.shift()); });
  if (kind === 'heat') grid.push(el('span', { class: 'hint span-all', 'data-fc-hint': '' }), el('span', { class: 'hint span-all', 'data-reset-early': '', hidden: true }, t('warnings.resetEarly')));
  part(kind, '[data-form]').replaceChildren(...grid);
  fillForm(kind, w.config);
  if (kind === 'heat') {
    const f = forms.heat;
    for (const n of ['useForecastHigh', 'currentTriggerFromTime', 'forecastTriggerFromTime', 'resetTime']) f[n].addEventListener('input', () => syncHeat());
    f.useForecastHigh.addEventListener('change', () => syncHeat());
    syncHeat();
  }
  tests[kind] = {};
  if (!part(kind, '[data-test-form]')) return; // the stale warning has no test
  const tf = TEST_FIELDS[kind].map((name) => {
    const id = `t-${kind}-${name}`;
    const input = el('input', { type: 'number', id, step: 'any' });
    tests[kind][name] = input;
    return el('label', { class: 'field' }, el('span', {}, t(`warnings.testfield.${name}`)), input);
  });
  if (kind === 'storm') {
    const id = 't-storm-stale';
    const input = el('input', { type: 'checkbox', id });
    tests.storm.stale = input;
    tf.push(el('span', { class: 'field field-inline' }, input, el('label', { for: id }, t('warnings.testfield.stale'))));
  }
  part(kind, '[data-test-form]').replaceChildren(...tf);
}

function sourceField(w, inp) {
  const sel = el('select', { id: `s-${w.kind}-${inp.key}` });
  const missing = fillSourceSelect(sel, inp, I).filter((s) => SOURCE_PAGE[s]);
  sel.addEventListener('change', async () => {
    const r = await api('PUT', '/api/v1/climate/settings', { inputs: { [inp.key]: sel.value || null } });
    note(w.kind, r.ok ? t('warnings.source.saved') : explain(r.data));
  });
  const links = missing.flatMap((s) => [' ', t(`warnings.source.${s}`), ' ', t('warnings.source.notSet'), ' ', el('a', { href: SOURCE_PAGE[s] }, t('warnings.source.setup')), '.']);
  return el('label', { class: 'field' }, el('span', {}, t('warnings.source.label', { what: t(`warnings.input.${inp.key}`) })), sel, el('span', { class: 'hint' }, t('warnings.source.hint'), ...links));
}

function paint(w) {
  const kind = w.kind;
  const [level, ic] = LEVEL[w.state];
  const badge = part(kind, '[data-badge]');
  badge.className = `ac-status ${level}`;
  badge.replaceChildren(icon(ic, 20), el('span', {}, t(`warnings.state.${w.state}`)));
  // folded-card chip + open state
  const chipKey = w.state === 'off' ? 'off' : w.state === 'triggered' ? 'triggered' : w.available ? 'watching' : 'noData';
  const [cc, ci] = CHIP[chipKey];
  const chip = part(kind, '[data-chip]');
  chip.className = `badge ${cc}`;
  chip.replaceChildren(icon(ci, 16), el('span', {}, t(`warnings.chip.${chipKey}`, { since: timeOf(w.since) })));
  const det = part(kind, 'details[data-fold]'); // folded by default (owner 2026-12-02); the chip in the summary shows the state
  if (!(kind in prevState)) { const sv = savedOpen(kind); det.open = sv === null ? false : sv; det.addEventListener('toggle', () => saveOpen(kind, det.open)); }
  prevState[kind] = w.state;
  part(kind, '[data-reason]').textContent = reasonText(w.reason);
  const showReset = w.state === 'triggered' && w.canReset;
  part(kind, '[data-act="reset"]').hidden = !showReset;
  part(kind, '[data-reset-hint]').hidden = !showReset;
  // the source pickers are rebuilt on each refresh (live values) unless one is being used
  const box = part(kind, '[data-sources]');
  if (!box.contains(document.activeElement)) box.replaceChildren(...w.inputs.map((inp) => sourceField(w, inp)));
  const btn = part(kind, '[data-act="notify"]');
  btn.disabled = !w.alarmEntityId;
  btn.title = w.alarmEntityId ? '' : t('warnings.notify.waiting');
  const nm = part(kind, '[data-notify-msg]');
  const rule = w.notifyRule;
  if (rule && rule.exists) nm.replaceChildren(t(rule.enabled ? 'warnings.notify.existsOn' : 'warnings.notify.existsOff'), ' ', el('a', { href: '/rules' }, t('warnings.notify.open')));
  else if (!w.alarmEntityId) nm.textContent = t('warnings.notify.waiting');
  else nm.textContent = '';
}

function wire(kind) {
  const c = card(kind);
  c.querySelector('[data-act="save"]').addEventListener('click', async () => {
    const body = {};
    for (const [name, type] of FIELDS[kind]) {
      const input = forms[kind][name];
      if (type === 'bool') body[name] = input.checked;
      else if (type === 'num') { if (!Number.isFinite(input.valueAsNumber)) { note(kind, explain({ code: 'warnings.invalid' })); return; } body[name] = input.valueAsNumber; } else body[name] = input.value;
    }
    const r = await api('PUT', `/api/v1/weather/warnings/${kind}`, body);
    if (!r.ok) { note(kind, explain(r.data)); return; }
    fillForm(kind, r.data.warner.config);
    if (kind === 'heat') syncHeat();
    paint(r.data.warner);
    const notes = (r.data.clamped || []).filter((x) => x.path.startsWith(`warners.${kind}.`)).map((x) => t('warnings.clamped', { field: labelOf(x.path.split('.').pop()), from: fmtNumber(x.from), to: fmtNumber(x.to) }));
    note(kind, [t('warnings.saved'), ...notes].join(' '));
  });
  c.querySelector('[data-act="reset"]').addEventListener('click', async () => {
    const r = await api('POST', `/api/v1/weather/warnings/${kind}/reset`);
    if (!r.ok) { note(kind, explain(r.data)); await refresh(); return; }
    paint(r.data.warner);
    note(kind, t(r.data.triggeredAgain ? 'warnings.reset.again' : 'warnings.reset.done'));
  });
  c.querySelector('[data-act="notify"]').addEventListener('click', async () => {
    const w = last.find((x) => x.kind === kind);
    const r = await api('POST', '/api/v1/webpush/templates/weather.warning', { entityId: w.alarmEntityId });
    if (!r.ok) { note(kind, explain(r.data)); return; }
    part(kind, '[data-notify-msg]').replaceChildren(t('warnings.notify.done'), ' ', el('a', { href: '/rules' }, t('warnings.notify.open')));
    await refresh();
  });
  c.querySelector('[data-act="test"]')?.addEventListener('click', async () => {
    const input = {};
    for (const [name, inp] of Object.entries(tests[kind])) {
      if (inp.type === 'checkbox') input[name] = inp.checked;
      else if (Number.isFinite(inp.valueAsNumber)) input[name] = inp.valueAsNumber;
    }
    const r = await api('POST', `/api/v1/weather/warnings/${kind}/test`, { input });
    const out = part(kind, '[data-test-result]');
    if (!r.ok) { out.textContent = explain(r.data); return; }
    out.textContent = r.data.active ? t('warnings.test.would', { reason: reasonText(r.data.reason) }) : t('warnings.test.wouldNot');
  });
}

let last = [];
let first = true;
async function refresh() {
  const r = await api('GET', '/api/v1/weather/warnings');
  if (!r.ok) { note(KINDS[0], t('warnings.loadFailed')); return; }
  tz = r.data.timeZone || tz;
  last = r.data.warnings;
  for (const w of last) {
    if (w.kind === 'heat') { forecastActive = w.forecastActive !== false; syncHeat(); }
    if (first) { build(w); wire(w.kind); }
    paint(w);
  }
  first = false;
}

await refresh();
setInterval(refresh, REFRESH_MS);
