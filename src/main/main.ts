import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { basename, join, resolve, sep } from 'node:path';
import { getSetting, openDatabase, setSetting, DB } from '../core/db';
import { ErpService, IPC_METHODS, TokenStore } from '../core/service';
import { createFileLogger, getLogger, setLogger } from '../core/logger';
import { backupDirFor, createBackup, dailyBackupIfDue, finishRestore, holdPendingOutbox, listBackups, stageRestore } from '../core/backup';
import { diagnosticReport } from '../core/diagnostics';
import { chooseDataDir, copyDataDir, DB_FILE, hasDatabase, writePointer } from '../core/dataDir';
import { relativizeStoredPaths, resolveDataFile, setDataDir, toStoredPath } from '../core/files';
import { createMovePackage, describeSummary, isMovePackage, losesData, MOVE_EXT, summarizeDb, summarizeFile, unpackMovePackage } from '../core/movePackage';

/** Debug-Modus: Start mit --debug oder ERP_DEBUG=1 – ausführliches Log und Entwicklerwerkzeuge. */
const DEBUG = process.argv.includes('--debug') || process.env.ERP_DEBUG === '1';

/** Speichert Geheimnisse (API-Token, SMTP-Passwort) mit der Verschlüsselung des Betriebssystems (Keychain/DPAPI/libsecret). */
function createTokenStore(db: DB, key = 'sevdesk_token'): TokenStore {
  return {
    get() {
      const enc = getSetting(db, `${key}_enc`);
      if (enc) {
        try {
          return safeStorage.decryptString(Buffer.from(enc, 'base64'));
        } catch {
          return undefined;
        }
      }
      return getSetting(db, `${key}_plain`) || undefined;
    },
    unreadable() {
      const enc = getSetting(db, `${key}_enc`);
      if (!enc) return false;
      try {
        safeStorage.decryptString(Buffer.from(enc, 'base64'));
        return false;
      } catch {
        return true;
      }
    },
    set(token: string) {
      if (safeStorage.isEncryptionAvailable()) {
        setSetting(db, `${key}_enc`, safeStorage.encryptString(token).toString('base64'));
        setSetting(db, `${key}_plain`, '');
      } else {
        setSetting(db, `${key}_plain`, token);
      }
    },
  };
}

let service: ErpService;
let syncTimer: NodeJS.Timeout | undefined;

function scheduleSync(): void {
  if (syncTimer) clearInterval(syncTimer);
  const minutes = Math.max(5, Number(getSetting(service.db, 'sync_interval_minutes') || 15));
  syncTimer = setInterval(() => {
    if (service.getSettings().hasToken) void service.syncNow();
  }, minutes * 60_000);
}

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    title: 'SevDesk ERP',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  if (DEBUG) win.webContents.openDevTools({ mode: 'detach' });
  // Strg+Umschalt+I öffnet die Entwicklerwerkzeuge auch ohne Debug-Modus (für den Support).
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.control && input.shift && input.key.toLowerCase() === 'i') win.webContents.toggleDevTools();
  });
  win.webContents.on('render-process-gone', (_e, details) => getLogger().error('renderer', 'Oberfläche abgestürzt', details));
  void win.loadFile(join(__dirname, '..', 'renderer', 'index.html'));
  // Externe Links im Standardbrowser öffnen, nie im App-Fenster.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

/**
 * Datenordner (Datenbank, Belege). Standard ist der Benutzerordner des Betriebssystems
 * (Windows: %APPDATA%\SevDesk ERP). In den Einstellungen lässt er sich verlegen (Verweisdatei im
 * Standardordner), für Entwickler auch per Umgebungsvariable ERP_DATA_DIR. Siehe src/core/dataDir.ts.
 * Muss vor "ready" gesetzt werden, damit auch Electrons eigene Dateien dort landen.
 */
const defaultDataDir = app.getPath('userData');
const { dir: chosenDataDir, source: dataDirSource } = chooseDataDir(defaultDataDir, process.env.ERP_DATA_DIR);
let dataDirError: Error | undefined;
if (dataDirSource !== 'default') {
  try {
    // Ein in der App gewählter Ordner muss samt Datenbank da sein. Sonst ist z. B. das Netzlaufwerk
    // nicht verbunden; ein neu angelegter leerer Ordner würde stillschweigend einen zweiten Datenstand beginnen.
    if (dataDirSource === 'pointer' && !hasDatabase(chosenDataDir)) throw new Error('keine Datenbank gefunden');
    mkdirSync(chosenDataDir, { recursive: true });
    app.setPath('userData', chosenDataDir);
  } catch (e) {
    dataDirError = e as Error;
  }
}

