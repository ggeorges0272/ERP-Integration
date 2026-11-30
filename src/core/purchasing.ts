import { DB, getSetting, logEvent, setSetting } from './db';
import { getArticle, getSupplier, Supplier } from './masterdata';
import { enqueue } from './outbox';
import { round } from './sevdesk/client';

export type OrderStatus = 'draft' | 'ordered' | 'partially_received' | 'received' | 'cancelled';

export const ORDER_STATUS_LABEL: Record<OrderStatus, string> = {
  draft: 'Entwurf',
  ordered: 'Bestellt',
  partially_received: 'Teilweise geliefert',
  received: 'Geliefert',
  cancelled: 'Storniert',
};

export interface PurchaseOrder {
  id: number;
  number: string;
  supplier_id: number;
  status: OrderStatus;
  order_date: string | null;
  expected_date: string | null;
  notes: string | null;
  created_at: string;
  quote_number: string | null;
  quote_date: string | null;
  /** Kopie des Lieferantenangebots im Datenordner. */
  quote_file: string | null;
  contact_person: string | null;
  our_customer_number: string | null;
  /** Freitext, z. B. „KW 04 2027“; hat Vorrang vor expected_date. */
  delivery_time: string | null;
  delivery_address: string | null;
  shipping_method: string | null;
  delivery_terms: string | null;
  payment_terms: string | null;
  project_id: number | null;
  /** Auftragsbestätigung (AB) des Lieferanten. */
  confirmation_number: string | null;
  confirmation_date: string | null;
  confirmation_file: string | null;
  /** Vom Lieferanten bestätigter Liefertermin; hat Vorrang vor dem Wunschtermin (expected_date). */
  confirmed_date: string | null;
  /** Letzter Versand per E-Mail (UTC, SQLite-Format) – mail_method 'smtp' = gesendet, 'draft' = als Entwurf erstellt. */
  mailed_at: string | null;
  mailed_to: string | null;
  mail_method: 'smtp' | 'draft' | null;
}

export interface OrderDateChange {
  id: number;
  old_date: string | null;
  new_date: string | null;
  reason: string | null;
  changed_on: string;
}

export interface PurchaseOrderLine {
  id: number;
  order_id: number;
  position: number;
  article_id: number | null;
  description: string;
  quantity: number;
  unit_price_net: number;
  tax_rate: number;
  received_quantity: number;
  part_number: string | null;
  unit: string | null;
  long_text: string | null;
}

export interface OrderLineInput {
  article_id?: number | null;
  description?: string;
  quantity: number;
  unit_price_net?: number;
  tax_rate?: number;
  part_number?: string | null;
  unit?: string | null;
  long_text?: string | null;
}

/** Kopfangaben einer Bestellung, die frei bearbeitet werden. */
export const ORDER_HEADER_FIELDS = [
  'expected_date',
  'notes',
  'quote_number',
  'quote_date',
  'quote_file',
  'contact_person',
  'our_customer_number',
  'delivery_time',
  'delivery_address',
  'shipping_method',
  'delivery_terms',
  'payment_terms',
] as const;
export type OrderHeaderField = (typeof ORDER_HEADER_FIELDS)[number];

export type OrderInput = { supplier_id: number; lines: OrderLineInput[]; project_id?: number | null } & Partial<
  Record<OrderHeaderField, string | null>
>;

function projectIdOf(db: DB, input: OrderInput): number | null {
  const id = input.project_id ? Number(input.project_id) : null;
  if (id && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(id)) throw new Error('Projekt nicht gefunden');
  return id;
}

function headerValues(input: OrderInput): (string | null)[] {
  return ORDER_HEADER_FIELDS.map((f) => {
    const v = input[f];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  });
}

export interface OrderTotals {
  net: number;
  tax: number;
  gross: number;
  byTaxRate: { taxRate: number; net: number; tax: number }[];
}

