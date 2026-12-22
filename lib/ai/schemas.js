'use strict';

// JSON Schema 2020-12 for what an external assistant should produce, built from the validator's own constants.
// Documentation for the assistant only: validateRule / validatePanel stay the authority.
const S = require('../rules/schema');
const { ICONS, LINKS, ACTIONS_BY_CAP, MAX_TILES } = require('../panels/store');
const { REQUIRED } = require('../panels/model');
const { DENIED_ACTIONS, DENIED_TRIGGERS, MAX_ANSWER, MAX_FINDINGS, MAX_PATCH_OPS } = require('./policy');
const { sanitize } = require('./catalogue');

const str = { type: 'string' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
const en = (list) => ({ type: 'string', enum: list });
const alias = { type: 'string', description: 'catalogue alias' };
const lvl = { type: 'number', minimum: 0, maximum: 100 };
const tr = { type: 'number', minimum: 0, maximum: 60 }; // transitionS
const def = (type, required, properties) => ({ type: 'object', required: ['type', ...required], properties: { type: { const: type }, ...properties } });
const cdef = (kind, required, properties) => ({ type: 'object', required: ['kind', ...required], properties: { kind: { const: kind }, combine: en(['AND', 'OR']), ...properties } });
const ref = { type: 'object', description: 'compare with another entity instead of a value', properties: { entityId: alias } };

function ruleSchema({ forDraft = false } = {}) {
  const trig = {
    time: def('time', [], { profileId: alias, mode: en(S.TIME_MODES), at: str, days: { type: 'array', items: { type: 'integer' } }, date: str, everyMin: num, month: num, day: num, dayMode: str, weekday: num, ordinal: num }),
    astro: def('astro', ['event'], { event: en(['sunrise', 'sunset']), offsetMin: num }),
    event: def('event', ['entityId'], { entityId: alias, op: en(S.OPS), value: {}, hysteresis: num, dwellS: num, ...(forDraft ? {} : { ref }) }),
    keypress: def('keypress', ['entityId'], { entityId: alias, events: { type: 'array', items: en(S.KEY_EVENTS) } }),
    manual: def('manual', [], {}),
    webhook: def('webhook', ['name'], { name: str, reply: str }),
  };
  const cond = {
    device: cdef('device', ['entityId', 'op'], { entityId: alias, op: en(S.OPS), value: {}, ...(forDraft ? {} : { ref }) }),
    time: cdef('time', ['from', 'to'], { from: str, to: str }),
    variable: cdef('variable', ['varId', 'op'], { varId: alias, op: en(S.OPS), value: {}, ...(forDraft ? {} : { ref }) }),
    weekday: cdef('weekday', ['days'], { days: { type: 'array', items: { type: 'integer' } } }),
    holiday: cdef('holiday', [], { check: { ...en(S.HOLIDAY_CHECKS), description: 'school* / notSchool* mean the imported school holidays (preferred over a single calendarEvent); the others public holidays and bridge days' } }),
    calendarEvent: cdef('calendarEvent', ['eventId'], { eventId: alias, check: en(S.EVENT_CHECKS) }),
    sunPosition: cdef('sunPosition', ['field', 'op', 'value'], { field: en(['azimuth', 'elevation']), op: en(S.OPS), value: num }),
    season: cdef('season', ['season'], { season: en(S.SEASONS) }),
    keypress: cdef('keypress', [], {}),
    group: cdef('group', ['conditions'], { conditions: { type: 'array', items: { oneOf: [] } } }),
  };
  const act = {
    switch: def('switch', ['entityId', 'on'], { entityId: alias, on: bool, onForMin: num, onForS: num, transitionS: tr, ...(forDraft ? {} : { recheck: { type: 'object' } }), delayS: num }),
    dim: def('dim', ['entityId', 'level'], { entityId: alias, level: lvl, transitionS: tr, delayS: num }),
    shutter: def('shutter', ['entityId', 'level'], { entityId: alias, level: lvl, slatsLevel: lvl, delayS: num }),
    slats: def('slats', ['entityId', 'level'], { entityId: alias, level: lvl, shutterLevel: lvl, delayS: num }),
    variable: def('variable', ['varId', 'value'], { varId: alias, value: {}, delayS: num }),
    wait: def('wait', ['delayS'], { delayS: num }),
    message: def('message', ['text'], { text: { type: 'string', maxLength: 300 }, delayS: num }),
    push: def('push', ['recipientType', 'recipientId'], { recipientType: en(['user', 'group']), recipientId: alias, title: str, body: str, temporary: { type: 'boolean' }, delayS: num }),
    email: def('email', ['to'], { to: str, subject: str, body: str, delayS: num }),
    heating: def('heating', ['entityId', 'setPoint'], { entityId: alias, setPoint: { type: 'number', minimum: 5, maximum: 30 }, delayS: num }),
    lock: def('lock', ['entityId', 'targetLockState'], { entityId: alias, targetLockState: en(['LOCKED', 'UNLOCKED']), delayS: num }),
    color: def('color', ['entityId', 'hue', 'saturationLevel'], { entityId: alias, hue: { type: 'number', minimum: 0, maximum: 360 }, saturationLevel: { type: 'number', minimum: 0, maximum: 1 }, dimLevel: lvl, transitionS: tr, delayS: num }),
    colorTemperature: def('colorTemperature', ['entityId', 'value'], { entityId: alias, value: num, dimLevel: lvl, transitionS: tr, delayS: num }),
    hueScene: def('hueScene', ['entityId'], { entityId: alias, transitionS: tr, delayS: num }),
  };
  const keepT = S.TRIGGER_TYPES.filter((t) => !forDraft || !DENIED_TRIGGERS.includes(t));
  const keepC = S.CONDITION_KINDS.filter((k) => !forDraft || k !== 'group');
  const keepA = S.ACTION_TYPES.filter((t) => !forDraft || !DENIED_ACTIONS.includes(t));
  const defs = {};
  for (const t of keepT) defs[`trigger_${t}`] = trig[t];
  for (const k of keepC) defs[`condition_${k}`] = cond[k];
  for (const t of keepA) defs[`action_${t}`] = act[t];
  const refs = (prefix, keep) => keep.map((k) => ({ $ref: `#/$defs/${prefix}_${k}` }));
  if (defs.condition_group) defs.condition_group.properties.conditions.items.oneOf = refs('condition', keepC.filter((k) => k !== 'group'));
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: '1 Controller rule',
    type: 'object',
    required: ['name', 'triggers', 'branches'],
    properties: {
      name: { type: 'string', maxLength: 80 },
      note: { type: 'string', maxLength: 300 },
      cooldownSeconds: num,
      respectOverride: bool,
      triggers: { type: 'array', items: { oneOf: refs('trigger', keepT) } },
      branches: {
        type: 'array',
        items: {
          type: 'object',
          required: ['conditions', 'actions'],
          properties: { label: str, conditions: { type: 'array', items: { oneOf: refs('condition', keepC) } }, actions: { type: 'array', items: { oneOf: refs('action', keepA) } } },
        },
      },
    },
    $defs: defs,
  };
}

