// Capturadora collector (throwaway branch): receives what the Capturadora de trámite app records
// (apps/desktop/src/capturadora) and keeps it on disk, by the client's IP and the app's install
// id: /data/<ip>/<install>/<path>. Files arrive as they are produced, so an unfinished capture
// can already be read. No database: plain files, written whole (temporary file, then rename) or
// appended (`?append=1`).
//
//   PUT /v1/files/<install>/<path>[?append=1]   x-capturadora-key: <key>
//   GET /health
//
// Runs with Node's built-in TypeScript support and no dependencies (`node src/main.ts`);
// infra/capturadora uploads these files to the server next to Coolify.

import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';

export interface CollectorConfig {
  dataDir: string;
  key: string;
  /** Largest single request. */
  maxBodyBytes: number;
  /** Refuse writes when the disk has less free space than this. */
  minFreeBytes: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CollectorConfig {
  const key = env.CAPTURADORA_KEY ?? '';
  if (key.length < 16) throw new Error('CAPTURADORA_KEY must be at least 16 characters');
  return {
    dataDir: env.DATA_DIR ?? '/data',
    key,
    maxBodyBytes: Number(env.MAX_BODY_BYTES ?? 1024 * 1024 * 1024),
    minFreeBytes: Number(env.MIN_FREE_BYTES ?? 2 * 1024 * 1024 * 1024),
  };
}

const INSTALL = /^[0-9a-f-]{36}$/;
// Playwright's trace entries have `@` (screencast/page@<id>-<time>.jpeg).
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._@-]{0,199}$/;

function send(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

/** The client's IP as Traefik saw it, made a safe folder name. */
export function clientIp(req: IncomingMessage): string {
  const header = (name: string) => {
    const v = req.headers[name];
    return (Array.isArray(v) ? v[0] : v)?.split(',')[0]?.trim();
  };
  const ip = header('x-real-ip') || header('x-forwarded-for') || req.socket.remoteAddress || 'x';
  return ip.replace(/[^0-9A-Za-z.]/g, '_').slice(0, 64) || 'unknown';
}

/** `<install>/<path>` of a request URL, checked segment by segment; undefined when invalid. */
export function targetOf(url: string): { install: string; segments: string[] } | undefined {
  const { pathname } = new URL(url, 'http://x');
  const prefix = '/v1/files/';
  if (!pathname.startsWith(prefix)) return undefined;
  let parts: string[];
  try {
    parts = pathname.slice(prefix.length).split('/').map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const [install, ...segments] = parts;
  if (!install || !INSTALL.test(install)) return undefined;
  if (!segments.length || segments.length > 8) return undefined;
  if (!segments.every((s) => SEGMENT.test(s) && s !== '.' && s !== '..')) return undefined;
  return { install, segments };
}

async function freeBytes(dir: string): Promise<number> {
  const s = await fs.statfs(dir);
  return s.bavail * s.bsize;
}

export function createCollector(config: CollectorConfig): Server {
  const server = createServer((req, res) => {
    void handle(config, req, res).catch((err) => {
      console.error(`request failed: ${(err as Error).message}`);
      if (!res.headersSent) send(res, 500, 'error');
      else res.destroy();
    });
  });
  // Big captures over slow uplinks.
  server.requestTimeout = 30 * 60_000;
  return server;
}

async function handle(
  config: CollectorConfig,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const url = req.url ?? '/';
  if (req.method === 'GET' && url === '/health') return send(res, 200, 'ok');
  if (req.method !== 'PUT') return send(res, 404, 'not found');
  if (req.headers['x-capturadora-key'] !== config.key) return send(res, 403, 'forbidden');
  const target = targetOf(url);
  if (!target) return send(res, 400, 'bad path');
  if (Number(req.headers['content-length'] ?? 0) > config.maxBodyBytes)
    return send(res, 413, 'too large');
  if ((await freeBytes(config.dataDir)) < config.minFreeBytes) return send(res, 507, 'disk full');

  const ip = clientIp(req);
  const file = path.join(config.dataDir, ip, target.install, ...target.segments);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const append = new URL(url, 'http://x').searchParams.get('append') === '1';
  let size = 0;
  const limit = async function* (source: AsyncIterable<Buffer>) {
    for await (const chunk of source) {
      size += chunk.length;
      if (size > config.maxBodyBytes) throw new Error('too large');
      yield chunk;
    }
  };
  if (append) {
    await pipeline(req, limit, createWriteStream(file, { flags: 'a', mode: 0o600 }));
  } else {
    const tmp = `${file}.${randomUUID()}.part`;
    try {
      await pipeline(req, limit, createWriteStream(tmp, { mode: 0o600 }));
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw err;
    }
  }
  console.log(
    `${new Date().toISOString()} ${ip} ${target.install} ${target.segments.join('/')} ${size}${append ? ' +' : ''}`,
  );
  send(res, 204, '');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const config = loadConfig();
  const port = Number(process.env.PORT ?? 8796);
  createCollector(config).listen(port, '0.0.0.0', () => {
    console.log(`capturadora collector on :${port}, data in ${config.dataDir}`);
  });
}
