# Änderungen

Was sich je Version geändert hat. Neu geschrieben am 2026-12-07 aus dem, was festgehalten ist (git-Verlauf und Notizen); ältere Zwischenstände sind nicht einzeln dokumentiert. Nichts davon ist an einer echten HCU geprüft, soweit nicht anders gesagt.

## [Unveröffentlicht]

### Geändert
- Die Hilfsbibliothek homematic-tools ist jetzt Teil des Plugins (`lib/tools/`, nur die genutzten Teile, mit ihren Tests). Zum Bauen braucht es keinen GitHub-Zugang mehr, und git ist nicht mehr im Image. Auf der Seite „Über“ entfallen deshalb die Zeilen homematic-tools und git. Sonst ändert sich nichts.

## [0.2.74] - 2026-12-22

### Neu
- Zeitpläne: Neuer Abschnitt „An Schulferien und Feiertagen“. Ein Zeitplan löst dort nicht aus oder stattdessen zu einer anderen Uhrzeit (nur an Tagen, an denen er sonst laufen würde; Intervalle werden nur übersprungen). Eine Pause aus der App geht vor, eine Verschiebung aus der App verschiebt die Ferien-Uhrzeit mit. Heizzonen mit Zeitplan folgen dem ebenfalls (Probelauf bleibt Standard). Ohne Ferien-Daten gilt jeder Tag als normaler Schultag; die Ferien werden weiterhin von Hand im Kalender aktualisiert.
- Regeln: Die Feiertags-Bedingung kennt jetzt auch „heute/morgen sind (keine) Schulferien“ (importierte Ferien oder Einträge der Kategorie Schulferien). Fehlen die Daten für heute, warnt der Editor.
- Homematic IP HmIP-STE2 (Temperaturdifferenz-Sensor): beide Fühler (T1, T2, °C) und die Differenz (ΔT, K) als nur lesbare Werte, aufzeichenbar und in Regeln nutzbar. Ein fehlender Fühlerwert ist „nicht verfügbar“. Nicht an einer echten HCU geprüft.

### Behoben
- Regeln: In der Auswahl „Kalendereintrag“ steht jetzt der Zeitraum hinter dem Namen, damit gleichnamige Ferien verschiedener Jahre unterscheidbar sind.

## [0.2.73] - 2026-12-17

### Neu
- Außenbeleuchtung: Jeder Bereich zeigt eine Diagnosezeile (Helligkeit, Sonnenstand, dunkel oder hell seit, meldende Bewegungsmelder) und einen Hinweis, wenn nicht alle Lampen folgen. Wird eine Lampe, die an sein soll, von außen ausgeschaltet, steht das unter Entscheidungen und im Protokoll. Der Sonnenstand-Grenzwert hat eine Erklärung.

### Behoben
- Außenbeleuchtung: Der Helligkeitssensor lässt sich entfernen (auf Sonnenstand wechseln und speichern). Unter Entscheidungen veraltet „Licht bis …“ nicht mehr, und Zeilen aus dem Probelauf sind gekennzeichnet.
- Die Entsperr-Prüfungen zu Hause folgen jetzt auch Variablen (Gäste, Face ID, Webhooks, Chat bei Face-ID-Türen, „für alle“ bei Face-ID-Türen).
- Eine Szene, die die Wallbox schaltet, ist nicht für alle, nicht für Gäste und nicht für den Chat.
- Fritzbox-Anwesenheit: Nach Änderung von Adresse oder Port muss das Kennwort neu eingegeben werden.
- Wird ein Administrator zurückgestuft, enden die reinen Admin-Benachrichtigungen; eine übrig gebliebene lässt sich abschalten.

## [0.2.72] - 2026-12-16

### Neu
- Geräte lassen sich der HCU als virtuelle Geräte melden (sie erscheinen in der Homematic IP App): je Anschluss (Shelly, Hue, Sigenergy, Fritzbox-Anwesenheit) ein Hauptschalter und je Gerät eine Auswahl, beides standardmäßig aus. Shelly-Schalter und Hue-Lampen (nur an/aus) lassen sich aus der App schalten, immer über den Arbiter; alles andere zeigt nur an. Sigenergy meldet nur Messwerte (kein Schalten, keine Wallbox). Beim 3EM wählen Sie je Gerät Summe oder Phasen. Solange ein Hauptschalter an ist, übernimmt 1 Controller keine Plugin-Geräte aus der HCU. Eine Wiederherstellung schaltet alle Hauptschalter aus. Ein angelegtes Gerät löschen Sie selbst in der App. Nicht an einer echten HCU geprüft.

