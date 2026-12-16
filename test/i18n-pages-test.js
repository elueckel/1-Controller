'use strict';
// P0: generic "migrated pages stay German-by-default and English-capable" check.
// A later slice that migrates a page adds it to MIGRATED_PAGES (and its browser module to MIGRATED_MODULES) and fixes what fails.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Users } = require('../lib/core/users');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { Backups } = require('../lib/core/backup');
const { createSystemRoutes } = require('../lib/web/systemRoutes');
const i18n = require('../lib/core/i18n');
const { Variables } = require('../lib/core/variables');
const { RuleStore } = require('../lib/rules/store');
const { Panels } = require('../lib/panels/store');
const { createPanelsRoutes } = require('../lib/web/panelsApi');
const { Groups } = require('../lib/core/variables');
const { Calendar } = require('../lib/core/calendar');
const { createCorePages } = require('../lib/web/corePages');
const { createLogRoutes } = require('../lib/web/logRoutes');
const { Events } = require('../lib/core/events');
const { Notify } = require('../lib/core/notify');
const { createChannelsRoutes } = require('../lib/web/channelsRoutes');
const { createPushRoutes } = require('../lib/web/pushRoutes');
const { WebPush } = require('../lib/core/webpush');
const { Recorder } = require('../lib/history/recorder');
const { Aggregates } = require('../lib/history/aggregates');
const { createHistoryRoutes } = require('../lib/history/routes');
const { createEnergy } = require('../lib/history/energy');
const { createHmRoutes } = require('../lib/connectors/homematic/routes');
const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
const { createShellyRoutes } = require('../lib/connectors/shelly/routes');
const { HueConnector } = require('../lib/connectors/hue/HueConnector');
const { createHueRoutes } = require('../lib/connectors/hue/routes');
const { PresenceConnector } = require('../lib/connectors/presence/PresenceConnector');
const { createPresenceRoutes } = require('../lib/connectors/presence/routes');
const { SigenergyConnector } = require('../lib/connectors/sigenergy/SigenergyConnector');
const { createSigenergyRoutes } = require('../lib/connectors/sigenergy/routes');
const { EcowittConnector } = require('../lib/connectors/ecowitt/EcowittConnector');
const { createEcowittRoutes } = require('../lib/connectors/ecowitt/routes');
const { WundergroundConnector } = require('../lib/connectors/wunderground/WundergroundConnector');
const { createIdeasRoutes } = require('../lib/web/ideasRoutes');
const { createMailReportsRoutes } = require('../lib/web/mailReportsRoutes');
const { MailReports } = require('../lib/history/mailReports');
const { createWundergroundRoutes } = require('../lib/connectors/wunderground/routes');
const { ForecastConnector } = require('../lib/connectors/forecast/ForecastConnector');
const { createForecastRoutes } = require('../lib/connectors/forecast/routes');
const { createWarningsRoutes } = require('../lib/web/warningsRoutes');
const { Climate } = require('../lib/climate/climate');
const { createClimateRoutes } = require('../lib/climate/routes');
const { createAiRoutes } = require('../lib/web/aiApi');
const { AiDrafts } = require('../lib/ai/drafts');
const { NAV } = require('../lib/web/adminShell');
const { Appliances } = require('../lib/connectors/derived/appliances');
const { createDerivedRoutes } = require('../lib/connectors/derived/routes');
const { createTlsRoutes } = require('../lib/web/tlsRoutes');
const { createExternalRoutes } = require('../lib/web/externalRoutes');
const { ExtGuard } = require('../lib/core/extGuard');
const { createQuickRoutes } = require('../lib/web/quickRoutes');
const { createLightingRoutes } = require('../lib/lighting/routes');
const { Lighting } = require('../lib/lighting/controller');
const { createKeysRoutes } = require('../lib/web/keysRoutes');
const { KeyLog } = require('../lib/rules/keys');
const { createCosts } = require('../lib/history/costs');
const { createCostsRoutes } = require('../lib/history/costsRoutes');
const { createDashboardRoutes } = require('../lib/dashboards/routes');
const { Manager } = require('../lib/manager/manager');
const { createHouseRoutes } = require('../lib/web/housePage');
const { createAboutRoutes } = require('../lib/web/aboutRoutes');

