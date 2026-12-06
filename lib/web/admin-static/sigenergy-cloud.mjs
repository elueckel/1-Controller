// /sigenergy card #cloud: read-only Sigenergy cloud query (opt-in). textContent only; texts from the catalogue.
// API: GET /api/v1/sigenergy/cloud, PUT .../cloud/settings, POST .../cloud/test ({unblock}), POST .../cloud/poll, GET /api/v1/status (time zone).
// The password is never returned (hasPassword only); the user name is shown in plain text.
import { el, loadLang, explain } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return { ok: false, status: 401, data: {} }; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
};

const I = await loadLang();
const { t, fmtDateTime } = I;
let tz = 'UTC';
const say = (text) => { $('#cloud-msg').textContent = text; };
const when = (ms) => (ms ? fmtDateTime(ms, tz) : t('ecowitt.status.never'));
const errorText = (code) => t(`sigenergy.cloud.error.${String(code).replace(/^cloud\./, '')}`);

function paintSystems(d) {
  const sel = $('#cloud-system');
  const keep = sel.value || d.settings.systemId;
  const ids = d.systems.map((s) => s.systemId);
  const opts = [el('option', { value: '' }, t('sigenergy.cloud.systemNone')), ...d.systems.map((s) => el('option', { value: s.systemId }, s.name ? `${s.name} (${s.systemId})` : s.systemId))];
  if (keep && !ids.includes(keep)) opts.push(el('option', { value: keep }, keep));
  sel.replaceChildren(...opts);
  sel.value = keep || (d.systems.length === 1 ? d.systems[0].systemId : '');
}

function paintAdvanced(d) {
  const row = (cells, tag = 'td') => el('tr', {}, cells.map((c) => el(tag, {}, c)));
  $('#cloud-raw').replaceChildren(d.raw.length
    ? el('table', {}, el('thead', {}, row([t('sigenergy.cloud.rawName'), t('sigenergy.cloud.rawValue')], 'th')), el('tbody', {}, d.raw.map((r) => row([r.name, r.value]))))
    : el('p', { class: 'empty' }, t('sigenergy.cloud.rawNone')));
  $('#cloud-devices').replaceChildren(...d.devices.map((dev) => el('p', { class: 'hint' }, Object.entries(dev).map(([k, v]) => `${k}: ${v}`).join(', '))));
}

function paint(d, formToo) {
  const st = d.status;
  $('#cloud-status').replaceChildren(
    el('p', { class: `ac-status ${{ ok: 'ok', error: 'err', locked: 'err', rate: 'warn', stale: 'warn' }[st.state] || 'info'}` }, el('strong', {}, t(`sigenergy.cloud.state.${st.state}`)), st.errorCode ? ` ${errorText(st.errorCode)}` : ''),
    el('ul', {},
      el('li', {}, t('sigenergy.cloud.last'), ': ', when(st.fetchedAt)),
      el('li', {}, t('sigenergy.cloud.next'), ': ', st.state === 'off' || st.state === 'locked' ? '-' : when(st.nextAt)),
      el('li', {}, t('sigenergy.cloud.failed1h'), ': ', st.failedLogins1h)));
  $('#cloud-poll').disabled = !d.settings.enabled;
  $('#cloud-poll').title = d.settings.enabled ? '' : t('sigenergy.cloud.pollOff');
  $('#cloud-retry').hidden = st.state !== 'locked';
  $('#cloud-clear').disabled = !d.settings.username && !d.settings.hasPassword;
  paintSystems(d);
  paintAdvanced(d);
  if (formToo) {
    $('#cloud-enabled').checked = d.settings.enabled;
    $('#cloud-user').value = d.settings.username;
    $('#cloud-interval').value = d.settings.intervalSec;
    $('#cloud-pass').placeholder = t(d.settings.hasPassword ? 'sigenergy.cloud.passSet' : 'sigenergy.cloud.passNew');
  }
}

async function refresh(formToo = false) {
  const r = await api('GET', '/api/v1/sigenergy/cloud');
  if (!r.ok) { say(t('sigenergy.cloud.loadFailed')); return; }
  paint(r.data, formToo);
}

// PUT; the password only when typed (blank keeps the stored one)
async function save(body) {
  const r = await api('PUT', '/api/v1/sigenergy/cloud/settings', body);
  if (!r.ok) { say(explain(r.data)); return false; }
  $('#cloud-pass').value = '';
  say(t('sigenergy.cloud.saved'));
  paint(r.data, true);
  return true;
}

async function test(unblock) {
  const r = await api('POST', '/api/v1/sigenergy/cloud/test', unblock ? { unblock: true } : {});
  if (r.status === 409 || r.status === 429) { say(errorText(r.data.code)); await refresh(); return; }
  if (!r.ok) { say(explain(r.data)); return; }
  say(r.data.ok ? t('sigenergy.cloud.testOk') : `${t('sigenergy.cloud.testFail')} ${errorText(r.data.error)}`);
  paint(r.data, false);
}

async function poll() {
  const r = await api('POST', '/api/v1/sigenergy/cloud/poll', {});
  if (r.status === 429 && r.data.retryAfterSec) { say(t('sigenergy.cloud.pollWait').replace('{n}', r.data.retryAfterSec)); await refresh(); return; }
  if (r.status === 400 || r.status === 409 || r.status === 429) { say(errorText(r.data.code)); await refresh(); return; }
  if (!r.ok) { say(explain(r.data)); return; }
  say(r.data.ok ? t('sigenergy.cloud.pollOk') : `${t('sigenergy.cloud.pollFail')} ${errorText(r.data.error)}`);
  paint(r.data, false);
}

$('#cloud-save').addEventListener('click', () => {
  const pw = $('#cloud-pass').value;
  return save({ enabled: $('#cloud-enabled').checked, username: $('#cloud-user').value.trim(), systemId: $('#cloud-system').value, intervalSec: Number($('#cloud-interval').value), ...(pw.trim() ? { password: pw } : {}) });
});
$('#cloud-test').addEventListener('click', () => test(false));
$('#cloud-poll').addEventListener('click', poll);
$('#cloud-retry').addEventListener('click', () => test(true));
$('#cloud-clear').addEventListener('click', () => save({ clearCredentials: true }));

const st = await api('GET', '/api/v1/status');
if (st.ok && st.data.timeZone) tz = st.data.timeZone;
await refresh(true);
