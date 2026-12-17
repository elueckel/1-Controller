'use strict';

// 1 Controller -- Homematic IP HCU Connect-API plugin.
//
//   node index.js <plugin-id> <hcu-host> <token-file>
//
// The process must never exit: a missing /TOKEN is waited for, every unhandled
// error is logged, and both web servers start before the token is read.

const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const pkg = require('./package.json');
const { openDb, openFallbackDb, getSetting, setSetting } = require('./lib/core/db');
const { Registry } = require('./lib/core/registry');
const { HcuConnector } = require('./lib/connectors/homematic/HcuConnector');
const { extractEntities } = require('./lib/connectors/homematic/mapping');
const { Arbiter, createCapture } = require('./lib/core/arbiter');
const { HcuPublisher } = require('./lib/core/hcuPublish');
const { sendHm } = require('./lib/connectors/homematic/commands');
const { createAdminServer, selfPeer } = require('./lib/web/admin');
const { Calendar, homeLocationOf } = require('./lib/core/calendar');
const { Variables, Groups } = require('./lib/core/variables');
const { Notify, eventMsg } = require('./lib/core/notify');
const { WebPush } = require('./lib/core/webpush');
const { createPushRoutes } = require('./lib/web/pushRoutes');
const { createIdeasRoutes, createdCount } = require('./lib/web/ideasRoutes');
const { createAboutRoutes } = require('./lib/web/aboutRoutes');
const { createHouseRoutes } = require('./lib/web/housePage');
const { createQuickRoutes } = require('./lib/web/quickRoutes');
const { createHmRoutes } = require('./lib/connectors/homematic/routes');
const { createCoreRoutes } = require('./lib/web/coreApi');
const { createCorePages } = require('./lib/web/corePages');
const { createChannelsRoutes } = require('./lib/web/channelsRoutes');
const { createMailReportsRoutes } = require('./lib/web/mailReportsRoutes');
const { MailReports } = require('./lib/history/mailReports');
const { createCosts } = require('./lib/history/costs');
const { createCostsRoutes } = require('./lib/history/costsRoutes');
const { createDashboardRoutes } = require('./lib/dashboards/routes');
const { createEnergyView } = require('./lib/dashboards/energy');
const { createBillingView } = require('./lib/dashboards/billing');
const { createWeatherView } = require('./lib/dashboards/weather');
const { createClimateView } = require('./lib/dashboards/climate');
const { createWarningsRoutes } = require('./lib/web/warningsRoutes');
const { KeyLog } = require('./lib/rules/keys');
const { createKeysRoutes } = require('./lib/web/keysRoutes');
const { createUsage } = require('./lib/core/usage');
const { createScheduleApp } = require('./lib/core/scheduleApp');
const { createRouter } = require('./lib/connectors/contract');
const { ShellyConnector } = require('./lib/connectors/shelly/ShellyConnector');
const { createShellyRoutes } = require('./lib/connectors/shelly/routes');
const { HueConnector } = require('./lib/connectors/hue/HueConnector');
const { PresenceConnector } = require('./lib/connectors/presence/PresenceConnector');
const { createPresenceRoutes } = require('./lib/connectors/presence/routes');
const { createHueManualHint } = require('./lib/connectors/hue/manualHint');
const { createHueRoutes } = require('./lib/connectors/hue/routes');
const { SigenergyConnector, suggestEnergy, twinOf } = require('./lib/connectors/sigenergy/SigenergyConnector');
const { createSigenergyRoutes } = require('./lib/connectors/sigenergy/routes');
const { SigenCloud } = require('./lib/connectors/sigenergy/cloud');
const { createModuleHost } = require('./lib/modules/host');
const { createModulesRoutes, createUploadRoute, sandboxPassed, readState: readModules } = require('./lib/web/modulesRoutes');
const { createUploads } = require('./lib/modules/uploads');
const { EcowittConnector } = require('./lib/connectors/ecowitt/EcowittConnector');
const { createEcowittRoutes } = require('./lib/connectors/ecowitt/routes');
const { ForecastConnector } = require('./lib/connectors/forecast/ForecastConnector');
const { createForecastRoutes } = require('./lib/connectors/forecast/routes');
const { WundergroundConnector } = require('./lib/connectors/wunderground/WundergroundConnector');
const { createWundergroundRoutes } = require('./lib/connectors/wunderground/routes');
const { Appliances } = require('./lib/connectors/derived/appliances');
const { createDerivedRoutes } = require('./lib/connectors/derived/routes');
const { RuleStore } = require('./lib/rules/store');
const { createRulesRoutes, createRuleTools } = require('./lib/web/rulesApi');
const { AiChat } = require('./lib/ai/chat');
const { AiAssist } = require('./lib/ai/assist');
const { RulesRuntime } = require('./lib/rules/runtime');
const { createAuth } = require('./lib/web/auth');
const { Users } = require('./lib/core/users');
const { Panels } = require('./lib/panels/store');
const { createPanelsRoutes } = require('./lib/web/panelsApi');
const { Passkeys, dnsNamesOf } = require('./lib/core/passkeys');
const { AiDrafts } = require('./lib/ai/drafts');
const { createAiRoutes } = require('./lib/web/aiApi');
const { createUserServer, createExternalListener, cfClientIp } = require('./lib/web/user');
const { ExtGuard, load: loadExternal } = require('./lib/core/extGuard');
const { createDynDns } = require('./lib/core/dyndns');
const { createTunnel } = require('./lib/core/tunnel');
const { createExternalRoutes } = require('./lib/web/externalRoutes');
const { Recorder } = require('./lib/history/recorder');
const { Aggregates } = require('./lib/history/aggregates');
const { createHistoryRoutes } = require('./lib/history/routes');
const { createEnergy } = require('./lib/history/energy');
const { Climate } = require('./lib/climate/climate');
const { createClimateRoutes } = require('./lib/climate/routes');
const { Lighting } = require('./lib/lighting/controller');
const { Manager } = require('./lib/manager/manager');
const { createManagerRoutes } = require('./lib/manager/routes');
const { createLightingRoutes } = require('./lib/lighting/routes');
const { Backups, applyStagedRestore, rollbackRestore, SHUTDOWN_LIMIT_MS } = require('./lib/core/backup');
const { createSystemRoutes } = require('./lib/web/systemRoutes');
const { createTlsRoutes } = require('./lib/web/tlsRoutes');
const { createLegacyUploadRoutes } = require('./lib/web/legacyUploadRoutes');
const { createLogRoutes } = require('./lib/web/logRoutes');
const { Alerts } = require('./lib/core/alerts');
const { createAlertsRoutes } = require('./lib/web/alertsRoutes');
const { Events } = require('./lib/core/events');
const { resolveExternalHost, buildWebUiUrl } = require('./lib/web/urlBuilder');

