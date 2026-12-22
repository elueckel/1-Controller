'use strict';
const assert = require('node:assert');
const { evaluate, evaluateConditionsOnly, evalConditionList, expressionOf, expressionOfBranch, crossed, crossedInterval, evalTrigger, evalCondition, inWindow, compare,
  monthMatches, nthWeekdayOfMonth, normalizeTime, DEFAULT_KEYPRESS_EVENTS, fmt, conditionText, seasonOf } = require('../lib/rules/engine');
const { openDb } = require('../lib/core/db');
const { RuleStore } = require('../lib/rules/store');
const holidays = require('../lib/core/holidays');

// --- time window crossing: the reason a poll at 06:30:04 still sees 06:30 ---
assert.strictEqual(crossed(390, 389, 391), true, 'Zeitpunkt im Fenster');
assert.strictEqual(crossed(391, 390, 391), true, 'oberer Rand zaehlt');
assert.strictEqual(crossed(390, 390, 391), false,
  'die zuletzt gepruefte Minute feuert nicht erneut - das Fenster ist (vorher, jetzt]');
assert.strictEqual(crossed(5, 1435, 10), true, 'ueber Mitternacht hinweg');
assert.strictEqual(crossed(390, 400, 400), false, 'kein Fortschritt, kein Ausloesen');

// --- crossedInterval(): "every N minutes", counted from local midnight ---
assert.strictEqual(crossedInterval(30, 389, 391), true, 'Vielfaches (390) liegt im Fenster');
assert.strictEqual(crossedInterval(30, 390, 391), false, 'zuletzt gepruefte Minute feuert nicht erneut');
assert.strictEqual(crossedInterval(30, 400, 400), false, 'kein Fortschritt, kein Ausloesen');
assert.strictEqual(crossedInterval(60, 1430, 10), true, 'Mitternachts-Wrap: Minute 0 ist immer ein Vielfaches');
assert.strictEqual(crossedInterval(7, 10, 15), true, 'Nicht-Teiler-Intervall: 14 liegt im Fenster');
assert.strictEqual(crossedInterval(7, 15, 20), false, 'Nicht-Teiler-Intervall: kein Vielfaches zwischen 15 und 20');

// --- normalizeTime(): zero-pads an "H:MM"/"HH:MM" string's hour, #52 ---
assert.strictEqual(normalizeTime('8:30'), '08:30', 'einstellige Stunde wird gepolstert');
assert.strictEqual(normalizeTime('08:30'), '08:30', 'idempotent');
assert.strictEqual(normalizeTime('14:5'), '14:5', 'unerwartete Form bleibt unveraendert');
assert.strictEqual(normalizeTime(''), '', 'leerer String bleibt leer');
assert.strictEqual(normalizeTime(undefined), undefined, 'undefined wirft nicht');
assert.strictEqual(normalizeTime(null), null, 'null wirft nicht');

// --- fmt(v, dp) #71: percent scaling for shutterLevel/slatsLevel-style dps ---
assert.strictEqual(fmt(0.3, { percent: true }), '30', 'Bruch wird auf Prozent skaliert');
assert.strictEqual(fmt(0.456, { percent: true }), '45,6', 'gerundet auf zwei Nachkommastellen, Komma statt Punkt');
assert.strictEqual(fmt('', { percent: true }), '', 'leerer String bleibt leer - kein Zielwert wird nie "0"');
assert.strictEqual(fmt(undefined, { percent: true }), '—', 'undefined bleibt unveraendert');
assert.strictEqual(fmt(null), '—', 'unveraendertes Verhalten ohne dp');
assert.strictEqual(fmt(18.4), '18,4', 'unveraendertes Verhalten ohne dp');
assert.strictEqual(fmt(18.4, { kind: 'number' }), '18,4', 'dp ohne percent:true bleibt unveraendert');
assert.strictEqual(fmt('OPEN', { kind: 'enum' }), 'OPEN', 'nicht-numerischer Wert bleibt unveraendert');

assert.strictEqual(
  conditionText({ kind: 'device', entityId: 'd1:1:shutterLevel',
    label: 'Rollladen', op: '<', value: '0.3', dp: { percent: true } }),
  'Rollladen < 30',
  'conditionText zeigt den Prozentwert, nicht den gespeicherten Bruch');

// --- windows that wrap past midnight ---
assert.strictEqual(inWindow(300, 360, 1320), false);
assert.strictEqual(inWindow(400, 360, 1320), true);
assert.strictEqual(inWindow(30, 1320, 360), true, 'Nachtfenster umschliesst Mitternacht');
assert.strictEqual(inWindow(700, 1320, 360), false);

// --- comparison keeps numbers numeric and strings textual ---
assert.strictEqual(compare(18.4, '<', '20'), true);
assert.strictEqual(compare(22, '<', '20'), false);
assert.strictEqual(compare('OPEN', '=', 'OPEN'), true);
assert.strictEqual(compare(undefined, '<', '20'), false, 'fehlender Wert erfuellt nie');

const ctx = {
  nowMinute: 390, prevMinute: 389, weekday: 2,
  sunriseMin: 371, sunsetMin: 1234,
  values: { 'd1:1:actualTemperature': 18.4, 'd2:1:windowState': 'OPEN' },
  prevValues: {}, unreach: {},
};

const rule = {
  id: 'r', name: 'Test',
  triggers: [{ type: 'time', at: '06:30', days: [1, 2, 3, 4, 5] }],
  conditions: [
    { kind: 'device', entityId: 'd1:1:actualTemperature', op: '<', value: '20' },
    { combine: 'AND', kind: 'device', entityId: 'd2:1:windowState', op: '=', value: 'CLOSED' },
    { combine: 'OR', kind: 'time', from: 'sunrise', to: 'sunset' },
  ],
  actions: [{ type: 'message', text: 'x' }],
};

// (cond1 UND cond2) is false on the open window, but "ODER cond3" (the time
// window) still holds -> AND-before-OR still fires via the OR-connected run.
const result = evaluate(rule, ctx);
assert.strictEqual(result.triggered, true, 'Zeit-Ausloeser greift');
assert.strictEqual(result.fired, true, 'die ODER-verknuepfte dritte Bedingung traegt das Ergebnis');
assert.strictEqual(expressionOf(rule),
  '(d1:1:actualTemperature < 20 UND d2:1:windowState = CLOSED) ODER Zeitfenster Sonnenaufgang–Sonnenuntergang');

const denied = result.trace.filter((t) => t.verdict === 'DENIED');
assert.ok(denied.some((t) => t.scope === '2' && /OPEN/.test(t.fact)),
  'die gekippte Bedingung nennt den gemessenen Wert');

// --- Zeitfenster-Bedingung mit Astrozeit + Versatz (#XX) ---
const offsetCtx = { ...ctx, sunsetMin: 1234 };
const offsetCond = { kind: 'time', from: 'sunset-30', to: '23:59' };
assert.strictEqual(evalCondition(offsetCond, { ...offsetCtx, nowMinute: 1204 }).pass, true,
  'sunset-30 loest bei Minute 1204 auf');
assert.strictEqual(evalCondition(offsetCond, { ...offsetCtx, nowMinute: 1203 }).pass, false);

// Polarnacht-Fall: sunriseMin fehlt -> kein Absturz, einfach nicht erfuellt.
const polarNightCtx = { ...ctx, sunriseMin: null };
assert.strictEqual(evalCondition({ kind: 'time', from: 'sunrise', to: '23:59' }, polarNightCtx).pass, false);

assert.strictEqual(conditionText({ kind: 'time', from: 'sunrise+15', to: '22:00' }),
  'Zeitfenster Sonnenaufgang +15 min–22:00');

// Same rule, window closed: now the first two conditions (UND-verknuepft) hold too.
const closed = evaluate(rule, { ...ctx, values: { ...ctx.values, 'd2:1:windowState': 'CLOSED' } });
assert.strictEqual(closed.fired, true);
assert.ok(!closed.trace.some((t) => t.verdict === 'DENIED'), 'alle Bedingungen erfuellt');

// Unreachable device: never read as "the value dropped to zero".
const unreach = evaluate({ ...rule, conditions: [rule.conditions[0]] },
  { ...ctx, unreach: { 'd1:1:actualTemperature': true } });
assert.strictEqual(unreach.fired, false);
assert.ok(unreach.trace.some((t) => /nicht erreichbar/.test(t.fact)));

// No trigger fired -> nothing is evaluated further.
const quiet = evaluate(rule, { ...ctx, prevMinute: 391, nowMinute: 392 });
assert.strictEqual(quiet.triggered, false);
assert.strictEqual(quiet.fired, false);

// Wrong weekday, right minute.
const sunday = evaluate(rule, { ...ctx, weekday: 0 });
assert.strictEqual(sunday.triggered, false, 'Wochentagsmuster schliesst Sonntag aus');

// A rule without conditions fires on the trigger alone.
const bare = evaluate({ ...rule, conditions: [] }, ctx);
assert.strictEqual(bare.fired, true);
assert.strictEqual(expressionOf({ conditions: [] }), 'ohne Bedingung');

// Astro trigger with offset.
const astroRule = { ...rule, triggers: [{ type: 'astro', event: 'sunrise', offsetMin: -30 }], conditions: [] };
assert.strictEqual(evaluate(astroRule, { ...ctx, prevMinute: 340, nowMinute: 342 }).fired, true,
  'Sonnenaufgang 371 minus 30 = 341 liegt im Fenster');
assert.strictEqual(evaluate(astroRule, { ...ctx, prevMinute: 350, nowMinute: 352 }).fired, false);

// Event trigger needs an actual change, not just a matching value.
const eventRule = { ...rule, triggers: [{ type: 'event', entityId: 'd2:1:windowState', to: 'OPEN' }], conditions: [] };
assert.strictEqual(evaluate(eventRule, { ...ctx, prevValues: { 'd2:1:windowState': 'CLOSED' } }).fired, true);
assert.strictEqual(evaluate(eventRule, { ...ctx, prevValues: { 'd2:1:windowState': 'OPEN' } }).fired, false,
  'unveraenderter Wert loest nicht aus');

// #50: a legacy event trigger with no `op` field must behave identically to
// before - plain string equality, edge-triggered on `to`.
const legacyEventTrigger = { type: 'event', entityId: 'd3:1:level', to: '20' };
assert.strictEqual(evalTrigger(legacyEventTrigger, { values: { 'd3:1:level': 20 }, prevValues: { 'd3:1:level': 10 } }, 0).fired,
  true, 'ohne op: gleich verhaelt sich wie zuvor');
assert.strictEqual(evalTrigger(legacyEventTrigger, { values: { 'd3:1:level': 20 }, prevValues: { 'd3:1:level': 20 } }, 0).fired,
  false, 'ohne op: unveraendert loest nicht aus');

