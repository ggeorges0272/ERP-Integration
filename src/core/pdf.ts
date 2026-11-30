import PDFDocument from 'pdfkit';
import { OrderDetail } from './purchasing';

export interface CompanyInfo {
  name: string;
  street?: string;
  zipCity?: string;
  country?: string;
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

/** Gestaltung des Bestellschreibens (Einstellungen › Bestellvorlage). */
export interface OrderTemplate {
  /** Logo als PNG/JPG (Inhalt), oben rechts. */
  logo?: Buffer;
  /** Besteller: Name, Telefon, E-Mail im Infoblock. */
  buyerName?: string;
  buyerPhone?: string;
  buyerEmail?: string;
  salutation?: string;
  /** Einleitung; {angebot} wird durch „gemäß Ihrem Angebot Nr. … vom …“ ersetzt (leer ohne Angebot). */
  intro?: string;
  /** Hinweise („Bitte beachten Sie“), eine Zeile je Punkt. */
  hints?: string;
  closing?: string;
  /** Feld „Bestellung bestätigt (Lieferant)“ mit Unterschriftslinie. */
  confirmationBox?: boolean;
}

export const DEFAULT_INTRO = 'hiermit bestellen wir zu den unten genannten Bedingungen{angebot}:';
export function defaultHints(invoiceEmail?: string): string {
  return [
    'Bitte bestätigen Sie uns diese Bestellung mit Liefertermin und Preisen.',
    'Bitte geben Sie auf Lieferschein und Rechnung unsere Bestell-Nr. an.',
    'Abweichungen von Menge, Preis oder Liefertermin bitte vorab mit uns abstimmen.',
    invoiceEmail ? `Rechnungen bitte per E-Mail an ${invoiceEmail}.` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

const eur = (n: number) =>
  n.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
const qty = (n: number) => n.toLocaleString('de-DE', { maximumFractionDigits: 3 });
const deDate = (iso: string | null | undefined) => (iso ? iso.slice(0, 10).split('-').reverse().join('.') : '');

/** „https://robo-tegg.de/“ → „www.robo-tegg.de“ (wie auf Briefpapier üblich). */
export function displayWebsite(url: string): string {
  const host = url.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return /^www\./i.test(host) || host.split('/')[0].split('.').length > 2 ? host : `www.${host}`;
}

const GREY = '#6b6b6b';
const LIGHT = '#e6e6e6';
const LINE = '#bdbdbd';

type Doc = InstanceType<typeof PDFDocument>;
const LEFT = 57;
const RIGHT = 545;

function newDoc(title: string): { doc: Doc; done: Promise<Buffer> } {
  const doc = new PDFDocument({ size: 'A4', margins: { top: 50, left: LEFT, right: 50, bottom: 110 }, bufferPages: true, info: { Title: title } });
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
  return { doc, done };
}

/** Logo oben rechts, auch auf Folgeseiten. */
function useLogo(doc: Doc, logo?: Buffer) {
  const draw = () => {
    if (!logo) return;
    try {
      doc.image(logo, RIGHT - 110, 28, { fit: [110, 55], align: 'right' });
    } catch {
      /* unlesbares Bild: ohne Logo weiter */
    }
  };
  draw();
  doc.on('pageAdded', draw);
}

/** Absenderzeile und Anschriftfeld (Fensterumschlag). */
function drawAddress(doc: Doc, company: CompanyInfo, name: string, lines: (string | null | undefined)[]) {
  const sender = [company.name, company.street, company.zipCity].filter(Boolean).join(' · ');
  doc.font('Helvetica').fontSize(7).fillColor('#000').text(sender, LEFT, 122, { width: 250, lineBreak: false });
  doc.moveTo(LEFT, 132).lineTo(LEFT + 250, 132).lineWidth(0.7).stroke('#000');
  doc.font('Helvetica-Bold').fontSize(10).fillColor(GREY).text(name, LEFT, 140, { width: 250 });
  doc.font('Helvetica').text(lines.filter(Boolean).join('\n'), LEFT, doc.y + 1, { width: 250, lineGap: 2 });
}

/** Infoblock rechts; leeres Label = Abstand. Liefert die Unterkante. */
function drawInfo(doc: Doc, rows: [string, string, boolean?][]): number {
  let iy = 135;
  const ix = 355;
  for (const [label, value, bold] of rows) {
    if (!label) {
      iy += 6;
      continue;
    }
    if (!value) continue;
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(7.5).fillColor('#000').text(label, ix, iy, { width: 80 });
    doc.fillColor(bold ? '#000' : GREY).text(value, ix + 80, iy, { width: RIGHT - ix - 80, align: 'right' });
    iy = Math.max(doc.y, iy + 10) + 1;
  }
  return iy;
}

/** Vierspaltige Fußzeile mit Firmendaten und „Seite x / y“ auf allen Seiten. */
function drawFooter(doc: Doc, company: CompanyInfo) {
  const width = RIGHT - LEFT;
  const cols = [
    [company.name, company.street, company.zipCity, company.country],
    [company.phone ? `Tel. ${company.phone}` : '', company.email ? `E-Mail ${company.email}` : '', company.website ? `Web ${displayWebsite(company.website)}` : ''],
    [company.owner ? `Inhaber ${company.owner}` : '', company.vatId ? `USt-IdNr. ${company.vatId}` : '', company.taxNumber ? `Steuer-Nr. ${company.taxNumber}` : ''],
    [company.bankName ? `Bank ${company.bankName}` : '', company.iban ? `IBAN ${company.iban.replace(/\s+/g, '').replace(/(.{4})(?=.)/g, '$1 ')}` : '', company.bic ? `BIC ${company.bic}` : ''],
  ].map((col) => col.filter(Boolean).join('\n'));
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0;
    const colWidth = width / 4;
    cols.forEach((text, k) =>
      doc.font('Helvetica').fontSize(6.5).fillColor('#000').text(text, LEFT + k * colWidth, 755, { width: colWidth - 6, lineGap: 2 }),
    );
    doc.fillColor(GREY).text(`Seite ${i - range.start + 1} / ${range.count}`, LEFT, 805, { width, align: 'right' });
  }
}

/** Langtext als Aufzählung: führende Striche/Punkte werden zu „•“. */
function bulletsOf(longText: string | null | undefined): string[] {
  return (longText ?? '')
    .split('\n')
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => (/^[•\-*·]/.test(t) ? '• ' + t.replace(/^[•\-*·]\s*/, '') : t));
}

/** Erzeugt das Bestellschreiben an den Lieferanten im Aufbau der bisherigen Word-Vorlage. */
export function renderOrderPdf(order: OrderDetail, company: CompanyInfo, tpl: OrderTemplate = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 50, left: 57, right: 50, bottom: 110 },
      bufferPages: true,
      info: { Title: `Bestellung ${order.number}` },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 57;
    const right = 545;
    const width = right - left;
    const pageBottom = 842 - 110;
    const s = order.supplier;

