# SevDesk ERP – Anleitung für das Büro

Diese Anleitung braucht keine Programmierkenntnisse. Sie beschreibt drei Dinge:
das Programm installieren, auf einen neuen Rechner umziehen und Daten sichern.

---

## 1. Installieren (oder aktualisieren)

1. Die Datei **`SevDesk-ERP-Setup-<Version>.exe`** besorgen (vom Chef, vom Netzlaufwerk oder per Mail).
2. Doppelklicken.
   - Erscheint „Der Computer wurde durch Windows geschützt“: auf **Weitere Informationen** und dann
     **Trotzdem ausführen** klicken. (Kann bei unsignierten oder ganz neuen Versionen vorkommen.)
3. Den Schritten folgen. Administratorrechte sind nicht nötig.
4. Auf dem Desktop und im Startmenü erscheint **SevDesk ERP**.

**Update:** Einfach die neue Setup-Datei genauso installieren. Alle Daten bleiben erhalten; die App
legt vor jeder Datenbankänderung automatisch eine Sicherung an.

---

## 2. Auf einen neuen Rechner umziehen

### Auf dem alten Rechner

1. SevDesk ERP öffnen › **Einstellungen** › Abschnitt **Datenordner, Umzug & Sicherung**.
2. **Umzugspaket erstellen …** klicken und speichern (Vorschlag: Desktop).
   Es entsteht **eine** Datei `SevDesk-ERP-Umzug_<Datum>.erpumzug` mit allen Daten, Belegen,
   Angeboten, Auftragsbestätigungen und dem Logo.
3. Die Datei auf einen USB-Stick oder ins Netzlaufwerk kopieren.
4. **Ab jetzt auf dem alten Rechner nicht mehr arbeiten**, sonst gibt es zwei verschiedene Datenstände.

### Auf dem neuen Rechner

1. SevDesk ERP installieren (siehe Abschnitt 1).
2. Starten. Die App fragt: *„Haben Sie SevDesk ERP schon auf einem anderen Rechner benutzt?“*
3. **Daten vom alten Rechner übernehmen …** wählen und das Umzugspaket auswählen.
4. Nach der Meldung „Daten übernommen“: **Einstellungen** öffnen und
   - den **SevDesk-API-Token** neu eintragen (SevDesk › Einstellungen › Benutzer › API-Token),
   - falls Bestellungen per Mail verschickt werden: das **SMTP-Passwort** neu eintragen.

   Token und Passwort sind aus Sicherheitsgründen an den alten Rechner gebunden und wandern nicht mit.

Die Frage beim ersten Start verpasst? Kein Problem: **Einstellungen** › **Sicherung oder
Umzugspaket einspielen …** und das Umzugspaket wählen.

---

## 3. Datensicherung

- Die App sichert die Datenbank **automatisch jeden Tag** beim Start und **vor jedem Update**.
  Die letzten 30 Sicherungen bleiben erhalten.
- Unter **Einstellungen › Sicherungen** steht bei jeder Sicherung, **was drin ist**
  (z. B. „12 Bestellungen, 3 Projekte, 340 Kontakte“). Rot markiert sind Sicherungen mit deutlich
  weniger Daten als jetzt – die will man fast nie einspielen.
- **Anderen Ordner wählen …** legt die Sicherungen z. B. auf das NAS. Empfohlen, damit bei einem
  Festplattenschaden nicht alles weg ist.
- Für einen kompletten Stand mit allen PDFs zusätzlich ab und zu ein **Umzugspaket** erstellen und
  auf dem NAS ablegen.

### Wiederherstellen

1. **Einstellungen › Sicherungen** › bei der gewünschten Sicherung **Wiederherstellen**
   (oder **Sicherung oder Umzugspaket einspielen …** für eine Datei).
2. Die App zeigt den aktuellen Stand und den Inhalt der Sicherung nebeneinander. Bei einer deutlich
   leereren Sicherung warnt sie extra; dann ist **Abbrechen** vorausgewählt.
3. Der aktuelle Stand wird vorher selbst gesichert. Die App startet neu.

---

## 4. Wo liegen die Daten?

**Einstellungen › Datenordner** zeigt den Ordner und öffnet ihn mit **Ordner öffnen**.
Standard ist `C:\Users\<Name>\AppData\Roaming\SevDesk ERP`.

**Datenordner verlegen …** kopiert alles in einen anderen Ordner (z. B. `C:\Opt\ERP\Daten`) und
arbeitet künftig dort. Liegen im gewählten Ordner schon Daten, fragt die App, ob sie diese benutzen
soll, und zeigt, was drin ist. Der alte Ordner bleibt als Kopie liegen. Liegt der alte Ordner am
Standardort, darin die Datei `datenordner.json` nicht löschen: sie merkt sich den neuen Ort.
Ist der gewählte Ordner beim Start nicht erreichbar (z. B. Netzlaufwerk getrennt), meldet die App das,
statt mit leeren Daten zu starten.

Die Datenbank (`erp.sqlite`) nicht von Hand kopieren, solange die App läuft. Für Umzug und
Sicherung immer die Knöpfe in der App benutzen.

---

## Wenn etwas nicht klappt

**Einstellungen › Support › Diagnosebericht speichern** und die Datei an den Support schicken.
Sie enthält keine Passwörter und keine Geschäftsdaten.