// #50: relational operators fire once on the crossing, not on every poll
// while the value stays past the threshold.
const gtTrigger = { type: 'event', entityId: 'd3:1:level', op: '>', to: '20' };
const gtPolls = [18, 22, 25, 19]; // 18->22 crosses, 22->25 stays above, 25->19 falls back below
let prevValue = gtPolls[0];
const gtFires = [];
for (let i = 1; i < gtPolls.length; i++) {
  const now = gtPolls[i];
  gtFires.push(evalTrigger(gtTrigger, { values: { 'd3:1:level': now }, prevValues: { 'd3:1:level': prevValue } }, 0).fired);
  prevValue = now;
}
assert.deepStrictEqual(gtFires, [true, false, false], '> feuert nur einmal beim Ueberschreiten, nicht solange der Wert oben bleibt');

// #50: <= trigger.
const lteTrigger = { type: 'event', entityId: 'd3:1:level', op: '<=', to: '20' };
assert.strictEqual(evalTrigger(lteTrigger, { values: { 'd3:1:level': 20 }, prevValues: { 'd3:1:level': 25 } }, 0).fired,
  true, '<= feuert beim Unterschreiten/Erreichen der Schwelle');
assert.strictEqual(evalTrigger(lteTrigger, { values: { 'd3:1:level': 20 }, prevValues: { 'd3:1:level': 15 } }, 0).fired,
  false, '<= feuert nicht solange der Wert schon darunter/darauf war');
assert.strictEqual(evalTrigger(lteTrigger, { values: { 'd3:1:level': 15 }, prevValues: { 'd3:1:level': 20 } }, 0).fired,
  false, '<= feuert nicht wenn der Wert weiter faellt, waehrend die Bedingung schon vorher zutraf');

// #61: repeat: true turns a relational trigger level-triggered - it fires on
// every poll where the value is still above the threshold, not just the crossing.
const gtRepeatTrigger = { ...gtTrigger, repeat: true };
prevValue = gtPolls[0];
const gtRepeatFires = [];
for (let i = 1; i < gtPolls.length; i++) {
  const now = gtPolls[i];
  gtRepeatFires.push(evalTrigger(gtRepeatTrigger, { values: { 'd3:1:level': now }, prevValues: { 'd3:1:level': prevValue } }, 0).fired);
  prevValue = now;
}
assert.deepStrictEqual(gtRepeatFires, [true, true, false],
  '> mit repeat feuert auf jeder Pruefung solange der Wert oben bleibt');

// #61: repeat: true on op '=' fires every time the value equals the target,
// not just on the first change into it.
const eqRepeatTrigger = { type: 'event', entityId: 'd3:1:level', op: '=', to: '20', repeat: true };
assert.strictEqual(evalTrigger(eqRepeatTrigger, { values: { 'd3:1:level': 20 }, prevValues: { 'd3:1:level': 10 } }, 0).fired,
  true, 'repeat =: feuert beim ersten Erreichen');
assert.strictEqual(evalTrigger(eqRepeatTrigger, { values: { 'd3:1:level': 20 }, prevValues: { 'd3:1:level': 20 } }, 0).fired,
  true, 'repeat =: feuert weiter solange der Wert gleich bleibt');
assert.strictEqual(evalTrigger(eqRepeatTrigger, { values: { 'd3:1:level': 15 }, prevValues: { 'd3:1:level': 20 } }, 0).fired,
  false, 'repeat =: feuert nicht wenn der Wert nicht mehr passt');

// #61: no `repeat` field (or repeat: false) must behave byte-for-byte like
// the existing #50 tests above - explicit regression check.
const gtNoRepeatFires = [];
prevValue = gtPolls[0];
for (let i = 1; i < gtPolls.length; i++) {
  const now = gtPolls[i];
  gtNoRepeatFires.push(evalTrigger({ ...gtTrigger, repeat: false }, { values: { 'd3:1:level': now }, prevValues: { 'd3:1:level': prevValue } }, 0).fired);
  prevValue = now;
}
assert.deepStrictEqual(gtNoRepeatFires, gtFires, 'repeat: false verhaelt sich identisch zu ohne repeat-Feld');
assert.deepStrictEqual(gtFires, [true, false, false],
  'Regression: Ueberschreiten/oben-bleiben/zurueckfallen unveraendert nach der wasMatching-Umstellung');

// #startup: no prior history at all (plugin startup, or the very first
// observed value of a datapoint) forces wasMatching=false - an already-true
// comparison trigger fires immediately instead of waiting for a future crossing.
assert.strictEqual(evalTrigger(gtTrigger, { values: { 'd3:1:level': 25 }, prevValues: {} }, 0).fired,
  true, 'Start ohne Historie, Bedingung bereits erfuellt -> feuert sofort');
assert.strictEqual(evalTrigger(gtTrigger, { values: { 'd3:1:level': 15 }, prevValues: {} }, 0).fired,
  false, 'Start ohne Historie, Bedingung noch nicht erfuellt -> kein Spontan-Feuern');
assert.strictEqual(evalTrigger({ ...eqRepeatTrigger, repeat: false },
  { values: { 'd3:1:level': 20 }, prevValues: {} }, 0).fired,
  true, 'Start ohne Historie, Gleichheit bereits erfuellt -> feuert sofort');

// Ref-based trigger with NO history at all (prevValues: {}, not just a
// missing ref key) - fires immediately if already matching.
const refNoHistory = evalTrigger({
  type: 'event', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' }, op: '>',
  ref: { entityId: 'd1:1:setPointTemperature', dp: { kind: 'number' } },
}, { values: { 'd2:1:actualTemperature': 21, 'd1:1:setPointTemperature': 18 }, prevValues: {} }, 0);
assert.strictEqual(refNoHistory.fired, true, 'Ref-Trigger ohne jede Historie feuert, wenn die Bedingung bereits erfuellt ist');

// --- branches: WENN / WENN / SONST, first match wins ---
// This is the shape that makes a temperature band one rule instead of three
// that overwrite each other.
const cascade = {
  triggers: [{ type: 'time', at: '06:30', days: [2] }],
  branches: [
    { conditions: [{ group: 'A', kind: 'device', entityId: 'd1:1:actualTemperature', op: '<', value: '10' }],
      actions: [{ type: 'message', text: 'zu' }] },
    { conditions: [{ group: 'A', kind: 'device', entityId: 'd1:1:actualTemperature', op: '<', value: '20' }],
      actions: [{ type: 'message', text: 'halb' }] },
    { conditions: [], label: 'SONST', actions: [{ type: 'message', text: 'auf' }] },
  ],
};
const at = (t) => evaluate(cascade, { ...ctx, values: { 'd1:1:actualTemperature': t } });
assert.strictEqual(at(5).branchIndex, 0);
assert.strictEqual(at(5).actions[0].text, 'zu');
assert.strictEqual(at(15).branchIndex, 1, '15 faellt in den zweiten Zweig');
assert.strictEqual(at(15).actions[0].text, 'halb');
assert.strictEqual(at(25).branchIndex, 2, 'ab 20 greift SONST');
assert.strictEqual(at(25).actions[0].text, 'auf');
assert.strictEqual(at(9.9).actions[0].text, 'zu', 'die Grenze gehoert zum ersten passenden Zweig');

// Later branches are not evaluated at all once one matches - that is what makes
// the outcome unambiguous.
const chosen = at(5);
assert.ok(chosen.trace.some((t) => t.verdict === 'SKIP' && t.scope === 'Weitere Zweige'));
assert.ok(!chosen.trace.some((t) => t.scope.startsWith('WENN 2')), 'Zweig 2 wurde gar nicht geprueft');

// A rule whose branches all fail does nothing, and says so.
const noneMatch = evaluate({ ...cascade, branches: cascade.branches.slice(0, 2) },
  { ...ctx, values: { 'd1:1:actualTemperature': 30 } });
assert.strictEqual(noneMatch.fired, false);
assert.strictEqual(noneMatch.actions.length, 0);
assert.ok(noneMatch.trace.some((t) => t.text === 'kein Zweig trifft zu'));

// Old rules without branches still evaluate as one branch.
const legacy = evaluate({ triggers: cascade.triggers, conditions: [], actions: [{ type: 'message' }] }, ctx);
assert.strictEqual(legacy.fired, true);
assert.strictEqual(legacy.branchIndex, 0);

// --- variables ---
const varRule = { triggers: cascade.triggers, branches: [
  { conditions: [{ group: 'A', kind: 'variable', varId: 'v1', label: 'Urlaub', op: '=', value: 'true' }],
    actions: [{ type: 'message', text: 'urlaub' }] },
  { conditions: [], actions: [{ type: 'message', text: 'normal' }] }] };
assert.strictEqual(evaluate(varRule, { ...ctx, variables: { v1: true } }).actions[0].text, 'urlaub');
assert.strictEqual(evaluate(varRule, { ...ctx, variables: { v1: false } }).actions[0].text, 'normal');
// A deleted variable denies with a reason instead of quietly comparing nothing.
const gone = evaluate({ ...varRule, branches: [varRule.branches[0]] }, { ...ctx, variables: {} });
assert.strictEqual(gone.fired, false);
assert.ok(gone.trace.some((t) => /gibt es nicht mehr/.test(t.fact)));

// --- keypress trigger: a stateless momentary event, no crossed()/prevValue ---
const keypressRule = {
  triggers: [{ type: 'keypress', entityId: 'WANDTASTER:2:keypress', label: 'Wandtaster' }],
  conditions: [], actions: [{ type: 'message', text: 'gedrueckt' }],
};
assert.strictEqual(evaluate(keypressRule, { ...ctx,
  keypress: { entityId: 'WANDTASTER:2:keypress', channelEventType: DEFAULT_KEYPRESS_EVENTS[0] } }).fired,
  true, 'Standard-Ereignis loest aus');
assert.strictEqual(evaluate(keypressRule, { ...ctx, keypress: undefined }).fired, false,
  'kein Tastendruck in diesem Zyklus');
assert.strictEqual(evaluate(keypressRule, { ...ctx,
  keypress: { entityId: 'WANDTASTER:2:keypress', channelEventType: 'KEY_PRESS_LONG' } }).fired,
  false, 'nicht in der Standardliste, solange nicht explizit angegeben');
assert.strictEqual(evaluate({ ...keypressRule,
  triggers: [{ ...keypressRule.triggers[0], events: ['KEY_PRESS_LONG'] }] },
  { ...ctx, keypress: { entityId: 'WANDTASTER:2:keypress', channelEventType: 'KEY_PRESS_LONG' } }).fired,
  true, 'explizit gelistetes Ereignis loest aus');
assert.strictEqual(evaluate(keypressRule, { ...ctx,
  keypress: { entityId: 'ANDERES_GERAET:2:keypress', channelEventType: DEFAULT_KEYPRESS_EVENTS[0] } }).fired,
  false, 'Geraet stimmt nicht ueberein');
assert.strictEqual(evaluate(keypressRule, { ...ctx,
  keypress: { entityId: 'WANDTASTER:1:keypress', channelEventType: DEFAULT_KEYPRESS_EVENTS[0] } }).fired,
  false, 'Kanalindex stimmt nicht ueberein');

