import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { openDatabase, setSetting, SCHEMA_VERSION } from '../src/core/db';
import { createFileLogger, getLogger, redact, setLogger, tailLog } from '../src/core/logger';
import { checkBackupFile, createBackup, dailyBackupIfDue, finishRestore, listBackups, pruneBackups, stageRestore } from '../src/core/backup';
import { enqueue, outboxHeldSince, releaseOutboxHold, retryFailed } from '../src/core/outbox';
import { pushToSevdesk } from '../src/core/sync';
import { SevdeskClient } from '../src/core/sevdesk/client';
import { diagnosticReport } from '../src/core/diagnostics';
import { createArticle, createSupplier } from '../src/core/masterdata';
import { adjustStock } from '../src/core/purchasing';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'erp-test-')); });
afterEach(() => { setLogger(null); rmSync(dir, { recursive: true, force: true }); });

describe('Log', () => {
  it('schwärzt Geheimnisse, kennt Debug-Stufe und rotiert', () => {
    expect(redact({ token: 'abc', nested: { smtp_password: 'x', host: 'h' }, list: [{ Authorization: 'k' }] }))
      .toEqual({ token: '‹geschwärzt›', nested: { smtp_password: '‹geschwärzt›', host: 'h' }, list: [{ Authorization: '‹geschwärzt›' }] });
    const log = createFileLogger({ dir, maxBytes: 300, maxFiles: 2, now: () => new Date('2026-12-01T08:00:00Z') });
    log.debug('x', 'unsichtbar');
    log.info('sync', 'Abgleich', { token: 'geheim', n: 3 });
    const text = readFileSync(log.file, 'utf8');
    expect(text).toContain('2026-12-01T08:00:00.000Z INFO  [sync] Abgleich {"token":"‹geschwärzt›","n":3}');
    expect(text).not.toContain('unsichtbar');
    expect(text).not.toContain('geheim');
    for (let i = 0; i < 20; i++) log.warn('x', `Zeile ${i} ${'.'.repeat(40)}`);
    expect(existsSync(join(dir, 'erp.1.log'))).toBe(true);
    expect(existsSync(join(dir, 'erp.3.log'))).toBe(false);
    expect(tailLog(log.file, 3).at(-1)).toContain('Zeile 19');
  });
});