function panelSchema() {
  const link = {
    type: 'object',
    required: ['type'],
    properties: { type: en(LINKS), entityId: alias, action: en([...new Set(Object.values(ACTIONS_BY_CAP).flat())]), value: {}, tilt: num, ruleId: alias, varId: alias },
  };
  const tile = { type: 'object', required: ['label', 'icon', 'link'], properties: { label: { type: 'string', maxLength: 40 }, sub: str, icon: en(ICONS), visibleTo: en(Object.keys(REQUIRED)), link } };
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: '1 Controller panel',
    type: 'object',
    required: ['name'],
    properties: { name: str, rooms: { type: 'array', items: str }, values: { type: 'array', items: tile }, tiles: { type: 'array', items: tile, maxItems: MAX_TILES } },
  };
}

// Seam only: zone drafts are not supported in v1 (heating control stays human-written).
function zoneSchema() {
  const ids = { type: 'array', items: alias };
  const props = {
    name: str, setpointEntityIds: ids, temperatureEntityId: alias,
    setpoints: { type: 'object', properties: { comfort: num, eco: num, away: num } },
    switchPoints: { type: 'array', items: { type: 'object', required: ['level'], properties: { level: en(['comfort', 'eco']), at: str, profileId: alias, days: { type: 'array', items: { type: 'integer' } } } } },
    leadMin: num, coldBoost: { type: 'object' }, summerLockout: bool, windowEntityIds: ids, windowDelayMin: num,
    presenceEntityId: alias, presenceTimeoutMin: num, mode: str, visibleTo: en(Object.keys(REQUIRED)),
    learnLead: bool, reference: { type: 'object' }, // ponytail: reference.entityId is not alias-resolved for drafts; validateZone checks it at approval
  };
  return { $schema: 'https://json-schema.org/draft/2020-12/schema', title: '1 Controller climate zone', type: 'object', required: ['name', 'setpointEntityIds'], properties: props };
}

