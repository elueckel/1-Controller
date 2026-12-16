[Startseite](../../README.md) › [Anleitung](README.md) › Energie

# Energie und Kosten

Du siehst, was deine Solaranlage liefert, was die Batterie macht, was du verbrauchst und was das kostet.

> **Keine Sorge beim Ausprobieren:** Aufzeichnung und Auswertung lesen nur. Schalten kann allein der **Energiemanager**, und der startet im **Probelauf**.

**Dauer:** etwa 15 Minuten
**Du brauchst:** Werte vom Wechselrichter (siehe [Wallbox](wallbox.md), Verbindung eintragen) oder andere Geräte mit Messung

---

## 1. Werte festlegen und aufzeichnen

**Menü:** Mein Haus → Zähler und Aufzeichnung → Reiter **Energie in der App**

Hier wählst du, welcher Messwert **Solarleistung**, **Hausverbrauch**, **Netzleistung**, **Batterieleistung** und **Batterieladung** ist. Bei Sigenergy ist das beim ersten Mal schon ausgefüllt. Beim Speichern beginnt die Aufzeichnung.

Unter dem Reiter **Werte** fügst du mit **Wert hinzufügen …** weitere Werte hinzu, zum Beispiel eine Temperatur, und wählst, wie lange sie aufbewahrt werden.

> ⚠️ Stellst du eine **kürzere** Aufbewahrung ein, werden ältere Daten endgültig gelöscht.

Die Auswertung beginnt erst ab der Aufzeichnung. Ältere Werte lassen sich nur importieren (Schritt 3).

## 2. Ansehen

**Menü:** Dashboards → Energie

![Kacheln mit Ersparnis, Eigenverbrauch, Autarkie, Solarleistung, Hausverbrauch, Batterie und Netz](bilder/energie-1.png)

Darunter stehen Energiefluss, Tagesverlauf und Ausblick. Für einzelne Kurven: **Dashboards → Verlauf**, Wert und Zeitraum wählen, **Anzeigen**.

![Verlauf der Solarleistung über 24 Stunden](bilder/energie-2.png)

## 3. Tarife eintragen

**Menü:** Mein Haus → Tarife & Verbraucher

| Feld | Beispiel |
|---|---|
| Bezeichnung | Haushaltsstrom |
| Gültig ab | 01.01.2026 |
| Art | Fester Preis (auch Zeitfenster oder Börsenpreis) |
| Preis (ct/kWh brutto) | 32 |
| Grundpreis | 12,5 € pro Monat |
| Einspeisung | 8 ct |

![Formular mit Strompreis, Grundpreis und Einspeisevergütung](bilder/energie-3.png)

Auf derselben Seite:

- **Verbraucher:** Geräte mit Messung, deren Kosten du einzeln sehen willst.
- **Batterie als Topf:** Die Batterie merkt sich, was ihr Strom gekostet hat.
- **Vergleichstarif:** dieselbe Energie mit einem anderen Tarif gerechnet.
- **Abrechnungszeitraum** und **Auto gegen Benzin**.
- **Alte Daten importieren:** CSV-Datei, zum Beispiel vom Netzbetreiber.
- **Börsenpreis automatisch abrufen:** aus, bis du es einschaltest. Dann wird aus dem Internet geladen.

Unter **Wer sieht die Euro-Werte in der App** legst du fest, wer Preise sieht. Gäste nie.

## 4. Kosten ansehen

**Menü:** Dashboards → Kosten

Monat oder Jahr, mit Überschussrechnung, Ersparnis und Hochrechnung. Kosten einzelner Geräte: **Dashboards → Kosten & Ertrag**.

![Kostenübersicht eines Monats mit Überschussrechnung und Ersparnis](bilder/energie-4.png)

## 5. Energiemanager (freiwillig)

**Menü:** Automatisierung → Energiemanager

Er zeigt für 36 Stunden, wann Strom übrig oder günstig ist. Zum Lernen des Verbrauchs braucht er mindestens 7 Tage Aufzeichnung.

1. Unter **Verbraucher und Priorität** wählen. Oben bekommt Überschuss zuerst.
2. Je Verbraucher den Modus: **Aus**, **Nur melden** oder **Automatisch**.
3. Eine Weile im **Probelauf** lassen und die Entscheidungen lesen.
4. Erst dann **Aktivieren** und die Rückfrage bestätigen.

![Energiemanager mit Plan für 36 Stunden im Probelauf](bilder/energie-5.png)

Die Batterie wird nur **gelesen**, nie gesteuert. Meldungen sind alle aus, bis du sie einschaltest.

> ⚠️ Der Energiemanager ist noch nicht an echter Hardware geprüft.

## 6. Bericht per E-Mail

**Menü:** Dashboards → Berichte per E-Mail

1. Zuerst den Mailserver unter **Personen und App → E-Mail und ntfy** einrichten.
2. **Empfängeradresse** eintragen, **Tagesübersicht** oder **Wochenübersicht** anhaken, **Berichte verschicken** anhaken, **Speichern**.
3. **Tagesübersicht jetzt testen**.

Mit **Vorschau** siehst du den Inhalt, ohne etwas zu senden.

## Im Alltag

| Du willst … | So geht es |
|---|---|
| wissen, ob sich die Waschmaschine jetzt lohnt | **Dashboards → Energie**, Hinweis unter dem Energiefluss |
| den Monat abrechnen | **Dashboards → Kosten** |
| nach einem Preiswechsel | **Zeitraum hinzufügen** mit neuem Startdatum |
| eine Kurve vergleichen | **Dashboards → Verlauf**, zweiten Wert wählen |

## Häufige Fragen

<details><summary><b>Die Kosten sind leer oder null</b></summary>

Es fehlt ein Tarif, oder die Aufzeichnung ist noch ganz neu. Prüfe auch, ob der Tarif vor dem ausgewerteten Zeitraum beginnt.
</details>

<details><summary><b>Ein Wert fehlt im Verlauf</b></summary>

Er erscheint erst, wenn er aufgezeichnet wird: **Zähler und Aufzeichnung**.
</details>

<details><summary><b>Der Manager schaltet nicht</b></summary>

Steht er auf **Probelauf**? Steht der Verbraucher auf **Automatisch** und hat er einen zugehörigen Schalter? Regeln und Handschaltungen haben Vorrang.
</details>

## Sigenergy in der HCU anlegen

Auf der Sigenergy-Seite können Sie die Anlage der HCU als Plugin-Geräte melden (ausgeschaltet, bis Sie es einschalten). Gemeldet werden nur Messwerte: PV, Batterie, Netz und Haus. Wallbox, Ladestrom und Betriebsmodus lassen sich aus der HCU nicht steuern.

Die Geräte erscheinen in der Homematic IP App und werden erst nach Ihrer Bestätigung übernommen. Abschalten beendet nur die Meldungen; ein angelegtes Gerät und doppelte Geräte aus alten Plugins (Advanced Shelly, Sigenergy) löschen Sie selbst in der App.

---

◀ [Wallbox](wallbox.md)  ·  [Siri und Zugang von außen](siri-und-externer-zugang.md) ▶