const MOVE_FILTERS = [{ name: 'Umzugspaket oder Sicherung', extensions: [MOVE_EXT, 'sqlite', 'db'] }];
const TOKEN_HINT = 'Aus Sicherheitsgründen sind SevDesk-API-Token und SMTP-Passwort an den alten Rechner gebunden. Bitte unter Einstellungen einmal neu eintragen.';

/**
 * Erster Start ohne Datenbank: anbieten, ein Umzugspaket vom alten Rechner einzuspielen.
 * Liefert eine Meldung für nach dem Start oder null.
 */
async function offerImportOnFirstStart(dbFile: string, dataDir: string): Promise<string | null> {
  for (;;) {
    const { response } = await dialog.showMessageBox({
      type: 'question', title: 'Willkommen bei SevDesk ERP', buttons: ['Neu beginnen', 'Daten vom alten Rechner übernehmen …'], defaultId: 0, cancelId: 0,
      message: 'Haben Sie SevDesk ERP schon auf einem anderen Rechner benutzt?',
      detail: 'Dann erstellen Sie dort unter Einstellungen › Datensicherung ein Umzugspaket, kopieren die Datei hierher (USB-Stick, Netzlaufwerk) und wählen sie jetzt aus.\n\nSonst beginnen Sie mit leeren Daten. Ein Umzugspaket lässt sich auch später noch einspielen.',
    });
    if (response === 0) return null;
    const res = await dialog.showOpenDialog({ title: 'Umzugspaket wählen', properties: ['openFile'], filters: MOVE_FILTERS });
    if (res.canceled || !res.filePaths[0]) continue;
    try {
      const staged = stageRestore(res.filePaths[0], dbFile);
      const { files } = unpackMovePackage(staged, dataDir);
      const content = describeSummary(summarizeFile(staged));
      const { pending } = finishRestore(staged, dbFile);
      getLogger().info('umzug', 'Daten beim ersten Start übernommen', { file: res.filePaths[0], files, pending });
      return `Daten übernommen: ${content}.\n\n${TOKEN_HINT}` +
        (pending ? `\n\n${pending} offene Übertragung(en) an SevDesk sind angehalten. Bitte unter „Synchronisation“ prüfen und freigeben oder verwerfen.` : '');
    } catch (e) {
      rmSync(`${dbFile}.wiederherstellung`, { force: true });
      rmSync(dbFile, { force: true });
      await dialog.showMessageBox({ type: 'error', title: 'Übernahme fehlgeschlagen', message: (e as Error).message, buttons: ['OK'] });
    }
  }
}

process.on('uncaughtException', (err) => getLogger().error('main', 'Unbehandelter Fehler', err));
process.on('unhandledRejection', (reason) => getLogger().error('main', 'Unbehandelte Promise-Ablehnung', reason));

/**
 * Selbsttest für den Installer-Build (CI): lädt SQLite, PDF-Erzeugung und PDF-Lesen im gepackten
 * Programm und beendet sich mit Exit-Code 0/1. Aufruf: `"SevDesk ERP.exe" --selbsttest` mit ERP_DATA_DIR.
 */
async function selfTest(dataDir: string): Promise<void> {
  try {
    const db = openDatabase(join(dataDir, DB_FILE));
    const svc = new ErpService(db, { get: () => undefined, set: () => undefined });
    const pdf = await svc.templatePreviewPdf();
    const { extractPdfLines } = await import('../core/quoteParser');
    const lines = await extractPdfLines(pdf);
    if (!lines.some((l) => /Beispiel Lieferant/.test(l))) throw new Error('PDF-Text nicht gefunden');
    db.close();
    process.stdout.write(`Selbsttest ok: Electron ${process.versions.electron}, ${lines.length} PDF-Zeilen\n`);
    app.exit(0);
  } catch (e) {
    process.stderr.write(`Selbsttest fehlgeschlagen: ${(e as Error).stack}\n`);
    app.exit(1);
  }
}

