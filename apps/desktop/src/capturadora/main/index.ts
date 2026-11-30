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
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  net,
  type SaveDialogOptions,
  safeStorage,
  shell,
  systemPreferences,
} from 'electron';
import { signatureFont } from '../../main/app/pdf-fonts';
import { bundledChromiumPath } from '../../main/browser/bundled';
import { DNIE_AUTHORITIES } from '../../main/companion/dnie-chain';
import { EventBus } from '../../main/core/events';
import { createLogger } from '../../main/core/logger';
import { hostOf } from '../../main/core/util';
import { openKeychain } from '../../main/os-certificates/keychain';
import type { OsKeyStore } from '../../main/os-certificates/store';
import { openWindowsStore } from '../../main/os-certificates/windows-store';
import { createTouchIdBiometric } from '../../main/vault/keyProvider';
import { Certificates } from './certificates';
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
  vault: path.join(userData, 'vault'),
  tmp: path.join(userData, 'tmp'),
  logs: path.join(userData, 'logs'),
};

const logger = createLogger({ dir: dirs.logs, level: 'info', console: !app.isPackaged });
let window: BrowserWindow | undefined;
let service: PlaywrightBrowserService | undefined;
let sidecar: Sidecar | undefined;
let uploader: Uploader | undefined;
let certificates: Certificates | undefined;
const biometric = createTouchIdBiometric(systemPreferences, process.platform, logger);
/** Spain Assist's push events (`vault.changed`) for its components in the renderer. */
const events = new EventBus();
/** The certificate the sites' logins use in this run of the app, once the person chose it. */
let active: string | undefined;
/** Origins where the active certificate is turned on. */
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
    certificatesAvailable: !!sidecar,
    platform: process.platform,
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

/**
 * The certificate to use: the only one there is, or the one the person picks (`first` leads
 * the list). Undefined when there is none or they cancel.
 */
async function chooseCertificate(
  title: string,
  detail: string,
  first?: string,
): Promise<string | undefined> {
  const usable = certificates?.usable() ?? [];
  if (!usable.length) {
    await ask(title, `${detail}\n\nNo tienes certificados. Añade uno en Mis credenciales.`, [
      'Entendido',
    ]);
    return undefined;
  }
  if (usable.length === 1) return usable[0]?.id;
  usable.sort((a, b) => (a.id === first ? -1 : b.id === first ? 1 : 0));
  const choice = await ask(title, detail, [
    ...usable.map((c) => certificates?.describe(c) ?? c.label),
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

/** Turns the active certificate on for the sites' logins (they ask before its first use). */
async function applyCertificate(): Promise<void> {
  if (!service || !sidecar || !certificates || !active) return;
  const certs = certificates;
  const id = active;
  const identity = certs.identity(id, async (host) => {
    const credential = certs.get(id);
    // As in Spain Assist: "ask" asks before the certificate's first use, "auto" doesn't.
    if (credential?.policy === 'auto' || consented.has(host)) return;
    const ok = await ask(
      'Identificarte con tu certificado',
      `${host} pide tu certificado para identificarte.\n\nCertificado: ${credential ? certs.describe(credential) : id}`,
      ['Permitir', 'No permitir'],
    );
    // Then Touch ID, where there is one, as Spain Assist does.
    const allowed = ok === 0 && (await biometric.prompt(`usar tu certificado en ${host}`));
    event('certificate.consent', { host, allowed });
    if (!allowed) throw new Error('The person did not allow the certificate');
    consented.add(host);
  });
  // biome-ignore lint/correctness/useHookAtTopLevel: turns the certificate on, not a React hook.
  await service.useClientCertificate(PID, { origins: [...certificateOrigins], identity });
}

async function onCertificateRequested(host: string): Promise<void> {
  event('certificate.requested', { host });
  certificateOrigins.add(`https://${host}`);
  if (!active || !certificates?.get(active)) {
    active = await chooseCertificate(
      'La sede pide un certificado',
      `${host} pide un certificado digital. ¿Con cuál quieres identificarte?`,
    );
    if (!active) return;
  }
  await applyCertificate();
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
  const detail = [
    `${host} pide una firma electrónica.`,
    `Qué se firma: ${summary.description.slice(0, 400)}`,
    `Formato: ${summary.format}`,
  ].join('\n');
  const id = await chooseCertificate('Firmar con AutoFirma', detail, active);
  const credential = id ? certificates?.get(id) : undefined;
  // As in Spain Assist, every signature asks, whatever the certificate's policy.
  const ok =
    credential && certificates
      ? (await ask(
          'Firmar con AutoFirma',
          `${detail}\n\nCertificado: ${certificates.describe(credential)}`,
          ['Firmar', 'No firmar'],
        )) === 0
      : false;
  const signed = ok && (await biometric.prompt('firmar con tu certificado'));
  event('signature.answer', { host, signed });
  if (!signed || !id || !certificates) return null;
  return certificates.signingKey(id);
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

/** Opens where the OS keeps the person's certificates (as Spain Assist's Mis credenciales). */
function openSystemCertificates(): (() => Promise<void>) | undefined {
  if (process.platform === 'darwin')
    return async () => {
      for (const dir of [
        '/System/Library/CoreServices/Applications',
        '/System/Applications/Utilities',
      ])
        if ((await shell.openPath(path.join(dir, 'Keychain Access.app'))) === '') return;
      throw new Error('Keychain Access could not be opened');
    };
  if (process.platform === 'win32')
    return async () => {
      const console = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'certmgr.msc');
      const error = await shell.openPath(console);
      if (error) throw new Error(`certmgr could not be opened: ${error}`);
    };
  return undefined;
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
    if (active) await applyCertificate();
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
  // Spain Assist's bridge, for its Mis credenciales components.
  ipcMain.handle('sa:invoke', (_e, method: string, ...args: unknown[]) => {
    if (!certificates) throw new Error('Mis credenciales no está disponible');
    return certificates.handle(String(method), args);
  });
  events.on((e) => window?.webContents.send('sa:event', e));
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

  certificates = await Certificates.open({
    vaultDir: dirs.vault,
    tmpDir: dirs.tmp,
    downloadsDir: app.getPath('downloads'),
    safeStorage,
    ...(await openStore().then((store) => (store ? { store } : {}))),
    biometric,
    events,
    logger,
    openPath: (p) => shell.openPath(p),
    ...(openSystemCertificates() ? { openSystemCertificates: openSystemCertificates() } : {}),
    chooseSavePath: async (request) => {
      const options: SaveDialogOptions = {
        ...request,
        properties: ['createDirectory', 'showOverwriteConfirmation', 'dontAddToRecent'],
      };
      const result = window
        ? await dialog.showSaveDialog(window, options)
        : await dialog.showSaveDialog(options);
      return result.canceled || !result.filePath ? undefined : result.filePath;
    },
  });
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
