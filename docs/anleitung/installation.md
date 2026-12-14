[Startseite](../../README.md) › [Anleitung](README.md) › Installation

# Installation

Du lädst das Plugin als Paketdatei auf deine HCU. Danach öffnest du die Verwaltung im Browser.

> **Bitte beachten:** Die Installation ist noch nicht auf echter Hardware vollständig geprüft. Sichere vorher die Konfiguration deiner HCU. Wenn etwas seltsam aussieht, brich ab und entferne das Plugin wieder.

**Dauer:** TODO (prüfen)
**Du brauchst:** eine HCU, einen Computer im selben Heimnetz und die Paketdatei `1-Controller_<Version>.tar.gz`

---

## 1. Paketdatei besorgen

Die Paketdatei findest du auf GitHub unter [Releases](https://github.com/elueckel/1-Controller/releases). Solange das Projekt privat ist, bekommst du sie von der Person, die das Plugin pflegt.

Wer selbst baut: Das Skript `build.sh` erzeugt die Datei. Dafür braucht es Node, Docker und einen GitHub-Zugang zu einem privaten Baustein.


## 2. Alte Plugins prüfen

Nur nötig, wenn du schon andere eigene Plugins nutzt.

| Altes Plugin | Was du tun solltest |
|---|---|
| Sigenergy | **vorher stoppen**, der Wechselrichter erlaubt nur einen Leser |
| Regeln, Klima | kann weiterlaufen. Steuere dann nicht dieselben Geräte doppelt |
| Wetterstation (Ecowitt) | die Station kann nur an ein Ziel senden |

## 3. Auf die HCU laden

**Menü:** HCUweb → **Plugins**

Lade die Datei dort hoch.

> TODO (Bild aus der HCUweb)

> TODO (prüfen): Die genauen Klicks in HCUweb, und ob die HCU dafür vorher etwas freigeschaltet haben muss.

Meldet die HCU „Plugin nicht valide“, passt die Paketdatei nicht. Gib die Meldung an die Person weiter, die das Paket gebaut hat.

## 4. Verwaltung öffnen

Öffne im Browser `http://192.168.1.10:8820/` (mit der Adresse deiner HCU). Einen Zugangsschlüssel musst du nicht eingeben, den liefert die HCU selbst.

![Startseite der Verwaltung mit Hinweis, dass noch kein Passwort gesetzt ist](bilder/installation-2.png)

> TODO (prüfen): Ob die HCU die Ports 8820 und 8821 im Heimnetz freigibt.

**Jetzt gleich:** Lege ein Admin-Passwort fest, siehe [Erste Schritte](erste-schritte.md).

## Häufige Fragen

<details><summary><b>Wie spiele ich eine neue Version ein?</b></summary>

Lade vorher eine [Sicherung](backup.md) auf deinen Computer herunter. TODO (prüfen): ob die Daten beim Aktualisieren erhalten bleiben.
</details>

<details><summary><b>Wie entferne ich das Plugin?</b></summary>

In HCUweb unter Plugins. Die HCU und deine Geräte bleiben, wie sie sind. Lade vorher eine Sicherung herunter. TODO (prüfen): ob die Daten beim Entfernen gelöscht werden.
</details>

---

◀ [Übersicht](README.md)  ·  [Erste Schritte](erste-schritte.md) ▶
