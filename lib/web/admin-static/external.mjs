// External access page: status, settings, bans, attack log. createElement/textContent only; texts come from the catalogue.
import { loadLang, el, api, say } from './ui.mjs';

const { t, fmtDateTime } = await loadLang();
let tz = 'UTC';
await fetch('/api/v1/status').then((r) => r.json()).then((s) => { if (s && s.timeZone) tz = s.timeZone; }).catch(() => {});
const $ = (sel) => document.querySelector(sel);
const NUM = ['port', 'maxFails', 'windowMin', 'resetHours', 'globalMax', 'globalWindowMin', 'globalBlockMin', 'devicePinFails', 'deviceDays', 'sessionHours', 'logDays'];
const BOOL = ['enabled', 'hsts', 'internalLanOnly', 'enrolViaTunnel', 'shortcuts'];
const word = (prefix, code) => { const k = prefix + code; const v = t(k); return v === k ? String(code || '') : v; };
let dyn = null;
let lastExt = null;
const list = (v) => String(v).split(/[\s,;]+/).filter(Boolean);

function showStatus(v) {
  const s = v.status;
  const li = [s.running ? t('ext.status.running', { port: s.port }) : t('ext.status.off') + ' ' + word('ext.reason.', s.reason)];
  li.push(t('ext.status.port', { port: v.settings.port }));
  li.push(v.names.length ? t('ext.status.names', { names: v.names.join(', ') }) : t('ext.status.noNames'));
  li.push(t('ext.status.address', { ip: v.address }));
  if (!v.adminPasswordOn) li.push(t('ext.reason.adminPasswordOff'));
  if (dyn) li.push(t('ext.fact.dns', { state: dyn.settings.enabled ? (dyn.state.code ? word('dyn.err.', dyn.state.code) : t('dyn.fact.on')) : t('dyn.fact.off') }));
  $('#ext-facts').replaceChildren(...li.map((x) => el('li', {}, x)));
}
function fill(v) {
  const c = v.settings;
  for (const k of NUM) $('#ext-' + k).value = c[k];
  for (const k of BOOL) $('#ext-' + k).checked = c[k] === true;
  $('#ext-unlock').value = c.unlock;
  $('#ext-banMinutes').value = c.banMinutes.join(', ');
  $('#ext-allowlist').value = c.allowlist.join(', ');
  lastExt = v;
  showStatus(v);
}
async function load() {
  const r = await api('GET', '/api/v1/settings/external');
  if (r.ok) fill(r.data);
}
function errText(d) {
  if (d.code === 'external.adminPasswordOff') return t('ext.reason.adminPasswordOff');
  const m = /^invalid (\w+)$/.exec(d.error || '');
  return m ? t('ext.err.field', { field: word('ext.set.', m[1]) }) : t('ext.err.failed');
}
$('#ext-save').addEventListener('click', async () => {
  const body = { unlock: $('#ext-unlock').value, banMinutes: list($('#ext-banMinutes').value).map(Number), allowlist: list($('#ext-allowlist').value) };
  for (const k of NUM) body[k] = $('#ext-' + k).value === '' ? NaN : Number($('#ext-' + k).value);
  for (const k of BOOL) body[k] = $('#ext-' + k).checked;
  const r = await api('PUT', '/api/v1/settings/external', body);
  if (r.ok) { say(t('ext.saved')); fill(r.data); refresh(); } else say(errText(r.data));
});

