import { describe, expect, it, beforeEach } from 'vitest';
import { openDatabase, DB } from '../src/core/db';
import { articlesBelowMinStock, createArticle, createSupplier, getArticle, updateArticleLocal } from '../src/core/masterdata';
import {
  adjustStock,
  cancelOrder,
  computeTotals,
  createOrder,
  attachQuote,
  getOrder,
  orderDefaults,
  placeOrder,
  receiveGoods,
  recordSupplierInvoice,
  updateOrder,
} from '../src/core/purchasing';
import { dueEntries } from '../src/core/outbox';
import { renderOrderPdf } from '../src/core/pdf';

let db: DB;
beforeEach(() => {
  db = openDatabase(':memory:');
});

function setup() {
  const s = createSupplier(db, { name: 'Holz Müller GmbH', street: 'Weg 1', zip: '12345', city: 'Berlin' });
  const a = createArticle(db, { name: 'Brett Eiche', part_number: 'BR-1', purchase_price: 12.5, tax_rate: 19 });
  const b = createArticle(db, { name: 'Fachbuch', purchase_price: 40, tax_rate: 7 });
  return { s, a, b };
}

describe('Bestellungen', () => {
  it('legt eine Bestellung mit fortlaufender Nummer und Summen an', () => {
    const { s, a, b } = setup();
    const o1 = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 10 }, { article_id: b.id, quantity: 1 }] });
    const o2 = createOrder(db, { supplier_id: s.id, lines: [{ description: 'Frei', quantity: 1, unit_price_net: 5 }] });
    const year = new Date().getFullYear();
    expect(o1.number).toBe(`Entwurf-${o1.id}`);
    expect(placeOrder(db, o2.id).number).toBe(`B-${year}-0001`);
    expect(placeOrder(db, o1.id).number).toBe(`B-${year}-0002`);
    expect(o1.lines[0]).toMatchObject({ description: 'Brett Eiche', unit_price_net: 12.5, tax_rate: 19 });
    expect(o1.totals).toEqual({
      net: 165,
      tax: 26.55,
      gross: 191.55,
      byTaxRate: [
        { taxRate: 19, net: 125, tax: 23.75 },
        { taxRate: 7, net: 40, tax: 2.8 },
      ],
    });
  });

  it('prüft Eingaben', () => {
    const { s } = setup();
    expect(() => createOrder(db, { supplier_id: s.id, lines: [] })).toThrow(/mindestens eine Position/);
    expect(() => createOrder(db, { supplier_id: s.id, lines: [{ description: 'x', quantity: 0 }] })).toThrow(/Menge/);
    expect(() => createOrder(db, { supplier_id: 999, lines: [{ description: 'x', quantity: 1 }] })).toThrow(/Lieferant/);
  });

  it('erlaubt Bearbeiten nur im Entwurf', () => {
    const { s, a } = setup();
    const o = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 1 }] });
    updateOrder(db, o.id, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 3 }] });
    expect(getOrder(db, o.id).lines[0].quantity).toBe(3);
    placeOrder(db, o.id, '2026-11-29');
    expect(getOrder(db, o.id)).toMatchObject({ status: 'ordered', order_date: '2026-11-29' });
    expect(() => updateOrder(db, o.id, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 1 }] })).toThrow();
  });
});

