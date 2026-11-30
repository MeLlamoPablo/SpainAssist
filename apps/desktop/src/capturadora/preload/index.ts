import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('capturadora', {
  state: () => ipcRenderer.invoke('state'),
  onState: (listener: (state: unknown) => void) => {
    ipcRenderer.on('state', (_e, state) => listener(state));
  },
  openChrome: (url: string) => ipcRenderer.invoke('open-chrome', url),
  reset: () => ipcRenderer.invoke('reset'),
  openFolder: () => ipcRenderer.invoke('open-folder'),
  pickCertificate: () => ipcRenderer.invoke('credentials:pick'),
  addCertificate: (file: string, password: string) =>
    ipcRenderer.invoke('credentials:add', file, password),
  removeCertificate: (id: string) => ipcRenderer.invoke('credentials:remove', id),
  selectCertificate: (id: string | null) => ipcRenderer.invoke('credentials:select', id),
  refreshCertificates: () => ipcRenderer.invoke('credentials:refresh'),
});
