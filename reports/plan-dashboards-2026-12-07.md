## Dashboards (Energie, Klima, Wetter) für den Desktop: Konzept und Stufenplan

Es wurde nichts geschrieben, nur gelesen. Es gibt kein `graphify-out/` im Repo, die Aufrufer habe ich direkt im Code geprüft.

**Kurzfassung:**
- **Ort:** Eine neue Admin-Seite `/dashboards/{energy|climate|weather}` in der NAV-Gruppe `home`. Es bleiben 8 Sektionen.
- **Diagramme:** Kurven kommen serverseitig aus `lib/history/chart.js` (zwei Achsen, Balken, 0/1-Band sind schon da). Kacheln und das Live-Flussdiagramm baut ein kleines `.mjs` über Polling mit `textContent`/`createElementNS`. Keine neue Abhängigkeit.
- **Speicher:** Keine Migration nötig. Einstellungen liegen in einer neuen Settings-Zeile `dashboards`, die Kosten nutzen `energy_day`. Nr. 25 bleibt für P4 frei.
- **Grundpreis:** Wird beim Lesen berechnet (pure Funktion in `tariff.js`). Damit sind Werte ab Startdatum sofort richtig, ohne neue Tabelle.
- **Reihenfolge:** Aufzeichnung für alle drei Bereiche gleich in Stufe 1 einschalten, damit Verlauf schon gesammelt wird, bevor die Oberflächen für Klima und Wetter fertig sind.

---

### 1. Was ist da, was lässt sich ableiten, was fehlt

**ENERGIE**
- **Live-Leistung PV/Haus/Netz/Batterie/SoC, Wärmepumpe, Wallbox:** vorhanden. `energy.payload().now` (`lib/history/energy.js` `liveNow`), Felder `heatPumpPower`, `carPower`. Die Wallbox kommt von Sigenergy `wallbox|chargingPower`.
- **Live-Flüsse (PV→Haus/Batterie/Netz usw.):** ableitbar. `flows.modelA({P,I,X,C,D,H})` funktioniert unverändert auch mit Watt (`lib/history/flows.js:101`). Nur aufrufen, nicht ändern, weil P4 dort arbeitet.
- **Heute: kWh je Stunde PV, Summen, Prognose:** vorhanden über `energyToday` und `forecast.pvHours`.
- **Tageskurven:** ableitbar. `recorder.range(...,'raw')` für höchstens 24 h, wie bei `homeDay`.
- **Monat/Jahr in kWh, Aufteilung (pvToHome, batToHome, gridToBat, gridToHome):** vorhanden in `energy_day` über `costs.report(from,to)`. Funktioniert auch ohne Tarif. `energy.days(n)` taugt dafür nicht, es wird ab n > 30 langsam.
- **Autarkie und Eigenverbrauch:** ableitbar. Autarkie = 1 − Bezug/Haus, Eigenverbrauch = 1 − Einspeisung/PV. Ohne Hausmessung wird das Haus aus der Bilanz gerechnet.
- **Sankey für Tag/Monat:** ableitbar aus dem `costs`-Fold (flow:pv, import, export, charge, discharge und die vier Aufteilungs-Schlüssel).
- **Kosten in Euro:** vorhanden über `costs.summary/report/detail`.
- **Grundpreis:** fehlt (siehe Abschnitt 2).
- **SoC-Verlauf:** fehlt, weil `energy.save` das Feld `soc` bewusst nicht aufzeichnet. Lösung: das Dashboard schaltet die Aufzeichnung ein.

**KLIMA/HEIZUNG**
- **Räume und Sollwert:** vorhanden. HEATING-Gruppe als Entity `setpoint` (`mapping.js:110-117`), Zonen in `zoneStore`.
- **Ist-Temperatur je Raum:**
  - Teilweise vorhanden: aufzeichenbar nur bei Wandthermostaten (`actualTemperature`) oder einem Zonen-`temperatureEntityId`.
  - Bei reinen Heizkörperthermostaten (eTRV) fehlt sie. Sie liegt dann nur im Gruppen-Attribut `attrs.actualTemperature`, und der Recorder zeichnet nur `value` auf. Das eTRV-Feld `valveActualTemperature` wird heute nicht gemappt.
