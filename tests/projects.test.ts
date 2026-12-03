import { describe, expect, it, beforeEach } from 'vitest';
import { openDatabase, DB } from '../src/core/db';
import { createSupplier } from '../src/core/masterdata';
import { cancelOrder, createOrder, placeOrder, recordSupplierInvoice } from '../src/core/purchasing';
import {
  addProjectCost,
  createProject,
  deleteProject,
  getProject,
  linkDocument,
  listProjects,
  refreshProjectDocuments,
  setDocumentCounts,
  setOrderProject,
  updateProject,
} from '../src/core/projects';
import { SevdeskConnector, sevdeskDocument } from '../src/core/accounting';
import { SevdeskClient } from '../src/core/sevdesk/client';
import { FakeSevdesk } from './fakeSevdesk';

let db: DB;
let fake: FakeSevdesk;
let client: SevdeskClient;

beforeEach(() => {
  db = openDatabase(':memory:');
  fake = new FakeSevdesk();
  client = new SevdeskClient({ token: 'test-token', baseUrl: 'https://fake.local/api/v1', fetch: fake.fetch });
});

function customer(sevdeskId: string | null = '900') {
  return Number(db.prepare(`INSERT INTO contacts (sevdesk_id, name, category_id) VALUES (?, 'Eisenwerk Bassum GmbH', '3')`).run(sevdeskId).lastInsertRowid);
}

