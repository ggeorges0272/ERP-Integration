import { DB, getSetting, setSetting } from './db';
import { getLogger } from './logger';
import * as md from './masterdata';
import * as po from './purchasing';
import * as pj from './projects';
import * as sc from './schedule';
import * as mail from './mail';
import * as dn from './deliveryNotes';
import * as ts from './timesheets';
import { extractPdfLines, matchSupplier, parseQuoteText } from './quoteParser';
import { heldEntries, outboxHeldSince, outboxSummary, releaseOutboxHold, retryFailed } from './outbox';
import { backupDirFor, createBackup, listBackups } from './backup';
import {
  companyKeysFromSevdesk,
  contactCategories,
  countries,
  createContact,
  NewContactInput,
  resolveUnclearInvoice,
} from './sync';
import { FetchLike } from './sevdesk/client';
import { AccountingConnector, CustomerDocument, createConnector } from './accounting';
import { readFileSync } from 'node:fs';
import { resolveDataFile } from './files';
import { describeSummary, losesData, summarizeDb, summarizeFile } from './movePackage';
import { renderOrderPdf, renderDeliveryNotePdf, CompanyInfo, OrderTemplate, defaultHints, DEFAULT_INTRO } from './pdf';
import { activateLicense, licenseStatus } from './license';

/** Einstellungen, die die Oberfläche lesen und schreiben darf (ohne Token). */
export const EDITABLE_SETTINGS = [
  'company_name',
  'company_owner',
  'company_legal_form',
  'company_street',
  'company_zip',
  'company_city',
  'company_zip_city',
  'company_country',
  'company_email',
  'company_phone',
  'company_fax',
  'company_website',
  'company_bank_name',
  'company_iban',
  'company_bic',
  'company_vat_id',
  'company_tax_number',
  'company_tax_office',
  'order_prefix',
  'delivery_prefix',
  'order_buyer_name',
  'order_buyer_phone',
  'order_buyer_email',
  'order_intro',
  'order_hints',
  'order_closing',
  'order_confirmation_box',
  'order_default_delivery_address',
  'order_default_shipping_method',
  'order_default_delivery_terms',
  'order_default_payment_terms',
  'voucher_account_id',
  'voucher_tax_rule_id',
  'mail_mode',
  'mail_from',
  'mail_bcc_self',
  'order_mail_subject',
  'order_mail_body',
  'smtp_host',
  'smtp_port',
  'smtp_security',
  'smtp_user',
  'default_hourly_cost',
  'sync_interval_minutes',
  'sevdesk_base_url',
] as const;
export type EditableSetting = (typeof EDITABLE_SETTINGS)[number];

export interface TokenStore {
  get(): string | undefined;
  set(token: string): void;
  /** Verschlüsselt hinterlegt, aber auf diesem Rechner nicht entschlüsselbar (z. B. nach einem Umzug). */
  unreadable?(): boolean;
}

export interface SyncStatus {
  running: boolean;
  lastPullAt?: string;
  lastResult?: string;
  lastError?: string;
  pending: number;
  failed: number;
  /** Seit wann die Übertragung angehalten ist (nach Wiederherstellung einer Sicherung). */
  heldSince?: string;
  /** Davon offene Aufträge aus der eingespielten Sicherung. */
  heldEntries: number;
}

/** Programminfo für die Oberfläche (setzt der Hauptprozess). */
export interface AppInfo {
  version: string;
  debug: boolean;
  dataDir: string;
  /** Woher der Datenordner kommt: Umgebungsvariable, in der App verlegt oder Standard. */
  dataDirSource?: 'env' | 'pointer' | 'default';
  logFile: string;
}

/**
 * Fassade über dem Kern. Jede öffentliche Methode ist über IPC aus der Oberfläche
 * aufrufbar (siehe src/main/main.ts).
 */
export class ErpService {
  private syncing = false;
  private lastResult?: string;
  private lastError?: string;