const MIGRATED_PAGES = ['/', '/devices', '/system', '/setup', '/password', '/help', '/panels', '/groups', '/log', '/variables', '/schedules', '/calendar', '/history', '/recording', '/push', '/hm', '/hcu', '/shelly', '/hue', '/sigenergy', '/ecowitt', '/wunderground', '/forecast', '/warnings', '/climate', '/shading', '/channels', '/rules', '/ai', '/appliances', '/mail-reports', '/migrate', '/integration-guide', '/starter-ideas', '/ai-settings', '/tls', '/quick', '/lighting', '/external', '/people', '/integrations', '/sunvent', '/ventilation', '/keys'];
// NAV pages that are knowingly not migrated. A new page must be migrated (MIGRATED_PAGES) or be listed here with a reason.
const EXCEPTIONS = [];
const MIGRATED_MODULES = ['setup.mjs', 'system.mjs', 'help.mjs', 'help-page.mjs', 'shell.mjs', 'ui.mjs', 'devices.mjs', 'groups.mjs', 'groups-model.mjs', 'log.mjs', 'variables.mjs', 'schedules.mjs', 'calendar.mjs', 'channels.mjs', 'alerts.mjs', 'push.mjs', 'ecowitt.mjs', 'wunderground.mjs', 'forecast.mjs', 'warnings.mjs', 'weather-source.mjs', 'climate.mjs', 'rules-editor.mjs', 'rules-picker.mjs', 'rules-model.mjs', 'rules-ai.mjs', 'ai.mjs', 'appliances.mjs', 'mail-reports.mjs', 'migrate.mjs', 'integrations.mjs', 'ideas.mjs', 'panels.mjs', 'panels-model.mjs', 'tls.mjs', 'quick.mjs', 'hue.mjs', 'lighting.mjs', 'lighting-model.mjs', 'device-picker.mjs', 'quick-model.mjs', 'recording.mjs', 'recording-model.mjs', 'sunvent.mjs', 'sunvent-sim.mjs', 'keys.mjs', 'keys-learn.mjs'];
MIGRATED_MODULES.push('search.mjs', 'search-model.mjs');
MIGRATED_MODULES.push('sigenergy-cloud.mjs'); // card #cloud of /sigenergy
MIGRATED_MODULES.push('keys-wizard.mjs');
MIGRATED_PAGES.push('/dashboards/costs');
MIGRATED_PAGES.push('/energy-costs');
MIGRATED_PAGES.push('/tariffs');
MIGRATED_PAGES.push('/about');
MIGRATED_MODULES.push('costs.mjs');
MIGRATED_PAGES.push('/dashboards');
MIGRATED_MODULES.push('dashboards.mjs', 'dashboards-model.mjs');
MIGRATED_MODULES.push('manager.mjs');
MIGRATED_PAGES.push('/presence');
MIGRATED_MODULES.push('presence.mjs');
MIGRATED_MODULES.push('hcu-publish.mjs');
MIGRATED_PAGES.push('/dashboards/energy', '/dashboards/climate', '/dashboards/weather', '/dashboards/manager', '/house');
// Proper nouns / acronyms that are the same in every language. Keep small and explicit.
const BRANDS = ['1 Controller', "Let's Encrypt", 'Admin', 'HCU', 'SMB', 'PIN', 'OK', 'ntfy', 'SMTP', 'Shelly', 'Sigenergy', 'Ecowitt', 'Open-Meteo', 'Open-Meteo.com', 'Cloudflare', 'Deutsch', 'English', 'Wunderground', 'Homematic IP', 'Homematic', 'Fritzbox', 'URL', 'API', 'AI', 'Modbus', 'LAN', 'UTC', 'IP', 'ID', 'System', 'Integration', 'Variable', 'Google / Gmail', 'Outlook / Microsoft 365', 'Apple / iCloud Mail', '1&1 / IONOS', 'Telekom / T-Online', 'GMX', 'OpenAI', 'max_tokens', 'max_completion_tokens', 'Face ID']; // System/Integration/Variable: same word in German and English
// Fixture data of this test (device/user names, rooms, fake hosts).
const FIXTURE = ['Lamp', 'Rollo', 'Süd', 'Outdoor', 'Anna', 'Bad', 'Berlin', 'Europe', 'nas', 'Haustür', 'Keller', 'invalid', 'localhost', ...Object.values(require('../lib/core/holidays').REGIONS).flat().map((r) => r.label)]; // region names are place names, the same in every language
const IGNORE = new RegExp(`(?:${[...BRANDS, ...FIXTURE].sort((a, b) => b.length - a.length).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'g');
const hasWords = (s) => /\p{L}{3,}/u.test(s.replace(/https?:\/\/\S+/g, ' ').replace(IGNORE, ' '));
const unesc = (s) => s.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// visible text nodes + aria-label/placeholder/title values of a rendered page
function visibleStrings(html) {
  const h = html.replace(/<(script|style|code|pre)\b[\s\S]*?<\/\1>/gi, ' ');
  const out = [];
  for (const m of h.matchAll(/\s(?:aria-label|placeholder|title)="([^"]*)"/g)) out.push(unesc(m[1]).trim());
  for (const s of h.replace(/<[^>]*>/g, '\n').split('\n')) out.push(unesc(s).replace(/\s+/g, ' ').trim());
  return out.filter(Boolean);
}
// throws when de == en for the whole page or an identical German/English text node holds a non-allowlisted word
function checkText(page, de, en) {
  const a = visibleStrings(de);
  const b = visibleStrings(en);
  assert.notDeepStrictEqual([...a].sort(), [...b].sort(), `${page}: German and English render are identical`);
  const inEn = new Set(b);
  for (const s of a) if (inEn.has(s) && hasWords(s)) assert.fail(`${page}: text "${s}" is identical in de and en (untranslated?)`);
}
// every card has a data-help that exists in the index; every indexed anchor of this page exists
function checkHelp(page, html, index) {
  // the /help page is the help itself: its cards carry no ? button (help-test.js agrees)
  if (page !== '/help') for (const c of html.split('<section class="card"').slice(1)) {
    const m = /data-help="([^"]*)"/.exec(c.split('</section>')[0]);
    assert.ok(m, `${page}: card without data-help: ${c.slice(0, 80)}`);
    assert.ok(index[m[1]], `${page}: data-help ${m[1]} not in help index`);
  }
  for (const [id, e] of Object.entries(index)) if (e.page === page && e.anchor) assert.ok(html.includes(`id="${e.anchor}"`), `${page}: anchor ${e.anchor} of ${id} missing`);
}
// text literals handed to user-visible sinks in a browser module must be translated (t(...)) or allowlisted
function checkSource(file, src) {
  const s = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
  const Q = '([\'"`])((?:\\\\.|(?!\\1)[^\\\\])*)\\1';
  const sinks = [
    `textContent\\s*[:=]\\s*${Q}`, `\\bsay\\(\\s*${Q}`, `\\bel\\(\\s*['"][\\w-]+['"]\\s*,\\s*(?:\\{[^{}]*\\}|null|undefined)\\s*,\\s*${Q}`,
    `\\b(?:placeholder|title|aria-label)['"]?\\s*:\\s*${Q}`, `\\bconfirm\\(\\s*${Q}`,
  ];
  for (const re of sinks) {
    for (const m of s.matchAll(new RegExp(re, 'g'))) {
      const lit = m[2].replace(/\$\{[^}]*\}/g, ' ');
      if (hasWords(lit)) assert.fail(`${file}: hard-coded text ${m[0].slice(0, 80)}`);
    }
  }
}

