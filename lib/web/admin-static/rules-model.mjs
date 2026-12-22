// Pure model of the rules form editor: no DOM, no fetch. Imported by the browser and by test/rules-form-test.js.
// The v2 rule shape is documented in lib/rules/schema.js; the lists below mirror its constants (the test compares them).
// Texts are catalogue keys (rules.f.* labels, rules.o.* / rules.op.* / rules.key.* options, rules.json.* reasons) translated lazily through the
// shared t() of ../app/i18n.mjs, so callers must set the catalogue first (the browser: loadLang(); tests: setMessages).
import { t } from '../app/i18n.mjs';

export const OPS = ['<', '<=', '>', '>=', '=', '!='];
export const TIME_MODES = ['daily', 'interval', 'once', 'yearly', 'monthly'];
export const KEY_EVENTS = ['KEY_PRESS_SHORT', 'KEY_PRESS_LONG_START', 'KEY_PRESS_LONG', 'KEY_PRESS_LONG_STOP'];
export const HOLIDAY_CHECKS = ['today', 'tomorrow', 'bridge', 'bridgeTomorrow', 'notToday', 'notTomorrow', 'notBridge', 'notBridgeTomorrow', 'school', 'schoolTomorrow', 'notSchool', 'notSchoolTomorrow'];
export const EVENT_CHECKS = ['today', 'tomorrow', 'notToday', 'notTomorrow'];
export const SEASONS = ['spring', 'summer', 'autumn', 'winter'];
export const ACTION_CAPS = { switch: ['switch', 'dimmer', 'colour'], dim: ['dimmer', 'colour'], shutter: ['shutter'], slats: ['shutter'], heating: ['setpoint'], lock: ['lock'], color: ['colour'], colorTemperature: ['colour'], hueScene: ['scene'] };
export const OP_NAMES = { '<': 'lt', '<=': 'le', '>': 'gt', '>=': 'ge', '=': 'eq', '!=': 'ne' };

// the label of a pinned simulator word etc. falls back to English only where a test pins the English text without a catalogue (see whyNot, VERDICT, holdNotes)
const tf = (key, fallback, params) => { const v = t(key, params); return v === key ? fallback.replace(/\{(\w+)\}/g, (m, k) => (params && k in params ? String(params[k]) : m)) : v; };

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6];
// options carry catalogue keys: [value, key]; fieldsOf translates them
const opts = (prefix, list, name = (v) => v) => list.map((v) => [v, `${prefix}.${name(v)}`]);
const opt = (f) => ({ optional: true, ...f });
// name = label key without the rules.f. prefix
const f = (key, name, input, more = {}) => ({ key, lk: `rules.f.${name}`, input, ...more });
const OP = f('op', 'op', 'select', { options: opts('rules.op', OPS, (v) => OP_NAMES[v]), def: '=' });
const COMBINE = opt(f('combine', 'combine', 'select', { options: [['AND', 'rules.o.combine.AND'], ['OR', 'rules.o.combine.OR']], def: 'AND' }));
const LABEL = opt(f('label', 'label', 'text'));
const notInterval = (i) => !i.profileId && i.mode !== 'interval';
const plain = (i) => !i.profileId;
const isObj0 = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasRef = (i) => isObj0(i.ref);
const hasRecheck = (i) => isObj0(i.recheck);
// ponytail: a group recheck (several sensors, made on /quick) has no form here; it keeps its conditions and only extendMin is editable
const deviceRecheck = (i) => hasRecheck(i) && i.recheck.kind !== 'group';
// "Compare with another value": ref = {entityId, attr?, label?, dp?}; the fixed value field hides while it is on. Same for the recheck of a switch action.
const toggle = (key, name, make) => opt(f(key, name, 'toggle', { make }));
const dpFields = (p, when) => [opt(f(`${p}.kind`, 'dpKind', 'select', { options: opts('rules.o.dpKind', ['number', 'boolean', 'enum', 'string']), when, adv: true })), opt(f(`${p}.unit`, 'unit', 'text', { when, adv: true })), opt(f(`${p}.options`, 'dpOptions', 'list', { when, adv: true }))];
const refFields = (vars) => [toggle('ref', 'ref', () => ({})), opt(f('ref.entityId', 'refEntity', 'entity', { vars, when: hasRef })), opt(f('ref.attr', 'refAttr', 'text', { when: hasRef, adv: true })), opt(f('ref.label', 'refLabel', 'text', { when: hasRef, adv: true })), ...dpFields('ref.dp', hasRef)];
const noRef = (i) => !hasRef(i);
// dimmer / colour condition "is on" = op > 0, "is off" = op = 0 (stored as plain op + value, the engine is untouched; ctx.isDim(entityId) is set by the editor)
const onOffOf = (i, ctx) => (ctx && ctx.isDim && ctx.isDim(i.entityId) && !hasRef(i) && i.value === 0 && !i.attr ? ({ '>': 'on', '=': 'off' })[i.op] : undefined);