const PLUGIN_ID = process.argv[2] || 'de.lueckel.advanced-controller';
const HCU_HOST = process.argv[3] || 'host.containers.internal';
const TOKEN_FILE = process.argv[4] || '/TOKEN';
const DATA_DIR = process.env.DATA_DIR || '/data';
const HCU_PORT = Number(process.env.HCU_PORT) || 9001;
const ADMIN_PORT = Number(process.env.ADMIN_PORT) || 8820;
const USER_PORT = Number(process.env.USER_PORT) || 8821;
const USE_SYSTEM_EVENTS = process.env.HMIP_SYSTEM_EVENTS !== '0';
const RESYNC_MS = Number(process.env.HM_RESYNC_MS) || 15 * 60 * 1000;
const EVENT_TIMEOUT_MS = Number(process.env.HM_EVENT_TIMEOUT_MS) || 5 * 60 * 1000;
const LOG_EVENTS = process.env.HM_LOG_EVENTS === '1';
const BUILD_DATE = process.env.BUILD_DATE || '';
const WATCHDOG_MS = 60000;
const POLL_FALLBACK_MS = 60000;

// System log rows (events table, shown on /log). `events` exists once the database is open; earlier lines are console only.
// ev = {code, params}: structured row, params must be non-secret. Without ev only warn/err lines are stored (English, technical).
// Callers must never put tokens, PINs, passwords or URLs with credentials into `text` or `ev.params`; the pattern below is a last-resort net.
let events = null;
const SECRETISH = /token|bearer\s|password|passkey|secret|:\/\/[^\s/@]*@/i;
function log(text, level = 'info', ev = null) {
  console.log(`${new Date().toISOString()} [${level}] ${text}`);
  if (!events) return;
  const lv = level === 'err' ? 'err' : level === 'warn' ? 'warn' : 'info';
  if (!ev && lv === 'info') return;
  if (SECRETISH.test(String(text))) return;
  events.add({ level: lv, code: ev ? ev.code : null, params: ev ? ev.params : undefined, text });
}

// STARTUP_PROFILE=1: event-loop lag (10 ms ticks) for the first 5 s, printed as one PROFILE line
if (process.env.STARTUP_PROFILE === '1') {
  const t0 = Date.now();
  let last = t0;
  let max = 0;
  let at = 0;
  const big = [];
  const timer = setInterval(() => {
    const now = Date.now();
    if (now - last - 10 > 25) big.push(`${now - t0}:${now - last - 10}`);
    if (now - last - 10 > max) { max = now - last - 10; at = now - t0; }
    last = now;
  }, 10);
  setTimeout(() => { clearInterval(timer); console.log(`PROFILE ${JSON.stringify({ maxLagMs: max, atMs: at, big })}`); }, 5000).unref();
}

// --- never die ---------------------------------------------------------------

process.on('unhandledRejection', (err) => log(`Unhandled rejection: ${err && err.message ? err.message : err}`, 'err'));
process.on('uncaughtException', (err) => log(`Unhandled error: ${err && err.message ? err.message : err}`, 'err'));

// --- state -------------------------------------------------------------------

let dbStatus = 'ok';
let db;
const DB_FILE = path.join(DATA_DIR, 'advanced-controller.db');
const TS_FILE = path.join(DATA_DIR, 'timeseries.db');
// A restore staged on the System page is applied here, before anything opens the databases.
let restored = null;
try {
  restored = applyStagedRestore({ dataDir: DATA_DIR, names: { config: path.basename(DB_FILE), timeseries: path.basename(TS_FILE) }, log });
  if (restored) log(`Restore applied (${restored.applied.join(', ')}); the previous files are in ${restored.preDir}`, 'ok');
} catch (err) {
  log(`Applying the staged restore failed: ${err.message}`, 'err');
}
try {
  db = openDb(DB_FILE);
} catch (err) {
  log(`Database unavailable: ${err.message}`, 'err');
  if (restored) {
    try { rollbackRestore(restored); log('The restored database does not open; the previous files are back', 'warn'); db = openDb(DB_FILE); } catch (err2) { log(`Rollback failed: ${err2.message}`, 'err'); }
  }
  if (!db) {
    log('Running in memory', 'err');
    dbStatus = `error: ${err.message}`;
    db = openFallbackDb(DB_FILE);
  }
}

// ponytail: leftover of the removed tunnel feature (it held a plain-text token); idempotent, no schema bump
try { db.prepare("DELETE FROM settings WHERE key = 'remote'").run(); } catch { /* read-only or fallback DB: nothing to clean */ }

