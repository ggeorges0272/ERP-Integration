import { DB, getSetting, logEvent, setSetting } from './db';
import { Article, getArticle, getSupplier } from './masterdata';
import { dueEntries, enqueue, markDone, markFailedAttempt, OutboxEntry, outboxHeldSince } from './outbox';
import { getInvoice } from './purchasing';
import {
  contactDisplayName,
  round,
  sameQuantity,
  SevdeskCategory,
  SevdeskClient,
  SevdeskCommunicationWay,
  SevdeskContact,
  SevdeskContactAddress,
  SevdeskError,
  SevdeskPart,
  SUPPLIER_CATEGORY_ID,
  toBool,
  toNumber,
} from './sevdesk/client';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { resolveDataFile } from './files';
import { randomUUID } from 'node:crypto';

/**
 * Klärt eine Rechnung mit unklarem Übertragungsstatus.
 * existsInSevdesk = true: Beleg ist vorhanden → als übertragen markieren.
 * existsInSevdesk = false: Beleg fehlt → erneut senden.
 */
export function resolveUnclearInvoice(db: DB, invoiceId: number, existsInSevdesk: boolean): void {
  const inv = getInvoice(db, invoiceId);
  if (inv.status !== 'unclear') throw new Error('Diese Rechnung hat keinen unklaren Status');
  const entry = db
    .prepare(`SELECT * FROM sync_outbox WHERE type = 'supplier_invoice' AND json_extract(payload, '$.invoiceId') = ? ORDER BY id DESC`)
    .get(invoiceId) as OutboxEntry | undefined;
  db.transaction(() => {
    if (existsInSevdesk) {
      db.prepare(`UPDATE supplier_invoices SET status = 'transferred', sevdesk_voucher_id = 'manuell', error = NULL WHERE id = ?`).run(invoiceId);
      if (entry) markDone(db, entry.id);
      logEvent(db, 'invoice.resolved', `Beleg ${inv.invoice_number} als in SevDesk vorhanden bestätigt`, { invoiceId });
    } else {
      db.prepare(`UPDATE supplier_invoices SET status = 'pending', error = NULL WHERE id = ?`).run(invoiceId);
      if (entry) {
        const { inflight: _drop, ...rest } = JSON.parse(entry.payload);
        db.prepare(
          `UPDATE sync_outbox SET payload = ?, status = 'pending', attempts = 0, last_error = NULL, next_attempt_at = datetime('now') WHERE id = ?`,
        ).run(JSON.stringify(rest), entry.id);
      }
      logEvent(db, 'invoice.resolved', `Beleg ${inv.invoice_number} wird erneut gesendet`, { invoiceId });
    }
  })();
}

// --- Abgleich unbestätigter Anlagen ------------------------------------------

/** Setzt den Write-Ahead-Marker und liefert die eindeutige Referenz der Anlage. */
function markInflight(db: DB, entry: OutboxEntry, payload: Record<string, unknown>): string {
  const ref = (payload.ref as string | undefined) ?? `ERP-REF-${randomUUID()}`;
  db.prepare('UPDATE sync_outbox SET payload = ? WHERE id = ?').run(JSON.stringify({ ...payload, inflight: true, ref }), entry.id);
  return ref;
}

/** Ist dieser SevDesk-Datensatz noch keinem lokalen Datensatz zugeordnet? */
function isUnlinkedMatch(db: DB, table: 'suppliers' | 'articles', sevdeskId: string): boolean {
  return !db.prepare(`SELECT 1 FROM ${table} WHERE sevdesk_id = ?`).get(String(sevdeskId));
}

function linkSupplier(db: DB, localId: number, sevdeskId: string): void {
  db.prepare('UPDATE suppliers SET sevdesk_id = ? WHERE id = ?').run(sevdeskId, localId);
}

function linkArticle(db: DB, localId: number, part: SevdeskPart, partNumber: string): void {
  db.prepare(
    'UPDATE articles SET sevdesk_id = ?, unit_id = ?, category_id = ?, sev_client_id = ?, part_number = COALESCE(part_number, ?) WHERE id = ?',
  ).run(
    String(part.id),
    part.unity?.id ? String(part.unity.id) : null,
    part.category?.id ? String(part.category.id) : null,
    part.sevClient?.id ? String(part.sevClient.id) : null,
    part.partNumber ?? partNumber,
    localId,
  );
}

/**
 * Findet beim Pull die unbestätigte Anlage (inflight), zu der ein SevDesk-Datensatz anhand
 * seiner eindeutigen Referenz gehört. So entsteht kein lokales Duplikat, wenn der Pull vor
 * dem Wiederholungsversuch läuft. Ohne passende Referenz wird nichts zugeordnet.
 */
function findInflightCreate(
  db: DB,
  type: 'create_supplier' | 'create_article',
  ref: string | null | undefined,
): { entryId: number; localId: number } | undefined {
  if (!ref || !ref.startsWith('ERP-REF-')) return undefined;
  const row = db
    .prepare(`SELECT id, payload FROM sync_outbox WHERE type = ? AND status != 'done' AND json_extract(payload, '$.ref') = ?`)
    .get(type, ref) as { id: number; payload: string } | undefined;
  if (!row) return undefined;
  const p = JSON.parse(row.payload);
  const localId: number = type === 'create_supplier' ? p.supplierId : p.articleId;
  const table = type === 'create_supplier' ? 'suppliers' : 'articles';
  const local = db.prepare(`SELECT sevdesk_id FROM ${table} WHERE id = ?`).get(localId) as { sevdesk_id: string | null } | undefined;
  if (!local || local.sevdesk_id) return undefined;
  return { entryId: row.id, localId };
}

