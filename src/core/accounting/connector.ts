import { DB } from '../db';
import type { PullResult, PushResult } from '../sync';

/**
 * Zwischenschicht zum Buchhaltungsprogramm. Der Rest der App (Einkauf, Lager, Projekte,
 * Lieferscheine) kennt nur diese Schnittstelle; jedes Programm (heute SevDesk, später z. B.
 * Lexware Office) bekommt einen eigenen Adapter unter src/core/accounting/.
 *
 * Lokale Spalten heißen aus historischen Gründen `sevdesk_id`, `sevdesk_type` usw. Gemeint ist
 * immer „ID bzw. Typ im angebundenen Buchhaltungsprogramm“.
 */

export type AccountingSystem = 'sevdesk';

/** Was das Programm kann. Funktionen ohne Gegenstück blendet die App aus oder führt sie nur lokal. */
export interface AccountingCapabilities {
  /** Lagerbestand je Artikel (Bestands-Deltas werden übertragen). */
  stock: boolean;
  /** Auftragsbestätigungen mit Positionen (Grundlage für Lieferscheine). */
  orderConfirmations: boolean;
  /** Eingangsbelege mit Datei (Lieferantenrechnungen). */
  expenseVouchers: boolean;
  /** Frei definierbare Kontaktkategorien. */
  contactCategories: boolean;
}

/** Kundenbeleg (Angebot, Auftrag, Rechnung) für die Nachkalkulation von Projekten. */
export interface CustomerDocument {
  /** Belegart im Programm: Rechnung oder Auftrag/Angebot. */
  sevdesk_type: 'Invoice' | 'Order';
  sevdesk_id: string;
  /** Unterart (SevDesk: AN, AB, RE, AR, SR, MA …). */
  kind: string | null;
  number: string | null;
  doc_date: string | null;
  status: string | null;
  /** Netto/Brutto; Stornos sind negativ. */
  sum_net: number;
  sum_gross: number;
}

/** Position einer Auftragsbestätigung. */
export interface OrderPosition {
  id: string;
  /** Reihenfolge im Beleg (beliebige Zählung, wird neu durchnummeriert). */
  sort: number;
  name: string | null;
  /** Langtext, ggf. mit HTML. */
  text: string | null;
  quantity: number;
  /** ID des Artikels im Programm, falls verknüpft. */
  articleId: string | null;
  unitName: string | null;
}

export interface AccountingConnector {
  readonly system: AccountingSystem;
  /** Name für die Oberfläche, z. B. „SevDesk“. */
  readonly label: string;
  readonly capabilities: AccountingCapabilities;

  /** Prüft Zugangsdaten; liefert eine kurze Info für die Meldung. */
  testConnection(): Promise<{ detail: string }>;
  /** Arbeitet die fälligen Aufträge der Outbox ab (siehe outbox.ts). */
  push(db: DB, now?: Date): Promise<PushResult>;
  /** Holt Stammdaten (Lieferanten, Artikel, Kontakte, Firmendaten) in die lokale Datenbank. */
  pull(db: DB): Promise<PullResult>;
  /** Angebote, Aufträge und Rechnungen eines Kunden. */
  customerDocuments(contactId: string): Promise<CustomerDocument[]>;
  /** Positionen einer Auftragsbestätigung. */
  orderPositions(orderId: string): Promise<OrderPosition[]>;
}
