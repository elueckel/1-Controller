[Startseite](../../README.md) › [Anleitung](README.md) › Regeln

# Regeln

Eine Regel ist ein Satz mit drei Teilen: **Wenn** etwas passiert, und **nur wenn** bestimmte Dinge stimmen, **dann** tut der Controller etwas. Zum Beispiel: *Wenn* der Bewegungsmelder etwas sieht, *nur wenn* es Nacht ist, *dann* geht das Flurlicht für 2 Minuten an.

> **Keine Sorge beim Ausprobieren:** Eine neue Regel ist **ausgeschaltet**, solange du sie nicht selbst einschaltest. Mit dem **Simulator** prüfst du sie, ohne dass etwas geschaltet wird.

**Dauer:** etwa 10 Minuten für die erste Regel
**Du brauchst:** Geräte, die der Controller schon kennt. Für Sonnenaufgang und Sonnenuntergang auch den Standort (**Mein Haus → Standort und Kalender**).

---

## 1. Die Seite Regeln

**Menü:** Automatisierung → Regeln

Oben gibt es vier Reiter: **Regeln** (die Liste), **Editor**, **Simulator** und **Protokoll**.

![Liste der Regeln mit Kategorien, Ein-Schaltern, Abspielen-Knöpfen und In die App](bilder/regeln-1.png)

| Bedienelement | Was es tut |
|---|---|
| Schalter | Regel ein- oder ausschalten. Gilt sofort, ohne Rückfrage |
| Abspielen-Knopf | **Jetzt ausführen**. Achtung: Das schaltet **wirklich** |
| **In die App** | legt die Regel als Knopf auf eine App-Seite |
| **Umwandeln** | nur bei Regeln der Heizungssteuerung, siehe [Beschattung](beschattung.md) |

## 2. Beispiel: Flurlicht nachts

Klicke auf **Neue Regel**.

| Feld | Beispiel |
|---|---|
| Name der Regel | Flurlicht nachts |
| Kategorie | Licht |
| **WENN** → **+ Auslöser** | Gerät oder Variable: Bewegungsmelder Flur **ist gleich** ja |
| **NUR WENN** → **+ Bedingung** | Zeitfenster 22:00 bis 06:00 |
| **DANN** → **+ Aktion** | Schalten: Flurlicht **Ein**, **Wieder ausschalten nach (Minuten)** 2 |
| **Eingeschaltet** | noch nicht anhaken |

Dann **Speichern**. Oben steht **Gespeichert**.

![Editor der Regel Flurlicht nachts mit den Bereichen Wenn, Nur wenn und Dann](bilder/regeln-2.png)

Kommt während der 2 Minuten neue Bewegung, beginnt die Zeit von vorn.

## 3. Ausprobieren, ohne zu schalten

Klicke im Editor auf **Simulieren**. Stelle die Werte ein, die du durchspielen willst, und klicke erneut auf **Simulieren**.

| Feld | Beispiel |
|---|---|
| Bewegungsmelder Flur | angehakt |
| Uhrzeit | 23:00 |

Du siehst **Würde auslösen** oder **Würde nicht auslösen** und zu jeder Zeile, warum. Es wird nichts an Geräte gesendet. Sperrzeit, Haltezeiten und Pausen nach Handschaltung rechnet der Simulator nicht mit.

![Simulator mit dem Ergebnis Würde auslösen](bilder/regeln-3.png)

## 4. Einschalten

Passt alles, dann in der Liste den Schalter der Regel einschalten (oder im Editor **Eingeschaltet** anhaken und **Speichern**). Zum Abschalten den Schalter wieder ausmachen. Kopien und importierte Regeln sind immer erst ausgeschaltet.

Unter **⋯** findest du **Jetzt ausführen**, **Duplizieren**, **Exportieren**, **Löschen** und **Mit KI prüfen**.

> ⚠️ **Jetzt ausführen** ist kein Test. Die Aktionen laufen wirklich, auch wenn die Regel ausgeschaltet ist. Die Bedingungen werden dabei geprüft, die Auslöser nicht.

## 5. Was du einstellen kannst

### Auslöser (WENN)

Mindestens einer ist nötig. Bei mehreren reicht einer.

| Auslöser | Beispiel |
|---|---|
| Uhrzeit | täglich 22:00, in festen Abständen, einmalig, jährlich, monatlich, mit Wochentagen |
| Sonnenauf-/untergang | 30 Minuten nach Sonnenuntergang |
| Gerät oder Variable | Temperatur **größer als** 25, Terrassentür geht auf |
| Tastendruck | kurz oder lang gedrückt |
| Von Hand | für Szenen |
| Webhook (Aufruf von außen) | ein Kurzbefehl ruft die Regel auf |
| Warnung | eine Sturmwarnung löst aus (nur, wenn Warnungen eingerichtet sind) |

