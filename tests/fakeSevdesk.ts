import { FetchLike } from '../src/core/sevdesk/client';

export interface RecordedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  body: unknown;
  headers: Record<string, string>;
}

/** Nachbau der benötigten SevDesk-Endpunkte im Speicher – für Tests ohne echtes Konto. */
export class FakeSevdesk {
  contacts: any[] = [];
  parts: any[] = [];
  vouchers: any[] = [];
  requests: RecordedRequest[] = [];
  version = '2.0';
  /** Wenn gesetzt, antworten alle Aufrufe mit diesem Status. */
  failWith?: number;
  /** Wird bei jedem GET /Part/{id} aufgerufen – zum Simulieren gleichzeitiger Änderungen. */
  onGetPart?: (part: any) => void;
  /** Schreibt den nächsten PUT, verliert aber die Antwort (Netzabbruch). */
  losePutResponse = false;
  /** Legt den nächsten Beleg an, verliert aber die Antwort. */
  loseVoucherResponse = false;
  /** Pfade, deren nächste Antwort beim Lesen des Körpers abbricht. */
  breakBodyOnce = new Set<string>();
  /** POST-Pfade, die anlegen, deren Antwort aber verloren geht (einmalig). */
  loseCreateResponse = new Set<string>();
  categories = [
    { id: '2', name: 'Lieferant' },
    { id: '3', name: 'Kunde' },
    { id: '4', name: 'Partner' },
    { id: '28', name: 'Interessent' },
  ];
  failCategories = false;
  sevClient: Record<string, unknown> | null = null;
  addressCategories = [
    { id: '43', name: 'Privat' },
    { id: '47', name: 'Rechnungsadresse' },
  ];
  addresses: any[] = [];
  communicationWays: any[] = [];
  failDetails = false;
  salesInvoices: any[] = [];
  salesOrders: any[] = [];
  salesOrderPositions: any[] = [];
  failCountries = false;
  private nextId = 1000;

  fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/api\/v1/, '');
    const method = init?.method ?? 'GET';
    let body: unknown = undefined;
    if (typeof init?.body === 'string') body = JSON.parse(init.body);
    else if (init?.body instanceof FormData) body = init.body;
    this.requests.push({ method, path, query: u.searchParams, body, headers: init?.headers as Record<string, string> });

    if (this.breakBodyOnce.delete(path)) {
      return new Response(new ReadableStream({ start: (c) => c.error(new TypeError('terminated')) }), { status: 200 });
    }
    if (this.failWith) return json({ error: { message: 'Fehler simuliert' } }, this.failWith);
    if ((init?.headers as Record<string, string>)?.Authorization !== 'test-token') {
      return json({ error: { message: 'Authentication required' } }, 401);
    }

    const page = <T>(list: T[]) => {
      const offset = Number(u.searchParams.get('offset') ?? 0);
      const limit = Number(u.searchParams.get('limit') ?? 100);
      return json({ objects: list.slice(offset, offset + limit) });
    };

    if (method === 'GET' && path === '/SevClient') {
      if (!this.sevClient) return json({ error: { message: 'kaputt' } }, 500);
      return json({ objects: [this.sevClient] });
    }
    if (method === 'GET' && path === '/Tools/bookkeepingSystemVersion') return json({ objects: { version: this.version } });
    if (method === 'GET' && (path === '/ContactAddress' || path === '/CommunicationWay')) {
      if (this.failDetails) return json({ error: { message: 'kaputt' } }, 500);
      const cid = u.searchParams.get('contact[id]');
      return page((path === '/ContactAddress' ? this.addresses : this.communicationWays).filter((x) => !cid || x.contact?.id === cid));
    }
    if (method === 'POST' && (path === '/ContactAddress' || path === '/CommunicationWay')) {
      if (this.failDetails) return json({ error: { message: 'abgelehnt' } }, 400);
      const b = body as any;
      if (path === '/ContactAddress' && !b.category?.id) return json({ error: { message: 'category required' } }, 400);
      const row = { ...b, id: String(this.nextId++), contact: { id: String(b.contact.id) }, country: b.country && { id: String(b.country.id) } };
      (path === '/ContactAddress' ? this.addresses : this.communicationWays).push(row);
      if (this.loseCreateResponse.delete(path)) throw new TypeError('fetch failed');
      return json({ objects: row }, 201);
    }
    if (method === 'GET' && (path === '/Invoice' || path === '/Order')) {
      const cid = u.searchParams.get('contact[id]');
      return page((path === '/Invoice' ? this.salesInvoices : this.salesOrders).filter((x) => !cid || x.contact?.id === cid));
    }
    if (method === 'GET' && path === '/OrderPos') {
      const oid = u.searchParams.get('order[id]');
      return page(this.salesOrderPositions.filter((p) => p.order?.id === oid));
    }
    if (method === 'GET' && path === '/StaticCountry') {
      if (this.failCountries) return json({ error: { message: 'kaputt' } }, 500);
      return page([{ id: '1', name: 'Deutschland' }, { id: '2', name: 'Österreich' }]);
    }
    if (method === 'GET' && path === '/Category') {
      if (this.failCategories) return json({ error: { message: 'kaputt' } }, 500);
      const type = u.searchParams.get('objectType');
      return page(type === 'Contact' ? this.categories : type === 'ContactAddress' ? this.addressCategories : []);
    }
    if (method === 'GET' && path === '/Contact') {
      const cat = u.searchParams.get('category[id]');
      return page(this.contacts.filter((c) => !cat || String(c.category?.id) === cat));
    }
    if (method === 'POST' && path === '/Contact') {
      const b = body as any;
      const c = {
        id: String(this.nextId++), name: b.name, surename: b.surename, familyname: b.familyname, vatNumber: b.vatNumber,
        description: b.description, category: { id: String(b.category.id) },
      };
      this.contacts.push(c);
      if (this.loseCreateResponse.delete('/Contact')) throw new TypeError('fetch failed');
      return json({ objects: c }, 201);
    }
    if (method === 'GET' && path === '/Part') return page(this.parts);
    let m = /^\/Part\/(\w+)$/.exec(path);
    if (m && method === 'GET') {
      const p = this.parts.find((x) => x.id === m![1]);
      if (p) this.onGetPart?.(p);
      return p ? json({ objects: [p] }) : json({ objects: [] });
    }
    if (m && method === 'PUT') {
      const p = this.parts.find((x) => x.id === m![1]);
      if (!p) return json({ error: { message: 'not found' } }, 404);
      const b = body as any;
      if (!b.category || !b.unity || !b.sevClient) return json({ error: { message: 'category, unity, sevClient required' } }, 400);
      p.stock = String(b.stock);
      if (this.losePutResponse) {
        this.losePutResponse = false;
        throw new TypeError('fetch failed');
      }
      return json({ objects: p });
    }
    if (method === 'POST' && path === '/Part') {
      const b = body as any;
      const p = {
        id: String(this.nextId++),
        name: b.name,
        partNumber: b.partNumber,
        internalComment: b.internalComment,
        stock: String(b.stock),
        stockEnabled: '1',
        taxRate: String(b.taxRate),
        pricePurchase: b.pricePurchase == null ? null : String(b.pricePurchase),
        unity: { id: String(b.unity.id) },
        category: { id: '1' },
        sevClient: { id: '42' },
      };
      this.parts.push(p);
      if (this.loseCreateResponse.delete('/Part')) throw new TypeError('fetch failed');
      return json({ objects: p }, 201);
    }
    if (method === 'POST' && path === '/Voucher/Factory/uploadTempFile') {
      return json({ objects: { filename: 'tmp_abc.pdf' } }, 201);
    }
    if (method === 'POST' && path === '/Voucher/Factory/saveVoucher') {
      const v = { id: String(this.nextId++), ...(body as any) };
      this.vouchers.push(v);
      if (this.loseVoucherResponse) {
        this.loseVoucherResponse = false;
        throw new TypeError('fetch failed');
      }
      return json({ objects: { voucher: { id: v.id }, voucherPos: [] } }, 201);
    }
    return json({ error: { message: `Unbekannt: ${method} ${path}` } }, 404);
  };

  addPart(p: Partial<any> & { id: string; name: string }) {
    this.parts.push({ stock: '0', stockEnabled: '1', taxRate: '19', unity: { id: '1' }, category: { id: '1' }, sevClient: { id: '42' }, ...p });
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
