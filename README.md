# SevDesk ERP

Lokale Desktop-Anwendung (Windows, macOS, Linux), die SevDesk um fehlende ERP-Funktionen
erweitert. SevDesk bleibt die Buchhaltung; die App ergänzt den **Einkauf**:

- Lieferanten und Artikel aus SevDesk übernehmen (neue werden auch in SevDesk angelegt)
- Alle SevDesk-Kontakte (Kunden, Lieferanten, Partner, Interessenten …) mit Reitern je Kategorie ansehen und neue direkt in SevDesk anlegen
- Bestellungen anlegen, als PDF erzeugen und auslösen
- Wareneingang buchen (auch Teillieferungen), Lagerbestand fortschreiben
- Bestand als Delta an SevDesk übertragen (Abgänge durch SevDesk-Rechnungen bleiben erhalten)
- Lieferantenrechnungen erfassen und als Ausgabe-Beleg mit PDF an SevDesk übertragen
- Mindestbestand je Artikel mit Hinweis in der Übersicht
- Artikel ohne Lager (z. B. Dienstleistungen) per Haken ausblenden: bleiben mit SevDesk verbunden, erscheinen aber nicht in Lager und Bestellungen
- Lizenzierung mit offline geprüften Lizenzschlüsseln, 30 Tage Testphase

Das fachliche Konzept steht in [docs/KONZEPT.md](docs/KONZEPT.md).

## Entwicklung

Voraussetzung: Node.js 22 oder neuer.

```bash
npm install
npm test          # Tests (mit nachgebauter SevDesk-API, kein Konto nötig)
npm run typecheck
npm start         # App starten
```

Datenbank und Belege liegen standardmäßig im Benutzerordner (Windows: `%APPDATA%\SevDesk ERP`).
Ein anderer Ort lässt sich in der App unter **Einstellungen › Datenordner verlegen …** wählen
(Verweisdatei `datenordner.json` im Standardordner). Für Entwickler hat die Umgebungsvariable
`ERP_DATA_DIR` Vorrang. Dateipfade (Belege, Angebote, Logo) stehen relativ zum Datenordner in der
Datenbank; ältere absolute Pfade stellt die App beim Start um.

Projektaufbau:

| Ordner | Inhalt |
|---|---|
| `src/core` | Fachlogik ohne Electron: Datenbank, Einkauf, Sync, PDF, Lizenz, SevDesk-Client |
| `src/core/sevdesk/client.ts` | **einzige** Stelle mit SevDesk-API-Aufrufen |
| `src/main` | Electron-Hauptprozess und Preload (IPC-Brücke) |
| `src/renderer` | Oberfläche (HTML/CSS/TypeScript ohne Framework): `views/` je Bereich, `ui/` Bausteine |
| `tests` | Vitest-Tests, `fakeSevdesk.ts` simuliert die API |

Ausführlich für Entwickler (Architektur, neue Funktionen, Debuggen): [docs/ENTWICKLUNG.md](docs/ENTWICKLUNG.md).

## Erste Schritte in der App

1. **Einstellungen › Verbindung zu SevDesk:** API-Token eintragen (SevDesk › Einstellungen ›
   Benutzer) und „Speichern & Verbindung testen“. Lieferanten und Artikel werden übernommen.
2. **Einstellungen › Buchhaltung:** ID des Buchungskontos für Wareneinkauf eintragen.
   Ohne diese ID können Lieferantenrechnungen nicht als Beleg übertragen werden.
3. **Firmendaten** für den Kopf der Bestell-PDFs eintragen.
4. **Bestellungen › Neue Bestellung.**

## Fehlersuche und Datensicherung

- **Log:** `<Datenordner>/logs/erp.log` (rotiert bei 5 MB, 5 Dateien). Token, Passwörter und Lizenzschlüssel werden geschwärzt.
- **Debug-Modus:** Start mit `--debug` oder Umgebungsvariable `ERP_DEBUG=1` – ausführliches Log (jeder Aufruf, jede SevDesk-Anfrage mit Dauer) und Entwicklerwerkzeuge. `Strg+Umschalt+I` öffnet die Entwicklerwerkzeuge jederzeit.
- **Diagnosebericht:** Einstellungen › Datensicherung & Support › „Diagnosebericht speichern“. Enthält Versionen, Schema, Lizenzstatus, Zählerstände, Warteschlange, letzte Ereignisse und Logzeilen – keine Geschäftsdaten, keine Geheimnisse.
- **Sicherungen:** `<Datenordner>/sicherungen` (oder eigener Ordner), täglich beim Start, vor jeder Migration und auf Knopfdruck; die letzten 30 bleiben. Wiederherstellen sichert vorher den aktuellen Stand und startet die App neu. Enthält die Sicherung noch offene Übertragungen, bleibt die Übertragung zu SevDesk angehalten, bis sie unter „Synchronisation“ freigegeben oder verworfen werden (sonst könnten z. B. Bestandsänderungen doppelt gebucht werden).
- **Neuere Datenbank:** Eine Datenbank aus einer neueren Programmversion wird nicht geöffnet (Schutz vor Beschädigung beim Zurückspringen auf eine alte Version).

## Lizenzen (Hersteller)

```bash
npm run license:keys                                  # einmalig: Schlüsselpaar erzeugen
npm run license:issue -- "Kunde GmbH" 2027-12-31      # befristete Lizenz
npm run license:issue -- "Kunde GmbH"                 # unbefristete Lizenz
```

`license:keys` schreibt den öffentlichen Schlüssel nach `src/core/license-public-key.ts`
(wird committet) und den privaten nach `license-private-key.pem` (**nie committen, sicher
sichern** – ohne ihn können keine Lizenzen mehr ausgestellt werden).

## Installation für Anwender

Anleitung ohne Entwicklerwerkzeuge (Installieren, Umzug auf neuen Rechner, Sicherung):
[docs/ANLEITUNG-BUERO.md](docs/ANLEITUNG-BUERO.md).

## Installer bauen

Der Windows-Installer `SevDesk-ERP-Setup-<Version>.exe` entsteht automatisch auf GitHub
(Workflow „Windows-Installer“, Windows-Rechner mit fertig kompiliertem better-sqlite3 und Selbsttest
des gepackten Programms):

- bei jedem Pull Request und über **Actions › Windows-Installer › Run workflow**: Download unter
  „Artifacts“ des Laufs,
- bei einem Tag `v*`: als GitHub-Release. Ablauf: `version` in `package.json` erhöhen, mergen,
  dann `git tag v0.2.0 && git push origin v0.2.0`.

Lokal: `npm run dist:win` (auf Windows) bzw. `npm run dist` für das eigene System; Ergebnis in
`release/`. Der Installer braucht keine Adminrechte (Installation je Benutzer), legt Desktop- und
Startmenü-Verknüpfung an und lässt die Daten bei Update und Deinstallation unangetastet.
Signierung unter Windows: Der Workflow signiert über Azure Artifact Signing, sobald die
Zugangsdaten hinterlegt sind, siehe [docs/SIGNIEREN.md](docs/SIGNIEREN.md). Ohne sie zeigt Windows
SmartScreen „Unbekannter Herausgeber“. (macOS: Apple Developer ID steht noch aus.)

## Offene Punkte

- Test mit einem echten SevDesk-Konto (Feldnamen stammen aus der API-Dokumentation)
- Code-Signierung für macOS und automatische Updates
- Bestellung direkt per E-Mail versenden
