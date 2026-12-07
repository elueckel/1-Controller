# Plan P4: genaue Auswertung (Speicher als Topf) und Vergleichstarif

Grundlage: die Dateien unten vollständig gelesen, dazu alle Tests, die P4 berührt. Ich habe nichts geschrieben. Es gibt kein `graphify-out/`, also auch keinen Graph. Die Aufrufer habe ich per Grep gesucht und im Code nachgelesen (Abschnitt „Aufrufer“).

## 1. Grundentscheidungen

- **Nur ergänzen, nichts ersetzen.** `ct`, `ct_real` (Modell A) und `benefit()` bleiben unverändert. Neu kommen vier Spalten in `energy_day` und eine Tabelle `energy_pool` hinzu. Keine bestehende Test-Erwartung ändert sich.
- **Der Vergleichstarif bekommt eine eigene Settings-Zeile `tariffs.compare`** im Format `{buy, feed}`, geprüft mit `tariff.validateTariffs`. Er kommt nicht in `tariffs`, weil sonst `costs-routes-test.js:85` und `tariff-test.js:20` brechen (beide prüfen `{buy:[],feed:[]}` mit deepStrictEqual).
- **Qualitätsbits liegen in der bestehenden Spalte `q`**, damit keine eigene `q_cmp`-Spalte nötig ist. Neue Bits in `flows.Q`:
  - `POOL_EST: 128`: Teil der Entladung hat unbekannte Herkunft.
  - `CMP_EST: 256`: Vergleichspreis mit Ersatzpreis geschätzt.
  - `CMP_NO_TARIFF: 512`: an dem Tag gilt kein Vergleichstarif.
  - `partial()` (Maske GAP|APPROX|RESET|NO_TARIFF|PRICE_EST) bleibt gleich. Dadurch ändern sich vorhandene „teilweise geschätzt“-Hinweise nicht.
- **Ein gemeinsamer Topf, zwei Kostenbasen.** Die Energiemengen sind für den aktuellen Tarif und den Vergleich gleich, nur die Kosten unterscheiden sich. Feste Regel (wird getestet): Die aktuellen Werte dürfen nie vom Vergleichstarif abhängen.

## 2. Reihenfolge der Änderungen

### Schritt 1: Migration 25 in `lib/core/db.js`
Neuen Eintrag ans Ende von `MIGRATIONS` anhängen, mit Kommentarzeile `// 25: ...`:
```sql
ALTER TABLE energy_day ADD COLUMN ct_pool REAL;      -- Topf-Modell: Netzanteil zum Bezugspreis + Batterieanteil zum Netz-Mischpreis des Topfs (Solar 0)
ALTER TABLE energy_day ADD COLUMN ct_pool_pv REAL;   -- entgangene Einspeisung des Solaranteils (direkt + über die Batterie)
ALTER TABLE energy_day ADD COLUMN ct_cmp REAL;       -- Vergleichstarif zum Preis jeder Viertelstunde
ALTER TABLE energy_day ADD COLUMN ct_cmp_pool REAL;  -- Topf-Modell mit Vergleichspreisen (Solar 0)
CREATE TABLE energy_pool (day INTEGER PRIMARY KEY, pv REAL NOT NULL, grid REAL NOT NULL, unk REAL NOT NULL, ct REAL NOT NULL, pv_ct REAL NOT NULL, ct_cmp REAL, pv_ct_cmp REAL);
```
- `energy_pool` hält den Topfstand am Ende jedes lokalen Tages: Wh nach Herkunft Solar/Netz/unbekannt, Kostenbasis in ct und Einspeisewert in ct.
- Damit lässt sich der Stand an jedem Starttag wiederherstellen.
- Die Tabelle wandert in jedes Backup mit (`VACUUM INTO`).

### Schritt 2: `lib/history/flows.js` (reine Funktionen)
- Die neuen `Q`-Bits aus Abschnitt 1 eintragen.
- `poolEmpty(sets)` liefert `{pv:0, grid:0, unk:0, ct:[0..], pvCt:[0..]}`.
- `poolDay(start, {pvToBat, gridToBat, D}, sets, {eff, capWh})`:
  - `sets` ist `[{buy, feed}, ...]` mit Float64Array in ct/kWh; NaN bedeutet „kein Preis“.
  - Rückgabe: `{state, mix: Float64Array[] (ct je entladener kWh, Netzkosten), mixPv: Float64Array[] (ct je kWh, entgangene Einspeisung), est: Uint8Array}`.
