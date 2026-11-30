import type { AppInfo } from '@sa/shared';

/** The app's own bridge (`window.capturadora`, preload/index.ts). */
export interface AppState {
  chromeOpen: boolean;
  message: string;
  certificatesAvailable: boolean;
  platform: AppInfo['platform'];
  upload?: {
    pendingRuns: number;
    sentRuns: number;
    sentBytes: number;
    lastSentAt?: string;
    lastError?: string;
  };
}

interface CapturadoraApi {
  state(): Promise<AppState>;
  onState(listener: (state: AppState) => void): void;
  openChrome(): Promise<void>;
  /** A site asked for a certificate and the person chose to add one. */
  onAddCertificate(listener: () => void): () => void;
  addCertificateClosed(): Promise<void>;
}

export const capturadora = (window as unknown as { capturadora: CapturadoraApi }).capturadora;
