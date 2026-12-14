'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const { shell, esc, helpButton, needsSetup, fold, field } = require('./adminShell');
const { helpPage } = require('./helpPage');
const { attention, setupSteps, helpContext, STEP_IDS, todayLines, nextSteps } = require('./adminHealth');
const { getSetting, setSetting } = require('../core/db');
const { ArbiterError, CONTROLLABLE, canStop } = require('../core/arbiter');
const path = require('path');
const EXPECTABLE = new Set(['hm', 'shelly', 'hue']); // same as core/alerts.js (a require would be circular)
const { rulesPage } = require('./rulesPage');
const { setupPage, passwordPage } = require('./setupPage');
const { loadApp, serveApp } = require('./appStatic');
const crypto = require('crypto');
const { pngIcon, LOGO_SVG } = require('./appIcon');
const { formatValue } = require('../core/format');
const { typeKey, typeText } = require('../core/deviceType');
const i18n = require('../core/i18n');

const MAX_BODY = 65536;

// DNS rebinding: a browser page on evil.example that re-resolves to this box still sends Host: evil.example.
// Allowed: IP literals, localhost, *.local, names in the env var (default ADMIN_ALLOWED_HOSTS, comma separated) and `more`.
const hostAllowed = (host, envName = 'ADMIN_ALLOWED_HOSTS', more = []) => {
  if (!host) return true; // HTTP/1.0 clients; a browser always sends one
  if (host.startsWith('[')) return /^\[[0-9a-f:.]+\](:\d+)?$/i.test(host);
  const name = host.replace(/:\d+$/, '').toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name) || name === 'localhost' || name.endsWith('.local')) return true;
  return [...String(process.env[envName] || '').split(','), ...more].some((h) => h.trim().toLowerCase() === name);
};

// Proxy/tunnel headers: nothing on the LAN or over the router VPN sets them. Admin refuses such requests, guests (no PIN) cannot use them.
const PROXY_HEADERS = ['cf-connecting-ip', 'cf-ray', 'x-forwarded-for', 'forwarded'];
const viaProxy = (req) => PROXY_HEADERS.some((h) => req.headers[h] !== undefined);

// Is this peer the machine itself (loopback or one of its own interface addresses)? While the Cloudflare tunnel is on, cloudflared
// (a local process) is the only thing that connects from here, so ports 8820/8821 turn such peers away: the tunnel can never
// carry a request to them even through a misconfigured ingress. Interface list cached 60 s.
let ownCache = { at: 0, set: new Set() };
function selfPeer(addr, now = Date.now()) {
  const a = String(addr || '').replace(/^::ffff:/i, '').split('%')[0].toLowerCase();
  if (a === '::1' || /^127\./.test(a)) return true;
  if (now - ownCache.at > 60000) {
    const set = new Set();
    try { for (const list of Object.values(os.networkInterfaces())) for (const i of list || []) set.add(String(i.address).split('%')[0].toLowerCase()); } catch { /* none known: loopback only */ }
    ownCache = { at: now, set };
  }
  return ownCache.set.has(a);
}


// API/SSE text stays English (scripts and tests read it); /devices shows the household language (rendered HTML and the SSE `label`)
const withText = (e) => ({ ...e, text: formatValue(e, e.state) });

// Type words for people ("Rollladen"); an unknown capability shows as it is.
const capLabel = (lang, c) => { const k = `cap.${c}`; const r = i18n.t(lang, k); return r === k ? c : r; };
// JSON for an inline script: '<' escaped so no catalogue text can close the tag.
const jsJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

