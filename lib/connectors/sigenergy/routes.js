'use strict';

const { shell, helpButton, fold, field, hcuPublishCard } = require('../../web/adminShell');
const i18n = require('../../core/i18n');
const { esc } = require('../../web/admin');
const { MIN_INTERVAL_SEC } = require('./cloud');

const SYSTEM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const cfail = (message) => Object.assign(new Error(message), { code: 'cloud.body' });

// body (partial) -> full clean cloud settings. A blank password keeps the stored one. Throws an error with .code
function validCloud(b, cur) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw cfail('body must be an object');
  for (const k of ['username', 'password', 'systemId']) if (b[k] !== undefined && typeof b[k] !== 'string') throw cfail(`${k} must be a string`);
  if (b.enabled !== undefined && typeof b.enabled !== 'boolean') throw cfail('enabled must be true or false');
  if (b.clearCredentials !== undefined && b.clearCredentials !== true) throw cfail('clearCredentials must be true');
  const keep = (v, old) => (typeof v === 'string' && v.trim() ? v.trim() : old);
  const clear = b.clearCredentials === true;
  const out = {
    enabled: clear ? false : b.enabled === undefined ? cur.enabled : b.enabled,
    username: clear ? '' : keep(b.username, cur.username),
    password: clear ? '' : keep(b.password, cur.password),
    systemId: b.systemId === undefined ? cur.systemId : b.systemId.trim(),
    intervalSec: b.intervalSec === undefined ? cur.intervalSec : (typeof b.intervalSec === 'string' && b.intervalSec.trim() !== '' ? Number(b.intervalSec) : b.intervalSec),
  };
  if (!Number.isInteger(out.intervalSec) || out.intervalSec < MIN_INTERVAL_SEC || out.intervalSec > 3600) throw cfail(`intervalSec must be an integer from ${MIN_INTERVAL_SEC} to 3600`);
  if (out.username.length > 128 || /[\u0000-\u001f\u007f]/.test(out.username)) throw cfail('username must be 1 to 128 printable characters');
  if (out.password.length > 256) throw cfail('password must be at most 256 characters');
  if (out.systemId && !SYSTEM_RE.test(out.systemId)) throw cfail('systemId must be 1 to 64 letters, digits, - or _');
  if (out.enabled && !(out.username && out.password && out.systemId)) throw cfail('the cloud query needs a user name, a password and a system');
  return out;
}

const intIn = (v, min, max, name) => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return n;
};

// body -> clean settings, or throws
const validSigenergy = (b) => {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('body must be an object');
  const host = b.host === undefined || b.host === null ? '' : b.host;
  if (typeof host !== 'string' || (host !== '' && !/^[A-Za-z0-9.-]{1,253}$/.test(host))) throw new Error('host must be a host name or IP address');
  if (b.room !== undefined && typeof b.room !== 'string') throw new Error('room must be a string');
  const wb = b.wallboxSlaveId;
  if (b.wallboxControl !== undefined && typeof b.wallboxControl !== 'boolean') throw new Error('wallboxControl must be true or false');
  return {
    host,
    port: intIn(b.port, 1, 65535, 'port'),
    inverterSlaveId: intIn(b.inverterSlaveId, 1, 246, 'inverterSlaveId'),
    wallboxSlaveId: wb === undefined || wb === null || wb === '' ? null : intIn(wb, 1, 246, 'wallboxSlaveId'),
    pollIntervalSec: intIn(b.pollIntervalSec, 5, 3600, 'pollIntervalSec'),
    room: (b.room || '').trim(),
    wallboxControl: b.wallboxControl === true, // default off; a save without the field switches it off
  };
};

const jsJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
const LEVEL = { ok: 'ok', unconfigured: 'info', unknown: 'info', unreachable: 'warn', error: 'err' };
const STATUSES = Object.keys(LEVEL);

