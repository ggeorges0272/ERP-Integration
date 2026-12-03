import { describe, expect, it, beforeEach } from 'vitest';
import { openDatabase, DB } from '../src/core/db';
import { createArticle, getArticle } from '../src/core/masterdata';
import { createProject } from '../src/core/projects';
import {
  cancelDeliveryNote,
  createDeliveryNote,
  deleteDeliveryDraft,
  deliveryDefaults,
  getDeliveryNote,
  issueDeliveryNote,
  listDeliveryNotes,
  setNextDeliveryNumber,
  sourcePositions,
  updateDeliveryNote,
} from '../src/core/deliveryNotes';
import { SevdeskConnector } from '../src/core/accounting';
import { renderDeliveryNotePdf } from '../src/core/pdf';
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

function customer(name = 'Eisenwerk Bassum GmbH') {
  return Number(
    db.prepare(`INSERT INTO contacts (sevdesk_id, name, customer_number, category_id, street, zip, city, country)
                VALUES (?, ?, 'K-1001', '3', 'Hauptstr. 1', '27211', 'Bassum', 'Deutschland')`).run(String(Math.random()), name).lastInsertRowid,
  );
}

function stockArticle(sevdeskId: string, stock = 10) {
  const a = createArticle(db, { name: 'Spannelement', part_number: 'SP-1' });
  db.prepare('UPDATE articles SET sevdesk_id = ?, is_stock_item = 1, stock_enabled = 1, stock = ? WHERE id = ?').run(sevdeskId, stock, a.id);
  return a.id;
}

