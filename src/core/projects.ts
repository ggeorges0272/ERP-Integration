import { DB, getSetting, logEvent, setSetting } from './db';
import { round, SevdeskClient, SevdeskSalesDocument } from './sevdesk/client';
import { deliveryInfo, DeliveryInfo } from './schedule';
import { projectHours, ProjectHours } from './timesheets';

/**
 * Projekte = Kundenaufträge mit Nachkalkulation.
 * Umsatz kommt aus SevDesk (Angebote/Auftragsbestätigungen als Plan, Rechnungen als Ist),
 * Kosten aus den Bestellungen (Plan) und Lieferantenrechnungen (Ist) dieser App plus weiteren Kosten.
 */

export type ProjectStatus = 'open' | 'done';
export type DocType = 'Invoice' | 'Order';

export interface Project {
  id: number;
  number: string;
  name: string;
  customer_contact_id: number | null;
  status: ProjectStatus;
  notes: string | null;
  /** Geplante eigene Stunden und Satz dafür (leer = Standardsatz aus den Einstellungen). */
  planned_hours: number | null;
  planned_hourly_cost: number | null;
  created_at: string;
}

export interface ProjectDocument {
  id: number;
  project_id: number;
  sevdesk_type: DocType;
  sevdesk_id: string;
  kind: string | null;
  number: string | null;
  doc_date: string | null;
  status: string | null;
  sum_net: number;
  sum_gross: number;
  counts: number;
  deleted_in_sevdesk: number;
}

export interface ProjectCost {
  id: number;
  project_id: number;
  cost_date: string;
  description: string;
  amount_net: number;
  /** 1 = nur geplant (z. B. erwartete eigene Stunden), zählt nicht zum Ist. */
  planned: number;
}

export interface ProjectFigures {
  revenuePlan: number;
  revenueActual: number;
  costPlan: number;
  costActual: number;
  /** Bestellt, aber noch nicht in Rechnung gestellt (offene Verpflichtungen). */
  costOpen: number;
  marginPlan: number;
  marginActual: number;
  marginPlanPct: number | null;
  marginActualPct: number | null;
  /** Eigene Stunden (in costPlan/costActual enthalten). */
  hoursPlan: number | null;
  hoursActual: number;
  laborPlan: number;
  laborActual: number;
}

export interface ProjectListItem extends Project {
  customer_name: string | null;
  figures: ProjectFigures;
}

export interface ProjectOrder extends DeliveryInfo {
  id: number;
  number: string;
  status: string;
  supplier_name: string;
  order_date: string | null;
  total_net: number;
  invoiced_net: number;
}

export interface ProjectInvoice {
  id: number;
  invoice_number: string;
  invoice_date: string;
  supplier_name: string;
  sum_net: number;
  order_number: string | null;
}

export interface ProjectDetail extends ProjectListItem {
  customer_sevdesk_id: string | null;
  documents: ProjectDocument[];
  orders: ProjectOrder[];
  supplierInvoices: ProjectInvoice[];
  costs: ProjectCost[];
  hours: ProjectHours;
}

export const DOC_KIND_LABEL: Record<string, string> = {
  AN: 'Angebot',
  AB: 'Auftragsbestätigung',
  LI: 'Lieferschein',
  RE: 'Rechnung',
  AR: 'Abschlagsrechnung',
  TR: 'Teilrechnung',
  ER: 'Schlussrechnung',
  SR: 'Stornorechnung',
  MA: 'Mahnung',
  WKR: 'Wiederkehrende Rechnung',
};

const INVOICE_STATUS: Record<string, string> = { '100': 'Entwurf', '200': 'Offen', '750': 'Teilweise bezahlt', '1000': 'Bezahlt' };
const ORDER_STATUS: Record<string, string> = {
  '100': 'Entwurf',
  '200': 'Versendet',
  '300': 'Abgelehnt',
  '500': 'Angenommen',
  '750': 'Teilweise berechnet',
  '1000': 'Berechnet',
};

