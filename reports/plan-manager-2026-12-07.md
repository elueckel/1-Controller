## Plan Stufe 5 "Manager" (nur Planung, nichts geschrieben)

Es gibt kein `graphify-out/`. Aufrufer und Abhängige habe ich deshalb von Hand im Code nachgelesen (siehe "Graph impact").

### Kernentscheidungen
- **Kein `lib/dashboards/*` für Manager-Code.** `test/dashboards-test.js:206-208` sperrt `arbiter|.send(|.command(` in allen Dateien von `lib/dashboards/`. Neuer Ordner `lib/manager/` mit drei Dateien:
  - `model.js`: reine Funktionen.
  - `manager.js`: Laufzeit, Takt, Meldungen, ab 5b die Steuerung.
  - `routes.js`: Admin-API.
- **Keine Migration 26.**
  - Das Lernmodell wird aus `energy_slot` neu gerechnet: stündlich im Speicher gemerkt, Quelle der Wahrheit bleibt die DB.
  - Persistenz nur über zwei Settings-Zeilen: `manager` (Konfiguration) und `manager.state` (gesendete Meldungen, ab 5b Laufzustand je Verbraucher, geschrieben nur bei Übergängen).
- **Vorbild `lib/lighting/controller.js`** (Probelauf, `live` nur über einen eigenen Setter, Prüfung beim Senden, Backoff) und **`costs.spot`-Reset in `lib/core/backup.js:560-561`** (nach einem Restore aus).
- **Batterie (Sigenergy)** bleibt nur lesend. Es gibt nur `battery.mode ∈ {off, notify}`; die Option "automatisch laden" ist in der UI fest deaktiviert und im Validator nicht vorhanden.
- **Neue Arbiter-Quelle `manager`, Priorität 30** (5b): unter climate 40 und rule 50, über ai 10.
  - Leases gibt es nur für `manual`. Deshalb weicht der Manager zusätzlich selbst aus, wenn eine fremde Quelle das Gerät vor kurzem geschaltet hat (siehe 4).

### (1) Lernmodell (`lib/manager/model.js`)
- **Datenquellen:**
  - `flow:home` ist der Gesamtverbrauch, dazu `flow:heatpump`, wenn die Wärmepumpe außerhalb des Hauses gezählt wird.
  - Jeder gewählte Kosten-Verbraucher `c:<id>`; nur für diese gibt es schon 15-min-Slots.
  - "Grundlast" = home minus Summe der Verbraucher, nur zur Anzeige.
- **`learn(rows, {tz, outdoorDays, days: 56})`** liefert:
  - `slots[7][96]`: kWh-Mittel je Wochentag und Viertelstunde. Hat ein Wochentag weniger als 2 Tage, gilt das Mittel aller Tage (wie heute in `expectedUse`).
  - `dayKWh`, `days`, `since` (erster Slot).
  - `runKW`: Median der aktiven Slots über 0,1 kW.
  - Temperaturabhängigkeit: Ausgleichsgerade mit Achsenabschnitt über die Heiztage (`hdd`, `HDD_BASE_C` aus `lib/dashboards/climate.js`). `dependency` = `temperature`, wenn R² ≥ 0,5 und mindestens 10 Heiztage; `weekday`, wenn die Wochentagsmittel um mehr als 30 % auseinanderliegen; sonst `steady`.
  - `quality`:
    - `learning`: weniger als 7 Tage.
    - `good`: ab 28 Tagen und Fehler unter 25 %.
    - `medium`: Fehler unter 50 %.
    - sonst `uncertain`.
    - Fehler = mittlerer Absolutfehler der letzten 14 Tagessummen gegen das Modell (in der Stichprobe gemessen; `ponytail:` schönt das Ergebnis, Leave-one-out bei Bedarf).
- **`expectedSlots(model, date, tAvg)`** rechnet über die lokale Minute, damit DST-Tage mit 92/100 Slots stimmen. Bei Temperaturabhängigkeit wird die Profilform auf `a + b·hdd` skaliert.
- **Ersatz für `expectedUse`:** `createClimateView` bekommt den Hook `learnedUse(date, hdd) -> kWh | null`.
  - `energyOutlook` (`lib/dashboards/climate.js:285`) nimmt `learnedUse(...) ?? expectedUse(...)`.
  - `null` kommt zurück, wenn das Lernen aus ist oder die Qualität `learning`/`uncertain` ist.
  - `outlook.js` bleibt unverändert als Rückfall.
