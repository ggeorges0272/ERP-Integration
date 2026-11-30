// Bestellung per E-Mail: Mail aus Vorlage zusammenstellen, als Entwurf (.eml) fürs eigene Mailprogramm
// erzeugen oder direkt per SMTP senden, und den Versand an der Bestellung vermerken.
import { randomBytes } from 'node:crypto';
import { DB, getSetting, logEvent } from './db';
import { getOrder, OrderDetail } from './purchasing';

export type MailMode = 'draft' | 'smtp';

export const DEFAULT_ORDER_MAIL_SUBJECT = 'Bestellung {bestellnummer}';
export const DEFAULT_ORDER_MAIL_BODY = `{anrede}

anbei erhalten Sie unsere Bestellung {bestellnummer}{angebot_satz}.

Bitte senden Sie uns eine Auftragsbestätigung mit verbindlichem Liefertermin.

Mit freundlichen Grüßen
{besteller}
{firma}`;

export interface OrderMail {
  to: string;
  cc: string;
  subject: string;
  body: string;
  attachmentName: string;
}

export interface MailMessage {
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  attachments: { filename: string; content: Buffer; contentType: string }[];
}

export interface SmtpConfig {
  host: string;
  port: number;
  /** true = SSL/TLS ab Verbindungsbeginn (meist Port 465), false = STARTTLS (meist 587). */
  secure: boolean;
  user: string;
  password: string;
}

/** Versandweg, damit Tests ohne Mailserver auskommen. */
/** rejected: Adressen, die der SMTP-Server abgelehnt hat (nodemailer meldet Erfolg, sobald eine Adresse angenommen wurde). */
export type Mailer = (config: SmtpConfig, message: MailMessage) => Promise<{ messageId?: string; rejected?: string[] }>;

/** Wirft, wenn der Server eine Empfänger-Adresse (An/Cc) abgelehnt hat – dann gilt die Bestellung nicht als versendet. */
export function assertDelivered(message: MailMessage, rejected: string[] = []): void {
  const lower = new Set(rejected.map((a) => a.toLowerCase()));
  const failed = [...message.to, ...message.cc].filter((a) => lower.has(a.toLowerCase()));
  if (failed.length) {
    throw new Error(`Der Mailserver hat ${failed.join(', ')} abgelehnt – die Bestellung wurde nicht als versendet vermerkt. Bitte Adresse prüfen.`);
  }
}

const EMAIL = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;

/** Zerlegt „a@x.de; b@y.de“ in einzelne Adressen und prüft sie. */
export function parseAddresses(value: string | null | undefined, label: string): string[] {
  const list = (value ?? '')
    .split(/[;,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const a of list) if (!EMAIL.test(a)) throw new Error(`${label}: „${a}“ ist keine gültige E-Mail-Adresse`);
  return list;
}

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? values[k] : m));
}

/** E-Mail-Adresse des Ansprechpartners (Person beim Lieferanten in SevDesk), sonst die des Lieferanten. */
function recipientOf(db: DB, order: OrderDetail): string {
  if (order.contact_person && order.supplier.sevdesk_id) {
    const name = order.contact_person.replace(/^(Herrn?|Frau)\s+/i, '').trim();
    const person = db
      .prepare(
        `SELECT email FROM contacts WHERE parent_sevdesk_id = ? AND is_person = 1 AND deleted_in_sevdesk = 0
           AND email IS NOT NULL AND email != '' AND (name = ? OR name = ?) LIMIT 1`,
      )
      .get(order.supplier.sevdesk_id, order.contact_person, name) as { email: string } | undefined;
    if (person) return person.email;
  }
  return order.supplier.email ?? '';
}

function salutation(contactPerson: string | null): string {
  const p = contactPerson?.trim();
  if (!p) return 'Sehr geehrte Damen und Herren,';
  if (/^Frau\s/i.test(p)) return `Sehr geehrte ${p},`;
  if (/^Herrn?\s/i.test(p)) return `Sehr geehrter ${p.replace(/^Herrn\s/i, 'Herr ')},`;
  return `Guten Tag ${p},`;
}

export function orderPdfName(number: string): string {
  return `Bestellung_${number.replace(/[^\w.-]+/g, '_')}.pdf`;
}

/** Vorschlag für die Bestell-Mail aus der Vorlage in den Einstellungen. */
export function buildOrderMail(db: DB, orderId: number): OrderMail {
  const order = getOrder(db, orderId);
  if (order.status === 'draft') throw new Error('Bitte die Bestellung zuerst auslösen – erst dann gibt es die Bestellnummer');
  if (order.status === 'cancelled') throw new Error('Stornierte Bestellungen werden nicht versendet');
  const s = (k: string) => getSetting(db, k) || '';
  const quote = [order.quote_number, order.quote_date ? `vom ${order.quote_date.split('-').reverse().join('.')}` : '']
    .filter(Boolean)
    .join(' ');
  const values: Record<string, string> = {
    bestellnummer: order.number,
    anrede: salutation(order.contact_person),
    ansprechpartner: order.contact_person ?? '',
    angebot: quote,
    angebot_satz: quote ? ` zu Ihrem Angebot ${quote}` : '',
    lieferant: order.supplier.name,
    firma: s('company_name'),
    besteller: s('order_buyer_name') || s('company_owner'),
    liefertermin: order.delivery_time || (order.expected_date ? order.expected_date.split('-').reverse().join('.') : ''),
  };
  return {
    to: recipientOf(db, order),
    cc: '',
    subject: fill(s('order_mail_subject') || DEFAULT_ORDER_MAIL_SUBJECT, values),
    // Leere Zeilen aus nicht belegten Platzhaltern (z. B. ohne Besteller) entfernen.
    body: fill(s('order_mail_body') || DEFAULT_ORDER_MAIL_BODY, values).replace(/\n{3,}/g, '\n\n').trim() + '\n',
    attachmentName: orderPdfName(order.number),
  };
}

