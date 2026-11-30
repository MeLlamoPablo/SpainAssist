import fs from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { writeZip } from '@sa/browser';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger } from '../../main/core/logger';
import { Uploader } from './uploader';

const INSTALL = '6f1d2c3b-4a59-4e6f-8a7b-9c0d1e2f3a4b';
const KEY = 'test-key-0123456789';

/** What a collector received: path (after the install id) → body. */
let received: Map<string, string>;
let server: Server;
let root: string;

beforeEach(async () => {
  received = new Map();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'capturadora-upload-'));
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://x');
      const rel = decodeURIComponent(url.pathname.replace(`/v1/files/${INSTALL}/`, ''));
      const body = Buffer.concat(chunks).toString();
      const ok = req.headers['x-capturadora-key'] === KEY;
      if (ok)
        received.set(rel, url.searchParams.get('append') ? (received.get(rel) ?? '') + body : body);
      res.writeHead(ok ? 204 : 403).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  await fs.rm(root, { recursive: true, force: true });
});

function uploader(): Uploader {
  return new Uploader({
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    key: KEY,
    install: INSTALL,
    capturesDir: path.join(root, 'captures'),
    stateFile: path.join(root, 'uploads.json'),
    logFile: path.join(root, 'main.log'),
    logger: createLogger({}),
  });
}

/** A saved capture run as `@sa/browser` writes it, with a trace.zip of these entries. */
async function saveRun(name: string, trace: Record<string, string>): Promise<void> {
  const dir = path.join(root, 'captures', name);
  await fs.mkdir(path.join(dir, 'pages'), { recursive: true });
  await fs.writeFile(path.join(dir, 'pages', '0001-t0-f0.html'), `<p>${name}</p>`);
  await fs.writeFile(path.join(dir, 'actions.jsonl'), `{"run":"${name}"}\n`);
  await fs.writeFile(path.join(dir, 'network.har'), '{}');
  const entries = Object.entries(trace).map(([n, data]) => ({ name: n, data: Buffer.from(data) }));
  await fs.writeFile(path.join(dir, 'trace.zip'), writeZip(entries));
  await fs.writeFile(path.join(dir, 'capture.json'), '{}');
}

describe('Capturadora uploader', () => {
  it('sends each run, its trace entries, and shared trace files once', async () => {
    await saveRun('2026-01-01T10-00-00-000Z', {
      'trace.trace': 'events 1',
      'trace.network': 'request 1\n',
      'resources/abc.html': 'body',
      'screencast/page@1-100.jpeg': 'frame',
    });
    const up = uploader();
    await up.scan();
    await saveRun('2026-01-01T10-01-00-000Z', {
      'trace.trace': 'events 2',
      'trace.network': 'request 1\nrequest 2\n',
      'resources/abc.html': 'body',
    });
    await up.scan();

    const first = 'runs/2026-01-01T10-00-00-000Z';
    const second = 'runs/2026-01-01T10-01-00-000Z';
    expect(received.get(`${first}/actions.jsonl`)).toBe('{"run":"2026-01-01T10-00-00-000Z"}\n');
    expect(received.get(`${first}/pages/0001-t0-f0.html`)).toContain('10-00-00');
    expect(received.get(`${first}/trace/trace.network`)).toBe('request 1\n');
    expect(received.get(`${second}/trace/trace.network.tail`)).toBe('request 2\n');
    expect(received.get('resources/abc.html')).toBe('body');
    expect(received.get('screencast/page@1-100.jpeg')).toBe('frame');
    expect(received.has(`${first}/capture.json`)).toBe(true);
    expect(up.status).toMatchObject({ sentRuns: 2, pendingRuns: 0 });
  });

  it("appends the app's events in order", async () => {
    const up = uploader();
    up.event('chrome.opened');
    up.event('download', { name: 'justificante.pdf' });
    await up.flush();
    const lines = (received.get('events.jsonl') ?? '').trim().split('\n');
    expect(lines.map((l) => JSON.parse(l).type)).toEqual(['chrome.opened', 'download']);
  });
});