export function docStatusLabel(type: DocType, status: string | null): string {
  if (!status) return '';
  return (type === 'Invoice' ? INVOICE_STATUS : ORDER_STATUS)[status] ?? status;
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Wandelt einen SevDesk-Beleg in die gespeicherte Kurzform. */
export function toDocument(type: DocType, d: SevdeskSalesDocument) {
  const kind = (type === 'Invoice' ? d.invoiceType : d.orderType) ?? null;
  let sumNet = round(num(d.sumNet), 2);
  let sumGross = round(num(d.sumGross), 2);
  // Stornorechnungen mindern den Umsatz, egal mit welchem Vorzeichen SevDesk sie liefert.
  if (kind === 'SR') {
    sumNet = -Math.abs(sumNet);
    sumGross = -Math.abs(sumGross);
  }
  return {
    sevdesk_type: type,
    sevdesk_id: String(d.id),
    kind,
    number: (type === 'Invoice' ? d.invoiceNumber : d.orderNumber) ?? null,
    doc_date: ((type === 'Invoice' ? d.invoiceDate : d.orderDate) ?? '').slice(0, 10) || null,
    status: d.status == null ? null : String(d.status),
    sum_net: sumNet,
    sum_gross: sumGross,
  };
}

/** Ob ein Beleg standardmäßig in die Kalkulation eingeht. */
export function countsByDefault(doc: { sevdesk_type: DocType; kind: string | null; status: string | null }): boolean {
  if (doc.sevdesk_type === 'Invoice') return doc.status !== '100' && doc.kind !== 'MA';
  return (doc.kind === 'AN' || doc.kind === 'AB') && doc.status !== '300';
}

// ---------------------------------------------------------------------------
// Projekte
// ---------------------------------------------------------------------------

function nextProjectNumber(db: DB, now = new Date()): string {
  const year = now.getFullYear();
  const key = `project_counter_${year}`;
  let n = Number(getSetting(db, key) ?? '0');
  const exists = db.prepare('SELECT 1 FROM projects WHERE number = ?');
  let number: string;
  do {
    n++;
    number = `P-${year}-${String(n).padStart(4, '0')}`;
  } while (exists.get(number));
  setSetting(db, key, String(n));
  return number;
}

export interface ProjectInput {
  name: string;
  customer_contact_id?: number | null;
  notes?: string | null;
  planned_hours?: number | null;
  planned_hourly_cost?: number | null;
}

function optionalNumber(v: unknown, label: string): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${label} ungültig`);
  return round(n, 2);
}

function validateProject(db: DB, input: ProjectInput) {
  const name = input.name?.trim();
  if (!name) throw new Error('Bitte einen Projektnamen angeben');
  const customer = input.customer_contact_id ? Number(input.customer_contact_id) : null;
  if (customer && !db.prepare('SELECT 1 FROM contacts WHERE id = ?').get(customer)) throw new Error('Kunde nicht gefunden');
  return {
    name,
    customer,
    notes: input.notes?.trim() || null,
    planned_hours: optionalNumber(input.planned_hours, 'Plan-Stunden'),
    planned_hourly_cost: optionalNumber(input.planned_hourly_cost, 'Stundensatz'),
  };
}

export function createProject(db: DB, input: ProjectInput): ProjectDetail {
  const v = validateProject(db, input);
  const id = db.transaction(() => {
    const number = nextProjectNumber(db);
    const r = db
      .prepare('INSERT INTO projects (number, name, customer_contact_id, notes, planned_hours, planned_hourly_cost) VALUES (?, ?, ?, ?, ?, ?)')
      .run(number, v.name, v.customer, v.notes, v.planned_hours, v.planned_hourly_cost);
    logEvent(db, 'project.created', `Projekt ${number} angelegt`, { id: Number(r.lastInsertRowid) });
    return Number(r.lastInsertRowid);
  })();
  return getProject(db, id);
}

export function updateProject(db: DB, id: number, input: ProjectInput): ProjectDetail {
  const p = getProjectRow(db, id);
  const v = validateProject(db, input);
  if (p.customer_contact_id !== v.customer && countRows(db, 'project_documents', id) > 0) {
    throw new Error('Der Kunde kann nicht mehr gewechselt werden, solange SevDesk-Belege verknüpft sind');
  }
  db.prepare(
    `UPDATE projects SET name = ?, customer_contact_id = ?, notes = ?, planned_hours = ?, planned_hourly_cost = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(v.name, v.customer, v.notes, v.planned_hours, v.planned_hourly_cost, id);
  return getProject(db, id);
}

