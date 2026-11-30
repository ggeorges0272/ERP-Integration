import { describe, expect, it, beforeEach } from 'vitest';
import { openDatabase, DB, setSetting } from '../src/core/db';
import {
  createArticle,
  createSupplier,
  getArticle,
  getSupplier,
  listArticles,
  listContacts,
  listSuppliers,
} from '../src/core/masterdata';
import { createOrder, getInvoice, placeOrder, receiveGoods, recordSupplierInvoice } from '../src/core/purchasing';
import { outboxSummary, retryFailed } from '../src/core/outbox';
import { contactCategories, createContact, pullFromSevdesk, pushToSevdesk, resolveUnclearInvoice } from '../src/core/sync';
import { buildVoucherBody, SevdeskClient } from '../src/core/sevdesk/client';
import { FakeSevdesk } from './fakeSevdesk';

let db: DB;
let fake: FakeSevdesk;
let client: SevdeskClient;

beforeEach(() => {
  db = openDatabase(':memory:');
  fake = new FakeSevdesk();
  client = new SevdeskClient({ token: 'test-token', baseUrl: 'https://fake.local/api/v1', fetch: fake.fetch });
});

const later = () => new Date(Date.now() + 2 * 3600_000);

describe('Abgleich aus SevDesk (Pull)', () => {
  it('übernimmt Lieferanten und Artikel und aktualisiert sie später', async () => {
    fake.contacts.push({ id: '1', name: 'Lieferant A', customerNumber: 'K-1', category: { id: '2' } });
    fake.contacts.push({ id: '2', name: 'Kunde B', category: { id: '3' } });
    fake.addPart({ id: '50', name: 'Schraube', partNumber: 'S-1', stock: '100', pricePurchase: '0.10' });

    const r = await pullFromSevdesk(db, client);
    expect(r).toEqual({
      suppliers: { created: 1, updated: 0, removed: 0 },
      articles: { created: 1, updated: 0, removed: 0 },
      contacts: 2,
    });
    expect(listSuppliers(db)[0].customer_number).toBeNull(); // SevDesk-Kundennr. ≠ unsere Kundennr. beim Lieferanten
    expect(listSuppliers(db).map((s) => s.name)).toEqual(['Lieferant A']);
    expect(listArticles(db)[0]).toMatchObject({ sevdesk_id: '50', stock: 100, purchase_price: 0.1, sev_client_id: '42' });

    fake.parts[0].name = 'Schraube M4';
    const r2 = await pullFromSevdesk(db, client);
    expect(r2.articles).toEqual({ created: 0, updated: 1, removed: 0 });
    expect(listArticles(db)[0].name).toBe('Schraube M4');
  });

  it('lädt mehrere Seiten', async () => {
    for (let i = 0; i < 230; i++) fake.addPart({ id: String(i + 1), name: `Teil ${i}` });
    await pullFromSevdesk(db, client);
    expect(listArticles(db)).toHaveLength(230);
  });

  it('rechnet noch nicht übertragene Bewegungen auf den SevDesk-Bestand', async () => {
    fake.contacts.push({ id: '1', name: 'L', category: { id: '2' } });
    fake.addPart({ id: '50', name: 'Schraube', stock: '100' });
    await pullFromSevdesk(db, client);
    const s = listSuppliers(db)[0];
    const a = listArticles(db)[0];
    const o = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 20 }] });
    placeOrder(db, o.id);
    receiveGoods(db, { order_id: o.id, lines: [{ order_line_id: o.lines[0].id, quantity: 20 }] });
    fake.parts[0].stock = '95'; // in SevDesk wurden inzwischen 5 Stück verkauft
    await pullFromSevdesk(db, client);
    expect(getArticle(db, a.id).stock).toBe(115);
  });

  it('blendet in SevDesk gelöschte Lieferanten und Artikel aus und holt sie bei Wiederherstellung zurück', async () => {
    fake.contacts.push({ id: '1', name: 'Lieferant A', category: { id: '2' } });
    fake.addPart({ id: '50', name: 'Testschraube', stock: '0' });
    fake.addPart({ id: '51', name: 'Brett', stock: '0' });
    await pullFromSevdesk(db, client);
    const lokal = createArticle(db, { name: 'Noch nicht übertragen' });

    const geloescht = fake.parts.splice(0, 1);
    const kontakte = fake.contacts.splice(0, 1);
    const r = await pullFromSevdesk(db, client);
    expect(r.articles.removed).toBe(1);
    expect(r.suppliers.removed).toBe(1);
    const byName = (n: string) => listArticles(db).find((a) => a.name === n)!;
    expect(byName('Testschraube').deleted_in_sevdesk).toBe(1);
    expect(byName('Brett').deleted_in_sevdesk).toBe(0);
    expect(getArticle(db, lokal.id).deleted_in_sevdesk).toBe(0); // ohne SevDesk-ID nie als gelöscht markieren
    expect(listSuppliers(db)[0].deleted_in_sevdesk).toBe(1);

    expect((await pullFromSevdesk(db, client)).articles.removed).toBe(0); // nicht erneut zählen

    fake.parts.push(...geloescht);
    fake.contacts.push(...kontakte);
    await pullFromSevdesk(db, client);
    expect(byName('Testschraube').deleted_in_sevdesk).toBe(0);
    expect(listSuppliers(db)[0].deleted_in_sevdesk).toBe(0);
  });

  it('spiegelt alle Kontakte mit Kategorie und Ansprechpartnern', async () => {
    fake.contacts.push({ id: '1', name: 'Holz GmbH', category: { id: '2' } });
    fake.contacts.push({ id: '2', name: 'Kunde AG', customerNumber: '1001', category: { id: '3' } });
    fake.contacts.push({ id: '3', surename: 'Erika', familyname: 'Muster', category: { id: '3' }, parent: { id: '2' } });
    fake.contacts.push({ id: '4', name: 'Partner KG', category: { id: '4' } });
    fake.contacts.push({ id: '5', name: 'Vielleicht GmbH', category: { id: '28' } });
    fake.contacts.push({ id: '6', name: 'Eigene Kat', category: { id: '99' } });
    fake.categories.push({ id: '99', name: 'Behörde' });

    const r = await pullFromSevdesk(db, client);
    expect(r.contacts).toBe(6);
    expect(listSuppliers(db).map((s) => s.name)).toEqual(['Holz GmbH']);
    const byName = Object.fromEntries(listContacts(db).map((c) => [c.name, c]));
    expect(byName['Kunde AG']).toMatchObject({ category_name: 'Kunde', customer_number: '1001', is_person: 0 });
    expect(byName['Erika Muster']).toMatchObject({ category_name: 'Kunde', is_person: 1, parent_name: 'Kunde AG' });
    expect(byName['Partner KG'].category_name).toBe('Partner');
    expect(byName['Vielleicht GmbH'].category_name).toBe('Interessent');
    expect(byName['Eigene Kat'].category_name).toBe('Behörde');

    // Kategorie gewechselt und Kontakt gelöscht
    fake.contacts[1].category = { id: '4' };
    fake.contacts.splice(4, 1);
    fake.failCategories = true; // Kategorienamen nicht abrufbar: Abgleich läuft trotzdem
    await pullFromSevdesk(db, client);
    const names = listContacts(db).map((c) => c.name);
    expect(names).not.toContain('Vielleicht GmbH');
    expect(listContacts(db).find((c) => c.name === 'Kunde AG')!.category_name).toBe('Partner');
    expect(listContacts(db).find((c) => c.name === 'Eigene Kat')!.category_name).toBe('Kategorie 99');
  });

  it('liest Kategorienamen über mehrere Seiten', async () => {
    for (let i = 0; i < 150; i++) fake.categories.push({ id: String(1000 + i), name: `Eigene ${i}` });
    fake.contacts.push({ id: '1', name: 'Spät', category: { id: '1149' } });
    await pullFromSevdesk(db, client);
    expect(listContacts(db)[0].category_name).toBe('Eigene 149');
  });

  it('übernimmt Adresse, E-Mail, Telefon, Web und Steuernummern', async () => {
    fake.contacts.push({ id: '1', name: 'Holz GmbH', category: { id: '2' }, vatNumber: 'DE123456789', taxNumber: '12/345/67890' });
    fake.contacts.push({ id: '2', name: 'Kunde AG', category: { id: '3' } });
    fake.addresses.push({ id: '20', contact: { id: '1' }, street: 'Waldweg 1', zip: '12345', city: 'Berlin', country: { id: '1' } });
    fake.addresses.push({ id: '21', contact: { id: '1' }, street: 'Lager 9', zip: '99999', city: 'Hamburg', country: { id: '1' } });
    fake.addresses.push({ id: '22', contact: { id: '2' }, street: 'Ring 3', zip: '1010', city: 'Wien', country: { id: '2' } });
    fake.communicationWays.push(
      { id: '30', contact: { id: '1' }, type: 'EMAIL', value: 'info@holz.de', main: '0' },
      { id: '31', contact: { id: '1' }, type: 'EMAIL', value: 'bestellung@holz.de', main: '1' },
      { id: '32', contact: { id: '1' }, type: 'PHONE', value: '030 123', main: '0' },
      { id: '33', contact: { id: '1' }, type: 'WEB', value: 'holz.de', main: '0' },
      { id: '34', contact: { id: '2' }, type: 'MOBILE', value: '0170 1', main: '1' },
    );

    await pullFromSevdesk(db, client);
    const holz = listContacts(db).find((c) => c.name === 'Holz GmbH')!;
    expect(holz).toMatchObject({
      street: 'Waldweg 1', zip: '12345', city: 'Berlin', country: 'Deutschland', email: 'bestellung@holz.de',
      phone: '030 123', website: 'holz.de', vat_number: 'DE123456789', tax_number: '12/345/67890',
    });
    expect(listContacts(db).find((c) => c.name === 'Kunde AG')).toMatchObject({ city: 'Wien', country: 'Österreich', mobile: '0170 1' });
    expect(listSuppliers(db)[0]).toMatchObject({ street: 'Waldweg 1', zip: '12345', city: 'Berlin', country: 'Deutschland', email: 'bestellung@holz.de' });

    // Ländernamen nicht abrufbar: gespeichertes Land bleibt, Rest wird aktualisiert
    fake.failCountries = true;
    fake.addresses[0].street = 'Waldweg 2';
    await pullFromSevdesk(db, client);
    expect(listContacts(db).find((c) => c.name === 'Holz GmbH')).toMatchObject({ street: 'Waldweg 2', country: 'Deutschland' });
    expect(listSuppliers(db)[0]).toMatchObject({ street: 'Waldweg 2', country: 'Deutschland' });
    fake.failCountries = false;

    // Abruf der Details scheitert: gespeicherte Werte bleiben, Abgleich läuft weiter
    fake.failDetails = true;
    fake.contacts[0].name = 'Holz GmbH & Co. KG';
    await pullFromSevdesk(db, client);
    expect(listContacts(db).find((c) => c.name === 'Holz GmbH & Co. KG')!.email).toBe('bestellung@holz.de');
    expect(listSuppliers(db)[0].street).toBe('Waldweg 2');
  });

  it('markiert nichts als gelöscht, wenn der Abruf fehlschlägt', async () => {
    fake.addPart({ id: '50', name: 'Schraube' });
    await pullFromSevdesk(db, client);
    fake.failWith = 500;
    await expect(pullFromSevdesk(db, client)).rejects.toThrow();
    expect(listArticles(db)[0].deleted_in_sevdesk).toBe(0);
  });
});