describe('Wareneingang', () => {
  it('bucht Teil- und Restlieferung, erhöht Bestand und plant Sync ein', () => {
    const { s, a, b } = setup();
    const o = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 10 }, { article_id: b.id, quantity: 2 }] });
    expect(() => receiveGoods(db, { order_id: o.id, lines: [{ order_line_id: o.lines[0].id, quantity: 1 }] })).toThrow(
      /ausgelöste/,
    );
    placeOrder(db, o.id);

    let r = receiveGoods(db, { order_id: o.id, lines: [{ order_line_id: o.lines[0].id, quantity: 4 }] });
    expect(r.status).toBe('partially_received');
    expect(getArticle(db, a.id).stock).toBe(4);

    r = receiveGoods(db, {
      order_id: o.id,
      lines: [
        { order_line_id: o.lines[0].id, quantity: 6 },
        { order_line_id: o.lines[1].id, quantity: 2 },
      ],
    });
    expect(r.status).toBe('received');
    expect(getArticle(db, a.id).stock).toBe(10);
    expect(getArticle(db, b.id).stock).toBe(2);
    expect(r.receipts).toHaveLength(2);

    const deltas = dueEntries(db).filter((e) => e.type === 'stock_delta').map((e) => JSON.parse(e.payload));
    expect(deltas.map((d) => [d.articleId, d.delta])).toEqual([
      [a.id, 4],
      [a.id, 6],
      [b.id, 2],
    ]);
    expect(() => receiveGoods(db, { order_id: o.id, lines: [{ order_line_id: o.lines[0].id, quantity: 1 }] })).toThrow();
  });

  it('lehnt fremde Positionen und Stornierung nach Wareneingang ab', () => {
    const { s, a } = setup();
    const o = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 2 }] });
    placeOrder(db, o.id);
    expect(() => receiveGoods(db, { order_id: o.id, lines: [{ order_line_id: 9999, quantity: 1 }] })).toThrow(/gehört nicht/);
    receiveGoods(db, { order_id: o.id, lines: [{ order_line_id: o.lines[0].id, quantity: 1 }] });
    expect(() => cancelOrder(db, o.id)).toThrow(/ohne Wareneingang/);
  });

  it('korrigiert Bestand manuell', () => {
    const { a } = setup();
    adjustStock(db, a.id, -2, 'Bruch');
    expect(getArticle(db, a.id).stock).toBe(-2);
    expect(() => adjustStock(db, a.id, 0, 'x')).toThrow();
  });

  it('führt keinen Bestand für Artikel, die kein Lagerartikel sind', () => {
    const { s, a } = setup();
    expect(getArticle(db, a.id).is_stock_item).toBe(1);
    updateArticleLocal(db, a.id, { min_stock: 5 });
    expect(articlesBelowMinStock(db).map((x) => x.id)).toEqual([a.id]);

    updateArticleLocal(db, a.id, { is_stock_item: false });
    expect(getArticle(db, a.id)).toMatchObject({ is_stock_item: 0, min_stock: 5 });
    expect(articlesBelowMinStock(db)).toEqual([]);
    expect(() => adjustStock(db, a.id, 1, 'x')).toThrow(/kein Lagerartikel/);

    const o = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 3 }] });
    placeOrder(db, o.id);
    const r = receiveGoods(db, { order_id: o.id, lines: [{ order_line_id: o.lines[0].id, quantity: 3 }] });
    expect(r.status).toBe('received');
    expect(getArticle(db, a.id).stock).toBe(0);
    expect(dueEntries(db).filter((e) => e.type === 'stock_delta')).toEqual([]);

    updateArticleLocal(db, a.id, { is_stock_item: true });
    expect(getArticle(db, a.id).is_stock_item).toBe(1);
  });
});

describe('Lieferantenrechnung', () => {
  it('übernimmt Beträge aus der Bestellung und verhindert Doppelerfassung', () => {
    const { s, a, b } = setup();
    const o = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 10 }, { article_id: b.id, quantity: 1 }] });
    expect(() => recordSupplierInvoice(db, { order_id: o.id, invoice_number: 'R1', invoice_date: '2026-11-29' })).toThrow(
      /Entwürfen/,
    );
    placeOrder(db, o.id);
    const inv = recordSupplierInvoice(db, { order_id: o.id, invoice_number: 'R1', invoice_date: '2026-11-29' });
    expect(inv).toMatchObject({ supplier_id: s.id, sum_net: 165, sum_tax: 26.55, sum_gross: 191.55, status: 'pending' });
    expect(dueEntries(db).some((e) => e.type === 'supplier_invoice')).toBe(true);
    expect(() => recordSupplierInvoice(db, { order_id: o.id, invoice_number: 'R1', invoice_date: '2026-11-29' })).toThrow(
      /bereits erfasst/,
    );
  });

  it('erfasst Rechnung ohne Bestellung mit eigenen Beträgen', () => {
    const { s } = setup();
    const inv = recordSupplierInvoice(db, {
      supplier_id: s.id,
      invoice_number: 'X-7',
      invoice_date: '2026-11-01',
      positions: [{ taxRate: 19, net: 100 }],
    });
    expect(inv.sum_gross).toBe(119);
    expect(() =>
      recordSupplierInvoice(db, { supplier_id: s.id, invoice_number: 'X-8', invoice_date: '01.11.2026', positions: [] }),
    ).toThrow(/datum/);
  });
});

