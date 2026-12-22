'use strict';
// Pure rule evaluation. No I/O, no timers, no network - everything the engine
// needs arrives in ctx, everything it decides comes back in the trace. That is
// what lets the simulator run the exact same code path as the live engine.

const { nthWeekdayOfMonth } = require('../core/astro');
const holidays = require('../core/holidays');

// Key of a value in ctx.values: the entity itself, or one of its attributes.
const keyOf = (x) => (x.attr ? `${x.entityId}.${x.attr}` : x.entityId);
const hysteresis = require('../core/hysteresis');
// Log text only: the device's alias/name (ctx.nameOf) instead of its UUID; the key when unknown.
const shown = (x, ctx) => {
  const n = ctx && ctx.nameOf && ctx.nameOf(x.entityId);
  return n ? (x.attr ? `${n}.${x.attr}` : n) : keyOf(x);
};

const KEYPRESS_EVENT_OPTIONS = [
  ['KEY_PRESS_SHORT', 'kurz'],
  ['KEY_PRESS_LONG_START', 'lang: Start'],
  ['KEY_PRESS_LONG', 'lang: gehalten'],
  ['KEY_PRESS_LONG_STOP', 'lang: Ende'],
];
const DEFAULT_KEYPRESS_EVENTS = ['KEY_PRESS_SHORT', 'KEY_PRESS_LONG_STOP'];

const SEASONS = [['spring', 'Frühling'], ['summer', 'Sommer'], ['autumn', 'Herbst'], ['winter', 'Winter']];
const SEASON_LABEL = Object.fromEntries(SEASONS);
const DEFAULT_SEASON_STARTS = { springStartMonth: 3, summerStartMonth: 6, autumnStartMonth: 9, winterStartMonth: 12 };

// #72: whichever season's start-month is the latest one <= the given month
// (1-12, matching ctx.month elsewhere in this file) wins - sorting the four
// starts ascending and walking them handles winter wrapping into Jan/Feb for
// free, without a special case for the year boundary.
function seasonOf(month, starts) {
  const s = starts || DEFAULT_SEASON_STARTS;
  const order = SEASONS.map(([key]) => [key, Number(s[`${key}StartMonth`]) || DEFAULT_SEASON_STARTS[`${key}StartMonth`]])
    .sort((a, b) => a[1] - b[1]);
  let current = order[order.length - 1][0];
  for (const [key, start] of order) { if (start <= month) current = key; else break; }
  return current;
}

// --- helpers -----------------------------------------------------------------

// #71: a percent-flagged dp (shutterLevel/slatsLevel) is stored/compared as a
// 0-1 fraction everywhere - only the displayed text gets scaled to 0-100 here.
function fmt(v, dp) {
  if (v === undefined || v === null) return '—';
  if (dp && dp.percent && v !== '') {
    const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
    if (!Number.isNaN(n)) v = n * 100;
  }
  if (typeof v === 'number') return String(Math.round(v * 100) / 100).replace('.', ',');
  return String(v);
}

const OP_TEXT = { '<=': '≤', '>=': '≥', '!=': '≠' };
const opText = (op) => OP_TEXT[op] || op;
// display dp for the log line: the rule's own dp wins, else unit/percent from the registry (ctx.dpOf); attrs have no unit
const showDp = (x, ctx) => ({ ...(!x.attr && ctx.dpOf ? ctx.dpOf(x.entityId) : null), ...x.dp });
const withUnit = (v, dp) => `${fmt(v, dp)}${dp.unit && v != null ? ` ${dp.unit}` : ''}`;
const yn = (pass) => (pass ? 'ja' : 'nein');

function compare(actual, op, expected) {
  if (actual === undefined || actual === null) return false;
  const bothNumeric = typeof actual === 'number' && expected !== '' && !Number.isNaN(Number(expected));
  const a = bothNumeric ? actual : String(actual);
  const b = bothNumeric ? Number(expected) : String(expected);
  switch (op) {
    case '<': return a < b;
    case '<=': return a <= b;
    case '>': return a > b;
    case '>=': return a >= b;
    case '=': return a === b;
    case '!=': return a !== b;
    default: return false;
  }
}

// A time window that may wrap past midnight (22:00 - 06:00).
function inWindow(minute, fromMin, toMin) {
  if (fromMin === null || toMin === null) return false;
  return fromMin <= toMin ? (minute >= fromMin && minute <= toMin)
                          : (minute >= fromMin || minute <= toMin);
}

// "HH:MM" (fixed clock time), or "sunrise"/"sunset" with an optional signed
// minute offset ("sunset-30") - the single string encoding shared by
// boundaryMinute() (runtime) and render.js (which needs the pieces back
// apart to pre-fill its ref-select/offset-input/fixed-time-input).
function parseBoundary(ref) {
  const s = String(ref || '');
  const m = /^(sunrise|sunset)([+-]\d+)?$/.exec(s);
  if (m) return { ref: m[1], offsetMin: m[2] ? Number(m[2]) : 0, fixed: '' };
  return { ref: 'fixed', offsetMin: 0, fixed: s };
}

function boundaryMinute(ref, ctx) {
  const p = parseBoundary(ref);
  if (p.ref === 'fixed') {
    const m = /^(\d{1,2}):(\d{2})$/.exec(p.fixed);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  }
  const base = p.ref === 'sunset' ? ctx.sunsetMin : ctx.sunriseMin;
  if (base === null || base === undefined) return null;
  return ((base + p.offsetMin) % 1440 + 1440) % 1440;
}

