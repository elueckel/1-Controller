[Startseite](../../README.md) › [Anleitung](README.md) › Heizung

# Heizung

Der Controller stellt an deinen Thermostaten die **Solltemperatur** ein: nach Zeitplan, mit Pause bei offenem Fenster und angepasst ans Wetter. Die Betriebsart der Thermostate ändert er nie.

> **Keine Sorge beim Ausprobieren:** Am Anfang läuft alles im **Testmodus**. Du siehst, was gesendet würde, aber kein Thermostat bekommt etwas.

**Dauer:** etwa 15 Minuten für den ersten Raum
**Du brauchst:** mindestens ein Thermostat an der HCU

---

## 1. Wetterquelle wählen

**Menü:** Klima → Heizung → Reiter **Wetter**

Wähle bei **Außentemperatur** deine Wetterstation oder die Vorhersage. Dann **Speichern**. Unter dem Feld steht „Daten kommen an“.

![Reiter Wetter mit ausgewählter Außentemperatur und dem Zustand Daten kommen an](bilder/heizung-1.png)

Ohne Wetterdaten heizt die Zone trotzdem nach Zeitplan. Sommererkennung, Kälte-Zuschlag und gelernte Vorheizzeit fehlen dann.

## 2. Zone anlegen

**Menü:** Klima → Heizung → Reiter **Zonen**

Eine Zone ist ein Raum mit Thermostaten und einem Zeitplan.

| Feld | Beispiel |
|---|---|
| Name der Zone | Wohnzimmer |
| Thermostate | Heizung Wohnzimmer (die Heizgruppe des Raums) |
| Komfort (°C) | 21 |
| Sparen (°C) | 18 |
| Zeitplan | 06:30 Komfort, 22:00 Sparen |
| Fensterkontakte | Terrassentür |

Dann **Zone speichern**.

![Ausgefülltes Formular Zone bearbeiten oder anlegen](bilder/heizung-2.png)

**Optional:**
- **Früher aufheizen (Minuten):** beginnt vor dem Zeitpunkt. Mit **Gelernte Vorheizzeit verwenden** passt sich das an den Raum an.
- **Referenzfühler und Ofen:** gleicht aus, wenn der Thermostat an der Wand wärmer misst als der Raum ist.

## 3. Im Testmodus beobachten

In der Zonentabelle steht für jeden Raum die **Solltemperatur**, der **Zustand** und **Warum**.

| Zone | Solltemperatur | Zustand | Warum |
|---|---|---|---|
| Wohnzimmer | 21 °C | Würde 21 °C einstellen | Komfort 21 °C |
| Schlafzimmer | 18 °C | Würde 18 °C einstellen | Eco: Fenster offen seit 09:00 |

![Zonentabelle im Testmodus mit zwei Räumen](bilder/heizung-3.png)

Lass das ein bis zwei Tage laufen und prüfe, ob die Werte zu eurem Alltag passen.

## 4. Aktivieren

**Menü:** Klima → Heizung → Reiter **Einstellungen**

1. **Thermostate steuern** anhaken.
2. **Heizmodus speichern** drücken.
3. Die Rückfrage bestätigen.

![Reiter Einstellungen mit dem Haken Thermostate steuern](bilder/heizung-4.png)

> ⚠️ **Vorher prüfen:** Läuft an der HCU für denselben Raum ein eigenes Heizprofil (Betriebsart AUTOMATIC), ändern beide die Temperatur. Entscheide dich pro Raum für eines.

Zum Stoppen den Haken entfernen und wieder speichern.

## Im Alltag

| Du willst … | So geht es |
|---|---|
| alle Räume absenken | oben **Sparen** oder **Abwesend** wählen |
| zurück zum Zeitplan | oben **Zeitplan (Komfort)** wählen |
| kurz wärmer | am Thermostat drehen. Das gilt bis zur nächsten Änderung durch den Controller |
| sofort wieder automatisch | in der Zonentabelle **Fortsetzen** |

## Häufige Fragen

<details><summary><b>Die Zone zeigt „teilweise“ oder nur einen Teil der Thermostate</b></summary>

Ein Thermostat der Zone ist nicht erreichbar (zum Beispiel leere Batterie). Die anderen bekommen den Sollwert einmal, der fehlende bekommt ihn, sobald er wieder erreichbar ist.

</details>

<details><summary><b>Die Zone zeigt „Würde … einstellen“, aber nichts passiert</b></summary>

Die Heizung ist noch im Testmodus. Siehe Schritt 4.
</details>

<details><summary><b>Die Temperatur springt nach kurzer Zeit zurück</b></summary>

Meist läuft an der HCU noch ein Heizprofil oder eine Automation für diesen Raum.
</details>

<details><summary><b>Im Sommer bleibt es kühl eingestellt</b></summary>

Das ist gewollt: Im Sommerbetrieb bleibt eine Zone auf Sparen („Kein Heizen im Sommer“). Die Grenzen stehen unter Klima → Heizung → Wetter („Sommer beginnt über“).
</details>

---

◀ [Licht](licht.md)  ·  [Beschattung](beschattung.md) ▶