describe('Übertragung nach SevDesk (Push)', () => {
  it('legt neue Lieferanten und Artikel an und überträgt Bestand als Delta', async () => {
    const s = createSupplier(db, { name: 'Neu GmbH' });
    const a = createArticle(db, { name: 'Neuteil', purchase_price: 3, tax_rate: 19 });
    const o = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 7 }] });
    placeOrder(db, o.id);
    receiveGoods(db, { order_id: o.id, lines: [{ order_line_id: o.lines[0].id, quantity: 7 }] });

    const r = await pushToSevdesk(db, client);
    expect(r).toEqual({ processed: 3, failed: 0, deferred: 0 });
    expect(getSupplier(db, s.id).sevdesk_id).toBeTruthy();
    const part = fake.parts.find((p) => p.id === getArticle(db, a.id).sevdesk_id);
    expect(part.stock).toBe('7');
    expect(part.partNumber).toBe(`ERP-${a.id}`);

    // Verkauf in SevDesk, dann weiterer Wareneingang → Delta statt Überschreiben
    part.stock = '2';
    const o2 = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 10 }] });
    placeOrder(db, o2.id);
    receiveGoods(db, { order_id: o2.id, lines: [{ order_line_id: o2.lines[0].id, quantity: 10 }] });
    await pushToSevdesk(db, client);
    expect(part.stock).toBe('12');
    expect(outboxSummary(db).pending).toBe(0);
    const unsynced = db.prepare('SELECT COUNT(*) c FROM stock_movements WHERE synced = 0').get() as { c: number };
    expect(unsynced.c).toBe(0);
  });

  it('überträgt Lieferantenrechnung als Ausgabebeleg', async () => {
    fake.contacts.push({ id: '1', name: 'L', category: { id: '2' } });
    fake.addPart({ id: '50', name: 'Schraube', stock: '0', taxRate: '19', pricePurchase: '2' });
    await pullFromSevdesk(db, client);
    setSetting(db, 'voucher_account_id', '5400');
    const s = listSuppliers(db)[0];
    const a = listArticles(db)[0];
    const o = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 50 }] });
    placeOrder(db, o.id);
    const inv = recordSupplierInvoice(db, { order_id: o.id, invoice_number: 'RE-77', invoice_date: '2026-11-20', due_date: '2026-12-04' });

    await pushToSevdesk(db, client);
    expect(getInvoice(db, inv.id)).toMatchObject({ status: 'transferred', sevdesk_voucher_id: expect.any(String) });
    const v = fake.vouchers[0];
    expect(v.voucher).toMatchObject({
      creditDebit: 'C',
      voucherType: 'VOU',
      status: 100,
      voucherDate: '20.11.2026',
      paymentDeadline: '04.12.2026',
      description: 'RE-77',
      supplier: { id: 1, objectName: 'Contact' },
      taxRule: { id: 9, objectName: 'TaxRule' },
    });
    expect(v.voucherPosSave).toEqual([
      expect.objectContaining({ taxRate: 19, net: true, sumNet: 100, accountDatev: { id: 5400, objectName: 'AccountDatev' } }),
    ]);
  });

  it('nutzt accountingType in Buchhaltung 1.0', () => {
    const body = buildVoucherBody({
      supplierName: 'L', invoiceNumber: 'R', invoiceDate: '2026-01-02', positions: [{ taxRate: 7, sumNet: 10 }],
      accountId: '12', bookkeepingVersion: '1.0',
    }) as any;
    expect(body.voucher.taxType).toBe('default');
    expect(body.voucherPosSave[0].accountingType).toEqual({ id: 12, objectName: 'AccountingType' });
  });

  it('nutzt Steuerregel 9, wenn das Feld in den Einstellungen leer gespeichert ist', async () => {
    fake.contacts.push({ id: '1', name: 'L', category: { id: '2' } });
    await pullFromSevdesk(db, client);
    setSetting(db, 'voucher_account_id', '5400');
    setSetting(db, 'voucher_tax_rule_id', '');
    recordSupplierInvoice(db, { supplier_id: listSuppliers(db)[0].id, invoice_number: 'R', invoice_date: '2026-11-01', positions: [{ taxRate: 19, net: 10 }] });
    await pushToSevdesk(db, client);
    expect(fake.vouchers[0].voucher.taxRule).toEqual({ id: 9, objectName: 'TaxRule' });
  });

  async function receivedArticle(qty: number, sevStock = '100') {
    fake.contacts.push({ id: '1', name: 'L', category: { id: '2' } });
    fake.addPart({ id: '50', name: 'Schraube', stock: sevStock });
    await pullFromSevdesk(db, client);
    const a = listArticles(db)[0];
    const o = createOrder(db, { supplier_id: listSuppliers(db)[0].id, lines: [{ article_id: a.id, quantity: qty }] });
    placeOrder(db, o.id);
    receiveGoods(db, { order_id: o.id, lines: [{ order_line_id: o.lines[0].id, quantity: qty }] });
    return fake.parts[0];
  }

  it('addiert ein Delta nicht doppelt, wenn die Antwort auf das Schreiben verloren geht', async () => {
    const part = await receivedArticle(10);
    fake.losePutResponse = true;
    const r1 = await pushToSevdesk(db, client);
    expect(r1.failed).toBe(1);
    expect(part.stock).toBe('110'); // geschrieben, aber App weiß es nicht
    const r2 = await pushToSevdesk(db, client, later());
    expect(r2.processed).toBe(1);
    expect(part.stock).toBe('110');
    expect(outboxSummary(db).pending).toBe(0);
  });

  it('erkennt Bestandsänderungen in SevDesk während der Übertragung und rechnet neu', async () => {
    const part = await receivedArticle(10);
    let gets = 0;
    fake.onGetPart = (p) => {
      if (++gets === 2) p.stock = String(Number(p.stock) - 5); // Verkauf zwischen Lesen und Schreiben
    };
    const r1 = await pushToSevdesk(db, client);
    expect(r1.failed).toBe(1);
    expect(part.stock).toBe('95');
    expect(outboxSummary(db).entries[0].last_error).toMatch(/zwischenzeitlich geändert/);
    fake.onGetPart = undefined;
    await pushToSevdesk(db, client, later());
    expect(part.stock).toBe('105');
  });

  async function unclearInvoice() {
    fake.contacts.push({ id: '1', name: 'L', category: { id: '2' } });
    await pullFromSevdesk(db, client);
    setSetting(db, 'voucher_account_id', '5400');
    const inv = recordSupplierInvoice(db, { supplier_id: listSuppliers(db)[0].id, invoice_number: 'R-9', invoice_date: '2026-11-01', positions: [{ taxRate: 19, net: 10 }] });
    fake.loseVoucherResponse = true;
    await pushToSevdesk(db, client);
    return inv;
  }

  it('sendet einen Beleg nach verlorener Antwort nicht automatisch erneut', async () => {
    const inv = await unclearInvoice();
    expect(fake.vouchers).toHaveLength(1);
    expect(getInvoice(db, inv.id).status).toBe('unclear');
    retryFailed(db);
    await pushToSevdesk(db, client, later());
    expect(fake.vouchers).toHaveLength(1); // kein Duplikat
    expect(getInvoice(db, inv.id).status).toBe('unclear');
  });

  it('klärt unklare Belege: vorhanden → übertragen', async () => {
    const inv = await unclearInvoice();
    resolveUnclearInvoice(db, inv.id, true);
    expect(getInvoice(db, inv.id).status).toBe('transferred');
    expect(outboxSummary(db).entries).toHaveLength(0);
  });

  it('klärt unklare Belege: fehlt → erneut senden', async () => {
    const inv = await unclearInvoice();
    fake.vouchers.length = 0; // in SevDesk doch nicht vorhanden
    resolveUnclearInvoice(db, inv.id, false);
    await pushToSevdesk(db, client);
    expect(fake.vouchers).toHaveLength(1);
    expect(getInvoice(db, inv.id).status).toBe('transferred');
  });

  it('wiederholt Belege normal, wenn SevDesk eindeutig ablehnt', async () => {
    fake.contacts.push({ id: '1', name: 'L', category: { id: '2' } });
    await pullFromSevdesk(db, client);
    setSetting(db, 'voucher_account_id', '5400');
    const inv = recordSupplierInvoice(db, { supplier_id: listSuppliers(db)[0].id, invoice_number: 'R-1', invoice_date: '2026-11-01', positions: [{ taxRate: 19, net: 10 }] });
    fake.failWith = 429;
    await pushToSevdesk(db, client);
    expect(getInvoice(db, inv.id).status).toBe('pending');
    fake.failWith = undefined;
    await pushToSevdesk(db, client, later());
    expect(getInvoice(db, inv.id).status).toBe('transferred');
  });

  it('wiederholt bei Abbruch beim Lesen der Antwort statt endgültig zu scheitern', async () => {
    const part = await receivedArticle(10);
    fake.breakBodyOnce.add('/Part/50');
    const r = await pushToSevdesk(db, client);
    expect(r.failed).toBe(1);
    expect(outboxSummary(db).entries[0].status).toBe('pending');
    await pushToSevdesk(db, client, later());
    expect(part.stock).toBe('110');
  });

  it('Fehler bei der Versionsabfrage machen einen Beleg nicht „unklar“', async () => {
    fake.contacts.push({ id: '1', name: 'L', category: { id: '2' } });
    await pullFromSevdesk(db, client);
    setSetting(db, 'voucher_account_id', '5400');
    const inv = recordSupplierInvoice(db, { supplier_id: listSuppliers(db)[0].id, invoice_number: 'V-1', invoice_date: '2026-11-01', positions: [{ taxRate: 19, net: 10 }] });
    fake.breakBodyOnce.add('/Tools/bookkeepingSystemVersion');
    await pushToSevdesk(db, client);
    expect(getInvoice(db, inv.id).status).toBe('pending');
    await pushToSevdesk(db, client, later());
    expect(getInvoice(db, inv.id).status).toBe('transferred');
    expect(fake.vouchers).toHaveLength(1);
  });

  it('legt Lieferanten und Artikel nach verlorener Antwort nicht doppelt an', async () => {
    const sup = createSupplier(db, { name: 'Neu GmbH' });
    const art = createArticle(db, { name: 'Neuteil', part_number: 'NT-1' });
    fake.loseCreateResponse.add('/Contact');
    fake.loseCreateResponse.add('/Part');
    await pushToSevdesk(db, client);
    expect(fake.contacts).toHaveLength(1);
    expect(fake.parts).toHaveLength(1);
    await pushToSevdesk(db, client, later());
    expect(fake.contacts).toHaveLength(1);
    expect(fake.parts).toHaveLength(1);
    expect(getSupplier(db, sup.id).sevdesk_id).toBe(fake.contacts[0].id);
    expect(getArticle(db, art.id).sevdesk_id).toBe(fake.parts[0].id);
  });

  it('ordnet beim Pull unbestätigte Anlagen zu statt lokale Duplikate zu erzeugen', async () => {
    const sup = createSupplier(db, { name: 'Neu GmbH' });
    const art = createArticle(db, { name: 'Neuteil' });
    fake.loseCreateResponse.add('/Contact');
    fake.loseCreateResponse.add('/Part');
    await pushToSevdesk(db, client);
    await pullFromSevdesk(db, client);
    expect(listSuppliers(db)).toHaveLength(1);
    expect(listArticles(db)).toHaveLength(1);
    expect(getSupplier(db, sup.id).sevdesk_id).toBe(fake.contacts[0].id);
    expect(getArticle(db, art.id).sevdesk_id).toBe(fake.parts[0].id);
    expect(outboxSummary(db).entries).toHaveLength(0);
  });

  it('verknüpft unbestätigte Anlagen nicht mit gleichnamigen fremden Kontakten', async () => {
    const sup = createSupplier(db, { name: 'Müller GmbH' });
    fake.loseCreateResponse.add('/Contact');
    await pushToSevdesk(db, client); // unser Kontakt entsteht, Antwort geht verloren
    const ours = fake.contacts[0];
    // Jemand legt in SevDesk einen gleichnamigen Lieferanten an – er steht in der Liste vorne.
    fake.contacts.unshift({ id: '777', name: 'Müller GmbH', category: { id: '2' } });
    await pullFromSevdesk(db, client);
    expect(getSupplier(db, sup.id).sevdesk_id).toBe(ours.id);
    expect(listSuppliers(db).map((s) => s.sevdesk_id).sort()).toEqual([ours.id, '777'].sort());
    expect(fake.contacts).toHaveLength(2);
  });

  it('wartet bei Serverfehlern und versucht es später erneut', async () => {
    createSupplier(db, { name: 'X' });
    fake.failWith = 503;
    const r = await pushToSevdesk(db, client);
    expect(r.failed).toBe(1);
    const e = outboxSummary(db).entries[0];
    expect(e).toMatchObject({ status: 'pending', attempts: 1 });
    expect((await pushToSevdesk(db, client)).processed).toBe(0); // noch nicht fällig
    fake.failWith = undefined;
    expect((await pushToSevdesk(db, client, later())).processed).toBe(1);
  });

  it('markiert dauerhafte Fehler und erlaubt erneuten Versuch', async () => {
    fake.contacts.push({ id: '1', name: 'L', category: { id: '2' } });
    await pullFromSevdesk(db, client);
    const inv = recordSupplierInvoice(db, {
      supplier_id: listSuppliers(db)[0].id, invoice_number: 'R', invoice_date: '2026-11-01', positions: [{ taxRate: 19, net: 10 }],
    });
    await pushToSevdesk(db, client); // kein Buchungskonto hinterlegt
    expect(getInvoice(db, inv.id).status).toBe('failed');
    expect(outboxSummary(db).failed).toBe(1);
    setSetting(db, 'voucher_account_id', '1');
    expect(retryFailed(db)).toBe(1);
    await pushToSevdesk(db, client);
    expect(getInvoice(db, inv.id).status).toBe('transferred');
  });

  it('meldet falschen Token verständlich', async () => {
    const bad = new SevdeskClient({ token: 'falsch', baseUrl: 'https://fake.local/api/v1', fetch: fake.fetch });
    await expect(bad.getBookkeepingVersion()).rejects.toThrow(/401.*Authentication required/);
  });
});

