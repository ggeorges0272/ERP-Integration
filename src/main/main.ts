import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { basename, join, resolve, sep } from 'node:path';
import { getSetting, openDatabase, setSetting, DB } from '../core/db';
import { ErpService, IPC_METHODS, TokenStore } from '../core/service';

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
  void win.loadFile(join(__dirname, '..', 'renderer', 'index.html'));
  // Externe Links im Standardbrowser öffnen, nie im App-Fenster.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

/**
 * Datenordner (Datenbank, Belege). Standard ist der Benutzerordner des Betriebssystems;
 * mit der Umgebungsvariable ERP_DATA_DIR lässt er sich frei wählen, z. B. C:\Opt\ERP\Daten.
 * Muss vor "ready" gesetzt werden, damit auch Electrons eigene Dateien dort landen.
 */
const customDataDir = process.env.ERP_DATA_DIR?.trim();
if (customDataDir) {
  mkdirSync(customDataDir, { recursive: true });
  app.setPath('userData', customDataDir);
}

app.whenReady().then(() => {
  const dataDir = app.getPath('userData');
  mkdirSync(join(dataDir, 'belege'), { recursive: true });
  const db = openDatabase(join(dataDir, 'erp.sqlite'));
  service = new ErpService(db, createTokenStore(db), undefined, { smtpPassword: createTokenStore(db, 'smtp_password') });

  ipcMain.handle('erp:call', async (_e, method: string, args: unknown[]) => {
    if (!(IPC_METHODS as readonly string[]).includes(method)) throw new Error(`Unbekannte Funktion ${method}`);
    const fn = (service as unknown as Record<string, (...a: unknown[]) => unknown>)[method];
    const result = await fn.apply(service, Array.isArray(args) ? args : []);
    if (method === 'saveSettings') scheduleSync();
    return result;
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
    return target;
  });

  /** Datei wählen und als Kopie im Datenordner ablegen (Unterordner `sub`). */
  const pickAndCopy = async (e: Electron.IpcMainInvokeEvent, title: string, sub: string, extensions: string[]) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? undefined;
    const res = await dialog.showOpenDialog(win!, { title, properties: ['openFile'], filters: [{ name: title, extensions }] });
    if (res.canceled || !res.filePaths[0]) return null;
    mkdirSync(join(dataDir, sub), { recursive: true });
    const target = join(dataDir, sub, `${Date.now()}_${basename(res.filePaths[0])}`);
    copyFileSync(res.filePaths[0], target);
    return target;
  };
  const QUOTE_EXT = ['pdf', 'png', 'jpg', 'jpeg', 'docx', 'doc', 'xlsx', 'msg', 'eml'];

  ipcMain.handle('erp:pickQuoteFile', (e) => pickAndCopy(e, 'Angebot des Lieferanten wählen', 'angebote', QUOTE_EXT));

  // Angebot auslesen: nur PDFs aus dem Datenordner (dorthin kopiert beim Hochladen).
  ipcMain.handle('erp:parseQuote', async (_e, file: string) => {
    const full = resolve(String(file ?? ''));
    if (!full.startsWith(resolve(dataDir) + sep)) throw new Error('Datei liegt nicht im Datenordner');
    return service.parseQuote(full);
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
    const full = resolve(String(file ?? ''));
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

  createWindow();
  scheduleSync();
  if (service.getSettings().hasToken) void service.syncNow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
