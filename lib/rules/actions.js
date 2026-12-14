'use strict';

const { scheduleFollowUp } = require('./jobs');
const { describeAction } = require('./simulator');
const { isWallboxCharge } = require('../connectors/sigenergy/SigenergyConnector');

// sends: reaches outside the controller (message/push/email) and is not repeated on the restart pass.
// Must stay equal to ACTION_TYPES in schema.js (checked in rules-runtime-test).
const ACTIONS = {
  switch: { sends: false }, dim: { sends: false }, shutter: { sends: false }, slats: { sends: false },
  variable: { sends: false }, wait: { sends: false },
  message: { sends: true }, push: { sends: true }, email: { sends: true },
  heating: { sends: false }, lock: { sends: false }, color: { sends: false }, colorTemperature: { sends: false },
  hueScene: { sends: false }, // a recall is muted on the restart pass inside runAction (it moves lamps)
};

// {{Gerät·Feld}} is not worth a template engine; the one placeholder that
// earns its keep is the value a condition just read. {{trigger.value}} and
// {{trigger.<attr>}} read the entity that fired the rule (ctx.triggerEntityId);
// without one (manual run, webhook, job) or without that attr they become '?'
// so a half-filled message never leaks the raw placeholder. Other unknown keys stay literal.
function fillPlaceholders(text, ctx) {
  return String(text || '').replace(/\{\{([^}]+)\}\}/g, (whole, raw) => {
    const key = raw.trim();
    if (key.startsWith('trigger.')) {
      const attr = key.slice(8);
      const v = ctx.triggerEntityId ? ctx.values[attr === 'value' ? ctx.triggerEntityId : `${ctx.triggerEntityId}.${attr}`] : undefined;
      return v === undefined || v === null ? '?' : String(v);
    }
    const value = ctx.values[key];
    return value === undefined ? whole : String(value);
  });
}

const pct = (v) => Number(v) / 100;
const given = (v) => v !== undefined && v !== null && v !== '';
// ponytail: R sends 0 when `on` is missing; here a missing `on` falls back to dimLevel > 0
const isOn = (s) => Boolean(s) && (s.attrs && s.attrs.on !== undefined ? s.attrs.on === true : Number(s.value) > 0);