  constructor(
    readonly db: DB,
    private readonly tokens: TokenStore,
    private readonly fetchFn?: FetchLike,
    private readonly options: { smtpPassword?: TokenStore; mailer?: mail.Mailer; app?: AppInfo } = {},
  ) {}

  // --- Einstellungen & Lizenz -------------------------------------------------
  getSettings(): Record<EditableSetting, string> & {
    hasToken: boolean;
    hasSmtpPassword: boolean;
    tokenUnreadable: boolean;
    smtpPasswordUnreadable: boolean;
    orderMailDefaults: { subject: string; body: string };
    companyFromSevdesk: string;
    sevclientFields: Record<string, string>;
    companyLockedKeys: string[];
    orderLogoFile: string;
    orderTemplateDefaults: { intro: string; hints: string; buyerName: string; buyerPhone: string; buyerEmail: string };
  } {
    const out = {} as Record<EditableSetting, string>;
    for (const k of EDITABLE_SETTINGS) out[k] = getSetting(this.db, k) ?? '';
    let sevclientFields: Record<string, string> = {};
    try {
      sevclientFields = JSON.parse(getSetting(this.db, 'sevclient_fields') || '{}');
    } catch {
      /* ignorieren */
    }
    return {
      ...out,
      hasToken: Boolean(this.tokens.get()),
      hasSmtpPassword: Boolean(this.options.smtpPassword?.get()),
      tokenUnreadable: Boolean(this.tokens.unreadable?.()),
      smtpPasswordUnreadable: Boolean(this.options.smtpPassword?.unreadable?.()),
      orderMailDefaults: { subject: mail.DEFAULT_ORDER_MAIL_SUBJECT, body: mail.DEFAULT_ORDER_MAIL_BODY },
      companyFromSevdesk: getSetting(this.db, 'company_from_sevdesk') || '',
      sevclientFields,
      companyLockedKeys: companyKeysFromSevdesk(this.db),
      orderLogoFile: getSetting(this.db, 'order_logo_file') || '',
      orderTemplateDefaults: {
        intro: DEFAULT_INTRO,
        hints: defaultHints(out.company_email),
        buyerName: out.company_owner,
        buyerPhone: out.company_phone,
        buyerEmail: out.company_email,
      },
    };
  }

  saveSettings(values: Partial<Record<EditableSetting, string>>): void {
    // Firmendaten aus SevDesk sind führend und werden nicht von der Einstellungsseite überschrieben.
    const locked = new Set(companyKeysFromSevdesk(this.db));
    for (const [k, v] of Object.entries(values)) {
      if (!(EDITABLE_SETTINGS as readonly string[]).includes(k)) throw new Error(`Unbekannte Einstellung ${k}`);
      if (locked.has(k)) continue;
      setSetting(this.db, k, String(v ?? '').trim());
    }
  }

  setToken(token: string): void {
    this.tokens.set(token.trim());
  }

  async testConnection(): Promise<{ ok: true; system: string; detail: string }> {
    const c = this.connector();
    const { detail } = await c.testConnection();
    return { ok: true, system: c.label, detail };
  }

  licenseStatus() {
    return licenseStatus(this.db);
  }

  activateLicense(key: string) {
    activateLicense(this.db, key);
    return licenseStatus(this.db);
  }

  private requireWrite(): void {
    const s = licenseStatus(this.db);
    if (!s.canWrite) throw new Error(s.message);
  }