// Did `minute` fall inside the window (prevMinute, nowMinute]? The engine polls
// on an interval, so a time trigger has to look back at the elapsed span rather
// than test for equality - otherwise a poll landing at 06:30:04 misses 06:30.
// prev > now is a midnight wrap only if the elapsed wall time (elapsedMs, optional) matches the
// forward distance across midnight; a backward clock step (DST fall-back 02:59 -> 02:00) does not.
function wrapPlausible(prevMinute, nowMinute, elapsedMs) {
  if (elapsedMs === undefined || elapsedMs === null) return true;
  return Math.abs(elapsedMs / 60000 - (nowMinute - prevMinute + 1440)) <= 1.5;
}

function crossed(minute, prevMinute, nowMinute, elapsedMs) {
  if (minute === null) return false;
  if (prevMinute === nowMinute) return false;
  if (prevMinute > nowMinute && !wrapPlausible(prevMinute, nowMinute, elapsedMs)) return false;
  return prevMinute < nowMinute
    ? (minute > prevMinute && minute <= nowMinute)          // same day
    : (minute > prevMinute || minute <= nowMinute);         // wrapped midnight
}

// "Every N minutes", counted from local midnight - the half-open-window
// philosophy of crossed(), generalised from one boundary to every multiple of
// everyMin. Minute 0 always counts as a scheduled multiple, which is why a
// wrapped window (the poll straddling midnight) always fires: the trigger's
// own 00:00 instance falls inside it.
function crossedInterval(everyMin, prevMinute, nowMinute, elapsedMs) {
  if (!everyMin || everyMin <= 0) return false;
  if (prevMinute === nowMinute) return false;
  if (prevMinute > nowMinute && !wrapPlausible(prevMinute, nowMinute, elapsedMs)) return false;
  const countUpTo = (m) => Math.floor(m / everyMin) + 1;
  if (prevMinute < nowMinute) return countUpTo(nowMinute) > countUpTo(prevMinute);
  return true;   // wrapped midnight: minute 0 is always a multiple
}

// "Every N months", counted from January - month 1 always counts as a
// scheduled multiple (mirrors crossedInterval()'s "minute 0 always counts"),
// and it is stateless: no stored anchor date, just today's calendar month.
function monthMatches(everyMonth, month) {
  return ((month - 1) % Math.max(1, everyMonth)) === 0;
}

// --- triggers ----------------------------------------------------------------

// Mode dispatch for a time trigger's fields (mode/at/days/everyMin/month/day),
// shared by an inline trigger and a #18 time-profile-backed trigger - the
// profile just supplies these same fields from a central, live lookup instead
// of the trigger object itself.
function evalTimeMode(trigger, ctx, index, ruleId, scope) {
    const mode = trigger.mode || 'daily';

    if (mode === 'interval') {
      const everyMin = Number(trigger.everyMin) || 0;
      const fired = crossedInterval(everyMin, ctx.prevMinute, ctx.nowMinute, ctx.elapsedMs);
      return { fired, scope, text: `Alle ${everyMin} min`, fact: `Prüfzeitraum ${minStr(ctx.prevMinute)}–${minStr(ctx.nowMinute)}` };
    }

    if (mode === 'once') {
      const key = `${ruleId}:${index}`;
      if (ctx.onceFired && ctx.onceFired.has(key)) {
        return { fired: false, scope, text: `Einmalig ${trigger.date} ${normalizeTime(trigger.at)}`, fact: 'bereits ausgelöst' };
      }
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(trigger.date || ''));
      const dateMatches = Boolean(m) && Number(m[1]) === ctx.year && Number(m[2]) === ctx.month && Number(m[3]) === ctx.day;
      if (!dateMatches) {
        return { fired: false, scope, text: `Einmalig ${trigger.date} ${normalizeTime(trigger.at)}`, fact: 'heute nicht das gewählte Datum' };
      }
      const target = boundaryMinute(trigger.at, ctx);
      const fired = crossed(target, ctx.prevMinute, ctx.nowMinute, ctx.elapsedMs);
      return { fired, scope, text: `Einmalig ${trigger.date} ${normalizeTime(trigger.at)}`, fact: `Prüfzeitraum ${minStr(ctx.prevMinute)}–${minStr(ctx.nowMinute)}` };
    }

    if (mode === 'yearly') {
      if (Number(trigger.month) !== ctx.month || Number(trigger.day) !== ctx.day) {
        return { fired: false, scope, text: `Jährlich ${trigger.day}.${trigger.month}. ${normalizeTime(trigger.at)}`, fact: 'heute nicht der gewählte Tag' };
      }
      const target = boundaryMinute(trigger.at, ctx);
      const fired = crossed(target, ctx.prevMinute, ctx.nowMinute, ctx.elapsedMs);
      return { fired, scope, text: `Jährlich ${trigger.day}.${trigger.month}. ${normalizeTime(trigger.at)}`, fact: `Prüfzeitraum ${minStr(ctx.prevMinute)}–${minStr(ctx.nowMinute)}` };
    }

    if (mode === 'monthly') {
      const everyMonth = Number(trigger.everyMonth) || 1;
      const label = trigger.dayMode === 'nthWeekday'
        ? `alle ${everyMonth} Monat(e) am ${trigger.ordinal}. Wochentag ${trigger.weekday}`
        : `alle ${everyMonth} Monat(e) am ${trigger.day}.`;
      if (!monthMatches(everyMonth, ctx.month)) {
        return { fired: false, scope, text: `Monatlich ${label} ${normalizeTime(trigger.at)}`, fact: 'heute nicht der gewählte Monat' };
      }
      const targetDay = trigger.dayMode === 'nthWeekday'
        ? nthWeekdayOfMonth(ctx.year, ctx.month, Number(trigger.weekday), Number(trigger.ordinal))
        : Number(trigger.day);
      if (targetDay === null || ctx.day !== targetDay) {
        return { fired: false, scope, text: `Monatlich ${label} ${normalizeTime(trigger.at)}`, fact: 'heute nicht der gewählte Tag' };
      }
      const target = boundaryMinute(trigger.at, ctx);
      const fired = crossed(target, ctx.prevMinute, ctx.nowMinute, ctx.elapsedMs);
      return { fired, scope, text: `Monatlich ${label} ${normalizeTime(trigger.at)}`, fact: `Prüfzeitraum ${minStr(ctx.prevMinute)}–${minStr(ctx.nowMinute)}` };
    }

    // daily (default)
    const target = boundaryMinute(trigger.at, ctx);
    const days = Array.isArray(trigger.days) && trigger.days.length ? trigger.days : [0, 1, 2, 3, 4, 5, 6];
    if (!days.includes(ctx.weekday)) {
      return { fired: false, scope, text: `Zeit ${normalizeTime(trigger.at)}`, fact: 'heute nicht im Wochentagsmuster' };
    }
    const fired = crossed(target, ctx.prevMinute, ctx.nowMinute, ctx.elapsedMs);
    return { fired, scope, text: `Zeit ${normalizeTime(trigger.at)}`, fact: `Prüfzeitraum ${minStr(ctx.prevMinute)}–${minStr(ctx.nowMinute)}` };
}

