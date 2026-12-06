# Sonne & Lüften: Spezifikation (Stand 2026-12-01, Phase 1a und 1b; NICHT GEBAUT bis zur Freigabe)

Owner-Entscheidungen: Entscheider im Klima-Kern (kein Modul: Module haben weder Lese- noch Schreibzugriff auf Entitäten), Ausgänge sind nur lesbare Entitäten, die Steuerung machen normale Regeln. Sturm und Frost werden vom Entscheider NIRGENDS gelesen oder angezeigt (eigene Warner); nur die Startregel-Vorlagen dürfen sie optional als Bedingung vorschlagen. Es gibt keine Stufe 9. Sechs Bereiche: Wintergarten Ost, Süd, West und Haus Ost, Süd, West (kein Norden). Wintergarten hat einen eigenen Temperaturfühler und nutzt das Wohnzimmer-Thermostat (Soll, Referenz). Dachüberstand und Verschattung spielen keine Rolle. Aktoren sind dem Entscheider egal. Phase 2 (Lüftung, Anwesenheit) ist unten nur skizziert und wird später gebaut.

## 1. Grundsätze

- Reines Modul `lib/climate/sunvent.js` (keine I/O, kein `arbiter`, kein `command(`, kein `warning.`), aufgerufen in `Climate.tick()` NACH `zonesStep`.
- Ausgänge: Entitäten des Connectors `climate`, Capabilities `measurement`/`signal` (nicht steuerbar, `CONTROLLABLE` in `lib/core/arbiter.js:10`). Keine Variablen (Variablen dürfen Regeln, Seite und Chat schreiben).
- Ohne Konfiguration entstehen KEINE neuen Entitäten und kein Verhalten ändert sich.
- Keine Migration, kein neuer Timer (60-s-Tick, plus Neuberechnung 2 s nach Änderung beobachteter Entitäten über `this.watch`), keine Umgebungsvariable, kein ausgehender Aufruf, keine Geheimnisse. Standard: nichts schaltet; die Seite fährt nichts.
- `facadeGain`, Signal `solarGain.*`, `INPUTS`, das `/shading`-Preset und die Warner bleiben UNVERÄNDERT (Tests `test/climate-signals-test.js:12-19` etc.).
- Fallen im Bestand: `Climate._publish()` macht einen Voll-Sync (`lib/core/registry.js:71-80`): neue Items MÜSSEN in denselben Publish. Jede Attributänderung löst `state.changed` aus (`registry.js:100-105`): Attribute nur bei Entscheidungswechseln ändern, Live-Zahlen nur in die API; Begründungsparameter beim Wechsel einfrieren. `zonesStep` leert `this.watch` (`climate.js` ca. 557): Entitäten des Entscheiders erst NACH `zonesStep` hinzufügen; `onVar` (ca. 756) muss auf spätere Variablen reagieren (Phase 2). Regel-Cooldown 60 s verbraucht Flanken: alle Vorlagen `cooldownSeconds: 0`. Sommersperre der Zonen setzt das Soll auf 5 °C: ein Soll unter 10 °C gilt als 'kein Heizziel'.

## 2. Konfiguration (Einstellungszeile `climate.sunvent`, JSON)

```
{ warmDayC: 20,                                    // Lage 1: Vorhersage max heute >= warmDayC (aus < warmDayC-1)
  areas: [{ id, name, facadeId,                    // max 16
    roomEntityId,                                  // PFLICHT, capability 'setpoint' (HCU-Heizgruppe): S = value, R_heat = attrs.actualTemperature
    temperatureEntityId: null,                     // optional capability 'temperature': R_cool (Wintergarten-Fühler); sonst R_cool = R_heat
    coolAboveC: 24, warmMarginK: 2, useSunMaxK: 3, // Wintergarten-Empfehlung coolAboveC 26
    closeAboveWm2: 200, openBelowWm2: 80,          // Direktstrahl auf der Wand (wallBeam)
    closeDwellMin: 5, openDwellMin: 20,
    leadMin: 45, cloudyPct: 80,
    glareGuard: false, glareMaxElevDeg: 25 }] }
```

Validierung (streng, unbekannter Schlüssel -> 400 mit `path`, atomar, bei 400 wird nichts geschrieben): Capabilities geprüft; Hausseite (`climate.facades`) muss existieren; IDs als Slug (Funktion `slugIds(list)` aus `Climate.saveFacades` `climate.js` ca. 168-181 in eine Modulfunktion ziehen, Verhalten unverändert, abgedeckt durch `test/climate-shading-test.js:308-383`); `openBelowWm2 <= closeAboveWm2`; `coolAboveC` 15-35, Wm² 0-1500, Verweilzeiten 0-240, `leadMin` 0-180, `glareMaxElevDeg` 5-45, `warmDayC` 10-30, `useSunMaxK` 0-10, `warmMarginK` 0-10. Schlüsselnamen enden nie auf pass|secret|token|apikey|pin(s).

Zustand (Einstellungszeile `climate.sunvent.state`, nur bei Übergängen geschrieben): `{areas:{[id]:{stage, ep, heat, hot, warm, cap}}, warmDay}` mit jeweils `{on}`. Laufende Verweilzeit (`since`) nur im Speicher; nach Neustart beginnt sie neu. Speichern eines Bereichs setzt Latches NICHT zurück (sonst würden Rollläden öffnen); ein gelöschter Bereich verliert seinen Zustand.

## 3. Abgeleitete Größen

