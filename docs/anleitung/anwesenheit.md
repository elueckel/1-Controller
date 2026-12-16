[Startseite](../../README.md) › [Anleitung](README.md) › Anwesenheit

# Anwesenheit über die Fritzbox

Der Controller kann in deiner **Fritzbox** nachsehen, welche Geräte gerade im WLAN sind. Ist das Handy einer Person da, gilt die Person als zuhause. Daraus entstehen Werte, die du in Regeln, Heizung und Lüftung verwenden kannst.

> **Wichtig:** Anwesenheit **schließt nie eine Tür auf**. Eine MAC-Adresse lässt sich fälschen. Eine Regel, die Anwesenheit prüft und ein Schloss öffnet, wird nicht gespeichert, und läuft sie auf Umwegen doch an, wird sie übersprungen. Zuschließen darf sie.

**Dauer:** etwa 10 Minuten
**Du brauchst:** eine Fritzbox im Heimnetz und das Handy jeder Person, die erfasst werden soll
**Stand:** Noch nicht an einer echten Fritzbox ausprobiert. Teste zuerst mit „Verbindung testen“.

---

## 1. Benutzer in der Fritzbox anlegen

Lege in der Fritzbox einen eigenen Benutzer für den Controller an (System → Fritz!Box-Benutzer). Er braucht nur das Recht **Fritz!Box Einstellungen** (Zugriff für Anwendungen). Nimm ein langes Passwort, es wird nur hier gebraucht.

## 2. Verbindung im Controller einrichten

1. Öffne in der Verwaltung **Geräte → Fritzbox (Anwesenheit)**.
2. Trage die **Adresse** der Fritzbox ein (meist `192.168.178.1` oder `fritz.box`), den **Port** lässt du auf 49000.
3. Trage **Benutzer** und **Passwort** ein und speichere.
4. Drücke **Verbindung testen**. Du siehst, ob die Fritzbox antwortet und wie viele Geräte sie kennt.
5. Schalte die Anwesenheit ein.

Die **Abwesenheitsverzögerung** (Standard 20 Minuten) bestimmt, wie lange ein Handy fehlen muss, bis die Person als weg gilt. Handys schalten das WLAN im Ruhezustand oft kurz ab, darum ist eine Verzögerung sinnvoll. Ankommen zählt sofort.

## 3. Handys den Personen zuordnen

1. Öffne **Personen und App → Personen**.
2. Klappe bei der Person **Geräte für Anwesenheit** auf.
3. Wähle unter **Von der Fritzbox gesehen** das Handy aus der Liste, oder tippe die **MAC-Adresse** ein, und drücke **Hinzufügen**. Bis zu 5 Geräte je Person sind möglich.
4. Alternativ ordnest du ein Gerät über seinen **Gerätenamen** zu: wähle das Handy in der Liste und drücke **Per Name hinzufügen**, oder tippe den Namen unter **Oder Gerätenamen eingeben** ein (bis zu 5 Namen). Der Name muss genau dem Namen in der Fritzbox entsprechen (Groß- und Kleinschreibung egal). Er gehört nur einer Person. Tragen mehrere Geräte denselben Namen, zählt jedes davon.

**Tipp:** Stelle am Handy für das Heim-WLAN die **private WLAN-Adresse auf „fest“** (iPhone: WLAN → Netzwerk → Private WLAN-Adresse → Fest). Sonst wechselt die Adresse und die Person gilt plötzlich als weg. Wechselt sie trotzdem, ordne das Handy per Gerätename zu und gib ihm in der Fritzbox einen eindeutigen Namen (nicht nur „iPhone“). Benennst du das Gerät später um, musst du den Namen hier anpassen. Beachte: Ein Name lässt sich von jedem Gerät im Netz nachahmen. Verlass dich für „alle weg → abschließen“ lieber auf die MAC-Adresse.

## 4. Wo die Anwesenheit verwendet wird

Pro Person mit zugeordnetem Gerät und einmal für alle entstehen diese Werte:

| Wert | Bedeutung |
|---|---|
| **Anna zuhause** (je Person) | Ja, wenn eines ihrer Geräte im WLAN ist |
| **Jemand zuhause** | Ja, wenn mindestens eine Person da ist. Nein nur, wenn **alle** sicher weg sind |