- **Abschaltbar:** `manager.learn.enabled` (Vorschlag: Standard an, da nur lesend; Owner fragen) und `learn.skip: [key]` pro Serie.
- **Neue Leser in `lib/history/costs.js`** (dünne Wrapper, ins Rückgabeobjekt):
  - `slotRows(key, fromSec, toSec)`: SELECT auf `energy_slot`.
  - `slotPrices(dateStr)`: `{t0, n, buy, feed, zone, est}` über `tariff.dayPrices(..., priceDeps)`.
  - `firstSlot(key)`.
- **Erweiterung in `lib/dashboards/climate.js`:** `outdoorDays(first, last)` aus `efficiency()` herauslösen; `outdoorDays` und `forecastDays` ins Rückgabeobjekt aufnehmen. Der Manager erzeugt sich intern eine eigene `createClimateView`; das ist billig und vermeidet einen Zyklus.

### (2) Planer 36 h
- **Eingaben:** 144 Slots ab jetzt.
  - PV aus `forecast.pvHours(dayStart, n)` je lokalem Tag, die Stunde gleichmäßig auf 4 Viertelstunden verteilt. `null` heißt PV unbekannt (Zustand `noPv`); ohne PV-Anlage gilt 0.
  - Verbrauch aus `expectedSlots(home)`, Preise aus `costs.slotPrices` (mit `est`-Flag).
- **`simulate({pv, use, soc0KWh, capKWh, reserveKWh, eff, maxChargeKW, maxDischargeKW})`** liefert `{soc[], grid[]}`.
  - Reiner Eigenverbrauch (die Batterie wird ja nicht gesteuert).
  - SoC aus `energy.settings().batterySoc`, Kapazität und Wirkungsgrad aus `costs.settings().battery`. Ohne Kapazität gibt es einen leeren Zustand mit Link zu `/energy-costs`.
- **`suggest({kW, runMin, from, to, readyBy, buy, feed, surplus})`** sucht pro Verbraucher (Modus notify/auto) das Startfenster mit den geringsten Kosten. Ein Slot kostet den Einspeisepreis, wenn der PV-Überschuss die Leistung deckt, sonst den Bezugspreis. Ergebnis: `{from, to, ct, why: 'surplus'|'cheap'}`.
- **Anzeige:** Server-Chart über das vorhandene `chart.chart` (PV und Verbrauch kW links, SoC % rechts, günstige Slots als `band`) plus eine Vorschlagstabelle.
  - `ponytail:` Tabelle statt Gantt wie im Mockup; Gantt später.

### (3) Batterie-Ziel
- **`batteryTarget({sim, pv, use, buy, cheapCt, maxChargeKW, eff})`:**
  - Die Nachlade-Phase ist der erste Slot mit PV minus Verbrauch über 0,3 kW für mindestens 1 h, oder mit Preis ≤ `cheapCt`. Ist `cheapCt` leer, gilt automatisch Minimum der 36 h + 10 %.
  - Fehlende kWh = simulierter Netzbezug vor der Nachlade-Phase.
  - Günstigstes Fenster = zusammenhängender Block mit dem niedrigsten mittleren Preis zwischen jetzt und dem Beginn des Bezugs. Länge = fehlend / `maxChargeKW` (Standard 3 kW, einstellbar).
  - Ersparnis = fehlend × (Ø Preis der Bezugs-Slots − Fensterpreis / eff). Ist sie ≤ 0, gibt es keinen Hinweis.
- **Ergebnis:** `{needKWh, haveKWh, missingKWh, deficitFrom/To, window{from,to,ct}, saveEur}`. Das entspricht den vier Zellen im Mockup.

### (4) Steuerung (Paket 5b)
- **Konfiguration je Verbraucher:**
  - `{id (Kosten-Verbraucher), switchEntityId|null, mode off|notify|auto, onKW, hystKW, maxCt|null, from/to|null, readyBy|null, runMin, minRunMin, minPauseMin, belowC|null, manualWins=true}`.
  - Die Reihenfolge des Arrays ist die Priorität, höchstens 12 Einträge.
  - Der Feldname `switchEntityId` ist Absicht: `usage.js` (`isEntityRef`) findet ihn dadurch automatisch.
