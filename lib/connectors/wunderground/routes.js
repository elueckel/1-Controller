'use strict';

const { shell, esc, helpButton, field, fold } = require('../../web/adminShell');
const i18n = require('../../core/i18n');
const { callsPerDay, FIELDS, MIN_POLL_SEC, MIN_UPLOAD_SEC, DAILY_LIMIT } = require('./WundergroundConnector');

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const fail = (code, message) => Object.assign(new Error(message), { code });
const ID_RE = /^[A-Za-z0-9]{3,20}$/;
const KEY_RE = /^[0-9A-Fa-f]{32}$/;
const PW_RE = /^[\x21-\x7e]{1,64}$/; // printable ASCII without spaces

// body (partial) -> full clean settings row. A blank secret keeps the stored one. Throws an error with .code.
function validate(b, cur) {
  if (!isObj(b)) throw fail('wu.body', 'body must be an object');
  const st = b.station === undefined ? {} : b.station;
  const up = b.upload === undefined ? {} : b.upload;
  if (!isObj(st) || !isObj(up)) throw fail('wu.body', 'station and upload must be objects');
  for (const [v, name] of [[b.apiKey, 'apiKey'], [up.stationPassword, 'upload.stationPassword']]) if (v !== undefined && typeof v !== 'string') throw fail('wu.body', `${name} must be a string`);
  if (b.clearApiKey !== undefined && b.clearApiKey !== true) throw fail('wu.body', 'clearApiKey must be true');
  if (b.clearApiKey && b.apiKey !== undefined) throw fail('wu.body', 'apiKey and clearApiKey exclude each other');
  const keep = (v, old) => (typeof v === 'string' && v.trim() ? v.trim() : old);
  const out = {
    apiKey: b.clearApiKey ? '' : keep(b.apiKey, cur.apiKey),
    station: { enabled: st.enabled === undefined ? cur.station.enabled : st.enabled, stationId: st.stationId === undefined ? cur.station.stationId : st.stationId, pollIntervalSec: st.pollIntervalSec === undefined ? cur.station.pollIntervalSec : st.pollIntervalSec },
    upload: { enabled: up.enabled === undefined ? cur.upload.enabled : up.enabled, stationId: up.stationId === undefined ? cur.upload.stationId : up.stationId, stationPassword: keep(up.stationPassword, cur.upload.stationPassword), intervalSec: up.intervalSec === undefined ? cur.upload.intervalSec : up.intervalSec },
  };
  if (typeof out.station.enabled !== 'boolean' || typeof out.upload.enabled !== 'boolean') throw fail('wu.body', 'enabled must be true or false');
  if (!Number.isInteger(out.station.pollIntervalSec) || out.station.pollIntervalSec < MIN_POLL_SEC || out.station.pollIntervalSec > 86400) throw fail('wu.interval', `station.pollIntervalSec must be ${MIN_POLL_SEC} to 86400`);
  if (!Number.isInteger(out.upload.intervalSec) || out.upload.intervalSec < MIN_UPLOAD_SEC || out.upload.intervalSec > 86400) throw fail('wu.interval', `upload.intervalSec must be ${MIN_UPLOAD_SEC} to 86400`);
  for (const id of [out.station.stationId, out.upload.stationId]) if (typeof id !== 'string' || (id && !ID_RE.test(id))) throw fail('wu.stationId', 'stationId must be 3 to 20 letters or digits');
  if (out.apiKey && !KEY_RE.test(out.apiKey)) throw fail('wu.apiKey', 'apiKey must be 32 hex characters');
  if (out.upload.stationPassword && !PW_RE.test(out.upload.stationPassword)) throw fail('wu.password', 'stationPassword must be 1 to 64 printable characters without spaces');
  if (out.station.enabled && !(out.apiKey && out.station.stationId)) throw fail('wu.credentials', 'the station download needs an API key and a station ID');
  if (out.upload.enabled && !(out.upload.stationId && out.upload.stationPassword)) throw fail('wu.credentials', 'the upload needs a station ID and a station key');
  return out;
}