// --- AND-before-OR (#28): OR-separated runs of AND-connected conditions,
// each run evaluated as AND, runs OR'd together - standard precedence.
function fold(results, combines) {
  let orResult = false;
  let andResult = true;
  results.forEach((r, i) => {
    if (i === 0 || combines[i - 1] !== 'OR') {
      andResult = i === 0 ? r : (andResult && r);
    } else {
      orResult = orResult || andResult;
      andResult = r;
    }
  });
  return orResult || andResult;
}
const foldCases = [
  { results: [true, false, true], combines: ['AND', 'OR'], expect: true },     // (T UND F) ODER T = T
  { results: [true, false, false], combines: ['AND', 'OR'], expect: false },   // (T UND F) ODER F = F
  { results: [false, true, true], combines: ['OR', 'AND'], expect: true },     // F ODER (T UND T) = T
  { results: [false, true, false], combines: ['OR', 'AND'], expect: false },   // F ODER (T UND F) = F
  { results: [true, true, false], combines: ['AND', 'AND'], expect: false },   // T UND T UND F = F
  { results: [false, false, false], combines: ['OR', 'OR'], expect: false },   // F ODER F ODER F = F
  // Four-condition case from the plan: 1 OR 2 AND 3 OR 4 -> 1 OR (2 UND 3) OR 4.
  { results: [false, true, true, false], combines: ['OR', 'AND', 'OR'], expect: true },   // F ODER (T UND T) ODER F = T
  { results: [true, false, false, false], combines: ['OR', 'AND', 'OR'], expect: true },  // T ODER (F UND F) ODER F = T; old fold: (T ODER F) UND F ODER F = F
];
foldCases.forEach(({ results, combines, expect }, idx) => {
  const conditions = results.map((r, i) => ({
    kind: 'variable', varId: `v${i}`, op: '=', value: 'true',
    ...(i === 0 ? {} : { combine: combines[i - 1] }),
  }));
  const foldRule = { triggers: cascade.triggers,
    branches: [{ conditions, actions: [{ type: 'message', text: 'ja' }] },
               { conditions: [], actions: [{ type: 'message', text: 'nein' }] }] };
  const variables = {};
  results.forEach((r, i) => { variables[`v${i}`] = r; });
  const got = evaluate(foldRule, { ...ctx, variables }).actions[0].text === 'ja';
  assert.strictEqual(got, fold(results, combines), `Faltung Fall ${idx}`);
  assert.strictEqual(got, expect, `Faltung Fall ${idx} stimmt mit Handrechnung ueberein`);
});

// --- #28 screenshot case: "1 ODER 2 UND 3" evaluates as 1 ODER (2 UND 3),
// not the old strict left-to-right ((1 ODER 2) UND 3). Condition 1 is false,
// but (2 UND 3) is true -> the branch must still fire; the old fold would
// have computed ((F ODER cond2) UND cond3), which depends on condition 2.
const screenshotRule = { triggers: cascade.triggers,
  branches: [{ conditions: [
    { kind: 'variable', varId: 'v0', op: '=', value: 'true' },
    { combine: 'OR', kind: 'variable', varId: 'v1', op: '=', value: 'true' },
    { combine: 'AND', kind: 'variable', varId: 'v2', op: '=', value: 'true' },
  ], actions: [{ type: 'message', text: 'ja' }] },
             { conditions: [], actions: [{ type: 'message', text: 'nein' }] }] };
const screenshotVars = { v0: false, v1: true, v2: true };
const screenshotResult = evaluate(screenshotRule, { ...ctx, variables: screenshotVars });
assert.strictEqual(screenshotResult.actions[0].text, 'ja',
  '1 ODER 2 UND 3 mit 1=falsch, 2 UND 3=wahr -> Zweig greift (UND-vor-ODER)');

// --- expressionOfBranch(): exact text for a mixed AND/OR branch (parenthesized) ---
const mixedBranch = { conditions: [
  { kind: 'device', entityId: 'd1:1:actualTemperature', op: '<', value: '5', label: 'Temperatur' },
  { combine: 'OR', kind: 'device', entityId: 'd2:1:windowState', op: '=', value: 'OPEN', label: 'Tür' },
  { combine: 'AND', kind: 'device', entityId: 'd3:1:brightness', op: '=', value: 'HELL', label: 'Licht' },
] };
assert.strictEqual(expressionOfBranch(mixedBranch), 'Temperatur < 5 ODER (Tür = OPEN UND Licht = HELL)');

// --- expressionOfBranch(): pure-OR chain stays flat text, no parentheses ---
const pureOrBranch = { conditions: [
  { kind: 'device', entityId: 'd1:1:actualTemperature', op: '<', value: '5', label: 'Temperatur' },
  { combine: 'OR', kind: 'device', entityId: 'd2:1:windowState', op: '=', value: 'OPEN', label: 'Tür' },
  { combine: 'OR', kind: 'device', entityId: 'd3:1:brightness', op: '=', value: 'HELL', label: 'Licht' },
] };
assert.strictEqual(expressionOfBranch(pureOrBranch), 'Temperatur < 5 ODER Tür = OPEN ODER Licht = HELL');

// --- expressionOfBranch(): pure-AND chain stays flat text, no parentheses ---
const pureAndBranch = { conditions: [
  { kind: 'device', entityId: 'd1:1:actualTemperature', op: '<', value: '5', label: 'Temperatur' },
  { combine: 'AND', kind: 'device', entityId: 'd2:1:windowState', op: '=', value: 'OPEN', label: 'Tür' },
] };
assert.strictEqual(expressionOfBranch(pureAndBranch), 'Temperatur < 5 UND Tür = OPEN');

// --- evalTrigger(): the five interval-trigger modes ---
const dailyCtx = { ...ctx, prevMinute: 389, nowMinute: 391, weekday: 2 };

// interval
assert.strictEqual(evalTrigger({ type: 'time', mode: 'interval', everyMin: 30 }, dailyCtx, 0).fired, true);
assert.strictEqual(evalTrigger({ type: 'time', mode: 'interval', everyMin: 30 }, { ...dailyCtx, prevMinute: 391, nowMinute: 395 }, 0).fired, false);

// once: matching date fires, mismatched date denies, and it stays suppressed once fired
const onceTrigger = { type: 'time', mode: 'once', date: '2026-03-15', at: '06:30' };
const onceCtxToday = { ...dailyCtx, year: 2026, month: 3, day: 15, onceFired: new Set() };
assert.strictEqual(evalTrigger(onceTrigger, onceCtxToday, 0, 'rule-once').fired, true, 'Datum trifft, Zeitfenster trifft');
assert.strictEqual(evalTrigger(onceTrigger, { ...onceCtxToday, day: 16 }, 0, 'rule-once').fired, false, 'Datums-Mismatch verweigert');
const suppressed = evalTrigger(onceTrigger, { ...onceCtxToday, onceFired: new Set(['rule-once:0']) }, 0, 'rule-once');
assert.strictEqual(suppressed.fired, false, 'nach dem Feuern gesperrt');
assert.ok(/bereits ausgelöst/.test(suppressed.fact));

// yearly: matching month/day fires, wrong day denies
const yearlyTrigger = { type: 'time', mode: 'yearly', month: 3, day: 15, at: '06:30' };
assert.strictEqual(evalTrigger(yearlyTrigger, { ...dailyCtx, month: 3, day: 15 }, 0).fired, true);
assert.strictEqual(evalTrigger(yearlyTrigger, { ...dailyCtx, month: 3, day: 16 }, 0).fired, false, 'Datums-Mismatch verweigert');

// daily (default, unchanged) still works via evalTrigger directly
assert.strictEqual(evalTrigger({ type: 'time', at: '06:30', days: [1, 2, 3, 4, 5] }, dailyCtx, 0).fired, true);

// --- evaluate() surfaces firedTriggerIndexes for once-mode bookkeeping ---
const onceRule = { id: 'rule-once', triggers: [onceTrigger], conditions: [], actions: [{ type: 'message', text: 'x' }] };
const onceResult = evaluate(onceRule, onceCtxToday);
assert.deepStrictEqual(onceResult.firedTriggerIndexes, [0]);

// --- db round trip: markOnceFired / onceFiredKeys, and deleteRule cleans up ---
const onceStore = new RuleStore({ db: openDb(':memory:') });
const savedOnce = onceStore.save({ id: 'r-once', name: 'Einmalig', enabled: true,
  triggers: [onceTrigger], branches: [{ conditions: [], actions: [{ type: 'message', text: 'x' }] }] });
assert.strictEqual(onceStore.onceFiredKeys().has(`${savedOnce.id}:0`), false, 'noch nicht ausgeloest');
onceStore.markOnceFired(savedOnce.id, 0);
assert.strictEqual(onceStore.onceFiredKeys().has(`${savedOnce.id}:0`), true, 'als ausgeloest markiert');
onceStore.delete(savedOnce.id);
assert.strictEqual(onceStore.onceFiredKeys().has(`${savedOnce.id}:0`), false, 'delete raeumt once_fired mit auf');

// --- #18: time profiles resolved live via ctx.timeProfiles, never cached ---

// Missing profile -> denied with the "gelöscht" text, not a crash.
const missingProfileTrigger = { type: 'time', profileId: 'p-missing' };
const missingResult = evalTrigger(missingProfileTrigger, { ...dailyCtx, timeProfiles: {} }, 0, 'rule-profile');
assert.strictEqual(missingResult.fired, false);
assert.ok(/gelöscht/.test(missingResult.fact), 'meldet ein geloeschtes Zeitprofil');

// Each of the three supported modes resolves correctly when sourced from a
// profile - the trigger itself carries only { type, profileId }.
const profileTrigger = { type: 'time', profileId: 'p1' };
assert.strictEqual(evalTrigger(profileTrigger,
  { ...dailyCtx, timeProfiles: { p1: { mode: 'daily', at: '06:30', days: [1, 2, 3, 4, 5] } } }, 0).fired,
  true, 'taegliches Profil loest aus');
assert.strictEqual(evalTrigger(profileTrigger,
  { ...dailyCtx, timeProfiles: { p1: { mode: 'interval', everyMin: 30 } } }, 0).fired,
  true, 'Intervall-Profil loest aus');
assert.strictEqual(evalTrigger(profileTrigger,
  { ...dailyCtx, month: 3, day: 15, timeProfiles: { p1: { mode: 'yearly', month: 3, day: 15, at: '06:30' } } }, 0).fired,
  true, 'jaehrliches Profil loest aus');
assert.strictEqual(evalTrigger(profileTrigger,
  { ...dailyCtx, month: 3, day: 16, timeProfiles: { p1: { mode: 'yearly', month: 3, day: 15, at: '06:30' } } }, 0).fired,
  false, 'jaehrliches Profil verweigert am falschen Tag');

// The actual live-reference proof: the SAME profileId-backed trigger, called
// TWICE, with two DIFFERENT ctx.timeProfiles maps - the outcome must differ.
// That is what makes this "live", not a snapshot copied onto the trigger.
const liveA = evalTrigger(profileTrigger,
  { ...dailyCtx, timeProfiles: { p1: { mode: 'daily', at: '06:30', days: [1, 2, 3, 4, 5] } } }, 0);