    useLogo(doc, tpl.logo);

    // --- Anschriftfeld ---------------------------------------------------------------------------
    drawAddress(doc, company, s.name, [
      order.contact_person ? `z. Hd. ${order.contact_person}` : '',
      s.street,
      [s.zip, s.city].filter(Boolean).join(' '),
      s.country && !/^deutschland$/i.test(s.country) ? s.country : '',
    ]);

    // --- Infoblock rechts ---------------------------------------------------------------------------
    const info: [string, string, boolean?][] = [
      ['Bestell-Nr.', order.number, true],
      ['Bestelldatum', deDate(order.order_date ?? order.created_at)],
      ['Lieferanten-Nr.', order.supplier_number ?? ''],
      ['Unsere Kunden-Nr.', order.our_customer_number ?? ''],
      ['Ihr Angebot', [order.quote_number, deDate(order.quote_date)].filter(Boolean).join(' / ')],
      ['', ''],
      ['Besteller', tpl.buyerName ?? ''],
      ['Telefon', tpl.buyerPhone ?? ''],
      ['E-Mail', tpl.buyerEmail ?? ''],
    ];
    const iy = drawInfo(doc, info);

    // --- Betreff und Einleitung ---------------------------------------------------------------------------
    let y = Math.max(iy, doc.y) + 30;
    y = Math.max(y, 240);
    doc.font('Helvetica-Bold').fontSize(13).fillColor('#000').text(`Bestellung Nr. ${order.number}`, left, y);
    y = doc.y + 14;
    const quoteRef = order.quote_number
      ? ` gemäß Ihrem Angebot Nr. ${order.quote_number}${order.quote_date ? ` vom ${deDate(order.quote_date)}` : ''}`
      : '';
    doc.font('Helvetica').fontSize(9.5).text(tpl.salutation || 'Sehr geehrte Damen und Herren,', left, y, { width });
    doc.moveDown(0.8).text((tpl.intro || DEFAULT_INTRO).replace('{angebot}', quoteRef), { width });
    y = doc.y + 14;