### Geändert
- Außenbeleuchtung: Ist eine Lampe, die an sein soll, seit mindestens 20 Sekunden von außen ausgeschaltet, wird sie wieder auf das Grundlicht gesetzt, höchstens alle 10 Minuten (die 20 Sekunden zählen ab dem Ausschalten, nicht ab dem letzten eigenen Befehl). Dauerhaft aus: den Bereich im Probelauf lassen. Status in der Lampenliste: „von außen ausgeschaltet, wird um … wieder angeschaltet“. Helligkeits- oder Farbabweichungen und Szenen-Lampen bleiben unberührt.

## [0.2.71] - 2026-12-15

### Neu
- Shelly 3EM (Gen1, Gen2 und Gen3) zeigt zusätzlich die drei Phasen L1 bis L3 (Leistung, Bezug, Einspeisung), nur lesend. Die Summen bleiben unverändert. Eine nicht gemeldete oder ungültige Phase ist „nicht verfügbar“. Nicht an einem echten Gerät geprüft.

## [0.2.70] - 2026-12-15

### Neu
- Anwesenheit, Stufe 2: Gruppen („Kinder zuhause“: zuhause, sobald ein Mitglied da ist, weg erst, wenn alle weg sind), eine eigene Wartezeit je Person (5 bis 240 Minuten) und eine Meldung, wenn die Fritzbox länger nicht antwortet (Standard 15 Minuten, 0 = aus; Eintrag unter Warnungen und ein Push je Ausfall für Abonnenten). Für Gruppen gelten dieselben Sperren wie für Personen: sie schließen nie auf, erscheinen nicht in der App und werden nicht aufgezeichnet. Noch nicht an einer echten Fritzbox ausprobiert.
- Anwesenheit: Geräte lassen sich auch über ihren Namen in der Fritzbox zuordnen (bis zu 5 Namen je Person, Groß- und Kleinschreibung egal, nur genau der volle Name). Das hilft, wenn das Handy seine WLAN-Adresse wechselt. Ein Name gehört nur einer Person; tragen mehrere Geräte denselben Namen, zählt jedes davon.
- Antwortet die Fritzbox nicht, steht jetzt auf der Übersicht unter „braucht Aufmerksamkeit“ eine Zeile (solange Anwesenheit eingeschaltet ist, unabhängig von der Meldezeit).

### Behoben
- Anwesenheit: Beim Speichern der Einstellungen werden Personen nicht mehr für die Wartezeit auf „unbekannt“ gesetzt, und eine laufende Ausfall-Meldung bleibt bestehen (Fehler seit 0.2.68).

## [0.2.69] - 2026-12-15

### Geändert
- Seite „Personen“: Jede Person ist jetzt eine Karte mit Name, Rolle und Status (PIN, Anmeldungen, Kacheln, Zugang von außen). Die PIN-Änderung steht in der Kopfzeile, „Zugang von außen“ und „Geräte für Anwesenheit“ darunter. Abmelden, Face ID entfernen und Löschen sind unter „Weitere Aktionen“ eingeklappt. Funktionen unverändert.

## [0.2.68] - 2026-12-14

### Neu
- Anwesenheit über die Fritzbox (neue Seite „Anwesenheit“ unter Personen und App, anfangs ausgeschaltet): Jeder Person lassen sich auf der Seite „Personen“ bis zu 5 Geräte (MAC-Adressen) zuordnen. Daraus entstehen die Werte „<Name> zuhause“ und „Jemand zuhause“ für Regeln, Heizung und Lüftung. Als weg gilt man erst nach 20 Minuten (einstellbar). Ist die Fritzbox nicht erreichbar, ist der Zustand unbekannt, nie „alle weg“. Anwesenheit schließt nie eine Tür auf, auch nicht über Variablen oder andere Regeln, erscheint nicht in der Handy-App und wird nicht aufgezeichnet. Noch nicht an einer echten Fritzbox ausprobiert.