const liveB = evalTrigger(profileTrigger,
  { ...dailyCtx, timeProfiles: { p1: { mode: 'daily', at: '06:30', days: [3] } } }, 0);
assert.strictEqual(liveA.fired, true, 'Dienstag ist im urspruenglichen Wochentagsmuster enthalten');
assert.strictEqual(liveB.fired, false, 'nach der Profil-Aenderung ist Dienstag nicht mehr enthalten');
assert.notStrictEqual(liveA.fired, liveB.fired,
  'derselbe Trigger liest bei jedem Aufruf das aktuelle Profil, kein Schnappschuss');

// --- #30: monthMatches() - "every N months", counted from January ---
for (let m = 1; m <= 12; m++) assert.strictEqual(monthMatches(1, m), true, `Intervall 1: jeder Monat (${m}) passt`);
assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].filter((m) => monthMatches(2, m)),
  [1, 3, 5, 7, 9, 11], 'Intervall 2: jeder zweite Monat ab Januar');
assert.deepStrictEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].filter((m) => monthMatches(3, m)),
  [1, 4, 7, 10], 'Intervall 3: jeder dritte Monat ab Januar');
assert.strictEqual(monthMatches(2, 11), true, 'Monat 11 ist bei Intervall 2 ein Vielfaches');
assert.strictEqual(monthMatches(2, 12), false, 'Monat 12 ist bei Intervall 2 kein Vielfaches - Jahresgrenze aendert nichts');

// --- #30: nthWeekdayOfMonth() - "2nd Tuesday", and "last Friday" in both a
// short month and a long month, proving "last" lands on the real last
// occurrence rather than a hardcoded day-29/30/31 guess ---
assert.strictEqual(nthWeekdayOfMonth(2026, 9, 2, 2), 8, '2. Dienstag im September 2026 ist der 8.');
assert.strictEqual(nthWeekdayOfMonth(2026, 2, 5, 5), 27, 'letzter Freitag im Februar 2026 (28 Tage) ist der 27.');
assert.strictEqual(nthWeekdayOfMonth(2026, 1, 5, 5), 30, 'letzter Freitag im Januar 2026 (31 Tage) ist der 30., nicht der 31.');
assert.strictEqual(nthWeekdayOfMonth(2026, 2, 0, 5), 22, 'letzter Sonntag im Februar 2026 ist der 22.');

// --- #30: evalTimeMode for mode:'monthly', resolved live via a Zeitprofil,
// mirroring the daily/interval/yearly-via-profile tests above ---
const monthlyDateProfile = { mode: 'monthly', everyMonth: 2, dayMode: 'date', day: 15, at: '06:30' };
assert.strictEqual(evalTrigger({ type: 'time', profileId: 'pm' },
  { ...dailyCtx, year: 2026, month: 3, day: 15, timeProfiles: { pm: monthlyDateProfile } }, 0).fired,
  true, 'monatliches Profil (Tag 15, alle 2 Monate) trifft im Maerz');
assert.strictEqual(evalTrigger({ type: 'time', profileId: 'pm' },
  { ...dailyCtx, year: 2026, month: 4, day: 15, timeProfiles: { pm: monthlyDateProfile } }, 0).fired,
  false, 'April ist bei Intervall 2 kein Vielfaches ab Januar');
assert.strictEqual(evalTrigger({ type: 'time', profileId: 'pm' },
  { ...dailyCtx, year: 2026, month: 3, day: 16, timeProfiles: { pm: monthlyDateProfile } }, 0).fired,
  false, 'falscher Tag im richtigen Monat verweigert');

const monthlyWeekdayProfile = { mode: 'monthly', everyMonth: 1, dayMode: 'nthWeekday', ordinal: 5, weekday: 5, at: '06:30' };
assert.strictEqual(evalTrigger({ type: 'time', profileId: 'pw' },
  { ...dailyCtx, year: 2026, month: 2, day: 27, timeProfiles: { pw: monthlyWeekdayProfile } }, 0).fired,
  true, 'letzter Freitag im Februar 2026 (27.) trifft');
assert.strictEqual(evalTrigger({ type: 'time', profileId: 'pw' },
  { ...dailyCtx, year: 2026, month: 2, day: 20, timeProfiles: { pw: monthlyWeekdayProfile } }, 0).fired,
  false, 'ein frueherer Freitag im selben Monat trifft nicht - nur der letzte zaehlt');

// --- evalCondition(): kind 'calendarEvent' (#14) ---
const vacation = { id: 'cal-1', name: 'Urlaub', category: '', startDate: '2026-10-12', endDate: '2026-10-19', source: 'manual' };
const calCtx = { year: 2026, month: 10, day: 15, calendarEvents: { 'cal-1': vacation } };
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1' }, calCtx, '1').pass, true,
  'ein Tag mitten im Zeitraum trifft zu');
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1' }, { ...calCtx, day: 12 }, '1').pass, true,
  'Startdatum zaehlt mit (inklusiv)');
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1' }, { ...calCtx, day: 19 }, '1').pass, true,
  'Enddatum zaehlt mit (inklusiv)');
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1' }, { ...calCtx, day: 11 }, '1').pass, false,
  'ein Tag davor trifft nicht zu');
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1' }, { ...calCtx, day: 20 }, '1').pass, false,
  'ein Tag danach trifft nicht zu');
const missingEvent = evalCondition({ kind: 'calendarEvent', eventId: 'nicht-da' }, calCtx, '1');
assert.strictEqual(missingEvent.pass, false, 'ein geloeschter Eintrag verweigert statt zu werfen');
assert.strictEqual(missingEvent.fact, 'Kalendereintrag wurde gelöscht');

// check: 'notToday'
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1', check: 'notToday' }, calCtx, '1').pass, false,
  'notToday: innerhalb des Zeitraums trifft nicht zu');
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1', check: 'notToday' }, { ...calCtx, day: 20 }, '1').pass, true,
  'notToday: ausserhalb des Zeitraums trifft zu');

// check: 'tomorrow'
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1', check: 'tomorrow' }, { ...calCtx, day: 11 }, '1').pass, true,
  'tomorrow: morgen ist Startdatum (inklusiv)');
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1', check: 'tomorrow' }, { ...calCtx, day: 18 }, '1').pass, true,
  'tomorrow: morgen ist Enddatum (inklusiv)');
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1', check: 'tomorrow' }, { ...calCtx, day: 19 }, '1').pass, false,
  'tomorrow: morgen liegt einen Tag ausserhalb');

// check: 'notTomorrow'
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1', check: 'notTomorrow' }, { ...calCtx, day: 11 }, '1').pass, false,
  'notTomorrow: Inverse von tomorrow (Startdatum)');
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1', check: 'notTomorrow' }, { ...calCtx, day: 18 }, '1').pass, false,
  'notTomorrow: Inverse von tomorrow (Enddatum)');
assert.strictEqual(evalCondition({ kind: 'calendarEvent', eventId: 'cal-1', check: 'notTomorrow' }, { ...calCtx, day: 19 }, '1').pass, true,
  'notTomorrow: Inverse von tomorrow (ausserhalb)');

// negation on missing event must not flip the error state
const missingEventNegated = evalCondition({ kind: 'calendarEvent', eventId: 'nicht-da', check: 'notToday' }, calCtx, '1');
assert.strictEqual(missingEventNegated.pass, false, 'geloeschter Eintrag bleibt false auch bei Negation');
assert.strictEqual(missingEventNegated.fact, 'Kalendereintrag wurde gelöscht');

// backward compatibility: no .check field behaves like check: 'today'
assert.strictEqual(
  evalCondition({ kind: 'calendarEvent', eventId: 'cal-1' }, calCtx, '1').pass,
  evalCondition({ kind: 'calendarEvent', eventId: 'cal-1', check: 'today' }, calCtx, '1').pass,
  'ohne .check verhaelt es sich wie check: today'
);

// conditionText(): negierter/morgen-Fall
assert.strictEqual(conditionText({ kind: 'calendarEvent', label: 'Urlaub', check: 'notTomorrow' }),
  'Kalender-Ereignis Urlaub ist morgen NICHT aktiv');

// --- evalCondition(): kind 'sunPosition' ---
const sunCtx = { sunElevationDeg: 25.4, sunAzimuthDeg: 187.2 };
const sunOk = evalCondition({ kind: 'sunPosition', field: 'elevation', op: '>=', value: 20 }, sunCtx, '1');
assert.strictEqual(sunOk.pass, true, 'Sonnenhoehe ueber Schwelle trifft zu');
assert.strictEqual(sunOk.fact, 'berechnet 25,4°');
const sunAz = evalCondition({ kind: 'sunPosition', field: 'azimuth', op: '<', value: 180 }, sunCtx, '1');
assert.strictEqual(sunAz.pass, false, 'Azimut 187.2 ist nicht kleiner als 180');
const sunMissing = evalCondition({ kind: 'sunPosition', field: 'elevation', op: '>=', value: 20 }, {}, '1');
assert.strictEqual(sunMissing.pass, false, 'ohne Standort kein Treffer');
assert.strictEqual(sunMissing.fact, 'kein Standort eingestellt');

// --- evalCondition(): kind 'holiday', check 'bridgeTomorrow' (#62) ---
// 2026-01-06 (Epiphany) is a Tuesday in DE-BY, so 2026-01-05 (Monday) is a bridge day.
const bridgeCtx = { year: 2026, month: 1, day: 4, holidayRegion: 'DE-BY' };
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'bridgeTomorrow' }, bridgeCtx, '1').pass, true,
  'morgen (2026-01-05) ist ein Brueckentag');
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'bridgeTomorrow' }, { ...bridgeCtx, day: 11 }, '1').pass, false,
  'morgen (2026-01-12) ist kein Brueckentag');

// --- evalCondition(): kind 'holiday', includeChristmasEveAndNewYearsEve (#66) ---
// 24./31.12. sind in DE/AT/CH kein gesetzlicher Feiertag - ohne die Option
// bleibt das so, egal welche Region eingestellt ist.
const xmasEveCtx = { year: 2026, month: 12, day: 24, holidayRegion: 'DE-BY' };
const nyeCtx = { year: 2026, month: 12, day: 31, holidayRegion: 'DE-BY' };
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'today' }, xmasEveCtx, '1').pass, false,
  'Heiligabend ist ohne die Option kein Feiertag');
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'today' }, nyeCtx, '1').pass, false,
  'Silvester ist ohne die Option kein Feiertag');
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'today' },
  { ...xmasEveCtx, holidayIncludeChristmasEveAndNewYearsEve: true, holidayRegion: '' }, '1').pass, true,
  'mit der Option ist Heiligabend ein Feiertag, unabhaengig von der Region');
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'today' },
  { ...nyeCtx, holidayIncludeChristmasEveAndNewYearsEve: true, holidayRegion: '' }, '1').pass, true,
  'mit der Option ist Silvester ein Feiertag, unabhaengig von der Region');
