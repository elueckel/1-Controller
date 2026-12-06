'use strict';
// Dry run: the same evaluate() the live engine uses, with a context built from
// the form instead of from the HCU. Pure - no I/O, no timers, no commands sent.
// Kept out of index.js so it can be tested without starting the plugin.
const { zonedMs } = require('../core/time');
const { evaluate, branchesOf, DEFAULT_KEYPRESS_EVENTS, compare, normalizeTime, fmt, keyOf, conditionText } = require('./engine');

// Exactly the datapoints this rule reads, deduplicated - nothing else is worth
// asking the user to make up.
function mockFields(rule) {
  const seen = new Map();
  const add = (item) => { if (item && !seen.has(item.key)) seen.set(item.key, item); };
  const meta = (x) => ({ kind: (x.dp && x.dp.kind) || 'number', unit: (x.dp && x.dp.unit) || '',
                         options: (x.dp && x.dp.options) || null });

  // #ref: a comparison target read from another live datapoint (rather than a
  // stored literal) needs its own mock field too, alongside the condition's/
  // trigger's own (left-side) one - same key convention, so it flows through
  // the generic values[] lookup evalCondition()/evalTrigger() already use.
  const addRef = (ref) => { if (ref) add({ key: keyOf(ref),
    label: ref.label || ref.attr || ref.entityId, ...meta(ref) }); };

  (rule.triggers || []).forEach((t) => {
    if (t.type === 'event') {
      add({ key: keyOf(t),
        label: t.label || t.attr || t.entityId, isTrigger: true, op: t.op, to: t.to, ...meta(t) });
      addRef(t.ref);
    }
  });
  // A group's own conditions are just another condition list - recurse so a
  // condition nested inside a group also gets a mock field, otherwise a rule
  // containing a group becomes silently untestable in the simulator.
  const collectConditionMocks = (conditions) => {
    (conditions || []).forEach((c) => {
      if (c.kind === 'group') { collectConditionMocks(c.conditions); return; }
      if (c.kind === 'device') { add({ key: keyOf(c),
        label: c.label || c.attr || c.entityId, ...meta(c) }); addRef(c.ref); }
      // Variables are mockable too - that is how a branch that depends on a
      // stored mode can be demonstrated without changing the real value.
      if (c.kind === 'variable') { add({ key: `var:${c.varId}`, varId: c.varId, variable: true,
        label: `Variable ${c.label || c.varId}`, kind: c.varType || 'number', unit: '', options: null }); addRef(c.ref); }
    });
  };

  branchesOf(rule).forEach((branch) => {
    collectConditionMocks(branch.conditions);
  });
  return [...seen.values()];
}

// One entry per keypress trigger on the rule, for the simulator's explicit
// "which keypress happened" dropdown - no auto-firing, see dryRun() below.
function keypressOptions(rule) {
  return (rule.triggers || [])
    .map((t, i) => (t.type === 'keypress' ? { index: i, entityId: t.entityId,
      label: t.label || 'Taster', events: (t.events && t.events.length) ? t.events : DEFAULT_KEYPRESS_EVENTS } : null))
    .filter(Boolean);
}

function toMinute(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || ''));
  if (!m) return null;
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  return minutes >= 0 && minutes < 1440 ? minutes : null;
}

// Turns the simulator's free-text Datum/Uhrzeit form fields into a single
// Date for index.js's dryRun() (weekday/sun-position/localDate all derive
// from it). Uhrzeit is plain text, not <input type="time">, so it can be
// anything a user typed, e.g. "6" instead of "06:00" - naively concatenating
// that into an ISO string is not valid ISO 8601 (hour needs 2 digits) and
// used to silently produce an Invalid Date, which then fell back to the
// SERVER's real current date/weekday - simulating the wrong day with no
// visible error. Parsing the time via the same HH:MM contract toMinute()
// already uses and falling back to midnight on a bad time keeps the result
// always valid and always reflecting the entered date.
// Parsed in the home timezone (zonedMs), not the container's local time.
function resolveWhen(dateStr, timeStr, tz) {
  const minutes = toMinute(timeStr);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return new Date(NaN);
  return new Date(zonedMs({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) }, minutes === null ? 0 : minutes, tz));
}

function coerce(value, kind) {
  if (kind === 'boolean') return value === true || value === 'true';
  if (kind === 'number') {
    const s = String(value).replace(',', '.').trim();
    return s === '' ? undefined : Number(s);
  }
  return value;
}