app.whenReady().then(async () => {
  if (process.argv.includes('--selbsttest')) return selfTest(app.getPath('userData'));
  if (dataDirError) {
    const { response } = await dialog.showMessageBox({
      type: 'error', title: 'Datenordner nicht erreichbar', buttons: dataDirSource === 'pointer' ? ['Beenden', 'Zurück zum Standardordner'] : ['Beenden'], defaultId: 0, cancelId: 0,
      message: `Der Datenordner ${chosenDataDir} ist nicht erreichbar (${dataDirError.message}).`,
      detail: `Ist das Netzlaufwerk bzw. der Ordner verbunden? Dann „Beenden“ und die App neu starten.` +
        (dataDirSource === 'pointer' ? `\n\n„Zurück zum Standardordner“ arbeitet wieder mit ${defaultDataDir}.` : ''),
    });
    if (response === 1 && dataDirSource === 'pointer') {
      // Der Stand im Standardordner ist älter; seine offenen Aufträge können vom verlegten Ordner aus
      // längst übertragen sein: wie beim Wiederherstellen anhalten.
      if (hasDatabase(defaultDataDir)) holdPendingOutbox(join(defaultDataDir, DB_FILE));
      writePointer(defaultDataDir, null);
      app.relaunch();
    }
    app.quit();
    return;
  }
  const dataDir = app.getPath('userData');
  setDataDir(dataDir);
  const log = createFileLogger({ dir: join(dataDir, 'logs'), debug: DEBUG });
  setLogger(log);
  log.info('main', `Start ${app.getName()} ${app.getVersion()}`, {
    electron: process.versions.electron, node: process.versions.node, platform: `${process.platform} ${process.arch}`, debug: DEBUG, dataDir,
  });
  mkdirSync(join(dataDir, 'belege'), { recursive: true });
  const dbFile = join(dataDir, DB_FILE);
  const backupDir = (d: DB) => backupDirFor(d, dataDir);
  const firstStartNote = existsSync(dbFile) ? null : await offerImportOnFirstStart(dbFile, dataDir);
  let db: DB;
  try {
    // Vor jeder Schemaänderung (= nach einem Update) eine Sicherung ziehen.
    db = openDatabase(dbFile, {
      beforeMigrate: (d, from, to) => {
        log.info('db', `Migration ${from} → ${to}`);
        createBackup(d, backupDir(d), 'vor-update');
      },
    });
  } catch (e) {
    log.error('db', 'Datenbank kann nicht geöffnet werden', e);
    dialog.showErrorBox('Datenbank kann nicht geöffnet werden', `${(e as Error).message}\n\nDatei: ${dbFile}\nLog: ${log.file}`);
    app.quit();
    return;
  }
  try {
    const n = relativizeStoredPaths(db);
    if (n) log.info('datenordner', `${n} Dateipfade auf den Datenordner umgestellt`);
  } catch (e) {
    log.error('datenordner', 'Dateipfade nicht umgestellt', e);
  }
  try {
    // Eine leere Datenbank nicht sichern: solche Sicherungen laden nur zum versehentlichen Einspielen ein.
    const sum = summarizeDb(db);
    if (sum.own + sum.contacts + sum.articles > 0) dailyBackupIfDue(db, backupDir(db));
  } catch (e) {
    log.error('backup', 'Tägliche Sicherung fehlgeschlagen', e);
  }
  service = new ErpService(db, createTokenStore(db), undefined, {
    smtpPassword: createTokenStore(db, 'smtp_password'),
    app: { version: app.getVersion(), debug: DEBUG, dataDir, dataDirSource, logFile: log.file },
  });

  ipcMain.handle('erp:call', async (_e, method: string, args: unknown[]) => {
    if (!(IPC_METHODS as readonly string[]).includes(method)) throw new Error(`Unbekannte Funktion ${method}`);
    const fn = (service as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
    const started = Date.now();
    try {
      const result = await fn.apply(service, Array.isArray(args) ? args : []);
      if (method === 'saveSettings') scheduleSync();
      log.debug('ipc', `${method} ok`, { ms: Date.now() - started });
      return result;
    } catch (e) {
      // Fachliche Meldungen (z. B. Eingabe ungültig) sind erwartbar; mit Stack nur im Debug-Modus.
      log.warn('ipc', `${method}: ${(e as Error).message}`, DEBUG ? { stack: (e as Error).stack } : undefined);
      throw e;
    }
  });

  // --- Datensicherung, Diagnose ---------------------------------------------------------
  // Liste, „Jetzt sichern“ und Programminfo laufen über IPC_METHODS (ErpService). Hier nur, was
  // native Dialoge, den Dateimanager oder einen Neustart braucht.
  ipcMain.handle('erp:openBackupDir', () => {
    const dir = backupDir(service.db);
    mkdirSync(dir, { recursive: true });
    return shell.openPath(dir);
  });
  ipcMain.handle('erp:openLogDir', () => shell.openPath(join(dataDir, 'logs')));
  ipcMain.handle('erp:chooseBackupDir', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const res = await dialog.showOpenDialog(win!, { title: 'Ordner für Sicherungen wählen (z. B. NAS)', properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths[0]) return null;
    const dir = res.filePaths[0];
    // gleich eine Sicherung schreiben, damit Schreibrechte sofort geprüft sind
    createBackup(service.db, dir, 'manuell');
    setSetting(service.db, 'backup_dir', dir);
    log.info('backup', 'Sicherungsordner geändert', { dir });
    return dir;
  });
  /** Spielt eine Sicherung ein (aus der Liste oder eine gewählte Datei) und startet die App neu. */
  ipcMain.handle('erp:restoreBackup', async (e, name: string | null) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    let file: string | undefined;
    if (name) {
      file = listBackups(backupDir(service.db)).find((b) => b.name === name)?.file;
      if (!file) throw new Error('Sicherung nicht gefunden');
    } else {
      const res = await dialog.showOpenDialog(win!, { title: 'Sicherung oder Umzugspaket wählen', properties: ['openFile'], filters: MOVE_FILTERS });
      if (res.canceled || !res.filePaths[0]) return false;
      file = res.filePaths[0];
    }
    // Erst eine geprüfte Kopie neben die Datenbank legen: die Sicherung „vor Wiederherstellung“
    // räumt alte Sicherungen auf und könnte sonst genau die gewählte Quelle löschen.
    const staged = stageRestore(file, dbFile);
    let incoming, isPackage;
    try {
      incoming = summarizeFile(staged);
      isPackage = isMovePackage(staged);
    } catch (err) {
      rmSync(staged, { force: true });
      throw err;
    }
    const current = summarizeDb(service.db);
    const risky = losesData(current, incoming);
    const what = isPackage ? 'das Umzugspaket' : 'die Sicherung';
    const detail = [
      `Aktueller Stand: ${describeSummary(current)}`,
      `${isPackage ? 'Umzugspaket' : 'Sicherung'}: ${describeSummary(incoming)}`,
      '',
      'Der aktuelle Stand wird vorher selbst gesichert. Die App startet danach neu. Änderungen, die seitdem an SevDesk übertragen wurden, bleiben in SevDesk erhalten. Offene Übertragungen werden angehalten, bis sie unter „Synchronisation“ freigegeben oder verworfen werden.',
      ...(isPackage ? ['', TOKEN_HINT] : []),
    ].join('\n');
    // Wer einen deutlich leereren Stand wählt, hat sich meist vergriffen: dann ist „Abbrechen“ vorausgewählt und steht vorn.
    const answer = risky
      ? await dialog.showMessageBox(win!, {
        type: 'warning', buttons: ['Abbrechen', 'Trotzdem ersetzen'], defaultId: 0, cancelId: 0,
        title: 'Achtung: weniger Daten',
        message: `Achtung: ${what} „${basename(file)}“ enthält deutlich weniger Daten als der aktuelle Stand. Wirklich ersetzen?`,
        detail,
      }).then((r) => ({ response: r.response === 1 ? 0 : 1 }))
      : await dialog.showMessageBox(win!, {
        type: 'warning', buttons: ['Wiederherstellen', 'Abbrechen'], defaultId: 1, cancelId: 1,
        title: isPackage ? 'Umzugspaket einspielen' : 'Sicherung wiederherstellen',
        message: `Den aktuellen Datenstand durch ${what} „${basename(file)}“ ersetzen?`,
        detail,
      });
    if (answer.response !== 0) {
      rmSync(staged, { force: true });
      return false;
    }
    try {
      createBackup(service.db, backupDir(service.db), 'vor-wiederherstellung');
    } catch (err) {
      rmSync(staged, { force: true });
      throw err;
    }
    if (syncTimer) clearInterval(syncTimer);
    service.db.close();
    try {
      const { files } = unpackMovePackage(staged, dataDir);
      const { pending } = finishRestore(staged, dbFile);
      log.info('backup', 'Sicherung wiederhergestellt, Neustart', { file, pending, files });
    } catch (err) {
      log.error('backup', 'Wiederherstellung fehlgeschlagen', err);
      dialog.showErrorBox('Wiederherstellung fehlgeschlagen', `${(err as Error).message}\n\nDie App startet neu.`);
    }
    app.relaunch();
    app.exit(0);
    return true;
  });
  ipcMain.handle('erp:saveDiagnostics', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    const res = await dialog.showSaveDialog(win!, {
      title: 'Diagnosebericht speichern', defaultPath: `Diagnose_${stamp}.txt`, filters: [{ name: 'Text', extensions: ['txt'] }],
    });
    if (res.canceled || !res.filePath) return null;
    writeFileSync(res.filePath, diagnosticReport(service.db, {
      appVersion: app.getVersion(), versions: { ...process.versions }, platform: `${process.platform} ${process.arch}`,
      dataDir, backupDir: backupDir(service.db), logFile: log.file, debug: DEBUG,
    }));
    shell.showItemInFolder(res.filePath);
    return res.filePath;
  });

  ipcMain.handle('erp:saveOrderPdf', async (e, orderId: number) => {
    const order = service.getOrder(orderId);
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const res = await dialog.showSaveDialog(win!, {
      title: 'Bestellung als PDF speichern',
      defaultPath: `Bestellung_${order.number}.pdf`,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (res.canceled || !res.filePath) return null;
    writeFileSync(res.filePath, await service.orderPdf(orderId));
    void shell.openPath(res.filePath);
    return res.filePath;
  });

  ipcMain.handle('erp:pickInvoiceFile', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const res = await dialog.showOpenDialog(win!, {
      title: 'Rechnungsdatei wählen',
      properties: ['openFile'],
      filters: [{ name: 'Belege', extensions: ['pdf', 'png', 'jpg', 'jpeg'] }],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    // Kopie im App-Ordner ablegen, damit die Datei beim späteren Upload noch existiert.
    const target = join(dataDir, 'belege', `${Date.now()}_${basename(res.filePaths[0])}`);
    copyFileSync(res.filePaths[0], target);
    return toStoredPath(target);
  });

  /** Datei wählen und als Kopie im Datenordner ablegen (Unterordner `sub`). */
  const pickAndCopy = async (e: Electron.IpcMainInvokeEvent, title: string, sub: string, extensions: string[]) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const res = await dialog.showOpenDialog(win!, { title, properties: ['openFile'], filters: [{ name: title, extensions }] });
    if (res.canceled || !res.filePaths[0]) return null;
    mkdirSync(join(dataDir, sub), { recursive: true });
    const target = join(dataDir, sub, `${Date.now()}_${basename(res.filePaths[0])}`);
    copyFileSync(res.filePaths[0], target);
    // relativ zum Datenordner speichern, damit der Verweis einen Umzug übersteht
    return toStoredPath(target);
  };
  const QUOTE_EXT = ['pdf', 'png', 'jpg', 'jpeg', 'docx', 'doc', 'xlsx', 'msg', 'eml'];

  ipcMain.handle('erp:pickQuoteFile', (e) => pickAndCopy(e, 'Angebot des Lieferanten wählen', 'angebote', QUOTE_EXT));

  // Angebot auslesen: nur PDFs aus dem Datenordner (dorthin kopiert beim Hochladen).
  ipcMain.handle('erp:parseQuote', async (_e, file: string) => {
    const full = resolve(resolveDataFile(String(file ?? '')));
    if (!full.startsWith(resolve(dataDir) + sep)) throw new Error('Datei liegt nicht im Datenordner');
    try {
      return await service.parseQuote(full);
    } catch (e) {
      log.error('angebot', 'Angebot nicht auslesbar', e);
      throw e;
    }
  });

  // Bestell-Mail als Entwurf: .eml im Datenordner ablegen und im Standard-Mailprogramm öffnen.
  ipcMain.handle('erp:openOrderMailDraft', async (_e, orderId: number, input: { to: string; cc: string; subject: string; body: string }) => {
    const { eml, fileName } = await service.orderMailEml(orderId, input);
    mkdirSync(join(dataDir, 'mails'), { recursive: true });
    const file = join(dataDir, 'mails', `${Date.now()}_${fileName}`);
    writeFileSync(file, eml);
    const err = await shell.openPath(file);
    if (err) throw new Error(`Mailprogramm konnte nicht geöffnet werden: ${err}. Die Datei liegt unter ${file}`);
    return file;
  });

  ipcMain.handle('erp:pickConfirmationFile', (e) =>
    pickAndCopy(e, 'Auftragsbestätigung des Lieferanten wählen', 'auftragsbestaetigungen', QUOTE_EXT));

  ipcMain.handle('erp:attachQuote', async (e, orderId: number) => {
    const file = await pickAndCopy(e, 'Angebot des Lieferanten wählen', 'angebote', QUOTE_EXT);
    return file ? service.attachQuote(orderId, file) : null;
  });

  // Öffnet nur Dateien aus dem Datenordner (Angebote, Belege), nie beliebige Pfade aus der Oberfläche.
  ipcMain.handle('erp:openDataFile', async (_e, file: string) => {
    const full = resolve(resolveDataFile(String(file ?? '')));
    const root = resolve(dataDir) + sep;
    if (!full.startsWith(root)) throw new Error('Datei liegt nicht im Datenordner');
    const err = await shell.openPath(full);
    if (err) throw new Error(err);
    return true;
  });

  ipcMain.handle('erp:pickOrderLogo', async (e) => {
    const file = await pickAndCopy(e, 'Logo wählen', 'vorlage', ['png', 'jpg', 'jpeg']);
    if (file) service.setOrderLogo(file);
    return file;
  });
  /** Zeigt ein PDF im eigenen Fenster (eingebauter PDF-Betrachter); die Temp-Datei wird beim Schließen entfernt. */
  const showPdf = async (e: Electron.IpcMainInvokeEvent, pdf: Buffer, title: string) => {
    const file = join(app.getPath('temp'), `ERP-Vorschau-${Date.now()}.pdf`);
    writeFileSync(file, pdf);
    const parent = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const preview = new BrowserWindow({
      width: 900,
      height: 1100,
      parent,
      title,
      webPreferences: { plugins: true, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    preview.setMenuBarVisibility(false);
    preview.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    preview.on('closed', () => {
      try {
        rmSync(file, { force: true });
      } catch {
        /* Datei noch gesperrt: bleibt im Temp-Ordner */
      }
    });
    await preview.loadURL(pathToFileURL(file).href);
    return true;
  };
  // orderId null = Bestellvorlage mit Beispiel.
  ipcMain.handle('erp:previewOrderPdf', async (e, orderId: number | null) =>
    showPdf(
      e,
      orderId ? await service.orderPdf(orderId) : await service.templatePreviewPdf(),
      orderId ? `Vorschau Bestellung ${service.getOrder(orderId).number}` : 'Vorschau Bestellvorlage',
    ));
  ipcMain.handle('erp:previewDeliveryNotePdf', async (e, id: number) =>
    showPdf(e, await service.deliveryNotePdf(id), `Vorschau Lieferschein ${service.getDeliveryNote(id).number}`));
  ipcMain.handle('erp:saveDeliveryNotePdf', async (e, id: number) => {
    const note = service.getDeliveryNote(id);
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const res = await dialog.showSaveDialog(win!, {
      title: 'Lieferschein als PDF speichern',
      defaultPath: `Lieferschein_${note.number}.pdf`,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    });
    if (res.canceled || !res.filePath) return null;
    writeFileSync(res.filePath, await service.deliveryNotePdf(id));
    void shell.openPath(res.filePath);
    return res.filePath;
  });

  ipcMain.handle('erp:clearOrderLogo', () => (service.setOrderLogo(null), true));

  // --- Datenordner und Umzug -----------------------------------------------------------
  ipcMain.handle('erp:openDataDir', () => shell.openPath(dataDir));

  /** Umzugspaket (Datenbank + Belege, Angebote, Logo in einer Datei) für einen neuen Rechner speichern. */
  ipcMain.handle('erp:exportMovePackage', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const res = await dialog.showSaveDialog(win!, {
      title: 'Umzugspaket speichern',
      defaultPath: join(app.getPath('desktop'), `SevDesk-ERP-Umzug_${new Date().toISOString().slice(0, 10)}.${MOVE_EXT}`),
      filters: [{ name: 'Umzugspaket', extensions: [MOVE_EXT] }],
    });
    if (res.canceled || !res.filePath) return null;
    let result;
    try {
      result = createMovePackage(service.db, dataDir, res.filePath, { appVersion: app.getVersion() });
    } catch (err) {
      rmSync(res.filePath, { force: true });
      log.error('umzug', 'Umzugspaket nicht erstellt', err);
      throw err;
    }
    shell.showItemInFolder(res.filePath);
    await dialog.showMessageBox(win!, {
      type: 'info', title: 'Umzugspaket gespeichert', buttons: ['OK'],
      message: `Umzugspaket gespeichert (${describeSummary(summarizeDb(service.db))}, ${result.files} Dateien, ${(result.bytes / 1024 / 1024).toLocaleString('de-DE', { maximumFractionDigits: 1 })} MB).`,
      detail: 'So geht es weiter:\n1. Datei auf den neuen Rechner kopieren (USB-Stick, Netzlaufwerk).\n2. Dort SevDesk ERP installieren und starten.\n3. Beim ersten Start „Daten vom alten Rechner übernehmen“ wählen.\n\nArbeiten Sie danach nicht mehr auf diesem Rechner weiter, sonst laufen die Datenstände auseinander.',
    });
    return res.filePath;
  });

  /** Datenordner verlegen: Daten in einen neuen Ordner kopieren (oder vorhandene Daten dort benutzen) und neu starten. */
  ipcMain.handle('erp:moveDataDir', async (e) => {
    if (dataDirSource === 'env') {
      throw new Error('Der Datenordner ist über die Umgebungsvariable ERP_DATA_DIR festgelegt. Bitte diese zuerst entfernen (Systemsteuerung › Umgebungsvariablen), dann die App neu starten.');
    }
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const res = await dialog.showOpenDialog(win!, { title: 'Neuen Datenordner wählen', properties: ['openDirectory', 'createDirectory'] });
    if (res.canceled || !res.filePaths[0]) return null;
    const target = resolve(res.filePaths[0]);
    if (target === resolve(dataDir)) return null;
    const current = summarizeDb(service.db);
    if (hasDatabase(target)) {
      const there = summarizeFile(join(target, DB_FILE));
      const risky = losesData(current, there);
      const { response } = await dialog.showMessageBox(win!, {
        type: risky ? 'warning' : 'question', buttons: ['Abbrechen', 'Diesen Ordner verwenden'], defaultId: 0, cancelId: 0,
        title: 'Datenordner wechseln',
        message: `In ${target} liegen bereits Daten. ${risky ? 'Achtung: deutlich weniger als im aktuellen Ordner! ' : ''}Künftig mit diesen Daten arbeiten?`,
        detail: `Dort: ${describeSummary(there)}\nAktuell: ${describeSummary(current)}\n\nDer aktuelle Ordner bleibt unverändert liegen, wird aber nicht mehr benutzt. Die App startet neu.`,
      });
      if (response !== 1) return null;
      // Der Stand dort kann noch Aufträge enthalten, die inzwischen von hier aus übertragen wurden
      // (z. B. ein Bestandsdelta): wie beim Wiederherstellen anhalten, bis sie geprüft sind.
      holdPendingOutbox(join(target, DB_FILE));
    } else {
      const { response } = await dialog.showMessageBox(win!, {
        type: 'question', buttons: ['Abbrechen', 'Kopieren und wechseln'], defaultId: 1, cancelId: 0,
        title: 'Datenordner verlegen',
        message: `Daten nach ${target} kopieren und künftig dort arbeiten?`,
        detail: `Kopiert werden Datenbank (${describeSummary(current)}), Belege, Angebote, Auftragsbestätigungen, Logo und Sicherungen. Der alte Ordner ${dataDir} bleibt als Kopie liegen.${resolve(dataDir) === resolve(defaultDataDir) ? ` Bitte die Datei datenordner.json darin nicht löschen: sie merkt sich den neuen Ort.` : ''} Die App startet neu.`,
      });
      if (response !== 1) return null;
      copyDataDir(service.db, dataDir, target);
    }
    writePointer(defaultDataDir, target);
    log.info('datenordner', 'Datenordner gewechselt, Neustart', { from: dataDir, to: target });
    if (syncTimer) clearInterval(syncTimer);
    service.db.close();
    app.relaunch();
    app.exit(0);
    return target;
  });

  createWindow();
  if (firstStartNote) void dialog.showMessageBox({ type: 'info', title: 'Daten übernommen', message: firstStartNote, buttons: ['OK'] });
  scheduleSync();
  if (service.getSettings().hasToken) void service.syncNow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
