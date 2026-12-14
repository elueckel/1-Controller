// DOM side of the user app. Everything shown is built from views.mjs descriptors and mounted with
// textContent + attributes only (never HTML strings). State lives in S; the server is the source of truth.
import { baseTarget, nextExpiry, inboxLeave, updateAvailable, updateVM, extCodeText, extLoginText, isLockToggle, toggleBody, confirmBody, alertsVM, pageOfTile, bootLang, helpVM, otherLang, b64urlToBytes, bytesToB64url, passkeyAssertion, passkeyCreateOptions, passkeyCredential, passkeyGetOptions, aiRequestVM, chatErrorText, chatVM, CHAT_MAX, energyVM, energyReportVM, homeDayVM, costsVM, costDetailVM, COST_RANGES, COST_DETAIL_RANGES, REPORT_METRICS, accountVM, startRoute, climateVM, stepTarget, applySnapshot, applyTile, inboxVM, INBOX_LINKS, allTiles, backoffMs, colsFor, groupVM, groupsPresent, homeVM, detectIos, installHint, levelValue, lightTilesOn, lightsOn, moveItem, glassOn, nextTheme, removeItem, scenesVM, schedulesVM, scopesFor, shutterBody, tapLevel, tileVM, viewVM } from './vm.mjs';
import { setMessages, t as tx, tn, fmtNumber, fmtTime } from './i18n.mjs'; // tx: some functions below have a local `t` (a tile)
import { lockDialog, accountDialog, chatDialog, chatLogItems, climateScreen, energyScreen, reportScreen, costScreen, groupScreen, helpDialog, helpList, homeScreen, inboxButton, inboxScreen, loginScreen, offlineScreen, scenesScreen, scheduleDialog, tile, viewScreen, viewList, addList } from './views.mjs';

const A = '/api/v1/app/';
const SVG = 'http://www.w3.org/2000/svg';
const root = document.getElementById('app');
const sheet = document.getElementById('sheet'); // the account dialog lives outside #app, so re-rendering the screen never closes it
const statusEl = document.getElementById('status');
const wide = window.matchMedia('(min-width: 900px)');
// ponytail: one-shot per page load; a logout+login in the same page stays on the hash route
let startOpen = !/^#\/\w+/.test(location.hash);
const S = { route: 'home', user: null, model: null, states: {}, items: [], energy: undefined, homeDay: undefined, homeDayAt: 0, report: { metric: 'produced', days: 7, data: undefined }, cost: { range: 'month', data: undefined, handle: null, detailRange: 'month', detail: undefined }, climate: undefined, alerts: [], inbox: null, inboxFresh: new Set(), cstep: {}, idx: 0, edit: false, adding: false, q: '', addQ: '', theme: 'dark', glass: 'on', steps: {}, busy: new Set(), account: null, promptEvent: null, login: { users: [], hasGuest: false, selected: null, error: '' }, external: false, sk: null, skew: 0, pkLogin: null, retries: 0, sseRetries: 0, aiText: '', aiState: 'idle', schedules: undefined, chat: null, help: null, helpIndex: null };
let es = null;
let statusTimer = 0;

const say = (msg) => { statusEl.textContent = msg; clearTimeout(statusTimer); statusTimer = setTimeout(() => { statusEl.textContent = ''; }, 5000); };

// ---- theme (stored locally; ponytail: a brief dark flash for light users is accepted instead of an inline script)
try { S.theme = localStorage.getItem('ac-theme') === 'light' ? 'light' : 'dark'; } catch { /* storage blocked */ }
try { S.glass = localStorage.getItem('ac-glass') === 'off' ? 'off' : 'on'; } catch { /* storage blocked */ }
const applyTheme = () => {
  document.documentElement.dataset.theme = S.theme;
  document.documentElement.dataset.glass = glassOn(S.glass) ? 'on' : 'off';
  const m = document.querySelector('meta[name=theme-color]');
  if (m) m.setAttribute('content', S.theme === 'light' ? '#E8F2F1' : '#0A121A');
};
applyTheme();
// tab bar shrinks while scrolled; the class sits on <html> so render() does not reset it
window.addEventListener('scroll', () => document.documentElement.classList.toggle('tb-min', window.scrollY > 40), { passive: true });
document.addEventListener('touchstart', () => {}, { passive: true }); // iOS Safari only applies :active with a touch listener
// refraction (backdrop-filter: url()) only works in Chromium; userAgentData exists in secure contexts only, so plain-HTTP LAN stays off
if (navigator.userAgentData && navigator.userAgentData.brands.some((b) => b.brand === 'Chromium')) document.documentElement.classList.add('refract');

// ---- language. The catalogue is imported on demand (the service worker caches it); the language comes from the server
// (me.lang, or login-options.lang before sign-in), never from the browser. localStorage only remembers the last one for offline starts.
let langReady = false;
async function applyLang(l) {
  for (const c of [l, otherLang(l)]) { // a catalogue that fails to load must not stop the app
    try {
      setMessages(c, (await import(`./i18n-${c}.mjs`)).default);
      document.documentElement.lang = c;
      langReady = true;
      try { localStorage.setItem('ac-lang', c); } catch { /* storage blocked */ }
      return;
    } catch { /* try the other one */ }
  }
}
async function ensureLang() {
  if (langReady) return;
  let l = 'de';
  try { if (localStorage.getItem('ac-lang') === 'en') l = 'en'; } catch { /* storage blocked */ }
  await applyLang(l);
}

// ---- descriptor -> DOM
function mount(d, svg = false) {
  if (typeof d === 'string') return document.createTextNode(d);
  const isSvg = svg || d.tag === 'svg';
  const el = isSvg ? document.createElementNS(SVG, d.tag) : document.createElement(d.tag);
  for (const [k, v] of Object.entries(d.attrs)) {
    el.setAttribute(k, v);
    if (k === 'data-pct') el.style.setProperty('--pct', `${v}%`);
  }
  for (const c of d.children) el.append(mount(c, isSvg));
  return el;
}

// ---- api
class ApiError extends Error { constructor(status, body) { super((body && (body.error || body.reason)) || `HTTP ${status}`); this.status = status; this.body = body; } }
// ---- external Face ID session key: a non-extractable ECDSA P-256 key made for one sign-in. Every write on that session carries
// X-AC-Sig (see lib/web/extLogin.js). Kept in IndexedDB so a reload within the 24 h session needs no new Face ID; a lost key = one Face ID tap.
const idbDo = (mode, fn) => new Promise((ok, no) => {
  const r = indexedDB.open('ac-ext', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('k');
  r.onerror = () => no(r.error);
  r.onsuccess = () => { const q = fn(r.result.transaction('k', mode).objectStore('k')); q.onsuccess = () => ok(q.result); q.onerror = () => no(q.error); };
});
const keyLoad = () => idbDo('readonly', (o) => o.get('sk')).catch(() => null);
const keySave = (k) => idbDo('readwrite', (o) => o.put(k, 'sk')).catch(() => {});
const keyDrop = () => { S.sk = null; return idbDo('readwrite', (o) => o.delete('sk')).catch(() => {}); };
async function signWrite(method, url, payload) {
  const enc = new TextEncoder();
  const ts = String(Date.now() + S.skew); // skew: the server clock, learned from the Date header
  const nonce = bytesToB64url(crypto.getRandomValues(new Uint8Array(16)));
  const hash = bytesToB64url(await crypto.subtle.digest('SHA-256', enc.encode(payload)));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, S.sk.priv, enc.encode(`ac1\n${method}\n${url}\n${ts}\n${nonce}\n${hash}`));
  return `${ts}.${nonce}.${bytesToB64url(sig)}`;
}

async function api(path, { method = 'GET', body } = {}) {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const headers = body === undefined ? {} : { 'Content-Type': 'application/json' };
  if (S.sk && method !== 'GET') headers['X-AC-Sig'] = await signWrite(method, A + path, payload || '');
  const res = await fetch(A + path, { method, credentials: 'same-origin', headers, body: payload });
  const date = Date.parse(res.headers.get('Date'));
  if (date) S.skew = date - Date.now();
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (res.status === 401 && !/^login(\/|$)/.test(path)) {
    if (S.sk) await keyDrop();
    await showLogin();
    if (data && data.code === 'session.unsigned') { S.login.error = extCodeText(data); render(); }
    throw new ApiError(401, data);
  }
  if (!res.ok && !(data && data.tile)) throw new ApiError(res.status, data); // 409/502 press results still carry the tile
  return { status: res.status, data };
}