function control(e, state, lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const v = state && state.available !== false ? state.value : null;
  const nm = e.alias || e.name;
  const label = esc(T('devices.aria.level', { name: nm }));
  const pct = Math.round(Number(v) * 100) || 0;
  const range = `<input type="range" min="0" max="100" value="${pct}" aria-label="${label}" data-act="range">`;
  switch (e.capability) {
    case 'switch': return `<button type="button" role="switch" aria-pressed="${v === true}" aria-label="${esc(nm)}" data-act="toggle">${esc(v ? T('devices.on') : T('devices.off'))}</button>`;
    case 'dimmer':
    case 'colour': return range;
    case 'shutter': return `<button type="button" data-act="open" aria-label="${esc(T('devices.aria.open', { name: nm }))}">${esc(T('devices.open'))}</button> ${canStop(e) ? `<button type="button" data-act="stop" aria-label="${esc(T('devices.aria.stop', { name: nm }))}">${esc(T('devices.stop'))}</button> ` : ''}<button type="button" data-act="close" aria-label="${esc(T('devices.aria.close', { name: nm }))}">${esc(T('devices.close'))}</button> ${range}`;
    case 'lock': return `<button type="button" data-act="lock" aria-label="${esc(T('devices.aria.lock', { name: nm }))}">${esc(T('devices.lock'))}</button> <button type="button" data-act="unlock" aria-label="${esc(T('devices.aria.unlock', { name: nm }))}">${esc(T('devices.unlock'))}</button>`;
    case 'setpoint': return `<input type="number" step="0.5" min="${esc(state && state.attrs && state.attrs.minTemperature != null ? state.attrs.minTemperature : 5)}" max="${esc(state && state.attrs && state.attrs.maxTemperature != null ? state.attrs.maxTemperature : 30)}" value="${esc(v == null ? '' : v)}" aria-label="${esc(T('devices.aria.setpoint', { name: nm }))}" data-act="setpoint">`;
    default: return '';
  }
}