```
geoOn(t)  = elev(t) >= 5 && |Δaz(t)| <= 80                          // ponytail: 5°/80° fest
soon      = !geoOn(now) && ∃k∈{10,20,..,leadMin}: geoOn(now+k min)  // astro.sunPosition
wallBeam(ghi, h, az, facAz, doy):                                    // Direktstrahl W/m² auf senkrechter Wand
  if ghi==null || h < 3 || |Δaz| >= 90: return 0
  s = sin h; G0 = 1361·(1+0.033·cos(2π·doy/365))·s; kt = clamp(ghi/G0, 0, 1)
  df = kt<=0.22 ? 1-0.09kt : kt<=0.8 ? 0.9511-0.1604kt+4.388kt²-16.638kt³+12.336kt⁴ : 0.165
  return round(min(1000, ghi·(1-df)/s) · cos h · cos Δaz)
Lage W (ohne summerMode, das liest der Entscheider nicht):
  mt = Vorhersage temperature.maxToday
  if mt != null: W = heatExpected-Signal===true ? 2 : warmDay.on ? 1 : 0   // warmDay: an mt>=warmDayC, aus mt<warmDayC-1; heatExpected hat eigene Hysterese (>26 / <25)
  else:          W = Kalender-Jahreszeit 'summer' ? 1 : 0                 // Rückfall, nie 2
S = Heizgruppe.value (nur wenn >= 10, sonst ungültig); R_heat = Heizgruppe.attrs.actualTemperature; R_cool = temperatureEntityId ?? R_heat
```

Plausibilität `wallBeam`: Süd 21. Juni Mittag klar ca. 380 W/m²; West h=10° klar 600-850; bedeckt (kt~0,2) < 10; Süd Winter klar h=15° ca. 900.

## 4. Latches, Episode, Ratsche

```
latch(p, onC, offC, now, onMs, offMs)  // zweiseitig; "durchgehend gehalten": ein einziger gegenläufiger Messwert setzt die Verweilzeit zurück
stepArea(st, a, x):
  if x.ghi==null || location.fallback || !facade: return {stage: st.stage ?? 0, available:false, why}   // alles eingefroren
  b = wallBeam(...); W = Lage
  st.ep = latch(st.ep,
     on : b >= closeAbove [Verweil closeDwell]  ODER  (W==2 && (soon||geoOn) && !(cloud>=cloudyPct)) [sofort],
     off: W==2 ? (!geoOn && !soon) [sofort] : b <= openBelow [Verweil openDwell])
  fehlt R_heat/R_cool: zugehörige Latches einfrieren (nie bekannt => aus, why.p.noRoom)
  st.heat = latch(R_heat <= S-0.2, R_heat >= S+1.0)      // S ungültig => aus
  st.cap  = latch(R_cool >= C+useSunMaxK, R_cool <= C+useSunMaxK-0.5)
  st.hot  = latch(R_cool >= C, R_cool <= C-0.5)
  st.warm = latch(R_cool >= C-warmMargin, R_cool <= C-warmMargin-0.5)
  if !st.ep.on: st.stage = 0; useSun = false
  else:
    if st.heat.on && !st.cap.on && W <= 1: t = 0, useSun = true
    else: t = W==0 ? (st.hot.on||st.cap.on ? 1 : 0) : W==1 ? (st.hot.on ? 3 : st.warm.on ? 2 : 1) : (st.hot.on ? 3 : 2); useSun = false
    if a.glareGuard && W <= 1 && t == 0 && elev <= glareMaxElevDeg: t = 1     // Blendschutz, useSun bleibt
    st.stage = max(st.stage, t)                                                // RATSCHE: innerhalb einer Episode nur steigen
    useSun = useSun && st.stage <= t
  Wechsel => why/p einfrieren, Logeintrag code 'sunvent.stage' {area, from, to}, Zustand speichern
```

Takt: 60-s-Tick plus 2 s nach Ecowitt-Sendung (Strahlungsquelle steckt in `_inputIds`, `climate.js` ca. 117).

## 5. Entscheidungstabelle (zugleich Testmatrix; innerhalb einer Episode gilt die Ratsche)

| W | Episode | Heizbedarf | R_cool | Stufe | useSun |
|---|---|---|---|---|---|
| beliebig | aus | - | - | 0 | nein |
| 0 | an | ja | < C+3 | 0 (1 mit glareGuard bei h<=25°) | ja |
| 0 | an | nein | < C | 0 (1 mit glareGuard) | nein |
| 0 | an | - | >= C oder Deckel | 1 | nein |
| 1 | an | ja | < C+3 | 0 (bzw. 1 mit glareGuard) | ja |
| 1 | an | nein | < C-2 / >= C-2 / >= C | 1 / 2 / 3 | nein |
| 2 | an (auch proaktiv) | ignoriert | < C / >= C | 2 / 3 | nein |
| Daten fehlen | - | - | - | letzter Wert, `available:false` | letzter Wert |

## 6. Jahreszeiten ohne Monatsdatum

- Winter (Lage 0): wenig, tiefe Sonne; `wallBeam` bewertet klare Wintersonne trotzdem stark. Haus: Stufe 0 + 'Sonne nutzen', solange Raum unter Soll+1 K; erst ab C Stufe 1. Wintergarten: Sonne nutzen bis Wintergarten C+3 K (Empfehlung C 26 -> 29), dann Stufe 1, gehalten bis die Sonne geht. Blendschutz optional (`glareGuard`). Markise im Winter: Vorlagen-Option über die vorhandene Bedingung `season` (/calendar).
- Frühling/Herbst: Lage hängt am Tagesmaximum (stabil über den Tag, kein Flattern). Kühle Morgen: Sonne nutzen bis Soll+1 K, danach steigt die Stufe (0 -> 2 -> 3) und bleibt bis Episodenende. Bei Soll 21 / C 24 / Marge 2 ist das Band für Stufe 1 in Lage 1 bewusst leer.
- Sommer: Lage 1 Beschattung gestaffelt nach Raum; Lage 2 vorausschauend Stufe 2 (Sonne in <= 45 min, Bewölkung < 80 %), Stufe 3 bei heißem Raum, nie 'Sonne nutzen'. Wolken beenden eine laufende Lage-2-Episode nicht.
- Kalender-Jahreszeit nur als Rückfall (Vorhersage fehlt) und als Vorlagen-Bedingung, nie als Haupteingang.