    // --- Positionen ---------------------------------------------------------------------------
    const c = { pos: left + 3, art: left + 30, desc: left + 85, qty: 352, unit: 382, price: 418, total: 482 };
    const descWidth = c.qty - c.desc - 25;
    const header = () => {
      doc.rect(left, y, width, 15).fill(LIGHT);
      doc.font('Helvetica-Bold').fontSize(8).fillColor('#000');
      const ty = y + 4;
      doc.text('Pos.', c.pos, ty);
      doc.text('Art.-Nr.', c.art, ty);
      doc.text('Bezeichnung', c.desc, ty);
      doc.text('Menge', c.qty - 20, ty, { width: 40, align: 'right' });
      doc.text('Einheit', c.unit, ty);
      doc.text('Einzelpreis', c.price, ty, { width: 60, align: 'right' });
      doc.text('Gesamt', c.total, ty, { width: right - c.total - 3, align: 'right' });
      y += 20;
    };
    const ensure = (h: number, withHeader = false) => {
      if (y + h <= pageBottom) return;
      doc.addPage();
      y = 100;
      if (withHeader) header();
    };
    header();
    for (const l of order.lines) {
      const bullets = bulletsOf(l.long_text);
      doc.font('Helvetica-Bold').fontSize(8.5);
      const titleH = doc.heightOfString(l.description, { width: descWidth });
      doc.font('Helvetica').fontSize(8.5);
      const bodyH = bullets.length ? doc.heightOfString(bullets.join('\n'), { width: descWidth, lineGap: 1.5 }) + 3 : 0;
      const partH = l.part_number ? doc.heightOfString(l.part_number, { width: c.desc - c.art - 5 }) : 0;
      ensure(Math.min(Math.max(titleH + bodyH, partH), pageBottom - 120) + 8, true);
      doc.font('Helvetica').fontSize(8.5).fillColor('#000');
      doc.text(String(l.position), c.pos, y);
      doc.fillColor(GREY);
      let rowEnd = y;
      if (l.part_number) {
        doc.text(l.part_number, c.art, y, { width: c.desc - c.art - 5 });
        rowEnd = doc.y;
      }
      doc.text(qty(l.quantity), c.qty - 20, y, { width: 40, align: 'right' });
      if (l.unit) {
        doc.text(l.unit, c.unit, y, { width: c.price - c.unit });
        rowEnd = Math.max(rowEnd, doc.y);
      }
      doc.text(eur(l.unit_price_net), c.price, y, { width: 60, align: 'right' });
      doc.text(eur(l.quantity * l.unit_price_net), c.total, y, { width: right - c.total - 3, align: 'right' });
      doc.font('Helvetica-Bold').text(l.description, c.desc, y, { width: descWidth });
      y = doc.y + 2;
      doc.font('Helvetica');
      for (const b of bullets) {
        ensure(12, true);
        doc.text(b, c.desc, y, { width: descWidth, lineGap: 1.5 });
        y = doc.y;
      }
      y = Math.max(y, rowEnd) + 6;
    }
    doc.moveTo(left, y).lineTo(right, y).lineWidth(0.5).stroke(LINE);
    y += 6;

