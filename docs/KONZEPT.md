# Konzept: SevDesk ERP – Modul Einkauf

Stand: 29.11.2026

## 1. Ziel

SevDesk bleibt die Buchhaltung und die führende Quelle für Kontakte, Artikel, Rechnungen,
Belege und Zahlungen. Die neue Anwendung ergänzt die fehlenden ERP-Funktionen. Sie läuft
**lokal** als Desktop-App (Windows, macOS, Linux), damit sie als Produkt lizenziert und
verkauft werden kann. Jeder Kunde verbindet sie mit seinem eigenen SevDesk-Konto über
dessen API-Token.

Erstes Modul ist der **Einkauf**:

1. Lieferanten und Artikel aus SevDesk übernehmen (und neue zurückschreiben)
2. Bestellung beim Lieferanten anlegen, als PDF erzeugen und als „bestellt“ markieren
3. Wareneingang buchen (auch Teillieferungen)
4. Lagerbestand fortschreiben und an SevDesk übertragen
5. Lieferantenrechnung erfassen und als Beleg (Ausgabe) nach SevDesk übertragen

## 2. Was die SevDesk-API dafür bietet

Basis-URL `https://my.sevdesk.de/api/v1`, Authentifizierung über den Header
`Authorization: <API-Token>`. Der Token steht in SevDesk unter Einstellungen › Benutzer.

| Zweck | Endpunkt | Hinweise |
|---|---|---|
| Lieferanten lesen | `GET /Contact?category[id]=2` | Kategorie 2 = Lieferant |
| Lieferant anlegen | `POST /Contact` | `name`, `category` |
| Artikel lesen | `GET /Part` | enthält `stock`, `stockEnabled`, `pricePurchase`, `unity`, `category`, `sevClient` |
| Artikel anlegen | `POST /Part` | `name`, `partNumber`, `stock`, `unity`, `taxRate` |
| Bestand ändern | `PUT /Part/{id}` | Pflichtfelder laut Doku: `category`, `unity`, `sevClient` |
| Buchhaltungsversion | `GET /Tools/bookkeepingSystemVersion` | „1.0“ oder „2.0“ |
| Datei hochladen | `POST /Voucher/Factory/uploadTempFile` | Multipart, Feld `file` |
| Beleg anlegen | `POST /Voucher/Factory/saveVoucher` | `creditDebit: "C"` = Ausgabe, `voucherType: "VOU"`, `status: 100` = offen |

**Grenzen der API, die das Design bestimmen**

- **Keine Webhooks.** SevDesk meldet Änderungen nicht von sich aus. Ereignisse entstehen
  deshalb in unserer App (z. B. „Wareneingang gebucht“). Änderungen in SevDesk holen wir
  per Abgleich: beim Start, in einem einstellbaren Intervall und per Knopf.
- **Keine Einkaufsbestellungen in SevDesk.** SevDesk kennt nur Verkaufsaufträge
  (Angebot, Auftragsbestätigung, Lieferschein). Bestellungen und Wareneingänge leben daher
  vollständig in der lokalen Datenbank.
- **Bestand ist ein einzelnes Feld.** SevDesk verringert den Bestand selbst, wenn
  Rechnungen mit Lagerartikeln gebucht werden. Wir überschreiben den Bestand daher nie
  absolut, sondern lesen den aktuellen Wert und addieren nur unsere Bewegung (Delta).
- **Buchhaltung 1.0 vs. 2.0.** Belegpositionen brauchen in 2.0 ein `accountDatev`
  (Buchungskonto), in 1.0 einen `accountingType`. Die App erkennt die Version und nutzt die
  Konto-ID aus den Einstellungen.

> Die Feldnamen stammen aus der öffentlichen API-Dokumentation. Ein Test mit einem echten
> SevDesk-Konto steht noch aus, deshalb ist der gesamte API-Zugriff in einer Datei
> (`src/core/sevdesk/client.ts`) gekapselt und leicht anzupassen.