## 7. Datenausfall, Neustart, Zeit

Fehlt Einstrahlung oder ist der Ort ein Fallback: Bereich veröffentlicht den letzten Wert mit `available:false`, Latches eingefroren (Regeln sehen 'nicht erreichbar': Trigger/Bedingung falsch; kehrt der gleiche Wert zurück, keine Flanke; bewusste Abweichung vom 'null + unavailable'-Kommentar in `climate.js` ca. Zeile 8, dort dokumentieren). Fehlt der Raumwert: Raum-Latches eingefroren. Fehlt die Vorhersage: Kalender-Rückfall, nie Lage 2. Fehlt Bewölkung: klar. Neustart: Stufe und Latches gespeichert. Zeitumstellung: keine Uhrzeiten im Entscheider (nur Sonnenstand und ms-Abstände); Uhrzeiten stehen nur in den Regeln.

## 8. Entitäten (Connector `climate`, Raum = Raum der Heizgruppe)

- `area:<id>` / `stage`: capability `measurement`, Werte 0..3.
- `area:<id>` / `useSun`: capability `signal`.
- Attribute nur bei Entscheidungswechsel: `{why:{key,p}, lage, episode, sunOnWall, pendingTo, pendingAtMs}`; `why.key` aus: noFacade, noData, noSun, useSun, sunOk, glare, cap, mild, warm, hot, hotDay, proactive. Namen `climate.sig.sunvent.*` in der Haushaltssprache (de+en).

## 9. API (nur Admin-Port, in `createClimateRoutes`, `index.js` ändert sich nicht)

Phase 1a: `GET /api/v1/climate/sunvent` (Einstellungen, Ansicht je Bereich: Stufe, verfügbar, useSun, why, Live-Werte beam, Höhe/Azimut, R_heat, R_cool, S, Lage, Bewölkung, pending; Entitäts-IDs; Zeitzone). `PUT /api/v1/climate/sunvent` (ganze Liste, atomar). `POST /api/v1/climate/sunvent/test` (rein, ohne Verweilzeit und Ratsche; Eingaben `{beamWm2|ghiWm2, elevDeg, sunOnWall, soon, R_heat, R_cool, S, maxTodayC, cloudPct, season}`; erzeugt keine Entität, kein Publish, keinen Befehl).
Phase 1b: Seite `/sunvent` ('Sonne & Lüften', NAV Klima), im Warner-Stil (einklappbare Karte je Bereich mit Status-Chip 'Keine', 'Sonne nutzen', 'Leicht', 'Mittel', 'Voll', 'Keine Daten', 'wechselt um HH:MM'; Begründung; Werte jetzt; Formular; Test mit Werten; Startregeln; Regeln, die den Bereich nutzen), Kopfkarte `warmDayC` und 'Was fehlt' (Strahlung, Ort, Vorhersage, Heizgruppe, Hausseiten; NIE Sturm/Frost), Logik in `/static/sunvent.mjs` (kein Inline-Script, `createElement`/`textContent`, `device-picker.mjs`), `POST /api/v1/climate/sunvent/areas/:id/rules`, `conflicts` im GET. Eigene Seite, weil `test/fake-hcu-test.js:514` genau vier Warner festlegt und `test/climate-shading-test.js:222` die Kartenreihenfolge von /shading festnagelt.

## 10. Startregeln je Behangart (Phase 1b)

Gemeinsam: nur `shutter`-Entitäten oder `shutter`-Gruppen (Schloss/anderes -> 400); Regeln `enabled:false`, `cooldownSeconds:0`, Kategorie 'Sonne & Lüften', ID `sunvent-<bereich>-<art>`, kein `managedBy`, zweiter Aufruf 409; Hauptregel `respectOverride:true`, Trigger 'Stufe wechselt' (ohne Zielwert), erster Treffer gewinnt; Vorlagen nutzen nur `=`-Vergleiche auf `stage` (nie `>=` bei Sturm-Optionen); Positionen trägt der Owner beim Anlegen ein; Sturm-/Frost-Optionen nur anbieten, wenn die Warn-Entität existiert, als OPTIONALER erster Zweig 'Warnung = true -> keine Aktion' (nie als `!= true`-Bedingung, die bei fehlendem Warner dauerhaft blockiert). KEINE eigene 'Bei Sturm einfahren'-Regel.
- Rollo: [Option Sturm] -> keine Aktion; `Stufe = 0` und Sonnenhöhe > 8° -> offen; `Stufe >= 1` und (Uhrzeit dayFrom..23:59 ODER erster Aktor unter L) -> L. Optional Morgenregel um dayFrom (07:00): `Stufe >= 1` -> L.
- Raffstore: [Optionen] -> keine Aktion; `Stufe = 0` und Sonnenhöhe > 8° -> hoch; `Stufe 1 oder 2` und Frühschutz -> 100 % mit Lamellen T (halb gekippt); `Stufe 3` und Frühschutz -> 100 % mit Lamellen 100 % (zu). Morgenregel wie Rollo.
- Markise: [Option Sturm, Vorschlag an] -> keine Aktion; `Stufe = 0` -> ein (auch nachts); `Stufe >= 1` (ab Stufe 1: Schatten/Blendschutz) und Uhrzeit >= dayFrom und [Option] Jahreszeit nicht Winter -> aus. Morgenregel um dayFrom.
- Konfliktliste: Rollläden, die in einer eingeschalteten `climate-shade-*`- UND einer eingeschalteten `sunvent-*`-Regel stecken (Empfehlung an den Owner: pro Hausseite nur eines).

