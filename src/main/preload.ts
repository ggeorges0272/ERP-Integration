import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('erp', {
  call: (method: string, ...args: unknown[]) => ipcRenderer.invoke('erp:call', method, args),
  saveOrderPdf: (orderId: number) => ipcRenderer.invoke('erp:saveOrderPdf', orderId),
  pickInvoiceFile: () => ipcRenderer.invoke('erp:pickInvoiceFile'),
});