const i18n = require('./lib/core/i18n');
i18n.init(db);
events = new Events({ db });
if (restored) log(`Restore applied (${restored.applied.length} files)`, 'ok', { code: 'restore.applied', params: { files: restored.applied } });
const bus = new EventEmitter();
const registry = new Registry({ db, bus });
const recorder = new Recorder({ db, bus, registry, file: TS_FILE, log, getTimeZone: () => calendar.timeZone() });
const calendar = new Calendar({ db });
const variables = new Variables({ db, bus });
const groups = new Groups({ db, registry });
const webPush = new WebPush({ db, bus, log });
const notify = new Notify({ db, bus, webPush, log });
const ruleStore = new RuleStore({ db, bus });
const appliances = new Appliances({ db, registry, log, publish: (items, o) => registry.sync('derived', items, o) });
const aggregates = new Aggregates({ db, registry, recorder, log, publish: (items, o) => registry.sync('reports', items, o), getTimeZone: () => calendar.timeZone() });
const forecast = new ForecastConnector({ db, log, publish: (i, o) => registry.sync('forecast', i, o), getLocation: () => calendar.location(), getWuKey: () => getSetting(db, 'wunderground', {}).apiKey || '' }); // the key is only read here, never logged
const energy = createEnergy({ db, recorder, registry, getTimeZone: () => calendar.timeZone(), forecast: (d, n) => forecast.pvHours(d, n), twin: (id) => twinOf(registry, id) });
// energy costs: read-only evaluation of recorded rows at the tariffs of the day (euro values never leave through the energy payload, the AI context or the mail reports)
const costs = createCosts({ db, recorder, registry, energy, getTimeZone: () => calendar.timeZone(), holidayRegion: () => calendar.settings().holidays.region, location: () => calendar.location(), log });
// Shelly button webhooks become the same device.event (never able to unlock: lib/rules/runtime.js); everything else is read by polling.
const shelly = new ShellyConnector({
  db, log, publish: (items, o) => registry.sync('shelly', items, o),
  onButton: ({ deviceId, channelIndex, eventType }) => bus.emit('device.event', { connector: 'shelly', deviceId, channelIndex, eventType, entityId: registry.idFor('shelly', deviceId, channelIndex, 'keypress') }),
});
// Hue: lamps are commanded only via the Arbiter (router entry below; admin routes/page in lib/connectors/hue/routes.js) and off until the `hue` setting is enabled, pinned and paired.
// Button reports become the same device.event the HCU buttons emit, so keypress rules work unchanged.
const hue = new HueConnector({
  db, log, publish: (items, o) => registry.sync('hue', items, o), idFor: (rid) => registry.idFor('hue', rid, 0, 'light'),
  roomNames: () => registry.rooms(),
  onZones: (z) => groups.syncHue(z), // zones come from the cache of the last sync: no extra bridge call
  onButton: ({ deviceId, eventType }) => bus.emit('device.event', { connector: 'hue', deviceId, channelIndex: 0, eventType, entityId: registry.idFor('hue', deviceId, 0, 'keypress') }),
});
const sigenergy = new SigenergyConnector({ db, log, publish: (i, o) => { registry.sync('sigenergy', i, o); suggestEnergy(energy, registry, log); } });
// Module runtime (docs/modules.md): bundled Sigenergy and Shelly can run as sandboxed child processes. Default: the in-process code above (settings.modules.builtin.<id>).
// Same connector id, so entity ids do not change on a switch. A module that keeps failing falls back to the in-process code by itself.
const modules = createModuleHost({ registry, log, hcuHost: HCU_HOST, reservedPorts: () => [ADMIN_PORT, USER_PORT, HCU_PORT, loadExternal(db).port] });
const builtinModules = {}; // id -> remote delegate; an id stays missing if its bundled manifest cannot be loaded: the plugin must never fail to start over it
// Sigenergy cloud (read-only, opt-in, off by default): core connector 'sigencloud', not part of the module host; own entity ids
const sigencloud = new SigenCloud({ db, log, publish: (i, o) => { registry.sync('sigencloud', i, o); suggestEnergy(energy, registry, log, 'sigencloud'); }, getRoom: () => sigenergy.settings().room });
const builtinOwners = { sigenergy, shelly };
const builtinHooks = {
  sigenergy: { settings: () => sigenergy.settings(), publish: (i, o) => { registry.sync('sigenergy', i, o); suggestEnergy(energy, registry, log); } },
  shelly: { settings: () => shelly.moduleSettings(), publish: (i, o) => registry.sync('shelly', i, o) },
};
for (const [id, hooks] of Object.entries(builtinHooks)) {
  try {
    builtinModules[id] = modules.remote(id, { ...hooks, onFallback: () => { try { switchBuiltin(id, 'inproc'); const st = readModules(db); st.builtin[id] = 'inproc'; setSetting(db, 'modules', st); } catch (err) { log(`Module fallback failed: ${err.message}`, 'err'); } } });
  } catch (err) { log(`${id} module unavailable: ${err.message}`, 'err'); }
}
function switchBuiltin(id, mode) {
  const x = builtinOwners[id];
  x.stop();
  x.remote = mode === 'module' ? builtinModules[id] : null;
  if (x.remote) x.remote.reset(); // an explicit owner start clears the disabled state a crash fallback left behind
  return x.start();
}
for (const id of Object.keys(builtinModules)) if (readModules(db).builtin[id] === 'module' && modules.host.permissionSupported()) builtinOwners[id].remote = builtinModules[id]; // started by its step below
const ecowitt = new EcowittConnector({ db, log, publish: (i, o) => registry.sync('ecowitt', i, o) });
// Upload source: the Climate input entities (current value + connector, so the connector can skip forecast/wunderground ones). `climate` is created further down; read at call time.
const wunderground = new WundergroundConnector({ db, log, publish: (i, o) => registry.sync('wunderground', i, o), getInputs: () => Object.fromEntries(Object.entries(getSetting(db, 'climate', {}).inputs || {}).map(([k, id]) => [k, { value: climate.read(id), connector: (registry.get(id) || {}).connector }])) });
// Presence through the Fritzbox (read-only, off by default). `users` is created further down; read at call time.
const presence = new PresenceConnector({ db, log, publish: (i, o) => registry.sync('presence', i, o), people: () => users.presencePeople(), onProblem: (min) => notify.alert('presence.problem', eventMsg('presence.problem', { min })) });
let connector = null;
let externalHost = null;
let pollTimer = null;