## 11. Dateien

Neu: `lib/climate/sunvent.js`, `lib/web/admin-static/sunvent.mjs` (1b), `test/climate-sunvent-test.js` (1a), `test/sunvent-routes-test.js` (1b). Ändern: `lib/climate/climate.js`, `lib/climate/routes.js`, `lib/climate/pages.js` (`sunventPage`), `lib/web/adminShell.js:22` (NAV `['/sunvent','nav.climate.sunvent']`), `lib/web/app/i18n-de.mjs`, `i18n-en.mjs`, `help-index.mjs` (`page.climate.sunvent`; kurz 1-2 Sätze, lang 3-6 Zeilen), `package.json` (beide Testskripte in die Kette), README (Seitentabelle; Zeile ca. 105 'generated rules are created switched on' ist falsch, Code legt sie AUS an: korrigieren), `docs/automation.md`, `variables.md`, `flows.md`, `permissions.md`, `architecture.md`, `cron.md`, `tests.md`, `OWNER-NOTES.md`. Bestehende Testzeilen: NUR Anhängen in `test/i18n-pages-test.js:67` (`'/sunvent'` an MIGRATED_PAGES) und `:70` (`'sunvent.mjs'` an MIGRATED_MODULES) (Owner freigegeben); sonst keine.

## 12. Tests 1a (`test/climate-sunvent-test.js`; injizierte Uhr, `openDb(':memory:')`, Berlin)

1 Validierung inkl. Deny (unbekannter Schlüssel, falsche Capability, fehlende Hausseite, Wertebereiche, openBelow>closeAbove, Slug/Dubletten). 2 wallBeam (Nacht, hinter der Wand, klar tief West >600, bedeckt <10, Süd Mittag ~380, monoton in kt). 3 Lage (27->2, 22->1, 18->0, Hysterese 20/19 und 26/25, Vorhersage fehlt -> Kalender Juli 1, April 0, nie 2). 4 Jede Zeile der Tabelle (reines `decide`). 5 Verweilzeit (4:59 nein, 5:00 ja, Ausreißer setzt zurück, durchbrochene Wolken halten, 1-min-Ticks). 6 Ratsche (Raum fällt/Lage sinkt -> keine Senkung; Episodenende -> 0). 7 Lage 2 durch Wolken (hält bis Geometrie-Ende; Start bei >=80 % Bewölkung nicht vorausschauend; fehlende Bewölkung = klar). 8 Vorausschauend mit echtem Sonnenstand (Ost 21. Juni früh, West mittags). 9 useSun (Band S-0,2/+1,0, Deckel, Lage 2 nie, Soll < 10 °C). 10 Wintergarten R_heat/R_cool getrennt. 11 glareGuard. 12 Jahreszeiten-Szenarien über einen Tag mit 5-min-Ticks, synthetischer Klarhimmel: 21.12. Süd (0 mit useSun); 21.12. Wintergarten (0 -> 1 am Deckel, gehalten); 21.3. kühler Morgen, Max 21 (0 mit useSun -> 2 -> 3); 21.6. Lage 2 Ost (2 vor dem Sonnentreffer); 21.9. tiefe Sonne Süd; Juli ohne Vorhersage; Mitternacht mit Lagewechsel (Stufe bleibt 0). 13 Datenausfall (Wert bleibt, available:false, Latches eingefroren, Rückkehr ohne Wertänderung; Raum fehlt; Fallback-Ort). 14 Neustart mit gleicher DB; Speichern setzt nichts zurück. 15 Zeitumstellung 29.3./25.10. kein Sprung. 16 Kein Arbiter-Aufruf (Stub wirft); statisch: sunvent.js enthält kein 'arbiter', 'command(' oder 'warning.'. 17 Ohne Konfiguration bleiben Klima-Items unverändert. 18 Attribute stabil (kein state.changed bei bloßen Zahlenänderungen). 19 API: 400 schreibt nichts, Test-Endpunkt rein (Registry-Snapshot gleich, 0 Publishes), 401 ohne Sitzung bei Admin-Passwort.
Tests 1b: Seite de/en; Hilfe-IDs; Vorlagenform je Art (Zweige, Bedingungen, cooldown 0, aus, respectOverride); 409; Schloss -> 400; Sturm-Option nur wenn die Entität existiert; Simulator (Stufe 2 um 05:00 bei geschlossenem Rollo -> keine Aktion, 08:00 -> Aktion; Stufe 0 bei h < 8° -> nichts); Konfliktliste.

## 13. Lüftung

Zusammengeführt in §17 (gebaut in den Phasen L1 bis L3).

## 14. Erklärung und Log (Paket P1, gebaut; Quelle: `docs/sunvent-explain-sim-spec.md`)