  // --- Stammdaten -------------------------------------------------------------
  listSuppliers = () => md.listSuppliers(this.db);
  createSupplier = (input: md.SupplierInput) => (this.requireWrite(), md.createSupplier(this.db, input));
  updateSupplier = (id: number, input: Partial<md.SupplierInput>) => md.updateSupplier(this.db, id, input);
  listArticles = () => md.listArticles(this.db);
  listContacts = () => md.listContacts(this.db);
  contactCategories = () => contactCategories(this.db);
  countries = () => countries(this.db);
  createContact = (input: NewContactInput) => {
    this.requireWrite();
    const r = createContact(this.db, input);
    // Sofort übertragen, falls ein Token da ist; sonst beim nächsten Sync.
    if (this.tokens.get()) void this.syncNow();
    return r;
  };
  createArticle = (input: md.ArticleInput) => (this.requireWrite(), md.createArticle(this.db, input));
  updateArticle = (id: number, input: md.ArticleLocalInput) =>
    md.updateArticleLocal(this.db, id, input);
  articlesBelowMinStock = () => md.articlesBelowMinStock(this.db);
  adjustStock = (articleId: number, delta: number, reason: string) =>
    (this.requireWrite(), po.adjustStock(this.db, articleId, delta, reason), true);
  listMovements = (articleId?: number) => po.listMovements(this.db, articleId);

  // --- Einkauf ----------------------------------------------------------------
  listOrders = (filter?: { status?: po.OrderStatus }) => po.listOrders(this.db, filter);
  getOrder = (id: number) => {
    const o = po.getOrder(this.db, id);
    return { ...o, delivery: sc.deliveryInfo(o) };
  };
  createOrder = (input: po.OrderInput) => (this.requireWrite(), po.createOrder(this.db, input));
  updateOrder = (id: number, input: po.OrderInput) => po.updateOrder(this.db, id, input);
  deleteDraft = (id: number) => (po.deleteDraft(this.db, id), true);
  placeOrder = (id: number) => (this.requireWrite(), po.placeOrder(this.db, id));
  cancelOrder = (id: number) => po.cancelOrder(this.db, id);
  receiveGoods = (input: po.ReceiptInput) => {
    this.requireWrite();
    const r = po.receiveGoods(this.db, input);
    this.kickPush();
    return r;
  };
  listInvoices = () => po.listInvoices(this.db);
  resolveUnclearInvoice = (invoiceId: number, existsInSevdesk: boolean) => {
    resolveUnclearInvoice(this.db, invoiceId, existsInSevdesk);
    if (!existsInSevdesk) this.kickPush();
    return true;
  };
  recordInvoice = (input: po.InvoiceInput) => {
    this.requireWrite();
    const r = po.recordSupplierInvoice(this.db, input);
    this.kickPush();
    return r;
  };

  /** Logo für das Bestellschreiben (Pfad im Datenordner; vom Hauptprozess gesetzt, leer = ohne Logo). */
  setOrderLogo(file: string | null): void {
    setSetting(this.db, 'order_logo_file', file ?? '');
  }

  orderDefaults = (supplierId: number) => po.orderDefaults(this.db, supplierId);

  // --- Projekte -----------------------------------------------------------------
  listProjects = (filter?: { status?: pj.ProjectStatus }) => pj.listProjects(this.db, filter);
  getProject = (id: number) => ({ ...pj.getProject(this.db, id), deliveryNotes: dn.listDeliveryNotes(this.db, { project_id: id }) });
  createProject = (input: pj.ProjectInput) => (this.requireWrite(), pj.createProject(this.db, input));
  updateProject = (id: number, input: pj.ProjectInput) => pj.updateProject(this.db, id, input);
  setProjectStatus = (id: number, status: pj.ProjectStatus) => pj.setProjectStatus(this.db, id, status);
  deleteProject = (id: number) => (pj.deleteProject(this.db, id), true);
  setOrderProject = (orderId: number, projectId: number | null) => (pj.setOrderProject(this.db, orderId, projectId), true);
  setInvoiceProject = (invoiceId: number, projectId: number | null) => (pj.setInvoiceProject(this.db, invoiceId, projectId), true);
  addProjectCost = (projectId: number, input: Parameters<typeof pj.addProjectCost>[2]) => pj.addProjectCost(this.db, projectId, input);
  deleteProjectCost = (costId: number) => (pj.deleteProjectCost(this.db, costId), true);
  /** Belege des Kunden aus SevDesk holen (aktualisiert verknüpfte) und zur Auswahl liefern. */
  projectDocuments = (projectId: number) => pj.refreshProjectDocuments(this.db, this.connector(), projectId);
  linkProjectDocument = (projectId: number, doc: CustomerDocument) => pj.linkDocument(this.db, projectId, doc);
  unlinkProjectDocument = (documentId: number) => (pj.unlinkDocument(this.db, documentId), true);
  setProjectDocumentCounts = (documentId: number, counts: boolean) => (pj.setDocumentCounts(this.db, documentId, counts), true);