describe('Datensicherung', () => {
  it('sichert, listet, räumt auf und prüft Sicherungen', () => {
    const db = openDatabase(join(dir, 'erp.sqlite'));
    createSupplier(db, { name: 'Vinyas GmbH' });
    const backups = join(dir, 'sicherungen');
    const b = createBackup(db, backups, 'manuell', new Date(2026, 11, 1, 9, 30, 0));
    expect(b).toMatchObject({ name: 'erp-2026-12-01_09-30-00-manuell.sqlite', reason: 'manuell', created: '2026-12-01T09:30:00' });
    // die Kopie ist eine vollständige Datenbank
    const copy = new Database(b.file, { readonly: true });
    expect(copy.prepare('SELECT name FROM suppliers').get()).toEqual({ name: 'Vinyas GmbH' });
    copy.close();
    expect(checkBackupFile(b.file)).toEqual({ schemaVersion: SCHEMA_VERSION });

    expect(dailyBackupIfDue(db, backups, new Date(2026, 11, 1, 18, 0, 0))).toBeNull();
    expect(dailyBackupIfDue(db, backups, new Date(2026, 11, 2, 7, 0, 0))?.reason).toBe('taeglich');
    createBackup(db, backups, 'taeglich', new Date(2026, 11, 2, 7, 0, 0)); // gleicher Name → eine Sekunde weiter
    expect(listBackups(backups).map((x) => x.name)).toEqual([
      'erp-2026-12-02_07-00-01-taeglich.sqlite', 'erp-2026-12-02_07-00-00-taeglich.sqlite', 'erp-2026-12-01_09-30-00-manuell.sqlite',
    ]);
    pruneBackups(backups, 2);
    expect(listBackups(backups)).toHaveLength(2);

    writeFileSync(join(dir, 'kaputt.sqlite'), 'kein sqlite');
    expect(() => checkBackupFile(join(dir, 'kaputt.sqlite'))).toThrow(/keine Datenbank/);
    const other = new Database(join(dir, 'fremd.sqlite'));
    other.exec('CREATE TABLE x (a)');
    other.close();
    expect(() => checkBackupFile(join(dir, 'fremd.sqlite'))).toThrow(/keine Datenbank dieser App/);
    db.close();
  });

  it('sichert vor Migrationen und öffnet keine Datenbank einer neueren Version', () => {
    const file = join(dir, 'erp.sqlite');
    openDatabase(file).close();
    // Stand vor der letzten Migration herstellen (Zeiterfassung, Migration 11)
    const raw = new Database(file);
    raw.exec('DROP TABLE time_entries; DROP TABLE employees; ALTER TABLE projects DROP COLUMN planned_hours; ALTER TABLE projects DROP COLUMN planned_hourly_cost;');
    raw.pragma(`user_version = ${SCHEMA_VERSION - 1}`);
    raw.close();
    const calls: [number, number][] = [];
    const db = openDatabase(file, { beforeMigrate: (_d, from, to) => calls.push([from, to]) });
    expect(calls).toEqual([[SCHEMA_VERSION - 1, SCHEMA_VERSION]]);
    db.close();
    // frische Datenbank: keine Sicherung nötig
    const fresh: unknown[] = [];
    openDatabase(join(dir, 'neu.sqlite'), { beforeMigrate: () => fresh.push(1) }).close();
    expect(fresh).toEqual([]);

    const raw2 = new Database(file);
    raw2.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    raw2.close();
    expect(() => openDatabase(file)).toThrow(/neueren Programmversion/);
    expect(() => checkBackupFile(file)).toThrow(/neueren Programmversion/);
  });
});

