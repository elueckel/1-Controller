[Startseite](../../README.md) › [Anleitung](README.md) › Beschattung

# Beschattung, Lüften und Warnungen

Der Controller kann Rollläden bei starker Sonne schließen, dir sagen, wann Lüften sinnvoll ist, und vor Hitze, Frost und Sturm warnen.

> **Keine Sorge beim Ausprobieren:** Alle Regeln entstehen **ausgeschaltet**. Aber: Der Testmodus der Heizung gilt **nicht** für die Beschattung. Sobald du sie einschaltest, fahren die Rollläden wirklich.

**Dauer:** etwa 15 Minuten
**Du brauchst:** Rollläden am Controller, den Standort und für die Sonne eine Wetterstation oder Vorhersage mit Sonneneinstrahlung

---

## 1. Hausseiten anlegen

**Menü:** Klima → Hausseiten

Eine Hausseite ist eine Außenwand mit ihrer Himmelsrichtung. Klicke auf **Hausseite hinzufügen**.

| Feld | Beispiel |
|---|---|
| Name der Hausseite | Süd |
| Himmelsrichtung | Süden (S) |
| Rollläden | Rollladen Wohnzimmer |
| Schließen auf (%) | 80 |
| Schließen ab (W/m²) | 250 |
| Öffnen unter (W/m²) | 150 |
| Schließen nach (Minuten) | 10 |

Dann **Hausseiten speichern**.

![Formular einer Hausseite Süd mit Himmelsrichtung, Rollläden und Schwellen](bilder/beschattung-1.png)

**Optional:** **Nur wenn es warm ist**, **Nicht bei Sturmwarnung**, Lamellen, **Als Markise fahren**.

## 2. Automatisch fahren

Unten unter **Erzeugte Regeln** stehen pro Hausseite eine Regel zum Schließen und eine zum Öffnen. Unter **Sonne an der Wand jetzt** siehst du, was gerade gemessen wird.

Passt alles, hake **Automatisch fahren** bei der Hausseite an.

![Erzeugte Regeln der Hausseite Süd und der Haken Automatisch fahren](bilder/beschattung-2.png)

Gut zu wissen: Die Regeln reagieren auf den **Wechsel**. Wird das Schließen gerade durch eine Sturmwarnung verhindert, holt es der Controller beim Ende des Sturms nicht nach.

## 3. Sonnenschutz pro Raum (freiwillig)

**Menü:** Klima → Sonnenschutz

Diese Seite bewertet je Raum, wie viel Schutz gerade nötig ist: **Keine**, **Sonne nutzen**, **Leicht**, **Mittel** oder **Voll**. Sie fährt selbst nichts.

1. **Raum / Bereich hinzufügen**.
2. Hausseite und Raumthermostat (oder einen eigenen Temperaturfühler) wählen, **Zu warm ab (°C)** eintragen, **Bereich speichern**.
3. Mit **Diesen Bereich simulieren** Werte durchspielen.
4. Erst wenn es passt: **Startregeln anlegen**. Sie stehen ausgeschaltet unter [Regeln](regeln.md) in „Sonne & Lüften“.

![Sonnenschutz für den Wintergarten mit den aktuellen Werten](bilder/beschattung-3.png)

> ⚠️ Nimm für denselben Rollladen **entweder** die Hausseiten-Regeln **oder** die Sonnenschutz-Regeln. Sonst arbeiten sie gegeneinander.

## 4. Lüften

**Menü:** Klima → Lüften

Für motorisierte Fenster, die der Controller wie Rollläden fährt. Die Seite sagt, ob und wie weit zur Kühlung geöffnet werden soll. Die Seite selbst öffnet nichts.

| Feld | Beispiel |
|---|---|
| Temperaturfühler im Raum | Thermostat Wintergarten |
| Lüften ab (°C) | 25 |
| Regenmelder | dein Regensensor |
| Anwesenheit | Schalter „Jemand zuhause“ oder ein Anwesenheitsmelder |

![Lüftung für den Wintergarten, gesperrt weil die Anwesenheit unbekannt ist](bilder/beschattung-4.png)

Zwei wichtige Punkte:

- **Ohne Angabe zur Anwesenheit bleibt alles zu.**
- **Ohne Regenmelder wird Regen nicht beachtet.** Die Fenster können bei Regen offen bleiben.

Auch hier sind die Startregeln erst einmal ausgeschaltet.

## 5. Warnungen

**Menü:** Klima → Warnungen

| Warnung | Voreinstellung |
|---|---|
| Hitzewarnung | über 28 °C |
| Frostwarnung | bei -1 °C oder kälter und feuchter Luft (ab 90 %) |
| Sturmwarnung | mittlerer Wind ab 35 km/h aus der Wetterseite, sonst 50 km/h, oder eine Böe ab 90 km/h |
| Veraltete Wetterdaten | die Wetterquelle liefert nichts mehr |

Zu jeder Warnung: **Warnung einschalten**, Werte anpassen, speichern. Mit **Mit einem Wert testen** → **Prüfen** siehst du, ob sie auslösen würde.

![Einstellungen der Sturmwarnung](bilder/beschattung-5.png)

Eine Warnung schaltet **nichts** im Haus. Soll bei Sturm etwas passieren, nimm die Warnung als Auslöser einer [Regel](regeln.md). Soll nur das Handy klingeln, hake **Mitteilung senden, wenn die Warnung auslöst** an.

> ⚠️ Ohne Gewähr. Das ersetzt **keine** amtliche Unwetterwarnung.

Die Sturmwarnung schaltet sich ohne Winddaten sicherheitshalber **ein**.

## Im Alltag

| Du willst … | So geht es |
|---|---|
| die Beschattung abstellen | **Automatisch fahren** abhaken |
| sehen, warum nichts fährt | [Regeln](regeln.md) → Reiter **Protokoll** |
| eine Warnung stumm machen | **Warnung zurücksetzen** |
| nach Handbedienung Ruhe haben | nichts tun, der Rollladen ist [zwei Stunden pausiert](regeln.md#9-von-hand-geschaltet-pause) |

## Häufige Fragen

<details><summary><b>Die Sonne scheint, aber der Rollladen bleibt oben</b></summary>

Prüfe: **Automatisch fahren** angehakt? Zeigt **Sonne an der Wand jetzt** einen Wert über der Schwelle? War er schon beim Einschalten darüber, fährt er erst beim nächsten Überschreiten.
</details>

<details><summary><b>Ich will eine erzeugte Regel ändern</b></summary>

In der Regelliste **Umwandeln**. Danach ändert die Beschattung sie nicht mehr.
</details>

<details><summary><b>Die Lüftung steht immer auf „Gesperrt“</b></summary>

Meist fehlt die Angabe zur Anwesenheit. Der Text darunter nennt den Grund.
</details>

---

◀ [Heizung](heizung.md)  ·  [Regeln](regeln.md) ▶