// type -> fields, in display order. `when(item)` hides a field that does not apply; `def` is only what the form shows when the key is absent.
export const TRIGGERS = {
  time: [
    opt(f('profileId', 'profile', 'profile')),
    f('mode', 'mode', 'select', { options: opts('rules.o.mode', TIME_MODES), def: 'daily', optional: true, when: plain }),
    f('at', 'at', 'time', { when: (i) => notInterval(i) }),
    opt(f('days', 'daysOrEvery', 'days', { when: (i) => notInterval(i) && (i.mode || 'daily') === 'daily' })),
    f('everyMin', 'everyMin', 'number', { min: 1, when: (i) => plain(i) && i.mode === 'interval' }),
    f('date', 'date', 'date', { when: (i) => plain(i) && i.mode === 'once' }),
    f('month', 'month', 'number', { min: 1, max: 12, when: (i) => plain(i) && i.mode === 'yearly' }),
    f('day', 'day', 'number', { min: 1, max: 31, when: (i) => plain(i) && (i.mode === 'yearly' || (i.mode === 'monthly' && i.dayMode !== 'nthWeekday')) }),
    opt(f('dayMode', 'dayMode', 'select', { options: [['day', 'rules.o.dayMode.day'], ['nthWeekday', 'rules.o.dayMode.nthWeekday']], def: 'day', when: (i) => plain(i) && i.mode === 'monthly' })),
    f('ordinal', 'ordinal', 'number', { min: 1, max: 5, when: (i) => plain(i) && i.mode === 'monthly' && i.dayMode === 'nthWeekday' }),
    f('weekday', 'weekday', 'select', { options: opts('rules.o.weekday', WEEKDAYS), when: (i) => plain(i) && i.mode === 'monthly' && i.dayMode === 'nthWeekday' }),
    opt(f('everyMonth', 'everyMonth', 'number', { min: 1, when: (i) => plain(i) && i.mode === 'monthly' })),
  ],
  astro: [f('event', 'astroEvent', 'select', { options: opts('rules.o.astro', ['sunrise', 'sunset']) }), opt(f('offsetMin', 'offsetMin', 'number'))],
  event: [
    f('entityId', 'deviceOrVar', 'entity', { vars: true }),
    opt(f('attr', 'attr', 'text', { adv: true })), { ...OP, optional: true },
    opt(f('to', 'toValue', 'text', { infer: true, pct: 'entityId', when: noRef })), ...refFields(true),
    opt(f('repeat', 'repeat', 'checkbox')),
    opt(f('hysteresis', 'hysteresis', 'number', { min: 0, adv: true })),
    opt(f('dwellS', 'dwellS', 'number', { min: 0 })), LABEL, ...dpFields('dp'),
  ],
  keypress: [f('entityId', 'button', 'entity'), opt(f('events', 'presses', 'multi', { options: opts('rules.key', KEY_EVENTS) })), LABEL],
  manual: [],
  webhook: [f('name', 'hookName', 'text', { pattern: '[a-z0-9][a-z0-9_-]{0,39}', maxlength: 40 }), opt(f('reply', 'reply', 'text', { maxlength: 120 }))],
};

export const CONDITIONS = {
  device: [f('entityId', 'deviceValue', 'entity'), opt(f('attr', 'attr', 'text', { adv: true })), { ...OP, onoff: true }, f('value', 'value', 'text', { infer: true, pct: 'entityId', when: (i, ctx) => noRef(i) && !(ctx && onOffOf(i, ctx)) }), ...refFields(true), LABEL, ...dpFields('dp'), COMBINE],
  time: [f('from', 'from', 'boundary'), f('to', 'toTime', 'boundary'), COMBINE],
  variable: [f('varId', 'variable', 'variable'), OP, f('value', 'value', 'text', { infer: true, when: noRef }), ...refFields(true), opt(f('varType', 'varType', 'select', { options: opts('rules.o.varType', ['number', 'boolean', 'string']) })), LABEL, COMBINE],
  weekday: [f('days', 'days', 'days'), COMBINE],
  holiday: [opt(f('check', 'check', 'select', { options: opts('rules.o.holiday', HOLIDAY_CHECKS), def: 'today' })), COMBINE],
  season: [f('season', 'season', 'select', { options: opts('rules.o.season', SEASONS) }), COMBINE],
  sunPosition: [f('field', 'sun', 'select', { options: opts('rules.o.sun', ['azimuth', 'elevation']) }), OP, f('value', 'degrees', 'number'), COMBINE],
  calendarEvent: [f('eventId', 'calendarEvent', 'calendarEvent'), opt(f('check', 'check', 'select', { options: opts('rules.o.event', EVENT_CHECKS), def: 'today' })), COMBINE],
  keypress: [COMBINE], // true on the pass of a button press (wall button bypasses darkness/window)
  group: [f('conditions', 'conditions', 'children'), COMBINE], // one level: the editor renders the children itself
};

const TRANS = opt(f('transitionS', 'transitionS', 'number', { min: 0, max: 60, step: 0.1 }));
const target = (type) => f('entityId', 'target', 'entity', { caps: ACTION_CAPS[type], groups: true });
const pct = (key, name, o = {}) => f(key, name, 'number', { min: 0, max: 100, ...o });
export const ACTIONS = {
  switch: [target('switch'), f('on', 'turn', 'select', { options: [[true, 'rules.o.on.true'], [false, 'rules.o.on.false'], ['toggle', 'rules.o.on.toggle']] }), opt(f('onForMin', 'onForMin', 'number', { min: 0 })), opt(f('onForS', 'onForS', 'number', { min: 1 })), TRANS, LABEL,
    toggle('recheck', 'recheck', () => ({ kind: 'device', op: '>' })), opt(f('recheck.kind', 'recheckKind', 'fixed', { when: hasRecheck })), opt(f('recheck.entityId', 'deviceValue', 'entity', { when: deviceRecheck })), opt(f('recheck.attr', 'attr', 'text', { when: deviceRecheck, adv: true })),
    opt({ ...OP, key: 'recheck.op', when: deviceRecheck }), opt(f('recheck.value', 'value', 'text', { infer: true, pct: 'recheck.entityId', when: deviceRecheck })), opt(f('recheck.extendMin', 'extendMin', 'number', { min: 1, when: hasRecheck }))],
  // a dim follow-up dims to 0 (off); same fields as the switch action
  dim: [target('dim'), pct('level', 'level'), opt(f('onForMin', 'onForMin', 'number', { min: 0 })), opt(f('onForS', 'onForS', 'number', { min: 1 })), TRANS, LABEL,
    toggle('recheck', 'recheck', () => ({ kind: 'device', op: '>' })), opt(f('recheck.kind', 'recheckKind', 'fixed', { when: hasRecheck })), opt(f('recheck.entityId', 'deviceValue', 'entity', { when: deviceRecheck })), opt(f('recheck.attr', 'attr', 'text', { when: deviceRecheck, adv: true })),
    opt({ ...OP, key: 'recheck.op', when: deviceRecheck }), opt(f('recheck.value', 'value', 'text', { infer: true, pct: 'recheck.entityId', when: deviceRecheck })), opt(f('recheck.extendMin', 'extendMin', 'number', { min: 1, when: hasRecheck }))],
  shutter: [target('shutter'), pct('level', 'closed'), opt(pct('slatsLevel', 'slats')), LABEL],
  slats: [target('slats'), pct('level', 'slats'), opt(pct('shutterLevel', 'shutterClosed')), LABEL],
  variable: [f('varId', 'variable', 'variable'), f('value', 'value', 'text', { infer: true })],
  wait: [f('delayS', 'wait', 'number', { min: 0, max: 86400 })],
  message: [f('text', 'text', 'text'), opt(f('userMessage', 'userMessage', 'checkbox'))],
  push: [f('recipientType', 'recipient', 'pushTarget'), opt(f('title', 'title', 'text')), opt(f('body', 'text', 'text')), opt(f('temporary', 'pushKind', 'select', { options: [[false, 'rules.o.pushKind.message'], [true, 'rules.o.pushKind.temporary']], def: false })), LABEL],
  email: [f('to', 'mailTo', 'text'), opt(f('subject', 'subject', 'text')), opt(f('body', 'text', 'text'))],
  heating: [target('heating'), f('setPoint', 'setPoint', 'number', { min: 5, max: 30, step: 0.5 }), LABEL],
  hueScene: [target('hueScene'), opt(f('perLamp', 'perLamp', 'checkbox')), TRANS, LABEL],
  lock: [target('lock'), f('targetLockState', 'lockSet', 'select', { options: opts('rules.o.lock', ['LOCKED', 'UNLOCKED']) }), LABEL],
  color: [target('color'), f('hue', 'hue', 'number', { min: 0, max: 360 }), f('saturationLevel', 'saturation', 'number', { min: 0, max: 1, step: 0.01 }), opt(pct('dimLevel', 'brightness')), TRANS, LABEL],
  colorTemperature: [target('colorTemperature'), f('value', 'kelvin', 'number', { min: 1, list: 'rd-kelvin' }), opt(pct('dimLevel', 'brightness')), TRANS, LABEL],
};
for (const [type, list] of Object.entries(ACTIONS)) if (type !== 'wait') list.push(opt(f('delayS', 'delayS', 'number', { min: 0, max: 86400 })));