// ---- rendering
// /dashboard exists in the home network only; the model says whether this user has a tab there
const hasDashboard = () => Boolean(S.model && S.model.dashboard) && !S.external;
const chrome = () => ({ hour: new Date().getHours(), date: { day: new Date().getDay(), d: new Date().getDate(), m: new Date().getMonth() }, theme: S.theme, glass: glassOn(S.glass), user: S.user, lights: S.model ? lightsOn(S.model, S.states) : 0, groups: S.model ? groupsPresent(S.model) : [], chat: Boolean(S.model && S.model.chat), unread: S.inbox ? S.inbox.unread : 0, alerts: S.alerts.length, update: updateVM(S.update, { ios: detectIos(navigator.userAgent, navigator.maxTouchPoints), standalone: window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true }) });
const cols = () => colsFor(wide.matches);
const installNow = () => installHint({
  secure: window.isSecureContext, promptAvailable: Boolean(S.promptEvent),
  standalone: window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
  ios: detectIos(navigator.userAgent, navigator.maxTouchPoints),
});
// keep the shell (.app wallpaper, .main, tab bar with its backdrop layer) alive across route changes and swap only the
// parts that differ; all listeners sit on root/document, so replaced nodes need no re-binding. false = caller does a full swap.
function patchShell(cur, next) {
  if (!cur || !cur.classList.contains('app') || !next.classList.contains('app')) return false;
  const sels = ['.rail', 'header.top', '#main'];
  const cn = cur.querySelector('nav.bottom'), nn = next.querySelector('nav.bottom');
  if (!cn || !nn || sels.some((q) => !cur.querySelector(q) || !next.querySelector(q))) return false;
  cur.dataset.route = next.dataset.route;
  for (const q of sels) cur.querySelector(q).replaceWith(next.querySelector(q));
  const ra = cur.querySelector(':scope > .right'), rb = next.querySelector(':scope > .right');
  if (ra && rb) ra.replaceWith(rb); else if (rb) cur.append(rb); else if (ra) ra.remove();
  const ca = [...cn.children], na = [...nn.children];
  if (ca.length === na.length && ca.every((a, i) => a.getAttribute('href') === na[i].getAttribute('href') && a.textContent === na[i].textContent)) {
    ca.forEach((a, i) => { const c = na[i].getAttribute('aria-current'); if (c) a.setAttribute('aria-current', c); else a.removeAttribute('aria-current'); });
  } else cn.replaceWith(nn);
  return true;
}
function focusEnd(id) {
  const i = document.getElementById(id);
  if (!i) return;
  i.focus();
  i.setSelectionRange(i.value.length, i.value.length);
}
function draw() {
  if (!S.user) { root.replaceChildren(mount(loginScreen({ ...S.login, install: installNow() }))); return; }
  if (!S.model) { root.replaceChildren(mount(offlineScreen())); return; }
  const pagerLeft = (document.getElementById('pager') || { scrollLeft: 0 }).scrollLeft;
  const c = chrome();
  let desc;
  if (S.route === 'me' && S.user.role !== 'guest') desc = viewScreen({ ...viewVM(S.model, S.states, S.items, S.edit, cols(), S.q, S.addQ), adding: S.adding, chrome: c });
  else if (S.route === 'energy' && c.groups.includes('energy')) desc = energyScreen({ ...energyVM(S.model.energy ? S.energy : null), ...(S.model.costs && !S.model.energy ? { empty: false } : {}), home: homeDayVM(S.homeDay, S.energy), costs: S.model.costs ? costsVM(S.cost.data, S.cost.range, S.cost.all) : null, sections: groupVM(S.model, S.states, 'energy', cols()).sections, dashboard: hasDashboard(), chrome: c });
  else if (S.route === 'energyreport' && c.groups.includes('energy') && S.model.energy && S.user.role !== 'guest') desc = reportScreen({ ...energyReportVM(S.report.data, S.report.metric, S.report.days), chrome: c });
  else if (S.route === 'energycost' && c.groups.includes('energy') && S.model.costs && S.cost.handle) desc = costScreen({ ...costDetailVM(S.cost.detail, S.cost.detailRange), chrome: c });
  else if (S.route === 'climate' && c.groups.includes('climate')) {
    const cl = S.model.climate ? S.climate : null;
    if (cl && cl.zones.length) desc = climateScreen({ ...climateVM(cl), dashboard: hasDashboard(), chrome: c });
    else { // no zones: today's setpoint tiles
      const g = groupVM(S.model, S.states, 'climate', cols());
      if (cl === undefined) g.sections = []; // first load: title only, no setpoint tiles that vanish when the zones arrive
      desc = groupScreen({ ...g, dashboard: hasDashboard(), chrome: c });
    }
  }
  else if (S.route === 'inbox' && S.user.role !== 'guest') desc = inboxScreen({ ...inboxVM(S.inbox, Date.now(), S.inboxFresh), alerts: alertsVM(S.alerts), chrome: c });
  else if (S.route === 'scenes') desc = scenesScreen({ ...scenesVM(S.model, S.states, { text: S.aiText, state: S.aiState }), schedules: schedulesVM(S.schedules), chrome: c });
  else { S.route = 'home'; desc = homeScreen({ ...homeVM(S.model, S.states, S.idx, cols()), dashboard: hasDashboard(), chrome: c }); }
  const focused = document.activeElement && document.activeElement.id;
  const next = mount(desc);
  if (!patchShell(root.firstElementChild, next)) root.replaceChildren(next);
  if (focused === 'view-q' || focused === 'add-q') focusEnd(focused); // ponytail: iOS may still close the keyboard on a snapshot redraw; the typing path redraws only the list
  const pager = document.getElementById('pager');
  if (pager && pager.children[S.idx]) pager.scrollTo({ left: pagerLeft || pager.children[S.idx].offsetLeft, behavior: 'instant' });
  const dlg = document.getElementById('add-dialog');
  if (dlg) { dlg.addEventListener('close', () => { S.adding = false; }); dlg.showModal(); }
  tickClock();
  if (S.focusAfter && S.route === 'home') { const id = S.focusAfter; S.focusAfter = null; focusTile(id); }
}
const calm = window.matchMedia('(prefers-reduced-motion: reduce)');
// only a route change cross-fades (app.css); stream/state renders swap instantly. draw() runs inside the callback,
// so it reads the state at swap time (a tile event in between is not lost) and pager restore, showModal, tickClock stay in it.
function render(animate = false) {
  const ios = detectIos(navigator.userAgent, navigator.maxTouchPoints);
  // ponytail: WebKit view-transition snapshots lose backdrop blur on glass layers (suspected cause of the flicker on the iPhone PWA); remove the !ios guard once verified fixed
  if (animate && !ios && document.startViewTransition && !calm.matches) document.startViewTransition(draw);
  else draw();
}

// patch every element of one tile in place, keeping focus; skipped while its slider is being used
function patchTile(id) {
  const t = allTiles(S.model).find((x) => x.id === id);
  if (!t) return;
  for (const el of root.querySelectorAll('[data-tile]')) {
    if (el.dataset.tile !== id) continue;
    const active = document.activeElement;
    if (active && active.type === 'range' && el.contains(active)) continue;
    const sel = el.contains(active) && active.dataset.act ? `[data-act="${active.dataset.act}"]${active.dataset.dir ? `[data-dir="${active.dataset.dir}"]` : ''}` : null;
    const next = mount(tile(tileVM(t, S.states[id], Number(el.dataset.span) || 1), el.dataset.variant));
    el.replaceWith(next);
    if (sel) { const f = next.matches(sel) ? next : next.querySelector(sel); if (f) f.focus(); }
  }
  const n = lightsOn(S.model, S.states);
  const lo = document.getElementById('lights-on');
  if (lo) lo.textContent = tn('app.hdr.lightsOn', n);
}

function tickClock() {
  const t = document.getElementById('clock-time');
  if (!t) return;
  const now = new Date();
  t.textContent = fmtTime(now.getTime());
  document.getElementById('clock-day').textContent = tx(`app.day.${now.getDay()}`);
}
setInterval(tickClock, 20000);

// ---- data
// no polling: loaded when the screen is entered and on every (re)connect, then pushed by the `energy` event
async function loadEnergy() {
  if (!S.model) return; // nothing is concluded before the model is known
  if (!S.model.energy) { S.energy = null; return; }
  const before = JSON.stringify(S.energy);
  try { S.energy = (await api('energy')).data; } catch (err) { if (err.status === 401 || S.energy !== undefined) return; S.energy = null; } // 401 shows the login; else keep what we have; a failed first load shows the 'no data' state, not the placeholder forever
  if (S.route === 'energy' && JSON.stringify(S.energy) !== before) render();
}

// consumption card: loaded when the screen is entered / on reconnect, then at most once a minute on energy events; never for guests
async function loadHomeDay() {
  if (S.route !== 'energy' || !S.model || !S.model.energy || !S.user || S.user.role === 'guest') return;
  S.homeDayAt = Date.now();
  try { S.homeDay = (await api('energy/home')).data; } catch (err) { if (err.status === 401 || S.homeDay !== undefined) return; S.homeDay = null; }
  if (S.route === 'energy') render();
}

// report view: loaded when entered and when the range changes (no push); never for guests
async function loadReport() {
  if (S.route !== 'energyreport' || !S.model || !S.model.energy || !S.user || S.user.role === 'guest') return;
  const { days } = S.report;
  try { const d = (await api(`energy/days/${days}`)).data; if (days !== S.report.days) return; S.report.data = d; } catch (err) { if (err.status === 401 || S.report.data !== undefined) return; S.report.data = null; }
  if (S.route === 'energyreport') render();
}

// costs card and detail: loaded when entered or when the range changes (no push); the server refuses guests, the model flag is only set for allowed roles
async function loadCosts() {
  if (S.route !== 'energy' || !S.model || !S.model.costs || !S.user) return;
  const { range } = S.cost;
  try { const d = (await api(`energy/costs?range=${range}`)).data; if (range !== S.cost.range) return; S.cost.data = d; } catch (err) { if (err.status === 401 || S.cost.data !== undefined) return; S.cost.data = null; }
  if (S.route === 'energy') render();
}
async function loadCostDetail() {
  if (S.route !== 'energycost' || !S.model || !S.model.costs || !S.user) return;
  if (!S.cost.handle) { location.hash = '#/energy'; return; }
  const { handle, detailRange } = S.cost;
  try { const d = (await api(`energy/costs/${encodeURIComponent(handle)}?range=${detailRange}`)).data; if (handle !== S.cost.handle || detailRange !== S.cost.detailRange) return; S.cost.detail = d; } catch (err) { if (err.status === 401 || S.cost.detail !== undefined) return; S.cost.detail = null; }
  if (S.route === 'energycost') render();
}

