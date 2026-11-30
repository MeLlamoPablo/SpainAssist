import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { PlaywrightBrowserService } from '../src/service';
import { createTestService, page, refOf, sendHtml, startServer, type TestServer } from './helpers';

const PID = 'capturadora';
const PASSWORD = 'Cl4ve-Secreta!';

let server: TestServer;
let root: string;

beforeAll(async () => {
  server = await startServer({
    '/store': page(
      `<p id="out">guardando</p>
      <script>
        localStorage.setItem('kept', 'local-ok');
        if (!sessionStorage.getItem('kept')) sessionStorage.setItem('kept', 'session-ok');
        document.cookie = 'kept=cookie-ok; Max-Age=3600; Path=/';
        const open = indexedDB.open('capturadora', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('s');
        open.onsuccess = () => {
          const tx = open.result.transaction('s', 'readwrite');
          tx.objectStore('s').put('idb-ok', 'kept');
          tx.oncomplete = () => { document.getElementById('out').textContent = 'guardado'; };
        };
      </script>`,
      'Guardar',
    ),
    '/show': page(
      `<p id="out">leyendo</p>
      <script>
        const open = indexedDB.open('capturadora', 1);
        open.onupgradeneeded = () => open.result.createObjectStore('s');
        open.onsuccess = () => {
          const req = open.result.transaction('s').objectStore('s').get('kept');
          req.onsuccess = () => {
            document.getElementById('out').textContent =
              [localStorage.getItem('kept'), sessionStorage.getItem('kept'), document.cookie, req.result].join(' / ');
          };
        };
      </script>`,
      'Mostrar',
    ),
    '/login': page(
      `<form method="post" action="/done">
        <label>Contraseña <input name="password" type="password"></label>
        <button type="submit">Entrar</button>
      </form>`,
      'Acceso',
    ),
    '/done': (_req, res) => sendHtml(res, page('<p>Dentro</p>', 'Dentro')),
    '/files': page('<a href="/justificante.pdf">Descargar justificante</a>', 'Ficheros'),
    '/justificante.pdf': (_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="justificante.pdf"',
      });
      res.end('%PDF-1.4 justificante');
    },
  });
});

afterAll(async () => {
  await server?.close();
});

afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

/** A service like the Capturadora's: one persistent profile, capture with user actions. */
function capturadoraService(onUserDownload?: (file: string) => void) {
  const t = createTestService({
    profileDir: path.join(root, 'profile'),
    userDownloadsDir: path.join(root, 'Downloads'),
    ...(onUserDownload ? { onUserDownload } : {}),
    capture: {
      dir: () => path.join(root, 'captures'),
      scratchDir: path.join(root, 'scratch'),
      recordUserActions: true,
    },
  });
  return { ...t, service: t.service as PlaywrightBrowserService };
}

async function textOf(service: PlaywrightBrowserService, expected: RegExp): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const obs = await service.snapshot(PID);
    if (expected.test(obs.snapshot)) return obs.snapshot;
    await service.wait(PID, { seconds: 0.25 });
  }
  return (await service.snapshot(PID)).snapshot;
}

async function savedFiles(): Promise<{ name: string; text: string }[]> {
  const dir = path.join(root, 'captures');
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true }).catch(() => []);
  const files = entries.filter((e) => e.isFile()).map((e) => path.join(e.parentPath, e.name));
  return Promise.all(
    files.map(async (name) => ({ name, text: (await fs.readFile(name)).toString('latin1') })),
  );
}

describe('Capturadora de trámite', () => {
  it('keeps the tabs, cookies, local and session storage and IndexedDB between launches', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-capturadora-'));
    const first = capturadoraService();
    await first.service.start(PID, `${server.origin}/store`);
    expect(await textOf(first.service, /guardado/)).toContain('guardado');
    await first.cleanup();

    const second = capturadoraService();
    try {
      await second.service.start(PID, `${server.origin}/show`);
      // The tabs of the last launch come back.
      expect(second.service.currentUrl(PID)).toBe(`${server.origin}/store`);
      await second.service.open(PID, `${server.origin}/show`);
      const text = await textOf(second.service, /local-ok/);
      expect(text).toContain('local-ok');
      expect(text).toContain('session-ok');
      expect(text).toContain('kept=cookie-ok');
      expect(text).toContain('idb-ok');
    } finally {
      await second.cleanup();
    }
  });

  it('records what the user does and scrubs what they type into password fields', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-capturadora-'));
    const { service, cleanup } = capturadoraService();
    try {
      await service.start(PID, `${server.origin}/login`);
      const obs = await service.snapshot(PID);
      // Typed as a person would: the service doesn't know it is a secret.
      await service.type(PID, refOf(obs.snapshot, 'Contraseña'), PASSWORD);
      await service.click(PID, refOf(obs.snapshot, /button "Entrar"/));
      expect(await textOf(service, /Dentro/)).toContain('Dentro');
      await service.finishCapture(PID);
    } finally {
      await cleanup();
    }
    const files = await savedFiles();
    const actions = files
      .filter((f) => f.name.endsWith('actions.jsonl'))
      .map((f) => f.text)
      .join('');
    expect(actions).toContain('"action":"user.click"');
    expect(actions).toContain('"action":"user.submit"');
    const leaked = files.filter((f) => f.text.includes(PASSWORD)).map((f) => f.name);
    expect(leaked).toEqual([]);
  });

  it('lets Chromium save downloads into the Downloads folder under their own name', async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa-capturadora-'));
    let reported: string | undefined;
    const { service, cleanup } = capturadoraService((file) => {
      reported = file;
    });
    try {
      await service.start(PID, `${server.origin}/files`);
      const obs = await service.snapshot(PID);
      await service.click(PID, refOf(obs.snapshot, 'Descargar justificante'));
      for (let i = 0; i < 40 && !reported; i++) await service.wait(PID, { seconds: 0.25 });
    } finally {
      await cleanup();
    }
    const saved = path.join(root, 'Downloads', 'justificante.pdf');
    expect(reported).toBe(saved);
    expect(await fs.readFile(saved, 'utf8')).toBe('%PDF-1.4 justificante');
  });
});