export const META = [
  f('name', 'ruleName', 'text'),
  opt(f('enabled', 'enabled', 'checkbox', { def: false })),
  opt(f('category', 'category', 'text', { list: 'rd-categories' })),
  opt(f('note', 'note', 'text')),
  opt(f('cooldownSeconds', 'cooldown', 'number', { min: 0 })),
  opt(f('respectOverride', 'respectOverride', 'checkbox', { def: true })),
];

const TABLES = { triggers: TRIGGERS, conditions: CONDITIONS, actions: ACTIONS };
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const typeKey = (section) => (section === 'conditions' ? 'kind' : 'type');
const fieldKeys = (field) => (field.input === 'pushTarget' ? ['recipientType', 'recipientId'] : [field.key]);

// dotted keys ('recheck.op', 'ref.dp.kind') read and write nested objects; writes copy along the path and prune parents that become empty
export const getPath = (o, k) => k.split('.').reduce((a, s) => (isObj(a) ? a[s] : undefined), o);
const get = getPath;
function put(o, k, v) {
  if (v === undefined && getPath(o, k) === undefined) return o;
  const [head, ...rest] = k.split('.');
  const out = { ...o };
  if (!rest.length) { if (v === undefined) delete out[head]; else out[head] = v; return out; }
  const sub = put(isObj(o[head]) ? o[head] : {}, rest.join('.'), v);
  if (v === undefined && !Object.keys(sub).length) delete out[head]; else out[head] = sub;
  return out;
}

// Card = {item, editable, reason, params}. reason is a catalogue key (rules.json.*) with its {params}; the editor shows t(reason, params).
// Anything the form cannot express stays in the card untouched.
// nested: a condition inside a group (groups nest one level only)
export function card(section, item, nested = false) {
  const reason = (r, params = {}) => ({ item, editable: false, reason: `rules.json.${r}`, params });
  if (!isObj(item)) return reason('notObject');
  const k = typeKey(section);
  const fields = TABLES[section][item[k]];
  if (!fields) return reason('unknown', { part: k, value: JSON.stringify(item[k]) });
  if (item.kind === 'group' && section === 'conditions') {
    if (nested) return reason('groupNested');
    if (!Array.isArray(item.conditions)) return reason('groupNoList');
  }
  const keys = fields.flatMap(fieldKeys);
  const known = new Set([k, ...keys]);
  const prefixes = new Set(keys.flatMap((x) => x.split('.').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('.'))));
  const extras = (o, pre) => Object.keys(o).flatMap((x) => {
    const p = pre + x;
    if (prefixes.has(p)) return isObj(o[x]) ? extras(o[x], `${p}.`) : [p];
    return known.has(p) ? [] : [p];
  });
  const extra = extras(item, '');
  return extra.length ? reason('extra', { keys: extra.join(', ') }) : { item, editable: true, reason: '', params: {} };
}

export function toForm(rule) {
  const { triggers, branches, ...meta } = rule;
  return {
    meta,
    triggers: (triggers || []).map((t) => card('triggers', t)),
    branches: (branches || []).map((b) => ({ ...b, conditions: (b.conditions || []).map((c) => card('conditions', c)), actions: (b.actions || []).map((a) => card('actions', a)) })),
  };
}

export function fromForm(form) {
  return {
    ...form.meta,
    triggers: form.triggers.map((c) => c.item),
    branches: form.branches.map(({ conditions, actions, ...rest }) => ({ ...rest, conditions: conditions.map((c) => c.item), actions: actions.map((a) => a.item) })),
  };
}

// the value a field shows now (undefined when the key is absent)
const shown = (n) => Math.round(n * 10000) / 100; // stored 0-1 -> percent with at most 2 decimals
function valueOf(item, field, ctx) {
  if (field.onoff && ctx && onOffOf(item, ctx)) return onOffOf(item, ctx);
  if (field.input === 'pushTarget') return (item.recipientType && `${item.recipientType}:${item.recipientId}`) || undefined;
  const v = get(item, field.key);
  if (field.input === 'toggle') return isObj(v) ? true : undefined;
  if (field.pct && typeof v === 'number') return shown(v);
  return v;
}