// Returns the text for the rule log. Device actions go through the arbiter, never straight to the HCU.
async function runAction(action, rule, ctx, { arbiter, registry, groups, variables, notify, connector, store, now = Date.now, wakeAt, sceneLamps = () => null }) {
  const type = action.type;
  if (!ACTIONS[type]) throw new Error(`Unbekannter Aktionstyp "${type}"`);

  const isColour = type === 'color' || type === 'colorTemperature';
  if (['switch', 'dim', 'shutter', 'slats', 'heating', 'lock', 'color', 'colorTemperature', 'hueScene'].includes(type)) {
    const group = groups.get(action.entityId);
    // lock groups are refused everywhere (validator, importer, API); a row from before or from a tampered DB must not unlock every door
    if (group && group.kind === 'lock') throw new Error('Schlossgruppen werden nicht ausgeführt');
    let targets = group ? group.members : (action.entityId ? [action.entityId] : []);
    let perLamp = null; // entityId -> command fields of one lamp (hueScene perLamp: values read from the cache, no recall)
    if (type === 'hueScene' && action.perLamp === true && !ctx.restartPass) {
      const se = registry.get(action.entityId);
      const plan = se && se.capability === 'scene' ? sceneLamps(se) : null;
      if (!plan || !plan.length) throw new Error('Hue-Szene unbekannt oder ohne Lampen ihres Raums/ihrer Zone');
      perLamp = new Map(plan.map(({ entityId, ...rest }) => [entityId, rest]));
      targets = [...perLamp.keys()];
    }
    if (!targets.length) throw new Error('Gruppe ist leer oder nicht mehr vorhanden');
    const lines = [];
    let reached = false;
    for (const id of targets) {
      const state = registry.getState(id);
      const cmd = { entityId: id, source: ctx.cmdSource || 'rule', actor: ctx.cmdActor || rule.id, respectOverride: rule.respectOverride ?? true };
      const e = registry.get(id);
      const name = e ? e.alias || e.name : id;
      if ((ctx.restartPass && (type === 'hueScene' || (type === 'lock' && action.targetLockState !== 'LOCKED')
        || (isColour && !given(action.dimLevel) && !isOn(state))
        || (type === 'switch' && action.on !== false && isWallboxCharge(e)))) || (type === 'heating' && ctx.noEdge)) { // a wallbox Start never comes from a restart or a pass without a new crossing (a Stop may)
        lines.push(`${name}: skipped: ${ctx.restartPass === true ? 'restart pass' : (ctx.restartPass || ctx.noEdge)}`);
        continue;
      }
      if (ctx.untrustedKey && type === 'lock' && action.targetLockState !== 'LOCKED') { // second line: runtime.js already skips the whole rule
        lines.push(`${name}: übersprungen: Taster per Webhook entsperrt nie`);
        continue;
      }
      // fade time for lamps and scene recalls; the arbiter validates it and stretches its echo window
      if (given(action.transitionS)) cmd.transitionMs = Math.round(Number(action.transitionS) * 1000);
      if (type === 'hueScene') { if (perLamp) Object.assign(cmd, perLamp.get(id)); else cmd.value = 'active'; } // the arbiter skips it while a member lamp is under a manual hold
      else if (type === 'heating') cmd.value = Number(action.setPoint);
      else if (type === 'lock') cmd.value = action.targetLockState;
      else if (isColour) {
        // the arbiter must expect the dimLevel that really goes out, so the echo is explained
        cmd.value = given(action.dimLevel) ? pct(action.dimLevel) : (isOn(state) ? state.value : 0);
        if (type === 'color') { cmd.hue = Number(action.hue); cmd.saturationLevel = Number(action.saturationLevel); }
        else cmd.colorTemperature = Math.round(Number(action.value)); // the arbiter wants whole kelvin
      } else if (type === 'switch') {
        // dimmer/colour lamps take 1 (full brightness, the connector's own handling) / 0; toggle reads >0 as on
        const dimmable = e && e.capability !== 'switch';
        const cur = state && state.value !== undefined ? state.value : ctx.values[id]; // live: ctx is older than a wait before this step
        const on = action.on === 'toggle' ? !(dimmable ? Number(cur) > 0 : cur) : Boolean(action.on);
        cmd.value = dimmable ? (on ? 1 : 0) : on;
      }
      else if (type === 'dim') cmd.value = pct(action.level);
      else if (type === 'shutter') {
        cmd.value = pct(action.level);
        if (given(action.slatsLevel) && state && state.attrs && state.attrs.tilt !== undefined) cmd.tilt = pct(action.slatsLevel);
      } else {
        cmd.value = given(action.shutterLevel) ? pct(action.shutterLevel) : undefined;
        cmd.tilt = pct(action.level);
      }
      let r;
      try { r = await arbiter.command(cmd); } catch (err) { r = { status: 'failed', reason: err.message }; }
      if (r.status !== 'skipped' && r.status !== 'failed') reached = true;
      lines.push(`${name}: ${r.status}${r.reason ? ` (${r.reason})` : ''}`);
    }
    // an off that never went out must not be followed by a scheduled off either
    if (reached && (type === 'switch' ? action.on !== false : type === 'dim' && Number(action.level) > 0) && (action.onForMin || action.onForS || action.recheck)) {
      const due = scheduleFollowUp(store, rule, action, now());
      if (wakeAt && due) wakeAt(due);
    }
    if (!['switch', 'dim', 'shutter', 'slats'].includes(type)) return `${describeAction(action)} [${lines.join('; ')}]`;
    const what = type === 'switch' ? (action.on === 'toggle' ? 'umgeschaltet' : action.on ? 'ein' : 'aus')
      : type === 'slats' ? `Lamellen ${action.level}%` : `${action.level}%`;
    return `${action.label || type} → ${what} [${lines.join('; ')}]`;
  }

  if (type === 'variable') {
    const variable = variables.get(action.varId);
    if (!variable) throw new Error('Variable gibt es nicht mehr');
    const value = fillPlaceholders(String(action.value), ctx);
    variables.setValue(action.varId, value);
    return `Variable ${variable.name} = ${value}`;
  }

  if (type === 'wait') return `Gewartet: ${action.delayS || 0}s`;

  if (type === 'message') {
    const text = fillPlaceholders(action.text, ctx);
    if (action.userMessage && connector) {
      connector.sendUserMessage({
        userMessageId: `rule-${rule.id}`,
        title: rule.name, message: text, category: 'INFO', behaviorType: 'DISMISSIBLE',
      });
    }
    return `Meldung: ${text}`;
  }

  if (type === 'push') {
    const title = fillPlaceholders(action.title || rule.name, ctx);
    const body = fillPlaceholders(action.body || '', ctx);
    // the tag coalesces repeats of one rule on the device; a hash, so no rule id leaves the server
    const tag = require('crypto').createHash('sha256').update(String(rule.id || rule.name)).digest('hex').slice(0, 12);
    const result = await notify.push({ recipientType: action.recipientType, recipientId: action.recipientId, title, body, tag, temporary: action.temporary === true });
    return `Push „${action.label || 'Empfänger'}" → ${result.sent}/${result.total} zugestellt`;
  }

  // email
  const subject = fillPlaceholders(action.subject || '', ctx);
  const body = fillPlaceholders(action.body || '', ctx);
  await notify.email({ to: action.to, subject, body });
  return `E-Mail an ${action.to || '?'}`;
}

module.exports = { ACTIONS, runAction, fillPlaceholders };
