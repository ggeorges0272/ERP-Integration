import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DB, SCHEMA_VERSION } from './db';
import { getLogger } from './logger';

/**
 * Datensicherung der SQLite-Datenbank per VACUUM INTO: liefert eine konsistente, kompakte Kopie,
 * auch während die App läuft (WAL-Modus). Dateien: erp-JJJJ-MM-TT_HH-MM-SS-<anlass>.sqlite
 */

export type BackupReason = 'taeglich' | 'manuell' | 'vor-update' | 'vor-wiederherstellung';

export interface BackupInfo {
  file: string;
  name: string;
  created: string;
  reason: string;
  size: number;
}

export const KEEP_BACKUPS = 30;
const NAME = /^erp-(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})-([a-z-]+)\.sqlite$/;

function stamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
}

/** Schreibt eine Sicherung und räumt alte auf (die letzten KEEP_BACKUPS bleiben). */
export function createBackup(db: DB, dir: string, reason: BackupReason, now = new Date()): BackupInfo {
  mkdirSync(dir, { recursive: true });
  let name = `erp-${stamp(now)}-${reason}.sqlite`;
  // Name schon vergeben (gleiche Sekunde): logisch eine Sekunde weiterzählen
  for (let i = 1; existsSync(join(dir, name)); i++) name = `erp-${stamp(new Date(now.getTime() + i * 1000))}-${reason}.sqlite`;
  const file = join(dir, name);
  db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  getLogger().info('backup', `Sicherung erstellt (${reason})`, { file });
  pruneBackups(dir);
  return listBackups(dir).find((b) => b.name === name)!;
}

export function listBackups(dir: string): BackupInfo[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => ({ name, m: NAME.exec(name) }))
    .filter((x): x is { name: string; m: RegExpExecArray } => !!x.m)
    .map(({ name, m }) => {
      const file = join(dir, name);
      return { file, name, created: `${m[1]}T${m[2]}:${m[3]}:${m[4]}`, reason: m[5], size: statSync(file).size };
    })
    .sort((a, b) => (a.created === b.created ? (a.name < b.name ? 1 : -1) : a.created < b.created ? 1 : -1));
}

export function pruneBackups(dir: string, keep = KEEP_BACKUPS): void {
  for (const b of listBackups(dir).slice(keep)) {
    try {
      rmSync(b.file, { force: true });
    } catch (e) {
      getLogger().warn('backup', 'Alte Sicherung nicht löschbar', { file: b.file, error: e });
    }
  }
}

/** Tägliche Sicherung beim Start, wenn es heute noch keine gibt. */
export function dailyBackupIfDue(db: DB, dir: string, now = new Date()): BackupInfo | null {
  const today = stamp(now).slice(0, 10);
  if (listBackups(dir).some((b) => b.created.startsWith(today))) return null;
  return createBackup(db, dir, 'taeglich', now);
}

/** Prüft eine Sicherungsdatei, bevor sie eingespielt wird. Wirft mit verständlicher Meldung. */
export function checkBackupFile(file: string): { schemaVersion: number } {
  let probe: Database.Database | undefined;
  try {
    probe = new Database(file, { readonly: true, fileMustExist: true });
    const ok = probe.pragma('integrity_check', { simple: true });
    if (ok !== 'ok') throw new Error('Die Sicherung ist beschädigt');
    const v = probe.pragma('user_version', { simple: true }) as number;
    if (v > SCHEMA_VERSION) throw new Error('Die Sicherung stammt aus einer neueren Programmversion – bitte erst die App aktualisieren');
    if (!probe.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'`).get()) {
      throw new Error('Die Datei ist keine Datenbank dieser App');
    }
    return { schemaVersion: v };
  } catch (e) {
    const msg = (e as Error).message;
    if (/file is not a database|SQLITE_NOTADB/i.test(msg)) throw new Error('Die Datei ist keine Datenbank dieser App');
    throw e;
  } finally {
    probe?.close();
  }
}
