'use strict';

const { shell, esc, helpButton, field, fold } = require('../../web/adminShell');
const i18n = require('../../core/i18n');
const { PROVIDERS } = require('./ForecastConnector');
const { MIN_INTERVAL_MIN } = require('./wunderground');
const { localDate } = require('../../core/astro');

const isNum = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const fail = (code, message) => Object.assign(new Error(message), { code });

const ARRAY_KEYS = ['name', 'kWp', 'tiltDeg', 'azimuthDeg', 'shade', 'shadeTimes'];
const TIME_KEYS = ['from', 'to'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const SHADE_KEYS = ['fromAzDeg', 'toAzDeg', 'belowElevDeg', 'beamPct'];
const TIME_ALLOWED = [...TIME_KEYS, 'beamPct'];
// share of direct sun that still arrives (0 = full shade); stored only when above 0 so old settings stay identical
const beam = (w, wt) => {
  if (w.beamPct === undefined) return {};
  if (!isInt(w.beamPct, 0, 100)) throw fail('forecast.pv', `${wt}.beamPct must be a whole number 0 to 100`);
  return w.beamPct ? { beamPct: w.beamPct } : {};
};
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// pv part of the settings (also the preview body): missing keys keep cur, missing arrays keep cur.arrays. Numbers must be numbers.
function validPv(pvIn, cur) {
  if (!isObj(pvIn)) throw fail('forecast.pv', 'pv must be an object');
  const pv = {
    kWp: pvIn.kWp === undefined ? cur.kWp : pvIn.kWp,
    performanceRatio: pvIn.performanceRatio === undefined ? cur.performanceRatio : pvIn.performanceRatio,
    arrays: pvIn.arrays === undefined ? cur.arrays || [] : pvIn.arrays,
    inverterKw: pvIn.inverterKw === undefined ? cur.inverterKw || 0 : pvIn.inverterKw,
  };
  if (!isNum(pv.kWp, 0, 100)) throw fail('forecast.pv', 'pv.kWp must be 0 to 100');
  if (!isNum(pv.performanceRatio, 0.5, 1)) throw fail('forecast.pv', 'pv.performanceRatio must be 0.5 to 1');
  if (!isNum(pv.inverterKw, 0, 100)) throw fail('forecast.pv', 'pv.inverterKw must be 0 to 100');
  if (!Array.isArray(pv.arrays) || pv.arrays.length > 8) throw fail('forecast.pv', 'pv.arrays must be a list of at most 8');
  let sum = 0;
  pv.arrays = pv.arrays.map((a, i) => {
    const at = `pv.arrays[${i}]`;
    if (!isObj(a)) throw fail('forecast.pv', `${at} must be an object`);
    for (const k of Object.keys(a)) if (!ARRAY_KEYS.includes(k)) throw fail('forecast.pv', `${at}.${k}: unknown setting`);
    const name = typeof a.name === 'string' ? a.name.trim() : '';
    if (!name || name.length > 40) throw fail('forecast.pv', `${at}.name is required (40 characters at most)`);
    if (typeof a.kWp !== 'number' || !Number.isFinite(a.kWp) || !(a.kWp > 0 && a.kWp <= 100)) throw fail('forecast.pv', `${at}.kWp must be more than 0 and at most 100`);
    if (!isNum(a.tiltDeg, 0, 90)) throw fail('forecast.pv', `${at}.tiltDeg must be 0 to 90`);
    if (!isNum(a.azimuthDeg, 0, 360)) throw fail('forecast.pv', `${at}.azimuthDeg must be 0 to 360`);
    const sh = a.shade === undefined ? [] : a.shade;
    if (!Array.isArray(sh) || sh.length > 6) throw fail('forecast.pv', `${at}.shade must be a list of at most 6`);
    const st = a.shadeTimes === undefined ? [] : a.shadeTimes;
    if (!Array.isArray(st) || st.length > 6) throw fail('forecast.pv', `${at}.shadeTimes must be a list of at most 6`);
    const times = st.map((w, j) => {
      const wt = `${at}.shadeTimes[${j}]`;
      if (!isObj(w)) throw fail('forecast.pv', `${wt} must be an object`);
      for (const k of Object.keys(w)) if (!TIME_ALLOWED.includes(k)) throw fail('forecast.pv', `${wt}.${k}: unknown setting`);
      for (const k of TIME_KEYS) if (typeof w[k] !== 'string' || !HHMM.test(w[k])) throw fail('forecast.pv', `${wt}.${k} must be a time HH:MM (00:00 to 23:59)`);
      if (w.from >= w.to) throw fail('forecast.pv', `${wt}: from must be before to`);
      return { from: w.from, to: w.to, ...beam(w, wt) };
    });
    sum += a.kWp;
    return {
      name, kWp: a.kWp, tiltDeg: a.tiltDeg, azimuthDeg: a.azimuthDeg,
      ...(times.length ? { shadeTimes: times } : {}), // ponytail: key only when used (empty = absent = [])
      shade: sh.map((w, j) => {
        const wt = `${at}.shade[${j}]`;
        if (!isObj(w)) throw fail('forecast.pv', `${wt} must be an object`);
        for (const k of Object.keys(w)) if (!SHADE_KEYS.includes(k)) throw fail('forecast.pv', `${wt}.${k}: unknown setting`);
        if (!isNum(w.fromAzDeg, 0, 360) || !isNum(w.toAzDeg, 0, 360)) throw fail('forecast.pv', `${wt} directions must be 0 to 360`);
        if (w.fromAzDeg === w.toAzDeg) throw fail('forecast.pv', `${wt}: fromAzDeg and toAzDeg must differ`);
        if (!isNum(w.belowElevDeg, 0, 90)) throw fail('forecast.pv', `${wt}.belowElevDeg must be 0 to 90`);
        return { fromAzDeg: w.fromAzDeg, toAzDeg: w.toAzDeg, belowElevDeg: w.belowElevDeg, ...beam(w, wt) };
      }),
    };
  });
  if (sum > 100) throw fail('forecast.pv', 'pv.arrays: the total of kWp must be at most 100');
  return pv;
}

// body -> full clean settings (missing fields keep the current value), or throws an error with .code
function validForecast(b, cur) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw fail('forecast.body', 'body must be an object');
  const out = {
    enabled: b.enabled === undefined ? cur.enabled : b.enabled,
    provider: b.provider === undefined ? cur.provider : b.provider,
    intervalMin: b.intervalMin === undefined ? cur.intervalMin : b.intervalMin,
    staleAfterMin: b.staleAfterMin === undefined ? cur.staleAfterMin : b.staleAfterMin,
    timeoutMs: b.timeoutMs === undefined ? cur.timeoutMs : b.timeoutMs,
    pv: validPv(b.pv === undefined ? {} : b.pv, cur.pv),
  };
  if (typeof out.enabled !== 'boolean') throw fail('forecast.body', 'enabled must be true or false');
  if (!PROVIDERS.includes(out.provider)) throw fail('forecast.provider', `provider must be ${PROVIDERS.join(' or ')}`);
  const minInterval = out.provider === 'wunderground' ? MIN_INTERVAL_MIN : 15;
  if (!isInt(out.intervalMin, minInterval, 360)) throw fail('forecast.interval', `intervalMin must be ${minInterval} to 360`);
  if (!isInt(out.staleAfterMin, 60, 1440)) throw fail('forecast.interval', 'staleAfterMin must be 60 to 1440');
  if (out.staleAfterMin < out.intervalMin) throw fail('forecast.interval', 'staleAfterMin must be at least intervalMin');
  if (!isInt(out.timeoutMs, 1000, 30000)) throw fail('forecast.interval', 'timeoutMs must be 1000 to 30000');
  return out;
}