// Today's day-off flags for a profile's onHoliday (region/eves/calendar events from ctx).
function holidayFlags(ctx) {
  const today = { year: ctx.year, month: ctx.month, day: ctx.day };
  return {
    public: holidays.isPublicHoliday(today, ctx.holidayRegion || '', !!ctx.holidayIncludeChristmasEveAndNewYearsEve),
    school: holidays.schoolHolidayOn(today, ctx.calendarEvents).on,
  };
}

function evalTrigger(trigger, ctx, index, ruleId) {
  const scope = `Auslöser ${index + 1}`;

  if (trigger.type === 'time') {
    if (trigger.profileId) {
      const profile = ctx.timeProfiles && ctx.timeProfiles[trigger.profileId];
      if (!profile) return { fired: false, scope, text: 'Zeitprofil', fact: 'Zeitprofil wurde gelöscht' };
      if (profile.suspended) return { fired: false, scope, text: 'Zeitprofil', fact: `in der App ausgesetzt bis ${profile.overrideUntil}` };
      const merged = { ...trigger, ...profile };
      const flags = holidayFlags(ctx);
      const alt = holidays.holidayAtFor(profile, flags);
      if (alt === null) return { fired: false, scope, text: 'Zeitprofil', fact: 'an Ferien/Feiertag nicht ausgelöst' };
      if (alt !== undefined && merged.mode !== 'interval') {
        const r = evalTimeMode({ ...merged, at: alt }, ctx, index, ruleId, scope);
        return { ...r, fact: `${r.fact} (Ferien-Uhrzeit)` };
      }
      return evalTimeMode(merged, ctx, index, ruleId, scope);
    }
    return evalTimeMode(trigger, ctx, index, ruleId, scope);
  }

  if (trigger.type === 'astro') {
    const base = trigger.event === 'sunset' ? ctx.sunsetMin : ctx.sunriseMin;
    if (base === null) {
      return { fired: false, scope, text: `Astro ${trigger.event}`, fact: 'Sonne geht heute nicht auf/unter' };
    }
    const target = ((base + (Number(trigger.offsetMin) || 0)) % 1440 + 1440) % 1440;
    const fired = crossed(target, ctx.prevMinute, ctx.nowMinute, ctx.elapsedMs);
    const label = trigger.event === 'sunset' ? 'Sonnenuntergang' : 'Sonnenaufgang';
    return { fired, scope, text: `${label} ${signed(trigger.offsetMin)} min`, fact: `berechnet ${minStr(target)}` };
  }

  if (trigger.type === 'event') {
    const key = keyOf(trigger);
    const now = ctx.values[key];
    const before = ctx.prevValues ? ctx.prevValues[key] : undefined;
    const changed = before !== undefined && !Object.is(before, now);
    const op = trigger.op || '=';
    // #ref: a reference-based trigger reads its comparison target live from
    // ctx.values every evaluation instead of a stored literal - everything
    // below (hasTarget/matches/text) reads `to`, never trigger.to directly.
    const refKey = trigger.ref ? keyOf(trigger.ref) : null;
    const to = trigger.ref ? ctx.values[refKey] : trigger.to;
    // #93: the reference side needs its OWN "before" too, or a rule whose
    // left-hand value stays put while only the reference moves can never be
    // seen crossing. A literal `to` has no history of its own, so it stands
    // in as its own "before" (a constant never "changes") - that is exactly
    // what collapses everything below back to today's literal-only formulas.
    const beforeTo = trigger.ref ? (ctx.prevValues ? ctx.prevValues[refKey] : undefined) : trigger.to;
    const refChanged = trigger.ref ? (beforeTo !== undefined && !Object.is(beforeTo, to)) : false;
    const kindMismatch = Boolean(trigger.ref) && trigger.dp && trigger.dp.kind && trigger.ref.dp && trigger.ref.dp.kind && trigger.dp.kind !== trigger.ref.dp.kind;
    const hasTarget = !(to === '' || to === undefined || to === null);
    let matches;
    if (!hasTarget) {
      // ponytail: no-op - a bare "wechselt" trigger has no target level to
      // repeat-fire on, so `repeat` is ignored here regardless of its value.
      // Ref-side changes are not considered here either: `to` only comes up
      // empty/undefined for a ref pointing at a datapoint with no value yet,
      // a transient state no op/target can meaningfully react to anyway.
      // A ref trigger whose reference has no value never fires (M3): `changed`
      // of the left side alone must not look like a crossing.
      matches = trigger.ref ? false : changed;
    } else if (op === '=') {
      // Kept byte-for-byte identical to the pre-#50 behaviour (plain string
      // equality on the raw values) so every existing rule without an `op`
      // keeps firing exactly as before - relational operators below use
      // compare()'s numeric-aware crossing check instead. `changed` alone
      // used to miss a match caused purely by the reference moving - now
      // either side changing can newly satisfy the equality.
      // #startup: no history at all (plugin startup, or the very first
      // observed value of this datapoint) forces wasMatching false, so an
      // already-satisfied condition fires immediately instead of only on a
      // future crossing that a slow-changing sensor may never produce.
      const wasMatching = before !== undefined && beforeTo !== undefined && String(before) === String(beforeTo);
      matches = trigger.repeat ? String(now) === String(to) : !wasMatching && String(now) === String(to);
    } else if (trigger.repeat) {
      // Level-triggered: fires on every evaluation where the comparison
      // currently holds, not just on the crossing.
      matches = compare(now, op, to);
    } else {
      // Edge-triggered on the crossing, not level-triggered: a `>` trigger
      // must fire once when the value climbs past the threshold, not again
      // on every later poll while it stays above it. The crossing is of the
      // RELATIONSHIP, not just the left-hand value - for a fixed `to`,
      // `beforeTo` is always `to` itself, so this reduces to today's
      // `!compare(before, op, to)` for every non-ref trigger. No history at
      // all (see #startup above) forces wasMatching false, so an
      // already-satisfied condition fires immediately.
      const wasMatching = before !== undefined && beforeTo !== undefined && compare(before, op, beforeTo);
      matches = compare(now, op, to) && !wasMatching;
    }
    const text = !hasTarget ? `${trigger.label || key} wechselt`
      : op === '=' ? `${trigger.label || key} wechselt auf ${fmt(to, trigger.dp)}`
      : `${trigger.label || key} ${op} ${fmt(to, trigger.dp)}`;
    if (ctx.unreach && ctx.unreach[trigger.entityId]) {
      return { fired: false, scope, text, fact: 'Gerät nicht erreichbar' };
    }
    if (kindMismatch) {
      return { fired: false, scope, text, fact: 'Werttypen nicht vergleichbar' };
    }
    if (trigger.ref && !hasTarget) return { fired: false, scope, text, fact: 'Vergleichswert nicht vorhanden' };
    // Hysteresis / dwell: a stateful schmitt trigger instead of edge detection.
    const h = Number(trigger.hysteresis) || 0;
    const dwellS = Number(trigger.dwellS) || 0;
    const relational = ['<', '<=', '>', '>='].includes(op);
    if (hasTarget && (dwellS > 0 || (h > 0 && relational))) {
      const stateKey = `${ruleId}:${index}`;
      const prevState = ctx.triggerState ? ctx.triggerState[stateKey] : undefined;
      if (now === undefined) {
        return { fired: false, scope, text, fact: 'kein Wert vorhanden', state: prevState };
      }
      const toN = Number(to);
      const { state, fired } = hysteresis.step(prevState, {
        holds: compare(now, op, to),
        // release band only for relational ops: for =/!= to+h is meaningless
        released: !compare(now, op, h && relational ? hysteresis.releaseValue(op, toN, h) : to),
        now: ctx.nowMs,
        dwellMs: ctx.ignoreDwell ? 0 : dwellS * 1000,
      });
      // noEdge: this hold began without a real crossing (restart, first value, rule saved while the value
      // already held, threshold lowered under the value). The runtime mutes sending/unlock actions for it.
      const began = state.since != null && !(prevState && prevState.since != null);
      const noEdge = began ? (before === undefined || beforeTo === undefined || compare(before, op, beforeTo))
        : Boolean(prevState && prevState.noEdge) && state.since != null;
      return {
        fired: trigger.repeat ? state.active : fired, scope, text, state: noEdge ? { ...state, noEdge: true } : state,
        fact: `${fmt(before, trigger.dp)} → ${fmt(now, trigger.dp)}${state.active ? ' (aktiv)' : state.since != null ? ' (Wartezeit läuft)' : ''}`,
      };
    }
    return {
      fired: matches, scope, text,
      fact: trigger.ref
        ? `${fmt(before, trigger.dp)} → ${fmt(now, trigger.dp)} (Vergleichswert: ${fmt(beforeTo, trigger.ref.dp)} → ${fmt(to, trigger.ref.dp)})`
        : `${fmt(before, trigger.dp)} → ${fmt(now, trigger.dp)}`,
    };
  }

  if (trigger.type === 'webhook') {
    const w = ctx.webhook;
    const fired = Boolean(w) && w.name === trigger.name;
    return { fired, scope, text: `Webhook ${trigger.name}`, fact: fired ? 'aufgerufen' : 'nur per Webhook-Aufruf' };
  }

  if (trigger.type === 'manual') {
    return { fired: false, scope, text: 'Manuell', fact: 'nur über „Jetzt auslösen"' };
  }

  if (trigger.type === 'keypress') {
    const events = (trigger.events && trigger.events.length) ? trigger.events : DEFAULT_KEYPRESS_EVENTS;
    const kp = ctx.keypress;
    const matches = Boolean(kp) && kp.entityId === trigger.entityId && events.includes(kp.channelEventType);
    return { fired: matches, scope, text: `${trigger.label || 'Taster'} gedrückt`,
      fact: matches ? `ausgelöst durch ${kp.channelEventType}` : 'kein passender Tastendruck in diesem Zyklus' };
  }

  return { fired: false, scope, text: 'unbekannter Auslösertyp', fact: trigger.type };
}

