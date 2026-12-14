'use strict';
// S6a: help index + catalogue texts, help-context (non-secret), /help page, ? buttons on the migrated pages.
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { openDb, setSetting } = require('../lib/core/db');
const { Registry } = require('../lib/core/registry');
const { Arbiter } = require('../lib/core/arbiter');
const { Users } = require('../lib/core/users');
const { createAuth } = require('../lib/web/auth');
const { createAdminServer } = require('../lib/web/admin');
const { Backups } = require('../lib/core/backup');
const { createSystemRoutes } = require('../lib/web/systemRoutes');
const { NAV } = require('../lib/web/adminShell');
const { helpContext } = require('../lib/web/adminHealth');
const i18n = require('../lib/core/i18n');

const INDEX = i18n.readModuleJson('help-index.mjs');
const ALLOWED = new Set(['userAppUrl', 'backupAt', 'retentionDays', 'smbTarget', 'timeZone', 'version']);
const navItems = NAV.flatMap((g) => g.items);
const navHrefs = new Set(navItems.map((i) => i[0]));

// --- index vs catalogues ---
const cats = { de: i18n.readModuleJson('i18n-de.mjs'), en: i18n.readModuleJson('i18n-en.mjs') };
for (const [id, e] of Object.entries(INDEX)) {
  for (const l of ['de', 'en']) {
    for (const p of ['title', 'short', 'long']) {
      const v = cats[l][`help.${id}.${p}`];
      assert.ok(typeof v === 'string' && v.trim(), `${l} help.${id}.${p} missing`);
    }
    for (const m of cats[l][`help.${id}.long`].matchAll(/\{(\w+)\}/g)) assert.ok(ALLOWED.has(m[1]), `${l} help.${id}.long: unknown placeholder {${m[1]}}`);
    for (const m of cats[l][`help.${id}.short`].matchAll(/\{(\w+)\}/g)) assert.ok(ALLOWED.has(m[1]), `${l} help.${id}.short: unknown placeholder {${m[1]}}`);
  }
  for (const r of e.related) assert.ok(INDEX[r], `${id}: related ${r} does not exist`);
  assert.ok(navHrefs.has(e.page) || e.page === '/help', `${id}: page ${e.page}`);
  assert.ok(['admin', 'app', 'both'].includes(e.audience), `${id}: audience`);
  assert.ok(Array.isArray(e.fields));
}
for (const i of navItems) assert.ok(INDEX[`page.${i[1].replace(/^nav\./, '')}`], `no page entry for ${i[0]}`);
assert.ok(INDEX['page.unknown']);
for (const k of Object.keys(cats.de).filter((k) => /^glossary\.\w+\.term$/.test(k))) assert.ok(cats.de[k.replace('.term', '.def')]);
assert.ok(Object.keys(cats.de).filter((k) => /^glossary\..*\.term$/.test(k)).length >= 19);