// HTTPS for the user port only when both PEM files are there and usable; the admin port stays plain HTTP.
// Created by the /tls assistant (lib/core/tls.js) or by hand.
const TLS_DIR = path.join(DATA_DIR, 'tls');
let userTls;
try {
  userTls = { cert: fs.readFileSync(path.join(TLS_DIR, 'user-cert.pem')), key: fs.readFileSync(path.join(TLS_DIR, 'user-key.pem')) };
} catch { /* no certificate: plain HTTP */ }
if (userTls) {
  // a mismatched or corrupt pair would make https.createServer throw and nothing would start: fall back to HTTP instead
  try { require('tls').createSecureContext(userTls); log(`user port: HTTPS (certificate from ${TLS_DIR})`); } catch {
    log('user port: the certificate in tls/ is unusable, serving plain HTTP', 'warn', { code: 'tls.invalid' }); // no err.message: it can carry paths
    userTls = undefined;
  }
}
// ARBITER_CAPTURE=1 records raw command/state/echo timing to capture.ndjson (tuning data)
const CAPTURE_FILE = process.env.ARBITER_CAPTURE === '1' ? path.join(DATA_DIR, 'capture.ndjson') : null;
const capture = CAPTURE_FILE ? createCapture(CAPTURE_FILE, log) : null;
// connector is read at call time: before the token arrives a command fails with 'HCU not connected'
const hm = {
  id: 'hm',
  send: (e, t, s) => sendHm(connector, e, t, s, { lockPin: getSetting(db, 'hm.lockPins', {})[e.deviceId] || '' }),
  status: () => (connector ? connector.status() : { connected: false, waitingForToken: true }),
};
const arbiter = new Arbiter({
  defaults: { detectManual: false }, // owner 2026-12-02: holds only when someone sets them; auto-detection is opt-in on /devices
  db, bus, registry, log, capture, expandEcho: (e) => (e.connector === 'hue' ? hue.sceneMemberIds(e) : []), // a Hue scene recall moves its member lamps
  getTimeZone: () => calendar.timeZone(), logKeepDays: () => rules.settings().logRetentionDays,
  send: createRouter([hm, shelly, hue, sigenergy, ecowitt, { id: 'forecast' }, { id: 'wunderground' }, { id: 'sigencloud' }, { id: 'climate' }, { id: 'reports' }, { id: 'presence' }], (id) => uploads.resolve(id)), // reports, climate: read-only derived entities
});
// opt-in virtual HCU devices (owner decision 2026-12-15): nothing is reported until a main switch and a device are chosen; commands from the HCU go to arbiter.command only
const hcuPublisher = new HcuPublisher({ db, bus, registry, arbiter, log, getConnector: () => connector, shellyDevices: () => shelly.list(), onActiveChanged: () => resyncHm() });
createHueManualHint({ bus, registry, arbiter, log, membersOf: (e) => hue.sceneMemberIds(e) }); // display-only note on Hue 'manual' rows, never changes leases
const climate = new Climate({ db, bus, registry, calendar, variables, ruleStore, arbiter, groups, notify, log, publish: (i, o) => registry.sync('climate', i, o) });
const lighting = new Lighting({ db, bus, registry, calendar, groups, arbiter, log });
const manager = new Manager({ db, registry, recorder, costs, energy, climate, forecast, notify, arbiter, log }); // energy manager: dry run by default; live switching goes through the arbiter only
const learnedUse = (date, heatDegrees) => manager.expectedDayKWh(date, heatDegrees);
const keyLog = new KeyLog({ db, bus, registry }); // key presses for /keys (statistics only)
const mailReports = new MailReports({ db, notify, energy, recorder, registry, climate, calendar, log });
const rules = new RulesRuntime({
  db, bus, registry, arbiter, calendar, variables, groups, notify, store: ruleStore, log, getConnector: () => connector,
  sceneLamps: (e) => (e.connector === 'hue' ? hue.sceneLamps(e) : null), keyAreas: () => lighting.areas(),
});
// one system row per zone status change (the first sighting after start is only remembered)
const zoneStatus = new Map();
bus.on('climate.changed', ({ zones }) => {
  for (const z of zones || []) {
    const prev = zoneStatus.get(z.id);
    zoneStatus.set(z.id, z.status);
    if (prev !== undefined && prev !== z.status && z.status) log(`Climate zone "${z.name}": ${z.status}`, 'info', { code: 'climate.status', params: { zone: z.name, status: z.status } });
  }
});
const auth = createAuth({ db, log });
// Uploaded module packages (CLAUDE.md rule 9): stored under DATA_DIR/modules, off until approved, run only while the admin password and the uploads switch are on and the sandbox self-check passed.
const uploads = createUploads({ db, modules, registry, dir: path.join(DATA_DIR, 'modules'), log, allowed: () => auth.isOn() && readModules(db).uploads, sandboxOk: () => sandboxPassed(readModules(db).selfcheck, modules.host.binding) });
const backups = new Backups({ db, dataDir: DATA_DIR, configFile: DB_FILE, recorder, auth, calendar, log, version: pkg.version, isDbOk: () => dbStatus === 'ok', onFail: (why) => (log(why === 'smb' ? 'SMB backup copy failed' : 'Scheduled backup failed', 'err', { code: why === 'smb' ? 'smb.failed' : 'backup.failed' }), notify.alert('backup.failed', why === 'smb' ? { title: (l) => i18n.t(l, 'push.smbFailed.title'), body: (l) => i18n.t(l, 'push.smbFailed.body') } : eventMsg('backup.failed'))) }); // no error text: it can contain paths
const systemRoutes = createSystemRoutes({ backups, auth });
const users = new Users({ db, bus });
const passkeys = new Passkeys({ db }); // Face ID for unlocking flagged locks; shared by the user port and the admin page
const panels = new Panels({ db, bus, registry, ruleStore, variables, groups });
const usage = createUsage({ ruleStore, panels, climate, notify, lighting, manager });
const scheduleApp = createScheduleApp({ calendar, ruleStore, usage, log });
const aiDrafts = new AiDrafts({ db, registry, groups, variables, calendar, notify, ruleStore, panels, auth, log });
const ruleTools = createRuleTools({ store: ruleStore, registry, calendar, variables, groups, notify, runtime: rules });
const aiAssist = new AiAssist({ drafts: aiDrafts, tools: ruleTools, db, registry, groups, variables, ruleStore, calendar, notify, aggregates, log });
const aiChat = new AiChat({ db, bus, drafts: aiDrafts, runtime: rules, log });