### Geändert
- Börsenpreis-Abruf: Der Controller meldet sich beim Preisdienst jetzt als `1-Controller`.
- Protokoll: Befehlszeilen stehen jetzt in Klartext da, mit Gerätename, was passiert ist und von wem (Regelname, Person, Verwaltung, Gerät). Schaltungen durch Regeln und Szenen heißen nicht mehr „In der Verwaltung geschaltet“. Bedingungen ohne Bezeichnung zeigen in neuen Regel-Einträgen den Gerätenamen statt der internen Kennung.

## [0.2.67] - 2026-12-14

### Behoben
- Module: Stürzt ein Modul ab oder wird es neu gestartet, werden seine noch laufenden Anfragen an Geräte sofort abgebrochen. Vorher belegten sie bis zu 15 Sekunden lang die vier Anfrageplätze des Moduls, sodass die ersten Abfragen nach dem Neustart abgelehnt und Shelly-Geräte kurz als nicht erreichbar gemeldet wurden. Weiterhin höchstens vier Anfragen je Modul; nichts wird doppelt gesendet. Nicht an echten Geräten geprüft.

### Geändert
- Die Paketdatei heißt jetzt `1-Controller_<Version>.tar.gz`. Die Kennung des Plugins bleibt gleich.

## [0.2.66] - 2026-12-14

### Behoben
- Regeln: Wird eine Regel während einer Wartezeit ausgeschaltet, geändert oder gelöscht, laufen ihre restlichen Schritte nicht mehr weiter (vorher bis zu 24 Stunden später, auch ein Entsperren). Szenen-Tasten, die eine ausgeschaltete Regel starten, laufen weiter. „Umschalten“ nach einer Wartezeit richtet sich nach dem aktuellen Zustand.
- Heizung: Ist in einer Zone ein Thermostat nicht erreichbar, bekommen die anderen den Sollwert nur noch einmal statt bei jedem Durchlauf; der fehlende bekommt ihn, sobald er wieder erreichbar ist. Eine Änderung am Thermostat wird dabei nicht mehr überschrieben.
- Shelly: Zwei schnell hintereinander gesendete Befehle an ein Gerät laufen in der richtigen Reihenfolge (im Modulbetrieb waren sie vertauscht), und die Nachkontrolle des ersten Befehls schaltet den zweiten nicht mehr zurück (beide Betriebsarten). Nicht an echten Geräten geprüft.

## [0.2.65] - 2026-12-14

### Behoben
- Shelly-Schaltausgänge mit „Auto-Off“ oder „Auto-On“ (Impuls für Tor oder Garage) werden nicht mehr ein zweites Mal geschaltet und nicht mehr als fehlgeschlagen gemeldet. Gen1 nutzt das ohnehin gelesene `/settings`; Gen2+ liest die Schalterkonfiguration nur, wenn die Rückmeldung abweicht; ist sie unklar, wird nicht wiederholt. Gilt in beiden Betriebsarten. Nicht an echten Geräten geprüft.
- Von außen (Port 9821 oder Tunnel) kann der Assistent keinen Wert mehr setzen, den eine türöffnende Regel liest. Regeln, die so einen Wert schreiben, kann er von außen nicht ausführen, einschalten, überspringen oder wieder aufheben. Zeitpläne der App, die von solchen Regeln benutzt werden, werden außen nicht gezeigt und lassen sich dort nicht ändern. Im Heimnetz ändert sich nichts.

## [0.2.64] - 2026-12-14

