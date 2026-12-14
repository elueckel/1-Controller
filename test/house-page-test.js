'use strict';
// /house "Grundwerte": read-only overview. States, deep links, GET only, and no secret, host, recipient or entity id in the HTML.
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { openDb, setSetting } = require('../lib/core/db');
const { Calendar } = require('../lib/core/calendar');
const { Notify } = require('../lib/core/notify');
const { NAV } = require('../lib/web/adminShell');
const { createHouseRoutes, houseFacts, housePage } = require('../lib/web/housePage');
const i18n = require('../lib/core/i18n');

const db = openDb(':memory:');
i18n.init(db);
const notify = new Notify({ db });
const SECRETS = ['FAKE-smtp-pass-1', 'FAKE-smtp-user-1', 'fake-mail.invalid', 'FAKE-ntfy-key-1', 'FAKE-wu-key-1', 'FAKE-station-pw-1', 'FAKE-sigen-pw-1', 'FAKE-lock-pin-1', 'fake-report@example.invalid', 'FAKE-recipient-1', 'hm:FAKE-entity:0:power'];
notify.setSettings({ push: { serverUrl: 'https://ntfy.sh' }, smtp: { host: 'fake-mail.invalid', user: 'FAKE-smtp-user-1', password: 'FAKE-smtp-pass-1' } });
db.prepare('INSERT INTO push_users (id, name, key) VALUES (?, ?, ?)').run('p1', 'FAKE-recipient-1', 'FAKE-ntfy-key-1');
setSetting(db, 'wunderground', { apiKey: 'FAKE-wu-key-1', upload: { stationPassword: 'FAKE-station-pw-1' } });
setSetting(db, 'sigencloud', { password: 'FAKE-sigen-pw-1' });
setSetting(db, 'hm.lockPins', { L1: 'FAKE-lock-pin-1' });

const calendar = new Calendar({ db });
const deps = {
  db, calendar, notify,
  energy: { settings: () => ({ pvPower: 'hm:FAKE-entity:0:power', heatPumpPower: null }) },
  costs: { settings: () => ({ consumers: [], heatPumpInHome: true, battery: { efficiencyPct: 90, capacityKWh: null }, billing: { day: 1, yearStartMonth: 1, prepayEur: null } }), hasTariff: () => false, spot: { settings: () => ({ enabled: false, zone: 'DE-LU' }) } },
  forecast: { settings: () => ({ enabled: false, provider: 'open-meteo', pv: { kWp: 9.5, arrays: [] } }) },
  manager: { settings: () => ({ battery: { reservePct: 10, maxChargeKW: 3 } }) },
  climate: { settings: () => ({ enabled: false, inputs: {}, facades: [] }), status: () => ({ zones: 2 }) },
  ecowitt: { status: () => ({ hasStation: false }) },
  wunderground: { status: () => ({ hasApiKey: true }) },
  recorder: { state: 'ok', list: () => [{ entityId: 'hm:FAKE-entity:0:power' }] },
  mailReports: { settings: () => ({ enabled: true, to: 'fake-report@example.invalid' }) },
};

const state = (id) => houseFacts(deps, 'de').find((f) => f.id === id).state;
assert.strictEqual(state('location'), 'fallback', 'no location: Berlin is shown as a fallback');
assert.strictEqual(state('batteryPlan'), 'fallback', 'untouched manager defaults');
assert.strictEqual(state('battery'), 'missing');
assert.strictEqual(state('tariff'), 'missing');
assert.strictEqual(state('pv'), 'ok');
assert.strictEqual(state('forecast'), 'off');
assert.strictEqual(state('climateMode'), 'info');
calendar.setHome({ latitude: 50, longitude: 10, timeZoneId: 'Europe/Berlin' });
assert.strictEqual(state('location'), 'ok');

// every link goes to a menu page, and an anchor exists in the source of that page
const hrefs = new Set(NAV.flatMap((g) => g.items.map((i) => i[0])));
const SRC = ['web/corePages.js', 'connectors/forecast/routes.js', 'history/costsRoutes.js', 'history/routes.js', 'dashboards/routes.js'].map((f) => fs.readFileSync(path.join(__dirname, '../lib', f), 'utf8')).join('\n');
for (const f of houseFacts(deps, 'de').filter((x) => x.href)) {
  const [page, anchor] = f.href.split('#');
  assert.ok(hrefs.has(page), `${f.id}: ${page} is in NAV`);
  if (anchor && !anchor.startsWith('tab=')) assert.ok(SRC.includes(`id="${anchor}"`) || SRC.includes(`'${anchor}'`), `${f.id}: anchor ${anchor}`);
}

for (const lang of ['de', 'en']) {
  const html = housePage(deps, lang);
  // deny: nothing secret or internal reaches the page
  for (const s of SECRETS) assert.ok(!html.includes(s), `${lang}: ${s} in the page`);
  const main = html.slice(html.indexOf('<main'));
  assert.ok(!/<(form|input|select|button type="submit")\b/.test(main), `${lang}: read-only`);
  assert.ok(!/<script(?![^>]*\bsrc=)/.test(html), `${lang}: no inline script`);
  assert.ok(!/house\.[a-z]+\./.test(main), `${lang}: no raw catalogue key`);
}

// GET /house only
const route = createHouseRoutes(deps);
const res = { writeHead() {}, end() {} };
assert.strictEqual(route({ method: 'GET' }, res, { url: '/house' }), true);
for (const method of ['POST', 'PUT', 'DELETE']) assert.strictEqual(route({ method }, res, { url: '/house' }), false, method);
assert.strictEqual(route({ method: 'GET' }, res, { url: '/devices' }), false);
console.log('house-page: ok');