describe('Summen', () => {
  it('rundet kaufmännisch', () => {
    expect(computeTotals([{ quantity: 3, unit_price_net: 0.335, tax_rate: 19 }]).net).toBe(1.01);
  });

  it('Bestellung und daraus übernommene Rechnung haben dieselbe Steuer', () => {
    const { s } = setup();
    const o = createOrder(db, { supplier_id: s.id, lines: [{ description: 'Kleinteil', quantity: 0.5, unit_price_net: 0.05, tax_rate: 19 }] });
    placeOrder(db, o.id);
    const inv = recordSupplierInvoice(db, { order_id: o.id, invoice_number: 'K1', invoice_date: '2026-11-29' });
    expect(getOrder(db, o.id).totals).toMatchObject({ net: 0.03, tax: 0.01, gross: 0.04 });
    expect(inv).toMatchObject({ sum_net: 0.03, sum_tax: 0.01, sum_gross: 0.04 });
  });
});

describe('Bestellnummern', () => {
  it('vergibt lückenlos erst beim Bestellen, auch wenn Entwürfe gelöscht werden', async () => {
    const { deleteDraft } = await import('../src/core/purchasing');
    const { s } = setup();
    const l = [{ description: 'x', quantity: 1 }];
    const a = createOrder(db, { supplier_id: s.id, lines: l });
    const b = createOrder(db, { supplier_id: s.id, lines: l });
    deleteDraft(db, a.id);
    const c = createOrder(db, { supplier_id: s.id, lines: l });
    expect(placeOrder(db, b.id, '2026-11-30').number).toBe('B-2026-0001');
    expect(placeOrder(db, c.id, '2026-11-30').number).toBe('B-2026-0002');
  });

  it('zählt ab einem gewählten Startwert weiter und erlaubt kein Zurückdrehen', async () => {
    const { setNextOrderNumber, peekNextOrderNumber } = await import('../src/core/purchasing');
    const { s } = setup();
    const now = new Date('2026-11-30T12:00:00');
    expect(setNextOrderNumber(db, 2086, now)).toEqual({ year: 2026, next: 2086, number: 'B-2026-2086' });
    const o = createOrder(db, { supplier_id: s.id, lines: [{ description: 'x', quantity: 1 }] });
    expect(placeOrder(db, o.id, '2026-11-30').number).toBe('B-2026-2086');
    expect(peekNextOrderNumber(db, now).number).toBe('B-2026-2087');
    expect(() => setNextOrderNumber(db, 2000, now)).toThrow(/schon vergeben/);
    expect(() => setNextOrderNumber(db, 1.5, now)).toThrow(/ganze Zahl/);
  });
});

describe('Bestellung nach Vorlage', () => {
  it('speichert Angebotsbezug, Konditionen und Positionsdetails', () => {
    const { s } = setup();
    const o = createOrder(db, {
      supplier_id: s.id,
      quote_number: '2026-30192',
      quote_date: '2026-11-26',
      quote_file: '/daten/angebote/1_angebot.pdf',
      contact_person: 'Herr Martin Wermeier',
      our_customer_number: '11504',
      delivery_time: 'KW 04 2027',
      delivery_address: 'Eisenwerk Bassum GmbH, Hinterm Bahnhof 3, 27211 Bassum',
      shipping_method: 'Spedition',
      delivery_terms: 'DAP - Incoterms 2020, inkl. Verpackung',
      payment_terms: '  ',
      lines: [{ description: 'Schweißvorrichtungen', long_text: '• Konstruktion\n• Fertigung\n', unit: 'Stk.', part_number: 'V-1', quantity: 2, unit_price_net: 17500 }],
    });
    expect(o).toMatchObject({ quote_number: '2026-30192', delivery_time: 'KW 04 2027', payment_terms: null });
    expect(o.lines[0]).toMatchObject({ unit: 'Stk.', part_number: 'V-1', long_text: '• Konstruktion\n• Fertigung' });
    expect(o.totals.gross).toBe(41650);

    // Die nächste Bestellung beim selben Lieferanten übernimmt Kundennummer, Ansprechpartner und Konditionen
    expect(orderDefaults(db, s.id)).toEqual({
      contact_person: 'Herr Martin Wermeier',
      our_customer_number: '11504',
      delivery_address: 'Eisenwerk Bassum GmbH, Hinterm Bahnhof 3, 27211 Bassum',
      shipping_method: 'Spedition',
      delivery_terms: 'DAP - Incoterms 2020, inkl. Verpackung',
    });
  });

  it('trennt Lieferanten-Nr. (SevDesk) und unsere Kundennummer (am Lieferanten)', () => {
    const s = createSupplier(db, { name: 'Vinyas', customer_number: '11504' });
    db.prepare("UPDATE suppliers SET sevdesk_id = '77' WHERE id = ?").run(s.id);
    db.prepare("INSERT INTO contacts (sevdesk_id, name, customer_number) VALUES ('77', 'Vinyas', 'L-1123')").run();
    expect(orderDefaults(db, s.id)).toEqual({ our_customer_number: '11504' });
    const o = createOrder(db, { supplier_id: s.id, lines: [{ description: 'x', quantity: 1 }] });
    expect(o).toMatchObject({ supplier_number: 'L-1123', our_customer_number: '11504' });
  });

  it('nimmt Standardwerte, wenn es noch keine Bestellung beim Lieferanten gibt', async () => {
    const { setSetting } = await import('../src/core/db');
    const { s } = setup();
    setSetting(db, 'order_default_payment_terms', '30 Tage netto');
    expect(orderDefaults(db, s.id)).toEqual({ payment_terms: '30 Tage netto' });
  });

  it('hängt ein Angebot auch nach dem Bestellen an, aber nicht nach Storno', () => {
    const { s, a } = setup();
    const o = createOrder(db, { supplier_id: s.id, lines: [{ article_id: a.id, quantity: 1 }] });
    placeOrder(db, o.id);
    expect(attachQuote(db, o.id, '/x/angebot.pdf', 'A-7').quote_number).toBe('A-7');
    expect(attachQuote(db, o.id, '/x/angebot2.pdf').quote_number).toBe('A-7');
    cancelOrder(db, o.id);
    expect(() => attachQuote(db, o.id, '/x/a.pdf')).toThrow(/Storniert/i);
  });
});

