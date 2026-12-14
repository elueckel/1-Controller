// /forecast: status in words, provider choice (Open-Meteo or Wunderground), save and test, values and the 5-day table.
// PV module fields (tilt, direction, kWp, shade windows) are edited here and sent as pv.arrays; the preview is POST /api/v1/forecast/pv/preview (pure).
// API: GET /api/v1/forecast, PUT /api/v1/forecast/settings, POST /api/v1/forecast/refresh, GET /api/v1/status (time zone).
// textContent only; texts from the catalogue. The Wunderground key never reaches the browser (only status.hasKey).
import { el, icon, loadLang, explain, field, COMPASS, compassOf } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return { ok: false, status: 401, data: {} }; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
};

const I = await loadLang();
const { t, fmtDateTime, fmtNumber } = I;
const LEVEL = { unset: 'info', waiting: 'info', ok: 'ok', error: 'err' };
const LEVEL_ICON = { ok: 'check', err: 'error', info: 'info' };
const MIN_WU = 60;
const MIN_OM = 15;
const POLL_MS = 10000;
let tz = 'UTC';
let timer = null;
let hasKey = false;
const say = (text) => { $('#msg').textContent = text; };
const when = (ms) => (ms ? fmtDateTime(ms, tz) : t('forecast.status.never'));
const provider = () => ($('#prov-wu').checked ? 'wunderground' : 'open-meteo');
const num = (v, unit) => (v === null || v === undefined ? '-' : `${fmtNumber(v)} ${unit}`.trim());

function paintStatus(d) {
  const st = d.status;
  const level = LEVEL[st.state] || 'info';
  const detail = st.state === 'unset' ? t(`forecast.reason.${st.reasonCode}`) : t(`source.state.${st.state}.next`);
  $('#fc-status').replaceChildren(
    el('p', { class: `ac-status ${level}` }, icon(LEVEL_ICON[level], 20), el('strong', {}, t(`source.state.${st.state}.title`))),
    el('p', { class: 'hint' }, detail, st.errorCode ? ` ${t(`forecast.error.${st.errorCode}`)}` : ''),
    el('ul', {},
      el('li', {}, t('forecast.status.last'), ': ', when(st.fetchedAt)),
      el('li', {}, t('forecast.status.next'), ': ', st.nextFetchAt ? when(st.nextFetchAt) : t('forecast.status.never'))));
  // while waiting for the first answer the status flips by itself
  clearTimeout(timer);
  if (st.state === 'waiting') timer = setTimeout(refresh, POLL_MS);
}

function paintValues(d) {
  const rows = d.items.filter((i) => !/^day\d\./.test(i.field));
  $('#fc-values').replaceChildren(rows.length
    ? el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, t('forecast.values.col.name')), el('th', {}, t('forecast.values.col.value')), el('th', {}, t('forecast.values.col.state')))),
      el('tbody', {}, rows.map((i) => el('tr', {}, el('td', {}, t(`forecast.field.${i.field}`)), el('td', {}, i.available ? num(i.value, i.unit) : '-'), el('td', {}, t(i.available ? 'forecast.values.ok' : i.attrs && i.attrs.unsupported ? 'forecast.values.unsupported' : 'forecast.values.unavailable'))))))
    : el('p', { class: 'empty' }, t('forecast.values.empty')));
}

function paintDays(d) {
  const v = (n, f) => { const i = d.items.find((x) => x.field === `day${n}.${f}`); return i && i.available ? i : null; };
  const days = [1, 2, 3, 4].filter((n) => ['temperatureMax', 'temperatureMin', 'precipitation', 'precipChance'].some((f) => v(n, f)));
  $('#days').hidden = !(d.settings.provider === 'wunderground' && days.length);
  const cell = (n, f) => { const i = v(n, f); return el('td', {}, i ? num(i.value, i.unit) : '-'); };
  $('#fc-days').replaceChildren(el('table', {},
    el('thead', {}, el('tr', {}, ['day', 'max', 'min', 'rain', 'chance'].map((k) => el('th', {}, t(`forecast.days.col.${k}`))))),
    el('tbody', {}, days.map((n) => el('tr', {}, el('td', {}, t(`forecast.day.${n}`)), cell(n, 'temperatureMax'), cell(n, 'temperatureMin'), cell(n, 'precipitation'), cell(n, 'precipChance'))))));
}

