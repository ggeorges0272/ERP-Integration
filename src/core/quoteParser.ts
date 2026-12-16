// Liest ein Lieferantenangebot (PDF mit Text, kein Scan) und schlägt Angebotsnummer, Datum, Lieferant und
// Positionen für eine neue Bestellung vor. Bewusst vorsichtig: Eine Position wird nur übernommen, wenn
// Menge × Einzelpreis zum Gesamtpreis der Zeile passt. Alles bleibt ein Vorschlag, den man im Editor prüft.

export interface ParsedQuoteLine {
  position: number | null;
  part_number: string | null;
  description: string;
  long_text: string | null;
  quantity: number;
  unit: string | null;
  unit_price_net: number;
  total_net: number;
}

export interface ParsedQuote {
  quote_number: string | null;
  quote_date: string | null;
  lines: ParsedQuoteLine[];
  /** Nettosumme laut Angebot, falls gefunden. */
  net_total: number | null;
  warnings: string[];
}

// --- Text aus dem PDF -------------------------------------------------------------

type TextItem = { str: string; transform: number[]; width: number };

/**
 * Text des PDFs als Zeilen. Spalten mit sichtbarem Abstand werden durch mindestens zwei Leerzeichen getrennt,
 * damit der Parser Tabellen erkennt.
 */
export async function extractPdfLines(pdf: Buffer | Uint8Array): Promise<string[]> {
  // pdf.js ist ein ES-Modul; tsc macht daraus require(), das Node 22 / Electron für ES-Module beherrscht.
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    data: new Uint8Array(pdf),
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
  });
  const doc = await task.promise;
  const out: string[] = [];
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      const items = (content.items as TextItem[]).filter((i) => typeof i.str === 'string' && i.str.trim());
      // Nach Zeilen (y) gruppieren, innerhalb der Zeile nach x sortieren.
      const rows: { y: number; items: TextItem[] }[] = [];
      for (const it of items) {
        const y = it.transform[5];
        const row = rows.find((r) => Math.abs(r.y - y) < 3);
        if (row) row.items.push(it);
        else rows.push({ y, items: [it] });
      }
      rows.sort((a, b) => b.y - a.y);
      for (const row of rows) {
        row.items.sort((a, b) => a.transform[4] - b.transform[4]);
        let line = '';
        let lastEnd: number | null = null;
        for (const it of row.items) {
          const x = it.transform[4];
          const fontSize = Math.abs(it.transform[0]) || 10;
          if (lastEnd !== null) {
            const gap = x - lastEnd;
            line += gap > fontSize * 0.9 ? '   ' : gap > fontSize * 0.15 ? ' ' : '';
          }
          line += it.str;
          lastEnd = x + it.width;
        }
        out.push(line.replace(/\s+$/, ''));
      }
      page.cleanup();
    }
  } finally {
    await task.destroy();
  }
  return out;
}

// --- Auswertung --------------------------------------------------------------------

