[Startseite](../../README.md) › [Anleitung](README.md) › Hue

# Hue-Lampen

Du kannst deine **Hue-Bridge** direkt verbinden. Ihre Lampen, Sensoren und Taster erscheinen dann im Controller. Alles läuft im Heimnetz, ohne Cloud.

> **Keine Sorge beim Ausprobieren:** Beim Verbinden wird an deinen Hue-Einstellungen nichts umgebaut. Raumzuordnungen änderst du nur im Controller.

**Dauer:** etwa 5 Minuten
**Du brauchst:** eine Hue-Bridge im Heimnetz und ihre Adresse (steht zum Beispiel in der Geräteliste deines Routers)

---

## 1. Adresse eintragen und prüfen

**Menü:** Geräte → Hue-Lampen

1. Bei **Adresse der Bridge** eintragen, zum Beispiel `192.168.1.20`.
2. **Adresse speichern**, dann **Prüfen**.
3. **Zertifikat bestätigen**. Damit merkt sich der Controller genau diese Bridge.

![Hue-Seite mit Zustand verbunden und der Adresse der Bridge](bilder/hue-1.png)

## 2. Koppeln

1. Die **runde Taste** oben auf der Bridge drücken.
2. Innerhalb von **30 Sekunden** auf **Koppeln** klicken und bestätigen.

Dann unter **Verbindung** den Haken **Einschalten** setzen, auf Wunsch auch **Hue-Sensoren und Taster mitlesen**, und **Speichern**. Oben steht **Verbunden**. Mit **Verbindung testen** und **Jetzt abgleichen** prüfst du nach.

## 3. Räume zuordnen

Unter **Lampen** steht, in welchem Raum die Lampe in der Hue-App liegt. Willst du sie anders einsortieren:

1. Lampen ankreuzen.
2. **Raum für die markierten Lampen** wählen.
3. **Zuweisen**.

![Lampentabelle mit Raum in der Hue-App und Raum im Controller](bilder/hue-2.png)

Zur Auswahl stehen nur Räume, die es im Controller schon gibt. An der Bridge ändert sich nichts.

## 4. Szenen

Unter **Szenen** siehst du die Szenen deiner Bridge.

![Liste der Hue-Szenen](bilder/hue-3.png)

Starten kannst du sie über eine [Regel](regeln.md) mit der Aktion **Hue-Szene aktivieren**. Eine eigene App-Kachel pro Hue-Szene gibt es nicht. So bekommst du trotzdem einen Knopf:

| Feld | Beispiel |
|---|---|
| Name der Regel | Abendlicht |
| Auslöser | Von Hand |
| Aktion | Hue-Szene aktivieren: Abendlicht |

Speichern, dann in der Regelliste **In die App**.

## Im Alltag

| Du willst … | So geht es |
|---|---|
| eine Lampe in die App legen | [App und Seiten](app-und-panels.md) → **Kachel hinzufügen** |
| mit einem Hue-Taster schalten | Sensoren mitlesen, dann eine [Regel](regeln.md) mit **Tastendruck** |
| neue Lampen holen | **Jetzt abgleichen** |
| die Bridge abmelden | **Trennen** |

## Häufige Fragen

<details><summary><b>Koppeln klappt nicht</b></summary>

Die Taste an der Bridge muss gerade erst gedrückt sein. Drücke sie erneut und klicke innerhalb von 30 Sekunden.
</details>

<details><summary><b>Die Verbindung ist plötzlich weg</b></summary>

Hat die Bridge eine neue Adresse bekommen? Trage sie neu ein. Am besten gibst du ihr im Router eine feste Adresse.
</details>

<details><summary><b>Was ist mit den Automationen aus der Hue-App?</b></summary>

Sie werden nur angezeigt und laufen weiter in der Bridge. Steuern beide dieselbe Lampe, kommen sie sich in die Quere.
</details>

<details><summary><b>Was passiert beim Trennen?</b></summary>

Der Schlüssel wird hier gelöscht, und die Hue-Geräte verschwinden aus der Geräteliste. Den Eintrag in der Hue-App entfernst du dort selbst.
</details>

## In der HCU als Gerät anlegen

Ausgewählte Hue-Geräte können Sie der HCU als Plugin-Geräte melden (je Gerät und für die Seite ausgeschaltet, bis Sie es einschalten). Sie erscheinen in der Homematic IP App und werden erst nach Ihrer Bestätigung dort übernommen.

Lampen lassen sich in der App nur ein- und ausschalten, nicht dimmen. Bewegung erscheint als Schalter, der nur anzeigt; Helligkeit und Temperatur als Klimasensor. Szenen und Taster werden nicht gemeldet.

Abschalten beendet nur die Meldungen: Ein angelegtes Gerät und doppelte Geräte aus alten Plugins löschen Sie selbst in der App.

---

◀ [Shelly](shelly.md)  ·  [Anwesenheit](anwesenheit.md) ▶
