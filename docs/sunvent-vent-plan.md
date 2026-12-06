# Plan: Sonne & Lüften, Phase 2 „Lüftung" (Umsetzungsplan, vom Owner freigegeben: "baue Lüftung")

Nur Entscheidung, keine Steuerung; Regeln steuern über den Arbiter. Entitäten nur lesbar (Connector `climate`).

## 0. Grundentscheidungen
- Eigener reiner Kern `lib/climate/sunventVent.js`. `sunvent.js` bleibt unverändert. Wiederverwendet: `sunvent.latch`, `slugIds`, `posAt`, `SvLog`, `sunventUsers`/`sunventRulesReading`, `warnerEntity`.
- Eigene Einstellungszeile und eigene Routen (`climate-sunvent-test.js:49` pinnt `validateSunvent({})` = `{warmDayC:20, areas:[]}`; `sunvent-sim-test.js:92-95` pinnt die Antwortform von `/sunvent/simulate`).
- Entitäten bleiben immer verfügbar und schließen im Zweifel: fehlen Daten, `allowed=false` (bewusste Abweichung von Sonne; Kommentar `climate.js:8-12` ergänzen).
- Neustart: vor `this.isReady` entscheidet die Lüftung nichts, sie veröffentlicht nur den gespeicherten Stand.

## 1. Datenmodell
Einstellungszeile `climate.sunvent.vent` = `{vents:[…]}`, max. 8 Bereiche, PUT ersetzt die Liste, bei 400 wird nichts geschrieben:
```
{ id, name,                 // id Slug via sunvent.slugIds(list,'vents','vent'); name 1-80
  roomEntityId,             // PFLICHT, capability 'temperature' (Wintergarten-Fühler) = R_in
  rainEntityId: null,       // optional, capability 'rain'
  homeVarId: null,          // optional, Variablen-ID (ohne 'var:'), type 'boolean' ('Jemand zuhause')
  presenceEntityId: null,   // optional, capability 'presence' | 'motion'
  presenceHoldMin: 30,      // 0-240
  hotC: 25,                 // 20-35  oben 50 % ab hotC, 100 % ab hotC+1
  bigHeatC: 28,             // 20-40, >= hotC+1 (Pfad bigHeatC)  unten 100 %
  nightTargetC: 21,         // 18-28, <= hotC
  minOutdoorC: 12,          // 0-25  darunter nie öffnen
  deltaK: 2,                // 0.5-10 außen mind. so viel kühler als innen
  coolMode: 'auto',         // 'auto'|'on'|'off'
  coolForecastC: 26,        // 18-40 Auto-Kühlung an bei temperature.max24h >= x, aus bei <= x-1
  rainHoldMin: 30,          // 0-240
  openDwellMin: 10, closeDwellMin: 10 }  // 0-120
```
- `validateVents(body, {registry, variables})` streng: unbekannter Schlüssel (oben/je Bereich) -> 400 mit `path`; falsche Capabilities; Dubletten. Kein Schlüsselname endet auf pass/secret/token/apikey/pin(s).
- Zustand `climate.sunvent.ventState` = `{vents:{[id]:{level, allowed, cool, rain, delta, outOk, w1, w2, w3, big}}}` (Latches `{on}`), nur bei Übergängen schreiben; `pend`/`since` nur im Speicher. NICHT in `climate.sunvent.state` (sunventStep überschreibt sie beim frühen Return, `climate.js:765-768`).
- Pausevariable `climate-pause-vent-<id>` (boolean, false): beim Speichern anlegen, bei Umbenennung umbenennen, beim Löschen des Bereichs NICHT löschen. Präfix `climate-pause-` ist schon für KI/Chat gesperrt (`lib/ai/policy.js:53`, `chat.js:81`, `intents.js:217`).
- Ring 200 je Bereich, Kurve 288 Punkte (5 min), 50 Entscheidungszeilen je Bereich und Tag; eigene Instanz `this.vtLog = new SvLog()`.

