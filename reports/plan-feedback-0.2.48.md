## Plan zu reports/feedback-0.2.48.md (Punkte 1–16 und "Schon bekannt")

Es gibt kein `graphify-out/`. Die Aufrufer unten habe ich deshalb von Hand per Grep geprüft.

Die Pakete laufen **nacheinander: A, dann B, dann C**, weil B und C beide `lib/web/admin-static/dashboards.mjs` ändern. Nach jedem Paket: `npm test`.

---

### Paket A: Fehler

**A1. Query geht verloren (Punkt 1).** Ursache: `lib/web/admin.js:323` trennt die Query ab und reicht sie nur als `params` weiter (`:352`).
- Ich habe alle Lesestellen geprüft. Betroffen sind nur diese drei Module:
  - `lib/dashboards/routes.js:346-347`: Seitenbereich, Raumwahl `room`, `/api/v1/dashboards/energy/live?range`.
  - `lib/history/costsRoutes.js:112/115` (Detailseite `?detail&from&to`) und `:156` (`/api/v1/costs/report`). Der Bericht antwortet derzeit **immer 400**.
  - `lib/web/mailReportsRoutes.js:73`: Vorschau `?kind`, derzeit immer 400.
- Diese Module lesen schon richtig aus `params` und bleiben unverändert: `coreApi`, `rulesApi`, `logRoutes`, `aiApi`, `alertsRoutes`, `externalRoutes`, `climate/routes`, `history/routes`, `derived/routes`. Der User-Port liest `req.url` (`userApi.js:300/422`) und ist in Ordnung.
- **Fix:** In den drei Routen `{ url, params = new URLSearchParams(), rawBody, json }` übernehmen und `q = params` setzen. Das eigene `split('?')` und `new URL(url…)` fällt weg. `admin.js` bleibt, wie es ist.
- **Test-Helfer anpassen.** Ein paar Tests rufen die Route direkt mit `url` samt Query auf. Ihre Helfer sollen künftig genau wie `test/history-routes-test.js:39` aufteilen: `const [u, q = ''] = url.split('?')` und `{ url: u, params: new URLSearchParams(q) }`. Betroffen:
  - `test/dashboards-test.js:162`
  - `dashboards-climate-test.js` (Aufruf bei :133)
  - `dashboards-weather-test.js` (:135)
  - `costs-model-test.js` (:141)
  - `costs-pool-test.js` (:221-224)
  - `costs-routes-test.js` (:87-95)
  - `mail-reports-test.js` (:118-120)

  Die Assertions bleiben gleich. Wir korrigieren nur die Annahme im Test-Helfer, die den Fehler verdeckt hat. Bitte als bewusste Teständerung durchwinken.
- **Neuer Regressionstest `test/admin-query-test.js`.** Er läuft über den echten `createAdminServer` auf 127.0.0.1:0, mit `routes: [createDashboardRoutes({...fixture(), now}), createCostsRoutes({costs}), createMailReportsRoutes({mailReports: fake})]`. Die Fixtures kommen aus `test/fixtures/dashboards.js`. Prüfen:
  - `GET /api/v1/dashboards/energy/live?range=month` liefert `range === 'month'`.
  - `/dashboards/energy?range=7d` markiert den 7d-Link mit `class="on"`.
  - `/dashboards/weather?range=7d` enthält `dboard.w.history7`.
  - `/dashboards/climate?room=…` wählt den Raum (`aria-current`).
  - `/api/v1/costs/report?from=D&to=D` gibt 200.
  - `/api/v1/mail-reports/preview?kind=daily` gibt 200.
  - **Abweisung:** `?kind=x` gibt 400. Mit eingeschaltetem Passwort und ohne Session gibt die Live-Route mit Query 401.
  - Den Test in `package.json` `scripts.test` eintragen und in `docs/tests.md` aufnehmen.

