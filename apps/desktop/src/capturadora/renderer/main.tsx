import '@fontsource-variable/inter';
import './app.css';
import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from '../../renderer/src/components/ui/button';
import { Field, Input, PasswordInput } from '../../renderer/src/components/ui/field';
import { Callout, Card, Pill } from '../../renderer/src/components/ui/misc';
import { cn } from '../../renderer/src/lib/cn';

interface CredentialView {
  id: string;
  source: 'file' | 'system';
  holder: string;
  issuer: string;
  validTo: string;
  expired: boolean;
}

interface AppState {
  chromeOpen: boolean;
  message: string;
  selected?: string;
  certificatesAvailable: boolean;
  credentials: CredentialView[];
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
  openChrome(url: string): Promise<void>;
  reset(): Promise<void>;
  openFolder(): Promise<void>;
  pickCertificate(): Promise<string | null>;
  addCertificate(file: string, password: string): Promise<void>;
  removeCertificate(id: string): Promise<void>;
  selectCertificate(id: string | null): Promise<void>;
  refreshCertificates(): Promise<void>;
}

const api = (window as unknown as { capturadora: CapturadoraApi }).capturadora;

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

function remoteError(err: unknown): string {
  return (err as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
}

function date(iso: string): string {
  return new Date(iso).toLocaleDateString('es-ES');
}

function uploadText(u: NonNullable<AppState['upload']>): string {
  if (u.lastError) return `No se pudo enviar. Se reintenta solo. (${u.lastError})`;
  if (u.pendingRuns) return `Enviando ${u.pendingRuns} partes`;
  const mb = (u.sentBytes / 1024 / 1024).toFixed(1).replace('.', ',');
  return u.sentRuns ? `Todo enviado (${u.sentRuns} partes, ${mb} MB)` : 'Nada que enviar aún';
}

function Browser({ state }: { state: AppState }) {
  const [url, setUrl] = useState('');
  const [opening, setOpening] = useState(false);
  const open = async () => {
    setOpening(true);
    try {
      await api.openChrome(url);
    } finally {
      setOpening(false);
    }
  };
  return (
    <Card className="p-5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-[15px] font-semibold">Navegador</h2>
        <Pill tone={state.chromeOpen ? 'done' : 'neutral'} dot={state.chromeOpen}>
          {state.chromeOpen ? 'Grabando' : 'Cerrado'}
        </Pill>
      </div>
      <form
        className="mt-4 flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void open();
        }}
      >
        <Field label="Dirección de inicio" optionalLabel="opcional" className="flex-1">
          {({ id }) => (
            <Input
              id={id}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://sede.ejemplo.gob.es"
            />
          )}
        </Field>
        <Button type="submit" variant="primary" className="h-10" loading={opening}>
          Abrir Chrome
        </Button>
      </form>
      {state.upload ? (
        <p className="mt-3 text-[13px] text-fg-muted">{uploadText(state.upload)}</p>
      ) : null}
      {state.message ? (
        <Callout tone="neutral" className="mt-3">
          {state.message}
        </Callout>
      ) : null}
    </Card>
  );
}

function AddCertificate({ onDone }: { onDone(): void }) {
  const [file, setFile] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  if (!file)
    return (
      <Button
        onClick={async () => {
          setFile(await api.pickCertificate());
        }}
      >
        Añadir certificado
      </Button>
    );
  const add = async () => {
    setAdding(true);
    try {
      await api.addCertificate(file, password);
      onDone();
      setFile(null);
    } catch (err) {
      setError(remoteError(err));
    } finally {
      setAdding(false);
    }
  };
  return (
    <form
      className="order-last flex w-full flex-col gap-3 rounded-xl bg-surface-2 p-4"
      onSubmit={(e) => {
        e.preventDefault();
        void add();
      }}
    >
      <p className="text-[13px] text-fg-muted">{file.split(/[\\/]/).pop()}</p>
      <Field label="Contraseña del certificado" error={error} required>
        {({ id, describedBy, invalid }) => (
          <PasswordInput
            id={id}
            aria-describedby={describedBy}
            aria-invalid={invalid}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            revealLabel="Mostrar la contraseña"
            hideLabel="Ocultar la contraseña"
            autoFocus
          />
        )}
      </Field>
      <div className="flex gap-2">
        <Button type="submit" variant="primary" loading={adding}>
          Añadir
        </Button>
        <Button variant="ghost" onClick={() => setFile(null)}>
          Cancelar
        </Button>
      </div>
    </form>
  );
}

function Credentials({ state }: { state: AppState }) {
  return (
    <Card className="p-5">
      <h2 className="text-[15px] font-semibold">Mis credenciales</h2>
      <p className="mt-1 text-[13px] text-fg-muted">
        Cuando una sede pide identificarte, se usa el certificado marcado. Para firmar, la app te
        pregunta cada vez.
      </p>
      {!state.certificatesAvailable ? (
        <Callout tone="attention" className="mt-3">
          Los certificados no funcionan en este equipo porque falta un componente de la app.
          Avísanos.
        </Callout>
      ) : null}
      {state.credentials.length ? (
        <ul className="mt-3 divide-y divide-line">
          {state.credentials.map((c) => (
            <li key={c.id} className="flex items-center gap-3 py-3">
              <input
                type="radio"
                name="certificate"
                className="size-4 accent-accent"
                aria-label={`Usar el certificado de ${c.holder}`}
                checked={c.id === state.selected}
                disabled={c.expired}
                onChange={() => void api.selectCertificate(c.id)}
              />
              <div className="min-w-0 flex-1">
                <p className={cn('truncate font-medium', c.expired && 'text-fg-subtle')}>
                  {c.holder}
                </p>
                <p className="truncate text-[13px] text-fg-muted">
                  {c.issuer}.{' '}
                  {c.expired
                    ? `Caducó el ${date(c.validTo)}.`
                    : `Válido hasta el ${date(c.validTo)}.`}
                </p>
              </div>
              {c.source === 'file' ? (
                <Button variant="ghost" size="sm" onClick={() => void api.removeCertificate(c.id)}>
                  Quitar
                </Button>
              ) : (
                <span className="px-3 text-[13px] text-fg-subtle">Del sistema</span>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-3 text-[13px] text-fg-muted">
          No hay certificados. Añade tu fichero .p12 o .pfx, o instálalo en el sistema y búscalo.
        </p>
      )}
      <div className="mt-3 flex flex-wrap items-start gap-2">
        <AddCertificate onDone={() => undefined} />
        <Button variant="ghost" onClick={() => void api.refreshCertificates()}>
          Buscar certificados del sistema
        </Button>
      </div>
    </Card>
  );
}

function App() {
  const [state, setState] = useState<AppState | null>(null);
  useEffect(() => {
    api.onState(setState);
    void api.state().then(setState);
  }, []);
  if (!state) return null;
  return (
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
      <div className="flex flex-wrap justify-between gap-2 text-fg-muted">
        <Button variant="link" className="text-fg-muted" onClick={() => void api.reset()}>
          Empezar de cero
        </Button>
        <Button variant="link" className="text-fg-muted" onClick={() => void api.openFolder()}>
          Abrir la carpeta de lo grabado
        </Button>
      </div>
    </main>
  );
}

const root = document.getElementById('root');
if (root)
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
