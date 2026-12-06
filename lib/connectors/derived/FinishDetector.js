'use strict';

/**
 * FinishDetector.js -- erkennt aus einer Folge von Leistungswerten, wann ein
 * Waschgang/Trockengang wirklich beendet ist. Rein synchron, kein I/O, eine
 * Instanz je ueberwachtem Geraet.
 *
 * Das eigentliche Problem: Wasch- und Trockenprogramme haben Phasen, in denen
 * die Leistungsaufnahme minutenlang nahe null liegt, obwohl das Programm noch
 * laeuft (Einweichen, Wasserwechsel, Trommelpausen, Abkuehlen). Ein einfaches
 * "Leistung unter Schwellwert = fertig" meldet deshalb viel zu frueh.
 *
 * Zwei Bedingungen muessen gemeinsam erfuellt sein, damit FERTIG gemeldet wird:
 *
 *   finishDelayMinutes  Die Leistung muss ununterbrochen so lange unter dem
 *                       Schwellwert liegen. Kommt sie vorher zurueck, faengt
 *                       die Frist von vorn an. Das ueberbrueckt Programmpausen.
 *
 *   minRuntimeMinutes   Vorher muss insgesamt so lange Leistung ueber dem
 *                       Schwellwert geflossen sein. Das verhindert, dass ein
 *                       kurzer Einschaltmoment (Tuer auf, Display an) als
 *                       vollstaendiger Waschgang durchgeht.
 *
 * Zustaende: IDLE -> RUNNING -> FINISHED -> RUNNING (freilaufend, kein
 * manuelles Quittieren noetig).
 *
 * WICHTIG fuer den Aufrufer: update() muss auch dann regelmaessig aufgerufen
 * werden, wenn KEIN neuer Messwert vorliegt (dann mit dem zuletzt bekannten
 * Wert). Der Detektor hat keine eigene Uhr -- ohne solche Zeit-Ticks wuerde
 * eine still stehende Maschine die finishDelay-Frist nie ueberschreiten.
 */

const STATE = { IDLE: 'IDLE', RUNNING: 'RUNNING', FINISHED: 'FINISHED' };

class FinishDetector {
  constructor(options) {
    this.configure(options);
    this.state = STATE.IDLE;
    this.runtimeMs = 0;          // aufsummierte Zeit oberhalb des Schwellwerts
    this.belowSince = null;      // Beginn der laufenden Unterschreitung
    this.lastAt = null;          // Zeitstempel des letzten update()
    this.lastWasAbove = false;
    this.startedAt = null;       // Beginn des aktuellen Zyklus
    this.endedAt = null;         // Ende der Leistung (belowSince) beim Wechsel auf FINISHED
  }

  /** Schwellwerte aendern, ohne den laufenden Zustand zu verwerfen. */
  configure({ powerThresholdW, minRuntimeMinutes, finishDelayMinutes }) {
    this.powerThresholdW = powerThresholdW;
    this.minRuntimeMinutes = minRuntimeMinutes;
    this.finishDelayMinutes = finishDelayMinutes;
  }

  get isFinished() {
    return this.state === STATE.FINISHED;
  }

  /** Fuer das virtuelle Schalter-Geraet: an waehrend des Betriebs, aus im Ruhezustand und wenn fertig. */
  get isRunning() {
    return this.state === STATE.RUNNING;
  }

  /** Nach einem Reset in der Weboberflaeche: sauber von vorn beginnen. */
  reset() {
    this.state = STATE.IDLE;
    this.runtimeMs = 0;
    this.belowSince = null;
    this.lastAt = null;
    this.lastWasAbove = false;
    this.startedAt = null;
    this.endedAt = null;
  }

  /**
   * Reine Beschreibung des Zustands fuer die Anzeige; aendert nichts.
   * durationMs endet bei FINISHED am Leistungsende, nicht nach der finishDelay-Frist.
   * @returns {{stage: string, reason: string, durationMs: number, finishInMs: (number|null)}}
   */
  describe(now) {
    const dur = (end) => (this.startedAt === null ? 0 : Math.max(0, end - this.startedAt));
    if (this.state === STATE.FINISHED) return { stage: 'done', reason: 'finished', durationMs: dur(this.endedAt), finishInMs: null };
    if (this.state === STATE.IDLE) return { stage: 'idle', reason: 'waiting', durationMs: 0, finishInMs: null };
    if (this.belowSince === null) return { stage: 'running', reason: 'powerAbove', durationMs: dur(now), finishInMs: null };
    if (this.runtimeMs < this.minRuntimeMinutes * 60000) return { stage: 'finishing', reason: 'tooShort', durationMs: dur(now), finishInMs: null };
    return {
      stage: 'finishing', reason: 'pause', durationMs: dur(now),
      finishInMs: Math.max(0, this.finishDelayMinutes * 60000 - (now - this.belowSince)),
    };
  }

  /**
   * @param {number} powerW aktuelle Leistung in Watt
   * @param {number} now    Zeitstempel in Millisekunden
   * @returns {{state: string, changed: boolean, isFinished: boolean}}
   */
  update(powerW, now) {
    const above = powerW > this.powerThresholdW;
    const before = this.state;

    if (above) {
      if (this.state === STATE.RUNNING) {
        // Nur Zeit zwischen zwei unmittelbar aufeinanderfolgenden Messwerten
        // oberhalb des Schwellwerts zaehlt als Laufzeit. So bleibt die Summe
        // korrekt, auch wenn die Messwerte unregelmaessig eintreffen.
        if (this.lastWasAbove && this.lastAt !== null) this.runtimeMs += now - this.lastAt;
      } else {
        // IDLE oder FINISHED: ein neuer Zyklus beginnt.
        this.state = STATE.RUNNING;
        this.runtimeMs = 0;
        this.startedAt = now;
        this.endedAt = null;
      }
      // Leistung ist da: eine eventuell laufende Frist ist hinfaellig.
      this.belowSince = null;
    } else if (this.state === STATE.RUNNING) {
      if (this.belowSince === null) this.belowSince = now;
      const pausedMs = now - this.belowSince;
      if (pausedMs >= this.finishDelayMinutes * 60000 && this.runtimeMs >= this.minRuntimeMinutes * 60000) {
        this.state = STATE.FINISHED;
        this.endedAt = this.belowSince;
      }
    }

    this.lastWasAbove = above;
    this.lastAt = now;
    return { state: this.state, changed: this.state !== before, isFinished: this.isFinished, isRunning: this.isRunning };
  }
}

const STAGES = ['idle', 'running', 'finishing', 'done'];

module.exports = { FinishDetector, STATE, STAGES };
