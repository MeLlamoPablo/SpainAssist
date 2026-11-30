/**
 * Capturadora de trámite (throwaway branch): a small app that records a procedure a person does
 * by hand in our Chromium, so that we can build SpainBench mock sites and evals from it.
 *
 * - "Abrir Chrome" opens the bundled Chromium (Chrome for Testing) on one persistent profile:
 *   cookies, storage, IndexedDB, cache and the open tabs stay between launches, and "Empezar de
 *   cero" deletes it.
 * - Mis credenciales: `.p12`/`.pfx` files and the OS store's certificates, for TLS logins (the
 *   sa-sidecar) and AutoFirma signatures (the @sa/signer shim, approved in a dialog).
 * - Everything is captured (`@sa/browser` capture mode with the person's own actions) and sent
 *   to the collector at COLLECTOR_URL as it is saved (`uploader.ts`), so even an unfinished run
 *   can be recovered.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CERTIFICATE_ORIGINS, type DownloadedFile, PlaywrightBrowserService } from '@sa/browser';
import type { AfirmaSignatureSummary, SigningKey } from '@sa/shared';
import { Sidecar, sidecarBinaryPath } from '@sa/sidecar';
import { AUTOSCRIPT_SHIM_SOURCE, createAfirmaHandler } from '@sa/signer';
import { app, BrowserWindow, dialog, ipcMain, net, safeStorage, shell } from 'electron';
import { signatureFont } from '../../main/app/pdf-fonts';
import { bundledChromiumPath } from '../../main/browser/bundled';
import { DNIE_AUTHORITIES } from '../../main/companion/dnie-chain';
import { createLogger } from '../../main/core/logger';
import { hostOf } from '../../main/core/util';
import { openKeychain } from '../../main/os-certificates/keychain';
import type { OsKeyStore } from '../../main/os-certificates/store';
import { openWindowsStore } from '../../main/os-certificates/windows-store';
import { Credentials } from './credentials';
import { Uploader } from './uploader';

/** The collector (services/capturadora-collector, infra/capturadora). */
const COLLECTOR_URL = 'https://capturas.spainassist.es';
/** Keeps random scanners out of the collector; not a secret (it ships in the app). */
const COLLECTOR_KEY = 'capturadora-7f3c1e9a5b2d4086';
/** The one procedure of this app. */
const PID = 'tramite';
const START_URL = 'https://www.google.es';
/** A run is saved this long after the last action by hand, and at least this often. */
const SAVE_AFTER_ACTION_MS = 15_000;
const SAVE_EVERY_MS = 3 * 60_000;

app.setName('Capturadora de trámite');
if (!app.requestSingleInstanceLock()) app.quit();

const userData = app.getPath('userData');
const dirs = {
  profile: path.join(userData, 'profile'),
  captures: path.join(userData, 'captures'),
  scratch: path.join(userData, 'scratch'),
  downloads: path.join(userData, 'downloads-staging'),
  credentials: path.join(userData, 'credentials'),
  logs: path.join(userData, 'logs'),
};

const logger = createLogger({ dir: dirs.logs, level: 'info', console: !app.isPackaged });
let window: BrowserWindow | undefined;
let service: PlaywrightBrowserService | undefined;
let sidecar: Sidecar | undefined;
let uploader: Uploader | undefined;
let credentials: Credentials | undefined;
let selected: string | undefined;
/** Origins where the selected certificate is turned on. */
const certificateOrigins = new Set<string>(CERTIFICATE_ORIGINS);
/** Hosts the person already let use the certificate in this run of the app. */
const consented = new Set<string>();
let chromeOpen = false;
let lastSave = Date.now();
let saveTimer: NodeJS.Timeout | undefined;
let message = '';

async function installId(): Promise<string> {
  const file = path.join(userData, 'install.json');
  try {
    const { id } = JSON.parse(await fs.readFile(file, 'utf8')) as { id?: string };
    if (id) return id;
  } catch {}
  const id = randomUUID();
  await fs.writeFile(file, JSON.stringify({ id }), { mode: 0o600 });
  return id;
}

function state() {
  return {
    chromeOpen,
    message,
    selected,
    certificatesAvailable: !!sidecar,
    credentials: credentials?.list() ?? [],
    upload: uploader?.status,
  };
}

function push(): void {
  window?.webContents.send('state', state());
}

function say(text: string): void {
  message = text;
  push();
}

