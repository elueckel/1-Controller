'use strict';

const { shell, esc, helpButton, field, fold, emptyState } = require('../../web/adminShell');
const { crud } = require('../../web/coreApi');
const i18n = require('../../core/i18n');
const chart = require('../../history/chart');
const { statusText, LIMITS } = require('./appliances');
const { formatDuration, START_THRESHOLD_W, MAX_DURATION_MS } = require('./Calibration');

const PREFIX = '/api/v1/appliances';

const num = (v, what) => {
  if (v === undefined || v === null || v === '') return undefined; // the store applies the default
  if (!Number.isFinite(Number(v))) throw new Error(`${what} must be a number`);
  return Number(v);
};

const validAppliance = (b) => {
  if (typeof b.name !== 'string' || !b.name.trim()) throw new Error('name is required');
  if (typeof b.powerEntityId !== 'string' || !b.powerEntityId) throw new Error('powerEntityId is required');
  return {
    name: b.name.trim(), powerEntityId: b.powerEntityId,
    powerThresholdW: num(b.powerThresholdW, 'powerThresholdW'),
    minRuntimeMinutes: num(b.minRuntimeMinutes, 'minRuntimeMinutes'),
    finishDelayMinutes: num(b.finishDelayMinutes, 'finishDelayMinutes'),
  };
};

// Pages: list (/appliances) and wizard (/appliances?id=). Both are rendered here; /static/appliances.mjs only handles clicks.
const T0 = (lang) => (k, p) => i18n.t(lang, k, p);
const idLink = (id) => `/appliances?id=${encodeURIComponent(id)}`;

