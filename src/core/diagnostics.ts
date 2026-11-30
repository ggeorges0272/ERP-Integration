import { DB, getSetting, SCHEMA_VERSION } from './db';
import { licenseStatus } from './license';
import { outboxSummary } from './outbox';
import { listBackups } from './backup';
import { tailLog } from './logger';

/**
 * Diagnosebericht für den Support: Versionen, Schema, Lizenzstatus (ohne Schlüssel), Datenmengen,
 * Warteschlange zu SevDesk, letzte Ereignisse und Logzeilen. Keine Geschäftsdaten, keine Geheimnisse.
 */

export interface DiagnosticEnv {
  appVersion: string;
  versions: Record<string, string | undefined>;
  platform: string;
  dataDir: string;
  backupDir: string;
  logFile: string;
  debug: boolean;
}

/** Einstellungen, die für die Fehlersuche nützen und nichts Vertrauliches enthalten. */
const SAFE_SETTINGS = [
  'sevdesk_base_url', 'sync_interval_minutes', 'last_pull_at', 'mail_mode', 'smtp_host', 'smtp_port', 'smtp_security',
  'order_prefix', 'delivery_prefix', 'voucher_account_id', 'voucher_tax_rule_id', 'first_start_at', 'backup_dir',
];

const TABLES = [
  'contacts', 'suppliers', 'articles', 'purchase_orders', 'purchase_order_lines', 'goods_receipts', 'supplier_invoices',
  'stock_movements', 'projects', 'project_documents', 'delivery_notes', 'employees', 'time_entries', 'sync_outbox', 'event_log',
];

export function diagnosticReport(db: DB, env: DiagnosticEnv, now = new Date()): string {
  const out: string[] = [];
  const section = (title: string) => out.push('', `== ${title} ==`);
  out.push(`Diagnosebericht erstellt ${now.toISOString()}`);

  section('Programm');
  out.push(`Version: ${env.appVersion}`, `Plattform: ${env.platform}`, `Debug-Modus: ${env.debug ? 'an' : 'aus'}`);
  for (const [k, v] of Object.entries(env.versions)) if (v) out.push(`${k}: ${v}`);
  out.push(`Datenordner: ${env.dataDir}`, `Sicherungen: ${env.backupDir}`, `Logdatei: ${env.logFile}`);

  section('Datenbank');
  const schema = db.pragma('user_version', { simple: true });
  out.push(`Schema: ${schema} von ${SCHEMA_VERSION}`);
  try {
    out.push(`Integrität: ${db.pragma('quick_check', { simple: true })}`);
  } catch (e) {
    out.push(`Integrität: Prüfung fehlgeschlagen (${(e as Error).message})`);
  }
  for (const t of TABLES) {
    try {
      out.push(`${t}: ${(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n}`);
    } catch {
      out.push(`${t}: –`);
    }
  }

  section('Lizenz');
  const lic = licenseStatus(db, now);
  out.push(`${lic.mode} · schreiben ${lic.canWrite ? 'erlaubt' : 'gesperrt'} · ${lic.message}`);

  section('Einstellungen (Auszug)');
  for (const k of SAFE_SETTINGS) {
    const v = getSetting(db, k);
    if (v) out.push(`${k}: ${v}`);
  }
  out.push(`SevDesk-Token hinterlegt: ${getSetting(db, 'sevdesk_token_enc') || getSetting(db, 'sevdesk_token_plain') ? 'ja' : 'nein'}`);

  section('Warteschlange zu SevDesk');
  const o = outboxSummary(db);
  out.push(`offen: ${o.pending}, fehlgeschlagen: ${o.failed}`);
  for (const e of o.entries.slice(0, 30)) {
    out.push(`#${e.id} ${e.type} ${e.status} Versuche ${e.attempts}${e.last_error ? ` – ${e.last_error}` : ''}`);
  }

  section('Sicherungen');
  const backups = listBackups(env.backupDir);
  out.push(`${backups.length} vorhanden${backups[0] ? `, neueste ${backups[0].created} (${backups[0].reason})` : ''}`);

  section('Letzte Ereignisse');
  // Nur Art und Zeitpunkt: die Meldungstexte enthalten Namen von Lieferanten, Artikeln und Empfängern.
  const events = db.prepare('SELECT created_at, type FROM event_log ORDER BY id DESC LIMIT 200').all() as {
    created_at: string;
    type: string;
  }[];
  for (const e of events) out.push(`${e.created_at} ${e.type}`);

  section('Log (letzte Zeilen)');
  out.push(...tailLog(env.logFile, 500));
  // Sicherheitsnetz: falls doch ein Geheimnis in einer Meldung steht
  return out.join('\n').replace(/("?(?:token|password|passwort|authorization)"?\s*[:=]\s*)"?[^",\s}]+"?/gi, (_m, k) => `${k}‹geschwärzt›`) + '\n';
}
