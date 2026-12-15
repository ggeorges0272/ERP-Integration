# Entwicklerhandbuch

Dieses Dokument richtet sich an Entwickler, die Fehler beheben, die App debuggen oder neue
Funktionen einbauen. Fachliche Grundlagen stehen in [KONZEPT.md](KONZEPT.md), Regeln für Reviews
in [AGENTS.md](../AGENTS.md).

## Schnellstart

```bash
npm install
npm test            # Vitest, mit nachgebauter SevDesk-API (kein Konto nötig)
npm run typecheck   # Kern, Hauptprozess und Oberfläche
npm start           # bauen und App starten
npm start -- --debug      # mit ausführlichem Log und Entwicklerwerkzeugen
```

Unter Windows in der PowerShell `npm.cmd` statt `npm` verwenden (Ausführungsrichtlinie).
`ERP_DATA_DIR` legt den Datenordner fest (hat Vorrang vor „Datenordner verlegen“ in der App),
`ERP_DEBUG=1` schaltet den Debug-Modus ein. Neue Dateien im Datenordner immer mit `toStoredPath`
speichern und mit `resolveDataFile` lesen (`src/core/files.ts`), nie absolute Pfade in die Datenbank.
Neue Unterordner in `DATA_SUBDIRS` eintragen, damit Umzugspaket und Pfadumstellung sie kennen.

## Architektur in drei Schichten

```
Oberfläche (src/renderer) ──window.erp──▶ Hauptprozess (src/main) ──▶ Kern (src/core) ──▶ Adapter (src/core/accounting) ──▶ SevDesk-API
   kein Node-Zugriff          IPC          Fenster, Dialoge, Dateien    Fachlogik, SQLite    je Buchhaltungsprogramm        nur über client.ts
```

| Schicht | Ordner | Aufgabe | Test |
|---|---|---|---|
| Kern | `src/core` | Fachlogik ohne Electron: Datenbank, Einkauf, Lager, Projekte, Zeiterfassung, Sync, PDF, Lizenz | Vitest (`tests/`) |
| Hauptprozess | `src/main` | Fenster, native Dialoge, Logger, Sicherungen, IPC-Freigabe | manuell |
| Oberfläche | `src/renderer` | HTML/CSS/TypeScript ohne Framework | manuell, `npm run typecheck` |

Grundsatz: **Alles, was sich ohne Electron testen lässt, gehört in `src/core`.** Der Hauptprozess
reicht nur durch und kümmert sich um Betriebssystem-Dinge.

### Kern (`src/core`)

| Datei | Inhalt |
|---|---|
| `db.ts` | SQLite öffnen, Migrationen (nur anhängen!), Einstellungen (`getSetting`/`setSetting`), Ereignisprotokoll |
| `service.ts` | `ErpService`: Fassade für die Oberfläche; `IPC_METHODS` = Liste der erlaubten Aufrufe |
| `masterdata.ts` | Lieferanten, Artikel, Kontakte (lokale Sicht auf SevDesk-Stammdaten) |
| `purchasing.ts` | Bestellungen, Wareneingang, Lagerbewegungen, Lieferantenrechnungen |
| `deliveryNotes.ts` | Lieferscheine an Kunden (Lagerabgang) |
| `projects.ts` | Projekte und Nachkalkulation |
| `timesheets.ts` | Mitarbeiter und Zeiterfassung |
| `schedule.ts` | Liefertermine und Auftragsbestätigungen |
| `outbox.ts` | Warteschlange aller Änderungen Richtung SevDesk |
| `accounting/` | Zwischenschicht zum Buchhaltungsprogramm: `connector.ts` (Schnittstelle), `sevdesk.ts` (Adapter), `index.ts` (`createConnector`) |
| `sync.ts` | SevDesk-Abgleich: `pushToSevdesk` (Outbox abarbeiten), `pullFromSevdesk` (Stammdaten holen); aufgerufen vom SevDesk-Adapter |
| `sevdesk/client.ts` | **einzige** Stelle mit HTTP-Aufrufen an SevDesk |
| `pdf.ts`, `quoteParser.ts`, `mail.ts` | Bestell-/Lieferschein-PDF, Angebote auslesen, Mailversand |
| `license.ts` | Lizenzprüfung (Ed25519-signierte Schlüssel) |
| `logger.ts`, `backup.ts`, `diagnostics.ts` | Log mit Rotation, Datensicherung, Diagnosebericht |
| `files.ts` | Dateipfade relativ zum Datenordner speichern (`toStoredPath`) und auflösen (`resolveDataFile`); alte absolute Pfade umstellen |
| `movePackage.ts` | Umzugspaket (DB + Dateien in einer SQLite-Datei `.erpumzug`), Inhaltsangabe von Sicherungen, Schutz vor leerem Stand (`losesData`) |
| `dataDir.ts` | Wahl des Datenordners (ERP_DATA_DIR › Verweisdatei › Standard), Datenordner verlegen |