- Ablauf je Viertelstunde, erst Laden, dann Entladen:
  - **Solar laden:** `pv += pvToBat*eff`; für jeden Satz `pvCt[i] += pvToBat/1000 * (feed NaN ? 0 : feed)`.
  - **Netz laden:**
    - Hat Satz 0 (aktueller Tarif) keinen Preis, geht die Ladung in `unk` und `est` wird gesetzt.
    - Sonst `grid += gridToBat*eff` und `ct[i] += gridToBat/1000 * buy[i]`. Fehlt nur der Vergleichspreis (Satz 1), zählt er 0 (`ponytail:`); der Tag trägt dann ohnehin CMP_NO_TARIFF.
    - Verluste stecken im Preis (Ladepreis / η). Bei η = 100 % gilt der Wunsch „zu genau diesem Preis“ wörtlich.
  - **Kappung:** Ist `capWh` gesetzt und der Inhalt größer, werden alle Mengen und Basen anteilig gekürzt. Der Mischpreis bleibt dabei gleich.
  - **Entladen D:**
    - `take = min(D, tot)`, `f = take/tot`. Entnommen werden die Anteile `ct[i]*f` und `pvCt[i]*f`, ebenso `unk*f`, dazu das Defizit `D - take` als unbekannte Herkunft.
    - Danach alles mit `(1 - f)` skalieren.
    - `mix[i][k] = ctEntnommen/(D/1000)`, `mixPv[i][k]` entsprechend.
    - `est[k] = 1`, wenn mehr als 5 % unbekannt sind.
  - Fällt der Gesamtinhalt unter 1e-6, wird auf null gesetzt.
- Den Kopfkommentar anpassen (P4 ist gebaut).
- **Wichtig:** In `flows.js`, `costs.js`, `costsRoutes.js` und `tariff.js` darf auch in Kommentaren nie `connector.`, `.send(`, `arbiter` oder `systemRequest` vorkommen. Die statische Prüfung in `costs-test.js:197-200` schlägt sonst fehl.

### Schritt 3: `lib/history/costs.js`

**a) Einstellungen**
- `settings()` liefert zusätzlich `battery: {efficiencyPct (Standard 90), capacityKWh (Standard null)}` und `solarValue: 'feed'|'zero'` (Standard `'feed'`).
- `validateSettings`: Schlüssel `battery` und `solarValue` erlauben.
  - `battery` als Objekt, nur `efficiencyPct` (50..100) und `capacityKWh` (null oder 0.5..1000); fehlende Werte kommen aus den aktuellen Einstellungen.
  - Unbekannte Schlüssel lösen weiter einen Fehler aus.
- `saveSettings`: Ändert sich `battery`, wird wie bei `hpChanged` ab `now - MAX_BACKFILL_S` neu gerechnet. Bei `solarValue` reichen `bump()` und `kick()`, weil beide Bewertungen gespeichert sind.

**b) Vergleichstarif**
- `compareTariffs()` liest die Zeile `tariffs.compare`, ersatzweise `tariff.empty()`. `hasCompare()` ist `buy.length > 0`.
- Die Diff-Schleife aus `saveTariffs` (Zeilen 149-161) wird zu `changedFrom(old, next)` plus `markFromDate(str)` umgebaut.
- `saveTariffs` und das neue `saveCompare(body)` nutzen beide diese Helfer. `saveCompare` prüft mit `validateTariffs`, speichert, markiert ab dem frühesten geänderten Periodenstart als dirty, ruft `bump()` und `kick()` auf.

**c) Börsenabruf (Owner-Entscheidung 5)**
- Bei `createSpot` zählt `hasSpotTariff` auch Vergleichsperioden vom Typ `spot` mit.

**d) `modelDay`**
- Rückgabe zusätzlich `h` (Hausverbrauch je Viertelstunde, `m.H`), `pvToBat` (`m.pvToBat`) und `D` (Entladung `A.D`).