// certificate facts for the alerts: two fields only
function tlsStatus() {
  const s = require('./lib/core/tls').status({ dir: TLS_DIR });
  const a = getSetting(db, 'tls.acme', {}) || {};
  return { daysLeft: s.exists ? s.daysLeft : null, renewFailed: a.autoRenew === true && a.staging === false && Boolean(a.last) && a.last.ok === false };
}
let tunnel = null; // the Cloudflare tunnel (created below, after the user server factory deps); read at call time
const dyndns = createDynDns({ db, log, onProblem: () => notify.alert('dyndns.problem', eventMsg('dyndns.problem')) });
const getStatus = () => ({
  version: pkg.version,
  buildDate: BUILD_DATE,
  db: dbStatus,
  hm: hm.status(),
  shelly: shelly.status(),
  hue: hue.status(),
  sigenergy: sigenergy.status(),
  sigencloud: sigencloud.status(),
  ecowitt: ecowitt.status(),
  wunderground: wunderground.status(),
  forecast: forecast.status(),
  climate: climate.status(),
  lighting: lighting.status(),
  entities: registry.list().length,
  leases: arbiter.leases().length,
  capture: !!capture,
  history: recorder.state,
  backup: backups.summary(),
  climateLive: climate.settings().enabled,
  users: users.list().length,
  backupSchedule: backups.settings().enabled,
  backupRetentionDays: backups.settings().retentionDays,
  timeZone: calendar.timeZone(),
  backupAt: backups.settings().at,
  // setup wizard facts, no secrets: counts and booleans only
  householdSet: Boolean(getSetting(db, 'ui', {}).lang),
  notifyReady: Boolean(notify.settings().smtp.host) || db.prepare('SELECT (SELECT COUNT(*) FROM push_users) + (SELECT COUNT(*) FROM push_subscriptions) AS n').get().n > 0,
  ideas: createdCount(ruleStore),
  ownRules: ruleStore.list().filter((r) => !r.managedBy).length, // climate rules are generated, not the owner's own
  tls: tlsStatus(),
  dyndns: dyndns.flags(),
  presence: presence.flags(), // flag only
  cfTunnel: tunnel ? (({ state, reason, enabled, failing }) => ({ state, reason, enabled, failing }))(tunnel.status()) : null, // flags only: the alert and the health page, never a name or a secret
});

// alerts only read state; they never command (see lib/core/alerts.js)
const alerts = new Alerts({ db, registry, arbiter, getStatus, climate, panels, notify, bus, setting: () => getSetting(db, 'alerts', {}), timeZone: () => calendar.timeZone() });

// --- web servers (before the token) -------------------------------------------

setInterval(() => {
  try { arbiter.sweep(); } catch (err) { log(`Arbiter sweep failed: ${err.message}`, 'err'); }
}, 10000).unref();

// SIGTERM: stop the services, then (opt-in backup.smb.onShutdown) copy the configuration to the network drive. The exit is never
// blocked: off means exit at once, otherwise a hard limit applies, and a second SIGTERM ends the process immediately.
let stopping = false;
process.on('SIGTERM', () => {
  if (stopping) process.exit(0);
  stopping = true;
  try { if (tunnel) tunnel.stopNow(); rules.flush(); keyLog.flush(); recorder.stop(); hue.stop(); presence.stop(); sigenergy.stop(); sigencloud.stop(); ecowitt.stop(); wunderground.stop(); forecast.stop(); climate.stop(); lighting.stop(); alerts.stop(); mailReports.stop(); costs.stop(); manager.stop(); shelly.stop(); modules.stopAll(); } catch { /* exiting anyway */ }
  const copy = backups.shutdownBackup({ deadline: Date.now() + SHUTDOWN_LIMIT_MS });
  if (!copy) process.exit(0);
  setTimeout(() => process.exit(0), SHUTDOWN_LIMIT_MS + 1000);
  copy.finally(() => process.exit(0));
});