async function clearBan(body) {
  const r = await api('POST', '/api/v1/external/bans/clear', body);
  say(r.ok ? t('ext.bans.cleared') : t('ext.err.failed'));
  refresh();
}
function showBans(s) {
  const root = $('#ext-bans-root');
  if (!s.bans.length && !s.globalUntil) { root.replaceChildren(el('p', { class: 'hint' }, t('ext.bans.none'))); return; }
  const rows = s.bans.map((b) => el('tr', {}, el('td', {}, b.ip), el('td', {}, fmtDateTime(b.until, tz)), el('td', {}, el('button', { type: 'button', 'data-ip': b.ip }, t('ext.bans.clear')))));
  root.replaceChildren(
    s.globalUntil ? el('p', {}, t('ext.bans.global', { until: fmtDateTime(s.globalUntil, tz) })) : null,
    rows.length ? el('table', {}, el('thead', {}, el('tr', {}, el('th', {}, t('ext.log.ip')), el('th', {}, t('ext.bans.until')), el('th', {}))), el('tbody', {}, rows)) : null,
    el('div', { class: 'actions' }, el('button', { type: 'button', id: 'ext-clear-all' }, t('ext.bans.clearAll'))));
  root.querySelectorAll('button[data-ip]').forEach((b) => b.addEventListener('click', () => clearBan({ ip: b.getAttribute('data-ip') })));
  $('#ext-clear-all').addEventListener('click', () => clearBan({ all: true }));
}
function showStats(s) {
  const li = [t('ext.stat.fails', { n: s.fails24h }), t('ext.stat.bans', { n: s.bans24h }), t('ext.stat.active', { n: s.activeBans }), t('ext.stat.refused', { n: s.refused })];
  li.push(s.top.length ? t('ext.stat.top', { list: s.top.map((x) => `${x.ip} (${x.n})`).join(', ') }) : t('ext.stat.topNone'));
  if (s.shared && s.shared.length) li.push(t('ext.stat.shared', { list: s.shared.join(', '), n: s.quiet }));
  if (s.nameWaits) li.push(t('ext.stat.nameWaits', { n: s.nameWaits }));
  $('#ext-stats').replaceChildren(...li.map((x) => el('li', {}, x)));
}

let offset = 0;
async function showLog() {
  const q = new URLSearchParams({ offset: String(offset), limit: '50' });
  for (const [k, id] of [['event', 'event'], ['ip', 'ip'], ['day', 'day']]) if ($('#ext-f-' + id).value.trim()) q.set(k, $('#ext-f-' + id).value.trim());
  const r = await api('GET', '/api/v1/external/log?' + q);
  const root = $('#ext-log-root');
  if (!r.ok) { say(t('ext.err.failed')); return; }
  const d = r.data;
  if (!d.rows.length) { root.replaceChildren(el('p', { class: 'hint' }, t('ext.log.none'))); return; }
  const rows = d.rows.map((x) => el('tr', {}, el('td', {}, fmtDateTime(x.ts, tz)), el('td', {}, x.ip), el('td', {}, word('ext.event.', x.event)), el('td', {}, x.reason ? word('ext.why.', x.reason) : ''), el('td', {}, x.person || '')));
  const prev = el('button', { type: 'button', id: 'ext-prev', disabled: offset === 0 }, t('ext.log.prev'));
  const next = el('button', { type: 'button', id: 'ext-next', disabled: offset + d.rows.length >= d.total }, t('ext.log.next'));
  prev.addEventListener('click', () => { offset = Math.max(0, offset - 50); showLog(); });
  next.addEventListener('click', () => { offset += 50; showLog(); });
  root.replaceChildren(
    el('table', {}, el('thead', {}, el('tr', {}, ...['ext.log.time', 'ext.log.ip', 'ext.log.event', 'ext.log.reason', 'ext.log.person'].map((k) => el('th', {}, t(k))))), el('tbody', {}, rows)),
    el('p', { class: 'hint' }, t('ext.log.paging', { from: offset + 1, to: offset + d.rows.length, total: d.total })),
    el('div', { class: 'actions' }, prev, next));
}
async function refresh() {
  const r = await api('GET', '/api/v1/external/stats');
  if (r.ok) { showStats(r.data); showBans(r.data); }
  await showLog();
}
$('#ext-f-go').addEventListener('click', () => { offset = 0; showLog(); });
await load();
await refresh();

