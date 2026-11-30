import type { SaApi, SaEvent } from '@sa/shared';
import { contextBridge, ipcRenderer } from 'electron';

// Spain Assist's bridge (`window.sa`, as src/preload/index.ts), for its Mis credenciales
// components: main answers only the vault calls they make.
function cleanError(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  const message = raw
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^[A-Za-z]*Error:\s*/, '');
  return new Error(message || raw);
}

const sa: SaApi = {
  invoke: (method, ...args) =>
    ipcRenderer.invoke('sa:invoke', method, ...args).catch((err: unknown) => {
      throw cleanError(err);
    }),
  on(listener) {
    const handler = (_e: Electron.IpcRendererEvent, event: SaEvent) => listener(event);
    ipcRenderer.on('sa:event', handler);
    return () => ipcRenderer.removeListener('sa:event', handler);
  },
};

contextBridge.exposeInMainWorld('sa', sa);

contextBridge.exposeInMainWorld('capturadora', {
  state: () => ipcRenderer.invoke('state'),
  onState: (listener: (state: unknown) => void) => {
    ipcRenderer.on('state', (_e, state) => listener(state));
  },
  openChrome: () => ipcRenderer.invoke('open-chrome'),
  onAddCertificate: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on('add-certificate', handler);
    return () => ipcRenderer.removeListener('add-certificate', handler);
  },
  addCertificateClosed: () => ipcRenderer.invoke('add-certificate-closed'),
});