// Everything below the connector is started AFTER the first DISCOVER_RESPONSE went out (or after 1 s
// when no HCU is there), one step per timer turn, so the READY/DISCOVER/STATUS handling never waits
// behind a start(). Order is kept: the recorder first (it must see the first state.changed), and the
// first full system state is requested only once every step has run.
// STARTUP_TEST_DELAY_MS=300 adds a synchronous busy-wait to each step (regression test of this deferral).
const TEST_DELAY_MS = Number(process.env.STARTUP_TEST_DELAY_MS) || 0;
const steps = [
  ['recorder', () => { if (process.env.RECORDER_DISABLED !== '1') recorder.start(); }],
  ['appliances', () => appliances.start()],
  ['aggregates', () => aggregates.start()],
  ['shelly', () => shelly.start()],
  ['hue', () => hue.start()],
  ['presence', () => presence.start()],
  ['sigenergy', () => sigenergy.start()],
  ['sigencloud', () => sigencloud.start()],
  ['uploaded modules', () => { if (restored) uploads.distrustRestore(); uploads.boot({ restored: Boolean(restored) }); }],
  ['ecowitt', () => ecowitt.start()],
  ['forecast', () => forecast.start()],
  ['wunderground', () => wunderground.start()],
  ['climate', () => climate.start()],
  ['lighting', () => lighting.start()],
  ['rules', () => { if (process.env.RULES_DISABLED !== '1') rules.start(); }],
  ['backups', () => backups.start()],
  ['mailReports', () => mailReports.start()],
  ['costs', () => costs.start()],
  ['manager', () => manager.start()],
  ['alerts', () => { alerts.tick(); alerts.start(); }],
];
let servicesStarted = false;
// hm.ignorePluginDevices is read once per change instead of once per delta; the HM settings route resets it
let ignorePluginCache = null;
const ignorePluginDevices = () => {
  if (ignorePluginCache === null) ignorePluginCache = getSetting(db, 'hm.ignorePluginDevices', true);
  return ignorePluginCache;
};
// a changed ignore setting or publish switch re-extracts the cached HCU state
const resyncHm = () => { ignorePluginCache = null; const st = connector && connector.connected && connector.getCachedState(); if (st) connector.emit('stateChanged', st, { full: true }); };
let servicesResolve;
const servicesDone = new Promise((resolve) => { servicesResolve = resolve; });
function startServices() {
  if (servicesStarted) return;
  servicesStarted = true;
  const runNext = (i) => {
    if (i === steps.length) { servicesResolve(); return; }
    try {
      steps[i][1]();
      if (TEST_DELAY_MS) for (const t = Date.now(); Date.now() - t < TEST_DELAY_MS;); // ponytail: test-only busy wait
    } catch (err) { log(`Start of ${steps[i][0]} failed: ${err.message}`, 'err'); }
    setTimeout(() => runNext(i + 1), 0); // yield so queued websocket messages are handled between steps
  };
  runNext(0);
}
setTimeout(startServices, 1000); // no HCU / no token: the services must run anyway
setInterval(() => {
  try { ruleStore.purgeLog(rules.settings().logRetentionDays); } catch (err) { log(`Rule log purge failed: ${err.message}`, 'err'); }
  try { events.purge(rules.settings().logRetentionDays); } catch (err) { log(`Event log purge failed: ${err.message}`, 'err'); }
  try { extGuard.purge(); users.purgeDevices(); } catch (err) { log(`Sign-in log purge failed: ${err.message}`, 'err'); }
  try { notify.purgeMessages(); } catch (err) { log(`Message purge failed: ${err.message}`, 'err'); }
  try { aiChat.purgeText(7); } catch (err) { log(`AI chat text purge failed: ${err.message}`, 'err'); }
  try { aiDrafts.purge(365); } catch (err) { log(`AI audit purge failed: ${err.message}`, 'err'); }
  tlsRoutes.renewTick().catch(() => log('Certificate renewal check failed', 'warn', { code: 'tls.renewCheckFailed' })); // no-op unless auto-renew is on; no err.message
  aiAssist.insightsTick().catch((err) => log(`AI insights failed: ${err.message}`, 'warn')); // opt-in, off by default; async, so it never blocks this tick
}, 6 * 3600 * 1000).unref();
// opt-in dynamic DNS: returns 'off' without any outbound call unless switched on on /external
setInterval(() => dyndns.tick().catch(() => log('dyndns tick failed', 'warn', { code: 'dyndns.tickFailed' })), 60000).unref();
let rulesReady = false;

// Hot reload of the user-port certificate (no restart). Only when the port was HTTPS at boot: an HTTP server cannot become HTTPS.
let userCert = userTls ? userTls.cert : null;
let userCertNames = dnsNamesOf(userCert); // the user port keeps answering to the names the loaded certificate serves
function reloadUserTls() {
  if (!extListener.reload()) extListener.apply().then(() => { try { extNames = dnsNamesOf(fs.readFileSync(path.join(TLS_DIR, 'user-cert.pem'))); } catch { /* none yet */ } }).catch(() => {}); // not running (for example 'no name in the certificate'): a new certificate may fix that, so look again
  else { try { extNames = dnsNamesOf(fs.readFileSync(path.join(TLS_DIR, 'user-cert.pem'))); } catch { /* the old names stay */ } } // the external server takes the new certificate too
  if (!userTls) return false; // HTTP at boot: a restart is needed
  try {
    userCert = require('./lib/core/tls').reloadInto(userServer, TLS_DIR); // throws on a mismatched or corrupt pair; the old context keeps serving
    userCertNames = dnsNamesOf(userCert);
    log('user port: certificate reloaded', 'info', { code: 'tls.reloaded' });
    return true;
  } catch {
    log('user port: certificate reload failed, the old certificate stays active', 'warn', { code: 'tls.reloadFailed' }); // no err.message: it can carry paths
    return false;
  }
}
const tlsRoutes = createTlsRoutes({ db, dir: TLS_DIR, loadedCert: () => userCert, reload: reloadUserTls, onProblem: () => notify.alert('tls.problem', eventMsg('tls.problem')), canRestart: () => backups.canRestart(), getLanHost: () => externalHost, log, adminPort: ADMIN_PORT, userPort: USER_PORT });
// Face ID needs a host name over HTTPS: a DNS name in the certificate, or the Let's Encrypt name of /tls
const passkeyReady = () => Boolean(userCert) && (dnsNamesOf(userCert).length > 0 || Boolean((getSetting(db, 'tls.acme', {}) || {}).hostname));
// the dashboard view is handed to the LAN instance only: the external port and the tunnel origin never get it
const userServer = createUserServer({ dashboards: createEnergyView({ energy, costs, registry, recorder, forecast }), billingView: createBillingView({ energy, costs, recorder }), weatherView: createWeatherView({ db, registry, recorder, climate, forecast, tz: () => calendar.timeZone() }), climateView: createClimateView({ db, registry, recorder, climate, costs, energy, forecast, learnedUse }), scheduleApp, passkeys, extraHosts: () => [...new Set([(getSetting(db, 'tls.acme', {}) || {}).hostname, ...userCertNames].filter(Boolean))], webPush, notify, ai: aiDrafts, chat: aiChat, users, panels, registry, variables, ruleStore, arbiter, runtime: rules, bus, energy, costs, climate, alerts, log, tls: userTls, adminPort: ADMIN_PORT, version: pkg.version, tunnelActive: () => Boolean(tunnel && tunnel.active()) || modules.uploadedRunning() });

