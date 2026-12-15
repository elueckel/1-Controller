'use strict';

// Pure: turns the status object into "what needs you" items, the status-bar chips and the setup checklist.
// Every field may be missing (tests pass getStatus: () => ({})).
const i18n = require('../core/i18n');
const { localDayStart } = require('../history/downsample');

const HOUR = 3600000;

const ago = (ms, now = Date.now(), lang = i18n.household()) => i18n.fmtAgo(lang, ms, now);

function attention({ status = {}, passwordOn = false, unavailable = 0, failedCommands = 0, ruleErrors = 0, alerts = 0, now = Date.now(), lang = i18n.household() } = {}) {
  const T = (k, p) => i18n.t(lang, k, p);
  const N = (k, n) => i18n.tn(lang, k, n);
  const items = [];
  const add = (level, text, href, step) => items.push(step ? { level, text, href, step } : { level, text, href });
  const s = status;
  const zones = (s.climate && s.climate.zones) || 0;
  if (s.db && s.db !== 'ok') add('err', T('health.db'), '/system');
  if (!passwordOn) add('warn', T('health.noPassword'), '/setup#password', 'password');
  if (s.hm) {
    if (s.hm.waitingForToken) add('warn', T('health.hmToken'), '/hcu', 'hcu');
    else if (s.hm.connected === false) add('err', T('health.hmDown'), '/hcu', 'hcu');
  }
  if (s.shelly && s.shelly.failing > 0) add('warn', N('health.shelly', s.shelly.failing), '/shelly');
  if (s.hue && s.hue.enabled && s.hue.error) add('warn', T('health.hue'), '/hue');
  if (s.sigenergy && s.sigenergy.configured && !s.sigenergy.connected) add('warn', T('health.sigenergy'), '/sigenergy');
  if (s.presence && s.presence.down) add('warn', T('health.presence'), '/presence');
  if (s.ecowitt && s.ecowitt.hasStation && !s.ecowitt.connected) add('warn', T('health.ecowitt'), '/ecowitt');
  if (s.forecast && s.forecast.enabled && (s.forecast.stale || s.forecast.lastError)) add('warn', T('health.forecast'), '/forecast');
  if (s.history === 'failed') add('warn', T('health.history'), '/recording');
  if (unavailable > 0) add('warn', N('health.unavailable', unavailable), '/devices?unavailable=1');
  if (failedCommands > 0) add('warn', N('health.failedCmds', failedCommands), '/devices#log-card');
  if (ruleErrors > 0) add('warn', N('health.ruleErrors', ruleErrors), '/rules');
  if (s.climateLive === false && zones > 0) add('info', T('health.testMode'), '/climate');
  const b = s.backup;
  if (b) {
    const last = b.lastBackup;
    if (!last) add('warn', T('health.noBackup'), '/system', 'backup');
    else if (last.ok === false) add('err', T('health.backupFailed'), '/system');
    else if (s.backupSchedule === false) add('info', T('health.backupOff'), '/system', 'backup');
    else if (now - last.at > 36 * HOUR) add('warn', T('health.backupOld'), '/system');
    if (b.smb && b.smb.enabled && b.smb.last && b.smb.last.ok === false) add('warn', T('health.smbFailed'), '/system#ac-smb');
    if (b.staged) add('info', T('health.restoreStaged'), '/system');
    if (b.needsReentry > 0) add('warn', T('health.reentry'), '/system');
  }

  const problems = items.filter((i) => i.level !== 'info').length;
  const last = b && b.lastBackup;
  // chips only when something is worth a look: Climate when it is live or has zones in test mode
  const bar = [{ key: 'hcu', text: !s.hm ? T('chip.hcuUnknown') : s.hm.connected ? T('chip.hcuOn') : T('chip.hcuOff'), level: !s.hm ? 'info' : s.hm.connected ? 'ok' : 'err', href: '/hcu' }];
  if (s.climateLive === true) bar.push({ key: 'climate', text: T('chip.climateLive'), level: 'ok', href: '/climate' });
  else if (s.climateLive === false && zones > 0) bar.push({ key: 'climate', text: T('chip.climateTest'), level: 'info', href: '/climate' });
  if (alerts > 0) bar.push({ key: 'alerts', text: N('chip.alerts', alerts), level: 'warn', href: '/#alerts' });
  bar.push(
    { key: 'backup', text: last ? (last.ok === false ? T('chip.backupFailed') : T('chip.backupAgo', { ago: ago(last.at, now, lang) })) : T('chip.noBackup'), level: !last ? 'warn' : last.ok === false ? 'err' : now - last.at > 36 * HOUR && s.backupSchedule !== false ? 'warn' : 'ok', href: '/system' },
    { key: 'problems', text: problems ? N('chip.problems', problems) : T('chip.allClear'), level: problems ? (items.some((i) => i.level === 'err') ? 'err' : 'warn') : 'ok', href: '/#attention' },
  );
  return { items, bar };
}

const BASIC_IDS = ['password', 'hcu', 'import', 'user', 'backup'];
const EXTRA_IDS = ['household', 'weather', 'notify', 'ideas'];
const STEP_IDS = [...BASIC_IDS, ...EXTRA_IDS];

