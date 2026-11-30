import { app, BrowserWindow, dialog, ipcMain, safeStorage, shell } from 'electron';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { getSetting, openDatabase, setSetting, DB } from '../core/db';
import { ErpService, IPC_METHODS, TokenStore } from '../core/service';

/** Speichert den API-Token mit der Verschlüsselung des Betriebssystems (Keychain/DPAPI/libsecret). */
function createTokenStore(db: DB): TokenStore {
  return {
    get() {
      const enc = getSetting(db, 'sevdesk_token_enc');
      if (enc) {
        try {
          return safeStorage.decryptString(Buffer.from(enc, 'base64'));
        } catch {
          return undefined;
        }
      }
      return getSetting(db, 'sevdesk_token_plain') || undefined;
    },
    set(token: string) {
      if (safeStorage.isEncryptionAvailable()) {
        setSetting(db, 'sevdesk_token_enc', safeStorage.encryptString(token).toString('base64'));
        setSetting(db, 'sevdesk_token_plain', '');
      } else {
        setSetting(db, 'sevdesk_token_plain', token);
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
  service = new ErpService(db, createTokenStore(db));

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