// External user port (off by default, HTTPS only, needs the admin password): a second instance of the same user server with its own
// sign-in and Host check. The admin app is not part of it. Sign-in attacks: ExtGuard (bans, auth_log) and the login.attack alert.
const extGuard = new ExtGuard({ db, onAlert: () => notify.alert('login.attack', eventMsg('login.attack')) });
let extNames = [];
const extListener = createExternalListener({
  tlsDir: TLS_DIR, auth, getSettings: () => loadExternal(db), reservedPorts: [ADMIN_PORT, USER_PORT, HCU_PORT], log,
  makeServer: (pair) => {
    extNames = dnsNamesOf(pair.cert);
    const external = { settings: () => loadExternal(db), guard: extGuard, adminOn: () => auth.isOn(), names: () => [...new Set([(getSetting(db, 'tls.acme', {}) || {}).hostname, ...extNames].filter(Boolean))] };
    return createUserServer({ external, scheduleApp, passkeys, webPush, notify, ai: aiDrafts, chat: aiChat, users, panels, registry, variables, ruleStore, arbiter, runtime: rules, bus, energy, costs, climate, alerts, log, tls: pair, adminPort: ADMIN_PORT, version: pkg.version });
  },
});

// Cloudflare tunnel (opt-in, off by default, settings.tunnel): the origin is a third instance of the user server (external mode, plain HTTP on
// 127.0.0.1, loopback peers only, client address from cf-connecting-ip). Admin app and home app are not part of it.
tunnel = createTunnel({
  db, adminOn: () => auth.isOn(), log, onProblem: () => notify.alert('tunnel.problem', eventMsg('tunnel.problem')),
  makeOrigin: () => {
    const external = { settings: () => loadExternal(db), guard: extGuard, adminOn: () => auth.isOn(), tunnel: true, port: 443, clientIp: cfClientIp, names: () => [tunnel.hostname()].filter(Boolean) };
    return createUserServer({ external, scheduleApp, passkeys, webPush, notify, ai: aiDrafts, chat: aiChat, users, panels, registry, variables, ruleStore, arbiter, runtime: rules, bus, energy, costs, climate, alerts, log, adminPort: ADMIN_PORT, version: pkg.version });
  },
});
process.on('exit', () => { try { tunnel.stopNow(); } catch { /* exiting anyway */ } });
process.on('exit', () => { try { modules.stopAll(); } catch { /* exiting anyway */ } }); // module children also end by themselves when their pipe closes

for (const [name, server, port] of [
  ['admin', createAdminServer({ db, registry, bus, getStatus, arbiter, auth, tunnelActive: () => tunnel.active() || modules.uploadedRunning(), captureFile: CAPTURE_FILE, ruleStore, ruleIssues: ruleTools.issues, variables, userPort: USER_PORT, userHttps: Boolean(userTls), energy, alerts, rawRoutes: [(q, s, u) => ecowitt.route(q, s, u), (q, s, u) => shelly.route(q, s, u), systemRoutes.uploadRoute, createUploadRoute({ db, auth, uploads, binding: modules.host.binding, log }), createLegacyUploadRoutes({ auth, store: ruleStore, registry, variables, groups, calendar, notify })], routes: [(q, s, c) => backups.noteWrite(q, s, c), createAlertsRoutes({ alerts, db }), tlsRoutes, systemRoutes.routes, createHmRoutes({ db, registry, getStatus, expected: () => alerts.expected(), onSettingsChanged: resyncHm, publisher: hcuPublisher }), createDerivedRoutes({ appliances, tz: () => calendar.timeZone() }), createHistoryRoutes({ recorder, aggregates, registry, db, energy, climate, mailReports, usage }), createShellyRoutes({ shelly, getLanHost: () => externalHost, adminPort: ADMIN_PORT }), createHueRoutes({ hue }), createPresenceRoutes({ presence }), createSigenergyRoutes({ sigenergy, cloud: sigencloud }), createModulesRoutes({ db, modules, apply: switchBuiltin, available: Object.keys(builtinModules), selfcheckPaths: () => [TOKEN_FILE, DATA_DIR], log, uploads, auth, binding: modules.host.binding }), createEcowittRoutes({ ecowitt, getLanHost: () => externalHost, adminPort: ADMIN_PORT }), createForecastRoutes({ forecast }), createWundergroundRoutes({ wu: wunderground, getForecastCalls: () => forecast.callsPerDay() }), createClimateRoutes({ climate }), createWarningsRoutes({ climate, registry, ruleStore, getForecastStatus: () => forecast.status() }), createCoreRoutes({ calendar, variables, groups, notify, usage, scheduleApp }), createCorePages({ registry, groups, variables, calendar }), createChannelsRoutes({ notify }), createMailReportsRoutes({ mailReports }), createCostsRoutes({ costs }), createDashboardRoutes({ db, registry, recorder, energy, costs, climate, forecast, manager }), createManagerRoutes({ manager, usage }), createLogRoutes({ db, events, tz: () => calendar.timeZone() }), createRulesRoutes({ store: ruleStore, registry, calendar, variables, groups, notify, runtime: rules, tools: ruleTools }), createPanelsRoutes({ users, panels, registry, ruleStore, variables, userHttps: Boolean(userTls), passkeyReady, passkeys, extGuard, onPresenceChange: () => presence.refresh() }), createExternalRoutes({ db, guard: extGuard, listener: extListener, auth, users, tlsDir: TLS_DIR, dyndns, tunnel, selfPeer, reservedPorts: [ADMIN_PORT, USER_PORT, HCU_PORT], tz: () => calendar.timeZone() }), createAiRoutes({ drafts: aiDrafts, assist: aiAssist, chat: aiChat }), createPushRoutes({ webPush, notify, ruleStore, registry, variables, groups, calendar }), createIdeasRoutes({ ruleStore, registry, variables, groups, calendar, notify }), createQuickRoutes({ ruleStore, registry, groups, variables, calendar, notify, appliances, tools: ruleTools, lighting }), createLightingRoutes({ lighting, ruleStore, hue }), createKeysRoutes({ keyLog, registry, ruleStore, lighting }), createAboutRoutes(), createHouseRoutes({ db, calendar, energy, costs, forecast, manager, climate, ecowitt, wunderground, recorder, notify, mailReports })] }), ADMIN_PORT],
  ['user', userServer, USER_PORT],
]) {
  server.on('error', (err) => log(`${name} server error: ${err.message}`, 'err'));
  server.listen(port, '0.0.0.0', () => log(`${name} server listening on port ${port} (plugin ${PLUGIN_ID}, version ${pkg.version})`));
}
extListener.apply().catch(() => log('external port: start failed', 'err')); // no-op while settings.external.enabled is false (the default)
tunnel.apply().catch(() => log('tunnel: start failed', 'err')); // no-op (no process, no listener, no outbound call) while settings.tunnel.enabled is false (the default)