// 'tomorrow' respects the option too; 'bridge'/'bridgeTomorrow' stay untouched.
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'tomorrow' },
  { ...xmasEveCtx, day: 23, holidayIncludeChristmasEveAndNewYearsEve: true }, '1').pass, true,
  'mit der Option ist "morgen" Heiligabend true');
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'bridge' },
  { ...xmasEveCtx, holidayIncludeChristmasEveAndNewYearsEve: true }, '1').pass, false,
  'die Option aendert nichts an der Brueckentag-Logik');
// isHoliday() selbst bleibt von der Option komplett unberuehrt.
assert.strictEqual(holidays.isHoliday({ year: 2026, month: 12, day: 24 }, 'DE-BY'), false);
assert.strictEqual(holidays.isHoliday({ year: 2026, month: 12, day: 31 }, 'DE-BY'), false);

// --- evalCondition(): kind 'holiday', negated checks (#80) ---
// notToday: 2026-01-01 (Neujahr) ist Feiertag -> notToday false; 2026-01-02 ist keiner -> notToday true.
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'notToday' },
  { year: 2026, month: 1, day: 1, holidayRegion: 'DE-BY' }, '1').pass, false,
  'Neujahr ist Feiertag, also ist "notToday" false');
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'notToday' },
  { year: 2026, month: 1, day: 2, holidayRegion: 'DE-BY' }, '1').pass, true,
  '2.1. ist kein Feiertag, also ist "notToday" true');
// notTomorrow: 31.12.2025 -> morgen ist Neujahr (Feiertag) -> notTomorrow false;
// 1.1.2026 -> morgen (2.1.) ist keiner -> notTomorrow true.
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'notTomorrow' },
  { year: 2025, month: 12, day: 31, holidayRegion: 'DE-BY' }, '1').pass, false,
  'morgen ist Neujahr, also ist "notTomorrow" false');
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'notTomorrow' },
  { year: 2026, month: 1, day: 1, holidayRegion: 'DE-BY' }, '1').pass, true,
  'morgen (2.1.) ist kein Feiertag, also ist "notTomorrow" true');
// notBridge: 2026-01-05 (Montag vor Heilige Drei Koenige) ist Brueckentag -> notBridge false;
// 2026-01-07 (Mittwoch) ist keiner -> notBridge true.
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'notBridge' },
  { year: 2026, month: 1, day: 5, holidayRegion: 'DE-BY' }, '1').pass, false,
  '5.1. ist Brueckentag, also ist "notBridge" false');
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'notBridge' },
  { year: 2026, month: 1, day: 7, holidayRegion: 'DE-BY' }, '1').pass, true,
  '7.1. ist kein Brueckentag, also ist "notBridge" true');
// notBridgeTomorrow: wiederverwendet bridgeCtx von oben (#62).
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'notBridgeTomorrow' }, bridgeCtx, '1').pass, false,
  'morgen (2026-01-05) ist Brueckentag, also ist "notBridgeTomorrow" false');
assert.strictEqual(evalCondition({ kind: 'holiday', check: 'notBridgeTomorrow' }, { ...bridgeCtx, day: 11 }, '1').pass, true,
  'morgen (2026-01-12) ist kein Brueckentag, also ist "notBridgeTomorrow" true');

// --- conditionText(): negated holiday labels (#80) ---
assert.strictEqual(conditionText({ kind: 'holiday', check: 'notToday' }), 'ist heute KEIN Feiertag');
assert.strictEqual(conditionText({ kind: 'holiday', check: 'notBridgeTomorrow' }), 'ist morgen KEIN Brückentag');

// --- seasonOf() (#72) - default meteorological boundaries ---
// month is 1-12 (matching ctx.month); Feb 28/29 has no day-resolution here,
// seasonOf() only ever sees a month number, so "Feb 28" just means month=2.
assert.strictEqual(seasonOf(2), 'winter', 'Februar faellt noch in den Winter');
assert.strictEqual(seasonOf(3), 'spring', 'Maerz ist Fruehlingsbeginn');
assert.strictEqual(seasonOf(5), 'spring', 'Mai ist noch Fruehling');
assert.strictEqual(seasonOf(6), 'summer', 'Juni ist Sommerbeginn');
assert.strictEqual(seasonOf(8), 'summer', 'August ist noch Sommer');
assert.strictEqual(seasonOf(9), 'autumn', 'September ist Herbstbeginn');
assert.strictEqual(seasonOf(11), 'autumn', 'November ist noch Herbst');
assert.strictEqual(seasonOf(12), 'winter', 'Dezember ist Winterbeginn');
assert.strictEqual(seasonOf(1), 'winter', 'Januar faellt in den (vorjaehrigen) Winter');

// --- seasonOf() mit eigenen Monatsgrenzen ---
const customStarts = { springStartMonth: 4, summerStartMonth: 7, autumnStartMonth: 10, winterStartMonth: 1 };
assert.strictEqual(seasonOf(3, customStarts), 'winter', 'eigene Grenze: Maerz ist noch Winter');
assert.strictEqual(seasonOf(4, customStarts), 'spring', 'eigene Grenze: April ist Fruehlingsbeginn');
assert.strictEqual(seasonOf(7, customStarts), 'summer', 'eigene Grenze: Juli ist Sommerbeginn');
assert.strictEqual(seasonOf(10, customStarts), 'autumn', 'eigene Grenze: Oktober ist Herbstbeginn');

// --- evalCondition()/conditionText(): kind 'season' (#72) ---
assert.strictEqual(conditionText({ kind: 'season', season: 'summer' }), 'Jahreszeit ist Sommer');
const summerCtx = { month: 7 };
assert.strictEqual(evalCondition({ kind: 'season', season: 'summer' }, summerCtx, '1').pass, true,
  'Juli ist Sommer, Bedingung trifft zu');
assert.strictEqual(evalCondition({ kind: 'season', season: 'winter' }, summerCtx, '1').pass, false,
  'Juli ist kein Winter, Bedingung trifft nicht zu');

// --- .ref: value-vs-value comparison for device/variable conditions and event
// triggers (step 2). The literal-comparison path above (cond.value/trigger.to)
// is deliberately untouched - every `.ref` check is an `if (cond.ref) {...}`
// guard that only runs when `.ref` is present, so nothing above this changes.

const refCtx = {
  values: {
    'd1:1:setPointTemperature': 21, 'd2:1:actualTemperature': 21,
    'd3:1:actualTemperature': 25,
    'd4:1:isOpen': true,
    'var:x:0:value': 21,
  },
};

// 1. evalCondition() kind:'device' with .ref - passing and failing cases,
// same dp.kind on both sides.
const refPass = evalCondition({
  kind: 'device', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' },
  op: '>=', ref: { entityId: 'd1:1:setPointTemperature', dp: { kind: 'number' }, label: 'Soll' },
}, refCtx, '1');
assert.strictEqual(refPass.pass, true, 'Ist-Temperatur (21) >= Soll-Temperatur (21) trifft zu');
const refFail = evalCondition({
  kind: 'device', entityId: 'd1:1:setPointTemperature', dp: { kind: 'number' },
  op: '>', ref: { entityId: 'd3:1:actualTemperature', dp: { kind: 'number' }, label: 'Ist' },
}, refCtx, '1');
assert.strictEqual(refFail.pass, false, 'Soll (21) ist nicht groesser als Ist (25)');

// 2. .ref pointing at a synthesized variable row ('var:x:0:value') - proves
// step 1's unification (variable values reachable via ctx.values like device
// datapoints) needs no special-casing here: a ref just reads ctx.values.
const refToVariable = evalCondition({
  kind: 'device', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' },
  op: '=', ref: { entityId: 'var:x:0:value', dp: { kind: 'number' }, label: 'Variable x' },
}, refCtx, '1');
assert.strictEqual(refToVariable.pass, true, 'ref auf eine Variable funktioniert wie ref auf ein Geraet');

// 3. mismatched dp.kind on both sides via .ref.
const refKindMismatch = evalCondition({
  kind: 'device', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' },
  op: '=', ref: { entityId: 'd4:1:isOpen', dp: { kind: 'boolean' }, label: 'Offen' },
}, refCtx, '1');
assert.strictEqual(refKindMismatch.pass, false);
assert.strictEqual(refKindMismatch.fact, 'Werttypen nicht vergleichbar');

// 4. .ref pointing at a ctx.values key that's simply not present.
const refMissing = evalCondition({
  kind: 'device', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' },
  op: '=', ref: { entityId: 'd9:1:nichtDa', dp: { kind: 'number' }, label: 'Fehlt' },
}, refCtx, '1');
assert.strictEqual(refMissing.pass, false);
assert.strictEqual(refMissing.fact, 'Vergleichswert nicht vorhanden');

// evalCondition() kind:'variable' with .ref - same three cases.
const refVarCtx = { variables: { v1: 21 }, values: refCtx.values };
const refVarPass = evalCondition({
  kind: 'variable', varId: 'v1', varType: 'number', op: '<=',
  ref: { entityId: 'd1:1:setPointTemperature', dp: { kind: 'number' }, label: 'Soll' },
}, refVarCtx, '1');
assert.strictEqual(refVarPass.pass, true, 'Variable v1 (21) <= Soll (21) trifft zu');
const refVarKindMismatch = evalCondition({
  kind: 'variable', varId: 'v1', varType: 'number', op: '=',
  ref: { entityId: 'd4:1:isOpen', dp: { kind: 'boolean' }, label: 'Offen' },
}, refVarCtx, '1');
assert.strictEqual(refVarKindMismatch.pass, false);
assert.strictEqual(refVarKindMismatch.fact, 'Werttypen nicht vergleichbar');
const refVarMissing = evalCondition({
  kind: 'variable', varId: 'v1', varType: 'number', op: '=',
  ref: { entityId: 'd9:1:nichtDa', dp: { kind: 'number' }, label: 'Fehlt' },
}, refVarCtx, '1');
assert.strictEqual(refVarMissing.pass, false);
assert.strictEqual(refVarMissing.fact, 'Vergleichswert nicht vorhanden');

// 5. evalTrigger() type:'event' with .ref - passing, mismatched-type, undefined-target,
// plus repeat-mode/edge-detection with a live-changing referenced value.
const refTriggerCtx = {
  values: { 'd2:1:actualTemperature': 21, 'd1:1:setPointTemperature': 21, 'd4:1:isOpen': true },
  // #93: the reference's own previous value is needed too now - setpoint is
  // unchanged at 21 here, only the left-hand value (15 -> 21) moves.
  prevValues: { 'd2:1:actualTemperature': 15, 'd1:1:setPointTemperature': 21 },
};
const refTriggerPass = evalTrigger({
  type: 'event', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' }, op: '>=',
  ref: { entityId: 'd1:1:setPointTemperature', dp: { kind: 'number' }, label: 'Soll' },
}, refTriggerCtx, 0);
assert.strictEqual(refTriggerPass.fired, true, 'Ist steigt ueber Soll: feuert beim Ueberschreiten');