function minStr(m) {
  if (m === null || m === undefined) return '—';
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
function signed(n) { const v = Number(n) || 0; return v >= 0 ? `+${v}` : String(v); }

// Zero-pads an "H:MM"/"HH:MM" string's hour (e.g. "8:30" -> "08:30").
// Leaves anything not matching that shape untouched - defensive passthrough.
function normalizeTime(str) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || ''));
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : str;
}

// --- conditions --------------------------------------------------------------

function conditionText(cond, ctx) {
  if (cond.kind === 'device') {
    const key = shown(cond, ctx);
    if (cond.ref) {
      return `${cond.label || key} ${cond.op} ${cond.ref.label || shown(cond.ref, ctx)}`;
    }
    return `${cond.label || key} ${cond.op} ${fmt(cond.value, cond.dp)}`;
  }
  if (cond.kind === 'time') {
    const label = (v) => {
      const p = parseBoundary(v);
      if (p.ref === 'fixed') return p.fixed || '?';
      const base = p.ref === 'sunset' ? 'Sonnenuntergang' : 'Sonnenaufgang';
      return p.offsetMin ? `${base} ${p.offsetMin > 0 ? '+' : ''}${p.offsetMin} min` : base;
    };
    return `Zeitfenster ${label(cond.from)}–${label(cond.to)}`;
  }
  if (cond.kind === 'variable') {
    const name = cond.label || cond.varId;
    if (cond.ref) {
      return `Variable ${name} ${cond.op} ${cond.ref.label || shown(cond.ref, ctx)}`;
    }
    return `Variable ${name} ${cond.op} ${cond.value}`;
  }
  if (cond.kind === 'weekday') {
    const days = Array.isArray(cond.days) ? cond.days : [];
    return `Wochentag in ${days.join(',')}`;
  }
  if (cond.kind === 'holiday') {
    const labels = {
      today: 'ist heute Feiertag', tomorrow: 'ist morgen Feiertag',
      bridge: 'ist heute ein Brückentag', bridgeTomorrow: 'ist morgen ein Brückentag',
      notToday: 'ist heute KEIN Feiertag', notTomorrow: 'ist morgen KEIN Feiertag',
      notBridge: 'ist heute KEIN Brückentag', notBridgeTomorrow: 'ist morgen KEIN Brückentag',
      school: 'sind heute Schulferien', schoolTomorrow: 'sind morgen Schulferien',
      notSchool: 'sind heute KEINE Schulferien', notSchoolTomorrow: 'sind morgen KEINE Schulferien',
    };
    return labels[cond.check] || 'Feiertag';
  }
  if (cond.kind === 'calendarEvent') {
    const labels = {
      today: 'ist heute aktiv', notToday: 'ist heute NICHT aktiv',
      tomorrow: 'ist morgen aktiv', notTomorrow: 'ist morgen NICHT aktiv',
    };
    return `Kalender-Ereignis ${cond.label || cond.eventId || '?'} ${labels[cond.check] || labels.today}`;
  }
  if (cond.kind === 'sunPosition') {
    const posLabel = cond.field === 'azimuth' ? 'Azimut' : 'Höhe';
    return `Sonnenstand: ${posLabel} ${cond.op} ${cond.value}°`;
  }
  if (cond.kind === 'season') return `Jahreszeit ist ${SEASON_LABEL[cond.season] || cond.season}`;
  if (cond.kind === 'keypress') return 'durch Tastendruck ausgelöst';
  if (cond.kind === 'group') {
    return `(${expressionOfBranch({ conditions: cond.conditions || [] }, ctx)})`;
  }
  return 'unbekannte Bedingung';
}