// like energy: when the screen is entered and on every (re)connect, then pushed by the `climate` event
const climateBusy = () => Object.keys(S.cstep).length > 0; // a debounced target is waiting: its answer refreshes everything
async function loadClimate() {
  if (!S.model) return; // nothing is concluded before the model is known
  if (!S.model.climate) { S.climate = null; return; }
  const before = JSON.stringify(S.climate);
  try { S.climate = (await api('climate')).data; } catch (err) { if (err.status === 401 || S.climate !== undefined) return; S.climate = null; } // as loadEnergy; a failed first load becomes today's groupScreen
  if (S.route === 'climate' && !climateBusy() && JSON.stringify(S.climate) !== before) render();
}

// Schedules of the Szenen tab: loaded whenever the tab is opened (guests have none; 403 or any failure = section hidden, last good data kept).
async function loadSchedules() {
  if (!S.user || S.user.role === 'guest') { S.schedules = null; return; }
  const before = JSON.stringify(S.schedules);
  try { S.schedules = (await api('schedules')).data; } catch (err) { if (err.status === 401) return; if (S.schedules === undefined || err.status === 403) S.schedules = null; }
  if (S.route === 'scenes' && JSON.stringify(S.schedules) !== before) render();
}

// read-only strip on Home: loaded on every (re)connect, then re-read on the payload-free `alerts` event (guests never get it)
async function loadAlerts() {
  if (!S.user || S.user.role === 'guest') { S.alerts = []; return; }
  try { S.alerts = (await api('alerts')).data.alerts; } catch { return; } // 401 shows the login; else keep what we have
  if (S.model) paintInbox();
}

// "Gesehen": shared acknowledge (same flag as the admin centre). Optimistic removal, then the server list wins.
async function alertSeen(ref) {
  const key = `alertseen:${ref}`;
  if (S.busy.has(key)) return;
  S.busy.add(key);
  const before = S.alerts;
  S.alerts = S.alerts.filter((a) => a.ref !== ref);
  paintInbox();
  try { await api('alerts/seen', { method: 'POST', body: { id: ref } }); } catch (err) {
    S.alerts = before;
    paintInbox();
    if (err.status === 404) loadAlerts(); else if (err.status !== 401) say(err.status ? err.message : tx('app.hubDown'));
  } finally { S.busy.delete(key); }
}

// tapping an alert row: switch to the page holding the tile and flash it (no new focus mechanism exists)
function focusTile(id) {
  const i = S.model ? pageOfTile(S.model, id) : -1;
  if (i < 0) return;
  S.idx = i;
  const p = document.getElementById('pager');
  if (p && p.children[i]) p.scrollTo({ left: p.children[i].offsetLeft });
  markRoom();
  const el = (root.querySelector(`[data-tile="${CSS.escape(id)}"] .tile-btn`) || root.querySelector(`[data-tile="${CSS.escape(id)}"]`));
  if (el) { el.scrollIntoView({ block: 'center' }); el.focus({ preventScroll: true }); }
}

// Inbox: GET on every (re)connect and on the payload-free `messages` event. While the screen is open and visible, the list is marked read
// at once (badge cleared) but the 'New' chips stay for this visit (S.inboxFresh). Guests have no inbox.
const setBadge = (n) => { try { Promise.resolve(n > 0 ? navigator.setAppBadge && navigator.setAppBadge(n) : navigator.clearAppBadge && navigator.clearAppBadge()).catch(() => {}); } catch { /* no badge support */ } };
function paintInbox() {
  setBadge(S.inbox ? S.inbox.unread : 0);
  if (!S.model) return;
  const b = document.getElementById('inbox-btn');
  if (S.route === 'inbox') render(); else if (b) b.replaceWith(mount(inboxButton(S.inbox ? S.inbox.unread : 0, false, S.alerts.length)));
}
// ponytail: latest call wins; a GET the server answers before an earlier POST is rare and the next GET corrects it
let inboxSeq = 0;
async function markInboxRead() {
  ++inboxSeq;
  try {
    const r = await api('messages/read', { method: 'POST', body: {} });
    if (S.inbox) S.inbox = { messages: S.inbox.messages.map((m) => ({ ...m, read: true })), unread: r.data.unread };
  } catch { /* stays unread, shown again next time */ }
  paintInbox();
}
async function loadInbox() {
  if (!S.user || S.user.role === 'guest') { S.inbox = null; setBadge(0); return; }
  const seq = ++inboxSeq;
  let got;
  try { got = (await api('messages')).data; } catch { return; } // 401 shows the login; else keep what we have
  if (seq !== inboxSeq) return; // a newer load, read or delete overtook this answer
  S.inbox = got;
  clearTimeout(S.inboxTimer); // reload when the next temporary row expires, so it and the badge go away with the screen open
  const next = nextExpiry(got.messages);
  if (next !== null) S.inboxTimer = setTimeout(loadInbox, Math.min(Math.max(next - (Date.now() + S.skew) + 1000, 1000), 2 ** 31 - 1));
  if (S.route === 'inbox' && document.visibilityState === 'visible' && S.inbox.unread > 0) {
    for (const m of S.inbox.messages) if (!m.read) S.inboxFresh.add(m.id);
    await markInboxRead();
  } else paintInbox();
}
function resetInbox() { S.inbox = null; S.inboxFresh = new Set(); setBadge(0); }
async function inboxDelete(id) { // DELETE needs a JSON body ({}), the server answers 415/400 without it
  ++inboxSeq;
  try {
    const r = await api(id === undefined ? 'messages' : `messages/${encodeURIComponent(id)}`, { method: 'DELETE', body: {} });
    if (S.inbox) S.inbox = { messages: id === undefined ? [] : S.inbox.messages.filter((m) => String(m.id) !== String(id)), unread: r.data.unread };
    paintInbox();
  } catch (err) { if (err.status === 404) loadInbox(); else if (err.status !== 401) say(err.status ? err.message : tx('app.hubDown')); }
}

async function loadModel() {
  S.model = (await api('model')).data;
  if (S.user.role !== 'guest') { const v = (await api('view')).data; S.items = v.items; S.start = v.start; }
  if (startOpen) {
    startOpen = false;
    if (startRoute(location.hash, S.user.role, S.start) === 'me') { S.route = 'me'; history.replaceState(null, '', '#/me'); }
  }
  render();
}

async function showLogin() {
  closeStream();
  S.user = null; S.start = undefined; S.model = null; S.states = {}; resetInbox(); S.energy = undefined; S.climate = undefined; S.homeDay = undefined; S.homeDayAt = 0; closeAccount(); S.chat = null; S.report = { metric: 'produced', days: 7, data: undefined }; S.cost = { range: 'month', data: undefined, handle: null, detailRange: 'month', detail: undefined };
  try {
    const o = await (await fetch(`${A}login-options`)).json();
    await applyLang(bootLang(null, o));
    S.external = o.external === true;
    S.login = { users: o.users, hasGuest: o.hasGuest, selected: null, error: '', external: S.external, device: false, deviceName: '', faceId: keyOk() };
    if (S.external) { // a remembered device greets by the stored name; any failure just shows the name + password form
      try { const d = await (await fetch(`${A}login/device`, { credentials: 'same-origin' })).json(); if (d && d.device === true && typeof d.name === 'string') Object.assign(S.login, { device: true, deviceName: d.name }); } catch { /* password form */ }
    }
  } catch { await ensureLang(); S.login.error = tx('app.hubDown'); }
  render();
  if (S.external) prefetchLogin();
}

// Face ID sign-in on the external port. The challenge (and the session key it is bound to) is fetched when the login screen shows,
// so the tap can call navigator.credentials.get synchronously (WebKit wants the prompt inside the gesture).
const keyOk = () => Boolean(window.PublicKeyCredential && navigator.credentials && window.crypto && crypto.subtle && window.indexedDB);
async function prefetchLogin() {
  S.pkLogin = null;
  const b = document.querySelector('[data-act="extpasskey"]');
  if (b) b.setAttribute('aria-disabled', 'true');
  if (!keyOk() || S.user) return;
  try {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
    const r = await api('login/passkey/options', { method: 'POST', body: { sessionKey: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } } });
    S.pkLogin = { opts: r.data, key: { priv: kp.privateKey, jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } }, at: Date.now() };
    const nb = document.querySelector('[data-act="extpasskey"]');
    if (nb) nb.removeAttribute('aria-disabled');
  } catch { /* the button stays disabled; the next visit of the screen or a failed sign-in tries again */ }
}
function onExtPasskey() {
  const p = S.pkLogin;
  S.pkLogin = null; // one challenge, one try
  if (!p || Date.now() - p.at > 110000) { prefetchLogin(); return; }
  // still inside the click: the prompt starts here, synchronously
  navigator.credentials.get(passkeyGetOptions(p.opts)).then((c) => extSignIn('login/passkey', { assertion: passkeyAssertion(c), sessionKey: p.key.jwk }, p.key),
    (err) => { S.login.error = tx(err && err.name === 'NotAllowedError' ? 'app.passkey.cancelled' : 'app.passkey.failed'); render(); prefetchLogin(); });
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.external && !S.user) prefetchLogin(); }); // iOS suspends the page; the challenge lives 120 s

async function boot() {
  let me;
  try {
    const res = await fetch(`${A}me`, { credentials: 'same-origin' });
    if (res.status === 401) { await showLogin(); return; }
    const body = await res.json();
    me = body.user;
    S.external = body.external === true;
    if (S.external) S.sk = await Promise.race([keyLoad(), new Promise((r) => setTimeout(() => r(null), 1500))]); // iOS standalone apps can leave IndexedDB hanging: never let that block the start
    await applyLang(bootLang(body));
  } catch (err) { // offline or hub down: keep the cached shell and retry
    console.warn('boot failed:', err && err.name, err && err.message); // visible in Safari's Web Inspector when a start problem is not the network
    await ensureLang();
    root.replaceChildren(mount(offlineScreen()));
    say(tx('app.hubDown'));
    setTimeout(boot, backoffMs(S.retries++));
    return;
  }
  S.retries = 0;
  S.user = me;
  try { await loadModel(); } catch (err) { if (err.status !== 401) { say(tx('app.hubDown')); setTimeout(boot, backoffMs(S.retries++)); } return; }
  openStream();
  syncPush();
  loadInbox();
}

