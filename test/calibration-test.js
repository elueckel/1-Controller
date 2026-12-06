'use strict';

/** Selbsttest fuer Calibration. Aufruf: node test/calibration-test.js */

const assert = require('assert');
const {
  createRecording, addSample, analyze,
  hasStarted, isExpired, isWaitExpired, remainingMs, waitRemainingMs,
  MAX_DURATION_MS, MAX_WAIT_MS, START_THRESHOLD_W,
} = require('../lib/connectors/derived/Calibration');
const { FinishDetector, STATE } = require('../lib/connectors/derived/FinishDetector');

const MIN = 60000;

/** Baut eine Aufzeichnung aus [Minute, Watt]-Paaren. */
function record(pairs) {
  const rec = createRecording(0);
  for (const [minute, watt] of pairs) addSample(rec, watt, minute * MIN);
  return rec;
}

const tests = {
  'typischer Waschgang wird ausgewertet'() {
    const rec = record([
      [0, 2], [1, 2],                     // Ruhe: 2 W
      [2, 100], [3, 100], [4, 100],       // 2 Minuten Betrieb
      [5, 1], [6, 1],                     // 2 Minuten Pause mitten im Programm
      [7, 100], [8, 100],                 // 1 Minute Betrieb
      [9, 2], [10, 1],                    // Programmende (zaehlt nicht als Pause)
    ]);
    const r = analyze(rec);
    assert.ok(r, 'Auswertung darf nicht null sein');
    assert.strictEqual(r.idlePowerW, 2, 'Ruheleistung = Mittel vor dem ersten Anlaufen');
    assert.strictEqual(r.longestPauseMinutes, 2, 'laengste Pause innerhalb des Laufs');
    assert.strictEqual(r.runtimeMinutes, 3, '2 + 1 Minuten Betrieb');
    assert.strictEqual(r.suggestion.powerThresholdW, 5, 'max(2*2, 2+3, 3) = 5');
    assert.strictEqual(r.suggestion.finishDelayMinutes, 3, 'max(3, ceil(2*1.5)) = 3');
    assert.strictEqual(r.suggestion.minRuntimeMinutes, 2, 'Haelfte von 3 Minuten, gerundet');
  },

  'lange Pause erhoeht die Verzoegerung'() {
    const rec = record([
      [0, 1],
      [2, 100], [3, 100], [4, 100], [5, 100],
      [6, 0], [10, 0], [14, 0],           // 8 Minuten Pause
      [15, 100], [16, 100],
      [17, 0],
    ]);
    const r = analyze(rec);
    assert.strictEqual(r.longestPauseMinutes, 9, 'Pause von Minute 6 bis 15');
    assert.strictEqual(r.suggestion.finishDelayMinutes, 14, 'ceil(9 * 1.5)');
  },

  'nie gelaufen ergibt keinen Vorschlag'() {
    assert.strictEqual(analyze(record([[0, 1], [1, 2], [2, 1.5]])), null);
  },

  'zu wenige Messwerte ergeben keinen Vorschlag'() {
    assert.strictEqual(analyze(record([[0, 100]])), null);
    assert.strictEqual(analyze(createRecording(0)), null);
  },

  'Schwellwert liegt immer ueber der Ruheleistung'() {
    // Geraet mit hoher Standby-Leistung (z.B. dauerhaft leuchtendes Display)
    const rec = record([[0, 12], [1, 12], [2, 400], [3, 400], [4, 12]]);
    const r = analyze(rec);
    assert.ok(r.suggestion.powerThresholdW > r.idlePowerW,
      `Schwellwert ${r.suggestion.powerThresholdW} muss ueber Ruheleistung ${r.idlePowerW} liegen`);
    assert.strictEqual(r.suggestion.powerThresholdW, 24, 'max(12*2, 12+3, 3) = 24');
  },

  'Grenzwerte sind wie vorgesehen gesetzt'() {
    assert.strictEqual(START_THRESHOLD_W, 20, 'Start ab 20 W');
    assert.strictEqual(MAX_DURATION_MS, 3 * 60 * 60 * 1000, 'Aufzeichnung hoechstens 3 Stunden');
    assert.strictEqual(MAX_WAIT_MS, 24 * 60 * 60 * 1000, 'Warten auf den Start hoechstens 24 Stunden');
  },

  'Aufzeichnung beginnt erst beim Ueberschreiten von 20 W'() {
    const rec = createRecording(0);
    addSample(rec, 2, 0);
    assert.strictEqual(hasStarted(rec), false, 'Ruheleistung startet nicht');
    addSample(rec, 19.9, 1 * MIN);
    assert.strictEqual(hasStarted(rec), false, 'knapp unter der Schwelle startet nicht');
    addSample(rec, 20, 2 * MIN);
    assert.strictEqual(hasStarted(rec), false, 'genau auf der Schwelle startet nicht');
    addSample(rec, 20.1, 3 * MIN);
    assert.strictEqual(hasStarted(rec), true, 'darueber startet');
    assert.strictEqual(rec.startedAt, 3 * MIN, 'Startzeitpunkt ist das erste Ueberschreiten');
  },

  'die Zeitgrenze laeuft erst ab dem Start'() {
    const rec = createRecording(0);
    // Zwei Stunden Leerlauf vor dem Start duerfen die Frist nicht anknabbern
    addSample(rec, 2, 0);
    addSample(rec, 2, 120 * MIN);
    assert.strictEqual(isExpired(rec, 200 * MIN), false, 'ohne Start laeuft nichts ab');
    assert.strictEqual(remainingMs(rec, 200 * MIN), MAX_DURATION_MS, 'volle Zeit steht noch zur Verfuegung');

    addSample(rec, 500, 130 * MIN); // jetzt startet es
    assert.strictEqual(remainingMs(rec, 130 * MIN), MAX_DURATION_MS);
    assert.strictEqual(isExpired(rec, 130 * MIN + MAX_DURATION_MS - 1000), false, 'kurz davor nicht abgelaufen');
    assert.strictEqual(isExpired(rec, 130 * MIN + MAX_DURATION_MS), true, 'bei der Grenze abgelaufen');
    assert.strictEqual(remainingMs(rec, 130 * MIN + MAX_DURATION_MS + 99999), 0, 'nie negativ');
  },

  'das Warten auf den Start ist begrenzt'() {
    const rec = createRecording(0);
    addSample(rec, 2, 0);
    assert.strictEqual(isWaitExpired(rec, MAX_WAIT_MS - 1000), false);
    assert.strictEqual(waitRemainingMs(rec, 0), MAX_WAIT_MS);
    assert.strictEqual(isWaitExpired(rec, MAX_WAIT_MS), true, 'nach der Wartefrist wird abgebrochen');

    // Nach dem Start gibt es keine Wartefrist mehr
    const started = createRecording(0);
    addSample(started, 500, 0);
    assert.strictEqual(isWaitExpired(started, MAX_WAIT_MS * 2), false);
  },

  'die Ruheleistung vor dem Start bleibt erhalten, waechst aber nicht unbegrenzt'() {
    const rec = createRecording(0);
    // Lange Wartezeit mit vielen Messwerten im Leerlauf
    for (let i = 0; i < 500; i++) addSample(rec, 2, i * MIN);
    assert.ok(rec.samples.length <= 20, `Leerlauf-Messwerte begrenzt, sind ${rec.samples.length}`);
    assert.ok(rec.samples.length > 0, 'aber nicht alle verworfen');

    addSample(rec, 400, 500 * MIN);
    addSample(rec, 400, 530 * MIN);
    addSample(rec, 2, 540 * MIN);
    const r = analyze(rec);
    assert.ok(r, 'nach dem Start muss sich auswerten lassen');
    assert.strictEqual(r.idlePowerW, 2, 'Ruheleistung stammt aus den behaltenen Leerlaufwerten');
  },

  'eine ueber Stunden laufende Aufzeichnung bleibt auswertbar'() {
    // Programm mit langer Einweichphase, das die Zeitgrenze fast ausschoepft
    const rec = createRecording(0);
    addSample(rec, 1, 0);
    addSample(rec, 300, 10 * MIN);
    addSample(rec, 300, 40 * MIN);
    addSample(rec, 0, 50 * MIN);
    addSample(rec, 0, 100 * MIN);
    addSample(rec, 300, 110 * MIN);
    addSample(rec, 300, 140 * MIN);
    addSample(rec, 1, 170 * MIN);
    const r = analyze(rec);
    assert.ok(r, 'auch eine lange Aufzeichnung muss auswertbar sein');
    assert.strictEqual(r.longestPauseMinutes, 60, 'die lange Einweichphase wird erkannt');
    assert.strictEqual(r.suggestion.finishDelayMinutes, 90, 'ceil(60 * 1.5)');
  },

  'Vorschlag laesst denselben Waschgang korrekt erkennen'() {
    // Ein Vorschlag ist nur brauchbar, wenn der FinishDetector damit genau den
    // Waschgang, aus dem er stammt, richtig bewertet: waehrend der Pause noch
    // laufend, nach dem Ende fertig.
    const pairs = [
      [0, 2], [1, 2],
      [2, 100], [3, 100], [4, 100], [5, 100],
      [6, 1], [7, 1], [8, 1],
      [9, 100], [10, 100], [11, 100],
      [12, 2],
    ];
    const r = analyze(record(pairs));
    const d = new FinishDetector(r.suggestion);

    for (const [minute, watt] of pairs) d.update(watt, minute * MIN);
    assert.strictEqual(d.state, STATE.RUNNING, 'direkt nach dem Programmende noch nicht fertig');

    // Ruhe bis die vorgeschlagene Verzoegerung abgelaufen ist
    const end = 12 + r.suggestion.finishDelayMinutes;
    for (let m = 13; m <= end; m++) d.update(2, m * MIN);
    assert.strictEqual(d.state, STATE.FINISHED, 'nach Ablauf der Verzoegerung fertig');
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log(`  ok  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FEHLER  ${name}\n          ${err.message}`);
  }
}
console.log(failed ? `\n${failed} Test(s) fehlgeschlagen.` : '\nAlle Calibration-Tests bestanden.');
process.exit(failed ? 1 : 0);
