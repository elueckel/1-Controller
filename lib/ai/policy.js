'use strict';

// Pure policy, runs AFTER the validators (validateRule / validatePanel stay the only authority on shape).
const { unlocksExternal, touchesWallbox, ruleList } = require('../panels/model');
const { isWallboxCharge } = require('../connectors/sigenergy/SigenergyConnector');

// Data minimisation (setting ai.minimise): each feature declares the highest level of house data it needs.
const LEVELS = ['names', 'states', 'log'];
const FEATURE_LEVEL = { generate: 'names', ping: 'names', test: 'names', summary: 'names', review: 'names', explainSim: 'states', explainLog: 'log', insights: 'log', chat: 'names' };
const levelAllows = (cfg, feature) => LEVELS.indexOf((cfg && cfg.minimise) || 'names') >= LEVELS.indexOf(FEATURE_LEVEL[feature] || 'names');

// caps on what an answer may contain
const MAX_SCENARIOS = 10;
const MAX_FINDINGS = 10;
const MAX_PATCH_OPS = 10;
const MAX_ANSWER = 32 * 1024;

const DENIED_ACTIONS = ['lock', 'email'];
const DENIED_TRIGGERS = ['webhook'];

const bounds = (state) => [
  state && state.attrs && state.attrs.minTemperature != null ? Number(state.attrs.minTemperature) : 5,
  state && state.attrs && state.attrs.maxTemperature != null ? Number(state.attrs.maxTemperature) : 30,
];

// tightest bounds of an entity or of a group's members
function setpointBounds(id, { registry, groups }) {
  const g = !registry.get(id) && groups && groups.get(id);
  const ids = g ? g.members : [id];
  return ids.reduce(([lo, hi], m) => { const [a, b] = bounds(registry.getState(m)); return [Math.max(lo, a), Math.min(hi, b)]; }, [5, 30]);
}

function checkRule(rule, kind, deps) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!rule || typeof rule !== 'object') return errors;
  if (String(rule.name || '').length > 80) err('name', 'name is longer than 80 characters');
  if (String(rule.note || '').length > 300) err('note', 'note is longer than 300 characters');
  const triggers = Array.isArray(rule.triggers) ? rule.triggers : [];
  if (kind === 'scene' && !(triggers.length === 1 && triggers[0] && triggers[0].type === 'manual' && Object.keys(triggers[0]).length === 1)) err('triggers', 'a scene must have exactly one manual trigger');
  triggers.forEach((t, i) => {
    if (!t) return;
    if (DENIED_TRIGGERS.includes(t.type)) err(`triggers[${i}].type`, `${t.type} triggers are not allowed in AI drafts`);
    if (t.type === 'time' && t.mode === 'interval' && !(Number(t.everyMin) >= 5)) err(`triggers[${i}].everyMin`, 'everyMin must be at least 5');
  });
  (rule.branches || []).forEach((b, bi) => ((b && b.actions) || []).forEach((a, ai) => {
    if (!a || typeof a !== 'object') return;
    const p = `branches[${bi}].actions[${ai}]`;
    if (DENIED_ACTIONS.includes(a.type)) err(`${p}.type`, `${a.type} actions are not allowed in AI drafts`);
    if (a.type === 'switch' && typeof a.entityId === 'string') {
      const g = !deps.registry.get(a.entityId) && deps.groups && deps.groups.get(a.entityId);
      if ((g ? g.members : [a.entityId]).some((id) => isWallboxCharge(deps.registry.get(id)))) err(`${p}.entityId`, 'wallbox start/stop is not allowed in AI drafts');
    }
    if (a.type === 'heating' && typeof a.entityId === 'string') {
      const [lo, hi] = setpointBounds(a.entityId, deps);
      if (Number(a.setPoint) < lo || Number(a.setPoint) > hi) err(`${p}.setPoint`, `setPoint must be within ${lo}-${hi} for this target`);
    }
    if (a.type === 'variable' && String(a.varId).startsWith('climate-pause-')) err(`${p}.varId`, 'climate pause variables may not be set by AI drafts');
    if (a.type === 'message' && String(a.text || '').length > 300) err(`${p}.text`, 'text is longer than 300 characters');
    if (a.type === 'push') for (const k of ['title', 'body']) if (String(a[k] || '').length > 300) err(`${p}.${k}`, `${k} is longer than 300 characters`);
  }));
  return errors;
}

function checkPanel(panel, deps) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!panel) return errors;
  const each = (list, key) => (Array.isArray(list) ? list : []).forEach((t, i) => {
    if (!t || typeof t !== 'object') return;
    const p = `${key}[${i}]`;
    const l = t.link || {};
    if (String(t.label || '').length > 40) err(`${p}.label`, 'label is longer than 40 characters');
    const e = l.entityId && deps.registry.get(l.entityId);
    if (e && e.capability === 'lock') err(`${p}.link.entityId`, 'tiles may not link to a lock');
    if (e && l.type === 'fixed' && e.capability === 'setpoint') {
      const [lo, hi] = bounds(deps.registry.getState(e.id));
      if (l.value < lo || l.value > hi) err(`${p}.link.value`, `value must be within ${lo}-${hi} for this entity`);
    }
    if (isWallboxCharge(e)) err(`${p}.link.entityId`, 'tiles may not link to the wallbox');
    const r = l.type === 'scene' ? deps.ruleStore.get(l.ruleId) : null;
    if (r && unlocksExternal(r, ruleList(deps.ruleStore))) err(`${p}.link.ruleId`, 'a scene that unlocks may not be linked');
    if (r && touchesWallbox(r, ruleList(deps.ruleStore), deps.registry, deps.groups)) err(`${p}.link.ruleId`, 'a scene that switches the wallbox may not be linked');
  });
  each(panel.values, 'values');
  each(panel.tiles, 'tiles');
  return errors;
}

module.exports = { DENIED_ACTIONS, DENIED_TRIGGERS, LEVELS, FEATURE_LEVEL, levelAllows, MAX_SCENARIOS, MAX_FINDINGS, MAX_PATCH_OPS, MAX_ANSWER, checkRule, checkPanel };
