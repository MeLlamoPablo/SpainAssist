import fs from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCollector, targetOf } from '../src/main.ts';

const KEY = 'test-key-0123456789';
const INSTALL = '6f1d2c3b-4a59-4e6f-8a7b-9c0d1e2f3a4b';
let dataDir: string;
let base: string;
let close: () => Promise<void>;

beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'collector-'));
  const server = createCollector({ dataDir, key: KEY, maxBodyBytes: 1024, minFreeBytes: 0 });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => new Promise((r) => server.close(() => r()));
});

afterAll(async () => {
  await close();
  await fs.rm(dataDir, { recursive: true, force: true });
});

function put(rel: string, body: string, opts: { key?: string; append?: boolean } = {}) {
  return fetch(`${base}/v1/files/${INSTALL}/${rel}${opts.append ? '?append=1' : ''}`, {
    method: 'PUT',
    headers: { 'x-capturadora-key': opts.key ?? KEY, 'x-real-ip': '203.0.113.7' },
    body,
  });
}

describe('capturadora collector', () => {
  it('stores files by IP and install, whole or appended', async () => {
    expect((await put('runs/r1/actions.jsonl', 'one')).status).toBe(204);
    expect((await put('events.jsonl', 'a\n', { append: true })).status).toBe(204);
    expect((await put('events.jsonl', 'b\n', { append: true })).status).toBe(204);
    const dir = path.join(dataDir, '203.0.113.7', INSTALL);
    expect(await fs.readFile(path.join(dir, 'runs/r1/actions.jsonl'), 'utf8')).toBe('one');
    expect(await fs.readFile(path.join(dir, 'events.jsonl'), 'utf8')).toBe('a\nb\n');
  });

  it('refuses a wrong key, unsafe paths and bodies over the limit', async () => {
    expect((await put('x', 'y', { key: 'nope' })).status).toBe(403);
    expect((await put('..%2F..%2Fetc', 'y')).status).toBe(400);
    expect((await put('runs/.hidden', 'y')).status).toBe(400);
    expect((await put('big', 'z'.repeat(2048))).status).toBe(413);
    expect(targetOf(`/v1/files/not-an-install/x`)).toBeUndefined();
  });
});