  // --- Zeiterfassung ------------------------------------------------------------------
  listEmployees = (opts?: { activeOnly?: boolean }) => ts.listEmployees(this.db, opts);
  saveEmployee = (input: Parameters<typeof ts.saveEmployee>[1]) => ts.saveEmployee(this.db, input);
  deleteEmployee = (id: number) => ts.deleteEmployee(this.db, id);
  timeActivities = () => {
    const used = (this.db.prepare(`SELECT DISTINCT activity FROM time_entries WHERE activity != ''`).all() as { activity: string }[]).map((r) => r.activity);
    return [...new Set([...ts.DEFAULT_ACTIVITIES, ...used])];
  };
  listTimeEntries = (filter?: Parameters<typeof ts.listTimeEntries>[1]) => ts.listTimeEntries(this.db, filter);
  addTimeEntry = (input: ts.TimeEntryInput) => (this.requireWrite(), ts.addTimeEntry(this.db, input));
  updateTimeEntry = (id: number, input: ts.TimeEntryInput) => ts.updateTimeEntry(this.db, id, input);
  deleteTimeEntry = (id: number) => (ts.deleteTimeEntry(this.db, id), true);
  weekSheet = (employeeId: number, date: string) => ts.weekSheet(this.db, employeeId, date);
  setWeekCell = (input: Parameters<typeof ts.setWeekCell>[1]) => (this.requireWrite(), ts.setWeekCell(this.db, input));

  nextOrderNumber = () => po.peekNextOrderNumber(this.db);
  setNextOrderNumber = (next: number) => po.setNextOrderNumber(this.db, next);
  attachQuote = (id: number, file: string) => po.attachQuote(this.db, id, file);
  recordConfirmation = (id: number, input: sc.ConfirmationInput) => sc.recordConfirmation(this.db, id, input);
  deliverySchedule = () => sc.deliverySchedule(this.db);

  // --- Bestellung per E-Mail -------------------------------------------------------
  private mailMode(): mail.MailMode {
    return getSetting(this.db, 'mail_mode') === 'smtp' ? 'smtp' : 'draft';
  }

  /** Vorschlag für Empfänger, Betreff und Text; mode sagt, ob direkt gesendet oder ein Entwurf geöffnet wird. */
  orderMail = (id: number) => ({ ...mail.buildOrderMail(this.db, id), mode: this.mailMode() });

  private async orderMessage(id: number, input: Pick<mail.OrderMail, 'to' | 'cc' | 'subject' | 'body'>) {
    const draft = mail.buildOrderMail(this.db, id); // prüft Status
    return mail.composeMessage(this.db, input, await this.orderPdf(id), draft.attachmentName);
  }

  /** Sendet die Bestellung per SMTP und vermerkt den Versand. */
  async sendOrderMail(id: number, input: Pick<mail.OrderMail, 'to' | 'cc' | 'subject' | 'body'>) {
    this.requireWrite();
    const message = await this.orderMessage(id, input);
    const config = mail.smtpConfig(this.db, this.options.smtpPassword?.get());
    const result = await (this.options.mailer ?? mail.nodemailerMailer)(config, message);
    mail.assertDelivered(message, result.rejected);
    mail.markOrderMailed(this.db, id, 'smtp', message.to);
    return this.getOrder(id);
  }

