// Alerts centre on Home. Rows are built here from /api/v1/alerts (no device names in the server HTML); textContent only.
// An alert never runs anything: the buttons only open a page, acknowledge (Gesehen) or snooze (Später).
import { el, icon, loadLang, explain } from './ui.mjs';

const I = await loadLang();
const { t } = I;
const KIND_ICON = { battery: 'battery', unreach: 'offline', window: 'window', 'weather.heat': 'sun', 'weather.frost': 'sun', 'weather.storm': 'cloud', 'weather.stale': 'cloud', backup: 'backup', smb: 'backup', hcu: 'offline', hold: 'lock', climate: 'heat' };
const HOURS = [1, 24, 168];
const list = document.getElementById('alerts-list');
const empty = document.getElementById('alerts-empty');
const msg = document.getElementById('msg');

const api = async (method, url, body) => {
  let r;
  try { r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }); } catch { return { ok: false, data: {} }; } // server briefly unreachable: the 60 s refresh must not throw
  if (r.status === 401) { location.reload(); return { ok: false, data: {} }; }
  return { ok: r.ok, data: await r.json().catch(() => ({})) };
};
const local = (h) => typeof h === 'string' && h.startsWith('/'); // only same-site links
const say = (text) => { if (msg) msg.textContent = text; };

const sentence = (a) => {
  const key = a.kind === 'hold' ? `alerts.kind.hold.${a.params && a.params.indefinite ? 'indefinite' : 'timed'}` : `alerts.kind.${a.kind}`;
  return t(key, { name: a.name || '', room: a.room || '', ...(a.params || {}) });
};

async function act(method, url, body) {
  const r = await api(method, url, body);
  say(r.ok ? '' : explain(r.data));
  await load();
}

function row(a) {
  const show = a.show && (local(a.show.href) ? a.show.href : a.show.query ? `/devices?q=${encodeURIComponent(a.show.query)}` : null);
  const later = el('select', { 'aria-label': t('alerts.snoozeAria') }, el('option', { value: '' }, t('alerts.snooze')), HOURS.map((h) => el('option', { value: h }, t(`alerts.snooze.${h}`))));
  later.addEventListener('change', () => { if (later.value) act('POST', '/api/v1/alerts/snooze', { key: a.key, hours: Number(later.value) }); });
  const ack = el('button', { type: 'button' }, t('alerts.ack'));
  ack.addEventListener('click', () => act('POST', '/api/v1/alerts/ack', { key: a.key }));
  const mute = a.kind === 'window' && typeof a.key === 'string' && a.key.startsWith('window:') ? el('button', { type: 'button' }, t('alerts.mute')) : null;
  if (mute) mute.addEventListener('click', async () => {
    const s = await api('GET', '/api/v1/settings/alerts');
    if (!s.ok) { say(t('alerts.loadFailed')); return; }
    const id = a.key.slice('window:'.length);
    await act('PUT', '/api/v1/settings/alerts', { windowIgnore: [...new Set([...(s.data.windowIgnore || []), id])] });
    loadWin();
  });
  return el('li', { class: ['warn', 'err', 'info'].includes(a.level) ? a.level : 'warn' },
    icon(KIND_ICON[a.kind] || 'warn', 20),
    el('span', { class: 'ac-alert-text' }, sentence(a), a.room ? ` (${a.room})` : '', el('small', {}, t('alerts.since', { ago: I.fmtAgo(Date.now() - a.sinceMs, Date.now()) }))),
    el('span', { class: 'actions' },
      local(a.fix && a.fix.href) && el('a', { href: a.fix.href }, t('alerts.fix')), ' ',
      show && el('a', { href: show }, t('alerts.show')), ' ',
      ack, ' ', later, mute && ' ', mute));
}

async function load() {
  const r = await api('GET', '/api/v1/alerts');
  if (!r.ok) { say(t('alerts.loadFailed')); return; }
  const rows = Array.isArray(r.data.alerts) ? r.data.alerts : [];
  list.replaceChildren(...rows.map(row));
  empty.hidden = rows.length > 0;
}

const winMin = document.getElementById('alerts-win-min');
const winFrom = document.getElementById('alerts-win-from');
const winTo = document.getElementById('alerts-win-to');
const winIgnored = document.getElementById('alerts-win-ignored');
let winSettings = null;
async function loadWin() {
  if (!winMin) return;
  const r = await api('GET', '/api/v1/settings/alerts');
  if (!r.ok) return;
  winSettings = r.data;
  winMin.value = r.data.windowMin;
  winFrom.value = (r.data.windowQuiet && r.data.windowQuiet.from) || '';
  winTo.value = (r.data.windowQuiet && r.data.windowQuiet.to) || '';
  winIgnored.replaceChildren(...(r.data.windowIgnoreNames || []).map((n) => {
    const b = el('button', { type: 'button' }, t('alerts.win.unmute'));
    b.addEventListener('click', async () => {
      await act('PUT', '/api/v1/settings/alerts', { windowIgnore: (winSettings.windowIgnore || []).filter((x) => x !== n.id) });
      loadWin();
    });
    return el('li', {}, n.name === null ? t('alerts.win.deviceGone') : n.name, n.room ? ` (${n.room})` : '', ' ', b);
  }));
}
if (winMin) document.getElementById('alerts-win-save').addEventListener('click', async () => {
  const quiet = winFrom.value && winTo.value ? { from: winFrom.value, to: winTo.value } : null; // both empty = off
  const r = await api('PUT', '/api/v1/settings/alerts', { windowMin: Number(winMin.value), windowQuiet: quiet });
  say(r.ok ? t('alerts.win.saved') : explain(r.data));
  loadWin();
});

load();
loadWin();
setInterval(load, 60000);