function page({ settings: s, status, calls }, lang, withCloud = false) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const h = status.health;
  const word = (st) => T(`sigenergy.status.${STATUSES.includes(st) ? st : 'unknown'}`);
  const rows = calls.map((c) => `<tr><td>${esc(c.describe)}</td><td><code>${esc(c.request)}</code></td><td><code>${esc(c.response)}</code></td></tr>`).join('\n');
  const L = { saved: T('sigenergy.saved'), failed: T('sigenergy.failed'), status: Object.fromEntries(STATUSES.map((k) => [k, T(`sigenergy.status.${k}`)])) };
  const f = (id, k, ctl) => `<div class="field"><label for="${id}">${esc(T(`sigenergy.f.${k}`))}</label>${ctl}<span class="hint">${esc(T(`sigenergy.f.${k}Hint`))}</span></div>`;
  const check = (id, label) => `<p class="field field-inline span-all"><input type="checkbox" id="${id}"> <label for="${id}">${esc(label)}</label></p>`;
  const cloudCard = withCloud ? `<section class="card" id="cloud"><h2>${esc(T('sigenergy.cloud.heading'))}</h2>${hb('sigenergy.modbus')}
<p class="hint">${esc(T('sigenergy.cloud.intro'))}</p>
<p class="hint">${esc(T('sigenergy.cloud.secret'))}</p>
<div id="cloud-status"></div>
<div class="fgrid">${check('cloud-enabled', T('sigenergy.cloud.enabled'))}
${field(T('sigenergy.cloud.user'), '<input type="text" id="cloud-user" maxlength="128" autocomplete="off">')}
${field(T('sigenergy.cloud.pass'), '<input type="password" id="cloud-pass" maxlength="256" autocomplete="new-password">', T('sigenergy.cloud.passHint'))}
${field(T('sigenergy.cloud.system'), '<select id="cloud-system"></select>', T('sigenergy.cloud.systemHint'))}
${field(T('sigenergy.cloud.interval'), `<input type="number" id="cloud-interval" min="${MIN_INTERVAL_SEC}" max="3600" step="1">`, T('sigenergy.cloud.intervalHint'))}</div>
<div class="actions"><button type="button" id="cloud-save" class="primary">${esc(T('common.save'))}</button>
<button type="button" id="cloud-test">${esc(T('sigenergy.cloud.test'))}</button>
<button type="button" id="cloud-poll" disabled>${esc(T('sigenergy.cloud.poll'))}</button>
<button type="button" id="cloud-retry" hidden>${esc(T('sigenergy.cloud.retry'))}</button>
<button type="button" id="cloud-clear">${esc(T('sigenergy.cloud.clear'))}</button></div>
<p id="cloud-msg" role="status" aria-live="polite"></p>
${fold('common.advanced', `<p class="hint">${esc(T('sigenergy.cloud.advanced'))}</p><div id="cloud-raw"></div><div id="cloud-devices"></div>`, lang)}
</section>
<script type="module" src="/static/sigenergy-cloud.mjs"></script>` : '';
  return shell({
    title: T('sigenergy.title'), lede: T('sigenergy.lede'), lang, active: '/sigenergy',
    status: { level: LEVEL[h.status] || 'info', text: word(h.status) + (h.message ? ` - ${h.message}` : '') },
    body: `
<section class="card" id="prep"><h2>${esc(T('sigenergy.prep.heading'))}</h2>${hb('sigenergy.modbus')}
${['modbus', 'port', 'single', 'readonly'].map((k) => `<p class="hint">${esc(T(`sigenergy.prep.${k}`))}</p>`).join('\n')}
</section>
<section class="card" id="signs"><h2>${esc(T('sigenergy.signs.heading'))}</h2>${hb('sigenergy.signs')}
${['grid', 'battery', 'home'].map((k) => `<p class="hint">${esc(T(`sigenergy.signs.${k}`))}</p>`).join('\n')}
</section>
<section class="card" id="connection"><h2>${esc(T('sigenergy.conn.heading'))}</h2>${hb('page.devices.solar')}
<div class="fgrid">
${f('host', 'host', `<input type="text" id="host" value="${esc(s.host)}">`)}
${f('port', 'port', `<input type="number" id="port" min="1" max="65535" value="${esc(s.port)}">`)}
${f('inv', 'inv', `<input type="number" id="inv" min="1" max="246" value="${esc(s.inverterSlaveId)}">`)}
${f('wb', 'wb', `<input type="number" id="wb" min="1" max="246" value="${esc(s.wallboxSlaveId === null ? '' : s.wallboxSlaveId)}">`)}
${f('poll', 'poll', `<input type="number" id="poll" min="5" max="3600" value="${esc(s.pollIntervalSec)}">`)}
${f('room', 'room', `<input type="text" id="room" value="${esc(s.room)}">`)}
<p class="field field-inline span-all"><input type="checkbox" id="wbctl"${s.wallboxControl === true ? ' checked' : ''}> <label for="wbctl">${esc(T('sigenergy.f.wbControl'))}</label><span class="hint">${esc(T('sigenergy.f.wbControlHint'))}</span></p>
</div>
<div class="actions"><button type="button" id="save" class="primary">${esc(T('common.save'))}</button></div>
<p id="msg" role="status" aria-live="polite"></p>
</section>
${hcuPublishCard({ connector: 'sigenergy', help: 'page.devices.solar', lang })}
${cloudCard}
<section class="card" id="debug"><h2>${esc(T('sigenergy.debug.heading'))}</h2>${hb('page.devices.solar')}
${fold('common.advanced', `<p class="hint">${esc(T('sigenergy.debug.hint'))}</p>
${calls.length ? `<table><thead><tr><th>${esc(T('sigenergy.debug.call'))}</th><th>${esc(T('sigenergy.debug.request'))}</th><th>${esc(T('sigenergy.debug.response'))}</th></tr></thead><tbody>
${rows}
</tbody></table>` : `<p class="empty">${esc(T('sigenergy.debug.none'))}</p>`}`, lang)}
</section>
<script>
const L = ${jsJson(L)};
const $ = (sel) => document.querySelector(sel);
$('#save').addEventListener('click', async () => {
  const body = { host: $('#host').value, port: $('#port').value, inverterSlaveId: $('#inv').value, wallboxSlaveId: $('#wb').value, pollIntervalSec: $('#poll').value, room: $('#room').value, wallboxControl: $('#wbctl').checked };
  const r = await fetch('/api/v1/sigenergy/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (r.status === 401) { location.reload(); return; }
  const d = await r.json().catch(() => ({}));
  const hl = r.ok ? d.status.health : null;
  $('#msg').textContent = r.ok ? L.saved + ' ' + (L.status[hl.status] || L.status.unknown) + (hl.message ? ' - ' + hl.message : '') : L.failed + (d.error ? ' (' + d.error + ')' : '');
  const st = document.querySelector('.ac-status span');
  if (r.ok && st) st.textContent = (L.status[hl.status] || L.status.unknown) + (hl.message ? ' - ' + hl.message : '');
});
</script>` });
}

