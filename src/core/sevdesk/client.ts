import { getLogger } from '../logger';
/**
 * Schlanker Client für die SevDesk-API (v1).
 *
 * Der gesamte Zugriff auf SevDesk läuft über diese Datei. Wenn sich Feldnamen der API
 * ändern oder sich beim Test mit einem echten Konto Abweichungen zeigen, wird nur hier
 * angepasst.
 */

export const DEFAULT_BASE_URL = 'https://my.sevdesk.de/api/v1';

/** SevDesk-Kontaktkategorie „Lieferant“. */
export const SUPPLIER_CATEGORY_ID = 2;
/** Standard-Einheit „Stück“. */
export const DEFAULT_UNITY_ID = 1;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface SevdeskContact {
  id: string;
  name?: string | null;
  surename?: string | null;
  familyname?: string | null;
  customerNumber?: string | null;
  /** Freitext; die App legt hier beim Anlegen eine eindeutige Referenz ab. */
  description?: string | null;
  category?: { id: string } | null;
  /** Bei Personen: die Organisation, zu der sie als Ansprechpartner gehören. */
  parent?: { id: string } | null;
  vatNumber?: string | null;
  taxNumber?: string | null;
  update?: string;
}

export interface SevdeskContactAddress {
  id: string;
  contact?: { id: string } | null;
  street?: string | null;
  zip?: string | null;
  city?: string | null;
  country?: { id: string } | null;
}

export interface SevdeskCommunicationWay {
  id: string;
  contact?: { id: string } | null;
  /** EMAIL, PHONE, MOBILE oder WEB */
  type?: string | null;
  value?: string | null;
  main?: string | number | boolean | null;
}

/** Verkaufsbeleg (Rechnung oder Angebot/Auftrag) – nur die für die Nachkalkulation nötigen Felder. */
export interface SevdeskSalesDocument {
  id: string;
  invoiceNumber?: string;
  invoiceDate?: string;
  invoiceType?: string;
  orderNumber?: string;
  orderDate?: string;
  orderType?: string;
  header?: string;
  status?: string | number;
  sumNet?: string | number;
  sumGross?: string | number;
}

/** Position eines Auftrags (Angebot/AB/Lieferschein) in SevDesk. */
export interface SevdeskOrderPosition {
  id: string;
  positionNumber?: string | number;
  name?: string | null;
  /** Langtext, oft mit HTML. */
  text?: string | null;
  quantity?: string | number;
  part?: { id: string } | null;
  unity?: { id: string; name?: string } | null;
}

export interface SevdeskCategory {
  id: string;
  name: string;
}

export interface SevdeskPart {
  id: string;
  name: string;
  partNumber?: string | null;
  stock?: string | number | null;
  stockEnabled?: string | number | boolean | null;
  pricePurchase?: string | number | null;
  priceNet?: string | number | null;
  taxRate?: string | number | null;
  unity?: { id: string } | null;
  category?: { id: string } | null;
  sevClient?: { id: string } | null;
  status?: string | number | null;
  /** Interner Kommentar; die App legt hier beim Anlegen eine eindeutige Referenz ab. */
  internalComment?: string | null;
  update?: string;
}

export interface VoucherPositionInput {
  taxRate: number;
  sumNet: number;
  comment?: string;
}

export interface VoucherInput {
  supplierId?: string;
  supplierName: string;
  invoiceNumber: string;
  invoiceDate: string; // ISO yyyy-mm-dd
  dueDate?: string; // ISO yyyy-mm-dd
  positions: VoucherPositionInput[];
  /** Buchungskonto: in Buchhaltung 2.0 die AccountDatev-ID, in 1.0 die AccountingType-ID. */
  accountId: string;
  bookkeepingVersion: '1.0' | '2.0';
  /** Steuerregel (nur Buchhaltung 2.0). Standard 9 = „Vorsteuerabziehbare Aufwendungen“. */
  taxRuleId?: string;
  filename?: string;
}