- **Ventilstellung je Raum:**
  - Vorhanden als Geräte-Entity mit Capability `valve`, Wert 0..1 (`mapping.js:22`). `roomValves()` und `VALVE_OPEN=0.05` gibt es schon in `lib/panels/model.js`.
  - Das Gruppen-Mittel ist nur ein Attribut und damit nicht aufzeichenbar.
  - Gegen eine echte HCU ist das nicht geprüft. Die Fixtures enthalten weder eTRV noch FAL.
- **Heizphasen:** ableitbar. Ventil > 0.05, WP-Leistung über einer Schwelle, Wärmeband ein bzw. W > 5. Dargestellt als 0/1-Band in `chart.js`.
- **Heizbedarf gesamt:** vorhanden als `climate|signals|heatingDemand` (%), aufzeichenbar.
- **Vorlaufzeit:** vorhanden. Die gelernte Vorlaufzeit steht in `climate.zview[].lead` (`preheatFromMs`, `rateKh`).
- **Kosten je Heizquelle:** ableitbar, wenn WP und Wärmeband als `costs`-Consumer gewählt sind (`c:<id>` in `energy_day`) oder als `flow:heatpump` (nur bei `heatPumpInHome=false`).
- **COP der Wärmepumpe:** fehlt. Es gibt keine Wärmemenge und keine Vor-/Rücklauftemperaturen. Die Sigencloud liefert nur `heatPumpPower` (elektrisch).
  - Ersatzgröße: kWh_el je Heizgradtag (HGT 20/15: Tage mit Tavg < 15 °C zählen mit 20 − Tavg). Tavg kommt aus dem Tages-Tier der Außentemperatur.
- **Vorschau für Heizbedarf und Kosten:** ableitbar. Open-Meteo-Cache stündlich für 3 Tage, daraus HGT. Dazu eine lineare Regression kWh/HGT über die letzten 30 Heiztage (mindestens 10, sonst „zu wenig Daten“) und der aktuelle ct/kWh-Durchschnitt. Mit dem Wunderground-Provider gibt es nur Tages-Min/Max, also (min+max)/2.
- **Warnungen:** ableitbar aus dem Stunden-Tier:
  - „Ventil dauerhaft offen“: Ventil-Stundenmittel ≥ 0.9 über 6 h.
  - „Raum erreicht Soll nicht“: Ist < Soll − 1 K über 2 h bei Ventil > 0.5.

**WETTER**
- **Temperatur, Feuchte, Taupunkt, Druck (rel/abs), Wind/Böe/Richtung, Regenrate, Regen Ereignis/Tag/Woche/Monat/Jahr, Solar, UV, innen:** vorhanden über `FIELD_MAP` der Ecowitt-Station (`ecowittPush.js:33-89`). Entity-Id ist `ecowitt|station|0|<pfad>`, dazu kommen `pws.*` von Wunderground.
- **Min/Max heute, 30 Tage, Jahr:** ableitbar mit `recorder.aggregate(...,'min'|'max')` bzw. `mn/mx` aus dem Tages-Tier.
- **Regen je Tag (Historie):** ableitbar. Das `mx` des Tages-Buckets von `rainfall.daily` ist die Tagesmenge, kein neuer Code nötig.
- **Drucktendenz (3 h) und Temperatur-Trend:** ableitbar aus Raw-Zeilen. ±1 hPa/3 h gilt als steigend/fallend.
- **Windrichtung im Mittel:** vorhanden (`circular` in `downsample`).
- **Stündliche Vorhersage für 48 h:**
  - Die Daten liegen schon im Cache (`this.fc`: temp, precip, cloud, rad, wind, gust).
  - Es fehlt nur eine Lese-Methode `ForecastConnector.hourly(fromSec,toSec)` ohne Fetch.
  - Bei Wunderground stattdessen Tageskarten aus `fc.days`.