// ctx = {isPct(entityId)}: lets the form show 0-1 values of dimmers and shutters as 0-100 %
// [{...descriptor, label, options (translated), value, pct}] of the fields that apply to this item right now
export function fieldsOf(section, item, ctx) {
  const fields = (section === 'meta' ? META : TABLES[section][item[typeKey(section)]]) || [];
  return fields.filter((x) => !x.when || x.when(item, ctx)).map((x) => {
    const y = x.pct ? { ...x, pctKey: x.pct, pct: Boolean(ctx && ctx.isPct(get(item, x.pct))) } : x;
    const more = x.onoff && ctx && ctx.isDim && ctx.isDim(item.entityId) ? [['on', 'rules.op.on'], ['off', 'rules.op.off']] : [];
    // the wallbox takes start or stop, never toggle (schema.js)
    const wb = x.lk === 'rules.f.turn' && ctx && ctx.isWallbox && ctx.isWallbox(item.entityId);
    const options = wb ? [[true, 'rules.o.charge.true'], [false, 'rules.o.charge.false']] : x.options ? [...x.options, ...more] : null;
    return { ...y, label: t(wb ? 'rules.f.charge' : x.lk), ...(options ? { options: options.map(([v, k]) => [v, t(k)]) } : {}), value: valueOf(item, y, ctx) };
  });
}

// returns a new item; raw is the string a form control holds
export function applyField(item, field, raw) {
  const out = { ...item };
  const s = raw === undefined || raw === null ? '' : String(raw).trim();
  if (field.onoff && (s === 'on' || s === 'off')) return { ...item, op: s === 'on' ? '>' : '=', value: 0 };
  const set = (v) => { if (v === undefined) return fieldKeys(field).reduce((o, k) => put(o, k, undefined), item); return put(item, field.key, v); };
  if (field.input === 'children' || field.input === 'fixed') return item;
  if (field.input === 'toggle') return s === 'true' ? (isObj(get(item, field.key)) ? item : put(item, field.key, field.make())) : put(item, field.key, undefined);
  if (s === '') return get(item, field.key) === '' ? item : set(undefined); // an empty string that is already stored is left alone
  if (field.pct && Number.isFinite(Number(s))) { // percent shown, 0-1 stored; an untouched value keeps its stored digits
    const cur = get(item, field.key);
    return typeof cur === 'number' && String(shown(cur)) === s ? item : set(Math.round(Number(s) * 100) / 10000);
  }
  switch (field.input) {
    case 'list': return set(s.split(',').map((x) => x.trim()).filter(Boolean));
    case 'number': return set(Number.isFinite(Number(s)) ? Number(s) : s);
    case 'checkbox': return set(s === 'true' ? true : s === 'false' ? false : undefined);
    case 'select': { const o = field.options.find(([v]) => String(v) === s); return set(o ? o[0] : s); }
    case 'days': return set(s.split(',').map(Number));
    case 'multi': return set(s.split(','));
    case 'pushTarget': { const i = s.indexOf(':'); out.recipientType = s.slice(0, i); out.recipientId = s.slice(i + 1); return out; }
    default: {
      if (!field.infer) return set(s);
      if (String(get(item, field.key)) === s) return item; // untouched text keeps its original type
      return set(s === 'true' ? true : s === 'false' ? false : Number.isFinite(Number(s)) ? Number(s) : s);
    }
  }
}

// a fresh item with the defaults that make it a sensible starting point (required references are left for the user)
const DEFAULTS = {
  triggers: { time: { at: '07:00' }, astro: { event: 'sunrise' }, event: { op: '>' }, webhook: {} },
  conditions: { group: { conditions: [] }, device: { op: '=' }, variable: { op: '=' }, time: { from: '08:00', to: '20:00' }, weekday: { days: [1, 2, 3, 4, 5] }, season: { season: 'summer' }, sunPosition: { field: 'elevation', op: '>', value: 0 }, holiday: {}, calendarEvent: {} },
  actions: { switch: { on: true }, dim: { level: 100 }, shutter: { level: 0 }, slats: { level: 0 }, heating: { setPoint: 21 }, lock: { targetLockState: 'LOCKED' }, color: { hue: 0, saturationLevel: 1 }, colorTemperature: { value: 2700 }, wait: { delayS: 1 } },
};
export function newItem(section, type) {
  return { [typeKey(section)]: type, ...((DEFAULTS[section] || {})[type] || {}) };
}

// validateRule path -> id of the form control: 'branches[0].actions[2].level' -> 'f-branches-0-actions-2-level'
export const fieldId = (path) => `f-${String(path).replace(/\[(\d+)\]/g, '-$1').replace(/\./g, '-') || 'rule'}`;

// same regex as rowOfPath in lib/rules/schema.js (test compares them): the row a path belongs to
export const rowOfPath = (path) => (String(path).match(/^(?:triggers\[\d+\]|branches\[\d+\]\.conditions\[\d+\]\.conditions\[\d+\]|branches\[\d+\]\.(?:conditions|actions)\[\d+\]|branches\[\d+\]|[A-Za-z]\w*)/) || [''])[0];

// validateRule message -> [regex, key, shortKey]; display layer only, unknown messages stay English
const ERR_TABLE = [
  [/^unknown entity( or group)? (undefined|\w+)$/, 'rules.err.pickDevice', 'rules.err.pickDevice'],
  [/^unknown entity( or group)? "(?<id>.*)"$/, 'rules.err.deviceMissing', 'rules.ui.iss.device'],
  [/^unknown variable (undefined|\w+)$/, 'rules.err.pickVariable', 'rules.err.pickVariable'],
  [/^unknown variable "(?<id>.*)"$/, 'rules.err.variableMissing', 'rules.ui.iss.variable'],
  [/^unknown (time profile|calendar event|push (user|group)) /, 'rules.err.refMissing'],
  [/^name is required$/, 'rules.err.nameRequired'],
  [/^at least one trigger is required$/, 'rules.err.needTrigger'],
  [/^(text|to) is required$/, 'rules.err.required'],
  [/must be (?<min>-?[\d.]+)-(?<max>[\d.]+)/, 'rules.err.range'],
  [/^time must be HH:MM/, 'rules.err.time'],
  [/^date must be YYYY-MM-DD$/, 'rules.err.date'],
  [/^onForMin or onForS must be greater than 0$/, 'rules.err.onForAny'],
  [/must be a positive number$/, 'rules.err.positive'],
  [/must be a number >= 0$/, 'rules.err.nonNegative'],
  [/^\w+ needs a (?<need>[\w/]+) (entity|group), not (?<got>\w+)$/, 'rules.err.wrongKind'],
  [/^lock needs a single lock, not a group$/, 'rules.err.lockGroup'],
  [/^(?:text|name) must be at most (?<n>\d+) characters$/, 'rules.err.tooLong'],
  [/^\w+ must be text of at most (?<n>\d+) characters$/, 'rules.err.tooLong'],
  [/^name must be 1-40 characters/, 'rules.err.hookName'],
];
export const ERR_PATTERNS = ERR_TABLE.map((r) => r[0]);
const errHit = (msg) => { for (const [re, key, short] of ERR_TABLE) { const m = String(msg).match(re); if (m) return { key, short: short || 'rules.err.fix', params: { ...(m.groups || {}) } }; } return null; };
export const errorText = (msg) => { const h = errHit(msg); return h ? t(h.key, h.params) : msg; };
export const errorShort = (msg) => { const h = errHit(msg); return h && h.short !== 'rules.err.fix' ? t(h.short, h.params) : t('rules.err.fix'); };

