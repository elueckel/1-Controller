# 1 Controller

**Ein Plugin für die Homematic IP HCU, das Licht, Heizung, Rollläden, Energie und eine App für die Familie zusammenbringt.** Alles läuft zu Hause auf deiner HCU.

![Die App auf dem Handy](docs/anleitung/bilder/app-und-panels-4.png)

> ⚠️ **Bitte zuerst lesen.** Das Plugin kann echte Geräte schalten, auch Türschlösser, Rollläden und die Heizung. Es wird vom Autor privat entwickelt und erprobt, nicht alle Funktionen sind auf Hardware geprüft. Benutzung auf eigene Verantwortung.

## Was kann es?

- **App für die Familie:** eigene Seiten mit Kacheln, Anmeldung mit PIN oder Face ID, Rollen für Admin, Familie und Gäste
- **Regeln, Szenen und Schnellregeln:** nach Zeit, Sensoren, Tasten oder Siri
- **Licht draußen:** Grundlicht, Bewegungslicht, Nachtruhe, Festbeleuchtung
- **Heizung und Beschattung:** Zeitpläne, Fensterpause, Wetter und Sonne
- **Energie:** PV und Batterie (Sigenergy), Wallbox starten und stoppen, Verlauf, Kosten
- **Weitere Geräte:** Shelly, Philips Hue, Wetterstationen (Ecowitt, Wunderground)
- **Sicherungen** von Hand, regelmäßig oder auf ein Netzlaufwerk

## Sicher voreingestellt

- Heizung, Licht und Energie-Manager starten im **Probelauf**: Es wird nur angezeigt, was geschaltet würde.
- Zugriff von außen, Kurzbefehle von außen und die KI sind **ausgeschaltet**.
- Die Verwaltung gehört **nie ins Internet**. Schalte dort gleich zu Beginn das Admin-Passwort ein.

## Loslegen

1. [Installation](docs/anleitung/installation.md)
2. [Erste Schritte](docs/anleitung/erste-schritte.md)
3. [App und Seiten einrichten](docs/anleitung/app-und-panels.md)

**Alle Anleitungen:** [Licht](docs/anleitung/licht.md) · [Heizung](docs/anleitung/heizung.md) · [Beschattung](docs/anleitung/beschattung.md) · [Regeln](docs/anleitung/regeln.md) · [Shelly](docs/anleitung/shelly.md) · [Hue](docs/anleitung/hue.md) · [Wallbox](docs/anleitung/wallbox.md) · [Energie und Kosten](docs/anleitung/energie.md) · [Siri und externer Zugang](docs/anleitung/siri-und-externer-zugang.md) · [Sicherung](docs/anleitung/backup.md) · [Häufige Probleme](docs/anleitung/probleme.md)

## Für Entwickler

[Technischer Überblick](docs/technik.md) (englisch) · [Architektur](docs/architecture.md) · [Abläufe](docs/flows.md) · [Rechte](docs/permissions.md) · [Module](docs/modules.md) · [Änderungen](CHANGELOG.md)

## Lizenz und Hinweise

[Polyform Noncommercial 1.0.0](LICENSE): private und nicht kommerzielle Nutzung ist erlaubt.

Homematic IP ist eine Marke der eQ-3 AG. Dieses Projekt ist nicht mit eQ-3 verbunden. Plugin-Kennung, Image, Paket und Datenbank heißen aus technischen Gründen weiter `advanced-controller`.

---

**In English:** 1 Controller is a plugin for the Homematic IP HCU that combines a family app, rules, outdoor lighting, heating, shading and energy features (PV, battery, wallbox). The user guides are currently German only; see the [technical overview](docs/technik.md) for details in English.

Sponsere by: Market Evidence (https://market-evidence.com) & Sales Art and Science (https://sales-art-and-science.com)