## 2. Entscheidungslogik (rein, `stepVent(st, a, x)`)
Stufen `level` 0..3; Fenster oben `[0,50,100,100][level]`, unten `level===3 ? 100 : 0`.
```
x: {now, rIn, rOut, rain (undefined=kein Melder, null=unbekannt, bool), presence:{state,src}, pause, night, max24h}
1 Kühlung: coolMode on/off fest; auto: st.cool = latch(cool, max24h >= C, max24h <= C-1); Vorhersage fehlt -> Latch eingefroren
2 Regen: if rain !== undefined: st.rain = latch(rain, rain !== false, rain === false, now, 0, rainHoldMin)  // sofort an, aus erst nach Haltezeit
3 base = night && cool ? nightTargetC : hotC
  nur wenn rIn und rOut Zahlen (sonst eingefroren), Hysterese 0,5 K (EPS wie sunvent.js:176):
  delta = latch(rIn-rOut >= deltaK, rIn-rOut <= deltaK-1); outOk = latch(rOut >= minOutdoorC, rOut <= minOutdoorC-1)
  w1 = latch(rIn >= base, <= base-0.5); w2 = (base+1 / base+0.5); w3 = (base+2 / base+1.5); big = (bigHeatC / bigHeatC-0.5)
4 SICHERHEIT (Vorrang 1, sofort, ohne Wartezeit):
  key = rain===null ? 'rainUnknown' : (rain!==undefined && st.rain.on) ? 'rain'
      : presence.state==='away' ? 'away' : presence.state==='unknown' ? 'presenceUnknown'
      : rIn fehlt ? 'noRoom' : rOut fehlt ? 'noOutdoor' : null
  st.allowed = key===null; if key: level = 0, pend = null -> return
5 PAUSE (Vorrang 2): level eingefroren, pend = null, key 'pause' (allowed bleibt true)
6 targetOf (Vorrang 3 Nachtkühlung, 4 Hitze):
  !outOk -> 0 'outsideCold'; !delta -> 0 'outsideWarm'; !w1 -> 0 'roomOk'
  t = w2 ? 2 : 1; if t===2 && (big || (cool && w3)) t = 3   // unten nur bei großer Hitze ODER aktiver Kühlung
  key = night&&cool ? 'nightCool' : (t===3 && big) ? 'bigHeat' : 'heat'
7 Wartezeit je Richtung: t===level -> pend=null; sonst pend={up, since} (neuer Start nur bei Richtungswechsel);
  übernehmen wenn now-since >= (up ? openDwell : closeDwell); übernommen wird das AKTUELLE t
```
- Anwesenheit `presenceOf({mode, homeVar, det})`: Klima-Modus `away` -> away; Variable false -> away; Variable true -> home; Melder true -> home; sonst unknown (zählt wie away).
- Variable nur lesen wenn `type==='boolean'` und `raw!==''` (`rowToVariable` macht aus `''` false, `variables.js:7`).
- Melder `detectorOf(state, now, holdMs)`: anwesend oder `now - st.ts < hold`; nicht erreichbar -> null (ponytail-Kommentar zur Vereinfachung, `st.ts` springt auch bei Attributänderungen).
- Nacht = Sonnenhöhe < 0 (`sunvent.posAt`). Ersatz-Ort -> Tag, Fakt `location`.
- Sturm und Frost liest der Entscheider NIRGENDS (statischer Test).

## 3. Entitäten
Connector `climate`, Gerät `vent:<id>`, Kanal 0. Felder `top` (measurement %, 0/50/100), `bottom` (measurement %, 0/100), `allowed` (signal). Raum = Raum des Fühlers, sonst `Climate`. Katalog: `climate.sig.vent.top` „Lüftung {area}: Fenster oben"/„Ventilation {area}: upper window", `.bottom`, `.allowed` entsprechend. Attribute nur bei Wechsel von `level`/`allowed` einfrieren: `{why:{key,p}, presence, cooling, night}`; laufende Zahlen nur in der API.