### Neu
- Shelly-Rollläden: eine laufende Fahrt lässt sich anhalten (Taste „Stopp“ auf der Rollladen-Kachel in der App und unter `/devices`). Nur für Shelly, nicht für Rollläden der Zentrale, und nur per Hand (nicht in Regeln, Klima oder KI). Wie jeder Handbefehl übernimmt Stopp die manuelle Pause. Nicht an echten Geräten geprüft.
- `/shelly`: Tabelle „Unterstützte Shelly-Geräte“ mit dem Teststand je Gerätegruppe (auch in der Anleitung).
- Shelly-Temperaturfühler am Sensor Add-on und Eingänge (Gen2+ Schalter und neue Art „Nur Eingänge“, z. B. Plus i4): „Rückmeldung und Taster einrichten“ findet sie. Wandschalter erscheinen als Ja/Nein, Wandtaster lösen Tastendruck-Regeln aus (kurz, lang). Taster gibt es nur mit Gerätepasswort; ein Tastendruck eines Shelly entriegelt nie eine Tür, auch nicht über Variablen. Nicht an echten Geräten geprüft. Anleitung: ausführlicher Abschnitt „Was wird unterstützt“.
- Läuft Shelly als Modul, gibt es jetzt auch dort Rückmeldung, Taster, Eingänge, Temperaturfühler und die Art „Nur Eingänge“. Die Sandbox darf am Shelly nur genau die vom Controller berechneten eigenen Webhooks anlegen, ändern und löschen, und nur während des Klicks; fremde Webhooks sieht sie nicht. Löscht man im Modulbetrieb ein Gerät, bleiben seine Webhooks am Shelly. Nicht an echten Geräten und nicht an einer echten HCU geprüft.

## [0.2.63] - 2026-12-13

### Behoben
- Lichtbereiche (`/lighting`): Lehnt der Server die Lampenauswahl ab, stand immer „Bitte mindestens eine Lampe wählen.“, auch wenn Lampen gewählt waren. Jetzt steht dort der wirkliche Grund, zum Beispiel dass eine Lampe schon zu einem anderen Bereich gehört (mit Name der Lampe und des Bereichs).

### Geändert
- Statt „Live“ heißt es jetzt überall „Aktiv“ und „Aktivieren“ (Lichtbereiche, Heizung, Energie-Manager, Schnellautomatisierung, Hausansicht). Auf der Lichtseite, der Heizungsseite und beim Energie-Manager steht kurz erklärt, was Probelauf (Heizung: Testmodus) und Aktiv bedeuten. Am Verhalten ändert sich nichts.

## [0.2.62] - 2026-12-13

### Neu
- Shelly-Rückmeldung (`/shelly`, nur Schalter Gen2+, je Gerät, standardmäßig aus): der Controller richtet am Shelly Webhooks ein, ein Schalten am Gerät erscheint sofort. Die Meldung läuft per HTTP im Heimnetz und löst nur ein Auslesen aus; die Adresse der HCU muss fest bleiben. Nicht im Modulbetrieb.
- Raumnamen zusammenführen (`/devices`): Heißt derselbe Raum je nach Quelle anders (zum Beispiel „Flur“ aus Hue und „0 Flur“ von der HCU), lässt er sich einem Raum zuordnen, mit Vorschlägen für nummerierte Namen. Das ändert nur die Namen im Plugin, nichts an den Geräten, und lässt sich jederzeit zurücknehmen.

### Behoben
- Shelly-Schalter: Zeigt der Ausgang nach einem Ein- oder Ausschalten noch den alten Zustand, wird der Befehl einmal wiederholt; bleibt er auch dann unverändert, gilt der Befehl als fehlgeschlagen statt als gesendet. Rollläden werden nie wiederholt. Ein Tastendruck am Gerät im selben Sekundenbruchteil kann dabei überschrieben werden.
- Geräte hinzufügen (`/shelly`): Ist die falsche Art eingestellt, nennt der Verbindungstest jetzt die richtige (statt auf das Passwort zu verweisen) und sagt, dass noch nichts gespeichert ist; ein Test aus der Tabelle ändert das Formular nicht mehr. Die Spalte „Verbindung“ blieb nach Hinzufügen oder Speichern bei „Noch nicht geprüft“ stehen; sie sieht jetzt kurz nach dem Laden noch einmal nach und zeigt das Ergebnis des Test-Knopfs. Ein 404 beim Abfragen zählt als falscher Typ. Der Gen1-Eintrag ist als alte erste Generation benannt.

### Geändert
- Shelly-Geräte werden standardmäßig alle 10 s abgefragt (bisher 30 s).

## [0.2.61] - 2026-12-10

