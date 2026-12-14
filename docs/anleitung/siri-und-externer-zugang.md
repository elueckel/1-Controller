[Startseite](../../README.md) › [Anleitung](README.md) › Siri und Zugang von außen

# Siri und Zugang von außen

Mit Siri startest du Szenen per Sprache. Außerdem kannst du die App unterwegs nutzen.

> **Sicher eingestellt:** Der Zugang von außen ist **aus**, Kurzbefehle von außen auch. Gib die Verwaltung (Port 8820) und die Heim-App (Port 8821) **niemals** im Router frei.

**Dauer:** Siri etwa 5 Minuten, Zugang von außen länger
**Du brauchst:** eine Szene-Kachel auf einer [App-Seite](app-und-panels.md) (oder eine Regel mit Webhook)

---

## 1. Siri einrichten (zu Hause)

In der App oben auf **⋯** und dann **Konto**:

1. Unter **API-Tokens** eine Bezeichnung eingeben, Zugriff **Nur Kurzbefehle**, **Token erstellen**.
2. Den Token sofort kopieren. Er wird nur einmal angezeigt.
3. Unter **Siri und Kurzbefehle** die Adresse deiner Szene ansehen und **So richten Sie Siri ein** aufklappen.
4. In Apples App „Kurzbefehle“ den Schritten folgen. Der Name des Kurzbefehls ist dein Siri-Satz.

![Konto in der App mit API-Token und Abschnitt Siri und Kurzbefehle](bilder/siri-und-externer-zugang-1.png)

> TODO (prüfen): Ob Apples Kurzbefehle eine `http://`-Adresse ohne HTTPS annehmen.

**Behandle den Token wie einen Schlüssel.** Mit **Widerrufen** sperrst du ihn.

## 2. Unterwegs: am einfachsten per VPN

Richte das VPN deines Routers ein (zum Beispiel WireGuard auf der FRITZ!Box). Am Handy verbinden und die gleiche Adresse wie zu Hause öffnen. Im Plugin musst du nichts ändern.

Gib VPN-Zugang nur Menschen, denen du vertraust: Darüber ist auch die Verwaltung erreichbar. Lass das Admin-Passwort an.

## 3. Unterwegs ohne VPN (für Fortgeschrittene)

**Menü:** System → Zugang von außen

| Du brauchst | Wo |
|---|---|
| Admin-Passwort | System → Admin-Passwort |
| Zertifikat mit einem Namen (nicht nur IP) | System → HTTPS für die App |
| Passwort pro Person | Personen und App → Personen → **Zugang von außen** → **Passwort erzeugen** |
| Portweiterleitung im Router | nur TCP **9821** |

Dann **Zugang von außen einschalten** und **Speichern und anwenden**. Beim ersten Mal auf einem Handy meldet man sich mit Name und Passwort an, danach mit PIN.

![Seite Zugang von außen mit Zustand und Einstellungen](bilder/siri-und-externer-zugang-2.png)

Statt der Portweiterleitung gibt es auf derselben Seite den **Cloudflare-Tunnel**. Er ist aus. Beachte: Cloudflare kann dabei den gesamten App-Verkehr mitlesen, auch die PIN.

Beide Wege sind noch nicht auf echter Hardware vollständig geprüft.

**Gut zu wissen:**
- Gäste kommen von außen nicht hinein.
- Türen lassen sich von außen nur mit Face ID öffnen.
- Führt eine Regel über einen gespeicherten Wert dazu, dass eine Tür aufgeht, kann der Assistent von außen diesen Wert nicht setzen und die Regeln, die ihn schreiben, nicht ausführen, einschalten oder überspringen. Zeitpläne, die diese Regeln benutzen, siehst du außen nicht. Zu Hause ändert sich nichts.

## 4. Siri von unterwegs (freiwillig)

Nur mit Zugang aus Abschnitt 3. Auf **System → Zugang von außen** den Haken **Kurzbefehle und Tokens von außen erlauben** setzen. Dann legst du **unterwegs** in der App ein neues Token „Nur Kurzbefehle“ an. Tokens von zu Hause gelten außen nicht.

Wer so ein Token hat, kann die Szenen von überall auslösen, bis du es widerrufst. Türen öffnen sie von außen nie.

## Häufige Fragen

<details><summary><b>Kann Siri zu Hause eine Tür öffnen?</b></summary>

Geschützte Türen mit Face ID nie. Eine Szene ohne Face-ID-Schutz, die eine Tür entriegelt, könnte mit deinem Token laufen. Lege so etwas besser nicht an.
</details>

<details><summary><b>Der Zugang von außen ist „nicht aktiv“</b></summary>

Die Seite nennt den Grund, zum Beispiel: Zertifikat fehlt oder Admin-Passwort ist aus.
</details>

---

◀ [Energie und Kosten](energie.md)  ·  [Sicherungen](backup.md) ▶