function event(type: string, data: Record<string, unknown> = {}): void {
  logger.info(type, data);
  uploader?.event(type, data);
}

async function ask(
  title: string,
  detail: string,
  buttons: string[],
  cancelId = buttons.length - 1,
): Promise<number> {
  const options = { type: 'question' as const, title, message: title, detail, buttons, cancelId };
  const { response } = window
    ? await dialog.showMessageBox(window, options)
    : await dialog.showMessageBox(options);
  return response;
}

/** Lets the person pick a certificate (`selected` first); undefined when they cancel. */
async function chooseCertificate(title: string, detail: string): Promise<string | undefined> {
  const usable = (credentials?.list() ?? []).filter((c) => !c.expired);
  if (!usable.length) {
    await ask(title, `${detail}\n\nNo tienes certificados: añade uno en Mis credenciales.`, [
      'Entendido',
    ]);
    return undefined;
  }
  usable.sort((a, b) => (a.id === selected ? -1 : b.id === selected ? 1 : 0));
  const choice = await ask(title, detail, [
    ...usable.map((c) => `${c.holder} (${c.issuer})`),
    'Cancelar',
  ]);
  return usable[choice]?.id;
}

async function save(): Promise<void> {
  lastSave = Date.now();
  if (!service?.isOpen(PID)) return;
  await service.finishCapture(PID).catch((err) => logger.warn('save failed', { error: `${err}` }));
  void uploader?.scan();
}

function scheduleSaveAfterAction(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = undefined;
    void save();
  }, SAVE_AFTER_ACTION_MS);
}

async function applyCertificate(id: string | undefined): Promise<void> {
  selected = id;
  push();
  if (!service || !sidecar || !credentials) return;
  if (!id) {
    // biome-ignore lint/correctness/useHookAtTopLevel: turns the certificate off, not a React hook.
    await service.useClientCertificate(PID, null).catch(() => {});
    return;
  }
  const creds = credentials;
  const identity = creds.identity(id, async (host) => {
    if (consented.has(host)) return;
    const ok = await ask(
      'Identificarte con tu certificado',
      `${host} pide tu certificado para identificarte.\n\nCertificado: ${creds.describe(id)}`,
      ['Permitir', 'No permitir'],
    );
    event('certificate.consent', { host, allowed: ok === 0 });
    if (ok !== 0) throw new Error('The person did not allow the certificate');
    consented.add(host);
  });
  // biome-ignore lint/correctness/useHookAtTopLevel: turns the certificate on, not a React hook.
  await service.useClientCertificate(PID, { origins: [...certificateOrigins], identity });
  event('certificate.selected', { certificate: creds.describe(id) });
}

async function onCertificateRequested(host: string): Promise<void> {
  event('certificate.requested', { host });
  certificateOrigins.add(`https://${host}`);
  let id = selected;
  if (!id) {
    id = await chooseCertificate(
      'La sede pide un certificado',
      `${host} pide un certificado digital. ¿Con cuál quieres identificarte?`,
    );
    if (!id) return;
  }
  await applyCertificate(id);
  say(`Certificado activado para ${host}. La página se ha recargado.`);
  await service?.reload(PID).catch(() => {});
}

async function approveSignature(summary: AfirmaSignatureSummary): Promise<SigningKey | null> {
  const host = hostOf(summary.origin);
  event('signature.requested', {
    host,
    format: summary.format,
    description: summary.description.slice(0, 300),
    documents: summary.documents.map((d) => d.name),
  });
  const id = await chooseCertificate(
    'Firmar con AutoFirma',
    [
      `${host} pide una firma electrónica.`,
      `Qué se firma: ${summary.description.slice(0, 400)}`,
      `Formato: ${summary.format}`,
      '',
      'Elige el certificado con el que firmar, o Cancelar para no firmar.',
    ].join('\n'),
  );
  event('signature.answer', { host, signed: !!id });
  if (!id || !credentials) return null;
  return credentials.signingKey(id);
}

/** Chromium saved a download into the person's Downloads: it also goes to the collector. */
async function onUserDownload(file: string): Promise<void> {
  const name = path.basename(file);
  const data = await fs.readFile(file);
  event('download', { name, size: data.length });
  say(`Descargado: ${name} (en tu carpeta de Descargas).`);
  const safe = `${new Date().toISOString().replace(/[:.]/g, '-')}-${name.replace(/[^\w.-]+/g, '_')}`;
  await uploader?.sendFile(`downloads/${safe}`, data);
}