function buildContext({ fields, time, prev, weekday, year, month, day, sunriseMin, sunsetMin, sunElevationDeg, sunAzimuthDeg, variables = {}, holidayRegion = '', holidayIncludeChristmasEveAndNewYearsEve = false, calendarEvents = {}, seasonStarts = {}, timeProfiles = {}, unreach = {}, nowMs }) {
  const nowMinute = toMinute(time);
  const resolvedNow = nowMinute === null ? 0 : nowMinute;
  const values = {};
  const prevValues = {};
  const vars = { ...variables };
  (fields || []).forEach((f) => {
    const v = coerce(f.value, f.kind);
    if (f.variable) { if (v !== undefined) vars[f.varId] = v; return; }
    if (v !== undefined) values[f.key] = v;
    // A dry run has no previous poll. An event trigger only fires on a CHANGE,
    // so the previous value is synthesised as "something else" - otherwise a
    // rule triggered by a temperature change could never be demonstrated.
    const isRelational = ['<', '<=', '>', '>='].includes(f.op) && f.to !== undefined && f.to !== '';
    prevValues[f.key] = f.kind === 'boolean' ? !v
      : typeof v === 'number' && isRelational
        // A relational trigger only fires on the CROSSING of the threshold, so
        // a synthetic "before" that stays on the same side as v (the old blind
        // v-1) almost never crosses. Put it on the other side of the threshold
        // when v already satisfies it; if it doesn't, the old behavior is fine.
        ? (compare(v, f.op, f.to) ? Number(f.to) + (f.op[0] === '<' ? 1 : -1) : v - 1)
      : typeof v === 'number' ? v - 1
      : `${v}\u0000vorher`;
  });
  return {
    nowMinute: resolvedNow,
    // Without an explicit "last checked" the minute before now is assumed, so a
    // time trigger set to exactly that minute is seen rather than silently skipped.
    prevMinute: toMinute(prev) === null ? (resolvedNow - 1 + 1440) % 1440 : toMinute(prev),
    weekday, year, month, day, sunriseMin, sunsetMin, sunElevationDeg, sunAzimuthDeg, holidayRegion, holidayIncludeChristmasEveAndNewYearsEve, calendarEvents, seasonStarts, timeProfiles,
    values, prevValues, unreach, variables: vars,
    nowMs, ignoreDwell: true, triggerState: {},
    // A dry run never fired anything for real, so a 'once' trigger always
    // shows as ready-to-fire rather than reading a possibly-stale db state.
    onceFired: new Set(),
  };
}

// The one authority for simulator inputs that did not come from the form: AI scenarios and saved test cases.
// -> [{ path, message }]. complete: date, time and a value for every field are required (a regression check must not depend on live values).
const SIM_KEYS = ['values', 'date', 'time', 'prev', 'keypress', 'webhook', 'unavailable', 'hold'];
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function checkSimInput(input, rule, { complete = false } = {}) {
  const errors = [];
  const err = (path, message) => errors.push({ path, message });
  if (!isPlain(input)) return [{ path: '', message: 'input must be an object' }];
  if (Buffer.byteLength(JSON.stringify(input)) > 4096) err('', 'input is larger than 4 KB');
  for (const k of Object.keys(input)) if (!SIM_KEYS.includes(k)) err(k, 'unknown input');
  const fields = mockFields(rule);
  if (input.values !== undefined) {
    if (!isPlain(input.values)) err('values', 'values must be an object');
    else for (const [k, v] of Object.entries(input.values)) {
      const f = fields.find((x) => x.key === k);
      if (!f) err(`values.${k}`, 'the rule does not read this value');
      else if (typeof v !== 'boolean' && !(typeof v === 'number' && Number.isFinite(v)) && !(typeof v === 'string' && v.length <= 100)) err(`values.${k}`, 'must be true/false, a number or text of at most 100 characters');
      else if (f.options && f.options.length && !f.options.map(String).includes(String(v))) err(`values.${k}`, 'must be one of the options');
    }
  }
  if (complete) for (const f of fields) if (!isPlain(input.values) || !(f.key in input.values)) err(`values.${f.key}`, 'a value is required');
  if (input.date !== undefined) {
    const m = typeof input.date === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.date);
    const d = m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    if (!m || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3] || +m[1] < 2000 || +m[1] > 2100) err('date', 'must be a real date between 2000 and 2100 as YYYY-MM-DD');
  } else if (complete) err('date', 'a date is required');
  for (const k of ['time', 'prev']) {
    if (input[k] !== undefined && toMinute(input[k]) === null) err(k, 'must be a time as HH:MM');
    else if (k === 'time' && complete && input.time === undefined) err('time', 'a time is required');
  }
  const triggers = Array.isArray(rule && rule.triggers) ? rule.triggers : [];
  if (input.keypress !== undefined) {
    const kp = input.keypress;
    const t = isPlain(kp) && Number.isInteger(kp.index) ? triggers[kp.index] : null;
    if (!t || t.type !== 'keypress') err('keypress', 'index must point at a button trigger');
    else if (!((t.events && t.events.length) ? t.events : DEFAULT_KEYPRESS_EVENTS).includes(kp.channelEventType)) err('keypress', 'channelEventType is not one of the trigger events');
  }
  if (input.webhook !== undefined && !triggers.some((t) => t && t.type === 'webhook' && t.name === input.webhook)) err('webhook', 'not a webhook trigger of this rule');
  if (input.unavailable !== undefined) {
    const ok = new Set(fields.filter((f) => !f.variable).map((f) => f.key.split('.')[0]));
    if (!Array.isArray(input.unavailable) || input.unavailable.length > 20 || !input.unavailable.every((x) => typeof x === 'string' && ok.has(x))) err('unavailable', 'must list at most 20 devices the rule reads');
  }
  if (input.hold !== undefined && typeof input.hold !== 'boolean') err('hold', 'must be true or false');
  return errors;
}