describe('Kontakte anlegen', () => {
  it('legt Organisation lokal an und überträgt sie samt Adresse und Kommunikationswegen', async () => {
    await pullFromSevdesk(db, client); // lädt Kategorien und Länder
    expect(contactCategories(db).map((c) => c.name)).toEqual(['Lieferant', 'Kunde', 'Partner', 'Interessent']);
    createContact(db, {
      name: ' Neu Partner GmbH ', categoryId: '4', street: 'Weg 1', zip: '1010', city: 'Wien', countryId: '2',
      email: 'a@b.at', phone: '01 234', website: 'b.at', vatNumber: 'ATU123',
    });
    // sofort lokal sichtbar, noch ohne SevDesk-ID
    expect(listContacts(db)[0]).toMatchObject({ name: 'Neu Partner GmbH', sevdesk_id: null, category_name: 'Partner', country: 'Österreich' });

    expect(await pushToSevdesk(db, client)).toMatchObject({ processed: 1, failed: 0 });
    expect(fake.contacts[0]).toMatchObject({ name: 'Neu Partner GmbH', category: { id: '4' }, vatNumber: 'ATU123' });
    expect(fake.contacts[0].description).toMatch(/^ERP-REF-/);
    expect(fake.addresses[0]).toMatchObject({ contact: { id: fake.contacts[0].id }, street: 'Weg 1', country: { id: '2' }, category: { id: 47 } });
    expect(fake.communicationWays.map((w) => [w.type, w.value])).toEqual([['EMAIL', 'a@b.at'], ['PHONE', '01 234'], ['WEB', 'b.at']]);
    expect(listContacts(db)[0].sevdesk_id).toBe(fake.contacts[0].id);
    expect(listSuppliers(db)).toEqual([]);

    await pullFromSevdesk(db, client);
    expect(listContacts(db)).toHaveLength(1);
    expect(listContacts(db)[0]).toMatchObject({ city: 'Wien', email: 'a@b.at', deleted_in_sevdesk: 0 });
  });

  it('erzeugt nach verlorener Antwort kein Duplikat (Wiederholung oder Abgleich)', async () => {
    createContact(db, { surename: 'Erika', familyname: 'Muster', categoryId: '2', email: 'e@m.de' });
    fake.loseCreateResponse.add('/Contact');
    expect((await pushToSevdesk(db, client)).failed).toBe(1);
    expect(fake.contacts).toHaveLength(1);
    expect(listContacts(db)[0].sevdesk_id).toBeNull();

    // Abgleich vor dem Wiederholungsversuch ordnet über die Referenz zu
    await pullFromSevdesk(db, client);
    expect(listContacts(db)).toHaveLength(1);
    expect(listContacts(db)[0]).toMatchObject({ name: 'Erika Muster', sevdesk_id: fake.contacts[0].id, is_person: 1 });
    expect(listSuppliers(db)).toHaveLength(1);
    expect(listSuppliers(db)[0].sevdesk_id).toBe(fake.contacts[0].id);

    await pushToSevdesk(db, client, later());
    expect(fake.contacts).toHaveLength(1);
    expect(fake.communicationWays.map((w) => w.value)).toEqual(['e@m.de']);
    expect(outboxSummary(db)).toMatchObject({ pending: 0, failed: 0 });
  });

  it('erkennt die Anlage beim Wiederholungsversuch auch ohne Abgleich', async () => {
    createContact(db, { name: 'Kunde X', categoryId: '3' });
    fake.loseCreateResponse.add('/Contact');
    await pushToSevdesk(db, client);
    await pushToSevdesk(db, client, later());
    expect(fake.contacts).toHaveLength(1);
    expect(listContacts(db)[0].sevdesk_id).toBe(fake.contacts[0].id);
  });

  it('legt Adresse und E-Mail nach verlorener Antwort nicht doppelt an', async () => {
    createContact(db, { name: 'Z GmbH', categoryId: '3', street: 'Weg 2', city: 'Köln', email: 'z@z.de', phone: '0221' });
    fake.loseCreateResponse.add('/ContactAddress');
    expect((await pushToSevdesk(db, client)).failed).toBe(1);
    await pushToSevdesk(db, client, later());
    fake.loseCreateResponse.add('/CommunicationWay');
    await pushToSevdesk(db, client, new Date(Date.now() + 4 * 3600_000));
    await pushToSevdesk(db, client, new Date(Date.now() + 8 * 3600_000));
    expect(fake.addresses).toHaveLength(1);
    expect(fake.communicationWays.map((w) => w.value).sort()).toEqual(['0221', 'z@z.de']);
    expect(outboxSummary(db)).toMatchObject({ pending: 0, failed: 0 });
  });

  it('übernimmt den Kontakt, auch wenn SevDesk Adresse oder E-Mail ablehnt', async () => {
    fake.failDetails = true;
    createContact(db, { name: 'Y GmbH', categoryId: '3', city: 'Berlin', email: 'y@y.de' });
    expect((await pushToSevdesk(db, client)).failed).toBe(0);
    expect(listContacts(db)[0].sevdesk_id).toBe(fake.contacts[0].id);
  });

  it('prüft Pflichtangaben', () => {
    expect(() => createContact(db, { name: ' ', categoryId: '3' })).toThrow(/Firmennamen/);
    expect(() => createContact(db, { name: 'X', categoryId: '' })).toThrow(/Kategorie/);
    expect(listContacts(db)).toEqual([]);
  });
});

