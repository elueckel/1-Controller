'use strict';
// Server copy of lib/web/app/i18n.mjs (t/tn/formatters); test/i18n-test.js checks both agree.
// Language is never taken from the browser: settings row `ui` = {lang}, optional users.lang override.
// Formatters use Intl.DateTimeFormat().formatToParts for zone arithmetic only (like astro.js): ICU may lack German locale data.
const fs = require('fs');
const path = require('path');
const { getSetting, setSetting } = require('./db');

const LANGS = ['de', 'en'];
const DIR = path.join(__dirname, '..', 'web', 'app');

// ponytail: catalogue files are `export default <JSON>;` so the browser imports them as-is and Node strips the wrapper
// instead of relying on require(esm). Ceiling: strict JSON only (no comments, trailing commas).
function readModuleJson(file) {
  const src = fs.readFileSync(path.join(DIR, file), 'utf8').trim();
  return JSON.parse(src.replace(/^export default /, '').replace(/;$/, ''));
}

const cat = {};
for (const l of LANGS) cat[l] = readModuleJson(`i18n-${l}.mjs`);

const fill = (s, params) => (params ? s.replace(/\{(\w+)\}/g, (m, k) => (k in params ? String(params[k]) : m)) : s);

function t(lang, key, params) {
  const v = cat[lang] && cat[lang][key];
  return typeof v === 'string' ? fill(v, params) : key;
}

function tn(lang, key, n, params) {
  return t(lang, `${key}.${n === 1 ? 'one' : 'other'}`, { n, ...params }).replace(/^(.*)\.(one|other)$/, '$1');
}

let db = null;
let house = 'de';
function init(d) {
  db = d;
  const l = getSetting(d, 'ui', {}).lang;
  house = LANGS.includes(l) ? l : 'de';
}
function household() { return house; }
function setHousehold(lang) {
  if (!LANGS.includes(lang)) throw new Error('language must be de or en');
  if (db) setSetting(db, 'ui', { lang });
  house = lang;
  return house;
}
function langFor(user) { return (user && user.lang) || house; }

function fmtNumber(lang, n, digits) {
  if (!Number.isFinite(n)) return String(n);
  const s = digits == null ? String(Math.round(n * 1000) / 1000) : n.toFixed(digits);
  const [int, frac] = s.replace('-', '').split('.');
  const grouped = int.replace(/\B(?=(\d{3})+$)/g, lang === 'de' ? '.' : ',');
  const neg = s.startsWith('-') && /[1-9]/.test(s);
  return (neg ? '-' : '') + grouped + (frac ? (lang === 'de' ? ',' : '.') + frac : '');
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

function fmtTime(lang, ms, tz) { const p = parts(ms, tz); return `${p.hour}:${p.minute}`; }
function fmtDate(lang, ms, tz) {
  const p = parts(ms, tz);
  return lang === 'de' ? `${p.day}.${p.month}.${p.year}` : `${p.day}/${p.month}/${p.year}`;
}
function fmtDateTime(lang, ms, tz) { return `${fmtDate(lang, ms, tz)}, ${fmtTime(lang, ms, tz)}`; }

function fmtAgo(lang, ms, now) {
  const s = Math.max(0, (now - ms) / 1000);
  if (s < 45) return t(lang, 'ago.now');
  const m = Math.round(s / 60);
  if (m < 60) return tn(lang, 'ago.minutes', m);
  const h = Math.round(s / 3600);
  if (h < 24) return tn(lang, 'ago.hours', h);
  return tn(lang, 'ago.days', Math.round(s / 86400));
}

module.exports = { LANGS, readModuleJson, t, tn, init, household, setHousehold, langFor, fmtNumber, fmtTime, fmtDate, fmtDateTime, fmtAgo };
