'use strict';

const assert = require('node:assert');
const { openDb } = require('../lib/core/db');
const { Calendar } = require('../lib/core/calendar');
const { refreshSchoolHolidays, getStatus, CHECK_INTERVAL_MS } = require('../lib/core/schoolHolidays');

function freshStore() {
  return new Calendar({ db: openDb(':memory:') });
}

const BAVARIA_RESPONSE = [
  { id: '1', startDate: '2026-07-27', endDate: '2026-09-07',
    name: [{ language: 'DE', text: 'Sommerferien' }], nationwide: false,
    subdivisions: [{ code: 'DE-BY' }] },
  { id: '2', startDate: '2026-12-23', endDate: '2027-01-05',
    name: [{ language: 'DE', text: 'Weihnachtsferien' }], nationwide: false,
    subdivisions: [{ code: 'DE-BY' }] },
];

const AT_MIXED_RESPONSE = [
  { id: '1', startDate: '2026-12-24', endDate: '2027-01-06',
    name: [{ language: 'DE', text: 'Weihnachtsferien' }], nationwide: true },
  { id: '2', startDate: '2027-02-08', endDate: '2027-02-13',
    name: [{ language: 'DE', text: 'Semesterferien (Wien, NÖ)' }], nationwide: false },
];

async function main() {
  // --- successful fetch populates events ------------------------------------
  const store1 = freshStore();
  const ok = await refreshSchoolHolidays({
    store: store1, region: 'DE-BY',
    fetchJson: async (url) => {
      assert.ok(url.includes('countryIsoCode=DE'));
      assert.ok(url.includes('subdivisionCode=DE-BY'));
      return BAVARIA_RESPONSE;
    },
  });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.imported, 2);
  const events1 = store1.listCalendarEvents();
  assert.strictEqual(events1.length, 2);
  assert.ok(events1.every((e) => e.source === 'schoolHolidays'));
  assert.ok(events1.some((e) => e.name === 'Sommerferien' && e.startDate === '2026-07-27' && e.endDate === '2026-09-07'));

  // --- ids are stable across refreshes (rules can reference a row) -----------
  const ids = () => store1.listCalendarEvents().map((e) => e.id).sort();
  const before = ids();
  assert.ok(before.every((i) => /^school-[0-9a-f]{16}$/.test(i)));
  await refreshSchoolHolidays({ store: store1, region: 'DE-BY', fetchJson: async () => [...BAVARIA_RESPONSE, BAVARIA_RESPONSE[0]] });
  assert.deepStrictEqual(ids(), before, 'same ids after a second refresh; identical rows are deduped');

  // --- empty region skips fetching entirely, inert/disabled result ----------
  let called = false;
  const disabled = await refreshSchoolHolidays({
    store: store1, region: '', fetchJson: async () => { called = true; return []; },
  });
  assert.strictEqual(called, false, 'no network call is made when the region is empty');
  assert.strictEqual(disabled.ok, true);
  assert.strictEqual(disabled.skipped, true);
  // Existing rows from the previous fetch are untouched by a disabled run.
  assert.strictEqual(store1.listCalendarEvents().length, 2);

  // --- fetch failure leaves existing cached rows untouched, ok:false --------
  const failed = await refreshSchoolHolidays({
    store: store1, region: 'DE-BY', fetchJson: async () => { throw new Error('network down'); },
  });
  assert.strictEqual(failed.ok, false);
  assert.ok(failed.error);
  assert.strictEqual(store1.listCalendarEvents().length, 2, 'a failed refresh must not wipe out previously imported rows');

  // --- re-fetch replaces (not duplicates) previous schoolHolidays rows ------
  const refetched = await refreshSchoolHolidays({
    store: store1, region: 'DE-BY',
    fetchJson: async () => [BAVARIA_RESPONSE[0]],
  });
  assert.strictEqual(refetched.ok, true);
  assert.strictEqual(refetched.imported, 1);
  assert.strictEqual(store1.listCalendarEvents().length, 1, 'the previous fetch\'s rows are replaced, not duplicated');

  // --- a manual entry is never touched by a refresh --------------------------
  const store2 = freshStore();
  store2.saveCalendarEvent({ id: 'manual-1', name: 'Urlaub', startDate: '2026-01-01', endDate: '2026-01-10', source: 'manual' });
  await refreshSchoolHolidays({ store: store2, region: 'DE-BY', fetchJson: async () => BAVARIA_RESPONSE });
  const events2 = store2.listCalendarEvents();
  assert.strictEqual(events2.length, 3);
  assert.ok(events2.some((e) => e.id === 'manual-1' && e.source === 'manual'), 'a manual entry survives a schoolHolidays refresh');

  // --- Austria: only nationwide:true entries are imported --------------------
  const store3 = freshStore();
  const at = await refreshSchoolHolidays({
    store: store3, region: 'AT',
    fetchJson: async (url) => {
      assert.ok(!url.includes('subdivisionCode'), 'AT is queried without a subdivisionCode filter');
      return AT_MIXED_RESPONSE;
    },
  });
  assert.strictEqual(at.ok, true);
  assert.strictEqual(at.imported, 1);
  const events3 = store3.listCalendarEvents();
  assert.strictEqual(events3.length, 1);
  assert.strictEqual(events3[0].name, 'Weihnachtsferien');

  // --- an unparseable region never throws, comes back as ok:false ----------
  const badRegion = await refreshSchoolHolidays({
    store: freshStore(), region: 'XX-YY', fetchJson: async () => { throw new Error('should not be called'); },
  });
  assert.strictEqual(badRegion.ok, false);
  assert.ok(badRegion.error);

  // --- getStatus: cached within the TTL, does not re-invoke fetchJson -------
  const store4 = freshStore();
  let calls = 0;
  const fetchJson = async () => { calls++; return BAVARIA_RESPONSE; };

  const first = await getStatus({ store: store4, region: 'DE-BY', fetchJson });
  assert.strictEqual(first.fromCache, false, 'the first call is always a fresh check');
  assert.strictEqual(calls, 1);

  const second = await getStatus({ store: store4, region: 'DE-BY', fetchJson });
  assert.strictEqual(second.fromCache, true, 'a second call within the TTL is served from cache');
  assert.strictEqual(calls, 1, 'a cache hit never re-invokes fetchJson');

  const forced = await getStatus({ store: store4, region: 'DE-BY', force: true, fetchJson });
  assert.strictEqual(forced.fromCache, false, 'force:true always performs a fresh check');
  assert.strictEqual(calls, 2);

  assert.ok(CHECK_INTERVAL_MS > 0);

  console.log('schoolHolidays: all assertions passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
