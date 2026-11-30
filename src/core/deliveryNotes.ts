// Lieferscheine an Kunden: aus einer Auftragsbestätigung (SevDesk) oder frei erfasst, mit Teillieferungen,
// fortlaufender Nummer und Lagerabgang für Lagerartikel. Rechnungen schreibt weiterhin SevDesk.
import { DB, getSetting, logEvent, setSetting } from './db';
import { getArticle } from './masterdata';
import { enqueue } from './outbox';
import { isoToday } from './purchasing';
import { SevdeskClient, SevdeskOrderPosition } from './sevdesk/client';

export type DeliveryNoteStatus = 'draft' | 'issued' | 'cancelled';

export interface DeliveryNoteLineInput {
  article_id?: number | null;
  part_number?: string | null;
  description?: string;
  long_text?: string | null;
  quantity: number;
  unit?: string | null;
  /** Position der Auftragsbestätigung in SevDesk (für Teillieferungen). */
  source_pos_id?: string | null;
}

export interface DeliveryNoteInput {
  customer_contact_id: number;
  project_id?: number | null;
  note_date?: string | null;
  contact_person?: string | null;
  delivery_address?: string | null;
  customer_reference?: string | null;
  shipping_method?: string | null;
  notes?: string | null;
  /** Auftragsbestätigung in SevDesk, aus der die Positionen stammen. */
  source_sevdesk_order_id?: string | null;
  source_order_number?: string | null;
  lines: DeliveryNoteLineInput[];
}

export interface DeliveryNoteLine {
  id: number;
  note_id: number;
  position: number;
  article_id: number | null;
  part_number: string | null;
  description: string;
  long_text: string | null;
  quantity: number;
  unit: string | null;
  source_pos_id: string | null;
}

export interface DeliveryNote {
  id: number;
  number: string;
  status: DeliveryNoteStatus;
  customer_contact_id: number;
  project_id: number | null;
  note_date: string | null;
  contact_person: string | null;
  delivery_address: string | null;
  customer_reference: string | null;
  shipping_method: string | null;
  notes: string | null;
  source_sevdesk_order_id: string | null;
  source_order_number: string | null;
  created_at: string;
}

export interface DeliveryNoteDetail extends DeliveryNote {
  customer: { id: number; name: string; customer_number: string | null; street: string | null; zip: string | null; city: string | null; country: string | null };
  project_number: string | null;
  project_name: string | null;
  lines: DeliveryNoteLine[];
}

export interface DeliveryNoteListItem extends DeliveryNote {
  customer_name: string;
  project_number: string | null;
  line_count: number;
}

export const DRAFT_PREFIX = 'Entwurf-';

// --- Nummernkreis -----------------------------------------------------------------

function format(db: DB, year: number, n: number): string {
  return `${getSetting(db, 'delivery_prefix') || 'LS'}-${year}-${String(n).padStart(4, '0')}`;
}

function counter(db: DB, year: number): number {
  return Number(getSetting(db, `delivery_counter_${year}`) ?? '0');
}

export function peekNextDeliveryNumber(db: DB, now = new Date()) {
  const year = now.getFullYear();
  const next = counter(db, year) + 1;
  return { year, next, number: format(db, year, next) };
}

/** Ab welcher laufenden Nummer im aktuellen Jahr weitergezählt wird; zurückdrehen geht nicht. */
export function setNextDeliveryNumber(db: DB, next: number, now = new Date()) {
  const n = Number(next);
  if (!Number.isInteger(n) || n < 1 || n > 999999) throw new Error('Bitte eine ganze Zahl ab 1 angeben');
  const year = now.getFullYear();
  const last = counter(db, year);
  if (n <= last) throw new Error(`Die Nummer ${format(db, year, last)} ist schon vergeben. Weiterzählen geht nur ab ${last + 1}.`);
  setSetting(db, `delivery_counter_${year}`, String(n - 1));
  return peekNextDeliveryNumber(db, now);
}

function takeNumber(db: DB, date: string): string {
  const year = Number(date.slice(0, 4));
  let n = counter(db, year);
  const exists = db.prepare('SELECT 1 FROM delivery_notes WHERE number = ?');
  let number: string;
  do {
    n++;
    number = format(db, year, n);
  } while (exists.get(number));
  setSetting(db, `delivery_counter_${year}`, String(n));
  return number;
}

// --- Anlegen, Bearbeiten ------------------------------------------------------------

const text = (v: string | null | undefined) => (typeof v === 'string' && v.trim() ? v.trim() : null);

function customerOf(db: DB, id: number) {
  const c = db.prepare('SELECT id, name, customer_number, street, zip, city, country, sevdesk_id FROM contacts WHERE id = ?').get(id) as
    | (DeliveryNoteDetail['customer'] & { sevdesk_id: string | null })
    | undefined;
  if (!c) throw new Error('Kunde nicht gefunden');
  return c;
}