**A2. Nur 3 Tage im Ausblick und in der Heizvorschau (Punkte 5 und 9).** Im Code gibt es drei Ursachen:
1. **Alter 3-Tage-Cache nach dem Update.** `forecast_days` stieg von 3 auf 7 (`ForecastConnector.js:30`, OWNER-NOTES:529). Gelesen wird der gespeicherte Cache (`:149-154`). `due()` (`:193-197`) holt aber erst nach `intervalMin` neu, das sind bis zu 360 Minuten. Bis dahin sind nur 3 Tage zu sehen.
   - **Fix:**
     - Im Cache zusätzlich `days: 7` speichern (`:236`, nur bei Open-Meteo, `const DAYS = 7` auch in `buildUrl` nutzen).
     - `_loadCache` setzt `this.outdated = provider === 'open-meteo' && c.days !== DAYS`.
     - `due()` prüft zuerst den bestehenden Fehlerzweig (RETRY_MS, damit nicht im Minutentakt geholt wird), dann `if (this.outdated) return true`.
     - Ein erfolgreicher `_refresh` setzt `outdated = false`.
   - Das bedeutet einen einzigen zusätzlichen Abruf beim ersten Start nach dem Update. Es ist derselbe Host, also kein neuer Outbound.
2. **Tag 4 bis 7 sind kaum zu sehen.** `.dday.dfar` hat `opacity:.72` und einen transparenten Hintergrund (`admin.css:805`), und `TREND_FROM = 3` (`outlook.js:7`). Man sieht also genau 3 kräftige Karten.
   - **Fix:** Opacity und transparenten Hintergrund entfernen, den gestrichelten Rand behalten. In `dayCard` (`routes.js:43`) bei `ahead >= TREND_FROM` die Zeile `T('dboard.o.trend')` ("Tendenz") einfügen. Die Klasse `dfar` bleibt, `dashboards-outlook-test.js:88` prüft darauf.
3. **Wunderground** liefert höchstens 5 Tage. Die Heizvorschau verwirft außerdem Tage mit `tAvg === null` (`dashboards/climate.js:259` `flatMap`).
   - **Fix:** `map` statt `flatMap`. Dann rendert `climateMain` (`routes.js:193-197`) diese Tage mit "–", ohne HGT-Zeile und ohne `Math.round(null)`.
- **Sichtbar machen.** `forecastInfo()` (`weather.js:109-115`) liefert zusätzlich `until` (letztes Datum) und `nextFetchAt` (aus `status()`). `outlookCard` (`routes.js:46-63`) und die Heizvorschau (`routes.js:190-199`) zeigen bei `days.length < DAYS` und einem Anbieter ungleich Wunderground den Hinweis `dboard.o.short`: "Die Vorhersage reicht nur bis {date} ({n} Tage). Nächster Abruf {time}." Die Zeit wird mit `hhmm` formatiert. Für Wunderground bleibt der vorhandene Hinweis `fiveDays`.
- **Tests:**
  - `forecast-test.js`: Ein Cache ohne `days`, frisch geholt, ergibt sofort `due() === true`. Nach erfolgreichem Refresh ist er false. Bei fehlschlagendem Fetch kommt der nächste Versuch erst nach RETRY_MS. Ein Cache mit `days: 7` ist nicht fällig.
  - `dashboards-outlook-test.js`: Ein 3-Tage-Cache zeigt den `dboard.o.short`-Text mit Datum.
  - `dashboards-climate-test.js`: Bei Wunderground ohne Höchstwert für heute werden trotzdem 5 Karten angezeigt.
- Doku: `docs/flows.md` (Forecast-Abschnitt), `docs/cron.md` (due-Regel), `docs/variables.md` (`forecast.cache.days`).

---

### Paket B: Oberfläche

**B3. Batterie auf 9 Uhr.**
- `dashboards-model.mjs:44`: Link `M388 270 L334 270` (beim Entladen umgekehrt).
- `dashboards.mjs:111-112`: Knoten bei (280, 270), r 54. Der ±-Text sitzt bei y 348.
- Den schmalen viewBox (`:85`) auf `'220 0 440 600'` setzen.
- Die Kollision mit der linken Verbraucher-Spalte (x=190, Kurven durch die Batterie) löst **Variante A (mein Vorschlag):** Alle Verbraucher kommen in eine rechte Spalte. `splitLoads` (`:13-21`) liefert dann eine nach Leistung sortierte Liste, höchstens 8, Rest zuletzt. Die Überschrift `dboard.flow.big` (`:106`) entfällt. Große Verbraucher erkennt man an Radius und Strichstärke.
- Tests: `dashboards-test.js:119-127` an das neue Verhalten anpassen (gewünschte Verhaltensänderung) und den Batterie-Link prüfen.

