/**
 * Capturadora de trámite (throwaway branch): packs out-capturadora/ (electron.vite.capturadora
 * .config.ts) with sa-sidecar and the bundled Chromium, as the desktop app does.
 *
 *   corepack pnpm --filter @sa/desktop package:capturadora   # this OS and CPU
 */
import path from 'node:path';
import { buildSidecar } from '@sa/sidecar/build';
import { type AfterPackContext, Arch, type Configuration } from 'electron-builder';
import { stageChromium } from './scripts/chromium';
import { BUNDLED_CHROMIUM_DIR } from './src/main/browser/bundled';

async function beforePack(context: AfterPackContext): Promise<void> {
  const platform = context.electronPlatformName as NodeJS.Platform;
  const arch = Arch[context.arch];
  if (platform !== process.platform || arch !== process.arch)
    throw new Error(`Package ${platform}-${arch} on a ${platform}-${arch} machine.`);
  const projectDir = context.packager.projectDir;
  await buildSidecar({ outDir: path.join(projectDir, 'vendor'), platform, arch });
  stageChromium(path.join(projectDir, 'vendor', `${platform}-${arch}`, BUNDLED_CHROMIUM_DIR));
}

const config: Configuration = {
  appId: 'ai.arktk.capturadora',
  // ASCII: a non-ASCII product name crashes the packaged macOS app at launch (helper app names).
  productName: 'ARKTK Capturadora',
  copyright: 'Copyright © 2026 Pablo Rodríguez Caballero',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder macros
  artifactName: 'ARKTK-Capturadora-${os}-${arch}.${ext}',
  extraMetadata: { main: 'out-capturadora/main/index.js' },
  // ARKTK's icon (arktk-platform/desktop/apps/desktop/packaging/icon.png).
  directories: { buildResources: 'packaging-capturadora', output: 'dist-capturadora' },
  files: ['out-capturadora/**', '!out-capturadora/**/*.map'],
  extraResources: [
    // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder macros
    { from: 'vendor/${platform}-${arch}', to: 'vendor', filter: ['sa-sidecar', 'sa-sidecar.exe'] },
    // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder macros
    { from: 'vendor/${platform}-${arch}/chromium', to: BUNDLED_CHROMIUM_DIR },
    { from: '../../LICENSE', to: 'LICENSE.txt' },
  ],
  asar: true,
  allowMissingDependencies: false,
  electronLanguages: ['en', 'es'],
  beforePack,
  publish: null,
  win: { target: ['nsis'] },
  nsis: { oneClick: true, perMachine: false, shortcutName: 'Capturadora de trámite' },
  // Ad-hoc signed: the hardened runtime would reject Electron's frameworks without a real identity.
  mac: { target: ['dir'], identity: '-', hardenedRuntime: false },
  linux: { target: ['dir'] },
};

export default config;
