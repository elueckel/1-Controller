[Startseite](../../README.md) › [Anleitung](README.md) › Shelly

# Shelly

Du kannst Shelly-Geräte aus deinem Heimnetz einbinden. Danach nutzt du sie wie andere Geräte in App und Regeln.

> **Vorsicht bei Rollläden:** Probiere jeden Rollladen zuerst von Hand im Admin aus, während der Weg frei ist. Nicht alle Shelly-Modelle sind geprüft. Eine laufende Fahrt hältst du in der App mit **Stopp** auf der Kachel an, oder unter **Geräte → Alle Geräte**.

**Dauer:** etwa 5 Minuten pro Gerät
**Du brauchst:** die Adresse des Shelly im Heimnetz (am besten im Router fest vergeben)

---

## 1. Gerät eintragen

**Menü:** Geräte → Shelly-Geräte

| Feld | Beispiel |
|---|---|
| Bezeichnung | Kellerlampe |
| Art des Geräts | Schalter / Steckdose (Gen2+: Plus, Pro, Gen3) |
| Adresse im Heimnetz | 192.168.1.50 |
| Passwort des Geräts | nur wenn am Shelly eines gesetzt ist |
| Raum | Keller |

![Formular Gerät hinzufügen mit ausgefüllten Feldern](bilder/shelly-1.png)

## 2. Testen und hinzufügen

1. **Verbindung testen**. Ist die Art falsch, nennt der Test die richtige.
2. **Hinzufügen**.

![Liste der eingebundenen Shelly-Geräte mit Verbindung Verbunden](bilder/shelly-2.png)

Das Gerät erscheint unter **Geräte → Alle Geräte**. Für die App fügst du es auf einer [App-Seite](app-und-panels.md) hinzu.

## Was geht?

| Gerät | Möglich |
|---|---|
| Schalter, Steckdose | ein und aus |
| Rollladen (2.5, Plus 2PM, Gen3, Pro) | auf, zu, Position, Stopp. Muss in der Shelly-App kalibriert sein |
| 3EM (Stromzähler) | nur lesen |
| Wandtaster an Eingängen (Gen2+, mit Gerätepasswort) | Regeln durch kurzen und langen Druck |
| Wandschalter an Eingängen (Gen2+) | Zustand Ja/Nein lesen |
| Temperaturfühler am Sensor Add-on (Gen2+) | Temperatur lesen |

## Unterstützte Shelly-Geräte

geprüft = vom Eigentümer an einem echten Gerät bestätigt. Dieselbe Tabelle steht auf der Seite **Shelly-Geräte**.

| Gerät/Gruppe | Beispiele | Stand |
|---|---|---|
| Schalter/Steckdose Gen2+ (erneutes Senden und Rückmeldung noch nicht bestätigt) | Plug M Gen3 (S3PL-30110EU) | geprüft |
| 3-Phasen-Stromzähler | 3EM | geprüft |
| Weitere Schalter mit Leistungsmessung | Gen2+ 1PM, 2PM, Pro | noch nicht getestet |
| Schalter ohne Messung oder mit mehreren Kanälen | Plus 1, Pro 3, 3PM | noch nicht getestet |
| Rollladen Gen2+ | 2PM Gen3/Gen4 (Cover), Pro Dual Cover PM | noch nicht getestet |
| Schalter Gen1 | Shelly 1, 1PM, Plug S | noch nicht getestet |
| Rollladen Gen1 | Shelly 2.5 | noch nicht getestet |
| 1-Phasen-Stromzähler (mit Schützrelais als Schalter erkannt, die Messung fehlt dann) | Pro EM-50, EM Gen3/Gen4, 3EM (monophase) | nicht unterstützt |
| Reine Messgeräte (PM1) | PM Mini, Plug PM | nicht unterstützt |
| Dimmer | Dimmer 2, Dimmer Gen3, Pro Dimmer | nicht unterstützt |
| RGB- und RGBW-Licht | RGBW2, Plus RGBW PM | nicht unterstützt |
| Eingänge und Taster (braucht ein Gerätepasswort für Taster und „Rückmeldung und Taster einrichten“) | Plus i4, i4 Gen3 | noch nicht getestet |
| Temperatursensoren am Add-on (wird bei Schaltern und Eingangsgeräten Gen2+ über „Rückmeldung und Taster einrichten“ gefunden) | Sensor Add-on (DS18B20) | noch nicht getestet |
| Batteriesensoren | H&T, Smoke, Flood, Door/Window, Motion | nicht unterstützt |
| BLU/Bluetooth-Geräte und Heizkörperthermostat | BLU, TRV | nicht unterstützt |

## 3. Rückmeldung und Taster (freiwillig)

Nur bei Schaltern und Eingangsgeräten Gen2+: **Rückmeldung und Taster einrichten**

- lässt den Shelly ein Schalten sofort melden, statt bis zur nächsten Abfrage (etwa alle 10 Sekunden) zu warten,
- findet die Eingänge (Taster, Schalter) und die Temperaturfühler am Gerät. Erst danach erscheinen sie in der Geräteliste.

