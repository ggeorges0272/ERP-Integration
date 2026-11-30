import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('erp', {
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('erp:call', method, args),
  saveOrderPdf: (orderId: number) => ipcRenderer.invoke('erp:saveOrderPdf', orderId),
  pickInvoiceFile: () => ipcRenderer.invoke('erp:pickInvoiceFile'),
  pickQuoteFile: () => ipcRenderer.invoke('erp:pickQuoteFile'),
  attachQuote: (orderId: number) => ipcRenderer.invoke('erp:attachQuote', orderId),
  pickConfirmationFile: () => ipcRenderer.invoke('erp:pickConfirmationFile'),
  parseQuote: (file: string) => ipcRenderer.invoke('erp:parseQuote', file),
  previewDeliveryNotePdf: (id: number) => ipcRenderer.invoke('erp:previewDeliveryNotePdf', id),
  saveDeliveryNotePdf: (id: number) => ipcRenderer.invoke('erp:saveDeliveryNotePdf', id),
  openOrderMailDraft: (orderId: number, input: unknown) => ipcRenderer.invoke('erp:openOrderMailDraft', orderId, input),
  openDataFile: (file: string) => ipcRenderer.invoke('erp:openDataFile', file),
  pickOrderLogo: () => ipcRenderer.invoke('erp:pickOrderLogo'),
  clearOrderLogo: () => ipcRenderer.invoke('erp:clearOrderLogo'),
  previewOrderPdf: (orderId: number | null) => ipcRenderer.invoke('erp:previewOrderPdf', orderId),
  openBackupDir: () => ipcRenderer.invoke('erp:openBackupDir'),
  chooseBackupDir: () => ipcRenderer.invoke('erp:chooseBackupDir'),
  restoreBackup: (name: string | null) => ipcRenderer.invoke('erp:restoreBackup', name),
  saveDiagnostics: () => ipcRenderer.invoke('erp:saveDiagnostics'),
  openLogDir: () => ipcRenderer.invoke('erp:openLogDir'),
  logError: (info: { message: string; stack?: string; source?: string }) => ipcRenderer.invoke('erp:logRendererError', info),
});