describe('Lieferscheine', () => {
  it('legt Entwürfe an, vergibt beim Ausstellen fortlaufende Nummern und bucht den Lagerabgang', () => {
    const c = customer();
    const art = stockArticle('500');
    setNextDeliveryNumber(db, 120, new Date('2026-06-01'));
    const draft = createDeliveryNote(db, {
      customer_contact_id: c,
      customer_reference: 'PO 4711',
      lines: [{ article_id: art, quantity: 3 }, { description: 'Montageanleitung', quantity: 1, unit: 'Stk.' }],
    });
    expect(draft.number).toBe(`Entwurf-${draft.id}`);
    expect(draft.lines[0]).toMatchObject({ description: 'Spannelement', part_number: 'SP-1', quantity: 3 });

    const other = createDeliveryNote(db, { customer_contact_id: c, lines: [{ description: 'x', quantity: 1 }] });
    deleteDeliveryDraft(db, other.id);

    const issued = issueDeliveryNote(db, draft.id, '2026-12-01');
    expect(issued).toMatchObject({ status: 'issued', number: 'LS-2026-0120', note_date: '2026-12-01' });
    expect(getArticle(db, art).stock).toBe(7);
    expect(db.prepare(`SELECT payload FROM sync_outbox WHERE type = 'stock_delta'`).all()).toHaveLength(1);
    expect(() => updateDeliveryNote(db, draft.id, { customer_contact_id: c, lines: [{ description: 'y', quantity: 1 }] })).toThrow(/Entwürfe/);
    expect(() => issueDeliveryNote(db, draft.id)).toThrow(/bereits/);

    const second = issueDeliveryNote(db, createDeliveryNote(db, { customer_contact_id: c, lines: [{ description: 'z', quantity: 2 }] }).id, '2026-12-02');
    expect(second.number).toBe('LS-2026-0121');

    cancelDeliveryNote(db, draft.id);
    expect(getArticle(db, art).stock).toBe(10);
    expect(getDeliveryNote(db, draft.id).status).toBe('cancelled');
    expect(listDeliveryNotes(db).map((n) => n.number)).toEqual(['LS-2026-0121', 'LS-2026-0120']);
  });

  it('bucht beim Stornieren genau den gebuchten Abgang zurück, auch wenn sich die Lagerführung geändert hat', () => {
    const c = customer();
    const tracked = stockArticle('501', 10);
    const untracked = stockArticle('502', 5);
    db.prepare('UPDATE articles SET is_stock_item = 0 WHERE id = ?').run(untracked);
    const n = issueDeliveryNote(db, createDeliveryNote(db, { customer_contact_id: c, lines: [{ article_id: tracked, quantity: 3 }, { article_id: untracked, quantity: 2 }] }).id);
    expect(getArticle(db, tracked).stock).toBe(7);
    db.prepare('UPDATE articles SET is_stock_item = 0 WHERE id = ?').run(tracked);
    db.prepare('UPDATE articles SET is_stock_item = 1 WHERE id = ?').run(untracked);
    cancelDeliveryNote(db, n.id);
    expect(getArticle(db, tracked).stock).toBe(10);
    expect(getArticle(db, untracked).stock).toBe(5);
  });

  it('prüft Kunde, Projekt und Positionen', () => {
    const a = customer();
    const b = customer('Andere AG');
    const p = createProject(db, { name: 'Bassum', customer_contact_id: a });
    expect(() => createDeliveryNote(db, { customer_contact_id: b, project_id: p.id, lines: [{ description: 'x', quantity: 1 }] })).toThrow(/anderen Kunden/);
    expect(() => createDeliveryNote(db, { customer_contact_id: a, lines: [] })).toThrow(/mindestens eine/);
    expect(() => createDeliveryNote(db, { customer_contact_id: a, lines: [{ description: 'x', quantity: 0 }] })).toThrow(/Menge/);
    expect(() => createDeliveryNote(db, { customer_contact_id: 999, lines: [{ description: 'x', quantity: 1 }] })).toThrow(/Kunde/);
    const n = createDeliveryNote(db, { customer_contact_id: a, project_id: p.id, lines: [{ description: 'x', quantity: 1 }] });
    expect(listDeliveryNotes(db, { project_id: p.id })[0]).toMatchObject({ id: n.id, project_number: p.number, customer_name: 'Eisenwerk Bassum GmbH', line_count: 1 });
    expect(deliveryDefaults(db, a).delivery_address).toBe('Eisenwerk Bassum GmbH\nHauptstr. 1\n27211 Bassum');
  });

  it('übernimmt Positionen der Auftragsbestätigung mit offener Restmenge', async () => {
    const c = customer();
    const art = stockArticle('500', 100);
    fake.salesOrderPositions.push(
      { id: '91', order: { id: '10' }, positionNumber: 1, name: 'Vorrichtung Typ IV', text: '<p>Grundplatte S355</p><ul><li>gefräst</li></ul>', quantity: '2', unity: { id: '1', name: 'Stk' } },
      { id: '90', order: { id: '10' }, positionNumber: 0, name: 'Spannelement', quantity: '20', part: { id: '500' } },
      { id: '92', order: { id: '10' }, positionNumber: 2, name: 'Rabatt', quantity: '0' },
      { id: '99', order: { id: '11' }, positionNumber: 0, name: 'fremd', quantity: '1' },
    );
    let pos = await sourcePositions(db, new SevdeskConnector(client), '10');
    expect(pos.map((p) => [p.position, p.description, p.open])).toEqual([[1, 'Spannelement', 20], [2, 'Vorrichtung Typ IV', 2]]);
    expect(pos[0]).toMatchObject({ article_id: art, part_number: 'SP-1' });
    expect(pos[1]).toMatchObject({ unit: 'Stk', long_text: 'Grundplatte S355\n• gefräst' });

    const p = createProject(db, { name: 'Bassum', customer_contact_id: c });
    db.prepare(`INSERT INTO project_documents (project_id, sevdesk_type, sevdesk_id, kind, number) VALUES (?, 'Order', '10', 'AB', 'AB-1042')`).run(p.id);
    const other = customer('Andere AG');
    // AB eines anderen Projekts/Kunden darf nicht als Quelle dienen
    expect(() => createDeliveryNote(db, { customer_contact_id: other, source_sevdesk_order_id: '10', lines: [{ ...pos[0], quantity: 1 }] })).toThrow(/gehört nicht/);
    // ohne AB-Bezug werden Positions-IDs verworfen
    expect(createDeliveryNote(db, { customer_contact_id: c, lines: [{ ...pos[0], quantity: 1 }] }).lines[0].source_pos_id).toBeNull();

    const first = createDeliveryNote(db, {
      customer_contact_id: c, project_id: p.id, source_sevdesk_order_id: '10', source_order_number: 'AB-1042',
      lines: [{ ...pos[0], quantity: 12 }, { ...pos[1], quantity: 2 }],
    });
    // Entwürfe zählen noch nicht als geliefert
    expect((await sourcePositions(db, new SevdeskConnector(client), '10'))[0].open).toBe(20);
    issueDeliveryNote(db, first.id);
    pos = await sourcePositions(db, new SevdeskConnector(client), '10');
    expect(pos.map((p) => [p.delivered, p.open])).toEqual([[12, 8], [2, 0]]);
    expect(getArticle(db, art).stock).toBe(88);
    cancelDeliveryNote(db, first.id);
    expect((await sourcePositions(db, new SevdeskConnector(client), '10'))[0].open).toBe(20);
  });

  it('erzeugt das Lieferschein-PDF', async () => {
    const c = customer();
    const n = issueDeliveryNote(db, createDeliveryNote(db, {
      customer_contact_id: c, customer_reference: 'PO 4711', source_order_number: 'AB-1042',
      lines: Array.from({ length: 30 }, (_, i) => ({ description: `Position ${i + 1}`, long_text: '- Detail\n- Detail', quantity: i + 1, unit: 'Stk' })),
    }).id);
    const pdf = await renderDeliveryNotePdf(n, { name: 'robotegg GmbH', street: 'Musterweg 1', zipCity: '49406 Barnstorf' }, { buyerName: 'Georg' });
    expect(pdf.subarray(0, 4).toString()).toBe('%PDF');
    expect((pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length).toBeGreaterThan(1);
  });
});