**B4. Tagesverlauf neu.**
- **Was `chart.js` schon kann:** line, area, bar, step; Achsen links, rechts und ein 0/1-Band; Min/Max-Band; Lücken; Downsampling; Hover.
- **Was fehlt:** gestrichelte Linien, eine Zeitmarke, wählbare Breite und Höhe.
- **Warum die Breite schlecht genutzt wird:** Der viewBox hat feste 720 px, dazu kommt `admin.css:793` `max-height:420px`. Auf breiten Seiten wird das Bild dadurch mittig mit Rand dargestellt. Der Hinweistext ist durch `.hint` `max-width:80ch` (`admin.css:104`) schmal.
- **Warum die Prognose erst ca. 12:30 beginnt:** `lib/history/energy.js:123` gibt nur Stunden nach `nowIndex` aus.
- **Warum der Ladestand fehlt:** Die Serie gibt es nur, wenn `batterySoc` eingerichtet ist und Punkte aufgezeichnet hat (`energy.js:197`). Der Hinweistext `dboard.chart.hintDay` verspricht den Ladestand aber immer.
- **Änderungen in `chart.js` (alles optional, Standard unverändert, damit Mail und Verlauf gleich bleiben):**
  - Option `width` (für viewBox und `x1`).
  - Option `plotH`.
  - Serie `dash: true`, ergibt `stroke-dasharray="6 4"`.
  - `marks: [{t,label}]`: senkrechte gestrichelte Linie mit Text.
  - `timeAxis: false`.
- **In `createEnergyView` `forecast` übergeben:** `energy.js:140`, `routes.js:341`, `index.js:445`.
- **In `chart('today')` (`energy.js:184-201`):**
  - Hauptbild: PV als Fläche (`s5`), PV-Prognose über den **ganzen Tag** aus `forecast.pvHours(start, n)` (`s5`, `dash`, t = Stundenmitte), Haus als Linie (`s1`).
  - Rückgabe `strips`:
    - Netz: Fläche `s4`, Plus ist Bezug.
    - Batterie: Leistung `s6` links, Ladestand `s3` rechts in %.
  - Rückgabe außerdem `nowSec`, `hasSoc` und `battery`.
- **`chartSection` (`routes.js:22-31`):** Hauptbild mit `width: 1100` und Jetzt-Marke `T('dboard.chart.now')`, darunter die Streifen mit `plotH: 70`. Die Zeitachse steht nur am letzten Streifen. Eine gemeinsame Legende.
  - Der Hinweis wird dynamisch: Grundtext, dazu `hintSoc` nur wenn der Ladestand da ist. Ist eine Batterie eingerichtet, aber kein Ladestand, kommt `noSoc` mit Link `/recording#energy-screen` (nur Admin).
  - CSS: `#d-chart .hint{max-width:none}`.
  - Keine style-Attribute, das ist CSP-konform für den User-Port.
- **Tests:**
  - `chart-test.js`: viewBox ohne Optionen bleibt `0 0 720`. `width` wirkt. `dash` erzeugt `stroke-dasharray`. `marks` zeichnet eine Linie an der richtigen x-Position.
  - `dashboards-test.js`: Die Prognose hat einen Punkt vor "jetzt". Ohne SoC-Serie erscheint `hintSoc` nicht.

**B5 und "Bezug bis 7 / Rest bis 3".** Nur der Katalog (de/en):
- `dboard.o.title`: "Ausblick 7 Tage (Prognose)".
- `dboard.o.pv`: "PV erwartet", `dboard.o.use`: "Verbrauch erwartet", `dboard.o.import`: "Netzbezug erwartet".
- `dboard.o.sub` neu: "Alles Prognosen: PV aus der Wettervorhersage, Verbrauch aus Ihren letzten 4 Wochen …". Das Wort "blasser" fällt raus.
- `dboard.o.even`: "Bilanz je nach Wetter", `dboard.o.evenRange`: "zwischen {sur} kWh Überschuss und {imp} kWh Netzbezug".

**B6. Kostenkarte.** Titel `dboard.costs.title` wird "Stromkosten". `drawCosts` (`dashboards.mjs:198`) setzt als erste Zeile `t('dboard.costs.what', {range: rangeName(), from, to})`: "Strom aus dem Netz minus Einspeisevergütung, Zeitraum {range} ({from}–{to})". `from` und `to` stehen schon in `data`.

**B7.** `dboard.tab.climate` wird "Heizung" / "Heating". URL `/dashboards/climate` und die App-Navigation "Klima" bleiben (`app-vm-test.js:450/461` prüft darauf).

