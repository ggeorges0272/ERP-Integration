import Database from 'better-sqlite3';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { DB } from './db';
import { DATA_SUBDIRS, relativizeStoredPaths } from './files';
import { getLogger } from './logger';

/**
 * Umzugspaket: eine einzige Datei mit Datenbank **und** allen Dateien aus dem Datenordner
 * (Belege, Angebote, Auftragsbestätigungen, Logo). Technisch eine SQLite-Datenbank (Kopie der
 * App-Datenbank) mit der Zusatztabelle `umzug_dateien`. Dadurch lässt sie sich mit denselben Prüfungen
 * wie eine Sicherung einspielen, und eine normale Sicherung (ohne Dateien) geht auf demselben Weg.
 */

export const MOVE_EXT = 'erpumzug';
const FILES_TABLE = 'umzug_dateien';
const INFO_TABLE = 'umzug_info';

/** Was in einer Datenbank steckt – für die Liste der Sicherungen und als Schutz vor dem Einspielen eines leeren Stands. */
export interface DataSummary {
  orders: number;
  deliveryNotes: number;
  invoices: number;
  projects: number;
  timeEntries: number;
  contacts: number;
  articles: number;
  /** Summe der selbst erfassten Vorgänge (ohne Stammdaten aus SevDesk). */
  own: number;
  /** Anzahl Dateien im Umzugspaket (0 bei normaler Sicherung). */
  files: number;
}

const COUNTS: [keyof DataSummary, string][] = [
  ['orders', 'purchase_orders'],
  ['deliveryNotes', 'delivery_notes'],
  ['invoices', 'supplier_invoices'],
  ['projects', 'projects'],
  ['timeEntries', 'time_entries'],
  ['contacts', 'contacts'],
  ['articles', 'articles'],
  ['files', FILES_TABLE],
];

export function summarizeDb(db: Database.Database): DataSummary {
  const has = (t: string) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t);
  const s = { own: 0 } as DataSummary;
  for (const [key, table] of COUNTS) {
    s[key] = has(table) ? (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n : 0;
  }
  s.own = s.orders + s.deliveryNotes + s.invoices + s.projects + s.timeEntries;
  return s;
}

export function summarizeFile(file: string): DataSummary {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return summarizeDb(db);
  } finally {
    db.close();
  }
}

/** Kurztext wie „12 Bestellungen, 3 Projekte, 340 Kontakte“. */
export function describeSummary(s: DataSummary): string {
  const parts: string[] = [];
  const add = (n: number, one: string, many: string) => n && parts.push(`${n.toLocaleString('de-DE')} ${n === 1 ? one : many}`);
  add(s.orders, 'Bestellung', 'Bestellungen');
  add(s.deliveryNotes, 'Lieferschein', 'Lieferscheine');
  add(s.invoices, 'Lieferantenrechnung', 'Lieferantenrechnungen');
  add(s.projects, 'Projekt', 'Projekte');
  add(s.timeEntries, 'Zeitbuchung', 'Zeitbuchungen');
  add(s.contacts, 'Kontakt', 'Kontakte');
  add(s.articles, 'Artikel', 'Artikel');
  add(s.files, 'Datei', 'Dateien');
  return parts.length ? parts.join(', ') : 'leer';
}

/**
 * Würde das Einspielen von `incoming` sichtbar Daten verlieren? Ja, wenn der aktuelle Stand
 * eigene Vorgänge hat und die Sicherung keine oder weniger als die Hälfte davon.
 */
export function losesData(current: DataSummary, incoming: DataSummary): boolean {
  if (current.own === 0) return false;
  return incoming.own === 0 || incoming.own < current.own / 2;
}

function listDataFiles(dataDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push(full);
    }
  };
  for (const sub of DATA_SUBDIRS) {
    if (sub === 'mails') continue; // Mail-Entwürfe sind nur Zwischenablage für Outlook
    const dir = join(dataDir, sub);
    if (existsSync(dir)) walk(dir);
  }
  return out;
}

/** Schreibt ein Umzugspaket nach `target`. */
export function createMovePackage(db: DB, dataDir: string, target: string, info: Record<string, string> = {}): { files: number; bytes: number } {
  rmSync(target, { force: true });
  db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  const pkg = new Database(target);
  let files = 0;
  try {
    relativizeStoredPaths(pkg);
    pkg.exec(`CREATE TABLE ${FILES_TABLE} (path TEXT PRIMARY KEY, data BLOB NOT NULL, modified TEXT NOT NULL);
              CREATE TABLE ${INFO_TABLE} (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    const insInfo = pkg.prepare(`INSERT INTO ${INFO_TABLE} (key, value) VALUES (?, ?)`);
    const ins = pkg.prepare(`INSERT INTO ${FILES_TABLE} (path, data, modified) VALUES (?, ?, ?)`);
    pkg.transaction(() => {
      for (const [k, v] of Object.entries({ created: new Date().toISOString(), ...info })) insInfo.run(k, v);
      for (const full of listDataFiles(dataDir)) {
        const rel = relative(dataDir, full).split(sep).join('/');
        ins.run(rel, readFileSync(full), statSync(full).mtime.toISOString());
        files++;
      }
    })();
    pkg.exec('VACUUM');
  } finally {
    pkg.close();
  }
  getLogger().info('umzug', 'Umzugspaket erstellt', { target, files });
  return { files, bytes: statSync(target).size };
}

export function isMovePackage(file: string): boolean {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(FILES_TABLE);
  } finally {
    db.close();
  }
}

/**
 * Packt die Dateien eines (bereits gestagten) Umzugspakets in den Datenordner aus und entfernt die
 * Zusatztabellen, sodass eine gewöhnliche App-Datenbank übrig bleibt. Für normale Sicherungen ein No-op.
 * Vorhandene Dateien mit gleichem Namen werden überschrieben (Dateinamen tragen einen Zeitstempel).
 */
export function unpackMovePackage(staged: string, dataDir: string): { files: number } {
  const db = new Database(staged);
  try {
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(FILES_TABLE)) return { files: 0 };
    const root = resolve(dataDir) + sep;
    let files = 0;
    for (const row of db.prepare(`SELECT path, data FROM ${FILES_TABLE}`).iterate() as Iterable<{ path: string; data: Buffer }>) {
      const target = resolve(dataDir, ...row.path.split('/'));
      // Nur in den Datenordner schreiben, nie über „..“ hinaus
      if (!target.startsWith(root)) throw new Error(`Ungültiger Pfad im Umzugspaket: ${row.path}`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, row.data);
      files++;
    }
    db.exec(`DROP TABLE ${FILES_TABLE}; DROP TABLE IF EXISTS ${INFO_TABLE};`);
    relativizeStoredPaths(db);
    db.exec('VACUUM');
    getLogger().info('umzug', 'Umzugspaket ausgepackt', { files });
    return { files };
  } finally {
    db.close();
  }
}