describe('Projekte', () => {
  it('vergibt fortlaufende Projektnummern und prüft Eingaben', () => {
    const c = customer();
    const year = new Date().getFullYear();
    expect(createProject(db, { name: 'Vorrichtungen Ecksäule', customer_contact_id: c }).number).toBe(`P-${year}-0001`);
    expect(createProject(db, { name: 'Zweites' }).number).toBe(`P-${year}-0002`);
    expect(() => createProject(db, { name: ' ' })).toThrow(/Projektnamen/);
    expect(() => createProject(db, { name: 'X', customer_contact_id: 999 })).toThrow(/Kunde/);
  });

  it('rechnet Plan und Ist aus Kundenbelegen, Bestellungen, Rechnungen und weiteren Kosten', () => {
    const p = createProject(db, { name: 'Vorrichtungen', customer_contact_id: customer() });
    const s = createSupplier(db, { name: 'Vinyas' });
    // Umsatz: Angebot 60.000, Auftragsbestätigung 58.000 (gilt als Plan), Abschlag 29.000 + Schluss 29.000
    linkDocument(db, p.id, sevdeskDocument('Order', { id: '1', orderType: 'AN', orderNumber: 'AN-1', status: '500', sumNet: '60000', sumGross: '71400' }));
    linkDocument(db, p.id, sevdeskDocument('Order', { id: '2', orderType: 'AB', orderNumber: 'AB-1', status: '500', sumNet: '58000', sumGross: '69020' }));
    linkDocument(db, p.id, sevdeskDocument('Invoice', { id: '3', invoiceType: 'AR', invoiceNumber: 'RE-1', status: '1000', sumNet: '29000', sumGross: '34510' }));
    linkDocument(db, p.id, sevdeskDocument('Invoice', { id: '4', invoiceType: 'RE', invoiceNumber: 'RE-2', status: '200', sumNet: '29000', sumGross: '34510' }));
    linkDocument(db, p.id, sevdeskDocument('Invoice', { id: '5', invoiceType: 'RE', invoiceNumber: 'Entwurf', status: '100', sumNet: '999', sumGross: '999' }));
    // Kosten: Bestellung 35.000, davon 17.500 berechnet; stornierte Bestellung zählt nicht
    const o = createOrder(db, { supplier_id: s.id, project_id: p.id, lines: [{ description: 'Vorrichtung', quantity: 2, unit_price_net: 17500 }] });
    placeOrder(db, o.id);
    recordSupplierInvoice(db, { order_id: o.id, invoice_number: 'V-1', invoice_date: '2026-12-01', positions: [{ taxRate: 19, net: 17500 }] });
    const x = createOrder(db, { supplier_id: s.id, lines: [{ description: 'Falsch', quantity: 1, unit_price_net: 5000 }] });
    setOrderProject(db, x.id, p.id);
    cancelOrder(db, x.id);
    addProjectCost(db, p.id, { cost_date: '2026-12-02', description: 'Montage vor Ort', amount_net: 1200 });
    addProjectCost(db, p.id, { cost_date: '2026-12-02', description: 'Konstruktion (geplant)', amount_net: 3000, planned: true });

    const d = getProject(db, p.id);
    expect(d.documents.find((x) => x.number === 'Entwurf')?.counts).toBe(0);
    expect(d.figures).toMatchObject({
      revenuePlan: 58000,
      revenueActual: 58000,
      costPlan: 39200,
      costActual: 18700,
      costOpen: 17500,
      marginPlan: 18800,
      marginActual: 39300,
      marginPlanPct: 32.4,
      marginActualPct: 67.8,
    });
    expect(d.orders).toHaveLength(2);
    expect(d.supplierInvoices).toHaveLength(1);
    expect(listProjects(db)[0].figures.revenuePlan).toBe(58000);

    // Abschlagsrechnung nicht doppelt zählen, wenn die Schlussrechnung den Gesamtbetrag enthält
    setDocumentCounts(db, d.documents.find((x) => x.number === 'RE-1')!.id, false);
    expect(getProject(db, p.id).figures.revenueActual).toBe(29000);
    expect(() => deleteProject(db, p.id)).toThrow(/zugeordnet/);
  });

  it('rechnet Rechnungen ohne Bestellung über die Projektzuordnung ein', async () => {
    const { setInvoiceProject } = await import('../src/core/projects');
    const p = createProject(db, { name: 'P' });
    const s = createSupplier(db, { name: 'Spedition' });
    const a = recordSupplierInvoice(db, { supplier_id: s.id, project_id: p.id, invoice_number: 'F-1', invoice_date: '2026-12-01', positions: [{ taxRate: 19, net: 400 }] });
    expect(a.project_id).toBe(p.id);
    const b = recordSupplierInvoice(db, { supplier_id: s.id, invoice_number: 'F-2', invoice_date: '2026-12-01', positions: [{ taxRate: 19, net: 100 }] });
    setInvoiceProject(db, b.id, p.id);
    expect(getProject(db, p.id).figures).toMatchObject({ costActual: 500, costPlan: 500 });

    const o = createOrder(db, { supplier_id: s.id, lines: [{ description: 'x', quantity: 1, unit_price_net: 1 }] });
    placeOrder(db, o.id);
    const c = recordSupplierInvoice(db, { order_id: o.id, project_id: p.id, invoice_number: 'F-3', invoice_date: '2026-12-01' });
    expect(c.project_id).toBeNull();
    expect(() => setInvoiceProject(db, c.id, p.id)).toThrow(/Bestellung/);
  });

  it('wertet Stornorechnungen als Minderung', () => {
    const doc = sevdeskDocument('Invoice', { id: '9', invoiceType: 'SR', sumNet: '1000', sumGross: '1190' });
    expect(doc.sum_net).toBe(-1000);
  });

  it('holt Kundenbelege aus SevDesk, aktualisiert verknüpfte und markiert gelöschte', async () => {
    const c = customer('900');
    const p = createProject(db, { name: 'A', customer_contact_id: c });
    const q = createProject(db, { name: 'B', customer_contact_id: c });
    fake.salesOrders.push({ id: '10', contact: { id: '900' }, orderType: 'AB', orderNumber: 'AB-10', orderDate: '2026-11-20T00:00:00+01:00', status: '500', sumNet: '1000', sumGross: '1190' });
    fake.salesInvoices.push({ id: '11', contact: { id: '900' }, invoiceType: 'RE', invoiceNumber: 'RE-11', invoiceDate: '2026-11-25', status: '200', sumNet: '500', sumGross: '595' });
    fake.salesInvoices.push({ id: '12', contact: { id: '777' }, invoiceType: 'RE', invoiceNumber: 'fremd', status: '200', sumNet: '1', sumGross: '1' });

    let docs = await refreshProjectDocuments(db, new SevdeskConnector(client), p.id);
    expect(docs.map((d) => d.number)).toEqual(['RE-11', 'AB-10']);
    expect(docs[1].doc_date).toBe('2026-11-20');
    linkDocument(db, p.id, docs[0]);
    linkDocument(db, p.id, docs[1]);
    expect(() => linkDocument(db, q.id, docs[0])).toThrow(/Projekt P-/);
    expect((await refreshProjectDocuments(db, new SevdeskConnector(client), q.id))[0].otherProject).toBe(p.number);

    // Änderung in SevDesk wird übernommen, gelöschter Beleg zählt nicht mehr
    fake.salesInvoices[0].sumNet = '800';
    fake.salesOrders.length = 0;
    docs = await refreshProjectDocuments(db, new SevdeskConnector(client), p.id);
    expect(docs.every((d) => d.linked)).toBe(true);
    const f = getProject(db, p.id);
    expect(f.documents.find((d) => d.number === 'AB-10')?.deleted_in_sevdesk).toBe(1);
    expect(f.figures.revenueActual).toBe(800);
    expect(f.figures.revenuePlan).toBe(800);
  });

  it('braucht einen in SevDesk angelegten Kunden für Belege und sperrt Kundenwechsel mit Belegen', async () => {
    const p = createProject(db, { name: 'Ohne Kunde' });
    await expect(refreshProjectDocuments(db, new SevdeskConnector(client), p.id)).rejects.toThrow(/Kunden/);
    const local = createProject(db, { name: 'Lokal', customer_contact_id: customer(null) });
    await expect(refreshProjectDocuments(db, new SevdeskConnector(client), local.id)).rejects.toThrow(/noch nicht in SevDesk/);

    const r = createProject(db, { name: 'Mit Beleg', customer_contact_id: customer('901') });
    linkDocument(db, r.id, sevdeskDocument('Invoice', { id: '1', invoiceType: 'RE', status: '200', sumNet: 1, sumGross: 1 }));
    expect(() => updateProject(db, r.id, { name: 'Mit Beleg', customer_contact_id: customer('902') })).toThrow(/Kunde/);
    expect(updateProject(db, r.id, { name: 'Neuer Name', customer_contact_id: r.customer_contact_id }).name).toBe('Neuer Name');
  });
});