// Home: what needs the owner, plus three numbers. The technician table lives on /devices.
function page(registry, status, h, lang = i18n.household(), today = [], expected = new Set()) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const all = registry.list();
  const rooms = new Set(all.map((e) => e.room));
  const unavailable = all.filter((e) => (registry.getState(e.id) || {}).available === false && !expected.has(`${e.connector}|${e.deviceId}`)).length; // devices marked expected offline do not count
  const items = h.items || [];
  const next = nextSteps(h.steps || [], new Set(items.map((i) => i.step).filter(Boolean)));
  const kpi = (label, value, sub, href) => `<${href ? `a href="${esc(href)}"` : 'div'} class="kpi"><div class="kpi-label">${esc(label)}</div><div class="kpi-value">${esc(value)}</div><div class="kpi-sub">${esc(sub)}</div></${href ? 'a' : 'div'}>`;
  return shell({ title: T('dash.title'), lede: T('dash.lede'), lang, active: '/', body: `
<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="attention"${items.some((i) => i.level === 'err') ? ' role="alert"' : ''}><h2>${esc(T('dash.attention'))}</h2>${hb('page.home.overview')}
${items.length ? `<ul>${items.map((i) => `<li><span class="badge ${esc(i.level)}">${esc(T(`dash.badge.${i.level}`))}</span> <a href="${esc(i.href)}">${esc(i.text)}</a></li>`).join('')}</ul>` : `<p class="empty">${esc(T('dash.nothing'))}</p>`}</section>
<section class="card" id="alerts"><h2>${esc(T('alerts.title'))}</h2>${hb('alerts.centre')}
<ul id="alerts-list" class="ac-alerts"></ul><p id="alerts-empty" class="empty">${esc(T('alerts.empty'))}</p>
${fold('alerts.win.title', `<div class="fgrid">${field(T('alerts.win.min'), '<input type="number" id="alerts-win-min" min="1" max="1440" step="1">')}${field(T('alerts.win.quietFrom'), '<input type="time" id="alerts-win-from">')}${field(T('alerts.win.quietTo'), '<input type="time" id="alerts-win-to">')}</div><p class="hint">${esc(T('alerts.win.hint'))}</p><div class="actions"><button type="button" id="alerts-win-save">${esc(T('common.save'))}</button></div><h3>${esc(T('alerts.win.ignored'))}</h3><ul id="alerts-win-ignored"></ul>`, lang)}</section>
<script type="module" src="/static/alerts.mjs"></script>
${next.length ? `<section class="card" id="next-steps"><h2>${esc(T('next.heading'))}</h2>${hb('page.system.setup')}
<ul class="ac-steps">${next.map((s) => `<li>${needsSetup({ ok: false, what: s.label, href: `/setup#${s.id}`, lang })}</li>`).join('')}</ul></section>` : ''}
<section class="card" id="today"><h2>${esc(T('today.heading'))}</h2>${hb('home.today')}
${(today || []).length ? `<ul>${today.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : `<p class="empty">${esc(T('today.none'))}</p>`}</section>
<div class="kpis">
${kpi(T('dash.kpi.devices'), all.length, status.hm && status.hm.connected ? T('dash.hcuOn') : T('dash.hcuOff'), '/devices')}
${kpi(T('dash.kpi.rooms'), rooms.size, '')}
${kpi(T('dash.kpi.unavailable'), unavailable, unavailable ? T('dash.seeUnavailable') : T('dash.allReachable'), unavailable ? '/devices?unavailable=1' : '')}
</div>
<p><a href="/devices">${esc(T('dash.seeDevices'))}</a></p>` });
}

// All devices: the device table with controls, manual holds and the command log (script moved from the old dashboard).
function devicesPage(registry, status, overrides = 0, lang = i18n.household(), opts = {}) {
  const holds = opts.holds || new Set();
  const expected = opts.expected || new Set();
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const all = registry.list();
  const rooms = new Map();
  for (const e of all) {
    if (!rooms.has(e.room)) rooms.set(e.room, []);
    rooms.get(e.room).push(e);
  }
  const avail = (e) => (registry.getState(e.id) || {}).available !== false;
  const caps = [...new Set(all.map((e) => e.capability))].sort();
  const seen = new Set();
  const nameCell = (e) => {
    const sub = [e.alias && e.alias !== e.name ? T('alias.original', { name: e.name }) : '', typeText(T, e.model)].filter(Boolean).join(' · ');
    let exp = '';
    const dk = `${e.connector}|${e.deviceId}`;
    if (EXPECTABLE.has(e.connector) && !seen.has(dk)) { // one button per device, on its first row
      seen.add(dk);
      const nm = e.alias || e.name;
      if (expected.has(dk)) exp = `<span class="hint dev-expected">${esc(T('devices.expected'))}</span><button type="button" class="dev-alias" data-act="unexpect" aria-label="${esc(T('devices.expectAria', { name: nm }))}">${esc(T('devices.expectUndo'))}</button>`;
      else if (!avail(e)) exp = `<button type="button" class="dev-alias" data-act="expect" aria-label="${esc(T('devices.expectAria', { name: nm }))}">${esc(T('devices.expect'))}</button>`;
    }
    return `<span class="dev-name">${esc(e.alias || e.name)}</span><span class="hint dev-sub">${esc(sub)}</span><button type="button" class="dev-alias" data-act="alias" data-alias="${esc(e.alias || '')}" data-name="${esc(e.name)}" aria-label="${esc(T('alias.editOf', { name: e.alias || e.name }))}">${esc(T('alias.edit'))}</button>${exp}`;
  };
  const row = (e) => `<tr data-id="${esc(e.id)}" data-cap="${esc(e.capability)}" data-avail="${avail(e)}" data-hold="${holds.has(e.id)}" data-expected="${expected.has(`${e.connector}|${e.deviceId}`)}"><td>${nameCell(e)}</td><td>${esc(capLabel(lang, e.capability))}</td><td class="v">${esc(formatValue(e, registry.getState(e.id), lang))}</td><td class="ctl">${control(e, registry.getState(e.id), lang)}</td><td class="lease"></td></tr>`;
  const sections = [...rooms].map(([room, list]) => `<details class="ac-room" data-room="${esc(room)}"${all.length <= 40 ? ' open' : ''}><summary>${esc(room)} <span>(${list.length})</span></summary>
<table><thead><tr><th>${esc(T('devices.colName'))}</th><th>${esc(T('devices.colType'))}</th><th>${esc(T('devices.colValue'))}</th><th>${esc(T('devices.colControl'))}</th><th>${esc(T('devices.colHold'))}</th></tr></thead><tbody>
${list.map(row).join('\n')}
</tbody></table></details>`).join('\n');
  const L = {
    on: T('devices.on'), off: T('devices.off'), release: T('devices.release'), holdUntil: T('devices.holdUntil'), holdIndef: T('devices.holdIndef'),
    stop: T('devices.stop'), tilt: T('devices.tilt'), failed: T('devices.cmdFailed'),
    hint: { scene: T('cmd.hint.scene'), group: T('cmd.hint.group') },
    src: Object.fromEntries(['manual', 'scene', 'rule', 'climate', 'lighting', 'manager', 'ai'].map((k) => [k, T(`source.${k}`)])),
    cmd: Object.fromEntries(['pending', 'acked', 'echoed', 'failed', 'manual', 'skipped', 'superseded', 'unconfirmed'].map((k) => [k, T(`cmd.${k}`)])),
  };
  // Merge room names. Rows for stored aliases too: saving replaces the whole map and must not drop one whose source is gone.
  let roomsCard = '';
  const sources = typeof registry.roomSources === 'function' ? registry.roomSources() : [];
  if (sources.length >= 2) {
    const aliases = registry.roomAliases();
    const fields = [...new Set([...sources, ...Object.keys(aliases)])].sort((a, b) => a.localeCompare(b)).map((from) => {
      const to = Object.hasOwn(aliases, from) ? aliases[from] : '';
      const options = [...new Set([...sources, ...(to ? [to] : [])])].filter((n) => n !== from);
      return field(from, `<select data-from="${esc(from)}"><option value="">${esc(T('devices.rooms.own'))}</option>${options.map((n) => `<option value="${esc(n)}"${n === to ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>`);
    }).join('');
    roomsCard = `<section class="card" id="rooms-card"><h2>${esc(T('devices.rooms.title'))}</h2><p class="hint">${esc(T('devices.rooms.hint'))}</p>
${fold('devices.rooms.show', `<div class="fgrid">${fields}</div><div class="actions"><button type="button" id="rooms-suggest" data-none="${esc(T('devices.rooms.noSuggestion'))}">${esc(T('devices.rooms.suggest'))}</button><button type="button" id="rooms-save" class="primary">${esc(T('devices.rooms.save'))}</button></div>`, lang)}</section>
`;
  }
  return shell({ title: T('devices.title'), lede: T('devices.lede'), lang, active: '/devices', body: `
<p id="msg" role="status" aria-live="polite"></p>
<div class="kpis"><a class="kpi" id="dev-holds-kpi" href="/devices?holds=1"><div class="kpi-label">${esc(T('devices.holds'))}</div><div class="kpi-value">${esc(overrides)}</div><div class="kpi-sub">${esc(T('devices.holdsSub'))}</div></a></div>
<section class="card" id="detect-card"><h2>${esc(T('devices.detect.title'))}</h2>${hb('manual.hold')}
<div class="fgrid"><label class="field-inline span-all"><input type="checkbox" id="detect-manual"${opts.detectManual ? ' checked' : ''}> ${esc(T('devices.detect.label'))}</label></div>
<p class="hint">${esc(T('devices.detect.hint'))}</p></section>
${roomsCard}<section class="card" id="devices"><h2>${esc(T('devices.heading'))}</h2>${hb('page.devices.all')}
${all.length ? `<div class="ac-filter"><input type="search" id="dev-q" aria-label="${esc(T('devices.search'))}" placeholder="${esc(T('devices.searchPlaceholder'))}">
<select id="dev-cap" aria-label="${esc(T('devices.filterType'))}"><option value="">${esc(T('devices.allTypes'))}</option>${caps.map((c) => `<option value="${esc(c)}">${esc(capLabel(lang, c))}</option>`).join('')}</select>
<label class="field-inline"><input type="checkbox" id="dev-unavail"> ${esc(T('devices.onlyUnavailable'))}</label>
<label class="field-inline"><input type="checkbox" id="dev-holds"> ${esc(T('devices.onlyHolds'))}</label>
<p id="dev-count" aria-live="polite" data-all="${esc(T('devices.countAll'))}" data-some="${esc(T('devices.countSome'))}"></p></div>
${sections}` : `<p class="empty">${esc(T('devices.none'))}</p>`}</section>
<section class="card" id="log-card"><h2>${esc(T('devices.logTitle'))}</h2>${hb('page.devices.all')}
<table><thead><tr><th>${esc(T('devices.colTime'))}</th><th>${esc(T('devices.colEntity'))}</th><th>${esc(T('devices.colSource'))}</th><th>${esc(T('devices.colTarget'))}</th><th>${esc(T('devices.colStatus'))}</th><th>${esc(T('devices.colReason'))}</th></tr></thead><tbody id="log"><tr id="log-empty"><td colspan="6" class="empty">${esc(T('devices.noCommands'))}</td></tr></tbody></table></section>
<script type="module" src="/static/devices.mjs"></script>
<script>
const L = ${jsJson(L)};
const LANG = ${jsJson(lang)};
const $ = (sel, el) => (el || document).querySelector(sel);
const say = (t) => { $('#msg').textContent = t; };
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return null; }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
}
const hm = (ms) => new Date(ms).toLocaleTimeString(LANG, { hour: '2-digit', minute: '2-digit' });
const fmt = (v, cap) => (typeof v === 'boolean' ? (v ? L.on : L.off) : typeof v === 'string' ? v : typeof v === 'number' ? (cap === 'setpoint' ? v + ' °C' : Math.round(v * 100) + ' %') : '');
async function send(entityId, value, extra) {
  const r = await api('POST', '/api/v1/commands', { entityId, value, ...extra });
  if (r && !r.ok) say(r.data.reason || r.data.error || L.failed);
  else if (r) say('');
}
function setLease(id, l) {
  const row = $('tr[data-id="' + id + '"]');
  if (!row) return;
  const cell = $('td.lease', row);
  cell.textContent = '';
  row.dataset.hold = String(Boolean(l));
  document.dispatchEvent(new Event('ac-dev-hold'));
  if (!l) return;
  cell.append((L.src[l.source] || l.source) + (l.actor ? ' (' + l.actor + ')' : '') + ', ' + (l.until ? L.holdUntil.replace('{time}', hm(l.until)) : L.holdIndef) + ' ');
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = L.release;
  b.addEventListener('click', async () => { await api('DELETE', '/api/v1/leases/' + encodeURIComponent(id)); });
  cell.append(b);
}
function setCtl(d) {
  const row = $('tr[data-id="' + d.entityId + '"]');
  if (!row) return;
  $('td.v', row).textContent = d.label || d.text;
  row.dataset.avail = String(d.available !== false);
  const sw = $('button[role=switch]', row);
  if (sw) { sw.setAttribute('aria-pressed', String(d.value === true)); sw.textContent = d.value ? L.on : L.off; }
  const rg = $('input[type=range]', row);
  if (rg && document.activeElement !== rg) rg.value = Math.round(Number(d.value) * 100) || 0;
  const sp = $('input[data-act=setpoint]', row);
  if (sp && document.activeElement !== sp) sp.value = d.value;
}
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('button[data-act]');
  if (!b) return;
  const id = b.closest('tr').dataset.id;
  if (b.dataset.act === 'toggle') send(id, b.getAttribute('aria-pressed') !== 'true');
  if (b.dataset.act === 'open') send(id, 0);
  if (b.dataset.act === 'close') send(id, 1);
  if (b.dataset.act === 'stop') send(id, undefined, { stop: true });
  if (b.dataset.act === 'lock') send(id, 'LOCKED');
  if (b.dataset.act === 'unlock' && confirm(${jsJson(T('devices.unlockConfirm'))})) send(id, 'UNLOCKED');
});
document.addEventListener('change', (ev) => {
  if (ev.target.dataset.act === 'range') send(ev.target.closest('tr').dataset.id, Number(ev.target.value) / 100);
  if (ev.target.dataset.act === 'setpoint' && ev.target.value !== '') send(ev.target.closest('tr').dataset.id, Number(ev.target.value));
});
function logRow(c) {
  let tr = document.getElementById('c-' + c.correlationId);
  const fresh = !tr;
  if (fresh) { tr = document.createElement('tr'); tr.id = 'c-' + c.correlationId; }
  tr.textContent = '';
  const t = c.target || {};
  for (const x of [hm(c.createdAt), c.entityName, (L.src[c.source] || c.source) + (c.actor ? ' (' + c.actor + ')' : ''), (t.stop ? L.stop : fmt(t.value, c.capability)) + (t.tilt != null ? ' ' + L.tilt + ' ' + fmt(t.tilt) : ''), L.cmd[c.status] || c.status, c.reason + (c.hint && L.hint[c.hint.kind] ? ' – ' + L.hint[c.hint.kind].replace('{name}', () => String(c.hint.name || '')) : '')]) {
    const td = document.createElement('td');
    td.textContent = x;
    tr.append(td);
  }
  const empty = $('#log-empty'); if (empty) empty.remove();
  if (fresh) { $('#log').prepend(tr); while ($('#log').children.length > 50) $('#log').lastChild.remove(); }
}
api('GET', '/api/v1/commands?limit=50').then((r) => { if (r) r.data.slice().reverse().forEach(logRow); });


const es = new EventSource('/api/v1/events');
es.addEventListener('state', (m) => setCtl(JSON.parse(m.data)));
es.addEventListener('leases', (m) => JSON.parse(m.data).forEach((l) => setLease(l.entityId, l)));
es.addEventListener('lease', (m) => { const d = JSON.parse(m.data); setLease(d.entityId, d.lease); });
es.addEventListener('command', (m) => logRow(JSON.parse(m.data)));
es.addEventListener('entity', () => location.reload());
</script>` });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('Request too large')); return; }
      if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function validSettings(b) {
  if (!b || typeof b !== 'object') return false;
  if ('detectManual' in b && typeof b.detectManual !== 'boolean') return false;
  if ('manualHold' in b) {
    const h = b.manualHold;
    if (!h || (h.mode !== 'end_of_day' && h.mode !== 'duration')) return false;
    if (h.mode === 'duration' && !(Number.isInteger(h.minutes) && h.minutes >= 1 && h.minutes <= 10080)) return false;
  }
  return true;
}

function createAdminServer({ db = null, registry, bus, getStatus, arbiter, auth, captureFile, routes = [], rawRoutes = [], ruleStore = null, variables = null, userPort = 0, userHttps = false, alerts = null, energy = null, ruleIssues = null, tunnelActive = () => false }) {
  const clients = new Set();
  const adminStatic = loadApp(path.join(__dirname, 'admin-static')).files; // once; only exact names are served
  // browser modules shared with the user app (one copy): an allowlist of lib/web/app files under /app/<name>
  const sharedApp = new Map([...loadApp(path.join(__dirname, 'app')).files].filter(([k]) => ['/i18n.mjs', '/i18n-de.mjs', '/i18n-en.mjs', '/icons.mjs', '/help-index.mjs'].includes(k)));
  // the logo as favicon: static, no data, so it is answered before the login gate (the login page shows it too)
  const adminIcon = (() => { const body = pngIcon(64); const etag = (b) => `"${crypto.createHash('sha256').update(b).digest('hex').slice(0, 20)}"`; const f = { body, type: 'image/png', etag: etag(body) }; const svg = Buffer.from(LOGO_SVG); return new Map([['/icon.png', f], ['/favicon.ico', f], ['/icon.svg', { body: svg, type: 'image/svg+xml', etag: etag(svg) }]]); })();
  const MAX_BUFFERED = 1024 * 1024; // a client that stopped reading is dropped, not buffered without limit
  const send = (event, data) => {
    if (!clients.size) return;
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of clients) {
      if (res.writableLength > MAX_BUFFERED) { clients.delete(res); res.destroy(); continue; }
      res.write(msg);
    }
  };
  const DAY = 86400000;
  // setup wizard "skipped" list; ponytail: memory only when no db is passed (tests), the row survives restarts in the app
  let skippedMem = [];
  const skippedSteps = () => ((db ? getSetting(db, 'setup', {}).skipped : skippedMem) || []).filter((id) => STEP_IDS.includes(id)); // old rows may still list the removed 'remote' step
  // holds are info, not a warning: they do not count in the chip (owner 2026-12-02)
  const alertCount = () => { try { return alerts ? alerts.list().filter((a) => a.level !== 'info').length : 0; } catch { return 0; } };
  const health = () => {
    const status = getStatus();
    const now = Date.now();
    const exp = alerts ? alerts.expected() : new Set();
    const unavailable = registry.list().filter((e) => e.present !== false && (registry.getState(e.id) || {}).available === false && !exp.has(`${e.connector}|${e.deviceId}`)).length;
    const failedCommands = arbiter.history({ limit: 200 }).filter((c) => c.status === 'failed' && c.createdAt > now - DAY).length;
    const ruleErrors = ruleStore ? ruleStore.queryLog({ verdict: 'error', limit: 100, count: false }).rows.filter((r) => r.ts > now - DAY).length : 0;
    const passwordOn = auth.isOn();
    return { ...attention({ status, passwordOn, unavailable, failedCommands, ruleErrors, alerts: alertCount(), now, lang: i18n.household() }), steps: setupSteps({ status, passwordOn, skipped: skippedSteps(), lang: i18n.household() }), passwordOn, userApp: { port: userPort, https: userHttps } };
  };
  const entityJson = (e) => ({ ...withText(e), typeKey: typeKey(e.model), controllable: CONTROLLABLE.has(e.capability), lease: arbiter.getLease(e.id) });
  bus.on('state.changed', (s) => {
    if (!clients.size) return; // no admin page open: skip the lookup and formatting
    const e = registry.get(s.entityId);
    if (e) send('state', { entityId: s.entityId, value: s.value, attrs: s.attrs, available: s.available, text: formatValue(e, s), label: formatValue(e, s, i18n.household()) }); // text stays English for API users, label is what /devices shows
  });
  const onEntity = (e) => clients.size && send('entity', entityJson({ ...e, state: registry.getState(e.id) }));
  bus.on('entity.added', onEntity);
  bus.on('entity.updated', onEntity);
  bus.on('command.logged', (r) => send('command', r));
  bus.on('lease.changed', (l) => send('lease', l));
  bus.on('rule.logged', (e) => send('rulelog', e));
  bus.on('key.pressed', (k) => send('keypress', k)); // admin SSE only, never the user port

  async function handle(req, res) {
    // The admin app is never served through a proxy or tunnel (before everything else, also /health and the Ecowitt push)
    if (viaProxy(req)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('The admin page is not reachable through a proxy or tunnel.'); return; }
    const [url, query = ''] = (req.url || '/').split('?');
    // Tunnel layer 5: while the tunnel is on, nothing from this machine itself is served (GET /health stays for the health check)
    if (tunnelActive() && !(req.method === 'GET' && url === '/health') && selfPeer(req.socket && req.socket.remoteAddress)) { res.writeHead(403, { 'Content-Type': 'text/plain' }); res.end('Forbidden'); return; }
    // The Ecowitt push (POST only, always 200) stays open: the console sends whatever IP or name was typed into it,
    // and the route has no station key (owner decision 2026-12-01): LAN source addresses only, known fields with plausible ranges,
    // rate limited, weather values only. Everything else, including the backup upload route, is checked.
    const push = req.method === 'POST' && (url === '/ecowitt' || url.startsWith('/data/report'));
    if (!push && !hostAllowed(req.headers.host)) { res.writeHead(421, { 'Content-Type': 'text/plain' }); res.end('Misdirected Request'); return; }
    // raw routes do their own body read and auth (runs before the 64 KB 413 / 415 checks and before auth)
    for (const r of rawRoutes) if (await r(req, res, url)) return;
    const params = new URLSearchParams(query);
    const json = (obj, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

    let rawBody = '';
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try { rawBody = (await readBody(req)).toString('utf8'); } catch {
        res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify({ error: 'request too large' }));
        return;
      }
      if (url.startsWith('/api/') && !/^application\/json\b/i.test(req.headers['content-type'] || '')) {
        json({ error: 'Content-Type must be application/json' }, 415);
        return;
      }
    }

    res.setHeader('X-Content-Type-Options', 'nosniff'); // the SVG must not be sniffed into anything else
    if (adminIcon.has(url) && serveApp(adminIcon, req, res, url, 'public, max-age=86400')) return;
    if (await auth.handle(req, res, url, rawBody)) return;
    for (const route of routes) if (await route(req, res, { url, params, rawBody, json })) return;

    if (req.method === 'GET') {
      if (url === '/health') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; }
      if (url === '/api/v1/entities') { json(registry.snapshot().map(entityJson)); return; }
      if (url === '/api/v1/status') { json(getStatus()); return; }
      if (url === '/api/v1/admin/health') { json(health()); return; }
      if (url === '/api/v1/admin/help-context') { json(helpContext(getStatus(), { userPort, userHttps, host: req.headers.host, passwordOn: auth.isOn() })); return; }
      if (url === '/api/v1/commands') { json(arbiter.history({ entityId: params.get('entityId') || undefined, limit: params.get('limit') || 100 })); return; }
      if (url === '/api/v1/leases') { json(arbiter.leases()); return; }
      if (url === '/api/v1/settings/arbiter') { json(arbiter.settings()); return; }
      if (url === '/api/v1/capture') {
        if (!captureFile) { json({ error: 'capture is off' }, 404); return; }
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        if (!fs.existsSync(captureFile)) { res.end(); return; }
        fs.createReadStream(captureFile).pipe(res);
        return;
      }
      if (url === '/api/v1/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write('retry: 3000\n');
        res.write(`event: snapshot\ndata: ${JSON.stringify(registry.snapshot().map(entityJson))}\n\n`);
        res.write(`event: leases\ndata: ${JSON.stringify(arbiter.leases())}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 25000);
        req.on('close', () => { clearInterval(ping); clients.delete(res); });
        return;
      }
      if (url === '/api/v1/settings/ui') { json({ lang: i18n.household() }); return; }
      if (url === '/api/v1/settings/setup') { json({ skipped: skippedSteps() }); return; }
      if (url.startsWith('/app/')) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (serveApp(sharedApp, req, res, `/${url.slice(5)}`)) return;
      }
      if (url.startsWith('/static/')) {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        if (serveApp(adminStatic, req, res, `/${url.slice(8)}`)) return;
      }
      if (url === '/rules' && ruleStore) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(rulesPage({ rules: ruleStore.list().map((r) => (ruleIssues ? { ...r, issues: ruleIssues(r) } : r)), variables: variables ? variables.list() : [], userPort, userHttps }, esc));
        return;
      }
      if (url === '/setup') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(setupPage({ steps: health().steps, status: getStatus() }));
        return;
      }
      if (url === '/help') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(helpPage({ lang: i18n.household() }));
        return;
      }
      if (url === '/password') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(passwordPage({ lang: i18n.household() }));
        return;
      }
      if (url === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        const status = getStatus();
        const apps = registry.list().filter((e) => e.capability === 'appliance').map((e) => (registry.getState(e.id) || {}).value);
        // ponytail: the last 500 commands; a busy day undercounts (upgrade: a SQL count since midnight)
        const today = todayLines({ commands: arbiter.history({ limit: 500 }), alerts: alertCount(), appliances: { running: apps.filter((v) => v === 'running').length, done: apps.filter((v) => v === 'finished').length }, energy, now: Date.now(), tz: status.timeZone || 'UTC', lang: i18n.household() });
        res.end(page(registry, status, health(), i18n.household(), today, alerts ? alerts.expected() : new Set()));
        return;
      }
      if (url === '/devices') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(devicesPage(registry, getStatus(), arbiter.leases().length, i18n.household(), { holds: new Set(arbiter.leases().map((l) => l.entityId)), expected: alerts ? alerts.expected() : new Set(), detectManual: typeof arbiter.settings === 'function' ? arbiter.settings().detectManual : false }));
        return;
      }
    }

    if (req.method === 'POST' && url === '/api/v1/commands') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return; }
      try {
        const r = await arbiter.command({
          entityId: b.entityId, value: b.value, stop: b.stop, tilt: b.tilt, hue: b.hue, saturationLevel: b.saturationLevel, colorTemperature: b.colorTemperature, source: b.source, actor: 'admin',
          priority: b.priority, respectOverride: b.respectOverride, correlationId: b.correlationId,
        });
        json(r, { skipped: 409, failed: 502 }[r.status] || 200);
      } catch (err) {
        if (err instanceof ArbiterError) json({ error: err.message }, err.httpStatus);
        else throw err;
      }
      return;
    }
    // Display name of one value: stored only, no device write, nothing through the arbiter. References stay on ids.
    const am = req.method === 'PUT' && /^\/api\/v1\/entities\/([^/]+)\/alias$/.exec(url);
    if (am) {
      let id;
      try { id = decodeURIComponent(am[1]); } catch { json({ error: 'invalid id encoding' }, 400); return; }
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return; }
      if (!b || typeof b !== 'object' || Array.isArray(b) || !('alias' in b)) { json({ error: 'alias is required' }, 400); return; }
      let e;
      try { e = registry.setAlias(id, b.alias); } catch (err) { json({ error: err.message }, 400); return; }
      if (!e) { json({ error: 'unknown entity' }, 404); return; }
      json(entityJson({ ...e, state: registry.getState(e.id) }));
      return;
    }
    if (req.method === 'DELETE' && url.startsWith('/api/v1/leases/')) {
      json({ released: arbiter.release(decodeURIComponent(url.slice('/api/v1/leases/'.length))) });
      return;
    }
    if (req.method === 'PUT' && url === '/api/v1/settings/ui') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return; }
      if (!b || !i18n.LANGS.includes(b.lang)) { json({ error: 'lang must be "de" or "en"' }, 400); return; }
      json({ lang: i18n.setHousehold(b.lang) });
      return;
    }
    if (req.method === 'PUT' && url === '/api/v1/settings/setup') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return; }
      if (!b || !Array.isArray(b.skipped) || b.skipped.length > 10 || !b.skipped.every((x) => STEP_IDS.includes(x))) { json({ error: 'skipped must be a list of known step ids' }, 400); return; }
      const skipped = [...new Set(b.skipped)];
      if (db) setSetting(db, 'setup', { skipped }); else skippedMem = skipped;
      json({ skipped });
      return;
    }
    if (req.method === 'PUT' && url === '/api/v1/settings/arbiter') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return; }
      if (!validSettings(b)) { json({ error: 'invalid settings' }, 400); return; }
      json(arbiter.setSettings(b));
      return;
    }
    if (req.method === 'PUT' && url === '/api/v1/settings/rooms') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return; }
      try { json({ aliases: registry.setRoomAliases(b && b.aliases) }); } catch (err) { json({ error: err.message }, 400); }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }

  return http.createServer((req, res) => {
    // the admin app must not be framed (clickjacking on the Unlock button)
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    handle(req, res).catch((err) => {
      if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'internal error' })); }
      else res.end();
      console.error(`admin request failed: ${err.message}`);
    });
  });
}

module.exports = { createAdminServer, formatValue, esc, readBody, hostAllowed, viaProxy, selfPeer };
