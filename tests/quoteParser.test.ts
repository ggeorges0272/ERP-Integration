import { describe, expect, it } from 'vitest';
import PDFDocument from 'pdfkit';
import { extractPdfLines, matchSupplier, parseAmount, parseQuoteText } from '../src/core/quoteParser';

/** Typisches Angebot als PDF: Kopf, Tabelle mit Langtexten, Summen. */
function samplePdf(): Promise<Buffer> {
  return new Promise((resolve) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.font('Helvetica').fontSize(9);
    doc.text('Vinyas Mechanical Engineering GmbH · Industriestr. 5 · 28857 Syke', 50, 50);
    doc.text('robotegg GmbH', 50, 90).text('Musterweg 1', 50, 102).text('49406 Barnstorf', 50, 114);
    doc.fontSize(14).text('Angebot', 50, 160);
    doc.fontSize(9).text('Angebots-Nr.: 2026-30192', 350, 160).text('Datum: 20.11.2026', 350, 172).text('Kunden-Nr.: 10023', 350, 184);
    const cols = [50, 80, 150, 360, 400, 440, 500];
    const row = (y: number, v: string[]) => v.forEach((t, i) => doc.text(t, cols[i], y, { lineBreak: false }));
    row(220, ['Pos.', 'Art.-Nr.', 'Bezeichnung', 'Menge', 'Einh.', 'EP €', 'GP €']);
    row(240, ['1', 'VM-4711', 'Schweißvorrichtung Ecksäule Typ IV', '2', 'Stk', '17.500,00', '35.000,00']);
    doc.text('- Grundplatte S355, gefräst', 150, 252).text('- inkl. Spanntechnik', 150, 264);
    row(284, ['2', 'VM-0815', 'Konstruktion und Dokumentation', '12', 'h', '85,00', '1.020,00']);
    row(304, ['3', '', 'Verpackung pauschal', '1', 'psch', '150,00', '150,00']);
    doc.text('Summe netto', 360, 340).text('36.170,00', 500, 340);
    doc.text('zzgl. 19 % MwSt.', 360, 352).text('6.872,30', 500, 352);
    doc.text('Lieferzeit: KW 04 2027', 50, 400);
    doc.end();
  });
}