// done is always the real state; skipped only says "not now" (from the settings row `setup`), so a step can never look finished by skipping it.
function setupSteps({ status = {}, passwordOn = false, skipped = [], lang = i18n.household() } = {}) {
  const T = (k, p) => i18n.t(lang, k, p);
  const hcu = Boolean(status.hm && status.hm.connected);
  const smb = Boolean(status.backup && status.backup.smb && status.backup.smb.enabled);
  const weather = Boolean((status.ecowitt && status.ecowitt.hasStation) || (status.forecast && status.forecast.enabled) || (status.wunderground && status.wunderground.connected));
  const ideas = Number(status.ideas) || 0;
  const ownRules = Number(status.ownRules) || 0; // an owner who built rules himself never has a starter-* rule
  const defs = [
    ['password', passwordOn, false, T(passwordOn ? 'setup.detail.password.on' : 'setup.detail.password.off')],
    ['hcu', hcu, false, T(hcu ? 'setup.detail.hcu.connected' : status.hm && status.hm.waitingForToken ? 'setup.detail.hcu.waiting' : 'setup.detail.hcu.offline')],
    ['import', hcu && status.entities > 0, false, T('setup.detail.import', { n: status.entities || 0 })],
    ['user', status.users > 0, false, T('setup.detail.user', { n: status.users || 0 })],
    ['backup', status.backupSchedule === true, false, T(status.backupSchedule === true ? 'setup.detail.backup.on' : 'setup.detail.backup.off', { at: status.backupAt || '', smb: T(smb ? 'setup.detail.smbOn' : 'setup.detail.smbOff') })],
    ['household', Boolean(status.householdSet), true, T(status.householdSet ? 'setup.detail.household.set' : 'setup.detail.household.unset')],
    ['weather', weather, true, T(weather ? 'setup.detail.weather.on' : 'setup.detail.weather.off')],
    ['notify', Boolean(status.notifyReady), true, T(status.notifyReady ? 'setup.detail.notify.on' : 'setup.detail.notify.off')],
    ['ideas', ideas > 0 || ownRules > 0, true, !ideas && ownRules ? T('setup.detail.ideas.own', { n: ownRules }) : T('setup.detail.ideas', { n: ideas })],
  ];
  return defs.map(([id, done, optional, detail]) => ({ id, label: T(`health.step.${id}`), done, optional, skipped: !done && skipped.includes(id), extra: EXTRA_IDS.includes(id), detail }));
}

// the step the wizard points at: first required one that is neither done nor skipped
const currentStep = (steps) => (steps.find((s) => !s.done && !s.skipped && !s.optional) || {}).id;

// the first 3 steps still to do (not done, not skipped), required ones first
const nextSteps = (steps, covered = new Set()) => [...steps.filter((s) => !s.done && !s.skipped && !s.optional && !covered.has(s.id)), ...steps.filter((s) => !s.done && !s.skipped && s.optional && !covered.has(s.id))].slice(0, 3);

// Home "Heute": at most 4 plain sentences, COUNTS ONLY (no device names). commands = arbiter.history rows, appliances = {running, done},
// energy = the energy module (configured()/payload()) or null.
function todayLines({ commands = [], alerts = 0, appliances = {}, energy = null, now = Date.now(), tz = 'UTC', lang = i18n.household() } = {}) {
  const N = (k, n, p) => i18n.tn(lang, k, n, p);
  const lines = [];
  const start = localDayStart(Math.floor(now / 1000), tz) * 1000;
  const mine = commands.filter((c) => c.createdAt >= start);
  const auto = mine.filter((c) => ['rule', 'scene', 'climate'].includes(c.source)).length;
  const failed = mine.filter((c) => c.status === 'failed').length;
  if (mine.length) lines.push(N('today.commands', mine.length, { auto }) + (failed ? N('today.failed', failed) : ''));
  lines.push(alerts > 0 ? N('today.alerts', alerts) : i18n.t(lang, 'today.noAlerts'));
  try {
    const e = energy && energy.configured() && energy.payload();
    const d = e && e.today;
    if (d && d.producedKWh != null && d.usedKWh != null) lines.push(i18n.t(lang, 'today.energy', { p: i18n.fmtNumber(lang, d.producedKWh, 1), u: i18n.fmtNumber(lang, d.usedKWh, 1) }));
  } catch { /* energy is optional; a failure just drops the sentence */ }
  // ponytail: one appliance sentence (running wins over finished), both would crowd out the energy line
  if (appliances.running > 0) lines.push(N('today.applianceRunning', appliances.running));
  else if (appliances.done > 0) lines.push(N('today.applianceDone', appliances.done));
  return lines.slice(0, 4);
}

// Values the help texts fill into their {placeholders}. NON-SECRET only: an explicit pick from status, never a spread (the SMB password lives next to the host).
function helpContext(status = {}, { userPort = 0, userHttps = false, host = '', passwordOn = false } = {}) {
  const s = status;
  const b = s.backup || {};
  const sm = b.smb || {};
  const h = String(host || 'localhost').replace(/:\d+$/, '');
  const target = sm.host && sm.share ? `//${sm.host}/${sm.share}${sm.remoteDir ? `/${String(sm.remoteDir).replace(/^\/+/, '')}` : ''}` : '';
  return {
    userAppUrl: userPort > 0 ? `${userHttps ? 'https' : 'http'}://${h}:${userPort}/` : '',
    userPort, userHttps: Boolean(userHttps),
    timeZone: s.timeZone || '',
    backupAt: (b.lastBackup && b.lastBackup.ok !== false && b.lastBackup.at) || null,
    retentionDays: s.backupRetentionDays || null,
    smbTarget: target,
    passwordOn: Boolean(passwordOn),
    climateLive: s.climateLive === true,
    version: s.version || '',
    hasBackup: Boolean(b.lastBackup && b.lastBackup.ok !== false),
    hasSmb: Boolean(target),
    hasHcu: Boolean(s.hm && s.hm.connected),
    hasUsers: s.users > 0,
  };
}

module.exports = { attention, setupSteps, currentStep, nextSteps, todayLines, STEP_IDS, ago, helpContext };
