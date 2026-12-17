[Startseite](../../README.md) › [Anleitung](README.md) › Licht

# Licht

Die **Außenbeleuchtung** schaltet Lampen draußen bei Dunkelheit, bei Bewegung und zu Festtagen. Nachts gilt auf Wunsch eine Nachtruhe.

> **Keine Sorge beim Ausprobieren:** Jeder neue Bereich startet im **Probelauf**. Du siehst, was er tun würde, aber keine Lampe schaltet. Erst **Aktivieren** ändert das.

**Dauer:** etwa 10 Minuten pro Bereich
**Du brauchst:** mindestens eine Lampe (Schalter, Dimmer oder Farblampe), für Bewegungslicht einen Bewegungsmelder

---

## 1. Bereich anlegen

**Menü:** Automatisierung → Außenbeleuchtung → **Bereich anlegen**

Mit **Weiter** gehst du durch fünf Schritte:

| Schritt | Beispiel |
|---|---|
| Bereich und Lampen | Haustür: Wandlampe, Wegleuchte |
| Dunkelheit erkennen | Sonnenstand, „Sonne unter“ -3 Grad |
| Licht und Bewegung | Grundlicht 30 %, Bewegungslicht 100 %, Dauer 3 Minuten |
| Nachtruhe und Ereignisse | Nachtruhe 23:00 bis 05:00, Grundlicht bleibt an |
| Prüfen und speichern | **Vorschau**, dann **Speichern (Probelauf bleibt)** |

![Bereich bearbeiten, Schritt Licht und Bewegung](bilder/licht-1.png)

## 2. Im Probelauf beobachten

Die Liste zeigt für jeden Bereich, was gerade gilt. Unter **Lampen** steht pro Lampe, was geschaltet würde.

| Bereich | Jetzt | Unter Lampen |
|---|---|---|
| Haustür | Dunkel, Grundlicht | Wandlampe: würde setzen: 30 % hell |

![Liste der Bereiche im Probelauf mit Entscheidungen](bilder/licht-2.png)

Schau ein paar Abende zu.

## 3. Aktivieren

Drücke beim Bereich **Aktivieren** und bestätige.

Zum Stoppen: **Zurück in den Probelauf**. Die Lampen bleiben dann, wie sie sind.

> Prüfe vorher die Hinweise beim Bereich: Schaltet eine Regel oder die Hue-App dieselbe Lampe, stören sich beide.

## Flurlicht und Taster

**Menü:** Automatisierung → Schnellautomatisierung → **Neue Schnellautomatisierung**

Für Treppenlicht, Wandtaster oder „Licht an, wenn es dunkel wird“. Alles wird ausgeschaltet gespeichert. Du schaltest es selbst mit **Einschalten** ein.

![Schnellautomatisierung, Auswahl des Zwecks](bilder/licht-3.png)

## Im Alltag

| Du willst … | So geht es |
|---|---|
| eine Lampe von Hand schalten | in der App die Kachel antippen. Die Automatik lässt die Lampe dann eine Weile in Ruhe |
| sofort wieder automatisch | beim Bereich **Fortsetzen** |
| Weihnachtslicht | Bereich **Bearbeiten** → Nachtruhe und Ereignisse → **Weihnachten hinzufügen** |

## Häufige Fragen

<details><summary><b>Am Wandschalter geschaltet, die Automatik schaltet zurück</b></summary>

Schalten am Gerät wird anfangs nicht als Handschaltung erkannt. Unter Geräte → Alle Geräte kannst du **Änderungen am Gerät automatisch als Handschaltung erkennen** anhaken.
</details>

<details><summary><b>Es steht „Dunkel, Grundlicht“, aber die Lampen sind aus</b></summary>

Schau unter den Zustand: Ein Hinweis und die aufgeklappte Lampenliste zeigen, welche Lampe nicht folgt (von Hand gehalten, nicht erreichbar, Fehler oder von außen ausgeschaltet). **Fortsetzen** beendet das Halten von Hand. Steht der Bereich im **Probelauf**, schaltet nichts. Wann eine Lampe von außen ausgeschaltet wurde, steht unter **Entscheidungen** und im Protokoll.
</details>

<details><summary><b>Wie entferne ich den Helligkeitssensor?</b></summary>

Bereich **Bearbeiten** → Dunkelheit erkennen → **Sonnenstand** wählen und speichern. Der Sensor wird dabei entfernt.
</details>

<details><summary><b>Die Zeiten passen nicht zum Sonnenuntergang</b></summary>

Ohne Standort rechnet das Plugin mit Berlin. Trage ihn unter Mein Haus → Standort und Kalender ein.
</details>

---

◀ [App und Seiten](app-und-panels.md)  ·  [Heizung](heizung.md) ▶