- **Windrose:** ableitbar, aber erst in einer späteren Stufe.

---

### 2. Grundpreis (Teil von a). Überschneidung mit P4 bei `costs.js`

- **Validator in `tariff.js`:**
  - In `PERIOD_KEYS` kommt `'base'` hinzu.
  - Format: `base: { eur: 0..2000, per: 'day'|'month'|'year' }`, brutto, nur bei `buy`. Bei `feed` gibt es den Fehler `feed-in has no base fee`.
  - Erlaubt für alle Tarifarten (fixed/tou/spot).
  - Die Oberfläche bietet „ct/Tag | €/Monat | €/Jahr“ an. ct/Tag wird beim Speichern nach Euro umgerechnet (`eur = ct/100`).
- **Neue pure Funktion `baseFeeCt(tariffs, date)`:**
  - Liefert ct für einen Tag: Tag = eur·100, Monat = eur·100 / Tage im Monat, Jahr = eur·100 / 365 oder 366 (taggenau anteilig).
  - Gibt NaN zurück, wenn kein Zeitraum oder kein `base` passt.
  - **Schnittstelle für P4:** Der Tarifvergleich soll sie für die Vollkosten nutzen.
- **`costs.js` (nur Lesepfad):**
  - Ein Helfer `baseFee(fromDayInt, toDayInt)` summiert über die Kalendertage bis heute (heute zählt ganz).
  - `summary`, `report` und `detail` bekommen dazu: `base:{eur,days}`, `gridFullEur` (Arbeitspreis + Grundpreis), `netFullEur` (voll − Einspeisung), `avgCtWork`, `avgCtFull`.
  - `net` bleibt unverändert, damit bestehende Tests und die App nicht brechen.
  - Consumer bekommen keinen Grundpreis-Anteil, sie zeigen nur den Arbeitspreis.
- **Neuberechnung ab Startdatum:** Weil der Grundpreis beim Lesen entsteht, stimmt er sofort. `saveTariffs` markiert ohnehin ab dem frühesten geänderten `from` als „dirty“. Das kostet einen überflüssigen Lauf, ist aber korrekt. Optional `base` beim Vergleich ausklammern.
- **Abstimmung mit P4:** `costs.js` und eventuell `tariff.js` fasst P4 ebenfalls an. Die Grundpreis-Änderungen an `costs.js` entweder vom P4-Implementierer im selben Durchgang machen lassen oder erst nach P4 einspielen. Nicht parallel.
- **Admin `/energy-costs`** (`admin-static/costs.mjs`): Feldpaar „Grundpreis“ je Bezugs-Zeitraum; im Bericht eine Zeile Grundpreis und „Ø inkl. Grundpreis“.
- **App-Karte „Kosten“, Seite 1 (kurz):**
  - Standard-Zeitraum wird **Monat** statt Heute.
  - Oben eine große Zahl „Stromkosten <Monat>: X €“ (`netFullEur`), darunter „Ø Y ct/kWh inkl. Grundpreis“.
  - Darunter drei kompakte Zeilen, die diese Summe erklären: Netzbezug (Arbeitspreis), Grundpreis, Einspeisung (+).
  - „Durch PV & Speicher gespart“ als positiver Hinweis.
  - Top 3 Verbraucher mit Anteilsbalken, „Alle anzeigen“ klappt den Rest auf. Der Hinweis „teilweise geschätzt“ rutscht nach unten.
  - Technisch: `costsVM` bekommt `hero`. `rows` bleibt in Form und Reihenfolge gleich, eine Zeile `base` kommt nur dazu, wenn ein Grundpreis da ist. Grund: `test/app-vm-test.js:1401` prüft `rows` exakt.

---

### 3. Aufbau und Navigation (e)