**e) `computeDay`**
- **Vergleichspreise:** `cmp = hasCompare() ? {buy: dayPrices(C,'buy',…), feed: C.feed.length ? dayPrices(C,'feed',…) : prices.feed} : null`. `priceDeps` wird mitbenutzt, die Börsenpreise also nur einmal gelesen.
- **Starttopf:** Zeile `energy_pool` des Vortags lesen (`addDays(..., -1)`).
  - Fehlt sie, startet der Topf leer.
  - Ist `ct_cmp` NULL, übernimmt der Vergleich die aktuelle Basis. Ein neu eingerichteter Vergleich startet so mit demselben Inhalt.
- **Topf rechnen:** mit `A` wird `flows.poolDay(...)` aufgerufen. Ohne `A` bleibt der Topfstand unverändert.
- **Speichern:** Die Zeile des Tages wird immer per Upsert geschrieben, `ct_cmp`/`pv_ct_cmp` nur mit Vergleich.
- **`fold1(rows, side, real, share)`:**
  - `share(k)` liefert `[g, b, s]`. Für `c:*` und `flow:home` gilt `[A.g[k], batToHome/h, pvToHome/h]`, bei h = 0 `[1,0,0]`.
  - Feste Werte: `flow:pvToHome` `[0,0,1]`, `flow:batToHome` `[0,1,0]`, `flow:gridToHome` `[1,0,0]`. `flow:gridToBat` bekommt keinen Anteil, nur `ct_cmp`.
  - Der Vergleichsteil wird **vor** dem bestehenden `if NaN(p) continue` gerechnet, damit `ct`, `ctReal`, Zonen und alte Bits gleich bleiben.
  - Formeln:
    - `ctPool += kWh*(g*p + b*mix0)`
    - `ctPoolPv += kWh*(s*pf0 + b*mixPv0)`, dabei `pf0` = Einspeisepreis, NaN zählt als 0
    - `ctCmp += kWh*pc`
    - `ctCmpPool += kWh*(g*pc + b*mix1)`
  - Bits: `POOL_EST`, wenn `b > 0` und `est[k]`; `CMP_EST` und `CMP_NO_TARIFF` wie bei PRICE_EST und NO_TARIFF.
  - Rückgabe: `null` überall dort, wo kein Preis oder kein `share` vorliegt.
- **Upsert-SQL** um die vier Spalten erweitern. Zeilen von Verbrauchern und Haus bekommen zusätzlich `A.q & Q.BALANCE` in `q`, damit die Topfwerte BALANCE erben. Sichtbar ändert sich nichts, weil BALANCE nicht in der Maske liegt.

**f) `runOnce`**
- Konstante `MODEL_V = 2`, Prüfung `st.modelV !== MODEL_V`.
- Folge: einmal alle 800 Tage neu rechnen, damit die neuen Spalten gefüllt sind.

**g) `fold()`**
- Das SELECT liest auch die vier neuen Spalten. Summiert werden `ctPool`, `ctPoolPv`, `ctCmp` und `ctCmpPool`, jeweils null-bewusst wie `ct`.
- Dazu Paarsummen für den Vergleich je Reihe:
  - Wenn `ct_pool` und `ct_cmp_pool` vorhanden sind, `cur = ct_pool` und `alt = ct_cmp_pool`, sonst `ct` und `ct_cmp`.
  - Nur Tage mit beiden Werten zählen in `pc`/`pa`, sonst `cmpMissing++`.

**h) Neue Hilfsfunktionen**
- `poolEur(o)`: `ctPool` plus `ctPoolPv`, falls `solarValue === 'feed'`.
- `poolView(row)` liefert `{kWh, pvPct, gridPct, unkPct, gridCt, pvValueCt}`.
- `benefitPool(f, from, to)`:
  - `battery = batToHome.ct - batToHome.ctPool - (feed ? ctPoolPv : 0)`
  - `batteryPv = ctPoolPv`
  - `avgPoolCt` und `avgBuyCt` je kWh
  - `start`: letzte `energy_pool`-Zeile mit `day < from`; `end`: letzte mit `day <= to`
  - `partial` aus POOL_EST, `balance` aus BALANCE
  - Ergebnis `null` ohne Batterieentladung.
- `compareDays(from, to)`:
  - Ein SELECT auf die Tageszeilen von `flow:import` und `flow:export` mit `ct`, `ct_cmp` und `q`.
  - Je Tag: `cur = imp.ct - (exp.ct ?? 0)`, `alt = imp.ct_cmp - (exp.ct_cmp ?? 0)`; ein Tag zählt nur, wenn beide Import-Werte vorhanden sind.
  - Zusätzlich `estDays` (CMP_EST) und `missingDays`. Ergebnis wird in `memo` gehalten.