(async () => {
  // self-check: the checks must fail on a hard-coded English word
  assert.throws(() => checkText('/fake', '<p>Settings</p><h1>Titel</h1>', '<p>Settings</p><h1>Title</h1>'), /identical in de and en/);
  assert.throws(() => checkText('/fake', '<p>Same</p>', '<p>Same</p>'), /identical/);
  assert.doesNotThrow(() => checkText('/fake', '<p>Speichern</p><b>PIN</b><script>Save</script>', '<p>Save</p><b>PIN</b>'));
  assert.throws(() => checkHelp('/fake', '<section class="card"><h2>Hi</h2></section>', {}), /without data-help/);
  assert.throws(() => checkSource('fake.mjs', "el('button', {}, 'Save');"), /hard-coded/);
  assert.throws(() => checkSource('fake.mjs', "x.textContent = 'Saved';"), /hard-coded/);
  assert.throws(() => checkSource('fake.mjs', "say('Done');"), /hard-coded/);
  assert.throws(() => checkSource('fake.mjs', "b.setAttribute({ 'aria-label': 'Close' });"), /hard-coded/);
  assert.doesNotThrow(() => checkSource('fake.mjs', "x.textContent = '×'; say(t('a.b')); el('span', {}, '…'); // textContent = 'Comment'\n/* confirm('Old') */ el('b', {}, 'SMB');"));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-i18npages-'));
  const db = openDb(path.join(dir, 'advanced-controller.db'));
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', [
    { deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', room: 'Bad', value: false },
    { deviceId: 'B', channelIndex: 1, field: 'shutterLevel', capability: 'shutter', name: 'Rollo', room: 'Bad', value: 1 },
  ]);
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const recorder = { state: 'off', file: path.join(dir, 'timeseries.db'), store: null, flush() {}, status: () => ({ state: 'off', bytes: 0, walBytes: 0, series: 0, lastError: null }) };
  const backups = new Backups({ db, dataDir: dir, configFile: path.join(dir, 'advanced-controller.db'), recorder, auth, calendar: { timeZone: () => 'Europe/Berlin' } });
  const sys = createSystemRoutes({ backups, auth });
  new Users({ db, bus }).save({ name: 'Anna', role: 'user', pin: '73910482' });
  const users = new Users({ db, bus });
  const variables = new Variables({ db, bus });
  const ruleStore = new RuleStore({ db, bus });
  const panelRoutes = createPanelsRoutes({ users, panels: new Panels({ db, bus, registry, ruleStore, variables }), registry, ruleStore, variables });
  const getStatus = () => ({ version: '9.9.9', timeZone: 'Europe/Berlin', hm: { connected: false }, entities: 2, users: 1, backup: backups.summary(), backupSchedule: backups.settings().enabled, backupRetentionDays: backups.settings().retentionDays, climateLive: false });
  // history/recording: a real recorder on a temp file; one recorded numeric entity with two readings so /history draws a chart
  const histRec = new Recorder({ db, bus, registry, file: path.join(dir, 'history-ts.db'), flushMs: 1e9 });
  histRec.start();
  const lampId = registry.list().find((e) => e.name === 'Lamp').id;
  histRec.save({ entityId: lampId });
  const histAgg = new Aggregates({ db, registry, recorder: histRec, publish: (i, o) => registry.sync('reports', i, o) });
  histAgg.save({ id: 'agg-1', name: 'Berlin', sourceEntityId: lampId, stat: 'max', windowH: 6 });
  const histRoutes = createHistoryRoutes({ recorder: histRec, aggregates: histAgg, registry, db, energy: createEnergy({ db, recorder: histRec, registry }) });
  const webPush = new WebPush({ db, bus, fetchImpl: async () => { throw new Error('no network in this test'); } });
  // /hm, /shelly, /sigenergy with real route creators: a stub lock list, a Shelly store with one device (password set), a Sigenergy connector that is not configured (no network)
  const hmRoutes = createHmRoutes({ db, getStatus, registry: { getState: () => null, list: () => [{ id: 'lock-1', capability: 'lock', present: true, deviceId: 'L1', name: 'Haustür' }] } });
  const shellyStore = new ShellyConnector({ db, publish: () => {} });
  shellyStore.save({ id: 's1', name: 'Keller', kind: 'switch', host: '192.168.1.50', channels: 1, password: 'fake-shelly-pw-3391', enabled: true, room: 'Keller' });
  const shellyRoutes = createShellyRoutes({ shelly: shellyStore });
  const hueRoutes = createHueRoutes({ hue: new HueConnector({ db, publish: () => {} }) }); // off, unpaired: no network
  const sigenergyRoutes = createSigenergyRoutes({ sigenergy: new SigenergyConnector({ db, publish: () => {} }) });
  const ecowittRoutes = createEcowittRoutes({ ecowitt: new EcowittConnector({ db, publish: () => {} }), getLanHost: () => '192.168.1.20', adminPort: 8820 });
  // /wunderground: a real connector with a fake fetch that must never be called (nothing is enabled); fake secrets must not reach the page
  const wuFake = 'FAKEwuKEY0123456789abcdef01234567';
  const wuConn = new WundergroundConnector({ db, publish: () => {}, fetchImpl: async () => { throw new Error('no network in this test'); } });
  wuConn.saveSettings({ apiKey: '0123456789abcdef0123456789abcdef', station: { enabled: false, stationId: 'ITEST1', pollIntervalSec: 300 }, upload: { enabled: false, stationId: 'ITEST1', stationPassword: wuFake, intervalSec: 300 } });
  const wuRoutes = createWundergroundRoutes({ wu: wuConn });
  // /forecast: a real connector, disabled, with a fake fetch that must never be called
  const fcConn = new ForecastConnector({ db, publish: () => {}, getLocation: () => ({ latitude: 50, longitude: 8, timeZoneId: 'Europe/Berlin', fallback: false }), getWuKey: () => '0123456789abcdef0123456789abcdef', fetchImpl: async () => { throw new Error('no network in this test'); } });
  const forecastRoutes = createForecastRoutes({ forecast: fcConn });
  // /climate and /shading: a real Climate on the same registry (no HCU, dry run), one weather source with a value, one facade with a shutter (no solar source, so its rules are skipped and the page says why)
  registry.sync('ecowitt', [{ deviceId: 'station', channelIndex: 0, field: 'outdoor.temperature', capability: 'temperature', unit: '°C', name: 'Outdoor', value: 12.3, available: true, attrs: {} }]);
  const climate = new Climate({ db, bus, registry, calendar: new Calendar({ db }), variables, ruleStore, arbiter, groups: new Groups({ db, registry }), notify: new Notify({ db }), publish: () => {} }); // not published: the signal names are data in the household language and would show on /devices
  climate.saveSettings({ inputs: { outdoorTemperature: registry.list().find((e) => e.name === 'Outdoor').id }, facades: [{ id: 'sued', name: 'Süd', azimuthDeg: 180 }] });
  climate.saveShading([{ facadeId: 'sued', shutterEntityIds: [registry.list().find((e) => e.name === 'Rollo').id] }]);
  const climateRoutes = createClimateRoutes({ climate });
  // /ai: real AiDrafts on the same stores, AI provider off (no network)
  const aiRoutes = createAiRoutes({ drafts: new AiDrafts({ db, registry, groups: new Groups({ db, registry }), variables, calendar: new Calendar({ db }), notify: new Notify({ db }), ruleStore, panels: new Panels({ db, bus, registry, ruleStore, variables }) }) });
  // /appliances: its own in-memory db and registry with one power socket (name from FIXTURE); one machine row
  const apDb = openDb(':memory:');
  const apReg = new Registry({ db: apDb, bus: new EventEmitter() });
  apReg.sync('hm', [{ deviceId: 'P1', channelIndex: 0, field: 'power', capability: 'power', name: 'Keller', unit: 'W', value: 0 }]);
  const apps = new Appliances({ db: apDb, registry: apReg, publish: (i, o) => apReg.sync('derived', i, o) });
  apps.save({ id: 'ap-1', name: 'Keller', powerEntityId: apReg.idFor('hm', 'P1', 0, 'power') });
  const derivedRoutes = createDerivedRoutes({ appliances: apps });
  // every NAV page is migrated or an explicit exception (a new page cannot slip through)
  for (const href of NAV.flatMap((g) => g.items.map((i) => i[0]))) assert.ok(MIGRATED_PAGES.includes(href) || EXCEPTIONS.includes(href), `NAV page ${href} is neither in MIGRATED_PAGES nor in EXCEPTIONS`);
  const server = createAdminServer({ ruleStore, variables, registry, bus, getStatus, arbiter, auth, captureFile: null, userPort: 8821, rawRoutes: [sys.uploadRoute], routes: [sys.routes, panelRoutes, histRoutes, createCostsRoutes({ costs: createCosts({ db, recorder: histRec, registry, energy: createEnergy({ db, recorder: histRec, registry }) }) }), createLogRoutes({ db, events: new Events({ db }) }), createCorePages({ registry, groups: new Groups({ db, registry }), variables, calendar: new Calendar({ db }) }), createChannelsRoutes({ notify: new Notify({ db }) }), createMailReportsRoutes({ mailReports: new MailReports({ db, notify: new Notify({ db }), energy: { settings: () => ({}) }, recorder: { state: 'ok', get: () => true, aggregate: () => null }, registry, climate: { zonesView: () => [], settings: () => ({ enabled: false }) }, calendar: new Calendar({ db }) }) }), hmRoutes, derivedRoutes, shellyRoutes, hueRoutes, createPresenceRoutes({ presence: new PresenceConnector({ db, publish: () => {}, people: () => [] }) }), sigenergyRoutes, ecowittRoutes, wuRoutes, forecastRoutes, createWarningsRoutes({ climate: null, registry, ruleStore }), climateRoutes, aiRoutes, createDashboardRoutes({ db, registry, recorder: histRec, energy: createEnergy({ db, recorder: histRec, registry }), costs: createCosts({ db, recorder: histRec, registry, energy: createEnergy({ db, recorder: histRec, registry }) }), manager: new Manager({ db, registry, recorder: histRec, costs: createCosts({ db, recorder: histRec, registry, energy: createEnergy({ db, recorder: histRec, registry }) }), energy: createEnergy({ db, recorder: histRec, registry }), notify: new Notify({ db }) }) }), createHouseRoutes({ db, calendar: new Calendar({ db }), energy: createEnergy({ db, recorder: histRec, registry }), costs: createCosts({ db, recorder: histRec, registry, energy: createEnergy({ db, recorder: histRec, registry }) }), forecast: fcConn, climate, ecowitt: new EcowittConnector({ db, publish: () => {} }), wunderground: wuConn, recorder: histRec, notify: new Notify({ db }), mailReports: { settings: () => ({}) } }), createPushRoutes({ webPush, notify: new Notify({ db, webPush }), ruleStore, registry, variables, groups: new Groups({ db, registry }), calendar: new Calendar({ db }) }), createIdeasRoutes({ ruleStore, registry, variables, groups: new Groups({ db, registry }), calendar: new Calendar({ db }), notify: new Notify({ db }) }), createTlsRoutes({ dir: path.join(dir, 'tls-empty') }), createExternalRoutes({ db, guard: new ExtGuard({ db }), listener: { status: () => ({ running: false, reason: 'disabled', port: 9821 }), apply: async () => {} }, auth, users }), createQuickRoutes({ ruleStore, registry, groups: new Groups({ db, registry }), variables, calendar: new Calendar({ db }), notify: new Notify({ db }), appliances: apps, tools: {} }), createLightingRoutes({ lighting: new Lighting({ db, bus, registry, calendar: new Calendar({ db }), groups: new Groups({ db, registry }), arbiter }) }), createKeysRoutes({ keyLog: new KeyLog({ db, bus, registry }), registry, ruleStore }), createAboutRoutes()] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: p }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    }).on('error', reject);
  });

  const index = i18n.readModuleJson('help-index.mjs');
  const html = { de: {}, en: {} };
  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    for (const p of MIGRATED_PAGES) {
      const r = await get(p);
      assert.strictEqual(r.status, 200, `${p} ${lang}`);
      assert.ok(r.body.includes(`lang="${lang}"`), `${p} lang attr ${lang}`);
      html[lang][p] = r.body;
    }
  }
  // /push: no secret in the page (VAPID private key, device endpoint), German words in the German render, every EVENTS key in both catalogues
  {
    const secret = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='webpush'").get().value).vapidSecret;
    assert.ok(typeof secret === 'string' && secret.length > 20, 'fake VAPID secret exists');
    for (const l of ['de', 'en']) assert.ok(!html[l]['/push'].includes(secret), `/push ${l}: VAPID private key in the page`);
    assert.ok(html.de['/push'].includes(i18n.t('de', 'push.title')) && html.en['/push'].includes(i18n.t('en', 'push.title')));
    assert.ok(!html.de['/push'].includes('Notifications'), '/push de: English title');
    assert.ok(html.de['/push'].includes('<details class="ac-adv">') && html.de['/push'].indexOf('id="p-subject"') > html.de['/push'].indexOf('<details class="ac-adv">'), 'technical fields sit in the Erweitert fold');
    const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
    for (const e of require('../lib/core/notify').EVENTS) for (const l of ['de', 'en']) assert.ok(cats[l][`event.${e.key}`], `event.${e.key} missing in ${l}`);
  }
  // /hm, /shelly, /sigenergy: no PIN, device password or Sigenergy credential in any page; words, not codes; the fold holds the technical part
  for (const l of ['de', 'en']) {
    for (const p of ['/hm', '/shelly', '/sigenergy']) assert.ok(!html[l][p].includes('fake-shelly-pw-3391'), `${p} ${l}: secret in the page`);
    assert.ok(html[l]['/shelly'].includes(i18n.t(l, 'shelly.health.unknown')), `/shelly ${l}: health in words`);
    assert.ok(html[l]['/hm'].includes(i18n.t(l, 'hm.locks.intro')) && html[l]['/hm'].includes('id="ignore"'), `/hm ${l}`);
    assert.ok(html[l]['/sigenergy'].includes(i18n.t(l, 'sigenergy.signs.home')) && html[l]['/sigenergy'].includes('<details class="ac-adv">'), `/sigenergy ${l}`);
  }
  assert.ok(html.de['/hm'].includes(i18n.t('de', 'hm.title')) && !html.de['/hm'].includes('Homematic and locks'), '/hm de: English title');
  assert.ok(html.de['/shelly'].includes(i18n.t('de', 'shelly.title')) && !html.de['/shelly'].includes('Shelly devices'), '/shelly de: English title');
  assert.ok(html.de['/sigenergy'].includes(i18n.t('de', 'sigenergy.title')) && !html.de['/sigenergy'].includes('(read-only)'), '/sigenergy de: English title');
  for (const l of ['de', 'en']) for (const bad of [wuFake, '0123456789abcdef0123456789abcdef']) assert.ok(!html[l]['/wunderground'].includes(bad), `/wunderground ${l}: secret in the page`);
  assert.ok(html.de['/wunderground'].includes('Eigene Station') && html.de['/wunderground'].includes('<details class="ac-adv">'), '/wunderground de');
  for (const l of ['de', 'en']) assert.ok(!html[l]['/forecast'].includes('0123456789abcdef0123456789abcdef'), `/forecast ${l}: key in the page`);
  assert.ok(html.de['/forecast'].includes('Anbieter und Einstellungen') && html.de['/forecast'].includes('<details class="ac-adv">') && html.de['/forecast'].includes('id="prov-wu" value="wunderground">'), '/forecast de');
  assert.ok(html.de['/appliances'].includes(i18n.t('de', 'appliances.title')) && html.de['/appliances'].includes('<details class="ac-adv">') && !html.de['/appliances'].includes('Finish detectors'), '/appliances de');
  assert.ok(html.en['/appliances'].includes('Washer and dryer alerts') && !html.en['/appliances'].includes('Finish detectors'), '/appliances en');
  assert.ok(html.de['/mail-reports'].includes('<details class="ac-adv">') && html.de['/mail-reports'].indexOf('id="mr-at"') > html.de['/mail-reports'].indexOf('<details class="ac-adv">') && !/mail report/i.test(html.de['/mail-reports']), '/mail-reports de');
  for (const l of ['de', 'en']) assert.ok(html[l]['/panels'].includes(i18n.t(l, 'panels.publishAll')) && i18n.t('de', 'panels.publishAll') !== i18n.t('en', 'panels.publishAll'), `/panels ${l}: publish-all button`);
  server.close();
  histRec.stop();
  for (const p of MIGRATED_PAGES) {
    checkText(p, html.de[p], html.en[p]);
    for (const lang of ['de', 'en']) checkHelp(p, html[lang][p], index);
  }

  for (const f of MIGRATED_MODULES) checkSource(f, fs.readFileSync(path.join(__dirname, '../lib/web/admin-static', f), 'utf8'));
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('i18n-pages-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });
