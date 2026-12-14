// /lighting editor: pure helpers (no DOM), unit-tested in test/lighting-page-test.js. The server (lib/lighting/model.js) stays the
// authority; this only drives the step strip and maps an API error to the step that holds the field.
export const STEPS = ['lamps', 'dark', 'light', 'times', 'review'];

const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const mmdd = (s) => typeof s === 'string' && /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(s);

// area: the object collect() builds; returns booleans in STEPS order, review needs a passing preview
export function stepsDone(area, previewOk = false) {
  const a = area || {};
  const d = a.dark || {};
  const lamps = typeof a.name === 'string' && a.name.trim() !== '' && Array.isArray(a.lamps) && a.lamps.length >= 1 && a.lamps.length <= 8;
  const dark = d.mode === 'lux' ? num(d.luxBelow, 0, 100000) && num(d.luxAbove, 0, 100000) && d.luxAbove > d.luxBelow : d.mode === 'sun' && num(d.sunBelowDeg, -18, 10);
  const light = !(a.motion && a.motion.enabled) || (Array.isArray(a.motionIds) && a.motionIds.length >= 1);
  const c = a.curfew || {};
  const times = (!c.enabled || (typeof c.from === 'string' && typeof c.to === 'string' && c.from !== '' && c.from !== c.to))
    && (a.events || []).every((e) => typeof e.name === 'string' && e.name.trim() !== '' && mmdd(e.from) && mmdd(e.to));
  const all = lamps && dark && light && times;
  return [lamps, dark, light, times, all && Boolean(previewOk)].map(Boolean);
}

// English LightingError text of the server -> step name
export function stepOfError(msg) {
  const m = String(msg || '');
  if (/lamp/i.test(m)) return 'lamps';
  if (/dark|lux|sun/i.test(m)) return 'dark';
  if (/motion/i.test(m)) return 'light';
  if (/curfew|event/i.test(m)) return 'times';
  return 'review';
}

// candidate rows of GET /api/v1/lighting -> device-picker data (same shape as pickData in quick.mjs)
export function toPick(rows, groupLabel) {
  const r = rows || [];
  return {
    entities: r.filter((x) => !x.group).map((x) => ({ id: x.id, name: x.name, room: x.room, capability: x.capability, connector: x.connector, text: x.text, state: { available: x.available } })),
    extra: r.filter((x) => x.group).map((g) => ({ id: g.id, label: g.name, room: groupLabel, capability: g.capability, text: '' })),
  };
}

// field path (server `field` or an issue path) -> catalogue key of the text shown at the control; indices are dropped
const ERR_KEYS = {
  name: 'lighting.err.name', lamps: 'lighting.err.lamps', 'dark.luxEntityId': 'lighting.err.luxSensor', motionIds: 'lighting.err.motionSource', triggerIds: 'lighting.err.motionSource',
  'curfew.from': 'lighting.err.curfew', 'events.name': 'lighting.err.eventName', 'events.from': 'lighting.err.eventDate', 'events.to': 'lighting.err.eventDate',
  baseline: 'lighting.err.look', 'motion.look': 'lighting.err.look', 'events.look': 'lighting.err.look',
};
export const errKey = (path) => ERR_KEYS[String(path).replace(/\.\d+(?=\.)/g, '')] || null;

// server message for field 'lamps' -> {key, params}; null = unknown, the caller shows the message itself (never "choose a lamp")
const LAMP_ERRS = [
  [/^lamps must list /, 'lighting.err.lamps'],
  [/already used in another area(?:: (.+))?$/, 'lighting.err.lampTaken'],
  [/^a lamp is listed twice$/, 'lighting.err.lampTwice'],
  [/^unknown entity /, 'lighting.err.lampUnknown'],
  [/cannot be used as a lamp$/, 'lighting.err.lampUnsupported'],
  [/^at most (\d+) lamps after expanding groups$/, 'lighting.err.lampsExpanded'],
];
export function lampError(msg) {
  for (const [re, key] of LAMP_ERRS) {
    const m = re.exec(String(msg || ''));
    if (m) return { key, params: { what: m[1] || '' } };
  }
  return null;
}

// field path -> wizard step that holds the control
export function stepOfPath(path) {
  const p = String(path);
  if (p === 'name' || p === 'lamps') return 'lamps';
  if (p.startsWith('dark.')) return 'dark';
  if (p.startsWith('curfew') || p.startsWith('events')) return 'times';
  if (p === 'motionIds' || p === 'triggerIds' || p === 'baseline' || p.startsWith('motion.') || p.startsWith('baseline.')) return 'light';
  return 'review';
}

// what the server would refuse and that the browser can see by itself: [{path, key}] in step order; Save and Preview stop on the
// first one without a request (the server's `field` stays the backstop)
export function issues(area) {
  const a = area || {};
  const d = a.dark || {};
  const out = [];
  const add = (path) => out.push({ path, key: errKey(path) });
  if (typeof a.name !== 'string' || a.name.trim() === '') add('name');
  if (!Array.isArray(a.lamps) || a.lamps.length < 1) add('lamps');
  if (d.mode === 'lux' && !d.luxEntityId) add('dark.luxEntityId');
  if (a.motion && a.motion.enabled && !((a.motionIds || []).length || (a.triggerIds || []).length)) add('motionIds');
  const c = a.curfew || {};
  if (c.enabled && (!c.from || !c.to || c.from === c.to)) add('curfew.from');
  (a.events || []).forEach((e, i) => {
    if (typeof e.name !== 'string' || e.name.trim() === '') add(`events.${i}.name`);
    if (!mmdd(e.from)) add(`events.${i}.from`);
    if (!mmdd(e.to)) add(`events.${i}.to`);
  });
  return out;
}