export interface OrderDetail extends PurchaseOrder {
  supplier: Supplier;
  /** Kundennummer des Lieferanten in SevDesk (z. B. „L-1123“), für „Lieferanten-Nr.“. */
  supplier_number: string | null;
  lines: PurchaseOrderLine[];
  totals: OrderTotals;
  receipts: { id: number; receipt_date: string; delivery_note: string | null }[];
  invoices: SupplierInvoice[];
  /** Verschiebungen des bestätigten Liefertermins, älteste zuerst. */
  date_changes: OrderDateChange[];
}

export interface OrderListItem extends PurchaseOrder {
  supplier_name: string;
  project_number: string | null;
  total_net: number;
}

export interface SupplierInvoice {
  id: number;
  order_id: number | null;
  supplier_id: number;
  invoice_number: string;
  invoice_date: string;
  due_date: string | null;
  sum_net: number;
  sum_tax: number;
  sum_gross: number;
  tax_breakdown: string;
  file_path: string | null;
  sevdesk_voucher_id: string | null;
  status: 'pending' | 'transferred' | 'failed' | 'unclear';
  error: string | null;
  /** Nur bei Rechnungen ohne Bestellung gesetzt. */
  project_id: number | null;
}

// ---------------------------------------------------------------------------
// Bestellungen
// ---------------------------------------------------------------------------

/** Entwürfe tragen eine vorläufige Nummer; die echte, lückenlose Bestellnummer gibt es erst beim Bestellen. */
export const DRAFT_PREFIX = 'Entwurf-';

function formatOrderNumber(db: DB, year: number, n: number): string {
  const prefix = getSetting(db, 'order_prefix') || 'B';
  return `${prefix}-${year}-${String(n).padStart(4, '0')}`;
}

function lastOrderCounter(db: DB, year: number): number {
  return Number(getSetting(db, `order_counter_${year}`) ?? '0');
}

/** Vergibt die nächste fortlaufende Bestellnummer des Jahres (nur beim Auslösen einer Bestellung). */
export function nextOrderNumber(db: DB, now = new Date()): string {
  const year = now.getFullYear();
  let n = lastOrderCounter(db, year);
  const exists = db.prepare('SELECT 1 FROM purchase_orders WHERE number = ?');
  let number: string;
  do {
    n++;
    number = formatOrderNumber(db, year, n);
  } while (exists.get(number)); // nach Präfixwechsel oder Altbestand nie doppelt vergeben
  setSetting(db, `order_counter_${year}`, String(n));
  return number;
}

/** Die Nummer, die die nächste ausgelöste Bestellung in diesem Jahr bekommt. */
export function peekNextOrderNumber(db: DB, now = new Date()): { year: number; next: number; number: string } {
  const year = now.getFullYear();
  const next = lastOrderCounter(db, year) + 1;
  return { year, next, number: formatOrderNumber(db, year, next) };
}

/**
 * Legt fest, ab welcher laufenden Nummer im aktuellen Jahr weitergezählt wird (z. B. 2086 → B-2026-2086).
 * Zurückdrehen ist nicht erlaubt, damit keine Nummer doppelt vergeben wird.
 */
export function setNextOrderNumber(db: DB, next: number, now = new Date()): { year: number; next: number; number: string } {
  const n = Number(next);
  if (!Number.isInteger(n) || n < 1 || n > 999999) throw new Error('Bitte eine ganze Zahl ab 1 angeben');
  const year = now.getFullYear();
  const last = lastOrderCounter(db, year);
  if (n <= last) {
    throw new Error(`Die Nummer ${formatOrderNumber(db, year, last)} ist schon vergeben. Weiterzählen geht nur ab ${last + 1}.`);
  }
  setSetting(db, `order_counter_${year}`, String(n - 1));
  logEvent(db, 'order.counter', `Bestellnummern zählen ab ${formatOrderNumber(db, year, n)} weiter`);
  return peekNextOrderNumber(db, now);
}