  /** Erzeugt die Bestell-Mail als .eml-Entwurf (der Hauptprozess speichert und öffnet sie). */
  async orderMailEml(id: number, input: Pick<mail.OrderMail, 'to' | 'cc' | 'subject' | 'body'>) {
    const message = await this.orderMessage(id, input);
    mail.markOrderMailed(this.db, id, 'draft', message.to);
    return { eml: mail.buildEml(message), fileName: mail.orderPdfName(po.getOrder(this.db, id).number).replace(/\.pdf$/, '.eml') };
  }

  // --- Lieferscheine ------------------------------------------------------------------
  listDeliveryNotes = (filter?: { project_id?: number; status?: dn.DeliveryNoteStatus }) => dn.listDeliveryNotes(this.db, filter);
  getDeliveryNote = (id: number) => dn.getDeliveryNote(this.db, id);
  createDeliveryNote = (input: dn.DeliveryNoteInput) => (this.requireWrite(), dn.createDeliveryNote(this.db, input));
  updateDeliveryNote = (id: number, input: dn.DeliveryNoteInput) => dn.updateDeliveryNote(this.db, id, input);
  deleteDeliveryDraft = (id: number) => (dn.deleteDeliveryDraft(this.db, id), true);
  issueDeliveryNote = (id: number) => {
    this.requireWrite();
    const r = dn.issueDeliveryNote(this.db, id);
    this.kickPush(); // Lagerabgang an SevDesk
    return r;
  };
  cancelDeliveryNote = (id: number) => {
    const r = dn.cancelDeliveryNote(this.db, id);
    this.kickPush();
    return r;
  };
  deliveryDefaults = (customerId: number) => dn.deliveryDefaults(this.db, customerId);
  nextDeliveryNumber = () => dn.peekNextDeliveryNumber(this.db);
  setNextDeliveryNumber = (next: number) => dn.setNextDeliveryNumber(this.db, next);
  /** Positionen einer Auftragsbestätigung aus SevDesk mit offener Restmenge. */
  deliverySourcePositions = (sevdeskOrderId: string) => dn.sourcePositions(this.db, this.connector(), sevdeskOrderId);

  deliveryNotePdf(id: number): Promise<Buffer> {
    const { company, tpl } = this.letterhead();
    return renderDeliveryNotePdf(dn.getDeliveryNote(this.db, id), company, tpl);
  }

  /** Liest ein Lieferantenangebot (PDF) und schlägt Kopfdaten, Lieferant und Positionen vor. */
  async parseQuote(file: string) {
    if (!/\.pdf$/i.test(file)) throw new Error('Auslesen geht nur bei PDF-Angeboten');
    const lines = await extractPdfLines(readFileSync(resolveDataFile(file)));
    const parsed = parseQuoteText(lines);
    const supplier = matchSupplier(lines, md.listSuppliers(this.db).filter((s) => !s.deleted_in_sevdesk));
    const warnings = supplier
      ? parsed.warnings
      : [...parsed.warnings, 'Lieferant nicht erkannt – bitte auswählen (ggf. erst unter Kontakte als Lieferant anlegen).'];
    return { ...parsed, warnings, supplier_id: supplier?.id ?? null, supplier_name: supplier?.name ?? null };
  }

  setSmtpPassword(password: string): void {
    if (!this.options.smtpPassword) throw new Error('Passwortspeicher nicht verfügbar');
    this.options.smtpPassword.set(password);
  }

  /** Testmail an die eigene Absenderadresse. */
  async sendTestMail() {
    const from = mail.senderAddress(this.db);
    const config = mail.smtpConfig(this.db, this.options.smtpPassword?.get());
    await (this.options.mailer ?? mail.nodemailerMailer)(config, {
      from, to: [from], cc: [], bcc: [], subject: 'Testmail aus dem ERP', text: 'Der E-Mail-Versand ist eingerichtet.', attachments: [],
    });
    return true;
  }