- **NAV:** `['/dashboards', 'nav.home.dashboards']` in der Gruppe `home` nach „Übersicht“. Die drei Tabs sind Unterpfade mit `active: '/dashboards'`. Querlinks von `/climate`, `/ecowitt` und `/energy-costs`.
  - Alternative: je ein Eintrag in den Gruppen energy, climate und weather. Rückfrage an den Owner.
- **Seite:**
  - Gebaut mit `shell()`, `.ac-main` hat schon keine Maximalbreite.
  - Neuer CSS-Block `/* dashboards */` in `admin.css`: `.dgrid` (`repeat(auto-fill,minmax(220px,1fr))`), `.kpi` (Wert, Label, Delta), `.dwide` (span 2), ab 1400 px 4 Spalten.
  - Dark Mode nur über die vorhandenen Tokens. `chart.js` nutzt feste Farben, das ist auf `/history` schon so akzeptiert.
- **Zeitraum:** Heute / Gestern / 7 T / 30 T / Monat / Jahr / Benutzerdefiniert als Query-Parameter, ohne JS.
  - `ds.parseCustomRange` und `ds.pickResolution` gibt es schon.
  - Raw-Daten nur bei höchstens 24 h, sonst Stunden- oder Tages-Tier (Regel von `/history`).
  - Höchstens 6 Kurven pro Diagramm.
- **Live-Aktualisierung:** Polling in `dashboards.mjs`, nur solange `document.visibilityState === 'visible'`.
  - Energie alle 10 s; passt zum 10-s-Memo in `energy.payload`.
  - Klima und Wetter alle 60 s.
  - Diagramme: bei „Heute“ alle 5 min neu laden. `ponytail:` Später ein client-seitiges Chart-Modul.
  - SSE `/api/v1/events` braucht es nicht.
- **Leerzustände:** `emptyState()` mit dem nächsten Schritt, zum Beispiel „Energie-Quellen wählen → /recording#energy“, „Wetterstation einrichten → /ecowitt“, „Aufzeichnung einschalten“ (Knopf) oder „Zone anlegen → /climate“.
- **User-Port (optional, Stufe 4):**
  - Billigste Variante: Die App bekommt nur per CSS ein Mehrspalten-Raster ab etwa 1100 px.
  - Volle Dashboards dort bräuchten neue Routen `/api/v1/app/dash/<tab>` mit `need('read')`, ohne Entity-IDs (nur Handles wie bei den Kosten).
  - Euro nur bei `costs.allowed(role)`, also nie für Gäste. Energie über `energy.allowed`, Klima über das `visibleTo` der Zonen, Wetter gilt als `household`.
  - Hinweis: Alles unter `/api/v1/app/*` wäre auch über 9821 und den Tunnel erreichbar (nur lesend). Der Admin-Port bleibt unberührt.

---

### 4. Archivierung (d)

- **Ablauf:** Opt-in je Dashboard. Ein Klick auf „Aufzeichnung einschalten“ zeigt die Liste der Werte (Name, schon aufgezeichnet?, Modus, Aufbewahrung, geschätzte MB/Jahr). Erst Bestätigen ruft `recorder.save` auf.
  - Das ist derselbe Weg wie heute bei `energy.save` und `costs.saveSettings` (Auto-Aufzeichnung beim Speichern).
- **Regeln:**
  - Nur fehlende IDs werden ergänzt.
  - Eine bestehende Aufbewahrung wird **nie verkürzt**, weil sonst Prune Daten löscht.
  - Der Connector `reports` ist ausgeschlossen (das erzwingt der Recorder schon).
  - Was das Dashboard hinzugefügt hat, merkt sich `dashboards.<tab>.added`. Abschalten stoppt nichts automatisch. Es zeigt nur „Aufzeichnung beenden?“ für diese IDs, und die Historie bleibt.
