'use strict';
const assert = require('node:assert');
const sim = require('../lib/rules/simulator');

const rule = {
  id: 'r', name: 'Test',
  triggers: [{ type: 'time', at: '06:30', days: [1, 2, 3, 4, 5] }],
  conditions: [
    { group: 'A', kind: 'device', entityId: 'WTH:1:actualTemperature',
      label: 'Thermostat · Temperatur', op: '<', value: '20', dp: { kind: 'number', unit: '°C' } },
    { group: 'A', kind: 'device', entityId: 'SWDO:1:windowState',
      label: 'Kontakt · Fensterzustand', op: '=', value: 'CLOSED',
      dp: { kind: 'enum', options: ['OPEN', 'CLOSED', 'TILTED'] } },
  ],
  actions: [{ type: 'heating', groupId: 'H', label: 'Heizung', setPoint: 21 },
            { type: 'message', text: 'x' }],
};

// --- only the datapoints the rule actually reads, once each ---
const fields = sim.mockFields(rule);
assert.strictEqual(fields.length, 2);
assert.deepStrictEqual(fields.map((f) => f.key), ['WTH:1:actualTemperature', 'SWDO:1:windowState']);
assert.strictEqual(fields[0].kind, 'number');
assert.strictEqual(fields[0].unit, '°C');
assert.deepStrictEqual(fields[1].options, ['OPEN', 'CLOSED', 'TILTED']);

// A datapoint used by both a trigger and a condition is asked for only once.
const doubled = sim.mockFields({ ...rule,
  triggers: [{ type: 'event', entityId: 'SWDO:1:windowState' }] });
assert.strictEqual(doubled.length, 2, 'keine Dopplung zwischen Ausloeser und Bedingung');

// --- input coercion ---
assert.strictEqual(sim.coerce('18,4', 'number'), 18.4, 'Komma als Dezimaltrenner');
assert.strictEqual(sim.coerce('', 'number'), undefined, 'leer heisst kein Wert');
assert.strictEqual(sim.coerce('true', 'boolean'), true);
assert.strictEqual(sim.coerce('false', 'boolean'), false);
assert.strictEqual(sim.coerce('OPEN', 'enum'), 'OPEN');
assert.strictEqual(sim.toMinute('06:30'), 390);
assert.strictEqual(sim.toMinute('25:00'), null, 'unmoegliche Uhrzeit wird abgelehnt');
assert.strictEqual(sim.toMinute('quatsch'), null);

// --- resolveWhen: a malformed Uhrzeit must never corrupt the simulated date -
// a bare "6" (no minutes) used to make the whole Date invalid, which then
// silently fell back to the server's real current date/weekday elsewhere ---
const TZ = 'Europe/Berlin'; // CEST, UTC+2 in September
const berlin = (h) => Date.UTC(2026, 8, 7, h - 2, 0);
assert.strictEqual(sim.resolveWhen('2026-09-07', '06:00', TZ).getTime(), berlin(6), 'wohlgeformte Uhrzeit in der Heimat-Zeitzone');
assert.strictEqual(sim.resolveWhen('2026-09-07', '6', TZ).getTime(), berlin(0),
  'unparsebare Uhrzeit faellt auf Mitternacht zurueck, nicht auf "jetzt"');
assert.strictEqual(sim.resolveWhen('2026-09-07', 'quatsch', TZ).getTime(), berlin(0));
assert.strictEqual(sim.resolveWhen('2026-01-07', '06:00', TZ).getTime(), Date.UTC(2026, 0, 7, 5, 0), 'Winterzeit UTC+1');

