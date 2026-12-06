'use strict';

const { shell, esc, helpButton, field } = require('../../web/adminShell');
const i18n = require('../../core/i18n');

function validEcowitt(b, current) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error('body must be an object');
  if (b.room !== undefined && typeof b.room !== 'string') throw new Error('room must be a string');
  const staleAfterSec = b.staleAfterSec === undefined ? current.staleAfterSec : b.staleAfterSec;
  if (!Number.isInteger(staleAfterSec) || staleAfterSec < 60 || staleAfterSec > 3600) throw new Error('staleAfterSec must be 60 to 3600');
  if (b.forgetStation !== undefined && typeof b.forgetStation !== 'boolean') throw new Error('forgetStation must be true or false');
  // a sent `passkey` is ignored on purpose: there is no station key any more (owner decision 2026-12-01)
  return { room: b.room === undefined ? current.room : b.room.trim().slice(0, 80), staleAfterSec, forgetStation: b.forgetStation === true };
}

// Page skeleton only: values, status and the settings are painted by /static/ecowitt.mjs from GET /api/v1/ecowitt.
// There is no station key: the push endpoint is open to the home network (see the hint on the page).
function page({ host, hostFromUrl, port }, lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const copy = (id, label, value, hint) => `<div class="field"><label for="${id}">${esc(label)}</label><div class="actions"><input type="text" id="${id}" readonly value="${esc(value)}"><button type="button" data-copy="${id}">${esc(T('common.copy'))}</button></div>${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</div>`;
  const steps = [1, 2, 3, 4, 5].map((n) => `<li>${esc(T(`ecowitt.step.${n}`))}</li>`).join('');
  return shell({
    title: T('ecowitt.title'), lede: T('ecowitt.lede'), lang, active: '/ecowitt',
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="setup"><h2>${esc(T('ecowitt.setup.heading'))}</h2>${hb('ecowitt.push')}
<p class="hint">${esc(T('ecowitt.setup.intro'))}</p>
<div class="fgrid">
${copy('eco-host', T('ecowitt.copy.host'), host, T(hostFromUrl ? 'ecowitt.host.fromUrl' : 'ecowitt.host.lan'))}
${copy('eco-path', T('ecowitt.copy.path'), '/ecowitt')}
${copy('eco-port', T('ecowitt.copy.port'), port)}
${copy('eco-protocol', T('ecowitt.copy.protocol'), 'Ecowitt')}
${copy('eco-interval', T('ecowitt.copy.interval'), '60')}
</div>
<ol>${steps}</ol></section>
<section class="card" id="status" data-help="page.weather.stations"><h2>${esc(T('ecowitt.status.heading'))}</h2>
<div id="eco-status"></div></section>
<section class="card" id="station"><h2>${esc(T('ecowitt.settings.heading'))}</h2>${hb('ecowitt.open')}
<p class="hint">${esc(T('ecowitt.open.hint'))}</p>
<div class="fgrid">${field(T('ecowitt.room'), '<input type="text" id="room" maxlength="80">')}
${field(T('ecowitt.stale'), '<input type="number" id="stale" min="60" max="3600" step="1">')}</div>
<div class="actions"><button type="button" id="save" class="primary">${esc(T('common.save'))}</button>
<button type="button" id="forget" class="danger">${esc(T('ecowitt.forget'))}</button></div></section>
<section class="card" id="values" data-help="page.weather.stations"><h2>${esc(T('ecowitt.values.heading'))}</h2>
<div id="eco-values"></div></section>
<script type="module" src="/static/ecowitt.mjs"></script>`,
  });
}

function createEcowittRoutes({ ecowitt, getLanHost = () => null, adminPort = 8820 }) {
  const view = () => {
    const { room, staleAfterSec } = ecowitt.settings();
    const status = ecowitt.status();
    return { settings: { room, staleAfterSec, hasStation: status.hasStation }, status, lastPush: ecowitt.lastPush() };
  };
  return async (req, res, ctx) => {
    const { url, rawBody, json } = ctx;
    if (req.method === 'GET' && url === '/ecowitt') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      const lan = getLanHost();
      res.end(page({ host: lan || String(req.headers.host || '').replace(/:\d+$/, ''), hostFromUrl: !lan, port: adminPort }, i18n.household()));
      return true;
    }
    if (req.method === 'GET' && url === '/api/v1/ecowitt') { json(view()); return true; }
    if (req.method === 'PUT' && url === '/api/v1/ecowitt/settings') {
      let clean;
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw new Error('invalid JSON'); }
        clean = validEcowitt(b, ecowitt.settings());
      } catch (err) { json({ error: err.message }, 400); return true; }
      ecowitt.saveSettings(clean);
      json(view());
      return true;
    }
    return false;
  };
}

module.exports = { createEcowittRoutes };