export function setProjectStatus(db: DB, id: number, status: ProjectStatus): ProjectDetail {
  getProjectRow(db, id);
  if (status !== 'open' && status !== 'done') throw new Error('Unbekannter Status');
  db.prepare(`UPDATE projects SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(status, id);
  return getProject(db, id);
}

/** Löscht ein Projekt nur, wenn ihm keine Bestellungen oder Rechnungen zugeordnet sind. */
export function deleteProject(db: DB, id: number): void {
  getProjectRow(db, id);
  const used =
    (db.prepare('SELECT COUNT(*) AS n FROM purchase_orders WHERE project_id = ?').get(id) as { n: number }).n +
    (db.prepare('SELECT COUNT(*) AS n FROM supplier_invoices WHERE project_id = ?').get(id) as { n: number }).n;
  if (used) throw new Error('Dem Projekt sind noch Bestellungen oder Rechnungen zugeordnet');
  if ((db.prepare('SELECT COUNT(*) AS n FROM time_entries WHERE project_id = ?').get(id) as { n: number }).n) {
    throw new Error('Auf das Projekt sind noch Stunden gebucht');
  }
  if ((db.prepare('SELECT COUNT(*) AS n FROM delivery_notes WHERE project_id = ?').get(id) as { n: number }).n) {
    throw new Error('Dem Projekt sind noch Lieferscheine zugeordnet');
  }
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

function countRows(db: DB, table: 'project_documents' | 'project_costs', projectId: number): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).get(projectId) as { n: number }).n;
}

function getProjectRow(db: DB, id: number): Project {
  const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Project | undefined;
  if (!p) throw new Error(`Projekt ${id} nicht gefunden`);
  return p;
}

/** Ordnet eine Bestellung einem Projekt zu (auch nach dem Bestellen), null hebt die Zuordnung auf. */
export function setOrderProject(db: DB, orderId: number, projectId: number | null): void {
  if (projectId) getProjectRow(db, projectId);
  const r = db
    .prepare(`UPDATE purchase_orders SET project_id = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(projectId || null, orderId);
  if (!r.changes) throw new Error(`Bestellung ${orderId} nicht gefunden`);
}

/** Lieferantenrechnung ohne Bestellung einem Projekt zuordnen. */
export function setInvoiceProject(db: DB, invoiceId: number, projectId: number | null): void {
  if (projectId) getProjectRow(db, projectId);
  const inv = db.prepare('SELECT order_id FROM supplier_invoices WHERE id = ?').get(invoiceId) as { order_id: number | null } | undefined;
  if (inv?.order_id) throw new Error('Diese Rechnung gehört zu einer Bestellung; ordne bitte die Bestellung dem Projekt zu');
  const r = db.prepare('UPDATE supplier_invoices SET project_id = ? WHERE id = ?').run(projectId || null, invoiceId);
  if (!r.changes) throw new Error(`Rechnung ${invoiceId} nicht gefunden`);
}

// --- weitere Kosten ------------------------------------------------------------

export function addProjectCost(
  db: DB,
  projectId: number,
  input: { cost_date: string; description: string; amount_net: number; planned?: boolean },
): ProjectDetail {
  getProjectRow(db, projectId);
  const description = input.description?.trim();
  if (!description) throw new Error('Bitte eine Beschreibung angeben');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.cost_date ?? '')) throw new Error('Datum fehlt oder ist ungültig');
  const amount = Number(input.amount_net);
  if (!Number.isFinite(amount)) throw new Error('Betrag ungültig');
  db.prepare('INSERT INTO project_costs (project_id, cost_date, description, amount_net, planned) VALUES (?, ?, ?, ?, ?)').run(
    projectId,
    input.cost_date,
    description,
    round(amount, 2),
    input.planned ? 1 : 0,
  );
  return getProject(db, projectId);
}

export function deleteProjectCost(db: DB, costId: number): void {
  db.prepare('DELETE FROM project_costs WHERE id = ?').run(costId);
}

// --- Belege aus SevDesk -----------------------------------------------------------

