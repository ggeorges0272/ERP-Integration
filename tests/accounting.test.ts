import { describe, expect, it } from 'vitest';
import { openDatabase, setSetting } from '../src/core/db';
import { accountingSystem, createConnector, SevdeskConnector, sevdeskDocument } from '../src/core/accounting';
import { FakeSevdesk } from './fakeSevdesk';

describe('Buchhaltungs-Adapter', () => {
  it('nimmt standardmäßig SevDesk und lehnt unbekannte Programme ab', async () => {
    const db = openDatabase(':memory:');
    expect(accountingSystem(db)).toBe('sevdesk');
    const fake = new FakeSevdesk();
    const c = createConnector(db, { token: 'test-token', fetch: fake.fetch });
    expect(c).toBeInstanceOf(SevdeskConnector);
    expect(c.label).toBe('SevDesk');
    expect(c.capabilities.stock).toBe(true);
    expect(await c.testConnection()).toEqual({ detail: 'Buchhaltung 2.0' });
    setSetting(db, 'accounting_system', 'lexoffice');
    expect(() => createConnector(db, { token: 't' })).toThrow(/nicht unterstützt/);
  });

  it('übersetzt SevDesk-Belege und -Positionen in neutrale Form', async () => {
    expect(sevdeskDocument('Invoice', { id: '9', invoiceType: 'SR', invoiceNumber: 'SR-1', invoiceDate: '2026-11-02T00:00:00+01:00', status: 1000, sumNet: '100', sumGross: '119' }))
      .toEqual({ sevdesk_type: 'Invoice', sevdesk_id: '9', kind: 'SR', number: 'SR-1', doc_date: '2026-11-02', status: '1000', sum_net: -100, sum_gross: -119 });
    const fake = new FakeSevdesk();
    fake.salesOrderPositions.push({ id: '1', order: { id: '5' }, positionNumber: 3, name: 'X', quantity: '2.5', part: { id: '77' }, unity: { id: '1', name: 'Stk' } });
    const db = openDatabase(':memory:');
    const pos = await createConnector(db, { token: 'test-token', fetch: fake.fetch }).orderPositions('5');
    expect(pos).toEqual([{ id: '1', sort: 3, name: 'X', text: null, quantity: 2.5, articleId: '77', unitName: 'Stk' }]);
  });
});