  /** Ansprechpartner (Personen) eines Lieferanten aus SevDesk, für „z. Hd.“. */
  supplierContactPersons(supplierId: number): string[] {
    const s = md.getSupplier(this.db, supplierId);
    if (!s.sevdesk_id) return [];
    return (
      this.db
        .prepare(
          `SELECT name FROM contacts WHERE parent_sevdesk_id = ? AND is_person = 1 AND deleted_in_sevdesk = 0 ORDER BY name COLLATE NOCASE`,
        )
        .all(s.sevdesk_id) as { name: string }[]
    ).map((r) => r.name);
  }

  orderPdf(id: number): Promise<Buffer> {
    return this.renderOrder(po.getOrder(this.db, id));
  }

  /** Vorschau der Bestellvorlage: letzte Bestellung, sonst ein Beispiel. */
  templatePreviewPdf(): Promise<Buffer> {
    const last = this.db.prepare('SELECT id FROM purchase_orders ORDER BY id DESC LIMIT 1').get() as { id: number } | undefined;
    if (last) return this.orderPdf(last.id);
    const lines = [
      { id: 0, order_id: 0, position: 1, article_id: null, description: 'Beispielposition', quantity: 2, unit_price_net: 100, tax_rate: 19,
        received_quantity: 0, part_number: 'A-100', unit: 'Stk.', long_text: '• Detail eins\n• Detail zwei' },
    ];
    return this.renderOrder({
      id: 0, number: 'B-0000-0000', supplier_id: 0, status: 'draft', order_date: new Date().toISOString().slice(0, 10),
      expected_date: null, notes: null, created_at: new Date().toISOString(), quote_number: 'A-12345',
      quote_date: new Date().toISOString().slice(0, 10), quote_file: null, contact_person: 'Herr Max Muster',
      our_customer_number: '10001', delivery_time: 'KW 10', delivery_address: null, shipping_method: 'Spedition',
      delivery_terms: null, payment_terms: '30 Tage netto', project_id: null, mailed_at: null, mailed_to: null, mail_method: null,
      confirmation_number: null, confirmation_date: null, confirmation_file: null, confirmed_date: null,
      supplier: { id: 0, sevdesk_id: null, name: 'Beispiel Lieferant GmbH', customer_number: null, email: null, street: 'Musterweg 1',
        zip: '12345', city: 'Musterstadt', country: 'Deutschland', deleted_in_sevdesk: 0 },
      supplier_number: 'L-1000', lines, totals: po.computeTotals(lines), receipts: [], invoices: [], date_changes: [],
    });
  }

  /** Gewähltes Logo als Data-URL für die Einstellungsseite (leer, wenn keines gewählt oder unlesbar). */
  orderLogoPreview(): string {
    const file = getSetting(this.db, 'order_logo_file');
    if (!file) return '';
    try {
      const mime = /\.jpe?g$/i.test(file) ? 'image/jpeg' : 'image/png';
      return `data:${mime};base64,${readFileSync(resolveDataFile(file)).toString('base64')}`;
    } catch {
      return '';
    }
  }

  private renderOrder(order: po.OrderDetail): Promise<Buffer> {
    const { company, tpl } = this.letterhead();
    return renderOrderPdf(order, company, tpl);
  }

  /** Firmendaten und Gestaltung (Logo, Besteller, Texte) für Bestellung und Lieferschein. */
  private letterhead(): { company: CompanyInfo; tpl: OrderTemplate } {
    const s = this.getSettings();
    const company: CompanyInfo = {
      name: s.company_name || 'Ihre Firma',
      street: s.company_street,
      zipCity: s.company_zip_city,
      country: s.company_country,
      email: s.company_email,
      phone: s.company_phone,
      vatId: s.company_vat_id,
      owner: s.company_owner,
      website: s.company_website,
      taxNumber: s.company_tax_number,
      bankName: s.company_bank_name,
      iban: s.company_iban,
      bic: s.company_bic,
    };
    let logo: Buffer | undefined;
    if (s.orderLogoFile) {
      try {
        logo = readFileSync(resolveDataFile(s.orderLogoFile));
      } catch {
        /* Logo fehlt: ohne Logo drucken */
      }
    }
    const d = s.orderTemplateDefaults;
    return { company, tpl: {
      logo,
      buyerName: s.order_buyer_name || d.buyerName,
      buyerPhone: s.order_buyer_phone || d.buyerPhone,
      buyerEmail: s.order_buyer_email || d.buyerEmail,
      intro: s.order_intro || d.intro,
      hints: s.order_hints || d.hints,
      closing: s.order_closing || undefined,
      confirmationBox: s.order_confirmation_box !== '0',
    } };
  }