// rows already sorted -> [{cat, rows}] by category (localeCompare base/numeric, '' last); stable, input untouched
export function groupRuleRows(rows) {
  const g = new Map();
  for (const r of rows) { const c = r.cat || ''; if (!g.has(c)) g.set(c, []); g.get(c).push(r); }
  return [...g.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }))).map((cat) => ({ cat, rows: g.get(cat) }));
}

export function errorsByPath(errors) {
  const m = new Map();
  for (const e of errors || []) {
    const id = fieldId(String(e.path).replace(/\.recipientType$/, '.recipientId')); // one control carries both
    m.set(id, [...(m.get(id) || []), e.message]);
  }
  return m;
}

// entities usable for `caps` (all when caps is empty), as [{room, items:[{id,label}]}] sorted by room then label
export function entityOptions(entities, caps) {
  const rooms = new Map();
  for (const e of entities) {
    if (caps && caps.length && !caps.includes(e.capability)) continue;
    const room = e.room || 'No room';
    rooms.set(room, [...(rooms.get(room) || []), { id: e.id, label: e.alias || e.name }]);
  }
  return [...rooms].sort((a, b) => a[0].localeCompare(b[0])).map(([room, items]) => ({ room, items: items.sort((a, b) => a.label.localeCompare(b.label)) }));
}

export const webhookUrl = (loc, port, https, name) => `${https ? 'https' : 'http'}://${loc.hostname}:${port}/api/v1/app/webhook/${name}`;

// presentation only: one branch (and so no ELSE, which needs a branch above it) shows as flat When / Only if / Then blocks
export const layoutMode = (rule) => (rule && Array.isArray(rule.branches) && rule.branches.length > 1 ? 'branches' : 'flat');
export const move = (list, i, d) => { const j = i + d; if (j < 0 || j >= list.length) return list; const out = list.slice(); [out[i], out[j]] = [out[j], out[i]]; return out; };

// ---- list search, import / export / copy (pure; the editor does the file and clipboard work) ---------------------------
// every word of q must occur in hay (case-insensitive)
export const RULE_SORTS = ['position', 'name', 'lastFired', 'enabled', 'category'];
export const RULE_SORT_DEFAULT = 'name'; // display only; 'position' (stored order) stays selectable as "Manual"
// Stable sort of list rows [{name,cat,enabled,pos,fired}]; empty category / never fired stay last in both directions.
export function sortRuleRows(rows, key, dir) {
  const k = RULE_SORTS.includes(key) ? key : 'position';
  const sign = dir === 'desc' ? -1 : 1;
  const nm = (a, b) => String(a.name).localeCompare(String(b.name), undefined, { sensitivity: 'base', numeric: true });
  const num = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v));
  const val = (r) => (k === 'name' ? r.name : k === 'category' ? (r.cat || null) : k === 'enabled' ? (r.enabled ? 1 : 0) : k === 'lastFired' ? num(r.fired) : num(r.pos));
  const cmp = (a, b) => {
    const x = val(a), y = val(b);
    if ((x === null) !== (y === null)) return x === null ? 1 : -1;
    let c = 0;
    if (x !== null) c = (typeof x === 'string' ? x.localeCompare(y, undefined, { sensitivity: 'base', numeric: true }) : x - y) * sign;
    return c || nm(a, b) || (num(a.pos) ?? 0) - (num(b.pos) ?? 0);
  };
  return rows.map((r, i) => [r, i]).sort((a, b) => cmp(a[0], b[0]) || a[1] - b[1]).map((x) => x[0]);
}
// rows [{hay,cat}]; q = search words, cat = '' (all) | NO_CAT | category name. Both must match.
export const NO_CAT = '__none__';
export const filterRuleRows = (rows, { q = '', cat = '' } = {}) => rows.filter((r) => matchTerms(r.hay, q) && (!cat || (cat === NO_CAT ? !r.cat : r.cat === cat)));
export const matchTerms = (hay, q) => { const h = String(hay).toLowerCase(); return String(q || '').toLowerCase().split(/\s+/).filter(Boolean).every((w) => h.includes(w)); };

const OPERATIONAL = ['id', 'position', 'lastFired', 'managedBy'];
const stripped = (rule) => { const out = { ...rule }; for (const k of OPERATIONAL) delete out[k]; return { ...out, enabled: false }; };

// text of an exported rule file -> {rule, note} or {error}. Never enabled; the server validates on save.
export function importRule(text) {
  let o;
  try { o = JSON.parse(text); } catch (err) { return { error: t('rules.json.badJson', { msg: err.message }) }; }
  if (isObj(o) && isObj(o.rule)) o = o.rule;
  if (!isObj(o)) return { error: t('rules.json.notRule') };
  const rule = stripped(o);
  const old = /"deviceId"/.test(JSON.stringify(rule)) && !/"entityId"/.test(JSON.stringify(rule));
  return { rule, note: old ? t('rules.json.oldExport') : '' };
}