// ---- new app version (the hub reports its build in every snapshot). Only ever on a tap, never automatically.
const BUILD = '__VERSION__';
async function reloadApp() {
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    if (reg) {
      await Promise.race([reg.update(), new Promise((r) => setTimeout(r, 3000))]);
      if (reg.installing || reg.waiting) await new Promise((r) => { navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }); setTimeout(r, 5000); });
    }
  } catch { /* no service worker: plain reload */ }
  location.reload();
}

// ---- live stream
function closeStream() { if (es) { es.close(); es = null; } }
function openStream() {
  closeStream();
  es = new EventSource(`${A}events`);
  es.addEventListener('snapshot', (e) => {
    const d = JSON.parse(e.data);
    S.sseRetries = 0;
    S.update = updateAvailable(BUILD, d.app);
    S.states = applySnapshot(S.states, d);
    if (S.model && d.version !== S.model.version) loadModel().then(loadEnergy).then(loadHomeDay).then(loadCosts).then(loadReport).then(loadClimate).then(loadAlerts).catch(() => {}); else { render(); loadEnergy(); loadHomeDay(); loadReport(); loadClimate(); loadAlerts(); }
    loadInbox();
  });
  es.addEventListener('tile', (e) => { const d = JSON.parse(e.data); S.states = applyTile(S.states, d); if (S.model) patchTile(d.id); });
  es.addEventListener('energy', (e) => { const before = JSON.stringify(S.energy); S.energy = JSON.parse(e.data); if (S.route === 'energy' && JSON.stringify(S.energy) !== before) render(); if (Date.now() - S.homeDayAt > 60000) loadHomeDay(); });
  es.addEventListener('climate', (e) => { if (!climateBusy()) { const before = JSON.stringify(S.climate); S.climate = JSON.parse(e.data); if (S.route === 'climate' && JSON.stringify(S.climate) !== before) render(); } });
  es.addEventListener('alerts', () => { loadAlerts(); });
  es.addEventListener('messages', () => { loadInbox(); });
  es.addEventListener('model', () => { openStream(); }); // reopen only: the new snapshot carries the state of tiles that were just added (else they show 'Lädt' until the value changes) and its version mismatch makes the snapshot handler call loadModel() once; loading here too reloaded twice
  es.onerror = async () => {
    if (!es || es.readyState !== EventSource.CLOSED) return; // CONNECTING: the browser retries by itself
    closeStream();
    try { await api('me'); } catch (err) { if (err.status === 401) return; }
    setTimeout(openStream, backoffMs(S.sseRetries++));
  };
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && S.user) openStream(); }); // iOS suspends the stream

// ---- actions
async function press(id, body) {
  const t = allTiles(S.model).find((x) => x.id === id);
  try {
    const r = await api(`tiles/${encodeURIComponent(id)}/press`, { method: 'POST', body: body || {} });
    if (r.data && r.data.tile) { S.states = applyTile(S.states, r.data.tile); patchTile(id); }
    if (r.status === 200) return true;
    say(`${t ? t.label : tx('app.tile.tile')}: ${(r.data && (r.data.reason || r.data.error)) || tx('app.tile.notDone')}`);
  } catch (err) {
    const code = err.body && typeof err.body.code === 'string' && err.body.code.startsWith('passkey.') ? err.body.code.slice(8) : '';
    if (extCodeText(err.body)) say(`${t ? `${t.label}: ` : ''}${extCodeText(err.body)}`);
    else if (['required', 'unavailable', 'failed'].includes(code)) say(`${t ? `${t.label}: ` : ''}${tx(`app.passkey.${code}`)}`); // the server text is English; the catalogue speaks the user's language
    else if (err.status !== 401) say(err.status ? `${t ? `${t.label}: ` : ''}${err.message}` : tx('app.hubDown'));
  }
  return false;
}

// Override sheet. Only the sid goes over the wire; the server decides who may change what and answers 404 for anything else.
function openSchedDialog(sid) {
  const it = schedulesVM(S.schedules).items.find((x) => x.sid === sid);
  if (!it) return;
  sheet.replaceChildren(mount(scheduleDialog(it.form)));
  const dlg = document.getElementById('sched-dialog');
  dlg.addEventListener('close', () => sheet.replaceChildren());
  dlg.showModal();
}
const closeSchedDialog = () => { const d = document.getElementById('sched-dialog'); if (d) d.close(); sheet.replaceChildren(); };
const schedMode = () => { const r = document.querySelector('#sched-dialog input[name="sched-mode"]:checked'); return r ? r.value : 'skip'; };
function schedModeChanged() {
  const m = schedMode();
  for (const f of document.querySelectorAll('#sched-dialog [data-modes]')) f.hidden = !f.dataset.modes.split(' ').includes(m);
}
// server codes -> catalogue (the server text is English); unknown/hidden schedule closes the sheet and re-reads the list
function schedError(err) {
  const code = err.body && typeof err.body.code === 'string' ? err.body.code.slice(9) : '';
  if (err.status === 404 || err.status === 403) { closeSchedDialog(); say(tx('app.sched.err.unknown')); loadSchedules(); return; }
  const msg = err.status === 429 ? tx('app.sched.err.limit') : ['range', 'shift', 'mode'].includes(code) ? tx(`app.sched.err.${code}`) : err.status ? err.message : tx('app.hubDown');
  const el = document.getElementById('sched-err');
  if (el) el.textContent = msg; else say(msg);
}
async function schedCall(sid, method, body) {
  const path = `schedules/${encodeURIComponent(sid)}/override`;
  try {
    const r = await api(path, { method, body });
    S.schedules = { ...S.schedules, items: S.schedules.items.map((x) => (x.sid === sid ? r.data : x)) };
    closeSchedDialog();
    say(tx(method === 'PUT' ? 'app.sched.saved' : 'app.sched.cleared'));
    render();
  } catch (err) { if (err.status !== 401) schedError(err); }
}
function saveSched(sid) {
  const mode = schedMode();
  const body = { mode, until: document.getElementById('sched-until').value };
  const from = document.getElementById('sched-from').value;
  if (mode !== 'off' && from) body.from = from;
  if (mode === 'shift') body.shiftMin = (document.getElementById('sched-dir').value === 'earlier' ? -1 : 1) * Number(document.getElementById('sched-min').value);
  schedCall(sid, 'PUT', body);
}

// Confirm alert (locked lock, or a scene that touches a lock). Opening it never sends anything; only lockconfirm does.
// Face ID: the challenge is fetched when the dialog opens, so the confirm click can call navigator.credentials.get synchronously
// (WebKit wants the prompt inside the user gesture; an await in between may lose it).
const faceIdOn = () => Boolean(window.PublicKeyCredential && navigator.credentials);
function openLockDialog(t) {
  const pk = t.passkey === true;
  sheet.replaceChildren(mount(lockDialog({ id: t.id, label: t.label, scene: t.kind === 'scene' || t.kind === 'automation', passkey: pk, plain: t.plain === true, unlock: !(isLockToggle(t) && S.states[t.id] && S.states[t.id].on !== true), latch: isLockToggle(t) && t.latch === true })));
  const dlg = document.getElementById('lock-dialog');
  dlg.addEventListener('close', () => sheet.replaceChildren());
  dlg.showModal();
  S.pk = null;
  if (!pk) return;
  api(`tiles/${encodeURIComponent(t.id)}/challenge`, { method: 'POST', body: {} }).then((r) => {
    if (!document.getElementById('lock-dialog')) return; // closed meanwhile
    S.pk = { id: t.id, opts: r.data };
    for (const b of document.querySelectorAll('#lock-dialog [data-act="lockconfirm"], #lock-dialog [data-act="latchconfirm"]')) b.removeAttribute('aria-disabled');
  }, (err) => {
    if (err.status === 401) return;
    closeLockDialog();
    say(`${t.label}: ${extCodeText(err.body) || tx(err.body && err.body.code === 'passkey.unavailable' ? 'app.passkey.unavailable' : 'app.passkey.failed')}`);
  });
}
const closeLockDialog = () => { const d = document.getElementById('lock-dialog'); if (d) d.close(); sheet.replaceChildren(); };
// "Open" (pull the latch): the tile button only opens the dialog; latchconfirm is the only place that sends { latch: true }.
function onLatch(id) {
  const t = allTiles(S.model).find((x) => x.id === id);
  const s = S.states[id];
  if (!t || !s || s.available === false || !isLockToggle(t) || t.latch !== true) return;
  openLockDialog(t);
}
function onLatchConfirm(id) {
  closeLockDialog();
  const t = allTiles(S.model).find((x) => x.id === id);
  const s = S.states[id];
  if (!t || !s || s.available === false || !isLockToggle(t) || t.latch !== true) return;
  if (t.passkey === true) {
    const pk = S.pk;
    S.pk = null; // one challenge, one try
    if (!pk || pk.id !== id || !faceIdOn()) { say(`${t.label}: ${tx(faceIdOn() ? 'app.passkey.failed' : 'app.passkey.unsupported')}`); return; }
    navigator.credentials.get(passkeyGetOptions(pk.opts)).then((c) => press(id, { latch: true, assertion: passkeyAssertion(c) }),
      (err) => say(`${t.label}: ${tx(err && err.name === 'NotAllowedError' ? 'app.passkey.cancelled' : 'app.passkey.failed')}`));
    return;
  }
  press(id, { latch: true });
}
function onLockConfirm(id) {
  closeLockDialog();
  const t = allTiles(S.model).find((x) => x.id === id);
  const s = S.states[id];
  if (!t || !s || s.available === false) return;
  if (isLockToggle(t) && s.on !== true) return; // somebody else unlocked it meanwhile: do not send a second command
  if (!(t.kind === 'scene' && (t.confirm === true || t.passkey === true)) && !isLockToggle(t) && t.passkey !== true) return; // the dialog only exists for these
  if (t.passkey === true) {
    const pk = S.pk;
    S.pk = null; // one challenge, one try
    if (!pk || pk.id !== id || !faceIdOn()) { say(`${t.label}: ${tx(faceIdOn() ? 'app.passkey.failed' : 'app.passkey.unsupported')}`); return; }
    // still inside the click: the prompt starts here, synchronously
    navigator.credentials.get(passkeyGetOptions(pk.opts)).then((c) => press(id, { ...confirmBody(t), assertion: passkeyAssertion(c) }),
      (err) => say(`${t.label}: ${tx(err && err.name === 'NotAllowedError' ? 'app.passkey.cancelled' : 'app.passkey.failed')}`));
    return;
  }
  if (t.kind === 'scene') { press(id, {}); return; }
  press(id, confirmBody(t));
}