function validateLines(db: DB, lines: OrderLineInput[]): Required<OrderLineInput>[] {
  if (!lines?.length) throw new Error('Die Bestellung braucht mindestens eine Position');
  return lines.map((l, i) => {
    const qty = Number(l.quantity);
    if (!(qty > 0)) throw new Error(`Position ${i + 1}: Menge muss größer als 0 sein`);
    const article = l.article_id ? getArticle(db, l.article_id) : undefined;
    const description = (l.description?.trim() || article?.name || '').trim();
    if (!description) throw new Error(`Position ${i + 1}: Artikel oder Beschreibung fehlt`);
    const price = l.unit_price_net ?? article?.purchase_price ?? 0;
    if (!(price >= 0)) throw new Error(`Position ${i + 1}: Preis ungültig`);
    return {
      article_id: article?.id ?? null,
      description,
      quantity: qty,
      unit_price_net: Number(price),
      tax_rate: Number(l.tax_rate ?? article?.tax_rate ?? 19),
      part_number: l.part_number?.trim() || article?.part_number || null,
      unit: l.unit?.trim() || null,
      long_text: l.long_text?.replace(/\s+$/, '') || null,
    };
  });
}

function insertLines(db: DB, orderId: number, lines: Required<OrderLineInput>[]): void {
  const stmt = db.prepare(
    `INSERT INTO purchase_order_lines (order_id, position, article_id, description, quantity, unit_price_net, tax_rate,
       part_number, unit, long_text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((l, i) =>
    stmt.run(orderId, i + 1, l.article_id, l.description, l.quantity, l.unit_price_net, l.tax_rate, l.part_number, l.unit, l.long_text),
  );
}

export function createOrder(db: DB, input: OrderInput): OrderDetail {
  getSupplier(db, input.supplier_id);
  const lines = validateLines(db, input.lines);
  const projectId = projectIdOf(db, input);
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO purchase_orders (number, supplier_id, project_id, ${ORDER_HEADER_FIELDS.join(', ')})
         VALUES (?, ?, ?, ${ORDER_HEADER_FIELDS.map(() => '?').join(', ')})`,
      )
      .run(`${DRAFT_PREFIX}tmp-${Date.now()}-${Math.random()}`, input.supplier_id, projectId, ...headerValues(input));
    const id = Number(info.lastInsertRowid);
    const number = `${DRAFT_PREFIX}${id}`;
    db.prepare('UPDATE purchase_orders SET number = ? WHERE id = ?').run(number, id);
    insertLines(db, id, lines);
    logEvent(db, 'order.created', `Bestellung ${number} angelegt`, { id });
    return getOrder(db, id);
  })();
}

export function updateOrder(db: DB, id: number, input: OrderInput): OrderDetail {
  const order = getOrderRow(db, id);
  if (order.status !== 'draft') throw new Error('Nur Entwürfe können bearbeitet werden');
  getSupplier(db, input.supplier_id);
  const lines = validateLines(db, input.lines);
  const projectId = projectIdOf(db, input);
  return db.transaction(() => {
    db.prepare(
      `UPDATE purchase_orders SET supplier_id = ?, project_id = ?, ${ORDER_HEADER_FIELDS.map((f) => `${f} = ?`).join(', ')},
         updated_at = datetime('now') WHERE id = ?`,
    ).run(input.supplier_id, projectId, ...headerValues(input), id);
    db.prepare('DELETE FROM purchase_order_lines WHERE order_id = ?').run(id);
    insertLines(db, id, lines);
    return getOrder(db, id);
  })();
}

/** Hängt das Angebot des Lieferanten an (auch an bereits ausgelöste Bestellungen). */
export function attachQuote(db: DB, id: number, file: string, quoteNumber?: string | null, quoteDate?: string | null): OrderDetail {
  const order = getOrderRow(db, id);
  if (order.status === 'cancelled') throw new Error('Stornierte Bestellungen können nicht mehr geändert werden');
  db.prepare(
    `UPDATE purchase_orders SET quote_file = ?, quote_number = COALESCE(?, quote_number), quote_date = COALESCE(?, quote_date),
       updated_at = datetime('now') WHERE id = ?`,
  ).run(file, quoteNumber?.trim() || null, quoteDate || null, id);
  return getOrder(db, id);
}