function customerSevdeskId(db: DB, projectId: number): string {
  const p = getProjectRow(db, projectId);
  if (!p.customer_contact_id) throw new Error('Bitte zuerst einen Kunden für das Projekt wählen');
  const c = db.prepare('SELECT sevdesk_id FROM contacts WHERE id = ?').get(p.customer_contact_id) as
    | { sevdesk_id: string | null }
    | undefined;
  if (!c?.sevdesk_id) throw new Error('Der Kunde ist noch nicht in SevDesk angelegt (bitte synchronisieren)');
  return c.sevdesk_id;
}

export interface AvailableDocument extends ReturnType<typeof toDocument> {
  linked: boolean;
  /** Bereits einem anderen Projekt zugeordnet (Projektnummer). */
  otherProject: string | null;
}

/**
 * Holt Angebote, Aufträge und Rechnungen des Kunden aus SevDesk, aktualisiert die verknüpften Belege
 * dieses Projekts und liefert alle Belege des Kunden zur Auswahl.
 */
export async function refreshProjectDocuments(db: DB, client: SevdeskClient, projectId: number): Promise<AvailableDocument[]> {
  const contactId = customerSevdeskId(db, projectId);
  const [invoices, orders] = await Promise.all([client.listInvoicesOf(contactId), client.listOrdersOf(contactId)]);
  const all = [...invoices.map((d) => toDocument('Invoice', d)), ...orders.map((d) => toDocument('Order', d))];
  const key = (t: string, id: string) => `${t}:${id}`;
  const byKey = new Map(all.map((d) => [key(d.sevdesk_type, d.sevdesk_id), d]));

  db.transaction(() => {
    const linked = db.prepare('SELECT * FROM project_documents WHERE project_id = ?').all(projectId) as ProjectDocument[];
    const upd = db.prepare(
      `UPDATE project_documents SET kind = ?, number = ?, doc_date = ?, status = ?, sum_net = ?, sum_gross = ?,
         deleted_in_sevdesk = 0, updated_at = datetime('now') WHERE id = ?`,
    );
    const gone = db.prepare(`UPDATE project_documents SET deleted_in_sevdesk = 1, updated_at = datetime('now') WHERE id = ?`);
    for (const l of linked) {
      const d = byKey.get(key(l.sevdesk_type, l.sevdesk_id));
      if (d) upd.run(d.kind, d.number, d.doc_date, d.status, d.sum_net, d.sum_gross, l.id);
      else gone.run(l.id);
    }
  })();

  const owners = new Map(
    (
      db
        .prepare(
          `SELECT d.sevdesk_type, d.sevdesk_id, d.project_id, p.number FROM project_documents d JOIN projects p ON p.id = d.project_id`,
        )
        .all() as { sevdesk_type: string; sevdesk_id: string; project_id: number; number: string }[]
    ).map((r) => [key(r.sevdesk_type, r.sevdesk_id), r]),
  );
  return all
    .map((d) => {
      const o = owners.get(key(d.sevdesk_type, d.sevdesk_id));
      return { ...d, linked: o?.project_id === projectId, otherProject: o && o.project_id !== projectId ? o.number : null };
    })
    .sort((a, b) => (b.doc_date ?? '').localeCompare(a.doc_date ?? ''));
}

/** Verknüpft einen Kundenbeleg (aus refreshProjectDocuments) mit dem Projekt. */
export function linkDocument(db: DB, projectId: number, doc: ReturnType<typeof toDocument>): ProjectDetail {
  getProjectRow(db, projectId);
  if (doc.sevdesk_type !== 'Invoice' && doc.sevdesk_type !== 'Order') throw new Error('Unbekannter Belegtyp');
  if (!doc.sevdesk_id) throw new Error('Beleg ohne SevDesk-ID');
  const other = db
    .prepare(
      `SELECT p.number FROM project_documents d JOIN projects p ON p.id = d.project_id
       WHERE d.sevdesk_type = ? AND d.sevdesk_id = ? AND d.project_id != ?`,
    )
    .get(doc.sevdesk_type, String(doc.sevdesk_id), projectId) as { number: string } | undefined;
  if (other) throw new Error(`Dieser Beleg gehört schon zu Projekt ${other.number}`);
  db.prepare(
    `INSERT INTO project_documents (project_id, sevdesk_type, sevdesk_id, kind, number, doc_date, status, sum_net, sum_gross, counts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (project_id, sevdesk_type, sevdesk_id) DO NOTHING`,
  ).run(
    projectId,
    doc.sevdesk_type,
    String(doc.sevdesk_id),
    doc.kind ?? null,
    doc.number ?? null,
    doc.doc_date ?? null,
    doc.status ?? null,
    round(num(doc.sum_net), 2),
    round(num(doc.sum_gross), 2),
    countsByDefault(doc) ? 1 : 0,
  );
  return getProject(db, projectId);
}

