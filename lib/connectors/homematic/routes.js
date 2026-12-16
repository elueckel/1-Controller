'use strict';

const { shell, icon, helpButton } = require('../../web/adminShell');
const i18n = require('../../core/i18n');
const { getSetting, setSetting } = require('../../core/db');
const { esc } = require('../../web/admin');
const { CONNECTORS } = require('../../core/hcuPublish');

const KEY = 'hm.lockPins';
const PREFIX = '/api/v1/hm/locks';
const jsJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
const IGNORE_KEY = 'hm.ignorePluginDevices';

// Lock PINs live in settings and are only ever written here; no route returns one.
function createHmRoutes({ db, registry, getStatus = null, expected = () => new Set(), onSettingsChanged = () => {}, publisher = null }) {
  const locks = () => registry.list().filter((e) => e.capability === 'lock' && e.present);
  const list = () => {
    const pins = getSetting(db, KEY, {});
    return locks().map((e) => ({ entityId: e.id, deviceId: e.deviceId, name: e.alias || e.name, pinSet: Boolean(pins[e.deviceId]) }));
  };

  return async (req, res, { url, params, rawBody, json }) => {
    // opt-in publishing of devices to the HCU (owner decision 2026-12-15); admin port only
    if (publisher && url === '/api/v1/hcu/publish' && req.method === 'GET') {
      const c = params && params.get('connector');
      if (!CONNECTORS.includes(c)) { json({ error: 'connector must be one of shelly, hue, sigenergy, presence' }, 400); return true; }
      json(publisher.view(c));
      return true;
    }
    if (publisher && url === '/api/v1/hcu/publish' && req.method === 'PUT') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || typeof b !== 'object' || Array.isArray(b)) { json({ error: 'body must be an object' }, 400); return true; }
      try { json(publisher.save(b)); } catch (e) { json({ error: e.message }, e.status || 400); }
      return true;
    }
    if (url === '/api/v1/hm/settings' && req.method === 'GET') { json({ ignorePluginDevices: getSetting(db, IGNORE_KEY, true) }); return true; }
    if (url === '/api/v1/hm/settings' && req.method === 'PUT') {
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || typeof b.ignorePluginDevices !== 'boolean') { json({ error: 'ignorePluginDevices must be a boolean' }, 400); return true; }
      const changed = getSetting(db, IGNORE_KEY, true) !== b.ignorePluginDevices;
      setSetting(db, IGNORE_KEY, b.ignorePluginDevices);
      if (changed) onSettingsChanged();
      json({ ignorePluginDevices: b.ignorePluginDevices });
      return true;
    }
    if (req.method === 'GET' && url === PREFIX) { json(list()); return true; }
    if (req.method === 'PUT' && url.startsWith(`${PREFIX}/`)) {
      const deviceId = decodeURIComponent(url.slice(PREFIX.length + 1));
      if (!locks().some((e) => e.deviceId === deviceId)) { json({ error: 'not found' }, 404); return true; }
      let b;
      try { b = JSON.parse(rawBody); } catch { json({ error: 'invalid JSON' }, 400); return true; }
      if (!b || typeof b !== 'object' || (b.pin !== undefined && (typeof b.pin !== 'string' || b.pin.length > 32))) {
        json({ error: 'pin must be a string of at most 32 characters' }, 400);
        return true;
      }
      const pins = getSetting(db, KEY, {});
      if (b.clear === true) delete pins[deviceId];
      else if (b.pin) pins[deviceId] = b.pin; // blank leaves the stored PIN unchanged
      setSetting(db, KEY, pins);
      json({ deviceId, pinSet: Boolean(pins[deviceId]) });
      return true;
    }
    // read-only status page: server-rendered allow-list of named fields, no script, no form; never a token or host
    if (req.method === 'GET' && url === '/hcu' && getStatus) {
      const lang = i18n.household();
      const T = (k, p) => i18n.t(lang, k, p);
      const st = getStatus() || {};
      const hm = st.hm || {};
      const now = Date.now();
      const ago = (ms) => (ms > 0 ? i18n.fmtAgo(lang, ms, now) : T('hcu.never'));
      const state = hm.waitingForToken ? 'waiting' : hm.connected ? 'connected' : 'offline';
      const mode = hm.fellBackToPolling ? 'fallback' : hm.pushActive ? 'push' : 'polling';
      const mine = registry.list().filter((e) => e.connector === 'hm' && e.present);
      const exp = expected();
      const unreachable = mine.filter((e) => (registry.getState(e.id) || {}).available === false && !exp.has(`hm|${e.deviceId}`)).length;
      const n = (v) => i18n.fmtNumber(lang, Number(v) || 0);
      const row = (k, v) => `<tr><th scope="row">${esc(T(k))}</th><td>${esc(v)}</td></tr>`;
      const build = st.buildDate ? `${st.version || ''} (${st.buildDate})` : String(st.version || '');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(shell({ title: T('hcu.title'), lede: T('hcu.lede'), lang, active: '/hcu', body: `
<section class="card" id="hcu-state" data-help="page.system.hcu"><h2>${esc(T('hcu.heading.link'))}</h2>
<p><strong>${esc(T(`hcu.state.${state}.title`))}</strong></p>
<p class="hint">${esc(T(`hcu.state.${state}.next`))}</p>
<table><tbody>
${row('hcu.mode', T(`hcu.mode.${mode}`))}
${row('hcu.lastEvent', ago(hm.lastEventAtMs))}
${row('hcu.lastSync', ago(hm.lastStateAtMs))}
${row('hcu.events', n(hm.eventsSeen))}
</tbody></table></section>
<section class="card" id="hcu-devices" data-help="page.system.hcu"><h2>${esc(T('hcu.heading.devices'))}</h2>
<table><tbody>
${row('hcu.devices', n(hm.deviceCount))}
${row('hcu.entities', n(mine.length))}
${row('hcu.unreachable', n(unreachable))}
${row('hcu.entitiesAll', n(registry.list().filter((e) => e.present).length))}
</tbody></table></section>
<section class="card" id="hcu-plugin" data-help="page.system.hcu"><h2>${esc(T('hcu.heading.plugin'))}</h2>
<table><tbody>
${row('hcu.version', build)}
</tbody></table></section>` }));
      return true;
    }
    if (req.method === 'GET' && url === '/hm') {
      const lang = i18n.household();
      const T = (k, p) => i18n.t(lang, k, p);
      const rows = list().map((l) => `<tr data-device="${esc(l.deviceId)}"><td>${esc(l.name)}</td><td>${l.pinSet ? icon('check') : icon('info')} ${esc(T(l.pinSet ? 'hm.pin.set' : 'hm.pin.none'))}</td>
<td><label class="field"><span class="sr-only">${esc(T('hm.pin.enter'))}</span> <input type="password" name="pin" autocomplete="off" maxlength="32" aria-label="${esc(T('hm.pin.for', { name: l.name }))}"></label></td>
<td><label class="field-inline"><input type="checkbox" name="clear"> ${esc(T('hm.pin.remove'))}</label></td><td><button type="button">${esc(T('common.save'))}</button></td></tr>`).join('\n');
      const L = { saved: T('hm.saved'), failed: T('hm.failed') };
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(shell({ title: T('hm.title'), lede: T('hm.lede'), lang, active: '/hm', body: `
<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="ignore-card"><h2>${esc(T('hm.ignore.heading'))}</h2>${helpButton('page.devices.locks', T('shell.help'))}
<label class="field-inline"><input type="checkbox" id="ignore"${getSetting(db, IGNORE_KEY, true) ? ' checked' : ''}> ${esc(T('hm.ignore.label'))}</label>
<p class="hint">${esc(T('hm.ignore.hint'))}</p></section>
<section class="card" id="pins"><h2>${esc(T('hm.locks.heading'))}</h2>${helpButton('hm.pins', T('shell.help'))}
<p class="hint">${esc(T('hm.locks.intro'))}</p>
<table><thead><tr><th>${esc(T('hm.col.lock'))}</th><th>${esc(T('hm.col.status'))}</th><th>${esc(T('hm.col.pin'))}</th><th>${esc(T('hm.col.remove'))}</th><th></th></tr></thead><tbody>
${rows || `<tr><td colspan="5" class="empty">${esc(T('hm.none'))}</td></tr>`}
</tbody></table></section>
<script>
const L = ${jsJson(L)};
document.getElementById('ignore').addEventListener('change', async (ev) => {
  const r = await fetch('/api/v1/hm/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ignorePluginDevices: ev.target.checked }) });
  document.getElementById('msg').textContent = r.ok ? L.saved : L.failed;
});
document.addEventListener('click', async (ev) => {
  const b = ev.target.closest('tr[data-device] button');
  if (!b) return;
  const tr = b.closest('tr');
  const body = { pin: tr.querySelector('[name=pin]').value, clear: tr.querySelector('[name=clear]').checked };
  const r = await fetch('/api/v1/hm/locks/' + encodeURIComponent(tr.dataset.device), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  document.getElementById('msg').textContent = r.ok ? L.saved : L.failed;
  if (r.ok) location.reload();
});
</script>` }));
      return true;
    }
    return false;
  };
}

module.exports = { createHmRoutes };
