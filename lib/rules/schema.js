'use strict';

// Validates and normalises a v2 rule against the live registry/variables/groups/
// calendar/notify. Returns every problem at once so the UI can mark all of them.

const { isWallboxCharge } = require('../connectors/sigenergy/SigenergyConnector');
const { unlocks, readsPresence } = require('../panels/model');

const SCHEMA_VERSION = 2;
// Must equal the keys of ACTIONS in the runtime (slice 3c).
const ACTION_TYPES = ['switch', 'dim', 'shutter', 'slats', 'variable', 'wait', 'message', 'push', 'email', 'heating', 'lock', 'color', 'colorTemperature', 'hueScene'];
const OPS = ['<', '<=', '>', '>=', '=', '!='];
const TRIGGER_TYPES = ['time', 'astro', 'event', 'keypress', 'manual', 'webhook'];
const TIME_MODES = ['daily', 'interval', 'once', 'yearly', 'monthly'];
const KEY_EVENTS = ['KEY_PRESS_SHORT', 'KEY_PRESS_LONG_START', 'KEY_PRESS_LONG', 'KEY_PRESS_LONG_STOP'];
const CONDITION_KINDS = ['device', 'time', 'variable', 'weekday', 'holiday', 'calendarEvent', 'sunPosition', 'season', 'group', 'keypress'];
const HOLIDAY_CHECKS = ['today', 'tomorrow', 'bridge', 'bridgeTomorrow', 'notToday', 'notTomorrow', 'notBridge', 'notBridgeTomorrow', 'school', 'schoolTomorrow', 'notSchool', 'notSchoolTomorrow'];
const EVENT_CHECKS = ['today', 'tomorrow', 'notToday', 'notTomorrow'];
const SEASONS = ['spring', 'summer', 'autumn', 'winter'];
// capabilities an action may target
const ACTION_CAPS = { switch: ['switch', 'dimmer', 'colour'], dim: ['dimmer', 'colour'], shutter: ['shutter'], slats: ['shutter'], heating: ['setpoint'], lock: ['lock'], color: ['colour'], colorTemperature: ['colour'], hueScene: ['scene'] };
// optional fade time in seconds (0-60, tenths) on the lamp/scene actions; the runtime passes it as transitionMs
const TRANSITION_TYPES = ['switch', 'dim', 'color', 'colorTemperature', 'hueScene'];