function evalCondition(cond, ctx, label) {
  const text = conditionText(cond, ctx);

  // true only on the evaluation pass of a button press (simulator and runtime set ctx.keypress; jobs, runNow and webhooks do not)
  if (cond.kind === 'keypress') {
    return { pass: Boolean(ctx.keypress), scope: label, text, fact: ctx.keypress ? `Tastendruck ${ctx.keypress.channelEventType}` : 'kein Tastendruck' };
  }
  // a group is only reached here as a switch-action recheck (rule conditions go through evalConditionList); an empty group never holds
  if (cond.kind === 'group') {
    const list = Array.isArray(cond.conditions) ? cond.conditions : [];
    const r = list.length ? evalConditionList(list, ctx, `${label}·`) : { pass: false, trace: [] };
    const ok = r.trace.find((t) => t.verdict === 'OK');
    return { pass: r.pass, scope: label, text, fact: r.pass && ok ? ok.fact : 'trifft nicht zu' };
  }

  if (cond.kind === 'device') {
    const key = keyOf(cond);
    const value = ctx.values[key];
    if (ctx.unreach && ctx.unreach[cond.entityId]) {
      return { pass: false, scope: label, text, fact: 'Gerät nicht erreichbar' };
    }
    if (value === undefined) {
      return { pass: false, scope: label, text, fact: 'kein Wert vorhanden' };
    }
    if (cond.ref) {
      const rightValue = ctx.values[keyOf(cond.ref)];
      const leftKind = cond.dp && cond.dp.kind;
      const rightKind = cond.ref.dp && cond.ref.dp.kind;
      if (leftKind && rightKind && leftKind !== rightKind) {
        return { pass: false, scope: label, text, fact: 'Werttypen nicht vergleichbar' };
      }
      if (rightValue === undefined) return { pass: false, scope: label, text, fact: 'Vergleichswert nicht vorhanden' };
      const pass = compare(value, cond.op, rightValue);
      const d = showDp(cond, ctx);
      return { pass, scope: label, text,
               fact: `${fmt(value, cond.dp)} ${cond.op} ${fmt(rightValue, cond.ref.dp)}`,
               brief: `${cond.label || shown(cond, ctx)}: ${withUnit(value, d)} (${opText(cond.op)} ${cond.ref.label || shown(cond.ref, ctx)} ${withUnit(rightValue, showDp(cond.ref, ctx))}: ${yn(pass)})` };
    }
    const pass = compare(value, cond.op, cond.value);
    const d = showDp(cond, ctx);
    return { pass, scope: label,
             text, fact: `gemessen ${fmt(value, cond.dp)}`,
             brief: `${cond.label || shown(cond, ctx)}: ${withUnit(value, d)} (${opText(cond.op)} ${fmt(cond.value, d)}: ${yn(pass)})` };
  }

  if (cond.kind === 'time') {
    const from = boundaryMinute(cond.from, ctx);
    const to = boundaryMinute(cond.to, ctx);
    const pass = inWindow(ctx.nowMinute, from, to);
    return { pass, scope: label,
             text, fact: `${minStr(from)}–${minStr(to)}, jetzt ${minStr(ctx.nowMinute)}`,
             brief: `Uhrzeit ${minStr(ctx.nowMinute)} (${minStr(from)}–${minStr(to)}: ${yn(pass)})` };
  }

  if (cond.kind === 'variable') {
    // Module-local variables. They never reach the HCU; they exist so a rule
    // can remember something between runs (a mode, a counter, a last state).
    const current = ctx.variables ? ctx.variables[cond.varId] : undefined;
    if (current === undefined) {
      return { pass: false, scope: label, text, fact: 'Variable gibt es nicht mehr' };
    }
    if (cond.ref) {
      const rightValue = ctx.values[keyOf(cond.ref)];
      const leftKind = cond.varType || 'number';
      const rightKind = cond.ref.dp && cond.ref.dp.kind;
      if (leftKind && rightKind && leftKind !== rightKind) {
        return { pass: false, scope: label, text, fact: 'Werttypen nicht vergleichbar' };
      }
      if (rightValue === undefined) return { pass: false, scope: label, text, fact: 'Vergleichswert nicht vorhanden' };
      const pass = compare(current, cond.op, rightValue);
      return { pass, scope: label, text,
               fact: `${fmt(current)} ${cond.op} ${fmt(rightValue, cond.ref.dp)}`,
               brief: `${cond.label || cond.varId}: ${fmt(current)} (${opText(cond.op)} ${cond.ref.label || shown(cond.ref, ctx)} ${withUnit(rightValue, showDp(cond.ref, ctx))}: ${yn(pass)})` };
    }
    const pass = compare(current, cond.op, cond.value);
    return { pass, scope: label,
             text, fact: `aktuell ${fmt(current)}`,
             brief: `${cond.label || cond.varId}: ${fmt(current)} (${opText(cond.op)} ${cond.value}: ${yn(pass)})` };
  }

  if (cond.kind === 'weekday') {
    const days = Array.isArray(cond.days) ? cond.days : [];
    return { pass: days.includes(ctx.weekday), scope: label,
             text, fact: `heute ${ctx.weekday}` };
  }

  if (cond.kind === 'holiday') {
    const region = ctx.holidayRegion || '';
    const includeXmasEveAndNye = !!ctx.holidayIncludeChristmasEveAndNewYearsEve;
    const check = cond.check || 'today';
    const base = check.startsWith('not') ? check[3].toLowerCase() + check.slice(4) : check;
    let pass;
    if (base === 'school' || base === 'schoolTomorrow') {
      const d = base === 'school' ? { year: ctx.year, month: ctx.month, day: ctx.day } : holidays.addDays(ctx.year, ctx.month, ctx.day, 1);
      const r = holidays.schoolHolidayOn(d, ctx.calendarEvents);
      pass = check.startsWith('not') ? !r.on : r.on;
      return { pass, scope: label, text, fact: r.known ? (pass ? 'trifft zu' : 'trifft nicht zu') : 'keine Schulferien-Daten' };
    }
    if (base === 'tomorrow') {
      const d = holidays.addDays(ctx.year, ctx.month, ctx.day, 1);
      pass = holidays.isPublicHoliday(d, region, includeXmasEveAndNye);
    } else if (base === 'bridge') {
      pass = holidays.isBridgeDay({ year: ctx.year, month: ctx.month, day: ctx.day }, region);
    } else if (base === 'bridgeTomorrow') {
      pass = holidays.isBridgeDay(holidays.addDays(ctx.year, ctx.month, ctx.day, 1), region);
    } else {
      const d = { year: ctx.year, month: ctx.month, day: ctx.day };
      pass = holidays.isPublicHoliday(d, region, includeXmasEveAndNye);
    }
    if (check.startsWith('not')) pass = !pass;
    return { pass, scope: label, text,
             fact: region ? (pass ? 'trifft zu' : 'trifft nicht zu') : 'keine Region eingestellt' };
  }

  if (cond.kind === 'calendarEvent') {
    const event = ctx.calendarEvents && ctx.calendarEvents[cond.eventId];
    if (!event) return { pass: false, scope: label, text, fact: 'Kalendereintrag wurde gelöscht' };
    const check = cond.check || 'today';
    const base = check.startsWith('not') ? check[3].toLowerCase() + check.slice(4) : check;
    // ISO YYYY-MM-DD strings compare lexically the same as chronologically.
    const pad = (n) => String(n).padStart(2, '0');
    const d = base === 'tomorrow' ? holidays.addDays(ctx.year, ctx.month, ctx.day, 1)
                                   : { year: ctx.year, month: ctx.month, day: ctx.day };
    const dateStr = `${d.year}-${pad(d.month)}-${pad(d.day)}`;
    let pass = dateStr >= event.startDate && dateStr <= event.endDate;
    if (check.startsWith('not')) pass = !pass;
    return { pass, scope: label, text, fact: pass ? 'trifft zu' : 'trifft nicht zu' };
  }

  if (cond.kind === 'sunPosition') {
    const value = cond.field === 'azimuth' ? ctx.sunAzimuthDeg : ctx.sunElevationDeg;
    if (value === undefined || value === null) {
      return { pass: false, scope: label, text, fact: 'kein Standort eingestellt' };
    }
    const pass = compare(value, cond.op, cond.value);
    return { pass, scope: label,
             text, fact: `berechnet ${fmt(value)}°`,
             brief: `Sonne ${cond.field === 'azimuth' ? 'Azimut' : 'Höhe'}: ${fmt(value)}° (${opText(cond.op)} ${cond.value}°: ${yn(pass)})` };
  }

  if (cond.kind === 'season') {
    const current = seasonOf(ctx.month, ctx.seasonStarts);
    return { pass: current === cond.season, scope: label, text,
             fact: `aktuell ${SEASON_LABEL[current] || current}` };
  }

  return { pass: false, scope: label, text, fact: cond.kind };
}