  // --- Sync -------------------------------------------------------------------
  /** Adapter zum angebundenen Buchhaltungsprogramm (siehe src/core/accounting). */
  private connector(): AccountingConnector {
    const token = this.tokens.get();
    if (!token) throw new Error('Bitte zuerst den SevDesk-API-Token in den Einstellungen hinterlegen');
    return createConnector(this.db, { token, fetch: this.fetchFn });
  }

  /** Vollständiger Abgleich: erst Änderungen hochladen, dann Stammdaten holen. */
  async syncNow(): Promise<SyncStatus> {
    if (this.syncing) return this.syncStatus();
    this.syncing = true;
    try {
      const connector = this.connector();
      const push = await connector.push(this.db);
      const pull = await connector.pull(this.db);
      await pj.refreshOpenProjects(this.db, connector);
      this.lastResult =
        (push.held ? 'Übertragung angehalten (Sicherung eingespielt) · ' : `${push.processed} übertragen, ${push.failed} Fehler · `) +
        `${pull.suppliers.created + pull.suppliers.updated} Lieferanten, ${pull.articles.created + pull.articles.updated} Artikel, ${pull.contacts} Kontakte abgeglichen` +
        (pull.suppliers.removed + pull.articles.removed
          ? `, ${pull.suppliers.removed + pull.articles.removed} in SevDesk gelöscht`
          : '');
      this.lastError = undefined;
      getLogger().info('sync', 'Abgleich fertig', { result: this.lastResult });
    } catch (err) {
      this.lastError = (err as Error).message;
      getLogger().error('sync', 'Abgleich fehlgeschlagen', err);
    } finally {
      this.syncing = false;
    }
    return this.syncStatus();
  }

  /** Nach einem Ereignis sofort im Hintergrund übertragen (falls Token vorhanden). */
  private kickPush(): void {
    if (!this.tokens.get() || this.syncing) return;
    this.syncing = true;
    Promise.resolve()
      .then(() => this.connector().push(this.db))
      .then((r) => {
        this.lastResult = r.held ? 'Übertragung angehalten (Sicherung eingespielt)' : `${r.processed} übertragen, ${r.failed} Fehler`;
        this.lastError = undefined;
      })
      .catch((e) => {
        this.lastError = (e as Error).message;
        getLogger().error('sync', 'Übertragung fehlgeschlagen', e);
      })
      .finally(() => (this.syncing = false));
  }

  syncStatus(): SyncStatus {
    const o = outboxSummary(this.db);
    return {
      running: this.syncing,
      lastPullAt: getSetting(this.db, 'last_pull_at'),
      lastResult: this.lastResult,
      lastError: this.lastError,
      pending: o.pending,
      failed: o.failed,
      heldSince: outboxHeldSince(this.db),
      heldEntries: heldEntries(this.db).length,
    };
  }

  /** Nach einer Wiederherstellung: offene Aufträge senden (`discard=false`) oder verwerfen. */
  releaseOutboxHold = (discard: boolean) => {
    const n = releaseOutboxHold(this.db, discard);
    getLogger().info('sync', discard ? `Übertragung freigegeben, ${n} offene Aufträge verworfen` : 'Übertragung freigegeben');
    if (!discard) this.kickPush();
    return n;
  };