- **Reine Funktion `decide(c, inputs, rt, now)` gibt `{action: 'on'|'off'|null, status, reason}` zurück:**
  - Überschuss = max(0, −gridW) + (batteryW > 0 und SoC ≥ `batteryFirstPct` (90) ? batteryW : 0).
  - Ist der Verbraucher an, ist verfügbar = Überschuss + eigene Leistung.
  - **Ein** bei Überschuss ≥ onKW für 5 min (`ponytail:` feste Verweilzeit), oder Preis ≤ maxCt, oder die Frist `readyBy` erzwingt es (Restlaufzeit ≥ verbleibende Zeit).
  - **Aus** bei verfügbar < onKW − hystKW für 5 min (und nicht günstig, keine Frist), außerhalb des Zeitfensters, oder wenn die `belowC`-Bedingung wegfällt.
  - Mindestlauf und Mindestpause aus `rt.lastOnAt/lastOffAt` (persistiert).
  - Priorität: von oben nach unten. Höchstens ein Einschalten pro Takt; nach jedem eigenen Befehl 2 min Ruhe, bis die Messung nachzieht.
- **Nichts tun (`action: null` mit Status), wenn:**
  - **Veraltet** (`stale`): `gridPower`/`batteryPower` fehlen, sind `available:false` oder `state.ts` ist älter als `staleS` (300 s). Gilt fürs Ein- und Ausschalten. Dasselbe für die Außentemperatur, wenn `belowC` gesetzt ist.
  - **Handschaltung**: ein Lease besteht, oder der Ist-Zustand weicht nach 2 min Gnadenzeit von `rt.lastCmdValue` ab. Dann `paused` bis Fensterende bzw. Tagesende. Nötig, weil `detectManual` standardmäßig aus ist (`index.js:265`).
  - **Regel**: `arbiter.history({entityId, limit:1})` zeigt eine fremde nicht-manuelle Quelle in den letzten 30 min (`otherControl`, "Regeln haben Vorrang"). Die UI zeigt außerdem `usage.usedBy('entity', switchEntityId)` als Warnung.
- **Senden in `manager.js`:**
  - Nur wenn `settings.live === true`, `ready()` aufgerufen wurde und 5 min Startkarenz um sind.
  - Kurz vor dem Senden wird alles neu gelesen (Muster `lighting._send`): live, mode auto, Eintrag mit genau diesem Switch, `capability === 'switch'`, `present`, Connector nicht in der Sperrliste (sigenergy, sigencloud, ecowitt, forecast, wunderground, climate, reports, derived).
  - Dann `arbiter.command({entityId, value: bool, source: 'manager', actor: 'manager:<id>', reason: 'surplus 2.1 kW'|'price 22 ct'|'deadline', respectOverride: true})`.
  - `skipped` gilt als Handschaltung; `failed` führt zu Backoff 1–15 min.
  - Im Probelauf kommt nur ein Eintrag in einen Entscheidungslog im Speicher (50 Zeilen, "würde einschalten: ..."), nie ein Arbiter-Aufruf.
- **`live` umschalten:** nur über `setLive(bool)` bzw. `PUT /api/v1/manager/live {live}` (Admin-Port). `PUT /api/v1/manager` lehnt den Schlüssel `live` mit 400 ab.
- **Restore:** in `Backups.stageRestore` wie bei `costs.spot` die Zeile `manager` auf `live:false` setzen. Die Modi bleiben, also läuft danach alles im Probelauf.
- **Neustart:** Laufzustand aus `manager.state`; erster Takt nur beobachten, dazu die Startkarenz.

### (5) Meldungen
- **Ereignisse:**
  - `battery`: fehlt ≥ 1 kWh und Ersparnis ≥ `minSaveEur`; einmal pro Fenster.
  - `cheap`: ein günstiges Fenster beginnt in 15 min; einmal pro Fenster.
  - `surplus`: Live-Überschuss ≥ onKW für 10 min und ein Verbraucher im Modus notify erfüllt seine Bedingungen; "X jetzt einschalten?", höchstens alle 2 h pro Verbraucher.
  - `unusual`: der Vortag eines Verbrauchers liegt über 2× erwartet und über 1 kWh; einmal täglich nach 07:00.
  - `switched`: nur 5b, nur bei einem Live-Befehl.
  - "Gerät fertig" gibt es schon (`appliance.finished`); in der UI nur ein Link.