Live, Probe und (später) Simulation nutzen denselben reinen Kern in `lib/climate/sunvent.js`: `evaluateArea(rt, a, w)` (Geometrie -> `stepArea` -> `pendingOf` -> `explain` -> `journal`, Rückgabe `{r, view, attrs, expl, entries}`), `explain` (sprachneutral `{key, stage, target, p, facts:[[code, params]]}`), `journal` (Einträge nur bei Ereignissen: `decision`, `wait`, `waitEnd`, `hold`, `lage`, `data`, `dataBack`, `room`, `roomBack`), `probe` (die Logik des Test-Werkzeugs) und `pendingOf` (Wartezeit 'wechselt um'). `lib/climate/sunventText.js` `render(expl|entry, lang, tz)` macht daraus den Satz (Hauptsatz aus `climate.sig.sunvent.why.*`, Fakten aus `sunvent.fact.*`, Dezimalkomma per `i18n.fmtNumber`, Uhrzeiten per `hhmm`; nur Zahlen und Bereichsnamen, nie eine Entitäts-ID; wirft nie, im Fehlerfall `''`). Additiv ohne Verhaltensänderung: `latch` merkt `at` (nur Speicher, `persist` lässt es weg), `geometry` liefert `soonMin`, `stepArea` liefert `p.cause` (`radiation`|`location`) und `t` (Ziel der Tabelle, vor der Ratsche). `HEAT_EXPECTED(cfg)` in `signals.js` ist die einzige Kopie der Hysterese-Kanten des Signals `heatExpected`.

Im Live-Pfad (`Climate.sunventStep`) liegen die Journal-Einträge des Ticks in `climate.svEntries` und im Ringpuffer (Paket P2, Abschnitt 15); `sunvent.stage` wird seit P2 nicht mehr geschrieben. Die API-Ansicht `GET /api/v1/climate/sunvent` liefert je Bereich zusätzlich `explainText` (aktueller Zustand inkl. 'warum nicht', Haushaltssprache); `whyText` bleibt. `POST .../sunvent/test` liefert zusätzlich `text`. Test: `test/sunvent-explain-test.js` (Hilfsmodul `test/fixtures/sunvent-world.js`).

## 15. Entscheidungslog (Paket P2, gebaut; Quelle: `docs/sunvent-explain-sim-spec.md` Abschnitt 3)

- **Ring und Kurve (nur Speicher, `lib/climate/sunventLog.js`):** höchstens 200 Einträge je Bereich `{at, area, kind, from?, to?, stage, key, facts}`; `wait`, `waitEnd` und `hold` ersetzen den letzten Eintrag gleicher Art, wenn er jünger als 2 min ist. Ein Neustart beginnt mit `restore` (nur für Bereiche mit gespeicherter Stufe); Speichern erzeugt `config` mit 'alt -> neu' (Entitäten mit Namen, nie mit ID; ein neuer Bereich erzeugt keinen Eintrag, ein unverändertes Speichern auch nicht). Ein gelöschter Bereich verwirft Ring und Kurve. Kurve: alle 5 min `{t, stage, beam}`, 288 Punkte. Beides geht beim Neustart verloren; die dauerhafte Spur ist das Systemlog.
- **Dauerhafte Spur (`log()`, Texte in der Haushaltssprache):** `sunvent.decision` `{area, from, to, why, text}` (höchstens 50 je Bereich und Ortstag, danach einmal `sunvent.capped` `{area}`), `sunvent.data`/`sunvent.dataBack` `{cause, areas, text}` (eine Zeile je Ursache und Tick für alle Bereiche), `sunvent.room` `{area}`, `sunvent.restored` `{areas}` (einmal je Start), `sunvent.config` `{area, changes}`. Keine IDs, keine Geheimnisse. `sunvent.stage` bleibt nur im Katalog für alte Zeilen.
- **API (nur Admin-Port):** `GET /api/v1/climate/sunvent/log?area=<id>&kind=<art[,art]>&since=<ms>&limit=<=200>` -> `{entries:[{at, kind, from, to, stage, key, text}], curve, tz}`, neueste zuerst; unbekannter Bereich 404, falsche Art/`since`/`limit` 400 mit `path`, ohne Sitzung bei gesetztem Passwort 401.
- **Seite:** je Bereichskarte der aufklappbare Abschnitt 'Entscheidungen' (Hilfe `sunvent.log`): 24-h-Zeitleiste (SVG per `createElementNS`, Treppenlinie Stufe, gestrichelt Sonne an der Wand, Punkte an Wechseln, Tooltip als `<title>`), Filter-Chips Alle/Wechsel/Warten-Halten/Daten/Einstellungen; geladen erst beim Aufklappen. Der Statusbereich zeigt `explainText`.
- Speicherbedarf: siehe `docs/architecture.md` (ca. 0,5 MB bei 6, ca. 1,3 MB bei 16 Bereichen).

## 16. Simulation (Paket P3, gebaut; Quelle: `docs/sunvent-explain-sim-spec.md` Abschnitt 4)