- **Vorgeschlagene Modi:**
  - Leistung: interval 60 s.
  - SoC: interval 300 s.
  - Temperatur, Feuchte, Sollwert, Ventil, Fenster: on-change (15-min-Heartbeat gibt es schon).
  - Wetter Wind, Böe, Solar, UV, Regenrate: interval 60 s.
  - Wetter Druck, Regen-Zähler: interval 300 s.
  - Außentemperatur: on-change.
- **Vorhandene Policies** (`downsample.js:221`):
  - `standard`: raw 7 d, Stunden 90 d, Tage unbegrenzt (Default).
  - `long`: raw 30 d, Stunden 730 d, Tage unbegrenzt. Das setzen Energie und Kosten heute.
  - Außerdem `lean`, `daysOnly`, `raw3/7/14/30` (danach alles weg) und `all`.
  - Eine neue Policy wäre nur ein Eintrag in `RETENTION`, ohne Migration. Beispiel `year`: raw 14 d, Stunden 400 d.
- **Speicher-Schätzung** (WITHOUT ROWID; raw etwa 25 B/Zeile, Stunde/Tag etwa 60 B/Zeile inkl. B-Baum):

| Wert / Policy | raw | Stunden | Tage | Summe im Dauerbetrieb |
|---|---|---|---|---|
| 60-s-Intervall, `long` | ~1,1 MB (30 d) | ~1,05 MB (2 J) | ~22 KB/J | ~2,2 MB |
| 60-s-Intervall, `standard` | ~0,25 MB | ~0,13 MB | ~22 KB/J | ~0,4 MB |
| on-change (~300/Tag), `long` | ~0,23 MB | ~1,05 MB | ~22 KB/J | ~1,3 MB |
| on-change, `standard` | ~0,05 MB | ~0,13 MB | ~22 KB/J | ~0,2 MB |
| 60 s, `all` (raw für immer) | ~13 MB pro Jahr, wächst weiter | | | davon abraten |

- **Beispielhaushalt:** Energie mit 8 Leistungswerten `long` ≈ 18 MB. Klima mit 10 Räumen × (Ist `long` + Soll/Ventil `standard`) ≈ 17 MB. Wetter mit 12 Werten ≈ 20–25 MB. Zusammen etwa 60 MB im Dauerbetrieb. Das Limit `RECORDER_MAX_MB` steht auf 512.
- Die Schätzfunktion kommt pure in das Dashboard-Modul: Annahmen je Capability, bei bereits aufgezeichneten Serien die tatsächliche raw-Rate.
- Hinweis für die Kosten: `costs.rebuild` liest Raw-Zeilen. Längeres raw bei der Energie heißt genauere Neuberechnungen. Die Speicherung von `energy_slot` gehört zu P4.

---

### 5. Stufenplan (Reihenfolge, Aufwand)

0. **Grundpreis + App-Kostenkarte** (S, 0,5–1 Tag). Kann vor oder parallel zu Stufe 1 laufen. Die Teile in `costs.js` erst nach P4 oder im P4-Durchgang.
1. **MVP: Rahmen + Energie + Aufzeichnung für alle Tabs** (M, 2–3 Tage)
   - Seite, Tabs, NAV, CSS, Polling.
   - `needs/record` für alle drei Tabs, damit früh Verlauf gesammelt wird.
   - Energie-Kacheln: live, heute, Monat, Jahr, Autarkie, Eigenverbrauch, € inkl. Grundpreis.
   - Live-Flussdiagramm über `modelA` mit Watt; WP und Wallbox als Satelliten am Haus. Der Abzug „Rest“ hängt an `heatPumpInHome`.
   - Tagesverlauf über `chart.chart`: PV/Haus/Netz/Batterie, SoC auf der rechten Achse. Für 7/30 Tage Tagesbalken aus `costs.report`.
   - Optional schon jetzt: ein einfacher Sankey (3 Quellen → 3 Senken) client-seitig per SVG.