### Oberfläche (`src/renderer`)

Native ES-Module, ohne Bundler. Imports immer mit Endung `.js` schreiben (TypeScript übersetzt
`.ts` nach `.js`, die Pfade bleiben gleich).

| Datei | Inhalt |
|---|---|
| `app.ts` | Einstieg: Seiten anmelden, Fehler-Hooks, Start |
| `api.ts` | `api` = Brücke `window.erp`; `api.call('methode', …)` ruft `ErpService` auf |
| `nav.ts` | `go(seite, parameter)`, Menü, Fußzeile |
| `state.ts` | Übergaben zwischen Seiten (z. B. „Bestellung für dieses Projekt“) |
| `ui/dom.ts` | `h()` baut Elemente, `run()` führt Aktionen aus und zeigt Fehler, `field`, `readForm`, `toast` |
| `ui/format.ts` | `eur`, `num`, `hrs`, `deDate`, `today`, `pct` |
| `ui/status.ts` | Status-Badges, Liefertermin-Zelle |
| `views/*.ts` | eine Datei je Bereich (Bestellungen, Projekte, Einstellungen …) |

Die Content-Security-Policy in `index.html` verbietet Inline-Skripte und `style`-Attribute.
Breiten o. Ä. daher per `el.style.width = …` (CSSOM) setzen, nicht über `h('div', { style: … })`.

## Typische Änderungen

### Neue Funktion für die Oberfläche

1. Fachlogik in `src/core/<bereich>.ts` schreiben und in `tests/<bereich>.test.ts` testen.
2. In `ErpService` (`src/core/service.ts`) als Methode bereitstellen.
3. Den Namen in `IPC_METHODS` eintragen. Ohne Eintrag lehnt der Hauptprozess den Aufruf ab
   („Unbekannte Funktion …“).
4. In der Oberfläche `await run(() => api.call('neueMethode', arg), 'Erfolgsmeldung')`.

Nur was einen nativen Dialog, den Dateimanager oder einen Neustart braucht, bekommt einen eigenen
`erp:*`-Kanal in `src/main/main.ts` plus Eintrag in `preload.ts` und `ErpBridge` (`api.ts`).
Muster: `erp:saveOrderPdf`.

### Neue Seite

1. `src/renderer/views/<name>.ts` mit `export async function <name>View(params?)`, die ein
   `HTMLElement` liefert.
2. In `app.ts` bei `registerViews` eintragen; mit `label` erscheint sie im Menü, ohne ist es eine
   Detailseite (Aufruf über `go('<schlüssel>', id)`).

### Datenbank ändern

Neue Migration **ans Ende** von `MIGRATIONS` in `db.ts` anhängen, bestehende nie ändern.
`SCHEMA_VERSION` ergibt sich aus der Länge. Vor jeder Migration legt die App automatisch eine
Sicherung an (`vor-update`). Eine Datenbank mit höherer Version als die App wird nicht geöffnet.

### Änderung Richtung SevDesk

Nie direkt aus der Oberfläche oder dem Service an SevDesk schreiben. Stattdessen in derselben
Transaktion wie die lokale Änderung `enqueue(db, '<typ>', payload)` aufrufen; `processEntry` in
`sync.ts` führt den Auftrag aus. Bestand wird nur als Delta übertragen. Schreibvorgänge, deren
Antwort verloren gehen kann, setzen vorher eine Markierung (`inflight`), damit ein
Wiederholungsversuch nichts doppelt anlegt oder bucht.

### Weiteres Buchhaltungsprogramm anbinden (z. B. Lexware Office)

Einkauf, Lager, Projekte und Lieferscheine sprechen nicht direkt mit SevDesk, sondern mit
`AccountingConnector` (`src/core/accounting/connector.ts`):