- **Zweck:** einen Tag mit derselben Logik wie im Betrieb durchrechnen, ohne etwas zu speichern oder zu fahren. `lib/climate/sunventSim.js` (rein; nur das Aufteilen in Häppchen ist asynchron): Eingabeprüfung, Wettervorlagen, Stützstellen, Raummodell, Schleife über `evaluateArea` mit frischen Zustandsobjekten und zwischengespeicherten Sonnenpositionen je Durchlauf. Keine zweite Kopie der Regeln: Lage, Hysterese (`HEAT_EXPECTED`), Wartezeiten, Ratsche und Texte (`sunventText.render`, Haushaltssprache) sind die des Livepfads.
- **Route (nur Admin-Port, Sitzung bei gesetztem Passwort, sonst 401):** `POST /api/v1/climate/sunvent/simulate` mit `{date:'YYYY-MM-DD' (2000-2100), from?, to? ('00:00' bis '24:00'), stepMin? (1|2|3|5|10, Standard 5), areaIds? | area? (ungespeicherter Bereich, geprüft wie das Einstellungs-PUT, Fehlerpfad `area.<feld>`; ohne beides alle gespeicherten Bereiche), warmDayC?, scenario ('summerHot'|'cloudyGaps'|'springMild'|'winterClear'|'autumnLowSun'|'outageNoon'|null), points?:{ghi?,cloud?,maxToday?:[[HH:MM, Zahl|null],...]}, room?:{mode:'model'|'fixed'|'points', startC, heatC, setpointC, gainK, tauH, points?}, rules?, shutterStartPct?}`. Ohne Vorlage braucht es Strahlungs-Stützstellen (sonst 400 `scenario`). Antwort `{date, tz, stepMin, warnings, areas:[{id, name, series:{t,stage,useSun,beam,ghi,room,avail}, changes:[{t,from,to,text}], entries:[{t,kind,text}], summary:{moves, minutesPerStage, firstShadeAt, lastOpenAt}}]}`. 400 mit `path` (`date`, `stepMin`, `from`, `to`, `areaIds[i]`, `area.<feld>`, `points.<reihe>[i]`, `room.<feld>`, ...), 429 `code:'busy'` bei einem zweiten gleichzeitigen Lauf, 503 `code:'timeout'` nach 3 s.
- **Grenzen:** höchstens 600 Schritte je Bereich (400 `stepMin`), Bereiche x Schritte höchstens 3000 (400 `areaIds`), nur ein Lauf zugleich, ein `setImmediate` nach jedem Bereich, Abbruch nach 3 s. Zeitumstellungstage: die Schritte laufen in ms ab lokaler Mitternacht (`zonedMs`), der 29.3. hat 276, der 25.10. 300 Schritte bei 5 min. Ort nur Ersatzwert: Lauf mit Warnung `locationFallback` (der Bereich hält dann die Stufe).
- **Vorlagen** (deterministisch, Klarhimmel nach Haurwitz `1098 sin h e^(-0,057/sin h)`): `summerHot` Faktor 0,95, Bewölkung 10 %, Höchstwert 31 °C; `cloudyGaps` 15 min Sonne / 25 min Faktor 0,25 im Wechsel, 65 %, 24 °C; `springMild` 0,9, 21 °C, Raum startet bei 19,8 °C; `winterClear` 0,9, 3 °C; `autumnLowSun` 0,9, 17 °C; `outageNoon` wie `summerHot`, 11:30-13:00 kein Strahlungswert. Bewölkung der drei letzten: 30/10/40 %. Eigene Stützstellen (linear, `null` = kein Wert bis zur nächsten Stelle, vor/nach den Enden gilt der Endwert) überschreiben die Reihe der Vorlage.
- **Raummodell (grobe Annahme):** `R += dh * (gainK * beam/100 * D[stufe] - (R - startC) / tauH)`, `D = [1; 0,55; 0,3; 0,1]`; Standard Haus `gainK` 1,0 / `tauH` 4 h, mit eigenem Fühler 2,5 / 2 h (dann ist `heatC` der feste Heizungswert); Soll `setpointC` 21. Modus `fixed`: Raum bleibt `startC`; `points`: Raum aus Stützstellen.
- **Zustandslos:** die Simulation liest nur Konfiguration, Hausseiten, Ort, Kalender-Einstellungen und die `heatExpected`-Schwellen; sie schreibt keine Einstellung, ruft weder `registry.sync` noch `log()`, Arbiter oder `ruleStore.save` und lässt Ring und Kurve unberührt (`sunventSim.js` enthält `evaluateArea(`, aber nicht `stepArea(`, `setSetting`, `registry.sync`, Arbiter, `command(`, `.send(`, `log(`).
- **Abweichung zum Betrieb:** Live kommen Werte unregelmäßig (Ecowitt etwa 60 s), die Simulation rechnet in festen Schritten: Wartezeiten ('wechselt um') weichen bis zu einen Schritt ab. Das Raummodell ist keine Messung.
- **`rules:true` (P4, gebaut):** wertet alle Regeln aus, die die Stufe oder `useSun` des Bereichs lesen (wie `sunventUsers`; ausgeschaltete werden gerechnet und mit `enabled:false` markiert), je Schritt mit `engine.evaluate` (Kontext wie im Betrieb: `calendar.context`, `ignoreDwell`, leerer `triggerState`, leeres `onceFired`). Werte: die Stufe der Simulation (Vorher-Wert echt, der erste Schritt hat keine Vorgeschichte, löst also nichts aus); Aktorpositionen sind virtuell, starten bei `shutterStartPct` (Standard 100) und folgen jedem 'würde fahren'; alle anderen gelesenen Geräte gelten als nicht erreichbar (benannt in `rulesUnavailable`, keine Warn-Werte). Zeit-Auslöser (Morgenregel) über das Fenster Vorschritt -> Schritt. Antwort je Bereich: `rules: [{t, rule, enabled, branch, moves:[{name, level, tilt}] | reason, text}]` (`reason`: `noBranch`, `noAction`), `rulesCount`, `rulesUnavailable`; Warnungen `rulesNotSimulated` (immer) und `rulesNone` (keine Regel liest eine Stufe: leere Listen, kein Fehler). Nie ein Befehl: `sunventSim.js` kennt weder Regelspeicher noch Arbiter, die Regeln werden nur gelesen (Kopie). Nicht simuliert: manuelles Übersteuern und Sperrzeiten (Leases), Wartezeit nach Auslösung (Vorlagen haben 0), Ausnahmen, Werte fremder Geräte. Die Regeln laufen in Listenreihenfolge auf einem gemeinsamen Wertesatz.
- **Seite:** Karte `#sv-sim` 'Tag simulieren' (Hilfe `sunvent.sim`, Browser-Modul `/static/sunvent-sim.mjs`): Datum (Vorschlag je Vorlage), Wetter, Schritt, Von/Bis, Bereich (alle / ein gespeicherter / 'Formularwerte von Bereich X (ungespeichert)'), Stützstellen-Tabelle, Raummodell, Häkchen 'Startregeln mitrechnen' (deaktiviert, 'folgt'). Ergebnis je Bereich: Zusammenfassung, Diagramm (Treppenlinie Stufe, gestrichelt Sonne an der Wand, optional Raumtemperatur, grau = keine Daten, Punkte an Wechseln mit Tooltip), Liste der Wechsel mit Begründung, aufklappbar alle Einträge. Jede Bereichskarte hat 'Diesen Bereich simulieren' (belegt die Auswahl mit den Formularwerten).
- **Test:** `test/sunvent-sim-test.js`, `test/sunvent-sim-rules-test.js` (P4), Überblick `docs/tests.md`.