// size caps: a rule is a small hand-written thing, anything bigger is a mistake or an attack
const MAX = { name: 120, text: 2000, id: 200, triggers: 20, branches: 20, conditions: 40, actions: 40, list: 20, delayS: 86400 };
// the only keys an action keeps on save; anything else (a hidden groupId, planted fields) is dropped. Every type also keeps type, label, delayS.
const ACTION_KEYS = {
  switch: ['entityId', 'on', 'onForMin', 'onForS', 'recheck', 'transitionS'], dim: ['entityId', 'level', 'onForMin', 'onForS', 'recheck', 'transitionS'], shutter: ['entityId', 'level', 'slatsLevel'],
  slats: ['entityId', 'level', 'shutterLevel'], variable: ['varId', 'value'], wait: [], message: ['text', 'userMessage'],
  push: ['recipientType', 'recipientId', 'title', 'body', 'temporary'], email: ['to', 'subject', 'body'], heating: ['entityId', 'setPoint'],
  lock: ['entityId', 'targetLockState'], color: ['entityId', 'hue', 'saturationLevel', 'dimLevel', 'transitionS'], colorTemperature: ['entityId', 'value', 'dimLevel', 'transitionS'], hueScene: ['entityId', 'transitionS', 'perLamp'],
};
const pick = (a) => {
  if (!isObj(a) || typeof a.type !== 'string' || !Object.hasOwn(ACTION_KEYS, a.type)) return a;
  const out = {};
  for (const k of ['type', 'label', 'delayS', ...ACTION_KEYS[a.type]]) if (Object.hasOwn(a, k)) out[k] = a[k];
  return out;
};
const TEXT_KEYS = ['note', 'message', 'text', 'title', 'body', 'subject'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// numbers or numeric strings (the form sends strings); never booleans, arrays or whitespace
const isNum = (v) => (typeof v === 'number' || (typeof v === 'string' && v.trim() !== '')) && Number.isFinite(Number(v));
const inRange = (v, lo, hi = Infinity) => isNum(v) && Number(v) >= lo && Number(v) <= hi;
const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX.id;
const show = (v) => (typeof v === 'string' ? JSON.stringify(v.slice(0, 40)) : typeof v); // safe to put in a message
const validTime = (s) => {
  if (typeof s !== 'string' || s.length > 20) return false;
  const m = /^(\d{1,2}):(\d{2})$/.exec(s);
  return m ? Number(m[1]) < 24 && Number(m[2]) < 60 : /^(sunrise|sunset)([+-]\d+)?$/.test(s);
};

function validateRule(input, { registry, variables, groups, calendar, notify } = {}) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  const src = isObj(input) ? input : {};
  if (!isObj(input)) err('', 'rule must be an object');

  // shared per-item checks: own __proto__/constructor keys and oversized text
  const itemOk = (o, p) => {
    for (const k of ['__proto__', 'constructor', 'prototype']) if (Object.hasOwn(o, k)) err(`${p}.${k}`, 'key not allowed');
    for (const [k, v] of Object.entries(o)) if (typeof v === 'string' && v.length > MAX.text) err(`${p}.${k}`, `text must be at most ${MAX.text} characters`);
  };
  const listOk = (list, max, p, what) => {
    if (list.length > max) err(p, `at most ${max} ${what}`);
    return list.slice(0, max);
  };
  const entityOk = (path, id) => {
    if (!isId(id) || !registry.get(id)) { err(path, `unknown entity ${show(id)}`); return false; }
    return true;
  };
  const refOk = (path, ref) => {
    if (ref === undefined || ref === null) return;
    if (!isObj(ref)) { err(path, 'ref must be an object'); return; }
    entityOk(`${path}.entityId`, ref.entityId);
  };
  const opOk = (path, op) => { if (!OPS.includes(op)) err(path, `op must be one of ${OPS.join(' ')}`); };
  const timeOk = (path, s) => { if (!validTime(s)) err(path, 'time must be HH:MM or sunrise|sunset[+-]N'); };
  const daysOk = (path, d) => { if (!Array.isArray(d) || d.length > 7 || !d.every((x) => Number.isInteger(x) && x >= 0 && x <= 6)) err(path, 'days must be weekdays 0-6'); };

  const triggerOk = (t, p) => {
    if (!isObj(t) || !TRIGGER_TYPES.includes(t.type)) { err(`${p}.type`, `type must be one of ${TRIGGER_TYPES.join(', ')}`); return; }
    itemOk(t, p);
    if (t.type === 'time') {
      if (t.profileId) {
        if (!isId(t.profileId) || !calendar.getTimeProfile(t.profileId)) err(`${p}.profileId`, `unknown time profile ${show(t.profileId)}`);
        return;
      }
      const mode = t.mode || 'daily';
      if (!TIME_MODES.includes(mode)) { err(`${p}.mode`, `mode must be one of ${TIME_MODES.join(', ')}`); return; }
      if (mode === 'interval') {
        if (!(isNum(t.everyMin) && Number(t.everyMin) > 0)) err(`${p}.everyMin`, 'everyMin must be a positive number');
        return;
      }
      timeOk(`${p}.at`, t.at);
      if (t.days !== undefined) daysOk(`${p}.days`, t.days);
      if (mode === 'once' && !(typeof t.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(t.date))) err(`${p}.date`, 'date must be YYYY-MM-DD');
      if (mode === 'yearly') {
        if (!inRange(t.month, 1, 12)) err(`${p}.month`, 'month must be 1-12');
        if (!inRange(t.day, 1, 31)) err(`${p}.day`, 'day must be 1-31');
      }
      if (mode === 'monthly' && t.dayMode === 'nthWeekday') {
        if (!inRange(t.weekday, 0, 6)) err(`${p}.weekday`, 'weekday must be 0-6');
        if (!inRange(t.ordinal, 1, 5)) err(`${p}.ordinal`, 'ordinal must be 1-5');
      } else if (mode === 'monthly' && !inRange(t.day, 1, 31)) err(`${p}.day`, 'day must be 1-31');
    } else if (t.type === 'astro') {
      if (!['sunrise', 'sunset'].includes(t.event)) err(`${p}.event`, 'event must be sunrise or sunset');
      if (t.offsetMin !== undefined && !isNum(t.offsetMin)) err(`${p}.offsetMin`, 'offsetMin must be a number');
    } else if (t.type === 'event') {
      // a variable is watched as 'var:<id>'
      if (!(typeof t.entityId === 'string' && t.entityId.startsWith('var:') && variables.get(t.entityId.slice(4)))) entityOk(`${p}.entityId`, t.entityId);
      if (t.op !== undefined) opOk(`${p}.op`, t.op);
      refOk(`${p}.ref`, t.ref);
      for (const k of ['hysteresis', 'dwellS']) if (t[k] !== undefined && t[k] !== null && !inRange(t[k], 0)) err(`${p}.${k}`, `${k} must be a number >= 0`);
    } else if (t.type === 'webhook') {
      // the Siri/Shortcuts name in the URL; several rules may share one
      if (typeof t.name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,39}$/.test(t.name)) err(`${p}.name`, 'name must be 1-40 characters: lowercase letters, digits, - or _');
      if (t.reply !== undefined && !(typeof t.reply === 'string' && t.reply.length <= 120)) err(`${p}.reply`, 'reply must be text of at most 120 characters');
    } else if (t.type === 'keypress') {
      entityOk(`${p}.entityId`, t.entityId);
      if (t.events !== undefined && !(Array.isArray(t.events) && t.events.length <= MAX.list && t.events.every((e) => KEY_EVENTS.includes(e)))) err(`${p}.events`, `events must be from ${KEY_EVENTS.join(', ')}`);
    }
  };

  const condOk = (c, p, nested) => {
    if (!isObj(c) || !CONDITION_KINDS.includes(c.kind)) { err(`${p}.kind`, `kind must be one of ${CONDITION_KINDS.join(', ')}`); return; }
    itemOk(c, p);
    if (c.combine !== undefined && !['AND', 'OR'].includes(c.combine)) err(`${p}.combine`, 'combine must be AND or OR');
    if (c.kind === 'group') {
      if (nested) { err(p, 'groups nest one level only'); return; }
      if (!Array.isArray(c.conditions)) { err(`${p}.conditions`, 'conditions must be a list'); return; }
      listOk(c.conditions, MAX.conditions, `${p}.conditions`, 'conditions').forEach((x, i) => condOk(x, `${p}.conditions[${i}]`, true));
    } else if (c.kind === 'device') {
      entityOk(`${p}.entityId`, c.entityId);
      opOk(`${p}.op`, c.op);
      refOk(`${p}.ref`, c.ref);
    } else if (c.kind === 'variable') {
      if (!isId(c.varId) || !variables.get(c.varId)) err(`${p}.varId`, `unknown variable ${show(c.varId)}`);
      opOk(`${p}.op`, c.op);
      refOk(`${p}.ref`, c.ref);
    } else if (c.kind === 'time') {
      timeOk(`${p}.from`, c.from);
      timeOk(`${p}.to`, c.to);
    } else if (c.kind === 'weekday') daysOk(`${p}.days`, c.days);
    else if (c.kind === 'holiday') { if (c.check !== undefined && !HOLIDAY_CHECKS.includes(c.check)) err(`${p}.check`, 'unknown holiday check'); }
    else if (c.kind === 'calendarEvent') {
      if (!isId(c.eventId) || !calendar.getCalendarEvent(c.eventId)) err(`${p}.eventId`, `unknown calendar event ${show(c.eventId)}`);
      if (c.check !== undefined && !EVENT_CHECKS.includes(c.check)) err(`${p}.check`, 'unknown calendar check');
    } else if (c.kind === 'sunPosition') {
      if (!['azimuth', 'elevation'].includes(c.field)) err(`${p}.field`, 'field must be azimuth or elevation');
      opOk(`${p}.op`, c.op);
      if (!isNum(c.value)) err(`${p}.value`, 'value must be a number');
    } else if (c.kind === 'season' && !SEASONS.includes(c.season)) err(`${p}.season`, `season must be one of ${SEASONS.join(', ')}`);
  };

  const actionOk = (a, p) => {
    if (!isObj(a) || !ACTION_TYPES.includes(a.type)) { err(`${p}.type`, `type must be one of ${ACTION_TYPES.join(', ')}`); return; }
    itemOk(a, p);
    if (a.delayS !== undefined && a.delayS !== null && !inRange(a.delayS, 0, MAX.delayS)) err(`${p}.delayS`, 'delayS must be 0-86400 (24 h)');
    const caps = ACTION_CAPS[a.type];
    if (caps) {
      const e = isId(a.entityId) && registry.get(a.entityId);
      const g = !e && isId(a.entityId) && groups.get(a.entityId);
      if (e) { if (!caps.includes(e.capability)) err(`${p}.entityId`, `${a.type} needs a ${a.type === 'hueScene' ? 'Hue scene' : a.type === 'switch' ? 'switch entity (or a dimmer/colour lamp)' : `${caps.join('/')} entity`}, not ${e.capability}`); }
      else if (g) {
        if (a.type === 'lock') err(`${p}.entityId`, 'lock needs a single lock, not a group');
        else if (!caps.includes(g.kind)) err(`${p}.entityId`, `${a.type} needs a ${caps.join('/')} group, not ${g.kind}`); }
      else err(`${p}.entityId`, `unknown entity or group ${show(a.entityId)}`);
    }
    if (TRANSITION_TYPES.includes(a.type) && a.transitionS !== undefined && a.transitionS !== null && a.transitionS !== '') {
      if (!inRange(a.transitionS, 0, 60) || Math.abs(Number(a.transitionS) * 10 - Math.round(Number(a.transitionS) * 10)) > 1e-6) err(`${p}.transitionS`, 'transitionS must be 0-60 seconds in steps of 0.1');
    }
    if (a.type === 'hueScene' && a.perLamp !== undefined && typeof a.perLamp !== 'boolean') err(`${p}.perLamp`, 'perLamp must be true or false');
    // onForMin/recheck: a follow-up that switches off again (switch) or dims to level 0 (dim)
    if ((a.type === 'switch' || a.type === 'dim') && a.onForMin !== undefined && a.onForMin !== null) {
      if (!(isNum(a.onForMin) && Number(a.onForMin) >= 0)) err(`${p}.onForMin`, 'onForMin must be a positive number');
      else if (Number(a.onForMin) === 0 && !(isNum(a.onForS) && Number(a.onForS) > 0)) err(`${p}.onForMin`, 'onForMin or onForS must be greater than 0');
    }
    // onForS: the same follow-up in seconds; onForMin and onForS add up, the total stays within one day
    if ((a.type === 'switch' || a.type === 'dim') && a.onForS !== undefined && a.onForS !== null) {
      if (!(isNum(a.onForS) && Number(a.onForS) > 0)) err(`${p}.onForS`, 'onForS must be a positive number');
      else if (Number(a.onForS) + (isNum(a.onForMin) ? Number(a.onForMin) * 60 : 0) > MAX.delayS) err(`${p}.onForS`, `onForMin and onForS together must not exceed ${MAX.delayS} seconds`);
    }
    if ((a.type === 'switch' || a.type === 'dim') && a.recheck) {
      if (!isObj(a.recheck)) err(`${p}.recheck`, 'recheck must be an object');
      else {
        const rc = { ...a.recheck, kind: a.recheck.kind || 'device' };
        // one group of plain conditions is allowed (children cannot nest); an empty group could never hold
        if (rc.kind === 'group' && !(Array.isArray(rc.conditions) && rc.conditions.length)) err(`${p}.recheck.conditions`, 'a recheck group needs at least one condition');
        else condOk(rc, `${p}.recheck`, rc.kind !== 'group');
        if (a.recheck.extendMin !== undefined && !(isNum(a.recheck.extendMin) && Number(a.recheck.extendMin) > 0)) err(`${p}.recheck.extendMin`, 'extendMin must be a positive number');
      }
    }
    if (a.type === 'switch') {
      if (typeof a.on !== 'boolean' && a.on !== 'toggle') err(`${p}.on`, 'on must be true, false or toggle');
      else if (a.on === 'toggle' && isWallboxCharge(isId(a.entityId) && registry.get(a.entityId))) err(`${p}.on`, 'the wallbox takes start (true) or stop (false)');
    } else if (['dim', 'shutter', 'slats'].includes(a.type)) {
      if (!inRange(a.level, 0, 100)) err(`${p}.level`, 'level must be 0-100');
      const other = a.type === 'shutter' ? a.slatsLevel : a.type === 'slats' ? a.shutterLevel : undefined;
      if (other !== undefined && other !== null && other !== '' && !inRange(other, 0, 100)) err(`${p}.${a.type === 'shutter' ? 'slatsLevel' : 'shutterLevel'}`, 'must be 0-100');
    } else if (a.type === 'heating') {
      if (!inRange(a.setPoint, 5, 30)) err(`${p}.setPoint`, 'setPoint must be 5-30');
    } else if (a.type === 'lock') {
      if (!['LOCKED', 'UNLOCKED'].includes(a.targetLockState)) err(`${p}.targetLockState`, 'targetLockState must be LOCKED or UNLOCKED');
    } else if (a.type === 'color' || a.type === 'colorTemperature') {
      if (a.type === 'color') {
        if (!inRange(a.hue, 0, 360)) err(`${p}.hue`, 'hue must be 0-360');
        if (!inRange(a.saturationLevel, 0, 1)) err(`${p}.saturationLevel`, 'saturationLevel must be 0-1');
      } else if (!(isNum(a.value) && Number(a.value) > 0)) err(`${p}.value`, 'value must be a positive number');
      if (a.dimLevel !== undefined && a.dimLevel !== null && a.dimLevel !== '' && !inRange(a.dimLevel, 0, 100)) err(`${p}.dimLevel`, 'dimLevel must be 0-100');
    } else if (a.type === 'variable') {
      if (!isId(a.varId) || !variables.get(a.varId)) err(`${p}.varId`, `unknown variable ${show(a.varId)}`);
    } else if (a.type === 'wait') {
      if (!inRange(a.delayS, 0, MAX.delayS)) err(`${p}.delayS`, 'delayS must be 0-86400 (24 h)');
    } else if (a.type === 'message') {
      if (typeof a.text !== 'string' || !a.text.trim()) err(`${p}.text`, 'text is required');
    } else if (a.type === 'push') {
      if (!['user', 'group'].includes(a.recipientType)) err(`${p}.recipientType`, 'recipientType must be user or group');
      else if (!isId(a.recipientId) || !(a.recipientType === 'user' ? notify.getPushUser(a.recipientId) : notify.getPushGroup(a.recipientId))) err(`${p}.recipientId`, `unknown push ${a.recipientType} ${show(a.recipientId)}`);
      if (a.temporary !== undefined && typeof a.temporary !== 'boolean') err(`${p}.temporary`, 'temporary must be true or false');
    } else if (a.type === 'email') {
      if (typeof a.to !== 'string' || !a.to.trim()) err(`${p}.to`, 'to is required');
    }
  };

  if (typeof src.name !== 'string' || !src.name.trim()) err('name', 'name is required');
  else if (src.name.length > MAX.name) err('name', `name must be at most ${MAX.name} characters`);
  if (src.id !== undefined && !isId(src.id)) err('id', `id must be text of at most ${MAX.id} characters`);
  for (const k of ['category', 'note']) if (src[k] !== undefined && src[k] !== null && !(typeof src[k] === 'string' && src[k].length <= (k === 'note' ? MAX.text : MAX.name))) err(k, `${k} must be text of at most ${k === 'note' ? MAX.text : MAX.name} characters`);

  // Rules from before branches carry conditions/actions at the top level: one branch. A `branches`
  // that is present but not a list is an error, never silently replaced by the legacy shape.
  if (src.branches !== undefined && !Array.isArray(src.branches)) err('branches', 'branches must be a list');
  const rawBranches = Array.isArray(src.branches) && src.branches.length ? src.branches
    : [{ conditions: src.conditions ?? [], actions: src.actions ?? [] }];
  // ponytail: a rule with no triggers is rejected outright (all 171 fixtures have one; a manual trigger covers run-by-hand rules)
  const triggers = Array.isArray(src.triggers) ? src.triggers : (err('triggers', 'triggers must be a list'), []);
  if (Array.isArray(src.triggers) && !triggers.length) err('triggers', 'at least one trigger is required');
  listOk(triggers, MAX.triggers, 'triggers', 'triggers').forEach((t, i) => triggerOk(t, `triggers[${i}]`));
  const warnings = [];
  const branches = listOk(rawBranches, MAX.branches, 'branches', 'branches').map((b, bi) => {
    const p = `branches[${bi}]`;
    if (!isObj(b)) { err(p, 'branch must be an object'); return { label: '', conditions: [], actions: [] }; }
    itemOk(b, p);
    const conditions = b.conditions === undefined ? [] : Array.isArray(b.conditions) ? b.conditions : (err(`${p}.conditions`, 'conditions must be a list'), []);
    const actions = b.actions === undefined ? [] : Array.isArray(b.actions) ? b.actions : (err(`${p}.actions`, 'actions must be a list'), []);
    listOk(conditions, MAX.conditions, `${p}.conditions`, 'conditions').forEach((c, i) => condOk(c, `${p}.conditions[${i}]`, false));
    listOk(actions, MAX.actions, `${p}.actions`, 'actions').forEach((a, i) => actionOk(a, `${p}.actions[${i}]`));
    // pick after the checks, so a planted __proto__/constructor key is still reported
    return { label: typeof b.label === 'string' ? b.label.slice(0, MAX.name) : '', conditions, actions: actions.map(pick) };
  });
  // legacy/draft rules may legitimately do nothing yet (17 fixtures): warn, don't reject
  if (!branches.some((b) => b.actions.length)) warnings.push({ path: 'branches', code: 'noActions', message: 'rule has no actions' });
  if (src.cooldownSeconds !== undefined && src.cooldownSeconds !== null && !inRange(src.cooldownSeconds, 0)) err('cooldownSeconds', 'cooldownSeconds must be a number >= 0');

  const rule = {
    schemaVersion: SCHEMA_VERSION,
    id: src.id,
    name: typeof src.name === 'string' ? src.name.trim() : '',
    enabled: src.enabled === true,
    category: typeof src.category === 'string' ? src.category.trim() : '',
    note: typeof src.note === 'string' ? src.note : '',
    cooldownSeconds: src.cooldownSeconds ?? null,
    respectOverride: src.respectOverride !== false,
    triggers,
    branches,
  };
  if (unlocks(rule) && readsPresence(rule, registry)) err('branches', 'presence never unlocks: a rule that reads presence may only lock');
  return { ok: errors.length === 0, errors, warnings, rule };
}

// the row a validateRule path belongs to: 'branches[0].actions[2].level' -> 'branches[0].actions[2]' (mirrored by rules-model.mjs, test compares)
const rowOfPath = (path) => (String(path).match(/^(?:triggers\[\d+\]|branches\[\d+\]\.conditions\[\d+\]\.conditions\[\d+\]|branches\[\d+\]\.(?:conditions|actions)\[\d+\]|branches\[\d+\]|[A-Za-z]\w*)/) || [''])[0];

module.exports = { rowOfPath, SCHEMA_VERSION, ACTION_TYPES, ACTION_KEYS, TRIGGER_TYPES, CONDITION_KINDS, ACTION_CAPS, MAX, OPS, TIME_MODES, KEY_EVENTS, HOLIDAY_CHECKS, EVENT_CHECKS, SEASONS, validateRule };