### Neu
- Kurzbefehle und Tokens von außen (Schalter „Kurzbefehle und Tokens von außen erlauben“ auf `/external`, standardmäßig aus, nur mit Admin-Passwort): unterwegs legen Personen in der App Tokens „Nur Kurzbefehle“ an (Face ID oder PIN zur Bestätigung) und Siri/Kurzbefehle starten damit Szenen-Knöpfe und Webhooks über Port 9821 und Tunnel; Türen öffnen so nie, 10 Aufrufe/min je Token und 30/min gesamt; Tokens von zu Hause gelten außen nie; eine Wiederherstellung schaltet den Schalter aus
- App: im Konto wählbar, ob die App auf Home oder „Meine Ansicht“ öffnet (pro Person auf dem Hub gespeichert, nicht für Gäste; ein Link mit Ziel hat Vorrang)
- Kachelgröße pro Kachel (halb oder ganze Breite, sonst wie bisher automatisch) und die Leerraum-Kachel ("Leerraum einfügen"): ein leeres Feld im Raster, das in der App nichts anzeigt, nie bedienbar ist und am Seitenende entfällt

### Sicherheit
- Neue Ausnahme (Freigabe 2026-12-10): mit dem Schalter `external.shortcuts` sind Tokens, Kurzbefehle und Webhooks von außen möglich; ein gestohlener Token startet bis zum Widerruf jede veröffentlichte, nicht entsperrende Szene und jeden Webhook. Fehlgeschlagene Token-Aufrufe sperren die Adresse (`bad_token`), Anlegen ist als `token_created` protokolliert. Webhooks, die eine Tür entsperren, werden von außen immer übersprungen, auch mit `webhooks.allowUnlock`.

### Geändert
- Vorschau der App-Seiten im Admin zeigt Rollladen-Kacheln nicht mehr erzwungen in ganzer Breite, sondern so breit wie die App

## [0.2.60] - 2026-12-09

### Neu
- Suche im Kopf der Admin-Oberfläche ("/" fokussiert sie): findet Seiten und Einstellungen, auch ohne Umlaute, mit Stichworten für Ladestand, Tarif, Einspeisung, Wallbox, Auto, Abrechnung und Import.

### Geändert
- Kostenübersicht: "PV-Anlage bringt gesamt" ist jetzt die Ertragskarte der Anlage gegenüber Netzbezug: Einspeisung und Eigenverbrauch mit den jeweiligen kWh, neu "Nutzung der Batterie" (günstig laden, teuer nutzen, kann negativ sein) und, mit Literpreis und Autodaten, "Auto gegen Benzin" (alle geladenen kWh zum Bezugspreis, Sonnenstrom im Auto steckt schon im Eigenverbrauch). "Verbrauch in günstigen Zeiten" bleibt nur in der Ersparnis. Gesamt ist die Summe dieser Zeilen.

## [0.2.59] - 2026-12-09

### Geändert
- Kostenübersicht: das Jahr ist immer das Kalenderjahr (1.1.-31.12.), der Monat beginnt weiter am Abrechnungstag. "Jahr beginnt im Monat" entfällt auf `/tariffs` (gespeicherte Werte bleiben zulässig, ohne Wirkung); der Abschlag rechnet 12 x Abschlag für das Kalenderjahr.
- Auto gegen Benzin: "Herkunft des Ladestroms" nennt Sonne direkt, Speicher und Netz (Rest), mit Hinweis, dass der Speicher mit Sonne oder Netz geladen sein kann.
- Überschussrechnung: Preisstufen stehen in der Reihenfolge, in der sie im gezeigten Zeitraum zuerst gelten (bei gleichem Beginn die günstigste zuerst), "ohne Tarif" zuletzt.
- Kostenübersicht: "PV-Anlage bringt gesamt" ist jetzt eine Karte rechts neben "Auto gegen Benzin" (Einspeisung, Eigenverbrauch, Gesamt) statt der fünften Kachel; die Kachel "Einspeisung" zeigt nur noch kWh, der Betrag steht in Tabelle und PV-Karte.

## [0.2.58] - 2026-12-09

### Neu
- Sigenergy: die AC-Wallbox kann gestartet und gestoppt werden (Freigabe des Owners 2026-12-09, nur Register 42000, Modbus-Funktion 0x06). Einschalten mit dem Haken "Wallbox starten und stoppen erlauben" auf `/sigenergy` (standardmäßig aus); neue Entität "Sigenergy wallbox charging" (lädt = Ladeleistung über 50 W), bedienbar per Kachel, auf `/devices` oder in einer Regel. Mindestens 10 s zwischen zwei Schreibzugriffen und 5 min zwischen zwei Starts; ein Start kommt nie aus dem Neustart-Durchlauf, KI und Chat können sie nicht bedienen. Kein Ladestrom, keine EMS-Modi. Nur gegen einen Fake-Modbus-Server getestet, nicht an einem echten Gerät geprüft (siehe `docs/OWNER-NOTES.md`).