/**
 * Vorschlagswerte für eine neue Bestellung bei diesem Lieferanten: aus der letzten Bestellung dort
 * (unsere Kundennummer, Ansprechpartner, Konditionen), sonst aus den Standardwerten der Einstellungen.
 */
export function orderDefaults(db: DB, supplierId: number): Partial<Record<OrderHeaderField, string>> {
  const last = db
    .prepare(
      `SELECT contact_person, our_customer_number, delivery_address, shipping_method, delivery_terms, payment_terms
       FROM purchase_orders WHERE supplier_id = ? AND status != 'cancelled' ORDER BY id DESC LIMIT 1`,
    )
    .get(supplierId) as Partial<Record<OrderHeaderField, string | null>> | undefined;
  const out: Partial<Record<OrderHeaderField, string>> = {};
  for (const f of ['delivery_address', 'shipping_method', 'delivery_terms', 'payment_terms'] as const) {
    const v = last?.[f] || getSetting(db, `order_default_${f}`);
    if (v) out[f] = v;
  }
  if (last?.contact_person) out.contact_person = last.contact_person;
  const ours = last?.our_customer_number || getSupplier(db, supplierId).customer_number;
  if (ours) out.our_customer_number = ours;
  return out;
}

export function deleteDraft(db: DB, id: number): void {
  const order = getOrderRow(db, id);
  if (order.status !== 'draft') throw new Error('Nur Entwürfe können gelöscht werden');
  db.prepare('DELETE FROM purchase_orders WHERE id = ?').run(id);
}

/** Entwurf → bestellt. Die PDF-Erzeugung übernimmt die Oberfläche/Hauptprozess. */
export function placeOrder(db: DB, id: number, today = isoToday()): OrderDetail {
  const order = getOrderRow(db, id);
  if (order.status !== 'draft') throw new Error('Bestellung wurde bereits ausgelöst');
  db.transaction(() => {
    // Ältere Entwürfe haben schon eine echte Nummer und behalten sie.
    const number = order.number.startsWith(DRAFT_PREFIX) ? nextOrderNumber(db, new Date(`${today}T12:00:00`)) : order.number;
    db.prepare(
      `UPDATE purchase_orders SET status = 'ordered', number = ?, order_date = ?, updated_at = datetime('now') WHERE id = ?`,
    ).run(number, today, id);
    logEvent(db, 'order.placed', `Bestellung ${number} ausgelöst`, { id });
  })();
  return getOrder(db, id);
}

export function cancelOrder(db: DB, id: number): OrderDetail {
  const order = getOrderRow(db, id);
  if (order.status !== 'ordered' && order.status !== 'draft') {
    throw new Error('Nur Bestellungen ohne Wareneingang können storniert werden');
  }
  db.prepare(`UPDATE purchase_orders SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?`).run(id);
  logEvent(db, 'order.cancelled', `Bestellung ${order.number} storniert`, { id });
  return getOrder(db, id);
}

function getOrderRow(db: DB, id: number): PurchaseOrder {
  const o = db.prepare('SELECT * FROM purchase_orders WHERE id = ?').get(id) as PurchaseOrder | undefined;
  if (!o) throw new Error(`Bestellung ${id} nicht gefunden`);
  return o;
}

export function getOrder(db: DB, id: number): OrderDetail {
  const order = getOrderRow(db, id);
  const lines = db
    .prepare('SELECT * FROM purchase_order_lines WHERE order_id = ? ORDER BY position')
    .all(id) as PurchaseOrderLine[];
  const receipts = db
    .prepare('SELECT id, receipt_date, delivery_note FROM goods_receipts WHERE order_id = ? ORDER BY id')
    .all(id) as OrderDetail['receipts'];
  const invoices = db
    .prepare('SELECT * FROM supplier_invoices WHERE order_id = ? ORDER BY id')
    .all(id) as SupplierInvoice[];
  const supplier = getSupplier(db, order.supplier_id);
  const supplierNumber = supplier.sevdesk_id
    ? (db.prepare('SELECT customer_number FROM contacts WHERE sevdesk_id = ?').get(supplier.sevdesk_id) as
        | { customer_number: string | null }
        | undefined)?.customer_number ?? null
    : null;
  return {
    ...order,
    // Ältere Bestellungen kennen das Feld noch nicht: unsere Kundennummer steht dann am Lieferanten.
    our_customer_number: order.our_customer_number ?? supplier.customer_number,
    supplier,
    supplier_number: supplierNumber,
    lines,
    totals: computeTotals(lines),
    receipts,
    invoices,
    date_changes: db
      .prepare('SELECT id, old_date, new_date, reason, changed_on FROM order_date_changes WHERE order_id = ? ORDER BY id')
      .all(id) as OrderDateChange[],
  };
}

