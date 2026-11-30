// Auftragsbestätigungen der Lieferanten und Liefertermine:
// AB erfassen, Terminverschiebungen protokollieren, überfällige Lieferungen und Termintreue auswerten.
import { DB, logEvent } from './db';
import { getOrder, isoToday, OrderDetail, OrderStatus } from './purchasing';

/** Nach so vielen Tagen ohne Auftragsbestätigung wird eine Bestellung als „AB fehlt“ markiert. */
export const CONFIRMATION_OVERDUE_DAYS = 3;
/** Lieferungen in diesem Zeitraum gelten als „bald fällig“. */
export const DUE_SOON_DAYS = 7;

export type DeliveryState = 'overdue' | 'unconfirmed' | 'due_soon' | 'no_date' | 'ok' | 'closed';
export type DueSource = 'confirmed' | 'requested' | 'week';

export const DELIVERY_STATE_LABEL: Record<DeliveryState, string> = {
  overdue: 'Überfällig',
  unconfirmed: 'AB fehlt',
  due_soon: 'Bald fällig',
  no_date: 'Kein Termin',
  ok: 'Im Plan',
  closed: 'Abgeschlossen',
};

export interface ConfirmationInput {
  confirmation_number?: string | null;
  confirmation_date?: string | null;
  /** Bestätigter Liefertermin; leer = Termin folgt. */
  confirmed_date?: string | null;
  /** Kopie der AB im Datenordner. */
  confirmation_file?: string | null;
  /** Grund für eine Terminänderung, z. B. „Material fehlt beim Lieferanten“. */
  reason?: string | null;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function dateOrNull(value: string | null | undefined, label: string): string | null {
  const v = value?.trim();
  if (!v) return null;
  if (!ISO_DATE.test(v) || Number.isNaN(Date.parse(`${v}T00:00:00Z`))) throw new Error(`${label}: ungültiges Datum`);
  return v;
}

function textOrNull(v: string | null | undefined): string | null {
  return v?.trim() ? v.trim() : null;
}

/** Tage von a bis b (positiv, wenn b später liegt). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** Freitag der ISO-Kalenderwoche. */
function fridayOfIsoWeek(year: number, week: number): string {
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const monday = new Date(jan4);
  monday.setUTCDate(jan4.getUTCDate() - ((jan4.getUTCDay() + 6) % 7) + (week - 1) * 7);
  monday.setUTCDate(monday.getUTCDate() + 4);
  return monday.toISOString().slice(0, 10);
}

/**
 * Liest eine Lieferwoche aus Freitext wie „KW 04 2027“, „KW4/27“ oder „KW 12“ und liefert den Freitag dieser Woche.
 * Ohne Jahr gilt das Jahr der Bezugsdatums; liegt die Woche dann deutlich davor, das Folgejahr.
 */
export function parseDeliveryWeek(text: string | null | undefined, reference: string): string | null {
  const m = /\bKW\s*(\d{1,2})(?:\s*[./\-\s]\s*(\d{4}|\d{2}))?\b/i.exec(text ?? '');
  if (!m) return null;
  const week = Number(m[1]);
  if (week < 1 || week > 53) return null;
  if (m[2]) {
    const y = Number(m[2]);
    return fridayOfIsoWeek(y < 100 ? 2000 + y : y, week);
  }
  const refYear = Number(reference.slice(0, 4));
  const date = fridayOfIsoWeek(refYear, week);
  return daysBetween(reference, date) < -14 ? fridayOfIsoWeek(refYear + 1, week) : date;
}

type ScheduleFields = {
  status: OrderStatus;
  order_date: string | null;
  expected_date: string | null;
  delivery_time: string | null;
  confirmation_number: string | null;
  confirmation_date: string | null;
  confirmed_date: string | null;
};

/** Maßgeblicher Liefertermin: bestätigt vor gewünscht vor Lieferwoche aus dem Freitext. */
export function dueDateOf(o: ScheduleFields, today = isoToday()): { date: string | null; source: DueSource | null } {
  if (o.confirmed_date) return { date: o.confirmed_date, source: 'confirmed' };
  if (o.expected_date) return { date: o.expected_date, source: 'requested' };
  const week = parseDeliveryWeek(o.delivery_time, o.order_date ?? today);
  return week ? { date: week, source: 'week' } : { date: null, source: null };
}

export interface DeliveryInfo {
  due_date: string | null;
  due_source: DueSource | null;
  /** Tage bis zum Termin; negativ = überfällig. */
  days_until: number | null;
  confirmed: boolean;
  state: DeliveryState;
}

export function deliveryInfo(o: ScheduleFields, today = isoToday()): DeliveryInfo {
  const { date, source } = dueDateOf(o, today);
  const days = date ? daysBetween(today, date) : null;
  const confirmed = Boolean(o.confirmation_date || o.confirmation_number);
  let state: DeliveryState;
  if (o.status !== 'ordered' && o.status !== 'partially_received') state = 'closed';
  else if (days !== null && days < 0) state = 'overdue';
  else if (!confirmed && o.order_date && daysBetween(o.order_date, today) > CONFIRMATION_OVERDUE_DAYS) state = 'unconfirmed';
  else if (days !== null && days <= DUE_SOON_DAYS) state = 'due_soon';
  else if (days === null) state = 'no_date';
  else state = 'ok';
  return { due_date: date, due_source: source, days_until: days, confirmed, state };
}

/**
 * Erfasst oder ändert die Auftragsbestätigung. Ändert sich ein bereits bestätigter Liefertermin,
 * wird die Verschiebung mit Grund protokolliert.
 */
export function recordConfirmation(db: DB, orderId: number, input: ConfirmationInput, today = isoToday()): OrderDetail {
  const order = getOrder(db, orderId);
  if (order.status === 'draft') throw new Error('Eine Auftragsbestätigung gibt es erst nach dem Bestellen');
  if (order.status === 'cancelled') throw new Error('Stornierte Bestellungen können nicht mehr geändert werden');
  const number = textOrNull(input.confirmation_number);
  const abDate = dateOrNull(input.confirmation_date, 'AB-Datum');
  const confirmed = dateOrNull(input.confirmed_date, 'Liefertermin');
  if (abDate && order.order_date && abDate < order.order_date) throw new Error('Das AB-Datum liegt vor dem Bestelldatum');
  if (!number && !abDate && !confirmed && !input.confirmation_file && !order.confirmation_date && !order.confirmation_number) {
    throw new Error('Bitte AB-Nummer, AB-Datum oder Liefertermin angeben');
  }
  const reason = textOrNull(input.reason);
  const moved = order.confirmed_date !== null && order.confirmed_date !== confirmed;

  db.transaction(() => {
    db.prepare(
      `UPDATE purchase_orders SET confirmation_number = ?, confirmation_date = COALESCE(?, confirmation_date, ?),
         confirmed_date = ?, confirmation_file = COALESCE(?, confirmation_file), updated_at = datetime('now') WHERE id = ?`,
    ).run(number, abDate, today, confirmed, textOrNull(input.confirmation_file), orderId);
    if (moved) {
      db.prepare('INSERT INTO order_date_changes (order_id, old_date, new_date, reason, changed_on) VALUES (?, ?, ?, ?, ?)').run(
        orderId,
        order.confirmed_date,
        confirmed,
        reason,
        today,
      );
      logEvent(db, 'order.date_changed', `Liefertermin ${order.number}: ${order.confirmed_date} → ${confirmed ?? 'offen'}`, {
        id: orderId,
        reason,
      });
    } else {
      logEvent(db, 'order.confirmed', `Auftragsbestätigung zu ${order.number} erfasst`, { id: orderId });
    }
  })();
  return getOrder(db, orderId);
}

export interface ScheduleItem extends DeliveryInfo {
  id: number;
  number: string;
  status: OrderStatus;
  supplier_id: number;
  supplier_name: string;
  project_id: number | null;
  project_number: string | null;
  order_date: string | null;
  expected_date: string | null;
  delivery_time: string | null;
  confirmation_number: string | null;
  confirmation_date: string | null;
  confirmed_date: string | null;
  /** Anzahl Verschiebungen des bestätigten Termins. */
  postponements: number;
  /** Noch nicht gelieferter Warenwert (netto). */
  open_net: number;
}

export interface SupplierReliability {
  supplier_id: number;
  supplier_name: string;
  /** Abgeschlossene Lieferungen mit Termin. */
  deliveries: number;
  on_time: number;
  on_time_pct: number | null;
  /** Durchschnittliche Verspätung der verspäteten Lieferungen in Tagen. */
  avg_delay_days: number | null;
  postponements: number;
}

export interface DeliverySchedule {
  items: ScheduleItem[];
  counts: Record<DeliveryState, number>;
  reliability: SupplierReliability[];
}

const STATE_ORDER: DeliveryState[] = ['overdue', 'unconfirmed', 'due_soon', 'ok', 'no_date', 'closed'];

/** Alle offenen Bestellungen mit Terminstatus – überfällige zuerst – plus Termintreue je Lieferant. */
export function deliverySchedule(db: DB, today = isoToday()): DeliverySchedule {
  const rows = db
    .prepare(
      `SELECT o.id, o.number, o.status, o.supplier_id, s.name AS supplier_name, o.project_id,
         (SELECT number FROM projects WHERE id = o.project_id) AS project_number,
         o.order_date, o.expected_date, o.delivery_time, o.confirmation_number, o.confirmation_date, o.confirmed_date,
         (SELECT COUNT(*) FROM order_date_changes WHERE order_id = o.id) AS postponements,
         COALESCE((SELECT SUM(MAX(quantity - received_quantity, 0) * unit_price_net) FROM purchase_order_lines WHERE order_id = o.id), 0) AS open_net
       FROM purchase_orders o JOIN suppliers s ON s.id = o.supplier_id
       WHERE o.status IN ('ordered', 'partially_received')`,
    )
    .all() as Omit<ScheduleItem, keyof DeliveryInfo>[];
  const items = rows
    .map((r) => ({ ...r, ...deliveryInfo(r, today) }))
    .sort(
      (a, b) =>
        STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) ||
        (a.due_date ?? '9999').localeCompare(b.due_date ?? '9999') ||
        a.id - b.id,
    );
  const counts = Object.fromEntries(STATE_ORDER.map((s) => [s, 0])) as Record<DeliveryState, number>;
  for (const i of items) counts[i.state]++;
  return { items, counts, reliability: supplierReliability(db) };
}