// --- a dry run that fires ---
const passing = sim.dryRun(rule, {
  fields: [{ key: 'WTH:1:actualTemperature', kind: 'number', value: '18,4' },
           { key: 'SWDO:1:windowState', kind: 'enum', value: 'CLOSED' }],
  time: '06:30', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.strictEqual(passing.fired, true);
// Without an explicit "last checked" the minute before now is assumed, otherwise
// a trigger set to exactly this minute would never be demonstrable.
assert.strictEqual(passing.context.prevMinute, 389);
const sims = passing.trace.filter((t) => t.verdict === 'SIM');
assert.strictEqual(sims.length, 2, 'beide Aktionen als SIM aufgefuehrt');
assert.ok(sims.every((t) => t.fact === 'nicht gesendet'), 'nichts wird wirklich geschickt');
assert.ok(sims[0].text.includes('21 °C'));

// --- a dry run that is denied names the value that broke it ---
const denied = sim.dryRun(rule, {
  fields: [{ key: 'WTH:1:actualTemperature', kind: 'number', value: '22,4' },
           { key: 'SWDO:1:windowState', kind: 'enum', value: 'OPEN' }],
  time: '06:30', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.strictEqual(denied.fired, false);
assert.ok(denied.trace.some((t) => t.verdict === 'DENIED' && /22,4/.test(t.fact)),
  'der gemessene Wert steht in der Begruendung');
assert.ok(denied.trace.some((t) => t.verdict === 'SKIP' && t.scope === 'Aktionen'));
assert.strictEqual(denied.trace.filter((t) => t.verdict === 'SIM').length, 0);

// --- wrong weekday: the trigger never fires ---
assert.strictEqual(sim.dryRun(rule, {
  fields: [], time: '06:30', prev: '', weekday: 0, sunriseMin: 371, sunsetMin: 1234,
}).triggered, false);

// --- a time-profile trigger must resolve the profile from ctx.timeProfiles,
// not report it as deleted just because a dry run forgot to pass it in ---
const profileRule = { ...rule, conditions: [],
  triggers: [{ type: 'time', profileId: 'p1' }] };
const missingProfileRun = sim.dryRun(profileRule, {
  fields: [], time: '06:30', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.ok(missingProfileRun.trace.some((t) => t.fact === 'Zeitprofil wurde gelöscht'),
  'ohne ctx.timeProfiles bleibt der echte Loesch-Fall weiterhin erkennbar');
const foundProfileRun = sim.dryRun(profileRule, {
  fields: [], time: '06:30', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
  timeProfiles: { p1: { id: 'p1', name: 'Frueh', at: '06:30', days: [1, 2, 3, 4, 5] } },
});
assert.ok(!foundProfileRun.trace.some((t) => t.fact === 'Zeitprofil wurde gelöscht'),
  'ein tatsaechlich vorhandenes Zeitprofil wird im Trockenlauf nicht als geloescht gemeldet');
assert.strictEqual(foundProfileRun.fired, true, 'das aufgeloeste Profil liefert Wochentag/Uhrzeit fuer den Ausloeser');

// --- an event trigger is demonstrable: the previous value is the opposite ---
const eventRule = { ...rule, conditions: [], triggers: [
  { type: 'event', entityId: 'LAMP:1:on', to: 'true', dp: { kind: 'boolean' } }] };
const evented = sim.dryRun(eventRule, {
  fields: [{ key: 'LAMP:1:on', kind: 'boolean', value: 'true' }],
  time: '12:00', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.strictEqual(evented.fired, true, 'Wechsel auf true ist im Trockenlauf darstellbar');

// A dry run has no previous poll, so an event trigger needs a synthesised
// previous value - otherwise a rule triggered by a temperature CHANGE could
// never be tried out. Found by running the real thing, not by reading the code.
const numericEvent = { ...rule, conditions: [], branches: undefined,
  triggers: [{ type: 'event', entityId: 'WTH:1:actualTemperature',
               label: 'Thermostat', to: '', dp: { kind: 'number' } }],
  actions: [{ type: 'message', text: 'x' }] };
const numericRun = sim.dryRun(numericEvent, {
  fields: [{ key: 'WTH:1:actualTemperature', kind: 'number', value: '15' }],
  time: '12:00', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.strictEqual(numericRun.triggered, true, 'Zahlen-Ereignis ist im Trockenlauf ausloesbar');
const textEvent = { ...numericEvent,
  triggers: [{ type: 'event', entityId: 'SWDO:1:windowState',
               to: 'OPEN', dp: { kind: 'enum' } }] };
assert.strictEqual(sim.dryRun(textEvent, {
  fields: [{ key: 'SWDO:1:windowState', kind: 'enum', value: 'OPEN' }],
  time: '12:00', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
}).triggered, true, 'Text-Ereignis ebenso');

// --- relational event triggers cross the threshold, not v-1 vs v (#60) ---
// Bug report scenario: threshold 10000, entered value 11000, '>=' - previously
// synthesised "before" as 10999, which also satisfies >=10000, so no crossing.
const geRule = { ...rule, conditions: [], branches: undefined,
  triggers: [{ type: 'event', entityId: 'PWR:1:power',
               label: 'Leistung', op: '>=', to: '10000', dp: { kind: 'number', unit: 'W' } }],
  actions: [{ type: 'message', text: 'x' }] };
const geRun = sim.dryRun(geRule, {
  fields: [{ key: 'PWR:1:power', kind: 'number', value: '11000', op: '>=', to: '10000' }],
  time: '12:00', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.strictEqual(geRun.triggered, true, '>= Ausloeser feuert bei Wert oberhalb der Schwelle (#60)');

const ltRule = { ...geRule,
  triggers: [{ type: 'event', entityId: 'PWR:1:power',
               label: 'Leistung', op: '<', to: '10000', dp: { kind: 'number', unit: 'W' } }] };
const ltRun = sim.dryRun(ltRule, {
  fields: [{ key: 'PWR:1:power', kind: 'number', value: '9000', op: '<', to: '10000' }],
  time: '12:00', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.strictEqual(ltRun.triggered, true, '< Ausloeser feuert bei Wert unterhalb der Schwelle');

// A plain '=' trigger has no relational op - existing v-1 demo behaviour must
// be completely unchanged (regression check for #60's fix).
const eqRule = { ...geRule,
  triggers: [{ type: 'event', entityId: 'PWR:1:power',
               label: 'Leistung', to: '', dp: { kind: 'number', unit: 'W' } }] };
assert.strictEqual(sim.dryRun(eqRule, {
  fields: [{ key: 'PWR:1:power', kind: 'number', value: '11000' }],
  time: '12:00', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
}).triggered, true, 'Gleichheits-Ausloeser (kein op) bleibt wie zuvor darstellbar');

// --- keypress trigger: only an EXPLICIT selection sets ctx.keypress (#37) ---
const keypressRule = {
  triggers: [{ type: 'keypress', entityId: 'WANDTASTER:2:keypress', label: 'Wandtaster',
               events: ['KEY_PRESS_SHORT'] }],
  conditions: [], actions: [{ type: 'message', text: 'gedrueckt' }],
};
const kpRun = sim.dryRun(keypressRule, {
  fields: [], time: '12:00', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
  keypress: { index: 0, channelEventType: 'KEY_PRESS_SHORT' },
});
assert.strictEqual(kpRun.fired, true, 'explizit gewaehlter Tastendruck ist im Trockenlauf darstellbar');

// Without an explicit keypress selection the rule must NOT fire - a keypress
// is a push-only event, never present on a normal poll cycle. This is the
// core correctness test: it proves the old auto-fire-the-first-trigger bug is gone.
const kpRunUnfired = sim.dryRun(keypressRule, {
  fields: [], time: '12:00', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.strictEqual(kpRunUnfired.fired, false, 'ohne Auswahl feuert der Tastendruck-Ausloeser NICHT');

// --- keypressOptions() shape ---
const kpOpts = sim.keypressOptions(keypressRule);
assert.strictEqual(kpOpts.length, 1);
assert.deepStrictEqual(kpOpts[0], { index: 0, entityId: 'WANDTASTER:2:keypress',
  label: 'Wandtaster', events: ['KEY_PRESS_SHORT'] });

// --- #79: describeTrigger() one-line summaries for the logbook ---
assert.strictEqual(
  sim.describeTrigger({ type: 'event', entityId: 'PWR:1:power', label: 'Leistung', op: '<', to: '10' }),
  'Leistung < 10', 'Geraetewert-Ausloeser mit Ziel');
assert.strictEqual(
  sim.describeTrigger({ type: 'event', entityId: 'SWDO:1:windowState', label: 'Fenster', to: '' }),
  'Fenster wechselt', 'Geraetewert-Ausloeser ohne Ziel');
assert.strictEqual(
  sim.describeTrigger({ type: 'time', mode: 'daily', at: '6:30' }),
  'Zeit 06:30', 'taeglicher Zeit-Ausloeser');
assert.strictEqual(
  sim.describeTrigger({ type: 'time', profileId: 'p1' }, { id: 'p1', name: 'Abends' }),
  'Zeitprofil „Abends"', 'Zeitprofil-Ausloeser mit aufgeloestem Profil');
assert.strictEqual(
  sim.describeTrigger({ type: 'time', profileId: 'p1' }, null),
  'Zeitprofil (gelöscht)', 'Zeitprofil-Ausloeser mit geloeschtem Profil');
assert.strictEqual(
  sim.describeTrigger({ type: 'astro', event: 'sunset', offsetMin: -15 }),
  'Sonnenuntergang -15 min', 'Astro-Ausloeser mit Versatz');
assert.strictEqual(
  sim.describeTrigger({ type: 'keypress', label: 'Wandtaster' }),
  'Wandtaster', 'Tastendruck-Ausloeser');

// --- #ref: a value-vs-value comparison mocks BOTH sides ---
const refRule = { ...rule, conditions: [
  { group: 'A', kind: 'device', entityId: 'WTH:1:actualTemperature',
    label: 'Thermostat · Temperatur', op: '<', dp: { kind: 'number', unit: '°C' },
    ref: { entityId: 'WTH:2:setPointTemperature', label: 'Soll-Temperatur',
           dp: { kind: 'number', unit: '°C' } } },
] };
const refFields = sim.mockFields(refRule);
assert.strictEqual(refFields.length, 2, 'eigenes Feld UND Referenzfeld werden gemockt');
const refField = refFields.find((f) => f.key === 'WTH:2:setPointTemperature');
assert.ok(refField, 'Referenz-Datenpunkt bekommt ein eigenes Mock-Feld');
assert.strictEqual(refField.label, 'Soll-Temperatur');
assert.strictEqual(refField.kind, 'number');
assert.strictEqual(refField.unit, '°C');

// A .ref on an event trigger gets its own mock field too.
const refTriggerRule = { conditions: [], actions: [{ type: 'message', text: 'x' }], triggers: [
  { type: 'event', entityId: 'WTH:1:actualTemperature', label: 'Ist-Temperatur',
    op: '>', dp: { kind: 'number' },
    ref: { entityId: 'WTH:2:setPointTemperature', label: 'Soll-Temperatur',
           dp: { kind: 'number' } } },
] };
const refTriggerFields = sim.mockFields(refTriggerRule);
assert.strictEqual(refTriggerFields.length, 2);
assert.ok(refTriggerFields.some((f) => f.key === 'WTH:2:setPointTemperature' && f.label === 'Soll-Temperatur'));

// Dry-run through the full Simulator page: setting the mock value for the
// referenced field is enough to make a .ref condition evaluate correctly -
// buildContext() needed no change, the ref field flows through the same
// generic values[] lookup as any other mocked field.
const refDenied = sim.dryRun(refRule, {
  fields: [{ key: 'WTH:1:actualTemperature', kind: 'number', value: '18' },
           { key: 'WTH:2:setPointTemperature', kind: 'number', value: '20' }],
  time: '06:30', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.strictEqual(refDenied.fired, true, '18 < 20 trifft zu');
const refPassing = sim.dryRun(refRule, {
  fields: [{ key: 'WTH:1:actualTemperature', kind: 'number', value: '22' },
           { key: 'WTH:2:setPointTemperature', kind: 'number', value: '20' }],
  time: '06:30', prev: '', weekday: 2, sunriseMin: 371, sunsetMin: 1234,
});
assert.strictEqual(refPassing.fired, false, '22 < 20 trifft nicht zu');

// --- describeTrigger() with a .ref shows the reference's label, not fmt(t.to) ---
assert.strictEqual(
  sim.describeTrigger({ type: 'event', entityId: 'WTH:1:actualTemperature',
    label: 'Ist-Temperatur', op: '>', ref: { label: 'Soll-Temperatur' } }),
  'Ist-Temperatur > Soll-Temperatur', 'Geraetewert-Ausloeser mit Referenzwert');

// --- dwell is ignored in a dry run, the state is not carried over ---
const dwellRun = sim.dryRun({ id: 'rd', triggers: [{ type: 'event', entityId: 'e1', op: '>', to: '25', dwellS: 600 }],
  conditions: [], actions: [{ type: 'message', text: 'x' }] }, {
  fields: [{ key: 'e1', kind: 'number', value: '30', op: '>', to: '25' }],
  time: '12:00', prev: '', weekday: 2, nowMs: 1000,
});
assert.strictEqual(dwellRun.fired, true, 'Wartezeit wird im Trockenlauf uebersprungen');

console.log('simulator-test: alle Pruefungen bestanden');