export function listOrders(db: DB, filter: { status?: OrderStatus } = {}): OrderListItem[] {
  const where = filter.status ? 'WHERE o.status = ?' : '';
  const params = filter.status ? [filter.status] : [];
  return db
    .prepare(
      `SELECT o.*, s.name AS supplier_name, (SELECT number FROM projects WHERE id = o.project_id) AS project_number,
         COALESCE((SELECT SUM(quantity * unit_price_net) FROM purchase_order_lines WHERE order_id = o.id), 0) AS total_net
       FROM purchase_orders o JOIN suppliers s ON s.id = o.supplier_id
       ${where} ORDER BY o.id DESC`,
    )
    .all(...params) as OrderListItem[];
}

export function computeTotals(lines: { quantity: number; unit_price_net: number; tax_rate: number }[]): OrderTotals {
  const groups = new Map<number, number>();
  for (const l of lines) groups.set(l.tax_rate, (groups.get(l.tax_rate) ?? 0) + l.quantity * l.unit_price_net);
  const byTaxRate = [...groups.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([taxRate, rawNet]) => {
      // Steuer auf dem gerundeten Netto – genauso wie bei der Rechnungserfassung.
      const net = round(rawNet, 2);
      return { taxRate, net, tax: round((net * taxRate) / 100, 2) };
    });
  const net = round(byTaxRate.reduce((s, g) => s + g.net, 0), 2);
  const tax = round(byTaxRate.reduce((s, g) => s + g.tax, 0), 2);
  return { net, tax, gross: round(net + tax, 2), byTaxRate };
}

// ---------------------------------------------------------------------------
// Wareneingang
// ---------------------------------------------------------------------------

export interface ReceiptInput {
  order_id: number;
  receipt_date?: string;
  delivery_note?: string | null;
  lines: { order_line_id: number; quantity: number }[];
}

/**
 * Bucht einen Wareneingang: erhöht gelieferte Mengen, erzeugt Lagerbewegungen,
 * aktualisiert den lokalen Bestand und reiht die Bestandsänderung für SevDesk ein.
 */