- **Konfiguration:** `notify: {events: {<ev>: [pushUserId]}, quiet: {<pushUserId>: {from, to}}}`. Standard ist alles leer, also aus.
- **Empfänger-Validierung:**
  - Der Push-User muss existieren. Ist er mit einem App-User verknüpft, muss dessen Rolle admin oder user sein; ein Gast gibt 400.
  - Unverknüpfte ntfy-User sind wie bei den anderen Alerts zulässig (Owner fragen).
- **Versand:** pro Empfänger `notify.push({recipientType:'user', recipientId, title, body, tag:'manager.<ev>', skipGuests:true})`.
  - Texte über `eventMsg('manager.<ev>', params)`, also die Katalog-Schlüssel `notify.manager.<ev>.title/body` in de und en, ohne Ids.
  - In der Ruhezeit wird verworfen, nicht nachgeholt.
  - Cooldown-Marken in `manager.state.sent` (übersteht einen Neustart, älter als 2 Tage wird gekürzt).
  - Kein neuer Outbound: es geht nur über den vorhandenen Notify/Web-Push-Weg.

### (6) Persistenz, Takt, UI, i18n, Doku
- **Settings `manager`:** `{learn, battery{mode, reservePct=10, maxChargeKW=3, cheapCt=null, minSaveEur=0.3, batteryFirstPct=90}, consumers[], notify, staleS=300, live=false}` (`live` erst in 5b). Validierung strikt mit unbekannten Schlüsseln → 400, alles prüfen vor dem Speichern (Muster `climate.saveSettings`). Keine Secrets.
- **Takt:**
  - `Manager.start()`: 60-s-Intervall (`unref`), Modell-Memo pro Stunde.
  - `index.js`: Schritt `['manager', () => manager.start()]` nach `costs`; `manager.ready()` neben `lighting.ready()` (`index.js:557`); `manager.stop()` im SIGTERM-Handler.
  - `docs/cron.md`: neue Zeile.
- **Routen** (`lib/manager/routes.js`, im Admin-`routes` von `index.js` gemountet; `test/wiring-test.js`):
  - `GET /api/v1/manager`: Einstellungen, Auswahllisten (Switches mit Vorschlag "gleiches Gerät", Push-User ohne Gäste), gelernte Profile, Plan, Batterie, Vorschläge, Status, Log.
  - `PUT /api/v1/manager`
  - 5b: `PUT /api/v1/manager/live`
- **Tab:** in `lib/dashboards/routes.js` die Tab-Liste auf `[...TABS, 'manager']` erweitern.
  - `TABS` in `record.js` und die Regex der Aufnahme-Route bleiben unverändert; auf dem Manager-Tab gibt es keine Aufnahme-Leiste.
  - `createDashboardRoutes({..., manager})` rendert die Container und das Plan-Chart serverseitig und lädt `<script type="module" src="/static/manager.mjs">`.
  - Kein Inline-Script, Formulare in `.fgrid/.field`, `#msg`.
- **`lib/web/admin-static/manager.mjs`** (createElement/textContent, Sparklines per createElementNS), Karten:
  - Gelernte Verbräuche: Qualitäts-Chip, "lernt seit N Tagen", Schalter "lernen".
  - Plan mit Vorschlagstabelle.
  - Batterie: vier Zellen, Modus aus/melden, "automatisch laden" deaktiviert mit Begründung.
  - Verbraucher: ↑↓, Modus, Details "Bedingungen", Warnung bei Regel-Nutzung.
  - Meldungen: Matrix Ereignisse × Empfänger plus Ruhezeiten.
  - 5b: Karte "Probelauf/Live" mit Bestätigungsdialog und Entscheidungslog.