**B8. kWh je Heizgradtag.**
- Die Karte `d-ceff` (`routes.js:189/201`) entfällt.
- Bei `m.state==='ok'` kommt stattdessen eine dritte Kachel in die obere Reihe (`routes.js:214-215`) mit den Texten `dboard.c.eff.tile` ("Heizstrom je Heizgradtag") und `dboard.c.eff.explain`: "Für jedes Grad, das ein Tag im Mittel unter 15 °C liegt, braucht die Heizung etwa so viel Strom (aus {n} Heiztagen)."
- Ohne Daten gibt es keine Kachel. Der vorhandene `eff.<state>`-Hinweis steht schon in der Vorschau-Karte. `dboard.c.eff.cop` kommt in die Vorschau-Karte (`dashboards-climate-test.js:136` prüft darauf).

**B10.** `dboard.c.src.onW` wird "Gilt als an ab (Watt)". In `heatSourcePicker` (`routes.js:234`) kommt `<span class="hint">` mit `dboard.c.src.onWHint` dazu: "Über dieser Leistung zählt die Quelle als eingeschaltet (Laufzeit, Anzeige an). Standby muss darunter liegen; bei reinen Schaltern ohne Bedeutung."

**B14. Wetter-Dashboard.**
- `weatherMain` und `weatherCharts` (`routes.js:88-141`) werden in Gruppen mit `<h2 class="dgroup">` aufgeteilt:
  - Jetzt: `#d-wtiles`.
  - Wind und Regen: Kompass ds2 und Regen ds2, gleich hoch über das vorhandene `align-items:stretch`.
  - `<div id="d-chart">` mit "Verlauf" (Verlauf ds4, Regentage ds4) und "Vorhersage" (Tageskarten ds4, Stundenkurve ds4).
- Die IDs bleiben, `reloadChart` ersetzt weiter `#d-chart`.
- Wetterkacheln ohne Hero-ds2: in `dashboards.mjs:264` `hero=false`, dazu `#d-wtiles{grid-template-columns:repeat(auto-fit,minmax(160px,1fr))}`. Die 760px-Regel bleibt.
- Test in `dashboards-weather-test.js`: Reihenfolge der Indizes `d-wtiles < d-compass < d-whistory < d-wdays`.

**B15/16. Manager.**
- In `managerMain` (`routes.js:262-270`) die Reihenfolge: Plan, Schalten, Verbraucher, Batterie, Gelernt, Meldungen.
- Den Inhalt von Gelernt und Meldungen in `fold('mgr.learned.fold' / 'mgr.msg.fold', '<div id=…>')` einpacken. Die IDs bleiben (`manager-routes-test.js:118`).
- `mgr.note` als kurze Erklärung in drei Schritten.
- `mgr.cons.title`: "Verbraucher und Priorität". `mgr.cons.hint` erklärt "oben bekommt Überschuss zuerst" und die drei Modi.
- In `manager.mjs:159` je Bedingung den 4. `field`-Parameter mit `mgr.cons.<k>Hint` setzen.
- Neue Hilfe-ID `dboard.managerCons` (title/short/long in de und en) an `m-consumers`.
- Test: `manager-routes-test.js` prüft, dass `m-plan` vor `m-live` steht und `m-learned` in `<details>` liegt.

Für alle neuen Texte gilt: de und en. `i18n-test` prüft, ob beide Sprachen dieselben Schlüssel haben.

---

### Paket C: Aufzeichnung

**Was es schon gibt:**
- Benannte Stufen in `lib/history/downsample.js:221-233`: raw, hour und day. Die Tagesstufe hat Min, Mittel und Max (`store.js:28`). `long` bedeutet 30 Tage roh, 730 Tage stündlich, Tage unbegrenzt.
- Die Retention wird als TEXT-Name gespeichert. **Es braucht keine Migration.**
- Der Dashboard-Assistent (`lib/dashboards/record.js`, `dashboards.mjs:344-399`) fügt nur hinzu. `keep()` verkürzt nie. Er zeigt eine MB-Schätzung (`estimate`).
- `/recording` fragt vor dem Verkürzen nach (`recording.mjs:118-123`).

**C13. Zwei neue Stufen in `RETENTION`:**
- `tier1m: {rawDays:30, hourDays:60, dayDays:null}`
- `tier6m: {rawDays:30, hourDays:210, dayDays:null}`