2. **Wetter** (S–M, 1,5–2 Tage)
   - Quellen-Auswahl mit Auto-Vorschlag nach dem Muster von `suggestInputs`: Ecowitt, dann `pws.*`, dann Vorhersage. Die 6 Climate-Inputs werden wiederverwendet, dazu kommen Druck, Regen und UV.
   - Kacheln mit Min/Max und Trend, Kompass, Regen Tag/7 T/Monat/Jahr.
   - Diagramme für 24 h und 7 Tage.
   - `ForecastConnector.hourly()` für 48 h plus 3 Tageskarten.
3. **Klima** (M–L, 3–4 Tage, hängt an den Owner-Antworten)
   - Raumtabelle: Ist, Soll, Ventil %, Fenster, Status (Zone oder HEATING-Gruppe, `roomValves`).
   - Diagramm je Raum: Ist, Soll, Außen, plus Bänder für Ventil und Heizphase.
   - Heizquellen-Konfiguration (WP, Wärmeband, weitere), aus der `costs`-Consumer werden. Kosten je Quelle, kWh_el/HGT als Balken und Trend, 3-Tage-Vorschau in kWh und €, Vorlaufzeit je Zone, Warnungen.
   - Voraussetzung, als Entscheidung: Ist-Temperatur pro Raum aufzeichenbar machen. Zwei Wege:
     - (a) `mapping.js` legt für HEATING-Gruppen read-only Entities `actualTemperature`, `humidity` und `valvePosition` an. Empfohlen: eine Temperatur pro Raum wie in der HCU-App.
     - (b) `valveActualTemperature` in `SENSORS` aufnehmen.
   - Beides ändert die Entity-Listen, Tests siehe Abschnitt 8. Vorher braucht es einen Capture des echten systemState.
4. **Optional:** Desktop-Raster im User-Port (CSS) bzw. `/api/v1/app/dash/*`, ein gemeinsames Chart-Modul in `lib/web/app/` mit Hover, Windrose, Warnungen im Alerts-Center (`lib/core/alerts.js`, nur lesend) und Vorjahresvergleich.

---

### 6. Dateien und Routen (neu bzw. geändert)

- **Neu: `lib/dashboards/`**
  - `energy.js`, `climate.js`, `weather.js`: pure Builder mit injizierten Abhängigkeiten (registry, recorder, energy, costs, climate, forecast). Darin `liveFlows`, `autarky`, `hdd`, `kwhPerHdd`, `heatForecast`, `warnings`, `pressureTrend`, `suggestWeather`.
  - `record.js`: `needs(tab)`, `estimate`, `activate`.
  - `routes.js`: Admin-Routen nach der Konvention `(req,res,ctx)->boolean`, mit Minuten-Memo für die Zeitraum-Daten.
  - Statischer Guard: kein `arbiter`, kein `.send(`.
- **Neu im Browser:** `lib/web/admin-static/dashboards.mjs` (Polling, Flussdiagramm, Sankey) und `dashboards-model.mjs` (pure Geometrie und Formatierung, in Node testbar).
- **Routen (nur Admin-Port):**
  - `GET /dashboards/:tab?range=&from=&to=` (HTML, serverseitiges SVG)
  - `GET /api/v1/dashboards/:tab/live`
  - `GET|PUT /api/v1/dashboards/settings`
  - `GET|POST /api/v1/dashboards/:tab/recording`
- **Geändert:**
  - `lib/web/adminShell.js`: NAV.
  - `index.js`: `createDashboardRoutes({...})` einhängen.
  - `admin.css`: neuer Block.
  - `lib/connectors/forecast/ForecastConnector.js`: `hourly()`.
  - `lib/history/tariff.js`, `lib/history/costs.js` (Lesepfad, nach P4), `admin-static/costs.mjs`.
  - `lib/web/app/vm.mjs` (`costsVM` hero), `views.mjs` (`costsCard`), `app.mjs` (Standard-Zeitraum).
  - Stufe 3 eventuell `lib/connectors/homematic/mapping.js`.