function validate(db: DB, input: DeliveryNoteInput) {
  customerOf(db, Number(input.customer_contact_id));
  const projectId = input.project_id ? Number(input.project_id) : null;
  if (projectId) {
    const p = db.prepare('SELECT customer_contact_id FROM projects WHERE id = ?').get(projectId) as { customer_contact_id: number | null } | undefined;
    if (!p) throw new Error('Projekt nicht gefunden');
    if (p.customer_contact_id && p.customer_contact_id !== Number(input.customer_contact_id)) {
      throw new Error('Das Projekt gehört zu einem anderen Kunden');
    }
  }
  // Eine übernommene Auftragsbestätigung muss zum Projekt (und damit zum Kunden) des Lieferscheins gehören,
  // sonst würden Liefermengen gegen die AB eines anderen Kunden gezählt.
  const sourceId = text(input.source_sevdesk_order_id);
  if (sourceId) {
    const linked = projectId
      && db.prepare(`SELECT 1 FROM project_documents WHERE project_id = ? AND sevdesk_type = 'Order' AND sevdesk_id = ?`).get(projectId, sourceId);
    if (!linked) throw new Error('Die übernommene Auftragsbestätigung gehört nicht zum gewählten Projekt – bitte Positionen erneut übernehmen');
  }
  if (input.note_date && !/^\d{4}-\d{2}-\d{2}$/.test(input.note_date)) throw new Error('Lieferdatum ungültig');
  if (!input.lines?.length) throw new Error('Der Lieferschein braucht mindestens eine Position');
  const lines = input.lines.map((l, i) => {
    const quantity = Number(l.quantity);
    if (!(quantity > 0)) throw new Error(`Position ${i + 1}: Menge muss größer als 0 sein`);
    const article = l.article_id ? getArticle(db, Number(l.article_id)) : undefined;
    const description = text(l.description) ?? article?.name ?? null;
    if (!description) throw new Error(`Position ${i + 1}: Bezeichnung fehlt`);
    return {
      article_id: article?.id ?? null,
      part_number: text(l.part_number) ?? article?.part_number ?? null,
      description,
      long_text: l.long_text?.replace(/\s+$/, '') || null,
      quantity,
      unit: text(l.unit),
      source_pos_id: sourceId ? text(l.source_pos_id) : null,
    };
  });
  return { projectId, lines };
}