- `compareReport(from, to, group, f)`:
  - `{name, spot, total:{cur, cmp, diff, days, estDays, missingDays}, buckets:[{key, cur, cmp, diff, est, missing}], consumers:[{id, name, room, kWh, cur, cmp, diff, partial}], home, battery:{gridToBat:{kWh, cur, cmp}, batToHome:{kWh, poolCur, poolCmp}}}`
  - Gruppierung: day (`dayStr`), week (Montag der Woche über `weekdayOf` aus `../core/holidays`), month (`slice(0,7)`), year.
  - `name`: Name der Vergleichs-Bezugsperiode, die am Ende des Zeitraums gilt (`tariff.periodFor`), sonst die letzte.
- `poolInfo()`:
  - `{battery, solarValue, measuredPct}`, dabei `measuredPct` = Summe Entladung / Summe Ladung der letzten 365 Tage aus `energy_day`, nur ab mehr als 1 kWh Ladung.
  - `now`: letzte `energy_pool`-Zeile, über `poolView`.

**i) Öffentliche Funktionen**
- `report(from, to, group)`:
  - Zeilen zusätzlich mit `poolEur`, `poolSolarEur`, `cmpEur`, `poolPartial` (POOL_EST|BALANCE oder partial) und `cmpPartial`.
  - Neue Schlüssel: `solarValue`, `pool: benefitPool(...)`, `compare: hasCompare() ? compareReport(...) : null`.
  - `group` automatisch: bis 62 Tage `day`, bis 731 `month`, sonst `year`.
- `summary`: früher Ausstieg mit `configured:false` unverändert. Neu, nur wenn vorhanden, damit der Payload sonst gleich bleibt:
  - `battery:{eur}`
  - `compare:{name, eur, base, diff, partial}`
- `detail`: Das SELECT liest auch die neuen Spalten. `total` zusätzlich mit `poolEur`, `cmpEur`, `cmpBaseEur`, `compareName` und `solarValue`; `'week'` bleibt abgelehnt.
- Exporte ergänzen: `compareTariffs`, `saveCompare`, `poolInfo`, `compareReport`.
- Den Kommentar `ponytail` in Zeile 8 aktualisieren.

### Schritt 4: `lib/history/costsRoutes.js` (nur Admin-Port)
- **Neue Routen:** `GET /api/v1/costs/compare` liefert `{tariffs}`, `PUT` gibt bei Fehlern 400 mit `code:'costs.invalid'`. Beide werden vor dem Report-Zweig eingehängt.
- **Report:** `GET .../report?group=` nimmt nur `day|week|month|year` an (sonst 400). `day` ist höchstens 400 Tage erlaubt (sonst 400).
- **Settings:** `GET .../settings` liefert zusätzlich `pool: costs.poolInfo()`.
- **Seite:**
  - Karte `c-pool` nach `c-consumers`: Felder per `field()`: `#p-eff` (Zahl), `#p-cap` (Zahl), `#p-solar` (Auswahl feed/zero); dazu `<ul id="p-info" role="status">` und `.actions` mit `save-pool`.
  - Karte `c-compare` nach `c-tariffs`: `<h3>` mit `costs.side.cbuy` und `#c-cbuy`, dann `costs.side.cfeed` und `#c-cfeed`, Knöpfe `add-cbuy`, `add-cfeed`, `save-compare`.
  - In `c-report` ein Feld `#c-group` (Auswahl).
  - Kein `style=`, kein Inline-Script, nur `.fgrid`/`.field`/`.hint`/`.actions`.

### Schritt 5: `lib/web/admin-static/costs.mjs`
- **Tarif-Editor wiederverwenden:** Seiten `['buy','feed','cbuy','cfeed']` in `drawTariffs` und `find`.
  - In `periodEditor` und `spotFields` wird `side === 'feed'` zu `isFeed(side)` (`/feed$/`); `buy` entsprechend.
  - Leer-Hinweis für `cfeed` über `costs.empty.cfeed`.
  - `saveCompare()` schickt `PUT /api/v1/costs/compare {buy: cbuy, feed: cfeed}`; `load()` holt zusätzlich `GET /compare`.
