[Startseite](../../README.md) › [Anleitung](README.md) › Sicherungen

# Sicherungen

Das Plugin sichert deine Einstellungen jeden Tag von selbst (03:15 Uhr, 14 Tage aufbewahrt). Du solltest ab und zu eine Sicherung auf deinen Computer herunterladen.

> **Ohne Geheimnisse:** Normale Sicherungen enthalten keine Passwörter und Schlüssel. Du kannst sie sicher aufbewahren, musst diese Angaben aber nach dem Zurückholen neu eingeben.

**Dauer:** 2 Minuten
**Du brauchst:** die Verwaltung im Browser

---

## 1. Jetzt sichern

**Menü:** System → Sicherungen

1. Bei **Jetzt sichern** den Haken **Geheimnisse mit sichern** leer lassen.
2. **Jetzt sichern** drücken.
3. In der Liste bei der neuen Sicherung **Herunterladen**.

![Seite Sicherungen mit Stand, Jetzt sichern und Liste](bilder/backup-1.png)

## 2. Zeitplan prüfen

Karte **Zeitplan**: **Jeden Tag sichern**, **Uhrzeit**, **Geplante Sicherungen aufbewahren (Tage)**, dann **Zeitplan speichern**.

## 3. Kopie auf ein Netzlaufwerk (freiwillig)

Karte **Kopie auf ein Netzlaufwerk**: **Sicherungen auf ein Netzlaufwerk kopieren** anhaken, Server, Freigabe, Benutzername, Passwort und Ordner eintragen, dann **Speichern und testen**. Noch nicht auf echter Hardware vollständig geprüft.

![Karte Kopie auf ein Netzlaufwerk mit dem leeren Formular](bilder/backup-2.png)

## 4. Zurückholen

> **Achtung:** Alles, was du nach dem Vormerken änderst, geht verloren.

1. Nur bei einer Datei von deinem Computer: in der Karte **Stand** **Erweitert** aufklappen, Datei wählen, **Hochladen**.
2. In der Liste **Prüfen**.
3. **Wiederherstellen** und bestätigen.
4. Plugin in HCUweb stoppen und wieder starten.

Das Admin-Passwort bleibt, wie es gerade ist.

| Danach neu einrichten (ohne Geheimnisse) |
|---|
| PINs der Personen und Schlösser |
| Passwörter für den Zugang von außen, Face ID, API-Tokens |
| Handy-Mitteilungen |
| Passwörter für Shelly, Netzlaufwerk, E-Mail, Wetter, KI |
| Hue-Kopplung, HTTPS-Zertifikat, Tunnel |

Die Seite zeigt dir nach dem Start, was fehlt.

## Häufige Fragen

<details><summary><b>Sind die Verlaufsdaten dabei?</b></summary>

Bei **Jetzt sichern** ist der Haken **Verlauf mit sichern** gesetzt. Die tägliche Sicherung enthält anfangs keinen Verlauf. Beim Zurückholen zusätzlich **Auch den Verlauf wiederherstellen** anhaken.
</details>

<details><summary><b>Wann brauche ich „Geheimnisse mit sichern“?</b></summary>

Selten. Es braucht das Admin-Passwort. Bewahre so eine Datei wie einen Schlüsselbund auf.
</details>

---

◀ [Siri und Zugang von außen](siri-und-externer-zugang.md)  ·  [Probleme lösen](probleme.md) ▶