const refTriggerKindMismatch = evalTrigger({
  type: 'event', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' }, op: '=',
  ref: { entityId: 'd4:1:isOpen', dp: { kind: 'boolean' }, label: 'Offen' },
}, refTriggerCtx, 0);
assert.strictEqual(refTriggerKindMismatch.fired, false);
assert.strictEqual(refTriggerKindMismatch.fact, 'Werttypen nicht vergleichbar');

// Referenced datapoint has no value at all -> falls back to this branch's
// "no target" handling, but a ref trigger never fires without its reference (M3).
const refTriggerUndefinedTarget = evalTrigger({
  type: 'event', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' }, op: '=',
  ref: { entityId: 'd9:1:nichtDa', dp: { kind: 'number' }, label: 'Fehlt' },
}, refTriggerCtx, 0);
assert.strictEqual(refTriggerUndefinedTarget.fired, false, 'ref ohne Vergleichswert feuert nie (M3)');
assert.strictEqual(refTriggerUndefinedTarget.fact, 'Vergleichswert nicht vorhanden');

// repeat/edge-detection with a live-changing reference: mirrors the existing
// gtTrigger/gtRepeatTrigger tests above, just reading `to` from ctx.values
// via .ref instead of a stored literal.
const refPolls = [18, 22, 25, 19]; // reference target stays fixed at 20
const refTargetKey = 'd1:1:setPointTemperature';
const refEdgeTrigger = {
  type: 'event', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' }, op: '>',
  ref: { entityId: 'd1:1:setPointTemperature', dp: { kind: 'number' } },
};
let refPrev = refPolls[0];
const refEdgeFires = [];
for (let i = 1; i < refPolls.length; i++) {
  const now = refPolls[i];
  refEdgeFires.push(evalTrigger(refEdgeTrigger,
    { values: { 'd2:1:actualTemperature': now, [refTargetKey]: 20 }, prevValues: { 'd2:1:actualTemperature': refPrev, [refTargetKey]: 20 } }, 0).fired);
  refPrev = now;
}
assert.deepStrictEqual(refEdgeFires, [true, false, false], 'ref-Trigger ohne repeat feuert nur beim Ueberschreiten');

const refRepeatTrigger = { ...refEdgeTrigger, repeat: true };
refPrev = refPolls[0];
const refRepeatFires = [];
for (let i = 1; i < refPolls.length; i++) {
  const now = refPolls[i];
  refRepeatFires.push(evalTrigger(refRepeatTrigger,
    { values: { 'd2:1:actualTemperature': now, [refTargetKey]: 20 }, prevValues: { 'd2:1:actualTemperature': refPrev, [refTargetKey]: 20 } }, 0).fired);
  refPrev = now;
}
assert.deepStrictEqual(refRepeatFires, [true, true, false], 'ref-Trigger mit repeat feuert solange der Wert oben bleibt');

// #93 bug fix: left-hand value constant while only the REFERENCED value
// moves the relationship from false to true - before the fix, `beforeTo`
// did not exist, so this could never be detected as a crossing no matter
// how much the reference changed (this is the exact WiGa-Fenster failure
// mode). This test fails against the pre-fix code and passes after it.
const refOnlyMovesTrigger = {
  type: 'event', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' }, op: '>',
  ref: { entityId: 'd1:1:setPointTemperature', dp: { kind: 'number' } },
};
const refOnlyMovesFired = evalTrigger(refOnlyMovesTrigger, {
  values: { 'd2:1:actualTemperature': 21, 'd1:1:setPointTemperature': 20 },
  prevValues: { 'd2:1:actualTemperature': 21, 'd1:1:setPointTemperature': 22 },
}, 0).fired;
assert.strictEqual(refOnlyMovesFired, true,
  '#93: Ist bleibt konstant (21), Soll faellt von 22 auf 20 -> "Ist > Soll" wird neu wahr');

// Same shape, but the relationship was ALREADY true before the reference
// moved - must not re-fire (repeat: false is edge-triggered, not level).
const refOnlyMovesButAlreadyTrueFired = evalTrigger(refOnlyMovesTrigger, {
  values: { 'd2:1:actualTemperature': 21, 'd1:1:setPointTemperature': 20 },
  prevValues: { 'd2:1:actualTemperature': 21, 'd1:1:setPointTemperature': 18 },
}, 0).fired;
assert.strictEqual(refOnlyMovesButAlreadyTrueFired, false,
  '#93: Ist (21) war schon vorher groesser als Soll (18) - keine neue Ueberschreitung');

// Same fix, `=` operator: left-hand value constant, reference newly moves TO
// match it - the old left-only `changed` flag used to miss this too.
const refEqOnlyMovesTrigger = {
  type: 'event', entityId: 'd2:1:actualTemperature', dp: { kind: 'number' }, op: '=',
  ref: { entityId: 'd1:1:setPointTemperature', dp: { kind: 'number' } },
};
const refEqOnlyMovesFired = evalTrigger(refEqOnlyMovesTrigger, {
  values: { 'd2:1:actualTemperature': 21, 'd1:1:setPointTemperature': 21 },
  prevValues: { 'd2:1:actualTemperature': 21, 'd1:1:setPointTemperature': 19 },
}, 0).fired;
assert.strictEqual(refEqOnlyMovesFired, true,
  '#93: Ist bleibt bei 21, Soll wechselt von 19 auf 21 -> Gleichheit wird neu erreicht');

// 6. conditionText() for .ref-mode device and variable conditions - renders
// the reference's label, not a literal value.
assert.strictEqual(conditionText({
  kind: 'device', entityId: 'd2:1:actualTemperature', label: 'Ist', op: '>=',
  ref: { entityId: 'd1:1:setPointTemperature', label: 'Soll' },
}), 'Ist >= Soll');
assert.strictEqual(conditionText({
  kind: 'variable', varId: 'v1', label: 'Zaehler', op: '<',
  ref: { entityId: 'd1:1:setPointTemperature', label: 'Soll' },
}), 'Variable Zaehler < Soll');

// 7. Regression: an existing literal-based test case from above, re-asserted
// unchanged - the old literal-comparison path (cond.value/trigger.to, no
// .ref) was deliberately left untouched by all of the above.
assert.strictEqual(compare(18.4, '<', '20'), true, 'Regression: literale compare() unveraendert');
assert.deepStrictEqual(gtFires, [true, false, false], 'Regression: literale > -Trigger-Sequenz unveraendert');

// --- nested condition groups (#PART1) ---------------------------------------

// 8. evalConditionList() recursive fold: a group nested one level down still
// honours AND-before-OR inside itself, and its pass value folds into the
// outer list exactly like a leaf's pass value.
const groupPassCond = { kind: 'device', entityId: 'd1:1:actualTemperature', op: '<', value: '20' };
const groupFailCond = { combine: 'OR', kind: 'device', entityId: 'd2:1:windowState', op: '=', value: 'CLOSED' };
const nestedList = [
  { kind: 'device', entityId: 'd1:1:actualTemperature', op: '<', value: '20' },
  { combine: 'AND', kind: 'group', conditions: [groupPassCond, groupFailCond] },
];
// Group inner fold (AND-before-OR): pass(i0) OR-connected with fail(i1)
// -> true ODER false -> true. Outer fold: true UND true -> true.
assert.strictEqual(evalConditionList(nestedList, ctx, '').pass, true,
  'Gruppe faltet sich selbst nach UND-vor-ODER und liefert ihr Ergebnis an die aeussere Liste');

// 9. Backward compat, explicit: a zero-group condition list produces the
// exact same trace entries evalConditionList() would have produced inline
// inside evaluate() before this refactor - taken directly from evaluate()'s
// own trace for the existing #28 fixture (`rule` above), byte-for-byte.
const conditionsOnlyTrace = evalConditionList(rule.conditions, ctx, '').trace;
assert.deepStrictEqual(conditionsOnlyTrace, result.trace.slice(1, 1 + rule.conditions.length),
  'evalConditionList() reproduziert die von evaluate() erzeugten Trace-Eintraege 1:1');

// 10. An empty group (mid-edit in the UI) is vacuously true and must not
// force a surrounding AND-run to fail.
const emptyGroupList = [
  { kind: 'device', entityId: 'd1:1:actualTemperature', op: '<', value: '20' },
  { combine: 'AND', kind: 'group', conditions: [] },
];
assert.strictEqual(evalConditionList(emptyGroupList, ctx, '').pass, true,
  'leere Gruppe ist vakuos wahr und reisst den UND-Lauf nicht runter');

// 11. Exact scope-nesting format: the row-number badge shown in the UI is
// mirrored 1:1 into the trace scope of nested conditions.
const scopedList = [
  { kind: 'group', combine: 'AND', conditions: [groupPassCond, groupFailCond] },
];
const scopedTrace = evalConditionList(scopedList, ctx, 'WENN 1·').trace;
assert.ok(scopedTrace.some((t) => t.scope === 'WENN 1·Gruppe 1·2'),
  'die zweite Bedingung in Gruppe 1 traegt den Scope "WENN 1·Gruppe 1·2"');

// 12. conditionText()/expressionOfBranch(): a group renders bracketed, with
// its own inner AND-before-OR text nested unchanged.
const sonneCond = { kind: 'device', entityId: 'dSun:1:sunValue', op: '>=', value: '200', label: 'Sonne' };
const helligkeitCond = { combine: 'OR', kind: 'device', entityId: 'dLux:1:illumination', op: '>=', value: '25000', label: 'Helligkeit' };
const sunOrGroup = { combine: 'AND', kind: 'group', conditions: [sonneCond, helligkeitCond] };
assert.strictEqual(expressionOfBranch({ conditions: [sunOrGroup] }), '(Sonne >= 200 ODER Helligkeit >= 25000)',
  'eine Gruppe wird geklammert dargestellt, mit ihrem eigenen UND-vor-ODER-Text');

// 13. The exact bug, reconstructed and proven fixed (#PART1): a branch
// intending "(Sommer UND kein Regen UND kein Sturm) UND (Sonne hell ODER sehr hell)"
// used to actually mean "... ODER Sonne hell ODER sehr hell" under the old
// flat AND/OR fold, letting the awning extend at night with zero sunlight.
// A real `group` fixes that: the OR-condition is now scoped inside the group.
const bugConditions = [
  { kind: 'variable', varId: 'season', label: 'Jahreszeit', op: '=', value: 'Sommer' },
  { combine: 'AND', kind: 'device', entityId: 'dR:1:raining', op: '=', value: 'false' },
  { combine: 'AND', kind: 'device', entityId: 'dSturm:1:stormWarning', op: '=', value: '0' },
  {
    combine: 'AND', kind: 'group', conditions: [
      { kind: 'device', entityId: 'dSun:1:sunValue', op: '>=', value: '200' },
      { combine: 'OR', kind: 'device', entityId: 'dLux:1:illumination', op: '>=', value: '25000' },
    ],
  },
];
const nightCtx = {
  ...ctx,
  variables: { season: 'Sommer' },
  values: { 'dR:1:raining': false, 'dSturm:1:stormWarning': 0, 'dSun:1:sunValue': 0, 'dLux:1:illumination': 0 },
};
assert.strictEqual(evalConditionList(bugConditions, nightCtx, '').pass, false,
  '#PART1: Sommer+kein Regen+kein Sturm allein darf um 1 Uhr nachts ohne Sonne NICHT reichen');