describe('Wiederherstellung', () => {
  it('nutzt eine Kopie der Quelle, damit das Aufräumen sie löschen darf', () => {
    const file = join(dir, 'erp.sqlite');
    const db = openDatabase(file);
    createSupplier(db, { name: 'Alt GmbH' });
    const backups = join(dir, 'sicherungen');
    const oldest = createBackup(db, backups, 'manuell', new Date(2026, 0, 1, 8, 0, 0));
    createSupplier(db, { name: 'Neu GmbH' });
    const staged = stageRestore(oldest.file, file);
    createBackup(db, backups, 'vor-wiederherstellung');
    pruneBackups(backups, 1); // löscht die gewählte Quelle
    expect(existsSync(oldest.file)).toBe(false);
    db.close();
    expect(finishRestore(staged, file)).toEqual({ pending: 1 }); // „Lieferant anlegen“ aus der Sicherung
    expect(existsSync(staged)).toBe(false);
    const restored = openDatabase(file);
    expect(restored.prepare('SELECT name FROM suppliers ORDER BY id').all()).toEqual([{ name: 'Alt GmbH' }]);
    restored.close();
    writeFileSync(join(dir, 'kaputt.sqlite'), 'kein sqlite');
    expect(() => stageRestore(join(dir, 'kaputt.sqlite'), file)).toThrow(/keine Datenbank/);
    expect(existsSync(`${file}.wiederherstellung`)).toBe(false);
  });

  it('hält offene Übertragungen aus der Sicherung an, bis sie freigegeben oder verworfen werden', async () => {
    const file = join(dir, 'erp.sqlite');
    const db = openDatabase(file);
    const art = createArticle(db, { name: 'Schraube', is_stock_item: true });
    adjustStock(db, art.id, 5, 'Inventur');
    // auch fehlgeschlagene Aufträge der Sicherung gehören zur Sperre (sonst holte „erneut versuchen“ sie zurück)
    db.prepare(`UPDATE sync_outbox SET status = 'failed' WHERE type = 'stock_delta'`).run();
    const b = createBackup(db, join(dir, 'sicherungen'), 'manuell');
    db.close();
    expect(finishRestore(stageRestore(b.file, file), file)).toEqual({ pending: 2 }); // Artikel anlegen (offen) + Bestand (fehlgeschlagen)
    const restored = openDatabase(file);
    expect(outboxHeldSince(restored)).toBeTruthy();
    // angehalten: kein Aufruf bei SevDesk
    const calls: string[] = [];
    const client = new SevdeskClient({ token: 't', fetch: (async (url: string) => { calls.push(url); throw new Error('nicht erwartet'); }) as never });
    expect(await pushToSevdesk(restored, client)).toEqual({ processed: 0, failed: 0, deferred: 0, held: true });
    expect(calls).toEqual([]);
    // während der Sperre neu erfasst: bleibt beim Verwerfen erhalten
    const later = enqueue(restored, 'create_contact', { contactId: 1 });
    const restoredIds = (restored.prepare(`SELECT id FROM sync_outbox WHERE id != ? AND status IN ('pending', 'failed')`).all(later) as { id: number }[]).map((x) => x.id);
    expect(releaseOutboxHold(restored, true)).toBe(restoredIds.length);
    expect(outboxHeldSince(restored)).toBeUndefined();
    const delta = restored.prepare(`SELECT status, last_error FROM sync_outbox WHERE type = 'stock_delta'`).get();
    expect(delta).toMatchObject({ status: 'discarded', last_error: expect.stringMatching(/Wiederherstellung verworfen/) });
    // „Fehlgeschlagene erneut versuchen“ holt Verworfenes nicht zurück
    expect(retryFailed(restored)).toBe(0);
    expect(restored.prepare('SELECT status FROM sync_outbox WHERE id = ?').get(later)).toEqual({ status: 'pending' });
    // Bewegung gilt als abgeglichen → der nächste Abgleich rechnet sie nicht erneut auf
    expect(restored.prepare('SELECT synced FROM stock_movements').get()).toEqual({ synced: 1 });
    restored.close();
  });
});

describe('Diagnosebericht', () => {
  it('enthält Versionen, Zählerstände und Log, aber keine Geheimnisse', () => {
    const log = createFileLogger({ dir: join(dir, 'logs') });
    setLogger(log);
    getLogger().error('sync', 'Abgleich fehlgeschlagen', { password: 'pw123' });
    const db = openDatabase(':memory:');
    setSetting(db, 'sevdesk_token_plain', 'TOKEN-SECRET-42');
    setSetting(db, 'smtp_host', 'smtp.example.de');
    setSetting(db, 'company_iban', 'DE00123');
    createSupplier(db, { name: 'Vinyas GmbH' });
    db.prepare(`INSERT INTO event_log (type, message) VALUES ('order.mailed', 'Bestellung an einkauf@kunde.de gesendet')`).run();
    const r = diagnosticReport(db, {
      appVersion: '0.1.0', versions: { electron: '45.5.0', node: '24.22.3' }, platform: 'win32 x64',
      dataDir: dir, backupDir: join(dir, 'sicherungen'), logFile: log.file, debug: false,
    });
    expect(r).toContain('Version: 0.1.0');
    expect(r).toContain(`Schema: ${SCHEMA_VERSION} von ${SCHEMA_VERSION}`);
    expect(r).toContain('suppliers: 1');
    expect(r).toContain('smtp_host: smtp.example.de');
    expect(r).toContain('SevDesk-Token hinterlegt: ja');
    expect(r).toContain('[sync] Abgleich fehlgeschlagen');
    expect(r).not.toContain('TOKEN-SECRET-42');
    expect(r).not.toContain('pw123');
    expect(r).not.toContain('DE00123');
    expect(r).toContain('order.mailed');
    expect(r).not.toContain('einkauf@kunde.de');
    expect(r).not.toContain('Vinyas');
  });
});