describe('PDF', () => {
  it('zeigt die Webseite wie auf dem Briefpapier', async () => {
    const { displayWebsite } = await import('../src/core/pdf');
    expect(displayWebsite('https://robo-tegg.de/')).toBe('www.robo-tegg.de');
    expect(displayWebsite('http://www.robo-tegg.de')).toBe('www.robo-tegg.de');
    expect(displayWebsite('https://shop.robo-tegg.de/')).toBe('shop.robo-tegg.de');
  });

  it('erzeugt eine Vorschau der Vorlage auch ohne Bestellung, mit Logo', async () => {
    const { ErpService } = await import('../src/core/service');
    const { writeFileSync, mkdtempSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const svc = new ErpService(db, { get: () => undefined, set: () => {} });
    expect(svc.orderLogoPreview()).toBe('');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const file = join(mkdtempSync(join(tmpdir(), 'erp-')), 'logo.png');
    writeFileSync(file, png);
    svc.setOrderLogo(file);
    expect(svc.orderLogoPreview()).toMatch(/^data:image\/png;base64,/);
    const pdf = await svc.templatePreviewPdf();
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    expect(pdf.toString('latin1')).toMatch(/\/Subtype \/Image/);
  });

  it('erzeugt ein gültiges PDF', async () => {
    const { s, a } = setup();
    const o = createOrder(db, { supplier_id: s.id, notes: 'Bitte anliefern an Tor 2', lines: [{ article_id: a.id, quantity: 5 }] });
    const pdf = await renderOrderPdf(getOrder(db, o.id), { name: 'Musterfirma GmbH', street: 'Str. 1', zipCity: '10115 Berlin' });
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    expect(pdf.length).toBeGreaterThan(1000);
  });

  it('bricht lange Bestellungen auf mehrere Seiten um', async () => {
    const { s } = setup();
    const lines = Array.from({ length: 40 }, (_, i) => ({ description: `Position ${i + 1}`, long_text: '• a\n• b', quantity: 1, unit_price_net: 10 }));
    const o = createOrder(db, { supplier_id: s.id, quote_number: 'Q1', lines });
    const pdf = await renderOrderPdf(getOrder(db, o.id), { name: 'Musterfirma GmbH' }, { hints: 'Hinweis 1\nHinweis 2', logo: Buffer.from('kein Bild') });
    const pages = (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;
    expect(pages).toBeGreaterThan(1);
  });

  it('rechnet umgebrochene Artikelnummern in die Zeilenhöhe ein', async () => {
    const { s } = setup();
    const line = { description: 'Kurz', part_number: 'SEHR-LANGE-ARTIKELNUMMER-12345-ABCDE', quantity: 1, unit_price_net: 1 };
    const one = createOrder(db, { supplier_id: s.id, lines: Array(30).fill(line) });
    const short = createOrder(db, { supplier_id: s.id, lines: Array(30).fill({ ...line, part_number: 'A1' }) });
    const pages = async (id: number) =>
      ((await renderOrderPdf(getOrder(db, id), { name: 'X' })).toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;
    expect(await pages(one.id)).toBeGreaterThan(await pages(short.id));
  });
});
