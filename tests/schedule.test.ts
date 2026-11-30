import { describe, expect, it, beforeEach } from 'vitest';
import { openDatabase, DB } from '../src/core/db';
import { createSupplier } from '../src/core/masterdata';
import { cancelOrder, createOrder, getOrder, placeOrder, receiveGoods } from '../src/core/purchasing';
import { createProject, getProject } from '../src/core/projects';
import { deliveryInfo, deliverySchedule, parseDeliveryWeek, recordConfirmation, supplierReliability } from '../src/core/schedule';

let db: DB;
beforeEach(() => {
  db = openDatabase(':memory:');
});

function order(supplierId: number, extra: Record<string, unknown> = {}, orderedOn = '2026-11-02') {
  const o = createOrder(db, { supplier_id: supplierId, lines: [{ description: 'Teil', quantity: 4, unit_price_net: 50 }], ...extra });
  return placeOrder(db, o.id, orderedOn);
}

describe('Lieferwoche aus Freitext', () => {
  it('liest KW mit und ohne Jahr und liefert den Freitag', () => {
    expect(parseDeliveryWeek('KW 04 2027', '2026-11-30')).toBe('2027-01-29');
    expect(parseDeliveryWeek('ca. kw4/27', '2026-11-30')).toBe('2027-01-29');
    expect(parseDeliveryWeek('KW 50', '2026-11-30')).toBe('2026-12-11');
    // Ohne Jahr und deutlich vor dem Bezugsdatum: Folgejahr
    expect(parseDeliveryWeek('KW 2', '2026-11-30')).toBe('2027-01-15');
    expect(parseDeliveryWeek('2 Wochen nach Auftrag', '2026-11-30')).toBeNull();
    expect(parseDeliveryWeek('KW 60', '2026-11-30')).toBeNull();
  });
});