/**
 * Termintreue: Vergleicht bei vollständig gelieferten Bestellungen den letzten Wareneingang mit dem
 * zuerst zugesagten Termin (erste AB, sonst Wunschtermin). Spätere Verschiebungen zählen also als Verspätung.
 */
export function supplierReliability(db: DB): SupplierReliability[] {
  const rows = db
    .prepare(
      `SELECT o.supplier_id, s.name AS supplier_name, o.status, o.order_date, o.expected_date, o.delivery_time,
         o.confirmation_number, o.confirmation_date, o.confirmed_date,
         (SELECT old_date FROM order_date_changes WHERE order_id = o.id AND old_date IS NOT NULL ORDER BY id LIMIT 1) AS first_confirmed,
         (SELECT COUNT(*) FROM order_date_changes WHERE order_id = o.id) AS postponements,
         (SELECT MAX(receipt_date) FROM goods_receipts WHERE order_id = o.id) AS delivered_on
       FROM purchase_orders o JOIN suppliers s ON s.id = o.supplier_id
       WHERE o.status IN ('ordered', 'partially_received', 'received')`,
    )
    .all() as (ScheduleFields & {
    supplier_id: number;
    supplier_name: string;
    first_confirmed: string | null;
    postponements: number;
    delivered_on: string | null;
  })[];
  const bySupplier = new Map<number, SupplierReliability & { delaySum: number; late: number }>();
  for (const r of rows) {
    const s =
      bySupplier.get(r.supplier_id) ??
      { supplier_id: r.supplier_id, supplier_name: r.supplier_name, deliveries: 0, on_time: 0, on_time_pct: null, avg_delay_days: null, postponements: 0, delaySum: 0, late: 0 };
    bySupplier.set(r.supplier_id, s);
    s.postponements += r.postponements;
    if (r.status !== 'received' || !r.delivered_on) continue;
    const promised = r.first_confirmed ?? dueDateOf(r).date;
    if (!promised) continue;
    s.deliveries++;
    const delay = daysBetween(promised, r.delivered_on);
    if (delay <= 0) s.on_time++;
    else {
      s.late++;
      s.delaySum += delay;
    }
  }
  return [...bySupplier.values()]
    .filter((s) => s.deliveries > 0 || s.postponements > 0)
    .map(({ delaySum, late, ...s }) => ({
      ...s,
      on_time_pct: s.deliveries ? Math.round((s.on_time / s.deliveries) * 1000) / 10 : null,
      avg_delay_days: late ? Math.round((delaySum / late) * 10) / 10 : null,
    }))
    .sort((a, b) => (a.on_time_pct ?? 101) - (b.on_time_pct ?? 101) || a.supplier_name.localeCompare(b.supplier_name));
}
