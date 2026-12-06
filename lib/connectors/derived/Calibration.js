'use strict';

/**
 * Calibration.js -- wertet die Leistungswerte eines aufgezeichneten Waschgangs
 * aus und leitet daraus passende Schwellwerte fuer den FinishDetector ab.
 * Reine Funktionen, kein I/O (das Aufzeichnen selbst steuert index.js).
 *
 * Warum ueberhaupt kalibrieren: die richtigen Werte haengen vom Geraet ab.
 * Eine Maschine mit 6 W Standby-Anzeige braucht einen anderen Schwellwert als
 * eine, die im Leerlauf 0,5 W zieht; und ein Programm mit langer Einweichphase
 * braucht eine laengere Verzoegerung als eines ohne. Geraten wurde in der
 * ersten Projektfassung -- genau das war die Ursache fuer Fehlmeldungen.
 *
 * Hinweis: Die Homematic-IP-Schnittstelle bietet keinen Zugriff auf den
 * Verbrauchsverlauf der App. Eine Kalibrierung muss deshalb einen echten
 * Waschgang neu mitschneiden.
 */

/** Ab dieser Leistung gilt das Geraet bei der Auswertung grob als "in Betrieb". */
const RUNNING_HINT_W = 3;

/**
 * Ab dieser Leistung gilt der Waschgang als tatsaechlich begonnen. Erst dann
 * laeuft die eigentliche Aufzeichnung (und ihre Zeitgrenze) los.
 *
 * Zweck: zwischen dem Klick auf "Kalibrieren" und dem Start der Maschine
 * liegen in der Praxis Minuten bis Stunden (einraeumen, Programm waehlen,
 * Startvorwahl). Ohne dieses Abwarten wuerde die Zeitgrenze bereits im
 * Leerlauf verstreichen. Der Wert liegt bewusst deutlich ueber jeder
 * ueblichen Standby-Leistung (beobachtet: 6 W bei einem Trockner), damit ein
 * beleuchtetes Display den Start nicht vortaeuscht.
 */
const START_THRESHOLD_W = 20;

/**
 * Laenge der Aufzeichnung ab dem Start, nach der automatisch ausgewertet wird.
 * Drei Stunden decken auch lange Wasch- und Trockenprogramme samt Nachlauf ab.
 * Ohne diese Grenze liefe eine vergessene Kalibrierung endlos weiter und das
 * Geraet wuerde nie melden, weil es im Zustand "lernt" haengen bleibt.
 * Ueber die Umgebung nur zu Testzwecken verkuerzbar.
 */
const MAX_DURATION_MS = Number(process.env.ADVANCED_READY_CALIBRATION_MAX_MS) || 3 * 60 * 60 * 1000;

/**
 * So lange wird hoechstens auf den Start der Maschine gewartet. Danach wird
 * abgebrochen, damit eine vergessene Kalibrierung das Geraet nicht dauerhaft
 * stumm haelt.
 */
const MAX_WAIT_MS = Number(process.env.ADVANCED_READY_CALIBRATION_WAIT_MS) || 24 * 60 * 60 * 1000;

/**
 * So viele Messwerte werden aus der Wartezeit aufbewahrt. Sie liefern die
 * Ruheleistung vor dem Start; alles Aeltere ist wertlos und wuerde die
 * Aufzeichnung bei langer Wartezeit nur aufblaehen.
 */
const IDLE_SAMPLES_KEPT = 20;

/**
 * "2 h 35 min" bzw. "9 min" -- fuer Restzeit- und Dauerangaben in der
 * Weboberflaeche. Hier statt in render.js, weil sowohl index.js als auch
 * render.js diese Datei ohnehin schon einbinden.
 */