## Phase L1: Kern, Entitäten, Tests
1. NEU `lib/climate/sunventVent.js` (rein; darf nicht enthalten: arbiter, command(, warning., .send(, storm, frost): `VENT_DEFAULTS`, `VENT_RANGES`, `MAX_VENTS=8`, `LEVELS`; `validateVents`, `presenceOf`, `detectorOf`, `newVentState()`, `targetOf(f)`, `stepVent(st,a,x)` -> `{level,target,allowed,key,p,base}`, `pendingVent(st,a,r)` -> `{to,atMs}|null`, `explainVent({r,x,st,a,pending})` -> `{key,level,target,allowed,p,facts}`, `journalVent(j,now,cur)` (Ereignisse decision, wait, waitEnd, safety, safetyBack, pause, pauseEnd, cooling), `evaluateVent(rt,a,w)` -> `{r,view,attrs,expl,entries}` (ein Schritt für Live, Probe, Simulation), `persistVent(st)`, `probeVent(a,input)`. Fakten-Codes: room{r,limit}, delta{o,r,k}, outMin{o,min}, cooling{on,max,limit,mode}, night/day, presence{state,src}, rainHold{atMs}, pending{to,atMs}, noForecast, location.
2. `lib/climate/sunventText.js`: `renderVent(e, lang, tz)`; Schlüssel `sunvent.vent.fact.*`, `sunvent.vent.why.*`, `sunvent.vent.level.0-3`; wirft nie (''), nur Zahlen/Bereichsnamen, nie IDs.
3. `lib/climate/sunventLog.js`: `point(id, now, stage, beam, extra)` -> `{t, stage, beam, ...extra}`; Lüftung übergibt `level, null, {r, o}`; einziger bisheriger Aufrufer `climate.js:810`, Verhalten gleich.
4. `lib/climate/climate.js`: Konstanten `VT_KEY`, `VT_STATE_KEY`, `VT_KINDS`, `ventPauseId`; Konstruktor `ventItems=[]`, `vtState`, `vtSaved`, `vtRt`, `vtLog`, `vtView`, `vtBooted`, `varWatch=new Set()`; in `tick()` nach `this.sunItems = …`: `try { this.ventItems = this.ventStep(items,val,now); } catch (err) { this.log(…,'err'); }` (bei Fehler bleiben letzte Items); `_publish()` veröffentlicht `[...itemList, ...zoneItems, ...sunItems, ...ventItems]`; neue Methoden zwischen `sunventSimulate` und `items()`: `vents()`, `saveVents(body)`, `ventStep(items,val,now)`, `ventMissing(cfg)`, `ventConfigLog(before,after)`; Ansicht in `sunventView()` als `vent:{settings,defaults,items,missing}`. `ventStep` liest Fühler via `read(roomEntityId)`, `val.outdoorTemperature`, Regen und Melder über den rohen Registry-Zustand, die Variablen (Guard `variables===null`), `s.mode`, `fc('temperature.max24h')`, Nacht via `sunvent.posAt(loc)`. Live-Pfad ruft nur `evaluateVent(` auf. Erst NACH `zonesStep`: `this.watch.add(roomEntityId, rainEntityId, presenceEntityId)`; `this.varWatch` neu aufbauen (`homeVarId`s). `start()`: `onVar` prüft `startsWith('climate-pause-') || this.varWatch.has(e.id)`. Logcodes via `svSay`: `vent.decision {area,from,to,why,text}`, `vent.safety {area,why,text}` (nur beim Wechsel allowed true->false), `vent.restored {areas}`, `vent.config {area,changes}`, `vent.capped {area}`.
5. Katalog de+en (`i18n-de.mjs`, `i18n-en.mjs`): `climate.sig.vent.*`, `sunvent.vent.why.*`, `sunvent.vent.fact.*`, `sunvent.vent.level.*`, `sunvent.vent.pauseName`, `log.code.vent.*`.
6. Tests: NEU `test/fixtures/vent-world.js`, NEU `test/sunvent-vent-test.js`, in `package.json` nach `sunvent-module-order-test.js` einhängen. Doku-Minimum: Kommentar `climate.js:8-12`, `docs/sunvent-spec.md` §17 (Entwurf, ersetzt §13).

## Phase L2: Routen, Seite, Regeln-Menü
1. `routes.js` (nur Admin-Port): `PUT /api/v1/climate/sunvent/vents` -> `sunventView()`, 400 `{error,path}`; `POST …/vents/test` -> `ventTest(b)` rein, Eingaben `{vent?, rIn, rOut, rain:true|false|null, presence:'home'|'away'|'unknown', pause, night, cooling}`; `POST …/vents/:id/rules` -> 404/400/409/200.
2. `sunventRules.js`: Entitäts-Check aus `parse` als `checkShutters(ids,path,deps)` herausziehen (Verhalten unverändert); neu `parseVent(body,{registry,groups})`, Body `{topEntityIds, bottomEntityIds?, positions:{topClosed,topHalf,topOpen,bottomClosed?,bottomOpen?}, options:{storm?, recheck?=true}}`, nur Rollladen-Entitäten/-Gruppen (Schloss/Schalter -> 400); neu `buildVent({vent,ids:{top,bottom,allowed,storm},firstTop,T,req})` erzeugt drei Regeln, alle `enabled:false`, `cooldownSeconds:0`, Kategorie „Sonne & Lüften", nirgends `!=`: `sunvent-vent-<id>-top` (`respectOverride:true`; Auslöser Wechsel `top`; Zweige [optional Sturm = true -> keine Aktion], `top=0/50/100` -> Positionen), `sunvent-vent-<id>-bottom` (`respectOverride:true`, nur wenn untere Fenster; `bottom=0/100`), `sunvent-vent-<id>-safety` (`respectOverride:false`, weil `arbiter.js:217` unter Sperre sonst überspringt; Auslöser Wechsel `allowed` (+ Sturm-Wechsel, + `{type:'time',mode:'interval',everyMin:10}` bei `recheck`); ein Zweig `[group(allowed=false ODER Sturm=true), erstes oberes Fenster nicht zu]` -> alle Fenster zu). Frost wird nicht angeboten.
3. `climate.js`: `ventTest(b)` und `createVentRules(id, body)`.
4. `pages.js` `sunventPage`: neue Server-Karte `<section class="card" id="sv-vent-head" data-help="sunvent.vent">` mit Einleitung, Knopf `#sv-vent-add`, `#sv-vent-missing`; danach `<div id="sv-vents">` mit leerem Zustand, vor `#sv-sim`. KEIN Wort Sturm/Frost im Server-HTML.
5. Browser-Logik: weil kein neuer `.mjs` ohne Testzeilen-Änderung (i18n-pages-test.js:70, Freigabe fehlt) -> Code in `lib/web/admin-static/sunvent.mjs` (oder, falls der Owner freigibt, NEU `sunvent-vent.mjs` + Anhängen an MIGRATED_MODULES). Nur `createElement`/`textContent`. Karte je Bereich: Chip zu / oben halb / oben offen / oben+unten / gesperrt / Pause, „wechselt um", `explainText`, Werte jetzt; Formular mit `pickField`: Fühler [temperature], Regen [rain], Melder [presence, motion], boolean-Variablen aus `GET /api/v1/variables`, weitere Zahlen im Fold; Test-Block, Regelliste, Regel-Dialog (Sturm-Option nur wenn `data.warners.storm`). `const ventCards = new Map()` VOR `const sim = initSim(` deklarieren (Falle aus `test/sunvent-module-order-test.js`).
6. `rules-model.mjs`: `sunventPicks` nimmt zusätzlich `vent:` mit `top`/`bottom` (measurement) und `allowed` (signal) auf (bestehenden `area:`-Ausdruck nicht anfassen); `itemFromSunvent`: Bedingungswert `['useSun','allowed'].includes(field) ? true : 0`.
7. Katalog `sunvent.vent.*` (UI, Dialog, Chips, missing), `climate.sunvent.vent.rule.*`.
8. NEU `test/sunvent-vent-routes-test.js`, in die Kette.

## Phase L3: Simulator, Log, Hilfe, Doku
1. `sunventSim.js`: neu `parseVent(b,ctx)` und `runVent(plan,ctx)`. Eingabe `{date, from?, to?, stepMin?, ventIds? | vent?, scenario, points:{ghi?,outdoor?,max24h?,rain?:[[HH:MM,0|1|null]],home?:[[HH:MM,0|1|null]]}, room?:{mode,startC,gainK,tauH,ventK,points?}, rules?, shutterStartPct?}`. Außentemperatur je Vorlage `OUTDOOR` (Kosinus, Minimum 05:00, Maximum 15:00): summerHot 18/31, cloudyGaps 15/24, springMild 8/21, winterClear -4/3, autumnLowSun 7/17, outageNoon 18/31; `max24h` = Höchstwert. Raummodell: `R += dh*(gainK*ghi/100 - (R-O)/tauH - ventK*[0,.5,1,1.6][level]*(R-O))`, Standard gainK 0,5, tauH 4, ventK 1. Antwort `{date,tz,stepMin,warnings,vents:[{id,name,series:{t,top,bottom,allowed,room,outdoor},changes,entries,summary:{moves,minutesPerLevel,firstOpenAt,lastCloseAt},rules?}]}`. `ruleLines` verallgemeinern auf `series:[[entityId,values[]],…]` (Sonne übergibt `[[stage,stageAt],[useSun,sunAt]]`). Grenzen wie Sonne: 600 Schritte, 3000 Arbeitseinheiten, 3 s, Belegt-Flag `svSimBusy` mit der Sonne geteilt. In `sunventSim.js` weiterhin kein `stepArea(`/`stepVent(`, `setSetting`, `registry.sync`, `arbiter`, `\blog\(`.
2. Routen `POST …/vents/simulate` (`climate.ventSimulate`) und `GET …/vents/log?vent=&kind=&since=&limit=` (`climate.ventLog`; privaten Helfer mit `sunventLog` teilen, Verhalten unverändert).
3. `sunvent-sim.mjs`: Lüftungsbereiche als eigene Gruppe, Felder für Regen und Abwesenheit (von/bis -> Stützstellen), eigenes Ergebnis (Treppenlinie oben/unten, Raum- und Außentemperatur, `createElementNS`); Fold „Entscheidungen" mit Filtern Alle/Wechsel/Sicherheit/Warten/Einstellungen.
4. Hilfe `help-index.mjs`: `sunvent.vent`, `sunvent.ventRules` (Seite `/sunvent`, `related`; kurz 1-2 Sätze, lang 3-6 Zeilen); `page.climate.sunvent.long` max. 6 Zeilen.
5. Doku: `sunvent-spec.md` §13 durch §17 ersetzen; `automation.md`, `flows.md` (neue Routen, Admin-Port), `permissions.md`, `architecture.md` (schließt im Zweifel, Speicherbedarf), `variables.md` (zwei Zeilen + Pausevariable), `cron.md` (kein neuer Timer, `varWatch`), `tests.md`, README `/sunvent`-Zeile, `OWNER-NOTES.md`.
6. NEU `test/sunvent-vent-sim-test.js`, in die Kette.

## Stolperfallen
1. Voll-Sync: Lüftungs-Items im selben `_publish` (`climate.js:393`, `registry.js:71-80`).
2. Jede Attributänderung löst `state.changed` aus (`registry.js:100-105`): Attribute nur bei Entscheidungswechsel.
3. `zonesStep` leert `this.watch` (`climate.js:567`): Lüftungs-IDs erst in `ventStep` hinzufügen; Variablen in `varWatch`.
4. `onVar` (`climate.js:1059`) reagiert heute nur auf `climate-pause-`; Heimvariable ergänzen.
5. Statische Verbote: im Bereich `  sunventStep(` … `  items() {` (`climate-sunvent-test.js:473-474`, `sunvent-explain-test.js:191-192`) kein `/arbiter/i`, `warning.`, `command(`, `stepArea(`, `decide(`; kein Name der auf `…decide(`/`…stepArea(` endet. Das Wort „Arbiter" auch in Kommentaren nicht in `sunvent.js`, `sunventText.js`, `sunventSim.js`, `sunventRules.js`, `sunvent.mjs`, `pages.js` (`sunvent-routes-test.js:350-353`).
6. Katalog: Lüftungsfakten NICHT unter `sunvent.fact.*` (`sunvent-explain-test.js:199-208`). Alle `sunvent.*`-Schlüssel: de ≠ en, gleiche Platzhalter, nicht die Wörter Entity/Release/Override (`sunvent-routes-test.js:119-127`), keine reinen Einheiten wie „%".
7. `/sunvent`-HTML nie Sturm/Frost/storm/frost; jede Server-Karte braucht bekannte `data-help`-ID (`sunvent-routes-test.js:84-85`).
8. Regeln `cooldownSeconds:0`; Sicherheitsregel `respectOverride:false`.
9. HCU-Ausfall: `markUnavailable` lässt die Lüftung schließen, während Befehle fehlschlagen; die 10-min-Prüfung der Sicherheitsregel deckt das ab; in der Doku nennen.
10. Variablen sind nie null: „unbekannt" nur über `raw===''`.

## Tests (Kurzfassung)
L1 `sunvent-vent-test.js`: Validierung mit Ablehnungsfällen (unbekannter Schlüssel, falsche Capabilities, Regen/Melder falsch, Variable unbekannt/nicht boolean, Wertebereiche, `bigHeatC < hotC+1`, `nightTargetC > hotC`, `coolMode`, >8 Bereiche, Dubletten, geheim aussehende Schlüssel); `presenceOf`-Wahrheitstabelle inkl. nie gesetzter Variable; jede Zeile von `targetOf`; Sicherheit (Regen sofort zu aus Stufe 3, Regen unbekannt, kein Melder ignoriert, Regen-Haltezeit + Öffnungswartezeit, away/unknown/noRoom/noOutdoor, Pause hält Stufe, Sicherheit schließt trotzdem); Wartezeit (9:59 nein, 10:00 ja, Ausreißer setzt zurück); Hysterese-Kanten; Kühlung auto/on/off, Vorhersage fehlt -> eingefroren; Nacht über echten Sonnenstand (21.6.), Ersatz-Ort -> Tag; Entitäten (Capabilities, Connector, Raum, nicht steuerbar); Attribute stabil; Sonne und Lüftung im selben Publish; `watch`/`varWatch` nach Tick mit Zonen; `start()` + `onVar(homeVar)`; Neustart mit gleicher DB (kein `decision`, genau eine `vent.restored`, vor `ready()` keine Entscheidung; Speichern setzt nichts zurück; Löschen verwirft Zustand/Ring/Kurve; Pausevariable einmal angelegt/umbenannt/nicht gelöscht); statisch (kein arbiter/command(/warning./.send(/storm/frost in `sunventVent.js`; `climate.js` ruft `evaluateVent(` nicht `stepVent(`); ohne Konfiguration keine Entität/Zeile/Variable/Log; Logzeilen (Parameter, `capped` nach 50, kein ID-Muster); Erklärungstexte de/en mit Zahlen, kein `{x}`-Rest, `renderVent` wirft nie; Tagesszenario Nachtkühlung mit Regen 02:00 und Abwesenheit 09:00.
L2 `sunvent-vent-routes-test.js`: PUT 200/400 mit `path`, 400 schreibt nichts, 401 mit Passwort; Probe rein; Seite de/en (Hilfe-ID, kein Sturm, kein Inline-Script); `vent.missing` nie Sturm/Frost; Regeln (404; 400 Schloss/Schalter/Schaltergruppe/Positionen/Optionen; 409; aus, Cooldown 0, `respectOverride` true/true/false, Auslöser der Sicherheitsregel, kein `!=`, Hinweis `stormMissing`); Regelsimulation (allowed=false + Fenster offen -> zu; schon zu -> nichts; Sturm -> keine Aktion); Schnellauswahl inkl. Ablehnungsfälle, `itemFromSunvent(allowed)` -> `true`; KI-Entwurf mit `climate-pause-vent-x` wird abgelehnt (`policy.checkRule`); Browser-Code ohne innerHTML/fetch(Befehle)/enabled; Katalog vollständig.
L3 `sunvent-vent-sim-test.js`: Validierung mit `path`; 429 geteilt mit Sonne; 503; 401; zustandslos (DB-Dump, Registry, Ring, 0 Publishes, 0 Logs); deterministisch; Makroverhalten (summerHot Nachtkühlung; Regen 14-15 Uhr; abwesend tagsüber; winterClear öffnet nie); Live = Simulation; `rules:true`; statische Verbote.

## Bestehende Tests
Keine bestehende Testzeile ändern. Ausnahme nur mit ausdrücklicher Owner-Freigabe: `'sunvent-vent.mjs'` an `test/i18n-pages-test.js:70`.

## Entscheidungen (Standard = Vorschlag, Owner hat "baue" gesagt)
Pause hält Stufe, Sicherheit schließt trotzdem; Sicherheitsregel `respectOverride:false`; Prüfung alle 10 min an; Sturm schließt über die Sicherheitsregel (Frost nicht angeboten); Regenmelder optional; Regenmelder nicht erreichbar -> sofort zu; „Jemand zuhause" per Chat/App schreibbar: nur dokumentieren; Aktoren nur Rollladen-Entitäten; Schwellen wie §1, max. 8 Bereiche; Nacht = Sonnenhöhe < 0.

Nachtrag 2026-12-02: Die Lüftungskarten sind auf die eigene Seite `/ventilation` umgezogen (gleiche IDs, gleiche API).

Nachtrag 2026-12-03: Stufentabellen. Die Stufe 0..3 folgt weiter der Raumtemperatur; je Bereich legen Tabellen die Fensterstellung je Stufe fest (Haupttabelle `top1..3`/`bottom1..3`, milde Tabelle `mildTop1..3`/`mildBottom1..3`, Wahl über `mildWhen` off/season/forecast) und `bottomMinOutdoorC` deckelt gegen Zugluft. Standard = bisheriges Verhalten. Siehe `docs/automation.md`, `docs/sunvent-spec.md` §17, Test `sunvent-vent-stages`.