## [0.2.57] - 2026-12-09

### Neu
- "Dashboards > Kosten": Kachel "PV-Anlage bringt gesamt" (Einspeisung plus Eigenverbrauch, ohne günstige Zeiten). "Ohne Tarif" nennt jetzt die betroffenen Tage, und fehlt der Einspeisepreis für Tage, steht eine eigene Zeile da.
- "Tarife & Verbraucher": Karten und Zeiträume sind einklappbar (merkt sich den Zustand, Sprunglinks wie `#c-car` öffnen die Karte), ungespeicherte Änderungen sind markiert, Lücken zwischen Zeiträumen werden angezeigt, Überschneidungen erklärt.
- Auswertung: unter der Tabelle steht, ab/bis wann Netzbezug oder Einspeisung ohne Tarif ist.

### Behoben
- Ein neu hinzugefügter Tarifzeitraum lässt den bisherigen nicht mehr stillschweigend enden, wenn man ihn zurückdatiert: das Ende des alten Zeitraums folgt dem Start des neuen (Rückdatieren öffnet den alten wieder), Löschen stellt es zurück.

## [0.2.56] - 2026-12-08

### Neu
- "Dashboards > Kosten": Karte "Auto gegen Benzin" (wenn eine Wallbox ausgewählt ist) mit zu Hause geladener Energie, Ladekosten, Anteil aus Sonne und Speicher, geschätzter Strecke und, mit Preis je Liter, den Tankkosten und der Ersparnis. Verbrauch und Preis stehen unter "Tarife & Verbraucher". Unterwegs geladener Strom zählt nicht.
- "Tarife & Verbraucher > Alte Daten importieren": neues Ziel "Auto (Wallbox)" für das Laden zu Hause (zum Beispiel Tageswerte aus dem Export des Wechselrichters). "Auto gegen Benzin" zeigt importierte Ladedaten auch ohne ausgewählte Wallbox. Importiertes Laden wird nicht zum Haus gezählt; es steckt dort schon drin.

### Geändert
- Tagesverlauf: Die Batterie zeigt den Ladestand in % (0 bis 100) statt der Leistung in kW. Ohne aufgezeichneten Ladestand bleibt die kW-Linie.
- "Tarife & Verbraucher": statt eines Speichern-Knopfs je Karte gibt es einen für die ganze Seite. Er speichert nur die geänderten Abschnitte und nennt, was noch offen ist.
- Import von Tageswerten mit "Nur Lücken füllen": ein Tag mit aufgezeichneten Werten wird nur noch bis zur importierten Tagessumme ergänzt (vorher konnte die Tagessumme zu hoch werden, besonders beim Auto). Rückgängig eines Imports in eine Reihe ohne Quelle entfernt auch deren Tageswerte.

## [0.2.55] - 2026-12-08

### Neu
- Neue Seite "Dashboards > Kosten": Abrechnungsmonat oder Abrechnungsjahr mit Vor und Zurück, Stromkosten netto, Netzbezug, Einspeisung und Ersparnis, Überschussrechnung je Preisstufe mit Grundpreis, Hochrechnung, Abschläge mit erwartetem Guthaben oder Nachzahlung, aufgeteilte Ersparnis und drei Diagramme. Im Heimnetz auch unter /dashboard für Personen, die Kosten sehen dürfen, nie für Gäste.
- "Tarife & Verbraucher": Abrechnungszeitraum (Starttag, Startmonat, monatlicher Abschlag) und Namen für die Preisstufen (zum Beispiel Niedrig, Standard, Hoch). Umbenennen rechnet nichts neu.

### Geändert
- Energie-Dashboard: das Balkendiagramm "Energie je Tag" bei 7 Tagen und Monat entfällt; Tagesverlauf und "Energie je Monat" bleiben.
- Verbraucher, Batterie als Topf, Tarife, Vergleichstarif, Import alter Daten und Börsenpreis stehen jetzt auf der neuen Seite "Mein Haus > Tarife & Verbraucher"; "Kosten & Ertrag" zeigt nur noch die Auswertung.