// --- dynamic address (Cloudflare): off by default; the key is never shown, only whether one exists
const DBOOL = ['enabled', 'createIfMissing'];
const DNUM = ['intervalMin', 'ttl'];
const when = (ts) => (ts ? fmtDateTime(ts, tz) : t('dyn.fact.never'));
function showDyn(v) {
  dyn = v;
  const c = v.settings;
  for (const k of DNUM) $('#dyn-' + k).value = c[k];
  for (const k of DBOOL) $('#dyn-' + k).checked = c[k] === true;
  $('#dyn-source').value = c.source;
  $('#dyn-hostname').textContent = v.hostname || '-';
  const s = v.state;
  const li = [t('dyn.fact.state', { state: c.enabled ? t('dyn.fact.on') : t('dyn.fact.off') }), t('dyn.fact.check', { when: when(s.lastCheck && s.lastCheck.at) })];
  if (s.lastIp) li.push(t('dyn.fact.ip', { ip: s.lastIp }));
  if (s.lastUpdate) li.push(t('dyn.fact.update', { when: when(s.lastUpdate) }));
  const code = s.code || (s.lastCheck && s.lastCheck.code);
  if (code) li.push(t('dyn.fact.error', { text: word('dyn.err.', code) }));
  if (s.lastCheck && s.lastCheck.zones > 1) li.push(t('dyn.fact.zones'));
  if (s.lastCheck && s.lastCheck.aaaa) li.push(t('dyn.fact.aaaa'));
  $('#dyn-facts').replaceChildren(...li.map((x) => el('li', {}, x)));
  if (lastExt) showStatus(lastExt);
}
function dynErr(r) {
  if (r.status === 429) return t('dyn.err.rate');
  if (r.status === 409) return t('dyn.err.busy');
  const m = /^invalid (\w+)$/.exec(r.data.error || '');
  return m ? t('dyn.err.field', { field: t('dyn.' + m[1]) }) : t('dyn.err.failed');
}
function showResult(d) {
  const root = $('#dyn-result');
  if (!d.ok) { root.replaceChildren(el('p', { role: 'alert' }, word('dyn.err.', d.code))); return; }
  root.replaceChildren(el('p', {}, t('dyn.res.' + (d.action === 'none' ? 'none' : d.action), { ip: d.ip, current: d.current ? d.current.content : '' })));
}
$('#dyn-save').addEventListener('click', async () => {
  const body = {};
  for (const k of DBOOL) body[k] = $('#dyn-' + k).checked;
  for (const k of DNUM) body[k] = $('#dyn-' + k).value === '' ? NaN : Number($('#dyn-' + k).value);
  body.source = $('#dyn-source').value;
  const r = await api('PUT', '/api/v1/dyndns', body);
  if (r.ok) { say(t('dyn.saved')); showDyn(r.data); } else say(dynErr(r));
});
$('#dyn-check').addEventListener('click', async () => {
  const r = await api('POST', '/api/v1/dyndns/check', {});
  if (!r.ok) { say(dynErr(r)); return; }
  say();
  showResult(r.data);
  showDyn((await api('GET', '/api/v1/dyndns')).data);
});
$('#dyn-update').addEventListener('click', async () => {
  if (!confirm(t('dyn.confirm.update'))) return;
  let r = await api('POST', '/api/v1/dyndns/update', {});
  if (r.ok && r.data.code === 'dyndns.lanRecord' && confirm(t('dyn.confirm.lan'))) r = await api('POST', '/api/v1/dyndns/update', { confirm: true });
  if (!r.ok) { say(dynErr(r)); return; }
  say();
  if (r.data.ok) $('#dyn-result').replaceChildren(el('p', {}, t('dyn.res.done', { ip: r.data.ip }))); else showResult(r.data);
  showDyn((await api('GET', '/api/v1/dyndns')).data);
});
const dr = await api('GET', '/api/v1/dyndns');
if (dr.ok) showDyn(dr.data);

