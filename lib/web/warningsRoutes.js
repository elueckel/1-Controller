'use strict';

// Admin page /warnings and its API: the four weather warnings (heat, frost, storm, stale data).
// Dry run by nature: a warning only sets an alarm entity; nothing here writes to a device, publishes or calls the arbiter.
// "Test with a value" runs the pure testWarner; "reset" clears the warner state in Climate; the notify rule is made by
// POST /api/v1/webpush/templates/weather.warning (pushRoutes.js, always disabled). The per-warning `notify` flag (default off) is the
// built-in alternative, sent by Climate only while no enabled rule covers the warning (lib/climate/climate.js _warnNotify). Admin port only; no secrets involved.
const i18n = require('../core/i18n');
const { shell, esc, icon, helpButton } = require('./adminShell');
const { RANGES, INPUTS, sourceGroups } = require('../climate/signals');
const { testWarner, reasonOf, warnRules } = require('../climate/warnings');

const KINDS = ['heat', 'frost', 'storm', 'stale'];
// inputs each warning reads (stale watches every chosen input)
const NEED = { heat: ['outdoorTemperature'], frost: ['outdoorTemperature', 'outdoorHumidity'], storm: ['windSpeed', 'windGust', 'windDirection'], stale: Object.keys(INPUTS) };
// fields that exist in the settings but do nothing (watchdogThresholdMin is only used as the start-up wait; not offered on the page)
const HIDDEN = new Set(['watchdogThresholdMin']);
const EXTRA_RANGES = { 'warners.storm.averageWindowMinutes': [1, 120] };

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

// test input: numbers only (or null = no reading); storm.stale is a boolean
const INPUT_FIELDS = { heat: ['tempC', 'forecastHighC'], frost: ['tempC', 'humidityPct'], storm: ['gustKmh', 'speedAvgKmh', 'dirDeg', 'forecastKmh'], stale: ['ageMin'] };
function cleanInput(kind, b) {
  if (!isObj(b)) throw new Error('input must be an object');
  const out = {};
  for (const k of Object.keys(b)) if (!INPUT_FIELDS[kind].includes(k) && !(kind === 'storm' && k === 'stale')) throw new Error(`input.${k}: unknown field`);
  for (const k of INPUT_FIELDS[kind]) {
    if (b[k] === undefined || b[k] === null || b[k] === '') continue;
    if (typeof b[k] !== 'number' || !Number.isFinite(b[k]) || Math.abs(b[k]) > 1e4) throw new Error(`input.${k} must be a number`);
    out[k] = b[k];
  }
  if (kind === 'storm' && b.stale !== undefined) { if (typeof b.stale !== 'boolean') throw new Error('input.stale must be true or false'); out.stale = b.stale; }
  return out;
}

function warningsPage(lang) {
  const T = (k, p) => i18n.t(lang, k, p);
  const testBlock = `<h3>${esc(T('warnings.test.heading'))}</h3>${helpButton('warnings.test', T('shell.help'))}
<p class="hint">${esc(T('warnings.test.intro'))}</p>
<div class="fgrid" data-test-form></div>
<div class="actions"><button type="button" data-act="test">${esc(T('warnings.test.button'))}</button></div>
<p data-test-result role="status" aria-live="polite"></p>`; // the stale warning has no test: its only number (thresholdMin) is not offered in the form
  // each card folds (details/summary, static summary + live status chip); the help button sits in the body, a button in <summary> would toggle it
  const card = (kind, help) => `<section class="card" id="w-${kind}" data-kind="${kind}"${help === 'page.weather.warnings' ? ` data-help="${help}"` : ''}><details data-fold class="w-fold"><summary><h2>${esc(T(`warnings.${kind}.title`))}</h2><span class="badge off" data-chip></span></summary>
<p class="hint">${esc(T(`warnings.${kind}.intro`))}${help === 'page.weather.warnings' ? '' : ` ${helpButton(help, T('shell.help'))}`}</p>
<p class="ac-status info" data-badge>${icon('info')}<span data-badge-text></span></p>
<p data-reason></p>
<div class="fgrid" data-form></div>
<div class="fgrid" data-sources></div>
<div class="actions"><button type="button" class="primary" data-act="save">${esc(T('common.save'))}</button><button type="button" data-act="reset" hidden>${esc(T('warnings.reset.button'))}</button><button type="button" data-act="notify" disabled>${esc(T('warnings.notify.button'))}</button></div>
<p class="hint" data-reset-hint hidden>${esc(T('warnings.reset.hint'))} ${helpButton('warnings.reset', T('shell.help'))}</p>
<p class="hint">${esc(T('warnings.notify.hint'))} ${helpButton('warnings.notify', T('shell.help'))}</p>
<p data-msg role="status" aria-live="polite"></p>
<p data-notify-msg role="status" aria-live="polite"></p>
${kind === 'stale' ? '' : testBlock}</details></section>`;
  return shell({
    title: T('warnings.title'), lede: T('warnings.lede'), lang, active: '/warnings',
    body: `${card('heat', 'warnings.heat')}
${card('frost', 'warnings.frost')}
${card('storm', 'warnings.storm')}
${card('stale', 'page.weather.warnings')}
<p class="hint">${esc(T('warnings.disclaimer'))}</p>
<script type="module" src="/static/warnings.mjs"></script>`,
  });
}