function onPress(id) {
  const t = allTiles(S.model).find((x) => x.id === id);
  const s = S.states[id];
  if (!t || !s || s.available === false) return;
  if ((isLockToggle(t) && s.on === true) || (t.kind === 'scene' && (t.confirm === true || t.passkey === true)) || (t.passkey === true && (t.kind === 'fixed' || (t.kind === 'automation' && s.on !== true)))) { openLockDialog(t); return; }
  press(id, t.kind === 'level' ? { value: tapLevel(t, s) } : toggleBody(t, s));
}

// Up/Down/preset buttons of a shutter tile: one press in flight per button
async function onShutter(el) {
  const t = allTiles(S.model).find((x) => x.id === el.dataset.id);
  const s = S.states[el.dataset.id];
  const key = `${el.dataset.id}:${el.dataset.do}${el.dataset.i ?? ''}`;
  if (!t || !s || s.available === false || S.busy.has(key)) return;
  S.busy.add(key);
  el.setAttribute('aria-busy', 'true');
  try { await press(el.dataset.id, shutterBody(t.kind, el.dataset.do, Number(el.dataset.i), el.dataset.do === 'preset' && t.shutter && t.shutter.presets[Number(el.dataset.i)] ? t.shutter.presets[Number(el.dataset.i)].pos : undefined)); } finally { S.busy.delete(key); el.removeAttribute('aria-busy'); }
}

function onStep(id, dir) {
  const s = S.states[id];
  if (!s || s.available === false || typeof s.value !== 'number') return;
  const target = Math.min(s.max, Math.max(s.min, Math.round((s.value + dir * 0.5) * 2) / 2));
  S.states = applyTile(S.states, { ...s, value: target, text: `${fmtNumber(target)} °C` });
  patchTile(id);
  clearTimeout(S.steps[id]);
  S.steps[id] = setTimeout(() => press(id, { value: target }), 600); // debounce: one command after the last tap
}

// climate actions: the server answers with the fresh payload; errors go to the aria-live status
async function climateCall(path, body) {
  try { S.climate = (await api(`climate/${path}`, { method: 'POST', body })).data; } catch (err) { if (err.status !== 401) say(err.status ? err.message : tx('app.hubDown')); loadClimate(); return; }
  if (S.route === 'climate') render();
}
function onClimateStep(id, dir) {
  const z = S.climate && S.climate.zones.find((x) => x.id === id);
  const dry = Boolean(S.climate.dryRun);
  const target = z && stepTarget(z, dir, dry);
  if (target === null || target === undefined || target === baseTarget(z, dry)) return;
  if (dry && typeof z.setNow === 'number') z.setNow = target; else z.target = target;
  render();
  const f = root.querySelector(`[data-act="climatestep"][data-id="${CSS.escape(id)}"][data-dir="${dir}"]`);
  if (f) f.focus();
  clearTimeout(S.cstep[id]);
  S.cstep[id] = setTimeout(() => { delete S.cstep[id]; climateCall(`zones/${encodeURIComponent(id)}/target`, { value: target }); }, 600); // debounce: one command after the last tap
}

async function allOff() {
  const on = lightTilesOn(S.model, S.states);
  if (!on.length) { say(tx('app.hdr.noLights')); return; }
  const ok = (await Promise.all(on.map((t) => press(t.id, t.kind === 'level' ? { value: 0 } : { value: false })))).filter(Boolean).length;
  if (ok === on.length) say(tn('app.hdr.lightsOff', ok));
  else if (ok) say(tx('app.hdr.lightsOffSome', { ok, n: on.length }));
}

async function saveView(focus) {
  render();
  const f = focus && root.querySelector(focus);
  if (f) f.focus();
  try { await api('view', { method: 'PUT', body: { items: S.items } }); say(tx('app.view.saved')); } catch (err) {
    if (err.status !== 401) { say(tx('app.view.saveFailed', { msg: err.message })); loadModel().catch(() => {}); }
  }
}

async function signIn(userId, pin) {
  try {
    const r = await api('login', { method: 'POST', body: { userId, pin } });
    S.user = r.data.user; S.login.error = '';
    await loadModel();
    resetInbox();
    openStream();
    syncPush();
    loadInbox();
  } catch (err) {
    S.login.error = err.status === 429 ? tx('app.tooMany', { s: err.body.retryAfterSec }) : err.status === 401 ? tx('app.login.wrongPin') : err.status ? err.message : tx('app.hubDown');
    S.user = null;
    render();
  }
}

// External port: first sign-in on a device = name + password, afterwards device + PIN. Nothing here keeps the typed password.
async function extSignIn(path, body, key = null) {
  try {
    const r = await api(path, { method: 'POST', body });
    if (key) { S.sk = key; keySave(key); } else keyDrop(); // a password / PIN session is unsigned; drop a stale key
    S.user = r.data.user; S.login.error = '';
    await loadModel();
    resetInbox();
    openStream();
    syncPush();
    loadInbox();
  } catch (err) {
    S.login.error = extLoginText(err.status, err.body);
    if (err.body && (err.body.code === 'device.unknown' || err.body.code === 'device.revoked')) Object.assign(S.login, { device: false, deviceName: '' });
    S.user = null;
    render();
    if (key) prefetchLogin();
  }
}
async function extForget() {
  try { await api('login/forget', { method: 'POST', body: {} }); } catch { /* the form shows either way */ }
  Object.assign(S.login, { device: false, deviceName: '', error: '' });
  render();
}