// ' , Übergang 2 s' when a fade time is set
const fade = (a) => (a.transitionS !== undefined && a.transitionS !== null && a.transitionS !== '' ? `, Übergang ${a.transitionS} s` : '');
// 'then off after N min, kept on while A or B' for a follow-up check (several sensors made on /quick): readable instead of raw JSON
function recheckText(a) {
  const rc = a.recheck;
  if (!rc || typeof rc !== 'object') return '';
  const n = Number(rc.extendMin) || 5;
  let list = [];
  try { list = rc.kind === 'group' && Array.isArray(rc.conditions) ? rc.conditions.map((c) => conditionText(c)) : [conditionText(rc)]; } catch { return `, danach alle ${n} min prüfen`; }
  return `; aus nach ${n} min, außer es gilt noch: ${list.join(' ODER ')}`;
}
function describeAction(a) {
  return describeBase(a) + (['switch', 'dim', 'color', 'colorTemperature', 'hueScene'].includes(a.type) ? fade(a) : '') + (['switch', 'dim'].includes(a.type) ? recheckText(a) : '');
}
function describeBase(a) {
  if (a.type === 'hueScene') return `${a.label || 'Hue-Szene'} aktivieren${a.perLamp === true ? ' (pro Lampe)' : ''}`;
  if (a.type === 'switch') return `${a.label || 'Schalten'} → ${a.on === true ? 'ein' : a.on === false ? 'aus' : 'umschalten'}`;
  if (a.type === 'heating') return `${a.label || 'Heizgruppe'} auf ${a.setPoint} °C`;
  if (a.type === 'variable') return `Variable ${a.label || a.varId} = ${a.value}`;
  if (a.type === 'lock') return `${a.label || 'Türschloss'} → ${a.targetLockState}`;
  if (a.type === 'shutter') return `${a.label || 'Rollladen'} → ${a.level}%${a.slatsLevel !== undefined && a.slatsLevel !== null && a.slatsLevel !== '' ? `, Kippwinkel ${a.slatsLevel}%` : ''}`;
  if (a.type === 'dim') return `${a.label || 'Dimmer'} → ${a.level}%`;
  if (a.type === 'slats') return `${a.label || 'Lamellen'} → ${a.level}%${a.shutterLevel !== undefined && a.shutterLevel !== null && a.shutterLevel !== '' ? `, Rollladen ${a.shutterLevel}%` : ''}`;
  if (a.type === 'color') return `${a.label || 'Farbe'} → Farbton ${a.hue}°, Sättigung ${Math.round((a.saturationLevel || 0) * 100)}%${a.dimLevel !== undefined && a.dimLevel !== null && a.dimLevel !== '' ? `, Helligkeit ${a.dimLevel}%` : ''}`;
  if (a.type === 'colorTemperature') return `${a.label || 'Farbtemperatur'} → ${a.value} K${a.dimLevel !== undefined && a.dimLevel !== null && a.dimLevel !== '' ? `, Helligkeit ${a.dimLevel}%` : ''}`;
  if (a.type === 'wait') return `Warten ${a.delayS || 0}s`;
  if (a.type === 'push') return `Push an ${a.label || 'Empfänger'}`;
  if (a.type === 'email') return `E-Mail an ${a.to || '?'}`;
  return 'Meldung';
}