Ein Auslöser zählt den **Wechsel**: „Temperatur über 25“ löst beim Überschreiten einmal aus, nicht die ganze Zeit. Mit **Muss so lange zutreffen (Sekunden)** wartest du kurze Ausschläge ab.

Für einen Webhook braucht der Aufrufer ein Zugangs-Token der Art **Nur Kurzbefehle**, siehe [Siri und Zugang von außen](siri-und-externer-zugang.md).

### Bedingungen (NUR WENN)

Ohne Bedingung läuft die Regel bei jedem Auslöser.

| Bedingung | Beispiel |
|---|---|
| Gerätewert, Variablenwert | Fenster ist zu |
| Zeitfenster | 22:00 bis 06:00, oder ab Sonnenuntergang |
| Wochentag, Feiertag, Jahreszeit | nur werktags |
| Sonnenstand | Sonne steht tief |
| Kalendereintrag | nur an einem eingetragenen Termin |
| Tastendruck, Warnung | wie oben |
| Anwesenheit | *Jemand zuhause*, *Anna zuhause*, siehe [Anwesenheit](anwesenheit.md) |
| Gruppe von Bedingungen | (Fenster zu **oder** Sommer) |

Du verbindest mit **UND** oder **ODER**. UND bindet stärker. Ist ein Gerät nicht erreichbar, gilt seine Bedingung als nicht erfüllt.

Mit **Weiteren Fall hinzufügen (WENN / SONST)** baust du Unterfälle. Der erste passende Fall gewinnt.

### Aktionen (DANN)

| Aktion | Beispiel |
|---|---|
| Schalten | Ein, Aus oder Umschalten, auf Wunsch wieder aus nach einer Zeit |
| Dimmen, Farbe, Farbtemperatur | Licht auf 30 % |
| Rollladen, Lamellen | **Geschlossen (%)**: 100 ist ganz zu |
| Heizung | Solltemperatur 19 |
| Hue-Szene aktivieren | siehe [Hue](hue.md) |
| Variable setzen | „Gast da“ auf ja |
| Warten | 60 Sekunden bis zum nächsten Schritt |
| Schloss | siehe Schritt 8, bitte zuerst lesen |
| Nachricht, Push-Nachricht, E-Mail | siehe Schritt 7 |

Jeder Schritt kann eine **Verzögerung vor diesem Schritt (Sekunden)** haben, höchstens einen Tag. Startet das Plugin mitten in einem solchen Ablauf neu, wird der Rest nicht nachgeholt. Das „wieder ausschalten“ dagegen bleibt erhalten. Schaltest du die Regel währenddessen aus, änderst oder löschst du sie, laufen die restlichen Schritte nicht mehr.

## 6. Szenen, Schnellautomatisierung und Vorlagen

**Szene:** Eine Regel mit dem Auslöser **Von Hand**, zum Beispiel „Gute Nacht“ mit Deckenlicht aus und Rollladen zu. Klicke in der Liste auf **In die App**: Die Seite App-Seiten öffnet sich mit der Regel schon ausgewählt. Die Kachel heißt **Knopf: Szene oder Regel starten**. Auf Wunsch mit **Vor dem Start nachfragen** oder **Face ID verlangen**. Speichern und sichtbar machen wie in [App und Seiten](app-und-panels.md).

Jede Regel kann so ein Knopf sein. Der Knopf startet sie auch dann, wenn sie ausgeschaltet ist. Ihre Bedingungen gelten trotzdem.

**Schnellautomatisierung** (**Menü:** Automatisierung → Schnellautomatisierung): für häufige Fälle ohne Editor.

| Art | Was sie tut |
|---|---|
| Treppenhaus- und Flurlicht | Licht bei Bewegung, mit Leuchtdauer |
| Einfaches Schalten | ein Taster schaltet Lampen |
| Licht nach Helligkeit | Lampen an, wenn es dunkel wird |
| Maschine fertig melden | Mitteilung, wenn Waschmaschine oder Trockner fertig sind |

Mit **Neue Schnellautomatisierung** anfangen, **Vorschau** ansehen, **Anlegen (ausgeschaltet)**, dann **Einschalten**. Fürs Außenlicht gibt es eine eigene Seite, siehe [Licht](licht.md).

**Vorlagen** (**Menü:** Automatisierung → Ideen zum Starten): Batterie-Erinnerung, Fenster offen bei Heizung, Waschmaschine fertig, Rollläden bei Sonnenuntergang. Alle werden ausgeschaltet angelegt. Passe die Geräte an und schalte sie selbst ein.

## 7. Mitteilungen