export interface PullResult {
  suppliers: { created: number; updated: number; removed: number };
  articles: { created: number; updated: number; removed: number };
  /** Anzahl aller Kontakte in SevDesk (alle Kategorien). */
  contacts: number;
}

export interface PushResult {
  processed: number;
  failed: number;
  deferred: number;
  /** Übertragung angehalten (nach Wiederherstellung einer Sicherung). */
  held?: boolean;
}

/** Ein Auftrag kann noch nicht ausgeführt werden, weil ein anderer zuerst laufen muss. */
class DeferError extends Error {}

/**
 * Ob SevDesk einen Beleg angelegt hat, ist unklar (Antwort verloren, Absturz). Ein erneutes
 * Senden könnte einen doppelten Beleg erzeugen; deshalb muss der Nutzer es klären
 * (siehe resolveUnclearInvoice).
 */
export class AmbiguousVoucherError extends Error {}

/** Holt Lieferanten und Artikel aus SevDesk und gleicht die lokale Datenbank ab. */
export async function pullFromSevdesk(db: DB, client: SevdeskClient): Promise<PullResult> {
  // Nur Datensätze, die schon vor dem Abruf verknüpft waren, können als gelöscht gelten.
  const linkedBefore = (table: 'suppliers' | 'articles') =>
    (db.prepare(`SELECT id, sevdesk_id FROM ${table} WHERE sevdesk_id IS NOT NULL AND deleted_in_sevdesk = 0`).all() as {
      id: number;
      sevdesk_id: string;
    }[]);
  const suppliersBefore = linkedBefore('suppliers');
  const articlesBefore = linkedBefore('articles');
  // Kategorien und Länder dienen der Anzeige und den Auswahllisten; ein Fehler hier soll den Abgleich nicht verhindern.
  const [categories, countryList, sevClient] = await Promise.all([
    client.listContactCategories().catch(() => [] as SevdeskCategory[]),
    client.listCountries().catch(() => null),
    client.getSevClient().catch(() => undefined),
  ]);
  const [allContacts, parts, details] = await Promise.all([
    client.listContacts(),
    client.listParts(),
    loadContactDetails(client, countryList),
  ]);
  const contacts = allContacts.filter((c) => String(c.category?.id) === String(SUPPLIER_CATEGORY_ID));
  const result: PullResult = {
    suppliers: { created: 0, updated: 0, removed: 0 },
    articles: { created: 0, updated: 0, removed: 0 },
    contacts: 0,
  };

  db.transaction(() => {
    const findSupplier = db.prepare('SELECT id FROM suppliers WHERE sevdesk_id = ?');
    for (const c of contacts) {
      const name = contactDisplayName(c);
      const existing = findSupplier.get(String(c.id)) as { id: number } | undefined;
      if (existing) {
        // customer_number ist lokal „unsere Kundennr. beim Lieferanten“ und wird nicht überschrieben.
        db.prepare(`UPDATE suppliers SET name = ?, deleted_in_sevdesk = 0, updated_at = datetime('now') WHERE id = ?`).run(
          name,
          existing.id,
        );
        result.suppliers.updated++;
      } else {
        const pendingContact = findPendingContact(db, c.description);
        if (pendingContact?.supplierId) {
          linkContact(db, pendingContact.contactId, pendingContact.supplierId, String(c.id));
          result.suppliers.updated++;
          continue;
        }
        const pending = findInflightCreate(db, 'create_supplier', c.description);
        if (pending) {
          linkSupplier(db, pending.localId, String(c.id));
          markDone(db, pending.entryId);
          result.suppliers.updated++;
          continue;
        }
        db.prepare('INSERT INTO suppliers (sevdesk_id, name) VALUES (?, ?)').run(String(c.id), name);
        result.suppliers.created++;
      }
    }

    const findArticle = db.prepare('SELECT id FROM articles WHERE sevdesk_id = ?');
    const pendingDelta = db.prepare(
      'SELECT COALESCE(SUM(quantity), 0) AS d FROM stock_movements WHERE article_id = ? AND synced = 0',
    );
    for (const p of parts) {
      const sevStock = toNumber(p.stock);
      const fields = {
        name: p.name,
        part_number: p.partNumber ?? null,
        unit_id: p.unity?.id ? String(p.unity.id) : null,
        category_id: p.category?.id ? String(p.category.id) : null,
        sev_client_id: p.sevClient?.id ? String(p.sevClient.id) : null,
        purchase_price: toNumber(p.pricePurchase),
        sale_price_net: p.priceNet == null ? null : toNumber(p.priceNet),
        tax_rate: p.taxRate == null ? 19 : toNumber(p.taxRate),
        stock_enabled: p.stockEnabled == null ? 1 : toBool(p.stockEnabled) ? 1 : 0,
      };
      const existing = findArticle.get(String(p.id)) as { id: number } | undefined;
      if (existing) {
        // SevDesk-Bestand + eigene, noch nicht übertragene Bewegungen.
        const { d } = pendingDelta.get(existing.id) as { d: number };
        db.prepare(
          `UPDATE articles SET name = @name, part_number = @part_number, unit_id = @unit_id, category_id = @category_id,
             sev_client_id = @sev_client_id, purchase_price = @purchase_price, sale_price_net = @sale_price_net,
             tax_rate = @tax_rate, stock_enabled = @stock_enabled, stock = @stock, deleted_in_sevdesk = 0,
             updated_at = datetime('now')
           WHERE id = @id`,
        ).run({ ...fields, stock: round(sevStock + d, 4), id: existing.id });
        result.articles.updated++;
      } else {
        const pending = findInflightCreate(db, 'create_article', p.internalComment);
        if (pending) {
          // Bestand nicht übernehmen: lokale Bewegungen folgen als eigene Deltas.
          linkArticle(db, pending.localId, p, p.partNumber ?? `ERP-${pending.localId}`);
          markDone(db, pending.entryId);
          result.articles.updated++;
          continue;
        }
        db.prepare(
          `INSERT INTO articles (sevdesk_id, name, part_number, unit_id, category_id, sev_client_id, purchase_price,
             sale_price_net, tax_rate, stock_enabled, stock)
           VALUES (@sevdesk_id, @name, @part_number, @unit_id, @category_id, @sev_client_id, @purchase_price,
             @sale_price_net, @tax_rate, @stock_enabled, @stock)`,
        ).run({ ...fields, sevdesk_id: String(p.id), stock: sevStock });
        result.articles.created++;
      }
    }

    // In SevDesk gelöscht (oder bei Kontakten: nicht mehr Kategorie „Lieferant“).
    const markRemoved = (table: 'suppliers' | 'articles', before: { id: number; sevdesk_id: string }[], ids: Set<string>) => {
      let n = 0;
      for (const row of before) {
        if (ids.has(row.sevdesk_id)) continue;
        db.prepare(`UPDATE ${table} SET deleted_in_sevdesk = 1, updated_at = datetime('now') WHERE id = ?`).run(row.id);
        n++;
      }
      return n;
    };
    result.suppliers.removed = markRemoved('suppliers', suppliersBefore, new Set(contacts.map((c) => String(c.id))));
    result.articles.removed = markRemoved('articles', articlesBefore, new Set(parts.map((p) => String(p.id))));

    result.contacts = mirrorContacts(db, allContacts, categories, details);
    if (categories.length) {
      setSetting(db, 'contact_categories', JSON.stringify(categories.map((c) => ({ id: String(c.id), name: c.name }))));
    }
    if (countryList?.length) {
      setSetting(db, 'countries', JSON.stringify(countryList.map((c) => ({ id: String(c.id), name: c.name }))));
    }
    if (sevClient) applyCompanySettings(db, sevClient);

    setSetting(db, 'last_pull_at', new Date().toISOString());
    logEvent(db, 'sync.pull', 'Abgleich mit SevDesk', result);
  })();
  return result;
}

