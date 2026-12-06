// /ecowitt: copy fields, plain-language status, settings form, last values. textContent only; texts from the catalogue.
// API: GET /api/v1/ecowitt, PUT /api/v1/ecowitt/settings, GET /api/v1/status (time zone). There is no station key; the API returns room, staleAfterSec, hasStation.
import { el, icon, loadLang, explain } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return { ok: false, status: 401, data: {} }; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
};

const I = await loadLang();
const { t, tn, fmtDateTime } = I;
const POLL_MS = 10000;
const LEVEL = { unset: 'info', waiting: 'info', ok: 'ok', error: 'err' };
const LEVEL_ICON = { ok: 'check', err: 'error', info: 'info' };
let tz = 'UTC';
let timer = null;
const say = (text) => { $('#msg').textContent = text; };

// known field -> catalogue name; channel sensors (temp_ch3.temperature) share one key with {n}; unknown fields keep the raw name
function fieldName(field) {
  const key = `ecowitt.field.${field}`;
  const hit = t(key);
  if (hit !== key) return hit;
  const m = /^(\w+?)_ch(\d)\.(\w+)$/.exec(field);
  if (m) {
    const ck = `ecowitt.field.${m[1]}_chN.${m[3]}`;
    const v = t(ck, { n: m[2] });
    if (v !== ck) return v;
  }
  return field;
}

function paintStatus(d) {
  const s = d.status;
  const st = s.source;
  const stale = st.error === 'stale' ? [t('ecowitt.source.stale', { when: fmtDateTime(st.at, tz) })] : [];
  const lines = [
    el('li', {}, t('ecowitt.status.lastPush'), ': ', s.lastPushAt ? fmtDateTime(s.lastPushAt, tz) : t('ecowitt.status.never')),
    el('li', {}, tn('ecowitt.status.values', s.fieldCount)),
  ];
  if (s.unknownKeys.length) lines.push(el('li', {}, tn('ecowitt.status.unknown', s.unknownKeys.length), ': ', s.unknownKeys.join(', ')));
  const oor = (s.outOfRange || []);
  if (oor.length) lines.push(el('li', {}, tn('ecowitt.status.outOfRange', oor.length), ': ', oor.map(fieldName).join(', ')));
  if (s.dropped + s.limited) lines.push(el('li', {}, tn('ecowitt.status.dropped', s.dropped + s.limited)));
  const level = LEVEL[st.state] || 'info';
  $('#eco-status').replaceChildren(
    el('p', { class: `ac-status ${level}` }, icon(LEVEL_ICON[level], 20), el('strong', {}, t(`source.state.${st.state}.title`))),
    el('p', { class: 'hint' }, t(st.state === 'unset' ? 'ecowitt.source.unset' : `source.state.${st.state}.next`), ...stale.map((x) => ` ${x}`)),
    el('ul', {}, lines));
}

function paintValues(d) {
  const items = d.lastPush.items;
  if (!items.length) { $('#eco-values').replaceChildren(el('p', { class: 'empty' }, t('ecowitt.values.none'))); return; }
  // lightning.time arrives as Unix seconds; show it as local time (the entity keeps the number for rules)
  const val = (it) => {
    if (typeof it.value === 'boolean') return t(it.value ? 'common.yes' : 'common.no');
    if (it.field === 'lightning.time' && Number(it.value) > 1e9) return fmtDateTime(Number(it.value) * 1000, tz);
    return it.value;
  };
  $('#eco-values').replaceChildren(el('table', {},
    el('thead', {}, el('tr', {}, ...['name', 'value', 'unit', 'state'].map((k) => el('th', {}, t(`ecowitt.values.${k}`))))),
    el('tbody', {}, items.map((it) => el('tr', {},
      el('td', {}, fieldName(it.field)), el('td', {}, val(it)), el('td', {}, it.field === 'lightning.time' ? '' : it.unit),
      el('td', {}, t(it.available === false ? 'ecowitt.values.unavailable' : 'ecowitt.values.current')))))));
}

function paint(d, formToo) {
  paintStatus(d);
  paintValues(d);
  if (formToo) {
    $('#room').value = d.settings.room;
    $('#stale').value = d.settings.staleAfterSec;
  }
  // until the first push (also when nothing was seen yet) the status flips by itself
  clearTimeout(timer);
  if (/^(unset|waiting)$/.test(d.status.source.state)) timer = setTimeout(refresh, POLL_MS);
}

async function refresh(formToo = false) {
  const r = await api('GET', '/api/v1/ecowitt');
  if (!r.ok) { say(t('ecowitt.loadFailed')); return; }
  paint(r.data, formToo === true);
}

async function put(body) {
  const r = await api('PUT', '/api/v1/ecowitt/settings', body);
  if (!r.ok) { say(explain(r.data)); return; }
  say(t('ecowitt.saved'));
  paint(r.data, true);
}

// copy buttons: clipboard where the browser allows it (HTTP on a LAN address often does not), else select the text
for (const b of document.querySelectorAll('[data-copy]')) {
  b.addEventListener('click', async () => {
    const input = document.getElementById(b.dataset.copy);
    try {
      if (!navigator.clipboard) throw new Error('no clipboard');
      await navigator.clipboard.writeText(input.value);
      say(t('ecowitt.copy.done'));
    } catch {
      input.focus();
      input.select();
      say(t('ecowitt.copy.select'));
    }
  });
}

$('#save').addEventListener('click', () => {
  put({ room: $('#room').value, staleAfterSec: Number($('#stale').value) });
});
$('#forget').addEventListener('click', () => { if (confirm(t('ecowitt.forget.confirm'))) put({ forgetStation: true }); });

const st = await api('GET', '/api/v1/status');
if (st.ok && st.data.timeZone) tz = st.data.timeZone;
await refresh(true);