| Aktion | Wohin | Vorher einrichten |
|---|---|---|
| Nachricht | ins Regel-Protokoll, mit **Auch auf der HCU anzeigen** auch an die HCU | nichts |
| Push-Nachricht | aufs Handy | **Personen und App → E-Mail und ntfy**, dort einen Empfänger |
| E-Mail | per Mail | dort den Mailserver |

Mit `{{trigger.value}}` im Text setzt du den Wert ein, der die Regel ausgelöst hat.

## 8. Sicherheit: Schlösser

> ⚠️ **Eine Regel kann eine Tür entriegeln, ohne dass jemand etwas drückt.** Mit der Aktion **Schloss → Entriegelt** und einem Zeit- oder Geräteauslöser passiert das automatisch. Der Editor warnt „Diese Regel entriegelt eine Tür.“, verbietet es aber nicht. **Face ID bei einem Schloss schützt nur das Drücken in der App, nicht solche Regeln.**

Unsere Empfehlung: Lege **keine** Regel an, die automatisch entriegelt. Automatisches **Verriegeln** am Abend ist der sinnvolle Fall.

Was der Controller von sich aus verhindert:

- Nach einem Neustart holt er kein Entriegeln nach.
- Webhooks entriegeln normalerweise nicht, und von außen nie.
- Gäste dürfen keine entriegelnden Szenen starten.
- Entriegelnde Szenen können nicht für alle sichtbar gemacht werden.
- Die Schnellautomatisierung kennt keine Schlösser.

Damit ein Schloss überhaupt schaltet, braucht es seine PIN unter **Geräte → Schlösser**.

## 9. Von Hand geschaltet: Pause

Schaltest du ein Gerät selbst in der App oder in der Verwaltung, pausiert die Automatik für dieses Gerät, standardmäßig **zwei Stunden**. Im Protokoll steht dann, dass die Regel wegen der Handschaltung übersprungen wurde.

- Die Pause beenden: **Geräte → Alle Geräte**, **Automatik wieder übernehmen**.
- Wandtaster und die HmIP-App lösen **keine** Pause aus, außer du hakst dort **Änderungen am Gerät automatisch als Handschaltung erkennen** an.
- Soll eine Regel die Pause ignorieren, schalte unter **Weitere Optionen** **Manuelle Änderungen respektieren** aus.

## 10. Warum ist nichts passiert?

**Menü:** Automatisierung → Regeln → Reiter **Protokoll**

![Regel-Protokoll mit Testläufen und einer ausgeführten Szene](bilder/regeln-4.png)

| Ergebnis | Bedeutung |
|---|---|
| fired | ausgeführt |
| denied | nicht ausgeführt, meist eine Bedingung. Unter Meldung und Details steht welche |
| dryrun | nur simuliert |
| error | etwas ist schiefgegangen |
| info | Hinweis, zum Beispiel ein Tastendruck, auf den keine Regel hört |

Steht gar nichts da, prüfe der Reihe nach:

1. Ist die Regel **eingeschaltet**?
2. Hat der Auslöser wirklich **gewechselt**? War der Melder schon vorher aktiv, löst er nicht erneut aus.
3. Ist das Gerät erreichbar?
4. Im **Simulator** mit denselben Werten durchspielen.

Einträge werden 30 Tage aufgehoben.

## Im Alltag

| Du willst … | So geht es |
|---|---|
| eine Regel kurz stilllegen | Schalter in der Liste aus |
| eine ähnliche Regel bauen | **⋯** → **Duplizieren** |
| eine Szene vom Handy starten | **In die App** |
| Feuert zu oft | **Weitere Optionen** → **Sperrzeit (Sekunden)** |
| sehen, was passiert ist | Reiter **Protokoll** |

## Häufige Fragen

<details><summary><b>Meine Regel ist gespeichert, tut aber nichts</b></summary>

Neue Regeln sind ausgeschaltet. Schalte sie in der Liste ein. Danach Schritt 10.
</details>

<details><summary><b>Regeln zur Uhrzeit nach einem Stromausfall</b></summary>

Zeitpunkte, die höchstens 15 Minuten zurückliegen, werden nachgeholt, ältere nicht. Mitteilungen und Entriegeln holt der Neustart nicht nach.
</details>

<details><summary><b>Der lange Tastendruck löst nicht aus</b></summary>

Nicht jeder Taster meldet den Beginn eines langen Drucks. Schau im Protokoll, was beim Drücken ankommt, und wähle den passenden Tastendruck.
</details>

<details><summary><b>Kann ich eine Regel der Beschattung ändern?</b></summary>

Ja, mit **Umwandeln**. Danach ändert die Beschattung sie nicht mehr.
</details>

---

◀ [Beschattung](beschattung.md)  ·  [Shelly](shelly.md) ▶
