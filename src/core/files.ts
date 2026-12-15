import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DB, getSetting, setSetting } from './db';

/**
 * Dateien im Datenordner (Belege, Angebote, Auftragsbestätigungen, Logo, Mail-Entwürfe).
 *
 * In der Datenbank stehen Pfade **relativ zum Datenordner** mit „/“ (z. B. `angebote/1733_A-123.pdf`).
 * So überleben sie einen Umzug auf einen anderen Rechner oder in einen anderen Ordner.
 * Ältere Versionen haben absolute Pfade gespeichert; `relativizeStoredPaths` wandelt sie beim Start um.
 */

/** Unterordner des Datenordners, in denen die App Dateien ablegt. */
export const DATA_SUBDIRS = ['belege', 'angebote', 'auftragsbestaetigungen', 'vorlage', 'mails'] as const;

let dataDir: string | undefined;

/** Setzt der Hauptprozess beim Start (Tests: temporärer Ordner). */
export function setDataDir(dir: string | undefined): void {
  dataDir = dir ? resolve(dir) : undefined;
}

export function getDataDir(): string {
  if (!dataDir) throw new Error('Datenordner nicht gesetzt');
  return dataDir;
}

/** Gespeicherten Pfad in einen absoluten Pfad auf diesem Rechner übersetzen. */
export function resolveDataFile(stored: string): string {
  if (isAbsolute(stored) || /^[a-zA-Z]:[\\/]/.test(stored) || stored.startsWith('\\\\')) return stored;
  return join(getDataDir(), ...stored.split('/'));
}

/** Absoluten Pfad im Datenordner für die Datenbank kürzen (`angebote/x.pdf`); andere Pfade bleiben unverändert. */
export function toStoredPath(abs: string): string {
  const rel = relative(getDataDir(), resolve(abs));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return abs;
  return rel.split(sep).join('/');
}

/**
 * Alten absoluten Pfad (auch von einem anderen Rechner, z. B.
 * `C:\Users\georg\AppData\Roaming\SevDesk ERP\angebote\1733_A.pdf`) auf den relativen Teil ab
 * einem bekannten Unterordner kürzen. Liefert null, wenn nichts zu tun ist.
 */
export function legacyToRelative(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const windowsAbs = /^[a-zA-Z]:[\\/]/.test(stored) || stored.startsWith('\\\\');
  if (!windowsAbs && !stored.startsWith('/')) return null;
  const parts = stored.split(/[\\/]+/).filter(Boolean);
  for (let i = parts.length - 2; i >= 0; i--) {
    if ((DATA_SUBDIRS as readonly string[]).includes(parts[i].toLowerCase())) return parts.slice(i).join('/');
  }
  return null;
}

/** Spalten und Einstellungen mit Dateipfaden. */
const PATH_COLUMNS: [table: string, column: string][] = [
  ['supplier_invoices', 'file_path'],
  ['purchase_orders', 'quote_file'],
  ['purchase_orders', 'confirmation_file'],
];
const PATH_SETTINGS = ['order_logo_file'];

/** Wandelt alle absoluten Pfade in den Datenordner in relative um (idempotent). Liefert die Anzahl. */
export function relativizeStoredPaths(db: DB): number {
  let changed = 0;
  db.transaction(() => {
    for (const [table, column] of PATH_COLUMNS) {
      const rows = db.prepare(`SELECT id, ${column} AS p FROM ${table} WHERE ${column} IS NOT NULL AND ${column} != ''`).all() as { id: number; p: string }[];
      const upd = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
      for (const r of rows) {
        const rel = legacyToRelative(r.p);
        if (rel && rel !== r.p) {
          upd.run(rel, r.id);
          changed++;
        }
      }
    }
    for (const key of PATH_SETTINGS) {
      const rel = legacyToRelative(getSetting(db, key));
      if (rel) {
        setSetting(db, key, rel);
        changed++;
      }
    }
  })();
  return changed;
}
