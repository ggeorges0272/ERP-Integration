import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { getSetting, openDatabase, setSetting } from '../src/core/db';
import { setLogger } from '../src/core/logger';
import { finishRestore, holdPendingOutbox, stageRestore } from '../src/core/backup';
import { enqueue, outboxHeldSince } from '../src/core/outbox';
import { legacyToRelative, relativizeStoredPaths, resolveDataFile, setDataDir, toStoredPath } from '../src/core/files';
import { createMovePackage, describeSummary, isMovePackage, losesData, summarizeDb, summarizeFile, unpackMovePackage } from '../src/core/movePackage';
import { chooseDataDir, copyDataDir, readPointer, writePointer } from '../src/core/dataDir';
import { createSupplier } from '../src/core/masterdata';
import { attachQuote, createOrder } from '../src/core/purchasing';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'erp-umzug-')); });
afterEach(() => { setLogger(null); setDataDir(undefined); rmSync(dir, { recursive: true, force: true }); });

describe('Dateipfade relativ zum Datenordner', () => {
  it('kürzt alte absolute Pfade, auch von anderen Rechnern', () => {
    expect(legacyToRelative('C:\\Users\\georg\\AppData\\Roaming\\SevDesk ERP\\angebote\\1733_A-1.pdf')).toBe('angebote/1733_A-1.pdf');
    expect(legacyToRelative('C:/Opt/ERP/Daten/Vorlage/logo.png')).toBe('Vorlage/logo.png');
    expect(legacyToRelative('/home/x/.config/SevDesk ERP/belege/r.pdf')).toBe('belege/r.pdf');
    expect(legacyToRelative('\\\\nas\\erp\\auftragsbestaetigungen\\ab.pdf')).toBe('auftragsbestaetigungen/ab.pdf');
    expect(legacyToRelative('angebote/1733_A-1.pdf')).toBeNull(); // schon relativ
    expect(legacyToRelative('C:\\Fremd\\datei.pdf')).toBeNull(); // nicht im Datenordner
    expect(legacyToRelative('C:\\Daten\\angebote')).toBeNull(); // Ordner ohne Datei
  });

  it('übersetzt gespeicherte Pfade in beide Richtungen', () => {
    setDataDir(dir);
    expect(toStoredPath(join(dir, 'angebote', 'a.pdf'))).toBe('angebote/a.pdf');
    expect(resolveDataFile('angebote/a.pdf')).toBe(join(dir, 'angebote', 'a.pdf'));
    const outside = join(tmpdir(), 'woanders.pdf');
    expect(toStoredPath(outside)).toBe(outside);
    expect(resolveDataFile(outside)).toBe(outside);
  });

  it('stellt Datenbankeinträge beim Start um (idempotent)', () => {
    const db = openDatabase(join(dir, 'erp.sqlite'));
    const s = createSupplier(db, { name: 'Vinyas GmbH' });
    const o = createOrder(db, { supplier_id: s.id, lines: [{ description: 'Teil', quantity: 1, unit_price_net: 5 }] });
    attachQuote(db, o.id, 'C:\\Users\\alt\\AppData\\Roaming\\SevDesk ERP\\angebote\\1_A.pdf');
    setSetting(db, 'order_logo_file', 'C:\\Opt\\ERP\\Daten\\vorlage\\2_logo.png');
    expect(relativizeStoredPaths(db)).toBe(2);
    expect(relativizeStoredPaths(db)).toBe(0);
    expect(db.prepare('SELECT quote_file FROM purchase_orders').get()).toEqual({ quote_file: 'angebote/1_A.pdf' });
    expect(getSetting(db, 'order_logo_file')).toBe('vorlage/2_logo.png');
    db.close();
  });
});