const LATER = []; // async pinned checks, run at the start of the async part
// --- S6b: pinned facts. Each row: phrases in the German AND English short+long text, plus a check against the code. ---
{
  const engine = require('../lib/rules/engine');
  const { DEFAULTS: RT } = require('../lib/rules/runtime');
  const { DEFAULTS: CL } = require('../lib/climate/signals');
  const { canSee } = require('../lib/panels/model');
  const { validatePanel } = require('../lib/panels/store');
  const { Users } = require('../lib/core/users');
  const src = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const bk = src('lib/core/backup.js');
  // condition fixture: weekday leaves, ctx.weekday = 1 -> A true, B and C false
  const leaf = (day, combine) => ({ kind: 'weekday', days: [day], ...(combine ? { combine } : {}) });
  const ctx = { weekday: 1, values: {}, unreach: {} };
  const PINNED = [
    { id: 'home.today', de: ['nur angezeigt'], en: ['only shown'], check: () => {
      // the promise is true: the Home sentences are computed by a module that never sends, releases or commands anything
      const code = src('lib/web/adminHealth.js');
      assert.ok(!/\.command\(|\.send\(|\.release\(/.test(code), 'adminHealth.js never writes');
    } },
    { id: 'page.system.migrate', de: ['ausgeschaltet'], en: ['switched off'], check: () => {
      // the promise is true: both save sites of the legacy import write the rule disabled
      const src = fs.readFileSync(path.join(__dirname, '../lib/rules/legacyImport.js'), 'utf8');
      assert.strictEqual(src.split(/enabled: false/).length - 1, 2, 'legacyImport saves disabled at both sites');
    } },
    { id: 'page.system.hcu', de: ['ändert nichts'], en: ['changes nothing'], check: () => {
      // read-only: the route answers GET only and never handles a write method
      const { createHmRoutes } = require('../lib/connectors/homematic/routes');
      const r = createHmRoutes({ db: null, registry: { list: () => [], getState: () => null }, getStatus: () => ({}) });
      for (const method of ['POST', 'PUT', 'DELETE']) LATER.push(async () => assert.strictEqual(await r({ method }, {}, { url: '/hcu', rawBody: '', json() {} }), false, `${method} /hcu`));
    } },
    { id: 'push.https', de: ['HTTPS', 'iOS 16.4'], en: ['HTTPS', 'iOS 16.4'], check: () => {
      // the phone app only offers notifications in a secure context (HTTPS or localhost) and on iOS only when installed
      const app = fs.readFileSync(path.join(__dirname, '../lib/web/app/app.mjs'), 'utf8');
      assert.ok(/pushSupported = \(\) => window\.isSecureContext/.test(app));
      assert.ok(/iOS 16\.4/.test(cats.de['app.push.hintIos']));
    } },
    { id: 'ai.provider', de: ['standardmäßig aus', 'nur Entwürfe'], en: ['off by default', 'only writes drafts'], check: () => {
      // provider off by default; approved rules are created switched off; the AI may not touch locks or email
      assert.ok(/enabled: false, url: ''/.test(src('lib/ai/drafts.js')));
      assert.ok(/enabled: false, category: 'AI draft'/.test(src('lib/ai/drafts.js')));
      assert.ok(/lock/.test(src('lib/ai/policy.js')) && /email/.test(src('lib/ai/policy.js')));
    } },
    { id: 'ai.chat', de: ['standardmäßig aus', 'Bestätigungskarte', 'nie'], en: ['off by default', 'confirmation card', 'never controls locks'], check: () => {
      // chat off by default; the model has no tools and the app confirms every command
      assert.ok(/enabled: false, intents:/.test(src('lib/ai/chat.js')));
      assert.ok(/confirm/i.test(src('lib/ai/chat.js')));
    } },
    { id: 'rules.how', de: ['ODER', 'jeder Auslöser'], en: ['OR', 'any trigger'], check: () => {
      const rule = { id: 'r', triggers: [{ type: 'time', at: '10:00' }, { type: 'time', at: '11:00' }], branches: [{ conditions: [], actions: [{}] }] };
      const c2 = { prevMinute: 659, nowMinute: 660, weekday: 1, values: {}, unreach: {} }; // 10:59 -> 11:00: only the second trigger fires
      const r = engine.evaluate(rule, c2);
      assert.deepStrictEqual(r.firedTriggerIndexes, [1]); assert.strictEqual(r.fired, true);
    } },
    { id: 'channels.smtp', de: ['erneut'], en: ['re-enter'], check: () => LATER.push(async () => {
      // changing smtp.host without a password in the same request is refused and keeps the stored host and password
      const { createCoreRoutes } = require('../lib/web/coreApi');
      const { Notify } = require('../lib/core/notify');
      const n = new Notify({ db: openDb(':memory:') });
      n.setSettings({ push: { serverUrl: 'https://ntfy.sh' }, smtp: { provider: 'custom', host: 'mail.example.test', port: 587, secure: false, user: '', pass: 'fake-pass', from: '' } });
      const route = createCoreRoutes({ calendar: {}, variables: {}, groups: {}, notify: n });
      let status = 0;
      await route({ method: 'PUT' }, null, { url: '/api/v1/settings/notify', rawBody: JSON.stringify({ smtp: { host: 'other.example.test' } }), json: (b, s) => { status = s; } });
      assert.strictEqual(status, 400);
      assert.strictEqual(n.settings().smtp.host, 'mail.example.test');
      assert.strictEqual(n.settings().smtp.pass, 'fake-pass');
    }) },
    { id: 'channels.ntfy', de: ['gelöscht', 'https://ntfy.sh'], en: ['deleted', 'https://ntfy.sh'], check: () => LATER.push(async () => {
      // changing the ntfy server without clearKeys is refused; with clearKeys the stored keys are blanked
      const { createCoreRoutes } = require('../lib/web/coreApi');
      const { Notify } = require('../lib/core/notify');
      const n = new Notify({ db: openDb(':memory:') });
      n.savePushUser({ id: 'u', name: 'A', key: 'fake-key' });
      const route = createCoreRoutes({ calendar: {}, variables: {}, groups: {}, notify: n });
      const put = async (b) => route({ method: 'PUT' }, null, { url: '/api/v1/settings/notify', rawBody: JSON.stringify(b), json: () => {} });
      await put({ push: { serverUrl: 'https://ntfy.example.test' } });
      assert.strictEqual(n.getPushUser('u').key, 'fake-key');
      await put({ push: { serverUrl: 'https://ntfy.example.test', clearKeys: true } });
      assert.strictEqual(n.getPushUser('u').key, '');
    }) },
    { id: 'inuse', de: ['kann nicht gelöscht werden'], en: ['cannot be deleted'], check: () => {
      const { crud } = require('../lib/web/coreApi');
      let deleted = false;
      const store = { get: () => ({ id: 'x' }), delete: () => { deleted = true; } };
      let status = 0;
      crud('/p', store, (b) => b, { inUse: () => [{ type: 'rule', name: 'R', href: '/rules' }] })({ method: 'DELETE' }, null, { url: '/p/x', rawBody: '', json: (b, s) => { status = s; } });
      assert.strictEqual(status, 409); assert.strictEqual(deleted, false);
    } },
    { id: 'rules.conditions', de: ['UND vor ODER', 'eine Ebene'], en: ['AND before OR', 'one level'], check: () => {
      assert.strictEqual(engine.evalConditionList([leaf(1), leaf(2, 'OR'), leaf(3, 'AND')], ctx, '').pass, true); // A OR (B AND C) with A=true
      assert.strictEqual(engine.evalConditionList([leaf(2), leaf(3, 'AND'), leaf(1, 'OR')], ctx, '').pass, true);  // (B AND C) OR A
      assert.strictEqual(engine.evalConditionList([leaf(2), leaf(1, 'OR'), leaf(3, 'AND')], ctx, '').pass, false); // B OR (A AND C): C false
    } },
    { id: 'rules.branches', de: ['SONST', 'erste'], en: ['ELSE', 'first'], check: () => {
      const rule = { id: 'r', branches: [{ conditions: [leaf(1)], actions: ['a'] }, { conditions: [leaf(1)], actions: ['b'] }, { conditions: [], actions: ['c'] }] };
      assert.strictEqual(engine.evaluateConditionsOnly(rule, ctx).branchIndex, 0); // first match wins
      assert.strictEqual(engine.evaluateConditionsOnly({ id: 'r', branches: [{ conditions: [leaf(2)], actions: ['a'] }, { conditions: [], actions: ['c'] }] }, ctx).branchIndex, 1); // else
      assert.strictEqual(engine.evaluateConditionsOnly({ id: 'r', branches: [{ conditions: [leaf(2)], actions: ['a'] }] }, ctx).branchIndex, -1); // no else: nothing
    } },
    { id: 'rules.cooldown', de: ['1 Sekunde'], en: ['1 second'], check: () => assert.strictEqual(RT.cooldownSeconds, 1) /* default 60 s -> 1 s, owner approval 2026-12-06 */ },
    { id: 'rules.unreachable', de: ['nicht erreichbar', 'nie als 0'], en: ['not reachable', 'never treated as 0'], check: () => {
      const cond = { kind: 'device', entityId: 'E', op: '<', value: '5' };
      const key = engine.keyOf(cond);
      const unreachable = engine.evalCondition(cond, { values: { [key]: 0 }, unreach: { E: true } }, '1'); // 0 < 5 would pass
      assert.strictEqual(unreachable.pass, false);
      assert.strictEqual(engine.evalCondition(cond, { values: {}, unreach: {} }, '1').pass, false); // no value: not 0 either
      assert.strictEqual(engine.evalCondition(cond, { values: { [key]: 0 }, unreach: {} }, '1').pass, true); // control: a real 0 passes
    } },
    { id: 'rules.testrun', de: ['sendet nie'], en: ['never sends'], check: () => {
      const sim = src('lib/rules/simulator.js');
      assert.ok(!/\.command\(|arbiter|connector\.send|sendHm|systemRequest/.test(sim.replace(/^\s*\/\/.*$/gm, '')), 'simulator must not reach the arbiter or a connector');
    } },
    { id: 'rules.needs', de: ['Push', 'Mailserver'], en: ['Push', 'mail server'], check: () => LATER.push(async () => {
      const { setupNeeds } = await import(require('node:url').pathToFileURL(path.join(__dirname, '../lib/web/admin-static/rules-model.mjs')).href);
      assert.strictEqual(setupNeeds({}).push.href, '/channels');
      assert.strictEqual(setupNeeds({ pushUsers: [{ id: 'u' }] }).push, null);
    }) },
    { id: 'rules.log', de: ['30 Tage'], en: ['30 days'], check: () => assert.strictEqual(RT.logRetentionDays, 30) },
    { id: 'log.retention', de: ['30 Tage', '365'], en: ['30 days', '365'], check: () => {
      assert.strictEqual(RT.logRetentionDays, 30);
      const page = src('lib/web/admin-static/log.mjs');
      assert.ok(/const KEEP = \[7, 30, 90, 365\]/.test(page), 'the page offers 7, 30, 90, 365');
    } },
    { id: 'manual.hold', de: ['120 Minuten'], en: ['120 minutes'], check: () => {
      const a = new Arbiter({ db: openDb(':memory:'), bus: new EventEmitter(), registry: new Registry({ db: openDb(':memory:'), bus: new EventEmitter() }), send: async () => ({}) });
      assert.deepStrictEqual(a.settings().manualHold, { mode: 'duration', minutes: 120 });
    } },
    { id: 'shading.tilt', de: ['Lamellen'], en: ['slat'], check: () => {
      const { buildRules } = require('../lib/climate/shading');
      const facades = [{ id: 'f', name: 'F', azimuthDeg: 180 }];
      const ids = { gain: { f: 'g' }, summerMode: 's', heatExpected: null, storm: null };
      const base = { facadeId: 'f', shutterEntityIds: ['x'], closedLevel: 80, closeAboveWm2: 250, openBelowWm2: 120, closeDwellMin: 10, openDwellMin: 20, onlyWhenWarm: true, skipOnStorm: true };
      const act = (tilt) => buildRules([{ ...base, closedTilt: tilt, openTilt: null }], facades, ids).rules[0].branches[0].actions[0];
      assert.strictEqual(act(40).slatsLevel, 40);
      assert.ok(!('slatsLevel' in act(null)));
      // Raffstore mode: level 100 and the tilt percentage as the slat position
      const rsAct = buildRules([{ ...base, closedTilt: null, openTilt: null, raffstore: { tiltPct: 55, sun: 'downTilt', heat: 'downClosed', sunGone: 'downOpen', stormUp: true, frostUp: true } }], facades, ids).rules[0].branches[0].actions[0];
      assert.deepStrictEqual([rsAct.level, rsAct.slatsLevel], [100, 55]);
    } },
    { id: 'climate.inputs', de: ['kann gewählt werden', 'Außentemperatur', 'Sonneneinstrahlung', 'Windgeschwindigkeit'], en: ['can be chosen', 'outdoor temperature', 'solar radiation', 'wind speed'], check: () => {
      // the forecast stand-ins (FORECAST_FALLBACK) are only offered once by suggestInputs; at runtime an empty input stays unused
      const sg = require('../lib/climate/signals');
      const { Climate } = require('../lib/climate/climate');
      assert.deepStrictEqual(Object.keys(sg.FORECAST_FALLBACK), ['outdoorTemperature', 'solarRadiation', 'windSpeed']);
      const db = openDb(':memory:'); const reg = new Registry({ db, bus: new EventEmitter() });
      reg.sync('forecast', Object.values(sg.FORECAST_FALLBACK).map((field) => ({ deviceId: 'open-meteo', channelIndex: 0, field, capability: 'temperature', name: field, value: 1, available: true, attrs: {} })));
      const s = sg.suggestInputs(reg);
      for (const [k, field] of Object.entries(sg.FORECAST_FALLBACK)) assert.strictEqual(s[k], reg.idFor('forecast', 'open-meteo', 0, field), `${k} is suggested from the forecast`);
      assert.strictEqual(s.windGust, null, 'no forecast stand-in for gusts');
      assert.ok(!/FORECAST_FALLBACK/.test(src('lib/climate/climate.js')), 'Climate itself never falls back to the forecast');
      assert.strictEqual(new Climate({ db, bus: new EventEmitter(), registry: reg, publish() {} }).read(null), null, 'an empty input reads as no data');
    } },
    { id: 'climate.testmode', de:['Testmodus', 'schaltet nichts'], en: ['test mode', 'switches nothing'], check: () => assert.strictEqual(CL.enabled, false) },
    { id: 'backup.schedule', de: ['03:15', '14 Tage'], en: ['03:15', '14 days'], check: () => {
      const d = new Backups({ db: openDb(':memory:'), dataDir: os.tmpdir(), configFile: '', recorder: { state: 'off' }, auth: { isOn: () => true }, calendar: { timeZone: () => 'Europe/Berlin' } }).settings();
      assert.strictEqual(d.at, '03:15'); assert.strictEqual(d.retentionDays, 14);
    } },
    { id: 'backup.smb', de: ['ohne Geheimnisse', 'eigenen automatischen'], en: ['without secrets', 'own automatic'], check: () => {
      // not exported: source scan. Only non-secret archives are uploaded, and rotation lists only the plugin's own auto-named files.
      assert.ok(/smb\.enabled && !includeSecrets/.test(bk), 'smb upload must exclude archives with secrets');
      assert.ok(/SMB_AUTO_RE\.test\(n\)/.test(bk) && /hcu-advanced-controller-auto-/.test(bk), 'smb rotation must be limited to own auto files');
    } },
    { id: 'password.forgot', de: ['Wiederherstellungs-Link', 'ausgeschaltet'], en: ['recovery link', 'switched off'], check: () => {
      const a = src('lib/web/auth.js');
      assert.ok(a.includes('reset\\/([0-9a-f]{64})$') && /recoveryTokenHash: null/.test(a) && /mode: 'off'/.test(a), 'recovery link switches the password off');
    } },
    { id: 'app.guest', de: ['Gäste', 'keine Türschlösser entsperren'], en: ['guests', 'cannot unlock door locks'], check: () => {
      assert.strictEqual(canSee('guest', 'household'), false);
      assert.strictEqual(canSee('guest', 'everyone'), true);
      assert.strictEqual(canSee('user', 'household'), true);
      assert.strictEqual(canSee('guest', 'admins'), false);
    } },
    { id: 'app.pin', de: ['4 bis 8 Ziffern'], en: ['4 to 8 digits'], check: () => {
      const u = new Users({ db: openDb(':memory:'), bus: new EventEmitter() });
      for (const bad of ['123', '123456789', '12a4']) assert.throws(() => u.save({ name: 'X', role: 'user', pin: bad }), /4 to 8 digits/);
      u.save({ name: 'Y', role: 'user', pin: '1234' }); u.save({ name: 'Z', role: 'user', pin: '12345678' });
    } },
    { id: 'ecowitt.push', de: ['/ecowitt', '8820'], en: ['/ecowitt', '8820'], check: () => {
      // the push route takes any path below /data/report, and 8820 is the default admin port
      assert.ok(src('lib/connectors/ecowitt/EcowittConnector.js').includes("url.startsWith('/data/report')"));
      assert.ok(/Number\(process\.env\.ADMIN_PORT\) \|\| 8820/.test(src('index.js')), 'default admin port 8820');
    } },
    { id: 'wu.quota', de: ['1500', '288'], en: ['1500', '288'], check: () => {
      // 288 calls per day at the default 300 s; 60 s is the floor
      const { callsPerDay, MIN_POLL_SEC, DEFAULTS: WD, DAILY_LIMIT } = require('../lib/connectors/wunderground/WundergroundConnector');
      assert.strictEqual(callsPerDay(300), 288); assert.strictEqual(WD.station.pollIntervalSec, 300);
      assert.strictEqual(MIN_POLL_SEC, 60); assert.strictEqual(DAILY_LIMIT, 1500);
    } },
    { id: 'wu.upload', de: ['standardmäßig aus'], en: ['off by default'], check: () => {
      // the upload is off by default and its station key is redacted from backups
      const { DEFAULTS: WD } = require('../lib/connectors/wunderground/WundergroundConnector');
      assert.strictEqual(WD.upload.enabled, false); assert.strictEqual(WD.station.enabled, false);
      assert.ok(/SECRET_KEY = \/\(pass\(word\|key\)\?/.test(bk) && new RegExp('(pass(word|key)?|secret|token|api[_-]?key|pins?)$', 'i').test('stationPassword'), 'stationPassword matches the backup redaction regex');
    } },
    { id: 'app.install', de: ['HTTPS'], en: ['HTTPS'], check: () => assert.ok(/HTTPS/i.test(src('docs/flows.md')), 'docs mention the HTTPS requirement') },
    { id: 'who.can.see', de: ['Familie und Gäste', 'Nur Admins', 'Schlösser'], en: ['Family and guests', 'Admins only', 'locks'], check: () => {
      const lock = { capability: 'lock' };
      const deps = { registry: { get: () => lock }, ruleStore: { get: () => null }, variables: { get: () => null }, otherTileIds: new Set() };
      const panel = (visibleTo) => ({ name: 'P', rooms: [], values: [], tiles: [{ label: 'Door', icon: 'lock', visibleTo, link: { type: 'entity', entityId: 'E', action: 'unlock' } }] });
      const bad = validatePanel(panel('everyone'), deps, { strict: true });
      assert.ok(bad.errors.some((e) => /lock may not be visible to everyone/.test(e.message)), JSON.stringify(bad.errors));
      assert.ok(!validatePanel(panel('household'), deps, { strict: true }).errors.some((e) => /visible to everyone/.test(e.message)));
    } },
    { id: 'panels.publish', de: ['Noch nicht sichtbar', 'Sichtbar machen'], en: ['not visible yet', 'Make visible'], check: () => {
      // a saved panel is invisible until published; later edits stay in the draft; unpublishing hides it again
      const db2 = openDb(':memory:'); const bus2 = new EventEmitter();
      const reg2 = new Registry({ db: db2, bus: bus2 });
      const { Panels } = require('../lib/panels/store');
      const { Variables } = require('../lib/core/variables');
      const { RuleStore } = require('../lib/rules/store');
      const ps = new Panels({ db: db2, bus: bus2, registry: reg2, ruleStore: new RuleStore({ db: db2, bus: bus2 }), variables: new Variables({ db: db2, bus: bus2 }) });
      const p = ps.save({ name: 'P', rooms: [], values: [], tiles: [] });
      assert.strictEqual(ps.published().length, 0);
      assert.strictEqual(ps.publish(p.id).ok, true);
      assert.strictEqual(ps.published().length, 1);
      ps.save({ id: p.id, name: 'P2', rooms: [], values: [], tiles: [] });
      assert.strictEqual(ps.published()[0].name, 'P');
      assert.strictEqual(ps.get(p.id).dirty, true);
      ps.unpublish(p.id);
      assert.strictEqual(ps.published().length, 0);
    } },
    { id: 'start.first', de: ['fünf Schritte'], en: ['five steps'], check: () => {
      assert.strictEqual(Object.keys(cats.de).filter((k) => /^setup\.step\.\w+\.title$/.test(k)).length, 5);
    } },
    { id: 'groups.kind', de: ['gleichen Art'], en: ['same kind'], check: () => {
      const { Groups } = require('../lib/core/variables');
      const reg = { get: (id) => ({ s1: { capability: 'switch' }, d1: { capability: 'dimmer' } }[id]) };
      const g = new Groups({ db: openDb(':memory:'), registry: reg });
      g.save({ id: 'g', name: 'G', kind: 'switch', members: ['s1'] });
      assert.throws(() => g.save({ id: 'g', name: 'G', kind: 'switch', members: ['s1', 'd1'] }), /not switch/);
    } },
    { id: 'variables.how', de: ['nie an die HCU', 'nicht gelöscht'], en: ['never sent to the HCU', 'cannot be deleted'], check: () => {
      // a value set through the page's route (variables.setValue) emits variable.changed with prev and value, so rules watching it react
      const { Variables } = require('../lib/core/variables');
      const b = new EventEmitter(); const seen = [];
      b.on('variable.changed', (e) => seen.push(e));
      const vs = new Variables({ db: openDb(':memory:'), bus: b });
      vs.save({ id: 'v', name: 'V', type: 'number', value: 1 });
      assert.strictEqual(seen.length, 0); // save() is silent
      vs.setValue('v', 5);
      assert.deepStrictEqual(seen, [{ id: 'v', value: 5, prev: 1 }]);
      assert.ok(/variables\.setValue\(/.test(src('lib/web/coreApi.js')), 'the value route calls setValue');
    } },
    { id: 'schedules.how', de: ['jede Regel', 'Einmal-Modus'], en: ['every rule', 'no once mode'], check: () => {
      // the route refuses mode once (legacy rows stay readable); a stored profile is looked up live, so a change reaches every user
      const { validProfile } = require('../lib/web/coreApi');
      assert.throws(() => validProfile({ name: 'P', mode: 'once', at: '06:00', date: '2026-12-01' }), /mode must be/);
      assert.strictEqual(validProfile({ name: 'P', mode: 'daily', at: '06:00' }).mode, 'daily');
      const { Calendar } = require('../lib/core/calendar');
      const cal = new Calendar({ db: openDb(':memory:') });
      cal.saveTimeProfile({ id: 'p', name: 'P', mode: 'daily', at: '06:00' });
      const ctx1 = cal.context(Date.UTC(2026, 0, 12, 12, 0));
      cal.saveTimeProfile({ id: 'p', name: 'P', mode: 'daily', at: '07:00' });
      assert.strictEqual(ctx1.timeProfiles.p.at, '06:00');
      assert.strictEqual(cal.context(Date.UTC(2026, 0, 12, 12, 0)).timeProfiles.p.at, '07:00'); // the rules read this map on every pass
    } },
    { id: 'calendar.school', de: ['automatisch', 'nicht bearbeitet'], en: ['automatic', 'not edited'], check: () => {
      // a school-holiday row (source schoolHolidays) is locked: PUT and DELETE answer 409 calendar.auto
      const { crud, validEvent, eventGuard } = require('../lib/web/coreApi');
      const row = { id: 'school-1', name: 'Sommerferien', startDate: '2026-07-27', endDate: '2026-09-07', source: 'schoolHolidays' };
      let changed = false;
      const store = { get: () => row, list: () => [row], save: () => { changed = true; return row; }, delete: () => { changed = true; } };
      for (const method of ['PUT', 'DELETE']) {
        let out = null;
        crud('/p', store, validEvent, { guard: eventGuard })({ method }, null, { url: '/p/school-1', rawBody: JSON.stringify(row), json: (b, s) => { out = [s, b.code]; } });
        assert.deepStrictEqual(out, [409, 'calendar.auto'], method);
      }
      assert.strictEqual(changed, false);
    } },
    { id: 'page.automation.calendar', de: ['Berlin', 'März, Juni, September und Dezember'], en: ['Berlin', 'March, June, September and December'], check: () => {
      const { Calendar, seasonOf } = require('../lib/core/calendar');
      const cal = new Calendar({ db: openDb(':memory:') }); // no home set: no location from the HCU
      assert.deepStrictEqual([cal.location().latitude, cal.location().longitude, cal.location().fallback], [52.52, 13.405, true]);
      assert.deepStrictEqual([2, 3, 5, 6, 8, 9, 11, 12].map((m) => seasonOf(m)), ['winter', 'spring', 'spring', 'summer', 'summer', 'autumn', 'autumn', 'winter']);
    } },
    { id: 'alerts.centre', de: ['schaltet nie'], en: ['never switch'], check: () => {
      // an alert only shows, acknowledges and snoozes: the module has no command, release or send call
      const code = src('lib/core/alerts.js');
      for (const bad of ['.command(', '.release(', 'send(']) assert.ok(!code.includes(bad), `lib/core/alerts.js contains ${bad}`);
    } },
    { id: 'alerts.battery', de: ['Batterie'], en: ['battery'], check: () => {
      // the HCU mapping turns channel 0 lowBat into an entity of capability 'battery' (what the alert watches)
      assert.ok(/add\('lowBat', 'battery'/.test(src('lib/connectors/homematic/mapping.js')), 'lowBat maps to a battery entity');
      assert.ok(/e\.capability === 'battery'/.test(src('lib/core/alerts.js')), 'alerts watch capability battery');
    } },
    { id: 'app.alerts', de: ['nur zur Information'], en: ['for information only'], check: () => {
      // the user-port alerts route is read-only: one GET, no POST/PUT/DELETE and no acknowledge call
      const api = src('lib/web/userApi.js');
      assert.ok(/m === 'GET' && path === 'alerts'/.test(api), 'alerts is a GET route');
      assert.ok(!/(POST|PUT|DELETE|PATCH)'? && path === 'alerts|path === 'alerts' && m !== 'GET'|\.ack\(|\.snooze\(/.test(api), 'no write route for alerts on the user port');
    } },
    { id: 'hm.pins', de: ['nie wieder angezeigt', 'leer lassen'], en: ['never shown again', 'blank'], check: () => LATER.push(async () => {
      // a stored PIN is never returned (list says only pinSet), blank keeps it, clear removes it
      const { createHmRoutes } = require('../lib/connectors/homematic/routes');
      const d = openDb(':memory:');
      const reg = { list: () => [{ id: 'e1', capability: 'lock', present: true, deviceId: 'L1', name: 'Door' }] };
      const route = createHmRoutes({ db: d, registry: reg });
      const call = async (method, url, b) => { let o; await route({ method }, {}, { url, rawBody: b === undefined ? '' : JSON.stringify(b), json: (x) => { o = x; } }); return o; };
      await call('PUT', '/api/v1/hm/locks/L1', { pin: 'fake-pin-4471' });
      assert.ok(!JSON.stringify(await call('GET', '/api/v1/hm/locks')).includes('fake-pin-4471'));
      await call('PUT', '/api/v1/hm/locks/L1', { pin: '' });
      assert.strictEqual((await call('GET', '/api/v1/hm/locks'))[0].pinSet, true);
      await call('PUT', '/api/v1/hm/locks/L1', { clear: true });
      assert.strictEqual((await call('GET', '/api/v1/hm/locks'))[0].pinSet, false);
    }) },
    { id: 'shelly.password', de: ['leer lassen', 'erneut eingeben'], en: ['leave it blank', 'enter the password again'], check: () => LATER.push(async () => {
      // masked (hasPassword), blank keeps, a changed address needs the password again
      const { ShellyConnector } = require('../lib/connectors/shelly/ShellyConnector');
      const { createShellyRoutes } = require('../lib/connectors/shelly/routes');
      const shelly = new ShellyConnector({ db: openDb(':memory:'), publish: () => {} });
      const route = createShellyRoutes({ shelly });
      const call = async (method, url, b) => { let o; let st = 200; await route({ method }, {}, { url, rawBody: JSON.stringify(b), json: (x, s = 200) => { o = x; st = s; } }); return { o, st }; };
      const made = await call('POST', '/api/v1/shelly/devices', { name: 'P', kind: 'switch', host: '10.0.0.5', password: 'fake-pw-8812' });
      assert.strictEqual(made.o.hasPassword, true);
      assert.ok(!JSON.stringify(made.o).includes('fake-pw-8812'));
      const id = made.o.id;
      assert.strictEqual((await call('PUT', `/api/v1/shelly/devices/${id}`, { name: 'P', kind: 'switch', host: '10.0.0.5' })).st, 200);
      assert.strictEqual(shelly._raw(id).password, 'fake-pw-8812', 'blank keeps');
      assert.strictEqual((await call('PUT', `/api/v1/shelly/devices/${id}`, { name: 'P', kind: 'switch', host: '10.0.0.6' })).st, 400);
    }) },
    { id: 'sigenergy.modbus', de: ['502', 'eine Sekunde'], en: ['502', 'one second'], check: () => {
      const { DEFAULTS } = require('../lib/connectors/sigenergy/SigenergyConnector');
      assert.strictEqual(DEFAULTS.port, 502);
      assert.ok(/REQUEST_GAP_MS = 1000/.test(src('lib/connectors/sigenergy/modbusClient.js')));
      assert.strictEqual(src('lib/connectors/sigenergy/SigenergyConnector.js').split('writeSingleRegister(').length - 1, 1, 'the connector has exactly one write call (wallbox start/stop)');
    } },
    { id: 'sigenergy.signs', de: ['Bezug', 'Einspeisung', 'Laden', 'nie kleiner als 0'], en: ['import', 'export', 'charging', 'never below 0'], check: () => {
      const { itemsFor } = require('../lib/connectors/sigenergy/SigenergyConnector');
      const mk = (pv, grid, bat) => itemsFor({ plant: { pvPowerKw: pv, gridPowerKw: grid, operatingMode: 2, remoteEmsEnable: 0, alarms: [0] }, inverter: { batteryPowerKw: bat, batterySoc: 50 }, wallbox: null }, { room: '' });
      const v = (items, f) => items.find((i) => i.field === f).value;
      assert.strictEqual(v(mk(4.2, -1.5, 2), 'gridPower'), -1500); // minus = export, as stored
      assert.strictEqual(v(mk(4.2, -1.5, 2), 'homePower'), 700); // solar + grid - battery
      assert.strictEqual(v(mk(0, 0, 3), 'homePower'), 0); // never below 0
      assert.ok(/\+ = charging, - = discharging/.test(src('lib/connectors/sigenergy/modbusClient.js')));
    } },
    { id: 'history.wind', de: ['350°', '10°'], en: ['350°', '10°'], check: () => {
      const { circularMean } = require('../lib/history/downsample');
      const m = circularMean([350, 10]);
      assert.ok(Math.min(m, 360 - m) < 1, 'wind direction is averaged around the compass');
    } },
    { id: 'energy.screen', de: ['alle 60 Sekunden', 'positiver Wert Bezug'], en: ['every 60 seconds', 'positive value means import'], check: () => {
      assert.ok(/power' \? \{ mode: 'interval', intervalS: 60 \}/.test(src('lib/history/energy.js')), 'power values are recorded every 60 s'); // the energy screen auto-records chosen power values at 60 s
    } },
    { id: 'warnings.heat', de: ['28 °C', '11:00', '23:00', '08:00'], en: ['28 °C', '11:00', '23:00', '08:00'], check: () => {
      const h = CL.warners.heat;
      assert.deepStrictEqual([h.currentThresholdC, h.currentTriggerFromTime, h.resetTime, h.forecastTriggerFromTime, h.useForecastHigh], [28, '11:00', '23:00', '08:00', false]);
    } },
    { id: 'warnings.frost', de: ['-1 °C', '90 %', '2 °C', 'angepasst'], en: ['-1 °C', '90 %', '2 °C', 'adjusted'], check: () => {
      const { clampWarners } = require('../lib/climate/signals');
      const f = CL.warners.frost;
      assert.deepStrictEqual([f.thresholdTempC, f.thresholdHumidityPct, f.resetTempC], [-1, 90, 2]);
      const w = JSON.parse(JSON.stringify(CL.warners)); w.frost.resetTempC = -3; // reset not above the trigger: raised and reported
      const c = clampWarners(w);
      assert.strictEqual(c.warners.frost.resetTempC, -0.9); assert.strictEqual(c.clamped[0].path, 'warners.frost.resetTempC');
    } },
    { id: 'warnings.storm', de: ['35 km/h', '50 km/h', '90 km/h', '15 km/h'], en: ['35 km/h', '50 km/h', '90 km/h', '15 km/h'], check: () => {
      const s = CL.warners.storm;
      assert.deepStrictEqual([s.thresholdFrontalSpeed, s.thresholdShadowSpeed, s.instantGustThresholdKmh, s.cooldownMaxSpeed], [35, 50, 90, 15]);
    } },
    { id: 'warnings.reset', de: ['innerhalb einer Minute', 'nicht aus'], en: ['within a minute', 'not switch the warning off'], check: () => {
      // a reset drops the remembered state and ticks again at once; the next tick (default every 60 s) re-evaluates the live values
      assert.strictEqual(CL.tickS, 60);
      const code = src('lib/climate/climate.js');
      assert.ok(/resetWarner\(kind\) \{[\s\S]*?this\.warn\[kind\] = null;\s*this\.tick\(\);/.test(code), 'resetWarner clears the warner state and re-evaluates');
      assert.ok(!/resetWarner[\s\S]{0,400}enabled\s*=/.test(code), 'reset never switches the warning off');
    } },
    { id: 'warnings.test', de: ['schaltet nichts'], en: ['switches nothing'], check: () => {
      // the test is pure: no registry, publish, arbiter or connector in the module, and two runs give the same answer
      const w = src('lib/climate/warnings.js').replace(/^\s*\/\/.*$/gm, '');
      assert.ok(!/arbiter|\.command\(|\.send\(|publish\(|registry\./.test(w), 'warnings.js reaches no device');
      const { testWarner } = require('../lib/climate/warnings');
      const cfg = { ...CL.warners.heat, currentTriggerFromTime: '00:00' };
      const a = testWarner('heat', cfg, { tempC: 40 }, { nowMs: Date.UTC(2026, 0, 12, 10), tz: 'UTC' });
      assert.strictEqual(a.active, true);
      assert.deepStrictEqual(testWarner('heat', cfg, { tempC: 40 }, { nowMs: Date.UTC(2026, 0, 12, 10), tz: 'UTC' }), a);
      assert.strictEqual(testWarner('heat', cfg, { tempC: 20 }, { nowMs: Date.UTC(2026, 0, 12, 10), tz: 'UTC' }).active, false); // not remembered from the run before
    } },
    { id: 'warnings.notify', de: ['noch aus', '30 Minuten'], en: ['still off', '30 minutes'], check: () => {
      const { templateRule, EVENTS } = require('../lib/core/notify');
      const r = templateRule('weather.warning', { entityId: 'E', name: 'Heat warning' }, 'en');
      assert.strictEqual(r.enabled, false); assert.strictEqual(r.cooldownSeconds, 1800); assert.strictEqual(r.triggers[0].entityId, 'E');
      assert.ok(EVENTS.find((e) => e.key === 'weather.warning').roles.includes('user'));
      assert.ok(/enabled: false/.test(src('lib/core/notify.js')) && /always disabled/.test(src('lib/web/pushRoutes.js')), 'the route saves the rule disabled');
    } },
    { id: 'appliances.calibration', de: ['20 W', '3 Stunden', 'schaltet nichts'], en: ['20 W', '3 hours', 'switches nothing'], check: () => {
      const cal = require('../lib/connectors/derived/Calibration');
      assert.strictEqual(cal.START_THRESHOLD_W, 20);
      assert.ok(src('lib/connectors/derived/Calibration.js').includes('3 * 60 * 60 * 1000'), '3 hours default in the source');
      // the recording only measures: no device write path in the detector, store, calibration or routes
      for (const f of ['appliances.js', 'Calibration.js', 'FinishDetector.js', 'routes.js']) assert.ok(!/\.command\(|arbiter|connector\.send|sendHm|systemRequest/i.test(src(`lib/connectors/derived/${f}`)), `${f} writes to a device`);
    } },
    { id: 'appliances.stages', de: ['Bereit', 'Läuft', 'Gleich fertig', 'Fertig', '{{trigger.durationMin}}'], en: ['Idle', 'Running', 'Finishing', 'Done', '{{trigger.durationMin}}'], check: () => {
      const { STAGES } = require('../lib/connectors/derived/FinishDetector');
      assert.deepStrictEqual(STAGES, ['idle', 'running', 'finishing', 'done']);
      const { fillPlaceholders } = require('../lib/rules/actions');
      assert.strictEqual(fillPlaceholders('{{trigger.durationMin}}', { triggerEntityId: 'e', values: { 'e.durationMin': 42 } }), '42');
      for (const l of ['de', 'en']) for (const st of STAGES) assert.ok(cats[l][`appliances.stage.${st}`], `${l} stage ${st}`);
    } },
    { id: 'forecast.provider', de: ['Open-Meteo', 'Wunderground', '60 Minuten', 'standardmäßig aus'], en: ['Open-Meteo', 'Wunderground', '60 minutes', 'off by default'], check: () => {
      const { DEFAULTS } = require('../lib/connectors/forecast/ForecastConnector');
      const { validForecast } = require('../lib/connectors/forecast/routes');
      const wuf = require('../lib/connectors/forecast/wunderground');
      assert.strictEqual(DEFAULTS.enabled, false); assert.strictEqual(DEFAULTS.provider, 'open-meteo');
      assert.throws(() => validForecast({ provider: 'nope' }, DEFAULTS), /provider/);
      assert.strictEqual(wuf.MIN_INTERVAL_MIN, 60);
      assert.throws(() => validForecast({ provider: 'wunderground', intervalMin: 59 }, DEFAULTS));
      assert.strictEqual(validForecast({ provider: 'wunderground', intervalMin: 60 }, DEFAULTS).provider, 'wunderground');
      assert.strictEqual(Math.round(1440 / wuf.MIN_INTERVAL_MIN), 24); // "about 24 calls per day"
    } },
    { id: 'forecast.pv', de: ['Modulfelder', 'Schattenfenster', 'nichts zusätzlich ins Netz'], en: ['module field', 'shade window', 'nothing extra is sent out'], check: () => {
      const { DEFAULTS } = require('../lib/connectors/forecast/ForecastConnector');
      const { validForecast } = require('../lib/connectors/forecast/routes');
      assert.deepStrictEqual(DEFAULTS.pv.arrays, []);
      assert.throws(() => validForecast({ pv: { arrays: [{ name: 'Süd', kWp: 5, tiltDeg: 91, azimuthDeg: 180 }] } }, DEFAULTS), /tiltDeg/);
    } },
    { id: 'mailreports.send', de: ['standardmäßig aus', 'hinterlegte Adresse', '07:00'], en: ['off by default', 'stored address', '07:00'], check: () => LATER.push(async () => {
      // off by default at 07:00; a test goes only to the stored address (a body with "to" is refused, nothing is sent)
      const { DEFAULTS: MR, MailReports } = require('../lib/history/mailReports');
      const { createMailReportsRoutes } = require('../lib/web/mailReportsRoutes');
      const { Notify } = require('../lib/core/notify');
      assert.strictEqual(MR.enabled, false); assert.strictEqual(MR.at, '07:00');
      const d = openDb(':memory:');
      const sends = [];
      const n = new Notify({ db: d, sendMailImpl: async (cfg, mail) => { sends.push(mail); } });
      n.setSettings({ smtp: { provider: 'custom', host: 'mail.example.test', port: 587, secure: false, user: '', pass: 'fake-pass', from: '' } });
      const mr = new MailReports({ db: d, notify: n, energy: { settings: () => ({}) }, recorder: { state: 'ok', get: () => true, aggregate: () => null }, registry: { get: () => null }, climate: { zonesView: () => [], settings: () => ({ enabled: false }) }, calendar: { timeZone: () => 'UTC' } });
      mr.save({ to: 'me@example.test' });
      const route = createMailReportsRoutes({ mailReports: mr });
      const post = async (b) => { let status = 0; await route({ method: 'POST' }, null, { url: '/api/v1/mail-reports/test', rawBody: JSON.stringify(b), json: (o, st = 200) => { status = st; } }); return status; };
      assert.strictEqual(await post({ kind: 'daily', to: 'evil@example.test' }), 400);
      assert.strictEqual(sends.length, 0);
      assert.strictEqual(await post({ kind: 'daily' }), 200);
      assert.strictEqual(sends.length, 1); assert.strictEqual(sends[0].to, 'me@example.test');
    }) },
    { id: 'integrations.guide', de: ['nur eine Anleitung', 'Schlösser'], en: ['only a guide', 'locks'], check: () => {
      // the promise is true: the page answers GET only, so there is no runtime and no upload behind it
      const { createCorePages } = require('../lib/web/corePages');
      const h = createCorePages({});
      for (const m of ['POST', 'PUT', 'DELETE']) LATER.push(async () => assert.strictEqual(await h({ method: m }, { writeHead() { throw new Error('wrote'); }, end() {} }, { url: '/integration-guide' }), false, m));
    } },
    { id: 'page.automation.ideas', de: ['ausgeschaltet', 'Schlösser'], en: ['switched off', 'locks'], check: () => {
      // the promise is true: every idea is built disabled and never touches a lock, and the module has no code path that enables a rule
      const { buildIdea, IDEAS } = require('../lib/web/ideasRoutes');
      const reg3 = new Registry({ db: openDb(':memory:'), bus: new EventEmitter() });
      reg3.sync('hm', [
        { deviceId: 'D', channelIndex: 1, field: 'lock', capability: 'lock', name: 'Door', room: 'Hall', value: 'LOCKED' },
        { deviceId: 'B', channelIndex: 1, field: 'lowBat', capability: 'battery', name: 'Sensor', room: 'Hall', value: false },
      ]);
      const [door, bat] = [reg3.list().find((e) => e.capability === 'lock'), reg3.list().find((e) => e.capability === 'battery')];
      for (const key of Object.keys(IDEAS)) {
        const rule = buildIdea(key, { list: [door, bat], main: door, setpoint: door });
        assert.strictEqual(rule.enabled, false, key);
        assert.ok(!require('../lib/panels/model').touchesLock(rule), key);
      }
      const code = src('lib/web/ideasRoutes.js');
      assert.ok(!/enabled: true|setEnabled/.test(code), 'ideasRoutes never enables a rule');
    } },
    { id: 'panels.starter', de: ['Entwürfe', 'keine Schlösser'], en: ['drafts', 'no locks'], check: () => {
      // the promise is true: a lock never becomes a tile, every tile is household-only, every draft passes the strict publish check
      const { starterPanels } = require('../lib/panels/starter');
      const { validatePanel } = require('../lib/panels/store');
      const { Variables } = require('../lib/core/variables');
      const { RuleStore } = require('../lib/rules/store');
      const db2 = openDb(':memory:'); const bus2 = new EventEmitter();
      const reg2 = new Registry({ db: db2, bus: bus2 });
      reg2.sync('hm', [
        { deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', room: 'Hall', value: false },
        { deviceId: 'D', channelIndex: 1, field: 'lock', capability: 'lock', name: 'Door', room: 'Hall', value: 'LOCKED' },
      ]);
      const ps = starterPanels(reg2, { existingNames: [] });
      assert.strictEqual(ps.length, 1);
      const deps2 = { registry: reg2, ruleStore: new RuleStore({ db: db2, bus: bus2 }), variables: new Variables({ db: db2, bus: bus2 }) };
      for (const p of ps) {
        assert.ok([...p.tiles, ...p.values].every((t) => t.visibleTo === 'household' && reg2.get(t.link.entityId).capability !== 'lock'));
        assert.strictEqual(validatePanel(p, deps2, { strict: true }).ok, true);
      }
    } },
  ];
  for (const row of PINNED) {
    assert.ok(INDEX[row.id], `pinned ${row.id} is not in the help index`);
    for (const l of ['de', 'en']) {
      const text = `${cats[l][`help.${row.id}.short`]}\n${cats[l][`help.${row.id}.long`]}`.toLowerCase();
      for (const ph of row[l]) assert.ok(text.includes(ph.toLowerCase()), `${l} help.${row.id}: missing "${ph}"`);
    }
    row.check();
  }
  // topics the brief asked for all exist (only the pinned ones need a code check; these are explained without a hard number)
  for (const id of ['password.admin', 'devices.overview']) assert.ok(INDEX[id], id);
  // the old Rules FAQ said "strictly left to right"; the engine does AND before OR. Only rules.conditions may mention it, and only to deny it.
  for (const [l, re, no] of [['de', /von links nach rechts/i, /nicht stur von links nach rechts/i], ['en', /left to right/i, /not read strictly from left to right/i]]) {
    for (const [k, v] of Object.entries(cats[l])) if (/^help\./.test(k) && re.test(v)) assert.ok(k === 'help.rules.conditions.long' && no.test(v), `${k}: left-to-right claim`);
  }
  // planned features must not be described as existing
  // (the alerts centre and low-battery alerts are built now: their regexes left the list, the pinned rows alerts.centre / alerts.battery guard them)
  // still not built (roadmap phases): add the phrase here when help starts to describe one, remove it when the feature ships
  const SKIP = [
    /Integration(en)? hochladen|upload an integration|integrations? upload/i, // Phase 5
  ];
  for (const l of ['de', 'en']) for (const [k, v] of Object.entries(cats[l])) if (/^(help|glossary)\./.test(k)) for (const re of SKIP) assert.ok(!re.test(v), `${l} ${k} describes a planned feature (${re})`);
  // alerts live on Home (section #alerts), not on a page of their own: /alerts stays out of the nav
  for (const bad of ['/alerts']) assert.ok(!navHrefs.has(bad), `nav has ${bad}: alerts live on Home; add help for it if that changes`);
  // pages of later phases are not in the nav yet, so help cannot point at them
  for (const bad of ['/weather', '/calibration']) assert.ok(!navHrefs.has(bad), `nav has ${bad}: it is not built yet; add its help and drop it from this list`);
  assert.ok(navHrefs.has('/groups') && INDEX['page.devices.groups']);
  // every glossary term of the brief exists in both languages
  for (const g of ['entity', 'lease', 'dryrun', 'facade', 'connector', 'token', 'cooldown', 'trigger', 'condition', 'scene', 'household', 'cleanbackup', 'smb', 'vpn', 'group', 'variable', 'schedule', 'alert', 'log']) for (const l of ['de', 'en']) assert.ok(cats[l][`glossary.${g}.term`] && cats[l][`glossary.${g}.def`], `${l} glossary.${g}`);
  // page entries: short is 1 to 2 sentences, long has 3 to 6 lines
  for (const id of Object.keys(INDEX).filter((k) => k.startsWith('page.') && k !== 'page.unknown')) for (const l of ['de', 'en']) {
    const n = cats[l][`help.${id}.long`].split('\n').length;
    assert.ok(n >= 3 && n <= 6, `${l} help.${id}.long has ${n} lines`);
  }
}

// --- pure context ---
const ctx0 = helpContext({ version: '1.2.3', timeZone: 'Europe/Berlin', backupRetentionDays: 14, backup: { lastBackup: { ok: true, at: 1700000000000 }, smb: { host: 'nas', share: 'bk', remoteDir: 'ac', hasPassword: true, password: 'LEAK-SMB' } } }, { userPort: 8821, userHttps: false, host: '192.168.1.5:8820', passwordOn: true });
assert.strictEqual(ctx0.userAppUrl, 'http://192.168.1.5:8821/');
assert.strictEqual(ctx0.smbTarget, '//nas/bk/ac');
assert.strictEqual(ctx0.backupAt, 1700000000000);
assert.ok(!JSON.stringify(ctx0).includes('LEAK-SMB'));
assert.strictEqual(helpContext({}, {}).smbTarget, '');
assert.strictEqual(helpContext({}, {}).userAppUrl, '');

(async () => {
  for (const f of LATER) await f();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-help-'));
  const db = openDb(path.join(dir, 'advanced-controller.db'));
  i18n.init(db);
  const bus = new EventEmitter();
  const registry = new Registry({ db, bus });
  registry.sync('hm', [{ deviceId: 'A', channelIndex: 1, field: 'on', capability: 'switch', name: 'Lamp', room: 'Bad', value: false }]);
  const arbiter = new Arbiter({ db, bus, registry, send: async () => ({ path: '/x' }) });
  const auth = createAuth({ db });
  const recorder = { state: 'off', file: path.join(dir, 'timeseries.db'), store: null, flush() {}, status: () => ({ state: 'off', bytes: 0, walBytes: 0, series: 0, lastError: null }) };
  const backups = new Backups({ db, dataDir: dir, configFile: path.join(dir, 'advanced-controller.db'), recorder, auth, calendar: { timeZone: () => 'Europe/Berlin' } });
  const sys = createSystemRoutes({ backups, auth });
  // fake, obviously invalid secrets
  const S = { smb: 'FAKE-SMB-PW-7781', smtp: 'FAKE-SMTP-PW-7782', ai: 'FAKE-AI-KEY-7783', pin: '73910482', push: 'FAKE-PUSH-KEY-7784', lock: 'FAKE-LOCK-PIN-7785' };
  setSetting(db, 'backup.smb', { enabled: false, host: 'nas.invalid', share: 'bk', username: 'u', password: S.smb, domain: '', remoteDir: 'ac' });
  setSetting(db, 'notify', { smtp: { host: 'mail.invalid', pass: S.smtp }, push: { serverUrl: 'https://ntfy.invalid' } });
  setSetting(db, 'ai', { enabled: false, url: 'https://ai.invalid', model: 'm', apiKey: S.ai });
  setSetting(db, 'hm.lockPins', { D9: S.lock });
  db.prepare('INSERT INTO push_users (id,name,key) VALUES (?,?,?)').run('n1', 'Phone', S.push);
  new Users({ db, bus }).save({ name: 'Anna', role: 'user', pin: S.pin });
  const getStatus = () => ({ version: '9.9.9', timeZone: 'Europe/Berlin', hm: { connected: false }, entities: 1, users: 1, backup: backups.summary(), backupSchedule: backups.settings().enabled, backupRetentionDays: backups.settings().retentionDays, climateLive: false });
  const server = createAdminServer({ registry, bus, getStatus, arbiter, auth, captureFile: null, userPort: 8821, rawRoutes: [sys.uploadRoute], routes: [sys.routes] });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const req = (method, p, headers = {}, body) => new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: server.address().port, method, path: p, headers }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: d }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const J = { 'Content-Type': 'application/json' };

  for (const lang of ['de', 'en']) {
    i18n.setHousehold(lang);
    // migrated pages: every data-help resolves, every card has one
    const pages = {};
    for (const p of ['/', '/devices', '/system', '/setup', '/password', '/help']) {
      const r = await req('GET', p);
      assert.strictEqual(r.status, 200, p);
      pages[p] = r.body;
      for (const m of r.body.matchAll(/data-help="([^"]*)"/g)) assert.ok(INDEX[m[1]], `${p}: data-help ${m[1]} not in index`);
    }
    for (const p of ['/', '/devices', '/system', '/setup', '/password']) {
      const cards = pages[p].split('<section class="card"').slice(1);
      assert.ok(cards.length > 0, `${p} has cards`);
      for (const c of cards) assert.ok(c.split('</section>')[0].includes('data-help="'), `${p}: card without help button: ${c.slice(0, 80)}`);
    }
    for (const [id, e] of Object.entries(INDEX)) if (e.anchor && pages[e.page]) assert.ok(pages[e.page].includes(`id="${e.anchor}"`), `${id}: anchor ${e.anchor}`);
    assert.ok(pages['/system'].includes('id="ac-smb"'));
    // /help
    const h = pages['/help'];
    assert.ok(h.includes('type="search"') && h.includes('id="ac-glossary"') && h.includes('/static/help-page.mjs'), 'help page');
    assert.ok(h.includes(`<dt>${i18n.t(lang, 'glossary.entity.term')}`) || h.includes(`<dt>${i18n.t(lang, 'glossary.lease.term')}</dt>`), 'glossary term');
    assert.ok(h.includes('href="/help"'), 'help link in rail');
    assert.ok(!/<script(?![^>]*\ssrc=)/.test(h), 'no inline script');
  }
  i18n.setHousehold('de');

  // static modules are served
  for (const u of ['/static/help.mjs', '/static/help-page.mjs', '/app/help-index.mjs']) assert.strictEqual((await req('GET', u)).status, 200, u);
  for (const f of ['help.mjs', 'help-page.mjs']) assert.ok(!fs.readFileSync(path.join(__dirname, '../lib/web/admin-static', f), 'utf8').includes('innerHTML'), `${f}: innerHTML`);

  // context: 200, values, no secrets
  const c = await req('GET', '/api/v1/admin/help-context', { Host: '127.0.0.1:8820' });
  assert.strictEqual(c.status, 200);
  const cj = JSON.parse(c.body);
  assert.strictEqual(cj.userAppUrl, 'http://127.0.0.1:8821/');
  assert.strictEqual(cj.smbTarget, '//nas.invalid/bk/ac');
  assert.strictEqual(cj.hasSmb, true);
  assert.strictEqual(cj.passwordOn, false);
  assert.strictEqual(cj.version, '9.9.9');
  assert.strictEqual(cj.timeZone, 'Europe/Berlin');
  assert.strictEqual(cj.retentionDays, 14);
  for (const [where, text] of [['help-context', c.body], ['/help', (await req('GET', '/help')).body], ['/system', (await req('GET', '/system')).body]]) {
    for (const [k, v] of Object.entries(S)) assert.ok(!text.includes(v), `${where} leaks ${k}`);
  }

  // password on: context needs a session, /help shows the login page
  await req('POST', '/api/v1/auth/password', J, JSON.stringify({ password: 'longenough', password2: 'longenough' }));
  await req('POST', '/api/v1/auth/confirm', J, '{}');
  assert.strictEqual((await req('GET', '/api/v1/admin/help-context')).status, 401);
  const hp = await req('GET', '/help');
  assert.ok(hp.body.includes('type="password"') && !hp.body.includes('ac-glossary'), 'login page instead of /help');

  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  // a click on a field inside a card (section[data-help]) must not open the help popover and steal focus
{
  const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib/web/admin-static/help.mjs'), 'utf8');
  assert.ok(/closest\('button\[data-help\]/.test(src) && !/closest\('\[data-help\]'\)/.test(src), 'help click handler is limited to buttons, links and summaries');
}
console.log('help-test: ok');
})().catch((e) => { console.error(e); process.exit(1); });

// regression: the drawer once showed "[object HTMLHeadingElement],..." (an array of nodes passed as ONE argument)
(() => {
  const dir = path.join(__dirname, '../lib/web/admin-static');
  for (const f of ['help.mjs', 'help-page.mjs', 'ui.mjs']) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.ok(!/\.textContent\s*=\s*(\[|nodes\b|body\b)/.test(src), `${f}: textContent set to an array`);
    assert.ok(!/replaceChildren\((?:[^()]*,\s*)?(body|nodes|kids|children)\s*[,)]/.test(src), `${f}: array passed to replaceChildren without spread`);
    assert.ok(!/\.(append|replaceChildren)\(\s*\[/.test(src), `${f}: array literal passed to append/replaceChildren`);
  }
  // el() flattens array children (fake document, el source extracted because ui.mjs imports a browser-absolute path)
  const src = fs.readFileSync(path.join(dir, 'ui.mjs'), 'utf8');
  const fn = /export function el\([^]*?\n}\n/.exec(src)[0].replace('export ', '');
  const node = (tag) => ({ tag, attrs: {}, kids: [], setAttribute(k, v) { this.attrs[k] = v; }, append(...c) { this.kids.push(...c); } });
  const doc = { createElement: node, createTextNode: (t) => ({ text: String(t) }) };
  const el = new Function('document', `${fn}; return el;`)(doc);
  const a = el('p', {}, 'x'); const b = el('p', {}, 'y');
  const root = el('div', {}, [a, [b, null], false], 'z');
  assert.deepStrictEqual(root.kids.map((k) => k.tag || k.text), ['p', 'p', 'z']);
})();