// --- rule --------------------------------------------------------------------

// ctx: { prevMinute, nowMinute, weekday, sunriseMin, sunsetMin,
//        values, prevValues, unreach, variables, keypress }
// keypress (optional): { entityId, channelEventType } - present
// only on the WebSocket push cycle that carried a key press, undefined on
// every poll-driven cycle.
//
// Evaluates a (possibly-nested, one level deep) condition list into
// {pass, trace}, honouring AND-before-OR precedence (#28) at every level.
// A `kind: 'group'` entry is evaluated by recursing into its own
// `conditions` with the scope prefix extended by "Gruppe <n>·" (n = the
// group's own 1-based position in THIS list, matching the row-number badge
// shown in the UI), then its `pass` value is folded into the surrounding
// AND/OR reduction exactly like a leaf condition's `pass`. This function
// does not itself enforce the one-level nesting cap - it simply never
// receives a group whose own conditions contain another group, by
// construction elsewhere.
function evalConditionList(conditions, ctx, scopePrefix) {
  const trace = [];
  let orResult = false;
  let andResult = true;
  conditions.forEach((c, i) => {
    let pass;
    if (c.kind === 'group') {
      const sub = evalConditionList(c.conditions || [], ctx, `${scopePrefix}Gruppe ${i + 1}·`);
      pass = sub.pass;
      // Children first, roll-up summary last - mirrors evalBranches()'s own
      // leaves-then-summary order. index.js's Logbuch denial detail always
      // uses the FIRST denied trace entry; pushing the group's summary
      // before its children meant a denied group always reported its own
      // vague "(A ODER B) trifft nicht zu" instead of the specific failing
      // leaf underneath it.
      trace.push(...sub.trace);
      trace.push({
        verdict: pass ? 'OK' : 'DENIED', scope: `${scopePrefix}${i + 1}`,
        text: conditionText(c, ctx), fact: pass ? 'trifft zu' : 'trifft nicht zu',
      });
    } else {
      const r = evalCondition(c, ctx, `${scopePrefix}${i + 1}`);
      trace.push({ verdict: r.pass ? 'OK' : 'DENIED', scope: r.scope, text: r.text, fact: r.fact,
        brief: r.brief || `${r.text} (${r.fact ? r.fact + ': ' : ''}${yn(r.pass)})` });
      pass = r.pass;
    }
    if (i === 0 || c.combine !== 'OR') {
      andResult = i === 0 ? pass : (andResult && pass);
    } else {
      orResult = orResult || andResult;
      andResult = pass;
    }
  });
  // Empty list (an empty group mid-edit) is vacuously true - consistent with
  // an empty branch already meaning "always holds" (the SONST case).
  return { pass: conditions.length ? (orResult || andResult) : true, trace };
}