- **Report-Tabelle:** neue Spalte `costs.col.pool` (`poolEur`). Die Hinweiszeile ändert sich je nach `solarValue`.
- **Nutzen-Abschnitt:** Zeilen für den Topf (Ersparnis Batterie, Durchschnittspreise, Topf am Anfang und Ende, Hinweis bei POOL_EST).
- **Vergleichsblock**, wenn `r.data.compare` vorhanden ist: Summen, Tabelle der Zeiträume, Tabelle je Verbraucher, Zeile Batterie, Hinweise zu geschätzten oder fehlenden Tagen, bei `spot` der CC-BY-Hinweis.
- **Karte Topf:** Werte aus `settings.battery`/`solarValue` füllen, `#p-info` aus `pool`. Speichern schickt `PUT /settings {battery:{efficiencyPct, capacityKWh: '' → null}, solarValue}`, danach Neuladen.

### Schritt 6: App
- **`lib/web/app/vm.mjs` `costsVM`** (Zeilen nur, wenn die Felder da sind):
  - nach `solar`: `c.battery` als Zeile `app.cost.battery`
  - nach `net`: `c.compare` als Zeile `app.cost.compare` `{name}` mit Text `app.cost.compareText` `{eur, diff}`, mit Vorzeichen, bei `partial` mit dem Zusatz `app.cost.compareEst`.
- **`costDetailVM`:**
  - `real`: mit `total.poolEur` die Texte `app.cost.realPool` bzw. `realPoolZero`, sonst der bisherige `realEur`-Text.
  - Neues Feld `compare` aus `app.cost.compareLine` `{name, eur, base}`.
- **`lib/web/app/views.mjs` `costScreen`:** nach Zeile 294 eine Zeile `vm.compare ? h('p',{class:'hint'},vm.compare) : null`.
- `COST_RANGES` bleibt bei drei Einträgen (Woche nur im Admin, siehe Abschnitt 5).

### Schritt 7: Texte DE und EN (`lib/web/app/i18n-de.mjs`, `i18n-en.mjs`)
- **Admin:**
  - `costs.heading.pool`, `costs.hint.pool`
  - `costs.pool.eff`, `.effHint`, `.cap`, `.capHint`, `.solar`, `.solar.feed`, `.solar.zero`, `.solarHint`, `.measured` `{pct}`, `.now` `{kwh, pv, grid, unk, ct}`
  - `costs.col.pool`, `costs.hint.pool.feed`, `costs.hint.pool.zero`
  - `costs.benefit.pool.title`, `.battery`, `.solarLost`, `.avg` `{pool, buy}`, `.stored` `{a, b}`, `.est`
  - `costs.heading.compare`, `costs.hint.compare` (feed leer = aktuelle Einspeisung; ältere Börsenpreise per Import; Batterie wie gemessen, keine Optimierung; Grundpreise nicht enthalten)
  - `costs.side.cbuy`, `costs.side.cfeed`, `costs.empty.cfeed`
  - `costs.cmp.title` `{name}`, `.cur`, `.alt`, `.diff`, `.col.period`, `.est` `{n, days}`, `.missing` `{n}`, `.battery` `{kwh, cur, alt}`, `.consumers`
  - `costs.field.group`, `costs.group.day|week|month|year`
- **App:** `app.cost.battery`, `.compare`, `.compareText`, `.compareEst`, `.realPool`, `.realPoolZero`, `.compareLine`.
- **Hilfe:** `help.costs.pool.title|short|long` und `help.costs.compare.title|short|long`.
- `costs.benefit.hint` umformulieren: „vereinfacht; die genaue Bewertung steht unter ‚Batterie als Topf‘“. Kein Test prüft diesen Text.

### Schritt 8: `lib/web/app/help-index.mjs`
- Einträge `costs.pool` (Anker `c-pool`) und `costs.compare` (Anker `c-compare`), Seite `/energy-costs`, Zielgruppe admin.
- Beide in `related` von `page.energy.costs` aufnehmen. `help-test` verlangt Anker und Texte in beiden Sprachen.

### Schritt 9: Tests (nur anhängen)
Neue Datei `test/costs-pool-test.js`, an die Kette in `package.json` `scripts.test` anhängen. Aufbau wie in `costs-model-test.js`: Fake-Recorder, `openDb(':memory:')`, TZ Berlin, NOW 2026-12-04 12:00.