export function receiveGoods(db: DB, input: ReceiptInput): OrderDetail {
  const order = getOrderRow(db, input.order_id);
  if (order.status !== 'ordered' && order.status !== 'partially_received') {
    throw new Error('Wareneingang ist nur für ausgelöste, offene Bestellungen möglich');
  }
  const lines = db
    .prepare('SELECT * FROM purchase_order_lines WHERE order_id = ?')
    .all(order.id) as PurchaseOrderLine[];
  const byId = new Map(lines.map((l) => [l.id, l]));
  const entries = input.lines.filter((l) => Number(l.quantity) !== 0);
  if (!entries.length) throw new Error('Keine Mengen erfasst');
  for (const e of entries) {
    const line = byId.get(e.order_line_id);
    if (!line) throw new Error(`Position ${e.order_line_id} gehört nicht zu dieser Bestellung`);
    if (!(Number(e.quantity) > 0)) throw new Error(`Position ${line.position}: Menge muss größer als 0 sein`);
  }

  return db.transaction(() => {
    const receiptId = Number(
      db
        .prepare('INSERT INTO goods_receipts (order_id, receipt_date, delivery_note) VALUES (?, ?, ?)')
        .run(order.id, input.receipt_date ?? isoToday(), input.delivery_note ?? null).lastInsertRowid,
    );
    const movementIdsByArticle = new Map<number, { delta: number; movementIds: number[] }>();
    for (const e of entries) {
      const line = byId.get(e.order_line_id)!;
      const qty = Number(e.quantity);
      db.prepare('INSERT INTO goods_receipt_lines (receipt_id, order_line_id, quantity) VALUES (?, ?, ?)').run(
        receiptId,
        line.id,
        qty,
      );
      db.prepare('UPDATE purchase_order_lines SET received_quantity = received_quantity + ? WHERE id = ?').run(qty, line.id);
      if (line.article_id) {
        const article = getArticle(db, line.article_id);
        if (!article.stock_enabled || !article.is_stock_item) continue;
        const movementId = Number(
          db
            .prepare(
              `INSERT INTO stock_movements (article_id, quantity, reason, reference_type, reference_id)
               VALUES (?, ?, 'goods_receipt', 'goods_receipt', ?)`,
            )
            .run(line.article_id, qty, receiptId).lastInsertRowid,
        );
        db.prepare(`UPDATE articles SET stock = stock + ?, updated_at = datetime('now') WHERE id = ?`).run(qty, line.article_id);
        const agg = movementIdsByArticle.get(line.article_id) ?? { delta: 0, movementIds: [] };
        agg.delta += qty;
        agg.movementIds.push(movementId);
        movementIdsByArticle.set(line.article_id, agg);
      }
    }
    for (const [articleId, agg] of movementIdsByArticle) {
      enqueue(db, 'stock_delta', { articleId, delta: agg.delta, movementIds: agg.movementIds });
    }

    const updated = db
      .prepare('SELECT quantity, received_quantity FROM purchase_order_lines WHERE order_id = ?')
      .all(order.id) as { quantity: number; received_quantity: number }[];
    const complete = updated.every((l) => l.received_quantity >= l.quantity);
    const status: OrderStatus = complete ? 'received' : 'partially_received';
    db.prepare(`UPDATE purchase_orders SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(status, order.id);
    logEvent(db, 'goods.received', `Wareneingang zu ${order.number} gebucht`, { orderId: order.id, receiptId });
    return getOrder(db, order.id);
  })();
}

/** Manuelle Bestandskorrektur (z. B. Inventur, Bruch). */
export function adjustStock(db: DB, articleId: number, delta: number, reason: string): void {
  if (!Number.isFinite(delta) || delta === 0) throw new Error('Korrekturmenge ungültig');
  const article = getArticle(db, articleId);
  if (!article.is_stock_item) throw new Error(`„${article.name}“ ist kein Lagerartikel`);
  db.transaction(() => {
    const movementId = Number(
      db
        .prepare(`INSERT INTO stock_movements (article_id, quantity, reason, reference_type) VALUES (?, ?, ?, 'manual')`)
        .run(articleId, delta, reason || 'Korrektur').lastInsertRowid,
    );
    db.prepare(`UPDATE articles SET stock = stock + ?, updated_at = datetime('now') WHERE id = ?`).run(delta, articleId);
    enqueue(db, 'stock_delta', { articleId, delta, movementIds: [movementId] });
    logEvent(db, 'stock.adjusted', `Bestand ${article.name} um ${delta} korrigiert`, { articleId, delta, reason });
  })();
}

export function listMovements(db: DB, articleId?: number) {
  const where = articleId ? 'WHERE m.article_id = ?' : '';
  return db
    .prepare(
      `SELECT m.*, a.name AS article_name FROM stock_movements m JOIN articles a ON a.id = m.article_id
       ${where} ORDER BY m.id DESC LIMIT 500`,
    )
    .all(...(articleId ? [articleId] : []));
}

// ---------------------------------------------------------------------------
// Lieferantenrechnungen
// ---------------------------------------------------------------------------

export interface InvoiceInput {
  order_id?: number | null;
  supplier_id?: number;
  invoice_number: string;
  invoice_date: string;
  due_date?: string | null;
  /** Ohne Angabe werden die Beträge aus der Bestellung übernommen. */
  positions?: { taxRate: number; net: number }[];
  file_path?: string | null;
  /** Nur für Rechnungen ohne Bestellung; sonst gilt das Projekt der Bestellung. */
  project_id?: number | null;
}

/** Erfasst eine Lieferantenrechnung und reiht die Übertragung als Beleg nach SevDesk ein. */
export function recordSupplierInvoice(db: DB, input: InvoiceInput): SupplierInvoice {
  const number = input.invoice_number?.trim();
  if (!number) throw new Error('Rechnungsnummer fehlt');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.invoice_date ?? '')) throw new Error('Rechnungsdatum fehlt oder ist ungültig');
  if (input.due_date && !/^\d{4}-\d{2}-\d{2}$/.test(input.due_date)) throw new Error('Fälligkeitsdatum ist ungültig');

  let supplierId = input.supplier_id;
  let positions = input.positions;
  if (input.order_id) {
    const order = getOrder(db, input.order_id);
    if (order.status === 'draft' || order.status === 'cancelled') {
      throw new Error('Zu Entwürfen oder stornierten Bestellungen kann keine Rechnung erfasst werden');
    }
    supplierId = order.supplier_id;
    if (!positions?.length) positions = order.totals.byTaxRate.map((g) => ({ taxRate: g.taxRate, net: g.net }));
  }
  if (!supplierId) throw new Error('Lieferant fehlt');
  const projectId = !input.order_id && input.project_id ? Number(input.project_id) : null;
  if (projectId && !db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) throw new Error('Projekt nicht gefunden');
  getSupplier(db, supplierId);
  if (!positions?.length) throw new Error('Rechnungsbeträge fehlen');
  for (const p of positions) {
    if (!Number.isFinite(p.net) || !Number.isFinite(p.taxRate) || p.taxRate < 0) throw new Error('Rechnungsbetrag ungültig');
  }

  const dup = db
    .prepare('SELECT id FROM supplier_invoices WHERE supplier_id = ? AND invoice_number = ?')
    .get(supplierId, number);
  if (dup) throw new Error(`Rechnung ${number} dieses Lieferanten ist bereits erfasst`);

  const breakdown = positions.map((p) => ({
    taxRate: p.taxRate,
    net: round(p.net, 2),
    tax: round((p.net * p.taxRate) / 100, 2),
  }));
  const sumNet = round(breakdown.reduce((s, p) => s + p.net, 0), 2);
  const sumTax = round(breakdown.reduce((s, p) => s + p.tax, 0), 2);

  return db.transaction(() => {
    const id = Number(
      db
        .prepare(
          `INSERT INTO supplier_invoices
           (order_id, supplier_id, invoice_number, invoice_date, due_date, sum_net, sum_tax, sum_gross, tax_breakdown, file_path, project_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(input.order_id ?? null, supplierId, number, input.invoice_date, input.due_date ?? null, sumNet, sumTax,
          round(sumNet + sumTax, 2), JSON.stringify(breakdown), input.file_path ?? null, projectId).lastInsertRowid,
    );
    enqueue(db, 'supplier_invoice', { invoiceId: id });
    logEvent(db, 'invoice.recorded', `Lieferantenrechnung ${number} erfasst`, { id });
    return getInvoice(db, id);
  })();
}

export function getInvoice(db: DB, id: number): SupplierInvoice {
  const inv = db.prepare('SELECT * FROM supplier_invoices WHERE id = ?').get(id) as SupplierInvoice | undefined;
  if (!inv) throw new Error(`Rechnung ${id} nicht gefunden`);
  return inv;
}

export function listInvoices(db: DB) {
  return db
    .prepare(
      `SELECT i.*, s.name AS supplier_name, o.number AS order_number,
         (SELECT number FROM projects WHERE id = COALESCE(i.project_id, o.project_id)) AS project_number
       FROM supplier_invoices i JOIN suppliers s ON s.id = i.supplier_id
       LEFT JOIN purchase_orders o ON o.id = i.order_id ORDER BY i.id DESC`,
    )
    .all();
}

export function isoToday(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