## [0.2.54] - 2026-12-08

### Neu
- Energie-Dashboard: Karte "Preise und Ertrag". Sie öffnet sich über die Kacheln "Durch Sonne gespart" und "Durch günstige Zeiten gespart" oder über "Preise ansehen" bei den Stromkosten. Heute: Bezugs- und Einspeisepreis mit Tagesmittel, darunter Netzstrom und Einspeisung je Stunde, bei abgerufenen Börsenpreisen auch der Preis von morgen. 7 Tage, Monat und Jahr: bezahlte und verdiente Euro und der durchschnittlich bezahlte Preis. Ein Tipp auf ein Diagramm zeigt die Werte. Nur für Personen, die Kosten sehen dürfen.
- "Preise und Ertrag" für einen bestimmten Tag (bis 400 Tage zurück): in der Karte mit "Vortag", "Folgetag" und "Heute", in der 7-Tage- und Monatsansicht per Tipp auf einen Tag und "Diesen Tag ansehen". Nur diese Karte zeigt den gewählten Tag, der Rest des Dashboards bleibt bei heute.
- Seite "Kosten & Ertrag": bezahlte und verdiente Euro je Tag (bei langen Zeiträumen je Monat) und der durchschnittlich bezahlte Preis über der Auswertung, mit Sprung vom Tag ins Dashboard.

## [0.2.53] - 2026-12-08

### Geändert
- Energie-Dashboard: "Durch günstiges Laden gespart" heißt jetzt "Durch günstige Zeiten gespart" und zählt zusätzlich direkt aus dem Netz verbrauchten Strom: verglichen mit dem Durchschnittspreis desselben Tages zählt Verbrauch in günstigen Zeiten als Ersparnis, in teuren als Verlust (kann negativ sein; bei festem Preis 0). Die Kachel erscheint jetzt auch ohne Speicher oder Entladung. Alle gespeicherten Tage werden einmal neu berechnet.

## [0.2.52] - 2026-12-07

### Behoben
- Hue-Szene "pro Lampe" (Regelaktion): Effekte (z. B. Funkeln) und Farbverläufe der Szene werden jetzt mitgesendet, wenn die Lampe sie kann. Ein laufender Effekt endet beim nächsten normalen Befehl an die Lampe (Farbe, Helligkeit, Einschalten). Nicht an einer echten Bridge geprüft.
- Kacheln: der Hinweis zu festen Werten nennt beim Rollladen jetzt richtig 0 = offen, 1 = zu.

## [0.2.51] - 2026-12-07

- Neues Menü: "Dashboards" ist ein eigener Bereich (Energie, Klima, Wetter, dazu Verlauf, Kosten & Ertrag und Berichte), "Analyse" und "Wetter" entfallen, neu ist "Mein Haus". Alle Geräteverbindungen stehen unter Geräte, der Energiemanager unter Automatisierung. Alle Adressen bleiben gleich.
- Neue Seite "Mein Haus > Grundwerte": zeigt, was gesetzt ist, was fehlt und wo man es ändert. Nur Anzeige.

## [0.2.50] - 2026-12-07

### Neu
- Seite "Lizenzen und Versionen" unter System: Version, Projektlizenz, mitgelieferte Software und diese Änderungsliste.
- Sicherung der Konfiguration auf das Netzlaufwerk auch beim Herunterfahren und nach Änderungen (standardmäßig aus).
- Auf der Sicherungsseite ein Link zum Hochladen einer Sicherung.
- Energie-Dashboard: Kachel "Durch günstiges Laden gespart".
- Das Dashboard der App (`/dashboard`) sieht jetzt aus wie die App (Glas-Optik, Hell/Dunkel wie dort eingestellt); die Dashboards der Verwaltung bleiben unverändert.