describe('Firmendaten aus SevDesk', () => {
  it('übernimmt Firmendaten in die Einstellungen und speichert alle Felder', async () => {
    const { getSetting } = await import('../src/core/db');
    fake.sevClient = {
      id: '42', objectName: 'SevClient', name: 'RoboTeGG', ceoName: 'Georg Georges', formOfCompany: 'Einzelunternehmer',
      addressStreet: 'Dr.-Paul-Müller-Straße 70', addressZip: '57368', addressCity: 'Lennestadt',
      addressCountry: { id: '1', objectName: 'StaticCountry' }, contactPhone: '+49 151', contactEmail: 'g@x.de',
      contactWebsite: 'https://robo-tegg.de/', bankIban: 'DE00 1234', vatNumber: 'DE999', taxNumber: '1/2/3',
      templateMainColor: '#fff', smallSettlement: 0,
    };
    await pullFromSevdesk(db, client);
    expect(getSetting(db, 'company_name')).toBe('RoboTeGG');
    expect(getSetting(db, 'company_owner')).toBe('Georg Georges');
    expect(getSetting(db, 'company_zip_city')).toBe('57368 Lennestadt');
    expect(getSetting(db, 'company_country')).toBe('Deutschland');
    expect(getSetting(db, 'company_website')).toBe('https://robo-tegg.de/');
    expect(getSetting(db, 'company_iban')).toBe('DE00 1234');
    const raw = JSON.parse(getSetting(db, 'sevclient_fields')!);
    expect(raw).toMatchObject({ name: 'RoboTeGG', addressCountry: '1', smallSettlement: '0' });
    expect(raw.templateMainColor).toBeUndefined();

    // In SevDesk geleerte Felder werden auch lokal geleert; fehlende Felder bleiben
    fake.sevClient = { ...fake.sevClient, bankIban: null, vatNumber: '' };
    delete fake.sevClient.taxNumber;
    await pullFromSevdesk(db, client);
    expect(getSetting(db, 'company_iban')).toBe('');
    expect(getSetting(db, 'company_vat_id')).toBe('');
    expect(getSetting(db, 'company_tax_number')).toBe('1/2/3');

    // Abruf scheitert: gespeicherte Werte bleiben
    fake.sevClient = null;
    await pullFromSevdesk(db, client);
    expect(getSetting(db, 'company_name')).toBe('RoboTeGG');
  });
});