Vorher:

1. Die Adresse der HCU muss fest bleiben (im Router fest vergeben).
2. Für **Taster** muss am Shelly ein **Passwort** gesetzt sein, und du trägst es beim Gerät ein. Ohne Passwort werden keine Taster eingerichtet.
3. In der Shelly-App je Eingang die Art wählen: **Taster** (button) oder **Schalter** (switch).
4. Soll ein Eingang nur Regeln auslösen und nicht das Relais schalten, stelle ihn in der Shelly-App auf **getrennt** (detached).

Nach Änderungen am Shelly (Eingangsart, neuer Fühler, Passwort) richtest du neu ein. **Rückmeldung entfernen** entfernt auch die Eingänge und Fühler aus der Geräteliste.

> **Sicherheit:** Ein Tastendruck eines Shelly kommt unverschlüsselt und ohne Anmeldung aus dem Heimnetz. Er entriegelt deshalb **nie** eine Tür, auch nicht über Variablen. Andere Dinge, die eine Regel schaltet (zum Beispiel ein Garagentor an einem Schaltaktor), sind nicht geschützt.

## Was wird unterstützt – im Detail

Stand: nur mit nachgebauten Geräten geprüft, außer den in der Tabelle oben als **geprüft** genannten.

### Je Art des Geräts

| Art im Formular | Beispiele | Werte | Bedienen |
|---|---|---|---|
| Schalter / Steckdose (Gen2+) | Plug M Gen3 (geprüft), Plus 1, 1PM, 2PM, Pro, 3PM | je Ausgang (1 bis 4): Ein/Aus; Leistung (W) und Energiezähler (kWh), wenn das Gerät sie meldet. Dazu Eingänge und Temperaturfühler (siehe unten) | ein, aus |
| Schalter / Relais (Gen1) | Shelly 1, 1PM, Plug S, 2.5 im Relaisbetrieb | je Ausgang: Ein/Aus; Leistung und Energie, wenn das Gerät Messwerte liefert. Beim Shelly 1 (ohne Messung) können Scheinwerte erscheinen | ein, aus |
| Rollladen (Gen2+, Cover) | 2PM Gen3/Gen4, Plus 2PM, Pro Dual Cover PM | Position, Leistung, Energie | auf, zu, Position, Stopp |
| Rollladen (Gen1) | Shelly 2.5 im Rollladenbetrieb | Position, Leistung (kein Energiezähler) | auf, zu, Position, Stopp |
| 3EM (Gen2 und Gen3) | Pro 3EM, 3EM Gen3 | die Summen über alle Phasen und zusätzlich je Phase L1 bis L3: Leistung (W), Energie Bezug (kWh), Energie Einspeisung (kWh). Die Namen der Phasen enden auf „L1“, „L2“ oder „L3“. Meldet das Gerät eine Phase nicht, steht sie auf „nicht verfügbar“ (nicht auf 0) | nichts, nur lesen |
| 3EM (Gen1, älteres Gerät) | Shelly 3EM | wie oben; die Summen werden aus den drei Phasen addiert (auch wenn eine Phase ungültig ist, `is_valid`: sie zeigt dann „nicht verfügbar“, die Summe rechnet weiter mit den Rohwerten) | nichts |
| Nur Eingänge (Gen2+) | Plus i4, i4 Gen3 | nur die Eingänge und Temperaturfühler. „Anzahl“ = Zahl der Eingänge | nichts |

Bei Rollläden gibt es **keine Lamellenverstellung** und **keine Kalibrierung**. Ein nicht kalibrierter Rollladen ist „nicht verfügbar“.

### Eingänge (Gen2+ Schalter und Eingangsgeräte, höchstens 4)

| Eingangsart in der Shelly-App | Was im Controller erscheint |
|---|---|
| Taster (button) | eine Taste für Regeln (**Tastendruck**) und die Seite **Tasten**: kurz drücken = kurz, lang drücken = „lang, Beginn“. Nur mit Gerätepasswort |
| Schalter (switch) | ein Wert **Ja/Nein** (an/aus), in Regeln als Auslöser **Ereignis** oder als Bedingung |
| analog, Zähler (count) | nicht unterstützt, wird in der Zeile angezeigt |

Grenzen bei Tastern: kein Doppel- oder Dreifachklick, kein „losgelassen“. Derselbe Druck zweimal innerhalb von 0,3 Sekunden zählt einmal, höchstens 30 Drücke pro Minute und Gerät; der Rest wird als „Verworfen“ angezeigt. Wurde das Gerät mit einem Namen statt einer IP-Adresse eingetragen, nimmt der Controller die Meldung von jeder Adresse im Heimnetz an, die das Geheimnis kennt. Trage deshalb besser die feste IP ein.

### Temperaturfühler

DS18B20 am Sensor Add-on eines Schalters oder Eingangsgeräts Gen2+: je Fühler ein Wert in °C, Name „<Gerät> temperature 1“, „… 2“ usw. Ein defekter oder abgezogener Fühler ist „nicht verfügbar“. Bei Rollladen-Geräten und Stromzählern werden Fühler nicht gelesen. Feuchte, Spannung und der Digitaleingang des Add-on werden nicht gelesen.