// ---- PV module fields ----
// arrays: editable rows with strings in the inputs; lastSun = sun[] of the last preview (to turn a clock time into a direction)
let arrays = [];
let lastSun = null;
const numIn = (min, max, step, value, onInput) => {
  const x = el('input', { type: 'number', min, max, step, value });
  x.addEventListener('input', () => onInput(x.value));
  return x;
};
const pvFromForm = () => ({
  kWp: Number($('#kwp').value), performanceRatio: Number($('#pr').value), inverterKw: Number($('#inverter').value || 0),
  arrays: arrays.map((a) => ({
    name: a.name, kWp: Number(a.kWp), tiltDeg: Number(a.tiltDeg), azimuthDeg: Number(a.azimuthDeg),
    shadeTimes: a.shadeTimes.map((w) => ({ from: w.from, to: w.to, beamPct: Number(w.beamPct || 0) })),
    shade: a.shade.map((w) => ({ fromAzDeg: Number(w.fromAzDeg), toAzDeg: Number(w.toAzDeg), belowElevDeg: Number(w.belowElevDeg), beamPct: Number(w.beamPct || 0) })),
  })),
});
// clock time of the previewed day -> sun azimuth (linear between the hourly mid-slot values), null without a preview
function azimuthAt(hhmm) {
  const m = /^(\d{2}):(\d{2})$/.exec(hhmm);
  if (!lastSun || !m) return null;
  const x = Math.min(lastSun.sun.length - 1, Math.max(0, (Number(m[1]) * 60 + Number(m[2])) / 60 - 0.5));
  const i = Math.floor(x);
  const a = lastSun.sun[i].az;
  const b = lastSun.sun[Math.min(i + 1, lastSun.sun.length - 1)].az;
  return Math.round(a + (b - a) * (x - i));
}

