'use strict';

// Climate reason / status codes -> household-language text. The code is {key, p}; zones.js desired() produces
// `why`, climate.js produces `statusWhy`. Times travel as epoch ms in p and are formatted here, so the same code
// reads right in German and English. The English `reason` / `status` strings stay as developer/audit strings.
const i18n = require('../core/i18n');

const num = (lang, n) => i18n.fmtNumber(lang, Math.round(n * 10) / 10).replace('-', '−');

// p fields by kind: temperatures (°C, one decimal), times (ms)
const TEMPS = ['value', 'outdoor', 'target', 'extra', 'fmin', 'ref'];
const TIMES = ['time', 'until', 'nextMs'];

// codes with an optional part use a second catalogue key
function variant(ns, key, p) {
  if (ns === 'why' && key === 'manual' && p.until == null) return 'manualOpen';
  if (ns === 'why' && key === 'summer' && typeof p.outdoor !== 'number') return 'summerPlain';
  if (ns === 'why' && key === 'comfort' && !(p.extra > 0)) return 'comfortPlain';
  return key;
}

// climateText: decision reason (why), statusText: zone status (statusWhy); unknown keys fall back to the key via t()
function render(ns, code, lang, tz) {
  if (!code || !code.key) return '';
  const T = (k, p) => i18n.t(lang, k, p);
  const p = {};
  for (const [k, v] of Object.entries(code.p || {})) {
    if (TEMPS.includes(k) && typeof v === 'number') p[k] = num(lang, v);
    else if (TIMES.includes(k) && typeof v === 'number') p[k] = i18n.fmtTime(lang, v, tz);
    else if (v !== null && v !== undefined) p[k] = v;
  }
  if (code.key === 'manual') p.actor = (code.p || {}).actor || T('climate.why.someone');
  if ('nextMs' in (code.p || {})) p.resume = (code.p || {}).nextMs ? T('climate.status.resumeAt', { time: p.nextMs }) : T('climate.status.resumeNext');
  if (code.key === 'changedByRule') p.source = T(`climate.status.source.${(code.p || {}).source}`);
  const text = T(`climate.${ns}.${variant(ns, code.key, code.p || {})}`, p);
  // reference-sensor compensation: one extra sentence part, for every decision it can lift
  return ns === 'why' && (code.p || {}).ref > 0 ? `${text} ${T('climate.why.refAdd', p)}` : text;
}

const climateText = (code, lang = i18n.household(), tz = 'UTC') => render('why', code, lang, tz);
const statusText = (code, lang = i18n.household(), tz = 'UTC') => render('status', code, lang, tz);

// every code the code base can produce, for the catalogue check in the tests
const WHY_KEYS = ['unavailable', 'manual', 'manualOpen', 'pausedRule', 'paused', 'summer', 'summerPlain', 'window', 'away', 'eco', 'presence', 'ecoSchedule', 'comfort', 'comfortPlain', 'someone', 'refAdd'];
const STATUS_KEYS = ['wouldSet', 'set', 'manual', 'starting', 'sending', 'hcu', 'unavailable', 'partly', 'changedByRule', 'changedAtDevice', 'resumeAt', 'resumeNext', 'source.rule', 'source.scene'];

module.exports = { climateText, statusText, WHY_KEYS, STATUS_KEYS };
