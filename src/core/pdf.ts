import PDFDocument from 'pdfkit';
import { OrderDetail } from './purchasing';

export interface CompanyInfo {
  name: string;
  street?: string;
  zipCity?: string;
  email?: string;
  phone?: string;
  vatId?: string;
  owner?: string;
  website?: string;
  taxNumber?: string;
  bankName?: string;
  iban?: string;
  bic?: string;
}

const eur = (n: number) =>
  n.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
const qty = (n: number) => n.toLocaleString('de-DE', { maximumFractionDigits: 3 });
const deDate = (iso: string | null) => (iso ? iso.split('-').reverse().join('.') : '');

/** Erzeugt das Bestell-PDF für den Lieferanten. */
export function renderOrderPdf(order: OrderDetail, company: CompanyInfo): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50, info: { Title: `Bestellung ${order.number}` } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 50;
    const right = 545;

    // Absender
    doc.fontSize(9).fillColor('#555')
      .text([company.name, company.street, company.zipCity].filter(Boolean).join(' · '), left, 50);
    // Empfänger
    const s = order.supplier;
    doc.fillColor('#000').fontSize(11).text(
      [s.name, s.street, [s.zip, s.city].filter(Boolean).join(' '), s.country].filter(Boolean).join('\n'),
      left,
      80,
    );

    // Kopfdaten rechts
    doc.fontSize(10).text(
      [
        `Bestellnummer: ${order.number}`,
        `Datum: ${deDate(order.order_date ?? order.created_at.slice(0, 10))}`,
        order.expected_date ? `Gewünschter Liefertermin: ${deDate(order.expected_date)}` : '',
        s.customer_number ? `Unsere Kundennr.: ${s.customer_number}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
      350,
      80,
      { width: 195, align: 'right' },
    );

    doc.fontSize(18).text(`Bestellung ${order.number}`, left, 190);
    doc.moveDown(0.5).fontSize(10).text('Wir bestellen hiermit zu Ihren Bedingungen folgende Positionen:');

    // Tabelle
    const cols = { pos: left, desc: left + 30, qty: 330, price: 400, total: 470 };
    let y = doc.y + 15;
    const header = () => {
      doc.font('Helvetica-Bold').fontSize(9);
      doc.text('Pos.', cols.pos, y);
      doc.text('Bezeichnung', cols.desc, y);
      doc.text('Menge', cols.qty, y, { width: 60, align: 'right' });
      doc.text('Einzelpreis', cols.price, y, { width: 65, align: 'right' });
      doc.text('Gesamt', cols.total, y, { width: right - cols.total, align: 'right' });
      y += 14;
      doc.moveTo(left, y).lineTo(right, y).stroke('#999');
      y += 6;
      doc.font('Helvetica');
    };
    header();
    for (const l of order.lines) {
      const h = Math.max(14, doc.heightOfString(l.description, { width: cols.qty - cols.desc - 10 }) + 4);
      if (y + h > 740) {
        doc.addPage();
        y = 50;
        header();
      }
      doc.text(String(l.position), cols.pos, y);
      doc.text(l.description, cols.desc, y, { width: cols.qty - cols.desc - 10 });
      doc.text(qty(l.quantity), cols.qty, y, { width: 60, align: 'right' });
      doc.text(eur(l.unit_price_net), cols.price, y, { width: 65, align: 'right' });
      doc.text(eur(l.quantity * l.unit_price_net), cols.total, y, { width: right - cols.total, align: 'right' });
      y += h;
    }
    doc.moveTo(left, y).lineTo(right, y).stroke('#999');
    y += 8;

    const sumRow = (label: string, value: string, bold = false) => {
      doc.font(bold ? 'Helvetica-Bold' : 'Helvetica');
      doc.text(label, 330, y, { width: 135, align: 'right' });
      doc.text(value, cols.total, y, { width: right - cols.total, align: 'right' });
      y += 14;
    };
    sumRow('Summe netto', eur(order.totals.net));
    for (const g of order.totals.byTaxRate) sumRow(`zzgl. ${g.taxRate} % USt.`, eur(g.tax));
    sumRow('Gesamtbetrag', eur(order.totals.gross), true);

    if (order.notes) {
      doc.font('Helvetica').text(order.notes, left, y + 20, { width: right - left });
    }

    doc.page.margins.bottom = 0; // Fußzeile darf in den unteren Rand
    const footer = [
      [company.name, company.owner ? `Inh. ${company.owner}` : '', company.street, company.zipCity],
      [company.phone, company.email, company.website],
      [
        company.vatId ? `USt-IdNr. ${company.vatId}` : '',
        company.taxNumber ? `St.-Nr. ${company.taxNumber}` : '',
        company.bankName,
        company.iban ? `IBAN ${company.iban}` : '',
        company.bic ? `BIC ${company.bic}` : '',
      ],
    ]
      .map((line) => line.filter(Boolean).join(' · '))
      .filter(Boolean)
      .join('\n');
    doc.font('Helvetica').fontSize(8).fillColor('#555').text(footer, left, 780, { width: right - left, align: 'center' });
    doc.end();
  });
}
