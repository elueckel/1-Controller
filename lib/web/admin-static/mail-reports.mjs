// /mail-reports: loads, saves and tests the scheduled e-mail summaries. textContent only; texts from the catalogue.
// API: GET/PUT /api/v1/mail-reports, GET /api/v1/mail-reports/preview?kind=, POST /api/v1/mail-reports/test {kind}.
import { loadLang, explain } from './ui.mjs';

const $ = (s) => document.querySelector(s);
const api = async (method, url, body) => {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return { ok: false, status: 401, data: {} }; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
};
const { t } = await loadLang();
const say = (text) => { $('#msg').textContent = text; };
const BOOLS = ['enabled', 'daily', 'weekly', 'energy', 'heating'];
let current = null;

function fill(s) {
  current = s;
  for (const k of BOOLS) $(`#mr-${k}`).checked = s[k];
  $('#mr-to').value = s.to;
  $('#mr-at').value = s.at;
  $('#mr-weekday').value = String(s.weekday);
}

async function load() {
  const r = await api('GET', '/api/v1/mail-reports');
  if (r.ok) fill(r.data.settings); else say(explain(r.data));
}

async function save() {
  const s = { ...current, to: $('#mr-to').value.trim(), at: $('#mr-at').value, weekday: Number($('#mr-weekday').value) };
  for (const k of BOOLS) s[k] = $(`#mr-${k}`).checked;
  const r = await api('PUT', '/api/v1/mail-reports', s);
  if (r.ok) { fill(r.data.settings); say(t('mailReports.saved')); } else say(explain(r.data));
}

async function test(kind) {
  const r = await api('POST', '/api/v1/mail-reports/test', { kind });
  say(r.ok ? t('mailReports.sent') : explain(r.data));
}

async function preview(kind) {
  const r = await api('GET', `/api/v1/mail-reports/preview?kind=${kind}`);
  if (r.ok) $('#mr-out').textContent = `${r.data.subject}\n\n${r.data.text}`; else say(explain(r.data));
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const [act, kind] = b.dataset.act.split('-');
  if (act === 'save') save();
  else if (act === 'test') test(kind);
  else if (act === 'preview') preview(kind);
});
load();