function chromium(): string | undefined {
  if (!app.isPackaged) return undefined;
  const found = bundledChromiumPath(process.resourcesPath);
  if ('reason' in found) {
    logger.error('no bundled Chromium', { reason: found.reason });
    return undefined;
  }
  return found.executable;
}

async function openStore(): Promise<OsKeyStore | undefined> {
  try {
    if (process.platform === 'win32') return await openWindowsStore();
    if (process.platform === 'darwin') return await openKeychain();
  } catch (err) {
    logger.warn('no OS certificate store', { error: `${err}` });
  }
  return undefined;
}

async function createService(): Promise<PlaywrightBrowserService> {
  const handler = createAfirmaHandler({
    logger,
    signatureFont,
    longTerm: { fetch: net.fetch as unknown as typeof fetch, authorities: DNIE_AUTHORITIES },
    pickFiles: async (req) => {
      const result = await dialog.showOpenDialog({
        title: req.title ?? 'Elige el fichero que pide la sede',
        properties: req.multiple ? ['openFile', 'multiSelections'] : ['openFile'],
        ...(req.extensions?.length
          ? { filters: [{ name: req.description ?? 'Ficheros', extensions: req.extensions }] }
          : {}),
      });
      if (result.canceled) return null;
      return Promise.all(
        result.filePaths.map(async (p) => ({ name: path.basename(p), data: await fs.readFile(p) })),
      );
    },
    saveFile: async (req) => {
      const result = await dialog.showSaveDialog({
        title: req.title ?? 'Guardar fichero',
        defaultPath: path.join(app.getPath('downloads'), req.fileName ?? 'fichero'),
      });
      if (result.canceled || !result.filePath) return false;
      await fs.writeFile(result.filePath, req.data);
      event('afirma.saved', { name: path.basename(result.filePath), size: req.data.length });
      return true;
    },
  });
  const executablePath = chromium();
  return new PlaywrightBrowserService({
    headless: false,
    ...(executablePath ? { executablePath } : {}),
    profileDir: dirs.profile,
    downloadsDir: dirs.downloads,
    handleSignals: false,
    capture: {
      dir: () => dirs.captures,
      scratchDir: dirs.scratch,
      recordUserActions: true,
      onUserAction: scheduleSaveAfterAction,
    },
    ...(sidecar ? { certificates: sidecar } : {}),
    onCertificateRequested: (_pid, host) => void onCertificateRequested(host),
    afirma: {
      shimSource: AUTOSCRIPT_SHIM_SOURCE,
      handler,
      context: () => ({
        approveSignature,
        fetch: net.fetch as unknown as typeof fetch,
      }),
    },
    userDownloadsDir: app.getPath('downloads'),
    onUserDownload,
    // Only Playwright's own downloads, which userDownloadsDir replaces.
    onDownload: async (_pid, file: DownloadedFile) => ({
      downloadId: randomUUID(),
      name: file.suggestedName,
      mimeType: file.mimeType,
    }),
    logger: logger.child('browser'),
  });
}

async function openChrome(url: string): Promise<void> {
  if (!service) return;
  const target = /^https?:\/\//.test(url.trim()) ? url.trim() : START_URL;
  say('Abriendo Chrome…');
  try {
    await service.start(PID, target);
    if (selected) await applyCertificate(selected);
    chromeOpen = true;
    event('chrome.opened');
    say('Chrome está abierto. Todo lo que hagas en él se graba y se envía.');
  } catch (err) {
    event('chrome.failed', { error: `${err}` });
    say(`No se pudo abrir Chrome: ${(err as Error).message}`);
  }
}

async function reset(): Promise<void> {
  const ok = await ask(
    'Empezar de cero',
    'Se cierra Chrome y se borra su perfil: sesiones, cookies, pestañas y datos de las webs. Lo grabado hasta ahora ya está guardado y no se borra.',
    ['Borrar y empezar de cero', 'Cancelar'],
  );
  if (ok !== 0 || !service) return;
  await service.close(PID).catch(() => {});
  await fs.rm(dirs.profile, { recursive: true, force: true, maxRetries: 5 });
  chromeOpen = false;
  consented.clear();
  event('profile.reset');
  say('Perfil borrado. Pulsa «Abrir Chrome» para empezar de cero.');
}