Dazu `retention.tier1m/tier6m.label/desc` in de und en. In `/recording` erscheinen sie automatisch über `Object.entries(ds.RETENTION)`. Außerdem in `record.js:12` `CHOICES` eintragen.

**C11/12. Ein Klick und Standarddauer.**
- In `record.js` kommt `TAB_DEFAULT = {energy:'standard', climate:'standard', weather:'long'}`. `needs()` und `activate()` nehmen bei Werten, die noch nicht aufgezeichnet werden, `keep(TAB_DEFAULT[tab], old)`. Die `retention` in `change()/every()` (`:30-43`) wird gestrichen.
- `needs()` liefert zusätzlich `retention` je Reiter.
- Dialog (`dashboards.mjs:362-385`):
  - Je Reiter oben ein Feld "Aufbewahrung für alle" (Select), das alle Zeilen setzt.
  - Die Zeilen selbst stehen in einem eingeklappten `<details>` "Einzeln anpassen".
  - Hauptknopf "Alle aufzeichnen" mit Gesamt-MB (`dboard.rec.sum`).
  - Der Knopf in der Leiste heißt ebenfalls "Alle aufzeichnen".
- Wetter aktiv anbieten: Auf dem Wetter-Reiter rendert `dashboardPage` `#d-rec` **über** dem Inhalt (`routes.js:330-331`). `loadNeeds` setzt `dboard.rec.weatherOffer` mit MB, solange Wetterwerte fehlen.
- Bestehende Aufbewahrungen bleiben unberührt: Der Dialog übergeht schon aufgezeichnete Werte, `keep()` bleibt, `/recording` fragt vor dem Verkürzen.

**Tests:**
- `downsample-test.js`: Grenzen von tier1m und tier6m prüfen.
- `dashboards-test.js:131-155`:
  - Die Erwartungen an die neuen Standards anpassen: climate wall wird `standard`, weather windDir wird `long` (gewünschte Änderung).
  - `activate` mit `tier6m` wird angenommen. `raw3` wird weiter abgewiesen.
  - `all` bleibt erhalten (`:151`).
  - `estimate('interval',60,'tier6m')` liefert die erwartete Formel.
- `recording-page-test.js`: Option `tier6m` mit `data-raw="30" data-hour="210"`.

**Doku:** `docs/variables.md:128` (Stufen), `docs/OWNER-NOTES.md` (Entscheidungen).

---

### Owner-Entscheidungen mit meinem Vorschlag
1. **Energiefluss:** alle Verbraucher rechts (Vorschlag). Alternative: links geteilt über und unter der Batterie.
2. **Tagesverlauf:** Netz als eigener Streifen (Vorschlag) oder ganz weglassen, weil es schon im Fluss und in den Kacheln steht.
3. **Stufen "Monat bzw. halbes Jahr":** Ich lese es als 30 Tage alle Werte, danach 1 bzw. 6 Monate Stundenwerte, danach Tage unbegrenzt, also `hourDays` 60 bzw. 210.
4. **"Standard 7 Tage":** Vorschlag `standard` (7 Tage alle Werte, 90 Tage stündlich, Tage unbegrenzt). Folge: Eine Kosten-Neuberechnung geht nur so weit zurück, wie Rohdaten da sind.

   **Wetter "365 Tage":** Vorschlag `long` (reicht mindestens 1 Jahr, ca. 2 MB je Wert). Alternative `tier6m`. 365 Tage *alle* Werte wären ca. 13 MB je Wind- oder Regenwert, davon rate ich ab.
5. **"Ein Klick":** Der Dialog mit MB-Schätzung bleibt als Bestätigung, der Klick ist "Alle aufzeichnen" darin. Vorschlag: so lassen.
6. **"Heizung" umbenennen:** nur der Dashboard-Reiter, nicht die App-Navigation und nicht die URL.
7. **Tag 4–7 als "Tendenz":** beschriftet statt blass dargestellt. Bitte am echten Gerät oder per Screenshot bestätigen, ob die Tage 4–7 gefehlt haben oder nur blass waren.

Grenzen eingehalten: keine Gerätebefehle, kein neuer Outbound (nur ein zusätzlicher Abruf beim selben Anbieter), der User-Port bekommt keine Schreibrouten und keine IDs, keine neue Migration, keine style-Attribute.