- **Settings-Zeile `dashboards`** (kein Geheimnis, keine Redaction):
  - `{ weather:{sources:{...}}, climate:{heatSources:[{id,kind:'heatPump'|'electric'|'other',onW}], hddBaseC:20, heatingLimitC:15}, retention:{energy,climate,weather}, added:{energy:[],climate:[],weather:[]} }`
- **Migration:** keine. Nr. 25 bleibt für P4.

---

### 7. i18n und Docs (nur ergänzen)

- **i18n, jeweils DE und EN:**
  - `nav.home.dashboards`, `dash.*` (Tabs, Kacheln, Einheiten, Leerzustände, Warnungen, Schätzung).
  - `help.page.home.dashboards.*` plus ein Eintrag in `help-index.mjs` (`page.home.dashboards`; `help-test` verlangt ihn für jede NAV-Seite).
  - `costs.base.*`, `app.cost.base|full|avgFull|hero*`.
- **Docs:**
  - `docs/architecture.md`: Web-Zeile und Home-Gruppe.
  - `docs/flows.md`: Ablauf „Dashboards“; keine neue Verbindung nach außen, `hourly()` ist reiner Cache.
  - `docs/permissions.md`: nur Admin; User-Port erst in Stufe 4.
  - `docs/variables.md`: Zeile `dashboards`, Tarif `base`.
  - `docs/cron.md`: keine neuen Server-Timer.
  - `docs/tests.md`, `README.md` (Seitentabelle), `docs/OWNER-NOTES.md` (offene Fragen).

---

### 8. Tests

- **Neu: `test/dashboards-test.js`** (in die Kette in `package.json` aufnehmen):
  - `liveFlows`: Vorzeichen, kW→W, kein PV.
  - Autarkie und Eigenverbrauch bei 0 bzw. ohne Haus.
  - HGT 20/15, Regression mit weniger als 10 Tagen → null.
  - Warnungen: Ventil ≥ 6 h offen, Soll nicht erreicht.
  - Drucktendenz, Regen-Tag über das Tages-`mx`.
  - Schätzung.
  - `activate`: verkürzt nie, ergänzt nur fehlende IDs, `reports` wird verweigert.
  - Routen: nur Admin, JSON, 404 bei unbekanntem Tab.
  - Statischer Guard (kein `arbiter`/`.send(`), kein `innerHTML` in `dashboards.mjs`, Leerzustände.
- **Ergänzen:**
  - `tariff-test`: `base` nur bei buy, `per`, Bereiche, unbekannte Keys; `baseFeeCt` anteilig für Monat und Schaltjahr, Zeitraumgrenzen.
  - `costs-test`: `base`, `gridFullEur`, `netFullEur`, `avgCtFull`.
  - `app-vm-test`: hero.
  - User-API: weiterhin kein Euro für Gäste, ein Deny-Fall dazu.
- **Betroffene bestehende Tests** (laufen lassen, nicht ändern; `MIGRATED_PAGES` nur ergänzen):
  - `admin-shell-test`, `help-test`, `i18n-pages-test`, `i18n-test`, `wiring-test`, `chain-test`
  - `tariff-test`, `costs-test`, `costs-routes-test`, `costs-model-test`, `costs-tou-test`, `app-vm-test`
  - `energy-test`, `recording-page-test`, `history-routes-test`, `forecast-test`
  - Bei einer Änderung an `mapping.js` zusätzlich: `mapping-test`, `heating-valves-test`, `panels-test`, `registry-test`, `perf-delta-test`, `hm-routes-test`, die Alerts-Tests und `fake-hcu-test`.
- **Name:** nicht `admin-dashboard-test`. Den gibt es schon, er testet `/devices`.

---

### 9. Risiken

