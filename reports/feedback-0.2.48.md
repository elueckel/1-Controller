# Feedback zu 0.2.48

**Stand 2026-12-07: Punkte 1–16 und "Schon bekannt" sind umgesetzt (noch nicht in einem Build).** Details: `reports/plan-feedback-0.2.48.md`. Die Prüfpunkte an der echten Anlage unten bleiben offen.
Gesamteindruck: auf gutem Weg.

## Alle Dashboards
1. Zeitraum (Heute / 7 Tage / Monat / Jahr) lässt sich nicht umschalten. Muss auch mit nur einem Tag Daten gehen. Gleiches bei Wetter.
   - **Fehler bestätigt und nachgestellt.** Ursache: `lib/web/admin.js:323` trennt `?...` ab und gibt es nur als `params` weiter; `lib/dashboards/routes.js:346` liest es aus `url` und findet nichts. Betrifft Zeitraum und Raumwahl auf allen Admin-Dashboards (ohne Admin geht es). Die Tests rufen die Route direkt auf und haben es deshalb nicht bemerkt.
   - Gleiches Muster, laut Code, noch nicht ausprobiert: `lib/history/costsRoutes.js:112` (Details/Bericht auf Energiekosten) und `lib/web/mailReportsRoutes.js:73` (Vorschau der Mail-Berichte).

## Energie
2. Kacheln: passen.
3. Energiefluss: Batterie waagrecht links neben das Haus (9 Uhr) statt schräg unten.
4. Tagesverlauf: Gestaltung überarbeiten, die Vorhersage liegt unkoordiniert daneben (Screenshot liegt vor).
   - Gesehen: PV-Prognose beginnt erst ca. 12:30, Lücke zu den Messwerten (Ende ca. 11:20), kein Vergleich Prognose/Ist am Vormittag.
   - Gesehen: vier überlagerte Linien, Netz und Haus verdecken sich; Ladestand laut Hinweistext rechts, im Bild nicht vorhanden; Diagramm nutzt die Breite schlecht, Hinweistext schmal.
   - Idee: Prognose über den ganzen Tag gestrichelt in PV-Farbe, "jetzt"-Linie, Flächen statt vieler Linien, Batterie/Ladestand als eigener schmaler Streifen.
5. Ausblick 7 Tage: es erscheinen nur 3 Tage. Klarer machen, dass es eine Prognose (auch des Verbrauchs) ist.
6. Kosten unten: deutlicher sagen, was das ist und für welchen Zeitraum.

## Klima
7. Reiter "Klima" in "Heizung" umbenennen.
8. "kWh je Heizgradtag" ist unverständlich (und die Karte steht allein in ihrer Reihe).
9. Heizvorschau: ebenfalls nur 3 Tage.
10. Heizquellen "An ab (W) 20": verständlich erklären.

## Aufzeichnung (Assistent)
11. "Alle aufzeichnen" mit einem Klick, Standard 7 Tage, änderbar.
12. Wetter: Aufzeichnung aktiv anbieten, Standard 365 Tage.
13. Dauer und Dichte einstellbar, in Stufen: bis 30 Tage alle Werte; danach (Monat bzw. halbes Jahr, wählbar) Stundenwerte; danach Tageswerte (Min/Max), unbegrenzt.

## Wetter
14. Dashboard wirkt durcheinander: Anordnung und Werte überarbeiten.

## Manager
15. Etwas aufräumen. Plan 36 h (PV erwartet) passt; Batteriekapazität sieht sich der Anwender noch an.
16. Prioritäten und Verbraucher besser erklären (Hilfe / Texte).

## Schon bekannt (aus dem Ansehen mit Beispieldaten)
- Energie-Ausblick: "Bezug bis 7 / Rest bis 3 kWh" ist schwer verständlich.

## An der echten Anlage noch zu prüfen
- Liefert die HCU Temperatur und Ventilstellung der Heizgruppen?
- Werden die Messwerte oft genug aufgefrischt (sonst schaltet der Manager nicht)?
- Welcher Vorhersage-Anbieter ist eingestellt (zu Punkt 5 und 9)?