export class SevdeskError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = 'SevdeskError';
  }

  /** Fehler, bei denen sich ein erneuter Versuch lohnt (Netz, Rate-Limit, Serverfehler). */
  get retryable(): boolean {
    return this.status === 0 || this.status === 409 || this.status === 429 || this.status >= 500;
  }
}

export interface SevdeskClientOptions {
  token: string;
  baseUrl?: string;
  fetch?: FetchLike;
}

const PAGE_SIZE = 100;

export class SevdeskClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fetchFn: FetchLike;

  constructor(opts: SevdeskClientOptions) {
    if (!opts.token) throw new Error('Kein SevDesk-API-Token hinterlegt.');
    this.token = opts.token;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { query?: Record<string, string | number>; json?: unknown; form?: FormData } = {},
  ): Promise<T> {
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));

    const headers: Record<string, string> = {
      Authorization: this.token,
      Accept: 'application/json',
    };
    let body: string | FormData | undefined;
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.json);
    } else if (opts.form) {
      body = opts.form;
    }

    let res: Response;
    const started = Date.now();
    const log = getLogger();
    try {
      res = await this.fetchFn(url.toString(), { method, headers, body });
    } catch (err) {
      log.warn('sevdesk', `${method} ${path} nicht erreichbar`, { error: (err as Error).message, ms: Date.now() - started });
      throw new SevdeskError(`SevDesk nicht erreichbar: ${(err as Error).message}`, 0);
    }
    // Der Token steht nur im Header und wird nie protokolliert.
    log.debug('sevdesk', `${method} ${path} → ${res.status}`, { ms: Date.now() - started });
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      // Abbruch erst beim Lesen der Antwort: wie ein Netzfehler behandeln (wiederholbar).
      throw new SevdeskError(`Verbindung zu SevDesk abgebrochen: ${(err as Error).message}`, 0);
    }
    if (!res.ok) {
      let msg = text;
      try {
        const parsed = JSON.parse(text);
        msg = parsed?.error?.message ?? parsed?.message ?? text;
      } catch {
        /* keine JSON-Antwort */
      }
      log.warn('sevdesk', `${method} ${path} fehlgeschlagen (${res.status})`, { message: String(msg).slice(0, 500) });
      throw new SevdeskError(`SevDesk ${method} ${path} fehlgeschlagen (${res.status}): ${msg}`, res.status, text);
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  private async listAll<T>(path: string, query: Record<string, string | number> = {}): Promise<T[]> {
    const out: T[] = [];
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const res = await this.request<{ objects: T[] }>('GET', path, {
        query: { ...query, limit: PAGE_SIZE, offset },
      });
      const page = res.objects ?? [];
      out.push(...page);
      if (page.length < PAGE_SIZE) return out;
    }
  }

  /** Prüft Token und liefert die Buchhaltungsversion ("1.0" oder "2.0"). */
  async getBookkeepingVersion(): Promise<'1.0' | '2.0'> {
    const res = await this.request<{ objects: { version: string } }>('GET', '/Tools/bookkeepingSystemVersion');
    return res.objects?.version === '1.0' ? '1.0' : '2.0';
  }

  listSuppliers(): Promise<SevdeskContact[]> {
    return this.listAll<SevdeskContact>('/Contact', {
      'category[id]': SUPPLIER_CATEGORY_ID,
      'category[objectName]': 'Category',
      depth: 1,
    });
  }

  /** Firmendaten des SevDesk-Kontos (Einstellungen › Unternehmen). */
  async getSevClient(): Promise<Record<string, unknown> | undefined> {
    const res = await this.request<{ objects: Record<string, unknown>[] | Record<string, unknown> }>('GET', '/SevClient');
    return Array.isArray(res.objects) ? res.objects[0] : res.objects;
  }

  /** Alle Kontakte (Organisationen und Personen) aller Kategorien. */
  listContacts(): Promise<SevdeskContact[]> {
    return this.listAll<SevdeskContact>('/Contact', { depth: 1 });
  }

  /** Alle Adressen aller Kontakte (SevDesk speichert sie getrennt vom Kontakt). */
  listContactAddresses(): Promise<SevdeskContactAddress[]> {
    return this.listAll<SevdeskContactAddress>('/ContactAddress');
  }

  /** Adressen eines Kontakts. */
  listAddressesOf(contactId: string): Promise<SevdeskContactAddress[]> {
    return this.listAll<SevdeskContactAddress>('/ContactAddress', { 'contact[id]': contactId, 'contact[objectName]': 'Contact' });
  }

  /** Kommunikationswege eines Kontakts. */
  listCommunicationWaysOf(contactId: string): Promise<SevdeskCommunicationWay[]> {
    return this.listAll<SevdeskCommunicationWay>('/CommunicationWay', { 'contact[id]': contactId, 'contact[objectName]': 'Contact' });
  }

  /** Alle E-Mail-Adressen, Telefonnummern und Webseiten aller Kontakte. */
  listCommunicationWays(): Promise<SevdeskCommunicationWay[]> {
    return this.listAll<SevdeskCommunicationWay>('/CommunicationWay');
  }

  /** Ländernamen (SevDesk liefert in Adressen nur die ID). */
  listCountries(): Promise<{ id: string; name: string }[]> {
    return this.listAll<{ id: string; name: string }>('/StaticCountry');
  }

  /** Kontaktkategorien (Kunde, Lieferant, Partner, Interessent und eigene). */
  listContactCategories(): Promise<SevdeskCategory[]> {
    return this.listCategories('Contact');
  }

  listCategories(objectType: string): Promise<SevdeskCategory[]> {
    return this.listAll<SevdeskCategory>('/Category', { objectType });
  }

  /** Rechnungen an einen Kontakt (Kunde). */
  listInvoicesOf(contactId: string): Promise<SevdeskSalesDocument[]> {
    return this.listAll<SevdeskSalesDocument>('/Invoice', { 'contact[id]': contactId, 'contact[objectName]': 'Contact' });
  }

  /** Angebote, Auftragsbestätigungen und Lieferscheine an einen Kontakt. */
  listOrdersOf(contactId: string): Promise<SevdeskSalesDocument[]> {
    return this.listAll<SevdeskSalesDocument>('/Order', { 'contact[id]': contactId, 'contact[objectName]': 'Contact' });
  }

  /** Positionen eines Auftrags, z. B. einer Auftragsbestätigung (mit Einheit). */
  listOrderPositions(orderId: string): Promise<SevdeskOrderPosition[]> {
    return this.listAll<SevdeskOrderPosition>('/OrderPos', { 'order[id]': orderId, 'order[objectName]': 'Order', embed: 'unity' });
  }

  /** Legt einen Kontakt beliebiger Kategorie an: Organisation (name) oder Person (surename/familyname). */
  async createContact(input: {
    name?: string;
    surename?: string;
    familyname?: string;
    categoryId: string;
    vatNumber?: string;
    ref: string;
  }): Promise<SevdeskContact> {
    const json: Record<string, unknown> = {
      description: input.ref,
      category: { id: Number(input.categoryId), objectName: 'Category' },
      status: 1000,
    };
    if (input.name) json.name = input.name;
    else {
      json.surename = input.surename ?? '';
      json.familyname = input.familyname ?? '';
    }
    if (input.vatNumber) json.vatNumber = input.vatNumber;
    const res = await this.request<{ objects: SevdeskContact }>('POST', '/Contact', { json });
    return res.objects;
  }

  async createContactAddress(
    contactId: string,
    a: { street?: string; zip?: string; city?: string; countryId: string; categoryId?: string },
  ): Promise<void> {
    await this.request('POST', '/ContactAddress', {
      json: {
        contact: { id: Number(contactId), objectName: 'Contact' },
        street: a.street ?? '',
        zip: a.zip ?? '',
        city: a.city ?? '',
        country: { id: Number(a.countryId), objectName: 'StaticCountry' },
        // Pflichtfeld laut API; gültige Werte aus /Category?objectType=ContactAddress.
        category: a.categoryId ? { id: Number(a.categoryId), objectName: 'Category' } : null,
      },
    });
  }

  /** type: EMAIL, PHONE, MOBILE oder WEB; Schlüssel 2 = „Arbeit“. */
  async createCommunicationWay(contactId: string, type: string, value: string): Promise<void> {
    await this.request('POST', '/CommunicationWay', {
      json: {
        contact: { id: Number(contactId), objectName: 'Contact' },
        type,
        value,
        key: { id: 2, objectName: 'CommunicationWayKey' },
        main: true,
      },
    });
  }

  /** `ref` ist eine eindeutige Referenz, an der eine unbestätigte Anlage wiedererkannt wird. */
  async createSupplier(input: { name: string; ref: string }): Promise<SevdeskContact> {
    const res = await this.request<{ objects: SevdeskContact }>('POST', '/Contact', {
      json: {
        name: input.name,
        description: input.ref,
        category: { id: SUPPLIER_CATEGORY_ID, objectName: 'Category' },
        status: 1000,
      },
    });
    return res.objects;
  }

  listParts(): Promise<SevdeskPart[]> {
    return this.listAll<SevdeskPart>('/Part');
  }

  async getPart(id: string): Promise<SevdeskPart> {
    const res = await this.request<{ objects: SevdeskPart[] }>('GET', `/Part/${encodeURIComponent(id)}`);
    const part = res.objects?.[0];
    if (!part) throw new SevdeskError(`Artikel ${id} nicht in SevDesk gefunden`, 404);
    return part;
  }

  async createPart(input: {
    name: string;
    partNumber: string;
    stock: number;
    taxRate: number;
    pricePurchase?: number;
    priceNet?: number;
    unityId?: string;
    /** Eindeutige Referenz, an der eine unbestätigte Anlage wiedererkannt wird. */
    ref: string;
  }): Promise<SevdeskPart> {
    const res = await this.request<{ objects: SevdeskPart }>('POST', '/Part', {
      json: {
        objectName: 'Part',
        name: input.name,
        partNumber: input.partNumber,
        stock: input.stock,
        stockEnabled: true,
        unity: { id: Number(input.unityId ?? DEFAULT_UNITY_ID), objectName: 'Unity' },
        taxRate: input.taxRate,
        pricePurchase: input.pricePurchase,
        priceNet: input.priceNet,
        internalComment: input.ref,
        status: 100,
      },
    });
    return res.objects;
  }

  /**
   * Setzt den Bestand eines Artikels auf `newStock`, aber nur, wenn er in SevDesk noch
   * `expectedStock` beträgt. SevDesk bietet keine atomare Delta-Operation; deshalb wird
   * unmittelbar vor dem Schreiben erneut gelesen. Hat sich der Bestand inzwischen geändert
   * (z. B. durch eine Rechnung in SevDesk), wird mit einem wiederholbaren Konflikt (409)
   * abgebrochen und der Aufruf rechnet beim nächsten Versuch mit dem neuen Wert.
   * Ein verbleibendes Restfenster von wenigen Millisekunden zwischen Prüfung und Schreiben
   * lässt sich mit der SevDesk-API nicht schließen.
   */
  async setPartStockIfUnchanged(id: string, expectedStock: number, newStock: number): Promise<void> {
    const part = await this.getPart(id);
    const current = toNumber(part.stock);
    if (!sameQuantity(current, expectedStock)) {
      throw new SevdeskError(
        `Bestand von Artikel ${id} wurde in SevDesk zwischenzeitlich geändert (${expectedStock} → ${current})`,
        409,
      );
    }
    const body: Record<string, unknown> = { stock: round(newStock, 4) };
    // Laut Doku sind diese Felder bei PUT /Part Pflicht.
    if (part.category?.id) body.category = { id: Number(part.category.id), objectName: 'Category' };
    if (part.unity?.id) body.unity = { id: Number(part.unity.id), objectName: 'Unity' };
    if (part.sevClient?.id) body.sevClient = { id: Number(part.sevClient.id), objectName: 'SevClient' };
    await this.request('PUT', `/Part/${encodeURIComponent(id)}`, { json: body });
  }

  /** Lädt eine Datei (z. B. PDF der Lieferantenrechnung) hoch; liefert den temporären Dateinamen. */
  async uploadVoucherFile(fileName: string, data: Uint8Array, mime = 'application/pdf'): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(data)], { type: mime }), fileName);
    const res = await this.request<{ objects: { filename: string } }>('POST', '/Voucher/Factory/uploadTempFile', {
      form,
    });
    return res.objects.filename;
  }

  /** Legt einen Ausgabe-Beleg (Lieferantenrechnung) an; liefert die Beleg-ID. */
  async createExpenseVoucher(input: VoucherInput): Promise<string> {
    const body = buildVoucherBody(input);
    const res = await this.request<{ objects: { voucher: { id: string } } }>(
      'POST',
      '/Voucher/Factory/saveVoucher',
      { json: body },
    );
    return String(res.objects.voucher.id);
  }
}