describe('Umzugspaket', () => {
  it('nimmt Datenbank und Dateien mit und spielt sie auf einem neuen Rechner ein', () => {
    const oldDir = join(dir, 'alt');
    const newDir = join(dir, 'neu');
    mkdirSync(join(oldDir, 'angebote'), { recursive: true });
    mkdirSync(join(oldDir, 'vorlage'), { recursive: true });
    mkdirSync(join(oldDir, 'mails'), { recursive: true });
    writeFileSync(join(oldDir, 'angebote', '1_A.pdf'), 'PDF-Angebot');
    writeFileSync(join(oldDir, 'vorlage', '2_logo.png'), 'PNG');
    writeFileSync(join(oldDir, 'mails', 'entwurf.eml'), 'nicht mitnehmen');
    const db = openDatabase(join(oldDir, 'erp.sqlite'));
    const s = createSupplier(db, { name: 'Vinyas GmbH' });
    const o = createOrder(db, { supplier_id: s.id, lines: [{ description: 'Teil', quantity: 1, unit_price_net: 5 }] });
    attachQuote(db, o.id, join(oldDir, 'angebote', '1_A.pdf')); // alter Stand: absoluter Pfad
    setSetting(db, 'order_logo_file', 'vorlage/2_logo.png');

    const pkgFile = join(dir, 'Umzug.erpumzug');
    const r = createMovePackage(db, oldDir, pkgFile, { appVersion: 'test' });
    expect(r.files).toBe(2);
    expect(r.bytes).toBeGreaterThan(0);
    expect(isMovePackage(pkgFile)).toBe(true);
    expect(summarizeFile(pkgFile)).toMatchObject({ orders: 1, files: 2, own: 1 });
    db.close();

    // neuer Rechner: leerer Datenordner
    mkdirSync(newDir);
    const dbFile = join(newDir, 'erp.sqlite');
    const staged = stageRestore(pkgFile, dbFile);
    expect(unpackMovePackage(staged, newDir)).toEqual({ files: 2 });
    finishRestore(staged, dbFile);
    expect(readFileSync(join(newDir, 'angebote', '1_A.pdf'), 'utf8')).toBe('PDF-Angebot');
    expect(existsSync(join(newDir, 'mails', 'entwurf.eml'))).toBe(false);
    const moved = openDatabase(dbFile);
    expect(moved.prepare('SELECT quote_file FROM purchase_orders').get()).toEqual({ quote_file: 'angebote/1_A.pdf' });
    expect(moved.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'umzug_dateien'`).get()).toBeUndefined();
    setDataDir(newDir);
    expect(readFileSync(resolveDataFile(getSetting(moved, 'order_logo_file')!), 'utf8')).toBe('PNG');
    moved.close();
  });

  it('weist Pfade außerhalb des Datenordners ab', () => {
    const pkgFile = join(dir, 'boese.erpumzug');
    const db = openDatabase(pkgFile);
    db.exec(`CREATE TABLE umzug_dateien (path TEXT PRIMARY KEY, data BLOB NOT NULL, modified TEXT NOT NULL)`);
    db.prepare('INSERT INTO umzug_dateien VALUES (?, ?, ?)').run('../ausserhalb.txt', Buffer.from('x'), '');
    db.close();
    mkdirSync(join(dir, 'daten'));
    expect(() => unpackMovePackage(pkgFile, join(dir, 'daten'))).toThrow(/Ungültiger Pfad/);
    expect(existsSync(join(dir, 'ausserhalb.txt'))).toBe(false);
  });

  it('erkennt, wenn eine Sicherung deutlich weniger Daten enthält', () => {
    const db = openDatabase(join(dir, 'erp.sqlite'));
    const empty = summarizeDb(db);
    expect(describeSummary(empty)).toBe('leer');
    const s = createSupplier(db, { name: 'Vinyas GmbH' });
    for (let i = 0; i < 4; i++) createOrder(db, { supplier_id: s.id, lines: [{ description: 'Teil', quantity: 1, unit_price_net: 5 }] });
    const full = summarizeDb(db);
    expect(describeSummary(full)).toBe('4 Bestellungen');
    expect(losesData(full, empty)).toBe(true);
    expect(losesData(full, { ...full, orders: 1, own: 1 })).toBe(true);
    expect(losesData(full, { ...full, orders: 3, own: 3 })).toBe(false);
    expect(losesData(empty, full)).toBe(false);
    db.close();
  });
});

describe('Datenordner', () => {
  it('Umgebungsvariable vor Verweisdatei vor Standard', () => {
    const def = join(dir, 'standard');
    expect(chooseDataDir(def, undefined)).toEqual({ dir: def, source: 'default' });
    writePointer(def, join(dir, 'Opt', 'Daten'));
    expect(chooseDataDir(def, '')).toEqual({ dir: join(dir, 'Opt', 'Daten'), source: 'pointer' });
    expect(chooseDataDir(def, join(dir, 'env'))).toEqual({ dir: join(dir, 'env'), source: 'env' });
    writePointer(def, def); // zurück zum Standard
    expect(readPointer(def)).toBeUndefined();
    writeFileSync(join(def, 'datenordner.json'), 'kaputt');
    expect(chooseDataDir(def, undefined).source).toBe('default');
  });

  it('kopiert Daten in einen neuen Ordner und lässt den alten stehen', () => {
    const from = join(dir, 'alt');
    mkdirSync(join(from, 'belege'), { recursive: true });
    writeFileSync(join(from, 'belege', 'r.pdf'), 'Rechnung');
    const db = openDatabase(join(from, 'erp.sqlite'));
    createSupplier(db, { name: 'Vinyas GmbH' });
    const to = join(dir, 'neu');
    copyDataDir(db, from, to);
    expect(readFileSync(join(to, 'belege', 'r.pdf'), 'utf8')).toBe('Rechnung');
    const copy = new Database(join(to, 'erp.sqlite'), { readonly: true });
    expect(copy.prepare('SELECT name FROM suppliers').get()).toEqual({ name: 'Vinyas GmbH' });
    copy.close();
    expect(existsSync(join(from, 'belege', 'r.pdf'))).toBe(true);
    expect(() => copyDataDir(db, from, to)).toThrow(/bereits eine Datenbank/);
    expect(() => copyDataDir(db, from, join(from, 'unter'))).toThrow(/nicht im alten/);
    // Zurückwechseln auf einen alten Stand mit offenen Aufträgen: Übertragung anhalten
    enqueue(db, 'stock_delta', { articleId: 1, delta: 5 });
    db.close();
    expect(holdPendingOutbox(join(from, 'erp.sqlite'))).toEqual({ pending: 2 }); // Lieferant anlegen + Bestandsdelta
    const old = openDatabase(join(from, 'erp.sqlite'));
    expect(outboxHeldSince(old)).toBeTruthy();
    old.close();
  });
});
