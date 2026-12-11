import { DB } from '../db';
import { pullFromSevdesk, pushToSevdesk } from '../sync';
import { round, SevdeskClient, SevdeskSalesDocument } from '../sevdesk/client';
import { AccountingConnector, CustomerDocument, OrderPosition } from './connector';

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Übersetzt einen SevDesk-Beleg (/Invoice oder /Order) in einen Kundenbeleg. */
export function sevdeskDocument(type: 'Invoice' | 'Order', d: SevdeskSalesDocument): CustomerDocument {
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

/** Adapter für SevDesk. Alle HTTP-Aufrufe bleiben in sevdesk/client.ts. */
export class SevdeskConnector implements AccountingConnector {
  readonly system = 'sevdesk' as const;
  readonly label = 'SevDesk';
  readonly capabilities = { stock: true, orderConfirmations: true, expenseVouchers: true, contactCategories: true };

  constructor(readonly client: SevdeskClient) {}

  async testConnection() {
    const version = await this.client.getBookkeepingVersion();
    return { detail: `Buchhaltung ${version}` };
  }

  push(db: DB, now?: Date) {
    return pushToSevdesk(db, this.client, now);
  }

  pull(db: DB) {
    return pullFromSevdesk(db, this.client);
  }

  async customerDocuments(contactId: string) {
    const [invoices, orders] = await Promise.all([this.client.listInvoicesOf(contactId), this.client.listOrdersOf(contactId)]);
    return [...invoices.map((d) => sevdeskDocument('Invoice', d)), ...orders.map((d) => sevdeskDocument('Order', d))];
  }

  async orderPositions(orderId: string): Promise<OrderPosition[]> {
    return (await this.client.listOrderPositions(orderId)).map((p) => ({
      id: String(p.id),
      sort: Number(p.positionNumber ?? 0),
      name: p.name ?? null,
      text: p.text ?? null,
      quantity: Number(p.quantity ?? 0),
      articleId: p.part?.id ? String(p.part.id) : null,
      unitName: p.unity?.name ?? null,
    }));
  }
}