// An old Advanced Rules file -> request bodies under the 64 KB admin limit (max = UTF-8 bytes per body).
// The tables go first (one body), then rules packed greedily. -> {batches, tooBig: [names], count} or {error}
const LEGACY_TABLES = ['variables', 'groups', 'timeProfiles', 'calendarEvents'];
const byteLen = (o) => new TextEncoder().encode(JSON.stringify(o)).length;
export function legacyBatches(obj, max = 60000) {
  let rules;
  const tables = {};
  if (Array.isArray(obj)) rules = obj;
  else if (isObj(obj) && Array.isArray(obj.rules)) { rules = obj.rules; for (const k of LEGACY_TABLES) if (Array.isArray(obj[k]) && obj[k].length) tables[k] = obj[k]; }
  else if (isObj(obj) && Array.isArray(obj.triggers)) rules = [obj];
  else return { error: t('rules.json.notLegacy') };
  const batches = [];
  const tooBig = [];
  if (Object.keys(tables).length) {
    if (byteLen(tables) > max) return { error: t('rules.json.tablesTooBig') };
    batches.push(tables);
  }
  const room = max - byteLen({ rules: [] });
  let cur = [];
  let size = 0;
  const flush = () => { if (cur.length) batches.push({ rules: cur }); cur = []; size = 0; };
  for (const r of rules) {
    const b = byteLen(r) + 1;
    if (b > room) { tooBig.push(isObj(r) && typeof r.name === 'string' ? r.name : t('rules.json.unnamed')); continue; }
    if (size + b > room || cur.length >= 200) flush();
    cur.push(r);
    size += b;
  }
  flush();
  return { batches, tooBig, count: rules.length };
}