// ---- account sheet
function renderSheet() {
  if (!S.account || !S.user) { sheet.replaceChildren(); return; }
  sheet.replaceChildren(mount(accountDialog(accountVM(S.user, S.account, installNow(), location.origin, { ...pushEnv(), passkeySupported: faceIdOn(), external: S.external, start: S.start, faceSession: Boolean(S.sk) }))));
  const dlg = document.getElementById('account-dialog');
  dlg.addEventListener('close', () => { S.account = null; sheet.replaceChildren(); }); // the token is gone once the sheet closes
  dlg.showModal();
}
// ---- Web Push (account sheet). The server hides the section when it has no Web Push.
const pushSupported = () => window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const currentSub = async () => (await navigator.serviceWorker.ready).pushManager.getSubscription();
const pushEnv = () => ({
  secure: window.isSecureContext, supported: pushSupported(), ios: detectIos(navigator.userAgent, navigator.maxTouchPoints),
  standalone: window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true,
  permission: 'Notification' in window ? Notification.permission : 'denied',
});
async function loadPush() {
  try {
    S.account.push = (await api('push/status')).data;
    S.account.pushHere = pushSupported() ? Boolean(await currentSub()) : false;
  } catch { /* no Web Push on this server: the section stays hidden */ }
}
async function pushToggle() {
  const a = S.account;
  if (!a || !a.push) return;
  const turnOn = !a.pushHere;
  a.pushBusy = true;
  try {
    if (turnOn) {
      const perm = await Notification.requestPermission(); // first await: iOS wants it inside the tap
      if (perm !== 'granted') throw new Error(tx('app.push.notAllowed'));
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(a.push.publicKey) });
      await api('push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
    } else {
      const sub = await currentSub();
      if (sub) { await api('push/subscribe', { method: 'DELETE', body: { endpoint: sub.endpoint } }); await sub.unsubscribe(); }
    }
    await loadPush();
    Object.assign(a, { error: '', message: tx(turnOn ? 'app.push.on' : 'app.push.off') });
  } catch (err) { Object.assign(a, { message: '', error: err.message || tx('app.push.cantChange') }); }
  a.pushBusy = false;
  if (S.account === a) acctDone('[data-act="pushtoggle"]');
}
async function pushTest() {
  const a = S.account;
  try { const d = (await api('push/test', { method: 'POST', body: {} })).data; Object.assign(a, { error: '', message: tx('app.push.sent', { sent: d.sent, total: d.total }) }); } catch (err) { Object.assign(a, { message: '', error: err.status ? err.message : tx('app.hubDown') }); }
  if (S.account === a) acctDone('[data-act="pushtest"]');
}
async function pushEvent(key, on) {
  const a = S.account;
  try { a.push.events = (await api('push/events', { method: 'PUT', body: { key, on } })).data.events; a.error = ''; } catch (err) { a.error = err.status ? err.message : tx('app.hubDown'); }
  if (S.account === a) acctDone(`[data-act="pushevent"][data-key="${CSS.escape(key)}"]`);
}
// After sign-in: re-register this device's subscription for the new session (rows end with the session). Fire and forget.
async function syncPush() {
  try {
    if (!S.user || S.user.role === 'guest' || !pushSupported() || Notification.permission !== 'granted') return;
    let sub = await currentSub();
    if (!sub) return;
    const st = (await api('push/status')).data;
    const have = sub.options && sub.options.applicationServerKey && new Uint8Array(sub.options.applicationServerKey);
    const want = b64urlToBytes(st.publicKey);
    if (have && (have.length !== want.length || have.some((b, i) => b !== want[i]))) { // the server's key changed (restore): subscribe again
      await sub.unsubscribe();
      sub = await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
    }
    await api('push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
  } catch { /* the account sheet shows the state */ }
}
// Signing out on a shared device must not leave notifications behind.
async function dropPush() {
  try {
    if (!pushSupported()) return;
    const sub = await currentSub();
    if (!sub) return;
    await api('push/subscribe', { method: 'DELETE', body: { endpoint: sub.endpoint } });
    await sub.unsubscribe();
  } catch { /* best effort */ }
}
// ---- chat sheet (header Assistant button). History and cards live on the server; S.chat only mirrors what is shown.
let chatTimer = 0;
const closeChat = () => { clearTimeout(chatTimer); S.chat = null; const d = document.getElementById('chat-dialog'); if (d) d.close(); sheet.replaceChildren(); };
const chatNote = (text) => S.chat.items.push({ type: 'note', text });
function renderChat(focusInput = false) {
  if (!S.chat) return;
  const vm = chatVM(S.chat);
  const log = document.getElementById('chat-log');
  if (!log) {
    sheet.replaceChildren(mount(chatDialog(vm)));
    const dlg = document.getElementById('chat-dialog');
    dlg.addEventListener('close', () => { clearTimeout(chatTimer); S.chat = null; sheet.replaceChildren(); });
    dlg.showModal();
  } else { // only the log, chips and send state change, so the live region and the typed text persist
    log.replaceChildren(...chatLogItems(vm).map((d) => mount(d)));
    document.getElementById('chat-suggest').replaceChildren(...vm.suggestions.map((t) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'chip'; b.dataset.act = 'chatsuggest'; b.dataset.text = t; b.textContent = t; return b; }));
    document.getElementById('chat-send').disabled = !vm.canSend;
  }
  const l = document.getElementById('chat-log');
  l.scrollTop = l.scrollHeight;
  if (focusInput) document.getElementById('chat-text').focus();
  clearTimeout(chatTimer); // the card expires visually after validUntil
  if (Number.isFinite(vm.nextExpiry)) chatTimer = setTimeout(() => renderChat(), Math.max(0, vm.nextExpiry - Date.now()) + 50);
}
function chatFail(err) { // a 404 means chat was switched off: drop the button
  if (err.status === 404) { closeChat(); loadModel().catch(() => {}); return true; }
  return err.status === 401;
}
async function openChat() {
  closeAccount();
  let d;
  try { d = (await api('chat')).data; } catch (err) { if (!chatFail(err)) say(chatErrorText(err.status, err.message)); return; }
  S.chat = { items: d.turns.map((t) => ({ type: t.role === 'user' ? 'me' : 'bot', text: t.text })), pending: false, text: '', max: d.max || CHAT_MAX, suggestions: d.suggestions || [] };
  renderChat(true);
}
async function sendChat(text) {
  const c = S.chat;
  text = (text || '').trim();
  if (!c || c.pending || !text || text.length > CHAT_MAX) return;
  for (const i of c.items) if (i.type === 'card' && i.state === 'pending') i.state = 'superseded';
  c.items.push({ type: 'me', text });
  c.pending = true; c.text = '';
  const inp = document.getElementById('chat-text'); if (inp) inp.value = '';
  renderChat(true);
  try {
    const r = (await api('chat/messages', { method: 'POST', body: { text } })).data;
    c.items.push({ type: 'bot', text: r.reply });
    if (r.choices && r.choices.length) c.items.push({ type: 'choices', labels: r.choices });
    for (const why of r.refused || []) c.items.push({ type: 'note', text: tx('app.chat.notPossible', { why }) });
    if (r.card) c.items.push({ type: 'card', id: r.card.id, lines: r.card.lines, validUntil: r.card.validUntil, state: 'pending' });
  } catch (err) { if (chatFail(err)) return; c.items.push({ type: 'note', text: chatErrorText(err.status, err.message) }); }
  c.pending = false;
  if (S.chat === c) renderChat(true);
}
const chatCard = (id) => S.chat && S.chat.items.find((i) => i.type === 'card' && i.id === id);
async function confirmCard(id) {
  const c = S.chat, card = chatCard(id);
  if (!card || card.state !== 'pending' || card.validUntil <= Date.now()) { renderChat(); return; }
  card.state = 'confirming';
  renderChat();
  try {
    card.results = (await api('chat/confirm', { method: 'POST', body: { id } })).data.results;
    card.state = 'done';
  } catch (err) {
    if (chatFail(err)) return;
    card.state = err.status === 410 ? 'expired' : err.status === 409 ? 'confirming' : 'pending';
    if (card.state === 'expired') card.validUntil = 0;
    c.items.push({ type: 'note', text: chatErrorText(err.status, err.message) });
  }
  if (S.chat === c) renderChat(true);
}
async function cancelCard(id) {
  const c = S.chat, card = chatCard(id);
  if (!card || card.state !== 'pending') return;
  card.state = 'cancelled';
  try { await api('chat/cancel', { method: 'POST', body: { id } }); } catch (err) { if (chatFail(err)) return; }
  if (S.chat === c) renderChat(true);
}
async function clearChat() {
  const c = S.chat;
  try { await api('chat/clear', { method: 'POST', body: {} }); } catch (err) { if (chatFail(err)) return; c.items.push({ type: 'note', text: chatErrorText(err.status, err.message) }); renderChat(true); return; }
  c.items = []; c.pending = false;
  renderChat(true);
}
function closeAccount() { S.account = null; sheet.replaceChildren(); }
async function openAccount() {
  S.account = { tokens: [], max: 10, newToken: null, error: '', message: '' };
  if (!S.external) { try { const d = (await api('tokens')).data; S.account.tokens = d.tokens; S.account.max = d.max; } catch (err) { S.account.error = err.message; } } // API tokens, PIN change, shortcuts and Face ID management exist at home only
  if (S.user.role !== 'guest') { if (!S.external) { try { S.account.shortcuts = (await api('shortcuts')).data; } catch { /* the section just stays hidden */ } } await loadPush(); if (!S.external) await loadPasskeys(); else await loadEnrol(); }
  if (S.external) { try { const d = (await api('tokens')).data; Object.assign(S.account, { tokens: d.tokens, max: d.max, extTokens: true }); } catch (err) { if (err.status !== 404) S.account.error = err.message; } } // 404 = the admin switch "Shortcuts from outside" is off
  if (S.external && S.account.extTokens && S.user.role !== 'guest') { try { S.account.shortcuts = (await api('shortcuts')).data; } catch { /* the section just stays hidden */ } if (S.sk) prefetchTokenOptions(S.account); }
  renderSheet();
}
// ---- Face ID (account sheet). The section is hidden unless the server says it can work here (HTTPS + host name).
async function loadPasskeys() {
  try { S.account.passkeys = (await api('passkeys')).data; } catch { return; }
  prefetchPasskeyOptions(S.account);
}
// registration options are fetched ahead, so the submit click can call credentials.create synchronously.
// base: 'passkeys' at home, 'enrol' on the external port (the same body plus the set-up code)
const pkBase = () => (S.external ? 'enrol' : 'passkeys');
const pkOn = (a) => { const x = S.external ? a.enrol : a.passkeys; return Boolean(x && x.available && !x.off && faceIdOn()); };
async function loadEnrol() {
  try { S.account.enrol = (await api('enrol')).data; } catch (err) { if (err && err.status === 404) S.account.enrol = { off: true }; return; }
  prefetchPasskeyOptions(S.account);
}
function prefetchPasskeyOptions(a) {
  a.pkOptions = null;
  if (!pkOn(a)) return;
  a.pkAt = Date.now();
  api(`${pkBase()}/options`, { method: 'POST', body: {} }).then((r) => { if (S.account === a) a.pkOptions = r.data; }, () => {});
}
// token step-up on a Face ID session: fetched ahead so the submit click can call credentials.get synchronously (challenge lives 120 s)
function prefetchTokenOptions(a) {
  a.tokOptions = null;
  if (!faceIdOn()) return;
  a.tokAt = Date.now();
  api('tokens/challenge', { method: 'POST', body: {} }).then((r) => { if (S.account === a) a.tokOptions = r.data; }, () => {});
}
function pkError(err) {
  if (err && err.name === 'NotAllowedError') return tx('app.passkey.cancelled');
  if (!err || !err.status) return tx('app.passkey.failed');
  return pkServerError(err) + ' ' + tx('app.passkey.orphan');
}
function pkServerError(err) {
  if (err.status === 429) return tx('app.tooMany', { s: err.body && err.body.retryAfterSec });
  const code = err.body && err.body.code;
  if (code === 'enrol.noCode') return tx('app.enrol.noCode');
  if (code === 'enrol.failed') return tx('app.enrol.failed', { left: err.body.left || 0 });
  return err.message;
}
function addPasskey(label, pin, code) {
  const a = S.account;
  const o = a.pkOptions;
  a.pkOptions = null; // one challenge, one try
  const focus = S.external ? '#enr-label' : '#pk-label';
  if (!o || !faceIdOn()) { prefetchPasskeyOptions(a); Object.assign(a, { message: '', error: tx('app.passkey.failed') }); acctDone(focus); return; }
  navigator.credentials.create(passkeyCreateOptions(o)).then(async (c) => {
    await api(pkBase(), { method: 'POST', body: { label, ...(S.external ? { code } : {}), pin, credential: passkeyCredential(c) } });
    if (S.external) a.enrol = (await api('enrol')).data; else a.passkeys = (await api('passkeys')).data;
    Object.assign(a, { error: '', message: tx('app.passkey.added') });
  }).catch((err) => {
    if (!S.account) return;
    Object.assign(a, { message: '', error: pkError(err) });
  }).then(() => { prefetchPasskeyOptions(a); if (S.account === a) acctDone(focus); });
}
async function removePasskey(id) {
  const a = S.account;
  try {
    await api(`passkeys/${encodeURIComponent(id)}`, { method: 'DELETE', body: {} });
    a.passkeys = (await api('passkeys')).data;
    Object.assign(a, { error: '', message: tx('app.passkey.removed') });
  } catch (err) { if (S.account) a.error = err.status ? err.message : tx('app.hubDown'); }
  if (S.account === a) acctDone('#pk-label');
}
// Language select: PUT, then re-apply without a reload (every screen is built from descriptors).
async function setLang(value) {
  const a = S.account;
  try {
    const d = (await api('lang', { method: 'PUT', body: { lang: value || null } })).data;
    S.user = { ...S.user, lang: value || null };
    await applyLang(d.lang);
    openStream(); // the stream carries server-localised text
    Object.assign(a, { error: '', message: tx('app.lang.saved') });
    if (S.model) render();
  } catch (err) { if (err.status === 401) return; Object.assign(a, { message: '', error: err.status ? err.message : tx('app.hubDown') }); }
  if (S.account === a) acctDone('#lang-select');
}
// Start screen select: stored on the hub per person; does not change the current route.
async function setStart(value) {
  const a = S.account;
  try {
    S.start = (await api('view/start', { method: 'PUT', body: { start: value } })).data.start;
    Object.assign(a, { error: '', message: tx('app.start.saved') });
  } catch (err) { if (err.status === 401) return; Object.assign(a, { message: '', error: err.status ? err.message : tx('app.hubDown') }); }
  if (S.account === a) acctDone('#start-select');
}
// ---- help sheet: entries for the app from help-index.mjs (cached by the service worker, so it works offline)
async function openHelp() {
  if (S.chat) closeChat();
  S.account = null;
  if (!S.helpIndex) { try { S.helpIndex = (await import('./help-index.mjs')).default; } catch { say(tx('app.hubDown')); return; } }
  S.help = { q: '' };
  sheet.replaceChildren(mount(helpDialog(helpVM(S.helpIndex, '', null, location.origin))));
  const dlg = document.getElementById('help-dialog');
  dlg.addEventListener('close', () => { S.help = null; sheet.replaceChildren(); });
  dlg.showModal();
}
const closeHelp = () => { const d = document.getElementById('help-dialog'); if (d) d.close(); S.help = null; sheet.replaceChildren(); };
const acctDone = (focus) => { renderSheet(); const f = focus && document.querySelector(focus); if (f) f.focus(); };
async function changePin(oldPin, newPin) {
  try {
    await api('pin', { method: 'PUT', body: { oldPin, newPin } });
    Object.assign(S.account, { error: '', message: tx('app.acct.pinChanged') });
  } catch (err) {
    if (!S.account) return;
    Object.assign(S.account, { message: '', error: err.status === 429 ? tx('app.tooMany', { s: err.body.retryAfterSec }) : err.status ? err.message : tx('app.hubDown') });
  }
  acctDone('#old-pin');
}
async function createToken(label, choice, extra = {}) {
  try {
    const d = (await api('tokens', { method: 'POST', body: { label, scopes: scopesFor(choice), ...extra } })).data;
    S.account.tokens = [...S.account.tokens, d];
    Object.assign(S.account, { newToken: d.token, error: '', message: '' });
    acctDone('#new-token');
  } catch (err) { if (S.account) { S.account.error = err.status ? err.message : tx('app.hubDown'); acctDone('#tok-label'); } }
}
async function revokeToken(id) {
  try {
    await api(`tokens/${encodeURIComponent(id)}`, { method: 'DELETE', body: {} });
    S.account.tokens = S.account.tokens.filter((t) => t.id !== id);
    Object.assign(S.account, { error: '', message: tx('app.acct.revoked') });
  } catch (err) { if (S.account) S.account.error = err.message; }
  acctDone('#tok-label');
}
async function copyToken() {
  const i = document.getElementById('new-token');
  i.select();
  try { await navigator.clipboard.writeText(i.value); say(tx('app.acct.copied')); } catch { say(tx('app.acct.copyByHand')); }
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); S.promptEvent = e; if (!S.user) render(); else if (S.account) renderSheet(); });
window.addEventListener('appinstalled', () => { S.promptEvent = null; });
async function installApp() {
  const e = S.promptEvent;
  if (!e) return;
  S.promptEvent = null;
  e.prompt();
  await e.userChoice.catch(() => {});
  if (S.account) renderSheet(); else if (!S.user) render();
}