### Geändert
- Energie-Dashboard: "Durch eigenen Strom gespart" heißt jetzt "Durch Sonne gespart" und zählt nur Solarstrom (direkt und über den Speicher). Netzladung, die noch im Speicher liegt, macht den Wert nicht mehr negativ. Alle gespeicherten Tage werden einmal neu berechnet.
- Startseite: "Ideen zum Starten" gilt als erledigt, sobald es eine eigene Regel gibt.
- Aufzeichnung: die Erklärung der Aufbewahrungsstufen steht oben im Reiter.
- Prognose: die PV-Modulfelder sind übersichtlicher (je ein Rahmen mit Titel, Richtung in einem Feld, Erklärung zur Verschattung nur noch einmal).

### Behoben
- Shelly bearbeiten: das Passwortfeld ist wieder ausgerichtet.

## [0.2.49] - 2026-12-07

Feedback zu den Dashboards umgesetzt.

- Zeitraum und Raumwahl auf den Admin-Dashboards, Kostenbericht und Mail-Vorschau lesen die Query wieder.
- Vorhersage: ein alter 3-Tage-Cache wird sofort neu geholt, Tag 4 bis 7 sind als Tendenz beschriftet.
- Energiefluss (Batterie auf 9 Uhr), Tagesverlauf mit Prognose und Streifen, Wetter und Manager neu gegliedert, Texte überarbeitet.
- Aufzeichnung: "Alle aufzeichnen", Stufen 30 Tage plus 1 oder 6 Monate Stundenwerte.

## [0.2.48] - 2026-12-07

Dashboards, Energie-Manager, Erweiterungen der Kosten.

- Dashboards Energie, Klima und Wetter (Admin `/dashboards`, im Heimnetz `/dashboard`), 7-Tage-Ausblick.
- Energie-Manager: Lernen, 36-Stunden-Plan, Batterie-Ziel, Meldungen, Schalten (Standard: Probelauf).
- Kosten: Grundpreis, Batterie als Mischpreis, Vergleichstarif, neue Karte in der App.
- Werteliste im Verlauf nach Räumen gruppiert, kompaktere Tarifzeilen.

## [0.2.47] - 2026-12-06

Erster Stand im git-Verlauf.

## 0.2.25 bis 0.2.46 (nicht einzeln festgehalten)

Festgehalten sind aus der Zeit vom 2026-12-01 bis 2026-12-07 unter anderem, ohne Zuordnung zu einer Version:

- Sonne und Lüften: Beschattung und Lüftung mit Erklärung, Entscheidungslog, Tagessimulator, Stufentabellen, Raffstore- und Markisen-Modus.
- Hue: Herkunftshinweis im Befehlslog, Zonen als Gruppen, Szene pro Lampe.
- Handy-Startseite mit Schnellpositionen.
- Umbau zu "1 Controller".
- PV-Prognose mit Modulfeldern, Sigenergy-Cloud-Abfrage (nur lesend), Energie-Bildschirm mit Ersatzquelle und Bericht.
- Kosten und Ertrag mit Tarifen.
- Ein Neustart regelt keine Heizung mehr nach.

## [0.2.24]

- Ecowitt ohne Stationsschlüssel, weil WSView Plus ihn nicht setzen kann.
- Anzeigename je Wert (Alias) und Gerätetyp.

## [0.2.23]

- Seite "Integrationen": Module in abgeschotteten Prozessen, mitgelieferte Module für Sigenergy (nur lesend) und Shelly, eigene Pakete hochladen (standardmäßig aus).

## 0.2.15 bis 0.2.22 (nicht einzeln festgehalten)

## [0.2.14] - 2026-11-29

Seit 0.2.10:

- Außenbeleuchtung (Auslöser, Szenen, Assistent).
- Postfach für Mitteilungen, Automations-Knöpfe mit Face ID.
- Zugang von außen über den Port 9821 (Anmeldung, Sperre, Angriffsprotokoll), standardmäßig aus.
- Hinweise zu Regeln, Symbole, überarbeitete Oberfläche.

## 0.2.3 bis 0.2.13 (nicht einzeln festgehalten)

Nach 0.2.2 sind unter anderem dazugekommen (Stand 2026-11-26): Korrekturen aus dem Sicherheits-Audit, HTTPS-Assistent mit Let's Encrypt, Face ID für ausgewählte Schlösser, Import alter Sicherungen, Seiten-Baukasten.

## [0.2.2] - 2026-11-25

Stand des Sicherheits-Audits. Frühere Images (0.1.0 bis 0.2.1) sind nicht einzeln dokumentiert.