## 3. Architektur

```
Electron-Hauptprozess ──IPC──► Oberfläche (HTML/TypeScript)
       │
       ▼
  Kern (src/core, ohne Electron testbar)
   ├─ Datenbank (SQLite, lokal im Benutzerordner)
   ├─ Einkauf (Bestellungen, Wareneingang, Lieferantenrechnungen)
   ├─ Lager (Bewegungen, Bestand)
   ├─ Sync (Abgleich + Warteschlange „Outbox“)
   ├─ PDF-Erzeugung
   ├─ Lizenzprüfung
   └─ SevDesk-Client
```

**Outbox-Prinzip:** Jede Änderung, die nach SevDesk soll (Bestandsdelta, Beleg, neuer
Lieferant, neuer Artikel), landet zuerst als Auftrag in der Tabelle `sync_outbox`. Ein
Hintergrundprozess arbeitet sie ab und wiederholt fehlgeschlagene Aufträge. So geht nichts
verloren, wenn das Internet fehlt oder SevDesk nicht erreichbar ist.

**Abgleich (Pull):** Lieferanten und Artikel werden aus SevDesk geladen und lokal
aktualisiert. Für Artikel übernimmt die App den SevDesk-Bestand, abzüglich noch nicht
übertragener eigener Bewegungen.

## 4. Datenmodell (lokal)

- `suppliers` – Lieferanten (mit `sevdesk_id`)
- `articles` – Artikel (mit `sevdesk_id`, Bestand, Einkaufspreis, Steuersatz)
- `purchase_orders`, `purchase_order_lines` – Bestellungen und Positionen
- `goods_receipts`, `goods_receipt_lines` – Wareneingänge
- `stock_movements` – jede Bestandsänderung mit Grund und Beleg-Referenz
- `supplier_invoices` – Lieferantenrechnungen mit Status der Übertragung
- `sync_outbox` – Warteschlange Richtung SevDesk
- `event_log` – Protokoll für Nachvollziehbarkeit
- `settings` – Einstellungen (Token verschlüsselt über das Betriebssystem)

## 5. Ablauf Einkauf

| Status | Bedeutung | Auslöser |
|---|---|---|
| Entwurf | Bestellung wird erfasst | Neu anlegen |
| Bestellt | an Lieferant gesendet, PDF erzeugt | Knopf „Bestellen“ |
| Teilweise geliefert | ein Teil ist eingegangen | Wareneingang |
| Geliefert | alles eingegangen | Wareneingang |
| Storniert | abgebrochen | Knopf „Stornieren“ (nur ohne Wareneingang) |

Ereignisse und ihre Folgen:

- **Wareneingang gebucht** → Lagerbewegung + Bestandsdelta in die Outbox
- **Lieferantenrechnung erfasst** → Beleg (mit optionaler PDF-Datei) in die Outbox
- **Neuer Lieferant / Artikel lokal angelegt** → Anlage in SevDesk über die Outbox

## 6. Lizenzierung

- Lizenzschlüssel sind mit Ed25519 signiert und werden **offline** geprüft.
- Der private Schlüssel bleibt beim Hersteller (`npm run license:keys` erzeugt ihn,
  `npm run license:issue` stellt Lizenzen aus). Der öffentliche Schlüssel steckt in der App.
- Ohne Lizenz läuft die App 30 Tage als Testversion. Danach sind Daten weiter lesbar,
  aber neue Bestellungen gesperrt.

## 7. Nächste Module (nach dem Einkauf)

1. Lagerverwaltung erweitert: Lagerorte, Inventur, Mindestbestand mit Bestellvorschlag
2. Auftragsabwicklung: Kommissionierung und Lieferscheine zu SevDesk-Aufträgen
3. Produktion / Stücklisten
4. Auswertungen (Einkaufsvolumen, Lieferantentreue, Lagerwert)
