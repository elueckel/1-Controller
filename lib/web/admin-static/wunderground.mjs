// /wunderground: status in words, own-station download (save and test), optional upload. textContent only; texts from the catalogue.
// API: GET /api/v1/wunderground, PUT /api/v1/wunderground/settings, POST /api/v1/wunderground/test/{station,upload},
// GET /api/v1/status (time zone). Secrets are never returned: only hasApiKey / hasStationPassword.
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
const when = (ms) => (ms ? fmtDateTime(ms, tz) : t('ecowitt.status.never'));
const errorText = (code) => t(`wunderground.error.${code}`);
const fieldName = (f) => t(`wunderground.field.${f}`);

function paintStatus(d) {
  const st = d.status.source;
  const up = d.status.upload;
  const level = LEVEL[st.state] || 'info';
  $('#wu-status').replaceChildren(
    el('p', { class: `ac-status ${level}` }, icon(LEVEL_ICON[level], 20), el('strong', {}, t(`source.state.${st.state}.title`))),
    el('p', { class: 'hint' }, t(`source.state.${st.state}.next`), st.error ? ` ${errorText(st.error)}` : ''),
    el('ul', {},
      el('li', {}, t('wunderground.status.stationAt'), ': ', when(st.state === 'unset' ? 0 : st.at)),
      el('li', {}, t('wunderground.status.upload'), ': ', t(`wunderground.upload.state.${up.state}`), up.error ? ` ${errorText(up.error)}` : '', up.state === 'ok' ? ` (${when(up.at)})` : '')));
}

function paintQuota(d) {
  const l = d.limits;
  const parts = [t('wunderground.quota', { calls: l.callsPerDay, limit: l.dailyLimit })];
  if (l.forecastCallsPerDay) parts.push(t('wunderground.quota.forecast', { calls: l.forecastCallsPerDay }));
  $('#wu-quota').textContent = parts.join(' ');
  const onOff = (on) => t(on ? 'wunderground.access.on' : 'wunderground.access.off');
  $('#wu-used').textContent = t('wunderground.access.usedBy', { station: onOff(d.settings.station.enabled), forecast: onOff(l.forecastCallsPerDay > 0) });
  $('#wu-key-state').textContent = t(d.settings.hasApiKey ? 'wunderground.access.stateSet' : 'wunderground.access.stateMissing');
  $('#wu-key-clear').disabled = !d.settings.hasApiKey;
}

function paint(d, formToo) {
  paintStatus(d);
  paintQuota(d);
  if (formToo) {
    $('#wu-enabled').checked = d.settings.station.enabled;
    $('#wu-station').value = d.settings.station.stationId;
    $('#wu-poll').value = d.settings.station.pollIntervalSec;
    $('#wu-key').placeholder = t(d.settings.hasApiKey ? 'wunderground.key.placeholderSet' : 'wunderground.key.placeholderNew');
    $('#wu-up-enabled').checked = d.settings.upload.enabled;
    $('#wu-up-station').value = d.settings.upload.stationId;
    $('#wu-up-interval').value = d.settings.upload.intervalSec;
    $('#wu-up-password').placeholder = t(d.settings.upload.hasStationPassword ? 'wunderground.key.placeholderSet' : 'wunderground.key.placeholderNew');
    $('#wu-up-test').disabled = !d.settings.upload.enabled;
  }
  // while waiting for the first download the status flips by itself
  clearTimeout(timer);
  if (d.status.source.state === 'waiting') timer = setTimeout(refresh, POLL_MS);
}

async function refresh(formToo = false) {
  const r = await api('GET', '/api/v1/wunderground');
  if (!r.ok) { say(t('wunderground.loadFailed')); return; }
  paint(r.data, formToo === true);
}

// PUT; secrets only when typed (blank keeps the stored one). -> true when saved
async function save(body) {
  const r = await api('PUT', '/api/v1/wunderground/settings', body);
  if (!r.ok) { say(explain(r.data)); return false; }
  $('#wu-key').value = '';
  $('#wu-up-password').value = '';
  say(t('wunderground.saved'));
  paint(r.data, true);
  return true;
}

function showStationResult(r) {
  if (!r.ok) {
    $('#wu-result').replaceChildren(el('p', { class: 'ac-status err' }, icon('error', 20), el('strong', {}, t('wunderground.test.fail')), ' ', errorText(r.error)));
    return;
  }
  $('#wu-result').replaceChildren(
    el('p', { class: 'ac-status ok' }, icon('check', 20), el('strong', {}, t('wunderground.test.ok'))),
    el('ul', {}, r.values.map((v) => el('li', {}, fieldName(v.field), ': ', v.value, v.unit ? ` ${v.unit}` : ''))));
}

$('#wu-save').addEventListener('click', async () => {
  const ok = await save({
    station: { enabled: $('#wu-enabled').checked, stationId: $('#wu-station').value.trim(), pollIntervalSec: Number($('#wu-poll').value) },
  });
  if (!ok) return;
  const r = await api('POST', '/api/v1/wunderground/test/station', {});
  if (r.status === 409) { $('#wu-result').replaceChildren(el('p', { class: 'hint' }, t('wunderground.test.notConfigured'))); return; }
  if (!r.ok) { say(explain(r.data)); return; }
  showStationResult(r.data);
});

$('#wu-key-save').addEventListener('click', async () => {
  const key = $('#wu-key').value.trim();
  if (!key) { say(t('wunderground.access.empty')); return; }
  await save({ apiKey: key });
});
$('#wu-key-clear').addEventListener('click', () => save({ clearApiKey: true }));

async function saveUpload() {
  const pw = $('#wu-up-password').value.trim();
  return save({ upload: { enabled: $('#wu-up-enabled').checked, stationId: $('#wu-up-station').value.trim(), intervalSec: Number($('#wu-up-interval').value), ...(pw ? { stationPassword: pw } : {}) } });
}
$('#wu-up-save').addEventListener('click', saveUpload);
$('#wu-up-test').addEventListener('click', async () => {
  const r = await api('POST', '/api/v1/wunderground/test/upload', {});
  if (!r.ok) { say(explain(r.data)); return; }
  $('#wu-up-result').replaceChildren(r.data.ok
    ? el('p', { class: 'ac-status ok' }, icon('check', 20), el('strong', {}, tn('wunderground.upload.testOk', r.data.sent)))
    : el('p', { class: 'ac-status err' }, icon('error', 20), el('strong', {}, t('wunderground.test.fail')), ' ', errorText(r.data.error)));
  refresh();
});

const st = await api('GET', '/api/v1/status');
if (st.ok && st.data.timeZone) tz = st.data.timeZone;
await refresh(true);