/** Absenderadresse: eigene Einstellung, sonst E-Mail der Firma. */
export function senderAddress(db: DB): string {
  const from = getSetting(db, 'mail_from') || getSetting(db, 'company_email') || '';
  if (!from) throw new Error('Bitte in den Einstellungen eine Absender-E-Mail hinterlegen');
  parseAddresses(from, 'Absender');
  return from;
}

export function composeMessage(db: DB, mail: Pick<OrderMail, 'to' | 'cc' | 'subject' | 'body'>, pdf: Buffer, attachmentName: string): MailMessage {
  const to = parseAddresses(mail.to, 'An');
  if (!to.length) throw new Error('Bitte einen Empfänger angeben');
  if (!mail.subject?.trim()) throw new Error('Bitte einen Betreff angeben');
  const from = senderAddress(db);
  return {
    from,
    to,
    cc: parseAddresses(mail.cc, 'Cc'),
    bcc: getSetting(db, 'mail_bcc_self') === '1' ? [from] : [],
    subject: mail.subject.trim(),
    text: mail.body ?? '',
    attachments: [{ filename: attachmentName, content: pdf, contentType: 'application/pdf' }],
  };
}

// --- .eml-Entwurf --------------------------------------------------------------

/** RFC 2047 für Kopfzeilen mit Umlauten. */
function encodeHeader(value: string): string {
  return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function base64Lines(data: Buffer): string {
  return (data.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n');
}

/**
 * Baut eine .eml-Datei mit „X-Unsent: 1“: Outlook, Thunderbird und Apple Mail öffnen sie als neue,
 * noch nicht gesendete Nachricht mit Anhang – zum Prüfen und Absenden im eigenen Mailprogramm.
 */
export function buildEml(message: MailMessage, now = new Date()): string {
  const boundary = `----=_ERP_${randomBytes(12).toString('hex')}`;
  const head = [
    `From: ${message.from}`,
    `To: ${message.to.join(', ')}`,
    message.cc.length ? `Cc: ${message.cc.join(', ')}` : null,
    message.bcc.length ? `Bcc: ${message.bcc.join(', ')}` : null,
    `Subject: ${encodeHeader(message.subject)}`,
    `Date: ${now.toUTCString().replace('GMT', '+0000')}`,
    'X-Unsent: 1',
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ].filter((l): l is string => l !== null);
  const parts = [
    [
      `--${boundary}`,
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      base64Lines(Buffer.from(message.text.replace(/\r?\n/g, '\r\n'), 'utf8')),
    ].join('\r\n'),
    ...message.attachments.map((a) =>
      [
        `--${boundary}`,
        `Content-Type: ${a.contentType}; name="${encodeHeader(a.filename)}"`,
        'Content-Transfer-Encoding: base64',
        `Content-Disposition: attachment; filename="${encodeHeader(a.filename)}"`,
        '',
        base64Lines(a.content),
      ].join('\r\n'),
    ),
  ];
  return `${head.join('\r\n')}\r\n\r\n${parts.join('\r\n')}\r\n--${boundary}--\r\n`;
}

// --- SMTP ------------------------------------------------------------------------

export function smtpConfig(db: DB, password: string | undefined): SmtpConfig {
  const host = getSetting(db, 'smtp_host') || '';
  if (!host) throw new Error('Bitte in den Einstellungen den SMTP-Server eintragen');
  const port = Number(getSetting(db, 'smtp_port') || '587');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SMTP-Port ungültig');
  return {
    host,
    port,
    secure: getSetting(db, 'smtp_security') === 'ssl',
    user: getSetting(db, 'smtp_user') || senderAddress(db),
    password: password ?? '',
  };
}

/** Versand über nodemailer (erst bei Bedarf geladen). */
export const nodemailerMailer: Mailer = async (config, message) => {
  const nodemailer = await import('nodemailer');
  const transport = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    requireTLS: !config.secure,
    auth: config.user ? { user: config.user, pass: config.password } : undefined,
  });
  const info = await transport.sendMail({
    from: message.from,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    text: message.text,
    attachments: message.attachments,
  });
  const rejected = (info.rejected ?? []).map((r: string | { address: string }) => (typeof r === 'string' ? r : r.address));
  return { messageId: info.messageId, rejected };
};

/** Vermerkt den Versand an der Bestellung (gesendet bzw. als Entwurf geöffnet). */
export function markOrderMailed(db: DB, orderId: number, mode: MailMode, to: string[]): void {
  const order = getOrder(db, orderId);
  db.prepare(
    `UPDATE purchase_orders SET mailed_at = datetime('now'), mailed_to = ?, mail_method = ?, updated_at = datetime('now') WHERE id = ?`,
  ).run(to.join(', '), mode, orderId);
  logEvent(
    db,
    'order.mailed',
    mode === 'smtp' ? `Bestellung ${order.number} an ${to.join(', ')} gesendet` : `Mail-Entwurf zu ${order.number} erstellt`,
    { id: orderId, mode },
  );
}