function formatDuration(ms) {
  const totalMinutes = Math.max(0, Math.round(ms / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (!hours) return `${minutes} min`;
  return minutes ? `${hours} h ${minutes} min` : `${hours} h`;
}

/** `startedAt: null` bedeutet: wartet noch auf den Start der Maschine. */
function createRecording(now = Date.now()) {
  return { createdAt: now, startedAt: null, samples: [] };
}

function hasStarted(recording) {
  return recording.startedAt !== null;
}

/** Verbleibende Aufzeichnungszeit in Millisekunden (nie negativ). */
function remainingMs(recording, now = Date.now()) {
  if (!hasStarted(recording)) return MAX_DURATION_MS;
  return Math.max(0, recording.startedAt + MAX_DURATION_MS - now);
}

/** Verbleibende Wartezeit auf den Start der Maschine. */
function waitRemainingMs(recording, now = Date.now()) {
  if (hasStarted(recording)) return 0;
  return Math.max(0, recording.createdAt + MAX_WAIT_MS - now);
}

/** Zeitgrenze der laufenden Aufzeichnung erreicht (gilt erst nach dem Start). */
function isExpired(recording, now = Date.now()) {
  return hasStarted(recording) && remainingMs(recording, now) === 0;
}

/** Es wurde zu lange vergeblich auf den Start der Maschine gewartet. */
function isWaitExpired(recording, now = Date.now()) {
  return !hasStarted(recording) && waitRemainingMs(recording, now) === 0;
}

function addSample(recording, watt, now = Date.now()) {
  const value = Number(watt);
  const sample = { t: now, w: Number.isFinite(value) ? value : 0 };
  recording.samples.push(sample);

  if (!hasStarted(recording)) {
    if (sample.w > START_THRESHOLD_W) {
      recording.startedAt = now;
    } else if (recording.samples.length > IDLE_SAMPLES_KEPT) {
      recording.samples.splice(0, recording.samples.length - IDLE_SAMPLES_KEPT);
    }
  }
  return recording;
}

function round(value, digits = 1) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * @param {{samples: {t:number,w:number}[]}} recording
 * @returns {null | {
 *   idlePowerW: number, longestPauseMinutes: number, runtimeMinutes: number,
 *   sampleCount: number, durationMinutes: number,
 *   suggestion: {powerThresholdW:number, minRuntimeMinutes:number, finishDelayMinutes:number}
 * }}
 *   null, wenn das Geraet waehrend der Aufzeichnung nie erkennbar lief.
 */
function analyze(recording) {
  const samples = (recording && recording.samples) || [];
  if (samples.length < 2) return null;

  const firstOn = samples.findIndex((s) => s.w > RUNNING_HINT_W);
  if (firstOn === -1) return null;

  let lastOn = firstOn;
  for (let i = samples.length - 1; i > firstOn; i--) {
    if (samples[i].w > RUNNING_HINT_W) { lastOn = i; break; }
  }

  // Ruheleistung: Mittel der Messwerte VOR dem ersten Anlaufen. Gibt es keine
  // (Aufzeichnung startete erst waehrend des Betriebs), wird der kleinste
  // gemessene Wert als Naeherung verwendet.
  const before = samples.slice(0, firstOn);
  const idlePowerW = before.length
    ? before.reduce((sum, s) => sum + s.w, 0) / before.length
    : Math.min(...samples.map((s) => s.w));

  // Laengste Unterschreitung INNERHALB des Laufs. Was nach dem letzten
  // Anlaufen kommt, ist das Programmende selbst und zaehlt nicht als Pause.
  let longestPauseMs = 0;
  let pauseStart = null;
  let runtimeMs = 0;
  let previous = null;

  for (let i = firstOn; i <= lastOn; i++) {
    const sample = samples[i];
    const on = sample.w > RUNNING_HINT_W;
    if (on) {
      // Gleiche Summierung wie im FinishDetector: nur Zeit zwischen zwei
      // unmittelbar aufeinanderfolgenden Betriebs-Messwerten zaehlt.
      if (previous && previous.on) runtimeMs += sample.t - previous.t;
      if (pauseStart !== null) {
        longestPauseMs = Math.max(longestPauseMs, sample.t - pauseStart);
        pauseStart = null;
      }
    } else if (pauseStart === null) {
      pauseStart = sample.t;
    }
    previous = { t: sample.t, on };
  }

  const longestPauseMinutes = longestPauseMs / 60000;
  const runtimeMinutes = runtimeMs / 60000;

  return {
    idlePowerW: round(idlePowerW),
    longestPauseMinutes: round(longestPauseMinutes),
    runtimeMinutes: round(runtimeMinutes),
    sampleCount: samples.length,
    durationMinutes: round((samples[samples.length - 1].t - samples[0].t) / 60000),
    suggestion: {
      // Deutlich ueber der Ruheleistung liegen, aber nie unter 3 W -- sonst
      // wuerde schon ein Messrauschen als "laeuft" durchgehen.
      powerThresholdW: round(Math.max(idlePowerW * 2, idlePowerW + 3, 3)),
      // Die Haelfte der beobachteten Laufzeit als Mindestlaufzeit ist streng
      // genug gegen kurze Impulse und locker genug fuer kuerzere Programme.
      minRuntimeMinutes: Math.max(1, Math.round(runtimeMinutes / 2)),
      // Sicherheitsaufschlag auf die laengste beobachtete Pause, da eine Pause
      // im naechsten Durchlauf etwas laenger ausfallen kann.
      finishDelayMinutes: Math.max(3, Math.ceil(longestPauseMinutes * 1.5)),
    },
  };
}

module.exports = {
  createRecording, addSample, analyze, formatDuration,
  hasStarted, remainingMs, waitRemainingMs, isExpired, isWaitExpired,
  RUNNING_HINT_W, START_THRESHOLD_W, MAX_DURATION_MS, MAX_WAIT_MS,
};