const brightCtx = { ...nightCtx, values: { ...nightCtx.values, 'dSun:1:sunValue': 250 } };
assert.strictEqual(evalConditionList(bugConditions, brightCtx, '').pass, true,
  '#PART1: sobald die ODER-Bedingung in der Gruppe wirklich zutrifft, greift der Zweig wieder');

// --- evaluateConditionsOnly(): "Jetzt ausloesen" - same branch logic as
// evaluate(), but the trigger step is skipped entirely. ---

// Branch 0's condition (< 10) passes -> first matching branch wins, no
// "Ausloeser" trace entry at all, and firedTriggerIndexes stays empty.
const conditionsOnlyPass = evaluateConditionsOnly(cascade, { ...ctx, values: { 'd1:1:actualTemperature': 5 } });
assert.strictEqual(conditionsOnlyPass.fired, true);
assert.strictEqual(conditionsOnlyPass.branchIndex, 0);
assert.deepStrictEqual(conditionsOnlyPass.firedTriggerIndexes, [], 'kein echter Ausloeser hat gefeuert');
assert.strictEqual(conditionsOnlyPass.trace.some((t) => t.scope === 'Auslöser'), false,
  'der Ausloeser-Schritt wird komplett uebersprungen');

// No branch matches (SONST branch removed) -> denied, branchIndex -1.
const conditionsOnlyDenied = evaluateConditionsOnly({ ...cascade, branches: cascade.branches.slice(0, 2) },
  { ...ctx, values: { 'd1:1:actualTemperature': 30 } });
assert.strictEqual(conditionsOnlyDenied.fired, false);
assert.strictEqual(conditionsOnlyDenied.branchIndex, -1);

// Same branch-selection outcome as a real evaluate() call with the same
// conditions held constant - proves the evalBranches() extraction did not
// change behaviour.
[5, 15, 25].forEach((t) => {
  const real = at(t);
  const manual = evaluateConditionsOnly(cascade, { ...ctx, values: { 'd1:1:actualTemperature': t } });
  assert.strictEqual(manual.branchIndex, real.branchIndex, `gleicher Zweig wie evaluate() bei Temperatur ${t}`);
  assert.deepStrictEqual(manual.actions, real.actions, `gleiche Aktionen wie evaluate() bei Temperatur ${t}`);
});

// --- manual trigger never fires on its own ---
const manualRule = { id: 'rm', triggers: [{ type: 'manual' }], conditions: [], actions: [{ type: 'message', text: 'x' }] };
const manualRes = evaluate(manualRule, ctx);
assert.strictEqual(manualRes.fired, false, 'manueller Ausloeser feuert nie von selbst');
assert.strictEqual(manualRes.trace[0].text, 'Manuell');

// --- attr key: values['e1.tilt'] ---
const attrRule = { id: 'ra', triggers: [{ type: 'event', entityId: 'e1', attr: 'tilt', op: '>', to: '25' }],
  conditions: [{ kind: 'device', entityId: 'e1', attr: 'tilt', op: '>', value: '20' }], actions: [{ type: 'message', text: 'x' }] };
assert.strictEqual(evaluate(attrRule, { ...ctx, values: { 'e1.tilt': 30, e1: 99 }, prevValues: { 'e1.tilt': 10 } }).fired, true, 'attr liest e1.tilt, nicht e1');
assert.strictEqual(evaluate(attrRule, { ...ctx, values: { e1: 99 }, prevValues: {} }).fired, false, 'ohne attr-Wert kein Treffer');

// --- dwell: condition must hold for dwellS before the trigger fires ---
const dwellRule = { id: 'rd', triggers: [{ type: 'event', entityId: 'e1', op: '>', to: '25', dwellS: 60 }],
  conditions: [], actions: [{ type: 'message', text: 'x' }] };
let st = {};
const tick = (v, nowMs, extra) => {
  const r = evaluate(dwellRule, { ...ctx, values: { e1: v }, prevValues: {}, nowMs, triggerState: st, ...extra });
  st = r.triggerState;
  return r;
};
assert.strictEqual(tick(26, 0).fired, false, 'Wartezeit laeuft');
assert.strictEqual(tick(26, 59000).fired, false);
assert.strictEqual(tick(24, 59500).fired, false, 'Bedingung faellt weg: Wartezeit startet neu');
assert.strictEqual(tick(26, 60000).fired, false);
assert.strictEqual(tick(26, 120000).fired, true, 'nach der Wartezeit');
assert.strictEqual(tick(26, 130000).fired, false, 'einmal je Aktivierung');
st = {};
assert.strictEqual(tick(26, 0, { ignoreDwell: true }).fired, true, 'Simulator ignoriert die Wartezeit');
assert.strictEqual(evaluate(dwellRule, { ...ctx, values: {}, prevValues: {}, nowMs: 0, triggerState: { 'rd:0': { active: false, since: 5 } } })
  .triggerState['rd:0'].since, 5, 'ohne Wert bleibt der Zustand unveraendert');

// --- hysteresis: re-arms only after falling to <= to - h ---
const hystRule = { id: 'rh', triggers: [{ type: 'event', entityId: 'e1', op: '>', to: '25', hysteresis: 2 }],
  conditions: [], actions: [{ type: 'message', text: 'x' }] };
st = {};
const hv = (v) => { const r = evaluate(hystRule, { ...ctx, values: { e1: v }, prevValues: {}, nowMs: 0, triggerState: st }); st = r.triggerState; return r.fired; };
assert.strictEqual(hv(26), true, 'ueber der Schwelle');
assert.strictEqual(hv(24), false, 'im Band: nicht wieder scharf');
assert.strictEqual(hv(26), false, 'immer noch aktiv - kein erneutes Ausloesen');
assert.strictEqual(hv(22), false, 'unter dem Band: wieder scharf');
assert.strictEqual(hv(26), true, 'feuert erneut');

// --- noEdge mark (M1/M2): a hold that begins without a real crossing ---
{
  const nr = { id: 'rn', triggers: [{ type: 'event', entityId: 'e1', op: '>', to: '25', dwellS: 60 }],
    conditions: [], actions: [{ type: 'message', text: 'x' }] };
  const run = (prevV, v, now, state) => evaluate(nr, { ...ctx, values: { e1: v }, prevValues: { e1: prevV }, nowMs: now, triggerState: state });
  const held = run(26, 26, 0, {});
  assert.strictEqual(held.triggerState['rn:0'].noEdge, true, 'already above on first pass: no edge');
  const held2 = run(26, 26, 61000, held.triggerState);
  assert.strictEqual(held2.fired, true);
  assert.strictEqual(held2.triggerState['rn:0'].noEdge, true, 'mark survives pending -> active');
  assert.ok(!run(26, 20, 62000, held2.triggerState).triggerState['rn:0'].noEdge, 'dropped on release');
  const real = run(20, 26, 0, {});
  assert.ok(!real.triggerState['rn:0'].noEdge, 'real crossing: no mark');
  assert.ok(!run(26, 26, 61000, real.triggerState).triggerState['rn:0'].noEdge, 'real crossing stays unmarked through active');
}

// --- DST / backward clock: prev > now is a midnight wrap only if elapsed wall time agrees ---
{
  const ms = (min) => min * 60000;
  const daily = { type: 'time', at: '02:30' };
  const every = { type: 'time', mode: 'interval', everyMin: 30 };
  // Europe/Berlin fall-back: 02:59 CEST -> 02:00 CET, ~20 s later by the wall clock
  const back = { ...ctx, prevMinute: 179, nowMinute: 120, elapsedMs: 20000, weekday: 2 };
  assert.strictEqual(evalTrigger(daily, back, 0).fired, false, 'fall-back: daily trigger does not fire');
  assert.strictEqual(evalTrigger(every, back, 0).fired, false, 'fall-back: interval trigger does not fire');
  assert.strictEqual(crossed(150, 179, 120, 20000), false);
  // normal midnight wrap 23:59 -> 00:00:20 (elapsed 21 s) still fires
  const wrap = { ...ctx, prevMinute: 1439, nowMinute: 0, elapsedMs: 21000, weekday: 2 };
  assert.strictEqual(evalTrigger({ type: 'time', at: '00:00' }, wrap, 0).fired, true, 'midnight wrap fires');
  assert.strictEqual(evalTrigger(every, wrap, 0).fired, true, 'midnight wrap fires interval');
  // catch-up after a longer outage across midnight (23:50 -> 00:05 = 15 min)
  assert.strictEqual(crossed(0, 1430, 5, ms(15)), true);
  // spring-forward 01:59 -> 03:00 (60 s wall time): triggers inside the skipped hour fire once
  const fwd = { ...ctx, prevMinute: 119, nowMinute: 180, elapsedMs: 60000, weekday: 2 };
  assert.strictEqual(evalTrigger({ type: 'time', at: '02:30' }, fwd, 0).fired, true, 'spring-forward: skipped-hour trigger fires once');
  assert.strictEqual(evalTrigger({ type: 'time', at: '02:30' }, { ...fwd, prevMinute: 180, nowMinute: 181 }, 0).fired, false, 'and not again');
}

