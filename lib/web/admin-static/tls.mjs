// HTTPS assistant page: wires the buttons. createElement/textContent only; texts come from the catalogue.
import { loadLang } from './ui.mjs';

const { t, fmtDateTime } = await loadLang();
let tz = 'UTC';
await fetch('/api/v1/status').then((r) => r.json()).then((s) => { if (s && s.timeZone) tz = s.timeZone; }).catch(() => {});
const $ = (sel) => document.querySelector(sel);
const say = (text) => { $('#msg').textContent = text; };
async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return null; }
  return { ok: r.ok, data: await r.json().catch(() => ({})) };
}
const fail = (d) => { const k = 'tls.err.' + d.code; const m = t(k); say(m === k ? t('tls.err.failed') : m); };

async function generate(confirmOverwrite) {
  const names = $('#tls-names').value.split(/[\s,;]+/).filter(Boolean);
  say(t('tls.making'));
  const r = await post('/api/v1/tls/generate', { names, confirmOverwrite });
  if (!r) return;
  if (r.ok) { location.reload(); return; }
  if (r.data.code === 'tls.exists') {
    if (confirm(t('tls.confirmReplace'))) await generate(true); else say('');
    return;
  }
  fail(r.data);
}
const go = $('#tls-go');
if (go) go.addEventListener('click', () => generate(false));
const rs = $('#tls-restart-btn');
if (rs) rs.addEventListener('click', async () => { say(t('system.restarting')); await post('/api/v1/system/restart'); setTimeout(() => location.reload(), 8000); });

// --- Let's Encrypt card (#tls-acme): texts only via textContent; the access key is sent, never shown again ---
const ac = $('#tls-acme');
if (ac) {
  const status = $('#acme-status');
  const errText = (code) => { for (const k of ['tls.acme.err.' + String(code).replace(/^acme\./, ''), 'tls.err.' + code]) { const m = t(k); if (m !== k) return m; } return t('tls.acme.err.failed'); };
  const api = async (method, url, body) => {
    const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (r.status === 401) { location.reload(); return null; }
    return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
  };
  const show = (s) => {
    const l = s.last;
    let line = '';
    if (s.running) line = t('tls.acme.running');
    else if (l) {
      const when = fmtDateTime(l.at, tz);
      line = l.ok ? t(l.staging ? 'tls.acme.last.dry' : 'tls.acme.last.ok', { when }) : t('tls.acme.last.fail', { when, reason: errText(l.code) }) + (l.detail ? ' (' + l.detail + ')' : '');
    }
    status.textContent = line;
    if (typeof s.hasToken === 'boolean') mark(s.hasToken);
  };
  // dots show that a key is stored; the key itself is never sent back
  const mark = (has) => { const f = $('#acme-token'); f.placeholder = has ? '\u2022'.repeat(20) : ''; f.title = has ? t('tls.acme.key.saved') : ''; };
  const body = () => ({ hostname: $('#acme-host').value, staging: $('#acme-staging').checked, ...($('#acme-token').value ? { cfApiToken: $('#acme-token').value } : {}) });
  const save = async (extra = {}) => {
    const r = await api('PUT', '/api/v1/tls/acme', { ...body(), ...extra });
    if (r && !r.ok) say(errText(r.data.code));
    else if (r) { $('#acme-token').value = ''; mark(Boolean(r.data && r.data.hasToken)); }
    return r && r.ok ? r.data : null;
  };
  let timer = null;
  const poll = async () => {
    const r = await api('GET', '/api/v1/tls/acme');
    if (!r) return;
    show(r.data);
    if (r.data.running) { timer = setTimeout(poll, 3000); return; }
    timer = null;
    // after a request the server may not report 'running' yet: keep asking until a result newer than the click shows up (max 3 min)
    const since = Number(sessionStorage.getItem('acme-wait'));
    if (since) {
      const l = r.data.last;
      if (l && Number(l.at) >= since - 5000) { sessionStorage.removeItem('acme-wait'); if (l.ok && !l.staging) location.reload(); }
      else if (Date.now() - since < 180000) timer = setTimeout(poll, 3000);
      else sessionStorage.removeItem('acme-wait');
    }
  };
  $('#acme-save').addEventListener('click', async () => { if (await save()) say(t('tls.acme.saved')); });
  $('#acme-test').addEventListener('click', async () => {
    if (!(await save())) return;
    say(t('tls.acme.testing'));
    const r = await api('POST', '/api/v1/tls/acme/test');
    if (r) say(r.ok ? t('tls.acme.testOk', { zone: r.data.zone }) : errText(r.data.code));
  });
  $('#acme-go').addEventListener('click', async () => {
    const s = await save();
    if (!s) return;
    let r = await api('POST', '/api/v1/tls/acme/issue', {});
    if (r && r.status === 409 && r.data.code === 'tls.exists') {
      if (!confirm(t('tls.acme.confirmReplace'))) { say(''); return; }
      status.textContent = t('tls.acme.running');
      r = await api('POST', '/api/v1/tls/acme/issue', { confirmOverwrite: true });
    }
    if (!r) return;
    if (!r.ok) { say(errText(r.data.code)); status.textContent = errText(r.data.code); return; } // also next to the button: #msg is at the top of a long page
    say('');
    status.textContent = t('tls.acme.running');
    sessionStorage.setItem('acme-wait', String(Date.now()));
    poll();
  });
  const clr = $('#acme-clear');
  if (clr) clr.addEventListener('click', async () => { if (await save({ clearToken: true })) location.reload(); });
  poll();
}