/** Baut den Request-Body für saveVoucher. Separat exportiert, damit er testbar ist. */
export function buildVoucherBody(input: VoucherInput): Record<string, unknown> {
  if (input.positions.length === 0) throw new Error('Beleg ohne Positionen');
  const voucher: Record<string, unknown> = {
    objectName: 'Voucher',
    mapAll: true,
    voucherDate: toGermanDate(input.invoiceDate),
    description: input.invoiceNumber,
    status: 100,
    creditDebit: 'C',
    voucherType: 'VOU',
    supplierName: input.supplierName,
  };
  if (input.supplierId) voucher.supplier = { id: Number(input.supplierId), objectName: 'Contact' };
  if (input.dueDate) voucher.paymentDeadline = toGermanDate(input.dueDate);
  if (input.bookkeepingVersion === '2.0') {
    voucher.taxRule = { id: Number(input.taxRuleId?.trim() || 9), objectName: 'TaxRule' };
  } else {
    voucher.taxType = 'default';
  }

  const voucherPosSave = input.positions.map((p) => {
    const pos: Record<string, unknown> = {
      objectName: 'VoucherPos',
      mapAll: true,
      taxRate: p.taxRate,
      net: true,
      sumNet: round(p.sumNet, 2),
      comment: p.comment,
    };
    if (input.bookkeepingVersion === '2.0') {
      pos.accountDatev = { id: Number(input.accountId), objectName: 'AccountDatev' };
    } else {
      pos.accountingType = { id: Number(input.accountId), objectName: 'AccountingType' };
    }
    return pos;
  });

  const body: Record<string, unknown> = { voucher, voucherPosSave, voucherPosDelete: null };
  if (input.filename) body.filename = input.filename;
  return body;
}

export function toNumber(v: unknown): number {
  if (v === null || v === undefined || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

export function sameQuantity(a: number, b: number): boolean {
  return Math.abs(a - b) < 1e-6;
}

export function toBool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

export function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round((n + Number.EPSILON) * f) / f;
}

/** yyyy-mm-dd → dd.mm.yyyy */
export function toGermanDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) throw new Error(`Ungültiges Datum: ${iso}`);
  return `${m[3]}.${m[2]}.${m[1]}`;
}

export function contactDisplayName(c: SevdeskContact): string {
  if (c.name) return c.name;
  return [c.surename, c.familyname].filter(Boolean).join(' ') || `Kontakt ${c.id}`;
}