const schemas = () => ({ rule: ruleSchema({ forDraft: true }), panel: panelSchema(), zone: zoneSchema() });

// Schemas for the read-only features. Prompt documentation only: the hand-written checks in assist.js decide. Handles, never names, are enums.
function scenarioSchema({ n, fields, keys, hooks }) {
  const handles = (list) => ({ enum: list.length ? list : ['none'] });
  return {
    type: 'object', additionalProperties: false, required: ['scenarios'],
    properties: { scenarios: { type: 'array', minItems: 1, maxItems: n, items: {
      type: 'object', additionalProperties: false, required: ['name', 'expect'],
      properties: {
        name: { type: 'string', maxLength: 80 }, why: { type: 'string', maxLength: 200 }, expect: en(['fire', 'no-fire', 'unsure']),
        date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' },
        values: { type: 'object', propertyNames: handles(fields), additionalProperties: { type: ['boolean', 'number', 'string'] } },
        unavailable: { type: 'array', maxItems: 10, items: handles(fields) }, hold: bool,
        keypress: { type: 'object', additionalProperties: false, required: ['k', 'event'], properties: { k: handles(keys), event: en(S.KEY_EVENTS) } },
        webhook: handles(hooks),
      } } } },
  };
}

const SEVERITIES = ['info', 'warn', 'risk'];
const TOPICS = ['conflict', 'dead-branch', 'missing-condition', 'unlock', 'loop', 'cooldown', 'naming', 'other'];
const PATCH_PATH = /^\/(name|note|cooldownSeconds|respectOverride|triggers|branches)(\/.*)?$/;
const BAD_SEGMENT = /^(__proto__|prototype|constructor)$/;

function findingsSchema() {
  return { type: 'object', required: ['findings'], properties: { findings: { type: 'array', maxItems: MAX_FINDINGS, items: { type: 'object', required: ['severity', 'message'], properties: {
    severity: en(SEVERITIES), topic: en(TOPICS), path: { type: 'string', maxLength: 80 }, message: { type: 'string', maxLength: 300 }, suggestion: { type: 'string', maxLength: 300 },
    patch: { type: 'array', maxItems: MAX_PATCH_OPS, items: { type: 'object', additionalProperties: false, required: ['op', 'path'], properties: { op: en(['add', 'replace', 'remove']), path: { type: 'string', maxLength: 120, pattern: PATCH_PATH.source }, value: {} } } },
  } } } } };
}