/** Arbeitet die fälligen Aufträge der Outbox der Reihe nach ab. */
export async function pushToSevdesk(db: DB, client: SevdeskClient, now = new Date()): Promise<PushResult> {
  const result: PushResult = { processed: 0, failed: 0, deferred: 0 };
  if (outboxHeldSince(db)) return { ...result, held: true };
  let bookkeepingVersion: '1.0' | '2.0' | undefined;
  const version = async () => (bookkeepingVersion ??= await client.getBookkeepingVersion());

  for (const entry of dueEntries(db, now)) {
    try {
      await processEntry(db, client, entry, version);
      markDone(db, entry.id);
      result.processed++;
    } catch (err) {
      if (err instanceof AmbiguousVoucherError) {
        markFailedAttempt(db, entry.id, err.message, false, now);
        const { invoiceId } = JSON.parse(entry.payload);
        db.prepare(`UPDATE supplier_invoices SET status = 'unclear', error = ? WHERE id = ?`).run(err.message, invoiceId);
        result.failed++;
        continue;
      }
      if (err instanceof DeferError) {
        markFailedAttempt(db, entry.id, err.message, true, now);
        result.deferred++;
        continue;
      }
      const retryable = err instanceof SevdeskError ? err.retryable : false;
      markFailedAttempt(db, entry.id, (err as Error).message, retryable, now);
      if (entry.type === 'supplier_invoice') {
        const { invoiceId } = JSON.parse(entry.payload);
        db.prepare(`UPDATE supplier_invoices SET status = ?, error = ? WHERE id = ?`).run(
          retryable ? 'pending' : 'failed',
          (err as Error).message,
          invoiceId,
        );
      }
      result.failed++;
    }
  }
  if (result.processed || result.failed) logEvent(db, 'sync.push', 'Übertragung an SevDesk', result);
  return result;
}

