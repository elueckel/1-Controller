[Startseite](../../README.md) › [Anleitung](README.md) › App und Seiten

# App und Seiten

In der App bedient deine Familie das Haus. Du legst in der Verwaltung fest, welche **App-Seiten** und Kacheln sie sieht.

> **Türschlösser:** Ein Schloss ist nie für „Familie und Gäste“ sichtbar. Vor dem Entsperren fragt die App nach.

**Dauer:** etwa 15 Minuten
**Du brauchst:** mindestens eine [Person](erste-schritte.md) mit PIN

---

## 1. Seiten anlegen

**Menü:** Personen und App → App-Seiten

Unter **Seiten für das Handy** kannst du mit **Seiten anlegen** pro Raum eine Seite erzeugen lassen. Diese Seiten sind **sofort** für die Familie sichtbar.

Oder du baust selbst: **Neue App-Seite**.

![Seite App-Seiten mit dem Angebot, pro Raum eine Seite anzulegen](bilder/app-und-panels-1.png)

## 2. Kacheln wählen

| Feld | Beispiel |
|---|---|
| Bezeichnung der Seite | Wohnzimmer |
| Kacheln | Deckenlicht, Rollladen, Heizung |
| Auf einen Blick | Raumtemperatur |
| Wer sieht das | Familie |

Mit **Kachel hinzufügen** wählst du Geräte aus.

![Editor einer App-Seite mit drei Kacheln und Vorschau](bilder/app-und-panels-2.png)

## 3. Speichern und sichtbar machen

- **Speichern** sichert deinen Entwurf.
- **Sichtbar machen** zeigt genau diesen Stand in der App.

Eine neue Seite erscheint schon beim ersten Speichern. Spätere Änderungen erst nach **Sichtbar machen**.

## 4. App auf dem Handy öffnen

1. Handy ins heimische WLAN.
2. `http://192.168.1.10:8821/` öffnen.
3. Deinen Namen wählen und die PIN eingeben.

![Anmeldung in der App mit Namensauswahl und PIN-Feld](bilder/app-und-panels-3.png)

**Als App auf den Startbildschirm** und **Mitteilungen** brauchen HTTPS. Das richtest du unter **System → HTTPS für die App** ein. Die Seite zeigt die Schritte fürs Handy.

## Im Alltag

| Du willst … | So geht es |
|---|---|
| Räume bedienen | Reiter **Home** |
| eigene Lieblingskacheln | **Meine Ansicht** → **Bearbeiten** → **Kachel hinzufügen** → **Fertig** |
| Szenen starten | Reiter **Szenen** |
| Sprache oder PIN ändern | oben **⋯** → **Konto** |

![App, Reiter Home mit Räumen und Kacheln](bilder/app-und-panels-4.png)

## Häufige Fragen

<details><summary><b>Die App zeigt „Für Sie ist noch nichts freigegeben“</b></summary>

Für diese Person ist keine Seite sichtbar. Prüfe „Wer sieht das“ und drücke **Sichtbar machen**.
</details>

<details><summary><b>Kann ich Türen mit Face ID absichern?</b></summary>

Ja: Im Editor der Schloss-Kachel **Face ID zum Entriegeln nötig** anhaken. Das geht nur, wenn die App über HTTPS mit einem Namen geöffnet wird, nicht über die IP-Adresse. Danach richtet jede Person Face ID unter **Konto** ein. Noch nicht auf echter Hardware vollständig geprüft.
</details>

<details><summary><b>Ich sehe kein Schloss zum Bedienen</b></summary>

Schlösser werden zuerst nur angezeigt. Stelle in der Kachel bei **In der App bedienen** „Entriegeln und verriegeln“ ein. Hat dein Schloss eine PIN, hinterlege sie unter **Geräte → Schlösser**.
</details>

---

◀ [Erste Schritte](erste-schritte.md)  ·  [Licht](licht.md) ▶