describe('Auftragsbestätigung und Liefertermine', () => {
  it('erfasst die AB, protokolliert Verschiebungen und prüft Eingaben', () => {
    const s = createSupplier(db, { name: 'Vinyas' });
    const draft = createOrder(db, { supplier_id: s.id, lines: [{ description: 'x', quantity: 1, unit_price_net: 1 }] });
    expect(() => recordConfirmation(db, draft.id, { confirmed_date: '2026-12-10' })).toThrow(/nach dem Bestellen/);

    const o = order(s.id, { expected_date: '2026-12-01' });
    expect(() => recordConfirmation(db, o.id, {})).toThrow(/AB-Nummer/);
    expect(() => recordConfirmation(db, o.id, { confirmed_date: '10.12.2026' })).toThrow(/Liefertermin/);
    expect(() => recordConfirmation(db, o.id, { confirmation_date: '2026-10-01' })).toThrow(/vor dem Bestelldatum/);

    // Erste AB: Termin weicht vom Wunsch ab – keine Verschiebung
    let r = recordConfirmation(db, o.id, { confirmation_number: 'AB-77', confirmed_date: '2026-12-10' }, '2026-11-04');
    expect(r).toMatchObject({ confirmation_number: 'AB-77', confirmation_date: '2026-11-04', confirmed_date: '2026-12-10' });
    expect(r.date_changes).toHaveLength(0);

    r = recordConfirmation(db, o.id, { confirmation_number: 'AB-77', confirmed_date: '2026-12-18', reason: 'Material fehlt', confirmation_file: '/daten/ab.pdf' }, '2026-12-01');
    expect(r.date_changes).toEqual([expect.objectContaining({ old_date: '2026-12-10', new_date: '2026-12-18', reason: 'Material fehlt', changed_on: '2026-12-01' })]);
    expect(r.confirmation_date).toBe('2026-11-04');
    expect(r.confirmation_file).toBe('/daten/ab.pdf');
    // Gleiches Datum erneut speichern ist keine Verschiebung; Datei bleibt erhalten
    r = recordConfirmation(db, o.id, { confirmation_number: 'AB-77b', confirmed_date: '2026-12-18' });
    expect(r.date_changes).toHaveLength(1);
    expect(r.confirmation_file).toBe('/daten/ab.pdf');

    cancelOrder(db, order(s.id).id);
    const cancelled = db.prepare(`SELECT id FROM purchase_orders WHERE status = 'cancelled'`).get() as { id: number };
    expect(() => recordConfirmation(db, cancelled.id, { confirmed_date: '2026-12-10' })).toThrow(/Storniert/i);
  });

  it('bestimmt den Terminstatus: bestätigt vor Wunsch vor Lieferwoche', () => {
    const base = { status: 'ordered' as const, order_date: '2026-11-20', expected_date: null, delivery_time: null,
      confirmation_number: null, confirmation_date: null, confirmed_date: null };
    expect(deliveryInfo({ ...base, expected_date: '2026-12-20' }, '2026-11-22')).toMatchObject({ state: 'ok', due_source: 'requested', days_until: 28 });
    expect(deliveryInfo({ ...base, expected_date: '2026-12-20' }, '2026-11-30').state).toBe('unconfirmed');
    expect(deliveryInfo({ ...base, expected_date: '2026-12-20', confirmation_number: 'AB', confirmed_date: '2026-12-03' }, '2026-11-30'))
      .toMatchObject({ state: 'due_soon', due_source: 'confirmed', due_date: '2026-12-03' });
    expect(deliveryInfo({ ...base, confirmation_number: 'AB', confirmed_date: '2026-11-27' }, '2026-11-30')).toMatchObject({ state: 'overdue', days_until: -3 });
    expect(deliveryInfo({ ...base, delivery_time: 'KW 04 2027', confirmation_number: 'AB' }, '2026-11-30')).toMatchObject({ state: 'ok', due_source: 'week', due_date: '2027-01-29' });
    expect(deliveryInfo({ ...base, confirmation_number: 'AB' }, '2026-11-30').state).toBe('no_date');
    expect(deliveryInfo({ ...base, status: 'received', confirmed_date: '2026-11-01' }, '2026-11-30').state).toBe('closed');
  });

  it('listet offene Bestellungen, überfällige zuerst, mit offenem Warenwert', () => {
    const s = createSupplier(db, { name: 'Vinyas' });
    const p = createProject(db, { name: 'Bassum' });
    const late = order(s.id, { project_id: p.id });
    recordConfirmation(db, late.id, { confirmation_number: 'AB-1', confirmed_date: '2026-11-25' }, '2026-11-03');
    receiveGoods(db, { order_id: late.id, receipt_date: '2026-11-20', lines: [{ order_line_id: getOrder(db, late.id).lines[0].id, quantity: 1 }] });
    const soon = order(s.id, { expected_date: '2026-12-04' });
    recordConfirmation(db, soon.id, { confirmation_number: 'AB-2' }, '2026-11-03');
    const missing = order(s.id, { expected_date: '2027-02-01' });
    order(s.id, { expected_date: '2027-01-01' }); // AB fehlt
    receiveGoods(db, { order_id: missing.id, lines: [{ order_line_id: getOrder(db, missing.id).lines[0].id, quantity: 4 }] }); // erledigt

    const sch = deliverySchedule(db, '2026-11-30');
    expect(sch.items.map((i) => [i.id, i.state])).toEqual([
      [late.id, 'overdue'],
      [expect.any(Number), 'unconfirmed'],
      [soon.id, 'due_soon'],
    ]);
    expect(sch.items[0]).toMatchObject({ project_number: p.number, open_net: 150, days_until: -5, confirmation_number: 'AB-1' });
    expect(sch.counts).toMatchObject({ overdue: 1, unconfirmed: 1, due_soon: 1, ok: 0 });
    expect(getProject(db, p.id).orders[0]).toMatchObject({ state: expect.any(String), due_date: '2026-11-25' });
  });

  it('rechnet die Termintreue gegen den ersten zugesagten Termin', () => {
    const a = createSupplier(db, { name: 'Pünktlich GmbH' });
    const b = createSupplier(db, { name: 'Später AG' });
    const deliver = (id: number, on: string) =>
      receiveGoods(db, { order_id: id, receipt_date: on, lines: [{ order_line_id: getOrder(db, id).lines[0].id, quantity: 4 }] });

    const a1 = order(a.id, { expected_date: '2026-11-20' });
    deliver(a1.id, '2026-11-19');
    const b1 = order(b.id);
    recordConfirmation(db, b1.id, { confirmation_number: 'X', confirmed_date: '2026-11-10' }, '2026-11-03');
    recordConfirmation(db, b1.id, { confirmation_number: 'X', confirmed_date: '2026-11-20', reason: 'Krankheit' }, '2026-11-08');
    deliver(b1.id, '2026-11-20'); // pünktlich zum neuen, aber 10 Tage nach dem ersten Termin
    const b2 = order(b.id, { expected_date: '2026-11-15' });
    deliver(b2.id, '2026-11-15');
    order(b.id); // offen, zählt nicht

    expect(supplierReliability(db)).toEqual([
      { supplier_id: b.id, supplier_name: 'Später AG', deliveries: 2, on_time: 1, on_time_pct: 50, avg_delay_days: 10, postponements: 1 },
      { supplier_id: a.id, supplier_name: 'Pünktlich GmbH', deliveries: 1, on_time: 1, on_time_pct: 100, avg_delay_days: null, postponements: 0 },
    ]);
  });
});