describe('Einstellungen', () => {
  it('überschreibt aus SevDesk übernommene Firmendaten nicht von der Einstellungsseite', async () => {
    const { ErpService } = await import('../src/core/service');
    const { getSetting } = await import('../src/core/db');
    const service = new ErpService(db, { get: () => undefined, set: () => {} });
    service.saveSettings({ company_name: 'Lokal', order_prefix: 'X' });
    expect(getSetting(db, 'company_name')).toBe('Lokal');

    fake.sevClient = { name: 'RoboTeGG' };
    await pullFromSevdesk(db, client);
    service.saveSettings({ company_name: 'Alt', order_prefix: 'B' });
    expect(getSetting(db, 'company_name')).toBe('RoboTeGG');
    expect(getSetting(db, 'order_prefix')).toBe('B');
  });

  it('leitet die Herkunft bei älteren Installationen aus dem letzten Abzug ab', async () => {
    const { getSetting, setSetting } = await import('../src/core/db');
    fake.sevClient = { name: 'RoboTeGG', bankIban: 'DE00 1234' };
    await pullFromSevdesk(db, client);
    // Zustand wie vor diesem Update: Herkunftsliste fehlt
    db.prepare("DELETE FROM settings WHERE key = 'company_sevdesk_keys'").run();
    setSetting(db, 'company_tax_office', 'Olpe');
    fake.sevClient = { name: 'RoboTeGG', bankIban: '', taxOffice: '' };
    await pullFromSevdesk(db, client);
    expect(getSetting(db, 'company_iban')).toBe('');
    expect(getSetting(db, 'company_tax_office')).toBe('Olpe');
  });

  it('lässt Felder änderbar, die SevDesk leer liefert, und übersetzt die Rechtsform', async () => {
    const { ErpService } = await import('../src/core/service');
    const { getSetting } = await import('../src/core/db');
    const service = new ErpService(db, { get: () => undefined, set: () => {} });
    fake.sevClient = { name: 'RoboTeGG', formOfCompany: 'EU', contactFax: '', taxOffice: null };
    await pullFromSevdesk(db, client);
    expect(getSetting(db, 'company_legal_form')).toBe('Einzelunternehmen');
    expect(service.getSettings().companyLockedKeys).toEqual(['company_legal_form', 'company_name']);

    service.saveSettings({ company_fax: '02721 123', company_tax_office: 'Olpe', company_legal_form: 'GmbH' });
    await pullFromSevdesk(db, client);
    expect(getSetting(db, 'company_fax')).toBe('02721 123');
    expect(getSetting(db, 'company_tax_office')).toBe('Olpe');
    expect(getSetting(db, 'company_legal_form')).toBe('Einzelunternehmen');

    // Trägt Georg das Fax später in SevDesk ein, gilt SevDesk und das Feld wird gesperrt
    fake.sevClient = { ...fake.sevClient, contactFax: '02721 999' };
    await pullFromSevdesk(db, client);
    expect(getSetting(db, 'company_fax')).toBe('02721 999');
    expect(service.getSettings().companyLockedKeys).toContain('company_fax');
  });
});
