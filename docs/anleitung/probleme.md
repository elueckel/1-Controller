[Startseite](../../README.md) › [Anleitung](README.md) › Probleme lösen

# Probleme lösen

Hier stehen die häufigsten Stolpersteine. Schau zuerst auf **Start → Übersicht** und ins **Protokoll** (Start → Protokoll).

---

## Verwaltung und App

| Problem | Das hilft |
|---|---|
| Verwaltung lädt nicht | Selbes Heimnetz? Adresse mit `:8820`? Nimm die IP-Adresse der HCU statt eines Namens |
| App lädt nicht | Adresse mit `:8821`. Läuft das Plugin in HCUweb? |
| Admin-Passwort vergessen | den gespeicherten Link zum Zurücksetzen öffnen |
| Zu viele Anmeldeversuche | ein paar Minuten warten |
| „Falsche PIN“ | Personen und App → Personen → **PIN ändern** |
| „Für Sie ist noch nichts freigegeben“ | [App-Seite](app-und-panels.md) sichtbar machen |
| App zeigt alten Stand | App ganz schließen und neu öffnen |

## Geräte

| Problem | Das hilft |
|---|---|
| Keine Geräte | Geräte → Homematic IP (HCU): verbunden? |
| Ein Gerät fehlt | Geräte → Schlösser: „Geräte anderer Plugins ausblenden“ prüfen |
| Gerät „nicht erreichbar“ | Batterie, Funk oder WLAN prüfen |
| Automatik tut nichts | Probelauf oder Testmodus noch an? Siehe [Licht](licht.md), [Heizung](heizung.md) |
| Automatik lässt ein Gerät in Ruhe | Nach Schalten von Hand gibt es eine Pause. Geräte → Alle Geräte → **Automatik wieder übernehmen** |
| Automatik schaltet gleich zurück | Läuft an der HCU, in Hue oder in einem alten Plugin eine zweite Steuerung? |
| Tür lässt sich nicht entriegeln | Ist eine PIN unter Geräte → Schlösser hinterlegt? Bei Face ID: App über HTTPS mit Namen öffnen |

![Übersicht der Verwaltung mit der Liste, was Aufmerksamkeit braucht](bilder/probleme-1.png)

![Protokoll mit Filter nach Gerät und Ergebnis](bilder/probleme-2.png)

## Häufige Fragen

<details><summary><b>Wie mache ich alles schnell „sicher“?</b></summary>

Schalte die Heizung zurück in den Testmodus, Lichtbereiche in den Probelauf und Regeln aus. Im Zweifel stoppe das Plugin in HCUweb. Die HCU arbeitet normal weiter.
</details>

<details><summary><b>Wo finde ich Hilfe in der Verwaltung?</b></summary>

Jede Seite hat einen **?**-Knopf. Unten in der Seitenleiste steht **Hilfe** mit Suche und Begriffen.
</details>

---

◀ [Sicherungen](backup.md)  ·  [Übersicht](README.md) ▶