// Page skeleton: the notes of both providers are in the HTML (one hidden); status, values and the 5-day table are painted by
// /static/forecast.mjs from GET /api/v1/forecast. The Wunderground key never reaches the page (only status.hasKey).
function page({ settings: s, status }, lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hb = (id) => helpButton(id, T('shell.help'));
  const wu = s.provider === 'wunderground';
  const radio = (id, value, label, on, disabled) => `<p class="field field-inline span-all"><input type="radio" name="provider" id="${id}" value="${value}"${on ? ' checked' : ''}${disabled ? ' disabled' : ''}> <label for="${id}">${esc(label)}</label></p>`;
  const hid = (on) => (on ? '' : ' hidden');
  return shell({
    title: T('forecast.title'), lede: T('forecast.lede'), lang, active: '/forecast',
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="status" data-help="page.weather.forecast"><h2>${esc(T('forecast.status.heading'))}</h2>
<div id="fc-status"></div>
<div class="actions"><button type="button" id="refresh" class="primary">${esc(T('forecast.refresh'))}</button></div></section>
<section class="card" id="provider"><h2>${esc(T('forecast.provider.heading'))}</h2>${hb('forecast.provider')}
<div class="fgrid">${radio('prov-om', 'open-meteo', T('forecast.provider.om'), !wu, false)}
${radio('prov-wu', 'wunderground', T('forecast.provider.wu'), wu, !status.hasKey)}</div>
<p class="hint" id="fc-needkey"${hid(!status.hasKey)}><a href="/wunderground#access">${esc(T('forecast.provider.needKey'))}</a></p>
<div id="fc-om"${hid(!wu)}>
<p class="hint"><strong>${esc(T('forecast.privacy'))}</strong> ${esc(T('forecast.privacy.om'))}</p>
<p class="hint">${esc(T('forecast.attr.pre'))}<a href="https://open-meteo.com/">Open-Meteo.com</a>${esc(T('forecast.attr.post'))}</p></div>
<div id="fc-wu"${hid(wu)}>
<p class="hint"><strong>${esc(T('forecast.privacy'))}</strong> ${esc(T('forecast.privacy.wu'))}</p>
<p class="hint">${esc(T('forecast.attr.wu'))}</p>
<p class="hint" id="fc-quota"></p></div>
<div class="fgrid"><p class="field field-inline span-all"><input type="checkbox" id="enabled"${s.enabled ? ' checked' : ''}> <label for="enabled">${esc(T('forecast.enable'))}</label></p>
${field(T('forecast.interval', { min: wu ? MIN_INTERVAL_MIN : 15 }), `<input type="number" id="interval" min="${wu ? MIN_INTERVAL_MIN : 15}" max="360" value="${esc(s.intervalMin)}">`)}</div>
<p class="hint"><a href="/calendar">${esc(T('forecast.location'))}</a></p>
<div id="fc-pv"${hid(!wu)}><div class="fgrid">
${field(T('forecast.kwp'), `<input type="number" id="kwp" min="0" max="100" step="0.1" value="${esc(s.pv.kWp)}">`)}
${field(T('forecast.pr'), `<input type="number" id="pr" min="0.5" max="1" step="0.01" value="${esc(s.pv.performanceRatio)}">`)}</div>
<p class="hint" id="pv-sum"></p>
<div class="fsec"><h3>${esc(T('forecast.pv.arrays.heading'))} ${hb('forecast.pv')}</h3>
<p class="hint"><strong>${esc(T('forecast.pv.shadeTimes.heading'))}:</strong> ${esc(T('forecast.pv.shadeTimes.hint'))} ${esc(T('forecast.pv.shade.beamHint'))}</p>
<div id="pv-arrays"></div>
<div class="actions plain"><button type="button" id="pv-add">${esc(T('forecast.pv.arrays.add'))}</button></div></div>
<p class="hint">${esc(T('forecast.pv.note'))}</p></div>
<p class="hint" id="fc-pv-off"${hid(wu)}>${esc(T('forecast.pv.omOnly'))}</p>
${fold('common.advanced', `<div class="fgrid">${field(T('forecast.pv.inverter'), `<input type="number" id="inverter" min="0" max="100" step="0.1" value="${esc(s.pv.inverterKw)}">`, T('forecast.pv.inverterHint'))}
${field(T('forecast.stale'), `<input type="number" id="stale" min="60" max="1440" value="${esc(s.staleAfterMin)}">`)}
${field(T('forecast.timeout'), `<input type="number" id="timeout" min="1000" max="30000" value="${esc(s.timeoutMs)}">`)}</div>`, lang)}
<div class="actions"><button type="button" id="save" class="primary">${esc(T('forecast.save'))}</button></div>
<div id="fc-result" aria-live="polite"></div></section>
<section class="card" id="pv-preview" data-help="forecast.pv"${hid(!wu)}><h2>${esc(T('forecast.pv.preview.heading'))}</h2>
<p class="hint">${esc(T('forecast.pv.preview.hint'))}</p>
<div class="fgrid">${field(T('forecast.pv.preview.date'), '<input type="date" id="pv-date">')}
${field(T('forecast.pv.preview.sky'), `<select id="pv-sky"><option value="forecast">${esc(T('forecast.pv.preview.skyForecast'))}</option><option value="clear">${esc(T('forecast.pv.preview.skyClear'))}</option></select>`)}</div>
<div class="actions"><button type="button" id="pv-run">${esc(T('forecast.pv.preview.run'))}</button></div>
<div id="pv-preview-out" aria-live="polite"></div></section>
<section class="card" id="values" data-help="page.weather.forecast"><h2>${esc(T('forecast.values.heading'))}</h2>
<div id="fc-values"></div></section>
<section class="card" id="days" data-help="page.weather.forecast"${hid(false)}><h2>${esc(T('forecast.days.heading'))}</h2>
<div id="fc-days"></div></section>
<script type="module" src="/static/forecast.mjs"></script>`,
  });
}

// ponytail: pv fields stay in the HTML hidden for Wunderground; pv is Open-Meteo only (daily data has no hourly radiation)
function createForecastRoutes({ forecast }) {
  const view = () => ({ settings: forecast.settings(), status: forecast.status(), items: forecast.items });
  return async (req, res, ctx) => {
    const { url, rawBody, json } = ctx;
    if (req.method === 'GET' && url === '/forecast') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(page(view(), i18n.household()));
      return true;
    }
    if (req.method === 'GET' && url === '/api/v1/forecast') { json(view()); return true; }
    if (req.method === 'PUT' && url === '/api/v1/forecast/settings') {
      let clean;
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw fail('forecast.body', 'invalid JSON'); }
        clean = validForecast(b, forecast.settings());
      } catch (err) { json({ error: err.message, code: err.code || 'forecast.body' }, 400); return true; }
      const was = forecast.settings();
      forecast.saveSettings(clean);
      if (clean.enabled && (!was.enabled || was.provider !== clean.provider)) forecast.refresh(); // never throws; not awaited, the page reloads on the next view
      json(view());
      return true;
    }
    // pure what-if for the module fields: validates, computes, never fetches, saves or publishes
    if (req.method === 'POST' && url === '/api/v1/forecast/pv/preview') {
      let out;
      try {
        let b;
        try { b = JSON.parse(rawBody); } catch { throw fail('forecast.preview', 'invalid JSON'); }
        if (!isObj(b)) throw fail('forecast.preview', 'body must be an object');
        const pv = validPv(b.pv === undefined ? {} : b.pv, forecast.settings().pv);
        const loc = forecast.getLocation();
        if (loc.fallback === true) throw fail('forecast.preview', 'no location (set the HCU location or a manual location)');
        if (b.sky !== 'forecast' && b.sky !== 'clear') throw fail('forecast.preview', 'sky must be forecast or clear');
        const m = typeof b.date === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(b.date);
        const dayMs = m && Date.UTC(+m[1], +m[2] - 1, +m[3]);
        if (!m || new Date(dayMs).toISOString().slice(0, 10) !== b.date) throw fail('forecast.preview', 'date must be YYYY-MM-DD');
        const t = localDate(new Date(forecast.now()), loc.timeZoneId);
        const days = Math.round((dayMs - Date.UTC(t.year, t.month - 1, t.day)) / 86400000);
        if (days < -1 || days > 400) throw fail('forecast.preview', 'date must be from yesterday to 400 days ahead');
        out = forecast.pvPreview(pv, { date: b.date, sky: b.sky });
      } catch (err) { json({ error: err.message, code: err.code || 'forecast.preview' }, 400); return true; }
      json(out);
      return true;
    }
    if (req.method === 'POST' && url === '/api/v1/forecast/refresh') {
      await forecast.refresh();
      json(view());
      return true;
    }
    return false;
  };
}

module.exports = { createForecastRoutes, validForecast, validPv };