    // --- Summen ---------------------------------------------------------------------------
    const rates = order.totals.byTaxRate;
    ensure(20 * (rates.length + 2));
    const sx = 355;
    const sumRow = (label: string, value: string, strong = false) => {
      if (strong) doc.rect(sx, y - 3, right - sx, 16).fill(LIGHT);
      doc.font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5).fillColor('#000').text(label, sx + 5, y);
      doc.fillColor(strong ? '#000' : GREY).text(value, sx + 60, y, { width: right - sx - 63, align: 'right' });
      y += 13;
      if (!strong) {
        doc.moveTo(sx, y - 2).lineTo(right, y - 2).lineWidth(0.5).stroke(LINE);
        y += 4;
      }
    };
    sumRow('Netto', eur(order.totals.net));
    for (const g of rates) sumRow(`USt. ${g.taxRate} %`, eur(g.tax));
    sumRow('Gesamt', eur(order.totals.gross), true);
    y += 22;

    // --- Konditionen ---------------------------------------------------------------------------
    const delivery = order.delivery_time || deDate(order.expected_date);
    const terms: [string, string | null | undefined][] = [
      ['Gewünschter Liefertermin', delivery],
      ['Lieferanschrift', order.delivery_address],
      ['Versandart', order.shipping_method],
      ['Lieferbedingungen', order.delivery_terms],
      ['Zahlungsbedingungen', order.payment_terms],
    ];
    for (const [label, value] of terms) {
      if (!value) continue;
      doc.font('Helvetica').fontSize(8.5);
      const h = Math.max(12, doc.heightOfString(value, { width: right - left - 145 })) + 4;
      ensure(h + 4);
      doc.font('Helvetica-Bold').fillColor('#000').text(label, left + 3, y, { width: 135 });
      doc.font('Helvetica').fillColor(GREY).text(value, left + 145, y, { width: right - left - 145 });
      y += h;
      doc.moveTo(left, y - 2).lineTo(right, y - 2).lineWidth(0.5).stroke(LINE);
      y += 3;
    }

    if (order.notes) {
      doc.font('Helvetica').fontSize(9);
      ensure(doc.heightOfString(order.notes, { width }) + 20);
      doc.fillColor('#000').text(order.notes, left, y + 12, { width });
      y = doc.y;
    }

    // --- Hinweise ---------------------------------------------------------------------------
    const hints = (tpl.hints ?? '').split('\n').map((t) => t.trim()).filter(Boolean);
    if (hints.length) {
      doc.font('Helvetica').fontSize(9);
      const h = hints.reduce((sum, t) => sum + doc.heightOfString(t, { width: width - 20 }) + 3, 25);
      y += 22;
      ensure(h);
      doc.font('Helvetica-Bold').fillColor('#000').text('Bitte beachten Sie:', left, y);
      y = doc.y + 5;
      doc.font('Helvetica');
      for (const t of hints) {
        doc.text('•', left + 6, y);
        doc.text(t, left + 22, y, { width: width - 22 });
        y = doc.y + 3;
      }
    }

    // --- Gruß und Bestätigung ---------------------------------------------------------------------------
    y += 22;
    ensure(80);
    doc.font('Helvetica').fontSize(9).fillColor('#000').text(tpl.closing || 'Mit freundlichen Grüßen', left + 3, y);
    if (tpl.confirmationBox !== false) {
      doc.font('Helvetica-Bold').text('Bestellung bestätigt (Lieferant):', 320, y);
      doc.moveTo(320, y + 50).lineTo(right, y + 50).lineWidth(0.7).stroke('#000');
      doc.font('Helvetica').fontSize(7).text('Ort, Datum / Unterschrift', 320, y + 54);
    }
    doc.font('Helvetica').fontSize(9).fillColor(GREY).text([tpl.buyerName, company.name].filter(Boolean).join('\n'), left + 3, y + 40);

    drawFooter(doc, company);
    doc.end();
  });
}