// A rule is a list of branches evaluated top to bottom. The FIRST branch whose
// conditions hold runs its actions, and evaluation stops there - that is what
// makes "unter 10 zu / 10 bis 20 halb / ab 20 auf" one rule with one outcome
// instead of three rules that can overwrite each other. A branch without any
// conditions is the SONST branch and always holds.
function evaluate(rule, ctx) {
  const trace = [];
  let anyTrigger = false;
  const firedTriggerIndexes = [];
  const triggerState = {};

  const triggers = rule.triggers || [];
  if (!triggers.length) {
    trace.push({ verdict: 'DENIED', scope: 'Auslöser', text: 'kein Auslöser definiert', fact: '' });
    return { fired: false, triggered: false, branchIndex: -1, actions: [], trace, firedTriggerIndexes, triggerState };
  }

  for (let i = 0; i < triggers.length; i++) {
    const r = evalTrigger(triggers[i], ctx, i, rule.id);
    if (r.state) triggerState[`${rule.id}:${i}`] = r.state;
    if (r.fired) { anyTrigger = true; firedTriggerIndexes.push(i); }
    trace.push({ verdict: r.fired ? 'OK' : 'SKIP', scope: r.scope, text: r.text, fact: r.fact });
  }

  if (!anyTrigger) {
    return { fired: false, triggered: false, branchIndex: -1, actions: [], trace, firedTriggerIndexes, triggerState };
  }

  const { branchIndex, actions } = evalBranches(rule, ctx, trace);
  return { fired: branchIndex !== -1, triggered: true, branchIndex, actions, trace, firedTriggerIndexes, triggerState };
}