| Methode | Aufgabe |
|---|---|
| `testConnection()` | Zugangsdaten prüfen |
| `push(db)` | Outbox-Aufträge ausführen: `create_supplier`, `create_contact`, `create_article`, `stock_delta`, `supplier_invoice` |
| `pull(db)` | Lieferanten, Artikel, Kontakte, Firmendaten in die lokalen Tabellen holen |
| `customerDocuments(kundeId)` | Angebote/Aufträge/Rechnungen eines Kunden für die Nachkalkulation |
| `orderPositions(auftragId)` | Positionen einer Auftragsbestätigung für Lieferscheine |
| `capabilities` | was das Programm kann (Lager, Auftragsbestätigungen, Eingangsbelege, Kontaktkategorien) |

Vorgehen für ein neues Programm:

1. HTTP-Client nach dem Muster von `sevdesk/client.ts` in einem eigenen Ordner, mit Fake für Tests
   (Muster: `tests/fakeSevdesk.ts`).
2. Adapter `src/core/accounting/<programm>.ts`, der `AccountingConnector` umsetzt. Die Regeln
   aus AGENTS.md gelten weiter: Bestand nur als Delta, Write-Ahead-Markierung vor Anlagen,
   deren Antwort verloren gehen kann.
3. In `connector.ts` den Namen bei `AccountingSystem` ergänzen und in `index.ts` bei
   `createConnector` eintragen. Gewählt wird über die Einstellung `accounting_system`.
4. Was das Programm nicht kann, in `capabilities` auf `false` setzen. Lexware Office hat
   z. B. keine Lagerbestände: `stock: false`, Bestand bleibt dann rein lokal.
5. Die lokalen Spalten `sevdesk_id`/`sevdesk_type` bedeuten „ID/Typ im angebundenen Programm“;
   sie werden nicht umbenannt.

Noch offen für Lexware Office: Oberfläche und Outbox richten sich noch nicht nach
`capabilities` (z. B. Lagerbuchungen ausblenden), und Einstellungen/Texte nennen noch SevDesk.
Das kommt mit dem Lexware-Adapter.

## Debuggen

| Werkzeug | Wo |
|---|---|
| Log | `<Datenordner>/logs/erp.log` (rotiert, 5 × 5 MB) – in der App: Einstellungen › „Logordner öffnen“ |
| Debug-Modus | `--debug` oder `ERP_DEBUG=1`: jeder IPC-Aufruf und jede SevDesk-Anfrage mit Dauer im Log, DevTools offen |
| Entwicklerwerkzeuge | jederzeit `Strg+Umschalt+I` |
| Fehler der Oberfläche | landen automatisch im Log (Kategorie `renderer`) |
| Diagnosebericht | Einstellungen › Datenordner, Umzug & Sicherung › Support; enthält Versionen, Schema, Zähler, Warteschlange, Logauszug, keine Geschäftsdaten und Geheimnisse |
| Synchronisation | Seite „Synchronisation“ zeigt Warteschlange, Fehler und Protokoll |

Im Code `getLogger().info|warn|error|debug(kategorie, meldung, daten)` verwenden. Felder wie
`token`, `password`, `license_key` werden automatisch geschwärzt; trotzdem keine Geheimnisse
oder Kundendaten in Meldungstexte schreiben.

### Fehler eines Kunden nachstellen

1. Diagnosebericht und, falls der Kunde zustimmt, eine Sicherung (`.sqlite`) geben lassen.
2. Lokal `ERP_DATA_DIR` auf einen leeren Ordner setzen, App starten, unter Einstellungen
   „Aus Datei wiederherstellen …“ die Sicherung einspielen.
3. **Keinen echten SevDesk-Token** des Kunden verwenden. Nach dem Einspielen ist die Übertragung
   angehalten, solange offene Aufträge in der Sicherung stehen.
4. Den Fehler möglichst als Test in `tests/` nachbauen (`FakeSevdesk` in `tests/fakeSevdesk.ts`
   simuliert die API, inklusive verlorener Antworten und Fehlercodes).

## Tests

- `npm test` startet alle Tests; `npx vitest run tests/sync.test.ts` einen einzelnen.
- Datenbanktests nutzen `openDatabase(':memory:')` oder einen Ordner aus `mkdtempSync`.
- `pretest` baut `better-sqlite3` bei Bedarf für Node neu; `npm start` baut es für Electron.
  Nach einem Wechsel zwischen beiden ist das normal.

## Ablauf für Änderungen

1. Branch, Änderung mit Test.
2. `npm test` und `npm run typecheck` grün.
3. Pull Request; Review (auch durch Codex mit `@codex review`, Richtlinien in `AGENTS.md`).
4. Merge auf `main`. Update beim Anwender: `git pull` und `npm start`.
