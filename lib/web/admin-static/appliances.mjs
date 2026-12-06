// /appliances: click handlers only; the page itself is rendered by the server (list and wizard).
// API: POST/PUT/DELETE /api/v1/appliances[/:id], POST .../reset, POST .../calibration/{start,evaluate,apply,cancel}.
// The recording only measures: nothing here switches or sends to a device. textContent only; texts from the catalogue.
import { loadLang, explain } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const TICK_MS = 20000;
const API = '/api/v1/appliances';
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return { ok: false, status: 401, data: {} }; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
};

const { t } = await loadLang();
const say = (text) => { $('#msg').textContent = text; };
const fail = (r) => say(explain(r.data));

$('#add')?.addEventListener('click', async () => {
  const r = await api('POST', API, { name: $('#add-name').value, powerEntityId: $('#add-power').value });
  if (r.ok) location.reload(); else if (r.status !== 401) fail(r);
});

document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const act = b.dataset.act;
  const wiz = b.closest('#wizard');
  if (wiz) {
    const url = `${API}/${encodeURIComponent(wiz.dataset.id)}/calibration/`;
    let body = {};
    if (act === 'apply') body = { powerThresholdW: $('#w-thr').value, minRuntimeMinutes: $('#w-min').value, finishDelayMinutes: $('#w-delay').value };
    const r = await api('POST', url + (act === 'defaults' ? 'apply' : act), body);
    if (!r.ok) { if (r.status !== 401) fail(r); return; }
    if (act === 'start' || act === 'evaluate') location.reload(); else location.href = '/appliances';
    return;
  }
  const row = b.closest('.ac-app');
  if (!row) return;
  const url = `${API}/${encodeURIComponent(row.dataset.id)}`;
  let r;
  if (act === 'delete') {
    if (!confirm(t('appliances.remove.confirm'))) return;
    r = await api('DELETE', url);
  } else if (act === 'reset') r = await api('POST', `${url}/reset`, {});
  else r = await api('PUT', url, { name: row.dataset.name, powerEntityId: row.dataset.power, powerThresholdW: row.querySelector('.a-thr').value, minRuntimeMinutes: row.querySelector('.a-min').value, finishDelayMinutes: row.querySelector('.a-delay').value });
  if (!r.ok) { if (r.status !== 401) fail(r); return; }
  if (act === 'save') say(t('appliances.saved')); else location.reload();
});

// A recording with no result yet: refresh the numbers. Never otherwise, typed values must not be wiped.
if ($('[data-recording]')) setInterval(() => location.reload(), TICK_MS);
