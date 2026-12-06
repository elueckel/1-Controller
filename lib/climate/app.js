'use strict';

// Climate as the user app sees it. The payload carries zone ids but no entity ids, no rule ids and no pause
// variable ids; rule NAMES appear in the explanation text only.

const { canSee, heatingOf } = require('../panels/model');
const { hhmm } = require('../core/time');
const i18n = require('../core/i18n');
const { climateText } = require('./text');

const MODES = ['comfort', 'eco', 'away'];
const STEP = 0.5;
const t1 = (n, lang) => `${i18n.fmtNumber(lang, Math.round(n * 10) / 10, 1).replace('-', '−')} °C`;
const LEVEL_DECISIONS = new Set(['schedule', 'mode', 'presence']);

function createClimateApp(climate) {
  const tz = () => climate.calendar.timeZone();

  const allowed = (role) => canSee(role, climate.settings().visibleTo);
  const zonesFor = (role) => (allowed(role) ? climate.zonesView().filter((z) => canSee(role, z.visibleTo)) : []);
  const canControl = (role, scopes) => role !== 'guest' && (!scopes || scopes.includes('control'));

  // lang is optional (defaults to the household language); the user API passes the signed-in user's language
  function zoneOut(z, lang = i18n.household()) {
    const T = (k, p) => i18n.t(lang, k, p);
    const reg = climate.registry;
    const live = z.setpointEntityIds.map((id) => ({ e: reg.get(id), st: reg.getState(id) }))
      .filter((x) => x.e && x.e.present && x.st && x.st.available !== false);
    const attrs = live.length ? live[0].st.attrs || {} : {};
    const cur = climate.read(z.temperatureEntityId) ?? (typeof attrs.actualTemperature === 'number' ? attrs.actualTemperature : null);
    const setNow = live.length && typeof live[0].st.value === 'number' ? live[0].st.value : null;
    const target = z.decision === 'manual' ? setNow : (z.target ?? setNow);
    const status = LEVEL_DECISIONS.has(z.decision) ? z.level : (z.decision || 'unavailable');
    const heating = live.some((x) => heatingOf(x.e, x.st, reg)); // same definition as the panel flame (group valve or open room valve)
    let statusText = climateText(z.why, lang, tz()); // code -> text in the viewer's language
    let explain = null;
    if (status === 'unavailable') statusText = T('climate.app.unavailable');
    else if (status === 'paused') {
      const p = z.pause || {};
      statusText = T('climate.app.pausedSince', { time: hhmm(p.sinceMs, tz()) });
      explain = {
        title: T('climate.app.explain.title', { zone: z.name }),
        text: T('climate.app.explain.text', { zone: z.name, rule: p.ruleName ? T('climate.app.explain.ruleNamed', { rule: p.ruleName }) : T('climate.app.explain.ruleAny'), time: hhmm(p.sinceMs, tz()), note: p.note ? ` ${p.note}` : '' }),
      };
    }
    return { id: z.id, name: z.name, nowText: cur === null ? '' : t1(cur, lang), target, setNow, // setNow = the thermostat's real value (the app shows it in dry run, where target is only the computed value)
      min: Number.isFinite(attrs.minTemperature) ? attrs.minTemperature : 5,
      max: Number.isFinite(attrs.maxTemperature) ? attrs.maxTemperature : 30, step: STEP, heating, status, statusText, explain, canResume: status === 'manual' };
  }

  function payload(role, scopes, lang = i18n.household()) {
    const s = climate.settings();
    const zones = zonesFor(role).map((z) => zoneOut(z, lang));
    const n = zones.filter((z) => z.heating).length;
    const out = climate.read(s.inputs.outdoorTemperature);
    return {
      mode: s.mode, modes: MODES, canControl: canControl(role, scopes),
      outdoorText: out === null ? null : `${i18n.fmtNumber(lang, Math.round(out)).replace('-', '−')} °C`,
      summary: n ? i18n.tn(lang, 'climate.app.summary.on', n) : i18n.t(lang, 'climate.app.summary.off'),
      dryRun: !s.enabled, zones,
    };
  }

  // value must sit on the 0.5 step inside the thermostat's own limits
  function checkTarget(z, value, lang = i18n.household()) {
    const o = zoneOut(z, lang);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < o.min || value > o.max || Math.abs(value * 2 - Math.round(value * 2)) > 1e-9) {
      return i18n.t(lang, 'climate.app.checkTarget', { min: i18n.fmtNumber(lang, o.min), max: i18n.fmtNumber(lang, o.max), step: i18n.fmtNumber(lang, STEP) });
    }
    return null;
  }

  return { MODES, allowed, zonesFor, canControl, payload, checkTarget, hasZones: (role) => zonesFor(role).length > 0 };
}

module.exports = { createClimateApp, MODES };
