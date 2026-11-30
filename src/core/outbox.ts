import { DB, getSetting, setSetting } from './db';

export type OutboxType = 'create_supplier' | 'create_article' | 'create_contact' | 'stock_delta' | 'supplier_invoice';

export interface OutboxEntry {
  id: number;
  type: OutboxType;
  payload: string;
  /** `discarded`: nach Wiederherstellung verworfen – endgültig, kein erneuter Versuch über „alle erneut“. */
  status: 'pending' | 'done' | 'failed' | 'discarded';
  attempts: number;
  last_error: string | null;
  next_attempt_at: string;
  created_at: string;
  done_at: string | null;
}

/** Nach so vielen Fehlversuchen wird ein Auftrag als „fehlgeschlagen“ markiert. */
export const MAX_ATTEMPTS = 8;

export function enqueue(db: DB, type: OutboxType, payload: unknown): number {
  const info = db.prepare('INSERT INTO sync_outbox (type, payload) VALUES (?, ?)').run(type, JSON.stringify(payload));
  return Number(info.lastInsertRowid);
}

export function dueEntries(db: DB, now = new Date()): OutboxEntry[] {
  return db
    .prepare(
      `SELECT * FROM sync_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY id`,
    )
    .all(sqlTime(now)) as OutboxEntry[];
}

export function markDone(db: DB, id: number): void {
  db.prepare(`UPDATE sync_outbox SET status = 'done', done_at = datetime('now'), last_error = NULL WHERE id = ?`).run(id);
}

export function markFailedAttempt(db: DB, id: number, error: string, retryable: boolean, now = new Date()): void {
  const entry = db.prepare('SELECT attempts FROM sync_outbox WHERE id = ?').get(id) as { attempts: number };
  const attempts = entry.attempts + 1;
  const giveUp = !retryable || attempts >= MAX_ATTEMPTS;
  // Exponentielles Warten: 1, 2, 4, 8 ... Minuten, höchstens 1 Stunde.
  const delayMin = Math.min(60, 2 ** (attempts - 1));
  const next = new Date(now.getTime() + delayMin * 60_000);
  db.prepare(
    `UPDATE sync_outbox SET attempts = ?, last_error = ?, status = ?, next_attempt_at = ? WHERE id = ?`,
  ).run(attempts, error, giveUp ? 'failed' : 'pending', sqlTime(next), id);
}

/** Fehlgeschlagene Aufträge erneut einreihen (Knopf „Erneut versuchen“). */
export function retryFailed(db: DB): number {
  return db
    .prepare(`UPDATE sync_outbox SET status = 'pending', attempts = 0, next_attempt_at = datetime('now') WHERE status = 'failed'`)
    .run().changes;
}

export function outboxSummary(db: DB): { pending: number; failed: number; entries: OutboxEntry[] } {
  const entries = db
    .prepare(`SELECT * FROM sync_outbox WHERE status NOT IN ('done', 'discarded') ORDER BY id DESC LIMIT 100`)
    .all() as OutboxEntry[];
  return {
    pending: entries.filter((e) => e.status === 'pending').length,
    failed: entries.filter((e) => e.status === 'failed').length,
    entries,
  };
}

export function sqlTime(d: Date): string {
  return d.toISOString().replace('T', ' ').slice(0, 19);
}

/**
 * Nach dem Einspielen einer Sicherung können offene Aufträge schon übertragen worden sein
 * (z. B. ein Bestands-Delta). Bis jemand sie geprüft hat, wird nichts an SevDesk gesendet.
 */
export const OUTBOX_HOLD_KEY = 'outbox_hold_since';
/** Höchste Outbox-ID aus der Sicherung: nur bis hierhin betrifft „Verwerfen“ die Aufträge. */
const HOLD_MAX_ID_KEY = 'outbox_hold_max_id';

export function holdOutbox(db: DB, now = new Date()): void {
  const { m } = db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM sync_outbox WHERE status IN ('pending', 'failed')`).get() as { m: number };
  setSetting(db, OUTBOX_HOLD_KEY, sqlTime(now));
  setSetting(db, HOLD_MAX_ID_KEY, String(m));
}

export function outboxHeldSince(db: DB): string | undefined {
  return getSetting(db, OUTBOX_HOLD_KEY) || undefined;
}

/** Offene oder fehlgeschlagene Aufträge, die aus der eingespielten Sicherung stammen. */
export function heldEntries(db: DB): OutboxEntry[] {
  if (!outboxHeldSince(db)) return [];
  const maxId = Number(getSetting(db, HOLD_MAX_ID_KEY) || 0);
  return db.prepare(`SELECT * FROM sync_outbox WHERE status IN ('pending', 'failed') AND id <= ? ORDER BY id`).all(maxId) as OutboxEntry[];
}

/**
 * Hebt die Sperre auf. Mit `discard` werden die offenen Aufträge aus der Sicherung endgültig
 * verworfen (Status `discarded`, kein erneuter Versuch über „Fehlgeschlagene erneut versuchen“);
 * später erfasste Aufträge bleiben unberührt. Lagerbewegungen verworfener Deltas gelten als
 * abgeglichen, sonst rechnete der nächste Abgleich sie erneut auf den SevDesk-Bestand.
 * Belege werden „unklar“: dort lässt sich einzeln bestätigen oder erneut senden.
 */
export function releaseOutboxHold(db: DB, discard: boolean): number {
  let changed = 0;
  db.transaction(() => {
    if (discard) {
      const msg = 'Nach Wiederherstellung verworfen';
      for (const e of heldEntries(db)) {
        const payload = JSON.parse(e.payload);
        if (e.type === 'supplier_invoice') {
          db.prepare(`UPDATE supplier_invoices SET status = 'unclear', error = ? WHERE id = ?`).run(
            'Nach Wiederherstellung einer Sicherung unklar, ob der Beleg in SevDesk ist. Bitte prüfen und hier bestätigen.',
            payload.invoiceId,
          );
        }
        if (e.type === 'stock_delta') {
          const ids: number[] = payload.movementIds ?? [];
          if (ids.length) db.prepare(`UPDATE stock_movements SET synced = 1 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
        }
        db.prepare(`UPDATE sync_outbox SET status = 'discarded', last_error = ?, done_at = datetime('now') WHERE id = ?`).run(msg, e.id);
        changed++;
      }
    }
    setSetting(db, OUTBOX_HOLD_KEY, '');
    setSetting(db, HOLD_MAX_ID_KEY, '');
  })();
  return changed;
}