  /** Fehler aus der Oberfläche ins Protokoll schreiben. */
  logRendererError = (info: { message?: string; stack?: string; source?: string }) => {
    getLogger().error('renderer', String(info?.message ?? 'Fehler').slice(0, 1000), {
      stack: info?.stack?.slice(0, 4000),
      source: info?.source?.slice(0, 500),
    });
    return true;
  };

  // --- Datensicherung ----------------------------------------------------------
  appInfo(): AppInfo {
    if (!this.options.app) throw new Error('Programminfo nicht verfügbar');
    return this.options.app;
  }

  backupDir(): string {
    return backupDirFor(this.db, this.appInfo().dataDir);
  }

  /** Sicherungen; die neuesten zehn mit Inhaltsangabe, damit niemand versehentlich einen leeren Stand einspielt. */
  backups() {
    const dir = this.backupDir();
    const current = summarizeDb(this.db);
    const backups = listBackups(dir).map((b, i) => {
      if (i >= 10) return b;
      try {
        const s = summarizeFile(b.file);
        return { ...b, content: describeSummary(s), losesData: losesData(current, s) };
      } catch {
        return { ...b, content: 'nicht lesbar', losesData: true };
      }
    });
    return { dir, custom: !!getSetting(this.db, 'backup_dir'), current: describeSummary(current), backups };
  }

  createBackup = () => createBackup(this.db, this.backupDir(), 'manuell');

  /** Zurück zum Standardordner für Sicherungen. */
  resetBackupDir = () => {
    setSetting(this.db, 'backup_dir', '');
    return this.backupDir();
  };

  outbox = () => outboxSummary(this.db).entries;
  retryFailed = () => retryFailed(this.db);
  recentEvents = () => this.db.prepare('SELECT * FROM event_log ORDER BY id DESC LIMIT 200').all();
}

/** Namen der Methoden, die die Oberfläche aufrufen darf. */
export const IPC_METHODS = [
  'getSettings', 'saveSettings', 'setToken', 'testConnection', 'licenseStatus', 'activateLicense',
  'listSuppliers', 'createSupplier', 'updateSupplier', 'listContacts', 'contactCategories', 'countries', 'createContact', 'listArticles', 'createArticle', 'updateArticle',
  'articlesBelowMinStock', 'adjustStock', 'listMovements',
  'listProjects', 'getProject', 'createProject', 'updateProject', 'setProjectStatus', 'deleteProject', 'setOrderProject',
  'setInvoiceProject', 'addProjectCost', 'deleteProjectCost', 'projectDocuments', 'linkProjectDocument', 'unlinkProjectDocument',
  'setProjectDocumentCounts',
  'listEmployees', 'saveEmployee', 'deleteEmployee', 'timeActivities', 'listTimeEntries', 'addTimeEntry', 'updateTimeEntry',
  'deleteTimeEntry', 'weekSheet', 'setWeekCell',
  'listOrders', 'getOrder', 'orderDefaults', 'nextOrderNumber', 'setNextOrderNumber', 'orderLogoPreview', 'supplierContactPersons', 'createOrder', 'updateOrder', 'deleteDraft', 'placeOrder', 'cancelOrder',
  'listDeliveryNotes', 'getDeliveryNote', 'createDeliveryNote', 'updateDeliveryNote', 'deleteDeliveryDraft', 'issueDeliveryNote',
  'cancelDeliveryNote', 'deliveryDefaults', 'nextDeliveryNumber', 'setNextDeliveryNumber', 'deliverySourcePositions',
  'recordConfirmation', 'deliverySchedule', 'orderMail', 'sendOrderMail', 'setSmtpPassword', 'sendTestMail', 'receiveGoods', 'listInvoices', 'recordInvoice', 'resolveUnclearInvoice',
  'syncNow', 'syncStatus', 'outbox', 'retryFailed', 'releaseOutboxHold', 'recentEvents',
  'appInfo', 'backups', 'createBackup', 'resetBackupDir', 'logRendererError',
] as const satisfies readonly (keyof ErpService)[];
