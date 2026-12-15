[Startseite](../../README.md) › [Anleitung](README.md) › Wallbox

# Wallbox (Sigenergy)

Das Plugin liest deine Sigenergy-Anlage (Solar, Batterie, Netz). Auf Wunsch kann es das Laden an der AC-Wallbox **starten und stoppen**, mehr nicht.

> **Sicher eingestellt:** Die Wallbox-Steuerung ist **aus**, bis du sie erlaubst. Ladestrom oder Betriebsarten werden nie verändert. Start und Stopp sind noch nicht an einer echten Wallbox geprüft.

**Dauer:** etwa 10 Minuten
**Du brauchst:** Modbus TCP am Wechselrichter eingeschaltet (Sigen-App oder Installateur)

---

## 1. Altes Plugin stoppen

Nutzt du schon ein anderes Sigenergy-Plugin, stoppe es zuerst. Der Wechselrichter verträgt nur eine Abfrage zur Zeit.

## 2. Verbindung eintragen

**Menü:** Geräte → Sigenergy (PV und Batterie)

| Feld | Beispiel |
|---|---|
| Adresse des Wechselrichters | 192.168.1.60 |
| Anschluss (Port) | 502 |
| Slave-ID des Wechselrichters | 1 |
| Slave-ID der Wallbox | die Nummer deiner Wallbox (vom Installateur) |

Dann **Speichern**. Oben steht „Verbunden, die Werte werden gelesen.“

![Seite Solar und Batterie mit ausgefüllter Verbindung und Zustand verbunden](bilder/wallbox-1.png)

Schau zuerst nur ein paar Tage zu und vergleiche die Werte mit der Sigen-App.

## 3. Starten und Stoppen erlauben (freiwillig)

Haken **Wallbox starten und stoppen erlauben** setzen und **Speichern**.

![Haken Wallbox starten und stoppen erlauben](bilder/wallbox-2.png)

Teste am Fahrzeug, während du daneben stehst.

**Schutz eingebaut:**

| Regel | Bedeutet |
|---|---|
| mindestens 10 Sekunden | zwischen zwei Befehlen |
| mindestens 5 Minuten | zwischen zwei Starts (Stoppen geht früher) |
| nie für Gäste | die Kachel ist nicht für alle sichtbar |
| KI und Chat | können die Wallbox nicht bedienen |

## Im Alltag

| Du willst … | So geht es |
|---|---|
| Laden vom Handy | Kachel auf einer [App-Seite](app-und-panels.md) anlegen |
| Laden automatisch | eine Regel unter Automatisierung → Regeln |
| Energiewerte sehen | Dashboards → Energie |

![App-Kachel für die Wallbox](bilder/wallbox-3.png)

## Häufige Fragen

<details><summary><b>Ich habe gestartet, aber es steht „aus“</b></summary>

„An“ heißt hier: Es fließt Ladeleistung (über 50 Watt). Ohne angestecktes oder ladebereites Auto bleibt es „aus“.
</details>

<details><summary><b>Ein zweiter Start wird abgelehnt</b></summary>

Warte 5 Minuten seit dem letzten Start.
</details>

<details><summary><b>„Der Wechselrichter ist nicht erreichbar“</b></summary>

Prüfe Adresse, ob Modbus TCP an ist und ob kein anderes Programm gleichzeitig abfragt.
</details>

---

◀ [Anwesenheit](anwesenheit.md)  ·  [Energie und Kosten](energie.md) ▶
