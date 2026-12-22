'use strict';
// Public holidays for Germany (16 Bundeslaender), Austria (nationwide) and
// Switzerland (26 Kantone) - offline, no API, hand-rolled calendar math in the
// same style as lib/astro.js. Used as a rule CONDITION only: "is today/
// tomorrow a holiday", "is today a bridge day".

// Anonymous Gregorian algorithm (Meeus/Jones/Butcher). Returns the Gregorian
// {month, day} of Easter Sunday for `year`.
function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return { month, day };
}

// Calendar-only date arithmetic. UTC-based Date math avoids DST surprises,
// same reasoning as astro.js's nthWeekdayOfMonth().
function addDays(year, month, day, n) {
  const d = new Date(Date.UTC(year, month - 1, day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

// 0 = Sunday .. 6 = Saturday, same convention as astro.js's localWeekday().
function weekdayOf(year, month, day) {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function easterOffset(year, offsetDays) {
  const e = easterSunday(year);
  return addDays(year, e.month, e.day, offsetDays);
}

// Buss- und Bettag: the Wednesday before November 23rd - by definition
// strictly before, so it always falls between the 16th and the 22nd.
function bussUndBettag(year) {
  for (let day = 22; day >= 16; day--) {
    if (weekdayOf(year, 11, day) === 3) return { month: 11, day };
  }
  return { month: 11, day: 16 }; // unreachable, keeps the function total
}

// Jeune genevois: the Thursday following the first Sunday of September.
function jeuneGenevois(year) {
  for (let day = 1; day <= 7; day++) {
    if (weekdayOf(year, 9, day) === 0) return addDays(year, 9, day, 4);
  }
  return { month: 9, day: 11 }; // unreachable
}

// --- Germany -----------------------------------------------------------------

function germanNationwide(year) {
  return [
    { month: 1, day: 1 },
    easterOffset(year, -2),  // Karfreitag
    easterOffset(year, 1),   // Ostermontag
    { month: 5, day: 1 },
    easterOffset(year, 39),  // Christi Himmelfahrt
    easterOffset(year, 50),  // Pfingstmontag
    { month: 10, day: 3 },
    { month: 12, day: 25 },
    { month: 12, day: 26 },
  ];
}

const DE_REGIONAL_DEFS = {
  dreikoenige: () => ({ month: 1, day: 6 }),
  fronleichnam: (year) => easterOffset(year, 60),
  mariaHimmelfahrt: () => ({ month: 8, day: 15 }),
  weltkindertag: () => ({ month: 9, day: 20 }),
  reformationstag: () => ({ month: 10, day: 31 }),
  allerheiligen: () => ({ month: 11, day: 1 }),
  bussUndBettag: (year) => bussUndBettag(year),
  frauentag: () => ({ month: 3, day: 8 }),
};

// Bundesland-level only; municipality exceptions (Fronleichnam in parts of
// Bavaria/Saxony/Thuringia, Mariae Himmelfahrt in parts of Bavaria) are a
// documented simplification, out of scope.
const DE_REGIONAL = {
  'DE-BW': ['dreikoenige', 'fronleichnam', 'allerheiligen'],
  'DE-BY': ['dreikoenige', 'fronleichnam', 'allerheiligen'],
  'DE-BE': ['frauentag'],
  'DE-BB': ['reformationstag'],
  'DE-HB': ['reformationstag'],
  'DE-HH': ['reformationstag'],
  'DE-HE': ['fronleichnam'],
  'DE-MV': ['reformationstag', 'frauentag'],
  'DE-NI': ['reformationstag'],
  'DE-NW': ['fronleichnam', 'allerheiligen'],
  'DE-RP': ['fronleichnam', 'allerheiligen'],
  'DE-SL': ['fronleichnam', 'mariaHimmelfahrt', 'allerheiligen'],
  'DE-SN': ['reformationstag', 'bussUndBettag'],
  'DE-ST': ['dreikoenige', 'reformationstag'],
  'DE-SH': ['reformationstag'],
  'DE-TH': ['weltkindertag', 'reformationstag'],
};

function germanHolidays(year, region) {
  const regional = (DE_REGIONAL[region] || []).map((name) => DE_REGIONAL_DEFS[name](year));
  return [...germanNationwide(year), ...regional];
}

// --- Austria -------------------------------------------------------------
// Nationwide only, no regions. Karfreitag is deliberately NOT included: it
// stopped being a public holiday in 2019 after an ECJ ruling.

function austrianHolidays(year) {
  return [
    { month: 1, day: 1 },
    { month: 1, day: 6 },
    easterOffset(year, 1),   // Ostermontag
    { month: 5, day: 1 },
    easterOffset(year, 39),  // Christi Himmelfahrt
    easterOffset(year, 50),  // Pfingstmontag
    easterOffset(year, 60),  // Fronleichnam
    { month: 8, day: 15 },
    { month: 10, day: 26 },
    { month: 11, day: 1 },
    { month: 12, day: 8 },
    { month: 12, day: 25 },
    { month: 12, day: 26 },
  ];
}

// --- Switzerland ---------------------------------------------------------
// Only 1. August is truly federal; everything else varies by canton. Each
// entry applies to every canton unless `only` (allow-list) or `exclude`
// (deny-list) narrows it.
const CH_HOLIDAYS = [
  { get: () => ({ month: 1, day: 1 }) },                                  // Neujahr
  { get: () => ({ month: 8, day: 1 }) },                                  // Bundesfeiertag
  { get: (y) => easterOffset(y, 39) },                                    // Auffahrt
  { get: () => ({ month: 12, day: 25 }) },                                // Weihnachten
  // ponytail: no confirmed canton-level exception found for Stephanstag in
  // research; treated as all 26 as a soft default rather than guessed.
  { get: () => ({ month: 12, day: 26 }) },                                // Stephanstag
  { get: (y) => easterOffset(y, -2), exclude: ['CH-TI', 'CH-VS'] },       // Karfreitag
  { get: (y) => easterOffset(y, 1), exclude: ['CH-VS'] },                 // Ostermontag
  { get: (y) => easterOffset(y, 50), exclude: ['CH-VS'] },                // Pfingstmontag
  { get: (y) => easterOffset(y, 60),
    only: ['CH-AI', 'CH-JU', 'CH-LU', 'CH-NW', 'CH-OW', 'CH-SZ', 'CH-TI', 'CH-UR', 'CH-VS', 'CH-ZG'] }, // Fronleichnam
  { get: () => ({ month: 8, day: 15 }),
    only: ['CH-LU', 'CH-NW', 'CH-OW', 'CH-SZ', 'CH-TI', 'CH-UR', 'CH-VS', 'CH-ZG', 'CH-AI', 'CH-JU'] }, // Maria Himmelfahrt
  { get: () => ({ month: 3, day: 19 }), only: ['CH-NW', 'CH-SZ', 'CH-TI', 'CH-UR', 'CH-VS'] },          // St. Josef
  { get: () => ({ month: 11, day: 1 }),
    only: ['CH-AG', 'CH-AI', 'CH-FR', 'CH-GL', 'CH-GR', 'CH-JU', 'CH-LU', 'CH-NW', 'CH-OW', 'CH-SG',
            'CH-SZ', 'CH-SO', 'CH-TI', 'CH-UR', 'CH-VS', 'CH-ZG'] },                                    // Allerheiligen
  { get: () => ({ month: 12, day: 8 }),
    only: ['CH-AG', 'CH-AI', 'CH-FR', 'CH-GR', 'CH-LU', 'CH-NW', 'CH-OW', 'CH-SZ', 'CH-TI', 'CH-UR',
            'CH-VS', 'CH-ZG'] },                                                                        // Maria Empfaengnis
  // ponytail: statutory-only subset - other cantons treat this as de-facto
  // free but inconsistently, so deliberately conservative here.
  { get: () => ({ month: 1, day: 2 }), only: ['CH-BE', 'CH-TG', 'CH-VD'] },                             // Berchtoldstag
  { get: (y) => jeuneGenevois(y), only: ['CH-GE'] },                                                    // Jeune genevois
  { get: () => ({ month: 6, day: 23 }), only: ['CH-JU'] },                                              // Fete de l'Independance
  { get: () => ({ month: 12, day: 31 }), only: ['CH-GE'] },                                             // Restauration de la Republique
  { get: () => ({ month: 3, day: 1 }), only: ['CH-NE'] },                                               // Instauration de la Republique
];

function appliesToCanton(entry, region) {
  if (entry.only) return entry.only.includes(region);
  if (entry.exclude) return !entry.exclude.includes(region);
  return true;
}

function swissHolidays(year, region) {
  return CH_HOLIDAYS.filter((h) => appliesToCanton(h, region)).map((h) => h.get(year));
}

// --- dispatch --------------------------------------------------------------

function holidaysFor(year, regionCode) {
  if (regionCode.startsWith('DE-')) return germanHolidays(year, regionCode);
  if (regionCode === 'AT') return austrianHolidays(year);
  if (regionCode.startsWith('CH-')) return swissHolidays(year, regionCode);
  return [];
}

// date: {year, month, day}, the same shape astro.js's localDate() returns.
// regionCode: e.g. 'DE-BY', 'AT', 'CH-ZH' - '' or null means "disabled".
function isHoliday(date, regionCode) {
  if (!regionCode) return false;
  const list = holidaysFor(date.year, regionCode);
  return list.some((h) => h.month === date.month && h.day === date.day);
}

// Heiligabend/Silvester are NOT legal public holidays anywhere in DE/AT/CH -
// deliberately kept out of isHoliday()'s table. This is a separate, opt-in
// concern (config.holidays.includeChristmasEveAndNewYearsEve) applied only by
// the 'today'/'tomorrow' holiday condition in rulesEngine.js, never by
// isBridgeDay() below.
function isChristmasEveOrNewYearsEve(date) {
  return date.month === 12 && (date.day === 24 || date.day === 31);
}

// A Monday is a bridge day if the following Tuesday is a holiday; a Friday
// is a bridge day if the preceding Thursday is a holiday.
function isBridgeDay(date, regionCode) {
  if (!regionCode) return false;
  const wd = weekdayOf(date.year, date.month, date.day);
  if (wd === 1) return isHoliday(addDays(date.year, date.month, date.day, 1), regionCode);
  if (wd === 5) return isHoliday(addDays(date.year, date.month, date.day, -1), regionCode);
  return false;
}

// For the settings <select>: valid region codes grouped by country, with
// German-language labels for the Bundesland/Kanton names.
const REGIONS = {
  DE: [
    ['DE-BW', 'Baden-Württemberg'], ['DE-BY', 'Bayern'], ['DE-BE', 'Berlin'],
    ['DE-BB', 'Brandenburg'], ['DE-HB', 'Bremen'], ['DE-HH', 'Hamburg'],
    ['DE-HE', 'Hessen'], ['DE-MV', 'Mecklenburg-Vorpommern'], ['DE-NI', 'Niedersachsen'],
    ['DE-NW', 'Nordrhein-Westfalen'], ['DE-RP', 'Rheinland-Pfalz'], ['DE-SL', 'Saarland'],
    ['DE-SN', 'Sachsen'], ['DE-ST', 'Sachsen-Anhalt'], ['DE-SH', 'Schleswig-Holstein'],
    ['DE-TH', 'Thüringen'],
  ].map(([code, label]) => ({ code, label })),
  AT: [{ code: 'AT', label: 'Österreich (bundesweit)' }],
  CH: [
    ['CH-ZH', 'Zürich'], ['CH-BE', 'Bern'], ['CH-LU', 'Luzern'], ['CH-UR', 'Uri'],
    ['CH-SZ', 'Schwyz'], ['CH-OW', 'Obwalden'], ['CH-NW', 'Nidwalden'], ['CH-GL', 'Glarus'],
    ['CH-ZG', 'Zug'], ['CH-FR', 'Freiburg'], ['CH-SO', 'Solothurn'], ['CH-BS', 'Basel-Stadt'],
    ['CH-BL', 'Basel-Landschaft'], ['CH-SH', 'Schaffhausen'], ['CH-AR', 'Appenzell Ausserrhoden'],
    ['CH-AI', 'Appenzell Innerrhoden'], ['CH-SG', 'St. Gallen'], ['CH-GR', 'Graubünden'],
    ['CH-AG', 'Aargau'], ['CH-TG', 'Thurgau'], ['CH-TI', 'Tessin'], ['CH-VD', 'Waadt'],
    ['CH-VS', 'Wallis'], ['CH-NE', 'Neuenburg'], ['CH-GE', 'Genf'], ['CH-JU', 'Jura'],
  ].map(([code, label]) => ({ code, label })),
};

// Public holiday as the 'today'/'tomorrow' holiday check and the profile onHoliday see it.
function isPublicHoliday(date, regionCode, includeEves) {
  return isHoliday(date, regionCode) || (!!includeEves && isChristmasEveOrNewYearsEve(date));
}

const ymdStr = (d) => `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;
const isSchoolEvent = (e) => e && (e.source === 'schoolHolidays' || String(e.category || '').trim().toLowerCase() === 'schulferien');

// School day-off on a date from the calendar events ({id: {startDate,endDate,source,category}}), both ends inclusive.
// known=false: no school-holiday rows at all or the date lies after the last imported end -> callers treat it as a normal school day.
function schoolHolidayOn(date, eventsById) {
  const day = ymdStr(date);
  let on = false;
  let maxEnd = '';
  for (const e of Object.values(eventsById || {})) {
    if (!isSchoolEvent(e)) continue;
    if (e.endDate > maxEnd) maxEnd = e.endDate;
    if (day >= e.startDate && day <= e.endDate) on = true;
  }
  return { on, known: on || (maxEnd !== '' && day <= maxEnd) };
}

// Profile onHoliday {school, public, at}: undefined = run normally, null = do not fire today, 'HH:MM' = replacement time.
function holidayAtFor(profile, { school, public: pub }) {
  const h = profile && profile.onHoliday;
  if (!h || !((h.school && school) || (h.public && pub))) return undefined;
  return h.at ? h.at : null;
}

module.exports = { easterSunday, addDays, weekdayOf, isHoliday, isBridgeDay, isChristmasEveOrNewYearsEve, isPublicHoliday, schoolHolidayOn, holidayAtFor, REGIONS };
