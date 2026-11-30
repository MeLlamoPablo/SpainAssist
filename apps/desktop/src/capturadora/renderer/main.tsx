import '@fontsource-variable/inter';
import './app.css';
import type { AppInfo } from '@sa/shared';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '../../renderer/src/components/ui/button';
import { Callout, Card, Pill } from '../../renderer/src/components/ui/misc';
import { Toaster } from '../../renderer/src/components/ui/toaster';
import { TooltipProvider } from '../../renderer/src/components/ui/tooltip';
import { api, initApi } from '../../renderer/src/lib/api';
import { useAppStore } from '../../renderer/src/store/app';
import { reloadVault } from '../../renderer/src/store/sync';
import { useVaultStore } from '../../renderer/src/store/vault';
import { Certificates } from './Certificates';

interface AppState {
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
}

const capturadora = (window as unknown as { capturadora: CapturadoraApi }).capturadora;

/** ARKTK's pixel house (arktk-platform/desktop, components/brand.tsx). */
const HOUSE: ReadonlyArray<readonly [number, number, number]> = [
  [0, 3, 2],
  [1, 2, 4],
  [2, 1, 6],
  [3, 0, 8],
  [4, 0, 8],
  [5, 0, 3],
  [5, 5, 3],
  [6, 0, 3],
  [6, 5, 3],
  [7, 0, 3],
  [7, 5, 3],
];

function BrandMark() {
  return (
    <svg
      width={24}
      height={24}
      viewBox="-1 -1 10 10"
      fill="currentColor"
      shapeRendering="crispEdges"
      role="img"
      aria-label="ARKTK"
    >
      {HOUSE.map(([row, column, width]) => (
        <rect key={`${row}-${column}`} x={column} y={row} width={width} height={1} />
      ))}
    </svg>
  );
}

function uploadText(u: NonNullable<AppState['upload']>): string {
  if (u.lastError) return 'No se pudo enviar. Se reintenta solo.';
  if (u.pendingRuns) return 'Enviando…';
  return u.sentRuns ? 'Todo enviado' : 'Nada que enviar aún';
}

function Browser({ state }: { state: AppState }) {
  const [opening, setOpening] = useState(false);
  const open = async () => {
    setOpening(true);
    try {
      await capturadora.openChrome();
    } finally {
      setOpening(false);
    }
  };
  return (
    <>
      <div className="my-12 flex justify-center">
        <Button variant="primary" loading={opening} onClick={() => void open()}>
          Abrir Chrome
        </Button>
      </div>
      <Card className="p-5">
        <div className="flex items-center gap-3">
          <h2 className="text-[15px] font-semibold">Navegador</h2>
          <Pill tone={state.chromeOpen ? 'done' : 'neutral'} dot={state.chromeOpen}>
            {state.chromeOpen ? 'Grabando' : 'Cerrado'}
          </Pill>
        </div>
        {state.upload ? (
          <p className="mt-3 text-[13px] text-fg-muted">{uploadText(state.upload)}</p>
        ) : null}
        {state.message ? (
          <Callout tone="attention" className="mt-3">
            {state.message}
          </Callout>
        ) : null}
      </Card>
    </>
  );
}

function Credentials({ state }: { state: AppState }) {
  const overview = useVaultStore((s) => s.overview);
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-[15px] font-semibold">Mis credenciales</h2>
      {!state.certificatesAvailable ? (
        <Callout tone="attention">
          Los certificados no funcionan en este equipo porque falta un componente de la app.
          Avísanos.
        </Callout>
      ) : null}
      {overview ? <Certificates overview={overview} /> : null}
    </section>
  );
}

function App() {
  const [state, setState] = useState<AppState | null>(null);
  useEffect(() => {
    capturadora.onState(setState);
    void capturadora.state().then((s) => {
      // Spain Assist's components read the platform from the app store.
      useAppStore.setState({ info: { platform: s.platform } as AppInfo });
      setState(s);
    });
    void reloadVault();
    return api.on((event) => {
      if (event.type === 'vault.changed') void reloadVault();
    });
  }, []);
  if (!state) return null;
  return (
    <div className="h-full overflow-y-auto">
      <main className="mx-auto flex max-w-2xl flex-col gap-4 px-6 py-8">
        <header className="flex items-center gap-3">
          <BrandMark />
          <h1 className="text-xl font-semibold">Capturadora de trámite</h1>
        </header>
        <p className="text-[14px] text-fg-muted">
          Haz el trámite en el Chrome que abre esta app. Lo que haces en él se graba y se envía a
          ARKTK. Si cierras Chrome, tu sesión se conserva.
        </p>
        <Browser state={state} />
        <Credentials state={state} />
        <Toaster closeLabel="Cerrar" />
      </main>
    </div>
  );
}

const root = document.getElementById('root');
void initApi().then(() => {
  if (root)
    createRoot(root).render(
      <StrictMode>
        <TooltipProvider>
          <App />
        </TooltipProvider>
      </StrictMode>,
    );
});