// --- Cloudflare tunnel (opt-in, off by default). The API token field is write-only: it is cleared at once and never filled from the server.
let tun = null;
function showTun(v) {
  tun = v;
  const s = v.status;
  $('#tun-enabled').checked = v.settings.enabled === true;
  if (document.activeElement !== $('#tun-hostname')) $('#tun-hostname').value = v.settings.hostname || '';
  $('#tun-hostname').placeholder = v.suggestedHostname || '';
  const state = t('tun.state.' + s.state);
  const li = [s.reason && s.reason !== 'disabled' ? t('tun.fact.stateWhy', { state, why: word('tun.reason.', s.reason) }) : t('tun.fact.state', { state })];
  if (v.hostname) li.push(t('tun.fact.hostname', { name: v.hostname }));
  li.push(v.settings.hasCredentials ? t('tun.fact.credsYes') : t('tun.fact.credsNo'));
  if (s.state === 'connected') li.push(t('tun.fact.connections', { n: s.connections }));
  if (s.state !== 'off') li.push(t('tun.fact.since', { when: fmtDateTime(s.since, tz) }));
  if (s.lastExit !== null && s.lastExit !== undefined) li.push(t('tun.fact.exit', { code: s.lastExit }));
  if (s.fails > 0) li.push(t('tun.fact.fails', { n: s.fails }));
  if (s.version) li.push(t('tun.fact.version', { version: s.version }));
  $('#tun-facts').replaceChildren(...li.map((x) => el('li', {}, x)));
  $('#tun-dns').replaceChildren(v.dns
    ? el('div', {}, el('p', {}, t('tun.dns.step', { name: v.dns.name, target: v.dns.target })), el('p', { class: 'hint' }, t('tun.dns.note')))
    : el('p', { class: 'hint' }, t('tun.dns.none')));
  $('#tun-create').disabled = v.settings.hasCredentials;
  $('#tun-remove').disabled = !v.settings.hasCredentials;
}
function tunErr(r) {
  const d = r.data || {};
  const k = typeof d.code === 'string' && d.code.startsWith('tunnel.') ? 'tun.err.' + d.code.slice(7) : '';
  if (k && t(k) !== k) return t(k);
  const m = /^invalid (\w+)$/.exec(d.error || '');
  return m ? t('tun.err.field', { field: word('tun.', m[1]) }) : t('tun.err.failed');
}
async function loadTun() {
  const r = await api('GET', '/api/v1/tunnel');
  if (r.ok) showTun(r.data);
}
$('#tun-save').addEventListener('click', async () => {
  const enabled = $('#tun-enabled').checked;
  if (enabled && !(tun && tun.settings.enabled) && !confirm(t('tun.confirm.enable'))) return;
  const r = await api('PUT', '/api/v1/tunnel', { enabled, hostname: $('#tun-hostname').value.trim() });
  if (r.ok) { say(t('tun.saved')); showTun(r.data); } else say(tunErr(r));
});
$('#tun-create').addEventListener('click', async () => {
  const tok = $('#tun-apiToken').value.trim();
  $('#tun-apiToken').value = '';
  if (!tok) { say(t('tun.err.needToken')); return; }
  const r = await api('POST', '/api/v1/tunnel/create', { apiToken: tok });
  if (r.ok) { say(t('tun.created')); showTun(r.data); } else say(tunErr(r));
});
$('#tun-remove').addEventListener('click', async () => {
  if (!confirm(t('tun.confirm.clear'))) return;
  const r = await api('PUT', '/api/v1/tunnel', { clearCredentials: true });
  if (r.ok) { say(t('tun.cleared')); showTun(r.data); } else say(tunErr(r));
});
$('#tun-check').addEventListener('click', async () => {
  const r = await api('POST', '/api/v1/tunnel/check', {});
  if (!r.ok) { say(tunErr(r)); return; }
  say();
  const d = r.data;
  const li = [d.binary ? t('tun.check.binary', { version: d.version || '-' }) : t('tun.reason.binaryMissing')];
  for (const p of d.problems) if (p !== 'binaryMissing') li.push(word('tun.reason.', p) === p ? word('tun.err.', p) : word('tun.reason.', p));
  if (d.dns) li.push(d.dns.startsWith('tunnel.') ? word('tun.err.', d.dns.slice(7)) : word('tun.dns.res.', d.dns));
  li.push(d.ok ? t('tun.check.ok') : t('tun.check.notOk'));
  $('#tun-result').replaceChildren(el('ul', {}, ...li.map((x) => el('li', {}, x))));
  await loadTun();
});
await loadTun();
setInterval(() => { if (!document.hidden) loadTun(); }, 15000);