function paintArrays() {
  const sum = arrays.reduce((s, a) => s + (Number(a.kWp) || 0), 0);
  $('#kwp').disabled = arrays.length > 0;
  $('#pv-sum').textContent = arrays.length ? t('forecast.pv.arrays.sum', { kwp: fmtNumber(Math.round(sum * 100) / 100) }) : '';
  $('#pv-arrays').replaceChildren(...arrays.map((a, i) => {
    const dir = el('select', { 'aria-label': t('forecast.pv.arrays.azimuth') }, el('option', { value: '' }, t('climate.shade.dirCustom')), ...Object.keys(COMPASS).map((c) => el('option', { value: c }, t(`climate.shade.dir.${c}`))));
    dir.value = compassOf(a.azimuthDeg);
    const deg = numIn(0, 360, 1, a.azimuthDeg, (v) => { a.azimuthDeg = v; dir.value = compassOf(v); });
    deg.setAttribute('aria-label', t('forecast.pv.arrays.azimuthDeg'));
    dir.addEventListener('change', () => { if (dir.value) { a.azimuthDeg = String(COMPASS[dir.value]); deg.value = a.azimuthDeg; } });
    const remove = el('button', { type: 'button' }, t('forecast.pv.arrays.remove'));
    remove.addEventListener('click', () => { arrays.splice(i, 1); paintArrays(); });
    const shades = a.shade.map((w, j) => {
      const rm = el('button', { type: 'button' }, t('forecast.pv.arrays.remove'));
      rm.addEventListener('click', () => { a.shade.splice(j, 1); paintArrays(); });
      return el('div', { class: 'fgrid' },
        field(t('forecast.pv.shade.from'), numIn(0, 360, 1, w.fromAzDeg, (v) => { w.fromAzDeg = v; })),
        field(t('forecast.pv.shade.to'), numIn(0, 360, 1, w.toAzDeg, (v) => { w.toAzDeg = v; })),
        field(t('forecast.pv.shade.below'), numIn(0, 90, 1, w.belowElevDeg, (v) => { w.belowElevDeg = v; })),
        field(t('forecast.pv.shade.beam'), numIn(0, 100, 5, w.beamPct, (v) => { w.beamPct = v; })),
        el('div', { class: 'actions plain' }, rm));
    });
    const times = a.shadeTimes.map((w, j) => {
      const rm = el('button', { type: 'button' }, t('forecast.pv.arrays.remove'));
      rm.addEventListener('click', () => { a.shadeTimes.splice(j, 1); paintArrays(); });
      const tin = (key) => { const x = el('input', { type: 'time', value: w[key] }); x.addEventListener('input', () => { w[key] = x.value; }); return x; };
      return el('div', { class: 'fgrid' }, field(t('forecast.pv.shadeTimes.from'), tin('from')), field(t('forecast.pv.shadeTimes.to'), tin('to')), field(t('forecast.pv.shade.beam'), numIn(0, 100, 5, w.beamPct, (v) => { w.beamPct = v; })), el('div', { class: 'actions plain' }, rm));
    });
    const addTime = el('button', { type: 'button' }, t('forecast.pv.shadeTimes.add'));
    addTime.addEventListener('click', () => { a.shadeTimes.push({ from: '', to: '', beamPct: '0' }); paintArrays(); });
    const nameIn = el('input', { type: 'text', maxlength: 40, value: a.name });
    const heading = () => a.name || t('forecast.pv.arrays.untitled', { n: i + 1 });
    const title = el('h4', {}, heading());
    nameIn.addEventListener('input', () => { a.name = nameIn.value; title.textContent = heading(); });
    const time = el('input', { type: 'time' });
    const fromTime = (until) => {
      const az = azimuthAt(time.value);
      if (az === null) { say(t(time.value ? 'forecast.pv.shade.needPreview' : 'forecast.pv.shade.needTime')); return; }
      a.shade.push(until ? { fromAzDeg: '0', toAzDeg: String(az), belowElevDeg: '90', beamPct: '0' } : { fromAzDeg: String(az), toAzDeg: '360', belowElevDeg: '90', beamPct: '0' });
      paintArrays();
    };
    const addShade = el('button', { type: 'button' }, t('forecast.pv.shade.add'));
    addShade.addEventListener('click', () => { a.shade.push({ fromAzDeg: '', toAzDeg: '', belowElevDeg: '90', beamPct: '0' }); paintArrays(); });
    const until = el('button', { type: 'button' }, t('forecast.pv.shade.untilTime'));
    const since = el('button', { type: 'button' }, t('forecast.pv.shade.fromTime'));
    until.addEventListener('click', () => fromTime(true));
    since.addEventListener('click', () => fromTime(false));
    return el('div', { class: 'pv-arr' },
      el('div', { class: 'card-head' }, title, el('div', { class: 'actions' }, remove)),
      el('div', { class: 'fgrid' },
        field(t('forecast.pv.arrays.name'), nameIn),
        field(t('forecast.pv.arrays.kwp'), numIn(0.1, 100, 0.1, a.kWp, (v) => { a.kWp = v; paintSum(); })),
        field(t('forecast.pv.arrays.tilt'), numIn(0, 90, 1, a.tiltDeg, (v) => { a.tiltDeg = v; }), '', t('forecast.pv.arrays.tiltHint')),
        el('div', { class: 'field' }, el('span', {}, t('forecast.pv.arrays.azimuth')), el('div', { class: 'pv-dir' }, dir, deg), el('span', { class: 'hint' }, t('forecast.pv.arrays.azimuthHint')))),
      el('div', { class: 'card-head' }, el('h5', {}, t('forecast.pv.shadeTimes.heading')), el('div', { class: 'actions' }, addTime)),
      times,
      el('details', {}, el('summary', {}, t('forecast.pv.shade.advanced')),
        el('p', { class: 'hint' }, t('forecast.pv.shade.hint')),
        shades,
        el('div', { class: 'fgrid' }, field(t('forecast.pv.shade.time'), time), el('div', { class: 'actions plain' }, until, since)),
        el('div', { class: 'actions plain' }, addShade)));
  }));
}
const paintSum = () => { $('#pv-sum').textContent = t('forecast.pv.arrays.sum', { kwp: fmtNumber(Math.round(arrays.reduce((s, a) => s + (Number(a.kWp) || 0), 0) * 100) / 100) }); };
const fromSettings = (list) => list.map((a) => ({
  name: a.name, kWp: String(a.kWp), tiltDeg: String(a.tiltDeg), azimuthDeg: String(a.azimuthDeg),
  shadeTimes: (a.shadeTimes || []).map((w) => ({ from: w.from, to: w.to, beamPct: String(w.beamPct || 0) })),
  shade: (a.shade || []).map((w) => ({ fromAzDeg: String(w.fromAzDeg), toAzDeg: String(w.toAzDeg), belowElevDeg: String(w.belowElevDeg), beamPct: String(w.beamPct || 0) })),
}));

$('#pv-add').addEventListener('click', () => {
  arrays.push({ name: '', kWp: '', tiltDeg: '30', azimuthDeg: '180', shade: [], shadeTimes: [] });
  paintArrays();
});

