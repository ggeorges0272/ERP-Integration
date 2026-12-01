import { DB, getSetting } from '../db';
import { DEFAULT_BASE_URL, FetchLike, SevdeskClient } from '../sevdesk/client';
import { AccountingConnector, AccountingSystem } from './connector';
import { SevdeskConnector } from './sevdesk';

export * from './connector';
export { SevdeskConnector, sevdeskDocument } from './sevdesk';

/** Angebundenes Programm (Einstellung `accounting_system`, Standard SevDesk). */
export function accountingSystem(db: DB): AccountingSystem {
  const s = getSetting(db, 'accounting_system') || 'sevdesk';
  if (s !== 'sevdesk') throw new Error(`Buchhaltungsprogramm „${s}“ wird nicht unterstützt`);
  return s;
}

/** Baut den Adapter für das eingestellte Programm. */
export function createConnector(db: DB, opts: { token: string; fetch?: FetchLike }): AccountingConnector {
  switch (accountingSystem(db)) {
    case 'sevdesk':
      return new SevdeskConnector(
        new SevdeskClient({ token: opts.token, baseUrl: getSetting(db, 'sevdesk_base_url') || DEFAULT_BASE_URL, fetch: opts.fetch }),
      );
  }
}
