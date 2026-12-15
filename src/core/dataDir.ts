import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { DB } from './db';
import { DATA_SUBDIRS } from './files';
import { getLogger } from './logger';

/**
 * Wo liegen die Daten? Reihenfolge:
 * 1. Umgebungsvariable ERP_DATA_DIR (Entwickler, Sonderfälle)
 * 2. Verweisdatei `datenordner.json` im Standardordner – setzt „Datenordner verlegen“ in den Einstellungen
 * 3. Standardordner des Betriebssystems (Windows: %APPDATA%\SevDesk ERP)
 */

export type DataDirSource = 'env' | 'pointer' | 'default';
export const POINTER_FILE = 'datenordner.json';
export const DB_FILE = 'erp.sqlite';

export function chooseDataDir(defaultDir: string, env: string | undefined): { dir: string; source: DataDirSource } {
  if (env?.trim()) return { dir: resolve(env.trim()), source: 'env' };
  const pointer = readPointer(defaultDir);
  if (pointer) return { dir: pointer, source: 'pointer' };
  return { dir: defaultDir, source: 'default' };
}

export function readPointer(defaultDir: string): string | undefined {
  const file = join(defaultDir, POINTER_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const dir = JSON.parse(readFileSync(file, 'utf8'))?.dir;
    return typeof dir === 'string' && dir.trim() ? resolve(dir) : undefined;
  } catch {
    return undefined;
  }
}

/** Verweis setzen; `null` = zurück zum Standardordner. */
export function writePointer(defaultDir: string, dir: string | null): void {
  mkdirSync(defaultDir, { recursive: true });
  const target = dir && resolve(dir) !== resolve(defaultDir) ? resolve(dir) : null;
  writeFileSync(join(defaultDir, POINTER_FILE), JSON.stringify({ dir: target }, null, 2));
}

export function hasDatabase(dir: string): boolean {
  return existsSync(join(dir, DB_FILE));
}

/**
 * Kopiert Datenbank und Dateien in einen neuen (leeren) Ordner. Der alte Ordner bleibt unverändert
 * als Rückfallebene liegen. Sicherungen wandern mit, wenn sie im Standard-Unterordner liegen.
 */
export function copyDataDir(db: DB, from: string, to: string): void {
  const target = resolve(to);
  if (resolve(from) === target) throw new Error('Das ist bereits der aktuelle Datenordner');
  const rel = relative(resolve(from), target);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    throw new Error('Der neue Datenordner darf nicht im alten liegen');
  }
  mkdirSync(target, { recursive: true });
  if (hasDatabase(target)) throw new Error('Im gewählten Ordner liegt bereits eine Datenbank');
  for (const sub of [...DATA_SUBDIRS, 'sicherungen']) {
    const src = join(from, sub);
    if (existsSync(src) && readdirSync(src).length) cpSync(src, join(target, sub), { recursive: true, force: false, errorOnExist: false });
  }
  const dbFile = join(target, DB_FILE);
  db.exec(`VACUUM INTO '${dbFile.replace(/'/g, "''")}'`);
  getLogger().info('datenordner', 'Daten kopiert', { from, to: target });
}