async function processEntry(
  db: DB,
  client: SevdeskClient,
  entry: OutboxEntry,
  version: () => Promise<'1.0' | '2.0'>,
): Promise<void> {
  const payload = JSON.parse(entry.payload);
  switch (entry.type) {
    case 'create_supplier': {
      const s = getSupplier(db, payload.supplierId);
      if (s.sevdesk_id) return;
      // Ein früherer Versuch hat evtl. angelegt, aber keine Antwort erhalten → erst anhand der
      // eindeutigen Referenz suchen (nicht anhand des Namens, der mehrdeutig sein kann).
      if (payload.inflight && payload.ref) {
        const existing = (await client.listSuppliers()).find((c) => c.description === payload.ref && isUnlinkedMatch(db, 'suppliers', c.id));
        if (existing) return linkSupplier(db, s.id, String(existing.id));
      }
      const ref = markInflight(db, entry, payload);
      const created = await client.createSupplier({ name: s.name, ref });
      linkSupplier(db, s.id, String(created.id));
      return;
    }
    case 'create_contact':
      return processCreateContact(db, client, entry);
    case 'create_article': {
      const a = getArticle(db, payload.articleId);
      if (a.sevdesk_id) return;
      const partNumber = a.part_number || `ERP-${a.id}`;
      if (payload.inflight && payload.ref) {
        const existing = (await client.listParts()).find((p) => p.internalComment === payload.ref && isUnlinkedMatch(db, 'articles', p.id));
        if (existing) return linkArticle(db, a.id, existing, partNumber);
      }
      const ref = markInflight(db, entry, payload);
      // Bestand startet in SevDesk bei 0; Bewegungen folgen als eigene Aufträge.
      const created = await client.createPart({
        name: a.name,
        partNumber,
        stock: 0,
        taxRate: a.tax_rate,
        pricePurchase: a.purchase_price,
        priceNet: a.sale_price_net ?? undefined,
        ref,
      });
      linkArticle(db, a.id, created, partNumber);
      return;
    }
    case 'stock_delta': {
      const a: Article = getArticle(db, payload.articleId);
      if (!a.sevdesk_id) throw new DeferError(`Artikel „${a.name}“ ist noch nicht in SevDesk angelegt`);
      const current = toNumber((await client.getPart(a.sevdesk_id)).stock);
      // Ein früherer Versuch hat evtl. geschrieben, aber keine Antwort erhalten (oder die App
      // wurde danach beendet). Steht SevDesk schon auf dem damals berechneten Zielwert, gilt
      // das Delta als übertragen und wird nicht ein zweites Mal addiert.
      const inflight: { from: number; to: number } | undefined = payload.inflight;
      if (!inflight || !sameQuantity(current, inflight.to)) {
        const target = round(current + payload.delta, 4);
        // Zielwert vor dem Schreiben festhalten (Write-Ahead), damit ein Wiederholungsversuch
        // einen bereits ausgeführten Schreibvorgang erkennt.
        db.prepare('UPDATE sync_outbox SET payload = ? WHERE id = ?').run(
          JSON.stringify({ ...payload, inflight: { from: current, to: target } }),
          entry.id,
        );
        await client.setPartStockIfUnchanged(a.sevdesk_id, current, target);
      }
      const ids: number[] = payload.movementIds ?? [];
      if (ids.length) {
        db.prepare(`UPDATE stock_movements SET synced = 1 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
      }
      return;
    }
    case 'supplier_invoice': {
      const inv = getInvoice(db, payload.invoiceId);
      if (inv.sevdesk_voucher_id) return;
      if (payload.inflight) {
        throw new AmbiguousVoucherError(
          `Unklar, ob Beleg ${inv.invoice_number} in SevDesk angelegt wurde. Bitte in SevDesk prüfen und hier bestätigen.`,
        );
      }
      const supplier = getSupplier(db, inv.supplier_id);
      if (!supplier.sevdesk_id) throw new DeferError(`Lieferant „${supplier.name}“ ist noch nicht in SevDesk angelegt`);
      const accountId = getSetting(db, 'voucher_account_id');
      if (!accountId) {
        throw new Error('Kein Buchungskonto für Lieferantenrechnungen in den Einstellungen hinterlegt');
      }
      let filename: string | undefined;
      if (inv.file_path) {
        const data = readFileSync(resolveDataFile(inv.file_path));
        filename = await client.uploadVoucherFile(basename(inv.file_path.replace(/\\/g, '/')), new Uint8Array(data));
      }
      const breakdown: { taxRate: number; net: number }[] = JSON.parse(inv.tax_breakdown);
      // Vor dem Write-Ahead-Marker ermitteln: ein Fehler hier ist eindeutig wiederholbar.
      const bookkeepingVersion = await version();
      // Write-Ahead: ab hier ist ein Ergebnis ohne Antwort mehrdeutig.
      const setPayload = db.prepare('UPDATE sync_outbox SET payload = ? WHERE id = ?');
      setPayload.run(JSON.stringify({ ...payload, inflight: true }), entry.id);
      let voucherId: string;
      try {
        voucherId = await client.createExpenseVoucher({
        supplierId: supplier.sevdesk_id,
        supplierName: supplier.name,
        invoiceNumber: inv.invoice_number,
        invoiceDate: inv.invoice_date,
        dueDate: inv.due_date ?? undefined,
        positions: breakdown.map((b) => ({ taxRate: b.taxRate, sumNet: b.net, comment: `Rechnung ${inv.invoice_number}` })),
        accountId,
        taxRuleId: getSetting(db, 'voucher_tax_rule_id') || undefined,
        bookkeepingVersion,
        filename,
      });
      } catch (err) {
        // Eine eindeutige Ablehnung (4xx) heißt: nichts angelegt → normal wiederholbar.
        const definite = err instanceof SevdeskError && err.status >= 400 && err.status < 500;
        if (!definite) {
          throw new AmbiguousVoucherError(
            `Keine eindeutige Antwort von SevDesk zu Beleg ${inv.invoice_number} (${(err as Error).message}). ` +
              'Bitte in SevDesk prüfen, ob der Beleg existiert, und hier bestätigen.',
          );
        }
        setPayload.run(JSON.stringify(payload), entry.id);
        throw err;
      }
      db.prepare(`UPDATE supplier_invoices SET sevdesk_voucher_id = ?, status = 'transferred', error = NULL WHERE id = ?`).run(
        voucherId,
        inv.id,
      );
      return;
    }
    default:
      throw new Error(`Unbekannter Auftragstyp ${(entry as OutboxEntry).type}`);
  }
}

const DEFAULT_CATEGORY_NAMES: Record<string, string> = { '2': 'Lieferant', '3': 'Kunde', '4': 'Partner', '28': 'Interessent' };

/** Spiegelt alle SevDesk-Kontakte in die Tabelle contacts (nur lesend, SevDesk ist führend). */
function mirrorContacts(
  db: DB,
  contacts: SevdeskContact[],
  categories: SevdeskCategory[],
  details: Map<string, ContactDetails> | null,
): number {
  const names = new Map<string, string>(Object.entries(DEFAULT_CATEGORY_NAMES));
  for (const c of categories) if (c?.id != null && c.name) names.set(String(c.id), c.name);
  const upsert = db.prepare(
    `INSERT INTO contacts (sevdesk_id, name, customer_number, category_id, category_name, is_person, parent_sevdesk_id,
       vat_number, tax_number)
     VALUES (@sevdesk_id, @name, @customer_number, @category_id, @category_name, @is_person, @parent_sevdesk_id,
       @vat_number, @tax_number)
     ON CONFLICT(sevdesk_id) DO UPDATE SET name = excluded.name, customer_number = excluded.customer_number,
       category_id = excluded.category_id, category_name = excluded.category_name, is_person = excluded.is_person,
       parent_sevdesk_id = excluded.parent_sevdesk_id, vat_number = excluded.vat_number, tax_number = excluded.tax_number,
       deleted_in_sevdesk = 0, updated_at = datetime('now')`,
  );
  // Nur wenn Adressen und Kommunikationswege abgerufen werden konnten; sonst bleiben die alten Werte.
  const setDetails = db.prepare(
    `UPDATE contacts SET street = @street, zip = @zip, city = @city,
       country = CASE WHEN @country_known THEN @country ELSE country END,
       email = @email, phone = @phone, mobile = @mobile, website = @website WHERE sevdesk_id = @sevdesk_id`,
  );
  // Lieferanten: SevDesk ist führend, lokal eingetragene Werte bleiben nur, wenn SevDesk nichts hat.
  const setSupplierDetails = db.prepare(
    `UPDATE suppliers SET street = COALESCE(@street, street), zip = COALESCE(@zip, zip), city = COALESCE(@city, city),
       country = COALESCE(@country, country), email = COALESCE(@email, email) WHERE sevdesk_id = @sevdesk_id`,
  );
  const seen = new Set<string>();
  for (const c of contacts) {
    const id = String(c.id);
    seen.add(id);
    const pending = findPendingContact(db, c.description);
    if (pending) linkContact(db, pending.contactId, pending.supplierId, id);
    const categoryId = c.category?.id != null ? String(c.category.id) : null;
    upsert.run({
      sevdesk_id: id,
      name: contactDisplayName(c),
      customer_number: c.customerNumber ?? null,
      category_id: categoryId,
      category_name: categoryId ? names.get(categoryId) ?? `Kategorie ${categoryId}` : null,
      is_person: c.name ? 0 : 1,
      parent_sevdesk_id: c.parent?.id != null ? String(c.parent.id) : null,
      vat_number: c.vatNumber || null,
      tax_number: c.taxNumber || null,
    });
    if (details) {
      const d = { ...EMPTY_DETAILS, ...details.get(id), sevdesk_id: id };
      setDetails.run({ ...d, country_known: d.countryKnown ? 1 : 0 });
      setSupplierDetails.run({ sevdesk_id: id, street: d.street, zip: d.zip, city: d.city, country: d.country, email: d.email });
    }
  }
  const mark = db.prepare(`UPDATE contacts SET deleted_in_sevdesk = 1, updated_at = datetime('now') WHERE id = ?`);
  for (const row of db.prepare('SELECT id, sevdesk_id FROM contacts WHERE sevdesk_id IS NOT NULL AND deleted_in_sevdesk = 0').all() as {
    id: number;
    sevdesk_id: string;
  }[]) {
    if (!seen.has(row.sevdesk_id)) mark.run(row.id);
  }
  return contacts.length;
}

interface ContactDetails {
  street: string | null;
  zip: string | null;
  city: string | null;
  country: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  website: string | null;
  /** false, wenn die Ländernamen nicht abgerufen werden konnten – dann bleibt das gespeicherte Land. */
  countryKnown: boolean;
}

const EMPTY_DETAILS: ContactDetails = {
  street: null, zip: null, city: null, country: null, email: null, phone: null, mobile: null, website: null, countryKnown: true,
};

/**
 * Adressen und Kommunikationswege liegen in SevDesk in eigenen Tabellen. Liefert null, wenn sie nicht
 * abgerufen werden konnten – dann bleiben die gespeicherten Werte unverändert.
 */
async function loadContactDetails(
  client: SevdeskClient,
  countryList: { id: string; name: string }[] | null,
): Promise<Map<string, ContactDetails> | null> {
  let addresses: SevdeskContactAddress[];
  let ways: SevdeskCommunicationWay[];
  try {
    [addresses, ways] = await Promise.all([client.listContactAddresses(), client.listCommunicationWays()]);
  } catch {
    return null;
  }
  const countries = new Map<string, string>((countryList ?? []).map((c) => [String(c.id), c.name]));
  const out = new Map<string, ContactDetails>();
  const get = (id: string) => {
    let d = out.get(id);
    if (!d) out.set(id, (d = { ...EMPTY_DETAILS }));
    return d;
  };
  // Erste Adresse je Kontakt (niedrigste ID).
  for (const a of [...addresses].sort((x, y) => Number(x.id) - Number(y.id))) {
    if (a.contact?.id == null) continue;
    const d = get(String(a.contact.id));
    if (d.street || d.zip || d.city) continue;
    d.street = a.street || null;
    d.zip = a.zip || null;
    d.city = a.city || null;
    const countryId = a.country?.id != null ? String(a.country.id) : null;
    d.country = countryId ? countries.get(countryId) ?? null : null;
    d.countryKnown = countryList !== null || !countryId;
  }
  // Je Art die als Haupt markierte, sonst die erste.
  const field: Record<string, 'email' | 'phone' | 'mobile' | 'website'> = { EMAIL: 'email', PHONE: 'phone', MOBILE: 'mobile', WEB: 'website' };
  const sorted = [...ways].sort((x, y) => Number(toBool(y.main)) - Number(toBool(x.main)) || Number(x.id) - Number(y.id));
  for (const w of sorted) {
    const key = field[String(w.type ?? '').toUpperCase()];
    if (!key || w.contact?.id == null || !w.value) continue;
    const d = get(String(w.contact.id));
    if (!d[key]) d[key] = w.value.trim();
  }
  return out;
}

export interface NewContactInput {
  /** Organisation: name; Person: surename + familyname. */
  name?: string;
  surename?: string;
  familyname?: string;
  categoryId: string;
  street?: string;
  zip?: string;
  city?: string;
  countryId?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  website?: string;
  vatNumber?: string;
}

/** Kategorien aus dem letzten Abgleich (Standardkategorien, falls noch keiner lief). */
export function contactCategories(db: DB): { id: string; name: string }[] {
  const stored = getSetting(db, 'contact_categories');
  if (stored) {
    try {
      return JSON.parse(stored);
    } catch {
      /* ignorieren */
    }
  }
  return Object.entries(DEFAULT_CATEGORY_NAMES).map(([id, name]) => ({ id, name }));
}

export function countries(db: DB): { id: string; name: string }[] {
  const stored = getSetting(db, 'countries');
  if (stored) {
    try {
      return JSON.parse(stored);
    } catch {
      /* ignorieren */
    }
  }
  return [{ id: '1', name: 'Deutschland' }];
}

/**
 * Legt einen Kontakt lokal an und reiht die Übertragung an SevDesk ein (Outbox). Die eindeutige
 * Referenz steht von Anfang an im Auftrag, damit eine Anlage mit verlorener Antwort beim nächsten
 * Versuch oder Abgleich wiedererkannt wird und kein Duplikat entsteht.
 */
export function createContact(db: DB, input: NewContactInput): { contactId: number } {
  const t = (v?: string) => v?.trim() || undefined;
  const clean: NewContactInput = {
    name: t(input.name),
    surename: t(input.surename),
    familyname: t(input.familyname),
    categoryId: t(input.categoryId) ?? '',
    street: t(input.street),
    zip: t(input.zip),
    city: t(input.city),
    countryId: t(input.countryId) ?? '1',
    email: t(input.email),
    phone: t(input.phone),
    mobile: t(input.mobile),
    website: t(input.website),
    vatNumber: t(input.vatNumber),
  };
  if (!clean.name && !clean.familyname) throw new Error('Bitte einen Firmennamen oder einen Nachnamen angeben');
  if (clean.name) {
    clean.surename = undefined;
    clean.familyname = undefined;
  }
  if (!clean.categoryId) throw new Error('Bitte eine Kategorie wählen');

  const hasAddress = !!(clean.street || clean.zip || clean.city);
  const displayName = clean.name ?? [clean.surename, clean.familyname].filter(Boolean).join(' ');
  const categoryName = contactCategories(db).find((c) => c.id === clean.categoryId)?.name ?? `Kategorie ${clean.categoryId}`;
  const countryName = hasAddress ? countries(db).find((c) => c.id === clean.countryId)?.name ?? null : null;
  return db.transaction(() => {
    const contactId = Number(
      db
        .prepare(
          `INSERT INTO contacts (name, category_id, category_name, is_person, street, zip, city, country,
             email, phone, mobile, website, vat_number)
           VALUES (@name, @category_id, @category_name, @is_person, @street, @zip, @city, @country,
             @email, @phone, @mobile, @website, @vat_number)`,
        )
        .run({
          name: displayName,
          category_id: clean.categoryId,
          category_name: categoryName,
          is_person: clean.name ? 0 : 1,
          street: clean.street ?? null,
          zip: clean.zip ?? null,
          city: clean.city ?? null,
          country: countryName,
          email: clean.email ?? null,
          phone: clean.phone ?? null,
          mobile: clean.mobile ?? null,
          website: clean.website ?? null,
          vat_number: clean.vatNumber ?? null,
        }).lastInsertRowid,
    );
    let supplierId: number | undefined;
    if (clean.categoryId === String(SUPPLIER_CATEGORY_ID)) {
      supplierId = Number(
        db
          .prepare('INSERT INTO suppliers (name, email, street, zip, city, country) VALUES (?, ?, ?, ?, ?, ?)')
          .run(displayName, clean.email ?? null, clean.street ?? null, clean.zip ?? null, clean.city ?? null, countryName)
          .lastInsertRowid,
      );
    }
    enqueue(db, 'create_contact', { contactId, supplierId, input: clean, ref: `ERP-REF-${randomUUID()}` });
    logEvent(db, 'contact.created', `Kontakt „${displayName}“ angelegt, wird an SevDesk übertragen`, { contactId, supplierId });
    return { contactId };
  })();
}

/** Ordnet einen SevDesk-Kontakt dem lokal angelegten Kontakt (und ggf. Lieferanten) zu. */
function linkContact(db: DB, contactId: number, supplierId: number | undefined, sevdeskId: string): void {
  db.prepare('UPDATE contacts SET sevdesk_id = ? WHERE id = ? AND sevdesk_id IS NULL').run(sevdeskId, contactId);
  if (supplierId) db.prepare('UPDATE suppliers SET sevdesk_id = ? WHERE id = ? AND sevdesk_id IS NULL').run(sevdeskId, supplierId);
}

/** Offener Kontakt-Auftrag, zu dem ein SevDesk-Kontakt anhand seiner Referenz gehört. */
function findPendingContact(db: DB, ref: string | null | undefined): { contactId: number; supplierId?: number } | undefined {
  if (!ref || !ref.startsWith('ERP-REF-')) return undefined;
  const row = db
    .prepare(`SELECT payload FROM sync_outbox WHERE type = 'create_contact' AND status != 'done' AND json_extract(payload, '$.ref') = ?`)
    .get(ref) as { payload: string } | undefined;
  if (!row) return undefined;
  const p = JSON.parse(row.payload);
  const local = db.prepare('SELECT sevdesk_id FROM contacts WHERE id = ?').get(p.contactId) as { sevdesk_id: string | null } | undefined;
  if (!local || local.sevdesk_id) return undefined;
  return { contactId: p.contactId, supplierId: p.supplierId };
}

/** Adresskategorie für neue Adressen: „Rechnungsadresse“, sonst die erste vorhandene. */
async function addressCategoryId(client: SevdeskClient): Promise<string | undefined> {
  const list = await client.listCategories('ContactAddress');
  return (list.find((c) => /rechnung/i.test(c.name)) ?? list[0])?.id;
}

async function processCreateContact(db: DB, client: SevdeskClient, entry: OutboxEntry): Promise<void> {
  let p = JSON.parse(entry.payload);
  const save = () => db.prepare('UPDATE sync_outbox SET payload = ? WHERE id = ?').run(JSON.stringify(p), entry.id);
  const input: NewContactInput = p.input;
  const row = db.prepare('SELECT sevdesk_id FROM contacts WHERE id = ?').get(p.contactId) as { sevdesk_id: string | null } | undefined;
  if (!row) return; // lokal gelöscht
  let sevdeskId = row.sevdesk_id;

  if (!sevdeskId && p.inflight) {
    // Frühere Anlage mit verlorener Antwort? Anhand der eindeutigen Referenz suchen.
    const existing = (await client.listContacts()).find(
      (c) => c.description === p.ref && !db.prepare('SELECT 1 FROM contacts WHERE sevdesk_id = ?').get(String(c.id)),
    );
    if (existing) sevdeskId = String(existing.id);
  }
  if (!sevdeskId) {
    p = { ...p, inflight: true };
    save();
    const created = await client.createContact({
      name: input.name,
      surename: input.surename,
      familyname: input.familyname,
      categoryId: input.categoryId,
      vatNumber: input.vatNumber,
      ref: p.ref,
    });
    sevdeskId = String(created.id);
  }
  linkContact(db, p.contactId, p.supplierId, sevdeskId);

  // Adresse und Kommunikationswege; jeder erledigte Teil wird vermerkt, damit ein neuer Versuch ihn nicht doppelt anlegt.
  p.done = p.done ?? {};
  const warn = (what: string, err: unknown) => {
    if (err instanceof SevdeskError && err.retryable) throw err;
    logEvent(db, 'contact.warning', `${what} für Kontakt ${sevdeskId} nicht übernommen: ${(err as Error).message}`, { sevdeskId });
  };
  // Write-Ahead: p.sent[x] steht vor dem Senden fest. Ist es beim nächsten Versuch gesetzt, ohne dass
  // p.done[x] folgte, ging evtl. nur die Antwort verloren → erst nachsehen, ob der Teil schon da ist.
  p.sent = p.sent ?? {};
  const markSent = (key: string) => {
    p.sent[key] = true;
    save();
  };
  const same = (a?: string | null, b?: string | null) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();
  if ((input.street || input.zip || input.city) && !p.done.address) {
    try {
      const exists =
        p.sent.address &&
        (await client.listAddressesOf(sevdeskId)).some(
          (a) => same(a.street, input.street) && same(a.zip, input.zip) && same(a.city, input.city),
        );
      if (!exists) {
        const categoryId = await addressCategoryId(client);
        markSent('address');
        await client.createContactAddress(sevdeskId, {
          street: input.street,
          zip: input.zip,
          city: input.city,
          countryId: input.countryId ?? '1',
          categoryId,
        });
      }
    } catch (e) {
      warn('Adresse', e);
    }
    p.done.address = true;
    save();
  }
  const ways: [string, string | undefined][] = [
    ['EMAIL', input.email],
    ['PHONE', input.phone],
    ['MOBILE', input.mobile],
    ['WEB', input.website],
  ];
  for (const [type, value] of ways) {
    if (!value || p.done[type]) continue;
    try {
      const exists =
        p.sent[type] &&
        (await client.listCommunicationWaysOf(sevdeskId)).some((w) => same(w.type, type) && same(w.value, value));
      if (!exists) {
        markSent(type);
        await client.createCommunicationWay(sevdeskId, type, value);
      }
    } catch (e) {
      warn(type, e);
    }
    p.done[type] = true;
    save();
  }
}

// --- Firmendaten aus SevDesk ----------------------------------------------------

/** App-Einstellung → mögliche Feldnamen im SevClient-Objekt (erstes nicht leeres gewinnt). */
const COMPANY_FIELDS: Record<string, string[]> = {
  company_name: ['name'],
  company_owner: ['ceoName', 'owner'],
  company_legal_form: ['formOfCompany', 'legalForm'],
  company_street: ['addressStreet', 'street'],
  company_zip: ['addressZip', 'zip'],
  company_city: ['addressCity', 'city'],
  company_phone: ['contactPhone', 'phone'],
  company_fax: ['contactFax', 'fax'],
  company_email: ['contactEmail', 'email'],
  company_website: ['contactWebsite', 'website', 'homepage', 'url'],
  company_bank_name: ['bank', 'bankName'],
  company_iban: ['bankIban', 'iban'],
  company_bic: ['bankBic', 'bic'],
  company_vat_id: ['vatNumber', 'vatId'],
  company_tax_number: ['taxNumber'],
  company_tax_office: ['taxOffice', 'taxOfficeName'],
};

/** Feldnamen, die technische Interna sind und nicht angezeigt werden. */
const HIDDEN_SEVCLIENT_FIELDS = new Set(['objectName', 'additionalInformation', 'create', 'update', 'templateMainColor', 'templateSubColor']);

function scalar(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'string') return v.trim() || undefined;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return undefined;
}

/**
 * Übernimmt die Firmendaten aus SevDesk (dort führend) in die Einstellungen. Zusätzlich werden alle
 * einfachen Felder des SevClient-Objekts gespeichert, damit die Einstellungsseite sie vollständig zeigen kann.
 */
/** Kürzel der Rechtsform, wie SevDesk sie liefert, als Klartext. Unbekannte Kürzel bleiben, wie sie sind. */
const LEGAL_FORMS: Record<string, string> = {
  EU: 'Einzelunternehmen',
  EK: 'Eingetragener Kaufmann (e. K.)',
  FB: 'Freiberufler',
  FREIBERUFLER: 'Freiberufler',
  GBR: 'GbR',
  GMBH: 'GmbH',
  UG: 'UG (haftungsbeschränkt)',
  AG: 'AG',
  KG: 'KG',
  OHG: 'OHG',
  GMBHCOKG: 'GmbH & Co. KG',
  PARTG: 'Partnerschaftsgesellschaft',
  EV: 'Verein (e. V.)',
};

export function legalFormLabel(code: string): string {
  return LEGAL_FORMS[code.replace(/[^a-z]/gi, '').toUpperCase()] ?? code;
}

/** Einstellungen, deren Wert aus SevDesk kommt und daher auf der Einstellungsseite gesperrt ist. */
export function companyKeysFromSevdesk(db: DB): string[] {
  const stored = getSetting(db, 'company_sevdesk_keys');
  if (stored !== undefined) {
    try {
      const v = JSON.parse(stored || '[]');
      return Array.isArray(v) ? v.map(String) : [];
    } catch {
      return [];
    }
  }
  // Ältere Installationen kennen die Herkunft noch nicht: aus dem letzten SevClient-Abzug ableiten.
  let snap: Record<string, string> = {};
  try {
    snap = JSON.parse(getSetting(db, 'sevclient_fields') || '{}');
  } catch {
    /* ignorieren */
  }
  const keys = Object.entries(COMPANY_FIELDS)
    .filter(([, candidates]) => candidates.some((k) => snap[k]))
    .map(([key]) => key);
  if (snap.addressZip || snap.addressCity) keys.push('company_zip_city');
  if (snap.addressCountry) keys.push('company_country');
  return keys.sort();
}

/**
 * Übernimmt die Firmendaten aus SevDesk (dort führend) in die Einstellungen. Zusätzlich werden alle
 * einfachen Felder des SevClient-Objekts gespeichert, damit die Einstellungsseite sie vollständig zeigen kann.
 */
export function applyCompanySettings(db: DB, c: Record<string, unknown>): void {
  const before = new Set(companyKeysFromSevdesk(db));
  const fromSev = new Set(before);
  // Hat SevDesk einen Wert, gilt er und das Feld ist lokal gesperrt. Liefert SevDesk ein Feld leer, wird ein
  // früher aus SevDesk übernommener Wert gelöscht; ein lokal gepflegter Wert (etwa Fax oder Finanzamt, die
  // SevDesk nicht kennt) bleibt dagegen erhalten und änderbar. Fehlt das Feld ganz, bleibt alles, wie es ist.
  const apply = (key: string, present: boolean, value: string | undefined) => {
    if (!present) return;
    if (value) {
      setSetting(db, key, value);
      fromSev.add(key);
    } else if (before.has(key)) {
      setSetting(db, key, '');
      fromSev.delete(key);
    }
  };
  for (const [key, candidates] of Object.entries(COMPANY_FIELDS)) {
    const present = candidates.filter((k) => k in c);
    let value = present.map((k) => scalar(c[k])).find(Boolean);
    if (value && key === 'company_legal_form') value = legalFormLabel(value);
    apply(key, present.length > 0, value);
  }
  apply(
    'company_zip_city',
    'addressZip' in c || 'addressCity' in c,
    [scalar(c.addressZip), scalar(c.addressCity)].filter(Boolean).join(' ') || undefined,
  );
  if ('addressCountry' in c) {
    const countryId =
      c.addressCountry && typeof c.addressCountry === 'object' ? scalar((c.addressCountry as { id?: unknown }).id) : undefined;
    const name = countryId ? countries(db).find((x) => x.id === countryId)?.name : '';
    if (name !== undefined) apply('company_country', true, name); // unbekannte ID: alten Namen behalten
  }
  setSetting(db, 'company_sevdesk_keys', JSON.stringify([...fromSev].sort()));
  const raw: Record<string, string> = {};
  for (const [k, v] of Object.entries(c)) {
    if (HIDDEN_SEVCLIENT_FIELDS.has(k)) continue;
    const s = scalar(v) ?? (v && typeof v === 'object' && 'id' in v ? scalar((v as { id?: unknown }).id) : undefined);
    if (s) raw[k] = s;
  }
  setSetting(db, 'sevclient_fields', JSON.stringify(raw));
  setSetting(db, 'company_from_sevdesk', new Date().toISOString());
}