function registerIpc(): void {
  ipcMain.handle('state', () => state());
  ipcMain.handle('open-chrome', (_e, url: string) => openChrome(String(url ?? '')));
  ipcMain.handle('reset', () => reset());
  ipcMain.handle('open-folder', () => shell.openPath(dirs.captures));
  ipcMain.handle('credentials:select', async (_e, id: string | null) => {
    await applyCertificate(id ?? undefined);
  });
  ipcMain.handle('credentials:refresh', async () => {
    await credentials?.refresh();
    push();
  });
  ipcMain.handle('credentials:pick', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Elige tu certificado',
      properties: ['openFile'],
      filters: [{ name: 'Certificados', extensions: ['p12', 'pfx'] }],
    });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });
  ipcMain.handle('credentials:add', async (_e, file: string, password: string) => {
    if (!credentials) throw new Error('Mis credenciales no está disponible');
    const added = await credentials.add(await fs.readFile(String(file)), String(password));
    event('credential.added', { certificate: credentials.describe(added.id) });
    if (!selected) await applyCertificate(added.id);
    push();
  });
  ipcMain.handle('credentials:remove', async (_e, id: string) => {
    await credentials?.remove(String(id));
    if (selected === id) await applyCertificate(undefined);
    push();
  });
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 760,
    height: 760,
    title: 'ARKTK · Capturadora de trámite',
    backgroundColor: '#fafafa',
    webPreferences: {
      preload: path.join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
    },
  });
  window.on('closed', () => {
    window = undefined;
  });
  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void window.loadFile(path.join(import.meta.dirname, '../renderer/index.html'));
}

async function main(): Promise<void> {
  await app.whenReady();
  for (const dir of Object.values(dirs)) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const install = await installId();
  logger.info('starting', { version: app.getVersion(), install });
  uploader = new Uploader({
    baseUrl: COLLECTOR_URL,
    key: COLLECTOR_KEY,
    install,
    capturesDir: dirs.captures,
    stateFile: path.join(userData, 'uploads.json'),
    logFile: path.join(dirs.logs, 'main.log'),
    logger: logger.child('upload'),
    fetch: net.fetch as unknown as typeof fetch,
  });
  uploader.onStatus = () => push();
  await uploader.start();
  event('app.started', { version: app.getVersion(), platform: process.platform });

  const sealer = {
    seal: (text: string) =>
      safeStorage.isEncryptionAvailable()
        ? `s:${safeStorage.encryptString(text).toString('base64')}`
        : `p:${Buffer.from(text).toString('base64')}`,
    open: (sealed: string) =>
      sealed.startsWith('s:')
        ? safeStorage.decryptString(Buffer.from(sealed.slice(2), 'base64'))
        : Buffer.from(sealed.slice(2), 'base64').toString(),
  };
  credentials = new Credentials(
    dirs.credentials,
    sealer,
    logger.child('credentials'),
    await openStore(),
  );
  await credentials.load();
  try {
    sidecar = await Sidecar.start({
      binaryPath: sidecarBinaryPath({
        packaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        // Development runs the built file (ELECTRON_ENTRY): apps/desktop is two folders up.
        appPath: app.isPackaged ? app.getAppPath() : path.resolve(import.meta.dirname, '../..'),
      }),
      logger: logger.child('sidecar'),
    });
  } catch (err) {
    logger.warn('sa-sidecar could not start: no certificate logins', { error: `${err}` });
  }
  service = await createService();
  registerIpc();
  createWindow();
  // Development only: opens Chrome at once (scripted checks of the app).
  if (!app.isPackaged && process.env.CAPTURADORA_OPEN)
    void openChrome(process.env.CAPTURADORA_OPEN);
  setInterval(() => {
    const open = service?.isOpen(PID) ?? false;
    if (chromeOpen && !open) {
      chromeOpen = false;
      event('chrome.closed');
      say('Chrome se ha cerrado. Lo grabado se ha guardado. Puedes volver a abrirlo.');
      void uploader?.scan();
    }
    if (open && Date.now() - lastSave > SAVE_EVERY_MS) void save();
  }, 2_000);

  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    void (async () => {
      say('Guardando y enviando lo grabado…');
      await service?.closeAll().catch(() => {});
      await uploader?.flush().catch(() => {});
      await sidecar?.close().catch(() => {});
      app.exit(0);
    })();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('second-instance', () => window?.focus());
}

void main().catch((err) => {
  logger.error('startup failed', { error: `${err}` });
  dialog.showErrorBox('Capturadora de trámite', `No se pudo iniciar: ${(err as Error).message}`);
  app.exit(1);
});