// --- school holidays / profile onHoliday ---
{
  const ev = { s1: { source: 'schoolHolidays', category: '', startDate: '2026-12-21', endDate: '2027-01-02' } };
  const day = (y, m, d, extra = {}) => ({ ...ctx, year: y, month: m, day: d, weekday: 2, calendarEvents: ev, holidayRegion: 'DE-HE', ...extra });
  const chk = (check, c) => evalCondition({ kind: 'holiday', check }, c, 'N');
  const inH = day(2026, 12, 28);
  assert.strictEqual(chk('school', inH).pass, true);
  assert.strictEqual(chk('notSchool', inH).pass, false);
  assert.strictEqual(chk('schoolTomorrow', day(2026, 12, 20)).pass, true, 'tomorrow is the first day');
  assert.strictEqual(chk('notSchoolTomorrow', day(2026, 12, 20)).pass, false);
  assert.strictEqual(chk('school', day(2027, 1, 3)).pass, false, 'day after');
  assert.strictEqual(chk('notSchool', day(2027, 1, 3)).pass, true);
  const unk = chk('notSchool', day(2027, 6, 1));
  assert.strictEqual(unk.pass, true, 'no data counts as a school day');
  assert.strictEqual(unk.fact, 'keine Schulferien-Daten');
  assert.strictEqual(chk('school', day(2027, 6, 1, { calendarEvents: {} })).pass, false);
  assert.ok(/KEINE Schulferien/.test(conditionText({ kind: 'holiday', check: 'notSchool' }, ctx)));
  // public: 25.12.2026 in DE-HE vs. empty region
  assert.strictEqual(chk('today', day(2026, 12, 25)).pass, true);
  assert.strictEqual(chk('today', day(2026, 12, 25, { holidayRegion: '' })).pass, false);

  const run = (profile, c) => evalTrigger({ type: 'time', profileId: 'p' }, { ...c, timeProfiles: { p: profile } }, 0, 'r');
  const base = { mode: 'daily', at: '07:00' };
  const at7 = (c) => ({ ...c, prevMinute: 419, nowMinute: 421, elapsedMs: 120000 });
  assert.strictEqual(run(base, at7(inH)).fired, true, 'no onHoliday: unchanged');
  const skipS = { ...base, onHoliday: { school: true, public: false } };
  assert.strictEqual(run(skipS, at7(inH)).fired, false, 'school holiday: skip');
  assert.strictEqual(run(skipS, at7(day(2027, 1, 5))).fired, true, 'normal day fires');
  assert.strictEqual(run(skipS, at7(day(2027, 6, 1))).fired, true, 'no data: fires');
  assert.strictEqual(run({ ...base, onHoliday: { school: false, public: true } }, at7(day(2026, 12, 25, { calendarEvents: {} }))).fired, false, 'public holiday: skip');
  assert.strictEqual(run({ ...base, onHoliday: { school: false, public: true } }, at7(day(2026, 12, 25, { holidayRegion: '', calendarEvents: {} }))).fired, true, 'empty region: not a holiday');
  const alt = { ...base, onHoliday: { school: true, public: false, at: '09:00' } };
  assert.strictEqual(run(alt, at7(inH)).fired, false, 'normal time replaced');
  const r9 = run(alt, { ...inH, prevMinute: 539, nowMinute: 541, elapsedMs: 120000 });
  assert.strictEqual(r9.fired, true, 'alternative time fires');
  assert.ok(/Ferien-Uhrzeit/.test(r9.fact));
  assert.strictEqual(run(alt, { ...day(2027, 1, 5), prevMinute: 539, nowMinute: 541, elapsedMs: 120000 }).fired, false, 'alt time only on holidays');
  assert.strictEqual(run({ ...alt, days: [1] }, { ...inH, weekday: 2, prevMinute: 539, nowMinute: 541, elapsedMs: 120000 }).fired, false, 'excluded weekday stays silent');
  // midnight alt time
  const mid = { ...base, onHoliday: { school: true, public: false, at: '00:00' } };
  assert.strictEqual(run(mid, { ...inH, prevMinute: 1439, nowMinute: 0, elapsedMs: 21000 }).fired, true, 'alt 00:00 fires over midnight');
  // interval skips only
  const iv = { mode: 'interval', everyMin: 30, onHoliday: { school: true, public: false } };
  assert.strictEqual(run(iv, { ...inH, prevMinute: 389, nowMinute: 391, elapsedMs: 120000 }).fired, false, 'interval skipped');
  assert.strictEqual(run(iv, { ...day(2027, 1, 5), prevMinute: 389, nowMinute: 391, elapsedMs: 120000 }).fired, true);
  // app skip wins over a holiday alternative time
  const sus = { ...alt, suspended: 'skip', overrideUntil: '2027-01-02' };
  assert.strictEqual(run(sus, { ...inH, prevMinute: 539, nowMinute: 541, elapsedMs: 120000 }).fired, false, 'app skip wins');
  assert.ok(/ausgesetzt/.test(run(sus, inH).fact));
  // DST: alt 02:30 fires exactly once on both transition days (Europe/Berlin)
  const dst = { ...base, onHoliday: { school: true, public: false, at: '02:30' } };
  const sch = { s: { source: 'schoolHolidays', category: '', startDate: '2026-03-01', endDate: '2026-11-30' } };
  const fwd = { ...ctx, year: 2026, month: 3, day: 29, weekday: 0, calendarEvents: sch, holidayRegion: '' };
  assert.strictEqual(run(dst, { ...fwd, prevMinute: 119, nowMinute: 180, elapsedMs: 60000 }).fired, true, 'spring-forward fires once');
  assert.strictEqual(run(dst, { ...fwd, prevMinute: 180, nowMinute: 181, elapsedMs: 60000 }).fired, false, 'and not again');
  const bk = { ...fwd, month: 10, day: 25 };
  assert.strictEqual(run(dst, { ...bk, prevMinute: 179, nowMinute: 120, elapsedMs: 20000 }).fired, false, 'fall-back repeat does not fire');
  assert.strictEqual(run(dst, { ...bk, prevMinute: 149, nowMinute: 151, elapsedMs: 120000 }).fired, true, 'fall-back day fires once');
}

// --- event trigger on an unreachable entity does not fire ---
{
  const ev = { type: 'event', entityId: 'd1:1:actualTemperature', op: '>', to: '10' };
  const base = { ...ctx, values: { 'd1:1:actualTemperature': 18 }, prevValues: {}, unreach: {} };
  assert.strictEqual(evalTrigger(ev, base, 0, 'r').fired, true, 'reachable fires');
  const r = evalTrigger(ev, { ...base, unreach: { 'd1:1:actualTemperature': true } }, 0, 'r');
  assert.strictEqual(r.fired, false);
  assert.ok(/erreichbar/.test(r.fact), 'reason given');
}

// --- E1 group recheck, E2 keypress condition ---
{
  const A = 'm1'; const B = 'm2';
  const grp = { kind: 'group', conditions: [{ kind: 'device', entityId: A, op: '=', value: 'true' }, { kind: 'device', entityId: B, op: '=', value: 'true', combine: 'OR' }] };
  const c = (values, unreach = {}) => ({ ...ctx, values, unreach });
  assert.strictEqual(evalCondition(grp, c({ [A]: false, [B]: true }), 'N').pass, true, 'one of two sensors true holds');
  assert.strictEqual(evalCondition(grp, c({ [A]: false, [B]: false }), 'N').pass, false, 'both false does not hold');
  assert.strictEqual(evalCondition(grp, c({ [A]: false, [B]: true }, { [B]: true }), 'N').pass, false, 'the true one unreachable does not hold');
  assert.strictEqual(evalCondition({ kind: 'group', conditions: [] }, c({}), 'N').pass, false, 'empty group never holds');
  assert.strictEqual(evalCondition({ kind: 'group' }, c({}), 'N').pass, false, 'missing list never holds');
  assert.strictEqual(evalCondition({ kind: 'keypress' }, ctx, 'N').pass, false, 'no keypress: false');
  const kp = evalCondition({ kind: 'keypress' }, { ...ctx, keypress: { entityId: 'b', channelEventType: 'KEY_PRESS_SHORT' } }, 'N');
  assert.ok(kp.pass && /KEY_PRESS_SHORT/.test(kp.fact), 'keypress: true with ctx.keypress');
  // in a rule: keypress OR lamp-on lets a button bypass a closed window (AND before OR)
  const r = { id: 'k', name: 'K', triggers: [{ type: 'keypress', entityId: 'b' }], branches: [{ conditions: [{ kind: 'keypress' }, { kind: 'device', entityId: A, op: '=', value: 'true', combine: 'OR' }], actions: [{ type: 'switch', entityId: 'l', on: true }] }] };
  const kpc = { ...ctx, values: { [A]: false }, keypress: { entityId: 'b', channelEventType: 'KEY_PRESS_SHORT' } };
  assert.strictEqual(evaluate(r, kpc).fired, true, 'button press fires');
  assert.strictEqual(evaluate(r, { ...kpc, keypress: undefined }).fired, false, 'without press and condition it does not');
}

// --- Messwerte im Protokoll: trace.brief + conditionSummary ---
{
  const { conditionSummary } = require('../lib/rules/engine');
  const bc = { ...ctx, nowMinute: 19 * 60 + 12, dpOf: () => ({ unit: 'lx' }) };
  const dev = { kind: 'device', entityId: 'lux', label: 'Bewegungsmelder KG', op: '<', value: 10 };
  const r = evalCondition(dev, { ...bc, values: { lux: 8.2 } }, 'N');
  assert.strictEqual(r.brief, 'Bewegungsmelder KG: 8,2 lx (< 10: ja)');
  assert.strictEqual(r.fact, 'gemessen 8,2', 'fact text unchanged');
  const pct = evalCondition({ kind: 'device', entityId: 's', label: 'Rollladen', op: '>=', value: 0.3 }, { ...bc, dpOf: () => ({ percent: true, unit: '%' }), values: { s: 0.25 } }, 'N');
  assert.strictEqual(pct.brief, 'Rollladen: 25 % (≥ 30: nein)');
  const at = evalCondition({ ...dev, attr: 'x' }, { ...bc, values: { 'lux.x': 3 } }, 'N');
  assert.ok(!/ lx/.test(at.brief), 'attr gets no registry unit');
  const own = evalCondition({ ...dev, dp: { unit: 'W' } }, { ...bc, values: { lux: 3 } }, 'N');
  assert.ok(/3 W \(/.test(own.brief), 'the rule dp unit wins');
  const un = evalConditionList([dev], { ...bc, values: { lux: 8.2 }, unreach: { lux: true } }, '');
  assert.strictEqual(un.trace[0].brief, 'Bewegungsmelder KG < 10 (Gerät nicht erreichbar: nein)');
  const tm = evalConditionList([{ kind: 'time', from: '18:00', to: '23:00' }], bc, '');
  assert.strictEqual(tm.trace[0].brief, 'Uhrzeit 19:12 (18:00–23:00: ja)');
  // summary: fired = OK first, denied = only DENIED, groups/summary rows carry no brief
  const tr = [{ verdict: 'DENIED', brief: 'a (nein)' }, { verdict: 'OK', brief: 'b (ja)' }, { verdict: 'DENIED', text: 'Gruppe' }];
  assert.strictEqual(conditionSummary(tr, true), 'b (ja); a (nein)');
  assert.strictEqual(conditionSummary(tr, false), 'a (nein)');
  assert.strictEqual(conditionSummary([], false), '');
  assert.strictEqual(conditionSummary(undefined, true), '');
  const many = Array.from({ length: 12 }, (_, i) => ({ verdict: 'DENIED', brief: `Bedingung ${i} lang genug (< 10: nein)` }));
  const cut = conditionSummary(many, false);
  assert.ok(cut.length <= 160 && /; \+\d+$/.test(cut), cut);
  const big = conditionSummary([{ verdict: 'DENIED', brief: 'x'.repeat(300) }], false);
  assert.ok(big.length <= 160 && big.endsWith('…'));
  // unlabelled device condition: name instead of the entity id, `.attr` kept, unknown id falls back to the key
  const named = evalConditionList([{ kind: 'device', entityId: 'u-1', attr: 'level', op: '<', value: 10 }, { kind: 'device', entityId: 'u-2', op: '<', value: 10 }],
    { ...bc, values: { 'u-1.level': 3, 'u-2': 3 }, nameOf: (id) => (id === 'u-1' ? 'Flurlicht' : null) }, '');
  assert.deepStrictEqual(named.trace.map((t) => t.brief.split(':')[0]), ['Flurlicht.level', 'u-2']);
}

console.log('rules-engine-test: alle Pruefungen bestanden');
