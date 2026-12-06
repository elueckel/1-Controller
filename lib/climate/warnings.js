'use strict';

// Warner test run and language-neutral reasons. Pure: no registry, no publish, no arbiter; a test never touches
// the live warner state (every run starts from the warner's INITIAL state).

const Heat = require('./weather/HeatWarning');
const Frost = require('./weather/FrostWarning');
const Storm = require('./weather/StormWarning');
const Stale = require('./weather/StaleDataWarning');

// attrs (alarm entity attrs: triggerKind, triggerValue, triggeredAtMs, triggerSector, triggerHumidityPct, staleInputs) -> {key, p} | null
function reasonOf(kind, a, cfg = {}) {
  if (!a || !a.triggerKind) return null;
  const since = a.triggeredAtMs === undefined ? null : a.triggeredAtMs;
  if (kind === 'heat') {
    if (a.triggerKind === 'current') return { key: 'heat.current', p: { value: a.triggerValue, since, reset: cfg.resetTime } };
    if (a.triggerKind === 'forecastHigh') return { key: 'heat.forecastHigh', p: { value: a.triggerValue, since, reset: cfg.resetTime } };
  }
  if (kind === 'frost') return { key: 'frost.temp', p: { value: a.triggerValue, humidity: a.triggerHumidityPct, since, reset: cfg.resetTempC } };
  if (kind === 'storm') {
    if (a.triggerKind === 'instantGust') return { key: 'storm.gust', p: { value: a.triggerValue, since } };
    if (a.triggerKind === 'live') return { key: 'storm.sector', p: { value: a.triggerValue, sector: a.triggerSector, since } };
    if (a.triggerKind === 'forecastProactive') return { key: 'storm.forecast', p: { value: a.triggerValue, since } };
    if (a.triggerKind === 'staleData') return { key: 'stale.noData', p: { since } };
  }
  if (kind === 'stale') return { key: 'stale.noData', p: { inputs: a.staleInputs || [], since } };
  return null;
}

// input fields (all optional, null = no reading):
//   heat {tempC, forecastHighC}  frost {tempC, humidityPct}  storm {gustKmh, speedAvgKmh, dirDeg, forecastKmh, stale}  stale {ageMin}
function testWarner(kind, cfg, input = {}, { nowMs, tz } = {}) {
  const i = input || {};
  let active; let attrs;
  if (kind === 'heat') {
    const fc = i.forecastHighC === undefined || i.forecastHighC === null ? null : { value: i.forecastHighC, date: Heat.localDateKey(nowMs, tz) };
    const r = Heat.update(cfg, i.tempC ?? null, fc, nowMs, tz, cfg.forecastTriggerFromTime, null);
    active = r.active; attrs = { triggerKind: r.state.triggerKind, triggerValue: r.state.triggerValue, triggeredAtMs: r.state.triggeredAtMs };
  } else if (kind === 'frost') {
    const r = Frost.update(cfg, i.tempC ?? null, i.humidityPct ?? null, nowMs, null);
    active = r.active; attrs = { triggerKind: 'frost', triggerValue: r.state.triggerTempC, triggerHumidityPct: r.state.triggerHumidityPct, triggeredAtMs: r.state.triggeredAtMs };
  } else if (kind === 'storm') {
    const r = Storm.update(cfg, i.gustKmh ?? null, i.speedAvgKmh ?? null, i.dirDeg ?? null, i.forecastKmh ?? null, !!i.stale, nowMs, null);
    active = r.active; attrs = { triggerKind: r.state.triggerKind, triggerValue: r.state.triggerValue, triggerSector: r.state.triggerSector, triggeredAtMs: r.state.triggeredAtMs };
  } else if (kind === 'stale') {
    active = Stale.update(cfg, i.ageMin === undefined || i.ageMin === null ? null : nowMs - i.ageMin * 60000, nowMs).active;
    attrs = { triggerKind: 'staleInputs', triggeredAtMs: nowMs, staleInputs: [] };
  } else throw new Error(`unknown warner ${kind}`);
  return { active, reason: active ? reasonOf(kind, attrs, cfg) : null };
}

const WARN_GROUP = 'event:weather.warning';

// enabled or not: rules with an event trigger on the alarm entity and a push to the weather-warning group
function warnRules(ruleStore, entityId) {
  if (!ruleStore || !entityId) return [];
  return ruleStore.list().filter((x) => (x.triggers || []).some((t) => t.type === 'event' && t.entityId === entityId)
    && (x.branches || []).some((b) => (b.actions || []).some((a) => a.type === 'push' && a.recipientId === WARN_GROUP)));
}

module.exports = { testWarner, reasonOf, WARN_GROUP, warnRules };