- **User-Port:** nichts (auch nicht lesend). `userApi.js:292` hat eine feste Liste; das wird per Test festgenagelt. Ein lesender Manager-Tab kann später kommen.
- **i18n** (de und en in `lib/web/app/i18n-*.mjs`): `dboard.tab.manager`, `mgr.*`, `notify.manager.*`, Hilfe `dboard.manager` in `help-index.mjs` plus `help.dboard.manager.*`; 5b zusätzlich `source.manager`.
- **Doku:** `automation.md` (Abschnitt Manager), `cron.md`, `variables.md` (`manager`, `manager.state`, Restore-Verhalten), `flows.md` (Admin-Ablauf, keine neuen Outbound-Aufrufe), `permissions.md` (nur Admin), `architecture.md` (Feature-Zeile, Quelle `manager`/30), `emails.md` (Push-Ereignisse), `tests.md`, `OWNER-NOTES.md` (Entscheidungen und Offenes).

### Pakete und Reihenfolge

**5a: Lernen, Plan, Batterie, Meldungen (ohne Gerätebefehle, Manager ohne `arbiter`-Abhängigkeit)**
1. `lib/history/costs.js`: `slotRows`, `slotPrices`, `firstSlot`.
2. `lib/dashboards/climate.js`: `outdoorDays`/`forecastDays` exportieren, Hook `learnedUse`. In `index.js` den Hook an beide `createClimateView`-Stellen übergeben (`index.js:440` und über `createDashboardRoutes`), spät gebunden: `(d, h) => manager.expectedDayKWh(d, h)`.
3. `lib/manager/model.js`: `learn`, `expectedSlots`, `simulate`, `batteryTarget`, `suggest`, `inQuiet`.
4. `lib/manager/manager.js`: Einstellungen und Validierung (`mode` nur off/notify; kein `live`), `view()`, `expectedDayKWh`, Takt nur für Meldungen.
5. `lib/manager/routes.js`, Tab in `lib/dashboards/routes.js`, `manager.mjs`, i18n, Hilfe.
6. `lib/core/usage.js`: optionaler Parameter `manager`; die Entity-Suche über `switchEntityId` kommt kostenlos.
7. Verdrahtung in `index.js`, Doku.
8. **Tests:**
   - `test/manager-test.js` (Modell und Laufzeit):
     - Wochentagsmittel und Rückfall, DST mit 92/100 Slots, Temperatur-Regression, SoC bleibt innerhalb von Reserve und Kapazität, Mockup-Zahlen für das Batterie-Ziel, Vorschlag im Fenster bzw. vor `readyBy`, Ruhezeit über Mitternacht.
     - **Deny-Fälle:** ohne Empfänger null Pushes; Gast als Empfänger → Fehler beim Speichern; zum Gast herabgestufter User bekommt nichts (echte `Notify`, falscher Fetch, 0 Aufrufe); Ruhezeit verhindert den Versand; Cooldown hält über eine neue Instanz (Neustart); `live`, `mode:'auto'`, `battery.mode:'charge'` → Fehler.
     - **Statischer Guard:** `lib/manager/*` und `manager.mjs` ohne `arbiter|.command(|.send(|systemRequest|innerHTML`.
   - `test/manager-routes-test.js`:
     - Admin GET/PUT; Passwort an ohne Session → 401; falsches PUT → 400 und nichts gespeichert.
     - `/dashboards/manager` in de/en mit escapten Namen und ohne Inline-Script.
     - User-Port: `/api/v1/app/dash/manager` und `/api/v1/manager` → 404; `/dashboard?tab=manager` zeigt Energie.
     - `manager.mjs` gegen ein Minimal-DOM (Muster `dashboards-test.js:213ff`).
   - Beide Dateien in `package.json` `scripts.test`; `MIGRATED_MODULES.push('manager.mjs')` in `test/i18n-pages-test.js`.

