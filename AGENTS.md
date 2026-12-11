# Hinweise für KI-Agenten und Code-Reviews

Projekt: lokale Electron-App (TypeScript, SQLite), die SevDesk um ERP-Funktionen erweitert.
Sprache der Oberfläche, Fehlermeldungen und Doku: Deutsch.
Aufbau und Abläufe für Entwickler: `docs/ENTWICKLUNG.md`.

## Befehle

- `npm test` – Vitest
- `npm run typecheck` – TypeScript für Kern, Hauptprozess und Oberfläche
- `npm run build`

## Review guidelines

- Fachmodule sprechen nur über `AccountingConnector` (`src/core/accounting`) mit dem
  Buchhaltungsprogramm. Alle SevDesk-API-Aufrufe gehören in `src/core/sevdesk/client.ts`. Prüfe Feldnamen,
  Endpunkte und Enum-Werte gegen die offizielle SevDesk-API-Dokumentation.
- Bestand wird nach SevDesk nur als Delta übertragen, nie absolut überschrieben.
- Jede Änderung Richtung SevDesk läuft über die Outbox (`src/core/outbox.ts`), nicht direkt
  aus der Oberfläche.
- Datenbankmigrationen in `src/core/db.ts` nur anhängen, bestehende nie ändern.
- Der API-Token darf nie geloggt oder im Klartext gespeichert werden, wenn `safeStorage`
  verfügbar ist.
- Die Oberfläche hat keinen Node-Zugriff (`contextIsolation`, `sandbox`); neue Funktionen
  müssen in `IPC_METHODS` (src/core/service.ts) freigegeben werden. Nur was native Dialoge,
  den Dateimanager oder einen Neustart braucht, bekommt einen eigenen `erp:*`-Kanal in
  src/main/main.ts (Muster: `erp:saveOrderPdf`).
- Der private Lizenzschlüssel darf nie ins Repository.
- Geldbeträge auf 2 Nachkommastellen runden (`round` in client.ts).
