'use strict';

/**
 * lib/schoolHolidays.js -- fetches German/Austrian/Swiss school holiday
 * (Schulferien) date ranges for config.holidays.region and writes them into
 * the calendar_events table as source:'schoolHolidays' rows, so the already
 * existing kind:'calendarEvent' rule condition (lib/db.js, commit 554cfb7)
 * can reference them live. Purely the data-population side - it never
 * touches the condition logic itself.
 *
 * Same "fetch external API, cache, degrade gracefully, never throw" shape as
 * lib/updateChecker.js - see that file for the pattern this mirrors.
 */

const crypto = require('node:crypto');

const BASE_URL = 'https://openholidaysapi.org';
// Unlike a GitHub release listing, school holiday dates essentially never
// change once published - a daily refresh is already generous headroom.
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

async function defaultFetchJson(url) {
  const res = await fetch(url);
  const body = await res.json();
  if (!res.ok) {
    throw new Error((body && body.message) || res.statusText);
  }
  return body;
}

// This plugin's holidays.region setting stores plain ISO 3166-2 codes
// ('DE-BY', 'CH-ZH', 'AT') that double as openholidaysapi.org's own
// subdivisionCode for DE/CH with no translation needed - only the leading
// country prefix needs pulling out for countryIsoCode.
function buildUrl(region) {
  const country = region.split('-')[0];
  if (!['DE', 'AT', 'CH'].includes(country)) {
    throw new Error(`Unknown country code in region "${region}"`);
  }
  // validFrom/validTo may span at most ~3 years (the API answers 400
  // otherwise) - this window (current year through next year) comfortably
  // covers a holiday like Christmas that straddles the year boundary.
  const year = new Date().getFullYear();
  const params = new URLSearchParams({
    countryIsoCode: country,
    languageIsoCode: 'DE',
    validFrom: `${year}-01-01`,
    validTo: `${year + 1}-12-31`,
  });
  // Austria's own subdivisionCode is a German-abbreviation string with
  // umlauts (AT-BL, AT-KÄ, AT-NÖ, ...), not the ISO code this plugin's
  // region setting stores - and that setting only ever holds a bare 'AT'
  // (no Bundesland) because AT's *public* holidays are nationwide, unlike
  // its *school* holidays, which do vary by Bundesland. Rather than guess
  // one, the subdivisionCode filter is omitted entirely for AT and
  // parseEntries() below keeps only nationwide:true periods.
  if (country !== 'AT') params.set('subdivisionCode', region);
  return `${BASE_URL}/SchoolHolidays?${params.toString()}`;
}

function parseEntries(entries, region) {
  if (!Array.isArray(entries)) throw new Error('Unerwartetes Antwortformat von openholidaysapi.org');
  const country = region.split('-')[0];
  return entries
    .filter((e) => country !== 'AT' || e.nationwide === true)
    .map((e) => {
      const names = e && e.name;
      const nameEntry = (Array.isArray(names) && (names.find((n) => n.language === 'DE') || names[0])) || null;
      return {
        name: (nameEntry && nameEntry.text) || 'Schulferien',
        startDate: e && e.startDate,
        endDate: e && e.endDate,
      };
    })
    // ponytail: CH may list several overlapping entries per canton for
    // intra-canton school-type variants (Volksschule vs. Berufsschule,
    // distinguished only by extra groups/tags fields) - rather than pick
    // "the right one", all returned entries are imported as separate
    // calendar events; a little redundancy in the list beats silently
    // dropping a real holiday period.
    .filter((e) => e.startDate && e.endDate);
}

// Never throws - a network outage, a malformed response, or a region string
// that doesn't parse to a known country must never wipe out already-imported
// school holidays, so on failure the existing calendar_events rows are left
// untouched.
async function refreshSchoolHolidays({ store, region, fetchJson = defaultFetchJson }) {
  const checkedAt = Date.now();
  if (!region) {
    // Matches how the kind:'holiday' condition already treats an empty
    // region as "always false" (commit 8885892) - nothing configured, so
    // nothing to fetch.
    return { ok: true, skipped: true, imported: 0, error: null, checkedAt };
  }
  try {
    const entries = parseEntries(await fetchJson(buildUrl(region)), region);

    // stable ids: a rule that references a row survives the next refresh
    const rows = new Map();
    entries.forEach((e) => rows.set(`school-${crypto.createHash('sha1').update(`${e.name}|${e.startDate}|${e.endDate}`).digest('hex').slice(0, 16)}`, e));
    store.deleteCalendarEventsBySource('schoolHolidays');
    rows.forEach((e, id) => store.saveCalendarEvent({
      id, name: e.name, category: 'Schulferien',
      startDate: e.startDate, endDate: e.endDate, source: 'schoolHolidays',
    }));

    return { ok: true, skipped: false, imported: rows.size, error: null, checkedAt };
  } catch (err) {
    return { ok: false, skipped: false, imported: 0, error: err.message || String(err), checkedAt };
  }
}

// Cache wrapper - module-level, one entry, deliberately caching errors too
// (an API outage must not re-hit the network on every single page render).
// Also invalidated by a region change, since a stale cache would otherwise
// keep reporting the previous region's result for up to CHECK_INTERVAL_MS.
let cache = null; // { status, region, fetchedAt }

async function getStatus({ store, region, force = false, fetchJson } = {}) {
  const fresh = cache && cache.region === region && (Date.now() - cache.fetchedAt) < CHECK_INTERVAL_MS;
  if (fresh && !force) return { ...cache.status, fromCache: true };
  const status = await refreshSchoolHolidays({ store, region, fetchJson });
  cache = { status, region, fetchedAt: Date.now() };
  return { ...status, fromCache: false };
}

module.exports = { refreshSchoolHolidays, getStatus, CHECK_INTERVAL_MS };