**1. `poolDay` rein**
- η = 1: 1 kWh Netz zu 10 ct plus 1 kWh Solar zu 8 ct Einspeisung, 1 kWh entladen: `mix` 5, `mixPv` 4, Inhalt danach halb.
- η = 0,8: 1 kWh zu 20 ct ergibt einen Mischpreis von 25 ct/kWh.
- Leerer Topf und D > 0: Defizit, `est` gesetzt, `mix` 0.
- Kappung: Inhalt gekürzt, Mischpreis gleich.
- Zwei Preissätze: gleiche Wh, verschiedene Basen.
- Ohne Bezugspreis: Ladung geht in `unk`.

**2. Integration**
- Szenario (zeitabhängige Watt): 00-06 Uhr Netz +1500, Haus 1000, Batterie +500 bei 10 ct (tou); ab 06 Uhr Netz 500, Haus 1000, Batterie -500 bei 40 ct; kein PV-Leistungswert, also 0.
- Erwartung bei η = 100 % für 12-04:
  - Netzladung 3 kWh für 30 ct
  - `batToHome` 2,875 kWh mit `eur` 1,15 und `poolEur` 0,2875
  - Ersparnis Batterie 0,8625 €
  - Topf am Ende 0,125 kWh zu 10 ct/kWh
- Ohne Entladung gilt `poolEur(feed)` = `realEur`; Szenario wie in `costs-model-test` mit 0,94.
- **Vergleich fest 25 ct:** aktuell 2,05 €, Vergleich 2,96875 €, Unterschied +0,91875 €; dazu Wochen- und Monatsbuckets.
- **Unabhängigkeit:** `ct_pool` und `ct` sind mit und ohne Vergleich identisch.
- **Deterministisch:** Zeilen von `energy_day` und `energy_pool` sichern, `rebuild('2026-12-04')`, rechnen: alles identisch, auch der Starttopf aus der Zeile des Vortags.
- **η 90 %:** Defizit, POOL_EST, `report.pool.partial`.
- **Einstellungen:** Batterieänderung setzt dirty, `solarValue` nicht, die Zahlen wechseln trotzdem. Abgelehnt werden `efficiencyPct` 40, unbekannte Schlüssel in `battery` und `solarValue` `'x'`.
- **`saveCompare`:** ungültige Eingabe löst einen Fehler aus und speichert nichts. Gültige Eingabe setzt dirty ab dem Periodenstart.
- **Börse als Vergleich:** Zeilen in `price_slot` mit `imp` NULL nur für einen Teil der Viertelstunden, Rest mit `fallbackCt`: CMP_EST, `estDays > 0`, `summary.compare.partial`.
- **`modelV`:** `costs.state.modelV = 1` setzen und rechnen lassen: die neuen Spalten sind gefüllt.
- **`hasSpotTariff`:** wird wahr, wenn nur der Vergleich Börse ist (falls der Owner zustimmt).

**3. Admin-Routen** (direkt über `createCostsRoutes`)
- `compare` GET/PUT mit 200 und 400.
- `group` ungültig oder `day` über 400 Tage: 400.
- `settings` enthält `pool`.
- Seite DE und EN enthält `c-pool`, `c-compare`, `p-eff`, `c-group`, kein Inline-Script.

**4. Ablehnungen (Deny)**
- Echter Admin-Server mit Passwort (Aufbau aus `costs-routes-test.js:112-127` übernehmen): GET/PUT `compare` und `report?group=week` geben 401.
- Benutzer-Port (Aufbau aus `costs-routes-test.js:129-153`):
  - Gast bekommt 403 auf `energy/costs` mit Vergleich.
  - `energy/costs/compare` gibt für den Admin 404 (kein Handle).
  - Keine Entity-ID in `summary`/`detail` mit `battery`/`compare`.
  - Keine Euro-Werte im Energy-Payload.

**5. VM**
- `costsVM` mit `battery` und `compare` (EN-Labels, Vorzeichen, Hinweis „geschätzt“), DE-Zahlenformat.
- `costDetailVM`: Text für den Topf-Echtwert und Vergleichszeile.

Die statischen Prüfungen (keine Gerätebefehle, `lib/ai`/`mailReports`/`energy.js` ohne Euro-Werte) decken `costs-test` und `costs-model-test` schon ab. Diese Dateien nicht anfassen.