function writeLines(db: DB, noteId: number, lines: ReturnType<typeof validate>['lines']) {
  db.prepare('DELETE FROM delivery_note_lines WHERE note_id = ?').run(noteId);
  const stmt = db.prepare(
    `INSERT INTO delivery_note_lines (note_id, position, article_id, part_number, description, long_text, quantity, unit, source_pos_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  lines.forEach((l, i) => stmt.run(noteId, i + 1, l.article_id, l.part_number, l.description, l.long_text, l.quantity, l.unit, l.source_pos_id));
}

const HEADER = ['note_date', 'contact_person', 'delivery_address', 'customer_reference', 'shipping_method', 'notes', 'source_sevdesk_order_id', 'source_order_number'] as const;

export function createDeliveryNote(db: DB, input: DeliveryNoteInput): DeliveryNoteDetail {
  const { projectId, lines } = validate(db, input);
  return db.transaction(() => {
    const id = Number(
      db
        .prepare(
          `INSERT INTO delivery_notes (number, customer_contact_id, project_id, ${HEADER.join(', ')})
           VALUES (?, ?, ?, ${HEADER.map(() => '?').join(', ')})`,
        )
        .run(`${DRAFT_PREFIX}tmp-${Date.now()}-${Math.random()}`, input.customer_contact_id, projectId, ...HEADER.map((k) => text(input[k]))).lastInsertRowid,
    );
    db.prepare('UPDATE delivery_notes SET number = ? WHERE id = ?').run(`${DRAFT_PREFIX}${id}`, id);
    writeLines(db, id, lines);
    return getDeliveryNote(db, id);
  })();
}

export function updateDeliveryNote(db: DB, id: number, input: DeliveryNoteInput): DeliveryNoteDetail {
  const note = row(db, id);
  if (note.status !== 'draft') throw new Error('Nur Entwürfe können bearbeitet werden');
  const { projectId, lines } = validate(db, input);
  return db.transaction(() => {
    db.prepare(
      `UPDATE delivery_notes SET customer_contact_id = ?, project_id = ?, ${HEADER.map((k) => `${k} = ?`).join(', ')},
         updated_at = datetime('now') WHERE id = ?`,
    ).run(input.customer_contact_id, projectId, ...HEADER.map((k) => text(input[k])), id);
    writeLines(db, id, lines);
    return getDeliveryNote(db, id);
  })();
}

export function deleteDeliveryDraft(db: DB, id: number): void {
  if (row(db, id).status !== 'draft') throw new Error('Nur Entwürfe können gelöscht werden');
  db.prepare('DELETE FROM delivery_notes WHERE id = ?').run(id);
}

/** Bucht den Lagerabgang für Lagerartikel beim Ausstellen. */
function bookStock(db: DB, note: DeliveryNoteDetail) {
  const byArticle = new Map<number, { delta: number; movementIds: number[] }>();
  for (const l of note.lines) {
    if (!l.article_id) continue;
    const a = getArticle(db, l.article_id);
    if (!a.is_stock_item || !a.stock_enabled) continue;
    const delta = -l.quantity;
    const movementId = Number(
      db
        .prepare(`INSERT INTO stock_movements (article_id, quantity, reason, reference_type, reference_id) VALUES (?, ?, ?, 'delivery_note', ?)`)
        .run(l.article_id, delta, 'delivery_note', note.id).lastInsertRowid,
    );
    db.prepare(`UPDATE articles SET stock = stock + ?, updated_at = datetime('now') WHERE id = ?`).run(delta, l.article_id);
    const agg = byArticle.get(l.article_id) ?? { delta: 0, movementIds: [] };
    agg.delta += delta;
    agg.movementIds.push(movementId);
    byArticle.set(l.article_id, agg);
  }
  for (const [articleId, agg] of byArticle) enqueue(db, 'stock_delta', { articleId, delta: agg.delta, movementIds: agg.movementIds });
}

/**
 * Bucht beim Stornieren genau die Abgänge zurück, die beim Ausstellen gebucht wurden – unabhängig davon,
 * ob ein Artikel inzwischen anders geführt wird.
 */
function reverseStock(db: DB, noteId: number) {
  const booked = db
    .prepare(
      `SELECT article_id, SUM(quantity) AS qty FROM stock_movements
       WHERE reference_type = 'delivery_note' AND reference_id = ? AND reason = 'delivery_note' GROUP BY article_id`,
    )
    .all(noteId) as { article_id: number; qty: number }[];
  for (const b of booked) {
    if (!b.qty) continue;
    const delta = -b.qty;
    const movementId = Number(
      db
        .prepare(`INSERT INTO stock_movements (article_id, quantity, reason, reference_type, reference_id) VALUES (?, ?, 'delivery_note_cancelled', 'delivery_note', ?)`)
        .run(b.article_id, delta, noteId).lastInsertRowid,
    );
    db.prepare(`UPDATE articles SET stock = stock + ?, updated_at = datetime('now') WHERE id = ?`).run(delta, b.article_id);
    enqueue(db, 'stock_delta', { articleId: b.article_id, delta, movementIds: [movementId] });
  }
}

/** Entwurf → ausgestellt: fortlaufende Nummer, Lieferdatum, Lagerabgang. */
export function issueDeliveryNote(db: DB, id: number, today = isoToday()): DeliveryNoteDetail {
  const note = getDeliveryNote(db, id);
  if (note.status !== 'draft') throw new Error('Lieferschein wurde bereits ausgestellt');
  db.transaction(() => {
    const date = note.note_date ?? today;
    const number = takeNumber(db, date);
    db.prepare(`UPDATE delivery_notes SET status = 'issued', number = ?, note_date = ?, updated_at = datetime('now') WHERE id = ?`).run(number, date, id);
    bookStock(db, note);
    logEvent(db, 'delivery.issued', `Lieferschein ${number} ausgestellt`, { id });
  })();
  return getDeliveryNote(db, id);
}

/** Storniert einen ausgestellten Lieferschein und bucht den Lagerabgang zurück. Die Nummer bleibt belegt. */
export function cancelDeliveryNote(db: DB, id: number): DeliveryNoteDetail {
  const note = getDeliveryNote(db, id);
  if (note.status !== 'issued') throw new Error('Nur ausgestellte Lieferscheine können storniert werden');
  db.transaction(() => {
    db.prepare(`UPDATE delivery_notes SET status = 'cancelled', updated_at = datetime('now') WHERE id = ?`).run(id);
    reverseStock(db, note.id);
    logEvent(db, 'delivery.cancelled', `Lieferschein ${note.number} storniert`, { id });
  })();
  return getDeliveryNote(db, id);
}

// --- Lesen ----------------------------------------------------------------------------

function row(db: DB, id: number): DeliveryNote {
  const n = db.prepare('SELECT * FROM delivery_notes WHERE id = ?').get(id) as DeliveryNote | undefined;
  if (!n) throw new Error(`Lieferschein ${id} nicht gefunden`);
  return n;
}

export function getDeliveryNote(db: DB, id: number): DeliveryNoteDetail {
  const note = row(db, id);
  const { sevdesk_id: _s, ...customer } = customerOf(db, note.customer_contact_id);
  const project = note.project_id
    ? (db.prepare('SELECT number, name FROM projects WHERE id = ?').get(note.project_id) as { number: string; name: string } | undefined)
    : undefined;
  return {
    ...note,
    customer,
    project_number: project?.number ?? null,
    project_name: project?.name ?? null,
    lines: db.prepare('SELECT * FROM delivery_note_lines WHERE note_id = ? ORDER BY position').all(id) as DeliveryNoteLine[],
  };
}

export function listDeliveryNotes(db: DB, filter: { project_id?: number; status?: DeliveryNoteStatus } = {}): DeliveryNoteListItem[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.project_id) (where.push('n.project_id = ?'), params.push(filter.project_id));
  if (filter.status) (where.push('n.status = ?'), params.push(filter.status));
  return db
    .prepare(
      `SELECT n.*, c.name AS customer_name, p.number AS project_number,
         (SELECT COUNT(*) FROM delivery_note_lines WHERE note_id = n.id) AS line_count
       FROM delivery_notes n JOIN contacts c ON c.id = n.customer_contact_id LEFT JOIN projects p ON p.id = n.project_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY n.id DESC`,
    )
    .all(...params) as DeliveryNoteListItem[];
}

/** Vorschlag für einen neuen Lieferschein: Lieferanschrift aus dem Kunden, Kunde aus dem Projekt. */
export function deliveryDefaults(db: DB, customerId: number) {
  const c = customerOf(db, customerId);
  return {
    delivery_address: [c.name, c.street, [c.zip, c.city].filter(Boolean).join(' '), c.country && !/^deutschland$/i.test(c.country) ? c.country : '']
      .filter(Boolean)
      .join('\n'),
  };
}

// --- Positionen aus der Auftragsbestätigung ------------------------------------------------

export interface SourcePosition {
  source_pos_id: string;
  position: number;
  article_id: number | null;
  part_number: string | null;
  description: string;
  long_text: string | null;
  unit: string | null;
  ordered: number;
  /** Bereits mit ausgestellten Lieferscheinen geliefert. */
  delivered: number;
  open: number;
}

function stripHtml(s: string | null | undefined): string | null {
  if (!s) return null;
  const t = s
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|div)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return t || null;
}

/**
 * Positionen einer Auftragsbestätigung aus SevDesk mit bereits gelieferter und offener Menge.
 * Geliefert zählt nur, was auf ausgestellten (nicht stornierten) Lieferscheinen zu dieser AB steht.
 */
export async function sourcePositions(db: DB, client: SevdeskClient, sevdeskOrderId: string): Promise<SourcePosition[]> {
  const positions = await client.listOrderPositions(sevdeskOrderId);
  const delivered = new Map(
    (
      db
        .prepare(
          `SELECT l.source_pos_id AS pos, SUM(l.quantity) AS qty FROM delivery_note_lines l JOIN delivery_notes n ON n.id = l.note_id
           WHERE n.status = 'issued' AND n.source_sevdesk_order_id = ? AND l.source_pos_id IS NOT NULL GROUP BY l.source_pos_id`,
        )
        .all(String(sevdeskOrderId)) as { pos: string; qty: number }[]
    ).map((r) => [r.pos, r.qty]),
  );
  const articleBySevdesk = db.prepare('SELECT id, part_number FROM articles WHERE sevdesk_id = ?');
  // SevDesk zählt positionNumber je nach Beleg ab 0 oder 1 – sortieren und neu durchnummerieren.
  const sorted = [...positions].sort((a, b) => Number(a.positionNumber ?? 0) - Number(b.positionNumber ?? 0));
  return sorted
    .map((p: SevdeskOrderPosition, i) => {
      const ordered = Number(p.quantity ?? 0);
      const article = p.part?.id ? (articleBySevdesk.get(String(p.part.id)) as { id: number; part_number: string | null } | undefined) : undefined;
      const done = delivered.get(String(p.id)) ?? 0;
      return {
        source_pos_id: String(p.id),
        position: i + 1,
        article_id: article?.id ?? null,
        part_number: article?.part_number ?? null,
        description: (p.name ?? '').trim() || stripHtml(p.text)?.split('\n')[0] || 'Position',
        long_text: p.name ? stripHtml(p.text) : null,
        unit: p.unity?.name ?? null,
        ordered,
        delivered: done,
        open: Math.max(0, Math.round((ordered - done) * 1000) / 1000),
      };
    })
    .filter((p) => p.ordered > 0);
}