## 17. Lüftung (Phase 2, gebaut L1 bis L3; Quelle: `docs/sunvent-vent-plan.md`; ersetzt den früheren Entwurf §13)

Nur Entscheidung, keine Steuerung: Regeln fahren die Fenster über den Arbiter. Eigener reiner Kern `lib/climate/sunventVent.js`, Texte `renderVent` in `sunventText.js`, Anbindung in `climate.js` (`ventStep`, nach den Sonnenbereichen im selben Publish). Einstellungszeile `climate.sunvent.vent` = `{vents:[...]}` (max. 8), Zustand `climate.sunvent.ventState` (nur bei Übergängen geschrieben, bewusst getrennt von `climate.sunvent.state`). Eigene Routen, Seite, Simulator und Log (L2, L3); `sunvent.js` und das Verhalten der Sonne bleiben unverändert.

- **Bereich:** Raumfühler (Pflicht, `temperature`), optional Regenmelder (`rain`), Variable 'Jemand zuhause' (boolean), Anwesenheitsmelder (`presence`/`motion`) mit Haltezeit; Schwellen `hotC` 25, `bigHeatC` 28, `nightTargetC` 21, `minOutdoorC` 12, `deltaK` 2, `coolMode` auto/on/off, `coolForecastC` 26, `rainHoldMin` 30, `openDwellMin`/`closeDwellMin` 10. Validierung streng mit `path`; 400 schreibt nichts.
- **Stufen** 0..3: oben `[0,50,100,100]` %, unten `[0,0,0,100]` %. Seit 2026-12-03 je Bereich als Tabellen einstellbar (Standard = diese Werte): Haupttabelle `top1..3`/`bottom1..3` (oben 50/100, unten 0/50/100, nie kleiner als die Vorstufe) und milde Tabelle `mildTop1..3`/`mildBottom1..3` (Standard 50/0, 50/0, 100/50), gewählt über `mildWhen` (`off` Standard, `season` = alles außer Sommer, `forecast` = Höchstwert 24 h unter `coolForecastC`, Schalter `hot`, Start mild). `bottomMinOutdoorC` (0 = aus, Neuanlage in der Oberfläche 16) deckelt die Stufe, solange es draußen kälter ist und die untere Stellung > 0 wäre (Zugluft, Schlüssel `draftCap`, Hysterese 1 K). Sicherheit gilt unabhängig von der Tabelle. Tabellenwechsel bei gleicher Stufe: Journal `table`, keine Wartezeit. Die Sicherheitsregel schließt, sobald irgendein Fenster (Gruppen aufgelöst) nicht zu ist; Startregeln brauchen `positions.bottomHalf`, wenn eine aktive Tabelle unten 50 nutzt. Entitäten (Connector `climate`, Gerät `vent:<id>`): `top`, `bottom` (measurement, %), `allowed` (signal); nicht steuerbar; immer verfügbar.
- **Vorrang:** 1 Sicherheit (sofort, ohne Wartezeit, Stufe 0, `allowed=false`): Regenmelder unbekannt, Regen (aus erst nach Haltezeit), niemand zuhause, Anwesenheit unbekannt (zählt wie abwesend), Raum- oder Außenwert fehlt; 2 Pause (Variable `climate-pause-vent-<id>`: Stufe bleibt, `allowed` bleibt); 3 Nachtkühlung; 4 Hitze. Wartezeit je Richtung, übernommen wird das aktuelle Ziel. Hysterese 0,5 K, Außenbedingung (`deltaK`, `minOutdoorC`) mit 1 K.
- **Anwesenheit:** Klima-Modus 'Abwesend' -> weg; Variable false -> weg, true -> da (nie gesetzte Variable `raw === ''` = unbekannt); Melder anwesend oder innerhalb der Haltezeit -> da; sonst unbekannt.
- **Nacht:** Sonnenhöhe < 0; Ersatz-Standort zählt als Tag. Sturm und Frost liest der Entscheider nirgends.
- **Schließt im Zweifel** (Abweichung von der Sonne, die die letzte Stufe hält): fehlende Daten bedeuten `allowed=false`. Vor `ready()` entscheidet die Lüftung nichts und veröffentlicht nur den gespeicherten Stand. Ein HCU-Ausfall lässt den Entscheider schließen, während Befehle scheitern: die Prüfung der Sicherheitsregel (L2) deckt das ab.
- **Log:** `vent.decision`, `vent.safety` (nur beim Wechsel erlaubt -> gesperrt), `vent.restored`, `vent.config`, `vent.capped` (50 je Bereich und Tag); Ring 200 und Kurve 288 Punkte im Speicher (`vtLog`).
- **Test:** `test/sunvent-vent-test.js` mit `test/fixtures/vent-world.js`.
- **Routen (nur Admin-Port, Sitzung bei gesetztem Passwort, sonst 401):** `PUT /api/v1/climate/sunvent/vents` (ganze Liste, 400 mit `path` schreibt nichts; Antwort ist die Sicht von `GET /api/v1/climate/sunvent`, dort `vent:{settings, defaults, items, missing}`), `POST .../vents/test` (rein), `POST .../vents/<id>/rules` (drei Startregeln, immer ausgeschaltet, `cooldownSeconds:0`; Sicherheitsregel mit `respectOverride:false` und, auf Wunsch, Prüfung alle 10 min; Sturm nur als optionaler Zweig, Frost wird nicht angeboten), `POST .../vents/simulate` und `GET .../vents/log`.
- **Seite (L2/L3):** Kopfkarte `#sv-vent-head` (Hilfe `sunvent.vent`), eine einklappbare Karte je Bereich (Chip zu / oben halb / oben offen / oben und unten / gesperrt / Pause, 'wechselt um', Begründung, Werte jetzt, Formular, Test mit Werten, Fold 'Entscheidungen' mit Filtern Alle/Wechsel/Sicherheit/Warten/Einstellungen und 24-h-Zeitleiste, Regeln, Dialog), Logik in `sunvent.mjs` (kein eigenes `sunvent-vent.mjs`, damit `test/i18n-pages-test.js` unverändert bleibt). Im Server-HTML kein Wort Sturm oder Frost.
- **Log-Route:** `GET /api/v1/climate/sunvent/vents/log?vent=<id>&kind=<art[,art]>&since=<ms>&limit=<=200>` -> `{entries:[{at, kind, from, to, level, key, text}], curve:[{t, stage (= Stufe), beam:null, r, o}], tz}`, neueste zuerst; Arten `decision`, `wait`, `waitEnd`, `safety`, `safetyBack`, `pause`, `pauseEnd`, `cooling`, `config` (`VT_KINDS`); unbekannter Bereich 404, falsche Art/`since`/`limit` 400 mit `path`. Der Helfer `Climate.logQuery` ist mit der Sonnen-Log-Route geteilt (Verhalten der Sonne unverändert).
- **Simulation (L3):** `POST /api/v1/climate/sunvent/vents/simulate` mit `{date, from?, to?, stepMin?, ventIds? | vent? (ungespeichert, Fehlerpfad `vent.<feld>`), scenario, points?:{ghi?, outdoor?, max24h?, rain?, home?}, room?:{mode:'model'|'fixed'|'points', startC (22), gainK (0,5), tauH (4), ventK (1), points?}, rules?, shutterStartPct?}`. `rain` und `home` sind Stufen `[[HH:MM, 0|1|null]]` (`1` = Regen bzw. jemand zuhause, `null` = unbekannt; vor dem ersten Punkt: trocken bzw. zuhause). Außentemperatur je Vorlage als Halbkosinus (Minimum 05:00, Maximum 15:00): `summerHot` 18/31, `cloudyGaps` 15/24, `springMild` 8/21, `winterClear` -4/3, `autumnLowSun` 7/17, `outageNoon` 18/31 °C; `max24h` = Höchstwert, die Strahlung kommt aus der Vorlage der Sonne. Raummodell: `R += dh*(gainK*ghi/100 - (R-O)/tauH - ventK*[0; 0,5; 1; 1,6][stufe]*(R-O))`. Antwort `{date, tz, stepMin, warnings, vents:[{id, name, series:{t, top, bottom, allowed, room, outdoor}, changes, entries, summary:{moves, minutesPerLevel, firstOpenAt, lastCloseAt}, rules?, rulesCount?, rulesUnavailable?}]}`; Warnungen `locationFallback` (der ganze Tag zählt als Tag), `noPresence` (weder Schalter noch Melder: unbekannt, zu), `rulesNotSimulated`, `rulesNone`. Grenzen und Belegt-Flag (`svSimBusy`, mit der Sonne geteilt: 429 auch gegen einen laufenden Sonnenlauf) wie §16. Nicht nachgebildet: Pausenvariable, Klima-Modus 'Abwesend'. Die Simulation ruft `evaluateVent` (derselbe Schritt wie live), nie `stepVent`, schreibt, veröffentlicht und befehligt nichts. Live = Simulation ist getestet (gleiche Wetter- und Flag-Reihe, 5-min-Schritte). `missing` enthält `rain`, wenn ein Bereich keinen Regenmelder hat (nur ein Hinweis, keine Pflicht auf dem Server); die Seite belegt in neuen Entwürfen einen einzigen vorhandenen Melder vor und fragt vor dem Anlegen der Startregeln ohne Melder einmal nach.
- **Tests:** `test/sunvent-vent-test.js` (L1), `test/sunvent-vent-routes-test.js` (L2), `test/sunvent-vent-sim-test.js` (L3).

Seite (Zusatz 2026-12-02): Die Lüftung hat eine eigene Seite `/ventilation` („Lüften“); `/sunvent` heißt „Sonnenschutz“. Ein Browser-Modul für beide, Hilfe-Einträge `sunvent.vent` usw. zeigen weiter auf `/sunvent`; API, Entitäten, Regel-IDs und Kategorie „Sonne & Lüften“ unverändert.
