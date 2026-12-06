// /quick, pure client model (no DOM): form fields <-> API params, hash routing, step progress, error path -> step.
// Imported by quick.mjs and by test/quick-page-test.js. The hash only ever selects a view, it is never used to build a selector.

// field name -> kind of control: v value, n number, b checkbox, l list of ids (picker field or checked boxes)
export const FIELDS = {
  stairs: { name: 'v', sensorIds: 'l', buttonIds: 'l', lampIds: 'l', minutes: 'n', keepOn: 'b', darkMode: 'v', luxEntityId: 'v', luxBelow: 'n', sunBelowDeg: 'n', useWindow: 'b', from: 'v', to: 'v', dimLevel: 'n', respectOverride: 'b' },
  button: { name: 'v', buttonId: 'v', mode: 'v', level: 'n', lampIds: 'l', respectOverride: 'b' },
  brightness: { name: 'v', sensorId: 'v', onBelow: 'n', offAbove: 'n', dwellMin: 'n', level: 'n', lampIds: 'l', useWindow: 'b', from: 'v', to: 'v', respectOverride: 'b', restartGuard: 'b' },
};

// flat form values <-> the params object of the API
export function toParams(kind, f) {
  const { darkMode, luxEntityId, luxBelow, sunBelowDeg, useWindow, from, to, ...p } = f;
  if (kind === 'stairs') p.dark = darkMode === 'lux' ? { mode: 'lux', luxEntityId, luxBelow } : darkMode === 'sun' ? { mode: 'sun', sunBelowDeg } : { mode: 'none' };
  if (kind !== 'button') p.window = useWindow ? { from, to } : null;
  return p;
}
export const toForm = (p) => {
  const d = p.dark || {};
  return { ...p, darkMode: d.mode || 'none', luxEntityId: d.luxEntityId, luxBelow: d.luxBelow, sunBelowDeg: d.sunBelowDeg, useWindow: Boolean(p.window), from: p.window && p.window.from, to: p.window && p.window.to };
};

// What the first step offers. link: a purpose that is its own page; icon names come from /app/icons.mjs.
export const PURPOSES = [
  { key: 'stairs', kind: 'stairs', icon: 'light' },
  { key: 'button', kind: 'button', icon: 'power' },
  { key: 'brightness', kind: 'brightness', icon: 'sun' },
  { key: 'lighting', kind: null, icon: 'moon', link: '/lighting#new' },
  { key: 'appliances', kind: 'appliances', icon: 'washer' },
];
export const STEPS = ['purpose', 'trigger', 'target', 'when', 'review'];

const KIND = /^(stairs|button|brightness|appliances)$/;
const QID = /^[a-f0-9]{8}$/;
// '' list, #new chooser, #new=<kind> wizard, #edit=<qid> edit; anything else is the list
export function parseRoute(hash) {
  const h = String(hash || '').replace(/^#/, '');
  if (h === 'new') return { view: 'new' };
  const [k, v] = [h.slice(0, h.indexOf('=')), h.slice(h.indexOf('=') + 1)];
  if (h.includes('=') && k === 'new' && KIND.test(v)) return { view: 'wizard', kind: v };
  if (h.includes('=') && k === 'edit' && QID.test(v)) return { view: 'edit', id: v };
  return { view: 'list' };
}
export function routeHash(view, { kind, id } = {}) {
  if (view === 'new') return '#new';
  if (view === 'wizard' && KIND.test(kind || '')) return `#new=${kind}`;
  if (view === 'edit' && QID.test(id || '')) return `#edit=${id}`;
  return '';
}

// does any picked lamp (entity or group) accept a dim level? lamps = candidate rows {id, capability}
export const hasDim = (ids, lamps) => (ids || []).some((id) => { const l = (lamps || []).find((x) => x.id === id); return l && (l.capability === 'dimmer' || l.capability === 'colour'); });

// API error path -> step name; 'when' collects everything about timing and conditions, an unknown path ends up at the review
const TRIGGER = new Set(['sensorIds', 'buttonIds', 'buttonId', 'sensorId']);
const TARGET = new Set(['lampIds', 'dimLevel', 'level']);
const WHEN = new Set(['minutes', 'keepOn', 'dark', 'window', 'mode', 'onBelow', 'offAbove', 'dwellMin', 'respectOverride', 'restartGuard']);
export function stepOf(path) {
  const head = String(path || '').split(/[.[]/)[0];
  if (head === 'kind') return 'purpose';
  if (TRIGGER.has(head)) return 'trigger';
  if (TARGET.has(head)) return 'target';
  if (WHEN.has(head)) return 'when';
  return 'review';
}

// progress of the step strip: [purpose, trigger, target, when, review] as booleans for a flat form (toForm shape); review needs a passing preview
const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
export function stepsDone(kind, f, previewOk = false) {
  const has = (k) => Array.isArray(f[k]) && f[k].length > 0;
  const trigger = kind === 'stairs' ? has('sensorIds') : kind === 'button' ? Boolean(f.buttonId) : kind === 'brightness' ? Boolean(f.sensorId) : false;
  const target = has('lampIds');
  const when = kind === 'stairs' ? num(f.minutes, 1, 120) : kind === 'button' ? ['shortLong', 'toggle'].includes(f.mode) : num(f.onBelow, 1, 100000) && num(f.offAbove, 1, 100000) && f.offAbove > f.onBelow;
  return [true, trigger, target, trigger && target && when, trigger && target && when && Boolean(previewOk)].map(Boolean);
}
