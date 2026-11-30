import { DB, logEvent } from './db';
import { enqueue } from './outbox';

export interface Supplier {
  id: number;
  sevdesk_id: string | null;
  name: string;
  customer_number: string | null;
  email: string | null;
  street: string | null;
  zip: string | null;
  city: string | null;
  country: string | null;
  /** 1 = in SevDesk gelöscht oder kein Lieferant mehr. */
  deleted_in_sevdesk: number;
}

export interface Article {
  id: number;
  sevdesk_id: string | null;
  part_number: string | null;
  name: string;
  unit_id: string | null;
  category_id: string | null;
  sev_client_id: string | null;
  purchase_price: number;
  sale_price_net: number | null;
  tax_rate: number;
  stock: number;
  stock_enabled: number;
  /** Lokal: 0 = kein Lagerartikel (z. B. Dienstleistung), taucht nicht in Lager und Bestellungen auf. */
  is_stock_item: number;
  /** 1 = in SevDesk gelöscht; bleibt für alte Bestellungen erhalten, wird aber ausgeblendet. */
  deleted_in_sevdesk: number;
  min_stock: number | null;
}

export type SupplierInput = Partial<Omit<Supplier, 'id' | 'sevdesk_id'>> & { name: string };
export type ArticleInput = {
  name: string;
  part_number?: string | null;
  purchase_price?: number;
  sale_price_net?: number | null;
  tax_rate?: number;
  min_stock?: number | null;
};

export function listSuppliers(db: DB): Supplier[] {
  return db.prepare('SELECT * FROM suppliers ORDER BY name COLLATE NOCASE').all() as Supplier[];
}

export function getSupplier(db: DB, id: number): Supplier {
  const s = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) as Supplier | undefined;
  if (!s) throw new Error(`Lieferant ${id} nicht gefunden`);
  return s;
}

/** Legt einen Lieferanten lokal an und plant die Anlage in SevDesk ein. */
export function createSupplier(db: DB, input: SupplierInput): Supplier {
  const name = input.name?.trim();
  if (!name) throw new Error('Name des Lieferanten fehlt');
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO suppliers (name, customer_number, email, street, zip, city, country)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(name, input.customer_number ?? null, input.email ?? null, input.street ?? null, input.zip ?? null,
        input.city ?? null, input.country ?? null);
    const id = Number(info.lastInsertRowid);
    enqueue(db, 'create_supplier', { supplierId: id });
    logEvent(db, 'supplier.created', `Lieferant „${name}“ angelegt`, { id });
    return getSupplier(db, id);
  })();
}

/** Lokale Zusatzdaten (E-Mail, Adresse) – gehen nicht nach SevDesk. */
export function updateSupplier(db: DB, id: number, input: Partial<SupplierInput>): Supplier {
  const current = getSupplier(db, id);
  const next = { ...current, ...input };
  db.prepare(
    `UPDATE suppliers SET name = ?, customer_number = ?, email = ?, street = ?, zip = ?, city = ?, country = ?,
     updated_at = datetime('now') WHERE id = ?`,
  ).run(next.name, next.customer_number, next.email, next.street, next.zip, next.city, next.country, id);
  return getSupplier(db, id);
}

export function listArticles(db: DB): Article[] {
  return db.prepare('SELECT * FROM articles ORDER BY name COLLATE NOCASE').all() as Article[];
}

export function getArticle(db: DB, id: number): Article {
  const a = db.prepare('SELECT * FROM articles WHERE id = ?').get(id) as Article | undefined;
  if (!a) throw new Error(`Artikel ${id} nicht gefunden`);
  return a;
}

export function createArticle(db: DB, input: ArticleInput): Article {
  const name = input.name?.trim();
  if (!name) throw new Error('Artikelname fehlt');
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO articles (name, part_number, purchase_price, sale_price_net, tax_rate, min_stock)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(name, input.part_number ?? null, input.purchase_price ?? 0, input.sale_price_net ?? null,
        input.tax_rate ?? 19, input.min_stock ?? null);
    const id = Number(info.lastInsertRowid);
    enqueue(db, 'create_article', { articleId: id });
    logEvent(db, 'article.created', `Artikel „${name}“ angelegt`, { id });
    return getArticle(db, id);
  })();
}

export interface ArticleLocalInput {
  min_stock?: number | null;
  purchase_price?: number;
  is_stock_item?: boolean;
}

/** Nur lokale Felder (Mindestbestand, Einkaufspreis, Lagerartikel ja/nein). */
export function updateArticleLocal(db: DB, id: number, input: ArticleLocalInput): Article {
  const a = getArticle(db, id);
  db.prepare(
    `UPDATE articles SET min_stock = ?, purchase_price = ?, is_stock_item = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(
    input.min_stock === undefined ? a.min_stock : input.min_stock,
    input.purchase_price ?? a.purchase_price,
    input.is_stock_item === undefined ? a.is_stock_item : input.is_stock_item ? 1 : 0,
    id,
  );
  return getArticle(db, id);
}

/** Artikel unter Mindestbestand – Grundlage für Bestellvorschläge. */
export function articlesBelowMinStock(db: DB): Article[] {
  return db
    .prepare(`SELECT * FROM articles WHERE is_stock_item = 1 AND stock_enabled = 1 AND deleted_in_sevdesk = 0
         AND min_stock IS NOT NULL AND stock < min_stock ORDER BY name`)
    .all() as Article[];
}

export interface Contact {
  id: number;
  /** null, solange ein in der App angelegter Kontakt noch nicht übertragen ist. */
  sevdesk_id: string | null;
  name: string;
  customer_number: string | null;
  category_id: string | null;
  category_name: string | null;
  is_person: number;
  parent_sevdesk_id: string | null;
  street: string | null;
  zip: string | null;
  city: string | null;
  country: string | null;
  email: string | null;
  phone: string | null;
  mobile: string | null;
  website: string | null;
  vat_number: string | null;
  tax_number: string | null;
  /** Name der Organisation, falls der Kontakt dort Ansprechpartner ist. */
  parent_name: string | null;
  deleted_in_sevdesk: number;
}

/** Alle Kontakte aus SevDesk (ohne gelöschte), sortiert nach Name. */
export function listContacts(db: DB): Contact[] {
  return db
    .prepare(
      `SELECT c.*, p.name AS parent_name FROM contacts c
       LEFT JOIN contacts p ON p.sevdesk_id = c.parent_sevdesk_id
       WHERE c.deleted_in_sevdesk = 0 ORDER BY c.name COLLATE NOCASE`,
    )
    .all() as Contact[];
}