export function unlinkDocument(db: DB, documentId: number): void {
  db.prepare('DELETE FROM project_documents WHERE id = ?').run(documentId);
}

/** Beleg in die Kalkulation einrechnen oder nicht (z. B. Abschlagsrechnungen neben der Schlussrechnung). */
export function setDocumentCounts(db: DB, documentId: number, counts: boolean): void {
  db.prepare('UPDATE project_documents SET counts = ? WHERE id = ?').run(counts ? 1 : 0, documentId);
}

/** Aktualisiert die Belege aller offenen Projekte (beim Abgleich). Fehler einzelner Projekte stoppen nichts. */
export async function refreshOpenProjects(db: DB, client: SevdeskClient): Promise<number> {
  const ids = db
    .prepare(
      `SELECT DISTINCT p.id FROM projects p JOIN project_documents d ON d.project_id = p.id WHERE p.status = 'open'`,
    )
    .all() as { id: number }[];
  let ok = 0;
  for (const { id } of ids) {
    try {
      await refreshProjectDocuments(db, client, id);
      ok++;
    } catch (e) {
      logEvent(db, 'project.refresh_failed', `Projekt ${id}: Belege nicht aktualisiert (${(e as Error).message})`);
    }
  }
  return ok;
}

// --- Auswertung ---------------------------------------------------------------

function figures(db: DB, projectId: number): ProjectFigures {
  const docs = db
    .prepare('SELECT * FROM project_documents WHERE project_id = ? AND counts = 1 AND deleted_in_sevdesk = 0')
    .all(projectId) as ProjectDocument[];
  const sum = (list: ProjectDocument[]) => list.reduce((s, d) => s + d.sum_net, 0);
  const confirmations = docs.filter((d) => d.sevdesk_type === 'Order' && d.kind === 'AB');
  const quotes = docs.filter((d) => d.sevdesk_type === 'Order' && d.kind === 'AN');
  const invoices = docs.filter((d) => d.sevdesk_type === 'Invoice');
  const revenueActual = sum(invoices);
  // Plan: Auftragsbestätigung vor Angebot; ohne beides zählt das bereits Berechnete.
  const revenuePlan = confirmations.length ? sum(confirmations) : quotes.length ? sum(quotes) : revenueActual;

  const orders = db
    .prepare(
      `SELECT o.id,
         COALESCE((SELECT SUM(quantity * unit_price_net) FROM purchase_order_lines WHERE order_id = o.id), 0) AS net,
         COALESCE((SELECT SUM(sum_net) FROM supplier_invoices WHERE order_id = o.id), 0) AS invoiced
       FROM purchase_orders o WHERE o.project_id = ? AND o.status != 'cancelled'`,
    )
    .all(projectId) as { id: number; net: number; invoiced: number }[];
  const invoiceCost = (
    db
      .prepare(
        `SELECT COALESCE(SUM(i.sum_net), 0) AS n FROM supplier_invoices i LEFT JOIN purchase_orders o ON o.id = i.order_id
         WHERE COALESCE(i.project_id, o.project_id) = ?`,
      )
      .get(projectId) as { n: number }
  ).n;
  const costs = db.prepare('SELECT amount_net, planned FROM project_costs WHERE project_id = ?').all(projectId) as {
    amount_net: number;
    planned: number;
  }[];
  const extraAll = costs.reduce((s, c) => s + c.amount_net, 0);
  const extraActual = costs.filter((c) => !c.planned).reduce((s, c) => s + c.amount_net, 0);
  // Ohne Bestellung erfasste Rechnungen gehören auch zum Plan.
  const invoicesWithoutOrder = (
    db
      .prepare('SELECT COALESCE(SUM(sum_net), 0) AS n FROM supplier_invoices WHERE project_id = ? AND order_id IS NULL')
      .get(projectId) as { n: number }
  ).n;
  const ordersNet = orders.reduce((s, o) => s + Math.max(o.net, o.invoiced), 0);
  const costOpen = orders.reduce((s, o) => s + Math.max(0, o.net - o.invoiced), 0);

  // Eigene Stunden: Ist = gebuchte Stunden × Satz; Plan = geplante Stunden, mindestens aber das bereits Gebuchte
  // (wie bei Bestellungen: wird der Plan überschritten, rechnet die Prognose mit dem Ist weiter).
  const hours = projectHours(db, projectId);
  const laborPlan = Math.max(hours.laborPlan ?? 0, hours.laborActual);

  const costPlan = round(ordersNet + invoicesWithoutOrder + extraAll + laborPlan, 2);
  const costActual = round(invoiceCost + extraActual + hours.laborActual, 2);
  const rp = round(revenuePlan, 2);
  const ra = round(revenueActual, 2);
  const pct = (m: number, r: number) => (r ? round((m / r) * 100, 1) : null);
  return {
    revenuePlan: rp,
    revenueActual: ra,
    costPlan,
    costActual,
    costOpen: round(costOpen, 2),
    marginPlan: round(rp - costPlan, 2),
    marginActual: round(ra - costActual, 2),
    marginPlanPct: pct(rp - costPlan, rp),
    marginActualPct: pct(ra - costActual, ra),
    hoursPlan: hours.hoursPlan,
    hoursActual: hours.hoursActual,
    laborPlan: round(laborPlan, 2),
    laborActual: hours.laborActual,
  };
}

