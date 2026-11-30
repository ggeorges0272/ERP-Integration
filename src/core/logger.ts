import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Einfaches Datei-Log mit Rotation (erp.log, erp.1.log … erp.N.log).
 * Geheimnisse (Token, Passwörter, Lizenzschlüssel) werden vor dem Schreiben geschwärzt.
 * Der Kern schreibt über getLogger(); ohne setLogger() geht nichts verloren, es wird nur nicht geschrieben.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(scope: string, msg: string, data?: unknown): void;
  info(scope: string, msg: string, data?: unknown): void;
  warn(scope: string, msg: string, data?: unknown): void;
  error(scope: string, msg: string, data?: unknown): void;
  /** Pfad der aktuellen Logdatei (leer beim Null-Logger). */
  readonly file: string;
  readonly debugEnabled: boolean;
}

const SECRET_KEY = /token|password|passwort|secret|authorization|license_key|lizenzschl|^pass$|_enc$|_plain$/i;
const REDACTED = '‹geschwärzt›';

/** Entfernt Geheimnisse aus beliebigen Daten (rekursiv, nach Schlüsselnamen). */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) && v ? REDACTED : redact(v, depth + 1);
  }
  return out;
}

function format(level: LogLevel, scope: string, msg: string, data: unknown, now: Date): string {
  let extra = '';
  if (data !== undefined) {
    try {
      extra = ' ' + JSON.stringify(redact(data));
    } catch {
      extra = ' [nicht darstellbar]';
    }
    if (extra.length > 4000) extra = extra.slice(0, 4000) + '…';
  }
  return `${now.toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}${extra}\n`;
}

export function createFileLogger(opts: { dir: string; debug?: boolean; maxBytes?: number; maxFiles?: number; now?: () => Date }): Logger {
  const maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
  const maxFiles = opts.maxFiles ?? 5;
  const now = opts.now ?? (() => new Date());
  mkdirSync(opts.dir, { recursive: true });
  const file = join(opts.dir, 'erp.log');
  const rotate = () => {
    try {
      if (!existsSync(file) || statSync(file).size < maxBytes) return;
      rmSync(join(opts.dir, `erp.${maxFiles}.log`), { force: true });
      for (let i = maxFiles - 1; i >= 1; i--) {
        const from = join(opts.dir, `erp.${i}.log`);
        if (existsSync(from)) renameSync(from, join(opts.dir, `erp.${i + 1}.log`));
      }
      renameSync(file, join(opts.dir, 'erp.1.log'));
    } catch {
      /* Rotation darf die App nie stoppen */
    }
  };
  const write = (level: LogLevel) => (scope: string, msg: string, data?: unknown) => {
    if (level === 'debug' && !opts.debug) return;
    try {
      rotate();
      appendFileSync(file, format(level, scope, msg, data, now()));
    } catch {
      /* Log nicht schreibbar (z. B. Platte voll): weiterarbeiten */
    }
  };
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error'), file, debugEnabled: !!opts.debug };
}

const nullLogger: Logger = { debug() {}, info() {}, warn() {}, error() {}, file: '', debugEnabled: false };
let current: Logger = nullLogger;

export function setLogger(logger: Logger | null): void {
  current = logger ?? nullLogger;
}

export function getLogger(): Logger {
  return current;
}

/** Letzte Zeilen der Logdateien (neueste zuletzt), für den Diagnosebericht. */
export function tailLog(file: string, maxLines = 500): string[] {
  if (!file) return [];
  const lines: string[] = [];
  const rotated = file.replace(/erp\.log$/, 'erp.1.log');
  for (const f of [rotated, file]) {
    try {
      if (existsSync(f)) lines.push(...readFileSync(f, 'utf8').split('\n').filter(Boolean));
    } catch {
      /* ignorieren */
    }
  }
  return lines.slice(-maxLines);
}