// ---- events (delegated, so patched tiles need no rewiring)
const onClick = (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'INPUT') return;
  const { act, id } = el.dataset;
  if (el.getAttribute('aria-disabled') === 'true') return;
  const pop = el.closest('[popover]');
  if (pop && pop.hidePopover) pop.hidePopover(); // a tap on a menu entry closes the header menu
  if (act === 'press') onPress(id);
  else if (act === 'shutter') onShutter(el);
  else if (act === 'step') onStep(id, Number(el.dataset.dir));
  else if (act === 'climatemode') climateCall('mode', { mode: el.dataset.mode });
  else if (act === 'climatestep') onClimateStep(id, Number(el.dataset.dir));
  else if (act === 'climateresume') climateCall(`zones/${encodeURIComponent(id)}/resume`, {});
  else if (act === 'theme') { S.theme = nextTheme(S.theme); applyTheme(); try { localStorage.setItem('ac-theme', S.theme); } catch { /* storage blocked */ } render(); }
  else if (act === 'alert') { if (S.route === 'home') focusTile(id); else { const i = S.model ? pageOfTile(S.model, id) : -1; if (i >= 0) { S.idx = i; S.focusAfter = id; location.hash = '#/home'; } } }
  else if (act === 'energyreport') { if (REPORT_METRICS.includes(el.dataset.key)) { S.report.metric = el.dataset.key; location.hash = '#/energyreport'; } }
  else if (act === 'costall') { S.cost.all = !S.cost.all; render(); }
  else if (act === 'costrange') { if (COST_RANGES.includes(el.dataset.key)) { S.cost.range = el.dataset.key; S.cost.data = undefined; render(); loadCosts(); } }
  else if (act === 'costdetail') { if (/^[\w-]{12}$/.test(el.dataset.handle || '')) { S.cost.handle = el.dataset.handle; S.cost.detail = undefined; location.hash = '#/energycost'; } }
  else if (act === 'costdetailrange') { if (COST_DETAIL_RANGES.includes(el.dataset.key)) { S.cost.detailRange = el.dataset.key; S.cost.detail = undefined; render(); loadCostDetail(); } }
  else if (act === 'reportmetric') { if (REPORT_METRICS.includes(el.dataset.key)) { S.report.metric = el.dataset.key; render(); } }
  else if (act === 'reportdays') { const n = Number(el.dataset.days); if (n === 7 || n === 30) { S.report.days = n; S.report.data = undefined; render(); loadReport(); } }
  else if (act === 'alloff') allOff();
  else if (act === 'openinbox') location.hash = '#/inbox';
  else if (act === 'inboxopen') { if (INBOX_LINKS.includes(el.dataset.link)) location.hash = `#/${el.dataset.link}`; }
  else if (act === 'inboxdelete') inboxDelete(id);
  else if (act === 'inboxdismiss') { inboxDelete(id); if (INBOX_LINKS.includes(el.dataset.link)) location.hash = `#/${el.dataset.link}`; }
  else if (act === 'alertseen') alertSeen(id);
  else if (act === 'inboxclear') { if (confirm(tx('app.inbox.confirmAll'))) inboxDelete(); }
  else if (act === 'logout') dropPush().then(() => api('logout', { method: 'POST', body: {} })).catch(() => {}).then(() => keyDrop()).then(() => { S.edit = false; return showLogin(); });
  else if (act === 'room') { S.idx = Number(el.dataset.i); const p = document.getElementById('pager'); if (p) p.scrollTo({ left: p.children[S.idx].offsetLeft }); markRoom(); }
  else if (act === 'reload') reloadApp();
  else if (act === 'edit') { S.edit = !S.edit; S.q = ''; render(); }
  else if (act === 'openadd') { S.adding = true; S.addQ = ''; render(); }
  else if (act === 'closeadd') { S.adding = false; S.addQ = ''; render(); }
  else if (act === 'clearq') { const k = el.dataset.for === 'add' ? 'addQ' : 'q'; S[k] = ''; render(); focusEnd(k === 'q' ? 'view-q' : 'add-q'); }
  else if (act === 'add') { S.items = [...S.items, { tileId: id }]; S.adding = false; S.addQ = ''; saveView('[data-act="openadd"]'); }
  else if (act === 'remove') { S.items = removeItem(S.items, id); saveView('[data-act="openadd"]'); }
  else if (act === 'up' || act === 'down') { const i = S.items.findIndex((x) => x.tileId === id); S.items = moveItem(S.items, i, act === 'up' ? -1 : 1); saveView(`[data-act="${act}"][data-id="${CSS.escape(id)}"]`); }
  else if (act === 'pick') { S.login.selected = S.login.users.find((u) => u.id === id); S.login.error = ''; render(); document.getElementById('pin').focus(); }
  else if (act === 'unpick') { S.login.selected = null; S.login.error = ''; render(); }
  else if (act === 'forget') extForget();
  else if (act === 'extpasskey') onExtPasskey();
  else if (act === 'guest') signIn(S.login.users.find((u) => u.role === 'guest').id, '');
  else if (act === 'openaccount') openAccount();
  else if (act === 'closeaccount') closeAccount();
  else if (act === 'lockconfirm') onLockConfirm(id);
  else if (act === 'latch') onLatch(id);
  else if (act === 'latchconfirm') onLatchConfirm(id);
  else if (act === 'lockcancel') closeLockDialog();
  else if (act === 'schedopen') openSchedDialog(id);
  else if (act === 'schedclose') closeSchedDialog();
  else if (act === 'schedreset') schedCall(id, 'DELETE');
  else if (act === 'openhelp') openHelp();
  else if (act === 'closehelp') closeHelp();
  else if (act === 'openchat') openChat();
  else if (act === 'closechat') closeChat();
  else if (act === 'chatclear') clearChat();
  else if (act === 'chatsuggest') sendChat(el.dataset.text);
  else if (act === 'chatconfirm') confirmCard(id);
  else if (act === 'chatcancel') cancelCard(id);
  else if (act === 'copytoken') copyToken();
  else if (act === 'pushtoggle') pushToggle();
  else if (act === 'pushtest') pushTest();
  else if (act === 'pushevent') pushEvent(el.dataset.key, el.getAttribute('aria-pressed') !== 'true');
  else if (act === 'revoketoken') revokeToken(id);
  else if (act === 'pkremove') removePasskey(id);
  else if (act === 'install') installApp();
  else if (act === 'key') { const i = document.getElementById('pin'); i.value += el.dataset.k; i.focus(); }
  else if (act === 'back') { const i = document.getElementById('pin'); i.value = i.value.slice(0, -1); i.focus(); }
};
root.addEventListener('click', onClick);
sheet.addEventListener('click', onClick);
root.addEventListener('change', (e) => {
  const el = e.target;
  if (el.dataset.act === 'glass') { S.glass = el.checked ? 'on' : 'off'; try { localStorage.setItem('ac-glass', S.glass); } catch { /* storage blocked */ } applyTheme(); return; }
  if (el.dataset.act !== 'level') return;
  const t = allTiles(S.model).find((x) => x.id === el.dataset.id);
  if (t) press(t.id, { value: levelValue(t, Number(el.value)) });
});
// only the list is redrawn, so the search box keeps focus and the keyboard
const listVM = () => viewVM(S.model, S.states, S.items, S.edit, cols(), S.q, S.addQ);
const onSearch = (e) => {
  if (e.target.id === 'view-q') { S.q = e.target.value; document.getElementById('view-list').replaceChildren(mount(viewList(listVM()))); }
  else if (e.target.id === 'add-q') { S.addQ = e.target.value; document.getElementById('add-list').replaceChildren(mount(addList(listVM()))); }
};
root.addEventListener('input', onSearch);
root.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.target.id === 'view-q' || e.target.id === 'add-q')) e.target.blur(); });
root.addEventListener('input', (e) => { if (e.target.dataset.act === 'level') e.target.style.setProperty('--pct', `${e.target.value}%`); });
async function sendAiRequest() {
  if (!aiRequestVM(S.aiText, S.aiState).canSend) return;
  S.aiState = 'sending';
  render();
  try {
    await api('ai/requests', { method: 'POST', body: { text: S.aiText } });
    S.aiState = 'sent';
    S.aiText = '';
  } catch (err) { S.aiState = err instanceof ApiError && err.status === 429 ? 'limit' : 'error'; }
  render();
}
root.addEventListener('input', (e) => { if (e.target.dataset.act === 'aitext') { S.aiText = e.target.value; if (S.aiState !== 'idle') S.aiState = 'idle'; } });
root.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.dataset.form === 'ai') sendAiRequest();
  else if (e.target.dataset.form === 'extpw') extSignIn('login/password', { name: document.getElementById('ext-name').value, password: document.getElementById('ext-pw').value, label: tx('app.login.ext.deviceLabel') });
  else if (e.target.dataset.form === 'extpin') extSignIn('login/pin', { pin: document.getElementById('pin').value });
  else signIn(e.target.dataset.id, document.getElementById('pin').value);
});
sheet.addEventListener('submit', (e) => {
  e.preventDefault();
  if (e.target.dataset.form === 'sched') saveSched(e.target.dataset.id);
  else if (e.target.dataset.form === 'chat') sendChat(document.getElementById('chat-text').value);
  else if (e.target.dataset.form === 'enrol') addPasskey(document.getElementById('enr-label').value, document.getElementById('enr-pin').value, document.getElementById('enr-code').value);
  else if (e.target.dataset.form === 'passkey') addPasskey(document.getElementById('pk-label').value, document.getElementById('pk-pin').value); // synchronous up to credentials.create
  else if (e.target.dataset.form === 'pin') changePin(document.getElementById('old-pin').value, document.getElementById('new-pin').value);
  else if (S.external && S.sk) { // Face ID session: a fresh assertion for this token (credentials.get called synchronously)
    const a = S.account;
    const o = a.tokOptions;
    a.tokOptions = null; // one challenge, one try
    const label = document.getElementById('tok-label').value;
    if (!o || !faceIdOn()) { prefetchTokenOptions(a); Object.assign(a, { message: '', error: tx('app.passkey.failed') }); acctDone('#tok-label'); return; }
    navigator.credentials.get(passkeyGetOptions(o)).then((c) => createToken(label, 'trigger', { assertion: passkeyAssertion(c) }),
      (err) => { if (S.account === a) { Object.assign(a, { message: '', error: pkError(err) }); acctDone('#tok-label'); } }).then(() => { if (S.account === a) prefetchTokenOptions(a); });
  } else createToken(document.getElementById('tok-label').value, document.getElementById('tok-scope').value, S.external ? { pin: document.getElementById('tok-pin').value } : {});
});
sheet.addEventListener('focusin', () => { const a = S.account; if (a && S.external && a.pkAt && Date.now() - a.pkAt > 90000) prefetchPasskeyOptions(a); if (a && a.tokAt && Date.now() - a.tokAt > 90000) prefetchTokenOptions(a); }); // the challenge lives 120 s: a form left open gets a fresh one
sheet.addEventListener('change', (e) => { if (e.target.dataset.act === 'lang' && S.account) setLang(e.target.value); else if (e.target.dataset.act === 'start' && S.account) setStart(e.target.value); else if (e.target.dataset.act === 'schedmode') schedModeChanged(); });
sheet.addEventListener('input', (e) => { // the Send button follows the text
  if (e.target.id === 'help-q' && S.help && S.helpIndex) { // only the list is redrawn, so the search box keeps focus
    S.help.q = e.target.value;
    document.getElementById('help-body').replaceChildren(mount(helpList(helpVM(S.helpIndex, S.help.q, null, location.origin))));
    return;
  }
  if (e.target.id !== 'chat-text' || !S.chat) return;
  S.chat.text = e.target.value;
  document.getElementById('chat-send').disabled = !chatVM(S.chat).canSend;
});
wide.addEventListener('change', () => { if (S.model) render(); }); // the grid has 2 or 3 columns
// the pager is plain CSS scroll-snap; this only keeps the room chips in sync with what is on screen
root.addEventListener('scroll', (e) => {
  if (e.target.id !== 'pager') return;
  const p = e.target;
  const i = [...p.children].reduce((best, c, k) => (Math.abs(c.offsetLeft - p.scrollLeft) < Math.abs(p.children[best].offsetLeft - p.scrollLeft) ? k : best), 0);
  if (i !== S.idx) { S.idx = i; markRoom(); }
}, true);
function markRoom() {
  root.querySelectorAll('.page').forEach((p, k) => { p.dataset.active = String(k === S.idx); }); // >= 900 px shows only this one
  for (const b of root.querySelectorAll('[data-room]')) {
    const on = Number(b.dataset.room) === S.idx;
    if (b.hasAttribute('aria-pressed')) b.setAttribute('aria-pressed', String(on));
    else if (on) b.setAttribute('aria-current', 'true');
    else b.removeAttribute('aria-current');
  }
}

const route = () => { const prev = S.route; const nextRoute = (location.hash.match(/^#\/(\w+)/) || [])[1] || 'home'; if (inboxLeave(prev, nextRoute, S.inbox)) markInboxRead(); /* ponytail: also marks messages that arrived in the same second, like the open path does today */ if (prev === 'inbox') S.inboxFresh = new Set(); S.route = nextRoute; S.edit = false; if (S.route !== prev) S.q = ''; if (S.model) { if (S.route !== prev) window.scrollTo({ top: 0, behavior: 'instant' }); render(S.route !== prev); } if (S.route === 'energy') { loadEnergy(); loadHomeDay(); loadCosts(); } if (S.route === 'energycost') loadCostDetail(); if (S.route === 'energyreport') loadReport(); if (S.route === 'climate') loadClimate(); if (S.route === 'scenes' && S.model) loadSchedules(); if (S.route === 'inbox' && S.model) loadInbox(); };
window.addEventListener('hashchange', route);
route();

if ('serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
// a tapped notification asks the open window to go to its route
navigator.serviceWorker?.addEventListener('message', (e) => { if (e.data && e.data.type === 'route' && /^#\/\w+$/.test(e.data.hash)) location.hash = e.data.hash; });
boot();
