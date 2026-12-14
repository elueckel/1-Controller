// Admin shell: drawer menu, theme toggle, status bar. textContent only. Never reloads on 401 (the login page would loop).
import { icon } from './ui.mjs';
import './help.mjs';
import './search.mjs';
const $ = (s) => document.querySelector(s);
document.body.classList.add('js');

const menu = $('[data-shell=menu]');
const rail = $('#ac-rail');
const setNav = (open) => {
  document.body.dataset.nav = open ? 'open' : 'closed';
  menu.setAttribute('aria-expanded', String(open));
  if (open) rail.querySelector('a').focus(); else menu.focus();
};
menu.addEventListener('click', () => setNav(document.body.dataset.nav !== 'open'));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.dataset.nav === 'open') setNav(false); });
document.addEventListener('click', (e) => {
  if (document.body.dataset.nav === 'open' && !rail.contains(e.target) && !menu.contains(e.target)) setNav(false);
});

$('[data-shell=theme]').addEventListener('click', () => {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === 'dark'
    : matchMedia('(prefers-color-scheme: dark)').matches;
  const next = dark ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('ac-theme', next); } catch { /* private mode */ }
});

$('#ac-lang').addEventListener('change', async (e) => {
  try {
    const r = await fetch('/api/v1/settings/ui', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ lang: e.target.value }) });
    if (r.ok) location.reload();
  } catch { /* offline: keep the page */ }
});

const LEVEL_ICON = { ok: 'check', warn: 'warn', err: 'error', info: 'info' };
async function refresh() {
  if (document.hidden) return;
  let h;
  try {
    const r = await fetch('/api/v1/admin/health');
    if (!r.ok) return; // 401/404: leave the bar empty
    h = await r.json();
  } catch { return; }
  const bar = $('#ac-bar');
  bar.textContent = '';
  for (const b of h.bar || []) {
    const a = document.createElement('a');
    a.className = `badge ${b.level}`;
    a.href = b.href || '/';
    const t = document.createElement('span');
    t.textContent = b.text;
    a.append(icon(LEVEL_ICON[b.level] || 'info', 16), t);
    bar.append(a);
  }
  $('#ac-logout').hidden = !h.passwordOn;
  const ua = $('#ac-userapp');
  if (h.userApp && h.userApp.port > 0) {
    ua.href = `${h.userApp.https ? 'https' : 'http'}://${location.hostname}:${h.userApp.port}/`;
    ua.hidden = false;
  }
}
refresh();
setInterval(refresh, 60000);