/** Daten für den Lieferschein (aus deliveryNotes.getDeliveryNote). */
export interface DeliveryNotePdfData {
  number: string;
  status: string;
  note_date: string | null;
  created_at: string;
  contact_person: string | null;
  delivery_address: string | null;
  customer_reference: string | null;
  shipping_method: string | null;
  notes: string | null;
  source_order_number: string | null;
  project_number: string | null;
  project_name: string | null;
  customer: { name: string; customer_number: string | null; street: string | null; zip: string | null; city: string | null; country: string | null };
  lines: { position: number; part_number: string | null; description: string; long_text: string | null; quantity: number; unit: string | null }[];
}

/** Lieferschein an den Kunden: gleiche Gestaltung wie die Bestellung, ohne Preise, mit Empfangsbestätigung. */
export function renderDeliveryNotePdf(note: DeliveryNotePdfData, company: CompanyInfo, tpl: OrderTemplate = {}): Promise<Buffer> {
  const { doc, done } = newDoc(`Lieferschein ${note.number}`);
  const width = RIGHT - LEFT;
  const pageBottom = 842 - 110;
  useLogo(doc, tpl.logo);

  // Lieferanschrift: eigene Angabe (erste Zeile = Name), sonst Adresse des Kunden.
  const c = note.customer;
  const custom = (note.delivery_address ?? '').split('\n').map((t) => t.trim()).filter(Boolean);
  const [name, ...addr] = custom.length
    ? custom
    : [c.name, c.street, [c.zip, c.city].filter(Boolean).join(' '), c.country && !/^deutschland$/i.test(c.country) ? c.country : ''];
  drawAddress(doc, company, name ?? c.name, [note.contact_person ? `z. Hd. ${note.contact_person}` : '', ...addr]);

  const iy = drawInfo(doc, [
    ['Lieferschein-Nr.', note.number, true],
    ['Lieferdatum', deDate(note.note_date ?? note.created_at)],
    ['Kunden-Nr.', c.customer_number ?? ''],
    ['Ihre Bestellung', note.customer_reference ?? ''],
    ['Unsere AB', note.source_order_number ?? ''],
    ['Projekt', note.project_number ? [note.project_number, note.project_name].filter(Boolean).join(' · ') : ''],
    ['Versandart', note.shipping_method ?? ''],
    ['', ''],
    ['Ansprechpartner', tpl.buyerName ?? ''],
    ['Telefon', tpl.buyerPhone ?? ''],
    ['E-Mail', tpl.buyerEmail ?? ''],
  ]);

  let y = Math.max(iy + 30, 240);
  doc.font('Helvetica-Bold').fontSize(13).fillColor('#000').text(`Lieferschein Nr. ${note.number}`, LEFT, y);
  if (note.status === 'cancelled') doc.fillColor('#b42318').fontSize(11).text('STORNIERT', LEFT + 300, y + 2);
  y = doc.y + 14;
  doc.font('Helvetica').fontSize(9.5).fillColor('#000').text('Sehr geehrte Damen und Herren,', LEFT, y, { width });
  doc.moveDown(0.8).text('wir liefern Ihnen folgende Positionen:', { width });
  y = doc.y + 14;

  const col = { pos: LEFT + 3, art: LEFT + 30, desc: LEFT + 110, qty: 470, unit: 500 };
  const descWidth = col.qty - col.desc - 40;
  const header = () => {
    doc.rect(LEFT, y, width, 15).fill(LIGHT);
    doc.font('Helvetica-Bold').fontSize(8).fillColor('#000');
    const ty = y + 4;
    doc.text('Pos.', col.pos, ty);
    doc.text('Art.-Nr.', col.art, ty);
    doc.text('Bezeichnung', col.desc, ty);
    doc.text('Menge', col.qty - 30, ty, { width: 50, align: 'right' });
    doc.text('Einheit', col.unit + 4, ty);
    y += 20;
  };
  const ensure = (h: number, withHeader = false) => {
    if (y + h <= pageBottom) return;
    doc.addPage();
    y = 100;
    if (withHeader) header();
  };
  header();
  for (const l of note.lines) {
    const bullets = bulletsOf(l.long_text);
    doc.font('Helvetica-Bold').fontSize(8.5);
    const titleH = doc.heightOfString(l.description, { width: descWidth });
    doc.font('Helvetica').fontSize(8.5);
    const bodyH = bullets.length ? doc.heightOfString(bullets.join('\n'), { width: descWidth, lineGap: 1.5 }) + 3 : 0;
    const partH = l.part_number ? doc.heightOfString(l.part_number, { width: col.desc - col.art - 5 }) : 0;
    ensure(Math.min(Math.max(titleH + bodyH, partH), pageBottom - 120) + 8, true);
    doc.font('Helvetica').fontSize(8.5).fillColor('#000').text(String(l.position), col.pos, y);
    doc.fillColor(GREY);
    let rowEnd = y;
    if (l.part_number) {
      doc.text(l.part_number, col.art, y, { width: col.desc - col.art - 5 });
      rowEnd = doc.y;
    }
    doc.font('Helvetica-Bold').fillColor('#000').text(qty(l.quantity), col.qty - 30, y, { width: 50, align: 'right' });
    if (l.unit) doc.font('Helvetica').fillColor(GREY).text(l.unit, col.unit + 4, y, { width: RIGHT - col.unit - 4 });
    doc.font('Helvetica-Bold').fillColor('#000').text(l.description, col.desc, y, { width: descWidth });
    y = doc.y + 2;
    doc.font('Helvetica').fillColor(GREY);
    for (const b of bullets) {
      ensure(12, true);
      doc.text(b, col.desc, y, { width: descWidth, lineGap: 1.5 });
      y = doc.y;
    }
    y = Math.max(y, rowEnd) + 6;
  }
  doc.moveTo(LEFT, y).lineTo(RIGHT, y).lineWidth(0.5).stroke(LINE);
  y += 14;

  if (note.notes) {
    doc.font('Helvetica').fontSize(9);
    ensure(doc.heightOfString(note.notes, { width }) + 10);
    doc.fillColor('#000').text(note.notes, LEFT, y, { width });
    y = doc.y + 10;
  }

  // Empfangsbestätigung
  y += 16;
  ensure(95);
  doc.font('Helvetica').fontSize(9).fillColor('#000').text(tpl.closing || 'Mit freundlichen Grüßen', LEFT + 3, y);
  doc.font('Helvetica').fontSize(9).fillColor(GREY).text([tpl.buyerName, company.name].filter(Boolean).join('\n'), LEFT + 3, y + 40);
  doc.font('Helvetica-Bold').fillColor('#000').text('Ware vollständig und unbeschädigt erhalten:', 300, y, { width: RIGHT - 300 });
  doc.moveTo(300, y + 50).lineTo(RIGHT, y + 50).lineWidth(0.7).stroke('#000');
  doc.font('Helvetica').fontSize(7).text('Datum / Unterschrift / Name in Druckbuchstaben', 300, y + 54);

  drawFooter(doc, company);
  doc.end();
  return done;
}