function createSigenergyRoutes({ sigenergy, cloud = null }) {
  const view = () => ({ settings: sigenergy.settings(), status: sigenergy.status(), calls: sigenergy.calls() });
  // the password never leaves: hasPassword only. The user name is returned in plain text (owner's page, needed to check the entry).
  const cloudView = () => {
    const s = cloud.settings();
    return { settings: { enabled: s.enabled, username: s.username, hasPassword: Boolean(s.password), systemId: s.systemId, intervalSec: s.intervalSec }, status: cloud.status(), limits: { minIntervalSec: MIN_INTERVAL_SEC }, ...cloud.view() };
  };
  const cbody = (rawBody) => { if (!rawBody || !rawBody.trim()) return {}; try { return JSON.parse(rawBody); } catch { throw cfail('invalid JSON'); } };
  return async (req, res, ctx) => {
    const { url, rawBody, json } = ctx;
    if (req.method === 'GET' && url === '/sigenergy') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(view(), i18n.household(), Boolean(cloud)));
      return true;
    }
    if (req.method === 'GET' && url === '/api/v1/sigenergy') { json(view()); return true; }
    if (req.method === 'PUT' && url === '/api/v1/sigenergy/settings') {
      let clean;
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        clean = validSigenergy(b);
      } catch (err) { json({ error: err.message }, 400); return true; }
      json(await sigenergy.saveSettings(clean));
      return true;
    }
    if (cloud && req.method === 'GET' && url === '/api/v1/sigenergy/cloud') { json(cloudView()); return true; }
    if (cloud && req.method === 'PUT' && url === '/api/v1/sigenergy/cloud/settings') {
      let clean;
      try { clean = validCloud(cbody(rawBody), cloud.settings()); } catch (err) { json({ error: err.message, code: err.code || 'cloud.body' }, 400); return true; }
      cloud.saveSettings(clean);
      json(cloudView());
      return true;
    }
    if (cloud && req.method === 'POST' && url === '/api/v1/sigenergy/cloud/test') {
      let unblock = false;
      try { const b = cbody(rawBody); unblock = Boolean(b && b.unblock === true); } catch (err) { json({ error: err.message, code: err.code }, 400); return true; }
      const r = await cloud.test({ unblock });
      if (r.tooMany) { json({ error: 'too many failed logins in the last hour', code: 'cloud.rate' }, 429); return true; }
      if (r.error === 'cloud.locked' || r.error === 'cloud.notConfigured') { json({ error: r.error === 'cloud.locked' ? 'the cloud login is locked' : 'user name and password are not set', code: r.error }, 409); return true; }
      json({ ok: r.ok, error: r.error, ...cloudView() });
      return true;
    }
    if (cloud && req.method === 'POST' && url === '/api/v1/sigenergy/cloud/poll') {
      const r = await cloud.pollNow();
      const codes = { 'cloud.disabled': [400, 'the cloud query is switched off'], 'cloud.notConfigured': [400, 'user name, password and system are not set'], 'cloud.locked': [409, 'the cloud login is locked'], 'cloud.busy': [409, 'a query is already running'], 'cloud.tooSoon': [429, 'the cloud allows one query every 5 minutes'] };
      const c = codes[r.error];
      if (c) { json({ error: c[1], code: r.error, ...(r.retryAfterSec ? { retryAfterSec: r.retryAfterSec } : {}) }, c[0]); return true; }
      if (r.error === 'cloud.rate') { json({ error: 'the cloud limits queries', code: r.error }, 429); return true; }
      json({ ok: r.ok, error: r.error, ...cloudView() });
      return true;
    }
    return false;
  };
}

module.exports = { createSigenergyRoutes, validCloud };