### Rückmeldung: wie schnell ist der Controller?

- **Abfrage:** alle 10 Sekunden jedes eingebundene Gerät. Antwortet es dreimal nicht, wird seltener gefragt (1 Minute, dann länger, höchstens 10 Minuten).
- **Nach einem Befehl:** Der Controller liest sofort nach. Zeigt ein Ausgang noch den alten Zustand, sendet er **einmal** erneut; bleibt er unverändert, gilt der Befehl als fehlgeschlagen. Ist am Ausgang in der Shelly-App **Auto Off** oder **Auto On** eingestellt (Impuls für Tor oder Garage), sendet er nie erneut und meldet keinen Fehler; der Befehl kann dann als unbestätigt erscheinen. Rollläden werden nie wiederholt; während der Fahrt wird alle 2 Sekunden gelesen (höchstens 90 Sekunden).
- **Webhooks** (nur nach dem Einrichten): Schalten am Ausgang oder an einem Schalter-Eingang löst sofort ein Auslesen aus, der Zustand selbst kommt nie aus der Meldung. Nur der Tastendruck wird direkt geglaubt. Der Controller legt nur Webhooks mit dem Namen `advctl-…` an (2 je Ausgang, 2 je Eingang, am Gerät passen 20) und fasst fremde nicht an. Er ändert keine anderen Einstellungen am Shelly.

### Wo nutzbar

- **App:** Schalter und Rollläden auf App-Seiten bedienen (Rollladen mit Schnellpositionen und Stopp); Temperatur, Leistung, Energie und Schalter-Eingänge als Anzeige. Tasten haben keine sinnvolle Kachel.
- **Regeln:** Ein/Aus, Rollladenposition, alle Werte als Auslöser oder Bedingung, Taster als Tastendruck. Stopp gibt es nur von Hand.
- **Lichtbereiche:** Shelly-Schalter als Lampe, Shelly-Taster als Auslöser.
- **Heizung:** ein Fühler als Raumtemperatur einer Zone.
- **Verlauf:** Aufzeichnung je Wert einschalten (Zahlen und Ja/Nein, keine Tastendrücke). Leistungs- und Energiewerte kannst du in den Auswertungen auswählen.

### Nicht unterstützt

1-Phasen-Stromzähler (EM, Pro EM-50), reine Messgeräte (PM1), Dimmer, RGB/RGBW, Batteriegeräte (H&T, Rauch, Wasser, Tür/Fenster, Bewegung), BLU/Bluetooth und Heizkörperthermostat, Eingänge und Webhooks bei Gen1, Eingänge von Rollladen-Geräten.

Läuft Shelly unter **Integrationen** als Modul, geht alles genauso, auch Rückmeldung, Taster, Eingänge und Fühler. Eine Ausnahme: Wenn du im Modulbetrieb ein Gerät löschst, bleiben seine `advctl-…`-Webhooks am Shelly stehen. Sie bewirken nichts mehr; entferne die Rückmeldung am besten vorher mit „Rückmeldung entfernen“ oder lösche sie in der Shelly-App.

## Im Alltag

| Du willst … | So geht es |
|---|---|
| Adresse oder Passwort ändern | **Bearbeiten**, dann **Speichern** |
| ein Gerät kurz abschalten | Haken **Eingebunden** entfernen |
| ein Gerät löschen | **Entfernen** |

## Häufige Fragen

<details><summary><b>Die Verbindung zeigt „Passwort wird abgelehnt“</b></summary>

Trage das Passwort des Shelly unter **Bearbeiten** neu ein.
</details>

<details><summary><b>Der Rollladen ist „nicht verfügbar“</b></summary>

Meist ist er nicht kalibriert. Hole das in der Shelly-App nach.
</details>

## In der HCU als Gerät anlegen

Auf dieser Seite können Sie ausgewählte Shelly-Geräte der HCU als Plugin-Geräte melden. Das ist je Gerät und für die Seite insgesamt ausgeschaltet, bis Sie es einschalten. Die Geräte erscheinen in der Homematic IP App (vermutlich im Posteingang) und werden erst übernommen, wenn Sie sie dort bestätigen.

Schalter lassen sich in der App schalten. Ein Zwischenstecker mit Messung erscheint als zwei Geräte (Schalter und Energiezähler); beim Shelly 3EM wählen Sie je Gerät Summe (ein Netzanschluss) oder Phasen (drei Geräte). Rollläden und Taster werden nicht gemeldet. Hängt ein Türöffner oder etwas Sicherheitsrelevantes an einem Schalter, melden Sie ihn nicht.

Abschalten beendet nur die Meldungen: Ein angelegtes Gerät löschen Sie selbst in der App. Das gilt auch für doppelte Geräte aus alten Plugins (Advanced Shelly, Sigenergy). Solange etwas eingeschaltet ist, übernimmt 1 Controller keine Plugin-Geräte aus der HCU.

---

◀ [Regeln](regeln.md)  ·  [Hue](hue.md) ▶