// preview table: sun hours only; Tagessumme in the last row
async function runPreview() {
  const r = await api('POST', '/api/v1/forecast/pv/preview', { pv: pvFromForm(), date: $('#pv-date').value, sky: $('#pv-sky').value });
  if (!r.ok) { say(explain(r.data)); return; }
  say('');
  const d = r.data;
  if (!d.covered) { $('#pv-preview-out').replaceChildren(el('p', { class: 'hint' }, t('forecast.pv.preview.notCovered'))); return; }
  lastSun = d;
  const hm = new Intl.DateTimeFormat(document.documentElement.lang, { timeZone: tz, hour: '2-digit', minute: '2-digit' });
  const names = arrays.map((a) => a.name);
  const rows = d.total.map((v, i) => i).filter((i) => d.sun[i].elev > 0 || d.total[i] > 0);
  const k = (v) => fmtNumber(v);
  $('#pv-preview-out').replaceChildren(el('table', {},
    el('thead', {}, el('tr', {}, el('th', {}, t('forecast.pv.preview.hour')), el('th', {}, t('forecast.pv.preview.sun')), names.map((n) => el('th', {}, n)), el('th', {}, t('forecast.pv.preview.total')))),
    el('tbody', {},
      rows.map((i) => el('tr', {}, el('td', {}, hm.format(new Date((d.dayStartSec + i * 3600) * 1000))), el('td', {}, `${Math.round(d.sun[i].az)}° / ${Math.round(d.sun[i].elev)}°`), d.perArray.map((a, n) => el('td', {}, k(a[i]), d.shaded && d.shaded[n][i] ? ` (${t('forecast.pv.preview.shaded')})` : '')), el('td', {}, k(d.total[i])))),
      el('tr', {}, el('th', {}, t('forecast.pv.preview.day')), el('td', {}), d.dayPerArray.map((v) => el('td', {}, k(v))), el('td', {}, k(d.dayTotal))))));
}
$('#pv-run').addEventListener('click', runPreview);
{
  const d = new Date();
  $('#pv-date').value = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// shows only what belongs to the chosen provider; Wunderground has a 60 minute floor
function applyProvider() {
  const wu = provider() === 'wunderground';
  const min = wu ? MIN_WU : MIN_OM;
  $('#fc-om').hidden = wu;
  $('#fc-wu').hidden = !wu;
  $('#fc-pv').hidden = wu;
  $('#pv-preview').hidden = wu;
  $('#fc-pv-off').hidden = !wu;
  $('#interval').min = min;
  if (Number($('#interval').value) < min) $('#interval').value = min;
  $('#interval').previousElementSibling.textContent = t('forecast.interval', { min });
  $('#fc-quota').textContent = wu ? t('forecast.quota', { calls: Math.round(1440 / Number($('#interval').value || min)) }) : '';
}

function paint(d, formToo) {
  hasKey = d.status.hasKey;
  $('#prov-wu').disabled = !hasKey;
  $('#fc-needkey').hidden = hasKey;
  if (formToo) {
    $('#prov-wu').checked = d.settings.provider === 'wunderground';
    $('#prov-om').checked = !$('#prov-wu').checked;
    $('#enabled').checked = d.settings.enabled;
    $('#interval').value = d.settings.intervalMin;
    $('#stale').value = d.settings.staleAfterMin;
    $('#timeout').value = d.settings.timeoutMs;
    $('#kwp').value = d.settings.pv.kWp;
    $('#pr').value = d.settings.pv.performanceRatio;
    $('#inverter').value = d.settings.pv.inverterKw || 0;
    arrays = fromSettings(d.settings.pv.arrays || []);
    paintArrays();
    applyProvider();
  }
  paintStatus(d);
  paintValues(d);
  paintDays(d);
}

async function refresh(formToo = false) {
  const r = await api('GET', '/api/v1/forecast');
  if (!r.ok) { say(t('forecast.loadFailed')); return; }
  paint(r.data, formToo === true);
}

for (const id of ['#prov-om', '#prov-wu']) $(id).addEventListener('change', applyProvider);
$('#interval').addEventListener('input', applyProvider);

$('#refresh').addEventListener('click', async () => {
  const r = await api('POST', '/api/v1/forecast/refresh', {});
  if (!r.ok) { say(explain(r.data)); return; }
  paint(r.data, false);
});

// save, then fetch once and show the outcome right away
$('#save').addEventListener('click', async () => {
  const r = await api('PUT', '/api/v1/forecast/settings', {
    provider: provider(), enabled: $('#enabled').checked, intervalMin: Number($('#interval').value), staleAfterMin: Number($('#stale').value), timeoutMs: Number($('#timeout').value),
    pv: pvFromForm(),
  });
  if (!r.ok) { say(explain(r.data)); return; }
  say(t('forecast.saved'));
  if (!r.data.settings.enabled || r.data.status.state === 'unset') {
    $('#fc-result').replaceChildren(el('p', { class: 'hint' }, t(r.data.settings.enabled ? `forecast.reason.${r.data.status.reasonCode}` : 'forecast.test.off')));
    paint(r.data, true);
    return;
  }
  const f = await api('POST', '/api/v1/forecast/refresh', {});
  if (!f.ok) { say(explain(f.data)); return; }
  const bad = f.data.status.state === 'error' || f.data.status.state === 'unset';
  $('#fc-result').replaceChildren(bad
    ? el('p', { class: 'ac-status err' }, icon('error', 20), el('strong', {}, t('forecast.test.fail')), ' ', t(`forecast.error.${f.data.status.errorCode || 'http'}`))
    : el('p', { class: 'ac-status ok' }, icon('check', 20), el('strong', {}, t('forecast.test.ok'))));
  paint(f.data, true);
});

const st = await api('GET', '/api/v1/status');
if (st.ok && st.data.timeZone) tz = st.data.timeZone;
await refresh(true);