### Schritt 10: Doku
- **`docs/flows.md`:**
  - §11p: Überschrift auf P0-P4; neue Punkte 4c „Battery pool“ (Formeln, η, Kapazität, unbekannte Herkunft, BALANCE/POOL_EST, `energy_pool`, Rechnung Tag für Tag, `modelV` 2) und 4d „Comparison tariff“ (`tariffs.compare`, Routen, Gruppierung, Vergleich je Verbraucher als bezahlter Anteil mit Solar 0, Batterie nur als Ausweis, Grundpreise nicht enthalten).
  - Punkt 5 (App-Zeilen) und die Testzeile ergänzen.
  - §11q P3: Abruf auch bei einem Vergleichstarif vom Typ `spot`.
  - Abschnitt 11 (Ausgehendes) prüfen.
- **`docs/variables.md`:** Zeile `costs` um `battery` und `solarValue` ergänzen; neue Zeile `tariffs.compare` (keine Geheimnisse, Name passt nicht auf die Redaction-Regex); `costs.state.modelV` 2.
- **`docs/architecture.md` Zeile 18:** Migration 25 nennen.
- **`docs/cron.md` Zeile 43:** Topf läuft Tag für Tag; nach dem Update wird einmal neu gerechnet.
- **`docs/permissions.md` Zeile 150:** neue Felder im Payload, gleiche Freigaben.
- **`docs/tests.md`:** Zeile für `costs-pool-test`.
- **`docs/OWNER-NOTES.md` „Kosten und Ertrag“:** P4 Topf und Vergleich gebaut; Rest von P4 offen (Auto gegen Benzin, Schätzverbraucher, Grundpreis, Scheiben kürzen); Entscheidungen aus Abschnitt 5.

## 3. Aufrufer (kein Graph; per Grep gefunden und im Code geprüft)
- `costs.summary`/`detail`: `lib/web/userApi.js:367-376`. Die Freigabe (`need('read')`, kein Gast, `costs.allowed`) bleibt; das Handle-Muster `[\w-]{1,24}` liefert für `compare` 404.
- `costs.report`: `lib/history/costsRoutes.js:140`. `createCosts` wird in `index.js:195` aufgerufen und braucht keinen neuen Parameter; `test/wiring-test.js` bleibt unberührt.
- `energy_day` wird nur in `lib/history/costs.js` gelesen und geschrieben, dazu in `test/costs-import-test.js:181`. Dieser Test prüft nur einzelne Bits (`& 32`, `& 2`), die neuen Bits stören nicht.
- `tariff.validateTariffs`/`dayPrices`: `costs.js`, `tariff-test`, `costs-import-test`; beide bleiben unverändert.
- `flows.modelA`/`Q`: `costs.js` und `costs-model-test` (prüft `Q.BALANCE === 64`).
- `spot.hasSpotTariff`: nur in `costs.js:68`.
- Backup: `lib/core/backup.js` kopiert die ganze DB; nur `costs.spot` wird beim Restore zurückgesetzt. Kein neues Geheimnis.

## 4. Test-Erwartungen, die sich bei Ersatz statt Ergänzung ändern würden
Mit diesem Plan ändert sich keine davon.
- `test/costs-routes-test.js:85` und `test/tariff-test.js:20`: wenn der Vergleich in `tariffs` oder `validateTariffs` säße.
- `test/app-vm-test.js:1396` (drei Zeiträume) und `test/costs-test.js:139` / `test/costs-routes-test.js:171` (Detail `week` → null/404): wenn die App eine Woche bekäme.
- `test/app-vm-test.js:1401` und `test/costs-model-test.js:154`: genaue Zeilenliste von `costsVM`, falls Vergleichs- oder Batteriezeile immer erschiene.
- `test/costs-routes-test.js:188`: `{configured:false, range}`, falls `summary` ohne Tarif Vergleichsdaten lieferte.
- `test/costs-model-test.js:82/83/88/91` (`realEur` 0,94 und Haus): nur betroffen, wenn `ct_real` ersetzt würde. Im Prüfszenario gibt es keine Entladung, also wäre der Wert bei Bewertung „feed“ trotzdem gleich.
- `test/costs-model-test.js:107-109` (`batToHome.eur` und `benefit.battery` zum Bezugspreis): würde sich ändern, wenn `benefit.battery` auf das Topf-Modell umgestellt würde.