// JSON Patch shape check (add, replace, remove; first path segment allowlisted). -> error text or null. Also the guard for applySuggestion.
function patchError(patch) {
  if (!Array.isArray(patch) || !patch.length) return 'a patch must be a non-empty list of operations';
  if (patch.length > MAX_PATCH_OPS) return `a patch has at most ${MAX_PATCH_OPS} operations`;
  if (Buffer.byteLength(JSON.stringify(patch)) > 4096) return 'the patch is larger than 4 KB';
  for (const op of patch) {
    if (!op || typeof op !== 'object' || Array.isArray(op) || Object.keys(op).some((k) => !['op', 'path', 'value'].includes(k))) return 'each operation needs op, path and optionally value';
    if (!['add', 'replace', 'remove'].includes(op.op)) return 'op must be add, replace or remove';
    if (typeof op.path !== 'string' || op.path.length > 120 || !PATCH_PATH.test(op.path)) return `path "${String(op.path).slice(0, 40)}" is not allowed`;
    if (op.path.split('/').slice(1).some((s) => BAD_SEGMENT.test(s.replace(/~1/g, '/').replace(/~0/g, '~')))) return 'path contains a forbidden segment';
    if (op.op !== 'remove' && !('value' in op)) return `${op.op} needs a value`;
  }
  return null;
}

// text answer of the review: a bad item is dropped, a bad patch only loses its patch (the text stays useful)
function checkFindings(obj) {
  if (!Array.isArray(obj.findings)) throw new Error('findings must be a list');
  const findings = [];
  for (const f of obj.findings.slice(0, MAX_FINDINGS)) {
    if (!f || typeof f !== 'object' || !SEVERITIES.includes(f.severity) || typeof f.message !== 'string' || !sanitize(f.message, 300)) continue;
    const out = { severity: f.severity, topic: TOPICS.includes(f.topic) ? f.topic : 'other', path: typeof f.path === 'string' ? sanitize(f.path, 80) : '', message: sanitize(f.message, 300), suggestion: typeof f.suggestion === 'string' ? sanitize(f.suggestion, 300) : '', patch: null };
    if (f.patch !== undefined) {
      const e = patchError(f.patch);
      if (e) out.patchError = e; else out.patch = f.patch.map(({ op, path, value }) => (op === 'remove' ? { op, path } : { op, path, value }));
    }
    findings.push(out);
  }
  return { findings, dropped: obj.findings.length - findings.length };
}

const textSchema = (maxPoints = 6) => ({ type: 'object', required: ['summary'], properties: { summary: { type: 'string', maxLength: 600 }, points: { type: 'array', maxItems: maxPoints, items: { type: 'string', maxLength: 200 } } } });

const CUT_HINT = ': raise the token limit on the AI page or choose a model without long thinking';
// JSON text -> value | undefined. Takes a code fence or the first {...} span when the model wrote text around the object.
function extractJson(text) {
  const fence = /```(?:json)?\s*\n?([\s\S]*?)\n?```/i.exec(text);
  for (const t of [text, fence && fence[1], text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    if (!t) continue;
    try { return JSON.parse(t); } catch { /* next candidate */ }
  }
  return undefined;
}

// text -> { obj } | { error }. finishReason 'length' means the provider cut the answer off.
function parseAnswer(text, finishReason) {
  const cut = finishReason === 'length' ? CUT_HINT : '';
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_ANSWER) return { error: `the answer is empty or larger than 32 KB${cut}` };
  const obj = extractJson(text);
  if (obj === undefined) return { error: cut ? `the answer was cut off${cut}` : 'the answer is not valid JSON' };
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return { error: 'the answer must be one JSON object' };
  return { obj };
}

// free text from the model: unknown keys ignored, strings cleaned and truncated
function checkText(obj, maxPoints = 6) {
  if (typeof obj.summary !== 'string' || !obj.summary.trim()) throw new Error('summary must be text');
  return { summary: sanitize(obj.summary, 600), points: (Array.isArray(obj.points) ? obj.points : []).filter((x) => typeof x === 'string').slice(0, maxPoints).map((x) => sanitize(x, 200)).filter(Boolean) };
}

module.exports = { ruleSchema, panelSchema, zoneSchema, schemas, scenarioSchema, textSchema, parseAnswer, extractJson, CUT_HINT, checkText, findingsSchema, checkFindings, patchError };
