import { DB, getSetting, setSetting } from './db';
import * as md from './masterdata';
import * as po from './purchasing';
import { outboxSummary, retryFailed } from './outbox';
import {
  companyKeysFromSevdesk,
  contactCategories,
  countries,
  createContact,
  NewContactInput,
  pullFromSevdesk,
  pushToSevdesk,
  resolveUnclearInvoice,
} from './sync';
import { SevdeskClient, DEFAULT_BASE_URL, FetchLike } from './sevdesk/client';
import { renderOrderPdf, CompanyInfo } from './pdf';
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
  'voucher_account_id',
  'voucher_tax_rule_id',
  'sync_interval_minutes',
  'sevdesk_base_url',
] as const;
export type EditableSetting = (typeof EDITABLE_SETTINGS)[number];

export interface TokenStore {
  get(): string | undefined;
  set(token: string): void;
}

export interface SyncStatus {
  running: boolean;
  lastPullAt?: string;
  lastResult?: string;
  lastError?: string;
  pending: number;
  failed: number;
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
  ) {}

  // --- Einstellungen & Lizenz -------------------------------------------------
  getSettings(): Record<EditableSetting, string> & {
    hasToken: boolean;
    companyFromSevdesk: string;
    sevclientFields: Record<string, string>;
    companyLockedKeys: string[];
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
      companyFromSevdesk: getSetting(this.db, 'company_from_sevdesk') || '',
      sevclientFields,
      companyLockedKeys: companyKeysFromSevdesk(this.db),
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

  async testConnection(): Promise<{ ok: true; bookkeepingVersion: string }> {
    const version = await this.client().getBookkeepingVersion();
    return { ok: true, bookkeepingVersion: version };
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
  getOrder = (id: number) => po.getOrder(this.db, id);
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

  orderPdf(id: number): Promise<Buffer> {
    const s = this.getSettings();
    const company: CompanyInfo = {
      name: s.company_name || 'Ihre Firma',
      street: s.company_street,
      zipCity: s.company_zip_city,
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
    return renderOrderPdf(po.getOrder(this.db, id), company);
  }

  // --- Sync -------------------------------------------------------------------
  private client(): SevdeskClient {
    const token = this.tokens.get();
    if (!token) throw new Error('Bitte zuerst den SevDesk-API-Token in den Einstellungen hinterlegen');
    return new SevdeskClient({
      token,
      baseUrl: getSetting(this.db, 'sevdesk_base_url') || DEFAULT_BASE_URL,
      fetch: this.fetchFn,
    });
  }

  /** Vollständiger Abgleich: erst Änderungen hochladen, dann Stammdaten holen. */
  async syncNow(): Promise<SyncStatus> {
    if (this.syncing) return this.syncStatus();
    this.syncing = true;
    try {
      const client = this.client();
      const push = await pushToSevdesk(this.db, client);
      const pull = await pullFromSevdesk(this.db, client);
      this.lastResult =
        `${push.processed} übertragen, ${push.failed} Fehler · ` +
        `${pull.suppliers.created + pull.suppliers.updated} Lieferanten, ${pull.articles.created + pull.articles.updated} Artikel, ${pull.contacts} Kontakte abgeglichen` +
        (pull.suppliers.removed + pull.articles.removed
          ? `, ${pull.suppliers.removed + pull.articles.removed} in SevDesk gelöscht`
          : '');
      this.lastError = undefined;
    } catch (err) {
      this.lastError = (err as Error).message;
    } finally {
      this.syncing = false;
    }
    return this.syncStatus();
  }

  /** Nach einem Ereignis sofort im Hintergrund übertragen (falls Token vorhanden). */
  private kickPush(): void {
    if (!this.tokens.get() || this.syncing) return;
    this.syncing = true;
    pushToSevdesk(this.db, this.client())
      .then((r) => {
        this.lastResult = `${r.processed} übertragen, ${r.failed} Fehler`;
        this.lastError = undefined;
      })
      .catch((e) => (this.lastError = (e as Error).message))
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
    };
  }

  outbox = () => outboxSummary(this.db).entries;
  retryFailed = () => retryFailed(this.db);
  recentEvents = () => this.db.prepare('SELECT * FROM event_log ORDER BY id DESC LIMIT 200').all();
}

/** Namen der Methoden, die die Oberfläche aufrufen darf. */
export const IPC_METHODS = [
  'getSettings', 'saveSettings', 'setToken', 'testConnection', 'licenseStatus', 'activateLicense',
  'listSuppliers', 'createSupplier', 'updateSupplier', 'listContacts', 'contactCategories', 'countries', 'createContact', 'listArticles', 'createArticle', 'updateArticle',
  'articlesBelowMinStock', 'adjustStock', 'listMovements',
  'listOrders', 'getOrder', 'createOrder', 'updateOrder', 'deleteDraft', 'placeOrder', 'cancelOrder',
  'receiveGoods', 'listInvoices', 'recordInvoice', 'resolveUnclearInvoice',
  'syncNow', 'syncStatus', 'outbox', 'retryFailed', 'recentEvents',
] as const satisfies readonly (keyof ErpService)[];