**5b: Steuerung**
1. `lib/core/arbiter.js`: `SOURCES` plus `'manager'`, `DEFAULT_PRIORITY.manager = 30`. `lib/web/admin.js:146` Label-Liste, i18n `source.manager`. In `test/arbiter-test.js`: Quelle angenommen, Lease überstimmt (30 ≤ 100 → `skipped`).
2. `model.decide` plus Prioritätsverteilung.
3. `manager.js`: Steuer-Schleife, `ready()`, Karenz, Prüfung beim Senden, Backoff, Log, Ereignis `switched`, `setLive`. Validierung um `mode:'auto'` erweitern; nur mit `switchEntityId` mit `capability === 'switch'`, Sperr-Connectoren abgelehnt.
4. Route `PUT /api/v1/manager/live`; UI-Karte Live/Probelauf.
5. `lib/core/backup.js` `stageRestore`: `manager.live = false`.
6. **Tests `test/manager-control-test.js`** (falscher und echter Arbiter mit falschem `send`):
   - Probelauf und alle Bedingungen erfüllt → 0 Befehle, Log "würde".
   - `PUT {live:true}` → 400, live bleibt false.
   - Live → genau ein Befehl `{source:'manager', respectOverride:true}`.
   - Veraltet oder unavailable → kein Befehl, weder ein noch aus.
   - Manipulierte Settings-Zeile mit Lock-, Shutter-, Dimmer-, Scene- oder Sigenergy-Entity bei `live:true` → kein Befehl. Die Validierung lehnt jede dieser Entitäten mit 400 ab.
   - Lease → skipped und Pause; Ist-Zustand weicht ab → Pause; Regel-Befehl vor weniger als 30 min → nichts.
   - Vor `ready()` oder in der Karenz → nichts; Mindestpause übersteht einen Neustart.
   - Restore setzt `live` auf false (Muster `test/spot-test.js:314-322`).
   - Gast bekommt kein `switched`; User-Port weiter ohne Schreibroute.
   - Guard: `lib/manager` enthält genau ein `arbiter.command(`, kein `.send(`/`systemRequest`/`'lock'`.
7. Doku: Quelle/Priorität, Live-Schalter, Restore, `cron.md`, `OWNER-NOTES.md`.

### Graph impact (von Hand geprüft, kein Graph vorhanden)
- `expectedUse`: einziger Aufrufer ist `lib/dashboards/climate.js:285` (`energyOutlook`). `createClimateView` wird an zwei Stellen erzeugt: `lib/dashboards/routes.js:300` und `index.js:440` (User-Port).
- `costs.buyCt` wird in `climate.js:287` genutzt; die neuen costs-Methoden sind rein additiv.
- `createDashboardRoutes` wird an `index.js:468` aufgerufen; Tests in `dashboards*-test.js` (dort `/static/dashboards.mjs` pro Tab festgelegt; der Manager-Tab bekommt `manager.mjs`).
- Statischer Guard in `test/dashboards-test.js:206-208` (deshalb `lib/manager/`).
- Dash-Liste des User-Ports `lib/web/userApi.js:292`; die Static-Liste in `lib/web/user.js:25` bleibt ohne `manager.mjs`.
- Arbiter `SOURCES` wird nur in `arbiter.js:177` geprüft; die Label-Liste steht in `lib/web/admin.js:146`.
- `createUsage` wird an `index.js:296` erzeugt.
- `stageRestore` mit dem `costs.spot`-Muster in `lib/core/backup.js:560`.
- Notify: `eventMsg`, `push(..., skipGuests)`, `addMessage` lehnt Gäste ab (`lib/core/notify.js:40,136,165`).

### Offene Owner-Fragen (Vorschlag in Klammern)
1. Lernen standardmäßig an? (ja, nur lesend)
2. Priorität des Managers 30, Regeln und Klima haben Vorrang? (ja)
3. Unverknüpfte ntfy-Empfänger erlaubt? (ja, Gäste nie)
4. Grenze für veraltete Werte 300 s; Überschuss zählt Batterieladung erst ab 90 % SoC? (ja)
5. Ruhezeit verwirft Meldungen statt sie nachzuholen? (verwerfen)
6. Live-Schalten nur mit eingeschaltetem Admin-Passwort? (offen; Lighting und Klima verlangen das heute nicht)
7. Nach einem Restore nur `live` aus, Modi bleiben? (ja)

### Relevante Dateien
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/dashboards/outlook.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/dashboards/climate.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/dashboards/routes.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/history/costs.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/history/tariff.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/connectors/forecast/ForecastConnector.js (`pvHours`, `hourly`)
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/core/arbiter.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/core/notify.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/core/usage.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/core/backup.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/lighting/controller.js (Vorlage)
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/web/userApi.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/web/admin.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/index.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/mockup/dashboards.html (Zeilen 225-241, 779-908)
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/test/dashboards-test.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/test/spot-test.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/test/i18n-pages-test.js
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/docs/cron.md
- /Users/enno/Documents/ClaudeCode/Homematic/1 Controller/docs/OWNER-NOTES.md