describe('Angebot auslesen', () => {
  it('erkennt Zahlen in deutscher und englischer Schreibweise', () => {
    expect(parseAmount('1.234,56')).toBe(1234.56);
    expect(parseAmount('1,234.56')).toBe(1234.56);
    expect(parseAmount('35.000')).toBe(35000);
    expect(parseAmount('2,5')).toBe(2.5);
    expect(parseAmount('17.500,00 €')).toBe(17500);
    expect(parseAmount('KW 4')).toBeNull();
  });

  it('liest Nummer, Datum, Positionen mit Langtext und Summe aus einem PDF', async () => {
    const lines = await extractPdfLines(await samplePdf());
    const q = parseQuoteText(lines);
    expect(q.quote_number).toBe('2026-30192');
    expect(q.quote_date).toBe('2026-11-20');
    expect(q.net_total).toBe(36170);
    expect(q.warnings).toEqual([]);
    expect(q.lines).toEqual([
      { position: 1, part_number: 'VM-4711', description: 'Schweißvorrichtung Ecksäule Typ IV', long_text: '- Grundplatte S355, gefräst\n- inkl. Spanntechnik',
        quantity: 2, unit: 'Stk', unit_price_net: 17500, total_net: 35000 },
      { position: 2, part_number: 'VM-0815', description: 'Konstruktion und Dokumentation', long_text: null, quantity: 12, unit: 'h', unit_price_net: 85, total_net: 1020 },
      { position: 3, part_number: null, description: 'Verpackung pauschal', long_text: null, quantity: 1, unit: 'psch', unit_price_net: 150, total_net: 150 },
    ]);
    expect(matchSupplier(lines, [{ id: 1, name: 'Festo AG' }, { id: 2, name: 'Vinyas Mechanical Engineering GmbH' }])?.id).toBe(2);
    // Erstes Laden von pdfkit + pdfjs dauert auf dem Windows-Runner gut 5 s (Standard-Limit 5 s).
  }, 30_000);

  it('übernimmt nur Zeilen, deren Rechnung aufgeht, und warnt bei Abweichung zur Summe', () => {
    const q = parseQuoteText([
      'Angebot AN-1042 vom 03.11.2026',
      'Pos  Bezeichnung  Menge  Preis  Rabatt  Gesamt',
      '10   Pneumatikzylinder DSBC-50-100   8 Stück   185,00 €   10 %   1.332,00 €',
      '20   Ventilinsel   1   800,00   900,00', // Rechnung geht nicht auf → nicht übernehmen
      'Nettobetrag   2.232,00 €',
    ]);
    expect(q.quote_number).toBe('AN-1042');
    expect(q.quote_date).toBe('2026-11-03');
    expect(q.lines).toHaveLength(1);
    expect(q.lines[0]).toMatchObject({ position: 10, description: 'Pneumatikzylinder DSBC-50-100', quantity: 8, unit: 'Stück', unit_price_net: 166.5, total_net: 1332 });
    expect(q.warnings[0]).toMatch(/1332,00 €.*2232,00 €/);
  });

  it('rundet rabattierte Einzelpreise auf Cent und meldet die Differenz zum Angebot', () => {
    const q = parseQuoteText([
      'Angebot AN-2000 vom 03.11.2026',
      '1   Schraube M8   100 Stk   19,99 €   10 %   1.799,10 €',
      'Nettobetrag   1.799,10 €',
    ]);
    expect(q.lines[0]).toMatchObject({ quantity: 100, unit_price_net: 17.99, total_net: 1799 });
    expect(q.warnings[0]).toMatch(/Position 1.*100 × 17,99 € ergibt 1799,00 €.*1799,10 €/);
  });

  it('rundet auch Einzelpreise mit mehr als 2 Nachkommastellen ohne Rabatt', () => {
    const q = parseQuoteText(['Angebot AN-2001', '1   Schrauben M8   100 Stk   0,1250   12,50']);
    expect(q.lines[0]).toMatchObject({ unit_price_net: 0.13, total_net: 13 });
    expect(q.warnings[0]).toMatch(/100 × 0,13 € ergibt 13,00 €.*12,50 €/);
  });

  it('meldet Scans ohne Text', () => {
    expect(parseQuoteText(['', ' ']).warnings[0]).toMatch(/Scan/);
  });
  it('liest Tabellen mit Listenpreis, Rabatt, technischen Spalten und Lieferzeit', () => {
    // Aufbau wie ein Roboter-Angebot: Menge steht vor Gewicht/Traglast, danach UVP, Rabatt, Nettopreis, Lieferzeit, Gesamt.
    const q = parseQuoteText([
      'Angebotsnummer 24261201-01',
      'Nr.   Artikel #   Artikel   Stückzahl   UVB / Stückzahl   Lieferzeiten*   Gesamtpreis',
      '1   1200000189   CR10A   1   40 kg   ±0.03mm   10 kg   1300 mm   21.100 €   40,0%   12.660 €   ca. 2 Wochen   12.660 €',
      '2   1200000242   DT-TP10-3PE-N (Teach Pendant)   2   923 €   35,0%   600 €   ca. 2 Wochen   1.200 €',
      '∑',
      'Unverbindliche Preisempfehlung   22.946 €',
      'Gesamtpreis inkl. Rabatt   13.860 €',
      'Datum   01.12.2026',
    ]);
    expect(q.lines.map((l) => [l.position, l.part_number, l.description, l.quantity, l.unit_price_net, l.total_net, l.long_text])).toEqual([
      [1, '1200000189', 'CR10A', 1, 12660, 12660, null],
      [2, '1200000242', 'DT-TP10-3PE-N (Teach Pendant)', 2, 600, 1200, null],
    ]);
    expect(q.net_total).toBe(13860);
    expect(q.quote_number).toBe('24261201-01');
    expect(q.quote_date).toBe('2026-12-01');
    expect(q.warnings).toEqual([]);
  });
  it('nimmt keine Zahlen aus der Bezeichnung als Menge, nur weil die Rechnung dann aufgeht', () => {
    const q = parseQuoteText(['1   Motor Typ   2   1 Stk   50,00 €   100,00 €', 'Nettobetrag   100,00 €']);
    expect(q.lines).toEqual([]);
    // „2 Wochen“ (Lieferzeit) liefert keinen Preis
    expect(parseQuoteText(['1   Motor   2 Stk   50,00   2 Wochen   100,00']).lines[0]).toMatchObject({ description: 'Motor', quantity: 2, unit_price_net: 50, total_net: 100 });
    // Menge mit Messeinheit direkt vor dem Preis bleibt eine Menge
    expect(parseQuoteText(['1   Kabel   5   m   12,00 €   60,00 €']).lines[0]).toMatchObject({ quantity: 5, unit: 'm', total_net: 60 });
  });
  it('wertet Platzhalter wie „tba“ nicht als Artikelnummer', () => {
    const q = parseQuoteText(['3   tba   Welding Trolley   1   1.200 €   16,7%   1.000 €   ca. 2 Wochen   1.000 €']);
    expect(q.lines[0]).toMatchObject({ position: 3, part_number: null, description: 'Welding Trolley', quantity: 1, total_net: 1000 });
  });
});