// --- HCU ----------------------------------------------------------------------

async function readToken() {
  // Never exit when the token is missing: the HCU may mount it after start.
  // Logged once, then at a widening interval so the log stays readable.
  let attempts = 0;
  for (;;) {
    try {
      const token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
      if (token) {
        if (attempts) log(`${TOKEN_FILE} is there, after ${attempts * 5} seconds of waiting.`, 'ok');
        return token;
      }
    } catch (_) { /* not there yet */ }
    if (attempts === 0 || (attempts < 120 && attempts % 12 === 0) || attempts % 120 === 0) {
      log(`Waiting for ${TOKEN_FILE} ...`);
    }
    attempts += 1;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
}

// The gear icon in HCUweb sends CONFIG_TEMPLATE_REQUEST and renders the answer:
// a single WEBLINK to the admin UI. Left out until the LAN address is resolved.
function getConfigTemplate() {
  const properties = {};
  if (externalHost) {
    properties.webUi = {
      dataType: 'WEBLINK',
      friendlyName: i18n.t(i18n.household(), 'hcuweb.open.label'),
      currentValue: buildWebUiUrl(externalHost, ADMIN_PORT),
      defaultValue: i18n.t(i18n.household(), 'hcuweb.open.default'),
      groupId: 'main',
      order: 1,
    };
  } else {
    properties.hint = {
      dataType: 'READONLY',
      friendlyName: i18n.t(i18n.household(), 'hcuweb.hint.label'),
      currentValue: i18n.t(i18n.household(), 'hcuweb.hint.text'),
      groupId: 'main',
      order: 1,
    };
  }
  return { groups: { main: { friendlyName: '1 Controller', order: 1 } }, properties };
}

async function start() {
  const authToken = await readToken();
  connector = new HcuConnector({
    host: HCU_HOST,
    port: HCU_PORT,
    authToken,
    pluginId: PLUGIN_ID,
    useSystemEvents: USE_SYSTEM_EVENTS,
    eventTimeoutMs: EVENT_TIMEOUT_MS,
    log,
    getConfigTemplate,
    getDevices: () => hcuPublisher.devices(true),
    getStatusDevices: (ids) => hcuPublisher.statusDevices(ids),
    onControl: (r) => hcuPublisher.control(r),
    onRawEvent: LOG_EVENTS ? (body) => log(`HMIP_SYSTEM_EVENT ${JSON.stringify(body)}`) : null,
  });

  let hcuDown = null; // in-memory HCU-offline alert timer
  const refresh = () => connector.refreshSystemState()
    .catch((err) => log(`System state request failed: ${err.message}`, 'warn'));

  connector.on('connected', () => {
    clearTimeout(hcuDown); hcuDown = null;
    log(`Connected to the HCU (${USE_SYSTEM_EVENTS ? 'push events' : 'polling'}).`, 'ok', { code: 'hcu.connected' });
    servicesDone.then(refresh); // the first full state, after READY and DISCOVER went out and the services run
  });
  connector.on('discoverAnswered', startServices);
  connector.on('stateChanged', (state, opts, deviceIds) => {
    // A delta carries the touched device ids: only those are re-extracted (full refresh and group/home deltas stay full).
    if (state.home) calendar.setHome({ ...homeLocationOf(state) }); // deltas may omit home
    registry.sync('hm', extractEntities(state, { ignorePluginDevices: ignorePluginDevices() || hcuPublisher.active(), deviceIds }), opts);
    if (opts && opts.full && !rulesReady) {
      rulesReady = true;
      // first evaluation passes can take hundreds of ms (cold code): one per timer turn, never inside the state handler
      setTimeout(() => {
        try { climate.ready(); } catch (err) { log(`Climate start failed: ${err.message}`, 'err'); }
        try { lighting.ready(); } catch (err) { log(`Lighting start failed: ${err.message}`, 'err'); }
        manager.ready(); // the start grace of the energy manager runs from here
        if (process.env.RULES_DISABLED === '1') return;
        setTimeout(() => {
          try { Promise.resolve(rules.ready()).catch((err) => log(`Rules start failed: ${err.message}`, 'err')); } catch (err) { log(`Rules start failed: ${err.message}`, 'err'); }
        }, 250);
      }, 250);
    }
  });
  connector.on('channelEvent', (e) => bus.emit('device.event', { connector: 'hm', ...e, eventType: e.channelEventType, entityId: registry.idFor('hm', e.deviceId, e.channelIndex, 'keypress') }));
  connector.on('disconnected', () => {
    log('Connection to the HCU lost.', 'warn', { code: 'hcu.lost' });
    registry.markUnavailable('hm');
    if (!hcuDown) { // stays set after firing: one alert per outage
      const min = webPush.settings().hcuOfflineMin;
      hcuDown = setTimeout(() => notify.alert('hcu.offline', eventMsg('hcu.offline', { min })), min * 60000);
      hcuDown.unref();
    }
  });
  connector.connect();

  // Push sends deltas; a periodic full resync repairs any missed event.
  setInterval(() => { if (connector.connected) refresh(); }, RESYNC_MS).unref();

  // Watchdog: when push goes quiet, poll on the same schedule instead.
  setInterval(() => {
    const stalled = connector.checkEventWatchdog();
    if (stalled && !pollTimer) {
      pollTimer = setInterval(() => { if (connector.connected) refresh(); }, POLL_FALLBACK_MS);
      pollTimer.unref();
    } else if (!stalled && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }, WATCHDOG_MS).unref();

  resolveExternalHost(HCU_HOST).then((host) => {
    externalHost = host;
    log(`Web interface reachable at ${buildWebUiUrl(host, ADMIN_PORT)}`);
  }).catch(() => { /* the link is simply left out until this succeeds */ });
}

start().catch((err) => log(`Start failed: ${err.message}`, 'err'));