// Shared by evaluate() (after a real trigger fired) and evaluateConditionsOnly()
// (manual "Jetzt auslösen" - the trigger step is skipped, everything from here
// down runs exactly the same). Pushes onto the caller's trace array; returns
// which branch matched (-1 = none) and its actions.
function evalBranches(rule, ctx, trace) {
  const branches = branchesOf(rule);
  // With a single branch the "WENN 1" prefix is pure noise, so a plain rule
  // reads exactly as it did before branches existed.
  const multi = branches.length > 1;

  for (let b = 0; b < branches.length; b++) {
    const branch = branches[b];
    const name = branchLabel(branch, b, branches.length);
    const prefix = multi ? `${name}·` : '';
    const conditions = branch.conditions || [];

    if (!conditions.length) {
      // No conditions: the SONST branch, or a rule that always acts.
      trace.push({ verdict: 'OK', scope: multi ? name : 'Bedingungen',
        text: 'ohne Bedingung', fact: 'trifft immer zu' });
      return { branchIndex: b, actions: branch.actions || [] };
    }

    // AND binds tighter than OR (#28): the condition list is grouped into
    // OR-separated runs of AND-connected conditions, each run evaluated as
    // AND, then the runs are OR'd together - standard operator precedence,
    // matching what the user expects from "A OR B AND C".
    const { pass: acc, trace: condTrace } = evalConditionList(conditions, ctx, prefix);
    trace.push(...condTrace);

    trace.push({
      verdict: acc ? 'OK' : 'DENIED', scope: multi ? name : 'Ergebnis',
      text: expressionOfBranch(branch, ctx),
      fact: acc ? (multi ? 'trifft zu' : 'wahr') : (multi ? 'trifft nicht zu' : 'falsch'),
    });

    if (acc) {
      // First match wins; later branches are not even looked at.
      if (b + 1 < branches.length) {
        trace.push({ verdict: 'SKIP', scope: 'Weitere Zweige',
          text: `${branches.length - b - 1} Zweig(e) danach`, fact: 'nicht mehr geprüft' });
      }
      return { branchIndex: b, actions: branch.actions || [] };
    }
  }

  trace.push({ verdict: 'DENIED', scope: 'Ergebnis', text: 'kein Zweig trifft zu', fact: '' });
  return { branchIndex: -1, actions: [] };
}

// Manual "Jetzt auslösen": runs the identical condition/branch logic as
// evaluate() after a real trigger fired, but skips trigger-matching entirely -
// firedTriggerIndexes is always empty (no real trigger fired, so a "once"
// trigger must never be marked fired by this path).
function evaluateConditionsOnly(rule, ctx) {
  const trace = [];
  const { branchIndex, actions } = evalBranches(rule, ctx, trace);
  return { fired: branchIndex !== -1, triggered: true, branchIndex, actions, trace, firedTriggerIndexes: [] };
}

// Rules written before branches existed carry conditions/actions at the top
// level. They read as a single branch, so nothing has to be migrated on disk.
function branchesOf(rule) {
  if (Array.isArray(rule.branches) && rule.branches.length) return rule.branches;
  return [{ conditions: rule.conditions || [], actions: rule.actions || [] }];
}

function branchLabel(branch, index, total) {
  if (branch.label) return branch.label;
  const hasConditions = (branch.conditions || []).length > 0;
  if (!hasConditions && index === total - 1 && total > 1) return 'SONST';
  return `WENN ${index + 1}`;
}

// The readable logic expression shown under a branch's condition list.
// Mirrors evaluate()'s AND-before-OR grouping: conditions are split into
// OR-separated runs of AND-connected conditions. A run with more than one
// condition gets parentheses, but only when there's more than one run to
// disambiguate against - a pure-AND or pure-OR branch stays flat text.
function expressionOfBranch(branch, ctx) {
  const conditions = branch.conditions || [];
  if (!conditions.length) return 'ohne Bedingung';
  const runs = [];
  conditions.forEach((c, i) => {
    if (i === 0 || c.combine === 'OR') runs.push([]);
    runs[runs.length - 1].push(conditionText(c, ctx));
  });
  return runs.map((run) => {
    const joined = run.join(' UND ');
    return run.length > 1 && runs.length > 1 ? `(${joined})` : joined;
  }).join(' ODER ');
}

// Whole-rule summary: every branch, in order.
function expressionOf(rule) {
  const branches = branchesOf(rule);
  if (branches.length === 1) return expressionOfBranch(branches[0]);
  return branches.map((b, i) => `${branchLabel(b, i, branches.length)}: ${expressionOfBranch(b)}`).join('  →  ');
}

// fired: all leaf conditions, the ones that held first; denied: only the failed ones.
// ponytail: cuts whole items at ~max chars, "+n" = items not shown; one oversized item is cut with "…"
function conditionSummary(trace, fired, max = 160) {
  const leaves = (trace || []).filter((t) => t && t.brief);
  const list = fired ? [...leaves.filter((t) => t.verdict === 'OK'), ...leaves.filter((t) => t.verdict !== 'OK')]
    : leaves.filter((t) => t.verdict === 'DENIED');
  let out = '';
  for (let i = 0; i < list.length; i++) {
    const next = out ? `${out}; ${list[i].brief}` : list[i].brief;
    if (next.length > max) { const rest = list.length - i; return out ? `${out}; +${rest}` : `${next.slice(0, max - 1)}…${rest > 1 ? `; +${rest - 1}` : ''}`; }
    out = next;
  }
  return out;
}

module.exports = { conditionSummary, evaluate, evaluateConditionsOnly, evalConditionList, expressionOf, expressionOfBranch, branchesOf, branchLabel,
                   compare, inWindow, crossed, crossedInterval, monthMatches, nthWeekdayOfMonth,
                   keyOf, minStr, normalizeTime, evalCondition, conditionText, fmt,
                   evalTrigger, KEYPRESS_EVENT_OPTIONS, DEFAULT_KEYPRESS_EVENTS,
                   seasonOf, SEASONS, SEASON_LABEL, parseBoundary };
