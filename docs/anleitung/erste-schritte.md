[Startseite](../../README.md) › [Anleitung](README.md) › Erste Schritte

# Erste Schritte

Zuerst schützt du die Verwaltung mit einem Passwort. Dann legst du Personen an und räumst die Raumnamen auf.

> **Wichtig:** Ohne Admin-Passwort kann jeder in deinem Heimnetz deine Geräte steuern, auch die Türschlösser. Gib die Verwaltung (Port 8820) **niemals** ins Internet frei.

**Dauer:** etwa 10 Minuten
**Du brauchst:** die [installierte](installation.md) Verwaltung im Browser

Tipp: Unter **System → Einrichtungsassistent** führt dich die Verwaltung auch Schritt für Schritt.

---

## 1. Admin-Passwort festlegen

**Menü:** System → Admin-Passwort

1. **Neues Passwort** eingeben (mindestens 8 Zeichen) und wiederholen.
2. **Passwort festlegen** drücken.
3. Den angezeigten **Link zum Zurücksetzen** sicher speichern.
4. **Bestätigen** drücken. Erst jetzt gilt das Passwort.

![Seite Admin-Passwort mit dem Link zum Zurücksetzen und dem Knopf Bestätigen](bilder/erste-schritte-1.png)

## 2. Verbindung zur HCU prüfen

**Menü:** Geräte → Homematic IP (HCU)

Dort steht „verbunden“. Deine Geräte siehst du unter **Geräte → Alle Geräte**.

![Seite Homematic IP (HCU) mit dem Zustand verbunden](bilder/erste-schritte-2.png)

## 3. Personen anlegen

**Menü:** Personen und App → Personen

| Feld | Beispiel |
|---|---|
| Name der Person | Mira |
| Rolle | Familie |
| PIN (4 bis 8 Ziffern) | eine eigene, nicht 1234 |

Dann **Person hinzufügen**.

| Rolle | Bedeutet |
|---|---|
| Familie | sieht die Seiten für die Familie, meldet sich mit PIN an |
| Admin (Verwaltung) | sieht in der App zusätzlich die Admin-Kacheln. Das Admin-Passwort bekommt sie dadurch nicht |
| Gast (ohne PIN) | sieht nur, was für Gäste freigegeben ist. **Jeder im Heimnetz** kann als Gast hinein |

![Seite Personen mit zwei angelegten Personen](bilder/erste-schritte-3.png)

## 4. Raumnamen zusammenführen

Heißt derselbe Raum je nach Quelle anders, zum Beispiel „Flur“ und „0 Flur“?

**Menü:** Geräte → Alle Geräte → Karte **Raumnamen zusammenführen**

1. **Räume zuordnen** aufklappen.
2. Pro Raum wählen, zu welchem Raum er gehört. **Vorschläge einsetzen** hilft dabei.
3. **Zuordnung speichern**.

Das ändert nur die Namen im Plugin, nicht an den Geräten. Du kannst es jederzeit zurücknehmen.

![Karte Raumnamen zusammenführen mit aufgeklappter Zuordnung](bilder/erste-schritte-4.png)

## Im Alltag

| Du willst … | So geht es |
|---|---|
| ein Gerät umbenennen | Geräte → Alle Geräte → **Umbenennen** |
| eine PIN ändern | Personen und App → Personen → **PIN ändern** |
| den Standort für Sonnenzeiten prüfen | Mein Haus → Standort und Kalender |

## Häufige Fragen

<details><summary><b>Ich habe das Admin-Passwort vergessen</b></summary>

Öffne den gespeicherten Link zum Zurücksetzen. Danach ist der Passwortschutz aus. Lege sofort ein neues Passwort fest.
</details>

<details><summary><b>Ein Gerät fehlt</b></summary>

Geräte anderer Plugins sind ausgeblendet. Den Schalter findest du unter Geräte → Schlösser („Geräte anderer Plugins ausblenden“).
</details>

---

◀ [Installation](installation.md)  ·  [App und Seiten](app-und-panels.md) ▶
