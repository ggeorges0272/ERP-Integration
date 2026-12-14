// Brücke zum Hauptprozess (siehe src/main/preload.ts). Fachfunktionen laufen über api.call
// und müssen in IPC_METHODS (src/core/service.ts) freigegeben sein.

export interface ErpBridge {
  call<T = any>(method: string, ...args: unknown[]): Promise<T>;
  saveOrderPdf(orderId: number): Promise<string | null>;
  pickInvoiceFile(): Promise<string | null>;
  pickQuoteFile(): Promise<string | null>;
  attachQuote(orderId: number): Promise<any>;
  pickConfirmationFile(): Promise<string | null>;
  parseQuote(file: string): Promise<any>;
  previewDeliveryNotePdf(id: number): Promise<boolean>;
  saveDeliveryNotePdf(id: number): Promise<string | null>;
  openOrderMailDraft(orderId: number, input: { to: string; cc: string; subject: string; body: string }): Promise<string>;
  openDataFile(file: string): Promise<boolean>;
  pickOrderLogo(): Promise<string | null>;
  clearOrderLogo(): Promise<boolean>;
  previewOrderPdf(orderId: number | null): Promise<boolean>;
  openBackupDir(): Promise<string>;
  chooseBackupDir(): Promise<string | null>;
  restoreBackup(name: string | null): Promise<boolean>;
  saveDiagnostics(): Promise<string | null>;
  openLogDir(): Promise<string>;
  openDataDir(): Promise<string>;
  moveDataDir(): Promise<string | null>;
  exportMovePackage(): Promise<string | null>;
}
// Nicht "erp" nennen: contextBridge legt window.erp als globale Bindung an.
export const api = (window as unknown as { erp: ErpBridge }).erp;