// config.json of the old plugin (read in the browser only, never sent anywhere): a short show-only list of the few settings
// that exist as settings here too. Only whitelisted paths are read, each with a type check; secrets (smb, auth, keys, pins,
// smtp, push, external sources) are never looked at. -> [{labelKey, value, href}]
export function legacySettings(cfg) {
  if (!isObj(cfg)) return [];
  const at = (path) => path.split('.').reduce((o, k) => (isObj(o) ? o[k] : undefined), cfg);
  const month = (v) => Number.isInteger(v) && v >= 1 && v <= 12;
  const WHITELIST = [
    ['holidays.region', (v) => typeof v === 'string' && v.length > 0 && v.length <= 20, '/calendar'],
    ['holidays.includeChristmasEveAndNewYearsEve', (v) => typeof v === 'boolean', '/calendar'],
    ['seasons.springStartMonth', month, '/calendar'],
    ['seasons.summerStartMonth', month, '/calendar'],
    ['seasons.autumnStartMonth', month, '/calendar'],
    ['seasons.winterStartMonth', month, '/calendar'],
    ['cooldownSeconds', (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0, '/rules'],
    ['backup.scheduleHour', (v) => Number.isInteger(v) && v >= 0 && v <= 23, '/system'],
    ['backup.scheduleMinute', (v) => Number.isInteger(v) && v >= 0 && v <= 59, '/system'],
    ['backup.retentionDays', (v) => Number.isInteger(v) && v >= 0 && v <= 3650, '/system'],
    ['astro.source', (v) => typeof v === 'string' && v.length > 0 && v.length <= 40, '/calendar'],
  ];
  const out = [];
  for (const [p, ok, href] of WHITELIST) {
    const v = at(p);
    if (ok(v)) out.push({ labelKey: `migrate.settings.${p.replace(/\./g, '_')}`, value: String(v), href });
  }
  return out;
}

export const exportRule = (rule) => ({ name: `rule-${String(rule.name || 'rule').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'rule'}.json`, text: JSON.stringify(rule, null, 2) });

// suffix: the editor passes t('rules.copySuffix'); the default keeps the English form for callers without a catalogue
export const copyRule = (rule, suffix = ' (copy)') => ({ ...stripped(rule), name: `${rule.name || ''}${suffix}` });

// ---- builders: time windows, weekdays, typed values, picker -------------------------------------------------------------
// 'HH:MM' | 'sunrise' | 'sunset' with an optional +-minutes offset (same grammar as the engine's parseBoundary)
export function parseBoundary(ref) {
  const s = String(ref || '');
  const m = /^(sunrise|sunset)([+-]\d+)?$/.exec(s);
  return m ? { ref: m[1], offsetMin: m[2] ? Number(m[2]) : 0, fixed: '' } : { ref: 'fixed', offsetMin: 0, fixed: s };
}
export function formatBoundary({ ref, offsetMin, fixed }) {
  if (ref !== 'sunrise' && ref !== 'sunset') return String(fixed || '');
  const n = Math.trunc(Number(offsetMin)) || 0;
  return `${ref}${n > 0 ? '+' : ''}${n || ''}`;
}

// Monday first in the form; stored values stay 0 = Sunday
export const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
// day names and preset labels are catalogue keys (the editor translates them)
export const DAY_NAMES = [0, 1, 2, 3, 4, 5, 6].map((d) => `rules.day.${d}`);
export const DAY_PRESETS = [['rules.day.everyDay', [0, 1, 2, 3, 4, 5, 6]], ['rules.day.weekdays', [1, 2, 3, 4, 5]], ['rules.day.weekend', [0, 6]]];

export const ENUMS = { windowState: ['OPEN', 'TILTED', 'CLOSED'], doorState: ['OPEN', 'CLOSED'], lockState: ['LOCKED', 'UNLOCKED'] };
const PCT_CAPS = ['dimmer', 'shutter', 'colour'];
export const isPct = (e) => Boolean(e) && PCT_CAPS.includes(e.capability);
export const isDim = (e) => Boolean(e) && (e.capability === 'dimmer' || e.capability === 'colour');
// what the value field of an entity can suggest: options for a datalist, the unit, "now" text
export function valueHints(e) {
  if (!e) return { options: [], unit: '', pct: false, now: '' };
  const pct = isPct(e);
  const bool = e.capability === 'switch' || (e.state && typeof e.state.value === 'boolean');
  return { options: ENUMS[e.field] || (bool ? ['true', 'false'] : []), unit: pct ? '%' : e.unit || '', pct, now: e.text == null ? '' : String(e.text) };
}

// the trigger / condition / action type a picked device (or group `{kind}`, or 'var:<id>') implies; null = cannot be used here
export function typeForEntity(section, target) {
  const isVar = typeof target === 'string' && target.startsWith('var:');
  const cap = isVar || !target ? '' : target.capability || target.kind;
  if (section === 'triggers') return cap === 'button' ? 'keypress' : 'event';
  if (section === 'conditions') return isVar ? 'variable' : 'device';
  if (isVar) return 'variable';
  return ['dim', 'switch', 'shutter', 'heating', 'lock', 'hueScene'].find((t) => ACTION_CAPS[t].includes(cap)) || null; // dim first: a dimmer picked in the action list keeps becoming 'dim'
}

// entities of the sun & ventilation module (connector climate, device area:<id>, field stage / useSun): the quick-pick group in the
// trigger and condition add lists. Identified by connector + device + field, never by name; the label is alias || name.
const sunventRows = (entities, prefix, test) => (entities || []).filter((e) => e && e.connector === 'climate' && typeof e.deviceId === 'string' && e.deviceId.startsWith(prefix) && test(e))
  .map((e) => ({ id: e.id, field: e.field, label: e.alias || e.name }));
export const sunventPicks = (entities) => [
  ...sunventRows(entities, 'area:', (e) => (e.field === 'stage' && e.capability === 'measurement') || (e.field === 'useSun' && e.capability === 'signal')),
  ...sunventRows(entities, 'vent:', (e) => (['top', 'bottom'].includes(e.field) && e.capability === 'measurement') || (e.field === 'allowed' && e.capability === 'signal')),
].sort((a, b) => a.label.localeCompare(b.label));

// the item a quick pick creates: trigger 'changes' (no target value) or condition stage = 0 / use sun = on; null for a section without the group
export function itemFromSunvent(section, pick) {
  if (section !== 'triggers' && section !== 'conditions') return null;
  if (section === 'triggers') return { type: 'event', entityId: pick.id }; // as the starter rules: no op, no target value
  return { ...newItem(section, 'device'), entityId: pick.id, op: '=', value: ['useSun', 'allowed'].includes(pick.field) ? true : 0 };
}

// "Warning" entry in the add list (group Art): the configured climate warners (connector climate, capability alarm); none = no entry
export const isWarning = (e) => !!e && e.connector === 'climate' && e.capability === 'alarm';
export const warnPicks = (entities) => (entities || []).filter(isWarning);
// the normal device trigger / condition for a picked warner, value preset "warning active" (stored true/false like any boolean)
export function itemFromWarning(section, id) {
  if (section === 'triggers') return { type: 'event', entityId: id, op: '=', to: 'true' };
  if (section === 'conditions') return { ...newItem(section, 'device'), entityId: id, op: '=', value: true };
  return null;
}

// a device / variable condition gets a starting value from the live reading when it has none; numbers compare with < by default
export function prefill(section, item, live) {
  if (section !== 'conditions' || !(item.kind === 'device' || item.kind === 'variable') || live === undefined || live === null || item.value !== undefined || item.ref) return item;
  return { ...item, ...(typeof live === 'number' && item.op === '=' ? { op: '<' } : {}), value: live };
}

// entities (+ extra {id,label,room,capability,text}) for the picker dialog. caps = hard filter, hint = soft capability filter (all:true lifts it).
// onlyAvailable drops entities the registry marks unavailable. by: 'room' | 'type' | 'connector'. Returns {groups:[{name, items}], total, shown}; "No room" last.
// display category: the climate warners (frost, storm, heat, stale; only present when configured) are "warning", not an alarm device; pure display, never stored
export const pickCat = (r) => (r.connector === 'climate' && r.cap === 'alarm' ? 'warning' : r.cap);
export function pickList(entities, { q = '', caps, hint, all = false, by = 'room', used = new Set(), limit = 80, extra = [], onlyAvailable = false } = {}) {
  const hard = caps && caps.length ? caps : null;
  const soft = !all && hint && hint.length ? hint : null;
  const rows = [...entities.map((e) => ({ id: e.id, label: e.alias || e.name, name: e.name, room: e.room || 'No room', cap: e.capability, field: e.field || '', connector: e.connector || '', text: e.text == null ? '' : String(e.text), unit: e.unit || '', type: e.typeText || '', available: !(e.state && e.state.available === false) })), ...extra.map((x) => ({ available: true, field: '', connector: '', name: x.label, text: '', unit: '', ...x, cap: x.capability, room: x.room }))]
    .filter((r) => (!onlyAvailable || r.available) && (!hard || hard.includes(r.cap)) && (!soft || soft.includes(r.cap)) && matchTerms(`${r.label} ${r.name} ${r.room} ${r.cap} ${pickCat(r) === 'warning' ? tf('cap.warning', 'warning') : ''} ${r.field} ${r.connector} ${r.type || ''}`, q))
    .map((r) => ({ ...r, cat: pickCat(r), used: used.has(r.id) }));
  const bucket = new Map();
  for (const r of rows.slice().sort((a, b) => a.label.localeCompare(b.label))) {
    const g = by === 'type' ? r.cat : by === 'connector' ? (r.cap === 'scene' && r.connector === 'hue' ? 'hue-scenes' : r.connector || 'hm') : r.room;
    bucket.set(g, [...(bucket.get(g) || []), r]);
  }
  const names = [...bucket.keys()].sort((a, b) => (a === 'No room') - (b === 'No room') || a.localeCompare(b));
  let left = limit;
  const groups = [];
  for (const name of names) {
    const items = bucket.get(name).slice(0, Math.max(left, 0));
    left -= items.length;
    if (items.length) groups.push({ name, items });
  }
  return { groups, total: rows.length, shown: Math.min(rows.length, limit) };
}

// ---- undo / redo, simulator wording ------------------------------------------------------------------------------
// Snapshots are opaque strings. record(snap) is called with the state BEFORE a change; typing changes (opts.typing) share one
// snapshot per second so a word is one undo step. undo(cur) / redo(cur) take the current state and return the one to restore (or null).
export function createHistory(limit = 50) {
  let past = [];
  let future = [];
  let lastTyping = -Infinity;
  return {
    record(snap, { typing = false, now = Date.now() } = {}) {
      future = [];
      if (typing) { if (now - lastTyping < 1000) return; lastTyping = now; } else lastTyping = -Infinity;
      if (past[past.length - 1] === snap) return;
      past.push(snap);
      if (past.length > limit) past.shift();
    },
    undo(cur) { if (!past.length) return null; future.push(cur); lastTyping = -Infinity; return past.pop(); },
    redo(cur) { if (!future.length) return null; past.push(cur); lastTyping = -Infinity; return future.pop(); },
    clear() { past = []; future = []; lastTyping = -Infinity; },
    get canUndo() { return past.length > 0; },
    get canRedo() { return future.length > 0; },
  };
}

// verdict word + css class for a trace row; the word carries the meaning, colour only supports it
// [English word, css class]; the editor shows t(`rules.verdict.${key}`) and keeps this word as the fallback
export const VERDICT = { OK: ['Passed', 'pass'], DENIED: ['Failed', 'fail'], SKIP: ['Skipped', 'skip'], SIM: ['Simulated', 'sim'] };

// one-line reason a simulated rule would not fire: the first failed check, else "no trigger"
export function whyNot(result) {
  if (!result || result.fired) return '';
  const t = (result.trace || []).find((x) => x && x.verdict === 'DENIED');
  if (t) return `${t.scope}: ${t.text}${t.fact ? ` (${t.fact})` : ''}`;
  return tf('rules.ui.noTriggerNow', 'no trigger fires at this time');
}

// actions whose target is on a manual hold (lease) are skipped by the arbiter while "respect manual changes" is on
export function holdNotes(actions, entities, groups, respectOverride) {
  if (respectOverride === false || !Array.isArray(actions)) return [];
  const by = new Map((entities || []).map((e) => [e.id, e]));
  const notes = [];
  for (const a of actions) {
    if (!a || typeof a !== 'object') continue;
    const g = (groups || []).find((x) => x.id === a.entityId);
    for (const id of g ? g.members || [] : [a.entityId]) {
      const e = by.get(id);
      if (!e || !e.lease) continue;
      const until = e.lease.until ? new Date(e.lease.until).toLocaleTimeString([], { timeStyle: 'short' }) : '';
      notes.push(until ? tf('rules.ui.holdUntil', '{name} is on manual hold until {until}: the action would be held back', { name: e.alias || e.name, until }) : tf('rules.ui.hold', '{name} is on manual hold: the action would be held back', { name: e.alias || e.name }));
    }
  }
  return notes;
}

// ---- page views: the /rules hash decides which view is shown (list | editor | sim | log) -------------------------------------
// #rule=ID, #new, #ai-draft=ID and #editor are the editor; #sim[=ID] and #log[=ID] carry the open rule id so a reload keeps it; anything else is the list.
export function parseRoute(hash) {
  const h = String(hash || '');
  let m;
  if ((m = /^#rule=([^&]+)$/.exec(h))) { try { return { view: 'editor', rule: decodeURIComponent(m[1]) }; } catch { return { view: 'list' }; } }
  if (h === '#new') return { view: 'editor', isNew: true };
  if ((m = /^#ai-draft=([\w-]+)$/.exec(h))) return { view: 'editor', draft: m[1] };
  if (h === '#editor') return { view: 'editor' };
  if ((m = /^#(sim|log)(?:=([^&]+))?$/.exec(h))) { try { return m[2] ? { view: m[1], rule: decodeURIComponent(m[2]) } : { view: m[1] }; } catch { return { view: 'list' }; } }
  return { view: 'list' };
}
// state: { id, draft, loaded } of the rule in the editor; the inverse of parseRoute for what the editor holds
export function routeHash(view, { id = null, draft = null, loaded = false } = {}) {
  if (view === 'list') return '';
  if (view === 'editor') return id ? `#rule=${encodeURIComponent(id)}` : draft ? `#ai-draft=${draft}` : loaded ? '#new' : '#editor';
  return id ? `#${view}=${encodeURIComponent(id)}` : `#${view}`;
}

// ---- hide until configured --------------------------------------------------------------------------------------------------
// What each option needs before it can work: null = ready, else the page that fixes it and the catalogue key of the link text.
// L: {pushUsers, pushGroups, notifySettings ({smtp:{host}}), calendarSettings ({holidays:{region}}), calendarEvents, timeProfiles, groups}
export function setupNeeds(L = {}) {
  const n = (ok, href, key) => (ok ? null : { href, key: `rules.needs.${key}` });
  const len = (a) => (Array.isArray(a) ? a.length : 0);
  const smtp = (L.notifySettings && L.notifySettings.smtp) || {};
  const hol = (L.calendarSettings && L.calendarSettings.holidays) || {};
  return {
    push: n(len(L.pushUsers) + len(L.pushGroups) > 0, '/channels', 'push'),
    email: n(typeof smtp.host === 'string' && smtp.host.trim() !== '', '/channels', 'email'),
    holiday: n(typeof hol.region === 'string' && hol.region !== '', '/calendar', 'holiday'),
    calendarEvent: n(len(L.calendarEvents) > 0, '/calendar', 'calendarEvent'),
    profile: n(len(L.timeProfiles) > 0, '/schedules', 'profile'),
    groups: n(len(L.groups) > 0, '/groups', 'groups'),
  };
}
// Which types the add list offers: those that need setup are left out unless the rule already has one (existing items never vanish).
// byType: {push: 'push', ...} type -> needs key; present: Set of types already in the rule. Returns the omitted needs entries too.
export function visibleTypes(types, needs, byType, present = new Set()) {
  const hidden = types.filter((t) => byType[t] && needs[byType[t]] && !present.has(t));
  return { types: types.filter((t) => !hidden.includes(t)), missing: [...new Set(hidden.map((t) => byType[t]))].map((k) => needs[k]) };
}

// boolean entities: words instead of raw true/false. null = not boolean. Keys only (the editor translates); stored values stay true/false.
const BOOL_KIND = { alarm: 'warn', battery: 'low', switch: 'onoff' };
export function boolWords(e) {
  if (!e || !(e.capability in BOOL_KIND || (e.state && typeof e.state.value === 'boolean'))) return null;
  const k = BOOL_KIND[e.capability] || 'yesno';
  return { on: `rules.bool.${k}.on`, off: `rules.bool.${k}.off` };
}
// the value select: [['true', key], ['false', key]], the selected one ('' = none yet) and an unknown stored value that must stay visible
export function boolChoices(words, cur) {
  const s = cur === undefined || cur === null ? '' : String(cur);
  const known = s === 'true' || s === 'false' || s === '';
  return { options: [['true', words.on], ['false', words.off]], value: s, extra: known ? null : s };
}
// the live chip key for a boolean reading; null when the reading is not a boolean (the caller falls back to the plain text)
export const boolNowKey = (words, v) => (words && typeof v === 'boolean' ? (v ? words.on : words.off) : null);