// #79: a short, human-readable line for the trigger that just fired - used in
// the logbook so a rule with several triggers says WHICH one caused it.
// Mirrors what render.js's rulePage() shows for each trigger type/mode.
function describeTrigger(t, profile) {
  if (t.type === 'time' && t.profileId) return profile ? `Zeitprofil „${profile.name}"` : 'Zeitprofil (gelöscht)';
  if (t.type === 'time') {
    const mode = t.mode || 'daily';
    if (mode === 'once') return `Einmalig am ${t.date || '?'} um ${normalizeTime(t.at || '?')}`;
    if (mode === 'interval') return `Intervall alle ${t.everyMin || '?'} min`;
    if (mode === 'yearly') return `Jährlich am ${t.day || '?'}.${t.month || '?'}. um ${normalizeTime(t.at || '?')}`;
    if (mode === 'monthly') return `Monatlich um ${normalizeTime(t.at || '?')}`;
    return `Zeit ${normalizeTime(t.at || '?')}`;
  }
  if (t.type === 'astro') return `${t.event === 'sunset' ? 'Sonnenuntergang' : 'Sonnenaufgang'}${t.offsetMin ? ` ${t.offsetMin > 0 ? '+' : ''}${t.offsetMin} min` : ''}`;
  if (t.type === 'keypress') return t.label || 'Tastendruck';
  if (t.type === 'webhook') return `Webhook „${t.name}"`;
  if (t.type === 'manual') return 'Manuell';
  if (t.type !== 'event') return String(t.type);
  // 'event' (device value trigger) - same shape evalTrigger() builds its own
  // trace text from, kept short here since it is just the logbook prefix.
  // #ref: no live value is available here, so - like the literal branch shows
  // the stored target rather than a measurement - this shows the reference's
  // label rather than a live value.
  if (t.ref) return `${t.label || 'Gerätewert'} ${t.op || '='} ${t.ref.label || 'Referenzwert'}`;
  const hasTarget = !(t.to === '' || t.to === undefined || t.to === null);
  return hasTarget ? `${t.label || 'Gerätewert'} ${t.op || '='} ${fmt(t.to, t.dp)}` : `${t.label || 'Gerätewert'} wechselt`;
}

// Returns the evaluation plus SIM lines for the actions that WOULD have run.
function dryRun(rule, contextInput) {
  const ctx = buildContext(contextInput);
  // No auto-fire: a keypress is a pure push event, never present on a normal
  // poll cycle (see evalTrigger()). Only an explicit selection sets it - the
  // default dry run must show the "no keypress happened" branch, same as reality.
  const kpIn = contextInput && contextInput.keypress;
  const kpTrigger = kpIn && (rule.triggers || [])[kpIn.index];
  if (kpIn && kpTrigger && kpTrigger.type === 'keypress') {
    ctx.keypress = { entityId: kpTrigger.entityId,
      channelEventType: kpIn.channelEventType };
  }
  if (contextInput && contextInput.webhook) ctx.webhook = { name: contextInput.webhook };
  const result = evaluate(rule, ctx);
  const trace = [...result.trace];
  if (result.fired) {
    (result.actions || []).forEach((a, i) => trace.push({
      verdict: 'SIM', scope: `Aktion ${i + 1}`, text: describeAction(a), fact: 'nicht gesendet',
    }));
  } else {
    trace.push({ verdict: 'SKIP', scope: 'Aktionen', text: 'kein Zweig trifft zu',
      fact: 'nichts ausgeführt' });
  }
  return { ...result, trace, context: ctx };
}

module.exports = { checkSimInput, mockFields, keypressOptions, buildContext, dryRun, describeAction, describeTrigger, toMinute, coerce, resolveWhen };