function createWarningsRoutes({ climate, registry, ruleStore, getForecastStatus }) {
  const tz = () => climate.calendar.timeZone();

  const alarmId = (kind) => registry.idFor('climate', 'signals', 0, `warning.${kind}`);

  // the notify rule made from the template: an event trigger on this alarm entity and a push to the event group
  const notifyRule = (kind) => {
    const id = alarmId(kind);
    if (!id) return null;
    const list = warnRules(ruleStore, id);
    const r = list.find((x) => x.enabled === true) || list[0];
    return r ? { exists: true, enabled: r.enabled === true, ruleId: r.id } : { exists: false, enabled: false };
  };

  // live options per input, grouped by source; a source without entities is "not set up" (the page links to its page)
  const inputView = (settings, key) => ({ key, selected: settings.inputs[key] || null, groups: sourceGroups(registry, key, i18n.household()) });

  const rangesOf = (kind) => Object.fromEntries(Object.entries({ ...RANGES, ...EXTRA_RANGES }).filter(([p]) => p.startsWith(`warners.${kind}.`)).map(([p, r]) => [p.split('.')[2], r]));

  const view = (kind) => {
    const s = climate.settings();
    const cfg = Object.fromEntries(Object.entries(s.warners[kind]).filter(([k]) => !HIDDEN.has(k)));
    const item = climate.signals().find((x) => x.field === `warning.${kind}`);
    const missing = ((climate.needs().find((n) => n.feature === kind) || {}).missing) || (kind === 'stale' && !Object.values(s.inputs).some(Boolean) ? ['any'] : []);
    const triggered = Boolean(item && item.value === true);
    const hasData = Boolean(item && item.value !== null && item.available !== false);
    const state = !cfg.enabled ? 'off' : triggered ? 'triggered' : 'watching';
    const available = cfg.enabled ? hasData : missing.length === 0;
    let reason = null;
    if (triggered) reason = reasonOf(kind, item.attrs, cfg);
    else if (cfg.enabled && !hasData) reason = { key: 'noData', p: {} };
    return {
      kind, config: cfg, ranges: rangesOf(kind), state, available, reason,
      since: triggered && item.attrs ? item.attrs.triggeredAtMs || null : null,
      canReset: kind !== 'stale',
      alarmEntityId: alarmId(kind), notifyRule: notifyRule(kind),
      forecastActive: getForecastStatus ? Boolean((getForecastStatus() || {}).active) : true, // the heat form disables its forecast fields while the forecast is off
      inputs: kind === 'stale' ? [] : NEED[kind].map((k) => inputView(s, k)),
    };
  };

  return async (req, res, { url, rawBody, json }) => {
    const m = req.method;
    if (m === 'GET' && url === '/warnings') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(warningsPage(i18n.household()));
      return true;
    }
    if (m === 'GET' && url === '/api/v1/weather/warnings') { json({ timeZone: tz(), warnings: KINDS.map(view) }); return true; }
    const r = /^\/api\/v1\/weather\/warnings\/([a-z]+)(?:\/(test|reset))?$/.exec(url);
    if (!r) return false;
    const [, kind, action] = r;
    if (!KINDS.includes(kind)) { json({ error: 'unknown warning' }, 404); return true; }
    const body = () => { try { return JSON.parse(rawBody); } catch { return undefined; } };

    if (m === 'GET' && !action) { json(view(kind)); return true; }

    if (m === 'PUT' && !action) {
      const b = body();
      if (!isObj(b)) { json({ error: 'body must be an object' }, 400); return true; }
      let clamped;
      try { clamped = climate.saveSettings({ warners: { [kind]: b } }).clamped; } catch (err) { json({ error: err.message, code: 'warnings.invalid' }, 400); return true; }
      json({ warner: view(kind), clamped });
      return true;
    }

    if (m === 'POST' && action === 'test') {
      const b = body();
      let input;
      try { input = cleanInput(kind, isObj(b) ? b.input : undefined); } catch (err) { json({ error: err.message, code: 'warnings.invalid' }, 400); return true; }
      // pure: reads the stored settings, touches no registry, publish or arbiter; a test never changes the live warner
      const out = testWarner(kind, climate.settings().warners[kind], input, { nowMs: Date.now(), tz: tz() });
      json({ active: out.active, reason: out.reason });
      return true;
    }

    if (m === 'POST' && action === 'reset') {
      if (kind === 'stale') { json({ error: 'this warning has no reset: it ends when the data is fresh again', code: 'warnings.notTriggered' }, 409); return true; }
      const out = climate.resetWarner(kind);
      if (!out.ok) { json({ error: 'the warning is not triggered', code: 'warnings.notTriggered' }, 409); return true; }
      json({ warner: view(kind), triggeredAgain: out.active });
      return true;
    }
    return false;
  };
}

module.exports = { createWarningsRoutes, warningsPage };