function listPage(items, powerEntities, lang) {
  const T = T0(lang);
  const hb = (id) => helpButton(id, T('shell.help'));
  const thr = (cls, label, hint, lim, step, val) => field(T(label), `<input type="number" class="${cls}" min="${lim.min}" max="${lim.max}" step="${step}" value="${esc(val)}">`, T(hint));
  const row = (a) => `<div class="ac-app" data-id="${esc(a.id)}" data-name="${esc(a.name)}" data-power="${esc(a.powerEntityId)}">
<h3>${esc(a.name)}</h3>
<p><strong>${esc(statusText(a, lang))}</strong></p>
<div class="actions plain"><a href="${esc(idLink(a.id))}">${esc(T(a.status === 'new' ? 'appliances.setup' : 'appliances.recalibrate'))}</a> <a href="/push">${esc(T('appliances.notify.link'))}</a></div>
${fold('common.advanced', `<div class="fgrid">
${thr('a-thr', 'appliances.thr', 'appliances.thr.hint', LIMITS.powerThresholdW, 0.5, a.powerThresholdW)}
${thr('a-min', 'appliances.min', 'appliances.min.hint', LIMITS.minRuntimeMinutes, 1, a.minRuntimeMinutes)}
${thr('a-delay', 'appliances.delay', 'appliances.delay.hint', LIMITS.finishDelayMinutes, 1, a.finishDelayMinutes)}</div>
<div class="actions"><button type="button" class="primary" data-act="save">${esc(T('appliances.save'))}</button>
<button type="button" data-act="reset">${esc(T('appliances.reset'))}</button>
<button type="button" data-act="delete">${esc(T('appliances.remove'))}</button></div>`, lang)}
</div>`;
  const opts = powerEntities.map((e) => `<option value="${esc(e.id)}">${esc((e.room ? `${e.room} / ` : '') + (e.alias || e.name))}</option>`).join('');
  return shell({
    title: T('appliances.title'), lede: T('appliances.lede'), lang, active: '/quick', help: 'page.devices.appliances', css: chart.CHART_STYLE,
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="add-card"><h2>${esc(T('appliances.add.heading'))}</h2>${hb('page.devices.appliances')}
${powerEntities.length ? `<div class="fgrid">
${field(T('appliances.add.name'), '<input type="text" id="add-name" maxlength="80">')}
${field(T('appliances.add.power'), `<select id="add-power">${opts}</select>`, T('appliances.add.power.hint'))}</div>
<div class="actions"><button type="button" id="add" class="primary">${esc(T('appliances.add.button'))}</button></div>` : `<p class="hint">${esc(T('appliances.add.noPower'))}</p>`}
</section>
<section class="card" id="list"><h2>${esc(T('appliances.list.heading'))}</h2>${hb('appliances.stages')}
${items.length ? items.map(row).join('\n') : emptyState({ what: T('appliances.list.empty') })}
</section>
<script type="module" src="/static/appliances.mjs"></script>`,
  });
}

function wizardPage(a, cal, samples, tz, lang) {
  const T = T0(lang);
  const hb = (id) => helpButton(id, T('shell.help'));
  const res = cal && cal.result;
  const btn = (act, key, primary) => `<button type="button"${primary ? ' class="primary"' : ''} data-act="${act}">${esc(T(key))}</button>`;
  const w = (v) => (typeof v === 'number' ? `${Math.round(v * 10) / 10} W` : '-');
  const mins = (m) => formatDuration(m * 60000);
  const fieldsFor = (s) => `<div class="fgrid">
${field(T('appliances.thr'), `<input type="number" id="w-thr" min="${LIMITS.powerThresholdW.min}" max="${LIMITS.powerThresholdW.max}" step="0.5" value="${esc(s.powerThresholdW)}">`, T('appliances.thr.hint'))}
${field(T('appliances.min'), `<input type="number" id="w-min" min="${LIMITS.minRuntimeMinutes.min}" max="${LIMITS.minRuntimeMinutes.max}" step="1" value="${esc(s.minRuntimeMinutes)}">`, T('appliances.min.hint'))}
${field(T('appliances.delay'), `<input type="number" id="w-delay" min="${LIMITS.finishDelayMinutes.min}" max="${LIMITS.finishDelayMinutes.max}" step="1" value="${esc(s.finishDelayMinutes)}">`, T('appliances.delay.hint'))}</div>`;
  let curve = '';
  if (samples.length >= 2) {
    const from = samples[0].t / 1000;
    const to = Math.max(samples[samples.length - 1].t / 1000, from + 60);
    const pt = (t, v) => ({ t, av: v, mn: v, mx: v });
    const series = [{ label: T('appliances.wiz.power'), unit: 'W', points: samples.map((s) => pt(s.t / 1000, s.w)) }];
    if (res) series.push({ label: T('appliances.wiz.threshold'), unit: 'W', points: [pt(from, res.suggestion.powerThresholdW), pt(to, res.suggestion.powerThresholdW)] });
    curve = `<div class="ac-curve">${chart.chart(series, { fromSec: from, toSec: to, timeZone: tz, fallbackLabel: T('appliances.wiz.power') })}</div>`;
  }
  let inner;
  let recording = false;
  if (!cal) {
    inner = `<ol><li>${esc(T('appliances.wiz.step1'))}</li><li>${esc(T('appliances.wiz.step2'))}</li><li>${esc(T('appliances.wiz.step3'))}</li></ol>
<div class="actions">${btn('start', 'appliances.wiz.start', true)}${btn('defaults', 'appliances.wiz.defaults')}</div>`;
  } else if (!cal.hasResult && !cal.started) {
    recording = true;
    inner = `<p><strong>${esc(T('appliances.wiz.waiting', { w: START_THRESHOLD_W }))}</strong></p>
<p>${esc(T('appliances.wiz.now', { w: w(a.powerW) }))}</p><p class="hint">${esc(T('appliances.wiz.waitLeft', { left: formatDuration(cal.waitRemainingMs) }))}</p>
${curve}<div class="actions">${btn('cancel', 'appliances.wiz.cancel')}</div>`;
  } else if (!cal.hasResult) {
    recording = true;
    inner = `<p><strong>${esc(T('appliances.wiz.recording'))}</strong></p>
<p>${esc(T('appliances.wiz.now', { w: w(a.powerW) }))}</p>
<p class="hint">${esc(T('appliances.wiz.elapsed', { elapsed: formatDuration(MAX_DURATION_MS - cal.remainingMs) }))} ${esc(T('appliances.wiz.left', { left: formatDuration(cal.remainingMs) }))}</p>
${curve}<div class="actions">${btn('evaluate', 'appliances.wiz.evaluate', true)}${btn('cancel', 'appliances.wiz.cancel')}</div>`;
  } else if (!res) {
    inner = `<p><strong>${esc(T('appliances.wiz.nothing'))}</strong></p>
<p>${esc(T(`appliances.cal.reason.${cal.reason}`))}. ${esc(T('appliances.wiz.nothing.text'))}</p>
${curve}<div class="actions">${btn('start', 'appliances.wiz.restart', true)}${btn('cancel', 'appliances.wiz.cancel')}</div>`;
  } else {
    inner = `<p><strong>${esc(T('appliances.wiz.suggestion'))}</strong></p>
<ul><li>${esc(T('appliances.wiz.idle', { v: w(res.idlePowerW) }))}</li>
<li>${esc(T('appliances.wiz.pause', { v: mins(res.longestPauseMinutes) }))}</li>
<li>${esc(T('appliances.wiz.runtime', { v: mins(res.runtimeMinutes) }))}</li>
<li>${esc(T('appliances.wiz.duration', { v: mins(res.durationMinutes) }))}</li></ul>
${curve}${fieldsFor(res.suggestion)}
<div class="actions">${btn('apply', 'appliances.wiz.apply', true)}${btn('cancel', 'appliances.wiz.cancel')}</div>`;
  }
  return shell({
    title: T('appliances.title'), lede: T('appliances.lede'), lang, active: '/quick', help: 'page.devices.appliances', css: chart.CHART_STYLE,
    body: `<p id="msg" role="status" aria-live="polite"></p>
<section class="card" id="wizard" data-id="${esc(a.id)}"${recording ? ' data-recording="1"' : ''}><h2>${esc(T('appliances.wiz.heading', { name: a.name }))}</h2>${hb('appliances.calibration')}
${inner}
<p class="hint">${esc(T('appliances.wiz.hint'))}</p>
<p><a href="/appliances">${esc(T('appliances.wiz.back'))}</a></p>
</section>
<script type="module" src="/static/appliances.mjs"></script>`,
  });
}

function notFoundPage(lang) {
  const T = T0(lang);
  return shell({
    title: T('appliances.title'), lede: T('appliances.lede'), lang, active: '/quick', help: 'page.devices.appliances',
    body: `<section class="card"><h2>${esc(T('appliances.notFound'))}</h2>${helpButton('page.devices.appliances', T('shell.help'))}
<p><a href="/appliances">${esc(T('appliances.wiz.back'))}</a></p></section>`,
  });
}

function createDerivedRoutes({ appliances, tz = () => 'UTC' }) {
  const crudRoute = crud(PREFIX, appliances, validAppliance);
  return async (req, res, ctx) => {
    const { url, rawBody, json } = ctx;
    if (req.method === 'GET' && url === '/appliances') {
      const lang = i18n.household();
      const id = ctx.params && ctx.params.get('id');
      const a = id ? appliances.get(id) : null;
      const power = appliances.registry.list().filter((e) => e.capability === 'power' && e.present);
      res.writeHead(id && !a ? 404 : 200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(id ? (a ? wizardPage(a, a.calibration, appliances.curve(id), tz(), lang) : notFoundPage(lang)) : listPage(appliances.list(), power, lang));
      return true;
    }
    const m = req.method === 'POST' && new RegExp(`^${PREFIX}/([^/]+)/(calibration/(start|evaluate|apply|cancel)|reset)$`).exec(url);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const a = appliances.get(id);
      if (!a) { json({ error: 'not found' }, 404); return true; }
      try {
        if (m[2] === 'reset') appliances.reset(id);
        else if (m[3] === 'start') appliances.startCalibration(id);
        else if (m[3] === 'evaluate') appliances.evaluateCalibration(id);
        else if (m[3] === 'cancel') appliances.cancelCalibration(id);
        else {
          let b = {};
          try { b = rawBody ? JSON.parse(rawBody) : {}; } catch { json({ error: 'invalid JSON' }, 400); return true; }
          const s = (a.calibration && a.calibration.result && a.calibration.result.suggestion) || {};
          // num() throws on a non-number (400) instead of silently keeping the old value
          appliances.applyCalibration(id, {
            powerThresholdW: num(b.powerThresholdW, 'powerThresholdW') ?? s.powerThresholdW,
            minRuntimeMinutes: num(b.minRuntimeMinutes, 'minRuntimeMinutes') ?? s.minRuntimeMinutes,
            finishDelayMinutes: num(b.finishDelayMinutes, 'finishDelayMinutes') ?? s.finishDelayMinutes,
          });
        }
        json(appliances.get(id));
      } catch (err) {
        json({ error: err.message }, 400);
      }
      return true;
    }
    return crudRoute(req, res, ctx);
  };
}

module.exports = { createDerivedRoutes };
