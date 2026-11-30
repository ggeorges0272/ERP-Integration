import { describe, expect, it, beforeEach } from 'vitest';
import { openDatabase, DB, setSetting } from '../src/core/db';
import { createSupplier } from '../src/core/masterdata';
import { createOrder, getOrder, placeOrder } from '../src/core/purchasing';
import { buildEml, buildOrderMail, parseAddresses, MailMessage, SmtpConfig } from '../src/core/mail';
import { ErpService } from '../src/core/service';

let db: DB;
beforeEach(() => {
  db = openDatabase(':memory:');
  setSetting(db, 'company_name', 'robotegg GmbH');
  setSetting(db, 'company_email', 'info@robo-tegg.de');
  setSetting(db, 'order_buyer_name', 'Georg Georges');
});

function placed(extra: Record<string, unknown> = {}) {
  const s = createSupplier(db, { name: 'Vinyas GmbH', email: 'info@vinyas.de' });
  db.prepare(`UPDATE suppliers SET sevdesk_id = '55' WHERE id = ?`).run(s.id);
  db.prepare(`INSERT INTO contacts (sevdesk_id, name, is_person, parent_sevdesk_id, email) VALUES ('56', 'Max Muster', 1, '55', 'max@vinyas.de')`).run();
  const o = createOrder(db, { supplier_id: s.id, lines: [{ description: 'Vorrichtung', quantity: 1, unit_price_net: 100 }], ...extra });
  return placeOrder(db, o.id, '2026-11-30');
}

describe('Bestell-Mail', () => {
  it('füllt die Vorlage und nimmt die Adresse des Ansprechpartners', () => {
    const o = placed({ contact_person: 'Herrn Max Muster', quote_number: 'A-77', quote_date: '2026-11-20' });
    const m = buildOrderMail(db, o.id);
    expect(m.to).toBe('max@vinyas.de');
    expect(m.subject).toBe(`Bestellung ${o.number}`);
    expect(m.body).toContain('Sehr geehrter Herr Max Muster,');
    expect(m.body).toContain(`unsere Bestellung ${o.number} zu Ihrem Angebot A-77 vom 20.11.2026.`);
    expect(m.body).toMatch(/Georg Georges\nrobotegg GmbH\n$/);
    expect(m.attachmentName).toBe(`Bestellung_${o.number}.pdf`);
  });

  it('nimmt sonst die Lieferantenadresse und eine eigene Vorlage', () => {
    setSetting(db, 'order_mail_subject', '{firma}: Bestellung {bestellnummer} ({lieferant})');
    const o = placed();
    const m = buildOrderMail(db, o.id);
    expect(m.to).toBe('info@vinyas.de');
    expect(m.subject).toBe(`robotegg GmbH: Bestellung ${o.number} (Vinyas GmbH)`);
    expect(m.body.startsWith('Sehr geehrte Damen und Herren,')).toBe(true);
  });

  it('versendet keine Entwürfe und prüft Adressen', () => {
    const s = createSupplier(db, { name: 'X' });
    const d = createOrder(db, { supplier_id: s.id, lines: [{ description: 'x', quantity: 1, unit_price_net: 1 }] });
    expect(() => buildOrderMail(db, d.id)).toThrow(/zuerst auslösen/);
    expect(parseAddresses('a@b.de; c@d.de, e@f.de', 'An')).toEqual(['a@b.de', 'c@d.de', 'e@f.de']);
    expect(() => parseAddresses('a@b.de; kaputt', 'Cc')).toThrow(/Cc: „kaputt“/);
  });

  it('baut einen .eml-Entwurf mit Anhang, den Mailprogramme als neue Nachricht öffnen', () => {
    const msg: MailMessage = {
      from: 'info@robo-tegg.de', to: ['max@vinyas.de'], cc: ['chef@robo-tegg.de'], bcc: [],
      subject: 'Bestellung B-2026-2086 – Vorrichtung', text: 'Grüße\nGeorg',
      attachments: [{ filename: 'Bestellung_B-2026-2086.pdf', content: Buffer.from('%PDF-1.4'), contentType: 'application/pdf' }],
    };
    const eml = buildEml(msg, new Date('2026-11-30T12:00:00Z'));
    expect(eml).toContain('X-Unsent: 1\r\n');
    expect(eml).toContain('To: max@vinyas.de\r\n');
    expect(eml).toContain('Cc: chef@robo-tegg.de\r\n');
    expect(eml).toContain(`Subject: =?UTF-8?B?${Buffer.from(msg.subject).toString('base64')}?=`);
    expect(eml).toContain('Content-Disposition: attachment; filename="Bestellung_B-2026-2086.pdf"');
    expect(eml).toContain(Buffer.from('%PDF-1.4').toString('base64'));
    expect(eml).toContain(Buffer.from('Grüße\r\nGeorg').toString('base64'));
    const boundary = /boundary="([^"]+)"/.exec(eml)![1];
    expect(eml.trimEnd().endsWith(`--${boundary}--`)).toBe(true);
  });

  it('sendet per SMTP mit PDF-Anhang und vermerkt den Versand', async () => {
    const sent: { config: SmtpConfig; message: MailMessage }[] = [];
    const svc = new ErpService(db, { get: () => undefined, set: () => {} }, undefined, {
      smtpPassword: { get: () => 'geheim', set: () => {} },
      mailer: async (config, message) => (sent.push({ config, message }), { messageId: '1' }),
    });
    const o = placed();
    const input = { to: 'info@vinyas.de', cc: '', subject: 'Bestellung', body: 'Hallo' };
    await expect(svc.sendOrderMail(o.id, input)).rejects.toThrow(/SMTP-Server/);
    setSetting(db, 'smtp_host', 'smtp.example.de');
    setSetting(db, 'mail_bcc_self', '1');
    // Lehnt der Server den Lieferanten ab (nur die Bcc-Kopie geht durch), gilt die Bestellung nicht als versendet.
    const svc2 = new ErpService(db, { get: () => undefined, set: () => {} }, undefined, {
      smtpPassword: { get: () => 'geheim', set: () => {} },
      mailer: async () => ({ messageId: '2', rejected: ['INFO@vinyas.de'] }),
    });
    await expect(svc2.sendOrderMail(o.id, input)).rejects.toThrow(/info@vinyas.de abgelehnt/);
    expect(getOrder(db, o.id).mailed_at).toBeNull();

    await svc.sendOrderMail(o.id, input);
    expect(sent[0].config).toEqual({ host: 'smtp.example.de', port: 587, secure: false, user: 'info@robo-tegg.de', password: 'geheim' });
    expect(sent[0].message).toMatchObject({ from: 'info@robo-tegg.de', to: ['info@vinyas.de'], bcc: ['info@robo-tegg.de'] });
    expect(sent[0].message.attachments[0].content.subarray(0, 4).toString()).toBe('%PDF');
    expect(getOrder(db, o.id)).toMatchObject({ mail_method: 'smtp', mailed_to: 'info@vinyas.de' });

    const draft = await svc.orderMailEml(o.id, { ...input, to: 'max@vinyas.de' });
    expect(draft.fileName).toBe(`Bestellung_${o.number}.eml`);
    expect(getOrder(db, o.id)).toMatchObject({ mail_method: 'draft', mailed_to: 'max@vinyas.de' });
    expect(svc.orderMail(o.id).mode).toBe('draft');
  });
});