Sie erscheinen wie jedes andere Gerät in der Geräteliste (Verwaltung → Geräte). Daran hängt alles Weitere:

- **Regeln:** Wähle den Wert als Gerät beim Auslöser (WENN) oder bei der Bedingung (NUR WENN), zum Beispiel „WENN *Jemand zuhause* wird *Nein*, dann Rollläden schließen und Licht ausschalten“ oder „NUR WENN *Anna zuhause* ist *Ja*“. Mit einer Wartezeit am Auslöser vermeidest du, dass ein kurzes Wegbleiben sofort etwas auslöst. Siehe [Regeln](regeln.md).
- **Heizung:** In einer Heizzone wählst du den Wert als **Anwesenheit**. Ist niemand da, wird auf Sparbetrieb gestellt. Siehe [Heizung](heizung.md).
- **Lüften:** In einem Lüftungsbereich wählst du ihn als Anwesenheit. Ist niemand da oder unbekannt, werden Fenster geschlossen. Siehe [Beschattung](beschattung.md).

## 4a. Gruppen, Wartezeit je Person und Meldung

- **Gruppen:** Auf der Seite **Anwesenheit** legst du unter **Gruppen** zum Beispiel „Kinder“ an und hakst die Mitglieder an (bis zu 10 Gruppen, bis zu 20 Mitglieder, auch Gäste). Daraus entsteht ein Wert **Kinder zuhause**: Ja, sobald ein Mitglied da ist, Nein erst, wenn **alle** sicher weg sind, sonst unbekannt. Löschst du eine Gruppe, die eine Regel benutzt, wird nichts blockiert: die Regel feuert dann einfach nie mehr.
- **Wartezeit je Person:** Bei der Person (Geräte für Anwesenheit) kannst du eine eigene **Abwesend nach**-Zeit von 5 bis 240 Minuten eintragen. Leer gilt die Zeit der Seite Anwesenheit.
- **Meldung:** Antwortet die Fritzbox länger als **Melden, wenn die Fritzbox nicht antwortet** (Standard 15 Minuten, 0 = aus), erscheint unter Warnungen ein Eintrag (nur für Admins) und Abonnenten bekommen einmal je Ausfall eine Mitteilung. Unabhängig davon steht auf der Übersicht unter „braucht Aufmerksamkeit“ eine Zeile, solange die Fritzbox nicht gelesen werden kann, auch bei 0 Minuten.
- **Speichern:** Speicherst du Einstellungen, die die Verbindung nicht ändern (zum Beispiel nur die Meldezeit), beginnt die Wartezeit nicht von vorn und die Ausfall-Zählung läuft weiter. Ein Neustart oder eine geänderte Verbindung (Adresse, Port, Benutzer, Passwort, ein- oder ausschalten) startet beides neu.

## 5. Wenn die Fritzbox nicht antwortet

Ist die Fritzbox nicht erreichbar, wird der Zustand **unbekannt**, nie „alle weg“. Der letzte Wert bleibt stehen und ist als nicht verfügbar markiert. Dann gilt:

- Auslöser feuern nicht, und eine Bedingung auf diesen Wert ist nicht erfüllt.
- Die Heizung bleibt im Komfortbetrieb, die Lüftung schließt.
- Nach einem Neustart des Controllers dauert es einen Moment, bis der erste Wert da ist. Dieser erste Wert löst keine Mitteilungen aus.

## Datenschutz

Anwesenheit steht nicht auf Kacheln und nicht in der Handy-App und wird nicht aufgezeichnet, es gibt also keinen Verlauf, wer wann da war. In der Verwaltung erscheinen die Werte mit den Namen der Personen, auch im Regel-Protokoll.

## Anwesenheit in der HCU anlegen (Datenschutz)

Auf der Anwesenheits-Seite können Sie Personen und Gruppen der HCU melden (ausgeschaltet, bis Sie es einschalten). Jede erscheint als Schalter, der nur anzeigt (an = zuhause). Wer die Homematic IP App nutzt, sieht dann, wer zuhause ist; wählen Sie deshalb nur, was alle dort Berechtigten sehen dürfen.

Abschalten beendet nur die Meldungen; ein angelegtes Gerät und doppelte Geräte aus alten Plugins löschen Sie selbst in der App.

---

◀ [Hue](hue.md)  ·  [Wallbox](wallbox.md) ▶