## 5. Offene Owner-Entscheidungen (mit vorgeschlagenem Standard)
1. **Wirkungsgrad:** Vorschlag 90 %, Verluste stecken im Preis (Ladepreis / η). Der gemessene Wert (Summe Entladung / Summe Ladung) steht daneben. Bei 100 % gilt „zu genau diesem Preis“ wörtlich, aber ohne Kapazität wächst der Topf dann langsam über den echten Inhalt hinaus. Kapazität eintragen wird empfohlen.
2. **Unbekannte Herkunft** (Start ohne Verlauf, Defizite, Netzladung ohne Tarif): Vorschlag Wert 0 und Markierung POOL_EST. Alternative: Bezugspreis im Moment der Entladung (bisherige Logik).
3. **Standard für die Solarbewertung:** Vorschlag `feed` (wie das bisherige „echte Kosten“), umschaltbar auf `zero` ohne Neuberechnung.
4. **App-Detail:** Vorschlag, den Topf-Echtwert statt Modell A zu zeigen; Admin zeigt beide.
5. **Börsenabruf auch für einen Vergleichstarif vom Typ `spot`:** derselbe Host und Aufruf, weiter nur mit eingeschaltetem Schalter. Das erweitert aber, wann eine ausgehende Verbindung entsteht, und braucht deshalb eine Freigabe. Ohne Freigabe kommen Vergleichspreise nur per Import. Auch mit Freigabe reicht der Abruf nur 7 Tage zurück; ältere Tage brauchen einen Import.
6. **Einspeisung im Vergleich:** leer bedeutet die aktuelle Einspeisung.
7. **Nur ein Vergleichstarif**, kein Satz mehrerer benannter Tarife.
8. **Vergleich je Verbraucher** auf Basis „bezahlt“ (Solar 0). Bei gleicher Einspeisung ist der Unterschied für beide Bewertungen gleich.
9. **Woche:** nur im Admin, als Wochen ab Montag. Eine Woche in der App bräuchte eine Teständerung (`app-vm-test.js:1396`).
10. **Grundpreise** fehlen im Vergleich; das gehört zum offenen P4-Punkt „Grundpreis“. Bei dynamischen Tarifen kann die Grundgebühr den Unterschied umkehren.
11. **CC-BY-Hinweis** für Börsendaten nur im Detail und auf `/energy-costs`, nicht in der App-Karte (wie bisher).

## 6. Leistung
- **Je Tag zusätzlich:** ein Lese- und ein Schreibzugriff auf `energy_pool`, zwei `dayPrices` (nur mit Vergleich, Börsenpreise werden mitbenutzt), eine Schleife über 96 Viertelstunden für den Topf und etwas Rechnen in `fold1`. Geschätzt höchstens 10-20 % mehr pro Tag.
- **Einmalig nach dem Update:** bis zu 800 Tage neu rechnen (wie bei `modelV` 1), im Hintergrund mit den bestehenden Pausen.
- **Abfragen:** vier Spalten mehr in `fold`, `compareDays` mit höchstens 2 × 3660 Tageszeilen und Memo, Gruppierung `day` auf 400 Tage begrenzt.

## 7. Schnittstellen für ein späteres Dashboard
Reines JSON ohne HTML, Euro als Zahl, ISO-Datumsangaben, Qualität als Booleans:
- `costs.report(from, to, group)` mit den Blöcken `pool` und `compare`
- `costs.compareReport(fromInt, toInt, group)`
- `costs.poolInfo()` (Inhalt und Mischpreis jetzt)
- `summary` (`battery`, `compare`) für die Nutzer-App

Ids nur auf dem Admin-Port, auf dem Benutzer-Port nur Handles.

Nicht vorgesehen: `./build.sh`, Versionserhöhung, HCU-Zugriff, neue Abhängigkeit, Änderungen an `index.js`.

## Betroffene Dateien
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/core/db.js`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/history/flows.js`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/history/costs.js`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/history/costsRoutes.js`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/web/admin-static/costs.mjs`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/web/app/vm.mjs`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/web/app/views.mjs`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/web/app/i18n-de.mjs`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/web/app/i18n-en.mjs`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/lib/web/app/help-index.mjs`
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/test/costs-pool-test.js` (neu)
- `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/package.json` (Testkette)
- Doku in `/Users/enno/Documents/ClaudeCode/Homematic/1 Controller/docs/`: `flows.md`, `variables.md`, `architecture.md`, `cron.md`, `permissions.md`, `tests.md`, `OWNER-NOTES.md`