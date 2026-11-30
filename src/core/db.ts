import Database from 'better-sqlite3';

export type DB = Database.Database;

/**
 * Schema-Migrationen. Jede Migration wird genau einmal ausgeführt; neue Migrationen
 * immer hinten anhängen, bestehende nie ändern (Kundendatenbanken!).
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE suppliers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sevdesk_id TEXT UNIQUE,
    name TEXT NOT NULL,
    customer_number TEXT,
    email TEXT,
    street TEXT,
    zip TEXT,
    city TEXT,
    country TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE articles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sevdesk_id TEXT UNIQUE,
    part_number TEXT,
    name TEXT NOT NULL,
    unit_id TEXT,
    category_id TEXT,
    sev_client_id TEXT,
    purchase_price REAL NOT NULL DEFAULT 0,
    sale_price_net REAL,
    tax_rate REAL NOT NULL DEFAULT 19,
    stock REAL NOT NULL DEFAULT 0,
    stock_enabled INTEGER NOT NULL DEFAULT 1,
    min_stock REAL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE purchase_orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number TEXT NOT NULL UNIQUE,
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    status TEXT NOT NULL DEFAULT 'draft',
    order_date TEXT,
    expected_date TEXT,
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE purchase_order_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    article_id INTEGER REFERENCES articles(id),
    description TEXT NOT NULL,
    quantity REAL NOT NULL,
    unit_price_net REAL NOT NULL,
    tax_rate REAL NOT NULL,
    received_quantity REAL NOT NULL DEFAULT 0
  );

  CREATE TABLE goods_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id),
    receipt_date TEXT NOT NULL,
    delivery_note TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE goods_receipt_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    receipt_id INTEGER NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
    order_line_id INTEGER NOT NULL REFERENCES purchase_order_lines(id),
    quantity REAL NOT NULL
  );

  CREATE TABLE stock_movements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    article_id INTEGER NOT NULL REFERENCES articles(id),
    quantity REAL NOT NULL,
    reason TEXT NOT NULL,
    reference_type TEXT,
    reference_id INTEGER,
    synced INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE supplier_invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER REFERENCES purchase_orders(id),
    supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
    invoice_number TEXT NOT NULL,
    invoice_date TEXT NOT NULL,
    due_date TEXT,
    sum_net REAL NOT NULL,
    sum_tax REAL NOT NULL,
    sum_gross REAL NOT NULL,
    tax_breakdown TEXT NOT NULL,
    file_path TEXT,
    sevdesk_voucher_id TEXT,
    status TEXT NOT NULL DEFAULT 'pending',
    error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE sync_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    next_attempt_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    done_at TEXT
  );

  CREATE TABLE event_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    type TEXT NOT NULL,
    message TEXT NOT NULL,
    data TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX idx_outbox_status ON sync_outbox(status, next_attempt_at);
  CREATE INDEX idx_movements_article ON stock_movements(article_id, synced);
  CREATE INDEX idx_lines_order ON purchase_order_lines(order_id);
  `,
  // 2: lokale Kennzeichnung, ob ein Artikel im Lager geführt wird (Dienstleistungen nicht).
  `
  ALTER TABLE articles ADD COLUMN is_stock_item INTEGER NOT NULL DEFAULT 1;
  `,
  // 3: in SevDesk gelöschte Stammdaten. Bleiben lokal für alte Bestellungen erhalten, werden aber ausgeblendet.
  `
  ALTER TABLE suppliers ADD COLUMN deleted_in_sevdesk INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE articles ADD COLUMN deleted_in_sevdesk INTEGER NOT NULL DEFAULT 0;
  `,
  // 4: alle SevDesk-Kontakte (Kunden, Partner, Interessenten …) als reine Lesekopie.
  `
  CREATE TABLE contacts (
    id INTEGER PRIMARY KEY,
    sevdesk_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    customer_number TEXT,
    category_id TEXT,
    category_name TEXT,
    is_person INTEGER NOT NULL DEFAULT 0,
    parent_sevdesk_id TEXT,
    street TEXT,
    zip TEXT,
    city TEXT,
    country TEXT,
    email TEXT,
    phone TEXT,
    mobile TEXT,
    website TEXT,
    vat_number TEXT,
    tax_number TEXT,
    deleted_in_sevdesk INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  `,
  // 5: in der App angelegte Kontakte haben bis zur Übertragung noch keine SevDesk-ID.
  `
  CREATE TABLE contacts_new (
    id INTEGER PRIMARY KEY,
    sevdesk_id TEXT UNIQUE,
    name TEXT NOT NULL,
    customer_number TEXT,
    category_id TEXT,
    category_name TEXT,
    is_person INTEGER NOT NULL DEFAULT 0,
    parent_sevdesk_id TEXT,
    street TEXT,
    zip TEXT,
    city TEXT,
    country TEXT,
    email TEXT,
    phone TEXT,
    mobile TEXT,
    website TEXT,
    vat_number TEXT,
    tax_number TEXT,
    deleted_in_sevdesk INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT INTO contacts_new SELECT id, sevdesk_id, name, customer_number, category_id, category_name, is_person,
    parent_sevdesk_id, street, zip, city, country, email, phone, mobile, website, vat_number, tax_number,
    deleted_in_sevdesk, updated_at FROM contacts;
  DROP TABLE contacts;
  ALTER TABLE contacts_new RENAME TO contacts;
  `,
  // 6: Bestellung nach Vorlage des Kunden: Angebotsbezug, Konditionen, Ansprechpartner; Positionen mit Einheit,
  //    Artikelnummer und Langtext.
  `
  ALTER TABLE purchase_orders ADD COLUMN quote_number TEXT;
  ALTER TABLE purchase_orders ADD COLUMN quote_date TEXT;
  ALTER TABLE purchase_orders ADD COLUMN quote_file TEXT;
  ALTER TABLE purchase_orders ADD COLUMN contact_person TEXT;
  ALTER TABLE purchase_orders ADD COLUMN our_customer_number TEXT;
  ALTER TABLE purchase_orders ADD COLUMN delivery_time TEXT;
  ALTER TABLE purchase_orders ADD COLUMN delivery_address TEXT;
  ALTER TABLE purchase_orders ADD COLUMN shipping_method TEXT;
  ALTER TABLE purchase_orders ADD COLUMN delivery_terms TEXT;
  ALTER TABLE purchase_orders ADD COLUMN payment_terms TEXT;
  ALTER TABLE purchase_order_lines ADD COLUMN part_number TEXT;
  ALTER TABLE purchase_order_lines ADD COLUMN unit TEXT;
  ALTER TABLE purchase_order_lines ADD COLUMN long_text TEXT;
  `,
  // 7: Projekte (Kundenaufträge) mit Nachkalkulation: Kundenbelege aus SevDesk, Bestellungen, weitere Kosten.
  `
  CREATE TABLE projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    customer_contact_id INTEGER REFERENCES contacts(id),
    status TEXT NOT NULL DEFAULT 'open',
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE project_documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    sevdesk_type TEXT NOT NULL,
    sevdesk_id TEXT NOT NULL,
    kind TEXT,
    number TEXT,
    doc_date TEXT,
    status TEXT,
    sum_net REAL NOT NULL DEFAULT 0,
    sum_gross REAL NOT NULL DEFAULT 0,
    counts INTEGER NOT NULL DEFAULT 1,
    deleted_in_sevdesk INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (project_id, sevdesk_type, sevdesk_id)
  );
  CREATE TABLE project_costs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    cost_date TEXT NOT NULL,
    description TEXT NOT NULL,
    amount_net REAL NOT NULL,
    planned INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  ALTER TABLE purchase_orders ADD COLUMN project_id INTEGER REFERENCES projects(id);
  ALTER TABLE supplier_invoices ADD COLUMN project_id INTEGER REFERENCES projects(id);
  `,
  // 8: Auftragsbestätigung des Lieferanten und Liefertermine mit Verlauf der Terminänderungen.
  `
  ALTER TABLE purchase_orders ADD COLUMN confirmation_number TEXT;
  ALTER TABLE purchase_orders ADD COLUMN confirmation_date TEXT;
  ALTER TABLE purchase_orders ADD COLUMN confirmation_file TEXT;
  ALTER TABLE purchase_orders ADD COLUMN confirmed_date TEXT;
  CREATE TABLE order_date_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
    old_date TEXT,
    new_date TEXT,
    reason TEXT,
    changed_on TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_order_date_changes ON order_date_changes(order_id);
  `,
  // 9: Versand der Bestellung per E-Mail (gesendet per SMTP oder als Entwurf im Mailprogramm).
  `
  ALTER TABLE purchase_orders ADD COLUMN mailed_at TEXT;
  ALTER TABLE purchase_orders ADD COLUMN mailed_to TEXT;
  ALTER TABLE purchase_orders ADD COLUMN mail_method TEXT;
  `,
  // 10: Lieferscheine an Kunden (aus SevDesk-Auftragsbestätigung oder frei), mit Teillieferungen.
  `
  CREATE TABLE delivery_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    number TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'draft',
    customer_contact_id INTEGER NOT NULL REFERENCES contacts(id),
    project_id INTEGER REFERENCES projects(id),
    note_date TEXT,
    contact_person TEXT,
    delivery_address TEXT,
    customer_reference TEXT,
    shipping_method TEXT,
    notes TEXT,
    source_sevdesk_order_id TEXT,
    source_order_number TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE delivery_note_lines (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    note_id INTEGER NOT NULL REFERENCES delivery_notes(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    article_id INTEGER REFERENCES articles(id),
    part_number TEXT,
    description TEXT NOT NULL,
    long_text TEXT,
    quantity REAL NOT NULL,
    unit TEXT,
    source_pos_id TEXT
  );
  CREATE INDEX idx_delivery_notes_source ON delivery_notes(source_sevdesk_order_id);
  CREATE INDEX idx_delivery_note_lines_note ON delivery_note_lines(note_id);
  `,
  // 11: Zeiterfassung: Mitarbeiter mit internem Stundensatz, Stunden je Projekt, Plan-Stunden am Projekt.
  `
  CREATE TABLE employees (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    hourly_cost REAL NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE time_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL REFERENCES projects(id),
    employee_id INTEGER NOT NULL REFERENCES employees(id),
    work_date TEXT NOT NULL,
    hours REAL NOT NULL,
    activity TEXT NOT NULL DEFAULT '',
    note TEXT,
    -- Stundensatz zum Zeitpunkt der Buchung, damit spätere Satzänderungen alte Projekte nicht verändern
    hourly_cost REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_time_entries_project ON time_entries(project_id);
  CREATE INDEX idx_time_entries_employee_date ON time_entries(employee_id, work_date);
  ALTER TABLE projects ADD COLUMN planned_hours REAL;
  ALTER TABLE projects ADD COLUMN planned_hourly_cost REAL;
  `,
];

/** Stand des Datenbankschemas dieser Programmversion (Anzahl der Migrationen). */
export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * Öffnet die Datenbank und bringt das Schema auf den aktuellen Stand.
 * beforeMigrate läuft nur, wenn eine bestehende Datenbank migriert wird (z. B. für eine Sicherung).
 * Eine Datenbank einer neueren Programmversion wird nicht geöffnet, damit eine ältere App sie nicht beschädigt.
 */
export function openDatabase(file: string, opts: { beforeMigrate?: (db: DB, from: number, to: number) => void } = {}): DB {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const current = db.pragma('user_version', { simple: true }) as number;
  if (current > SCHEMA_VERSION) {
    db.close();
    throw new Error(
      `Die Datenbank stammt aus einer neueren Programmversion (Schema ${current}, diese App kennt ${SCHEMA_VERSION}). Bitte die App aktualisieren.`,
    );
  }
  if (current > 0 && current < SCHEMA_VERSION) opts.beforeMigrate?.(db, current, SCHEMA_VERSION);
  migrate(db);
  return db;
}

export function migrate(db: DB): void {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let v = current; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[v]);
      db.pragma(`user_version = ${v + 1}`);
    })();
  }
}

export function getSetting(db: DB, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setSetting(db: DB, key: string, value: string): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

export function logEvent(db: DB, type: string, message: string, data?: unknown): void {
  db.prepare('INSERT INTO event_log (type, message, data) VALUES (?, ?, ?)').run(
    type,
    message,
    data === undefined ? null : JSON.stringify(data),
  );
}