/** „1.234,56“, „1234,56“, „1,234.56“, „35.000“, „2,5“ → Zahl (deutsche Schreibweise hat Vorrang); sonst null. */
export function parseAmount(raw: string): number | null {
  let s = raw.replace(/\s|€|EUR/gi, '');
  if (!/^-?[\d.,]*\d[\d.,]*$/.test(s)) return null;
  const comma = s.lastIndexOf(',');
  const dot = s.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) {
    s = comma > dot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (comma >= 0) {
    s = s.replace(',', '.');
  } else if (dot >= 0 && /^-?\d{1,3}(?:\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, ''); // „35.000“ = Tausenderpunkt
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const MONEY = /^-?(?:\d{1,3}(?:[.\s]\d{3})+|\d+)(?:,\d{2,4})?\s*(?:€|EUR)?$|^-?(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2}\s*(?:€|EUR)?$/i;
const UNIT = /^(?:stk\.?|st\.?|stück|stck\.?|pcs\.?|pc\.?|psch\.?|pauschal|pausch\.?|lfm\.?|m|mm|m²|m2|qm|kg|g|t|l|h|std\.?|stunden?|satz|set|paar|pa|rolle|ve|pak\.?|karton|lot)$/i;
/** Messwert-Einheiten technischer Spalten (keine Bestellmengen). */
const MEASURE = /^(?:mm|cm|µm|km|kg|g|t|ml|w|kw|v|nm|bar|°|mm²|m³)$/i;
const STOP = /^(?:zwischen)?summe|^gesamt|^netto|^nettobetrag|^mwst|^ust\.?|^umsatzsteuer|^zzgl|^brutto|^endbetrag|^übertrag|^seite\s+\d|^zahlungs|^liefer(?:zeit|bedingung)|^bankverbindung|^iban|^gültig|^∑|^unverbindliche\s+preis|^gesamtnachlass|^rabatt\b|^angebotssumme/i;

function isoDate(d: string, m: string, y: string): string | null {
  const year = y.length === 2 ? 2000 + Number(y) : Number(y);
  const month = Number(m);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000 || year > 2100) return null;
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

const DATE = /\b(\d{1,2})\.(\d{1,2})\.(\d{4}|\d{2})\b/;

function findQuoteNumber(lines: string[]): string | null {
  const patterns = [
    /\bAngebots?[\s-]*(?:Nr\.?|Nummer|No\.?|#)\s*[:.]?\s*([A-Z0-9][\w\-/.]*\d[\w\-/]*)/i,
    /\b(?:Quotation|Quote|Offer)\s*(?:No\.?|Number|#)\s*[:.]?\s*([A-Z0-9][\w\-/.]*\d[\w\-/]*)/i,
    /^\s*Angebot\s+(?:Nr\.?\s*)?([A-Z]{0,4}[-\s]?\d[\w\-/]*)\s*$/i,
    /^\s*Angebot\s+([A-Z]{1,4}[-/]?\d[\w\-/]*)\b/i,
  ];
  for (const re of patterns) {
    for (const l of lines) {
      const m = re.exec(l);
      if (m) return m[1].replace(/[.:]$/, '');
    }
  }
  // Spaltenkopf „Angebot-Nr.“ und Wert in der nächsten Zeile an gleicher Stelle
  for (let i = 0; i < lines.length - 1; i++) {
    const idx = lines[i].search(/Angebots?[\s-]*(?:Nr|Nummer)/i);
    if (idx < 0) continue;
    const below = lines[i + 1].slice(Math.max(0, idx - 2)).trim().split(/\s{2,}/)[0];
    if (below && /\d/.test(below) && !DATE.test(below)) return below;
  }
  return null;
}

function findQuoteDate(lines: string[]): string | null {
  for (const l of lines) {
    if (!/datum|date|vom\b/i.test(l)) continue;
    const m = DATE.exec(l);
    if (m) return isoDate(m[1], m[2], m[3]);
  }
  for (const l of lines.slice(0, 40)) {
    const m = DATE.exec(l);
    if (m) {
      const iso = isoDate(m[1], m[2], m[3]);
      if (iso) return iso;
    }
  }
  return null;
}

function findNetTotal(lines: string[]): number | null {
  for (const l of lines) {
    if (!/(?:netto|nettobetrag|summe\s*netto|zwischensumme|gesamt\s*netto|warenwert|net total|subtotal|gesamtpreis\s+inkl\.?\s+rabatt|angebotssumme)/i.test(l)) continue;
    if (/brutto|mwst|ust\.?\s|umsatzsteuer/i.test(l) && !/netto/i.test(l)) continue;
    const tokens = l.trim().split(/\s{2,}|\s(?=-?\d)/);
    for (let i = tokens.length - 1; i >= 0; i--) {
      const t = tokens[i].trim();
      if (MONEY.test(t)) {
        const n = parseAmount(t);
        if (n !== null && n > 0) return n;
      }
    }
  }
  return null;
}

const close = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.02, Math.abs(b) * 0.005);

/** Versucht eine Tabellenzeile als Position zu lesen: … Menge [Einheit] Einzelpreis [Rabatt] Gesamtpreis. */
function parsePositionLine(line: string): { line: ParsedQuoteLine; mismatch: { lineTotal: number; quoted: number } | null } | null {
  const cols = line.trim().split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
  // Spalten, die nur durch ein Leerzeichen getrennt sind, am Zeilenende aufsplitten („2 Stk“, „17.500,00 €“).
  const tokens: string[] = [];
  for (const c of cols) {
    const parts = c.split(/\s+(?=-?\d[\d.,]*\s*(?:€|EUR)?$)|(?<=\d)\s+(?=[A-Za-zäöüÄÖÜ²]{1,8}\.?$)/);
    tokens.push(...parts.map((p) => p.trim()).filter(Boolean));
  }
  if (tokens.length < 4) return null;
  // Beträge von rechts einsammeln. Rabatte (%), Einheiten und kurze Textspalten wie
  // „ca. 2 Wochen“ (Lieferzeit) zwischen den Beträgen werden übersprungen.
  const amounts: { i: number; v: number }[] = [];
  let skippedText = 0;
  for (let i = tokens.length - 1; i >= 0 && amounts.length < 4; i--) {
    const t = tokens[i];
    if (/%$/.test(t)) continue; // Rabatt
    if (!MONEY.test(t)) {
      if (UNIT.test(t) || /^(?:€|EUR)$/i.test(t)) continue;
      if (amounts.length >= 2) break;
      // Am Zeilenende nur kurze Textspalten zulassen, keinen Fließtext.
      if (amounts.length === 0 || ++skippedText > 3 || t.length > 20) return null;
      // Zahl direkt davor gehört zur Textspalte („2 Wochen“, „3 Tage“), ist also kein Preis.
      if (i > 0 && /^\d+$/.test(tokens[i - 1])) i--;
      continue;
    }
    const v = parseAmount(t);
    if (v === null) return null;
    amounts.push({ i, v });
  }
  if (amounts.length < 2) return null;
  const total = amounts[0];
  // Einzelpreis und Menge suchen, die zusammen (ggf. mit Rabatt) den Gesamtpreis ergeben.
  // Der Preis nächst am Gesamtpreis gewinnt (rabattierter Preis vor Listenpreis). Die Menge ist die
  // nächste Zahl links vom Preis; übersprungen werden nur Messwert-Spalten („40 kg“, „1300 mm“,
  // „±0.03mm“), Listenpreise und Rabatte. Passt die erste echte Mengen-Zahl nicht, wird die Zeile
  // verworfen, statt Zahlen aus der Bezeichnung zu nehmen.
  const quantityFor = (price: { i: number; v: number }, factor: number): { qtyIdx: number; quantity: number } | null => {
    for (let i = price.i - 1; i >= 0; i--) {
      const t = tokens[i];
      if (/%$/.test(t) || (MONEY.test(t) && /€|EUR/i.test(t)) || MEASURE.test(t) || UNIT.test(t) || /^[±~]\s*\d/.test(t)) continue;
      const inline = /^(\d+(?:[.,]\d+)?)\s*([A-Za-zäöüµ°²³]{1,8}\.?)?$/.exec(t);
      if (!inline) return null;
      const next = tokens[i + 1];
      // Zahl mit Messeinheit: Menge, falls die Rechnung aufgeht, sonst technische Spalte.
      const measured = (inline[2] && MEASURE.test(inline[2])) || (!inline[2] && i + 1 < price.i && next !== undefined && MEASURE.test(next));
      const q = parseAmount(inline[1]);
      if (q && q > 0 && close(q * price.v * factor, total.v)) return { qtyIdx: i, quantity: q };
      if (!measured) return null;
    }
    return null;
  };
  let found: { price: { i: number; v: number }; factor: number; qtyIdx: number; quantity: number } | null = null;
  for (const price of amounts.slice(1, 3)) {
    const discount = tokens.slice(price.i + 1, total.i).find((t) => /%$/.test(t));
    const factor = discount ? 1 - (parseAmount(discount.replace('%', '')) ?? 0) / 100 : 1;
    const q = quantityFor(price, factor);
    if (q) {
      found = { price, factor, ...q };
      break;
    }
  }
  // Preis pro 100 Stück o. ä. und andere Formen lassen wir lieber weg.
  if (!found || found.qtyIdx < 1) return null;
  const { price, factor, qtyIdx, quantity } = found;
  const after = tokens[qtyIdx + 1];
  const inline = /^\d+(?:[.,]\d+)?\s*([A-Za-zäöü²]{1,8}\.?)$/.exec(tokens[qtyIdx])?.[1];
  const unit = inline && UNIT.test(inline) ? inline : after && UNIT.test(after) && qtyIdx + 1 < price.i ? after : null;
  // Bestellungen rechnen mit Cent-Beträgen: Einzelpreis (ggf. nach Rabatt) auf 2 Stellen runden
  // und prüfen, ob Menge × Einzelpreis dann noch den Gesamtpreis des Angebots ergibt.
  const unitPrice = Math.round(price.v * factor * 100) / 100;
  const lineTotal = Math.round(quantity * unitPrice * 100) / 100;
  const mismatch = Math.abs(lineTotal - total.v) >= 0.005 ? { lineTotal, quoted: total.v } : null;
  let head = tokens.slice(0, qtyIdx);
  let position: number | null = null;
  if (head.length && /^\d{1,4}(?:\.\d{1,3})?\.?$/.test(head[0])) {
    position = Number.parseInt(head[0], 10);
    head = head.slice(1);
  }
  let partNumber: string | null = null;
  if (head.length >= 2 && /^[A-Z0-9][\w\-./]*\d[\w\-./]*$/i.test(head[0]) && !/\s/.test(head[0])) {
    partNumber = head[0];
    head = head.slice(1);
  } else if (head.length >= 2 && /^(?:tba|tbd|n\.?\s?a\.?|k\.?\s?a\.?|-+|–)$/i.test(head[0])) {
    // Platzhalter in der Artikelnummer-Spalte („to be announced“ o. ä.): keine Artikelnummer
    head = head.slice(1);
  }
  const description = head.join(' ').replace(/\s+/g, ' ').trim();
  if (!description || /^(?:pos|menge|anzahl|einzelpreis|gesamt)/i.test(description)) return null;
  return { line: { position, part_number: partNumber, description, long_text: null, quantity, unit, unit_price_net: unitPrice, total_net: lineTotal }, mismatch };
}

const eurText = (v: number) => `${v.toFixed(2).replace('.', ',')} €`;

/** Wertet die Textzeilen eines Angebots aus. */
export function parseQuoteText(lines: string[]): ParsedQuote {
  const warnings: string[] = [];
  const text = lines.join('\n');
  if (text.replace(/\s/g, '').length < 20) {
    return {
      quote_number: null, quote_date: null, lines: [], net_total: null,
      warnings: ['Das PDF enthält keinen lesbaren Text (vermutlich ein Scan). Bitte die Positionen von Hand erfassen.'],
    };
  }
  const items: ParsedQuoteLine[] = [];
  let current: ParsedQuoteLine | null = null;
  let detail: string[] = [];
  const flush = () => {
    if (current && detail.length) current.long_text = detail.slice(0, 12).join('\n');
    detail = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const parsed = parsePositionLine(line);
    if (parsed) {
      flush();
      const pos = parsed.line;
      current = pos;
      items.push(pos);
      if (parsed.mismatch) {
        warnings.push(`Position ${pos.position ?? items.length} („${pos.description}“): ${String(pos.quantity).replace('.', ',')} × ${eurText(pos.unit_price_net)} ergibt ${eurText(parsed.mismatch.lineTotal)}, das Angebot nennt ${eurText(parsed.mismatch.quoted)} – Rundungsdifferenz (Rabatt oder Preis mit mehr als 2 Nachkommastellen), bitte Preis prüfen.`);
      }
      continue;
    }
    if (!current) continue;
    if (STOP.test(line) || /^pos\.?\s/i.test(line)) {
      flush();
      current = null;
      continue;
    }
    // Zeile endet mit einem Betrag, ist aber keine Position (z. B. Listenpreis-Summe): Tabelle zu Ende.
    if (MONEY.test(line.split(/\s{2,}/).pop()!.trim()) && /€|EUR/i.test(line)) {
      flush();
      current = null;
      continue;
    }
    // Folgezeilen ohne Beträge gehören als Langtext zur letzten Position.
    if (!/\d{1,3}(?:\.\d{3})*,\d{2}\s*(?:€|EUR)?$/.test(line) && line.length <= 160) detail.push(line.replace(/\s{2,}/g, ' '));
  }
  flush();

  const netTotal = findNetTotal(lines);
  const sum = Math.round(items.reduce((s, i) => s + i.total_net, 0) * 100) / 100;
  if (!items.length) warnings.push('Keine Positionen erkannt. Bitte die Positionen von Hand erfassen.');
  else if (netTotal !== null && !close(sum, netTotal)) {
    warnings.push(`Die erkannten Positionen ergeben ${sum.toFixed(2).replace('.', ',')} €, das Angebot nennt ${netTotal.toFixed(2).replace('.', ',')} € netto – bitte Positionen prüfen (Rabatte, Fracht, optionale Positionen?).`);
  }
  const quoteNumber = findQuoteNumber(lines);
  if (!quoteNumber) warnings.push('Angebotsnummer nicht gefunden.');
  return { quote_number: quoteNumber, quote_date: findQuoteDate(lines), lines: items, net_total: netTotal, warnings };
}

/** Sucht den Lieferanten, dessen Name im Angebot vorkommt (längster Treffer gewinnt). */
export function matchSupplier<T extends { id: number; name: string }>(lines: string[], suppliers: T[]): T | null {
  const hay = lines.slice(0, 60).join(' ').toLowerCase().replace(/\s+/g, ' ');
  const core = (n: string) =>
    n.toLowerCase().replace(/\b(gmbh|ag|kg|ug|co\.?|ohg|e\.?k\.?|mbh|haftungsbeschränkt|&)\b/g, ' ').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim();
  let best: T | null = null;
  let bestLen = 0;
  for (const s of suppliers) {
    const c = core(s.name);
    if (c.length < 4) continue;
    if (hay.includes(s.name.toLowerCase()) || hay.includes(c)) {
      if (c.length > bestLen) { best = s; bestLen = c.length; }
    }
  }
  return best;
}