- **Echte HCU nicht geprüft:** Ob die HCU Ventilwerte und Raumtemperaturen tatsächlich liefert, ist ungeprüft (eTRV, FAL). Ohne Capture ist das Klima-Dashboard nur halb zuverlässig.
- **Überschneidung mit P4 in `costs.js`:** siehe Abschnitt 2, nacheinander einspielen.
- **Polling-Last bei mehreren Tabs:** Minuten-Memo serverseitig; die Live-Route liest nur die Registry.
- **Neue Entities aus der Mapping-Änderung (Stufe 3):** erscheinen in Pickern und Panels, und `heatingOf` sieht dann auch das Gruppenventil. Fachlich gleich, aber Tests prüfen.
- **Speicher auf dem HCU-Datenträger unbekannt:** nur Schätzwerte, `RECORDER_MAX_MB` schützt.
- **Ersatzgröße kWh/HGT:** trennt keinen Warmwasseranteil heraus und ist im Sommer sinnlos. Unterhalb der Heizgrenze nicht anzeigen.

---

### 10. Rückfragen an den Owner

1. **Wärmepumpe:** Hersteller und Modell? Anbindung nur über Sigencloud `heatPumpPower`, oder gibt es Modbus, SG-Ready, einen Wärmemengenzähler oder Vor-/Rücklauffühler? Läuft die WP über einen eigenen Zähler, und ist sie in der Hausleistung enthalten (`heatPumpInHome`)? Macht sie auch Warmwasser?
2. **Wärmeband:** Wofür ist es (Frostschutz an Rohren oder Raumheizung)? Welcher Aktor schaltet es (HmIP-PSM, Shelly 1PM …) und mit welcher Leistungsmessung? Soll eine Warnung kommen, wenn es über +5 °C läuft?
3. **Thermostate je Raum:** Wandthermostat, nur Heizkörperthermostate (eTRV) oder Fußbodenheizung (FAL/FALMOT)? Ist ein read-only Capture des systemState erlaubt, und vorher die Freigabe für den Zugriff auf die echte HCU?
4. **Aufbewahrung:**
   - Energie `long` (raw 30 d, Stunden 2 J, Tage unbegrenzt) oder raw 90 d für genauere Kosten-Neuberechnung?
   - Klima: Ist `long`, Soll und Ventil `standard` (Stunden 90 d)?
   - Wetter `long`, Windrichtung `standard`?
   - Gewünscht eine Policy „Stunden 1 Jahr“?
   - Wie viel Speicher ist auf der HCU frei? Bleibt das Limit bei 512 MB?
5. **Aufzeichnung:** Mit Bestätigungsdialog (Empfehlung) oder automatisch beim ersten Öffnen des Dashboards?
6. **Navigation:** Ein Bereich „Dashboards“ unter Home mit Tabs (Empfehlung) oder je Dashboard ein Eintrag in Energie, Klima und Wetter?
7. **Grundpreis:** Abrechnung pro Jahr taggenau (/365 bzw. /366) oder fest /365? Netzbetreiber- und Messstellen-Entgelt als zweiter Posten oder ein Gesamtbetrag?
8. **User-Port:** Reicht das CSS-Raster der App auf dem Desktop, oder sollen Klima und Wetter auch für Bewohner (nicht Gäste) als Dashboard kommen, dann auch über 9821 und den Tunnel erreichbar?

Wichtige Fundstellen: `lib/history/energy.js`, `lib/history/costs.js` (summary :501, report :566, saveTariffs :145), `lib/history/tariff.js` (PERIOD_KEYS :18), `lib/history/flows.js:101`, `lib/history/chart.js:227`, `lib/history/downsample.js:221`, `lib/history/recorder.js:312`, `lib/connectors/homematic/mapping.js:7-24,110-117`, `lib/panels/model.js:203-215`, `lib/climate/climate.js:608-736`, `lib/climate/signals.js:10-18,152`, `lib/connectors/forecast/ForecastConnector.js:25,78-120`, `lib/connectors/ecowitt/ecowittPush.js:33-89`, `lib/web/adminShell.js:19-28`, `lib/web/app/vm.mjs:499-519`, `lib/web/app/views.mjs:264-277`, `lib/web/userApi.js:344-375`, `test/app-vm-test.js:1395-1431`.