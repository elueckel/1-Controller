// Browser copy of lib/core/i18n.js (t/tn/formatters). Keep both in step; test/i18n-test.js checks they agree.
// The catalogue is loaded by the caller (setMessages), never imported here; the language is never read from the browser.
// Formatters use Intl.DateTimeFormat().formatToParts only for the zone arithmetic: locale data may be English-only.
const all = {};
let cur = 'de';

export function setMessages(lang, msgs) { all[lang] = msgs; cur = lang; }
export function lang() { return cur; }

const fill = (s, params) => (params ? s.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)) : s);

export function t(key, params) {
  const v = all[cur] && all[cur][key];
  return typeof v === 'string' ? fill(v, params) : key;
}

export function tn(key, n, params) {
  return t(`${key}.${n === 1 ? 'one' : 'other'}`, { n, ...params }).replace(/^(.*)\.(one|other)$/, '$1');
}

export function fmtNumber(n, digits) {
  if (!Number.isFinite(n)) return String(n);
  const s = digits == null ? String(Math.round(n * 1000) / 1000) : n.toFixed(digits);
  const [int, frac] = s.replace('-', '').split('.');
  const grouped = int.replace(/\B(?=(\d{3})+$)/g, cur === 'de' ? '.' : ',');
  const neg = s.startsWith('-') && /[1-9]/.test(s);
  return (neg ? '-' : '') + grouped + (frac ? (cur === 'de' ? ',' : '.') + frac : '');
}

const dtfs = new Map();
function parts(ms, tz) {
  let f = dtfs.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    dtfs.set(tz, f);
  }
  const o = {};
  for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value;
  return o;
}

export function fmtTime(ms, tz) { const p = parts(ms, tz); return `${p.hour}:${p.minute}`; }
export function fmtDate(ms, tz) {
  const p = parts(ms, tz);
  return cur === 'de' ? `${p.day}.${p.month}.${p.year}` : `${p.day}/${p.month}/${p.year}`;
}
export function fmtDateTime(ms, tz) { return `${fmtDate(ms, tz)}, ${fmtTime(ms, tz)}`; }

export function fmtAgo(ms, now) {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 45) return t('ago.now');
  const m = Math.round(s / 60);
  if (m < 60) return tn('ago.minutes', m);
  const h = Math.round(s / 3600);
  if (h < 24) return tn('ago.hours', h);
  return tn('ago.days', Math.round(s / 86400));
}