export function listProjects(db: DB, filter: { status?: ProjectStatus } = {}): ProjectListItem[] {
  const where = filter.status ? 'WHERE p.status = ?' : '';
  const rows = db
    .prepare(
      `SELECT p.*, c.name AS customer_name FROM projects p LEFT JOIN contacts c ON c.id = p.customer_contact_id
       ${where} ORDER BY p.status = 'done', p.id DESC`,
    )
    .all(...(filter.status ? [filter.status] : [])) as (Project & { customer_name: string | null })[];
  return rows.map((r) => ({ ...r, figures: figures(db, r.id) }));
}

export function getProject(db: DB, id: number): ProjectDetail {
  const p = getProjectRow(db, id);
  const customer = p.customer_contact_id
    ? (db.prepare('SELECT name, sevdesk_id FROM contacts WHERE id = ?').get(p.customer_contact_id) as
        | { name: string; sevdesk_id: string | null }
        | undefined)
    : undefined;
  return {
    ...p,
    customer_name: customer?.name ?? null,
    customer_sevdesk_id: customer?.sevdesk_id ?? null,
    figures: figures(db, id),
    documents: db
      .prepare('SELECT * FROM project_documents WHERE project_id = ? ORDER BY doc_date, id')
      .all(id) as ProjectDocument[],
    orders: db
      .prepare(
        `SELECT o.id, o.number, o.status, o.order_date, s.name AS supplier_name,
           o.expected_date, o.delivery_time, o.confirmation_number, o.confirmation_date, o.confirmed_date,
           COALESCE((SELECT SUM(quantity * unit_price_net) FROM purchase_order_lines WHERE order_id = o.id), 0) AS total_net,
           COALESCE((SELECT SUM(sum_net) FROM supplier_invoices WHERE order_id = o.id), 0) AS invoiced_net
         FROM purchase_orders o JOIN suppliers s ON s.id = o.supplier_id WHERE o.project_id = ? ORDER BY o.id`,
      )
      .all(id)
      .map((o: any) => ({ ...o, ...deliveryInfo(o) })) as ProjectOrder[],
    supplierInvoices: db
      .prepare(
        `SELECT i.id, i.invoice_number, i.invoice_date, i.sum_net, s.name AS supplier_name, o.number AS order_number
         FROM supplier_invoices i JOIN suppliers s ON s.id = i.supplier_id LEFT JOIN purchase_orders o ON o.id = i.order_id
         WHERE COALESCE(i.project_id, o.project_id) = ? ORDER BY i.invoice_date, i.id`,
      )
      .all(id) as ProjectInvoice[],
    costs: db.prepare('SELECT * FROM project_costs WHERE project_id = ? ORDER BY cost_date, id').all(id) as ProjectCost[],
    hours: projectHours(db, id),
  };
}
