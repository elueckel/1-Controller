'use strict';

/** Selbsttest fuer FinishDetector. Aufruf: node test/finish-detector-test.js */

const assert = require('assert');
const { FinishDetector, STATE } = require('../lib/connectors/derived/FinishDetector');

const MIN = 60000;
const defaults = { powerThresholdW: 8, minRuntimeMinutes: 2, finishDelayMinutes: 4 };

/** Spielt eine Reihe von [Minute, Watt]-Paaren ab und liefert das letzte Ergebnis. */
function play(detector, steps) {
  let result;
  for (const [minute, watt] of steps) result = detector.update(watt, minute * MIN);
  return result;
}

const tests = {
  'vollstaendiger Zyklus meldet fertig'() {
    const d = new FinishDetector(defaults);
    // 3 Minuten Betrieb, danach Ruhe
    const r = play(d, [[0, 100], [1, 100], [2, 100], [3, 0], [4, 0], [5, 0], [6, 0], [7, 0]]);
    assert.strictEqual(r.state, STATE.FINISHED);
    assert.strictEqual(r.isFinished, true);
  },

  'meldet nicht vor Ablauf der Verzoegerung'() {
    const d = new FinishDetector(defaults);
    // Ruhe ab Minute 2, Frist von 4 Minuten waere erst bei Minute 6 um
    const r = play(d, [[0, 100], [1, 100], [2, 100], [3, 0], [4, 0], [5, 0]]);
    assert.strictEqual(r.state, STATE.RUNNING);
  },

  'kurzer Impuls gilt nie als Waschgang'() {
    const d = new FinishDetector(defaults);
    d.update(100, 0);          // nur ein kurzer Moment Leistung
    d.update(0, 0.2 * MIN);
    for (let m = 1; m <= 90; m++) {
      const r = d.update(0, m * MIN);
      assert.notStrictEqual(r.state, STATE.FINISHED, `darf bei Minute ${m} nicht fertig sein`);
    }
  },

  'Programmpause wird ueberbrueckt'() {
    const d = new FinishDetector(defaults);
    // 2 Minuten Betrieb, 3 Minuten Pause (kuerzer als die Frist), weiter, dann echtes Ende
    let r = play(d, [[0, 100], [1, 100], [2, 100], [3, 0], [4, 0], [5, 0]]);
    assert.strictEqual(r.state, STATE.RUNNING, 'Pause allein darf nicht fertig melden');
    r = play(d, [[6, 100], [7, 100]]);
    assert.strictEqual(r.state, STATE.RUNNING);
    r = play(d, [[8, 0], [9, 0], [10, 0], [11, 0]]);
    assert.strictEqual(r.state, STATE.RUNNING, 'Frist laeuft erst ab Minute 8');
    r = play(d, [[12, 0]]);
    assert.strictEqual(r.state, STATE.FINISHED);
  },

  'Rueckkehr der Leistung kurz vor Fristende verhindert die Meldung'() {
    const d = new FinishDetector(defaults);
    play(d, [[0, 100], [1, 100], [2, 100], [3, 0], [4, 0], [5, 0], [6, 0]]);
    let r = d.update(0, 6.9 * MIN);   // Frist waere bei Minute 7 abgelaufen
    assert.strictEqual(r.state, STATE.RUNNING);
    r = d.update(100, 6.95 * MIN);    // Maschine laeuft doch weiter
    assert.strictEqual(r.state, STATE.RUNNING);
    r = d.update(100, 7.5 * MIN);
    assert.strictEqual(r.isFinished, false, 'die alte Frist darf nicht nachtraeglich greifen');
  },

  'neuer Zyklus startet ohne Quittierung'() {
    const d = new FinishDetector(defaults);
    let r = play(d, [[0, 100], [1, 100], [2, 100], [3, 0], [4, 0], [5, 0], [6, 0], [7, 0]]);
    assert.strictEqual(r.state, STATE.FINISHED);
    r = d.update(100, 8 * MIN);
    assert.strictEqual(r.state, STATE.RUNNING);
    assert.strictEqual(r.changed, true);
    assert.strictEqual(d.runtimeMs, 0, 'Laufzeit muss fuer den neuen Zyklus bei null beginnen');
  },

  'Laufzeit summiert sich ueber mehrere Betriebsphasen'() {
    const d = new FinishDetector({ ...defaults, minRuntimeMinutes: 3 });
    // Zwei Phasen von je 2 Minuten, jede allein zu kurz, zusammen aber genug
    play(d, [[0, 100], [1, 100], [2, 100]]);   // 2 Minuten
    play(d, [[3, 0], [4, 100], [5, 100], [6, 100]]); // weitere 2 Minuten
    const r = play(d, [[7, 0], [8, 0], [9, 0], [10, 0], [11, 0]]);
    assert.strictEqual(r.state, STATE.FINISHED);
  },

  'Zeit-Tick ohne neuen Messwert laesst die Frist ablaufen'() {
    const d = new FinishDetector(defaults);
    play(d, [[0, 100], [1, 100], [2, 100], [3, 0]]);
    // Nur noch Ticks mit demselben (letzten bekannten) Wert
    const r = play(d, [[4, 0], [5, 0], [6, 0], [7, 0]]);
    assert.strictEqual(r.state, STATE.FINISHED);
  },

  'describe(): Stufen, Countdown und Dauer ohne Wartefrist'() {
    const d = new FinishDetector(defaults);
    assert.deepStrictEqual(d.describe(0), { stage: 'idle', reason: 'waiting', durationMs: 0, finishInMs: null });
    play(d, [[0, 100], [1, 100], [2, 100]]);
    let v = d.describe(2 * MIN);
    assert.deepStrictEqual([v.stage, v.reason, v.durationMs], ['running', 'powerAbove', 2 * MIN]);
    play(d, [[3, 0]]);
    v = d.describe(3 * MIN);
    assert.deepStrictEqual([v.stage, v.reason, v.finishInMs], ['finishing', 'pause', 4 * MIN]);
    play(d, [[5, 0]]);
    assert.strictEqual(d.describe(5 * MIN).finishInMs, 2 * MIN);
    play(d, [[6, 100]]); // Pause vorbei: zurueck zu running
    assert.strictEqual(d.describe(6 * MIN).stage, 'running');
    play(d, [[7, 0], [8, 0], [9, 0], [10, 0], [11, 0]]);
    v = d.describe(11 * MIN);
    assert.deepStrictEqual([v.stage, v.reason, v.durationMs, v.finishInMs], ['done', 'finished', 7 * MIN, null]);
  },

  'describe(): kurzer Ausschlag ist finishing/tooShort und wird nie done'() {
    const d = new FinishDetector(defaults);
    play(d, [[0, 100], [1, 0], [10, 0], [20, 0]]);
    const v = d.describe(20 * MIN);
    assert.deepStrictEqual([v.stage, v.reason], ['finishing', 'tooShort']);
    assert.notStrictEqual(d.state, STATE.FINISHED);
  },

  'reset() loescht Dauer'() {
    const d = new FinishDetector(defaults);
    play(d, [[0, 100], [3, 100], [4, 0], [9, 0]]);
    assert.strictEqual(d.describe(9 * MIN).durationMs, 4 * MIN);
    d.reset();
    assert.strictEqual(d.startedAt, null);
    assert.strictEqual(d.endedAt, null);
    assert.strictEqual(d.describe(9 * MIN).durationMs, 0);
  },

  'reset() beginnt sauber von vorn'() {
    const d = new FinishDetector(defaults);
    play(d, [[0, 100], [1, 100], [2, 100], [3, 0], [4, 0], [5, 0], [6, 0], [7, 0]]);
    assert.strictEqual(d.isFinished, true);
    d.reset();
    assert.strictEqual(d.state, STATE.IDLE);
    assert.strictEqual(d.runtimeMs, 0);
    // Nach dem Reset darf reine Stille nicht sofort wieder fertig melden
    const r = play(d, [[8, 0], [20, 0]]);
    assert.strictEqual(r.state, STATE.IDLE);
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
console.log(failed ? `\n${failed} Test(s) fehlgeschlagen.` : '\nAlle FinishDetector-Tests bestanden.');
process.exit(failed ? 1 : 0);