// Page skeleton only: values, status and the field states are painted by /static/wunderground.mjs from GET /api/v1/wunderground.
// The API key and the station key never reach the page (only hasApiKey / hasStationPassword through the API).
function page(lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const check = (id, label) => `<p class="field field-inline span-all"><input type="checkbox" id="${id}"> <label for="${id}">${esc(label)}</label></p>`;
  return shell({
    title: T('wunderground.title'), lede: T('wunderground.lede'), lang, active: '/wunderground',
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="status"><h2>${esc(T('wunderground.status.heading'))}</h2>${hb('page.weather.wunderground')}
<div id="wu-status"></div></section>
<section class="card" id="access"><h2>${esc(T('wunderground.access.heading'))}</h2>${hb('wu.quota')}
<p class="hint">${esc(T('wunderground.access.intro'))}</p>
<div class="fgrid">${field(T('wunderground.key.label'), '<input type="password" id="wu-key" maxlength="64" autocomplete="off">', T('wunderground.key.hint'))}</div>
<p class="hint" id="wu-key-state"></p>
<p class="hint" id="wu-used"></p>
<p class="hint" id="wu-quota"></p>
<p class="hint">${esc(T('wunderground.free'))}</p>
<p class="hint">${esc(T('wunderground.access.uploadNote'))}</p>
<div class="actions"><button type="button" id="wu-key-save" class="primary">${esc(T('wunderground.access.save'))}</button>
<button type="button" id="wu-key-clear">${esc(T('wunderground.access.clear'))}</button></div></section>
<section class="card" id="station"><h2>${esc(T('wunderground.station.heading'))}</h2>${hb('wu.quota')}
<p class="hint">${esc(T('wunderground.station.intro'))}</p>
<div class="fgrid">${check('wu-enabled', T('wunderground.station.enabled'))}
${field(T('wunderground.stationId'), '<input type="text" id="wu-station" maxlength="20" autocomplete="off">', T('wunderground.stationId.hint'))}
${field(T('wunderground.poll'), `<input type="number" id="wu-poll" min="${MIN_POLL_SEC}" max="86400" step="1">`, T('wunderground.poll.hint'))}</div>
<div class="actions"><button type="button" id="wu-save" class="primary">${esc(T('wunderground.save'))}</button></div>
<div id="wu-result" aria-live="polite"></div>
${fold('common.advanced', `<p class="hint">${esc(T('wunderground.advanced.station'))}</p>`, lang)}</section>
<section class="card" id="upload"><h2>${esc(T('wunderground.upload.heading'))}</h2>${hb('wu.upload')}
<p class="hint" id="wu-warning"><strong>${esc(T('wunderground.upload.warning'))}</strong></p>
<p class="hint">${esc(T('wunderground.upload.note'))}</p>
<div class="fgrid">${check('wu-up-enabled', T('wunderground.upload.enabled'))}
${field(T('wunderground.upload.stationId'), '<input type="text" id="wu-up-station" maxlength="20" autocomplete="off">')}
${field(T('wunderground.upload.password'), '<input type="password" id="wu-up-password" maxlength="64" autocomplete="off">', T('wunderground.upload.password.hint'))}</div>
<div class="actions"><button type="button" id="wu-up-save" class="primary">${esc(T('common.save'))}</button>
<button type="button" id="wu-up-test">${esc(T('wunderground.upload.test'))}</button></div>
<div id="wu-up-result" aria-live="polite"></div>
${fold('common.advanced', `<div class="fgrid">${field(T('wunderground.upload.interval'), `<input type="number" id="wu-up-interval" min="${MIN_UPLOAD_SEC}" max="86400" step="1">`)}</div><p class="hint">${esc(T('wunderground.advanced.upload'))}</p>`, lang)}</section>
<script type="module" src="/static/wunderground.mjs"></script>`,
  });
}

// getForecastCalls: hook for the quota hint when a forecast shares the daily budget (the forecast uses Open-Meteo today: 0)
function createWundergroundRoutes({ wu, getForecastCalls = () => 0 }) {
  const view = () => {
    const s = wu.settings();
    const pollSec = Math.max(MIN_POLL_SEC, s.station.pollIntervalSec);
    return {
      settings: {
        hasApiKey: Boolean(s.apiKey),
        station: { ...s.station },
        upload: { enabled: s.upload.enabled, stationId: s.upload.stationId, hasStationPassword: Boolean(s.upload.stationPassword), intervalSec: s.upload.intervalSec },
      },
      status: wu.status(),
      limits: { minPollSec: MIN_POLL_SEC, minUploadSec: MIN_UPLOAD_SEC, dailyLimit: DAILY_LIMIT, callsPerDay: callsPerDay(pollSec), forecastCallsPerDay: getForecastCalls() },
      values: wu.values(),
    };
  };
  const body = (rawBody) => { if (!rawBody || !rawBody.trim()) return {}; try { return JSON.parse(rawBody); } catch { throw fail('wu.body', 'invalid JSON'); } };
  const bad = (json, err) => json({ error: err.message, code: err.code || 'wu.body' }, 400);

  return async (req, res, ctx) => {
    const { url, rawBody, json } = ctx;
    if (req.method === 'GET' && url === '/wunderground') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(i18n.household()));
      return true;
    }
    if (req.method === 'GET' && url === '/api/v1/wunderground') { json(view()); return true; }
    if (req.method === 'PUT' && url === '/api/v1/wunderground/settings') {
      let clean;
      try { clean = validate(body(rawBody), wu.settings()); } catch (err) { bad(json, err); return true; }
      wu.saveSettings(clean);
      json(view());
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/wunderground/test/station') {
      let creds;
      try {
        const b = body(rawBody);
        if (!isObj(b)) throw fail('wu.body', 'body must be an object');
        const cur = wu.settings();
        // credentials given in the body are checked like saved ones; nothing is stored
        const merged = validate({ apiKey: b.apiKey, station: { stationId: b.stationId } }, { ...cur, station: { ...cur.station, enabled: false }, upload: { ...cur.upload, enabled: false } });
        creds = { apiKey: merged.apiKey, stationId: merged.station.stationId };
      } catch (err) { bad(json, err); return true; }
      if (!creds.apiKey || !creds.stationId) { json({ error: 'not configured', code: 'wu.notConfigured' }, 409); return true; }
      const r = await wu.fetchStation(creds);
      json({ ok: r.ok, error: r.error, values: r.ok ? Object.entries(r.values).filter(([, v]) => v !== null).map(([field, value]) => ({ field, value, unit: FIELDS[field] ? FIELDS[field][1] : '' })) : [] });
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/wunderground/test/upload') {
      const s = wu.settings();
      if (!s.upload.enabled || !s.upload.stationId || !s.upload.stationPassword) { json({ error: 'upload is not enabled', code: 'wu.uploadOff' }, 409); return true; }
      const r = await wu.testUpload();
      if (!r) { json({ error: 'wait 10 seconds between tests', code: 'wu.tooFast' }, 429); return true; }
      json({ ok: r.ok, error: r.error, sent: r.sent });
      return true;
    }
    return false;
  };
}

module.exports = { createWundergroundRoutes, validate };
